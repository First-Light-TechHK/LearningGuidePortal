import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";
import { chromium } from "playwright";

test("same-session media refresh never displays an earlier resource while the new one is pending", async () => {
  const bundle = await build({
    stdin: { resolveDir: process.cwd(), loader: "tsx", contents: `
      import React from "react";
      import { createRoot } from "react-dom/client";
      import { flushSync } from "react-dom";
      import { useLessonResource } from "./components/portal/useLessonResource";
      const root = createRoot(document.getElementById("root"));
      const pending = {};
      function Fixture({ source }) {
        const media = useLessonResource(source, undefined, false);
        const retained = useLessonResource(source);
        return <><output id="media">{media || "pending"}</output><output id="retained">{retained || "pending"}</output></>;
      }
      window.start = id => {
        const source = new Promise(resolve => { pending[id] = resolve; });
        flushSync(() => root.render(<Fixture source={source}/>));
      };
      window.finish = (id, value) => pending[id](value);
    ` },
    bundle: true, write: false, platform: "browser", jsx: "automatic",
  });
  const browser = await chromium.launch({ args: ["--mute-audio"] });
  try {
    const page = await browser.newPage();
    await page.setContent("<!doctype html><div id='root'></div>");
    await page.addScriptTag({ content: bundle.outputFiles[0].text });
    await page.evaluate(() => { const w = window as unknown as { start(id: string): void; finish(id: string, value: string): void }; w.start("a"); });
    await page.evaluate(() => { (window as unknown as { finish(id: string, value: string): void }).finish("a", "A"); });
    await page.waitForFunction(() => document.querySelector("#media")?.textContent === "A");
    await page.evaluate(() => { const w = window as unknown as { start(id: string): void }; w.start("b"); w.start("c"); });
    assert.equal(await page.locator("#media").textContent(), "pending");
    assert.equal(await page.locator("#retained").textContent(), "A");
    await page.evaluate(() => { const w = window as unknown as { finish(id: string, value: string): void }; w.finish("c", "C"); w.finish("b", "B"); });
    await page.waitForFunction(() => document.querySelector("#media")?.textContent === "C");
    assert.equal(await page.locator("#retained").textContent(), "C");
  } finally { await browser.close(); }
});
