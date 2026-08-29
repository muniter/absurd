/**
 * The task context.
 *
 * Every method here returns an `Effect`: a description of work that the task
 * body delegates to with `yield*`.  The context performs no I/O of its own,
 * which is what makes task bodies testable without a database.
 */
import {
  Effect,
  effect,
  perform,
  type AwaitEventResult,
  type CheckpointReadResult,
} from "./ops.ts";
import type {
  AwaitTaskOutcome,
  EventOutcome,
  JsonObject,
  JsonValue,
  Log,
  SpawnOptions,
  SpawnResult,
  TaskResultSnapshot,
} from "./types.ts";
import { validateQueueName } from "./util.ts";

/**
 * Handle returned by `beginStep()` for decomposed step execution.
 *
 * Discriminated on `done` so TypeScript narrows `state` for you.
 */
export type StepHandle<T = JsonValue> = {
  readonly name: string;
  readonly checkpointName: string;
} & (
  | { readonly done: false; readonly state?: never }
  | { readonly done: true; readonly state: T }
);

export interface TaskContextInit {
  log: Log;
  taskID: string;
  runID: string;
  attempt: number;
  queueName: string;
  headers: JsonObject | null;
  wakeEvent: string | null;
  eventPayload: JsonValue | null;
  claimTimeout: number;
}

export class TaskContext {
  readonly taskID: string;
  readonly runID: string;
  readonly attempt: number;
  readonly queueName: string;
  readonly log: Log;

  private readonly claimTimeout: number;
  private readonly taskHeaders: JsonObject;
  private readonly stepNameCounter: Map<string, number>;
  private wakeEvent: string | null;
  private eventPayload: JsonValue | null;

  constructor(init: TaskContextInit) {
    this.taskID = init.taskID;
    this.runID = init.runID;
    this.attempt = init.attempt;
    this.queueName = init.queueName;
    this.log = init.log;
    this.claimTimeout = init.claimTimeout;
    this.taskHeaders = init.headers ?? {};
    this.wakeEvent = init.wakeEvent;
    this.eventPayload = init.eventPayload;
    this.stepNameCounter = new Map();
  }

  /** All headers attached to this task. */
  get headers(): Readonly<JsonObject> {
    return this.taskHeaders;
  }

  /**
   * Runs an idempotent step identified by name.  Its result is checkpointed,
   * so on later runs the function is not executed again.
   *
   * @param name Unique checkpoint name for this step.
   * @param fn Function computing the step result (must be JSON serializable).
   */
  step<T>(name: string, fn: () => T | Promise<T>): Effect<T> {
    const self = this;
    return effect<T>(function* () {
      const checkpointName = self.allocateCheckpointName(name);
      const cached = yield* perform<CheckpointReadResult>({
        kind: "checkpointRead",
        name: checkpointName,
      });
      if (cached.found) {
        return cached.state as T;
      }
      const value = yield* perform<T>({
        kind: "call",
        label: checkpointName,
        fn: fn as () => unknown,
      });
      yield* perform<void>({
        kind: "checkpointWrite",
        name: checkpointName,
        value: value as JsonValue,
      });
      return value;
    });
  }

  /**
   * Starts a step and reports whether its checkpoint already exists.
   *
   * Use together with `completeStep()` when the work of a step has to be
   * decomposed across two places (for example when integrating with an
   * external loop that exposes before/after hooks).
   */
  beginStep<T = JsonValue>(name: string): Effect<StepHandle<T>> {
    const self = this;
    return effect<StepHandle<T>>(function* () {
      const checkpointName = self.allocateCheckpointName(name);
      const cached = yield* perform<CheckpointReadResult>({
        kind: "checkpointRead",
        name: checkpointName,
      });
      if (cached.found) {
        return { name, checkpointName, done: true, state: cached.state as T };
      }
      return { name, checkpointName, done: false };
    });
  }

  /**
   * Completes a step started with `beginStep()` by persisting its state.
   * Completing an already done handle returns the checkpointed state.
   */
  completeStep<T>(handle: StepHandle<T>, value: T): Effect<T> {
    return effect<T>(function* () {
      if (handle.done) {
        return handle.state;
      }
      yield* perform<void>({
        kind: "checkpointWrite",
        name: handle.checkpointName,
        value: value as JsonValue,
      });
      return value;
    });
  }

