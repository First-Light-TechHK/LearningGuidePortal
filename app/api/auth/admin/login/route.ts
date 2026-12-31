import { loginDeviceFromRequest } from "@/services/loginDevice";
import { secureAuthCookie } from "@/services/runtimeConfig";
import { randomUUID } from "crypto";
import { NextResponse } from "next/server";
import { isAdminHost, requestOriginMatches } from "@/services/adminHost";
import { authenticateUser, createSession, publicUser } from "@/services/productStore";
import { canAuthorCourses } from "@/services/backofficeAccess";
import { ADMIN_SESSION_COOKIE, SESSION_MAX_AGE } from "@/services/productAuth";

export async function POST(request: Request) {
  const requestId = randomUUID();
  if (!isAdminHost(request)) return NextResponse.json({ ok: false, code: "NOT_FOUND", requestId }, { status: 404 });
  if (!requestOriginMatches(request)) return NextResponse.json({ ok: false, code: "RESTRICTED", requestId }, { status: 403 });
  try {
    const body = await request.json() as { email?: string; password?: string; rememberMe?: boolean };
    const user = await authenticateUser(body.email || "", body.password || "");
    if (!canAuthorCourses(user)) return NextResponse.json({ ok: false, code: "AUTHOR_REQUIRED", requestId }, { status: 403 });
    const session = await createSession(user.id, { passwordIdentity: user, device: loginDeviceFromRequest(request) });
    const response = NextResponse.json({ ok: true, data: { user: publicUser(user) }, requestId }, { headers: { "Cache-Control": "private, no-store", Vary: "Cookie" } });
    response.cookies.set(ADMIN_SESSION_COOKIE, session.token, { httpOnly: true, sameSite: "lax", secure: secureAuthCookie(request), path: "/", ...(body.rememberMe === true ? { maxAge: SESSION_MAX_AGE } : {}) });
    return response;
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    return NextResponse.json({ ok: false, code: message.startsWith("Verify") ? "EMAIL_NOT_VERIFIED" : "AUTHENTICATION_FAILED", requestId }, { status: message.startsWith("Verify") ? 403 : 401 });
  }
}
