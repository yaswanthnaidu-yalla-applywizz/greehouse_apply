import { chromium, type Browser, type Page } from 'playwright';
import { PlaywrightScanner } from '../scanner/playwrightScanner.js';
import { AshbyScanner } from '../scanner/ashbyScanner.js';
import type { ScannedJobTemplate } from '../types/index.js';
import { validateJobRedirectUrl, type AssistantAts, type DnsResolver, type ValidatedJobUrl } from './jobUrl.js';
import { startPinnedConnectProxy, type PinnedConnectProxy } from './pinnedConnectProxy.js';

export async function launchAssistantBrowser(proxy: PinnedConnectProxy): Promise<Browser> {
  return chromium.launch({
    headless: true,
    proxy: { server: proxy.url, bypass: '<-loopback>' },
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-gpu',
      '--disable-quic',
      '--disable-background-networking',
      '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
      '--proxy-bypass-list=<-loopback>',
    ],
  });
}

export async function guardAssistantPageRequests(
  page: Page,
  ats: AssistantAts,
  resolve?: DnsResolver,
): Promise<void> {
  await page.route('**/*', async (route) => {
    const requestUrl = route.request().url();
    let parsed: URL;
    try {
      parsed = new URL(requestUrl);
    } catch {
      await route.abort('blockedbyclient');
      return;
    }
    if (parsed.protocol !== 'https:') {
      await route.abort('blockedbyclient');
      return;
    }
    // Keep every resource on the ATS allowlist. Third-party public assets are
    // intentionally blocked until a specific host is approved and covered by tests.
    try {
      await validateJobRedirectUrl(requestUrl, ats, resolve);
    } catch {
      await route.abort('blockedbyclient');
      return;
    }
    await route.fallback();
  });
}

export async function scanWithAssistantBrowser(target: ValidatedJobUrl): Promise<ScannedJobTemplate> {
  const proxy = await startPinnedConnectProxy({ expectedAts: target.ats });
  let browser: Browser | undefined;
  try {
    browser = await launchAssistantBrowser(proxy);
    const context = await browser.newContext({ serviceWorkers: 'block' });
    const page = await context.newPage();
    await guardAssistantPageRequests(page, target.ats);
    const template = target.ats === 'greenhouse'
      ? await new PlaywrightScanner({ workerPoolSize: 1, minJitterMs: 0, maxJitterMs: 0 }).scanSingleUrl(target.url, page)
      : await new AshbyScanner({ workerPoolSize: 1, minJitterMs: 0, maxJitterMs: 0 }).scanSingleUrl(target.url, page);
    if (!template) throw new Error('Assistant scan did not produce a template.');
    return template;
  } finally {
    await browser?.close().catch(() => undefined);
    await proxy.close();
  }
}
