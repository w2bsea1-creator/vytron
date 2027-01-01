import { fail } from "@/lib/http";
import { jobManager } from "@/lib/queue";
import { isActiveStatus, type JobDTO } from "@/lib/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

type Ctx = { params: Promise<{ id: string }> };

/** Live progress for one transfer as Server-Sent Events. Closes when the transfer settles. */
export async function GET(req: Request, ctx: Ctx) {
  const { id } = await ctx.params;
  const manager = jobManager();
  const initial = await manager.get(id).catch(() => null);
  if (!initial) return fail(404, "not_found", "That transfer no longer exists.");

  const encoder = new TextEncoder();
  let cleanup = () => {};

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;
      const write = (text: string) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(text));
        } catch {
          cleanup();
        }
      };
      const send = (job: JobDTO) => {
        write(`data: ${JSON.stringify(job)}\n\n`);
        if (!isActiveStatus(job.status)) cleanup();
      };
      const unsubscribe = manager.subscribe(id, send);
      const ping = setInterval(() => write(": keep-alive\n\n"), 15_000);
      cleanup = () => {
        if (closed) return;
        closed = true;
        clearInterval(ping);
        unsubscribe();
        try {
          controller.close();
        } catch {
          /* already closed */
        }
      };
      req.signal.addEventListener("abort", cleanup);
      write("retry: 3000\n\n");
      send(initial);
    },
    cancel() {
      cleanup();
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      // no-transform keeps compression middleware and proxies from buffering the stream.
      "Cache-Control": "no-cache, no-store, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}
