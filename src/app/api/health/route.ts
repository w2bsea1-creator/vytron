import { db } from "@/db";
import { sql } from "drizzle-orm";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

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
    await db.execute(sql`select 1`);
    return Response.json({ ok: true });
  } catch (err) {
    if (new URL(req.url).searchParams.get("debug") === "1") {
      return Response.json({ ok: false, ...debugError(err) });
    }
    return Response.json({ ok: false }, { status: 500 });
  }
}
