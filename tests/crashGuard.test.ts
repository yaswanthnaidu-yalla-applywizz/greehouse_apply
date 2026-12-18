import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  isPlaywrightCdpError,
  handleUncaughtException,
  handleUnhandledRejection,
  sweepStaleApplications,
} from '../src/server/crashGuard.js';

describe('Process Crash Guard (Phase 1)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('identifies Playwright CDP disconnect errors correctly', () => {
    expect(isPlaywrightCdpError(new Error('SyntaxError: Unexpected end of JSON input'))).toBe(true);
    expect(isPlaywrightCdpError(new Error('Target closed'))).toBe(true);
    expect(isPlaywrightCdpError(new Error('Browser closed'))).toBe(true);
    expect(isPlaywrightCdpError(new Error('Protocol error (Page.navigate): Target closed.'))).toBe(true);
    expect(isPlaywrightCdpError(new Error('Some other random fatal database error'))).toBe(false);
  });

  it('emitting uncaughtException with a CDP pipe error does not exit the process', () => {
    const exitMock = vi.fn();
    const cdpError = new Error('SyntaxError: Unexpected end of JSON input');

    handleUncaughtException(cdpError, exitMock as any);

    expect(exitMock).not.toHaveBeenCalled();
  });

  it('emitting uncaughtException with a non-CDP error exits the process', () => {
    const exitMock = vi.fn();
    const fatalError = new Error('Fatal database corruption or unhandled business crash');

    handleUncaughtException(fatalError, exitMock as any);

    expect(exitMock).toHaveBeenCalledWith(1);
  });

  it('unhandledRejection with a Playwright Target closed error does not exit', () => {
    const exitMock = vi.fn();
    const targetClosedError = new Error('Target closed');

    handleUnhandledRejection(targetClosedError, Promise.resolve(), exitMock as any);

    expect(exitMock).not.toHaveBeenCalled();
  });

  it('recovers stale applications according to persisted submission evidence', async () => {
    const now = Date.now();
    const staleTime = new Date(now - 15 * 60 * 1000).toISOString();
    const freshTime = new Date(now - 2 * 60 * 1000).toISOString();

    const mockDb = {
      applications: [
        { id: 'app-stale-1', status: 'OTP_REQUIRED', updated_at: staleTime, submitted_at: null, proof_web_url: null },
        { id: 'app-stale-2', status: 'APPLYING', updated_at: staleTime, submitted_at: null, proof_web_url: null },
        { id: 'app-proof', status: 'APPLYING', updated_at: staleTime, submitted_at: staleTime, proof_web_url: 'https://proof/web.png' },
        { id: 'app-submitted', status: 'APPLYING', updated_at: staleTime, submitted_at: staleTime, proof_web_url: null },
        { id: 'app-intent', status: 'APPLYING', updated_at: staleTime, submitted_at: null, submission_intent_at: staleTime, proof_web_url: null },
        { id: 'app-fresh-1', status: 'OTP_REQUIRED', updated_at: freshTime, submitted_at: null, proof_web_url: null },
        { id: 'app-other', status: 'RETRY', updated_at: staleTime, submitted_at: null, proof_web_url: null },
      ],
    };

    const count = await sweepStaleApplications({
      fetchStale: async (cutoff) => {
        return mockDb.applications.filter(
          (a) =>
            (a.status === 'OTP_REQUIRED' || a.status === 'APPLYING') &&
            new Date(a.updated_at).getTime() < cutoff.getTime()
        );
      },
      updateStatus: async (observed, status) => {
        const current = mockDb.applications.find((app) => app.id === observed.id);
        if (!current || current.status !== observed.status || current.updated_at !== observed.updated_at ||
          current.submitted_at !== observed.submitted_at || current.submission_intent_at !== observed.submission_intent_at ||
          current.proof_web_url !== observed.proof_web_url) return false;
        current.status = status;
        return true;
      },
    });

    expect(count).toBe(3);
    expect(mockDb.applications.find((a) => a.id === 'app-stale-1')?.status).toBe('QUEUED');
    expect(mockDb.applications.find((a) => a.id === 'app-stale-2')?.status).toBe('QUEUED');
    expect(mockDb.applications.find((a) => a.id === 'app-proof')?.status).toBe('EMAIL_PROOF_PENDING');
    expect(mockDb.applications.find((a) => a.id === 'app-submitted')?.status).toBe('APPLYING');
    expect(mockDb.applications.find((a) => a.id === 'app-intent')?.status).toBe('APPLYING');
    // Startup sweep leaves fresh OTP_REQUIRED rows (< 10 min old) untouched:
    expect(mockDb.applications.find((a) => a.id === 'app-fresh-1')?.status).toBe('OTP_REQUIRED');
  });

  it('does not overwrite a row whose status or evidence changes after the stale read', async () => {
    const staleTime = new Date(Date.now() - 15 * 60 * 1000).toISOString();
    const current = { id: 'app-race', status: 'APPLYING', updated_at: staleTime, submitted_at: null as string | null, proof_web_url: null as string | null };

    const count = await sweepStaleApplications({
      fetchStale: async () => [{ ...current }],
      updateStatus: async (observed, status) => {
        current.status = 'APPLIED';
        current.submitted_at = new Date().toISOString();
        if (current.status !== observed.status || current.submitted_at !== observed.submitted_at) return false;
        current.status = status;
        return true;
      },
    });

    expect(count).toBe(0);
    expect(current.status).toBe('APPLIED');
  });
});
