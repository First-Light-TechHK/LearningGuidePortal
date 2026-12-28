import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { build } from "esbuild";
import { chromium } from "playwright";
import sharp from "sharp";

const avatar = "/api/my-learning/avatar";

async function avatarReader() {
  const bundle = await build({
    entryPoints: ["app/api/my-learning/avatar/route.ts"], bundle: true, write: false,
    platform: "node", format: "cjs", external: ["next/server", "@/services/*"],
  });
  const require = createRequire(import.meta.url);
  const images = await Promise.all([18, 29].map(width =>
    sharp({ create: { width, height: width, channels: 3, background: "green" } }).png().toBuffer()));
  return (id: string) => {
    const handler = { exports: {} as { GET(): Promise<Response> } };
    const load = (path: string) => {
      if (path === "@/services/avatar") return { AvatarChanged: class extends Error {}, AvatarCleanupPending: class extends Error {} };
      if (path === "@/services/productAuth") return { currentProductUser: () => {
        if (id === "failed") throw new Error("internal-only");
        return id ? { id } : null;
      } };
      if (path === "@/services/productStore") return { getUserAvatar: (key: string) =>
        key === "empty" ? null : { buffer: images[key === "A" ? 0 : 1], contentType: "image/png" } };
      return require(path);
    };
    new Function("require", "module", "exports", bundle.outputFiles[0].text)(load, handler, handler.exports);
    return handler.exports.GET();
  };
}

