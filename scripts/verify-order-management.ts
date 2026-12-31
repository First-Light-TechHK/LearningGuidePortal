import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createServer } from "node:net";
import { chromium, expect } from "playwright/test";
import { getMessages } from "../lib/i18n/messages";

// Production Next pages and real Session/API boundaries, with disposable local demo payments only.
async function main() {
  const repo = process.cwd(), environment = { ...process.env }, dist = process.env.NEXT_DIST_DIR || ".next-order-check";
  await readFile(path.join(repo, dist, "BUILD_ID"));
  const probe = createServer(); await new Promise<void>(resolve => probe.listen(0, "127.0.0.1", resolve));
  const port = (probe.address() as { port: number }).port, origin = `http://127.0.0.1:${port}`;
  await new Promise<void>(resolve => probe.close(() => resolve()));
  const temporary = await mkdtemp(path.join(tmpdir(), "lg-order-management-"));
  const output = path.join(repo, "test-results/order-management-production"); await mkdir(output, { recursive: true });
  Object.assign(process.env, { STORAGE_BACKEND: "local", APP_ENV: "DEV", ADMIN_HOSTS: "admin.example.test", PAYMENT_MODE: "demo", LOCAL_EMAIL_PREVIEW: "1", LOCAL_SOCIAL_LOGIN: "0",
    NEXT_DIST_DIR: dist, NEXT_PUBLIC_APP_URL: origin, SESSION_SECRET: "order-management-disposable-local-secret", STRIPE_SECRET_KEY: "" });
  process.chdir(temporary);
  let server: ReturnType<typeof spawn> | undefined, browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  try {
    const store = await import("../services/productStore");
    const buyers: Array<{ locale: "en-GB" | "zh-CN"; owner: { id: string }; paidOrderId: string; pending: { order: { id: string } }; missing: { order: { id: string } }; session: { token: string } }> = [];
    for (const locale of ["en-GB", "zh-CN"] as const) {
      const owner = await store.registerUser({ email: `orders-${locale}@example.test`, password: "Local-orders-only1", nickname: "Order Learner", locale });
      await store.verifyEmailToken(await store.issueEmailVerificationToken(owner.id));
      const source = await store.createQuote(owner.id, "epicureanism-pc-6");
      const { order: paid } = await store.completeDemoCheckout(owner.id, source.quote.id);
      const quote = await store.createQuote(owner.id, "science-pc-6"), pending = await store.createPendingDemoOrder(owner.id, quote.quote.id);
      const otherQuote = await store.createQuote(owner.id, "chinese-humanities-pc-6"), missing = await store.createPendingDemoOrder(owner.id, otherQuote.quote.id);
      buyers.push({ locale, owner, paidOrderId: paid.id, pending, missing, session: await store.createSession(owner.id) });
    }
    const file = path.join(temporary, "data/knowledge_system/learning_guide/product.json"), data = JSON.parse(await readFile(file, "utf8"));
    for (const buyer of buyers) {
      const sub = data.subscriptions.find((item: { userId: string }) => item.userId === buyer.owner.id);
      Object.assign(sub, { state: "cancel_at_period_end", cancelAtPeriodEnd: true });
      for (const id of [buyer.paidOrderId, buyer.missing.order.id]) {
        data.orders.find((order: { id: string }) => order.id === id).paymentMode = "stripe";
      }
    }
    await writeFile(file, JSON.stringify(data));
    server = spawn(process.execPath, [path.join(repo, "node_modules/next/dist/bin/next"), "start", repo, "-p", String(port), "--hostname", "127.0.0.1"], { cwd: temporary, env: process.env, windowsHide: true, stdio: "ignore" });
    let ready = false;
    for (let attempt = 0; attempt < 80; attempt++) {
      try { if ((await fetch(`${origin}/en-GB/portal/sign-in`, { signal: AbortSignal.timeout(2000) })).ok) { ready = true; break; } } catch { /* Isolated startup. */ }
      if (server.exitCode !== null) throw new Error("Isolated Next server stopped.");
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    assert.ok(ready); browser = await chromium.launch({ args: ["--disable-background-networking", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"] });
    for (const buyer of buyers) {
      const { locale, paidOrderId, pending, missing } = buyer, messages = getMessages(locale);
      const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, serviceWorkers: "block" });
      const subscriptionPath = `/${locale}/account/my-learning/subscription`;
      const paymentOrdersPath = `/${locale}/portal/payment/orders`;
      assert.equal((await context.request.get(`${origin}/api/my-learning/orders`, { maxRedirects: 0 })).status(), 401);
      const errors: string[] = [];
      await context.route("**/*", route => {
        const url = new URL(route.request().url());
        if (url.origin === origin) return route.continue();
        errors.push("Blocked non-local request to " + url.hostname);
        return route.abort();
      });
      const page = await context.newPage();
      page.on("pageerror", error => errors.push(error.message));
      const home = origin + subscriptionPath;
      const oldPaths = [origin + paymentOrdersPath, home + "/orders"];
      const section = page.locator(".subscription-design-page > section");
      const snapshot = async (name: string) => {
        await page.evaluate(() => document.fonts.ready);
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
        await page.screenshot({ path: path.join(output, `${locale}-${name}.png`), fullPage: true, animations: "disabled" });
      };
      const verifyQuiet = async () => {
        await expect(page.getByRole("heading", { name: messages.account.subscription, exact: true })).toBeVisible();
        await expect(page.locator('[data-order-id], [id="pending-orders-title"], .portal-success, a[href*="/portal/payment/orders"], a[href*="/subscription/orders"]')).toHaveCount(0);
        await expect(page.getByText(messages.subscriptionDesign.turnOnRenewal, { exact: true })).toHaveCount(0);
        await expect(section).not.toContainText(/Pending Orders|待支付订单|已关闭订单|Closed Orders|Continue payment|继续付款|查询支付状态|取消订单|Cancel order/i);
        for (const id of [pending.order.id, missing.order.id]) await expect(section).not.toContainText(id);
        await expect(section.locator('[role="status"], [role="alert"], .portal-form-error')).toHaveCount(0);
      };

      // A student who left checkout must see precisely the same account section as before purchasing.
      const visitor = await store.registerUser({ email: `first-${locale}@example.test`, password: "Local-orders-only1", nickname: "New Learner", locale });
      await store.verifyEmailToken(await store.issueEmailVerificationToken(visitor.id));
      await context.addCookies([{ name: "learning_guide_session", value: (await store.createSession(visitor.id)).token, url: origin }]);
      await page.goto(home);
      await page.getByRole("button", { name: messages.legal.rejectOptional, exact: true }).click();
      await verifyQuiet();
      await expect(section).toContainText(messages.subscriptionDesign.noSubscriptions);
      const empty = await section.innerText();
      await snapshot("empty");
      const firstQuote = await store.createQuote(visitor.id, "science-pc-6");
      const abandoned = await store.createPendingDemoOrder(visitor.id, firstQuote.quote.id);
      await page.reload();
      await verifyQuiet();
      assert.equal(await section.innerText(), empty);
      assert.equal((await store.getOrderForUser(visitor.id, abandoned.order.id))?.status, "pending");
      await snapshot("unpaid");
      await context.addCookies([{ name: "learning_guide_session", value: buyer.session.token, url: origin }]);
      const foreignId = buyers.find(item => item.owner.id !== buyer.owner.id)!.pending.order.id;
      const foreign = await context.request.post(`${origin}/api/my-learning/orders/${foreignId}`, { headers: { origin }, data: { action: "cancel" } });
      assert.equal(foreign.status(), 404);
      const evil = await context.request.post(`${origin}/api/my-learning/orders/${pending.order.id}`, { headers: { origin: "https://evil.example" }, data: { action: "cancel" } });
      assert.equal(evil.status(), 403);
      await page.goto(home);
      await expect(page.locator("[data-subscription-id]")).toHaveCount(1);
      await verifyQuiet();
      for (const oldPath of oldPaths) {
        await page.goto(oldPath);
        await expect(page).toHaveURL(home);
        await verifyQuiet();
        for (const id of [pending.order.id, paidOrderId]) {
          await page.goto(`${oldPath}?orderId=${id}&confirm=1`);
          await expect(page).toHaveURL(`${home}?orderId=${id}`);
          await verifyQuiet();
        }
      }
      await page.reload();
      await verifyQuiet();
      await context.clearCookies();
      assert.equal((await context.request.get(origin + "/api/my-learning/orders")).status(), 401);
      const fresh = await store.createSession(buyer.owner.id);
      await context.addCookies([{ name: "learning_guide_session", value: fresh.token, url: origin }]);
      await page.goto(home);
      await expect(page.locator("[data-subscription-id]")).toHaveCount(1);
      await verifyQuiet();
      const settled = await section.innerText();
      await snapshot("subscriptions");
      await page.getByRole("button", { name: messages.subscriptionDesign.paymentHistory }).click();
      await expect(page.locator('td[data-status="paid"]')).toHaveText(messages.learning.paid);
      await expect(page.locator('td[data-status]')).toHaveCount(1);
      await snapshot("history");

      // Preserve coverage for the legacy owner-only API independently of the retired UI.
      const action = (value: "resume" | "cancel") => context.request.post(
        `${origin}/api/my-learning/orders/${pending.order.id}?locale=${locale}`, { headers: { origin }, data: { action: value } });
      const resumed = await action("resume");
      assert.equal(resumed.status(), 200);
      assert.equal((await resumed.json()).data.checkoutUrl, `/${locale}/portal/payment/checkout?orderId=${pending.order.id}`);
      const cancelled = await action("cancel");
      assert.equal(cancelled.status(), 200);
      assert.equal((await cancelled.json()).data.order.status, "canceled");
      const listed = await context.request.get(`${origin}/api/my-learning/orders`);
      assert.match(listed.headers()["cache-control"], /no-store/);
      const records = (await listed.json()).data.orders;
      assert.equal(records.find((order: { id: string }) => order.id === pending.order.id).status, "canceled");
      assert.equal(records.find((order: { id: string }) => order.id === missing.order.id).status, "pending");
      assert.equal(records.some((order: { id: string }) => order.id === foreignId), false);
      await page.goto(home);
      await verifyQuiet();
      assert.equal(await section.innerText(), settled);

      // All provider states, including manual review, must leave the subscription page unchanged.
      for (const state of ["missing", "processing", "received", "review"] as const) {
        await page.goto("about:blank");
        await store.editProductData(current => {
          const order = current.orders.find(item => item.id === missing.order.id && item.userId === buyer.owner.id);
          assert.ok(order && order.status === "pending");
          const checkedAt = new Date().toISOString();
          order.paymentReview = state === "processing" ? { state, checkedAt, expiresAt: null, providerStatus: "processing", reason: null } : undefined;
          order.reconciliation = state === "received" || state === "review" ? {
            state: state === "review" ? "review" : "retry", checkedAt, retryCount: 1, paymentConfirmed: true,
            errorCode: state === "review" ? "payment_mismatch" : "provider_unavailable",
            actualCurrency: state === "review" ? "cny" : "usd", actualAmountMinor: state === "review" ? 26000 : order.amountMinor,
          } : undefined;
        });
        await page.goto(`${home}?orderId=${missing.order.id}`);
        await expect(page).toHaveURL(`${home}?orderId=${missing.order.id}`);
        await verifyQuiet();
        assert.equal(await section.innerText(), settled);
        await snapshot(state);
      }
      await page.goto(home);
      await verifyQuiet();
      assert.equal(await section.innerText(), settled);
      assert.deepEqual(errors, []);
      await context.close();
    }
    console.log("PASS: bilingual quiet subscriptions including manual review, no order links, legacy returns, D13 and owner-only order actions.");
  } finally {
    await browser?.close();
    if (server && server.exitCode === null) { const stopped = new Promise<void>(resolve => server!.once("exit", () => resolve())); server.kill(); await stopped; }
    const released = createServer();
    await new Promise<void>((resolve, reject) => released.once("error", reject).listen(port, "127.0.0.1", resolve));
    await new Promise<void>(resolve => released.close(() => resolve()));
    console.log("Released temporary port", port);
    process.chdir(repo); process.env = environment;
    const resolved = path.resolve(temporary);
    if (path.dirname(resolved) === path.resolve(tmpdir()) && path.basename(resolved).startsWith("lg-order-management-")) await rm(resolved, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
