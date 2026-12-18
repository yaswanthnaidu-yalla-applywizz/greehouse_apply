import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import type { ScannedJobTemplate } from '../types/index.js';

export type AssistantAts = 'greenhouse' | 'ashby';

export interface ValidatedJobUrl {
  ats: AssistantAts;
  url: string;
}

export type DnsResolver = (hostname: string) => Promise<string[]>;
const systemDnsResolver: DnsResolver = async (hostname) =>
  (await lookup(hostname, { all: true, verbatim: true })).map(({ address }) => address);

function isDisallowedIpv4(address: string): boolean {
  const octets = address.split('.').map(Number);
  if (octets.length !== 4 || octets.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)) return true;
  const [a, b, c] = octets;
  return a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && (b === 0 || b === 168) ) ||
    (a === 192 && b === 0 && c === 2) ||
    (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
    (a === 203 && b === 0 && c === 113);
}

function isDisallowedIpv6(address: string): boolean {
  const value = address.toLowerCase().split('%')[0];
  const halves = value.split('::');
  if (halves.length > 2) return true;
  const parseGroups = (part: string): string[] | null => {
    if (!part) return [];
    const groups = part.split(':');
    const expanded: string[] = [];
    for (const group of groups) {
      if (group.includes('.')) {
        const octets = group.split('.').map(Number);
        if (octets.length !== 4 || octets.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)) return null;
        expanded.push(((octets[0] << 8) | octets[1]).toString(16), ((octets[2] << 8) | octets[3]).toString(16));
      } else if (/^[0-9a-f]{1,4}$/.test(group)) {
        expanded.push(group);
      } else {
        return null;
      }
    }
    return expanded;
  };
  const left = parseGroups(halves[0]);
  const right = parseGroups(halves[1] ?? '');
  if (!left || !right) return true;
  const missing = 8 - left.length - right.length;
  if ((halves.length === 1 && missing !== 0) || (halves.length === 2 && missing < 1)) return true;
  const groups = [...left, ...Array(missing).fill('0'), ...right];
  if (groups.length !== 8) return true;
  const numeric = groups.reduce((result, group) => (result << 16n) | BigInt(`0x${group}`), 0n);
  const inPrefix = (prefix: bigint, bits: number) => {
    const mask = ((1n << 128n) - 1n) ^ ((1n << BigInt(128 - bits)) - 1n);
    return (numeric & mask) === (prefix & mask);
  };
  // Only global unicast (2000::/3) is accepted. Exclude IETF protocol
  // assignments, 6to4, and documentation space within that allocation.
  return !inPrefix(0x20000000000000000000000000000000n, 3) ||
    inPrefix(0x20010000000000000000000000000000n, 23) ||
    inPrefix(0x20010db8000000000000000000000000n, 32) ||
    inPrefix(0x20020000000000000000000000000000n, 16) ||
    inPrefix(0x3fff0000000000000000000000000000n, 20);
}

export function isDisallowedNetworkAddress(address: string): boolean {
  const version = isIP(address);
  if (version === 4) return isDisallowedIpv4(address);
  if (version === 6) return isDisallowedIpv6(address);
  return true;
}

export function classifyAllowedHost(url: URL): AssistantAts | null {
  return allowedAtsForHostname(url.hostname);
}

export function isAllowedAtsHostname(hostname: string, expectedAts: AssistantAts): boolean {
  return allowedAtsForHostname(hostname) === expectedAts;
}

function allowedAtsForHostname(hostname: string): AssistantAts | null {
  const host = hostname.toLowerCase().replace(/\.$/, '');
  if (
    host === 'greenhouse.io' || host.endsWith('.greenhouse.io') || host === 'grnh.se'
  ) return 'greenhouse';
  if (host === 'ashbyhq.com' || host.endsWith('.ashbyhq.com')) return 'ashby';
  return null;
}

export async function validateJobUrl(raw: string, resolve: DnsResolver = systemDnsResolver): Promise<ValidatedJobUrl> {
  if (typeof raw !== 'string' || raw.trim() === '') throw new Error('Job URL is required.');
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new Error('Job URL is malformed.');
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) {
    throw new Error('Job URL must use HTTPS and cannot contain credentials or a custom port.');
  }
  const ats = classifyAllowedHost(url);
  if (!ats) throw new Error('Only supported Greenhouse and Ashby job URLs are accepted.');
  if (isIP(url.hostname)) throw new Error('IP address job URLs are not allowed.');

  const addresses = await resolve(url.hostname);
  if (addresses.length === 0 || addresses.some(isDisallowedNetworkAddress)) {
    throw new Error('Job URL resolves to a private, reserved, or invalid network address.');
  }
  return { ats, url: url.toString() };
}

export async function validateJobRedirectUrl(
  raw: string,
  expectedAts: AssistantAts,
  resolve: DnsResolver = systemDnsResolver,
): Promise<URL> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('Redirect URL is malformed.');
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.port || classifyAllowedHost(url) !== expectedAts) {
    throw new Error('Redirect left the supported ATS HTTPS allowlist.');
  }
  if (isIP(url.hostname)) throw new Error('Redirect to an IP address is not allowed.');
  const addresses = await resolve(url.hostname);
  if (addresses.length === 0 || addresses.some(isDisallowedNetworkAddress)) {
    throw new Error('Redirect resolves to a private, reserved, or invalid network address.');
  }
  return url;
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  }
  return value;
}

export function snapshotScannedJobTemplate(template: ScannedJobTemplate): ScannedJobTemplate {
  return deepFreeze(structuredClone(template));
}

export async function scanFreshJob(_rawUrl: string): Promise<ScannedJobTemplate> {
  throw new Error('Assistant scans remain disabled until Chromium egress is restricted to the pinned proxy at the OS network boundary.');
}
