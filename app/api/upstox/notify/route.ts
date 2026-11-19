import { NextResponse } from "next/server";
import { saveUpstoxToken } from "@/lib/upstox";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Upstox posts the access token here after you approve the morning request.
// Public (Upstox can't log in), so the token is verified with Upstox before saving.
export async function POST(req: Request) {
  const body = (await req.json().catch(() => ({}))) as {
    client_id?: string;
    access_token?: string;
    expires_at?: string | number;
    message_type?: string;
  };
  if (!body.access_token || body.client_id !== process.env.UPSTOX_API_KEY) {
    return NextResponse.json({ ok: false }, { status: 400 });
  }
  try {
    await saveUpstoxToken(body.access_token, body.expires_at);
    return NextResponse.json({ ok: true });
  } catch {
    return NextResponse.json({ ok: false }, { status: 400 });
  }
}
