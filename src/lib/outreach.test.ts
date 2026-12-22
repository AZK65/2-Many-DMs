import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runFollowUps } from "./outreach-follow-ups";
import { change, outreachStore, waitForReceipt } from "./outreach-store";
import { categoryCounts, deliveryView, domain, eventCounts, eventsFor, matchesStatus, merchantSearch, pastedEntries, preview, readAudience,
  readyFor, siteCategory, siteLabel, toggleCategory, topSite, writeAudience } from "./outreach";

const entry = pastedEntries("Alex Sample\t+1 (202) 555-0100\talex@example.org\texample.org\t12,345\tMarch 2026\tSample")[0];
const other = { ...entry, phone: "+12025550101" };
const audience = { action: "import", name: "Spring", entries: [entry, other] };
test("reply filters include one-off and completed sends without hiding delivery status", () => {
  const attempt = { id: "first", at: new Date().toISOString(), accountId: "sender", text: "Hello", conversationId: "thread" };
  const item = { ...entry, attempt, stage: "sent" as const };
  const replies = { first: { at: new Date().toISOString(), preview: "Hi" } };
  assert.ok(matchesStatus(item, ["replied"], replies));
  assert.ok(!matchesStatus(item, ["seen"], replies));
  assert.ok(!matchesStatus(item, ["seen"], replies, { first: "delivered" }));
  assert.ok(matchesStatus(item, ["seen"], {}, { first: "seen" }));
  assert.ok(matchesStatus(item, ["seen"], replies, { first: "seen" }));
  assert.ok(!matchesStatus({ ...item, stage: "unconfirmed" }, ["seen"], replies, { first: "seen" }));
  assert.ok(matchesStatus(item, ["sent"], replies));
  assert.ok(!matchesStatus(item, ["replied"]));
  assert.ok(!matchesStatus({ ...item, attempt: { ...attempt, id: "second" } }, ["replied"], replies));
  assert.ok(!matchesStatus({ ...item, stage: "failed" }, ["replied"], replies));
  for (const status of ["waiting", "complete", "stopped", "replied"] as const) {
    const row = { ...item, sequence: { status, index: 0, steps: [] } };
    assert.ok(matchesStatus(row, ["replied"], replies));
    assert.ok(!matchesStatus(row, ["waiting"], replies));
    assert.equal(matchesStatus(row, ["replied"]), status === "replied");
  }
});

test("waits for a final message receipt and stops on failed or uncertain delivery", async () => {
  const receipts = [
    { deliveryStatus: "pending", externalKey: null },
    { deliveryStatus: "sent", externalKey: "whatsapp:pending:abc" },
    { deliveryStatus: "sent", externalKey: "whatsapp:final" },
  ];
  assert.equal(await waitForReceipt(async () => receipts.shift() ?? null, 1000, 1), "sent");
  assert.equal(receipts.length, 0);
  assert.equal(await waitForReceipt(async () => ({ deliveryStatus: "pending", externalKey: null }), 0), "unconfirmed");
  assert.equal(await waitForReceipt(async () => ({ deliveryStatus: "failed", externalKey: null })), "failed");
  assert.equal(await waitForReceipt(async () => null), "unconfirmed");
});

function setup(t: test.TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "outreach-"));
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  return { root, store: outreachStore("owner", root) };
}

test("imports one audience per workspace without accepting consent or attempts from input", t => {
  const { store, root } = setup(t);
  const state = store.apply(change.parse({ ...audience, entries: [
    { ...entry, stage: "ready", permission: { source: "not accepted" }, attempt: {} },
    { ...other, hold: "Check details" },
    { ...entry, phone: "+12025550102", people: [...entry.people, ...other.people] },
  ] }));
  assert.deepEqual(state.recipients.map(r => r.stage), ["review", "excluded", "excluded"]);
  assert.ok(state.recipients.every(r => !r.attempt && !r.permission));
  assert.equal(outreachStore("someone-else", root).read(), null);
  assert.equal(fs.statSync(path.join(root, ".local/outreach/owner/campaign.json")).mode & 0o777, 0o600);
  assert.throws(() => store.apply(change.parse(audience)), /already/);
  for (const r of state.recipients.slice(1)) assert.throws(() => store.apply({
    action: "status", phone: r.phone, stage: "ready", revision: 1, source: "form",
  }), /hold/);
  assert.deepEqual(state, store.read());
});

