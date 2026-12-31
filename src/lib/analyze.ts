// Reads a video's manifest through the engine and reduces ~60 raw formats to
// a ladder a person can choose from: one row per resolution / frame rate / range,
// one option per codec, each already paired with the right sound stream and container.

import { eq, lt } from "drizzle-orm";
import { db } from "@/db";
import { ensureSchema } from "@/db/ensure";
import { videos } from "@/db/schema";
import { config } from "./config";
import { baseArgs, exec, getEngine, type Engine } from "./engine";
import { classify, EngineError, isEngineError } from "./errors";
import type { Analysis, AudioOption, Codec, Container, QualityRow, VideoOption } from "./types";
import { canonicalUrl } from "./youtube-url";

/** Bumped whenever the stored shape or the way ladders are judged changes: older entries are ignored. */
const CACHE_VERSION = 3;

export type StoredAnalysis = Analysis & { clientArgs: string | null; v: number };

const SAFE_ID = /^[A-Za-z0-9_.-]{1,40}$/;
const TIERS = [144, 240, 360, 480, 720, 1080, 1440, 2160, 4320];

// YouTube decides, per network address, which of its player clients it will answer.
// From an address it trusts, the default clients return the whole ladder (4K and up).
// From one it doesn't — common for data-centre addresses — they demand a sign-in,
// while a few other clients still hand over streams up to 1080p. So: ask the default
// way first; when that is refused or comes back thin, ask through every client that
// might still answer, and keep the best ladder rather than the first one.
const EMBEDDED_CLIENT = "youtube:player_client=web_embedded";
const BROAD_CLIENTS = "youtube:player_client=default,ios_producer,web_embedded,tv,mweb";
const NARROW_CLIENTS = "youtube:player_client=ios_producer,web_embedded";
const RETRY_CODES = new Set(["bot_check", "forbidden", "no_formats", "engine", "rate_limited", "network"]);
/** After a refusal, go straight to the broad route for a while (it includes the default clients). */
const LIMITED_FOR_MS = 5 * 60_000;
/** A limited ladder is only trusted briefly, so the full one returns soon after the limit lifts. */
const LIMITED_CACHE_MS = 2 * 60_000;
const THIN_SIGNS = /skipped as they are missing a URL|not a bot|Sign in to confirm/i;

const weatherHolder = globalThis as typeof globalThis & { __sluiceWeather?: { limitedUntil: number } };
const weather = (weatherHolder.__sluiceWeather ??= { limitedUntil: 0 });

const str = (v: unknown): string => (typeof v === "string" ? v : "");
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

type VideoCand = {
  id: string;
  ext: string;
  codec: Codec;
  label: string;
  width: number;
  height: number;
  fps: number;
  hdr: boolean;
  tbr: number;
  bytes: number | null;
  https: boolean;
  hasAudio: boolean;
  tier: number;
};

type AudioCand = {
  id: string;
  family: "aac" | "opus" | "other";
  abr: number;
  bytes: number | null;
  channels: number;
  langPref: number;
};

function videoCodec(vcodec: string): { codec: Codec; label: string } {
  const c = vcodec.toLowerCase();
  if (c.startsWith("avc") || c.startsWith("h264")) return { codec: "h264", label: "H.264" };
  if (c.startsWith("vp09") || c.startsWith("vp9")) return { codec: "vp9", label: "VP9" };
  if (c.startsWith("av01") || c.startsWith("av1")) return { codec: "av1", label: "AV1" };
  if (c.startsWith("hev") || c.startsWith("hvc") || c.startsWith("h265")) return { codec: "hevc", label: "HEVC" };
  return { codec: "other", label: c.split(".")[0].toUpperCase().slice(0, 8) || "Video" };
}

/** YouTube's own label when it is a standard rung, otherwise derived from the frame size. */
function tierOf(note: string, width: number, height: number): number {
  const labelled = /^(\d{3,4})p/.exec(note);
  if (labelled && TIERS.includes(Number(labelled[1]))) return Number(labelled[1]);
  const short = Math.min(width, height) || height || width;
  const long = Math.max(width, height);
  const effective = Math.max(short, Math.round((long * 9) / 16));
  return TIERS.reduce((best, t) => (Math.abs(t - effective) < Math.abs(best - effective) ? t : best), TIERS[0]);
}

