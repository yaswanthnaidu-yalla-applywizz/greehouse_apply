import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../src/submitter/atsVerification.js', () => ({
  observeAtsVerification: vi.fn(),
}));

vi.mock('../src/submitter/captcha/capsolverClient.js', () => ({
  solveCapSolverTask: vi.fn(),
}));

import { observeAtsVerification } from '../src/submitter/atsVerification.js';
import { solveCapSolverTask } from '../src/submitter/captcha/capsolverClient.js';
import { config } from '../src/config/env.js';
import {
  solveCaptchaIfPresent,
  toCaptchaErrorDetails,
  type CaptchaContext,
} from '../src/submitter/captcha/captchaSolver.js';

const widgetInfo = (overrides: Record<string, unknown> = {}) => ({
  provider: 'turnstile',
  sitekey: 'site-key',
  action: null,
  cdata: null,
  size: null,
  isV3: false,
  ...overrides,
});

function makePage(opts: {
  managed?: boolean;
  widget?: Record<string, unknown>;
  injectResult?: boolean;
} = {}) {
  const evaluate = vi.fn(async (_fn: unknown, arg?: unknown) => {
    if (arg && typeof arg === 'object' && 'token' in (arg as Record<string, unknown>)) {
      return opts.injectResult ?? true;
    }
    return opts.widget ?? widgetInfo();
  });
  const contextAddCookies = vi.fn(async () => {});
  const reload = vi.fn(async () => {});
  const waitForTimeout = vi.fn(async () => {});
  const locator = vi.fn(() => ({
    count: async () => (opts.managed ? 1 : 0),
  }));
  return {
    isClosed: () => false,
    evaluate,
    locator,
    reload,
    waitForTimeout,
    context: () => ({ addCookies: contextAddCookies }),
    url: () => 'https://example.com/apply',
  } as unknown as CaptchaContext['page'];
}

function ctx(overrides: Partial<CaptchaContext> = {}): CaptchaContext {
  return {
    ats: 'greenhouse',
    page: makePage(),
    ...overrides,
  };
}

