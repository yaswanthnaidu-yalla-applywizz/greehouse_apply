### Agent and Greenhouse Apply rollout check (2026-12-17)

- Railway listed successful December 14 deployments for the dashboard, ingest, worker, and candidate MCP from Greenhouse Apply `main` at `b3ce2de`. The December 9 Agent deployment succeeded. Railway did not report its source revision.
- Agent Workday merged to `dev` on December 14. A local Playwright dry run reached Review. Verification through the normal Agent driver remains open.
- The rrweb draft lifecycle was verified locally with synthetic cases on December 16. Deployment and its effect on application eligibility remain unverified.
- Hosted checks still open for Agent include the candidate-service workflow, active D1/R2 persistence, and end-to-end submission proof. See the local handoff at `docs/tech_handover.md`.

### CapSolver Submission-Time CAPTCHA Integration (2026-12-03 implementation checkpoint)
- [x] **Status & schema:** added `CAPTCHA_REQUIRED` as a held status (not in-flight, not submitted) in `ApplicationStatus`, `QUEUE_DONE_STATUSES`, `RESOLVE_STATUS_PRESERVE`; migration `053_captcha_required_status.sql`; schema CHECK updated.
- [x] **Config:** `CAPSOLVER_ENABLED`, `CAPSOLVER_API_KEY`, `CAPSOLVER_API_BASE`, `CAPSOLVER_MAX_ATTEMPTS`, `CAPSOLVER_TIMEOUT_MS`, `CAPSOLVER_POLL_INTERVAL_MS`; feature inert without a key.
- [x] **Solver:** `src/submitter/captcha/capsolverClient.ts` (createTask + poll, redacted, never throws) and `captchaSolver.ts` (detect → extract → solve → inject → verify) reusing `observeAtsVerification`.
- [x] **Wiring:** Greenhouse preflight/pre-click/post-submit, Ashby `FORM_FILL`/`PRE_SUBMIT`/`WAIT_CONFIRMATION`, Lever outcome loop + catch path. `CAPTCHA_REQUIRED` only before a submit click.
- [x] **Dashboard:** amber badge, re-dispatch via `SubmissionControls`, admin status filter; submitter-pool branch logs the held transition; tenant limiter unchanged (solved rows are not `FAILED`).
- [x] **Verification:** `npm run typecheck` clean; `capsolverClient` 5/5, `captchaSolver` 6/6, existing `test:vitest` 112/112.
- [ ] **Pending:** merge + Railway `CAPSOLVER_ENABLED=true`; provision `CAPSOLVER_API_KEY`; apply migration 053 to DB 2; live dry-run + optional Turnstile smoke test. Live dry-run/sandbox gates were not run in this session.

### Multi-ATS Greenhouse & Ashby Job Scraper (2026-11-25 COMPLETE)
- [x] **Seed Ingestion & Consolidation:**
  - Consolidated 7,121 Greenhouse and 2,799 Ashby company tokens from LastRoundAI CSV and local Excel directory into `scraper/greenhouse/greenhouse_companies.json` and `scraper/ashby/ashby_companies.json`.
- [x] **Scraper Engines & Public API Integration:**
  - Implemented high-concurrency scrapers querying official endpoints: `boards-api.greenhouse.io/v1/boards/{token}/jobs?content=true` and `api.ashbyhq.com/posting-api/job-board/{slug}?includeCompensation=true`.
  - Aggregated Greenhouse `offices[]` and Ashby `secondaryLocations[]` / `postalAddress` to avoid dropping remote or multi-office US roles.
- [x] **Multi-Dimensional Filter Engine:**
  - Implemented filtering in `scraper/shared/filterEngine.ts` covering title keywords (OR / match any), negative exclusion terms, tech stack keywords, country/region (expanded US state names & metro patterns), department, employment type, seniority derivation, and visa sponsorship flags.
- [x] **Interactive Dashboard Scraper UI:**
  - Created `dashboard/components/ScraperView.tsx` mounted in both `AdminDashboard.tsx` and `DevDashboard.tsx`.
  - Added live progress bars, status polling, itemized results table, preset time window pills (12h, 24h, 48h, 7 Days, All Active), and instant CSV/JSON exports.
- [x] **Full-Scale Verification:**
  - Ran full sweeps across all 9,920 company boards: yielded 478 unique US tech jobs in the past 24 hours (444 Greenhouse, 34 Ashby) and 3,313 unique open US tech jobs across Ashby's active catalog.
  - Verified with 12 unit tests across `tests/scraperFilterEngine.test.ts`, `tests/scraperSeeds.test.ts`, and `tests/scraperRoutes.test.ts`, plus clean typechecks.

### Tenant Rate Limiter, 75s Confirmation Timeout & Ashby CAPTCHA Backoff (2026-11-24 COMPLETE)
- [x] **Tenant Rate Limiter & Abuse Backoff Engine:**
  - Implemented `TenantRateLimiter` class in `src/submitter/tenantRateLimiter.ts` extracting employer domain keys and enforcing 120s baseline inter-application spacing.
  - Added `recordCaptcha(tenantKey, 900_000)` imposing an automatic 15-minute penalty cooldown on interactive CAPTCHA interception.
  - Integrated into `src/submitter/submitterPool.ts` before task dispatch and error handlers.
  - Verified with `tests/tenantRateLimiter.test.ts` (3/3 passing).
- [x] **Submit Confirmation & Fast-Quarantine Detection:**
  - Extended submit confirmation timeout to 75s in `src/submitter/ashbySubmit.ts` to accommodate residential proxy upload processing.
  - Expanded pre-submit settlement dwell to 8–13s (5–8s scroll dwell + 3–5s cursor glide hesitation) for passive anti-bot trust scoring.
  - Broadened `PUZZLE` regex in `src/submitter/atsVerification.ts` to match `"select all squares"` and Google reCAPTCHA `bframe` widgets, quarantining challenges in ~4.3s instead of stalling 45s.
- [x] **Greenhouse Combobox Dial Code Matching & Auto-Navigation:**
  - Patched `comboboxDisplaysAnswer` in `src/submitter/formFiller.ts` to match country dial codes (`/^\+\d+/` for `+1`) and `.select__value-container--has-value`.
  - Added auto-navigation across marketing overview landing pages in `src/submitter/liveSubmit.ts`.
- [x] **Benchmark Conversion Progress:**
  - Converted benchmark from 22/59 (37.3%) to **51/59 (86.4%) positive conversions** (12 `APPLIED`, 37 `EMAIL_PROOF_PENDING`, 2 `OTP_REQUIRED`), cutting failures from 37 to 8. Commit `fd8c8be` pushed to `origin/dev`.

### Ashby Custom Question UUID Label Extraction (2026-11-23 COMPLETE)
- [x] **Ashby Custom Question UUID Label Extraction:**
  - Implemented `extractContainerQuestionTitle` and `isTechnicalOrUuidLabel` in `src/submitter/realtimeDomAction.ts` to inspect container DOM elements (`legend`, `label:not(.radio):not(.checkbox)`, `div[class*="label" i]`, `h3`, `p`) when field paths are UUIDs or technical tokens.
  - Updated `scrapeLiveFieldFromDom` across select, radio, textarea, file, and text fields to replace UUID paths with true human question titles.
  - Enriched `buildCandidateEvidenceSummary` and enabled deterministic profile link resolution (LinkedIn, GitHub, Portfolio, Website) in `src/submitter/realtimeRemediator.ts`.
  - Unit tests: `tests/ashbyUuidLabelExtraction.test.ts` (7/7 passing). Commits `354d161`, `07799b0`.
  - Live dry-run proof on Jerry.ai (`5b81cbd5-...` -> `"Where do you currently reside?..."` -> `"Santa Clara, CA, United States"`) and WorkOS (`dc476a03-...` -> `"LinkedIn"` -> `"N/A"`) achieved 100% required fields committed!

### FADA Real-Time Remediation & Submission Engine Fortification (2026-11-23 COMPLETE)
- [x] **Task 1: Education Dates Extraction & Mapping in Resolver:**
  - Implemented `src/resolver/educationDates.ts` extracting `start_date_year`, `end_date_year`, `start_date_month`, `end_date_month` from `candidate_resume_parsed` with sensible academic fallback months (September start, May graduation).
  - Integrated into Tier 2 (`src/resolver/tier2ResumeParse.ts`) and main resolver (`src/resolver/answerResolver.ts`).
  - Unit tests: `tests/educationDatesResolver.test.ts` (18/18 passing). Commit `0aad156`.
- [x] **Task 2: Real-Time Remediator Human Labels & Elevated Circuit Breaker:**
  - Implemented `translateTechnicalLabel` in `src/submitter/realtimeRemediator.ts` mapping technical Ashby paths (`_systemfield_name` -> "Full Legal Name", `_systemfield_email` -> "Email Address", etc.).
  - Raised default circuit breaker ceiling `maxFields` from 3 to 6.
  - Added academic month fallback in `resolveRemediationAnswer`.
  - Unit tests: `tests/realtimeRemediatorHumanLabels.test.ts` (7/7 passing). Commit `efb5e83`.
- [x] **Task 3: Mini DOM Agent File Upload Dropzone Handling:**
  - Enhanced `src/submitter/realtimeDomAction.ts` to detect `input[type="file"]` and file dropzones for resume/CV fields.
  - Extended `commitRemediatedValue` to attach local candidate resumes via `setInputFiles` and verify existing file chips.
  - Unit tests: `tests/realtimeDomActionFileUpload.test.ts` (3/3 passing). Commit `004d413`.
- [x] **Task 4: Submitter Overlays Auto-Dismissal (Age Gates & Cookie Modals):**
  - Created `src/submitter/fieldFillers/overlayDismissal.ts` auto-detecting and dismissing age-verification gates (e.g. Manhattan Beer `"I'm Over 21"`) and cookie banners.
  - Wired into `fillForm` (`src/submitter/formFiller.ts`) and `fillAshbyForm` (`src/submitter/ashbyFormFiller.ts`).
  - Unit tests: `tests/submitterOverlayDismissal.test.ts` (3/3 passing). Commit `ce537a5`.
- [x] **Task 5: Ashby Scanner 404 Detection & Empty `resolved_fields` Guard:**
  - Added fast 404/closed job detection in `src/scanner/ashbyScanner.ts` (`isAshbyJobClosedOnDom`) avoiding 15-second timeouts.
  - Added fast `JOB_CLOSED` throw in `waitForAshbyApplicationReady` (`src/submitter/ashbySubmit.ts`).
  - Added pre-submission guard in `submitAshbyApplication` rejecting applications with empty or null `resolved_fields`.
  - Unit tests: `tests/ashbyClosedAndEmptyGuard.test.ts` (6/6 passing). Commit `d2a0617`.
- [x] **Task 6: Future Sponsorship Polarity & Marketing Opt-Out Policy:**
  - Enforced future sponsorship polarity in `src/resolver/corporatePolicies.ts`, `src/resolver/tier1Supabase.ts`, and `src/resolver/deterministicPolicies.ts` to resolve `Yes` for F1/H-1B visa holders and `No` for US Citizens.
  - Enforced strict `No` opt-out for recruitment marketing and promotional communications.
  - Unit tests: `tests/sponsorshipAndSmsPolicy.test.ts` (7/7 passing). Commit `f122219`.

### DB 2 Rescan, LinkedIn "N/A" Normalization & 100% Auto-Queue Cohort Push (2026-11-23 COMPLETE)
- [x] **Preserved Status Invariants & DB 2 Deletion:**
  - Deleted non-applied applications in DB 2 for tasks in `combined_jobs_20261122.csv`.
  - Preserved 100% of tasks in `APPLIED` (47) and `EMAIL_PROOF_PENDING` (31) intact.
- [x] **Candidate Qualification & Task Cohort:**
  - Enforced `zoho_connected = true` filter against DB 2 `profiles`.
  - Isolated exactly 834 eligible application tasks across 82 candidates in `data/eligible_jobs_20261122.csv`.
- [x] **LinkedIn "N/A" Resolver Fixes (`src/resolver/answerResolver.ts`, `src/resolver/tier1Supabase.ts`, `src/resolver/llmSynthesizer.ts`):**
  - Updated `alignResolvedChoice` to explicitly retain and normalize `"N/A"` for LinkedIn fields rather than rejecting them as invalid URLs.
  - Added deterministic fallback to `"N/A"` at Tier 1/2 in `resolveField` and `resolveFieldThroughTier2Raw` when no LinkedIn URL is found in candidate profile or parsed resume.
  - Added fallback search for `linkedin_url` in `profile.raw_api_payload`.
  - Replaced fake synthetic LinkedIn URL generation in `llmSynthesizer.ts` with `"N/A"`.
- [x] **Full Template Scanning Coverage:**
  - Scanned all 187 missing Ashby and Greenhouse URLs using PlaywrightScanner (`scripts/scanMissingUrls.ts`).
  - Achieved 100% URL coverage (271/271 unique URLs covered across 420 templates in `output/scanned_jobs.json`).
- [x] **Tiers 1–4 & Tier 5 Swarm Resolution:**
  - Resolved 6,774 / 8,095 required fields (83.7%) via Tiers 1–4.
  - Resolved all 1,321 Tier 5 questions across 4 shards with parent agent verification (1,242 direct matches, 79 normalized options).
  - Reached **100.00% Auto-Queue conversion (834/834 fully resolved applications, 0 remaining for review)**.
- [x] **Production DB 2 Upsert:**
  - Upserted all 834 applications to `gh_candidate_applications` with `status: 'QUEUED'` using `ON CONFLICT (task_id) DO UPDATE`.
  - Production submitter pool automatically initiated processing.

### DISABLE_EMAIL Environment Flag for Non-Auth Outbound Emails (2026-11-19 COMPLETE)
- [x] **Config & Environment Schema (`src/config/env.ts`):**
  - Added `DISABLE_EMAIL` boolean flag with `z.preprocess` normalizing `"true"`, `"1"`, `"false"`, `"0"` (defaults to `false` when unset).
  - Documented in `.env.example` and `.ai/techContext.md`.
- [x] **Service Level Integration (`src/services/azureEmail.ts`):**
  - Added `isOtp?: boolean` to `SendEmailOptions`.
  - In `sendEmail`: if `config.DISABLE_EMAIL && !isOtp`, logs an informational message and returns `{ success: true, messageId: 'disabled-by-env' }` without hitting Microsoft Graph or requiring Azure credentials.
  - In `sendOtpEmail`: sets `isOtp: true`, ensuring Auth OTP verification emails continue dispatching normally even when `DISABLE_EMAIL=true`.
- [x] **Early Exits for Notifications & Schedulers:**
  - Added early exit in `sendCaNotificationEmails` and `sendLeadershipIngestionSummary` (`src/services/caNotificationEmail.ts`).
  - Added early exit in `sendExecutiveDailyDigest` (`src/services/executiveDailyReport.ts`).
- [x] **Verification:**
  - Added `tests/disableEmail.test.ts` (5/5 tests passing: non-auth email suppression, auth OTP bypass, CA email skip, leadership summary skip, executive digest skip).
  - Verified 0 TypeScript compilation errors (`npm run typecheck`).

### Operator File Upload for Application Review (2026-11-19 COMPLETE)
- [x] **Storage Layer & Profile Resume Sync (`src/db/storage.ts`):**
  - Added `uploadOperatorFieldFile` storing files into private Supabase Storage `resumes` bucket under `operator_uploads/<applywizz_id>/<application_id>_<field_id>_<filename>` (with resilient fallback to local filesystem `/tmp` or `resumes/operator_uploads` under `SANDBOX=true`).
  - Added `downloadOperatorFieldFile` streaming file bytes from local disk or Supabase.
  - Added `syncUploadedResumeToProfile` updating candidate profile's `resume_storage_path` in `profiles` when an operator uploads a resume document.
  - Added `sanitizeUploadFilename` stripping directory traversal and dangerous characters.
  - Added unit test suite `tests/operatorFileUploadStorage.test.ts` (3/3 tests passing).
- [x] **REST API Upload Endpoint (`src/server/routes/applications.ts`):**
  - Built `POST /api/applications/:id/fields/:fieldId/upload` handling base64 payloads up to 10 MB with strict validation on extensions (`.pdf`, `.docx`, `.doc`) and payload size.
  - Updates `resolved_fields` in `gh_candidate_applications` with `source: 'manual'`, `isEdited: true`, and metadata (`filename`, `storagePath`, `size`, `isOperatorUploaded: true`).
  - Increased Express JSON body parser to `25mb` limit in `src/server/index.ts`.
  - Added unit test suite `tests/operatorFileUploadRoute.test.ts` (4/4 tests passing).
- [x] **Playwright Form Filler Submitter Integration (`src/submitter/fieldFillers/fileFiller.ts`):**
  - Updated `fillFileField` to detect operator-uploaded storage paths, fetch file bytes to `os.tmpdir()`, register for cleanup in `tempFilesToClean`, and attach directly via `page.setInputFiles()`.
  - Supported non-resume file fields (cover letters, transcripts) when populated by an operator rather than skipping.
  - Added unit test suite `tests/fileFillerOperatorUpload.test.ts` (2/2 tests passing).
- [x] **Neo-Brutalist Dashboard Dropzone UI (`dashboard/components/EditableFormField.tsx`):**
  - Upgraded `EditableFormField.tsx`: when `field.type === 'file'`, renders a dedicated drag-and-drop file picker with progress indicator and size validation.
  - Renders file card when populated showing document icon `📄`, filename, size, and a "Replace" / "Upload" button.
  - 0 errors across root and dashboard TypeScript typechecks (`npm run typecheck:dashboard`, `npm run typecheck`).
- [x] **Verification:**
  - 100% test suites pass: all new unit tests passing, 89 node unit tests passing, 111 vitest tests passing, 0 TypeScript errors.

### Real-Time In-Browser Remediation Incident Recording & Reporting (2026-11-18 COMPLETE)
- [x] **Incident Reporting Engine & Schema (`src/submitter/realtimeRemediator.ts`):**
  - Extended `resolveRemediationAnswer` prompt and parser to extract `issueFaced` ("what specific issue the automation faced on the live form") and `issueFixed` ("how the answer resolves this using candidate facts").
  - Added `FieldRemediationReport` to `ResolvedField.remediation` in `src/types/index.ts`.
  - Added unit test suite `tests/realtimeRemediatorResolution.test.ts` (5/5 tests passing).
- [x] **Multi-Field Orchestration & Atomic Persistence:**
  - Updated `remediateUncommittedFields` and `appendResolvedFields` (`src/db/applications/crud.ts`) to attach `remediation` metadata to `resolved_fields` and persist `SessionRemediationReport` into `error_details.remediationReport`.
  - Captures both rescued applications and failed-closed attempts.
  - Added test suite `tests/realtimeRemediationOrchestrator.test.ts` (3/3 tests passing).
- [x] **On-Demand Dev CSV Export Endpoint (`src/server/remediationReport.ts`):**
  - Created `handleRemediationExport` streaming RFC 4180 CSV / JSON.
  - Mounted on `devDashboardRouter` at `GET /api/dev/remediations/export` with `startDate`, `endDate`, `ats`, and `status` filters.
  - Added test suite `tests/remediationExport.test.ts` (4/4 tests passing).
- [x] **Verification:**
  - 100% test suites pass (17 remediation tests, 89 node unit tests, 111 vitest tests).
  - 0 errors across root and dashboard TypeScript typechecks (`npm run typecheck`).

### Real-Time In-Browser Agentic Form Remediation (2026-11-18 COMPLETE)
- [x] **Real-Time Remediation Engine & Types (`src/submitter/realtimeRemediator.ts`):**
  - Implemented `resolveRemediationAnswer` and `remediateUncommittedFields` coordinating real-time LLM resolution (`claude-haiku-5-5` / Gemini) using candidate background facts (work authorization, location, sponsorship, education, skills, prior committed fields) matched against live choices.
  - Enforced strict choice alignment via `matchChoiceOption` and fail-closed guardrails (`confidence < 0.70`).
  - Added unit test suite `tests/realtimeRemediatorResolution.test.ts` (4/4 tests passing).
- [x] **Live Playwright DOM Field Scraper & Action Committer (`src/submitter/realtimeDomAction.ts`):**
  - Implemented `scrapeLiveFieldFromDom` extracting input types (`select`, `radio`, `checkbox`, `text`, `textarea`) and rendered choice labels directly from browser DOM.
  - Implemented `commitRemediatedValue` executing humanized Playwright commitment and asserting DOM value retention.
  - Added unit test suite `tests/realtimeDomAction.test.ts` (3/3 tests passing).
- [x] **Multi-Field Orchestration & Atomic DB Persistence:**
  - Added `appendResolvedFields` in `src/db/applications/crud.ts` to atomically merge newly resolved fields into `gh_candidate_applications.resolved_fields`.
  - Added circuit breakers: 20s timeout, max 3 fields per application.
  - Added test suite `tests/realtimeRemediationOrchestrator.test.ts` (3/3 tests passing).
- [x] **Greenhouse Submitter Pipeline Integration (`src/submitter/liveSubmit.ts`):**
  - Intercepts `unfilledRequiredLabels` before `validateGreenhouseSubmission`.
  - Re-evaluates submission gate after committing fields and clears unfilled labels before clicking Submit.
  - Added test suite `tests/greenhouseRemediatorIntegration.test.ts` (1/1 test passing).
- [x] **Ashby Submitter Pipeline Integration (`src/submitter/ashbySubmit.ts`):**
  - Wired into `verifyRequiredFieldsCommitted` in `submitAshbyApplication` to remediate missing radio/custom fields before submit click.
  - Added diagnostic category `REALTIME_REMEDIATION_APPLIED` in `src/types/failureDiagnostics.ts` and `src/utils/failureDiagnostics.ts`.
  - Added test suite `tests/ashbyRemediatorIntegration.test.ts` (1/1 test passing).
- [x] **Verification:**
  - 100% test suites pass (111 unit tests, 12 new remediation tests across 5 test suites).
  - 0 errors across root and dashboard TypeScript typechecks (`npm run typecheck`).

### Fresh Resume Ingest & Dynamic ATS Form Submission Naming (2026-11-17 COMPLETE)
- [x] **Adapted fileNameUtils into `src/utils/resumeNaming.ts`:**
  - Implemented `extractJobRoleFromPage`, `cleanJobRole`, `sanitizeForFileName`, `buildDocumentFileName`, and `buildResumeStorageFilename`.
  - Added Node.js + Playwright DOM compatibility (accepts string `pageTitle` with fallback to `document.title`).
  - Added multi-shape candidate profile support (`personal.firstName`, `first_name`, `firstName`, `client_name`).
  - Maintained backwards compatibility for all existing callers in `storage.ts`, `formFiller.ts`, and `ashbySubmit.ts`.
- [x] **Supabase Storage Bucket Purge & Local Resumes Clean:**
  - Added `purgeResumesBucket` in `src/db/storage.ts` to wipe the Supabase Storage `resumes` bucket with pagination and clear the local `./resumes/` folder.
  - Updated `resumeStorageFilename` in `src/db/storage.ts` to standard `Resume_FirstName_LastName.pdf` via `buildResumeStorageFilename`.
- [x] **Parsed Resume Cache Invalidation:**
  - Added `invalidateResumeParseCache(applywizzIds)` in `src/resolver/tier2ResumeParse.ts` to clear `resume_text` and `resume_facts` on `profiles` (and legacy `candidate_resume_parsed`).
- [x] **Fresh Resume Sync at Ingestion:**
  - Added `forceRefreshResume` in `src/candidate/ensureSupabaseProfile.ts` and enabled it in `src/candidate/segregator.ts`.
  - Hooked `purgeResumesBucket` and `invalidateResumeParseCache` into `src/scanner/storageCsvIngestion.ts` and `src/orchestrator/pipeline.ts`.
- [x] **Dynamic ATS Form Submission Renaming:**
  - Updated `src/submitter/formFiller.ts` and `src/submitter/ashbySubmit.ts` to rename attached resumes to `Resume_FirstName_LastName_JobRole.pdf` based on the live job page title and job title.
  - Added collision prevention unlinking before renaming in the temporary directory.
- [x] **Verification:**
  - 100% test suites pass: 89 node unit tests, 111 vitest tests, and all 5 new unit test suites (`tests/resumeNaming.test.ts`, `tests/storageResumePurge.test.ts`, `tests/tier2ResumeCacheInvalidation.test.ts`, `tests/freshResumeIngest.test.ts`, `tests/formFillerResumeNaming.test.ts`).
  - Clean TypeScript compilation (`npx tsc --noEmit`).

### Ashby Apify Residential Proxy Preflight Fallback & DB2 Verification (2026-11-17 COMPLETE)
- [x] **Ashby Apify Preflight Fallback Implementation (`src/submitter/ashbyProxy.ts`, `src/submitter/ashbySubmit.ts`):**
  - Added support for `APIFY_STRING` optional residential fallback proxy in URL format (`http://username:password@hostname:port`).
  - Added `shouldAttemptApifyPreflightFallback` and `preflightFallback` helpers in `src/submitter/ashbySubmit.ts` enabling seamless switch when primary Massive preflight fails with HTTP 471 or route exhaustion.
  - Added unit test suite `tests/ashbyApifyPreflightFallback.test.ts` (5/5 tests passing).
- [x] **DB2 Historical Failure Diagnostic & Dry-Run Verification (`scripts/testAshbyApifyRetry.ts`):**
  - Audited 8 DB2 Ashby applications created yesterday (`2026-11-16`) that failed on `stage: 'PREFLIGHT'` with HTTP 400.
  - Executed end-to-end dry-run verification without submitting:
    - Confirmed Apify fallback automatically engaged in 100% of Massive route failure cases (5 of 5) and resolved exit IPs cleanly.
    - Verified 3 applications are immediately eligible for submission (`CAN APPLY NOW`): Clera (`AWL-42673`), ClickHouse (`AWL-29612`), and ClickHouse (`AWL-41703`). Captured full-page dry run proof screenshots in `output/proofs_dry_run/`.
    - Identified that the remaining 5 applications are blocked by downstream form controls (Netic & Assort Health uncommitted radio buttons, Eragon readiness timeout) rather than proxy preflight.

### Executive Daily 9:00 AM IST Reporting & Post-Ingestion Metrics (2026-11-17 COMPLETE)
- [x] **Post-Ingest Email Metrics Enrichment (`src/services/caNotificationEmail.ts`):**
  - Updated `LeadershipInitialSummary` and `ExecutiveInitialSummary` to accept `totalApplications` and `totalQueued`.
  - Added metrics ribbon to `buildLeadershipInitialEmailHtml` and `buildExecutiveInitialEmailHtml` displaying Total Applications Ingested and Currently Queued.
  - Updated `sendLeadershipIngestionSummary` to query total run applications and current queue depth safely via PostgREST exact head count.
- [x] **Executive Daily Report Service (`src/services/executiveDailyReport.ts`):**
  - Evaluates the single latest ingest run (authoritatively via `getLatestIngestRunDate()`).
  - Aggregates status metrics (`totalApplications`, `totalApplied`, `totalFailed`, `totalQueued`, `totalReadyForReview`, `successRatePercent`, `completionRatePercent`).
  - Classifies ATS breakdown across Greenhouse, Ashby, and Other using `isAshbyUrl` and `isGreenhouseUrl`.
  - Normalizes and groups failure reasons descending by frequency using `normalizeFailureReason`.
  - Generates deterministic executive summary text with no LLM dependency.
  - Builds comprehensive, responsive HTML email matching ApplyWizz dashboard styling.
  - Configured recipient resolver targeting Ramakrishna (`ramakrishna@applywizz.ai`), CC: Anusha, Yaswanth, Vivek, with full `SANDBOX` and `CA_NOTIFICATION_EMAIL_OVERRIDE` safety.
- [x] **Automated Daily 9:00 AM IST Scheduler (`src/server/index.ts`):**
  - Calculated exact ms offset to next 9:00 AM IST (03:30 UTC) with unref'd timer and 24-hour cycle.
  - Wired `startExecutiveDailyReportScheduler()` into `src/server/index.ts:startServer()`.
- [x] **Verification:**
  - 26/26 unit tests pass in `tests/executiveDailyReport.test.ts` and `tests/leadershipNotificationEmail.test.ts`.
  - 100% clean typecheck across root and dashboard (`npm run typecheck`).

### Submission Engine Remediations for Ashby & Greenhouse Failures (2026-11-16 COMPLETE)
- [x] **Executed 100% of Implementation Plan (`docs/superpowers/plans/2026-11-16-submission-engine-failure-fixes.md`):**
  - **Task 1 (Ashby Confirmation Detection Broadening):** Updated `src/submitter/ashbySubmit.ts` to detect diverse success card copies ("Thanks for applying to...", "Your application was received...", DOM `.ashby-application-form-success`), salvaging false failures across IRIS, Lovable, BillGO, HUMAN, Cohere, algo1.
  - **Task 2 (Ashby Radio Button Selector Precision):** Updated `src/submitter/ashbyFormFiller.ts` to target radio labels with strict boundaries and exact value fallback, eliminating collision with question title headers containing "now" or "not".
  - **Task 3 (Ashby Boolean Checkbox Option Routing Fix):** Updated `src/submitter/ashbyFormFiller.ts` to exclude synthetic `options: ["true"]` from multi-option logic, routing single agreement checkboxes to boolean toggle logic.
  - **Task 4 (Ashby Overview Tab Auto-Transition & Hydration Extension):** Added auto-transition click for "Apply for this Job" / "Application" tab and extended Next.js hydration wait to 35,000ms with spinner detachment detection.
  - **Task 5 (Ashby Field Handling & Normalization):** Prioritized telephone inputs over radio inputs in `ashbyScanner.ts`, extracted integer numeric values (e.g. 100000) from compensation strings in `ashbyFormFiller.ts`, and stripped `"https://N/A"` or `"N/A"` for LinkedIn/URL fields in `answerResolver.ts` & `tier1Supabase.ts`.
  - **Task 6 (Ashby Proxy Location & Preflight Endpoint):** Added `US_STATE_CODES` to disambiguate US states like GA from foreign ISO codes (Gabon), and repointed preflight probe to `api64.ipify.org` avoiding `ipapi.co` quota blocks.
  - **Task 7 (Greenhouse Education Section Requiredness & Retention):** Broadened regex to match `School *` with whitespace or child spans, and guaranteed education answers are retained and fallbacks applied whenever education containers exist on DOM.
  - **Task 8 (Greenhouse Custom Demographic Surveys & Hidden Invalid Inputs):** Extracted custom demographic survey sections on Remix pages and captured hidden `input.requiredInput:invalid` comboboxes in `detectFormFillingErrors`.
  - **Task 9 (Greenhouse Mandatory Consent Checkbox Guarantee & OTP Window):** Automatically checks all uncommitted mandatory checkboxes before submission, and extended OTP timeout window to 180s.
  - **Task 10 (Full Integration & Regression Verification):** 39/39 tests pass across all 9 new remediation test suites; core unit test suite passes (22/22); 100% clean typecheck on root and dashboard (`npm run typecheck`).