function sizeOf(f: Record<string, unknown>, kbps: number | null, duration: number): number | null {
  const exact = num(f.filesize) ?? num(f.filesize_approx);
  if (exact && exact > 0) return Math.round(exact);
  if (kbps && duration > 0) return Math.round(kbps * 125 * duration);
  return null;
}

function containerOfExt(ext: string): Container {
  return ext === "mp4" || ext === "webm" ? ext : "mkv";
}

function normalize(raw: Record<string, unknown>, id: string, clientArgs: string | null): StoredAnalysis {
  const liveStatus = str(raw.live_status);
  if (raw.is_live === true || liveStatus === "is_live") {
    throw new EngineError("live", "This is a live stream that’s still running. Come back once it has ended.");
  }
  if (liveStatus === "is_upcoming") {
    throw new EngineError("upcoming", "This premiere or live stream hasn’t started yet.");
  }

  const duration = num(raw.duration) ?? 0;
  const formats = Array.isArray(raw.formats) ? (raw.formats as Array<Record<string, unknown>>) : [];

  const videoCands: VideoCand[] = [];
  const audioCands: AudioCand[] = [];

  for (const f of formats) {
    const formatId = str(f.format_id);
    const ext = str(f.ext);
    const vcodec = str(f.vcodec);
    const acodec = str(f.acodec);
    const protocol = str(f.protocol);
    const note = str(f.format_note);
    if (!SAFE_ID.test(formatId) || f.has_drm === true || ext === "mhtml") continue;

    const hasVideo = vcodec !== "" && vcodec !== "none";
    const hasAudio = acodec !== "" && acodec !== "none";

    if (hasVideo) {
      const width = num(f.width) ?? 0;
      const height = num(f.height) ?? 0;
      if (!width && !height) continue;
      const tbr = num(f.tbr) ?? num(f.vbr) ?? 0;
      const { codec, label } = videoCodec(vcodec);
      const range = str(f.dynamic_range);
      videoCands.push({
        id: formatId,
        ext,
        codec,
        label,
        width,
        height,
        fps: num(f.fps) ?? 30,
        hdr: range !== "" && range !== "SDR",
        tbr,
        bytes: sizeOf(f, tbr || null, duration),
        https: protocol.startsWith("http"),
        hasAudio,
        tier: tierOf(note, width, height),
      });
    } else if (vcodec === "none" && hasAudio) {
      if (!protocol.startsWith("http") || /drc/i.test(formatId) || /DRC/.test(note)) continue;
      const abr = num(f.abr) ?? num(f.tbr) ?? 0;
      const a = acodec.toLowerCase();
      audioCands.push({
        id: formatId,
        family: a.startsWith("mp4a") ? "aac" : a.startsWith("opus") ? "opus" : "other",
        abr,
        bytes: sizeOf(f, abr || null, duration),
        channels: num(f.audio_channels) ?? 2,
        langPref: num(f.language_preference) ?? -1,
      });
    }
  }

  // Original-language track first, then stereo (plays everywhere), then bitrate.
  const byPreference = (a: AudioCand, b: AudioCand) =>
    b.langPref - a.langPref ||
    Number(b.channels <= 2) - Number(a.channels <= 2) ||
    b.abr - a.abr;
  const aac = audioCands.filter((a) => a.family === "aac").sort(byPreference)[0] ?? null;
  const opus = audioCands.filter((a) => a.family === "opus").sort(byPreference)[0] ?? null;
  const anyAudio = [...audioCands].sort(byPreference)[0] ?? null;
  const separateAudio = anyAudio !== null;
  const audioLabel = (a: AudioCand) =>
    `${a.family === "aac" ? "AAC" : a.family === "opus" ? "Opus" : "Audio"} ${Math.round(a.abr)} kbps`;

  const pair = (c: VideoCand): { container: Container; audio: AudioCand | null } => {
    if (c.hasAudio || !separateAudio) return { container: containerOfExt(c.ext), audio: null };
    if (c.codec === "vp9") {
      return opus ? { container: "webm", audio: opus } : { container: "mkv", audio: aac ?? anyAudio };
    }
    if (c.codec === "h264" || c.codec === "hevc" || c.codec === "av1") {
      if (aac) return { container: "mp4", audio: aac };
      if (c.codec === "av1" && opus) return { container: "webm", audio: opus };
      return { container: "mkv", audio: opus ?? anyAudio };
    }
    return { container: "mkv", audio: aac ?? opus ?? anyAudio };
  };

  // Separate picture streams beat pre-joined ones (better sound can be attached),
  // direct HTTPS beats segmented HLS, then the higher bitrate wins.
  const rank = (c: VideoCand) => (c.hasAudio && separateAudio ? 0 : 2) + (c.https ? 1 : 0);
  const better = (a: VideoCand, b: VideoCand) => (rank(a) !== rank(b) ? rank(a) > rank(b) : a.tbr > b.tbr);

  const grouped = new Map<string, { tier: number; hfr: boolean; hdr: boolean; byCodec: Map<Codec, VideoCand> }>();
  for (const c of videoCands) {
    const hfr = c.fps > 40;
    const key = `${c.tier}-${hfr ? "hfr" : "sfr"}-${c.hdr ? "hdr" : "sdr"}`;
    let row = grouped.get(key);
    if (!row) {
      row = { tier: c.tier, hfr, hdr: c.hdr, byCodec: new Map() };
      grouped.set(key, row);
    }
    const current = row.byCodec.get(c.codec);
    if (!current || better(c, current)) row.byCodec.set(c.codec, c);
  }

  const rows: QualityRow[] = [...grouped.entries()]
    .map(([key, row]) => {
      // H.264 plays everywhere but stops at 1080p; above that VP9 is the widest-supported.
      const order: Codec[] =
        row.tier <= 1080 ? ["h264", "vp9", "av1", "hevc", "other"] : ["vp9", "av1", "hevc", "h264", "other"];
      const chosen = order.map((codec) => row.byCodec.get(codec)).filter((c): c is VideoCand => Boolean(c));
      const options: VideoOption[] = chosen.map((c) => {
        const { container, audio } = pair(c);
        return {
          formatId: c.id,
          codec: c.codec,
          codecLabel: c.label,
          container,
          audioFormatId: audio?.id ?? null,
          audioLabel: audio ? audioLabel(audio) : "",
          bytes: c.bytes === null ? null : c.bytes + (audio?.bytes ?? 0),
          kbps: c.tbr ? Math.round(c.tbr) : null,
          width: c.width,
          height: c.height,
        };
      });
      return {
        key,
        tier: row.tier,
        fps: Math.round(Math.max(...chosen.map((c) => c.fps))),
        hdr: row.hdr,
        options,
        hfr: row.hfr,
      };
    })
    .filter((row) => row.options.length > 0)
    .sort((a, b) => b.tier - a.tier || Number(b.hfr) - Number(a.hfr) || Number(b.hdr) - Number(a.hdr))
    .map(({ key, tier, fps, hdr, options }) => ({ key, tier, fps, hdr, options }));

  const audio: AudioOption[] = [];
  if (aac) {
    audio.push({
      key: "m4a",
      name: "M4A",
      detail: `AAC · ${Math.round(aac.abr)} kbps · exactly as published`,
      formatId: aac.id,
      bytes: aac.bytes,
      converted: false,
    });
  }
  if (opus) {
    audio.push({
      key: "opus",
      name: "Opus",
      detail: `Opus · ${Math.round(opus.abr)} kbps · exactly as published`,
      formatId: opus.id,
      bytes: opus.bytes,
      converted: false,
    });
  }
  const mp3Source = [aac, opus, anyAudio].filter((a): a is AudioCand => a !== null).sort((a, b) => b.abr - a.abr)[0];
  if (mp3Source) {
    audio.push({
      key: "mp3",
      name: "MP3",
      detail: "Converted from the best stream · variable bitrate, around 245 kbps",
      formatId: mp3Source.id,
      bytes: duration > 0 ? Math.round((duration * 245_000) / 8) : null,
      converted: true,
    });
  }

  if (rows.length === 0 && audio.length === 0) {
    throw new EngineError("no_formats", "YouTube didn’t offer any downloadable streams for this video.");
  }

  const thumb = str(raw.thumbnail);
  let thumbnail = `https://i.ytimg.com/vi/${id}/hqdefault.jpg`;
  try {
    const url = new URL(thumb);
    if (url.protocol === "https:" && /(^|\.)(ytimg\.com|ggpht\.com|googleusercontent\.com)$/.test(url.hostname)) {
      thumbnail = url.toString();
    }
  } catch {
    /* keep the fallback */
  }

  const uploadYear = Number(str(raw.upload_date).slice(0, 4));

  return {
    id,
    title: (str(raw.title) || "Untitled video").slice(0, 300),
    channel: (str(raw.channel) || str(raw.uploader)).slice(0, 120),
    durationSec: Math.round(duration),
    thumbnail,
    year: uploadYear > 2000 ? uploadYear : null,
    rows,
    audio,
    maxTier: rows[0]?.tier ?? 0,
    fetchedAt: Date.now(),
    limited: false,
    clientArgs,
    v: CACHE_VERSION,
  };
}

