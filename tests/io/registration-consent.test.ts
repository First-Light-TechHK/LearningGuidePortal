import assert from "node:assert/strict";
import { test } from "node:test";
import { stop } from "esbuild";
import nodemailer from "nodemailer";
import { clearCookies, getCookie, isolate, jsonRequest, PASSWORD, SESSION_COOKIE, takeSetCookie } from "./harness";
import { readProductData, writeProductData } from "../unit/helpers/my-learning";
import { assertRegistrationConsent } from "../../services/registrationConsent";
import { RegistrationConsentError } from "../../contracts/registration";

test("registration consent accepts only literal true", () => {
  assert.doesNotThrow(() => assertRegistrationConsent(true));
  for (const value of [undefined, false, null, 0, 1, "true", "false", [], {}]) {
    assert.throws(() => assertRegistrationConsent(value), RegistrationConsentError);
  }
});

test("both public registration routes reject missing/forged consent without creating account, token or session", async () => {
  const { restore } = await isolate("lg-registration-consent-");
  try {
    const store = await import("../../services/productStore");
    await writeProductData(await store.readProductAggregate());
    const routes = [await import("../../app/api/auth/register/route"), await import("../../app/api/auth/sign-up/route")];
    const before = await readProductData();
    for (const route of routes) {
      for (const termsAccepted of [undefined, false, null, "true", 1, {}, []]) {
        const response = await route.POST(new Request("http://localhost/api/auth/register", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: "consent@example.test", password: PASSWORD, nickname: "Consent Learner", termsAccepted }) }));
        assert.equal(response.status, 400);
        const body = await response.json();
        assert.equal(body.code, "REGISTRATION_CONSENT_REQUIRED"); assert.ok(body.requestId);
        assert.equal(response.headers.get("set-cookie"), null);
        assert.deepEqual(await readProductData(), before, "rejected consent cannot mutate any persisted record");
      }
    }
    for (const [index, route] of routes.entries()) {
      const response = await route.POST(new Request("http://localhost/api/auth/register", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: `accepted-${index}@example.test`, password: PASSWORD, nickname: "test001", locale: "en-GB", termsAccepted: true }) }));
      assert.equal(response.status, 200); assert.equal((await response.json()).ok, true);
      const account=(await readProductData()).users.find((user: { email: string | null; nickname: string })=>user.email===`accepted-${index}@example.test`);
      assert.equal(account.nickname,"test001");
      assert.equal((await store.updateUserProfile({userId:account.id,nickname:"test001",locale:index===0?"en-GB":"zh-CN"})).nickname,"test001");
      await assert.rejects(()=>store.updateUserProfile({userId:account.id,nickname:"test_001",locale:"en-GB"}));
    }
  } finally { await stop(); await restore(); }
});


test("Admin registration requires the configured host and operator and binds only a new operator session", async t => {
  const { restore } = await isolate("lg-admin-registration-");
  const smtp = t.mock.method(nodemailer, "createTransport", () => { throw new Error("Unexpected SMTP transport"); });
  const externalRequest = t.mock.method(globalThis, "fetch", async () => { throw new Error("Unexpected external request"); });
  try {
    const store = await import("../../services/productStore");
    const { POST: register } = await import("../../app/api/auth/admin/register/route");
    const { ADMIN_SESSION_COOKIE, currentOperatorRequest, currentProductUserFromRequest } = await import("../../services/productAuth");
    const { hashToken } = await import("../../services/productIdentity");
    const admin = "https://admin.example.test", portal = "https://portal.example.test";
    const email = "operator@example.test";
    const input = { email: ` ${email.toUpperCase()} `, password: PASSWORD, nickname: "Test Operator", locale: "en-GB" as const };
    process.env.ADMIN_HOSTS = "admin.example.test";
    await writeProductData(await store.readProductAggregate());
    const baseline = await readProductData();
    const submit = (origin: string, body: typeof input = input) => register(jsonRequest("POST", origin + "/api/auth/admin/register", body));

    async function denied(response: Response, status: number, code: string) {
      assert.equal(response.status, status);
      assert.equal((await response.json()).code, code);
      assert.equal(response.headers.has("set-cookie"), false);
      assert.deepEqual(await readProductData(), baseline);
    }

    await denied(await submit(admin), 403, "OPERATOR_REQUIRED");
    process.env.BACKOFFICE_OPERATOR_EMAIL = ` ${email.toUpperCase()} `;
    await denied(await submit(portal), 404, "NOT_FOUND");
    await denied(await submit(admin, { ...input, email: "unlisted@example.test" }), 403, "OPERATOR_REQUIRED");

    // The local flag still cannot turn verification off in a managed environment.
    process.env.APP_ENV = "UAT";
    await denied(await submit(admin), 503, "EMAIL_DELIVERY_NOT_CONFIGURED");
    process.env.APP_ENV = "DEV";

    const response = await submit(admin);
    assert.equal(response.status, 200);
    const { data } = await response.json();
    assert.equal(data.verificationRequired, false);
    assert.equal(data.user.email, email);
    assert.equal(data.user.role, "operator");
    assert.equal(data.user.status, "active");
    assert.ok(data.user.emailVerifiedAt);
    assert.equal("passwordHash" in data.user, false);
    takeSetCookie(response);
    const cookie = getCookie(ADMIN_SESSION_COOKIE);
    assert.ok(cookie, "successful admin signup must set the admin cookie");
    assert.ok(response.headers.get("set-cookie")?.includes("HttpOnly"));
    assert.equal(getCookie(SESSION_COOKIE), undefined);
    const openAdmin = jsonRequest("GET", admin + "/en-GB/backoffice");
    assert.equal((await currentOperatorRequest(openAdmin))?.id, data.user.id);
    assert.equal(await currentOperatorRequest(jsonRequest("GET", portal + "/en-GB/backoffice")), null);
    assert.equal(await currentProductUserFromRequest(jsonRequest("GET", portal + "/en-GB/account/my-learning")), null);
    const enrolled = await readProductData();
    const stored = enrolled.sessions.filter((entry: { userId: string }) => entry.userId === data.user.id);
    assert.equal(stored.length, 1);
    assert.ok(stored[0].tokenHash === hashToken(cookie), "the persisted session must belong to the new operator cookie");

    const beforeRepeat = await store.ensureProductData();
    clearCookies();
    const duplicate = await submit(admin, { ...input, password: PASSWORD + "X", nickname: "Replacement Name" });
    assert.equal(duplicate.status, 200);
    assert.equal(duplicate.headers.has("set-cookie"), false);
    assert.equal((await duplicate.json()).data.verificationRequired, false);
    assert.deepEqual(await store.ensureProductData(), beforeRepeat);

    const studentEmail = "existing-student@example.test";
    const student = await store.registerUser({ email: studentEmail, password: PASSWORD, nickname: "Existing Student" });
    await store.verifyEmailToken(await store.issueEmailVerificationToken(student.id));
    const beforeStudentRepeat = await store.ensureProductData();
    process.env.BACKOFFICE_OPERATOR_EMAIL = studentEmail;
    const existing = await submit(admin, { ...input, email: studentEmail });
    assert.equal(existing.status, 200);
    assert.equal(existing.headers.has("set-cookie"), false);
    assert.equal((await store.getUserById(student.id))?.role, "student");
    assert.deepEqual(await store.ensureProductData(), beforeStudentRepeat);
    assert.equal(smtp.mock.callCount(), 0);
    assert.equal(externalRequest.mock.callCount(), 0);
  } finally { await stop(); await restore(); }
});
