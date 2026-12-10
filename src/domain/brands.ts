import type { Db } from "@/lib/db";
import { audit } from "./audit";

export class BrandError extends Error {}

const slugify = (name: string) => name.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "brand";

/** A new brand starts empty: no ad account, no limits, Observe mode. Its creator becomes owner. */
export async function createBrand(db: Db, tenantId: string, name: string, ownerUserId: string): Promise<string> {
  const clean = name.trim().replace(/\s+/g, " ");
  if (clean.length < 2 || clean.length > 80) throw new BrandError("Brand names need 2 to 80 characters");
  const base = slugify(clean);
  const taken = await db<{ slug: string }[]>`select slug from brands where tenant_id = ${tenantId} and (slug = ${base} or slug like ${`${base}-%`})`;
  let slug = base;
  for (let i = 2; taken.some((t) => t.slug === slug); i++) slug = `${base}-${i}`;
  const [b] = await db<{ id: string }[]>`insert into brands (tenant_id, name, slug) values (${tenantId}, ${clean}, ${slug}) returning id`;
  await db`insert into brand_memberships (brand_id, user_id, role) values (${b.id}, ${ownerUserId}, 'owner')`;
  await audit(db, { tenantId, brandId: b.id, actor: `user:${ownerUserId}`, action: "brand.created", target: b.id, detail: { name: clean } });
  return b.id;
}
