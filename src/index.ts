/**
 * @fileoverview Master End-to-End Orchestration Entry Point (Phase V2-6).
 *
 * Coordinates the full Greenhouse V2 Automation Pipeline:
 * 1. Pre-flight & Supabase Storage Bucket Provisioning (`ensureBucketsExist`)
 * 2. V1 -> V2 Data Migration (`migrate`)
 * 3. Branch 1: Deduplication & Playwright Form Scanning (`PlaywrightScanner`)
 * 4. Branch 2: ApplyWizz Candidate Profile Sync & Resume PDF Storage Upload (`segregateCandidatesByApplyWizzId`)
 * 5. 5-Tier Waterfall Answer Resolution (`AnswerResolver`) with Supabase Persistence
 * 6. Operator Dashboard REST API Server Launch (Port 3001)
 *
 * References:
 * - 02-trd.md
 * - 03-workflow.md
 * - V2-implementation.md (Phase V2-6)
 */

import fs from 'fs';
import path from 'path';
import os from 'os';
import { config } from './config/env.js';
import { assertSandboxTestModeConfiguration, isSandboxTestMode } from './config/sandboxTestMode.js';
import { ensureBucketsExist } from './db/storage.js';
import { assertSupabaseReady } from './db/client.js';
import { migrate } from './db/migrate.js';
import { readAndDeduplicateUrls } from './scanner/csvDeduplicator.js';
import { PlaywrightScanner } from './scanner/playwrightScanner.js';
import { AshbyScanner } from './scanner/ashbyScanner.js';
import { LeverScanner } from './scanner/leverScanner.js';
import { groupScanUrlsByAts, scanUrlsByAts } from './scanner/atsScanRouting.js';
import { exportScannedJobs } from './scanner/exportScannedJobs.js';
import { segregateCandidatesByApplyWizzId, exportCandidateSegments } from './candidate/segregator.js';
import { AnswerResolver, exportResolvedApplications, resolutionSourceKey } from './resolver/answerResolver.js';
import { startServer, loadArtifacts } from './server/index.js';
import { createLogger, haltWithDevAlert } from './utils/logger.js';

const log = createLogger('App');

export * from './config/env.js';
export * from './scanner/index.js';
export * from './candidate/index.js';
export * from './resolver/index.js';
export * from './submitter/index.js';
export * from './server/index.js';
export * from './orchestrator/index.js';
export * from './db/index.js';

export interface CliOptions {
  inputCsv: string;
  outputDir: string;
  verbose: boolean;
  port: number;
  skipMigrate: boolean;
  skipScan: boolean;
  skipSync: boolean;
  skipResolve: boolean;
  skipDashboard: boolean;
  applicationId?: string;
  candidateId?: string;
  limit?: number;
  maxJobs?: number;
}

export function parseCliArgs(args: string[]): CliOptions {
  const options: CliOptions = {
    inputCsv: config.INPUT_CSV_PATH,
    outputDir: config.OUTPUT_DIR,
    verbose: false,
    port: config.PORT,
    skipMigrate: false,
    skipScan: false,
    skipSync: false,
    skipResolve: false,
    skipDashboard: false,
  };

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg.startsWith('--input=') || arg.startsWith('-i=')) {
      options.inputCsv = arg.split('=')[1].trim();
    } else if (arg.startsWith('--output=') || arg.startsWith('-o=')) {
      options.outputDir = arg.split('=')[1].trim();
    } else if (arg.startsWith('--port=') || arg.startsWith('-p=')) {
      options.port = parseInt(arg.split('=')[1].trim(), 10) || config.PORT;
    } else if (arg.startsWith('--candidate=') || arg.startsWith('--candidateId=') || arg.startsWith('--applywizzId=') || arg.startsWith('--applywizz_id=') || arg.startsWith('-c=')) {
      options.candidateId = arg.split('=')[1].trim();
    } else if (arg === '--candidate' || arg === '--candidateId' || arg === '--applywizzId' || arg === '-c') {
      if (i + 1 < args.length) {
        options.candidateId = args[++i].trim();
      }
    } else if (arg.startsWith('--limit=') || arg.startsWith('-l=')) {
      options.limit = parseInt(arg.split('=')[1].trim(), 10);
    } else if (arg.startsWith('--maxJobs=') || arg.startsWith('--max-jobs=') || arg.startsWith('--jobs=')) {
      options.maxJobs = parseInt(arg.split('=')[1].trim(), 10);
    } else if (arg.startsWith('--applicationId=')) {
      options.applicationId = arg.split('=')[1].trim();
    } else if (arg === '--verbose' || arg === '-v') {
      options.verbose = true;
    } else if (arg === '--skip-migrate') {
      options.skipMigrate = true;
    } else if (arg === '--skip-scan') {
      options.skipScan = true;
    } else if (arg === '--skip-sync') {
      options.skipSync = true;
    } else if (arg === '--skip-resolve') {
      options.skipResolve = true;
    } else if (arg === '--skip-dashboard') {
      options.skipDashboard = true;
    }
  }

  return options;
}

