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

export function TypingIndicator({ chat, children, live = false }: {
  chat: ConversationDTO; children: ReactNode; live?: boolean;
}) {
  const key = typingKey(chat.account?.id || "", chat.externalId || "");
  const label = useSyncExternalStore(subscribeTyping, () => typingLabel(key, chat.isGroup), () => "");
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
