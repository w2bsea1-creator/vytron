// Transfer manager: a persistent queue with a fixed number of slots.
// Postgres holds the record of every transfer; this process holds the live view
// (bytes per stream, speed, phase) and pushes it to subscribers.

import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import type { Readable } from "node:stream";
import { and, desc, eq, inArray, isNull, lt, ne, or } from "drizzle-orm";
import { db } from "@/db";
import { ensureSchema } from "@/db/ensure";
import { jobs } from "@/db/schema";
import { config } from "./config";
import { baseArgs, getEngine } from "./engine";
import { classify, EngineError, isEngineError } from "./errors";
import { formatBytes } from "./format";
import { deleteFile, storageConfigured, storageKey, uploadFile } from "./storage";
import {
  ACTIVE_STATUSES,
  isActiveStatus,
  type AudioKey,
  type JobDTO,
  type JobPhase,
  type JobStatus,
  type StreamProgress,
} from "./types";
import { canonicalUrl } from "./youtube-url";

type Row = typeof jobs.$inferSelect;

export type JobSpec = {
  ownerHash: string;
  videoId: string;
  title: string;
  channel: string;
  thumbnail: string;
  durationSec: number;
  kind: "video" | "audio";
  label: string;
  container: string;
  videoFormatId: string | null;
  audioFormatId: string | null;
  audioTarget: AudioKey | null;
  tier: number | null;
  clientArgs: string | null;
  estBytes: number | null;
};

type Live = JobSpec & {
  id: string;
  status: JobStatus;
  phase: JobPhase;
  progress: number;
  video: StreamProgress | null;
  audio: StreamProgress | null;
  speed: number | null;
  eta: number | null;
  error: string | null;
  filePath: string | null;
  fileKey: string | null;
  workerId: string;
  fileName: string | null;
  fileSize: number | null;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  expiresAt: number | null;
  updatedAt: number;
  cancelRequested: boolean;
  stalled: string | null;
  lastActivity: number;
  lastPersist: number;
  lastEmit: number;
  emitTimer: NodeJS.Timeout | null;
  log: string[];
};

const PROGRESS_TEMPLATE =
  "download:SLUICE|%(progress.status)s|%(progress.downloaded_bytes)s|%(progress.total_bytes)s|%(progress.total_bytes_estimate)s|%(progress.speed)s|%(progress.eta)s|%(info.vcodec)s|%(info.acodec)s|%(info.format_id)s";
const POST_TEMPLATE = "postprocess:SLUICEPP|%(progress.status)s|%(progress.postprocessor)s";
const JOB_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const toNum = (v: string | undefined): number | null => {
  if (!v || v === "NA" || v === "None") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
const toDate = (ms: number | null): Date | null => (ms ? new Date(ms) : null);

function jobDir(id: string): string {
  return path.join(config.jobsDir, id);
}

async function removeDir(id: string): Promise<void> {
  if (!JOB_ID.test(id)) return;
  await fsp.rm(jobDir(id), { recursive: true, force: true }).catch(() => undefined);
}

/**
 * A server that was killed outright can leave its engine process running. Each
 * transfer records its pid; before a stale directory is cleared, that process
 * (if it is still the same one) is stopped.
 */
async function killOrphan(id: string): Promise<void> {
  try {
    const pid = Number((await fsp.readFile(path.join(jobDir(id), "engine.pid"), "utf8")).trim());
    if (!Number.isInteger(pid) || pid <= 1) return;
    const cmdline = await fsp.readFile(`/proc/${pid}/cmdline`, "utf8").catch(() => "");
    if (!cmdline.includes(id)) return; // the pid now belongs to something else
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      process.kill(pid, "SIGKILL");
    }
  } catch {
    /* no pid recorded, or already gone */
  }
}

function killGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (!child.pid) return;
  try {
    process.kill(-child.pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      /* already gone */
    }
  }
}

async function freeBytes(dir: string): Promise<number | null> {
  try {
    const stat = await fsp.statfs(dir);
    return Number(stat.bavail) * Number(stat.bsize);
  } catch {
    return null;
  }
}

