import test from 'node:test';
import { browserAssertionEvidence } from '../fixtures/browser-assertion-evidence';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { mkdir, readFile } from 'node:fs/promises';

test('shared video toolbar keeps controls usable without playback or picture-in-picture notices', async () => {
  const bundle = await build({ stdin: { contents: `import React from 'react'; import {createRoot} from 'react-dom/client'; import {VideoPlayer} from './components/video-player/VideoPlayer'; import {videoPlayerLabels} from './components/portal/videoPlayerLabels'; window.mount = locale => createRoot(document.getElementById('root')).render(React.createElement(VideoPlayer, {labels:videoPlayerLabels(locale)}));`, resolveDir: process.cwd(), loader: 'tsx' }, bundle: true, write: false, outfile: "video-test.js", platform: 'browser', jsx: 'automatic', define: { 'process.env.NODE_ENV': '"production"' }, tsconfig: 'tsconfig.json' });
  const browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL || undefined });
  try {
    for (const locale of ['en-GB', 'zh-CN']) {
      const page = await browser.newPage();
      await page.setContent('<!doctype html><div class="la" id="root"></div>');
      await page.addStyleTag({ content: await readFile('components/video-player/video-player.css', 'utf8') });
      await page.evaluate(() => {
        Object.defineProperty(document, 'pictureInPictureEnabled', { value: true, configurable: true });
        HTMLVideoElement.prototype.requestPictureInPicture = async function () {
          Object.defineProperty(document, 'pictureInPictureElement', { value: this, configurable: true });
          this.dispatchEvent(new Event('enterpictureinpicture'));
          return {} as PictureInPictureWindow;
        };
        document.exitPictureInPicture = async () => {
          const video = document.pictureInPictureElement;
          Object.defineProperty(document, 'pictureInPictureElement', { value: null, configurable: true });
          video?.dispatchEvent(new Event('leavepictureinpicture'));
        };
      });
      await page.addScriptTag({ content: bundle.outputFiles[0].text });
      await page.evaluate(locale => (window as unknown as {mount: (locale: string) => void}).mount(locale), locale);
      const speed = page.getByRole('combobox', { name: locale === 'zh-CN' ? '播放速度' : 'Playback speed' });
      const speedControl = page.locator('.la-video-speed'), speedLabel = speedControl.locator('span');
      const defaultSpeed = locale === 'zh-CN' ? '倍速' : 'Speed';
      assert.equal(await speed.inputValue(), '1');
      assert.equal(await page.locator('video').evaluate(video => (video as HTMLVideoElement).playbackRate), 1);
      assert.equal(await speedLabel.textContent(), defaultSpeed);
      assert.equal(await speed.locator('option[value="1"]').textContent(), '1.0×');
      assert.equal(await speedControl.evaluate(e => getComputedStyle(e).borderTopWidth), '0px');
      assert.equal(await speed.evaluate(e => getComputedStyle(e).borderTopWidth), '0px');
      await mkdir('test-results/video-speed', { recursive: true });
      for (const width of [1100, 390, 320]) {
        await page.setViewportSize({ width, height: 800 });
        assert.equal(await speedLabel.textContent(), defaultSpeed);
        assert.equal(await speedControl.evaluate(e => e.scrollWidth > e.clientWidth), false);
        await page.screenshot({ path: `test-results/video-speed/${locale}-default-${width}.png` });
      }
      await page.setViewportSize({ width: 1100, height: 800 });
      for (const rate of ['0.5', '0.75', '1', '1.25', '1.5', '1.75', '2']) {
        await speed.selectOption(rate);
        assert.equal(await page.locator('video').evaluate(video => (video as HTMLVideoElement).playbackRate), Number(rate));
        assert.equal(await speedLabel.textContent(), rate === '1' ? defaultSpeed : `${rate}×`);
      }
      await speed.selectOption('1'); await speed.focus();
      // On macOS Chromium, native type-ahead selects the next matching rate.
      // Linux changes a focused select directly with ArrowDown.
      const key = process.platform === 'darwin' ? '1' : 'ArrowDown';
      await speed.evaluate(el => {
        const events: object[] = [];
        Reflect.set(el, 'qaSpeedEvents', events);
        for (const type of ['keydown', 'keyup', 'input', 'change']) {
          el.addEventListener(type, event => events.push({type, ms: performance.now(), value: (el as HTMLSelectElement).value,
            key: event instanceof KeyboardEvent ? event.key : undefined}), {once: true});
        }
      });
      await page.keyboard.press(key);
      const state = await speed.evaluate(el => ({focused: document.activeElement === el,
        value: (el as HTMLSelectElement).value, rate: document.querySelector('video')!.playbackRate,
        label: document.querySelector('.la-video-speed > span')?.textContent, events: Reflect.get(el, 'qaSpeedEvents')}));
      let evidence = '';
      if (state.value !== '1.25' || state.rate !== 1.25) {
        evidence = await browserAssertionEvidence(page, 'test-results/video-speed', locale+'-speed-failure',
          'tests/unit/video-controls.test.ts', {locale, key, state});
      }
      const message = `native keyboard selection remains available; key=${key}, ${JSON.stringify(state)}; ${evidence}`;
      assert.equal(state.value, '1.25', message);
      assert.equal(state.rate, 1.25, message);
      await page.locator('video').evaluate(video => { (video as HTMLVideoElement).playbackRate = 1; });
      await page.waitForFunction(expected => document.querySelector('.la-video-speed > span')?.textContent === expected, defaultSpeed);
      await speed.selectOption('1.5');
      assert.equal(await page.locator('video').evaluate(video => (video as HTMLVideoElement).playbackRate), 1.5);
      await page.locator('video').evaluate(video => { Object.defineProperty(video, 'duration', { value: 120 }); video.dispatchEvent(new Event('loadedmetadata')); });
      const play = page.getByRole('button', { name: locale === 'zh-CN' ? '播放' : 'Play', exact: true });
      await page.locator('video').evaluate(video => { (video as HTMLVideoElement).play = async () => { throw new DOMException('Interrupted by pause', 'AbortError'); }; });
      await page.locator('.la-video-surface').click();
      assert.equal(await page.locator('.la-video-action-feedback').count(),0,'rejected play has no successful action feedback');
      await play.click();
      assert.equal(await page.getByRole('status').count(), 0, 'interrupted playback has no operation notice');
      await page.addScriptTag({ content: `(video => {
        let paused = true;
        Object.defineProperty(video, 'paused', { configurable: true, get: () => paused });
        video.play = async () => { paused = false; video.dispatchEvent(new Event('play')); };
        video.pause = () => { paused = true; video.dispatchEvent(new Event('pause')); };
      })(document.querySelector('video'));` });
      await play.click();
      await page.getByRole('button', { name: locale === 'zh-CN' ? '暂停' : 'Pause', exact: true }).click();
      await play.waitFor();
      assert.equal(await page.getByRole('status').count(), 0, 'play and pause remain usable without notices');
      const enter = locale === 'zh-CN' ? '进入画中画' : 'Enter picture-in-picture';
      const exit = locale === 'zh-CN' ? '退出画中画' : 'Exit picture-in-picture';
      await page.getByRole('button', { name: enter, exact: true }).click();
      await page.getByRole('button', { name: exit, exact: true }).waitFor();
      assert.equal(await page.getByRole('button', { name: exit, exact: true }).getAttribute('aria-pressed'), 'true');
      assert.equal(await page.getByRole('status').count(), 0, 'active picture-in-picture has no notice');
      await page.getByRole('button', { name: exit, exact: true }).click();
      await page.getByRole('button', { name: enter, exact: true }).waitFor();
      assert.equal(await page.getByRole('status').count(), 0);
      await page.locator('video').evaluate(video => { (video as HTMLVideoElement).requestPictureInPicture = async () => { throw new Error('denied'); }; });
      await page.getByRole('button', { name: enter, exact: true }).click();
      assert.equal(await page.getByRole('status').count(), 0, 'picture-in-picture rejection has no notice');
      assert.equal(await page.getByRole('alert').count(), 0);
      await play.click();
      await page.getByRole('button', { name: locale === 'zh-CN' ? '暂停' : 'Pause', exact: true }).waitFor();
      await page.close();
    }
  } finally { await browser.close(); }
});

