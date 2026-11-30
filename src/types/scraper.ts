export type AtsType = 'greenhouse' | 'ashby' | 'lever' | 'all' | 'both';

export interface ScrapedJob {
  id: string;
  ats: 'greenhouse' | 'ashby' | 'lever';
  companyName: string;
  companyToken: string;
  title: string;
  location?: string;
  isRemote?: boolean;
  country?: string;
  department?: string;
  employmentType?: string;
  seniority?: string;
  compensation?: string;
  jobUrl: string;
  applyUrl: string;
  updatedAt: string;
  description?: string;
}

export interface ScrapeFilterOptions {
  ats?: AtsType;
  keywords: string[];
  excludeKeywords?: string[];
  techStack?: string[];
  hours?: number;
  country?: string[];
  department?: string[];
  employmentType?: string[];
  seniority?: string[];
  visaStatus?: 'any' | 'sponsorship_friendly' | 'no_clearance_required';
  maxCompanies?: number;
}

export interface ScraperProgress {
  status: 'idle' | 'running' | 'completed' | 'stopped' | 'failed';
  ats: AtsType;
  companiesScanned: number;
  totalCompanies: number;
  matchedJobsCount: number;
  currentCompany?: string;
  startedAt?: string;
  finishedAt?: string;
  error?: string;
}