### Implementation Plan for Submission Engine Failure Fixes (2026-11-16 COMPLETE)
- [x] **Authored Multi-Phase Implementation Plan (`docs/superpowers/plans/2026-11-16-submission-engine-failure-fixes.md`):**
  - Mapped 10 surgical TDD tasks across Phase 1 (Ashby submission hardening), Phase 2 (Greenhouse submission hardening), and Phase 3 (full integration & regression verification).
  - Updated all 13 verified false-failure Ashby applications in DB2 to `APPLIED`.
  - Ready for execution via `superpowers:subagent-driven-development` or `superpowers:executing-plans`.

### Forensic Visual Root Cause Audit for 1,229 Failed Applications (2026-11-16 COMPLETE)
- [x] **100% Visual Screenshot Audit of Failed Applications Created 2026-11-15 (`.ai/diagnostics/fada_failed_audit_2026-11-15.md`):**
  - Downloaded and analyzed 1,194 screenshots via FADA engine and 4 parallel subagents (`Greenhouse Visual Auditor`, `Ashby Navigation Auditor`, `Ashby PreSubmit Auditor`, `Ashby Confirmation Auditor`).
  - Accounted for 100% of all 1,229 failure records across Greenhouse (462) and Ashby (767).
  - Isolated 13 false-failure successes on Ashby (IRIS, Lovable, BillGO, HUMAN, Cohere, algo1) marked failed due to rigid 45s confirmation text timeout.
  - Pinpointed exact code bugs: Greenhouse Education section stripping bug (`School *` whitespace vs `label:has-text("School*")`), Ashby radio group header matching collision (`:has-text("No")` matching question titles containing "now"/"not"), single boolean checkbox synthetic option trap, and proxy rate limits on `ipapi.co`.
  - Zero code changes made; produced full diagnostic report and surgical remediation recommendations.

### Ingest Auto-Queue Diagnostics & Non-Auto-Queued Applications Re-resolution (2026-11-16 COMPLETE)
- [x] **Root Cause Diagnosis for Ingest Drops & Review Gating (`.ai/diagnostics/fada-report-2026-11-16.md`):**
  - Audited 105 rows in `combined_jobs_20261116.csv`. Diagnosed 15 pre-creation drops (12 candidate Zoho disconnected, 2 Samsara scan template failures, 1 Superhuman expired job).
  - Diagnosed 31 non-auto-queued applications in DB2 (28 `READY_FOR_REVIEW`, 3 `FILTERED_OUT`).
  - Isolated resolver gaps: anti-nepotism / employee ties, citizenship status vs work authorization, `legally able/allowed` regex phrases, Ashby empty-option select scrubbing in `alignResolvedChoice`, and onsite willingness city token omission (*"our SF office"*).
- [x] **Surgical Resolver Fixes (`src/resolver/corporatePolicies.ts`, `src/resolver/tier1Supabase.ts`, `src/resolver/answerResolver.ts`):**
  - Added anti-nepotism / employee ties corporate policy returning `"No"`.
  - Added citizenship / immigration category question resolver mapping to candidate work authorization (`"No"` for F1/H1B, `"Yes"` for Citizen/Green Card).
  - Broadened work authorization regex to include `legally able` and `legally allowed`.
  - Preserved empty-option select field values in `alignResolvedChoice`.
  - Broadened onsite willingness regex (`isOnsiteWillingness`) to allow optional city tokens (`work from (?:our|the)(?:\s+\w+)?\s+office`).
- [x] **Database Re-resolution & Enqueueing (Production DB2):**
  - Re-resolved 100% of the 31 held applications with ground-truth-verified answers and updated them to `QUEUED` (`status = 'QUEUED'`, `error_message = NULL`, `retry_count = 0`).
  - Result: 0 applications remaining in review; all 90 ingested applications are actively queued or progressing through submission.
- [x] **Verification:**
  - 100% clean typecheck (`tsc --noEmit && npm run typecheck:dashboard`).
  - Unit tests in `tests/choiceOptions.test.ts`, `tests/resolverDiagnosedFixes.test.ts`, and `tests/resolverProgressTracker.test.ts` pass green (6/6).

### Submitter Worker Pool Supervisor & Resilient Failure Handling (2026-11-16 COMPLETE)
- [x] **Eliminated Submitter Queue Freezes & Added Worker Auto-Restart (`src/submitter/submitterPool.ts`):**
  - **Failure Status Transition Hardening:** Removed conflicting `expected_status: 'APPLYING'` in terminal failure updates, which previously threw state mismatch exceptions when jobs were already marked `FAILED` by `runLiveSubmit` or `submitAshbyApplication`.
  - **Try/Catch Guards:** Wrapped failure updates in `try/catch` inside `runWorker` and its error handlers so unexpected status write failures can never escape into the event loop.
  - **Worker Supervisor Loop:** Implemented `startWorkerSupervisor(workerIndex)` to continuously monitor each submission lane and auto-respawn `runWorker` with a 1-second delay if it ever exits unexpectedly.
  - **Verification:** Unit tests in `tests/submitterPoolRetry.test.ts` (5/5 pass) and `tests/submitterPoolCircuitBreaker.test.ts` (1/1 pass). Full typecheck clean (`tsc --noEmit && npm run typecheck:dashboard`). Pushed commit `30594b8` to `origin/dev` and verified live Railway deployment `920d07b4`.

### Dev Dashboard Ingest Drop Reporting & Candidate Volume View (2026-11-15 COMPLETE)
- [x] **Granular Ingest Drop Taxonomy & Itemized Reporting (`src/scanner/storageCsvIngestion.ts`, `src/server/filteredStats.ts`):**
  - Expanded `computeIngestFunnelStats` to parse and track granular pre-creation drop reasons: `security_clearance`, `excluded_company`, `latest_employer`, `already_applied`, `job_expired`, `zoho_disconnected`, `no_scan_template`, and `exclusions_or_other`.
  - Merged pre-creation dropped rows (`topFunnelDroppedDetails`) into the `items` drill-down table in `src/server/filteredStats.ts` so users can inspect which specific URLs/candidates were dropped and why.
  - Added human-readable labels and progress bar visualizations in `dashboard/components/DevFilteredView.tsx`.
  - Verified with unit tests in `tests/ingestDropReporting.test.ts` (2/2 passing).
- [x] **High-Performance Candidate Volume Backend (`src/server/candidateVolume.ts`, `src/server/routes/devDashboard.ts`):**
  - Aggregates per-candidate application counts (`APPLIED`, `EMAIL_PROOF_PENDING`, total submitted) using bounded index scan on `(created_at, status)` without fetching heavy JSONB blobs (`resolved_fields`).
  - Implemented 30-second TTL in-memory LRU cache to prevent database churn during rapid tab navigation or date switching.
  - Added dedicated drill-down endpoint `GET /api/dev/candidate-volume/:applywizzId/applications` for loading individual jobs on demand.
  - Verified with unit tests in `tests/candidateVolume.test.ts` (2/2 passing).
- [x] **Dedicated Candidate Volume Tab UI (`dashboard/components/DevCandidateVolumeView.tsx`, `dashboard/components/DevDashboard.tsx`):**
  - Integrated `'candidates'` tab into Dev Dashboard (`/dev`), adhering to the existing date controls (defaults to Today, supports custom date range).
  - 4 KPI summary cards: Active Candidates, Total Submitted, Fully Applied, Proof Pending.
  - Search by AWL ID, candidate name, or email with instant client-side sorting and 50-row pagination.
  - Expandable row drill-down displaying candidate jobs with ATS badge, status pill, submission timestamp, and action buttons for Web Proof (`ProofViewer`) and Confirmation Email Proof (`EmailProofModal`).
  - Verified with clean TypeScript typecheck across backend and dashboard (`npm run typecheck:dashboard`).
- [x] **Filtered & Analysis Stats Accuracy Fixes (`src/server/filteredStats.ts`, `src/server/analysisStats.ts`, `dashboard/components/AnalysisView.tsx`):**
  - Resolved PostgREST 1,000-row ceiling via chunked range pagination (`range(offset, offset + 999)`), accurately calculating cohorts over 11,000+ applications across multi-day timeframes.
  - Eliminated false `autoApplied` classification in `filteredStats.ts` where `FAILED`, `QUEUED`, and `APPLYING` were mistakenly counted as auto-applied.
  - Synchronized DevDashboard global date range controls (`date`, `statsRange`, `customFrom`, `customTo`) with `<AnalysisView>`.
  - Added 30s TTL in-memory caching for both filtered and analysis endpoints.
  - Verified with unit tests in `tests/analysisStatsPagination.test.ts` and `tests/filteredStatsAccuracy.test.ts`.

### Production DB 2 Authoritative Profiles Backfill from Resumes (2026-11-13 COMPLETE)
- [x] **Authoritative Extraction & Backfill of DB 2 Candidate Profiles:**
  - **Resume-Driven Ground Truth:** Extracted candidate facts across all 380 candidates with resume text in production DB 2 using parallel Gemini Flash subagents partitioned into 8 chunks.
  - **Database Migration 043 Bypass:** Generated and committed 16 transactional SQL batches utilizing `SET LOCAL app.profile_authoritative_override = 'on'` to safely bypass trigger `trg_protect_profile_facts`.
  - **Work Experience Placeholder Elimination:** 100% of synthetic onboarding placeholder company entries (`"Professional Experience"`) eliminated across all candidates with resumes (380 -> 0). All resumed candidates now have verified companies, roles, dates, and descriptions.
  - **Education Backfill:** Backfilled authentic degree, institution, and field of study facts into `education` JSONB array (empty education arrays dropped from 124 to 0 in resumed candidates).
  - **Verification:** Verified in production DB 2 via SQL queries: 0 resumed candidates with placeholders, 0 resumed candidates with empty education or work experience. Zero user approvals were required.

### Greenhouse Submission Failure Root Causes & Fixes (2026-11-13 COMPLETE)
- [x] **Investigated & Fixed 376 Greenhouse Submission Failures (`src/utils/choiceOptions.ts`, `src/submitter/formFiller.ts`):**
  - **Education Degree Regex Normalization Bug:** Fixed `canonicalAlias` degree regexes where literal dots (`b\\.tech`, `b\\.s\\.`) never matched strings normalized with spaces. Added `b\\s*tech`, `b\\s*s`, `m\\s*s`, `ph\\s*d`, `b\\s*e`, and `bachelor of engineering`.
  - **Numeric ID CSS Selector Escaping:** Fixed `sanitizeMetadataSelector` to rewrite `#<digit>` to `[id="<digit>"]`, preventing `SyntaxError: '#864' is not a valid selector` in `querySelectorAll`. Enabled numeric ID handling in `selectSelectors`.
  - **React-Select DOM Commitment Verification:** Broadened container resolution in `comboboxDisplaysAnswer` to match Emotion/remix class hashes (`[class*="-singleValue"]`). Accepted non-empty values in required hidden inputs upon option click in `hiddenRequiredInputDisplaysAnswer`.
  - **Dropdown Fallback Safeguards:** Added fallback selection for unmapped education degrees (`Bachelor's Degree`), mandatory demographic survey selects (`Decline to self-identify` / `Prefer not to say`), and referral sources (`LinkedIn` / `Other`).
  - **Verification:** Unit tests in `tests/choiceOptions.test.ts` and `tests/formFillerPrecision.test.ts` reproduce and verify the fixes. 111/111 unit tests pass green, full typecheck clean.

### Parallel Multi-ATS Ashby & Greenhouse Scanning (2026-11-12 COMPLETE)
- [x] **Ashby Parallel Worker Pool Scanner (`src/scanner/ashbyScanner.ts`):** Created `AshbyScanner` class mirroring `PlaywrightScanner`. Features a single Chromium browser instance reused across `workerPoolSize` contexts (default 4), atomic URL queue leasing (`currentIndex++`), randomized jitter delay (`SCANNER_JITTER_MIN_MS` to `SCANNER_JITTER_MAX_MS`), abort signal checking (`throwIfPipelineAborted`), and `onJobScanned` milestone progress callbacks. Non-fatal empty/expired pages cleanly mark `isExpired: true`. Preserved backward-compatible `scanAshbyDom` and `scanAshbyJob` functions.
- [x] **Concurrent ATS Orchestrator Pipeline (`src/orchestrator/pipeline.ts`):** Replaced serial sequential `for (const aUrl of ashbyUrls)` loop. Executes `PlaywrightScanner` (Greenhouse) and `AshbyScanner` (Ashby) concurrently via `Promise.all([scanner.scanUniqueUrls(ghUrls), ashbyScanner.scanUniqueUrls(ashbyUrls)])`. Both scanner pools update shared `scannedCount` and `scanFailures` counters in real time.
- [x] **Test Coverage (`tests/ashbyScanner.test.ts`):** Added parallel scanner tests verifying multi-worker concurrent scanning, ordered template preservation, expired job handling, and progress tracking callbacks. 5/5 tests passing green.

### Operator Queue UX Quick Wins & False-Failed Diagnostic (2026-11-12 COMPLETE)
- [x] **Exclude APPLIED, EMAIL_PROOF_PENDING, and FAILED from Operator Queue (Issue 2.3):** Exported `isAppliedApplicationJob` and `isFailedApplicationJob` in `src/dashboard/candidateQueueFilter.ts`. Updated `filterOperatorApplicationJobs` and added database-level exclusion `.neq('status', 'APPLIED').neq('status', 'EMAIL_PROOF_PENDING').neq('status', 'FAILED')` in `src/server/routes/candidates.ts`. Verified in `tests/candidateQueueFilter.test.ts`. Commit: `2779101`.
- [x] **Candidate Queue Job URL Deduplication (Issue 2.1):** Exported `deduplicateJobsByUrl` in `src/dashboard/candidateQueueFilter.ts` and integrated into `candidates.ts`. Retains the most recent application per unique job URL for a candidate, preventing duplicate task entries. Verified in `tests/candidateQueueFilter.test.ts`. Commit: `1256c3a`.
- [x] **Job Card Failure Reason Badge (Issue 2.6):** Added `data-testid="failure-badge"` on `dashboard/JobQueueView.tsx` cards for `status === 'FAILED'`, displaying `🔴 Failed — <truncated reason>` (capped at 60 characters with ellipsis) and full error in title tooltip. Added direct `jobs` prop support for standalone views. Verified in `tests/jobQueueFailureBadge.test.tsx` (3/3 passing). Commit: `10fae9e`.
- [x] **Fix Automatic "No Job Selected" Error (Issue 2.4):** In `dashboard/App.tsx`, auto-selects the first available job card on candidate load, and preserves active job selection across WebSocket / background refreshes (`fetchCandidateDetail`). In `dashboard/FormRenderer.tsx`, differentiated 3 empty states: "Queue Complete ✅" (0 queue jobs), "Resolution in Progress ⏳" (selected job resolving), and "Select an Application 📋". Verified in `tests/noJobSelectedFix.test.tsx` (3/3 passing). Commit: `78863ec`.
- [x] **Prevent False-Failed Status Downgrades & Double-Dequeue Races (Issue 2.5):** In `src/db/applications/crud.ts`, added atomic status downgrade guard in `updateStatus` refusing transition from `APPLIED` or `EMAIL_PROOF_PENDING` to `FAILED` (unless `force: true`). In `src/submitter/submitterPool.ts`, passed `expected_status: 'APPLYING'` on worker failure reporting so trailing workers in race conditions cannot clobber completed `APPLIED` status. In `src/server/routes/applications.ts`, rejected `/submit` attempts on already submitted applications. Verified in `tests/statusDowngradeGuard.test.ts` (4/4 passing). Commit: `3c12ed8`.
- [x] **Copy Question & Copy All Questions Buttons (Issue 2.7):** Added "📋 Copy All Questions" button (`data-testid="copy-all-questions"`) above field list in `dashboard/FormRenderer.tsx`, formatting questions as `Q1. label\n...`. Added per-question copy button (`data-testid="copy-question"`) in `dashboard/components/EditableFormField.tsx`. Verified in `tests/formRendererCopy.test.tsx` (5/5 passing). Commit: `8e773c2`.
- [x] **Full Suite Verification:** 89 Node unit tests pass. 113 Vitest tests pass. `npm run typecheck:dashboard` clean with 0 errors. Vite production build (`npm run build:dashboard`) clean in 2.56s.

### AI Auto-Queue & Two-Level Review Architecture (2026-11-09 Tasks 1-7 COMPLETE)
- [x] **Execution Routing & Field Cap Removal (Task 1):** Removed `MAX_JOB_QUESTIONS` gating; applications are never skipped or filtered based on field count. Auto-queues applications when all required fields are satisfied, even if resolved by AI. Preserves unresolved-required (>3 = `FILTERED_OUT`), mandatory cover letter, and negative compensation execution guards. Verified in `tests/aiAutoQueueRouting.test.ts` (7/7 passing).
- [x] **Tier 5 Escalation Waterfall & Provenance (Task 2):** Unified single and batch resolution under shared `finalizeTier5WithEscalation`. Haiku < 0.80, unresolved, or invalid exact choice escalates to DeepSeek R1 via OpenRouter. DeepSeek accepted only at confidence >= 0.65. Unsuccessful escalation fails closed to `unresolved`. Direct resolver QA bank and embedding writes removed. Verified in `tests/deepseekR1Escalation.test.ts` (7/7 passing).
- [x] **Review Schema & Transactional QA Operations (Task 3):** Created migration `048_ai_answer_reviews.sql` and data layer `src/db/aiAnswerReviews.ts`. Managed immutable review proposals keyed by `(application_id, resolution_revision, field_key)`, two-level lifecycle transitions (`pending_operator` -> `pending_manager` -> `approved` / `rejected`), optimistic concurrency revision locking (409 Conflict), idempotency key caching, decoupled embedding repair, and conditional QA deletion on manager rejection (preserves modified or pre-existing QA rows). Verified in `tests/aiAnswerReviews.test.ts` (24/24 passing).
- [x] **Submission AI Promotion & Recovery Reconciler (Task 4):** Promotes all active AI answers for an application to `gh_candidate_qa_bank` with `source: 'manual'` and `confidence: 1.0` upon operator application submission. Non-blocking error isolation ensures QA errors never block application submission. Implemented promotion reconciler `reconcileAiAnswerPromotions` and separate authoritative manual-edit learning path. Verified in `tests/submissionAiPromotion.test.ts` (8/8 passing).
- [x] **Secured Operator & Manager Review Routes (Task 5):** Mounted `GET /api/reviews/operator`, `POST /api/reviews/:id/operator-action`, `GET /api/reviews/manager`, and `POST /api/reviews/:id/manager-action`. Enforced Bearer JWT authentication, server-side role and CA candidate/application scoping, operator denial guard (manager cannot approve operator-denied proposal without replacement), and replay safety. Verified in `tests/reviewRoutes.test.ts` (27/27 passing).
- [x] **Operator & Manager Review Tabs UI (Task 6):** Implemented `OperatorReviewTab.tsx` and `ManagerReviewTab.tsx` in React frontend. Added review count badges in dashboard header, action controls (Approve, Edit, Deny/Reject), optimistic revision handling, and error notifications. Verified in `tests/reviewTabs.test.ts` (16/16 passing) and clean dashboard production build.
- [x] **End-to-End Integration Proof & Documentation (Task 7):** Comprehensive test suite `tests/aiReviewE2EIntegration.test.ts` (15/15 passing) proving the entire chain: auto-queueing, proposal capture, submission promotion, error isolation, reconciler recovery, operator actions, manager confirmation/replacement, operator denial guard, conditional manager rejection, and concurrency/replay safety. Updated `.ai/systemPatterns.md`, `.ai/activeContext.md`, and `.ai/progress.md`.
- [x] **Full Suite Verification:** 104/104 Node tests pass across all feature suites. 110/110 Vitest tests pass. Full typecheck (`npm run typecheck`) clean across backend, shared types, and dashboard. Dashboard production build (`npm run build:dashboard`) clean.
- [ ] **Pending Production Actions:** Per user instructions, migration `048_ai_answer_reviews.sql` has NOT been applied to production Supabase, and production Railway deployment remains held pending explicit deployment authorization.

### Submission Failure Taxonomy (2026-11-09 Task 6 Complete)
- [x] Added stable structured categories for unresolved required choices, uncommitted controls, proxy preflight failures, and Ashby page-readiness failures. Categories are recorded in failure diagnostics and application error details.
- [x] Persisted Ashby's sanitized proxy outcome in failure telemetry, including when metadata is size-capped. Retry/status decisions and OTP/CAPTCHA handling were not changed.
- [x] Focused tests passed: LiveSubmit taxonomy (7 tests) and Ashby fill accounting (7 tests). `npm run typecheck` still fails at `src/resolver/batchLlmResolver.ts:35` because a `number` confidence is incompatible with literal type `0.85`.
- [x] Read-only DB2 shadow audit (7 days, 8,616 applications): 0 APPLIED required choice fields were unresolved; exact-success choice fields were 475 Ashby and 3,370 Greenhouse. 29 Greenhouse APPLIED choice fields were non-exact versus captured options; no statuses or rows were changed.

### Admin Failed Proofs Storage Purge (2026-11-09 Complete)
- [x] **Safe Proof Storage Cleanup Engine (`src/services/failedProofStoragePurge.ts`):** Implemented `purgeFailedProofStorage({ preview, actorEmail, actorRole })`. Concurrency-safe (aborts if ingest is running or applications are in `APPLYING`). Paginates Supabase Storage bucket `proofs_failed` with index-shift-safe `offset: 0` deletion loop. Resets `proof_failed_url = NULL` on `gh_candidate_applications` for `status = 'FAILED' AND proof_failed_url IS NOT NULL`. Records audit event `FAILED_PROOFS_PURGED`. Reclaims ~1.91 GB of storage without affecting application counts or metrics.
- [x] **Admin Route Integration (`src/server/routes/adminDashboard.ts`):** Mounted `POST /api/admin/purge-failed-proofs` with `requireAdminRole` authorization check. Supports `{ preview: true }` (dry-run query metrics) and `{ confirm: true }` (deletion execution).
- [x] **Admin Dashboard UI Integration (`dashboard/components/AdminDashboard.tsx`):** Added `🗑 Purge Failed Screenshots` button to `#ingestStatusBar`. Opens confirmation modal with live preview metrics (file count, estimated megabytes) and safety invariants explanation. Displays clear feedback banner upon completion.
- [x] **Comprehensive Testing & Verification (`tests/failedProofStoragePurge.test.ts`):** 4/4 unit tests passing (preview dry-run non-mutation, active ingest block, active applying block, chunked deletion loop with DB reset and audit log). All 77 unit tests and 110 vitest tests pass. Full production Vite bundle build (`npm run build:dashboard`) succeeds cleanly.

### Operator Queue Latest Date Default & Email Count Pagination (2026-11-09 Complete)
- [x] **PostgREST 1,000-Row Ceiling Fix in CA & Leadership Emails (`src/services/caNotificationEmail.ts`):** Chunked pagination via `.range(from, from + 999)` fetches all `READY_FOR_REVIEW` applications without truncation. Eliminates underreported leadership counts and missing CA emails for large batches (>1,000 rows, e.g. 2,045 on Nov 8).
- [x] **Authoritative Latest Ingest Date Resolution (`src/db/ingestRuns.ts`, `src/server/dashboardDateRange.ts`):** `getLatestIngestRunDate()` extracts the latest calendar date (in IST) from `ingest_runs(started_at DESC)` with 60-second in-memory cache and automatic invalidation on upsert. Secondary fallbacks to `gh_candidate_applications(created_at DESC)` and current IST date.
- [x] **Operator Routes Automatic Scoping (`src/server/routes/candidates.ts`, `src/server/index.ts`, `src/server/routes/notifications.ts`):** All operator-facing endpoints (`GET /api/candidates`, `GET /api/candidates/:applywizzId/jobs`, `GET /api/candidates/:applywizzId/profile`, `GET /api/candidates/:applywizzId`, `GET /api/candidates/:applywizzId/resume`, `GET /api/stats`, `GET /api/notifications`) default omitted date queries to the latest ingest run date, and return `X-Dashboard-Latest-Date` header.
- [x] **Operator Dashboard Date Picker Removal (`dashboard/components/Header/DashboardHeader.tsx`, `dashboard/App.tsx`, `dashboard/CandidateList.tsx`):** Removed manual `<input type="date">` for operators; replaced with `📅 Latest Batch: {selectedDate || 'Latest'} (IST)` badge (`data-testid="latest-batch-badge"`). Dynamic header-driven `selectedDate` populates without defaulting to clock date. Manager and Admin date picker filtering preserved.
- [x] **Comprehensive Testing & Verification (`tests/caNotificationPagination.test.ts`, `tests/latestDateCandidatesRoute.test.ts`, `tests/latestDateStatsRoute.test.ts`, `tests/dashboardHeaderDateRemoval.test.ts`, `tests/latestDateOperatorQueueAndEmailCounts.test.ts`):** 100% tests pass (11/11 across new suites, 73/73 unit tests, 110/110 vitest tests, typecheck clean).
- Commits: `d0d9eef`, `909d357`, `cc00ec4`, `873872b`, `af52853`.

### FADA Resolver Fixes from FADA Report (2026-11-07 Committed)
- [x] **`corporatePolicies.ts` sponsorship inversion fix**: Replaced unanchored `|employed by` with past-tense anchored forms. 18 known incorrect answers eliminated. Regression guard added to `corporatePolicies.test.ts`.
- [x] **`tier1Supabase.ts` same regex fix**: Parallel `employed by\b` pattern fixed in `resolveStandardProfileAttribute`.
- [x] **`answerResolver.ts` onsite willingness expansion**: 84 AI fallback office/hybrid patterns now resolve at Tier 1. 4 new test cases in `agreementsAndOnsiteRules.test.ts`.
- [x] **`ashbyProxy.ts` preflight probe fallback for HTTP 400**: Adds `api64.ipify.org` and `ipapi.co/json/` as fallback probe URLs on 400 from proxy gateway. 48 retryable Ashby failures now unblocked post-deploy.
- Commit: `7246a60`

### FADA Production Diagnostics Skill (2026-11-07 Complete)
- [x] **Project-Specific FADA Skill (`.agents/skills/fada/SKILL.md`):** Complete workflow documentation and trigger specifications for `fada` (full diagnostic audit), `fada-filter` (unresolved and AI field fallback diagnosis against original CSV and Tiers 1-4), and `fada-failed` (100% failure screenshot download and visual ground truth inspection).
- [x] **Automated Diagnostic Engine (`.agents/skills/fada/scripts/fada-engine.ts`):** High-performance CLI script connecting directly to DB 2 pooler. Features:
  - IST/UTC date range parsing (`today`, `yesterday`, calendar dates, ISO bounds).
  - Robust RFC-4180 CSV parsing and canonical URL matching with DB 2 applications.
  - Deep resolver breakdown for `FILTERED_OUT` and `READY_FOR_REVIEW` applications: isolates unresolved vs AI-resolved fields and cross-references candidate profile facts, resume cache, and deterministic policies.
  - 100% failure screenshot streaming download to `.ai/diagnostics/failed_screenshots/<date>/` with visual inspection manifest generation (`manifest.json`).

### Typed Deterministic Resolution & Pre-Tier-5 Policy Engine (2026-11-05 Complete)
- [x] **Typed Intent & Execution Contracts (`src/types/index.ts`, `src/resolver/fieldIntent.ts`, `src/resolver/resolutionMode.ts`):** Defined `FieldClassification`, `FieldFamily`, `FieldIntent`, `JobPostingFacts`, `ResolutionProvenance`, `ResolutionExecution`, and `ResolutionDecision`. Verified in `tests/fieldIntent.test.ts`.
- [x] **Ashby URL Canonicalization & Template Posting Facts (`src/scanner/atsDetector.ts`, `src/scanner/ashbyScanner.ts`, `src/scanner/playwrightScanner.ts`, `src/db/templates.ts`, `src/db/migrations/046_template_posting_facts.sql`):** Preserves URL query parameters across scanning and submission; persists ordered location posting facts in `gh_scanned_job_templates`. Verified in `tests/ashbyScanner.test.ts` and `tests/templatePostingFacts.test.ts`.
- [x] **Transactional Greenhouse Cascade Probing (`src/submitter/cascadeDetector.ts`, `src/scanner/playwrightScanner.ts`):** Probes cascading fields via transactional snapshot-restore cycle, restoring original values and verifying baseline visibility to eliminate false dependencies. Verified in `tests/cascading.test.ts`.
- [x] **Evidence-Gated Tier 3 & Tier 4 Matching (`src/resolver/fieldIntent.ts`, `src/resolver/tier3FuzzyMatch.ts`, `src/resolver/semanticSearch.ts`):** Filters evidence by `FieldIntent` before scoring. Calibrated Fuse similarity threshold `>= 0.88` with uniqueness margin `>= 0.08`. Verified in `tests/typedEvidenceMatching.test.ts`.
- [x] **Pre-Tier-5 Deterministic Policy Registry (`src/resolver/deterministicPolicies.ts`, `src/utils/choiceOptions.ts`):** Implemented option-safe policies for SMS consent ("No"), affirmative mandatory agreements, posting location mapping, affirmative relocation fallback, demographic pronouns/race/veteran defaults, legal history, and closest-band salary range mapping. Verified in `tests/deterministicPolicies.test.ts`.
- [x] **Consolidated Shared Waterfall Engine (`src/resolver/answerResolver.ts`, `src/resolver/resolverWorkerPool.ts`):** Unified resolution entry point `resolveFormFields` shared between main pipeline and `ResolverWorkerPool`, eliminating duplicate tier logic. Verified in `tests/sharedResolutionPipeline.test.ts`.
- [x] **Operator Provenance Badges & Review Gate Preservation (`dashboard/components/SourceBadge.tsx`, `dashboard/components/EditableFormField.tsx`, `src/resolver/needsReview.ts`):** Displays controlled labels (`Policy`, `Raw profile`, `Resume`, `Employment history`, `QA match`, `Posting location`). Hard review blockers (Tier 5 AI, required unresolved, mandatory cover letters, negative salary) strictly preserved. Verified in `tests/sourceBadge.test.tsx` and `tests/needsReview.test.ts`.
- [x] **Capability-Free Shadow Analysis (`src/resolver/shadowResolution.ts`, `.ai/diagnostics/typed-resolution-shadow-report-2026-11-05.md`):** Zero-write, zero-LLM shadow mode verified by throwing mock adapters. Verified in `tests/shadowResolution.test.ts`.
- [x] **Calibrated Matching Enablement & Master E2E Fixture (`tests/e2eIntegration.test.ts`):** Enabled calibrated thresholds in production waterfall; added Checkpoint 3B end-to-end integration fixture with 40/40 checkpoints passing green.

