import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { MEDIA_DIR, MAX_BYTES, saveMediaStream } from "./media";
import type { InboundMessage } from "./adapters/types";

export type DiscordAttachment = {
  id?: string; filename: string; content_type?: string | null; url?: string; proxy_url?: string; size?: number;
};

export function discordAttachmentMedia(file: DiscordAttachment, channelId: string): NonNullable<InboundMessage["media"]> {
  const extension = path.extname(file.filename || "").slice(1).toLowerCase();
  const mime = (file.content_type || "").toLowerCase();
  const type = mime.startsWith("image/") || /^(png|jpe?g|gif|webp|avif|heic)$/.test(extension) ? "image"
    : mime.startsWith("video/") || /^(mp4|webm|mov)$/.test(extension) ? "video"
    : mime.startsWith("audio/") || /^(mp3|ogg|m4a|wav|flac)$/.test(extension) ? "audio" : "file";
  let url: string | null = null;
  for (const candidate of [file.url, file.proxy_url]) {
    try {
      const parsed = new URL(candidate || "");
      const match = parsed.pathname.match(/^\/attachments\/(\d+)\/(\d+)\/[^/]+$/);
      if (parsed.protocol === "https:" && !parsed.username && !parsed.password && !parsed.port &&
          ["cdn.discordapp.com", "media.discordapp.net"].includes(parsed.hostname) && match?.[1] === channelId &&
          (!file.id || match[2] === file.id)) { url = parsed.href; break; }
    } catch { /* Missing or untrusted URLs remain recoverable placeholders. */ }
  }
  return { type, url, name: file.filename, ...(extension === "gif" ? { isGif: true } : {}) };
}

function location(accountId: string, messageKey: string, file: DiscordAttachment) {
  const key = `${accountId}_${messageKey}_${file.id || createHash("sha256").update(file.filename || "attachment").digest("hex").slice(0, 20)}`.replace(/[^a-zA-Z0-9_.-]/g, "_");
  const ext = path.extname(file.filename || "").slice(1).replace(/[^a-zA-Z0-9]/g, "").toLowerCase() || "bin";
  return { key, ext, url: `/media/${key}.${ext}`, full: path.join(MEDIA_DIR, `${key}.${ext}`) };
}

export function cachedDiscordAttachment(accountId: string, messageKey: string, file: DiscordAttachment): string | undefined {
  const stored = location(accountId, messageKey, file);
  try { const stat = fs.statSync(stored.full); if (stat.isFile() && stat.size > 0) return stored.url; } catch {}
  return undefined;
}

export async function downloadDiscordAttachment(accountId: string, messageKey: string, channelId: string, file: DiscordAttachment, signal?: AbortSignal): Promise<string> {
  const url = discordAttachmentMedia(file, channelId).url;
  if (!url) throw new Error("Discord attachment URL is unavailable or invalid.");
  const cached = cachedDiscordAttachment(accountId, messageKey, file);
  if (cached) return cached;
  if ((file.size || 0) > MAX_BYTES) throw new Error("Discord attachment exceeds the download size limit.");
  // The signed CDN URL needs no account token. Never forward it on redirects.
  const response = await fetch(url, { redirect: "error", signal: AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(60_000)]) });
  if (!response.ok || !response.body) { await response.body?.cancel(); throw new Error(`Discord attachment download failed (${response.status}).`); }
  if (Number(response.headers.get("content-length")) > MAX_BYTES) { await response.body.cancel(); throw new Error("Discord attachment exceeds the download size limit."); }
  const stored = location(accountId, messageKey, file);
  return saveMediaStream(stored.key, stored.ext, Readable.fromWeb(response.body as any), MAX_BYTES);
}
