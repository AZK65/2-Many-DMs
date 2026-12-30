import { MessageMutationRejected } from "../src/lib/message-mutations";
import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { XMautrixAdapter, type XChangeHandler } from "./adapters/x-mautrix";
import { XHybridAdapter } from "./adapters/x-hybrid";
import { MEDIA_DIR } from "./media";
import type { lookupXQuote } from "./x-native-send";
import { XPinMemory } from "./x-pin-memory";
import { ConnectorOperations } from "./connector-operations";
import { ConnectorResync } from "./connector-resync";
import { MautrixError, type MautrixEvent, type MautrixRPC } from "./x-mautrix-process";
import type { InboundMessage } from "./adapters/types";

function deferred<T>() { let resolve!: (value: T) => void; let reject!: (error: Error) => void; const promise = new Promise<T>((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; }

test("verified PIN and live messages remain usable when initial inbox history fails", async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "mautrix-unlock-test-"));
  const inbox = deferred<any>();
  let firstInbox = true;
  const calls: string[] = [];
  const messages: InboundMessage[] = [];
  let emit!: (event: MautrixEvent) => Promise<void>;
  const rpc: MautrixRPC = { request: async <T>(method: string, args?: any) => {
    calls.push(method);
    if (method === "start") return { userId: "100" } as T;
    if (method === "requests") return { cursor: "", hasMore: false, count: 0, total: 0 } as T;
    if (method === "unlock") return { ready: true } as T;
    if (method === "inbox") {
      if (firstInbox) { firstInbox = false; return inbox.promise; }
      return { maxSequence: "900", cursor: { pull_finished: true } } as T;
    }
    if (method === "send") return { messageId: args.messageId, timestamp: "1790000000000" } as T;
    if (method === "history") return { cursor: "800", hasMore: false, count: 0 } as T;
    throw new Error(`Unexpected ${method}`);
  }, stop: async () => {} };
  const adapter = new XMautrixAdapter({ accountId: "fixture", checkpoint: path.join(directory, "checkpoint.json"),
    session: { authToken: "synthetic", ct0: "synthetic" }, rpcFactory: handler => { emit = handler; return rpc; } });
  t.after(async () => { await adapter.stop(); fs.rmSync(directory, { recursive: true, force: true }); });
  await adapter.start(async message => { messages.push(message); });
  const unlocked = await adapter.unlockChat("0000");
  assert.equal(unlocked.state, "unlocked");
  assert.equal(unlocked.pinVerified, true);
  assert.equal(adapter.getStatus().sync?.lastCheckedAt, undefined);
  inbox.reject(new MautrixError("timeout", "inbox"));
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(adapter.getStatus().state, "ready");
  assert.equal(adapter.getStatus().unlock?.state, "unlocked");
  await emit({ event: "conversation", conversation: { conversation_id: "100:200", participants_results: [
    { rest_id: "200", result: { core: { name: "Test Person", screen_name: "test" } } },
  ] } });
  await emit({ event: "message", nativeId: "live-after-history-failure", historical: false,
    message: { conversation_id: "100:200", time: "1790000000000", message_data: { sender_id: "200", text: "Synthetic live receipt" } } });
  assert.equal(messages.length, 1);
  assert.match((await adapter.send("100-200", "Synthetic send")).messageExternalId, /^x:/);
  await adapter.resync();
  assert.ok(adapter.getStatus().sync?.lastCheckedAt);
  assert.equal(calls.filter(method => method === "unlock").length, 1);
});

test("a rejected PIN never starts inbox history or confirms a live connection", async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "mautrix-rejected-test-"));
  const calls: string[] = [];
  const adapter = new XMautrixAdapter({ accountId: "fixture", checkpoint: path.join(directory, "checkpoint.json"),
    session: { authToken: "synthetic", ct0: "synthetic" }, rpcFactory: () => ({ request: async <T>(method: string) => {
      calls.push(method);
      if (method === "start") return { userId: "100" } as T;
      throw new MautrixError("incorrect_pin", method);
    }, stop: async () => {} }) });
  t.after(async () => { await adapter.stop(); fs.rmSync(directory, { recursive: true, force: true }); });
  await adapter.start(async () => {});
  const result = await adapter.unlockChat("0000");
  assert.equal(result.state, "rejected");
  assert.notEqual(result.pinVerified, true);
  assert.deepEqual(calls, ["start", "unlock"]);
  assert.equal(adapter.getStatus().state, "disconnected");
});

async function fixture(t: any, custom?: (method: string, args: any) => Promise<any>, requests?: (args: any) => Promise<any>, browserFactory?: () => ReturnType<typeof fakeConnector>, lookupQuote?: typeof lookupXQuote, nativeSendVersion=2, onChange?: XChangeHandler) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "mautrix-test-"));
  const checkpoint = path.join(directory, "checkpoint.json");
  const messages: InboundMessage[] = [];
  const calls: { method: string; args: any }[] = [];
  let emit!: (event: MautrixEvent) => Promise<void>;
  const rpc: MautrixRPC = { request: async <T>(method: string, args?: any) => {
    calls.push({ method, args });
    if (method === "start") return { userId: "100", handle: "self", nativeSendVersion } as T;
    if (method === "requests") return requests ? requests(args) : { cursor: "", hasMore: false, count: 0, total: 0 } as T;
    if (method === "unlock") return { ready: true } as T;
    if (method === "inbox") return { maxSequence: "500", cursor: { pull_finished: true } } as T;
    if (custom) return custom(method, args);
    throw new Error(`Unexpected ${method}`);
  }, stop: async () => {} };
  const adapter = new XMautrixAdapter({ accountId: "fixture", session: { authToken: "synthetic", ct0: "synthetic" }, checkpoint, lookupQuote, onChange, rpcFactory: event => { emit = event; return rpc; } });
  const hybrid = new XHybridAdapter({ accountId: "fixture", primary: adapter,
    browserFactory: browserFactory || (() => assert.fail("unexpected browser fallback")) });
  t.after(async () => { await hybrid.stop(); fs.rmSync(directory, { recursive: true, force: true }); });
  await hybrid.start(async m => { messages.push(m); });
  await hybrid.unlockChat("0000");
  await emit({ event: "conversation", conversation: { conversation_id: "100:200", participants_results: [{ rest_id: "200", result: { core: { name: "Test Person", screen_name: "test" } } }] } });
  return { adapter, hybrid, emit, calls, messages, checkpoint };
}

test("group membership and typing arrive separately from X messages", async t => {
  const f = await fixture(t);
  const typing: unknown[] = [];
  f.adapter.onTyping = event => typing.push(event);
  await f.emit({ event: "conversation", conversation: { conversation_id: "g1", group_metadata: { group_name: "Team" },
    group_members_results: [{ rest_id: "200", result: { core: { name: "Sam" } } }] } });
  await f.emit({ event: "typing", conversationId: "g1", actor: "100" });
  await f.emit({ event: "typing", conversationId: "g1", actor: "200" });
  assert.deepEqual(typing, [{ chat: "g1", actor: "200", name: "Sam", active: true }]);
  assert.equal(f.messages.length, 0);
  const membership = { conversation_id: "g1", time: "1790000000000", participants: [{ user_id: "200" }] };
  await f.emit({ event: "join", membership: { ...membership, sender_id: "100", id: "700" } });
  await f.emit({ event: "leave", membership: { ...membership, id: "701" } });
  assert.deepEqual(f.messages.map(m => m.groupEvent && m.body), ["You added Sam to the group.", "Sam left the group."]);
});

test("live receipt and confirmed send finish while an older history request remains blocked", async t => {
  const history = deferred<any>();
  const f = await fixture(t, async (method, args) => method === "history" ? history.promise : { messageId: args.messageId, timestamp: "1790000000000" });
  const backfill = f.adapter.restoreNext();
  const nativeId = "352be8ea-7208-486c-93b5-f921e4469268";
  await f.emit({ event: "message", nativeId, historical: false, message: { conversation_id: "100:200", id: "900", time: "1790000000000", message_data: { sender_id: "200", text: "Live while restoring" } } });
  assert.equal(f.messages[0].messageExternalId, `x:${nativeId}`);
  assert.equal(f.messages[0].chatExternalId, "100-200");
  assert.equal(f.messages[0].historical, false);
  const receipt = await f.adapter.send("100-200", "Synthetic send");
  assert.match(receipt.messageExternalId, /^x:[\da-f-]{36}$/);
  assert.equal(f.calls.find(c => c.method === "send")!.args.conversation, "100:200");
  assert.equal(f.adapter.getStatus().sync?.pendingChats, 1);
  history.resolve({ cursor: "600", count: 25, hasMore: true }); await backfill;
  assert.equal(JSON.parse(fs.readFileSync(f.checkpoint, "utf8")).jobs[0][1].cursor, "600");
});

test("failed and repeating history pages retain their checkpoint and retry instead of declaring completion", async t => {
  const f = await fixture(t, async () => { throw new MautrixError("rate_limited", "history"); });
  await f.adapter.restoreNext();
  const saved = JSON.parse(fs.readFileSync(f.checkpoint, "utf8"));
  assert.equal(saved.jobs[0][1].cursor, "");
  assert.equal(saved.completed.length, 0);
  assert.equal(f.adapter.getStatus().sync?.blockedChats, 1);
});

test("opening a chat fetches its newest window without resetting older history", async t => {
  let n = 0;
  const f = await fixture(t, async () => ({ cursor: ++n === 1 ? "600" : "950", count: 25, hasMore: true }));
  await f.adapter.restoreNext();
  f.adapter.refreshRecent("100-200"); await (f.adapter as any).restoreRecent();
  const history = f.calls.filter(c => c.method === "history");
  assert.equal(history[1].args.cursor, "");
  assert.equal(JSON.parse(fs.readFileSync(f.checkpoint, "utf8")).jobs[0][1].cursor, "600");
});

