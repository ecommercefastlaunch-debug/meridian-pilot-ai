import { requireUser } from "@/server/session";
import { appNow } from "@/lib/clock";
import { signedReadUrl } from "@/media/storage";
import { brandRead, loadBrand } from "@/ui/data";
import { Empty, FlashMessages, PageHead, Panel } from "@/ui/components";
import { autopilotTop, BLOCK_UNREADABLE, heldToday, loadAutopilot, loadCycle } from "@/ui/autopilot-data";
import { savepoint } from "@/cycle/records";
import { log } from "@/lib/log";
import { HeldToday, TonightStrip } from "@/ui/cycle/tonight";
import { PlanBlock } from "@/ui/cycle/action-card";
import { Activity } from "@/ui/cycle/activity";
import { HELD_TODAY, planState } from "@/ui/cycle/labels";
import { MorningSummaryCard } from "@/ui/cycle/morning-summary";
import { PlanHeader } from "@/ui/cycle/plan-header";
import { Setup, type StudyRow } from "@/ui/cycle/setup";

// "Run approved actions now" runs the 10 PM cutoff's own function inline in a server action of this page.
export const maxDuration = 300;

export default async function AutopilotPage({ params, searchParams }: { params: Promise<{ brandId: string }>; searchParams: Promise<{ msg?: string; error?: string }> }) {
  const { brandId } = await params;
  const sp = await searchParams;
  const user = await requireUser();
  const ctx = await loadBrand(user, brandId);
  // reads only: opening this page changes nothing in the database or on Meta
  const isOwner = ctx.role === "owner";
  const { c, v, offers, videos, tactics, top, held, closesAt, serverNow } = await brandRead(brandId, async (tx) => {
    const now = await appNow(tx);
    const c = await loadCycle(tx, brandId, now);
    // the answer first (D21): tonight from the day sheet; "Held today" from the stored hold records (the owner's to see)
    const top = await autopilotTop(tx, brandId, now, isOwner);
    const held = [];
    for (const l of isOwner ? top.lines : []) {
      // one account's holds that cannot be read say so; the rest of the page stands
      try { held.push({ ...l, holds: await savepoint(tx, (sp) => heldToday(sp, brandId, l.accountId, c.today)), failed: false }); } catch (e) {
        log.warn("autopilot: held today could not be read", { block: "held", error: (e as Error)?.constructor?.name ?? "unknown" });
        held.push({ ...l, holds: [], failed: true });
      }
    }
    // the one live countdown: only a line whose plan is open for review and will run (never a paused, stopped or unpublished one)
    const open = top.lines.filter((l) => l.state === "review").map((l) => l.tonight?.vetoUntil).filter((d): d is Date => !!d && d > now).sort((a, b) => a.getTime() - b.getTime())[0] ?? null;
    return {
      c, top, held, closesAt: open ? open.toISOString() : null, serverNow: now.toISOString(),
      v: await loadAutopilot(tx, brandId, 40),
      offers: await tx<{ id: string; name: string }[]>`select id, name from offers where brand_id = ${brandId} and archived_at is null order by name`,
      videos: await tx<StudyRow[]>`select v.id, v.url, v.title, v.channel, v.status, v.skip_reason, v.transcript_coverage::float as coverage, v.frames_analyzed, v.near_duplicate_of, v.reviewed_at,
        n.summary, n.limitations, n.applicability from study_videos v left join study_notes n on n.video_id = v.id where v.brand_id = ${brandId} order by v.created_at desc limit 40`,
      tactics: await tx<{ key: string; topic: string; claim: string; evidence_strength: string; status: string; n: number }[]>`
        select key, topic, claim, evidence_strength, status, jsonb_array_length(sources)::int as n from study_tactics where brand_id = ${brandId} and status <> 'retired' order by jsonb_array_length(sources) desc, updated_at desc limit 12`,
    };
  });

  const thumbs = new Map<string, string | null>();
  await Promise.all(c.plans.flatMap((p) => p.actions).map(async (a) => {
    const t = a.thumb;
    // only a stored file is signed; Meta's own picture address (already checked to be on its picture hosts) is used as is
    thumbs.set(a.id, !t ? null : t.kind === "stored" ? await signedReadUrl(t.key, 900).catch(() => null) : t.src);
  }));

  const base = `/b/${brandId}/autopilot`;
  const hidden = (
    <>
      <input type="hidden" name="brandId" value={brandId} />
      <input type="hidden" name="returnTo" value={base} />
    </>
  );
  const maxCpp = v.offers.find((o) => v.settings.offerIds.includes(o.id))?.thresholds?.maxCppMinor ?? null;
  const many = new Set(c.plans.map((p) => p.adAccountMetaId)).size > 1;

  return (
    <>
      <PageHead title="Autopilot" intro="Duet runs the schedule. You review tonight's plan from 8 to 10 PM." />
      <FlashMessages msg={sp.msg} error={sp.error} />
      {/* an automation stop is announced by the brand layout's banner and the status pill ("Not live") */}

      {top.lines.length ? <TonightStrip text={top.lines.length > 1 ? top.lines.map((l) => `${l.name}: ${l.pageText}`) : top.lines.map((l) => l.pageText)} source={top.source} href="#plan" closesAt={closesAt} serverNow={serverNow} /> : null}

      <div className="space-y-5">
        <div className="grid gap-5 xl:grid-cols-2">
          <PlanHeader c={c} role={ctx.role} hidden={hidden} />
          <MorningSummaryCard c={c} />
        </div>

        <div id="plan" className="scroll-mt-4">
        <Panel title="Tonight's plan" aside={<span className="text-[13px] text-ink-soft">Manila time</span>}>
          {c.plans.length ? (
            <div className="space-y-6">
              {c.plans.map((p) => (
                <PlanBlock
                  key={p.id} p={p} state={planState(p, c.now, c.today, c.live)} role={ctx.role} today={c.today} now={c.now} hidden={hidden} thumbs={thumbs}
                  accountName={c.accounts.find((a) => a.id === p.adAccountMetaId)?.name ?? p.adAccountMetaId} many={many}
                />
              ))}
            </div>
          ) : (
            <Empty title="No plan for tonight yet">
              {c.enabled ? "Duet makes the plan at noon and publishes it for your review at 8:00 PM. Pending actions then run at 10:00 PM unless you disapprove them." : "Turn on the daily cycle and authorize an ad account. Duet then makes a plan each noon for you to review from 8 to 10 PM."}
            </Empty>
          )}
        </Panel>
        </div>

        {held.map((h) => h.failed
          ? <Panel key={h.accountId} title={held.length > 1 ? `${HELD_TODAY} · ${h.name}` : HELD_TODAY}><p className="text-[14px] text-ink-soft">{BLOCK_UNREADABLE}</p></Panel>
          : <HeldToday key={h.accountId} holds={h.holds} currency={h.currency} heading={held.length > 1 ? h.name : undefined} />)}

        <Activity c={c} tests={v.tests} maxCppMinor={maxCpp} brandId={brandId} />

        <div id="setup" className="scroll-mt-4"><Setup c={c} v={v} ctx={ctx} offers={offers} videos={videos} tactics={tactics} hidden={hidden} canChangeGuidance={user.isTenantAdmin && ctx.role === "owner"} /></div>
      </div>
    </>
  );
}
