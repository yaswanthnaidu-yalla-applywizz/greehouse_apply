/**
 * @fileoverview Submission-time CAPTCHA detection, extraction, solving and injection.
 *
 * The only seam ATS code calls is solveCaptchaIfPresent(). It never throws and never
 * returns secrets in diagnostics.
 */

import type { Page } from 'playwright';
import type { VerificationAts, VerificationProvider } from '../../db/applications/types.js';
import { observeAtsVerification } from '../atsVerification.js';
import { solveCapSolverTask, type CapSolverSolution, type CapSolverTaskRequest } from './capsolverClient.js';
import { config } from '../../config/env.js';

export type CaptchaAts = 'greenhouse' | VerificationAts;

export type CaptchaSolveOutcome =
  | { status: 'not_present' }
  | { status: 'solved'; provider: VerificationProvider; taskType: string; latencyMs: number }
  | { status: 'unsupported'; provider: VerificationProvider; reason: string }
  | { status: 'failed'; provider: VerificationProvider; reason: string; errorCode?: string };

export interface CaptchaContext {
  ats: CaptchaAts;
  page: Page;
  proxy?: { server: string; username?: string; password?: string };
  budgetMs?: number;
  allowPassive?: boolean;
}

interface WidgetInfo {
  provider: VerificationProvider;
  sitekey: string | null;
  action: string | null;
  cdata: string | null;
  size: string | null;
  isV3: boolean;
}

export function isCaptchaSolverEnabled(): boolean {
  return config.CAPSOLVER_ENABLED === true && Boolean(config.CAPSOLVER_API_KEY?.trim());
}

function toCapSolverProxy(proxy?: {
  server: string;
  username?: string;
  password?: string;
}): string | undefined {
  if (!proxy?.username) return undefined;
  try {
    const url = new URL(proxy.server.includes('://') ? proxy.server : `http://${proxy.server}`);
    return `http:${url.hostname}:${url.port}:${proxy.username}:${proxy.password ?? ''}`;
  } catch {
    return undefined;
  }
}

async function extractWidgetInfo(page: Page): Promise<WidgetInfo> {
  return page.evaluate((): WidgetInfo => {
    const providerFrom = (value: string): VerificationProvider => {
      const t = (value || '').toLowerCase();
      if (t.includes('hcaptcha')) return 'hcaptcha';
      if (t.includes('turnstile') || t.includes('challenges.cloudflare.com') || t.includes('cloudflare')) {
        return 'turnstile';
      }
      if (t.includes('recaptcha') || t.includes('google.com/recaptcha')) return 'recaptcha';
      return 'unknown';
    };

    const paramFromSrc = (src: string | null, key: string): string | null => {
      if (!src) return null;
      try {
        return new URL(src, location.href).searchParams.get(key);
      } catch {
        return null;
      }
    };

    const info: WidgetInfo = {
      provider: 'unknown',
      sitekey: null,
      action: null,
      cdata: null,
      size: null,
      isV3: false,
    };

    const turnstile = document.querySelector('.cf-turnstile, [data-sitekey][class*="turnstile" i]');
    if (turnstile) {
      info.provider = 'turnstile';
      info.sitekey = turnstile.getAttribute('data-sitekey');
      info.action = turnstile.getAttribute('data-action');
      info.cdata = turnstile.getAttribute('data-cdata');
      info.size = turnstile.getAttribute('data-size');
      if (!info.sitekey) {
        const frame = Array.from(document.querySelectorAll('iframe')).find((f) =>
          (f.getAttribute('src') || '').includes('challenges.cloudflare.com')
        );
        info.sitekey = paramFromSrc(frame?.getAttribute('src') ?? null, 'sitekey');
      }
      return info;
    }

    const hcaptcha = document.querySelector('.h-captcha');
    if (hcaptcha) {
      info.provider = 'hcaptcha';
      info.sitekey = hcaptcha.getAttribute('data-sitekey');
      info.size = hcaptcha.getAttribute('data-size');
      if (!info.sitekey) {
        const frame = Array.from(document.querySelectorAll('iframe')).find((f) =>
          (f.getAttribute('src') || '').includes('hcaptcha.com')
        );
        info.sitekey = paramFromSrc(frame?.getAttribute('src') ?? null, 'sitekey');
      }
      return info;
    }

    const recaptcha = document.querySelector('.g-recaptcha');
    if (recaptcha) {
      info.provider = 'recaptcha';
      info.sitekey = recaptcha.getAttribute('data-sitekey');
      info.action = recaptcha.getAttribute('data-action');
      info.size = recaptcha.getAttribute('data-size');
      const scripts = Array.from(document.querySelectorAll('script[src*="recaptcha"]'));
      info.isV3 =
        Boolean(recaptcha.getAttribute('data-action')) ||
        scripts.some((s) => (s.getAttribute('src') || '').includes('render='));
      if (!info.sitekey) {
        const frame = Array.from(document.querySelectorAll('iframe')).find((f) =>
          (f.getAttribute('src') || '').includes('/recaptcha/')
        );
        info.sitekey = paramFromSrc(frame?.getAttribute('src') ?? null, 'k');
      }
      return info;
    }

    const anyKey = document.querySelector('[data-sitekey]');
    if (anyKey) {
      info.sitekey = anyKey.getAttribute('data-sitekey');
      info.provider = providerFrom(
        `${anyKey.className} ${anyKey.id} ${anyKey.outerHTML.slice(0, 500)}`
      );
      info.action = anyKey.getAttribute('data-action');
      info.size = anyKey.getAttribute('data-size');
      if (info.provider === 'unknown' && info.sitekey) {
        if (info.sitekey.startsWith('0x')) info.provider = 'turnstile';
        else if (info.sitekey.startsWith('6L') || info.sitekey.startsWith('6I')) info.provider = 'recaptcha';
      }
      return info;
    }

    return info;
  });
}

