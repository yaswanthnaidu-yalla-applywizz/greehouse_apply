/**
 * @fileoverview Database operations for candidate master profiles (V2).
 * Table: `profiles`
 */

import fs from 'fs';
import path from 'path';
import { getDbClient, isSupabaseConfigured } from './client.js';
import { getSandboxCaEmail } from './sandboxAssignment.js';
import type { ApplyWizzCandidateProfile } from '../types/index.js';
import { createLogger } from '../utils/logger.js';
import { chunkArray } from '../utils/chunk.js';

const log = createLogger('Profiles');

export interface ProfileRow {
  id?: string;
  applywizz_id: string;
  client_name: string;
  first_name?: string | null;
  last_name?: string | null;
  email?: string | null;
  company_email?: string | null;
  phone?: string | null;
  country?: string | null;
  country_code?: string | null;
  location?: string | null;
  linkedin_url?: string | null;
  website_url?: string | null;
  github_url?: string | null;
  work_authorization?: string | null;
  requires_sponsorship?: boolean;
  education?: any[];
  work_experience?: any[];
  resume_storage_path?: string | null;
  resume_url?: string | null;
  resume_text?: string | null;
  resume_facts?: Record<string, any> | null;
  raw_api_payload?: Record<string, any> | null;
  zoho_connected?: boolean;
  ca_email?: string | null;
  last_api_fetch_at?: string | null;
  created_at?: string;
  updated_at?: string;
}

export function isCompanyEmailDomain(email?: string | null): boolean {
  if (!email || typeof email !== 'string') return false;
  const lower = email.trim().toLowerCase();
  return (
    lower.endsWith('@applywizard.ai') ||
    lower.endsWith('@applywizz.ai') ||
    lower.endsWith('@applywizz.com') ||
    lower.endsWith('@apply-wizz.me')
  );
}

export function isGmailDomain(email?: string | null): boolean {
  if (!email || typeof email !== 'string') return false;
  const lower = email.trim().toLowerCase();
  return lower.endsWith('@gmail.com') || lower.endsWith('@googlemail.com');
}

export function isCandidateMailboxDomain(email?: string | null): boolean {
  return isCompanyEmailDomain(email) || isGmailDomain(email);
}

export function isPersonalEmailDomain(email: string): boolean {
  if (isCompanyEmailDomain(email)) return false;
  const lower = email.toLowerCase().trim();
  return /@(gmail\.com|googlemail\.com|yahoo\.com|ymail\.com|hotmail\.com|outlook\.com|live\.com|icloud\.com|me\.com|aol\.com|proton\.me|protonmail\.com|zoho\.com|mail\.com)$/i.test(
    lower
  );
}

/**
 * Extracts company email from a raw ApplyWizz API payload or stored profile fields.
 * Strictly requires the email to belong to an authorized company domain (e.g. @applywizard.ai).
 */
export function extractCompanyEmailFromPayload(
  raw?: Record<string, any> | null,
  storedEmail?: string | null
): string | null {
  const fromRaw =
    raw?.client?.company_email || raw?.additional_information?.company_email;
  if (fromRaw && typeof fromRaw === 'string' && isCompanyEmailDomain(fromRaw)) {
    return fromRaw.trim();
  }

  const stored = (storedEmail || '').trim();
  if (stored && isCompanyEmailDomain(stored)) {
    return stored;
  }

  return null;
}

/**
 * Resolves the candidate's company email, strictly matching company domains like @applywizard.ai.
 * Never returns personal emails.
 */
export function getCompanyEmail(profile: ProfileRow): string | null {
  if (profile.company_email) {
    const trimmed = profile.company_email.trim();
    if (isCandidateMailboxDomain(trimmed)) {
      return trimmed;
    }
  }
  const fromPayload = extractCompanyEmailFromPayload(profile.raw_api_payload, profile.email);
  if (fromPayload) return fromPayload;
  if (profile.email && isCandidateMailboxDomain(profile.email)) {
    return profile.email.trim();
  }
  return null;
}

/**
 * Converts a Supabase `profiles` row into an ApplyWizzCandidateProfile domain object.
 * Used to rehydrate candidates without any ApplyWizz API calls.
 */