test("website context stays with the person and does not change message previews or opt-ins", t => {
  const { store } = setup(t);
  const person = entry.people[0];
  const sites = [...person.sites, { url: "https://shop.example.org", month: "", visits: null }];
  const summary = "The studio runs the shop.";
  const info = (url: string) => ({ summary, opener: "How is the shop doing?", sources: [{ label: "Team", url }] });
  const data = (url: string) => ({ ...audience, entries: [
    { ...entry, people: [{ ...person, sites, siteContext: info(url) }] }, other,
  ] });
  for (const url of ["javascript:alert(1)", "https://user@example.org", "file:///etc"]) {
    assert.equal(change.safeParse(data(url)).success, false);
  }
  const source = "https://example.org/team";
  store.apply(change.parse(data(source)));
  const state = store.read()!;
  const [first, second] = state.recipients;
  assert.deepEqual(first.people[0].siteContext, info(source));
  assert.equal(second.people[0].siteContext, undefined);
  assert.equal(first.stage, "review");
  assert.equal(state.draft, "");
  assert.equal(preview("Hello {{firstName}}", first).text, "Hello Alex");
});

test("rejects duplicates, invalid URLs and unusable imports", t => {
  const { store } = setup(t);
  assert.throws(() => store.apply(change.parse({ ...audience, entries: [entry, entry] })), /duplicate/);
  assert.throws(() => pastedEntries("No number"));
  assert.throws(() => pastedEntries("A\t+12025550100\t\texample.org\t2345"));
  for (const url of ["javascript:alert(1)", "https://nobody@example.org", "file:///etc"]) {
    const person = { ...entry.people[0], sites: [{ url, month: "", visits: null }] };
    assert.equal(change.safeParse({ ...audience, entries: [{ ...entry, people: [person] }] }).success, false);
  }
  assert.equal(store.read(), null);
});

test("category edits group matching websites, keep profile paths distinct and preserve holds", t => {
  const { store } = setup(t);
  const third = pastedEntries("Sample\t+12025550112\t\texample.org/shop\t\t\t\tRetail")[0];
  const state = store.apply(change.parse({ ...audience, entries: [entry, { ...other, hold: "Check details" }, third] }));
  assert.equal(siteCategory(state.recipients[0].people[0].sites[0]), "Needs review");
  const cmd = { action: "categories", revision: 1, sites: [{ url: "https://www.example.org/", category: "Media" }] };
  assert.equal(change.safeParse({ ...cmd, sites: [{ url: "https://example.org", category: " " }] }).success, false);
  assert.throws(() => store.apply(change.parse({ ...cmd, sites: [...cmd.sites, { url: "https://unknown.example", category: "Other" }] })), /missing/);
  assert.deepEqual(store.read(), state);
  const saved = store.apply(change.parse(cmd));
  assert.deepEqual(categoryCounts(saved.recipients), [["Media", 2], ["Retail", 1]]);
  assert.equal(saved.recipients[1].stage, "excluded");
  assert.equal(saved.recipients[1].people[0].sites[0].visits, 12345);
  assert.throws(() => store.apply(change.parse(cmd)), /Refresh/);
});

test("Ecom groups storefronts and owners but platform filters require a matching store", t => {
  const { store } = setup(t);
  const entries = pastedEntries([
    "Sam\t+12025550101\t\tshop.example.org\t150\tMay\t\tecom\tshopify",
    "Jo\t+12025550102\t\tgroup.example.org\t\t\t\tEcom\tBrand owner",
    "Pat\t+12025550103\t\tagency.example.org\t\t\tShopify Agency\tServices",
    "Lee\t+12025550104\t\tother.example.org\t\t\t\tEcom",
  ].join("\n"));
  entries[0].people[0].sites.push({ url: "https://extra.example.org", visits: 800, month: "May", category: "Ecom", storeType: "WooCommerce" });
  const state = store.apply(change.parse({ ...audience, entries }));
  assert.deepEqual(categoryCounts(state.recipients), [
    ["Ecom", 3], ["Ecom · Shopify", 1], ["Ecom · WooCommerce", 1], ["Ecom · Brand owner", 1], ["Services", 1],
  ]);
  const category = merchantSearch(" SHOPIFY ");
  assert.equal(merchantSearch("ecom"), "Ecom");
  assert.equal(merchantSearch("shopify agency"), "");
  assert.equal(preview("{{website}}", entries[0], category).text, "shop.example.org");
  assert.equal(topSite(entries[0].people[0], "Ecom")?.visits, 800);
  for (const r of entries.slice(1)) assert.equal(topSite(r.people[0], category), undefined);
  assert.throws(() => pastedEntries("Jo\t+12025550109\t\tshop.example.org\t\t\t\tAgency\tShopify"), /Ecom/);
});

