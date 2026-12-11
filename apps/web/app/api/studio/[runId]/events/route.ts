import { subscribeRunEvents } from "../../../../../../../services/delivery/live";
import { getPlannedRunView } from "../../../../../../../services/studio/runs";
import { errorResponse } from "../../../_lib/errors";
import { requireRunAccess } from "../../../_lib/viewer";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Live progress (server-sent events): the run's full view now, then again after every
 * change (debounced), announced by Postgres NOTIFY. If LISTEN is not possible, the
 * stream says "fallback" and the page polls instead.
 */
export async function GET(req: Request, { params }: { params: Promise<{ runId: string }> }) {
  let runId: string;
  let first: Awaited<ReturnType<typeof getPlannedRunView>>;
  try {
    runId = (await params).runId;
    await requireRunAccess(req, runId);
    first = await getPlannedRunView(runId);
  } catch (error) {
    return errorResponse(error, "Run events");
  }
  const encoder = new TextEncoder();
  let cleanup = () => {};

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let closed = false;
      let timer: NodeJS.Timeout | undefined;
      let sending = false;
      let pending = false;
      const write = (s: string) => {
        if (!closed) controller.enqueue(encoder.encode(s));
      };
      const sendView = async () => {
        if (closed) return;
        if (sending) {
          pending = true;
          return;
        }
        sending = true;
        try {
          const view = await getPlannedRunView(runId);
          write(`event: view\ndata: ${JSON.stringify(view)}\n\n`);
        } catch (e) {
          write(`event: problem\ndata: ${JSON.stringify(String(e instanceof Error ? e.message : e))}\n\n`);
        } finally {
          sending = false;
          if (pending) {
            pending = false;
            schedule();
          }
        }
      };
      const schedule = () => {
        clearTimeout(timer);
        timer = setTimeout(() => void sendView(), 400);
      };
      const keepAlive = setInterval(() => write(`: keep-alive\n\n`), 20_000);
      let unsubscribe = () => {};
      cleanup = () => {
        if (closed) return;
        closed = true;
        clearTimeout(timer);
        clearInterval(keepAlive);
        unsubscribe();
        try {
          controller.close();
        } catch {
          // already closed
        }
      };
      req.signal.addEventListener("abort", cleanup);

      write(`retry: 3000\nevent: view\ndata: ${JSON.stringify(first)}\n\n`);
      try {
        unsubscribe = await subscribeRunEvents(runId, schedule, schedule);
      } catch (e) {
        console.warn("[events] live updates unavailable:", e instanceof Error ? e.message : e);
        write(`event: fallback\ndata: "poll"\n\n`);
        cleanup();
      }
    },
    cancel() {
      cleanup();
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}
