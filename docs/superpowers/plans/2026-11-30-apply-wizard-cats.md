# Apply Wizard Cats Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add Wizard and Mr. Vinsmoke to the admin and dev dashboards, with guided Greenhouse/Ashby applications and read-only application questions.

**Architecture:** A server-owned, persisted run coordinates existing scan, resolution, QA-bank and Playwright submission paths. The dashboard displays two animated cats and a chat panel; its messages never grant submission authority without a run-specific confirmation. An isolated local command uses sandbox fixtures and Ollama. The CAPTCHA transport remains a feasibility gate, not an established capability.

**Tech Stack:** Node.js 22+, TypeScript, Express, React 19, Vite, Playwright, Supabase, Claude Haiku; Ollama `llama3.1` for local testing.

**Spec:** `docs/superpowers/specs/2026-11-30-apply-wizard-cats-design.md`

## Global Constraints

- This plan is a draft until reviewed and approved. Preserve the existing dirty working tree; do not reset, clean or commit unrelated files.
- Initial ATS scope is Greenhouse and Ashby. Fresh scan on every scan, resolve or apply request.
- Reuse ingest resolution and existing candidate truth, fingerprint, choice and submission safeguards. Do not change ingest provider configuration or existing approval policies for other paths.
- Only admin and dev roles may use the cats, with existing role-specific data restrictions. The local bypass is loopback-only and uses isolated fixtures; production remains authenticated.
- User answers are saved to Supabase QA bank with confirmation of the write; no local JSON fallback as proof of persistence.
- A specific candidate/job requires explicit confirmation before submit. At most two total recovery attempts per run. Never re-submit an uncertain prior click.
- Claude Haiku powers new production LLM features; Ollama `llama3.1` powers new local assistant features. Keep the ingest resolver's existing model cascade unchanged.
- Interactive CAPTCHA is solved by the user in the same paused session; no automated solving. If safe challenge-only access cannot be proven, stop and return the limitation for design review.
- Test using controlled fixtures and local synthetic pages. No live submissions, production migrations or deployment without separate authorization.
- Classify existing failures as data fault, retryable external failure, or code bug; only demonstrated code bugs justify changes to existing scanner/resolver/submitter behavior. Protect the working majority and preserve existing non-chat paths.

## Review Focus

- Unknown, private, redirected or rebinding URLs: reject before a browser can reach a disallowed destination (Task 2).
- Unauthorized access and sandbox flags on a public bind: deny, including chat, proof and CAPTCHA endpoints (Tasks 1, 3, 7).
- Concurrent rescans or restarts: keep each run's template immutable and prevent duplicate submit (Tasks 2, 4, 6).
- Interactive CAPTCHA expiry, disconnect and cross-origin rendering: retain no unsafe control and report the interruption (Task 7).
- A confirmed submission with missing proof versus an uncertain click: report each accurately and never repeat an uncertain submit (Task 6).

## File map

- `src/assistant/types.ts`, `src/assistant/store.ts`, `src/db/migrations/051_assistant_runs.sql`: run state, durable event and template snapshot storage. Check migration numbering before creating; use the next free number if 051 exists.
- `src/assistant/jobUrl.ts`, `src/assistant/wizard.ts`: validated ATS navigation and single-job orchestration over the current scanner, candidate lookup and `AnswerResolver`.
- `src/assistant/model.ts`, `src/assistant/vinsmoke.ts`: bounded Haiku/Ollama calls and read-only queries.
- `src/server/routes/assistant.ts`, `src/server/index.ts`: role-protected endpoints and event delivery; local binding configuration.
- `src/assistant/captcha.ts`, scanner and submitter lifecycle seams: challenge handoff after feasibility gate.
- `dashboard/components/assistant/`: cat launcher, chat panel and accessible state; mount from `dashboard/components/AdminDashboard.tsx` and `dashboard/components/DevDashboard.tsx`.
- `scripts/assistant-local.ts`, `package.json`: isolated local launcher. Use existing sandbox mechanisms without destructive reset.
- `tests/assistant/`: behavior tests and synthetic pages; use the repository's Node test runner and installed Playwright.

## Task 1: Prove safe local mode and model boundary

