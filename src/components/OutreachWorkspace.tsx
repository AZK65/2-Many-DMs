"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import dynamic from "next/dynamic";
import { motion } from "motion/react";
import { watchInboxChanges } from "@/lib/live-inbox";
import { listTime } from "@/lib/time";
import {
  canReview, categoryCounts, deliveryView, domain, eventCounts, eventsFor, hasReplied, matchesStatus, merchantSearch, pastedEntries, readAudience,
  sequenceLabels, siteCategory, siteDescription, siteLabel, stageNames, statusFilters, storeTypes, toggleCategory, topSite, writeAudience,
  type OutreachReceipts, type OutreachReplies, type Person, type Recipient, type Site, type Snapshot, type Stage, type StatusFilter, type StoreType,
} from "@/lib/outreach";
import { ArrowLeftIcon, ExternalLinkIcon, FunnelIcon, GlobeIcon, MailIcon, PencilIcon, ReplyIcon, SearchIcon, SortIcon } from "./icons";
import { CopyValue, OutreachSite, WebsiteContext } from "./OutreachSite";
import { WorkspaceHeader } from "./WorkspaceHeader";
import { PlatformLogo } from "./PlatformLogo";
import { MenuDetails } from "./MenuDetails";
import { OutreachComposer } from "./OutreachComposer";

const OutreachThread = dynamic(() => import("./OutreachThread"), {
  loading: () => <p className="p-6 text-sm" role="status">Loading chat…</p>,
});

const field = "min-w-0 rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm outline-none focus:border-accent focus:ring-2 focus:ring-accent/25 dark:border-neutral-700 dark:bg-neutral-900";
const button = "inline-flex items-center justify-center gap-2 rounded-lg border border-slate-200 px-3 py-2 text-sm font-medium transition hover:bg-slate-100 active:scale-[.98] disabled:cursor-not-allowed disabled:opacity-50 dark:border-neutral-700 dark:hover:bg-neutral-800";
const primary = "inline-flex items-center justify-center gap-2 rounded-lg bg-accent px-3 py-2 text-sm font-semibold text-accent-fg transition hover:brightness-95 active:scale-[.98] disabled:cursor-not-allowed disabled:opacity-50";
const muted = "text-slate-500 dark:text-neutral-400";
const line = "border-slate-200 dark:border-neutral-800";
const count = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });
const baseGrid = "grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3 px-4 xl:px-6";
const label = (item: Recipient) => item.people.map(p => p.name).join(" / ");
const visits = (item: Recipient, category: string[]) => item.people.length === 1 ? topSite(item.people[0], category)?.visits ?? -1 : -1;

async function request(body?: unknown) {
  const response = await fetch("/api/outreach", body ? {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  } : { cache: "no-store" });
  const data = await response.json().catch(() => null);
  if (!response.ok || !data) throw new Error(data?.error || "Could not load outreach. Try again.");
  return data;
}

function Badge({ stage, receipt }: { stage: Stage; receipt?: OutreachReceipts[string] }) {
  if (stage === "sent" && receipt) return <span title={receipt === "seen" ? "WhatsApp confirmed the first campaign message was read." : "WhatsApp confirmed delivery. No read receipt yet."}
    className={`inline-flex rounded-md px-2 py-1 text-xs font-medium ${receipt === "seen" ? "bg-sky-50 text-sky-800 dark:bg-sky-400/15 dark:text-sky-300" : "bg-slate-100 text-slate-700 dark:bg-neutral-800 dark:text-neutral-200"}`}>
    {receipt === "seen" ? "Seen" : "Delivered"}
  </span>;
  const color = stage === "ready" || stage === "sent" ? "bg-accent/10 text-emerald-800 dark:text-accent"
    : stage === "review" ? "bg-slate-100 text-slate-600 dark:bg-neutral-800 dark:text-neutral-300"
    : "bg-amber-50 text-amber-900 dark:bg-amber-400/10 dark:text-amber-300";
  return <span className={`inline-flex w-fit items-center whitespace-nowrap rounded-md px-2 py-1 text-xs font-medium ${color}`}>{stageNames[stage]}</span>;
}

type SetCategory = (url: string, category: string, storeType: StoreType | null) => Promise<boolean>;

