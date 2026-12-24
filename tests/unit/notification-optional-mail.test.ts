import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import nodemailer from "nodemailer";
import { verifiedUser } from "./helpers/my-learning";
import type { NotificationTemplate } from "../../services/notifications/types";
import { sampleTemplateParams } from "../../services/notifications/templates";

const original = process.env, cwd = process.cwd();
let root: string;
let store: typeof import("../../services/productStore");
let service: typeof import("../../services/notifications/service");
let email: typeof import("../../services/notifications/email");
let routes: typeof import("../../app/api/integration/notifications/templates/route");
let saveRoute: typeof import("../../app/api/integration/notifications/templates/[id]/route");
const url = "http://localhost/api/integration/notifications/templates";
const headers = { "x-notifications-token": "local-template-test", "content-type": "application/json" };
const sent: string[] = [];
const smtp: { to: string; subject: string; text: string }[] = [];
const originalTransport = nodemailer.createTransport;
const dispatch = () => email.dispatchPendingNotificationEmails({ appUrl: "https://learning.test", send: async mail => {
  sent.push(mail.subject + "\n" + mail.text);
  return {};
} });
async function get(id: string) {
  const result = await routes.GET(new Request(url, { headers }));
  assert.equal(result.status, 200);
  const body = await result.json();
  return body.templates.find((item: NotificationTemplate) => item.id === id);
}
async function save(id: string, patch: Record<string, unknown>) {
  return saveRoute.PUT(new Request(url + "/" + id, { method: "PUT", headers, body: JSON.stringify({ operator: "qa", ...patch }) }),
    { params: Promise.resolve({ id }) });
}
before(async () => {
  root = await mkdtemp(join(tmpdir(), "lg-optional-notice-"));
  process.chdir(root);
  process.env = { PATH: original.PATH, NODE_ENV: "test", STORAGE_BACKEND: "local", NOTIFICATIONS_SERVICE_TOKEN: headers["x-notifications-token"],
    SMTP_HOST: "test.invalid", SMTP_USER: "test", SMTP_PASS: "test", SMTP_FROM: "notify@example.test" };
  nodemailer.createTransport = (() => ({
    sendMail: async (mail: typeof smtp[number]) => {
      smtp.push(mail);
      return { messageId: "local-test", accepted: [mail.to], rejected: [] };
    },
  })) as unknown as typeof nodemailer.createTransport;
  store = await import("../../services/productStore");
  service = await import("../../services/notifications/service");
  email = await import("../../services/notifications/email");
  routes = await import("../../app/api/integration/notifications/templates/route");
  saveRoute = await import("../../app/api/integration/notifications/templates/[id]/route");
});
after(async () => {
  nodemailer.createTransport = originalTransport;
  process.env = original;
  process.chdir(cwd);
  if (root) await rm(root, { recursive: true, force: true });
});

