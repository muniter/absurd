/**
 * The Absurd client and worker for the generator based SDK.
 */
import * as pg from "pg";
import * as os from "os";
import { TaskContext } from "./context.ts";
import { driveTask, type DriveOptions, type TaskBody } from "./driver.ts";
import { PostgresInterpreter, fetchTaskResultSnapshot } from "./interpreter.ts";
import type {
  ClaimedTask,
  CreateQueueOptions,
  JsonObject,
  JsonValue,
  Log,
  QueueDetachMode,
  QueuePolicy,
  QueuePolicyOptions,
  QueueStorageMode,
  Queryable,
  RetryTaskOptions,
  SpawnOptions,
  SpawnResult,
  TaskResultSnapshot,
  WorkerOptions,
  Worker,
  CancellationPolicy,
} from "./types.ts";
import {
  deterministicJitterSeconds,
  isQueryable,
  normalizeCancellation,
  normalizeSpawnOptions,
  serializeError,
  sleepMs,
  taskStateErrorCode,
  validateQueueName,
} from "./util.ts";

/** A task body factory: a generator function receiving params and a context. */
export type TaskHandler<P = any, R = any> = (
  params: P,
  ctx: TaskContext,
) => TaskBody<R>;

export interface TaskRegistrationOptions {
  name: string;
  queue?: string;
  defaultMaxAttempts?: number;
  defaultCancellation?: CancellationPolicy;
}

/**
 * Hooks for customizing Absurd behavior (tracing, correlation IDs, ...).
 */
export interface AbsurdHooks {
  /** Called before spawning a task; may rewrite the spawn options. */
  beforeSpawn?: (
    taskName: string,
    params: JsonValue,
    options: SpawnOptions,
  ) => SpawnOptions | Promise<SpawnOptions>;

  /** Wraps task execution.  Must call and return the result of `execute()`. */
  wrapTaskExecution?: <T>(
    ctx: TaskContext,
    execute: () => Promise<T>,
  ) => Promise<T>;
}

export interface AbsurdOptions {
  db?: pg.Pool | string;
  queueName?: string;
  defaultMaxAttempts?: number;
  log?: Log;
  hooks?: AbsurdHooks;
  /** Passed through to the driver; see `DriveOptions`. */
  drive?: DriveOptions;
}

interface RegisteredTask {
  name: string;
  queue: string;
  defaultMaxAttempts?: number;
  defaultCancellation?: CancellationPolicy;
  handler: TaskHandler<any, any>;
}

const UNKNOWN_TASK_DEFER_BASE_SECONDS = 15;
const UNKNOWN_TASK_DEFER_JITTER_SECONDS = 15;

/**
 * The Absurd SDK client.  Instantiate it once and keep it around.
 */
export class Absurd {
  private readonly con: Queryable;
  private ownedPool: boolean;
  private readonly queueName: string;
  private readonly defaultMaxAttempts: number;
  private registry = new Map<string, RegisteredTask>();
  private readonly log: Log;
  private worker: Worker | null = null;
  private readonly hooks: AbsurdHooks;
  private readonly driveOptions: DriveOptions;

  constructor(options: AbsurdOptions | string | pg.Pool = {}) {
    if (typeof options === "string" || isQueryable(options)) {
      options = { db: options as pg.Pool };
    }

    const validatedQueueName = validateQueueName(
      options?.queueName ?? "default",
    );

    let connectionOrUrl = options.db;
    if (!connectionOrUrl) {
      connectionOrUrl =
        process.env.ABSURD_DATABASE_URL ||
        process.env.PGDATABASE ||
        "postgresql://localhost/absurd";
    }
    if (typeof connectionOrUrl === "string") {
      this.con = new pg.Pool({ connectionString: connectionOrUrl });
      this.ownedPool = true;
    } else {
      this.con = connectionOrUrl;
      this.ownedPool = false;
    }
    this.queueName = validatedQueueName;
    this.defaultMaxAttempts = options?.defaultMaxAttempts ?? 5;
    this.log = options?.log ?? console;
    this.hooks = options?.hooks ?? {};
    this.driveOptions = options?.drive ?? {};
  }

