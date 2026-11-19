import { NextResponse, type NextRequest } from "next/server";
import { SESSION_COOKIE, isCronAuthValid, isSessionValid, unauthorized } from "@/lib/auth";

// /api/upstox/notify is called by Upstox itself; it verifies the token with Upstox before saving.
const PUBLIC_PATHS = new Set(["/login", "/api/login", "/api/upstox/notify"]);
const CRON_PATHS = new Set(["/api/check", "/api/upstox/request"]);

// Sends signed-out visitors to the login page; API calls get a 401.
// The scheduled job may call /api/check and /api/upstox/request with its bearer token instead.
export function proxy(request: NextRequest) {
  const { pathname, search } = request.nextUrl;
  if (PUBLIC_PATHS.has(pathname)) return NextResponse.next();

  if (CRON_PATHS.has(pathname) && isCronAuthValid(request.headers.get("authorization"))) {
    return NextResponse.next();
  }
  if (isSessionValid(request.cookies.get(SESSION_COOKIE)?.value)) return NextResponse.next();

  if (pathname.startsWith("/api/")) return unauthorized();

  const login = new URL("/login", request.url);
  if (pathname !== "/") login.searchParams.set("next", pathname + search);
  return NextResponse.redirect(login);
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"],
};