test("opening a recent chat bypasses a blocked older page without rewinding history", async t => {
  const old = deferred<any>();
  const f = await fixture(t, async (_method, args) => args.cursor === "600" ? old.promise : { cursor: "600", count: 25, hasMore: true });
  await f.adapter.restoreNext();
  const restoring = f.adapter.restoreNext();
  f.adapter.refreshRecent("100-200");
  await (f.adapter as any).restoreRecent();
  assert.deepEqual(f.calls.filter(c => c.method === "history").map(c => c.args.cursor), ["", "600", ""]);
  assert.equal(JSON.parse(fs.readFileSync(f.checkpoint, "utf8")).jobs[0][1].cursor, "600");
  old.resolve({ cursor: "400", count: 25, hasMore: true }); await restoring;
  assert.equal(JSON.parse(fs.readFileSync(f.checkpoint, "utf8")).jobs[0][1].cursor, "400");
});

test("foreground recent checks satisfy the queue and remain bounded during failures", async t => {
  const f = await fixture(t, async () => ({ cursor: "600", count: 25, hasMore: true }));
  f.adapter.refreshRecent("100-200");
  await (f.adapter as any).restoreRecent();
  assert.equal(f.adapter.getStatus().sync?.history?.recentPending, 0);
  assert.equal(f.adapter.getStatus().sync?.chats?.[0].phase, "older");
  (f.adapter as any).rpc.request = async () => { throw new MautrixError("rate_limited", "history"); };
  f.adapter.refreshRecent("100-200");
  await (f.adapter as any).restoreRecent();
  assert.ok(f.adapter.getStatus().sync!.retryAt! > Date.now());
  let calls = 0;
  (f.adapter as any).rpc.request = async () => { calls++; };
  await (f.adapter as any).restoreRecent();
  assert.equal(calls, 0);
  assert.equal(JSON.parse(fs.readFileSync(f.checkpoint, "utf8")).jobs[0][1].cursor, "600");
});

test("saved placeholder profiles still fetch exact conversation metadata", async t => {
  const f = await fixture(t, async method => {
    assert.equal(method, "conversation");
    return { conversation_id: "100:300", participants_results: [{ rest_id: "300", result: { core: { name: "Alex", screen_name: "alex" } } }] };
  });
  (f.adapter as any).savedContacts.set("100-300", { name: "Member", handle: "Member", isGroup: false });
  await f.emit({ event: "message", nativeId: "profile-saved", message: { conversation_id: "100:300", time: "1790000000000", message_data: { sender_id: "300", text: "Synthetic" } } });
  assert.equal(f.messages[0].contact.name, "Alex");
  assert.equal(f.calls.filter(c => c.method === "conversation").length, 1);
});

test("completed chats are not requeued by another inbox snapshot", async t => {
  const f = await fixture(t, async () => ({ cursor: "10", count: 1, hasMore: false }));
  await f.adapter.restoreNext();
  await f.emit({ event: "conversation", conversation: { conversation_id: "100:200" } });
  assert.equal(f.adapter.getStatus().sync?.pendingChats, 0);
});

test("unsupported messages persist exact repair entries while other chats continue", async t => {
  const f = await fixture(t, async () => ({ cursor: "10", count: 1, hasMore: false }));
  await f.adapter.restoreNext();
  assert.equal(f.adapter.getStatus().sync?.pendingChats, 0);
  await f.emit({ event: "unsupported", conversationId: "100:200", sequenceId: "900" });
  const saved = JSON.parse(fs.readFileSync(f.checkpoint, "utf8"));
  assert.deepEqual(saved.unsupportedEvents, [["900", "100-200"]]);
  assert.equal(saved.completed.includes("100-200"), false);
  assert.equal(f.adapter.getStatus().sync?.blockedChats, 1);
  assert.equal(f.messages.length, 0);
  await f.emit({ event: "conversation", conversation: { conversation_id: "100:300" } });
  await f.adapter.restoreNext();
  assert.equal(f.calls.filter(c => c.method === "history").at(-1)?.args.conversation, "100:300");
  assert.equal(f.adapter.getStatus().sync?.pendingChats, 1);
  // A new, unrelated message in the affected chat must not erase its gap.
  await f.emit({ event: "message", nativeId: "newer", message: { id: "901", conversation_id: "100:200", time: "1790000000000", message_data: { sender_id: "200", text: "New message" } } });
  assert.equal(f.messages.length, 1);
  assert.equal(JSON.parse(fs.readFileSync(f.checkpoint, "utf8")).unsupportedEvents.length, 1);
  await f.emit({ event: "message", nativeId: "recovered", message: { id: "900", conversation_id: "100:200", time: "1790000000000", message_data: { sender_id: "200", text: "Recovered message" } } });
  assert.deepEqual(JSON.parse(fs.readFileSync(f.checkpoint, "utf8")).unsupportedEvents, []);
  await f.adapter.restoreNext();
  assert.equal(f.adapter.getStatus().sync?.pendingChats, 0);
});

test("unsupported history cannot complete or advance a page, and survives restart", async t => {
  const history = deferred<any>();
  const f = await fixture(t, async () => history.promise);
  const restoring = f.adapter.restoreNext();
  await f.emit({ event: "unsupported", conversationId: "100:200", sequenceId: "900" });
  history.resolve({ cursor: "800", count: 1, hasMore: false });
  await restoring;
  let saved = JSON.parse(fs.readFileSync(f.checkpoint, "utf8"));
  assert.equal(saved.jobs[0][1].cursor, "");
  assert.equal(saved.completed.includes("100-200"), false);
  await f.adapter.stop();
  const restored = new XMautrixAdapter({ accountId: "fixture", checkpoint: f.checkpoint,
    session: { authToken: "synthetic", ct0: "synthetic" }, rpcFactory: () => ({ request: async <T>() => ({ userId: "100" } as T), stop: async () => {} }) });
  t.after(() => restored.stop());
  await restored.start(async () => {});
  assert.equal(restored.getStatus().sync?.blockedChats, 1);
  assert.equal((restored as any).unsupportedEvents.get("900"), "100-200");
});

test("repair storage failure rejects acknowledgement and invalid identities are rejected", async t => {
  const f = await fixture(t);
  await assert.rejects(f.emit({ event: "unsupported", conversationId: "100:200", sequenceId: "invalid" }), /identity/);
  fs.unlinkSync(f.checkpoint);
  fs.mkdirSync(f.checkpoint);
  await assert.rejects(f.emit({ event: "unsupported", conversationId: "100:200", sequenceId: "900" }));
  assert.equal(f.messages.length, 0);
});

test("resolved direct profiles replace saved loading labels and include the peer avatar", async t => {
  const f = await fixture(t);
  (f.adapter as any).savedContacts.set("100-200", { name: "Member", handle: "Member", isGroup: false });
  await f.emit({ event: "conversation", conversation: { conversation_id: "100:200", participants_results: [
    { rest_id: "100", result: { core: { name: "Me" }, avatar: { image_url: "https://pbs.twimg.com/profile_images/self.jpg" } } },
    { rest_id: "200", result: { core: { name: "Alex", screen_name: "alex" }, avatar: { image_url: "https://pbs.twimg.com/profile_images/peer.jpg" } } },
  ] } });
  await f.emit({ event: "message", nativeId: "profile", message: { conversation_id: "100:200", time: "1790000000000", message_data: { sender_id: "200", text: "Synthetic" } } });
  assert.equal(f.messages[0].contact.name, "Alex");
  assert.equal(f.messages[0].contact.handle, "alex");
  assert.equal(f.messages[0].contact.avatarUrl, "https://pbs.twimg.com/profile_images/peer.jpg");
  assert.equal(f.calls.filter(c => c.method === "conversation").length, 0);
});

test("latest inbox checks do not wait for or replace the older inbox continuation", async t => {
  const f = await fixture(t);
  const older = { cursor: { cursor_id: "old-page", graph_snapshot_id: "old-snapshot" } };
  (f.adapter as any).inboxContinuation = older;
  await (f.adapter as any).refreshInbox();
  assert.deepEqual(f.calls.filter(c => c.method === "inbox").at(-1)?.args, { cursor: "500" });
  assert.deepEqual(JSON.parse(fs.readFileSync(f.checkpoint, "utf8")).continuation, older);
});

test("photo downloads do not delay live message storage or sends", async t => {
  const media = deferred<any>();
  const f = await fixture(t, async method => method === "media" ? media.promise : { messageId: "confirmed", timestamp: "1790000000000" });
  await f.emit({ event: "message", nativeId: "photo-fixture", message: { conversation_id: "100:200", time: "1790000000000", message_data: { sender_id: "200", attachment: { photo: { media_hash_key: "synthetic" } } } } });
  assert.equal(f.messages[0].media?.type, "image");
  assert.equal(f.messages[0].media?.url, null);
  assert.equal((await f.adapter.send("100-200", "Text")).messageExternalId, "x:confirmed");
  media.reject(new Error("Synthetic missing file"));
});

