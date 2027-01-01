import { setDefaultResultOrder } from "node:dns";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";

// Vercel's outbound network is IPv4; Supabase's direct hostname can
// otherwise select an unreachable IPv6 address first.
setDefaultResultOrder("ipv4first");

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
    connectionTimeoutMillis: 10_000,
    // Each serverless route/process can own a pool. Supavisor session mode has
    // a small global client limit, so use one socket per process and release
    // idle sockets promptly instead of retaining the pg default of 30 seconds.
    max: 1,
    idleTimeoutMillis: 1_000,
    allowExitOnIdle: true,
    application_name: "sluice",
  });

// Every route bundle evaluates this module separately, in production too.
// Sharing the pool on globalThis keeps the whole server on one set of connections.
globalForDb.__arenaNextJsPostgresqlPool = pool;

export const db = drizzle(pool);
