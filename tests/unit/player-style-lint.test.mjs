import { test } from "node:test";
import assert from "node:assert/strict";
import { lintPlayerStyles } from "../../scripts/lint-player-styles.mjs";

test("global lesson interaction styles must yield to components, including inside media rules", () => {
  const before = ".la button:hover:not(:disabled) { background:#edf7f3 }";
  assert.equal(lintPlayerStyles(before).length, 1);
  assert.equal(lintPlayerStyles("@media (hover:hover) { .other, .la button:active { background-color:white } }").length, 1);
  assert.equal(lintPlayerStyles(".la button:where(:hover) { background:white !important }").length, 1);
  assert.equal(lintPlayerStyles(".la .la-controlled-video button:hover { background: white }").length, 1);
  assert.equal(lintPlayerStyles(".la-video-stage button:is(:hover, :active) { background: white }").length, 1);
  assert.equal(lintPlayerStyles(".la button:hover:where(:not(.la-video-surface), *) { background:white }").length, 1);
  assert.equal(lintPlayerStyles(".la:not(.la-video-surface) button:hover { background:white }").length, 1);
  assert.deepEqual(lintPlayerStyles(`
    .la button:hover:not(:disabled):where(:not(.la-video-surface)) { background:#edf7f3 }
    .la button:not(:disabled):where(:hover) { background:#edf7f3 }
    .la .toolbar button:hover { background:green }
    .la button:focus-visible { outline:2px solid blue }
  `), []);
});

test("the video hit area must not paint over the frame in any interaction state", () => {
  assert.equal(lintPlayerStyles(".la-video-surface:focus-visible { background-image:linear-gradient(red,red) }").length, 1);
  assert.equal(lintPlayerStyles(".la-video-surface::before { background:#fff }").length, 1);
  assert.deepEqual(lintPlayerStyles(`
    .la-controlled-video .la-video-surface:active { background:transparent }
    .la-video-surface .la-video-buffering { background:black }
    .la-controlled-video .la-video-controls button:hover { background:white }
  `), []);
});
