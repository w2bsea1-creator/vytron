import { config, ttlMinutes } from "@/lib/config";
import { engineSnapshot, getEngine, warmEngine } from "@/lib/engine";
import { ok } from "@/lib/http";
import { jobManager } from "@/lib/queue";
import type { EngineStatus } from "@/lib/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

/** What the pipeline is running on, and how busy it is. Also nudges provisioning. */
export async function GET() {
  warmEngine();
  // The badge polls this endpoint during a cold start. Wait for the same
  // provisioning promise instead of returning `preparing` forever on every
  // fresh serverless instance.
  try {
    await getEngine();
  } catch {
    // The snapshot below includes the sanitized setup error.
  }
  const snapshot = engineSnapshot();
  const stats = jobManager().stats();
  const engine = snapshot.engine;

  const body: EngineStatus = {
    state: engine ? "ready" : snapshot.preparing ? "preparing" : "unavailable",
    version: engine?.version ?? null,
    ffmpeg: engine?.ffmpegVersion ?? null,
    running: stats.running,
    queued: stats.queued,
    slots: config.maxConcurrent,
    ttlMinutes,
    detail: engine ? (engine.ffmpeg ? null : "ffmpeg is missing") : snapshot.error,
  };
  return ok(body);
}
