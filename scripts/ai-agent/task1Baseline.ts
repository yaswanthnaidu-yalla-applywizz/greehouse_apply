import { Readable } from 'node:stream';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { parse } from 'fast-csv';
import { normalizeAshbyUrl, normalizeGreenhouseUrl, normalizeLeverUrl, normalizeRipplingUrl } from '../../src/scanner/csvDeduplicator.js';

export const TASK1_WINDOW_START = '2026-11-18T00:00:00+05:30';
export const TASK1_WINDOW_END = '2026-11-25T00:00:00+05:30';
export const TASK1_EXPECTED_RUNS = 5;
export const TASK1_PRODUCTION_RUN_IDS = [
  'f33c8b70-afbf-455c-b933-585749469694',
  '3332d6b7-1c51-4d61-8940-7a76c07f993d',
  'ee4c433f-a281-4c1b-8f1a-018a151b1948',
  '58c00aeb-fba2-4104-9d81-65e3b997a3da',
  '95baa4eb-78cd-42dd-bc5e-b767e4b3268e',
].sort();

export interface Task1ArchiveIdentity {
  bucket: string;
  objectPath: string;
  fileName: string;
  uploadId?: string;
  contentSha256?: string;
}

export interface Task1RunManifestEntry {
  runId: string;
  startedAt: string;
  status: 'completed' | 'aborted' | string;
  archive?: Task1ArchiveIdentity;
  csvPath?: string;
}

export interface Task1Manifest { mode?: 'production' | 'synthetic'; runs: Task1RunManifestEntry[] }

export interface Task1SourceRow {
  runId: string;
  inputOrdinal: number;
  archiveIdentity: Task1ArchiveIdentity;
  candidateId: string;
  normalizedJobUrl: string;
  taskId?: string;
}

export interface Task1Cohort {
  mode?: 'production' | 'synthetic';
  acceptedRuns: Task1RunManifestEntry[];
  excludedRuns: Array<{ runId: string; reason: string }>;
  missingArchives: Task1RunManifestEntry[];
  rows: Task1SourceRow[];
  verifiedFileIntegrityCount?: number;
}

export interface Task1CohortReconciliation {
  complete: boolean;
  archiveComplete: boolean;
  acceptedRunCount: number;
  sourceRows: number | null;
  uniqueTasks: number | null;
  repeatedRows: number | null;
  repeatedUploads: number;
  sameFilenameUploads: number;
  conflictingTaskIds: number | null;
  ambiguousMatches: number | null;
  missingArchives: number;
  excludedRuns: Array<{ runId: string; reason: string }>;
  sourceReferences: Array<{ runId: string; inputOrdinal: number; archiveObject: string }>;
  privateRows: Task1SourceRow[];
  verifiedFileIntegrityCount: number;
}

const csvHeaders = (row: Record<string, string>, ...names: string[]): string => {
  for (const name of names) {
    const key = Object.keys(row).find((candidate) => candidate.trim().toLowerCase() === name.toLowerCase());
    if (key && row[key]?.trim()) return row[key].trim();
  }
  return '';
};

function normalizeJobUrl(rawUrl: string): string {
  if (!rawUrl) return '';
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    if (host.includes('ashby')) return normalizeAshbyUrl(rawUrl);
    if (host.includes('lever')) return normalizeLeverUrl(rawUrl);
    if (host.includes('rippling')) return normalizeRipplingUrl(rawUrl);
    return normalizeGreenhouseUrl(rawUrl);
  } catch { return ''; }
}

function validTimestamp(value: string): number {
  const time = Date.parse(value);
  if (!Number.isFinite(time)) throw new Error(`Invalid run timestamp: ${value}`);
  return time;
}

export async function parseTask1CsvBuffer(buffer: Buffer, run: Task1RunManifestEntry): Promise<Task1SourceRow[]> {
  if (!run.archive) throw new Error(`Run ${run.runId} has no archive identity`);
  const archiveIdentity = run.archive;
  const rows: Task1SourceRow[] = [];
  await new Promise<void>((resolve, reject) => {
    let ordinal = 0;
    const stream = Readable.from([buffer]).pipe(parse({ headers: true, trim: true, ignoreEmpty: true }))
      .on('error', reject)
      .on('data', (row: Record<string, string>) => {
        ordinal++;
        const candidateId = csvHeaders(row, 'applywizz_id', 'Applywizz ID', 'candidate_id', 'candidateId');
        const rawUrl = csvHeaders(row, 'company_job_url', 'url', 'job_url', 'jobUrl');
        rows.push({
          runId: run.runId,
          inputOrdinal: ordinal,
          archiveIdentity,
          candidateId,
          normalizedJobUrl: normalizeJobUrl(rawUrl),
          taskId: csvHeaders(row, 'task_id', 'taskId', 'Task ID', 'Task_ID') || undefined,
        });
      })
      .on('end', () => resolve());
  });
  return rows;
}

