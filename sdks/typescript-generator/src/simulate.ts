/**
 * In memory execution of task bodies.
 *
 * Because a task body only yields descriptions of work, it can be run without
 * Postgres: this module supplies an interpreter backed by plain maps and a
 * virtual clock.  That makes it possible to unit test workflow logic, including
 * suspension and replay across runs, in milliseconds and without a container.
 */
import { TaskContext } from "./context.ts";
import {
  driveTask,
  type ControlSignal,
  type DriveOptions,
  type OpInterpreter,
  type OpOutcome,
  type TaskBody,
  type TaskOutcome,
} from "./driver.ts";
import type { AwaitEventResult, CheckpointReadResult, Op } from "./ops.ts";
import type {
  JsonObject,
  JsonValue,
  Log,
  SpawnOptions,
  SpawnResult,
  TaskResultSnapshot,
} from "./types.ts";

export interface SpawnedTask {
  taskName: string;
  params: JsonValue;
  options: SpawnOptions;
  taskID: string;
}

export interface EmittedEvent {
  eventName: string;
  payload: JsonValue;
}

interface PendingEventWait {
  eventName: string;
  timeoutSeconds: number | null;
  deadline: number | null;
}

export interface SimulationOptions {
  /** Virtual wall clock in epoch milliseconds (defaults to `Date.now()`). */
  now?: number;
  /** Checkpoints written by earlier runs. */
  checkpoints?: Record<string, JsonValue>;
  /** Events that have already been emitted and are therefore available. */
  events?: Record<string, JsonValue>;
  /** Terminal states other tasks are in, keyed by task id. */
  taskResults?: Record<string, TaskResultSnapshot>;
  headers?: JsonObject;
  taskID?: string;
  runID?: string;
  attempt?: number;
  queueName?: string;
  claimTimeout?: number;
  log?: Log;
  drive?: DriveOptions;
  /**
   * Called before every operation.  Returning an outcome replaces the
   * operation's result, which is how a test injects cancellation or failure.
   */
  intercept?: (op: Op, index: number) => OpOutcome | undefined | void;
}

const silentLog: Log = {
  log: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};

class MemoryInterpreter implements OpInterpreter {
  readonly checkpoints: Map<string, JsonValue>;
  readonly events: Map<string, JsonValue>;
  readonly taskResults: Map<string, TaskResultSnapshot>;
  readonly spawned: SpawnedTask[] = [];
  readonly emitted: EmittedEvent[] = [];
  readonly ops: Op[] = [];
  heartbeats = 0;
  clock: number;
  scheduledRunAt: number | null = null;
  pendingEventWait: PendingEventWait | null = null;

  private readonly intercept: SimulationOptions["intercept"];
  private spawnCounter = 0;

  constructor(options: SimulationOptions, shared: SharedSimulationState) {
    this.checkpoints = shared.checkpoints;
    this.events = shared.events;
    this.taskResults = shared.taskResults;
    this.clock = shared.clock;
    this.intercept = options.intercept;
  }

