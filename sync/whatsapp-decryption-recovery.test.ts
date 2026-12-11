import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { WhatsAppDecryptionRecovery, normalizeWhatsAppPhoneCopy } from "./whatsapp-decryption-recovery";
const key = { remoteJid: "100@g.us", id: "message-a", participant: "200@s.whatsapp.net", fromMe: false };
const envelope = { key, messageTimestamp: 1_700_000_000, message: { conversation: "saved plaintext" } };
function fixture(t: any) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "wa-decryption-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return { recovery: new WhatsAppDecryptionRecovery(directory), directory };
}
test("duplicate ciphertext recovers only its original saved envelope and timestamp", t => {
  const { recovery } = fixture(t);
  const stub = { key, messageTimestamp: 1_800_000_000 };
  assert.equal(recovery.cached(stub, () => envelope), envelope);
  for (const changed of [{ id: "another" }, { remoteJid: "another@g.us" }, { fromMe: true }, { participant: "300@s.whatsapp.net" }]) {
    assert.equal(recovery.cached(stub, () => ({ ...envelope, key: { ...key, ...changed } })), undefined);
  }
  for (const messageTimestamp of [undefined, 0, -1, NaN, Infinity]) {
    assert.equal(recovery.cached(stub, () => ({ ...envelope, messageTimestamp })), undefined);
  }
});
test("failure metadata survives restart without saving plaintext or crypto errors", t => {
  const { recovery, directory } = fixture(t);
  recovery.failed({ key, messageTimestamp: 123, messageStubParameters: ["Invalid MAC secret-session-key"] });
  const restarted = new WhatsAppDecryptionRecovery(directory);
  const [gap] = [...restarted.gaps.values()];
  assert.equal(gap.reason, "authentication-failed");
  assert.equal(gap.timestamp, 123);
  assert.equal(JSON.stringify(gap).includes("secret-session-key"), false);
  restarted.failed({ key, messageTimestamp: 123 });
  assert.equal([...restarted.gaps.values()][0].firstSeenAt, gap.firstSeenAt);
  restarted.resolved({ key });
  assert.equal([...restarted.gaps.values()].length, 1, "a ciphertext stub cannot resolve a gap");
  restarted.resolved({ ...envelope, key: { ...key, id: "another" } });
  assert.equal([...restarted.gaps.values()].length, 1);
  restarted.resolved(envelope);
  assert.equal([...restarted.gaps.values()].length, 0);
});
test("separate account stores cannot recover one another's messages", t => {
  const { recovery, directory } = fixture(t);
  recovery.failed({ key });
  assert.equal([...new WhatsAppDecryptionRecovery(path.join(directory, "other-account")).gaps.values()].length, 0);
});

test("phone recovery uses persisted backoff and resolved messages stop retrying", t => {
  const { recovery, directory } = fixture(t);
  recovery.failed({ key, messageTimestamp: 123 });
  const [gap] = [...recovery.gaps.values()];
  assert.equal(recovery.next(gap.firstSeenAt), undefined);
  const due = gap.firstSeenAt + 61_000;
  assert.ok(recovery.next(due));
  recovery.attempted(gap, due);
  const restarted = new WhatsAppDecryptionRecovery(directory);
  assert.equal(restarted.next(due + 119_000), undefined);
  assert.equal(restarted.next(due + 120_000)?.attempts, 1);
  restarted.resolved(envelope);
  assert.equal(restarted.next(due + 999_999), undefined);
});

test("recovery keeps a gap when durable inbox storage fails and never sends a chat message", async t => {
  const { recovery } = fixture(t);
  const { WhatsAppBaileysAdapter } = await import("./adapters/whatsapp-baileys");
  const adapter: any = Object.create(WhatsAppBaileysAdapter.prototype);
  const sock = { ws: { isOpen: true }, requestPlaceholderResend: async () => { throw Error("unexpected phone request"); } };
  Object.assign(adapter, { decryptionRecovery: recovery, connectionGeneration: 1, sock, stopped: false,
    readMessage: () => envelope, toInbound: async () => ({ messageExternalId: "synthetic" }),
    onMessage: async () => { throw Error("disk unavailable"); }, receiveHealth: { decryptionRecovered() {} } });
  recovery.failed({ key });
  const gap = [...recovery.gaps.values()][0];
  recovery.next = () => gap;
  await assert.rejects(adapter.repairOneDecryption(sock, 1), /disk unavailable/);
  assert.equal([...recovery.gaps.values()].length, 1);
  adapter.onMessage = async (message: any) => assert.equal(message.historical, true);
  await adapter.repairOneDecryption(sock, 1);
  assert.equal([...recovery.gaps.values()].length, 0);
});

