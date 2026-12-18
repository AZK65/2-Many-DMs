import assert from "node:assert/strict";
import test from "node:test";
import { proto } from "@whiskeysockets/baileys";
import { TypingState } from "./typing";
import { setTyping, typingKey, typingLabel } from "../src/lib/live-typing";
import { WhatsAppBaileysAdapter } from "./adapters/whatsapp-baileys";
import { WhatsAppAdapter } from "./adapters/whatsapp";
import { DiscordBotAdapter } from "./adapters/discord";
import { privateDiscordMessage } from "./discord-search-core";

test("typing is account scoped, canonicalized and expires even if a stop is dropped", t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  const worker = new TypingState(() => setTyping(worker.snapshot()));
  const key = typingKey("a", "42@g.us");
  const person = { chat: "42@g.us", actor: "1@lid", name: "Ava", active: true };
  worker.update("a", person);
  worker.update("a", person);
  assert.equal(typingLabel(key, true), "Ava is typing");
  assert.equal(typingLabel(typingKey("b", person.chat), true), "");
  worker.update("a", { ...person, actor: "2@lid", name: "Sam" });
  assert.equal(typingLabel(key, true), "2 people are typing");
  worker.received("a", { platform: "whatsapp", isGroup: true, direction: "in", chatExternalId: person.chat,
    timestamp: new Date(), messageExternalId: "1", body: "hello", contact: { name: "Team", externalKey: "group", handle: "Team" },
    sender: { externalKey: "whatsapp:1@lid", name: "Ava" } });
  assert.equal(typingLabel(key, true), "Sam is typing");
  worker.update("a", { ...person, chat: "3@s.whatsapp.net", actor: "3@s.whatsapp.net" });
  assert.equal(typingLabel(typingKey("a", "3@c.us"), false), "Typing");
  t.mock.timers.tick(7001);
  assert.deepEqual(worker.snapshot(), []);
  setTyping([{ account: "a", chat: person.chat, remaining: 200 }]);
  assert.equal(typingLabel(key, true), "Someone is typing");
  t.mock.timers.tick(201);
  assert.equal(typingLabel(key, true), "");
});

test("WhatsApp membership stubs and Web notifications use the same native identity", async () => {
  const adapter = new WhatsAppBaileysAdapter({ clientId: "test-group" }) as any;
  const key = { id: "event", remoteJid: "42@g.us", participant: "1@lid" };
  adapter.contacts.set("1@lid", "Ava");
  adapter.contacts.set("2@lid", "Sam");
  const stub = proto.WebMessageInfo.StubType;
  const add = await adapter.toInbound({ key, messageStubType: stub.GROUP_PARTICIPANT_ADD,
    messageStubParameters: [JSON.stringify({ id: "2@lid" })] }, false);
  assert.equal(add.body, "Ava added Sam to the group.");
  assert.equal(add.groupEvent, true);
  const leave = await adapter.toInbound({ key, messageStubType: stub.GROUP_PARTICIPANT_LEAVE,
    messageStubParameters: ["1@lid"] }, false);
  assert.equal(leave.body, "Ava left the group.");
  assert.equal(await adapter.toInbound({ key, messageStubType: stub.GROUP_CHANGE_SUBJECT }, false), null);
  const web = Object.assign(Object.create(WhatsAppAdapter.prototype), {
    client: {}, chatNames: new Map([[key.remoteJid, "Team"]]),
    contactNames: new Map([["1@lid", { name: "Ava" }], ["2@lid", { name: "Sam" }]]),
  });
  const notice = await web.toInbound({ chatId: key.remoteJid, type: "add", id: key, timestamp: 1,
    author: "1@lid", recipientIds: ["2@lid"] }, { downloadAvatar: false });
  assert.equal(notice.body, add.body);
  assert.equal(notice.messageExternalId, add.messageExternalId);
});

test("Discord ignores own or unapproved channel typing and distinguishes authored text from membership", async () => {
  const adapter = new DiscordBotAdapter("fixture") as any;
  adapter.allowedChannelIds = new Set(["123"]);
  adapter.botUser = { id: "1" };
  const updates: unknown[] = [];
  adapter.onTyping = (event: unknown) => updates.push(event);
  for (const [channel_id, user_id] of [["123", "2"], ["123", "1"], ["124", "2"]]) {
    await adapter.handleDispatch("TYPING_START", { channel_id, user_id, guild_id: "8", member: { nick: "Sam" } });
  }
  assert.deepEqual(updates, [{ chat: "123", actor: "2", name: "Sam", active: true }]);
  const chat = { id: "123", type: 3 };
  const author = { id: "2", username: "Sam" };
  const message = { id: "42", channel_id: chat.id, timestamp: new Date().toISOString(), author, mentions: [author] };
  assert.equal(privateDiscordMessage(chat, { ...message, type: 2 }, "1")?.body, "Sam left the group.");
  assert.equal(privateDiscordMessage(chat, { ...message, content: "Sam left the group." }, "1")?.groupEvent, undefined);
});

test("WhatsApp Web observes chat states in an isolated page and ignores the linked user", async () => {
  const { runInNewContext } = await import("node:vm");
  const events = new Map<string, (state: unknown) => void>();
  const states = { on: (key: string, cb: (state: unknown) => void) => events.set(key, cb) };
  const presence = { on() {}, getModelsArray: () => [{ id: { _serialized: "42@g.us" }, chatstates: states }] };
  const window: Record<string, unknown> = { Store: { Presence: presence } };
  const pupPage = {
    evaluate: (fn: string | Function) => runInNewContext(typeof fn === "string" ? fn : `(${fn})()`, { window }),
    exposeFunction: (key: string, fn: unknown) => { window[key] = fn; },
  };
  const updates: unknown[] = [];
  const web = Object.assign(Object.create(WhatsAppAdapter.prototype), {
    client: { pupPage, info: { wid: { _serialized: "1@c.us" } } }, isCurrentClient: () => true,
    contactNames: new Map(), onTyping: (event: unknown) => updates.push(event),
  });
  await web.observeTyping(web.client);
  const person = { id: { _serialized: "2@c.us" }, type: "composing" };
  events.get("add change:type")!({ id: web.client.info.wid, type: "composing" });
  events.get("add change:type")!(person);
  events.get("remove")!(person);
  assert.deepEqual(updates, [true, false].map(active => ({ chat: "42@g.us", actor: "2@c.us", active, name: undefined })));
});
