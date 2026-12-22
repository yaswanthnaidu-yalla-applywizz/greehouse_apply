# Tech Context — Stack, Commands & Config

## Runtime
- **Node.js** ≥ 22.0.0
- **TypeScript** 5.7 (strict mode, ESM — `"type": "module"`)
- Compiled with `tsc` + `vite build`; dev-run with `tsx` (no compile step needed)

## Core Dependencies
| Package | Role |
|---|---|
| `playwright` | Headless/headful Chromium — scanning + form submission |
| `playwright-extra` | Stealth Playwright wrapper for automated bot evasion |
| `puppeteer-extra-plugin-stealth` | Evasion plugin unified across `BrowserManager` |
| `@supabase/supabase-js` | DB client (Postgres) + Storage (S3-compatible) |
| `zod` | Env schema validation (`src/config/env.ts`) |
| `dotenv` | Env loading |
| `express` | REST API server (port 3000 / 3001) |
| `ws` | WebSocket real-time status push |
| `pdf-parse` | Resume PDF text extraction (Tier 2) |
| `fuse.js` | Fuzzy matching for qa_bank (Tier 4) |
| `csv-parser` / `fast-csv` | Streaming CSV ingestion |
| `openai` | OpenAI / OpenRouter LLM calls (Tier 5) |
| `@google/generative-ai` | Gemini LLM calls (Tier 5) |
| `@aws-sdk/client-bedrock-runtime` | AWS Bedrock Nova & Titan calls (Tier 5) |
| `axios` | HTTP client (ApplyWizz API, Zoho connector, Microsoft Graph) |
| `react` / `react-dom` | Operator dashboard UI (React 19 / TSX Vite bundle) |
| `vite` / `vitest` | Frontend bundler and test runner |

## LLM & Embedding Providers
- **Tier 5 Resolution**: Strictly uses `anthropic` (`CLAUDE_API_KEY`, `ANTHROPIC_WORKSPACE_ID`, `CLAUDE_MODEL` — defaults to `claude-haiku-5-5`). All multi-provider text-generation fallbacks (OpenRouter/Bedrock/Gemini) are purged from the resolver.
- **Tier 3 Semantic Search**: Strictly uses `openrouter` (`OPENROUTER_API_KEY` for `text-embedding-3-small` 1536-dim embeddings via `https://openrouter.ai/api/v1/embeddings`).

## Build & Run Commands
```bash
# Dev (no compile)
npm run dev                  # Full pipeline: scan → sync → resolve → dashboard
npm run start                # Same as dev
npm run start:sample         # Single candidate AWL-31428, max 10 jobs

# Individual pipeline steps
npm run scan                 # Branch 1 only: scan Greenhouse/Ashby URLs
npm run sync:candidates      # Branch 2 sync only: fetch ApplyWizz profiles
npm run resolve              # Resolution only: run 5-tier waterfall
npm run dashboard            # Start Express dashboard server only
npm run daemon               # Start queue worker daemon

# Submission
npm run dry-run              # Headful fill via src/submitter/runUserApplication.ts
npm run demo:doordash-headful # Headful DoorDash React-Select diagnostic
npm run submit               # Live submission CLI

# Database & Sandbox
npm run db:migrate           # Run all pending migrations (001–037)
npm run db:fix-rollup        # Inspect yesterday/today canonical stats
npm run backfill:profiles    # Refresh all Supabase profiles from ApplyWizz
npm run sandbox              # Run local Postgres sandbox environment (SANDBOX=true)
npm run sandbox:fresh        # Reset local sandbox Postgres database and start fresh pipeline

# Build & Prod
npm run build                # tsc compile → dist/ + Vite dashboard build
npm run build:dashboard      # vite build (dashboard TSX bundle)
npm run build:dashboard-css  # dashboard/public/dashboard.css via Tailwind
npm run start:prod           # node dist/server/index.js
npm run daemon:prod          # node dist/submitter/queueWorker.js

# Tests & Typecheck
npm run test                 # e2e integration test
npm run test:unit            # Node test runner + Vitest suite
npm run test:vitest          # Vitest unit test suite
npm run typecheck            # src (tsc --noEmit) + dashboard tree
npm run typecheck:dashboard  # dashboard/**/*.tsx only (dashboard/tsconfig.json)

# Utilities
npm run demo:fixture-31428   # Sync demo fixture data for AWL-31428
npm run ingest:storage       # Ingest CSV from Supabase Storage
npm run scan:zoho-connected  # Scan Zoho-connected profiles
npm run stats:companies      # Count unique companies automated in production DB2
npm run delete:old-jobs      # Delete old jobs and applications
```

