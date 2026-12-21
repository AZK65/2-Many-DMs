"use client";

import { useEffect, useRef, useState } from "react";
import { matchOptIns, preview, readyFor, type Outreach, type Recipient, type Sender, type Snapshot } from "@/lib/outreach";
import { CloseIcon, SendIcon } from "./icons";

const secondary = "rounded-lg border border-slate-200 px-3 py-2 text-sm font-medium hover:bg-slate-100 dark:border-neutral-700 dark:hover:bg-neutral-800";
const primary = "inline-flex items-center gap-2 rounded-lg bg-accent px-3 py-2 text-sm font-semibold text-accent-fg hover:brightness-95";
const field = "mt-2 w-full rounded-lg border border-slate-200 bg-white p-2 text-sm outline-none focus:border-accent focus:ring-2 focus:ring-accent/25 dark:border-neutral-700 dark:bg-neutral-900";
const muted = "text-sm text-slate-500 dark:text-neutral-400";

export function OutreachComposer({ campaign, scope, current, category, senders, request, onUpdate, onClose }: {
  campaign: Outreach; scope: Recipient[]; current?: Recipient; category: string; senders: Sender[];
  request: (body: unknown) => Promise<Snapshot | { recipient: Recipient; revision: number }>;
  onUpdate: (snapshot: Snapshot) => void; onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const editor = useRef<HTMLTextAreaElement>(null);
  const stopped = useRef(false);
  const [draft, setDraft] = useState(campaign.draft);
  const [account, setAccount] = useState(senders[0]?.id ?? "");
  const [sample, setSample] = useState(current?.phone ?? "");
  const [matching, setMatching] = useState(false);
  const [numbers, setNumbers] = useState("");
  const [source, setSource] = useState("");
  const phones = [...new Set(numbers.split(/[\n,;]+/).map(s => s.replace(/[\s'().-]/g, "")).filter(Boolean))];
  const valid = phones.filter(p => /^\+[1-9]\d{6,14}$/.test(p));
  const matches = matching ? matchOptIns(campaign, valid) : [];
  const [review, setReview] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [progress, setProgress] = useState("");
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const busy = saving || !!progress;
  const changed = draft !== campaign.draft;
  const ready = scope.filter(r => r.stage === "ready");
  const queue = ready.filter(r => readyFor(r, draft, category));
  const samples = scope.filter(r => r.people.length === 1);
  const example = samples.find(r => r.phone === sample) ?? samples[0];
  const message = example && preview(draft, example, category);

  useEffect(() => {
    const d = dialog.current!;
    d.showModal();
    editor.current?.focus();
    return () => { stopped.current = true; d.close(); };
  }, []);
  useEffect(() => {
    if (!progress && !changed) return;
    function warn(event: BeforeUnloadEvent) { event.preventDefault(); event.returnValue = true; }
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [progress, changed]);

  function close() {
    if (!busy && (!changed || window.confirm("Discard unsaved changes to this message?"))) onClose();
  }
  function insert(token: string) {
    const el = editor.current!;
    const value = "{{" + token + "}}";
    const next = draft.slice(0, el.selectionStart) + value + draft.slice(el.selectionEnd);
    if (next.length > 4096) return;
    const position = el.selectionStart + value.length;
    setDraft(next); setNotice("");
    el.focus();
    requestAnimationFrame(() => el.setSelectionRange(position, position));
  }
  async function save() {
    if (busy || !changed) return;
    setSaving(true); setError(""); setNotice("");
    try {
      const saved = await request({ action: "draft", draft, revision: campaign.revision });
      if (!("campaign" in saved)) throw new Error("Refresh to check the saved draft.");
      onUpdate(saved); setNotice("Draft saved");
    } catch (e) { setError((e as Error).message); }
    finally { setSaving(false); }
  }
  async function record() {
    if (busy || !matches.length || !source.trim()) return;
    setSaving(true); setError(""); setNotice("");
    try {
      const saved = await request({ action: "optIns", phones: valid, source, revision: campaign.revision });
      if (!("campaign" in saved)) throw new Error("Refresh to check the audience.");
      onUpdate(saved); setNotice(`Recorded opt-in for ${matches.length} numbers. Current filters still apply.`);
      setNumbers(""); setSource(""); setMatching(false);
    } catch (e) { setError((e as Error).message); }
    finally { setSaving(false); }
  }
  async function launch() {
    if (!confirmed || changed || !account || !review || busy || !queue.length) return;
    stopped.current = false;
    setError(""); setNotice(""); setConfirmed(false);
    let state = campaign;
    let sent = 0;
    try {
      for (const recipient of queue) {
        if (stopped.current) break;
        setProgress(`Sending ${sent + 1} of ${queue.length}`);
        const result = await request({ action: "send", revision: state.revision, confirmed: true, accountId: account,
          phone: recipient.phone, category: category || undefined, message: preview(state.draft, recipient, category).text });
        if (!("recipient" in result)) throw new Error("Refresh and check delivery.");
        state = { ...state, revision: result.revision, recipients: state.recipients.map(r =>
          r.phone === recipient.phone ? result.recipient : r) };
        onUpdate({ campaign: state, senders });
        if (result.recipient.stage !== "sent") throw new Error("Check the last contact and its conversation before continuing.");
        sent++;
      }
      setNotice(`${stopped.current && sent < queue.length ? "Stopped. " : ""}${sent} of ${queue.length} messages sent.`);
    } catch (e) {
      setError(`Stopped after ${sent} confirmed sends. ${(e as Error).message} Refresh before trying again.`);
    } finally { setProgress(""); setReview(false); }
  }

  return <dialog ref={dialog} aria-labelledby="outreach-draft" onCancel={e => { e.preventDefault(); close(); }}
    className="m-auto max-h-[90dvh] w-[calc(100%-2rem)] max-w-2xl overflow-y-auto rounded-2xl bg-white p-0 text-slate-900 shadow-xl backdrop:bg-black/40 dark:bg-neutral-900 dark:text-white [&_button:active]:scale-[.98] [&_button:disabled]:cursor-not-allowed [&_button:disabled]:opacity-50">
    <div className="flex items-center justify-between gap-4 border-b border-slate-200 p-5 dark:border-neutral-800">
      <div className="min-w-0"><h2 className="text-lg font-semibold" id="outreach-draft">{matching ? "Match opt-ins" : review ? "Review recipients" : "WhatsApp message"}</h2>
        <p className={`break-words ${muted}`}>{campaign.name} · {category && `${category} · `}{scope.length} in this view</p></div>
      <button aria-label="Close message" className="rail-control" disabled={busy} onClick={close}><CloseIcon className="h-5 w-5" /></button>
    </div>
    <div className="space-y-4 p-5">
      {matching ? <>
        <p className={muted}>Paste numbers with documented WhatsApp marketing permission. Matching checks the entire campaign, including contacts outside this view.</p>
        <label className="block text-sm">International numbers, one per line
          <textarea autoFocus className={field} rows={5} value={numbers} disabled={busy} onChange={e => setNumbers(e.target.value)} />
        </label>
        <label className="block text-sm">Where and when did these contacts opt in?
          <input className={field} value={source} disabled={busy} maxLength={500} onChange={e => setSource(e.target.value)} />
        </label>
        <p role="status" className={muted}>{matches.length} eligible · {phones.length - matches.length} skipped.
          {" "}Excluded, unmatched, ambiguous and previously approved numbers stay unchanged.</p>
        {matches.length > 0 && <ul className="max-h-32 overflow-y-auto text-sm">
          {matches.map(r => <li key={r.phone}>{r.people[0].name} · {r.phone}</li>)}
        </ul>}
      </> : review ? <>
        <label className="block text-sm font-medium">Send from
          <select className={field} disabled={busy} value={account} onChange={e => { setAccount(e.target.value); setConfirmed(false); }}>
            {senders.map((s, i) => <option key={s.id} value={s.id}>{s.label || `WhatsApp account ${i + 1}`}</option>)}
          </select>
        </label>
        <div className="max-h-[40dvh] divide-y divide-slate-200 overflow-y-auto dark:divide-neutral-800">
          {queue.map(r => <div key={r.phone} className="space-y-1 py-3 text-sm">
            <strong>{r.people[0].name}</strong> <span className={muted}>{r.phone}</span>
            <p className="whitespace-pre-wrap break-words">{preview(draft, r, category).text}</p>
          </div>)}
        </div>
        {progress ? <p role="status">{progress} · Keep this page open.</p> :
          <label className="flex items-start gap-2 text-sm">
            <input type="checkbox" className="mt-1" checked={confirmed} onChange={e => setConfirmed(e.target.checked)} />
            I reviewed these messages and confirm that all {queue.length} recipients opted in to WhatsApp marketing.
          </label>}
      </> : <>
        <label className="block text-sm font-medium">Message
          <textarea ref={editor} rows={5} value={draft} disabled={busy} maxLength={4096}
            onChange={e => { setDraft(e.target.value); setNotice(""); }} className={field}
            placeholder="Write your message and include a way to opt out." />
        </label>
        <div className="flex flex-wrap gap-2">
          {["firstName", "name", "company", "website", "email"].map(token => <button key={token} type="button"
            aria-label={`Insert ${token}`} className="rounded-md bg-slate-100 px-2 py-1 font-mono text-xs hover:bg-slate-200 dark:bg-neutral-800 dark:hover:bg-neutral-700"
            disabled={busy} onClick={() => insert(token)}>{`{{${token}}}`}</button>)}
        </div>
        {example && message && <div className="rounded-xl bg-slate-50 p-4 dark:bg-neutral-950">
          <label className="block text-sm font-medium">Personalized preview
            <select className={field} value={example.phone} onChange={e => setSample(e.target.value)}>
              {samples.map(r => <option key={r.phone} value={r.phone}>{r.people[0].name} · {r.phone}</option>)}
            </select>
          </label>
          <p className="mt-4 whitespace-pre-wrap break-words text-sm">{message.text || "Your message will appear here."}</p>
          {message.missing.length > 0 && <p className="mt-2 text-xs text-amber-700 dark:text-amber-300">Cannot send · {message.missing.join(", ")}</p>}
        </div>}
        <p className={muted}>{ready.length} opted in within this view. {draft.trim() && ready.length !== queue.length ? `${ready.length - queue.length} skipped because personalization is incomplete. ` : ""}
          {!ready.length ? "Record opt-in on a contact to make them eligible." : !senders.length ? "Connect WhatsApp in Settings to send." : changed ? "Save changes before review." : "Only eligible recipients will appear in review."}</p>
        <button className="text-sm font-medium underline underline-offset-4 hover:text-accent" disabled={busy}
          onClick={() => { setMatching(true); setNotice(""); setError(""); }}>Match an opt-in list</button>
      </>}
      {notice && <p role="status" className="text-sm font-medium">{notice}</p>}
      {error && <p role="alert" className="text-sm text-red-600 dark:text-red-400">{error}</p>}
    </div>
    <div className="flex flex-wrap justify-end gap-2 border-t border-slate-200 p-5 dark:border-neutral-800">
      {matching ? <>
        <button className={secondary} disabled={busy} onClick={() => { setMatching(false); setError(""); }}>Back</button>
        <button className={primary} disabled={busy || !matches.length || !source.trim() || valid.length > 5000} onClick={record}>
          {saving ? "Recording…" : `Confirm ${matches.length} opt-ins`}
        </button>
      </> : progress ? <button className={secondary} onClick={() => { stopped.current = true; setProgress("Stopping after this message"); }}>Stop after this message</button> :
        review ? <>
          <button className={secondary} onClick={() => { setReview(false); setConfirmed(false); }}>Back</button>
          <button className={primary} disabled={!account || !confirmed || !queue.length} onClick={launch}><SendIcon className="h-4 w-4" />Send to {queue.length}</button>
        </> : <>
          <button className={secondary} disabled={!changed || busy} onClick={save}>{saving ? "Saving…" : "Save draft"}</button>
          <button className={primary} disabled={busy || changed || !queue.length || !account || !!error}
            onClick={() => { setReview(true); setNotice(""); }}>Review {queue.length} {queue.length === 1 ? "recipient" : "recipients"}</button>
        </>}
    </div>
  </dialog>;
}
