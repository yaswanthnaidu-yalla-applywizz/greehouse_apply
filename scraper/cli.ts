import { scrapeGreenhouse } from './greenhouse/greenhouseScraper.js';
import { scrapeAshby } from './ashby/ashbyScraper.js';
import type { AtsType } from './shared/types.js';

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
  const atsArg = (getArg(args, 'ats') || 'both') as AtsType;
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

  let totalMatched = 0;

  if (atsArg === 'greenhouse' || atsArg === 'both') {
    console.log('\n--- Scraping Greenhouse ---');
    const ghJobs = await scrapeGreenhouse(
      { keywords, hours: hoursArg, maxCompanies: maxArg, country },
      (scanned, total, matched, comp) => {
        process.stdout.write(`\r[Greenhouse] Scanned: ${scanned}/${total} | Matched: ${matched} | Current: ${comp || ''}`);
      }
    );
    console.log(`\nGreenhouse finished: ${ghJobs.length} matched jobs.`);
    totalMatched += ghJobs.length;
  }

  if (atsArg === 'ashby' || atsArg === 'both') {
    console.log('\n--- Scraping Ashby ---');
    const ashbyJobs = await scrapeAshby(
      { keywords, hours: hoursArg, maxCompanies: maxArg, country },
      (scanned, total, matched, comp) => {
        process.stdout.write(`\r[Ashby] Scanned: ${scanned}/${total} | Matched: ${matched} | Current: ${comp || ''}`);
      }
    );
    console.log(`\nAshby finished: ${ashbyJobs.length} matched jobs.`);
    totalMatched += ashbyJobs.length;
  }

  console.log(`\n🎉 All done! Total jobs collected: ${totalMatched}`);
  console.log(`Check local outputs in scraper/output/\n`);
}

runCli();
