import { scrapeGreenhouse } from './greenhouse/greenhouseScraper.js';
import { scrapeAshby } from './ashby/ashbyScraper.js';
import type { AtsType } from './shared/types.js';

async function runCli() {
  const args = process.argv.slice(2);
  const atsArg = (args.find(a => a.startsWith('--ats='))?.split('=')[1] || 'both') as AtsType;
  const kwArg = args.find(a => a.startsWith('--keywords='))?.split('=')[1] || 'software engineer, backend, full stack';
  const hoursArg = parseInt(args.find(a => a.startsWith('--hours='))?.split('=')[1] || '24', 10);
  const maxArg = parseInt(args.find(a => a.startsWith('--max='))?.split('=')[1] || '100', 10);
  const countryArg = args.find(a => a.startsWith('--country='))?.split('=')[1];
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
