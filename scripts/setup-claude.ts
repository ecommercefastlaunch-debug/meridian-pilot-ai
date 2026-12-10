/**
 * Verify the Claude connection for this environment: the configured model (AGENT_MODEL) exists for
 * the server's ANTHROPIC_API_KEY and one tiny Messages call succeeds. Stores the result (never the
 * key) so the dashboard can show "Claude connected" or the exact reason it is not.
 *
 *   npm run setup:claude
 *
 * Costs one very small API call (a few tokens). Use a key created in the Anthropic Console for this
 * environment's workspace; never a personal chat login or a laptop session.
 */
import { closeDb, withSystem } from "@/lib/db";
import { env } from "@/lib/env";
import { verifyClaude } from "@/agents/runtime/transport";

async function main() {
  const e = env();
  console.log(`Environment: ${e.APP_ENV}  model: ${e.AGENT_MODEL}  key present: ${e.ANTHROPIC_API_KEY ? "yes" : "no"}`);
  const r = await withSystem((tx) => verifyClaude(tx));
  console.log(r.ok ? `Claude connected. ${r.detail}. request id: ${r.requestId ?? "n/a"}` : `Claude not connected: ${r.detail}`);
  await closeDb();
  process.exit(r.ok ? 0 : 1);
}
main().catch(async (err) => {
  console.error(err instanceof Error ? err.message : err);
  await closeDb();
  process.exit(1);
});
