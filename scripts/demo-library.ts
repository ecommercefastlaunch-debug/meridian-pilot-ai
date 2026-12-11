/**
 * Demo only: add the creative-library fixture (old, archived, deleted, multi-asset, scheduled and
 * never-run ads, unused files, a Page post) to the simulated "act_demo_ph" account, then import it the
 * normal way: through the library jobs and the simulated Meta adapter. Refuses outside the demo.
 */
import { closeDb, sql, withSystem } from "@/lib/db";
import { env } from "@/lib/env";
import { DemoAdapter } from "@/meta/demo-adapter";
import { startLibrarySync } from "@/library/sync";
import { drain } from "@/worker/run";

async function main() {
  if (env().APP_ENV !== "demo") throw new Error("demo:library only runs against the demo (APP_ENV=demo)");
  const [b] = await sql()<{ id: string }[]>`select id from brands where slug = 'masterclass' and is_demo`;
  if (!b) throw new Error("No demo data. Run `npm run db:reset` first.");
  await DemoAdapter.seedLibraryFixture(sql(), "act_demo_ph");
  await DemoAdapter.seedAudienceFixture(sql()); // audiences, a dark post and hidden posts for reuse and audience tests
  const r = await withSystem((tx) => startLibrarySync(tx, b.id, { reason: "manual" }));
  console.log("Library import", r.status, r.accounts, r.pages);
  await drain(undefined, 300, ["library_sync", "library_history", "library_thumbs"]);
  const [n] = await sql()<{ n: number }[]>`select count(*)::int as n from library_assets where brand_id = ${b.id} and merged_into is null`;
  console.log(`Done: ${n.n} creatives in the demo library.`);
}

main()
  .catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exitCode = 1;
  })
  .finally(() => closeDb());
