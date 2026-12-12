import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { env } from "@/lib/env";

/**
 * Ask Ads Pilot on RD's subscription: the `claude` CLI on his Mac, run by the worker. The child gets no
 * shell, the prompt only on stdin (never in its arguments, so it never shows in `ps`), no tools, one turn,
 * and a minimal environment: never the database URL, Meta/Google/Notion/Vercel tokens, API keys or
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
    child.on("error", (e: NodeJS.ErrnoException) => {
      o.signal.removeEventListener("abort", onAbort);
      done(() => reject(e.code === "ENOENT" || e.code === "EACCES" ? new ClaudeCliError(NOT_INSTALLED, "missing") : new ClaudeCliError("Claude CLI could not start", "failed")));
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

/** A working folder with no project files, so the CLI loads no CLAUDE.md or project settings. */
let workDir: string | null = null;
function cwd(): string {
  if (!workDir) workDir = mkdtempSync(path.join(tmpdir(), "ads-pilot-chat-"));
  return workDir;
}

export async function runClaudeCli(prompt: string, opts: { system: string; timeoutMs: number; model?: string; exec?: CliExec; cliPath?: string }): Promise<string> {
  const args = ["-p", "--output-format", "json", "--max-turns", "1", "--system-prompt", opts.system];
  if (opts.model) args.push("--model", opts.model);
  // variadic flag last, so nothing after it is read as a tool name
  args.push("--disallowedTools", "*");
  const exec = opts.exec ?? execOverride ?? spawnExec;
  const ac = new AbortController();
  const secs = Math.round(opts.timeoutMs / 1000);
  const timeoutError = new ClaudeCliError(`Claude on your Mac did not answer within ${secs >= 1 ? `${secs} seconds` : `${opts.timeoutMs} ms`} and was stopped`, "timeout");
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_res, rej) => {
    timer = setTimeout(() => { ac.abort(); rej(timeoutError); }, opts.timeoutMs);
  });
  let r: { code: number; stdout: string };
  try {
    r = await Promise.race([exec(args, prompt, { env: childEnv(), signal: ac.signal, cwd: cwd(), cliPath: opts.cliPath ?? env().CLAUDE_CLI_PATH }), timeout]);
  } catch (e) {
    if (ac.signal.aborted) throw timeoutError;
    throw e;
  } finally {
    clearTimeout(timer);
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
