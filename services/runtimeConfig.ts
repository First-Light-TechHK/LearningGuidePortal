import { subscriptionPrices } from "@/contracts/payment";

export function appEnvironment() {
  return (process.env.APP_ENV || process.env.NODE_ENV || "DEV").trim().toUpperCase();
}

export function isProductionEnvironment() {
  return ["PROD", "PPE/PROD", "PRODUCTION"].includes(appEnvironment());
}

export function isManagedEnvironment() {
  // SANDBOX is the customer-facing Course Sandbox (PRD v2.0 §3.1): an independent
  // deployment of the same code, so it gets the managed checks (/api/health DB+S3
  // dependency checks, HTTPS, session secret, email verification) instead of
  // local-development semantics.
  return ["SIT", "UAT", "SANDBOX", "PROD", "PPE/PROD", "PRODUCTION"].includes(appEnvironment());
}

export function localResetPreviewAllowed(request: Request) {
  const url = new URL(request.url);
  return appEnvironment() === "DEV" && process.env.STORAGE_BACKEND === "local"
    && url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
}

export function showAssessmentRequestReference(request: Request) {
  if (process.env.NODE_ENV !== "development" || process.env.LOCAL_ASSESSMENT_SHOW_REQUEST_ID !== "1") return false;
  const host = request.headers.get("host")?.toLowerCase();
  const origin = request.headers.get("origin");
  return Boolean(host && /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host)
    && (origin === `http://${host}` || origin === `https://${host}`));
}

export function secureAuthCookie(request: Request) {
  if (appEnvironment() !== "DEV") return true;
  const url = new URL(request.url);
  return !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname));
}

export function emailVerificationRequired() {
  if (isManagedEnvironment()) return true;
  return process.env.EMAIL_VERIFICATION_REQUIRED?.trim() !== "0";
}

export function paymentMode() {
  return (process.env.PAYMENT_MODE || "demo").trim().toLowerCase();
}

// A build's NODE_ENV=production does not identify a live deployment. Select
// live only from the deployment's explicit APP_ENV, never a Stripe payload.
export function stripePaymentMode(): "live" | "test" | null {
  const env = appEnvironment();
  if (["DEV", "SIT", "UAT", "SANDBOX"].includes(env)) return "test";
  if (process.env.APP_ENV?.trim() && isProductionEnvironment()) return "live";
  if (!process.env.APP_ENV && (env === "DEVELOPMENT" || env === "TEST")) return "test";
  return null;
}

export function stripeKeyMatchesMode(key: string) {
  const mode = stripePaymentMode();
  if (mode === "live") return process.env.STRIPE_SANDBOX !== "1" && /^(sk|rk)_live_.+/.test(key);
  return mode === "test" && key.startsWith("sk_test_");
}

export function backofficeOrderIntegrationEnabled() {
  return Boolean(process.env.PORTAL_ORDERS_TOKEN?.trim());
}

export function publicAppOrigin(request?: Request) {
  // Server redirects must use runtime configuration when one image is promoted across environments.
  const environment = process.env;
  const configured = environment.NEXT_PUBLIC_APP_URL?.trim();
  if (isManagedEnvironment()) {
    if (!configured) throw new Error("NEXT_PUBLIC_APP_URL is required in production.");
    let parsed: URL;
    try {
      parsed = new URL(configured);
    } catch {
      throw new Error("NEXT_PUBLIC_APP_URL must be a valid absolute URL.");
    }
    if (parsed.protocol !== "https:") throw new Error("NEXT_PUBLIC_APP_URL must use HTTPS in production.");
    return parsed.origin;
  }
  if (configured) {
    try {
      const parsed = new URL(configured);
      if (!["http:", "https:"].includes(parsed.protocol)) throw new Error();
      return parsed.origin;
    } catch {
      throw new Error("NEXT_PUBLIC_APP_URL must be a valid HTTP or HTTPS URL.");
    }
  }
  return appOrigin(request);
}

function hasEnv(name: string) {
  return Boolean(process.env[name]?.trim());
}