function CategoryEditor({ site, busy, save }: { site: Site; busy: boolean; save: SetCategory }) {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState("");
  const [store, setStore] = useState<StoreType | "">("");
  const trigger = useRef<HTMLButtonElement>(null);
  const label = siteDescription(site);
  const merchant = value.trim().toLowerCase() === "ecom";
  const changed = value.trim() !== siteCategory(site) || store !== (site.storeType || "");
  function close() {
    setEditing(false);
    requestAnimationFrame(() => trigger.current?.focus());
  }
  if (!editing) return <button type="button" ref={trigger} aria-label={`Edit category for ${domain(site.url)} · ${label}`}
    className="flex max-w-full items-center gap-1.5 rounded text-left text-xs font-medium text-slate-600 hover:underline focus-visible:ring-2 focus-visible:ring-accent active:opacity-70 disabled:opacity-50 dark:text-neutral-300"
    disabled={busy} onClick={() => { setValue(siteCategory(site)); setStore(site.storeType || ""); setEditing(true); }}>
    <span className="min-w-0 break-words">{label}</span><PencilIcon className="h-3 w-3 shrink-0" />
  </button>;
  return <form className="space-y-2 py-1" onSubmit={async e => {
    e.preventDefault();
    if (!busy && changed && value.trim() && await save(site.url, value.trim(), merchant && store ? store : null)) close();
  }} onKeyDown={e => { if (e.key === "Escape") { e.stopPropagation(); if (!busy) close(); } }}>
    <label className="block text-xs font-medium">Website category
      <input autoFocus list="outreach-categories" className={`mt-1 w-full ${field}`} maxLength={60} required disabled={busy}
        onFocus={e => e.target.select()} value={value} onChange={e => setValue(e.target.value)} />
    </label>
    {merchant && <label className="block text-xs font-medium">Store type
      <select className={`mt-1 w-full ${field}`} disabled={busy} value={store} onChange={e => setStore(e.target.value as StoreType | "")}>
        <option value="">Platform unconfirmed</option>
        {storeTypes.map(type => <option key={type} value={type}>{type}</option>)}
      </select>
    </label>}
    <p className={`text-xs ${muted}`}>Applies to everyone who listed this website.</p>
    <div className="flex gap-2">
      <button className={primary} disabled={busy || !value.trim() || !changed}>{busy ? "Saving…" : "Save"}</button>
      <button type="button" className={button} disabled={busy} onClick={close}>Cancel</button>
    </div>
  </form>;
}

function Profile({ person, busy, setCategory, category }: { person: Person; busy: boolean; setCategory: SetCategory; category: string[] }) {
  const match = topSite(person, category);
  const sites = match ? [match, ...person.sites.filter(site => site !== match)] : person.sites;
  return <section className={`space-y-4 border-b py-5 ${line}`}>
    <div>
      <h3 className="break-words text-xl font-semibold tracking-tight">{person.name}</h3>
      {person.company && <p className={`mt-1 break-words text-sm ${muted}`}>{person.company}</p>}
      {!!person.events?.length && <div className="mt-3 break-words text-sm">
        <h4 className={`mb-1 text-xs font-medium ${muted}`}>{person.events.length === 1 ? "Event" : "Events"}</h4>
        {person.events.map(event => <p key={event}>{event}</p>)}
      </div>}
    </div>
    <div>
      <h4 className={`mb-1 flex items-center gap-2 text-xs font-medium ${muted}`}><MailIcon className="h-4 w-4" />Email</h4>
      {person.emails.length ? person.emails.map(email => <div key={email} className="flex items-center justify-between gap-2 text-sm">
        <span className="break-all">{email}</span><CopyValue value={email} />
      </div>) : <p className="text-sm">Not provided</p>}
    </div>
    {person.siteContext && <WebsiteContext context={person.siteContext} />}
    <div>
      <h4 className={`flex items-center gap-2 text-xs font-medium ${muted}`}><GlobeIcon className="h-4 w-4" />Website, category &amp; traffic</h4>
      {sites.map(s => <OutreachSite key={s.url} site={s}>
        <CategoryEditor site={s} busy={busy} save={setCategory} />
      </OutreachSite>)}
      {!person.sites.length && <p className="mt-2 text-sm">No usable website</p>}
    </div>
  </section>;
}

