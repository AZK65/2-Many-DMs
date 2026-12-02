import assert from "node:assert/strict";
import test from "node:test";
import { ConnectorResync } from "./connector-resync";
import { ConnectorOperations } from "./connector-operations";
import type { Adapter, AdapterStatus } from "./adapters/types";

function deferred() { let resolve!: () => void; let reject!: (e: Error) => void; const promise = new Promise<void>((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; }
function setup() {
  let now = 1_000_000;
  const status: AdapterStatus = { platform: "telegram", state: "ready" };
  let calls = 0;
  const pending = deferred();
  const selected = { getStatus: () => status, recover: async () => { calls++; await pending.promise; } } as Adapter;
  let otherCalls = 0;
  const other = { getStatus: () => ({ platform: "telegram", state: "ready" }), recover: async () => { otherCalls++; } } as Adapter;
  const adapters = new Map([["selected", selected], ["other-same-platform", other]]);
  const operations = new ConnectorOperations<Adapter>(() => now);
  const service = new ConnectorResync(adapters, operations, () => now);
  return { selected, other, adapters, operations, service, status, pending, advance: (ms: number) => { now += ms; }, calls: () => [calls, otherCalls] };
}
const settle = () => new Promise(resolve => setImmediate(resolve));

test("resync owns only the exact account; duplicates coalesce and other-account sends remain available", async () => {
  const t = setup();
  assert.equal(t.service.start("selected").busy, true);
  assert.equal(t.service.start("selected").accountId, "selected");
  await settle();
  assert.deepEqual(t.calls(), [1, 0]);
  assert.equal(await t.operations.send(t.other, async () => "sent"), "sent");
  await assert.rejects(t.operations.send(t.selected, async () => "sent"), /reconnecting/);
  t.pending.resolve(); await settle();
  assert.equal(t.service.get("selected")?.phase, "ready");
  assert.throws(() => t.service.start("selected"), /just refreshed/);
});

test("unknown or omitted identity never falls back to a platform account", () => {
  const t = setup();
  assert.throws(() => t.service.start(""), /specific account/);
  assert.throws(() => t.service.start("telegram"), /not running/);
  assert.deepEqual(t.calls(), [0, 0]);
});

test("pending sends, platform cooldown and locked or unlinked accounts cannot be interrupted", async () => {
  const t = setup();
  const sending = deferred();
  const send = t.operations.send(t.selected, () => sending.promise);
  assert.throws(() => t.service.start("selected"), /sending or reconnecting/);
  sending.resolve(); await send;
  t.status.sync = { retryAt: 2_000_000, retryReason: "rate_limited", pendingChats: 1, blockedChats: 1 };
  assert.throws(() => t.service.start("selected"), /cooldown/);
  t.status.sync = undefined; t.status.state = "qr";
  assert.throws(() => t.service.start("selected"), /finish linking/);
  t.status.state = "ready"; t.status.unlock = { state: "required", detail: "PIN required", updatedAt: 0 };
  assert.throws(() => t.service.start("selected"), /unlock chats/);
  assert.deepEqual(t.calls(), [0, 0]);
});

test("an observer timeout never starts a second recovery on a stuck transport", async () => {
  const t = setup(); t.service.start("selected"); await settle();
  t.advance(100_000);
  assert.equal(t.service.get("selected")?.phase, "attention");
  assert.equal(t.service.get("selected")?.busy, true);
  t.service.start("selected"); await settle();
  assert.deepEqual(t.calls(), [1, 0]);
  t.pending.resolve(); await settle();
  assert.equal(t.service.get("selected")?.phase, "ready");
});

test("recovery resolves before socket readiness without claiming success; failures release ownership", async () => {
  const t = setup(); t.status.state = "starting";
  t.service.start("selected"); t.pending.resolve(); await settle();
  assert.equal(t.service.get("selected")?.phase, "running");
  t.status.state = "qr";
  assert.equal(t.service.get("selected")?.phase, "attention");
  const failed = setup(); failed.service.start("selected"); failed.pending.reject(new Error("private transport detail")); await settle();
  assert.equal(failed.service.get("selected")?.phase, "error");
  assert.equal(failed.operations.canRecover(failed.selected), true);
  assert.ok(!failed.service.get("selected")?.message.includes("private transport detail"));
});

test("soft resync is preferred so unlocked adapters keep their transport and history", async () => {
  const t = setup(); let refreshes = 0;
  t.selected.resync = async () => { refreshes++; };
  t.service.start("selected"); await settle();
  assert.equal(refreshes, 1); assert.deepEqual(t.calls(), [0, 0]);
  assert.equal(t.service.get("selected")?.phase, "ready");
});

test("cooldown discovered during resync is attention, not a false success", async () => {
  const t = setup(); t.service.start("selected");
  t.status.sync = { retryAt: 2_000_000, retryReason: "rate_limited", pendingChats: 1, blockedChats: 1 }; t.pending.resolve(); await settle();
  assert.equal(t.service.get("selected")?.phase, "attention");
  assert.equal(t.service.get("selected")?.busy, false);
});

test("an explicitly safe ready refresh allows sends while retaining single-operation ownership", async () => {
  const t = setup();
  Object.assign(t.selected, { resyncKeepsConnection: true, resync: () => t.pending.promise });
  t.service.start("selected");
  assert.equal(t.operations.snapshot(t.selected).operation, "refresh");
  assert.equal(await t.operations.send(t.selected, async () => "sent"), "sent");
  assert.equal(t.operations.canRecover(t.selected), false);
  t.pending.resolve(); await settle();
  assert.equal(t.service.get("selected")?.phase, "ready");
});

test("a resync that might reopen a disconnected transport still blocks sends", async () => {
  for (const ready of [true, false]) {
    const t = setup();
    Object.assign(t.selected, { resyncKeepsConnection: !ready, resync: () => t.pending.promise });
    t.status.state = ready ? "ready" : "disconnected";
    t.service.start("selected");
    await assert.rejects(t.operations.send(t.selected, async () => "sent"), /reconnecting/);
    t.pending.resolve(); await settle();
  }
});

test("resync errors explain network, authorization and disk failures without exposing raw details", async () => {
  for (const [code, expected] of [["EHOSTUNREACH", /network or VPN/], ["AUTH_KEY_UNREGISTERED", /session is no longer valid/], ["ENOSPC", /disk space/]] as const) {
    const t = setup();
    t.service.start("selected");
    t.pending.reject(Object.assign(new Error("private account detail"), { code })); await settle();
    assert.equal(t.service.get("selected")?.phase, "error");
    assert.match(t.service.get("selected")!.message, expected);
    assert.ok(!t.service.get("selected")!.message.includes("private account detail"));
  }
});


test("network and page recovery are never presented as platform rate limits", async () => {
  for (const [retryReason, expected] of [["network", /network or VPN/], ["page_load", /inbox could not finish loading/]] as const) {
    const t = setup();
    t.status.sync = { retryAt: 2_000_000, retryReason, pendingChats: 1, blockedChats: 0 };
    assert.throws(() => t.service.start("selected"), expected);
    assert.deepEqual(t.calls(), [0, 0]);
    t.status.sync = undefined;
    t.service.start("selected");
    t.status.sync = { retryAt: 2_000_000, retryReason, pendingChats: 1, blockedChats: 0 };
    t.pending.resolve(); await settle();
    assert.match(t.service.get("selected")!.message, expected);
    assert.equal(t.service.get("selected")!.phase, "attention");
  }
});
