import { execFileSync } from "node:child_process";
import path from "node:path";

/** Fresh schema in the dedicated test database before the suite. Never touches the dev database. */
export default function setup() {
  const url = process.env.TEST_DATABASE_URL ?? "postgres://localhost:5432/meta_ads_autopilot_test";
  if (!/_test(\?|$)/.test(url)) throw new Error("TEST_DATABASE_URL must point at a database whose name ends in _test");
  execFileSync("npx", ["tsx", path.resolve(import.meta.dirname, "..", "scripts", "migrate.ts"), "--reset"], {
    env: { ...process.env, DATABASE_URL: url, APP_ENV: "demo" },
    stdio: "inherit",
  });
}
