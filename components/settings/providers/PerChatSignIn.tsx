"use client";

/**
 * Settings › Providers: the sign-in for an engine that runs beside omp
 * (Antigravity, with a Google account). Shown only once that engine is
 * installed; before that the Providers hub carries nothing of it. The sign-in
 * is the same SSE flow every provider uses (`ProviderLoginFlow`), aimed at the
 * per-chat engine with `?engine=<id>`. agy has no sign-out, so there is none.
 */
import { Check, Loader2, LogIn, RefreshCw } from "lucide-react";
import { useCallback, useState } from "react";
import { toast } from "@/components/ui/toast";
import { useSettingsRoute } from "@/hooks/useSettingsData";
import { AntigravityApprovals } from "./AntigravityApprovals";
import { useI18n } from "@/lib/i18n";
import { ErrorNote } from "../account-controls";
import { useSearchAnchor } from "../EngineRoster";
import { PER_CHAT_ROUTE, runPerChatAction, type PerChatEngineRow } from "../per-chat-engines";
import { perChatChanged } from "../per-chat-changed";
import { chipStyle } from "../primitives";
import { ProviderLoginFlow } from "../ProviderLoginFlow";
import { buttonStyle, cardStyle, primaryButtonStyle } from "./controls";


function SignInCard({ row }: { row: PerChatEngineRow }) {
  const { t, tn } = useI18n();
  const anchor = useSearchAnchor(`per-chat-sign-in-${row.id}`);
  const [signingIn, setSigningIn] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The flow stays mounted after success so its "connected" line is read.
  const done = useCallback(() => perChatChanged(), []);
  const refresh = useCallback(async () => {
    setRefreshing(true);
    setError(null);
    try {
      const result = await runPerChatAction(row.id, "refresh_models", () => {});
      toast.success(t("perChat.signIn.refreshed", { count: result.models ?? 0 }));
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setRefreshing(false);
      perChatChanged();
    }
  }, [row.id, t]);
  const name = t("perChat.signIn.title", { name: row.name });
  return (
    <div
      ref={anchor.ref}
      data-search-id={`per-chat-sign-in-${row.id}`}
      style={{ ...cardStyle, transition: "box-shadow var(--dur-fast), border-color var(--dur-fast)", ...(anchor.highlighted ? { boxShadow: "0 0 0 2px var(--accent)", borderColor: "var(--accent)" } : {}) }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        <span style={{ flex: "1 1 160px", minWidth: 0, display: "flex", flexDirection: "column", gap: 2 }}>
          <span style={{ fontSize: 12.5, fontWeight: 600 }}>{name}</span>
          <span style={{ fontSize: 11, color: "var(--text-muted)", lineHeight: 1.4 }}>
            {row.signedIn ? (row.account ? t("perChat.signIn.signedInAs", { account: row.account }) : t("perChat.signIn.signedIn")) : t("perChat.signIn.hint")}
          </span>
        </span>
        <span style={{ ...chipStyle, color: row.signedIn ? "var(--status-success)" : "var(--text-dim)", display: "inline-flex", alignItems: "center", gap: 4 }}>
          {row.signedIn && <Check size={10} aria-hidden="true" />}
          {row.signedIn ? t("perChat.signIn.signedIn") : t("perChat.signIn.signedOut")}
        </span>
      </div>
      <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
        {!signingIn && (
          <button type="button" className="ui-focus-ring" onClick={() => setSigningIn(true)} style={row.signedIn ? buttonStyle : primaryButtonStyle}>
            {row.signedIn ? <RefreshCw size={12} aria-hidden="true" /> : <LogIn size={12} aria-hidden="true" />}
            {row.signedIn ? t("perChat.signIn.signInAgain") : t("perChat.signIn.signIn")}
          </button>
        )}
        {row.signedIn && (
          <button type="button" className="ui-focus-ring" onClick={() => void refresh()} disabled={refreshing} style={{ ...buttonStyle, opacity: refreshing ? 0.6 : 1 }}>
            {refreshing ? <Loader2 size={12} aria-hidden="true" className="icon-spin" /> : <RefreshCw size={12} aria-hidden="true" />}
            {t("perChat.signIn.refreshModels")}
          </button>
        )}
        {row.signedIn && <span style={{ fontSize: 11, color: "var(--text-dim)" }}>{tn("perChat.signIn.models", row.models.length)}</span>}
      </div>
      {row.id === "antigravity" && <AntigravityApprovals />}
      {error && <ErrorNote message={error} />}
      {signingIn && (
        <ProviderLoginFlow
          engine={row.id}
          provider={{ id: row.loginProviderId, name, authenticated: row.signedIn, kind: "oauth", canLogout: false }}
          onChanged={done}
          autoStart
          compact
        />
      )}
    </div>
  );
}

export function PerChatSignIn() {
  const list = useSettingsRoute<PerChatEngineRow[]>(PER_CHAT_ROUTE);
  const installed = (Array.isArray(list.data) ? list.data : []).filter((row) => row.installed);
  if (installed.length === 0) return null;
  return (
    <>
      {installed.map((row) => <SignInCard key={row.id} row={row} />)}
    </>
  );
}
