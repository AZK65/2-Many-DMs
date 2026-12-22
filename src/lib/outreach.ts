export const storeTypes = ["Shopify", "WooCommerce", "Brand owner"] as const;
export type StoreType = typeof storeTypes[number];
export type Site = {
  url: string; visits: number | null; month: string; category?: string; storeType?: StoreType;
  owner?: { url: string; source: string };
  reviewNote?: string;
};
export type SiteContext = {
  summary: string;
  opener?: string;
  sources?: { label: string; url: string }[];
};
export type Person = {
  key: string;
  name: string;
  company: string;
  emails: string[];
  events?: string[];
  sites: Site[];
  siteContext?: SiteContext;
};
export type Entry = { phone: string; people: Person[]; note: string; hold: string };
export type FollowUp = { days: number; text: string };
export type Sequence = {
  steps: (FollowUp & { id?: string; sentAt?: string })[];
  index: number;
  status: "waiting" | "sending" | "replied" | "stopped" | "complete" | "failed" | "unconfirmed";
  dueAt?: string;
  startedAt?: string;
};
export const sequenceLabels: Record<Sequence["status"], string> = {
  waiting: "Waiting for a reply", sending: "Sending follow-up", replied: "Replied · Follow-ups stopped",
  stopped: "Follow-ups stopped", complete: "Sequence complete", failed: "Follow-up failed", unconfirmed: "Check delivery",
};
export type Stage = "review" | "ready" | "excluded" | "sending" | "sent" | "unconfirmed" | "failed";
export type Recipient = Entry & {
  stage: Stage;
  permission?: { source: string; recordedAt: string };
  attempt?: { id: string; at: string; text: string; accountId: string; conversationId?: string; externalId?: string };
  sequence?: Sequence;
};
export type Outreach = { name: string; revision: number; draft: string; followUps?: FollowUp[]; recipients: Recipient[] };
export type Sender = { id: string; label: string | null };
export type Snapshot = { campaign: Outreach | null; senders: Sender[] };

export const stageNames: Record<Stage, string> = {
  review: "Needs opt-in", ready: "Ready", excluded: "Excluded", sending: "Sending",
  sent: "Sent", unconfirmed: "Unconfirmed", failed: "Failed",
};

export const statusFilters = { ...stageNames, waiting: "Waiting for reply", seen: "Seen", replied: "Replied" };
// The inbox changes independently of campaign edits. Never persist previews in the campaign.
export type OutreachReplies = Record<string, { at: string; preview: string }>;
export type OutreachReceipts = Record<string, "delivered" | "seen">;
export type StatusFilter = keyof typeof statusFilters;
export type CategorySelection = string | string[];

// A worker can disappear after claiming a send. Show uncertainty after the
// dispatch and receipt timeouts without releasing the claim or retrying.
export function deliveryView(item: Recipient, now: number) {
  const stale = (at?: string) => !at || now - Date.parse(at) > 180_000;
  if (item.stage === "sending" && stale(item.attempt?.at)) return { ...item, stage: "unconfirmed" as const };
  if (item.sequence?.status === "sending" && stale(item.sequence.startedAt)) {
    return { ...item, sequence: { ...item.sequence, status: "unconfirmed" as const } };
  }
  return item;
}

export function hasReplied(item: Recipient, replies: OutreachReplies) {
  return item.stage === "sent" && (item.sequence?.status === "replied" || !!(item.attempt && replies[item.attempt.id]));
}

export function matchesStatus(item: Recipient, filters: StatusFilter[], replies: OutreachReplies = {}, receipts: OutreachReceipts = {}) {
  return !filters.length || filters.includes(item.stage) ||
    (item.stage === "sent" && filters.includes("seen") && receipts[item.attempt?.id ?? ""] === "seen") ||
    (item.stage === "sent" && (hasReplied(item, replies)
      ? filters.includes("replied")
      : item.sequence?.status === "waiting" && filters.includes("waiting")));
}

export function eventsFor(entry: Entry) {
  return [...new Set(entry.people.flatMap(person => person.events ?? []))];
}

export function eventCounts(recipients: Recipient[]) {
  const totals = new Map<string, number>();
  for (const entry of recipients) {
    for (const event of eventsFor(entry)) totals.set(event, (totals.get(event) ?? 0) + 1);
  }
  return [...totals].sort(([a], [b]) => a.localeCompare(b));
}

