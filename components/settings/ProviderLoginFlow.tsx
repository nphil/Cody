"use client";

import { useState, useEffect, useCallback, useContext, useRef } from "react";
import { useI18n } from "@/lib/i18n";
import { toast } from "@/components/ui/toast";
import { isSafeExternalUrl } from "@/lib/safe-url";
import { formatApiError } from "@/lib/i18n/api-error";
import { ShellContext } from "./shell-context";

/**
 * One provider's sign-in state machine: an SSE stream over
 * `/api/auth/login/<id>` drives the frames below, with a POST to the same
 * route feeding back whatever the user pastes or picks, and a POST to
 * `/api/auth/logout/<id>` for sign-out. Every engine that declares
 * `providerLogins` (lib/harness/types.ts — omp, pi, Claude Code, Codex,
 * each running its OWN login and keeping the credential in its OWN
 * store) is driven through this exact wire shape, so this is the ONE sign-in
 * UI implementation in Cody: the Providers hub's detail drawer
 * (components/settings/providers/ProviderDetail.tsx) and the setup wizard
 * render it unchanged, just with a different `provider` row.
 *
 * Frames: `auth {url, instructions, token}` (browser sign-in; the paste box
 * shows immediately so a redirect URL pasted early is not lost),
 * `device_code {userCode, verificationUri, intervalSeconds, expiresInSeconds}`
 * (no paste box — the user types the code on the provider's site while the
 * engine polls), `prompt_request {message, placeholder, token}`,
 * `select_request {message, options, token}` (kept for an engine whose flow
 * needs a choice, even though none does today), `progress {message}`,
 * `success`, `error {message}`, `cancelled`.
 */

export interface ProviderLoginRow {
  /** The engine's own id for the provider ("anthropic", "openai-codex"). */
  id: string;
  name: string;
  /** Signed in right now, as far as the engine reports it. */
  authenticated: boolean;
  /**
   * "oauth": a browser sign-in whose fallback is pasting the code or the
   * final redirect URL back; "device": a short code typed on the provider's
   * site, nothing to paste.
   */
  kind: "oauth" | "device";
  /** Whether a Sign out control should render at all. */
  canLogout: boolean;
  /** One line of context for the row ("Claude Pro/Max subscription"). */
  hint?: string;
  /** The engine refuses this sign-in over Cody's connection (it asks a typed
   * question first): no Sign in button, a note pointing at the omp terminal. */
  terminalOnly?: boolean;
}

type LoginFlowState =
  | { phase: "idle" }
  | { phase: "connecting" }
  | { phase: "auth"; url: string; instructions: string | null; token: string }
  | { phase: "device_code"; userCode: string; verificationUri: string; intervalSeconds: number | null; expiresInSeconds: number | null }
  | { phase: "prompt"; message: string; placeholder: string | null; token: string; /** The sign-in link an earlier `auth` frame carried (Antigravity sends the link, then asks for the code): kept so it stays readable. */ url: string | null; instructions: string | null }
  | { phase: "select"; message: string; options: { id: string; label: string }[]; token: string }
  | { phase: "progress"; message: string }
  | { phase: "success" }
  | { phase: "error"; message: string };

/** What `POST /api/auth/logout/<id>` answered, in the one shape every sign-out
 * control reads. `notFound` is a stale list (that account is already gone),
 * not a failure; `message` is the server's plain-English reason. */
export type LogoutAnswer =
  | { ok: true; removed: boolean; providerRemoved: boolean; restarted: number; active: number }
  | { ok: false; notFound: boolean; message: string };

