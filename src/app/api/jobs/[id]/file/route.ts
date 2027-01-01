import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { fail } from "@/lib/http";
import { jobManager } from "@/lib/queue";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

type Ctx = { params: Promise<{ id: string }> };

const MIME: Record<string, string> = {
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mkv": "video/x-matroska",
  ".m4a": "audio/mp4",
  ".mp3": "audio/mpeg",
  ".opus": "audio/ogg",
};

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
    "Content-Type": MIME[path.extname(file.name).toLowerCase()] ?? "application/octet-stream",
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
