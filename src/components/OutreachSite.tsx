"use client";

import { useState, type ReactNode } from "react";
import { domain, siteDescription, type Site, type SiteContext } from "@/lib/outreach";
import { CheckIcon, CopyIcon, ExternalLinkIcon } from "./icons";

const link = "rounded hover:underline focus-visible:outline-accent active:opacity-70";

export function CopyValue({ value, label = value }: { value: string; label?: string }) {
  const [result, setResult] = useState("");
  return <button className="rail-control h-7 w-auto min-w-7 text-xs focus-visible:ring-2 focus-visible:ring-accent" type="button" aria-label={`Copy ${label}`} title={result || `Copy ${label}`}
    onClick={async () => {
      try { await navigator.clipboard.writeText(value); setResult("Copied"); }
      catch { setResult("Select to copy"); }
      setTimeout(() => setResult(""), 2000);
    }}>
    <span role="status" className={result === "Copied" ? "sr-only" : ""}>{result}</span>
    {result === "Copied" ? <CheckIcon className="h-4 w-4 text-accent" /> : !result && <CopyIcon className="h-4 w-4" />}
  </button>;
}

export function WebsiteContext({ context }: { context: SiteContext }) {
  return <section className="space-y-1 break-words py-1 text-sm">
    <h4 className="font-semibold">How the sites connect</h4>
    <p className="text-slate-700 dark:text-neutral-300">{context.summary}</p>
    {!!context.sources?.length && <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-slate-600 dark:text-neutral-300">
      {context.sources.map(source => <a key={source.url} href={source.url} target="_blank" rel="noopener noreferrer"
        className={`${link} py-1 underline decoration-slate-400 underline-offset-2 hover:decoration-current focus-visible:outline-2`}>
        {source.label} <ExternalLinkIcon className="inline h-3 w-3" />
      </a>)}
    </div>}
    {context.opener && <div className="border-l-2 border-accent/60 pl-3">
      <div className="flex items-center justify-between gap-2">
        <h5 className="text-xs font-medium text-slate-600 dark:text-neutral-400">Suggested opener</h5>
        <CopyValue value={context.opener} label="suggested opener" />
      </div>
      <p>{context.opener}</p>
    </div>}
  </section>;
}

export function OutreachSite({ site, children }: { site: Site; children?: ReactNode }) {
  const owner = site.owner && domain(site.owner.url);
  return <div className="space-y-1 break-words border-b border-slate-200 py-2 text-xs last:border-0 dark:border-neutral-800">
    <a className={`${link} inline-flex max-w-full items-center gap-1 break-all text-sm font-medium`}
      href={site.url} target="_blank" rel="noopener noreferrer" title={site.url}>
      {domain(site.url)}<ExternalLinkIcon className="h-3.5 w-3.5 shrink-0" />
    </a>
    {children ?? <p className="font-medium">{siteDescription(site)}</p>}
    <p className="text-slate-500 dark:text-neutral-400">{site.visits === null ? "Traffic unavailable" : <>
      <strong className="text-slate-800 dark:text-neutral-100">{site.visits.toLocaleString("en")}</strong> estimated visits · {site.month}
    </>}</p>
    {site.owner && <a href={site.owner.source} target="_blank" rel="noopener noreferrer"
      aria-label={`Owner · ${owner} · View source for ${domain(site.url)}`}
      className={`${link} block text-slate-600 underline decoration-slate-400 underline-offset-2 dark:text-neutral-300`}>
      Owner · {owner} ↗
    </a>}
    {site.reviewNote && <p className="text-slate-600 dark:text-neutral-300">{site.reviewNote}</p>}
  </div>;
}
