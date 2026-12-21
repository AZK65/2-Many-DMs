import type { ReactNode } from "react";
import { domain, siteDescription, type Site } from "@/lib/outreach";
import { ExternalLinkIcon } from "./icons";

const link = "rounded hover:underline focus-visible:outline-accent active:opacity-70";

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
