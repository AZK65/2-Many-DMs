import { BufferJSON, jidNormalizedUser, proto } from "@whiskeysockets/baileys";
import { DurableRecords } from "./retention";

type MessageKey = { id?: string | null; remoteJid?: string | null; participant?: string | null; fromMe?: boolean | null };
type Envelope = { key?: MessageKey; message?: unknown; messageTimestamp?: unknown; messageStubParameters?: string[] };
export type DecryptionGap = { key: MessageKey; timestamp: number; firstSeenAt: number; reason: string; attempts?: number; nextAt?: number; wire?: string; senderRetryAt?: number };
const jid = (value?: string | null) => jidNormalizedUser((value || "").replace(/@c\.us$/, "@s.whatsapp.net"));
function identity(key?: MessageKey) {
  return key?.id && key.remoteJid ? `${jid(key.remoteJid)}:${key.id}:${key.fromMe ? "me" : "them"}` : "";
}

/** Retain retry metadata and ciphertext. Crypto errors and session keys are never saved.
 * Duplicate ciphertext can be un-decryptable after its ratchet key was consumed;
 * a verified local envelope is still recoverable without resetting the session. */
export class WhatsAppDecryptionRecovery {
  readonly gaps: DurableRecords<DecryptionGap>;
  constructor(directory: string) { this.gaps = new DurableRecords(directory); }

  cached(message: Envelope, read: (key: string) => Envelope | undefined): Envelope | undefined {
    const key = message.key;
    if (!identity(key)) return;
    const cached = read(`whatsapp:${jid(key!.remoteJid)}:${key!.id}`);
    if (!cached?.message || identity(cached.key) !== identity(key) ||
        jid(cached.key?.participant) !== jid(key?.participant) || !Number.isFinite(Number(cached.messageTimestamp)) || Number(cached.messageTimestamp) <= 0) return;
    return cached;
  }

  failed(message: Envelope, node?: unknown) {
    const id = identity(message.key);
    if (!id) return;
    const previous = this.gaps.get(id);
    const error = message.messageStubParameters?.[0] || "";
    const reason = /No message found|Message absent/i.test(error) ? "missing-content" : /pre.?key/i.test(error) ? "missing-prekey" : /padding/i.test(error) ? "invalid-padding" : /protobuf|wire type/i.test(error) ? "invalid-payload" : /already|counter|duplicate/i.test(error) ? "duplicate-or-expired-key" :
      /mac/i.test(error) ? "authentication-failed" : /sender.?key|session|no.*key/i.test(error) ? "missing-session-key" : "decryption-failed";
    const key = message.key!;
    // Retain the original ciphertext, not cryptographic session state, so it
    // can be retried after a sender key arrives without depending on redelivery.
    const serialized = node ? JSON.stringify(node, BufferJSON.replacer) : undefined;
    const wire = serialized && serialized.length <= 512_000 ? serialized : previous?.wire;
    this.gaps.put(id, { key: { id: key.id, remoteJid: jid(key.remoteJid), participant: key.participant ? jid(key.participant) : undefined, fromMe: Boolean(key.fromMe) },
      timestamp: Number(message.messageTimestamp) || 0, firstSeenAt: previous?.firstSeenAt || Date.now(), reason, wire, senderRetryAt: previous?.senderRetryAt, attempts: previous?.attempts || 0, nextAt: previous?.nextAt || Date.now() + 60_000 });
  }

  // Persist before requesting a phone copy; a restart must not create a retry storm.
  next(now = Date.now()): DecryptionGap | undefined {
    return [...this.gaps.values()].filter(gap => (gap.nextAt || 0) <= now)
      .sort((a, b) => b.timestamp - a.timestamp || a.firstSeenAt - b.firstSeenAt)[0];
  }
  attempted(gap: DecryptionGap, now = Date.now()) {
    const id = identity(gap.key);
    const current = this.gaps.get(id);
    if (!current) return;
    const attempts = (current.attempts || 0) + 1;
    this.gaps.put(id, { ...current, attempts, nextAt: now + Math.min(6 * 60 * 60_000, 60_000 * 2 ** Math.min(attempts, 9)) });
  }

  groupRetryNode(gap: DecryptionGap) {
    // Ask for the original packet once if the phone did not supply it. Never
    // replay an outgoing message or invent a new chat message from stored text.
    if (gap.senderRetryAt || !gap.attempts || gap.key.fromMe || !gap.key.id ||
        !/^\d+(?:-\d+)?@g\.us$/.test(gap.key.remoteJid || "") ||
        !/^\d+(?::\d+)?@(lid|s\.whatsapp\.net)$/.test(gap.key.participant || "") ||
        !Number.isFinite(gap.timestamp) || gap.timestamp <= 0) return;
    return { tag: "message", attrs: { id: gap.key.id, from: gap.key.remoteJid!,
      participant: gap.key.participant!, t: String(gap.timestamp) } };
  }
  senderRetried(gap: DecryptionGap, now = Date.now()) {
    const id = identity(gap.key), current = this.gaps.get(id);
    if (current) this.gaps.put(id, { ...current, senderRetryAt: now });
  }

  resolved(message: Envelope) {
    const id = identity(message.key);
    if (id && message.message) this.gaps.remove(id);
  }
}

/** Baileys merges a phone's decoded copy into its cached failure envelope but
 * can leave the old CIPHERTEXT flag behind. Only a correlated phone response
 * with actual content can supersede that flag; ordinary failures stay pending. */
export function normalizeWhatsAppPhoneCopy<T extends { message?: unknown; messageStubType?: number | null; messageStubParameters?: string[] | null }>(message: T, requestId?: string): T {
  if (!requestId || !message.message || message.messageStubType !== proto.WebMessageInfo.StubType.CIPHERTEXT) return message;
  return { ...message, messageStubType: undefined, messageStubParameters: undefined };
}
