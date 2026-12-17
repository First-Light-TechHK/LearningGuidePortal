import { readLoginDeviceLabels } from "@/lib/loginDeviceLabels";
import { loginDeviceFromRequest } from "@/services/loginDevice";
import { safeReturnTo, secureAuthCookie } from "@/services/runtimeConfig";
import { randomUUID } from "crypto";
import { NextResponse } from "next/server";
import { PasswordValidationError } from "@/lib/passwordValidation";
import { createSession, issueEmailVerificationToken, prepareVerificationEmail, publicUser, registerUserAttempt, verifyEmailToken } from "@/services/productStore";
import { SESSION_COOKIE, SESSION_MAX_AGE } from "@/services/productAuth";
import { EmailDeliveryError, emailDeliveryConfigured, sendVerificationEmail } from "@/services/emailService";
import { emailVerificationRequired, publicAppOrigin } from "@/services/runtimeConfig";
import { RegistrationConsentError, type RegistrationRequest } from "@/contracts/registration";
import { assertRegistrationConsent } from "@/services/registrationConsent";

export async function POST(request: Request) {
  const requestId = randomUUID();
  try {
    const body = await request.json() as RegistrationRequest;
    assertRegistrationConsent(body.termsAccepted);
    const verificationRequired = emailVerificationRequired();
    if (verificationRequired && !emailDeliveryConfigured()) return NextResponse.json({ ok: false, code: "EMAIL_DELIVERY_NOT_CONFIGURED", requestId }, { status: 503 });
    const { user, created } = await registerUserAttempt({ email: body.email || "", password: body.password === undefined ? "" : body.password, nickname: body.nickname, locale: body.locale });
    const locale = body.locale === "zh-CN" ? "zh-CN" : "en-GB";
    const destination = safeReturnTo(typeof body.returnTo === "string" ? body.returnTo : undefined, `/${locale}/portal`);
    const deliverVerification = async () => {
      const deliver = await prepareVerificationEmail(user.id, user.email);
      await deliver(async verificationToken => {
        const verificationUrl = `${publicAppOrigin(request)}/${locale}/portal/verify-email?token=${encodeURIComponent(verificationToken)}&returnTo=${encodeURIComponent(destination)}`;
        await sendVerificationEmail({ to: user.email, url: verificationUrl, locale });
      });
    };
    if (!created) {
      if (user.status === "active" && user.emailVerifiedAt) return NextResponse.json({ ok: true, data: { existingActiveEmail: true, email: user.email }, requestId });
      // A duplicate registration must not reissue the creator's token, grant a
      // session, or act as an implicit resend (AUTH-05). Learners who lost the
      // first mail use POST /api/auth/resend-verification.
      return NextResponse.json({ ok: true, data: { verificationRequired: true }, requestId });
    }
    if (verificationRequired) {
      try { await deliverVerification(); }
      catch (error) {
        // The account exists, so do not claim the registration failed; tell the
        // caller that only the mail is missing and let them retry.
        if (error instanceof EmailDeliveryError) return NextResponse.json({ ok: false, code: "EMAIL_DELIVERY_FAILED", requestId }, { status: 503 });
        throw error;
      }
      return NextResponse.json({ ok: true, data: { user: publicUser(user), verificationRequired: true }, requestId });
    }
    const verificationToken = await issueEmailVerificationToken(user.id, true);
    const activatedUser = await verifyEmailToken(verificationToken);
    const session = await createSession(user.id, {
      device: loginDeviceFromRequest(request),
      browserDevice: readLoginDeviceLabels(body.browserDevice),
    });
    const response = NextResponse.json({ ok: true, data: { user: publicUser(activatedUser), verificationRequired: false }, requestId });
    response.cookies.set(SESSION_COOKIE, session.token, { httpOnly: true, sameSite: "lax", secure: secureAuthCookie(request), path: "/", maxAge: SESSION_MAX_AGE });
    return response;
  } catch (error) {
    if (error instanceof RegistrationConsentError || error instanceof PasswordValidationError) return NextResponse.json({ ok: false, code: error.code, requestId }, { status: 400 });
    const message = error instanceof Error ? error.message : "";
    const tooSoon = message.includes("wait before requesting");
    return NextResponse.json({ ok: false, code: tooSoon ? "VERIFICATION_RATE_LIMITED" : "REGISTRATION_FAILED", requestId }, { status: tooSoon ? 429 : 400 });
  }
}
