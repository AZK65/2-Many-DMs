import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { isXPlaceholderIdentity, xProfileAvatar } from "./x-contact-identity";
import type { InboundMessage } from "./adapters/types";

test("X loading labels and IDs are not names; avatars must be X CDN URLs", () => {
  for (const name of ["Member", " X user ", "Unknown user", "100-200", "g12345", "", undefined]) assert.equal(isXPlaceholderIdentity(name), true);
  for (const name of ["Alex", "Member Services", "Project team"]) assert.equal(isXPlaceholderIdentity(name), false);
  assert.equal(xProfileAvatar("https://pbs.twimg.com/profile_images/synthetic.jpg"), "https://pbs.twimg.com/profile_images/synthetic.jpg");
  for (const url of ["http://pbs.twimg.com/a", "https://example.invalid/a", "https://user@pbs.twimg.com/a", "data:image/png;base64,abc"]) assert.equal(xProfileAvatar(url), undefined);
});

test("profile hydration repairs an unchanged inbox preview without touching messages or user edits", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "x-profile-test-"));
  const previous = process.env.DATABASE_URL;
  process.env.DATABASE_URL = `file:${path.join(directory, "test.db")}`;
  let store: typeof import("./store") | undefined;
  let adapter: any;
  try {
    assert.equal(spawnSync("sqlite3", [path.join(directory, "test.db"), "PRAGMA user_version=0;"]).status, 0);
    const setup = spawnSync(process.execPath, ["node_modules/prisma/build/index.js", "db", "push", "--skip-generate"], { env: process.env, encoding: "utf8" });
    assert.equal(setup.status, 0, setup.stdout + setup.stderr);
    store = await import("./store");
    await store.prismaReady;
    const { prisma, persistInbound, repairXContactIdentity } = store;
    const user = await prisma.user.create({ data: { email: "identity@example.invalid" } });
    const account = await prisma.account.create({ data: { userId: user.id, platform: "x" } });
    const other = await prisma.account.create({ data: { userId: user.id, platform: "x" } });
    const { XAdapter } = await import("./adapters/x");
    // No real browser, credentials, checkpoint files, network, or customer data.
    adapter = new XAdapter() as any;
    const row = { id: "100-200", name: "Member", handle: "", preview: "Synthetic reply", direction: "in", unread: true,
      inboxCategory: "general", timestamp: Date.now(), timeLabel: new Date().toISOString(), avatar: undefined as string | undefined };
    const messages: InboundMessage[] = [];
    Object.assign(adapter, { accountId: account.id, state: "ready", busy: true,
      page: { isClosed: () => false, url: () => "https://x.com/i/chat" },
      scrapeConversations: async () => [row], persistRepairState: () => {}, scheduleAutomaticRepair: () => {},
      onMessage: async (m: InboundMessage) => { messages.push(m); await persistInbound({ ...m, accountId: account.id }); } });
    await adapter.syncLivePreviews();
    const chat = await prisma.conversation.findFirstOrThrow({ where: { accountId: account.id } });
    await prisma.conversation.update({ where: { id: chat.id }, data: { pinned: true, todo: true } });
    row.name = "Alex";
    row.avatar = "https://pbs.twimg.com/profile_images/synthetic.jpg";
    await adapter.syncLivePreviews();
    assert.equal(messages.length, 1, "a changed profile is not a new message");
    const after = await prisma.conversation.findUniqueOrThrow({ where: { id: chat.id }, include: { contact: true } });
    assert.equal(after.contact.name, "Alex");
    assert.equal(after.contact.handle, "Alex");
    assert.equal(after.contact.avatarUrl, row.avatar);
    assert.equal(after.unread, chat.unread);
    assert.equal(after.lastMessageAt.getTime(), chat.lastMessageAt.getTime());
    assert.equal(after.pinned, true); assert.equal(after.todo, true);
    assert.equal(await prisma.message.count(), 1);
    assert.equal(await repairXContactIdentity(other.id, row.id, { name: "Wrong account" }), false);

    await persistInbound({ ...messages[0], accountId: account.id, contact: { externalKey: "x:100-200", name: "Member", handle: "Member" } });
    assert.equal((await prisma.contact.findUniqueOrThrow({ where: { id: after.contactId } })).name, "Alex");
    assert.equal((await prisma.contact.findUniqueOrThrow({ where: { id: after.contactId } })).handle, "Alex");
    await prisma.contact.update({ where: { id: after.contactId }, data: { name: "My custom name" } });
    row.name = "Different platform name";
    await adapter.syncLivePreviews();
    assert.equal((await prisma.contact.findUniqueOrThrow({ where: { id: after.contactId } })).name, "My custom name");
    assert.equal(await prisma.message.count(), 1);
  } finally {
    if (adapter) await adapter.stop();
    await store?.prisma.$disconnect();
    if (previous === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = previous;
    rmSync(directory, { recursive: true, force: true });
  }
});
