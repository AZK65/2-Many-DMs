import { Prisma, type PrismaClient } from "@prisma/client";

export type PeerSignal =
  | { chat: string; through: string }
  | { chat: string; id: string; sequence: string }
  | { chat: string; id: string; status: "delivered" | "seen" };

type Fact = { accountId: string; chat: string; key: string; value: string };
const positive = /^[1-9]\d{0,23}$/;

export function receiptFact(accountId: string, platform: string, event: PeerSignal): Fact | undefined {
  const chat = platform === "whatsapp" ? event.chat.replace(/@s\.whatsapp\.net$/, "@c.us") : event.chat;
  if (platform === "whatsapp" && /^\d+@(c\.us|lid)$/.test(chat) && "status" in event && /^[\w-]{1,160}$/.test(event.id)) {
    return { accountId, chat, key: `whatsapp:${chat}:${event.id}`, value: event.status };
  }
  // Persist group sequence IDs for exact XChat mutations after restart.
  // Only direct conversations accept read-status events.
  if (platform === "x" && (/^\d+-\d+$/.test(chat) || ("sequence" in event && /^g[1-9]\d{0,19}$/.test(chat))) && "id" in event && /^[\da-f-]{1,64}$/i.test(event.id)) {
    const value = "sequence" in event ? event.sequence : event.status;
    if (value === "seen" || positive.test(value)) return { accountId, chat, key: "x:" + event.id, value };
  }
  if ("through" in event && positive.test(event.through) &&
      ((platform === "telegram" && positive.test(chat)) || (platform === "x" && /^\d+-\d+$/.test(chat)))) {
    return { accountId, chat, key: "through", value: event.through };
  }
}

// Batch bursts from history sync. Compare decimal strings by length and then
// lexically so 64-bit message positions never pass through a JS number.
export class PeerReceipts {
  private queue: Fact[] = [];
  private timer?: ReturnType<typeof setTimeout>;
  private writing?: Promise<void>;
  constructor(private db: PrismaClient, private changed: () => void) {}

  record(accountId: string, platform: string, signal: PeerSignal) {
    const fact = receiptFact(accountId, platform, signal);
    if (!fact) return;
    this.queue.push(fact);
    if (!this.timer && !this.writing) this.timer = setTimeout(() => void this.flush(), 40);
  }

  async flush() {
    if (this.writing) return this.writing;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.writing = this.drain();
    try { await this.writing; } finally { this.writing = undefined; }
  }

  private async drain() {
    while (this.queue.length) {
      const batch = this.queue.splice(0, 200);
      try {
        const values = batch.map(r => Prisma.sql`(${r.accountId}, ${r.chat}, ${r.key}, ${r.value})`);
        const updated = await this.db.$executeRaw`
          INSERT INTO PeerReceipt (accountId, chat, key, value) VALUES ${Prisma.join(values)}
          ON CONFLICT(accountId, chat, key) DO UPDATE SET value = excluded.value
          WHERE (excluded.value = 'seen' AND value <> 'seen') OR
            (key = 'through' AND (length(excluded.value) > length(value)
              OR (length(excluded.value) = length(value) AND excluded.value > value)))
        `;
        if (updated) this.changed();
      } catch {
        console.warn("[sync] Could not store peer receipts. Delivery state is unchanged.");
      }
    }
  }
}
