# Database Migration to AWS & Public Schema Authentication Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Migrate the PostgreSQL database and file storage from Supabase to AWS (RDS/Aurora PostgreSQL + S3), replacing Supabase Auth with self-contained, native TOTP MFA and JWT authentication in the `public.gh_users` table.

**Architecture:** 
1. Database access transitions from the `@supabase/supabase-js` HTTP API client to a direct `pg.Pool` connection pool using `DATABASE_URL`, backed by the battle-tested PostgREST query adapter already present in `src/db/sandboxClient.ts` so no existing queries need refactoring.
2. User authentication transitions from Supabase GoTrue (`auth.users`, `auth.mfa_factors`) to native Node.js libraries (`otplib`, `jsonwebtoken`, `qrcode`) storing state in `public.gh_users`. Existing plain-text Base32 TOTP secrets are migrated so existing users do not have to re-enroll.
3. Proof screenshot and resume storage transitions from Supabase Storage API to AWS S3 (`@aws-sdk/client-s3`).

**Tech Stack:** Node.js, TypeScript, Express, PostgreSQL (`pg`), `otplib`, `jsonwebtoken`, `qrcode`, AWS SDK for S3 (`@aws-sdk/client-s3`), Zod.

**Spec:** User request to migrate database to AWS, manage auth in `public` schema (Option A), preserve passwordless email-OTP + Microsoft Authenticator TOTP flow, migrate existing users, issue standard JWTs, and handle proof buckets in S3.

## Global Constraints

- Never break existing application queries: the ~249 call sites using `getDbClient().from('table').select()...` must remain functional.
- Zero user re-enrollment: existing Base32 TOTP secrets from Supabase `auth.mfa_factors` must work directly in `otplib`.
- Session TTL: operators get 8 hours hard cap; staff (`dev`, `admin`, `manager`) get 7 days.
- Headless and headful compatibility: no environment variable changes may break Playwright execution.

## Review Focus

1. **Token Expiry & Role Claims:** Operators must receive 8-hour tokens; dev/admin/manager must receive 7-day tokens with correct `role` in the JWT payload.
2. **Clock Drift in TOTP:** `otplib` must allow a window step of 1 ($\pm 30$ seconds) to prevent false rejection of valid Microsoft Authenticator codes.
3. **Database SSL Requirements:** Connecting to AWS RDS/Aurora requires `ssl: { rejectUnauthorized: false }` or appropriate SSL settings in `pg.Pool`.
4. **Storage Fallbacks:** When S3 is not configured (e.g. local offline dev), storage must gracefully fall back to local disk (`storage_sandbox/`).
5. **Idempotent User Migration:** Migrating users from Supabase to `public.gh_users` must be re-runnable with `ON CONFLICT (lower(email)) DO UPDATE`.

---

## Required Environment Variables

When running against the new AWS DB and S3 setup, the application requires:

```env
# Database & Auth
DATABASE_URL=postgresql://<db_user>:<db_password>@<aws_rds_host>:5432/<db_name>?sslmode=require
JWT_SECRET=your-secure-random-jwt-secret-key-min-32-chars

# AWS S3 Storage (Web Proofs, Failed Proofs, Resumes)
AWS_REGION=us-east-1
AWS_ACCESS_KEY_ID=...
AWS_SECRET_ACCESS_KEY=...
AWS_S3_BUCKET_PROOFS=applywizz-proofs
AWS_S3_BUCKET_RESUMES=applywizz-resumes

# Azure / Microsoft 365 (Email OTP)
AZURE_CLIENT_ID=...
AZURE_CLIENT_SECRET=...
AZURE_TENANT_ID=...
AZURE_SENDER_EMAIL=...
```

---

## Tasks

### Task 1: Package Dependencies & Environment Schema Updates

**Files:**
- Modify: `package.json`
- Modify: `src/config/env.ts`
- Test: `tests/envConfigAws.test.ts`

**Interfaces:**
- Consumes: `process.env.DATABASE_URL`, `process.env.JWT_SECRET`, `process.env.AWS_S3_BUCKET_PROOFS`
- Produces: `config.DATABASE_URL`, `config.JWT_SECRET`, `config.AWS_S3_BUCKET_PROOFS`, `config.AWS_S3_BUCKET_RESUMES`

- [ ] **Step 1: Install required production packages**
  Run: `npm install jsonwebtoken otplib @aws-sdk/client-s3 && npm install --save-dev @types/jsonwebtoken`
- [ ] **Step 2: Write failing unit test for AWS environment configuration**
  Create `tests/envConfigAws.test.ts` verifying `DATABASE_URL` and `JWT_SECRET` parsing and deprecation of mandatory Supabase credentials.
- [ ] **Step 3: Run test to verify it fails**
  Run: `npx tsx tests/envConfigAws.test.ts`
- [ ] **Step 4: Update `src/config/env.ts`**
  Make `DATABASE_URL` an allowed primary DB source; add `JWT_SECRET` with validation; add `AWS_S3_BUCKET_PROOFS` and `AWS_S3_BUCKET_RESUMES`; relax mandatory `SUPABASE_URL` checks when `DATABASE_URL` is set.
