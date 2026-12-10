/**
 * First-time setup on a live database: creates the organisation, the owner's account (account admin)
 * and, optionally, the first brands. The password is read from the terminal, never from arguments.
 *
 *   npm run setup:owner -- --org "RD Morales" --email you@example.com --name "RD Morales" --brands "RD Masterclass,BEX Shop"
 */
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { closeDb, withSystem } from "@/lib/db";
import { createBrand } from "@/domain/brands";
import { createUser } from "@/server/auth";

const { values } = parseArgs({ options: { org: { type: "string" }, email: { type: "string" }, name: { type: "string" }, brands: { type: "string", default: "" } } });
if (!values.org || !values.email || !values.name) {
  console.error('Usage: npm run setup:owner -- --org "Org name" --email you@example.com --name "Your name" [--brands "Brand A,Brand B"]');
  process.exit(1);
}

async function readPassword(): Promise<string> {
  if (process.env.OWNER_PASSWORD) return process.env.OWNER_PASSWORD; // for non-interactive setups only
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  const mute = (rl as unknown as { _writeToOutput: (s: string) => void });
  const ask = async (q: string) => {
    process.stdout.write(q);
    mute._writeToOutput = () => {};
    const a = await rl.question("");
    mute._writeToOutput = (s: string) => process.stdout.write(s);
    process.stdout.write("\n");
    return a;
  };
  const a = await ask("Password (12+ characters): ");
  const b = await ask("Same password again: ");
  rl.close();
  if (a !== b) throw new Error("The passwords do not match");
  return a;
}

const email = values.email.trim().toLowerCase();
const [taken] = await withSystem((tx) => tx<{ id: string }[]>`select id from users where email = ${email}`);
if (taken) {
  console.error("A user with that email already exists. Nothing was changed.");
  await closeDb();
  process.exit(1);
}
const password = await readPassword();
const result = await withSystem(async (tx) => {
  const [existing] = await tx<{ id: string }[]>`select id from users where email = ${values.email!.trim().toLowerCase()}`;
  if (existing) throw new Error("A user with that email already exists");
  const [t] = await tx<{ id: string }[]>`insert into tenants (name) values (${values.org!}) returning id`;
  const userId = await createUser(tx, t.id, values.email!, values.name!, password, true);
  const brandIds = [];
  for (const name of values.brands!.split(",").map((b) => b.trim()).filter(Boolean)) brandIds.push(await createBrand(tx, t.id, name, userId));
  return { tenantId: t.id, userId, brands: brandIds.length };
});
console.log(`Created organisation, owner account and ${result.brands} brand(s). Sign in with ${values.email}.`);
await closeDb();
