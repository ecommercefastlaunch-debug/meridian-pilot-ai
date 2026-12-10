/**
 * Minimal forward-only migrator. Applies migrations/*.sql in order, each in its own transaction,
 * and records them in schema_migrations. `--reset` drops the public schema first (local/dev only).
 */
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import postgres from "postgres";

const url = process.env.DATABASE_URL ?? "postgres://localhost:5432/meta_ads_autopilot";
const reset = process.argv.includes("--reset");

async function main() {
  const sql = postgres(url, { max: 1, onnotice: () => {} });
  try {
    if (reset) {
      if (process.env.APP_ENV === "production") throw new Error("Refusing to reset a production database");
      await sql.unsafe("drop schema if exists public cascade; create schema public;");
      console.log("schema reset");
    }
    await sql`create table if not exists schema_migrations (name text primary key, applied_at timestamptz not null default now())`;
    const dir = path.resolve(import.meta.dirname, "..", "migrations");
    const files = (await readdir(dir)).filter((f) => f.endsWith(".sql")).sort();
    const applied = new Set((await sql<{ name: string }[]>`select name from schema_migrations`).map((r) => r.name));
    for (const f of files) {
      if (applied.has(f)) continue;
      const body = await readFile(path.join(dir, f), "utf8");
      await sql.begin(async (tx) => {
        await tx.unsafe(body);
        await tx`insert into schema_migrations (name) values (${f})`;
      });
      console.log(`applied ${f}`);
    }
    console.log("migrations up to date");
  } finally {
    await sql.end();
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