test("original encrypted packets survive a restart without persisting plaintext crypto errors", t => {
  const { recovery, directory } = fixture(t);
  const node = { tag: "message", attrs: { id: key.id }, content: [{ tag: "enc", attrs: { type: "skmsg" }, content: Buffer.from("synthetic ciphertext") }] };
  recovery.failed({ key, messageTimestamp: 123 }, node);
  const gap = [...new WhatsAppDecryptionRecovery(directory).gaps.values()][0];
  assert.ok(gap.wire?.includes(key.id));
  recovery.failed({ key });
  assert.equal([...recovery.gaps.values()][0].wire, gap.wire, "a stub replay must keep its original ciphertext");
  for (const file of fs.readdirSync(directory).filter(file => file.endsWith(".enc"))) {
    assert.equal(fs.readFileSync(path.join(directory, file), "utf8").includes(key.id), false);
  }
});

test("a retained packet decrypts when its group key arrives without requesting a phone copy", async t => {
  const { recovery } = fixture(t);
  const { WhatsAppBaileysAdapter } = await import("./adapters/whatsapp-baileys");
  const { proto, BufferJSON } = await import("@whiskeysockets/baileys");
  const body = proto.Message.encode({ conversation: "synthetic recovered body" }).finish();
  const packet = { tag: "message", attrs: { id: key.id, from: key.remoteJid, participant: key.participant, t: "1700000000" },
    content: [{ tag: "enc", attrs: { type: "skmsg" }, content: Buffer.from([1]) }] };
  recovery.failed({ key, messageTimestamp: 1700000000 }, packet);
  const gap = [...recovery.gaps.values()][0];
  assert.equal(Buffer.isBuffer(JSON.parse(gap.wire!, BufferJSON.reviver).content[0].content), true);
  recovery.next = () => gap;
  const adapter: any = Object.create(WhatsAppBaileysAdapter.prototype);
  const persisted: any[] = [];
  const sock = { ws: { isOpen: true }, user: { id: "999@s.whatsapp.net", lid: "888@lid" }, signalRepository: {
    lidMapping: { getLIDForPN: async () => undefined },
    decryptGroupMessage: async () => Buffer.concat([body, Buffer.from([1])]),
  }, requestPlaceholderResend: async () => { throw Error("unexpected phone request"); } };
  Object.assign(adapter, { decryptionRecovery: recovery, connectionGeneration: 1, sock, stopped: false,
    readMessage: () => undefined, toInbound: async (message: any) => ({ body: message.message.conversation, timestamp: message.messageTimestamp }),
    onMessage: async (message: any) => persisted.push(message), receiveHealth: { decryptionRecovered() {} } });
  await adapter.repairOneDecryption(sock, 1);
  assert.deepEqual(persisted, [{ body: "synthetic recovered body", timestamp: 1700000000, historical: true }]);
  assert.equal([...recovery.gaps.values()].length, 0);
});

test("group retry requests only a verified incoming packet once, never an outgoing message", t => {
  const { recovery, directory } = fixture(t);
  recovery.failed({ key, messageTimestamp: 123 });
  const original = [...recovery.gaps.values()][0];
  assert.equal(recovery.groupRetryNode(original), undefined, "phone recovery runs first");
  recovery.attempted(original);
  const attempted = [...recovery.gaps.values()][0];
  assert.deepEqual(recovery.groupRetryNode(attempted), { tag: "message", attrs: { id: key.id, from: key.remoteJid, participant: key.participant, t: "123" } });
  for (const changed of [{ fromMe: true }, { participant: undefined }, { remoteJid: "100@s.whatsapp.net" }]) {
    assert.equal(recovery.groupRetryNode({ ...attempted, key: { ...key, ...changed } }), undefined);
  }
  recovery.senderRetried(attempted);
  const restarted = new WhatsAppDecryptionRecovery(directory);
  assert.equal(restarted.groupRetryNode([...restarted.gaps.values()][0]), undefined);
});

test("a decoded phone copy supersedes the stale ciphertext flag without changing identity or time", () => {
  const restored = { ...envelope, messageStubType: 2, messageStubParameters: ["missing key"] };
  const normalized = normalizeWhatsAppPhoneCopy(restored, "phone-request");
  assert.equal(normalized.messageStubType, undefined);
  assert.equal(normalized.messageStubParameters, undefined);
  assert.equal(normalized.key, restored.key);
  assert.equal(normalized.message, restored.message);
  assert.equal(normalized.messageTimestamp, restored.messageTimestamp);
  assert.equal(restored.messageStubType, 2, "do not mutate Baileys' cached envelope");
  assert.equal(normalizeWhatsAppPhoneCopy(restored), restored, "an uncorrelated partial decrypt must not clear an error");
  const failed = { key, messageStubType: 2 };
  assert.equal(normalizeWhatsAppPhoneCopy(failed, "phone-request"), failed, "an empty phone response is not recovery");
});
