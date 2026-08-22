import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";

import { createTestEnv, type TestEnv } from "./helpers.ts";

let env: TestEnv;
beforeEach(async () => {
  env = await createTestEnv();
});
afterEach(async () => {
  await env.close();
});

test("a slow step does not block other executions (no head-of-line blocking)", async () => {
  const { app } = env;

  let releaseSlow!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseSlow = resolve;
  });
  let slowStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    slowStarted = resolve;
  });

  const slow = app.task("slow", function* (_params: null, ctx) {
    yield* ctx.run("wait-for-gate", () => {
      slowStarted();
      return gate;
    });
    return "slow-done";
  });
  const fast = app.task("fast", function* (_params: null, ctx) {
    return yield* ctx.run("quick", () => "fast-done");
  });

  const slowSpawn = await app.spawn(slow, null);
  const worker = app.createWorker({
    workerId: "w1",
    concurrency: 2,
    batchSize: 1,
    pollIntervalMs: 20,
  });
  worker.start();
  try {
    // The worker is now stuck inside the slow step...
    await started;
    // ...but a free slot must still pick up and finish new work.
    const fastSpawn = await app.spawn(fast, null);
    const fastResult = await app.getResult(fastSpawn.executionId, {
      timeoutMs: 3_000,
    });
    assert.equal(fastResult, "fast-done");
    assert.equal(
      (await app.getExecution(slowSpawn.executionId))!.status,
      "running",
    );

    releaseSlow();
    assert.equal(
      await app.getResult(slowSpawn.executionId, { timeoutMs: 3_000 }),
      "slow-done",
    );
  } finally {
    releaseSlow();
    await worker.stop();
  }
});

test("stop() drains in-flight executions gracefully", async () => {
  const { app } = env;
  let finished = 0;

  const task = app.task("drainee", function* (_params: null, ctx) {
    yield* ctx.run("work", async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      finished += 1;
    });
    return "ok";
  });

  const spawns = await Promise.all([
    app.spawn(task, null),
    app.spawn(task, null),
  ]);
  const worker = app.createWorker({
    workerId: "w1",
    concurrency: 2,
    pollIntervalMs: 10,
  });
  worker.start();
  // Give the loop a moment to claim both, then stop while they're mid-step.
  await new Promise((resolve) => setTimeout(resolve, 25));
  await worker.stop();

  assert.equal(finished, 2);
  for (const { executionId } of spawns) {
    assert.equal((await app.getExecution(executionId))!.status, "completed");
  }
});
