import { describe, expect, it, vi } from 'vitest';
import { claimSynchronousSubmission, clickWithPersistedSubmissionIntent, recoveryStatus } from '../src/db/applicationRecovery.js';

const recoveryDb = vi.hoisted(() => ({ row: null as any }));
vi.mock('../src/db/client.js', () => ({
  getDbClient: () => ({
    from: () => {
      let operation = 'read';
      let payload: any;
      const filters = new Map<string, unknown>();
      const builder: any = {
        select: () => {
          if (operation === 'read') return builder;
          const row = recoveryDb.row;
          const matches = row && [...filters].every(([key, value]) => row[key] === value);
          if (matches) Object.assign(row, payload);
          return Promise.resolve({ data: matches ? [{ id: row.id }] : [], error: null });
        },
        update: (next: unknown) => { operation = 'update'; payload = next; return builder; },
        eq: (key: string, value: unknown) => { filters.set(key, value); return builder; },
        is: (key: string, value: unknown) => { filters.set(key, value); return builder; },
        maybeSingle: async () => ({ data: recoveryDb.row ? { ...recoveryDb.row } : null, error: null }),
      };
      return builder;
    },
  }),
}));

describe('submission intent boundary', () => {
  it('does not invoke the ATS click when persisting intent fails', async () => {
    const click = vi.fn(async () => {});
    const attempted = vi.fn();

    await expect(clickWithPersistedSubmissionIntent(
      async () => { throw new Error('database unavailable'); },
      click,
      attempted
    )).rejects.toThrow('database unavailable');

    expect(attempted).toHaveBeenCalledOnce();
    expect(click).not.toHaveBeenCalled();
  });

  it('keeps a lost write acknowledgement held and does not click', async () => {
    let persistedIntent: string | null = null;
    const click = vi.fn(async () => {});
    const attempted = vi.fn();

    await expect(clickWithPersistedSubmissionIntent(
      async () => {
        persistedIntent = '2026-11-26T00:00:00.000Z';
        throw new Error('write acknowledgement lost');
      },
      click,
      attempted
    )).rejects.toThrow('write acknowledgement lost');

    expect(persistedIntent).not.toBeNull();
    expect(attempted).toHaveBeenCalledOnce();
    expect(click).not.toHaveBeenCalled();
    expect(recoveryStatus({
      id: 'app-uncertain', status: 'APPLYING', updated_at: '2026-11-26T00:00:00.000Z',
      submitted_at: null, submission_intent_at: persistedIntent, proof_web_url: null,
    })).toBeNull();
  });

  it('does not retry a final ATS click when its result is uncertain', async () => {
    const click = vi.fn(async () => { throw new Error('click timed out after dispatch'); });

    await expect(clickWithPersistedSubmissionIntent(
      async () => '2026-11-26T00:00:00.000Z',
      click,
    )).rejects.toThrow('click timed out after dispatch');

    expect(click).toHaveBeenCalledOnce();
  });

  it('allows only one synchronous claimant for the same observed row', async () => {
    recoveryDb.row = {
      id: 'app-sync-race', status: 'QUEUED', updated_at: '2026-11-26T00:00:00.000Z',
      submitted_at: null, submission_intent_at: null, proof_web_url: null,
    };

    const results = await Promise.all([
      claimSynchronousSubmission('app-sync-race'),
      claimSynchronousSubmission('app-sync-race'),
    ]);

    expect(results.filter(Boolean)).toHaveLength(1);
    expect(recoveryDb.row.status).toBe('APPLYING');
  });

});
