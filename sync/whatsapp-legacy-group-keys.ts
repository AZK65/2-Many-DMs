import { DEFAULT_CONNECTION_CONFIG } from "@whiskeysockets/baileys";
const makeLibSignalRepository = DEFAULT_CONNECTION_CONFIG.makeSignalRepository;

/** Baileys 6 stored LID sender keys without the domain suffix used by 7.
 * Read an existing legacy record only when the exact new group/device record
 * is absent. Signal still authenticates/decrypts it, and all subsequent writes
 * go to the new namespace. Never replace a current ratchet or borrow another
 * group's/device's key. */
export const makeCompatibleWhatsAppSignalRepository: typeof makeLibSignalRepository = (auth, logger, lookup) => {
  const get = auth.keys.get.bind(auth.keys);
  return makeLibSignalRepository({ ...auth, keys: {
    ...auth.keys,
    get: async (type, ids) => {
      const records = await get(type, ids);
      if (type !== "sender-key") return records;
      const aliases = ids.filter(id => !records[id]).map(id => {
        const match = /^(\d+(?:-\d+)?@g\.us::)(\d+)_1(::\d+)$/.exec(id);
        return match ? [id, `${match[1]}${match[2]}${match[3]}`] as const : undefined;
      }).filter((pair): pair is readonly [string, string] => !!pair);
      if (!aliases.length) return records;
      const legacy = await get(type, aliases.map(([, id]) => id));
      return { ...records, ...Object.fromEntries(aliases.filter(([, id]) => legacy[id]).map(([id, old]) => [id, legacy[old]])) };
    },
  } }, logger, lookup);
};
