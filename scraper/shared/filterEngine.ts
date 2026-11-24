import type { ScrapedJob, ScrapeFilterOptions } from './types.js';

export function matchesFilter(job: ScrapedJob, options: ScrapeFilterOptions): boolean {
  const titleLower = job.title.toLowerCase();
  const descLower = (job.description || '').toLowerCase();
  const locLower = (job.location || '').toLowerCase();
  const deptLower = (job.department || '').toLowerCase();

  // 1. Mandatory Title Keywords: Match ANY (OR logic)
  if (options.keywords && options.keywords.length > 0) {
    const hasKeyword = options.keywords.some(kw => {
      const clean = kw.trim().toLowerCase();
      if (!clean) return false;
      if (clean.length <= 2) {
        return new RegExp(`\\b${clean}\\b`, 'i').test(titleLower);
      }
      return titleLower.includes(clean);
    });
    if (!hasKeyword) return false;
  }

  // 2. Exclude Keywords: Must NOT match any
  if (options.excludeKeywords && options.excludeKeywords.length > 0) {
    const hasExcluded = options.excludeKeywords.some(kw => {
      const clean = kw.trim().toLowerCase();
      if (!clean) return false;
      if (clean.length <= 2) {
        return new RegExp(`\\b${clean}\\b`, 'i').test(titleLower);
      }
      return titleLower.includes(clean);
    });
    if (hasExcluded) return false;
  }

  // 3. Time Window (in hours)
  const hours = options.hours ?? 24;
  if (hours > 0 && job.updatedAt) {
    const jobDate = new Date(job.updatedAt).getTime();
    const cutoff = Date.now() - hours * 60 * 60 * 1000;
    if (isNaN(jobDate) || jobDate < cutoff) {
      return false;
    }
  }

  // 4. Tech Stack / Description Keywords (Match ANY)
  if (options.techStack && options.techStack.length > 0) {
    const hasTech = options.techStack.some(tech => {
      const clean = tech.trim().toLowerCase();
      return clean && (descLower.includes(clean) || titleLower.includes(clean));
    });
    if (!hasTech) return false;
  }

  // 5. Country / Location Filter
  if (options.country && options.country.length > 0) {
    const matchCountry = options.country.some(c => {
      const clean = c.trim().toLowerCase();
      if (clean === 'united states' || clean === 'us' || clean === 'usa') {
        if (
          locLower.includes('india') ||
          locLower.includes('jaipur') ||
          locLower.includes('bangalore') ||
          locLower.includes('bengaluru') ||
          locLower.includes('hyderabad') ||
          locLower.includes('pune') ||
          locLower.includes('delhi') ||
          locLower.includes('mumbai') ||
          locLower.includes('noida') ||
          locLower.includes('united kingdom') ||
          locLower.includes('uk') ||
          locLower.includes('london') ||
          locLower.includes('germany') ||
          locLower.includes('berlin') ||
          locLower.includes('munich') ||
          locLower.includes('france') ||
          locLower.includes('paris') ||
          locLower.includes('canada') ||
          locLower.includes('toronto') ||
          locLower.includes('vancouver') ||
          locLower.includes('montreal')
        ) {
          return false;
        }

        const usStatesFull = /(california|texas|new york|washington|florida|massachusetts|illinois|colorado|virginia|georgia|north carolina|ohio|pennsylvania|michigan|arizona|new jersey|tennessee|indiana|maryland|minnesota|missouri|wisconsin|oregon|utah|connecticut|nevada|alabama|south carolina|kentucky|louisiana|oklahoma|iowa|kansas|arkansas|nebraska|idaho|hawaii|new hampshire|maine|rhode island|montana|delaware|south dakota|north dakota|alaska|vermont|wyoming|district of columbia)/i;
        const usCitiesAndShortcuts = /\b(nyc|new york city|sf|san francisco|los angeles|seattle|austin|boston|chicago|denver|atlanta|bay area|silicon valley)\b/i;
        const usStatesCodes = /\b(al|ak|az|ar|ca|co|ct|de|fl|ga|hi|id|il|ia|ks|ky|la|me|md|ma|mi|mn|ms|mo|mt|ne|nv|nh|nj|nm|ny|nc|nd|oh|ok|or|pa|ri|sc|sd|tn|tx|ut|vt|va|wa|wv|wi|wy)\b/i;

        return (
          locLower.includes('united states') ||
          locLower.includes('usa') ||
          locLower.includes(', us') ||
          locLower.includes('us remote') ||
          locLower.includes('remote - us') ||
          locLower.includes('remote (us)') ||
          locLower.includes('remote, us') ||
          usStatesFull.test(locLower) ||
          usCitiesAndShortcuts.test(locLower) ||
          usStatesCodes.test(locLower) ||
          /(,\s*in\b|\bin,\s*)/i.test(locLower) ||
          job.country?.toLowerCase() === 'united states'
        );
      }
      return locLower.includes(clean);
    });
    if (!matchCountry) return false;
  }

  // 6. Department Filter
  if (options.department && options.department.length > 0) {
    const matchDept = options.department.some(d => {
      const clean = d.trim().toLowerCase();
      return deptLower.includes(clean) || titleLower.includes(clean);
    });
    if (!matchDept) return false;
  }

  // 7. Employment Type Filter
  if (options.employmentType && options.employmentType.length > 0) {
    const jobEmp = (job.employmentType || '').toLowerCase();
    const matchEmp = options.employmentType.some(e => {
      const clean = e.trim().toLowerCase();
      return jobEmp.includes(clean);
    });
    if (!matchEmp) return false;
  }

  // 8. Seniority Filter
  if (options.seniority && options.seniority.length > 0) {
    const jobSeniority = (job.seniority || deriveSeniority(job.title)).toLowerCase();
    const matchSeniority = options.seniority.some(s => {
      const clean = s.trim().toLowerCase();
      return jobSeniority.includes(clean);
    });
    if (!matchSeniority) return false;
  }

  // 9. Visa Sponsorship / Clearance Filter
  if (options.visaStatus && options.visaStatus !== 'any') {
    if (options.visaStatus === 'sponsorship_friendly') {
      const friendlyRegex = /(visa sponsorship|sponsor.*visa|h-?1b|opt|cpt|work permit)/i;
      const unfriendlyRegex = /(no sponsorship|must be us citizen|citizen only|clearance required)/i;
      if (!friendlyRegex.test(descLower) || unfriendlyRegex.test(descLower)) {
        return false;
      }
    } else if (options.visaStatus === 'no_clearance_required') {
      const clearanceRegex = /(security clearance|top secret|secret clearance|us citizen only|citizenship required)/i;
      if (clearanceRegex.test(descLower)) {
        return false;
      }
    }
  }

  return true;
}

