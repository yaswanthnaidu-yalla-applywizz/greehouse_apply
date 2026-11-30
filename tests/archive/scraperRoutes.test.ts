import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { scraperRunner } from '../src/server/routes/scraper.js';

describe('Scraper Server Runner & Validation', () => {
  it('initializes in idle state', () => {
    const status = scraperRunner.getStatus();
    assert.ok(status.status === 'idle' || status.status === 'completed');
    assert.equal(typeof status.companiesScanned, 'number');
  });

  it('rejects start requests without mandatory keywords', () => {
    const res = scraperRunner.validateOptions({ keywords: [] });
    assert.equal(res.valid, false);
    assert.ok(res.error?.includes('At least one job title keyword'));
  });

  it('accepts valid options with keywords', () => {
    const res = scraperRunner.validateOptions({ keywords: ['Software Engineer', 'Full Stack'] });
    assert.equal(res.valid, true);
  });
});
