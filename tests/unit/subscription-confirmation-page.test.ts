import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { build } from "esbuild";
import { chromium } from "playwright";
import sharp from "sharp";
import { getMessages } from "../../lib/i18n/messages";
import { buildSubscriptionConfirmationDisplay } from "../../services/subscriptionConfirmationDisplay";
import type { ProductPlan, ProductQuote, ProductSubscription } from "../../services/productStore";

test("Category, Everything and Upgrade confirmations match the design and retain consent, retry and checkout boundaries", async () => {
  const emptyCheckbox = await sharp(await readFile("public/portal/subscription-confirmation/checkbox.svg")).ensureAlpha().extract({ left: 6, top: 6, width: 8, height: 8 }).raw().toBuffer();
  assert.equal(emptyCheckbox.some((value, index) => index % 4 === 3 && value > 0), false, "Unchecked checkbox must have an empty centre");
  const bundle = await build({
    stdin: { resolveDir: process.cwd(), loader: "tsx", contents: `
      import React from 'react';
      import {createRoot} from 'react-dom/client';
      import {flushSync} from 'react-dom';
      import {SubscriptionConfirmation} from './components/portal/SubscriptionConfirmation';
      import {PricingPlans} from './components/portal/PricingPlans';
      import {getMessages} from './lib/i18n/messages';
      const root = createRoot(document.getElementById('root'));
      window.mount = ({pricing, ...props}) => flushSync(() => root.render(<>
        {pricing && <PricingPlans {...pricing} locale={props.locale} copy={getMessages(props.locale).pricingDesign}/>}
        <SubscriptionConfirmation key={props.key} {...props} copy={getMessages(props.locale).portal.subscriptionConfirmation}/>
      </>));` },
    bundle: true, write: false, platform: "browser", jsx: "automatic", define: { "process.env.NODE_ENV": '"production"' },
    plugins: [{ name: "next", setup(b) {
      b.onResolve({ filter: /^next\/(image|link)$/ }, args => ({ path: args.path, namespace: "mock" }));
      b.onLoad({ filter: /.*/, namespace: "mock" }, args => ({ loader: "tsx", resolveDir: process.cwd(), contents: args.path === "next/link" ? "import React from 'react';export default function Link({prefetch,...props}){return <a {...props}/>}" : "import React from 'react';export default function Image(props){return <img {...props}/>}" }));
    } }],
  });
  const output = "test-results/subscription-confirmation"; await mkdir(output, { recursive: true });
  const browser = await chromium.launch();
  try {
    for (const choice of ["same", "other", "everything"] as const) {
      const page = await browser.newPage();
      const base = "http://confirmation.test/en-GB/portal/subscription/confirmation?quoteId=";
      const calls: unknown[] = [];
      await page.route("**/*", route => route.abort());
      await page.route("http://confirmation.test/**", route => {
        const pathname = new URL(route.request().url()).pathname;
        if (pathname.startsWith("/api/")) {
          calls.push({ pathname, body: route.request().postDataJSON() });
          return route.fulfill({ json: { quote: { id: "fresh" } } });
        }
        if (pathname.endsWith(".svg")) return route.fulfill({ contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg"/>' });
        return route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' });
      });
      await page.goto(base + "old");
      await page.addScriptTag({ content: bundle.outputFiles[0].text });
      const categories = ["European Humanities", "Science"].map(id => ({ id, labels: { "en-GB": id } }));
      const plans = [...categories.map(c => c.id), "*"].map(scopeId => ({
        id: scopeId === "*" ? "everything" : scopeId, scope: scopeId === "*" ? "everything" : "category",
        scopeId, name: scopeId, device: "pc", termMonths: 6, amountMinor: 3900, currency: "usd",
      }));
      const props = {
        locale: "en-GB", plan: plans[0], planHeading: "Category", planSubtitle: plans[0].name,
        quote: { id: "old", kind: "purchase", amountMinor: 3900, currency: "usd" },
        pricing: { plans, categories, selectedPlanId: plans[0].id, courseTitles: [] },
      };
      await page.evaluate(p => (window as any).mount(p), props);
      await page.getByRole("dialog").waitFor();
      for (const input of await page.getByRole("checkbox").all()) await input.check();
      await page.evaluate(useEscape => {
        const dialog = document.querySelector("dialog")!;
        const trigger = useEscape ? dialog : dialog.querySelector(".confirmation-close")!;
        trigger.addEventListener(useEscape ? "cancel" : "click", () => {
          const start = performance.now();
          (window as any).closedFrame = new Promise(resolve => requestAnimationFrame(() => {
            resolve({ elapsed: performance.now() - start, open: dialog.matches(":modal"), overflow: document.body.style.overflow });
          }));
        }, { once: true });
      }, choice === "other");
      if (choice === "other") await page.keyboard.press("Escape");
      else await page.locator(".confirmation-close").click();
      const frame = await page.evaluate(() => (window as any).closedFrame);
      assert.equal(frame.open, false);
      assert.equal(frame.overflow, "");
      console.info(`Dismiss before next frame (${choice}): ${frame.elapsed.toFixed(1)} ms`);
      const card = page.locator(choice === "everything" ? ".pricing-design-card--everything" : ".pricing-design-card--category");
      if (choice === "other") await card.getByRole("button", { name: "Science", exact: true }).click();
      await card.locator(".purchase-actions button").click();
      await page.waitForURL(base + "fresh");
      const planId = choice === "same" ? "European Humanities" : choice === "other" ? "Science" : "everything";
      assert.deepEqual(calls, [{ pathname: "/api/subscription/quote", body: { kind: "purchase", planId } }]);
      await page.close();
    }
    for (const locale of ["en-GB", "zh-CN"] as const) {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1024 }, timezoneId: locale === "en-GB" ? "America/Los_Angeles" : "Asia/Shanghai" }), messages = getMessages(locale);
    await page.route("**/*", route => route.abort());
    const errors: string[] = [], requests: unknown[] = []; let responseStatus = 409, release: (() => void) | undefined;
    page.on("pageerror", error => errors.push(error.message));
    await page.route("http://confirmation.test/**", async route => {
      const pathname = new URL(route.request().url()).pathname;
      if (pathname.startsWith("/portal/")) return route.fulfill({ body: await readFile(path.join("public", pathname)), contentType: "image/svg+xml" });
      if (pathname === "/api/subscription/quote") return route.fulfill({ status: 409, json: { code: "quote_expired" } });
      if (pathname === "/api/purchase/checkout" || pathname === "/api/trial") {
        requests.push({ pathname, body: route.request().postDataJSON() });
        if (responseStatus === 0) return route.abort("internetdisconnected");
        if (responseStatus === 202) await new Promise<void>(resolve => { release = resolve; });
        return route.fulfill({ status: responseStatus === 202 ? 409 : responseStatus, json: responseStatus === 200 ? { checkoutUrl: `http://confirmation.test/${locale}/paid` } : { code: "quote_expired" } });
      }
      return route.fulfill({ contentType: "text/html", body: '<!doctype html><div id="root"></div>' });
    });
    const confirmationUrl = `http://confirmation.test/${locale}/portal/subscription/confirmation?quoteId=quote`;
    await page.goto(confirmationUrl);
    const historyLength = await page.evaluate(() => history.length);
    for (const file of ["app/styles.css", "app/portal-design.css"]) await page.addStyleTag({ content: await readFile(file, "utf8") });
    for (const weight of [400, 500, 600, 700]) { const font = (await readFile(`node_modules/@fontsource/inter/files/inter-latin-${weight}-normal.woff2`)).toString("base64"); await page.addStyleTag({ content: `@font-face{font-family:Inter;src:url(data:font/woff2;base64,${font});font-weight:${weight}}` }); }
    await page.addScriptTag({ content: bundle.outputFiles[0].text });
    const mount = async (kind: "category" | "everything" | "upgrade" | "trial", adjustmentsMinor = 0, categoryName?: string) => {
      const plan = { id: kind === "category" ? "category-pc-6" : "everything-pc-6", name: kind === "category" ? "Category" : "Everything", scope: kind === "category" ? "category" : "everything", courseId: "*", termMonths: 6, device: "pc", amountMinor: kind === "category" ? 3900 : 9900, aiPoints: kind === "category" ? 500 : 1500, currency: "usd" } as ProductPlan;
      const quote = { id: "quote", kind: kind === "upgrade" ? "upgrade" : kind === "trial" ? "trial" : "purchase", amountMinor: kind === "upgrade" ? 3586 + adjustmentsMinor : kind === "trial" ? 0 : plan.amountMinor, currency: "usd", createdAt: "2026-10-13T00:00:00Z", sourceSubscriptionId: kind === "upgrade" ? "source" : undefined, upgradeProration: kind === "upgrade" ? { periodEnd: Date.parse("2027-01-31T16:00:00Z") / 1000, prorationDate: Date.parse("2026-10-14T00:00:00Z") / 1000, debitMinor: 5918, creditMinor: 2332, adjustmentsMinor } : undefined } as ProductQuote;
      if (quote.kind === "purchase") {
        quote.price = { stripePriceId: "price_mock", lookupKey: "mock", currency: "usd", termMonths: 6, amountMinor: plan.amountMinor,
          billingPeriod: kind === "category" ? { interval: "day", intervalCount: 6 } : { interval: "month", intervalCount: 6 } };
        quote.stripeSubscriptionPreview = { stripePriceId: "price_mock", amountDueMinor: plan.amountMinor, currency: "usd",
          periodStart: Date.parse(kind === "category" ? "2027-04-07T18:00:00Z" : "2026-10-13T18:00:00Z") / 1000, periodEnd: Date.parse("2027-04-13T18:00:00Z") / 1000 };
      }
      const source = kind === "upgrade" ? { validTo: "2027-01-31T16:00:00Z" } as ProductSubscription : undefined;
      const category = categoryName ?? (locale === "en-GB" ? "Chinese Humanities" : "中国人文");
      const display = buildSubscriptionConfirmationDisplay({ quote, plan, categoryCount: 3, source, sourcePlan: { ...plan, aiPoints: 500 }, sourceCategory: category });
      await page.evaluate(url => history.replaceState(null, "", url), confirmationUrl);
      await page.evaluate(props => (window as any).mount(props), { key: `${locale}-${kind}-${adjustmentsMinor}-${category}`, locale, quote, plan, display, planHeading: kind === "category" ? messages.pricingDesign.category : messages.pricingDesign.everything, planSubtitle: kind === "category" ? category : undefined, scopeDescription: messages.pricingDesign.categoryCourses, upgradeSource: source ? { name: category, validTo: source.validTo } : undefined });
      await page.getByRole("dialog").waitFor();
      await page.evaluate(() => document.fonts.ready);
      return display;
    };
    const dialog = page.getByRole("dialog"), submit = page.locator(".confirmation-actions button");
    await page.evaluate(() => { document.body.style.overflow = "auto"; });
    const assertDismissed = async (target: string) => {
      assert.equal(page.url(), `http://confirmation.test${target}`);
      assert.equal(await page.evaluate(() => history.length), historyLength);
      assert.equal(await dialog.isVisible(), false);
      assert.equal(await page.evaluate(() => document.body.style.overflow), "auto");
      assert.equal(requests.length, 0);
    };
    for (const name of locale === "en-GB" ? ["European Humanities", "Science"] : ["欧洲人文", "科学"]) {
      await mount("category", 0, name);
      assert.equal(await page.locator(".confirmation-plan h2").innerText(), name);
      await page.locator(".confirmation-close").click();
      await assertDismissed(`/${locale}/subscription?planId=category-pc-6`);
      await mount("upgrade", 0, name);
      assert.equal(await page.locator(".upgrade-source strong").innerText(), name);
      assert.ok((await page.locator(".upgrade-price").innerText()).includes(name));
      assert.ok((await page.locator(".upgrade-renewal-note").innerText()).includes(name));
    }
    for (const kind of ["category", "everything", "upgrade"] as const) {
      await page.setViewportSize({ width: 1440, height: 1024 }); await mount(kind);
      assert.equal(await page.getByRole("checkbox").count(), 3);
      assert.equal(await page.locator('input:checked').count(), 0);
      assert.equal(await submit.isDisabled(), true);
      const details = messages.confirmationDetails;
      assert.equal(await submit.textContent(), details.continuePayment);
      assert.deepEqual(await page.locator(".subscription-consents label").allTextContents(), [
        details.refund, details.renewal, details.authorisation.replace("{terms}", details.terms)
          .replace("{privacy}", details.privacy).replace("{subscription}", details.subscription)
      ]);
      const links = dialog.getByRole("link");
      const topics = ["terms", "privacy", "subscription"] as const;
      const slugs = ["terms-of-service", "privacy-policy", "subscription-terms"];
      const policy = page.locator("dialog.policy-dialog");
      const other = locale === "en-GB" ? "zh-CN" : "en-GB";
      const partial = page.locator(".subscription-consents input").first();
      await partial.check();
      for (const [index, topic] of topics.entries()) {
        const trigger = page.locator(".subscription-consents a").nth(index);
        assert.equal(await trigger.getAttribute("href"), `/${locale}/${slugs[index]}`);
        assert.equal(await trigger.getAttribute("aria-haspopup"), "dialog");
        const before = page.url();
        await trigger.click();
        await policy.waitFor();
        assert.equal(await policy.locator("h1").textContent(), messages.legal[`${topic}Title`]);
        assert.deepEqual(await policy.locator("section p").allTextContents(), messages.legal[`${topic}Body`].map(s => s.text));
        await policy.locator(".policy-text").evaluate(el => el.scrollTop = el.scrollHeight);
        await policy.locator(`button[lang="${other}"]`).click();
        assert.equal(await policy.locator("h1").textContent(), getMessages(other).legal[`${topic}Title`]);
        assert.equal(await policy.locator(".policy-text").evaluate(el => el.scrollTop), 0);
        for (const width of [1024, 320]) {
          await page.setViewportSize({ width, height: width === 320 ? 640 : 900 });
          assert.ok(await policy.evaluate(el => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().bottom <= innerHeight));
          assert.ok(await policy.locator(".policy-text").evaluate(el => el.scrollWidth <= el.clientWidth));
          if (kind === "category") await page.screenshot({ path: `${output}/policy-${topic}-${other}-${width}.png` });
        }
        await policy.locator("nav button").nth((index + 1) % 3).click();
        assert.equal(await policy.locator("h1").textContent(), getMessages(other).legal[`${topics[(index + 1) % 3]}Title`]);
        await policy.locator(".policy-text").focus();
        await page.keyboard.press("Tab");
        assert.equal(await policy.locator("button").first().evaluate(el => el === document.activeElement), true);
        if (index === 1) await policy.locator(".policy-close").click();
        else await page.keyboard.press("Escape");
        await policy.waitFor({ state: "detached" });
        await page.waitForFunction(i => document.querySelectorAll(".subscription-consents a")[i] === document.activeElement, index);
        assert.equal(page.url(), before);
        assert.equal(await page.locator("dialog.subscription-confirmation[open]").count(), 1);
        assert.equal(await page.locator("input:checked").count(), 1);
        assert.equal(await partial.isChecked(), true);
        assert.equal(await submit.isDisabled(), true);
        assert.equal(requests.length, 0);
        await page.setViewportSize({ width: 1440, height: 1024 });
      }
      await partial.uncheck();
      await dialog.focus();
      assert.equal(await page.locator(kind === "upgrade" ? ".upgrade-target p" : ".confirmation-benefits p:last-child").innerText(),
        kind === "upgrade" ? messages.upgradeConfirmation.tutor : details.tutor);
      assert.equal(await page.locator('img[src$="/checkbox.svg"]').count(), 3);
      await page.keyboard.press("Tab");
      assert.equal(await page.locator(".confirmation-close").evaluate(e => e === document.activeElement), true);
      await page.keyboard.press("Shift+Tab");
      assert.equal(await links.last().evaluate(e => e === document.activeElement), true);
      await page.keyboard.press("Shift+Tab");
      await page.keyboard.press("Shift+Tab");
      await page.keyboard.press("Shift+Tab");
      assert.equal(await page.getByRole("checkbox").last().evaluate(e => e === document.activeElement), true);
      await dialog.focus();
      await page.screenshot({ path: `${output}/${locale}-${kind}-desktop.png`, fullPage: true });
      const geometry = await dialog.evaluate(e => { const r = e.getBoundingClientRect(), s = getComputedStyle(e); return { x: r.x, y: r.y, width: r.width, height: r.height, radius: s.borderRadius, backdrop: getComputedStyle(e, "::backdrop").backgroundColor }; });
      assert.deepEqual(geometry, { x: 292, y: 120, width: 856, height: kind === "upgrade" ? 870 : 850, radius: "20px", backdrop: "rgba(0, 0, 0, 0.4)" });
      const card = page.locator(kind === "upgrade" ? ".upgrade-summary" : ".confirmation-plan");
      const box = (await card.boundingBox())!;
      assert.equal(box.x, 392); assert.equal(box.width, 656); assert.equal(box.y, kind === "upgrade" ? 276 : 246); assert.equal(box.height, kind === "upgrade" ? 212 : 193);
      if (kind === "upgrade") {
        assert.equal(await page.locator(".upgrade-source strong").innerText(), locale === "en-GB" ? "Chinese Humanities" : "中国人文");
        assert.ok((await page.locator(".upgrade-validity").textContent())?.includes(locale === "en-GB" ? "31 Jan 2027" : "2027年1月31日"));
        assert.ok((await page.locator(".upgrade-renewal-note").textContent())?.includes(locale === "en-GB" ? "1 Feb 2027" : "2027年2月1日"));
      }
      if (kind !== "upgrade") {
        assert.match(await page.locator(".confirmation-payment").textContent() || "", /2027/);
        const termDates = await page.locator(".confirmation-payment-grid dd").last().textContent();
        const renewal = locale === "en-GB" ? "14 Apr 2027" : "2027年4月14日";
        const expected = kind === "category" ? (locale === "en-GB" ? "6 days" : "6 天") : (locale === "en-GB" ? "6 months" : "6 个月");
        const start = kind === "category" ? (locale === "en-GB" ? "8 Apr 2027" : "2027年4月8日") : (locale === "en-GB" ? "14 Oct 2026" : "2026年10月14日");
        const range = `${start} – ${renewal}`;
        assert.equal(termDates, range);
        const subtitle = kind === "category" ? messages.pricingDesign.category : details.allCategories.replace("{count}", "3");
        assert.equal(await page.locator(".confirmation-plan-chip").textContent(), `${subtitle} · ${expected}`);
        assert.equal(await page.locator(".confirmation-payment-grid p").first().textContent(), details.chargedToday);
        assert.equal(await page.locator(".confirmation-payment-grid p").last().textContent(), details.startsToday);
        assert.equal(await page.locator(".confirmation-renewal-grid dd").last().textContent(),
          details.recurring.replace("{price}", kind === "category" ? "US$39.00" : "US$99.00").replace("{period}", expected));
        assert.equal(await page.locator(".confirmation-renewal-grid dt").first().textContent(), details.nextCharge);
        assert.equal(await page.locator(".confirmation-renewal-grid dd").first().textContent(), renewal);
      } else {
        assert.match(await page.locator(".upgrade-price").textContent() || "", /110/);
        assert.ok((await page.locator(".upgrade-price").textContent())?.includes("+ US$59.18"));
        assert.ok((await page.locator(".upgrade-price").textContent())?.includes("− US$23.32"));
        assert.match(await page.locator(".upgrade-total").textContent() || "", /US\$35\.86/);
      }
      await dialog.locator("img").evaluateAll(async images => Promise.all(images.map(image => (image as HTMLImageElement).decode())));
      for (const icon of await dialog.locator("img").all()) assert.equal(await icon.evaluate(e => { const img = e as HTMLImageElement, r = img.getBoundingClientRect(); return img.complete && img.naturalWidth > 0 && r.width === Number(img.width) && r.height === Number(img.height); }), true);
      assert.equal(await submit.evaluate(e => e.getBoundingClientRect().width), 200);
      await page.screenshot({ path: `${output}/${locale}-${kind}-desktop.png`, fullPage: true });
      for (const input of await page.getByRole("checkbox").all()) await input.check();
      assert.equal(await submit.isEnabled(), true);
      await page.waitForFunction(() => getComputedStyle(document.querySelector(".confirmation-actions button")!).backgroundColor === "rgb(21, 93, 252)");
      assert.equal(await page.locator('img[src$="checkbox-checked.svg"]').count(), 3);
      await page.screenshot({ path: `${output}/${locale}-${kind}-checked.png`, fullPage: true });
      for (const [width, height] of [[390, 844], [320, 700], [1440, 700]]) {
        await page.setViewportSize({ width, height });
        assert.equal(await dialog.evaluate(e => e.scrollWidth > e.clientWidth || e.getBoundingClientRect().right > innerWidth), false);
        await submit.scrollIntoViewIfNeeded(); assert.equal(await submit.isVisible(), true);
        assert.ok((await dialog.boundingBox())!.height <= height - 24);
        if (width === 390) {
          await page.screenshot({ path: `${output}/${locale}-${kind}-mobile.png`, fullPage: true });
          await dialog.evaluate(e => e.scrollTop = 0);
          await page.screenshot({ path: `${output}/${locale}-${kind}-mobile-top.png`, fullPage: true });
        }
      }
      await page.setViewportSize({ width: 1440, height: 1024 });
      await page.keyboard.press("Escape");
      await assertDismissed(kind === "upgrade" ? `/${locale}/subscription?upgradeFrom=source` : `/${locale}/subscription?planId=${kind === "category" ? "category-pc-6" : "everything-pc-6"}`);
    }
    await mount("upgrade", 586); assert.match(await page.locator(".upgrade-price").textContent() || "", /US\$5\.86/);
    assert.match(await page.locator(".upgrade-total").textContent() || "", /US\$41\.72/);
    for (const input of await page.getByRole("checkbox").all()) await input.check();
    responseStatus = 202;
    const pendingRequest = page.waitForRequest(r => r.url().endsWith("/api/purchase/checkout"));
    await submit.evaluate((e: HTMLButtonElement) => { e.click(); e.click(); });
    await pendingRequest;
    for (let attempt = 0; !release && attempt < 50; attempt++) await page.waitForTimeout(10);
    assert.equal(requests.length, 1); assert.equal(await submit.isDisabled(), true);
    assert.equal(await page.getByRole("checkbox").first().isDisabled(), true);
    assert.equal(await page.locator(".confirmation-close").isDisabled(), true);
    await page.keyboard.press("Escape"); assert.equal(page.url(), confirmationUrl);
    assert.equal(await dialog.isVisible(), true);
    assert.equal(await page.evaluate(() => document.body.style.overflow), "hidden");
    release!(); await page.getByRole("alert").waitFor();
    assert.equal(await page.getByRole("alert").textContent(), messages.paymentErrors.quote_expired);
    assert.deepEqual(requests[0], { pathname: "/api/purchase/checkout", body: { quoteId: "quote", locale, consents: { renewal: true, terms: true, refund: true } } });
    assert.equal(await submit.isEnabled(), true);
    responseStatus = 0;
    await submit.click();
    await page.getByText(messages.paymentErrors.payment_unavailable, { exact: true }).waitFor();
    assert.equal(await submit.isEnabled(), true);
    responseStatus = 409;
    await submit.click();
    await page.getByText(messages.paymentErrors.quote_expired, { exact: true }).waitFor();
    assert.deepEqual(requests[1], requests[0]);
    assert.deepEqual(requests.slice(2, 5), Array.from({ length: 3 }, () => ({
      pathname: "/api/purchase/checkout", body: { quoteId: "quote", locale, resumeOnly: true, recovery: true }
    })));
    assert.deepEqual(requests[5], requests[0]);
    await mount("trial"); assert.equal(await page.locator(".confirmation-payment-grid").getByText(messages.confirmationDetails.trialDates).count(), 1);
    for (const input of await page.getByRole("checkbox").all()) await input.check();
    responseStatus = 409; await submit.click(); await page.getByRole("alert").waitFor();
    assert.equal((requests.at(-1) as any).pathname, "/api/trial");
    responseStatus = 401; await submit.click(); await page.waitForURL(`**/${locale}/portal/sign-in?returnTo=*`);
    assert.equal(new URL(page.url()).searchParams.get("returnTo"), `/${locale}/portal/subscription/confirmation?quoteId=quote`);
    assert.deepEqual(errors, []); await page.close();
  } } finally { await browser.close(); }
});
