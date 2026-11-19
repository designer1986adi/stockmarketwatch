import { NextResponse } from "next/server";
import { isAuthorized, unauthorized } from "@/lib/auth";
import { saveUpstoxToken } from "@/lib/upstox";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Backup: paste a token generated on the Upstox developer dashboard.
export async function POST(req: Request) {
  if (!isAuthorized(req)) return unauthorized();
  const { token } = (await req.json().catch(() => ({}))) as { token?: string };
  if (!token?.trim()) return NextResponse.json({ error: "Paste the access token" }, { status: 400 });
  try {
    const r = await saveUpstoxToken(token.trim());
    return NextResponse.json({ ok: true, ...r });
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : String(e) }, { status: 400 });
  }
}
