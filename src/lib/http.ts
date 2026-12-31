import { createHash } from "node:crypto";
import { NextResponse } from "next/server";
import { isEngineError } from "./errors";

const NO_STORE = { "Cache-Control": "no-store" };

export function ok<T>(body: T, status = 200) {
  return NextResponse.json(body, { status, headers: NO_STORE });
}

export function fail(status: number, code: string, message: string, headers?: Record<string, string>) {
  return NextResponse.json({ error: { code, message } }, { status, headers: { ...NO_STORE, ...headers } });
}

export function failFrom(err: unknown) {
  if (isEngineError(err)) return fail(err.status, err.code, err.message);
  console.error("[sluice] unexpected error", err);
  return fail(500, "internal", "Something went wrong on the server. Try again.");
}

/**
 * The browser holds a random workspace key and sends it as a header. We only ever
 * store its hash, and use it to scope the transfer list to that browser.
 */
export function ownerHash(req: Request): string | null {
  const key = req.headers.get("x-sluice-key") ?? "";
  if (!/^[A-Za-z0-9_-]{16,80}$/.test(key)) return null;
  return createHash("sha256").update(key).digest("hex");
}

export function clientIp(req: Request): string {
  const forwarded = req.headers.get("x-forwarded-for")?.split(",")[0];
  return (forwarded ?? req.headers.get("x-real-ip") ?? "local").trim().slice(0, 64) || "local";
}

export async function readJson(req: Request): Promise<Record<string, unknown>> {
  try {
    const body: unknown = await req.json();
    return body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}