## CLI Pipeline Flags (`src/index.ts`)
```
--skip-migrate       Skip migration check
--skip-scan          Skip Playwright/Ashby job scanning
--skip-sync          Skip candidate profile sync
--skip-resolve       Skip 5-tier answer resolution
--skip-dashboard     Skip starting dashboard server
--candidate=AWL-XXXX Target single candidate (also: --candidateId, --applywizzId, -c)
--limit=N            Process only N candidates (dev/testing)
--maxJobs=N          Cap jobs per candidate
--applicationId=XXX  Target single application
--verbose / -v       Enable tier telemetry logging
--port=N             Override server port
--input=path         Override CSV input path
--output=path        Override output directory
```

## Required Environment Variables
```env
# Core — required
SUPABASE_URL=
SUPABASE_SERVICE_KEY=              # Anon / publishable — browser (Realtime, dashboard template reads)
SUPABASE_SERVICE_ROLE_KEY=         # Service role — server DB/Storage only
SUPABASE_ANON_KEY=                 # Optional override for browser key
APPLYWIZZ_API_URL=                 # ApplyWizz candidate profile endpoint

# LLM — at least one required (based on LLM_PROVIDER)
LLM_PROVIDER=openrouter            # anthropic | openrouter | gemini | openai | ollama | bedrock
CLAUDE_API_KEY=
ANTHROPIC_WORKSPACE_ID=
CLAUDE_MODEL=claude-haiku-5-5
OPENROUTER_API_KEY=
OPENROUTER_MODEL=
GEMINI_API_KEY=
OPENAI_API_KEY=
LLM_TIMEOUT_MS=30000

# Server
PORT=3000
NODE_ENV=development
JWT_SECRET=
```

Dashboard sessions last **7 days**: login returns a Supabase `refreshToken`; `POST /api/auth/refresh` rotates it.

