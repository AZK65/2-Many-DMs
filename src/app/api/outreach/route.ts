import { NextRequest, NextResponse } from "next/server";
import { Prisma } from "@prisma/client";
import { prisma, prismaReady } from "@/lib/db";
import { getCurrentUser } from "@/lib/currentUser";
import { change, OutreachError, outreachStore, waitForReceipt } from "@/lib/outreach-store";
import { sameSetupOrigin } from "@/lib/setup-origin";
import { outreachChats, relatedChats, syncOutreachNames } from "@/lib/whatsapp-peers";
import { runFollowUps } from "@/lib/outreach-follow-ups";
import type { OutreachReceipts, OutreachReplies, Recipient } from "@/lib/outreach";
import { MEDIA_LABEL, type MediaType } from "@/lib/types";
import { POST as openDirectChat } from "../conversations/start/route";
import { POST as sendMessage } from "../conversations/[id]/messages/route";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

function response(data: unknown, status = 200) {
  return NextResponse.json(data, { status, headers: { "Cache-Control": "private, no-store" } });
}
async function workspace() {
  await prismaReady;
  const user = await getCurrentUser();
  const senders = await prisma.account.findMany({
    where: { userId: user.id, platform: "whatsapp", status: "connected" },
    select: { id: true, label: true },
  });
  return { store: outreachStore(user.id), senders, userId: user.id };
}

// Start from the exact outbound message. Earlier conversations with the same
// person and outbound follow-ups must neither create nor erase a reply.
async function campaignReplies(recipients: Recipient[], userId: string) {
  const sent = recipients.filter(r => r.stage === "sent" && r.attempt?.conversationId);
  const replies: OutreachReplies = {};
  const receipts: OutreachReceipts = {};
  // Each attempt may span a phone thread and a verified linked-ID thread.
  for (let i = 0; i < sent.length; i += 120) {
    const chats = await outreachChats(prisma, userId, sent.slice(i, i + 120));
    if (!chats.length) continue;
    const aliases = await relatedChats(prisma, chats.map(c => c.chat));
    const targets = chats.flatMap(({ id, chat }) => [chat, ...(aliases.get(chat.id) ?? [])]
      .map(peer => Prisma.sql`(${id}, ${peer.id})`));
    const attempts = new Map(chats.map(c => [c.id, c.item.attempt!]));
    const rows = await prisma.$queryRaw<{
      id: string; conversationId: string; accountId: string; createdAt: Date | null; preview: string; mediaType: MediaType | null;
      receipt: string | null;
    }[]>`
      WITH targets(attempt, thread) AS (VALUES ${Prisma.join(targets)})
      SELECT sent.id, sent.conversationId, c.accountId, reply.createdAt, receipt.value AS receipt,
             substr(reply.body, 1, 160) AS preview, reply.mediaType
      FROM Message sent
      JOIN Conversation c ON c.id = sent.conversationId
      JOIN Account a ON a.id = c.accountId
      JOIN Contact t ON t.id = c.contactId
      LEFT JOIN PeerReceipt receipt ON receipt.accountId = c.accountId AND receipt.chat = c.externalId
        AND receipt.key = sent.externalKey AND sent.deletedAt IS NULL
      LEFT JOIN Message reply ON reply.id = (
        SELECT m.id FROM Message m
        WHERE m.conversationId IN (SELECT thread FROM targets WHERE attempt = sent.id)
          AND m.createdAt > sent.createdAt
          AND m.direction = 'in' AND m.deletedAt IS NULL
        ORDER BY m.createdAt DESC, m.rowid DESC LIMIT 1
      )
      WHERE sent.id IN (SELECT attempt FROM targets) AND sent.direction = 'out'
        AND a.userId = ${userId} AND a.platform = 'whatsapp' AND c.platform = 'whatsapp' AND t.isGroup = 0
    `;
    for (const row of rows) {
      const attempt = attempts.get(row.id);
      if (attempt?.conversationId !== row.conversationId || attempt.accountId !== row.accountId) continue;
      if (row.receipt === "seen" || row.receipt === "delivered") receipts[row.id] = row.receipt;
      if (!row.createdAt) continue;
      replies[row.id] = {
        at: row.createdAt.toISOString(),
        preview: row.preview.trim() || (row.mediaType && MEDIA_LABEL[row.mediaType]) || "Message",
      };
    }
  }
  return { replies, receipts };
}