test("owner profiles show the top linked store without borrowing parent traffic", t => {
  const { store } = setup(t);
  const parent = { ...entry.people[0].sites[0], category: "Ecom", storeType: "Brand owner" };
  const owner = { url: parent.url, source: "https://example.org/brands" };
  const shop = { url: "https://shop.example.org", category: "Ecom", storeType: "Shopify", owner, visits: null, month: "" };
  const second = { ...shop, url: "https://second.example.org", visits: 800, month: "May" };
  const data = (sites: object[]) => ({ ...audience, entries: [{ ...entry, people: [{ ...entry.people[0], sites }] }] });
  assert.equal(change.safeParse(data([parent, { ...shop, owner: { ...owner, source: "javascript:alert(1)" } }])).success, false);
  const state = store.apply(change.parse(data([parent, shop, second])));
  const recipient = state.recipients[0];
  const person = recipient.people[0];
  assert.deepEqual(categoryCounts(state.recipients), [["Ecom", 1], ["Ecom · Shopify", 1], ["Ecom · Brand owner", 1]]);
  for (const category of ["", "Ecom", "Ecom · Brand owner", "Ecom · Shopify"]) {
    assert.deepEqual(topSite(person, category), second);
    assert.equal(preview("{{website}}", recipient, category).text, "second.example.org");
    assert.deepEqual(topSite({ ...person, sites: person.sites.slice(0, 2) }, category), shop);
  }
  assert.equal(topSite(person, "Ecom · WooCommerce"), undefined);
  assert.equal(topSite({ ...person, sites: [person.sites[1]] }, "Ecom · Brand owner"), undefined);
});

test("merchant edits preserve the platform until explicitly cleared or recategorized", t => {
  const { store } = setup(t);
  store.apply(change.parse(audience));
  const url = entry.people[0].sites[0].url;
  const edit = (revision: number, fields: object) => store.apply(change.parse({
    action: "categories", revision, sites: [{ url, category: "Ecom", ...fields }],
  })).recipients[0].people[0].sites[0];
  assert.equal(siteLabel(edit(1, { storeType: "Shopify" })), "Ecom · Shopify");
  assert.equal(edit(2, {}).storeType, "Shopify");
  assert.equal(edit(3, { storeType: null }).storeType, undefined);
  assert.throws(() => edit(4, { category: "Services", storeType: "Shopify" }));
  assert.throws(() => edit(4, { category: "Ecom · Shopify" }));
  edit(4, { storeType: "WooCommerce" });
  assert.equal(edit(5, { category: "Services" }).storeType, undefined);
});

test("counts numbers once and uses the matching site for traffic, personalization and send validation", t => {
  const { store } = setup(t);
  const person = { ...entry.people[0], sites: [
    { ...entry.people[0].sites[0], category: "Retail" },
    { url: "https://books.example.org", visits: 155, month: "May", category: "Books" },
    { url: "https://more.example.org", visits: null, month: "", category: "Books" },
  ] };
  const draft = "Hi from {{website}}";
  store.apply(change.parse({ ...audience, entries: [{ ...entry, people: [person] }] }));
  store.apply({ action: "draft", revision: 1, draft });
  const state = store.apply({ action: "status", revision: 2, phone: entry.phone, stage: "ready", source: "Test form" });
  assert.deepEqual(categoryCounts(state.recipients), [["Books", 1], ["Retail", 1]]);
  assert.equal(topSite(person, "Books")?.visits, 155);
  assert.equal(readyFor(state.recipients[0], "Hi", "Missing"), false);
  const cmd = { action: "send", revision: 3, accountId: "test", phone: entry.phone, category: "Books", confirmed: true } as const;
  assert.throws(() => store.apply({ ...cmd, message: "Hi from example.org" }), /personalized/);
  const message = preview(draft, state.recipients[0], cmd.category).text;
  assert.equal(message, "Hi from books.example.org");
  assert.equal(store.apply({ ...cmd, message }).recipients[0].stage, "sending");
});

