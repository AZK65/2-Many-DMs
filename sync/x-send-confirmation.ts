export type XSendConfirmation =
  | { kind: "message"; id: string; text: string }
  | { kind: "accepted" }
  | false;

// Composer clearing is not confirmation. Keep watching for a native receipt
// through the bounded window; callers must leave a missing receipt uncertain.
// This polls local DOM only: no reloads, extra X requests, or repeat sends.
export async function waitForXSendConfirmation(
  read: () => Promise<XSendConfirmation>,
  timeoutMs: number,
  clock = Date.now,
  pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
): Promise<XSendConfirmation> {
  const deadline = clock() + timeoutMs;
  let acceptedAt: number | undefined;
  while (clock() < deadline) {
    const result = await read();
    if (result && result.kind === "message") return result;
    if (result && result.kind === "accepted") acceptedAt ??= clock();
    await pause(Math.min(150, Math.max(0, deadline - clock())));
  }
  return acceptedAt !== undefined ? { kind: "accepted" } : false;
}
