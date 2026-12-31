import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { chromium, expect } from "playwright/test";

type Feedback = "processing" | "received" | "review" | "unavailable";
type Reply = Feedback | "unpaid" | "declined" | "paid" | "refunded" | "failed" | "canceled" | "expired"
  | "offline" | "hold" | "foreign" | 429 | 503;

test("subscription returns reconcile only the signed-in purchase, without an order manager or payment actions", { timeout: 120_000 }, async () => {
  const bundle = await build({ stdin: { resolveDir: process.cwd(), loader: "tsx", contents: `
    import React from "react";
    import { flushSync } from "react-dom";
    import { createRoot } from "react-dom/client";
    import { PaymentReturnSync } from "./components/portal/PaymentReturnSync";
    const root = createRoot(document.getElementById("root"));
    const fixture = window.fixture = { calls: [], refreshes: 0 };
    window.mount = ({ orderId, locale, provider }) => {
      Object.assign(fixture, { provider, local: "pending", calls: [], refreshes: 0 });
      flushSync(() => root.render(<React.StrictMode>
        <PaymentReturnSync key={orderId} orderId={orderId} locale={locale}/>
      </React.StrictMode>));
    };
    window.fetch = async (path, options) => {
      const url = new URL(path, "http://portal.test");
      const post = options.method === "POST";
      const id = post ? url.pathname.split("/").at(-1) : url.searchParams.get("orderId");
      fixture.calls.push({ path, action: post ? JSON.parse(options.body).action : options.cache });
      const reply = post ? fixture.provider : fixture.local;
      if (reply === "offline") throw new Error("offline");
      if (typeof reply === "number") return Response.json({ ok: false }, { status: reply });
      if (reply === "hold") return new Promise(resolve => {
        fixture.release = () => resolve(Response.json({ ok: true, data: { order: { id, status: "paid" } } }));
      });
      const terminal = ["paid", "refunded", "failed", "canceled"].includes(reply);
      const status = reply === "expired" ? "canceled" : terminal ? reply : "pending";
      if (!post) return Response.json({ ok: true, data: { orders: [{id, status}] } });
      const actionable = reply === "unpaid" || reply === "declined";
      const feedback = reply === "review" ? "review" : null;
      const order = reply === "foreign" ? { id: "other", status: "paid" } : {
        id, status, feedback, state: actionable ? "awaiting_payment" : reply === "received" || reply === "review" ? "synchronising" : reply,
        canResume: actionable, canCancel: actionable, paymentDeclined: reply === "declined",
        paymentConfirmed: reply === "received" || reply === "review", recoveryScheduled: reply === "received",
        amountMinor: 3900, currency: "usd", expiresAt: "2030-11-03T10:00:00Z"
      };
      return Response.json({ ok: true, data: { order } });
    };
  ` }, bundle: true, write: false, platform: "browser", jsx: "automatic",
    plugins: [{ name: "next", setup(builder) {
      builder.onResolve({ filter: /^next\/navigation$/ }, args => ({ path: args.path, namespace: "fixture" }));
      builder.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({ contents:
        "const router = { refresh() { window.fixture.refreshes++ } }; export const useRouter = () => router;" }));
    } }] });
  const browser = await chromium.launch();
  try {
    for (const locale of ["en-GB", "zh-CN"] as const) {
      const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
      const errors: Error[] = [];
      page.on("pageerror", error => errors.push(error));
      await page.clock.install();
      await page.clock.pauseAt(new Date(Date.now() + 1000));
      await page.setContent('<main><div id="root"></div></main>');
      await page.addScriptTag({ content: bundle.outputFiles[0].text });
      const root = page.locator("#root");
      let sequence = 0, orderId = "";
      const mount = async (provider: Reply) => {
        orderId = "private-return-" + (++sequence);
        await page.evaluate(props => (window as any).mount(props), { orderId, locale, provider });
        await page.clock.runFor(1);
      };
      const change = async (provider: Reply, local = "pending") => {
        await page.evaluate(props => { Object.assign((window as any).fixture, props); }, { provider, local });
      };
      const verify = async (refreshes = 0) => {
        await expect(root).toBeEmpty();
        await expect(root.locator('[role="alert"], [role="status"]')).toHaveCount(0);
        await expect(root.locator("[data-order-id], button, dialog, a[href*='/orders'], a[href*='checkout']")).toHaveCount(0);
        assert.doesNotMatch(await root.innerText(), /private-return-|2030|39\.00|Pending Orders|待支付订单/);
        const actual = await page.evaluate(() => {
          const { calls, refreshes } = (window as any).fixture;
          return { calls, refreshes };
        });
        assert.equal(actual.refreshes, refreshes);
        assert.ok(actual.calls.length > 0);
        let checks = 0;
        for (const call of actual.calls) {
          if (call.action === "check") {
            checks++;
            assert.equal(call.path, `/api/my-learning/orders/${orderId}?locale=${locale}`);
          } else assert.deepEqual(call, { path: `/api/my-learning/orders?locale=${locale}&orderId=${orderId}`, action: "no-store" });
        }
        return checks;
      };

      // No order number, history, deadline, resume/cancel buttons or empty state, even for a retryable decline.
      for (const reply of ["unpaid", "declined", "expired", "failed", "canceled"] as const) {
        await mount(reply);
        await verify();
        await page.clock.runFor(31000);
        await verify();
      }
      for (const feedback of ["processing", "received", "review", "unavailable"] as const) {
        await mount(feedback);
        await verify();
      }
      for (const status of ["failed", "canceled", "paid", "refunded"] as const) {
        await mount("processing");
        await verify();
        await change("processing", status);
        await page.clock.runFor(31000);
        await verify(status === "paid" || status === "refunded" ? 1 : 0);
      }

      // A missed confirmation may recover without asking the user to manage a payment.
      for (const failure of ["offline", 429, 503] as const) {
        await mount(failure);
        await change("received");
        await page.clock.runFor(3500);
        assert.equal(await verify(), 2);
        await change("paid");
        await page.clock.runFor(30000);
        await verify(1);
      }
      await mount("review");
      await verify();
      await change("offline");
      await page.clock.runFor(31000);
      await verify();
      await mount("offline");
      await page.clock.runFor(31000);
      await verify();
      await mount("foreign");
      await page.clock.runFor(31000);
      await verify();

      // After the rapid window, refresh only from local state. Do not replay a provider check.
      await mount("processing");
      await page.clock.runFor(45000);
      await change("processing", "paid");
      await page.clock.runFor(15000);
      assert.equal(await verify(1), 4);
      await page.clock.runFor(300000);
      await verify(1);
      for (const event of ["online", "focus", "pageshow", "visibilitychange"]) {
        await mount("offline");
        await page.clock.runFor(310000);
        await change("paid", "paid");
        await page.clock.runFor(60000);
        assert.equal(await verify(), 4);
        await page.evaluate(name => {
          if (name === "pageshow") window.dispatchEvent(new PageTransitionEvent(name, { persisted: true }));
          else (name === "visibilitychange" ? document : window).dispatchEvent(new Event(name));
        }, event);
        assert.equal(await verify(1), 4);
      }

      // A slow provider lookup must not mask a local Webhook or overwrite a different purchase.
      await mount("hold");
      await verify();
      await change("hold", "paid");
      await page.clock.runFor(500);
      await verify(1);
      await page.evaluate(() => (window as any).fixture.release());
      await page.clock.runFor(31000);
      await verify(1);
      await mount("hold");
      await verify();
      await mount("review");
      await page.evaluate(() => (window as any).fixture.release());
      await page.clock.runFor(500);
      await verify();
      assert.deepEqual(errors, []);
      await page.close();
    }
  } finally { await browser.close(); }
});
