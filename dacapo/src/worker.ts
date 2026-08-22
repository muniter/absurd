import * as os from "node:os";

import type { Db } from "./db.ts";
import { driveOnce, type DriveOutcome } from "./driver.ts";
import type { RegisteredTask } from "./types.ts";

export interface WorkerOptions {
  queue?: string;
  workerId?: string;
  /** Claim lease in seconds; extended by checkpoints and heartbeats. */
  claimSeconds?: number;
  /** How many executions to claim per poll. */
  batchSize?: number;
  /** Poll interval in milliseconds when the queue is empty. */
  pollIntervalMs?: number;
  onError?: (err: unknown) => void;
}

/** Safety bound on immediate replays after a refused suspension. */
const MAX_REDRIVES = 100;

/**
 * A polling worker.  `tick()` claims and drives one batch (useful for
 * deterministic tests); `start()` polls forever until `stop()`.
 */
export class Worker {
  readonly queue: string;
  readonly workerId: string;
  private readonly claimSeconds: number;
  private readonly batchSize: number;
  private readonly pollIntervalMs: number;
  private readonly onError: (err: unknown) => void;
  private running = false;
  private loop: Promise<void> | null = null;
  private wake: (() => void) | null = null;

  private readonly db: Db;
  private readonly registry: Map<string, RegisteredTask>;

  constructor(
    db: Db,
    registry: Map<string, RegisteredTask>,
    options: WorkerOptions = {},
  ) {
    this.db = db;
    this.registry = registry;
    this.queue = options.queue ?? "default";
    this.workerId = options.workerId ?? `${os.hostname()}:${process.pid}`;
    this.claimSeconds = options.claimSeconds ?? 30;
    this.batchSize = options.batchSize ?? 5;
    this.pollIntervalMs = options.pollIntervalMs ?? 250;
    this.onError =
      options.onError ?? ((err) => console.error("dacapo worker error:", err));
  }

  /**
   * Claim one batch and drive every claimed execution to a stopping point
   * (completed, suspended, failed, or lost).  Returns the number of
   * executions processed.
   */
  async tick(): Promise<number> {
    const claimed = await this.db.claim(
      this.queue,
      this.workerId,
      this.claimSeconds,
      this.batchSize,
    );
    await Promise.all(claimed.map((execution) => this.drive(execution)));
    return claimed.length;
  }

  /** Repeatedly tick until the queue has nothing runnable right now. */
  async drain(): Promise<void> {
    while ((await this.tick()) > 0) {
      /* keep going */
    }
  }

  private async drive(
    execution: Awaited<ReturnType<Db["claim"]>>[number],
  ): Promise<DriveOutcome | undefined> {
    const registered = this.registry.get(execution.functionName);
    if (registered === undefined) {
      // Likely a rolling deploy: another worker knows this function.
      await this.db.defer(execution.executionId, this.workerId, 15);
      return undefined;
    }
    try {
      let outcome = await driveOnce(this.db, registered, execution, {
        queue: this.queue,
        workerId: this.workerId,
        claimSeconds: this.claimSeconds,
      });
      let redrives = 0;
      while (outcome.type === "redrive") {
        if (++redrives > MAX_REDRIVES) {
          throw new Error(
            `execution ${execution.executionId} exceeded ${MAX_REDRIVES} immediate replays`,
          );
        }
        outcome = await driveOnce(this.db, registered, execution, {
          queue: this.queue,
          workerId: this.workerId,
          claimSeconds: this.claimSeconds,
        });
      }
      return outcome;
    } catch (err) {
      this.onError(err);
      return undefined;
    }
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.loop = (async () => {
      while (this.running) {
        let processed = 0;
        try {
          processed = await this.tick();
        } catch (err) {
          this.onError(err);
        }
        if (!this.running) break;
        if (processed === 0) {
          await new Promise<void>((resolve) => {
            this.wake = resolve;
            const timer = setTimeout(resolve, this.pollIntervalMs);
            timer.unref?.();
          });
          this.wake = null;
        }
      }
    })();
  }

  /** Nudge a sleeping poll loop (e.g. after a local spawn). */
  notify(): void {
    this.wake?.();
  }

  async stop(): Promise<void> {
    this.running = false;
    this.wake?.();
    await this.loop;
    this.loop = null;
  }
}