**Files:** Create `src/assistant/model.ts`, `scripts/assistant-local.ts`, `tests/assistant/localMode.test.ts`; modify `src/server/index.ts`, `package.json` and only the existing sandbox configuration needed for the launcher.

**Interfaces:** `AssistantModel.complete(input: { system: string; prompt: string }): Promise<string>`; `createAssistantModel(mode: 'production' | 'local'): AssistantModel`. The local model calls Ollama on `127.0.0.1:11434` with model `llama3.1`; production calls the configured Claude Haiku model.

- [ ] Write tests asserting local startup binds `127.0.0.1`, uses a dedicated disposable fixture store, refuses production credentials/data sources and cannot dispatch a live application. Assert a missing Ollama server or `llama3.1` produces a useful startup error.
- [ ] Add `npm run assistant:local`. It starts the isolated server, checks Ollama and the model, opens `/dev` directly, and never resets an existing database. Do not copy `.env` production credentials into the process. Configure the server bind explicitly rather than relying on its current `0.0.0.0` default.
- [ ] Verify non-local mode preserves authentication and rejects sandbox/test bypass activation on a publicly bound production server. Existing `requireAuth` also has an `x-test-bypass` branch: investigate and test its actual production reachability; if reachable, report the existing issue and fix only with an approved scope/safety decision.
- [ ] Run `node --import tsx --test tests/assistant/localMode.test.ts` and `npm run typecheck`; expect both to pass. Commit only task files after checking the staged diff.

## Task 2: Validate links and isolate fresh templates

**Files:** Create `src/assistant/jobUrl.ts`, `tests/assistant/jobUrl.test.ts`, `tests/assistant/freshScan.test.ts`; modify the minimum scanner seam identified below.

**Interfaces:** `validateJobUrl(raw: string): Promise<{ ats: 'greenhouse' | 'ashby'; url: string }>`; `scanFreshJob(url: string): Promise<ScannedJobTemplate>`.

- [ ] Test supported ATS URLs, malformed/credential-bearing URLs, unsupported ATS, private/loopback addresses, redirects to private addresses, and redirect chains leaving the allowlist. Test the browser network boundary against subresource requests and DNS rebinding, not only initial string parsing.
- [ ] Implement server-side HTTPS host and redirect validation and a browser request policy. Do not use `groupScanUrlsByAts` as the security validator: its current fallback assigns unrecognized hosts to Greenhouse. Specify allowed Greenhouse/Ashby URL shapes from existing supported scanner behavior, including safe known shortlinks.
- [ ] Use `PlaywrightScanner` and `AshbyScanner` for a fresh scan, persist via existing template mechanisms, and retain the returned template as an immutable run snapshot so concurrent scans cannot replace it.
- [ ] Test two scans of the same job with changing fixture content produce distinct run snapshots. Run `node --import tsx --test tests/assistant/jobUrl.test.ts tests/assistant/freshScan.test.ts`; expect pass. Commit only task files.

## Task 3: Durable run and secure chat API

**Files:** Create `src/assistant/types.ts`, `src/assistant/store.ts`, `src/server/routes/assistant.ts`, `src/db/migrations/051_assistant_runs.sql`, `tests/assistant/access.test.ts`, `tests/assistant/store.test.ts`; modify `src/server/index.ts`.

**Interfaces:** `AssistantAction = 'scan' | 'resolve' | 'apply'`; `AssistantRun` includes id, owner, action, ATS, URL, optional AWL ID, template snapshot, application id, state, recovery count and version. `AssistantStore` provides `create`, `get`, `appendEvent` and compare-and-set `transition`. States include `awaiting_input`, `scanning`, `resolving`, `awaiting_confirmation`, `submitting`, `awaiting_captcha`, `confirmed`, `unconfirmed`, `failed`, `cancelled`.

- [ ] Test persisted events and state survive process restart; stale concurrent transitions fail; run access rejects other users and non-admin/dev roles. Enforce existing role-specific record access, including dev-only diagnostics.
- [ ] Add idempotent migration and store implementation, with constraints for allowed state and recovery count 0–2. Do not apply migrations to production. Use the actual next available migration number, and update this plan if it differs.
- [ ] Mount authenticated create/get/event/input/confirm routes under `/api/assistant`; each route validates ownership and role on the server. Restrict proof and later CAPTCHA access equivalently. Use server-sent events or authenticated polling with reconnect from persisted event ids.
- [ ] Run `node --import tsx --test tests/assistant/access.test.ts tests/assistant/store.test.ts`; expect pass. Commit only task files.

