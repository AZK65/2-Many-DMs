import type { Adapter, AdapterStatus, InboundMessage, InboundReaction, OutboundMedia, OutboundSendContext, SentMessage } from "./types";
import { XAdapter } from "./x";
import { XMautrixAdapter } from "./x-mautrix";
import { MautrixError } from "../x-mautrix-process";
import { withXPinLock, type XPinMemory } from "../x-pin-memory";
import type { XUnlockState } from "../../src/lib/x-unlock-state";

type Unlockable = Adapter & {
  unlockChat(pin: string): Promise<XUnlockState>;
  sendRequest?: XMautrixAdapter["sendRequest"];
};
type BrowserReason = "primary exited" | "startup failed" | "uncertain delivery" | "attachment" |
  "mention" | "quoted reply" | "legacy request" | "edit" | "delete" | "media recovery" | "manual";
const BROWSER_IDLE_MS = 30_000;
const STABLE_MS = 120_000;

/** Only ONE connector owns X at a time. An uncertain send is never retried. */
export class XHybridAdapter implements Adapter {
  onTyping?: Adapter["onTyping"];
  onPeerReceipt?: Adapter["onPeerReceipt"];
  platform = "x" as const;
  private primary: Unlockable;
  private active: Unlockable;
  private fallback?: Unlockable;
  private switching?: Promise<void>;
  private stopped = false;
  private callbacks?: Parameters<Adapter["start"]>;
  private sending = 0;
  private fallbackPending?: BrowserReason;
  private returning?: Promise<boolean>;
  private browserWork = 0;
  private returnAt = 0;
  private retryAt = 0;
  private failures = 0;
  private primarySince = 0;
  private idleWaiters: (() => void)[] = [];
  constructor(private options: { accountId: string; session?: { authToken: string; ct0: string };
    pinMemory?: Pick<XPinMemory, "status" | "restore">;
    primaryFactory?: (onFailure: () => void) => Unlockable;
    primary?: Unlockable; browserFactory?: () => Unlockable }) {
    this.primary = options.primary || this.createPrimary();
    this.active = this.primary;
  }
  private createPrimary(): Unlockable {
    const { accountId, session, primaryFactory } = this.options;
    const onFailure = () => {
      if (this.stopped || this.active !== primary || this.switching) return;
      this.fallbackPending = "primary exited";
      if (!this.sending && !this.returning) void this.useBrowser(undefined, this.fallbackPending).catch(() => {});
    };
    const primary = primaryFactory?.(onFailure) || new XMautrixAdapter({ accountId, session, onFailure });
    return primary;
  }
  private async startConnector(connector: Unlockable) {
    connector.onPeerReceipt = signal => { if (!this.stopped && this.active === connector) this.onPeerReceipt?.(signal); };
    connector.onTyping = update => { if (!this.stopped && this.active === connector) this.onTyping?.(update); };
    await connector.start(...this.callbacks!);
  }
  async start(onMessage: (message: InboundMessage) => Promise<void>, onRead?: (id: string) => Promise<void>, onReaction?: (reaction: InboundReaction) => Promise<void>) {
    this.callbacks = [onMessage, onRead, onReaction];
    try { await this.startConnector(this.primary); }
    catch { await this.useBrowser(undefined, "startup failed"); }
  }
  private deferPrimary() {
    this.failures = Math.min(this.failures + 1, 5);
    this.retryAt = Math.max(this.retryAt, Date.now() + Math.min(900_000, 60_000 * 2 ** (this.failures - 1)));
  }
  private async startBrowser(firstSendChat?: string) {
    const { accountId, session, browserFactory } = this.options;
    this.fallback = browserFactory?.() || new XAdapter({ accountId, session, firstSendChat });
    this.active = this.fallback;
    this.fallbackPending = undefined;
    this.returnAt = Date.now() + BROWSER_IDLE_MS;
    await this.startConnector(this.fallback);
  }
  async useBrowser(firstSendChat?: string, reason: BrowserReason = "manual") {
    if (this.returning) throw new Error("X is reconnecting");
    if (this.switching) return this.switching;
    if (this.stopped || this.active !== this.primary || !this.callbacks) return;
    const transition = (async () => {
      if (this.sending) await new Promise<void>(resolve => this.idleWaiters.push(resolve));
      if (this.stopped) return;
      console.info(`[x] Switching to browser (${reason})`);
      if (Date.now() - this.primarySince >= STABLE_MS) this.failures = 0;
      const sync = this.primary.getStatus().sync;
      this.retryAt = Math.max(this.retryAt, sync?.retryAt || 0, sync?.requests?.retryAt || 0);
      if (reason === "startup failed" || reason === "primary exited" || reason === "uncertain delivery") this.deferPrimary();
      // Wait for process shutdown before opening the saved browser session.
      await this.primary.stop();
      if (!this.stopped) await this.startBrowser(firstSendChat);
    })().finally(() => { if (this.switching === transition) this.switching = undefined; });
    this.switching = transition;
    return transition;
  }
  private canReturn(manual: boolean) {
    const now = Date.now();
    if (this.stopped || !this.options.pinMemory || !this.fallback || this.active !== this.fallback ||
        this.sending || this.browserWork || now < this.retryAt || (!manual && now < this.returnAt)) return false;
    const { state, unlock, sync } = this.fallback.getStatus();
    // Browser startup can still be waiting on the first history scan long
    // after the send page became ready. Stopping cancels that background scan.
    if (this.switching && state !== "ready") return false;
    return state !== "disabled" && state !== "qr" && (!unlock || unlock.state === "unlocked" || unlock.state === "required") &&
      now >= Math.max(sync?.retryAt || 0, sync?.requests?.retryAt || 0);
  }
  primaryRecoveryDue() { return !this.returning && this.canReturn(false); }

