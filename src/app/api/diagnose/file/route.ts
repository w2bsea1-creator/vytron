import { createHash } from "node:crypto";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TOTAL = 3_452_182;

type Followed = { response: Response; chain: Array<{ status: number; path: string }> };

async function follow(target: string, range?: string, stripDownload = false): Promise<Followed> {
  const chain: Array<{ status: number; path: string }> = [];
  let url = target;
  for (let hop = 0; hop < 5; hop++) {
    const response = await fetch(url, {
      cache: "no-store",
      redirect: "manual",
      headers: range ? { Range: range } : undefined,
      signal: AbortSignal.timeout(20_000),
    });
    chain.push({ status: response.status, path: new URL(url).pathname });
    if (![301, 302, 303, 307, 308].includes(response.status)) return { response, chain };
    const location = response.headers.get("location");
    if (!location) break;
    const next = new URL(location, url);
    if (stripDownload) next.searchParams.delete("download");
    url = next.toString();
    await response.body?.cancel();
  }
  throw new Error("Redirect chain did not produce a response");
}

async function inspect(
  target: string,
  range?: string,
  stripDownload = false,
  onChunk?: (chunk: Uint8Array) => void,
) {
  const { response, chain } = await follow(target, range, stripDownload);
  const hash = createHash("sha256");
  const first: number[] = [];
  let byteLength = 0;
  let complete = true;
  let error: string | undefined;
  try {
    if (response.body) {
      const reader = response.body.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = value instanceof Uint8Array ? value : new Uint8Array(value);
        if (first.length < 16) first.push(...chunk.slice(0, 16 - first.length));
        byteLength += chunk.length;
        hash.update(chunk);
        onChunk?.(chunk);
      }
    } else {
      const bytes = new Uint8Array(await response.arrayBuffer());
      first.push(...bytes.slice(0, 16));
      byteLength = bytes.length;
      hash.update(bytes);
      onChunk?.(bytes);
    }
  } catch (err) {
    complete = false;
    error = err instanceof Error ? err.message : String(err);
  }
  return {
    chain,
    status: response.status,
    contentType: response.headers.get("content-type"),
    contentLength: response.headers.get("content-length"),
    contentRange: response.headers.get("content-range"),
    acceptRanges: response.headers.get("accept-ranges"),
    byteLength,
    complete,
    error,
    firstHex: Buffer.from(first).toString("hex"),
    sha256: hash.digest("hex"),
  };
}

async function headersOnly(target: string) {
  const { response, chain } = await follow(target);
  const result = {
    chain,
    status: response.status,
    contentType: response.headers.get("content-type"),
    contentLength: response.headers.get("content-length"),
    contentRange: response.headers.get("content-range"),
    acceptRanges: response.headers.get("accept-ranges"),
  };
  void response.body?.cancel().catch(() => undefined);
  return result;
}

export async function GET(req: Request) {
  const url = new URL(req.url);
  const id = url.searchParams.get("id") ?? "";
  if (!UUID.test(id)) return Response.json({ error: "invalid job id" }, { status: 400 });
  const target = `https://vytron-v2-sea.vercel.app/api/jobs/${id}/file`;
  try {
    const mode = url.searchParams.get("mode");
    if (mode === "meta") {
      const response = await fetch(target, { cache: "no-store", redirect: "manual" });
      const location = response.headers.get("location");
      const parsed = location ? new URL(location, target) : null;
      return Response.json({
        target,
        status: response.status,
        contentType: response.headers.get("content-type"),
        contentLength: response.headers.get("content-length"),
        location: parsed ? { origin: parsed.origin, path: parsed.pathname, queryKeys: [...parsed.searchParams.keys()] } : null,
      });
    }
    if (mode === "range") return Response.json({ target, range: await inspect(target, "bytes=0-1023") });
    if (mode === "fullmeta") return Response.json({ target, full: await headersOnly(target) });
    if (mode === "full-nodownload") return Response.json({ target, full: await inspect(target, undefined, true) });
    if (mode === "full") return Response.json({ target, full: await inspect(target) });
    if (mode === "chunks") {
      const hash = createHash("sha256");
      const chunks: Array<Record<string, unknown>> = [];
      let byteLength = 0;
      for (let start = 0; start < TOTAL; start += 1_048_576) {
        const end = Math.min(start + 1_048_575, TOTAL - 1);
        const result = await inspect(target, `bytes=${start}-${end}`, false, (chunk) => {
          byteLength += chunk.length;
          hash.update(chunk);
        });
        chunks.push({ start, end, status: result.status, byteLength: result.byteLength, contentRange: result.contentRange, complete: result.complete, error: result.error });
        if (result.status !== 206 || !result.complete || result.byteLength !== end - start + 1) break;
      }
      return Response.json({ target, byteLength, sha256: hash.digest("hex"), chunks });
    }
    return Response.json({ target, full: await inspect(target), range: await inspect(target, "bytes=0-1023") });
  } catch (err) {
    return Response.json({ target, error: err instanceof Error ? err.message : String(err) });
  }
}
