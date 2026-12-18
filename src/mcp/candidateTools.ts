import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { RunBindings } from './runBindings.js';
import type { CandidateContext, GreenhouseMcpDependencies } from './server.js';

const RunInput = z.object({ contractVersion: z.literal(1), runId: z.string().uuid() }).strict();

export function registerCandidateTools(server: McpServer, bindings: RunBindings, dependencies: GreenhouseMcpDependencies, authorizedRunId: string): void {
  server.registerTool('candidate_context', {
    description: 'Read minimal candidate context for the candidate already bound to this application run.',
    inputSchema: RunInput,
  }, async ({ contractVersion, runId }) => {
    if (runId !== authorizedRunId) throw new Error('Model token is scoped to a different run.');
    const binding = bindings.get(runId);
    const candidate = await dependencies.getCandidate(binding.awlId);
    if (!candidate) throw new Error('Bound candidate was not found.');
    return { content: [{ type: 'text', text: JSON.stringify({ contractVersion, ...candidate satisfies CandidateContext }) }] };
  });
}