test("personalization respects unknown data and uses the domain matching the highest visit estimate", () => {
  const person = entry.people[0];
  const site = topSite({ ...person, sites: [{ url: "https://a.example.org", visits: null, month: "" }, ...person.sites] })!;
  assert.equal(site.visits, 12345);
  assert.equal(domain(site.url), "example.org");
  assert.equal(preview("Hello {{firstName}} at {{website}}", entry).text, "Hello Alex at example.org");
  assert.deepEqual(preview("Hello {{unknown}}", entry).missing, ["{{unknown}}"]);
  assert.ok(preview("{{company}}", pastedEntries("Alex\t+12025550100")[0]).missing.length);
});

test("requires recorded permission, checks the exact review and prevents duplicate or uncertain sends", t => {
  const { store } = setup(t);
  store.apply(change.parse(audience));
  const draft = "Hello {{firstName}}";
  const state = store.apply({ action: "draft", revision: 1, draft });
  const send = { action: "send", phone: entry.phone, accountId: "connected", revision: 2, message: "Hello Alex", confirmed: true } as const;
  assert.equal(readyFor(state.recipients[0], draft), false);
  assert.equal(change.safeParse({ ...send, confirmed: false }).success, false);
  assert.throws(() => store.apply(send), /opt-in/);
  const consent = { action: "status", phone: entry.phone, stage: "ready", source: "Form, March", revision: 2 } as const;
  assert.throws(() => store.apply({ ...consent, source: "" }), /opted in/);
  const ready = store.apply(consent);
  assert.equal(readyFor(ready.recipients[0], draft), true);
  assert.equal(readyFor(ready.recipients[0], "{{unknown}}"), false);
  assert.throws(() => store.apply({ ...consent, phone: other.phone, revision: 3 }), /Another number/);
  assert.throws(() => store.apply(send), /Refresh/);
  assert.throws(() => store.apply({ ...send, revision: 3, message: "Other" }), /personalized/);
  const attempt = store.apply({ ...send, revision: 3 }).recipients[0].attempt!;
  assert.throws(() => store.apply({ ...send, revision: 4 }), /attempted/);
  assert.throws(() => store.finish(entry.phone, "invalid", "sent"), /delivery/);
  store.finish(entry.phone, attempt.id, "unconfirmed", "chat");
  assert.equal(store.read()?.recipients[0].stage, "unconfirmed");
  assert.throws(() => store.apply({ ...consent, revision: 5 }), /attempted/);
  assert.throws(() => store.apply({ ...consent, phone: other.phone, revision: 5 }), /Another number/);
});

test("exclusions revoke readiness even for a previously reviewed draft", t => {
  const { store } = setup(t);
  store.apply(change.parse(audience));
  store.apply({ action: "status", revision: 1, stage: "ready", phone: entry.phone, source: "form" });
  const result = store.apply({ action: "status", revision: 2, stage: "excluded", phone: entry.phone, source: "" });
  assert.equal(readyFor(result.recipients[0], "Hi"), false);
  assert.equal(result.recipients[0].permission, undefined);
});

test("permission lists skip unrecognized, excluded, ambiguous and duplicate recipients", t => {
  const { store } = setup(t);
  const third = pastedEntries("Sam\t+12025550102")[0];
  const held = { ...third, phone: "+12025550103", hold: "Review" };
  store.apply(change.parse({ ...audience, entries: [entry, other, third, held] }));
  const result = store.apply({ action: "optIns", revision: 1, source: "form",
    phones: [entry.phone, other.phone, third.phone, third.phone, held.phone, "+12025550104"] });
  assert.deepEqual(result.recipients.map(r => r.stage), ["review", "review", "ready", "excluded"]);
  assert.equal(result.recipients[2].permission?.source, "form");
  assert.throws(() => store.apply({ action: "optIns", revision: 2, phones: [held.phone], source: "form" }), /eligible/);
});

