import assert from "node:assert/strict";
import { test } from "node:test";
import { isolate } from "../io/harness";
import { verifiedUser } from "./helpers/my-learning";

test("a processed notification drops pending data and never persists an SMTP identifier or sends twice", async () => {
  const { restore } = await isolate("lg-notification-dedup-");
  try {
    process.env.SMTP_HOST = "smtp.example.test";
    process.env.SMTP_USER = "test@example.test";
    process.env.SMTP_PASS = "test-only";
    const store = await import("../../services/productStore");
    const { emitNotificationEvent } = await import("../../services/notifications/service");
    const { dispatchPendingNotificationEmails } = await import("../../services/notifications/email");
    const user = await verifiedUser(store, "email-replay@example.test");
    const now = new Date();
    const afterLease = new Date(now.getTime() + 11 * 60_000);
    const templateId = "SUB_RENEWAL_FAILED";
    const params = { plan_name: "Everything", scope_name: "Everything", renewal_amount: 1000, grace_end_date: now.toISOString() };
    const emit = (eventKey: string) => emitNotificationEvent({ eventType: templateId, eventKey, userId: user.id, params });
    await emitNotificationEvent({ eventType: templateId, eventKey: "renewal:test", userId: user.id, params, isTest: true });
    const testRow = (await store.readProductData()).notifications.find((item) => item.eventKey === "renewal:test")!;
    assert.equal(testRow.isTest, true);
    assert.equal("params" in testRow, false);
    await emit("renewal:old");
    await store.editProductData((data) => {
      const notification = data.notifications.find((item) => item.eventKey === "renewal:old")!;
      data.notificationLog!.push({
        id: "old-email", userId: user.id, notificationId: notification.id, templateId, channel: "email",
        status: "sent", occurredAt: now.toISOString(), isTest: false,
      });
    });
    await emit("renewal:new");
    let sends = 0;
    const send = async () => {
      sends++;
      return { messageId: "<no-log@example.test>" };
    };
    const options = { now, send, appUrl: "https://learningguide.test" };
    await Promise.all([dispatchPendingNotificationEmails(options), dispatchPendingNotificationEmails(options)]);
    assert.equal(sends, 1);
    const data = await store.readProductData();
    assert.deepEqual(data.notificationLog?.filter((item) => item.channel === "email").map((item) => item.id), ["old-email"]);
    const notification = data.notifications.find((item) => item.eventKey === "renewal:new")!;
    assert.equal("params" in notification, false);
    assert.equal("emailClaimedAt" in notification, false);
    assert.equal(JSON.stringify(data).includes("<no-log@example.test>"), false);
    assert.equal((await dispatchPendingNotificationEmails({ ...options, now: afterLease })).attempted, 0);
    assert.equal(sends, 1);
  } finally {
    await restore();
  }
});
