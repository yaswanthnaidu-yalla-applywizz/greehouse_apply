import fs from 'node:fs';
import path from 'node:path';
import { scrapeGreenhouse } from './greenhouse/greenhouseScraper.js';
import { scrapeAshby } from './ashby/ashbyScraper.js';
import { scrapeLever } from './lever/leverScraper.js';
import type { AtsType, ScrapedJob } from './shared/types.js';
import { getCsvHeaders, normalizeJobToCsvRow } from './shared/filterEngine.js';

function getArg(args: string[], name: string): string | undefined {
  const withEq = args.find(a => a.startsWith(`--${name}=`));
  if (withEq) return withEq.split('=')[1];
  const idx = args.indexOf(`--${name}`);
  if (idx !== -1 && idx + 1 < args.length && !args[idx + 1].startsWith('--')) {
    return args[idx + 1];
  }
  return undefined;
}

async function runCli() {
  const args = process.argv.slice(2);
  const rawAts = (getArg(args, 'ats') || 'all').toLowerCase();
  const atsArg = (rawAts === 'both' ? 'both' : (rawAts === 'lever' ? 'lever' : (rawAts === 'greenhouse' ? 'greenhouse' : (rawAts === 'ashby' ? 'ashby' : 'all')))) as AtsType;
  const kwArg = getArg(args, 'keywords') || 'software engineer, backend, full stack';
  const hoursArg = parseInt(getArg(args, 'hours') || '24', 10);
  const rawMax = getArg(args, 'max') || getArg(args, 'max-companies');
  const maxArg = rawMax === 'all' || rawMax === '0' || args.includes('--all') ? undefined : (rawMax ? parseInt(rawMax, 10) : undefined);
  const countryArg = getArg(args, 'country');
  const country = countryArg ? countryArg.split(',').map(s => s.trim()).filter(Boolean) : undefined;

  const keywords = kwArg.split(',').map(s => s.trim()).filter(Boolean);

  console.log(`\n========================================`);
  console.log(`🚀 Starting Multi-ATS Job Scraper`);
  console.log(`ATS: ${atsArg.toUpperCase()} | Keywords: ${keywords.join(', ')} | Country: ${country ? country.join(', ') : 'Any'} | Window: ${hoursArg}h | Max: ${maxArg}`);
  console.log(`========================================\n`);

  const allMatchedJobs: ScrapedJob[] = [];

  if (atsArg === 'greenhouse' || atsArg === 'both' || atsArg === 'all') {
    console.log('\n--- Scraping Greenhouse ---');
    const ghJobs = await scrapeGreenhouse(
      { keywords, hours: hoursArg, maxCompanies: maxArg, country },
      (scanned, total, matched, comp) => {
        process.stdout.write(`\r[Greenhouse] Scanned: ${scanned}/${total} | Matched: ${matched} | Current: ${comp || ''}`);
      }
    );
    console.log(`\nGreenhouse finished: ${ghJobs.length} matched jobs.`);
    allMatchedJobs.push(...ghJobs);
  }

  if (atsArg === 'ashby' || atsArg === 'both' || atsArg === 'all') {
    console.log('\n--- Scraping Ashby ---');
    const ashbyJobs = await scrapeAshby(
      { keywords, hours: hoursArg, maxCompanies: maxArg, country },
      (scanned, total, matched, comp) => {
        process.stdout.write(`\r[Ashby] Scanned: ${scanned}/${total} | Matched: ${matched} | Current: ${comp || ''}`);
      }
    );
    console.log(`\nAshby finished: ${ashbyJobs.length} matched jobs.`);
    allMatchedJobs.push(...ashbyJobs);
  }

  if (atsArg === 'lever' || atsArg === 'all') {
    console.log('\n--- Scraping Lever ---');
    const leverJobs = await scrapeLever(
      { keywords, hours: hoursArg, maxCompanies: maxArg, country },
      (scanned, total, matched, comp) => {
        process.stdout.write(`\r[Lever] Scanned: ${scanned}/${total} | Matched: ${matched} | Current: ${comp || ''}`);
      }
    );
    console.log(`\nLever finished: ${leverJobs.length} matched jobs.`);
    allMatchedJobs.push(...leverJobs);
  }

  if (allMatchedJobs.length > 0) {
    const outputDir = path.resolve('scraper/output');
    fs.mkdirSync(outputDir, { recursive: true });
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    const combinedJsonPath = path.join(outputDir, `jobs_combined_${timestamp}.json`);
    const combinedCsvPath = path.join(outputDir, `jobs_combined_${timestamp}.csv`);

    fs.writeFileSync(combinedJsonPath, JSON.stringify(allMatchedJobs, null, 2), 'utf-8');
    const csvContent = [getCsvHeaders(), ...allMatchedJobs.map(normalizeJobToCsvRow)].join('\n');
    fs.writeFileSync(combinedCsvPath, csvContent, 'utf-8');
    console.log(`\n📄 Combined output saved to:`);
    console.log(`  CSV:  ${combinedCsvPath}`);
    console.log(`  JSON: ${combinedJsonPath}`);
  }

  console.log(`\n🎉 All done! Total jobs collected: ${allMatchedJobs.length}`);
  console.log(`Check local outputs in scraper/output/\n`);
}

runCli();
