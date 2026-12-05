"use client";

/**
 * Settings › Providers › Antigravity: how much agy asks before it acts. This is
 * the person's own agy setting (`agentMode` and `toolPermission` in agy's
 * settings.json); picking a level writes only those two keys. A chat's mode
 * picker can still change the mode for that chat.
 */
import { useCallback, useEffect, useState } from "react";
import { useI18n } from "@/lib/i18n";
import { ErrorNote } from "../account-controls";
import { nativeOptionStyle, nativeSelectStyle } from "../primitives";

const ROUTE = "/api/engines/antigravity/approvals";
const LEVELS = ["ask", "accept-edits", "auto", "never"] as const;
type Level = (typeof LEVELS)[number];

export function AntigravityApprovals() {
  const { t } = useI18n();
  const [level, setLevel] = useState<Level | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void fetch(ROUTE, { cache: "no-store" })
      .then((response) => (response.ok ? response.json() : Promise.reject(new Error(`HTTP ${response.status}`))))
      .then((body: { approvals?: Level }) => {
        if (!cancelled && body.approvals && LEVELS.includes(body.approvals)) setLevel(body.approvals);
      })
      .catch((failure) => {
        if (!cancelled) setError(failure instanceof Error ? failure.message : String(failure));
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const change = useCallback(async (next: Level) => {
    setSaving(true);
    setError(null);
    try {
      const response = await fetch(ROUTE, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ approvals: next }) });
      const body = (await response.json().catch(() => null)) as { approvals?: Level; error?: unknown } | null;
      if (!response.ok) throw new Error(typeof body?.error === "string" && body.error ? body.error : `HTTP ${response.status}`);
      setLevel(next);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setSaving(false);
    }
  }, []);

  if (level === null && error === null) return null;
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
      <label style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", fontSize: 12 }}>
        <span style={{ fontWeight: 600 }}>{t("perChat.approvals.label")}</span>
        <select
          className="ui-focus-ring"
          data-testid="antigravity-approvals"
          value={level ?? "auto"}
          disabled={saving || level === null}
          onChange={(event) => void change(event.target.value as Level)}
          style={nativeSelectStyle}
        >
          {LEVELS.map((value) => (
            <option key={value} value={value} style={nativeOptionStyle}>{t(`perChat.approvals.${value}`)}</option>
          ))}
        </select>
      </label>
      <span style={{ fontSize: 11, color: level === "never" ? "var(--status-warning)" : "var(--text-muted)", lineHeight: 1.4 }}>
        {level === "never" ? t("perChat.approvals.neverWarning") : t("perChat.approvals.hint")}
      </span>
      {error && <ErrorNote message={error} />}
    </div>
  );
}