## Task 4: Wizard scan, resolution and QA answers

**Files:** Create `src/assistant/wizard.ts`, `tests/assistant/wizard.test.ts`; modify a minimal confirmed-write QA-bank seam in `src/db/qaBank.ts` and candidate/pipeline interfaces only as needed.

**Interfaces:** `startWizardRun(input: { action: AssistantAction; jobUrl?: string; awlId?: string }): Promise<AssistantRun>`; `answerWizardQuestion(runId: string, fingerprint: string, answer: string): Promise<AssistantRun>`; `getRunTemplate(runId: string): Promise<ScannedJobTemplate>`.

- [ ] Test missing URL/AWL ID prompts, fresh scanning, template-ready text, template access only on request, and resolution matching ingest for the same candidate/template fixture.
- [ ] Trace the candidate lookup and `AnswerResolver.resolveJobApplication` usage in `src/orchestrator/pipeline.ts`; extract or call a shared single-job seam, retaining the existing 5-tier engine and safeguards. Do not fork the resolver.
- [ ] Test unanswered required fields prompt the user and supplied answers are validated against live choices when applicable, fingerprinted and durably upserted to Supabase. A failed DB write must be visible and must not be reported as saved; existing `upsertAnswer` silently falls back to local JSON, so use a confirmed DB-write seam without altering other callers' behavior.
- [ ] Test the saved answer is reused on a subsequent resolution. Run `node --import tsx --test tests/assistant/wizard.test.ts`; expect pass. Commit only task files.

## Task 5: Mr. Vinsmoke and provider behavior

**Files:** Create `src/assistant/vinsmoke.ts`, `tests/assistant/vinsmoke.test.ts`, `tests/assistant/model.test.ts`; extend `src/assistant/model.ts` and assistant routes.

**Interfaces:** `answerVinsmoke(input: { actorId: string; role: 'admin' | 'dev'; text: string }): Promise<{ text: string; evidenceIds: string[] }>`.

- [ ] Test status lookup, evidence-based explanation and recent activity with explicit time bounds; test ambiguous matches request clarification and missing evidence produces an unknown answer.
- [ ] Restrict model-selected operations to three server-validated read-only query variants; supply bounded, role-authorized records to the model. Treat record text as untrusted and give the model no write or submission tools.
- [ ] Test local requests use `llama3.1` via Ollama and production requests use configured Haiku; provider failure yields an actionable message. No local call reaches Anthropic.
- [ ] Run `node --import tsx --test tests/assistant/vinsmoke.test.ts tests/assistant/model.test.ts`; expect pass. Commit only task files.

## Task 6: Confirmation, recovery and proof

**Files:** Create `src/assistant/submission.ts`, `tests/assistant/submission.test.ts`; modify `src/submitter/realtimeRemediator.ts` and submission lifecycle only where proven necessary.

**Interfaces:** `confirmWizardSubmission(runId: string, expectedVersion: number): Promise<AssistantRun>` and `recoverWizardSubmission(runId: string): Promise<AssistantRun>`.

- [ ] Test confirmation identifies the candidate and job; duplicate or stale confirmation creates only one submission. Exercise restart before and after click, known-not-submitted retry, and uncertain click without a second submit.
- [ ] Route submission through existing ATS-specific Playwright paths and preserve existing pacing, OTP and proof checks. Verify the current submission-intent migration and recovery state before relying on it; migration 050 is present locally but its deployment is unverified.
- [ ] Permit at most two persisted recovery attempts per run. Use Haiku-guided mini DOM remediation only where candidate facts and existing validation permit it. After an uncertain click use attempts for inspection/proof recovery only.
- [ ] Test confirmed screenshot and authorized link, confirmed submission with unavailable screenshot, and exhausted unconfirmed outcome. Run `node --import tsx --test tests/assistant/submission.test.ts`; expect pass. Commit only task files.