describe('captchaSolver', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (config as any).CAPSOLVER_ENABLED = true;
    (config as any).CAPSOLVER_API_KEY = 'test-key';
  });

  it('returns unsupported/capsolver_disabled when disabled and a challenge is present', async () => {
    (config as any).CAPSOLVER_ENABLED = false;
    vi.mocked(observeAtsVerification).mockResolvedValue({
      kind: 'interactive',
      provider: 'turnstile',
      evidence: 'human_prompt',
    });

    const outcome = await solveCaptchaIfPresent(ctx());

    expect(outcome).toMatchObject({ status: 'unsupported', reason: 'capsolver_disabled' });
    expect(solveCapSolverTask).not.toHaveBeenCalled();
  });

  it('returns not_present when there is no challenge', async () => {
    vi.mocked(observeAtsVerification).mockResolvedValue({ kind: 'none' });

    const outcome = await solveCaptchaIfPresent(ctx());

    expect(outcome).toEqual({ status: 'not_present' });
    expect(solveCapSolverTask).not.toHaveBeenCalled();
  });

  it('solves a Turnstile widget and injects the token', async () => {
    vi.mocked(observeAtsVerification).mockResolvedValue({
      kind: 'interactive',
      provider: 'turnstile',
      evidence: 'human_prompt',
    });
    vi.mocked(solveCapSolverTask).mockResolvedValue({
      ok: true,
      solution: { token: 't' },
      attempt: {
        taskId: 'tid',
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
        latencyMs: 12,
        outcome: 'solved',
        errorCode: null,
      },
    });

    const outcome = await solveCaptchaIfPresent(ctx());

    expect(outcome).toMatchObject({
      status: 'solved',
      provider: 'turnstile',
      taskType: 'AntiTurnstileTaskProxyLess',
    });
    expect(solveCapSolverTask).toHaveBeenCalledTimes(1);
  });

  it('returns unsupported/sitekey_not_found when a Turnstile widget has no site key', async () => {
    vi.mocked(observeAtsVerification).mockResolvedValue({
      kind: 'interactive',
      provider: 'turnstile',
      evidence: 'human_prompt',
    });

    const outcome = await solveCaptchaIfPresent(
      ctx({ page: makePage({ widget: widgetInfo({ sitekey: null }) }) })
    );

    expect(outcome).toMatchObject({ status: 'unsupported', reason: 'sitekey_not_found' });
    expect(solveCapSolverTask).not.toHaveBeenCalled();
  });

  it('returns unsupported/unsupported_provider for an unknown provider', async () => {
    vi.mocked(observeAtsVerification).mockResolvedValue({
      kind: 'interactive',
      provider: 'unknown',
      evidence: 'human_prompt',
    });

    const outcome = await solveCaptchaIfPresent(
      ctx({ page: makePage({ widget: widgetInfo({ provider: 'unknown', sitekey: 'abc' }) }) })
    );

    expect(outcome).toMatchObject({ status: 'unsupported', reason: 'unsupported_provider' });
    expect(solveCapSolverTask).not.toHaveBeenCalled();
  });

  it('returns unsupported/proxy_required_for_managed_challenge without a proxy', async () => {
    vi.mocked(observeAtsVerification).mockResolvedValue({
      kind: 'interactive',
      provider: 'turnstile',
      evidence: 'human_prompt',
    });

    const outcome = await solveCaptchaIfPresent(ctx({ page: makePage({ managed: true }) }));

    expect(outcome).toMatchObject({
      status: 'unsupported',
      reason: 'proxy_required_for_managed_challenge',
    });
    expect(solveCapSolverTask).not.toHaveBeenCalled();
  });

  it('uses HCaptchaTask with formatted proxy when browser proxy is provided', async () => {
    vi.mocked(observeAtsVerification).mockResolvedValue({
      kind: 'interactive',
      provider: 'hcaptcha',
      evidence: 'human_prompt',
    });
    vi.mocked(solveCapSolverTask).mockResolvedValue({
      ok: true,
      solution: { gRecaptchaResponse: 'h-token' },
      attempt: {
        taskId: 'tid-h',
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
        latencyMs: 10,
        outcome: 'solved',
        errorCode: null,
      },
    });

    const outcome = await solveCaptchaIfPresent(
      ctx({
        ats: 'lever',
        proxy: { server: 'http://proxy.local:8080', username: 'u', password: 'p' },
        page: makePage({ widget: widgetInfo({ provider: 'hcaptcha', sitekey: 'h-key' }) }),
      })
    );

    expect(outcome).toMatchObject({ status: 'solved', taskType: 'HCaptchaTask' });
    expect(solveCapSolverTask).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'HCaptchaTask',
        websiteKey: 'h-key',
        proxy: 'http:proxy.local:8080:u:p',
      }),
      expect.any(Object)
    );
  });

  it('uses ReCaptchaV3TaskProxyLess with pageAction for recaptcha v3', async () => {
    vi.mocked(observeAtsVerification).mockResolvedValue({
      kind: 'interactive',
      provider: 'recaptcha',
      evidence: 'human_prompt',
    });
    vi.mocked(solveCapSolverTask).mockResolvedValue({
      ok: true,
      solution: { gRecaptchaResponse: 'r3-token' },
      attempt: {
        taskId: 'tid-r3',
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
        latencyMs: 10,
        outcome: 'solved',
        errorCode: null,
      },
    });

    const outcome = await solveCaptchaIfPresent(
      ctx({
        page: makePage({
          widget: widgetInfo({
            provider: 'recaptcha',
            sitekey: '6L-key',
            isV3: true,
            action: 'submit',
          }),
        }),
      })
    );

    expect(outcome).toMatchObject({ status: 'solved', taskType: 'ReCaptchaV3TaskProxyLess' });
    expect(solveCapSolverTask).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'ReCaptchaV3TaskProxyLess',
        pageAction: 'submit',
      }),
      expect.any(Object)
    );
  });

  it('records proxyMode in toCaptchaErrorDetails', () => {
    const details = toCaptchaErrorDetails(
      { status: 'failed', provider: 'hcaptcha', reason: 'timeout', errorCode: 'TIMEOUT' },
      'ashby',
      { server: 'http://proxy.local:8080', username: 'u', password: 'p' }
    );

    expect(details).toMatchObject({
      ats: 'ashby',
      provider: 'hcaptcha',
      proxyMode: 'browser',
      finalOutcome: 'failed',
      reason: 'timeout',
      errorCode: 'TIMEOUT',
    });
  });
});
