"use client";

/** The pieces every tab of Settings › Storage is built from. Looks live in app/globals.css (`.storage-*`). */
import { Check, ChevronDown, Minus } from "lucide-react";
import { useEffect, useRef, type ReactNode } from "react";
import { formatRelativeTime } from "@/lib/format";
import type { TickState } from "./selection";

const DAY_MS = 86_400_000;

/** "3 hr. ago" for the last two weeks, then the date: "2 Oct", with the year once it is another one. */
export function whenText(ms: number, locale: string, now: number): string {
  const at = new Date(ms);
  if (now - ms < 14 * DAY_MS) return formatRelativeTime(at.toISOString(), locale, now) ?? "";
  const year = at.getFullYear() === new Date(now).getFullYear() ? undefined : "numeric";
  return new Intl.DateTimeFormat(locale, { day: "numeric", month: "short", year }).format(at);
}

export function Section({ title, total, intro, children }: { title: string; total?: string; intro?: ReactNode; children: ReactNode }) {
  return (
    <section aria-label={title} className="storage-section">
      <header>
        <h4>{title}</h4>
        {total && <span>{total}</span>}
      </header>
      {intro && <p>{intro}</p>}
      {children}
    </section>
  );
}

/** The two text lines of a row; the first never wraps, the second may. */
export function RowText({ title, sub }: { title: ReactNode; sub?: ReactNode }) {
  return (
    <span className="storage-text">
      <b>{title}</b>
      {sub && <span>{sub}</span>}
    </span>
  );
}

/** A tick with its row text and size as one target. `some` = part of what is inside. */
export function TickRow({ state, disabled, onChange, title, sub, size }: { state: TickState; disabled?: boolean; onChange: () => void; title: ReactNode; sub?: ReactNode; size: string }) {
  const input = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    if (input.current) input.current.indeterminate = state === "some";
  }, [state]);
  return (
    <label className="storage-tick" data-disabled={disabled || undefined}>
      <input ref={input} type="checkbox" checked={state === "all"} disabled={disabled} onChange={onChange} />
      <span className="storage-box" data-state={state} aria-hidden="true">
        {state === "all" && <Check size={14} strokeWidth={3} />}
        {state === "some" && <Minus size={14} strokeWidth={3} />}
      </span>
      <RowText title={title} sub={sub} />
      <span className="storage-size">{size}</span>
    </label>
  );
}

/** The arrow that opens a row in place. */
export function Expander({ open, label, controls, onToggle }: { open: boolean; label: string; controls: string; onToggle: () => void }) {
  return (
    <button type="button" className="storage-expander ui-focus-ring" aria-expanded={open} aria-controls={controls} aria-label={label} onClick={onToggle}>
      <ChevronDown size={16} aria-hidden="true" />
    </button>
  );
}

export interface BarPart {
  id: string;
  value: number;
  color: string;
}

/** A bar of coloured parts against `total`; decoration for screen readers unless `label` says what it shows. */
export function PartsBar({ parts, total, label, slim }: { parts: readonly BarPart[]; total: number; label?: string; slim?: boolean }) {
  return (
    <div className="storage-bar" data-slim={slim || undefined} {...(label ? { role: "img", "aria-label": label } : { "aria-hidden": true })}>
      {parts.filter((part) => part.value > 0 && total > 0).map((part) => (
        <i key={part.id} style={{ width: `${(part.value / total) * 100}%`, background: part.color }} />
      ))}
    </div>
  );
}

export function Dot({ color }: { color: string }) {
  return <i className="storage-dot" aria-hidden="true" style={{ background: color }} />;
}