export function toggleCategory(selected: string[], value: string) {
  if (selected.includes(value)) return selected.filter(label => label !== value);
  // The entire Ecom audience supersedes its narrower store types, and vice versa.
  const keep = selected.filter(label => value === "Ecom" ? !label.startsWith("Ecom · ")
    : !value.startsWith("Ecom · ") || label !== "Ecom");
  return [...keep, value];
}

export function readAudience(params: URLSearchParams) {
  const stores = params.getAll("store").filter(Boolean);
  const categories = params.getAll("category").filter(Boolean).flatMap(label =>
    label === "Ecom" && stores.length ? stores.map(store => "Ecom · " + store) : [label]);
  const statuses = params.getAll("status").filter((value): value is StatusFilter => Object.hasOwn(statusFilters, value));
  const events = [...new Set(params.getAll("event").filter(Boolean))];
  return { categories: [...new Set(categories)], statuses: [...new Set(statuses)], events, traffic: params.get("traffic") === "1" };
}

export function writeAudience(params: URLSearchParams, categories: string[], statuses: StatusFilter[], traffic: boolean, events: string[] = []) {
  for (const key of ["contact", "category", "store", "status", "traffic", "event"]) params.delete(key);
  for (const label of categories) {
    if (label.startsWith("Ecom · ")) {
      if (!params.getAll("category").includes("Ecom")) params.append("category", "Ecom");
      params.append("store", label.slice("Ecom · ".length));
    } else params.append("category", label);
  }
  for (const status of statuses) params.append("status", status);
  for (const event of events) params.append("event", event);
  if (traffic) params.set("traffic", "1");
}

export function domain(url: string) {
  return new URL(url).hostname.replace(/^www\./, "");
}

export function siteCategory(site: Site) {
  return site.category || "Needs review";
}

export function siteLabel(site: Site) {
  return site.category === "Ecom" && site.storeType ? `Ecom · ${site.storeType}` : siteCategory(site);
}

export function siteDescription(site: Site) {
  return site.owner && site.category === "Ecom" && !site.storeType ? "Ecom · Platform unconfirmed" : siteLabel(site);
}

export function matchesCategory(site: Site, category: string) {
  return !category || siteCategory(site) === category || siteLabel(site) === category;
}

export function merchantSearch(query: string) {
  const term = query.trim().toLowerCase();
  if (term === "ecom") return "Ecom";
  const store = storeTypes.find(type => type.toLowerCase() === term);
  return store ? `Ecom · ${store}` : "";
}

export function websiteKey(url: string) {
  const parsed = new URL(url);
  // Keep storefronts and profiles on the same hosting service distinct.
  return domain(url) + parsed.pathname.replace(/\/$/, "") + parsed.search + parsed.hash;
}

export function categoryCounts(recipients: Recipient[]) {
  const counts = new Map<string, number>();
  for (const r of recipients) {
    // A number can match several storefronts but must count once per filter.
    const labels = new Set(r.people.flatMap(p => p.sites.flatMap(s => [siteCategory(s), siteLabel(s)])));
    for (const label of labels) counts.set(label, (counts.get(label) || 0) + 1);
  }
  const priority = ["Ecom", ...storeTypes.map(t => `Ecom · ${t}`)];
  const rank = (name: string) => priority.includes(name) ? priority.indexOf(name) : priority.length;
  return [...counts.entries()].sort(([a], [b]) => rank(a) - rank(b) || a.localeCompare(b));
}

export function topSite(person: Person, category: CategorySelection = "") {
  const labels = typeof category === "string" ? (category ? [category] : []) : category;
  const matches = person.sites.filter(site => !labels.length || labels.some(label => matchesCategory(site, label)));
  // Represent an owner with its own storefronts, even if only the company has a visit estimate.
  const sites = matches.flatMap(site => {
    if (site.storeType !== "Brand owner") return [site];
    const stores = person.sites.filter(s => s.owner?.url === site.url && s.category === "Ecom" && s.storeType !== "Brand owner");
    if (!stores.length) return [site];
    return labels.includes("Ecom · Brand owner") ? stores.filter(s => !matches.includes(s)) : [];
  });
  return sites.reduce<Site | undefined>((best, site) =>
    !best || (site.visits ?? -1) > (best.visits ?? -1) ? site : best, undefined);
}

const eventList = new Intl.ListFormat("en", { type: "conjunction" });

