import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";
import { chromium } from "playwright";

test("Portal rich lesson editor preserves whitelisted data-font spans, blocks and formatting marks", async () => {
  const bundle = await build({
    stdin: {
      resolveDir: process.cwd(),
      loader: "tsx",
      contents: `import React from 'react';import {createRoot} from 'react-dom/client';import {flushSync} from 'react-dom';import {RichLessonEditor} from './components/portal/RichLessonEditor';const root=createRoot(document.getElementById('root'));window.mount=p=>flushSync(()=>root.render(<RichLessonEditor key={p.key} {...p}/>));`,
    },
    bundle: true,
    write: false,
    outfile: "rich-lesson-fonts.js",
    platform: "browser",
    jsx: "automatic",
    loader: { ".css": "local-css", ".woff2": "dataurl" },
    define: { "process.env.NODE_ENV": '"production"' },
    plugins: [{
      name: "next",
      setup(builder) {
        builder.onResolve({ filter: /^next\// }, args => ({ path: args.path, namespace: "mock" }));
        builder.onLoad({ filter: /.*/, namespace: "mock" }, () => ({ loader: "tsx", resolveDir: process.cwd(), contents: "export default ()=>()=>null" }));
      },
    }],
  });

  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.route("http://editor.test/**", route => route.fulfill({ contentType: "text/html", body: '<!doctype html><div id="root"></div>' }));
    await page.goto("http://editor.test/");
    await page.addScriptTag({ content: bundle.outputFiles.find(file => file.path.endsWith("js"))!.text });
    await page.addScriptTag({ content: "window.saved = ''; window.recordSaved = function (html) { window.saved = html; };" });

    const value = [
      '<h1 data-font="jost">Jost heading</h1>',
      '<p>Intro <span data-font="albert-sans">Albert inline</span> and <span data-font="default">default reset</span>.</p>',
      '<p data-font="libre-baskerville"><strong>Bold Libre</strong> and <em>italic Libre</em></p>',
      '<ul><li data-font="jost">List Jost</li></ul>',
      '<blockquote data-font="castoro-titling">Quote Castoro</blockquote>',
      '<table><tbody><tr><td data-font="jost">Cell Jost</td><th data-font="albert-sans">Head Albert</th></tr></tbody></table>',
      '<p><strong data-font="jost">Strong attr</strong> <em data-font="albert-sans">Em attr</em> <a href="https://example.test/article" data-font="libre-baskerville">Link attr</a></p>',
      '<p>Marker: <span data-node-id="node-1" data-font="jost">Exhibit ref</span></p>',
    ].join("");

    await page.evaluate(props => {
      (window as unknown as { mount: (p: unknown) => void }).mount({
        key: "fonts",
        courseId: "course-fonts",
        value: props.value,
        locale: "en-GB",
        nodes: [],
        onChange: (window as unknown as { recordSaved: (html: string) => void }).recordSaved,
      });
    }, { value });
    await page.waitForFunction(() => document.querySelector(".tiptap")?.textContent?.includes("Jost heading"));
    await page.waitForFunction(() => document.querySelectorAll(".tiptap [data-font]").length >= 1, undefined, { timeout: 3000 });

    const loaded = await page.evaluate(() => document.querySelector(".tiptap")?.innerHTML || "");
    for (const font of ["albert-sans", "jost", "castoro-titling", "libre-baskerville", "default"]) {
      assert.match(loaded, new RegExp(`data-font="${font}"`), `loaded editor should keep ${font} (${loaded})`);
    }
    assert.match(loaded, /<h1[^>]*data-font="jost"[^>]*>Jost heading<\/h1>/);
    assert.match(loaded, /<span[^>]*data-font="albert-sans"[^>]*>Albert inline<\/span>/);
    assert.match(loaded, /<span[^>]*data-font="default"[^>]*>default reset<\/span>/);
    assert.match(loaded, /<p[^>]*data-font="libre-baskerville"[^>]*>/);
    assert.match(loaded, /<li[^>]*data-font="jost"[^>]*>/);
    assert.match(loaded, /<blockquote[^>]*data-font="castoro-titling"[^>]*>/);
    assert.match(loaded, /<td[^>]*data-font="jost"[^>]*>/);
    assert.match(loaded, /<th[^>]*data-font="albert-sans"[^>]*>/);
    assert.match(loaded, /<strong[^>]*data-font="jost"[^>]*>Strong attr<\/strong>/);
    assert.match(loaded, /<em[^>]*data-font="albert-sans"[^>]*>Em attr<\/em>/);
    assert.match(loaded, /<a[^>]*data-font="libre-baskerville"[^>]*>Link attr<\/a>/);
    assert.match(loaded, /data-node-id="node-1"[^>]*data-font="jost"|data-font="jost"[^>]*data-node-id="node-1"/);

    // Saving after an edit must keep the attributes intact.
    await page.evaluate(() => {
      const editor = document.querySelector<HTMLElement>(".tiptap");
      editor?.focus();
      document.execCommand("insertText", false, "X");
    });
    await page.waitForFunction(() => ((window as unknown as { saved: string }).saved || "").includes("X"));
    const saved = await page.evaluate(() => (window as unknown as { saved: string }).saved);
    for (const font of ["albert-sans", "jost", "castoro-titling", "libre-baskerville", "default"]) {
      assert.match(saved, new RegExp(`data-font="${font}"`), `saved editor HTML should keep ${font} (${saved})`);
    }
    assert.match(saved, /data-font="jost"[^>]*>X?Jost heading/);
    assert.match(saved, /data-font="libre-baskerville"/);
    assert.deepEqual(errors, []);
    await page.close();
  } finally {
    await browser.close();
  }
});
