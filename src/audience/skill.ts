import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import type { Db } from "@/lib/db";

/**
 * The media-buyer skill, loaded from the same files Claude Code uses (skills/media-buyer, exposed as
 * .claude/skills/media-buyer). The version comes from the SKILL.md front matter and the SHA-256 covers
 * every file, so a plan always shows exactly which instructions produced it. Nothing here can change
 * authorisation limits: those live in the brand policy.
 */
export interface MediaBuyerSkill {
  version: string;
  sha256: string;
  /** SKILL.md body plus each reference, in a fixed order */
  text: string;
  files: string[];
}

let cached: MediaBuyerSkill | null = null;

export function skillDir(): string {
  return path.join(process.cwd(), "skills", "media-buyer");
}

/** SKILL.md plus every references/*.md, keyed by path relative to the skill folder. */
export function readRepoSkillFiles(): Record<string, string> {
  const dir = skillDir();
  const files: Record<string, string> = { "SKILL.md": readFileSync(path.join(dir, "SKILL.md"), "utf8") };
  for (const f of readdirSync(path.join(dir, "references")).filter((n) => n.endsWith(".md")).sort()) files[`references/${f}`] = readFileSync(path.join(dir, "references", f), "utf8");
  return files;
}

/** SHA-256 over every file in path order; the same number whether the files come from the repo or the database. */
export function skillSha(files: Record<string, string>): string {
  const hash = createHash("sha256");
  for (const name of Object.keys(files).sort()) hash.update(`${name}\n${files[name]}\n`);
  return hash.digest("hex");
}

export function skillFrontVersion(files: Record<string, string>): string {
  const version = /^version:\s*(.+)$/m.exec(files["SKILL.md"] ?? "")?.[1]?.trim();
  if (!version) throw new Error("skills/media-buyer/SKILL.md has no version in its front matter");
  return version;
}

/** The skill the planner reads, built from a set of files. `version` overrides the front matter (a promoted version has its own label). */
export function buildSkill(files: Record<string, string>, version?: string): MediaBuyerSkill {
  const names = Object.keys(files).sort();
  const parts = names.map((name) => ({ name, body: files[name] }));
  return {
    version: version ?? skillFrontVersion(files),
    sha256: skillSha(files),
    text: parts.map((p) => `--- ${p.name} ---\n${p.body.replace(/^---[\s\S]*?---\n/, "")}`).join("\n"),
    files: names,
  };
}

/** The repo's files. Used when the database has no promoted version, and by code with no transaction. */
export function loadMediaBuyerSkill(fresh = false): MediaBuyerSkill {
  if (cached && !fresh) return cached;
  cached = buildSkill(readRepoSkillFiles());
  return cached;
}

/** The promoted version from skill_versions when there is one, otherwise the repo files. Same shape either way. */
export async function loadPromotedMediaBuyerSkill(tx: Db, name = "media-buyer"): Promise<MediaBuyerSkill> {
  const [row] = await tx<{ version_label: string; files: Record<string, string> }[]>`
    select version_label, files from skill_versions where name = ${name} and status = 'promoted' limit 1`;
  return row ? buildSkill(row.files, row.version_label) : loadMediaBuyerSkill();
}
