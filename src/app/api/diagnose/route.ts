import fs from "node:fs";
import path from "node:path";
import { analyze, toPublic } from "@/lib/analyze";
import { config } from "@/lib/config";
import { baseArgs, exec, getEngine } from "@/lib/engine";
import { canonicalUrl } from "@/lib/youtube-url";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

// Temporary local diagnostic for the reported Shorts URL. Remove after verification.
const VIDEO_ID = "1mJL4xrkGvI";
const VARIANTS = {
  default: { clientArgs: null, network: [] },
  embedded: { clientArgs: "youtube:player_client=web_embedded", network: [] },
  "embedded-skip-webpage": {
    clientArgs: "youtube:player_client=web_embedded;player_skip=webpage",
    network: [],
  },
  "embedded-skip-all": {
    clientArgs: "youtube:player_client=web_embedded;player_skip=webpage,configs,js",
    network: [],
  },
  "embedded-skip-configs": {
    clientArgs: "youtube:player_client=web_embedded;player_skip=configs,js,initial_data",
    network: [],
  },
  "embedded-ipv4": { clientArgs: "youtube:player_client=web_embedded", network: ["--force-ipv4"] },
  "embedded-ipv6": { clientArgs: "youtube:player_client=web_embedded", network: ["--force-ipv6"] },
  all: { clientArgs: "youtube:player_client=all", network: [] },
  android: { clientArgs: "youtube:player_client=android_vr", network: [] },
  tv: { clientArgs: "youtube:player_client=tv_downgraded,tv_simply,visionos,tv_samsung", network: [] },
} as const;

function scrub(value: string): string {
  let result = value.slice(-12_000);
  if (config.proxy) result = result.split(config.proxy).join("[proxy]");
  if (config.cookiesFile) result = result.split(config.cookiesFile).join("[cookies file]");
  return result;
}

function fileInfo(file: string): Record<string, unknown> {
  try {
    const stat = fs.statSync(file);
    return { exists: true, size: stat.size, mode: (stat.mode & 0o777).toString(8) };
  } catch {
    return { exists: false };
  }
}

export async function GET(req: Request) {
  const url = new URL(req.url);
  const requested = url.searchParams.get("variant") ?? "embedded";
  const requestedId = url.searchParams.get("id") ?? VIDEO_ID;
  if (!/^[A-Za-z0-9_-]{11}$/.test(requestedId)) {
    return Response.json({ error: "invalid video id" }, { status: 400 });
  }
  if (url.searchParams.get("action") === "analyze") {
    try {
      const analysis = await analyze(requestedId, { fresh: true });
      return Response.json({ analysis: toPublic(analysis) });
    } catch (err) {
      const value = err as { code?: unknown; status?: unknown; message?: unknown };
      return Response.json(
        {
          error: typeof value.message === "string" ? value.message : String(err),
          code: typeof value.code === "string" ? value.code : "internal",
        },
        { status: typeof value.status === "number" ? value.status : 500 },
      );
    }
  }
  const variant = VARIANTS[requested as keyof typeof VARIANTS] ?? VARIANTS.embedded;
  const engine = await getEngine();
  const ffmpegPath = path.join(process.cwd(), "node_modules", "ffmpeg-static", "ffmpeg");
  const ffmpegCheck = await exec(ffmpegPath, ["-version"], 15_000);
  const result = await exec(
    engine.cmd,
    [
      ...engine.pre,
      ...baseArgs(engine, variant.clientArgs),
      ...variant.network,
      ...(url.searchParams.get("verbose") === "1" ? ["--verbose"] : []),
      "--dump-single-json",
      canonicalUrl(requestedId),
    ],
    45_000,
    64_000_000,
  );
  let summary: Record<string, unknown> = {};
  if (result.code === 0) {
    try {
      const raw = JSON.parse(result.stdout) as Record<string, unknown>;
      summary = {
        title: raw.title,
        formats: Array.isArray(raw.formats) ? raw.formats.length : 0,
      };
    } catch {
      summary = { unreadable: true };
    }
  }
  return Response.json({
    engine: {
      version: engine.version,
      ffmpeg: engine.ffmpeg,
      ffmpegVersion: engine.ffmpegVersion,
    },
    variant: requested,
    files: {
      cwd: process.cwd(),
      binary: ffmpegPath,
      binaryInfo: fileInfo(ffmpegPath),
      installerExists: fs.existsSync(path.join(process.cwd(), "node_modules", "ffmpeg-static", "install.js")),
      ffmpegCheck: {
        code: ffmpegCheck.code,
        timedOut: ffmpegCheck.timedOut,
        stdout: ffmpegCheck.stdout.slice(0, 300),
        stderr: scrub(ffmpegCheck.stderr).slice(0, 1000),
      },
    },
    result: {
      code: result.code,
      timedOut: result.timedOut,
      stderr: scrub(result.stderr),
      ...summary,
    },
  });
}
