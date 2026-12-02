import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { privateDiscordMessage } from "./discord-search-core";
import { DiscordSearchAdapter } from "./adapters/discord-search";
import { discordAttachmentMedia, downloadDiscordAttachment } from "./discord-attachments";
import { MEDIA_DIR, MAX_BYTES } from "./media";

const chat = { id: "123", type: 1, recipients: [{ id: "456", username: "customer" }] };
const file = { id: "888", filename: "screenshot.png", content_type: "image/png", url: "https://cdn.discordapp.com/attachments/123/888/screenshot.png?ex=fixture", size: 3 };
const raw = { id: "789", channel_id: "123", timestamp: "2026-12-02T15:00:00Z", content: "Here is the screenshot", author: { id: "456", username: "customer" }, attachments: [file] };

test("screenshots retain captions, native identity and image metadata instead of filename-only text", () => {
  const message = privateDiscordMessage(chat, raw, "999")!;
  assert.equal(message.body, raw.content);
  assert.equal(message.media?.type, "image");
  assert.equal(message.media?.url, file.url);
  assert.equal(message.media?.name, file.filename);
  assert.equal(message.messageExternalId, "discord:123:789");
  assert.equal(message.historical, true);
  assert.equal(privateDiscordMessage(chat, { ...raw, content: "" }, "999")!.body, "");
  const multiple = privateDiscordMessage(chat, { ...raw, attachments: [file, { ...file, id: "889", filename: "second.png" }] }, "999")!;
  assert.match(multiple.body, /Attachments: second.png/);
  assert.doesNotMatch(multiple.body, /Attachments: screenshot.png/);
  for (const [filename, type] of [["photo.PNG", "image"], ["voice.ogg", "audio"], ["clip.mp4", "video"], ["data.pdf", "file"]]) {
    assert.equal(discordAttachmentMedia({ ...file, content_type: undefined, filename }, chat.id).type, type);
  }
});

test("attachment URLs require the Discord CDN and exact channel and attachment identities", async t => {
  let requests = 0;
  t.mock.method(globalThis, "fetch", async () => { requests++; throw new Error("Should not fetch"); });
  for (const url of ["http://cdn.discordapp.com/attachments/123/888/a.png", "https://evil.test/attachments/123/888/a.png", "https://cdn.discordapp.com/attachments/124/888/a.png", "https://cdn.discordapp.com/attachments/123/889/a.png", "https://user:secret@cdn.discordapp.com/attachments/123/888/a.png", "https://cdn.discordapp.com:8443/attachments/123/888/a.png"]) {
    assert.equal(discordAttachmentMedia({ ...file, url }, "123").url, null);
    await assert.rejects(downloadDiscordAttachment("fixture", "discord:123:789", "123", { ...file, url }), /unavailable or invalid/);
  }
  await assert.rejects(downloadDiscordAttachment("fixture", "discord:123:789", "123", { ...file, size: MAX_BYTES + 1 }), /size limit/);
  assert.equal(requests, 0);
});

test("recovery refreshes signed URLs through a bounded read and archives bytes without sending credentials to the CDN", async t => {
  const account = `fixture-${randomUUID()}`;
  const adapter = new DiscordSearchAdapter({ token: "secret-fixture", userId: "999", username: "fixture" }, account) as any;
  const saved: any[] = []; const reads: string[] = []; let downloads = 0;
  adapter.channels.set("123", chat);
  adapter.onMessage = async (message: any) => { saved.push(message); };
  adapter.request = async (route: string) => { reads.push(route); return [raw]; };
  t.mock.method(globalThis, "fetch", async (url: string, options: RequestInit) => {
    downloads++; assert.equal(String(url), file.url); assert.equal(options.headers, undefined); assert.equal(options.redirect, "error");
    return new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "image/png" } });
  });
  t.after(async () => { await adapter.stop(); for (const m of saved) if (m.media?.url?.startsWith("/media/")) await fs.rm(path.join(MEDIA_DIR, path.basename(m.media.url)), { force: true }); });
  await adapter.recoverMedia("123", "discord:123:789");
  assert.deepEqual(reads, ["/channels/123/messages?limit=1&before=790"]);
  assert.equal(saved.length, 2); assert.equal(saved[0].body, raw.content);
  assert.match(saved[1].media.url, /^\/media\//);
  assert.deepEqual([...await fs.readFile(path.join(MEDIA_DIR, path.basename(saved[1].media.url)))], [1, 2, 3]);
  await adapter.ingest(raw);
  assert.equal(saved.at(-1).media.url, saved[1].media.url, "history replay must not replace a permanent local image with an expiring URL");
  await adapter.recoverMedia("123", "discord:123:789");
  assert.equal(downloads, 1);
  await assert.rejects(adapter.recoverMedia("124", "discord:123:789"), /not accessible/);
  adapter.request = async () => [{ ...raw, id: "788" }];
  await assert.rejects(adapter.recoverMedia("123", "discord:123:789"), /no longer provides/);
});

test("a failed download keeps recoverable metadata and does not block live message ingestion", async t => {
  const adapter = new DiscordSearchAdapter({ token: "fixture", userId: "999", username: "fixture" }, `fixture-${randomUUID()}`) as any;
  const saved: any[] = []; adapter.channels.set("123", chat); adapter.onMessage = async (message: any) => { saved.push(message); };
  adapter.request = async () => [raw];
  let finish!: (r: Response) => void;
  t.mock.method(globalThis, "fetch", () => new Promise<Response>(r => { finish = r; }));
  t.after(() => adapter.stop());
  const recovery = adapter.recoverMedia("123", "discord:123:789");
  await new Promise(r => setImmediate(r));
  await adapter.ingest({ ...raw, id: "790", content: "Live text", attachments: [] });
  assert.equal(saved.at(-1).body, "Live text");
  finish(new Response("expired", { status: 403 }));
  await assert.rejects(recovery, /download failed/);
  assert.equal(saved[0].media.type, "image"); assert.equal(saved[0].messageExternalId, "discord:123:789");
});
