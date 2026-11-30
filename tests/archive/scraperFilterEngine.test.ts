import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { matchesFilter, normalizeJobToCsvRow } from '../scraper/shared/filterEngine.js';
import type { ScrapedJob } from '../scraper/shared/types.js';

describe('Scraper Filter Engine', () => {
  const sampleJob: ScrapedJob = {
    id: 'gh-123',
    ats: 'greenhouse',
    companyName: 'Acme Corp',
    companyToken: 'acme',
    title: 'Senior Full Stack Engineer',
    location: 'San Francisco, CA, United States',
    isRemote: true,
    department: 'Engineering',
    employmentType: 'Full-Time',
    seniority: 'Senior',
    jobUrl: 'https://boards.greenhouse.io/acme/jobs/123',
    applyUrl: 'https://boards.greenhouse.io/acme/jobs/123#app',
    updatedAt: new Date(Date.now() - 3600 * 1000).toISOString(),
    description: 'We build web apps using React, TypeScript, and Python. We sponsor H1B visas.'
  };

  it('matches title keywords using OR logic (case-insensitive)', () => {
    assert.equal(matchesFilter(sampleJob, { keywords: ['frontend', 'full stack'] }), true);
    assert.equal(matchesFilter(sampleJob, { keywords: ['data scientist', 'devops'] }), false);
  });

  it('excludes negative keywords', () => {
    assert.equal(matchesFilter(sampleJob, { keywords: ['Full Stack'], excludeKeywords: ['Senior'] }), false);
    assert.equal(matchesFilter(sampleJob, { keywords: ['Full Stack'], excludeKeywords: ['Intern', 'Lead'] }), true);
  });

  it('evaluates time window correctly', () => {
    assert.equal(matchesFilter(sampleJob, { keywords: ['Full Stack'], hours: 2 }), true);
    assert.equal(matchesFilter(sampleJob, { keywords: ['Full Stack'], hours: 0.5 }), false);
  });

  it('matches tech stack keywords in description', () => {
    assert.equal(matchesFilter(sampleJob, { keywords: ['Full Stack'], techStack: ['React', 'Go'] }), true);
    assert.equal(matchesFilter(sampleJob, { keywords: ['Full Stack'], techStack: ['Java', 'C++'] }), false);
  });

  it('matches country filter correctly', () => {
    assert.equal(matchesFilter(sampleJob, { keywords: ['Full Stack'], country: ['United States'] }), true);
    assert.equal(matchesFilter(sampleJob, { keywords: ['Full Stack'], country: ['India', 'Canada'] }), false);
  });

  it('matches department filter correctly', () => {
    assert.equal(matchesFilter(sampleJob, { keywords: ['Full Stack'], department: ['Engineering'] }), true);
    assert.equal(matchesFilter(sampleJob, { keywords: ['Full Stack'], department: ['Sales'] }), false);
  });

  it('evaluates visa sponsorship filter', () => {
    assert.equal(matchesFilter(sampleJob, { keywords: ['Full Stack'], visaStatus: 'sponsorship_friendly' }), true);
    
    const clearanceJob: ScrapedJob = {
      ...sampleJob,
      description: 'Must have active Top Secret security clearance. US Citizen required.'
    };
    assert.equal(matchesFilter(clearanceJob, { keywords: ['Full Stack'], visaStatus: 'no_clearance_required' }), false);
  });

  it('formats job as valid CSV row', () => {
    const csvRow = normalizeJobToCsvRow(sampleJob);
    assert.ok(csvRow.includes('Senior Full Stack Engineer'));
    assert.ok(csvRow.includes('Acme Corp'));
    assert.ok(csvRow.includes('https://boards.greenhouse.io/acme/jobs/123'));
  });
});
