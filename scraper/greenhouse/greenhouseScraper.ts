import fs from 'node:fs';
import path from 'node:path';
import pLimit from 'p-limit';
import type { ScrapedJob, ScrapeFilterOptions } from '../shared/types.js';
import { matchesFilter, getCsvHeaders, normalizeJobToCsvRow, deriveSeniority } from '../shared/filterEngine.js';

interface GreenhouseCompany {
  token: string;
  name?: string;
  url?: string;
}

interface GreenhouseApiJob {
  id: number | string;
  title: string;
  updated_at: string;
  first_published?: string;
  absolute_url: string;
  location?: { name?: string };
  departments?: Array<{ id: number; name: string }>;
  offices?: Array<{ id: number; name: string; location?: string }>;
  content?: string;
}

export async function scrapeGreenhouse(
  options: ScrapeFilterOptions,
  onProgress?: (scanned: number, total: number, matched: number, current?: string) => void,
  abortSignal?: AbortSignal
): Promise<ScrapedJob[]> {
  const seedsPath = path.resolve('scraper/greenhouse/greenhouse_companies.json');
  if (!fs.existsSync(seedsPath)) {
    throw new Error(`Greenhouse companies file not found at ${seedsPath}`);
  }

  let companies: GreenhouseCompany[] = JSON.parse(fs.readFileSync(seedsPath, 'utf8'));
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

      const token = comp.token;
      const url = `https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(token)}/jobs?content=true`;

      try {
        const reqSignal = abortSignal
          ? AbortSignal.any([abortSignal, AbortSignal.timeout(6000)])
          : AbortSignal.timeout(6000);
        const res = await fetch(url, {
          signal: reqSignal,
          headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' }
        });

        if (res.ok) {
          const data = (await res.json()) as { jobs?: GreenhouseApiJob[] };
          if (Array.isArray(data?.jobs)) {
            for (const j of data.jobs) {
              const officeLocs = j.offices?.map(o => o.location || o.name).filter(Boolean) || [];
              const allLocParts = [j.location?.name, ...officeLocs].filter(Boolean);
              const loc = Array.from(new Set(allLocParts)).join(' / ') || j.location?.name || '';
              const isRemote = /remote|work from home|anywhere/i.test(loc);
              const dept = j.departments?.map(d => d.name).join(', ') || '';
              const isUS = /(usa|united states)/i.test(loc);

              const canonicalKey = `${token}::${j.id}`;
              if (seenCanonicalKeys.has(canonicalKey)) continue;
              seenCanonicalKeys.add(canonicalKey);

              const job: ScrapedJob = {
                id: `gh-${j.id}`,
                ats: 'greenhouse',
                companyName: comp.name || token,
                companyToken: token,
                title: j.title || 'Untitled',
                location: loc,
                isRemote,
                country: isUS ? 'United States' : undefined,
                department: dept,
                employmentType: 'Full-Time',
                seniority: deriveSeniority(j.title || ''),
                jobUrl: j.absolute_url,
                applyUrl: `${j.absolute_url}#app`,
                updatedAt: j.first_published || j.updated_at,
                description: j.content || ''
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
        onProgress?.(scanned, total, matchedJobs.length, comp.name || token);
      }
    })
  );

  await Promise.all(tasks);

  // Write outputs
  const outputDir = path.resolve('scraper/output');
  fs.mkdirSync(outputDir, { recursive: true });
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const jsonPath = path.join(outputDir, `jobs_greenhouse_${timestamp}.json`);
  const csvPath = path.join(outputDir, `jobs_greenhouse_${timestamp}.csv`);

  fs.writeFileSync(jsonPath, JSON.stringify(matchedJobs, null, 2));
  const csvContent = [getCsvHeaders(), ...matchedJobs.map(normalizeJobToCsvRow)].join('\n');
  fs.writeFileSync(csvPath, csvContent);

  return matchedJobs;
}

if (process.argv[1]?.includes('greenhouseScraper')) {
  const args = process.argv.slice(2);
  const kwArg = args.find(a => a.startsWith('--keywords='))?.split('=')[1] || 'software engineer';
  const hoursArg = parseInt(args.find(a => a.startsWith('--hours='))?.split('=')[1] || '24', 10);
  const maxArg = parseInt(args.find(a => a.startsWith('--max='))?.split('=')[1] || '50', 10);

  console.log(`Starting Greenhouse Scraper CLI [keywords=${kwArg}, hours=${hoursArg}, max=${maxArg}]...`);
  scrapeGreenhouse(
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