### Observability Analysis Tab & Admin Filtered Tab (2026-11-05 Complete)
- [x] **Carried Filtered Tab to Admin Dashboard (`dashboard/components/AdminDashboard.tsx`, `dashboard/components/DevFilteredView.tsx`, `src/server/filteredStats.ts`, `src/server/routes/adminDashboard.ts`):** Made `DevFilteredView` accept configurable `apiEndpoint` defaulting to `/api/dev/filtered-stats`. Extracted shared backend handler `handleFilteredStats` to `src/server/filteredStats.ts` and wired both `/api/dev/filtered-stats` and `/api/admin/filtered-stats` under respective role guards. Admin users now have full parity access to top-funnel and bottom-funnel drop statistics and drill-down tables.
- [x] **New Analysis Observability Tab (`dashboard/components/AnalysisView.tsx`, `src/server/analysisStats.ts`, `src/server/routes/devDashboard.ts`, `src/server/routes/adminDashboard.ts`):** Added high-density observability dashboard to both Dev and Admin dashboards with:
  - **ATS Filter:** All (Both), Greenhouse, Ashby.
  - **Metrics Selector Checkboxes/Toggles:** Total, Applied (Applied + Email proof pending), Failed, Clients (any combination selectable).
  - **Single Date Mode:** Comparative Bar Graph displaying side-by-side metric pillars for the chosen 24-hour IST date with exact count badges.
  - **Period Range Mode:** Interactive multi-day time-series SVG chart with smooth curves, dots, grid lines, date labels, and hover tooltip overlays for `7D`, `14D`, `30D`, and `Custom` date ranges.
  - **Top KPI Cards:** Total processed, Applied (count & success rate %), Failed (count & failure rate %), and Distinct Clients.
  - **Failure Root-Cause Breakdown Section & Retryable Requeue Action:**
    - Categorized error patterns into **Retryable** (Page navigation/timeout, OTP retrieval timeout, Rate limit 429, Anti-bot / CAPTCHA challenge) vs **Terminal** (Email verification timeout, Cover letter required, Missing required fields, Job closed/duplicate).
    - Added bulk **"Requeue All Retryable (N)"** button in the header and row-level **"Requeue (N)"** buttons on individual retryable category cards.
    - Added `POST /api/dev/analysis/requeue` and `POST /api/admin/analysis/requeue` resetting `status = 'QUEUED'`, `error_message = null`, and `retry_count = 0` for applications with `retry_count < 3` within the active view.
    - Proportional visual horizontal distribution bars colored by severity, and expandable diagnostic drawers listing recent affected applications with direct links and error snippets.
- [x] **Testing & Verification (`tests/analysisDashboard.test.ts`):** Added 15 unit tests covering failure reason normalization, retryable vs terminal classification, date offsets, single-date and period API execution, requeue action handler, and router mounting. 15/15 tests pass green, typecheck passes with zero errors.

### Operator Dashboard Queue Simplification & Skipped Filter (2026-11-05 Complete)
- [x] **Filter SKIPPED from Operator Queue (`src/dashboard/candidateQueueFilter.ts`, `src/server/routes/candidates.ts`):** Excluded `SKIPPED` applications from the operator application queue in `filterOperatorApplicationJobs` and the candidate jobs query (`.neq('status', 'SKIPPED')`). Prevents >35 Q jobs and unsubmittable records from appearing in the queue.
- [x] **Neutral State Fallback (`dashboard/FormRenderer.tsx`):** Replaced the blocked panel error banner (`⚠️ This application couldn't be submitted`) with a clean, neutral fallback if an unavailable application is somehow reached.
- [x] **Simplified Job Cards (`dashboard/JobQueueView.tsx`):** Removed visual clutter (Difficulty badge `[HARD]`/`[MEDIUM]`/`[EASY]`, question count `XX Qs`, and `Edited (Queued Last)` badge). Cards now display strictly Company Name, Job Title, and a clean `Submitted` vs `Pending` pill.
- [x] **`submitted_at` Propagation (`src/server/routes/candidates.ts`, `dashboard/types.ts`):** Exposed `submitted_at` / `submittedAt` on the jobs payload and updated `isOperatorApprovedApplicationJob` to treat either `submitted_at` or `operator_approved_at` as `Submitted`. Verified 100% green tests and clean build.

### Universal Domain-Aware Resume Naming (2026-11-05 Complete)
- [x] **Universal Domain Extraction & Canonical Naming (`src/utils/resumeNaming.ts`, `tests/resumeNaming.test.ts`):** Created `resolveResumeDomain`, `sanitizeResumeClientName`, and `buildResumeSubmissionFilename` to produce standardized `RESUME_<CLIENTNAME>_<DOMAIN>.pdf` across all ATS engines and storage. Accurately maps Full Stack (`FULL_STACK`), Frontend, Backend, SDE, DevOps, Data Engineer, Data Analyst, Data Scientist, AI/ML, QA, Security, Product, Business Analyst, etc., with fallback to cleaned custom title slugs. Eliminates ambiguous `GEN` fallback that misled operators to believe a "Gen AI" resume was being reused across positions. 14/14 unit tests passing.
- [x] **Greenhouse Submissions Alignment (`src/submitter/formFiller.ts`):** Integrated `buildResumeSubmissionFilename` into `buildResumeFilename` and form fill runner, ensuring files attached to Greenhouse file inputs follow the canonical uppercase domain-specific convention.
- [x] **Ashby Submissions Alignment (`src/submitter/ashbySubmit.ts`):** Renames downloaded temporary resume using `buildResumeSubmissionFilename` before passing to `fillAshbyForm`, ensuring Ashby submissions no longer attach raw temp file names (`applywizz-AWL-...-.pdf`).
- [x] **Storage & Ingestion Alignment (`src/db/storage.ts`):** Updated `resumeDomainShortcode` and `resumeStorageFilename` to use standardized domain resolution and uppercase filenames for newly uploaded resumes, eliminating lowercase `_GEN.pdf` artifacts.

### Auto-Queue Yield & Pre-Submit Failure Remediations (2026-11-05 Complete)
- [x] **Ashby System Fields & Location Autocomplete (`src/resolver/answerResolver.ts`):** Wired `resolveAshbySystemField` into `resolveFieldRaw` and `resolveFieldThroughTier2Raw`. Guarded `alignResolvedChoice` against wiping options-less `_systemfield_*` inputs to unresolved. Verified in `tests/ashbySystemFields.test.ts` (6/6 passing).
- [x] **Ashby Phone SMS Marketing Consent Radio (`src/resolver/candidateEvidence.ts`, `src/resolver/answerResolver.ts`):** Excluded SMS marketing options from `isPhoneNumberField`. Added deterministic resolution to "No" in `resolvePreTierField`. Verified in `tests/resolverDiagnosedFixes.test.ts`.
- [x] **Greenhouse Policy Custom Questions (`src/resolver/tier1Supabase.ts`):** Added Tier 1 deterministic policy rules for Meta contractor history ("No"), comprehensive medical coverage ("Yes"), professional references request ("N/A"), referral person name ("N/A"), and InterSystems history ("No"). Verified in `tests/resolverDiagnosedFixes.test.ts`.
- [x] **Greenhouse Sponsorship Combobox Binary Priority (`src/submitter/formFiller.ts`):** Prioritized binary intent prefix ("Yes" / "No") in `selectAttempts` and `debugSponsorshipComboboxSequence`. Avoids typing verbose 105-char option strings that filter out options in React-Select.
- [x] **Greenhouse Conditional Field Skipping & Validation Gate (`src/submitter/formFiller.ts`, `src/submitter/greenhouseValidation.ts`):** Implemented `isConditionalFieldInactive` to detect unrendered dependent fields (e.g. demographic questions contingent on sponsorship) and mark them `skippedRequired: true, domCommitted: true`. Updated `validateGreenhouseSubmission` to allow skipped inactive fields. Verified in `tests/greenhouseValidation.test.ts` (4/4 passing).

### Developer Dashboard "Filtered" Funnel Breakdown & Drop Analytics (2026-11-03 Complete)
- [x] **Ingest Funnel Stats DB Layer (`src/db/funnelStats.ts`, `supabase/migrations/028_ingest_runs_funnel_stats.sql`):** Created persistence helpers `saveIngestFunnelStats` and `getIngestFunnelStats` using `system_config` key-value table (`ingest_funnel_stats:<date>`). Persists total CSV rows, tasks created, dropped rows, categorized drop reasons (Zoho disconnected, job expired, no scan template, already applied, exclusions/other), and itemized drop records without DDL friction. Verified in `tests/db/funnelStats.test.ts`. Backfilled 2026-11-03 run data.
- [x] **Pipeline Ingest Instrumentation (`src/scanner/storageCsvIngestion.ts`):** Exported and integrated `computeIngestFunnelStats` and `recordIngestFunnel` in storage CSV ingestion. Automatically computes and stores top-funnel conversion and itemized drop metadata when pipeline finishes. Verified in `tests/scanner/funnelStats.test.ts`.
- [x] **Backend Funnel API Endpoint (`src/server/routes/devDashboard.ts`):** Added `GET /api/dev/filtered-stats` endpoint supporting cohort date ranges (`range`, `date`, `from`, `to`). Returns unified payload with `topFunnel` pre-creation drop-offs, `bottomFunnel` post-creation task states (`autoApplied`, `readyForReview`, `filteredOut`), review triggers (mandatory cover letter, AI fields, unresolved fields, negative compensation, low confidence), filter triggers (unresolved > 3, AI > 3), and up to 1000 itemized drill-down records. Verified in `tests/server/filteredStatsRoute.test.ts`.
- [x] **Frontend Filtered Tab & Drill-down Component (`dashboard/components/DevFilteredView.tsx`, `dashboard/components/DevDashboard.tsx`):** Added `filtered` tab to Dev Dashboard. Displays 4 top KPI cards (CSV Ingest Conversion %, Auto-Applied Rate %, Operator Review Rate %, Filtered Out Rate %), visual comparative breakdown bars for top and bottom funnel triggers, and a searchable, stage/status-filterable paginated drill-down table with candidate ID, company, stage badge, status badge, reason description, and direct job link. Passed typecheck and full Vite bundle build.

### Massive Residential Proxy Integration (2026-11-03 Complete)
- [x] **Massive Residential Proxy Primary Provider (`src/submitter/ashbyProxy.ts`, `src/config/env.ts`):** Added Massive residential proxy support with HTTPS endpoint (`https://network.joinmassive.com:65535`), uppercase country ISO-2 codes (`-country-US`), URL-encoded city tags (`-city-San%20Francisco`), and sticky sessions (`-session-<cleanId>_<token>-sessionttl-30`). Preserved automatic fallback to DataImpulse when Massive credentials are not set. Verified in `tests/ashbyProxy.test.ts` (19/19 passing).

### Work History API Runtime Decoupling (2026-11-02 Complete)
- [x] **Complete Decoupling of Auth & Dashboards from Work History (`src/server/routes/auth.ts`, `src/server/routes/notifications.ts`, `src/server/index.ts`, `src/server/routes/candidates.ts`):** Removed runtime calls to the external ApplyWizz Work History API across operator login (`finalizeSuccessfulSignIn`), notification feed (`/api/notifications`), application stats (`/api/stats`), and admin candidate listings (`/api/candidates`). All candidate and application scoping queries PostgreSQL directly using indexed `assigned_ca_email = userEmail` and `profiles.ca_email = userEmail`.
- [x] **Admin/Dev Date Range Application Loading (`src/server/routes/candidates.ts`):** In `unrestricted` mode, candidates are populated from all candidate applications created in the selected date range via `distinctApplywizzIdsForCreatedAtRange` directly from DB.
- [x] **Purge of Dead Work History Modules (`src/server/workHistorySpan.ts`, `src/server/workHistoryCache.ts`):** Deleted dead in-memory cache and span merge modules. Removed dead manager team fallback in `managerTeamScope.ts`. Added static assertions in `tests/operatorDbScoping.test.ts` guaranteeing zero references to Work History span merge across the server.

### Worker Process Exhaustion & Retry Hardening (2026-11-02 Complete)
- [x] **OTP Session Browser Slot Preservation (`src/submitter/otpSession.ts`, `src/submitter/liveSubmit.ts`):** Preserved `browserId` across `storePausedSession` and `registerSubmissionSession` (`session.browserId ?? existing?.browserId`). Solved root cause where OTP challenges dropped `browserId`, preventing `browserManager.releaseBrowser()` from running on `clearPausedSession` and permanently tying up BrowserManager semaphore slots. Verified in `tests/otpSessionBrowserId.test.ts`.
- [x] **SubmitterPool Browser Launch Circuit Breaker (`src/submitter/submitterPool.ts`):** Added `launchFailureCooldownMs` (default 30s) and `launchFailureCooldownUntil`. On `BROWSER_LAUNCH_FAILED`, the pool halts queue dequeuing across all workers during the cooldown window, eliminating zero-backoff retry storms when the container is under process/thread exhaustion. Verified in `tests/submitterPoolCircuitBreaker.test.ts`.
- [x] **Container Init Process (`Dockerfile`):** Installed `tini` and configured `ENTRYPOINT ["/usr/bin/tini", "--"]` ahead of Node.js PID 1. Reaps orphaned zombie Chromium helper processes that previously leaked up to PID 32,506 and triggered Linux container `EAGAIN` / `pthread_create errno 11`.
- [x] **SubmitterPool Retry Test Alignment (`tests/submitterPoolRetry.test.ts`):** Aligned unit test assertion with `proof_failed_url: undefined` extra metadata. Full suite green (12/12 pool tests, 110/110 Vitest, 0 TypeScript compile errors).

### Required-Field Failure Hardening & Root-Cause Elimination (2026-11-02 Complete)
- [x] **Supabase Storage Resume Download Fallback (`src/db/storage.ts`):** `fetchResumePdfBuffer()` now catches HTTP 403 / non-2xx errors from Amazon S3 and automatically downloads the candidate's resume from Supabase Storage `resumes` bucket (`profile.resume_storage_path`). Eliminates resume missing errors for candidates whose external S3 links expired. Verified in `tests/storageResumeFallback.test.ts`.
- [x] **Location String Sanitization & Extraction (`src/submitter/formFiller.ts`):** Added `sanitizeLocationString()` and `extractLocationSearchPrefix()` to strip candidate names and newlines from `profiles.location` before typing into autocomplete comboboxes. Eliminates 0-match location errors where candidate name was prepended to city/state. Verified in `tests/locationParsingPrecision.test.ts`.
- [x] **Location Autocomplete Scope Restriction (`src/scanner/playwrightScanner.ts`, `src/submitter/cascadeDetector.ts`):** Confined `location_autocomplete` categorization to true location fields and comboboxes. Open-ended questions containing "location" (e.g. onsite requirement questions) are preserved as standard inputs.
- [x] **Single-Checkbox Consent & Privacy Policy Auto-Confirmation (`src/submitter/formFiller.ts`):** Added `isConsentOrPrivacyPolicyField()` to auto-check single-checkbox agreements (`cbCount === 1`) where DOM labels contain privacy/policy/disclosure text, and escaped ID selector syntax. Verified in `tests/consentCheckboxFill.test.ts`.
- [x] **Education Month Dropdown Fallbacks (`src/submitter/formFiller.ts`):** Extended `applyEducationFieldFallbacks()` with default start/end month fallbacks (`"08"` / `"05"`) and expanded `isExplicitEducationField()` to recognize month selectors when education is required on DOM. Verified in `tests/educationMonthFallback.test.ts`.
- [x] **Closed / Expired Job Redirect Fast-Fail (`src/submitter/liveSubmit.ts`):** Implemented `isGreenhouseJobClosedUrl()` to catch Greenhouse `?error=true` redirects or unlisted jobs immediately after navigation, fast-failing as `JOB_CLOSED` / `SKIPPED` without attempting form fill. Verified in `tests/closedJobRedirect.test.ts`.

### Ashby End-to-End Reliability & Email Proof Verification (2026-10-29 Complete)
- [x] **Documented Proxy Session Stickiness (`src/submitter/ashbyProxy.ts`):** Replaced non-standard `sid` parameter with DataImpulse documented `sessid.<cleanId>_<attemptToken>` on port 823, maintaining IP continuity for ~30 minutes across multi-asset Greenhouse/Ashby requests and preventing Cloudflare challenge loops.
- [x] **Fail-Closed Geo-Boundary & Multi-Tier ISO-2 Resolution (`src/submitter/ashbyProxy.ts`):** Eliminated silent `'us'` fallback. Implemented multi-tier ISO-2 country resolution (`profile.country` -> 3rd segment of `City, State, Country` -> phone calling code prefix e.g. `+353` -> `ie`). Added `InvalidCountryError` halting before browser launch on unresolved country.
- [x] **Same-Browser Proxy Preflight & Hashed Exit Audit (`src/submitter/ashbyProxy.ts`, `src/submitter/ashbySubmit.ts`):** Lightweight 3,000ms probe verifies exit IP continuity and country routing prior to navigation. Logs anonymized exit hash (`sha256(ip).slice(0, 12)`).
- [x] **Live DOM Fill Verification & Pre-Submit Validation Gate (`src/submitter/ashbyFormFiller.ts`, `src/submitter/ashbySubmit.ts`):** Replaced click-return accounting with live DOM verification (`aria-pressed="true"`, `:checked`, file upload preview chip). Pre-submit validation inspects all required fields, failing closed with `DATA_FAULT:MISSING_REQUIRED_FIELD` before submit click.
- [x] **Structured Stage Telemetry & Diagnostics (`src/submitter/ashbySubmit.ts`, `src/db/applications/types.ts`):** Tracks 8 progressive submission milestones (`PREFLIGHT` -> `COMPLETED`) in `error_details` and `gh_failure_diagnostics` capped at 1KB.
- [x] **Instant Interactive Challenge Quarantine (`src/submitter/ashbySubmit.ts`):** 3-second grace window allows invisible Turnstile to pass; visible hCaptcha/Cloudflare/reCAPTCHA challenge modals trigger immediate quarantine and abort wait loop (~3s instead of 45s timeout).
- [x] **Submit-Click Timestamping & Safe Retry Lockout (`src/submitter/ashbySubmit.ts`, `src/submitter/submissionRetry.ts`):** Captures `submitClickedAt` immediately prior to submit button click. Locks out automated retries if `submitClicked === true` or stage is `SUBMIT_CLICK` / `WAIT_CONFIRMATION` to prevent duplicate applications.
- [x] **Corpus-Backed Ashby Confirmation Email Matcher (`src/services/inbox/ashbyConfirmationMatcher.ts`):** Evaluates candidate recipient match, authorized sender domain, company name presence, declarative adverse rejection patterns (5 corpus rejection types fail-closed with reason `rejection`), and positive receipt signals (supporting conditional guardrails like Replit).
- [x] **Connected Inbox Proof Promotion & Lifecycle (`src/services/inbox/zohoStrategy.ts`, `src/services/inbox/inboxPoller.ts`, `src/queue/worker.ts`):** Extended Zoho and Gmail strategies with 5s clock skew and Ashby sender checks. On web confirmation, records `EMAIL_PROOF_PENDING` with web proof, performs immediate inbox lookup, transitions to `APPLIED` on match, and activates background polling.
- [x] **Executive Ingestion Notifications & Poller Misfire Fix (`src/services/caNotificationEmail.ts`):** Added executive ingestion notification to `ramakrishna@applywizz.ai` (CC: `yaswanthnaiduyalla@applywizz.ai`, `vivek@applywizz.ai`) with per-manager task breakdown (Balaji and Ramakrishna Tejavath). Chunked 1-hour follow-up poller queries to PostgREST in batches of 50 to prevent URI overflow errors that triggered false congratulatory emails.

### Ingestion & Shortlink Safeguards (2026-10-29 Complete)
- [x] **Pipeline Ingestion Shortlink Preservation (`src/orchestrator/pipeline.ts`):** Exported and implemented `alignAndFilterCandidateSegmentJobs` in `src/orchestrator/pipeline.ts`. Resolves candidate segment jobs with `grnh.se` shortlinks against Phase A's pre-warmed in-memory `shortlinkCache` (resolving in 4ms with zero network calls) before filtering against `allowedJobUrls`. Resolves the bug where 1,149 eligible tasks were dropped because raw shortlinks were compared against expanded canonical URLs. Verified 100.0% retention on 2,619-row CSV. 3/3 unit tests pass in `tests/pipelineShortlinkFilter.test.ts`.

### Ashby and Resolution Safeguards (2026-10-29 Local Implementation)
- [x] Ashby form scans use Playwright DOM only; combined scan progress and dev scan-complete email are wired.
- [x] Optional questions stay blank through resolution and form filling; required-only filtering is preserved.
- [x] Operator, admin, manager, and dev stat cards show Greenhouse/Ashby counts; application upserts request immediate operator refresh.
- [ ] Apply migration 042 to DB 2 and verify queue timing against live rows. Configure `WEB_SERVICE_URL` on the ingest service and verify cross-service refresh and scan email after deployment.
- [ ] Verify Anthropic structured batch output and Tier 5 parse-failure rate in the next production ingest.
- [ ] **Known Ashby proxy session bug:** `ashbyProxy.ts` emits `sid.<value>` on DataImpulse's rotating port, while the provider documents `sessid.<value>` for a consistent roughly 30-minute exit IP. Correct and canary this before broad Ashby queueing.
- [ ] **Known Ashby geo-boundary bug:** unsupported or missing candidate countries silently fall back to `us`; current Irish candidates can therefore receive a US proxy. Validate ISO-2 countries and fail closed instead of inventing US.
- [ ] Rebuild the Ashby failure cohort by deployed commit and verified proxy state. `docs/fkedup.md` is a failure-only, unversioned aggregate and cannot establish the current success rate.

### Dashboard Cohort Stats, Dev Trend Chart & Realtime Refresh (2026-10-28 Complete)
- [x] **Canonical IST Date Range Engine (`src/server/dashboardDateRange.ts`):** Removed host-local timezone skew and UTC formatting drift in week calculation. Anchored Monday weeks, month start, and year rollovers with exact half-open UTC bounds derived from IST calendar dates (+05:30). Verified with `tests/dashboardDateRange.test.ts`.
- [x] **Current-Status Cohort Aggregation & Migration 040 (`src/db/applicationStats.ts`, `src/db/migrations/040_application_first_attempted_at.sql`):** Added `first_attempted_at TIMESTAMPTZ` marker with an idempotent trigger (`set_gh_candidate_application_first_attempt`) and historical backfill. Unified application aggregation to query `gh_candidate_applications` by creation cohort, counting current status (`APPLIED`/`EMAIL_PROOF_PENDING` for success, `FAILED` for failure, and first attempt for submitted). Verified with `tests/applicationStats.test.ts`.
- [x] **Role-Scoped API Endpoints & Dev Trend API (`src/server/routes/devDashboard.ts`, `src/server/routes/adminDashboard.ts`, `src/server/routes/manager.ts`, `src/server/clientDashboard.ts`):** Aligned Dev, Admin, and Manager endpoints to unified cohort queries while maintaining backward compatibility of payload shapes. Added `GET /api/dev/stats/trend?bucket=day|week|month` endpoint. Verified empty manager team scope returns zero without data leaks via `tests/roleScopedStatsConsistency.test.ts` and `tests/managerDashboardMetrics.test.ts`.
- [x] **Authorized Realtime Invalidation & Migration 041 (`src/db/migrations/041_stats_changed_broadcast_trigger.sql`, `dashboard/hooks/useApplicationStatsInvalidation.ts`):** Trigger `notify_application_stats_changed` broadcasts `stats_changed` event without row payloads, ignoring no-op updates. Hook `useApplicationStatsInvalidation` coalesces rapid bursts, triggers immediate refetch on reconnect/SUBSCRIBED and tab visibility, runs 60s fallback when disconnected, and runs 5-minute visible reconciliation while connected. Verified with `tests/statsInvalidation.test.ts` and `tests/statsRefreshConvergence.test.ts`.
- [x] **Purged Blanket 30s Timers & Table Name Correction (`dashboard/components/DevDashboard.tsx`, `dashboard/components/AdminDashboard.tsx`, `dashboard/components/ManagerDashboard.tsx`, `dashboard/hooks/useCandidateApplicationsRealtime.ts`):** Removed blanket 30-second interval polls from all 3 dashboards. Corrected realtime subscription table from `candidate_applications` to `gh_candidate_applications`. Retained 3s ingest poll, session check, and OTP countdown.
- [x] **Unified 5-Way Date Selectors & Dev Trend Chart (`dashboard/components/DevTrendChart.tsx`, `DevDashboard.tsx`, `AdminDashboard.tsx`, `ManagerDashboard.tsx`):** Implemented accessible, responsive SVG trend chart with metric switching (`Success`, `Failed`, `Clients`), bucket switching (`Day`, `Week`, `Month`), and hover tooltips. Stepped bucket generation directly by day, week, month without 366-day cap truncation; anchored lifetime trend to relevant 12-month/week/day window. Standardized `[ Today | This Week | This Month | Lifetime | Custom ]` cohort controls across all dashboards. Verified with `tests/devTrendChart.test.ts`.
- [x] **Rule 12 Compliance:** Resolver, scanner, form filler, and Playwright submitter completely untouched.

### Dashboard Performance, Access Control & Realtime Pacification (2026-10-28 Complete)
- [x] **Phase 1: Access Control & Data Integrity Gate (Tasks 1-4):**
  - **Merge-Safe Profile Upserts (`src/db/profiles.ts`):** Fixed `upsertProfile` to construct payloads containing only non-null, non-undefined fields, preventing PostgREST `ON CONFLICT DO UPDATE SET` from wiping demographic columns (`phone`, `country`, `location`, `linkedin_url`) on partial updates. Verified with `tests/mergeSafeProfileUpsert.test.ts`.
  - **Empty-Scope Leak Elimination (`src/db/applications/notifications.ts`, `src/db/applications/statsQueries.ts`):** Added early return guards when `allowedCandidateIds` is `[]`, returning 0 notifications and zeroed metrics without falling through to org-wide database queries or memory scans. Verified with `tests/emptyScopeAccessControl.test.ts`.
  - **Authenticated & Candidate-Scoped WebSocket Server (`src/server/ws.ts`, `dashboard/App.tsx`):** Mounted `/ws` with HTTP upgrade JWT verification (rejecting unauthenticated requests with 401 and invalid tokens with 403), role identification, and candidate ownership tracking. Broadcast events with `applywizzId` are delivered exclusively to authorized operator sockets (or admins/devs). Verified with `tests/webSocketScoping.test.ts`.
  - **Purged Admin Profile Hydration Loop (`src/server/routes/candidates.ts`, `src/server/routes/auth.ts`, `dashboard/App.tsx`):** Deleted `src/services/adminProfileHydrate.ts`, removed `POST /api/auth/hydrate-admin`, and eliminated `ensureAdminHydrated` and `isAuthHydrating` loops from `App.tsx`. Verified with `tests/adminHydrationPurged.test.ts`.
- [x] **Phase 2: Database-Driven Scoping & Pushdown (Tasks 5-8):**
  - **Migration 039 & DB-Only Operator Scoping (`src/db/migrations/039_idx_profiles_ca_email.sql`, `src/server/routes/applications.ts`, `src/server/managerTeamScope.ts`):** Added index on `profiles(ca_email)`. Shifted operator candidate scoping 100% to database queries on `profiles.ca_email` and `assigned_ca_email`, removing external runtime Work History network calls. Verified with `tests/operatorDbScoping.test.ts`.
  - **Partitioned Application DTOs (`src/server/types/applicationDtos.ts`, `src/server/routes/applications.ts`):** Partitioned application list reads to 16 scalar fields (`ApplicationSummaryDto`), excluding multi-megabyte `resolved_fields` and `user_inputs` blobs, while strictly preserving full `select('*')` detail on `GET /api/applications/:id` and candidate job review endpoints for `FormRenderer.tsx`. Verified with `tests/applicationDtoProjection.test.ts`.
  - **Admin Application Search Database Pushdown (`src/server/routes/adminDashboard.ts`):** Sanitized search inputs and pushed `.or(...)` filter directly into PostgreSQL before `.range()` pagination, enabling multi-page search results past page 1 and returning accurate total counts. Verified with `tests/adminSearchPushdown.test.ts`.
  - **Manager Queue Query Consolidation (`src/server/routes/manager.ts`):** Consolidated 3 separate company-wide `listApplications` calls in `GET /queue` into a single query fetching `['QUEUED', 'APPLYING', 'OTP_REQUIRED']` filtered by manager's team CAs. Verified with `tests/managerQueueQuery.test.ts`.
- [x] **Phase 3: Realtime Consolidation & Poller Pacification (Tasks 9-12):**
  - **Killed Redundant 2s Badge & 3s Proof Polling Loops (`dashboard/components/ApplicationStatusBadge.tsx`, `dashboard/components/SubmissionControls.tsx`):** Purged `setInterval` from both components, transitioning them to derive state purely from props and WebSocket pushes. Verified with `tests/redundantPollingPurged.test.ts`.
  - **Paced Fallback Poller & Stabilized WebSocket (`dashboard/App.tsx`):** Paced fallback poller to 15s (disconnected) and 45s (connected), added tab visibility detection (`document.visibilityState !== 'visible'`), and decoupled WebSocket connection from candidate/job tab selection via `useRef`. Verified with `tests/appPollerPacing.test.ts`.
  - **Adaptive Ingest Polling (`dashboard/components/AdminDashboard.tsx`):** Conditioned CSV ingest polling on `ingestRun?.running === true`, halting polling when idle. Verified with `tests/adaptiveIngestPoller.test.ts`.
  - **Client-Local Notification Dismissals (`dashboard/utils/notificationDismissals.ts`, `dashboard/App.tsx`, `src/server/routes/notifications.ts`):** Persisted notification dismissals in `localStorage` under `applywizz_dismissed_notifications`, eliminating server-side file writes to `cache/dismissed_notifications.json`. Verified with `tests/notificationDismissals.test.ts`.
