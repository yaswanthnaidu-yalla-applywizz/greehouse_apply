import express from 'express';
import type { Server as HttpServer } from 'node:http';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { getProfile, type ProfileRow } from '../db/profiles.js';
import { fetchZohoOtpViaApi } from '../services/inbox/zohoStrategy.js';
import { assertSupabaseReady, getDbClient } from '../db/client.js';
import { upsertAnswerConfirmed } from '../db/qaBank.js';
import { AnswerResolver } from '../resolver/answerResolver.js';
import { getOrParseResume, type ResumeParsedRow } from '../resolver/tier2ResumeParse.js';
import type { QABankRow } from '../db/qaBank.js';
import type { ResolvedField, ScannedField } from '../types/index.js';
import type { ResolutionJobContext } from '../resolver/answerResolver.js';
import { requireLocalBearer, requireRunBearer } from './auth.js';
import { registerCandidateTools } from './candidateTools.js';
import { registerResolutionTools } from './resolutionTools.js';
import { readResumeCacheBeforeParse, registerResumeTool, serveResumeReference, type ResumeReferences } from './resumeTools.js';
import { registerQaTools } from './qaTools.js';
import { RunBindings, isLoopbackHostname, type QaConfirmation } from './runBindings.js';

export type CandidateContext = {
  applywizzId: string;
  displayName: string;
  email: string | null;
  phone: string | null;
  location: string | null;
  resumeAvailable: boolean;
};
export type ResolvedMcpField = {
  fieldId: string;
  pageId: string;
  occurrenceId: string;
  value: string | string[] | boolean | null;
  fingerprint: string;
  tier: number | 'run_answer' | null;
  provenance: string;
  needsInput: boolean;
};
export type CandidateResumeFile = { buffer: Buffer; fileName: string; contentType: 'application/pdf' | 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' };
export type GreenhouseMcpDependencies = {
  getCandidate: (awlId: string) => Promise<CandidateContext | null>;
  resolveFields: (input: { applywizzId: string; fields: ScannedField[]; jobContext: ResolutionJobContext }) => Promise<ResolvedField[]>;
  getResumeFile: (awlId: string) => Promise<CandidateResumeFile | null>;
  saveConfirmedAnswer: (confirmation: QaConfirmation) => Promise<void>;
  fetchOtp?: (input: { awlId: string; companyName?: string; sinceTimestamp: number; timeoutMs?: number }) => Promise<{ found: boolean; code: string | null; reason?: string }>;
};

const BindingSchema = z.object({ contractVersion: z.literal(1), runId: z.string().uuid(), awlId: z.string().min(1), url: z.string().url(), operatorId: z.string().min(1) }).strict();
const ObservationSchema = z.object({
  contractVersion: z.literal(1), runId: z.string().uuid(), revision: z.number().int().nonnegative(), pageId: z.string().min(1),
  fields: z.array(z.object({ fieldId: z.string(), name: z.string(), label: z.string(), type: z.string(), isRequired: z.boolean(), options: z.array(z.string()), pageId: z.string(), occurrenceId: z.string() }).strict()),
  jobContext: z.object({ companyName: z.string(), jobTitle: z.string() }).strict(),
}).strict();
const RunAnswerSchema = z.object({ contractVersion: z.literal(1), runId: z.string().uuid(), revision: z.number().int().nonnegative(), pageId: z.string(), occurrenceId: z.string(), value: z.string() }).strict();
const QaConfirmationSchema = RunAnswerSchema;
const FetchOtpSchema = z.object({
  contractVersion: z.literal(1),
  runId: z.string().uuid(),
  companyName: z.string().optional(),
  sinceTimestamp: z.number().finite().positive(),
  timeoutMs: z.number().int().min(1_000).max(90_000).optional(),
}).strict();

function jsonToolServer(bindings: RunBindings, dependencies: GreenhouseMcpDependencies, references: ResumeReferences, baseUrl: () => string, authorizedRunId: string): McpServer {
  const server = new McpServer({ name: 'greenhouse-candidate-service', version: '1.0.0' });
  registerCandidateTools(server, bindings, dependencies, authorizedRunId);
  registerResolutionTools(server, bindings, dependencies, authorizedRunId);
  registerResumeTool(server, bindings, dependencies, references, baseUrl, authorizedRunId);
  registerQaTools(server, bindings, dependencies, authorizedRunId);
  return server;
}

function defaultDependencies(): GreenhouseMcpDependencies {
  const resolver = new AnswerResolver();
  const readParsedResumeCache = async (awlId: string): Promise<ResumeParsedRow | null> => {
    const { data, error } = await getDbClient()
      .from('gh_candidate_resume_parsed')
      .select('raw_text,structured')
      .eq('applywizz_id', awlId)
      .maybeSingle();
    if (error) {
      if (error.code === 'PGRST205' || error.code === '42P01') return null;
      throw new Error('Candidate parsed-resume cache lookup failed.');
    }
    if (!data) return null;
    return {
      applywizz_id: awlId,
      raw_text: typeof data.raw_text === 'string' ? data.raw_text : '',
      structured: data.structured && typeof data.structured === 'object' ? data.structured : { skills: [], experience: [], education: [], rawSections: {} },
      parse_failed: false,
    };
  };
  return {
    getCandidate: async (awlId) => {
      assertSupabaseReady();
      const profile: ProfileRow | null = await getProfile(awlId);
      if (!profile) return null;
      const resume = Boolean(profile.resume_storage_path?.trim());
      return {
        applywizzId: awlId,
        displayName: profile.client_name || awlId,
        email: profile.company_email || null,
        phone: profile.phone || null,
        location: profile.location || null,
        resumeAvailable: resume,
      };
    },
    resolveFields: async ({ applywizzId, fields, jobContext }) => {
      assertSupabaseReady();
      const parsedResume = fields.length > 0
        ? await readResumeCacheBeforeParse(applywizzId, readParsedResumeCache, getOrParseResume)
        : null;
      return resolver.resolveFormFields(applywizzId, fields, { companyName: jobContext.companyName, jobTitle: jobContext.jobTitle }, { parsedResume }, { mode: 'live', optionalPolicy: 'known-only' });
    },
    getResumeFile: async (awlId) => {
      assertSupabaseReady();
      const profile = await getProfile(awlId);
      const storagePath = profile?.resume_storage_path?.trim();
      if (!storagePath || storagePath.includes('\\') || storagePath.includes('://') || storagePath.startsWith('/')) return null;
      const objectPath = storagePath.replace(/^resumes\//i, '');
      if (!objectPath || objectPath.split('/').some((part) => !part || part === '.' || part === '..')) return null;
      const fileName = objectPath.split('/').at(-1) || '';
      const extension = /\.([a-z0-9]+)$/i.exec(fileName)?.[1]?.toLowerCase();
      const contentType = extension === 'pdf'
        ? 'application/pdf'
        : extension === 'docx' ? 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' : null;
      if (!contentType) return null;
      const { data, error } = await getDbClient().storage.from('resumes').download(objectPath);
      if (error || !data || data.size < 100 || data.size > 5 * 1024 * 1024) return null;
      const buffer = Buffer.from(await data.arrayBuffer());
      const isPdf = contentType === 'application/pdf' && buffer.subarray(0, 5).toString('ascii') === '%PDF-';
      const isDocx = contentType.endsWith('wordprocessingml.document') && buffer.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04]));
      if (!isPdf && !isDocx) return null;
      return { buffer, fileName: fileName.replace(/[^a-zA-Z0-9._-]/g, '_'), contentType };
    },
    saveConfirmedAnswer: async (confirmation) => {
      assertSupabaseReady();
      const entry: QABankRow = {
        applywizz_id: confirmation.awlId,
        question_fingerprint: confirmation.fingerprint,
        question_label: confirmation.label,
        field_type: confirmation.type,
        value: confirmation.value,
        source: 'manual',
        confidence: 1,
      };
      await upsertAnswerConfirmed(entry);
    },
    fetchOtp: async (input) => {
      assertSupabaseReady();
      const profile = await getProfile(input.awlId);
      const candidateEmail = (profile?.company_email || profile?.email || '').trim().toLowerCase();
      if (!candidateEmail) return { found: false, code: null, reason: 'CANDIDATE_EMAIL_UNAVAILABLE' };
      const result = await fetchZohoOtpViaApi({
        candidateEmail,
        sinceTimestamp: input.sinceTimestamp,
        timeoutMs: input.timeoutMs ?? 45_000,
        pollIntervalMs: 3000,
        companyName: input.companyName,
        correlationId: input.awlId,
      });
      return {
        found: result.success && Boolean(result.otp),
        code: result.otp ?? null,
        ...(result.reasonCode ? { reason: result.reasonCode } : {}),
      };
    },
  };
}