  /** Called under the worker's exclusive recovery operation. True means the
   * transport was replaced (including rollback), so resync must not restart
   * it a second time. Neither transition replays a user action. */
  restorePrimary(manual = false): Promise<boolean> {
    if (this.returning) return this.returning;
    const memory = this.options.pinMemory;
    if (!memory || !this.canReturn(manual)) return Promise.resolve(false);
    this.returning = withXPinLock(this.options.accountId, async () => {
      const pin = await memory.status();
      if (!pin.available || !pin.saved || !pin.autoUnlock) {
        // Keep a working browser when the user has not enabled auto-unlock.
        this.returnAt = Date.now() + 300_000;
        return false;
      }
      if (!this.canReturn(manual)) return false;
      try { await this.fallback!.stop(); }
      catch (error) { this.deferPrimary(); throw error; }
      if (this.stopped) return false;
      this.switching = undefined;
      this.fallback = undefined;
      this.fallbackPending = undefined;
      let candidate: Unlockable | undefined;
      try {
        candidate = this.createPrimary();
        this.active = this.primary = candidate;
        await this.startConnector(candidate);
        if (this.stopped) return false;
        if (this.fallbackPending) throw new Error("Primary closed before unlock");
        // Keychain pauses the entry before use. Only a verified unlock rearms it.
        const unlock = candidate.unlockChat.bind(candidate);
        await memory.restore(unlock);
        const live = candidate.getStatus();
        if (!this.stopped && !this.fallbackPending && live.state === "ready" && live.unlock?.state === "unlocked") {
          this.primarySince = Date.now();
          console.info("[x] Primary connector restored");
          return true;
        }
      } catch { /* Log only the transition, never upstream errors or credentials. */ }
      this.deferPrimary();
      await candidate?.stop();
      if (!this.stopped) {
        console.warn("[x] Primary unavailable, reopening browser");
        await this.startBrowser();
      }
      return true;
    }).finally(() => {
      this.returning = undefined;
      if (this.fallbackPending && !this.stopped && this.active === this.primary)
        void this.useBrowser(undefined, this.fallbackPending).catch(() => {});
    });
    return this.returning;
  }
  async unlockChat(pin: string) {
    if (this.returning) throw new Error("X is reconnecting");
    if (this.switching) await this.switching;
    return this.active.unlockChat(pin);
  }
  async send(chat: string, body: string, media?: OutboundMedia, mentions?: string[], reply?: string, context?: OutboundSendContext): Promise<SentMessage> {
    if (this.returning) throw new Error("X is reconnecting");
    if (this.switching && this.active === this.primary) await this.switching;
    const request = context?.inboxCategory === "spam";
    const requiresBrowser = media || mentions?.length || reply;
    if (this.active === this.primary && request && !requiresBrowser && this.primary.sendRequest) {
      // Hold ownership from acceptance through the native send receipt. A
      // thrown error never falls through to a second delivery attempt.
      const sent = await this.duringSend(() => this.primary.sendRequest!(chat, body));
      if (sent !== null) return sent;
    }
    if (this.stopped) throw new Error("X is disconnected");
    const send = () => this.duringSend(() => this.active.send(chat, body, media, mentions, reply, context));
    if (this.active === this.primary && !request && !requiresBrowser) return send();
    return this.browserAction(async () => {
      if (this.active === this.primary)
        await this.useBrowser(chat, media ? "attachment" : mentions?.length ? "mention" : reply ? "quoted reply" : "legacy request");
      if (this.stopped) throw new Error("X is disconnected");
      return send();
    });
  }
  private async browserAction<T>(action: () => Promise<T>): Promise<T> {
    if (this.returning || this.stopped) throw new Error("X is reconnecting");
    this.browserWork++;
    try {
      const result = await action();
      this.returnAt = Date.now() + BROWSER_IDLE_MS;
      return result;
    } catch (error) {
      this.returnAt = Date.now();
      throw error;
    } finally { this.browserWork--; }
  }
  private async duringSend<T>(operation: () => Promise<T>): Promise<T> {
    this.sending++;
    try { return await operation(); }
    catch (error) {
      // No retry here, even for network failures. The worker keeps ambiguous
      // delivery visible so the user can inspect X before another send.
      if (error instanceof MautrixError && error.uncertain) this.fallbackPending = "uncertain delivery";
      throw error;
    } finally {
      this.sending--;
      if (!this.sending) this.idleWaiters.splice(0).forEach(resolve => resolve());
      if (this.fallbackPending && !this.sending) void this.useBrowser(undefined, this.fallbackPending).catch(() => {});
    }
  }
  async resync() {
    if (this.stopped) throw new Error("X is disconnected");
    if (await this.restorePrimary(true)) return;
    if (this.switching) await this.switching;
    if (this.stopped) throw new Error("X is disconnected");
    if (this.active.resync) await this.active.resync();
    else if (this.active.recover) await this.active.recover();
    else throw new Error("Open X connection settings to reconnect");
  }
  refreshRecent(chat: string, context?: OutboundSendContext) { this.active.refreshRecent?.(chat, context); }
  async requestHistory(...args: Parameters<NonNullable<Adapter["requestHistory"]>>) {
    if (this.active === this.primary) return this.active.requestHistory?.(...args);
    return this.browserAction(async () => { await this.active.requestHistory?.(...args); });
  }
  async markRead(...args: Parameters<NonNullable<Adapter["markRead"]>>) { await this.active.markRead?.(...args); }
  async refreshAvatar(...args: Parameters<NonNullable<Adapter["refreshAvatar"]>>) { return this.active.refreshAvatar ? this.active.refreshAvatar(...args) : { source: "unavailable" as const }; }
  async editMessage(...args: Parameters<NonNullable<Adapter["editMessage"]>>) {
    return this.browserAction(async () => {
      await this.useBrowser(undefined, "edit");
      if (this.stopped || !this.active.editMessage) throw new Error("Editing is unavailable");
      await this.active.editMessage(...args);
    });
  }
  async deleteMessage(...args: Parameters<NonNullable<Adapter["deleteMessage"]>>) {
    return this.browserAction(async () => {
      await this.useBrowser(undefined, "delete");
      if (this.stopped || !this.active.deleteMessage) throw new Error("Deleting is unavailable");
      await this.active.deleteMessage(...args);
    });
  }
  async recoverMedia(...args: Parameters<NonNullable<Adapter["recoverMedia"]>>) {
    // The durable archive retries old missing files automatically. That must
    // never shut down a healthy live connector just to launch the browser.
    // Mautrix downloads attachments as history arrives; unresolved files stay
    // queued, and an explicit recovery can still use the browser fallback.
    if (this.active === this.primary && args[2]?.automatic && !this.primary.recoverMedia)
      throw new Error("Attachment recovery deferred while the live X connector is active");
    if (this.active === this.primary && this.active.recoverMedia) return this.active.recoverMedia(...args);
    return this.browserAction(async () => {
      if (!this.active.recoverMedia) await this.useBrowser(undefined, "media recovery");
      if (this.stopped || !this.active.recoverMedia) throw new Error("Attachment recovery is unavailable");
      await this.active.recoverMedia(...args);
    });
  }
  getStatus(): AdapterStatus {
    if (this.returning) return { platform: "x", state: "starting", detail: "Reconnecting to X Chat…" };
    const status = this.active.getStatus();
    return { ...status, ...(this.switching && this.active === this.primary ? { state: "starting" as const } : {}),
      detail: this.active === this.primary ? status.detail : `Using the saved browser connection. ${status.detail || ""}`.trim() };
  }
  async stop() {
    this.stopped = true;
    try { await (this.returning || (this.active === this.primary && this.switching)); }
    finally { await this.active.stop(); }
  }
}
