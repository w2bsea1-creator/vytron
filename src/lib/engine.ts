// Engine manager. Finds or provisions the two binaries the pipeline needs:
//   - yt-dlp  (talks to YouTube, picks streams)
//   - ffmpeg  (joins picture and sound, converts audio)
// yt-dlp is fetched on first use from its official release channel and refreshed
// in the background when it gets stale, because YouTube changes break old builds.

import { spawn, type ChildProcess } from "node:child_process";
import ffmpegStatic from "ffmpeg-static";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeWebStream } from "node:stream/web";
import { config } from "./config";
import { EngineError } from "./errors";

const RELEASES = "https://github.com/yt-dlp/yt-dlp/releases/latest/download/";
const REFRESH_AFTER_MS = 3 * 24 * 60 * 60_000;
const REFRESH_CHECK_EVERY_MS = 6 * 60 * 60_000;

export type Engine = {
  cmd: string;
  pre: string[];
  version: string;
  source: "env" | "managed" | "system";
  file: string | null;
  asset: string | null;
  ffmpeg: string | null;
  ffmpegFlag: boolean;
  ffmpegVersion: string | null;
};

type EngineStore = {
  engine: Engine | null;
  pending: Promise<Engine> | null;
  error: string | null;
  refreshCheckedAt: number;
  ffmpegRetryAt: number;
};

const holder = globalThis as typeof globalThis & { __sluiceEngine?: EngineStore };
const store: EngineStore = (holder.__sluiceEngine ??= {
  engine: null,
  pending: null,
  error: null,
  refreshCheckedAt: 0,
  ffmpegRetryAt: 0,
});

export type ExecResult = { code: number | null; stdout: string; stderr: string; timedOut: boolean };

/** Run a binary with an argument array (never a shell) and collect its output. */
export function exec(
  cmd: string,
  args: string[],
  timeoutMs: number,
  maxStdout = 8_000_000,
): Promise<ExecResult> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    let child: ChildProcess;
    const done = (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGKILL");
      } catch {
        /* already gone */
      }
    }, timeoutMs);
    try {
      child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
    } catch (err) {
      stderr = String(err);
      done(-1);
      return;
    }
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout += chunk;
      if (stdout.length > maxStdout) child.kill("SIGKILL");
    });
    child.stderr?.on("data", (chunk: string) => {
      stderr += chunk;
      if (stderr.length > 400_000) stderr = stderr.slice(-200_000);
    });
    child.on("error", (err) => {
      stderr += String(err);
      done(-1);
    });
    child.on("close", (code) => done(code));
  });
}

async function exists(file: string, mode = fs.constants.R_OK): Promise<boolean> {
  try {
    await fsp.access(file, mode);
    return true;
  } catch {
    return false;
  }
}

async function versionOf(cmd: string, pre: string[]): Promise<string | null> {
  const result = await exec(cmd, [...pre, "--version"], 40_000);
  const version = result.stdout.trim().split(/\s+/)[0] ?? "";
  return result.code === 0 && /^\d{4}\.\d{1,2}\.\d{1,2}/.test(version) ? version : null;
}

async function findPython(): Promise<string | null> {
  for (const candidate of ["python3", "python"]) {
    const result = await exec(
      candidate,
      ["-c", "import sys; print(int(sys.version_info >= (3, 10)))"],
      10_000,
    );
    if (result.code === 0 && result.stdout.trim() === "1") return candidate;
  }
  return null;
}

/** Name of the self-contained release build for this machine, if one exists. */
function standaloneAsset(): string | null {
  if (process.platform === "darwin") return "yt-dlp_macos";
  if (process.platform !== "linux") return null;
  const report = process.report?.getReport() as unknown as
    | { header?: { glibcVersionRuntime?: string } }
    | undefined;
  const musl = !report?.header?.glibcVersionRuntime;
  if (process.arch === "x64") return musl ? "yt-dlp_musllinux" : "yt-dlp_linux";
  if (process.arch === "arm64") return musl ? "yt-dlp_musllinux_aarch64" : "yt-dlp_linux_aarch64";
  return null;
}