function validateManifest(manifest: Task1Manifest): void {
  const runIds = new Set<string>();
  for (const run of manifest.runs) {
    if (!run.runId?.trim()) throw new Error('Every manifest run requires a runId');
    if (runIds.has(run.runId)) throw new Error(`Duplicate runId in manifest: ${run.runId}`);
    runIds.add(run.runId);
    if (run.archive && (!run.archive.bucket?.trim() || !run.archive.objectPath?.trim())) throw new Error(`Run ${run.runId} requires a full archive identity`);
  }
}

export async function loadTask1Cohort(manifestPath: string): Promise<Task1Cohort> {
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as Task1Manifest;
  if (!Array.isArray(manifest.runs)) throw new Error('Manifest must contain a runs array');
  validateManifest(manifest);
  const start = validTimestamp(TASK1_WINDOW_START);
  const end = validTimestamp(TASK1_WINDOW_END);
  const acceptedRuns: Task1RunManifestEntry[] = [];
  const excludedRuns: Task1Cohort['excludedRuns'] = [];
  const missingArchives: Task1RunManifestEntry[] = [];
  const rows: Task1SourceRow[] = [];
  let verifiedFileIntegrityCount = 0;
  for (const run of manifest.runs) {
    const timestamp = validTimestamp(run.startedAt);
    if (run.status !== 'completed') { excludedRuns.push({ runId: run.runId, reason: `status:${run.status}` }); continue; }
    if (timestamp < start || timestamp >= end) { excludedRuns.push({ runId: run.runId, reason: 'outside_window' }); continue; }
    acceptedRuns.push(run);
    if (!run.archive || !run.csvPath) { missingArchives.push(run); continue; }
    if (!run.archive.contentSha256 || !/^[a-f0-9]{64}$/i.test(run.archive.contentSha256)) throw new Error(`Run ${run.runId} must provide the archive content SHA256`);
    const csvPath = path.resolve(path.dirname(path.resolve(manifestPath)), run.csvPath);
    try {
      const bytes = await readFile(csvPath);
      if (createHash('sha256').update(bytes).digest('hex') !== run.archive.contentSha256.toLowerCase()) throw new Error(`Run ${run.runId} archive content SHA256 mismatch`);
      verifiedFileIntegrityCount++;
      rows.push(...await parseTask1CsvBuffer(bytes, run));
    }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') missingArchives.push(run);
      else throw error;
    }
  }
  if (manifest.mode === 'production') {
    const actualIds = acceptedRuns.map((run) => run.runId).sort();
    if (JSON.stringify(actualIds) !== JSON.stringify(TASK1_PRODUCTION_RUN_IDS)) throw new Error('Production manifest run IDs do not match the approved five-run cohort');
  }
  return { mode: manifest.mode, acceptedRuns, excludedRuns, missingArchives, rows, verifiedFileIntegrityCount };
}

function uploadKey(archive: Task1ArchiveIdentity): string {
  return `${archive.bucket}\u0000${archive.objectPath}\u0000${archive.uploadId ?? ''}`;
}

