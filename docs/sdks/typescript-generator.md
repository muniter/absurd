# TypeScript SDK (generator flavor)

`absurd-sdk-generator` is a second TypeScript SDK that talks to exactly the same
Postgres schema as the **[TypeScript SDK](./typescript.md)**.  The difference is
how a task body is written: task bodies are generator functions that `yield*`
the SDK calls instead of `await`ing them.

```typescript
import { Absurd } from "absurd-sdk-generator";

const app = new Absurd({ db: "postgresql://localhost/mydb" });

app.registerTask({ name: "order-fulfillment" }, function* (params, ctx) {
  const payment = yield* ctx.step("process-payment", () => charge(params));
  yield* ctx.sleepFor("settle", 86400);
  const shipped = yield* ctx.awaitEvent("shipped", { timeout: 7 * 86400 });
  return shipped.received ? { shipped: shipped.payload } : { refunded: payment };
});

await app.startWorker({ concurrency: 4 });
```

!!! warning

    This SDK is an early experiment.  For production use prefer the
    **[TypeScript SDK](./typescript.md)**.

## Why generators

A durable task can stop as well as run: it stops to sleep, to wait for an
event, when it is cancelled, and when its lease is taken over by another
worker.  An `async`/`await` SDK cannot hand control out of a half finished
`await`, so it has to signal stopping by throwing a sentinel exception
(`SuspendTask`, `CancelledTask`, `FailedTask`) through the task body.

That makes ordinary JavaScript hazardous inside a task: a `catch (err)` around a
sleep swallows the suspension and lets the run continue, a `finally` block runs
on every suspension rather than at the end of the task, and `Promise.all()` over
two steps lets one suspension reject the other.

With a generator the runtime keeps the choice of whether to resume the body, so
none of those situations arise.  Stopping is reported as a value:

```typescript
// { kind: "completed", result }
// { kind: "failed", error }        <- a genuine error from your code
// { kind: "suspended", reason }    <- sleeping or waiting for an event
// { kind: "cancelled" }
// { kind: "abandoned", reason }    <- this run no longer owns the task
```

Errors thrown by your own step functions are still errors: they are thrown into
the generator at the `yield*`, so `try`/`catch` behaves normally.

## Installation

```bash
npm install absurd-sdk-generator
```

The schema setup is identical to the other SDKs; see
**[Database Setup and Migrations](../database.md)**.

## Effects

Everything the task context offers is an *effect*, consumed with `yield*`:

| Effect | Result |
| --- | --- |
| `ctx.step(name, fn)` | `T`, checkpointed and replayed on later runs |
| `ctx.beginStep(name)` / `ctx.completeStep(handle, value)` | a step split across two places |
| `ctx.run(fn)` | `T`, async work without a checkpoint |
| `ctx.sleepFor(name, seconds)` / `ctx.sleepUntil(name, date)` | suspends the run |
| `ctx.awaitEvent(name, opts)` | `{ received: true, payload }` or `{ received: false, reason: "timeout" }` |
| `ctx.awaitTaskResult(id, opts)` | a task snapshot, or `{ state: "timeout" }` |
| `ctx.spawn(name, params, opts)` | `SpawnResult` |
| `ctx.emitEvent(name, payload)` | `void` |
| `ctx.heartbeat(seconds?)` | `void` |
| `ctx.now()` / `ctx.currentTime()` | worker clock / scheduler clock |

`ctx.taskID`, `ctx.runID`, `ctx.attempt` and `ctx.headers` are plain properties.

Async generator bodies (`async function*`) are supported as well, and may
`await` directly.

Forgetting `yield*` is caught rather than silently ignored: effects are not
thenable, so `await ctx.step(...)` throws with an explanation, and returning an
effect from a body fails the run with a clear message.

## Testing without Postgres

A task body only yields descriptions of work, so it can be run against an
in-memory interpreter with a virtual clock.  A workflow spanning days settles in
a millisecond, and its suspensions and replays are exercised for real:

```typescript
import { Simulation } from "absurd-sdk-generator";

const sim = new Simulation((ctx) => fulfillOrder({ id: "1" }, ctx));

await sim.run();                 // suspends on the sleep
sim.advanceToScheduledRun();
sim.emit("shipped", { carrier: "post" });

const outcome = await sim.runToCompletion();
sim.checkpoints;                 // what would have been written to Postgres
```

`intercept` answers any operation from the test, which is how cancellation,
lost leases and failures are simulated.

## Differences from `absurd-sdk`

Both SDKs use the same stored procedures, checkpoint names and queue tables, so
a task can be moved between them without touching the database.  The handler
signature is not shared: a generator body is not an async function, so a task's
registration moves with it.

| | `absurd-sdk` | `absurd-sdk-generator` |
| --- | --- | --- |
| Body | `async (params, ctx) => ...` | `function* (params, ctx) { ... }` |
| SDK calls | `await ctx.step(...)` | `yield* ctx.step(...)` |
| Suspension | throws `SuspendTask` | body is abandoned |
| Cancellation | throws `CancelledTask` | `{ kind: "cancelled" }` |
| Event timeout | throws `TimeoutError` | `{ received: false }` |
| `awaitTaskResult` timeout | throws `TimeoutError` | `{ state: "timeout" }` |
| Sleep clock | worker clock, database scheduling | database clock throughout |
| Unit testing | needs Postgres | `Simulation`, no Postgres |

The full reference lives in the
**[package README](https://github.com/earendil-works/absurd/tree/main/sdks/typescript-generator)**.
