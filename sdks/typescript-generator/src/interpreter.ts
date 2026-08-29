/**
 * The Postgres interpreter.
 *
 * This is the only place in the SDK that talks to the database while a task is
 * running.  It translates operations into stored procedure calls and, crucially,
 * turns the "this run is over" conditions (task cancelled, run already failed)
 * into control outcomes instead of exceptions.
 */
import type { OpInterpreter, OpOutcome } from "./driver.ts";
import type { AwaitEventResult, CheckpointReadResult, Op } from "./ops.ts";
import type {
  ClaimedTask,
  JsonValue,
  Queryable,
  SpawnOptions,
  SpawnResult,
  TaskResultSnapshot,
  TaskResultState,
} from "./types.ts";
import {
  ERR_RUN_FAILED,
  ERR_TASK_CANCELLED,
  sleepMs,
  taskStateErrorCode,
} from "./util.ts";

interface CheckpointRow {
  checkpoint_name: string;
  state: JsonValue;
  status: string;
  owner_run_id: string;
  updated_at: Date;
}

export interface PostgresInterpreterInit {
  con: Queryable;
  queueName: string;
  task: ClaimedTask;
  claimTimeout: number;
  onLeaseExtended: (leaseSeconds: number) => void;
  spawn: (
    taskName: string,
    params: JsonValue,
    options: SpawnOptions,
  ) => Promise<SpawnResult>;
  now?: () => number;
}

export class PostgresInterpreter implements OpInterpreter {
  private readonly con: Queryable;
  private readonly queueName: string;
  private readonly task: ClaimedTask;
  private readonly claimTimeout: number;
  private readonly onLeaseExtended: (leaseSeconds: number) => void;
  private readonly spawnTask: PostgresInterpreterInit["spawn"];
  private readonly nowFn: () => number;
  private readonly checkpointCache: Map<string, JsonValue>;

  private constructor(
    init: PostgresInterpreterInit,
    checkpointCache: Map<string, JsonValue>,
  ) {
    this.con = init.con;
    this.queueName = init.queueName;
    this.task = init.task;
    this.claimTimeout = init.claimTimeout;
    this.onLeaseExtended = init.onLeaseExtended;
    this.spawnTask = init.spawn;
    this.nowFn = init.now ?? Date.now;
    this.checkpointCache = checkpointCache;
  }

  /**
   * Loads the checkpoints written by earlier runs of this task so that replay
   * does not need one round trip per step.
   */
  static async create(
    init: PostgresInterpreterInit,
  ): Promise<PostgresInterpreter> {
    const result = await init.con.query<CheckpointRow>(
      `SELECT checkpoint_name, state, status, owner_run_id, updated_at
       FROM absurd.get_task_checkpoint_states($1, $2, $3)`,
      [init.queueName, init.task.task_id, init.task.run_id],
    );
    const cache = new Map<string, JsonValue>();
    for (const row of result.rows) {
      cache.set(row.checkpoint_name, row.state);
    }
    return new PostgresInterpreter(init, cache);
  }