export function runtimeConfiguration() {
  const production = isManagedEnvironment();
  const socialLocal = appEnvironment() === "DEV" && process.env.LOCAL_SOCIAL_LOGIN !== "0";
  const google = hasEnv("GOOGLE_CLIENT_ID") && hasEnv("GOOGLE_CLIENT_SECRET");
  const wechat = hasEnv("WECHAT_APP_ID") && hasEnv("WECHAT_APP_SECRET");
  const stripeSecret = hasEnv("STRIPE_SECRET_KEY");
  const stripeWebhook = hasEnv("STRIPE_WEBHOOK_SECRET");
  const publicUrl = hasEnv("NEXT_PUBLIC_APP_URL");
  const persistentStorage = Boolean(process.env.DATABASE_URL?.trim() && process.env.DATA_S3_BUCKET?.trim()) && process.env.STORAGE_BACKEND !== "local";
  // Must mirror services/emailService.ts: the transport is SMTP-only. Treating
  // SES_FROM_EMAIL as a configured mailbox reported ready:true while no SMTP
  // credentials existed, so mail was silently dead behind a green health check.
  const email = hasEnv("SMTP_HOST") && hasEnv("SMTP_USER") && hasEnv("SMTP_PASS");
  const emailVerification = emailVerificationRequired();
  const openRouter = hasEnv("OPENROUTER_API_KEY");
  const sessionSecret = Boolean(process.env.SESSION_SECRET?.trim() && (process.env.SESSION_SECRET?.trim().length || 0) >= 32);
  const payment = paymentMode();
  // Read-only course projection status (Sandbox plan §4.5). This never gates
  // readiness: a temporarily unreachable Admin must not make App Runner kill Sandbox.
  const adminBaseConfigured = hasEnv("ADMIN_PORTAL_BASE_URL");
  const adminTokenConfigured = hasEnv("ADMIN_PORTAL_API_TOKEN");
  const adminCatalogueConfigured = adminBaseConfigured && adminTokenConfigured;
  const courseSource = (process.env.PORTAL_COURSE_SOURCE || "store").trim().toLowerCase() === "admin" && adminCatalogueConfigured
    ? "admin"
    : "store";
  const required: string[] = [];
  if (production && !publicUrl) required.push("NEXT_PUBLIC_APP_URL");
  if (production && publicUrl && !/^https:\/\//i.test(process.env.NEXT_PUBLIC_APP_URL || "")) required.push("HTTPS NEXT_PUBLIC_APP_URL");
  if (production && process.env.LOCAL_SOCIAL_LOGIN !== "0") required.push("LOCAL_SOCIAL_LOGIN=0");
  if (production && !sessionSecret) required.push("SESSION_SECRET (at least 32 characters)");
  // Sandbox runs the complete payment flow against Stripe test mode (PRD v2.0 §3.1).
  // A live key or a missing key must fail readiness instead of reporting green.
  if (["SIT", "UAT", "SANDBOX"].includes(appEnvironment()) && (process.env.STRIPE_SANDBOX !== "1" || !process.env.STRIPE_SECRET_KEY?.startsWith("sk_test_"))) required.push("Stripe sandbox test credentials");
  if (production && !persistentStorage) required.push("DATABASE_URL + DATA_S3_BUCKET (and STORAGE_BACKEND must not be local)");
  if (production && payment !== "stripe") required.push("PAYMENT_MODE=stripe");
  if (production && payment === "stripe" && !stripeSecret) required.push("STRIPE_SECRET_KEY");
  if (stripePaymentMode() === "live" && payment === "stripe" && stripeSecret &&
      !stripeKeyMatchesMode(process.env.STRIPE_SECRET_KEY!.trim())) required.push("Stripe live credentials");
  if (production && payment === "stripe" && !stripeWebhook) required.push("STRIPE_WEBHOOK_SECRET");
  if (payment === "stripe") for (const price of subscriptionPrices) if (!hasEnv(price.env)) required.push(price.env);
  if (production && !google) required.push("GOOGLE_CLIENT_ID + GOOGLE_CLIENT_SECRET");
  if (production && !wechat) required.push("WECHAT_APP_ID + WECHAT_APP_SECRET");
  if (emailVerification && !email) required.push("SMTP_HOST + SMTP_USER + SMTP_PASS");
  // Sandbox open-all (owner 2026-11-24): Sandbox may carry the AI Tutor / OpenRouter
  // configuration and it takes effect when present (see aiTutor below). Provider keys
  // are installed by ops after provisioning, so a missing key must degrade the AI
  // Tutor rather than gate /api/health (App Runner's health check) and take the whole
  // Sandbox down. SIT/UAT/PROD keep the hard readiness requirement.
  if (production && appEnvironment() !== "SANDBOX" && !openRouter) required.push("OPENROUTER_API_KEY");
  if ((google || wechat) && !sessionSecret) required.push("SESSION_SECRET (at least 32 characters)");
  return {
    environment: appEnvironment(),
    production: isProductionEnvironment(),
    managed: production,
    publicUrl: publicUrl ? "configured" : "missing",
    storage: persistentStorage ? "postgresql+s3" : "local",
    payment: {
      mode: payment,
      configured: payment === "demo" ? !production : stripeKeyMatchesMode(process.env.STRIPE_SECRET_KEY?.trim() || "") && stripeWebhook && publicUrl,
      stripeSecret: stripeSecret ? "configured" : "missing",
      stripeWebhook: stripeWebhook ? "configured" : "missing",
      lookupKeys: Object.fromEntries(subscriptionPrices.map(price => [price.id, hasEnv(price.env) ? "configured" : "missing"]))
    },
    authentication: {
      google: google ? "configured" : socialLocal ? "local" : "missing",
      wechat: wechat ? "configured" : socialLocal ? "local" : "missing",
      email: email ? "configured" : "missing",
      emailVerification: emailVerification ? "required" : "disabled",
      sessionSecret: sessionSecret ? "configured" : "missing"
    },
    aiTutor: openRouter ? "configured" : "missing",
    courseSource,
    adminCatalogue: adminCatalogueConfigured ? "configured" : "missing",
    ready: required.length === 0,
    missing: required
  };
}

export function appOrigin(request?: Request) {
  // In local development the browser host is authoritative. This keeps redirects and
  // cookies on 127.0.0.1 when the developer opened that host instead of localhost.
  if (!isManagedEnvironment()) {
    const host = request?.headers.get("x-forwarded-host") || request?.headers.get("host");
    const protocol = request?.headers.get("x-forwarded-proto") || new URL(request?.url || "http://localhost:3000").protocol.replace(":", "");
    if (host) return `${protocol}://${host}`;
    return new URL(request?.url || "http://localhost:3000").origin;
  }
  return process.env.NEXT_PUBLIC_APP_URL?.trim() || request?.headers.get("origin") || "http://localhost:3000";
}

export function safeReturnTo(value: string | null | undefined, fallback: string) {
  if (!value || !value.startsWith("/") || /[\\\x00-\x20]/.test(value)) return fallback;
  try {
    const base = "https://return.invalid";
    const parsed = new URL(value, base);
    return parsed.origin === base ? `${parsed.pathname}${parsed.search}${parsed.hash}` : fallback;
  } catch { return fallback; }
}

/**
 * The site is served on both `ilovelearningguide.com` and
 * `www.ilovelearningguide.com`, but NEXT_PUBLIC_APP_URL names only one of
 * them. A request from the other apex is the same site, not a cross-origin
 * request, so compare hostnames with the `www.` prefix removed.
 */
export function isTrustedRequestOrigin(request: Request, configuredOrigin: string) {
  const supplied = request.headers.get("origin");
  if (!supplied) return true;
  const hostname = (value: string) => {
    try {
      return new URL(value).hostname.replace(/^www\./i, "").toLowerCase();
    } catch {
      return "";
    }
  };
  const expected = hostname(supplied);
  if (!expected) return false;
  return [configuredOrigin, request.url].some((value) => hostname(value) === expected);
}
