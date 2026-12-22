import { Prisma, type PrismaClient } from "@prisma/client";
import type { MessageDTO } from "./types";

type Thread = { platform: string; accountId: string | null; externalId: string | null; contact: { isGroup: boolean } };
type Row = { id: string; direction: string; externalKey: string | null; deletedAt: Date | null; deliveryStatus: string | null };

export async function peerStatuses(db: PrismaClient, thread: Thread, rows: Row[]) {
  const result = new Map<string, NonNullable<MessageDTO["peerStatus"]>>();
  const { platform, externalId: chat, accountId } = thread;
  if (!accountId || !chat || thread.contact.isGroup || !["whatsapp", "telegram", "x"].includes(platform)) return result;
  const outgoing = rows.filter(r => r.direction === "out" && !r.deletedAt && r.externalKey &&
    (!r.deliveryStatus || r.deliveryStatus === "sent"));
  if (!outgoing.length) return result;
  const nativeKey = (row: Row) => platform === "x" ? row.externalKey!.replace(/:attachment:\d+$/, "") : row.externalKey!;
  const keys = platform === "telegram" ? ["through"] : ["through", ...outgoing.map(nativeKey)];
  const facts = await db.$queryRaw<{ key: string; value: string }[]>`
    SELECT key, value FROM PeerReceipt WHERE accountId = ${accountId} AND chat = ${chat}
    AND key IN (${Prisma.join(keys)})
  `;
  const values = new Map(facts.map(row => [row.key, row.value]));
  const through = values.get("through");
  for (const row of outgoing) {
    const key = nativeKey(row);
    const fact = values.get(key);
    if (fact === "delivered" || fact === "seen") result.set(row.id, fact);
    // XChat uses UUIDs in the conversation, sequence IDs in receipts. Only
    // compare a position the connector explicitly associated with this UUID.
    const sequence = platform === "telegram" && key.startsWith(`telegram:${chat}:`)
      ? key.slice(`telegram:${chat}:`.length) : platform === "x" ? fact : undefined;
    if (through && sequence && /^[1-9]\d*$/.test(sequence) && /^[1-9]\d*$/.test(through) &&
        BigInt(sequence) <= BigInt(through)) result.set(row.id, "seen");
  }
  return result;
}