test("two accounts in one browser never share a cached avatar", async t => {
  const get = await avatarReader();
  const server = createServer(async (req, res) => {
    if (req.url === avatar) {
      const response = await get(req.headers.cookie === "fixture=A" ? "A" : req.headers.cookie === "fixture=B" ? "B" : "");
      res.writeHead(response.status, Object.fromEntries(response.headers));
      return res.end(Buffer.from(await response.arrayBuffer()));
    }
    res.writeHead(200, { "Content-Type": "text/html", "Set-Cookie": "fixture=" + (req.url === "/a" ? "A" : "B") });
    res.end('<img src="' + avatar + '">');
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const browser = await chromium.launch();
  t.after(() => browser.close());
  // Browser routing interception disables the HTTP cache.
  const page = await browser.newPage();
  const widths = [];
  for (const path of ["/a", "/b"]) {
    await page.goto("http://127.0.0.1:" + (server.address() as AddressInfo).port + path);
    widths.push(await page.locator("img").evaluate(img => (img as HTMLImageElement).naturalWidth));
  }
  assert.deepEqual(widths, [18, 29]);
  assert.equal((await get("")).status, 401);
  assert.equal((await get("empty")).status, 404);
  const failed = await get("failed");
  assert.equal(failed.status, 503);
  assert.doesNotMatch(await failed.text(), /internal-only/);
});

function headerBundle(contents: string) {
  return build({
    stdin: { resolveDir: process.cwd(), loader: "tsx", contents },
    bundle: true, write: false, outfile: "profile.js", platform: "browser", jsx: "automatic",
    loader: { ".css": "local-css" }, define: { "process.env.NODE_ENV": '"production"' },
    plugins: [{ name: "next", setup(b) {
      b.onResolve({ filter: /^next\// }, a => ({ path: a.path, namespace: "next" }));
      b.onLoad({ filter: /.*/, namespace: "next" }, a => ({ loader: "tsx", resolveDir: process.cwd(),
        contents: a.path === "next/navigation"
          ? "const router={refresh(){}};export const useRouter=()=>router,usePathname=()=>location.pathname,useSearchParams=()=>new URLSearchParams()"
          : "export default function Link({priority,prefetch,...p}){return p.src?<img {...p}/>:<a {...p}/>}" }));
    } }],
  });
}

test("avatar removal keeps the menu and preview consistent without losing unsaved profile edits", async t => {
  const bundle = await headerBundle(`
      import {createRoot} from "react-dom/client";
      import {PortalHeader} from "./components/portal/PortalHeader";
      import {SettingsAvatarScope} from "./components/portal/SettingsAvatar";
      import {SettingsForm} from "./components/portal/SettingsForm";
      import {getMessages} from "./lib/i18n/messages";
      const locale = location.pathname.split("/")[1];
      createRoot(document.getElementById("root")).render(<SettingsAvatarScope hasAvatar version="seen-A">
        <PortalHeader locale={locale} signedIn displayName="Alex" serverUserId="A" avatarUrl="/api/my-learning/avatar"/>
        <SettingsForm uiLocale={locale} initialNickname="Alex" initialEmail="a@example.test"
          initialLocale={locale} hasAvatar copy={getMessages(locale).settingsPage} />
      </SettingsAvatarScope>);`);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const image = await readFile("public/portal/logo.png");
  for (const [locale, width] of [["en-GB", 1400], ["zh-CN", 390]] as const) {
    const page = await browser.newPage({ viewport: { width, height: 844 } });
    const versions: string[] = [];
    let deleted = false, attempts = 0, patches = 0, pending = false;
    let release!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    const me = page.waitForRequest("**/api/auth/me");
    await page.route("http://settings.test/**", async route => {
      const req = route.request(), path = new URL(req.url()).pathname;
      if (req.method() === "PATCH") patches++;
      if (path === "/api/auth/me") {
        const avatarUrl = deleted ? null : avatar;
        if (avatarUrl) await hold;
        return route.fulfill({ headers: { "X-Avatar-Version": avatarUrl ? "seen-A" : "no-picture" }, json: { ok: true, user: { id: "A", nickname: "Alex", avatarUrl } } });
      }
      if (path === avatar && req.method() === "DELETE") {
        versions.push(req.headers()["x-avatar-version"]);
        deleted = ++attempts > 1;
        const cleanupPending = pending;
        pending = false;
        return route.fulfill({ status: deleted && !cleanupPending ? 200 : 503,
          headers: { "X-Avatar-Version": deleted ? "no-picture" : "seen-A" },
          json: { ok: deleted && !cleanupPending, removed: deleted, cleanupPending } });
      }
      if (path === avatar || path === "/portal/logo.png")
        return route.fulfill({ contentType: "image/png", body: image });
      if (req.isNavigationRequest()) return route.fulfill({ contentType: "text/html", body: '<!doctype html><main class="portal-page portal-account-page settings-design-page" id="root"></main>' });
      return route.fulfill({ json: { ok: true, notifications: [], unreadCount: 0 } });
    });
    await page.goto("http://settings.test/" + locale + "/account/my-learning/settings");
    for (const path of ["app/styles.css", "app/portal-design.css"])
      await page.addStyleTag({ content: await readFile(path, "utf8") });
    await page.addStyleTag({ content: bundle.outputFiles.find(f => f.path.endsWith(".css"))!.text });
    await page.addScriptTag({ content: bundle.outputFiles.find(f => f.path.endsWith(".js"))!.text });
    const old = await me;
    const name = page.locator('input[autocomplete="name"]');
    await name.fill("Draft");
    assert.equal(await page.locator(".avatar-upload:visible,.avatar-settings .settings-hint:visible").count(), 0);
    const pair = page.locator(".avatar-preview img, .portal-header-avatar img");
    const remove = page.locator(".avatar-settings").getByRole("button");
    await remove.click();
    await page.locator(".portal-form-error[role=alert]").waitFor({ timeout: 3000 });
    assert.equal(await pair.count(), 2);
    for (const img of await pair.all()) {
      assert.ok(await img.isVisible());
      await img.evaluate(el => (el as HTMLImageElement).decode());
    }
    await remove.click();
    await page.locator(".avatar-preview img").waitFor({ state: "detached", timeout: 3000 });
    release();
    const response = await old.response();
    if (response) await response.finished();
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    assert.equal(await pair.count(), 0, locale + " removed image must disappear from both places");
    assert.equal(await page.locator(".portal-header-avatar").textContent(), "A");
    assert.equal(await name.inputValue(), "Draft");
    assert.equal(patches, 0);
    assert.equal(attempts, 2);
    assert.deepEqual(versions, ["seen-A", "seen-A"]);
    deleted = false;
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })));
    await page.locator(".avatar-preview img").waitFor({ timeout: 3000 });
    assert.equal(await pair.count(), 2);
    assert.equal(await name.inputValue(), "Draft");
    pending = true;
    await remove.click();
    await page.locator(".portal-form-error[role=alert]").waitFor({ timeout: 3000 });
    assert.equal(await pair.count(), 0);
    await remove.click();
    await remove.waitFor({ state: "detached", timeout: 3000 });
    assert.equal(versions.at(-1), "no-picture");
    assert.equal(await name.inputValue(), "Draft");
    await page.close();
  }
});

