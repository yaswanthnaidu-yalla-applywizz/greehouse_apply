import React, { useState, useEffect, useRef } from 'react';
import { apiFetch } from '../hooks/useSession.js';

interface ScrapedJob {
  id: string;
  ats: 'greenhouse' | 'ashby';
  companyName: string;
  companyToken: string;
  title: string;
  location?: string;
  isRemote?: boolean;
  department?: string;
  employmentType?: string;
  seniority?: string;
  compensation?: string;
  jobUrl: string;
  applyUrl: string;
  updatedAt: string;
  description?: string;
}

interface ScraperProgress {
  status: 'idle' | 'running' | 'completed' | 'stopped' | 'failed';
  ats: 'greenhouse' | 'ashby' | 'both';
  companiesScanned: number;
  totalCompanies: number;
  matchedJobsCount: number;
  currentCompany?: string;
  startedAt?: string;
  finishedAt?: string;
  error?: string;
}

export const ScraperView: React.FC = () => {
  const [ats, setAts] = useState<'both' | 'greenhouse' | 'ashby'>('both');
  const [keywords, setKeywords] = useState<string>('Software Engineer, Full Stack, Backend, Frontend');
  const [excludeKeywords, setExcludeKeywords] = useState<string>('');
  const [techStack, setTechStack] = useState<string>('');
  const [hours, setHours] = useState<number>(24);
  const [selectedCountries, setSelectedCountries] = useState<string[]>([]);
  const [selectedDepartments, setSelectedDepartments] = useState<string[]>([]);
  const [selectedEmployment, setSelectedEmployment] = useState<string[]>([]);
  const [selectedSeniority, setSelectedSeniority] = useState<string[]>([]);
  const [visaStatus, setVisaStatus] = useState<'any' | 'sponsorship_friendly' | 'no_clearance_required'>('any');
  const [maxCompanies, setMaxCompanies] = useState<number>(0);

  const [progress, setProgress] = useState<ScraperProgress>({
    status: 'idle',
    ats: 'both',
    companiesScanned: 0,
    totalCompanies: 0,
    matchedJobsCount: 0
  });

  const [jobs, setJobs] = useState<ScrapedJob[]>([]);
  const [searchTerm, setSearchTerm] = useState<string>('');
  const [error, setError] = useState<string | null>(null);
  const pollTimerRef = useRef<NodeJS.Timeout | null>(null);

  const pollStatus = async () => {
    try {
      const res = await apiFetch('/api/scraper/status');
      if (res.ok) {
        const data = await res.json();
        if (data.success && data.progress) {
          setProgress(data.progress);
          if (data.progress.status === 'completed' || data.progress.status === 'stopped' || data.progress.status === 'failed') {
            if (pollTimerRef.current) {
              clearInterval(pollTimerRef.current);
              pollTimerRef.current = null;
            }
            fetchResults();
          }
        }
      }
    } catch {
      // Ignore background poll errors
    }
  };

  const fetchResults = async () => {
    try {
      const res = await apiFetch('/api/scraper/results');
      if (res.ok) {
        const data = await res.json();
        if (data.success && Array.isArray(data.jobs)) {
          setJobs(data.jobs);
        }
      }
    } catch {
      // Ignore results fetch error
    }
  };

  useEffect(() => {
    pollStatus();
    fetchResults();
    return () => {
      if (pollTimerRef.current) clearInterval(pollTimerRef.current);
    };
  }, []);

  const handleStart = async () => {
    setError(null);
    const kws = keywords.split(',').map(s => s.trim()).filter(Boolean);
    if (kws.length === 0) {
      setError('Please provide at least one job title keyword.');
      return;
    }

    const payload = {
      ats,
      keywords: kws,
      excludeKeywords: excludeKeywords.split(',').map(s => s.trim()).filter(Boolean),
      techStack: techStack.split(',').map(s => s.trim()).filter(Boolean),
      hours: hours === 0 ? 0 : (Number(hours) || 24),
      country: selectedCountries,
      department: selectedDepartments,
      employmentType: selectedEmployment,
      seniority: selectedSeniority,
      visaStatus,
      maxCompanies: maxCompanies > 0 ? maxCompanies : undefined
    };

    try {
      const res = await apiFetch('/api/scraper/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        setError(data.error || 'Failed to start scraper');
        return;
      }

      setJobs([]);
      setProgress(prev => ({ ...prev, status: 'running', companiesScanned: 0, matchedJobsCount: 0 }));
      if (pollTimerRef.current) clearInterval(pollTimerRef.current);
      pollTimerRef.current = setInterval(pollStatus, 1500);
    } catch (err: any) {
      setError(err?.message || 'Error communicating with scraper API');
    }
  };

  const handleStop = async () => {
    try {
      await apiFetch('/api/scraper/stop', { method: 'POST' });
      pollStatus();
    } catch {
      // Ignore stop failure
    }
  };

  const handleDownload = async (format: 'csv' | 'json') => {
    try {
      const res = await apiFetch(`/api/scraper/download?format=${format}`);
      const blob = await res.blob();
      const url = window.URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `scraped_jobs_${new Date().toISOString().slice(0, 10)}.${format}`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.URL.revokeObjectURL(url);
    } catch (err: any) {
      setError(`Failed to download: ${err?.message || err}`);
    }
  };

  const toggleArrayItem = (arr: string[], setArr: React.Dispatch<React.SetStateAction<string[]>>, item: string) => {
    if (arr.includes(item)) {
      setArr(arr.filter(i => i !== item));
    } else {
      setArr([...arr, item]);
    }
  };

  const filteredJobs = jobs.filter(j => {
    if (!searchTerm) return true;
    const term = searchTerm.toLowerCase();
    return (
      j.title.toLowerCase().includes(term) ||
      j.companyName.toLowerCase().includes(term) ||
      (j.location || '').toLowerCase().includes(term) ||
      (j.department || '').toLowerCase().includes(term)
    );
  });

  const percent = progress.totalCompanies > 0
    ? Math.min(100, Math.round((progress.companiesScanned / progress.totalCompanies) * 100))
    : 0;

  return (
    <div className="space-y-6">
      {/* Header card */}
      <div className="bg-[#1c1c1e] border border-[#2c2c2e] rounded-xl p-5 shadow-lg">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
          <div>
            <h2 className="text-xl font-bold text-white flex items-center gap-2">
              <span className="w-3 h-3 rounded-full bg-[#30d158] inline-block animate-pulse"></span>
              Multi-ATS Job Scraper
            </h2>
            <p className="text-xs text-[#8e8e93] mt-1">
              Direct public API sweeper for Greenhouse and Ashby (~10,000 companies). Filter by 24h freshness, keywords, and qualifications.
            </p>
          </div>
          <div className="flex items-center gap-2">
            {progress.status === 'running' ? (
              <button
                type="button"
                onClick={handleStop}
                className="bg-[#ff453a] hover:bg-[#ff453a]/90 text-white px-4 py-2 text-xs font-bold rounded-lg transition-colors flex items-center gap-2"
              >
                <span>⏹</span> Stop Scraper
              </button>
            ) : (
              <button
                type="button"
                onClick={handleStart}
                className="bg-[#0a84ff] hover:bg-[#0a84ff]/90 text-white px-5 py-2 text-xs font-bold rounded-lg transition-colors flex items-center gap-2"
              >
                <span>▶</span> Start Scraper
              </button>
            )}
          </div>
        </div>

        {error && (
          <div className="mt-4 bg-[#ff453a]/15 border border-[#ff453a]/40 text-[#ff453a] rounded-lg p-3 text-xs font-semibold">
            {error}
          </div>
        )}

        {/* Progress Bar & Counters */}
        {progress.status === 'running' && (
          <div className="mt-5 space-y-2">
            <div className="flex justify-between items-center text-xs font-mono">
              <span className="text-white">
                Scanning: <span className="text-[#0a84ff] font-bold">{progress.currentCompany || 'Connecting...'}</span>
              </span>
              <span className="text-[#8e8e93]">
                {progress.companiesScanned} / {progress.totalCompanies} companies ({percent}%)
              </span>
            </div>
            <div className="w-full bg-[#2c2c2e] rounded-full h-2.5 overflow-hidden">
              <div
                className="bg-[#0a84ff] h-2.5 rounded-full transition-all duration-300"
                style={{ width: `${percent}%` }}
              ></div>
            </div>
            <div className="flex justify-between text-xs text-[#8e8e93]">
              <span>Status: <span className="text-[#30d158] font-bold uppercase">{progress.status}</span></span>
              <span>Matched Jobs: <span className="text-white font-bold text-sm">{progress.matchedJobsCount}</span></span>
            </div>
          </div>
        )}
      </div>

      {/* Filter Configuration Grid */}
      <div className="bg-[#1c1c1e] border border-[#2c2c2e] rounded-xl p-5 shadow-lg space-y-5">
        <h3 className="text-sm font-bold text-white uppercase tracking-wider border-b border-[#2c2c2e] pb-2">
          Scraper Configuration & Filters
        </h3>

        {/* ATS Selection & Time Window */}
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div>
            <label className="text-xs font-semibold uppercase tracking-wider text-[#8e8e93] block mb-2">
              ATS Target
            </label>
            <div className="flex gap-2">
              {(['both', 'greenhouse', 'ashby'] as const).map(item => (
                <button
                  key={item}
                  type="button"
                  onClick={() => setAts(item)}
                  className={`px-3 py-1.5 text-xs font-bold rounded-lg border capitalize transition-colors ${
                    ats === item
                      ? 'bg-white text-black border-white'
                      : 'bg-[#2c2c2e] text-[#8e8e93] border-[#3a3a3c] hover:text-white'
                  }`}
                >
                  {item === 'both' ? 'Both (Greenhouse + Ashby)' : item}
                </button>
              ))}
            </div>
          </div>

          <div>
            <label className="text-xs font-semibold uppercase tracking-wider text-[#8e8e93] block mb-2">
              Time Window (Freshness)
            </label>
            <div className="flex flex-wrap items-center gap-2">
              {([12, 24, 48, 168, 0] as const).map(h => (
                <button
                  key={h}
                  type="button"
                  onClick={() => setHours(h)}
                  className={`px-3 py-1 text-xs font-bold rounded-lg border transition-colors ${
                    hours === h
                      ? 'bg-[#0a84ff] text-white border-[#0a84ff]'
                      : 'bg-[#2c2c2e] text-[#8e8e93] border-[#3a3a3c] hover:text-white'
                  }`}
                >
                  {h === 0 ? 'All Active (Any Time)' : h === 168 ? '7 Days' : `Past ${h}h`}
                </button>
              ))}
              <div className="flex items-center gap-1 text-xs text-[#8e8e93]">
                <span>Custom:</span>
                <input
                  type="number"
                  min="1"
                  max="720"
                  value={hours}
                  onChange={e => setHours(Number(e.target.value))}
                  className="w-16 bg-[#2c2c2e] border border-[#3a3a3c] rounded px-2 py-1 text-white text-xs font-mono"
                />
                <span>hrs</span>
              </div>
            </div>
          </div>
        </div>

        {/* Keyword Inputs */}
        <div className="space-y-4">
          <div>
            <label className="text-xs font-semibold uppercase tracking-wider text-white block mb-1">
              Job Title Keywords <span className="text-[#ff453a]">* (Mandatory — Match Any / OR)</span>
            </label>
            <input
              type="text"
              value={keywords}
              onChange={e => setKeywords(e.target.value)}
              placeholder="e.g. Software Engineer, Full Stack, Backend, Data Engineer"
              className="w-full bg-[#2c2c2e] border border-[#3a3a3c] rounded-lg px-3 py-2 text-sm text-white focus:outline-none focus:border-[#0a84ff]"
            />
            <p className="text-[11px] text-[#8e8e93] mt-1">Separate keywords by commas. A job matches if its title includes ANY of these terms.</p>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div>
              <label className="text-xs font-semibold uppercase tracking-wider text-[#8e8e93] block mb-1">
                Exclude Keywords (Negative Filter)
              </label>
              <input
                type="text"
                value={excludeKeywords}
                onChange={e => setExcludeKeywords(e.target.value)}
                placeholder="e.g. Senior, Staff, Principal, Intern, Director"
                className="w-full bg-[#2c2c2e] border border-[#3a3a3c] rounded-lg px-3 py-2 text-sm text-white focus:outline-none focus:border-[#0a84ff]"
              />
              <p className="text-[11px] text-[#8e8e93] mt-1">Jobs containing any of these terms in their title will be dropped.</p>
            </div>

            <div>
              <label className="text-xs font-semibold uppercase tracking-wider text-[#8e8e93] block mb-1">
                Tech Stack / Description Keywords
              </label>
              <input
                type="text"
                value={techStack}
                onChange={e => setTechStack(e.target.value)}
                placeholder="e.g. React, TypeScript, Python, AWS, Docker"
                className="w-full bg-[#2c2c2e] border border-[#3a3a3c] rounded-lg px-3 py-2 text-sm text-white focus:outline-none focus:border-[#0a84ff]"
              />
              <p className="text-[11px] text-[#8e8e93] mt-1">Checks the job description text for specific tools or skills.</p>
            </div>
          </div>
        </div>

        {/* Multi-Select Pills */}
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4 pt-2 border-t border-[#2c2c2e]">
          {/* Countries */}
          <div>
            <label className="text-xs font-semibold uppercase tracking-wider text-[#8e8e93] block mb-2">
              Country / Region Filter
            </label>
            <div className="flex flex-wrap gap-1.5">
              {['United States', 'Canada', 'United Kingdom', 'India', 'Remote Worldwide'].map(c => {
                const active = selectedCountries.includes(c);
                return (
                  <button
                    key={c}
                    type="button"
                    onClick={() => toggleArrayItem(selectedCountries, setSelectedCountries, c)}
                    className={`px-2.5 py-1 text-xs rounded-lg border transition-colors ${
                      active
                        ? 'bg-[#30d158]/20 border-[#30d158] text-[#30d158] font-bold'
                        : 'bg-[#2c2c2e] border-[#3a3a3c] text-[#8e8e93] hover:text-white'
                    }`}
                  >
                    {active ? '✓ ' : ''}{c}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Departments */}
          <div>
            <label className="text-xs font-semibold uppercase tracking-wider text-[#8e8e93] block mb-2">
              Department / Category
            </label>
            <div className="flex flex-wrap gap-1.5">
              {['Engineering', 'Data & Analytics', 'Product', 'Design', 'Operations'].map(d => {
                const active = selectedDepartments.includes(d);
                return (
                  <button
                    key={d}
                    type="button"
                    onClick={() => toggleArrayItem(selectedDepartments, setSelectedDepartments, d)}
                    className={`px-2.5 py-1 text-xs rounded-lg border transition-colors ${
                      active
                        ? 'bg-[#0a84ff]/20 border-[#0a84ff] text-[#0a84ff] font-bold'
                        : 'bg-[#2c2c2e] border-[#3a3a3c] text-[#8e8e93] hover:text-white'
                    }`}
                  >
                    {active ? '✓ ' : ''}{d}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Employment Type */}
          <div>
            <label className="text-xs font-semibold uppercase tracking-wider text-[#8e8e93] block mb-2">
              Employment Type
            </label>
            <div className="flex flex-wrap gap-1.5">
              {['Full-Time', 'Contract', 'Internship', 'Part-Time'].map(e => {
                const active = selectedEmployment.includes(e);
                return (
                  <button
                    key={e}
                    type="button"
                    onClick={() => toggleArrayItem(selectedEmployment, setSelectedEmployment, e)}
                    className={`px-2.5 py-1 text-xs rounded-lg border transition-colors ${
                      active
                        ? 'bg-[#5ac8fa]/20 border-[#5ac8fa] text-[#5ac8fa] font-bold'
                        : 'bg-[#2c2c2e] border-[#3a3a3c] text-[#8e8e93] hover:text-white'
                    }`}
                  >
                    {active ? '✓ ' : ''}{e}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Seniority */}
          <div>
            <label className="text-xs font-semibold uppercase tracking-wider text-[#8e8e93] block mb-2">
              Seniority Level
            </label>
            <div className="flex flex-wrap gap-1.5">
              {['Entry / Junior', 'Mid-Level', 'Senior', 'Lead / Principal'].map(s => {
                const active = selectedSeniority.includes(s);
                return (
                  <button
                    key={s}
                    type="button"
                    onClick={() => toggleArrayItem(selectedSeniority, setSelectedSeniority, s)}
                    className={`px-2.5 py-1 text-xs rounded-lg border transition-colors ${
                      active
                        ? 'bg-[#bf5af2]/20 border-[#bf5af2] text-[#bf5af2] font-bold'
                        : 'bg-[#2c2c2e] border-[#3a3a3c] text-[#8e8e93] hover:text-white'
                    }`}
                  >
                    {active ? '✓ ' : ''}{s}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Visa Sponsorship & Clearance */}
          <div>
            <label className="text-xs font-semibold uppercase tracking-wider text-[#8e8e93] block mb-2">
              Visa Sponsorship & Clearance
            </label>
            <div className="flex flex-wrap gap-1.5">
              {[
                { id: 'any', label: 'Any Status' },
                { id: 'sponsorship_friendly', label: 'Sponsorship Friendly' },
                { id: 'no_clearance_required', label: 'No Clearance Required' }
              ].map(opt => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => setVisaStatus(opt.id as any)}
                  className={`px-2.5 py-1 text-xs rounded-lg border transition-colors ${
                    visaStatus === opt.id
                      ? 'bg-[#ff9f0a]/20 border-[#ff9f0a] text-[#ff9f0a] font-bold'
                      : 'bg-[#2c2c2e] border-[#3a3a3c] text-[#8e8e93] hover:text-white'
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>
        </div>

        {/* Max Companies Limit (Optional) */}
        <div className="pt-2 border-t border-[#2c2c2e] flex items-center justify-between">
          <div className="flex items-center gap-2">
            <span className="text-xs text-[#8e8e93]">Scan Limit:</span>
            <input
              type="number"
              min="0"
              max="10000"
              value={maxCompanies}
              onChange={e => setMaxCompanies(Number(e.target.value))}
              placeholder="0 (All)"
              className="w-24 bg-[#2c2c2e] border border-[#3a3a3c] rounded px-2 py-1 text-white text-xs font-mono"
            />
            <span className="text-[11px] text-[#8e8e93]">(0 = All ~10,000 seeded companies)</span>
          </div>
        </div>
      </div>

      {/* Results Section */}
      <div className="bg-[#1c1c1e] border border-[#2c2c2e] rounded-xl p-5 shadow-lg space-y-4">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-3 border-b border-[#2c2c2e] pb-3">
          <div className="flex items-center gap-3">
            <h3 className="text-sm font-bold text-white uppercase tracking-wider">
              Scraped Jobs ({filteredJobs.length} matched)
            </h3>
            <input
              type="text"
              value={searchTerm}
              onChange={e => setSearchTerm(e.target.value)}
              placeholder="Filter results..."
              className="bg-[#2c2c2e] border border-[#3a3a3c] rounded-lg px-2.5 py-1 text-xs text-white placeholder-[#8e8e93] focus:outline-none focus:border-[#0a84ff]"
            />
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={jobs.length === 0}
              onClick={() => handleDownload('csv')}
              className="bg-[#2c2c2e] hover:bg-[#3a3a3c] disabled:opacity-50 text-white border border-[#3a3a3c] px-3 py-1.5 text-xs font-semibold rounded-lg transition-colors flex items-center gap-1.5"
            >
              <span>⬇</span> Download CSV
            </button>
            <button
              type="button"
              disabled={jobs.length === 0}
              onClick={() => handleDownload('json')}
              className="bg-[#2c2c2e] hover:bg-[#3a3a3c] disabled:opacity-50 text-white border border-[#3a3a3c] px-3 py-1.5 text-xs font-semibold rounded-lg transition-colors flex items-center gap-1.5"
            >
              <span>⬇</span> Download JSON
            </button>
          </div>
        </div>

        {/* Jobs Table */}
        <div className="overflow-x-auto">
          {filteredJobs.length === 0 ? (
            <div className="text-center py-12 text-[#8e8e93] text-sm">
              {progress.status === 'running'
                ? 'Scanning in progress... Matching jobs will appear here.'
                : 'No scraped jobs yet. Configure your filters and click "Start Scraper" above.'}
            </div>
          ) : (
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-[#2c2c2e] text-[#8e8e93] uppercase font-mono">
                  <th className="py-2.5 px-3">Title</th>
                  <th className="py-2.5 px-3">Company</th>
                  <th className="py-2.5 px-3">ATS</th>
                  <th className="py-2.5 px-3">Location</th>
                  <th className="py-2.5 px-3">Seniority</th>
                  <th className="py-2.5 px-3">Department</th>
                  <th className="py-2.5 px-3">Updated</th>
                  <th className="py-2.5 px-3 text-right">Links</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#2c2c2e]/60 font-sans">
                {filteredJobs.slice(0, 100).map(job => (
                  <tr key={job.id} className="hover:bg-[#2c2c2e]/40 transition-colors">
                    <td className="py-2.5 px-3 font-semibold text-white max-w-[240px] truncate" title={job.title}>
                      {job.title}
                    </td>
                    <td className="py-2.5 px-3 text-[#d1d1d6] font-medium">{job.companyName}</td>
                    <td className="py-2.5 px-3">
                      <span
                        className={`px-2 py-0.5 rounded text-[10px] font-bold uppercase ${
                          job.ats === 'greenhouse'
                            ? 'bg-[#30d158]/15 text-[#30d158] border border-[#30d158]/30'
                            : 'bg-[#0a84ff]/15 text-[#0a84ff] border border-[#0a84ff]/30'
                        }`}
                      >
                        {job.ats}
                      </span>
                    </td>
                    <td className="py-2.5 px-3 text-[#8e8e93] max-w-[160px] truncate" title={job.location}>
                      {job.isRemote ? '🌐 Remote' : job.location || 'Not specified'}
                    </td>
                    <td className="py-2.5 px-3 text-[#d1d1d6]">{job.seniority || 'Mid-Level'}</td>
                    <td className="py-2.5 px-3 text-[#8e8e93] max-w-[140px] truncate" title={job.department}>
                      {job.department || '—'}
                    </td>
                    <td className="py-2.5 px-3 font-mono text-[#8e8e93] whitespace-nowrap">
                      {job.updatedAt ? new Date(job.updatedAt).toLocaleDateString() : '—'}
                    </td>
                    <td className="py-2.5 px-3 text-right whitespace-nowrap space-x-2">
                      <a
                        href={job.jobUrl}
                        target="_blank"
                        rel="noreferrer"
                        className="text-[#0a84ff] hover:underline font-semibold"
                      >
                        Job
                      </a>
                      <a
                        href={job.applyUrl}
                        target="_blank"
                        rel="noreferrer"
                        className="text-[#30d158] hover:underline font-semibold"
                      >
                        Apply
                      </a>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {filteredJobs.length > 100 && (
            <p className="text-center text-xs text-[#8e8e93] mt-3">
              Showing first 100 of {filteredJobs.length} jobs. Download CSV or JSON to view all.
            </p>
          )}
        </div>
      </div>
    </div>
  );
};
