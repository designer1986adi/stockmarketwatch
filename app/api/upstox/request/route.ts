import { NextResponse } from "next/server";
import { isAuthorized, unauthorized } from "@/lib/auth";
import { requestUpstoxToken, upstoxStatus } from "@/lib/upstox";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Sends you an Upstox approval request (WhatsApp / Upstox app).
// Called by the morning scheduled job (Bearer CRON_SECRET) or the button on the page.
export async function POST(req: Request) {
  if (!isAuthorized(req, { allowCron: true })) return unauthorized();
  const status = await upstoxStatus();
  if (status.configured && status.live && new URL(req.url).searchParams.get("force") !== "1") {
    return NextResponse.json({ ok: true, skipped: "Upstox is already connected for today" });
  }
  try {
    const r = await requestUpstoxToken();
    return NextResponse.json({ ok: true, ...r });
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : String(e) }, { status: 502 });
  }
}
