import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { withSystem, type Tx } from "@/lib/db";
import { env } from "@/lib/env";
import { hashPassword } from "@/lib/crypto";
import { savePolicyVersion, type PolicyInput } from "@/domain/policy";
import { enqueue } from "@/jobs/queue";
import { laneForConnection } from "@/meta/lanes";
import { DEMO_WORLD, DemoAdapter } from "@/meta/demo-adapter";
import { brandKey, putObject } from "@/media/storage";

const run = promisify(execFile);

/**
 * Demo tenant. Everything here is fictional and lives on a connection whose adapter is 'demo'
 * (a deterministic simulator); the UI labels it DEMO everywhere. Refuses to run in production.
 */
export const DEMO_PASSWORD = "demo-password-not-for-production";
export const DEMO_USERS = {
  owner: "owner@demo.local",
  operator: "operator@demo.local",
  approver: "approver@demo.local",
  viewer: "viewer@demo.local",
} as const;

export interface DemoIds {
  tenantId: string;
  connectionId: string;
  users: Record<keyof typeof DEMO_USERS, string>;
  brands: { masterclass: string; shop: string; client: string; sidehustle: string };
  offers: { masterclass: string; shop: string; client: string; sidehustle: string };
}

/** Generate a short real MP4 with ffmpeg, so the full media pipeline runs on demo data. */
export async function makeDemoVideo(seconds = 6, label = "A", width = 720, height = 1280): Promise<Buffer> {
  const dir = await mkdtemp(path.join(tmpdir(), "mab-demo-"));
  const out = path.join(dir, "v.mp4");
  const freq = label === "A" ? 440 : 660;
  try {
    await run("ffmpeg", [
      "-v", "error", "-y",
      "-f", "lavfi", "-i", `testsrc=size=${width}x${height}:rate=24:duration=${seconds}`,
      "-f", "lavfi", "-i", `sine=frequency=${freq}:duration=${seconds}`,
      "-vf", `drawbox=x=0:y=0:w=${width}:h=${height}:color=${label === "A" ? "0x1f6feb" : "0xd73a49"}@0.35:t=fill`,
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", out,
    ]);
    return await readFile(out);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export async function uploadDemoVideo(tx: Tx, brandId: string, offerId: string, filename: string, bytes: Buffer, transcript: Array<{ start_ms: number; end_ms: number; text: string }>, userId: string | null): Promise<string> {
  const [v] = await tx<{ id: string }[]>`insert into videos (brand_id, offer_id, storage_key, original_filename, declared_size_bytes, mime, status, created_by)
    values (${brandId}, ${offerId}, 'pending', ${filename}, ${bytes.length}, 'video/mp4', 'uploaded', ${userId}) returning id`;
  const key = brandKey(brandId, "videos", `${v.id}.mp4`);
  await putObject(key, bytes, "video/mp4");
  await putObject(`${key}.transcript.json`, Buffer.from(JSON.stringify({ language: "tl", segments: transcript })), "application/json");
  await tx`update videos set storage_key = ${key} where id = ${v.id}`;
  return v.id;
}

const policy = (p: Partial<PolicyInput>): PolicyInput => ({ mode: "observe", autopilotActions: [], ...p });

export async function seedDemo(opts: { withVideos?: boolean } = {}): Promise<DemoIds> {
  if (env().APP_ENV === "production") throw new Error("Refusing to seed demo data in production");
  const pw = await hashPassword(DEMO_PASSWORD);
  const ids = await withSystem(async (tx) => {
    const [tenant] = await tx<{ id: string }[]>`insert into tenants (name) values ('RD Morales Media (DEMO)') returning id`;
    const users = {} as Record<keyof typeof DEMO_USERS, string>;
    for (const [role, email] of Object.entries(DEMO_USERS)) {
      const [u] = await tx<{ id: string }[]>`insert into users (tenant_id, email, name, password_hash, is_tenant_admin)
        values (${tenant.id}, ${email}, ${`Demo ${role}`}, ${pw}, ${role === "owner"}) returning id`;
      users[role as keyof typeof DEMO_USERS] = u.id;
    }
    const [conn] = await tx<{ id: string }[]>`insert into meta_connections (tenant_id, environment, adapter, meta_user_id, meta_user_name, token_type, scopes, status, created_by, expires_at)
      values (${tenant.id}, 'demo', 'demo', 'demo_user_1', 'Demo Owner', 'system_user', ${["ads_read", "ads_management", "business_management", "pages_show_list", "pages_read_engagement", "instagram_basic", "pages_manage_ads"]}, 'active', ${users.owner}, null) returning id`;

    const mk = async (name: string, slug: string, preset: string, primary: string, secondary: string[]) => {
      const [b] = await tx<{ id: string }[]>`insert into brands (tenant_id, name, slug, is_demo, status, language, outcome_preset, primary_event, secondary_events)
        values (${tenant.id}, ${name}, ${slug}, true, 'active', ${slug === "masterclass" || slug === "ai-side-hustle" ? "taglish" : "en"}, ${preset}, ${primary}, ${secondary}) returning id`;
      for (const [role, id] of Object.entries(users)) await tx`insert into brand_memberships (brand_id, user_id, role) values (${b.id}, ${id}, ${role})`;
      return b.id;
    };
    const brands = {
      masterclass: await mk("RD Masterclass (DEMO)", "masterclass", "paid_training", "paid_enrollment", ["registration"]),
      shop: await mk("BEX Shop (DEMO)", "bex-shop", "ecommerce", "purchase", []),
      client: await mk("Client Brand (DEMO)", "client-brand", "leadgen", "lead", []),
      sidehustle: await mk("AI Side Hustle Masterclass (DEMO)", "ai-side-hustle", "paid_training", "paid_enrollment", ["registration"]),
    };

    const offer = async (brandId: string, o: Record<string, unknown>) => {
      const [r] = await tx<{ id: string }[]>`insert into offers (brand_id, name, description, offer_type, markets, approved_urls, language, price_minor, currency, approved_claims,
          forbidden_phrases, special_ad_category, category_rationale, default_page_meta_id, default_ig_meta_id, conversion_event, dataset_meta_id, folder_slug)
        values (${brandId}, ${o.name as string}, ${o.description as string}, ${o.type as string}, ${o.markets as string[]}, ${o.urls as string[]}, ${(o.language as string) ?? "en"},
          ${(o.price as bigint) ?? null}, ${(o.currency as string) ?? null}, ${tx.json((o.claims ?? []) as never)}, ${(o.forbidden as string[]) ?? []}, 'NONE',
          ${(o.rationale as string) ?? ""}, ${o.page as string}, ${(o.ig as string) ?? null}, ${o.event as string}, ${(o.dataset as string) ?? null}, ${o.folder as string}) returning id`;
      return r.id;
    };
    const offers = {
      masterclass: await offer(brands.masterclass, {
        name: "Real Estate Investing Masterclass",
        description: "A paid online course that teaches how to evaluate property deals. It does not sell, rent or finance housing.",
        type: "course", markets: ["PH"], urls: ["https://rdmorales.example/masterclass"], language: "taglish", price: 199_700n, currency: "PHP",
        claims: [{ id: "c_live", text: "Live 3-hour online session with Q&A.", evidence_ids: [] }, { id: "c_replay", text: "Replay access for 30 days.", evidence_ids: [] }],
        forbidden: ["guaranteed income", "sigurado kikita"],
        rationale: "Education about real estate, not an ad for housing. Reviewed by owner (DEMO).",
        page: "demo_page_rd", ig: "demo_ig_rd", event: "registration", dataset: "demo_ds_1", folder: "masterclass",
      }),
      shop: await offer(brands.shop, { name: "BEX Starter Kit", description: "Physical product bundle.", type: "product", markets: ["US"], urls: ["https://bexshop.example/starter"], price: 4_900n, currency: "USD", page: "demo_page_shop", event: "purchase", dataset: "demo_ds_1", folder: "starter-kit" }),
      sidehustle: await offer(brands.sidehustle, {
        name: "AI Side Hustle Masterclass",
        description: "A paid live online workshop on using AI tools to offer freelance services. Results vary; no income is promised.",
        type: "course", markets: ["PH"], urls: ["https://rdmorales.example/ai-side-hustle"], language: "taglish", price: 99_700n, currency: "PHP",
        claims: [{ id: "c_live", text: "Live 2-hour online workshop with Q&A.", evidence_ids: [] }, { id: "c_templates", text: "Includes 20 ready-to-use prompt templates.", evidence_ids: [] }],
        forbidden: ["guaranteed income", "sigurado kikita", "passive income agad", "yayaman ka"],
        rationale: "Online education; not a financial product (DEMO).", page: "demo_page_ash", event: "registration", dataset: "demo_ds_1", folder: "ai-side-hustle",
      }),
      client: await offer(brands.client, { name: "Free Consultation", description: "Lead form for a consultation.", type: "lead_magnet", markets: ["PH"], urls: ["https://client.example/consult"], page: "demo_page_client", event: "lead", folder: "consult" }),
    };

    await tx`insert into portfolio_limits (tenant_id, currency, daily_limit_minor, updated_by) values (${tenant.id}, 'PHP', 500000, ${users.owner}), (${tenant.id}, 'USD', 20000, ${users.owner})`;
    return { tenantId: tenant.id, connectionId: conn.id, users, brands, offers };
  });

  // discover the demo business's assets through the normal paginated job
  await withSystem((tx) => enqueue(tx, { kind: "discover_assets", lane: laneForConnection(ids.connectionId), tenantId: ids.tenantId, payload: { connectionId: ids.connectionId, kind: "business", cursor: null, parent: null }, idempotencyKey: `discover:${ids.connectionId}:seed` }));
  const { drain } = await import("@/worker/run");
  await drain(undefined, 30, ["discover_assets"]);

  await withSystem(async (tx) => {
    const grant = async (brandId: string, kind: string, metaId: string, isDefault = false) => {
      await tx`insert into asset_grants (brand_id, asset_id, kind, meta_id, is_default, created_by)
        select ${brandId}, id, kind, meta_id, ${isDefault}, ${ids.users.owner} from meta_assets where connection_id = ${ids.connectionId} and kind = ${kind} and meta_id = ${metaId}`;
    };
    await grant(ids.brands.masterclass, "ad_account", "act_demo_ph", true);
    await grant(ids.brands.masterclass, "page", "demo_page_rd");
    await grant(ids.brands.masterclass, "ig_account", "demo_ig_rd");
    await grant(ids.brands.masterclass, "dataset", "demo_ds_1");
    await grant(ids.brands.shop, "ad_account", "act_demo_us", true);
    await grant(ids.brands.shop, "page", "demo_page_shop");
    await grant(ids.brands.shop, "dataset", "demo_ds_1");
    await grant(ids.brands.client, "ad_account", "act_demo_client", true);
    await grant(ids.brands.client, "page", "demo_page_client");
    await grant(ids.brands.sidehustle, "ad_account", "act_demo_ash", true);
    await grant(ids.brands.sidehustle, "page", "demo_page_ash");
    await grant(ids.brands.sidehustle, "dataset", "demo_ds_1");
    // each brand's setup as one named account: one Business Manager, ad account, Page and pixel
    const account = async (brandId: string, adAccount: string, page: string, pixel: string | null) => {
      await tx`insert into brand_accounts (brand_id, name, business_meta_id, ad_account_meta_id, page_meta_id, dataset_meta_id, created_by)
        select ${brandId}, 'Account 1', business_meta_id, meta_id, ${page}, ${pixel}, ${ids.users.owner} from meta_assets
        where connection_id = ${ids.connectionId} and kind = 'ad_account' and meta_id = ${adAccount}`;
    };
    await account(ids.brands.masterclass, "act_demo_ph", "demo_page_rd", "demo_ds_1");
    await account(ids.brands.shop, "act_demo_us", "demo_page_shop", "demo_ds_1");
    await account(ids.brands.client, "act_demo_client", "demo_page_client", null);
    await account(ids.brands.sidehustle, "act_demo_ash", "demo_page_ash", "demo_ds_1");

    // fictional limits. Masterclass: PHP 1,000/day test envelope for hook experiments.
    await savePolicyVersion(tx, ids.brands.masterclass, "brand", null, policy({
      mode: "approval", currency: "PHP", outcomeMetric: "cost_per_paid_enrollment",
      targetCostMinor: 150_000n, dailyEnvelopeMinor: 300_000n, experimentAllocationMinor: 100_000n, reserveMinor: 0n,
      maxIncreaseMinor: 50_000n, maxIncreasePctBp: 2_000, minSpendMinor: 100_000n, minConversions: 3, cooldownHours: 24, attributionMaturityHours: 72, maxDataAgeMinutes: 180,
      allowedPageIds: ["demo_page_rd"], allowedDestinations: ["https://rdmorales.example/masterclass"],
      notes: "DEMO policy: Approval Required; PHP 1,000/day test envelope.",
    }), ids.users.owner);
    await savePolicyVersion(tx, ids.brands.sidehustle, "brand", null, policy({
      mode: "approval", currency: "PHP", outcomeMetric: "cost_per_paid_enrollment",
      targetCostMinor: 120_000n, dailyEnvelopeMinor: 200_000n, experimentAllocationMinor: 100_000n, reserveMinor: 0n,
      maxIncreaseMinor: 30_000n, maxIncreasePctBp: 2_000, minSpendMinor: 100_000n, minConversions: 3, cooldownHours: 24, attributionMaturityHours: 72, maxDataAgeMinutes: 180,
      allowedPageIds: ["demo_page_ash"], allowedDestinations: ["https://rdmorales.example/ai-side-hustle"],
      notes: "DEMO policy: Approval Required; two PHP 500/day hook tests at a time.",
    }), ids.users.owner);
    await savePolicyVersion(tx, ids.brands.shop, "brand", null, policy({ mode: "observe", currency: "USD", targetCostMinor: 2_500n, notes: "DEMO: observe only, no spend authority." }), ids.users.owner);
    await savePolicyVersion(tx, ids.brands.client, "brand", null, policy({ mode: "observe", currency: "PHP", notes: "DEMO client: observe only." }), ids.users.owner);
  });

  // verify mappings, then sync structure and reporting through the normal jobs
  const { tick } = await import("@/jobs/scheduler");
  await tick();
  // tick no longer schedules Meta syncs (the daily cycle's refresh does), so the demo asks for its first sync here
  const { laneForAccount } = await import("@/meta/lanes");
  await withSystem(async (tx) => {
    const grants = await tx<{ brand_id: string; tenant_id: string; meta_id: string }[]>`
      select ag.brand_id, b.tenant_id, ag.meta_id from asset_grants ag join brands b on b.id = ag.brand_id
      join meta_assets ma on ma.id = ag.asset_id join meta_connections mc on mc.id = ma.connection_id
      where ag.kind = 'ad_account' and b.status <> 'archived' and mc.status = 'active'`;
    for (const g of grants) {
      const base = { lane: laneForAccount(g.meta_id), brandId: g.brand_id, tenantId: g.tenant_id, payload: { brandId: g.brand_id, adAccountId: g.meta_id } };
      await enqueue(tx, { ...base, kind: "sync_structure", priority: 30, idempotencyKey: `seed:structure:${g.meta_id}` });
      await enqueue(tx, { ...base, kind: "sync_insights", priority: 40, idempotencyKey: `seed:insights:${g.meta_id}` });
    }
  });
  await drain(undefined, 60, ["verify_grant", "sync_structure", "sync_insights", "tracking_health", "connection_check"]);

  if (opts.withVideos !== false) {
    const a = await makeDemoVideo(6, "A");
    const b = await makeDemoVideo(6, "B");
    await withSystem(async (tx) => {
      const va = await uploadDemoVideo(tx, ids.brands.masterclass, ids.offers.masterclass, "hook-a-mali-ka.mp4", a, [
        { start_ms: 0, end_ms: 2600, text: "Mali ka kung iniisip mong kailangan mo ng milyon para mag-invest sa real estate." },
        { start_ms: 2600, end_ms: 6000, text: "Sa masterclass na ito, ituturo ko kung paano mag-evaluate ng deal. Mag-register na." },
      ], ids.users.owner);
      const vb = await uploadDemoVideo(tx, ids.brands.masterclass, ids.offers.masterclass, "hook-b-story.mp4", b, [
        { start_ms: 0, end_ms: 3000, text: "Noong una kong bili ng property, muntik na akong malugi." },
        { start_ms: 3000, end_ms: 6000, text: "Ito ang checklist na ginagamit ko ngayon bago bumili. Join the masterclass." },
      ], ids.users.owner);
      for (const id of [va, vb]) await enqueue(tx, { kind: "process_video", lane: "media", brandId: ids.brands.masterclass, payload: { videoId: id, offerId: ids.offers.masterclass, variantCount: 1 }, idempotencyKey: `process:${id}` });
    });
    await drain(undefined, 20, ["process_video"]);
  }
  await DemoAdapter.seedAudienceFixture(await import("@/lib/db").then((m) => m.sql()));
  await DemoAdapter.clearFaults(await import("@/lib/db").then((m) => m.sql()));
  return ids;
}

export { DEMO_WORLD };