async function findOutput(dir: string): Promise<{ file: string; size: number } | null> {
  const names = await fsp.readdir(dir).catch(() => [] as string[]);
  let best: { file: string; size: number } | null = null;
  for (const name of names) {
    // Skip partial files and the per-stream intermediates (media.f401.mp4).
    if (!name.startsWith("media.") || /\.(part|ytdl|temp)$/i.test(name) || /\.f[\w-]+\.\w+$/.test(name)) continue;
    const file = path.join(dir, name);
    const stat = await fsp.stat(file).catch(() => null);
    if (stat?.isFile() && stat.size > 0 && (!best || stat.size > best.size)) best = { file, size: stat.size };
  }
  return best;
}

function downloadName(job: Live, ext: string): string {
  const cleaned = [...job.title.normalize("NFC")]
    .filter((ch) => ch.charCodeAt(0) >= 32 && ch.charCodeAt(0) !== 127)
    .join("")
    .replace(/[<>:"/\\|?*]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[. ]+$/, "")
    .slice(0, 120);
  const tag = job.kind === "video" ? ` (${job.label.replace(/\s*·\s*/g, " ")})` : "";
  return `${cleaned || "video"}${tag}.${ext}`;
}

function transferArgs(job: Live, dir: string): string[] {
  const args = [
    "--newline",
    "--progress",
    "--no-mtime",
    "--retries",
    "6",
    "--fragment-retries",
    "10",
    "--concurrent-fragments",
    "4",
    "--progress-template",
    PROGRESS_TEMPLATE,
    "--progress-template",
    POST_TEMPLATE,
    "--output",
    path.join(dir, "media.%(ext)s"),
  ];
  if (job.kind === "video") {
    if (job.videoFormatId && job.audioFormatId) {
      // Two streams: fetch both, then copy them into one container. No re-encode.
      args.push("--format", `${job.videoFormatId}+${job.audioFormatId}`, "--merge-output-format", job.container);
    } else {
      args.push("--format", String(job.videoFormatId));
    }
  } else {
    args.push("--format", String(job.audioFormatId), "--embed-metadata");
    if (job.audioTarget === "mp3") {
      args.push("--extract-audio", "--audio-format", "mp3", "--audio-quality", "0");
    } else if (job.audioTarget === "opus") {
      args.push("--extract-audio", "--audio-format", "opus");
    }
  }
  return args;
}

function overall(job: Live): number {
  const done = (job.video?.done ?? 0) + (job.audio?.done ?? 0);
  const known = (job.video?.total ?? 0) + (job.audio?.total ?? 0);
  const total = job.kind === "video" ? Math.max(job.estBytes ?? 0, known) : known || (job.estBytes ?? 0);
  if (total <= 0) return job.progress;
  return Math.max(job.progress, Math.min(0.92, (done / total) * 0.92));
}

function rowToDTO(r: Row): JobDTO {
  const status = r.status as JobStatus;
  const stamps = [r.createdAt.getTime(), r.finishedAt?.getTime() ?? 0];
  if (status === "expired") stamps.push(r.expiresAt?.getTime() ?? 0);
  return {
    id: r.id,
    videoId: r.videoId,
    title: r.title,
    channel: r.channel,
    thumbnail: r.thumbnail,
    durationSec: r.durationSec,
    kind: r.kind === "audio" ? "audio" : "video",
    dual: Boolean(r.videoFormatId && r.audioFormatId),
    audioTarget: (r.audioTarget as AudioKey | null) ?? null,
    label: r.label,
    container: r.container,
    status,
    phase: null,
    progress: status === "ready" ? 1 : r.progress,
    video: null,
    audio: null,
    estBytes: r.estBytes,
    speed: null,
    eta: null,
    queuePosition: null,
    error: r.error,
    fileSize: r.fileSize,
    createdAt: r.createdAt.getTime(),
    finishedAt: r.finishedAt?.getTime() ?? null,
    expiresAt: r.expiresAt?.getTime() ?? null,
    updatedAt: Math.max(...stamps),
  };
}

class JobManager {
  private live = new Map<string, Live>();
  private queue: string[] = [];
  private running = new Set<string>();
  private children = new Map<string, ChildProcess>();
  private subs = new Map<string, Set<(job: JobDTO) => void>>();
  private booting: Promise<void> | null = null;
  private lastSweep = 0;
  private workerId = randomUUID();

  async boot(): Promise<void> {
    // Creates the tables on a database that has never seen them.
    await ensureSchema();
    return (this.booting ??= this.doBoot());
  }

  private async doBoot(): Promise<void> {
    await fsp.mkdir(config.jobsDir, { recursive: true });
    try {
      // Another Vercel instance may own a healthy active transfer. Only stale
      // heartbeats are recoverable; a fresh boot must not fail those jobs.
      await this.sweep(true);
    } catch (err) {
      console.error("[sluice] queue recovery failed", err);
    }
    const timer = setInterval(() => void this.tick(), 15_000);
    timer.unref?.();
    process.once("exit", () => {
      for (const child of this.children.values()) killGroup(child, "SIGKILL");
    });
  }

  // ---- public API ---------------------------------------------------------

  async create(spec: JobSpec): Promise<JobDTO> {
    await this.boot();
    const now = Date.now();

    // Asking twice for the same file returns the transfer that already exists.
    for (const job of this.live.values()) {
      const same =
        job.ownerHash === spec.ownerHash &&
        job.videoId === spec.videoId &&
        job.kind === spec.kind &&
        job.videoFormatId === spec.videoFormatId &&
        job.audioFormatId === spec.audioFormatId &&
        job.audioTarget === spec.audioTarget;
      if (!same) continue;
      if (isActiveStatus(job.status)) return this.dto(job);
      if (job.status === "ready" && (job.expiresAt ?? 0) > now + 60_000) return this.dto(job);
    }
    const [existing] = await db
      .select()
      .from(jobs)
      .where(
        and(
          eq(jobs.ownerHash, spec.ownerHash),
          eq(jobs.videoId, spec.videoId),
          eq(jobs.kind, spec.kind),
          eq(jobs.label, spec.label),
          inArray(jobs.status, [...ACTIVE_STATUSES, "ready"]),
        ),
      )
      .orderBy(desc(jobs.createdAt))
      .limit(1);
    if (existing && ACTIVE_STATUSES.includes(existing.status as JobStatus)) {
      // The row is shared across instances; do not start a duplicate just
      // because this process does not have the other instance's live map.
      return rowToDTO(existing);
    }
    if (
      existing?.status === "ready" &&
      existing.expiresAt &&
      existing.expiresAt.getTime() > now + 60_000 &&
      (existing.fileKey || !process.env.VERCEL)
    ) {
      return rowToDTO(existing);
    }

    const mine = [...this.live.values()].filter(
      (job) => job.ownerHash === spec.ownerHash && isActiveStatus(job.status),
    ).length;
    if (mine >= config.maxActivePerOwner) {
      throw new EngineError(
        "too_many",
        `You already have ${mine} transfers under way. Wait for one to finish, or cancel one.`,
        { status: 429 },
      );
    }
    if (this.queue.length >= config.maxQueued) {
      throw new EngineError("busy", "The queue is full right now. Try again in a few minutes.", { status: 503 });
    }
    if (spec.estBytes && spec.estBytes > config.maxBytes) {
      throw new EngineError(
        "too_large",
        `That file is about ${formatBytes(spec.estBytes)}, over this server’s ${formatBytes(config.maxBytes)} limit. Pick a smaller quality.`,
        { status: 413 },
      );
    }

    const job: Live = {
      ...spec,
      id: randomUUID(),
      status: "queued",
      phase: null,
      progress: 0,
      video: null,
      audio: null,
      speed: null,
      eta: null,
      error: null,
      filePath: null,
      fileKey: null,
      workerId: this.workerId,
      fileName: null,
      fileSize: null,
      createdAt: now,
      startedAt: null,
      finishedAt: null,
      expiresAt: null,
      updatedAt: now,
      cancelRequested: false,
      stalled: null,
      lastActivity: now,
      lastPersist: now,
      lastEmit: 0,
      emitTimer: null,
      log: [],
    };

    await db.insert(jobs).values({
      id: job.id,
      ownerHash: job.ownerHash,
      videoId: job.videoId,
      title: job.title,
      channel: job.channel,
      thumbnail: job.thumbnail,
      durationSec: job.durationSec,
      kind: job.kind,
      label: job.label,
      container: job.container,
      videoFormatId: job.videoFormatId,
      audioFormatId: job.audioFormatId,
      audioTarget: job.audioTarget,
      tier: job.tier,
      clientArgs: job.clientArgs,
      estBytes: job.estBytes,
      status: "queued",
      workerId: this.workerId,
      createdAt: new Date(now),
    });

    this.live.set(job.id, job);
    this.queue.push(job.id);
    this.pump();
    return this.dto(job);
  }

  async get(id: string): Promise<JobDTO | null> {
    if (!JOB_ID.test(id)) return null;
    await this.boot();
    const live = this.live.get(id);
    if (live) return this.dto(live);
    const row = await this.row(id);
    return row ? rowToDTO(row) : null;
  }

  async list(ownerHash: string): Promise<JobDTO[]> {
    await this.boot();
    const rows = await db
      .select()
      .from(jobs)
      .where(eq(jobs.ownerHash, ownerHash))
      .orderBy(desc(jobs.createdAt))
      .limit(30);
    return rows.map((row) => {
      const live = this.live.get(row.id);
      return live ? this.dto(live) : rowToDTO(row);
    });
  }

  /** Rebuild the request behind an earlier transfer so it can be run again. */
  async specOf(id: string, ownerHash: string): Promise<JobSpec | null> {
    if (!JOB_ID.test(id)) return null;
    const row = await this.row(id);
    if (!row || row.ownerHash !== ownerHash) return null;
    return {
      ownerHash,
      videoId: row.videoId,
      title: row.title,
      channel: row.channel,
      thumbnail: row.thumbnail,
      durationSec: row.durationSec,
      kind: row.kind === "audio" ? "audio" : "video",
      label: row.label,
      container: row.container,
      videoFormatId: row.videoFormatId,
      audioFormatId: row.audioFormatId,
      audioTarget: (row.audioTarget as AudioKey | null) ?? null,
      tier: row.tier,
      clientArgs: row.clientArgs,
      estBytes: row.estBytes,
    };
  }

  /** Active transfers are cancelled; finished ones are removed along with their file. */
  async discard(id: string, ownerHash: string): Promise<"cancelled" | "removed" | "not_found"> {
    if (!JOB_ID.test(id)) return "not_found";
    await this.boot();
    const live = this.live.get(id);
    if (live) {
      if (live.ownerHash !== ownerHash) return "not_found";
      if (isActiveStatus(live.status)) {
        live.cancelRequested = true;
        const queued = this.queue.indexOf(id);
        if (queued >= 0) {
          this.queue.splice(queued, 1);
          await this.finish(live, "canceled");
        } else {
          this.stop(live);
        }
        return "cancelled";
      }
    }
    const row = await this.row(id);
    if (!row || row.ownerHash !== ownerHash) return "not_found";
    if (row.fileKey) {
      await deleteFile(row.fileKey).catch((err) => console.error("[sluice] storage cleanup failed", id, err));
    }
    await db.delete(jobs).where(eq(jobs.id, id));
    this.live.delete(id);
    await removeDir(id);
    return "removed";
  }

  async file(id: string): Promise<
    { path: string; key?: never; name: string; size: number } | { key: string; path?: never; name: string; size: number } | null
  > {
    if (!JOB_ID.test(id)) return null;
    await this.boot();
    const row = await this.row(id);
    if (!row || row.status !== "ready" || !row.fileName || row.fileSize == null) return null;
    if (row.expiresAt && row.expiresAt.getTime() < Date.now()) return null;
    if (row.fileKey) return { key: row.fileKey, name: row.fileName, size: Number(row.fileSize) };
    if (!row.filePath) return null;
    // Older rows can still use their instance-local file as a fallback.
    const resolved = path.resolve(row.filePath);
    if (!resolved.startsWith(jobDir(id) + path.sep)) return null;
    const stat = await fsp.stat(resolved).catch(() => null);
    if (!stat?.isFile()) return null;
    return { path: resolved, name: row.fileName, size: stat.size };
  }

  /** Keep a request-scoped invocation alive until this transfer settles. */
  async waitForSettled(id: string): Promise<void> {
    const live = this.live.get(id);
    if (!live || !isActiveStatus(live.status)) return;
    await new Promise<void>((resolve) => {
      let unsubscribe = () => {};
      const check = (job: JobDTO) => {
        if (isActiveStatus(job.status)) return;
        unsubscribe();
        resolve();
      };
      unsubscribe = this.subscribe(id, check);
      check(this.dto(live));
    });
  }

  subscribe(id: string, fn: (job: JobDTO) => void): () => void {
    let set = this.subs.get(id);
    if (!set) {
      set = new Set();
      this.subs.set(id, set);
    }
    const target = set;
    target.add(fn);
    return () => {
      target.delete(fn);
      if (target.size === 0 && this.subs.get(id) === target) this.subs.delete(id);
    };
  }

  stats(): { running: number; queued: number } {
    return { running: this.running.size, queued: this.queue.length };
  }

  // ---- internals ----------------------------------------------------------

  private async row(id: string): Promise<Row | null> {
    const [row] = await db.select().from(jobs).where(eq(jobs.id, id)).limit(1);
    return row ?? null;
  }

  private dto(job: Live): JobDTO {
    const position = this.queue.indexOf(job.id);
    return {
      id: job.id,
      videoId: job.videoId,
      title: job.title,
      channel: job.channel,
      thumbnail: job.thumbnail,
      durationSec: job.durationSec,
      kind: job.kind,
      dual: Boolean(job.videoFormatId && job.audioFormatId),
      audioTarget: job.audioTarget,
      label: job.label,
      container: job.container,
      status: job.status,
      phase: job.phase,
      progress: job.progress,
      video: job.video,
      audio: job.audio,
      estBytes: job.estBytes,
      speed: job.speed,
      eta: job.eta,
      queuePosition: position >= 0 ? position + 1 : null,
      error: job.error,
      fileSize: job.fileSize,
      createdAt: job.createdAt,
      finishedAt: job.finishedAt,
      expiresAt: job.expiresAt,
      updatedAt: job.updatedAt,
    };
  }

  private emitNow(job: Live): void {
    const now = Date.now();
    job.updatedAt = now;
    job.lastEmit = now;
    const set = this.subs.get(job.id);
    if (!set || set.size === 0) return;
    const dto = this.dto(job);
    for (const fn of set) {
      try {
        fn(dto);
      } catch {
        /* a closed stream must not break the others */
      }
    }
  }

  /** Called on every progress line: push to subscribers 4×/s, to Postgres every 2 s. */
  private touch(job: Live): void {
    const now = Date.now();
    job.updatedAt = now;
    if (now - job.lastPersist > 2000) void this.persist(job);
    if (now - job.lastEmit >= 250) {
      this.emitNow(job);
    } else if (!job.emitTimer) {
      job.emitTimer = setTimeout(() => {
        job.emitTimer = null;
        this.emitNow(job);
      }, 250 - (now - job.lastEmit));
    }
  }

  private async persist(job: Live, critical = false): Promise<void> {
    job.lastPersist = Date.now();
    try {
      const updated = await db
        .update(jobs)
        .set({
          status: job.status,
          phase: job.phase,
          progress: job.progress,
          container: job.container,
          error: job.error,
          filePath: job.filePath,
          fileKey: job.fileKey,
          workerId: this.workerId,
          fileName: job.fileName,
          fileSize: job.fileSize,
          heartbeatAt: new Date(),
          startedAt: toDate(job.startedAt),
          finishedAt: toDate(job.finishedAt),
          expiresAt: toDate(job.expiresAt),
          log: job.status === "failed" ? job.log.slice(-40).join("\n").slice(0, 8000) : null,
        })
        .where(
          and(
            eq(jobs.id, job.id),
            eq(jobs.workerId, this.workerId),
            inArray(jobs.status, ACTIVE_STATUSES),
          ),
        )
        .returning({ id: jobs.id });
      if (critical && updated.length === 0) throw new Error("Transfer ownership changed");
    } catch (err) {
      console.error("[sluice] could not persist transfer", job.id, err);
      if (critical) throw err;
    }
  }

  private pump(): void {
    while (this.running.size < config.maxConcurrent && this.queue.length > 0) {
      const id = this.queue.shift();
      const job = id ? this.live.get(id) : undefined;
      if (!id || !job || job.status !== "queued") continue;
      this.running.add(id);
      void this.run(job)
        .catch((err) => console.error("[sluice] transfer crashed", err))
        .finally(() => {
          this.running.delete(id);
          this.pump();
        });
    }
    // Everyone still waiting just moved up the line.
    for (const id of this.queue) {
      const waiting = this.live.get(id);
      if (waiting) this.emitNow(waiting);
    }
  }

  private async run(job: Live): Promise<void> {
    const dir = jobDir(job.id);
    try {
      job.status = "downloading";
      job.phase = job.kind === "video" ? "picture" : "sound";
      job.startedAt = Date.now();
      job.lastActivity = Date.now();
      await this.persist(job);
      this.emitNow(job);

      const engine = await getEngine();
      if (job.cancelRequested) return await this.finish(job, "canceled");

      const needsFfmpeg = job.kind === "audio" || Boolean(job.videoFormatId && job.audioFormatId);
      if (needsFfmpeg && !engine.ffmpeg) {
        throw new EngineError("ffmpeg", "ffmpeg is missing on the server, so this file can’t be assembled.");
      }

      await fsp.mkdir(dir, { recursive: true });
      if (job.estBytes) {
        // Both streams and the joined file exist side by side for a moment.
        const needed = job.estBytes * 2.1 + 256 * 1024 * 1024;
        const free = await freeBytes(dir);
        if (free !== null && free < needed) {
          throw new EngineError(
            "disk",
            `The server doesn’t have room for this file right now — it needs about ${formatBytes(needed)} of working space.`,
          );
        }
      }

      const args = [
        ...engine.pre,
        ...baseArgs(engine, job.clientArgs),
        ...transferArgs(job, dir),
        canonicalUrl(job.videoId),
      ];
      const code = await this.spawnAndWatch(job, engine.cmd, args, dir);

      if (job.cancelRequested) return await this.finish(job, "canceled");
      if (job.stalled) return await this.finish(job, "failed", job.stalled);
      if (code !== 0) return await this.finish(job, "failed", classify(job.log.join("\n")).message);

      const output = await findOutput(dir);
      if (!output) {
        return await this.finish(job, "failed", "The engine finished but left no file behind. Try again.");
      }
      const ext = path.extname(output.file).slice(1).toLowerCase() || job.container;
      job.filePath = output.file;
      job.fileSize = output.size;
      job.container = ext;
      job.fileName = downloadName(job, ext);
      job.progress = 1;
      job.expiresAt = Date.now() + config.fileTtlMs;
      if (job.video) job.video = { ...job.video, finished: true };
      if (job.audio) job.audio = { ...job.audio, finished: true };

      if (storageConfigured()) {
        job.fileKey = storageKey(job.id, ext);
        job.status = "processing";
        job.phase = "finish";
        // Save the object key before upload, and make this persistence critical:
        // a ready row must always point at durable storage on every instance.
        await this.persist(job, true);
        try {
          await uploadFile(job.fileKey, output.file);
        } catch (err) {
          console.error("[sluice] storage upload failed", job.id, err);
          throw new EngineError(
            "storage",
            "The file was downloaded but could not be saved for download. Try again.",
            { status: 503, retryable: true },
          );
        }
        await this.persist(job, true);
      } else if (process.env.VERCEL) {
        throw new EngineError("storage", "Durable file storage is not configured on this server.", {
          status: 503,
          retryable: true,
        });
      }
      await this.finish(job, "ready");
    } catch (err) {
      if (!isEngineError(err)) console.error("[sluice] transfer error", err);
      const text = isEngineError(err) ? err.message : "The transfer failed unexpectedly. Try again.";
      await this.finish(job, job.cancelRequested ? "canceled" : "failed", job.cancelRequested ? null : text);
    }
  }

  private spawnAndWatch(job: Live, cmd: string, args: string[], cwd: string): Promise<number | null> {
    return new Promise((resolve, reject) => {
      // Own process group, so cancelling also stops ffmpeg underneath the engine.
      const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"], detached: true, cwd });
      this.children.set(job.id, child);
      if (child.pid) {
        void fsp.writeFile(path.join(cwd, "engine.pid"), String(child.pid)).catch(() => undefined);
      }

      const feed = (stream: Readable | null) => {
        if (!stream) return;
        let buffer = "";
        stream.setEncoding("utf8");
        stream.on("data", (chunk: string) => {
          buffer += chunk;
          const lines = buffer.split(/\r?\n|\r/);
          buffer = lines.pop() ?? "";
          for (const line of lines) this.onLine(job, line.trim());
        });
        stream.on("end", () => {
          if (buffer.trim()) this.onLine(job, buffer.trim());
        });
      };
      feed(child.stdout);
      feed(child.stderr);

      child.on("error", (err) => {
        this.children.delete(job.id);
        reject(err);
      });
      child.on("close", (code) => {
        this.children.delete(job.id);
        resolve(code);
      });
    });
  }

  private onLine(job: Live, line: string): void {
    if (!line) return;
    job.lastActivity = Date.now();

    if (line.startsWith("SLUICE|")) {
      const f = line.split("|");
      const finished = f[1] === "finished";
      const done = toNum(f[2]) ?? 0;
      const fid = f[9] ?? "";
      const vcodec = f[7] ?? "";
      let which: "video" | "audio";
      if (job.kind === "audio") which = "audio";
      else if (fid && fid === job.videoFormatId) which = "video";
      else if (fid && fid === job.audioFormatId) which = "audio";
      else which = vcodec && vcodec !== "none" && vcodec !== "NA" ? "video" : "audio";

      const previous = which === "video" ? job.video : job.audio;
      const total = toNum(f[3]) ?? toNum(f[4]) ?? previous?.total ?? (finished ? done : null);
      const stream: StreamProgress = { done: finished && total ? total : done, total, finished };
      if (which === "video") job.video = stream;
      else job.audio = stream;

      job.status = "downloading";
      job.phase = which === "video" ? "picture" : "sound";
      job.progress = overall(job);
      const speed = finished ? null : toNum(f[5]);
      job.speed = speed;
      if (speed && speed > 0) {
        const known = (job.video?.total ?? 0) + (job.audio?.total ?? 0);
        const all = job.kind === "video" ? Math.max(job.estBytes ?? 0, known) : known;
        const got = (job.video?.done ?? 0) + (job.audio?.done ?? 0);
        job.eta = all > got ? Math.round((all - got) / speed) : toNum(f[6]);
      } else {
        job.eta = null;
      }
      this.touch(job);
      return;
    }

    if (line.startsWith("SLUICEPP|")) {
      const [, state, name] = line.split("|");
      if (state !== "started") return;
      job.status = "processing";
      job.speed = null;
      job.eta = null;
      if (name === "Merger") job.phase = "join";
      else if (name === "ExtractAudio") job.phase = job.audioTarget === "mp3" ? "convert" : "finish";
      else if (job.phase !== "join" && job.phase !== "convert") job.phase = "finish";
      if (job.video) job.video = { ...job.video, finished: true };
      if (job.audio) job.audio = { ...job.audio, finished: true };
      job.progress = Math.max(job.progress, 0.95);
      void this.persist(job);
      this.emitNow(job);
      return;
    }

    job.log.push(line.slice(0, 400));
    if (job.log.length > 80) job.log.splice(0, job.log.length - 80);
  }

  private stop(job: Live): void {
    const child = this.children.get(job.id);
    if (!child) return;
    killGroup(child, "SIGTERM");
    const timer = setTimeout(() => {
      if (this.children.get(job.id) === child) killGroup(child, "SIGKILL");
    }, 4000);
    timer.unref?.();
  }

  private async finish(job: Live, status: JobStatus, error: string | null = null): Promise<void> {
    job.status = status;
    job.error = error;
    job.speed = null;
    job.eta = null;
    job.finishedAt = Date.now();
    if (job.emitTimer) {
      clearTimeout(job.emitTimer);
      job.emitTimer = null;
    }
    if (status !== "ready") {
      job.phase = null;
      if (job.fileKey) {
        await deleteFile(job.fileKey).catch((err) => console.error("[sluice] storage cleanup failed", job.id, err));
      }
      job.fileKey = null;
      job.filePath = null;
      await removeDir(job.id);
    }
    await this.persist(job, status === "ready");
    this.emitNow(job);
    // Keep the detailed view around briefly, then let Postgres answer for it.
    const timer = setTimeout(() => {
      if (!isActiveStatus(job.status)) this.live.delete(job.id);
    }, 10 * 60_000);
    timer.unref?.();
    this.pump();
  }

  /** Fail only transfers whose owner has stopped reporting a heartbeat. */
  private async failStale(): Promise<void> {
    const now = Date.now();
    const stale = and(
      or(
        and(eq(jobs.status, "queued"), lt(jobs.createdAt, new Date(now - 15 * 60_000))),
        and(
          eq(jobs.status, "downloading"),
          lt(jobs.heartbeatAt, new Date(now - config.stallTimeoutMs)),
        ),
        and(
          eq(jobs.status, "processing"),
          lt(jobs.heartbeatAt, new Date(now - config.maxJobMs)),
        ),
      ),
      // Never recover a job from this process's own live map. Another worker
      // may own it, or it may be a legacy row with no worker id yet.
      or(isNull(jobs.workerId), ne(jobs.workerId, this.workerId)),
    );
    const candidates = await db.select({ id: jobs.id, fileKey: jobs.fileKey }).from(jobs).where(stale);
    if (candidates.length === 0) return;
    const ids = candidates.map((row) => row.id);
    const updated = await db
      .update(jobs)
      .set({
        status: "failed",
        phase: null,
        error: "The transfer stopped responding. Start it again.",
        finishedAt: new Date(now),
        heartbeatAt: new Date(now),
        filePath: null,
        fileKey: null,
        workerId: null,
      })
      .where(and(stale, inArray(jobs.id, ids)))
      .returning({ id: jobs.id });
    const updatedIds = new Set(updated.map((row) => row.id));
    for (const row of candidates) {
      if (updatedIds.has(row.id) && row.fileKey) {
        await deleteFile(row.fileKey).catch((err) => console.error("[sluice] stale storage cleanup failed", row.id, err));
      }
    }
  }

  private async tick(): Promise<void> {
    const now = Date.now();
    for (const id of this.children.keys()) {
      const job = this.live.get(id);
      if (!job || job.stalled || job.cancelRequested) continue;
      if (job.status === "downloading" && now - job.lastActivity > config.stallTimeoutMs) {
        job.stalled = "The transfer stalled — YouTube stopped sending data. Start it again.";
        this.stop(job);
      } else if (job.startedAt && now - job.startedAt > config.maxJobMs) {
        job.stalled = "The transfer ran past the time limit and was stopped.";
        this.stop(job);
      }
    }
    if (now - this.lastSweep > 60_000) {
      this.lastSweep = now;
      await this.sweep(false).catch((err) => console.error("[sluice] sweep failed", err));
    }
  }

  /** Janitor: delete expired files, forget old history, clear directories nobody owns. */
  private async sweep(includeOrphans: boolean): Promise<void> {
    await this.failStale();
    const now = new Date();
    const expired = await db
      .select({ id: jobs.id, fileKey: jobs.fileKey })
      .from(jobs)
      .where(and(eq(jobs.status, "ready"), lt(jobs.expiresAt, now)));
    for (const { id, fileKey } of expired) {
      if (fileKey) await deleteFile(fileKey).catch((err) => console.error("[sluice] expired storage cleanup failed", id, err));
      await removeDir(id);
      await db.update(jobs).set({ status: "expired", filePath: null, fileKey: null }).where(eq(jobs.id, id));
      const live = this.live.get(id);
      if (live) {
        live.status = "expired";
        live.filePath = null;
        live.fileKey = null;
        this.emitNow(live);
      }
    }
    await db.delete(jobs).where(lt(jobs.createdAt, new Date(now.getTime() - 7 * 24 * 60 * 60_000)));

    if (!includeOrphans) return;
    const names = (await fsp.readdir(config.jobsDir).catch(() => [] as string[])).filter((n) => JOB_ID.test(n));
    if (names.length === 0) return;
    const kept = await db
      .select({ id: jobs.id })
      .from(jobs)
      .where(and(eq(jobs.status, "ready"), inArray(jobs.id, names)));
    const keep = new Set(kept.map((r) => r.id));
    for (const name of names) {
      if (!keep.has(name) && !this.children.has(name)) {
        await killOrphan(name);
        await removeDir(name);
      }
    }
  }
}

const holder = globalThis as typeof globalThis & { __sluiceJobs?: JobManager };

/** One manager per server process, shared by every route. */
export function jobManager(): JobManager {
  return (holder.__sluiceJobs ??= new JobManager());
}