- [ ] **Step 5: Run test to verify it passes**
  Run: `npx tsx tests/envConfigAws.test.ts`
- [ ] **Step 6: Commit**
  ```bash
  git add package.json package-lock.json src/config/env.ts tests/envConfigAws.test.ts
  git commit -m "feat(config): add dependencies and env vars for AWS DB, JWT, and S3"
  ```

---

### Task 2: Native PostgreSQL Client Adapter (`src/db/client.ts`)

**Files:**
- Modify: `src/db/client.ts`
- Modify: `src/db/sandboxClient.ts`
- Test: `tests/pgClientCompatibility.test.ts`

**Interfaces:**
- Consumes: `DATABASE_URL`
- Produces: `getDbClient() -> SupabaseClient`-compatible query builder executing raw SQL via `pg.Pool`

- [ ] **Step 1: Write test verifying `getDbClient().from('gh_users').select()` executes over `pg.Pool`**
  Create `tests/pgClientCompatibility.test.ts` verifying chaining (`.from()`, `.select()`, `.eq()`, `.maybeSingle()`, `.upsert()`) against PostgreSQL.
- [ ] **Step 2: Run test to verify failure / baseline**
  Run: `npx tsx tests/pgClientCompatibility.test.ts`
- [ ] **Step 3: Update `src/db/client.ts`**
  When `DATABASE_URL` is provided (or when Supabase credentials are absent), instantiate a production `pg.Pool` and wrap it in the `SandboxClient` query builder interface.
- [ ] **Step 4: Run test to verify it passes**
  Run: `npx tsx tests/pgClientCompatibility.test.ts`
- [ ] **Step 5: Commit**
  ```bash
  git add src/db/client.ts tests/pgClientCompatibility.test.ts
  git commit -m "feat(db): route getDbClient queries to pg.Pool when DATABASE_URL is set"
  ```

---

### Task 3: Public Auth Schema Migration & User Migration Script

**Files:**
- Create: `src/db/migrations/050_public_auth_gh_users.sql`
- Create: `scripts/migrateAuthUsersToPublic.ts`
- Test: `tests/userMigrationScript.test.ts`

**Interfaces:**
- Consumes: Supabase `auth.users` and `auth.mfa_factors`
- Produces: `public.gh_users` with columns: `id`, `email`, `name`, `role`, `totp_secret`, `totp_verified`, `totp_enrolled_at`, `last_sign_in_at`

- [ ] **Step 1: Write migration SQL in `src/db/migrations/050_public_auth_gh_users.sql`**
  ```sql
  ALTER TABLE public.gh_users 
    ADD COLUMN IF NOT EXISTS id UUID DEFAULT gen_random_uuid(),
    ADD COLUMN IF NOT EXISTS totp_secret TEXT,
    ADD COLUMN IF NOT EXISTS totp_verified BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS totp_enrolled_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS last_sign_in_at TIMESTAMPTZ;
  CREATE UNIQUE INDEX IF NOT EXISTS idx_gh_users_email_lower ON public.gh_users (lower(email));
  ```
- [ ] **Step 2: Write test for user migration mapping**
  Create `tests/userMigrationScript.test.ts` checking that `auth.users` + `auth.mfa_factors` rows map correctly to `gh_users` rows.
- [ ] **Step 3: Implement `scripts/migrateAuthUsersToPublic.ts`**
  Connects to the database and executes the migration query:
  ```sql
  UPDATE public.gh_users u
  SET totp_secret = f.secret,
      totp_verified = true,
      totp_enrolled_at = f.created_at
  FROM auth.users au
  JOIN auth.mfa_factors f ON f.user_id = au.id
  WHERE lower(u.email) = lower(au.email)
    AND f.factor_type = 'totp'
    AND f.status = 'verified';
  ```
- [ ] **Step 4: Run test to verify it passes**
  Run: `npx tsx tests/userMigrationScript.test.ts`
- [ ] **Step 5: Commit**
  ```bash
  git add src/db/migrations/050_public_auth_gh_users.sql scripts/migrateAuthUsersToPublic.ts tests/userMigrationScript.test.ts
  git commit -m "feat(auth): add public schema auth columns and user migration script"
  ```

---

### Task 4: Native TOTP Verification & JWT Token Issuance

**Files:**
- Create: `src/server/services/nativeAuthService.ts`
- Modify: `src/server/routes/auth.ts`
- Test: `tests/nativeAuthService.test.ts`

**Interfaces:**
- Consumes: User email, 6-digit TOTP code, `config.JWT_SECRET`
- Produces:
  - `verifyTotp(secret: string, token: string): boolean`
  - `generateTotpEnrollment(email: string): Promise<{ secret: string, qrCode: string, uri: string }>`
  - `issueUserJwt(user: { id: string, email: string, role: AppRole }): string`

- [ ] **Step 1: Write failing test for native TOTP generation, validation, and JWT signing**
  Create `tests/nativeAuthService.test.ts`.
- [ ] **Step 2: Run test to verify it fails**
  Run: `npx tsx tests/nativeAuthService.test.ts`