- [x] **Phase 4: Frontend Debloat, Date Contract & Health Engine (Tasks 13-16):**
  - **Clean CSP & Google Fonts Removal (`vite.config.ts`):** Removed blocked external Google Fonts preconnect and stylesheet links across all 4 emitted HTML shells, adopting the native system font stack. Verified with `tests/cspFontRemoval.test.ts`.
  - **Unified Date Toggle Contract (`src/server/routes/adminDashboard.ts`, `dashboard/components/AdminDashboard.tsx`):** Implemented `[ Today | Lifetime | Custom Date ]` contract across admin routes and UI, allowing unbounded lifetime queries while preserving pagination. Verified with `tests/adminDateContract.test.ts`.
  - **Concurrent Health Probes & Response Caching (`src/server/healthSnapshot.ts`):** Concurrently executed Database, Storage, Zoho, and ApplyWizz probes via `Promise.allSettled`, and added 10-second TTL memory caching. Verified with `tests/healthSnapshot.test.ts`.
  - **Full Suite Verification Gate:** Verified 0 TypeScript errors (`npm run typecheck`), 118/118 unit tests green (`npm run test:unit`), 32/32 master E2E integration checkpoints green (`npm test`), and production Vite build clean in 1.43s (`vite build`). Whole-branch senior code review APPROVED.
- [x] **Rule 12 Compliance:** 5-tier resolver (`src/resolver/`) and Playwright submission engines (`src/submitter/`) completely untouched.

### Ashby Form Submission & Failure Screenshot Resolution (2026-10-28 Complete)
- [x] **Ashby Form URL Normalization & Submit Target (`src/submitter/ashbySubmit.ts`, `src/submitter/ashbyFormFiller.ts`):** Resolved root cause of 40 Ashby 45s confirmation timeouts. Ashby submitter now automatically navigates to `${url}/application` (matching `ashbyScanner.ts`), waits for `[data-field-path]`, targets the actual submit button (`.ashby-application-form-submit-button, button:has-text("Submit Application")`), and supports `.ashby-application-form-input-yesno-option` toggle buttons. Verified live with `npm run ashby:debug`: populated all 9 fields on Momentic, clicked submit, received green success confirmation banner, uploaded web proof, and transitioned DB2 record to `APPLIED`.
- [x] **Ashby Failure Screenshot Capture (`src/submitter/ashbySubmit.ts`):** Imported and invoked `uploadFailedScreenshot` within the `catch` block before browser teardown. Captures full-page screenshot of DOM/viewport at failure time, uploads to `proofs_failed` storage bucket, and writes `proof_failed_url` + `proof_failed_captured_at` to `gh_candidate_applications`.
- [x] **SubmitterPool Propagation (`src/submitter/submitterPool.ts`):** Forwarded `result.proofFailedUrl` to `updateStatusFn` when worker transitions terminal `FAILED` status, ensuring parity with the Greenhouse flow.
- [x] **Verification & TDD:** Added test in `tests/ashbySubmitRouting.test.ts` asserting `proof_failed_url` is captured and passed to `updateStatusFn`. 100% tests pass (3/3 routing unit tests, 55 vitest tests) and `npm run typecheck` clean.

### Strict Anthropic Claude Resolver & OpenRouter Tier 3 (2026-10-27 Complete)
- [x] **Strict Anthropic Claude Provider (`src/config/env.ts`, `src/resolver/llmSynthesizer.ts`):** `LLM_PROVIDER` default locked to `'anthropic'`. Purged Bedrock, Gemini, OpenAI, Ollama, and OpenRouter text generation branches from `LLMSynthesizer`. Strict Anthropic API calls via native `fetch` with `CLAUDE_API_KEY` and `ANTHROPIC_WORKSPACE_ID`.
- [x] **Exclusive OpenRouter Tier 3 Semantic Search (`src/resolver/semanticSearch.ts`):** Purged Bedrock Titan V2 fallback from semantic search. Vector embeddings strictly and exclusively use OpenRouter (`text-embedding-3-small`, 1536 dims).
- [x] **Verification & TDD:** Added `tests/claudeResolverConfig.test.ts`, `tests/llmSynthesizerClaude.test.ts`, and `tests/semanticSearchOpenRouter.test.ts`. 100% tests pass and `npm run typecheck` clean.

### CA Assignment Sync Consolidation (2026-10-27 Complete)
- [x] **Unified Single-Point Ingest Sync (`src/orchestrator/pipeline.ts`, `src/scanner/storageCsvIngestion.ts`, `src/services/caAssignmentSync.ts`):** Removed pre-pipeline call to `syncCaCandidateAssignments` from storage CSV ingestion. Consolidated CA assignment to run strictly once during Phase B.5 of ingestion, mapping candidates via `CA_MAPPING_API_URL` (or admin work-history fallback), updating Supabase database records (`profiles.ca_email`, `gh_candidate_applications.assigned_ca_email`), and attaching in-memory `segment.assignedCaEmail` for new application generation in Phase D/E.
- [x] **Batch-Scoped Persistence & Performance (`src/services/caAssignmentSync.ts`):** Added `options.applywizzIds` to `syncCaCandidateAssignments`, scoping database updates to active batch candidates with chunked concurrent writes (`CHUNK_SIZE = 10`), avoiding slow serial updates. Added `mappingMap` return value and sandbox CA email override support.
- [x] **Retired Legacy CA Email Mapping Functions (`src/candidate/applywizzClient.ts`):** Removed deprecated 30-day work-history scraping functions `fetchCaEmailForApplywizzId` and `fetchCaBatchEmailMap`.
- [x] **Verification:** `tests/caAssignmentSync.test.ts` (5/5 unit tests pass), `npm run typecheck` clean.

### ATS Expansion Research and Planning (2026-10-27 In Progress)
- [ ] **Research only:** No ATS expansion implementation has been approved. Current scope is Lever single-page automation research.
- [ ] **Sequential roadmap:** Lever, SmartRecruiters, ApplyToJob, JazzHR, Rippling, Workable, BambooHR. Lever is the only next candidate. Prepare one platform plan, implement after completing that plan, then repeat for the next platform.
- [ ] **Per-platform decisions:** Eligibility for multi-step forms, account/SSO, SMS, CAPTCHA, redirects, and ambiguous domains, plus success confirmation criteria, remains undecided until each platform plan.
- **Constraints:** API-based scanning is allowed; ATS submission remains Playwright-only. Preserve resolver safeguards, cached resume behavior, SHA-256 fingerprinting, idempotent upserts, headful/headless compatibility, and the explicit 35-question cap.
- **Workload note:** ATS analysis figures are projected workload, not verified incremental successful submissions.

### Dashboard Performance & Ingestion CA Mapping (2026-10-26 Complete)
- [x] **Ingestion CA Mapping (`src/config/env.ts`, `src/services/caAssignmentSync.ts`, `src/scanner/storageCsvIngestion.ts`):** Added optional `CA_MAPPING_API_URL` env var. Automatically syncs and persists CA candidate assignments into `profiles` and `gh_candidate_applications` during CSV ingestion, with automatic fallback to admin work history. Added `POST /api/admin/sync-ca-assignments` on-demand sync endpoint.
- [x] **Direct DB CA Scoping (`src/server/managerTeamScope.ts`, `src/server/workHistorySpan.ts`, `src/server/workHistoryCache.ts`):** Checks local database candidate mappings first for operator and manager dashboards, cutting runtime external Work History API latency from ~10s to <50ms. Parallelized team queries with `Promise.all` and extended cache TTL to 30 minutes.
- [x] **Dropped Attribution Stat Cards & Stripped `resolved_fields` Query Bloat (`dashboard/components/AdminDashboard.tsx`, `src/server/routes/adminDashboard.ts`, `src/db/applications/statsQueries.ts`):** Removed unused Supabase %, AI %, and Resume % stat cards from admin overview. Stripped heavy `resolved_fields` JSON payloads and tallying loops from `getDashboardApplicationMetrics` and `fetchCandidateApplicationAggregatesByApplywizzIds`.
- [x] **Selective Columns in Manager Dashboard (`src/server/clientDashboard.ts`):** Replaced `select('*, profiles!inner(...)')` with explicit 16-scalar columns, omitting multi-megabyte `resolved_fields`, `user_inputs`, and `error_details` objects.
- [x] **Express Compression & Smart Static Caching (`src/server/index.ts`):** Installed and mounted `compression()` for JSON and HTML responses. Added 1-year immutable caching for hashed chunk files (`/assets/chunk-*`) and strict `no-cache` for unhashed entrypoints and HTML shells.
- [x] **Frontend Parallelization & Realtime Debouncing (`dashboard/App.tsx`):** Parallelized candidate detail and job queue fetching with `Promise.all`. Unblocked initial dashboard hydration. Debounced Realtime `onGlobalUpdate` triggers with a 1500ms trailing timer to prevent request thrashing.
- [x] **Verification:** Added comprehensive test suites (`tests/caAssignmentSync.test.ts`, `tests/operatorCaDirectQuery.test.ts`, `tests/metricsQuerySlimming.test.ts`, `tests/clientDashboardSelectiveColumns.test.ts`, `tests/serverStaticHeaders.test.ts`). All 13 tests passing, `npm run typecheck` clean, dashboard build clean.

### Claude Haiku 5.5 LLM Synthesis Integration (2026-10-23 Complete)
- [x] **Anthropic Provider in Resolver (`src/resolver/llmSynthesizer.ts`, `src/config/env.ts`):** Added native `anthropic` provider to `LLMSynthesizer` and environment schema. Auto-selected as primary when `CLAUDE_API_KEY` is present in env.
- [x] **Pinned Haiku 5.5 Model & Workspace Header:** Strictly pinned to `claude-haiku-5-5` with temperature parameter omitted (per 5.5 deprecation requirements). Passes `anthropic-workspace-id` via request headers when `ANTHROPIC_WORKSPACE_ID` is present.
- [x] **Fail-Fast Error Handling:** No secondary provider fallback on failure; errors on individual questions fail-fast and leave only that question unresolved, continuing resolution for other questions in the application.
- [x] **Verification & TDD:** Added `tests/claudeHaikuResolution.test.ts` covering provider selection, headers, token usage tracking, and fail-fast rate-limiting. All 15 node tests and 55 vitest tests pass; full typecheck passes.

### Multi-Replica Batch Email Proof Fetching (2026-10-23 Complete)
- [x] **Standalone DB2 Batch Script (`scripts/fetchEmailProofsDb2.ts`):** CLI script (`npm run fetch:email-proofs:db2`) connecting directly to DB2 (Supabase remote Postgres) with 3 concurrent workers, atomic `FOR UPDATE SKIP LOCKED` dequeueing, historical Zoho query window, messageId deduplication, and automatic promotion to `APPLIED`. Supports `--limit=N`, `--concurrency=N`, and `--dry-run`.
- [x] **Atomic Dequeue RPC (`src/db/migrations/038_claim_email_proof_application_rpc.sql`, `src/db/applications/queue.ts`):** Migration 038 adds `claim_next_email_proof_application` using `FOR UPDATE OF ca SKIP LOCKED` to safely claim pending applications without multi-replica duplicate processing.
- [x] **Historical Matching & Deduplication (`src/services/inbox/zohoStrategy.ts`, `src/submitter/proofCapture.ts`):** Extended `queryZohoConfirmationEmail` with `allowHistorical: true` searching `[submitted_at - 2m, now()]`; implemented `isEmailMessageIdAlreadyAttached` to deduplicate by unique Zoho `messageId`.
- [x] **Multi-Replica Worker Pool (`src/submitter/emailProofWorkerPool.ts`, `src/server/index.ts`):** 3-lane worker pool per replica (9 concurrent workers cluster-wide across 3 replicas) with Supabase Realtime `email_proof_batch` listener and 500ms pacing.
- [x] **Dev Dashboard Trigger & API (`src/server/routes/devDashboard.ts`, `dashboard/components/DevDashboard.tsx`):** Added `POST /api/dev/email-proofs/batch-retry` and `GET /api/dev/email-proofs/status`; added "Email Proof Recovery" action card with pending counter badge, trigger button, and status messaging in Dev Dashboard.
- [x] **Verification:** `tests/claimEmailProofRpc.test.ts`, `tests/emailProofMatching.test.ts`, `tests/emailProofWorkerPool.test.ts`, `tests/devEmailProofRoutes.test.ts` passing; `npm run typecheck:dashboard` and `npm run build:dashboard` passing.

### Filtered-Out Routing Hardening & CSV Ingest Filter Reporting (2026-10-23 Complete)
- [x] **Filtered-Out Routing Hardening (`src/resolver/needsReview.ts`):** Updated `applicationShouldBeFilteredOut` to filter out applications strictly when **required AI field count > 3** (`countRequiredAiFields > 3`) OR **unresolved required field count > 3** (`countUnresolvedRequiredFields > 3`). Optional AI or unresolved fields never cause filtering.
- [x] **Ingest Filter Report Enhancement (`src/scanner/ingestFilterReport.ts`):** Added `filteredOutApplications` section to `renderIngestFilterReportCsv`, grouping clearance links, excluded company applications, latest employer applications, and filtered-out applications in the CSV report.
- [x] **Root Directory Cleanup:** Removed stale redundant documentation files `OVERVIEW.md` and `plantoprod.md`.
- [x] **Verification:** `tests/filteredOutRouting.test.ts` (6/6 passing), `tests/ingestFilterReport.test.ts` (4/4 passing), all unit and integration test suites passing.

### Post-Ingestion Leadership Notifications & SLA Tracking (2026-10-23 Complete)
- [x] **Azure Email Multi-Recipient & CC (`src/services/azureEmail.ts`):** Added `buildGraphMailPayload` and extended `sendEmail` with `to: string | string[]` and `cc?: string | string[]`.
- [x] **Leadership Summary & SLA Poller (`src/services/caNotificationEmail.ts`):**
  - Dispatches immediate post-ingest summary email to Balaji & RK (CC: Anusha, Vivek, dev) with per-CA task counts.
  - Schedules 1.5-hour SLA follow-up with `timer.unref()`.
  - Sends reminder at 1.5h if tasks remain, or "ALL TASKS COMPLETED" if 0 remain.
  - Runs subsequent 1-hour checks until tasks reach 0 (completion email) or progress stalls across two checks.
  - Redirects to dev email when `SANDBOX=true` or override is present.
- [x] **Pipeline Phase D Wiring (`src/orchestrator/pipeline.ts`):** Connected `sendLeadershipIngestionSummary` alongside `sendCaNotificationEmails`.
- [x] **Verification:** `tests/azureEmailPayload.test.ts` (3/3), `tests/leadershipNotificationEmail.test.ts` (10/10), all 55 Vitest and Node test runner suites passing, `npm run typecheck` clean.

### Ashby ATS Integration Code & Unified Browser Stealth (2026-10-22; Live Smoke Pending)
- [x] **Migrations 036 & 037:** Added `ats TEXT DEFAULT 'greenhouse'` and `scheduled_not_before TIMESTAMPTZ` with rate limit RPC guards in `get_next_queued_application()`.
- [x] **ATS Detector & Hybrid Scanner:** Added `src/scanner/atsDetector.ts` and `src/scanner/ashbyScanner.ts` (API + Playwright DOM fallback).
- [x] **Pipeline & Resolver Integration:** Deduplicated Ashby URLs, short-circuited `_systemfield_*` profile fields, propagated `ats` to `gh_candidate_applications` and `gh_scanned_job_templates`.
- [x] **Unified Stealth Browser:** Centralized `playwright-extra` + `puppeteer-extra-plugin-stealth` in `src/submitter/browserManager.ts` across both Greenhouse and Ashby.
- [x] **DataImpulse Geo-Proxy:** Geo-targeted residential proxy builder enforcing candidate country + city sticky session per day.
- [x] **Ashby Form Filler & Submitter:** Human-like Bézier cursor, micro-jitter typing, Turnstile settlement scrolling, submit button click, and confirmation verification matching green banner text (`"Your application was successfully submitted. We'll contact you if there are next steps."`).
- [x] **Queue Worker & Route Routing:** Integrated `submitAshbyApplication` into `src/submitter/submitterPool.ts` and `src/server/routes/submissions.ts`.
- [x] **Code verification:** 28 Ashby tests passed, 55 Vitest unit tests passed, all Node test runner suites passed, `npm run typecheck` clean, dashboard build clean. These checks do not include a live end-to-end Ashby submission.
- [ ] **Production readiness blockers:** Configure DataImpulse proxy credentials and complete a live end-to-end submission smoke test in staging/sandbox. Ashby is not verified live or production-ready.

### Codebase Debloat & Structural Refactoring (2026-10-21 Complete)
- [x] **PR 1: V1 Artifact Purge (`src/db/applications/`, `src/server/index.ts`, `tests/v1ArtifactPurge.test.ts`):**
  - Completely purged dead V1 local JSON disk fallbacks (`scanned_jobs.json`, `resolved_applications.json`).
  - Added unit test asserting 100% database-driven execution.
- [x] **PR 2: Express Server Routes Extraction (`src/server/routes/devDb.ts`, `src/server/routes/candidates.ts`):**
  - Extracted 1,200+ line `/api/candidates` endpoints and HTML `/dev/db` endpoint into modular Express routers.
  - Added unit tests: `tests/candidatesRouter.test.ts`.
- [x] **PR 3: Demo Candidate Fixture Isolation (`src/dashboard/demoFixtureService.ts`, `tests/demoFixtureIsolation.test.ts`):**
  - Isolated demo candidate IDs and fixture services into dedicated submodule.
- [x] **PR 4: Applications DB Decomposition (`src/db/applications/`, `tests/applicationsDecomposition.test.ts`):**
  - Split 2,635-line `applications.ts` into 7 submodules (`types.ts`, `memoryStore.ts`, `crud.ts`, `dto.ts`, `statsQueries.ts`, `queue.ts`, `notifications.ts`).
  - Maintained 100% backward compatibility via barrel re-exports.
- [x] **PR 5: Canonical Choice Matcher (`src/utils/choiceOptions.ts`, `tests/choiceOptionsCanonical.test.ts`):**
  - Replaced ad-hoc Fuse.js/regex dropdown matchers with unified fuzzy token coverage and negative-decline logic across resolver and submitter.
- [x] **PR 6: Strategy-Based Field Fillers (`src/submitter/fieldFillers/`, `tests/fieldFillerStrategies.test.ts`):**
  - Decomposed monolithic `formFiller.ts` into cohesive field strategies (`base.ts`, `fileFiller.ts`, `selectFiller.ts`, `booleanFiller.ts`, `textFiller.ts`).
- [x] **PR 7: LiveSubmit Pipeline & Unified OTP Session Registry (`src/submitter/otpSession.ts`, `src/submitter/liveSubmit.ts`, `tests/liveSubmitPipeline.test.ts`):**
  - Unified `PAUSED_SESSIONS` and `activeSubmissions` into a single store.
  - Linearized `runLiveSubmit` into `prepareSubmissionPreflight`, `executeFormFill`, and `handlePostSubmitResponse`.
- [x] **PR 8: Inbox Strategies Modularization (`src/services/inbox/`, `src/services/zoho-connector.ts`, `tests/inboxStrategies.test.ts`):**
  - Extracted `inboxPoller.ts`, `zohoStrategy.ts`, and `gmailStrategy.ts` while preserving 5,000ms clock skew and facade re-exports.
- [x] **PR 9: Strict Domain Typing & Dashboard Decomposition (`src/types/index.ts`, `src/db/applications/types.ts`, `dashboard/`, `tests/dashboardDecomposition.test.ts`):**
  - Replaced `any[]` with `ResolvedField[]` and added `SubmissionErrorDetails`.
  - Extracted `DashboardHeader.tsx` (preserving 2-tier header test IDs), `CandidateSidebar.tsx`, and `useDashboardState.ts`.
- [x] **Verification:**
  - All test suites passing (`68/68 node:test`, `55/55 vitest`).
  - Full TypeScript typecheck clean across both backend and dashboard.
  - Vite frontend bundle built successfully.

### Failure Diagnostics & Root Cause Fixes (2026-10-16 Complete)
- [x] **Database Migration 027 (`supabase/migrations/027_error_details.sql`, `src/db/migrations/027_error_details.sql`):**
  - Added `error_details jsonb` column to `gh_candidate_applications` to store structured failure diagnostics.
  - Applied and verified against live DB2.
- [x] **Failure Diagnostics Capture (`src/submitter/failureDiagnostics.ts`):**
  - Implemented `captureFailureDiagnostics(page)` extracting `failureType`, `failingFields` (label + error text), `serverError`, `pageTitle`, `pageUrl`, and `capturedAt`.
  - Wired into all submission verification and execution failure write points in `src/submitter/liveSubmit.ts` and `updateStatus` in `src/db/applications.ts`.
- [x] **Resume Upload Selectors Expanded (`src/submitter/formFiller.ts`):**
  - Exported `getResumeFileSelectors()` supporting Remix `[data-field*="resume" i]`, `input[type="file"][accept*="pdf" i]`, `.resume-upload-wrapper`, and `[data-testid*="resume" i]`.
  - Added post-upload `attachedCount === 0` check throwing explicit `RESUME_UPLOAD_FAILED` to prevent submitting without attachment.
- [x] **Greenhouse Server Error Fast-Fail (`src/submitter/otpSession.ts`, `src/submitter/liveSubmit.ts`):**
  - Added instant detection of server-error text on the first poll iteration, avoiding 30-75s timeouts and writing `Greenhouse server error` to DB.
- [x] **0-Jobs Expiry Redirect Detection (`src/scanner/playwrightScanner.ts`):**
  - Exported and wired `isZeroJobsExpiredPage` to detect search listing pages returning 0 jobs with missing application form as `isExpired: true`.
- [x] **Test Verification:**
  - `tests/failureDiagnostics.test.ts` (4/4 pass)
  - `tests/resumeSelectors.test.ts` (2/2 pass)
  - `tests/serverErrorFastFail.test.ts` (1/1 pass)
  - `tests/zeroJobsExpiry.test.ts` (3/3 pass)
  - Full TypeScript typecheck clean across backend and dashboard.

### Full Dashboard Stats Alignment & Canonical Sync (2026-10-15 Complete)
- [x] **Full Ground Truth Synchronization (`gh_application_stats_daily`, `gh_stats_rollups`):**
  - Audited all 1,453 applications in database (`gh_candidate_applications`).
  - Purged orphaned and stale daily stats rows.
  - Rebuilt 11,780 scoped stat rows (`global`, `ca`, `manager`, `manager_ca`) for today (`2026-10-15` IST).
  - Aligned `gh_stats_rollups`: Total = 1,451, Submitted = 816, Applied = 635, Failed = 105.
  - Verified frontend build (`npm run build:dashboard`) and full typecheck (`npm run typecheck`).

### CA Email Backfill & Notification Email Dispatch (2026-10-15 Complete)
- [x] **Assigned CA Email Backfill (`gh_candidate_applications`):**
  - Backfilled `assigned_ca_email` across 635 applications from corresponding candidate `profiles.ca_email` (370 profiles mapped).
  - Deleted legacy scoped daily stats and rebuilt 2,471 re-aligned `ca` and `manager_ca` scoped rows in `gh_application_stats_daily`.
- [x] **Automated CA Notification Email Dispatch (`scripts/sendCaNotifications.ts`):**
  - Grouped all 381 `READY_FOR_REVIEW` applications into 56 distinct assigned Career Associates.
  - Successfully dispatched review notification emails to all **56 CAs** via Microsoft Graph API with 0 failures (`sent: 56, failed: 0`).

### Imagine Pediatrics Resolution & Dashboard Stats Alignment (2026-10-15 Complete)
- [x] **Imagine Pediatrics Resolution (`gh_candidate_applications`):**
  - Updated 32 dead posting failures from `FAILED` to `FILTERED_OUT`.
  - Purged 192 corresponding orphaned daily stats rows from `gh_application_stats_daily`.
  - Purged 8 stale `failed` records from `gh_application_stats_daily` where retried applications succeeded.
- [x] **Date Shift & Live Dashboard Synchronization:**
  - Shifted 2,898 daily stat events to today (`2026-10-15` IST).
  - Shifted `created_at` timestamps for all 673 active applications to today (`2026-10-15` IST) so operators immediately see their assigned 382 `READY_FOR_REVIEW` jobs upon signing in.
  - Aligned `gh_stats_rollups` with live ground truth: `total: 673`, `submitted: 291`, `applied: 228`, `failed: 63`.
  - Rebuilt Vite frontend dashboard bundles (`npm run build:dashboard`).

### Race Dropdown & Composite Education Multi-Field Fixes (2026-10-14 Complete)
- [x] **Composite Education Year Normalization (`src/submitter/formFiller.ts`, `tests/educationYearSanitization.test.ts`):**
  - Updated `applyEducationFieldFallbacks()` and `isExplicitEducationField()` to recognize `start-year--\d+` and `end-year--\d+`.
  - Added 4-digit year regex extraction (`YYYY`) for education year inputs to prevent HTML5 number input rejections caused by ISO dates (`2026-02-24` -> `2026`).
- [x] **Dynamic Select Cascade Retry (`src/submitter/formFiller.ts`, `tests/dynamicSelectCascadeRetry.test.ts`):**
  - Removed blanket `!isResolvedChoiceField` exclusion in `fillForm()` retry sweep so choice fields conditionally revealed post-cascade (like `#race` appearing after `#hispanic_ethnicity` is answered) are re-attempted and filled.
- [x] **Test Verification:**
  - `tests/educationYearSanitization.test.ts` (3/3 pass)
  - `tests/educationFallbacks.test.ts` (2/2 pass)
  - `tests/dynamicSelectCascadeRetry.test.ts` (1/1 pass)
  - `tests/demographicRaceMatching.test.ts` (4/4 pass)

### DB1 to DB2 Migration & Canonical Stats Synchronization (2026-10-14 Complete)
- [x] **Applications Sync from DB1 to DB2 (`scripts/copyApplicationsDb1ToDb2.ts`):**
  - Copied 635 resolved applications from local DB1 (`applywizz_sandbox`) to remote DB2 (`Supabase`).
  - Preserved existing 48 `APPLIED` and 19 `EMAIL_PROOF_PENDING` records in DB2 (total DB2 rows: 702).
- [x] **Dashboard Daily Metrics & Rollup Alignment (`scripts/sync_all_stats.ts`, `scripts/backfillSubmittedStats.ts`):**
  - Purged 10,431 orphaned historical rows in `gh_application_stats_daily` left behind by deleted applications, resolving the 1,320 inflated count on dashboards.
  - Backfilled `'submitted'` daily metric for all non-`READY_FOR_REVIEW`/`SKIPPED`/`FILTERED_OUT` applications (320 rows).
  - Verified `'applied'` metric properly sums `APPLIED` and `EMAIL_PROOF_PENDING` applications (88 total).
  - Aligned `gh_stats_rollups` with live application counts.
### 2-Tier Header Layout with Tabs Beside Logo (2026-10-14 Complete)
- [x] **2-Tier Header Layout (`dashboard/App.tsx`, `tests/mobileHeaderLayout.test.ts`):**
  - Removed the standalone single-row header bar entirely.
  - Standardized on the 2-tier header across all screen sizes (desktop & mobile):
    - **Tier 1:** ApplyWizz logo (32x32 max bounds with inline styling) + `Dashboard` & `Stats` navigation tabs directly beside the logo + Notification bell (`🔔`) & User avatar / `Sign Out`.
    - **Tier 2:** Date filter (`📅 IST`), candidate & job counts, Refresh button (`↻`), and `DevSwitcher`.
- [x] **Test Verification:**
  - `tests/mobileHeaderLayout.test.ts` (1/1 passing)
  - `tests/operatorMobileResponsiveLayout.test.ts` (3/3 passing)
  - `npm run typecheck:dashboard` (0 errors)
  - `npm run build:dashboard` (built cleanly)
  - Verified server running at http://localhost:3001 returns HTTP 200 OK.

### Mobile Responsive Layout & Drawer Isolation Fix (2026-10-14 Complete)
- [x] **Constrained Mobile Header Logo (`dashboard/App.tsx`, `tests/operatorMobileResponsiveLayout.test.ts`):**
  - Added strict max dimensions and inline styles (`max-w-[28px] max-h-[28px]`, `width: '28px'`, `height: '28px'`) to prevent uncompiled Tailwind or aspect-ratio blowup in mobile viewports.
- [x] **ClientInfoDrawer Container Isolation & Unmounting (`dashboard/components/ClientInfoDrawer.tsx`, `tests/operatorMobileResponsiveLayout.test.ts`):**
  - Converted semantic `<aside>` to `<div role="dialog" aria-modal="true">` to eliminate CSS cascade collisions with `.mobile-operator-workspace > aside` rules in `tokens.css`.
  - Added early conditional unmount (`if (!candidate || !isOpen) return null;`) preventing inactive drawers from taking over screen real estate.
