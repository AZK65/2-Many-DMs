"use client";

import { useEffect, useState } from "react";
import type { ConversationDTO, SnippetDTO } from "@/lib/types";
import { ChatThread } from "./ChatThread";
import { SnippetsModal } from "./SnippetsModal";

// Mount only for an explicit open. ChatThread uses the inbox's normal read and
// delivery behavior, so highlighting the first contact must never mount it.
export default function OutreachThread({ id, accountId, onContact }: {
  id: string; accountId: string; onContact: () => void;
}) {
  const [chat, setChat] = useState<ConversationDTO>();
  const [snippets, setSnippets] = useState<SnippetDTO[]>([]);
  const [manage, setManage] = useState(false);
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    const options = { signal: controller.signal, cache: "no-store" } as const;
    const query = new URLSearchParams({ direct: id, account: accountId });
    setFailed(false);
    fetch("/api/conversations?" + query, options).then(async response => {
      const chats: ConversationDTO[] = response.ok ? await response.json() : [];
      if (controller.signal.aborted) return;
      const match = chats.find(c => c.id === id && c.account?.id === accountId && c.platform === "whatsapp" && !c.isGroup);
      if (match) setChat(match);
      else setFailed(true);
    }).catch(() => { if (!controller.signal.aborted) setFailed(true); });
    fetch("/api/snippets", options).then(async response => {
      const data = response.ok && await response.json();
      if (!controller.signal.aborted && Array.isArray(data)) setSnippets(data);
    }).catch(() => { /* Snippets are optional. */ });
    return () => controller.abort();
  }, [id, accountId, retry]);

  if (failed) return <div className="p-6 text-sm" role="alert">
    <p>Couldn’t open this WhatsApp conversation.</p>
    <button className="mt-3 rounded font-medium underline hover:opacity-80 active:opacity-60" onClick={() => setRetry(n => n + 1)}>Try again</button>
  </div>;
  if (!chat) return <p className="p-6 text-sm" role="status">Opening conversation…</p>;
  return <>
    <ChatThread key={chat.id} conversation={chat} multiViewCompact onOpenContact={onContact}
      onSent={preview => setChat({ ...chat, lastMessage: preview, lastDirection: "out" })}
      snippets={snippets} onManageSnippets={() => setManage(true)} />
    {manage && <SnippetsModal snippets={snippets} onChange={setSnippets} onClose={() => setManage(false)} />}
  </>;
}
