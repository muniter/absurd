import type {
  JsonObject,
  JsonValue,
  Queryable,
  RetryStrategy,
  CancellationPolicy,
  SpawnOptions,
} from "./types.ts";

export const MAX_QUEUE_NAME_LENGTH = 57;

export function validateQueueName(queueName: string): string {
  if (!queueName) {
    throw new Error("Queue name must be provided");
  }
  if (Buffer.byteLength(queueName, "utf8") > MAX_QUEUE_NAME_LENGTH) {
    throw new Error(
      `Queue name "${queueName}" is too long (max ${MAX_QUEUE_NAME_LENGTH} bytes).`,
    );
  }
  return queueName;
}

export function isQueryable(value: unknown): value is Queryable {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as Queryable).query === "function"
  );
}

export function serializeError(err: unknown): JsonValue {
  if (err instanceof Error) {
    return {
      name: err.name,
      message: err.message,
      stack: err.stack || null,
    };
  }
  return { message: String(err) };
}

/** Postgres error code raised when the task was cancelled. */
export const ERR_TASK_CANCELLED = "AB001";
/** Postgres error code raised when the run already failed. */
export const ERR_RUN_FAILED = "AB002";

export function taskStateErrorCode(err: unknown): string | null {
  const code = (err as { code?: unknown } | null)?.code;
  if (code === ERR_TASK_CANCELLED || code === ERR_RUN_FAILED) {
    return code;
  }
  return null;
}

export function normalizeSpawnOptions(options: SpawnOptions): JsonObject {
  const normalized: JsonObject = {};
  if (options.headers !== undefined) {
    normalized.headers = options.headers;
  }
  if (options.maxAttempts !== undefined) {
    normalized.max_attempts = options.maxAttempts;
  }
  if (options.retryStrategy) {
    normalized.retry_strategy = serializeRetryStrategy(options.retryStrategy);
  }
  const cancellation = normalizeCancellation(options.cancellation);
  if (cancellation) {
    normalized.cancellation = cancellation;
  }
  if (options.idempotencyKey !== undefined) {
    normalized.idempotency_key = options.idempotencyKey;
  }
  return normalized;
}

export function serializeRetryStrategy(strategy: RetryStrategy): JsonObject {
  const serialized: JsonObject = { kind: strategy.kind };
  if (strategy.baseSeconds !== undefined) {
    serialized.base_seconds = strategy.baseSeconds;
  }
  if (strategy.factor !== undefined) {
    serialized.factor = strategy.factor;
  }
  if (strategy.maxSeconds !== undefined) {
    serialized.max_seconds = strategy.maxSeconds;
  }
  return serialized;
}

export function normalizeCancellation(
  policy?: CancellationPolicy,
): JsonObject | undefined {
  if (!policy) {
    return undefined;
  }
  const normalized: JsonObject = {};
  if (policy.maxDuration !== undefined) {
    normalized.max_duration = policy.maxDuration;
  }
  if (policy.maxDelay !== undefined) {
    normalized.max_delay = policy.maxDelay;
  }
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

export function deterministicJitterSeconds(
  seed: string,
  maxJitterSeconds: number,
): number {
  if (maxJitterSeconds <= 0) {
    return 0;
  }
  let hash = 2166136261;
  for (let i = 0; i < seed.length; i += 1) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return Math.abs(hash) % (maxJitterSeconds + 1);
}

export function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}