## Task 7: CAPTCHA feasibility gate and same-session handoff

**Files:** Create `scripts/assistant-captcha-spike.ts`, `src/assistant/captcha.ts`, `tests/assistant/captcha.test.ts`; modify `src/scanner/playwrightScanner.ts`, `src/scanner/ashbyScanner.ts`, `src/submitter/liveSubmit.ts`, `src/submitter/ashbySubmit.ts` only after the spike succeeds.

**Interfaces:** `beginCaptchaHandoff(runId: string): Promise<{ handoffId: string; expiresAt: string }>`; `finishCaptchaHandoff(handoffId: string): Promise<'cleared' | 'expired' | 'failed'>`.

- [ ] Build a throwaway controlled challenge page with cross-origin iframe and test a same-Playwright-page interactive stream under the actual Railway-compatible browser setup, including proxy, screen/input restriction, authenticated access, disconnect, timeout and cleanup. Do not use a real CAPTCHA-solving service or live application.
- [ ] Record the method, observed results and resource requirements. Prove the user cannot click other application controls or submit. A headless browser, cross-origin challenge, existing `RAILWAY_ENV` behavior and submitter `finally` cleanup may rule out a given transport. If any required property fails, stop this task and return the evidence for a design decision; do not ship a full-page control as CAPTCHA-only.
- [ ] Once the transport and access restriction are proven, add handoff for both scanning and submission. Pause the same page and proxy, allow only one controller, close the view on verified clearance, and continue the existing run. On expiration or restart, release resources and report an actionable outcome without submitting.
- [ ] Test actor isolation, same-page continuity, blocked out-of-challenge input, cross-origin rendering, clear/expire/disconnect, and browser cleanup. Run `node --import tsx --test tests/assistant/captcha.test.ts`; expect pass. Commit only task files.

## Task 8: Dashboard cats and right-side panel

**Files:** Create `dashboard/components/assistant/CatLaunchers.tsx`, `dashboard/components/assistant/AssistantPanel.tsx`, supporting styles and assets, `tests/assistant/dashboard.test.tsx`; modify `dashboard/components/AdminDashboard.tsx` and `dashboard/components/DevDashboard.tsx`.

**Interfaces:** `CatLaunchers` takes `onSelect(cat: 'wizard' | 'vinsmoke'): void`; `AssistantPanel` takes the selected cat and authenticated run/event API client.

- [ ] Create or obtain usable cat assets based on the two supplied references; show both side by side on the right. Prototype animation choices with existing browser capabilities first; introduce anime.js only if the prototype demonstrates a need. Support keyboard use, reduced motion and narrow screens.
- [ ] Render messages, missing-input questions, user answers, job/candidate confirmation, progress, controlled CAPTCHA view, proof image and link, and accurate failures. Only render template content on user request. Vinsmoke presents only its three read-only capabilities.
- [ ] Verify on admin and dev dashboards, and verify cats and endpoints are inaccessible to other roles. Exercise each state against the local synthetic backend. Run `npm run typecheck` and `npm run build:dashboard`; expect pass. Use Playwright to verify both cats, panel layout, keyboard controls and reduced motion. Commit only task files.

## Task 9: End-to-end acceptance and handoff

**Files:** Create `tests/assistant/e2e.test.ts`, `docs/assistant-local-testing.md`; update relevant `.ai/` project documentation after implementation.

- [ ] Run `npm run assistant:local` with Ollama and `llama3.1`; verify the browser opens `/dev` without login, both cats appear, local data is isolated and no production credentials or live submission path is used.
- [ ] On synthetic Greenhouse and Ashby forms, exercise fresh scan, requested template, candidate resolution, missing answer and durable QA reuse, explicit confirmation, controlled CAPTCHA handoff, background completion, proof image/link, and safe failure after two recovery attempts.
- [ ] Test Vinsmoke's three read-only requests and role restrictions; test unsupported ATS and unsafe URL denial. Repeat an interrupted, uncertain submission and verify no duplicate click.
- [ ] Run the focused `tests/assistant/` suite, `npm run typecheck` and `npm run build:dashboard`. Record actual commands and results, note any blocked live or hosted validation, and run `graphify update .` when available after structural changes. No production deployment or live applications are included.