export function deriveSeniority(title: string): string {
  const t = title.toLowerCase();
  if (/\b(lead|principal|staff|architect|director|vp|head)\b/.test(t)) return 'Lead / Principal';
  if (/\b(senior|sr\.?)\b/.test(t)) return 'Senior';
  if (/\b(entry|junior|jr\.?|associate|grad|intern)\b/.test(t)) return 'Entry / Junior';
  return 'Mid-Level';
}

export function escapeCsvField(val?: string | number | boolean | null): string {
  if (val === null || val === undefined) return '""';
  const str = String(val).replace(/"/g, '""');
  return `"${str}"`;
}

export function getCsvHeaders(): string {
  return [
    'id',
    'ats',
    'company_name',
    'company_token',
    'title',
    'location',
    'is_remote',
    'department',
    'employment_type',
    'seniority',
    'compensation',
    'job_url',
    'apply_url',
    'updated_at'
  ].join(',');
}

export function normalizeJobToCsvRow(job: ScrapedJob): string {
  return [
    escapeCsvField(job.id),
    escapeCsvField(job.ats),
    escapeCsvField(job.companyName),
    escapeCsvField(job.companyToken),
    escapeCsvField(job.title),
    escapeCsvField(job.location),
    escapeCsvField(job.isRemote ?? false),
    escapeCsvField(job.department),
    escapeCsvField(job.employmentType),
    escapeCsvField(job.seniority || deriveSeniority(job.title)),
    escapeCsvField(job.compensation),
    escapeCsvField(job.jobUrl),
    escapeCsvField(job.applyUrl),
    escapeCsvField(job.updatedAt)
  ].join(',');
}