export function preview(draft: string, entry: Entry, category: CategorySelection = "", events: string[] = []) {
  const person = entry.people[0];
  const site = topSite(person, category);
  const fields: Record<string, string> = {
    firstName: person.name.split(/\s+/)[0],
    name: person.name,
    // Filter by the current audience, but only name events recorded for this person.
    event: draft.includes("{{event}}") ? eventList.format([...new Set(person.events)]
      .filter(name => !events.length || events.includes(name))) : "",
    company: person.company,
    website: site ? domain(site.url) : "",
    email: person.emails[0] || "",
  };
  const missing = new Set<string>();
  const text = draft.trim().replace(/\{\{([^{}]*)\}\}/g, (token, key: string) => {
    if (Object.hasOwn(fields, key) && fields[key]) return fields[key];
    missing.add(token);
    return token;
  });
  if (/\{\{|\}\}/.test(text) && !missing.size) missing.add("incomplete field");
  if (text.length > 4096) missing.add("message too long");
  return { text, missing: [...missing] };
}

export function canReview(entry: Recipient) {
  return !entry.hold && entry.people.length === 1 && !entry.attempt;
}

export function personalizedSteps(steps: FollowUp[], entry: Entry, category: CategorySelection = "", events: string[] = []) {
  return steps.map(step => ({ days: step.days, text: preview(step.text, entry, category, events).text }));
}

export function readyFor(entry: Recipient, draft: string, category: CategorySelection = "", steps: FollowUp[] = [], events: string[] = []) {
  return canReview(entry) && entry.stage === "ready" && !!entry.permission?.source && !!draft.trim()
    && (!category.length || !!topSite(entry.people[0], category))
    && (!events.length || !!entry.people[0].events?.some(name => events.includes(name)))
    && !preview(draft, entry, category, events).missing.length
    && steps.every(step => !!step.text.trim() && !preview(step.text, entry, category, events).missing.length);
}

// Pasting spreadsheet cells imports data only. No column can opt someone in.
export function pastedEntries(input: string): Entry[] {
  return input.trim().split(/\r?\n/).filter(line => line.trim()).map((line, index) => {
    const [name, number, email, site, visits, month, company, category, store, event] = line.split("\t").map(s => s.trim());
    const events = [...new Set((event || "").split(";").map(s => s.trim()).filter(Boolean))];
    const phone = (number || "").replace(/[\s'().-]/g, "");
    const count = visits ? Number(visits.replace(/,/g, "")) : null;
    const storeType = storeTypes.find(type => type.toLowerCase() === store?.toLowerCase());
    if (store && (!storeType || !site || category?.toLowerCase() !== "ecom")) {
      throw new Error(`Check row ${index + 1}. Store type requires an Ecom website. Use ${storeTypes.join(", ")}.`);
    }
    if (!name || !/^\+[1-9]\d{6,14}$/.test(phone) ||
        (count !== null && (!Number.isSafeInteger(count) || count < 0 || !site || !month))) {
      throw new Error(`Check row ${index + 1}. Include a name and international phone number. Visits need a site and month.`);
    }
    return { phone, people: [{ key: phone, name, company: company || "", emails: email ? [email] : [],
      ...(events.length ? { events } : {}),
      sites: site ? [{ url: /^https?:\/\//i.test(site) ? site : "https://" + site, visits: count, month: month || "",
        ...(category ? { category: category.toLowerCase() === "ecom" ? "Ecom" : category } : {}), ...(storeType ? { storeType } : {}) }] : [],
    }], note: "", hold: "" };
  });
}

// A permission list may describe a different population. It cannot add new
// contacts, restore exclusions or pick between two numbers for one person.
export function matchOptIns(campaign: Outreach, phones: string[]) {
  const selected = new Set(phones);
  const occupied = new Set(campaign.recipients.filter(r => r.stage === "ready" || r.attempt)
    .flatMap(r => r.people.map(p => p.key)));
  const candidates = campaign.recipients.filter(r => selected.has(r.phone) && r.stage === "review"
    && canReview(r) && !occupied.has(r.people[0].key));
  const seen = new Set<string>();
  for (const item of candidates) {
    const key = item.people[0].key;
    if (seen.has(key)) occupied.add(key);
    seen.add(key);
  }
  return candidates.filter(r => !occupied.has(r.people[0].key));
}