  async execute(op: Op): Promise<OpOutcome> {
    const index = this.ops.length;
    this.ops.push(op);

    const intercepted = this.intercept?.(op, index);
    if (intercepted) {
      return intercepted;
    }

    switch (op.kind) {
      case "checkpointRead": {
        const found = this.checkpoints.has(op.name);
        const result: CheckpointReadResult = found
          ? { found: true, state: this.checkpoints.get(op.name) as JsonValue }
          : { found: false };
        return { kind: "value", value: result };
      }

      case "checkpointWrite":
        // Round trip through JSON, exactly like the database would.
        this.checkpoints.set(op.name, roundTrip(op.value));
        return { kind: "value", value: undefined };

      case "call":
        try {
          return { kind: "value", value: await op.fn() };
        } catch (error) {
          return { kind: "error", error };
        }

      case "now":
      case "currentTime":
        return { kind: "value", value: this.clock };

      case "delay":
        this.clock += op.ms;
        return { kind: "value", value: undefined };

      case "scheduleRun":
        this.scheduledRunAt = this.clock + op.seconds * 1000;
        return { kind: "value", value: undefined };

      case "suspend":
        return {
          kind: "control",
          signal: { kind: "suspended", reason: op.reason },
        };

      case "awaitEvent": {
        if (this.events.has(op.eventName)) {
          const payload = this.events.get(op.eventName) as JsonValue;
          this.checkpoints.set(op.checkpointName, payload);
          const result: AwaitEventResult = { suspend: false, payload };
          return { kind: "value", value: result };
        }
        this.pendingEventWait = {
          eventName: op.eventName,
          timeoutSeconds: op.timeoutSeconds,
          deadline:
            op.timeoutSeconds === null
              ? null
              : this.clock + op.timeoutSeconds * 1000,
        };
        return { kind: "value", value: { suspend: true } as AwaitEventResult };
      }

      case "emitEvent":
        this.emitted.push({
          eventName: op.eventName,
          payload: op.payload,
        });
        if (!this.events.has(op.eventName)) {
          this.events.set(op.eventName, op.payload);
        }
        return { kind: "value", value: undefined };

      case "spawn": {
        this.spawnCounter += 1;
        const taskID = `sim-task-${this.spawnCounter}`;
        this.spawned.push({
          taskName: op.taskName,
          params: op.params,
          options: op.options,
          taskID,
        });
        const result: SpawnResult = {
          taskID,
          runID: `sim-run-${this.spawnCounter}`,
          attempt: 1,
          created: true,
        };
        return { kind: "value", value: result };
      }

      case "heartbeat":
        this.heartbeats += 1;
        return { kind: "value", value: undefined };

      case "fetchTaskResult":
        return {
          kind: "value",
          value: this.taskResults.get(op.taskID) ?? null,
        };
    }
  }
}

interface SharedSimulationState {
  checkpoints: Map<string, JsonValue>;
  events: Map<string, JsonValue>;
  taskResults: Map<string, TaskResultSnapshot>;
  clock: number;
}

export interface SimulationRun<R> {
  outcome: TaskOutcome<R>;
  ops: Op[];
  spawned: SpawnedTask[];
  emitted: EmittedEvent[];
  heartbeats: number;
}

/**
 * A task body under test, together with the durable state it accumulates.
 *
 * ```ts
 * const sim = new Simulation((ctx) => myTask({ id: 1 }, ctx));
 * const first = await sim.run();          // suspends on a sleep
 * sim.advanceToScheduledRun();
 * const second = await sim.run();         // replays and finishes
 * ```
 */
export class Simulation<R = unknown> {
  private readonly body: (ctx: TaskContext) => TaskBody<R>;
  private readonly options: SimulationOptions;
  private readonly shared: SharedSimulationState;
  private lastInterpreter: MemoryInterpreter | null = null;
  private wakeEvent: string | null = null;
  private wakeEventPayload: JsonValue | null = null;
  private runCount = 0;

  constructor(
    body: (ctx: TaskContext) => TaskBody<R>,
    options: SimulationOptions = {},
  ) {
    this.body = body;
    this.options = options;
    this.shared = {
      checkpoints: new Map(Object.entries(options.checkpoints ?? {})),
      events: new Map(Object.entries(options.events ?? {})),
      taskResults: new Map(Object.entries(options.taskResults ?? {})),
      clock: options.now ?? Date.now(),
    };
  }

  /** The virtual clock in epoch milliseconds. */
  get clock(): number {
    return this.shared.clock;
  }

  /** Checkpoints durably written so far. */
  get checkpoints(): Record<string, JsonValue> {
    return Object.fromEntries(this.shared.checkpoints);
  }

  /** When the next run was scheduled, if the task suspended for a sleep. */
  get scheduledRunAt(): number | null {
    return this.lastInterpreter?.scheduledRunAt ?? null;
  }

  /** How many runs have been executed. */
  get runs(): number {
    return this.runCount;
  }

  /** Makes an event available to waiting runs. */
  emit(eventName: string, payload: JsonValue = null): void {
    if (!this.shared.events.has(eventName)) {
      this.shared.events.set(eventName, payload);
    }
  }