  /**
   * Returns a client that runs its queries on `con`.  Registrations are shared.
   */
  bindToConnection(con: Queryable, owned: boolean = false): Absurd {
    const bound = new Absurd({
      db: con as unknown as pg.Pool,
      queueName: this.queueName,
      defaultMaxAttempts: this.defaultMaxAttempts,
      log: this.log,
      hooks: this.hooks,
      drive: this.driveOptions,
    });
    bound.registry = this.registry;
    bound.ownedPool = owned;
    return bound;
  }

  /**
   * Registers a generator task handler by name.
   *
   * ```ts
   * absurd.registerTask({ name: "greet" }, function* (params, ctx) {
   *   const greeting = yield* ctx.step("build", () => `hi ${params.name}`);
   *   return greeting;
   * });
   * ```
   */
  registerTask<P = any, R = any>(
    options: TaskRegistrationOptions,
    handler: TaskHandler<P, R>,
  ): void {
    if (!options?.name) {
      throw new Error("Task registration requires a name");
    }
    if (
      options.defaultMaxAttempts !== undefined &&
      options.defaultMaxAttempts < 1
    ) {
      throw new Error("defaultMaxAttempts must be at least 1");
    }
    if (options.defaultCancellation) {
      normalizeCancellation(options.defaultCancellation);
    }
    const queue = options.queue ?? this.queueName;

    this.registry.set(options.name, {
      name: options.name,
      queue: validateQueueName(queue),
      defaultMaxAttempts: options.defaultMaxAttempts,
      defaultCancellation: options.defaultCancellation,
      handler: handler as TaskHandler<any, any>,
    });
  }

  /** Creates a queue (defaults to this client's queue). */
  async createQueue(
    queueName?: string,
    options: CreateQueueOptions = {},
  ): Promise<void> {
    const queue = validateQueueName(queueName ?? this.queueName);
    const storageMode: QueueStorageMode =
      options.storageMode ?? "unpartitioned";

    if (storageMode !== "unpartitioned" && storageMode !== "partitioned") {
      throw new Error(`Invalid queue storage mode: ${String(storageMode)}`);
    }

    if (storageMode === "unpartitioned") {
      await this.con.query(`SELECT absurd.create_queue($1)`, [queue]);
    } else {
      await this.con.query(`SELECT absurd.create_queue($1, $2)`, [
        queue,
        storageMode,
      ]);
    }

    await this.setQueuePolicy(queue, options);
  }

  /** Updates queue maintenance policy fields. */
  async setQueuePolicy(
    queueName?: string,
    options: QueuePolicyOptions = {},
  ): Promise<void> {
    const queue = validateQueueName(queueName ?? this.queueName);
    const policy: Record<string, unknown> = {};
    if (options.partitionLookahead !== undefined) {
      policy.partition_lookahead = options.partitionLookahead;
    }
    if (options.partitionLookback !== undefined) {
      policy.partition_lookback = options.partitionLookback;
    }
    if (options.cleanupTtl !== undefined) {
      policy.cleanup_ttl = options.cleanupTtl;
    }
    if (options.cleanupLimit !== undefined) {
      policy.cleanup_limit = options.cleanupLimit;
    }
    if (options.detachMode !== undefined) {
      policy.detach_mode = options.detachMode;
    }
    if (options.detachMinAge !== undefined) {
      policy.detach_min_age = options.detachMinAge;
    }
    if (Object.keys(policy).length === 0) {
      return;
    }
    await this.con.query(`SELECT absurd.set_queue_policy($1, $2::jsonb)`, [
      queue,
      JSON.stringify(policy),
    ]);
  }

