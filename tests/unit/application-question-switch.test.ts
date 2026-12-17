import assert from 'node:assert/strict';
import { test } from 'node:test';
import { build } from 'esbuild';
import { chromium } from 'playwright';

test('learner switches questions and restores independent drafts in Chromium', async () => {
  const bundle = await build({
    entryPoints: ['tests/fixtures/application-multi/main.tsx'],
    bundle: true,
    write: false,
    platform: 'browser',
    outfile: 'application.js',
    jsx: 'automatic',
    external: ['/portal/*'],
    loader: { '.css': 'local-css', '.woff2': 'dataurl' },
    plugins: [{
      name: 'next-components',
      setup(builder) {
        builder.onResolve({ filter: /^next\/(image|link)$/ }, args => ({ path: args.path, namespace: 'mock' }));
        builder.onLoad({ filter: /.*/, namespace: 'mock' }, args => ({
          loader: 'tsx',
          resolveDir: process.cwd(),
          contents: args.path.endsWith('image')
            ? 'export default function Image(props) { return <img {...props} />; }'
            : 'export default function Link({prefetch, ...props}) { return <a {...props} />; }',
        }));
      },
    }],
  });
  const browser = await chromium.launch({ args: ['--mute-audio', '--disable-audio-output'] });
  try {
    const context = await browser.newContext();
    const page = await context.newPage();
    const records = new Map();
    const application = { id: 'lesson', revision: 'test', paragraphs: ['First question'], reference: [], questions: [
      { id: 'first', paragraphs: ['First question'], reference: [] },
      { id: 'second', paragraphs: ['Second question'], reference: [] },
    ] };
    await page.route('**/*', async route => {
      const url = new URL(route.request().url());
      if (url.origin !== 'https://questions.test') return route.abort();
      if (url.pathname === '/') return route.fulfill({
        contentType: 'text/html', body: '<!doctype html><main id="root"></main>',
      });
      if (!url.pathname.startsWith('/api/')) return route.abort();
      const request = route.request();
      const id = request.headers()['x-application-question-id'];
      if (request.method() === 'PUT') {
        const body = request.postDataJSON();
        const data = { ...body, version: body.expectedVersion + 1, lessonId: 'lesson', kind: 'application' };
        records.set(id, data);
        return route.fulfill({ json: { ok: true, data } });
      }
      return route.fulfill({ json: { ok: true, data: records.get(id) ?? null, definition: { knowledge: [], application } } });
    });
    await page.goto('https://questions.test/');
    for (const file of bundle.outputFiles) {
      if (file.path.endsWith('.css')) await page.addStyleTag({ content: file.text });
    }
    await page.addScriptTag({ content: bundle.outputFiles.find(file => file.path.endsWith('.js'))!.text });
    await page.getByRole('button', { name: /First question/ }).click({ timeout: 20000 });
    await page.getByRole('textbox', { name: /edit/i }).fill('First draft');
    await page.getByRole('button', { name: /exit/i }).click();
    await page.getByRole('button', { name: /Second question/ }).click();
    await page.getByRole('textbox', { name: /edit/i }).fill('Second draft');
    await page.getByRole('button', { name: /exit/i }).click();
    await page.getByRole('button', { name: /First question/ }).click();
    assert.equal(await page.getByRole('textbox', { name: /edit/i }).innerText(), 'First draft');
    assert.equal(records.get('second').attempt.answer, 'Second draft');
  } finally { await browser.close(); }
});
