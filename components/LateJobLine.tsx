"use client";

import { useEffect, useState } from "react";
import { Hourglass } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { lateTime, WORTH_SILENCE_MS, type LateJobView } from "@/lib/workers/late-jobs";

/** `Rescue test · 1h 10m · usually 10m · no output for 40m`: a helper's worker job that runs late. */
export function LateJobLine({ job }: { job: LateJobView }) {
  const { t } = useI18n();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 20_000);
    return () => window.clearInterval(timer);
  }, [job]);
  const quietMs = now - job.quietSince;
  const text = [
    job.what,
    lateTime(now - job.startedAt),
    ...(job.usualMs === null ? [] : [t("lateJob.usually", { time: lateTime(job.usualMs) })]),
    ...(quietMs < WORTH_SILENCE_MS ? [] : [t("lateJob.silent", { time: lateTime(quietMs) })]),
  ].join(" · ");
  return (
    <span data-late-job={job.id} title={text} style={{ display: "flex", alignItems: "center", gap: 4, minWidth: 0, maxWidth: "100%", fontSize: 10.5, lineHeight: 1.4, color: "var(--status-warning)" }}>
      <Hourglass size={11} strokeWidth={1.8} aria-hidden style={{ flexShrink: 0 }} />
      <span style={{ minWidth: 0, overflowWrap: "anywhere", textAlign: "left" }}>{text}</span>
    </span>
  );
}
