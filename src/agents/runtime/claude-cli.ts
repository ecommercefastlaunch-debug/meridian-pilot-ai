import { spawn } from "node:child_process";
import { accessSync, constants, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { env } from "@/lib/env";

/**
 * Ask Ads Pilot on RD's subscription: the `claude` CLI on his Mac, run by the worker. The child gets no
 * shell, the prompt only on stdin (never in its arguments, so it never shows in `ps`), no tools, no MCP
 * servers, no settings files, no saved session, its own empty folder, and a minimal environment: never the database URL, Meta/Google/Notion/Vercel tokens, API keys or
 * session secrets. It is killed when it takes too long. What it prints is untrusted: this returns only the
 * `result` text of its JSON envelope, and the caller validates that with its own schema.
 * Nothing here logs the prompt, the answer or the environment.
 */

export interface CliRunOpts {
  /** The child's whole environment. */
  env: Record<string, string>;
  /** Aborted on timeout: the exec must kill the child. */
  signal: AbortSignal;
  cwd: string;
  cliPath: string;
}
export type CliExec = (args: string[], input: string, opts: CliRunOpts) => Promise<{ code: number; stdout: string }>;

export class ClaudeCliError extends Error {
  constructor(message: string, readonly kind: "missing" | "timeout" | "failed" | "unreadable") {
    super(message);
    this.name = "ClaudeCliError";
  }
}

export const NOT_INSTALLED = "Claude CLI is not installed on this Mac";

/**
 * The CLI's flags, checked against `claude --help` (2.1.325): print mode with a JSON envelope, no tools at all
 * (`--tools ""`), no saved session, only MCP servers from --mcp-config (none), no settings sources. Not `--bare`:
 * it skips the keychain login the subscription needs. The system text follows as `--system-prompt <text>`.
 */
export const CLAUDE_CLI_FLAGS = ["-p", "--output-format", "json", "--tools", "", "--no-session-persistence", "--strict-mcp-config", "--setting-sources", ""] as const;
/** Only these reach the child; everything else in the worker's environment stays behind. */
const CHILD_ENV = ["PATH", "HOME", "USER", "LANG", "TMPDIR"] as const;

export function childEnv(from: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of CHILD_ENV) {
    const v = from[k];
    if (typeof v === "string" && v) out[k] = v;
  }
  return out;
}

const MAX_STDOUT = 2 * 1024 * 1024;

/** Spawns the CLI without a shell. Kills it (SIGKILL) when the signal aborts. */
export const spawnExec: CliExec = (args, input, o) =>
  new Promise((resolve, reject) => {
    let settled = false;
    const done = (fn: () => void) => { if (!settled) { settled = true; fn(); } };
    const child = spawn(o.cliPath, args, { env: o.env as NodeJS.ProcessEnv, cwd: o.cwd, shell: false, stdio: ["pipe", "pipe", "ignore"] });
    let stdout = "";
    let size = 0;
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (d: string) => {
      size += d.length;
      if (size > MAX_STDOUT) { child.kill("SIGKILL"); done(() => reject(new ClaudeCliError("Claude's answer was too long", "unreadable"))); return; }
      stdout += d;
    });
    const onAbort = () => { child.kill("SIGKILL"); done(() => reject(new ClaudeCliError("aborted", "timeout"))); };
    if (o.signal.aborted) onAbort();
    o.signal.addEventListener("abort", onAbort, { once: true });
    child.on("error", () => {
      // a missing binary is found before spawning (findCli); here ENOENT can also mean a missing working folder
      o.signal.removeEventListener("abort", onAbort);
      done(() => reject(new ClaudeCliError("Claude CLI could not start", "failed")));
    });
    child.on("close", (code) => {
      o.signal.removeEventListener("abort", onAbort);
      done(() => resolve({ code: code ?? -1, stdout }));
    });
    child.stdin.on("error", () => { /* a child that exits early closes its stdin; the exit code tells */ });
    child.stdin.end(input);
  });

let execOverride: CliExec | null = null;
/** Tests swap the exec (like setAgentProvider for the API path). */
export function setClaudeCliExec(e: CliExec | null) {
  execOverride = e;
}

/** The executable, as an absolute path or looked up on the child's PATH; null when it is not there. */
export function findCli(cliPath: string, pathVar = process.env.PATH ?? ""): string | null {
  const ok = (f: string) => { try { accessSync(f, constants.X_OK); return true; } catch { return false; } };
  if (cliPath.includes("/")) return ok(cliPath) ? cliPath : null;
  for (const d of pathVar.split(":").filter(Boolean)) {
    const f = path.join(d, cliPath);
    if (ok(f)) return f;
  }
  return null;
}

export async function runClaudeCli(prompt: string, opts: { system: string; timeoutMs: number; model?: string; exec?: CliExec; cliPath?: string }): Promise<string> {
  const args: string[] = [...CLAUDE_CLI_FLAGS, "--system-prompt", opts.system];
  if (opts.model) args.push("--model", opts.model);
  const exec = opts.exec ?? execOverride ?? spawnExec;
  const childVars = childEnv();
  let cliPath = opts.cliPath ?? env().CLAUDE_CLI_PATH;
  if (exec === spawnExec) {
    const found = findCli(cliPath, childVars.PATH);
    if (!found) throw new ClaudeCliError(NOT_INSTALLED, "missing");
    cliPath = found;
  }
  const ac = new AbortController();
  const secs = Math.round(opts.timeoutMs / 1000);
  const timeoutError = new ClaudeCliError(`Claude on your Mac did not answer within ${secs >= 1 ? `${secs} seconds` : `${opts.timeoutMs} ms`} and was stopped`, "timeout");
  // a fresh, empty working folder per call (no project files, so no CLAUDE.md or project settings), removed after.
  // Made before the timer starts: if it can't be made, the call fails here and no timer is left to reject later (I7).
  const cwd = mkdtempSync(path.join(tmpdir(), "ads-pilot-chat-"));
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_res, rej) => {
    timer = setTimeout(() => { ac.abort(); rej(timeoutError); }, opts.timeoutMs);
  });
  timeout.catch(() => {}); // the race below reports it; never an unhandled rejection
  let r: { code: number; stdout: string };
  try {
    r = await Promise.race([exec(args, prompt, { env: childVars, signal: ac.signal, cwd, cliPath }), timeout]);
  } catch (e) {
    if (ac.signal.aborted) throw timeoutError;
    throw e;
  } finally {
    clearTimeout(timer);
    rmSync(cwd, { recursive: true, force: true });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(r.stdout);
  } catch {
    throw new ClaudeCliError(r.code === 0 ? "Claude's answer was not readable" : `Claude CLI stopped with exit code ${r.code}`, r.code === 0 ? "unreadable" : "failed");
  }
  const o = parsed as { is_error?: unknown; result?: unknown } | null;
  if (!o || typeof o !== "object" || o.is_error === true || typeof o.result !== "string") {
    throw new ClaudeCliError(r.code === 0 ? "Claude's answer was not readable" : `Claude CLI stopped with exit code ${r.code}`, r.code === 0 ? "unreadable" : "failed");
  }
  return o.result;
}
