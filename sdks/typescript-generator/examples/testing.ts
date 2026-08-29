/**
 * Task bodies can be tested without a database, because they only describe the
 * work they want done.  Run with `node examples/testing.ts`.
 */
import assert from "node:assert/strict";
import { Simulation, type TaskContext } from "../src/index.ts";

type Order = { id: string; amount: number };

function* fulfillOrder(order: Order, ctx: TaskContext) {
  const charge = yield* ctx.step("charge", () => ({
    id: `ch_${order.id}`,
    amount: order.amount,
  }));

  yield* ctx.sleepFor("settlement-delay", 86400);

  const confirmation = yield* ctx.awaitEvent("shipped", { timeout: 7 * 86400 });
  if (!confirmation.received) {
    return { status: "refunded", charge };
  }
  return { status: "fulfilled", charge, shipment: confirmation.payload };
}

// A run that is never shipped ends up refunded, and the whole multi day
// timeline is simulated in well under a millisecond.
const abandoned = new Simulation((ctx) =>
  fulfillOrder({ id: "1", amount: 10 }, ctx),
);
assert.deepEqual(await abandoned.runToCompletion(), {
  kind: "completed",
  result: { status: "refunded", charge: { id: "ch_1", amount: 10 } },
});

// A run that is shipped completes, and the charge step only ever runs once
// even though the body is replayed on every run.
const shipped = new Simulation((ctx) =>
  fulfillOrder({ id: "2", amount: 20 }, ctx),
);
await shipped.run(); // suspends on the sleep
shipped.advanceToScheduledRun();
shipped.emit("shipped", { carrier: "post" });
const outcome = await shipped.runToCompletion();

assert.deepEqual(outcome, {
  kind: "completed",
  result: {
    status: "fulfilled",
    charge: { id: "ch_2", amount: 20 },
    shipment: { carrier: "post" },
  },
});
assert.equal(shipped.runs, 2);

console.log(
  "simulated %d runs, checkpoints:",
  shipped.runs,
  shipped.checkpoints,
);
