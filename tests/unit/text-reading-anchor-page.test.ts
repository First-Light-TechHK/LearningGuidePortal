import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";
import { chromium } from "playwright";
import { textAnchorBlocksFromHtml, textAnchorBlockCount } from "../../lib/textReadingAnchor";
import { sanitiseLessonContentHtml, sanitiseRichHtml } from "../../services/lessonContent";

const dot = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==";
const fixtureBlocks = [
  `<h1 style="min-height:100px">Heading one</h1>`,
  `<p data-block="p1" style="min-height:160px">${"Opening words to wrap lines before the marker. ".repeat(20)}<strong data-line-marker="first">First marker</strong>${" Middle words for reflow at different widths. ".repeat(20)}<strong data-line-marker="second">Second marker</strong>${" Closing words after the second marker. ".repeat(20)}</p>`,
  `<ul><li data-block="li1" style="min-height:100px">Plain item</li><li><p data-block="lip" style="min-height:100px">Nested paragraph</p></li></ul>`,
  `<blockquote data-block="bq" style="min-height:100px">Quote block</blockquote>`,
  `<pre data-block="pre" style="min-height:100px">const x = 1;\nconst y = 2;</pre>`,
  `<table data-block="table"><tbody><tr><td style="height:100px">Cell text</td></tr></tbody></table>`,
  `<img data-block="figure" src="${dot}" width="40" height="30" alt=""/>`,
  `<img data-block="img" src="${dot}" width="80" height="100" alt=""/>`,
  `<p data-block="inline-exhibit" style="min-height:100px">Inline <span data-exhibit-card="ex1">Exhibit link</span> text</p>`,
  `<div data-exhibit-card="ex2" style="min-height:100px">Exhibit card</div>`,
];

