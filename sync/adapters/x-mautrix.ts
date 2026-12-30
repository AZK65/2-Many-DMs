import type { XMessageChange } from "../message-mutations";
import { xMembershipBody } from "../group-events";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { Adapter, AdapterStatus, InboundMessage, OutboundMedia, OutboundSendContext, SentMessage } from "./types";
import { isXChatPin, type XUnlockState } from "../../src/lib/x-unlock-state";
import { MautrixError, MautrixProcess, type MautrixRPC, type MautrixEvent } from "../x-mautrix-process";
import { xBrowserConversationId, xMautrixConversationId } from "../x-mautrix-pilot";
import { saveMedia, extFromMime } from "../media";
import { isXPlaceholderIdentity, xProfileAvatar } from "../x-contact-identity";
import { xMentions, xMentionsMe } from "../../src/lib/x-mentions";
import { changeXMessage, savedXSequence } from "../x-native-actions";
import { MessageMutationRejected, isNativeXMutationKey } from "../../src/lib/message-mutations";
import { xQuoteId } from "../../src/lib/x-quote";
import { XQuoteIndex, stagedXMedia, type lookupXQuote } from "../x-native-send";

type Job = { cursor: string; recent: boolean; retryAt?: number; attempts?: number; lastMessageAt?: number };
type InboxResult = { cursor?: { cursor_id?: string; graph_snapshot_id?: string; pull_finished?: boolean }; maxSequence?: string; messageCursor?: { max_local_sequence_id?: string; pull_finished?: boolean } };
type HistoryResult = { cursor: string; hasMore: boolean; count: number };
type RequestResult = { cursor: string; hasMore: boolean; count: number; total: number; encryptedDirect?: number; latest?: { conversation: string; timestamp: number }[] };
type Participant = { rest_id?: string; result?: { rest_id?: string; core?: { name?: string; screen_name?: string }; avatar?: { image_url?: string } } };
type Conversation = { conversation_id: string; group_metadata?: { group_name?: string }; participants_results?: Participant[]; group_members_results?: Participant[]; group_admins_results?: Participant[]; group_removed_users?: Participant[] };
function members(conversation?: Conversation): Participant[] {
  return [...(conversation?.participants_results || []), ...(conversation?.group_members_results || []),
    ...(conversation?.group_admins_results || []), ...(conversation?.group_removed_users || [])];
}

export type XChangeHandler = (change: XMessageChange) => Promise<"missing" | "ignored" | "changed">;

export class XRequestNeedsComposer extends Error {}