/**
 * Executes the complete End-to-End Master Pipeline.
 */
export async function main(): Promise<void> {
  const options = parseCliArgs(process.argv.slice(2));
  assertSandboxTestModeConfiguration();
  if (String(process.env.SANDBOX).trim() === 'true' || String(process.env.SANDBOX).trim() === '1') {
    if (isSandboxTestMode()) {
      options.skipDashboard = true;
      options.skipMigrate = true;
      process.env.ENABLE_QUEUE_WORKER = 'false';
    } else {
      options.skipScan = true;
      options.skipResolve = true;
      options.skipSync = true;
      options.skipMigrate = true;
    }
  }
  const startTime = Date.now();

  log.info('================================================================');
  log.info('  🌟 Greenhouse Automation Platform — Master Pipeline (V2)');
  log.info('================================================================');
  log.info(`• Environment:        ${config.NODE_ENV}`);
  log.info(`• Input CSV:          ${options.inputCsv}`);
  log.info(`• Output Dir:         ${options.outputDir}`);
  log.info(`• Express Port:       ${options.port}`);
  if (options.candidateId) {
    log.info(`• Target Candidate:   ${options.candidateId}`);
  }
  if (options.limit) {
    log.info(`• Candidate Limit:    ${options.limit} candidate(s)`);
  }
  if (options.maxJobs) {
    log.info(`• Max Jobs / User:    ${options.maxJobs} job link(s)`);
  }
  log.info(`• Verbose Telemetry:  ${options.verbose ? 'Enabled' : 'Disabled'}`);
  log.info(`• Supabase Ready:     ${config.SUPABASE_URL ? 'Configured' : 'Missing'}`);
  log.info(`• LLM Provider:       ${config.LLM_PROVIDER}`);
  log.info('================================================================\n');

  try {
    // -------------------------------------------------------------------------
    // Step -1: Sandbox Database Initialization & Seeding
    // -------------------------------------------------------------------------
    if (process.env.SANDBOX === 'true' || process.env.SANDBOX === '1') {
      const { runSandboxMigrations } = await import('./db/sandboxClient.js');
      await runSandboxMigrations();
    }

    // -------------------------------------------------------------------------
    // Step 0: Operator Dashboard Server Launch (Early Live Boot)
    // -------------------------------------------------------------------------
    let serverInstance: any = null;
    if (!options.skipDashboard) {
      try {
        serverInstance = startServer(options.port);
      } catch (srvErr: any) {
        log.warn(`[Dashboard] ⚠️ Failed to boot early server: ${srvErr.message}`);
      }
    }

    // -------------------------------------------------------------------------
    // Step 1: Storage & Pre-flight Provisioning
    // -------------------------------------------------------------------------
    log.info('📦 [Step 1/5] Ensuring Supabase Storage buckets exist...');
    await assertSupabaseReady();
    try {
      await ensureBucketsExist();
    } catch (bucketErr: any) {
      log.warn(`[Pre-flight] ⚠️ Storage bucket check warning: ${bucketErr.message}`);
    }

    // -------------------------------------------------------------------------
    // Step 2: Database Foundation Check
    // -------------------------------------------------------------------------
    if (!options.skipMigrate && !options.limit && !options.candidateId) {
      log.info('\n🔄 [Step 2/5] Verifying database tables and storage setup...');
      try {
        await migrate();
        log.info('✅ Migration check completed.');
      } catch (migrateErr: any) {
        haltWithDevAlert(
          'Migration',
          'required migration not applied (e.g. missing table error)',
          migrateErr
        );
      }
    } else if (options.limit || options.candidateId) {
      log.info('\n🔄 [Step 2/5] Skipping database foundation check (sample/target candidate mode enabled).');
    }

    // -------------------------------------------------------------------------
    if (isSandboxTestMode()) {
      const inputCsv = process.env.SANDBOX_INPUT_CSV?.trim();
      if (!inputCsv || ['none', 'false', 'disabled'].includes(inputCsv.toLowerCase())) {
        log.info('[Sandbox test] No CSV selected. Set SANDBOX_INPUT_CSV to an explicit local CSV path to run scan and resolution.');
        return;
      }

      const csvPath = path.resolve(process.cwd(), inputCsv);
      if (!fs.existsSync(csvPath)) {
        throw new Error('SANDBOX_INPUT_CSV does not point to an existing local file.');
      }

      const { V1Pipeline } = await import('./orchestrator/pipeline.js');
      const outputDir = path.join(os.tmpdir(), `applywizz-batch-answer-evaluation-${process.pid}`);
      await new V1Pipeline().runFullPipeline(csvPath, outputDir);
      return;
    }

    // Step 3: Branch 1 & Branch 2 Ingestion
    // -------------------------------------------------------------------------
    const resolvedCsv = path.resolve(process.cwd(), options.inputCsv);
    if (String(process.env.SANDBOX).trim() === 'true' || String(process.env.SANDBOX).trim() === '1') {
      log.info(`ℹ️ [Sandbox] Checking repository root for auto-ingest CSV...`);
      const specifiedCsv = process.env.SANDBOX_INPUT_CSV;
      const isAutoIngestDisabled =
        specifiedCsv === 'none' ||
        specifiedCsv === 'false' ||
        specifiedCsv === 'disabled' ||
        specifiedCsv === '';

      let targetCsv: string | null = null;

      if (isAutoIngestDisabled) {
        log.info(`ℹ️ [Sandbox] Auto-ingestion explicitly disabled via SANDBOX_INPUT_CSV=${specifiedCsv}.`);
      } else if (specifiedCsv && fs.existsSync(path.resolve(process.cwd(), specifiedCsv))) {
        targetCsv = path.basename(specifiedCsv);
      } else {
        const files = fs.readdirSync(process.cwd());
        const csvFiles = files.filter(f => f.endsWith('.csv') && !f.toLowerCase().includes('confirmation'));
        targetCsv = csvFiles.length > 0 ? csvFiles[0] : (files.find(f => f.endsWith('.csv')) || null);
      }

      if (targetCsv) {
        log.info(`📂 [Sandbox] Found ${targetCsv}. Preparing for auto-ingestion...`);
        const targetDir = path.resolve(process.cwd(), 'storage_sandbox/csv_uploads');
        if (!fs.existsSync(targetDir)) {
          fs.mkdirSync(targetDir, { recursive: true });
        }
        const destPath = path.join(targetDir, targetCsv);
        fs.copyFileSync(path.resolve(process.cwd(), targetCsv), destPath);

        log.info(`🚀 [Sandbox] Triggering storage CSV ingestion pipeline...`);
        const { ingestCsvFromStorage } = await import('./scanner/storageCsvIngestion.js');
        const limit = options.limit ?? options.maxJobs;
        await ingestCsvFromStorage({ limit });
      } else {
        log.info(`ℹ️ [Sandbox] No root CSV found for auto-ingest. Waiting for operator action.`);
      }
    } else if (!fs.existsSync(resolvedCsv)) {
      log.info(`ℹ️ Input CSV not found at "${resolvedCsv}".`);
      log.info(`📂 Synthesizing candidate segments from local cache/profiles...`);
      const cacheProfilesDir = path.resolve(process.cwd(), 'cache/profiles');
      const scannedJobsPath = path.resolve(process.cwd(), 'output/scanned_jobs.json');

      if (fs.existsSync(cacheProfilesDir) && fs.existsSync(scannedJobsPath)) {
        let profileFiles = fs
          .readdirSync(cacheProfilesDir)
          .filter((f) => f.endsWith('.json') && !f.includes('CI') && !f.includes('11'));
        if (options.candidateId) {
          const targetFile = `${options.candidateId}.json`;
          if (profileFiles.includes(targetFile)) {
            profileFiles = [targetFile];
          }
        }
        const limitCount = options.candidateId ? 1 : options.limit || 10;
        const selectedFiles = profileFiles.slice(0, limitCount);

        const scannedJobs = JSON.parse(fs.readFileSync(scannedJobsPath, 'utf-8'));
        const availableJobs = options.maxJobs ? scannedJobs.slice(0, options.maxJobs) : scannedJobs;
        const segments: any[] = [];

        for (const file of selectedFiles) {
          const profile = JSON.parse(fs.readFileSync(path.join(cacheProfilesDir, file), 'utf-8'));
          const applywizzId = profile.applywizzId || profile.applywizz_id || file.replace('.json', '');
          const jobs = availableJobs.map((sj: any, idx: number) => ({
            rawUrl: sj.jobUrl,
            canonicalUrl: sj.jobUrl,
            date: new Date().toLocaleDateString(),
            score: 1.0,
            scoredJobId: `${applywizzId}_${idx + 1}`,
            status: 'PENDING',
          }));

          segments.push({
            applywizzId,
            clientName:
              profile.clientName ||
              profile.client_name ||
              `${profile.firstName || ''} ${profile.lastName || ''}`.trim() ||
              applywizzId,
            jobs,
            totalJobs: jobs.length,
            syncedAt: new Date().toISOString(),
            profile,
          });
        }

        await fs.promises.writeFile(
          path.join(options.outputDir, 'candidate_segments.json'),
          JSON.stringify(segments, null, 2),
          'utf-8'
        );
        loadArtifacts(options.outputDir);
        log.info(`✅ Loaded ${segments.length} candidate profiles from cache for ${availableJobs.length} scanned job(s).`);
      }
    } else {
      let targetJobUrls: string[] = [];

      // Run Branch 2 (Candidate Sync) first so we know exact jobs needed for candidate batch
      if (!options.skipSync) {
        log.info('\n👥 [Step 3a/5] Branch 2: Syncing Candidate Profiles & Uploading Master Resumes...');
        const candidateSegments = await segregateCandidatesByApplyWizzId(resolvedCsv, {
          syncProfiles: true,
          downloadResumes: true,
          allowOutboundApi: true,
          limit: options.limit,
          maxJobsPerCandidate: options.maxJobs,
          candidateId: options.candidateId,
        });
        await exportCandidateSegments(candidateSegments, options.outputDir);
        loadArtifacts(options.outputDir);
        log.info(`✅ Candidate sync completed. ${candidateSegments.size} candidate segment(s) synchronized.`);

        if ((options.limit || options.candidateId) && candidateSegments.size > 0) {
          const urlSet = new Set<string>();
          for (const segment of candidateSegments.values()) {
            for (const job of segment.jobs) {
              if (job.canonicalUrl) {
                urlSet.add(job.canonicalUrl);
              }
            }
          }
          targetJobUrls = Array.from(urlSet);
          log.info(`🎯 Targeted ${targetJobUrls.length} unique job URL(s) for the ${candidateSegments.size} selected candidate(s).`);
        }
      }

      // Run Branch 1 (Form Scanning) for the targeted job URLs (or all URLs if no limit)
      if (!options.skipScan) {
        log.info('\n🔍 [Step 3b/5] Branch 1: Scanning Job Postings...');

        const scannedJobsPath = path.resolve(process.cwd(), options.outputDir, 'scanned_jobs.json');
        let existingTemplates: any[] = [];
        if (fs.existsSync(scannedJobsPath)) {
          try {
            existingTemplates = JSON.parse(fs.readFileSync(scannedJobsPath, 'utf-8'));
          } catch {}
        }
        const knownUrls = new Set(existingTemplates.map((t) => t.jobUrl));

        let candidateJobUrls = targetJobUrls;
        if (candidateJobUrls.length === 0) {
          const allCsvUrls = await readAndDeduplicateUrls(resolvedCsv);
          candidateJobUrls = options.limit ? allCsvUrls.slice(0, options.limit) : allCsvUrls;
        }

        const urlsToScan = candidateJobUrls.filter((u) => !knownUrls.has(u));

        if (urlsToScan.length === 0) {
          log.info(`✅ All ${candidateJobUrls.length} targeted job template(s) already cached. Skipping live scanning.`);
        } else {
          const scanGroups = groupScanUrlsByAts(urlsToScan);
          if (scanGroups.unsupportedLever.length > 0) {
            log.warn(`[Scanner] Skipping ${scanGroups.unsupportedLever.length} unsupported Lever URL(s); only standard jobs.lever.co board URLs are routed to LeverScanner.`);
          }
          log.info(`🚀 Scanning ${urlsToScan.length} new job posting(s) (${candidateJobUrls.length - urlsToScan.length} already cached)...`);
          const { templates: newlyScanned } = await scanUrlsByAts(urlsToScan, {
            greenhouse: new PlaywrightScanner({
              workerPoolSize: Math.min(config.WORKER_POOL_SIZE, urlsToScan.length),
              timeoutMs: config.PLAYWRIGHT_TIMEOUT,
            }),
            ashby: new AshbyScanner({
              workerPoolSize: Math.min(config.WORKER_POOL_SIZE, urlsToScan.length),
              timeoutMs: config.PLAYWRIGHT_TIMEOUT,
            }),
            lever: new LeverScanner({
              workerPoolSize: Math.min(config.WORKER_POOL_SIZE, urlsToScan.length),
              timeoutMs: config.PLAYWRIGHT_TIMEOUT,
            }),
          });

          const mergedMap = new Map<string, any>();
          for (const t of existingTemplates) mergedMap.set(t.jobUrl, t);
          for (const t of newlyScanned) mergedMap.set(t.jobUrl, t);

          const allScanned = Array.from(mergedMap.values());
          await exportScannedJobs(allScanned, options.outputDir);
          const atsCounts = allScanned.reduce((counts, template) => {
            counts[template.ats] = (counts[template.ats] || 0) + 1;
            return counts;
          }, {} as Record<string, number>);
          log.info(`✅ Form scanning completed. ${allScanned.length} job template(s) available. Greenhouse: ${atsCounts.greenhouse || 0}, Ashby: ${atsCounts.ashby || 0}, Lever: ${atsCounts.lever || 0}.`);
        }

      }
    }

    // -------------------------------------------------------------------------
    // Step 4: 5-Tier Waterfall Answer Resolution
    // -------------------------------------------------------------------------
    if (!options.skipResolve) {
      log.info('\n💡 [Step 4/5] Executing Answer Resolution (Supabase → Resume → LLM)...');
      const candidatesPath = path.join(options.outputDir, 'candidate_segments.json');
      const scannedPath = path.join(options.outputDir, 'scanned_jobs.json');

      if (fs.existsSync(candidatesPath) && fs.existsSync(scannedPath)) {
        const segments = JSON.parse(await fs.promises.readFile(candidatesPath, 'utf-8'));
        const templates = JSON.parse(await fs.promises.readFile(scannedPath, 'utf-8'));

        const resolver = new AnswerResolver();
        const resolvedApps = await resolver.resolveAllApplications(segments, templates);
        await exportResolvedApplications(resolvedApps, options.outputDir);
        loadArtifacts(options.outputDir, { log: true });

        let total = 0;
        let supabase = 0;
        let resume = 0;
        let llm = 0;
        let unresolved = 0;
        let man = 0;
        for (const app of resolvedApps) {
          for (const f of app.resolvedFields) {
            total++;
            if (f.source === 'manual') man++;
            else {
              const key = resolutionSourceKey(f);
              if (key === 'supabase') supabase++;
              else if (key === 'resume') resume++;
              else if (key === 'llm') llm++;
              else if (key === 'unresolved') unresolved++;
              else supabase++;
            }
          }
        }

        log.info(`✅ Resolution completed. Resolved ${resolvedApps.length} applications (${total} fields).`);
        log.info(`  - 🟢 Supabase:  ${supabase} (${total ? ((supabase / total) * 100).toFixed(0) : 0}%)`);
        log.info(`  - 🔵 Resume:    ${resume} (${total ? ((resume / total) * 100).toFixed(0) : 0}%)`);
        log.info(`  - 🤖 LLM:       ${llm} (${total ? ((llm / total) * 100).toFixed(0) : 0}%)`);
        if (unresolved > 0) {
          log.info(`  - ⚪ Unresolved: ${unresolved} (${total ? ((unresolved / total) * 100).toFixed(0) : 0}%)`);
        }
      } else {
        log.info('ℹ️ Local segment/template cache files not present. Using Supabase database records.');
      }
    }

    // -------------------------------------------------------------------------
    // Step 5: Operator Dashboard Status
    // -------------------------------------------------------------------------
    const totalDurationSec = ((Date.now() - startTime) / 1000).toFixed(1);
    log.info('\n================================================================');
    log.info(`  🎉 Pipeline Execution Complete in ${totalDurationSec}s!`);
    log.info('================================================================');

    if (!options.skipDashboard) {
      if (!serverInstance) {
        log.info(`\n🚀 [Step 5/5] Launching Operator Dashboard Server on port ${options.port}...`);
        serverInstance = startServer(options.port);
      } else {
        log.info(`\n✅ Operator Dashboard is running and ready for review:`);
        log.info(`   👉 http://localhost:${options.port}`);
        log.info(`\nReady for operator review, inline editing, dry-runs, and live submissions!\n`);
      }
    }
  } catch (err: any) {
    haltWithDevAlert('Pipeline', `Fatal pipeline execution error: ${err.message}`, err);
  }
}

// Auto-run if executed as main script
if (process.argv[1] && (process.argv[1].endsWith('index.ts') || process.argv[1].endsWith('index.js') || process.argv[1].endsWith('main.ts'))) {
  main();
}
