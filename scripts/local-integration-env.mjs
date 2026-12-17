import { createHmac, randomBytes } from "node:crypto";

function credential(seed, name) {
  return createHmac("sha256", seed).update(`lg-local-integration-v1:${name}`).digest("base64url");
}

function loopbackOrigin(value) {
  if (!value || !URL.canParse(value)) return undefined;
  const url = new URL(value);
  if (["http:", "https:"].includes(url.protocol) && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) return url.origin;
}

export function applyLocalPortalIntegrations(env) {
  const seed = env.PORTAL_ORDERS_TOKEN?.trim();
  if (env.APP_ENV?.trim().toUpperCase() !== "DEV" || env.STORAGE_BACKEND !== "local"
    || !loopbackOrigin(env.NEXT_PUBLIC_APP_URL) || !seed) return;

  env.PORTAL_STUDENTS_TOKEN ||= credential(seed, "students");
  env.PORTAL_HELPDESK_TOKEN ||= credential(seed, "portal-helpdesk");
  env.NOTIFICATIONS_SERVICE_TOKEN ||= credential(seed, "notifications");

  const adminUrl = loopbackOrigin(env.ADMIN_PORTAL_BASE_URL || env.KS_TUTOR_BASE_URL);
  if (!adminUrl) return;
  const adminKey = credential(seed, "admin-api");
  env.ADMIN_PORTAL_BASE_URL ||= adminUrl;
  env.ADMIN_PORTAL_API_TOKEN ||= adminKey;
  env.PORTAL_COURSE_SOURCE ||= "admin";
  if (!env.KS_TUTOR_BASE_URL || loopbackOrigin(env.KS_TUTOR_BASE_URL)) {
    env.KS_TUTOR_BASE_URL ||= adminUrl;
    env.KS_TUTOR_API_KEY ||= adminKey;
  }
  if (!env.ADMIN_HELPDESK_BASE_URL || loopbackOrigin(env.ADMIN_HELPDESK_BASE_URL)) {
    env.ADMIN_HELPDESK_BASE_URL ||= adminUrl;
    env.ADMIN_HELPDESK_TOKEN ||= credential(seed, "admin-helpdesk");
  }
  if (!env.TUTOR_FEEDBACK_BACKOFFICE_URL || loopbackOrigin(env.TUTOR_FEEDBACK_BACKOFFICE_URL)) {
    env.TUTOR_FEEDBACK_BACKOFFICE_URL ||= adminUrl;
    env.TUTOR_FEEDBACK_SERVICE_TOKEN ||= credential(seed, "feedback");
  }
}

export function localIntegrationEnv({ portalUrl, backofficeUrl, portalEnv, backofficeEnv, env = process.env }) {
  const ordersToken = env.PORTAL_ORDERS_TOKEN?.trim()
    || (portalEnv.PORTAL_ORDERS_TOKEN === backofficeEnv.PORTAL_ORDERS_TOKEN && portalEnv.PORTAL_ORDERS_TOKEN?.trim())
    || randomBytes(32).toString("base64url");
  const studentsToken = credential(ordersToken, "students");
  const portalHelpdeskToken = credential(ordersToken, "portal-helpdesk");
  const adminHelpdeskToken = credential(ordersToken, "admin-helpdesk");
  const notificationsToken = credential(ordersToken, "notifications");
  const feedbackToken = credential(ordersToken, "feedback");
  const adminApiKey = env.AUTH_TOKEN?.trim() || backofficeEnv.AUTH_TOKEN?.trim() || credential(ordersToken, "admin-api");

  const portal = {
    PORTAL_STUDENTS_TOKEN: studentsToken,
    PORTAL_HELPDESK_TOKEN: portalHelpdeskToken,
    ADMIN_HELPDESK_BASE_URL: backofficeUrl,
    ADMIN_HELPDESK_TOKEN: adminHelpdeskToken,
    NOTIFICATIONS_SERVICE_TOKEN: notificationsToken,
    PORTAL_ORDERS_TOKEN: ordersToken,
    PORTAL_COURSE_SOURCE: "admin",
    ADMIN_PORTAL_BASE_URL: backofficeUrl,
    ADMIN_PORTAL_API_TOKEN: adminApiKey,
    KS_TUTOR_BASE_URL: backofficeUrl,
    KS_TUTOR_API_KEY: adminApiKey,
    TUTOR_FEEDBACK_BACKOFFICE_URL: backofficeUrl,
    TUTOR_FEEDBACK_ENABLED: "true",
    TUTOR_FEEDBACK_SERVICE_TOKEN: feedbackToken,
  };
  const backoffice = {
    PORTAL_STUDENTS_BASE_URL: portalUrl,
    PORTAL_STUDENTS_TOKEN: studentsToken,
    PORTAL_HELPDESK_BASE_URL: portalUrl,
    PORTAL_HELPDESK_TOKEN: portalHelpdeskToken,
    ADMIN_HELPDESK_TOKEN: adminHelpdeskToken,
    PORTAL_NOTIFICATIONS_BASE_URL: portalUrl,
    PORTAL_NOTIFICATIONS_TOKEN: notificationsToken,
    PORTAL_ORDERS_BASE_URL: portalUrl,
    PORTAL_ORDERS_TOKEN: ordersToken,
    AUTH_TOKEN: adminApiKey,
    KS_SERVICE_TOKEN: adminApiKey,
    TUTOR_FEEDBACK_SERVICE_TOKEN: feedbackToken,
  };
  const openRouterKey = env.OPENROUTER_API_KEY?.trim() || portalEnv.OPENROUTER_API_KEY?.trim() || backofficeEnv.OPENROUTER_API_KEY?.trim();
  if (openRouterKey) portal.OPENROUTER_API_KEY = openRouterKey;

  const stripeKey = env.STRIPE_SECRET_KEY?.trim() || portalEnv.STRIPE_SECRET_KEY?.trim();
  if ((env.STRIPE_SANDBOX ?? portalEnv.STRIPE_SANDBOX) === "1" && stripeKey?.startsWith("sk_test_")) {
    backoffice.STRIPE_SECRET_KEY = stripeKey;
    portal.STRIPE_PRICE_CATE_SCIENCE_SIX_MONTHS = env.STRIPE_PRICE_CATE_SCIENCE_SIX_MONTHS?.trim() || "lg_science_6m";
    portal.STRIPE_PRICE_CATE_SCIENCE_YEAR = env.STRIPE_PRICE_CATE_SCIENCE_YEAR?.trim() || "lg_science_12m";
  }
  return { portal, backoffice };
}