  /**
   * Runs code without checkpointing it.
   *
   * This is the escape hatch that lets a synchronous `function*` body perform
   * asynchronous work.  The result is not durable: it runs again on every run.
   */
  run<T>(fn: () => T | Promise<T>, label = "$run"): Effect<T> {
    return perform<T>({ kind: "call", label, fn: fn as () => unknown });
  }

  /** The worker's wall clock in epoch milliseconds. */
  now(): Effect<number> {
    return perform<number>({ kind: "now" });
  }

  /**
   * The scheduler's clock in epoch milliseconds, as the database sees it.
   * This is the clock sleeps are measured against.
   */
  currentTime(): Effect<number> {
    return perform<number>({ kind: "currentTime" });
  }

  /**
   * Suspends the task for `duration` seconds.
   *
   * When the run actually has to suspend, the generator is abandoned and the
   * worker schedules the next run; nothing is thrown.
   *
   * @param stepName Checkpoint name for this wait.
   * @param duration Duration in seconds.
   */
  sleepFor(stepName: string, duration: number): Effect<void> {
    const self = this;
    return effect<void>(function* () {
      const now = yield* perform<number>({ kind: "currentTime" });
      return yield* self.sleepUntilInternal(
        stepName,
        new Date(now + duration * 1000),
        now,
      );
    });
  }

  /**
   * Suspends the task until `wakeAt`.
   *
   * @param stepName Checkpoint name for this wait.
   * @param wakeAt Absolute time at which the task should resume.
   */
  sleepUntil(stepName: string, wakeAt: Date): Effect<void> {
    return this.sleepUntilInternal(stepName, wakeAt);
  }

  private sleepUntilInternal(
    stepName: string,
    wakeAt: Date,
    knownNow?: number,
  ): Effect<void> {
    const self = this;
    return effect<void>(function* () {
      const checkpointName = self.allocateCheckpointName(stepName);
      const cached = yield* perform<CheckpointReadResult>({
        kind: "checkpointRead",
        name: checkpointName,
      });

      let actualWakeAt = wakeAt;
      if (cached.found && typeof cached.state === "string") {
        actualWakeAt = new Date(cached.state);
      } else {
        yield* perform<void>({
          kind: "checkpointWrite",
          name: checkpointName,
          value: wakeAt.toISOString(),
        });
      }

      const now = knownNow ?? (yield* perform<number>({ kind: "currentTime" }));
      const remainingMs = actualWakeAt.getTime() - now;
      if (remainingMs <= 0) {
        return;
      }

      yield* perform<void>({
        kind: "scheduleRun",
        seconds: remainingMs / 1000,
      });
      yield* perform<never>({ kind: "suspend", reason: "sleep" });
    });
  }

  /**
   * Waits for an event and returns its payload.
   *
   * A timeout is reported as `{ received: false, reason: "timeout" }` rather
   * than as an exception, so waiting can be handled with a plain `if`.
   *
   * @param eventName Event identifier to wait for.
   * @param options.stepName Checkpoint name (defaults to `$awaitEvent:<name>`).
   * @param options.timeout Timeout in seconds.
   */
  awaitEvent(
    eventName: string,
    options: { stepName?: string; timeout?: number } = {},
  ): Effect<EventOutcome> {
    const self = this;
    return effect<EventOutcome>(function* () {
      const stepName = options.stepName || `$awaitEvent:${eventName}`;
      let timeout: number | null = null;
      if (
        options.timeout !== undefined &&
        Number.isFinite(options.timeout) &&
        options.timeout >= 0
      ) {
        timeout = Math.floor(options.timeout);
      }

      const checkpointName = self.allocateCheckpointName(stepName);
      const cached = yield* perform<CheckpointReadResult>({
        kind: "checkpointRead",
        name: checkpointName,
      });
      if (cached.found) {
        return { received: true, payload: cached.state };
      }

      // We were woken for this event but no payload was delivered, which is
      // how the database signals that the wait timed out.
      if (self.wakeEvent === eventName && self.eventPayload == null) {
        self.wakeEvent = null;
        self.eventPayload = null;
        return { received: false, reason: "timeout" };
      }

      const result = yield* perform<AwaitEventResult>({
        kind: "awaitEvent",
        checkpointName,
        eventName,
        timeoutSeconds: timeout,
      });

      if (!result.suspend) {
        self.eventPayload = null;
        return { received: true, payload: result.payload };
      }

      yield* perform<never>({ kind: "suspend", reason: "event" });
      // Unreachable: a suspend operation never resumes the generator.
      return { received: false, reason: "timeout" };
    });
  }

