export type Site = { url: string; visits: number | null; month: string };
export type Person = {
  key: string;
  name: string;
  company: string;
  emails: string[];
  sites: Site[];
};
export type Entry = { phone: string; people: Person[]; note: string; hold: string };
export type Stage = "review" | "ready" | "excluded" | "sending" | "sent" | "unconfirmed" | "failed";
export type Recipient = Entry & {
  stage: Stage;
  permission?: { source: string; recordedAt: string };
  attempt?: { id: string; at: string; text: string; accountId: string; conversationId?: string };
};
export type Outreach = { name: string; revision: number; draft: string; recipients: Recipient[] };
export type Sender = { id: string; label: string | null };
export type Snapshot = { campaign: Outreach | null; senders: Sender[] };

export const stageNames: Record<Stage, string> = {
  review: "Needs opt-in", ready: "Ready", excluded: "Excluded", sending: "Check delivery",
  sent: "Sent", unconfirmed: "Unconfirmed", failed: "Failed",
};

export function domain(url: string) {
  return new URL(url).hostname.replace(/^www\./, "");
}

export function topSite(person: Person) {
  return person.sites.reduce<Site | undefined>((best, site) =>
    !best || (site.visits ?? -1) > (best.visits ?? -1) ? site : best, undefined);
}

export function preview(draft: string, entry: Entry) {
  const person = entry.people[0];
  const site = topSite(person);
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

export function readyFor(entry: Recipient, draft: string) {
  return canReview(entry) && entry.stage === "ready" && !!entry.permission?.source && !!draft.trim()
    && !preview(draft, entry).missing.length;
}

// Pasting spreadsheet cells imports data only. No column can opt someone in.
export function pastedEntries(input: string): Entry[] {
  return input.trim().split(/\r?\n/).filter(line => line.trim()).map((line, index) => {
    const [name, number, email, site, visits, month, company] = line.split("\t").map(s => s.trim());
    const phone = (number || "").replace(/[\s'().-]/g, "");
    const count = visits ? Number(visits.replace(/,/g, "")) : null;
    if (!name || !/^\+[1-9]\d{6,14}$/.test(phone) ||
        (count !== null && (!Number.isSafeInteger(count) || count < 0 || !site || !month))) {
      throw new Error(`Check row ${index + 1}. Include a name and international phone number. Visits need a site and month.`);
    }
    return { phone, people: [{ key: phone, name, company: company || "", emails: email ? [email] : [],
      sites: site ? [{ url: /^https?:\/\//i.test(site) ? site : "https://" + site, visits: count, month: month || "" }] : [],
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