  /** Fetches queue maintenance policy fields. */
  async getQueuePolicy(queueName?: string): Promise<QueuePolicy | null> {
    const queue = validateQueueName(queueName ?? this.queueName);
    const result = await this.con.query<{
      queue_name: string;
      storage_mode: string;
      partition_lookahead: string;
      partition_lookback: string;
      cleanup_ttl: string;
      cleanup_limit: number;
      detach_mode: string;
      detach_min_age: string;
    }>(
      `
        SELECT
          queue_name,
          storage_mode,
          partition_lookahead::text,
          partition_lookback::text,
          cleanup_ttl::text as cleanup_ttl,
          cleanup_limit,
          detach_mode,
          detach_min_age::text
        FROM absurd.get_queue_policy($1)
      `,
      [queue],
    );

    if (result.rows.length === 0) {
      return null;
    }
    const row = result.rows[0];
    return {
      queueName: row.queue_name,
      storageMode: row.storage_mode as QueueStorageMode,
      partitionLookahead: row.partition_lookahead,
      partitionLookback: row.partition_lookback,
      cleanupTtl: row.cleanup_ttl,
      cleanupLimit: row.cleanup_limit,
      detachMode: row.detach_mode as QueueDetachMode,
      detachMinAge: row.detach_min_age,
    };
  }

  /** Drops a queue (defaults to this client's queue). */
  async dropQueue(queueName?: string): Promise<void> {
    const queue = validateQueueName(queueName ?? this.queueName);
    await this.con.query(`SELECT absurd.drop_queue($1)`, [queue]);
  }

  /** Lists all queue names. */
  async listQueues(): Promise<Array<string>> {
    const result = await this.con.query(`SELECT * FROM absurd.list_queues()`);
    return result.rows.map((row: { queue_name: string }) => row.queue_name);
  }

  /**
   * Enqueues a task execution.  For registered tasks the queue and the
   * defaults come from the registration; unregistered tasks need
   * `options.queue`.
   */
  async spawn<P = any>(
    taskName: string,
    params: P,
    options: SpawnOptions = {},
  ): Promise<SpawnResult> {
    const registration = this.registry.get(taskName);
    let queue: string;
    if (registration) {
      queue = registration.queue;
      if (options.queue !== undefined) {
        const requestedQueue = validateQueueName(options.queue);
        if (requestedQueue !== registration.queue) {
          throw new Error(
            `Task "${taskName}" is registered for queue "${registration.queue}" but spawn requested queue "${options.queue}".`,
          );
        }
      }
    } else if (options.queue === undefined) {
      throw new Error(
        `Task "${taskName}" is not registered. Provide options.queue when spawning unregistered tasks.`,
      );
    } else {
      queue = validateQueueName(options.queue);
    }

    const effectiveMaxAttempts =
      options.maxAttempts !== undefined
        ? options.maxAttempts
        : (registration?.defaultMaxAttempts ?? this.defaultMaxAttempts);
    const effectiveCancellation =
      options.cancellation !== undefined
        ? options.cancellation
        : registration?.defaultCancellation;

    let effectiveOptions: SpawnOptions = {
      ...options,
      maxAttempts: effectiveMaxAttempts,
      cancellation: effectiveCancellation,
    };

    if (this.hooks.beforeSpawn) {
      effectiveOptions = await this.hooks.beforeSpawn(
        taskName,
        params as JsonValue,
        effectiveOptions,
      );
    }

    const normalizedOptions = normalizeSpawnOptions(effectiveOptions);

    const result = await this.con.query<{
      task_id: string;
      run_id: string;
      attempt: number;
      created: boolean;
    }>(
      `SELECT task_id, run_id, attempt, created
       FROM absurd.spawn_task($1, $2, $3, $4)`,
      [
        queue,
        taskName,
        JSON.stringify(params),
        JSON.stringify(normalizedOptions),
      ],
    );

    if (result.rows.length === 0) {
      throw new Error("Failed to spawn task");
    }

    const row = result.rows[0];
    return {
      taskID: row.task_id,
      runID: row.run_id,
      attempt: row.attempt,
      created: row.created,
    };
  }

  /**
   * Emits an event with an optional payload.  Payloads are immutable per name:
   * the first emit wins.
   */
  async emitEvent(
    eventName: string,
    payload?: JsonValue,
    queueName?: string,
  ): Promise<void> {
    if (!eventName) {
      throw new Error("eventName must be a non-empty string");
    }
    const queue = validateQueueName(queueName ?? this.queueName);
    await this.con.query(`SELECT absurd.emit_event($1, $2, $3)`, [
      queue,
      eventName,
      JSON.stringify(payload ?? null),
    ]);
  }