  async execute(op: Op): Promise<OpOutcome> {
    switch (op.kind) {
      case "checkpointRead":
        return await this.guard(async () => {
          return value<CheckpointReadResult>(
            await this.readCheckpoint(op.name),
          );
        });

      case "checkpointWrite":
        return await this.guard(async () => {
          await this.con.query(
            `SELECT absurd.set_task_checkpoint_state($1, $2, $3, $4, $5, $6)`,
            [
              this.queueName,
              this.task.task_id,
              op.name,
              JSON.stringify(op.value),
              this.task.run_id,
              this.claimTimeout,
            ],
          );
          this.checkpointCache.set(op.name, op.value);
          this.onLeaseExtended(this.claimTimeout);
          return value<void>(undefined);
        });

      case "call":
        // User code: errors belong to the task body, not to the runtime.
        try {
          return value<unknown>(await op.fn());
        } catch (error) {
          return { kind: "error", error };
        }

      case "now":
        return value<number>(this.nowFn());

      case "currentTime":
        return await this.guard(async () => {
          const result = await this.con.query<{ current_time: Date }>(
            `SELECT absurd.current_time() AS current_time`,
          );
          return value<number>(new Date(result.rows[0].current_time).getTime());
        });

      case "delay":
        await sleepMs(op.ms);
        return value<void>(undefined);

      case "scheduleRun":
        return await this.guard(async () => {
          await this.con.query(
            `SELECT absurd.schedule_run($1, $2, absurd.current_time() + make_interval(secs => $3::double precision))`,
            [this.queueName, this.task.run_id, op.seconds],
          );
          return value<void>(undefined);
        });

      case "suspend":
        return {
          kind: "control",
          signal: { kind: "suspended", reason: op.reason },
        };

      case "awaitEvent":
        return await this.guard(async () => {
          const result = await this.con.query<{
            should_suspend: boolean;
            payload: JsonValue;
          }>(
            `SELECT should_suspend, payload
             FROM absurd.await_event($1, $2, $3, $4, $5, $6)`,
            [
              this.queueName,
              this.task.task_id,
              this.task.run_id,
              op.checkpointName,
              op.eventName,
              op.timeoutSeconds,
            ],
          );
          if (result.rows.length === 0) {
            throw new Error("Failed to await event");
          }
          const row = result.rows[0];
          if (row.should_suspend) {
            return value<AwaitEventResult>({ suspend: true });
          }
          this.checkpointCache.set(op.checkpointName, row.payload);
          return value<AwaitEventResult>({
            suspend: false,
            payload: row.payload,
          });
        });

      case "emitEvent":
        return await this.guard(async () => {
          await this.con.query(`SELECT absurd.emit_event($1, $2, $3)`, [
            op.queue ?? this.queueName,
            op.eventName,
            JSON.stringify(op.payload),
          ]);
          return value<void>(undefined);
        });

      case "spawn":
        try {
          return value<SpawnResult>(
            await this.spawnTask(op.taskName, op.params, op.options),
          );
        } catch (error) {
          const code = taskStateErrorCode(error);
          return code ? controlFor(code) : { kind: "error", error };
        }

      case "heartbeat":
        return await this.guard(async () => {
          const leaseSeconds = op.seconds ?? this.claimTimeout;
          await this.con.query(`SELECT absurd.extend_claim($1, $2, $3)`, [
            this.queueName,
            this.task.run_id,
            leaseSeconds,
          ]);
          this.onLeaseExtended(leaseSeconds);
          return value<void>(undefined);
        });

      case "fetchTaskResult":
        return await this.guard(async () => {
          return value<TaskResultSnapshot | null>(
            await fetchTaskResultSnapshot(this.con, op.queue, op.taskID),
          );
        });
    }
  }

  private async readCheckpoint(name: string): Promise<CheckpointReadResult> {
    const cached = this.checkpointCache.get(name);
    if (cached !== undefined) {
      return { found: true, state: cached };
    }

    const result = await this.con.query<CheckpointRow>(
      `SELECT checkpoint_name, state, status, owner_run_id, updated_at
       FROM absurd.get_task_checkpoint_state($1, $2, $3)`,
      [this.queueName, this.task.task_id, name],
    );
    if (result.rows.length === 0) {
      return { found: false };
    }
    const state = result.rows[0].state;
    this.checkpointCache.set(name, state);
    return { found: true, state };
  }

  /**
   * Runs a database backed operation, mapping the task state error codes onto
   * control outcomes.  Everything else stays an error.
   */
  private async guard(fn: () => Promise<OpOutcome>): Promise<OpOutcome> {
    try {
      return await fn();
    } catch (error) {
      const code = taskStateErrorCode(error);
      return code ? controlFor(code) : { kind: "error", error };
    }
  }
}

function value<T>(v: T): OpOutcome {
  return { kind: "value", value: v };
}

function controlFor(code: string): OpOutcome {
  if (code === ERR_TASK_CANCELLED) {
    return { kind: "control", signal: { kind: "cancelled" } };
  }
  return {
    kind: "control",
    signal: {
      kind: "abandoned",
      reason: `run is no longer active (${ERR_RUN_FAILED})`,
    },
  };
}

export async function fetchTaskResultSnapshot(
  con: Queryable,
  queueName: string,
  taskID: string,
): Promise<TaskResultSnapshot | null> {
  const result = await con.query<{
    state: TaskResultState;
    result: JsonValue | null;
    failure_reason: JsonValue | null;
  }>(
    `SELECT state, result, failure_reason
     FROM absurd.get_task_result($1, $2)`,
    [queueName, taskID],
  );

  const row = result.rows[0];
  if (!row) {
    return null;
  }
  if (row.state === "completed") {
    return { state: "completed", result: row.result };
  }
  if (row.state === "failed") {
    return { state: "failed", failure: row.failure_reason };
  }
  if (row.state === "cancelled") {
    return { state: "cancelled" };
  }
  return { state: row.state };
}
