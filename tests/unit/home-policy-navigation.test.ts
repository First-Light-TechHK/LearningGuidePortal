import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { build } from "esbuild";
import { chromium } from "playwright";
import { renderToReadableStream } from "react-dom/server";
import type { ReactElement } from "react";
import { getMessages } from "@/lib/i18n/messages";

type User = { nickname: string; email: string | null; emailVerifiedAt: string | null };
type State = { user: User | null; pathname: string };
type Page = (props: {
  params: Promise<{ locale: string }>;
  searchParams: Promise<{ returnTo?: string }>;
}) => Promise<ReactElement>;

test("home policy links remain usable on small screens and sign-in preserves safe returns", async t => {
  await mkdir("test-results", { recursive: true });
  const output = await mkdtemp(path.resolve("test-results/m06-navigation-"));
  const routes = {
    home: "portal",
    cookies: "cookie-policy",
    privacy: "privacy-policy",
    terms: "terms-of-service",
    subscription: "subscription-terms",
    signIn: "portal/sign-in",
  };
  const bundle = await build({
    entryPoints: Object.fromEntries(Object.entries(routes).map(([name, route]) => [name, `app/[locale]/${route}/page.tsx`])),
    outdir: output, bundle: true, write: false, platform: "node", format: "cjs", outExtension: { ".js": ".cjs" }, jsx: "automatic",
    external: ["react", "react/jsx-runtime", "/portal/*"], loader: { ".css": "local-css" },
    plugins: [{ name: "offline-home-entry", setup(builder) {
      builder.onResolve({ filter: /^(next\/(?:link|image|navigation)|@\/services\/(?:productAuth|productStore|adminCatalogue|oauthService|courseCoverSigning)|@\/components\/portal\/(?:CatalogueCourseCard|AccountMenu|NotificationBell|AuthForm|AuthEntryForm))$/ },
        args => ({ path: args.path, namespace: "fixture" }));
      builder.onLoad({ filter: /.*/, namespace: "fixture" }, args => {
        const sources: Record<string, string> = {
          "next/link": "import React from 'react'; export default function Link({prefetch,...props}){return React.createElement('a',props)}",
          "next/image": "import React from 'react'; export default function Image(props){return React.createElement('img',props)}",
          "next/navigation": "export const usePathname=()=>globalThis.homePolicyState.pathname,useSearchParams=()=>new URLSearchParams(),useRouter=()=>({}),redirect=href=>{throw Error(href)}",
          "@/services/productAuth": "export const currentProductUser=async()=>globalThis.homePolicyState.user,currentEmailBindingUser=currentProductUser",
          "@/services/productStore": "export const listPublishedCourses=async()=>[],getPortalContent=async()=>({categories:[],banners:{'en-GB':[],'zh-CN':[]}})",
          "@/services/adminCatalogue": "export const adminCatalogueEnabled=()=>false,getHomeBanners=async()=>null,getPopularCourseIds=async()=>({published:false,courseIds:[]})",
          "@/services/oauthService": "export const googleEnabled=()=>false,wechatEnabled=()=>false",
          "@/services/courseCoverSigning": "export const signCourseCover=async src=>src",
          "@/components/portal/AccountMenu": "import React from 'react';export const AccountMenu=({displayName})=>React.createElement('span',null,displayName)",
        };
        return { contents: sources[args.path] ?? `export const ${args.path.split("/").at(-1)}=()=>null` };
      });
    } }],
  });
  for (const file of bundle.outputFiles.filter(file => file.path.endsWith(".cjs"))) await writeFile(file.path, file.text);
  const load = createRequire(import.meta.url);
  const renderers = Object.fromEntries(Object.keys(routes).map(name => [name, load(path.join(output, `${name}.cjs`)).default as Page]));
  const css = (await Promise.all(["app/styles.css", "app/portal-design.css"].map(file => readFile(file, "utf8"))))
    .concat(bundle.outputFiles.filter(file => file.path.endsWith(".css")).map(file => file.text)).join("\n");
  const scope = globalThis as typeof globalThis & { homePolicyState: State };
  scope.homePolicyState = { user: null, pathname: "" };
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.route("**/*", async resource => {
      const url = new URL(resource.request().url());
      const [locale, ...parts] = url.pathname.slice(1).split("/");
      const route = Object.entries(routes).find(([, value]) => value === parts.join("/"))?.[0];
      if (url.hostname !== "home.test" || !route || resource.request().resourceType() !== "document") return resource.abort();
      scope.homePolicyState.pathname = url.pathname;
      const element = await renderers[route]({ params: Promise.resolve({ locale }), searchParams: Promise.resolve({}) });
      const stream = await renderToReadableStream(element);
      await stream.allReady;
      const html = await new Response(stream).text();
      return resource.fulfill({ contentType: "text/html; charset=utf-8", body: `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style>${html}` });
    });

    for (const locale of ["en-GB", "zh-CN"] as const) {
      const source = `/${locale}/portal?from=featured#why-us`;
      const user = { nickname: "Fixture learner", email: "learner@local.test", emailVerifiedAt: "2026-01-01" };
      scope.homePolicyState.user = user;
      const signIn = (returnTo: string) => renderers.signIn({ params: Promise.resolve({ locale }), searchParams: Promise.resolve({ returnTo }) });
      await assert.rejects(signIn(source), error => error instanceof Error && error.message === source);
      await assert.rejects(signIn("//outside.test"), error => error instanceof Error && error.message === `/${locale}/portal`);
      scope.homePolicyState.user = { ...user, emailVerifiedAt: null };
      await assert.rejects(signIn(source), error => error instanceof Error && error.message === `/${locale}/portal/bind-email?returnTo=${encodeURIComponent(source)}`);
      const { portal: labels, legal } = getMessages(locale);
      const policies = [
        [routes.cookies, labels.footerCookies, legal.cookiesTitle, legal.cookiesIntro],
        [routes.privacy, labels.footerPrivacy, legal.privacyTitle, legal.privacyIntro],
        [routes.terms, labels.footerTerms, legal.termsTitle, legal.termsIntro],
      ];
      for (const width of [320, 390]) {
        scope.homePolicyState.user = width === 390 ? user : null;
        await page.setViewportSize({ width, height: 740 });
        await page.goto("about:blank");
        await page.goto(`https://home.test${source}`);
        const header = page.locator(width === 390 ? ".portal-header--signed-in" : ".portal-header--visitor");
        await header.waitFor();
        for (const [route, text, title, intro] of policies) {
          const href = `/${locale}/${route}`;
          const link = page.locator(`footer a[href="${href}"]`);
          assert.equal(await link.textContent(), text);
          await link.scrollIntoViewIfNeeded();
          const box = await link.boundingBox();
          assert.ok(box && box.x >= 0 && box.x + box.width <= width + 1, `${locale}/${width}: ${href} is usable`);
          await link.click();
          await page.waitForURL(`https://home.test${href}`);
          const article = page.locator("article.legal-page");
          await article.getByRole("heading", { level: 1, name: title, exact: true }).waitFor();
          assert.equal(await article.locator(".portal-lead").textContent(), intro);
          assert.equal(await article.locator(".portal-lead").isVisible(), true);
          if (route !== routes.cookies) {
            const link = article.getByRole("link", { name: legal.subscriptionTitle, exact: true });
            assert.equal(await link.getAttribute("href"), `/${locale}/subscription-terms`);
            await link.click();
            await page.waitForURL(`https://home.test/${locale}/subscription-terms`);
            assert.equal(await article.locator("h1").innerText(), legal.subscriptionTitle);
            assert.deepEqual(await article.locator("section p").allTextContents(), legal.subscriptionBody.map(section => section.text));
            assert.equal(await article.locator('[aria-current="page"]').textContent(), legal.subscriptionTitle);
            assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
            await page.goBack();
            await page.waitForURL(`https://home.test${href}`);
          }
          await page.goBack();
          await page.waitForURL(`https://home.test${source}`);
          await header.waitFor();
        }
        t.diagnostic(`${locale} ${width}px: 3 policy entries and same-state return`);
      }
    }
  } finally {
    await browser.close();
  }
});
