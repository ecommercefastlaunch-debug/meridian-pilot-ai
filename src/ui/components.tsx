import Link from "next/link";
import type { ReactNode } from "react";
import { money } from "./format";

export function PageHead({ title, intro, actions }: { title: string; intro?: ReactNode; actions?: ReactNode }) {
  return (
    <header className="mb-6 flex flex-wrap items-end justify-between gap-4">
      <div className="max-w-2xl">
        <h1 className="text-2xl font-semibold tracking-tight">{title}</h1>
        {intro ? <p className="mt-1 text-ink-soft">{intro}</p> : null}
      </div>
      {actions}
    </header>
  );
}

export function Panel({ title, children, aside, className = "" }: { title?: string; children: ReactNode; aside?: ReactNode; className?: string }) {
  return (
    <section className={`rounded-md border border-rule bg-card p-4 ${className}`}>
      {title ? (
        <div className="mb-3 flex items-baseline justify-between gap-3">
          <h2 className="font-semibold">{title}</h2>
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
  neutral: "bg-paper text-ink-soft border border-rule",
};
export function Tag({ tone = "neutral", children }: { tone?: Tone; children: ReactNode }) {
  return <span className={`inline-block rounded px-1.5 py-0.5 text-xs font-medium ${TONE[tone]}`}>{children}</span>;
}

export function Notice({ tone, title, children }: { tone: Tone; title: string; children?: ReactNode }) {
  const border = tone === "stop" ? "border-stop" : tone === "warn" ? "border-amber" : tone === "ok" ? "border-ledger" : "border-rule";
  return (
    <div role={tone === "stop" ? "alert" : "status"} className={`mb-4 border-l-4 ${border} bg-card px-4 py-3`}>
      <p className="font-medium">{title}</p>
      {children ? <div className="mt-1 text-sm text-ink-soft">{children}</div> : null}
    </div>
  );
}

export function Empty({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="rounded-md border border-dashed border-rule bg-card px-6 py-10 text-center">
      <p className="font-medium">{title}</p>
      {children ? <div className="mx-auto mt-2 max-w-md text-sm text-ink-soft">{children}</div> : null}
    </div>
  );
}

export function Stat({ label, value, note }: { label: string; value: ReactNode; note?: ReactNode }) {
  return (
    <div>
      <dt className="text-sm text-ink-soft">{label}</dt>
      <dd className="text-xl font-semibold">{value}</dd>
      {note ? <dd className="text-xs text-ink-soft">{note}</dd> : null}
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
      <div className="flex h-5 overflow-hidden rounded-sm border border-rule bg-paper" role="img" aria-label={`${money(committedMinor, currency)} committed, ${money(reservedMinor, currency)} reserved, ${over ? "over the limit" : `${money(left, currency)} left`}`}>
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

export function Button({ children, tone = "primary", name, value, disabled }: { children: ReactNode; tone?: "primary" | "quiet" | "stop"; name?: string; value?: string; disabled?: boolean }) {
  const cls =
    tone === "primary" ? "bg-ink text-white hover:bg-ink-soft" : tone === "stop" ? "bg-stop text-white hover:opacity-90" : "border border-rule bg-card hover:bg-paper";
  return (
    <button type="submit" name={name} value={value} disabled={disabled} className={`rounded px-3 py-1.5 text-sm font-medium disabled:cursor-not-allowed disabled:opacity-50 ${cls}`}>
      {children}
    </button>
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

export const inputCls = "w-full rounded border border-rule bg-card px-2 py-1.5";

export function FlashMessages({ msg, error }: { msg?: string; error?: string }) {
  return (
    <>
      {error ? <Notice tone="stop" title={error} /> : null}
      {msg ? <Notice tone="ok" title={msg} /> : null}
    </>
  );
}

export function TextLink({ href, children }: { href: string; children: ReactNode }) {
  const external = href.startsWith("http");
  return external ? (
    <a href={href} target="_blank" rel="noreferrer" className="text-ink underline underline-offset-2">{children}</a>
  ) : (
    <Link href={href} className="text-ink underline underline-offset-2">{children}</Link>
  );
}
