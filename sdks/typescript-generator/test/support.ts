/**
 * Test harness for the database backed tests.
 *
 * By default a throwaway Postgres is started with testcontainers.  Set
 * `ABSURD_TEST_DATABASE_URL` to run against an existing database instead
 * (useful where Docker is not available); that database's `absurd` schema is
 * dropped and recreated.
 */
import { after, before } from "node:test";
import { Pool } from "pg";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Absurd } from "../src/index.ts";
import type { Log } from "../src/types.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));

export const testLog: Log = {
  log: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};

export let pool: Pool;

let stopContainer: (() => Promise<void>) | null = null;

before(
  async () => {
    const url = process.env.ABSURD_TEST_DATABASE_URL;
    if (url) {
      pool = new Pool({ connectionString: url, max: 1 });
    } else {
      const { PostgreSqlContainer } =
        await import("@testcontainers/postgresql");
      const container = await new PostgreSqlContainer("postgres:16-alpine")
        .withExposedPorts(5432)
        .start();
      stopContainer = async () => {
        await container.stop();
      };
      pool = new Pool({
        host: container.getHost(),
        port: container.getPort(),
        database: container.getDatabase(),
        user: container.getUsername(),
        password: container.getPassword(),
        max: 1,
      });
    }

    // The test database is reset so the schema can be applied from scratch.
    await pool.query("DROP SCHEMA IF EXISTS absurd CASCADE");

    const schema = readFileSync(
      join(__dirname, "../../../sql/absurd.sql"),
      "utf-8",
    );
    await pool.query(schema);
  },
  { timeout: 120000 },
);

after(async () => {
  if (pool) {
    await pool.end();
  }
  if (stopContainer) {
    await stopContainer();
  }
});

export function randomQueueName(prefix = "gen"): string {
  return `${prefix}_${Math.random().toString(36).slice(2, 10)}`;
}

export async function createClient(queueName: string): Promise<Absurd> {
  const absurd = new Absurd({ db: pool, queueName, log: testLog });
  await absurd.createQueue(queueName);
  return absurd;
}

export async function setFakeNow(ts: Date | null): Promise<void> {
  if (ts === null) {
    await pool.query("SET absurd.fake_now = DEFAULT");
  } else {
    await pool.query("SELECT set_config('absurd.fake_now', $1, false)", [
      ts.toISOString(),
    ]);
  }
}

/** Claims and runs at most `max` tasks, returning how many ran. */
export async function drain(absurd: Absurd, max = 20): Promise<number> {
  let ran = 0;
  for (let i = 0; i < max; i += 1) {
    const tasks = await absurd.claimTasks({ batchSize: 5, claimTimeout: 60 });
    if (tasks.length === 0) {
      return ran;
    }
    for (const task of tasks) {
      await absurd.executeTask(task, 60, { fatalOnLeaseTimeout: false });
      ran += 1;
    }
  }
  return ran;
}
