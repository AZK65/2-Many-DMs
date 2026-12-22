import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { acquireWorkerLock } from "../../sync/worker-lock";
import { canReview, matchOptIns, personalizedSteps, preview, readyFor, storeTypes, websiteKey, type Outreach, type Recipient, type Sequence } from "./outreach";

const phone = z.string().regex(/^\+[1-9]\d{6,14}$/);
const text = z.string().trim().max(500);
const eventName = z.string().trim().min(1).max(160).regex(/^[^\r\n\t]+$/);
const category = z.string().trim().min(1).max(60).regex(/^[^\r\n\t]+$/);
const websiteCategory = category.refine(label => !/^ecom\s*·/i.test(label))
  .transform(label => label.toLowerCase() === "ecom" ? "Ecom" : label);
const storeType = z.enum(storeTypes);
const url = z.string().max(2048).url().refine(value => {
  try {
    const url = new URL(value);
    return ["https:", "http:"].includes(url.protocol) && !!url.hostname && !url.username && !url.password;
  } catch { return false; }
});
const site = z.object({
  url, category: websiteCategory.optional(), storeType: storeType.optional(),
  visits: z.number().int().nonnegative().nullable(), month: text,
  owner: z.object({ url, source: url }).optional(), reviewNote: text.optional(),
}).refine(s => (s.visits === null || !!s.month) && (!s.storeType || s.category === "Ecom"));
const classification = z.object({
  url, category: websiteCategory, storeType: storeType.nullish(),
}).refine(s => !s.storeType || s.category === "Ecom");
const entry = z.object({
  phone, hold: text, note: text,
  people: z.array(z.object({
    key: text.min(1), name: text.min(1), company: text, emails: z.array(text).max(20), sites: z.array(site).max(20),
    events: z.array(eventName).max(100).transform(events => [...new Set(events)]).optional(),
    siteContext: z.object({
      summary: text.min(1), opener: text.min(1).optional(),
      sources: z.array(z.object({ label: text.min(1).max(80), url })).max(6).optional(),
    }).optional(),
  })).min(1).max(20),
});
const revision = z.number().int().nonnegative();
const followUps = z.array(z.object({
  days: z.number().int().min(1).max(14), text: z.string().max(4096).refine(value => !!value.trim()),
})).max(2);
export const change = z.discriminatedUnion("action", [
  z.object({ action: z.literal("import"), name: z.string().trim().min(1).max(70), entries: z.array(entry).min(1).max(5000) }),
  z.object({ action: z.literal("optIns"), revision, phones: z.array(phone).min(1).max(5000), source: text.min(1) }),
  z.object({ action: z.literal("draft"), revision, draft: z.string().max(4096), followUps: followUps.optional() }),
  z.object({ action: z.literal("stopFollowUps"), revision, phone: z.union([phone, z.literal("all")]) }),
  z.object({ action: z.literal("categories"), revision, sites: z.array(classification).min(1).max(5000) }),
  z.object({ action: z.literal("status"), revision, phone, stage: z.enum(["ready", "review", "excluded"]), source: text }),
  z.object({ action: z.literal("send"), revision, phone, accountId: text.min(1), category: z.union([category, z.array(category).max(5000)]).optional(),
    events: z.array(eventName).max(5000).optional(),
    message: z.string().min(1).max(4096), followUps: followUps.optional(), confirmed: z.literal(true) }),
]);
export type Change = z.infer<typeof change>;
export class OutreachError extends Error {}

function scheduleNext(sequence: Sequence, now: number) {
  const next = sequence.steps[sequence.index];
  sequence.status = next ? "waiting" : "complete";
  if (next) sequence.dueAt = new Date(now + next.days * 86_400_000).toISOString();
  else delete sequence.dueAt;
}

type Receipt = { deliveryStatus: string | null; externalKey: string | null };
// The inbox accepts a send immediately. Wait for its existing worker to persist
// a final platform ID before allowing the next contact. Never resubmit a send.
export async function waitForReceipt(
  read: () => Promise<Receipt | null>, timeoutMs = 46_000, intervalMs = 500,
): Promise<"sent" | "failed" | "unconfirmed"> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const receipt = await read();
    if (!receipt || receipt.deliveryStatus === "unconfirmed") return "unconfirmed";
    if (receipt.deliveryStatus === "failed") return "failed";
    if (receipt.deliveryStatus === "sent" && receipt.externalKey && !receipt.externalKey.includes(":pending:")) return "sent";
    if (Date.now() >= deadline) return "unconfirmed";
    await new Promise(resolve => setTimeout(resolve, intervalMs));
  }
}