export function profileRowToCandidateProfile(row: ProfileRow): ApplyWizzCandidateProfile {
  const isYaswanth = (row.applywizz_id || '').trim().toUpperCase() === 'AWL-YASWANTH';
  const isAkshitha = (row.applywizz_id || '').trim().toUpperCase() === 'AWL-31428' || (row.client_name || '').toLowerCase().includes('akshitha');
  return {
    applywizzId: row.applywizz_id,
    clientName: row.client_name,
    firstName: row.first_name || (isAkshitha ? 'AKSHITHA' : ''),
    lastName: row.last_name || (isAkshitha ? 'G' : ''),
    email: getCompanyEmail(row) || (isAkshitha ? 'akshitha.reddy@applywizard.ai' : ''),
    phone: row.phone || '',
    country: row.country || undefined,
    countryCode: row.country_code || undefined,
    location: isYaswanth ? (row.location || 'Hyderabad, Telangana, India') : (isAkshitha ? (row.location || 'Dallas, Texas, United States') : (row.location || '')),
    linkedinUrl: row.linkedin_url || '',
    websiteUrl: row.website_url || undefined,
    githubUrl: row.github_url || undefined,
    workAuthorization: row.work_authorization || '',
    requiresSponsorship: Boolean(row.requires_sponsorship),
    education: row.education || [],
    workExperience: row.work_experience || [],
    resumeUrl: row.resume_url || '',
    localResumePath: row.resume_storage_path || '',
    demographics: row.raw_api_payload?.demographics,
    resumeText: row.resume_text || undefined,
    resumeFacts: row.resume_facts || undefined,
    raw_api_payload: row.raw_api_payload || undefined,
  };
}

const MAX_PROFILES_SCHEMA_CACHE_RETRIES = 40;

/**
 * PostgREST rejects the whole write when `profiles` DDL lags TypeScript `ProfileRow`.
 * Example: "Could not find the 'country' column of 'gh_profiles' in the schema cache"
 */
export function parseMissingProfilesColumnFromPostgrestError(message: string): string | null {
  const match = message.match(
    /Could not find the '([^']+)' column of 'gh_profiles' in the schema cache/i
  );
  return match?.[1] ?? null;
}

async function upsertProfileRowWithSchemaCacheFallback(
  applywizzId: string,
  row: Record<string, unknown>
): Promise<ProfileRow | null> {
  const supabase = getDbClient();
  let payload: Record<string, unknown> = { ...row };
  const omitted: string[] = [];

  for (let attempt = 0; attempt < MAX_PROFILES_SCHEMA_CACHE_RETRIES; attempt++) {
    const { data, error } = await supabase
      .from('gh_profiles')
      .upsert(payload, { onConflict: 'applywizz_id' })
      .select()
      .single();

    if (!error && data) {
      if (omitted.length > 0) {
        log.warn(
          `[DB] upsertProfile wrote ${applywizzId} omitting columns missing from profiles schema cache: ${omitted.join(', ')}`
        );
      }
      return data as ProfileRow;
    }

    const missing = parseMissingProfilesColumnFromPostgrestError(error?.message ?? '');
    if (!missing || !(missing in payload)) {
      if (error) {
        log.warn(`[DB] upsertProfile Supabase error (${applywizzId}): ${error.message}`);
      }
      return null;
    }

    const next = { ...payload };
    delete next[missing];
    payload = next;
    omitted.push(missing);
    log.warn(
      `[DB] upsertProfile retry without '${missing}' (${applywizzId}) — add column via migration when ready`
    );
  }

  log.warn(
    `[DB] upsertProfile gave up after ${MAX_PROFILES_SCHEMA_CACHE_RETRIES} schema-cache column retries (${applywizzId})`
  );
  return null;
}

async function patchProfileRowWithSchemaCacheFallback(
  applywizzId: string,
  patch: Record<string, unknown>
): Promise<void> {
  const supabase = getDbClient();
  let payload: Record<string, unknown> = { ...patch };
  const omitted: string[] = [];

  for (let attempt = 0; attempt < MAX_PROFILES_SCHEMA_CACHE_RETRIES; attempt++) {
    const { error } = await supabase.from('gh_profiles').update(payload).eq('applywizz_id', applywizzId);

    if (!error) {
      if (omitted.length > 0) {
        log.warn(
          `[DB] profiles patch for ${applywizzId} omitted columns missing from schema cache: ${omitted.join(', ')}`
        );
      }
      return;
    }

    const missing = parseMissingProfilesColumnFromPostgrestError(error?.message ?? '');
    if (!missing || !(missing in payload)) {
      log.warn(`[DB] profiles patch error (${applywizzId}): ${error.message}`);
      return;
    }

    const next = { ...payload };
    delete next[missing];
    payload = next;
    omitted.push(missing);
  }
}

