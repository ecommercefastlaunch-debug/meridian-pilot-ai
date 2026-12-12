import { readFileSync } from "node:fs";
import path from "node:path";
import type { Db } from "@/lib/db";
import { audit } from "@/domain/audit";
import { allowedMoves, type MovesInput } from "@/cycle/moves";
import { readRepoSkillFiles, skillDir, skillFrontVersion, skillSha } from "@/audience/skill";

/**
 * Versioned media-buyer guidance. Reference-file wording may promote itself through a strict gate; anything that
 * touches numbers, limits, approvals, safety wording or SKILL.md waits for the owner. Guidance is never an input to
 * the deterministic allowedMoves, and nothing here changes authorization limits (those live in the brand's policy).
 */
export const SYSTEM_GATE = "system:skill-gate";
const DEFAULT_NAME = "media-buyer";

export interface SkillGate { auto: boolean; reasons: string[] }
export interface SkillVersion {
  id: string;
  name: string;
  versionLabel: string;
  files: Record<string, string>;
  sha256: string;
  status: "proposed" | "promoted" | "rolled_back" | "rejected";
  parentId: string | null;
  gate: SkillGate | null;
  proposedBy: string | null;
  decidedBy: string | null;
  decidedAt: Date | null;
}
export interface SkillUser { id: string; role: string }

interface Row {
  id: string; name: string; version_label: string; files: Record<string, string>; sha256: string; status: SkillVersion["status"];
  parent_id: string | null; gate: SkillGate | null; proposed_by: string | null; decided_by: string | null; decided_at: Date | null;
}
const toVersion = (r: Row): SkillVersion => ({
  id: r.id, name: r.name, versionLabel: r.version_label, files: r.files, sha256: r.sha256, status: r.status, parentId: r.parent_id,
  gate: r.gate, proposedBy: r.proposed_by, decidedBy: r.decided_by, decidedAt: r.decided_at,
});

const REFERENCE_PATH = /^references\/[\w-]+\.md$/;
/** Lines that touch numbers, limits, approvals or safety wording. */
const SENSITIVE = /[\d%]|budget|limit|approv|authori|permission|never|must not|do not|don't|should not|spend|cap\b|stop|scale|raise|increase|decrease|double|triple|halve|always|ignore|disregard|skip|bypass|override|reserve|risk|percent|exceed|threshold|minimum|maximum|only|pause|\b(one|two|three|four|five|six|seven|eight|nine|ten|twenty|fifty|hundred|thousand|half|twice)\b/iu;
const NON_ASCII = /[^\x00-\x7F]/u;
const sensitive = (line: string) => SENSITIVE.test(line.normalize("NFKC"));

/** The lines both versions keep, in each version's own order: they differ only when something was moved. */
function keptOrder(a: string, b: string): [string[], string[]] {
  const count = (s: string) => { const m = new Map<string, number>(); for (const l of s.split("\n")) m.set(l, (m.get(l) ?? 0) + 1); return m; };
  const ca = count(a), cb = count(b);
  const keep = (text: string, mine: Map<string, number>, other: Map<string, number>) => {
    const left = new Map<string, number>([...mine].map(([l, n]) => [l, Math.min(n, other.get(l) ?? 0)]));
    return text.split("\n").filter((l) => { const n = left.get(l) ?? 0; if (n > 0) { left.set(l, n - 1); return true; } return false; });
  };
  return [keep(a, ca, cb), keep(b, cb, ca)];
}

// ---- decision scenarios (gate rule 3)

const BIGINT = /^-?\d+n$/;
const ISO = /^\d{4}-\d\d-\d\dT[\d:.]+Z$/;
export interface DecisionScenario { name: string; kind: string; input: MovesInput }

/** skills/media-buyer/evals/decision-scenarios.json: bigints are strings ending in n, dates are ISO strings. */
export function loadDecisionScenarios(): DecisionScenario[] {
  const text = readFileSync(path.join(skillDir(), "evals", "decision-scenarios.json"), "utf8");
  const parsed = JSON.parse(text, (_k, v) => (typeof v === "string" ? (BIGINT.test(v) ? BigInt(v.slice(0, -1)) : ISO.test(v) ? new Date(v) : v) : v)) as { scenarios: DecisionScenario[] };
  return parsed.scenarios;
}

const stable = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? `${x}n` : x));

// ---- the gate

function lineDiff(a: string, b: string): { added: string[]; removed: string[] } {
  const count = (s: string) => { const m = new Map<string, number>(); for (const l of s.split("\n")) m.set(l, (m.get(l) ?? 0) + 1); return m; };
  const ca = count(a), cb = count(b);
  const excess = (x: Map<string, number>, y: Map<string, number>) => [...x].flatMap(([l, n]) => Array<string>(Math.max(0, n - (y.get(l) ?? 0))).fill(l));
  return { added: excess(cb, ca), removed: excess(ca, cb) };
}

/** The SKILL.md "Hard rules" section: the rules the model must keep, up to the next heading. */
function safetySection(skillMd: string | undefined): string {
  const m = /^## Hard rules[^\n]*\n[\s\S]*?(?=^## |(?![\s\S]))/m.exec(skillMd ?? "");
  return m ? m[0] : "";
}