test("X request photos use the DM link even with a hash, preserve the caption and reuse the local file", async t => {
  const id = randomUUID();
  const file = path.join(MEDIA_DIR, "x_fixture_" + id + ".jpg");
  t.after(() => fs.rmSync(file, { force: true }));
  const photoUrl = "https://ton.x.com/i/ton/data/dm/111/222/test.jpg";
  const photo = { media_url_https: photoUrl, media_hash_key: "legacy", filename: "test.jpg" };
  const event = { event: "message", nativeId: id, attachments: [{ photo }], message: {
    id: "123456", conversation_id: "100:200", time: "1790000000000", trusted: false,
    message_data: { sender_id: "200", text: "Caption" },
  } };
  const f = await fixture(t, async () => ({ data: "YWJj", mime: "image/jpeg" }));
  await f.emit(event);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.calls.filter(c => c.method === "media").map(c => c.args), [{ conversation: "100:200", photoUrl }]);
  assert.equal(f.messages[0].media?.url, null);
  const url = "/media/" + path.basename(file);
  assert.equal(f.messages.at(-1)?.media?.url, url);
  await f.emit(event);
  assert.equal(f.messages.at(-1)?.media?.url, url);
  assert.equal(f.calls.filter(c => c.method === "media").length, 1);
  assert.ok(f.messages.every(m => m.body === "Caption" && m.inboxCategory === "spam" && m.messageExternalId === "x:" + id));
  assert.ok(!JSON.stringify(f.messages).includes(photoUrl));
  fs.unlinkSync(file);
  await f.emit({ ...event, attachments: [{ photo: { media_url_https: photoUrl } }] });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.calls.filter(c => c.method === "media").length, 2);
  assert.ok(fs.existsSync(file));
  assert.equal(f.calls.some(c => c.method.startsWith("send") || c.method === "prepareRequest"), false);
});

test("an X photo carrying key metadata can only use the encrypted downloader", async t => {
  const f = await fixture(t, async () => { throw new Error("synthetic key unavailable"); });
  const photo = { media_url_https: "https://ton.x.com/i/ton/data/dm/111/222/test.jpg", media_hash_key: "encrypted" };
  for (const [i, field] of ["message", "data", "attachment"].entries()) {
    await f.emit({ event: "message", nativeId: randomUUID(), attachmentKeyInfo: field === "attachment" ? { index: 1 } : undefined,
      message: { id: String(800 + i), conversation_id: "100:200", time: "1790000000000",
        conversation_key_version: field === "message" ? "2" : undefined,
        message_data: { sender_id: "200", attachment: { photo }, conversation_key_version: field === "data" ? "3" : undefined } } });
  }
  await new Promise(resolve => setImmediate(resolve));
  const calls = f.calls.filter(c => c.method === "media");
  assert.equal(calls.length, 3);
  assert.ok(calls.every(c => !c.args.photoUrl && c.args.mediaHash === "encrypted"));
  assert.deepEqual(calls.map(c => c.args.keyVersion), ["2", "3", undefined]);
  assert.deepEqual(calls[2].args.attachmentKeyInfo, { index: 1 });
});

test("manual X media repair joins a download, then targets one exact sequence after failure", async t => {
  const id = randomUUID();
  const file = path.join(MEDIA_DIR, "x_fixture_" + id + ".png");
  t.after(() => fs.rmSync(file, { force: true }));
  const photo = { event: "message", nativeId: id, historical: true, message: { id: "9007199254740995", conversation_id: "100:200",
    time: "1790000000000", message_data: { sender_id: "200", attachment: { photo: { media_hash_key: "fixture", media_url_https: "https://ton.x.com/i/ton/data/dm/111/222/test.png" } } } } };
  const first = deferred<any>();
  let downloads = 0;
  let replay!: () => Promise<void>;
  const f = await fixture(t, async (method, args) => {
    if (method === "history") {
      assert.deepEqual(args, { conversation: "100:200", messageId: id, cursor: "9007199254740996" });
      await replay();
      return { hasMore: true, cursor: "55" };
    }
    assert.equal(method, "media");
    assert.deepEqual(args, { conversation: "100:200", photoUrl: "https://ton.x.com/i/ton/data/dm/111/222/test.png" });
    return ++downloads === 1 ? first.promise : { data: "YWJj", mime: "image/png" };
  });
  replay = () => f.emit(photo);
  await replay();
  const pending = f.hybrid.recoverMedia("100-200", "x:" + id);
  first.reject(new Error("fixture timeout"));
  await assert.rejects(pending, /fixture timeout/);
  await assert.rejects(f.hybrid.recoverMedia("200-300", "x:" + id), /verified/);
  await assert.rejects(f.hybrid.recoverMedia("100-300", "x:" + id, { automatic: true }), /deferred/);
  await f.hybrid.recoverMedia("100-200", "x:" + id);
  assert.equal(downloads, 2);
  assert.equal(f.calls.filter(c => c.method === "history").length, 1);
  assert.equal(f.messages.at(-1)?.media?.url, "/media/" + path.basename(file));
  assert.equal(fs.readFileSync(file, "utf8"), "abc");
  assert.equal(f.calls.some(c => c.method.startsWith("send") || c.method === "prepareRequest"), false);
});

test("manual X media repair cannot report success on an unrelated history page", async t => {
  const f = await fixture(t, async () => ({ hasMore: false }));
  await assert.rejects(f.hybrid.recoverMedia("100-200", "x:" + randomUUID()), /did not return/);
  assert.equal(f.calls.filter(c => c.method === "history").length, 1);
  assert.equal(f.hybrid.getStatus().state, "ready");
});

test("recent history continues promptly while older pages use a slower bounded pace", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_790_000_000_000 });
  let cursor = 800;
  const f = await fixture(t, async () => ({ cursor: String(cursor -= 100), count: 25, hasMore: true }));
  const flush = () => new Promise<void>(resolve => setImmediate(resolve));
  t.mock.timers.tick(0); await flush();
  assert.equal(f.calls.filter(c => c.method === "history").length, 1);
  t.mock.timers.tick(499); await flush();
  assert.equal(f.calls.filter(c => c.method === "history").length, 1);
  t.mock.timers.tick(1); await flush();
  assert.equal(f.calls.filter(c => c.method === "history").length, 2);
  t.mock.timers.tick(2999); await flush();
  assert.equal(f.calls.filter(c => c.method === "history").length, 2);
  t.mock.timers.tick(1); await flush();
  assert.equal(f.calls.filter(c => c.method === "history").length, 3);
});

test("faster scheduling keeps rate-limit cooldowns and does not report failed pages as progress", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_790_000_000_000 });
  const f = await fixture(t, async () => { throw new MautrixError("rate_limited", "history"); });
  const flush = () => new Promise<void>(resolve => setImmediate(resolve));
  t.mock.timers.tick(0); await flush();
  assert.equal(f.adapter.getStatus().sync?.history?.pagesFetched, 0);
  t.mock.timers.tick(59_999); await flush();
  assert.equal(f.calls.filter(c => c.method === "history").length, 1);
  t.mock.timers.tick(1); await flush();
  assert.equal(f.calls.filter(c => c.method === "history").length, 2);
  t.mock.timers.tick(119_999); await flush();
  assert.equal(f.calls.filter(c => c.method === "history").length, 2);
  const checkpoint = JSON.parse(fs.readFileSync(f.checkpoint, "utf8"));
  assert.equal(checkpoint.rateLimitLevel, 2);
  assert.equal(checkpoint.retryAt, 1_790_000_180_000);
  t.mock.timers.tick(1); await flush();
  assert.equal(f.calls.filter(c => c.method === "history").length, 3);
});

test("newer chats load first and recent progress advances before entire histories finish", async t => {
  const f = await fixture(t, async () => ({ cursor: "600", count: 25, hasMore: true }));
  await f.emit({ event: "conversation", conversation: { conversation_id: "100:300" } });
  await f.emit({ event: "message", nativeId: "newer", historical: true,
    message: { conversation_id: "100:300", time: "1790000000000", message_data: { sender_id: "300", text: "Newest chat" } } });
  await f.adapter.restoreNext();
  assert.equal(f.calls.filter(c => c.method === "history")[0].args.conversation, "100:300");
  const sync = f.adapter.getStatus().sync!;
  assert.equal(sync.pendingChats, 2);
  assert.equal(sync.history?.recentReady, 1);
  assert.equal(sync.history?.recentPending, 1);
  assert.equal(sync.history?.olderPending, 1);
  assert.equal(sync.history?.completed, 0);
  assert.equal(sync.history?.pagesFetched, 1);
});

test("older pages rotate between chats and discovery instead of waiting for the whole inbox", async t => {
  const f = await fixture(t, async (_method, args) => ({ cursor: args.cursor ? "400" : "600", count: 25, hasMore: true }));
  await f.emit({ event: "conversation", conversation: { conversation_id: "100:300" } });
  await f.adapter.restoreNext(); await f.adapter.restoreNext();
  (f.adapter as any).inboxContinuation = { cursor: { cursor_id: "old-page", graph_snapshot_id: "snapshot" } };
  const offset = f.calls.length;
  await f.adapter.restoreNext(); await f.adapter.restoreNext(); await f.adapter.restoreNext();
  assert.deepEqual(f.calls.slice(offset).map(c => [c.method, c.args.conversation]), [["history", "100:200"], ["inbox", undefined], ["history", "100:300"]]);
});

test("an explicit older-history request takes priority without resetting its cursor", async t => {
  const f = await fixture(t, async (_method, args) => ({ cursor: args.cursor ? "400" : "600", count: 25, hasMore: true }));
  await f.adapter.restoreNext();
  await f.emit({ event: "conversation", conversation: { conversation_id: "100:300" } });
  await f.adapter.requestHistory("100-200");
  await f.adapter.restoreNext();
  assert.deepEqual(f.calls.filter(c => c.method === "history").at(-1)?.args, { conversation: "100:200", cursor: "600" });
});

function fakeConnector(overrides: any = {}) {
  return { platform: "x" as const, start: async () => {}, stop: async () => {}, send: async () => ({ messageExternalId: "x:confirmed", timestamp: new Date().toISOString() }), unlockChat: async () => ({ state: "unlocked" as const, updatedAt: Date.now() }), getStatus: () => ({ platform: "x" as const, state: "ready" as const }), ...overrides };
}

function savedPin(armed = true) {
  return new XPinMemory(async command => {
    if (command === "take" && armed) { armed = false; return { pin: "0123" }; }
    if (command === "resume") armed = true;
    return { saved: true, autoUnlock: armed };
  }, true);
}

