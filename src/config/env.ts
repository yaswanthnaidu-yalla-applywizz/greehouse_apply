/**
 * @fileoverview Environment configuration loader and validator for Greenhouse Job Application Automation (V1).
 *
 * Loads environment variables from `.env` using dotenv and validates types and defaults
 * using Zod. Throws an explicit error if required configurations are invalid.
 */

import dotenv from 'dotenv';
import { z } from 'zod';
import { createLogger } from '../utils/logger.js';

const log = createLogger('Env');

// Load variables from .env file into process.env
if (process.env.SANDBOX === 'true' || process.env.SANDBOX === '1') {
  dotenv.config({ path: '.env.sandbox' });
}
const envConfig = dotenv.config();
if (envConfig.parsed?.OPENROUTER_API_KEY) {
  process.env.OPENROUTER_API_KEY = envConfig.parsed.OPENROUTER_API_KEY;
}

/**
 * Zod schema defining required and optional environment variables with strict validation rules.
 */
const envSchema = z.object({
  /** HTTP server port for Express REST API */
  PORT: z.coerce.number().int().positive().default(3000),

  /** Runtime environment */
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),

  /** Base URL or full endpoint for ApplyWizz candidate details API */
  APPLYWIZZ_API_URL: z.string().default('https://www.apply-wizz.me/api/get-client-details?applywizz_id='),

  /** Selected LLM provider for synthesis */
  LLM_PROVIDER: z.enum(['anthropic', 'openrouter', 'gemini', 'openai', 'ollama', 'bedrock']).default('anthropic'),

  /** Claude / Anthropic API Key */
  CLAUDE_API_KEY: z.string().optional(),
  ANTHROPIC_API_KEY: z.string().optional(),

  /** Anthropic Workspace ID */
  ANTHROPIC_WORKSPACE_ID: z.string().optional(),
  CLAUDE_WORKSPACE_ID: z.string().optional(),

  /** Claude Model ID for Tier 5 resolution */
  CLAUDE_MODEL: z.string().default('claude-haiku-5-5'),
  CLAUDE_SONNET_MODEL: z.string().default('claude-sonnet-5-5'),

  /** AWS Region for Bedrock */
  AWS_REGION: z.string().default('us-east-1'),

  /** AWS Bedrock API key (Bearer token) */
  BEDROCK_API_KEY: z.string().optional(),

  /** Standard AWS bearer token environment variable for Bedrock */
  AWS_BEARER_TOKEN_BEDROCK: z.string().optional(),

  /** AWS IAM Access Key ID (optional if using BEDROCK_API_KEY) */
  AWS_ACCESS_KEY_ID: z.string().optional(),

  /** AWS IAM Secret Access Key (optional if using BEDROCK_API_KEY) */
  AWS_SECRET_ACCESS_KEY: z.string().optional(),

  /** AWS Bedrock Model ID / Inference Profile ID */
  BEDROCK_MODEL_ID: z.string().default('us.amazon.nova-2-lite-v1:0'),

  /** AWS Bedrock Embedding Model ID */
  BEDROCK_EMBEDDING_MODEL_ID: z.string().default('amazon.titan-embed-text-v2:0'),

  /** Enable AWS Bedrock Prompt Caching */
  BEDROCK_ENABLE_PROMPT_CACHING: z.coerce.boolean().default(true),

  /** Ollama Base URL */
  OLLAMA_BASE_URL: z.string().default('http://127.0.0.1:11434/v1'),

  /** Ollama Model ID */
  OLLAMA_MODEL: z.string().default('llama3.1:latest'),

  /** OpenRouter API key */
  OPENROUTER_API_KEY: z.string().optional(),

  /** OpenRouter Model ID */
  OPENROUTER_MODEL: z.string().default('google/gemini-2.5-flash'),

  /** OpenRouter model used for low-confidence Tier 5 escalation. */
  DEEPSEEK_R1_MODEL: z.string().default('deepseek/deepseek-r1-0528'),
  DEEPSEEK_FLASH_MODEL: z.string().default('deepseek/deepseek-v4.1-flash-1017'),

  /** Generic LLM API key fallback */
  LLM_API_KEY: z.string().optional(),

  /** Google Gemini API key */
  GEMINI_API_KEY: z.string().optional(),

  /** OpenAI API key */
  OPENAI_API_KEY: z.string().optional(),

  /** Timeout in milliseconds for LLM provider API requests (default: 30000) */
  LLM_TIMEOUT_MS: z.coerce.number().int().positive().default(30000),

  /** Navigation and interaction timeout in milliseconds for Playwright */
  PLAYWRIGHT_TIMEOUT: z.coerce.number().int().positive().default(30000),

  /** Maximum parallel Playwright browser instances / pages */
  WORKER_POOL_SIZE: z.preprocess(
    (v) => (v === '' || v === null || v === undefined ? undefined : v),
    z.coerce.number().int().min(0).max(50).optional().default(0)
  ),

  /** Parallel candidate×job resolution workers during ingest (Railway 1GB: keep at 3) */
  RESOLVER_WORKER_POOL_SIZE: z.preprocess(
    (v) => (v === '' || v === null || v === undefined ? undefined : v),
    z.coerce.number().int().min(1).max(20).default(3)
  ),

  /** Flag indicating deployment on Railway free-tier (caps memory, disables headful) */
  RAILWAY_ENV: z.coerce.boolean().default(false),

  /** Allow admin/CLI cooperative pipeline stop (also enabled when NODE_ENV=development) */
  ENABLE_PIPELINE_STOP: z.coerce.boolean().default(false),

  /** Per-URL scan + per-field resolution logs (default: compact pipeline summaries only) */
  PIPELINE_VERBOSE: z.coerce.boolean().default(false),

  /** Ingest-only server mode: health check + ingest endpoints only */
  INGEST_ONLY: z.string().optional().default('false'),

  /** Submitter worker pool concurrency / lane count (default '3') */
  SUBMISSION_POOL_SIZE: z.string().optional().default('3'),

  /** Ingest gate: when true, drop candidates with zoho_connected!=true or @gmail emails at ingestion */
  REQUIRE_ZOHO_CONNECTED: z.coerce.boolean().default(false),

  /** Maximum concurrent live Chromium browser instances across all workers/dry-runs (default: 5) */
  MAX_CONCURRENT_BROWSERS: z.coerce.number().int().min(1).max(15).default(5),

  /** Minimum spacing in ms between consecutive browser launches to prevent CPU/memory burst spikes (default: 1500) */
  BROWSER_LAUNCH_COOLDOWN_MS: z.coerce.number().int().min(0).max(10000).default(1500),

  /** PostgreSQL database connection string (AWS RDS / Aurora or local Postgres) */
  DATABASE_URL: z.string().optional(),

  /** JWT Secret for backend session verification (falls back to default if unset) */
  JWT_SECRET: z.string().default('greenhouse-automation-jwt-secret-key'),

  /** AWS S3 bucket name for greenhouse proofs, screenshots, and uploads */
  AWS_S3_BUCKET: z.string().optional(),

  /** AWS S3 key prefix for organizing greenhouse storage inside the bucket */
  AWS_S3_PREFIX: z.string().default('greenhouse'),

  /** Minimum jitter delay in milliseconds between consecutive browser requests */
  SCANNER_JITTER_MIN_MS: z.coerce.number().int().nonnegative().default(3000),

  /** Maximum jitter delay in milliseconds between consecutive browser requests */
  SCANNER_JITTER_MAX_MS: z.coerce.number().int().nonnegative().default(6000),

  /** Filesystem path to the input jobs CSV */
  INPUT_CSV_PATH: z.string().default('./greenhouse_only_applywizz_prod(in).csv'),

  /** Output directory for intermediate JSON and CSV artifacts */
  OUTPUT_DIR: z.string().default('./output'),

  /** Local directory for cached candidate master PDF resumes */
  RESUMES_DIR: z.string().default('./resumes'),

  /** Supabase Project URL */
  SUPABASE_URL: z.string().optional(),

  /** Supabase Service Role Secret Key */
  SUPABASE_SERVICE_KEY: z.string().optional(),

  /** Alias used by Supabase docs / Railway templates — resolved in getDbClient() if SERVICE_KEY is anon */
  SUPABASE_SERVICE_ROLE_KEY: z.string().optional(),

  /** Supabase anon key (browser Realtime only; safe to expose to authenticated dashboard clients) */
  SUPABASE_ANON_KEY: z.string().optional(),

  /** Supabase Storage bucket for candidate resumes */
  SUPABASE_STORAGE_BUCKET_RESUMES: z.string().default('resumes'),

  /** Supabase Storage bucket for application confirmation proof screenshots */
  SUPABASE_STORAGE_BUCKET_PROOFS: z.string().default('proofs_web'),

  /** Zoho Mail Reader Connector URL */
  ZOHO_CONNECTOR_URL: z.string().default('https://mailreader.applywizz.ai/'),

  /** Zoho Mail Reader Login Username / Email */
  ZOHO_CONNECTOR_USER: z.string().optional(),

  /** Zoho Mail Reader Login Password */
  ZOHO_CONNECTOR_PASS: z.string().optional(),

  /** Zoho Mail Reader timeout in milliseconds (default: 180000) */
  ZOHO_CONNECTOR_TIMEOUT_MS: z.coerce.number().int().positive().default(180000),

  /** Zoho Mail Reader polling interval in milliseconds (default: 5000) */
  ZOHO_CONNECTOR_POLL_INTERVAL_MS: z.coerce.number().int().positive().default(5000),

  /** Parallel Zoho Reader browser instances reserved for OTP lookup */
  ZOHO_OTP_WORKER_POOL_SIZE: z.coerce.number().int().positive().default(15),

  /** OTP resolution service poll interval in milliseconds */
  OTP_RESOLUTION_POLL_INTERVAL_MS: z.coerce.number().int().positive().default(10000),

  /** Per-attempt OTP lookup timeout in milliseconds */
  OTP_ATTEMPT_TIMEOUT_MS: z.coerce.number().int().positive().default(60000),

  /** Azure Communication / Microsoft 365 Client ID */
  AZURE_CLIENT_ID: z.string().optional(),

  /** Azure Communication / Microsoft 365 Client Secret */
  AZURE_CLIENT_SECRET: z.string().optional(),

  /** Azure Communication / Microsoft 365 Tenant ID */
  AZURE_TENANT_ID: z.string().optional(),

  /** Microsoft 365 Tenant ID alias */
  MS365_TENANT_ID: z.string().optional(),

  /** Azure / M365 Verified Sender Email */
  AZURE_SENDER_EMAIL: z.string().optional(),

  /** Azure Communication Services Endpoint (Optional) */
  AZURE_COMMUNICATION_ENDPOINT: z.string().optional(),

  /** When true, disables non-auth notification, digest, and report emails (Auth OTP remains enabled) */
  DISABLE_EMAIL: z.preprocess((val) => {
    if (typeof val === 'string') {
      const normalized = val.trim().toLowerCase();
      if (normalized === 'true' || normalized === '1') return true;
      if (normalized === 'false' || normalized === '0') return false;
    }
    return val;
  }, z.boolean().default(false)),

  /**
   * When set, all post-ingest CA notification emails go to this address
   * instead of each CA (sandbox / local testing).
   */
  CA_NOTIFICATION_EMAIL_OVERRIDE: z.string().optional(),

  /** ApplyWizz CA Management authorized emails API endpoint */
  AUTHORIZED_EMAILS_API: z.string().default('https://applywizz-ca-management.vercel.app/api/ca/emails'),

  /** ApplyWizz CA Management work-history API endpoint (must include /api/ca/work-history) */
  WORK_HISTORY_API_URL: z
    .string()
    .default('https://applywizz-ca-management.vercel.app/api/ca/work-history'),

  /** Optional endpoint for daily CA-to-candidate assignment mapping */
  CA_MAPPING_API_URL: z.string().optional(),

  /** Additional comma-separated list of emails permitted to sign up */
  ALLOWED_SIGNUP_EMAILS: z.string().default('yaswanthnaiduyalla@applywizz.ai'),

  /** DataImpulse Residential Proxy Login */
  DATAIMPULSE_LOGIN: z.string().optional(),

  /** DataImpulse Residential Proxy Password */
  DATAIMPULSE_PASSWORD: z.string().optional(),

  /** Apify Residential Proxy URL (http://username:password@hostname:port) */
  APIFY_STRING: z.string().optional(),

  /** DataImpulse Proxy Gateway Host */
  DATAIMPULSE_HOST: z.string().default('gw.dataimpulse.com'),

  /** DataImpulse Proxy Gateway Port */
  DATAIMPULSE_PORT: z.coerce.number().int().positive().default(823),

  /** Massive Residential Proxy Endpoint */
  MASSIVE_ENDPOINT: z.preprocess((val) => {
    if (typeof val === 'string') return val.trim();
    return val;
  }, z.string().default('https://network.joinmassive.com:65535')),

  /** Massive Residential Proxy Username */
  MASSIVE_USERNAME: z.preprocess((val) => {
    if (typeof val === 'string') return val.trim();
    return val;
  }, z.string().optional()),

  /** Massive Residential Proxy Password */
  MASSIVE_PASSWORD: z.preprocess((val) => {
    if (typeof val === 'string') return val.trim();
    return val;
  }, z.string().optional()),

  /** Massive Device Type targeting ('mobile' | 'residential' | 'common' | 'auto') */
  MASSIVE_DEVICE_TYPE: z.preprocess((val) => {
    if (typeof val === 'string') return val.trim();
    return val;
  }, z.enum(['mobile', 'residential', 'common', 'auto']).default('mobile')),

  /** ApplyWizz S3 Bucket Base URL for master resumes */
  APPLYWIZZ_S3_BASE_URL: z.string().default('https://applywizz-prod.s3.us-east-2.amazonaws.com'),

  /** Enable stats rollup and working table pruning during ingestion (strictly configurable via env) */
  ENABLE_STATS_ROLLUP: z.preprocess((val) => {
    if (typeof val === 'string') {
      const normalized = val.trim().toLowerCase();
      if (normalized === 'true' || normalized === '1') return true;
      if (normalized === 'false' || normalized === '0') return false;
    }
    return val;
  }, z.boolean()),

  /** OpenRouter API Base URL */
  OPENROUTER_BASE_URL: z.string().default('https://openrouter.ai/api/v1'),

  /** OpenRouter HTTP-Referer header for app attribution */
  OPENROUTER_HTTP_REFERER: z.string().default('https://apply-wizz.me'),

  /** Microsoft Entra ID Login Base URL */
  MS_LOGIN_BASE_URL: z.string().default('https://login.microsoftonline.com'),

  /** Microsoft Graph API Base URL */
  MS_GRAPH_BASE_URL: z.string().default('https://graph.microsoft.com'),

  /** External worker service URL for Playwright dry-run / submissions */
  WORKER_SERVICE_URL: z.string().optional(),

  /** Service 1 Railway private URL for cross-service events and callbacks */
  WEB_SERVICE_URL: z.string().optional(),

  /** Shared secret for inter-service internal worker routes (/api/internal/*) */
  INTERNAL_API_SECRET: z.string().optional(),

  /** CapSolver API key. Feature is inert when empty. */
  CAPSOLVER_API_KEY: z.string().optional(),

  /** Global rollout switch. Accepts only the literal string "true" as enabled. */
  CAPSOLVER_ENABLED: z.string().optional().default('false'),

  /** CapSolver API base URL. */
  CAPSOLVER_API_BASE: z.string().default('https://api.capsolver.com'),

  /** Attempts per submission run. Keep at 1. */
  CAPSOLVER_MAX_ATTEMPTS: z.coerce.number().int().positive().default(1),

  /** Total solve budget in milliseconds. */
  CAPSOLVER_TIMEOUT_MS: z.coerce.number().int().positive().default(120_000),

  /** Poll interval in milliseconds. */
  CAPSOLVER_POLL_INTERVAL_MS: z.coerce.number().int().positive().default(3_000),
});

