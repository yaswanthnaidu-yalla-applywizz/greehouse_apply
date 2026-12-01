import type { ScannedJobTemplate } from '../types/index.js';
import { isAshbyUrl, isLeverUrl } from './atsDetector.js';

export interface AtsScanUrlGroups {
  greenhouse: string[];
  ashby: string[];
  lever: string[];
  unsupportedLever: string[];
}

export interface AtsUrlScanner {
  scanUniqueUrls(urls: string[]): Promise<ScannedJobTemplate[]>;
}

export interface AtsUrlScanners {
  greenhouse: AtsUrlScanner;
  ashby: AtsUrlScanner;
  lever: AtsUrlScanner;
}

function isStandardLeverBoardUrl(rawUrl: string): boolean {
  try {
    const url = new URL(rawUrl);
    if (url.hostname.toLowerCase() !== 'jobs.lever.co') return false;
    const segments = url.pathname.split('/').filter(Boolean);
    return segments.length === 2 || (segments.length === 3 && segments[2] === 'apply');
  } catch {
    return false;
  }
}

export function groupScanUrlsByAts(urls: string[]): AtsScanUrlGroups {
  const groups: AtsScanUrlGroups = { greenhouse: [], ashby: [], lever: [], unsupportedLever: [] };

  for (const url of urls) {
    if (isAshbyUrl(url)) {
      groups.ashby.push(url);
    } else if (isLeverUrl(url)) {
      (isStandardLeverBoardUrl(url) ? groups.lever : groups.unsupportedLever).push(url);
    } else {
      groups.greenhouse.push(url);
    }
  }

  return groups;
}

export async function scanUrlsByAts(
  urls: string[],
  scanners: AtsUrlScanners,
): Promise<{ templates: ScannedJobTemplate[]; groups: AtsScanUrlGroups }> {
  const groups = groupScanUrlsByAts(urls);
  const [greenhouse, ashby, lever] = await Promise.all([
    groups.greenhouse.length ? scanners.greenhouse.scanUniqueUrls(groups.greenhouse) : Promise.resolve([]),
    groups.ashby.length ? scanners.ashby.scanUniqueUrls(groups.ashby) : Promise.resolve([]),
    groups.lever.length ? scanners.lever.scanUniqueUrls(groups.lever) : Promise.resolve([]),
  ]);

  return { templates: [...greenhouse, ...ashby, ...lever], groups };
}
