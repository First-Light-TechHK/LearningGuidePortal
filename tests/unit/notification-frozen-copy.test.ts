import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import nodemailer from "nodemailer";
import { notificationEmailRow } from "../../services/notifications/core";
import { notificationTemplate, sampleTemplateParams } from "../../services/notifications/templates";
import { verifiedUser } from "./helpers/my-learning";

const original = { cwd: process.cwd(), env: process.env, transport: nodemailer.createTransport };
const messages: Array<{ subject: string; text: string; html: string }> = [];
const token = "local-copy-test";
let dir: string;
let store: typeof import("../../services/productStore");
let service: typeof import("../../services/notifications/service");
let userId: string;

before(async () => {
  dir = await mkdtemp(join(tmpdir(), "lg-notice-copy-"));
  process.chdir(dir);
  process.env = { NODE_ENV: "test", PATH: original.env.PATH, STORAGE_BACKEND: "local", NOTIFICATIONS_SERVICE_TOKEN: token,
    SMTP_HOST: "test.invalid", SMTP_USER: "test", SMTP_PASS: "test", SMTP_FROM: "notify@example.test" };
  nodemailer.createTransport = (() => ({
    sendMail: async (message: typeof messages[number] & { to: string }) => {
      messages.push(message);
      return { messageId: "local", accepted: [message.to], rejected: [] };
    },
  })) as unknown as typeof nodemailer.createTransport;
  store = await import("../../services/productStore");
  service = await import("../../services/notifications/service");
  userId = (await verifiedUser(store, "copy@example.test")).id;
});
after(async () => {
  nodemailer.createTransport = original.transport;
  process.env = original.env;
  process.chdir(original.cwd);
  if (dir) await rm(dir, { recursive: true, force: true });
});

async function job() {
  const { POST } = await import("../../app/api/internal/notifications/run/route");
  const response = await POST(new Request("http://localhost/api/internal/notifications/run", {
    method: "POST", headers: { "x-notifications-token": token }, body: JSON.stringify({ job: "email-dispatch" }),
  }));
  assert.equal(response.status, 200);
  return (await response.json()).result;
}

async function edit(id: string, version: string, chinese: boolean) {
  const template = notificationTemplate(id);
  const result = await service.updateTemplate({
    id, operator: "qa", emailEnabled: true,
    en: { ...template.en, subject: "Subject " + version, emailBody: "Until {{new_valid_to}} " + version, emailButtonText: "View " + version },
    zh: chinese ? { ...template.zh, subject: "主题" + version, emailBody: "截至{{new_valid_to}}" + version, emailButtonText: "查看" + version } : {},
  });
  assert.ok(result.ok);
}

const emit = (eventType: string, eventKey: string, params = sampleTemplateParams(eventType)) =>
  service.emitNotificationEvent({ userId, eventType, eventKey, params });
const locale = (value: "en-GB" | "zh-CN") => store.editProductData(data => {
  data.users.find(user => user.id === userId)!.locale = value;
});

for (const id of ["SUB_RENEWAL_SUCCESS", "SUB_UPGRADE_SUCCESS"]) {
  test(id + " freezes both languages per event, uses the current learner locale and consumes only once", async () => {
    await locale("en-GB");
    await edit(id, "A", true);
    assert.ok((await emit(id, id + "A")).created);
    await edit(id, "B", false);
    assert.ok((await emit(id, id + "B")).created);
    await edit(id, "C", true);
    await locale("zh-CN");
    assert.equal((await emit(id, id + "A")).created, false);
    const start = messages.length;
    assert.equal((await job()).sent, 2);
    const received = messages.slice(start);
    assert.deepEqual(received.map(m => m.subject).sort(), ["Subject B", "主题A"]);
    assert.match(received.find(m => m.subject === "主题A")!.text, /截至2027年11月16日A[\s\S]*查看A/);
    assert.match(received.find(m => m.subject === "Subject B")!.html, /Until 16 November 2027 B[\s\S]*View B/);
    assert.equal((await job()).attempted, 0);
    for (const row of (await store.readProductData()).notifications.filter(item => item.templateId === id)) {
      assert.equal(notificationEmailRow(row).params, undefined);
      assert.ok(!("emailCopy" in row));
    }
  });
}

test("a legacy success without frozen wording is not retroactively mailed and disabling cancels all pending copy", async () => {
  const id = "SUB_UPGRADE_SUCCESS";
  await edit(id, "D", true);
  await emit(id, "legacy");
  await store.editProductData(data => {
    const row = notificationEmailRow(data.notifications.find(item => item.eventKey === "legacy")!);
    assert.ok(row.params);
    Reflect.deleteProperty(row, "emailCopy");
  });
  assert.equal((await job()).attempted, 0);
  await emit(id, "cancel");
  assert.ok((await service.updateTemplate({ id, operator: "qa", emailEnabled: false })).ok);
  const cancelled = notificationEmailRow((await store.readProductData()).notifications.find(item => item.eventKey === "cancel")!);
  assert.equal(cancelled.params, undefined);
  assert.ok(!("emailCopy" in cancelled));
  await edit(id, "E", true);
  assert.equal((await job()).attempted, 0);
});

test("real PC and mobile plan names localise in the Chinese inbox and email without relabelling custom names", async () => {
  const id = "SUB_RENEWAL_SUCCESS";
  await locale("zh-CN");
  const { en, zh } = notificationTemplate(id);
  assert.ok((await service.updateTemplate({ id, en, zh, operator: "qa", emailEnabled: true })).ok);
  const { plans } = await store.readProductData();
  const pc = plans.find(plan => plan.id === "epicureanism-pc-6")!;
  const mobile = plans.find(plan => plan.id === "everything-mobile-12")!;
  for (const [plan, expected] of [
    [pc, "Epicureanism · 6 个月"],
    [mobile, "全部课程 · 12 个月"],
    [{ ...pc, name: "Lab Science ·  6 months" }, "Lab Science ·  6 months"],
  ] as const) {
    const plan_name = store.planDisplayName(plan);
    const eventKey = "label-" + expected;
    assert.ok((await emit(id, eventKey, { ...sampleTemplateParams(id), plan_name })).created);
    assert.equal((await job()).sent, 1);
    const row = (await store.readProductData()).notifications.find(item => item.eventKey === eventKey)!;
    assert.ok(messages.at(-1)!.text.includes(expected), messages.at(-1)!.text);
    assert.ok(row.body.includes(expected), row.body);
  }
});
