import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile, mkdir } from "node:fs/promises";
import { build } from "esbuild";
import { chromium } from "playwright";
import { getMessages } from "../../lib/i18n/messages";
import { defaultPortalContent } from "../../lib/portalContent";

test("owned categories and course terms cannot be selected or submitted in either locale", async () => {
  const bundle = await build({
    stdin: { contents: `import React from 'react';import {createRoot} from 'react-dom/client';import {flushSync} from 'react-dom';import {PricingPlans} from './components/portal/PricingPlans';import {PurchasePanel} from './components/portal/PurchasePanel';import {getMessages} from './lib/i18n/messages';const root=createRoot(document.getElementById('root'));window.mount=p=>flushSync(()=>root.render(p.direct?<PurchasePanel key={p.key} {...p} copy={{buy:getMessages(p.locale).pricingDesign.subscribe,choosePlan:getMessages(p.locale).learning.choosePlan,startTrial:getMessages(p.locale).learning.startTrial}}/>:<main className="portal-page pricing-design-page"><section className="pricing-design-main"><PricingPlans key={p.key} {...p} copy={getMessages(p.locale).pricingDesign}/></section></main>));`, resolveDir: process.cwd(), loader: "tsx" },
    bundle: true, write: false, platform: "browser", jsx: "automatic", define: { "process.env.NODE_ENV": '"production"' },
    plugins: [{ name: "link", setup(b) {
      b.onResolve({ filter: /^next\/link$/ }, args => ({ path: args.path, namespace: "mock" }));
      b.onLoad({ filter: /.*/, namespace: "mock" }, () => ({ loader: "tsx", resolveDir: process.cwd(), contents: "import React from 'react';export default function Link({prefetch,...props}){return <a {...props}/>}" }));
    } }],
  });
  const plans = ["European Humanities", "Chinese Humanities", "Science"].flatMap(category => [6, 12].map(term => ({ id: `${category}-${term}`, name: `${category} ${term}`, courseId: "*", scope: "category", scopeId: category, device: "pc", termMonths: term, currency: "usd", amountMinor: term === 6 ? 3900 : 7800, alreadySubscribed: category !== "Chinese Humanities" })));
  plans.push(...[6, 12].map(term => ({ id: `everything-${term}`, name: `Everything ${term}`, courseId: "*", scope: "everything", scopeId: "*", device: "pc", termMonths: term, currency: "usd", amountMinor: 9900, alreadySubscribed: false })));
  const browser = await chromium.launch();
  await mkdir("test-results/purchase-eligibility", { recursive: true });
  try {
    for (const locale of ["en-GB", "zh-CN"] as const) {
      const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
      let quoteRequests = 0, previewUnavailable = false;
      await page.route("**/*", route => route.abort());
      let conflict = false, offline = false, confirming = false, changed = false;
      let accountSwitched = false, upgradeRequests = 0;
      const quotedPlans: string[] = [];
      await page.route("http://subscription.test/**", route => {
        if (new URL(route.request().url()).pathname === "/api/subscription/quote") {
          quoteRequests++;
          if (previewUnavailable) return route.fulfill({ status: 503, json: { code: "payment_unavailable" } });
          quotedPlans.push(route.request().postDataJSON().planId);
          if (changed) {
            const body = route.request().postDataJSON();
            if (body.kind === "purchase") return route.fulfill({ status: 409, json: { code: "subscription_changed", subscriptionId: "category-owned" } });
            assert.deepEqual(body, { kind: "upgrade", subscriptionId: "category-owned" });
            if (++upgradeRequests === 1) return route.fulfill({ status: 503, json: { code: "payment_unavailable" } });
            return route.fulfill({ json: { quote: { id: "reprice", amountMinor: 6000, currency: "usd",
              expiresAt: new Date(Date.now() + 60000).toISOString() }, resumePending: true } });
          }
          if (offline) return route.abort("internetdisconnected");
          if (confirming) return route.fulfill({ json: { quote: { id: "quote-return" }, resumePending: true } });
          if (conflict) return route.fulfill({ status: 409, json: { code: "payment_pending", blockingOrderId: "order-blocked", error: "You have an unfinished order. View order" } });
          return route.fulfill({ status: 400, contentType: "application/json", body: JSON.stringify({ ok: false, code: "already_subscribed", error: "server language differs" }) });
        }
        if (new URL(route.request().url()).pathname === "/api/purchase/checkout") {
          assert.deepEqual(route.request().postDataJSON(), { quoteId: "quote-return", locale, resumeOnly: true });
          if (accountSwitched) return route.fulfill({ status: 409, json: { code: "subscription_changed" } });
          return route.fulfill({ status: 409, json: { code: "payment_pending", blockingOrderId: "owned", checkSubscription: true } });
        }
        return route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' });
      });
      await page.goto("http://subscription.test/?planId=Science-12");
      for (const file of ["app/styles.css", "app/portal-design.css"]) await page.addStyleTag({ content: await readFile(file, "utf8") });
      await page.addScriptTag({ content: bundle.outputFiles[0].text });
      const props = { locale, key: "pricing", plans, selectedPlanId: "Science-12", categories: defaultPortalContent.categories, courseTitles: [] };
      await page.evaluate(p => (window as unknown as { mount: (p: unknown) => void }).mount(p), { ...props, key: "category-return", selectedPlanId: "Chinese Humanities-12" });
      assert.equal(await page.locator('.pricing-design-card--category').getAttribute("data-selected"), "true");
      assert.equal(await page.getByRole("button", { name: getMessages(locale).pricingDesign.year, exact: true }).getAttribute("aria-pressed"), "true");
      await page.evaluate(p => (window as unknown as { mount: (p: unknown) => void }).mount(p), props);
      assert.equal(await page.locator('.pricing-design-card--everything').getAttribute("data-selected"), "true", "an owned return plan cannot select the Category card");
      const categoryCard = page.locator(".pricing-design-card").nth(1);
      const categoryButtons = categoryCard.locator(".pricing-category-switch button");
      for (const term of [6, 12]) {
        await page.getByRole("button", { name: term === 6 ? getMessages(locale).pricingDesign.sixMonths : new RegExp(getMessages(locale).pricingDesign.year) }).click();
        assert.equal(await categoryButtons.nth(1).isDisabled(), true);
        assert.equal(await categoryButtons.nth(2).isDisabled(), true);
        assert.equal(await categoryButtons.nth(0).isDisabled(), false);
        assert.equal(await categoryButtons.nth(0).getAttribute("aria-pressed"), "true");
        assert.equal(await categoryCard.locator(".purchase-actions button").isDisabled(), false);
      }
      await page.screenshot({ path: `test-results/purchase-eligibility/${locale}-desktop.png`, fullPage: true });
      await page.setViewportSize({ width: 390, height: 844 });
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
      await page.screenshot({ path: `test-results/purchase-eligibility/${locale}-mobile.png`, fullPage: true });
      await page.evaluate(p => (window as unknown as { mount: (p: unknown) => void }).mount(p), { ...props, key: "all-owned", plans: plans.map(plan => ({ ...plan, alreadySubscribed: true })) });
      assert.equal(await categoryCard.locator('button[aria-pressed="true"]').count(), 0);
      assert.equal(await page.locator(".pricing-design-card").first().locator(".purchase-actions button").isDisabled(), true);
      assert.equal(await page.getByRole("status").count(), 2);

      const directPlans = [6, 12].map(term => ({ id: `course-${term}`, name: `Owned course ${term}`, device: "pc", termMonths: term, currency: "usd", amountMinor: 4900, alreadySubscribed: true }));
      await page.evaluate(p => (window as unknown as { mount: (p: unknown) => void }).mount(p), { direct: true, key: "course", locale, courseId: "course", plans: directPlans });
      const radios = page.getByRole("radio");
      assert.equal(await radios.count(), 2);
      assert.equal(await radios.nth(0).isDisabled(), true);
      assert.equal(await radios.nth(1).isDisabled(), true);
      assert.equal(await page.locator('input:checked').count(), 0);
      assert.equal(await page.getByRole("button", { name: getMessages(locale).pricingDesign.subscribe, exact: true }).isDisabled(), true);
      assert.equal(quoteRequests, 0);

      await page.evaluate(p => (window as unknown as { mount: (p: unknown) => void }).mount(p), { direct: true, key: "stale-page", locale, courseId: "course", allowTrial: false, plans: directPlans.map(plan => ({ ...plan, alreadySubscribed: false })) });
      await page.getByRole("button", { name: getMessages(locale).pricingDesign.subscribe, exact: true }).click();
      await page.getByRole("alert").waitFor();
      assert.equal(await page.getByRole("alert").textContent(), getMessages(locale).paymentErrors.already_subscribed);
      assert.equal(quoteRequests, 1);
      assert.ok(page.url().startsWith("http://subscription.test/"));
      assert.equal(await page.getByRole("button", { name: getMessages(locale).pricingDesign.subscribe, exact: true }).isDisabled(), false);
      // A server refresh supplies new plan objects on the same mounted panel.
      // An old login-return planId must not overwrite the user's annual choice.
      await page.evaluate(() => history.replaceState({}, "", "/?planId=everything-pc-6"));
      const termPlans = [6, 12].map(term => ({ id: `everything-pc-${term}`, name: `Everything ${term}`, device: "pc", termMonths: term, currency: "usd", amountMinor: term === 6 ? 9900 : 19800 }));
      const directProps = { direct: true, key: "term-refresh", locale, courseId: "*", allowTrial: false, plans: termPlans };
      await page.evaluate(p => (window as unknown as { mount: (p: unknown) => void }).mount(p), directProps);
      await page.getByRole("radio").nth(1).check();
      await page.evaluate(p => (window as unknown as { mount: (p: unknown) => void }).mount(p), directProps);
      assert.equal(await page.getByRole("radio").nth(1).isChecked(), true);
      await page.getByRole("button", { name: getMessages(locale).pricingDesign.subscribe, exact: true }).click();
      await page.getByRole("alert").waitFor();
      assert.equal(quotedPlans.at(-1), "everything-pc-12");
      for (const term of [6, 12, 6, 12]) {
        await page.evaluate(p => (window as unknown as { mount: (p: unknown) => void }).mount(p), { ...props, key: "term-pricing", plans: [...plans.filter(plan => plan.scope === "category"), ...termPlans.map(plan => ({ ...plan, scope:"everything", scopeId:"*", alreadySubscribed:false }))] });
        await page.getByRole("button", { name: term === 6 ? getMessages(locale).pricingDesign.sixMonths : new RegExp(getMessages(locale).pricingDesign.year) }).click();
        await page.locator(".pricing-design-card").first().locator(".purchase-actions button").click();
        await page.getByRole("alert").waitFor();
        assert.equal(quotedPlans.at(-1), `everything-pc-${term}`);
      }
      const copy = getMessages(locale);
      // Account language must not leak into the page when a resumed checkout stays blocked.
      const accountError = getMessages(locale === "en-GB" ? "zh-CN" : "en-GB").paymentErrors.payment_pending;
      const pendingRequests: unknown[] = [];
      await page.route("http://subscription.test/api/subscription/quote", route => route.fulfill({
        json: { ok: true, quote: { id: "quote-pending" }, resumePending: true },
      }), { times: 1 });
      await page.route("http://subscription.test/api/purchase/checkout", route => {
        pendingRequests.push(route.request().postDataJSON());
        return route.fulfill({
          status: 409, json: { ok: false, code: "payment_pending", error: accountError, blockingOrderId: "order-pending" },
        });
      }, { times: 4 });
      await categoryCard.locator(".purchase-actions button").click();
      await categoryCard.getByRole("alert").waitFor();
      assert.deepEqual(pendingRequests, [
        { quoteId: "quote-pending", locale, resumeOnly: true },
        ...Array.from({ length: 3 }, () => ({ quoteId: "quote-pending", locale, resumeOnly: true, recovery: true, blockingOrderId: "order-pending" })),
      ]);
      assert.equal(await categoryCard.getByRole("alert").textContent(), copy.paymentErrors.payment_unavailable);
      assert.equal(await categoryCard.getByRole("link", { name: /^(View order|查看订单)$/i }).count(), 0);
      assert.equal(await categoryCard.locator('a[href*="/payment/orders"],a[href*="/subscription/orders"]').count(), 0);

      conflict = true;
      await page.evaluate(p => (window as unknown as { mount: (p: unknown) => void }).mount(p), { ...directProps, key: "conflict", allowTrial: true });
      offline = true;
      const subscribe = page.getByRole("button", { name: copy.pricingDesign.subscribe, exact: true });
      await subscribe.click();
      await page.getByText(copy.paymentErrors.payment_unavailable, { exact: true }).waitFor();
      assert.equal(await subscribe.isEnabled(), true);
      offline = false;
      previewUnavailable = true;
      const beforeOutage = quoteRequests;
      await Promise.all([page.waitForResponse(r => r.status() === 503), subscribe.click()]);
      await page.waitForSelector(".purchase-actions button:enabled");
      assert.equal(quoteRequests, beforeOutage + 4);
      assert.equal(await page.getByRole("alert").textContent(), copy.paymentErrors.payment_unavailable);
      previewUnavailable = false;
      for (const name of [copy.learning.startTrial, copy.pricingDesign.subscribe]) {
        const before: number = quoteRequests;
        const [response] = await Promise.all([
          page.waitForResponse(r => r.url().endsWith("/api/subscription/quote")),
          page.getByRole("button", { name, exact: true }).click(),
        ]);
        assert.equal(response.status(), 409);
        assert.equal(await page.getByRole("button", { name, exact: true }).isDisabled(), true);
        await page.waitForSelector(".purchase-actions button:enabled");
        assert.equal(await page.getByRole("alert").textContent(), copy.paymentErrors.payment_unavailable);
        assert.doesNotMatch(await page.locator("body").innerText(), /unfinished order|view order|待支付订单/i);
        assert.equal(quoteRequests, before + 4);
        assert.equal(await page.locator('a[href*="/payment/orders"],a[href*="/subscription/orders"]').count(), 0);
      }
      confirming = true;
      await subscribe.click();
      await page.waitForURL(`http://subscription.test/${locale}/account/my-learning/subscription?orderId=owned`);
      changed = true;
      await page.addScriptTag({ content: bundle.outputFiles[0].text });
      await page.evaluate(p => (window as unknown as { mount: (p: unknown) => void }).mount(p), directProps);
      const beforeChange = quoteRequests;
      await subscribe.click();
      await page.waitForURL(`http://subscription.test/${locale}/portal/subscription/confirmation?quoteId=reprice`);
      assert.equal(quoteRequests, beforeChange + 3);
      assert.equal(upgradeRequests, 2);
      changed = false;
      accountSwitched = true;
      await page.addScriptTag({ content: bundle.outputFiles[0].text });
      await page.evaluate(p => (window as unknown as { mount: (p: unknown) => void }).mount(p), directProps);
      const beforeSwitch = quoteRequests;
      await subscribe.click();
      await page.waitForURL(`http://subscription.test/${locale}/subscription`);
      assert.equal(quoteRequests, beforeSwitch + 1, "never reprice a missing quote for the new account");
      await page.close();
    }
  } finally { await browser.close(); }
});
