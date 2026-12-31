import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer } from "node:http";
import { mkdtemp, mkdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { build, stop } from "esbuild";
import { chromium } from "playwright";
import nodemailer from "nodemailer";
import "sanitize-html";
import * as store from "../../services/productStore";
import { currentProductUserFromRequest } from "../../services/productAuth";
import { POST as send } from "../../app/api/auth/email-binding/request/route";
import { POST as confirm } from "../../app/api/auth/email-binding/confirm/route";
import { getMessages } from "../../lib/i18n/messages";

test("bilingual WeChat binding uses real email/API/session persistence and requires explicit confirmation", async t => {
  const cwd = process.cwd(), environment = { ...process.env }, transport = nodemailer.createTransport;
  const directory = await mkdtemp(path.join(tmpdir(), "lg-binding-browser-"));
  const mails: Array<{ text: string; to: string }> = [];
  const bundle = await build({ stdin: { resolveDir: cwd, loader: "tsx", contents: `
    import React from "react";
    import { createRoot } from "react-dom/client";
    import { flushSync } from "react-dom";
    import { EmailBindingVerification } from "./components/portal/EmailBindingVerification";
    import { EmailBindingForm } from "./components/portal/EmailBindingForm";
    const el = document.getElementById("root");
    const root = createRoot(el);
    const query = new URLSearchParams(location.search);
    const locale = location.pathname.includes("zh-CN") ? "zh-CN" : "en-GB";
    const props = { locale, returnTo: query.get("returnTo") || "/" + locale + "/account/my-learning" };
    const renderOwner = (ownerId, pendingBinding) => flushSync(() => root.render(
      <main className="portal-page portal-auth-page"><div className="portal-auth-stage"><div className="portal-auth-card">
        {location.pathname.endsWith("/verify")
          ? <EmailBindingVerification {...props} token={query.get("token") || ""} />
          : <EmailBindingForm {...props} ownerId={ownerId} pendingBinding={pendingBinding} />}
      </div></div></main>));
    window.addEventListener("render-owner", ({detail}) => renderOwner(detail.id, detail.pending));
    renderOwner(decodeURIComponent(el.dataset.owner), JSON.parse(decodeURIComponent(el.dataset.pending)));
  ` }, bundle: true, write: false, platform: "browser", jsx: "automatic", plugins: [{ name: "navigation", setup(b) {
    b.onResolve({ filter: /^next\/navigation$/ }, () => ({ path: "navigation", namespace: "stub" }));
    b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({ contents: "export const useRouter=()=>({refresh(){}})", loader: "js" }));
  } }] });
  const css = (await Promise.all(["app/styles.css", "app/portal-design.css"].map(file => readFile(file, "utf8")))).join("\n");
  let origin = "", confirmations = 0;
  const server = createServer(async (req, res) => {
    try {
      if (req.url?.startsWith("/api/auth/email-binding/")) {
        const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
        const headers = new Headers(); for (const [name, value] of Object.entries(req.headers)) if (value) headers.set(name, Array.isArray(value) ? value.join(",") : value);
        const request = new Request(origin + req.url, { method: "POST", headers, body: Buffer.concat(chunks).toString() });
        if (req.url.endsWith("/confirm")) confirmations++;
        const response = await (req.url.endsWith("/confirm") ? confirm(request) : send(request));
        res.writeHead(response.status, Object.fromEntries(response.headers)); res.end(await response.text());
      } else if (req.url === "/bundle.js") { res.setHeader("Content-Type", "text/javascript"); res.end(bundle.outputFiles[0].text); }
      else {
        const viewer = await currentProductUserFromRequest(new Request(origin + req.url, { headers: { cookie: req.headers.cookie || "" } }), true);
        const pending = viewer ? await store.getPendingEmailBinding(viewer.id) : null;
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        res.end(`<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style><div id="root" data-owner="${encodeURIComponent(viewer?.id || "")}" data-pending="${encodeURIComponent(JSON.stringify(pending))}"></div><script src="/bundle.js"></script>`);
      }
    } catch (error) { res.statusCode = 500; res.end(String(error)); }
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  nodemailer.createTransport = (() => ({ sendMail: async (mail: { text: string; to: string }) => {
    if (mail.to === "refused@example.test") return { accepted: [], rejected: [mail.to] };
    mails.push(mail);
    return { accepted: [mail.to], rejected: [] };
  } })) as unknown as typeof nodemailer.createTransport;
  process.chdir(directory);
  Object.assign(process.env, { APP_ENV: "DEV", STORAGE_BACKEND: "local", SMTP_HOST: "smtp.example.test", SMTP_USER: "fake", SMTP_PASS: "fake", NEXT_PUBLIC_APP_URL: origin });
  const browser = await chromium.launch();
  try {
    await mkdir(path.join(cwd, "test-results/email-binding"), { recursive: true });
    const delivered = async (owner: string, email: string) => {
      await store.issueEmailBinding(owner, email);
      await store.editProductData(data => {
        const link = data.emailBindingTokens.find(item => item.userId === owner)!;
        link.createdAt = new Date(Date.now() - 65_000).toISOString();
      });
    };
    const openBinding = async (name: string, pending?: string) => {
      const user = await store.getOrCreateSocialUser({ provider: "wechat", providerSubject: "wx:" + name });
      if (pending) await delivered(user.id, pending);
      const session = await store.createSession(user.id);
      const context = await browser.newContext();
      await context.addCookies([{ name: "learning_guide_session", value: session.token, url: origin }]);
      const page = await context.newPage();
      await page.goto(origin + "/en-GB/portal/bind-email");
      const render = async (id = user.id) => page.evaluate(detail => {
        window.dispatchEvent(new CustomEvent("render-owner", { detail }));
      }, { id, pending: await store.getPendingEmailBinding(id) });
      return { owner: user.id, page, context, render, field: page.locator('input[type="email"]') };
    };
    const copy = getMessages("en-GB").auth;
    const endpoint = "/api/auth/email-binding/request";
    await t.test("a switched cookie refuses the old page without sending, legacy requests remain valid", async () => {
      const { owner, context, page, field } = await openBinding("previous");
      const other = await store.getOrCreateSocialUser({ provider: "wechat", providerSubject: "wx:current" });
      const next = await store.createSession(other.id);
      await field.fill("previous@example.test");
      await context.addCookies([{ name: "learning_guide_session", value: next.token, url: origin }]);
      const count = mails.length;
      const response = page.waitForResponse(origin + endpoint);
      await page.getByRole("button", { name: copy.bindingSend, exact: true }).click();
      const result = await response;
      assert.equal(result.status(), 403);
      assert.deepEqual(await result.json(), { ok: false, code: "account_changed" });
      await page.getByRole("alert").waitFor();
      assert.equal(await page.getByRole("alert").textContent(), getMessages("en-GB").lessonBookmark.accountChanged);
      assert.equal(await page.getByText("previous@example.test", { exact: true }).count(), 0);
      assert.equal(mails.length, count);
      assert.equal(await store.getPendingEmailBinding(owner), null);
      assert.equal(await store.getPendingEmailBinding(other.id), null);
      const old = await context.request.post(origin + endpoint, { headers: { origin }, data: { email: "current@example.test" } });
      assert.equal(old.status(), 200);
      assert.equal((await store.getPendingEmailBinding(other.id))?.email, "current@example.test");
      await context.close();
    });
    await t.test("a refreshed page keeps a draft only for the same owner", async () => {
      const { owner, context, render, field } = await openBinding("draft");
      await field.fill("draft@example.test");
      await render(owner);
      assert.equal(await field.inputValue(), "draft@example.test");
      await render("another");
      assert.equal(await field.inputValue(), "");
      await context.close();
    });
    await t.test("the receipt shows the accepted recipient even when the input changes during send", async () => {
      const { owner, context, page, field } = await openBinding("held");
      const email = "recipient@example.test";
      const hold = Promise.withResolvers<void>();
      await page.route(origin + endpoint, async route => { await hold.promise; await route.continue(); });
      await field.fill(email.toUpperCase());
      const request = page.waitForRequest(origin + endpoint);
      try {
        await page.getByRole("button", { name: copy.bindingSend, exact: true }).click();
        await request;
        if (await field.isEditable()) await field.fill("late-edit@example.test");
      } finally { hold.resolve(); }
      await page.getByRole("button", { name: copy.bindingResend, exact: true }).waitFor();
      assert.equal(mails.at(-1)?.to, email);
      assert.equal((await store.getPendingEmailBinding(owner))?.email, email);
      assert.equal(await page.getByRole("status").first().textContent(), email);
      assert.equal(await page.getByRole("button", { name: copy.bindingResend, exact: true }).isDisabled(), true);
      await context.close();
    });
    await t.test("a rejected resend never leaves a revoked delivery displayed as sent", async () => {
      const email = "refused@example.test";
      const { owner, context, page, field } = await openBinding("refused", email);
      const result = page.waitForResponse(origin + endpoint);
      await page.getByRole("button", { name: copy.bindingResend, exact: true }).click();
      assert.equal((await result).status(), 503);
      await page.getByRole("alert").waitFor();
      assert.equal(await page.getByRole("alert").textContent(), copy.bindingError);
      assert.equal(await store.getPendingEmailBinding(owner), null);
      assert.equal(await page.getByText(copy.bindingSent, { exact: true }).count(), 0);
      assert.equal(await field.inputValue(), email);
      await context.close();
    });
    await t.test("refresh reflects a replacement delivery without overwriting a manual edit", async () => {
      const { owner, context, page, field, render } = await openBinding("changed", "first@example.test");
      await delivered(owner, "second@example.test");
      await render();
      assert.equal(await page.getByRole("status").first().textContent(), "second@example.test");
      await page.getByRole("button", { name: copy.bindingChange, exact: true }).click();
      await field.fill("manual@example.test");
      await delivered(owner, "third@example.test");
      await render();
      assert.equal(await field.inputValue(), "manual@example.test");
      await context.close();
    });
    await t.test("expiry on refresh returns to the input", async () => {
      const { owner, context, page, field, render } = await openBinding("expired", "expired@example.test");
      await store.editProductData(data => {
        data.emailBindingTokens.find(item => item.userId === owner)!.expiresAt = new Date(0).toISOString();
      });
      await render();
      assert.equal(await page.getByText(copy.bindingSent, { exact: true }).count(), 0);
      assert.equal(await field.inputValue(), "");
      await context.close();
    });
    for (const locale of ["en-GB", "zh-CN"] as const) {
      for (const provider of ["email", "google"] as const) {
        const email = `${locale.toLowerCase()}-${provider}@example.test`, copy = getMessages(locale).auth;
        const target = provider === "google" ? await store.getOrCreateSocialUser({ provider: "google", providerSubject: email, email }) : await store.registerUser({ email, password: "Original-password-123" });
        if (!target.emailVerifiedAt) await store.verifyEmailToken(await store.issueEmailVerificationToken(target.id));
        const source = await store.getOrCreateSocialUser({ provider: "wechat", providerSubject: `wx:${email}` });
        const session = await store.createSession(source.id);
        const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
        await context.addCookies([{ name: "learning_guide_session", value: session.token, url: origin }]);
        const page = await context.newPage(), returnTo = `/${locale}/subscription?term=6#plans`;
        await page.goto(`${origin}/${locale}/portal/bind-email?returnTo=${encodeURIComponent(returnTo)}`);
        await page.locator('input[type="email"]').fill(email);
        await page.getByRole("button", { name: copy.bindingSend, exact: true }).click();
        await page.getByText(email, { exact: true }).waitFor();
        const link = mails.at(-1)!.text.match(/http[^\s]+/)![0];
        await page.goto(link);
        await page.getByRole("button", { name: copy.bindingVerifyAction }).waitFor();
        const count = confirmations;
        await page.waitForTimeout(100);
        assert.equal(confirmations, count, "opening the email must not bind an account");
        assert.equal((await store.getOrCreateSocialUser({ provider: "wechat", providerSubject: `wx:${email}` })).id, source.id);
        await page.screenshot({ path: path.join(cwd, `test-results/email-binding/${locale}-${provider}-confirm.png`), fullPage: true });
        await page.locator("section button").evaluate(button => { (button as HTMLButtonElement).click(); (button as HTMLButtonElement).click(); });
        await page.getByRole("status").waitFor();
        assert.equal(confirmations, count + 1);
        assert.equal(await page.getByRole("status").textContent(), copy.bindingMerged);
        assert.equal(await page.getByRole("link", { name: copy.bindingContinue, exact: true }).getAttribute("href"), returnTo);
        const cookie = (await context.cookies()).find(item => item.name === "learning_guide_session")!;
        assert.equal((await store.getUserBySessionToken(cookie.value))?.id, target.id);
        assert.equal(await store.getUserBySessionToken(session.token, true), null);
        assert.equal(new URL(page.url()).searchParams.has("token"), false);
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
        await page.screenshot({ path: path.join(cwd, `test-results/email-binding/${locale}-${provider}-success.png`), fullPage: true });
        await page.goto(`${origin}/${locale}/portal/bind-email/verify?token=expired`);
        await page.getByRole("button", { name: copy.bindingVerifyAction }).click();
        await page.getByRole("alert").waitFor();
        assert.equal(await page.getByRole("alert").textContent(), copy.bindingInvalid);
        await context.close();
      }
    }
  } finally {
    await browser.close(); await new Promise<void>(resolve => server.close(() => resolve())); stop();
    nodemailer.createTransport = transport; process.chdir(cwd); process.env = environment;
    if (path.dirname(directory) === tmpdir()) await rm(directory, { recursive: true, force: true });
  }
});
