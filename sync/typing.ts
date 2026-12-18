import type { InboundMessage } from "./adapters/types";

export type TypingUpdate = {
  chat: string;
  actor: string;
  active: boolean;
  name?: string;
};

const canonical = (id: string) => id.replace(/@s\.whatsapp\.net$/, "@c.us");

// Only the worker needs native actor IDs. Keep short-lived activity out of
// message retention, unread counts, automation callbacks and the database.
export class TypingState {
  private active = new Map<string, { account: string; chat: string; name?: string; expires: number }>();
  private timer?: ReturnType<typeof setTimeout>;

  constructor(private changed: () => void) {}

  update(account: string, event: TypingUpdate, lifetime = 7000) {
    if (!event.chat || !event.actor) return;
    const chat = canonical(event.chat);
    const key = JSON.stringify([account, chat, canonical(event.actor)]);
    if (event.active) {
      this.active.set(key, { account, chat, name: event.name?.trim().slice(0, 100), expires: Date.now() + lifetime });
      if (this.active.size > 512) this.active.delete(this.active.keys().next().value!);
    } else if (!this.active.delete(key)) return;
    this.schedule();
    this.changed();
  }

  received(account: string, m: InboundMessage) {
    if (m.historical || m.direction !== "in" || m.groupEvent) return;
    if (m.platform === "x") this.update(account, { chat: m.chatExternalId, actor: "preview", active: false });
    const actor = m.isGroup
      ? m.sender?.externalKey.replace(/^(?:x:user|telegram|discord-user|whatsapp):/, "") : m.chatExternalId;
    if (actor) this.update(account, { chat: m.chatExternalId, actor, active: false });
  }

  private schedule() {
    clearTimeout(this.timer);
    if (!this.active.size) return;
    const next = Math.min(...Array.from(this.active.values(), row => row.expires));
    this.timer = setTimeout(() => {
      for (const [key, row] of this.active) if (row.expires <= Date.now()) this.active.delete(key);
      this.schedule();
      this.changed();
    }, Math.max(0, next - Date.now()));
    this.timer.unref?.();
  }

  snapshot() {
    const now = Date.now();
    return Array.from(this.active.values(), ({ account, chat, name, expires }) =>
      ({ account, chat, name, remaining: expires - now })).filter(row => row.remaining > 0);
  }
}
