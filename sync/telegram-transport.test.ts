import assert from "node:assert/strict";
import test from "node:test";
import { StringSession } from "teleproto/sessions";
import { connectTelegramTransport } from "./telegram-transport";

function fixture(address = "2001:db8::1", dcId = 1, testServers = false) {
  const session = new StringSession("");
  session.testServers = testServers;
  session.setDC(dcId, address, 443);
  const key = {} as any;
  session.setAuthKey(key, dcId);
  const routes: string[] = [], events: string[] = [];
  let failure: unknown = Object.assign(new Error("connect EHOSTUNREACH"), { code: "EHOSTUNREACH" });
  const client = { session,
    async connect() { events.push("connect"); routes.push(session.serverAddress); if (routes.length === 1) throw failure; },
    async disconnect() { events.push("disconnect"); },
  };
  return { client, key, routes, events, fail: (error: unknown) => { failure = error; } };
}

test("unreachable IPv6 retries IPv4 in the same DC after disconnect, retaining authorization", async () => {
  const f = fixture();
  await connectTelegramTransport(f.client);
  assert.deepEqual(f.routes, ["2001:db8::1", "149.154.175.50"]);
  assert.deepEqual(f.events, ["connect", "disconnect", "connect"]);
  assert.equal(f.client.session.dcId, 1);
  assert.equal(f.client.session.getAuthKey(1), f.key);
});

test("the fallback respects the DC and test environment", async () => {
  const f = fixture("2001:db8::2", 2, true);
  await connectTelegramTransport(f.client);
  assert.equal(f.client.session.serverAddress, "149.154.167.40");
  assert.equal(f.client.session.dcId, 2);
  assert.equal(f.client.session.getAuthKey(2), f.key);
});

test("authorization errors, unknown DCs and IPv4 failures do not change the session or retry", async () => {
  for (const f of [fixture(), fixture("2001:db8::1", 99), fixture("149.154.175.50")]) {
    if (f.client.session.dcId === 1 && f.client.session.serverAddress.includes(":")) f.fail(new Error("AUTH_KEY_UNREGISTERED"));
    await assert.rejects(connectTelegramTransport(f.client));
    assert.deepEqual(f.events, ["connect"]);
    assert.equal(f.client.session.getAuthKey(f.client.session.dcId), f.key);
  }
});

test("a failed fallback stops after one retry instead of opening competing sessions", async () => {
  const f = fixture();
  f.client.connect = async () => { f.events.push("connect"); throw Object.assign(new Error("network unreachable"), { code: "ENETUNREACH" }); };
  await assert.rejects(connectTelegramTransport(f.client), /network unreachable/);
  assert.deepEqual(f.events, ["connect", "disconnect", "connect"]);
});

test("a reachable connection is left alone", async () => {
  const f = fixture();
  f.client.connect = async () => { f.events.push("connect"); };
  await connectTelegramTransport(f.client);
  assert.deepEqual(f.events, ["connect"]);
  assert.equal(f.client.session.serverAddress, "2001:db8::1");
});
