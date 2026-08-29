/**
 * The driver: turns a task body (a generator of operations) into an outcome.
 *
 * This is the piece that makes throwing for control flow unnecessary.  When a
 * run cannot continue (it suspended for a sleep or an event, or the task was
 * cancelled, or the lease was lost) the driver simply stops resuming the
 * generator and returns a value describing what happened.  User code is never
 * unwound by a sentinel exception, so a stray `catch (err) {}` or
 * `finally { ... }` in a task body cannot corrupt the run.
 */
import { Effect, type Op, type SuspendReason } from "./ops.ts";

/**
 * A task body.  Both `function*` and `async function*` bodies are supported;
 * an async body may `await` directly, a sync body uses `yield* ctx.run(...)`.
 */
export type TaskBody<R> = Generator<Op, R, any> | AsyncGenerator<Op, R, any>;

/**
 * Why a run stopped without producing a result.  None of these are errors.
 */
export type ControlSignal =
  /** The run gave up its slot on purpose and will be resumed later. */
  | { kind: "suspended"; reason: SuspendReason }
  /** The task was cancelled while the run was in flight. */
  | { kind: "cancelled" }
  /** This run no longer owns the task (lease lost, run already failed). */
  | { kind: "abandoned"; reason: string };

/** What an interpreter answers with when asked to execute an operation. */
export type OpOutcome =
  /** The operation produced a value; the generator is resumed with it. */
  | { kind: "value"; value: unknown }
  /** The operation failed; the error is thrown *into* the generator. */
  | { kind: "error"; error: unknown }
  /** The run cannot continue; the generator is abandoned. */
  | { kind: "control"; signal: ControlSignal };

export interface OpInterpreter {
  execute(op: Op): Promise<OpOutcome>;
}

/** The result of driving a task body to a stopping point. */
export type TaskOutcome<R> =
  | { kind: "completed"; result: R }
  | { kind: "failed"; error: unknown }
  | ControlSignal;

export interface DriveOptions {
  /**
   * When a run is suspended or cancelled the generator is abandoned by
   * default, which means `finally` blocks in the task body do *not* run: a
   * suspended task has not finished, it is merely paused, and its cleanup
   * would otherwise run once per attempt.
   *
   * Set this to true if your task bodies hold non durable resources that must
   * be released on suspension.  `return()` is then called on the generator,
   * which runs `finally` blocks.
   */
  finalizeOnSuspend?: boolean;
}

const RETURNED_EFFECT_HINT =
  "A task body returned an Effect. Effects must be consumed with `yield*`, " +
  "for example `return yield* ctx.step(...)`.";

/**
 * Drives `body` until it completes, fails, or gives up the run.
 *
 * Never throws for control flow: everything is reported through the returned
 * value.  Errors raised by the task body itself are reported as
 * `{ kind: "failed" }` (they are genuine errors, not control flow).
 */
export async function driveTask<R>(
  body: TaskBody<R>,
  interpreter: OpInterpreter,
  options: DriveOptions = {},
): Promise<TaskOutcome<R>> {
  let resume:
    | { kind: "next"; value: unknown }
    | { kind: "throw"; error: unknown } = {
    kind: "next",
    value: undefined,
  };

  for (;;) {
    let step: IteratorResult<Op, R>;
    try {
      step =
        resume.kind === "next"
          ? await body.next(resume.value)
          : await body.throw(resume.error);
    } catch (error) {
      return { kind: "failed", error };
    }

    if (step.done) {
      if (step.value instanceof Effect) {
        return { kind: "failed", error: new TypeError(RETURNED_EFFECT_HINT) };
      }
      return { kind: "completed", result: step.value };
    }

    let outcome: OpOutcome;
    try {
      outcome = await interpreter.execute(step.value);
    } catch (error) {
      // An interpreter that throws is a bug in the interpreter, but the run
      // still has to end somewhere; treat it like a failing operation.
      outcome = { kind: "error", error };
    }

    switch (outcome.kind) {
      case "value":
        resume = { kind: "next", value: outcome.value };
        break;
      case "error":
        resume = { kind: "throw", error: outcome.error };
        break;
      case "control":
        if (options.finalizeOnSuspend) {
          try {
            await body.return(undefined as R);
          } catch {
            // Cleanup failures must not mask the control signal.
          }
        }
        return outcome.signal;
    }
  }
}
