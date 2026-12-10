import type { ReactNode } from "react";
import { money } from "./format";
import { SubmitButton } from "./submit-button";

export function PageHead({ title, intro, actions }: { title: string; intro?: ReactNode; actions?: ReactNode }) {
  return (
    <header className="mb-6 flex flex-wrap items-end justify-between gap-4">
      <div className="max-w-3xl">
        <h1 className="text-[28px] font-semibold leading-tight tracking-[-0.01em]">{title}</h1>
        {intro ? <p className="mt-1.5 text-[15px] text-ink-soft">{intro}</p> : null}
      </div>
      {actions}
    </header>
  );
}

export function Panel({ title, children, aside, className = "" }: { title?: string; children: ReactNode; aside?: ReactNode; className?: string }) {
  return (
    <section className={`rounded-[10px] border border-rule bg-card p-4 md:p-5 ${className}`}>
      {title ? (
        <div className="mb-3 flex items-baseline justify-between gap-3">
          <h2 className="text-[17px] font-semibold">{title}</h2>
          {aside}
        </div>
      ) : null}
      {children}
    </section>
  );
}

type Tone = "ok" | "warn" | "stop" | "neutral";
const TONE: Record<Tone, string> = {
  ok: "bg-ledger-soft text-ledger",
  warn: "bg-amber-soft text-amber",
  stop: "bg-stop-soft text-stop",
  neutral: "text-ink-soft border border-rule",
};
export function Tag({ tone = "neutral", children }: { tone?: Tone; children: ReactNode }) {
  return <span className={`inline-block whitespace-nowrap rounded-md px-1.5 py-0.5 text-xs font-medium ${TONE[tone]}`}>{children}</span>;
}

export function Notice({ tone, title, children }: { tone: Tone; title: string; children?: ReactNode }) {
  const border = tone === "stop" ? "border-stop" : tone === "warn" ? "border-amber" : tone === "ok" ? "border-ledger" : "border-rule";
  return (
    <div role={tone === "stop" ? "alert" : "status"} className={`mb-4 rounded-r-[10px] border-l-4 ${border} bg-card px-4 py-3`}>
      <p className="font-medium">{title}</p>
      {children ? <div className="mt-1 text-sm text-ink-soft">{children}</div> : null}
    </div>
  );
}

export function Empty({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="rounded-[10px] border border-dashed border-rule px-6 py-10 text-center">
      <p className="font-medium">{title}</p>
      {children ? <div className="mx-auto mt-2 max-w-md text-sm text-ink-soft">{children}</div> : null}
    </div>
  );
}

/**
 * The spend envelope: what is already committed, what is reserved by in-flight writes, and what
 * is left under the owner's daily limit. Unknown exposure is shown as unknown, never as zero.
 */
export function Envelope({ label, currency, limitMinor, committedMinor, reservedMinor, unknownExposure }: { label: string; currency: string; limitMinor: bigint | null; committedMinor: bigint; reservedMinor: bigint; unknownExposure: boolean }) {
  if (limitMinor === null || limitMinor === 0n) {
    return (
      <div className="text-sm">
        <p className="font-medium">{label}</p>
        <p className="text-ink-soft">No daily envelope set. Blank limits allow no spend increases.</p>
      </div>
    );
  }
  const pctOf = (v: bigint) => Math.min(100, Number((v * 1000n) / limitMinor) / 10);
  const c = pctOf(committedMinor);
  const r = Math.min(100 - c, pctOf(reservedMinor));
  const left = limitMinor - committedMinor - reservedMinor;
  const over = left < 0n;
  return (
    <figure className="text-sm">
      <figcaption className="mb-1 flex flex-wrap justify-between gap-2">
        <span className="font-medium">{label}</span>
        <span className="text-ink-soft">limit {money(limitMinor, currency)} a day</span>
      </figcaption>
      <div className="flex h-5 overflow-hidden rounded-md border border-rule bg-paper" role="img" aria-label={`${money(committedMinor, currency)} committed, ${money(reservedMinor, currency)} reserved, ${over ? "over the limit" : `${money(left, currency)} left`}`}>
        <div className={over ? "bg-stop" : "bg-ledger"} style={{ width: `${c}%` }} />
        <div className="bg-reserve" style={{ width: `${r}%` }} />
      </div>
      <dl className="mt-1 flex flex-wrap gap-x-5 text-xs text-ink-soft">
        <div><dt className="inline">Committed </dt><dd className="inline font-medium text-ink">{money(committedMinor, currency)}</dd></div>
        <div><dt className="inline">Reserved </dt><dd className="inline font-medium text-ink">{money(reservedMinor, currency)}</dd></div>
        <div><dt className="inline">Left </dt><dd className={`inline font-medium ${over ? "text-stop" : "text-ink"}`}>{money(left, currency)}</dd></div>
      </dl>
      {unknownExposure ? <p className="mt-1 text-xs text-amber">Some spend cannot be measured (lifetime budget without an end date). Budget increases are blocked until it is known.</p> : null}
    </figure>
  );
}

export const BTN = {
  primary: "inline-flex min-h-11 items-center justify-center gap-2 rounded-[10px] bg-mint px-4 text-[15px] font-semibold text-navy hover:bg-[#c3f9ea] disabled:cursor-not-allowed disabled:opacity-50",
  quiet: "inline-flex min-h-11 items-center justify-center gap-2 rounded-[10px] border border-rule px-4 text-[15px] font-medium text-ink hover:border-steel hover:bg-raised disabled:cursor-not-allowed disabled:opacity-50",
  stop: "inline-flex min-h-11 items-center justify-center gap-2 rounded-[10px] bg-stop px-4 text-[15px] font-semibold text-navy hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50",
} as const;

export function Button({ children, tone = "primary", name, value, disabled, pendingLabel }: { children: ReactNode; tone?: "primary" | "quiet" | "stop"; name?: string; value?: string; disabled?: boolean; pendingLabel?: string }) {
  return (
    <SubmitButton name={name} value={value} disabled={disabled} pendingLabel={pendingLabel} className={BTN[tone]}>
      {children}
    </SubmitButton>
  );
}

export function Field({ label, hint, children }: { label: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <label className="block text-sm">
      <span className="font-medium">{label}</span>
      <span className="mt-1 block">{children}</span>
      {hint ? <span className="mt-0.5 block text-xs text-ink-soft">{hint}</span> : null}
    </label>
  );
}

export const inputCls = "w-full min-h-11 rounded-[10px] border border-rule bg-paper px-3 py-2 text-[15px] focus:border-steel";

export function FlashMessages({ msg, error }: { msg?: string; error?: string }) {
  return (
    <>
      {error ? <Notice tone="stop" title={error} /> : null}
      {msg ? <Notice tone="ok" title={msg} /> : null}
    </>
  );
}

