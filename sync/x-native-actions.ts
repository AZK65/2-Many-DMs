import { MessageMutationRejected } from "../src/lib/message-mutations";
import { MautrixError, type MautrixRPC } from "./x-mautrix-process";

export async function savedXSequence(accountId: string, chat: string, key: string) {
  const { prisma } = await import("./store");
  // The receipt index is scoped by connected account and conversation.
  // "seen" is a status, never a sequence. X verifies every hint again.
  const [row] = await prisma.$queryRaw<{ value: string }[]>`
    SELECT value FROM PeerReceipt WHERE accountId = ${accountId} AND chat = ${chat} AND key = ${key} LIMIT 1
  `;
  return row && /^[1-9]\d{0,18}$/.test(row.value) ? row.value : undefined;
}

type Change = {
  conversation: string; messageId: string; target: { id: string; sequence?: string; expected: string };
  text?: string; mentions?: { start: number; end: number }[];
};

export async function changeXMessage(rpc: MautrixRPC, action: "edit" | "delete", change: Change) {
  type Result = { action: string; conversation: string; messageId: string; targetId: string; sequence: string };
  let result: Result;
  try {
    result = await rpc.request<Result>(action, change);
  } catch (error) {
    // Only explicit pre-dispatch failures release the local claim. Timeouts,
    // worker exits and mismatched receipts must remain pending review.
    if (!(error instanceof MautrixError) || error.uncertain) throw error;
    if (error.code === "unverified_target")
      throw new MessageMutationRejected("X could not verify the original message and text. Refresh this chat and check the message in X.");
    if (error.code === "rate_limited")
      throw new MessageMutationRejected("X asked us to wait. Check the message again after the cooldown.");
    throw new MessageMutationRejected("X could not prepare this change. Nothing was changed.");
  }
  if (result?.action !== action || result.messageId !== change.messageId || result.conversation !== change.conversation ||
    result.targetId !== change.target.id || typeof result.sequence !== "string" || !/^[1-9]\d{0,18}$/.test(result.sequence) ||
    (change.target.sequence && result.sequence !== change.target.sequence)) {
    throw new MautrixError("missing_receipt", action, true);
  }
  return result.sequence;
}