/**
 * Parses and validates environment variables.
 */
const parseResult = envSchema.safeParse(process.env);

if (!parseResult.success) {
  const errorDetails = JSON.stringify(parseResult.error.format(), null, 2);
  log.error('❌ Environment configuration validation failed:\n', errorDetails);
  throw new Error(`Invalid environment configuration: ${errorDetails}`);
}

const rawEnv = parseResult.data;

if (!process.env.JWT_SECRET && rawEnv.NODE_ENV === 'production') {
  log.warn('⚠️ JWT_SECRET environment variable is not set; falling back to default key. Set JWT_SECRET in production variables.');
}

function getEnvValue(name: string): string {
  if (process.env[name] && process.env[name]!.trim()) {
    return process.env[name]!.trim();
  }
  for (const [key, value] of Object.entries(process.env)) {
    if (key.trim() === name && value && value.trim()) {
      return value.trim();
    }
  }
  return '';
}

const resolvedClaudeApiKey = (
  rawEnv.CLAUDE_API_KEY ||
  rawEnv.ANTHROPIC_API_KEY ||
  getEnvValue('CLAUDE_API_KEY') ||
  getEnvValue('ANTHROPIC_API_KEY') ||
  ''
).trim();

const resolvedClaudeWorkspaceId = (
  rawEnv.ANTHROPIC_WORKSPACE_ID ||
  rawEnv.CLAUDE_WORKSPACE_ID ||
  getEnvValue('ANTHROPIC_WORKSPACE_ID') ||
  getEnvValue('CLAUDE_WORKSPACE_ID') ||
  ''
).trim();

