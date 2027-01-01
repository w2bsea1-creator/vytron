import { db } from "@/db";
import { ensureSchema } from "@/db/ensure";
import { sql } from "drizzle-orm";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

function debugError(err: unknown): Record<string, unknown> {
  if (!err || typeof err !== "object") return { error: String(err) };
  const value = err as { message?: unknown; code?: unknown; cause?: unknown };
  const cause =
    value.cause && typeof value.cause === "object"
      ? (value.cause as { message?: unknown; code?: unknown })
      : null;
  return {
    error: typeof value.message === "string" ? value.message : String(err),
    code: typeof value.code === "string" ? value.code : null,
    cause: cause
      ? {
          error: typeof cause.message === "string" ? cause.message : String(cause),
          code: typeof cause.code === "string" ? cause.code : null,
        }
      : null,
  };
}

export async function GET(req: Request) {
  try {
    // A bare `select 1` proves only that the socket connected. Check the schema
    // and both tables too, so a broken cache or queue cannot look healthy.
    await ensureSchema();
    await db.execute(sql`select 1 from "videos" limit 1`);
    await db.execute(sql`select 1 from "jobs" limit 1`);
    return Response.json({ ok: true });
  } catch (err) {
    if (new URL(req.url).searchParams.get("debug") === "1") {
      return Response.json({ ok: false, ...debugError(err) });
    }
    return Response.json({ ok: false }, { status: 500 });
  }
}