export function reconcileTask1Cohort(cohort: Task1Cohort): Task1CohortReconciliation {
  const uploadCounts = new Map<string, number>();
  const filenameCounts = new Map<string, Set<string>>();
  for (const run of cohort.acceptedRuns) {
    if (!run.archive) continue;
    const key = uploadKey(run.archive);
    uploadCounts.set(key, (uploadCounts.get(key) || 0) + 1);
    const filename = run.archive.fileName.toLowerCase();
    const uploads = filenameCounts.get(filename) ?? new Set<string>();
    uploads.add(key);
    filenameCounts.set(filename, uploads);
  }
  const taskIdRows = new Map<string, Task1SourceRow[]>();
  const pairRows = new Map<string, Task1SourceRow[]>();
  for (const row of cohort.rows) {
    if (row.taskId) taskIdRows.set(row.taskId, [...(taskIdRows.get(row.taskId) ?? []), row]);
    const pair = `${row.candidateId.trim().toUpperCase()}\u0000${row.normalizedJobUrl}`;
    pairRows.set(pair, [...(pairRows.get(pair) ?? []), row]);
  }
  const identities = new Set<string>();
  let ambiguousMatches = 0;
  let conflictingTaskIds = 0;
  let repeatedRows = 0;
  let identityComplete = true;
  for (const row of cohort.rows) {
    if (row.taskId) {
      const sameId = taskIdRows.get(row.taskId) ?? [];
      if (sameId.some((other) => other.candidateId.toUpperCase() !== row.candidateId.toUpperCase() || other.normalizedJobUrl !== row.normalizedJobUrl)) {
        conflictingTaskIds++;
        identityComplete = false;
        ambiguousMatches++;
      }
      else {
        const identity = `task:${row.taskId}`;
        if (identities.has(identity)) repeatedRows++;
        identities.add(identity);
      }
      continue;
    }
    const pairKey = `${row.candidateId.trim().toUpperCase()}\u0000${row.normalizedJobUrl}`;
    const samePair = pairRows.get(pairKey) ?? [];
    if (!row.candidateId || !row.normalizedJobUrl || samePair.some((other) => other.taskId)) {
      ambiguousMatches++;
      identityComplete = false;
    }
    else {
      const identity = `pair:${pairKey}`;
      if (identities.has(identity)) repeatedRows++;
      identities.add(identity);
    }
  }
  const archiveComplete = cohort.acceptedRuns.length === TASK1_EXPECTED_RUNS && cohort.missingArchives.length === 0;
  const complete = archiveComplete && identityComplete;
  const repeatedUploads = [...uploadCounts.values()].reduce((sum, count) => sum + Math.max(0, count - 1), 0);
  const sameFilenameUploads = [...filenameCounts.values()].reduce((sum, uploads) => sum + (uploads.size > 1 ? uploads.size : 0), 0);
  return {
    complete,
    archiveComplete,
    acceptedRunCount: cohort.acceptedRuns.length,
    sourceRows: archiveComplete ? cohort.rows.length : null,
    uniqueTasks: archiveComplete && identityComplete ? identities.size : null,
    repeatedRows: archiveComplete && identityComplete ? repeatedRows : null,
    repeatedUploads,
    sameFilenameUploads,
    conflictingTaskIds: archiveComplete ? conflictingTaskIds : null,
    ambiguousMatches: archiveComplete ? ambiguousMatches : null,
    missingArchives: cohort.missingArchives.length,
    excludedRuns: cohort.excludedRuns,
    sourceReferences: cohort.rows.map(({ runId, inputOrdinal, archiveIdentity }) => ({ runId, inputOrdinal, archiveObject: `${archiveIdentity.bucket}/${archiveIdentity.objectPath}` })),
    privateRows: cohort.rows,
    verifiedFileIntegrityCount: cohort.verifiedFileIntegrityCount ?? 0,
  };
}