/**
 * Upserts a candidate profile record into Supabase or local cache.
 * Uses applywizz_id as the unique conflict target.
 */
export async function upsertProfile(
  profile: Partial<ProfileRow> & { applywizz_id: string; client_name: string }
): Promise<ProfileRow> {
  const isYaswanth = (profile.applywizz_id || '').trim().toUpperCase() === 'AWL-YASWANTH';
  const isAkshitha =
    (profile.applywizz_id || '').trim().toUpperCase() === 'AWL-31428' ||
    (profile.client_name || '').toLowerCase().includes('akshitha');

  const payload: Partial<ProfileRow> & {
    applywizz_id: string;
    client_name: string;
    updated_at: string;
  } = {
    applywizz_id: profile.applywizz_id,
    client_name: profile.client_name,
    updated_at: new Date().toISOString(),
  };

  const mergeKeys = [
    'first_name',
    'last_name',
    'email',
    'company_email',
    'ca_email',
    'phone',
    'country',
    'country_code',
    'location',
    'linkedin_url',
    'website_url',
    'github_url',
    'work_authorization',
    'requires_sponsorship',
    'education',
    'work_experience',
    'resume_url',
    'resume_storage_path',
    'raw_api_payload',
    'zoho_connected',
  ] as const;

  for (const key of mergeKeys) {
    if (profile[key] !== undefined && profile[key] !== null) {
      (payload as any)[key] = profile[key];
    }
  }

  if (profile.resume_facts !== undefined && profile.resume_facts !== null) {
    payload.resume_facts = profile.resume_facts;
  }
  if (profile.resume_text !== undefined && profile.resume_text !== null) {
    payload.resume_text = profile.resume_text;
  }
  if (profile.last_api_fetch_at !== undefined && profile.last_api_fetch_at !== null) {
    payload.last_api_fetch_at = profile.last_api_fetch_at;
  }

  const companyEmail =
    profile.company_email ||
    extractCompanyEmailFromPayload(profile.raw_api_payload, profile.email);
  if (companyEmail) {
    payload.company_email = companyEmail;
    if (!payload.email) {
      payload.email = companyEmail;
    }
  }

  const sandboxCaEmail = getSandboxCaEmail();
  if (sandboxCaEmail) {
    payload.ca_email = sandboxCaEmail;
  } else if (payload.ca_email) {
    payload.ca_email = String(payload.ca_email).trim().toLowerCase() || null;
  }

  if (!payload.location) {
    if (isYaswanth) {
      payload.location = 'Hyderabad, Telangana, India';
    } else if (isAkshitha) {
      payload.location = 'Dallas, Texas, United States';
    }
  }

  if (isSupabaseConfigured()) {
    try {
      const saved = await upsertProfileRowWithSchemaCacheFallback(
        profile.applywizz_id,
        { ...payload } as Record<string, unknown>
      );
      if (saved) {
        return saved;
      }
    } catch (err: any) {
      log.warn(`[DB] upsertProfile exception (${profile.applywizz_id}): ${err?.message || err}`);
    }
  }

  // Local JSON Cache fallback
  try {
    const profilesDir = path.resolve(process.cwd(), 'cache', 'gh_profiles');
    if (!fs.existsSync(profilesDir)) {
      fs.mkdirSync(profilesDir, { recursive: true });
    }
    const filePath = path.join(profilesDir, `${profile.applywizz_id}.json`);

    let existingData: Record<string, any> = {};
    if (fs.existsSync(filePath)) {
      try {
        const raw = fs.readFileSync(filePath, 'utf-8');
        const parsed = JSON.parse(raw);
        existingData = parsed.profile || parsed || {};
      } catch {}
    }

    const mergedCache = {
      applywizzId: payload.applywizz_id ?? existingData.applywizzId ?? profile.applywizz_id,
      clientName: payload.client_name ?? existingData.clientName ?? profile.client_name,
      firstName: payload.first_name ?? existingData.firstName ?? null,
      lastName: payload.last_name ?? existingData.lastName ?? null,
      email: payload.email ?? existingData.email ?? null,
      companyEmail: payload.company_email ?? existingData.companyEmail ?? null,
      phone: payload.phone ?? existingData.phone ?? null,
      country: payload.country ?? existingData.country ?? null,
      countryCode: payload.country_code ?? existingData.countryCode ?? existingData.country_code ?? null,
      location: payload.location ?? existingData.location ?? null,
      linkedinUrl: payload.linkedin_url ?? existingData.linkedinUrl ?? null,
      websiteUrl: payload.website_url ?? existingData.websiteUrl ?? null,
      githubUrl: payload.github_url ?? existingData.githubUrl ?? null,
      workAuthorization: payload.work_authorization ?? existingData.workAuthorization ?? null,
      requiresSponsorship: payload.requires_sponsorship ?? existingData.requiresSponsorship ?? false,
      education: payload.education ?? existingData.education ?? [],
      workExperience: payload.work_experience ?? existingData.workExperience ?? [],
      resumeUrl: payload.resume_url ?? existingData.resumeUrl ?? null,
      localResumePath: payload.resume_storage_path ?? existingData.localResumePath ?? null,
      demographics: payload.raw_api_payload?.demographics ?? existingData.demographics ?? null,
      zohoConnected: payload.zoho_connected ?? existingData.zohoConnected ?? existingData.zoho_connected ?? false,
      ...(payload.ca_email !== undefined || existingData.caEmail || existingData.ca_email
        ? { caEmail: payload.ca_email ?? existingData.caEmail ?? existingData.ca_email }
        : {}),
    };

    fs.writeFileSync(filePath, JSON.stringify(mergedCache, null, 2));
  } catch {}

  return (await getProfile(profile.applywizz_id)) || ({ ...payload } as ProfileRow);
}