function buildTask(args: {
  managed: boolean;
  provider: VerificationProvider;
  info: WidgetInfo | null;
  pageUrl: string;
  proxy?: { server: string; username?: string; password?: string };
}): CapSolverTaskRequest | null {
  const proxy = toCapSolverProxy(args.proxy);

  if (args.managed) {
    if (!proxy) return null;
    return { type: 'AntiCloudflareTask', websiteURL: args.pageUrl, websiteKey: '', proxy };
  }

  if (!args.info?.sitekey) return null;
  const sitekey = args.info.sitekey;

  switch (args.provider) {
    case 'turnstile': {
      const task: CapSolverTaskRequest = {
        type: 'AntiTurnstileTaskProxyLess',
        websiteURL: args.pageUrl,
        websiteKey: sitekey,
      };
      if (args.info.action || args.info.cdata) {
        task.metadata = {
          action: args.info.action ?? undefined,
          cdata: args.info.cdata ?? undefined,
        };
      }
      return task;
    }
    case 'hcaptcha':
      return proxy
        ? { type: 'HCaptchaTask', websiteURL: args.pageUrl, websiteKey: sitekey, proxy }
        : { type: 'HCaptchaTaskProxyLess', websiteURL: args.pageUrl, websiteKey: sitekey };
    case 'recaptcha':
      if (args.info.isV3) {
        return proxy
          ? {
              type: 'ReCaptchaV3Task',
              websiteURL: args.pageUrl,
              websiteKey: sitekey,
              pageAction: args.info.action ?? undefined,
              proxy,
            }
          : {
              type: 'ReCaptchaV3TaskProxyLess',
              websiteURL: args.pageUrl,
              websiteKey: sitekey,
              pageAction: args.info.action ?? undefined,
            };
      }
      return proxy
        ? { type: 'ReCaptchaV2Task', websiteURL: args.pageUrl, websiteKey: sitekey, proxy }
        : { type: 'ReCaptchaV2TaskProxyLess', websiteURL: args.pageUrl, websiteKey: sitekey };
    default:
      return null;
  }
}

async function injectToken(
  page: Page,
  provider: VerificationProvider,
  solution: CapSolverSolution
): Promise<boolean> {
  const token = provider === 'turnstile' ? solution.token : solution.gRecaptchaResponse;
  if (!token) return false;

  return page.evaluate(
    ({ provider: p, token: t }: { provider: VerificationProvider; token: string }): boolean => {
      const setValue = (el: HTMLInputElement | HTMLTextAreaElement) => {
        const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
        if (setter) setter.call(el, t);
        else el.value = t;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      };

      const selectors: string[] = [];
      if (p === 'turnstile') selectors.push('input[name="cf-turnstile-response"]');
      else if (p === 'hcaptcha') {
        selectors.push('textarea[name="h-captcha-response"]', 'textarea[name="g-recaptcha-response"]');
      } else if (p === 'recaptcha') {
        selectors.push('textarea[name="g-recaptcha-response"]', 'textarea#g-recaptcha-response');
      }

      let verified = false;
      for (const selector of selectors) {
        document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(selector).forEach((el) => {
          setValue(el);
          if (el.value === t) verified = true;
        });
      }

      const widget = document.querySelector('.cf-turnstile, .h-captcha, .g-recaptcha, [data-callback]');
      const callbackName = widget?.getAttribute('data-callback');
      if (callbackName) {
        try {
          const callback = (window as any)[callbackName];
          if (typeof callback === 'function') callback(t);
        } catch {
          // A failing widget callback must not break token injection.
        }
      } else if (p === 'recaptcha') {
        try {
          const clients = Object.values((window as any).___grecaptcha_cfg?.clients ?? {});
          for (const client of clients) {
            const walk = (node: unknown, depth = 0): void => {
              if (!node || typeof node !== 'object' || depth > 3) return;
              for (const val of Object.values(node as Record<string, unknown>)) {
                if (typeof val === 'function') {
                  val(t);
                  return;
                }
                if (val && typeof val === 'object') walk(val, depth + 1);
              }
            };
            walk(client);
          }
        } catch {
          // A failing grecaptcha callback must not break token injection.
        }
      }

      return verified;
    },
    { provider, token }
  );
}

