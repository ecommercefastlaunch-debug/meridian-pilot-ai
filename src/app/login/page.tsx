import { loginAction } from "../actions";
import { env } from "@/lib/env";
import { Button, Field, inputCls, Notice } from "@/ui/components";

export default async function Login({ searchParams }: { searchParams: Promise<{ error?: string; next?: string }> }) {
  const { error, next } = await searchParams;
  const demo = env().APP_ENV === "demo";
  return (
    <main className="mx-auto flex min-h-screen max-w-sm flex-col justify-center px-4">
      <h1 className="mb-1 text-2xl font-semibold">Ads Autopilot</h1>
      <p className="mb-6 text-ink-soft">Sign in to see spend, decisions and launches for your brands.</p>
      {error ? <Notice tone="stop" title={error} /> : null}
      <form action={loginAction} className="space-y-4 rounded-md border border-rule bg-card p-5">
        {next ? <input type="hidden" name="next" value={next} /> : null}
        <Field label="Email">
          <input name="email" type="email" autoComplete="username" required className={inputCls} />
        </Field>
        <Field label="Password">
          <input name="password" type="password" autoComplete="current-password" required className={inputCls} />
        </Field>
        <Button>Sign in</Button>
      </form>
      {demo ? (
        <p className="mt-4 text-sm text-ink-soft">
          Demo build: sign in as owner@demo.local, operator@demo.local, approver@demo.local or viewer@demo.local with the demo password from the operator guide. No real ad account is connected.
        </p>
      ) : null}
    </main>
  );
}
