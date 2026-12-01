import type { Adapter } from "./adapters/types";
import type { ConnectorResyncStatus } from "../src/lib/connector-resync";
import { ConnectorOperations } from "./connector-operations";

function resyncFailure(error: unknown): string {
  const failure = error as { code?: string; errorMessage?: string; message?: string } | null;
  const reason = `${failure?.code || ""} ${failure?.errorMessage || ""} ${failure?.message || ""}`;
  // Show actionable categories, never raw transport errors or account details.
  if (/\b(?:EHOSTUNREACH|ENETUNREACH|ENETDOWN|ETIMEDOUT|ECONNREFUSED|ECONNRESET)\b/.test(reason)) {
    return "The platform could not be reached. Check your network or VPN, then try resync again. Saved messages are kept.";
  }
  if (/AUTH_KEY_(?:DUPLICATED|UNREGISTERED|INVALID)|SESSION_(?:REVOKED|EXPIRED)/.test(reason)) {
    return "This session is no longer valid. Open this account’s connection settings to reconnect. Saved messages are kept.";
  }
  if (/\b(?:ENOSPC|EDQUOT)\b/.test(reason)) {
    return "There is not enough disk space to save synced messages. Free some space, then try resync again.";
  }
  return "Resync failed. Check this account’s connection settings and try again.";
}

export class ResyncError extends Error {
  constructor(message: string, readonly status = 409) { super(message); }
}

/** A manual refresh owns one existing transport. Never reload all accounts. */
export class ConnectorResync {
  private jobs = new Map<string, { adapter: Adapter; status: ConnectorResyncStatus; settled: boolean }>();
  constructor(private adapters: Map<string, Adapter>, private operations: ConnectorOperations<Adapter>, private now = Date.now) {}

  get(accountId: string): ConnectorResyncStatus | null {
    const job = this.jobs.get(accountId);
    if (!job) return null;
    const s = job.status;
    if (!s.busy) return { ...s };
    if (this.adapters.get(accountId) !== job.adapter) {
      return { ...s, phase: "attention", busy: false, message: "This connection changed. Check its current status before resyncing." };
    }
    if (job.settled) {
      const live = job.adapter.getStatus();
      if ((live.sync?.retryAt || 0) > this.now()) {
        Object.assign(s, { phase: "attention", busy: false, message: "The platform asked us to wait. Sync will retry automatically after its cooldown." });
      } else if (live.unlock && live.unlock.state !== "unlocked") {
        Object.assign(s, { phase: "attention", busy: false, message: "Open this account’s connection settings to unlock chats." });
      } else if (live.state === "ready") {
        Object.assign(s, { phase: "ready", busy: false, message: "Connection refreshed. Older history continues in the background." });
      } else if (live.state === "qr" || live.state === "disabled" || live.state === "disconnected") {
        Object.assign(s, { phase: "attention", busy: false, message: "This account needs attention. Open its connection settings to finish reconnecting." });
      }
    }
    if (s.busy && this.now() - s.startedAt >= 90_000) {
      s.phase = "attention";
      s.message = "This connection is taking longer than expected. Check its connection settings; other connectors are unaffected.";
      // An observer timeout must not release a still-running transport operation.
      s.busy = !job.settled;
    }
    return { ...s };
  }

  start(accountId: string): ConnectorResyncStatus {
    if (!accountId) throw new ResyncError("Choose a specific account to resync.", 400);
    const adapter = this.adapters.get(accountId);
    if (!adapter) throw new ResyncError("This account is not running. Open its connection settings to connect it.", 404);
    const current = this.get(accountId);
    if (current?.busy) return current;
    const live = adapter.getStatus();
    if ((live.sync?.retryAt || 0) > this.now()) throw new ResyncError("The platform asked us to wait. Sync will retry automatically after its cooldown.");
    if (live.state === "qr" || live.state === "disabled" || (live.unlock && live.unlock.state !== "unlocked")) {
      throw new ResyncError("Open this account’s connection settings to finish linking or unlock chats.");
    }
    if (!adapter.resync && !adapter.recover) throw new ResyncError("Resync is unavailable for this connection. Open its connection settings.");
    if (!this.operations.canRecover(adapter)) throw new ResyncError("This account is sending or reconnecting. Wait for that operation to finish, then resync.");
    if (current && this.now() - current.startedAt < 15_000) throw new ResyncError("This account was just refreshed. Wait a few seconds before resyncing again.");
    const job = { adapter, settled: false, status: { accountId, phase: "running" as ConnectorResyncStatus["phase"], busy: true, startedAt: this.now(), message: "Refreshing this connection… Saved messages remain available." } };
    this.jobs.set(accountId, job);
    // Only a ready soft refresh is safe alongside sends. A disconnected
    // adapter may need to reopen its socket even when it implements resync.
    const kind = adapter.resync && adapter.resyncKeepsConnection && live.state === "ready" ? "refresh" : "recover";
    const operation = this.operations.runLifecycle(adapter, kind, () => adapter.resync ? adapter.resync() : adapter.recover!());
    void operation.then(() => { job.settled = true; this.get(accountId); }, (error: unknown) => {
      job.settled = true;
      Object.assign(job.status, { phase: "error", busy: false, message: resyncFailure(error) });
    });
    return { ...job.status };
  }
}
