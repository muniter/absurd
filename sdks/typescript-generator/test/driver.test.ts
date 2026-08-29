import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  driveTask,
  type OpInterpreter,
  type OpOutcome,
} from "../src/driver.ts";
import { TaskContext } from "../src/context.ts";
import type { Op } from "../src/ops.ts";
import type { JsonValue, Log } from "../src/types.ts";

const silentLog: Log = {
  log: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};

function makeContext(overrides: Partial<{ wakeEvent: string | null }> = {}) {
  return new TaskContext({
    log: silentLog,
    taskID: "task-1",
    runID: "run-1",
    attempt: 1,
    queueName: "default",
    headers: { trace: "abc" },
    wakeEvent: overrides.wakeEvent ?? null,
    eventPayload: null,
    claimTimeout: 120,
  });
}

/** An interpreter driven by a table of canned answers, keyed by op kind. */
class ScriptedInterpreter implements OpInterpreter {
  readonly seen: Op[] = [];
  private readonly answers: Partial<
    Record<Op["kind"], (op: any, index: number) => OpOutcome>
  >;
  private readonly checkpoints = new Map<string, JsonValue>();

  constructor(
    answers: Partial<
      Record<Op["kind"], (op: any, index: number) => OpOutcome>
    > = {},
  ) {
    this.answers = answers;
  }

  async execute(op: Op): Promise<OpOutcome> {
    const index = this.seen.length;
    this.seen.push(op);
    const custom = this.answers[op.kind];
    if (custom) {
      return custom(op, index);
    }
    switch (op.kind) {
      case "checkpointRead":
        return this.checkpoints.has(op.name)
          ? {
              kind: "value",
              value: { found: true, state: this.checkpoints.get(op.name) },
            }
          : { kind: "value", value: { found: false } };
      case "checkpointWrite":
        this.checkpoints.set(op.name, op.value);
        return { kind: "value", value: undefined };
      case "call":
        try {
          return { kind: "value", value: await op.fn() };
        } catch (error) {
          return { kind: "error", error };
        }
      case "now":
      case "currentTime":
        return { kind: "value", value: 1_000_000 };
      case "suspend":
        return {
          kind: "control",
          signal: { kind: "suspended", reason: op.reason },
        };
      default:
        return { kind: "value", value: undefined };
    }
  }
}

