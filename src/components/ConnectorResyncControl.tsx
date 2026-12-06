"use client";

import { useEffect, useRef, useState } from "react";
import type { ConnectorResyncStatus } from "@/lib/connector-resync";
import { RefreshIcon } from "./icons";

export function ConnectorResyncControl({ accountId, label, disabled = false }: { accountId: string; label: string; disabled?: boolean }) {
  const [job, setJob] = useState<ConnectorResyncStatus | null>(null);
  const [requesting, setRequesting] = useState(false);
  const [error, setError] = useState("");
  const mounted = useRef(false);
  const requestInFlight = useRef(false);
  const generation = useRef(0);
  const path = `/api/accounts/${encodeURIComponent(accountId)}/resync`;
  const busy = requesting || !!job?.busy;

  useEffect(() => {
    mounted.current = true;
    const controller = new AbortController();
    const version = generation.current;
    void fetch(path, { cache: "no-store", signal: controller.signal }).then(async response => {
      if (!response.ok) return;
      const data = await response.json();
      if (!controller.signal.aborted && version === generation.current && data.resync && (data.resync.busy || Date.now() - data.resync.startedAt < 120_000)) setJob(data.resync);
    }).catch(() => {});
    return () => { mounted.current = false; controller.abort(); };
  }, [path]);

  useEffect(() => {
    if (!job?.busy) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const response = await fetch(path, { cache: "no-store", signal: AbortSignal.any([controller.signal, AbortSignal.timeout(7000)]) });
        const data = await response.json();
        if (!response.ok || !data.resync) throw new Error();
        if (controller.signal.aborted) return;
        setJob(data.resync);
        if (data.resync.busy) timer = setTimeout(poll, 2000);
      } catch {
        if (controller.signal.aborted) return;
        setJob(null);
        setError("Could not confirm progress. Try resync again to check this connection.");
      }
    };
    timer = setTimeout(poll, 1000);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [path, job?.busy]);

  async function resync() {
    if (requestInFlight.current || busy || disabled) return;
    requestInFlight.current = true; generation.current++;
    setRequesting(true); setError(""); setJob(null);
    try {
      const response = await fetch(path, { method: "POST", signal: AbortSignal.timeout(10_000) });
      const data = await response.json();
      if (!response.ok || !data.resync) throw new Error(data.error || "Could not resync this connection.");
      if (mounted.current) setJob(data.resync);
    } catch (e) {
      if (mounted.current) setError(e instanceof Error && e.name !== "TimeoutError" ? e.message : "Could not confirm progress. Try resync again to check this connection.");
    } finally {
      requestInFlight.current = false;
      if (mounted.current) setRequesting(false);
    }
  }

  return <div className="min-w-0">
    <button type="button" onClick={() => void resync()} disabled={busy || disabled}
      aria-label={`${busy ? "Resyncing" : "Resync"} ${label}`} title={`Refresh only ${label}. Saved history is kept.`}
      className="inline-flex items-center gap-1.5 rounded-lg px-2 py-1 text-xs font-medium text-accent transition-colors hover:bg-accent/10 active:bg-accent/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:cursor-default disabled:opacity-50">
      <span aria-hidden="true"><RefreshIcon className={`h-3.5 w-3.5 shrink-0 ${busy && job?.phase !== "attention" ? "motion-safe:animate-spin" : ""}`} /></span>
      {busy ? job?.phase === "attention" ? "Still reconnecting" : "Resyncing…" : "Resync"}
    </button>
    {(error || job) && <p role={error || job?.phase === "error" ? "alert" : "status"} className={`mt-1 max-w-xs text-xs leading-5 ${error || job?.phase === "error" || job?.phase === "attention" ? "text-amber-700 dark:text-amber-400" : "text-slate-500 dark:text-neutral-400"}`}>{error || job?.message}</p>}
  </div>;
}
