import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { ScannedJobTemplate } from '../src/types/index.js';
import { readAndDeduplicateUrls } from '../src/scanner/csvDeduplicator.js';
import { groupScanUrlsByAts, scanUrlsByAts } from '../src/scanner/atsScanRouting.js';

const jobUrls = {
  greenhouse: 'https://boards.greenhouse.io/acme/jobs/123',
  ashby: 'https://jobs.ashbyhq.com/acme/123e4567-e89b-12d3-a456-426614174000',
  lever: 'https://jobs.lever.co/acme/123e4567-e89b-12d3-a456-426614174000',
  unsupportedLever: 'https://api.lever.co/v0/postings/acme/123e4567-e89b-12d3-a456-426614174000',
};

function template(jobUrl: string, ats: ScannedJobTemplate['ats']): ScannedJobTemplate {
  return {
    jobUrl,
    companyName: 'Acme',
    jobTitle: 'Engineer',
    fields: [],
    scannedAt: new Date(0).toISOString(),
    isExpired: false,
    ats,
  };
}

describe('ATS scan routing', () => {
  it('deduplicates CSV URLs, sends each standard ATS to its scanner, and excludes unsupported Lever routes', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'ats-scan-routing-'));
    const csvPath = path.join(directory, 'jobs.csv');
    try {
      await writeFile(csvPath, `url\n${jobUrls.greenhouse}\n${jobUrls.ashby}\n${jobUrls.lever}?lever-source=linkedin\n${jobUrls.unsupportedLever}\n`);
      const urls = await readAndDeduplicateUrls(csvPath, {
        resolveShortlinks: false,
        onFatal: (message): never => { throw new Error(message); },
      });

      const calls: Record<string, string[][]> = { greenhouse: [], ashby: [], lever: [] };
      const scanners = Object.fromEntries(Object.entries(calls).map(([ats, atsCalls]) => [ats, {
        async scanUniqueUrls(scannedUrls: string[]) {
          atsCalls.push(scannedUrls);
          return scannedUrls.map((jobUrl) => template(jobUrl, ats as ScannedJobTemplate['ats']));
        },
      }])) as Parameters<typeof scanUrlsByAts>[1];

      const grouped = groupScanUrlsByAts(urls);
      assert.deepEqual(grouped, {
        greenhouse: [jobUrls.greenhouse],
        ashby: [jobUrls.ashby],
        lever: [jobUrls.lever],
        unsupportedLever: [jobUrls.unsupportedLever],
      });

      const { templates, groups } = await scanUrlsByAts(urls, scanners);
      assert.deepEqual(calls.greenhouse, [[jobUrls.greenhouse]]);
      assert.deepEqual(calls.ashby, [[jobUrls.ashby]]);
      assert.deepEqual(calls.lever, [[jobUrls.lever]]);
      assert.deepEqual(groups.unsupportedLever, [jobUrls.unsupportedLever]);
      assert.deepEqual(templates.map(({ jobUrl, ats }) => [jobUrl, ats]), [
        [jobUrls.greenhouse, 'greenhouse'],
        [jobUrls.ashby, 'ashby'],
        [jobUrls.lever, 'lever'],
      ]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