export function buildTask1BaselineReport(reconciliation: Task1CohortReconciliation, evidence: {
  eligibility?: Parameters<typeof buildEligibilityMetric>[0];
  persistedTaskStatuses?: Array<{ identity: string | null; status: string | null; ambiguousIdentity?: boolean }>;
  persistedTaskStatusEvidence?: string[];
  observed?: Partial<Record<'scanYield' | 'resolutionEntry' | 'persistedTasks' | 'queueTransitions' | 'confirmedSubmissions', ReturnType<typeof observedMetric>>>;
  atsBreakdown?: Record<string, { eligible: number; persisted: number; filtered: number }>;
} = {}, mode: 'production' | 'synthetic' | 'unknown' = 'unknown') {
  return {
    datasetMode: mode,
    cohort: {
      complete: reconciliation.complete,
      incomingRows: { value: reconciliation.sourceRows, evidence: ['archived_csv'], coverage: reconciliation.archiveComplete ? 1 : null, classification: reconciliation.archiveComplete ? 'observed' as const : 'unknown' as const },
      uniqueTasks: { value: reconciliation.uniqueTasks, evidence: ['archived_csv', 'run_membership'], coverage: reconciliation.complete ? 1 : null, classification: reconciliation.complete ? 'observed' as const : 'unknown' as const },
      repeatedRows: { value: reconciliation.repeatedRows, evidence: ['archived_csv'], coverage: reconciliation.complete ? 1 : null, classification: reconciliation.complete ? 'observed' as const : 'unknown' as const },
      repeatedUploads: reconciliation.repeatedUploads,
      sameFilenameUploads: reconciliation.sameFilenameUploads,
      missingArchives: reconciliation.missingArchives,
      missingRuns: Math.max(0, TASK1_EXPECTED_RUNS - reconciliation.acceptedRunCount),
      excludedRuns: reconciliation.excludedRuns,
      archiveProvenance: { value: null, evidence: ['manifest_supplied_by_caller'], coverage: null, classification: 'unknown' as const },
      fileIntegrityChecks: { value: reconciliation.verifiedFileIntegrityCount, evidence: ['caller_supplied_sha256_compared_to_file_bytes'], coverage: Math.min(1, reconciliation.verifiedFileIntegrityCount / TASK1_EXPECTED_RUNS), classification: 'observed' as const },
      identity: {
        conflictingTaskIds: { value: reconciliation.conflictingTaskIds, evidence: ['archived_csv_task_ids_and_candidate_job_pairs'], coverage: reconciliation.archiveComplete ? 1 : null, classification: reconciliation.archiveComplete ? 'observed' as const : 'unknown' as const },
        ambiguousMatches: { value: reconciliation.ambiguousMatches, evidence: ['archived_csv_task_ids_and_candidate_job_pairs'], coverage: reconciliation.archiveComplete ? 1 : null, classification: reconciliation.archiveComplete ? 'observed' as const : 'unknown' as const },
      },
    },
    funnel: {
      scanYield: evidence.observed?.scanYield ?? unknownMetric('task_linked_scan_evidence_missing'),
      resolutionEntry: evidence.observed?.resolutionEntry ?? unknownMetric('ingest_time_resolution_evidence_missing'),
      persistedTasks: evidence.observed?.persistedTasks ?? unknownMetric('matched_application_rows_not_supplied'),
      retainedTasks: evidence.persistedTaskStatuses
        ? buildRetainedTaskMetric(evidence.persistedTaskStatuses, evidence.persistedTaskStatusEvidence ?? ['identity_matched_persisted_application_statuses'])
        : unknownRetainedTaskMetric('filtered_statuses_not_supplied'),
      eligibility: evidence.eligibility ? buildEligibilityMetric(evidence.eligibility) : unknownMetric('historical_resolution_inputs_not_supplied'),
      atsBreakdown: evidence.atsBreakdown ?? {},
      queueTransitions: evidence.observed?.queueTransitions ?? unknownMetric('matched_status_events_not_supplied'),
      attributableAutoEnqueues: unknownMetric('auto_enqueue_marker_missing'),
      confirmedSubmissions: evidence.observed?.confirmedSubmissions ?? unknownMetric('confirmation_evidence_not_supplied'),
      replayEstimate: unknownMetric('replay_inputs_not_supplied'),
      losses: {
        failedScans: unknownMetric('task_linked_scan_evidence_missing'),
        filteredTasks: evidence.eligibility ? evidence.eligibility.filtered : null,
        earlierLosses: unknownMetric('upstream_loss_evidence_not_supplied'),
      },
    },
  };
}

function unknownMetric(reason: string) { return { value: null, numerator: null, denominator: null, evidence: [reason], coverage: null, classification: 'unknown' as const }; }
function observedMetric(value: number, evidence: string[], coverage: number) { return { value, numerator: value, denominator: null, evidence, coverage, classification: 'observed' as const }; }
function unknownRetainedTaskMetric(reason: string) {
  return {
    ...unknownMetric(reason),
    persistedTasks: { value: null, knownValue: null, evidence: [reason], coverage: null, classification: 'unknown' as const },
    filteredTasks: { value: null, knownValue: null, evidence: [reason], coverage: null, classification: 'unknown' as const },
    ambiguousIdentities: null,
    missingOrConflictingStatuses: null,
  };
}

