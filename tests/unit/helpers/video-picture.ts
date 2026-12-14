import assert from "node:assert/strict";
import type { Locator } from "playwright";
import sharp from "sharp";

// This check is for the textured flower fixture only. Use the composited page:
// the media clock and decoded video pixels still advance underneath an opaque layer.
export async function assertFlowerPicture(video: Locator, state: string, expectedHover: boolean) {
  const surface = video.locator("..").locator(":scope > .la-video-surface");
  assert.equal(await surface.evaluate(node => node.matches(":hover")), expectedHover, `Unexpected hover target ${state}`);
  const paint = await surface.evaluate(node => {
    const style = getComputedStyle(node);
    return [style.backgroundColor, style.backgroundImage];
  });
  assert.deepEqual(paint, ["rgba(0, 0, 0, 0)", "none"], `Video hit area paints over the picture ${state}`);
  const box = await video.boundingBox();
  assert.ok(box && box.width > 100 && box.height > 100, `Video missing ${state}`);
  const shot = await video.page().screenshot({ clip: {
    x: box.x + box.width / 4, y: box.y + box.height / 4, width: box.width / 2, height: box.height / 2,
  } });
  const { channels } = await sharp(shot).stats();
  assert.ok(channels.slice(0, 3).some(channel => channel.stdev > 10), `Video picture is blank ${state}`);
}