const steps = [{ days: 2, text: "Hello {{firstName}}" }, { days: 3, text: "Last check" }];
function prepare(t: test.TestContext) {
  const { store } = setup(t);
  store.apply(change.parse(audience));
  store.apply(change.parse({ action: "draft", revision: 1, draft: "Hi", followUps: steps }));
  store.apply({ action: "status", revision: 2, phone: entry.phone, stage: "ready", source: "Sample form" });
  const cmd = { action: "send", revision: 3, phone: entry.phone, accountId: "sender", confirmed: true, message: "Hi",
    followUps: [{ days: 2, text: "Hello Alex" }, steps[1]] } as const;
  const launch = (result: "sent" | "failed" | "unconfirmed" = "sent") => {
    const item = store.apply(change.parse(cmd)).recipients[0];
    return store.finish(entry.phone, item.attempt!.id, result, "chat", "12025550100@c.us").recipients[0];
  };
  return { store, cmd, launch };
}

test("requires explicit review of personalized messages and waits, and a confirmed first send", t => {
  const { store, cmd, launch } = prepare(t);
  for (const followUps of [undefined, [], steps, [{ days: 1, text: "Hello Alex" }, steps[1]]]) {
    assert.throws(() => store.apply(change.parse({ ...cmd, followUps })), /Review the follow-up/);
  }
  for (const followUps of [[...steps, steps[0]], [{ days: 0, text: "Hi" }], [{ days: 1, text: " " }]]) {
    assert.equal(change.safeParse({ ...cmd, followUps }).success, false);
  }
  assert.equal(readyFor(store.read()!.recipients[0], "Hi", "", [{ days: 1, text: "{{unknown}}" }]), false);
  assert.equal(launch("unconfirmed").sequence?.dueAt, undefined);
  assert.equal(prepare(t).launch("failed").sequence?.status, "stopped");
});

test("confirmed steps run once at the reviewed delay, independent of later draft edits", async t => {
  const { store, launch } = prepare(t);
  const first = launch();
  const due = Date.parse(first.sequence!.dueAt!);
  assert.ok(due >= Date.parse(first.attempt!.at) + 2 * 86400000);
  store.apply({ action: "draft", revision: 5, draft: "New", followUps: [] });
  const delivered: string[] = [];
  const tick = (time: number) => runFollowUps(store, async () => "clear", async (_item, id, text) => {
    assert.ok(id.startsWith("client_"));
    delivered.push(text);
    return "sent";
  }, () => time);
  await tick(due - 1);
  assert.equal(delivered.length, 0);
  await Promise.all([tick(due), tick(due)]);
  assert.deepEqual(delivered, ["Hello Alex"]);
  const next = store.read()!.recipients[0].sequence!;
  assert.equal(next.index, 1);
  assert.equal(Date.parse(next.dueAt!), due + 3 * 86400000);
  await tick(due + 3 * 86400000);
  assert.deepEqual(delivered, ["Hello Alex", "Last check"]);
  assert.equal(store.read()!.recipients[0].sequence!.status, "complete");
});

test("replies during the wait and immediately before dispatch, manual sends and cancellations stop follow-ups", async t => {
  let dispatches = 0;
  const dispatch = async () => { dispatches++; return "sent" as const; };
  for (const reason of ["replied", "stopped", "late", "all", "individual"] as const) {
    const { store, launch } = prepare(t);
    const item = launch();
    const due = Date.parse(item.sequence!.dueAt!);
    if (reason === "all" || reason === "individual") {
      store.apply({ action: "stopFollowUps", revision: 5, phone: reason === "all" ? "all" : entry.phone });
    }
    let checks = 0;
    await runFollowUps(store, async () => reason === "late" ? (checks++ ? "replied" : "clear")
      : reason === "stopped" || reason === "replied" ? reason : "clear", dispatch, () => reason === "replied" ? due - 1 : due);
    assert.equal(store.read()!.recipients[0].sequence!.status, reason === "late" || reason === "replied" ? "replied" : "stopped");
  }
  assert.equal(dispatches, 0);
});

