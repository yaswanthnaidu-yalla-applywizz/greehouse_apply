import { Router, Request, Response } from 'express';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { ScrapedJob, ScrapeFilterOptions, ScraperProgress } from '../../types/scraper.js';

function escapeCsv(val?: string | number | boolean | null): string {
  if (val === null || val === undefined) return '""';
  return `"${String(val).replace(/"/g, '""')}"`;
}

function jobToCsv(job: ScrapedJob): string {
  return [
    escapeCsv(job.id),
    escapeCsv(job.ats),
    escapeCsv(job.companyName),
    escapeCsv(job.companyToken),
    escapeCsv(job.title),
    escapeCsv(job.location),
    escapeCsv(job.isRemote ?? false),
    escapeCsv(job.department),
    escapeCsv(job.employmentType),
    escapeCsv(job.seniority),
    escapeCsv(job.compensation),
    escapeCsv(job.jobUrl),
    escapeCsv(job.applyUrl),
    escapeCsv(job.updatedAt)
  ].join(',');
}

class ScraperRunner {
  private progress: ScraperProgress = {
    status: 'idle',
    ats: 'both',
    companiesScanned: 0,
    totalCompanies: 0,
    matchedJobsCount: 0
  };
  private abortController: AbortController | null = null;
  private results: ScrapedJob[] = [];

  getStatus(): ScraperProgress {
    return { ...this.progress };
  }

  getResults(): ScrapedJob[] {
    return this.results;
  }

  validateOptions(opts: Partial<ScrapeFilterOptions>): { valid: boolean; error?: string } {
    if (!opts.keywords || !Array.isArray(opts.keywords) || opts.keywords.length === 0) {
      return { valid: false, error: 'At least one job title keyword is required.' };
    }
    const cleanKws = opts.keywords.map(k => k.trim()).filter(Boolean);
    if (cleanKws.length === 0) {
      return { valid: false, error: 'At least one valid non-empty keyword is required.' };
    }
    return { valid: true };
  }

  stopScan(): boolean {
    if (this.abortController && this.progress.status === 'running') {
      this.abortController.abort();
      this.progress.status = 'stopped';
      this.progress.finishedAt = new Date().toISOString();
      return true;
    }
    return false;
  }

