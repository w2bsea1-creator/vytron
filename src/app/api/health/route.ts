import { db } from "@/db";
import { sql } from "drizzle-orm";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  try {
    await db.execute(sql`select 1`);
    return Response.json({ ok: true });
  } catch (err) {
    if (new URL(req.url).searchParams.get("debug") === "1") {
      const detail = err instanceof Error ? err.message : String(err);
      return Response.json({ ok: false, error: detail.replace(/postgresql:\/\/\S+/g, "[database URL]") });
    }
    return Response.json({ ok: false }, { status: 500 });
  }
}