test("text anchor v2 blocks match the server block order and restore blocks, lines and legacy anchors", async () => {
  const fixtureHtml = fixtureBlocks.join("");
  assert.deepEqual(
    textAnchorBlocksFromHtml(fixtureHtml).map(block => block.tag),
    ["h1", "p", "li", "p", "blockquote", "pre", "table", "img", "img", "span", "div"],
  );
  assert.equal(textAnchorBlockCount(fixtureHtml), 11);
  const bundle = await build({ stdin: { resolveDir: process.cwd(), loader: "tsx", contents: `
    import React,{useRef} from 'react'; import {createRoot} from 'react-dom/client'; import {flushSync} from 'react-dom';
    import {useLessonBookmarks} from './components/portal/useLessonBookmarks';
    import {collectTextAnchorBlocks} from './lib/textReadingAnchor';
    window.collectAnchorBlocks=root=>collectTextAnchorBlocks(root).map(({element,index})=>({tag:element.tagName.toLowerCase(),index}));
    function Harness(p){const root=useRef(null);const resume=useLessonBookmarks({root,courseId:'course',lessonId:'lesson',mode:'text',enabled:true,ownerId:'owner',initial:p.initial,contents:[],restorePolicy:'position',onRestoreContent:()=>{}});
      window.flushBookmark=resume.flush;
      return <div ref={root}><div data-text-reader data-bookmark-ready="true" style={{overflowY:'visible'}}>
        <section data-text-point-id="t1"><h2 style={{minHeight:60}}>Point heading is not an anchor</h2>
          {p.blocks.map((html,i)=><div className="la-prose" key={i} dangerouslySetInnerHTML={{__html:html}}/>)}
        </section>
        <section data-text-point-id="pdf1"><h2 style={{minHeight:60}}>PDF heading</h2><div data-pdf-mock style={{height:1400,background:'#eee'}}/></section>
      </div><output>{JSON.stringify(resume.bookmarks)}</output></div>}
    const root=createRoot(document.getElementById('root'));window.mount=p=>flushSync(()=>root.render(<Harness key={p.key} {...p}/>));window.unmount=()=>flushSync(()=>root.render(<></>));` },
    bundle: true, write: false, platform: "browser", jsx: "automatic", define: { "process.env.NODE_ENV": '"production"' } });
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 900, height: 600 } });
    const requests: any[] = [];
    await page.route("http://anchor.test/**", route => {
      if (route.request().method() === "POST") {
        const body = route.request().postDataJSON(); requests.push(body);
        return route.fulfill({ status: 200, json: { ok: true, data: { ...body, revision: body.expectedRevision + 1, lpNumber: "1.2", updatedAt: new Date().toISOString() } } });
      }
      return route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' });
    });
    const css = "*{margin:0;padding:0;box-sizing:border-box} body{font:16px/24px Arial}";
    const reset = async () => {
      await page.goto("http://anchor.test/");
      await page.addStyleTag({ content: css });
      await page.addScriptTag({ content: bundle.outputFiles[0].text });
    };
    const frames = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(resolve)))));
    const initial = { bookmarks: {}, versions: { lesson: { text: "text-version" } } };
    const mount = async (key: string, bookmark?: Record<string, unknown>, blocks: string[] = fixtureBlocks) => {
      await page.evaluate(props => (window as any).mount(props), { key, initial: bookmark ? { ...initial, bookmarks: { lesson: { text: bookmark } } } : initial, blocks });
      await frames();
    };
    const flush = () => page.evaluate(() => (window as any).flushBookmark());
    const scrollTop = async (selector: string, offset = 10) => {
      await page.locator(selector).evaluate((element, offset) => window.scrollTo(0, element.getBoundingClientRect().top + window.scrollY + offset), offset);
      await frames();
    };

    await reset();
    await mount("blocks");
    const targets: Array<[string, number]> = [
      ["h1", 0], ['[data-block="p1"]', 1], ['[data-block="li1"]', 2], ['[data-block="lip"]', 3],
      ['[data-block="bq"]', 4], ['[data-block="pre"]', 5], ['[data-block="table"]', 6], ['[data-block="figure"]', 7],
      ['[data-block="img"]', 8], ['[data-exhibit-card="ex1"]', 9], ['[data-exhibit-card="ex2"]', 10],
    ];
    for (const [selector, index] of targets) {
      await scrollTop(selector);
      await flush();
      const saved = requests.at(-1);
      assert.equal(saved.contentId, "t1", selector);
      assert.equal(saved.anchorVersion, 2, selector);
      assert.equal(saved.paragraphId, `t1:paragraph:${index}`, selector);
    }
    assert.equal(requests.length, 11, "every block type saves exactly once");
    const imageRequest = requests[8];
    assert.equal(imageRequest.paragraphId, "t1:paragraph:8");
    assert.equal(imageRequest.textOffset, undefined, "an image block anchors to its block top");
    assert.equal(requests[5].textOffset, 0, "pre samples its visible line");
    assert.ok(typeof requests[5].lineOffsetPx === "number");

    // A v2 line anchor restores the same screen position after re-entering.
    await reset();
    await requests.splice(0);
    await mount("line");
    await page.locator('[data-line-marker="first"]').evaluate(element => window.scrollTo(0, element.getBoundingClientRect().top + window.scrollY + 4));
    await frames();
    await flush();
    const lineRequest = requests.at(-1);
    assert.equal(lineRequest.paragraphId, "t1:paragraph:1");
    assert.equal(lineRequest.anchorVersion, 2);
    assert.ok(lineRequest.textOffset > 0);
    const savedScroll = await page.evaluate(() => scrollY);
    const lineBookmark = { ...lineRequest, mode: "text", revision: 1, updatedAt: new Date().toISOString(), lpNumber: "1.2" };
    await reset();
    await page.evaluate(() => window.scrollTo(0, 0));
    await mount("line-restore", lineBookmark);
    assert.ok(Math.abs(await page.evaluate(() => scrollY) - savedScroll) <= 1, "a v2 line anchor restores the original screen");

    // A block anchor without a text offset falls back to the block top.
    const blockBookmark = (paragraphId: string, anchorVersion?: 2) => ({
      mode: "text", contentId: "t1", paragraphId, ...(anchorVersion ? { anchorVersion } : {}),
      contentVersion: "text-version", revision: 1, clientEventId: `legacy-${paragraphId}`, updatedAt: "2026-01-01T00:00:00.000Z", lpNumber: "1.1",
    });
    await reset();
    await mount("figure-top", blockBookmark("t1:paragraph:7", 2));
    assert.ok(Math.abs(await page.locator('[data-block="figure"]').evaluate(element => element.getBoundingClientRect().top) - 12) < 2, "a v2 block anchor restores the block top");

    // Legacy checkpoints keep the old paragraph-only block table.
    await reset();
    await mount("legacy-index", blockBookmark("t1:paragraph:5"));
    assert.ok(Math.abs(await page.locator('[data-block="inline-exhibit"]').evaluate(element => element.getBoundingClientRect().top) - 12) < 2, "a legacy anchor resolves the old paragraph index");
    assert.ok((await page.locator('[data-block="pre"]').evaluate(element => element.getBoundingClientRect().top)) < -20, "the legacy index is not reinterpreted as a v2 block");

    await reset();
    await mount("v2-index", blockBookmark("t1:paragraph:5", 2));
    assert.ok(Math.abs(await page.locator('[data-block="pre"]').evaluate(element => element.getBoundingClientRect().top) - 12) < 2, "the same index in v2 resolves the pre block");

    // PDFs keep one content-level anchor.
    await reset();
    await requests.splice(0);
    await mount("pdf");
    await scrollTop('[data-text-point-id="pdf1"]');
    await flush();
    const pdfRequest = requests.at(-1);
    assert.equal(pdfRequest.contentId, "pdf1");
    assert.equal(pdfRequest.paragraphId, "pdf1:paragraph:0");
    assert.equal(pdfRequest.anchorVersion, 2);

    // Raw Admin HTML must yield the same v2 block table on the server and in the DOM.
    const inactiveNodes = [{ id: "off", type: "image" as const, title: "Off", triggerTime: 0, active: false }];
    const consistencyCases = [
      { key: "figure-id", html: sanitiseRichHtml('<h1>First LP</h1><p>x</p><figure data-exhibit-id="id-1"></figure><h1>Second LP</h1><p>body</p>', "course", []) },
      { key: "figure-missing", html: sanitiseRichHtml('<figure data-exhibit-code="MISSING"><p>a</p><p>b</p></figure>', "course", []) },
      { key: "inactive-card", html: sanitiseLessonContentHtml('<div data-exhibit-card="off"><p>a</p><p>b</p></div>', { nodes: inactiveNodes }, "course") },
    ];
    for (const item of consistencyCases) {
      const serverBlocks = textAnchorBlocksFromHtml(item.html).map(block => block.tag);
      await reset();
      await mount(`consistency-${item.key}`, undefined, [item.html]);
      const clientBlocks = await page.evaluate(() => (window as any).collectAnchorBlocks(document.querySelector('[data-text-point-id="t1"]')));
      assert.deepEqual(clientBlocks.map((block: { tag: string }) => block.tag), serverBlocks, `${item.key}: client DOM matches the server block table`);
      assert.equal(clientBlocks.length, textAnchorBlockCount(item.html), item.key);
    }

    // Scrolling down and then back up must save the exit screen even when browser
    // Back/Forward unmount runs after passive effect cleanups lose DOM geometry.
    await reset();
    await requests.splice(0);
    await mount("scroll-up-back");
    await scrollTop('[data-block="table"]');
    await scrollTop('[data-block="li1"]');
    assert.equal(requests.length, 0, "text scrolling buffers without writing");
    const exitSave = page.waitForResponse(response => response.url().endsWith("/api/study/bookmarks") && response.request().method() === "POST");
    await page.evaluate(() => (window as any).unmount());
    await exitSave;
    assert.equal(requests.at(-1).paragraphId, "t1:paragraph:2", "leaving after scrolling back up saves the exit screen block");
  } finally { await browser.close(); }
});
