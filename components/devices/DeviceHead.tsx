"use client";

import type { ReactNode } from "react";
import { RowMenu, type MenuItem } from "./RowMenu";

/** One piece of the line under a device's name: "Fastboot", "Ready", "Trusted". */
export interface HeadPart {
  readonly key: string;
  readonly text: string;
  readonly tone?: "good" | "warn";
  readonly icon?: ReactNode;
}

/**
 * The header every device shares (a USB device, a serial port, a Wi-Fi tablet): its icon, its name, one quiet line of facts,
 * and the one ⋯ button that holds everything rare. The name and icon are one button that opens or closes the card when
 * `onToggle` is given, so with several devices only the one in use takes space.
 */
export function DeviceHead({ icon, badge, name, parts, menuLabel, items, expanded, controls, onToggle }: {
  icon: ReactNode;
  /** A small glyph on the icon's corner: how it is connected, when that is not the cable. */
  badge?: ReactNode;
  name: string;
  parts: readonly HeadPart[];
  menuLabel: string;
  items: readonly MenuItem[];
  expanded?: boolean;
  controls?: string;
  onToggle?: () => void;
}): React.ReactElement {
  const face = (
    <>
      <span className="dv-devhead__icon" aria-hidden="true">
        {icon}
        {badge && <span className="dv-devhead__badge">{badge}</span>}
      </span>
      <span className="dv-devhead__text">
        <span className="dv-devhead__name" role="heading" aria-level={3}>{name}</span>
        <span className="dv-devhead__sub">
          {parts.map((part) => (
            <span
              key={part.key}
              className={part.icon ? "dv-devhead__trust" : undefined}
              style={part.tone ? { color: part.tone === "good" ? "var(--status-success)" : "var(--status-warning)" } : undefined}
            >
              {part.icon}
              {part.text}
            </span>
          ))}
        </span>
      </span>
    </>
  );
  return (
    <div className="dv-devhead">
      {onToggle ? (
        <button type="button" className="ui-focus-ring dv-devhead__main" aria-expanded={expanded} aria-controls={controls} onClick={onToggle}>{face}</button>
      ) : (
        <div className="dv-devhead__main" style={{ cursor: "default" }}>{face}</div>
      )}
      <RowMenu label={menuLabel} items={items} />
    </div>
  );
}
