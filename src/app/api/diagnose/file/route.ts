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
  const hash = createHash("sha256");
  const first: number[] = [];
  let byteLength = 0;
  if (response.body) {
    const reader = response.body.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = value instanceof Uint8Array ? value : new Uint8Array(value);
      if (first.length < 16) first.push(...chunk.slice(0, 16 - first.length));
      byteLength += chunk.length;
      hash.update(chunk);
    }
  } else {
    const bytes = new Uint8Array(await response.arrayBuffer());
    first.push(...bytes.slice(0, 16));
    byteLength = bytes.length;
    hash.update(bytes);
  }
  return {
    chain,
    status: response.status,
    contentType: response.headers.get("content-type"),
    contentLength: response.headers.get("content-length"),
    contentRange: response.headers.get("content-range"),
    acceptRanges: response.headers.get("accept-ranges"),
    byteLength,
    firstHex: Buffer.from(first).toString("hex"),
    sha256: hash.digest("hex"),
    body: response.status >= 400 ? Buffer.from(first).toString("utf8") : undefined,
  };
}

async function headersOnly(target: string) {
  const chain: Array<{ status: number; path: string }> = [];
  let url = target;
  for (let hop = 0; hop < 5; hop++) {
    const response = await fetch(url, { cache: "no-store", redirect: "manual" });
    const parsed = new URL(url);
    chain.push({ status: response.status, path: parsed.pathname });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get("location");
      if (!location) break;
      url = new URL(location, url).toString();
      await response.body?.cancel();
      continue;
    }
    const result = {
      chain,
      status: response.status,
      contentType: response.headers.get("content-type"),
      contentLength: response.headers.get("content-length"),
      contentRange: response.headers.get("content-range"),
      acceptRanges: response.headers.get("accept-ranges"),
    };
    // Do not wait for a large Storage body to be cancelled; the headers are
    // sufficient for this diagnostic and cancel can itself stall on a stream.
    void response.body?.cancel().catch(() => undefined);
    return result;
  }
  throw new Error("Redirect chain did not produce a response");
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
    if (url.searchParams.get("mode") === "fullmeta") {
      return Response.json({ target, full: await headersOnly(target) });
    }
    if (url.searchParams.get("mode") === "full") {
      return Response.json({ target, full: await inspect(target) });
    }
    return Response.json({ target, full: await inspect(target), range: await inspect(target, "bytes=0-1023") });
  } catch (err) {
    return Response.json({ target, error: err instanceof Error ? err.message : String(err) }, { status: 500 });
  }
}