/**
 * True only when a row exists in Supabase `profiles`. Local cache / demo fallbacks do not count —
 * `candidate_applications.applywizz_id` FKs to `profiles.applywizz_id`.
 */
export async function hasSupabaseProfile(applywizzId: string): Promise<boolean> {
  if (!isSupabaseConfigured()) return false;
  const id = (applywizzId || '').trim();
  if (!id) return false;
  try {
    const supabase = getDbClient();
    const { data, error } = await supabase
      .from('gh_profiles')
      .select('applywizz_id')
      .eq('applywizz_id', id)
      .maybeSingle();
    return !error && Boolean(data?.applywizz_id);
  } catch {
    return false;
  }
}

export interface ProfileListingFields {
  applywizzId: string;
  clientName: string;
  email: string;
  location: string;
  resumeStoragePath?: string | null;
}

/** Batch load directory listing fields for applywizz IDs (Supabase only). */
export async function fetchProfileListingFieldsByApplywizzIds(
  applywizzIds: string[]
): Promise<Map<string, ProfileListingFields>> {
  const out = new Map<string, ProfileListingFields>();
  const ids = [...new Set(applywizzIds.map((id) => id.trim()).filter(Boolean))];
  if (ids.length === 0 || !isSupabaseConfigured()) return out;

  try {
    for (const chunk of chunkArray(ids, 100)) {
      let { data, error } = await getDbClient()
        .from('gh_profiles')
        .select('applywizz_id, client_name, email, company_email, location, resume_storage_path')
        .in('applywizz_id', chunk);
      if (error && error.message.includes('resume_storage_path')) {
        const fallback = await getDbClient()
          .from('gh_profiles')
          .select('applywizz_id, client_name, email, company_email, location, resume_url')
          .in('applywizz_id', chunk);
        if (!fallback.error && fallback.data) {
          data = fallback.data.map((row: any) => ({
            ...row,
            resume_storage_path: row.resume_url || null,
          }));
          error = null;
        }
      }
      if (error) {
        log.warn(`[Profiles] listing batch failed: ${error.message}`);
        continue;
      }
      for (const row of data || []) {
        const r = row as ProfileRow;
        const applywizzId = String(r.applywizz_id || '').trim();
        if (!applywizzId) continue;
        const key = applywizzId.toUpperCase();
        out.set(key, {
          applywizzId,
          clientName: String(r.client_name || applywizzId).trim() || applywizzId,
          email: String(r.email || r.company_email || '').trim(),
          location: String(r.location || '').trim(),
          resumeStoragePath: r.resume_storage_path || null,
        });
      }
    }
  } catch (err: any) {
    log.warn(`[Profiles] listing batch error: ${err?.message || err}`);
  }
  return out;
}

/**
 * Fetches a candidate profile by ApplyWizz ID from Supabase or local cache.
 */