  /** Fetches the current result snapshot for a task, or null if unknown. */
  async fetchTaskResult(
    taskID: string,
    options: { queue?: string } = {},
  ): Promise<TaskResultSnapshot | null> {
    const queue = validateQueueName(options.queue ?? this.queueName);
    return await fetchTaskResultSnapshot(this.con, queue, taskID);
  }

  /**
   * Waits outside of a task for a task's terminal result.
   *
   * Returns `{ state: "timeout" }` instead of throwing when the timeout
   * elapses.
   */
  async awaitTaskResult(
    taskID: string,
    options: { queue?: string; timeout?: number } = {},
  ): Promise<TaskResultSnapshot | { state: "timeout" }> {
    const queue = validateQueueName(options.queue ?? this.queueName);
    const timeoutMs =
      options.timeout === undefined || options.timeout === Infinity
        ? null
        : Math.floor(options.timeout * 1000);
    const startedAt = Date.now();
    let delayMs = 50;

    for (;;) {
      const snapshot = await fetchTaskResultSnapshot(this.con, queue, taskID);
      if (snapshot === null) {
        throw new Error(`Task "${taskID}" not found`);
      }
      if (
        snapshot.state === "completed" ||
        snapshot.state === "failed" ||
        snapshot.state === "cancelled"
      ) {
        return snapshot;
      }
      if (timeoutMs !== null) {
        const remaining = timeoutMs - (Date.now() - startedAt);
        if (remaining <= 0) {
          return { state: "timeout" };
        }
        delayMs = Math.min(delayMs, remaining);
      }
      await sleepMs(delayMs);
      delayMs = Math.min(delayMs * 2, 1000);
    }
  }

  /**
   * Retries a failed task, either by extending its attempts or by spawning a
   * new task with the original inputs.
   */
  async retryTask(
    taskID: string,
    options: RetryTaskOptions = {},
  ): Promise<SpawnResult> {
    const queue = validateQueueName(options.queue ?? this.queueName);
    const payload: JsonObject = {};
    if (options.maxAttempts !== undefined) {
      payload.max_attempts = options.maxAttempts;
    }
    if (options.spawnNewTask) {
      payload.spawn_new = true;
    }

    const result = await this.con.query<{
      task_id: string;
      run_id: string;
      attempt: number;
      created: boolean;
    }>(
      `SELECT task_id, run_id, attempt, created
       FROM absurd.retry_task($1, $2, $3)`,
      [queue, taskID, JSON.stringify(payload)],
    );

    if (result.rows.length === 0) {
      throw new Error("Failed to retry task");
    }
    const row = result.rows[0];
    return {
      taskID: row.task_id,
      runID: row.run_id,
      attempt: row.attempt,
      created: row.created,
    };
  }

  /** Cancels a task; running tasks stop at their next checkpoint or heartbeat. */
  async cancelTask(taskID: string, queueName?: string): Promise<void> {
    const queue = validateQueueName(queueName ?? this.queueName);
    await this.con.query(`SELECT absurd.cancel_task($1, $2)`, [queue, taskID]);
  }

  async claimTasks(options?: {
    batchSize?: number;
    claimTimeout?: number;
    workerId?: string;
  }): Promise<ClaimedTask[]> {
    const {
      batchSize: count = 1,
      claimTimeout = 120,
      workerId = "worker",
    } = options ?? {};

    const result = await this.con.query<ClaimedTask>(
      `SELECT run_id, task_id, attempt, task_name, params, retry_strategy, max_attempts,
              headers, wake_event, event_payload
       FROM absurd.claim_task($1, $2, $3, $4)`,
      [this.queueName, workerId, claimTimeout, count],
    );

    return result.rows;
  }