async function injectCloudflareCookies(page: Page, cookieHeader: string): Promise<boolean> {
  if (!cookieHeader) return false;
  const host = new URL(page.url()).hostname;
  const cookies = cookieHeader
    .split(';')
    .map((pair) => {
      const idx = pair.indexOf('=');
      if (idx <= 0) return null;
      const name = pair.slice(0, idx).trim();
      if (!name) return null;
      return {
        name,
        value: pair.slice(idx + 1).trim(),
        domain: host,
        path: '/',
        sameSite: 'Lax' as const,
      };
    })
    .filter((cookie): cookie is NonNullable<typeof cookie> => cookie !== null);

  if (cookies.length === 0) return false;

  await page.context().addCookies(cookies);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(1500);

  const remaining = await page
    .locator('div#challenge-stage, iframe[src*="/cdn-cgi/challenge-platform/"]')
    .count();
  return remaining === 0;
}

export async function solveCaptchaIfPresent(ctx: CaptchaContext): Promise<CaptchaSolveOutcome> {
  if (ctx.page.isClosed()) return { status: 'not_present' };

  const observation = await observeAtsVerification(ctx.page, ctx.ats as VerificationAts);
  const observationProvider: VerificationProvider =
    observation.kind === 'none' ? 'unknown' : observation.provider;

  const challengePresent =
    observation.kind === 'interactive' ||
    (observation.kind === 'passive_widget' && ctx.allowPassive === true);

  if (!challengePresent) {
    if (observation.kind === 'widget_error') {
      return {
        status: 'failed',
        provider: observation.provider,
        reason: 'widget_error',
        errorCode: observation.code ?? undefined,
      };
    }
    return { status: 'not_present' };
  }

  if (!isCaptchaSolverEnabled()) {
    return { status: 'unsupported', provider: observationProvider, reason: 'capsolver_disabled' };
  }

  try {
    const managed =
      (await ctx.page
        .locator('div#challenge-stage, iframe[src*="/cdn-cgi/challenge-platform/"]')
        .count()) > 0;

    let provider: VerificationProvider = observationProvider;
    let info: WidgetInfo | null = null;

    if (managed) {
      if (!ctx.proxy) {
        return { status: 'unsupported', provider, reason: 'proxy_required_for_managed_challenge' };
      }
      provider = 'turnstile';
    } else {
      info = await extractWidgetInfo(ctx.page);
      if (info.provider !== 'unknown') provider = info.provider;
      if (!info.sitekey) {
        return {
          status: 'unsupported',
          provider,
          reason: provider === 'unknown' ? 'unsupported_provider' : 'sitekey_not_found',
        };
      }
    }

    const task = buildTask({
      managed,
      provider,
      info,
      pageUrl: ctx.page.url(),
      proxy: ctx.proxy,
    });
    if (!task) {
      return { status: 'unsupported', provider, reason: 'unsupported_provider' };
    }

    const result = await solveCapSolverTask(task, { timeoutMs: ctx.budgetMs ?? 120_000 });
    if (!result.ok) {
      return { status: 'failed', provider, reason: result.reason, errorCode: result.errorCode };
    }

    const injected = managed
      ? await injectCloudflareCookies(ctx.page, result.solution.cookies ?? '')
      : await injectToken(ctx.page, provider, result.solution);

    if (!injected) {
      return { status: 'failed', provider, reason: 'injection_failed' };
    }

    return {
      status: 'solved',
      provider,
      taskType: task.type,
      latencyMs: result.attempt.latencyMs,
    };
  } catch {
    return { status: 'failed', provider: observationProvider, reason: 'solver_exception' };
  }
}

export function toCaptchaErrorDetails(
  outcome: CaptchaSolveOutcome,
  ats: CaptchaAts,
  proxy?: { server: string; username?: string; password?: string }
): Record<string, unknown> {
  return {
    ats,
    provider: outcome.status === 'not_present' ? 'unknown' : outcome.provider,
    taskType: outcome.status === 'solved' ? outcome.taskType : undefined,
    proxyMode: toCapSolverProxy(proxy) ? 'browser' : 'none',
    finalOutcome: outcome.status,
    reason:
      outcome.status === 'solved' || outcome.status === 'not_present'
        ? undefined
        : outcome.reason,
    errorCode: outcome.status === 'failed' ? outcome.errorCode : undefined,
  };
}