function freshPrimary(overrides: any = {}) {
  let unlocked = false;
  return fakeConnector({
    unlockChat: async (pin: string) => {
      assert.equal(pin, "0123");
      unlocked = true;
      return { state: "unlocked", pinVerified: true };
    },
    getStatus: () => unlocked
      ? { platform: "x", state: "ready", unlock: { state: "unlocked" }, detail: "Primary" }
      : { platform: "x", state: "starting", unlock: { state: "required" } },
    ...overrides,
  });
}

test("a fallback browser returns to a fresh live connector after idle, preserving events and single ownership", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const closed = deferred<void>(), closing = deferred<void>();
  const order: string[] = [];
  const primary = freshPrimary({ start: async () => { order.push("primary"); } });
  const browser = fakeConnector({
    send: async () => { order.push("browser send"); return { messageExternalId: "x:browser" }; },
    stop: async () => { closing.resolve(); await closed.promise; order.push("closed"); },
  });
  const adapter = new XHybridAdapter({ accountId: "fixture", primary: fakeConnector(), pinMemory: savedPin(),
    primaryFactory: () => primary, browserFactory: () => browser });
  t.after(() => adapter.stop());
  adapter.onTyping = () => order.push("typing");
  adapter.onPeerReceipt = () => order.push("receipt");
  await adapter.start(async () => {});
  await adapter.useBrowser();
  await adapter.send("100-200", "During fallback");
  t.mock.timers.tick(29_999);
  assert.equal(adapter.primaryRecoveryDue(), false);
  t.mock.timers.tick(1);
  assert.equal(adapter.primaryRecoveryDue(), true);
  const recovery = adapter.restorePrimary();
  await closing.promise;
  assert.equal(adapter.restorePrimary(), recovery);
  assert.equal(adapter.getStatus().state, "starting");
  await assert.rejects(adapter.send("100-200", "During handoff"), /reconnecting/);
  assert.deepEqual(order, ["browser send"]);
  closed.resolve();
  await recovery;
  assert.equal(adapter.getStatus().detail, "Primary");
  assert.equal(adapter.primaryRecoveryDue(), false);
  browser.onTyping({}); browser.onPeerReceipt({});
  primary.onTyping({}); primary.onPeerReceipt({});
  assert.deepEqual(order, ["browser send", "closed", "primary", "typing", "receipt"]);
  assert.equal((await adapter.send("100-200", "Next")).messageExternalId, "x:confirmed");
});

test("ready browser with a failed composer recovers on the next check without replay or waiting for old history", async t => {
  const history = deferred<void>(), sent = deferred<any>();
  let tries = 0;
  const send = () => { tries++; return sent.promise; };
  const adapter = new XHybridAdapter({ accountId: "fixture", primary: fakeConnector(), pinMemory: savedPin(),
    primaryFactory: () => freshPrimary({ send }), browserFactory: () => fakeConnector({ send, start: () => history.promise }) });
  t.after(() => adapter.stop());
  await adapter.start(async () => {});
  const switching = adapter.useBrowser();
  await Promise.resolve();
  assert.equal(adapter.getStatus().state, "ready");
  const sending = adapter.send("100-200", "Only once");
  assert.equal(await adapter.restorePrimary(true), false);
  sent.reject(new Error("preparing message failed"));
  await assert.rejects(sending, /preparing/);
  assert.equal(adapter.primaryRecoveryDue(), true);
  await adapter.restorePrimary();
  assert.equal(adapter.getStatus().detail, "Primary");
  history.resolve(); await switching;
  assert.equal(tries, 1);
});

test("X resync restores the primary immediately when idle and respects the worker send lock", async t => {
  const adapter = new XHybridAdapter({ accountId: "fixture", primary: fakeConnector(), pinMemory: savedPin(),
    primaryFactory: () => freshPrimary(), browserFactory: () => fakeConnector() });
  t.after(() => adapter.stop());
  await adapter.start(async () => {}); await adapter.useBrowser();
  const operations = new ConnectorOperations<import("./adapters/types").Adapter>();
  const resync = new ConnectorResync(new Map([["fixture", adapter]]), operations);
  await operations.send(adapter, async () => assert.throws(() => resync.start("fixture"), /sending/));
  assert.equal(resync.start("fixture").busy, true);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(resync.get("fixture")?.phase, "ready");
  assert.equal(adapter.getStatus().detail, "Primary");
});

test("primary and browser cooldowns, user sign-in, and paused Keychain entries prevent handoff", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const until = Date.now() + 90_000;
  let unlock: string | undefined, stops = 0;
  const adapter = new XHybridAdapter({ accountId: "fixture", pinMemory: savedPin(false),
    primary: fakeConnector({ getStatus: () => ({ state: "ready", sync: { retryAt: until } }) }),
    primaryFactory: () => assert.fail("must not start"),
    browserFactory: () => fakeConnector({ stop: async () => { stops++; },
      getStatus: () => ({ state: "ready", unlock: unlock && { state: unlock }, sync: { retryAt: until + 10_000 } }) }) });
  t.after(() => adapter.stop());
  await adapter.start(async () => {}); await adapter.useBrowser();
  t.mock.timers.tick(89_999);
  assert.equal(await adapter.restorePrimary(true), false);
  t.mock.timers.tick(1);
  assert.equal(adapter.primaryRecoveryDue(), false);
  t.mock.timers.tick(10_000);
  for (unlock of ["login-required", "rejected", "error", "verifying"]) {
    assert.equal(adapter.primaryRecoveryDue(), false);
  }
  unlock = "unlocked";
  assert.equal(adapter.primaryRecoveryDue(), true);
  assert.equal(await adapter.restorePrimary(), false);
  assert.equal(stops, 0);
});

test("a rejected saved PIN restores the browser and is never submitted twice", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  let attempts = 0, browsers = 0;
  const memory = savedPin();
  const adapter = new XHybridAdapter({ accountId: "fixture", primary: fakeConnector(), pinMemory: memory,
    primaryFactory: () => freshPrimary({ unlockChat: async () => { attempts++; return { state: "rejected" }; } }),
    browserFactory: () => { browsers++; return fakeConnector(); } });
  t.after(() => adapter.stop());
  await adapter.start(async () => {}); await adapter.useBrowser();
  await adapter.restorePrimary(true);
  assert.equal((await memory.status()).autoUnlock, false);
  assert.match(adapter.getStatus().detail || "", /browser/);
  t.mock.timers.tick(900_000);
  await adapter.restorePrimary();
  assert.equal(attempts, 1);
  assert.equal(browsers, 2);
});

test("bridge exit and failed startup back off, then recover without acting on stale exit signals", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const exits: Array<() => void> = [];
  const adapter = new XHybridAdapter({ accountId: "fixture", pinMemory: savedPin(), browserFactory: () => fakeConnector(),
    primaryFactory: exit => {
      exits.push(exit);
      return freshPrimary({ start: async () => { if (exits.length === 2) throw new Error("offline"); } });
    } });
  t.after(() => adapter.stop());
  await adapter.start(async () => {});
  exits[0](); await adapter.useBrowser();
  t.mock.timers.tick(59_999);
  assert.equal(adapter.primaryRecoveryDue(), false);
  t.mock.timers.tick(1);
  await adapter.restorePrimary();
  assert.match(adapter.getStatus().detail || "", /browser/);
  t.mock.timers.tick(119_999);
  assert.equal(adapter.primaryRecoveryDue(), false);
  t.mock.timers.tick(1);
  await adapter.restorePrimary();
  exits[0](); exits[1]();
  assert.equal(adapter.getStatus().detail, "Primary");
});

test("a primary send with unknown delivery is never replayed during either handoff", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  let attempts = 0;
  const send = async () => { attempts++; throw new MautrixError("timeout", "send", true); };
  const adapter = new XHybridAdapter({ accountId: "fixture", primary: fakeConnector({ send }), pinMemory: savedPin(),
    primaryFactory: () => freshPrimary({ send }), browserFactory: () => fakeConnector({ send }) });
  t.after(() => adapter.stop());
  await adapter.start(async () => {});
  await assert.rejects(adapter.send("100-200", "One attempt"), /waiting for X acceptance/);
  await adapter.useBrowser();
  assert.match(adapter.getStatus().detail || "", /browser/);
  t.mock.timers.tick(60_000);
  await adapter.restorePrimary();
  assert.equal(adapter.getStatus().detail, "Primary");
  assert.equal(attempts, 1);
});

test("shutdown while checking Keychain does not open a new X session", async () => {
  const checking = deferred<void>(), proceed = deferred<void>();
  const adapter = new XHybridAdapter({ accountId: "fixture", primary: fakeConnector(),
    pinMemory: {
      status: async () => { checking.resolve(); await proceed.promise; return { available: true, saved: true, autoUnlock: true }; },
      restore: async () => assert.fail("must not unlock"),
    }, browserFactory: () => fakeConnector(), primaryFactory: () => assert.fail("must not start") });
  await adapter.start(async () => {}); await adapter.useBrowser();
  const returning = adapter.restorePrimary(true);
  await checking.promise;
  const stopping = adapter.stop();
  proceed.resolve();
  await stopping;
  assert.equal(await returning, false);
  assert.equal(adapter.primaryRecoveryDue(), false);
});

test("missing native request support never sends or launches a browser", async t => {
  const adapter = new XHybridAdapter({ accountId: "fixture", primary: fakeConnector({ send: () => assert.fail("unexpected send") }),
    browserFactory: () => assert.fail("unexpected browser") });
  t.after(() => adapter.stop());
  await adapter.start(async () => {});
  await assert.rejects(adapter.send("100-200", "Request", undefined, undefined, undefined, { inboxCategory: "spam" }), /Update the X connector/);
});

const pendingRequest = { inboxCategory: "spam" as const };
const sendRequest = (adapter: XHybridAdapter, body: string) =>
  adapter.send("100-200", body, undefined, undefined, undefined, pendingRequest);

