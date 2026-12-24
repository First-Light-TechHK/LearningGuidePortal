import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { build } from "esbuild";
import { chromium, type Page } from "playwright";
import { getMessages } from "../../lib/i18n/messages";
import type { LessonContent } from "../../contracts/lesson-content";

const FONTS: Record<string, string> = {
  "albert-sans": "Albert Sans",
  jost: "Jost",
  "castoro-titling": "Castoro Titling",
  "libre-baskerville": "Libre Baskerville",
};
const normalizeFamily = (value: string) => value.replace(/["']/g, "").replace(/\s+/g, " ").trim();
const fontFiles = [
  "AlbertSans-Variable.woff2",
  "AlbertSans-Italic-Variable.woff2",
  "Jost-Variable.woff2",
  "Jost-Italic-Variable.woff2",
  "CastoroTitling-Regular.woff2",
  "LibreBaskerville-Variable.woff2",
  "LibreBaskerville-Italic-Variable.woff2",
];
const variableFonts = ["albert-sans", "jost", "libre-baskerville"] as const;

const lessonHtml = [
  '<h1 data-font="jost">Typography in the museum</h1>',
  '<p>The default paragraph keeps the Portal stack, while <span data-font="albert-sans">Albert Sans gives this phrase a rational geometric voice</span> and the rest of the line returns to the default face.</p>',
  '<p data-font="albert-sans"><strong>Albert Sans</strong> sets explanation, <em>moves easily into italics</em>, and carries bold weight; 中文与英文混排：观察细节。</p>',
  '<p data-font="jost"><strong>Jost</strong> brings a calm geometric rhythm and <em>true italic motion</em>; 中文混排：字体的节奏。</p>',
  '<p data-font="castoro-titling">CASTELLO TITLING</p>',
  '<p data-font="libre-baskerville"><strong>Libre Baskerville</strong> gives reading a literary <em>serif voice</em>; 文艺中文混排：细读文本。</p>',
  '<p><span data-font="jost">Outer Jost <span data-font="default">default reset inside jost</span> outer again</span></p>',
  '<p data-font="default">Explicit default paragraph</p>',
  '<ul><li data-font="albert-sans">List item in Albert Sans</li></ul>',
  '<p><span data-node-id="node-1" data-font="jost">Embedded exhibit marker</span> keeps its font.</p>',
  '<p><strong data-font="libre-baskerville">Standalone bold Libre</strong></p>',
  '<p>A legacy paragraph without any font attribute keeps the default stack.</p>',
].join("");

const explorationHtml = [
  '<p data-font="jost">Exploration Jost text</p>',
  '<p><span data-font="libre-baskerville">Exploration <strong>Libre</strong> text</span></p>',
  '<p>Exploration default text</p>',
  '<p data-font="default">Exploration reset paragraph</p>',
].join("");

function expectedStarts(family: string) {
  return `${family},`;
}

type FontProbe = {
  __readFontStyle: (el: Element | null | undefined) => { text: string; family: string; weight: string; style: string } | null;
  __measureFont: (font: string | null, text: string, weight?: string, style?: string) => number;
};

const probeScript = `
window.__readFontStyle = function (el) {
  if (!el) return null;
  var style = getComputedStyle(el);
  return { text: el.textContent || "", family: style.fontFamily, weight: style.fontWeight, style: style.fontStyle };
};
window.__measureFont = function (font, text, weight, style) {
  var span = document.createElement("span");
  if (font) span.dataset.font = font;
  span.style.cssText = "position:absolute;left:-10000px;top:0;visibility:hidden;white-space:nowrap;font-size:40px;font-weight:" + (weight || "400") + ";font-style:" + (style || "normal") + ";letter-spacing:0;";
  span.textContent = text;
  document.body.appendChild(span);
  var width = span.getBoundingClientRect().width;
  span.remove();
  return width;
};`;

test("course text renders every configured font from self-hosted woff2 with bold, italic, CJK fallback and safe failure fallback", async () => {
  const bundle = await build({
    stdin: {
      resolveDir: process.cwd(),
      loader: "tsx",
      contents: `import React from 'react';import {createRoot} from 'react-dom/client';import {flushSync} from 'react-dom';import {PreviewLessonView} from './components/portal/PreviewLessonView';const root=createRoot(document.getElementById('root'));window.mount=p=>flushSync(()=>root.render(<PreviewLessonView key={p.key} {...p}/>));`,
    },
    bundle: true,
    write: false,
    outfile: "text-fonts.js",
    platform: "browser",
    jsx: "automatic",
    loader: { ".css": "local-css", ".woff2": "dataurl" },
    external: ["/portal/*"],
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

  const evidenceDir = process.env.TEXT_FONT_EVIDENCE_DIR || "test-results/text-fonts";
  await mkdir(evidenceDir, { recursive: true });
  const browser = await chromium.launch();
  try {
    async function openPage(options: { failFonts?: boolean; viewport?: { width: number; height: number } } = {}) {
      const page = await browser.newPage({ viewport: options.viewport || { width: 1440, height: 1024 } });
      const errors: string[] = [];
      const fontRequests: string[] = [];
      page.on("pageerror", error => errors.push(error.message));
      await page.route("http://text.test/**", async route => {
        const pathname = new URL(route.request().url()).pathname;
        if (pathname.startsWith("/fonts/")) {
          fontRequests.push(pathname);
          if (options.failFonts) return route.fulfill({ status: 404, contentType: "text/plain", body: "Not found" });
          return route.fulfill({ body: await readFile(path.join("public", pathname)), contentType: "font/woff2", headers: { "Cache-Control": "no-store" } });
        }
        if (pathname.startsWith("/portal/")) {
          return route.fulfill({ body: await readFile(path.join("public", pathname)), contentType: pathname.endsWith("svg") ? "image/svg+xml" : "image/jpeg" });
        }
        if (pathname.startsWith("/api/")) return route.fulfill({ json: { ok: true, record: {}, data: { bookmarks: {}, versions: {} } } });
        return route.fulfill({ contentType: "text/html", body: '<!doctype html><div id="root"></div>' });
      });
      await page.goto("http://text.test/");
      for (const file of ["app/styles.css", "app/portal-design.css", "components/portal/lesson-authoring.css", "app/course-fonts.css"]) {
        await page.addStyleTag({ content: await readFile(file, "utf8") });
      }
      await page.addStyleTag({ content: bundle.outputFiles.find(file => file.path.endsWith("css"))!.text });
      for (const weight of [400, 500, 600, 700]) {
        const font = (await readFile(`node_modules/@fontsource/inter/files/inter-latin-${weight}-normal.woff2`)).toString("base64");
        await page.addStyleTag({ content: `@font-face{font-family:Inter;src:url(data:font/woff2;base64,${font});font-weight:${weight}}` });
      }
      await page.addScriptTag({ content: bundle.outputFiles.find(file => file.path.endsWith("js"))!.text });
      await page.addScriptTag({ content: probeScript });
      return { page, errors, fontRequests };
    }

    async function mount(page: Page, key: string, locale: "en-GB" | "zh-CN" = "en-GB") {
      const contents: LessonContent[] = [{
        id: "text-1",
        title: "Typography in the museum",
        type: "text",
        mode: "lecture",
        html: lessonHtml,
        nodes: [],
      }];
      return page.evaluate(props => (window as unknown as { mount: (p: unknown) => void }).mount(props), {
        key,
        locale,
        courseId: "course-fonts",
        courseTitle: "The Art of Seeing",
        category: "Art",
        description: "How four self-hosted typefaces change the rhythm of a lesson.",
        lesson: { id: "lesson-fonts", title: "Typography in the museum", body: "", durationMinutes: 3, contents },
        outline: [{ id: "lesson-fonts", title: "Typography in the museum", number: "01", href: "/lesson", modes: ["text"] }],
        poster: "/portal/course-study.jpg",
        initialCompleted: false,
        nextHref: null,
        entitled: true,
        preferredMode: "text",
        explorationData: {
          readings: [],
          exhibits: [{
            node: { id: "font-reading", title: "Font reading", type: "text", html: explorationHtml, triggerTime: 0 },
            lessonNumber: "01",
            thumbnail: "",
          }],
        },
      });
    }

    // 1. Fonts load and apply per element.
    const { page, errors, fontRequests } = await openPage();
    await mount(page, "desktop");
    await page.locator('.la-prose h1[data-font="jost"]').waitFor();
    await page.evaluate(async () => { await document.fonts.ready; await Promise.all([...document.fonts].map(face => face.load().catch(() => undefined))); });
    await page.evaluate(() => document.fonts.ready);

    const computed = await page.evaluate(() => {
      const probe = (window as unknown as FontProbe);
      const jostSpans = [...document.querySelectorAll<HTMLElement>('.la-prose span[data-font="jost"]')];
      const inlineJost = jostSpans.find(el => el.textContent?.startsWith("Outer Jost"));
      const marker = jostSpans.find(el => el.textContent === "Embedded exhibit marker");
      const reset = [...document.querySelectorAll<HTMLElement>('.la-prose span[data-font="default"]')].find(el => el.textContent === "default reset inside jost");
      const albertInline = [...document.querySelectorAll<HTMLElement>('.la-prose p:not([data-font]) span[data-font="albert-sans"]')].find(el => el.textContent?.includes("gives this phrase"));
      const legacy = [...document.querySelectorAll<HTMLElement>(".la-prose p")].find(el => el.textContent?.includes("A legacy paragraph"));
      const mixedP = [...document.querySelectorAll<HTMLElement>(".la-prose p")].find(el => el.textContent?.includes("The default paragraph"));
      const chinesePs = [...document.querySelectorAll<HTMLElement>('.la-prose p[data-font]')].filter(el => el.textContent?.includes("中文")).map(el => ({
        text: el.textContent || "",
        family: getComputedStyle(el).fontFamily,
        width: el.getBoundingClientRect().width,
        height: el.getBoundingClientRect().height,
      }));
      return {
        jostHeading: probe.__readFontStyle(document.querySelector<HTMLElement>('.la-prose h1[data-font="jost"]')),
        albertBlock: probe.__readFontStyle(document.querySelector<HTMLElement>('.la-prose p[data-font="albert-sans"]')),
        jostBlock: probe.__readFontStyle(document.querySelector<HTMLElement>('.la-prose p[data-font="jost"]')),
        castoroBlock: probe.__readFontStyle(document.querySelector<HTMLElement>('.la-prose p[data-font="castoro-titling"]')),
        libreBlock: probe.__readFontStyle(document.querySelector<HTMLElement>('.la-prose p[data-font="libre-baskerville"]')),
        defaultBlock: probe.__readFontStyle(document.querySelector<HTMLElement>('.la-prose p[data-font="default"]')),
        albertList: probe.__readFontStyle(document.querySelector<HTMLElement>('.la-prose li[data-font="albert-sans"]')),
        inlineJost: probe.__readFontStyle(inlineJost),
        reset: probe.__readFontStyle(reset),
        albertInline: probe.__readFontStyle(albertInline),
        marker: probe.__readFontStyle(marker),
        legacy: probe.__readFontStyle(legacy),
        mixedP: probe.__readFontStyle(mixedP),
        chinesePs,
        bold: [...document.querySelectorAll<HTMLElement>(".la-prose p[data-font] strong, .la-prose p strong[data-font]")].map(el => ({
          ...probe.__readFontStyle(el)!,
          parent: el.closest<HTMLElement>("[data-font]")?.dataset.font,
        })),
        italic: [...document.querySelectorAll<HTMLElement>(".la-prose p[data-font] em")].map(el => ({
          ...probe.__readFontStyle(el)!,
          parent: el.closest<HTMLElement>("[data-font]")?.dataset.font,
        })),
      };
    });

    const defaultStack = normalizeFamily(await page.evaluate(() => getComputedStyle(document.body).fontFamily));
    const assertFont = (value: ReturnType<typeof normalizeFamily> | null | undefined, id: keyof typeof FONTS, label: string) => {
      assert.ok(value, `${label} should render`);
      assert.ok(normalizeFamily(value).startsWith(expectedStarts(FONTS[id])), `${label} should start with ${FONTS[id]} (got ${value})`);
    };
    assertFont(computed.jostHeading?.family, "jost", "jost heading");
    assertFont(computed.albertBlock?.family, "albert-sans", "albert block paragraph");
    assertFont(computed.jostBlock?.family, "jost", "jost block paragraph");
    assertFont(computed.castoroBlock?.family, "castoro-titling", "castoro block paragraph");
    assertFont(computed.libreBlock?.family, "libre-baskerville", "libre block paragraph");
    assertFont(computed.albertList?.family, "albert-sans", "albert list item");
    assertFont(computed.inlineJost?.family, "jost", "inline jost span");
    assertFont(computed.albertInline?.family, "albert-sans", "inline albert span");
    assertFont(computed.marker?.family, "jost", "font kept on unwrapped exhibit marker");
    assert.equal(computed.marker?.text, "Embedded exhibit marker");

    assert.equal(normalizeFamily(computed.mixedP!.family), defaultStack, "default paragraph should use the Portal default stack");
    assert.equal(normalizeFamily(computed.legacy!.family), defaultStack, "legacy content without data-font should use the Portal default stack");
    assert.equal(normalizeFamily(computed.defaultBlock!.family), defaultStack, "data-font=default block should reset to the Portal default stack");
    assert.equal(normalizeFamily(computed.reset!.family), defaultStack, "data-font=default span inside Jost should reset to the Portal default stack");
    assert.equal(computed.chinesePs.length, 3);
    for (const paragraph of computed.chinesePs) {
      assert.ok(paragraph.width > 0 && paragraph.height > 0, "mixed Chinese text should be visible");
      assert.ok(paragraph.text.includes("中文"));
    }
    assertFont(computed.chinesePs[0].family, "albert-sans", "mixed Chinese Albert paragraph");

    for (const bold of computed.bold) {
      assert.equal(bold.weight, "700", `strong should stay bold (${bold.text})`);
      if (bold.parent && bold.parent in FONTS) assertFont(bold.family, bold.parent, `bold ${bold.text}`);
    }
    for (const italic of computed.italic) {
      assert.equal(italic.style, "italic", `em should stay italic (${italic.text})`);
      if (italic.parent && italic.parent in FONTS) assertFont(italic.family, italic.parent, `italic ${italic.text}`);
    }

    // 2. document.fonts shows all four families loaded and checkable.
    assert.match(defaultStack, /^Inter, ui-sans-serif, system-ui, -apple-system, (system-ui|BlinkMacSystemFont), Segoe UI, sans-serif$/, "body keeps the contract default font stack");
    const fontState = await page.evaluate(() => ({
      checks: Object.fromEntries(["Albert Sans", "Jost", "Castoro Titling", "Libre Baskerville"].map(family => [family, document.fonts.check(`16px "${family}"`)])),
      italicChecks: ["Albert Sans", "Jost", "Libre Baskerville"].map(family => document.fonts.check(`italic 400 16px "${family}"`)),
      boldChecks: ["Albert Sans", "Jost", "Libre Baskerville"].map(family => document.fonts.check(`700 16px "${family}"`)),
      faces: [...document.fonts].map(face => ({
        family: face.family.replace(/^["']|["']$/g, ""),
        weight: face.weight,
        style: face.style,
        status: face.status,
      })),
    }));
    assert.deepEqual(fontState.italicChecks, [true, true, true]);
    assert.deepEqual(fontState.boldChecks, [true, true, true]);
    for (const family of Object.values(FONTS)) {
      assert.equal(fontState.checks[family], true, `${family} should pass document.fonts.check`);
      const loaded = fontState.faces.filter(face => face.family === family && face.status === "loaded");
      assert.ok(loaded.length >= 1, `${family} should have loaded faces`);
      const normal = loaded.find(face => face.style === "normal");
      assert.ok(normal, `${family} normal face should load`);
    }
    for (const [id, family] of Object.entries(FONTS)) {
      if (id === "castoro-titling") {
        assert.ok(fontState.faces.some(face => face.family === family && face.weight === "400" && face.style === "normal" && face.status === "loaded"));
      } else {
        assert.ok(fontState.faces.some(face => face.family === family && face.style === "italic" && face.status === "loaded"), `${family} italic face should load`);
      }
    }
    const requested = new Set(fontRequests);
    for (const file of fontFiles) assert.ok(requested.has(`/fonts/${file}`), `browser should load /fonts/${file}`);

    // 3. Glyph metrics prove the real fonts render (not just CSS declarations) and variable bold/italic work.
    const metrics = await page.evaluate(fontIds => {
      const probe = (window as unknown as FontProbe);
      return {
        widths: Object.fromEntries(fontIds.map(id => [id, probe.__measureFont(id, "Typography & Rhythm")])),
        defaultWidth: probe.__measureFont(null, "Typography & Rhythm"),
        defaultFontWidth: probe.__measureFont("default", "Typography & Rhythm"),
        bold: Object.fromEntries(fontIds.map(id => [id, probe.__measureFont(id, "Typography", "700")])),
        regular: Object.fromEntries(fontIds.map(id => [id, probe.__measureFont(id, "Typography", "400")])),
        italic: Object.fromEntries(fontIds.map(id => [id, probe.__measureFont(id, "Typography", "400", "italic")])),
        chineseFont: probe.__measureFont("albert-sans", "观察细节，发现关系"),
        chineseDefault: probe.__measureFont(null, "观察细节，发现关系"),
        latinFont: probe.__measureFont("albert-sans", "Observe closely"),
        latinDefault: probe.__measureFont(null, "Observe closely"),
      };
    }, Object.keys(FONTS));
    assert.ok(metrics.defaultWidth > 0 && metrics.defaultFontWidth > 0);
    assert.ok(Math.abs(metrics.defaultWidth - metrics.defaultFontWidth) <= 0.5, "data-font=default matches the default stack width");
    for (const id of Object.keys(FONTS)) {
      assert.ok(metrics.widths[id] > 0, `${id} should measure positive width`);
      assert.ok(Math.abs(metrics.widths[id] - metrics.defaultWidth) > 0.5, `${id} should render with its own glyph metrics`);
    }
    for (const id of variableFonts) {
      assert.ok(metrics.bold[id] > metrics.regular[id] + 0.5, `${id} variable bold should widen glyphs (${metrics.regular[id]} -> ${metrics.bold[id]})`);
    }
    // Albert Sans Italic shares the roman advance widths, so its italic face is proven by
    // computed font-style and the loaded italic FontFace; Jost and Libre Baskerville also change metrics.
    for (const id of ["jost", "libre-baskerville"] as const) {
      assert.ok(Math.abs(metrics.italic[id] - metrics.regular[id]) > 0.5, `${id} true italic should change glyph widths (${metrics.regular[id]} -> ${metrics.italic[id]})`);
    }
    assert.ok(metrics.italic["albert-sans"] > 0);
    assert.ok(metrics.chineseFont > 0 && metrics.chineseDefault > 0);
    assert.ok(Math.abs(metrics.chineseFont - metrics.chineseDefault) <= 0.5, "CJK glyphs fall back to the same system font inside a Latin font span");
    assert.ok(Math.abs(metrics.latinFont - metrics.latinDefault) > 0.5, "Latin glyphs use the configured font");

    // 4. Desktop visual evidence.
    await page.evaluate(() => Promise.all([...document.images].map(image => image.decode?.().catch(() => undefined))));
    await page.screenshot({ path: path.join(evidenceDir, "portal-desktop-1440.png"), fullPage: true });

    // 5. Exploration dialog renders sanitised text HTML with data-font as well.
    const copy = getMessages("en-GB");
    await page.getByRole("button", { name: copy.previewVideoDesign.explore, exact: true }).click();
    const dialog = page.getByRole("dialog");
    await dialog.waitFor();
    await dialog.getByRole("tab", { name: copy.exploration.exhibits, exact: true }).click();
    await dialog.locator('[data-exhibit-id="font-reading"]').click();
    await page.locator("dialog.la-modal .la-prose").waitFor();
    await page.evaluate(() => document.fonts.ready);
    const exploration = await page.evaluate(() => {
      const probe = (window as unknown as FontProbe);
      const root = document.querySelector("dialog.la-modal .la-prose");
      return {
        jost: probe.__readFontStyle(root?.querySelector<HTMLElement>('p[data-font="jost"]')),
        libreStrong: probe.__readFontStyle(root?.querySelector<HTMLElement>('span[data-font="libre-baskerville"] strong')),
        libreWrap: probe.__readFontStyle(root?.querySelector<HTMLElement>('span[data-font="libre-baskerville"]')),
        defaultP: probe.__readFontStyle(root?.querySelector<HTMLElement>("p:not([data-font])")),
        resetP: probe.__readFontStyle(root?.querySelector<HTMLElement>('p[data-font="default"]')),
      };
    });
    assertFont(exploration.jost?.family, "jost", "exploration dialog Jost paragraph");
    assertFont(exploration.libreWrap?.family, "libre-baskerville", "exploration dialog Libre span");
    assertFont(exploration.libreStrong?.family, "libre-baskerville", "exploration dialog Libre strong");
    assert.equal(exploration.libreStrong?.weight, "700");
    assert.equal(normalizeFamily(exploration.defaultP!.family), defaultStack, "exploration default paragraph should use the default stack");
    assert.equal(normalizeFamily(exploration.resetP!.family), defaultStack, "exploration default-reset paragraph should use the default stack");
    await page.screenshot({ path: path.join(evidenceDir, "portal-exploration-dialog-1440.png") });

    // 6. Mobile visual evidence.
    await page.setViewportSize({ width: 390, height: 844 });
    await mount(page, "mobile");
    await page.locator('.la-prose h1[data-font="jost"]').waitFor();
    await page.evaluate(() => document.fonts.ready);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, "mobile text mode must not overflow horizontally");
    await page.screenshot({ path: path.join(evidenceDir, "portal-mobile-390.png"), fullPage: true });

    // 7. Chinese UI evidence.
    await page.setViewportSize({ width: 1440, height: 1024 });
    await mount(page, "zh-cn", "zh-CN");
    const zhCopy = getMessages("zh-CN");
    await page.locator('.la-prose h1[data-font="jost"]').waitFor();
    await page.evaluate(() => document.fonts.ready);
    assert.ok(await page.getByText(zhCopy.previewVideoDesign.textMode, { exact: true }).isVisible(), "zh-CN UI copy should render");
    await page.screenshot({ path: path.join(evidenceDir, "portal-zh-cn-1440.png"), fullPage: true });
    assert.deepEqual(errors, []);
    await page.close();

    // 8. Font 404 falls back to the remaining stack without hiding text or raising page errors.
    const fallbackPage = await openPage({ failFonts: true, viewport: { width: 1440, height: 1024 } });
    await mount(fallbackPage.page, "fallback");
    await fallbackPage.page.locator('.la-prose h1[data-font="jost"]').waitFor();
    await fallbackPage.page.evaluate(async () => { await document.fonts.ready; await Promise.all([...document.fonts].map(face => face.load().catch(() => undefined))); });
    await fallbackPage.page.waitForFunction(() => [...document.fonts].some(face => face.status === "error"));
    const fallback = await fallbackPage.page.evaluate(async () => {
      await document.fonts.ready;
      const probe = (window as unknown as FontProbe);
      const albert = document.querySelector<HTMLElement>('.la-prose p[data-font="albert-sans"]');
      const legacy = [...document.querySelectorAll<HTMLElement>(".la-prose p")].find(el => el.textContent?.includes("A legacy paragraph"));
      const box = albert?.getBoundingClientRect();
      return {
        family: albert ? getComputedStyle(albert).fontFamily : null,
        legacyFamily: legacy ? getComputedStyle(legacy).fontFamily : null,
        box: box ? { width: box.width, height: box.height, text: albert?.textContent || "", visibility: albert ? getComputedStyle(albert).visibility : null, opacity: albert ? getComputedStyle(albert).opacity : null } : null,
        widthAlbert: probe.__measureFont("albert-sans", "Typography & Rhythm"),
        widthDefault: probe.__measureFont(null, "Typography & Rhythm"),
        statuses: [...document.fonts].filter(face => /Albert|Jost|Castoro|Libre/.test(face.family)).map(face => face.status),
        documentStatus: document.fonts.status,
        visibleText: document.body.innerText.includes("Albert Sans sets explanation") && document.body.innerText.includes("A legacy paragraph without any font attribute"),
      };
    });
    assert.deepEqual(fallbackPage.errors, []);
    const failed = new Set(fallbackPage.fontRequests);
    for (const file of fontFiles) assert.ok(failed.has(`/fonts/${file}`), `failed font /fonts/${file} should have been requested`);
    assert.ok(fallback.family && normalizeFamily(fallback.family).startsWith(expectedStarts("Albert Sans")));
    assert.ok(normalizeFamily(fallback.family!).includes("Inter") && normalizeFamily(fallback.family!).includes("system-ui") && normalizeFamily(fallback.family!).includes("sans-serif"));
    assert.equal(normalizeFamily(fallback.legacyFamily!), defaultStack);
    assert.ok(fallback.box && fallback.box.width > 0 && fallback.box.height > 0, "fallback text should remain visible");
    assert.equal(fallback.box!.visibility, "visible");
    assert.equal(fallback.box!.opacity, "1");
    assert.ok(fallback.box!.text.includes("Albert Sans sets explanation"));
    assert.ok(fallback.widthDefault > 0);
    assert.ok(Math.abs(fallback.widthAlbert - fallback.widthDefault) <= 0.5, "404 font should render with the fallback stack width");
    assert.ok(fallback.statuses.includes("error"));
    assert.ok(!fallback.statuses.includes("loading"));
    assert.equal(fallback.documentStatus, "loaded");
    assert.equal(fallback.visibleText, true);
    await fallbackPage.page.screenshot({ path: path.join(evidenceDir, "portal-fallback-404-1440.png"), fullPage: true });
    await fallbackPage.page.close();
  } finally {
    await browser.close();
  }
});
