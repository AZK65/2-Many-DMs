import type { ConversationDTO, ConversationPollDTO } from "./types";

export function mergeConversationPoll(current: ConversationDTO, update: ConversationPollDTO): ConversationDTO {
  return { ...current, ...update, contact: { ...current.contact, ...update.contact } };
}
