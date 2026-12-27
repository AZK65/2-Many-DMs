// XChat entity offsets count Unicode code points, whereas JS regex offsets
// count UTF-16 code units. Skip address and URL fragments, including @ in
// login URLs. Scan the final text after any composer transformations.
export function xMentions(text: string) {
  const results: { index: number; token: string; handle: string; start: number; end: number }[] = [];
  let previous = 0, offset = 0;
  for (const match of text.matchAll(/(?:[a-z][\w+.-]*:\/\/|www\.)[^\s<>]+|(?<![\p{L}\p{N}_.+@/%-])@([a-z\d_]{1,15})(?![\p{L}\p{N}_@])/giu)) {
    if (!match[1]) continue;
    const index = match.index!;
    offset += Array.from(text.slice(previous, index)).length;
    results.push({ index, token: match[0], handle: match[1].toLowerCase(), start: offset, end: offset + match[0].length });
    previous = index + match[0].length;
    offset += match[0].length;
  }
  return results;
}

export function xMentionsMe(text: string, handle: string, entries: unknown) {
  if (!handle || !Array.isArray(entries)) return false;
  const name = handle.replace(/^@/, "").toLowerCase();
  return xMentions(text).some(m => m.handle === name &&
    entries.some(e => e?.indices?.[0] === m.start && e?.indices?.[1] === m.end));
}
