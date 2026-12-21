"use client";

import { useEffect, useRef, useState } from "react";
import { matchOptIns, personalizedSteps, preview, readyFor, stageNames, type FollowUp, type Outreach, type Recipient, type Sender, type Snapshot } from "@/lib/outreach";
import { CloseIcon, SendIcon } from "./icons";

const secondary = "rounded-lg border border-slate-200 px-3 py-2 text-sm font-medium hover:bg-slate-100 dark:border-neutral-700 dark:hover:bg-neutral-800";
const primary = "inline-flex items-center gap-2 rounded-lg bg-accent px-3 py-2 text-sm font-semibold text-accent-fg hover:brightness-95";
const field = "mt-2 w-full rounded-lg border border-slate-200 bg-white p-2 text-sm outline-none focus:border-accent focus:ring-2 focus:ring-accent/25 dark:border-neutral-700 dark:bg-neutral-900";
const muted = "text-sm text-slate-500 dark:text-neutral-400";
const dayLabel = (days: number) => `${days} ${days === 1 ? "day" : "days"}`;
const suggestions = [
  { days: 2, text: "Hi {{firstName}}, just following up. Would it help if I sent a short overview?" },
  { days: 3, text: "I’ll leave it here, {{firstName}}. Happy to pick this up later if the timing works better." },
];

function StepPreview({ steps, recipient, category }: { steps: FollowUp[]; recipient: Recipient; category: string[] }) {
  return <>{steps.map((step, i) => {
    const shown = preview(step.text, recipient, category);
    return <div key={i} className="mt-3 border-l-2 border-accent pl-3 text-sm">
      <p className="text-xs font-medium text-slate-600 dark:text-neutral-300">
        Step {i + 2} · After {dayLabel(step.days)} without a reply
      </p>
      <p className="whitespace-pre-wrap break-words">{shown.text || "Write a follow-up to continue."}</p>
      {!!shown.missing.length && <p className="text-xs text-amber-700 dark:text-amber-300">Cannot send · {shown.missing.join(", ")}</p>}
    </div>;
  })}</>;
}

