import fs from "node:fs";
import { xMembershipBody } from "../group-events";
import path from "node:path";
import { extFromMime, saveMedia, MAX_BYTES } from "../media";
import { existingAvatar, saveAvatarFromUrl } from "../avatars";
import type {
  Adapter,
  AdapterStatus,
  InboundMessage,
  MediaType,
  OutboundMedia,
  SentMessage,
  InboundReaction,
} from "./types";

/* Browser-free X *classic* DMs via the private 1.1 dm API, authed with the
   auth_token + ct0 cookies the extension/login already capture. No Chromium, so
   it's cheap to run many accounts. NOTE: this reads classic Twitter DMs, NOT the
   E2E-encrypted XChat product (/i/chat) — that still needs the browser driver.
   Select with X_DRIVER=api. */
/* eslint-disable @typescript-eslint/no-explicit-any */

// Public web-app bearer token (shipped in x.com's JS — not a secret).
const BEARER =
  "Bearer AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs%3D1Zv7ttfk8LF81IUq16cHjhLTvJu4FA33AGWWjCpTnA";

const AUTH_FILE = path.join(process.cwd(), ".x_auth", "cookies.json");

function loadAuth(): { authToken: string; ct0: string } | null {
  let authToken = process.env.X_AUTH_TOKEN || "";
  let ct0 = process.env.X_CT0 || "";
  if ((!authToken || !ct0) && fs.existsSync(AUTH_FILE)) {
    try {
      const arr = JSON.parse(fs.readFileSync(AUTH_FILE, "utf8")) as any[];
      for (const c of arr) {
        if (c.name === "auth_token") authToken = authToken || c.value;
        if (c.name === "ct0") ct0 = ct0 || c.value;
      }
    } catch {
      /* ignore */
    }
  }
  if (authToken && ct0) return { authToken, ct0 };
  return null;
}

const API = "https://x.com/i/api/1.1";

// X's fixed DM reaction set, for payloads that send a key instead of an emoji.
const X_REACTION_EMOJI: Record<string, string> = {
  funny: "\u{1F602}",
  surprised: "\u{1F62E}",
  sad: "\u{1F622}",
  like: "\u2764\uFE0F",
  excited: "\u{1F525}",
  agree: "\u{1F44D}",
  disagree: "\u{1F44E}",
};

interface XApiOpts {
  proxyUrl?: string;
  auth?: { authToken: string; ct0: string }; // per-account cookies (else env/file)
}

export class XApiAdapter implements Adapter {
  platform = "x" as const;
  private state: AdapterStatus["state"] = "starting";
  private detail?: string;
  private auth?: { authToken: string; ct0: string };
  private myId = "";
  private cursor?: string;
  private timer?: ReturnType<typeof setInterval>;
  private onMessage?: (m: InboundMessage) => Promise<void>;
  private onReaction?: (r: InboundReaction) => Promise<void>;
  private busy = false;
  private recoveryPromise?: Promise<void>;
  // Last seen message id per conversation, for mark_read.
  private lastEvent = new Map<string, string>();

  private optAuth?: { authToken: string; ct0: string };
  constructor(opts: XApiOpts = {}) {
    this.optAuth = opts.auth;
    // TODO(proxy): per-account proxy needs an undici ProxyAgent dispatcher on
    // fetch (global fetch ignores `agent`). Omitted for now.
  }

