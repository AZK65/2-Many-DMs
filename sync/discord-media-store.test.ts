import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { privateDiscordMessage } from "./discord-search-core";

test("recovering a filename-only Discord screenshot enriches the same row without changing dates, unread counts or manual notes", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "discord-media-store-"));
  const previous = process.env.DATABASE_URL;
  process.env.DATABASE_URL = `file:${path.join(directory, "test.db")}`;
  let store: typeof import("./store") | undefined;
  try {
    const create = spawnSync("sqlite3", [path.join(directory, "test.db"), "PRAGMA user_version=0;"], { encoding: "utf8" });
    assert.equal(create.status, 0, create.stderr);
    const setup = spawnSync(process.execPath, ["node_modules/prisma/build/index.js", "db", "push", "--skip-generate"], { env: process.env, encoding: "utf8" });
    assert.equal(setup.status, 0, setup.stdout + setup.stderr);
    store = await import("./store"); await store.prismaReady;
    const { prisma, persistInbound } = store;
    const user = await prisma.user.create({ data: { email: "fixture@example.invalid" } });
    const account = await prisma.account.create({ data: { userId: user.id, platform: "discord", driver: "personal-readonly" } });
    const chat = { id: "123", type: 1, recipients: [{ id: "456", username: "fixture" }] };
    const raw = { id: "789", channel_id: "123", timestamp: "2026-12-02T15:00:00Z", author: { id: "456" }, content: "Screenshot caption", attachments: [{ id: "888", filename: "image.png", url: "https://cdn.discordapp.com/attachments/123/888/image.png" }] };
    const normalized = { ...privateDiscordMessage(chat, raw, "999")!, accountId: account.id };
    await persistInbound({ ...normalized, body: "Screenshot caption\nAttachments: image.png", media: undefined });
    const original = await prisma.message.findUniqueOrThrow({ where: { externalKey: normalized.messageExternalId } });
    await prisma.conversation.update({ where: { id: original.conversationId }, data: { unread: 7, todoNote: "Preserve note" } });
    await persistInbound(normalized);
    const recovered = { ...normalized, media: { ...normalized.media!, url: "/media/synthetic-fixture.png" } };
    await persistInbound(recovered); await persistInbound(recovered);
    const row = await prisma.message.findUniqueOrThrow({ where: { id: original.id } });
    assert.equal(await prisma.message.count(), 1);
    assert.equal(row.body, raw.content); assert.equal(row.mediaType, "image"); assert.equal(row.mediaUrl, "/media/synthetic-fixture.png");
    assert.equal(row.createdAt.getTime(), original.createdAt.getTime()); assert.equal(row.editedAt, null);
    const conversation = await prisma.conversation.findUniqueOrThrow({ where: { id: original.conversationId } });
    assert.equal(conversation.unread, 7); assert.equal(conversation.todoNote, "Preserve note");
  } finally {
    await store?.prisma.$disconnect();
    if (previous === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = previous;
    rmSync(directory, { recursive: true, force: true });
  }
});
