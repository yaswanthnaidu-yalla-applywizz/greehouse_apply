import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { chromium, type Browser } from 'playwright';
import { PlaywrightScanner } from '../src/scanner/playwrightScanner.js';
import { task1ApplyHiddenForm, task1ConditionalRequiredField } from './fixtures/task1CaseForms.js';

describe('AI agent Task 2 scanner regressions', () => {
  let browser: Browser;

  before(async () => {
    browser = await chromium.launch({ headless: true });
  });

  after(async () => {
    await browser?.close();
  });

  async function scanHtml(html: string) {
    const page = await browser.newPage();
    await page.route('https://boards.greenhouse.io/acme/jobs/123', (route) => route.fulfill({
      status: 200,
      contentType: 'text/html',
      body: html,
    }));
    try {
      return await new PlaywrightScanner({ timeoutMs: 3000 }).scanSingleUrl(
        'https://boards.greenhouse.io/acme/jobs/123',
        page,
        true,
      );
    } finally {
      await page.close();
    }
  }

  it('discovers a form opened by a visible Apply control', async () => {
    const result = await scanHtml(task1ApplyHiddenForm.html);
    assert.equal(result.isExpired, false);
    assert.ok(result.fields.some((field) => field.name === 'name' && field.isRequired));
  });

  it('does not activate an Apply label that is also a form submit control', async () => {
    const page = await browser.newPage();
    const url = 'https://boards.greenhouse.io/acme/jobs/123';
    await page.route(url, (route) => route.fulfill({
      status: 200,
      contentType: 'text/html',
      body: '<form id="application_form" onsubmit="window.submitted = true; return false"><button>Apply</button><div hidden><input name="name" required></div></form>',
    }));
    try {
      const result = await new PlaywrightScanner({ timeoutMs: 3000 }).scanSingleUrl(url, page, true);
      assert.equal(result.fields.length, 0);
      assert.equal(await page.evaluate(() => Boolean((window as Window & { submitted?: boolean }).submitted)), false);
    } finally {
      await page.close();
    }
  });

  it('discovers required fields revealed by a conditional choice', async () => {
    const result = await scanHtml(task1ConditionalRequiredField.html);
    const details = result.fields.find((field) => field.name === 'details');
    assert.ok(details);
    assert.equal(details.isRequired, true);
    assert.equal(details.metadata?.dependsOn, 'do_you_need_sponsorship');
    assert.deepEqual(details.metadata?.triggerValues, ['Yes']);
  });

  it('preserves visible known-good forms and explicit closed-posting classification', async () => {
    const knownGood = await scanHtml('<form id="application_form"><label for="email">Email</label><input id="email" name="email" type="email" required></form>');
    assert.equal(knownGood.isExpired, false);
    assert.ok(knownGood.fields.some((field) => field.name === 'email' && field.isRequired));

    const closed = await scanHtml('<main>This position is no longer available.</main>');
    assert.equal(closed.isExpired, true);
  });
});
