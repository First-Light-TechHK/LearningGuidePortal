import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";
import { chromium } from "playwright";

test("a broken cover falls back once and a replacement URL is displayed without remounting the card", async () => {
  const bundle = await build({
    stdin: { resolveDir: process.cwd(), loader: "tsx", contents: `
      import { createRoot } from "react-dom/client";
      import { CourseThumbnail } from "./components/portal/CourseThumbnail";
      const root = createRoot(document.getElementById("root"));
      window.replaceCover = src => root.render(<CourseThumbnail title="History" slug="history" src={src}/>);
      window.replaceCover("/broken.jpg");
    ` },
    bundle: true, write: false, platform: "browser", jsx: "automatic",
    define: { "process.env.NODE_ENV": '"production"' },
  });
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    const requested: string[] = [];
    await page.route("http://catalogue.invalid/**", route => {
      const { pathname, searchParams } = new URL(route.request().url());
      if (pathname === "/") return route.fulfill({ contentType: "text/html", body: "<!doctype html><div id='root'></div>" });
      const source = searchParams.get("url") || pathname;
      requested.push(source);
      if (source === "/broken.jpg") return route.fulfill({ status: 404, body: "" });
      return route.fulfill({ contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24"/>' });
    });
    await page.goto("http://catalogue.invalid/");
    await page.addScriptTag({ content: "window.process={env:{NODE_ENV:\"production\"}};" + bundle.outputFiles[0].text });
    await page.waitForFunction(() => document.querySelector("img")?.naturalWidth, undefined, { timeout: 3500 });
    assert.deepEqual(requested, ["/broken.jpg", "/portal/course-book.jpg"]);
    await page.evaluate(() => (window as unknown as { replaceCover: (url: string) => void }).replaceCover("/new.jpg"));
    await page.waitForFunction(() => {
      const image = document.querySelector("img");
      return image?.src.endsWith("/new.jpg") && image.naturalWidth > 0;
    }, undefined, { timeout: 3500 });
    assert.equal(await page.getByRole("img", { name: "History" }).count(), 1);
    assert.deepEqual(requested, ["/broken.jpg", "/portal/course-book.jpg", "/new.jpg"]);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});
