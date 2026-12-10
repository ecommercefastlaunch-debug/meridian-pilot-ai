/**
 * Set a new password for an existing user and sign them out everywhere. The password is read from
 * the terminal with echo turned off, never from arguments, files or a pipe.
 *
 *   npm run setup:password -- --email you@example.com
 */
import { parseArgs } from "node:util";
import { closeDb, withSystem } from "@/lib/db";
import { hashPassword } from "@/lib/crypto";

const { values } = parseArgs({ options: { email: { type: "string" } } });
if (!values.email) {
  console.error("Usage: npm run setup:password -- --email you@example.com");
  process.exit(1);
}
if (!process.stdin.isTTY) {
  console.error("Run this in a terminal window (for example the macOS Terminal app) so the password stays hidden.");
  process.exit(1);
}
const email = values.email.trim().toLowerCase();

/** Reads lines from the keyboard in raw mode: nothing typed is echoed. Keeps keystrokes typed ahead. */
let pending = "";
function readHidden(prompt: string): Promise<string> {
  process.stdout.write(prompt);
  return new Promise((resolve, reject) => {
    const stdin = process.stdin;
    const finish = (fn: () => void) => {
      stdin.off("data", onData);
      stdin.setRawMode(false);
      stdin.pause();
      process.stdout.write("\n");
      fn();
    };
    const take = (): boolean => {
      let line = "";
      for (let i = 0; i < pending.length; i++) {
        const ch = pending[i];
        if (ch === "\u0003") { pending = ""; finish(() => reject(new Error("Cancelled. Nothing was changed."))); return true; }
        if (ch === "\r" || ch === "\n") {
          pending = pending.slice(pending[i + 1] === "\n" && ch === "\r" ? i + 2 : i + 1);
          finish(() => resolve(line));
          return true;
        }
        if (ch === "\u007f" || ch === "\b") line = line.slice(0, -1);
        else line += ch;
      }
      return false;
    };
    const onData = (chunk: string) => {
      pending += chunk;
      take();
    };
    stdin.setRawMode(true);
    stdin.setEncoding("utf8");
    if (take()) return;
    stdin.on("data", onData);
    stdin.resume();
  });
}

async function main() {
  console.log("Checking the account…");
  const [user] = await withSystem((tx) => tx<{ id: string }[]>`select id from users where email = ${email}`);
  if (!user) throw new Error(`No user with the email ${email}. Nothing was changed.`);

  const a = await readHidden("New password (12+ characters, nothing shows while you type): ");
  const b = await readHidden("Same password again: ");
  if (a !== b) throw new Error("The passwords do not match. Nothing was changed.");
  if (a.length < 12) throw new Error("Passwords need at least 12 characters. Nothing was changed.");

  const hash = await hashPassword(a);
  const signedOut = await withSystem(async (tx) => {
    await tx`update users set password_hash = ${hash} where id = ${user.id}`;
    const rows = await tx`update sessions set revoked_at = now() where user_id = ${user.id} and revoked_at is null returning id`;
    return rows.length;
  });
  console.log(`Password changed for ${email}. Signed out ${signedOut} open session(s).`);
}

main()
  .catch((e) => {
    console.error(e instanceof Error ? e.message : String(e));
    process.exitCode = 1;
  })
  .finally(() => closeDb());