  async startScan(options: ScrapeFilterOptions): Promise<void> {
    if (this.progress.status === 'running') {
      throw new Error('A scraping scan is already in progress.');
    }

    const val = this.validateOptions(options);
    if (!val.valid) {
      throw new Error(val.error);
    }

    this.abortController = new AbortController();
    this.results = [];
    const ats = options.ats || 'both';

    this.progress = {
      status: 'running',
      ats,
      companiesScanned: 0,
      totalCompanies: 0,
      matchedJobsCount: 0,
      startedAt: new Date().toISOString()
    };

    (async () => {
      try {
        const jobs: ScrapedJob[] = [];

        if ((ats === 'greenhouse' || ats === 'both' || ats === 'all') && !this.abortController?.signal.aborted) {
          const ghModulePath = pathToFileURL(path.resolve('scraper/greenhouse/greenhouseScraper.ts')).href;
          const { scrapeGreenhouse } = (await import(ghModulePath)) as {
            scrapeGreenhouse: (
              opts: ScrapeFilterOptions,
              onProgress: (scanned: number, total: number, matched: number, comp?: string) => void,
              signal?: AbortSignal
            ) => Promise<ScrapedJob[]>;
          };

          const ghJobs = await scrapeGreenhouse(
            options,
            (scanned, total, matched, comp) => {
              this.progress.companiesScanned = scanned;
              this.progress.totalCompanies = total;
              this.progress.matchedJobsCount = jobs.length + matched;
              this.progress.currentCompany = comp;
            },
            this.abortController?.signal
          );
          jobs.push(...ghJobs);
        }

        if ((ats === 'ashby' || ats === 'both' || ats === 'all') && !this.abortController?.signal.aborted) {
          const prevScanned = this.progress.companiesScanned;
          const prevTotal = this.progress.totalCompanies;
          const ashbyModulePath = pathToFileURL(path.resolve('scraper/ashby/ashbyScraper.ts')).href;
          const { scrapeAshby } = (await import(ashbyModulePath)) as {
            scrapeAshby: (
              opts: ScrapeFilterOptions,
              onProgress: (scanned: number, total: number, matched: number, comp?: string) => void,
              signal?: AbortSignal
            ) => Promise<ScrapedJob[]>;
          };

          const ashbyJobs = await scrapeAshby(
            options,
            (scanned, total, matched, comp) => {
              this.progress.companiesScanned = prevScanned + scanned;
              this.progress.totalCompanies = prevTotal + total;
              this.progress.matchedJobsCount = jobs.length + matched;
              this.progress.currentCompany = comp;
            },
            this.abortController?.signal
          );
          jobs.push(...ashbyJobs);
        }

        if ((ats === 'lever' || ats === 'all') && !this.abortController?.signal.aborted) {
          const prevScanned = this.progress.companiesScanned;
          const prevTotal = this.progress.totalCompanies;
          const leverModulePath = pathToFileURL(path.resolve('scraper/lever/leverScraper.ts')).href;
          const { scrapeLever } = (await import(leverModulePath)) as {
            scrapeLever: (
              opts: ScrapeFilterOptions,
              onProgress: (scanned: number, total: number, matched: number, comp?: string) => void,
              signal?: AbortSignal
            ) => Promise<ScrapedJob[]>;
          };

          const leverJobs = await scrapeLever(
            options,
            (scanned, total, matched, comp) => {
              this.progress.companiesScanned = prevScanned + scanned;
              this.progress.totalCompanies = prevTotal + total;
              this.progress.matchedJobsCount = jobs.length + matched;
              this.progress.currentCompany = comp;
            },
            this.abortController?.signal
          );
          jobs.push(...leverJobs);
        }

        this.results = jobs;
        if (!this.abortController?.signal.aborted) {
          this.progress.status = 'completed';
        }
      } catch (err: any) {
        this.progress.status = 'failed';
        this.progress.error = err?.message || String(err);
      } finally {
        this.progress.finishedAt = new Date().toISOString();
      }
    })();
  }
}

export const scraperRunner = new ScraperRunner();
export const scraperRouter = Router();

scraperRouter.post('/start', async (req: Request, res: Response) => {
  try {
    const opts = req.body as ScrapeFilterOptions;
    await scraperRunner.startScan(opts);
    res.json({ success: true, message: 'Scraping started' });
  } catch (err: any) {
    res.status(400).json({ success: false, error: err?.message || 'Failed to start scraper' });
  }
});

scraperRouter.get('/status', (_req: Request, res: Response) => {
  res.json({ success: true, progress: scraperRunner.getStatus() });
});

scraperRouter.post('/stop', (_req: Request, res: Response) => {
  const stopped = scraperRunner.stopScan();
  res.json({ success: true, stopped });
});

scraperRouter.get('/results', (_req: Request, res: Response) => {
  const jobs = scraperRunner.getResults();
  res.json({ success: true, total: jobs.length, jobs });
});

scraperRouter.get('/download', (req: Request, res: Response) => {
  const format = req.query.format === 'json' ? 'json' : 'csv';
  const jobs = scraperRunner.getResults();
  const filename = `scraped_jobs_${new Date().toISOString().slice(0, 10)}.${format}`;

  if (format === 'json') {
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    return res.send(JSON.stringify(jobs, null, 2));
  } else {
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    const headers = 'id,ats,company_name,company_token,title,location,is_remote,department,employment_type,seniority,compensation,job_url,apply_url,updated_at';
    const csvContent = [headers, ...jobs.map(jobToCsv)].join('\n');
    return res.send(csvContent);
  }
});
