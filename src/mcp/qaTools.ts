import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { RunBindings } from './runBindings.js';
import type { GreenhouseMcpDependencies } from './server.js';

export function registerQaTools(server: McpServer, bindings: RunBindings, dependencies: GreenhouseMcpDependencies, authorizedRunId: string): void {
  server.registerTool('save_confirmed_answer', {
    description: 'Save a QA answer only with a single-use confirmation issued by the trusted operator coordinator.',
    inputSchema: z.object({ contractVersion: z.literal(1), runId: z.string().uuid(), confirmationId: z.string().uuid() }).strict(),
  }, async ({ contractVersion, runId, confirmationId }) => {
    if (runId !== authorizedRunId) throw new Error('Model token is scoped to a different run.');
    const confirmation = bindings.consumeQaConfirmation(runId, confirmationId);
    await dependencies.saveConfirmedAnswer(confirmation);
    return { content: [{ type: 'text', text: JSON.stringify({ contractVersion, saved: true, fingerprint: confirmation.fingerprint }) }] };
  });
}