test('volume hover opens a separated vertical slider with zero mute, keyboard/touch control and media state synchronisation', async () => {
  const bundle = await build({ stdin: { contents: `import React from 'react'; import {createRoot} from 'react-dom/client'; import {VideoPlayer} from './components/video-player/VideoPlayer'; import {videoPlayerLabels} from './components/portal/videoPlayerLabels'; window.mount = locale => createRoot(document.getElementById('root')).render(<div className="la"><VideoPlayer labels={videoPlayerLabels(locale)} muted onVolumeChange={() => {window.volumeEvents = (window.volumeEvents || 0) + 1;}} style={{width:'100%',aspectRatio:'16/9'}}/></div>);`, resolveDir: process.cwd(), loader: 'tsx' }, bundle: true, write: false, outfile: "video-test.js", platform: 'browser', jsx: 'automatic' });
  const browser = await chromium.launch();
  await mkdir('test-results/video-volume', { recursive: true });
  try {
    for (const locale of ['en-GB', 'zh-CN']) for (const width of [1100, 390, 320, 667]) {
      const touch = width < 800;
      const context = await browser.newContext({ viewport: { width, height: width === 667 ? 375 : 800 }, hasTouch: touch });
      const page = await context.newPage();
      await page.setContent('<!doctype html><div id="root"></div>');
      await page.addScriptTag({ content: 'window.__name=value=>value' });
      await page.addStyleTag({ content: await readFile('components/video-player/video-player.css', 'utf8') });
      await page.addScriptTag({ content: bundle.outputFiles[0].text });
      await page.evaluate(locale => (window as any).mount(locale), locale);
      const name = locale === 'zh-CN' ? '音量' : 'Volume';
      const button = page.locator('.la-video-volume button');
      const slider = page.getByRole('slider', { name, exact: true });
      if (touch) {
        await button.tap();
        assert.equal(await page.locator('video').evaluate(video => (video as HTMLVideoElement).muted), false, 'tap restores audio');
        await button.tap();
        assert.equal(await page.locator('video').evaluate(video => (video as HTMLVideoElement).muted), true, 'second tap mutes');
        assert.equal(await slider.count(), 1, 'touch mute toggling keeps the slider available');
      } else {
        await button.hover();
        assert.equal(await slider.count(), 1, 'hover opens without a click');
        const icon = (await button.boundingBox())!;
        const popup = (await page.locator('.la-video-volume-panel').boundingBox())!;
        assert.ok(Math.abs(popup.x + popup.width / 2 - icon.x - icon.width / 2) < 1, 'panel is centred over the icon');
        assert.ok(icon.y - popup.y - popup.height >= 19, 'panel has a visible 20px gap above the icon');
        await page.mouse.move(icon.x + icon.width / 2, icon.y - 10, { steps: 5 });
        assert.equal(await slider.count(), 1, 'crossing the gap keeps the panel open');
        await slider.hover();
        assert.equal(await slider.count(), 1, 'pointer can reach the slider');
        await page.mouse.move(0, 0);
        assert.equal(await slider.count(), 0, 'leaving the control dismisses the hover panel');
        await button.hover();
        await button.click();
        assert.equal(await slider.count(), 1, 'click after hover does not immediately close the panel');
        await button.click();
      }
      assert.equal(await button.getAttribute('aria-expanded'), 'true');
      assert.equal(await slider.getAttribute('aria-orientation'), 'vertical');
      assert.equal(await slider.inputValue(), '0', 'initial muted media is represented as zero');
      assert.equal(await button.locator('.lucide-volume-x').count(), 1);
      await slider.focus();
      await page.keyboard.press('Home');
      await page.keyboard.press('ArrowUp');
      assert.equal(await slider.inputValue(), '1');
      assert.deepEqual(await page.locator('video').evaluate(video => ({ volume: (video as HTMLVideoElement).volume, muted: (video as HTMLVideoElement).muted })), { volume: .01, muted: false });
      await page.keyboard.press('End');
      assert.equal(await slider.inputValue(), '100');
      assert.equal(await page.locator('video').evaluate(video => (video as HTMLVideoElement).volume), 1);
      await page.keyboard.press('Home');
      assert.equal(await slider.inputValue(), '0');
      assert.equal(await page.locator('video').evaluate(video => (video as HTMLVideoElement).muted), true);
      const box = (await slider.boundingBox())!;
      const x = box.x + box.width / 2, y = box.y + box.height * .4;
      if (touch) await page.touchscreen.tap(x, y);
      else { await page.mouse.move(x, box.y + box.height - 6); await page.mouse.down(); await page.mouse.move(x, y, { steps: 5 }); await page.mouse.up(); }
      const selected = Number(await slider.inputValue());
      assert.ok(selected > 30 && selected < 90, 'pointer/touch input selects intermediate volume');
      assert.deepEqual(await page.locator('video').evaluate(video => ({ volume: (video as HTMLVideoElement).volume, muted: (video as HTMLVideoElement).muted })), { volume: selected / 100, muted: false });
      await page.locator('video').evaluate(video => { (video as HTMLVideoElement).volume = .37; });
      await page.waitForFunction(() => document.querySelector('.la-video-volume input')?.getAttribute('value') === '37');
      await page.locator('video').evaluate(video => { (video as HTMLVideoElement).muted = true; });
      await page.waitForFunction(() => document.querySelector('.la-video-volume input')?.getAttribute('value') === '0');
      await page.locator('video').evaluate(video => { (video as HTMLVideoElement).muted = false; });
      await page.waitForFunction(() => document.querySelector('.la-video-volume input')?.getAttribute('value') === '37');
      assert.ok(await page.evaluate(() => (window as any).volumeEvents > 0), 'parent volume callback still receives media events');
      const panel = (await page.locator('.la-video-volume-panel').boundingBox())!;
      assert.ok(panel.x >= 0 && panel.x + panel.width <= width, 'panel stays inside the viewport');
      assert.ok(box.height > box.width * 2, `slider is vertical: ${JSON.stringify({ locale, touch, box, panel })}`);
      assert.ok(panel.y >= 0 && box.x >= panel.x && box.x + box.width <= panel.x + panel.width, 'slider and panel fit the viewport');
      assert.equal(await slider.evaluate(element => getComputedStyle(element).backgroundColor), 'rgba(0, 0, 0, 0)', 'form styles cannot cover the track with an input background');
      if (touch) await page.touchscreen.tap(x, box.y + 6);
      else await page.mouse.click(x, box.y + 6);
      assert.ok(Number(await slider.inputValue()) >= 95, 'top of the slider is maximum volume');
      if (touch) await page.touchscreen.tap(x, box.y + box.height - 6);
      else await page.mouse.click(x, box.y + box.height - 6);
      assert.ok(Number(await slider.inputValue()) <= 5, 'bottom of the slider is minimum volume');
      await slider.fill('37');
      await page.screenshot({ path: `test-results/video-volume/${locale}-${width === 320 ? 'small-mobile' : width === 667 ? 'landscape' : touch ? 'mobile' : 'desktop'}.png` });
      await slider.focus();
      await page.keyboard.press('Escape');
      assert.equal(await slider.count(), 0);
      assert.equal(await button.evaluate(element => element === document.activeElement), true);
      await page.keyboard.press('Enter');
      assert.equal(await slider.inputValue(), '0', 'Enter mutes while opening the panel');
      await page.keyboard.press('Space');
      assert.equal(await slider.inputValue(), '37', 'Space restores the previous volume');
      await page.locator('.la-video-surface').click({ position: { x: 8, y: 8 } });
      assert.equal(await slider.count(), 0, 'outside click dismisses');
      await button.click();
      await slider.focus();
      await page.keyboard.press('Tab');
      await slider.waitFor({ state: 'detached' });
      assert.equal(await slider.count(), 0, 'tabbing out dismisses');
      if (!touch) {
        await page.mouse.move(0, 0);
        await button.hover();
        const dragBox = (await slider.boundingBox())!;
        await page.mouse.move(dragBox.x + dragBox.width / 2, dragBox.y + dragBox.height / 2);
        await page.mouse.down();
        await page.mouse.move(dragBox.x - 30, dragBox.y + dragBox.height / 2);
        assert.equal(await slider.count(), 1, 'dragging outside does not interrupt volume adjustment');
        await page.mouse.up();
        assert.equal(await slider.count(), 0, 'releasing outside dismisses the panel');
        await page.locator('video').evaluate(video => { (video as HTMLVideoElement).volume = .37; });
      }
      await page.locator('.la-controlled-video').evaluate(element => { (element as any).requestFullscreen = undefined; });
      await page.getByRole('button', { name: locale === 'zh-CN' ? '切换全屏' : 'Toggle fullscreen', exact: true }).click();
      await button.click();
      await slider.fill('37');
      await slider.focus();
      await page.keyboard.press('End');
      assert.equal(await page.locator('video').evaluate(video => (video as HTMLVideoElement).volume), 1, 'fullscreen volume remains usable');
      await context.close();
    }
  } finally { await browser.close(); }
});
