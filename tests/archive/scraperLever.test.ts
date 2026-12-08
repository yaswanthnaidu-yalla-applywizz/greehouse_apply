import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { matchesFilter, normalizeJobToCsvRow, getCsvHeaders } from '../scraper/shared/filterEngine.js';
import type { ScrapedJob } from '../scraper/shared/types.js';

describe('Lever Scraper & Normalization', () => {
  it('formats Lever scraped job into valid CSV row', () => {
    const job: ScrapedJob = {
      id: 'lever-6ed76ce8-4156-4b60-b120-403538bd66cd',
      ats: 'lever',
      companyName: 'Palantir',
      companyToken: 'palantir',
      title: 'Senior Software Engineer',
      location: 'New York, NY',
      isRemote: false,
      country: 'United States',
      department: 'Engineering',
      employmentType: 'Full-Time',
      seniority: 'Senior',
      compensation: '$170k - $220k',
      jobUrl: 'https://jobs.lever.co/palantir/6ed76ce8-4156-4b60-b120-403538bd66cd',
      applyUrl: 'https://jobs.lever.co/palantir/6ed76ce8-4156-4b60-b120-403538bd66cd/apply',
      updatedAt: new Date().toISOString(),
      description: 'Building distributed infrastructure with Palantir'
    };

    const csvRow = normalizeJobToCsvRow(job);
    const headers = getCsvHeaders();

    assert.ok(csvRow.includes('"lever"'), 'CSV row must contain lever ATS');
    assert.ok(csvRow.includes('"Palantir"'), 'CSV row must contain company name');
    assert.ok(csvRow.includes('"Senior Software Engineer"'), 'CSV row must contain title');
    assert.equal(headers.split(',').length, csvRow.split('","').length);
  });

  it('matches Lever tech job with filter engine options', () => {
    const job: ScrapedJob = {
      id: 'lever-test-1',
      ats: 'lever',
      companyName: 'Scale AI',
      companyToken: 'scaleai',
      title: 'Full Stack Engineer - Generative AI',
      location: 'San Francisco, CA',
      isRemote: true,
      country: 'United States',
      department: 'Engineering',
      employmentType: 'Full-Time',
      seniority: 'Mid-Level',
      jobUrl: 'https://jobs.lever.co/scaleai/test-1',
      applyUrl: 'https://jobs.lever.co/scaleai/test-1/apply',
      updatedAt: new Date().toISOString(),
      description: 'Python, TypeScript, React and Large Language Models'
    };

    const matches = matchesFilter(job, {
      keywords: ['full stack', 'software engineer'],
      country: ['United States'],
      hours: 24
    });

    assert.equal(matches, true, 'Filter engine must match Lever tech job');
  });

  it('filters out non-matching Lever job', () => {
    const job: ScrapedJob = {
      id: 'lever-test-2',
      ats: 'lever',
      companyName: 'Figma',
      companyToken: 'figma',
      title: 'Account Executive, Enterprise Sales',
      location: 'London, UK',
      isRemote: false,
      department: 'Sales',
      employmentType: 'Full-Time',
      jobUrl: 'https://jobs.lever.co/figma/test-2',
      applyUrl: 'https://jobs.lever.co/figma/test-2/apply',
      updatedAt: new Date().toISOString()
    };

    const matches = matchesFilter(job, {
      keywords: ['software engineer', 'backend'],
      country: ['United States'],
      hours: 24
    });

    assert.equal(matches, false, 'Filter engine must reject non-tech / non-US job');
  });
});