export function buildRetainedTaskMetric(
  rows: Array<{ identity: string | null; status: string | null; ambiguousIdentity?: boolean }>,
  evidence: string[],
) {
  const statusesByIdentity = new Map<string, Set<string>>();
  const ambiguousIdentityKeys = new Set<string>();
  let unmatchedIdentityRows = 0;
  for (const row of rows) {
    const identity = row.identity?.trim();
    if (!identity) {
      unmatchedIdentityRows++;
      continue;
    }
    if (row.ambiguousIdentity) {
      ambiguousIdentityKeys.add(identity);
      statusesByIdentity.delete(identity);
      continue;
    }
    if (ambiguousIdentityKeys.has(identity)) continue;
    const statuses = statusesByIdentity.get(identity) ?? new Set<string>();
    if (row.status?.trim()) statuses.add(row.status.trim().toUpperCase());
    else statuses.add('');
    statusesByIdentity.set(identity, statuses);
  }

  let filteredTasks = 0;
  let knownStatuses = 0;
  for (const statuses of statusesByIdentity.values()) {
    if (statuses.size !== 1 || statuses.has('')) continue;
    knownStatuses++;
    if (statuses.has('FILTERED_OUT')) filteredTasks++;
  }
  const ambiguousIdentities = ambiguousIdentityKeys.size + unmatchedIdentityRows;
  const totalTasks = statusesByIdentity.size + ambiguousIdentities;
  const coverage = totalTasks === 0 ? 1 : knownStatuses / totalTasks;
  const complete = coverage === 1;
  const retainedTasks = knownStatuses - filteredTasks;
  return {
    value: complete ? retainedTasks : null,
    numerator: complete ? retainedTasks : null,
    denominator: complete ? knownStatuses : null,
    evidence: complete ? evidence : [...evidence, 'ambiguous_identities_or_missing_statuses'],
    coverage,
    classification: complete ? 'observed' as const : 'unknown' as const,
    persistedTasks: { value: complete ? knownStatuses : null, knownValue: knownStatuses, evidence, coverage, classification: complete ? 'observed' as const : 'unknown' as const },
    filteredTasks: { value: complete ? filteredTasks : null, knownValue: filteredTasks, evidence, coverage, classification: complete ? 'observed' as const : 'unknown' as const },
    ambiguousIdentities,
    missingOrConflictingStatuses: statusesByIdentity.size - knownStatuses,
  };
}

export function buildEligibilityMetric(input: {
  eligible: number;
  persisted: number;
  filtered: number;
  evidence: string[];
  observedCoverage: number | null;
  ats?: Record<string, { eligible: number; persisted: number; filtered: number }>;
}) {
  const retained = input.persisted - input.filtered;
  if (![input.eligible, input.persisted, input.filtered].every(Number.isInteger) || input.filtered < 0 || input.eligible < 0 || retained < 0 || input.eligible > retained) {
    throw new Error('Eligibility counts must be non-negative integers with eligible <= persisted - filtered');
  }
  const value = retained === 0 ? null : input.eligible / retained;
  return {
    value,
    numerator: input.eligible,
    denominator: retained,
    evidence: input.evidence,
    coverage: input.observedCoverage,
    classification: input.observedCoverage === null ? 'unknown' as const : 'observed' as const,
    filteredTasks: { value: input.filtered, evidence: input.evidence, coverage: input.observedCoverage, classification: input.observedCoverage === null ? 'unknown' as const : 'observed' as const },
    ats: input.ats ?? {},
  };
}

export async function runTask1BaselineCli(args = process.argv.slice(2)): Promise<void> {
  const manifestFlag = args.find((arg) => arg.startsWith('--manifest='));
  const outputFlag = args.find((arg) => arg.startsWith('--out='));
  const modeFlag = args.find((arg) => arg.startsWith('--mode='));
  if (!manifestFlag || !outputFlag || !modeFlag || !['production', 'synthetic'].includes(modeFlag.slice('--mode='.length))) {
    throw new Error('Usage: node --import tsx scripts/ai-agent/task1Baseline.ts --mode=production|synthetic --manifest=<path> --out=<aggregate-json-path>');
  }
  const mode = modeFlag.slice('--mode='.length) as 'production' | 'synthetic';
  const cohort = await loadTask1Cohort(manifestFlag.slice('--manifest='.length));
  if (cohort.mode !== mode) throw new Error('CLI mode must match manifest mode');
  const report = buildTask1BaselineReport(reconcileTask1Cohort(cohort), {}, mode);
  await writeFile(path.resolve(outputFlag.slice('--out='.length)), `${JSON.stringify(report, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  runTask1BaselineCli().catch((error) => { process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`); process.exitCode = 1; });
}