export class XMautrixAdapter implements Adapter {
  onTyping?: Adapter["onTyping"];
  onPeerReceipt?: Adapter["onPeerReceipt"];
  platform = "x" as const;
  private rpc: MautrixRPC;
  private onMessage?: (message: InboundMessage) => Promise<void>;
  private state: AdapterStatus["state"] = "starting";
  private unlockState: XUnlockState = { state: "required", detail: "Enter your X Chat PIN to unlock messages.", updatedAt: Date.now() };
  private userId = "";
  private nativeSend = false;
  private supportsDirectRoute = false;
  private nativeActions = false;
  private handle = "";
  private quotes = new XQuoteIndex();
  private pendingChanges = new Map<string, XMessageChange>();
  private conversations = new Map<string, Conversation>();
  private jobs = new Map<string, Job>();
  private conversationLoads = new Map<string, Promise<Conversation>>();
  private metadataChecked = new Map<string, number>();
  private async loadConversation(chat: string): Promise<Conversation> {
    const pending = this.conversationLoads.get(chat);
    if (pending) return pending;
    const request = this.rpc.request<Conversation>("conversation", { conversation: xMautrixConversationId(chat) }, 8_000)
      .then(value => {
        if (xBrowserConversationId(value.conversation_id) !== chat) throw new Error("X conversation identity mismatch");
        this.conversations.set(chat, value); return value;
      }).finally(() => { this.conversationLoads.delete(chat); this.metadataChecked.set(chat, Date.now()); });
    this.conversationLoads.set(chat, request);
    return request;
  }
  private completed = new Set<string>();
  private unsupportedEvents = new Map<string, string>();
  private hasUnsupported(chat: string) { return [...this.unsupportedEvents.values()].includes(chat); }
  private savedContacts = new Map<string, { name: string; handle: string; isGroup: boolean; inboxCategory: "general" | "spam" }>();
  private requestsCursor = "";
  private requestsCheckedAt = 0;
  private requestsRetryAt = 0;
  private requestsFailures = 0;
  private requestsError?: string;
  private requestsScanAt = 0;
  private requestsTotal?: number;
  private requestsInFlight?: Promise<void>;
  private requestsOlderInFlight?: Promise<void>;
  private requestsWakePending = false;
  private requestsWakeTimer?: NodeJS.Timeout;
  private requestsWakeAt = 0;
  private requestsWakeNotBefore = 0;
  private requestsLastSignalAt = 0;
  private requestsFailureVersion = 0;
  private requestsTimer?: NodeJS.Timeout;
  private mediaQueue = new Map<string, () => Promise<void>>();
  private mediaActive = new Map<string, Promise<void>>();
  private mediaSaved = new Map<string, string>();
  private mediaFailed = new Set<string>();
  private mediaRepair?: { key: string; download?: Promise<void> };
  private urgent = new Set<string>();
  private recentBusy = false;
  private recentRetryAt = new Map<string, number>();
  private recentTimer?: NodeJS.Timeout;
  private nextRecentAt = 0;
  private requestedHistory = new Set<string>();
  private preferHistory = true;
  private pagesFetched = 0;
  private lastProgressAt = 0;
  private nextHistoryAt = 0;
  private timerAt = 0;
  private lastInboxSequence = "";
  private checkedAt = 0;
  private lastMessageAt = 0;
  private retryAt = 0;
  private rateLimitLevel = 0;
  private inboxBusy = false;
  private inboxRetryAt = 0;
  private historyBusy = false;
  private sendCount = 0;
  private preparingRequests = new Map<string, Promise<boolean>>();
  private repliedAt = new Map<string, number>();
  private stopped = false;
  private timer?: NodeJS.Timeout;
  private inboxTimer?: NodeJS.Timeout;
  private checkpoint: string;
  constructor(private options: { accountId: string; session?: { authToken: string; ct0: string }; onFailure?: () => void;
    rpcFactory?: (event: (event: MautrixEvent) => Promise<void>, exit: () => void) => MautrixRPC; checkpoint?: string;
    onChange?: XChangeHandler; lookupQuote?: typeof lookupXQuote }) {
    this.checkpoint = options.checkpoint || path.join(process.env.DATA_DIR || process.cwd(), ".local/x-mautrix", `${options.accountId.replace(/[^a-zA-Z0-9_-]/g, "_")}.json`);
    const exit = () => { this.state = "disconnected"; if (!this.stopped) options.onFailure?.(); };
    this.rpc = options.rpcFactory?.(event => this.receive(event), exit) || new MautrixProcess(event => this.receive(event), exit);
  }
  private save() {
    fs.mkdirSync(path.dirname(this.checkpoint), { recursive: true, mode: 0o700 });
    fs.writeFileSync(this.checkpoint + ".tmp", JSON.stringify({ version: 1, jobs: [...this.jobs], completed: [...this.completed], unsupportedEvents: [...this.unsupportedEvents], continuation: this.inboxContinuation, sequence: this.lastInboxSequence, pagesFetched: this.pagesFetched, lastProgressAt: this.lastProgressAt, retryAt: this.retryAt, rateLimitLevel: this.rateLimitLevel, requests: { cursor: this.requestsCursor, scanAt: this.requestsScanAt, retryAt: this.requestsRetryAt, failures: this.requestsFailures, error: this.requestsError } }), { mode: 0o600 });
    fs.renameSync(this.checkpoint + ".tmp", this.checkpoint);
  }
  async start(onMessage: (message: InboundMessage) => Promise<void>) {
    this.onMessage = onMessage;
    try { const saved = JSON.parse(fs.readFileSync(this.checkpoint, "utf8")); if (saved.version === 1) { this.jobs = new Map(saved.jobs); this.completed = new Set(saved.completed || []); this.unsupportedEvents = new Map(saved.unsupportedEvents || []); this.inboxContinuation = saved.continuation; this.lastInboxSequence = saved.sequence || ""; this.pagesFetched = saved.pagesFetched || 0; this.lastProgressAt = saved.lastProgressAt || 0; this.retryAt = Number(saved.retryAt) || 0; this.rateLimitLevel = Math.max(0, Math.min(5, Number(saved.rateLimitLevel) || 0)); this.requestsRetryAt = Number(saved.requests?.retryAt) || 0; this.requestsFailures = Math.max(0, Math.min(5, Number(saved.requests?.failures) || 0)); this.requestsError = saved.requests?.error; this.requestsCursor = typeof saved.requests?.cursor === "string" ? saved.requests.cursor : ""; this.requestsScanAt = Number(saved.requests?.scanAt) || 0; } } catch {}
    let cookies: Record<string, string>;
    if (this.options.session) cookies = { auth_token: this.options.session.authToken, ct0: this.options.session.ct0 };
    else if (process.env.X_AUTH_TOKEN && process.env.X_CT0) cookies = { auth_token: process.env.X_AUTH_TOKEN, ct0: process.env.X_CT0 };
    else {
      const values = JSON.parse(fs.readFileSync(path.join(process.cwd(), ".x_auth/cookies.json"), "utf8")) as { name: string; value: string }[];
      cookies = Object.fromEntries(values.map(value => [value.name, value.value]));
    }
    const profile = await this.rpc.request<{ userId: string; handle?: string; nativeSendVersion?: number }>("start", { cookies });
    this.nativeSend = (profile.nativeSendVersion || 0) >= 1;
    this.nativeActions = (profile.nativeSendVersion || 0) >= 2;
    this.supportsDirectRoute = (profile.nativeSendVersion || 0) >= 3;
    this.handle = profile.handle || "";
    if (!/^\d+$/.test(profile.userId)) throw new MautrixError("missing_account_identity", "start");
    this.userId = profile.userId;
    if (!this.options.rpcFactory) {
      const { prisma } = await import("../store");
      const stored = await prisma.conversation.findMany({ where: { platform: "x", accountId: this.options.accountId }, select: { externalId: true, lastMessageAt: true, inboxCategory: true, contact: { select: { name: true, handle: true, isGroup: true } } } });
      for (const c of stored) if (c.externalId) {
        this.savedContacts.set(c.externalId, { ...c.contact, handle: c.contact.handle || c.contact.name, inboxCategory: c.inboxCategory === "spam" ? "spam" : "general" });
        const job = this.jobs.get(c.externalId);
        if (job) job.lastMessageAt = Math.max(job.lastMessageAt || 0, c.lastMessageAt.getTime());
      }
    }
  }
  async unlockChat(pin: string): Promise<XUnlockState> {
    if (!isXChatPin(pin)) throw new Error("Enter your 4-digit X Chat PIN.");
    if (this.unlockState.state === "verifying" || this.unlockState.state === "unlocked") return { ...this.unlockState, pinVerified: false };
    this.unlockState = { state: "verifying", detail: "Checking your PIN and live connection with X…", startedAt: Date.now(), updatedAt: Date.now() };
    try {
      await this.rpc.request("unlock", { pin });
      if (this.stopped) throw new MautrixError("stopped", "unlock");
      this.state = "ready";
      // The bridge has verified the PIN and opened the live socket. A failed
      // history page must not relock that socket or disarm a verified saved PIN.
      this.unlockState = { state: "unlocked", detail: "Connected and ready. Recent chats sync first; older history follows in the background.", updatedAt: Date.now(), pinVerified: true };
      clearInterval(this.inboxTimer);
      this.inboxTimer = setInterval(() => void this.refreshInbox().catch(() => {}), 60_000);
      clearInterval(this.requestsTimer);
      this.requestsTimer = setInterval(() => void this.refreshRequests(false).catch(() => {}), 15_000);
      void this.refreshRequests().catch(() => {});
      // Start the newest inbox immediately without holding the unlock response
      // behind page ingestion. Failed pages keep their cursor for the next poll.
      void this.refreshInbox().catch(() => {});
    } catch (error) {
      this.state = "disconnected";
      const code = error instanceof MautrixError ? error.code : "connector_error";
      this.unlockState = { state: code === "incorrect_pin" ? "rejected" : "error", updatedAt: Date.now(), detail: code === "incorrect_pin" ? "X rejected that PIN. No automatic retry was made." : code === "pin_locked" ? "X has locked PIN recovery. Open X before trying again." : "X could not finish verifying this connection. Your PIN was not retried automatically." };
    }
    return this.unlockState;
  }
  private async receiveChange(event: MautrixEvent) {
    const chat = xBrowserConversationId(event.conversationId || "");
    const sequence = event.sequence;
    const at = new Date(Number(event.timestamp));
    const group = /^g[1-9]\d{0,19}$/.test(chat);
    const direct = /^\d+-\d+$/.test(chat) && chat.split("-").includes(this.userId);
    if (!this.options.onChange || (!group && !direct) || typeof sequence !== "string" ||
        !/^[1-9]\d{0,18}$/.test(sequence) || !(at.getTime() > 0)) return;
    let edit: XMessageChange["edit"] = null;
    if (event.event === "message_edit") {
      if (typeof event.actor !== "string" || !/^\d+$/.test(event.actor) || typeof event.text !== "string" ||
          !event.text.trim() || (direct && !chat.split("-").includes(event.actor))) return;
      edit = { actor: event.actor, direction: event.actor === this.userId ? "out" : "in", text: event.text };
    }
    const key = this.quotes.externalKey(chat, sequence);
    const change = { chat, sequence, key, at, edit };
    const pendingKey = chat + ":" + sequence;
    const prior = this.pendingChanges.get(pendingKey);
    if (prior && (prior.at >= at || !prior.edit)) return;
    const result = await this.options.onChange(change);
    if (result !== "missing" || this.stopped) return;
    const newer = this.pendingChanges.get(pendingKey);
    if (newer && (newer.at >= at || !newer.edit)) return;
    // A newer page can contain an edit before its original message. Keep
    // only the newest change in memory until the exact sequence arrives.
    if (this.pendingChanges.size >= 256) this.pendingChanges.delete(this.pendingChanges.keys().next().value!);
    this.pendingChanges.set(pendingKey, change);
  }
  private async receive(event: MautrixEvent) {
    if (this.stopped) throw new Error("Connector stopped");
    if (event.event === "message_edit" || event.event === "message_delete") return this.receiveChange(event);
    if (event.event === "peer_read") {
      const chat = xBrowserConversationId(event.conversationId || "");
      const pair = chat.split("-");
      if (/^\d+-\d+$/.test(chat) && pair.includes(this.userId) && event.actor !== this.userId &&
          pair.includes(event.actor) && typeof event.through === "string") {
        this.onPeerReceipt?.({ chat, through: event.through });
      }
      return;
    }
    if (event.event === "connection") {
      this.state = event.ready ? "ready" : "starting";
      if (event.ready && this.unlockState.state === "unlocked") {
        this.requestsWakePending = true; this.scheduleRequestsWake();
      }
      return;
    }
    if (event.event === "requests_changed") {
      this.requestsLastSignalAt = Date.now();
      this.requestsWakePending = true;
      this.scheduleRequestsWake();
      return;
    }
    if (event.event === "unsupported") {
      const chat = xBrowserConversationId(event.conversationId || "");
      const sequence = String(event.sequenceId || "");
      if (!chat || !/^\d+$/.test(sequence) || (this.unsupportedEvents.has(sequence) && this.unsupportedEvents.get(sequence) !== chat)) throw new Error("Invalid unsupported X message identity");
      this.unsupportedEvents.set(sequence, chat);
      this.completed.delete(chat);
      this.jobs.set(chat, { ...(this.jobs.get(chat) || { cursor: "", recent: true }), retryAt: Date.now() + 15 * 60_000 });
      // The bridge only acknowledges this event after the retry entry is saved.
      // Never invent message text or mark this conversation's history complete.
      this.save(); this.scheduleHistory();
      return;
    }
    if (event.event === "conversation") {
      const conversation = event.conversation as Conversation;
      const id = xBrowserConversationId(conversation.conversation_id);
      if (!id) throw new Error("Missing conversation identity");
      this.conversations.set(id, { ...this.conversations.get(id), ...conversation });
      if (!this.jobs.has(id) && !this.completed.has(id)) this.jobs.set(id, { cursor: "", recent: true });
      this.scheduleHistory();
      return;
    }
    if (event.event === "typing" || event.event === "join" || event.event === "leave") {
      const m = event.membership;
      const chat = xBrowserConversationId(event.conversationId || m?.conversation_id || "");
      if (!chat) return;
      const conversation = this.conversations.get(chat);
      const name = (id: string) => {
        if (id === this.userId) return "You";
        const core = members(conversation).find(p => (p.rest_id || p.result?.rest_id) === id)?.result?.core;
        return core?.name || core?.screen_name;
      };
      if (event.event === "typing") {
        if (event.actor && event.actor !== this.userId) {
          const group = conversation?.group_metadata || this.savedContacts.get(chat)?.isGroup || /^g/.test(chat);
          this.onTyping?.({ chat, actor: group ? event.actor : chat, name: name(event.actor), active: true });
        }
        return;
      }
      const body = xMembershipBody(m, event.event === "leave", name);
      if (!m.id || !body || !Number.isFinite(Number(m.time)) || Number(m.time) <= 0) return;
      const saved = this.savedContacts.get(chat);
      await this.onMessage!({
        platform: "x", chatExternalId: chat, messageExternalId: `x:membership:${chat}:${m.id}`,
        direction: "in", groupEvent: true, isGroup: true, body, timestamp: new Date(Number(m.time)),
        historical: event.historical, inboxCategory: saved?.inboxCategory,
        contact: { externalKey: `x:${chat}`, name: saved?.name || conversation?.group_metadata?.group_name || "Group chat",
          handle: saved?.handle || "Group" },
      });
      return;
    }
    if (event.event !== "message") return;
    const m = event.message;
    const chat = xBrowserConversationId(m.conversation_id || "");
    const id = event.nativeId as string;
    const timestamp = Number(m.time || m.message_data?.time);
    if (!chat || !id || !Number.isFinite(timestamp) || timestamp <= 0) throw new Error("Invalid native message identity or time");
    const job = this.jobs.get(chat);
    if (job) job.lastMessageAt = Math.max(job.lastMessageAt || 0, timestamp);
    let conversation = this.conversations.get(chat);
    const saved = this.savedContacts.get(chat);
    const senderId = String(m.message_data?.sender_id || "");
    const groupHint = Boolean(conversation?.group_metadata || saved?.isGroup || /^g/.test(chat));
    const findSender = () => members(conversation).find(p => (p.rest_id || p.result?.rest_id) === senderId)?.result;
    // A saved group name is not a participant roster. Fetch missing metadata
    // once per chat, coalescing concurrent messages and pacing unavailable users.
    const unresolvedPeer = !members(conversation).some(p => (p.rest_id || p.result?.rest_id) !== this.userId && p.result?.core);
    if (Date.now() - (this.metadataChecked.get(chat) || 0) >= 60_000 &&
        ((!groupHint && unresolvedPeer && (!saved || isXPlaceholderIdentity(saved.name))) || (groupHint && !findSender()?.core))) {
      try { conversation = await this.loadConversation(chat); }
      catch { /* Missing profile metadata must not discard a verified message. */ }
    }
    const peer = members(conversation).find(p => (p.rest_id || p.result?.rest_id) !== this.userId)?.result;
    const isGroup = Boolean(conversation?.group_metadata || saved?.isGroup || /^g/.test(chat));
    const author = findSender();
    const sender = isGroup && /^\d+$/.test(senderId) ? {
      externalKey: `x:user:${senderId}`, name: author?.core?.name || author?.core?.screen_name || "Member",
      handle: author?.core?.screen_name, avatarUrl: author?.avatar?.image_url,
    } : undefined;
    const name = [saved?.name, conversation?.group_metadata?.group_name, peer?.core?.name, peer?.core?.screen_name]
      .find(value => !isXPlaceholderIdentity(value)) || "X user";
    const handle = [saved?.handle, peer?.core?.screen_name, name].find(value => !isXPlaceholderIdentity(value)) || chat;
    const attachment = event.attachments?.[0] || m.message_data?.attachment;
    const info = attachment?.photo || attachment?.video || attachment?.animated_gif || attachment?.file || attachment?.media;
    // Request polling replays the same events. Reuse only local files that
    // still exist, never the remote URL or the credentials used to fetch it.
    const key = chat + ":" + id;
    const savedUrl = info && this.mediaSaved.get(key);
    const cachedUrl = savedUrl && fs.existsSync(path.join(process.cwd(), "public", savedUrl)) ? savedUrl : null;
    const mediaType = attachment?.photo ? "image" : info?.audio_only ? "audio" : attachment?.video || attachment?.animated_gif ? "video" : "file";
    const message: InboundMessage = { platform: "x", chatExternalId: chat, messageExternalId: `x:${id}`,
      direction: m.message_data?.sender_id === this.userId ? "out" : "in", body: m.message_data?.text || "",
      timestamp: new Date(timestamp), timestampVerified: true, historical: event.historical === true,
      // A request page already in flight can arrive after our send receipt.
      inboxCategory: timestamp <= (this.repliedAt.get(chat) || 0) ? "general"
        : m.trusted === undefined ? saved?.inboxCategory : m.trusted === false ? "spam" : "general", isGroup, sender,
      contact: { externalKey: `x:${chat}`, name, handle, ...(!isGroup ? { avatarUrl: xProfileAvatar(peer?.avatar?.image_url) } : {}) },
      ...(isGroup && xMentionsMe(m.message_data?.text || "", this.handle, m.message_data?.entities?.user_mentions) ? { mentionsMe: true } : {}),
      ...(info ? { media: { type: mediaType, url: cachedUrl, name: info.filename, isGif: Boolean(attachment?.animated_gif) } } : {}),
      ...(m.message_data?.reply_data?.id ? { replyToExternalKey: this.quotes.externalKey(chat, m.message_data.reply_data.id), replyPreview: m.message_data.reply_data.text } : {}),
    };
    await this.onMessage!(message);
    this.savedContacts.set(chat, { name, handle, isGroup, inboxCategory: message.inboxCategory || saved?.inboxCategory || "general" });
    const sequence = String(m.id || "");
    if (typeof m.id === "string") this.quotes.observe(chat, id, sequence);
    const changeKey = chat + ":" + sequence;
    let deleted = false;
    const pending = this.pendingChanges.get(changeKey);
    if (pending && this.options.onChange && typeof m.id === "string") {
      const applied = await this.options.onChange({ ...pending, key: message.messageExternalId });
      if (this.pendingChanges.get(changeKey) === pending) this.pendingChanges.delete(changeKey);
      deleted = applied === "changed" && !pending.edit;
    }
    // Persist the native mapping for both directions. Only outgoing
    // direct messages can produce a visible read receipt.
    if (typeof m.id === "string" && (message.direction === "out" || id !== sequence))
      this.onPeerReceipt?.({ chat, id, sequence });
    if (this.unsupportedEvents.get(sequence) === chat) {
      this.unsupportedEvents.delete(sequence);
      if (!this.hasUnsupported(chat)) {
        const repair = this.jobs.get(chat);
        if (repair) this.jobs.set(chat, { ...repair, retryAt: undefined });
      }
      this.save(); this.scheduleHistory();
    }
    // Attachments must never hold up live-text acknowledgement or a send.
    const target = this.mediaRepair?.key === key ? this.mediaRepair : undefined;
    const keyVersion = m.conversation_key_version || m.message_data?.conversation_key_version;
    // X can supply a legacy DM photo URL alongside a hash even when
    // there is no encrypted XChat media object at that hash.
    const photoUrl = attachment?.photo && typeof info.media_url_https === "string" && !keyVersion && !event.attachmentKeyInfo
      ? info.media_url_https : undefined;
    if (!deleted && (info?.media_hash_key || photoUrl) && (target || (!cachedUrl && !this.mediaActive.has(key) && !this.mediaQueue.has(key) && this.mediaQueue.size < 100))) {
      const download = async () => {
        const result = await this.rpc.request<{ data: string; mime: string }>("media", {
          conversation: xMautrixConversationId(chat),
          ...(photoUrl ? { photoUrl } : { mediaHash: info.media_hash_key, keyVersion, attachmentKeyInfo: event.attachmentKeyInfo }),
        });
        if (this.stopped) throw new Error("X is disconnected");
        const bytes = Buffer.from(result.data, "base64");
        if (!bytes.length || bytes.length > 25 * 1024 * 1024) throw new Error("Invalid attachment size");
        const url = saveMedia(`x_${this.options.accountId}_${id}`, extFromMime(result.mime), bytes);
        await this.onMessage!({ ...message, historical: true, media: { ...message.media!, url } });
        if (this.mediaSaved.size >= 512) this.mediaSaved.delete(this.mediaSaved.keys().next().value!);
        this.mediaSaved.set(key, url);
      };
      if (target) target.download ??= this.startMedia(key, download);
      else {
        this.mediaQueue.set(key, download);
        this.drainMedia();
      }
    }
    this.lastMessageAt = Date.now();
  }
  private startMedia(key: string, task: () => Promise<void>) {
    const active = this.mediaActive.get(key);
    if (active) return active;
    this.mediaQueue.delete(key);
    const download = task();
    this.mediaActive.set(key, download);
    // Retain only identities for retries, never media bytes or attachment keys.
    void download.then(() => this.mediaFailed.delete(key), () => {
      if (this.mediaFailed.size >= 128) this.mediaFailed.delete(this.mediaFailed.values().next().value!);
      this.mediaFailed.add(key);
    }).finally(() => { this.mediaActive.delete(key); this.drainMedia(); });
    return download;
  }
  private drainMedia() {
    if (this.stopped || this.mediaActive.size >= 2) return;
    const next = this.mediaQueue.entries().next().value;
    if (next) this.startMedia(next[0], next[1]);
  }
  async recoverMedia(chat: string, message: string, options?: { automatic?: boolean }) {
    const id = xQuoteId(message);
    const conversation = xMautrixConversationId(chat);
    if (!id || (!/^g[1-9]\d{0,19}$/.test(chat) && (!/^\d+-\d+$/.test(chat) || !chat.split("-").includes(this.userId))))
      throw new Error("Choose a verified X attachment in this chat.");
    if (this.stopped || this.state !== "ready") throw new Error("X is reconnecting");
    const key = chat + ":" + id;
    const active = this.mediaActive.get(key);
    if (active) return active;
    if (this.mediaRepair || this.mediaActive.size >= 3 || this.sendCount || Date.now() < this.retryAt)
      throw new Error("X attachment recovery is busy. Try again later.");
    const queued = this.mediaQueue.get(key);
    if (queued) return this.startMedia(key, queued);
    if (!this.nativeSend) throw new Error("Update the X connector to retry this attachment.");
    // Auto-repair may retry a failed download, but must never page through
    // every legacy attachment in the archive. One manual lookup, one window.
    const sequence = this.quotes.sequence(chat, id);
    if (options?.automatic && (!sequence || !this.mediaFailed.has(key)))
      throw new Error("Attachment recovery deferred until X restores this message.");
    const cursor = sequence && BigInt(sequence) < 9223372036854775807n ? String(BigInt(sequence) + 1n) : "";
    const target: { key: string; download?: Promise<void> } = { key };
    this.mediaRepair = target;
    try {
      await this.rpc.request("history", { conversation, cursor, messageId: id }, 20_000);
      if (!target.download) throw new Error("X did not return that attachment. Try again after history restores.");
      await target.download;
    } catch (error) {
      if (error instanceof MautrixError && error.code === "rate_limited") this.deferRateLimit();
      throw error;
    } finally { this.mediaRepair = undefined; }
  }
  async resync() {
    if (this.stopped || this.state !== "ready" || this.unlockState.state !== "unlocked") throw new Error("Unlock X chats before resyncing");
    const deadline = Date.now() + 30_000;
    while (this.inboxBusy && !this.stopped && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 100));
    if (this.stopped || this.inboxBusy || Date.now() < this.retryAt) throw new Error("X is busy or waiting for the platform");
    await Promise.all([this.refreshInbox(), this.refreshRequests()]);
  }
  /** X pushes a lightweight request-change signal, then we fetch its contents.
   * Coalesce bursts and retain a signal received during a fetch or cooldown. */
  private scheduleRequestsWake() {
    if (this.stopped || this.state !== "ready" || !this.requestsWakePending || this.requestsInFlight) return;
    const due = Math.max(Date.now(), this.requestsRetryAt, this.requestsWakeNotBefore);
    if (this.requestsWakeTimer && this.requestsWakeAt <= due) return;
    clearTimeout(this.requestsWakeTimer);
    this.requestsWakeAt = due;
    this.requestsWakeTimer = setTimeout(() => {
      this.requestsWakeTimer = undefined;
      if (this.stopped || this.state !== "ready" || this.requestsInFlight) return;
      if (Date.now() < this.requestsRetryAt) { this.scheduleRequestsWake(); return; }
      this.requestsWakePending = false;
      this.requestsWakeNotBefore = Date.now() + 1000;
      void this.refreshRequests().catch(() => {
        this.requestsWakePending = true;
      }).finally(() => this.scheduleRequestsWake());
    }, Math.max(0, due - Date.now()));
  }
  /** Newest requests have their own lane; old request pages cannot delay a push. */
  private refreshRequests(forceLatest = true): Promise<void> {
    if (this.stopped || this.state !== "ready") return Promise.resolve();
    const latest = forceLatest || !this.requestsCheckedAt || Date.now() - this.requestsCheckedAt >= 60_000;
    const existing = latest ? this.requestsInFlight : this.requestsOlderInFlight;
    if (existing) return existing;
    if (Date.now() < this.requestsRetryAt) return Promise.reject(new MautrixError(this.requestsError || "connector_error", "requests"));
    if (!latest && !this.requestsCursor) return Promise.resolve();
    const cursor = latest ? "" : this.requestsCursor;
    const failureVersion = this.requestsFailureVersion;
    const request = (async () => {
      try {
        // The bridge acknowledges each message only after durable storage.
        const page = await this.rpc.request<RequestResult>("requests", { cursor, historical: !latest });
        if (this.stopped) return;
        if (!page || typeof page.hasMore !== "boolean" || !Number.isInteger(page.count) || page.count < 0 ||
            (page.hasMore && (!page.cursor || page.cursor === cursor))) throw new Error("X request cursor did not advance");
        if (!this.options.rpcFactory && page.latest?.length) {
          const { reconcileXConversationTime } = await import("../store");
          for (const item of page.latest) {
            const chat = xBrowserConversationId(item.conversation);
            if (!chat || !Number.isFinite(item.timestamp) || item.timestamp <= 0) throw new Error("Invalid X request activity");
            await reconcileXConversationTime(this.options.accountId, chat, item.timestamp);
          }
        }
        if (latest) {
          if (!this.requestsCheckedAt && Number.isInteger(page.encryptedDirect))
            console.log(`[x] ${page.encryptedDirect} encrypted direct chats in the latest ${page.count} requests`);
          this.requestsCheckedAt = Date.now();
          // Do not rewind an older scan every time the latest page is polled.
          if (!this.requestsScanAt || (!this.requestsCursor && Date.now() - this.requestsScanAt >= 15 * 60_000)) {
            this.requestsCursor = page.hasMore ? page.cursor : "";
            this.requestsScanAt = Date.now();
          }
        } else this.requestsCursor = page.hasMore ? page.cursor : "";
        this.requestsTotal = page.total;
        // A concurrent page may have been rate-limited while this one succeeded.
        if (failureVersion === this.requestsFailureVersion) {
          this.requestsRetryAt = 0; this.requestsFailures = 0; this.requestsError = undefined;
        }
        this.save(); this.scheduleHistory();
      } catch (error) {
        this.requestsFailureVersion++;
        this.requestsError = error instanceof MautrixError ? error.code : "connector_error";
        this.requestsFailures = Math.min(5, this.requestsFailures + 1);
        this.requestsRetryAt = Date.now() + Math.min(15 * 60_000, 60_000 * 2 ** (this.requestsFailures - 1));
        this.save();
        throw error;
      }
    })().finally(() => {
      if (latest) this.requestsInFlight = undefined;
      else this.requestsOlderInFlight = undefined;
      this.scheduleRequestsWake();
    });
    if (latest) this.requestsInFlight = request;
    else this.requestsOlderInFlight = request;
    return request;
  }
  private async refreshInbox() {
    if (this.inboxBusy || this.stopped || Date.now() < this.retryAt) return;
    this.inboxBusy = true;
    try {
      // Always check the current inbox on unlock/reconnect. Older inbox pages
      // have a separate continuation and must not hide chats received offline.
      const previous = this.inboxContinuation;
      const result = await this.rpc.request<InboxResult>("inbox", { cursor: this.lastInboxSequence });
      // Only advance a completely ingested page. Deep history never controls
      // the live transport or this incremental recovery checkpoint.
      if (!previous) {
        this.inboxContinuation = this.continuation(result);
        if (!this.inboxContinuation) this.lastInboxSequence = result.messageCursor?.max_local_sequence_id || result.maxSequence || this.lastInboxSequence;
      }
      this.checkedAt = Date.now(); this.save(); this.scheduleHistory();
    } catch (error) { if (error instanceof MautrixError && error.code === "rate_limited") this.deferRateLimit(); throw error; }
    finally { this.inboxBusy = false; this.scheduleHistory(); }
  }
  private inboxContinuation?: InboxResult;
  private deferRateLimit() {
    // Upstream does not expose a reset deadline. Back off progressively rather
    // than treating a one-minute retry as X's promised quota reset.
    this.rateLimitLevel = Math.min(5, this.rateLimitLevel + 1);
    this.retryAt = Math.max(this.retryAt, Date.now() + Math.min(15 * 60_000, 60_000 * 2 ** (this.rateLimitLevel - 1)));
    this.save();
  }
  private continuation(result: InboxResult): InboxResult | undefined {
    return (result.cursor?.cursor_id && result.cursor.pull_finished !== true) || result.messageCursor?.pull_finished === false ? result : undefined;
  }
  private scheduleHistory() {
    this.scheduleRecent();
    if (this.stopped || this.state !== "ready" || this.historyBusy || this.sendCount) return;
    const now = Date.now();
    const availableAt = Math.min(
      this.inboxContinuation && !this.inboxBusy ? Math.max(now, this.inboxRetryAt) : Infinity,
      ...[...this.jobs].filter(([id]) => !this.urgent.has(id)).map(([, job]) => Math.max(now, job.retryAt || 0)));
    if (!Number.isFinite(availableAt)) return;
    // Recent/explicit requests take priority. Bulk history is paced separately,
    // with longer persistent cooldowns when X refuses requests.
    const due = Math.max(availableAt, this.nextHistoryAt, this.retryAt);
    if (this.timer && this.timerAt <= due) return;
    clearTimeout(this.timer);
    this.timerAt = due;
    this.timer = setTimeout(() => { this.timer = undefined; void this.restoreNext().catch(() => {}).finally(() => this.scheduleHistory()); }, Math.max(0, due - now));
  }
  private scheduleRecent() {
    if (this.stopped || this.state !== "ready" || this.recentBusy || this.sendCount || !this.urgent.size) return;
    const due = Math.max(this.retryAt, this.nextRecentAt, Math.min(...[...this.urgent].map(id => this.recentRetryAt.get(id) || 0)));
    clearTimeout(this.recentTimer);
    this.recentTimer = setTimeout(() => {
      this.recentTimer = undefined;
      void this.restoreRecent().finally(() => this.scheduleHistory());
    }, Math.max(0, due - Date.now()));
  }
  /** A single foreground lane: opening a chat never waits on an older page. */
  private async restoreRecent() {
    if (this.stopped || this.state !== "ready" || this.recentBusy || this.sendCount || Date.now() < this.retryAt) return;
    const chat = [...this.urgent].find(id => (this.recentRetryAt.get(id) || 0) <= Date.now());
    if (!chat) return;
    this.recentBusy = true;
    const job = this.jobs.get(chat);
    try {
      const result = await this.rpc.request<HistoryResult>("history", { conversation: xMautrixConversationId(chat), cursor: "" }, 20_000);
      if (this.stopped) return;
      if (result.hasMore && !result.cursor) throw new Error("X history cursor did not advance");
      this.urgent.delete(chat); this.recentRetryAt.delete(chat);
      this.pagesFetched++; this.lastProgressAt = Date.now();
      // Satisfy an outstanding recent check, but never rewind an older cursor
      // or replace progress made by a concurrent background request.
      if (!this.hasUnsupported(chat) && ((job?.recent && this.jobs.get(chat) === job) || (!job && !this.jobs.has(chat) && !this.completed.has(chat)))) {
        this.jobs.delete(chat);
        if (result.hasMore) this.jobs.set(chat, { cursor: result.cursor, recent: false, lastMessageAt: job?.lastMessageAt });
        else this.completed.add(chat);
      }
      this.save();
    } catch (error) {
      this.recentRetryAt.set(chat, Date.now() + 60_000);
      if (error instanceof MautrixError && error.code === "rate_limited") this.deferRateLimit();
    } finally { this.recentBusy = false; this.nextRecentAt = Date.now() + 500; }
  }
  /** One bounded historical page per turn; sends and socket events never await it. */
  async restoreNext() {
    if (this.historyBusy || this.sendCount || this.stopped || this.state !== "ready" || Date.now() < this.retryAt) return;
    this.historyBusy = true;
    this.nextHistoryAt = Date.now() + 3000;
    let active: [string, Job] | undefined;
    try {
      const eligible = [...this.jobs].filter(([id, job]) => !this.urgent.has(id) && (job.retryAt || 0) <= Date.now());
      const requested = eligible.find(([id]) => this.requestedHistory.has(id));
      const recent = eligible.filter(([, job]) => job.recent).sort((a, b) => (b[1].lastMessageAt || 0) - (a[1].lastMessageAt || 0))[0];
      this.nextHistoryAt = Date.now() + (this.rateLimitLevel ? Math.min(15_000, 3000 * (this.rateLimitLevel + 1)) : requested || recent ? 500 : 3000);
      if (!requested && !recent && this.inboxContinuation && !this.inboxBusy && Date.now() >= this.inboxRetryAt && (!this.preferHistory || !eligible.length)) {
        this.inboxBusy = true;
        const last = this.inboxContinuation;
        let result: InboxResult;
        try { result = await this.rpc.request<InboxResult>("inbox", last.cursor?.cursor_id ? { inboxCursor: { cursor_id: last.cursor.cursor_id, graph_snapshot_id: last.cursor.graph_snapshot_id } } : { cursor: last.messageCursor?.max_local_sequence_id }); }
        finally { this.inboxBusy = false; }
        this.inboxContinuation = this.continuation(result);
        if (this.inboxContinuation && JSON.stringify(this.inboxContinuation) === JSON.stringify(last)) throw new Error("X inbox cursor did not advance");
        if (!this.inboxContinuation) this.lastInboxSequence = result.messageCursor?.max_local_sequence_id || result.maxSequence || this.lastInboxSequence;
        this.inboxRetryAt = 0;
        this.preferHistory = true;
      } else {
        active = requested || recent || eligible[0];
        if (!active) return;
        const [id, job] = active;
        const result = await this.rpc.request<HistoryResult>("history", { conversation: xMautrixConversationId(id), cursor: job.cursor });
        if (result.hasMore && (!result.cursor || result.cursor === job.cursor)) throw new Error("X history cursor did not advance");
        this.pagesFetched++;
        this.lastProgressAt = Date.now();
        {
          this.requestedHistory.delete(id);
          // Rotate successful older pages so one long chat cannot monopolize
          // restoration. Discover older chats between deeper history pages.
          this.jobs.delete(id);
          if (this.hasUnsupported(id)) this.jobs.set(id, { ...job, retryAt: Date.now() + 15 * 60_000 });
          else if (result.hasMore) this.jobs.set(id, { cursor: result.cursor, recent: false, lastMessageAt: job.lastMessageAt });
          else this.completed.add(id);
          if (!job.recent) this.preferHistory = false;
        }
      }
      this.save();
    } catch (error) {
      if (active) { const [id, job] = active; this.requestedHistory.delete(id); this.jobs.set(id, { ...job, attempts: (job.attempts || 0) + 1, retryAt: Date.now() + 60_000 }); }
      else this.inboxRetryAt = Date.now() + 60_000;
      if (error instanceof MautrixError && error.code === "rate_limited") this.deferRateLimit();
      this.save();
    } finally { this.historyBusy = false; }
  }
  refreshRecent(chat: string) { this.urgent.add(chat); this.scheduleHistory(); }
  async requestHistory(chat: string) {
    // Move this chat's existing older-history job to the front, preserving
    // its cursor. Opening a chat uses refreshRecent's separate latest window.
    const job = this.jobs.get(chat);
    if (job) { this.requestedHistory.add(chat); this.scheduleHistory(); }
    else if (!this.completed.has(chat)) { this.jobs.set(chat, { cursor: "", recent: true }); this.scheduleHistory(); }
  }
  // Only a saved, account-bound 1:1 chat may use the X composer. Returning
  // undefined keeps older bridges, groups and unknown conversations on their
  // normal path with the existing identity and request checks.
  directRoute(chat: string, request: boolean): Promise<"native" | "composer"> | undefined {
    const saved = this.savedContacts.get(chat);
    if (!this.supportsDirectRoute || !saved || saved.isGroup || !/^[1-9]\d*-[1-9]\d*$/.test(chat)) return;
    const [left, right] = chat.split("-");
    if (left === right || (left !== this.userId && right !== this.userId)) return;
    if (this.stopped || this.state !== "ready") throw new MautrixError("not_ready", "prepare");
    const conversation = xMautrixConversationId(chat);
    const pending = request || saved.inboxCategory === "spam";
    if (pending && this.requestsError === "rate_limited" && this.requestsRetryAt > Date.now())
      throw new MautrixError("rate_limited", "prepare");
    return this.rpc.request<{ conversation: string; native: boolean }>(
      pending ? "requestRoute" : "directRoute", { conversation }, 10_000
    ).then(result => {
      if (result?.conversation !== conversation || typeof result.native !== "boolean")
        throw new MautrixError("invalid_route_confirmation", "prepare");
      return result.native ? "native" : "composer";
    }).catch(error => {
      throw new Error("preparing message failed: " + (error instanceof MautrixError ? error.code : "route unavailable"));
    });
  }
  private async acceptRequest(chat: string, conversation: string) {
    if (this.requestsError === "rate_limited" && this.requestsRetryAt > Date.now())
      throw new MautrixError("rate_limited", "prepare");
    let preparation = this.preparingRequests.get(chat);
    if (!preparation) {
      // Deliberately no body, attachment reference or quote in this RPC.
      preparation = this.rpc.request<{ conversation: string; ready: boolean }>("prepareRequest", { conversation }, 10_000)
        .then(result => {
          if (result?.conversation !== conversation || typeof result.ready !== "boolean")
            throw new MautrixError("invalid_request_confirmation", "prepare");
          return result.ready;
        })
        .catch(error => {
          throw new Error("preparing message failed: " + (error instanceof MautrixError ? error.code : "request unavailable"));
        })
        .finally(() => this.preparingRequests.delete(chat));
      this.preparingRequests.set(chat, preparation);
    }
    if (!await preparation) {
      const saved = this.savedContacts.get(chat);
      const reason = "X could not confirm an encrypted chat for this request. Open the request in X. Nothing was sent.";
      // Only a matching, body-free preparation response for a known direct
      // request can hand off. No dispatch RPC or upload has taken place.
      if (saved?.inboxCategory === "spam" && !saved.isGroup && /^[1-9]\d*-[1-9]\d*$/.test(chat))
        throw new XRequestNeedsComposer(reason);
      throw new Error(reason);
    }
  }
  async sendRequest(chat: string, body: string, media?: OutboundMedia, mentions?: string[], reply?: string) {
    return this.dispatch(chat, body, media, mentions, reply, true);
  }
  async send(chat: string, body: string, media?: OutboundMedia, mentions?: string[], reply?: string, context?: OutboundSendContext) {
    if (context?.inboxCategory === "spam") throw new MautrixError("unsupported", "prepare");
    return this.dispatch(chat, body, media, mentions, reply, false);
  }
  private async dispatch(chat: string, body: string, media: OutboundMedia | undefined, mentions: string[] | undefined,
    reply: string | undefined, request: boolean): Promise<SentMessage> {
    if (this.stopped || this.state !== "ready") throw new MautrixError("not_ready", "prepare");
    if (!body.trim() && !media) throw new MautrixError("empty_message", "prepare");
    const tags = xMentions(body);
    if ((tags.length || mentions?.length) && !this.nativeActions)
      throw new Error("Update the X connector to send native mentions.");
    const conversation = xMautrixConversationId(chat);
    const group = /^g[1-9]\d{0,19}$/.test(chat);
    const [left, right] = conversation.split(":");
    if (!group && (!/^[1-9]\d*:[1-9]\d*$/.test(conversation) || (request && left === right) || ![left, right].includes(this.userId)))
      throw new MautrixError("invalid_request_identity", "prepare");
    if ((media || reply || (request && group)) && !this.nativeSend)
      throw new Error("Rebuild the X connector to send attachments, quoted replies or group requests.");
    this.sendCount++;
    try {
      // The composer sends handles inline. If another client supplied user
      // IDs, require each ID to resolve to a handle in this exact conversation.
      if (mentions?.length) {
        const handles = new Set(tags.map(tag => tag.handle));
        let roster = this.conversations.get(chat);
        for (const mention of mentions) {
          if (handles.has(mention.replace(/^@/, "").toLowerCase())) continue;
          const id = /^(?:x:user:)?(\d+)$/.exec(mention)?.[1];
          if (id && handles.size) {
            roster ??= await this.loadConversation(chat);
            const matches = (p: Participant) => (p.rest_id || p.result?.rest_id) === id;
            const name = members(roster).find(matches)?.result?.core?.screen_name;
            if (name && !roster.group_removed_users?.some(matches) && handles.has(name.toLowerCase())) continue;
          }
          throw new Error("Choose the X member again and keep their @handle in the message.");
        }
      }
      // Validate the local inputs before accepting a request on the user's behalf.
      const upload = media && await stagedXMedia(media);
      const quote = reply && await this.quotes.prepare(this.options.accountId, this.userId, chat, reply, this.options.lookupQuote);
      if (this.stopped || this.state !== "ready") throw new MautrixError("not_ready", "prepare");
      if (request) await this.acceptRequest(chat, conversation);
      if (this.stopped || this.state !== "ready") throw new MautrixError("not_ready", "prepare");
      const messageId = randomUUID();
      // A separate method prevents an older bridge ignoring unknown JSON fields
      // and silently sending the caption as a standalone text message.
      const rich = Boolean(upload || quote || tags.length);
      const result = await this.rpc.request<{ messageId: string; timestamp: string; sequenceId?: string }>(
        rich ? "sendRich" : "send", { conversation, text: body, messageId,
          ...(tags.length && { mentions: tags.map(({ start, end }) => ({ start, end })) }),
          ...(upload && { media: upload }), ...(quote && { reply: quote }) });
      const timestamp = new Date(Number(result?.timestamp));
      if (!result?.messageId || (rich && result.messageId !== messageId) || !Number.isFinite(timestamp.getTime()) || timestamp.getTime() <= 0)
        throw new MautrixError("missing_receipt", "send", true);
      if (result.sequenceId) {
        this.quotes.observe(chat, result.messageId, result.sequenceId);
        this.onPeerReceipt?.({ chat, id: result.messageId, sequence: result.sequenceId });
      }
      if (request) {
        this.repliedAt.set(chat, timestamp.getTime());
        const saved = this.savedContacts.get(chat);
        if (saved) saved.inboxCategory = "general";
      }
      return { messageExternalId: "x:" + result.messageId, timestamp: timestamp.toISOString() };
    } finally { this.sendCount--; this.scheduleHistory(); }
  }
  async editMessage(chat: string, key: string, text: string, context?: { expectedBody: string }) {
    return this.mutate("edit", chat, key, context?.expectedBody, text);
  }
  async deleteMessage(chat: string, key: string, context?: { expectedBody: string }) {
    return this.mutate("delete", chat, key, context?.expectedBody);
  }
  private async mutate(action: "edit" | "delete", chat: string, key: string, expected?: string, text?: string) {
    const id = xQuoteId(key);
    if (!this.nativeActions) throw new MessageMutationRejected("Update the X connector to edit or delete messages.");
    if (this.stopped || this.state !== "ready") throw new MessageMutationRejected("X is reconnecting. Nothing was changed.");
    if (!id || !isNativeXMutationKey(key) || typeof expected !== "string" ||
        (!/^g[1-9]\d{0,19}$/.test(chat) && (!/^\d+-\d+$/.test(chat) || !chat.split("-").includes(this.userId))) ||
        (action === "edit" && (!text?.trim() || text === expected || text.length > 10000))) {
      throw new MessageMutationRejected("Select a verified outgoing X message and check your change.");
    }
    this.sendCount++;
    try {
      const sequence = this.quotes.sequence(chat, id) || (!this.options.rpcFactory
        ? await savedXSequence(this.options.accountId, chat, key).catch(() => undefined) : undefined);
      if (this.stopped || this.state !== "ready") throw new MessageMutationRejected("X is reconnecting. Nothing was changed.");
      const confirmed = await changeXMessage(this.rpc, action, {
        messageId: randomUUID(), conversation: xMautrixConversationId(chat), target: { id, sequence, expected },
        ...(text && { text, mentions: xMentions(text).map(({ start, end }) => ({ start, end })) }),
      });
      this.quotes.observe(chat, id, confirmed);
      this.onPeerReceipt?.({ chat, id, sequence: confirmed });
    } finally { this.sendCount--; this.scheduleHistory(); }
  }
  getStatus(): AdapterStatus {
    return { platform: "x", state: this.state, unlock: this.unlockState, detail: "X Chat · Mautrix connector",
      sync: { xNativeReplies: this.nativeSend, lastCheckedAt: this.checkedAt || undefined, lastMessageAt: this.lastMessageAt || undefined, pendingChats: this.jobs.size,
        requests: { lastSignalAt: this.requestsLastSignalAt || undefined, lastCheckedAt: this.requestsCheckedAt || undefined, retryAt: this.requestsRetryAt || undefined, error: this.requestsError, total: this.requestsTotal, restoring: Boolean(this.requestsCursor) },
        history: this.checkedAt ? { recentReady: this.completed.size + [...this.jobs.values()].filter(j => !j.recent).length,
          recentPending: [...this.jobs.values()].filter(j => j.recent).length,
          olderPending: [...this.jobs.values()].filter(j => !j.recent).length,
          completed: this.completed.size, discovering: Boolean(this.inboxContinuation), pagesFetched: this.pagesFetched,
          lastProgressAt: this.lastProgressAt || undefined } : undefined,
        blockedChats: [...this.jobs.values()].filter(j => (j.retryAt || 0) > Date.now()).length, retryAt: this.retryAt || undefined, retryReason: this.retryAt > Date.now() ? "rate_limited" : undefined,
        chats: [...this.jobs].map(([externalId, job]) => ({ externalId, phase: job.recent ? "recent" : "older", state: job.retryAt && job.retryAt > Date.now() ? "blocked" : "queued", retryAt: job.retryAt })) } };
  }
  async stop() { this.stopped = true; this.state = "disconnected"; this.mediaQueue.clear(); this.mediaSaved.clear(); this.mediaFailed.clear(); this.pendingChanges.clear(); clearTimeout(this.timer); clearTimeout(this.recentTimer); clearInterval(this.inboxTimer); clearInterval(this.requestsTimer); clearTimeout(this.requestsWakeTimer); await this.rpc.stop(); }
}