## Optional Environment Variables
```env
# Playwright & Concurrency
PLAYWRIGHT_TIMEOUT=30000
WORKER_POOL_SIZE=4                 # Parallel scanner workers (default 3, max 10)
RESOLVER_WORKER_POOL_SIZE=3        # Parallel candidate×job resolution workers during ingest
SUBMISSION_POOL_SIZE=3             # Submitter worker pool concurrency
MAX_CONCURRENT_BROWSERS=5          # Maximum concurrent live Chromium browser instances
BROWSER_LAUNCH_COOLDOWN_MS=1500    # Spacing between consecutive browser launches
SCANNER_JITTER_MIN_MS=3000
SCANNER_JITTER_MAX_MS=6000

# Storage & Filters
INPUT_CSV_PATH=./greenhouse_only_applywizz_prod(in).csv
OUTPUT_DIR=./output
RESUMES_DIR=./resumes
# MAX_JOB_QUESTIONS is retired. Jobs are not skipped solely because of field count.
REQUIRE_ZOHO_CONNECTED=false       # Ingest gate: when true, drop candidates with zoho_connected!=true or @gmail at ingestion
SUPABASE_STORAGE_BUCKET_RESUMES=resumes
SUPABASE_STORAGE_BUCKET_PROOFS=proofs_web

# Massive Residential Proxy (Ashby)
MASSIVE_ENDPOINT=https://network.joinmassive.com:65535
MASSIVE_USERNAME=
MASSIVE_PASSWORD=

# DataImpulse Residential Proxy (Ashby Fallback)
DATAIMPULSE_LOGIN=
DATAIMPULSE_PASSWORD=
DATAIMPULSE_HOST=gw.dataimpulse.com
DATAIMPULSE_PORT=823
APIFY_STRING=                      # Optional Apify proxy: http://username:password@hostname:port

# Zoho Mail Connector (OTP & Confirmation Proofs)
ZOHO_CONNECTOR_URL=https://zoho-mail-reader.onrender.com/
ZOHO_CONNECTOR_USER=
ZOHO_CONNECTOR_PASS=
OTP_RESOLUTION_POLL_INTERVAL_MS=10000
OTP_ATTEMPT_TIMEOUT_MS=60000

# Azure / Microsoft Graph (Notifications & SLA Poller)
AZURE_CLIENT_ID=
AZURE_CLIENT_SECRET=
AZURE_TENANT_ID=
AZURE_SENDER_EMAIL=
DISABLE_EMAIL=                        # Set to true to disable non-auth notification, digest, and report emails (Auth OTP remains enabled)
MS_GRAPH_BASE_URL=https://graph.microsoft.com

# CA-Candidate Ingestion Mapping
CA_MAPPING_API_URL=                  # Optional external endpoint returning daily CA-to-candidate assignments (falls back to admin work-history)
CA_NOTIFICATION_EMAIL_OVERRIDE=    # Redirect all CA/leadership emails to single address

# AWS Bedrock (if LLM_PROVIDER=bedrock)
AWS_REGION=us-east-1
BEDROCK_MODEL_ID=us.amazon.nova-2-lite-v1:0
BEDROCK_API_KEY=
AWS_ACCESS_KEY_ID=
AWS_SECRET_ACCESS_KEY=

# Railway deployment & Service Architecture
RAILWAY_ENV=true                   # Disables headful mode, caps memory
ENABLE_PIPELINE_STOP=false         # Allow admin ⏹ Stop + CLI SIGINT
INGEST_ONLY=false                  # Start server in ingest-only mode
WEB_SERVICE_URL=                   # Main web service URL for ingest/worker WebSocket event forwarding
DASHBOARD_MODE=tsx                 # 'tsx' (Vite build dist/client) or 'html' (Babel in-browser legacy)
PIPELINE_VERBOSE=false             # Compact pipeline summaries vs verbose logs

# Local Sandbox Mode
SANDBOX=true                       # Run with local PostgreSQL container
```

## Deployment

The [Greenhouse Railway project](https://railway.com/project/86e0a438-a334-4839-a1da-25553ae42bd0) hosts these services in `production` in San Francisco (`sfo`). Service and deployment metadata were checked on December 17, 2026.

| Service | Role |
|---|---|
| `greehouse_apply` | [Operator dashboard and API](https://gh.applywizz.ai) |
| `injest` | Bulk CSV ingest and answer resolution |
| `worker` | Processes the bulk submission queue |
| `autobots-mcp` | Authenticated candidate service, built from Greenhouse Apply |
| `autobots` | [Agent chat and browser runtime](https://autobots-production.up.railway.app), built from the separate [Agent repository](https://github.com/yaswanthnaidu-yalla-applywizz/autobots) |

Greenhouse Apply's checked-in `railway.json` references the root `Dockerfile`, starts `node dist/bootstrap.js`, and checks `GET /api/health`. The bootstrap selects the candidate service when `AUTOBOTS_MCP_ONLY=true`. Otherwise it starts the server. `RAILWAY_ENV=true` selects headless Playwright and applies Railway memory limits.

### Data stores

| Store | Role |
|---|---|
| [Supabase DB2](https://supabase.com/dashboard/project/rrqsqakctbrhqcoqavoj) | Production Postgres for profiles, application records, job templates, QA-bank entries, and events |
| [Supabase Storage](https://supabase.com/dashboard/project/rrqsqakctbrhqcoqavoj/storage/buckets) | Private résumé, CSV, and proof buckets |
| DB1 | Local Docker Postgres sandbox through `SANDBOX=true` |
| Agent SQLite | Local run and playbook state |
| Cloudflare D1 and R2 | Agent declares D1 database `autobots-db` and R2 bucket `autobots-proofs`. Active use by the Railway deployment remains unverified. |

### Railway and database checks

Use the `railway` CLI for deployment status, logs, and service configuration. Use the authenticated Railway connector for read-only checks when the CLI is unavailable. Use `postgres-db2` for production metadata and `postgres-db1` for requested sandbox reads.
