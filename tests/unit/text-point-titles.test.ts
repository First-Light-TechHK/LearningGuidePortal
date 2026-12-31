import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";
import { chromium } from "playwright";

test("reader preserves authored text and displays the point title and its number only once", async () => {
  const examples = [
    ["4.1 Introduction", "<p>Keep me</p><h1><em>Introduction</em></h1><h2>Detail</h2>", "4.1 Introduction", false],
    ["3 < 5", "<h1>3 &lt; 5</h1>", "4.2 3 < 5", false],
    ["Books & Ideas", "<h1>Books &#38; Ideas</h1>", "4.3 Books & Ideas", false],
    ["Two words", "<h1>Tw<b>o</b><br>words</h1>", "4.4 Two words", false],
    ["实体 < 例", "<h1>实体&nbsp;&lt; 例</h1>", "4.5 实体 < 例", false],
    ["4.6 Conclusion", "<p>Only the body</p>", "4.6 Conclusion", true],
    ["4.70 Other", "<h1>Other</h1>", "4.7 4.70 Other", true],
    ["3D", "<h1>Different</h1><h1>3D</h1>", "4.8 3D", true],
    ["Original", "<p>Independent</p><p>Original</p>", "4.9 Original", true],
    ["Legacy", "<p>4.10 <i>Legacy</i></p>", "4.10 Legacy", false],
    ["<b>", "<h1>&amp;lt;b&amp;gt;</h1>", "4.11 <b>", true],
    ["4.12.3 Nested", "<h1>4.12.3 Nested</h1>", "4.12 4.12.3 Nested", false],
    ["4.13.Intro", "<h1>Intro</h1>", "4.13.Intro", false],
    ["4.14、研究", "<h1>4.14 研究</h1>", "4.14、研究", false],
    ["3.1 Intro", "<h1>3.1 Intro</h1>", "4.15 3.1 Intro", false],
    ["4.16GHz", "<h1>GHz</h1>", "4.16 4.16GHz", true],
    ["Résumé", "<h1>Re&#x301;sume&#x301;</h1>", "4.17 Résumé", false],
  ] as const;
  const contents = examples.map(([title, html], i) => ({ id: "t" + i, title, html, type: "text", mode: "lecture" }));
  const bundle = await build({
    stdin: { resolveDir: process.cwd(), loader: "tsx", contents: `
      import { createRoot } from "react-dom/client";
      import { PreviewLessonView } from "./components/portal/PreviewLessonView";
      window.mount = props => createRoot(document.getElementById("root")).render(<PreviewLessonView {...props}/>);
    ` },
    bundle: true, write: false, outfile: "titles.js", platform: "browser", jsx: "automatic",
    loader: { ".css": "local-css", ".woff2": "dataurl" }, external: ["/portal/*"],
    plugins: [{ name: "shell", setup(b) {
      b.onResolve({ filter: /^next\/|Course(Model|Pdf)Preview$/ }, args => ({ path: args.path, namespace: "mock" }));
      b.onLoad({ filter: /.*/, namespace: "mock" }, ({ path }) => ({ loader: "tsx", resolveDir: process.cwd(), contents:
        path.endsWith("Preview") ? "export const CourseModelPreview=()=>null, CoursePdfPreview=()=>null"
          : path === "next/navigation" ? "export const useRouter=()=>({refresh(){},push(){}}),usePathname=()=>location.pathname"
          : path === "next/dynamic" ? "export default ()=>()=>null"
          : "export default function Component({prefetch,unoptimized,...props}){return props.src?<img {...props}/>:<a {...props}/>}" }));
    } }],
  });
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.route("**/*", route => route.request().resourceType() === "document"
      ? route.fulfill({ contentType: "text/html", body: '<!doctype html><main id="root"></main>' })
      : route.fulfill({ json: { ok: true, data: {} } }));
    await page.goto("http://titles.test/en-GB/lesson");
    await page.addStyleTag({ content: bundle.outputFiles.find(file => file.path.endsWith("css"))!.text });
    await page.addScriptTag({ content: bundle.outputFiles.find(file => file.path.endsWith("js"))!.text });
    await page.evaluate(props => (window as unknown as { mount: (props: unknown) => void }).mount(props), {
      locale: "en-GB", courseId: "course", courseTitle: "Course", description: "Description",
      lesson: { id: "lesson", title: "Lesson", durationMinutes: 1, body: "", contents },
      outline: [{ id: "lesson", number: "04", title: "Lesson", href: "/en-GB/lesson", modes: ["text"] }],
      poster: "", entitled: true, tutorOnline: false, initialCompleted: false, nextHref: null, preferredMode: "text",
    });
    await page.locator('[data-bookmark-ready="true"]').waitFor();
    const points = page.locator("[data-text-point-id]");
    const actual = await points.evaluateAll(items => items.map(section => {
      const heading = document.getElementById(section.getAttribute("aria-labelledby")!)!;
      return [heading.textContent, heading.getBoundingClientRect().height > 1];
    }));
    assert.deepEqual(actual, examples.map(([, , label, visible]) => [label, visible]));
    assert.deepEqual(await page.locator("[data-reading-outline] [data-reading-point]").allTextContents(), examples.map(row => row[2]));
    assert.equal(await points.first().locator(".la-prose p").innerText(), "Keep me");
    assert.equal(await points.first().locator("h1 em").innerText(), "Introduction");
    assert.equal(await points.first().locator(".la-prose h2").innerText(), "Detail");
    assert.deepEqual(await points.nth(7).locator("h1").allTextContents(), ["Different", "3D"]);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});
