import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { readFileSync } from 'node:fs';

test('catalogue course grid fits narrow mobile screens without horizontal scrolling', async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.setContent('<main class="portal-page"><section class="portal-section portal-catalog-courses"><div class="portal-course-grid"><article class="portal-course-card">European philosophy</article><article class="portal-course-card">Quintus Horatius Flaccus</article></div></section></main>');
    await page.addStyleTag({ content: readFileSync('app/styles.css', 'utf8') });
    await page.addStyleTag({ content: readFileSync('app/portal-design.css', 'utf8') });
    for (const width of [320, 390, 720]) {
      await page.setViewportSize({ width, height: 844 });
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `overflow at ${width}px`);
      const cards = await page.locator('.portal-course-card').evaluateAll(elements => elements.map(element => ({ width: element.getBoundingClientRect().width, left: element.getBoundingClientRect().left })));
      assert.ok(cards.every(card => card.width >= width - 42), `unreadable card width at ${width}px`);
      assert.equal(cards[0].left, cards[1].left);
    }
  } finally { await browser.close(); }
});
