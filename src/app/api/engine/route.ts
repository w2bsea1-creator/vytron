import { config, ttlMinutes } from "@/lib/config";
import { engineSnapshot, warmEngine } from "@/lib/engine";
import { ok } from "@/lib/http";
import { jobManager } from "@/lib/queue";
import type { EngineStatus } from "@/lib/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** What the pipeline is running on, and how busy it is. Also nudges provisioning. */
export async function GET() {
  warmEngine();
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
