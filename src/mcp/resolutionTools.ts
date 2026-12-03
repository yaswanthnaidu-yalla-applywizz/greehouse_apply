import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { generateFingerprint } from '../resolver/fingerprint.js';
import type { ScannedField } from '../types/index.js';
import { RunBindings } from './runBindings.js';
import type { GreenhouseMcpDependencies, ResolvedMcpField } from './server.js';

const FieldSchema = z.object({
  fieldId: z.string(), name: z.string(), label: z.string(), type: z.string(), isRequired: z.boolean(),
  options: z.array(z.string()), pageId: z.string(), occurrenceId: z.string(),
}).strict();
const InputSchema = z.object({
  contractVersion: z.literal(1), runId: z.string().uuid(), observationRevision: z.number().int().nonnegative(), fields: z.array(FieldSchema),
  jobContext: z.object({ companyName: z.string(), jobTitle: z.string() }).strict(),
}).strict();

export function registerResolutionTools(server: McpServer, bindings: RunBindings, dependencies: GreenhouseMcpDependencies, authorizedRunId: string): void {
  server.registerTool('resolve_fields', {
    description: 'Resolve only the current visible fields for a trusted run observation. Candidate identity is server-bound.',
    inputSchema: InputSchema,
  }, async ({ contractVersion, runId, observationRevision, fields, jobContext }) => {
    if (runId !== authorizedRunId) throw new Error('Model token is scoped to a different run.');
    const binding = bindings.get(runId);
    if (binding.revision !== observationRevision) throw new Error('Observation revision is stale.');
    if (JSON.stringify(fields) !== JSON.stringify(binding.fields) || JSON.stringify(jobContext) !== JSON.stringify(binding.jobContext)) {
      throw new Error('Fields or job context do not match the trusted current observation.');
    }
    const resolvedByOccurrence = new Map<string, ResolvedMcpField>();
    const unresolved: typeof fields = [];
    for (const field of fields) {
      const value = bindings.resolveRunAnswer(binding, field);
      if (value === null) unresolved.push(field);
      else resolvedByOccurrence.set(`${field.pageId}:${field.occurrenceId}`, { fieldId: field.fieldId, pageId: field.pageId, occurrenceId: field.occurrenceId, value, fingerprint: generateFingerprint(field.label, field.type), tier: 'run_answer', provenance: 'operator_confirmed_current_run', needsInput: false });
    }
    const candidateResults = unresolved.length === 0 ? [] : await dependencies.resolveFields({
      applywizzId: binding.awlId,
      fields: unresolved as ScannedField[],
      jobContext: { companyName: binding.jobContext.companyName, jobTitle: binding.jobContext.jobTitle },
    });
    let candidateResultIndex = 0;
    for (const field of unresolved) {
      const item = candidateResults[candidateResultIndex];
      candidateResultIndex += 1;
      if (!item) continue;
      resolvedByOccurrence.set(`${field.pageId}:${field.occurrenceId}`, {
        fieldId: field.fieldId,
        pageId: field.pageId,
        occurrenceId: field.occurrenceId,
        value: item.value?.trim() ? item.value : null,
        fingerprint: generateFingerprint(field.label, field.type),
        tier: item.resolvedByTier,
        provenance: item.provenance?.evidenceKind || item.source,
        needsInput: field.isRequired && !item.value?.trim(),
      });
    }
    const resolvedFields = fields.map((field) => resolvedByOccurrence.get(`${field.pageId}:${field.occurrenceId}`) || {
      fieldId: field.fieldId, pageId: field.pageId, occurrenceId: field.occurrenceId, value: null, fingerprint: generateFingerprint(field.label, field.type), tier: null, provenance: 'unresolved', needsInput: field.isRequired,
    });
    return { content: [{ type: 'text', text: JSON.stringify({ contractVersion, runId, observationRevision, fields: resolvedFields }) }] };
  });
}
