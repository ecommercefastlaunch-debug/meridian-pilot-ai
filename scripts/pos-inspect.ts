/**
 * The offline Pancake inspector (sales attribution design §11), run by the owner on his own computer:
 *
 *   npx tsx scripts/pos-inspect.ts <file.json> [--shop <shop id>]
 *
 * `<file.json>` is a list of Pancake orders the owner saved himself (an array, or a list response `{ "data": [...] }`).
 * `--shop` names the shop the orders should belong to (default: the shop most rows name); rows of any other shop are counted
 * as "wrong shop". It prints the same diagnostic report the connect step writes, and nothing more: counts, order numbers,
 * stages, classes and ad ids. No name, phone, address, link, note or item text is printed, because the report is built from
 * the normaliser's output, which has already dropped them.
 *
 * It cannot reach a shop: it reads one local file, imports no database, holds no key, and refuses any network call (fetch is
 * replaced by a refusal before anything runs). Every ad id is reported as "unknown ad": there is no Ads Pilot mirror here.
 */
import { readFileSync } from "node:fs";
import { inspectFile } from "@/pos/diagnostic";
import { parseLossless } from "@/pos/pancake/normalize";

const USAGE = "Usage: npx tsx scripts/pos-inspect.ts <file.json> [--shop <shop id>]";
const SHOP = /^[0-9A-Za-z_-]{1,64}$/;

/** The shop id most rows of the file name (ties: the first seen). */
function commonShop(text: string): string | null {
  const body = parseLossless(text);
  const rows = Array.isArray(body) ? body : body && typeof body === "object" && Array.isArray((body as { data?: unknown }).data) ? (body as { data: unknown[] }).data : [];
  const n = new Map<string, number>();
  for (const r of rows) {
    const s = r && typeof r === "object" ? (r as Record<string, unknown>).shop_id : undefined;
    const id = typeof s === "string" ? s : typeof s === "number" && Number.isSafeInteger(s) ? String(s) : null;
    if (id && SHOP.test(id)) n.set(id, (n.get(id) ?? 0) + 1);
  }
  let best: string | null = null;
  for (const [id, c] of n) if (best === null || c > n.get(best)!) best = id;
  return best;
}

function main(): number {
  globalThis.fetch = (() => {
    throw new Error("pos-inspect reads one local file and never calls the network");
  }) as typeof fetch;
  const args = process.argv.slice(2);
  const at = args.indexOf("--shop");
  const shopArg = at >= 0 ? args[at + 1] : undefined;
  const file = args.find((a, i) => !a.startsWith("--") && (at < 0 || i !== at + 1));
  if (!file || (at >= 0 && (!shopArg || !SHOP.test(shopArg)))) {
    console.error(USAGE);
    return 2;
  }
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    console.error("Could not read that file.");
    return 1;
  }
  try {
    const shopId = shopArg ?? commonShop(text);
    if (!shopId) {
      console.error("No shop id found in the file. Name it with --shop <shop id>.");
      return 1;
    }
    console.log(JSON.stringify(inspectFile(text, { shopId }), null, 2));
    return 0;
  } catch (err) {
    // never the file's content: only what kind of failure it was
    console.error(`The file could not be inspected (${err instanceof Error ? err.name : typeof err}). It must be JSON: a list of Pancake orders.`);
    return 1;
  }
}

process.exitCode = main();
