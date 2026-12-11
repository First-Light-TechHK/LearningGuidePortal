import assert from "node:assert/strict";
import { test } from "node:test";
import { applyLocalPortalIntegrations, localIntegrationEnv } from "../../scripts/local-integration-env.mjs";

const portalUrl = "http://127.0.0.1:3014";
const backofficeUrl = "http://127.0.0.1:3038";

test("each local integration uses the matching credential and loopback service", () => {
  const { portal, backoffice } = localIntegrationEnv({
    portalUrl, backofficeUrl, portalEnv: {}, backofficeEnv: {}, env: {},
  });

  for (const [receiver, sender] of [
    [portal.PORTAL_STUDENTS_TOKEN, backoffice.PORTAL_STUDENTS_TOKEN],
    [portal.PORTAL_HELPDESK_TOKEN, backoffice.PORTAL_HELPDESK_TOKEN],
    [backoffice.ADMIN_HELPDESK_TOKEN, portal.ADMIN_HELPDESK_TOKEN],
    [portal.NOTIFICATIONS_SERVICE_TOKEN, backoffice.PORTAL_NOTIFICATIONS_TOKEN],
    [portal.PORTAL_ORDERS_TOKEN, backoffice.PORTAL_ORDERS_TOKEN],
    [backoffice.TUTOR_FEEDBACK_SERVICE_TOKEN, portal.TUTOR_FEEDBACK_SERVICE_TOKEN],
    [backoffice.AUTH_TOKEN, portal.ADMIN_PORTAL_API_TOKEN],
    [backoffice.KS_SERVICE_TOKEN, portal.KS_TUTOR_API_KEY],
  ]) {
    assert.ok(receiver);
    assert.equal(sender, receiver);
  }
  assert.notEqual(portal.PORTAL_STUDENTS_TOKEN, portal.PORTAL_HELPDESK_TOKEN);
  assert.equal(portal.PORTAL_COURSE_SOURCE, "admin");
  assert.equal(portal.ADMIN_PORTAL_BASE_URL, backofficeUrl);
  assert.equal(portal.ADMIN_HELPDESK_BASE_URL, backofficeUrl);
  assert.equal(portal.KS_TUTOR_BASE_URL, backofficeUrl);
  assert.equal(portal.TUTOR_FEEDBACK_BACKOFFICE_URL, backofficeUrl);
  assert.equal(backoffice.PORTAL_STUDENTS_BASE_URL, portalUrl);
  assert.equal(backoffice.PORTAL_HELPDESK_BASE_URL, portalUrl);
  assert.equal(backoffice.PORTAL_NOTIFICATIONS_BASE_URL, portalUrl);
  assert.equal(backoffice.PORTAL_ORDERS_BASE_URL, portalUrl);
});

test("local config reuses provider keys and corrects the Science test price paths without overriding mail", () => {
  const { portal, backoffice } = localIntegrationEnv({
    portalUrl, backofficeUrl, env: {},
    portalEnv: { STRIPE_SANDBOX: "1", STRIPE_SECRET_KEY: "sk_test_fixture", PORTAL_ORDERS_TOKEN: "test-orders" },
    backofficeEnv: { AUTH_TOKEN: "test-api", OPENROUTER_API_KEY: "test-router", PORTAL_ORDERS_TOKEN: "test-orders" },
  });

  assert.equal(portal.PORTAL_ORDERS_TOKEN, "test-orders");
  assert.equal(portal.KS_TUTOR_API_KEY, "test-api");
  assert.equal(portal.OPENROUTER_API_KEY, "test-router");
  assert.equal(portal.STRIPE_PRICE_CATE_SCIENCE_SIX_MONTHS, "lg_science_6m");
  assert.equal(portal.STRIPE_PRICE_CATE_SCIENCE_YEAR, "lg_science_12m");
  assert.equal(backoffice.STRIPE_SECRET_KEY, "sk_test_fixture");
  assert.equal(Object.keys({ ...portal, ...backoffice }).some(name => /SMTP|EMAIL/.test(name)), false);
});

test("a live Stripe key is not reused for local price publishing", () => {
  const { portal, backoffice } = localIntegrationEnv({
    portalUrl, backofficeUrl, env: {},
    portalEnv: { STRIPE_SANDBOX: "1", STRIPE_SECRET_KEY: "sk_live_fixture" }, backofficeEnv: {},
  });
  assert.equal(backoffice.STRIPE_SECRET_KEY, undefined);
  assert.equal(portal.STRIPE_PRICE_CATE_SCIENCE_YEAR, undefined);
});

test("a standalone local Portal uses the same credentials as the joint launcher", () => {
  const env = {
    APP_ENV: "DEV", STORAGE_BACKEND: "local", NEXT_PUBLIC_APP_URL: portalUrl,
    KS_TUTOR_BASE_URL: backofficeUrl, PORTAL_ORDERS_TOKEN: "test-orders",
    SMTP_HOST: "mail.example.test",
  };
  const { portal } = localIntegrationEnv({ portalUrl, backofficeUrl, portalEnv: {}, backofficeEnv: {}, env });

  applyLocalPortalIntegrations(env);

  for (const key of ["PORTAL_STUDENTS_TOKEN", "PORTAL_HELPDESK_TOKEN", "ADMIN_HELPDESK_TOKEN", "NOTIFICATIONS_SERVICE_TOKEN", "KS_TUTOR_API_KEY", "TUTOR_FEEDBACK_SERVICE_TOKEN"]) {
    assert.equal(env[key], portal[key]);
  }
  assert.equal(env.SMTP_HOST, "mail.example.test");
});

test("Portal defaults keep explicit settings and skip deployments", () => {
  const env = {
    APP_ENV: "DEV", STORAGE_BACKEND: "local", NEXT_PUBLIC_APP_URL: portalUrl,
    KS_TUTOR_BASE_URL: backofficeUrl, PORTAL_ORDERS_TOKEN: "test-orders",
    PORTAL_STUDENTS_TOKEN: "explicit-students-fixture",
    ADMIN_HELPDESK_BASE_URL: "https://helpdesk.example.test",
  };
  const deployed = { ...env, APP_ENV: "UAT" };
  const original = { ...deployed };

  applyLocalPortalIntegrations(env);
  applyLocalPortalIntegrations(deployed);

  assert.equal(env.PORTAL_STUDENTS_TOKEN, "explicit-students-fixture");
  assert.equal(env.ADMIN_HELPDESK_TOKEN, undefined);
  assert.deepEqual(deployed, original);
});
