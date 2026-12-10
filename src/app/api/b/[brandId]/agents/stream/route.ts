import { withBrandScope } from "@/lib/db";
import { redact } from "@/lib/log";
import { currentUser } from "@/server/session";

export const dynamic = "force-dynamic";

/**
 * Server-Sent Events of persisted agent events for one brand. Each event's id is the database id,
 * so a reconnecting browser (EventSource sends Last-Event-ID) resumes exactly where it stopped.
 * The stream ends after ~50 s; EventSource reconnects on its own. Events are read from the
 * database, never generated here, so what is shown is what was recorded.
 */
export async function GET(req: Request, { params }: { params: Promise<{ brandId: string }> }) {
  const { brandId } = await params;
  const user = await currentUser();
  if (!user || !user.roles[brandId]) return new Response("Not found", { status: 404 });
  const url = new URL(req.url);
  const header = req.headers.get("last-event-id");
  let after = BigInt(/^\d+$/.test(header ?? "") ? header! : /^\d+$/.test(url.searchParams.get("after") ?? "") ? url.searchParams.get("after")! : "0");
  const runId = url.searchParams.get("run");
  const enc = new TextEncoder();
  const started = Date.now();
  const stream = new ReadableStream({
    async start(controller) {
      const send = (s: string) => controller.enqueue(enc.encode(s));
      send("retry: 3000\n\n");
      try {
        while (Date.now() - started < 50_000 && !req.signal.aborted) {
          const rows = await withBrandScope([brandId], (tx) => tx<{ id: bigint; run_id: string; kind: string; tool_name: string | null; request_id: string | null; summary: string; created_at: Date; role: string; status: string; provider: string }[]>`
            select e.id, e.run_id, e.kind, e.tool_name, e.request_id, e.summary, e.created_at, r.role, r.status, r.provider
            from agent_events e join agent_runs r on r.id = e.run_id
            where e.brand_id = ${brandId} and e.id > ${after} ${runId && /^[0-9a-f-]{36}$/.test(runId) ? tx`and e.run_id = ${runId}` : tx``}
            order by e.id limit 100`);
          for (const r of rows) {
            after = r.id;
            send(`id: ${r.id}\nevent: agent\ndata: ${JSON.stringify(redact({ ...r, id: String(r.id) }))}\n\n`);
          }
          if (rows.length === 0) {
            send(": keep-alive\n\n");
            await new Promise((res) => setTimeout(res, 2_000));
          }
        }
      } catch {
        send("event: error\ndata: {\"error\":\"stream interrupted\"}\n\n");
      } finally {
        controller.close();
      }
    },
  });
  return new Response(stream, { headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform", Connection: "keep-alive", "X-Accel-Buffering": "no" } });
}
