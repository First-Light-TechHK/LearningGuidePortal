import assert from 'node:assert/strict';
import { test } from 'node:test';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { getMessages } from '../../lib/i18n/messages';

test('activation page reports actual resend errors and honours the server wait in both languages', async () => {
  const bundle = await build({
    stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
      import React from 'react';
      import {createRoot} from 'react-dom/client';
      import {AuthForm} from './components/portal/AuthForm';
      import {CheckEmail} from './components/portal/CheckEmail';
      import {getMessages} from './lib/i18n/messages';
      const locale = location.pathname.split('/')[1];
      const copy = getMessages(locale).auth;
      const params = new URLSearchParams(location.search);
      const component = location.pathname.endsWith('/sign-up')
        ? <AuthForm locale={locale} mode="sign-up" signupDesign copy={copy} returnTo={'/'+locale+'/portal'}/>
        : <CheckEmail locale={locale} copy={copy} initialEmail={params.get('email') || ''} initialDeliveryFailed={params.get('delivery') === 'failed'}/>;
      createRoot(document.querySelector('main')).render(component);
    ` },
    bundle: true, write: false, platform: 'browser', jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"production"' },
    plugins: [{ name: 'next-link', setup(builder) {
      builder.onResolve({filter:/^next\/image$/}, () => ({path:'image',namespace:'image'}));
      builder.onLoad({filter:/.*/,namespace:'image'}, () => ({ loader:'tsx', resolveDir:process.cwd(), contents:'export default function Image(props){return <img {...props} />;}' }));
      builder.onResolve({filter: /^next\/link$/}, () => ({path:'anchor',namespace:'test'}));
      builder.onLoad({filter:/.*/,namespace:'test'}, () => ({
        loader:'tsx', resolveDir:process.cwd(), contents:'export default function Link(props){return <a {...props} />;}',
      }));
    } }],
  });
  const browser = await chromium.launch();
  try {
    for (const locale of ['zh-CN','en-GB'] as const) {
      const page = await browser.newPage();
      const copy = getMessages(locale).auth;
      let waiting = 0;
      let action = 'failure';
      await page.route('http://activation.test/**', async route => {
        const pathname = new URL(route.request().url()).pathname;
        if (pathname.endsWith('/register')) {
          return route.fulfill({status:503,json:{ok:false,code:'EMAIL_DELIVERY_FAILED'}});
        }
        if (pathname.endsWith('/check-email') && route.request().method() === 'POST') {
          return route.fulfill({ json: {ok: true, data: {exists: true, pending: true, retryAfter: waiting}} });
        }
        if (pathname.endsWith('/resend-verification')) {
          if (action === 'failure') return route.fulfill({ status: 503, json: {ok: false, code:'EMAIL_DELIVERY_FAILED', data:{retryAfter:0}} });
          if (action === 'daily') return route.fulfill({ status: 429, json: {ok:false,code:'VERIFICATION_DAILY_LIMIT',data:{retryAfter:0}} });
          if (action === 'success') {
            waiting = 12;
            return route.fulfill({json:{ok:true,data:{accepted:true,retryAfter:waiting}}});
          }
          waiting = 7;
          return route.fulfill({ status:429, json:{ok:false,code:'VERIFICATION_RATE_LIMITED',data:{retryAfter:waiting}} });
        }
        return route.fulfill({body:'<main></main>', contentType:'text/html'});
      });
      await page.goto('http://activation.test/'+locale+'/portal/sign-up');
      await page.addScriptTag({content:bundle.outputFiles[0].text});
      await page.locator('input[autocomplete="name"]').fill('Test Learner');
      await page.locator('input[type="email"]').fill('qa@example.test');
      await page.locator('input[autocomplete="new-password"]').fill('ExamplePass123!');
      await page.locator('[name="termsAccepted"]').check();
      await page.locator('button.auth-submit').click();
      await page.waitForURL(url => url.pathname.endsWith('/check-email') && url.searchParams.get('delivery') === 'failed');
      assert.equal(new URL(page.url()).searchParams.get('email'), 'qa@example.test');
      await page.addScriptTag({content:bundle.outputFiles[0].text});
      await page.getByRole('heading', {name:copy.checkEmailTitle}).waitFor();
      await page.getByText(copy.activationDeliveryFailed,{exact:true}).waitFor();
      await page.reload();
      await page.addScriptTag({content:bundle.outputFiles[0].text});
      await page.getByRole('heading',{name:copy.checkEmailTitle}).waitFor();
      assert.equal(await page.getByRole('alert').count(),0);
      assert.doesNotMatch(await page.locator('.check-email-description').innerText(), /我们已向|we sent/i);
      const resend = page.getByRole('button');
      await resend.click();
      await page.getByRole('alert').waitFor();
      assert.match(await page.getByRole('alert').innerText(), /激活邮件|activation email/i);
      assert.equal(await resend.isEnabled(), true);
      action = 'daily';
      await resend.click();
      await page.getByText(copy.verificationDailyLimit,{exact:true}).waitFor();
      action = 'cooldown';
      await resend.click();
      await page.waitForFunction(() => /(?:^|\D)[67](?:\D|$)/.test(document.querySelector('button')?.textContent ?? ''));
      assert.match(await resend.innerText(), /(?:^|\D)[67](?:\D|$)/);
      waiting = 0;
      action = 'success';
      await resend.click();
      await page.getByText(copy.resendSent,{exact:true}).waitFor();
      assert.match(await resend.innerText(), /(?:^|\D)1[12](?:\D|$)/);
      await page.close();
    }
  } finally { await browser.close(); }
});