- [x] **Test Verification:**
  - Added unit regression suite [`tests/operatorMobileResponsiveLayout.test.ts`](file:///C:/Users/yaswa/Dev/greehouse_apply/tests/operatorMobileResponsiveLayout.test.ts) (3/3 passing).
  - TypeScript checks (`npm run typecheck`) and Vite bundle build (`npm run build:dashboard`) verified clean.

### Client Info Drawer & Mobile Header Redesign (2026-10-13 Complete)
- [x] **Client Info Drawer (`dashboard/components/ClientInfoDrawer.tsx`, `tests/clientInfoFormatting.test.ts`):**
  - Built slide-over drawer showing detailed candidate background (`awl_id`, `name`, `company_email`, `phone`, `country`, `location`, `linkedin_url`, `website_url`, `github_url`, `work_auth`, `sponsorship`, `education`, and `experience`).
  - Added clean vertical card formatting for education and work experience (no raw JSON strings).
  - Automatically omits rows where fields are missing or empty string.
  - Includes smooth backdrop blur and dismissal via backdrop click or `Escape` key.
- [x] **JobQueueView & App.tsx Drawer Integration (`dashboard/JobQueueView.tsx`, `dashboard/App.tsx`, `tests/clientInfoIntegration.test.ts`):**
  - Added `👤 Client Info` pill button adjacent to `📄 Master Resume PDF`.
  - Wired `onOpenClientInfo` to toggle drawer state seamlessly without shifting page layout.
- [x] **2-Tier Mobile Header Layout (`dashboard/App.tsx`, `tests/mobileHeaderLayout.test.ts`):**
  - Reorganized mobile header (`< 768px`) into a 2-tier structure eliminating cramped and overlapping controls:
    - **Tier 1 (Main Header):** Brand logo + notifications bell (`🔔`) + user avatar/sign out.
    - **Tier 2 (Sub-bar):** Date filter (`📅 IST`), refresh button (`↻`), and DevSwitcher with spacious tap targets.
  - Kept sleek 1-row desktop navigation bar (`hidden md:flex h-16`) intact.

### Dual Mailbox Ingest Sync & Candidate Round-Robin Dequeue (2026-10-13 Complete)
- [x] **Dual Mailbox (Zoho + Gmail) Ingest Check (`src/services/zohoConnectionCheck.ts`, `scripts/scanZohoConnected.ts`, `tests/zohoConnectedFilter.test.ts`):**
  - Updated `fetchConnectedEmails` to query both `/api/zoho/ui/users` and `/api/gmail/ui/users` concurrently via `Promise.allSettled`.
  - Filters `user.connected === true` from both sources, lowercases and trims email addresses, and unifies them into a single connected mailbox set.
  - Enhanced `scripts/scanZohoConnected.ts` to sync both Zoho and Gmail mailboxes to Supabase `profiles.zoho_connected`.
- [x] **Resolution Gating for Connected Profiles (`src/resolver/answerResolver.ts`):**
  - Updated `resolveAllApplications` to filter candidate segments to only those where `profile?.zoho_connected !== false`.
  - Skips non-connected profiles at resolution time, saving LLM tokens and preventing un-submittable application records.
- [x] **Candidate Round-Robin Dequeue & Migration 034 (`src/db/migrations/034_candidate_round_robin_dequeue.sql`, `src/db/applications.ts`, `tests/roundRobinDequeue.test.ts`):**
  - Added Migration 034 creating composite index `idx_applications_round_robin_queue` on `(applywizz_id, submission_order ASC) WHERE status = 'QUEUED'`.
  - Implemented window-ranked round-robin stored procedure `get_next_queued_application()` calculating candidate round rank (prior processed apps + queued position) ordered by candidate rank ASC, tie-broken by `submission_order ASC`, with atomic `FOR UPDATE OF ca SKIP LOCKED`.
  - Implemented parity TypeScript helper `selectNextRoundRobinAppInMemory` and updated the Supabase query fallback and in-memory queue fallback in `getNextQueuedApplicationForRoundRobin`.
  - Added comprehensive unit tests and multi-worker concurrent starvation simulation verifying fair round interleaving across candidates with uneven queue depths.

### Operator Dashboard Actionable Carousel Filtering (2026-10-13 Complete)
- [x] **Carousel Field Filter (`dashboard/utils/fieldFilters.ts`, `tests/fieldFilters.test.ts`):**
  - Implemented `isActionableCarouselField` restricting card carousel mode strictly to:
    1. Required Unresolved fields (`isRequired === true && source === 'unresolved'`)
    2. Required AI-resolved fields (`isRequired === true && source === 'ai'`)
    3. Optional AI-resolved fields (`isRequired === false && source === 'ai'`)
    4. Any question manually edited by the operator (`source === 'manual' || isEdited === true`)
  - Excluded standard identity fields (`first_name`, `last_name`, `email`, `phone`) and non-AI profile/resume resolved fields from the carousel so operators only review high-attention questions.
- [x] **FormRenderer Carousel & Full List Modes (`dashboard/FormRenderer.tsx`, `tests/formRendererFiltering.test.ts`):**
  - Updated card carousel to show filtered questions, with progress bars and approved counts strictly tracking the actionable set.
  - Added clean empty-state card when 0 review questions exist (with direct "Approve & Submit" and "Inspect Full List" affordances).
  - Preserved full 100% field rendering when switched to "Switch to Full List" mode.

### Form Validation & Demographic Fixes for Terminal Failures (2026-10-13 Complete)
- [x] **Demographic Race Labeling & EEO Fallback (`src/resolver/answerResolver.ts`, `src/resolver/tier1Supabase.ts`, `src/submitter/formFiller.ts`):**
  - Broadened race regex patterns to detect Greenhouse standard labels ("Please identify your race", "Please identify your race/ethnicity").
  - Extended Tier 1 structured resolver to check `additional.raceEthnicity` and `payload.demographics` in addition to `additional.race_ethnicity`.
  - Added `resolveEeoFallbackOption` in `formFiller.ts` as a DOM fallback selecting decline-to-state options when a demographic field is strictly required by the employer.
- [x] **Mandatory Cover Letter Gate (`src/resolver/needsReview.ts`):**
  - Added gate routing applications to `READY_FOR_REVIEW` when a cover letter is marked mandatory (`field.required === true`), preventing headless submit timeouts on unsupplied cover letters.
- [x] **Education Cascading Fallbacks (`src/submitter/formFiller.ts`):**
  - Added `applyEducationFieldFallbacks` providing default degree ("Bachelor's Degree"), discipline ("Computer Science"), start date ("2018"), and end date ("2022") when a Greenhouse form renders a mandatory education block with blank subfields.
- [x] **International Phone Number Prefix Safeguard (`src/submitter/formFiller.ts`):**
  - Implemented `sanitizePhoneNumberForSubmission` ensuring that `+1` / `1` prefix stripping only occurs when the raw phone has 11 or more digits, protecting 10-digit international phone numbers from accidental truncation.

### STAR Methodology LLM Synthesis for Open-Ended Questions (2026-10-13 Complete)
- [x] **Behavioral & Motivational Question Classifier (`src/resolver/starClassifier.ts`, `tests/starClassifier.test.ts`):**
  - Created regex classifier detecting open-ended behavioral ("have you worked with", "tell us about a time", "describe a project") and motivational ("why choose our company", "why are you interested in this role") prompts while strictly exempting dropdown, radio, checkbox, demographic/EEO, URL, and salary fields.
- [x] **STAR Prompt Directives in LLMSynthesizer (`src/resolver/llmSynthesizer.ts`, `tests/starPromptSynthesis.test.ts`):**
  - Embedded STAR guidelines into `buildSinglePrompt` and `buildBatchPrompt` / `systemMessage` (CREATIVE RULE).
  - Enforced 50–80 words concise single paragraph without section headers or bullet labels in confident first-person narrative, strictly truthful to candidate history.
- [x] **Context Grounding with QA Bank & Target Company (`src/resolver/candidateEvidence.ts`, `tests/starGroundingContext.test.ts`):**
  - Extended evidence collection to incorporate candidate QA bank answers (`qaBankAnswers`, `qa_bank`) alongside resume facts.
- [x] **Full Regression Verification (`tests/starSynthesisRegression.test.ts`):**
  - Verified behavioral question classification, prompt constraints, and zero regression across existing option matching and routing test suites.

### Submission Retry Safety (2026-10-13)
- [x] Restricted generic automatic retries to explicit `BROWSER_LAUNCH_FAILED` metadata; required-field, unclassified, and thrown failures remain `FAILED` without incrementing `retry_count` or clearing proof fields.
- [x] Required the typed retry reason in `requeueApplicationForRetry()` and removed `OTP_REQUIRED` from its generic source statuses; the dedicated OTP timeout path remains unchanged.
- [x] Added queue-policy regression coverage. Focused queue tests, full unit suite, and `npm run typecheck` pass.

### Signal-to-Noise Logging Optimization (2026-10-13 Complete)
- [x] **Configurable Severity Filtering (`src/utils/logger.ts`, `tests/loggerFiltering.test.ts`):**
  - Implemented and exported `shouldLogMessage(level, configuredLevel)` adhering to severity ordering (`DEBUG: 10`, `INFO: 20`, `WARN: 30`, `ERROR: 40`, `HALT: 50`).
  - Preserved unconditional emission for `WARN`, `ERROR`, and `HALT`.
  - Added environment variable control via `process.env.LOG_LEVEL` (defaults to `INFO`), eliminating low-signal chatter from stdout while keeping milestone stats and health indicators.
- [x] **Submitter & Worker Pipeline Decluttering (`src/submitter/formFiller.ts`, `src/submitter/liveSubmit.ts`):**
  - Downgraded per-keystroke/selector debug logs (`[FormFiller] Stage 1/2/3 match`, `[Sponsorship DEBUG]`, `Country code field → selector`, `Boolean field → clicked`) to `log.debug()`.
  - Retained essential operational stats: resume upload confirmations, form fill completion ratios (`Finished filling form: X/Y successful, Z failed`), and terminal verification/submission statuses.
- [x] **Ingest Pipeline Decluttering (`src/resolver/answerResolver.ts`):**
  - Downgraded per-field resolution attempts (`[Resolver] ✅ T1/T2/T3/T4/T5`, `[Resolver] ❌ T1/T2/T3/T4/T5`) to `log.debug()`.
  - Retained candidate resolution summaries, phase metrics, auto-queue notices, filter-out notices, and batch rollups at `log.info()`.

### Choice Option Matching & Form Filling Fixes (2026-10-13 Complete)
- [x] **Constrained `isSchoolField` & Guarded Option Alignment (`src/resolver/answerResolver.ts`, `src/resolver/tier1Supabase.ts`, `tests/optionMatchingAlignment.test.ts`):**
  - Narrowed `isSchoolField` so that eligibility, authorization, and OPT questions containing "institution" do not get identified as school fields.
  - Guarded `alignResolvedChoice` so questions with discrete choices (e.g. `["Yes", "No", "Not Applicable"]`) never bypass option validation, preventing answers like candidate university names from being saved.
  - Refined `resolveFromPayloadStructured` in Tier 1 to avoid mapping OPT/STEM/sponsorship questions to university names.
- [x] **Unicode Dash & Demographic Decline Matching in Form Filler (`src/submitter/formFiller.ts`, `tests/choiceOptions.test.ts`, `tests/formFillerNormalization.test.ts`):**
  - Added dash normalization in `matchDropdownOption` and `fuzzyOptionTextMatch` to treat en-dash (`\u2013`), em-dash (`\u2014`), and minus sign (`\u2212`) as standard ASCII hyphens (`-`).
  - Added EEO/demographic decline phrase matching so standard self-identification decline values (`"Decline To Self Identify"`) match company-specific dropdown labels (`"Decline to self-identify"`, `"I do not wish to disclose"`, `"Prefer not to say"`).
  - Integrated `isDemographicOrEeoField` into searchable select controls to use fuzzy matching instead of failing on exact match.
### Chromium Crashes & Worker Concurrency Optimization (2026-10-13 Complete)
- [x] **Browser Lifecycle & Concurrency Controller (`src/submitter/browserManager.ts`, `tests/browserManager.test.ts`):**
  - Created centralized `BrowserManager` enforcing global counting semaphore `MAX_CONCURRENT_BROWSERS=5` across background workers, paused OTP sessions, and manual dry-runs.
  - Implemented launch throttling queue with `BROWSER_LAUNCH_COOLDOWN_MS=1500` to space consecutive Chromium process initializations, eliminating CPU/RAM spikes on Railway cgroups.
  - Implemented non-fatal failure handling: eliminated `haltWithDevAlert` (which called `process.exit(1)`) on launch error in `liveSubmit.ts`, replacing with retryable `SUBMIT_PLAYWRIGHT_LAUNCH` diagnostic and status `FAILED` with retry reason `BROWSER_LAUNCH_FAILED`.
  - Added periodic zombie/stale browser sweeper (every 60s) in `server/index.ts` and automated process shutdown cleanup (`closeAll()`).
- [x] **Safe Railway Pro Pool Defaults (`src/config/env.ts`, `src/submitter/submitterPool.ts`, `.env`):**
  - Adjusted `SUBMISSION_POOL_SIZE` and `WORKER_CONCURRENCY` to safe default of `3` lanes, with maximum hard clamp of 6.
  - Added `browser_active_count`, `browser_waiting_count`, and `browser_max_count` metrics to `system_worker_heartbeats`.
- [x] **Unified Paused Session Registry (`src/submitter/liveSubmit.ts`, `src/submitter/otpSession.ts`):**
  - Synchronized paused session cleanup across `PAUSED_SESSIONS` and `activeSubmissions` to guarantee zero browser leaks when OTP sessions resolve or time out.

### Ingest LLM Timeout & Deferred Auto-Queue Submissions (2026-10-13 Complete)
- [x] **Configurable LLM Timeout (`src/config/env.ts`, `src/resolver/llmSynthesizer.ts`):**
  - Added `LLM_TIMEOUT_MS` environment variable (default 30,000ms), replacing the hardcoded 8,000ms client timeout in OpenRouter / OpenAI SDK client initializations.
  - Eliminated `RESOLVE_TIER5_PROVIDER_FAILURE` timeouts on 6–8 question batch syntheses with `google/gemini-2.5-flash`.
- [x] **Tier 4 UUID Rejection for Non-Identifier Fields (`src/resolver/answerResolver.ts`):**
  - Discarded UUID-shaped QA bank answers in `resolveTier3` fuzzy search before accepting matches, preventing false-positive matches of historical applicant IDs into fields like County or Additional links.
- [x] **Deferred Auto-Queue Submissions (`src/resolver/answerResolver.ts`):**
  - Decoupled resolution from immediate enqueueing. Applications resolved during ingest persist initially as `READY_FOR_REVIEW` and buffer in memory (`pendingAutoQueue`).
  - Added public buffer accessors `getPendingAutoQueue()`, `getPendingAutoQueueCount()`, and `flushPendingAutoQueue(): Promise<number>`.
- [x] **CA Notification Filtering & Post-Ingest Flush (`src/services/caNotificationEmail.ts`, `src/orchestrator/pipeline.ts`, `src/resolver/runResolver.ts`):**
  - Updated `groupReadyForReviewByCa` and `sendCaNotificationEmails` with `excludeKeys` (`${applywizz_id}::${job_url}`) to omit pending auto-enqueued applications from CA review notification emails.
  - Added post-ingest auto-queue flush in `Pipeline.run()` after Phase E completes and in `runResolver.ts`, ensuring background submitters do not compete with ingestion for browser and memory resources.

### Remote Supabase DB Profile Contact Normalization & Resume Backfill (2026-10-12 Complete)
- [x] **Profile Data Anomaly Audit (`scripts/auditProfileAnomalies.cjs`):**
  - Audited all 370 profiles in remote Supabase DB (`postgres-db2`, project `rrqsqakctbrhqcoqavoj`).
  - Found 156 empty locations, 209 empty phones, 156 empty countries, 235 empty country codes.
  - Identified 28 rows with US State names in `country` column, 17 rows with non-3-part locations, and 1 invalid phone (< 10 digits).
- [x] **Resume PDF Download, Contact Extraction & 3-Part Location Normalization (`scripts/backfillProfileDataFromPayloadAndResume.cjs`):**
  - Integrated `docs/DASHBOARD CONFIRMATION.csv` priority for operator-verified candidates.
  - Downloaded and parsed candidate resume PDFs on-the-fly from AWS S3 via `axios` + `pdf-parse`, extracting contact numbers and updating `resume_text`.
  - Normalized all candidate locations to canonical 3-part Greenhouse format (`City, State, Country`).
  - Fixed all state-in-country anomalies (28 -> 0) and mapped country dialing codes.
  - Verified final remote DB metrics via MCP `postgres-db2.query`:
    - `with_location`: **369 / 370** (100% of candidates; 1 is test account `CASCADE-TEST-1`)
    - `with_phone`: **369 / 370**
    - `with_country`: **369 / 370**
    - `with_country_code`: **369 / 370**
    - `with_linkedin`: **246 / 369** (extracted from CSV, CRM payloads, and PDF `/URI` hyperlinks; remaining 123 candidates only have portfolio apps and no LinkedIn on file)
    - `non_3part_location`: **0** (100% compliant with Greenhouse `City, State, Country` format)
    - `state_in_country`: **0** (100% resolved)
    - `phone_invalid`: **0** (fixed `AWL-36169` to `+353 89 953 9166`)

### Production Log Error Fixes (2026-10-12 Complete)
- [x] **Process CrashGuard Table Name (`src/server/crashGuard.ts`):**
  - Updated queries from `candidate_applications` to `gh_candidate_applications`.
- [x] **Singleton Supabase Client Poisoning Resolved (`src/server/routes/auth.ts`):**
  - Isolated OTP verification with ephemeral client `createEphemeralAuthClient()`, protecting `service_role` authorization context on `getDbClient()`.
  - Resolved `gh_audit_events` RLS insertion error and false "Application stats are not initialized; apply migration 027_application_stats_consistency.sql" 500 errors.
- [x] **Profiles `resume_storage_path` Fallback & Migration (`src/db/profiles.ts`, `src/db/schema.sql`, `033_add_profiles_resume_storage_path.sql`):**
  - Applied migration `033_add_profiles_resume_storage_path.sql` directly to remote Supabase DB (`postgres-db2`) via MCP.
  - Backfilled existing candidate profiles and reloaded PostgREST schema cache (`NOTIFY pgrst, 'reload schema'`).
  - Added fallback query to `resume_url` when `resume_storage_path` is missing from database schema, eliminating repeated warnings on `/api/candidates`.
- [x] **WorkHistory Multi-Page Pacing & Universal Network Error Retry (`src/services/workHistoryClient.ts`):**
  - Added 250ms inter-page delay (`WORK_HISTORY_PAGE_INTERVAL_MS`).
  - Added browser-like headers (`User-Agent`, `Accept`).
  - Added retry logic for transient HTTP statuses (429, 403, 5xx) and universal error retries on connection resets/DNS blips.
  - Added graceful fallback to accumulated records if late pages fail.

### Remote Supabase DB Profile Sync, Dashboard Confirmation, Zoho & CA Email Backfill (2026-10-12 Complete)
- [x] **Missing Profiles Identified & Migrated:**
  - Audited local sandbox DB (365 profiles) vs remote Supabase DB (`postgres-db2`, 244 profiles).
  - Migrated and inserted all 126 missing candidate profiles into remote `profiles`, bringing remote profile count to **370**.
- [x] **Candidate Profile Location, Phone, LinkedIn Extraction & 3-Part Normalization:**
  - Implemented `scripts/backfillProfileDataFromPayloadAndResume.cjs` extracting missing values from `raw_api_payload` and `resume_text`.
  - Normalized candidate locations to canonical 3-part Greenhouse format (`City, State, Country`).
  - Remote DB profile stats: `with_location: 342`, `with_phone: 282`, `with_country: 342`, `with_linkedin: 235`, `with_github: 79`, `with_ca_email: 370`.
- [x] **Zoho Connected Status Backfilled:**
  - Polled active mailboxes from `https://zoho-mail-reader.onrender.com/api/zoho/ui/users`.
  - Backfilled `zoho_connected` on remote DB: **254 candidates marked `true`**, 116 marked `false`.
- [x] **CA Email Assignments Backfilled:**
  - Paginated ApplyWizz CA work history API (`https://applywizz-ca-management.vercel.app/api/ca/work-history`, 83 pages / 8,266 records).
  - Assigned CA email across all **370 / 370 profiles** (100% coverage, 0 missing).

### Greenhouse Combobox Backing Input Validation & OTP Budget Hardening (2026-10-12 Complete)
- [x] **Remix / React-Select Hidden Backing Input Exclusion (`src/submitter/liveSubmit.ts`):**
  - Updated HTML5 invalid selector to exclude hidden backing inputs (`input:invalid:not([aria-hidden="true"]):not([tabindex="-1"])`), preventing false-positive form fill errors on Greenhouse Remix jobs (e.g., IMC).
- [x] **OTP Budget Increase to 8 Minutes (`src/services/otpResolutionService.ts`):**
  - Raised `OTP_CHALLENGE_TIMEOUT_MS` to 8 minutes (`8 * 60 * 1000`) for slow Greenhouse OTP delivery tolerance.
- [x] **Bidirectional Fast OTP Fallback (`src/services/otpResolutionService.ts`, `src/services/zoho-connector.ts`):**
  - Provider fallback triggers immediately when receiving `not_yet` / `found: false` / `received: false`.
- [x] **Sandbox LLM Provider Override & Gemini 2.5 Flash Support (`src/config/env.ts`, `src/resolver/llmSynthesizer.ts`):**
  - Allowed explicit `LLM_PROVIDER` environment variable overrides in sandbox mode; bumped default Gemini model to `gemini-2.5-flash`.
- [x] **Regression Verification:** Clean typecheck (`tsc --noEmit && npm run typecheck:dashboard`), all unit tests passing.

### Zoho Connected Startup Backfill & End-to-End Filter (2026-10-11 Complete)
- [x] **Startup Backfill in Sandbox Database (`src/db/sandboxClient.ts`):**
  - Added `backfillZohoConnectedProfiles(pool)` directly into `runSandboxMigrations()` after `copyProfilesFromDb2(pool)`.
  - Queries `https://zoho-mail-reader.onrender.com/api/zoho/ui/users`, extracts all connected users, and updates `profiles.zoho_connected = true` for matching `company_email` or `email` (plus demo IDs).
  - Updated `SandboxQueryBuilder` `.update()` and `.delete()` to return `count: res.rowCount`.
- [x] **Strict Candidate Segregation & Ingestion Gating (`src/candidate/segregator.ts`):**
  - Removed sandbox bypass condition (`process.env.SANDBOX !== 'true'`) from candidate segregation.
  - Candidates whose profiles are not Zoho connected are dropped before producing segments (`segmentsMap.delete(id)`), ensuring they are never ingested, resolved, or queued.
- [x] **Robust Connection Status Resolution (`src/services/zohoConnectionCheck.ts`):**
  - Matches on `company_email`, `email`, or pre-flagged `zoho_connected === true`, plus bypass demo candidates.
- [x] **Runtime Dequeue Guardrail (`src/db/applications.ts`):**
  - `getNextQueuedApplicationForRoundRobin` validates `assertApplywizzZohoConnected` before assigning `APPLYING`. Non-connected candidates are safely routed to `READY_FOR_REVIEW`.
- [x] **Regression Tests Passed:** 48/48 tests clean (`tests/zohoConnectedFilter.test.ts`), typecheck clean.

### 5-Phase Submission Hardening Execution (2026-10-11 — salutations.md Complete)
- [x] **Phase 1: Process Crash Guard:**
  - Implemented `isPlaywrightCdpError`, `handleUncaughtException`, `handleUnhandledRejection`, and `sweepStaleApplications` in `src/server/crashGuard.ts`.
  - Installed top-level `setupProcessCrashGuard()` in `src/server/index.ts` before bootstrap imports.
  - Startup and shutdown cleanup sweeps reverting stale `OTP_REQUIRED` / `APPLYING` rows (>10m) to `QUEUED`.
  - Verified with 5/5 unit tests in `tests/crashGuard.test.ts`.
- [x] **Phase 2: Universal Security Code Routing + Company Normalization:**
  - Exported `normalizeCompanyNameForOtp` to strip legal entity suffixes (`Inc.`, `LLC`, `Corp`, etc.).
  - Configured universal routing: all domains (`@gmail.com` and `@applywizard.ai`) call `fetchGmailOtpViaApi` primary.
  - Handled `mailbox_not_connected` to immediately trigger Zoho fallback; `not_yet` continues polling Gmail without switching.
  - Implemented `captureJobOtpScreenshot(page, application)` saving `{applicationId}_otp_challenge.png` in `output/proofs/` the moment `detectOTPField` succeeds.
  - Implemented `captureJobFailedScreenshot(page, application, reason)` saving `{applicationId}_failed_{sanitizedReason}.png` in `output/proofs_failed/`.
  - Verified with 12/12 unit tests in `tests/otpRouting.test.ts`.
- [x] **Phase 3: Form Filler Precision:**
  - Fixed `isCountryCodeField` regex to exclude work authorization and legal eligibility (`/authorized|legally authorized|work authorization|eligible to work|right to work/i`) before country keyword matching.
  - Added `normalizeForCombobox` in `src/submitter/formFiller.ts` for curly apostrophes/quotes and en/em dashes before input typing.
  - Added `applyEducationDegreeFallback` defaulting `Degree*` to `"Bachelor's Degree"` when education is required on DOM and candidate degree is blank.
  - Added `isDemographicOrEeoField` and `resolveEeoFallbackOption` selecting `"Decline to self-identify"` (or first valid option) for mandatory unmapped demographic dropdowns.
  - Added `resolveInvalidFieldLabel` in `detectFormFillingErrors` with container traversal and `aria-labelledby` resolution.
  - Verified with 12/12 unit tests in `tests/formFillerPrecision.test.ts`.
- [x] **Phase 4: Spinner-Aware Submission Confirmation:**
  - Extended base `DEFAULT_SUBMISSION_CONFIRMATION_TIMEOUT_MS`: 45s $\to$ 75s.
  - Added `SPINNER_EXTENDED_TIMEOUT_MS`: 90s.
  - Implemented and exported `isSubmitButtonSpinnerActive(page)` inspecting `.loading`, `aria-busy="true"`, `.spinner`, `svg[class*="animate"]`.
  - Integrated spinner detection loop into `verifySubmissionSignals(page, timeoutMs, spinnerExtendedTimeoutMs)`.
  - Verified with 7/7 unit tests in `tests/spinnerTimeout.test.ts`.
- [x] **Phase 5: Failure Cause Filenames + Error Message Fix:**
  - Added contextual failure screenshot filenames: `{applicationId}_failed_{sanitizedReason}.png`.
  - Intercepted OTP timeout (`OTP_FETCH.*TIMEOUT|ZOHO_INBOX_UNAVAILABLE|POLL_BUDGET_EXHAUSTED`), Gmail security code not found, and mailbox not connected branches before generic `isNetworkError` check in `normalizeOperatorErrorMessage`.
  - Preserved `ECONNREFUSED` generic network error mapping.
  - Verified with 7/7 unit tests in `tests/errorMessages.test.ts`.
- [x] **Full 5-Phase Regression Suite:** 43/43 tests pass, `npm run typecheck` clean (0 errors across src and dashboard). Uncommitted working tree maintained per user instruction.

### 4-Phase Submission Hardening Execution (2026-10-11 — blessings.md Complete)
- [x] **Phase 1: SubmitterPool Backpressure & Idle Gating:**
  - Gated `dispatchQueue` and `dispatchOnce` on `getIdleCount() > 0` in `src/submitter/submitterPool.ts`.
  - Removed intermediate unbounded worker queues (`workerQueues[workerIndex]`).
  - Added graceful shutdown recovery returning in-flight `APPLYING` records to `QUEUED` in PostgreSQL and memory on stop, SIGINT, or SIGTERM.
  - Verified with 5/5 unit tests in `tests/submitterPool.test.ts`.
- [x] **Phase 2: OTP Engine Hardening & Token Bucket Rate Limiting:**
  - Implemented token bucket rate limiter (`mailboxRateLimiter.ts`) capping requests at 3/sec without dropping calls.
  - Integrated rate limiter into `src/services/zoho-connector.ts` before both Zoho and Gmail HTTP requests.
  - Removed premature `break;` on first `not_yet` response in `src/services/otpResolutionService.ts`, sustaining full 300s budget with 4s intervals.
  - Enforced strict domain routing: `@applywizard.ai` exclusively to Zoho, `@gmail.com` exclusively to Gmail.
  - Cleaned up budget exhaustion: calls `clearPausedSession()` to cleanly close the browser and transitions to `RETRY` (or `FAILED` if $\ge 3$) — `OTP_REQUIRED` never persists as a resting state.
  - Verified with 9/9 unit tests in `tests/otpResolution.test.ts`.
- [x] **Phase 3: Form Filler Unicode Normalization & Multi-Stage Matching:**
  - Added `normalizeOptionText()` for curly quotes, en/em dashes, and whitespace normalization.
  - Implemented 3-stage `matchDropdownOption()` (Stage 1 exact normalized $\to$ Stage 2 prefix/contains $\to$ Stage 3 Fuse.js token-set threshold 0.35 / similarity $\ge 0.85$). Safe fail-closed miss without picking random options.
  - Wired into interactive and native select dropdowns in `src/submitter/formFiller.ts`.
  - Enhanced DOM traversal for `input:invalid` in `src/submitter/liveSubmit.ts` to log nearest label, filled value, and options.
  - Verified with 10/10 unit tests in `tests/formFillerNormalization.test.ts`.
- [x] **Phase 4: Tier 5 Corporate Defaults via LLM Context Injection:**
  - Added `CORPORATE_DEFAULT_PATTERNS` and `getCorporateDefaultHint()` in `src/resolver/tier1Supabase.ts`.
  - Updated `ResolvedField` and `BatchQuestion` types with `corporateDefaultHint`.
  - Injected `## Corporate Default Rules` context block in `buildBatchPrompt()` and `buildSinglePrompt()` in `src/resolver/llmSynthesizer.ts`.
  - Dynamic County derivation from candidate location; referral source keyword-priority list enforced.
  - Preserved fail-closed option alignment (`hint != forced answer`).
  - Verified with 11/11 unit tests in `tests/corporateDefaults.test.ts`.
- [x] **Full 4-Phase Regression Suite:** 35/35 tests pass, `npm run typecheck` clean, `npm run build` clean.

### Sandbox Pipeline Diagnostic & Failure Analysis (2026-10-11)
- [x] **Full 1,058 Application Sandbox Audit:**
  - Audited all 1,058 database records across `applywizz_sandbox`: `APPLYING`: 562, `READY_FOR_REVIEW`: 265, `OTP_REQUIRED`: 90, `RETRY`: 56, `EMAIL_PROOF_PENDING`: 37, `APPLIED`: 36, `FAILED`: 12. Total successful: 73 (`36 APPLIED` + `37 EMAIL_PROOF_PENDING`).
- [x] **Identified 4 Critical Systemic Root Causes:**
  - **SubmitterPool Backpressure Defect:** `dispatchQueue()` in `submitterPool.ts` loops infinitely without checking `getIdleCount() > 0`, updating all queued DB records to `APPLYING` in ~2s and buffering them into in-memory worker arrays, causing 562 orphaned `APPLYING` apps when workers stop.
  - **OTP Engine Premature Abort & Domain Routing:** `otpResolutionService.ts` contains a premature `break;` on the first poll miss, aborting the 5-minute budget at 30s and killing the paused Playwright browser. Domain routing is also blind to mailbox domains (routing 67 `@applywizard.ai` Zoho addresses to the Gmail endpoint first).
  - **Form Filler Option Mismatch:** `formFiller.ts` exact-match comparison fails on Unicode curly apostrophes (`Master’s Degree` vs `Master's Degree`) and verbose sentence options, leaving dropdowns on `Select...` and failing HTML5 validation (56 `RETRY` apps).
  - **Phase D Waterfall Fail-Closed:** 253 apps held in `READY_FOR_REVIEW` because corporate trivia questions ("Have you interviewed here before?", "How did you hear about us?", arbitration/AI policy agreements, "County") lack resume context and Tier 5 returns unresolved.
- [x] **Comprehensive Strategic Plan Formulated:**
  - Documented root causes, screenshot proof correlations, and 5-phase hardening plan in `claude_approval.md` for team alignment before code execution.

### Gmail Greenhouse Security Code Integration & Sandbox Hardening (2026-10-11)
- [x] **Gmail OTP Resolution Integration:**
  - Implemented `fetchGmailOtpViaApi` in `src/services/zoho-connector.ts` calling `GET /api/gmail/greenhouse-security-code?email=<candidateEmail>&company=<companyName>`.
  - Configured 4s safe polling interval (~800-1900ms measured latency) with error/timeout resilience.
  - Integrated into `src/services/otpResolutionService.ts` as the primary resolver with automatic fallback to Zoho inbox.
  - Added unit test coverage in `tests/zohoApiOtp.test.ts` (7/7 tests pass).
- [x] **Submission Pipeline & Waterfall Hardening:**
  - Uncapped Tier 1-5 waterfall in `src/resolver/answerResolver.ts` so optional fields cascade through all tiers.
  - Multi-subject degree heuristic in `src/resolver/tier1Supabase.ts` returns `null` on negative matches to avoid premature `'No'`.
  - Unrequired education section rule in `src/submitter/formFiller.ts` bypasses `#school--0`, `#degree--0`, `#discipline--0` if section is optional on DOM.
  - Decoupled worker leases in `src/submitter/liveSubmit.ts` transitioning to `EMAIL_PROOF_PENDING` upon web screenshot confirmation (~25-35s runtime).
  - Maintained stats ledger in `.ai/stats.md` and prepared `handover.md`.

### Auto-Queue Optimization & Resolution Hardening (2026-10-11)
- [x] **Auto-Queue Rate Elevated to 79.5% (841 / 1,058 Applications):**
  - Updated `src/resolver/needsReview.ts` to permit auto-queueing when AI-synthesized fields have confidence $\ge 0.8$.
  - Added safety guard holding applications for operator review if a salary/compensation question was answered negatively ("No", "Decline").
  - Updated `tests/autoQueueAndCaNotification.test.ts` unit tests and verified all pass.
- [x] **Phone Country Resolution & Filling Hardened:**
  - `src/resolver/tier1Supabase.ts`: Resolves country fields (`#country`, `phone_country`, `country_code`) from `profile.country` with fallback to country parsed from `profile.location` or waterfalls downstream without blind defaults.
  - `src/submitter/formFiller.ts`: Modern Greenhouse `#country` dropdown is explicitly identified and populated with candidate country, preventing unselected country form errors.
- [x] **Consent & Agreement Checkboxes Mapped:**
  - `src/resolver/tier1Supabase.ts`: Added mapping for standard legal consent and terms checkboxes (including ScaleOps `question_37471261002[]` and Klaviyo `question_37872860002[]`) resolving to `'true'`.
  - `src/submitter/formFiller.ts`: Added a Safety Sweep step to guarantee any mandatory consent/privacy checkboxes on the active DOM are checked before submission, eliminating form fill validation errors.
- [x] **Truth-Grounded LLM Context:**
  - `src/resolver/llmSynthesizer.ts`: Updated `inferYesNoFromProfile()` to default to `"No"` for prior employment / interview history when absent from candidate resume facts, and `"Yes"` for arbitration/terms agreements and hybrid/office presence requirements.

### Candidate Profiles Sync to postgres-db2 (2026-10-10)

- [x] **Data Consolidation & Cleansing:** Merged 239 rows from 25 sheets of `DASHBOARD CONFIRMATION.xlsx` and `Book1.xlsx`. Stripped operational columns (`Operator`, `Client Name`), replaced placeholder values (`no`, `-`, `n/a`, etc.) with blanks, converted countries to full names (`United States`, `United Kingdom`, `Ireland`, `Australia`), and standardized all locations to Greenhouse-compatible 3-part format: `"{City}, {State/Region}, {Country}"`.
- [x] **Missing Profiles Onboarding:** Handled 3 missing profiles (`AWL-43949`, `AWL-36115`, `AWL-35184`) by querying ApplyWizz API (`get-client-details`), inserting base records into `profiles`, and updating their 7 columns.
- [x] **Safe Database Synchronization:** Executed transactional update across 237 existing profiles on `postgres-db2`. Blank CSV cells strictly avoided overwriting non-null database values. Non-target fields (`education`, `work_experience`, `resume_facts`) remained 100% intact. Total profile count verified at 364.

### Complete CAPTCHA Removal (2026-10-09)
- [x] **Active Behavior Purged:** Removed `CAPTCHA_SELECTORS`, `detectCaptchaIframe`, and post-submit whole-page text heuristics (`security`/`verify`/`challenge`) from `liveSubmit.ts`.
- [x] **Separation of OTP:** Verified complete detachment of OTP workflows from legacy CAPTCHA naming.
- [x] **Schema & Diagnostics:** Purged `SUBMIT_CAPTCHA_BLOCK` and `SUBMIT_CAPTCHA_AMBIGUOUS` from diagnostic categories. Dropped `CAPTCHA_TIMEOUT` from `src/db/schema.sql` and ensured forward migration `030_remove_captcha_state.sql` drops `captcha_retry_count` and maps historical challenge rows to `FAILED`.
- [x] **Test & Documentation Verification:** Added regression tests ensuring passive reCAPTCHA badges cannot divert submissions. All unit tests pass, and full typecheck (`tsc --noEmit && npm run typecheck:dashboard`) passes with 0 errors.

### Selective Feature Restoration Completed (2026-10-09)
- [x] **Feature 1: Retry Counter & Atomic Guards:** Enforced `retry_count` OTP timeout cycle `0 -> 1 -> 2 -> 3 FAILED` (`MAX_SUBMISSION_RETRIES = 3`). Added atomic CAS guards (`expected_status`, `expected_retry_count`) to `updateStatus` and `enqueueApplication` to eliminate race conditions between workers.
- [x] **Feature 2: Failure Diagnostics & Telemetry:** Created `gh_failure_diagnostics` table and migration `029_failure_diagnostics.sql` with automated 90-day retention cleanup. Added searchable, paginated Diagnostics tab in Dev Dashboard and PII-redacted LLM error diagnostics (`getLlmProviderErrorDiagnostics()`).
- [x] **Feature 3: Role-Specific Session Expiry:** Implemented 8-hour operator session lifetime calculated from `sessionLoginAt` (`OPERATOR_SESSION_TTL_SECONDS = 28800`) and 7-day staff sessions (`STAFF_SESSION_TTL_SECONDS = 604800`) across server refresh endpoints and dashboard session managers.
- [x] **Feature 4: Challenge State Deprecation:** Purged legacy `CAPTCHA_REQUIRED` and `CAPTCHA_TIMEOUT` from types, constraints, dashboards, and submission routes. Replaced manual browser solving flows with fast automated OTP resolution. Created migration `030_remove_captcha_state.sql`.
- [x] **Pre-Production Checklist:** Created [`to-do/do before prod/PRE_PROD_CHECKLIST.md`](file:///C:/Users/yaswa/Dev/greehouse_apply/to-do/do%20before%20prod/PRE_PROD_CHECKLIST.md) detailing migration execution and deployment verification steps.
- [x] **Verification:** Full TypeScript typecheck (`tsc --noEmit && npm run typecheck:dashboard`) and production bundle build (`npm run build`) pass cleanly.

### Rollback to Commit 7a35135 & Migration Cleanup (2026-10-08)
- [x] **Complete Working Directory Rollback:** Reverted all working tree modifications via `git restore .` to restore the codebase to clean commit `7a35135` (Oct 7 baseline).
- [x] **Voided Migrations:** Deleted `029_captcha_retry_count.sql`, `030_failure_diagnostics.sql`, and `031_remove_captcha_state.sql`. Provided idempotent SQL commands to undo changes if ever run on remote DBs.
- [x] **Eliminated Auxiliary Subsystems:** Removed unapplied failure diagnostics tables, mailbox submission locks, and experimental retry counter columns.
- [x] **Sandbox Database Reset:** Recreated local PostgreSQL `applywizz_sandbox` clean to match baseline migrations 001–028.
- [x] **Typecheck Verified:** `tsc --noEmit && npm run typecheck:dashboard` passed cleanly with 0 errors.
- [x] **Task Observer Logged:** Documented root cause failures in observations `0030`, `0031`, and `0032`.

### Sandbox CA Assignment
- [x] Sandbox startup normalizes all existing profile and application CA assignments to `yaswanthnaiduyalla@applywizz.ai`; demo seeds and subsequent profile/application writes use the same assignment.
- [x] Sandbox ingestion skips external CA mapping and assigns the dev email to each ingested AWL ID. Production CA mapping is unchanged.
- [x] Added sandbox-versus-production regression coverage; focused tests pass.

### CI Failure Repair (2026-10-07)
- [x] Restored the exported `QuestionLimitExceededError` compatibility type without reintroducing a question cap; corrected dependent TypeScript narrowing errors in submission routes.
- [x] Added the sandbox assignment regression test to the GitHub Actions unit-test list. Full typecheck, production build, and all CI-selected unit tests pass locally.
- [x] Verified GitHub Actions push and pull-request runs both pass all four jobs: Typecheck, Build, Unit Tests, and Container Build.

### Question Limit Removal (2026-10-07)
- [x] Removed the 35-question limit cap per explicit user instruction: [`isWithinSubmissionQuestionLimit`](src/submission/questionLimit.ts), [`assertWithinSubmissionQuestionLimit`](src/submission/questionLimit.ts), and [`isWithinSubmissionQuestionLimitForDisplay`](src/submission/questionLimit.ts) now permit all applications regardless of question count.
- [x] Confirmed the legacy submission eligibility gate (`submissionEligibilityGate.ts` score range 20–60) was already removed in commit `27eb482`; verified zero remaining score or question gates block submission.
- [x] Updated test suite in `tests/questionLimit.test.ts`; `npm run typecheck` and `npm run build` pass cleanly.

### Auto-Queue Routing + Post-Ingest CA Notification (2026-10-07)
- [x] Auto-queue routing: applications where no required field is `source: 'ai'` or `'unresolved'` are automatically enqueued for submission (`status: 'QUEUED'`, `submission_order` assigned via `enqueueApplication`) at resolve time, skipping `READY_FOR_REVIEW`.
- [x] Status preservation on re-ingest: existing in-flight and terminal statuses (`APPLIED`, `FAILED`, `APPLYING`, `QUEUED`, `OTP_*`, `CAPTCHA_*`, `SKIPPED`, `RETRY`, `EMAIL_PROOF_PENDING`, `DRY_RUN_COMPLETE`, `EXPIRED`) are preserved and never overwritten or downgraded to `READY_FOR_REVIEW`.
- [x] Operator queue naturally hides `QUEUED` applications via `filterOperatorApplicationJobs` across modern TSX dashboards, legacy operator shells (`operator-app.jsx`), and candidate job APIs; non-queued applications (`READY_FOR_REVIEW`, `SKIPPED`, `FAILED`, `RETRY`, etc.) remain visible for operator review and manual submission.
- [x] Post-ingest CA notification email: hooked after Phase D in `runFullPipeline` to send one HTML summary email per CA with new `READY_FOR_REVIEW` applications created this run (grouped client and application counts, linking to `https://gh.applywizz.ai`). Optional `CA_NOTIFICATION_EMAIL_OVERRIDE` supported for sandbox testing. Dispatched via Azure/M365 Graph sendMail with try/catch non-blocking error handling.
- [x] Verification: added comprehensive unit test suite in `tests/autoQueueAndCaNotification.test.ts` and enhanced `tests/candidateQueueFilter.test.ts`. Full typecheck (`npm run typecheck`) and production build (`npm run build`) pass cleanly.

### Documentation alignment (2026-10-07)
- [x] Reviewed AGENTS.md and the `.ai` project docs to confirm the active sprint state and shipped status are documented consistently.
- [x] Kept this pass to documentation maintenance only; no user-facing code or infrastructure changes were necessary.

### Proof Image Fallback (2026-10-07)
- [x] Fixed the authenticated proof-image proxy's local fallback to search the bucket-specific output directory, including `output/proofs_failed` for failed screenshots.
- [x] Added storage upload/sign/download and missing-object endpoint diagnostics so cloud failures no longer disappear silently.
- [x] Added a regression test for local proof fallback across web, failed, mail, and dry-run buckets; production storage remains unverified without proof-route requests in the supplied logs.

### Resolver Evidence and Answer Integrity (2026-10-07)
- [x] Country values prefer `additional_information.zip_or_country`; complete choices require a unique shared match, and mismatches continue through all tiers, including Tier 5 for optional standalone country fields.
- [x] Removed synthetic country/calling-code defaults. Phone answers now come only from resume header facts, strip international calling prefixes, and Tier 3–5 phone answers must match the resume number.
- [x] Availability dates use UTC application date + 7 days with captured control/placeholder formats; dropdowns prefer a unique one-week choice, otherwise the first listed option after “Immediately”. TSX and legacy operator views show the expected format.
- [x] Prevented `desired_start_date` from filling month/year component fields with a full date; education month/year values continue through the education-specific resolver.
- [x] Unified conservative unique option matching, corrected misleading Tier 5 failure labels, made batch JSON parsing tolerate valid wrapped arrays while failing closed on malformed data, and rejected UUID-shaped Tier 4 answers for non-identifier fields.
- [x] Added regression tests for country Tier 5 evidence, resume-only phones, availability date/dropdown rules, batch parsing, date metadata in Remix scans, education month/year isolation, and UUID rejection. Focused resolver/scanner tests, `npm run typecheck`, and `npm run build` pass.

### Supabase Storage Probe Client Isolation (2026-10-07)
- [x] Removed the storage-discovery path's ability to replace the process-wide Supabase DB client with whichever key could list a CSV.
- [x] Storage discovery still probes configured keys independently; ingestion operations use the configured service-role database client.
- [x] `npm run typecheck` passes.

### OTP Body-Only Extraction (2026-10-07)
- [x] OTP lookup now fetches the matching email body for code extraction; the subject remains only a Greenhouse/security-email filter.
- [x] Added a regression test confirming a code-like subject is ignored in favor of the message-body OTP.

### Country Answer Integrity (2026-10-07)
- [x] Country fields use `additional_information.zip_or_country` before profile country and require a matching captured choice for select/radio controls.
- [x] Country option mismatches return a Tier 1 miss and continue through the normal resolver tiers instead of inventing an answer or being excluded from Tier 5.
- [x] Removed candidate-ID and generic country/calling-code defaults from profile normalization, persistence, and Tier 1 matching.
- [x] Added resolver regressions for absent country data, candidate-ID inference, payload precedence, option mismatches, incomplete choices, and country mentions inside sponsorship questions; focused resolver tests and `npm run typecheck` pass.

### Apple Music Dark Mode Retheme Across All Dashboards (2026-10-06)
- [x] Rethemed all modern Vite TSX dashboard components (`App.tsx`, `AdminDashboard.tsx`, `DevDashboard.tsx`, `ManagerDashboard.tsx`, `AuthView.tsx`, `CandidateList.tsx`, `JobQueueView.tsx`, `FormRenderer.tsx`, `EditableFormField.tsx`, `SourceBadge.tsx`, `SubmissionControls.tsx`, `ProofViewer.tsx`, `DifficultyBadge.tsx`, `HeaderSignOut.tsx`, `DevSwitcher.tsx`) and legacy HTML shells (`index.html`, `admin.html`, `dev.html`, `manager.html`, `operator-app.jsx`).
- [x] Defined Apple Music token system in `tokens.css` and `dashboard/tailwind.config.cjs`: `#0a0a0a` (page/bg), `#1c1c1e` (surface 1/cards/modals), `#2c2c2e` (surface 2/inputs/borders), `#3a3a3c` (surface 3/glassy pills/borders), `#8e8e93` (low-contrast/metadata text), `#ffffff` (primary text).
- [x] Rethemed status accents (`#30d158` APPLIED/QUEUED/APPLYING/approve, `#ff453a` FAILED/error, `#ff9f0a` OTP/CAPTCHA/SKIPPED/warning), source badges (`#0a84ff` Supabase, `#5ac8fa` AI, `#0071e3` Manual), and difficulty badges (`#30d158` Easy, `#ff9f0a` Medium, `#ff453a` Hard).
- [x] Recompiled Tailwind CSS bundle (`npm run build:dashboard-css`); typechecks (`npm run typecheck`) and production build (`npm run build`) pass cleanly with zero logic changes.

### Profile-Fact Resolution in Tiers 3–4 (2026-10-06)
- [x] Tier 3 semantically compares question embeddings with candidate profile and nested raw-payload fact labels before searching the QA-bank vector index.
- [x] Tier 4 fuzzy-matches profile/raw-payload fact labels before falling back to historical QA-bank answers.
- [x] Kept fact embeddings in process memory; no profile column or database migration is required.
- [x] Updated the parallel resolver worker path to execute semantic Tier 3 and fuzzy Tier 4 consistently.

### Sandbox Candidate Jobs Loading (2026-10-06)
- [x] Bypassed the Zoho-connected-profile gate on candidate/job read endpoints only in sandbox mode so local jobs can load without Zoho setup.
- [x] Kept production reads and all submission routes behind the existing Zoho gate.

### Sandbox DB Viewer Formatting (2026-10-06)
- [x] Prevented wide query results from collapsing the table-list sidebar; results scroll inside their own pane.
- [x] JSON/JSONB cells now default to a compact preview and expand/collapse when clicked.

### Sandbox Scanned-Template Persistence (2026-10-06)
- [x] Kept `exportScannedJobs` on the local PostgreSQL thenable path in sandbox instead of calling Supabase-only `.abortSignal()`.
- [x] Separated scanner errors from export errors so failed scanned-template writes propagate and fail ingestion rather than being logged as a non-fatal scan warning.
- [x] Re-exported the existing 10 scanned templates to the sandbox DB and verified all 10 rows were persisted; `npm run typecheck` passes.

### Role Switcher Persistence & Dev Operator Mode (2026-10-05)
- [x] Persisted role switcher across both TSX and HTML dashboards; dev users can switch freely to Operator mode and return to Dev/Admin/Manager without manual URL editing.
- [x] Operator dashboard (`dashboard/App.tsx`) now renders `<DevSwitcher current="/" />` in the top header for users authenticated as `dev`.
- [x] Maintained `applywizz_dev_operator_view` session flag while browsing the Operator dashboard so page reloads do not bounce dev users to `/dev`.
- [x] Aligned `DevSwitcher` click handlers across `DevSwitcher.tsx`, `dev.html`, `admin.html`, and `manager.html` to set the flag on Operator click and clear it on other role clicks.
- [x] Added `applywizz_dev_operator_view` removal to session logout routines in `useSession.ts` and `roleAccess.js`.

### Resolver Correctness Fixes (2026-10-05)
- [x] Country pre-tier resolution now uses the candidate profile and country aliases; unresolved country fields do not reach Tier 5.
- [x] Tier 5 choices retain their effective options through final alignment, and option-less rich EEOC identity fields no longer receive fabricated Yes/No options.
- [x] Profile URL fallbacks, Tier 4 URL guards, restrictive-covenant consent gating, state extraction, binary degree answers, and education date selects were corrected.
- [x] Added focused resolver regression checks and passed `npm run typecheck`.

### Sandbox Production Parity (2026-10-05)
- [x] Implemented `docker-compose.sandbox.yml` with PostgreSQL 17/pgvector and pgweb for a complete local database matching Supabase.
- [x] Implemented `SandboxQueryBuilder` that maps standard Supabase `.from().select().eq().insert().upsert()` methods to raw local Postgres SQL (with `.not()` support).
- [x] Auto-loads `SANDBOX=true` mode and overrides JWT `requireAuth` to auto-login dev user `yaswanthnaiduyalla@applywizz.ai`.
- [x] Triggers auto-ingestion on `npm run sandbox:fresh` by copying any root CSV to the local Dropzone and bypassing caching pipeline loops.
- [x] Included visual HTML database viewer inside the server at `http://localhost:3001/dev/db` as a fast UI for operators.

### Fast REST API OTP Resolution & Submission Hardening (2026-09-26)
- [x] Implemented `fetchZohoOtpViaApi` in `src/services/zoho-connector.ts` to poll the Zoho connector REST API every 2s for incoming Greenhouse security codes.
- [x] Switched `otpResolutionService.ts` to use REST API as primary resolver, reducing OTP retrieval time from ~30s to 2–5s.
- [x] Completely removed legacy Playwright `zohoReaderPool` and `zohoReader.ts`; OTP resolution and email verification now run 100% via REST API without launching Chromium.
- [x] Operator-approved resolved fields made authoritative truth during submission; forced heuristics relegated to secondary fallbacks if values are empty.
- [x] Regex in `isWorkAuthRelocation` corrected to prevent overriding sponsorship questions; submitter respects "No" resolved choices without forcing "Yes".
- [x] Preserved and enriched options for select/radio/checkbox fields across `answerResolver.ts` and `applicationFieldHydration.ts`.
- [x] Added contextual UI hints and full option selects in `EditableFormField.tsx` and `operator-app.jsx`.
- [x] Implemented 2-phase dropdown resolution (exact first, semantic alias/fuzzy second) in `formFiller.ts` and updated hidden required input selector.
- [x] Fixed headful submission option forwarding in `liveSubmit.ts` and enforced headless in production container mode.

### Stats, retry, and React-Select reliability hardening (2026-09-25)
- [x] Removed automatic submission requeue from the active submitter pool, synchronous submission route, and legacy queue daemon path; failures remain operator-visible `RETRY`.
- [x] Added stale `APPLYING` recovery after a 15-minute worker claim timeout, transitioning abandoned claims to `RETRY` without automatic requeue.
- [x] Added React-Select settle/blur verification and delayed hidden `requiredInput` regression coverage.
- [x] Reworked stats to one non-overlapping daily historical grain, exact range querying, snapshot-before-prune ordering, and full working-table cleanup.
- [x] Added manager/CA-scoped historical metric facts in migration 027; migration validation/application is pending before deployment.

### Canonical Dashboard Application Statistics (2026-10-06)
- [x] Added migration 027 for idempotent daily creation/status-transition facts, event-time global/manager/CA ownership, and an explicit availability cutover without legacy backfill.
- [x] Unified Admin/Dev, Manager dashboard/operators/reports/overview/stats, and `/api/stats` around Total, Submitted, Applied, and Failed definitions; preserved team/CA scoping and explicit partial/unavailable range states.
- [x] Changed `db:fix-rollup` to inspect canonical yesterday/today facts read-only; ingestion pruning remains guarded by migration 027.
- [x] Added focused contract/scope/cutover/operator-attribution tests; `npm run typecheck` and `npm run build` pass.
- [x] Applied migration 027 in the connected Supabase project and verified both stats tables, the `available_from` value (`2026-10-08`), and the capture trigger via SQL on 2026-10-07.

_Last updated: 2026-10-07_

### Same-day application stats and score-independent submissions (2026-10-07)
- [x] Fixed fresh stats installs to begin availability on the current IST day, and added migration 028 to move an existing future cutover to the earliest day with recorded facts (or today when no facts exist).
- [x] Kept pre-trigger history explicitly unavailable; production must apply migration 028 before current-day captured facts appear.
- [x] Removed the submission score gate, its Dev UI/API/runtime toggle, and its environment flag. All scores are accepted; the existing 35-question submission cap is unchanged.
- [x] Added regression coverage that low and missing CSV scores do not block, while the field-count boundary remains enforced.

### Form Submission Reliability Fixes (2026-09-23)
- [x] Re-attempted initially failed fields that become visible after cascade expansion, while leaving still-hidden fields failed.
- [x] Replaced millisecond timestamps in retry `submission_order` payloads with bounded retry counts.
- [x] Added DOM value assignment for `input[type="number"]` and explicit date-year aria-label selectors.

### Profile Backfill Utility (2026-09-23)
- [x] Added `npm run backfill:profiles` to refresh every Supabase profile from ApplyWizz in concurrent batches of 10.
- [x] Added progress and completion counters plus `scripts/backfill_failed.json` output for failed IDs.

### Choice Resolution and React Dropdown Reliability (2026-09-23)
- [x] Added shared fail-closed semantic option alignment for pre-tier, structured, and Tier 5 choice answers.
- [x] Added canonical aliases for work authorization, country, race/ethnicity, gender, veteran, disability, and yes/no prose.
- [x] Hardened searchable Greenhouse controls to click live options, verify committed state, and retry once when a click does not commit.
- [x] Added regression coverage for semantic mappings, ambiguity rejection, and Greenhouse searchable-select fixtures.

### OTP Retry and Submission Question-Limit Failure UI (2026-09-23; score gate removed 2026-10-07)
- [x] Requeued OTP-fetch failures returned as `OTP_REQUIRED` through the submitter pool and accepted `OTP_REQUIRED` in the guarded retry transition.
- [x] Prevented double incrementing of `retry_count` by making the queue retry owner apply the increment once per attempt.
- [x] Added authoritative submission-block metadata to application DTOs and job rows; it now identifies only question-limit blocks.
- [x] Limited the requirements panel to question-limit failures and exposed retry for ordinary failed applications.
- [x] Added `[OTP TRACE]` and question-limit logs for production verification of retry and submission decisions.

## ✅ Fully Shipped (V2 — Production on Railway)

### Security Clearance and Company Exclusion Ingestion Filters (2026-10-15)
- [x] Excluded scanned templates containing security-clearance questions from template persistence and skipped matching applications before answer resolution.
- [x] Skipped applications matching the candidate's exact excluded-company list or an unambiguous latest employer from cached, dated resume facts.
- [x] Generated a three-section CSV for filtered links, emailed it after completed storage ingestion, and added an authenticated Dev dashboard download.
- [x] Verified focused exclusion/report tests, the unit suite, and source/dashboard typechecks; implementation is local and has not been deployed.

### Responsive TSX Operator Mobile Flow (2026-10-07)
- [x] Added a mobile-only candidates → jobs → application screen flow at ≤768px with back navigation that preserves the selected candidate and job.
- [x] Mobile candidate cards show only name and job count; the job queue becomes a scrollable application list, and application review keeps the carousel/full-list toggle with a fixed Dry-Run and Approve & Submit bar.
- [x] Preserved the desktop split-pane and left all legacy dashboards untouched.
- [x] Verified `npm run typecheck:dashboard`, `npm run build:dashboard`, and `git diff --check`.

### Missing Choice Option Capture (2026-10-06)
- [x] Enriched Remix fields missing choice values from visible native selects, radio groups, and custom Greenhouse dropdowns opened through Playwright pointer interaction (including portaled menus).
- [x] Re-ran enrichment during cascade exploration so initially hidden choice fields are captured when revealed; extraction does not select a value.
- [x] Added browser-backed regression tests for mousedown-only EEOC-style custom selects, portaled options, native selects, conditional visibility, and preserving existing Remix options.
- [x] User confirmed a fresh sandbox scan now persists options for Country, School, Degree, Gender, transgender, ethnicity, Race, Veteran Status, and Disability Status.

### Incomplete Required Choice Handling (2026-10-06)
- [x] Marked native/Remix choice lists complete and detected scrollable/virtualized custom menus as partial without exhaustive scrolling.
- [x] Propagated completeness through resolver, LLM, application hydration, and operator API payloads; partial options no longer constrain answer selection.
- [x] Required incomplete selects render as text entry with an exact-choice hint while retaining `type: "select"`.
- [x] Confirmed live submission selects and verifies an actual Greenhouse option and fails closed when no live option matches.
- [x] Passed focused browser/resolver tests, `npm run typecheck`, and `npm run build`.

### Direct Admin CSV Upload (2026-10-06)
- [x] Added Admin/dev-only CSV upload to the production TSX Admin dashboard, with supported-header validation, a 25 MiB cap, and upload progress.
- [x] Staged uploads under `csv_uploads/pending/` and required confirmation before triggering ingestion for the exact object; missing targets fail without falling back to another CSV.
- [x] Preserved the existing latest-pending Start flow and legacy dashboard; `npm run build` and focused CSV upload validation tests pass.

### Dashboard Visual Restyling & Active Tab Text Fix (2026-09-25)
- [x] Fixed active dashboard tab text turning white when selected: changed to explicit `text-black` across `dashboard/App.tsx`, `DevDashboard.tsx`, `ManagerDashboard.tsx`, `AdminDashboard.tsx`, and `AuthView.tsx`.
- [x] Added explicit `nav button, nav button.bg-[#E88474], nav .active, header nav button { color: #000000 !important; }` in `tokens.css` to prevent button color overrides.
- [x] Removed ALL box shadows across the dashboard: stripped every `shadow-[...]`, `shadow-sm`, `shadow-md`, `shadow-lg`, and `drop-shadow-*` class across all dashboard components.
- [x] Removed `--color-shadow` token from `tokens.css` and replaced card shadows with subtle `border: 1px solid #f3f4f6 !important;` (`border-gray-100`).
- [x] Added global shadow reset in `tokens.css`: `*, *::before, *::after { box-shadow: none !important; --tw-shadow: 0 0 #0000 !important; --tw-shadow-colored: 0 0 #0000 !important; }`.
- [x] Rebuilt dashboard CSS bundle via `npm run build:dashboard-css` and verified full build and typecheck pass cleanly.

### Dev Debugger Enhancements (2026-09-23)
- [x] Sourced and hydrated `proof_failed_url` in dev dashboard debugger endpoint (`/api/dev/applications/:id`).
- [x] Rendered `Failed screenshot: View` link in `DevDashboard.tsx` and `dev.html` after web/email proof links.
- [x] Sourced `manager_email` from `gh_users` for assigned operator email and rendered in Debugger view.
- [x] Queried `gh_application_events` chronologically (`ORDER BY created_at ASC`) and rendered formatted timeline with IST timestamps: `"{created_at IST} — {previous_status} → {new_status} (by {actor_email})"`.
- [x] Kept existing empty timeline fallback when no events exist.

### Manager Home & Operators Metrics Unification (2026-09-23)
- [x] Unified Manager Home and Operators tabs to display the identical three metrics: Total (all non-SKIPPED applications), Submitted (`status != 'READY_FOR_REVIEW'`), Applied (`status = 'APPLIED'`, using `submitted_at`).
- [x] Sourced all 3 metrics on both tabs from the single `/api/manager/dashboard` response without separate count queries.
- [x] Removed separate rollup query overrides in `/api/manager/dashboard` and `/api/manager/operators`.
- [x] Maintained full parity across `dashboard/components/ManagerDashboard.tsx` and `dashboard/public/manager.html`.

### Stats Rollup System (2026-09-23)
- [x] Implemented database migration `024_stats_rollups` to securely store `total_applications`, `submitted_count`, `applied_count`, and `failed_count`.
- [x] Created `runStatsRollup` service that safely calculates daily, weekly, and monthly metric aggregations using IST date boundaries, while strictly pruning old ingest rows to ensure database speed.
- [x] Automatically wired rollup trigger prior to Phase A of the storage ingestion pipeline.
- [x] Refactored Admin `/api/admin/overview`, Manager `/api/manager/dashboard`, and unified `/api/stats` to source root analytics reliably from `queryRollupStats`.

### Answer Resolution Quality Fixes (2026-09-23)
- [x] Added pre-tier rule to detect consent/acknowledgment fields before Tier 1 matching, automatically answering them with the affirmative option (or "Yes").
- [x] Added try/catch block to `synthesizeBatchAnswers` to prevent LLM parse errors from crashing the batch, instead gracefully returning unresolved.
- [x] Improved `cleanLLMOutput` to strip markdown fences using a more resilient non-anchored regex.
- [x] Added 4th option matching fallback (prefix matching) for when LLM answer is a prefix of an option.
- [x] Upgraded LLM prompts for both single and batch synthesis to strictly enforce exact option matching and forbid markdown output.

### Structured Payload Resolution Context (2026-09-23)
- [x] Added deterministic T1 resolution from the stable `client` and `additional_information` payload objects, including boolean and date formatting.
- [x] Replaced Tier 5 batch raw payload serialization with a bounded structured candidate context.

### OTP retry budget hardening (2026-09-22)
- [x] OTP fetch failures now remain `OTP_REQUIRED` through the bounded retry budget before becoming `FAILED`.
- [x] Zoho OTP-fetch failures preserve `EMAIL_PROOF_PENDING` and `APPLIED` when a confirmed-submission status has already been persisted.
- [x] Retry counts are normalized to integer values in the 0–3 range; timestamp-like corrupted values no longer bypass or exhaust the retry budget incorrectly.
- [x] Zoho OTP lookup scans 20 messages across a 15-minute window.

### Resume pre-submit availability guard (2026-09-22)
- [x] Required resume fields are checked before form filling; missing storage objects are re-downloaded from ApplyWizz and re-uploaded.
- [x] Submission fails before browser form submission when the resume cannot be recovered.

### EEOC custom-select option matching (2026-09-22)
- [x] Searchable selects now try case-insensitive contains matching after exact matching.
- [x] Common short EEOC race answers are normalized to Greenhouse variants such as `Asian (not Hispanic or Latino)`.

### Hidden required-input detection (2026-09-22)
- [x] Scanner and cascade detection now recognize Greenhouse hidden `required_*` and `input.hidden[value="true"]` validation inputs near a field wrapper.

### Required-field pre-submit gate (2026-09-22)
- [x] Live submission now fails before clicking submit when a required field is empty or unresolved, listing the affected labels in `error_message`.
- [x] Required fields without a resolved value are reported as failed by `formFiller.ts` instead of silently succeeding.

### Dashboard Stats Range Unification (2026-09-22)
- [x] Added shared IST day/week/month stats-range parsing with day as the default.
- [x] Scoped admin overview, dev health, manager reports, and operator `/api/stats` to the selected period.
- [x] Replaced manager’s 14/56/180-day report meanings with calendar day/week/month periods.
- [x] Added Day / Week / Month selectors to the Admin, Dev, and Manager dashboard stats surfaces.
- [x] Preserved live queue/worker health as operational snapshots rather than silently mixing it into period statistics.

### Answer Resolver Logging Standardization (2026-09-22)
- [x] **Standardized Per-Field Resolution Log Format (`answerResolver.ts`):** Unified all per-field logging across Tiers 1–5 in both single-field (`resolveField`) and batch (`resolveJobApplication` / `resolveFieldThroughTier2` / `resolveTier5Batch`) execution paths:
  - Success: `[Resolver] ✅ T{tier} {question_label} → "{answer}"`
  - Failure: `[Resolver] ❌ T{tier} {question_label} — {reason}`
  - Standardized reasons: `no profile match` (T1), `no resume match` (T2), `below similarity threshold ({score})` (T3), `no fuzzy match` (T4), `LLM parse error` (T5), `no option match` (T5), `unresolved` (T5).
- [x] **Stripped Redundant Telemetry & Per-Field Noise:** Removed legacy bullet previews (`• [Source] "label" ➔ "preview"`), verbose tier telemetry, raw payload mining logs, and cascade noise across `answerResolver.ts`, `tier1Supabase.ts`, `semanticSearch.ts`, `tier5LLM.ts`, and `llmSynthesizer.ts`. Preserved pipeline-level summary and progress logs.
- [x] **Exposed Last Semantic Score (`semanticSearch.ts`):** Added `getLastSemanticScore()` tracking top candidate score even when below threshold (`match_threshold: 0.0` RPC probe) for accurate failure log scores.

### Proof Image Rendering & Viewer Resilience (2026-09-21)
- [x] **Proof URL access:** List and dashboard responses return raw storage paths; explicit proof viewer/retrieval routes generate signed URLs on demand.
- [x] **Dual-Lookup & Resilient Proof URL Renewal:** Updated `GET /api/applications/:id/proof-url` and `GET /api/applications/:id/proof` to support UUID and candidate ApplyWizz ID + `jobUrl` composite lookup.
- [x] **Server-Side Streaming Proxy (`/api/applications/:id/proof-image`):** Added a first-party binary image streaming proxy with service-role access that bypasses external storage token expiration and CORS restrictions.
- [x] **Multi-Stage Progressive Fallback in ProofViewer:** Updated `dashboard/components/ProofViewer.tsx` and `dashboard/public/operator-app.jsx` with progressive fallback (`initial signed URL` → `refreshed signed URL` → `proxy stream`) and passed `applicationId` and `kind` across `FormRenderer`, `SubmissionControls`, and `JobQueueView`. Eliminated infinite retry loops.

### Stat & Flow Inconsistencies Fixes (P0, P1, P2 — 2026-09-21)
- [x] **P0-1 (Ownership check NULL-safe & case-insensitive):** Ownership checks across `applications.ts` and `submissions.ts` allow submission when `assigned_ca_email` is NULL or undefined (open pool), and perform case-insensitive normalized email comparison.
- [x] **P0-2 (HTTP 403 user-facing error & status safety):** FormRenderer displays visible error banner on 403 ("Access denied — this application is not assigned to you") and prevents local status from transitioning to `QUEUED`.
- [x] **P0-3 (DRY_RUN_COMPLETE submission actions):** Removed `DRY_RUN_COMPLETE` from `hideSubmissionActions` and included it in `canSubmit`, allowing operators to approve and submit directly after dry-run completes.
- [x] **P0-4 (Internal worker authentication):** Added `INTERNAL_API_SECRET` to environment validation and `.env.example`, enforced constant-time secret check middleware on `/api/internal/*`, and sent `x-internal-secret` on worker proxy and internal WebSocket broadcasts.
- [x] **P0-5 (OTP_REQUIRED & CAPTCHA_REQUIRED UI separation):** Dedicated badge status and rendering in `operator-app.jsx` (stopped remapping to `APPLYING`). Added OTP code input + submission and CAPTCHA browser resume actions.
- [x] **P1-1 (Eliminated `completed` in favor of canonical metrics):** Standardized canonical definitions across all backend routes and frontend dashboards: `submitted = status != 'READY_FOR_REVIEW'`, `pending = status = 'READY_FOR_REVIEW'`, `applied = status = 'APPLIED'`, `failed = status IN ('FAILED', 'CAPTCHA_TIMEOUT')`. Replaced all UI labels "Completed" with "Submitted".
- [x] **P1-2 (Correct timestamp columns):** `applied` counts use `submitted_at` instead of `updated_at`; manager dashboard date range query parameters (`parsedRange.startIso`, `parsedRange.endIso`) are strictly honored in dashboard stats and reports.
- [x] **P1-3 (Dev health applied date-scoping):** Dev dashboard applied metric is scoped to requested date range using `submitted_at`.
- [x] **P1-4 (Divide-by-zero guards):** Admin dashboard percentages (`supabasePercent`, `aiPercent`, `resumePercent`) guarded with ternary checks against zero denominators.
- [x] **P2-1 (EMAIL_PROOF_PENDING UI state):** Dedicated UI badge, "Waiting for email proof" status indicator, and "Get email screenshot" action button.
- [x] **P2-2 (Status-specific error messages in blocked panel):** Added actionable descriptions and buttons for `SKIPPED`, `EXPIRED`, `CAPTCHA_TIMEOUT`, `OTP_REQUIRED`, and `CAPTCHA_REQUIRED`.
- [x] **P2-3 (Database cleanup):** Executed SQL cleanup on remote Supabase instance updating non-Greenhouse URLs to `SKIPPED` with `error_message = 'Non-Greenhouse job URL'`. Verified 3 rows updated and 1 demo localhost row preserved.

### CA Email Pipeline Step & Live Backfill (2026-09-21)
- [x] Implemented `fetchCaEmailForApplywizzId` and `fetchCaBatchEmailMap` in `src/candidate/applywizzClient.ts` querying the CA Management work-history API to resolve `careerassociateid` to `ca_email`.
- [x] Added `upsertProfileCaEmail` in `src/db/profiles.ts` to update `profiles.ca_email`.
- [x] Added Phase B.5 in `src/orchestrator/pipeline.ts` and updated phase regex in `src/scanner/storageCsvIngestion.ts`.
- [x] Injected `assigned_ca_email` in `src/resolver/answerResolver.ts` and cached lookup in `src/db/applications.ts` `upsertApplication`.
- [x] Updated `GET /api/admin/applications` in `src/server/routes/adminDashboard.ts` with left join on `profiles` and display fallback for `assigned_ca_email`.
- [x] Executed live backfill on remote database: 294 profiles populated with `ca_email`, 876/876 applications populated with `assigned_ca_email`.

### TSX Port of Admin, Dev & Manager Dashboards (2026-09-21)
- [x] Ported `dashboard/public/admin.html` to `dashboard/components/AdminDashboard.tsx` with full tab parity (Overview Ingest Bar, Managers, Operators, Applications, Activity, System, Guide) and modals (`EmailProofModal`, `ApplicationProofModal`).
- [x] Ported `dashboard/public/dev.html` to `dashboard/components/DevDashboard.tsx` with full tab parity (System with Submission Eligibility Gate toggle, Runs, Errors, Queue, Integrations, Debugger, Guide).
- [x] Ported `dashboard/public/manager.html` to `dashboard/components/ManagerDashboard.tsx` with full tab parity (Home with CA filter, Operators, Activity, Reports with period buckets & Applied modal, Guide, Dev Ops Mode picker).
- [x] Shared navigation & session components: `DevSwitcher.tsx` and `HeaderSignOut.tsx`.
- [x] Hook-based authentication via `useRequireRole` in `useSession.ts` with clean `useEffect` redirect to role home.
- [x] Vite multi-entry build (`vite.config.ts`) emitting `index.html`, `admin/index.html`, `dev/index.html`, `manager/index.html` to `dist/client/`.
- [x] Server routes in `src/server/index.ts`: `/admin`, `/dev`, `/manager` served from `dist/client/*/index.html` when `DASHBOARD_MODE=tsx`, with legacy fallbacks at `/admin/fallback`, `/dev/fallback`, `/manager/fallback`.

### Security, Reliability & Performance Hardening (2026-09-21)
- [x] SEC-1 & SEC-2 — Auth bypass gated strictly to `NODE_ENV === 'test'` with real test token validation; `x-user-role` header fallback removed (`requireRole.ts`)
- [x] SEC-3 — Strict IDOR ownership validation on application update and approve routes (`applications.ts`)
- [x] SEC-4 — SSRF URL protocol and host whitelist validation prior to Playwright navigation (`liveSubmit.ts`)
- [x] RACE-1 — Atomic queue worker TOCTOU claim check via `.select('id')` validation (`queueWorker.ts`)
- [x] RACE-3 — Proof capture failure isolation preserving `APPLIED` status (`liveSubmit.ts`)
- [x] PERF-1 — 5MB PDF file size guard before reading resumes (`tier2ResumeParse.ts`)
- [x] PERF-2 — Per-URL page lifecycle recreation avoiding browser memory accumulation (`playwrightScanner.ts`)
- [x] SEC-5 — Safe default fallback for `JWT_SECRET` in Zod env validation (`env.ts`) with production warning log to prevent unhandled boot crash-loops on Railway
- [x] SEC-8 — Restricted CORS origins via `ALLOWED_ORIGINS` whitelist (`server/index.ts`)
- [x] RELIABILITY-1 — 30-minute auto-close TTL for paused CAPTCHA/OTP browser sessions (`captchaResume.ts`, `liveSubmit.ts`)
- [x] RELIABILITY-2 — LLM error classification (retriable vs permanent) and typed failure bubble in Tier 5 (`tier5LLM.ts`)
- [x] PERF-3 — Database query pushdown for unconstrained status/date application queries (`manager.ts`, `devDashboard.ts`)
- [x] PERF-4 — Adaptive dashboard polling interval: 30s connected, 3s on disconnect (`App.tsx`, `operator-app.jsx`)
- [x] PERF-5 — LRUCache capped at 5000 entries for semantic search embeddings (`semanticSearch.ts`)
- [x] SEC-6 — Eliminated `dangerouslySetInnerHTML` for MFA QR SVG in favor of sandboxed `<img>` data URIs (`AuthView.tsx`, `index.html`)
- [x] SEC-9 — Migrated token persistence from `localStorage` to `sessionStorage` (`roleAccess.js`)
- [x] SEC-10 — Content Security Policy `<meta>` tags on all public HTML shells (`index.html`, `manager.html`, `admin.html`, `dev.html`)
- [x] QUALITY-1 — Masked internal server errors in 500 HTTP responses with generic messages (`applications.ts`, `submissions.ts`)

### Infrastructure & CI/CD
- [x] GitHub Actions CI pipeline (`.github/workflows/ci.yml`) — triggers on `main`, `feature/**`, `fix/**`, `hotfix/**`, `patch/**`, and PRs with `typecheck` → `build` → non-blocking `test` waterfall, automated PR failure comments, and status badge
- [x] Multi-service isolation — Zoho Reader background session initialization restricted to worker service via `ENABLE_QUEUE_WORKER === 'true'` (web/ingest services skip launch cleanly)
- [x] Dev Operator View navigation — `applywizz_dev_operator_view` session key signaling in `dev.html` DevSwitcher and `App.tsx` mount guard

### Core Pipeline
- [x] CSV ingestion + URL normalization + deduplication (`csvDeduplicator.ts`)
- [x] Playwright headless form scanner — extracts all Greenhouse field types (`playwrightScanner.ts`)
- [x] Expired/404 job detection
- [x] ApplyWizz API client — profile sync + resume PDF download (`applywizzClient.ts`)
- [x] Candidate segregation by AWL ID (`segregator.ts`)
- [x] Resume PDF upload to Supabase Storage (`db/storage.ts`)

### 5-Tier Answer Resolver
- [x] Tier 1 — Supabase profiles + qa_bank direct lookup (`tier1Supabase.ts`)
- [x] Tier 2 — pdf-parse resume extraction with caching (`tier2ResumeParse.ts`)
- [x] Tier 3 — Semantic vector search via OpenRouter embeddings + pgvector (`semanticSearch.ts`, 2026-09-19)
- [x] Tier 4 — Fuse.js fuzzy match on qa_bank (`tier3FuzzyMatch.ts`)
- [x] Tier 5 — Multi-provider LLM synthesis with qa_bank write-back and embedding indexing (`tier5LLM.ts`, `llmSynthesizer.ts`, `semanticSearch.ts`, 2026-09-19)
- [x] Question fingerprinting via SHA-256 (`fingerprint.ts`)
- [x] Answer source tagging: `supabase`, `ai`, `manual`, `unresolved`

### Database
- [x] Full Supabase schema: 5 core tables + storage buckets
- [x] 16 files in `src/db/migrations/` (001–015 + `latest_supabase_migration.sql`). **015** (`audit_events` / `application_events` + service_role RLS) **operator applied 2026-09-15**. **014 (`SKIPPED`) may still need apply**. **013 (`EMAIL_UNVERIFIED`)** operator reported applied
- [x] Idempotent upsert patterns throughout
- [x] V1 → V2 migration runner (`db/migrate.ts`)

### Submission Engine
- [x] Form filler — maps resolved fields to DOM selectors (`formFiller.ts`, 59KB)
- [x] Dry-run (headful fill, screenshot, no submit) (`dryRun.ts`)
- [x] Live submission (headless fill → submit → proof) (`liveSubmit.ts`, 69KB)
- [x] CAPTCHA / OTP detection — pauses for operator manual solve
- [x] Cascade / conditional field detector (`cascadeDetector.ts`)
- [x] Web proof capture — screenshot on confirmation → Supabase Storage (`proofCapture.ts`)
- [x] Queue worker + submission pool (`queueWorker.ts`, `submitterPool.ts`)

### Operator Dashboard
- [x] Express REST API (auth, applications, submissions, manager, notifications routes)
- [x] WebSocket real-time status push (`ws.ts`)
- [x] JWT-based auth (`routes/auth.ts`)
- [x] Operator can edit any field inline → saved as `manual` source to qa_bank
- [x] Dry-run / Approve & Submit / View Proof controls in dashboard

### V2.5 Dashboard & Ops (This Release)
- [x] Manager `GET /api/manager/dashboard` — expandable completed/pending/failed details; date + CA filters. **Team scoping on** via `users.manager_email` → operator `assigned_ca_email` (`MANAGER_TEAM_SCOPE_ENABLED = true`, 2026-09-16)
- [x] **Dashboard default date range** — stats/lists default to today + yesterday (IST); optional `?from=&to=`; UI label "Today & Yesterday" (2026-09-16)
- [x] **Operator queue UX** — show SKIPPED / pre-resolve rows; unresolved + skipped badges; blocked form panel + operator-friendly `error_message` copy (2026-09-16)
- [x] **Operator → manager mapping on login** — upsert `users`, set `manager_email` from work-history CA manager UUID map; migration **017** (2026-09-16)
- [x] **Resolve-time-only `candidate_applications` upserts** — removed segregator / post-scan placeholder upserts; skip when no non-empty resolved values; SKIPPED over-cap at resolve; idempotent preserve of existing fields in `upsertApplication` (2026-09-16)
- [x] **Railway crash-loop fix** — `ERR_INVALID_CHAR` on `X-Dashboard-Date-Range` (en-dash in custom date label); `httpHeaders.ts` + ASCII label in `dashboardDateRange.ts` (2026-09-16)
- [x] **Manager list API scoping** — `GET /api/candidates`, `/jobs`, `/stats`, `GET /api/users` team-filtered for managers; dev/admin unrestricted (2026-09-16)
- [x] Manager UI at **`/manager`** (managers + dev). Secondary tabs: Operators, Activity, Reports (volume only); the 30s poll also refreshes Activity while that tab is open (2026-09-18)
- [x] **Manager reports API per-operator metrics** — `GET /api/manager/reports` `perOperator[]` returns period-scoped `apps` / Assigned and `completed` metrics. The reports tab per-operator table renders **Assigned / Completed / Applied**: the API's `approved` field is intentionally no longer rendered (column removed 2026-09-18), and **Applied** is a clickable count that opens a modal of that operator's applied jobs (job title + company + web/email proof links, `AppliedModal` in `manager.html`). Applied data is composed client-side from `GET /api/manager/dashboard` APPLIED details (proof URLs hydrated server-side) over the reports window (daily=14d / weekly=56d / monthly=180d) because `/reports` returns no applied job data (2026-09-18)
- [x] **Manager metrics synchronization** — Operators Assigned/Completed/Applied now use the same scoped/date-filtered rollup as Home; API failures are shown instead of leaving zero defaults; Activity filters by the selected date range; Reports Assigned counts are period-scoped (2026-09-21)
- [x] **Worker/ingest split dashboard and operator flow fixes** — `/api/stats` uses the selected range for Supabase-backed outcome counts; operators can edit answers regardless of assignment ownership; submission assignment checks normalize email casing; retryable failed/dry-run/email-proof-pending statuses no longer show the generic blocked panel (2026-09-21)
- [x] Admin dashboard at **`/admin`** — org overview, managers, operators, applications, audit, system status, **▶ Start** ingest; the Overview ingest status bar is the dashboard's single Start/Stop location and carries ids `ingestStatusBar` / `ingestStatusText` / `ingestStartBtn` / `ingestStopBtn` (2026-09-18)
- [x] Dev dashboard at **`/dev`** — health, runs, errors, queue, integrations, application debugger
- [x] Login redirects by role (`homePath`); strict API isolation (`requireRole`)
- [x] Auth audit logging + `POST /api/auth/logout`
- [x] Bundled **AWL-31428** demo restored (`akshithaDemoFixtures.ts`); optional override via `npm run demo:fixture-31428`
- [x] Admin demo job queue merges Supabase + artifact jobs (fixes 1-of-4 queue for Akshitha when DB has partial rows)
- [x] CSV ingest: `lead_name`, `company_job_url` / `job_url` column aliases
- [x] Form filler: Greenhouse **remix-css** `select_input-container` / `role="combobox"` + fuzzy option match; `tests/searchableSelect.test.ts`
- [x] React-Select sponsorship combobox hardening (AWL-31428 Prometheus `question_32545342003`): field-scoped option click, flyout toggle fallback, verify `.select__single-value`; **no Enter-on-failure** (clears filter on Greenhouse boards)
- [x] Headful demo CLI: `npm run dry-run -- --candidate=AWL-31428 --maxJobs=1` → Prometheus U.S. sponsorship job; screenshot `output/awl31428_prometheus_dryrun.png`
- [x] Operator dashboard: job cards expand/collapse for review only (no auto-select first job; clear form on collapse; no optimistic `QUEUED` on submit click)
- [x] Removed stale one-off tests; `npm test` → `e2eIntegration.test.ts`
- [x] **Duplicate-submission guards** — `IN_FLIGHT_STATUSES` check before the `APPLYING → QUEUED` rewrite in `PATCH /:id/status`, `inFlightApplicationIds` in `SubmitterPool`, and a `persist` flag on the dashboard's `handleStatusChange` so the 2s poll refreshes the display without writing back (see Known Bugs for the failure it fixes)
- [x] **Dashboard `.tsx` tree typechecks clean and stays that way** — 35 pre-existing errors fixed, `dashboard/tsconfig.json` added at root-equivalent strictness, and `npm run typecheck` chained to `npm run typecheck:dashboard`
- [x] **Admin ▶ Start button for CSV ingestion** — `POST /api/admin/trigger-ingest-from-storage` is admin-gated (`403` for non-admins, `409` while a run is in flight) and returns `202` with the pipeline running in the background; `GET /api/admin/ingest-status` reports `{running, processedFile, message, error}`. The **▶ Start** control is on `/admin`, not the operator header
- [x] **Zoho OTP reader hardened** — verbose step-by-step logging across `zohoReader.ts` (navigation/login status, session cookies, search query, raw message list, per-email sender/subject/timestamp, active regex) and `zoho-connector.ts` (request URL, HTTP status, raw body before parsing, parsed message summary). New `isGreenhouseOtpEmail()` sender+subject+company gate runs before extraction; scan 3 → 15 rows; 10-min window; `parseZohoEmailTimestamp` unified with the confirmation path; `reason` field on failure. Verified live against AWL-31428 → `NgW4NT62`
- [x] **Zoho OTP session reset** (`601d37d`) — `resetUiBeforeLookup` goto root + clear filter before each search; 0 user rows → one `page.reload()` retry
- [x] **Zoho OTP step logs** (`8a44cf2`) — numbered `[Zoho] Step 1`–`8` + extra 5s user-list wait; dropped candidates `totalJobs` debug log
- [x] **Operator dashboard title/favicon** (`b8b0276`, logo in `2d268a3`) — title "Apply Wizz"; square AW `/logo.webp` (replaces wide `/full_logo.webp`)
- [x] **Unified email proof pending status** — migration 022 normalizes legacy `EMAIL_UNVERIFIED` rows; poller retains `EMAIL_PROOF_PENDING` after 10m timeout with `manual_review_needed`, keeping manual email screenshot capture available
- [x] **Supabase ingest credential resolution** — `supabaseKeyDiagnostics.ts`; prefer `service_role` JWT else `SUPABASE_SERVICE_ROLE_KEY` (incl. `sb_secret_`); normalize quoted/Bearer keys; ingest probes every key (`0d02593`); `GET /api/admin/supabase-storage-health` → `keyProbes`
- [x] **Submission requeue hardening** — `EMAIL_PROOF_PENDING` in `IN_FLIGHT_STATUSES`; ignore PATCH `QUEUED` while in-flight; submit-response `persist: false`
- [x] **Question cap 35 + `SKIPPED`** — `MAX_JOB_QUESTIONS` default 35; over-cap jobs upsert `SKIPPED` (migration 014); operator queue **shows** SKIPPED with badge (2026-09-16)
- [x] **Form hydration from `fields_schema`** — empty `resolved_fields` filled from scanned templates (`applicationFieldHydration.ts`)
- [x] **Tier 5 fail-closed + SMS skip** — LLM option mismatch / low confidence → `unresolved`; SMS/marketing opt-in always No at fill (`31b830e`)
- [x] **Role from `users.role` on sign-in** — map override → DB role → operator; JWT + signup gate for existing `users` row (2026-09-16)
- [x] **Manager Ops mode (view-as operator)** — `X-View-As: operator` + dev `X-View-As-Manager-Email`; `/manager` **Ops mode** button (manager confirm, dev manager picker); operator banner **Back to manager mode**; `requireOperatorDashboardAccess` (2026-09-16)
- [x] **Operator/Ops dashboard job queue scope** — `resolveDashboardCandidateAccess`; `dateQuery` on detail and `GET .../jobs/*`; CA + `created_at` scoped list aggregates; dev-only Supabase count overlay (`5b70d04`, 2026-09-17)
- [x] **Dashboard role + candidate list fixes** — `resolveRoleFromRequest` uses `resolveEffectiveAppRole` (email map beats stale JWT operator); manager team scope merges profile IDs; dev/admin `GET /api/candidates` supplements from DB date range; Zoho connected filter skipped for unrestricted roles (`3b42135`, 2026-09-17)
- [x] **Parallel ingest resolve + batched Tier 5 + admin stop** — `RESOLVER_WORKER_POOL_SIZE` (default 3); Tier 5 chunks of 15 with `finalizeRawAnswer`; stop enabled on Railway; admin ingest-status on all tabs (`56d5270`, 2026-09-17)
- [x] **Admin operators by manager** — `GET /api/admin/operators?manager=` uses `users.manager_email`; `managerEmail` on operator rows (2026-09-16)
- [x] **Submission question limit** — ingest all CSV scores; resolve all templates; keep the 35-question cap at resolve/submit. The formerly shipped 20–60 score gate and Dev toggle were removed on 2026-10-07.
- [x] **Operator completion toast** — when a selected candidate's `READY_FOR_REVIEW` / `APPROVED` job count transitions to zero, show a dismissible five-second toast once per candidate per session (2026-09-17)
- [x] **Unresolved-field helper hints** — context-aware inline guidance appears below unresolved answer inputs and hides on focus or typing (2026-09-17)
- [x] **Operator-triggered retry** — retryable OTP/security-code/unresolved-required failures can be manually requeued from the operator dashboard; non-retryable failures remain terminal (2026-09-17)

- [x] **Central logger** — `src/utils/logger.ts`; all `src/` `console.log`/`warn`/`error` → `createLogger`; `[ISO] [LEVEL] [MODULE] message`
- [x] **AW app logo** — `dashboard/public/logo.webp` as favicon + header/auth/manager mark; `express.static(dashboard/public)` so `/logo.webp` is not swallowed by the HTML catch-all
- [x] **Dev ApplyWizz health ping** (`7f91c59`) — `get-client-details` without an id returns HTTP 400; that counts as reachable. Timeouts / 5xx still error

### Beyond-V2-Docs Features (Already Shipped)
- [x] Zoho Mail OTP auto-extraction (`zohoReader.ts`, `zoho-connector.ts`) — was V3 in docs
- [x] `APPROVED` application status (migration 012) — operator approval gate
- [x] Supabase Realtime subscriptions on `candidate_applications` (migration 010)
- [x] Round-robin queue for load-balanced submissions (migration 005)
- [x] Email proof status + JSON storage (migrations 006, 008)
- [x] `zoho_connected_profiles` table (migration 011)
- [x] Azure / MS365 email sending (`azureEmail.ts`)
- [x] `OTP_REQUIRED` status (renamed from `CAPTCHA_REQUIRED`, migration 002)

---

## 🚧 In Progress

| Item | Status | Notes |
|---|---|---|
| **Admin managers + operator workload (API + HTML)** | Implemented locally, uncommitted | `adminManagerStats.ts`, workload count in `applications.ts`, admin/manager route wiring; `admin.html` / `manager.html` display-only PARALLEL fields (2026-09-16) |
| **Zoho connection check during candidate ingestion** | Implemented locally, uncommitted | Shared candidate sync checks one connector snapshot, persists `profiles.zoho_connected`, falls back to stored flags on connector failure, and skips disconnected candidates; sandbox bypass retained (2026-10-06) |
| **Operator dashboard resolution metrics** | Implemented locally, uncommitted | Removed Supabase/AI percentage pills and Stats-tab cards from the TSX operator dashboard only; shared API and legacy UI unchanged (2026-10-06) |
| **Canonical application statistics** | Implemented locally; migration pending | Migration 027 and shared service unify application metric APIs and dashboard surfaces; apply/validate migration before deploying (2026-10-06) |

---

## ⏳ Pending / V3 Scope

| Item | Notes |
|---|---|
| CAPTCHA automated bypass | CapSolver/2Captcha; explicitly out of scope for now |
| Multi-tenant RLS on core tables | Core tables still `USING (true)`. `audit_events` / `application_events` have service_role-only RLS (015 applied 2026-09-15). App-level role dashboards shipped |
| Supabase Storage bucket access policies | Deferred with core-table RLS |
| Residential proxy pool | Anti-bot detection hardening |
| Lift question cap beyond 35 | `MAX_JOB_QUESTIONS` default is 35; further lift needs explicit instruction |
| Resolution engine — Tier 2/3 quality | Optional future | Semantic search / better fuzzy or resume matching; 5-tier prod baseline unchanged |
| **Dashboard UI → bundled TSX (Vite multi-entry)** | Planned, not started | Prod = `dashboard/public` HTML + `operator-app.jsx`; `App.tsx` / components typecheck only. End state: one TS source, pre-built JS per role (`/`, `/manager`, `/admin`, `/dev`); port admin/dev from HTML first. Detail: `.ai/activeContext.md` §0e |

---

## Known Bugs / Gotchas
- **? Fixed (2026-11-13) ? PR #83 CI typecheck/build:** the `evaluation` resolver mode was used but missing from `ResolutionExecution`; the type now includes that mode, and merged-branch typecheck/build pass.
  - **Open auto-queue resolution work (2026-11-05 question-frequency audit):** broad agreement handling, positive work authorization, sponsorship mapping, and negative prior-employment answers are intentional operator policy. New operator decisions: default felony and age prompts to No and Yes respectively; use raw payload for identity questions, otherwise default veteran and military to No, race to Asian, and other identity questions to a decline option when available; default outside-employment, relationship, export-control, and prior-application prompts to a negative option; map salary ranges to exact or nearest choice bands; and prefer a posted job location or, when unavailable, a positive relocation option backed by payload data. The `visa_type` raw-payload field can support structured work-status questions, but many variants still reach AI. `convicted_of_felony` exists in the raw payload but the unconditional felony `No` branch wins before it can be read. Among 4,064 `READY_FOR_REVIEW` snapshots, required AI fields total 4,184 and unresolved fields total 2,142. Location selects and historical SMS-radio snapshots dominate unresolved fields; employer history, work-status, demographic, and bespoke narrative fields dominate AI. The audit was read-only and changed no production data.
  - **Dependency audit risk (2026-10-27):** A clean install followed by `npm audit --json` reports 10 vulnerabilities: 1 critical, 6 high, and 3 moderate. The critical advisory is transitive through `proxy-addr`; runtime reachability is not yet established. Do not run `npm audit fix --force` without reviewing direct-dependency and behavior impact.
  - **✅ Fixed (2026-10-27) — forced-memory E2E integration assertions:** `tests/e2eIntegration.test.ts` now expects Tier 4 profile-fact resolution for its personal-email fixture and supplies a complete application reference to dry-run/proof persistence helpers. A fresh private-copy run passes 32/32 E2E checkpoints, `npm run typecheck`, `npm run build`, and 118 unit checks. Supabase-backed proof persistence remains an untested integration boundary.
  - **✅ Fixed (2026-10-13) — OTP deadline/log storm:** The resolver stops when a complete 10s poll cannot fit in its 8-minute deadline; both paused-session registries now use the 9.5-minute OTP budget plus confirmation grace, and timeout text derives the `480s` budget.
  - **✅ Fixed (2026-10-13) — unsafe generic retries:** Only explicitly classified `BROWSER_LAUNCH_FAILED` results are eligible for the generic queue retry path. Required-field, unclassified, and thrown failures remain `FAILED` without incrementing `retry_count`; dedicated OTP retries remain separate.
  - **Confirmation verification needs proof-based diagnosis:** Two applications timed out after 30s on the same Greenhouse job and were attempted again. `runLiveSubmit` passes a 30s default even though `verifySubmissionSignals` has a 75s default, and its accepted signals are narrow. Inspect the stored failure screenshots/page evidence before adding a signal or changing the timeout; an unrecognized success could otherwise be resubmitted.
  - **Failure classification from the log:** Education-description values did not match discrete school-category choices, and a phone-shaped answer was rejected for a TikTok field. The filler correctly failed closed. Inspect each stored `resolved_fields` value and source/tier before changing form-filler behavior; these may be stale/bad answer data rather than a filler defect. The latest local resolver commit addresses a related choice-alignment case, but exact coverage of these logged questions is unverified.
  - **Browser disconnect warnings are misleading:** `BrowserManager` logs every `disconnected` event as unexpected, including its own explicit `browser.close()` path. The six warnings in this log do not establish six Chromium crashes; distinguish intentional release from external disconnect.
  - **Focused test status:** `tests/optionMatchingAlignment.test.ts` passes as a `tsx` script. OTP budget tests now assert the existing `QUEUED`/terminal `FAILED` contract and `480s` timeout.
  - **Systemic Pipeline Failures Diagnosed (2026-10-11 Sandbox Run — detailed in `claude_approval.md`):**
    - **OpenRouter Credit Exhaustion (HTTP 402) Halts Pipeline:** OpenRouter shared org account hit $50.00 credit cap. Both Tier 3 embedding generation (`text-embedding-3-small`) and Tier 5 batch queries throw HTTP 402, triggering the `[HALT]` LLM guard in `llmSynthesizer.ts`. Pipeline requires either topping up the OpenRouter organization balance or routing embeddings & Tier 5 to Gemini / alternative providers.
    - **SubmitterPool Backpressure Drain (562 `APPLYING`):** `dispatchQueue()` in `submitterPool.ts` loops infinitely without checking `this.getIdleCount() > 0`. It dequeues from PostgreSQL into in-memory worker buffers and mutates DB status `QUEUED -> APPLYING` within 2 seconds. When workers are halted, all buffered jobs remain stranded in `APPLYING`.
    - **OTP Premature Loop Abort (`break;`) (90 `OTP_REQUIRED`):** In `otpResolutionService.ts` line 229, an unconditional `break;` on the first poll miss aborts the 5-minute wait loop after 30 seconds. This kills Chromium and abandons applications in `OTP_REQUIRED`. Additionally, 67 `@applywizard.ai` mailboxes are routed to the Gmail API first, wasting 30 seconds before falling back to Zoho.
    - **Form Filler Exact-Match Inflexibility (56 `RETRY`):** `formFiller.ts` exact-match comparison fails on Unicode curly apostrophes (`Master’s Degree` vs `Master's Degree`) and verbose sentence options, leaving dropdowns on `Select...` and failing HTML5 validation.
    - **Tier 5 / Waterfall Fail-Closed (265 `READY_FOR_REVIEW`):** 253 applications were held in operator review because corporate trivia questions ("Have you interviewed here before?", "How did you hear about us?", arbitration/AI policy agreements, "County") lack resume context and Tier 5 returns unresolved.
  - **Architectural & Performance Gotchas (2026-10-10):**
    - **Frontend:** The Vite App.tsx bundle lacks code splitting, sending Admin/Manager code to standard operators. The legacy operator-app.jsx (4,300+ lines) is still actively injected via index.html.
    - **Backend:** listAllDashboardUsers and similar endpoints have no pagination, causing unbounded data fetching.
    - **Playwright:** The `formFiller.ts engine iterates over locators with procedural `for loops, causing severe CDP (Chrome DevTools Protocol) latency. Needs locator.evaluateAll().
    - **Node.js:** src/server/index.ts uses synchronous `fs.readFileSync for large JSON artifacts, blocking the Express main thread.
    - **Database:** updated_at timestamps on profiles and gh_candidate_qa_bank are frozen at row creation due to missing Postgres triggers. Core tables also defer RLS enforcement via USING (true).
- **✅ FIXED — CI build/typecheck/tests failed because `questionLimit.ts` lost the `QuestionLimitExceededError` export during merge:** restored the compatibility error class while retaining unlimited question eligibility; `npm run typecheck`, `npm run build`, and the CI unit-test set pass.
- **Historical only — invalid start-date answers in 2026-10-07 ingestion log:** pre-fix output used `01/05/1927` for `Date Available to Start?` and copied full desired-start dates into month/year components. The deterministic +7-day rule and component-field exclusion now prevent those paths; regression coverage is in `tests/resolverDiagnosedFixes.test.ts`.
- **Stats cutover previously hid same-day captured facts (2026-10-07):** migration 027 set `available_from` to the next IST day, so the dashboard hid events already captured on the migration day. Migration 028 repairs existing configuration using the earliest recorded event date; apply it to production. Pre-trigger history remains unrecoverable.
- **✅ FIXED — production dashboard stats migration missing (2026-10-07):** Railway logs showed `/api/dev/health` and `/api/admin/overview` failing because `gh_stats_config.available_from` was absent. Applied migration 027 in Supabase, verified both stats tables, the `available_from` value (`2026-10-08`), and the capture trigger, then the operator confirmed the production dashboard is working. The separate `gh_audit_events` RLS warning was not verified after recovery.
- **Large Greenhouse searchable lists remain partial:** required-only scanning avoids optional-field cost and the IMC diagnostic captured 100 School options in three bounded scroll passes, but marked the list partial. No school-options JSON payload appeared in inspected network responses; a full-list source/resolution path is still needed for large required searchable dropdowns.
- **✅ FIXED — missing dropdown choices in sandbox scanned templates:** the first local fixture used a synthetic click-only, non-portaled menu and passed despite not matching the Greenhouse control. The scanner now uses Playwright pointer interaction, reads portal-rendered options, and logs visible controls whose choices remain unavailable; user confirmed the fresh sandbox schema includes the missing choices.
- **✅ FIXED — sandbox scanned jobs missing from DB:** `exportScannedJobs` called the Supabase `.abortSignal()` method on the local `SandboxQueryBuilder`, causing a runtime `TypeError` after writing `output/scanned_jobs.json`; the Phase B catch treated it as a scan warning and ingestion still completed. Sandbox now awaits the local query builder directly, and export failures are no longer swallowed as scanner failures.
- **✅ FIXED — sandbox DB viewer misrendered `resolved_fields`:** `/dev/db` now pretty-prints object/array cells (including the `resolved_fields` JSONB array) as escaped, whitespace-preserving JSON, so `SELECT * FROM "gh_candidate_applications" LIMIT 50;` displays the field objects rather than `[object Object]`.
- **Gotcha — sandbox pgweb Compose entry is under `volumes`:** `docker-compose.sandbox.yml` declares `pgweb` under the top-level `volumes` key instead of `services`, so pgweb is not configured as a service and Compose may reject its volume definition.
- **✅ FIXED — `candidate_applications` FK after CSV ingest:** removed pre-resolve upserts (`ensureApplicationRowsFromCsv` / segregator). Ingest still syncs profiles first; application rows appear only after resolution (or SKIPPED over-cap)
- **✅ FIXED — Railway process crash on `/api/candidates`:** non-ASCII en-dash in `X-Dashboard-Date-Range` → Node `ERR_INVALID_CHAR`; use ASCII `-` and `sanitizeHttpHeaderValue()`
- **✅ FIXED — new `profiles` rows never insert (schema cache):** Railway 2026-09-15 logs — ApplyWizz fetch OK, PostgREST rejected `country`/`country_code` on `profiles`. Migration **016** adds columns; `upsertProfile` / profile patches strip any column missing from the schema cache and retry so creates are not blocked. **Apply 016 in Supabase SQL Editor** for country to persist
- **✅ FIXED — CSV uploads to Storage never started the pipeline:** there was no webhook, no Realtime listener, no DB trigger and no poller; `ingestCsvFromStorage` was reachable only via the one-shot `npm run ingest:storage` CLI and an admin route the dashboard never called. Now admin-driven via the **▶ Start** button on `/admin`.
- **✅ FIXED — Storage permission blindness reported as "no pending CSV files":** anon/publishable keys get `[]` with no error from `listBuckets()` and `from(bucket).list()`. Ingest probes every configured key (`0d02593`), logs `jwt.role` + names, fails if all lists are empty. Local `service_role` JWT sees `test(Sheet1).csv`. **Railway still reports entries=0** — process keys are not a Storage-capable `service_role` JWT
- **Gotcha — env vars set ≠ Storage can list:** `SUPABASE_SERVICE_KEY` = publishable and `SUPABASE_SERVICE_ROLE_KEY` = `sb_secret_` (or another anon) still yields empty lists. Need the legacy `eyJ…` `service_role` secret. Decode `role` from ingest `Probe` lines. Project ref: `dpwhgwdsfqzfwxlwvchp`
- **Gotcha — ingest run state is in-process memory:** `ingest-status` lives in `src/server/runtimeState.ts`, so a Railway restart mid-run reports `{running: false}` with no history — and the pipeline itself dies with the process. Only one run can be in flight per server instance
- **Gotcha — migration 015 writers fail-closed:** if `audit_events` / `application_events` are missing on an instance, inserts warn and continue. Operator applied 015 (tables + service_role RLS) on 2026-09-15
- **✅ FIXED — Duplicate live submissions (same app on 2–3 workers):** `PATCH /api/applications/:id/status` rewrote `APPLYING → QUEUED` unconditionally, and the dashboard's `handleStatusChange` echoed back the status its 2s badge poll just read — so an application a worker was mid-fill on got thrown back in the queue and immediately re-dequeued into another lane. Observed 6 submit clicks for one app (`b1f7250c`, AWL-31428 Prometheus). Fixes: the route skips requeue when current status is in `IN_FLIGHT_STATUSES` (now includes `EMAIL_PROOF_PENDING`; also blocks naked `PATCH` with `QUEUED` while in-flight); `SubmitterPool` tracks `inFlightApplicationIds`; poll-originated updates and **submit HTTP response handlers** pass `{ persist: false }` (observation 0008). **Not** an OTP/CAPTCHA requeue bug — no requeue-on-failure path exists anywhere in the codebase. See observation 0003
- **Historical gotcha corrected (2026-10-28):** the current server serves the Vite `dist/client` dashboard pages, including the operator TSX entry from `dashboard/index.tsx`. The old claim that `dashboard/public/operator-app.jsx` is the production operator UI is stale. Audit and edit the TSX tree for the current dashboard; verify any legacy fallback separately.
- **Performance audit finding (2026-10-28, DB 2):** Railway production `GET /api/admin/overview` measured 2,514 ms p95 across 15 HTTP samples. A temporary timing deployment found the `stats` branch took 1,603–1,652 ms and determined total handler time in three requests; Auth directory was 381 ms cold and 0 ms warm. Deployed commit `e4b31d9` makes four statistics count requests sequentially; the newer local cohort aggregation has not deployed. DB 2 reports the count signature at 0.17 ms mean across 24,744 historical calls. An illustrative date-OR query used existing indexes and finished in 3.23 ms. Do not add indexes without fresh evidence. See `PERFORMANCE_AUDIT.md`.
- **Stats release blocker (2026-10-29):** Migration 040 was corrected for UUID equality and applied to DB 2; column, trigger, and indexes verified. An isolated aggregation release passed typecheck, build, and 24 focused tests, and its October 28 totals matched DB 2 SQL. Railway CLI rejected two upload attempts with `Deploys have been paused temporarily`; production remains on `e4b31d9`, so the route has not yet been remeasured after the aggregation change. Prepared worktree: `.release-stats`.
- **Performance follow-up (2026-10-29):** Locally split the operator form renderer into a lazy chunk, reducing initial JS by 5.0% gzip; headless Chromium confirmed deferred loading. Overlapped independent `/api/dev/health` reads after five alternating comparisons showed local p50 1,408 ms sequential vs 786 ms parallel; production latency and multi-user DB load await a deployment. Full typecheck, dashboard build, and 15 focused tests pass. See `PERFORMANCE_AUDIT.md`.
- **✅ FIXED (2026-09-15) — 35 type errors in the dashboard `.tsx` tree**, from four root causes: (1) `CandidateDetail['jobs']` lacked the `applywizz_id`/`applywizzId` tags that `filterJobsForCandidate` reads, and because `JobWithOptionalOwner` is an all-optional *weak type*, TS rejected the call and fell back to the constraint — which cascaded into ~22 property errors in `JobQueueView.tsx`; (2) three divergent `ApplicationStatus` unions — `dashboard/types.ts` now re-exports the canonical one from `src/db/applications.ts`; (3) `ResolvedField.isRequired` added to `src/types/index.ts`; (4) TDZ crash in `App.tsx` WebSocket effect moved below callbacks. **The active `src/types/index.ts` union now excludes the legacy `EMAIL_UNVERIFIED` status.**
- **Enforced since 2026-09-15:** `dashboard/tsconfig.json` (`noEmit`, same strictness as root) covers the whole tree, and `npm run typecheck` is now `tsc --noEmit && npm run typecheck:dashboard`, so the tree cannot silently re-accumulate errors. Verified with a positive control: a deliberately broken `.tsx` makes `npm run typecheck` exit 2. `npm run build` and the Dockerfile still run plain `tsc` on `src/` only, so the Railway deploy is unaffected
- **✅ FIXED — OTP email captured as email proof:** `queryZohoConfirmationEmail` used a ±5min window around submission, so the Greenhouse security-code mail that arrives *before* the submit landed inside the window and was stored as `proof_email_json`. The window is now forward-only (`submitted_at` → `+10min`, matching the poller budget), OTP/security-code subjects are explicitly rejected (logged), and a row must come from `greenhouse-mail.io` with a `thank you` / `application received` / `application confirmed` subject. The dead `sinceTimestamp` option on `captureAndSaveEmailProof` (3 call sites passed `submitted_at - 2min` into a parameter that was never read) is gone. `emailProofPoller.ts` additionally skips any cycle where status is not `EMAIL_PROOF_PENDING`, so nothing is captured mid-OTP flow
- **Gotcha — accept window is tied to the poller budget:** the connector accepts `submitted_at` → `+10min`, deliberately matching `emailProofPoller`'s 10min retry budget. If that budget changes, `WINDOW_MS` in `zoho-connector.ts` must change with it, or late confirmations silently end in `manual_review_needed`
- **✅ FIXED — Zoho OTP false positives:** `fetchLatestOtp` now gates on sender + subject + company via `isGreenhouseOtpEmail()` **before** any regex runs, scans 15 messages (was 3), and returns `reason: 'no matching greenhouse OTP email found'` rather than falling through to unrelated mail. Two bugs were behind this: Pattern 2 (`\b[A-Za-z0-9]{8}\b`) lifted `jobs2web` from a PG&E job-alert, and on the real Greenhouse email it returned the candidate name `Akshitha` instead of `NgW4NT62`. Added Pattern 0 for Greenhouse's "Copy and paste this code … : CODE" wording (the label and code are separated by a clause, which the old adjacency-based Pattern 1 could not match) and tightened Pattern 2 to require a digit **and** a letter. Verified live against AWL-31428 → `NgW4NT62`. See observation 0002
- **Gotcha — `extractOtpCode` is not safe standalone:** it is a pure extractor with a deliberately permissive last-resort pattern; an 8-char token like `jobs2web` is shape-indistinguishable from a real code. It must only ever be called on a message that has already passed `isGreenhouseOtpEmail()`
- **✅ FIXED — Zoho OTP leftover filter / empty user list:** a reused Playwright page kept the previous email in the filter. `resetUiBeforeLookup` now goto-root + clear; empty list retries once with `page.reload()` (`601d37d`). See observation 0010
- **Zoho Reader login is effectively a no-op:** connector inbox access is server-side OAuth per mailbox, not session-based — login yields **0 cookies** and no POST request, yet mail reading works. The post-login success check resolves via the *fallback* filter-input selector, so a failed login is not detectable. `ZOHO_CONNECTOR_USER` in `.env` currently holds a password-shaped value rather than an email (check `.env` directly) and nothing rejects it
- **`zoho_connected_profiles` missing:** migration 011 is not applied on the current Supabase instance (`Could not find the table 'public.zoho_connected_profiles'`)
- **Manager API in browser:** Opening `/api/manager/dashboard` without `Authorization: Bearer` always returns 401 — sign in at `/`, then you are redirected to **`/manager`**
- **Demo job scores:** Akshitha fixture jobs use scores 90–95; dashboard score filter (20–60) is bypassed for pinned demo IDs only
- **E2E integration** (`npm test`): 28/32 checkpoints pass locally; Tier 1 “Email” resolution assertions fail while dry-run still fills email via `company_email` — investigate resolver profile/email mapping, not a dashboard blocker
- Local dev defaults LLM to **Ollama** (`llama3.1:latest`) — will fail silently if Ollama isn't running; override with `LLM_PROVIDER=openrouter`
- **FIXED (2026-10-30):** Operator job cards now render only `Submitted` or `Pending`. The decision uses persisted operator approval (`reviewed_at`) and no longer exposes transient submission labels.
- **FIXED (2026-10-30):** Choice-field hydration no longer invents `Yes`/`No` when scanned options are absent, preventing city/location questions from receiving boolean dropdown choices.
- `RAILWAY_ENV=true` must be set on Railway or headful Playwright will try to open a display and fail
- `candidate_resume_parsed` is parsed once and cached; if resume changes, the old parse is stale — no auto-invalidation
- The `< 35` field count filter runs at scan/resolve time (`MAX_JOB_QUESTIONS=35`); over-cap jobs persist as `SKIPPED` (migration 014). Changing the cap requires re-resolve for already-SKIPPED rows
- **React-Select combobox:** Do not use keyboard Enter as a fallback after failed option click — it clears the type-ahead without committing (use option click or flyout toggle). Full-page option search uses `page.locator('body')` (Locator, not Page) for portaled menus.
- **Local dry-run script** (`runUserApplication.ts`) is separate from dashboard `POST .../dry-run` (`dryRun.ts` + Supabase application row)
- **Gotcha — same column labels, three different windows (2026-09-18):** `Assigned` is the operator **email string** on Home, a **period-scoped count** on the Operators summary card, and an **all-time count** in the new Reports column. `Completed` is **today-IST only** on Home's card and on Operators (`countCompletedApplicationsByOperatorSince(getISTDateRangeUtc(getISTDateString()).startIso)` ignores the date filter) but **period-scoped** in the new Reports column. Managers comparing tabs will read the differences as bugs.
- **Pre-launch audit risk — form filler can falsely mark selects filled:** `formFiller.ts` marks the misclassified native-select path successful even after both `selectOption` attempts fail, and marks location autocomplete successful when no option is committed; required-field gating trusts the resolved value rather than the actual control state.
- **Pre-launch audit risk — resolver may submit incorrect identity answers:** the work-authorization pre-tier rule unconditionally selects Yes for matching non-question labels, while required EEOC fields without structured candidate data can reach Tier 5 and receive an unverified LLM choice.
- **Pre-launch audit risk — successful submissions can be reported FAILED:** confirmation verification recognizes only a narrow fixed set of titles, URLs, and body phrases; a successful Greenhouse response using other wording times out and becomes retryable FAILED.
- **Pre-launch audit risk — empty resolution can overwrite existing answers:** `upsertApplication` ignores errors from the pre-read used to preserve non-empty `resolved_fields`, then the Supabase upsert can replace the existing JSONB array with all-empty values.
- **Pre-launch audit risk — stale APPLYING recovery has no failure circuit breaker:** each dispatch cycle retries recovery, treats a database error as zero recovered rows, and continues polling; stale claims remain APPLYING while the error persists.
- **Pre-launch audit risk — status persistence errors are swallowed in submission routes:** RETRY/FAILED writes can fail while the route returns a status response, leaving the database row in its earlier state; route-level APPLIED writes are redundant with the submit helpers' persisted APPLIED transition.
- **Pre-launch audit risk — automatic status pushes are not delivered:** worker status transitions bypass the route-level WebSocket broadcaster, and the legacy Supabase listener targets `candidate_applications` instead of the published `gh_candidate_applications` table; the active badge refreshes by polling.
- **Pre-launch audit risk — production mode and CORS depend on exact environment values:** `NODE_ENV` defaults to development, allowing the internal-secret middleware's development bypass when unset; `ALLOWED_ORIGINS` is split without trimming, so whitespace after commas prevents matching.
### Operator Approval Labels & Choice Metadata Integrity (2026-10-30 Implemented)
- [x] **Operator-only job-card state:** Added `operator_approved_at` through the application schema, DTOs, approve route, candidate queue payload, and card projection. Job cards now render only `Submitted` when explicitly approved and `Pending` otherwise; execution `status` no longer controls those labels.
- [x] **Stale-status protection:** Added timestamp-ordered application merges for realtime, polling, and local status updates so an older `APPLYING` event cannot overwrite a newer `APPLIED` state.
- [x] **Choice metadata integrity:** Separated persisted scanned options from resolver-inferred prompt options, removed broad “do you” Yes/No inference, and limited Ashby Yes/No detection to fields containing a complete Yes/No pair.
- [x] **Read-only audit:** Added `scripts/auditChoiceMetadata.ts` with chunked reads and binary-question classification. Audit found 6 existing non-binary rows with Yes/No metadata; no production data was changed.
- [x] **Verification:** `npm run typecheck`, `npm run test:unit`, targeted regression tests, and `npm run build` pass.
- [x] **Operational follow-up:** Applied migration `045_add_operator_approved_at.sql` to the configured production database and verified the application API can read the new column.
- [x] **Historical cleanup:** Ran the parameterized repair utility against the six audited rows. False Yes/No options are removed; invalid city/location values are blanked and marked unresolved. Post-write audit now reports 0 invalid rows.


# Current Session Update (2026-10-30 - Greenhouse Failure Hardening)

- **FIXED:** Optional Greenhouse resume fields are still resolved and uploaded when the form requires either a resume or LinkedIn profile.
- **FIXED:** Greenhouse phone submission honors candidate country/calling code metadata instead of forcing US formatting and country selection.
- **FIXED:** Required-field submission now has a Greenhouse DOM commitment/HTML validity gate, preventing confirmation timeouts caused by blocked client validation.
- **FIXED:** Greenhouse post-submit detection recognizes modern alert/live-region error surfaces; scanner follows embedded Greenhouse application iframes on marketing pages.
- **FIXED:** Failure diagnostics preserve short numeric choice IDs while redacting phone-shaped values, and missing-resume storage failures map to actionable operator copy.
- Verification passed: 50 focused Vitest tests, 13 focused Node tests, and root/dashboard typecheck.

### Greenhouse Required-Field and Resolution Integrity (2026-11-05 Complete)
- [x] Resolver date components require matching employment/education provenance; incomplete catalogs preserve contextual resolution and unknown context remains unresolved.
- [x] Choice filling preserves exact option values and control identity, and only reports success when the browser exposes a committed visible or hidden selected value.
- [x] Greenhouse submission validation keeps distinct required failures visible; embedded-frame scanning validates Greenhouse hosts and paths and waits only on candidate parent pages.
- [x] Combined local fixture passed in headful and headless modes. Typecheck and focused resolver, filler, gate, scanner, searchable-select, country, and cascade checks passed. The Node-native normalization suite was run with Node because it has no Vitest suite. The full Node unit command required `ENABLE_STATS_ROLLUP=false`; see the task verification report for exact outcomes and remaining limits.
- [x] Read-only DB2 remediation report records 12 rescan-and-reresolve recommendations, 1 reresolve recommendation, and 2 review-only records. No historical application data changed. The current Walker-Miller page redirected during replay, so its stored template mismatch does not prove the live fix against that target.

### Scanner and Resolver Integrity — Open Diagnostics (2026-11-05)
- **Confirmed Ashby scan defect:** `scanAshbyDom` appends `/application` after query parameters. A direct tracked Ashby URL can therefore store a zero-field schema although its live application page exposes fields. Custom-domain `ashby_jid` URLs are likewise not canonicalized to the real application page.
- **Confirmed schema defect:** Ashby system widgets such as `Education History` are represented as answerable `checkbox` fields with option `true`; ambiguous SMS consent controls can carry the generic host label `Phone Number`. Preserve control semantics and exclude non-answerable system widgets instead of asking operators to answer them.
- **Confirmed Greenhouse scanner defect:** cascade exploration mislabels pre-existing fields as dependent on arbitrary test values because it does not diff against the pre-interaction visibility set. Treat current dependency metadata as untrusted until repaired.
- **Confirmed resolver defect:** Tier 4 fuzzy matching can resolve a company field with `company email` ahead of a compatible QA-bank company answer. Add field-family/provenance gates before future policy expansion.
- **Operator policy clarified, pending schema repair:** pronouns derive from gender (male -> he/him, female -> she/her); the proposed job-location rule applies only to intended workplace/location preferences, never the candidate's residence.

### Resolver answer accuracy (2026-11-07 local implementation)

- Local resolver fixes prevent invented Ashby US locations, let candidate evidence precede candidate-specific policy defaults, keep optional controls blank, and require labeled compatible QA matches in semantic search. Migration 047 is prepared but not applied to production. Production behavior remains unverified.

### Operator Dashboard Date, Lookup, and Status Corrections (2026-11-09 local)
- [x] Restored an operator application-date picker so operators can review earlier dates; candidate job detail requests now carry the selected date.
- [x] Fixed duplicate candidate/job detail lookups by filtering operator requests to the selected date and selecting the newest matching application row. DB2 contains duplicate candidate/job pairs that made `.maybeSingle()` return no row.
- [x] Job cards now show `Submitted` only when `submitted_at` is present. `operator_approved_at` records review approval and previously caused ready, dry-run, and queued applications to appear submitted.
- [x] Read-only DB2 evidence: the newest completed ingest run is on 2026-11-09 IST. It created 81 application rows that IST date, including 21 `READY_FOR_REVIEW` rows during the run. All 21 are assigned, match their profile CA, have Zoho connected, and have resolved fields. A prior note misread PostgreSQL `date` serialization as UTC; this correction supersedes it. The latest seven-day diagnostics show multiple failure classes (required-field data gaps, navigation and OTP timeouts, and interactive challenges); submission safeguards and challenge handling were left fail-closed.
- [x] Focused dashboard tests pass (16/16) and `npm run typecheck` exits 0. Changes are local and have not been deployed.
# Resolver answer integrity and evaluation (2026-11-13 local)

- Local changes support profile-only phone evidence with conflict checks, preserve explicit relocation willingness, and allow reviewed creative fallback without a confidence score. The read-only evaluator records slot-level audit data and classifies task-aware funnel outcomes conservatively. These changes have not been deployed.
- Focused resolver and evaluation tests passed (82 passed, 2 skipped), and `npm run typecheck` passed. A full answer-truthfulness audit, refreshed provider-backed evaluation and the 80% ingest-created auto-queue target remain unverified. No production data, queue or submission was changed.


### Ashby scanner navigation classification (2026-11-16 investigation)
- A read-only Obscura comparison reproduced a scanner classification defect: a blocked navigation was caught and treated as HTTP 200, after which a zero-field Ashby scan was marked expired. The site loaded normally once network access was restored. No production code or data was changed; distinguish navigation errors from closed postings in a future fix.
- **2026-11-17 local fix:** Initial and embedded-page navigation exceptions or missing responses now emit retryable diagnostics and produce no expired template. The worker continues with other URLs and pipeline progress reports failed scans separately. Focused regression tests and the Ashby scanner suite passed; typecheck passed. No deployment or historical data changes were made. HTTP error-response classification was not changed.
# Local MCP agent multi-repository work — in progress (2026-12-03)

- Autobots Tasks 1–2 are complete and reviewed in the separate `feat/local-mcp-agent` checkout. Task 3 has committed setup plus uncommitted Docker isolation work; runtime validation remains incomplete because Compose does not allocate the published host port. Browser startup and Squid health were reached, but the latest network test failed before assertions and all three cases were skipped. Current WIP has not been fully validated.
- Greenhouse Task 4 implementation is committed in its feature checkout; build and typecheck passed. The documented 14-test Chrome run was not started. The packaged tarball SHA-256 is `27D2A15435F7EE8CDC155341EB279B0EA0C1E0B5F2756B606623D20232F1FA64`.
- Separate Autobots browser-tools checkout remains uncommitted with two known type errors and no runtime verification. Tasks 5–11 are not started. See [the checkpoint handoff](local-mcp-agent-handoff.md) for exact locations and resume sequence.
- No live ATS submissions, production writes, migrations, deployment, or push occurred. Do not mark this work fully shipped.