export type GreenhouseMcpOptions = {
  host?: string;
  port?: number;
  coordinatorToken: string;
  allowNonLoopback?: boolean;
  publicBaseUrl?: string;
  dependencies?: GreenhouseMcpDependencies;
};
export type GreenhouseMcpHandle = { url: string; close: () => Promise<void> };

export async function startGreenhouseMcp(options: GreenhouseMcpOptions): Promise<GreenhouseMcpHandle> {
  const host = options.host || '127.0.0.1';
  const port = options.port ?? 3210;
  if (!options.allowNonLoopback && !isLoopbackHostname(host)) throw new Error('Greenhouse MCP must bind to a loopback address.');
  if (options.allowNonLoopback && !isLoopbackHostname(host) && !options.publicBaseUrl) {
    throw new Error('publicBaseUrl is required when binding to a non-loopback address.');
  }
  if (!options.coordinatorToken) throw new Error('Coordinator bearer token is required.');
  const normalizedPublicBaseUrl = options.publicBaseUrl ? (() => {
    const parsed = new URL(options.publicBaseUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error('publicBaseUrl must use http or https.');
    }
    return parsed.origin;
  })() : '';
  const bindings = new RunBindings();
  const dependencies = options.dependencies || defaultDependencies();
  const references: ResumeReferences = new Map();
  let publicUrl = '';
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '1mb' }));
  app.get('/health', (_request, response) => { response.status(200).json({ ok: true }); });
  app.get('/api/health', (_request, response) => { response.status(200).json({ ok: true }); });
  const allowedHost = options.allowNonLoopback && normalizedPublicBaseUrl ? new URL(normalizedPublicBaseUrl).hostname : undefined;
  const localAuth = requireLocalBearer(options.coordinatorToken, allowedHost);
  const runAuth = requireRunBearer(bindings, allowedHost);
  app.post('/coordinator/bind_run', localAuth, async (request, response) => {
    const parsed = BindingSchema.safeParse(request.body);
    if (!parsed.success) { response.status(400).json({ error: 'Invalid run binding.' }); return; }
    try {
      const candidate = await dependencies.getCandidate(parsed.data.awlId);
      if (!candidate) { response.status(404).json({ error: 'Candidate not found.' }); return; }
      const binding = bindings.bind({ runId: parsed.data.runId, awlId: parsed.data.awlId, url: parsed.data.url, operatorId: parsed.data.operatorId });
      response.status(201).json({ contractVersion: parsed.data.contractVersion, bound: true, modelToken: binding.modelToken });
    } catch (error) {
      if (error instanceof Error && error.message === 'Run is already bound to different candidate context.') { response.status(409).json({ error: error.message }); return; }
      response.status(503).json({ error: 'Candidate service unavailable.' });
    }
  });
  app.post('/coordinator/observe', localAuth, (request, response) => {
    const parsed = ObservationSchema.safeParse(request.body);
    if (!parsed.success) { response.status(400).json({ error: 'Invalid run observation.' }); return; }
    try {
      bindings.observe({ runId: parsed.data.runId, revision: parsed.data.revision, pageId: parsed.data.pageId, fields: parsed.data.fields, jobContext: parsed.data.jobContext });
      response.status(200).json({ contractVersion: parsed.data.contractVersion, observed: true });
    } catch (error) { response.status(409).json({ error: error instanceof Error ? error.message : 'Observation rejected.' }); }
  });
  app.post('/coordinator/run_answer', localAuth, (request, response) => {
    const parsed = RunAnswerSchema.safeParse(request.body);
    if (!parsed.success) { response.status(400).json({ error: 'Invalid run answer.' }); return; }
    try { bindings.recordAnswer(parsed.data); response.status(201).json({ contractVersion: parsed.data.contractVersion, recorded: true }); }
    catch (error) { response.status(409).json({ error: error instanceof Error ? error.message : 'Run answer rejected.' }); }
  });
  app.post('/coordinator/qa_confirmation', localAuth, (request, response) => {
    const parsed = QaConfirmationSchema.safeParse(request.body);
    if (!parsed.success) { response.status(400).json({ error: 'Invalid QA confirmation.' }); return; }
    try { response.status(201).json({ contractVersion: parsed.data.contractVersion, confirmationId: bindings.createQaConfirmation(parsed.data).id }); }
    catch (error) { response.status(409).json({ error: error instanceof Error ? error.message : 'QA confirmation rejected.' }); }
  });
  app.post('/coordinator/fetch_otp', localAuth, async (request, response) => {
    const parsed = FetchOtpSchema.safeParse(request.body);
    if (!parsed.success) { response.status(400).json({ error: 'Invalid OTP request.' }); return; }
    try {
      const binding = bindings.get(parsed.data.runId);
      if (!dependencies.fetchOtp) { response.status(501).json({ error: 'OTP fetching is not configured.' }); return; }
      const result = await dependencies.fetchOtp({
        awlId: binding.awlId,
        companyName: parsed.data.companyName || binding.jobContext.companyName,
        sinceTimestamp: parsed.data.sinceTimestamp,
        timeoutMs: parsed.data.timeoutMs,
      });
      response.status(200).json({ contractVersion: parsed.data.contractVersion, ...result });
    } catch (error) {
      response.status(409).json({ error: error instanceof Error ? error.message : 'OTP lookup rejected.' });
    }
  });
  app.get('/resources/resume/:token', runAuth, (request, response) => serveResumeReference(references, request, response, response.locals.authorizedRunId));
  app.post('/mcp', runAuth, async (request, response) => {
    const server = jsonToolServer(bindings, dependencies, references, () => publicUrl, response.locals.authorizedRunId);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    response.on('close', () => { void transport.close(); void server.close(); });
    try {
      await server.connect(transport);
      await transport.handleRequest(request, response, request.body);
    } catch (error) {
      if (!response.headersSent) response.status(500).json({ error: error instanceof Error ? error.message : 'MCP request failed.' });
    }
  });
  const httpServer: HttpServer = await new Promise((resolve, reject) => {
    const listening = app.listen(port, host, () => resolve(listening));
    listening.once('error', reject);
  });
  const address = httpServer.address();
  if (!address || typeof address === 'string') { await new Promise<void>((resolve) => httpServer.close(() => resolve())); throw new Error('Greenhouse MCP listener did not bind a TCP port.'); }
  const urlHost = host.includes(':') ? `[${host}]` : host;
  publicUrl = normalizedPublicBaseUrl || `http://${urlHost}:${address.port}`;
  return { url: publicUrl, close: () => new Promise<void>((resolve, reject) => httpServer.close((error) => error ? reject(error) : resolve())) };
}

