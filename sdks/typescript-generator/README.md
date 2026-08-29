# Absurd SDK for TypeScript (generator flavor)

A second TypeScript SDK for [Absurd](https://github.com/earendil-works/absurd),
the PostgreSQL-based durable task execution system. It speaks to exactly the
same schema as [`absurd-sdk`](../typescript) and can run side by side with it;
what differs is how a task body is written.

Task bodies here are **generator functions**. Instead of `await`ing SDK calls,
they `yield*` them:

```typescript
app.registerTask({ name: "order-fulfillment" }, function* (params, ctx) {
  const payment = yield* ctx.step("process-payment", () => charge(params));
  yield* ctx.sleepFor("settle", 86400);
  const shipped = yield* ctx.awaitEvent("shipped", { timeout: 7 * 86400 });
  return shipped.received
    ? { shipped: shipped.payload }
    : { refunded: payment };
});
```

**Warning:** _this is an early experiment and should not be used in production._

## Why a generator SDK

A durable task does not just run: it can also _stop_. It stops when it goes to
sleep, when it waits for an event, when it is cancelled, and when its lease is
lost to another worker. In an `async`/`await` SDK there is no way to hand
control back out of a half finished `await` chain, so stopping has to be
expressed as a thrown sentinel — `SuspendTask`, `CancelledTask`, `FailedTask` —
that is thrown through user code and caught by the worker at the top.

That works, but it makes ordinary JavaScript dangerous inside a task:

```typescript
// Classic SDK: all three of these are landmines.
try {
  await ctx.sleepFor("wait", 3600);
} catch (err) {
  report(err); // silently swallows the suspension, the task runs on
}

try {
  await ctx.step("work", doWork);
} finally {
  await releaseLease(); // runs on *every* suspension, not just at the end
}

await Promise.all([
  ctx.step("a", doA),
  ctx.step("b", doB), // one suspension rejects the other's checkpoint write
]);
```

With generators the runtime keeps the ability to _not resume_ the body. Control
flow is a value the driver returns, never an exception the body can observe:

```typescript
const outcome = await driveTask(body, interpreter);
// { kind: "completed", result }
// { kind: "failed", error }        <- a genuine error from your code
// { kind: "suspended", reason }    <- sleeping or waiting for an event
// { kind: "cancelled" }            <- task cancelled mid-run
// { kind: "abandoned", reason }    <- this run no longer owns the task
```

Concretely, this SDK gives you:

- **A `catch` cannot swallow a suspension.** A suspended body is abandoned, not
  unwound, so no handler in the task ever sees it.
- **`finally` does not run on suspension.** A suspended task has not finished;
  running its cleanup once per attempt was never what you wanted. Set
  `drive: { finalizeOnSuspend: true }` if you do want it.
- **Timeouts are values.** `ctx.awaitEvent(...)` returns
  `{ received: false, reason: "timeout" }` instead of throwing `TimeoutError`,
  so the compiler makes you handle the case.
- **Real errors stay real.** If your step function throws, the error is thrown
  _into_ the generator at the `yield*`, so `try`/`catch` works exactly as you
  expect.
- **Task bodies are testable without Postgres.** A body only yields
  descriptions of work, so [`Simulation`](#testing-without-a-database) can run a
  multi-day workflow, including its suspensions and replays, in a millisecond.

The cost is the `yield*` keyword on every SDK call, and that forgetting it is a
new kind of mistake. Both are checked: effects are not thenable (awaiting one
throws with an explanation) and returning one from a body fails the run with a
clear message.

## Installation

```bash
npm install absurd-sdk-generator
```

Examples are intended to run directly on modern Node.js with native TypeScript
type stripping; no transpilation step is required.

## Prerequisites

The database needs the Absurd schema, exactly as for the classic SDK:

```bash
uvx absurdctl init -d your-database-name
uvx absurdctl create-queue -d your-database-name default
```

## Quick start

If you omit `db`, the client uses `ABSURD_DATABASE_URL`, then `PGDATABASE`,
then `postgresql://localhost/absurd`.

```typescript
import { Absurd } from "absurd-sdk-generator";

const app = new Absurd({ db: "postgresql://localhost/mydb" });

app.registerTask({ name: "order-fulfillment" }, function* (params, ctx) {
  // Each step is checkpointed: on a later run it is replayed, not re-executed.
  const payment = yield* ctx.step("process-payment", async () => {
    return { paymentId: `pay-${params.orderId}`, amount: params.amount };
  });

  const inventory = yield* ctx.step("reserve-inventory", async () => {
    return { reservedItems: params.items };
  });

  return { payment, inventory };
});

await app.spawn("order-fulfillment", { orderId: "1", amount: 10, items: [] });
await app.startWorker({ concurrency: 4 });
```

## Writing task bodies

A task body is a generator function (`function*`) or an async generator
function (`async function*`). Everything the context offers is an _effect_,
consumed with `yield*`:

```typescript
app.registerTask({ name: "report" }, function* (params, ctx) {
  // Durable: checkpointed, replayed on later runs.
  const rows = yield* ctx.step("query", () => db.query(params.sql));

  // Not durable: runs on every run, useful for cheap pure work.
  const formatted = yield* ctx.run(() => format(rows));

  // Suspends the run; the body is abandoned and resumed from the top later.
  yield* ctx.sleepFor("cooldown", 3600);

  // Waiting: the timeout is part of the result type.
  const approval = yield* ctx.awaitEvent(`approve:${params.id}`, {
    timeout: 86400,
  });
  if (!approval.received) {
    return { status: "expired" };
  }

  // Fan out to another queue and wait for the child's terminal state.
  const child = yield* ctx.spawn("render", { rows }, { queue: "rendering" });
  const result = yield* ctx.awaitTaskResult(child.taskID, {
    queue: "rendering",
    timeout: 600,
  });

  return { status: result.state, formatted };
});
```

An `async function*` body may also `await` directly, at the cost of the
non-determinism that keeps the body replayable and simulatable:

```typescript
app.registerTask({ name: "hybrid" }, async function* (params, ctx) {
  const config = await loadConfig(); // plain await, not durable
  return yield* ctx.step("use", () => run(config));
});
```

### Context reference

| Effect                                                       | Result                | Notes                                                                     |
| ------------------------------------------------------------ | --------------------- | ------------------------------------------------------------------------- |
| `ctx.step(name, fn)`                                         | `T`                   | Durable checkpoint; `fn` runs once per task                               |
| `ctx.beginStep(name)` / `ctx.completeStep(handle, value)`    | `StepHandle<T>` / `T` | A step split across two places                                            |
| `ctx.run(fn)`                                                | `T`                   | Async work without a checkpoint                                           |
| `ctx.sleepFor(name, seconds)` / `ctx.sleepUntil(name, date)` | `void`                | Suspends the run                                                          |
| `ctx.awaitEvent(name, opts)`                                 | `EventOutcome`        | `{ received: true, payload }` or `{ received: false, reason: "timeout" }` |
| `ctx.awaitTaskResult(id, opts)`                              | `AwaitTaskOutcome`    | A task snapshot, or `{ state: "timeout" }`                                |
| `ctx.spawn(name, params, opts)`                              | `SpawnResult`         | Enqueue another task                                                      |
| `ctx.emitEvent(name, payload)`                               | `void`                | First emit per name wins                                                  |
| `ctx.heartbeat(seconds?)`                                    | `void`                | Extend the lease during long work                                         |
| `ctx.now()` / `ctx.currentTime()`                            | `number`              | Worker clock / scheduler clock                                            |

`ctx.taskID`, `ctx.runID`, `ctx.attempt` and `ctx.headers` are plain properties,
not effects.

Repeated step names are numbered automatically (`fetch`, `fetch#2`, ...), so a
step inside a loop gets one checkpoint per iteration.

## Testing without a database

Because a task body only yields descriptions of work, it can be run against an
in-memory interpreter with a virtual clock. Sleeps do not sleep, and a workflow
that spans a week settles instantly:

```typescript
import { Simulation } from "absurd-sdk-generator";

const sim = new Simulation((ctx) => fulfillOrder({ id: "1" }, ctx));

const first = await sim.run();
// { outcome: { kind: "suspended", reason: "sleep" }, ops: [...] }

sim.advanceToScheduledRun();
sim.emit("shipped", { carrier: "post" });

const outcome = await sim.runToCompletion();
// { kind: "completed", result: { status: "fulfilled", ... } }

sim.checkpoints; // exactly what would have been written to Postgres
sim.runs; // how many runs it took
```

`intercept` lets a test answer any operation itself, which is how failures,
cancellation and lost leases are exercised:

```typescript
await simulateTask(body, {
  intercept: (op) =>
    op.kind === "checkpointWrite" && op.name === "ship"
      ? { kind: "control", signal: { kind: "cancelled" } }
      : undefined,
});
```

See [`examples/testing.ts`](examples/testing.ts) for a runnable version.

## Architecture

```
task body (generator)  ->  Op         ->  interpreter  ->  Postgres
      ^                                        |
      +------------- value / error ------------+
      (or: not resumed at all, on a control signal)
```

- **`ops.ts`** — the operation vocabulary (`step` is composed from
  `checkpointRead`, `call` and `checkpointWrite`) and `Effect`.
- **`context.ts`** — builds effects. Performs no I/O.
- **`driver.ts`** — `driveTask()`, the loop that resumes or abandons the body.
- **`interpreter.ts`** — the only place that talks to Postgres during a run.
- **`simulate.ts`** — the in-memory interpreter and `Simulation`.
- **`client.ts`** — `Absurd`: queues, spawning, the worker loop.

Swapping the interpreter is all it takes to run task bodies somewhere else,
which is what the test harness does.

## Relationship to `absurd-sdk`

Both SDKs use the same stored procedures, the same checkpoint names and the same
queue tables, so a task written against one can be replaced by a task written
against the other without touching the database. What is _not_ shared is the
handler signature: a generator body is not an async function, so registrations
have to move together with the task.

Differences worth knowing:

|                           | `absurd-sdk`                 | `absurd-sdk-generator`                 |
| ------------------------- | ---------------------------- | -------------------------------------- |
| Body                      | `async (params, ctx) => ...` | `function* (params, ctx) { ... }`      |
| SDK calls                 | `await ctx.step(...)`        | `yield* ctx.step(...)`                 |
| Suspension                | throws `SuspendTask`         | body is abandoned                      |
| Cancellation              | throws `CancelledTask`       | `{ kind: "cancelled" }`                |
| Event timeout             | throws `TimeoutError`        | `{ received: false }`                  |
| `awaitTaskResult` timeout | throws `TimeoutError`        | `{ state: "timeout" }`                 |
| Sleep clock               | worker's `Date.now()`        | the database's `absurd.current_time()` |
| Unit testing              | needs Postgres               | `Simulation`, no Postgres              |

## Development

```bash
npm install
npm run type-check
npm test                 # starts Postgres with testcontainers
npm run test:unit        # driver and simulation tests only, no database

# run the database tests against an existing Postgres instead of Docker
# (its `absurd` schema is dropped and recreated)
ABSURD_TEST_DATABASE_URL=postgresql://localhost/absurd_test npm test
```

## License

Apache-2.0
