import { invalidateSettingsRoutes } from "@/hooks/useSettingsData";
import { refreshEngineInfo } from "@/lib/engine-capabilities";
import { PER_CHAT_ROUTE } from "./per-chat-engines";

/**
 * An install, sign-in, removal or model refresh just finished: re-read the
 * Settings rows AND the composer's engine picker snapshot, so a chat that is
 * already open offers the change without a reload.
 */
export function perChatChanged(): void {
  invalidateSettingsRoutes(PER_CHAT_ROUTE);
  void refreshEngineInfo();
}
