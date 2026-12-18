import assert from 'node:assert/strict';
import { after, before, it } from 'node:test';
import { chromium, type Browser, type Page } from 'playwright';
import {
  createGreenhousePageAdapter,
  InvalidCommitValueError,
  StaleObservationError,
  UnsupportedControlError,
} from '../src/autobots/pageAdapter.js';

let browser: Browser;
before(async () => {
  const configuredChannel = process.env.AUTOBOTS_TEST_BROWSER_CHANNEL;
  const channel =
    configuredChannel === 'chrome' || configuredChannel === 'msedge' ? configuredChannel : undefined;
  if (configuredChannel && !channel) {
    throw new Error('AUTOBOTS_TEST_BROWSER_CHANNEL must be chrome or msedge.');
  }
  browser = await chromium.launch({ headless: true, ...(channel ? { channel } : {}) });
});
after(async () => {
  await browser?.close();
});

async function fixture(html: string): Promise<Page> {
  const page = await browser.newPage();
  await page.setContent(html);
  return page;
}

it('commits only the bound control and rejects reuse of its stale observation', async () => {
  const page = await fixture('<input id="first" value="old"><input id="second" value="untouched">');
  const adapter = createGreenhousePageAdapter(page);
  const target = await adapter.bindControl({ referenceId: 'frame-main:field-1', locator: page.locator('#first') });
  const observation = await adapter.observe(target);

  const result = await adapter.commitField({ target, observation, value: 'new' });

  assert.equal(result.committed, true);
  assert.equal(result.observation.contractVersion, 1);
  assert.ok(result.observation.revision > observation.revision);
  assert.equal(result.observation.control.kind, 'text');
  if (result.observation.control.kind !== 'text') assert.fail('text input expected');
  assert.equal(result.observation.control.value, 'new');
  assert.equal(await page.locator('#second').inputValue(), 'untouched');
  assert.equal(page.url(), 'about:blank');
  await assert.rejects(adapter.commitField({ target, observation, value: 'again' }), StaleObservationError);
  assert.equal(await page.locator('#first').inputValue(), 'new');
  await page.close();
});

it('commits through the caller-owned physical ElementHandle', async () => {
  const page = await fixture('<input id="physical" value="before">');
  const handle = await page.locator('#physical').elementHandle();
  if (!handle) assert.fail('physical input handle expected');
  const adapter = createGreenhousePageAdapter(page);
  const target = await adapter.bindControl({ referenceId: 'frame-main:physical-handle', handle });
  const observation = await adapter.observe(target);

  const result = await adapter.commitField({ target, observation, value: 'after' });

  assert.equal(result.committed, true);
  assert.equal(await page.locator('#physical').inputValue(), 'after');
  await page.close();
});

it('does not retarget a pinned handle after its original node is replaced', async () => {
  const page = await fixture('<input id="physical" value="before">');
  const handle = await page.locator('#physical').elementHandle();
  if (!handle) assert.fail('physical input handle expected');
  const adapter = createGreenhousePageAdapter(page);
  const target = await adapter.bindControl({ referenceId: 'frame-main:physical-replace', handle });
  const observation = await adapter.observe(target);
  await page.locator('#physical').evaluate((element) => element.replaceWith(element.cloneNode(true)));

  await assert.rejects(adapter.commitField({ target, observation, value: 'after' }), StaleObservationError);
  assert.equal(await page.locator('#physical').inputValue(), 'before');
  assert.equal(await handle.evaluate((element) => element.isConnected), false);
  await page.close();
});

it('uses the caller locator to disambiguate repeated labels', async () => {
  const page = await fixture('<label for="one">Email</label><input id="one" value="one"><label for="two">Email</label><input id="two" value="two">');
  const adapter = createGreenhousePageAdapter(page);
  const target = await adapter.bindControl({ referenceId: 'frame-main:field-2', locator: page.locator('#two') });
  const observation = await adapter.observe(target);

  const result = await adapter.commitField({ target, observation, value: 'second@example.test' });

  assert.equal(result.committed, true);
  assert.equal(await page.locator('#one').inputValue(), 'one');
  assert.equal(await page.locator('#two').inputValue(), 'second@example.test');
  await page.close();
});

