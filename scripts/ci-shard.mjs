#!/usr/bin/env node
/**
 * Splits the Vitest files across CI jobs so each job takes about the same time.
 *
 *   node scripts/ci-shard.mjs <index> <count>   the files of job <index> (1-based), space-separated
 *   node scripts/ci-shard.mjs --check <count>   checks every file is in exactly one job; prints each job's estimate
 *   node scripts/ci-shard.mjs --from-log <file> rewrites tests/ci-timings.json from a Vitest log (a GitHub Actions log)
 *
 * Weights come from tests/ci-timings.json (seconds per file on GitHub Actions); a file not listed there gets the median,
 * so a new test file is always run. Files are placed longest first, each into the job with the least time so far.
 */
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const timingsPath = path.join(root, "tests", "ci-timings.json");

function testFiles() {
  return readdirSync(path.join(root, "tests"), { recursive: true })
    .map((f) => `tests/${String(f).split(path.sep).join("/")}`)
    .filter((f) => f.endsWith(".test.ts"))
    .sort();
}

function weights(files) {
  let known = {};
  try {
    known = JSON.parse(readFileSync(timingsPath, "utf8")).files ?? {};
  } catch {
    known = {};
  }
  const listed = files.map((f) => known[f]).filter((s) => typeof s === "number").sort((a, b) => a - b);
  const median = listed.length ? listed[Math.floor(listed.length / 2)] : 1;
  return new Map(files.map((f) => [f, typeof known[f] === "number" ? known[f] : median]));
}

function split(count) {
  const files = testFiles();
  const w = weights(files);
  const jobs = Array.from({ length: count }, () => ({ files: [], seconds: 0 }));
  // longest first; ties by name so every job computes the same split
  const order = [...files].sort((a, b) => w.get(b) - w.get(a) || (a < b ? -1 : 1));
  for (const f of order) {
    let best = 0;
    for (let i = 1; i < count; i++) if (jobs[i].seconds < jobs[best].seconds) best = i;
    jobs[best].files.push(f);
    jobs[best].seconds += w.get(f);
  }
  for (const j of jobs) j.files.sort();
  return { files, jobs };
}

function fail(msg) {
  console.error(msg);
  process.exit(1);
}

const [a, b] = process.argv.slice(2);

if (a === "--from-log") {
  if (!b) fail("usage: node scripts/ci-shard.mjs --from-log <file>");
  const text = readFileSync(b, "utf8").replace(/\u001b\[[0-9;]*m/g, "").replace(/\^\[\[[0-9;]*m/g, "");
  const found = {};
  for (const m of text.matchAll(/(tests\/\S+\.test\.ts) \(\d+ tests[^)]*\)\s*(\d+)\s*ms/g)) found[m[1]] = Math.max(1, Math.round(Number(m[2]) / 1000));
  if (!Object.keys(found).length) fail("no per-file times found in that log");
  const prev = JSON.parse(readFileSync(timingsPath, "utf8"));
  const files = Object.fromEntries(Object.entries({ ...prev.files, ...found }).filter(([f]) => testFiles().includes(f)).sort((x, y) => (x[0] < y[0] ? -1 : 1)));
  writeFileSync(timingsPath, JSON.stringify({ ...prev, files }, null, 2) + "\n");
  console.log(`updated ${Object.keys(found).length} files in tests/ci-timings.json`);
} else if (a === "--check") {
  const count = Number(b);
  if (!Number.isInteger(count) || count < 1) fail("usage: node scripts/ci-shard.mjs --check <count>");
  const { files, jobs } = split(count);
  const seen = new Map();
  for (const j of jobs) for (const f of j.files) seen.set(f, (seen.get(f) ?? 0) + 1);
  const missing = files.filter((f) => !seen.has(f));
  const twice = [...seen].filter(([, n]) => n !== 1).map(([f]) => f);
  for (const [i, j] of jobs.entries()) console.log(`job ${i + 1}/${count}: ${j.files.length} files, about ${j.seconds} s`);
  if (missing.length || twice.length) fail(`not split cleanly. missing: ${missing.join(", ") || "none"}; more than once: ${twice.join(", ") || "none"}`);
  if (jobs.some((j) => j.files.length === 0)) fail("a job has no files: use fewer jobs");
  console.log(`all ${files.length} test files are in exactly one job`);
} else {
  const index = Number(a);
  const count = Number(b);
  if (!Number.isInteger(index) || !Number.isInteger(count) || index < 1 || index > count) fail("usage: node scripts/ci-shard.mjs <index> <count>");
  console.log(split(count).jobs[index - 1].files.join(" "));
}
