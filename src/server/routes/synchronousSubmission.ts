import type { ApplicationRow } from '../../db/applications/types.js';
import type { LiveSubmitOptions, LiveSubmitResult } from '../../submitter/liveSubmit.js';

export type SynchronousSubmissionOptions = Pick<
  LiveSubmitOptions,
  'headless' | 'timeoutMs' | 'confirmationTimeoutMs' | 'jobUrl'
>;

export interface SynchronousSubmissionHandlers {
  greenhouse: (applicationId: string, options: SynchronousSubmissionOptions) => Promise<LiveSubmitResult>;
  ashby: (application: ApplicationRow, options: SynchronousSubmissionOptions) => Promise<LiveSubmitResult>;
  lever: (application: ApplicationRow, options: SynchronousSubmissionOptions) => Promise<LiveSubmitResult>;
}

export function synchronousFailureDisposition(status: string | null | undefined): {
  httpStatus: 202 | 500;
  status: string;
} {
  return status === 'APPLYING'
    ? { httpStatus: 202, status: 'APPLYING' }
    : { httpStatus: 500, status: status || 'UNKNOWN' };
}

export function dispatchSynchronousSubmission(
  application: ApplicationRow | null,
  applicationId: string,
  options: SynchronousSubmissionOptions,
  handlers: SynchronousSubmissionHandlers,
): Promise<LiveSubmitResult> {
  if (application?.ats === 'ashby') return handlers.ashby(application, options);
  if (application?.ats === 'lever') return handlers.lever(application, options);
  return handlers.greenhouse(applicationId, options);
}
