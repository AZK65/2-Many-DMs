import { isIP } from "node:net";
import { DcAddressBook } from "teleproto/network";

export function telegramNetworkError(error: unknown): boolean {
  const failure = error as { code?: string; message?: string; errors?: unknown[] } | null;
  return /\b(?:EHOSTUNREACH|ENETUNREACH|ENETDOWN|ETIMEDOUT|ECONNREFUSED|ECONNRESET)\b/.test(
    `${failure?.code || ""} ${failure?.message || ""}`,
  ) || Boolean(failure?.errors?.some(telegramNetworkError));
}

type TransportClient = {
  session: {
    dcId: number;
    serverAddress: string;
    testServers?: boolean;
    setDC(id: number, address: string, port: number): void;
  };
  connect(): Promise<unknown>;
  disconnect(): Promise<void>;
};

/** Teleproto can retain an unreachable IPv6 address after its internal retries.
 * Retry once over the same DC's IPv4 endpoint, keeping the authenticated session
 * and its update handlers. Never treat an authorization error as a route error. */
export async function connectTelegramTransport(client: TransportClient): Promise<void> {
  try {
    await client.connect();
  } catch (error) {
    if (!telegramNetworkError(error)) throw error;
    const { dcId, serverAddress, testServers } = client.session;
    const fallback = new DcAddressBook({ testServers: !!testServers, webSocket: false, proxied: false, ipv6: () => false }).seed(dcId, false);
    if (isIP(serverAddress) !== 6 || !fallback) throw error;
    // Settle the previous sender before opening another route for this key.
    await client.disconnect();
    client.session.setDC(dcId, fallback.ipAddress, fallback.port);
    console.warn("[telegram] IPv6 route unavailable; retrying the same data center over IPv4");
    await client.connect();
  }
}
