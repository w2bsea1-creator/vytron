import { createHash } from "node:crypto";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function inspect(target: string, range?: string) {
  const chain: Array<{ status: number; path: string }> = [];
  let url = target;
  let response: Response | null = null;
  for (let hop = 0; hop < 5; hop++) {
    response = await fetch(url, {
      cache: "no-store",
      redirect: "manual",
      headers: range ? { Range: range } : undefined,
    });
    const parsed = new URL(url);
    chain.push({ status: response.status, path: parsed.pathname });
    if (![301, 302, 303, 307, 308].includes(response.status)) break;
    const location = response.headers.get("location");
    if (!location) break;
    url = new URL(location, url).toString();
    await response.body?.cancel();
    response = null;
  }
  if (!response) throw new Error("Redirect chain did not produce a response");
  const bytes = new Uint8Array(await response.arrayBuffer());
  return {
    chain,
    status: response.status,
    contentType: response.headers.get("content-type"),
    contentLength: response.headers.get("content-length"),
    contentRange: response.headers.get("content-range"),
    acceptRanges: response.headers.get("accept-ranges"),
    byteLength: bytes.length,
    firstHex: Buffer.from(bytes.slice(0, 16)).toString("hex"),
    sha256: createHash("sha256").update(bytes).digest("hex"),
    body: response.status >= 400 ? Buffer.from(bytes.slice(0, 1000)).toString("utf8") : undefined,
  };
}

export async function GET(req: Request) {
  const url = new URL(req.url);
  const id = url.searchParams.get("id") ?? "";
  if (!UUID.test(id)) return Response.json({ error: "invalid job id" }, { status: 400 });
  const target = `https://vytron-v2-sea.vercel.app/api/jobs/${id}/file`;
  try {
    if (url.searchParams.get("mode") === "meta") {
      const response = await fetch(target, { cache: "no-store", redirect: "manual" });
      const location = response.headers.get("location");
      const parsed = location ? new URL(location, target) : null;
      const body = await response.text();
      return Response.json({
        target,
        status: response.status,
        contentType: response.headers.get("content-type"),
        contentLength: response.headers.get("content-length"),
        location: parsed ? { origin: parsed.origin, path: parsed.pathname, queryKeys: [...parsed.searchParams.keys()] } : null,
        body: body.slice(0, 1000),
      });
    }
    if (url.searchParams.get("mode") === "range") {
      return Response.json({ target, range: await inspect(target, "bytes=0-1023") });
    }
    return Response.json({ target, full: await inspect(target), range: await inspect(target, "bytes=0-1023") });
  } catch (err) {
    return Response.json({ target, error: err instanceof Error ? err.message : String(err) }, { status: 500 });
  }
}
