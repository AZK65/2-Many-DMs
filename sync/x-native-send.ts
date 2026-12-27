import fs from "node:fs";
import path from "node:path";
import type { OutboundMedia } from "./adapters/types";
import { MAX_BYTES, MEDIA_DIR } from "./media";
import { xQuoteId } from "../src/lib/x-quote";

export type QuoteSource = {
  direction: string; body: string; mediaType: string | null;
  senderContact: { externalKey: string | null; name: string } | null;
  conversation: { contact: { name: string } };
};

export async function lookupXQuote(accountId: string, chat: string, externalKey: string): Promise<QuoteSource | null> {
  const { prisma } = await import("./store");
  return prisma.message.findFirst({
    where: { externalKey, deletedAt: null, conversation: { accountId, platform: "x", externalId: chat } },
    select: {
      body: true, direction: true, mediaType: true,
      senderContact: { select: { externalKey: true, name: true } },
      conversation: { select: { contact: { select: { name: true } } } },
    },
  });
}

// X references messages by both client UUID and decimal sequence. Keep the
// recent pairs scoped to this account and conversation, without caching text.
export class XQuoteIndex {
  private pairs = new Map<string, string>();
  private remember(key: string, value: string) {
    if (this.pairs.size >= 16_384) this.pairs.delete(this.pairs.keys().next().value!);
    this.pairs.set(key, value);
  }
  observe(chat: string, id: string, sequence: string) {
    if (id !== sequence && xQuoteId("x:" + id) && /^[1-9]\d{0,23}$/.test(sequence)) {
      this.remember(chat + ":" + sequence, id);
      this.remember(chat + ":" + id, sequence);
    }
  }
  externalKey(chat: string, id: string) {
    return "x:" + (/^\d+$/.test(id) ? this.pairs.get(chat + ":" + id) || id : id);
  }
  sequence(chat: string, id: string) {
    return /^\d+$/.test(id) ? id : this.pairs.get(chat + ":" + id);
  }
  async prepare(accountId: string, self: string, chat: string, key: string, lookup = lookupXQuote) {
    const id = xQuoteId(key);
    const target = id && await lookup(accountId, chat, key);
    if (!target || !id || !["in", "out"].includes(target.direction)) {
      throw new Error("The original X message is unavailable in this chat. Choose another message to reply to.");
    }
    const sequence = this.sequence(chat, id);
    const outgoing = target.direction === "out";
    const group = chat.startsWith("g");
    const sender = outgoing ? self : group ? /^x:user:(\d+)$/.exec(target.senderContact?.externalKey || "")?.[1]
      : chat.split("-").find(member => member !== self);
    const name = outgoing ? undefined : group ? target.senderContact?.name : target.conversation.contact.name;
    const text = target.body || (target.mediaType ? "[" + target.mediaType + "]" : "");
    return { id, sequence, sender, name, text };
  }
}

export async function stagedXMedia(media: OutboundMedia) {
  const file = path.basename(media.path);
  if (!["image", "video"].includes(media.type) || path.resolve(media.path) !== path.join(MEDIA_DIR, file))
    throw new Error("Choose a photo, GIF or video from this workspace.");
  const stat = await fs.promises.lstat(media.path).catch(() => null);
  if (!stat?.isFile() || !stat.size || stat.size > Math.min(MAX_BYTES, 25 * 1024 * 1024))
    throw new Error("Choose an available X attachment up to 25 MB.");
  return { file, type: media.type, name: path.basename(media.name || file).replace(/[\\\x00-\x1f]/g, "_") };
}