const quotedId = "7e4b0301-e057-4646-a608-7596e2d62bdc";
const quoteFixture: typeof lookupXQuote = async (account, chat, key) =>
  account === "fixture" && ["100-200", "g123"].includes(chat) && key === "x:" + quotedId
    ? { body: "Original", direction: "in", mediaType: null, conversation: { contact: { name: "Alex" } },
        senderContact: { name: "Sam", externalKey: "x:user:300" } }
    : null;

test("mentions use Unicode offsets, exclude URLs and addresses and validate group recipients", async t => {
  const f = await fixture(t, async (method,args) => {
    assert.equal(method,"sendRich");
    return { messageId: args.messageId, timestamp: "1790000000000" };
  });
  await f.emit({ event: "conversation", conversation: { conversation_id: "g123",
    group_members_results: [{ rest_id: "300", result: { core: { name: "Sample", screen_name: "alex" } } }] } });
  await f.hybrid.send("g123", "😄 @Alex, @a a@b.com https://example.org/@bad @abcdefghijklmnop", undefined, ["x:user:300"]);
  const actions = f.calls.filter(c => c.method === "sendRich");
  assert.equal(actions.length, 1);
  assert.deepEqual(actions[0].args.mentions, [{ start: 2, end: 7 }, { start: 9, end: 11 }]);
  await assert.rejects(f.hybrid.send("g123", "@other", undefined, ["300"], undefined, pendingRequest), /@handle/);
  assert.equal(f.calls.filter(c => c.method === "prepareRequest").length, 0);
  assert.equal(f.hybrid.getStatus().detail, "X Chat · Mautrix connector");
});

test("X flags verified incoming group mentions of this account only", async t => {
  const f = await fixture(t);
  await f.emit({ event: "conversation", conversation: { conversation_id: "g123",
    group_members_results: [{ rest_id: "200", result: { core: { name: "Sample", screen_name: "alex" } } }] } });
  for (const [text, indices, expected] of [["😄 @SELF", [2, 7], true], ["😄 @self", [3, 8], false],
      ["😄 @alex", [2, 7], false], ["x@self.example", [1, 6], false]] as const) {
    await f.emit({ event: "message", nativeId: randomUUID(), message: { id: "300", conversation_id: "g123",
      time: "1790000000000", message_data: { sender_id: "200", text, entities: { user_mentions: [{ indices }] } } } });
    assert.equal(Boolean(f.messages.at(-1)?.mentionsMe), expected);
  }
});

test("remote X changes match the exact account and original even if the edit arrives first", async t => {
  const events: Parameters<XChangeHandler>[0][] = [];
  const f = await fixture(t, undefined, undefined, undefined, undefined, 2, async change => {
    events.push(change);
    return change.key === "x:" + quotedId ? "changed" : "missing";
  });
  const edit = { event: "message_edit", conversationId: "100:200", actor: "200", text: "Latest",
    sequence: "9007199254740993", timestamp: "1790000002000" };
  await f.emit({ ...edit, actor: "500" });
  await f.emit({ ...edit, conversationId: "200:300" });
  await f.emit({ ...edit, sequence: 9001 });
  assert.equal(events.length, 0);
  await f.emit(edit);
  await f.emit({ ...edit, timestamp: "1790000001000", text: "Older" });
  await f.emit({ event: "message", nativeId: quotedId, message: { id: edit.sequence, conversation_id: edit.conversationId,
    time: "1790000000000", message_data: { sender_id: "200", text: "Original" } } });
  assert.equal(events.length, 2);
  assert.deepEqual(events[1].edit, { direction: "in", actor: "200", text: "Latest" });
  assert.equal(events[1].key, "x:" + quotedId);
  await f.emit({ event: "message_delete", conversationId: "100:200", sequence: edit.sequence, timestamp: "1790000003000" });
  assert.equal(events[2].edit, null);
  assert.equal(events[2].key, events[1].key);
  assert.equal(f.calls.some(c => ["send", "edit", "delete"].includes(c.method)), false);
});

test("edits and deletes stay on the primary and target the original sequence during history", async t => {
  const history = deferred<any>();
  const sequence = "9007199254740993";
  const f = await fixture(t, async (method, args) => {
    if (method === "history") return history.promise;
    assert.ok(["edit", "delete"].includes(method));
    return { action: method, messageId: args.messageId, conversation: args.conversation, targetId: args.target.id, sequence };
  });
  const pending = f.adapter.restoreNext();
  await f.emit({ event: "message", nativeId: quotedId, message: { id: sequence, conversation_id: "100:200",
    time: "1790000000000", message_data: { sender_id: "100", text: "Original" } } });
  const key = "x:" + quotedId;
  await f.hybrid.editMessage("100-200", key, "😄 @sam", { expectedBody: "Original" });
  await f.hybrid.deleteMessage("100-200", key, { expectedBody: "😄 @sam" });
  const changes = f.calls.filter(c => ["edit", "delete"].includes(c.method));
  assert.deepEqual(changes.map(c => c.method), ["edit", "delete"]);
  assert.deepEqual(changes[0].args.target, { id: quotedId, sequence, expected: "Original" });
  assert.deepEqual(changes[0].args.mentions, [{ start: 2, end: 6 }]);
  assert.equal(changes[1].args.target.expected, "😄 @sam");
  assert.equal(changes[1].args.target.sequence, sequence);
  assert.equal(changes[1].args.conversation, "100:200");
  assert.equal(changes[1].args.text, undefined);
  assert.equal(f.hybrid.getStatus().detail, "X Chat · Mautrix connector");
  history.resolve({ hasMore: false, count: 0 });
  await pending;
});

test("unknown targets and old bridges fail safely, without changing transports", async t => {
  const old = await fixture(t, undefined, undefined, undefined, undefined, 1);
  const key = "x:" + quotedId;
  const context = { expectedBody: "Original" };
  await assert.rejects(old.hybrid.send("100-200", "@alex"), /Update/);
  await assert.rejects(old.hybrid.deleteMessage("100-200", key, context), MessageMutationRejected);
  const f = await fixture(t, async () => { throw new MautrixError("unverified_target", "edit"); });
  await assert.rejects(f.hybrid.editMessage("200-300", key, "Edited", context), MessageMutationRejected);
  await assert.rejects(f.hybrid.deleteMessage("100-200", "x:preview:10", context), MessageMutationRejected);
  await assert.rejects(f.hybrid.editMessage("100-200", key, "Edited", context), /verify the original/);
  assert.deepEqual(f.calls.filter(c => ["edit", "delete"].includes(c.method)).map(c => c.method), ["edit"]);
  assert.equal(f.hybrid.getStatus().state, "ready");
});

test("an unconfirmed change never falls through to a browser or replays", async t => {
  const f = await fixture(t, async (method, args) => {
    if (method === "delete") throw new MautrixError("timeout", method, true);
    return { action: method, messageId: args.messageId, conversation: "g456", targetId: quotedId, sequence: "300" };
  });
  const key = "x:" + quotedId;
  const ctx = { expectedBody: "Original" };
  for (const task of [() => f.hybrid.editMessage("g123",key,"Updated",ctx), () => f.hybrid.deleteMessage("g123",key,ctx)])
    await assert.rejects(task, error => error instanceof MautrixError && error.uncertain);
  assert.deepEqual(f.calls.filter(c => ["edit", "delete"].includes(c.method)).map(c => c.method), ["edit", "delete"]);
  assert.equal(f.hybrid.getStatus().detail, "X Chat · Mautrix connector");
});

test("a primary exit during an edit waits for the attempt and never repeats it", async t => {
  const edit = deferred<void>();
  const order: string[] = [];
  let exit!: () => void;
  const adapter = new XHybridAdapter({ accountId: "fixture", primaryFactory: onFailure => {
    exit = onFailure;
    return fakeConnector({ editMessage: () => edit.promise, stop: async () => { order.push("stopped"); } });
  }, browserFactory: () => fakeConnector({ start: async () => { order.push("browser"); },
    editMessage: async () => { order.push("browser edit"); } }) });
  t.after(() => adapter.stop());
  await adapter.start(async () => {});
  const change = adapter.editMessage("100-200", "x:" + quotedId, "Edited", { expectedBody: "Original" });
  exit();
  assert.deepEqual(order, []);
  edit.reject(new MautrixError("connection_closed", "edit", true));
  await assert.rejects(change, /connection closed/);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(order, ["stopped", "browser"]);
});

test("native quote keeps UUID, exact decimal sequence and sender and resolves the incoming echo", async t => {
  const f = await fixture(t, async (method, args) => {
    assert.equal(method, "sendRich");
    return { messageId: args.messageId, timestamp: "1790000001000", sequenceId: "9007199254740999" };
  }, undefined, undefined, quoteFixture);
  const sequence = "9007199254740993";
  await f.emit({ event: "message", nativeId: quotedId, message: { id: sequence, conversation_id: "100:200",
    time: "1790000000000", message_data: { sender_id: "200", text: "Original" } } });
  await f.hybrid.send("100-200", "Reply", undefined, [], "x:" + quotedId);
  const send = f.calls.find(c => c.method === "sendRich")!;
  assert.deepEqual(send.args.reply, { id: quotedId, sequence, text: "Original", sender: "200", name: "Alex" });
  await f.emit({ event: "message", nativeId: send.args.messageId, message: { id: "9007199254740999", conversation_id: "100:200",
    time: "1790000001000", message_data: { sender_id: "100", text: "Reply", reply_data: { id: sequence, text: "Original" } } } });
  assert.equal(f.messages.at(-1)?.replyToExternalKey, "x:" + quotedId);
  assert.equal(f.hybrid.getStatus().sync?.xNativeReplies, true);
});