  /**
   * Claims up to `batchSize` tasks and runs them sequentially.
   * For parallel processing use `startWorker()`.
   */
  async workBatch(
    workerId: string = "worker",
    claimTimeout: number = 120,
    batchSize: number = 1,
  ): Promise<void> {
    const tasks = await this.claimTasks({ batchSize, claimTimeout, workerId });
    for (const task of tasks) {
      await this.executeTask(task, claimTimeout);
    }
  }

  /**
   * Starts a background worker that polls for and processes tasks.
   *
   * @returns A worker handle with a `close()` method for graceful shutdown.
   */
  async startWorker(options: WorkerOptions = {}): Promise<Worker> {
    const {
      workerId = `${os.hostname?.() || "host"}:${process.pid}`,
      claimTimeout = 120,
      concurrency = 1,
      batchSize,
      pollInterval = 0.25,
      onError = (err: Error) => this.log.error("Worker error:", err),
      fatalOnLeaseTimeout = true,
    } = options;
    const effectiveBatchSize = batchSize ?? concurrency;
    let running = true;
    let workerLoopPromise: Promise<void>;
    const executing = new Set<Promise<void>>();
    let availabilityPromise: Promise<void> | null = null;
    let availabilityResolve: (() => void) | null = null;
    let sleepTimer: NodeJS.Timeout | null = null;

    const notifyAvailability = () => {
      if (sleepTimer) {
        clearTimeout(sleepTimer);
        sleepTimer = null;
      }
      if (availabilityResolve) {
        availabilityResolve();
        availabilityResolve = null;
        availabilityPromise = null;
      }
    };

    const waitForAvailability = async () => {
      if (!availabilityPromise) {
        availabilityPromise = new Promise<void>((resolve) => {
          availabilityResolve = resolve;
          sleepTimer = setTimeout(() => {
            sleepTimer = null;
            availabilityResolve = null;
            availabilityPromise = null;
            resolve();
          }, pollInterval * 1000);
        });
      }
      await availabilityPromise;
    };

    const worker: Worker = {
      close: async () => {
        running = false;
        notifyAvailability();
        await workerLoopPromise;
      },
    };

    this.worker = worker;
    workerLoopPromise = (async () => {
      while (running) {
        try {
          if (executing.size >= concurrency) {
            await waitForAvailability();
            continue;
          }

          const availableCapacity = Math.max(concurrency - executing.size, 0);
          const toClaim = Math.min(effectiveBatchSize, availableCapacity);
          if (toClaim <= 0) {
            await waitForAvailability();
            continue;
          }

          const messages = await this.claimTasks({
            batchSize: toClaim,
            claimTimeout,
            workerId,
          });

          if (messages.length === 0) {
            await waitForAvailability();
            continue;
          }

          for (const task of messages) {
            const promise = this.executeTask(task, claimTimeout, {
              fatalOnLeaseTimeout,
            })
              .catch((err) => onError(err as Error))
              .finally(() => {
                executing.delete(promise);
                notifyAvailability();
              });
            executing.add(promise);
          }
        } catch (err) {
          onError(err as Error);
          await waitForAvailability();
        }
      }
      await Promise.allSettled(executing);
    })();

    return worker;
  }

  /** Stops any running worker and closes the pool if this client owns it. */
  async close(): Promise<void> {
    if (this.worker) {
      await this.worker.close();
    }
    if (this.ownedPool) {
      await (this.con as pg.Pool).end();
    }
  }