export function OutreachComposer({ campaign, scope, current, category, audienceLabel, senders, request, onUpdate, onRunning, onClose }: {
  campaign: Outreach; scope: Recipient[]; current?: Recipient; category: string[]; senders: Sender[];
  audienceLabel: string; onRunning: (value: boolean) => void;
  request: (body?: unknown) => Promise<Snapshot | { recipient: Recipient; revision: number }>;
  onUpdate: (snapshot: Snapshot) => void; onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const editor = useRef<HTMLTextAreaElement>(null);
  const stopped = useRef(false);
  const [draft, setDraft] = useState(campaign.draft);
  const [steps, setSteps] = useState<FollowUp[]>(campaign.followUps ?? []);
  const stepEditors = useRef<(HTMLTextAreaElement | null)[]>([]);
  const addButton = useRef<HTMLButtonElement>(null);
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
  const [batch, setBatch] = useState<Recipient[]>([]);
  const finished = !!batch.length && !progress;
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const busy = saving || !!progress;
  const changed = draft !== campaign.draft || JSON.stringify(steps) !== JSON.stringify(campaign.followUps ?? []);
  const ready = scope.filter(r => r.stage === "ready");
  const queue = ready.filter(r => readyFor(r, draft, category, steps));
  // A Ready-only view shrinks during sending. Keep the reviewed rows and order visible.
  const stages = new Map(campaign.recipients.map(r => [r.phone, r.stage]));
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
    dialog.current?.scrollTo(0, 0);
  }, [review, matching]);
  useEffect(() => {
    if (!progress && !changed) return;
    function warn(event: BeforeUnloadEvent) { event.preventDefault(); event.returnValue = true; }
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [progress, changed]);

  function close() {
    if (!busy && (!changed || window.confirm("Discard unsaved changes to these messages?"))) onClose();
  }
  function editSteps(value: FollowUp[]) {
    setSteps(value); setNotice(""); setError(""); setConfirmed(false);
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
      const saved = await request({ action: "draft", draft, followUps: steps, revision: campaign.revision });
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
    setBatch(queue); onRunning(true);
    setError(""); setNotice(""); setConfirmed(false);
    let state = campaign;
    let sent = 0;
    try {
      for (const recipient of queue) {
        if (stopped.current) break;
        setProgress(`${sent + 1} of ${queue.length} · ${recipient.people[0].name}`);
        const result = await request({ action: "send", revision: state.revision, confirmed: true, accountId: account,
          phone: recipient.phone, category: category.length ? category : undefined, message: preview(state.draft, recipient, category).text,
          followUps: personalizedSteps(steps, recipient, category) });
        if (!("recipient" in result)) throw new Error("Refresh and check delivery.");
        if (result.revision !== state.revision + 2) {
          throw new Error("The campaign changed during delivery. Check the latest status before continuing.");
        }
        state = { ...state, revision: result.revision, recipients: state.recipients.map(r =>
          r.phone === recipient.phone ? result.recipient : r) };
        onUpdate({ campaign: state, senders });
        if (result.recipient.stage !== "sent") throw new Error("Check the last contact and its conversation before continuing.");
        sent++;
      }
      setNotice(`${stopped.current && sent < queue.length ? "Stopped. " : ""}${sent} of ${queue.length} messages sent.`);
    } catch (e) {
      // Reconcile a lost response without reissuing the send.
      const latest = await request().catch(() => null);
      if (latest && "campaign" in latest) onUpdate(latest);
      setError(`Stopped after ${sent} confirmed sends. ${(e as Error).message} Refresh before trying again.`);
    } finally { setProgress(""); onRunning(false); }
  }

  return <dialog ref={dialog} aria-labelledby="outreach-draft" onCancel={e => { e.preventDefault(); close(); }}
    className="m-auto max-h-[90dvh] w-[calc(100%-2rem)] max-w-2xl overflow-y-auto rounded-2xl bg-white p-0 text-slate-900 shadow-xl backdrop:bg-black/40 dark:bg-neutral-900 dark:text-white [&_button:active]:scale-[.98] [&_button:disabled]:cursor-not-allowed [&_button:disabled]:opacity-50">
    <div className="flex items-center justify-between gap-4 border-b border-slate-200 p-5 dark:border-neutral-800">
      <div className="min-w-0"><h2 className="text-lg font-semibold" id="outreach-draft">{matching ? "Match opt-ins" : finished ? "Outreach results" : progress ? "Sending messages" : review ? "Review recipients" : "WhatsApp sequence"}</h2>
        <p className={`break-words ${muted}`}>{campaign.name} · {audienceLabel && `${audienceLabel} · `}{batch.length ? `${batch.length} reviewed` : `${scope.length} in this view`}</p></div>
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
          <select className={field} disabled={busy || finished} value={account} onChange={e => { setAccount(e.target.value); setConfirmed(false); }}>
            {senders.map((s, i) => <option key={s.id} value={s.id}>{s.label || `WhatsApp account ${i + 1}`}</option>)}
          </select>
        </label>
        {!!steps.length && !finished && <p className={muted}>Send the first message now. Follow-ups run automatically after each confirmed send and stop on a reply or a manual message in the same chat.</p>}
        <div className="max-h-[40dvh] divide-y divide-slate-200 overflow-y-auto dark:divide-neutral-800">
          {(batch.length ? batch : queue).map(r => <div key={r.phone} className="space-y-1 py-3 text-sm">
            <div className="flex flex-wrap items-center justify-between gap-1">
              <span><strong>{r.people[0].name}</strong> <span className={muted}>{r.phone}</span></span>
              <span className="rounded-md bg-slate-100 px-2 py-1 text-xs font-medium dark:bg-neutral-800" aria-live="polite">
                {stageNames[stages.get(r.phone) ?? r.stage]}
              </span>
            </div>
            <p className="whitespace-pre-wrap break-words">{preview(draft, r, category).text}</p>
            <StepPreview steps={steps} recipient={r} category={category} />
          </div>)}
        </div>
        {finished ? null : progress ? <p className="break-words" role="status">{progress} · Keep this page open.</p> :
          <label className="flex items-start gap-2 text-sm">
            <input type="checkbox" className="mt-1" checked={confirmed} onChange={e => setConfirmed(e.target.checked)} />
            <span>I reviewed these messages{steps.length ? " and authorize the scheduled follow-ups" : ""}. I confirm that {queue.length === 1 ? "this recipient" : `all ${queue.length} recipients`} opted in to WhatsApp marketing.</span>
          </label>}
      </> : <>
        <label className="block text-sm font-medium">Step 1 · Send now
          <textarea ref={editor} rows={5} value={draft} disabled={busy} maxLength={4096}
            onChange={e => { setDraft(e.target.value); setNotice(""); }} className={field}
            placeholder="Write your message and include a way to opt out." />
        </label>
        <div className="flex flex-wrap gap-2">
          {["firstName", "name", "company", "website", "email"].map(token => <button key={token} type="button"
            aria-label={`Insert ${token}`} className="rounded-md bg-slate-100 px-2 py-1 font-mono text-xs hover:bg-slate-200 dark:bg-neutral-800 dark:hover:bg-neutral-700"
            disabled={busy} onClick={() => insert(token)}>{`{{${token}}}`}</button>)}
        </div>
        {steps.map((step, i) => <fieldset key={i} disabled={busy} className="min-w-0 space-y-2 border-l-2 border-accent pl-3 text-sm">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <label className="flex flex-wrap items-center gap-2 font-medium">
              Step {i + 2} · No reply after
              <select className="rounded-lg border border-slate-200 bg-white p-2 focus-visible:outline-accent dark:border-neutral-700 dark:bg-neutral-900"
                value={step.days} onChange={e => editSteps(steps.map((s, n) => n === i ? { ...s, days: Number(e.target.value) } : s))}>
                {Array.from({ length: 14 }, (_, i) => i + 1).map(d => <option key={d} value={d}>{dayLabel(d)}</option>)}
              </select>
            </label>
            <button type="button" aria-label={`Remove step ${i + 2}`} className="rounded text-xs underline underline-offset-2 hover:text-accent focus-visible:outline-accent"
              onClick={() => { editSteps(steps.filter((_, n) => i !== n)); requestAnimationFrame(() => addButton.current?.focus()); }}>Remove</button>
          </div>
          <textarea rows={3} aria-label={`Follow-up ${i + 1} message`} className={field} value={step.text} maxLength={4096}
            ref={el => { stepEditors.current[i] = el; }}
            onChange={e => editSteps(steps.map((s, n) => n === i ? { ...s, text: e.target.value } : s))} />
          {!step.text.trim() && <p role="alert">Write a message or remove this step.</p>}
        </fieldset>)}
        <div className="space-y-2">
          {steps.length < suggestions.length && <button className={secondary} type="button" ref={addButton} disabled={busy}
            onClick={() => {
              editSteps([...steps, suggestions[steps.length]]);
              requestAnimationFrame(() => stepEditors.current[steps.length]?.select());
            }}>Add follow-up</button>}
          <p className={muted}>{steps.length
            ? "Each wait starts after the previous send is confirmed. A reply or manual message in the chat stops the sequence. Keep the app and WhatsApp sync running. Edits apply only to new sends."
            : "Optional · Follow up automatically if there’s no reply."}</p>
        </div>
        {example && message && <div className="rounded-xl bg-slate-50 p-4 dark:bg-neutral-950">
          <label className="block text-sm font-medium">Personalized preview
            <select className={field} value={example.phone} onChange={e => setSample(e.target.value)}>
              {samples.map(r => <option key={r.phone} value={r.phone}>{r.people[0].name} · {r.phone}</option>)}
            </select>
          </label>
          <p className="mt-4 whitespace-pre-wrap break-words text-sm">{message.text || "Your message will appear here."}</p>
          {message.missing.length > 0 && <p className="mt-2 text-xs text-amber-700 dark:text-amber-300">Cannot send · {message.missing.join(", ")}</p>}
          <StepPreview steps={steps} recipient={example} category={category} />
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
        finished ? <button className={primary} onClick={onClose}>Done</button> : review ? <>
          <button className={secondary} onClick={() => { setReview(false); setConfirmed(false); }}>Back</button>
          <button className={primary} disabled={!account || !confirmed || !queue.length} onClick={launch}><SendIcon className="h-4 w-4" />{steps.length ? "Start sequence for" : "Send to"} {queue.length}</button>
        </> : <>
          <button className={secondary} disabled={!changed || busy || steps.some(s => !s.text.trim())} onClick={save}>{saving ? "Saving…" : "Save draft"}</button>
          <button className={primary} disabled={busy || changed || !queue.length || !account || !!error}
            onClick={() => { setReview(true); setNotice(""); }}>Review {queue.length} {queue.length === 1 ? "recipient" : "recipients"}</button>
        </>}
    </div>
  </dialog>;
}
