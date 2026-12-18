import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { chromium, type Browser } from 'playwright';
import {
  task1ApplyHiddenForm,
  task1ConditionalRequiredField,
} from './fixtures/task1CaseForms.js';

describe('Task 1 synthetic browser cases', () => {
  let browser: Browser;

  before(async () => {
    browser = await chromium.launch({ headless: true });
  });

  after(async () => {
    await browser?.close();
  });

  it('reveals an Apply-hidden required form after activating Apply', async () => {
    assert.equal(task1ApplyHiddenForm.provenance, 'synthetic');
    const page = await browser.newPage();
    try {
      await page.setContent(task1ApplyHiddenForm.html);
      assert.equal(await page.locator('#application').isVisible(), false);

      await page.getByRole('button', { name: 'Apply' }).click();

      const nameField = page.getByLabel('Name');
      assert.equal(await nameField.isVisible(), true);
      assert.equal(await nameField.evaluate((field: HTMLInputElement) => field.required), true);
    } finally {
      await page.close();
    }
  });

  it('reveals the conditional field and preserves its required state', async () => {
    assert.equal(task1ConditionalRequiredField.provenance, 'synthetic');
    const page = await browser.newPage();
    try {
      await page.setContent(task1ConditionalRequiredField.html);
      const details = page.getByLabel('Explain your sponsorship needs');
      assert.equal(await details.isVisible(), false);

      await page.getByLabel('Yes', { exact: true }).check();

      assert.equal(await details.isVisible(), true);
      assert.equal(await details.getAttribute('aria-required'), 'true');
      assert.equal(await details.evaluate((field: HTMLTextAreaElement) => field.required), true);
    } finally {
      await page.close();
    }
  });
});
