import { randomUUID } from "crypto";
import { NextResponse } from "next/server";
import { emailDeliveryConfigured, sendVerificationEmail } from "@/services/emailService";
import { getEmailAuthState, requestEmailVerification } from "@/services/productStore";
import { publicAppOrigin, safeReturnTo } from "@/services/runtimeConfig";

export async function POST(request: Request) {
  const requestId = randomUUID();
  try {
    if (!emailDeliveryConfigured()) {
      return NextResponse.json({ ok: false, code: "EMAIL_DELIVERY_NOT_CONFIGURED", requestId }, { status: 503 });
    }
    const body = await request.json() as { email?: string; locale?: "en-GB" | "zh-CN"; returnTo?: string };
    const locale = body.locale === "zh-CN" ? "zh-CN" : "en-GB";
    const destination = safeReturnTo(typeof body.returnTo === "string" ? body.returnTo : undefined, `/${locale}/portal`);
    const result = await requestEmailVerification(body.email || "");
    if (!result.accepted) return NextResponse.json({ ok: false, code: result.code === "daily_limit" ? "VERIFICATION_DAILY_LIMIT" : "VERIFICATION_RATE_LIMITED", data: { retryAfter: result.retryAfter }, requestId }, { status: 429 });
    if (!result.delivery) return NextResponse.json({ ok: true, data: { accepted: true, retryAfter: 0 }, requestId });
    const { email, send } = result.delivery;
    try {
      await send(token => {
        const url = new URL(`/${locale}/portal/verify-email`, publicAppOrigin(request));
        url.searchParams.set("token", token);
        url.searchParams.set("returnTo", destination);
        return sendVerificationEmail({ to: email, url: url.href, locale });
      });
    } catch {
      const { retryAfter } = await getEmailAuthState(email);
      return NextResponse.json({ ok: false, code: "EMAIL_DELIVERY_FAILED", data: { retryAfter }, requestId }, { status: 503 });
    }
    const { retryAfter } = await getEmailAuthState(email);
    return NextResponse.json({ ok: true, data: { accepted: true, retryAfter }, requestId });
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    const tooSoon = message.includes("wait before requesting");
    return NextResponse.json({ ok: false, code: tooSoon ? "VERIFICATION_RATE_LIMITED" : "EMAIL_DELIVERY_FAILED", requestId }, { status: tooSoon ? 429 : 400 });
  }
}
