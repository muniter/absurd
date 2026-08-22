import { Ctx } from "./context.ts";
import {
  isClaimLost,
  type ClaimedExecution,
  type Db,
  type PromiseRow,
} from "./db.ts";
import {
  ChildFailedError,
  DeterminismViolationError,
  EventTimeoutError,
  serializeError,
  type AwaitEffect,
  type Effect,
  type ErrorPayload,
  type RegisteredTask,
} from "./types.ts";

export interface DriveOptions {
  queue: string;
  workerId: string;
  claimSeconds: number;
}

export type DriveOutcome =
  | { type: "completed"; result: unknown }
  | { type: "suspended" }
  /** A blocker settled while we were deciding to park: replay immediately. */
  | { type: "redrive" }
  | {
      type: "failed";
      error: ErrorPayload;
      retryable: boolean;
      permanent: boolean;
    }
  /** Our claim was stolen (lease expired mid-flight); abandon quietly. */
  | { type: "lost" };

const EFFECT_KINDS = {
  run: "run",
  sleep: "sleep",
  event: "event",
  spawn: "child",
} as const;

type Resume =
  | { type: "next"; value: unknown }
  | { type: "throw"; error: unknown };

function classifyRetryable(err: unknown, injected: unknown): boolean {
  // An error we injected from a memoized rejection escaped uncaught: the
  // rejection is durable, so every retry would deterministically rethrow it.
  if (injected !== null && err === injected) return false;
  if (err instanceof DeterminismViolationError) return false;
  const retryable = (err as { retryable?: unknown })?.retryable;
  if (typeof retryable === "boolean") return retryable;
  return true;
}

function rejectionToError(row: PromiseRow): Error {
  const payload = row.error ?? { message: "promise rejected" };
  if (row.kind === "child") {
    return new ChildFailedError(row.childExecutionId ?? "unknown", payload);
  }
  if (payload.name === "EventTimeoutError") {
    return new EventTimeoutError(payload.message);
  }
  const err = new Error(payload.message);
  err.name = payload.name ?? "Error";
  return err;
}

/**
 * Replay one claimed execution: run its generator from the top, fast-forward
 * through the memoized promise history, execute the first unrecorded local
 * side effect(s), and either complete, fail, or suspend on unresolved remote
 * promises.
 */