  /** Records a terminal state for another task, for `ctx.awaitTaskResult`. */
  setTaskResult(taskID: string, snapshot: TaskResultSnapshot): void {
    this.shared.taskResults.set(taskID, snapshot);
  }

  /** Moves the virtual clock forward. */
  advanceBy(ms: number): void {
    this.shared.clock += ms;
  }

  /** Moves the virtual clock to the time the task asked to be woken at. */
  advanceToScheduledRun(): void {
    const at = this.scheduledRunAt;
    if (at !== null && at > this.shared.clock) {
      this.shared.clock = at;
    }
  }

  /** Executes one run of the task body from the start, replaying checkpoints. */
  async run(): Promise<SimulationRun<R>> {
    const interpreter = new MemoryInterpreter(this.options, this.shared);
    const ctx = new TaskContext({
      log: this.options.log ?? silentLog,
      taskID: this.options.taskID ?? "sim-task",
      runID: `${this.options.runID ?? "sim-run"}-${this.runCount + 1}`,
      attempt: (this.options.attempt ?? 1) + this.runCount,
      queueName: this.options.queueName ?? "default",
      headers: this.options.headers ?? null,
      wakeEvent: this.wakeEvent,
      eventPayload: this.wakeEventPayload,
      claimTimeout: this.options.claimTimeout ?? 120,
    });

    this.wakeEvent = null;
    this.wakeEventPayload = null;

    const outcome = await driveTask<R>(
      this.body(ctx),
      interpreter,
      this.options.drive ?? {},
    );

    this.runCount += 1;
    this.shared.clock = interpreter.clock;
    this.lastInterpreter = interpreter;

    return {
      outcome,
      ops: interpreter.ops,
      spawned: interpreter.spawned,
      emitted: interpreter.emitted,
      heartbeats: interpreter.heartbeats,
    };
  }

  /**
   * Runs the task until it completes or fails, resolving suspensions the way
   * the database would: sleeps advance the clock, event waits are satisfied by
   * emitted events or, failing that, by their timeout.
   *
   * Returns the final outcome, which may still be a `suspended` signal if the
   * task is waiting for an event that never arrives.
   */
  async runToCompletion(
    options: { maxRuns?: number } = {},
  ): Promise<TaskOutcome<R>> {
    const maxRuns = options.maxRuns ?? 25;
    for (let i = 0; i < maxRuns; i += 1) {
      const run = await this.run();
      if (run.outcome.kind !== "suspended") {
        return run.outcome;
      }
      if (!this.resumeFromSuspension(run.outcome)) {
        return run.outcome;
      }
    }
    throw new Error(
      `Task did not settle after ${maxRuns} runs; check for a suspension loop`,
    );
  }

  private resumeFromSuspension(signal: ControlSignal): boolean {
    if (signal.kind !== "suspended") {
      return false;
    }
    if (signal.reason === "sleep") {
      this.advanceToScheduledRun();
      return true;
    }

    const wait = this.lastInterpreter?.pendingEventWait;
    if (!wait) {
      return false;
    }
    if (this.shared.events.has(wait.eventName)) {
      return true;
    }
    if (wait.deadline === null) {
      return false;
    }
    // Nothing arrived before the deadline: wake up the way the database does,
    // with the event name set and no payload.
    this.shared.clock = Math.max(this.shared.clock, wait.deadline);
    this.wakeEvent = wait.eventName;
    this.wakeEventPayload = null;
    return true;
  }
}

/**
 * Convenience wrapper that runs a task body to completion in memory.
 */
export async function simulateTask<R>(
  body: (ctx: TaskContext) => TaskBody<R>,
  options: SimulationOptions & { maxRuns?: number } = {},
): Promise<TaskOutcome<R>> {
  const simulation = new Simulation<R>(body, options);
  return await simulation.runToCompletion({ maxRuns: options.maxRuns });
}

function roundTrip(value: JsonValue): JsonValue {
  return value === undefined
    ? null
    : (JSON.parse(JSON.stringify(value)) as JsonValue);
}
