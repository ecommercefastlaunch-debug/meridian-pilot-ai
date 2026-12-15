/**
 * Demo/test only: the owner's worked sales-attribution example (src/demo/pos-example.ts) for the RD Masterclass demo brand,
 * so the Pancake POS figures on Home, Campaigns and Creatives can be seen. A simulated shop and simulated Meta numbers only:
 * nothing here calls Pancake or Meta, and every id and value is synthetic.
 *
 *   npx tsx scripts/seed-pos-demo.ts
 *
 * It places the example relative to the application clock (`appNow`) and prints the returned object as one JSON line
 * (scope, the two ad ids, the video's asset id, the connection id). Running it again changes nothing.
 * It refuses unless APP_ENV=demo or DATABASE_URL is a test database, and refuses if any live Meta connection exists.
 */
import { closeDb, sql } from "@/lib/db";
import { env } from "@/lib/env";
import { appNow } from "@/lib/clock";
import { DEMO_USERS } from "@/demo/seed";
import { seedPosExample } from "@/demo/pos-example";

function guard() {
  const url = process.env.DATABASE_URL ?? "";
  const testDb = /_(test|e2e)(\?|$)/.test(url) || (!!process.env.TEST_DATABASE_URL && url === process.env.TEST_DATABASE_URL);
  if (env().APP_ENV !== "demo" && !testDb) throw new Error("seed-pos-demo runs only with APP_ENV=demo or on a test database");
}

async function main() {
  guard();
  const live = await sql()`select 1 from meta_connections where adapter <> 'demo' limit 1`;
  if (live.length) throw new Error("A live Meta connection exists in this database; refusing to seed demo orders here");
  const [brand] = await sql()<{ id: string }[]>`select id from brands where slug = 'masterclass' and is_demo`;
  if (!brand) throw new Error("No demo brand: run the demo workflow first (npm run demo:workflow)");
  const [owner] = await sql()<{ id: string }[]>`select id from users where email = ${DEMO_USERS.owner}`;
  if (!owner) throw new Error("No demo owner: run the demo workflow first (npm run demo:workflow)");
  const result = await seedPosExample(brand.id, owner.id, { now: await appNow(sql()) });
  console.log(JSON.stringify(result));
}

main()
  .catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  })
  .finally(() => closeDb());