function Details({ item, busy, update, setCategory, category, stop, receipt }: {
  receipt?: OutreachReceipts[string];
  setCategory: SetCategory; category: string[]; stop: () => void;
  item: Recipient; busy: boolean; update: (stage: "ready" | "excluded" | "review", source?: string) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [source, setSource] = useState("");
  const sequence = item.stage === "sent" && item.sequence;
  return <div className="px-5 pb-10">
    <div className={`flex items-center gap-2 border-b py-4 ${line}`}>
      <PlatformLogo platform="whatsapp" className="h-5 w-5" />
      <span className="text-sm font-medium">{item.phone}</span><CopyValue value={item.phone} />
      <div className="ml-auto"><Badge stage={item.stage} receipt={receipt} /></div>
    </div>
    {sequence && <section className={`space-y-2 border-b py-4 text-sm ${line}`}>
      <h3 className="font-semibold">{sequenceLabels[sequence.status]}</h3>
      {sequence.steps.map((step, i) => <div key={i}>
        <p className={`text-xs ${muted}`}>Step {i + 2} · {step.sentAt ? "Sent " + new Date(step.sentAt).toLocaleString()
          : sequence.status === "waiting" ? i === sequence.index && sequence.dueAt ? "Due " + new Date(sequence.dueAt).toLocaleString()
            : `After ${step.days} more ${step.days === 1 ? "day" : "days"} without a reply`
          : i === sequence.index && step.id ? sequenceLabels[sequence.status] : "Not scheduled"}</p>
        <p className="whitespace-pre-wrap break-words">{step.text}</p>
      </div>)}
      {sequence.status === "waiting" && <button disabled={busy} className={button} onClick={stop}>Stop follow-ups</button>}
    </section>}
    {item.hold && <p className="mt-4 rounded-lg bg-amber-50 p-3 text-sm text-amber-900 dark:bg-amber-400/10 dark:text-amber-300">{item.hold}</p>}
    {item.people.map(p => <Profile key={p.key} person={p} busy={busy} setCategory={setCategory} category={category} />)}
    {item.note && <p className={`mt-3 text-xs leading-5 ${muted}`}>{item.note}</p>}
    {item.attempt && <div className="mt-5 space-y-2 text-sm">
      <h3 className="font-semibold">Message · {new Date(item.attempt.at).toLocaleDateString()}</h3>
      <p className="whitespace-pre-wrap break-words">{item.attempt.text}</p>
      {item.stage === "sent" && <p className={`text-xs ${muted}`}>{receipt === "seen"
        ? "WhatsApp confirmed this message was seen."
        : "No read receipt available. This message may still have been read."}</p>}
      {item.stage !== "sent" && item.stage !== "sending" && <p className={muted}>Check delivery manually before contacting this number again.</p>}
    </div>}
    {canReview(item) && <div className="mt-5 space-y-3 text-sm">
      <h3 className="font-semibold">WhatsApp marketing</h3>
      {item.stage === "excluded" ? <p className={muted}>This number is excluded from the campaign.</p> :
        item.permission ? <p className={`break-words ${muted}`}>Opt-in recorded {new Date(item.permission.recordedAt).toLocaleDateString()} · {item.permission.source}</p> :
          <p className={muted}>Confirm this contact agreed to receive marketing on WhatsApp before adding them to the campaign.</p>}
      {editing && item.stage === "review" ? <form className="space-y-3" onSubmit={e => { e.preventDefault(); if (source.trim()) update("ready", source.trim()); }}>
        <label className="block">Where and when did they opt in?
          <input autoFocus required maxLength={500} className={`mt-2 w-full ${field}`} value={source} onChange={e => setSource(e.target.value)} />
        </label>
        <div className="flex gap-2"><button disabled={busy || !source.trim()} className={primary}>Confirm opt-in</button>
          <button type="button" className={button} onClick={() => setEditing(false)}>Cancel</button></div>
      </form> : <div className="flex flex-wrap gap-2">
        {item.stage === "review" ? <button disabled={busy} className={button} onClick={() => setEditing(true)}>Record opt-in</button> :
          <button disabled={busy} className={button} onClick={() => update("review")}>{item.stage === "excluded" ? "Return to review" : "Remove opt-in"}</button>}
        {item.stage !== "excluded" && <button disabled={busy} className={button} onClick={() => update("excluded")}>Exclude</button>}
      </div>}
    </div>}
  </div>;
}

function Import({ save, busy }: { save: (command: unknown) => void; busy: boolean }) {
  const [name, setName] = useState("");
  const [input, setInput] = useState("");
  const [error, setError] = useState("");
  return <form className="mx-auto max-w-2xl space-y-5 p-6" onSubmit={e => {
    e.preventDefault();
    try { setError(""); save({ action: "import", name, entries: pastedEntries(input) }); }
    catch (err) { setError((err as Error).message); }
  }}>
    <h1 className="text-2xl font-semibold">WhatsApp outreach</h1>
    <p className={`text-sm ${muted}`}>Create a separate audience for this workspace. Importing contacts does not open chats or send messages.</p>
    <label className="block text-sm">Campaign name<input required maxLength={70} className={`${field} mt-2 w-full`} value={name} onChange={e => setName(e.target.value)} /></label>
    <label className="block text-sm">Paste rows from a spreadsheet without headers
      <span className={`my-2 block text-xs leading-5 ${muted}`}>Start with name and international phone number (+country code). Optional columns in order are email, website, monthly visits, month, company, website category, store type and event. For Ecom, use Shopify, WooCommerce or Brand owner. Separate multiple events with semicolons. Use one row per number.</span>
      <textarea required rows={7} className={`${field} w-full`} value={input} onChange={e => setInput(e.target.value)} />
    </label>
    {error && <p role="alert" className="text-sm text-red-600 dark:text-red-400">{error}</p>}
    <button className={primary} disabled={busy || !name.trim() || !input.trim()}>{busy ? "Importing…" : "Create audience"}</button>
  </form>;
}

function FilterChoices({ title, choices, selected, toggle, reset, focusFirst }: {
  title: string; choices: [string, string, number][]; selected: string[];
  toggle: (value: string) => void; reset: () => void; focusFirst?: boolean;
}) {
  const first = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (!focusFirst) return;
    // The portal is hidden until its first placement pass.
    const frame = requestAnimationFrame(() => first.current?.focus({ preventScroll: true }));
    return () => cancelAnimationFrame(frame);
  }, [focusFirst]);
  return <fieldset className="min-w-0">
    <legend className="sr-only">{title}</legend>
    <div className="mb-1 flex items-center justify-between gap-2">
      <span className="font-medium">{title}{selected.length > 0 && ` (${selected.length})`}</span>
      <button type="button" className="rounded px-2 py-1 text-xs underline-offset-2 hover:underline focus-visible:outline-accent active:opacity-70 disabled:opacity-50"
        aria-label={`Clear ${title.toLowerCase()}`} disabled={!selected.length} onClick={reset}>Clear</button>
    </div>
    <div className="max-h-40 overflow-y-auto rounded-lg border border-slate-200 p-1 dark:border-neutral-700">
      {choices.map(([value, label, total], index) => <label key={value}
        className="flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 hover:bg-slate-100 focus-within:ring-2 focus-within:ring-inset focus-within:ring-accent active:bg-accent/15 dark:hover:bg-neutral-800">
        <input ref={index === 0 ? first : undefined} className="shrink-0 accent-accent" type="checkbox" checked={selected.includes(value)} onChange={() => toggle(value)} />
        <span className="min-w-0 flex-1 break-words">{label}</span>
        <span className={`text-xs tabular-nums ${muted}`}>{total}</span>
      </label>)}
      {!choices.length && <p className={`p-2 text-xs ${muted}`}>No categories yet</p>}
    </div>
  </fieldset>;
}