it('rejects a select commit when its current choices changed after observation', async () => {
  const page = await fixture('<select id="role"><option value="eng">Engineer</option><option value="pm">Product Manager</option></select>');
  const adapter = createGreenhousePageAdapter(page);
  const target = await adapter.bindControl({ referenceId: 'frame-main:field-3', locator: page.locator('#role') });
  const observation = await adapter.observe(target);
  await page.locator('#role').evaluate((element) => {
    const option = document.createElement('option');
    option.value = 'other';
    option.textContent = 'Other';
    element.append(option);
  });

  await assert.rejects(adapter.commitField({ target, observation, value: 'pm' }), StaleObservationError);
  assert.equal(await page.locator('#role').inputValue(), 'eng');
  await page.close();
});

it('commits a checkbox using checked state readback', async () => {
  const page = await fixture('<label><input id="consent" type="checkbox"> I agree</label>');
  const adapter = createGreenhousePageAdapter(page);
  const target = await adapter.bindControl({ referenceId: 'frame-main:field-4', locator: page.locator('#consent') });
  const observation = await adapter.observe(target);

  const result = await adapter.commitField({ target, observation, value: true });

  assert.equal(result.committed, true);
  assert.equal(result.observation.control.kind, 'checkbox');
  if (result.observation.control.kind !== 'checkbox') assert.fail('checkbox expected');
  assert.equal(result.observation.control.checked, true);
  await page.close();
});

it('commits a select by an unambiguous visible option label and reads back its value', async () => {
  const page = await fixture('<select id="role"><option value="eng">Engineer</option><option value="pm">Product Manager</option></select>');
  const adapter = createGreenhousePageAdapter(page);
  const target = await adapter.bindControl({ referenceId: 'frame-main:field-5', locator: page.locator('#role') });
  const observation = await adapter.observe(target);

  const result = await adapter.commitField({ target, observation, value: 'Product Manager' });

  assert.equal(result.committed, true);
  assert.equal(result.observation.control.kind, 'select');
  if (result.observation.control.kind !== 'select') assert.fail('select expected');
  assert.equal(result.observation.control.value, 'pm');
  await page.close();
});

it('uploads caller-provided bytes without accepting a filesystem path', async () => {
  const page = await fixture('<input id="resume" type="file" accept="application/pdf">');
  const adapter = createGreenhousePageAdapter(page);
  const target = await adapter.bindControl({ referenceId: 'frame-main:field-6', locator: page.locator('#resume') });
  const observation = await adapter.observe(target);

  const result = await adapter.commitField({
    target,
    observation,
    value: { kind: 'upload', name: 'resume.pdf', mimeType: 'application/pdf', bytes: new Uint8Array([37, 80, 68, 70]) },
  });

  assert.equal(result.committed, true);
  assert.equal(result.observation.control.kind, 'file');
  if (result.observation.control.kind !== 'file') assert.fail('file input expected');
  assert.deepEqual(result.observation.control.files, [{ name: 'resume.pdf', size: 4, mimeType: 'application/pdf' }]);
  await page.close();
});

it('rejects uploads that violate native accept constraints or the configured size limit', async () => {
  const page = await fixture('<input id="resume" type="file" accept=".pdf, application/*" multiple>');
  const adapter = createGreenhousePageAdapter(page, { maxUploadBytes: 4 });
  const target = await adapter.bindControl({ referenceId: 'frame-main:upload-constraints', locator: page.locator('#resume') });
  const observation = await adapter.observe(target);

  await assert.rejects(adapter.commitField({ target, observation, value: { kind: 'upload', name: 'resume.txt', mimeType: 'text/plain', bytes: new Uint8Array([1]) } }), InvalidCommitValueError);
  await assert.rejects(adapter.commitField({ target, observation, value: { kind: 'upload', name: 'resume.pdf', mimeType: 'application/pdf', bytes: new Uint8Array([1, 2, 3, 4, 5]) } }), InvalidCommitValueError);
  await assert.rejects(adapter.commitField({ target, observation, value: [{ kind: 'upload', name: 'one.pdf', mimeType: 'application/pdf', bytes: new Uint8Array([1]) }] as never }), InvalidCommitValueError);
  const result = await adapter.commitField({ target, observation, value: { kind: 'upload', name: 'resume.bin', mimeType: 'application/octet-stream', bytes: new Uint8Array([1, 2]) } });
  assert.equal(result.committed, true);
  await page.close();
});

