import { fetchLatestBaileysVersion, fetchLatestWaWebVersion } from "@whiskeysockets/baileys";

type Version = [number, number, number];
type Lookup = () => Promise<{ version: unknown; isLatest: boolean }>;
const valid = (value: unknown): value is Version => Array.isArray(value) && value.length === 3 && value.every(n => Number.isSafeInteger(n) && n >= 0) && value[0] > 0;

// Repository constants can lag a WhatsApp rollout (or the repository URL can
// disappear). Ask WhatsApp itself first, with bounded lookups and a fallback.
export async function resolveWhatsAppVersion(lastWorking?: Version, lookups: [Lookup, Lookup] = [
  () => fetchLatestWaWebVersion({ signal: AbortSignal.timeout(8_000) }),
  () => fetchLatestBaileysVersion({ signal: AbortSignal.timeout(8_000) }),
]) {
  let bundled: Version | undefined;
  for (const [index, lookup] of lookups.entries()) {
    try {
      const result = await lookup();
      if (!valid(result.version)) continue;
      if (result.isLatest) return { version: result.version, source: index === 0 ? "whatsapp" : "repository" };
      bundled = result.version;
    } catch { /* Try the next source without discarding the linked session. */ }
  }
  if (valid(lastWorking)) return { version: lastWorking, source: "last-working" };
  if (bundled) return { version: bundled, source: "bundled" };
  throw new Error("Could not determine the WhatsApp client version. Retry when the connection is available.");
}
