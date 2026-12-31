import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";

const databaseUrl = process.env.DATABASE_URL;

if (!databaseUrl) {
  throw new Error("DATABASE_URL is required");
}

const globalForDb = globalThis as typeof globalThis & {
  __arenaNextJsPostgresqlPool?: Pool;
};

export const pool =
  globalForDb.__arenaNextJsPostgresqlPool ??
  new Pool({
    connectionString: databaseUrl,
  });

// Every route bundle evaluates this module separately, in production too.
// Sharing the pool on globalThis keeps the whole server on one set of connections.
globalForDb.__arenaNextJsPostgresqlPool = pool;

export const db = drizzle(pool);
