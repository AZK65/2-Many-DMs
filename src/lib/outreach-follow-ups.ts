import type { Recipient } from "./outreach";
import { OutreachError, type outreachStore } from "./outreach-store";

type Check = "clear" | "offline" | "stopped" | "replied";
type Delivery = "sent" | "failed" | "unconfirmed";

// The worker never supplies content, destinations or a clock over HTTP.
// Only a previously reviewed step tied to a confirmed send can run.
export async function runFollowUps(
  store: ReturnType<typeof outreachStore>,
  inspect: (item: Recipient) => Promise<Check>,
  dispatch: (item: Recipient, id: string, text: string) => Promise<Delivery>,
  now = Date.now,
) {
  const waiting = store.read()?.recipients.filter(r => r.sequence?.status === "waiting") ?? [];
  for (const item of waiting) {
    const due = Date.parse(item.sequence!.dueAt!);
    const check = await inspect(item);
    if (check === "offline" || (check === "clear" && !(due <= now()))) continue;
    let claimed: Recipient;
    try {
      claimed = store.claimStep(item, check === "clear" ? "send" : check, now());
    } catch (error) {
      // A cancellation or another worker may have won the claim.
      if (error instanceof OutreachError) continue;
      throw error;
    }
    const sequence = claimed.sequence!;
    if (sequence.status !== "sending") continue;
    const step = sequence.steps[sequence.index];
    let result: Delivery | "stopped" | "replied" = "unconfirmed";
    try {
      // Check again after the durable claim. A reply can land during the first read.
      const finalCheck = await inspect(claimed);
      if (finalCheck !== "clear") result = finalCheck === "replied" ? "replied" : "stopped";
      else result = await dispatch(claimed, step.id!, step.text);
    } catch { /* A lost response cannot be treated as permission to send again. */ }
    store.finishStep(item.phone, step.id!, result, now());
  }
}
