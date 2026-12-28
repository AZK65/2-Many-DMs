import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { whatsappDisplay } from "../src/lib/whatsapp-display";
import { phoneScore } from "../src/lib/phone-search";

test("only reciprocal mappings in the same WhatsApp account reveal a number", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "display-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const chat = { platform: "whatsapp", externalId: "982345678901@lid", accountId: "a",
    contact: { name: "Sam", handle: "982345678901", phone: null, isGroup: false } };
  const other = { ...chat, accountId: "b" };
  for (const account of ["a", "b"]) {
    const dir = path.join(root, ".baileys_auth", account);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "lid-mapping-982345678901_reverse.json"), '"12025550123"');
    await writeFile(path.join(dir, "lid-mapping-12025550123.json"), account === "a" ? '"982345678901"' : '"99"');
  }
  const group = { ...chat, contact: { ...chat.contact, isGroup: true } };
  const direct = { ...chat, externalId: "12025550124@s.whatsapp.net" };
  const result = await whatsappDisplay([chat, other, group, direct], root);
  assert.deepEqual(result.get(chat), { name: "Sam", handle: "+12025550123" });
  assert.equal(result.get(other)?.handle, "Number unavailable");
  assert.equal(result.has(group), false);
  assert.equal(result.get(direct)?.handle, "+12025550124");
  assert.equal(chat.contact.handle, "982345678901");
});

test("phone searches match formatting and partial numbers", () => {
  assert.ok(phoneScore("+1 (202) 555-0123", "+12025550123") > phoneScore("555-0123", "+12025550123"));
  assert.ok(phoneScore("5550123", null, "+1 (202) 555-0123"));
  assert.equal(phoneScore("Sam 555", "5550123"), 0);
  assert.equal(phoneScore("982345", "982345678901@lid"), 0);
});
