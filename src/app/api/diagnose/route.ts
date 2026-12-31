import { config } from "@/lib/config";
import { baseArgs, exec, getEngine } from "@/lib/engine";
import { canonicalUrl } from "@/lib/youtube-url";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 180;

// Temporary local diagnostic for the reported Shorts URL. Remove after verification.
const VIDEO_ID = "1mJL4xrkGvI";
const CLIENTS = [
  null,
  "youtube:player_client=web_embedded",
  "youtube:player_client=default,ios_producer,web_embedded,tv,mweb",
  "youtube:player_client=ios_producer,web_embedded",
] as const;

function scrub(value: string): string {
  let result = value.slice(-12_000);
  if (config.proxy) result = result.split(config.proxy).join("[proxy]");
  if (config.cookiesFile) result = result.split(config.cookiesFile).join("[cookies file]");
  return result;
}

export async function GET() {
  const engine = await getEngine();
  const results = [];
  for (const clientArgs of CLIENTS) {
    const result = await exec(
      engine.cmd,
      [...engine.pre, ...baseArgs(engine, clientArgs), "--dump-single-json", canonicalUrl(VIDEO_ID)],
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
    results.push({
      clientArgs,
      code: result.code,
      timedOut: result.timedOut,
      stderr: scrub(result.stderr),
      ...summary,
    });
  }
  return Response.json({
    engine: {
      version: engine.version,
      ffmpeg: engine.ffmpeg,
      ffmpegVersion: engine.ffmpegVersion,
    },
    results,
  });
}
