# Assistant local testing

Updated 2026-11-30. This is a local fixture harness, not an end-to-end application workflow.

## What the local command does

`npm.cmd run assistant:local` builds the dashboard, checks Ollama at `http://127.0.0.1:11434`, then starts a disposable in-memory fixture server bound to `127.0.0.1` and opens `/dev` directly. The fixture has no candidate or application records. The UI can preview synthetic Wizard and Mr. Vinsmoke interactions; the fixture does not visit job pages, read/write Supabase, persist QA answers, solve CAPTCHA, or submit applications. Apply confirmation remains a preview and the server rejects live submission.

The launcher refuses to start if production data credentials, model-provider credentials, or protected service configuration are present in its process environment. It does not load `.env`. Use a terminal process with those variables unset. Do not copy production credentials into the process.

## Prerequisites and command

- Node.js 22 or later and repository dependencies installed.
- Ollama running locally and `llama3.1` available. In a separate terminal, use `ollama serve` if Ollama is not already running, then `ollama pull llama3.1` once.
- No production database, API, model-provider, email, or sandbox credentials in the launcher process environment.

From the repository root, in PowerShell:

```powershell
npm.cmd run assistant:local
```

The command builds the dashboard before startup and opens `/dev`. If Ollama or the model is unavailable, startup reports the loopback endpoint and pull command. Do not use `npm run sandbox:fresh`; it resets a database.

## Verification record

Run on 2026-11-30 against the local working tree:

| Check | Result |
|---|---|
| `npm run typecheck` | Passed (root and dashboard TypeScript checks). |
| Assistant Node tests | Passed: 74 tests, 0 failures across `tests/assistant/*.test.ts`. The Node run needed a temporary in-memory `os.userInfo` compatibility shim for this environment; browser-backed checks ran with the installed Playwright browser. |
| `npm.cmd run build:dashboard` | Passed. Vite reported its existing chunk-size advisory for a minified bundle over 500 kB. |
| Real Ollama-backed run | Not run: Ollama executable and listener were not available. Provider routing and missing-model behavior are covered by stubbed tests only. |

The tests that ran include URL allowlist and private-address rejection, immutable template snapshots, fail-closed scanning, local model loopback routing, model-provider selection, in-memory run ownership and state transitions, explicit confirmation, uncertain-click recovery fencing, and bounded read-only evidence queries. The local fixture browser test also verified the loopback listener, empty fixture store, UI preview, and submission rejection. Its Ollama response was stubbed; no live model call occurred.

## Deliberate verification limits

- Assistant scanning stays fail-closed. `scanFreshJob` refuses to scan until Chromium egress is restricted to the pinned proxy at the OS network boundary. Application-level URL checks and proxy tests do not prove OS-level network isolation or DNS-rebinding resistance at that boundary.
- Live submission stays disabled. The submission service has no live submit adapter while durable submission-intent persistence is unverified. Explicit confirmation and uncertain-click fencing tests do not authorize a real application.
- CAPTCHA handoff is unproven and is not exercised. No same-session challenge-only interaction, browser continuity, or authenticated remote control is claimed.
- Migrations `051_assistant_runs.sql` and `052_assistant_submission_recovery_claims.sql` exist in the repository but are unapplied. No database migration, production data, or hosted service was accessed for this record. Durable QA-bank reuse and persisted recovery cannot be claimed from in-memory tests.
- No complete assistant E2E acceptance run has been performed. The synthetic local fixture tests cover only the isolated preview surface; they do not cover real scanning, resolution, durable answer reuse, CAPTCHA, live submission, or proof capture.

The local fixture is useful for checking the dashboard shell and safe conversation previews. It is not evidence that the complete application workflow is ready or working.