for (const id of ["SUB_RENEWAL_SUCCESS", "SUB_UPGRADE_SUCCESS"]) {
  test(id + " upgrades old templates without unsolicited mail, sends only new enabled events and cancels outstanding work", async () => {
    const user = await verifiedUser(store, id.toLowerCase()+"@example.test");
    const emit = (key: string) => service.emitNotificationEvent({ userId: user.id, eventType: id, eventKey: id+key, params: sampleTemplateParams(id) });
    const initial = await get(id);
    assert.equal(initial.emailEnabled, false);
    assert.ok(initial.channels.includes("email"));
    const old = { ...initial, channels: ["in_app"], en: { title: "Custom", message: "Kept", buttonText: "View" }, zh: {} };
    delete old.emailEnabled;
    await store.editProductData(data => {
      const row = data.notificationTemplates!.findIndex(row => row.id === id);
      assert.ok(row >= 0);
      data.notificationTemplates![row] = old;
      data.users.find(row => row.id === user.id)!.locale = "zh-CN";
    });
    const current = await get(id);
    assert.equal(current.en.title, "Custom");
    assert.ok(current.en.subject && current.zh.emailBody);
    assert.equal(current.emailEnabled, false);
    assert.equal((await emit("off")).created, true);
    assert.equal((await dispatch()).attempted, 0);
    assert.equal((await save(id, { enabled: false })).status, 400);
    assert.equal((await save(id, { emailEnabled: "false" })).status, 400);
    assert.equal((await save(id, { emailEnabled: true, en: { ...current.en, subject: "{{unrecognised}}" } })).status, 400);
    const enabled = await save(id, { emailEnabled: true, en: current.en, zh: { ...current.zh, subject: "新通知", emailBody: "有效期 {{new_valid_to}}" }, expectedUpdatedAt: current.updatedAt });
    assert.equal(enabled.status, 200, await enabled.text());
    assert.equal((await save(id, { emailEnabled: false, expectedUpdatedAt: current.updatedAt })).status, 409);
    assert.equal((await get(id)).emailEnabled, true);
    assert.equal((await save(id, { en: old.en })).status, 200);
    assert.equal((await get(id)).en.subject, current.en.subject);
    assert.equal((await dispatch()).attempted, 0);
    assert.equal((await emit("on")).created, true);
    assert.equal((await emit("on")).created, false);
    const before = sent.length;
    await Promise.all([dispatch(), dispatch()]);
    assert.equal(sent.length, before + 1);
    assert.match(sent.at(-1)!, /^新通知\n/);
    assert.doesNotMatch(sent.at(-1)!, /\{\{/);
    await emit("cancel");
    assert.equal((await save(id, { emailEnabled: false })).status, 200);
    assert.equal((await save(id, { emailEnabled: true })).status, 200);
    assert.equal((await dispatch()).attempted, 0);
    assert.equal((await store.readProductData()).notifications.filter(row => row.userId === user.id && row.templateId === id).length, 3);
  });
}

test("the optional switch cannot change the delivery policy of other templates", async () => {
  for (const id of ["SUB_SUCCESS", "SUB_RENEWAL_REMINDER", "LIVE_SESSION_REMINDER"]) {
    assert.equal((await save(id, { emailEnabled: true })).status, 400);
  }
});

test("a real dispatch job respects independent switches, saved English fallback, replay and disabled history", async () => {
  const { POST } = await import("../../app/api/internal/notifications/run/route");
  const job = async () => {
    const result = await POST(new Request("http://localhost/api/internal/notifications/run", {
      method: "POST", headers, body: JSON.stringify({ job: "email-dispatch" }),
    }));
    assert.equal(result.status, 200);
    return (await result.json()).result;
  };
  const user = await verifiedUser(store, "dispatch@example.test");
  await store.editProductData(data => {
    data.users.find(entry => entry.id === user.id)!.locale = "zh-CN";
  });
  const renewal = "SUB_RENEWAL_SUCCESS", upgrade = "SUB_UPGRADE_SUCCESS";
  const emit = async (eventType: string, key: string) => service.emitNotificationEvent({
    userId: user.id, eventType, eventKey: key, params: sampleTemplateParams(eventType),
  });
  const draft = await get(renewal);
  const en = { ...draft.en, subject: "Access renewed", emailBody: "Renewed until {{new_valid_to}}" };
  const zh = { title: "续费站内信", message: "仅限站内的内容", buttonText: "查看" };
  assert.equal((await save(renewal, { emailEnabled: true, en, zh })).status, 200);
  assert.equal((await save(upgrade, { emailEnabled: false })).status, 200);
  assert.equal((await emit(renewal, "renewal")).created, true);
  assert.equal((await emit(upgrade, "upgrade")).created, true);
  assert.equal((await job()).sent, 1);
  assert.equal(smtp.length, 1);
  assert.equal(smtp[0].subject, en.subject);
  assert.equal(smtp[0].to, user.email);
  assert.match(smtp[0].text, /Renewed until/);
  assert.doesNotMatch(smtp[0].text, /\{\{|仅限站内/);
  const inbox = (await store.readProductData()).notifications.find(row => row.userId === user.id && row.templateId === renewal);
  assert.equal(inbox?.title, zh.title);
  assert.equal((await save(upgrade, { emailEnabled: true })).status, 200);
  assert.equal((await emit(upgrade, "upgrade")).created, false);
  assert.equal((await job()).attempted, 0);
  assert.equal(smtp.length, 1);
});

test("boot migration preserves custom copy, audit history and a later operator choice", async () => {
  const { applyDataMigrations } = await import("../../services/dataMigrations");
  const data = await store.readProductData();
  const id = "SUB_UPGRADE_SUCCESS";
  const old = data.notificationTemplates!.find(row => row.id === id)!;
  old.channels = ["in_app"];
  delete old.emailEnabled;
  old.en = { title: "Earlier title", message: "Earlier text" };
  old.zh = {};
  const audit = structuredClone(old.audit);
  await applyDataMigrations(data, []);
  const upgraded = data.notificationTemplates!.find(row => row.id === id)!;
  assert.equal(upgraded.emailEnabled, false);
  assert.equal(upgraded.en.title, "Earlier title");
  assert.ok(upgraded.zh.emailBody);
  assert.deepEqual(upgraded.audit, audit);
  upgraded.emailEnabled = true;
  upgraded.en.subject = "Edited after migration";
  await applyDataMigrations(data, []);
  const kept = data.notificationTemplates!.find(row => row.id === id)!;
  assert.equal(kept.emailEnabled, true);
  assert.equal(kept.en.subject, "Edited after migration");
});
