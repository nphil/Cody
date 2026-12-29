import type { Metadata } from "next";
import { headers } from "next/headers";
import { EmbedChat } from "@/components/embed/EmbedChat";
import { EmbedRefused, EmbedSignIn } from "@/components/embed/EmbedGate";
import { appPanelOrigin } from "@/lib/app-panels";
import { getUserForCredentials, isAuthRequired } from "@/lib/auth/guard";
import { chatPanel } from "@/lib/embed-chats-store";

/**
 * Cody's chat for another of the owner's apps to frame: `/embed/chat?app=<panel id>`.
 * proxy.ts lets only that panel's origin frame it, and does not send a
 * signed-out visitor to /login from here: a frame gets a sign-in button instead.
 */
export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Cody", robots: { index: false, follow: false } };

export default async function EmbedChatPage({ searchParams }: { searchParams: Promise<{ app?: string | string[] }> }) {
  const { app } = await searchParams;
  const panel = typeof app === "string" ? chatPanel(app) : null;
  const origin = panel ? appPanelOrigin(panel.url) : null;
  if (!panel || !origin) return <EmbedRefused />;
  const request = await headers();
  if (isAuthRequired() && !getUserForCredentials(request.get("cookie"), request.get("authorization"))) {
    return <EmbedSignIn crossSite={request.get("sec-fetch-site") === "cross-site"} />;
  }
  return <EmbedChat app={panel.id} name={panel.name} origin={origin} />;
}