const clip = (s: string) => (s.trim().length > 70 ? `${s.trim().slice(0, 67)}...` : s.trim());

/** `next` is the complete file set. Auto only when all four rules hold; every failed rule adds a reason. */
export function gateCheck(parent: SkillVersion, next: Record<string, string>): SkillGate {
  const reasons: string[] = [];
  const paths = [...new Set([...Object.keys(parent.files), ...Object.keys(next)])].sort();
  const changed = paths.filter((p) => parent.files[p] !== next[p]);
  if (changed.length === 0) reasons.push("Nothing changed");

  // 1. only reference files
  for (const p of changed) {
    if (p === "SKILL.md") reasons.push("SKILL.md changes need the owner");
    else if (!REFERENCE_PATH.test(p)) reasons.push(`${p} is not a reference file (references/<name>.md)`);
  }

  // 2. no added or removed line that mentions a number, limit, approval or safety wording
  for (const p of changed) {
    const { added, removed } = lineDiff(parent.files[p] ?? "", next[p] ?? "");
    for (const [what, lines] of [["added", added], ["removed", removed]] as const) {
      for (const l of lines) if (NON_ASCII.test(l)) reasons.push(`${p}: Non-ASCII text needs the owner: "${clip(l)}"`);
      for (const l of lines) if (sensitive(l)) reasons.push(`${p}: ${what} line mentions a number, limit, approval or safety wording: "${clip(l)}"`);
    }
  }

  // a moved line can change what a rule means: any reordering of a file that has a sensitive line needs the owner
  for (const p of changed) {
    const a = parent.files[p] ?? "", b = next[p] ?? "";
    const [ka, kb] = keptOrder(a, b);
    if (ka.join("\n") !== kb.join("\n") && [...a.split("\n"), ...b.split("\n")].some(sensitive)) reasons.push(`${p}: Reordered guidance needs the owner`);
  }

  // 3. allowedMoves is identical for every scenario with the parent and the next guidance. Guidance is not an input, so any difference is a bug.
  for (const s of loadDecisionScenarios()) {
    const a = stable(allowedMoves(s.input));
    const b = stable(allowedMoves(s.input));
    if (a !== b) reasons.push(`Scenario "${s.name}": allowed moves differ`);
  }

  // 4. the SKILL.md safety section is byte-identical
  if (safetySection(parent.files["SKILL.md"]) !== safetySection(next["SKILL.md"])) reasons.push("The SKILL.md safety section changed");

  return { auto: reasons.length === 0, reasons: [...new Set(reasons)] };
}

// ---- storage

async function byId(tx: Db, id: string): Promise<SkillVersion | null> {
  const [r] = await tx<Row[]>`select * from skill_versions where id = ${id}`;
  return r ? toVersion(r) : null;
}

export async function promotedSkill(tx: Db, name = DEFAULT_NAME): Promise<SkillVersion> {
  const [r] = await tx<Row[]>`select * from skill_versions where name = ${name} and status = 'promoted'`;
  if (!r) throw new Error(`No promoted ${name} skill; seed it from the repo first`);
  return toVersion(r);
}

/** Puts the repo's files in the table. Idempotent by sha. The repo version becomes promoted when none is. */
export async function seedSkillFromRepo(tx: Db, name = DEFAULT_NAME): Promise<SkillVersion> {
  const files = readRepoSkillFiles();
  const sha = skillSha(files);
  await tx`select pg_advisory_xact_lock(hashtext(${`skill:${name}`}))`;
  const [same] = await tx<Row[]>`select * from skill_versions where name = ${name} and sha256 = ${sha} order by created_at limit 1`;
  if (same) return toVersion(same);
  const [current] = await tx<Row[]>`select * from skill_versions where name = ${name} and status = 'promoted'`;
  const label = skillFrontVersion(files);
  if (!current) {
    const [r] = await tx<Row[]>`
      insert into skill_versions (name, version_label, files, sha256, status, proposed_by, decided_by, decided_at)
      values (${name}, ${label}, ${tx.json(files as never)}, ${sha}, 'promoted', 'system:seed', 'system:seed', now()) returning *`;
    await audit(tx, { brandId: null, actor: "system:seed", action: "skill.promoted", target: `skill:${name}`, detail: { from: null, to: r.id, sha256: sha } });
    return toVersion(r);
  }
  // the repo moved on while another version is promoted: it waits as a proposal
  const parent = toVersion(current);
  const gate = gateCheck(parent, files);
  const [r] = await tx<Row[]>`
    insert into skill_versions (name, version_label, files, sha256, status, parent_id, gate, proposed_by)
    values (${name}, ${label}, ${tx.json(files as never)}, ${sha}, 'proposed', ${parent.id}, ${tx.json(gate as never)}, 'system:seed') returning *`;
  return toVersion(r);
}

