import { fail, failFrom, ok, ownerHash } from "@/lib/http";
import { jobManager } from "@/lib/queue";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

type Ctx = { params: Promise<{ id: string }> };

/** Snapshot of one transfer. The unguessable id is the capability. */
export async function GET(_req: Request, ctx: Ctx) {
  const { id } = await ctx.params;
  try {
    const job = await jobManager().get(id);
    return job ? ok({ job, now: Date.now() }) : fail(404, "not_found", "That transfer no longer exists.");
  } catch (err) {
    return failFrom(err);
  }
}

/** Cancel a transfer that is under way, or remove a finished one and its file. */
export async function DELETE(req: Request, ctx: Ctx) {
  const { id } = await ctx.params;
  const owner = ownerHash(req);
  if (!owner) return fail(400, "no_key", "This browser session isn’t set up yet. Reload the page and try again.");
  try {
    const result = await jobManager().discard(id, owner);
    if (result === "not_found") return fail(404, "not_found", "That transfer no longer exists.");
    return ok({ result });
  } catch (err) {
    return failFrom(err);
  }
}