async function readCache(id: string, maxAgeMs: number): Promise<StoredAnalysis | null> {
  try {
    await ensureSchema();
    const [row] = await db.select().from(videos).where(eq(videos.id, id)).limit(1);
    if (!row || Date.now() - row.fetchedAt.getTime() > maxAgeMs) return null;
    const payload = row.payload as StoredAnalysis;
    return payload.v === CACHE_VERSION ? payload : null;
  } catch (err) {
    console.warn("[sluice] analysis cache read failed", err);
    return null;
  }
}

async function writeCache(analysis: StoredAnalysis): Promise<void> {
  try {
    await ensureSchema();
    const fetchedAt = new Date(analysis.fetchedAt);
    await db
      .insert(videos)
      .values({ id: analysis.id, payload: analysis, fetchedAt })
      .onConflictDoUpdate({ target: videos.id, set: { payload: analysis, fetchedAt } });
    await db.delete(videos).where(lt(videos.fetchedAt, new Date(Date.now() - 2 * 24 * 60 * 60_000)));
  } catch (err) {
    console.warn("[sluice] analysis cache write failed", err);
  }
}

type Attempt = { analysis: StoredAnalysis; thin: boolean } | { error: EngineError };

const unreadable = () =>
  new EngineError("engine", "The engine returned something unreadable. Try again.", { status: 502 });

