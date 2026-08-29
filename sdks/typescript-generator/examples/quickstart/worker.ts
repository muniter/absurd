import { Absurd } from "absurd-sdk-generator";

type ProvisionUserParams = {
  user_id: string;
  email: string;
};

type ActivationEvent = {
  activated_at: string;
};

const app = new Absurd({ queueName: "default" });

app.registerTask<ProvisionUserParams>(
  {
    name: "provision-user",
    defaultMaxAttempts: 5,
  },
  function* (params, ctx) {
    const user = yield* ctx.step("create-user-record", () => {
      console.log(`[${ctx.taskID}] creating user record for ${params.user_id}`);
      return {
        user_id: params.user_id,
        email: params.email,
        created_at: new Date().toISOString(),
      };
    });

    // Demo only: fail once after the first checkpoint so the retry behavior is
    // visible.  A thrown error is a real error and still fails the run.
    const outage = yield* ctx.beginStep<{ simulated: boolean }>(
      "demo-transient-outage",
    );
    if (!outage.done) {
      console.log(`[${ctx.taskID}] simulating a temporary provider outage`);
      yield* ctx.completeStep(outage, { simulated: true });
      throw new Error("temporary email provider outage");
    }

    const delivery = yield* ctx.step("send-activation-email", () => {
      console.log(`[${ctx.taskID}] sending activation email to ${user.email}`);
      return { sent: true, provider: "demo-mail", to: user.email };
    });

    console.log(`[${ctx.taskID}] waiting for user-activated:${user.user_id}`);
    const activation = yield* ctx.awaitEvent(`user-activated:${user.user_id}`, {
      timeout: 3600,
    });

    // No try/catch: a timeout is just the other side of the union.
    if (!activation.received) {
      return {
        user_id: user.user_id,
        email: user.email,
        delivery,
        status: "activation-timed-out",
      };
    }

    return {
      user_id: user.user_id,
      email: user.email,
      delivery,
      status: "active",
      activated_at: (activation.payload as ActivationEvent).activated_at,
    };
  },
);

console.log("worker listening on queue default");
await app.startWorker({ concurrency: 4 });