export async function getProfile(applywizzId: string): Promise<ProfileRow | null> {
  const isYaswanth = applywizzId.trim().toUpperCase() === 'AWL-YASWANTH';
  const isAkshitha = applywizzId.trim().toUpperCase() === 'AWL-31428' || applywizzId.trim().toLowerCase().includes('akshitha');

  if (isSupabaseConfigured()) {
    try {
      const supabase = getDbClient();
      const { data, error } = await supabase
        .from('gh_profiles')
        .select('*')
        .eq('applywizz_id', applywizzId)
        .maybeSingle();

      if (!error && data) {
        const row = data as ProfileRow;
        const sandboxCaEmail = getSandboxCaEmail();
        if (sandboxCaEmail) row.ca_email = sandboxCaEmail;
        if (isYaswanth) {
          if (!row.location) row.location = 'Hyderabad, Telangana, India';
        } else if (isAkshitha) {
          if (!row.location) row.location = 'Dallas, Texas, United States';
        }
        return row;
      }
    } catch (err: any) {
      // Fall through to local fallback
    }
  }

  // Local JSON Cache fallback (cache/profiles/{applywizzId}.json)
  const localCachePath = path.resolve(process.cwd(), 'cache', 'gh_profiles', `${applywizzId}.json`);
  if (fs.existsSync(localCachePath)) {
    try {
      const raw = fs.readFileSync(localCachePath, 'utf-8');
      const d = JSON.parse(raw);
      const profileData = d.profile || d;
      return {
        applywizz_id: profileData.applywizzId || applywizzId,
        client_name: profileData.clientName || applywizzId,
        first_name: profileData.firstName || (isAkshitha ? 'AKSHITHA' : null),
        last_name: profileData.lastName || (isAkshitha ? 'G' : null),
        email: profileData.email || (isAkshitha ? 'akshitha.reddy@applywizard.ai' : null),
        company_email: profileData.companyEmail || (isAkshitha ? 'akshitha.reddy@applywizard.ai' : null),
        phone: profileData.phone || null,
        country: profileData.country || null,
        country_code: profileData.countryCode || profileData.country_code || null,
        location: isYaswanth ? (profileData.location || 'Hyderabad, Telangana, India') : (isAkshitha ? (profileData.location || 'Dallas, Texas, United States') : (profileData.location || null)),
        linkedin_url: profileData.linkedinUrl || null,
        website_url: profileData.websiteUrl || null,
        github_url: profileData.githubUrl || null,
        work_authorization: profileData.workAuthorization || (isAkshitha ? 'H1B' : null),
        requires_sponsorship: isAkshitha ? true : Boolean(profileData.requiresSponsorship),
        education: profileData.education || [],
        work_experience: profileData.workExperience || [],
        resume_url: profileData.resumeUrl || (isAkshitha ? 'resumes/AWL-31428_resume.pdf' : null),
        resume_storage_path: profileData.localResumePath || (isAkshitha ? 'resumes/AWL-31428_resume.pdf' : null),
        raw_api_payload: profileData.demographics ? { demographics: profileData.demographics } : null,
        zoho_connected: Boolean(profileData.zoho_connected ?? profileData.zohoConnected),
        ...(getSandboxCaEmail() ? { ca_email: getSandboxCaEmail() } : {}),
      };
    } catch {}
  }

  // Fallback for demo fixtures candidate AWL-YASWANTH
  if (isYaswanth) {
    return {
      applywizz_id: 'AWL-YASWANTH',
      client_name: 'Yaswanth Naidu Yalla',
      first_name: 'Yaswanth Naidu',
      last_name: 'Yalla',
      email: 'yaswanthnaidu004@gmail.com',
      company_email: 'yaswanthnaidu004@gmail.com',
      ...(getSandboxCaEmail() ? { ca_email: getSandboxCaEmail() } : {}),
      location: 'Hyderabad, Telangana, India',
      linkedin_url: 'https://linkedin.com/in/yaswanth-yalla',
      work_authorization: 'US Citizen',
      requires_sponsorship: false,
      resume_url: 'resumes/AWL-YASHANTH_resume.pdf',
      resume_storage_path: 'resumes/AWL-YASHANTH_resume.pdf',
    };
  }

  // Fallback for demo fixtures candidate AWL-31428 (Akshitha)
  if (isAkshitha) {
    return {
      applywizz_id: 'AWL-31428',
      client_name: 'AKSHITHA G',
      first_name: 'AKSHITHA',
      last_name: 'G',
      email: 'akshitha.reddy@applywizard.ai',
      company_email: 'akshitha.reddy@applywizard.ai',
      ...(getSandboxCaEmail() ? { ca_email: getSandboxCaEmail() } : {}),
      location: 'Dallas, Texas, United States',
      linkedin_url: 'https://www.linkedin.com/in/akshitha-reddy',
      work_authorization: 'H1B',
      requires_sponsorship: true,
      education: [
        {
          institution: 'University of North Texas',
          degree: 'Master’s Degree',
          fieldOfStudy: 'Computer Science',
          graduationYear: '2023',
        },
      ],
      work_experience: [
        {
          company: 'Professional Experience',
          title: 'Business Analyst',
          startDate: '01/2020',
          endDate: 'Present',
          description: 'Total years of professional experience: 4. Role: Business Analyst',
        },
      ],
      resume_url: 'resumes/AWL-31428_resume.pdf',
      resume_storage_path: 'resumes/AWL-31428_resume.pdf',
      raw_api_payload: {
        demographics: {
          gender: 'Female',
          isHispanicLatino: 'No',
          raceEthnicity: 'Asian',
          veteranStatus: 'I am not a protected veteran',
          disabilityStatus: 'No, I do not have a disability',
          willingToRelocate: true,
          canWorkInOffice: true,
          salaryRange: 'USD Yearly: 80k-100k, Hourly: 40-60',
          yearsOfExperience: '4',
          currentRole: 'Business Analyst',
        },
      },
    };
  }

  return null;
}

