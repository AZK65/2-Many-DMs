// Connection health and message coverage are deliberately separate. A socket
// being ready does not establish that a conversation's history is complete.
export type ChatSyncIssue = {
  externalId: string;
  state: "queued" | "blocked";
  phase?: "recent" | "older";
  retryAt?: number;
};

export type SyncHealth = {
  xNativeReplies?: boolean;
  requests?: { lastSignalAt?: number; lastCheckedAt?: number; retryAt?: number; error?: string; total?: number; restoring?: boolean };
  lastCheckedAt?: number;
  lastMessageAt?: number;
  pendingChats: number;
  blockedChats: number;
  retryAt?: number;
  retryReason?: "network" | "page_load" | "rate_limited";
  chats?: ChatSyncIssue[];
  history?: {
    recentReady: number;
    recentPending: number;
    olderPending: number;
    completed: number;
    discovering: boolean;
    pagesFetched: number;
    lastProgressAt?: number;
  };
};

export type SyncStatus = {
  platform: string;
  state: string;
  detail?: string;
  sync?: SyncHealth;
};

export function syncPauseMessage(health?: SyncHealth) {
  if (health?.retryReason === "network") return "The platform could not be reached. Sync will retry automatically; check your network or VPN if this continues. Saved messages remain available.";
  if (health?.retryReason === "page_load") return "The inbox could not finish loading. Sync will retry automatically. Saved messages remain available.";
  if (health?.retryReason === "rate_limited") return "The platform asked us to wait. Sync will retry automatically after its cooldown. Saved messages remain available.";
  return "Sync is waiting before another recovery attempt. Saved messages remain available.";
}

export function syncHealthView(status?: SyncStatus, now = Date.now()) {
  const health = status?.sync;
  const paused = Boolean(health?.retryAt && health.retryAt > now);
  if (!status || status.state === "disabled") return { label: "Status unavailable", tone: "attention", detail: "Message coverage could not be checked." } as const;
  if (paused) return { label: health?.retryReason === "network" ? "Connection interrupted" : "Sync paused", tone: "attention", detail: syncPauseMessage(health) } as const;
  if (status.state !== "ready") return { label: status.state === "qr" ? "Scan QR" : status.state === "starting" ? "Connecting" : status.detail?.toLowerCase().includes("reconnect") ? "Reconnect required" : "Connection interrupted", tone: "attention", detail: status.detail || "New messages may be delayed. Saved history remains available." } as const;
  if (health?.lastCheckedAt && now - health.lastCheckedAt > 15 * 60_000) return { label: "Checks delayed", tone: "attention", detail: "Connected, but the last successful inbox check is over 15 minutes old." } as const;
  if (health?.history) {
    const h = health.history;
    const pausedChats = health.blockedChats ? ` ${health.blockedChats} ${health.blockedChats === 1 ? "chat will" : "chats will"} retry automatically.` : "";
    if (h.recentPending) return { label: "Loading recent messages", tone: "progress", detail: `${h.recentReady} chats ready, ${h.recentPending} still to check. Recent messages load first; older history follows.${pausedChats}` } as const;
    if (h.olderPending || h.discovering) return { label: "Recent messages ready", tone: "progress", detail: `${h.recentReady} chats checked. ${h.olderPending ? `Older history is loading in ${h.olderPending} chats.` : "Checking for older chats."}${h.completed ? ` ${h.completed} fully restored.` : ""}${pausedChats}` } as const;
    return { label: "History restored", tone: "success", detail: `${h.completed} chats checked through the history X provided. Live messages stay connected.` } as const;
  }
  if (health?.pendingChats) return { label: "Repairing history", tone: "progress", detail: `${health.pendingChats} chats queued${health.blockedChats ? `; ${health.blockedChats} paused chats will retry automatically` : ""}. Live messages stay connected.` } as const;
  if (health?.blockedChats) return { label: "History needs attention", tone: "attention", detail: `${health.blockedChats} chats are waiting for a later retry. Live messages remain connected, and saved history is safe.` } as const;
  if (health?.lastCheckedAt) return { label: "Recent inbox checked", tone: "success", detail: "No known pending history checks. This does not guarantee all older messages or attachments are available." } as const;
  return { label: "Connected · history unverified", tone: "neutral", detail: "The connection is live; complete history has not been verified." } as const;
}

export function chatSyncIssue(externalId: string | null, health?: SyncHealth) {
  if (!externalId) return undefined;
  // Telegram checkpoints use peer kinds while Omni routes numeric IDs. Forum
  // topics share the parent channel's recovery state.
  const id = externalId.replace(/__t\d+$/, "");
  return health?.chats?.find(chat => chat.externalId === id);
}

export function chatHistoryView(externalId: string | null, previewOnly: boolean | undefined, health?: SyncHealth) {
  const issue = chatSyncIssue(externalId, health);
  if (previewOnly) return { label: "Recent messages pending", attention: true,
    detail: "The latest item is an inbox preview. Opening this chat prioritizes its full recent messages and sender details." };
  if (issue?.phase === "older") return { label: "Older history", attention: false,
    detail: issue.state === "blocked" ? "Recent messages are loaded. Older history is waiting for a retry; you can keep chatting." : "Recent messages are loaded. Older history is restoring in the background; you can keep chatting." };
  if (issue) return { label: issue.state === "blocked" ? "Recent check delayed" : "Checking messages", attention: true,
    detail: "Saved messages are available. The recent-message check has not finished yet; older history is separate." };
  return { label: "History", attention: false, detail: "" };
}

export function sourceChatUrl(conversation: { platform: string; externalId: string | null; inboxCategory: string; isGroup: boolean; contact: { handle: string } }) {
  const id = conversation.externalId;
  if (!id) return null;
  if (conversation.platform === "x" && /^[a-zA-Z0-9_-]+$/.test(id)) return `https://x.com/i/chat/${conversation.inboxCategory === "spam" ? "requests/" : ""}${id}`;
  if (conversation.platform === "telegram") return "https://web.telegram.org/";
  if (conversation.platform === "whatsapp") return "https://web.whatsapp.com/";
  return null;
}