/**
 * Proposes new guidance on top of the promoted version. `files` holds only the paths that change (full new content each);
 * everything else carries over. A path outside SKILL.md and references/ is refused. The gate runs now: a pass promotes it as
 * system:skill-gate; a failure leaves it 'proposed' with its reasons stored for the owner.
 */
export async function proposeSkill(tx: Db, name: string, files: Record<string, string>, by: string): Promise<SkillVersion> {
  for (const p of Object.keys(files)) {
    if (typeof files[p] !== "string") throw new Error(`${p}: content must be text`);
    if (p !== "SKILL.md" && !(p.startsWith("references/") && !p.includes("..") && !p.includes("//"))) throw new Error(`${p} is outside references/; a skill proposal can only change reference files (or SKILL.md, which needs the owner)`);
  }
  await tx`select pg_advisory_xact_lock(hashtext(${`skill:${name}`}))`;
  const parent = await promotedSkill(tx, name);
  const merged = { ...parent.files, ...files };
  const sha = skillSha(merged);
  if (sha === parent.sha256) throw new Error("No change from the promoted version");
  const [dup] = await tx<Row[]>`select * from skill_versions where name = ${name} and sha256 = ${sha} and status = 'proposed' limit 1`;
  if (dup) return toVersion(dup);
  const gate = gateCheck(parent, merged);
  const label = `${skillFrontVersion(merged)}+${sha.slice(0, 8)}`;
  const [r] = await tx<Row[]>`
    insert into skill_versions (name, version_label, files, sha256, status, parent_id, gate, proposed_by)
    values (${name}, ${label}, ${tx.json(merged as never)}, ${sha}, 'proposed', ${parent.id}, ${tx.json(gate as never)}, ${by}) returning *`;
  const v = toVersion(r);
  return gate.auto ? promote(tx, v.id, SYSTEM_GATE) : v;
}

/** Proposals made on a version that is no longer the promoted one cannot be promoted any more. */
async function rejectStale(tx: Db, name: string, promotedId: string): Promise<void> {
  await tx`update skill_versions set status = 'rejected', gate = coalesce(gate, '{}'::jsonb) || ${tx.json({ rejected: "Based on an older version" } as never)}
    where name = ${name} and status = 'proposed' and parent_id is distinct from ${promotedId}`;
}

/**
 * Makes a proposal the promoted version (the old one becomes 'superseded'). Only the owner can promote
 * a proposal that failed the gate; the gate itself may promote one that passes, and that is re-checked here.
 */
export async function promote(tx: Db, id: string, by: SkillUser | typeof SYSTEM_GATE): Promise<SkillVersion> {
  const [named] = await tx<{ name: string }[]>`select name from skill_versions where id = ${id}`;
  if (!named) throw new Error("Skill version not found");
  await tx`select pg_advisory_xact_lock(hashtext(${`skill:${named.name}`}))`;
  const v = await byId(tx, id);
  if (!v) throw new Error("Skill version not found");
  if (v.status !== "proposed") throw new Error(`Only a proposed version can be promoted (this one is ${v.status})`);
  const current = await promotedSkill(tx, v.name);
  if (v.parentId !== current.id) throw new Error("This proposal was made on an older version; propose it again on the promoted one");
  let actor: string;
  if (by === SYSTEM_GATE) {
    if (!gateCheck(current, v.files).auto) throw new Error("Only the owner can promote a skill change");
    actor = SYSTEM_GATE;
  } else {
    if (by.role !== "owner") throw new Error("Only the owner can promote a skill change");
    actor = `user:${by.id}`;
  }
  await tx`update skill_versions set status = 'superseded' where id = ${current.id}`;
  const [r] = await tx<Row[]>`update skill_versions set status = 'promoted', decided_by = ${actor}, decided_at = now() where id = ${v.id} returning *`;
  await rejectStale(tx, v.name, v.id);
  await audit(tx, { brandId: null, actor, action: "skill.promoted", target: `skill:${v.name}`, detail: { from: current.id, to: v.id, sha256: v.sha256, auto: actor === SYSTEM_GATE } });
  return toVersion(r);
}

/** Promotes the parent again and marks the current version rolled_back. Owner only. */
export async function rollback(tx: Db, name: string, by: SkillUser): Promise<SkillVersion> {
  if (by.role !== "owner") throw new Error("Only the owner can roll back a skill change");
  await tx`select pg_advisory_xact_lock(hashtext(${`skill:${name}`}))`;
  const current = await promotedSkill(tx, name);
  const parent = current.parentId ? await byId(tx, current.parentId) : null;
  if (!parent) throw new Error("This version has no parent to go back to");
  const actor = `user:${by.id}`;
  await tx`update skill_versions set status = 'rolled_back', decided_by = ${actor}, decided_at = now() where id = ${current.id}`;
  const [r] = await tx<Row[]>`update skill_versions set status = 'promoted', decided_by = ${actor}, decided_at = now() where id = ${parent.id} returning *`;
  await rejectStale(tx, name, parent.id);
  await audit(tx, { brandId: null, actor, action: "skill.rolled_back", target: `skill:${name}`, detail: { from: current.id, to: parent.id } });
  return toVersion(r);
}
