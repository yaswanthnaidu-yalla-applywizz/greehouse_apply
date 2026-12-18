import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { chromium, type Browser, type Page } from 'playwright';
import { remediateUncommittedFields } from '../src/submitter/realtimeRemediator.js';
import type { ApplicationRow } from '../src/db/applications.js';
import type { ProfileRow } from '../src/db/profiles.js';

describe('same-page multi-step remediation', () => {
  let browser: Browser;
  let page: Page;

  before(async () => {
    browser = await chromium.launch({ headless: true });
    page = await browser.newPage();
  });

  after(async () => {
    await page?.close().catch(() => {});
    await browser?.close().catch(() => {});
  });

  it('retries fields exposed by successive conditional commitments without changing pages', async () => {
    await page.goto('about:blank');
    await page.setContent(`
      <form>
        <div class="field">
          <label for="work_mode">Preferred work mode</label>
          <select id="work_mode">
            <option value="">Choose</option>
            <option value="hybrid">Hybrid</option>
          </select>
        </div>
      </form>
      <script>
        document.querySelector('#work_mode').addEventListener('change', () => {
          const field = document.createElement('div');
          field.className = 'field';
          field.innerHTML = '<label for="office_days">Office days per week</label><select id="office_days"><option value="">Choose</option><option value="2">2</option></select>';
          document.querySelector('form').append(field);
          field.querySelector('select').addEventListener('change', () => {
            const next = document.createElement('div');
            next.className = 'field';
            next.innerHTML = '<label for="office_city">Office location</label><input id="office_city">';
            document.querySelector('form').append(next);
          }, { once: true });
        }, { once: true });
      </script>
    `);
    const pageUrl = page.url();
    const profile = {
      applywizz_id: 'AWL-SYNTHETIC-MULTISTEP',
      client_name: 'Alex Rivera',
      first_name: 'Alex',
      last_name: 'Rivera',
      location: 'Denver, CO',
      raw_api_payload: { additional_information: { onsite_willingness: 'Yes' } },
    } as Partial<ProfileRow>;
    const application = {
      id: 'synthetic-multistep-app',
      applywizz_id: profile.applywizz_id,
      job_url: 'https://synthetic.example/apply',
      status: 'APPLYING',
      resolved_fields: [],
    } as unknown as ApplicationRow;

    const result = await remediateUncommittedFields(
      page,
      ['Preferred work mode', 'Office days per week', 'Office location'],
      application,
      {
        persistToDb: false,
        getProfileFn: async () => profile as ProfileRow,
        getResumeFn: async () => null,
        llmCallFn: async (prompt) => {
          if (prompt.includes('- Label: "Preferred work mode"')) return { answer: 'Hybrid', confidence: 0.95, reasoning: 'Synthetic choice' };
          if (prompt.includes('- Label: "Office days per week"')) return { answer: '2', confidence: 0.95, reasoning: 'Synthetic choice' };
          return { answer: 'Denver, CO', confidence: 0.95, reasoning: 'Candidate profile location' };
        },
      },
    );

    assert.equal(result.allResolved, true);
    assert.equal(result.attemptedCount, 3);
    assert.equal(result.remediatedCount, 3);
    assert.equal(page.url(), pageUrl);
    assert.equal(await page.locator('#work_mode').inputValue(), 'hybrid');
    assert.equal(await page.locator('#office_days').inputValue(), '2');
    assert.equal(await page.locator('#office_city').inputValue(), 'Denver, CO');
  });
});
