import { execSync } from "node:child_process";
import postgres from "postgres";

export default async function globalSetup() {
  const url = new URL(process.env.DATABASE_URL!);
  const name = url.pathname.slice(1);
  if (!name.endsWith("_e2e")) throw new Error("E2E database name must end in _e2e");
  const admin = postgres({ host: url.hostname, port: Number(url.port || 5432), database: "postgres", username: url.username || undefined, password: decodeURIComponent(url.password) || undefined, max: 1, onnotice: () => {} });
  const [exists] = await admin`select 1 from pg_database where datname = ${name}`;
  if (!exists) await admin.unsafe(`create database "${name}"`);
  await admin.end();
  execSync("npx tsx scripts/migrate.ts --reset", { stdio: "inherit", env: process.env });
  execSync("npx tsx scripts/demo-workflow.ts", { stdio: "ignore", env: process.env });
  execSync("npx tsx scripts/demo-library.ts", { stdio: "ignore", env: process.env }); // library, posts and audiences for reuse and audience tests
}