  /**
   * Waits for another task's terminal result by polling.
   *
   * The child must live in a different queue, otherwise waiting can deadlock
   * the worker pool.  On timeout the outcome is `{ state: "timeout" }` and no
   * checkpoint is written, so a later run can wait again.
   */
  awaitTaskResult(
    taskID: string,
    options: { queue?: string; timeout?: number; stepName?: string } = {},
  ): Effect<AwaitTaskOutcome> {
    const self = this;
    return effect<AwaitTaskOutcome>(function* () {
      const queue = validateQueueName(options.queue ?? self.queueName);
      if (queue === self.queueName) {
        throw new Error(
          "ctx.awaitTaskResult cannot wait on tasks in the same queue because this can deadlock workers. Spawn the child in a different queue and pass options.queue.",
        );
      }

      const stepName = options.stepName ?? `$awaitTaskResult:${taskID}`;
      const checkpointName = self.allocateCheckpointName(stepName);
      const cached = yield* perform<CheckpointReadResult>({
        kind: "checkpointRead",
        name: checkpointName,
      });
      if (cached.found) {
        return cached.state as AwaitTaskOutcome;
      }

      const timeoutMs = normalizeTimeoutSecondsToMs(options.timeout);
      const startedAt = yield* perform<number>({ kind: "now" });
      const heartbeatIntervalMs = Math.max(
        500,
        Math.floor((self.claimTimeout * 1000) / 2),
      );
      let nextHeartbeatAt = startedAt + heartbeatIntervalMs;
      let delayMs = 50;

      for (;;) {
        const snapshot = yield* perform<TaskResultSnapshot | null>({
          kind: "fetchTaskResult",
          taskID,
          queue,
        });
        if (snapshot === null) {
          throw new Error(`Task "${taskID}" not found`);
        }
        if (isTerminalTaskState(snapshot.state)) {
          yield* perform<void>({
            kind: "checkpointWrite",
            name: checkpointName,
            value: snapshot as unknown as JsonValue,
          });
          return snapshot;
        }

        const now = yield* perform<number>({ kind: "now" });
        let sleepMs = delayMs;
        if (timeoutMs !== null) {
          const remaining = timeoutMs - (now - startedAt);
          if (remaining <= 0) {
            return { state: "timeout" };
          }
          sleepMs = Math.min(sleepMs, remaining);
        }

        if (now >= nextHeartbeatAt) {
          yield* perform<void>({ kind: "heartbeat" });
          nextHeartbeatAt = now + heartbeatIntervalMs;
        }

        yield* perform<void>({ kind: "delay", ms: Math.max(0, sleepMs) });
        delayMs = Math.min(delayMs * 2, 1000);
      }
    });
  }

  /**
   * Spawns another task.  The queue is taken from the task's registration
   * unless `options.queue` is given.
   */
  spawn<P = JsonValue>(
    taskName: string,
    params: P,
    options: SpawnOptions = {},
  ): Effect<SpawnResult> {
    return perform<SpawnResult>({
      kind: "spawn",
      taskName,
      params: params as JsonValue,
      options,
    });
  }

  /**
   * Emits an event on this task's queue.  Event payloads are immutable per
   * name: the first emit wins.
   */
  emitEvent(eventName: string, payload?: JsonValue): Effect<void> {
    return effect<void>(function* () {
      if (!eventName) {
        throw new Error("eventName must be a non-empty string");
      }
      yield* perform<void>({
        kind: "emitEvent",
        eventName,
        payload: payload ?? null,
      });
    });
  }

  /** Extends this run's lease, by `seconds` or by the original claim timeout. */
  heartbeat(seconds?: number): Effect<void> {
    return perform<void>({ kind: "heartbeat", seconds });
  }

  private allocateCheckpointName(name: string): string {
    const count = (this.stepNameCounter.get(name) ?? 0) + 1;
    this.stepNameCounter.set(name, count);
    return count === 1 ? name : `${name}#${count}`;
  }
}

function isTerminalTaskState(state: string): boolean {
  return state === "completed" || state === "failed" || state === "cancelled";
}

function normalizeTimeoutSecondsToMs(timeoutSeconds?: number): number | null {
  if (timeoutSeconds === undefined || timeoutSeconds === Infinity) {
    return null;
  }
  if (
    typeof timeoutSeconds !== "number" ||
    Number.isNaN(timeoutSeconds) ||
    timeoutSeconds < 0
  ) {
    throw new Error("timeout must be a finite non-negative number");
  }
  return Math.floor(timeoutSeconds * 1000);
}