test("offline sends wait and ambiguous sends are never replayed", async t => {
  const { store, launch } = prepare(t);
  const due = Date.parse(launch().sequence!.dueAt!);
  let calls = 0;
  const fail = async () => { calls++; throw new Error("Receipt lost"); };
  await runFollowUps(store, async () => "offline", fail, () => due);
  assert.equal(store.read()!.recipients[0].sequence!.status, "waiting");
  await runFollowUps(store, async () => "clear", fail, () => due);
  await runFollowUps(store, async () => "clear", fail, () => due + 86400000);
  assert.equal(calls, 1);
  assert.equal(store.read()!.recipients[0].sequence!.status, "unconfirmed");
});

test("audience choices combine categories, statuses and traffic and preserve existing owner links", () => {
  const params = new URLSearchParams("category=Ecom&store=Brand+owner");
  const owners = readAudience(params);
  assert.deepEqual(owners.categories, ["Ecom · Brand owner"]);
  const both = toggleCategory(owners.categories, "Ecom · Shopify");
  assert.deepEqual(both, ["Ecom · Brand owner", "Ecom · Shopify"]);
  assert.deepEqual(toggleCategory(both, "Ecom"), ["Ecom"]);
  assert.deepEqual(toggleCategory(["Services", "Ecom"], "Ecom · Shopify"), ["Services", "Ecom · Shopify"]);
  writeAudience(params, [...both, "Health & beauty"], ["ready", "review"], true);
  assert.deepEqual(readAudience(params), {
    categories: [...both, "Health & beauty"], statuses: ["ready", "review"], events: [], traffic: true,
  });
  writeAudience(params, [], [], false);
  assert.equal(params.toString(), "");
  assert.ok(matchesStatus({ ...entry, stage: "review" }, ["ready", "review"]));
  assert.ok(matchesStatus({ ...entry, stage: "sent", sequence: { status: "waiting", steps: [], index: 0 } }, ["ready", "waiting"]));
  assert.ok(!matchesStatus({ ...entry, stage: "excluded" }, ["review", "ready"]));
});

test("event names survive import and opt-in, count unique numbers and never imply consent", t => {
  const { store } = setup(t);
  const names = ["Meetup", "Summer 1% & Friends"];
  const [one] = pastedEntries(["Jo", "+12025550109", "", "", "", "", "", "", "", "Meetup; Summer 1% & Friends; Meetup"].join("\t"));
  const shared = { ...other, people: [one.people[0], { ...entry.people[0], events: ["Meetup"] }] };
  const state = store.apply(change.parse({ ...audience, entries: [one, shared, entry] }));
  assert.deepEqual(state.recipients.map(r => r.stage), ["review", "excluded", "review"]);
  assert.deepEqual(eventsFor(state.recipients[1]), names);
  assert.deepEqual(eventsFor(state.recipients[2]), []);
  assert.deepEqual(eventCounts(state.recipients), [[names[0], 2], [names[1], 2]]);
  const saved = store.apply({ action: "optIns", revision: 1, phones: [one.phone, shared.phone], source: "Signup confirmed by organizer" });
  assert.deepEqual(saved.recipients.map(r => r.stage), ["ready", "excluded", "review"]);
  assert.deepEqual(eventsFor(saved.recipients[0]), names);
  const params = new URLSearchParams();
  writeAudience(params, ["Ecom"], ["ready"], false, names);
  assert.deepEqual(readAudience(params), { categories: ["Ecom"], statuses: ["ready"], traffic: false, events: names });
  writeAudience(params, [], [], false);
  assert.equal(params.toString(), "");
});

