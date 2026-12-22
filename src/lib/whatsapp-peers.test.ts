import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import type { PrismaClient } from "@prisma/client";
import { linkedAddress, relatedChats, syncOutreachNames } from "./whatsapp-peers";
import type { Recipient } from "./outreach";

test("only reciprocal, account-local mappings join WhatsApp direct chats", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "linked-test-"));
  const old = process.env.DATA_DIR;
  process.env.DATA_DIR = root;
  t.after(async () => {
    if (old === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = old;
    await fs.rm(root, { force: true, recursive: true });
  });
  const folder = path.join(root, ".baileys_auth", "sender");
  await fs.mkdir(folder, { recursive: true });
  const write = (key: string, value: string) => fs.writeFile(path.join(folder, "lid-mapping-" + key + ".json"), JSON.stringify(value));
  await write("123456789", "98765");
  const phone = "123456789@c.us", lid = "98765@lid";
  assert.equal(await linkedAddress("sender", phone), undefined);
  await write("98765_reverse", "11111");
  assert.equal(await linkedAddress("sender", lid), undefined);
  assert.equal(await linkedAddress("sender", phone), undefined);
  await write("98765_reverse", "123456789");
  assert.equal(await linkedAddress("sender", phone), lid);
  assert.equal(await linkedAddress("sender", lid), phone);
  assert.equal(await linkedAddress("other", phone), undefined);
  assert.equal(await linkedAddress("../sender", phone), undefined);
  assert.equal(await linkedAddress("sender", "123456789@g.us"), undefined);
  const thread = { id: "original", accountId: "sender", platform: "whatsapp", externalId: phone, contact: { isGroup: false } };
  const db = { conversation: { findMany({ where }: any) {
    assert.equal(where.accountId, "sender");
    assert.equal(where.contact.isGroup, false);
    assert.equal(where.hidden, false);
    assert.ok(where.externalId.in.includes(lid));
    return [{ id: "incoming", externalId: lid }];
  } } } as unknown as PrismaClient;
  const matches = await relatedChats(db, [thread, { ...thread, id: "group", contact: { isGroup: true } }]);
  assert.deepEqual([...matches], [["original", [{ id: "incoming", externalId: lid }]]]);
});

test("sync only names exact single-person sends with placeholder names", async t => {
  const old = process.env.DATA_DIR;
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "names-test-"));
  process.env.DATA_DIR = root;
  t.after(async () => {
    await new Promise(resolve => setTimeout(resolve, 50));
    if (old === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = old;
    await fs.rm(root, { force: true, recursive: true });
  });
  const item: Recipient = { stage: "sent", people: [{ name: "Demo Guest", key: "person", emails: [], company: "", sites: [] }],
    phone: "+12025550192", hold: "", note: "", attempt: { id: "sent", conversationId: "thread", accountId: "wa", at: "", text: "" } };
  const contact = { id: "peer", isGroup: false, name: item.phone };
  const conversation = { id: "thread", platform: "whatsapp", accountId: "wa", externalId: "12025550192@c.us", contact };
  const db = {
    conversation: { findMany: () => [] },
    message: { findMany({ where }: any) {
      assert.equal(where.conversation.account.userId, "owner");
      assert.equal(where.direction, "out");
      return [{ id: "sent", conversation }];
    } },
    contact: { updateMany({ data, where }: any) {
      assert.equal(where.name, item.phone);
      assert.equal(where.id, contact.id);
      assert.equal(data.name, "Demo Guest");
      return { count: 1 };
    } },
  } as unknown as PrismaClient;
  const run = () => syncOutreachNames(db, "owner", [item]);
  assert.equal(await run(), 1);
  item.people.push(item.people[0]);
  assert.equal(await run(), 0);
  item.people.pop();
  conversation.accountId = "wrong";
  assert.equal(await run(), 0);
  conversation.accountId = "wa";
  contact.name = "My saved name";
  assert.equal(await run(), 0);
  item.stage = "unconfirmed";
  assert.equal(await run(), 0);
});
