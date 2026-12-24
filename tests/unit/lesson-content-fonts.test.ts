import assert from "node:assert/strict";
import { test } from "node:test";
import type { LessonContent } from "../../contracts/lesson-content";
import { sanitiseLessonContents, sanitiseRichHtml, validateLessonContents } from "../../services/lessonContent";
import { buildTextLessonPreview } from "../../services/textLessonPreview";

const courseId = "course_123";
const fonts = ["albert-sans", "jost", "castoro-titling", "libre-baskerville", "default"] as const;
const fontTags = ["span", "p", "h1", "h2", "h3", "h4", "h5", "h6", "li", "blockquote", "div", "td", "th", "em", "strong", "b", "i", "u", "s", "mark", "sub", "sup", "a", "code", "pre"] as const;

test("rich HTML keeps whitelisted data-font values on every supported formatting tag", () => {
  for (const font of fonts) {
    for (const tag of fontTags) {
      const source = tag === "a"
        ? `<a href="https://example.test/article" data-font="${font}">Link text</a>`
        : `<${tag} data-font="${font}">Text</${tag}>`;
      const clean = sanitiseRichHtml(source, courseId);
      assert.match(clean, new RegExp(`<${tag}[^>]*\\bdata-font="${font}"`), `${tag} should keep data-font="${font}"`);
      assert.match(clean, /Text|Link text/);
      assert.equal(sanitiseRichHtml(clean, courseId), clean, `${tag} data-font round-trip should be idempotent`);
    }
  }
});

test("rich HTML removes data-font values outside the whitelist without losing readable text", () => {
  const invalid = [
    "unknown",
    "cambria",
    "arial",
    "",
    "Albert-Sans",
    "JOST",
    " jost",
    "jost ",
    "default2",
    "albert_sans",
    "jost\" onclick=\"alert(1)",
    "jost<script>alert(1)</script>",
    "jost;color:red",
    "javascript:alert(1)",
  ];
  for (const value of invalid) {
    const escaped = value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    const html = `<p data-font="${escaped}">Block text</p><span data-font="${escaped}">Inline text</span>`;
    const clean = sanitiseRichHtml(html, courseId);
    assert.doesNotMatch(clean, /data-font/, `value ${JSON.stringify(value)} must be removed`);
    assert.doesNotMatch(clean, /onclick|<script|javascript/i);
    assert.match(clean, /Block text/);
    assert.match(clean, /Inline text/);
  }
});

test("rich HTML only keeps data-font on the approved attribute tags and preserves existing attributes", () => {
  const clean = sanitiseRichHtml(
    '<ul data-font="jost"><li data-font="jost" data-type="taskItem" data-checked="true"><label><input type="checkbox" data-font="jost" checked></label><div data-font="jost"><p data-font="jost">Item</p></div></li></ul>'
    + '<table><tbody><tr><td data-font="jost" colspan="2">Cell</td><th data-font="default">Head</th></tr></tbody></table>'
    + '<p data-font="libre-baskerville" style="text-align:center;position:fixed;color:#123456" onclick="alert(1)">Styled</p>'
    + '<span data-font="albert-sans" data-node-id="node-1" class="instance-node">Exhibit</span>'
    + '<span data-font="castoro-titling" data-image-align="right" data-caption="Caption">Media</span>'
    + '<img src="/api/course-media/course_123/7c831ab8-cc01-4d15-8d71-ef3524d08e09" data-font="jost" alt="Image">',
    courseId,
    ["node-1"],
  );
  assert.doesNotMatch(clean, /<ul[^>]*data-font/);
  assert.doesNotMatch(clean, /data-type="taskList"[^>]*data-font/);
  assert.doesNotMatch(clean, /<img[^>]*data-font/);
  assert.match(clean, /<li[^>]*data-font="jost"[^>]*data-type="taskItem" data-checked="true"/);
  assert.match(clean, /<td data-font="jost" colspan="2">Cell<\/td>/);
  assert.match(clean, /<th data-font="default">Head<\/th>/);
  assert.match(clean, /<p data-font="libre-baskerville" style="text-align:center;color:#123456">Styled<\/p>/);
  assert.doesNotMatch(clean, /position:|onclick/);
  assert.match(clean, /data-node-id="node-1" class="instance-node"[^>]*>Exhibit|data-font="albert-sans"[^>]*>Exhibit/);
  assert.match(clean, /data-font="castoro-titling" data-image-align="right" data-caption="Caption"/);
});

test("lesson validation, learner reads and text preview projections preserve data-font", () => {
  const html = '<h1 data-font="jost">Heading</h1><p>Default <span data-font="albert-sans">Albert</span> and <span data-font="castoro-titling">Castoro</span> and <span data-font="libre-baskerville">Libre</span> and <span data-font="default">Reset</span>.</p><p><strong data-font="jost">Bold</strong></p>';
  const lesson: LessonContent = { id: "text-1", title: "Fonts", type: "text", mode: "lecture", html, nodes: [] };

  const saved = validateLessonContents([lesson], courseId);
  assert.equal(saved[0].html, html);
  assert.equal(sanitiseLessonContents(saved, courseId)[0].html, html);

  const preview = buildTextLessonPreview({ contents: saved, body: "" }, courseId, false);
  assert.equal(preview.contents[0].html, html);
  const entitled = buildTextLessonPreview({ contents: saved, body: "" }, courseId, true);
  assert.equal(entitled.contents[0].html, html);

  const withPreview: LessonContent = {
    ...lesson,
    previewHtml: '<h1 data-font="jost">Heading</h1><p>Preview <span data-font="jost">Jost</span></p>',
  };
  const selected = buildTextLessonPreview({ contents: [withPreview], body: "" }, courseId, false);
  assert.equal(selected.contents[0].html, withPreview.previewHtml);
  assert.deepEqual(selected.textPreview?.points, { "text-1": "full" });
});
