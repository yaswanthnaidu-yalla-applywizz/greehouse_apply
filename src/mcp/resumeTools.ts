import { randomBytes } from 'node:crypto';
import type { Request, Response } from 'express';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { RunBindings } from './runBindings.js';
import type { GreenhouseMcpDependencies } from './server.js';

export type ResumeReferences = Map<string, { runId: string; file: Buffer; fileName: string; contentType: string; expiresAt: number }>;

export async function readResumeCacheBeforeParse<T>(
  awlId: string,
  readParsedCache: (candidateId: string) => Promise<T | null>,
  readProfileCacheOrParse: (candidateId: string) => Promise<T | null>,
): Promise<T | null> {
  const parsedCache = await readParsedCache(awlId);
  if (parsedCache !== null) return parsedCache;
  return readProfileCacheOrParse(awlId);
}

export function registerResumeTool(server: McpServer, bindings: RunBindings, dependencies: GreenhouseMcpDependencies, references: ResumeReferences, baseUrl: () => string, authorizedRunId: string): void {
  server.registerTool('resume_reference', {
    description: 'Create a short-lived, one-use reference to the bound candidate resume file from trusted storage.',
    inputSchema: z.object({ contractVersion: z.literal(1), runId: z.string().uuid() }).strict(),
  }, async ({ contractVersion, runId }) => {
    if (runId !== authorizedRunId) throw new Error('Model token is scoped to a different run.');
    const binding = bindings.get(runId);
    const file = await dependencies.getResumeFile(binding.awlId);
    if (!file || file.buffer.length > 5 * 1024 * 1024) return { content: [{ type: 'text', text: JSON.stringify({ contractVersion, available: false }) }] };
    const token = randomBytes(24).toString('base64url');
    const expiresAt = Date.now() + 60_000;
    for (const [referenceToken, reference] of references) {
      if (reference.expiresAt <= Date.now()) references.delete(referenceToken);
    }
    references.set(token, { runId, file: file.buffer, fileName: file.fileName, contentType: file.contentType, expiresAt });
    return { content: [{ type: 'text', text: JSON.stringify({ contractVersion, available: true, uri: `${baseUrl()}/resources/resume/${token}`, fileName: file.fileName, contentType: file.contentType, byteLength: file.buffer.length, expiresAt: new Date(expiresAt).toISOString() }) }] };
  });
}

export function serveResumeReference(references: ResumeReferences, request: Request, response: Response, authorizedRunId: string): void {
  const token = request.params.token;
  if (typeof token !== 'string') { response.status(404).json({ error: 'Resume reference expired or unavailable.' }); return; }
  const reference = references.get(token);
  if (!reference || reference.runId !== authorizedRunId || reference.expiresAt < Date.now()) { response.status(404).json({ error: 'Resume reference expired or unavailable.' }); return; }
  response.status(200)
    .set({
      'Content-Type': reference.contentType,
      'Content-Length': String(reference.file.length),
      'Content-Disposition': `attachment; filename="${reference.fileName}"`,
      'Cache-Control': 'no-store',
    })
    .send(reference.file);
  references.delete(token);
}
