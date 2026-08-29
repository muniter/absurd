import { Absurd } from "../src/index.ts";

const app = new Absurd();
await app.createQueue();

app.registerTask({ name: "hello-world" }, function* (_params, ctx) {
  console.log("Hello");
  const first = yield* ctx.step("step-1", () => {
    console.log("World");
    return "done";
  });

  // The run stops here.  Nothing is thrown: the generator is simply not
  // resumed, and the worker moves on to another task.
  yield* ctx.sleepFor("first-sleep", 60 * 60 * 24);

  console.log("step-1 result:", first);
  const second = yield* ctx.step("step-2", () => {
    console.log("From Absurd");
    return "done too";
  });
  console.log("step-2 result:", second);
});

await app.startWorker();
