/**
 * Queue YouTube research for one brand (owner action). Needs YOUTUBE_API_KEY.
 *
 *   npm run research -- --brand <id> --bootstrap   50 videos, once per brand
 *   npm run research -- --brand <id> --daily       up to 10 for today's Manila date
 *   npm run research -- --propose-skill            propose media-buyer reference changes from the latest lessons
 *
 * Only queues videos; the Mac worker reads them one at a time. Prints counts, never the key.
 */
import { closeDb, withSystem } from "@/lib/db";
import { manilaDate } from "@/cycle/clock";
import { proposeFromLessons } from "@/skills/propose";
import { queueResearchSplit, researchReport } from "@/research/daily";

async function main() {
  const a = process.argv.slice(2);
  if (a.includes("--propose-skill")) {
    // owner-run; never writes repo files and never edits SKILL.md. A wording change may pass the gate; anything else waits for the owner.
    const r = await proposeFromLessons(); // holds no transaction while Claude works
    console.log(`Skill proposal: ${r.note}${r.proposal ? ` (version ${r.proposal.versionLabel}, ${r.proposal.status})` : ""}`);
    await closeDb();
    return;
  }
  const i = a.indexOf("--brand");
  const brand = i >= 0 ? a[i + 1] : undefined;
  const mode = a.includes("--bootstrap") ? "bootstrap" : a.includes("--daily") ? "daily" : null;
  if (!brand || !mode) { console.error("Usage: npm run research -- --brand <id> --bootstrap|--daily"); process.exit(2); }
  const now = new Date();
  const r = await queueResearchSplit(brand, mode, now);
  const rep = await withSystem((tx) => researchReport(tx, brand, manilaDate(now)));
  console.log(`Research ${mode}: target ${r.target}, queued ${r.queued}, skipped ${r.skipped}${r.note ? ` (${r.note})` : ""}`);
  console.log(`Today: target ${rep.target} (${rep.targetLabel}), completed ${rep.completed}, skipped ${rep.skipped.length}, tactics ${rep.tactics}${rep.note ? ` (${rep.note})` : ""}`);
  await closeDb();
}
main().catch(async (err) => {
  console.error(err instanceof Error ? err.message : "Research failed");
  await closeDb();
  process.exit(1);
});