  /**
   * Runs one claimed task to its next stopping point.
   *
   * Note how there is no `catch` for control flow here: the driver reports
   * suspension, cancellation and lost leases as ordinary values.
   */
  async executeTask(
    task: ClaimedTask,
    claimTimeout: number,
    options?: { fatalOnLeaseTimeout?: boolean },
  ): Promise<void> {
    let warnTimer: NodeJS.Timeout | null = null;
    let fatalTimer: NodeJS.Timeout | null = null;

    const taskLabel = `${task.task_name} (${task.task_id})`;
    const clearLeaseTimers = () => {
      if (warnTimer) {
        clearTimeout(warnTimer);
        warnTimer = null;
      }
      if (fatalTimer) {
        clearTimeout(fatalTimer);
        fatalTimer = null;
      }
    };
    const scheduleLeaseTimers = (leaseSeconds: number) => {
      clearLeaseTimers();
      if (leaseSeconds <= 0) {
        return;
      }
      warnTimer = setTimeout(() => {
        this.log.warn(
          `task ${taskLabel} exceeded claim timeout of ${leaseSeconds}s`,
        );
      }, leaseSeconds * 1000);

      if (options?.fatalOnLeaseTimeout) {
        fatalTimer = setTimeout(
          () => {
            this.log.error(
              `task ${taskLabel} exceeded claim timeout of ${leaseSeconds}s by more than 100%; terminating process`,
            );
            process.exit(1);
          },
          leaseSeconds * 1000 * 2,
        );
      }
    };

    const registration = this.registry.get(task.task_name);

    try {
      if (!registration) {
        await this.handleUnknownTask(task);
        return;
      }
      if (registration.queue !== this.queueName) {
        await this.failRun(
          task,
          new Error("Misconfigured task (queue mismatch)"),
        );
        return;
      }

      const ctx = new TaskContext({
        log: this.log,
        taskID: task.task_id,
        runID: task.run_id,
        attempt: task.attempt,
        queueName: this.queueName,
        headers: task.headers,
        wakeEvent: task.wake_event,
        eventPayload: task.event_payload,
        claimTimeout,
      });

      const interpreter = await PostgresInterpreter.create({
        con: this.con,
        queueName: this.queueName,
        task,
        claimTimeout,
        onLeaseExtended: scheduleLeaseTimers,
        spawn: (taskName, params, spawnOptions) =>
          this.spawn(taskName, params, spawnOptions),
      });
      scheduleLeaseTimers(claimTimeout);

      const execute = () =>
        driveTask(
          registration.handler(task.params, ctx),
          interpreter,
          this.driveOptions,
        );

      const outcome = this.hooks.wrapTaskExecution
        ? await this.hooks.wrapTaskExecution(ctx, execute)
        : await execute();

      switch (outcome.kind) {
        case "completed":
          await this.completeRun(task, outcome.result);
          return;
        case "failed":
          this.log.error("[absurd] task execution failed:", outcome.error);
          await this.failRun(task, outcome.error);
          return;
        case "suspended":
        case "cancelled":
        case "abandoned":
          // Nothing to record: the database already knows.
          return;
      }
    } finally {
      clearLeaseTimers();
    }
  }

  private async completeRun(task: ClaimedTask, result: unknown): Promise<void> {
    try {
      await this.con.query(`SELECT absurd.complete_run($1, $2, $3)`, [
        this.queueName,
        task.run_id,
        JSON.stringify(result ?? null),
      ]);
    } catch (err) {
      if (taskStateErrorCode(err)) {
        return;
      }
      throw err;
    }
  }

  private async failRun(task: ClaimedTask, error: unknown): Promise<void> {
    try {
      await this.con.query(`SELECT absurd.fail_run($1, $2, $3, $4)`, [
        this.queueName,
        task.run_id,
        JSON.stringify(serializeError(error)),
        null,
      ]);
    } catch (err) {
      if (taskStateErrorCode(err)) {
        return;
      }
      throw err;
    }
  }

  private async handleUnknownTask(task: ClaimedTask): Promise<void> {
    const deferSeconds =
      UNKNOWN_TASK_DEFER_BASE_SECONDS +
      deterministicJitterSeconds(
        task.run_id,
        UNKNOWN_TASK_DEFER_JITTER_SECONDS,
      );
    try {
      await this.con.query(
        `SELECT absurd.schedule_run($1, $2, absurd.current_time() + make_interval(secs => $3))`,
        [this.queueName, task.run_id, deferSeconds],
      );
      this.log.warn(
        `claimed unknown task "${task.task_name}" (${task.task_id}); deferred run ${task.run_id} by ${deferSeconds}s`,
      );
    } catch (deferErr) {
      this.log.error(
        `failed to defer unknown task "${task.task_name}" (${task.task_id}); failing run`,
        deferErr,
      );
      await this.failRun(task, deferErr);
    }
  }
}
