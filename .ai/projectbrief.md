# Project Brief — ApplyWizz ATS Automation

## What This Is
Internal bulk job-application automation platform. Operators upload CSV candidate-to-job mappings; the system scans job forms, resolves candidate answers, and submits applications with operator review at the approval gate.

Greenhouse Apply also provides the authenticated candidate service used by [Agent](https://github.com/yaswanthnaidu-yalla-applywizz/autobots), a separate chat-led application workflow. Greenhouse Apply owns candidate data and the bulk pipeline. Agent owns its conversations, browser runs, and submit outcomes.

## Target Users
- **Operators** — review, approve, and submit applications through the dashboard.
- **Managers / COO** — review team-scoped client activity at `/manager`.
- **Admins** — manage organization operations and CSV ingestion at `/admin`.
- **Developers** — use technical operations tools at `/dev`.

## Current ATS Status
- **Greenhouse** — supported production workflow for `boards.greenhouse.io`, `job-boards.greenhouse.io`, `app.greenhouse.io`, custom subdomains, and `grnh.se` shortlinks.
- **Ashby.** Project records document live bulk submissions. Keep rollout under observation.
- **Lever.** Scanner and submitter code exist. Production use remains unverified in the December 17 handoff.

Lever is the next rollout assessment. The remaining research order is SmartRecruiters, ApplyToJob, JazzHR, Rippling, Workable, and BambooHR. Each platform requires its own completed plan before expansion.

## Hard Constraints
- ATS submission uses **Playwright only**. API-based scanning is allowed; API-based submission is not.
- Preserve resolver safeguards, cached resume behavior, SHA-256 question fingerprinting, idempotent upserts, and headful/headless compatibility.
- Jobs are not skipped solely because of field count. Required-field resolution and submission safeguards still apply to large forms.
- Candidate identity source: ApplyWizz API (`https://www.apply-wizz.me/api/get-client-details?applywizz_id=AWL-****`).
- Production services run in the Greenhouse project on Railway. See [deployment and data stores](techContext.md#deployment).
- Submission-time CAPTCHA solving uses CapSolver behind `CAPSOLVER_ENABLED` + `CAPSOLVER_API_KEY`; it is operational only when both are configured. Unsupported providers still hold as `CAPTCHA_REQUIRED`.

## Explicit Out of Scope
- ATS expansion implementation before a platform-specific plan is approved and completed.
- Multi-tenant Supabase RLS on core tables (app-level role dashboards are shipped; event tables use service-role-only RLS).

## Input / Output
| Input | Output |
|---|---|
| CSV: `applywizz_id, job_url` pairs | `candidate_applications` rows after resolution (or `SKIPPED` for over-cap jobs) |
| ApplyWizz API candidate profile and resume PDF | Web proof screenshots in the `proofs_web` Supabase bucket |
| Supported ATS pages | Application status, evidence, and confirmation workflow |
