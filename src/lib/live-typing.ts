type Snapshot = { account: string; chat: string; name?: string; remaining: number }[];
let active: { key: string; name?: string; until: number }[] = [];
const listeners = new Set<() => void>();
let expiry: ReturnType<typeof setTimeout> | undefined;

export const typingKey = (account: string, chat: string) => JSON.stringify([account, chat]);
export function subscribeTyping(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

// Use relative durations so clock skew between the browser and host can't
// leave the indicator stuck after a dropped stop event or a worker restart.
function refresh() {
  clearTimeout(expiry);
  const now = Date.now();
  active = active.filter(row => row.until > now);
  if (active.length) expiry = setTimeout(refresh, Math.min(...active.map(row => row.until)) - now);
  listeners.forEach(listener => listener());
}

export function setTyping(snapshot: Snapshot) {
  const now = Date.now();
  active = snapshot.map(row => ({
    key: typingKey(row.account, row.chat), name: row.name, until: now + Math.min(10_000, row.remaining),
  }));
  refresh();
}

export function typingLabel(key: string, group: boolean) {
  const people = active.filter(row => row.key === key);
  if (!people.length) return "";
  if (!group) return "Typing";
  if (people.length > 1) return `${people.length} people are typing`;
  return people[0].name ? `${people[0].name} is typing` : "Someone is typing";
}
