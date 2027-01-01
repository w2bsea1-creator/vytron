import { bigint, index, integer, jsonb, pgTable, real, text, timestamp } from "drizzle-orm/pg-core";

/** Cached link analyses, keyed by YouTube video id. */
export const videos = pgTable("videos", {
  id: text("id").primaryKey(),
  payload: jsonb("payload").notNull(),
  fetchedAt: timestamp("fetched_at", { withTimezone: true }).notNull().defaultNow(),
});

/** One row per transfer. The in-memory queue is the live view; this is the record. */
export const jobs = pgTable(
  "jobs",
  {
    id: text("id").primaryKey(),
    ownerHash: text("owner_hash").notNull(),
    videoId: text("video_id").notNull(),
    title: text("title").notNull(),
    channel: text("channel").notNull().default(""),
    thumbnail: text("thumbnail").notNull().default(""),
    durationSec: integer("duration_sec").notNull().default(0),
    kind: text("kind").notNull(),
    label: text("label").notNull(),
    container: text("container").notNull(),
    videoFormatId: text("video_format_id"),
    audioFormatId: text("audio_format_id"),
    audioTarget: text("audio_target"),
    tier: integer("tier"),
    clientArgs: text("client_args"),
    estBytes: bigint("est_bytes", { mode: "number" }),
    status: text("status").notNull().default("queued"),
    phase: text("phase"),
    progress: real("progress").notNull().default(0),
    error: text("error"),
    log: text("log"),
    filePath: text("file_path"),
    fileKey: text("file_key"),
    workerId: text("worker_id"),
    fileName: text("file_name"),
    fileSize: bigint("file_size", { mode: "number" }),
    heartbeatAt: timestamp("heartbeat_at", { withTimezone: true }).notNull().defaultNow(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    startedAt: timestamp("started_at", { withTimezone: true }),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
  },
  (t) => [
    index("jobs_owner_idx").on(t.ownerHash, t.createdAt),
    index("jobs_status_idx").on(t.status),
  ],
);