test("attachment-only send and quoted group request each use a single native dispatch while history is busy", async t => {
  const history = deferred<any>();
  const f = await fixture(t, async (method, args) => {
    if (method === "history") return history.promise;
    if (method === "prepareRequest") return { conversation: args.conversation, ready: true };
    assert.equal(method, "sendRich");
    return { messageId: args.messageId, timestamp: "1790000001000" };
  }, undefined, undefined, quoteFixture);
  const pending = f.adapter.restoreNext();
  fs.mkdirSync(MEDIA_DIR, { recursive: true });
  const file = "x-send-fixture-" + process.pid + ".png";
  const media = { type: "image" as const, path: path.join(MEDIA_DIR, file), name: "sample.png" };
  fs.writeFileSync(media.path, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64"), { flag: "wx" });
  t.after(() => fs.rmSync(media.path, { force: true }));
  await f.hybrid.send("100-200", "", media);
  await f.hybrid.send("g123", "Caption @sam", media, [], "x:" + quotedId, pendingRequest);
  const actions = f.calls.filter(c => ["prepareRequest", "send", "sendRich"].includes(c.method));
  assert.deepEqual(actions.map(c => c.method), ["sendRich", "prepareRequest", "sendRich"]);
  assert.deepEqual(actions[1].args, { conversation: "g123" });
  assert.equal(actions[2].args.reply.sender, "300");
  assert.equal(actions[2].args.reply.name, "Sam");
  assert.deepEqual(actions[2].args.media, { type: "image", name: "sample.png", file });
  assert.equal(actions[2].args.text, "Caption @sam");
  assert.deepEqual(actions[2].args.mentions, [{ start: 8, end: 12 }]);
  assert.equal(f.hybrid.getStatus().detail, "X Chat · Mautrix connector");
  history.resolve({ hasMore: false, count: 0 });
  await pending;
});

test("missing or unrelated quote, old bridge and out-of-workspace upload fail before acceptance", async t => {
  const f = await fixture(t, async () => assert.fail("unexpected dispatch"), undefined, undefined, quoteFixture);
  for (const key of ["x:preview:123", "x:pending:123", "telegram:123", "x:" + quotedId]) {
    await assert.rejects(f.hybrid.send("100-300", "Body", undefined, [], key, pendingRequest), /unavailable/);
  }
  await assert.rejects(f.hybrid.send("100-200", "Body", { type: "image", path: "/outside/file.png", name: "photo.png" },
    [], undefined, pendingRequest), /workspace/);
  assert.equal(f.calls.some(c => ["send", "prepareRequest", "sendRich"].includes(c.method)), false);
  const old = await fixture(t, undefined, undefined, undefined, quoteFixture, 0);
  await assert.rejects(old.hybrid.send("100-200", "Body", undefined, [], "x:" + quotedId), /Rebuild/);
  assert.equal(old.hybrid.getStatus().sync?.xNativeReplies, false);
});

test("a mismatched rich receipt cannot confirm, retry or replace a healthy connector", async t => {
  const f = await fixture(t, async () => ({ messageId: "different", timestamp: "1790000001000" }), undefined, undefined, quoteFixture);
  await assert.rejects(f.hybrid.send("100-200", "Only once", undefined, [], "x:" + quotedId), /waiting for X acceptance/);
  assert.equal(f.calls.filter(c => c.method === "sendRich").length, 1);
  assert.equal(f.hybrid.getStatus().detail, "X Chat · Mautrix connector");
});

test("a connector switch cannot silently post a quote as plain text", async () => {
  const { XAdapter } = await import("./adapters/x");
  const browser = new XAdapter();
  await assert.rejects(browser.send("100-200", "Reply", undefined, [], "x:123"), /before quoting/);
});

test("direct reply accepts once and sends on the live connection while older history is blocked", async t => {
  const history = deferred<any>();
  const accept = deferred<any>();
  const f = await fixture(t, async (method, args) => {
    if (method === "history") return history.promise;
    if (method === "prepareRequest") return accept.promise;
    if (method === "send") return { messageId: args.messageId, timestamp: "1790000001000" };
    assert.fail(method);
  });
  const { hybrid } = f;
  const restoring = f.adapter.restoreNext();
  const first = sendRequest(hybrid, "First");
  const second = sendRequest(hybrid, "Second");
  assert.deepEqual(f.calls.filter(c => c.method === "prepareRequest").map(c => c.args), [{ conversation: "100:200" }]);
  assert.equal(f.calls.some(c => c.method === "send"), false);
  accept.resolve({ conversation: "100:200", ready: true });
  const receipts = await Promise.all([first, second]);
  assert.notEqual(receipts[0].messageExternalId, receipts[1].messageExternalId);
  assert.equal(hybrid.getStatus().state, "ready");
  assert.ok((await hybrid.send("100-200", "Next")).messageExternalId);
  assert.deepEqual(f.calls.filter(c => c.method === "send").map(c => c.args.text), ["First", "Second", "Next"]);
  await f.emit({ event: "message", nativeId: "stale", historical: true,
    message: { conversation_id: "100:200", time: "1790000000000", trusted: false, message_data: { sender_id: "200", text: "Request" } } });
  assert.equal(f.messages.at(-1)?.inboxCategory, "general");
  history.resolve({ cursor: "400", count: 1, hasMore: false });
  await restoring;
});

test("invalid identity, cooldown or uncertain acceptance never dispatch a body", async t => {
  for (const code of ["mismatch", "rate_limited", "timeout"]) {
    const f = await fixture(t, async method => {
      if (code === "mismatch") return { conversation: "100:999", ready: true };
      throw new MautrixError(code, method);
    });
    const { hybrid } = f;
    await assert.rejects(f.adapter.sendRequest("300-400", "Wrong user"), /invalid request identity/);
    await assert.rejects(sendRequest(hybrid, "Request"), /preparing message failed/);
    assert.equal(f.calls.filter(c => c.method === "prepareRequest").length, 1);
    assert.equal(f.calls.filter(c => c.method === "send").length, 0);
  }
});

test("known direct request without a key uses the exact X composer once before any dispatch", async t => {
  let sends = 0;
  const f = await fixture(t, async method => {
    assert.equal(method, "prepareRequest");
    return { conversation: "100:200", ready: false };
  }, undefined, () => fakeConnector({ send: async (...args: any[]) => {
    sends++;
    assert.deepEqual(args, ["100-200", "Hello", undefined, undefined, undefined, { inboxCategory: "spam" }]);
    return { messageExternalId: "x:browser" };
  } }));
  await f.emit({ event: "message", nativeId: "request", message: { conversation_id: "100:200", trusted: false,
    time: "1790000000000", message_data: { sender_id: "200", text: "Hi" } } });
  await assert.rejects(sendRequest(f.hybrid, "Hi @someone"), /encrypted chat/);
  assert.equal((await sendRequest(f.hybrid, "Hello")).messageExternalId, "x:browser");
  assert.equal(sends, 1);
  assert.equal(f.calls.some(c => c.method === "send"), false);
});

test("unverified and unsupported requests never dispatch on either transport", async t => {
  for (const legacy of [true, false]) {
    let sends = 0;
    const { hybrid, calls } = await fixture(t, async method => {
      assert.equal(method, "prepareRequest");
      if (legacy) throw new MautrixError("unsupported", method);
      return { conversation: "100:200", ready: false };
    }, undefined, () => fakeConnector({ send: async () => { sends++; return { messageExternalId: "x:browser" }; } }));
    await assert.rejects(sendRequest(hybrid, "Request"), /preparing message failed|encrypted chat/);
    assert.equal(sends, 0);
    assert.equal(calls.some(c => c.method === "send"), false);
  }
});

test("missing request receipt never causes an automatic browser resend", async t => {
  let browserSends = 0;
  const f = await fixture(t, async method => method === "prepareRequest" ? { conversation: "100:200", ready: true } : {},
    undefined, () => fakeConnector({ send: async () => { browserSends++; } }));
  const { hybrid } = f;
  await assert.rejects(sendRequest(hybrid, "Only once"), /waiting for X acceptance failed/);
  assert.equal(hybrid.getStatus().detail, "X Chat · Mautrix connector");
  assert.equal(f.calls.filter(c => c.method === "send").length, 1);
  assert.equal(browserSends, 0);
  await hybrid.stop();
});

test("accepted chats keep the primary connector and request setup failures do not send", async t => {
  let primarySends = 0, browserSends = 0, browserStarts = 0;
  const adapter = new XHybridAdapter({ accountId: "fixture", primary: fakeConnector({
    send: async () => { primarySends++; return { messageExternalId: "x:general", timestamp: new Date().toISOString() }; },
  }), browserFactory: () => fakeConnector({
    start: async () => { browserStarts++; throw new Error("Browser unavailable"); },
    send: async () => { browserSends++; },
  }) });
  t.after(() => adapter.stop());
  await adapter.start(async () => {});
  await adapter.send("100-200", "Accepted chat", undefined, undefined, undefined, { inboxCategory: "general" });
  assert.equal(browserStarts, 0);
  await assert.rejects(adapter.send("100-300", "Request reply", undefined, undefined, undefined, { inboxCategory: "spam" }), /Update the X connector/);
  assert.equal(browserStarts, 0);
  assert.equal(primarySends, 1);
  assert.equal(browserSends, 0);
});

test("direct Mautrix request sends fail before dispatch with a definite prepare error", async t => {
  const f = await fixture(t, async () => ({ messageId: "must-not-send", timestamp: "1790000000000" }));
  await assert.rejects(f.adapter.send("100-200", "Request reply", undefined, undefined, undefined, { inboxCategory: "spam" }),
    error => error instanceof MautrixError && error.stage === "prepare" && !error.uncertain);
  assert.equal(f.calls.filter(call => call.method === "send").length, 0);
});

test("neither manual nor automatic attachment recovery replaces an older live connector", async () => {
  let stopped = 0, browsers = 0, recovered = 0;
  const adapter = new XHybridAdapter({ accountId: "fixture", primary: fakeConnector({ stop: async () => { stopped++; } }),
    browserFactory: () => { browsers++; return fakeConnector({ recoverMedia: async () => { recovered++; } }); } });
  await adapter.start(async () => {});
  await assert.rejects(adapter.recoverMedia("100-200", "x:file", { automatic: true }), /deferred/);
  assert.equal(stopped, 0); assert.equal(browsers, 0);
  assert.equal((await adapter.send("100-200", "Text remains live")).messageExternalId, "x:confirmed");
  await assert.rejects(adapter.recoverMedia("100-200", "x:file", { automatic: false }), /deferred/);
  assert.equal(stopped, 0); assert.equal(browsers, 0); assert.equal(recovered, 0);
  await adapter.stop();
});

test("fallback starts only after primary shutdown, never alongside it", async () => {
  const stopped = deferred<void>(); const order: string[] = [];
  const adapter = new XHybridAdapter({ accountId: "fixture", primary: fakeConnector({ stop: async () => { order.push("stopping"); await stopped.promise; order.push("stopped"); } }), browserFactory: () => fakeConnector({ start: async () => { order.push("browser"); } }) });
  await adapter.start(async () => {});
  const switching = adapter.useBrowser();
  assert.deepEqual(order, ["stopping"]);
  stopped.resolve(); await switching;
  assert.deepEqual(order, ["stopping", "stopped", "browser"]);
  await adapter.stop();
});

test("an uncertain primary send is never replayed by the browser fallback", async () => {
  let primarySends = 0, browserSends = 0;
  const adapter = new XHybridAdapter({ accountId: "fixture", primary: fakeConnector({ send: async () => { primarySends++; throw new MautrixError("timeout", "send", true); } }), browserFactory: () => fakeConnector({ send: async () => { browserSends++; return { messageExternalId: "x:second", timestamp: new Date().toISOString() }; } }) });
  await adapter.start(async () => {});
  await assert.rejects(adapter.send("100-200", "Do not replay"), /waiting for X acceptance failed/);
  await adapter.useBrowser();
  assert.equal(primarySends, 1); assert.equal(browserSends, 0);
  await adapter.send("100-200", "A separate later message"); assert.equal(browserSends, 1);
  await adapter.stop();
});

test("fallback waits for a send already in flight without retrying it", async () => {
  const send = deferred<any>(); let stopped = false;
  const adapter = new XHybridAdapter({ accountId: "fixture", primary: fakeConnector({ send: () => send.promise, stop: async () => { stopped = true; } }), browserFactory: () => fakeConnector() });
  await adapter.start(async () => {});
  const sending = adapter.send("100-200", "In flight"); const switching = adapter.useBrowser();
  assert.equal(stopped, false);
  send.resolve({ messageExternalId: "x:confirmed", timestamp: new Date().toISOString() });
  await sending; await switching; assert.equal(stopped, true); await adapter.stop();
});

test("a ready fallback can send while its initial history scan is still running", async () => {
  const history = deferred<void>();
  const adapter = new XHybridAdapter({ accountId: "fixture", primary: fakeConnector(), browserFactory: () => fakeConnector({ start: () => history.promise }) });
  await adapter.start(async () => {});
  const switching = adapter.useBrowser();
  await Promise.resolve();
  assert.equal(adapter.getStatus().state, "ready");
  assert.equal((await adapter.send("100-200", "Live during browser restore")).messageExternalId, "x:confirmed");
  history.resolve(); await switching; await adapter.stop();
});


test("manual resync refreshes the unlocked inbox without discarding history checkpoints", async t => {
  const f = await fixture(t, async () => ({ cursor: "600", count: 25, hasMore: true }));
  await f.adapter.restoreNext();
  const before = JSON.parse(fs.readFileSync(f.checkpoint, "utf8")).jobs;
  const inboxCalls = f.calls.filter(c => c.method === "inbox").length;
  await f.adapter.resync();
  assert.equal(f.calls.filter(c => c.method === "inbox").length, inboxCalls + 1);
  assert.equal(f.calls.filter(c => c.method === "unlock").length, 1);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.checkpoint, "utf8")).jobs, before);
});