test("ordinary headers track same-name sessions and avatar changes without restoring a signed-out account", async t => {
  const bundle = await headerBundle(`
    import {createRoot} from "react-dom/client";
    import {PortalHeader} from "./components/portal/PortalHeader";
    const root = createRoot(document.getElementById("root"));
    const render = () => root.render(<PortalHeader locale="en-GB" signedIn displayName="Alex"
      avatarUrl="/api/my-learning/avatar?v=seen-A" />);
    window.addEventListener("popstate", render);
    render();`);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  const widths = [18, 29, 37];
  const images = await Promise.all(widths.map(width =>
    sharp({ create: { width, height: width, channels: 3, background: "green" } }).png().toBuffer()));
  let index = 0, loads = 0, signedIn = true, failed = false;
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  await page.route("http://menu.test/**", async route => {
    const req = route.request(), path = new URL(req.url()).pathname;
    if (req.isNavigationRequest()) return route.fulfill({ contentType: "text/html", body: '<main id="root"></main>' });
    if (path === avatar) {
      loads++;
      return route.fulfill({ contentType: "image/png", body: images[index] });
    }
    if (path === "/api/auth/me") {
      await hold;
      if (failed) return route.fulfill({ status: 503, json: { ok: false } });
      const user = signedIn ? { id: index ? "B" : "A", nickname: "Alex", avatarUrl: avatar } : null;
      return route.fulfill({ headers: user ? { "X-Avatar-Version": ["seen-A", "seen-B", "new-B"][index] } : {},
        json: { ok: true, user } });
    }
    return route.fulfill({ json: { ok: true, notifications: [], unreadCount: 0 } });
  });
  await page.goto("http://menu.test/en-GB/portal");
  const picture = (width: number) => page.waitForFunction(expected =>
    (document.querySelector(".portal-header-avatar img") as HTMLImageElement | null)?.naturalWidth === expected,
    width, { timeout: 3000 });
  await page.addScriptTag({ content: bundle.outputFiles.find(f => f.path.endsWith(".js"))!.text });
  await picture(18); // The initial server props must work before the first identity check.
  async function refresh(path?: string) {
    const response = page.waitForResponse("**/api/auth/me", { timeout: 3000 });
    if (path) await page.evaluate(next => {
      history.pushState(null, "", next);
      window.dispatchEvent(new PopStateEvent("popstate"));
    }, "/en-GB/" + path);
    else release();
    assert.equal((await response).status(), failed ? 503 : 200);
    if (signedIn) await picture(widths[index]);
    else await page.locator(".portal-header--visitor").waitFor({ timeout: 3000 });
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    assert.equal(await page.locator(".account-menu-trigger").count(), signedIn ? 1 : 0);
  }
  await refresh();
  assert.equal(loads, 1);
  index = 1;
  await refresh("help");
  index = 2;
  await refresh("terms-of-service");
  await refresh("cookie-policy");
  assert.equal(loads, 3);
  signedIn = false;
  await refresh("privacy-policy");
  failed = true;
  await refresh("portal");
  assert.equal(loads, 3);
});
