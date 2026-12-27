"use client";

import { useEffect, useRef, useState } from "react";
import { usePageWake } from "@/hooks/usePageWake";
import { openLiveStream, type LiveStream } from "@/lib/live-stream";
import type { DisplayBusEvent, DisplayRequestV1 } from "@/lib/display/types";

/**
 * The chat's display request, and `onRequest` for each one that arrives. `live`
 * is false for the current request a new connection is greeted with: old, or
 * published while this page slept or showed another chat.
 */
export function useDisplayRequests(sessionId: string | null, onRequest: (request: DisplayRequestV1, live: boolean) => void): DisplayRequestV1 | null {
  const [request, setRequest] = useState<DisplayRequestV1 | null>(null);
  const handler = useRef(onRequest);
  handler.current = onRequest;
  const streamRef = useRef<LiveStream | null>(null);

  useEffect(() => {
    setRequest(null);
    if (!sessionId) return;
    // No silence limit: the bus is quiet until the agent publishes something.
    const stream = openLiveStream({
      url: `/api/agent/${encodeURIComponent(sessionId)}/display/events`,
      onMessage: (message) => {
        try {
          const event = JSON.parse(message.data) as DisplayBusEvent;
          if ((event.type !== "snapshot" && event.type !== "request") || !("request" in event)) return;
          setRequest(event.request);
          if (event.request) handler.current(event.request, event.type === "request");
        } catch { /* malformed/reconnect frames are ignored */ }
      },
    });
    streamRef.current = stream;
    return () => {
      stream.close();
      if (streamRef.current === stream) streamRef.current = null;
    };
  }, [sessionId]);

  // A page that slept holds this stream open on paper only. A new connection
  // is greeted with the current request (a snapshot, so not live: waking never
  // opens the panel over the chat).
  usePageWake(() => streamRef.current?.reopen());

  return request;
}
