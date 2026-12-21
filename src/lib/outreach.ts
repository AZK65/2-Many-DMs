export const storeTypes = ["Shopify", "WooCommerce", "Brand owner"] as const;
export type StoreType = typeof storeTypes[number];
export type Site = {
  url: string; visits: number | null; month: string; category?: string; storeType?: StoreType;
  owner?: { url: string; source: string };
  reviewNote?: string;
};
export type Person = {
  key: string;
  name: string;
  company: string;
  emails: string[];
  sites: Site[];
};
export type Entry = { phone: string; people: Person[]; note: string; hold: string };
export type FollowUp = { days: number; text: string };
export type Sequence = {
  steps: (FollowUp & { id?: string; sentAt?: string })[];
  index: number;
  status: "waiting" | "sending" | "replied" | "stopped" | "complete" | "failed" | "unconfirmed";
  dueAt?: string;
};
export const sequenceLabels: Record<Sequence["status"], string> = {
  waiting: "Waiting for a reply", sending: "Check delivery", replied: "Replied · Follow-ups stopped",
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
  review: "Needs opt-in", ready: "Ready", excluded: "Excluded", sending: "Check delivery",
  sent: "Sent", unconfirmed: "Unconfirmed", failed: "Failed",
};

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

export function topSite(person: Person, category = "") {
  const matches = person.sites.filter(site => matchesCategory(site, category));
  // Represent an owner with its own storefronts, even if only the company has a visit estimate.
  const sites = matches.flatMap(site => {
    if (site.storeType !== "Brand owner") return [site];
    const stores = person.sites.filter(s => s.owner?.url === site.url && s.category === "Ecom" && s.storeType !== "Brand owner");
    if (!stores.length) return [site];
    return category === "Ecom · Brand owner" ? stores : [];
  });
  return sites.reduce<Site | undefined>((best, site) =>
    !best || (site.visits ?? -1) > (best.visits ?? -1) ? site : best, undefined);
}

export function preview(draft: string, entry: Entry, category = "") {
  const person = entry.people[0];
  const site = topSite(person, category);
  const fields: Record<string, string> = {
    firstName: person.name.split(/\s+/)[0],
    name: person.name,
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

export function personalizedSteps(steps: FollowUp[], entry: Entry, category = "") {
  return steps.map(step => ({ days: step.days, text: preview(step.text, entry, category).text }));
}

export function readyFor(entry: Recipient, draft: string, category = "", steps: FollowUp[] = []) {
  return canReview(entry) && entry.stage === "ready" && !!entry.permission?.source && !!draft.trim()
    && (!category || !!topSite(entry.people[0], category)) && !preview(draft, entry, category).missing.length
    && steps.every(step => !!step.text.trim() && !preview(step.text, entry, category).missing.length);
}

// Pasting spreadsheet cells imports data only. No column can opt someone in.
export function pastedEntries(input: string): Entry[] {
  return input.trim().split(/\r?\n/).filter(line => line.trim()).map((line, index) => {
    const [name, number, email, site, visits, month, company, category, store] = line.split("\t").map(s => s.trim());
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
