import { after } from "next/server";
import { storedAnalysis } from "@/lib/analyze";
import { fail, failFrom, ok, ownerHash, readJson } from "@/lib/http";
import { jobManager, type JobSpec } from "@/lib/queue";
import { take } from "@/lib/rate-limit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// Background transfers share this invocation's bounded lifetime. The response
// still returns as soon as the job is queued; after() keeps that invocation alive.
export const maxDuration = 300;

/** This browser's transfers, newest first. */
export async function GET(req: Request) {
  const owner = ownerHash(req);
  if (!owner) return ok({ jobs: [], now: Date.now() });
  try {
    return ok({ jobs: await jobManager().list(owner), now: Date.now() });
  } catch (err) {
    return failFrom(err);
  }
}

/**
 * Start a transfer. The browser only names a choice; the stream ids, container and
 * size all come from the analysis stored on the server.
 */
export async function POST(req: Request) {
  const owner = ownerHash(req);
  if (!owner) return fail(400, "no_key", "This browser session isn’t set up yet. Reload the page and try again.");

  const gate = take(`jobs:${owner}`, 8, 6);
  if (!gate.ok) {
    return fail(429, "slow_down", `Too many transfers started at once. Try again in ${gate.retryAfter} seconds.`, {
      "Retry-After": String(gate.retryAfter),
    });
  }

  const body = await readJson(req);
  const manager = jobManager();

  try {
    let spec: JobSpec | null;

    if (typeof body.retryOf === "string") {
      spec = await manager.specOf(body.retryOf, owner);
      if (!spec) return fail(404, "not_found", "That transfer no longer exists.");
    } else {
      const videoId = typeof body.videoId === "string" ? body.videoId : "";
      if (!/^[A-Za-z0-9_-]{11}$/.test(videoId)) return fail(400, "bad_video", "Read a link first.");

      const analysis = await storedAnalysis(videoId);
      if (!analysis) {
        return fail(409, "stale", "That link was read a while ago. Read it again to get the current formats.");
      }
      const common = {
        ownerHash: owner,
        videoId,
        title: analysis.title,
        channel: analysis.channel,
        thumbnail: analysis.thumbnail,
        durationSec: analysis.durationSec,
        clientArgs: analysis.clientArgs,
      };

      if (body.kind === "audio") {
        const option = analysis.audio.find((a) => a.key === body.audio);
        if (!option) return fail(400, "bad_choice", "Pick one of the listed audio formats.");
        spec = {
          ...common,
          kind: "audio",
          label: `Audio · ${option.name}`,
          container: option.key,
          videoFormatId: null,
          audioFormatId: option.formatId,
          audioTarget: option.key,
          tier: null,
          estBytes: option.bytes,
        };
      } else {
        const formatId = typeof body.formatId === "string" ? body.formatId : "";
        const row = analysis.rows.find((r) => r.options.some((o) => o.formatId === formatId));
        const option = row?.options.find((o) => o.formatId === formatId);
        if (!row || !option) return fail(400, "bad_choice", "Pick one of the listed qualities.");
        spec = {
          ...common,
          kind: "video",
          label: `${row.tier}p${row.fps > 40 ? row.fps : ""}${row.hdr ? " HDR" : ""} · ${option.codecLabel}`,
          container: option.container,
          videoFormatId: option.formatId,
          audioFormatId: option.audioFormatId,
          audioTarget: null,
          tier: row.tier,
          estBytes: option.bytes,
        };
      }
    }

    const job = await manager.create(spec);
    after(() => manager.waitForSettled(job.id));
    return ok({ job }, 201);
  } catch (err) {
    return failFrom(err);
  }
}
