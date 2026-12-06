import assert from "node:assert/strict";
import test from "node:test";
import { mergeConversationPoll } from "./conversation-poll";
import type { ConversationDTO, ConversationPollDTO } from "./types";

test("live profile updates replace Member without erasing contact fields or chat state", () => {
  const current = { id: "chat", pinned: true, folderIds: ["folder"], unread: 2,
    contact: { id: "person", name: "Member", handle: "Member", avatarUrl: null, email: "alex@example.invalid", tags: [{ id: "tag" }] } } as unknown as ConversationDTO;
  const update = { id: "chat", unread: 3, contact: { name: "Alex", handle: "alex", avatarUrl: "https://example.invalid/avatar.png" } } as ConversationPollDTO;
  const merged = mergeConversationPoll(current, update);
  assert.equal(merged.contact.name, "Alex"); assert.equal(merged.contact.handle, "alex");
  assert.equal(merged.contact.email, current.contact.email); assert.deepEqual(merged.contact.tags, current.contact.tags);
  assert.equal(merged.pinned, true); assert.equal(merged.unread, 3);
  assert.equal(mergeConversationPoll(current, { id: "chat" } as ConversationPollDTO).contact.name, "Member");
});