export async function driveOnce(
  db: Db,
  registered: RegisteredTask,
  claimed: ClaimedExecution,
  options: DriveOptions,
): Promise<DriveOutcome> {
  const { executionId } = claimed;
  const { workerId, claimSeconds, queue } = options;

  const history = await db.loadHistory(executionId);
  const labelCounts = new Map<string, number>();
  const keyFor = (label: string): string => {
    const n = (labelCounts.get(label) ?? 0) + 1;
    labelCounts.set(label, n);
    return n === 1 ? label : `${label}#${n}`;
  };

  const checkRecorded = (
    key: string,
    effect: Exclude<Effect, AwaitEffect>,
  ): PromiseRow | undefined => {
    const row = history.get(key);
    if (row === undefined) return undefined;
    const expectedKind = EFFECT_KINDS[effect.type];
    if (row.kind !== expectedKind || row.label !== effect.label) {
      throw new DeterminismViolationError(
        `replay diverged at promise "${key}": history has ${row.kind} "${row.label}", ` +
          `code produced ${expectedKind} "${effect.label}". ` +
          `Durable functions must be deterministic; if the code changed, ` +
          `in-flight executions may need renamed steps.`,
      );
    }
    return row;
  };

  const ctx = new Ctx(executionId, claimed.attempt, queue);
  const gen = registered.handler(claimed.params as never, ctx);

  // Heartbeat for the entire drive, not just individual run steps: replay,
  // history loads, and generator-body work between yields all keep the
  // claim alive (absurd's lesson: checkpoint-only lease extension starves).
  const heartbeatMs = Math.max((claimSeconds * 1000) / 2, 500);
  const heartbeat = setInterval(() => {
    void db.extendClaim(executionId, workerId, claimSeconds).catch(() => {});
  }, heartbeatMs);
  heartbeat.unref?.();

  let resume: Resume = { type: "next", value: undefined };

  try {
    return await driveLoop();
  } catch (err) {
    // The worker lost its claim mid-drive (detected via a DC001 ownership
    // rejection from any history write): abandon quietly, another worker
    // owns the execution now.
    if (isClaimLost(err)) {
      return { type: "lost" };
    }
    // Driver-detected divergence (as opposed to one thrown into the
    // generator): fail the attempt permanently rather than crash the worker.
    if (err instanceof DeterminismViolationError) {
      const payload = serializeError(err);
      try {
        const { applied, failedPermanently } = await db.failAttempt(
          executionId,
          workerId,
          payload,
          false,
        );
        if (!applied) return { type: "lost" };
        return {
          type: "failed",
          error: payload,
          retryable: false,
          permanent: failedPermanently,
        };
      } catch {
        return { type: "lost" };
      }
    }
    throw err; // infrastructure errors (e.g. lost DB) bubble to the worker
  } finally {
    clearInterval(heartbeat);
  }

  async function driveLoop(): Promise<DriveOutcome> {
    while (true) {
      const injected = resume.type === "throw" ? resume.error : null;
      let step: IteratorResult<Effect, unknown>;
      try {
        step =
          resume.type === "next"
            ? gen.next(resume.value)
            : gen.throw(resume.error);
      } catch (err) {
        const retryable = classifyRetryable(err, injected);
        const payload = serializeError(err);
        try {
          const { applied, failedPermanently } = await db.failAttempt(
            executionId,
            workerId,
            payload,
            retryable,
          );
          if (!applied) return { type: "lost" };
          return {
            type: "failed",
            error: payload,
            retryable,
            permanent: failedPermanently,
          };
        } catch {
          return { type: "lost" };
        }
      }

      if (step.done) {
        try {
          await db.complete(executionId, workerId, step.value);
        } catch {
          return { type: "lost" };
        }
        return { type: "completed", result: step.value };
      }

      const effect = step.value;

      switch (effect.type) {
        case "run": {
          const key = keyFor(effect.label);
          const recorded = checkRecorded(key, effect);
          if (recorded !== undefined) {
            // Runs are only ever recorded resolved.
            resume = { type: "next", value: recorded.value };
            break;
          }
          let value: unknown;
          try {
            value = await effect.fn();
          } catch (err) {
            const retryable = classifyRetryable(err, null);
            const payload = serializeError(err);
            try {
              const { applied, failedPermanently } = await db.failAttempt(
                executionId,
                workerId,
                payload,
                retryable,
              );
              if (!applied) return { type: "lost" };
              return {
                type: "failed",
                error: payload,
                retryable,
                permanent: failedPermanently,
              };
            } catch {
              return { type: "lost" };
            }
          }
          const stored = await db.recordRun(
            executionId,
            workerId,
            key,
            effect.label,
            value,
            claimSeconds,
          );
          history.set(key, {
            key,
            label: effect.label,
            kind: "run",
            status: "resolved",
            value: stored,
            error: null,
            childExecutionId: null,
          });
          resume = { type: "next", value: stored };
          break;
        }

        case "sleep": {
          const key = keyFor(effect.label);
          let recorded = checkRecorded(key, effect);
          if (recorded === undefined) {
            const created = await db.createSleep(
              executionId,
              workerId,
              key,
              effect.label,
              effect.seconds,
            );
            recorded = {
              key,
              label: effect.label,
              kind: "sleep",
              status: created.status,
              value: null,
              error: null,
              childExecutionId: null,
            };
            history.set(key, recorded);
          }
          if (recorded.status === "resolved") {
            resume = { type: "next", value: undefined };
            break;
          }
          return suspendOn(db, executionId, workerId, [key]);
        }

        case "event": {
          const key = keyFor(effect.label);
          let recorded = checkRecorded(key, effect);
          if (recorded === undefined) {
            const created = await db.createEventWait(
              executionId,
              workerId,
              key,
              effect.label,
              effect.eventName,
              effect.timeoutSeconds,
            );
            recorded = {
              key,
              label: effect.label,
              kind: "event",
              status: created.status,
              value: created.value,
              error: created.error,
              childExecutionId: null,
            };
            history.set(key, recorded);
          }
          if (recorded.status === "resolved") {
            resume = { type: "next", value: recorded.value };
            break;
          }
          if (recorded.status === "rejected") {
            resume = { type: "throw", error: rejectionToError(recorded) };
            break;
          }
          return suspendOn(db, executionId, workerId, [key]);
        }

        case "spawn": {
          const key = keyFor(effect.label);
          const recorded = checkRecorded(key, effect);
          let childExecutionId: string;
          if (recorded !== undefined) {
            childExecutionId = recorded.childExecutionId!;
          } else {
            const spawned = await db.spawn(
              effect.taskName,
              effect.params,
              effect.options.queue ?? queue,
              effect.options,
              { executionId, key, label: effect.label, worker: workerId },
            );
            childExecutionId = spawned.executionId;
            history.set(key, {
              key,
              label: effect.label,
              kind: "child",
              status: "pending",
              value: null,
              error: null,
              childExecutionId,
            });
          }
          resume = {
            type: "next",
            value: {
              kind: "dacapo:handle",
              key,
              executionId: childExecutionId,
            },
          };
          break;
        }

        case "await": {
          // Awaits reference promises created by earlier spawns; they do not
          // allocate history entries of their own.
          const rows: PromiseRow[] = [];
          for (const handle of effect.handles) {
            const row = history.get(handle.key);
            if (row === undefined) {
              throw new DeterminismViolationError(
                `awaited unknown promise "${handle.key}"; handles must come from ` +
                  `ctx.spawn within the same execution`,
              );
            }
            rows.push(row);
          }

          // Child promises settle out-of-band, so our snapshot may be stale;
          // refresh the still-pending ones before deciding to park.
          const staleKeys = rows
            .filter((r) => r.status === "pending")
            .map((r) => r.key);
          if (staleKeys.length > 0) {
            const fresh = await db.getPromises(executionId, staleKeys);
            for (const row of rows) {
              const update = fresh.get(row.key);
              if (update !== undefined && update.status !== "pending") {
                row.status = update.status;
                row.value = update.value;
                row.error = update.error;
              }
            }
          }

          const rejected = rows.find((r) => r.status === "rejected");
          if (rejected !== undefined) {
            resume = { type: "throw", error: rejectionToError(rejected) };
            break;
          }
          const pending = rows.filter((r) => r.status === "pending");
          if (pending.length > 0) {
            return suspendOn(
              db,
              executionId,
              workerId,
              pending.map((r) => r.key),
            );
          }
          resume = {
            type: "next",
            value: effect.single ? rows[0]!.value : rows.map((r) => r.value),
          };
          break;
        }
      }
    }
  }
}

async function suspendOn(
  db: Db,
  executionId: string,
  workerId: string,
  blockerKeys: string[],
): Promise<DriveOutcome> {
  const suspended = await db.suspend(executionId, workerId, blockerKeys);
  return suspended ? { type: "suspended" } : { type: "redrive" };
}
