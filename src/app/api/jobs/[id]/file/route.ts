import fs from "node:fs";
import { Readable } from "node:stream";
import { fail } from "@/lib/http";
import { jobManager } from "@/lib/queue";
import { contentType, createSignedUrl } from "@/lib/storage";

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
      // Next 16.4.6 removes Content-Length from route-handler streams. Let the
      // browser fetch the private object directly instead; Storage then owns the
      // byte count, Range responses, and download headers. The service key stays
      // on the server and the signed URL expires with the file's retention window.
      const signed = await createSignedUrl(file.key);
      const location = `${signed}${signed.includes("?") ? "&" : "?"}download=${encodeURIComponent(file.name)}`;
      return new Response(null, {
        status: 307,
        headers: {
          Location: location,
          "Cache-Control": "private, no-store",
          "X-Content-Type-Options": "nosniff",
        },
      });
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
