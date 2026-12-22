import { readFile } from "node:fs/promises";
import path from "node:path";
import type { PrismaClient } from "@prisma/client";
import { directRecipientIds, isGenericDirectIdentity } from "./direct-contact-identity";
import { publishInboxChange } from "./inbox-events";
import type { Recipient } from "./outreach";

// Baileys stores its phone ↔ linked-ID index per connected account. Never
// interpret a linked ID as a phone number, even when their digits match.
// Restrict reads to peer index files and require agreement in BOTH directions.
export async function linkedAddress(accountId: string, address: string, root = process.env.DATA_DIR || process.cwd()) {
  const match = /^(\d{1,20})@(lid|c\.us|s\.whatsapp\.net)$/.exec(address);
  if (!match || !/^[\w-][\w.-]*$/.test(accountId)) return;
  const [, digits, domain] = match;
  const reverse = domain === "lid";
  const read = async (id: string, fromLid: boolean) => {
    const file = path.join(root, ".baileys_auth", accountId, `lid-mapping-${id}${fromLid ? "_reverse" : ""}.json`);
    try {
      const value = JSON.parse(await readFile(file, "utf8"));
      if (typeof value === "string" && /^\d{1,20}$/.test(value)) return value;
    } catch { /* No verified index entry for this peer. */ }
  };
  const other = await read(digits, reverse);
  if (other && await read(other, !reverse) === digits) return other + (reverse ? "@c.us" : "@lid");
}

type Thread = { id: string; platform: string; accountId: string | null; externalId: string | null; contact: { isGroup: boolean } };

// Combine history at read time only. Keep platform keys, existing conversations,
// tags and message history intact, with no edits to the connector's index.
export async function relatedChats(db: PrismaClient, threads: Thread[], includeHidden = false) {
  const result = new Map<string, { id: string; externalId: string }[]>();
  const byAccount = new Map<string, Map<string, string[]>>();
  await Promise.all(threads.map(async thread => {
    const { accountId, externalId } = thread;
    if (!accountId || !externalId || thread.platform !== "whatsapp" || thread.contact.isGroup) return;
    const other = await linkedAddress(accountId, externalId);
    const ids = directRecipientIds("whatsapp", externalId, other ? [other] : []).filter(id => id !== externalId);
    if (!ids.length) return;
    const keys = byAccount.get(accountId) ?? new Map<string, string[]>();
    byAccount.set(accountId, keys);
    for (const id of ids) keys.set(id, [...(keys.get(id) ?? []), thread.id]);
  }));
  for (const [accountId, keys] of byAccount) {
    const rows = await db.conversation.findMany({
      where: { accountId, platform: "whatsapp", externalId: { in: [...keys.keys()] },
        contact: { isGroup: false }, ...(includeHidden ? {} : { hidden: false }) },
      select: { id: true, externalId: true },
    });
    for (const { id, externalId } of rows) {
      if (!externalId) continue;
      for (const origin of keys.get(externalId) ?? []) {
        const peers = result.get(origin) ?? [];
        peers.push({ id, externalId });
        result.set(origin, peers);
      }
    }
  }
  return result;
}

export async function outreachChats(db: PrismaClient, userId: string, items: Recipient[]) {
  const attempts = new Map(items.flatMap(item => item.stage === "sent" && item.attempt?.conversationId
    ? [[item.attempt.id, item] as const] : []));
  if (!attempts.size) return [];
  const messages = await db.message.findMany({
    where: { id: { in: [...attempts.keys()] }, direction: "out",
      conversation: { platform: "whatsapp", account: { userId, platform: "whatsapp" }, contact: { isGroup: false } } },
    select: { id: true, conversation: { select: { id: true, externalId: true, accountId: true, platform: true,
      contact: { select: { id: true, name: true, isGroup: true } } } } },
  });
  return messages.flatMap(({ id, conversation: chat }) => {
    const item = attempts.get(id);
    const a = item?.attempt;
    return item && a && chat.id === a.conversationId && chat.accountId === a.accountId &&
      (!a.externalId || chat.externalId === a.externalId) ? [{ id, item, chat }] : [];
  });
}

// Only a confirmed single-person send can name a numeric placeholder. Compare
// again at update time so a simultaneous contact edit always wins.
export async function syncOutreachNames(db: PrismaClient, userId: string, items: Recipient[]) {
  const chats = await outreachChats(db, userId, items);
  const candidates = new Map<string, { previous: string; names: Set<string> }>();
  function collect(contact: { id: string; name: string }, item: Recipient) {
    if (!isGenericDirectIdentity(contact.name)) return;
    const candidate = candidates.get(contact.id) ?? { previous: contact.name, names: new Set<string>() };
    candidate.names.add(item.people.length === 1 ? item.people[0].name.trim() : "");
    candidates.set(contact.id, candidate);
  }
  const aliases = await relatedChats(db, chats.map(({ chat }) => chat));
  const ids = [...aliases.values()].flat().map(c => c.id);
  const linked = ids.length ? await db.conversation.findMany({
    where: { id: { in: ids }, platform: "whatsapp", account: { userId }, contact: { isGroup: false } },
    select: { id: true, contact: { select: { id: true, name: true } } },
  }) : [];
  const contacts = new Map(linked.map(c => [c.id, c.contact]));
  for (const { chat, item } of chats) {
    collect(chat.contact, item);
    for (const alias of aliases.get(chat.id) ?? []) {
      const contact = contacts.get(alias.id);
      if (contact) collect(contact, item);
    }
  }
  let changed = 0;
  for (const [id, { previous, names }] of candidates) {
    const [name] = names;
    if (names.size !== 1 || isGenericDirectIdentity(name)) continue;
    const write = await db.contact.updateMany({
      where: { id, isGroup: false, name: previous, conversations: { none: { account: { userId: { not: userId } } } } },
      data: { name },
    });
    changed += write.count;
  }
  if (changed) publishInboxChange();
  return changed;
}
