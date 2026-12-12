import { db, freshDemo, sys } from "./helpers";
import { adapterForConnection } from "@/meta";
import type { MetaAdapter } from "@/meta/types";
import type { AdapterFactory } from "@/domain/executor";
import { saveEconomics } from "@/autopilot/economics";
import { saveSettings } from "@/autopilot/settings";
import { CYCLE_ACTIONS, enableCycle, saveCycleAuthorization } from "@/cycle/authorization";
import { manilaAt } from "@/cycle/clock";
import { advanceSimClock, resetSimClock } from "@/lib/clock";
import type { DemoIds } from "@/demo/seed";

const PHP = (n: number) => BigInt(n * 100);
const WRITE = /^(set|create|update|upload|delete|cancel|archive|remove|add)/;

/** Wraps the demo adapter and records every write call as "op:metaId". Reads pass straight through. */
export function countingFactory(opts: { fail?: Record<string, () => Error> } = {}): { factory: AdapterFactory; writes: string[]; reads: string[] } {
  const writes: string[] = [];
  const reads: string[] = [];
  const factory: AdapterFactory = async (connectionId, priority) => {
    const inner = await adapterForConnection(connectionId, priority);
    return new Proxy(inner, {
      get(target, prop, receiver) {
        const v = Reflect.get(target, prop, receiver);
        if (typeof prop !== "string" || typeof v !== "function") return v;
        return (...args: unknown[]) => {
          const first = args.find((a) => typeof a === "string") as string | undefined;
          if (!WRITE.test(prop)) {
            reads.push(`${prop}:${String(first)}`);
            if (first && opts.fail?.[first]) throw opts.fail[first]();
          }
          if (WRITE.test(prop)) {
            const id = prop === "setStatus" || prop === "setDailyBudget" ? args[1] : args.find((a) => typeof a === "string");
            writes.push(`${prop}:${String(id)}`);
          }
          return v.apply(target, args);
        };
      },
    }) as MetaAdapter;
  };
  return { factory, writes, reads };
}

/** A fresh demo brand ready for the daily cycle: economics, limits, settings, cycle enabled and authorized on act_demo_ph. */
export async function cycleBrand(): Promise<{ brand: string; owner: { id: string; role: "owner" }; acct: "act_demo_ph"; ids: DemoIds }> {
  const ids = await freshDemo();
  const brand = ids.brands.masterclass;
  const owner = { id: ids.users.owner, role: "owner" as const };
  const acct = "act_demo_ph" as const;
  await sys((tx) => saveEconomics(tx, brand, ids.offers.masterclass, { currency: "PHP", revenueMinor: PHP(600), costsKnown: true, desiredContributionMinor: PHP(200), source: "test" }, `user:${owner.id}`));
  await db()`insert into portfolio_limits (tenant_id, currency, daily_limit_minor) values (${ids.tenantId}, 'PHP', ${PHP(50_000)}) on conflict (tenant_id, currency) do update set daily_limit_minor = excluded.daily_limit_minor`;
  await sys((tx) => saveSettings(tx, brand, { accountIds: [acct], offerIds: [ids.offers.masterclass], currency: "PHP", markets: ["PH"], creativeSources: ["drive"], dailyBudgetMinor: PHP(5000), reserveMinor: PHP(100), testAllocationMinor: PHP(1000), testDailyMinor: PHP(300), testMaxSpendMinor: PHP(1200), testMaxDays: 5 }, "test"));
  await sys((tx) => enableCycle(tx, brand, owner));
  await sys((tx) => saveCycleAuthorization(tx, brand, {
    adAccountId: acct, actions: [...CYCLE_ACTIONS], campaignIds: null, dailyBudgetMinor: PHP(5000), currency: "PHP", testDailyMinor: PHP(300),
    stopCppMinor: null, stopCppDays: null, stopRoasBp: null, expiresAt: new Date(Date.now() + 30 * 86_400_000),
  }, owner));
  return { brand, owner, acct, ids };
}

export const at = (date: string, hhmm: string): Date => manilaAt(date, hhmm);

/** Moves the simulated clock so appNow(db) is d. */
export async function setNow(d: Date): Promise<void> {
  await resetSimClock(db());
  await advanceSimClock(db(), d.getTime() - Date.now());
}