export async function GET(req: NextRequest) {
  const { store, senders, userId } = await workspace();
  const campaign = store.read();
  if (req.nextUrl.searchParams.has("activity") || req.nextUrl.searchParams.has("replies")) {
    const activity = await campaignReplies(campaign?.recipients ?? [], userId);
    return response(req.nextUrl.searchParams.has("activity") ? activity : activity.replies);
  }
  const conversationId = req.nextUrl.searchParams.get("conversation");
  if (!conversationId && campaign && req.nextUrl.searchParams.get("revision") === String(campaign.revision)) {
    return new NextResponse(null, { status: 204, headers: { "Cache-Control": "private, no-store" } });
  }
  if (conversationId) {
    if (!campaign) return response(null);
    const chat = await prisma.conversation.findFirst({
      where: { id: conversationId, platform: "whatsapp", account: { userId }, contact: { isGroup: false } },
      select: { id: true, platform: true, accountId: true, externalId: true, contact: { select: { phone: true, isGroup: true } } },
    });
    if (!chat) return response(null);
    const digits = chat.externalId?.match(/^(\d{7,15})@(c\.us|s\.whatsapp\.net)$/)?.[1];
    const number = digits ? "+" + digits : chat.contact.phone;
    let index = campaign.recipients.findIndex(r => r.attempt?.conversationId === conversationId);
    if (index < 0) {
      const linked = (await relatedChats(prisma, [chat])).get(chat.id);
      index = campaign.recipients.findIndex(r => r.attempt?.accountId === chat.accountId &&
        linked?.some(peer => peer.id === r.attempt?.conversationId));
    }
    if (index < 0) index = campaign.recipients.findIndex(r => r.phone === number);
    return response(index < 0 ? null : { name: campaign.name, index, people: campaign.recipients[index].people });
  }
  return response({ campaign, senders });
}

