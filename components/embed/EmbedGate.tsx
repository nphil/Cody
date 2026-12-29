"use client";

// What the framed chat shows instead of a chat: a refusal in one sentence, or,
// signed out, one button. Never a login form inside another app's frame.

import { useCallback, useEffect, useState } from "react";
import { LogIn } from "lucide-react";
import { usePageWake } from "@/hooks/usePageWake";
import { useI18n } from "@/lib/i18n";

const POLL_MS = 3_000;

function Gate({ children }: { children: React.ReactNode }) {
  return (
    <main data-embed-frame style={{ flex: 1, display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 12, padding: 20, textAlign: "center", color: "var(--text-muted)", fontSize: 13, lineHeight: 1.6 }}>
      {children}
    </main>
  );
}

export function EmbedRefused() {
  const { t } = useI18n();
  return <Gate><p>{t("embed.refused")}</p></Gate>;
}

/** Whether this frame's requests carry a signed-in person (no sign-in needed counts). Null when unknown. */
export async function embedSignedIn(): Promise<boolean | null> {
  try {
    const response = await fetch("/api/accounts/state", { cache: "no-store" });
    if (!response.ok) return null;
    const state = (await response.json()) as { authRequired?: boolean; user?: unknown };
    return !state.authRequired || Boolean(state.user);
  } catch {
    return null;
  }
}

/** `crossSite`: the browser said the framing page is on another site, so the sign-in cookie can never reach this frame. */
export function EmbedSignIn({ crossSite }: { crossSite: boolean }) {
  const { t } = useI18n();
  const [asked, setAsked] = useState(false);
  const [stillOut, setStillOut] = useState(false);
  const check = useCallback(async (afterReturn: boolean) => {
    const signedIn = await embedSignedIn();
    if (signedIn) window.location.reload();
    else if (signedIn === false && afterReturn) setStillOut(true);
  }, []);
  usePageWake(() => void check(asked));
  useEffect(() => {
    const timer = setInterval(() => void check(false), POLL_MS);
    return () => clearInterval(timer);
  }, [check]);
  return (
    <Gate>
      <a
        className="ui-focus-ring"
        href="/login"
        target="_blank"
        rel="noopener"
        onClick={() => setAsked(true)}
        style={{ display: "inline-flex", alignItems: "center", gap: 8, minHeight: 44, padding: "0 18px", borderRadius: "var(--radius-control)", background: "var(--accent)", color: "var(--on-accent)", fontSize: 14, fontWeight: 600, textDecoration: "none" }}
      >
        <LogIn size={16} strokeWidth={2} aria-hidden="true" />
        {t("embed.signIn")}
      </a>
      {(crossSite || stillOut) && <p style={{ maxWidth: 320 }}>{t("embed.cookieUnseen")}</p>}
    </Gate>
  );
}
