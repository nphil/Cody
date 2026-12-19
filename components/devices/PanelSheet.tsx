"use client";

import { X } from "lucide-react";
import { createContext, useCallback, useContext, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useI18n } from "@/lib/i18n";
import { Button } from "./ui";

interface SheetHost {
  /** The element a sheet draws into: the panel itself, so a sheet covers it like the detail sheet does. Null before the first draw and in a static render. */
  readonly element: HTMLElement | null;
  /** A sheet is open: the scrolling column behind it must not be reachable. Returns the release. */
  hold(): () => void;
}

const SheetHostContext = createContext<SheetHost>({ element: null, hold: () => () => undefined });

/** What `PanelShell` needs to host sheets: the context value, the ref for their element, and whether any sheet is open. */
export function useSheetHostState(): { host: SheetHost; attach: (element: HTMLElement | null) => void; held: boolean } {
  const [element, setElement] = useState<HTMLElement | null>(null);
  const [holds, setHolds] = useState(0);
  const hold = useCallback(() => {
    setHolds((count) => count + 1);
    return () => setHolds((count) => count - 1);
  }, []);
  const host = useMemo(() => ({ element, hold }), [element, hold]);
  return { host, attach: setElement, held: holds > 0 };
}

export const SheetHostProvider = SheetHostContext.Provider;

/**
 * A full-panel sheet like the detail sheet: a title, a close button, and a body that scrolls. The caller keeps its own
 * state and live data (the sheet is drawn where it is rendered, only placed over the panel), so what a sheet shows never goes stale.
 * Escape closes it and focus goes back to what opened it.
 */
export function Sheet({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }): React.ReactElement {
  const { t } = useI18n();
  const { element, hold } = useContext(SheetHostContext);
  const titleId = useId();
  const sheet = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const release = hold();
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    sheet.current?.focus({ preventScroll: true });
    return () => {
      release();
      // After the panel has been made reachable again: it was inert while the sheet was open.
      requestAnimationFrame(() => { if (opener?.isConnected) opener.focus({ preventScroll: true }); });
    };
  }, [hold]);
  const body = (
    <div
      ref={sheet}
      className="dv-sheet"
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      tabIndex={-1}
      onKeyDown={(event) => { if (event.key === "Escape") { event.stopPropagation(); onClose(); } }}
    >
      <header className="dv-sheet__head">
        <h3 id={titleId} className="dv-sheet__title">{title}</h3>
        <Button tone="quiet" icon={<X size={18} />} ariaLabel={t("devices.sheet.close")} title={t("devices.sheet.close")} onClick={onClose} />
      </header>
      <div className="dv-sheet__body" style={{ display: "flex", flexDirection: "column", gap: 14 }}>{children}</div>
    </div>
  );
  return element ? createPortal(body, element) : body;
}
