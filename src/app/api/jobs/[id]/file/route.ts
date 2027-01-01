import fs from "node:fs";
import { Readable } from "node:stream";
import { fail } from "@/lib/http";
import { jobManager } from "@/lib/queue";
import { contentType, openFile } from "@/lib/storage";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

type Ctx = { params: Promise<{ id: string }> };

function disposition(name: string): string {
  const ascii = name.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "'");
  const encoded = encodeURIComponent(name).replace(
    /['()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

/**
 * Streams the finished file from disk. Supports Range requests, so multi-gigabyte
 * 4K files can be paused and resumed by the browser's download manager.
 */
export async function GET(req: Request, ctx: Ctx) {
  const { id } = await ctx.params;
  const file = await jobManager()
    .file(id)
    .catch(() => null);
  if (!file) return fail(404, "gone", "That file is no longer on the server. Start the transfer again.");

  if (file.key) {
    try {
      const upstream = await openFile(file.key, req.headers.get("range"));
      const headers = new Headers({
        "Content-Type": contentType(file.name),
        "Content-Disposition": disposition(file.name),
        "Accept-Ranges": "bytes",
        "Cache-Control": "private, no-store, no-transform",
        "X-Content-Type-Options": "nosniff",
      });
      for (const name of ["content-type", "content-length", "content-range", "accept-ranges"]) {
        const value = upstream.headers.get(name);
        if (value) headers.set(name, value);
      }
      // Supabase may use chunked responses. Keep the byte count explicit for
      // browsers and download managers instead of relying on that header.
      if (upstream.status === 200) {
        headers.set("Content-Length", String(file.size));
      } else if (upstream.status === 206) {
        const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(upstream.headers.get("content-range") ?? "");
        if (match) headers.set("Content-Length", String(Number(match[2]) - Number(match[1]) + 1));
      }
      if (upstream.status === 416) {
        return new Response(upstream.body, { status: 416, headers });
      }
      if (!upstream.ok) {
        await upstream.body?.cancel();
        return fail(
          upstream.status === 404 ? 404 : 502,
          upstream.status === 404 ? "gone" : "storage_unavailable",
          upstream.status === 404
            ? "That file is no longer on the server. Start the transfer again."
            : "The file store is temporarily unavailable. Try again.",
        );
      }
      return new Response(upstream.body, { status: upstream.status, headers });
    } catch (err) {
      console.error("[sluice] storage download failed", err);
      return fail(503, "storage_unavailable", "The file store is temporarily unavailable. Try again.");
    }
  }

  if (!file.path) return fail(404, "gone", "That file is no longer on the server. Start the transfer again.");

  const total = file.size;
  let start = 0;
  let end = total - 1;
  let status = 200;

  const range = req.headers.get("range");
  const match = range ? /^bytes=(\d*)-(\d*)$/.exec(range.trim()) : null;
  if (match && (match[1] || match[2])) {
    if (match[1]) {
      start = Number(match[1]);
      if (match[2]) end = Math.min(Number(match[2]), total - 1);
    } else {
      start = Math.max(0, total - Number(match[2]));
    }
    if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= total) {
      return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${total}` } });
    }
    status = 206;
  }

  const headers = new Headers({
    "Content-Type": contentType(file.name),
    "Content-Length": String(end - start + 1),
    "Content-Disposition": disposition(file.name),
    "Accept-Ranges": "bytes",
    "Cache-Control": "private, no-store, no-transform",
    "X-Content-Type-Options": "nosniff",
  });
  if (status === 206) headers.set("Content-Range", `bytes ${start}-${end}/${total}`);

  const source = fs.createReadStream(file.path, { start, end, highWaterMark: 1024 * 1024 });
  const body = Readable.toWeb(source) as unknown as ReadableStream<Uint8Array>;
  return new Response(body, { status, headers });
}