describe("driveTask", () => {
  it("completes and returns the body's value", async () => {
    const ctx = makeContext();
    const interpreter = new ScriptedInterpreter();

    const outcome = await driveTask(
      (function* () {
        const a = yield* ctx.step("one", () => 1);
        const b = yield* ctx.step("two", async () => a + 1);
        return { a, b };
      })(),
      interpreter,
    );

    assert.deepEqual(outcome, { kind: "completed", result: { a: 1, b: 2 } });
  });

  it("stops the body at a suspension without unwinding it", async () => {
    const ctx = makeContext();
    const interpreter = new ScriptedInterpreter();
    const reached: string[] = [];

    const outcome = await driveTask(
      (function* () {
        reached.push("before");
        yield* ctx.sleepFor("nap", 60);
        reached.push("after");
        return "done";
      })(),
      interpreter,
    );

    assert.deepEqual(outcome, { kind: "suspended", reason: "sleep" });
    assert.deepEqual(reached, ["before"]);
  });

  it("cannot have its suspension swallowed by a catch-all in the body", async () => {
    const ctx = makeContext();
    const interpreter = new ScriptedInterpreter();
    let swallowed = false;

    const outcome = await driveTask(
      (function* () {
        try {
          yield* ctx.sleepFor("nap", 60);
        } catch {
          // In an exception based SDK this would silently eat the suspension.
          swallowed = true;
        }
        return "kept going";
      })(),
      interpreter,
    );

    assert.deepEqual(outcome, { kind: "suspended", reason: "sleep" });
    assert.equal(swallowed, false);
  });

  it("does not run finally blocks on suspension by default", async () => {
    const ctx = makeContext();
    const interpreter = new ScriptedInterpreter();
    let cleanups = 0;

    const outcome = await driveTask(
      (function* () {
        try {
          yield* ctx.sleepFor("nap", 60);
          return "done";
        } finally {
          cleanups += 1;
        }
      })(),
      interpreter,
    );

    assert.equal(outcome.kind, "suspended");
    assert.equal(cleanups, 0);
  });

  it("runs finally blocks on suspension when finalizeOnSuspend is set", async () => {
    const ctx = makeContext();
    const interpreter = new ScriptedInterpreter();
    let cleanups = 0;

    const outcome = await driveTask(
      (function* () {
        try {
          yield* ctx.sleepFor("nap", 60);
          return "done";
        } finally {
          cleanups += 1;
        }
      })(),
      interpreter,
      { finalizeOnSuspend: true },
    );

    assert.equal(outcome.kind, "suspended");
    assert.equal(cleanups, 1);
  });

  it("reports cancellation without the body ever seeing it", async () => {
    const ctx = makeContext();
    const interpreter = new ScriptedInterpreter({
      checkpointWrite: () => ({
        kind: "control",
        signal: { kind: "cancelled" },
      }),
    });
    let observed: unknown = null;
    let afterStep = false;

    const outcome = await driveTask(
      (function* () {
        try {
          yield* ctx.step("work", () => "value");
          afterStep = true;
        } catch (err) {
          observed = err;
        }
        return "done";
      })(),
      interpreter,
    );

    assert.deepEqual(outcome, { kind: "cancelled" });
    assert.equal(observed, null);
    assert.equal(afterStep, false);
  });

  it("reports a lost lease as an abandoned run", async () => {
    const ctx = makeContext();
    const interpreter = new ScriptedInterpreter({
      heartbeat: () => ({
        kind: "control",
        signal: { kind: "abandoned", reason: "run is no longer active" },
      }),
    });

    const outcome = await driveTask(
      (function* () {
        yield* ctx.heartbeat();
        return "done";
      })(),
      interpreter,
    );

    assert.equal(outcome.kind, "abandoned");
  });

  it("throws real errors into the body so try/catch still works", async () => {
    const ctx = makeContext();
    const interpreter = new ScriptedInterpreter();
    const seen: string[] = [];

    const outcome = await driveTask(
      (function* () {
        try {
          yield* ctx.step("boom", () => {
            throw new Error("kaboom");
          });
        } catch (err) {
          seen.push((err as Error).message);
        }
        return yield* ctx.step("recover", () => "recovered");
      })(),
      interpreter,
    );

    assert.deepEqual(seen, ["kaboom"]);
    assert.deepEqual(outcome, { kind: "completed", result: "recovered" });
  });

  it("reports uncaught body errors as a failure", async () => {
    const ctx = makeContext();
    const interpreter = new ScriptedInterpreter();

    const outcome = await driveTask(
      (function* () {
        yield* ctx.step("boom", () => {
          throw new Error("kaboom");
        });
        return "unreachable";
      })(),
      interpreter,
    );

    assert.equal(outcome.kind, "failed");
    assert.equal((outcome as { error: Error }).error.message, "kaboom");
  });

  it("supports async generator bodies", async () => {
    const ctx = makeContext();
    const interpreter = new ScriptedInterpreter();

    const outcome = await driveTask(
      (async function* () {
        const value = yield* ctx.step("one", () => 21);
        await Promise.resolve();
        return value * 2;
      })(),
      interpreter,
    );

    assert.deepEqual(outcome, { kind: "completed", result: 42 });
  });

  it("fails loudly when a body returns an effect instead of yielding it", async () => {
    const ctx = makeContext();
    const interpreter = new ScriptedInterpreter();

    const outcome = await driveTask(
      (function* () {
        return ctx.step("one", () => 1) as never;
      })(),
      interpreter,
    );

    assert.equal(outcome.kind, "failed");
    assert.match(
      String((outcome as { error: Error }).error.message),
      /must be consumed with `yield\*`/,
    );
  });

  it("numbers repeated step names", async () => {
    const ctx = makeContext();
    const interpreter = new ScriptedInterpreter();

    await driveTask(
      (function* () {
        yield* ctx.step("same", () => 1);
        yield* ctx.step("same", () => 2);
        return null;
      })(),
      interpreter,
    );

    const written = interpreter.seen
      .filter((op) => op.kind === "checkpointWrite")
      .map((op) => (op as { name: string }).name);
    assert.deepEqual(written, ["same", "same#2"]);
  });
});

describe("effects", () => {
  it("refuse to be awaited", async () => {
    const ctx = makeContext();
    await assert.rejects(
      async () => await (ctx.step("one", () => 1) as never),
      /not `await`/,
    );
  });

  it("are inert until iterated", async () => {
    const ctx = makeContext();
    let ran = false;
    ctx.step("one", () => {
      ran = true;
      return 1;
    });
    assert.equal(ran, false);
  });
});