function contact(state: Outreach, number: string) {
  const item = state.recipients.find(r => r.phone === number);
  if (!item) throw new OutreachError("Recipient not found.");
  return item;
}

function assertUniquePerson(state: Outreach, target: Recipient) {
  const key = target.people[0].key;
  if (state.recipients.some(r => r !== target && (r.stage === "ready" || r.attempt) && r.people.some(p => p.key === key))) {
    throw new OutreachError("Another number for this contact is already ready or has been attempted.");
  }
}

export function outreachStore(userId: string, root = process.env.DATA_DIR || process.cwd()) {
  if (!/^[a-z0-9_-]+$/i.test(userId)) throw new Error("Invalid user");
  const dir = path.join(root, ".local", "outreach", userId);
  const file = path.join(dir, "campaign.json");
  function read(): Outreach | null {
    try { return JSON.parse(fs.readFileSync(file, "utf8")); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }
  function write(operation: (current: Outreach | null) => Outreach) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const lock = acquireWorkerLock(dir);
    const tmp = path.join(dir, randomUUID() + ".tmp");
    try {
      const state = operation(read());
      state.revision++;
      fs.writeFileSync(tmp, JSON.stringify(state), { mode: 0o600, flag: "wx" });
      fs.renameSync(tmp, file);
      return state;
    } finally {
      try { fs.rmSync(tmp, { force: true }); } finally { lock.release(); }
    }
  }
  function apply(cmd: Change) {
    return write(state => {
      if (cmd.action === "import") {
        if (state) throw new OutreachError("This workspace already has an audience. No records were replaced.");
        if (new Set(cmd.entries.map(e => e.phone)).size !== cmd.entries.length) {
          throw new OutreachError("Combine duplicate phone numbers before importing.");
        }
        return { name: cmd.name, draft: "", revision: 0, recipients: cmd.entries.map(e => ({
          ...e, stage: e.hold || e.people.length > 1 ? "excluded" as const : "review" as const,
        })) };
      }
      if (!state || state.revision !== cmd.revision) throw new OutreachError("The audience changed. Refresh before continuing.");
      if (cmd.action === "draft") {
        state.draft = cmd.draft;
        if (cmd.followUps) state.followUps = cmd.followUps;
      } else if (cmd.action === "stopFollowUps") {
        const targets = cmd.phone === "all" ? state.recipients : [contact(state, cmd.phone)];
        for (const r of targets) {
          if (r.sequence?.status !== "waiting") continue;
          r.sequence.status = "stopped";
          delete r.sequence.dueAt;
        }
      } else if (cmd.action === "categories") {
        const updates = new Map<string, z.infer<typeof classification>>();
        for (const site of cmd.sites) {
          const key = websiteKey(site.url);
          const previous = updates.get(key);
          if (previous && (previous.category !== site.category || previous.storeType !== site.storeType)) {
            throw new OutreachError("Conflicting website categories.");
          }
          updates.set(key, site);
        }
        const remaining = new Set(updates.keys());
        for (const recipient of state.recipients) {
          for (const person of recipient.people) {
            for (const site of person.sites) {
              const key = websiteKey(site.url);
              const update = updates.get(key);
              if (!update) continue;
              site.category = update.category;
              if (update.storeType) site.storeType = update.storeType;
              else if (update.storeType === null || update.category !== "Ecom") delete site.storeType;
              remaining.delete(key);
            }
          }
        }
        if (remaining.size) throw new OutreachError("Website missing. Refresh before continuing.");
      } else if (cmd.action === "optIns") {
        const matches = matchOptIns(state, cmd.phones);
        if (!matches.length) throw new OutreachError("No eligible phone matches.");
        const recordedAt = new Date().toISOString();
        for (const r of matches) {
          r.stage = "ready";
          r.permission = { source: cmd.source, recordedAt };
        }
      } else {
        const item = contact(state, cmd.phone);
        if (!canReview(item)) throw new OutreachError("This number is on hold or already attempted.");
        if (cmd.action === "status") {
          if (cmd.stage === "ready") {
            if (!cmd.source) throw new OutreachError("Record how this person opted in to WhatsApp marketing.");
            assertUniquePerson(state, item);
            item.permission = { source: cmd.source, recordedAt: new Date().toISOString() };
          } else delete item.permission;
          item.stage = cmd.stage;
        } else {
          if (!readyFor(item, state.draft, cmd.category, state.followUps, cmd.events) ||
              preview(state.draft, item, cmd.category, cmd.events).text !== cmd.message) {
            throw new OutreachError("Check opt-in and the personalized message before sending.");
          }
          const steps = personalizedSteps(state.followUps ?? [], item, cmd.category, cmd.events);
          if (steps.length !== (cmd.followUps?.length ?? 0) || steps.some((step, i) =>
            step.text !== cmd.followUps?.[i].text || step.days !== cmd.followUps[i].days)) {
            throw new OutreachError("Review the follow-up messages and delays before sending.");
          }
          assertUniquePerson(state, item);
          if (steps.length) item.sequence = { steps, index: 0, status: "stopped" };
          // Claim before any network call. A lost response must never cause an automatic retry.
          item.stage = "sending";
          item.attempt = { id: "client_" + randomUUID(), at: new Date().toISOString(), accountId: cmd.accountId, text: cmd.message };
        }
      }
      return state;
    });
  }
  function finish(number: string, id: string, stage: "sent" | "failed" | "unconfirmed", conversationId?: string, externalId?: string) {
    return write(state => {
      if (!state) throw new OutreachError("Audience missing.");
      const item = contact(state, number);
      if (item.attempt?.id !== id || item.stage !== "sending") throw new OutreachError("Check delivery in the inbox.");
      item.stage = stage;
      item.attempt.conversationId = conversationId;
      if (externalId) item.attempt.externalId = externalId;
      if (item.sequence && stage === "sent" && conversationId && externalId) {
        scheduleNext(item.sequence, Date.now());
      }
      return state;
    });
  }
  // Only a worker with the same original attempt and pending step may reserve a send.
  function claimStep(snapshot: Recipient, decision: "send" | "replied" | "stopped", now: number) {
    const id = "client_" + randomUUID();
    const updated = write(state => {
      if (!state) throw new OutreachError("Audience missing.");
      const item = contact(state, snapshot.phone);
      const sequence = item.sequence;
      if (!sequence || sequence.status !== "waiting" || sequence.index !== snapshot.sequence?.index ||
          item.attempt?.id !== snapshot.attempt?.id || !sequence.dueAt) throw new OutreachError("Sequence changed.");
      if (decision === "send" && (!Number.isFinite(Date.parse(sequence.dueAt)) || Date.parse(sequence.dueAt) > now)) {
        throw new OutreachError("Follow-up is not due.");
      }
      if (decision !== "send") sequence.status = decision;
      else if (item.stage !== "sent" || item.hold || !item.permission?.source || item.people.length !== 1 ||
          !item.attempt?.externalId || !item.attempt.conversationId) sequence.status = "stopped";
      else {
        assertUniquePerson(state, item);
        sequence.status = "sending";
        sequence.startedAt = new Date(now).toISOString();
        sequence.steps[sequence.index].id = id;
      }
      delete sequence.dueAt;
      return state;
    });
    return contact(updated, snapshot.phone);
  }
  function finishStep(number: string, id: string, result: "sent" | "failed" | "unconfirmed" | "stopped" | "replied", now: number) {
    return write(state => {
      if (!state) throw new OutreachError("Audience missing.");
      const sequence = contact(state, number).sequence;
      if (sequence?.status !== "sending" || sequence.steps[sequence.index]?.id !== id) throw new OutreachError("Sequence changed.");
      delete sequence.startedAt;
      if (result === "sent") {
        sequence.steps[sequence.index++].sentAt = new Date(now).toISOString();
        scheduleNext(sequence, now);
      } else sequence.status = result;
      return state;
    });
  }
  return { read, apply, finish, claimStep, finishStep };
}
