"use client";

import { useRef, useState, type CSSProperties } from "react";
import { Check, ShieldQuestion, X } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import type { ApprovalCard } from "@/lib/approvals/card";

/**
 * A one-tap approval an agent's guard asked for (lib/approvals), today a force-push: the question as the guard
 * worded it, what it touches, and two buttons. No codes, no Face ID. Allow lets that ONE action happen; the next
 * one asks again.
 *
 * Like the device trust card, neither button carries `data-input-choice`: the dock focuses and number/Enter-activates
 * the first such element, and a stray key must never allow a force-push. Both are plain tab stops.
 */

const buttonBase: CSSProperties = {
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  gap: 8,
  flex: "1 1 120px",
  minWidth: 0,
  minHeight: 48,
  padding: "8px 12px",
  borderRadius: "var(--radius-control)",
  fontSize: 13,
  fontWeight: 600,
  fontFamily: "inherit",
  overflowWrap: "anywhere",
};

export function OneTapApprovalCard({ request, onRespond }: { request: ApprovalCard; onRespond: (approved: boolean) => void }) {
  const { t } = useI18n();
  // One click is all this card ever sends. The REF is the latch, not the state: clicks dispatched inside one task all
  // read the pre-render state, and `disabled` only reaches the DOM after React commits.
  const answeredRef = useRef(false);
  const [answered, setAnswered] = useState(false);

  const answer = (approved: boolean) => {
    if (answeredRef.current) return;
    answeredRef.current = true;
    setAnswered(true);
    onRespond(approved);
  };

  return (
    <div
      role="group"
      aria-label={request.title}
      className="chat-block-in"
      style={{
        marginBottom: 0,
        padding: "10px 12px",
        border: "1px solid color-mix(in srgb, var(--status-warning) 45%, var(--border))",
        borderRadius: "var(--radius-card)",
        background: "color-mix(in srgb, var(--status-warning) 6%, var(--bg-panel))",
        boxShadow: "var(--shadow-card)",
        minWidth: 0,
      }}
    >
      <div style={{ display: "flex", alignItems: "flex-start", gap: 8 }}>
        <ShieldQuestion aria-hidden size={16} style={{ flexShrink: 0, marginTop: 2, color: "var(--status-warning)" }} />
        <h3 style={{ margin: 0, minWidth: 0, color: "var(--text)", fontSize: 14, fontWeight: 700, lineHeight: 1.4, overflowWrap: "anywhere" }}>
          {request.title}
        </h3>
      </div>

      {request.detail && (
        <p data-testid="approval-detail" style={{ margin: "6px 0 0", color: "var(--text-muted)", fontSize: 13, lineHeight: 1.5, whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
          {request.detail}
        </p>
      )}
      <p style={{ margin: "6px 0 0", color: "var(--text-dim)", fontSize: 12, lineHeight: 1.5 }}>{t("approval.once")}</p>

      <div style={{ display: "flex", flexWrap: "wrap", gap: 8, marginTop: 10 }}>
        <button
          type="button"
          onClick={() => answer(true)}
          disabled={answered}
          style={{ ...buttonBase, border: "1px solid var(--accent)", background: "var(--accent)", color: "var(--on-accent)", cursor: answered ? "default" : "pointer", opacity: answered ? 0.6 : 1 }}
        >
          <Check aria-hidden size={15} style={{ flexShrink: 0 }} />
          {t("approval.allow")}
        </button>
        <button
          type="button"
          onClick={() => answer(false)}
          disabled={answered}
          style={{ ...buttonBase, border: "1px solid var(--border)", background: "var(--bg)", color: "var(--text)", cursor: answered ? "default" : "pointer", opacity: answered ? 0.6 : 1 }}
        >
          <X aria-hidden size={15} style={{ flexShrink: 0 }} />
          {t("approval.deny")}
        </button>
      </div>

      {answered && (
        <div role="status" style={{ marginTop: 8, color: "var(--text-dim)", fontSize: 11 }}>
          {t("approval.sending")}
        </div>
      )}
    </div>
  );
}