/** Make one stored account its provider's Primary; null on success, else the reason in words. */
export async function putPrimaryAccount(loginId: string, accountId: string): Promise<string | null> {
  try {
    const response = await fetch(`/api/auth/primary/${encodeURIComponent(loginId)}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ accountId }),
    });
    if (response.ok) return null;
    const body = await response.json().catch(() => null) as { error?: string; code?: string } | null;
    return body?.error || body?.code ? formatApiError(body) : `HTTP ${response.status}`;
  } catch (failure) {
    return failure instanceof Error ? failure.message : String(failure);
  }
}

/** Provider-wide sign-out when `accountId` is omitted, else one account. */
export async function postLogout(loginId: string, accountId?: string): Promise<LogoutAnswer> {
  try {
    const response = await fetch(
      `/api/auth/logout/${encodeURIComponent(loginId)}`,
      accountId === undefined
        ? { method: "POST" }
        : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ accountId }) },
    );
    const body = await response.json().catch(() => null) as { error?: string; code?: string; removed?: boolean; providerRemoved?: boolean; restarted?: number; active?: number } | null;
    if (!response.ok || body?.error) {
      return {
        ok: false,
        notFound: response.status === 404 && body?.code === "not_found",
        message: body?.error || body?.code ? formatApiError(body ?? {}) : `HTTP ${response.status}`,
      };
    }
    return {
      ok: true,
      removed: body?.removed !== false,
      providerRemoved: body?.providerRemoved === true,
      restarted: body?.restarted ?? 0,
      active: body?.active ?? 0,
    };
  } catch (failure) {
    return { ok: false, notFound: false, message: failure instanceof Error ? failure.message : String(failure) };
  }
}

/** The sentence about chats that are mid-reply, only when there are some. */
export function activeChatNote(active: number, t: (key: string) => string): string | undefined {
  return active > 0 ? t("providerRemoval.activeChat") : undefined;
}

function SectionTitle({ children }: { children: React.ReactNode }) {
  return <div style={{ fontSize: 11, fontWeight: 600, color: "var(--text-dim)", textTransform: "uppercase", letterSpacing: "0.06em", marginBottom: 2 }}>{children}</div>;
}

/**
 * `autoStart`: begin the flow on mount — the panel row's own Sign in button
 * already IS the click, so the expanded detail must not ask for a second one.
 * `compact`: the row above already shows the name and the signed-in state,
 * so the detail drops its own "Subscription · connected" header.
 *
 * Inside the Settings shell a flow in progress registers with the busy
 * context, so closing the dialog or popping the level asks first instead of
 * cutting the SSE off mid sign-in. Outside the shell (the setup wizard)
 * there is no context and nothing to register with.
 */
export function ProviderLoginFlow({ provider, onChanged, autoStart = false, compact = false, engine }: { provider: ProviderLoginRow; onChanged: () => void; autoStart?: boolean; compact?: boolean; engine?: string }) {
  // `?engine=<id>` signs in to a per-chat engine (Antigravity) instead of the active engine.
  const loginUrl = `/api/auth/login/${encodeURIComponent(provider.id)}${engine ? `?engine=${encodeURIComponent(engine)}` : ""}`;
  const { t, tn } = useI18n();
  const [loginState, setLoginState] = useState<LoginFlowState>({ phase: "idle" });
  const [inputValue, setInputValue] = useState("");
  const eventSourceRef = useRef<EventSource | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const busy = useContext(ShellContext)?.busy;

  const isWorking = loginState.phase === "connecting" || loginState.phase === "progress" ||
    loginState.phase === "auth" || loginState.phase === "device_code" ||
    loginState.phase === "prompt" || loginState.phase === "select";

  useEffect(() => {
    if (!busy || !isWorking) return;
    return busy.hold(`Signing in to ${provider.name}`);
  }, [busy, isWorking, provider.name]);

  useEffect(() => {
    if (loginState.phase === "auth" || loginState.phase === "prompt") {
      setTimeout(() => inputRef.current?.focus(), 50);
    }
  }, [loginState.phase]);

  // Reset state when the provider changes.
  useEffect(() => {
    setLoginState({ phase: "idle" });
    setInputValue("");
    eventSourceRef.current?.close();
    eventSourceRef.current = null;
  }, [provider.id]);

  useEffect(() => {
    return () => { eventSourceRef.current?.close(); };
  }, []);

  const handleLogin = useCallback(() => {
    eventSourceRef.current?.close();
    setLoginState({ phase: "connecting" });
    setInputValue("");

    const es = new EventSource(loginUrl);
    eventSourceRef.current = es;

    es.onmessage = (e) => {
      let data: {
        type: string; url?: string; instructions?: string | null;
        token?: string; message?: string; placeholder?: string | null; code?: string;
        userCode?: string; verificationUri?: string; intervalSeconds?: number | null; expiresInSeconds?: number | null;
        options?: { id: string; label: string }[];
      };
      try {
        data = JSON.parse(e.data) as typeof data;
      } catch {
        // Malformed frame: ignore rather than killing the handler.
        return;
      }
      if (data.type === "auth") {
        setLoginState({ phase: "auth", url: data.url!, instructions: data.instructions ?? null, token: data.token! });
        if (isSafeExternalUrl(data.url)) window.open(data.url, "_blank", "noopener,noreferrer");
      } else if (data.type === "device_code") {
        setLoginState({
          phase: "device_code",
          userCode: data.userCode!,
          verificationUri: data.verificationUri!,
          intervalSeconds: data.intervalSeconds ?? null,
          expiresInSeconds: data.expiresInSeconds ?? null,
        });
        if (isSafeExternalUrl(data.verificationUri)) window.open(data.verificationUri, "_blank", "noopener,noreferrer");
      } else if (data.type === "prompt_request") {
        setLoginState((prev) => {
          const carried = prev.phase === "auth" || prev.phase === "prompt" ? prev : null;
          return { phase: "prompt", message: data.message!, placeholder: data.placeholder ?? null, token: data.token!, url: carried?.url ?? null, instructions: carried?.instructions ?? null };
        });
      } else if (data.type === "select_request") {
        setLoginState({ phase: "select", message: data.message!, options: data.options ?? [], token: data.token! });
      } else if (data.type === "progress") {
        setLoginState({ phase: "progress", message: data.message! });
      } else if (data.type === "success") {
        es.close();
        setLoginState({ phase: "success" });
        onChanged();
      } else if (data.type === "error") {
        es.close();
        // omp refused the sign-in over Cody's connection: say what to do, in the user's language.
        setLoginState({ phase: "error", message: data.code === "terminal_only" ? t("providerLogin.terminalOnly", { name: provider.name }) : data.message! });
      } else if (data.type === "cancelled") {
        es.close();
        setLoginState({ phase: "idle" });
      }
    };
    es.onerror = () => {
      es.close();
      setLoginState((prev) => prev.phase === "success" ? prev : { phase: "error", message: t("modelsConfig.connectionLost") });
    };
  }, [loginUrl, onChanged, t, provider.name]);

  const handleLogout = useCallback(async () => {
    const answer = await postLogout(provider.id);
    if (!answer.ok) {
      if (answer.notFound) {
        setLoginState({ phase: "idle" });
        toast.info(t("providerRemoval.alreadyRemoved"), t("providerRemoval.alreadyGoneSignIn"));
        onChanged();
        return;
      }
      // An engine with no non-interactive logout answers 400 `unsupported`
      // with its own words; show those rather than a generic failure.
      setLoginState({ phase: "error", message: answer.message });
      toast.error(t("providerRemoval.disconnectFailed", { name: provider.name }), answer.message);
      return;
    }
    setLoginState({ phase: "idle" });
    if (answer.removed) toast.success(t("providerRemoval.disconnected", { name: provider.name }), activeChatNote(answer.active, t));
    else toast.info(t("providerRemoval.nothingToRemove"), t("providerRemoval.nothingSaved", { name: provider.name }));
    onChanged();
  }, [provider.id, provider.name, onChanged, t]);

  // `allowEmpty`: a prompt can be optional (pi's GitHub Copilot flow asks
  // for an enterprise domain, blank meaning github.com), so an empty answer
  // to a prompt is sent as-is; the paste box under a sign-in URL still
  // needs a value.
  const submitCode = useCallback(async (token: string, code: string, allowEmpty = false) => {
    if (!code.trim() && !allowEmpty) return;
    setLoginState({ phase: "progress", message: t("modelsConfig.verifying") });
    try {
      const res = await fetch(loginUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token, code: code.trim() }),
      });
      if (!res.ok) {
        const d = await res.json().catch(() => ({})) as { error?: string; code?: string };
        setLoginState({ phase: "error", message: d.error || d.code ? formatApiError(d) : t("modelsConfig.serverError", { status: res.status }) });
        return;
      }
      setInputValue("");
      // Success path: the SSE stream will emit "success" and update state.
    } catch (e) {
      setLoginState({ phase: "error", message: e instanceof Error ? e.message : t("modelsConfig.networkError") });
    }
  }, [loginUrl, t]);

  const submitSelection = useCallback(async (token: string, value: string) => {
    setLoginState({ phase: "progress", message: t("modelsConfig.continuing") });
    try {
      const res = await fetch(loginUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token, code: value }),
      });
      if (!res.ok) {
        const d = await res.json().catch(() => ({})) as { error?: string; code?: string };
        setLoginState({ phase: "error", message: d.error || d.code ? formatApiError(d) : t("modelsConfig.serverError", { status: res.status }) });
      }
    } catch (e) {
      setLoginState({ phase: "error", message: e instanceof Error ? e.message : t("modelsConfig.networkError") });
    }
  }, [loginUrl, t]);

  // `handleLogin` is re-created whenever the parent passes a new `onChanged`,
  // so the start effect reads it through a ref and depends on `autoStart`
  // alone: a parent re-render must not restart a sign-in in progress. The
  // cleanup re-arms it so a development-mode simulated remount (which
  // closes the stream in the unmount cleanup above) starts a fresh one.
  const handleLoginRef = useRef(handleLogin);
  handleLoginRef.current = handleLogin;
  const startedRef = useRef(false);
  useEffect(() => {
    if (!autoStart || provider.terminalOnly || startedRef.current) return;
    startedRef.current = true;
    handleLoginRef.current();
    return () => { startedRef.current = false; };
  }, [autoStart, provider.terminalOnly]);

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: compact ? 10 : 16 }}>
      {!compact && (
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
          <SectionTitle>{t("modelsConfig.subscription")}</SectionTitle>
          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <span style={{ width: 7, height: 7, borderRadius: "50%", background: provider.authenticated ? "var(--status-success)" : "var(--border)", display: "inline-block" }} />
            <span style={{ fontSize: 11, color: provider.authenticated ? "var(--status-success)" : "var(--text-dim)" }}>
              {provider.authenticated ? t("modelsConfig.connected") : t("modelsConfig.notConnected")}
            </span>
          </div>
        </div>
      )}

      {/* Status */}
      <div style={{ minHeight: 48 }}>
        {loginState.phase === "idle" && (
          <p style={{ margin: 0, fontSize: 12, color: "var(--text-muted)", lineHeight: 1.5 }}>
            {provider.terminalOnly
              ? t("providerLogin.terminalOnly", { name: provider.name })
              : provider.authenticated ? t("modelsConfig.alreadyConnected") : t("modelsConfig.connectAccount", { name: provider.name })}
          </p>
        )}
        {loginState.phase === "connecting" && (
          <p style={{ margin: 0, fontSize: 12, color: "var(--text-muted)" }}>{t("modelsConfig.openingBrowser")}</p>
        )}
        {loginState.phase === "select" && (
          <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            <p style={{ margin: 0, fontSize: 12, color: "var(--text-muted)", lineHeight: 1.5 }}>
              {loginState.message}
            </p>
            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              {loginState.options.map((option) => (
                <button
                  key={option.id}
                  onClick={() => submitSelection(loginState.token, option.id)}
                  style={{ padding: "6px 9px", background: "var(--bg)", border: "1px solid var(--border)", borderRadius: 5, color: "var(--text)", cursor: "pointer", fontSize: 12, textAlign: "left" }}
                >
                  {option.label}
                </button>
              ))}
            </div>
          </div>
        )}
        {(loginState.phase === "auth" || loginState.phase === "prompt") && (
          <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            <p style={{ margin: 0, fontSize: 12, color: "var(--text-muted)", lineHeight: 1.5, whiteSpace: "pre-wrap" }}>
              {loginState.phase === "auth"
                ? t("modelsConfig.completeSignIn")
                : loginState.message}
            </p>
            {loginState.instructions && (
              <p style={{ margin: 0, fontSize: 11, color: "var(--text-muted)", lineHeight: 1.5 }}>{loginState.instructions}</p>
            )}
            {loginState.url && (
              <p style={{ margin: 0, fontSize: 11, color: "var(--text-dim)", lineHeight: 1.5 }}>
                <a href={loginState.url} target="_blank" rel="noopener noreferrer" style={{ color: "var(--accent)", wordBreak: "break-all" }}>
                  {t("modelsConfig.browserNotOpened")}
                </a>
              </p>
            )}
            <div style={{ display: "flex", gap: 6 }}>
              <input
                ref={inputRef}
                value={inputValue}
                onChange={(e) => setInputValue(e.target.value)}
                onKeyDown={(e) => { if (e.key === "Enter") submitCode(loginState.token, inputValue, loginState.phase === "prompt"); }}
                placeholder={loginState.phase === "auth" ? t("modelsConfig.pasteCodeOrUrl") : (loginState.placeholder ?? t("modelsConfig.enterValue"))}
                style={{ flex: 1, padding: "6px 9px", background: "var(--bg)", border: "1px solid var(--border)", borderRadius: 5, color: "var(--text)", fontSize: 12, outline: "none", fontFamily: "var(--font-mono)", boxSizing: "border-box" }}
              />
              <button
                onClick={() => submitCode(loginState.token, inputValue, loginState.phase === "prompt")}
                disabled={!inputValue.trim() && loginState.phase !== "prompt"}
                style={{ padding: "6px 12px", background: inputValue.trim() || loginState.phase === "prompt" ? "var(--accent)" : "var(--bg-panel)", border: "none", borderRadius: 5, color: inputValue.trim() || loginState.phase === "prompt" ? "var(--on-accent)" : "var(--text-dim)", cursor: inputValue.trim() || loginState.phase === "prompt" ? "pointer" : "not-allowed", fontSize: 12, fontWeight: 600, flexShrink: 0 }}
              >
                {t("modelsConfig.submit")}
              </button>
            </div>
          </div>
        )}
        {loginState.phase === "device_code" && (
          <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            <p style={{ margin: 0, fontSize: 12, color: "var(--text-muted)", lineHeight: 1.5 }}>
              {t("modelsConfig.deviceCodeInstructions")}
            </p>
            <div style={{ padding: "8px 10px", background: "var(--bg)", border: "1px solid var(--border)", borderRadius: 5, color: "var(--text)", fontSize: 16, fontWeight: 700, fontFamily: "var(--font-mono)", letterSpacing: 0, wordBreak: "break-all" }}>
              {loginState.userCode}
            </div>
            <p style={{ margin: 0, fontSize: 11, color: "var(--text-dim)", lineHeight: 1.5 }}>
              <a href={loginState.verificationUri} target="_blank" rel="noopener noreferrer" style={{ color: "var(--accent)", wordBreak: "break-all" }}>
                {loginState.verificationUri}
              </a>
              {loginState.expiresInSeconds ? " " + tn("modelsConfig.expiresInMinutes", Math.ceil(loginState.expiresInSeconds / 60)) : ""}
            </p>
          </div>
        )}
        {loginState.phase === "progress" && (
          <p style={{ margin: 0, fontSize: 12, color: "var(--text-muted)" }}>{loginState.message}</p>
        )}
        {loginState.phase === "success" && (
          <p style={{ margin: 0, fontSize: 12, color: "var(--status-success)" }}>{t("modelsConfig.connectedSuccessfully")}</p>
        )}
        {loginState.phase === "error" && (
          <p style={{ margin: 0, fontSize: 12, color: "var(--status-error)" }}>{loginState.message}</p>
        )}
      </div>

      {/* Actions */}
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        {isWorking ? (
          <button
            onClick={() => { eventSourceRef.current?.close(); setLoginState({ phase: "idle" }); }}
            style={{ padding: "5px 12px", background: "none", border: "1px solid var(--border)", borderRadius: 5, color: "var(--text-muted)", cursor: "pointer", fontSize: 12 }}
          >
            {t("modelsConfig.cancel")}
          </button>
        ) : (
          <>
            {provider.terminalOnly ? null : (
              <button
                onClick={handleLogin}
                style={{ padding: "5px 14px", background: "var(--accent)", border: "none", borderRadius: 5, color: "var(--on-accent)", cursor: "pointer", fontSize: 12, fontWeight: 600 }}
              >
                {provider.authenticated ? t("modelsConfig.relogin") : t("modelsConfig.login")}
              </button>
            )}
            {provider.authenticated && provider.canLogout && (
              <button
                onClick={handleLogout}
                style={{ padding: "5px 12px", background: "none", border: "1px solid color-mix(in srgb, var(--status-error) 30%, transparent)", borderRadius: 5, color: "var(--status-error)", cursor: "pointer", fontSize: 12 }}
              >
                {t("modelsConfig.disconnect")}
              </button>
            )}
          </>
        )}
      </div>
    </div>
  );
}
