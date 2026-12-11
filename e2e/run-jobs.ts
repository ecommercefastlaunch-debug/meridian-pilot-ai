// Test helper: runs queued jobs of the given kinds against the e2e database (simulated Meta only), or syncs simulated insights.
import { drain } from "@/worker/run";
import { closeDb, sql } from "@/lib/db";
import { syncInsights } from "@/domain/sync";

const [cmd, ...rest] = process.argv.slice(2);
if (cmd === "insights") {
  const [b] = await sql()<{ id: string }[]>`select id from brands where slug = 'masterclass' and is_demo`;
  await syncInsights(b.id, "act_demo_ph", { refetchDays: 14 });
} else {
  await drain(undefined, 50, [cmd, ...rest]);
}
await closeDb();