/** One engine call through one set of player clients. */
async function attempt(engine: Engine, id: string, clientArgs: string | null): Promise<Attempt> {
  const result = await exec(
    engine.cmd,
    [...engine.pre, ...baseArgs(engine, clientArgs), "--dump-single-json", canonicalUrl(id)],
    config.analyzeTimeoutMs,
    64_000_000,
  );
  if (result.timedOut) {
    return {
      error: new EngineError("network", "YouTube took too long to answer. Try again in a moment.", {
        retryable: true,
        status: 504,
      }),
    };
  }
  if (result.code !== 0) return { error: classify(result.stderr || result.stdout) };

  let raw: unknown;
  try {
    raw = JSON.parse(result.stdout);
  } catch {
    return { error: unreadable() };
  }
  if (!raw || typeof raw !== "object") return { error: unreadable() };

  try {
    const analysis = normalize(raw as Record<string, unknown>, id, clientArgs);
    // No separate sound streams, or streams the engine had to skip: a partial answer.
    return {
      analysis,
      thin: analysis.rows.length === 0 || analysis.audio.length === 0 || THIN_SIGNS.test(result.stderr),
    };
  } catch (err) {
    if (isEngineError(err)) return { error: err };
    throw err;
  }
}

const ladderScore = (a: StoredAnalysis) => a.maxTier * 100 + a.rows.length + (a.audio.length > 0 ? 50 : 0);