test("event personalization uses each person's registrations and honors the event filter", t => {
  const { store } = setup(t);
  const names = ["Spring Meetup", "Summer 1% & Friends"];
  const [guest] = pastedEntries(["Alex", entry.phone, "", "", "", "", "", "", "", names.join("; ")].join("\t"));
  const draft = "Hi {{firstName}}, thanks for coming to {{event}}!";
  const steps = [{ days: 2, text: "How was {{event}}?" }];
  store.apply(change.parse({ ...audience, entries: [guest] }));
  store.apply({ action: "draft", revision: 1, draft, followUps: steps });
  const state = store.apply({ action: "optIns", revision: 2, phones: [guest.phone], source: "Registration form" });
  const [r] = state.recipients;
  assert.equal(preview(draft, r).text, "Hi Alex, thanks for coming to Spring Meetup and Summer 1% & Friends!");
  const events = ["Other", names[1]];
  const message = "Hi Alex, thanks for coming to Summer 1% & Friends!";
  assert.equal(preview(draft, r, [], events).text, message);
  assert.equal(readyFor(r, draft, [], steps, events), true);
  assert.equal(readyFor(r, draft, [], steps, ["Other"]), false);
  const noEvent = { ...r, people: entry.people };
  assert.deepEqual(preview(draft, noEvent).missing, ["{{event}}"]);
  assert.equal(readyFor(noEvent, draft), false);
  assert.equal(readyFor(noEvent, "Hi", [], steps), false);
  assert.equal(readyFor(noEvent, "Hi"), true);
  const followUps = [{ days: 2, text: "How was Summer 1% & Friends?" }];
  const cmd = { action: "send", phone: r.phone, revision: state.revision, accountId: "connected", confirmed: true, message, events, followUps };
  assert.throws(() => store.apply(change.parse({ ...cmd, events: [names[0]] })), /personalized/);
  assert.throws(() => store.apply(change.parse({ ...cmd, followUps: steps })), /follow-up/);
  const sent = store.apply(change.parse(cmd)).recipients[0];
  assert.equal(sent.attempt?.text, message);
  assert.deepEqual(sent.sequence?.steps, followUps);
});

test("one contact matching two choices is reviewed once and only changes status when claimed", t => {
  const { store } = setup(t);
  const entries = pastedEntries([
    "Sam\t+12025550101\t\tshop.example.org\t150\tMay\t\tecom\tshopify",
    "Lee\t+12025550102\t\tother.example.org\t\t\t\tEcom",
    "Jo\t+12025550103\t\tno-site.example.org\t\t\t\tServices",
  ].join("\n"));
  entries[0].people[0].sites.push(
    { url: "https://books.example.org", visits: 800, month: "May", category: "Books" },
    { url: "https://outside.example.org", visits: 9100, month: "May", category: "Other" },
  );
  const selected = ["Ecom · Shopify", "Books"];
  store.apply(change.parse({ ...audience, entries }));
  store.apply({ action: "optIns", revision: 1, phones: entries.map(r => r.phone), source: "Demo" });
  const draft = "Hi {{website}}";
  const campaign = store.apply({ action: "draft", revision: 2, draft });
  const queue = campaign.recipients.filter(r => matchesStatus(r, ["ready", "review"]) && readyFor(r, draft, selected));
  assert.equal(queue.length, 1);
  const message = preview(draft, queue[0], selected).text;
  assert.equal(message, "Hi books.example.org");
  const cmd = { action: "send", phone: queue[0].phone, accountId: "demo", revision: 3, category: selected, message, confirmed: true };
  assert.throws(() => store.apply(change.parse({ ...cmd, phone: entries[1].phone })), /personalized/);
  assert.throws(() => store.apply(change.parse({ ...cmd, message: "Hi outside.example.org" })), /personalized/);
  assert.deepEqual(store.read(), campaign);
  const claimed = store.apply(change.parse(cmd));
  assert.deepEqual(claimed.recipients.map(r => r.stage), ["sending", "ready", "ready"]);
  assert.equal(deliveryView(claimed.recipients[0], Date.now()).stage, "sending");
  const interrupted = deliveryView(claimed.recipients[0], Date.now() + 181_000);
  assert.equal(interrupted.stage, "unconfirmed");
  assert.equal(readyFor(interrupted, draft, selected), false);
  assert.equal(store.read()!.recipients[0].stage, "sending");
  assert.throws(() => store.apply(change.parse(cmd)), /Refresh/);
  const complete = store.finish(cmd.phone, claimed.recipients[0].attempt!.id, "sent", "demo");
  assert.deepEqual(complete.recipients.map(r => r.stage), ["sent", "ready", "ready"]);
  assert.equal(complete.recipients.some(r => readyFor(r, draft, selected)), false);
  assert.ok(readyFor(complete.recipients[1], draft, []));
});
