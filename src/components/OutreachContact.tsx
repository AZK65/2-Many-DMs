"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import type { Entry } from "@/lib/outreach";
import { OutreachSite, WebsiteContext } from "./OutreachSite";

type Match = { name: string; index: number; people: Entry["people"] };

export function OutreachContact({ conversationId }: { conversationId: string }) {
  const [match, setMatch] = useState<Match | null>(null);
  useEffect(() => {
    const abort = new AbortController();
    fetch("/api/outreach?conversation=" + encodeURIComponent(conversationId), { cache: "no-store", signal: abort.signal })
      .then(res => res.ok ? res.json() : null)
      .then(data => { if (!abort.signal.aborted) setMatch(data); })
      .catch(() => { /* An unavailable optional profile must not obscure existing contact details. */ });
    return () => abort.abort();
  }, [conversationId]);
  if (!match) return null;
  return <section className="space-y-2 border-b border-slate-200 px-5 py-4 text-sm dark:border-neutral-800">
    <Link className="font-semibold hover:underline focus-visible:outline-accent active:opacity-70"
      href={`/outreach?contact=${match.index}`}>{match.name} ↗</Link>
    {match.people.length > 1 ? <p>Shared number · Check the contact list before using these details.</p> :
      match.people.map(person => <div key={person.key} className="space-y-1 break-words">
        <p className="font-medium">{person.name}</p>
        {!!person.events?.length && <p className="text-xs text-slate-600 dark:text-neutral-300">
          {person.events.length === 1 ? "Event" : "Events"} · {person.events.join(" · ")}
        </p>}
        {person.emails.map(email => <p key={email} className="break-all">{email}</p>)}
        {person.siteContext && <WebsiteContext context={person.siteContext} />}
        {person.sites.map(s => <OutreachSite key={s.url} site={s} />)}
      </div>)}
  </section>;
}