async function fetchTo(url: string, dest: string): Promise<void> {
  const res = await fetch(url, { redirect: "follow", signal: AbortSignal.timeout(240_000) });
  if (!res.ok || !res.body) throw new Error(`HTTP ${res.status} from the release server`);
  const tmp = `${dest}.${process.pid}.${Date.now()}.part`;
  try {
    await pipeline(
      Readable.fromWeb(res.body as unknown as NodeWebStream),
      fs.createWriteStream(tmp, { mode: 0o755 }),
    );
    await fsp.chmod(tmp, 0o755);
    await fsp.rename(tmp, dest);
  } catch (err) {
    await fsp.rm(tmp, { force: true });
    throw err;
  }
}

async function findFfmpeg(): Promise<{ path: string; flag: boolean; version: string } | null> {
  // Use the package's resolved path so Next can trace the binary into serverless
  // functions instead of leaving a runtime-only path that does not exist there.
  const explicit = path.join(process.cwd(), "node_modules", "ffmpeg-static", "ffmpeg");
  const vendored = typeof ffmpegStatic === "string" ? ffmpegStatic : explicit;
  const candidates: Array<{ path: string; flag: boolean }> = [];
  if (process.env.FFMPEG_PATH) candidates.push({ path: process.env.FFMPEG_PATH, flag: true });
  // Try the traced path first. On a cold Vercel instance the first exec can
  // take longer than the old 15-second probe, even though the binary is present.
  candidates.push({ path: explicit, flag: true });
  if (vendored !== explicit) candidates.push({ path: vendored, flag: true });
  candidates.push({ path: "ffmpeg", flag: false });
  // A cold static binary can need more than 15 seconds to start. Retry once with
  // a longer bound instead of caching a permanently missing ffmpeg.
  for (let attempt = 0; attempt < 2; attempt++) {
    for (const candidate of candidates) {
      if (candidate.flag && !(await exists(candidate.path, fs.constants.X_OK))) continue;
      const result = await exec(candidate.path, ["-version"], attempt === 0 ? 30_000 : 60_000);
      const match = /ffmpeg version (\S+)/.exec(result.stdout);
      if (result.code === 0 && match) {
        return { ...candidate, version: match[1].replace(/-static$/, "") };
      }
    }
  }
  return null;
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function resolveEngine(): Promise<Engine> {
  await fsp.mkdir(config.binDir, { recursive: true });
  await fsp.mkdir(config.cacheDir, { recursive: true });
  await fsp.mkdir(config.jobsDir, { recursive: true });

  let ff = await findFfmpeg();
  if (!ff && !process.env.VERCEL) {
    // Local dependencies installed without lifecycle scripts can be repaired
    // without making a serverless cold start wait on a network download.
    const installer = path.join(process.cwd(), "node_modules", "ffmpeg-static", "install.js");
    if (await exists(installer)) {
      await exec(process.execPath, [installer], 240_000);
      ff = await findFfmpeg();
    }
  }
  const complete = (
    part: Pick<Engine, "cmd" | "pre" | "version" | "source" | "file" | "asset">,
  ): Engine => ({
    ...part,
    ffmpeg: ff?.path ?? null,
    ffmpegFlag: ff?.flag ?? false,
    ffmpegVersion: ff?.version ?? null,
  });

  const fromEnv = process.env.YTDLP_PATH;
  if (fromEnv) {
    const version = await versionOf(fromEnv, []);
    if (version) return complete({ cmd: fromEnv, pre: [], version, source: "env", file: null, asset: null });
  }

  const python = await findPython();
  const zipPath = path.join(config.binDir, "yt-dlp");
  const binPath = path.join(config.binDir, "yt-dlp-standalone");
  const asset = standaloneAsset();

  const zipEngine = async () => {
    if (!python) return null;
    const version = await versionOf(python, [zipPath]);
    return version
      ? complete({ cmd: python, pre: [zipPath], version, source: "managed", file: zipPath, asset: "yt-dlp" })
      : null;
  };
  const binEngine = async () => {
    if (!asset) return null;
    const version = await versionOf(binPath, []);
    return version
      ? complete({ cmd: binPath, pre: [], version, source: "managed", file: binPath, asset })
      : null;
  };

  // Already provisioned on a previous boot?
  if (await exists(zipPath)) {
    const engine = await zipEngine();
    if (engine) return engine;
  }
  if (await exists(binPath)) {
    const engine = await binEngine();
    if (engine) return engine;
  }

  // Provision: the small Python build when a modern Python is present,
  // otherwise the self-contained build for this platform.
  const problems: string[] = [];
  if (python) {
    try {
      await fetchTo(`${RELEASES}yt-dlp`, zipPath);
      const engine = await zipEngine();
      if (engine) return engine;
      problems.push("the Python build did not start");
    } catch (err) {
      problems.push(`Python build: ${message(err)}`);
    }
  }
  if (asset) {
    try {
      await fetchTo(`${RELEASES}${asset}`, binPath);
      const engine = await binEngine();
      if (engine) return engine;
      problems.push("the standalone build did not start");
    } catch (err) {
      problems.push(`standalone build: ${message(err)}`);
    }
  }

  const systemVersion = await versionOf("yt-dlp", []);
  if (systemVersion) {
    return complete({ cmd: "yt-dlp", pre: [], version: systemVersion, source: "system", file: null, asset: null });
  }

  console.error("[sluice] engine setup failed:", problems.join("; ") || "no build for this platform");
  throw new EngineError(
    "engine_setup",
    "The download engine couldn’t be set up on this server yet. Try again in a minute.",
    { retryable: true, status: 503 },
  );
}

/** Replace a stale managed build without interrupting running transfers. */
function refreshIfStale(engine: Engine): void {
  if (engine.source !== "managed" || !engine.file || !engine.asset) return;
  const now = Date.now();
  if (now - store.refreshCheckedAt < REFRESH_CHECK_EVERY_MS) return;
  store.refreshCheckedAt = now;
  const { file, asset } = engine;
  void (async () => {
    try {
      const stat = await fsp.stat(file);
      if (now - stat.mtimeMs < REFRESH_AFTER_MS) return;
      await fetchTo(`${RELEASES}${asset}`, file);
      const version = await versionOf(engine.cmd, engine.pre);
      if (version && store.engine) store.engine = { ...store.engine, version };
    } catch (err) {
      console.warn("[sluice] engine refresh skipped:", message(err));
    }
  })();
}

export function getEngine(): Promise<Engine> {
  const current = store.engine;
  if (current) {
    refreshIfStale(current);
    if (!current.ffmpeg && Date.now() >= store.ffmpegRetryAt) {
      // Do not let one slow cold-start probe permanently disable audio and
      // merged video on this instance. Retry at most once every 30 seconds.
      store.ffmpegRetryAt = Date.now() + 30_000;
      store.pending ??= findFfmpeg().then(
        (ff) => {
          const updated: Engine = {
            ...current,
            ffmpeg: ff?.path ?? null,
            ffmpegFlag: ff?.flag ?? false,
            ffmpegVersion: ff?.version ?? null,
          };
          store.engine = updated;
          store.error = null;
          store.pending = null;
          if (ff) store.ffmpegRetryAt = 0;
          return updated;
        },
        (err) => {
          store.pending = null;
          store.error = message(err);
          throw err;
        },
      );
    }
    return store.pending ?? Promise.resolve(current);
  }
  store.pending ??= resolveEngine().then(
    (engine) => {
      store.engine = engine;
      store.error = null;
      store.pending = null;
      return engine;
    },
    (err) => {
      store.pending = null;
      store.error = message(err);
      throw err;
    },
  );
  return store.pending;
}

/** Start provisioning without waiting for it. */
export function warmEngine(): void {
  getEngine().catch(() => {
    /* reported through engineSnapshot */
  });
}

export function engineSnapshot(): { engine: Engine | null; preparing: boolean; error: string | null } {
  return { engine: store.engine, preparing: store.pending !== null, error: store.error };
}

/** Arguments every engine call shares. */
export function baseArgs(engine: Engine, clientArgs?: string | null): string[] {
  const args = [
    "--ignore-config",
    "--no-playlist",
    "--color",
    "never",
    "--js-runtimes",
    `node:${process.execPath}`,
    "--cache-dir",
    config.cacheDir,
    "--socket-timeout",
    "20",
  ];
  if (engine.ffmpeg && engine.ffmpegFlag) args.push("--ffmpeg-location", engine.ffmpeg);
  if (config.proxy) args.push("--proxy", config.proxy);
  if (config.cookiesFile) args.push("--cookies", config.cookiesFile);
  if (clientArgs) args.push("--extractor-args", clientArgs);
  return args;
}
