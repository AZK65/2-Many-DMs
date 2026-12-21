"use client";

import { useSyncExternalStore, type ReactNode } from "react";
import { motion, useReducedMotion } from "motion/react";
import type { ConversationDTO } from "@/lib/types";
import { subscribeTyping, typingKey, typingLabel } from "@/lib/live-typing";

function Dots() {
  const reduced = useReducedMotion();
  return (
    <span aria-hidden="true" className="inline-flex shrink-0 gap-0.5">
      {[0, 1, 2].map(i => (
        <motion.span key={i} className="h-1 w-1 rounded-full bg-current"
          animate={reduced ? { y: 0 } : { y: [0, -3, 0, 0] }}
          transition={reduced ? { duration: 0 } : { duration: 1, delay: i * 0.14, repeat: Infinity }} />
      ))}
    </span>
  );
}

function useTypingLabel(chat: ConversationDTO) {
  const key = typingKey(chat.account?.id || "", chat.externalId || "");
  return useSyncExternalStore(subscribeTyping, () => typingLabel(key, chat.isGroup), () => "");
}

// The header already announces this status. Keep the visual bubble out of
// the message list data so it never affects timestamps, unread counts or drafts.
export function TypingBubble({ chat }: { chat: ConversationDTO }) {
  const label = useTypingLabel(chat);
  if (!label) return null;
  // Keep the status visible even when a group member's name is very long.
  const suffix = " is typing";
  return (
    <div data-typing-bubble aria-hidden="true" className="mx-auto flex w-full max-w-4xl gap-3 pt-3">
      <span className="w-10 shrink-0" />
      <div title={label} className="flex min-w-0 items-center gap-2 rounded-2xl rounded-bl-md bg-slate-100 px-4 py-2 text-sm font-medium text-slate-600 dark:bg-[#1F1F1F] dark:text-neutral-300">
        <span className="flex shrink-0 text-accent"><Dots /></span>
        {label.endsWith(suffix) ? (
          <span className="flex min-w-0">
            <span className="truncate">{label.slice(0, -suffix.length)}</span>
            <span className="shrink-0 whitespace-pre">{suffix}</span>
          </span>
        ) : <span className="truncate">{label}</span>}
      </div>
    </div>
  );
}

export function TypingIndicator({ chat, children, live = false }: {
  chat: ConversationDTO; children: ReactNode; live?: boolean;
}) {
  const label = useTypingLabel(chat);
  return <>
    {live && <span className="sr-only" role="status">{label}</span>}
    {label ? (
      <span data-typing aria-hidden={live || undefined} title={label}
        className="inline-flex max-w-full items-center gap-1.5 align-bottom font-medium text-accent">
        <Dots />
        <span className="typing-detail truncate">{label}</span>
        {live && <span className="typing-short hidden">Typing</span>}
      </span>
    ) : children}
  </>;
}