it('does not fill a replacement node after the original control was observed', async () => {
  const page = await fixture('<input id="email" value="before">');
  const adapter = createGreenhousePageAdapter(page);
  const target = await adapter.bindControl({ referenceId: 'frame-main:replace-race', locator: page.locator('#email') });
  const observation = await adapter.observe(target);
  await page.locator('#email').evaluate((element) => {
    const original = element as HTMLInputElement;
    const checkValidity = original.checkValidity.bind(original);
    original.checkValidity = () => {
      original.replaceWith(original.cloneNode(true));
      return checkValidity();
    };
  });

  await assert.rejects(adapter.commitField({ target, observation, value: 'after' }));
  assert.equal(await page.locator('#email').inputValue(), 'before');
  await page.close();
});

it('reports an upload uncommitted when native file constraints change during the action', async () => {
  const page = await fixture('<input id="resume" type="file" accept="application/pdf"><script>document.querySelector("#resume").addEventListener("input", event => { event.currentTarget.accept = "image/*"; });</script>');
  const adapter = createGreenhousePageAdapter(page);
  const target = await adapter.bindControl({ referenceId: 'frame-main:upload-changing-constraints', locator: page.locator('#resume') });
  const observation = await adapter.observe(target);

  const result = await adapter.commitField({ target, observation, value: { kind: 'upload', name: 'resume.pdf', mimeType: 'application/pdf', bytes: new Uint8Array([1, 2]) } });

  assert.equal(result.committed, false);
  assert.equal(result.observation.control.kind, 'file');
  if (result.observation.control.kind !== 'file') assert.fail('file input expected');
  assert.equal(result.observation.control.accept, 'image/*');
  await page.close();
});

it('rejects unsupported password controls without exposing their value', async () => {
  const page = await fixture('<input id="password" type="password" value="secret-value">');
  const adapter = createGreenhousePageAdapter(page);
  const target = await adapter.bindControl({ referenceId: 'frame-main:field-7', locator: page.locator('#password') });

  await assert.rejects(adapter.observe(target), UnsupportedControlError);
  await page.close();
});

it('reports failed readback when page logic reverts the input value', async () => {
  const page = await fixture('<input id="email" value="before"><script>document.querySelector("#email").addEventListener("input", event => { event.currentTarget.value = "before"; });</script>');
  const adapter = createGreenhousePageAdapter(page);
  const target = await adapter.bindControl({ referenceId: 'frame-main:field-8', locator: page.locator('#email') });
  const observation = await adapter.observe(target);

  const result = await adapter.commitField({ target, observation, value: 'after' });

  assert.equal(result.committed, false);
  assert.equal(result.observation.control.kind, 'text');
  if (result.observation.control.kind !== 'text') assert.fail('text input expected');
  assert.equal(result.observation.control.value, 'before');
  await page.close();
});

it('commits only the caller-bound radio option in its native group', async () => {
  const page = await fixture('<fieldset><label><input type="radio" name="work" value="remote">Remote</label><label><input id="hybrid" type="radio" name="work" value="hybrid">Hybrid</label></fieldset>');
  const adapter = createGreenhousePageAdapter(page);
  const target = await adapter.bindControl({ referenceId: 'frame-main:field-9', locator: page.locator('#hybrid') });
  const observation = await adapter.observe(target);

  const result = await adapter.commitField({ target, observation, value: 'Hybrid' });

  assert.equal(result.committed, true);
  assert.equal(await page.locator('#hybrid').isChecked(), true);
  assert.equal(await page.locator('input[value="remote"]').isChecked(), false);
  await page.close();
});

it('rejects ambiguous select labels without changing the selected option', async () => {
  const page = await fixture('<select id="role"><option value="one">Other</option><option value="two">Other</option></select>');
  const adapter = createGreenhousePageAdapter(page);
  const target = await adapter.bindControl({ referenceId: 'frame-main:field-10', locator: page.locator('#role') });
  const observation = await adapter.observe(target);

  await assert.rejects(adapter.commitField({ target, observation, value: 'Other' }), InvalidCommitValueError);
  assert.equal(await page.locator('#role').inputValue(), 'one');
  await page.close();
});

it('rejects disabled controls before changing them', async () => {
  const page = await fixture('<input id="email" value="before" disabled>');
  const adapter = createGreenhousePageAdapter(page);
  const target = await adapter.bindControl({ referenceId: 'frame-main:field-11', locator: page.locator('#email') });
  const observation = await adapter.observe(target);

  await assert.rejects(adapter.commitField({ target, observation, value: 'after' }), UnsupportedControlError);
  assert.equal(await page.locator('#email').inputValue(), 'before');
  await page.close();
});