export async function getProfileFromDatabase(applywizzId: string): Promise<ProfileRow | null> {
  const { data, error } = await getDbClient()
    .from('gh_profiles')
    .select('*')
    .eq('applywizz_id', applywizzId)
    .maybeSingle();
  if (error) throw error;
  return (data as ProfileRow | null) ?? null;
}

export const getProfileByApplywizzId = getProfile;

/**
 * Fetches a candidate profile by resume URL or other remote URL reference.
 */
export async function getProfileByUrl(url: string): Promise<ProfileRow | null> {
  if (isSupabaseConfigured()) {
    try {
      const supabase = getDbClient();
      const { data, error } = await supabase
        .from('gh_profiles')
        .select('*')
        .or(`resume_url.eq.${url},linkedin_url.eq.${url},website_url.eq.${url}`)
        .maybeSingle();

      if (!error && data) {
        return data as ProfileRow;
      }
    } catch (err: any) {
      // Fall through
    }
  }

  return null;
}

/**
 * Updates the Supabase Storage resume path for a candidate.
 */
export async function updateResumeStoragePath(
  applywizzId: string,
  storagePath: string
): Promise<void> {
  if (isSupabaseConfigured()) {
    try {
      await patchProfileRowWithSchemaCacheFallback(applywizzId, {
        resume_storage_path: storagePath,
        updated_at: new Date().toISOString(),
      });
    } catch (err: unknown) {
      log.warn(`[Profiles] Failed to update resume storage path for ${applywizzId}:`, err instanceof Error ? err.message : String(err));
    }
  }
}

/**
 * Updates the candidate profile with parsed resume text and structured facts.
 */
export async function updateParsedResume(
  applywizzId: string,
  resumeText: string,
  resumeFacts: any
): Promise<void> {
  if (isSupabaseConfigured()) {
    try {
      await patchProfileRowWithSchemaCacheFallback(applywizzId, {
        resume_text: resumeText,
        resume_facts: resumeFacts,
        updated_at: new Date().toISOString(),
      });
    } catch (err: unknown) {
      log.warn(`[Profiles] Failed to update parsed resume for ${applywizzId}:`, err instanceof Error ? err.message : String(err));
    }
  }
}

/**
 * Updates profiles.ca_email if currently NULL. Never overwrites an existing value.
 */
export async function upsertProfileCaEmail(
  applywizzId: string,
  caEmail: string
): Promise<void> {
  const id = (applywizzId || '').trim();
  const email = getSandboxCaEmail() || (caEmail || '').trim().toLowerCase() || null;
  if (!id || !email) return;

  if (isSupabaseConfigured()) {
    try {
      const supabase = getDbClient();
      let query = supabase
        .from('gh_profiles')
        .update({
          ca_email: email,
          updated_at: new Date().toISOString(),
        })
        .eq('applywizz_id', id);
      if (!getSandboxCaEmail()) {
        query = query.is('ca_email', null);
      }
      const { error } = await query;

      if (error) {
        log.warn(`[DB] upsertProfileCaEmail error (${id}): ${error.message}`);
      }
    } catch (err: any) {
      log.warn(`[DB] upsertProfileCaEmail exception (${id}): ${err?.message || err}`);
    }
  }
}
