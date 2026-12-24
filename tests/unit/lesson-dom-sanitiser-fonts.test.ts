import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";
import { chromium } from "playwright";

const fonts = ["albert-sans", "jost", "castoro-titling", "libre-baskerville", "default"] as const;
const fontTags = ["span", "p", "h1", "h2", "h3", "h4", "h5", "h6", "li", "blockquote", "div", "td", "th", "em", "strong", "b", "i", "u", "s", "mark", "sub", "sup", "a", "code", "pre"] as const;

test("client lesson HTML sanitiser keeps only whitelisted data-font values and existing safe attributes", async () => {
  const bundle = await build({
    stdin: {
      resolveDir: process.cwd(),
      loader: "tsx",
      contents: `import { sanitiseLessonHtml } from './components/portal/CourseMediaPreview'; (window as any).sanitiseLessonHtml = sanitiseLessonHtml;`,
    },
    bundle: true,
    write: false,
    outfile: "lesson-dom-sanitiser.js",
    platform: "browser",
    jsx: "automatic",
    loader: { ".css": "local-css", ".woff2": "dataurl" },
    define: { "process.env.NODE_ENV": '"production"' },
    plugins: [{
      name: "next",
      setup(builder) {
        builder.onResolve({ filter: /Course(Model|Pdf)Preview$/ }, args => ({ path: args.path, namespace: "mock" }));
        builder.onResolve({ filter: /^next\// }, args => ({ path: args.path, namespace: "mock" }));
        builder.onLoad({ filter: /.*/, namespace: "mock" }, args => ({
          loader: "tsx",
          resolveDir: process.cwd(),
          contents: args.path.endsWith("Preview")
            ? "export const CourseModelPreview=()=>null;export const CoursePdfPreview=()=>null"
            : args.path === "next/navigation"
              ? "export const useRouter=()=>({refresh(){},push(){}})"
              : args.path === "next/dynamic"
                ? "export default ()=>()=>null"
                : "import React from 'react';export default function Component({prefetch,unoptimized,...p}){return p.src?<img {...p}/>:<a {...p}/>}",
        }));
      },
    }],
  });

  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.route("http://sanitise.test/**", route => route.fulfill({ contentType: "text/html", body: '<!doctype html><div id="root"></div>' }));
    await page.goto("http://sanitise.test/");
    await page.addScriptTag({ content: bundle.outputFiles.find(file => file.path.endsWith("js"))!.text });

    const result = await page.evaluate(({ fonts, fontTags }) => {
      const sanitise = (window as unknown as { sanitiseLessonHtml: (html: string) => string }).sanitiseLessonHtml;
      const kept: { tag: string; font: string; ok: boolean; idempotent: boolean; clean: string }[] = [];
      for (const font of fonts) {
        for (const tag of fontTags) {
          const source = tag === "a"
            ? `<a href="https://example.test/article" data-font="${font}">Link text</a>`
            : tag === "td" || tag === "th"
              ? `<table><tbody><tr><${tag} data-font="${font}">Text</${tag}></tr></tbody></table>`
              : `<${tag} data-font="${font}">Text</${tag}>`;
          const clean = sanitise(source);
          const ok = new RegExp(`<${tag}[^>]*\\bdata-font="${font}"`).test(clean);
          const idempotent = sanitise(clean) === clean;
          kept.push({ tag, font, ok, idempotent, clean });
        }
      }
      const invalid = ["unknown", "cambria", "arial", "", "Albert-Sans", "JOST", " jost", "jost ", "default2", "albert_sans", 'jost" onclick="alert(1)', "jost<script>alert(1)</script>", "jost;color:red", "javascript:alert(1)"];
      const stripped: { value: string; clean: string }[] = [];
      for (const value of invalid) {
        const escaped = value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
        stripped.push({ value, clean: sanitise(`<p data-font="${escaped}">Block text</p><span data-font="${escaped}">Inline text</span>`) });
      }
      const existing = sanitise(
        '<ul data-font="jost"><li data-font="jost" data-type="taskItem" data-checked="true">Item</li></ul>'
        + '<img src="/api/course-media/course/image.png" data-font="jost" alt="Image">'
        + '<p data-font="libre-baskerville" style="text-align:center;font-family:Courier;color:red;position:fixed"><strong data-font="jost">Styled</strong> <em data-font="albert-sans">Emphasis</em></p>'
        + '<span data-node-id="node-1" data-font="castoro-titling" class="instance-node">Exhibit</span>'
        + '<span data-exhibit-card="card-1" data-font="albert-sans" data-caption="Caption" data-image-align="center">Figure</span>'
        + '<a href="https://example.test/article" data-font="jost" onclick="alert(1)">Read</a>',
      );
      const rawInjection = sanitise('<p data-font="jost" onclick="alert(1)">Plain</p><span data-font="jost<script>">Injected</span>');
      return { kept, stripped, existing, rawInjection };
    }, { fonts, fontTags });

    for (const { tag, font, ok, idempotent, clean } of result.kept) {
      assert.equal(ok, true, `${tag} should keep data-font="${font}" (${clean})`);
      assert.equal(idempotent, true, `${tag} should be idempotent (${clean})`);
    }

    for (const { value, clean } of result.stripped) {
      assert.doesNotMatch(clean, /data-font/, `value ${JSON.stringify(value)} must be removed (${clean})`);
      assert.doesNotMatch(clean, /onclick|<script|javascript/i);
      assert.match(clean, /Block text/);
      assert.match(clean, /Inline text/);
    }

    const existing = result.existing;
    assert.doesNotMatch(existing, /<ul[^>]*data-font/);
    assert.doesNotMatch(existing, /<img[^>]*data-font/);
    assert.doesNotMatch(existing, /onclick|position:|font-family:Courier|color:red/);
    assert.match(existing, /<li[^>]*data-font="jost"[^>]*data-type="taskItem" data-checked="true"/);
    assert.match(existing, /<strong data-font="jost">Styled<\/strong>/);
    assert.match(existing, /<em data-font="albert-sans">Emphasis<\/em>/);
    assert.match(existing, /<span(?=[^>]*data-node-id="node-1")(?=[^>]*data-font="castoro-titling")[^>]*>/);
    assert.match(existing, /<span(?=[^>]*data-exhibit-card="card-1")(?=[^>]*data-font="albert-sans")[^>]*>/);
    assert.match(existing, /data-caption="Caption"/);
    assert.match(existing, /data-image-align="center"/);
    assert.match(existing, /<p(?=[^>]*data-font="libre-baskerville")(?=[^>]*style="text-align: center;")[^>]*>/);
    assert.match(existing, /<a(?=[^>]*href="https:\/\/example.test\/article")(?=[^>]*data-font="jost")(?=[^>]*rel="noopener noreferrer")[^>]*>/);

    assert.match(result.rawInjection, /<p data-font="jost">Plain<\/p>/);
    assert.doesNotMatch(result.rawInjection, /onclick|script/);
    assert.doesNotMatch(result.rawInjection, /<span[^>]*data-font/);
    assert.deepEqual(errors, []);
    await page.close();
  } finally {
    await browser.close();
  }
});
