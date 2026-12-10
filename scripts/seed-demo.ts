/**
 * Seed the demo tenant (three brands on the simulated Meta adapter). Refuses in production and
 * refuses to seed twice. Run `npm run db:reset` for a clean start.
 */
import { closeDb, sql } from "@/lib/db";
import { DEMO_USERS, seedDemo } from "@/demo/seed";

async function main() {
  const [existing] = await sql()`select 1 from users where email = ${DEMO_USERS.owner}`;
  if (existing) {
    console.log("Demo data already present. Use `npm run db:reset` to start over.");
    return;
  }
  const ids = await seedDemo();
  console.log("Seeded demo tenant", ids.tenantId);
  console.log("Brands:", ids.brands);
  console.log(`Sign in as ${Object.values(DEMO_USERS).join(", ")} (password: see docs/operator-guide.md).`);
}

main()
  .catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exitCode = 1;
  })
  .finally(() => closeDb());
