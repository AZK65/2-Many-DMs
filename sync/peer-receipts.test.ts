import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { PrismaClient } from "@prisma/client";
import { proto } from "@whiskeysockets/baileys";
import { PeerReceipts, type PeerSignal } from "./peer-receipts";
import { peerStatuses } from "../src/lib/peer-receipts";
import type { MessageDTO } from "../src/lib/types";
import { mergeDelivery } from "../src/lib/message-delivery";
import { WhatsAppBaileysAdapter } from "./adapters/whatsapp-baileys";
import { XMautrixAdapter } from "./adapters/x-mautrix";
import { TelegramAdapter } from "./adapters/telegram";

const outgoing = (externalKey: string) => ({ id: externalKey, externalKey, direction: "out" as const,
  deletedAt: null, deliveryStatus: "sent" as const });

test("receipts survive arrival before persistence, replay and out-of-order reads", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "peer-receipts-"));
  const file = path.join(dir, "fixture.db");
  fs.writeFileSync(file, "");
  const url = "file:" + file;
  const db = new PrismaClient({ datasources: { db: { url } } });
  t.after(async () => { await db.$disconnect(); fs.rmSync(dir, { recursive: true, force: true }); });
  execFileSync(process.execPath, [require.resolve("prisma/build/index.js"), "db", "push", "--skip-generate"], {
    env: { ...process.env, DATABASE_URL: url }, stdio: "pipe",
  });
  await db.user.create({ data: { id: "test", email: "fixture@example.org" } });
  for (const platform of ["whatsapp", "telegram", "x"]) {
    await db.account.create({ data: { id: platform, platform, userId: "test" } });
  }
  let signals = 0;
  const writer = new PeerReceipts(db, () => signals++);
  const get = (platform: string, chat: string, keys: string[], isGroup = false, accountId = platform) =>
    peerStatuses(db, { platform, accountId, externalId: chat, contact: { isGroup } }, keys.map(outgoing));
  const wa = "whatsapp:123@c.us:TEST";
  writer.record("whatsapp", "whatsapp", { chat: "123@s.whatsapp.net", id: "TEST", status: "delivered" });
  await writer.flush();
  assert.equal((await get("whatsapp", "123@c.us", [wa])).get(wa), "delivered");
  writer.record("whatsapp", "whatsapp", { chat: "123@c.us", id: "TEST", status: "seen" });
  writer.record("whatsapp", "whatsapp", { chat: "123@c.us", id: "TEST", status: "delivered" });
  writer.record("telegram", "telegram", { chat: "20", through: "100" });
  writer.record("telegram", "telegram", { chat: "20", through: "99" });
  const x = (signal: PeerSignal) => writer.record("x", "x", signal);
  const chat = "10-20";
  x({ chat, through: "1999999999999999999" });
  x({ chat, id: "abc", sequence: "1999999999999999999" });
  x({ chat: "g123", id: "abc", sequence: "9007199254740993" });
  x({ chat: "g123", id: "abc", status: "seen" });
  x({ chat, id: "def", sequence: "2000000000000000000" });
  await writer.flush();
  assert.equal(signals, 2);
  const group = await db.$queryRaw<{ value: string }[]>`SELECT value FROM PeerReceipt WHERE accountId = 'x' AND chat = 'g123'`;
  assert.deepEqual(group, [{ value: "9007199254740993" }]);
  assert.equal((await get("x", "g123", ["x:abc"], true)).size, 0);
  x({ chat, through: "1999999999999999998" });
  await writer.flush();
  assert.equal(signals, 2);
  assert.equal((await get("whatsapp", "123@c.us", [wa])).get(wa), "seen");
  assert.equal((await get("whatsapp", "123@c.us", [wa], true)).size, 0);
  assert.equal((await get("whatsapp", "123@c.us", [wa], false, "other")).size, 0);
  assert.equal((await get("whatsapp", "124@c.us", [wa])).size, 0);
  assert.deepEqual([...(await get("telegram", "20", ["telegram:20:99","telegram:20:100","telegram:20:101","telegram:21:1"]))],
    [["telegram:20:99", "seen"], ["telegram:20:100", "seen"]]);
  assert.deepEqual([...(await get("x", chat, ["x:abc","x:abc:attachment:1","x:def","x:preview:abc","x:pending:123"]))],
    [["x:abc", "seen"], ["x:abc:attachment:1", "seen"]]);
  const message = { ...outgoing(wa), createdAt: new Date().toISOString(), deliveryError: null, peerStatus: "seen" as const };
  assert.equal(mergeDelivery<Omit<typeof message, "peerStatus"> & Pick<MessageDTO, "peerStatus">>(
    message, { ...message, peerStatus: "delivered" }).peerStatus, "seen");
});

test("only remote direct chat confirmations are accepted", async () => {
  const received: PeerSignal[] = [];
  const capture = (signal: PeerSignal) => received.push(signal);
  const wa = Object.assign(Object.create(WhatsAppBaileysAdapter.prototype), { onPeerReceipt: capture, selfJids: new Set() });
  const key = { remoteJid: "123@s.whatsapp.net", id: "A", fromMe: true };
  wa.recordPeerStatus(key, proto.WebMessageInfo.Status.SERVER_ACK);
  wa.recordPeerStatus({ ...key, fromMe: false }, proto.WebMessageInfo.Status.READ);
  wa.recordPeerStatus({ ...key, remoteJid: "123@g.us" }, proto.WebMessageInfo.Status.READ);
  wa.recordPeerStatus(key, proto.WebMessageInfo.Status.READ);
  const x = Object.assign(Object.create(XMautrixAdapter.prototype), { onPeerReceipt: capture, userId: "10" });
  for (const actor of ["10", "30", "20"]) await x.receive({ event: "peer_read", conversationId: "10:20", actor, through: "18" });
  const handlers: Function[] = [];
  const tg = Object.assign(Object.create(TelegramAdapter.prototype), {
    selfId: "10", onPeerReceipt: capture, client: { addEventHandler: (fn: Function, filter?: unknown) => {
      if (!filter) handlers.push(fn);
    } },
  });
  tg.initializeSync();
  for (const fn of handlers) {
    await fn({ className: "UpdateReadHistoryInbox", peer: { userId: 20 }, maxId: 800 });
    await fn({ className: "UpdateReadHistoryOutbox", peer: { userId: 20 }, maxId: 24 });
  }
  tg.recordDialogReceipt({ isUser: true, entity: { id: 20 }, dialog: { readOutboxMaxId: 25 } });
  assert.deepEqual(received, [{ chat: "123@s.whatsapp.net", id: "A", status: "seen" },
    { chat: "10-20", through: "18" }, { chat: "20", through: "24" }, { chat: "20", through: "25" }]);
});