test("hybrid resync stays on its unlocked primary without launching the fallback", async () => {
  let refreshed = 0, browser = 0;
  const adapter = new XHybridAdapter({ accountId: "fixture", primary: fakeConnector({ resync: async () => { refreshed++; } }), browserFactory: () => { browser++; return fakeConnector(); } });
  await adapter.start(async () => {});
  await adapter.resync();
  assert.equal(refreshed, 1); assert.equal(browser, 0);
  await adapter.stop();
});


test("group messages keep their exact author, handle and avatar across roster sources", async t => {
  const f = await fixture(t);
  await f.emit({ event: "conversation", conversation: { conversation_id: "g500", group_metadata: { group_name: "Project" },
    participants_results: [{ rest_id: "300", result: { core: { name: "Other Member" } } }],
    group_members_results: [{ rest_id: "200", result: { core: { name: "Alex", screen_name: "alex" }, avatar: { image_url: "https://pbs.twimg.com/profile_images/synthetic.jpg" } } }] } });
  await f.emit({ event: "message", nativeId: "group-native", historical: true, message: { conversation_id: "g500", time: "1790000000000", message_data: { sender_id: "200", text: "Project update" } } });
  assert.equal(f.messages[0].contact.name, "Project");
  assert.equal(f.messages[0].isGroup, true);
  assert.equal(f.messages[0].contact.avatarUrl, undefined, "one member's photo must not become the group photo");
  assert.deepEqual(f.messages[0].sender, { externalKey: "x:user:200", name: "Alex", handle: "alex", avatarUrl: "https://pbs.twimg.com/profile_images/synthetic.jpg" });
  assert.equal(f.messages[0].historical, true);
  assert.equal(f.calls.filter(c => c.method === "conversation").length, 0);
});

test("saved group metadata still loads its roster once for simultaneous messages", async t => {
  const roster = deferred<any>();
  const f = await fixture(t, async method => { assert.equal(method, "conversation"); return roster.promise; });
  (f.adapter as any).savedContacts.set("g500", { name: "Saved Project", handle: "Project", isGroup: true });
  const event = { event: "message", nativeId: "first", message: { conversation_id: "g500", time: "1790000000000", message_data: { sender_id: "200", text: "Update" } } };
  const first = f.emit(event), second = f.emit({ ...event, nativeId: "second" });
  roster.resolve({ conversation_id: "g500", group_members_results: [{ rest_id: "200", result: { core: { name: "Alex" } } }] });
  await Promise.all([first, second]);
  assert.equal(f.calls.filter(c => c.method === "conversation").length, 1);
  assert.equal(f.messages.length, 2);
  assert.ok(f.messages.every(m => m.sender?.name === "Alex" && m.contact.name === "Saved Project"));
});

test("unavailable members retain their native IDs without borrowing another member's name", async t => {
  const f = await fixture(t, async () => { throw new Error("unavailable"); });
  const event = { event: "message", nativeId: "first", message: { conversation_id: "g500", time: "1790000000000", message_data: { sender_id: "200", text: "Update" } } };
  await f.emit(event); await f.emit({ ...event, nativeId: "second" });
  assert.equal(f.calls.filter(c => c.method === "conversation").length, 1);
  assert.equal(f.messages[0].sender?.externalKey, "x:user:200");
  assert.equal(f.messages[0].sender?.name, "Member");
});

test("request discovery runs while encrypted history is blocked and keeps its own older cursor", async t => {
  const older = deferred<any>();
  const seen: string[] = [];
  const f = await fixture(t, async () => older.promise, async args => {
    seen.push(args.cursor);
    return { cursor: args.cursor ? "older-2" : "older-1", hasMore: true, count: 10, total: 28 };
  });
  await new Promise<void>(resolve => setImmediate(resolve));
  const restoring = f.adapter.restoreNext();
  await (f.adapter as any).refreshRequests(false);
  assert.deepEqual(seen, ["", "older-1"]);
  await (f.adapter as any).refreshRequests();
  assert.equal((f.adapter as any).requestsCursor, "older-2");
  assert.equal(f.adapter.getStatus().sync?.requests?.total, 28);
  assert.equal(f.adapter.getStatus().state, "ready");
  older.resolve({ cursor: "", hasMore: false, count: 0 }); await restoring;
  assert.equal(JSON.parse(fs.readFileSync(f.checkpoint, "utf8")).requests.cursor, "older-2");
});

test("failed request pages retain their checkpoint and cooldown without blocking live messages", async t => {
  let fail = false;
  const f = await fixture(t, async () => ({ cursor: "", hasMore: false, count: 0 }), async () => {
    if (fail) throw new MautrixError("rate_limited", "requests");
    return { cursor: "older-1", hasMore: true, count: 10, total: 25 };
  });
  await new Promise<void>(resolve => setImmediate(resolve)); fail = true;
  await assert.rejects((f.adapter as any).refreshRequests(false), /rate limited/);
  assert.equal((f.adapter as any).requestsCursor, "older-1");
  assert.equal((f.adapter as any).retryAt, 0);
  assert.ok(f.adapter.getStatus().sync!.requests!.retryAt! > Date.now());
  const before = f.calls.length;
  await assert.rejects((f.adapter as any).refreshRequests(false));
  assert.equal(f.calls.length, before);
  await f.emit({ event: "message", nativeId: "live", message: { conversation_id: "100:200", time: "1790000000000", trusted: true, message_data: { sender_id: "200", text: "Live unaffected" } } });
  assert.equal(f.messages.at(-1)?.body, "Live unaffected");
  assert.equal(f.adapter.getStatus().state, "ready");
  const saved = JSON.parse(fs.readFileSync(f.checkpoint, "utf8"));
  assert.equal(saved.requests.cursor, "older-1");
  assert.ok(saved.requests.retryAt > Date.now());
});

