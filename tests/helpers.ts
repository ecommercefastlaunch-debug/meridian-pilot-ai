import { afterAll } from "vitest";
import { closeDb, sql, withSystem } from "@/lib/db";
import { resetEnvCache } from "@/lib/env";
import { seedDemo, type DemoIds } from "@/demo/seed";
import { DemoAdapter } from "@/meta/demo-adapter";
import { setAgentProvider } from "@/agents/llm";
import { drain } from "@/worker/run";
import { tick } from "@/jobs/scheduler";

resetEnvCache();

export async function resetDb() {
  const tables = await sql()<{ tablename: string }[]>`select tablename from pg_tables where schemaname = 'public' and tablename <> 'schema_migrations'`;
  await sql().unsafe(`truncate ${tables.map((t) => `"${t.tablename}"`).join(", ")} restart identity cascade`);
  setAgentProvider(null);
}

let cached: DemoIds | null = null;
/** Fresh database with the demo tenant. */
export async function freshDemo(opts: { withVideos?: boolean } = {}): Promise<DemoIds> {
  await resetDb();
  cached = await seedDemo(opts);
  return cached;
}

export const db = () => sql();
export const sys = withSystem;
export { DemoAdapter, drain, tick };

afterAll(async () => {
  await closeDb();
});
