import assert from "node:assert/strict";
import { test } from "node:test";
import type { LessonContent } from "../../contracts/lesson-content";
import {
  TEXT_ANCHOR_BLOCKS,
  textAnchorBlockCount,
  textAnchorBlocksFromHtml,
  textLearningPointLp,
} from "../../lib/textReadingAnchor";
import { sanitiseLessonContentHtml, sanitiseRichHtml } from "../../services/lessonContent";

const text = (id: string, html: string): LessonContent => ({ id, title: id, type: "text", mode: "lecture", html, nodes: [] });
const pdf = (id: string, url = "/doc.pdf"): LessonContent => ({ id, title: id, type: "pdf", mode: "lecture", url, nodes: [] });

test("anchor blocks cover paragraphs, headings, lists, tables, images and exhibit cards without double counting descendants", () => {
  const html = [
    "<h1>One</h1>",
    '<p>Paragraph <img src="/inline.png"></p>',
    '<div data-exhibit-card="x"><h2>Card heading</h2><p>inside</p></div>',
    "<table><tr><td>cell</td></tr></table>",
    "<ul><li>plain item</li><li><p>nested paragraph</p></li></ul>",
    '<img src="/independent.png">',
    "<pre><code>const x = 1;</code></pre>",
  ].join("");
  const blocks = textAnchorBlocksFromHtml(html);
  assert.deepEqual(blocks.map(block => block.tag), ["h1", "p", "div", "table", "li", "p", "img", "pre"]);
  assert.equal(blocks[2].exhibit, true);
  assert.equal(textAnchorBlockCount(html), 8);
  assert.ok(TEXT_ANCHOR_BLOCKS.includes("[data-exhibit-card]"));
  assert.ok(TEXT_ANCHOR_BLOCKS.includes("table"));
  assert.ok(TEXT_ANCHOR_BLOCKS.includes("img"));
  assert.equal((TEXT_ANCHOR_BLOCKS as readonly string[]).includes("figure"), false);
  assert.equal((TEXT_ANCHOR_BLOCKS as readonly string[]).includes("[data-exhibit-id]"), false);
});

test("server anchor blocks and LPs use the same sanitised HTML that the lesson routes render", () => {
  const emptyFigure = sanitiseRichHtml('<figure data-exhibit-id="id-1"></figure><h1>First LP</h1><p>x</p><h1>Second LP</h1><p>body</p>', "course", []);
  assert.deepEqual(textAnchorBlocksFromHtml(emptyFigure).map(block => block.tag), ["h1", "p", "h1", "p"]);
  assert.equal(textAnchorBlockCount(emptyFigure), 4);
  assert.equal(textLearningPointLp({ lessonNumber: 4, contents: [text("t1", emptyFigure)], contentId: "t1", blockIndex: 2 }), "4.2");

  const missingFigure = sanitiseRichHtml('<figure data-exhibit-code="MISSING"><p>a</p><p>b</p></figure>', "course", []);
  assert.deepEqual(textAnchorBlocksFromHtml(missingFigure).map(block => block.tag), ["p", "p"]);
  assert.equal(textAnchorBlockCount(missingFigure), 2);

  const inactive = sanitiseLessonContentHtml('<div data-exhibit-card="off"><p>a</p><p>b</p></div>',
    { nodes: [{ id: "off", type: "image", title: "Off", triggerTime: 0, active: false }] }, "course");
  assert.deepEqual(textAnchorBlocksFromHtml(inactive).map(block => block.tag), ["p", "p"]);
  assert.deepEqual(textAnchorBlocksFromHtml("bare text<p>x</p>").map(block => block.tag), ["p", "p"]);
});

test("text LP uses the last H1 at or before the reading block and falls back before the first H1", () => {
  const contents = [text("t1", "<h1>First</h1><p>a</p><h1>Second</h1><p>b</p>")];
  assert.equal(textLearningPointLp({ lessonNumber: 4, contents, contentId: "t1", blockIndex: 0 }), "4.1");
  assert.equal(textLearningPointLp({ lessonNumber: 4, contents, contentId: "t1", blockIndex: 1 }), "4.1");
  assert.equal(textLearningPointLp({ lessonNumber: 4, contents, contentId: "t1", blockIndex: 2 }), "4.2");
  assert.equal(textLearningPointLp({ lessonNumber: 4, contents, contentId: "t1", blockIndex: 3 }), "4.2");

  const beforeFirst = [text("t1", "<p>lead</p><h1>First</h1>")];
  assert.equal(textLearningPointLp({ lessonNumber: 4, contents: beforeFirst, contentId: "t1", blockIndex: 0 }), "4.1");
});

test("text LP counts H1 points across contents and falls back to the content ordinal when there is no H1", () => {
  const across = [text("t1", "<h1>One</h1><p>a</p>"), text("t2", "<p>lead</p><h1>Two</h1>")];
  assert.equal(textLearningPointLp({ lessonNumber: 2, contents: across, contentId: "t2", blockIndex: 0 }), "2.1");
  assert.equal(textLearningPointLp({ lessonNumber: 2, contents: across, contentId: "t2", blockIndex: 1 }), "2.2");

  const noHeadings = [text("t1", "<p>a</p>"), text("t2", "<p>b</p>")];
  assert.equal(textLearningPointLp({ lessonNumber: 2, contents: noHeadings, contentId: "t1", blockIndex: 0 }), "2.1");
  assert.equal(textLearningPointLp({ lessonNumber: 2, contents: noHeadings, contentId: "t2", blockIndex: 0 }), "2.2");

  const withPdf = [text("t1", "<p>a</p>"), pdf("p1")];
  assert.equal(textLearningPointLp({ lessonNumber: 3, contents: withPdf, contentId: "p1", blockIndex: 0 }), "3.2");
  assert.equal(textLearningPointLp({ lessonNumber: 3, contents: [pdf("p1")], contentId: "p1", blockIndex: 0 }), "3.1");
});
