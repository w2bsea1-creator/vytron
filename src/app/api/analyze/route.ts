import { analyze, toPublic } from "@/lib/analyze";
import { clientIp, fail, failFrom, ok, readJson } from "@/lib/http";
import { take } from "@/lib/rate-limit";
import { explainBadLink, parseYouTubeId } from "@/lib/youtube-url";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// Keep API routes in one compatible Vercel function group so the queue and
// its temporary files are shared by job creation and download requests.
export const maxDuration = 300;

/** Read a link: returns the video's details and every quality on offer. */
export async function POST(req: Request) {
  const body = await readJson(req);
  const url = typeof body.url === "string" ? body.url.trim() : "";
  if (!url) return fail(400, "empty", "Paste a YouTube link first.");

  const id = parseYouTubeId(url);
  if (!id) return fail(400, "bad_link", explainBadLink(url));

  const gate = take(`analyze:${clientIp(req)}`, 12, 12);
  if (!gate.ok) {
    return fail(429, "slow_down", `That’s a lot of links at once. Try again in ${gate.retryAfter} seconds.`, {
      "Retry-After": String(gate.retryAfter),
    });
  }

  try {
    const analysis = await analyze(id, { fresh: body.fresh === true });
    return ok({ analysis: toPublic(analysis) });
  } catch (err) {
    return failFrom(err);
  }
}
