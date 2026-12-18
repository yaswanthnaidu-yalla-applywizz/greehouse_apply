# Apply Wizard Cats Design

**Status:** Draft for review. No implementation or production rollout is authorized by this document alone.

## Purpose and scope

Give admin and dev dashboard users two animated cat assistants in a right-side chat. Wizard guides an individual Greenhouse or Ashby job through scanning, candidate resolution and, after explicit confirmation, live application. Mr. Vinsmoke answers questions about application records. The first cat reference is the orange cat in formal wear; the second is the black cat in a blue cape. The supplied screenshot establishes the side-panel interaction. Animation should feel alive like a Codex pet; evaluate anime.js against the existing UI stack during planning, without assuming a new dependency is necessary.

Future scope includes additional ATS platforms, general-purpose actions and an Other option backed by a separately defined system prompt. These are not MVP capabilities. Preserve existing pipeline behavior and safeguards for other users and workflows.

## Approaches

- **Guided workflow:** Wizard runs explicitly defined scan, resolve and apply actions using existing pipeline components. Mr. Vinsmoke handles three read-only information requests. This is the selected approach.
- **General-purpose action agent:** An LLM selects and executes arbitrary application actions. This is deferred because it adds action ambiguity and exceeds the agreed first version.
- **Separate replacement pipeline:** Rebuild scanning, resolution and submission for chat. Rejected because it would duplicate established behavior and safeguards.

## Interaction

Only admin and dev users can see and use the cats, with the same restriction enforced on the server and its data and control endpoints, except for the explicitly local test mode below. Show the two cats side by side on the right side of the dashboard. The user selects a cat to open the right-side panel. The panel presents the current conversation, pending questions and progress. Its state must clearly distinguish waiting for the user, running, confirmed completion and failure. Both cats should be recognizable from their reference images. Respect reduced-motion settings and provide accessible controls.

Wizard understands the three requested workflows and asks for missing information, including the job link, AWL ID and unanswered required fields. Do not treat arbitrary messages as permission to execute a submission. The server validates job links and redirects against supported Greenhouse or Ashby hosts and rejects private or internal destinations before processing them. Associate each run with the template version it actually scanned so concurrent rescans cannot silently change an active run's answers or form.

- **Scan:** Rescan the job, persist the current template through existing mechanisms and say “Scanned template is ready.” Share the template only if the user asks.
- **Resolve:** Rescan, then use the ingest pipeline's existing candidate lookup and resolution engine with the AWL ID. Ask the user for any unresolved required answers. Save supplied answers to that candidate's QA bank using existing fingerprinting, validation, and idempotent upsert rules. Show the result in the chat.
- **Apply:** Rescan and resolve as above, obtain any missing required answers, and present the candidate and job for explicit confirmation. Only that confirmation authorizes a live submission for that candidate and job. Continue through the existing Playwright submission and proof flows, including the mini DOM agent when applicable.

Follow existing candidate truth, option alignment, consent, submission, company pacing, OTP, confirmation-email and duplicate-prevention safeguards. The existing pipeline's resolution behavior remains authoritative; do not silently alter its models or fallback chain just to add the chat. Claude Haiku is the model choice for new LLM interactions and the requested LLM-guided recovery; establish exact model availability and configuration during planning. The 99.6% figure expressed during the interview is an expectation, not a verified MVP acceptance threshold; auto-queue rate and answer correctness measure different things.

## CAPTCHA handoff

When an interactive CAPTCHA occurs during scanning or submission, Wizard reports it in the chat and waits for the user to agree to solve it. The target is an authenticated, interactive dashboard view of the **same paused browser session**. The user should be able to solve the CAPTCHA only; once cleared, the view closes and the scan or application continues in the background. Preserve the existing browser context and proxy, and ensure the agent and user do not control the page at the same time. Limit access to the authorized session and expire access when the handoff ends.

Feasibility is unproven: the current Ashby code treats interactive challenges as a policy block, and retaining and securely presenting a headless Railway browser may require infrastructure changes. A spike must establish whether challenge-only interaction is enforceable, including cross-origin challenge content, session lifetime and reconnects. If the restriction cannot be enforced or the session expires, do not claim the handoff succeeded; stop safely and explain the result. Do not use automated CAPTCHA solving or bypass services.

## Recovery, outcomes and proof

