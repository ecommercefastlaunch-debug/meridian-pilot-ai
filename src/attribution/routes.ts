import type { Db } from "@/lib/db";
import { UserError } from "@/lib/errors";
import type { RouteKey } from "@/pos/route";
import { AD_ID_FIELDS } from "@/attribution/evidence";

/**
 * Per-connection route settings (design §8.3), versioned in `pos_routes`: one open row per (connection, route); a change
 * closes it (`superseded_at`) and opens the next `config_version`. No row: the route is `disabled` with the default fields,
 * version 0. Changing a setting writes only here; whoever changes it (an owner action, the diagnostic) queues the re-match.
 */
export type RouteState = "disabled" | "provisional" | "verified";

/** Which fields may carry an ad id on each route, until a connection's settings say otherwise. */
export const DEFAULT_AD_FIELDS: Record<RouteKey, string[]> = {
  form: ["ad_id", "p_utm_content"],
  chat: ["ad_id"],
  manual: [],
  marketplace: [],
  unknown: [],
};

const STATES: ReadonlySet<string> = new Set(["disabled", "provisional", "verified"]);

export async function routeConfig(tx: Db, connectionId: string, route: RouteKey): Promise<{ state: RouteState; adFields: string[]; configVersion: number }> {
  const [r] = await tx<{ state: RouteState; ad_fields: string[]; config_version: number }[]>`
    select state, ad_fields, config_version from pos_routes where connection_id = ${connectionId} and route_key = ${route} and superseded_at is null`;
  if (!r) return { state: "disabled", adFields: [...DEFAULT_AD_FIELDS[route]], configVersion: 0 };
  return { state: r.state, adFields: AD_ID_FIELDS.filter((f) => r.ad_fields.includes(f)), configVersion: r.config_version };
}

/**
 * Sets a route's state and ad fields for one connection of `brandId`; returns the config version in force afterwards.
 * Saving what is already in force adds nothing (same version). `actor` is `user:<id>` or `system:<component>`; it is kept
 * as `verified_by` on a verified row. A connection of another brand, an unknown route or state, or a field that cannot carry
 * an ad id is refused with a UserError in plain words (the owner's Connections panel shows it).
 */
export async function setRouteState(
  tx: Db,
  connectionId: string,
  brandId: string,
  route: RouteKey,
  state: RouteState,
  adFields: string[],
  actor: string,
  now: Date,
): Promise<number> {
  if (!STATES.has(state) || !Object.hasOwn(DEFAULT_AD_FIELDS, route)) throw new UserError("That route setting is not one Ads Pilot knows.");
  if (adFields.some((f) => !(AD_ID_FIELDS as readonly string[]).includes(f))) throw new UserError("Only the ad id and utm_content fields can carry an ad id.");
  const fields = AD_ID_FIELDS.filter((f) => adFields.includes(f));
  const [c] = await tx<{ id: string }[]>`select id from pos_connections where id = ${connectionId} and brand_id = ${brandId} for update`;
  if (!c) throw new UserError("That shop is not connected to this brand.");
  const [open] = await tx<{ id: string; state: RouteState; ad_fields: string[]; config_version: number }[]>`
    select id, state, ad_fields, config_version from pos_routes where connection_id = ${connectionId} and route_key = ${route} and superseded_at is null for update`;
  if (open && open.state === state && open.ad_fields.length === fields.length && fields.every((f) => open.ad_fields.includes(f))) return open.config_version;
  const [last] = await tx<{ v: number | null }[]>`select max(config_version)::int as v from pos_routes where connection_id = ${connectionId} and route_key = ${route}`;
  const version = (last?.v ?? 0) + 1;
  if (open) await tx`update pos_routes set superseded_at = ${now} where id = ${open.id}`;
  await tx`insert into pos_routes (brand_id, connection_id, route_key, state, ad_fields, config_version, verified_by, verified_at, created_at)
    values (${brandId}, ${connectionId}, ${route}, ${state}, ${fields}::text[], ${version}, ${state === "verified" ? actor : null}, ${state === "verified" ? now : null}, ${now})`;
  return version;
}