async function fetchManifest(id: string): Promise<StoredAnalysis> {
  const engine = await getEngine();
  const startedAt = Date.now();
  const plan: Array<string | null> =
    startedAt < weather.limitedUntil
      ? [EMBEDDED_CLIENT, BROAD_CLIENTS, NARROW_CLIENTS]
      : [null, EMBEDDED_CLIENT, BROAD_CLIENTS, NARROW_CLIENTS];

  let best: StoredAnalysis | null = null;
  let lastError: EngineError | null = null;
  let refusal: EngineError | null = null;
  let fellBack = plan[0] !== null;

  for (const clientArgs of plan) {
    if (Date.now() - startedAt > 60_000) break;
    const outcome = await attempt(engine, id, clientArgs);

    if ("error" in outcome) {
      lastError = outcome.error;
      if (outcome.error.code === "bot_check") refusal ??= outcome.error;
      // Private, removed, still live: no other client will change that.
      if (!RETRY_CODES.has(outcome.error.code)) break;
      if (clientArgs === null) {
        weather.limitedUntil = Date.now() + LIMITED_FOR_MS;
        fellBack = true;
      }
      continue;
    }

    if (!best || ladderScore(outcome.analysis) > ladderScore(best)) best = outcome.analysis;
    if (clientArgs === null && outcome.thin) {
      // The default route answered, but thinly: see whether the others do better.
      weather.limitedUntil = Date.now() + LIMITED_FOR_MS;
      fellBack = true;
      continue;
    }
    if (clientArgs !== null && outcome.thin) {
      // A fallback can still be partial. Keep it as a safe result, but try the
      // remaining clients before giving up on a better ladder.
      fellBack = true;
      continue;
    }
    break;
  }

  if (!best) {
    throw refusal ?? lastError ?? new EngineError("engine", "The link could not be read. Try again.", { status: 502 });
  }

  // VP9/AV1 or anything above 1080p only come from the default clients, so their
  // presence means the full ladder got through even on the fallback route.
  const full = best.rows.some(
    (row) => row.tier > 1080 || row.options.some((o) => o.codec === "vp9" || o.codec === "av1"),
  );
  return { ...best, limited: fellBack && !full };
}

const holder = globalThis as typeof globalThis & { __sluiceInflight?: Map<string, Promise<StoredAnalysis>> };
const inflight = (holder.__sluiceInflight ??= new Map<string, Promise<StoredAnalysis>>());

/**
 * Cached for half an hour; concurrent requests for the same video share one engine call.
 * A limited ladder is re-checked after two minutes, or at once when `fresh` is asked for.
 */
export async function analyze(id: string, opts: { fresh?: boolean } = {}): Promise<StoredAnalysis> {
  const cached = await readCache(id, config.analysisTtlMs);
  if (cached) {
    const expired = cached.limited && (opts.fresh === true || Date.now() - cached.fetchedAt > LIMITED_CACHE_MS);
    if (!expired) return cached;
  }
  let pending = inflight.get(id);
  if (!pending) {
    if (inflight.size >= 6) {
      throw new EngineError("busy", "The server is reading a lot of links right now. Try again in a few seconds.", {
        retryable: true,
        status: 503,
      });
    }
    pending = fetchManifest(id)
      .then(async (analysis) => {
        await writeCache(analysis);
        return analysis;
      })
      .finally(() => inflight.delete(id));
    inflight.set(id, pending);
  }
  return pending;
}

/** The analysis a transfer is validated against (never trusts ids from the browser). */
export function storedAnalysis(id: string): Promise<StoredAnalysis | null> {
  return readCache(id, config.analysisUsableMs);
}

export function toPublic(analysis: StoredAnalysis): Analysis {
  const { clientArgs: _clientArgs, v: _v, ...rest } = analysis;
  void _clientArgs;
  void _v;
  return rest;
}
