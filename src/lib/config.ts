import os from "node:os";
import path from "node:path";

function positive(value: string | undefined, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

const dataDir = process.env.SLUICE_DATA_DIR || path.join(os.tmpdir(), "sluice");

export const config = {
  dataDir,
  binDir: path.join(dataDir, "bin"),
  jobsDir: path.join(dataDir, "jobs"),
  cacheDir: path.join(dataDir, "cache"),
  /** Transfers that run at the same time; the rest wait in line. */
  maxConcurrent: Math.min(8, Math.floor(positive(process.env.SLUICE_MAX_CONCURRENT, 2))),
  maxQueued: 24,
  maxActivePerOwner: 3,
  /** How long a finished file is held before the janitor deletes it. */
  fileTtlMs: positive(process.env.SLUICE_FILE_TTL_MINUTES, 60) * 60_000,
  analysisTtlMs: 30 * 60_000,
  analysisUsableMs: 6 * 60 * 60_000,
  analyzeTimeoutMs: 75_000,
  stallTimeoutMs: 180_000,
  maxJobMs: 2 * 60 * 60_000,
  maxBytes: positive(process.env.SLUICE_MAX_GB, 12) * 1024 ** 3,
  /** Optional escape hatches for hosts whose address YouTube challenges. */
  proxy: process.env.YTDLP_PROXY || "",
  cookiesFile: process.env.YTDLP_COOKIES_FILE || "",
} as const;

export const ttlMinutes = Math.round(config.fileTtlMs / 60_000);
