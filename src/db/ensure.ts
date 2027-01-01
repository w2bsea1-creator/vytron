// The tables are defined for Drizzle in ./schema.ts. This creates the same tables
// on a database that has never been migrated, so a fresh environment works on its
// first request without anyone running `drizzle-kit push` by hand.

import { sql } from "drizzle-orm";
import { db } from "./index";

const holder = globalThis as typeof globalThis & { __sluiceSchema?: Promise<void> | null };

async function createTables(): Promise<void> {
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS "videos" (
      "id" text PRIMARY KEY NOT NULL,
      "payload" jsonb NOT NULL,
      "fetched_at" timestamp with time zone DEFAULT now() NOT NULL
    )
  `);
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS "jobs" (
      "id" text PRIMARY KEY NOT NULL,
      "owner_hash" text NOT NULL,
      "video_id" text NOT NULL,
      "title" text NOT NULL,
      "channel" text DEFAULT '' NOT NULL,
      "thumbnail" text DEFAULT '' NOT NULL,
      "duration_sec" integer DEFAULT 0 NOT NULL,
      "kind" text NOT NULL,
      "label" text NOT NULL,
      "container" text NOT NULL,
      "video_format_id" text,
      "audio_format_id" text,
      "audio_target" text,
      "tier" integer,
      "client_args" text,
      "est_bytes" bigint,
      "status" text DEFAULT 'queued' NOT NULL,
      "phase" text,
      "progress" real DEFAULT 0 NOT NULL,
      "error" text,
      "log" text,
      "file_path" text,
      "file_key" text,
      "worker_id" text,
      "file_name" text,
      "file_size" bigint,
      "heartbeat_at" timestamp with time zone DEFAULT now() NOT NULL,
      "created_at" timestamp with time zone DEFAULT now() NOT NULL,
      "started_at" timestamp with time zone,
      "finished_at" timestamp with time zone,
      "expires_at" timestamp with time zone
    )
  `);
  // Existing installations need the same additive migration as a fresh table.
  await db.execute(sql`ALTER TABLE "jobs" ADD COLUMN IF NOT EXISTS "file_key" text`);
  await db.execute(sql`ALTER TABLE "jobs" ADD COLUMN IF NOT EXISTS "worker_id" text`);
  await db.execute(
    sql`ALTER TABLE "jobs" ADD COLUMN IF NOT EXISTS "heartbeat_at" timestamp with time zone DEFAULT now() NOT NULL`,
  );
  await db.execute(
    sql`CREATE INDEX IF NOT EXISTS "jobs_owner_idx" ON "jobs" USING btree ("owner_hash", "created_at")`,
  );
  await db.execute(sql`CREATE INDEX IF NOT EXISTS "jobs_status_idx" ON "jobs" USING btree ("status")`);
}

/** Resolves once the tables exist. Cheap after the first call; retried if it failed. */
export function ensureSchema(): Promise<void> {
  if (!holder.__sluiceSchema) {
    holder.__sluiceSchema = createTables().catch((err) => {
      holder.__sluiceSchema = null;
      throw err;
    });
  }
  return holder.__sluiceSchema;
}