test("request classification survives omitted trust and changes only with explicit trusted evidence", async t => {
  const f = await fixture(t, async () => ({ cursor: "", hasMore: false, count: 0 }));
  for (const [id, trusted] of [["request", false], ["history", undefined], ["accepted", true], ["later", undefined]] as const) {
    await f.emit({ event: "message", nativeId: id, historical: true,
      message: { conversation_id: "100:200", time: "1790000000000", trusted, message_data: { sender_id: "200", text: "Complete request body" } } });
  }
  assert.deepEqual(f.messages.map(m => m.inboxCategory), ["spam", "spam", "general", "general"]);
  assert.equal(f.messages[0].contact.name, "Test Person");
  assert.equal(f.messages[0].body, "Complete request body");
  assert.equal(f.messages[0].messageExternalId, "x:request");
});

test("a repeated request cursor is not accepted as successful progress", async t => {
  const f = await fixture(t, undefined, async () => ({ cursor: "same", hasMore: true, count: 10, total: 20 }));
  await new Promise<void>(resolve => setImmediate(resolve));
  await assert.rejects((f.adapter as any).refreshRequests(false), /cursor did not advance/);
  assert.equal((f.adapter as any).requestsCursor, "same");
  assert.equal(f.adapter.getStatus().sync?.requests?.error, "connector_error");
});

test("a live request signal fetches immediately while an older request page is blocked", async t => {
  const older = deferred<any>();
  let latestCalls = 0;
  const f = await fixture(t, async () => ({ cursor: "", hasMore: false, count: 0 }), async args => {
    if (args.cursor) return older.promise;
    latestCalls++;
    return { cursor: "older-1", hasMore: true, count: 10, total: 20 };
  });
  await new Promise<void>(resolve => setImmediate(resolve));
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const backfill = (f.adapter as any).refreshRequests(false);
  await f.emit({ event: "requests_changed" });
  t.mock.timers.tick(0);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(latestCalls, 2, "a push must not wait for the minute poll or older request page");
  assert.ok(f.adapter.getStatus().sync?.requests?.lastSignalAt);
  older.resolve({ cursor: "older-2", hasMore: true, count: 10, total: 20 }); await backfill;
  assert.equal((f.adapter as any).requestsCursor, "older-2");
});

test("request signal bursts coalesce and a signal during a fetch is retained", async t => {
  const active = deferred<any>();
  let calls = 0;
  const page = { cursor: "", hasMore: false, count: 0, total: 0 };
  const f = await fixture(t, undefined, async () => ++calls === 2 ? active.promise : page);
  await new Promise<void>(resolve => setImmediate(resolve));
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  for (let i = 0; i < 20; i++) await f.emit({ event: "requests_changed" });
  t.mock.timers.tick(0);
  assert.equal(calls, 2);
  for (let i = 0; i < 20; i++) await f.emit({ event: "requests_changed" });
  active.resolve(page);
  await new Promise<void>(resolve => setImmediate(resolve));
  t.mock.timers.tick(999); assert.equal(calls, 2);
  t.mock.timers.tick(1);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(calls, 3, "keep one follow-up, not twenty overlapping requests");
  t.mock.timers.tick(1000); assert.equal(calls, 3);
});

test("request pushes respect cooldown and resume once it expires; stop cancels pending wakes", async t => {
  let calls = 0;
  const f = await fixture(t, undefined, async () => {
    calls++;
    if (calls === 2) throw new MautrixError("rate_limited", "requests");
    return { cursor: "", hasMore: false, count: 0, total: 0 };
  });
  await new Promise<void>(resolve => setImmediate(resolve));
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  await f.emit({ event: "requests_changed" }); t.mock.timers.tick(0);
  await new Promise<void>(resolve => setImmediate(resolve));
  for (let i = 0; i < 20; i++) await f.emit({ event: "requests_changed" });
  t.mock.timers.tick(59_999); assert.equal(calls, 2);
  t.mock.timers.tick(1);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(calls, 3);
  await f.emit({ event: "requests_changed" });
  await f.adapter.stop(); t.mock.timers.tick(1000);
  assert.equal(calls, 3);
});

test("a successful concurrent request page cannot erase another page's cooldown", async t => {
  const older = deferred<any>();
  const latest = deferred<any>();
  let calls = 0;
  const f = await fixture(t, undefined, async args => {
    if (++calls === 1) return { cursor: "older", hasMore: true, count: 10, total: 20 };
    return args.cursor ? older.promise : latest.promise;
  });
  await new Promise<void>(resolve => setImmediate(resolve));
  const background = (f.adapter as any).refreshRequests(false);
  const foreground = (f.adapter as any).refreshRequests(true);
  older.reject(new MautrixError("rate_limited", "requests")); await assert.rejects(background);
  latest.resolve({ cursor: "older", hasMore: true, count: 10, total: 20 }); await foreground;
  assert.ok(f.adapter.getStatus().sync!.requests!.retryAt! > Date.now());
});

test("unresolved X copy blocks rapid submissions and checks the native thread on a later manual attempt", async t => {
  let sends = 0;
  const adapter = new XHybridAdapter({ accountId: "fixture", primary: fakeConnector({
    send: async () => assert.fail("must not repeat on primary"),
  }), browserFactory: () => fakeConnector({ send: async (...args: any[]) => {
    assert.ok(args[5].previousXAttemptAt);
    sends++;
    return { messageExternalId: "x:confirmed" };
  } }) });
  t.after(() => adapter.stop());
  await adapter.start(async () => {});
  const submit = (age: number) => adapter.send("100-200", "Text", undefined, undefined, undefined,
    { inboxCategory: "general", previousXAttemptAt: Date.now() - age });
  await assert.rejects(submit(5000), /blocked/);
  assert.equal(sends, 0);
  const later = submit(180000);
  await assert.rejects(submit(180000), /in progress/);
  await later;
  assert.equal(sends, 1);
});

test("keyless plain replies choose X before accepting or dispatching on either inbox path", async t => {
  for (const inboxCategory of ["spam", "general"] as const) {
    let sends = 0;
    const f = await fixture(t, async (method, args) => {
      assert.equal(method, inboxCategory === "spam" ? "requestRoute" : "directRoute");
      assert.deepEqual(args, { conversation: "100:200" });
      return { conversation: "100:200", native: false };
    }, undefined, () => fakeConnector({ send: async (...args: any[]) => {
      sends++;
      assert.deepEqual(args, ["100-200", "Email test@example.org", undefined, undefined, undefined, { inboxCategory }]);
      return { messageExternalId: "x:receipt" };
    } }), undefined, 3);
    await f.emit({ event: "message", nativeId: "request", message: { conversation_id: "100:200", trusted: inboxCategory === "general",
      time: "1790000000000", message_data: { sender_id: "200", text: "Hello" } } });
    const receipt = await f.hybrid.send("100-200", "Email test@example.org", undefined, [], undefined, { inboxCategory });
    assert.equal(receipt.messageExternalId, "x:receipt");
    assert.equal(sends, 1);
    assert.equal(f.calls.some(c => ["prepareRequest", "send", "sendRich"].includes(c.method)), false);
  }
});

test("a route probe cannot switch on a timeout, malformed result, or another chat", async t => {
  for (const result of [undefined, { conversation: "100:200" }, { conversation: "100:201", native: false }]) {
    const f = await fixture(t, async method => {
      assert.equal(method, "requestRoute");
      if (!result) throw new MautrixError("timeout", method);
      return result;
    }, undefined, undefined, undefined, 3);
    await f.emit({ event: "message", nativeId: "request", message: { conversation_id: "100:200", trusted: false,
      time: "1790000000000", message_data: { sender_id: "200", text: "Hi" } } });
    await assert.rejects(sendRequest(f.hybrid, "Only once"), /preparing message failed/);
    assert.equal(f.calls.some(c => ["prepareRequest", "send", "sendRich"].includes(c.method)), false);
  }
});

test("a keyed request stays native and a lost send receipt never changes transports", async t => {
  const f = await fixture(t, async (method, args) => {
    if (method === "requestRoute") return { conversation: args.conversation, native: true };
    if (method === "prepareRequest") return { conversation: args.conversation, ready: true };
    if (method === "send") throw new MautrixError("connector_error", method, true);
    assert.fail(method);
  }, undefined, undefined, undefined, 3);
  await f.emit({ event: "message", nativeId: "request", message: { conversation_id: "100:200", trusted: false,
    time: "1790000000000", message_data: { sender_id: "200", text: "Hi" } } });
  await assert.rejects(sendRequest(f.hybrid, "Only once"), /waiting for X acceptance/);
  assert.deepEqual(f.calls.slice(-3).map(c => c.method), ["requestRoute", "prepareRequest", "send"]);
});

test("a second request immediately after automatic recovery can open its own verified composer", async t => {
  const order: string[] = [];
  const primary = freshPrimary({
    directRoute: async (chat: string) => { order.push("check " + chat); return "composer"; },
    sendRequest: async () => assert.fail("unexpected acceptance"),
    stop: async () => { order.push("primary stopped"); },
  });
  const adapter = new XHybridAdapter({ accountId: "fixture", primary: fakeConnector(), pinMemory: savedPin(),
    primaryFactory: () => primary, browserFactory: () => fakeConnector({
      start: async () => { order.push("browser started"); },
      send: async (chat: string) => { order.push("send " + chat); return { messageExternalId: "x:receipt" }; },
    }) });
  t.after(() => adapter.stop());
  await adapter.start(async () => {});
  await adapter.useBrowser();
  await adapter.send("100-200", "First");
  assert.equal(await adapter.restorePrimary(true), true);
  await adapter.send("100-300", "Second", undefined, [], undefined, { inboxCategory: "spam" });
  assert.deepEqual(order, ["browser started", "send 100-200", "check 100-300", "primary stopped", "browser started", "send 100-300"]);
});
