/**
 * Operations and effects.
 *
 * A task body never performs I/O itself.  It yields *operations*: plain,
 * inspectable descriptions of what it wants the runtime to do.  An interpreter
 * (`PostgresInterpreter` in production, `MemoryInterpreter` in tests) performs
 * them and feeds the result back into the generator.
 *
 * Because the runtime hands control back by *resuming* or *not resuming* the
 * generator, suspension and cancellation never need to be modelled as thrown
 * exceptions.
 */
import type {
  JsonValue,
  SpawnOptions,
  SpawnResult,
  TaskResultSnapshot,
} from "./types.ts";

/** Reads a checkpoint. Resolves to `CheckpointReadResult`. */
export interface CheckpointReadOp {
  readonly kind: "checkpointRead";
  readonly name: string;
}

/** Persists a checkpoint and extends the run's lease. Resolves to `void`. */
export interface CheckpointWriteOp {
  readonly kind: "checkpointWrite";
  readonly name: string;
  readonly value: JsonValue;
}

/**
 * Runs user supplied, non durable code.  Resolves to whatever the function
 * returns; if the function throws, the error is thrown *into* the generator so
 * ordinary `try`/`catch` works.
 */
export interface CallOp {
  readonly kind: "call";
  readonly label: string;
  readonly fn: () => unknown;
}

/** Returns the worker's wall clock in epoch milliseconds. */
export interface NowOp {
  readonly kind: "now";
}

/**
 * Returns the scheduler's clock in epoch milliseconds.
 *
 * This is the database's `absurd.current_time()`, the same clock that decides
 * when a suspended run becomes available again.  Sleeps use it so that they do
 * not depend on the worker's clock agreeing with the database's.
 */
export interface CurrentTimeOp {
  readonly kind: "currentTime";
}

/** Sleeps in process (not durable); used for polling backoff. */
export interface DelayOp {
  readonly kind: "delay";
  readonly ms: number;
}

/** Schedules the current run to be picked up again after `seconds`. */
export interface ScheduleRunOp {
  readonly kind: "scheduleRun";
  readonly seconds: number;
}

/**
 * Gives up the remainder of this run.  The interpreter answers with a control
 * outcome, which means the generator is simply never resumed.
 */
export interface SuspendOp {
  readonly kind: "suspend";
  readonly reason: SuspendReason;
}

export type SuspendReason = "sleep" | "event";

/** Registers interest in an event. Resolves to `AwaitEventResult`. */
export interface AwaitEventOp {
  readonly kind: "awaitEvent";
  readonly checkpointName: string;
  readonly eventName: string;
  readonly timeoutSeconds: number | null;
}

/** Emits an event on a queue. Resolves to `void`. */
export interface EmitEventOp {
  readonly kind: "emitEvent";
  readonly eventName: string;
  readonly payload: JsonValue;
  readonly queue?: string;
}

/** Spawns another task. Resolves to `SpawnResult`. */
export interface SpawnOp {
  readonly kind: "spawn";
  readonly taskName: string;
  readonly params: JsonValue;
  readonly options: SpawnOptions;
}

/** Extends the current run's lease. Resolves to `void`. */
export interface HeartbeatOp {
  readonly kind: "heartbeat";
  readonly seconds?: number;
}

/** Reads another task's result. Resolves to `TaskResultSnapshot | null`. */
export interface FetchTaskResultOp {
  readonly kind: "fetchTaskResult";
  readonly taskID: string;
  readonly queue: string;
}

export type Op =
  | CheckpointReadOp
  | CheckpointWriteOp
  | CallOp
  | NowOp
  | CurrentTimeOp
  | DelayOp
  | ScheduleRunOp
  | SuspendOp
  | AwaitEventOp
  | EmitEventOp
  | SpawnOp
  | HeartbeatOp
  | FetchTaskResultOp;

export type CheckpointReadResult =
  | { found: true; state: JsonValue }
  | { found: false };

export type AwaitEventResult =
  | { suspend: true }
  | { suspend: false; payload: JsonValue };

/**
 * Maps an operation kind to the value the interpreter must produce for it.
 * Interpreters are checked against this table.
 */
export interface OpResultMap {
  checkpointRead: CheckpointReadResult;
  checkpointWrite: void;
  call: unknown;
  now: number;
  currentTime: number;
  delay: void;
  scheduleRun: void;
  suspend: never;
  awaitEvent: AwaitEventResult;
  emitEvent: void;
  spawn: SpawnResult;
  heartbeat: void;
  fetchTaskResult: TaskResultSnapshot | null;
}

export type ResultOf<O extends Op> = OpResultMap[O["kind"]];

const AWAIT_HINT =
  "Absurd effects are consumed with `yield*`, not `await`. " +
  "Write `const value = yield* ctx.step(...)` inside a `function*` task body.";

/**
 * A lazily started description of work.
 *
 * An `Effect<T>` is delegated to with `yield*`, which both runs the underlying
 * operations and gives back a correctly typed `T`:
 *
 * ```ts
 * const user = yield* ctx.step("load-user", () => loadUser(id));
 * ```
 *
 * Effects are inert until iterated, so building one has no side effects.
 */
export class Effect<T> {
  private readonly start: () => Generator<Op, T, unknown>;

  constructor(start: () => Generator<Op, T, unknown>) {
    this.start = start;
  }

  [Symbol.iterator](): Generator<Op, T, unknown> {
    return this.start();
  }

  /**
   * Effects are not promises.  This trap exists so that `await ctx.step(...)`
   * fails loudly instead of silently doing nothing.
   */
  then(): never {
    throw new TypeError(AWAIT_HINT);
  }
}

/** Wraps a single operation as an effect. */
export function perform<T>(op: Op): Effect<T> {
  return new Effect<T>(function* () {
    return (yield op) as T;
  });
}

/** Builds an effect out of a generator that may perform several operations. */
export function effect<T>(body: () => Generator<Op, T, unknown>): Effect<T> {
  return new Effect<T>(body);
}

export function isEffect(value: unknown): value is Effect<unknown> {
  return value instanceof Effect;
}
