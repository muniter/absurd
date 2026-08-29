import assert from "node:assert/strict";
import { describe, it, before, beforeEach } from "node:test";
import {
  createClient,
  drain,
  pool,
  randomQueueName,
  setFakeNow,
} from "./support.ts";
import type { Absurd } from "../src/index.ts";

describe("generator SDK against Postgres", () => {
  let absurd: Absurd;
  let queueName: string;
  let childQueueName: string;
  let childAbsurd: Absurd;

  before(async () => {
    queueName = randomQueueName();
    childQueueName = randomQueueName("child");
    absurd = await createClient(queueName);
    childAbsurd = await createClient(childQueueName);
  });

  beforeEach(async () => {
    await setFakeNow(null);
  });

  async function taskRow(taskID: string) {
    const { rows } = await pool.query(
      `SELECT * FROM absurd.t_${queueName} WHERE task_id = $1`,
      [taskID],
    );
    return rows[0] ?? null;
  }

  async function runRows(taskID: string) {
    const { rows } = await pool.query(
      `SELECT * FROM absurd.r_${queueName} WHERE task_id = $1 ORDER BY attempt`,
      [taskID],
    );
    return rows;
  }

  it("runs a task to completion and stores its result", async () => {
    absurd.registerTask(
      { name: "greet" },
      function* (params: { name: string }, ctx) {
        const greeting = yield* ctx.step("build", () => `hello ${params.name}`);
        return { greeting, attempt: ctx.attempt };
      },
    );

    const { taskID } = await absurd.spawn("greet", { name: "world" });
    await drain(absurd);

    const task = await taskRow(taskID);
    assert.equal(task.state, "completed");
    assert.deepEqual(task.completed_payload, {
      greeting: "hello world",
      attempt: 1,
    });
  });

  it("replays checkpoints instead of redoing steps after a failure", async () => {
    let sideEffects = 0;
    let failures = 0;

    absurd.registerTask({ name: "flaky" }, function* (_params, ctx) {
      const value = yield* ctx.step("durable", () => {
        sideEffects += 1;
        return sideEffects;
      });
      yield* ctx.step("explode", () => {
        failures += 1;
        if (failures === 1) {
          throw new Error("boom");
        }
        return "ok";
      });
      return value;
    });

    const { taskID } = await absurd.spawn("flaky", null, {
      maxAttempts: 3,
      retryStrategy: { kind: "fixed", baseSeconds: 0 },
    });

    await drain(absurd);

    const task = await taskRow(taskID);
    assert.equal(task.state, "completed");
    assert.equal(task.completed_payload, 1);
    assert.equal(sideEffects, 1, "the durable step must only run once");
    assert.equal((await runRows(taskID)).length, 2);
  });

  it("suspends for a sleep and resumes on the next run", async () => {
    const base = new Date("2026-05-01T10:00:00Z");
    await setFakeNow(base);

    const phases: string[] = [];
    absurd.registerTask({ name: "napper" }, function* (_params, ctx) {
      phases.push("start");
      yield* ctx.sleepFor("nap", 3600);
      phases.push("wake");
      return "rested";
    });

    const { taskID, runID } = await absurd.spawn("napper", null);
    await drain(absurd);

    const { rows: sleepingRuns } = await pool.query(
      `SELECT state, available_at FROM absurd.r_${queueName} WHERE run_id = $1`,
      [runID],
    );
    assert.equal(sleepingRuns[0].state, "sleeping");
    assert.deepEqual(phases, ["start"]);

    await setFakeNow(new Date(base.getTime() + 3600 * 1000 + 1000));
    await drain(absurd);

    const task = await taskRow(taskID);
    assert.equal(task.state, "completed");
    assert.equal(task.completed_payload, "rested");
    assert.deepEqual(phases, ["start", "start", "wake"]);
  });

  it("waits for an event and receives its payload", async () => {
    const eventName = randomQueueName("evt");

    absurd.registerTask({ name: "waiter" }, function* (_params, ctx) {
      const outcome = yield* ctx.awaitEvent(eventName, { timeout: 600 });
      return outcome.received ? { got: outcome.payload } : { got: null };
    });

    const { taskID, runID } = await absurd.spawn("waiter", null);
    await drain(absurd);

    const { rows } = await pool.query(
      `SELECT state, wake_event FROM absurd.r_${queueName} WHERE run_id = $1`,
      [runID],
    );
    assert.equal(rows[0].state, "sleeping");
    assert.equal(rows[0].wake_event, eventName);

    await absurd.emitEvent(eventName, { value: 42 });
    await drain(absurd);

    const task = await taskRow(taskID);
    assert.equal(task.state, "completed");
    assert.deepEqual(task.completed_payload, { got: { value: 42 } });
  });

  it("reports an event timeout as a value instead of throwing", async () => {
    const eventName = randomQueueName("evt_timeout");
    const base = new Date("2026-05-01T11:00:00Z");
    await setFakeNow(base);

    absurd.registerTask({ name: "impatient" }, function* (_params, ctx) {
      const outcome = yield* ctx.awaitEvent(eventName, { timeout: 600 });
      return { received: outcome.received };
    });

    const { taskID } = await absurd.spawn("impatient", null);
    await drain(absurd);

    await setFakeNow(new Date(base.getTime() + 601 * 1000));
    await drain(absurd);

    const task = await taskRow(taskID);
    assert.equal(task.state, "completed");
    assert.deepEqual(task.completed_payload, { received: false });
  });

  it("stops a cancelled run without the body observing an exception", async () => {
    let reachedEnd = false;
    let sawError: unknown = null;

    absurd.registerTask({ name: "cancellable" }, function* (_params, ctx) {
      yield* ctx.step("cancel-myself", async () => {
        await absurd.cancelTask(ctx.taskID);
        return "cancelled";
      });
      try {
        yield* ctx.step("after-cancel", () => "unreachable");
        reachedEnd = true;
      } catch (err) {
        sawError = err;
      }
      return "done";
    });

    const { taskID } = await absurd.spawn("cancellable", null);
    await drain(absurd);

    const task = await taskRow(taskID);
    assert.equal(task.state, "cancelled");
    assert.equal(reachedEnd, false);
    assert.equal(sawError, null);
  });

  it("spawns and waits for a child task in another queue", async () => {
    childAbsurd.registerTask(
      { name: "child" },
      function* (params: { n: number }, ctx) {
        return yield* ctx.step("double", () => params.n * 2);
      },
    );
    absurd.registerTask({ name: "parent" }, function* (_params, ctx) {
      const child = yield* ctx.spawn(
        "child",
        { n: 21 },
        { queue: childQueueName },
      );
      const result = yield* ctx.awaitTaskResult(child.taskID, {
        queue: childQueueName,
        timeout: 10,
      });
      return result;
    });

    const { taskID } = await absurd.spawn("parent", null);

    const parentWork = drain(absurd);
    // The child lives in its own queue and is worked by its own client.
    for (let i = 0; i < 40; i += 1) {
      if ((await drain(childAbsurd)) > 0) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    await parentWork;

    const task = await taskRow(taskID);
    assert.equal(task.state, "completed");
    assert.deepEqual(task.completed_payload, {
      state: "completed",
      result: 42,
    });
  });

  it("defers tasks it does not know about", async () => {
    const { taskID, runID } = await absurd.spawn("not-registered", null, {
      queue: queueName,
    });
    await drain(absurd);

    const { rows } = await pool.query(
      `SELECT state, failure_reason FROM absurd.r_${queueName} WHERE run_id = $1`,
      [runID],
    );
    assert.equal(rows[0].state, "sleeping");
    assert.equal(rows[0].failure_reason, null);
    assert.equal((await taskRow(taskID)).state, "sleeping");
  });

  it("records a failure payload when the body throws", async () => {
    absurd.registerTask({ name: "always-fails" }, function* (_params, ctx) {
      yield* ctx.step("boom", () => {
        throw new Error("nope");
      });
      return "unreachable";
    });

    const { taskID } = await absurd.spawn("always-fails", null, {
      maxAttempts: 1,
    });
    await drain(absurd);

    const task = await taskRow(taskID);
    assert.equal(task.state, "failed");

    const runs = await runRows(taskID);
    assert.equal(runs[0].state, "failed");
    assert.equal(
      (runs[0].failure_reason as { message: string }).message,
      "nope",
    );
  });

  it("runs a worker loop end to end", async () => {
    const workerQueue = randomQueueName("worker");
    const workerAbsurd = await createClient(workerQueue);
    workerAbsurd.registerTask(
      { name: "sum" },
      function* (params: { a: number; b: number }, ctx) {
        return yield* ctx.step("add", () => params.a + params.b);
      },
    );

    const worker = await workerAbsurd.startWorker({
      concurrency: 2,
      pollInterval: 0.02,
      claimTimeout: 30,
      fatalOnLeaseTimeout: false,
    });

    const { taskID } = await workerAbsurd.spawn("sum", { a: 2, b: 3 });
    const result = await workerAbsurd.awaitTaskResult(taskID, { timeout: 10 });
    await worker.close();

    assert.deepEqual(result, { state: "completed", result: 5 });
  });
});
