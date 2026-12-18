import fs from 'node:fs';
import path from 'node:path';
import pLimit from 'p-limit';
import type { ScrapedJob, ScrapeFilterOptions } from '../shared/types.js';
import { matchesFilter, getCsvHeaders, normalizeJobToCsvRow, deriveSeniority } from '../shared/filterEngine.js';

interface LeverCompany {
  token: string;
  name?: string;
  url?: string;
}

interface LeverApiJob {
  id: string;
  text: string;
  createdAt: number | string;
  hostedUrl?: string;
  applyUrl?: string;
  categories?: {
    commitment?: string;
    location?: string;
    team?: string;
    department?: string;
    allLocations?: string[];
  };
  workplaceType?: string;
  country?: string;
  descriptionPlain?: string;
  description?: string;
}

export async function scrapeLever(
  options: ScrapeFilterOptions,
  onProgress?: (scanned: number, total: number, matched: number, current?: string) => void,
  abortSignal?: AbortSignal
): Promise<ScrapedJob[]> {
  const seedsPath = path.resolve('scraper/lever/lever_companies.json');
  if (!fs.existsSync(seedsPath)) {
    throw new Error(`Lever companies file not found at ${seedsPath}`);
  }

  let companies: LeverCompany[] = JSON.parse(fs.readFileSync(seedsPath, 'utf8'));
  if (options.maxCompanies && options.maxCompanies > 0) {
    companies = companies.slice(0, options.maxCompanies);
  }

  const total = companies.length;
  let scanned = 0;
  const matchedJobs: ScrapedJob[] = [];
  const seenCanonicalKeys = new Set<string>();
  const limit = pLimit(25);

  const tasks = companies.map(comp =>
    limit(async () => {
      if (abortSignal?.aborted) return;

      const slug = comp.token;
      const url = `https://api.lever.co/v0/postings/${encodeURIComponent(slug)}?mode=json`;

      try {
        const reqSignal = abortSignal
          ? AbortSignal.any([abortSignal, AbortSignal.timeout(6000)])
          : AbortSignal.timeout(6000);
        const res = await fetch(url, {
          signal: reqSignal,
          headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' }
        });

        if (res.ok) {
          const data = (await res.json()) as LeverApiJob[];
          if (Array.isArray(data)) {
            for (const j of data) {
              const allLocs = [
                j.categories?.location,
                ...(j.categories?.allLocations || [])
              ].filter(Boolean).join(', ');

              const loc = allLocs || j.categories?.location || '';
              const isRemote = j.workplaceType === 'remote' || /remote|anywhere/i.test(loc);
              const dept = [j.categories?.department, j.categories?.team].filter(Boolean).join(' - ');
              const isUS = /(usa|united states)/i.test(allLocs) || j.country?.toUpperCase() === 'US';

              const canonicalKey = `${slug}::${j.id}`;
              if (seenCanonicalKeys.has(canonicalKey)) continue;
              seenCanonicalKeys.add(canonicalKey);

              const dateStr = typeof j.createdAt === 'number'
                ? new Date(j.createdAt).toISOString()
                : (j.createdAt ? new Date(j.createdAt).toISOString() : new Date().toISOString());

              const job: ScrapedJob = {
                id: `lever-${j.id}`,
                ats: 'lever',
                companyName: comp.name || slug,
                companyToken: slug,
                title: j.text || 'Untitled',
                location: loc,
                isRemote,
                country: isUS ? 'United States' : (j.country || undefined),
                department: dept,
                employmentType: j.categories?.commitment || 'Full-Time',
                seniority: deriveSeniority(j.text || ''),
                compensation: '',
                jobUrl: j.hostedUrl || `https://jobs.lever.co/${slug}/${j.id}`,
                applyUrl: j.applyUrl || (j.hostedUrl ? `${j.hostedUrl}/apply` : `https://jobs.lever.co/${slug}/${j.id}/apply`),
                updatedAt: dateStr,
                description: j.descriptionPlain || j.description || ''
              };

              if (matchesFilter(job, options)) {
                matchedJobs.push(job);
              }
            }
          }
        }
      } catch {
        // Ignore single company fetch errors (closed boards, timeouts)
      } finally {
        scanned++;
        onProgress?.(scanned, total, matchedJobs.length, comp.name || slug);
      }
    })
  );

  await Promise.all(tasks);

  // Write outputs
  const outputDir = path.resolve('scraper/output');
  fs.mkdirSync(outputDir, { recursive: true });
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const jsonPath = path.join(outputDir, `jobs_lever_${timestamp}.json`);
  const csvPath = path.join(outputDir, `jobs_lever_${timestamp}.csv`);

  fs.writeFileSync(jsonPath, JSON.stringify(matchedJobs, null, 2));
  const csvContent = [getCsvHeaders(), ...matchedJobs.map(normalizeJobToCsvRow)].join('\n');
  fs.writeFileSync(csvPath, csvContent);

  return matchedJobs;
}

if (process.argv[1]?.includes('leverScraper')) {
  const args = process.argv.slice(2);
  const kwArg = args.find(a => a.startsWith('--keywords='))?.split('=')[1] || 'software engineer';
  const hoursArg = parseInt(args.find(a => a.startsWith('--hours='))?.split('=')[1] || '24', 10);
  const maxArg = parseInt(args.find(a => a.startsWith('--max='))?.split('=')[1] || '50', 10);

  console.log(`Starting Lever Scraper CLI [keywords=${kwArg}, hours=${hoursArg}, max=${maxArg}]...`);
  scrapeLever(
    {
      keywords: kwArg.split(',').map(s => s.trim()),
      hours: hoursArg,
      maxCompanies: maxArg
    },
    (scanned, total, matched, comp) => {
      process.stdout.write(`\rScanned: ${scanned}/${total} companies | Matched jobs: ${matched} (Current: ${comp})`);
    }
  ).then(jobs => {
    console.log(`\nDone! Scraped ${jobs.length} jobs.`);
  });
}