  getStatus(): AdapterStatus {
    return { platform: "x", state: this.state, detail: this.detail };
  }

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    const a = this.auth!;
    return {
      authorization: BEARER,
      "x-csrf-token": a.ct0,
      "x-twitter-auth-type": "OAuth2Session",
      "x-twitter-active-user": "yes",
      "x-twitter-client-language": "en",
      cookie: `auth_token=${a.authToken}; ct0=${a.ct0}`,
      "user-agent":
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/144.0.0.0 Safari/537.36",
      ...extra,
    };
  }

  private async api(url: string, init: any = {}): Promise<any> {
    let res: Response;
    try {
      res = await fetch(url, {
        ...init,
        headers: { ...this.headers(init.headers || {}) },
      });
    } catch (error) {
      // A network failure is recoverable and must stop the worker from routing
      // more sends into a connector that only looks ready.
      if (this.state === "ready") this.state = "starting";
      throw error;
    }
    if (res.status === 401 || res.status === 403) {
      this.state = "disconnected";
      throw new Error(`x api auth failed (${res.status}) — refresh X_AUTH_TOKEN/X_CT0`);
    }
    if (!res.ok) throw new Error(`x api ${res.status} ${url}`);
    const ct = res.headers.get("content-type") || "";
    return ct.includes("application/json") ? res.json() : res.text();
  }

  async ensureReady(): Promise<void> {
    if (this.state === "ready") return;
    if (this.state === "disconnected") throw new Error("X needs to be reconnected");
    if (!this.recoveryPromise) {
      this.recoveryPromise = this.backfill()
        .catch((error) => {
          this.state = "starting";
          throw error;
        })
        .finally(() => {
          this.recoveryPromise = undefined;
        });
    }
    return this.recoveryPromise;
  }

  async recover(): Promise<void> {
    if (this.recoveryPromise) return this.recoveryPromise;
    this.state = "starting";
    await this.ensureReady();
  }

  async start(
    onMessage: (m: InboundMessage) => Promise<void>,
    _onRead?: (chatExternalId: string) => Promise<void>,
    onReaction?: (r: InboundReaction) => Promise<void>
  ): Promise<void> {
    this.onMessage = onMessage;
    this.onReaction = onReaction;
    this.auth = this.optAuth || loadAuth() || undefined;
    if (!this.auth) {
      this.state = "disconnected";
      console.log(
        "[x:api] no session — set X_AUTH_TOKEN + X_CT0 (from the extension / your browser cookies)."
      );
      return;
    }
    try {
      // The inbox fetch doubles as the connectivity + identity check — there's
      // no working verify_credentials endpoint for cookie auth, so we derive
      // "me" from the inbox itself.
      await this.backfill();
    } catch (e) {
      if (!/auth failed|reconnect/i.test(String(e))) this.state = "starting";
      console.error("[x:api] connect failed:", e);
      return;
    }

    const everyMs = Number(process.env.X_POLL_MS || 20000);
    if (this.timer) clearInterval(this.timer);
    this.timer = setInterval(() => {
      this.poll().catch((e) => console.error("[x:api] poll error:", e));
    }, everyMs);
  }

  private async fetchInbox(): Promise<any> {
    const url =
      `${API}/dm/inbox_initial_state.json?` +
      [
        "include_quality=all",
        "include_groups=true",
        "include_inbox_timelines=true",
        "include_ext_media_color=true",
        "supports_reactions=true",
        "dm_users=true",
        "include_conversation_info=true",
      ].join("&");
    const data = await this.api(url);
    return data.inbox_initial_state || {};
  }

  private async backfill(): Promise<void> {
    const block = await this.fetchInbox();
    this.myId = deriveMyId(block.conversations || {});
    const me = (block.users || {})[this.myId];
    this.detail = me?.screen_name ? "@" + me.screen_name : undefined;
    this.state = "ready";
    console.log(
      `[x:api] live ${this.detail || "(id " + this.myId + ")"} — ${
        Object.keys(block.conversations || {}).length
      } conversations`
    );
    const inboxMetaKeys = Array.from(
      new Set(
        Object.values(block.conversations || {}).flatMap((conv: any) =>
          Object.keys(conv || {}).filter((key) => /trust|quality|inbox|spam/i.test(key))
        )
      )
    );
    if (inboxMetaKeys.length)
      console.log(`[x:api] inbox classification fields: ${inboxMetaKeys.join(", ")}`);
    await this.ingest(block);
    if (block.cursor) this.cursor = block.cursor;
  }

  // user_updates.json is retired; re-poll the inbox (dedupe handles repeats).
  private async poll(): Promise<void> {
    if (this.busy || this.state !== "ready") return;
    this.busy = true;
    try {
      const block = await this.fetchInbox();
      await this.ingest(block);
      if (block.cursor) this.cursor = block.cursor;
    } finally {
      this.busy = false;
    }
  }

  async requestHistory(): Promise<void> {
    if (!this.onMessage || this.state !== "ready") throw new Error("X is not ready");
    await this.backfill();
  }

  // Parse an inbox/user_events block (conversations + users + entries) and feed
  // each 1:1 DM message to the store.
  private async ingest(block: any): Promise<void> {
    if (!block || !this.onMessage) return;
    const users: Record<string, any> = block.users || {};
    const conversations: Record<string, any> = block.conversations || {};
    const entries: any[] = block.entries || [];

    // entries arrive newest-first; persist oldest-first so ordering is natural.
    for (const entry of [...entries].reverse()) {
      // Reactions share the entries array with messages. X sends a legacy
      // reaction_key ("funny") on older payloads and emoji_reaction on newer
      // ones; prefer the emoji and fall back to the documented key set.
      const rc = entry.reaction_create || entry.reaction_delete;
      if (rc && this.onReaction) {
        const emoji =
          rc.emoji_reaction ||
          X_REACTION_EMOJI[String(rc.reaction_key || "").toLowerCase()] ||
          "";
        if (emoji && rc.message_id) {
          await this.onReaction({
            platform: "x",
            messageExternalId: `x:${rc.message_id}`,
            actor: { externalKey: `x:user:${rc.sender_id}` },
            emoji,
            removed: !!entry.reaction_delete,
          }).catch(() => {});
        }
        continue;
      }

      const membership = entry.participants_join || entry.participants_leave;
      const m = membership || entry.message;
      if (!m) continue;
      const md = m.message_data || {};
      const convId: string = m.conversation_id || md.conversation_id;
      if (!convId) continue;
      const conv = conversations[convId];
      // X has renamed these fields across inbox versions. Treat any explicit
      // untrusted / low-quality signal as a request; absent metadata is General.
      const inboxCategory: "general" | "spam" =
        conv?.trusted === false ||
        conv?.is_trusted === false ||
        conv?.isTrusted === false ||
        conv?.trust_status === "untrusted" ||
        conv?.inbox_type === "untrusted" ||
        conv?.inbox_type === "spam" ||
        conv?.low_quality === true
          ? "spam"
          : "general";
      const isGroup = !!membership || conv?.type === "GROUP_DM";
      const senderId = String(md.sender_id || "");
      const direction: "in" | "out" = senderId === this.myId ? "out" : "in";

      let name: string;
      let handle: string;
      let pic: string | undefined;
      const body = typeof md.text === "string" ? md.text : "";
      let senderInfo: InboundMessage["sender"];

      if (isGroup) {
        name = conv?.name || "Group chat";
        handle = "Group";
        pic = conv?.avatar_image_https;
        if (direction === "in" && senderId) {
          const su = users[senderId] || {};
          senderInfo = {
            externalKey: `x:user:${senderId}`,
            name: su.name || su.screen_name || "Member",
            avatarUrl: su.profile_image_url_https
              ? (await saveAvatarFromUrl(
                  `x_user_${senderId}`,
                  su.profile_image_url_https.replace("_normal", "_400x400")
                )) || undefined
              : undefined,
          };
        }
      } else {
        // 1:1 — the other participant drives the contact identity.
        let otherId = "";
        if (conv?.participants?.length) {
          const other = conv.participants.find(
            (p: any) => String(p.user_id) !== this.myId
          );
          otherId = String(other?.user_id || "");
        }
        if (!otherId) otherId = direction === "in" ? senderId : String(md.recipient_id || "");
        const u = users[otherId] || {};
        name = u.name || u.screen_name || "X user";
        handle = u.screen_name ? "@" + u.screen_name : convId;
        pic = u.profile_image_url_https;
      }

      const avatarKey = `x_${convId}`;
      let avatarUrl = existingAvatar(avatarKey) || undefined;
      if (!avatarUrl && pic) {
        avatarUrl =
          (await saveAvatarFromUrl(avatarKey, pic.replace("_normal", "_400x400"))) ||
          undefined;
      }

      const im: InboundMessage = {
        platform: "x",
        chatExternalId: convId,
        messageExternalId: `x:${md.id || m.id}`,
        direction,
        body,
        timestamp: new Date(Number(md.time || m.time || Date.now())),
        contact: { externalKey: `x:${convId}`, name, handle, avatarUrl },
        isGroup,
        inboxCategory,
        sender: senderInfo,
      };

      if (membership) {
        const summary = xMembershipBody(m, Boolean(entry.participants_leave), id =>
          id === this.myId ? "You" : users[id]?.name || users[id]?.screen_name);
        if (!summary || !m.id || !Number.isFinite(Number(m.time)) || Number(m.time) <= 0) continue;
        im.groupEvent = true;
        im.body = summary;
        im.messageExternalId = `x:membership:${convId}:${m.id}`;
      }
      const att = md.attachment;
      const mt = mediaTypeFromAttachment(att);
      if (mt && att) {
        im.media = { type: mt, url: await this.saveAttachment(im.messageExternalId, att, mt) };
      }

      this.lastEvent.set(convId, String(md.id || m.id));
      try {
        await this.onMessage(im);
      } catch (e) {
        console.error("[x:api] persist error:", e);
      }
    }
  }

  private async saveAttachment(
    key: string,
    att: any,
    mt: MediaType
  ): Promise<string | null> {
    const node = att.photo || att.video || att.animated_gif || att.media;
    const u = node?.media_url_https || node?.media_url;
    if (!u) return null;
    try {
      const res = await fetch(u, { headers: this.headers() as any });
      if (!res.ok) return null;
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length > MAX_BYTES) return null;
      const ext = extFromMime(res.headers.get("content-type") || "", mt === "image" ? "jpg" : "mp4");
      return saveMedia(key, ext, buf);
    } catch {
      return null;
    }
  }

  async send(
    chatExternalId: string,
    body: string,
    media?: OutboundMedia
  ): Promise<SentMessage> {
    await this.ensureReady();
    let mediaId = "";
    if (media) mediaId = await this.uploadMedia(media);

    const reqId =
      Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
    // new2.json wants a JSON body (form-urlencoded → 415 Unsupported Media Type).
    const payload: Record<string, unknown> = {
      conversation_id: chatExternalId,
      recipient_ids: false,
      request_id: reqId,
      text: body || "",
      cards_platform: "Web-12",
      include_cards: 1,
      include_quote_count: true,
      dm_users: false,
    };
    if (mediaId) payload.media_id = mediaId;

    const data = await this.api(`${API}/dm/new2.json`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    // Pull the created message id back out of the response when present.
    let id = reqId;
    try {
      const entries: any[] = data?.entries || [];
      const created = entries.find((e) => e.message)?.message?.message_data?.id;
      if (created) id = String(created);
    } catch {
      /* fall back to request id */
    }
    return { messageExternalId: `x:${id}`, timestamp: new Date().toISOString() };
  }

  // Simple (non-chunked) upload — fine for images/gifs; large videos need the
  // chunked INIT/APPEND/FINALIZE flow (TODO) or the browser driver.
  private async uploadMedia(media: OutboundMedia): Promise<string> {
    const buf = fs.readFileSync(media.path);
    const form = new URLSearchParams({ media_data: buf.toString("base64") });
    const res = await fetch("https://upload.twitter.com/1.1/media/upload.json", {
      method: "POST",
      headers: {
        ...this.headers({ "content-type": "application/x-www-form-urlencoded" }),
      } as any,
      body: form.toString(),
    });
    if (!res.ok) throw new Error(`x media upload failed (${res.status})`);
    const j: any = await res.json();
    return String(j.media_id_string || j.media_id);
  }

  async markRead(chatExternalId: string): Promise<void> {
    if (this.state !== "ready") return;
    const last = this.lastEvent.get(chatExternalId);
    if (!last) return;
    const params = new URLSearchParams({
      conversationId: chatExternalId,
      last_read_event_id: last,
    });
    await this.api(
      `${API}/dm/conversation/${chatExternalId}/mark_read.json`,
      {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: params.toString(),
      }
    ).catch(() => {});
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }
}

function mediaTypeFromAttachment(att: any): MediaType | null {
  if (!att) return null;
  if (att.photo) return "image";
  if (att.video) return "video";
  if (att.animated_gif) return "video";
  return null;
}

// "me" is the user present in (almost) every 1:1 conversation. Count user-id
// frequency across ONE_TO_ONE conversations; the most common is us. (There's no
// working cookie-auth verify_credentials endpoint to ask X directly.)
function deriveMyId(conversations: Record<string, any>): string {
  const freq = new Map<string, number>();
  for (const conv of Object.values(conversations)) {
    if (conv?.type && conv.type !== "ONE_TO_ONE") continue;
    let ids: string[] = [];
    if (Array.isArray(conv?.participants))
      ids = conv.participants.map((p: any) => String(p.user_id)).filter(Boolean);
    else if (typeof conv?.conversation_id === "string")
      ids = conv.conversation_id.split("-");
    for (const id of ids) freq.set(id, (freq.get(id) || 0) + 1);
  }
  let me = "";
  let best = -1;
  for (const [id, c] of freq) {
    if (c > best) {
      best = c;
      me = id;
    }
  }
  return me;
}