const resolvedGeminiApiKey = (
  rawEnv.GEMINI_API_KEY ||
  getEnvValue('GEMINI_API_KEY') ||
  ''
).trim();

const envLlmProvider = (getEnvValue('LLM_PROVIDER') || rawEnv.LLM_PROVIDER || 'anthropic').toLowerCase();
const resolvedLlmProvider: 'anthropic' | 'gemini' | 'ollama' | 'openrouter' =
  envLlmProvider === 'gemini'
    ? 'gemini'
    : envLlmProvider === 'ollama'
      ? 'ollama'
      : envLlmProvider === 'openrouter'
        ? 'openrouter'
        : 'anthropic';

/**
 * Resolves the active LLM API key based on the configured LLM_PROVIDER and available keys.
 *
 * @param _env - Parsed environment data
 * @returns The active LLM API key string, or empty string if not configured
 */
function resolveLlmApiKey(_env: typeof rawEnv): string {
  if (resolvedLlmProvider === 'gemini') {
    return resolvedGeminiApiKey || resolvedClaudeApiKey;
  }
  if (resolvedLlmProvider === 'ollama') {
    return 'ollama-local';
  }
  if (resolvedLlmProvider === 'openrouter') {
    return rawEnv.OPENROUTER_API_KEY || getEnvValue('OPENROUTER_API_KEY') || resolvedClaudeApiKey;
  }
  return resolvedClaudeApiKey;
}

