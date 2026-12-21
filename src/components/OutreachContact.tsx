"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { domain, siteCategory, type Entry } from "@/lib/outreach";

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
        {person.emails.map(email => <p key={email} className="break-all">{email}</p>)}
        {person.sites.map(s => <p key={s.url}>
          <a href={s.url} target="_blank" rel="noopener noreferrer" className="underline decoration-slate-400 underline-offset-2 hover:text-accent active:opacity-70 focus-visible:outline-accent">{domain(s.url)}</a>
          <span className="block text-xs font-medium">{siteCategory(s)}</span>
          <span className="block text-xs text-slate-500 dark:text-neutral-400">{s.visits === null ? "Traffic unavailable" : `${s.visits.toLocaleString("en")} estimated visits · ${s.month}`}</span>
        </p>)}
      </div>)}
  </section>;
}
