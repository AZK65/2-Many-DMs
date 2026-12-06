/** Loading labels and native IDs are not a resolved X profile. */
export function isXPlaceholderIdentity(value?: string | null): boolean {
  const text = value?.trim() || "";
  return !text || /^(?:member|group member|x user|twitter user|unknown(?: user)?|x group|group chat)$/i.test(text) ||
    /^(?:x:)?(?:\d+[-:]\d+|\d{8,}|g\d+)$/i.test(text);
}

export function xProfileAvatar(value?: string | null): string | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.hostname === "pbs.twimg.com" && !url.username && !url.password && !url.port
      ? url.href : undefined;
  } catch { return undefined; }
}
