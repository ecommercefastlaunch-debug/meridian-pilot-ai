import type { Db } from "@/lib/db";
import { audit } from "@/domain/audit";
import { AuthError, type Role } from "@/server/auth";

/**
 * The per-brand switch for sales attribution (migration 0019). No row means off, and so does a database where 0019 is
 * not applied (or was rolled back): every reader outside src/pos and src/attribution asks `attributionInstalled` or
 * `attributionOn` first, so the code can be deployed before the migration and behave exactly as today.
 */
export interface AttributionSettings {
  enabled: boolean;
  purchaseAuthority: "crm" | "pos";
  tagHelper: boolean;
  maturityDays: number | null;
}

export const ATTRIBUTION_OFF: AttributionSettings = Object.freeze({ enabled: false, purchaseAuthority: "crm", tagHelper: false, maturityDays: null }) as AttributionSettings;

/** Whether migration 0019 is applied. Never throws: any failure reads as "not installed". */
export async function attributionInstalled(db: Db): Promise<boolean> {
  try {
    const [r] = await db<{ ok: boolean }[]>`select to_regclass('public.attribution_settings') is not null as ok`;
    return r?.ok === true;
  } catch {
    return false;
  }
}

/** The brand's settings; ATTRIBUTION_OFF when 0019 is not installed or the brand has no row. */
export async function attributionSettings(db: Db, brandId: string): Promise<AttributionSettings> {
  if (!(await attributionInstalled(db))) return { ...ATTRIBUTION_OFF };
  const [r] = await db<{ enabled: boolean; purchase_authority: "crm" | "pos"; tag_helper: boolean; maturity_days: number | null }[]>`
    select enabled, purchase_authority, tag_helper, maturity_days from attribution_settings where brand_id = ${brandId}`;
  if (!r) return { ...ATTRIBUTION_OFF };
  return { enabled: r.enabled, purchaseAuthority: r.purchase_authority, tagHelper: r.tag_helper, maturityDays: r.maturity_days };
}

export async function attributionOn(db: Db, brandId: string): Promise<boolean> {
  return (await attributionSettings(db, brandId)).enabled;
}

/**
 * The owner switches sales attribution on or off for one brand. Anyone else is refused (AuthError). Saving the state the
 * brand is already in changes nothing and writes no audit row. Turning it off keeps every stored order.
 */
export async function setAttributionEnabled(db: Db, brandId: string, on: boolean, actor: { id: string; role: Role }): Promise<void> {
  if (actor.role !== "owner") throw new AuthError("Only the owner can switch sales attribution on or off", 403);
  if (!(await attributionInstalled(db))) throw new Error("Sales attribution is not installed (migration 0019)");
  const [prev] = await db<{ enabled: boolean }[]>`select enabled from attribution_settings where brand_id = ${brandId} for update`;
  if ((prev?.enabled ?? false) === on) return;
  if (on) {
    await db`insert into attribution_settings (brand_id, enabled, enabled_at, enabled_by, updated_at) values (${brandId}, true, now(), ${actor.id}, now())
      on conflict (brand_id) do update set enabled = true, enabled_at = now(), enabled_by = ${actor.id}, updated_at = now()`;
  } else {
    await db`update attribution_settings set enabled = false, updated_at = now() where brand_id = ${brandId}`;
  }
  const [b] = await db<{ tenant_id: string }[]>`select tenant_id from brands where id = ${brandId}`;
  await audit(db, { brandId, tenantId: b?.tenant_id ?? null, actor: `user:${actor.id}`, action: on ? "attribution.enabled" : "attribution.disabled", target: brandId });
}
