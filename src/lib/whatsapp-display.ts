import { linkedAddress } from "./whatsapp-peers";

type Chat = {
  platform: string;
  externalId: string | null;
  accountId: string | null;
  contact: { name: string; handle: string; phone: string | null; isGroup: boolean };
};

const cache = new Map<string, { expires: number; value?: string }>();

async function resolvePhone(account: string, lid: string, root: string) {
  const key = JSON.stringify([root, account, lid]);
  const hit = cache.get(key);
  if (hit && hit.expires > Date.now()) return hit.value;
  const value = await linkedAddress(account, lid, root);
  if (cache.size >= 4096) cache.delete(cache.keys().next().value!);
  cache.set(key, { expires: Date.now() + (value ? 60000 : 15000), value });
  return value;
}

// Only change presentation. Sending and history still use the original chat address.
export async function whatsappDisplay(chats: Chat[], root = process.env.DATA_DIR || process.cwd()) {
  const result = new Map<Chat, { name: string; handle: string }>();
  const direct = chats.filter(c => c.platform === "whatsapp" && !c.contact.isGroup && c.externalId);
  for (let i = 0; i < direct.length; i += 24) {
    await Promise.all(direct.slice(i, i + 24).map(async c => {
      const id = c.externalId!;
      const lid = /^(\d+)@lid$/.exec(id)?.[1];
      const address = lid && c.accountId ? await resolvePhone(c.accountId, id, root) : id;
      const digits = /^([1-9]\d{5,14})@(?:c\.us|s\.whatsapp\.net)$/.exec(address ?? "")?.[1];
      if (!lid && !digits) return;
      const raw = (s: string) => s === id || (!!lid && s.replace(/^\+/, "") === lid);
      const saved = c.contact.phone?.trim() ?? "";
      const number = digits ? "+" + digits : !raw(saved) && /^\+?[\d ().-]{6,25}$/.test(saved) ? saved : "";
      const { name, handle } = c.contact;
      result.set(c, {
        name: raw(name) ? number || "WhatsApp contact" : name,
        handle: number || (raw(handle) ? "Number unavailable" : handle),
      });
    }));
  }
  return result;
}
