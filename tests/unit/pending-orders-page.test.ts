import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { chromium } from "playwright/test";

test("Trial activation returns render nothing, check only the owned order and refresh once on settlement", { timeout: 120_000 }, async () => {
  const bundle = await build({ stdin: { resolveDir: process.cwd(), loader: "tsx", contents: `
    import React from "react";
    import { flushSync } from "react-dom";
    import { createRoot } from "react-dom/client";
    import { PaymentReturnSync } from "./components/portal/PaymentReturnSync";
    const root = createRoot(document.getElementById("root"));
    let state;
    window.mount = ({ locale, provider, local = "pending" }) => {
      state = window.fixture = { calls: [], refreshes: 0, provider, local };
      flushSync(() => root.render(<React.StrictMode><PaymentReturnSync orderId="return" locale={locale} /></React.StrictMode>));
    };
    window.stopSync = () => flushSync(() => root.render(null));
    window.fetch = async (path, options) => {
      const post = options.method === "POST";
      const reply = post ? state.provider : state.local;
      state.signal = options.signal;
      state.calls.push({ path, action: post ? JSON.parse(options.body).action : options.cache });
      if (reply === "hold") return new Promise(resolve => {
        state.release = () => resolve(Response.json({ ok: true, data: { order: { id: "return", status: "paid" } } }));
      });
      if (reply === "offline") throw new Error("network unavailable");
      if (typeof reply === "number") return Response.json({ ok: false }, { status: reply });
      const order = reply === "foreign" ? { id: "other", status: "paid" }
        : { id: "return", status: reply, ...(post && reply === "pending" && { state: "processing", feedback: "processing" }) };
      return Response.json({ ok: true, data: post ? { order } : { orders: [order] } });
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
      const page = await browser.newPage({ viewport: { width: locale === "en-GB" ? 1100 : 320, height: 900 } });
      const errors: Error[] = [];
      page.on("pageerror", error => errors.push(error));
      await page.clock.install();
      await page.clock.pauseAt(new Date(Date.now() + 1000));
      await page.setContent('<main><div id="root"></div></main>');
      await page.addScriptTag({ content: bundle.outputFiles[0].text });
      const mount = async (provider: string | number, local = "pending") => {
        await page.evaluate(props => (window as any).mount(props), { locale, provider, local });
        await page.clock.runFor(1);
      };
      const stop = () => page.evaluate(() => (window as any).stopSync());
      const status = async () => {
        const result = await page.evaluate(() => {
          const { refreshes, calls, signal } = (window as any).fixture;
          return { refreshes, calls, stopped: signal.aborted, html: document.getElementById("root")!.innerHTML };
        });
        assert.equal(result.html, "");
        for (const call of result.calls) {
          if (call.action === "check") assert.equal(call.path, `/api/my-learning/orders/return?locale=${locale}`);
          else assert.deepEqual(call, { path: `/api/my-learning/orders?locale=${locale}&orderId=return`, action: "no-store" });
        }
        return result;
      };

      for (const reply of ["paid", "refunded", "failed", "canceled", 401, 403, 404]) {
        await mount(reply);
        await page.clock.runFor(31000);
        const result = await status();
        assert.equal(result.calls.length, 1);
        assert.equal(result.stopped, true);
        assert.equal(result.refreshes, ["paid", "refunded"].includes(String(reply)) ? 1 : 0);
        await stop();
      }

      for (const reply of ["pending", "offline", "foreign", 429, 503]) {
        await mount(reply, "foreign");
        assert.equal((await status()).stopped, false);
        await page.clock.runFor(30001);
        const result = await status();
        assert.equal(result.stopped, true);
        assert.equal(result.refreshes, 0);
        assert.equal(result.calls.filter((call: { action: string }) => call.action === "check").length, 4);
        assert.ok(result.calls.length > 4);
        await page.clock.runFor(10000);
        assert.deepEqual(await status(), result);
        await stop();
      }

      // A committed Webhook wins even if Stripe is slow. A late response cannot refresh twice.
      await mount("hold");
      await page.clock.runFor(5000);
      const pending = await status();
      assert.equal(pending.refreshes, 0);
      assert.equal(pending.calls.filter((call: { action: string }) => call.action === "check").length, 1);
      await page.evaluate(() => { (window as any).fixture.local = "paid"; });
      await page.clock.runFor(500);
      const committed = await status();
      assert.equal(committed.refreshes, 1);
      assert.equal(committed.stopped, true);
      await page.evaluate(() => (window as any).fixture.release());
      await page.clock.runFor(31000);
      assert.deepEqual(await status(), committed);
      await stop();

      await mount("hold");
      await stop();
      await page.evaluate(() => (window as any).fixture.release());
      await page.clock.runFor(31000);
      const unmounted = await status();
      assert.equal(unmounted.calls.length, 1);
      assert.equal(unmounted.stopped, true);
      assert.equal(unmounted.refreshes, 0);
      assert.deepEqual(errors, []);
      await page.close();
    }
  } finally { await browser.close(); }
});
