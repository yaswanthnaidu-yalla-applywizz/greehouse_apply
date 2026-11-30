import fs from 'node:fs';
import path from 'node:path';
import pLimit from 'p-limit';
import type { ScrapedJob, ScrapeFilterOptions } from '../shared/types.js';
import { matchesFilter, getCsvHeaders, normalizeJobToCsvRow, deriveSeniority } from '../shared/filterEngine.js';

interface AshbyCompany {
  token: string;
  name?: string;
}

interface AshbyApiJob {
  id: string;
  title: string;
  publishedAt: string;
  location?: string;
  secondaryLocations?: Array<{ location?: string }>;
  department?: string;
  team?: string;
  isRemote?: boolean;
  employmentType?: string;
  jobUrl?: string;
  applyUrl?: string;
  descriptionPlain?: string;
  descriptionHtml?: string;
  compensation?: {
    compensationTierSummary?: string;
  };
}

export async function scrapeAshby(
  options: ScrapeFilterOptions,
  onProgress?: (scanned: number, total: number, matched: number, current?: string) => void,
  abortSignal?: AbortSignal
): Promise<ScrapedJob[]> {
  const seedsPath = path.resolve('scraper/ashby/ashby_companies.json');
  if (!fs.existsSync(seedsPath)) {
    throw new Error(`Ashby companies file not found at ${seedsPath}`);
  }

  let companies: AshbyCompany[] = JSON.parse(fs.readFileSync(seedsPath, 'utf8'));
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
      const url = `https://api.ashbyhq.com/posting-api/job-board/${encodeURIComponent(slug)}?includeCompensation=true`;

      try {
        const reqSignal = abortSignal
          ? AbortSignal.any([abortSignal, AbortSignal.timeout(6000)])
          : AbortSignal.timeout(6000);
        const res = await fetch(url, {
          signal: reqSignal,
          headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' }
        });

        if (res.ok) {
          const data = (await res.json()) as { jobs?: AshbyApiJob[] };
          if (Array.isArray(data?.jobs)) {
            for (const j of data.jobs) {
              const allLocs = [
                j.location,
                ...(j.secondaryLocations?.map(s => s.location) || []),
                (j as any).address?.postalAddress?.addressLocality,
                (j as any).address?.postalAddress?.addressRegion,
                (j as any).address?.postalAddress?.addressCountry
              ].filter(Boolean).join(', ');

              const loc = allLocs || j.location || '';
              const isRemote = j.isRemote ?? /remote|anywhere/i.test(loc);
              const dept = [j.department, j.team].filter(Boolean).join(' - ');
              const isUS = /(usa|united states)/i.test(allLocs) || (j as any).address?.postalAddress?.addressCountry === 'USA';

              const canonicalKey = `${slug}::${j.id}`;
              if (seenCanonicalKeys.has(canonicalKey)) continue;
              seenCanonicalKeys.add(canonicalKey);

              const job: ScrapedJob = {
                id: `ashby-${j.id}`,
                ats: 'ashby',
                companyName: comp.name || slug,
                companyToken: slug,
                title: j.title || 'Untitled',
                location: loc,
                isRemote,
                country: isUS ? 'United States' : undefined,
                department: dept,
                employmentType: j.employmentType || 'FullTime',
                seniority: deriveSeniority(j.title || ''),
                compensation: j.compensation?.compensationTierSummary || '',
                jobUrl: j.jobUrl || `https://jobs.ashbyhq.com/${slug}/${j.id}`,
                applyUrl: j.applyUrl || j.jobUrl || `https://jobs.ashbyhq.com/${slug}/${j.id}/application`,
                updatedAt: j.publishedAt,
                description: j.descriptionPlain || j.descriptionHtml || ''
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
  const jsonPath = path.join(outputDir, `jobs_ashby_${timestamp}.json`);
  const csvPath = path.join(outputDir, `jobs_ashby_${timestamp}.csv`);

  fs.writeFileSync(jsonPath, JSON.stringify(matchedJobs, null, 2));
  const csvContent = [getCsvHeaders(), ...matchedJobs.map(normalizeJobToCsvRow)].join('\n');
  fs.writeFileSync(csvPath, csvContent);

  return matchedJobs;
}

if (process.argv[1]?.includes('ashbyScraper')) {
  const args = process.argv.slice(2);
  const kwArg = args.find(a => a.startsWith('--keywords='))?.split('=')[1] || 'software engineer';
  const hoursArg = parseInt(args.find(a => a.startsWith('--hours='))?.split('=')[1] || '24', 10);
  const maxArg = parseInt(args.find(a => a.startsWith('--max='))?.split('=')[1] || '50', 10);

  console.log(`Starting Ashby Scraper CLI [keywords=${kwArg}, hours=${hoursArg}, max=${maxArg}]...`);
  scrapeAshby(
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
