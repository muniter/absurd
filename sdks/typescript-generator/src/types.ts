/**
 * Shared value types for the generator based Absurd SDK.
 *
 * These mirror the types of the classic `absurd-sdk` package so that both SDKs
 * can talk to the same Postgres schema and can be used side by side.
 */
import type * as pg from "pg";

export type Queryable = Pick<pg.Client, "query"> | Pick<pg.PoolClient, "query">;

export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue };
export type JsonObject = { [key: string]: JsonValue };

export interface RetryStrategy {
  kind: "fixed" | "exponential" | "none";
  baseSeconds?: number;
  factor?: number;
  maxSeconds?: number;
}

export interface CancellationPolicy {
  maxDuration?: number;
  maxDelay?: number;
}

export interface SpawnOptions {
  maxAttempts?: number;
  retryStrategy?: RetryStrategy;
  headers?: JsonObject;
  queue?: string;
  cancellation?: CancellationPolicy;
  idempotencyKey?: string;
}

export type QueueStorageMode = "unpartitioned" | "partitioned";

export type QueueDetachMode = "none" | "empty";

export interface QueuePolicyOptions {
  partitionLookahead?: string;
  partitionLookback?: string;
  cleanupTtl?: string;
  cleanupLimit?: number;
  detachMode?: QueueDetachMode;
  detachMinAge?: string;
}

export interface CreateQueueOptions extends QueuePolicyOptions {
  storageMode?: QueueStorageMode;
}

export interface QueuePolicy {
  queueName: string;
  storageMode: QueueStorageMode;
  partitionLookahead: string;
  partitionLookback: string;
  cleanupTtl: string;
  cleanupLimit: number;
  detachMode: QueueDetachMode;
  detachMinAge: string;
}

export interface RetryTaskOptions {
  queue?: string;
  maxAttempts?: number;
  spawnNewTask?: boolean;
}

export interface ClaimedTask {
  run_id: string;
  task_id: string;
  task_name: string;
  attempt: number;
  params: JsonValue;
  retry_strategy: JsonValue;
  max_attempts: number | null;
  headers: JsonObject | null;
  wake_event: string | null;
  event_payload: JsonValue | null;
}

export interface SpawnResult {
  taskID: string;
  runID: string;
  attempt: number;
  created: boolean;
}

export type TaskResultState =
  | "pending"
  | "running"
  | "sleeping"
  | "completed"
  | "failed"
  | "cancelled";

export type TaskResultSnapshot =
  | { state: "pending" | "running" | "sleeping" }
  | { state: "completed"; result: JsonValue | null }
  | { state: "failed"; failure: JsonValue | null }
  | { state: "cancelled" };

/**
 * The outcome of waiting for another task.
 *
 * Unlike the classic SDK this never throws on timeout; the timeout is just
 * another state in the union.
 */
export type AwaitTaskOutcome = TaskResultSnapshot | { state: "timeout" };

/**
 * The outcome of waiting for an event.
 *
 * `received: false` means the wait timed out.  There is no exception involved.
 */
export type EventOutcome =
  | { received: true; payload: JsonValue }
  | { received: false; reason: "timeout" };

export interface Log {
  log(...args: any[]): void;
  info(...args: any[]): void;
  warn(...args: any[]): void;
  error(...args: any[]): void;
}

export interface WorkerOptions {
  workerId?: string;
  claimTimeout?: number;
  batchSize?: number;
  concurrency?: number;
  pollInterval?: number;
  onError?: (error: Error) => void;
  fatalOnLeaseTimeout?: boolean;
}

export interface Worker {
  close(): Promise<void>;
}
