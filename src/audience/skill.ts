import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";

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

export function loadMediaBuyerSkill(fresh = false): MediaBuyerSkill {
  if (cached && !fresh) return cached;
  const dir = skillDir();
  const main = readFileSync(path.join(dir, "SKILL.md"), "utf8");
  const version = /^version:\s*(.+)$/m.exec(main)?.[1]?.trim();
  if (!version) throw new Error("skills/media-buyer/SKILL.md has no version in its front matter");
  const refs = readdirSync(path.join(dir, "references")).filter((f) => f.endsWith(".md")).sort();
  const parts = [{ name: "SKILL.md", body: main }, ...refs.map((f) => ({ name: `references/${f}`, body: readFileSync(path.join(dir, "references", f), "utf8") }))];
  const hash = createHash("sha256");
  for (const p of parts) hash.update(`${p.name}\n${p.body}\n`);
  cached = {
    version,
    sha256: hash.digest("hex"),
    text: parts.map((p) => `--- ${p.name} ---\n${p.body.replace(/^---[\s\S]*?---\n/, "")}`).join("\n"),
    files: parts.map((p) => p.name),
  };
  return cached;
}
