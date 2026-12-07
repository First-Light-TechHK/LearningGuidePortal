import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { LearnerNotificationItem } from "../../services/notifications/types";
import type { ProductNotification } from "../../services/productStore";
import { verifiedUser } from "./helpers/my-learning";

test("the same subscription notification follows the inbox language and retains its read state and action", async (t) => {
  const originalCwd = process.cwd();
  const originalBackend = process.env.STORAGE_BACKEND;
  const dir = await mkdtemp(path.join(tmpdir(), "lg-subscription-inbox-"));
  process.chdir(dir);
  process.env.STORAGE_BACKEND = "local";
  t.after(async () => {
    process.chdir(originalCwd);
    if (originalBackend === undefined) delete process.env.STORAGE_BACKEND;
    else process.env.STORAGE_BACKEND = originalBackend;
    await rm(dir, { recursive: true, force: true });
  });

  const store = await import("../../services/productStore");
  const notifications = await import("../../services/notifications/service");
  const { GET } = await import("../../app/api/my-learning/notifications/route");
  const user = await verifiedUser(store, "subscription-inbox@example.test");
  const session = await store.createSession(user.id);
  const english = "Your Science · 6 months subscription is now active until 7 Jun 2027. 500 AI points have been added to your account.";
  const chinese = "你的科学 · 6 个月订阅已生效，有效期至2027年6月7日。账户已增加 500 个 AI 点数。";
  const now = new Date().toISOString();
  const historic: ProductNotification = {
    id: "historic-purchase", userId: user.id, category: "subscription", templateId: "SUB_SUCCESS", language: "en",
    title: "Subscription successful", body: english, buttonText: "Start learning", buttonLink: "/en-GB/my-learning/subscription",
    createdAt: now, readAt: now,
  };
  await store.editProductData(data => {
    data.notifications.push(historic, { ...historic, id: "custom-purchase", body: "Your special agreement has been activated." });
  });
  const purchase = () => notifications.emitCatalogueNotification({
    templateId: "SUB_SUCCESS", userId: user.id, eventKey: crypto.randomUUID(),
    params: { plan_name: "Science · 6 months", scope_name: "Science", valid_to: "2027-06-07T12:00:00Z", ai_points: 500 },
  });
  const fresh = await purchase();
  assert.ok(fresh.created);
  async function inbox(locale: string) {
    const response = await GET(new Request(`http://localhost/api/my-learning/notifications?locale=${locale}`, {
      headers: { cookie: `learning_guide_session=${session.token}` },
    }));
    assert.equal(response.status, 200);
    const { items }: { items: LearnerNotificationItem[] } = await response.json();
    return new Map(items.map(row => [row.id, row]));
  }

  const en = await inbox("en-GB");
  const zh = await inbox("zh-CN");
  for (const id of [historic.id, fresh.notification.id]) {
    const original = en.get(id)!;
    const translated = zh.get(id)!;
    assert.equal(original.body, english);
    assert.equal(original.buttonText, "Start learning");
    assert.equal(original.buttonLink, "/en-GB/portal/courses");
    assert.equal(translated.title, "订阅成功");
    assert.equal(translated.body, chinese);
    assert.equal(translated.buttonText, "开始学习");
    assert.equal(translated.buttonLink, "/zh-CN/portal/courses");
    assert.equal(translated.read, original.read);
    assert.equal(translated.read, id === historic.id);
  }
  assert.equal(zh.get("custom-purchase")!.body, "Your special agreement has been activated.");

  const template = await notifications.getTemplate("SUB_SUCCESS");
  assert.ok(template);
  const updated = await notifications.updateTemplate({ id: template.id, operator: "fixture", zh: { ...template.zh, title: "付款已确认" } });
  assert.ok(updated.ok);
  await store.editProductData(data => { data.users.find(row => row.id === user.id)!.locale = "zh-CN"; });
  const next = await purchase();
  assert.ok(next.created);
  const afterEdit = await inbox("zh-CN");
  assert.equal(afterEdit.get(fresh.notification.id)!.title, "订阅成功");
  assert.equal(afterEdit.get(historic.id)!.title, "订阅成功");
  assert.equal(afterEdit.get(next.notification.id)!.title, "付款已确认");
  assert.equal((await inbox("en-GB")).get(next.notification.id)!.body, english);
  assert.equal(afterEdit.get("custom-purchase")!.body, "Your special agreement has been activated.");

  const cleared = await notifications.updateTemplate({ id: template.id, operator: "fixture", zh: {} });
  assert.ok(cleared.ok);
  const missing = await purchase();
  assert.ok(missing.created);
  const fallback = (await inbox("zh-CN")).get(missing.notification.id)!;
  assert.equal(fallback.language, "en");
  assert.equal(fallback.body, english);
  assert.equal(fallback.buttonLink, "/zh-CN/portal/courses");
});
