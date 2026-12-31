import { test } from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { chromium } from "playwright";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { PortalProvider } from "../../components/portal/ui/PortalProvider";

// Keep an unrelated, editable child under the real provider. Both SSR and
// hydration use the same production tree as the account and course layouts.
test("hydration and toggling reduced motion preserve child identity, input and the selected animation preference", async () => {
  const html = renderToString(createElement(PortalProvider, { locale: "en-GB", children: createElement("input", { id: "draft" }) }));
  const bundle = await build({
    stdin: { resolveDir: process.cwd(), loader: "tsx", contents: `
      import React, { useEffect } from "react";
      import { createRoot, hydrateRoot } from "react-dom/client";
      import { theme } from "antd";
      import { PortalProvider } from "./components/portal/ui/PortalProvider";
      window.mounts = 0; window.errors = [];
      function Draft() {
        const { token } = theme.useToken();
        useEffect(() => { window.mounts += 1; }, []);
        useEffect(() => { window.motion = token.motion; window.duration = token.motionDurationMid; }, [token]);
        return <input id="draft"/>;
      }
      const content = <PortalProvider locale="en-GB"><Draft/></PortalProvider>;
      const root = document.getElementById("root");
      if (root.hasChildNodes()) hydrateRoot(root, content, { onRecoverableError: e => window.errors.push(String(e)) });
      else createRoot(root).render(content);
    ` },
    bundle: true, write: false, platform: "browser", jsx: "automatic", define: { "process.env.NODE_ENV": '"production"' },
  });
  const browser = await chromium.launch();
  const records = [];
  try {
    for (const hydrate of [true, false]) for (const initial of ["no-preference", "reduce"] as const) {
      const page = await browser.newPage({ reducedMotion: initial });
      await page.route("**/*", route => route.abort());
      await page.setContent('<div id="root">' + (hydrate ? html : "") + '</div>');
      if (!hydrate) await page.addScriptTag({ content: bundle.outputFiles[0].text });
      const before = await page.locator("#draft").elementHandle();
      await page.locator("#draft").fill("before hydration");
      if (hydrate) await page.addScriptTag({ content: bundle.outputFiles[0].text });
      for (const reducedMotion of [initial, initial === "reduce" ? "no-preference" : "reduce", initial] as const) {
        await page.emulateMedia({ reducedMotion });
        await page.waitForFunction(expected => (window as any).motion === expected, reducedMotion === "no-preference");
        const sample = await page.evaluate(first => ({
          retained: first === document.getElementById("draft"), value: (document.getElementById("draft") as HTMLInputElement).value,
          mounts: (window as any).mounts, duration: (window as any).duration, errors: (window as any).errors
        }), before);
        records.push({ hydrate, initial, reducedMotion, ...sample });
        await page.locator("#draft").fill("still editing");
      }
      await page.close();
    }
  } finally {
    await browser.close();
  }
  console.log(JSON.stringify(records));
  for (const [i, sample] of records.entries()) {
    assert.deepEqual(sample.errors, []);
    assert.equal(sample.retained, true);
    assert.equal(sample.mounts, 1);
    assert.equal(sample.value, i % 3 ? "still editing" : "before hydration");
    assert.equal(parseFloat(sample.duration) > 0, sample.reducedMotion === "no-preference");
  }
});
