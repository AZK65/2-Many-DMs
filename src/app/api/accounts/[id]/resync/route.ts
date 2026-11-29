import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { getCurrentUser, clientIp } from "@/lib/currentUser";
import { sameSetupOrigin } from "@/lib/setup-origin";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

async function resync(req: NextRequest, { params }: { params: { id: string } }) {
  if (!sameSetupOrigin(req)) return NextResponse.json({ error: "Open Connections in your app to resync." }, { status: 403 });
  const user = await getCurrentUser(clientIp(req));
  const account = await prisma.account.findFirst({ where: { id: params.id, userId: user.id }, select: { id: true } });
  if (!account) return NextResponse.json({ error: "Account not found." }, { status: 404 });
  try {
    const url = new URL("/accounts/resync", process.env.SYNC_CONTROL_URL || "http://localhost:4001");
    url.searchParams.set("accountId", account.id);
    const response = await fetch(url, { method: req.method, cache: "no-store", signal: AbortSignal.timeout(5000) });
    const data = await response.json().catch(() => null);
    if (!data) throw new Error("Resync endpoint unavailable");
    return NextResponse.json(data, { status: response.status });
  } catch {
    return NextResponse.json({ error: "The sync service did not answer. Check Connections before trying again." }, { status: 503 });
  }
}
export const POST = resync;
export const GET = resync;