const isSandboxEnv = process.env.SANDBOX === 'true' || process.env.SANDBOX === '1';

/**
 * Strongly-typed application configuration object.
 */
export const config = {
  ...rawEnv,
  DATABASE_URL: (process.env.DATABASE_URL || rawEnv.DATABASE_URL || '').trim(),
  AWS_S3_BUCKET: (process.env.AWS_S3_BUCKET || rawEnv.AWS_S3_BUCKET || '').trim(),
  AWS_S3_PREFIX: (process.env.AWS_S3_PREFIX || rawEnv.AWS_S3_PREFIX || 'greenhouse').trim(),
  LLM_PROVIDER: resolvedLlmProvider,
  CLAUDE_API_KEY: resolvedClaudeApiKey || undefined,
  ANTHROPIC_WORKSPACE_ID: resolvedClaudeWorkspaceId || undefined,
  CLAUDE_MODEL: (getEnvValue('CLAUDE_MODEL') || rawEnv.CLAUDE_MODEL || 'claude-haiku-5-5').trim(),
  CLAUDE_SONNET_MODEL: (getEnvValue('CLAUDE_SONNET_MODEL') || rawEnv.CLAUDE_SONNET_MODEL || 'claude-sonnet-5-5').trim(),
  GEMINI_API_KEY: resolvedGeminiApiKey || undefined,
  GEMINI_MODEL: (getEnvValue('GEMINI_MODEL') || 'gemini-3.5-flash-lite').trim(),
  GEMINI_DEEP_MODEL: (getEnvValue('GEMINI_DEEP_MODEL') || 'gemini-3.5-flash-lite').trim(),
  GEMINI_FALLBACK_MODEL: (getEnvValue('GEMINI_FALLBACK_MODEL') || 'gemini-flash-lite-latest').trim(),
  OLLAMA_ENDPOINT: (getEnvValue('OLLAMA_ENDPOINT') || 'http://localhost:11434').trim(),
  OLLAMA_MODEL: (getEnvValue('OLLAMA_MODEL') || 'llama3.1:latest').trim(),
  OLLAMA_SONNET_MODEL: (getEnvValue('OLLAMA_SONNET_MODEL') || 'qwen3:latest').trim(),
  OPENROUTER_MODEL: isSandboxEnv
    ? (process.env.OPENROUTER_MODEL || 'openai/gpt-4o-mini')
    : rawEnv.OPENROUTER_MODEL,
  DEEPSEEK_R1_MODEL: rawEnv.DEEPSEEK_R1_MODEL,
  DEEPSEEK_FLASH_MODEL: rawEnv.DEEPSEEK_FLASH_MODEL,
  /** Active LLM API key resolved from LLM_API_KEY or provider-specific keys */
  ACTIVE_LLM_API_KEY: resolveLlmApiKey(rawEnv),
  /** Active Azure / Microsoft 365 Tenant ID */
  ACTIVE_AZURE_TENANT_ID: (rawEnv.AZURE_TENANT_ID || rawEnv.MS365_TENANT_ID || '').trim(),
  CAPSOLVER_ENABLED:
    (getEnvValue('CAPSOLVER_ENABLED') || rawEnv.CAPSOLVER_ENABLED || 'false').trim().toLowerCase() === 'true',
} as const;

/**
 * TypeScript type representing the validated application configuration.
 */
export type AppConfig = typeof config;

export default config;
