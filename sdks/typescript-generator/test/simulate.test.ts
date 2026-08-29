import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Simulation, simulateTask } from "../src/simulate.ts";
import type { TaskContext } from "../src/context.ts";
import type { TaskBody } from "../src/driver.ts";

const T0 = Date.UTC(2026, 0, 1);

describe("Simulation", () => {
  it("replays checkpoints instead of redoing work", async () => {
    let calls = 0;
    const body = function* (ctx: TaskContext): TaskBody<string> {
      const value = yield* ctx.step("expensive", () => {
        calls += 1;
        return `run-${calls}`;
      });
      yield* ctx.sleepFor("cooldown", 3600);
      return value;
    };

    const sim = new Simulation(body, { now: T0 });

    const first = await sim.run();
    assert.deepEqual(first.outcome, { kind: "suspended", reason: "sleep" });
    assert.equal(calls, 1);
    assert.equal(sim.scheduledRunAt, T0 + 3600 * 1000);

    sim.advanceToScheduledRun();
    const second = await sim.run();
    assert.deepEqual(second.outcome, { kind: "completed", result: "run-1" });
    assert.equal(calls, 1, "the step must not run twice");
  });

  it("runs a whole workflow to completion across suspensions", async () => {
    const seen: string[] = [];
    const outcome = await simulateTask(
      function* (ctx) {
        seen.push("start");
        yield* ctx.step("charge", () => "charged");
        yield* ctx.sleepFor("wait-a-day", 86400);
        yield* ctx.step("ship", () => "shipped");
        yield* ctx.sleepFor("wait-again", 60);
        return "delivered";
      },
      { now: T0 },
    );

    assert.deepEqual(outcome, { kind: "completed", result: "delivered" });
    // The body restarts from the top on every run.
    assert.deepEqual(seen, ["start", "start", "start"]);
  });

  it("delivers events that were emitted before the wait", async () => {
    const sim = new Simulation(
      function* (ctx) {
        const outcome = yield* ctx.awaitEvent("approved");
        return outcome.received ? outcome.payload : "nothing";
      },
      { now: T0, events: { approved: { by: "alice" } } },
    );

    const run = await sim.run();
    assert.deepEqual(run.outcome, {
      kind: "completed",
      result: { by: "alice" },
    });
  });

  it("suspends until an event arrives", async () => {
    const sim = new Simulation(
      function* (ctx) {
        const outcome = yield* ctx.awaitEvent("approved");
        return outcome.received ? outcome.payload : "nothing";
      },
      { now: T0 },
    );

    const first = await sim.run();
    assert.deepEqual(first.outcome, { kind: "suspended", reason: "event" });

    sim.emit("approved", { by: "bob" });
    const second = await sim.run();
    assert.deepEqual(second.outcome, {
      kind: "completed",
      result: { by: "bob" },
    });
  });

  it("reports an event timeout as a value, not an exception", async () => {
    const outcome = await simulateTask(
      function* (ctx) {
        const result = yield* ctx.awaitEvent("approved", { timeout: 30 });
        if (!result.received) {
          return `timed out: ${result.reason}`;
        }
        return "approved";
      },
      { now: T0 },
    );

    assert.deepEqual(outcome, {
      kind: "completed",
      result: "timed out: timeout",
    });
  });

  it("records spawned tasks and emitted events", async () => {
    const sim = new Simulation(
      function* (ctx) {
        const child = yield* ctx.spawn("child", { n: 1 }, { queue: "other" });
        yield* ctx.emitEvent("spawned", { taskID: child.taskID });
        return child.taskID;
      },
      { now: T0 },
    );

    const run = await sim.run();
    assert.equal(run.outcome.kind, "completed");
    assert.equal(run.spawned.length, 1);
    assert.equal(run.spawned[0].taskName, "child");
    assert.deepEqual(run.emitted, [
      { eventName: "spawned", payload: { taskID: run.spawned[0].taskID } },
    ]);
  });

  it("polls for another task's result on a virtual clock", async () => {
    let polls = 0;
    const run = await new Simulation(
      function* (ctx) {
        return yield* ctx.awaitTaskResult("child-1", { queue: "other" });
      },
      {
        now: T0,
        queueName: "default",
        taskResults: { "child-1": { state: "running" } },
        intercept: (op) => {
          if (op.kind === "fetchTaskResult") {
            polls += 1;
            if (polls > 3) {
              return {
                kind: "value",
                value: { state: "completed", result: { ok: true } },
              };
            }
          }
          return undefined;
        },
      },
    ).run();

    assert.deepEqual(run.outcome, {
      kind: "completed",
      result: { state: "completed", result: { ok: true } },
    });
    assert.equal(polls, 4);
  });

  it("times out waiting for another task without writing a checkpoint", async () => {
    const sim = new Simulation(
      function* (ctx) {
        return yield* ctx.awaitTaskResult("child-1", {
          queue: "other",
          timeout: 1,
        });
      },
      {
        now: T0,
        taskResults: { "child-1": { state: "running" } },
      },
    );

    const run = await sim.run();
    assert.deepEqual(run.outcome, {
      kind: "completed",
      result: { state: "timeout" },
    });
    assert.deepEqual(sim.checkpoints, {});
  });

  it("supports async generator bodies", async () => {
    const outcome = await simulateTask(
      async function* (ctx) {
        const a = yield* ctx.step("a", () => 1);
        await Promise.resolve();
        const b = yield* ctx.step("b", async () => a + 1);
        return a + b;
      },
      { now: T0 },
    );

    assert.deepEqual(outcome, { kind: "completed", result: 3 });
  });

  it("lets a test inject cancellation at a chosen operation", async () => {
    let reachedEnd = false;
    const outcome = await simulateTask(
      function* (ctx) {
        yield* ctx.step("first", () => 1);
        yield* ctx.step("second", () => 2);
        reachedEnd = true;
        return "done";
      },
      {
        now: T0,
        intercept: (op) =>
          op.kind === "checkpointWrite" && op.name === "second"
            ? { kind: "control", signal: { kind: "cancelled" } }
            : undefined,
      },
    );

    assert.deepEqual(outcome, { kind: "cancelled" });
    assert.equal(reachedEnd, false);
  });

  it("round trips checkpoint values through JSON like the database does", async () => {
    const sim = new Simulation(
      function* (ctx) {
        return yield* ctx.step("date", () => ({ when: new Date(T0) }));
      },
      { now: T0 },
    );

    await sim.run();
    assert.deepEqual(sim.checkpoints, {
      date: { when: new Date(T0).toISOString() },
    });
  });
});