function internal(req: Request, body: unknown) {
  return new NextRequest(req.url, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
}

async function deliver(req: Request, conversationId: string, id: string, body: string) {
  await sendMessage(internal(req, { body, clientMessageId: id }), { params: { id: conversationId } });
  return waitForReceipt(() => prisma.message.findFirst({
    where: { id, conversationId, direction: "out" }, select: { deliveryStatus: true, externalKey: true },
  }));
}

async function inspectChat(item: Recipient, userId: string) {
  const attempt = item.attempt;
  if (!attempt?.conversationId || !attempt.externalId || !item.permission?.source || item.hold || item.stage !== "sent") return "stopped";
  const previous = item.sequence!.steps[item.sequence!.index - 1];
  const chat = await prisma.conversation.findFirst({
    where: { id: attempt.conversationId, externalId: attempt.externalId, accountId: attempt.accountId,
      account: { userId, platform: "whatsapp" }, platform: "whatsapp", translationEnabled: false,
      contact: { isGroup: false }, archived: false, hidden: false, status: { not: "done" } },
    select: { id: true, platform: true, externalId: true, accountId: true, contact: { select: { isGroup: true } }, account: { select: { status: true } } },
  });
  if (!chat) return "stopped";
  const linked = (await relatedChats(prisma, [chat], true)).get(chat.id) ?? [];
  const threads = { in: [chat.id, ...linked.map(c => c.id)] };
  const since = new Date(Math.floor(Date.parse(attempt.at) / 1000) * 1000);
  const reply = await prisma.message.findFirst({
    where: { conversationId: threads, direction: "in", createdAt: { gte: since } },
    select: { id: true },
  });
  if (reply) return "replied";
  const last = await prisma.message.findFirst({
    where: { conversationId: threads }, orderBy: { createdAt: "desc" },
    select: { id: true, direction: true, deliveryStatus: true, deletedAt: true, body: true, externalKey: true },
  });
  if (last?.direction === "in") return "replied";
  if (!last || last.id !== (previous?.id ?? attempt.id) || last.direction !== "out" || last.deliveryStatus !== "sent"
      || !last.externalKey || last.deletedAt || last.body !== (previous?.text ?? attempt.text)) return "stopped";
  return chat.account?.status === "connected" ? "clear" : "offline";
}

async function processFollowUps(req: NextRequest) {
  const { store, userId } = await workspace();
  await runFollowUps(store, async item => {
    if (item.sequence!.status === "sending") {
      const status = await fetch((process.env.SYNC_CONTROL_URL || "http://localhost:4001") + "/health",
        { cache: "no-store", signal: AbortSignal.timeout(5000) }).then(res => res.json());
      if (!status.ok || !status.initialized || !status.connectors?.some((c: { accountId: string; state: string }) =>
        c.accountId === item.attempt?.accountId && c.state === "ready")) return "offline";
    }
    return inspectChat(item, userId);
  }, (item, id, body) => deliver(req, item.attempt!.conversationId!, id, body));
  return response({ ok: true });
}

export async function POST(req: NextRequest) {
  if (req.headers.get("x-outreach-tick") === "1") {
    if (req.headers.has("origin") || req.headers.has("sec-fetch-site") ||
        !/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(req.headers.get("host") || "")) {
      return response({ error: "Local worker required." }, 403);
    }
    return processFollowUps(req);
  }
  if (!sameSetupOrigin(req) || !req.headers.get("content-type")?.startsWith("application/json")) {
    return response({ error: "Use the outreach page in your workspace." }, 403);
  }
  const result = change.safeParse(await req.json().catch(() => null));
  if (!result.success) return response({ error: "Check the campaign details, website addresses and phone numbers." }, 400);
  const cmd = result.data;
  const { store, senders, userId } = await workspace();
  try {
    if (cmd.action !== "send") return response({ campaign: store.apply(cmd), senders });
    if (!senders.some(sender => sender.id === cmd.accountId)) return response({ error: "Reconnect WhatsApp before sending." }, 409);
    const claimed = store.apply(cmd);
    const attempt = claimed.recipients.find(r => r.phone === cmd.phone)!.attempt!;
    let delivery: "sent" | "failed" | "unconfirmed" = "failed";
    let conversationId: string | undefined;
    let externalId: string | undefined;
    try {
      const opened = await openDirectChat(internal(req, {
        platform: "whatsapp", accountId: cmd.accountId, target: cmd.phone,
      }));
      const chat = await opened.json();
      if (opened.ok && typeof chat.conversationId === "string") {
        conversationId = chat.conversationId;
        // The campaign must deliver exactly what was previewed. Never use a
        // group, an offline placeholder or a chat that auto-translates text.
        const direct = await prisma.conversation.findFirst({
          where: { id: chat.conversationId, accountId: cmd.accountId, platform: "whatsapp",
            contact: { isGroup: false }, translationEnabled: false },
          select: { externalId: true },
        });
        if (direct?.externalId && /@(c\.us|s\.whatsapp\.net|lid)$/.test(direct.externalId)) {
          delivery = "unconfirmed";
          externalId = direct.externalId;
          delivery = await deliver(req, chat.conversationId, attempt.id, attempt.text);
        }
      }
    } catch { /* A lost response after dispatch stays unconfirmed. Never retry it here. */ }
    const campaign = store.finish(cmd.phone, attempt.id, delivery, conversationId, externalId);
    const recipient = campaign.recipients.find(r => r.phone === cmd.phone)!;
    if (delivery === "sent") await syncOutreachNames(prisma, userId, [recipient]).catch(() =>
      console.warn("[outreach] Could not sync contact name. Send status unchanged."));
    return response({ revision: campaign.revision, recipient });
  } catch (error) {
    return response({ error: error instanceof OutreachError ? error.message : "Could not save the campaign. Refresh to check its status." }, 409);
  }
}
