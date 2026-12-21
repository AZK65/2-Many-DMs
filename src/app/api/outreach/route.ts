import { NextRequest, NextResponse } from "next/server";
import { prisma, prismaReady } from "@/lib/db";
import { getCurrentUser } from "@/lib/currentUser";
import { change, OutreachError, outreachStore, waitForReceipt } from "@/lib/outreach-store";
import { sameSetupOrigin } from "@/lib/setup-origin";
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

export async function GET(req: NextRequest) {
  const { store, senders, userId } = await workspace();
  const campaign = store.read();
  const conversationId = req.nextUrl.searchParams.get("conversation");
  if (conversationId) {
    if (!campaign) return response(null);
    const chat = await prisma.conversation.findFirst({
      where: { id: conversationId, platform: "whatsapp", account: { userId }, contact: { isGroup: false } },
      select: { externalId: true, contact: { select: { phone: true } } },
    });
    if (!chat) return response(null);
    const digits = chat.externalId?.match(/^(\d{7,15})@(c\.us|s\.whatsapp\.net)$/)?.[1];
    const number = digits ? "+" + digits : chat.contact.phone;
    let index = campaign.recipients.findIndex(r => r.attempt?.conversationId === conversationId);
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

export async function POST(req: NextRequest) {
  if (!sameSetupOrigin(req) || !req.headers.get("content-type")?.startsWith("application/json")) {
    return response({ error: "Use the outreach page in your workspace." }, 403);
  }
  const result = change.safeParse(await req.json().catch(() => null));
  if (!result.success) return response({ error: "Check the campaign details, website addresses and phone numbers." }, 400);
  const cmd = result.data;
  const { store, senders } = await workspace();
  try {
    if (cmd.action !== "send") return response({ campaign: store.apply(cmd), senders });
    if (!senders.some(sender => sender.id === cmd.accountId)) return response({ error: "Reconnect WhatsApp before sending." }, 409);
    const claimed = store.apply(cmd);
    const attempt = claimed.recipients.find(r => r.phone === cmd.phone)!.attempt!;
    let delivery: "sent" | "failed" | "unconfirmed" = "failed";
    let conversationId: string | undefined;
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
          await sendMessage(internal(req, { body: attempt.text, clientMessageId: attempt.id }),
            { params: { id: chat.conversationId } });
          delivery = await waitForReceipt(() => prisma.message.findFirst({
            where: { id: attempt.id, conversationId: chat.conversationId, direction: "out" },
            select: { deliveryStatus: true, externalKey: true },
          }));
        }
      }
    } catch { /* A lost response after dispatch stays unconfirmed. Never retry it here. */ }
    const campaign = store.finish(cmd.phone, attempt.id, delivery, conversationId);
    return response({ revision: campaign.revision, recipient: campaign.recipients.find(r => r.phone === cmd.phone) });
  } catch (error) {
    return response({ error: error instanceof OutreachError ? error.message : "Could not save the campaign. Refresh to check its status." }, 409);
  }
}
