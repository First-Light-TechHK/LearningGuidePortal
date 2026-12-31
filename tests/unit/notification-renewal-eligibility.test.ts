import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { verifiedUser } from "./helpers/my-learning";

const cwd = process.cwd(), original = process.env;
const templateId = "SUB_RENEWAL_SUCCESS";
let root: string;
let store: typeof import("../../services/productStore");
let email: typeof import("../../services/notifications/email");

before(async () => {
  root = await mkdtemp(join(tmpdir(), "lg-renewal-notifications-"));
  process.chdir(root);
  process.env = { PATH: original.PATH, NODE_ENV: "test", STORAGE_BACKEND: "local",
    SMTP_HOST: "test.invalid", SMTP_USER: "test", SMTP_PASS: "test", SMTP_FROM: "notify@example.test" };
  store = await import("../../services/productStore");
  email = await import("../../services/notifications/email");
  const notifications = await import("../../services/notifications/service");
  assert.ok((await notifications.updateTemplate({ id: templateId, operator: "qa", emailEnabled: true })).ok);
});

after(async () => {
  process.env = original;
  process.chdir(cwd);
  if (root) await rm(root, { recursive: true, force: true });
});

const day = (offset: number) => new Date(Date.now() + offset * 86400000).toISOString();

for (const source of ["verified", "legacy"] as const) {
  for (const scenario of ["older", "expired", "replaced", "current", ...(source === "verified" ? ["cancelled"] : [])]) {
    test(source + " renewal notifications require applied, unexpired access: " + scenario, async () => {
      const ref = source + "-" + scenario;
      // Paid periods for the same plan overlap across scenarios. Keep each learner independent.
      const userId = (await verifiedUser(store, `renewal-${ref}@example.test`)).id;
      const subscriptionId = "subscription-" + ref, invoiceId = "invoice-" + ref;
      const validTo = day(scenario === "expired" ? -30 : 30);
      const periodStart = day(-60), periodEnd = day(scenario === "expired" ? -1 : scenario === "older" ? 5 : 90);
      await store.editProductData(data => {
        const plan = data.plans[0];
        const shared = { userId, courseId: plan.courseId, state: "active", source: "purchase", validTo } as const;
        data.subscriptions.push({ ...shared, id: ref, planId: plan.id, stripeSubscriptionId: subscriptionId,
          cancelAtPeriodEnd: false, validFrom: day(-100), supersededBy: scenario === "replaced" ? "later" : undefined });
        data.entitlements.push({ ...shared, id: "access-" + ref, subscriptionId: ref });
      });
      const invoice = { subscriptionId, invoiceId, amountMinor: 4900, billingReason: "subscription_cycle", paidAt: periodStart };
      const apply = () => source === "legacy"
        ? store.applyStripePaidInvoice({ ...invoice, currentPeriodStart: periodStart, currentPeriodEnd: periodEnd })
        : store.applyVerifiedStripeEvent({ ...invoice, action: "invoice", id: "evt-" + ref, type: "invoice.paid",
          status: "paid", currency: "usd", periodStart, periodEnd, subscriptionStatus: scenario === "cancelled" ? "canceled" : "active" });
      await apply();
      await apply();
      const data = await store.readProductData();
      assert.equal(data.orders.filter(order => order.stripeInvoiceId === invoiceId).length, 1);
      if (scenario === "current") {
        assert.equal(data.subscriptions.find(row => row.id === ref)?.validTo, periodEnd);
      }
      const notices = data.notifications.filter(item => item.templateId === templateId && item.eventKey?.startsWith(ref + ":"));
      const sent: string[] = [];
      const dispatch = () => email.dispatchPendingNotificationEmails({ appUrl: "https://learning.test",
        send: async mail => { sent.push(mail.subject); return {}; } });
      await dispatch();
      await dispatch();
      const count = scenario === "current" ? 1 : 0;
      assert.deepEqual({ inbox: notices.length, email: sent.length }, { inbox: count, email: count });
    });
  }
}
