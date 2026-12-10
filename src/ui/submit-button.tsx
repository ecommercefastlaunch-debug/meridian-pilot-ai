"use client";

import type { ReactNode } from "react";
import { useFormStatus } from "react-dom";

/**
 * A submit button that locks every button of its form while the request is in flight, so a double
 * click cannot send the same approval or launch twice. The server still checks the exact version.
 */
export function SubmitButton({ children, className, name, value, disabled, pendingLabel, form, title, formAction }: { children: ReactNode; className: string; name?: string; value?: string; disabled?: boolean; pendingLabel?: string; form?: string; title?: string; formAction?: (fd: FormData) => void | Promise<void> }) {
  const { pending, data } = useFormStatus();
  const mine = pending && (!name || data?.get(name) === value);
  return (
    <button type="submit" name={name} value={value} form={form} title={title} formAction={formAction} disabled={disabled || pending} aria-disabled={disabled || pending} className={className}>
      {mine && pendingLabel ? pendingLabel : children}
    </button>
  );
}