function useOutreachActivity(sentCount: number) {
  const [activity, setActivity] = useState<{ replies: OutreachReplies; receipts: OutreachReceipts }>({ replies: {}, receipts: {} });
  const [state, setState] = useState<"loading" | "ready" | "error">("loading");
  useEffect(() => {
    if (!sentCount) return;
    const controller = new AbortController();
    let latest = 0;
    async function refresh() {
      const request = ++latest;
      try {
        const res = await fetch("/api/outreach?activity=1", { cache: "no-store", signal: controller.signal });
        if (!res.ok) throw new Error();
        const next: typeof activity = await res.json();
        if (controller.signal.aborted || latest !== request) return;
        setActivity(prev => JSON.stringify(prev) === JSON.stringify(next) ? prev : next);
        setState("ready");
      } catch {
        if (!controller.signal.aborted && latest === request) setState("error");
      }
    }
    void refresh();
    const stop = watchInboxChanges(refresh, 5000);
    return () => { controller.abort(); stop(); };
  }, [sentCount]);
  return { ...activity, state: sentCount ? state : "ready" };
}

export function OutreachWorkspace() {
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [search, setSearch] = useState("");
  const [audience, setAudience] = useState(() => readAudience(new URLSearchParams()));
  const { categories: selectedCategories, statuses, traffic, events } = audience;
  const [running, setRunning] = useState(false);
  const [sort, setSort] = useState<"name" | "traffic">();
  const repliesOnly = statuses.length === 1 && statuses[0] === "replied";
  const seenOnly = statuses.length === 1 && statuses[0] === "seen";
  const newestFirst = repliesOnly && !sort;
  const [phone, setPhone] = useState("");
  const [openThread, setOpenThread] = useState("");
  const [compose, setCompose] = useState(false);
  const [mobileProfile, setMobileProfile] = useState(false);
  const back = useRef<HTMLButtonElement>(null);
  const conversationTab = useRef<HTMLButtonElement>(null);
  const selected = useRef<HTMLButtonElement>(null);

  async function save(command?: unknown) {
    setError(""); setBusy(true);
    try { setSnapshot(await request(command)); return true; }
    catch (err) { setError((err as Error).message); return false; }
    finally { setBusy(false); }
  }
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (!params.has("contact")) setAudience(readAudience(params));
    void save();
  }, []);
  function changeAudience(changes: Partial<typeof audience>) {
    const next = { ...audience, ...changes };
    setAudience(next);
    const url = new URL(window.location.href);
    writeAudience(url.searchParams, next.categories, next.statuses, next.traffic, next.events);
    window.history.replaceState(window.history.state, "", url);
  }
  const [now, setNow] = useState(Date.now);
  const raw = snapshot?.campaign;
  const pending = raw?.recipients.some(item => item.stage === "sending" || item.sequence?.status === "sending");
  useEffect(() => {
    if (!pending) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 15_000);
    return () => clearInterval(timer);
  }, [pending]);
  const campaign = useMemo(() => raw && pending
    ? { ...raw, recipients: raw.recipients.map(item => deliveryView(item, now)) } : raw, [raw, pending, now]);
  const waiting = campaign?.recipients.filter(r => r.sequence?.status === "waiting").length ?? 0;
  const sentCount = campaign?.recipients.filter(r => r.stage === "sent").length ?? 0;
  const { replies, receipts, state: replyState } = useOutreachActivity(sentCount);
  useEffect(() => {
    if (busy || (compose && !running) || !campaign) return;
    const revision = campaign.revision;
    const controller = new AbortController();
    let checking = false;
    async function refresh() {
      if (checking || document.hidden) return;
      checking = true;
      try {
        const res = await fetch("/api/outreach?revision=" + revision, { cache: "no-store", signal: controller.signal });
        if (res.ok && res.status !== 204) {
          const data: Snapshot = await res.json();
          if (!controller.signal.aborted) setSnapshot(prev =>
            (data.campaign?.revision ?? 0) > (prev?.campaign?.revision ?? 0) ? data : prev);
        }
      } catch { /* Keep the last confirmed status. A failed read must never retry a send. */ }
      finally { checking = false; }
    }
    const timer = setInterval(refresh, running ? 600 : 5000);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      controller.abort();
      clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [busy, compose, running, campaign]);
  const categories = useMemo(() => categoryCounts(campaign?.recipients || []), [campaign]);
  const registrations = useMemo(() => eventCounts(campaign?.recipients || []), [campaign]);
  const hasEvents = registrations.length > 0;
  const grid = baseGrid + (hasEvents
    ? " sm:grid-cols-[minmax(0,1.15fr)_minmax(0,1fr)_minmax(0,1.1fr)_4.75rem_6.5rem]"
    : " sm:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)_5rem_7rem]");
  const quickFilter = (!selectedCategories.length || (selectedCategories.length === 1 && selectedCategories[0] === "Ecom"))
    ? merchantSearch(search) : "";
  const category = useMemo(() => quickFilter ? [quickFilter] : selectedCategories, [quickFilter, selectedCategories]);
  function selectCategories(values: string[]) {
    if (quickFilter) setSearch("");
    changeAudience({ categories: values });
  }
  const audienceFields = [...category, ...events, ...(traffic ? ["Has traffic estimate"] : [])];
  const audienceLabel = [...audienceFields, ...statuses.map(status => statusFilters[status])].join(", ");
  const summaryLabel = repliesOnly || seenOnly ? audienceFields.join(", ") : audienceLabel;
  const audienceRows = useMemo(() => {
    const query = quickFilter ? "" : search.trim().toLowerCase();
    const digits = /^[+\d .()-]+$/.test(query) ? query.replace(/\D/g, "") : "";
    return (campaign?.recipients || []).filter(r =>
      (!events.length || eventsFor(r).some(event => events.includes(event)))
      && (!traffic || visits(r, category) >= 0) &&
      (!category.length || r.people.some(p => topSite(p, category))) &&
      (!query || (digits && r.phone.includes(digits)) || r.people.some(p =>
        [p.name, p.company, ...p.emails, ...(p.events ?? []), ...p.sites.flatMap(s => [s.url, siteLabel(s)])].join(" ").toLowerCase().includes(query)))
    );
  }, [campaign, search, events, traffic, category, quickFilter]);
  const seenCount = audienceRows.filter(r => matchesStatus(r, ["seen"], replies, receipts)).length;
  const repliedCount = audienceRows.filter(r => hasReplied(r, replies)).length;
  const filtered = useMemo(() => {
    const replyTime = (item: Recipient) => Date.parse(replies[item.attempt?.id ?? ""]?.at) || 0;
    return audienceRows.filter(r => matchesStatus(r, statuses, replies, receipts)).sort((a, b) =>
      (newestFirst ? replyTime(b) - replyTime(a) : sort === "traffic" ? visits(b, category) - visits(a, category) : 0)
      || label(a).localeCompare(label(b)));
  }, [audienceRows, replies, receipts, statuses, newestFirst, sort, category]);
  const current = filtered.find(item => item.phone === phone) || filtered[0];
  const hasThreads = filtered.some(item => item.attempt?.conversationId);
  const threadId = current?.attempt?.conversationId;
  const showThread = !!threadId && openThread === threadId && phone === current?.phone;
  const filterCount = Number(traffic) + statuses.length + category.length + events.length;
  const hasFilters = filterCount + Number(sort === "traffic");
  const clear = () => {
    changeAudience({ categories: [], statuses: [], events: [], traffic: false });
    setSearch(""); setMobileProfile(false); setSort(undefined);
  };
  function closeProfile() {
    setMobileProfile(false); setOpenThread("");
    requestAnimationFrame(() => selected.current?.focus());
  }
  const [limit, setLimit] = useState(60);
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    setLimit(60); list.current?.scrollTo(0, 0); setPhone(""); setOpenThread(""); setMobileProfile(false);
  }, [search, statuses, events, traffic, sort, category]);
  useEffect(() => {
    const id = new URLSearchParams(window.location.search).get("contact");
    const target = id && campaign?.recipients[Number(id)];
    if (target) {
      setLimit(campaign!.recipients.length);
      setPhone(target.phone); setMobileProfile(true);
      requestAnimationFrame(() => selected.current?.scrollIntoView({ block: "center" }));
    }
  }, [!!campaign]);
  const detailOpen = mobileProfile && !!current;

  return <div className="workspace-page workspace-shell">
    <WorkspaceHeader />
    {error && <div role="alert" className="flex items-center gap-3 bg-red-50 px-5 py-3 text-sm text-red-800 dark:bg-red-950 dark:text-red-200">
      {error}<button className="underline" disabled={busy} onClick={() => void save()}>Refresh</button>
    </div>}
    <main className="workspace-body">
      {!snapshot ? <p className={`m-auto text-sm ${muted}`} role="status">{error ? "Audience unavailable" : "Loading audience…"}</p> :
      !campaign ? <div className="w-full overflow-y-auto"><Import save={save} busy={busy} /></div> : <>
        <div className={`min-h-0 min-w-0 flex-1 flex-col ${detailOpen ? "hidden lg:flex" : "flex"}`}>
          <header className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2 gap-y-1 px-4 pb-4 pt-5 sm:px-6 sm:pt-6">
            <h1 className="flex items-center gap-2 min-w-0 text-lg font-semibold tracking-tight sm:text-2xl">
              <PlatformLogo platform="whatsapp" className="h-6 w-6" /><span className="truncate">{campaign.name}</span>
            </h1>
            <p className={`col-span-2 row-start-2 break-words text-xs sm:col-span-1 sm:text-sm ${muted}`}>
              {summaryLabel && <span title={summaryLabel} className="font-medium text-slate-800 dark:text-neutral-200">
                {summaryLabel.length > 65 && filterCount > 1 ? `${filterCount} audience filters` : summaryLabel} · </span>}
              {!repliesOnly && !seenOnly && <>
                {filtered.length} {filtered.length === 1 ? "number" : "numbers"} · {filtered.filter(r => r.stage === "ready").length} ready · {" "}
                {filtered.some(r => r.stage === "sending") && <span role="status">{filtered.filter(r => r.stage === "sending").length} sending · </span>}
                {filtered.filter(r => r.stage === "sent").length} sent{sentCount > 0 && " · "}
              </>}
              {(sentCount > 0 || repliesOnly || seenOnly) && <>
                <button aria-pressed={seenOnly} title={seenOnly ? "Show all statuses" : "Show confirmed reads of the first WhatsApp message"}
                  className={`inline-flex items-center rounded px-1.5 py-1 align-middle font-medium transition hover:bg-accent/15 active:bg-accent/25 ${seenOnly ? "bg-accent text-accent-fg hover:brightness-95 hover:bg-accent" : "text-slate-900 dark:text-white"}`}
                  onClick={() => { setSort(undefined); changeAudience({ statuses: seenOnly ? [] : ["seen"] }); }}>
                  {replyState === "ready" ? seenCount + " seen" : "Seen"}
                </button> · {" "}
                <button aria-pressed={repliesOnly} title={repliesOnly ? "Show all statuses" : "Show replies in this audience, newest first"}
                  className={`inline-flex items-center gap-1 rounded px-1.5 py-1 align-middle font-medium transition hover:bg-accent/15 active:bg-accent/25 ${repliesOnly ? "bg-accent text-accent-fg hover:brightness-95 hover:bg-accent" : "text-slate-900 dark:text-white"}`}
                  onClick={() => { setSort(undefined); changeAudience({ statuses: repliesOnly ? [] : ["replied"] }); }}>
                  <ReplyIcon className="h-3.5 w-3.5" />{replyState === "loading" ? "Checking replies…" : replyState === "error" ? "Replies" : repliedCount + " replied"}
                </button>
                {replyState === "error" && <span role="status"> Receipts and replies may be out of date. Retrying…</span>}
              </>}
            </p>
            <button className={`${primary} col-start-2 row-start-1 sm:row-span-2`} onClick={() => setCompose(true)} disabled={busy}>
              <PencilIcon className="hidden h-4 w-4 sm:block" />
              {campaign.draft ? "Edit draft" : <><span className="sm:hidden">Compose</span><span className="hidden sm:inline">Write message</span></>}
            </button>
          </header>
          <div className="flex items-center gap-2 px-4 pb-4 sm:px-6">
            <label className="relative flex min-w-0 flex-1 items-center">
              <SearchIcon className={`absolute left-3 h-4 w-4 ${muted}`} />
              <input type="search" aria-label="Search audience" className={`${field} w-full pl-9`} placeholder="Search contacts" title="Search by name, company, number, email, website, category or event" value={search} onChange={e => setSearch(e.target.value)} />
            </label>
            <MenuDetails className="relative shrink-0">
              <summary className={`${button} ${hasFilters ? "bg-accent/10" : ""}`} aria-label={`Filters${hasFilters ? " · " + hasFilters + " active" : ""}`}>
                <FunnelIcon className="h-4 w-4" />Filters{hasFilters ? ` (${hasFilters})` : ""}
              </summary>
              <div className="workspace-menu w-96 space-y-3 p-3 text-sm">
                <p className={`text-xs ${muted}`} role="status">{filtered.length} matching · Match any choice in each group.</p>
                <FilterChoices title="Website categories" selected={category} focusFirst
                  choices={[...categories, ...category.filter(name => !categories.some(([label]) => label === name))
                    .map(name => [name, 0] as [string, number])].map(([name, total]) => [name, name, total])}
                  toggle={name => selectCategories(toggleCategory(category, name))} reset={() => selectCategories([])} />
                {(hasEvents || !!events.length) && <FilterChoices title="Events" selected={events}
                  choices={[...registrations, ...events.filter(name => !registrations.some(([label]) => label === name))
                    .map(name => [name, 0] as [string, number])].map(([name, total]) => [name, name, total])}
                  toggle={name => changeAudience({ events: events.includes(name) ? events.filter(e => e !== name) : [...events, name] })}
                  reset={() => changeAudience({ events: [] })} />}
                <FilterChoices title="Campaign status" selected={statuses} focusFirst={!categories.length && !category.length}
                  choices={(Object.keys(statusFilters) as StatusFilter[]).map(status =>
                    [status, statusFilters[status], campaign.recipients.filter(r => matchesStatus(r, [status], replies, receipts)).length])}
                  toggle={value => changeAudience({ statuses: statuses.includes(value as StatusFilter)
                    ? statuses.filter(status => status !== value) : [...statuses, value as StatusFilter] })}
                  reset={() => changeAudience({ statuses: [] })} />
                <label className="flex cursor-pointer items-center gap-2 rounded-md p-1 hover:bg-slate-100 dark:hover:bg-neutral-800">
                  <input type="checkbox" className="accent-accent" checked={traffic} onChange={e => changeAudience({ traffic: e.target.checked })} />Has traffic estimate
                </label>
                <button className="workspace-menu-item w-full text-left" onClick={() => setSort(sort === "traffic" ? "name" : "traffic")} data-close-menu>
                  {sort === "traffic" ? "Sort by name" : "Sort by highest traffic"}
                </button>
                <div className="flex items-center justify-between gap-2">
                  <button className={button} onClick={clear}>Reset view</button>
                  <button className={primary} data-close-menu>Done</button>
                </div>
                {waiting > 0 && <button className="workspace-menu-item w-full text-left" disabled={busy} data-close-menu
                  onClick={() => { if (window.confirm(`Stop pending follow-ups for all ${waiting} numbers in this campaign, including those outside this view?`))
                    void save({ action: "stopFollowUps", revision: campaign.revision, phone: "all" }); }}>Stop all pending follow-ups ({waiting})</button>}
              </div>
            </MenuDetails>
          </div>
          <div className={`${grid} border-y bg-slate-50 py-2 text-xs font-medium dark:bg-neutral-950 ${line} ${muted}`}>
            <button className="flex items-center gap-1 hover:text-slate-900 dark:hover:text-white active:opacity-70"
              aria-label={repliesOnly && sort === "name" ? "Sort by latest reply" : "Sort by contact name"}
              onClick={() => setSort(repliesOnly && sort === "name" ? undefined : "name")}>
              {newestFirst ? "Latest replies" : "Contacts"} ({filtered.length}) {sort !== "traffic" && <SortIcon className="h-3 w-3" direction={newestFirst ? "desc" : "asc"} />}
            </button>
            {hasEvents && <span className="hidden sm:block">Event</span>}
            <span className="hidden sm:block">Website &amp; category</span>
            <button className="hidden items-center justify-end gap-1 hover:text-slate-900 active:opacity-70 sm:flex dark:hover:text-white" aria-label="Sort by monthly visits"
              onClick={() => setSort(sort === "traffic" ? "name" : "traffic")}>Visits/mo <SortIcon direction={sort === "traffic" ? "desc" : "both"} className="h-3 w-3" /></button>
            <span className="text-right">Status</span>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto" ref={list} aria-label="Outreach contacts">
            {filtered.slice(0, limit).map(item => {
              const active = item.phone === current?.phone;
              const reply = item.attempt && replies[item.attempt.id];
              const replied = hasReplied(item, replies);
              const receipt = item.attempt && receipts[item.attempt.id];
              const eventNames = eventsFor(item);
              const site = item.people.length === 1 && topSite(item.people[0], category);
              const chatId = item.stage === "sent" && item.attempt?.conversationId;
              return <button key={item.phone} ref={active ? selected : undefined} aria-pressed={active}
                title={chatId ? "Open WhatsApp conversation" : "View contact"} onClick={e => {
                setPhone(item.phone); setMobileProfile(true);
                setOpenThread(chatId || "");
                if (window.innerWidth < 1024) requestAnimationFrame(() => back.current?.focus());
                else if (chatId && !e.detail) requestAnimationFrame(() => conversationTab.current?.focus());
              }} className={`${grid} w-full border-b py-3 text-left text-sm transition active:bg-accent/15 focus-visible:-outline-offset-2 ${line} ${active ? "lg:bg-accent/10 lg:shadow-[inset_3px_0_0_rgb(var(--accent-rgb))]" : ""} hover:bg-slate-100 dark:hover:bg-neutral-800`}>
                <span className="min-w-0"><span className="block truncate font-medium">{label(item)}</span>
                  <span className={`mt-0.5 block truncate text-xs ${muted}`}>{item.phone}</span>
                  {reply && <span className="mt-1 block truncate text-xs" title={reply.preview}>{reply.preview}</span>}
                  {!!eventNames.length && <span className={`mt-1 block break-words text-xs sm:hidden ${muted}`}>{eventNames.join(" · ")}</span>}
                </span>
                {hasEvents && <span className="hidden min-w-0 space-y-1 break-words text-xs leading-4 sm:block">
                  {eventNames.length ? eventNames.map(event => <span key={event} className="block">{event}</span>) : "—"}
                </span>}
                <span className="hidden min-w-0 sm:block">{site ? <>
                  <span className="block truncate">{domain(site.url)}</span>
                  <span className={`mt-0.5 block break-words text-xs ${muted}`}>{siteDescription(site)}</span>
                </> : "—"}</span>
                <span className="hidden text-right sm:block">{!site || site.visits === null ? "—" : count.format(site.visits)}</span>
                <span className="min-w-0 justify-self-end text-right">{replied ? <>
                  <span className="inline-flex items-center gap-1 rounded-md bg-accent px-2 py-1 text-xs font-semibold text-accent-fg">
                    <ReplyIcon className="h-3.5 w-3.5" />Replied
                  </span>
                  {receipt === "seen" && <span className={`mt-1 block text-xs ${muted}`}>Seen</span>}
                  {reply && <time dateTime={reply.at} title={new Date(reply.at).toLocaleString()} className={`mt-1 block text-xs ${muted}`}>{listTime(reply.at)}</time>}
                </> : <><Badge stage={item.stage} receipt={receipt} />
                  {item.stage === "sent" && item.sequence && <span className={`mt-1 block max-w-28 text-xs ${muted}`}>{sequenceLabels[item.sequence.status]}</span>}
                </>}
                </span>
              </button>;
            })}
            {limit < filtered.length && <button className="workspace-menu-item my-2 w-full" onClick={() => setLimit(n => n + 60)}>Show more contacts</button>}
            {!current && <div className="p-8 text-center text-sm"><p role="status">{!repliesOnly && !seenOnly ? "No contacts match this view."
              : replyState === "loading" ? "Checking WhatsApp…" : replyState === "error" ? "Couldn’t check WhatsApp."
              : seenOnly ? "No confirmed reads in this view. Some people may have read receipts off." : "No replies in this view yet."}</p>
              <button className={`mt-4 ${button}`} onClick={clear}>Clear filters</button></div>}
          </div>
        </div>
        {current && <aside className={`min-h-0 min-w-0 w-full shrink-0 flex-col lg:flex lg:border-l ${hasThreads ? "lg:w-2/5 2xl:max-w-xl" : "lg:w-80 xl:w-96"} ${line} ${detailOpen ? "flex" : "hidden"}`}
          aria-label={showThread ? "WhatsApp conversation" : "Contact information"}
          onKeyDown={e => { if (e.key === "Escape" && !e.defaultPrevented && !showThread && window.innerWidth < 1024) closeProfile(); }}>
          <div className={`flex shrink-0 items-center gap-2 border-b ${threadId ? "px-3 py-2" : "px-5 py-5"} ${line}`}
            onKeyDown={e => { if (e.key === "Escape") { e.stopPropagation(); closeProfile(); } }}>
            <button ref={back} aria-label="Back to contacts" className="rail-control lg:hidden" onClick={closeProfile}><ArrowLeftIcon className="h-5 w-5" /></button>
            {threadId ? <>
              <div role="group" aria-label="Contact view" className="flex rounded-lg bg-slate-100 p-1 dark:bg-neutral-800">
                {["Contact", "Conversation"].map(title => {
                  const chat = title === "Conversation";
                  return <button key={title} ref={chat ? conversationTab : undefined} aria-pressed={showThread === chat}
                    className={`rounded-md px-3 py-1.5 text-sm font-medium transition active:scale-[.98] ${showThread === chat ? "bg-white shadow-sm dark:bg-neutral-700" : muted + " hover:text-slate-900 dark:hover:text-white"}`}
                    onClick={() => { setPhone(current.phone); setOpenThread(chat ? threadId : ""); }}>{title}</button>;
                })}
              </div>
              <a aria-label="Open in inbox" title="Open in inbox" className="rail-control ml-auto" href={`/?conversation=${encodeURIComponent(threadId)}`}><ExternalLinkIcon className="h-4 w-4" /></a>
            </> : <h2 className="font-semibold">Contact information</h2>}
          </div>
          {showThread && current.attempt ? <div className="min-h-0 flex-1 lg:max-xl:[&_.composer-card]:grid lg:max-xl:[&_.composer-card]:grid-cols-[1fr_auto] lg:max-xl:[&_.composer-card]:gap-0 lg:max-xl:[&_.composer-card>.relative]:col-span-2 lg:max-xl:[&_.composer-card>.relative]:row-start-1 lg:max-xl:[&_.composer-toolbar]:row-start-2 lg:max-xl:[&_.composer-actions]:row-start-2">
            <OutreachThread key={threadId} id={threadId} accountId={current.attempt.accountId} onContact={() => setOpenThread("")} />
          </div> : <motion.div className="min-h-0 flex-1 overflow-y-auto" key={current.phone} initial={{ opacity: 0.6 }} animate={{ opacity: 1 }} transition={{ duration: 0.15 }}>
            <datalist id="outreach-categories">
              <option value="Ecom" />
              {categories.filter(([name]) => name !== "Ecom" && !name.startsWith("Ecom · ")).map(([name]) => <option key={name} value={name} />)}
            </datalist>
            <Details key={current.stage} receipt={current.attempt && receipts[current.attempt.id]} item={current} busy={busy} category={category}
              stop={() => void save({ action: "stopFollowUps", revision: campaign.revision, phone: current.phone })}
              setCategory={(url, category, storeType) => save({ action: "categories", revision: campaign.revision, sites: [{ url, category, storeType }] })}
              update={(stage, source = "") => void save({ action: "status", revision: campaign.revision, phone: current.phone, stage, source })} />
          </motion.div>}
        </aside>}
        {compose && <OutreachComposer campaign={campaign} senders={snapshot.senders} scope={filtered} current={current} category={category} events={events}
          onRunning={setRunning} audienceLabel={audienceLabel} onClose={() => setCompose(false)} request={request} onUpdate={setSnapshot} />}
      </>}
    </main>
  </div>;
}