The mini DOM agent diagnoses relevant difficulties, uses the existing form and candidate evidence, and may make up to two recovery attempts total per run with updated Haiku guidance. Persist that count across restarts. Define applicability in planning after inspecting existing remediation and its limits; a model must not invent candidate facts or override submission safeguards. Distinguish a code bug, a data fault and a retryable external failure before proposing changes to established scanner, resolver or submission behavior. Avoid changes that put working applications at risk.

If a submit click may already have reached the employer, attempts are limited to examining the page and available confirmation evidence. Submit again only when the system can establish that the prior attempt did not submit. Never infer success merely from a click. On confirmed completion, show the web proof screenshot directly in chat with its proof link below it; both must be accessible only to authorized users. If submission is confirmed but a screenshot is unavailable, report the confirmed outcome and separately explain that the screenshot is unavailable. If confirmation remains unavailable after recovery, explain the issue and report “Submission could not be confirmed.” Do not make automatic resubmission possible while the outcome is uncertain.

## Mr. Vinsmoke MVP

Use Claude Haiku to interpret and explain responses from authorized, bounded application data. The app chooses and validates the data operations; this cat has no submission, editing or other write tools.

1. Report the status of a candidate's application for a specified job.
2. Explain an outcome, such as filtering, failure or missing required answers, based on available recorded evidence; distinguish unknown causes from established ones.
3. Summarize recent activity, such as applications completed or failed today, with clear time boundaries.

Ask for missing information and disambiguate multiple matches. Respect the same admin and dev authorization and existing data visibility rules, including any dev-only diagnostic restrictions. Do not expose candidate information through unauthenticated or shared chat endpoints.

## Operational and verification requirements

Maintain per-run progress and a recoverable, auditable relationship between chat, candidate, job and application. Handle reconnects, timeouts, cancellation, concurrency and server restarts without duplicate submission or losing an uncertain outcome. Define retention and exact implementation from existing project conventions during planning; do not assume current records already support all of these behaviors.

Verify at the public workflow boundary: access control and URL validation; fresh scans and template sharing on request; AWL ID lookup and pipeline resolution; QA-bank persistence and subsequent reuse; explicit confirmation; user-assisted CAPTCHA in the same session, including expiry and access denial; success screenshot and authorized link, including unavailable proof; failures and uncertain submission with no duplicate click; and Mr. Vinsmoke's three read-only requests. Use controlled or synthetic flows for verification. Do not make live applications as part of testing without separate authorization.

## Local testing command

Provide a documented terminal command or script that starts the app in an explicitly local test mode and opens the dev dashboard directly without an authentication step. Both cats appear side by side on the right. Use local Ollama with the Llama 3.1 model for LLM calls in this mode; explain how to start Ollama and make the model available. Report a clear error if the provider or model is unavailable.

The authentication bypass must be unavailable in production and restricted to a local-only server binding. Verify that production routes still enforce authentication and role checks. Local mode must not accidentally connect to production data or send real applications; its exact isolated data setup and existing sandbox compatibility are engineering choices for the plan. The local provider selection does not change the production choice of Claude Haiku or silently change the existing ingest pipeline's model configuration.

## Existing context and open engineering work

- `src/orchestrator/pipeline.ts` contains `V1Pipeline`; identify the actual reusable single-job entry points rather than assuming the CLI is reusable.
- `src/db/qaBank.ts` exposes QA-bank lookup and upsert operations, but its upsert can fall back to local JSON after a Supabase error. This does not prove durable Supabase persistence. Wizard must report a save only after a confirmed Supabase upsert, without restoring local JSON as a source of truth. Check current callers before choosing a compatible seam.
- `src/server/routes/synchronousSubmission.ts` dispatches ATS-specific handlers in the current checkout. The submitters currently clean up their browser resources; determine how to retain and safely release a session during a long-lived interactive handoff before choosing an execution route.
- `src/submitter/realtimeRemediator.ts` contains the current remediation entry point. Verify its actual triggers, retry behavior and limitations before extending it.
- Existing project notes report different historical statistics and configuration details; validate against current code and scoped evidence rather than treating them as guaranteed behavior.
- The current working tree is extensively modified. Preserve unrelated changes and establish the implementation baseline before planning exact edits.
- Submission-intent recovery code and migration 050 are present in the working tree. Their deployment and schema state are unverified; do not rely on them without checking.
