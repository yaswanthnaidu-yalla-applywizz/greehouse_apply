import assert from 'node:assert/strict';
import test from 'node:test';
import { isDisallowedNetworkAddress, validateJobRedirectUrl, validateJobUrl } from '../../src/assistant/jobUrl.js';

const publicDns = async (_hostname: string) => ['93.184.216.34'];
const privateDns = async (_hostname: string) => ['127.0.0.1'];

test('accepts supported HTTPS Greenhouse and Ashby hosts', async () => {
  assert.deepEqual(await validateJobUrl('https://boards.greenhouse.io/acme/jobs/123', publicDns), {
    ats: 'greenhouse', url: 'https://boards.greenhouse.io/acme/jobs/123',
  });
  assert.equal((await validateJobUrl('https://jobs.ashbyhq.com/acme/123', publicDns)).ats, 'ashby');
  assert.equal((await validateJobUrl('https://grnh.se/abc123', publicDns)).ats, 'greenhouse');
});

test('rejects malformed, credential-bearing, non-HTTPS, unsupported and direct IP URLs', async () => {
  for (const url of [
    'not a URL',
    'https://user:pass@boards.greenhouse.io/acme/jobs/123',
    'http://boards.greenhouse.io/acme/jobs/123',
    'https://example.com/jobs/123',
    'https://127.0.0.1/acme/jobs/123',
    'https://evil.example/job?gh_jid=123',
    'https://evil.ashby-apply.example/job?ashby_jid=123',
  ]) {
    await assert.rejects(validateJobUrl(url, publicDns));
  }
});

test('IPv6 classification handles global, protocol-reserved, mapped and documentation prefixes', () => {
  assert.equal(isDisallowedNetworkAddress('2606:4700:4700::1111'), false);
  assert.equal(isDisallowedNetworkAddress('3000::1'), false);
  assert.equal(isDisallowedNetworkAddress('2001:4860:4860::8888'), false);
  assert.equal(isDisallowedNetworkAddress('2001:2::1'), true);
  assert.equal(isDisallowedNetworkAddress('2001:db8::1'), true);
  assert.equal(isDisallowedNetworkAddress('2002:c000:0201::1'), true);
  assert.equal(isDisallowedNetworkAddress('3fff::1'), true);
  assert.equal(isDisallowedNetworkAddress('fd00::1'), true);
  assert.equal(isDisallowedNetworkAddress('fe80::1'), true);
  assert.equal(isDisallowedNetworkAddress('::ffff:192.168.1.1'), true);
});

test('rejects private and mixed public/private DNS answers', async () => {
  await assert.rejects(validateJobUrl('https://boards.greenhouse.io/acme/jobs/123', privateDns), /private/);
  await assert.rejects(
    validateJobUrl('https://boards.greenhouse.io/acme/jobs/123', async () => ['93.184.216.34', '10.0.0.4']),
    /private/,
  );
});

test('redirect validation rejects private destinations and ATS allowlist escapes', async () => {
  await assert.rejects(
    validateJobRedirectUrl('https://boards.greenhouse.io/acme/jobs/123', 'greenhouse', privateDns),
    /private/,
  );
  await assert.rejects(
    validateJobRedirectUrl('https://example.com/', 'greenhouse', publicDns),
    /allowlist/,
  );
  await assert.rejects(
    validateJobRedirectUrl('https://jobs.ashbyhq.com/acme/123', 'greenhouse', publicDns),
    /allowlist/,
  );
  await assert.rejects(
    validateJobRedirectUrl('https://cdn.example.com/app.js', 'greenhouse', publicDns),
    /allowlist/,
  );
  await assert.rejects(
    validateJobRedirectUrl('https://evil.example/?gh_jid=123', 'greenhouse', publicDns),
    /allowlist/,
  );
  await assert.rejects(
    validateJobRedirectUrl('https://evil.example/?ashby_jid=123', 'ashby', publicDns),
    /allowlist/,
  );
  assert.equal(
    (await validateJobRedirectUrl('https://boards.greenhouse.io/acme/jobs/123', 'greenhouse', publicDns)).hostname,
    'boards.greenhouse.io',
  );
});