- [ ] **Step 3: Implement `src/server/services/nativeAuthService.ts`**
  Use `otplib.authenticator` with window step 1; use `qrcode.toDataURL` for QR code rendering; use `jsonwebtoken.sign` with role-based TTLs (8h for operator, 7d for dev/admin/manager).
- [ ] **Step 4: Refactor `src/server/routes/auth.ts`**
  - In `POST /api/auth/login`: query `public.gh_users`. If TOTP code provided, verify with `nativeAuthService.verifyTotp`. Return JWT token.
  - In `POST /api/auth/verify-signup-otp`: generate TOTP secret, save to `gh_users`, return QR code for Microsoft Authenticator scanning.
  - In `POST /api/auth/verify-mfa-enrollment`: verify first code, mark `totp_verified = true`, return JWT.
- [ ] **Step 5: Run tests to verify they pass**
  Run: `npx tsx tests/nativeAuthService.test.ts`
- [ ] **Step 6: Commit**
  ```bash
  git add src/server/services/nativeAuthService.ts src/server/routes/auth.ts tests/nativeAuthService.test.ts
  git commit -m "feat(auth): replace Supabase GoTrue with native TOTP and JWT authentication"
  ```

---

### Task 5: Auth Middleware & Directory Sync

**Files:**
- Modify: `src/server/middleware/auth.ts`
- Modify: `src/server/authDirectory.ts`
- Modify: `src/server/authUserLookup.ts`
- Test: `tests/nativeAuthMiddleware.test.ts`

**Interfaces:**
- Consumes: HTTP request `Authorization: Bearer <jwt>`
- Produces: `req.user = { id, email, role }`

- [ ] **Step 1: Write test for `requireAuth` using signed JWTs**
  Create `tests/nativeAuthMiddleware.test.ts` asserting valid tokens pass, expired tokens return 401, invalid tokens return 401.
- [ ] **Step 2: Run test to verify failure**
  Run: `npx tsx tests/nativeAuthMiddleware.test.ts`
- [ ] **Step 3: Update `src/server/middleware/auth.ts`**
  Replace `supabase.auth.getUser(token)` with `jwt.verify(token, config.JWT_SECRET)`.
- [ ] **Step 4: Update `src/server/authDirectory.ts` and `authUserLookup.ts`**
  Query `public.gh_users` via `getDbClient()` instead of calling `supabase.auth.admin.listUsers()`.
- [ ] **Step 5: Run test to verify it passes**
  Run: `npx tsx tests/nativeAuthMiddleware.test.ts`
- [ ] **Step 6: Commit**
  ```bash
  git add src/server/middleware/auth.ts src/server/authDirectory.ts src/server/authUserLookup.ts tests/nativeAuthMiddleware.test.ts
  git commit -m "feat(auth): verify JWT in requireAuth middleware and query gh_users for directory"
  ```

---

### Task 6: AWS S3 Storage Adapter (`src/db/storage.ts`)

**Files:**
- Modify: `src/db/storage.ts`
- Test: `tests/s3StorageAdapter.test.ts`

**Interfaces:**
- Consumes: S3 bucket name (`AWS_S3_BUCKET_PROOFS`), file buffer/path
- Produces: `uploadProofScreenshot()`, `downloadResume()`, `getPublicProofUrl()`

- [ ] **Step 1: Write test for S3 storage upload and URL resolution**
  Create `tests/s3StorageAdapter.test.ts`.
- [ ] **Step 2: Run test to verify it fails**
  Run: `npx tsx tests/s3StorageAdapter.test.ts`
- [ ] **Step 3: Update `src/db/storage.ts`**
  When AWS credentials and `AWS_S3_BUCKET_PROOFS` are configured, use `S3Client` from `@aws-sdk/client-s3` with `PutObjectCommand` and `GetObjectCommand`. Keep sandbox local filesystem fallback intact.
- [ ] **Step 4: Run test to verify it passes**
  Run: `npx tsx tests/s3StorageAdapter.test.ts`
- [ ] **Step 5: Commit**
  ```bash
  git add src/db/storage.ts tests/s3StorageAdapter.test.ts
  git commit -m "feat(storage): support AWS S3 for proof screenshots and resumes"
  ```

---

### Task 7: End-to-End Auth & Pipeline Verification

**Files:**
- Create: `tests/e2eAwsAuthMigration.test.ts`

- [ ] **Step 1: Write end-to-end integration test**
  Simulate:
  1. Login with an existing user's migrated TOTP secret $\to$ receives valid JWT.
  2. Access protected endpoint (`/api/auth/me`) $\to$ passes with correct role.
  3. New user signup flow (email OTP $\to$ TOTP setup $\to$ login).
- [ ] **Step 2: Run full unit test suite**
  Run: `npm run test:unit`
- [ ] **Step 3: Run TypeScript typecheck**
  Run: `npm run typecheck`
- [ ] **Step 4: Commit**
  ```bash
  git add tests/e2eAwsAuthMigration.test.ts
  git commit -m "test: add end-to-end verification for AWS DB and public auth migration"
  ```
