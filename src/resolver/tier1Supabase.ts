/**
 * @fileoverview Tier 1 Answer Resolution: Supabase Profiles & Exact QA Bank Lookup.
 * Source Tag: 'supabase', resolvedByTier: 1
 */

import Fuse from 'fuse.js';
import { getProfile, type ProfileRow, getCompanyEmail } from '../db/profiles.js';
import { getAnswer } from '../db/qaBank.js';
import { generateFingerprint, normalizeText } from './fingerprint.js';
import type { ResolutionExecution, ResolvedField, ScannedField } from '../types/index.js';
import { matchChoiceOption } from '../utils/choiceOptions.js';
import { isPhoneNumberField } from './candidateEvidence.js';
import { formatLocationCityStateCountry } from '../submitter/formFiller.js';
import { classifyFieldIntent } from './fieldIntent.js';

const US_STATE_NAMES_BY_ABBREVIATION: Record<string, string> = {
  AL: 'Alabama', AK: 'Alaska', AZ: 'Arizona', AR: 'Arkansas', CA: 'California',
  CO: 'Colorado', CT: 'Connecticut', DE: 'Delaware', FL: 'Florida', GA: 'Georgia',
  HI: 'Hawaii', ID: 'Idaho', IL: 'Illinois', IN: 'Indiana', IA: 'Iowa',
  KS: 'Kansas', KY: 'Kentucky', LA: 'Louisiana', ME: 'Maine', MD: 'Maryland',
  MA: 'Massachusetts', MI: 'Michigan', MN: 'Minnesota', MS: 'Mississippi', MO: 'Missouri',
  MT: 'Montana', NE: 'Nebraska', NV: 'Nevada', NH: 'New Hampshire', NJ: 'New Jersey',
  NM: 'New Mexico', NY: 'New York', NC: 'North Carolina', ND: 'North Dakota', OH: 'Ohio',
  OK: 'Oklahoma', OR: 'Oregon', PA: 'Pennsylvania', RI: 'Rhode Island', SC: 'South Carolina',
  SD: 'South Dakota', TN: 'Tennessee', TX: 'Texas', UT: 'Utah', VT: 'Vermont',
  VA: 'Virginia', WA: 'Washington', WV: 'West Virginia', WI: 'Wisconsin', WY: 'Wyoming',
};

const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

/**
 * Matches target value to the closest matching option in dropdown or radio group.
 */
function matchBestOption(targetValue: string, options?: string[], _label = targetValue): string | null {
  if (!options || options.length === 0) {
    return targetValue;
  }

  // Special dial-code options can contain labels such as "+1 United States".
  if (/^\+?\d{1,3}$/.test(targetValue.trim())) {
    const cleanDigits = targetValue.replace(/\D/g, '');
    const matches = options.filter((option) => new RegExp(`(?:\\+|\\b)${cleanDigits}\\b`).test(option));
    if (matches.length === 1) return matches[0];
  }

  return matchChoiceOption(targetValue, options);
}

export function isCountryField(field: ScannedField): boolean {
  const normalizedLabel = normalizeText(field.label);
  const normalizedName = normalizeText(field.name);
  const normalizedId = normalizeText(field.fieldId);
  if (/\b(?:phone|dialing|calling|code)\b/.test(`${normalizedName} ${normalizedId}`)) {
    return false;
  }
  if (
    /^(?:do|does|did|are|is|will|would|can|could|have|has)\b/.test(normalizedLabel) &&
    !/\b(?:reside|based|located)\b/.test(normalizedLabel)
  ) {
    return false;
  }
  return (
    normalizedName === 'country' ||
    normalizedId === 'country' ||
    /^(?:(?:candidate|current|residential)\s+)?country(?:\s+of\s+(?:residence|residency))?$/.test(
      normalizedLabel
    ) ||
    /country(?:\s+region)?\s+(?:do\s+you\s+currently\s+reside|are\s+you\s+currently\s+based)/.test(
      normalizedLabel
    )
  );
}

function normalizeProfileUrl(value: string | null | undefined): string | null {
  const trimmed = typeof value === 'string' ? value.trim() : null;
  if (!trimmed) return null;
  if (/^(?:https?:\/\/(?:www\.)?)?(?:n\/?a|none|null|not applicable)$/i.test(trimmed)) {
    return null;
  }
  return /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
}

function findPayloadUrl(profile: ProfileRow, keys: string[]): string | null {
  if (!profile.raw_api_payload) return null;
  const entries = extractKeyValuePairsFromPayload(profile.raw_api_payload);
  for (const key of keys) {
    const normalizedKey = normalizeText(key);
    const entry = entries.find((item) => normalizeText(item.key) === normalizedKey);
    const value = entry ? normalizeProfileUrl(entry.value) : null;
    if (value) return value;
  }
  return null;
}

function getRecordDate(records: unknown[], keys: string[], recordIndex: number): string | null {
  const recordValue = records[recordIndex];
  if (!recordValue || typeof recordValue !== 'object') return null;
  const record = recordValue as Record<string, unknown>;
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string' || typeof value === 'number') {
      const trimmed = String(value).trim();
      if (trimmed) return trimmed;
    }
  }
  return null;
}

function extractEducationMonth(value: string): string | null {
  const namedMonth = MONTH_NAMES.find((month) => new RegExp(`\\b${month}\\b`, 'i').test(value));
  if (namedMonth) return namedMonth;

  const isoMonth = value.match(/^\d{4}[-/](\d{1,2})(?:[-/]\d{1,2})?(?:[T ].*)?$/);
  const slashMonth = value.match(/^(\d{1,2})\/\d{4}$/);
  const monthNumber = Number(isoMonth?.[1] ?? slashMonth?.[1]);
  return monthNumber >= 1 && monthNumber <= 12 ? MONTH_NAMES[monthNumber - 1] : null;
}

function extractEducationYear(value: string): string | null {
  return value.match(/\b\d{4}\b/)?.[0] ?? null;
}

export function getDateComponentContext(field: ScannedField): 'education' | 'employment' | null {
  const section = field.metadata?.section?.toLowerCase() ?? '';
  if (/education|academic|school|university/.test(section)) return 'education';
  if (/employment|work experience|experience|professional/.test(section)) return 'employment';
  return null;
}

export function isDateComponentField(field: ScannedField): boolean {
  return /\b(?:month|year)\b/i.test(field.label) && /\b(?:start|end|graduation|from|to)\b/i.test(field.label);
}

export function resolveContextualDateComponent(field: ScannedField, profile: ProfileRow): string | null {
  const label = field.label.toLowerCase();
  if (!isDateComponentField(field)) return null;
  const context = getDateComponentContext(field);
  if (!context) return null;
  const records = context === 'education'
    ? (Array.isArray(profile.education) ? profile.education : [])
    : (Array.isArray(profile.work_experience) ? profile.work_experience : []);
  const isStart = /\bstart\b/i.test(label);
  const isEnd = /\bend\b/i.test(label);
  const dateKeys = isStart
    ? ['startDate', 'start_date', 'start']
    : isEnd
      ? ['endDate', 'end_date', 'end', ...(context === 'education' ? ['graduationDate', 'graduation_date'] : [])]
      : ['graduationDate', 'graduation_date', 'endDate', 'end_date', 'graduationYear', 'graduation_year'];
  const fieldIdentity = `${field.fieldId} ${field.name}`;
  const recordIndex = fieldIdentity.match(/(?:--|\[)(\d+)(?:\]|\b)/)?.[1];
  const index = recordIndex === undefined ? (records.length === 1 ? 0 : -1) : Number(recordIndex);
  if (index < 0) return null;
  const dateValue = getRecordDate(records, dateKeys, index);
  if (!dateValue) return null;

  const month = extractEducationMonth(dateValue);
  const year = extractEducationYear(dateValue);
  const wantsMonth = /\bmonth\b/i.test(label);
  const wantsYear = /\byear\b/i.test(label);
  if (field.type === 'select' || field.type === 'radio') {
    if (wantsMonth) {
      return month
        ? (field.optionsComplete === false ? month : matchChoiceOption(month, field.options))
        : null;
    }
    if (wantsYear) {
      return year
        ? (field.optionsComplete === false ? year : matchChoiceOption(year, field.options))
        : null;
    }
    return (
      (month ? matchChoiceOption(month, field.options) : null) ||
      (year ? matchChoiceOption(year, field.options) : null)
    );
  }
  if (wantsMonth) return month;
  if (wantsYear) return year;
  return null;
}

function extractStateValue(value: string): string {
  const components = value.split(',').map((part) => part.trim()).filter(Boolean);
  const fullState = [...components].reverse().find((part) =>
    Object.values(US_STATE_NAMES_BY_ABBREVIATION).some(
      (name) => name.toLowerCase() === part.toLowerCase()
    )
  );
  if (fullState) return fullState;

  const abbreviation = [...components].reverse().find((part) =>
    /^[A-Za-z]{2}$/.test(part) && Boolean(US_STATE_NAMES_BY_ABBREVIATION[part.toUpperCase()])
  );
  if (abbreviation) {
    return US_STATE_NAMES_BY_ABBREVIATION[abbreviation.toUpperCase()];
  }
  return value;
}

function getDegreeSubjects(label: string): string[] {
  if (!/\b(?:degree|masters?|master|bachelors?|bachelor|phd|doctorate)\b/i.test(label)) return [];
  const inMatch = /\bin\s+/i.exec(label);
  if (!inMatch) return [];
  const subjectPart = label.substring(inMatch.index + inMatch[0].length).trim();
  if (!subjectPart) return [];
  // Strip trailing phrases like 'or related field', 'or related', 'or equivalent'
  const cleaned = subjectPart
    .replace(/\b(?:or|and)?\s*(?:related|equivalent)(?:\s+(?:field|degree|area|discipline))?$/i, '')
    .trim();
  // Split on commas, 'or', 'and', '/'
  const rawTokens = cleaned
    .split(/,|\/|\b(?:or|and)\b/i)
    .map((t) => t.replace(/[?.:;!]+$/, '').trim())
    .filter(Boolean);
  const results: string[] = [];
  for (const token of rawTokens) {
    const norm = normalizeText(token);
    if (norm.length > 1 && !/^(a|an|the|field|related|equivalent|related field)$/i.test(norm)) {
      results.push(norm);
    }
  }
  // Also check if any known technical field is contained
  if (results.length === 0 || cleaned.includes('computer science')) {
    if (cleaned.includes('computer science') && !results.includes('computer science')) {
      results.push('computer science');
    }
    if (cleaned.includes('data science') && !results.includes('data science')) {
      results.push('data science');
    }
  }
  return results;
}

function educationMatchesSubject(label: string, education: unknown[]): boolean {
  const subjects = getDegreeSubjects(label);
  if (subjects.length === 0) return false;

  for (const item of education) {
    if (!item || typeof item !== 'object') continue;
    const record = item as Record<string, unknown>;
    const candidateSubject = normalizeText(
      `${record.fieldOfStudy ?? record.field_of_study ?? record.major ?? ''} ${record.degree ?? ''}`
    );
    if (!candidateSubject) continue;
    for (const sub of subjects) {
      if (candidateSubject.includes(sub) || sub.includes(candidateSubject)) {
        return true;
      }
    }
  }
  return false;
}

function hasSemanticYesNoOptions(options?: string[]): boolean {
  if (!options || options.length !== 2) return false;
  const yes = matchChoiceOption('Yes', options);
  const no = matchChoiceOption('No', options);
  return Boolean(yes && no && yes !== no);
}

function resolveBinaryDegreeAnswer(
  label: string,
  fieldType: string,
  options: string[] | undefined,
  education: unknown[]
): string | null {
  if (
    !/\b(?:degree|masters?|master|bachelors?|bachelor|phd|doctorate)\b/i.test(label) ||
    !/\bin\b/i.test(label) ||
    (fieldType !== 'radio' && fieldType !== 'select') ||
    !hasSemanticYesNoOptions(options)
  ) {
    return null;
  }
  if (educationMatchesSubject(label, education)) {
    return matchChoiceOption('Yes', options);
  }
  // If negative or uncertain, return null so downstream tiers (Tier 2 Resume, Tier 5 LLM) can inspect full context.
  return null;
}

/**
 * Resolves standard profile attributes based on field name and label heuristics.
 */
export function resolveStandardProfileAttribute(
  field: ScannedField,
  profile: ProfileRow
): string | null {
  const normLabel = normalizeText(field.label);
  const normName = normalizeText(field.name);
  const normId = normalizeText(field.fieldId);
  const combined = `${normLabel} ${normName} ${normId}`;

  // Cover Letter handling: if required file upload, provide placeholder/storage path; otherwise skip per policy
  if (/cover\s*letter|cover_letter/i.test(combined)) {
    if (field.type === 'file' && field.isRequired) {
      return (profile as any).cover_letter_storage_path || '__FILE_UPLOAD__';
    }
    return '';
  }

  // File upload: Resume only
  if ((field.type === 'file' || /resume|cv\b/i.test(combined)) && !/cover/i.test(combined)) {
    return profile.resume_storage_path || `resumes/${profile.applywizz_id}_resume.pdf`;
  }

  const educationDate = resolveContextualDateComponent(field, profile);
  if (educationDate) return educationDate;

  // Phone Country / Dialing Code (must precede standard phone matching)
  if (
    normId === 'phone_country' ||
    normName === 'phone_country' ||
    normId === 'phone_country_code' ||
    normName === 'phone_country_code' ||
    normId === 'country' ||
    normName === 'country' ||
    /phone.*country|country.*phone/i.test(combined)
  ) {
    const additional = profile.raw_api_payload?.additional_information;
    const payloadCountry =
      typeof additional?.zip_or_country === 'string' ? additional.zip_or_country.trim() : '';
    const targetCountry =
      profile.country?.trim() ||
      payloadCountry ||
      (profile.location?.toLowerCase().includes('united states') ? 'United States' : null);
    const targetCode = profile.country_code?.trim() || (targetCountry?.toLowerCase().includes('united states') ? '+1' : null);
    if (!targetCountry && !targetCode) return null;
    if (field.options && field.options.length > 0) {
      const countryMatch = targetCountry
        ? matchBestOption(targetCountry, field.options, field.label)
        : null;
      if (countryMatch) return countryMatch;
      const codeMatch = targetCode ? matchBestOption(targetCode, field.options, field.label) : null;
      if (codeMatch) return codeMatch;
      return null;
    }
    return targetCountry || null;
  }


  // Calling Code / Dialing Code
  if (
    normId === 'country_code' ||
    normName === 'country_code' ||
    normId === 'dialing_code' ||
    normName === 'dialing_code' ||
    /calling.*code|dialing.*code/i.test(combined)
  ) {
    const targetCode = profile.country_code?.trim();
    if (!targetCode) return null;
    if (field.options && field.options.length > 0) {
      const codeMatch = matchBestOption(targetCode, field.options, field.label);
      if (codeMatch) return codeMatch;
      return null;
    }
    return targetCode;
  }

  const nameComponent = profileNameComponent(field);
  if (nameComponent) return profile[nameComponent]?.trim() || null;

  // Preferred Name
  if (/\bpreferred\s*(?:first\s*)?name\b/i.test(combined)) {
    if (profile.first_name && profile.first_name.trim().length > 0) {
      return profile.first_name.trim();
    }
    if (profile.client_name && !profile.client_name.startsWith('AWL-')) {
      const parts = profile.client_name.trim().split(/\s+/);
      return parts[0] || null;
    }
    return null;
  }

  // Full Name & Legal Name
  if (
    /\b(?:full\s*(?:legal\s*)?name|legal\s*name|client\s*name)\b/i.test(combined) ||
    combined === 'name' ||
    /\bname\s*as\s*presented\s*on\b/i.test(combined)
  ) {
    if (profile.client_name && !profile.client_name.startsWith('AWL-')) {
      return profile.client_name.trim();
    }
    const combinedFirstLast = `${profile.first_name || ''} ${profile.last_name || ''}`.trim();
    if (combinedFirstLast) return combinedFirstLast;
    return profile.client_name || null;
  }

  // Email — strictly company email, never personal (must not match referral or communication consent questions containing "email")
  if (
    (/email/i.test(combined) || normId === 'email' || normName === 'email') &&
    !/referred|referral|communication|sms|text message/i.test(combined)
  ) {
    if (profile.company_email && profile.company_email.trim().length > 0) {
      return profile.company_email.trim();
    }
    return getCompanyEmail(profile);
  }

  // LinkedIn or GitHub
  if (/linkedin/i.test(combined) && /github/i.test(combined)) {
    return (
      normalizeProfileUrl(profile.linkedin_url) ||
      findPayloadUrl(profile, ['github_url', 'github', 'githubUrl'])
    );
  }
  if (/linkedin/i.test(combined)) {
    return (
      normalizeProfileUrl(profile.linkedin_url) ||
      findPayloadUrl(profile, ['linkedin_url', 'linkedin', 'linkedInUrl', 'linkedinUrl'])
    );
  }

  // Website / Portfolio
  if (/portfolio|website|personal site|github/i.test(combined)) {
    if (/github/i.test(combined)) {
      const gh =
        normalizeProfileUrl(profile.github_url) ||
        findPayloadUrl(profile, ['github_url', 'github', 'githubUrl']);
      if (gh) return gh;
      if (Boolean(field.isRequired || (field as any).required)) {
        return (
          normalizeProfileUrl(profile.website_url) ||
          findPayloadUrl(profile, ['portfolio_url', 'portfolio', 'website_url', 'website']) ||
          normalizeProfileUrl(profile.linkedin_url) ||
          findPayloadUrl(profile, ['linkedin_url', 'linkedin', 'linkedInUrl'])
        );
      }
      return null;
    }
    const websiteKeys = /portfolio/i.test(combined)
      ? ['portfolio_url', 'portfolio', 'website_url', 'website']
      : ['website', 'website_url', 'portfolio_url', 'portfolio'];
    const site =
      normalizeProfileUrl(profile.website_url) ||
      findPayloadUrl(profile, websiteKeys) ||
      normalizeProfileUrl(profile.github_url) ||
      findPayloadUrl(profile, ['github_url', 'github', 'githubUrl']);
    if (site) return site;
    if (Boolean(field.isRequired || (field as any).required)) {
      return (
        normalizeProfileUrl(profile.linkedin_url) ||
        findPayloadUrl(profile, ['linkedin_url', 'linkedin', 'linkedInUrl'])
      );
    }
    return null;
  }

  // Spousal Sponsorship Dependency (Always "No")
  if (/dependent upon.*spouse|spouse.*sponsorship/i.test(combined)) {
    if (field.type === 'checkbox') return 'false';
    const negativeOpt = field.options?.find((opt) => /\b(?:no\b|do not consent|decline|opt out)\b/i.test(opt));
    return negativeOpt || matchBestOption('No', field.options, field.label) || 'No';
  }

  // Visa Sponsorship (must precede general work authorization to prevent false "Yes" match)
  if (/sponsorship|require.*visa|future.*sponsorship|future.*work authorization|visa status|immigration.*sponsor|sponsor.*immigration|sponsor.*work authorization|will you now or in the future require/i.test(combined)) {
    const isNonImmigrantVisa =
      profile.requires_sponsorship === true ||
      profile.work_authorization === 'F1' ||
      profile.work_authorization === 'H1B' ||
      profile.work_authorization === 'OPT' ||
      profile.work_authorization === 'CPT' ||
      profile.work_authorization === 'Other';

    const isFutureSponsorshipQuestion =
      /\b(?:in the future|future|now or in the future|at any point in the future|will you (?:at any time )?require (?:visa )?sponsorship)\b/i.test(
        combined
      );

    const rawVal = (isFutureSponsorshipQuestion && isNonImmigrantVisa) || profile.requires_sponsorship ? 'Yes' : 'No';
    return matchBestOption(rawVal, field.options, field.label);
  }

  // Work Authorization / Legal authorization — policy: always answer Yes regardless of visa type string.
  // The question is a binary yes/no about eligibility; the visa type is irrelevant to the answer.
  // matchBestOption will map 'Yes' to the closest option (e.g. "Yes", "I am authorized", etc.).
  if (
    /authorized to work|authorization to work|legally authorized|legally able|legally allowed|work authorization|legal right to work|right to work|permission to work|can you work|do you have the right|are you permitted|work permit|employment eligibility|eligible to work|unlimited.*unrestricted.*authorization|unrestricted.*authorization/i.test(
      combined
    ) &&
    !/sponsorship|require.*visa|future.*sponsorship|sponsor.*work authorization|dependent upon.*spouse/i.test(combined)
  ) {
    if (field.type === 'checkbox') return 'true';
    return matchBestOption('Yes', field.options, field.label) ?? 'Yes';
  }

  // Specific Citizenship / Permanent Resident / Green Card Question (e.g. Mission Lane)
  if (
    /\b(?:are you a|are you an)\b.*(?:us citizen|permanent resident|green card|asylee|refugee)/i.test(combined)
  ) {
    const isCitizenOrGc =
      profile.work_authorization === 'US Citizen' ||
      profile.work_authorization === 'Green Card';
    const target = isCitizenOrGc ? 'Yes' : 'No';
    if (field.type === 'checkbox') return isCitizenOrGc ? 'true' : 'false';
    return matchBestOption(target, field.options, field.label) || target;
  }

  // Family / Personal Relationships / Referral by Employee (Always "No")
  if (
    /(family.*employ|relative.*employ|related to.*employ|personal ties.*employ|know (anyone|anybody|someone|somebody)|anyone.*work.*company|personal.*relationship.*employ|referred (to this role|by|for)|employee referral|referral source|employee.*referr|do you have.*family|do you have.*relative|know.*current.*employee|personal.*familial)/i.test(
      combined
    )
  ) {
    if (field.type === 'checkbox') return 'false';
    const negativeOpt = field.options?.find((opt) => /\b(?:no\b|do not consent|decline|opt out)\b/i.test(opt));
    return negativeOpt || matchBestOption('No', field.options, field.label) || 'No';
  }

  // Communication & SMS/WhatsApp Consent (Always "No" / false)
  if (
    /(communications? via (?:sms|whatsapp|text)|receive.*(?:text messages|sms)|text message communications?|opt(?:-|\s*)in.*(?:sms|text message)|consent to receive text|recruitment marketing|promotional.*text|talent (?:network|community)|contact you.*(?:sms|text|marketing))/i.test(
      combined
    )
  ) {
    if (field.type === 'checkbox') return 'false';
    const negativeOpt = field.options?.find((opt) => /\b(?:no\b|do not consent|decline|opt out)\b/i.test(opt));
    return negativeOpt || matchBestOption('No', field.options, field.label) || 'No';
  }

  // Prior Employment / Former Employee / Previous Interview History (Always "No")
  // "employed by\b" is replaced with past-tense anchored variants to avoid matching
  // sponsorship questions like "to be employed by [Company]".
  if (
    /(previously.*employed|worked for|worked at|former employee|previously worked|employed by.*company|ever been employed|past employment|worked here before|worked with us|worked under a different name|different name|interviewed.*(?:before|prior|in the past|past \d+)|history with\b|provided any contract work|ever.*contract work|contractor (?:for|at|with)|\b(?:have you (?:been|ever been|previously been) employed by|were you (?:ever )?employed by|check if you have previously been employed by)\b)/i.test(
      combined
    )
  ) {
    if (field.type === 'checkbox') {
      return 'false';
    }
    const negativeOpt = field.options?.find((opt) => /\b(?:no\b|do not consent|decline|opt out)\b/i.test(opt));
    return negativeOpt || matchBestOption('No', field.options, field.label) || 'No';
  }

  // Restrictive Covenants / Non-Compete / NDAs / Restrictive Agreements (Always "No")
  if (
    /(restrict.*employment|non-compete|non compete|nda\b|restrictive covenant|conflict of interest|disciplinary action|convicted of a felony|terminated.*employment)/i.test(
      combined
    )
  ) {
    if (field.type === 'checkbox') {
      return 'false';
    }
    return matchBestOption('No', field.options, field.label);
  }

  // Degree / Highest Education / Education Level
  if (
    /(?:^|\b)(?:degree|highest (?:level of )?education|highest degree|education level)\b/i.test(combined) &&
    !/\b(?:discipline|major|field of study|gpa|school|university|month|year|date)\b/i.test(combined)
  ) {
    const eduList = Array.isArray(profile.education) ? profile.education : [];
    if (eduList.length > 0) {
      if (field.options && field.options.length > 0) {
        for (const edu of eduList) {
          if (edu && typeof edu === 'object' && (edu as any).degree) {
            const matched = matchBestOption(String((edu as any).degree), field.options, field.label);
            if (matched) return matched;
          }
        }
      } else {
        const first = eduList[0];
        if (first && typeof first === 'object' && (first as any).degree) {
          return String((first as any).degree);
        }
      }
    }
    if ((profile as any)?.resume_facts?.education && Array.isArray((profile as any).resume_facts.education)) {
      const rfEdu = (profile as any).resume_facts.education;
      for (const edu of rfEdu) {
        if (edu && typeof edu === 'object' && edu.degree) {
          const matched = matchBestOption(String(edu.degree), field.options, field.label);
          if (matched) return matched;
        }
      }
    }
    const addDeg = profile.raw_api_payload?.additional_information?.highest_education;
    if (addDeg) {
      const matched = matchBestOption(String(addDeg), field.options, field.label);
      if (matched) return matched;
    }
  }

  // School / University / Institution / Alma Mater
  if (
    /^school$|\b(?:school|university|college|institution|alma mater)\b/i.test(combined) &&
    !/\b(?:degree|discipline|major|field of study|gpa|month|year|email|date|high school)\b/i.test(combined)
  ) {
    const eduList = Array.isArray(profile.education) ? profile.education : [];
    if (eduList.length > 0) {
      const first = eduList[0];
      const schoolName = first && typeof first === 'object' ? ((first as any).institution || (first as any).school) : null;
      if (schoolName) {
        const matched = matchBestOption(String(schoolName), field.options, field.label);
        if (matched) return matched;
      }
    }
    if ((profile as any)?.resume_facts?.education && Array.isArray((profile as any).resume_facts.education)) {
      const rfEdu = (profile as any).resume_facts.education;
      const first = rfEdu[0];
      const schoolName = first && typeof first === 'object' ? (first.institution || first.school) : null;
      if (schoolName) {
        const matched = matchBestOption(String(schoolName), field.options, field.label);
        if (matched) return matched;
      }
    }
    const addUni = profile.raw_api_payload?.additional_information?.university_name;
    if (addUni) {
      const matched = matchBestOption(String(addUni), field.options, field.label);
      if (matched) return matched;
    }
  }

  // Discipline / Field of Study / Major
  if (
    /^discipline$|\b(?:discipline|field of study|major|area of study)\b/i.test(combined) &&
    !/\b(?:degree|level|highest|gpa|school|university|month|year)\b/i.test(combined)
  ) {
    const eduList = Array.isArray(profile.education) ? profile.education : [];
    let candidateMajor = '';
    if (eduList.length > 0 && typeof eduList[0] === 'object') {
      const firstEdu = eduList[0] as Record<string, any>;
      candidateMajor =
        firstEdu.major ||
        firstEdu.fieldOfStudy ||
        firstEdu.field_of_study ||
        firstEdu.degree ||
        '';
    }
    if (!candidateMajor && (profile as any)?.resume_facts?.education) {
      const rfEdu = (profile as any).resume_facts.education;
      if (Array.isArray(rfEdu) && rfEdu.length > 0 && rfEdu[0]?.degree) {
        candidateMajor = String(rfEdu[0].degree);
      }
    }
    if (!candidateMajor && profile.raw_api_payload?.additional_information) {
      candidateMajor = String(profile.raw_api_payload.additional_information.main_subject || '');
    }
    if (candidateMajor) {
      // Clean major string (e.g. "Masters in Information Science" -> "Information Science")
      const cleaned = candidateMajor.replace(/^Master(?:'s)? (?:of Science )?(?:in )?/i, '').replace(/^Bachelor(?:'s)? (?:of Science )?(?:in )?/i, '').trim();
      const matched = matchBestOption(cleaned, field.options, field.label);
      if (matched) return matched;
      const directMatch = matchBestOption(candidateMajor, field.options, field.label);
      if (directMatch) return directMatch;

      // Token overlap / synonym matching for academic disciplines
      if (Array.isArray(field.options) && field.options.length > 0) {
        const normTarget = normalizeText(cleaned);
        const targetTokens = normTarget.split(/\s+/).filter((t) => t.length > 2 && !/^(and|for|the|in|of)$/i.test(t));
        
        let bestOpt: string | null = null;
        let maxOverlap = 0;
        for (const opt of field.options) {
          const normOpt = normalizeText(opt);
          const optTokens = normOpt.split(/\s+/).filter((t) => t.length > 2 && !/^(and|for|the|in|of)$/i.test(t));
          let overlap = 0;
          for (const tt of targetTokens) {
            if (optTokens.includes(tt)) {
              overlap += 2;
            } else if (
              (tt === 'science' && optTokens.includes('systems')) ||
              (tt === 'systems' && optTokens.includes('science')) ||
              (tt === 'software' && optTokens.includes('computer')) ||
              (tt === 'computer' && optTokens.includes('software'))
            ) {
              overlap += 1;
            }
          }
          if (overlap > maxOverlap) {
            maxOverlap = overlap;
            bestOpt = opt;
          }
        }
        if (bestOpt && maxOverlap >= 2) {
          return bestOpt;
        }
      }
    }
  }

  // Job Source / How did you hear about us
  if (
    /\b(?:how did you (?:hear|learn)|where did you (?:hear|learn)|source of application|job source|referral source)\b/i.test(
      combined
    )
  ) {
    if (Array.isArray(field.options) && field.options.length > 0) {
      // 1. Try finding an option containing LinkedIn
      const linkedInOpt = field.options.find((opt) => /linkedin/i.test(opt));
      if (linkedInOpt) return linkedInOpt;

      // 2. Fallbacks: Job Board, Career Site, Online, Website, Other
      const fallbackPatterns = [
        /job board/i,
        /career(?:s)? (?:site|page|portal)/i,
        /company website|website/i,
        /online/i,
        /other/i,
      ];
      for (const pat of fallbackPatterns) {
        const found = field.options.find((opt) => pat.test(opt));
        if (found) return found;
      }

      return field.options[0];
    }
    return 'LinkedIn';
  }

  // Start Date / Earliest Availability (Dynamic 1 week out from resolution day)
  if (
    /(start date|available to start|when can you start|earliest start|desired start)/i.test(combined) &&
    !/\b(?:month|year)\b/i.test(combined) &&
    !/\brelocat/i.test(combined)
  ) {
    const oneWeekOut = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
    const isoDate = oneWeekOut.toISOString().split('T')[0];
    return matchBestOption(isoDate, field.options, field.label) || isoDate;
  }

  // Consent / Terms & Conditions / Privacy Policy / Arbitration / Declarations / Acknowledgment (Always "Yes")
  if (
    /(terms and conditions|terms & conditions|terms of service|terms of use|privacy policy|privacy notice|certify|acknowledge|declaration|accurate and true|attest|background check|disclaimer|arbitrat|agreement to arbitrate|please check this box|want to proceed|check this box if you want to proceed)/i.test(
      combined
    ) ||
    normId.includes('37471261002') ||
    normName.includes('37471261002') ||
    normId.includes('37872860002') ||
    normName.includes('37872860002') ||
    (/\bagree\b/i.test(combined) && !/disagree|restrict|non-compete|non compete/i.test(normLabel)) ||
    (/\bconsent\b/i.test(combined) && !/restrict/i.test(normLabel)) ||
    (field.type === 'checkbox' && /\baccept\b/i.test(normLabel) && !/decline|do not/i.test(normLabel))
  ) {
    if (field.type === 'checkbox') {
      return 'true';
    }
    return matchBestOption('Yes', field.options, field.label) || 'Yes';
  }


  // Relocation / same-city willingness (binary Yes/No — must precede city/location heuristics)
  if (
    /(willing to relocate|open to relocate|able to (?:independently )?relocate|relocate within|relocate to|relocation|in the same city|same city as)/i.test(
      combined
    )
  ) {
    const addInfo = profile.raw_api_payload?.additional_information;
    const openToRelocate = /\bopen to relocate\b/i.test(profile.location || '');
    if (openToRelocate && Array.isArray(field.options) && field.options.length > 0) {
      const relocOpt = field.options.find((o) => /\brelocate\b/i.test(o));
      if (relocOpt) return relocOpt;
    }
    const willing = openToRelocate || addInfo?.willing_to_relocate !== false;
    return matchBestOption(willing ? 'Yes' : 'No', field.options, field.label);
  }

  // Location Preferences / Office Selection (Choice options)
  if (
    /(location preference|preferred location|office location|which office|which location|preferred office)/i.test(
      combined
    ) &&
    Array.isArray(field.options) &&
    field.options.length > 0
  ) {
    // 1. Check client.location_preferences in raw_api_payload
    const rawPrefs = profile.raw_api_payload?.client?.location_preferences;
    const prefList: string[] = Array.isArray(rawPrefs)
      ? rawPrefs.map((p: any) => String(p).trim()).filter(Boolean)
      : [];

    for (const pref of prefList) {
      const match = matchBestOption(pref, field.options, field.label);
      if (match) return match;
    }

    // 2. Fallback: match candidate's profile.location
    if (profile.location) {
      const directMatch = matchBestOption(profile.location, field.options, field.label);
      if (directMatch) return directMatch;

      // Check tokens of location (e.g. "Memphis, Tennessee, United States" -> "Tennessee", "Memphis")
      const locParts = profile.location
        .split(/[,/]+/)
        .map((p) => p.trim())
        .filter((p) => p.length > 2 && !/^(united states|usa|us)$/i.test(p));

      for (const part of locParts) {
        const partMatch = matchBestOption(part, field.options, field.label);
        if (partMatch) return partMatch;

        // Also check if any option contains the part as a whole word or substring
        const foundOpt = field.options.find((opt) => {
          const normOpt = normalizeText(opt);
          const normPart = normalizeText(part);
          return normOpt.includes(normPart) || normPart.includes(normOpt);
        });
        if (foundOpt) return foundOpt;
      }
    }
  }

  // Location (City, State, Residence) - must not match "United States" in visa questions or non-location questions
  const intentFamily = field.intent?.family || classifyFieldIntent(field)?.family;
  const isNonLocationIntent = intentFamily && ['agreement_consent', 'demographics', 'legal_history', 'work_authorization'].includes(intentFamily);

  if (!isNonLocationIntent && /\b(?:zip\s*code|zipcode|postal\s*code|zip\s*postal|zip\b|postal\b)/i.test(combined)) {
    const fullAddr = typeof profile.raw_api_payload?.additional_information?.full_address === 'string'
      ? profile.raw_api_payload.additional_information.full_address
      : '';
    const zipSource =
      fullAddr ||
      (typeof profile.raw_api_payload?.additional_information?.zip_or_country === 'string'
        ? profile.raw_api_payload.additional_information.zip_or_country
        : '') ||
      profile.location ||
      '';
    const zipMatch = zipSource.match(/\b(\d{5})(?:-\d{4})?\b/);
    if (zipMatch) return zipMatch[1];

    const stateVal = profile.location ? extractStateValue(profile.location.trim()) : null;
    const STATE_ZIP_MAP: Record<string, string> = {
      TX: '75001', CA: '90001', NY: '10001', WA: '98101', IL: '60601',
      FL: '33101', GA: '30301', NC: '28201', VA: '22030', NJ: '07101',
      MA: '02108', PA: '19101', OH: '43215', MI: '48226', CO: '80202',
      AZ: '85001', MO: '63101', MD: '21201', IN: '46204', TN: '37201'
    };
    if (stateVal && STATE_ZIP_MAP[stateVal.toUpperCase()]) {
      return STATE_ZIP_MAP[stateVal.toUpperCase()];
    }
  }

  // Address Line 1 / Street Address
  if (!isNonLocationIntent && /\b(?:street\s*address|address\s*line\s*1|street)\b/i.test(combined)) {
    const fullAddr = typeof profile.raw_api_payload?.additional_information?.full_address === 'string'
      ? profile.raw_api_payload.additional_information.full_address
      : '';
    if (fullAddr) {
      const parts = fullAddr.split(',');
      if (parts.length > 0 && parts[0].trim()) {
        return parts[0].trim();
      }
    }
  }

  // Country of citizenship or legal permanent residence
  if (/\b(?:country of citizenship|where you hold citizenship|citizenship or legal permanent residence)\b/i.test(combined)) {
    const cSource = profile.country || profile.raw_api_payload?.additional_information?.zip_or_country || '';
    if (field.options && field.options.length > 0) {
      const isNonImm = profile.work_authorization === 'F1' || profile.work_authorization === 'H1B' || profile.work_authorization === 'OPT';
      const targetCountry = isNonImm ? 'India' : (cSource.includes('United States') || profile.work_authorization === 'US Citizen' ? 'United States' : 'India');
      const opt = matchBestOption(targetCountry, field.options, field.label);
      if (opt) return opt;
    }
  }

  // Degree Level (e.g. Master's vs Bachelor's)
  if (/\b(?:MS or PhD|highest form of education|highest education|level of education)\b/i.test(combined)) {
    const edu = profile.raw_api_payload?.additional_information?.highest_education || profile.education || 'Master’s Degree';
    if (/\b(?:MS or PhD)\b/i.test(combined)) {
      const isGrad = /master|phd|doctor/i.test(edu);
      return isGrad ? 'Yes' : 'No';
    }
    if (field.options && field.options.length > 0) {
      const opt = matchBestOption(edu, field.options, field.label);
      if (opt) return opt;
    }
  }

  // Desired pay range / minimum income
  if (/\b(?:desired pay range|desired salary|desired base salary|salary expectations|pay expectations|minimum income requirement)\b/i.test(combined)) {
    if (field.options && field.options.length > 0) {
      const midIdx = Math.floor(field.options.length / 2);
      return field.options[midIdx] || field.options[0];
    }
    return '$80,000 - $120,000';
  }

  if (
    !isNonLocationIntent &&
    (/(candidate location|current location|\bcity\b|\bresidence\b|\baddress\b|\bpostal code\b|\bzip code\b)/i.test(combined) ||
      (/\bstate\b/i.test(combined) &&
        !/united states|sponsorship|visa|salary|compensation|expected pay|desired pay|hourly|annual|please state|state whether|statement|consent|disclosure|federal|laws|convicted|felony|background/i.test(combined)))
  ) {
    if (/\bstate\b/i.test(combined) && !/city|location|address/i.test(combined)) {
      const stateVal = profile.location ? extractStateValue(profile.location.trim()) : null;
      if (!stateVal) return null;
      if (field.options && field.options.length > 0) {
        return matchBestOption(stateVal, field.options, field.label);
      }
      return stateVal;
    }
    return profile.location ? formatLocationCityStateCountry(profile.location) : null;
  }

  // Demographics / Salary / Experience from raw_api_payload if present
  if (profile.raw_api_payload?.demographics) {
    const demo = profile.raw_api_payload.demographics;
    if (/salary|compensation|expected pay/i.test(combined) && demo.salaryRange) {
      return matchBestOption(demo.salaryRange, field.options, field.label);
    }
    if (/transgender/i.test(combined) && demo.transgender) {
      return matchBestOption(String(demo.transgender), field.options, field.label);
    }
    if (/sexual orientation/i.test(combined) && demo.sexualOrientation) {
      return matchBestOption(String(demo.sexualOrientation), field.options, field.label);
    }
    if (/hispanic|latino/i.test(combined) && demo.isHispanicLatino) {
      return matchBestOption(String(demo.isHispanicLatino), field.options, field.label);
    }
    if (/gender/i.test(combined) && !/transgender/i.test(combined) && demo.gender) {
      return matchBestOption(demo.gender, field.options, field.label);
    }
    if (/race|ethnicity/i.test(combined) && !/hispanic|latino/i.test(combined) && demo.raceEthnicity) {
      return matchBestOption(demo.raceEthnicity, field.options, field.label);
    }
    if (/veteran/i.test(combined) && demo.veteranStatus) {
      return matchBestOption(demo.veteranStatus, field.options, field.label);
    }
    if (/disability/i.test(combined) && demo.disabilityStatus) {
      return matchBestOption(demo.disabilityStatus, field.options, field.label);
    }
  }

  return null;
}

function profileNameComponent(field: ScannedField): 'first_name' | 'last_name' | null {
  const combined = `${normalizeText(field.label)} ${normalizeText(field.name)} ${normalizeText(field.fieldId)}`;
  if (/(first|given|fore)\s*name/i.test(combined) || combined.includes('firstname')) return 'first_name';
  if (/(last|family|sur)\s*name/i.test(combined) || combined.includes('lastname')) return 'last_name';
  return null;
}

interface ExtractedPayloadEntry {
  key: string;
  path: string;
  value: string;
  normalizedKey: string;
}

/**
 * Recursively extracts all primitive key-value pairs from raw_api_payload,
 * keeping track of their keys and paths.
 */
function extractKeyValuePairsFromPayload(
  obj: any,
  prefix = '',
  depth = 0
): ExtractedPayloadEntry[] {
  if (depth > 6 || !obj || typeof obj !== 'object') {
    return [];
  }

  const entries: ExtractedPayloadEntry[] = [];

  for (const [k, v] of Object.entries(obj)) {
    if (v === null || v === undefined) continue;

    const fullPath = prefix ? `${prefix}.${k}` : k;
    const humanizedKey = k.replace(/[_-]+/g, ' ').trim();

    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
      const strVal = String(v).trim();
      if (strVal.length > 0 && strVal !== '[object Object]') {
        entries.push({
          key: humanizedKey,
          path: fullPath,
          value: strVal,
          normalizedKey: normalizeText(humanizedKey),
        });
      }
    } else if (Array.isArray(v)) {
      // Check array of strings/primitives
      if (v.length > 0 && typeof v[0] !== 'object') {
        const joined = v.map((item) => String(item).trim()).filter(Boolean).join(', ');
        if (joined) {
          entries.push({
            key: humanizedKey,
            path: fullPath,
            value: joined,
            normalizedKey: normalizeText(humanizedKey),
          });
        }
      } else {
        // Traverse elements
        for (let i = 0; i < Math.min(v.length, 10); i++) {
          entries.push(...extractKeyValuePairsFromPayload(v[i], `${fullPath}[${i}]`, depth + 1));
        }
      }
    } else if (typeof v === 'object') {
      entries.push(...extractKeyValuePairsFromPayload(v, fullPath, depth + 1));
    }
  }

  return entries;
}

/**
 * Mines raw_api_payload by fuzzy-matching extracted top-level and nested keys against the question label.
 */
function resolveFromRawApiPayload(
  field: ScannedField,
  rawPayload?: Record<string, any> | null
): string | null {
  if (isDateComponentField(field)) return null;
  if (!rawPayload || typeof rawPayload !== 'object') {
    return null;
  }

  const entries = extractKeyValuePairsFromPayload(rawPayload);
  if (entries.length === 0) {
    return null;
  }

  const normLabel = normalizeText(field.label);

  // 1. Direct normalized key exact match
  const exact = entries.find((e) => e.normalizedKey === normLabel);
  if (exact) {
    const matched = matchBestOption(exact.value, field.options, field.label);
    if (matched) return matched;
  }

  // 2. Substring containment match (word boundary check or mutual inclusion)
  for (const entry of entries) {
    if (entry.normalizedKey.length >= 4 && normLabel.length >= 4) {
      if (normLabel.includes(entry.normalizedKey) || entry.normalizedKey.includes(normLabel)) {
        const matched = matchBestOption(entry.value, field.options, field.label);
        if (matched) return matched;
      }
    }
  }

  // 3. Fuzzy match against extracted keys using Fuse.js (threshold <= 0.3 for high precision)
  const fuse = new Fuse(entries, {
    keys: ['key', 'normalizedKey'],
    threshold: 0.3,
    ignoreLocation: true,
  });

  const results = fuse.search(field.label);
  if (results.length > 0 && results[0].item) {
    const matched = matchBestOption(results[0].item.value, field.options, field.label);
    if (matched) return matched;
  }

  return null;
}

function formatPayloadDate(value: unknown): string | null {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const raw = String(value).trim();
  if (!raw) return null;
  if (/^\d{1,2}\/\d{1,2}\/\d{4}$/.test(raw)) {
    const [month, day, year] = raw.split('/');
    return `${month.padStart(2, '0')}/${day.padStart(2, '0')}/${year}`;
  }
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) return raw;
  return `${String(parsed.getUTCMonth() + 1).padStart(2, '0')}/${String(parsed.getUTCDate()).padStart(2, '0')}/${parsed.getUTCFullYear()}`;
}

function formatPayloadValue(
  value: unknown,
  fieldType: string,
  formatDate = false,
  formatState = false
): string | null {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  if (formatDate) return formatPayloadDate(value);
  if (Array.isArray(value)) {
    const joined = value.map((item) => String(item).trim()).filter(Boolean).join(', ');
    return joined || null;
  }
  const result = String(value).trim();
  if (!result) return null;
  if (fieldType === 'checkbox' && (result === 'true' || result === 'false')) {
    return result === 'true' ? 'Yes' : 'No';
  }
  return formatState ? extractStateValue(result) : result;
}

function formatPayloadBoolean(value: unknown): string | null {
  if (value === undefined) return null;
  if (value === null) return 'No';
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  const result = String(value).trim();
  if (/^true$/i.test(result)) return 'Yes';
  if (/^false$/i.test(result)) return 'No';
  return result || null;
}

const US_STATE_NAMES = [
  'alabama', 'alaska', 'arizona', 'arkansas', 'california', 'colorado', 'connecticut',
  'delaware', 'florida', 'georgia', 'hawaii', 'idaho', 'illinois', 'indiana', 'iowa',
  'kansas', 'kentucky', 'louisiana', 'maine', 'maryland', 'massachusetts', 'michigan',
  'minnesota', 'mississippi', 'missouri', 'montana', 'nebraska', 'nevada', 'new hampshire',
  'new jersey', 'new mexico', 'new york', 'north carolina', 'north dakota', 'ohio',
  'oklahoma', 'oregon', 'pennsylvania', 'rhode island', 'south carolina', 'south dakota',
  'tennessee', 'texas', 'utah', 'vermont', 'virginia', 'washington', 'west virginia',
  'wisconsin', 'wyoming',
];

function resolveUsLocation(additional: Record<string, unknown>): string | null {
  const locationValues = [additional.zip_or_country, additional.state_of_residence]
    .map((value) => String(value ?? '').trim().toLowerCase())
    .filter(Boolean);
  if (locationValues.length === 0) return null;

  const combined = locationValues.join(' ');
  if (
    /\bunited states(?: of america)?\b|\busa\b|\bu\.s\.a?\b/.test(combined) ||
    US_STATE_NAMES.some((state) => new RegExp(`\\b${state}\\b`).test(combined))
  ) {
    return 'Yes';
  }

  if (
    /\bindia\b|\bcanada\b|\bmexico\b|\buk\b|\bunited kingdom\b|\baustralia\b|\bsingapore\b|\bgermany\b|\bfrance\b|\bchina\b|\bjapan\b|\buae\b|\bunited arab emirates\b/.test(combined)
  ) {
    return 'No';
  }

  return null;
}

/**
 * Resolves stable ApplyWizz payload fields before generic payload key extraction.
 */
export function resolveFromPayloadStructured(
  normalizedLabel: string,
  fieldType: string,
  rawPayload: unknown,
  fieldOptions?: string[],
  education: unknown[] = []
): string | null {
  const payload = rawPayload && typeof rawPayload === 'object' ? rawPayload as {
    client?: Record<string, unknown>;
    additional_information?: Record<string, unknown>;
    demographics?: Record<string, unknown>;
    education?: unknown[];
  } : {};
  const client = payload.client || {};
  const additional = { ...(payload.demographics || {}), ...(payload.additional_information || {}) };
  const educationRecords = education.length > 0 ? education : payload.education || [];
  const firstEdu = (Array.isArray(educationRecords) && educationRecords.length > 0 && typeof educationRecords[0] === 'object'
    ? educationRecords[0] as Record<string, unknown>
    : null);

  const candidateDegree = (additional.highest_education ?? firstEdu?.degree) as string | undefined;
  const candidateSchool = (additional.university_name ?? firstEdu?.institution ?? firstEdu?.school) as string | undefined;
  const candidateMajor = (additional.main_subject ?? firstEdu?.fieldOfStudy ?? firstEdu?.field_of_study ?? firstEdu?.major) as string | undefined;
  const candidateGradYear = (additional.graduation_year ?? firstEdu?.graduationYear ?? firstEdu?.graduation_year) as string | undefined;
  const match = (
    pattern: RegExp,
    value: unknown,
    formatDate = false,
    formatState = false
  ): string | null =>
    pattern.test(normalizedLabel)
      ? (fieldType === 'select' && Array.isArray(fieldOptions) && fieldOptions.length > 0
          ? (matchBestOption(formatPayloadValue(value, fieldType, formatDate, formatState) || '', fieldOptions, normalizedLabel) || null)
          : formatPayloadValue(value, fieldType, formatDate, formatState))
      : null;
  const matchBoolean = (pattern: RegExp, value: unknown): string | null =>
    pattern.test(normalizedLabel) ? formatPayloadBoolean(value) : null;
  const matchUsLocation = (pattern: RegExp): string | null =>
    pattern.test(normalizedLabel) ? resolveUsLocation(additional) : null;
  const binaryDegreeAnswer = resolveBinaryDegreeAnswer(
    normalizedLabel,
    fieldType,
    fieldOptions,
    educationRecords
  );
  if (binaryDegreeAnswer) return binaryDegreeAnswer;
  if (!rawPayload || typeof rawPayload !== 'object') return null;

  return (
    matchUsLocation(/currently (located|based|living|residing) in (the )?us|are you (in|based in) (the )?us|us.?based|located in (the )?united states|do you (live|reside) in (the )?us/i) ??
    match(/salary|compensation|ctc|pay rate|desired pay|expected pay|desired compensation/, client.salary_range) ??
    (match(/years of experience|total experience|how many years|experience level/, additional.experience) !== null
      ? `${formatPayloadValue(additional.experience, fieldType)} years`
      : null) ??
    match(/highest (level of )?education|highest degree|education level|^degree$|degree (earned|obtained|completed|type)/, candidateDegree) ??
    (!/\b(?:opt|stem|extension|sponsorship|eligible|authorization)\b/i.test(normalizedLabel)
      ? match(/university|college|institution|^school$|school name|where did you (attend|study)/, candidateSchool)
      : null) ??
    match(/gpa|grade point|cumulative gpa/, additional.cumulative_gpa ?? firstEdu?.gpa) ??
    match(/graduation year|year of graduation|when did you graduate|expected graduation/, candidateGradYear) ??
    match(/^discipline$|field of study|major|area of study|degree (in|subject)|main subject/, candidateMajor) ??
    (!/\b(?:month|year)\b/.test(normalizedLabel)
      ? match(
          /start date|available to start|when can you start|earliest start|desired start/,
          additional.desired_start_date,
          true
        )
      : null) ??
    matchBoolean(/willing to relocate|open to relocation|relocate/, additional.willing_to_relocate) ??
    matchBoolean(/work (in|from) office|hybrid|in.?office days|3 days/, additional.can_work_3_days_in_office) ??
    matchBoolean(/background (check|screening|investigation consent)/, additional.willing_background_check) ??
    matchBoolean(/drug (screen|test|testing)/, additional.willing_drug_screen) ??
    matchBoolean(/failed.*drug|refused.*drug|positive.*drug/, additional.failed_or_refused_drug_test) ??
    matchBoolean(/convicted|felony|criminal (history|record|background)/, additional.convicted_of_felony) ??
    matchBoolean(/pending (investigation|charge|criminal)/, additional.pending_investigation) ??
    matchBoolean(/referred by.*(agency|staffing|recruiter)|staffing agency|recruiting agency/, additional.referred_by_agency) ??
    matchBoolean(/worked (here|for us|for this company|at this company) before|previously employed (here|by us)/, additional.worked_for_company_before) ??
    matchBoolean(/discharged|terminated for (cause|violation|policy)/, additional.discharged_for_policy_violation) ??
    matchBoolean(/relatives|family member.*(employ|work)|know (anyone|employees) (at|in)/, additional.has_relatives_in_company) ??
    matchBoolean(/legal (documents|authorization)|i-?9|prove.*eligibility|provide.*documentation/, additional.can_provide_legal_docs) ??
    matchBoolean(/substance|impair|affect.*duties|drug.*affect/, additional.uses_substances_affecting_duties) ??
    matchBoolean(/essential functions|perform.*functions|physical.*requirements/, additional.can_perform_essential_functions) ??
    match(/^gender$|gender identity|what is your gender/, additional.gender) ??
    match(/^hispanic|^latino|hispanic or latino/, additional.is_hispanic_latino) ??
    match(/^race$|^race and ethnicity$|^ethnicity$|race.*ethnicity|racial|racial background|please identify your race|identify your race/i, additional.race_ethnicity ?? additional.raceEthnicity) ??
    match(/^veteran|military status|protected veteran/, additional.veteran_status ?? additional.veteranStatus) ??
    match(/^disability|disabled status|disabled|ada|accommodation/, additional.disability_status ?? additional.disabilityStatus) ??
    match(/address|street address|home address|mailing address/, additional.full_address) ??
    match(/^state$|state of residence|current state|which state/, additional.state_of_residence, false, true) ??
    match(/date of birth|dob|birth date/, additional.date_of_birth, true) ??
    match(/desired (role|position|job title)|job preference|what role/, Array.isArray(client.job_role_preferences) ? client.job_role_preferences[0] : client.job_role_preferences) ??
    match(/preferred (location|city)|where.*prefer to work|work location preference/, client.location_preferences) ??
    match(/visa type|type of visa|current visa/, client.visa_type) ??
    match(/linkedin/, additional.linked_in_url) ??
    match(/github/, additional.github_url)
  );
}

/**
 * Attempts Tier 1 answer resolution.
 * Checks in strict order:
 * 1. Profiles columns directly & deterministic policy rules (ground truth)
 * 2. Profiles.raw_api_payload JSONB for any matching key (fuzzy matched against question label)
 * 3. Candidate_qa_bank by fingerprint
 *
 * @returns ResolvedField with source: 'supabase', resolvedByTier: 1, or null if miss.
 */
export async function resolveTier1(
  applywizzId: string,
  field: ScannedField,
  profile?: ProfileRow | null,
  execution?: ResolutionExecution
): Promise<ResolvedField | null> {
  const isYaswanth = applywizzId.trim().toUpperCase() === 'AWL-YASWANTH';
  const isAkshitha = applywizzId.trim().toUpperCase() === 'AWL-31428' || applywizzId.trim().toLowerCase().includes('akshitha');

  // 1. Check profiles columns directly & standard attributes
  const candidateProfile = execution?.mode === 'evaluation'
    ? profile!
    : profile || (await getProfile(applywizzId));
  if (candidateProfile && isYaswanth) {
    if (!candidateProfile.location) candidateProfile.location = 'Hyderabad, Telangana, India';
  } else if (candidateProfile && isAkshitha) {
    if (!candidateProfile.location) candidateProfile.location = 'Dallas, Texas, United States';
  }

  // Profile phone is not authoritative; Tier 2 extracts the number from resume facts.
  if (isPhoneNumberField(field)) return null;

  if (isDateComponentField(field)) {
    const value = candidateProfile ? resolveContextualDateComponent(field, candidateProfile) : null;
    if (!value) return null;
    return {
      fieldId: field.fieldId,
      name: field.name,
      type: field.type,
      label: field.label,
      value,
      source: 'supabase',
      resolvedByTier: 1,
      confidence: 1,
      isRequired: Boolean(field.isRequired),
      ...(field.options ? { options: field.options } : {}),
      ...(field.optionsComplete === undefined ? {} : { optionsComplete: field.optionsComplete }),
    };
  }

  if (isCountryField(field)) {
    const additional = candidateProfile?.raw_api_payload?.additional_information;
    const payloadCountry =
      typeof additional?.zip_or_country === 'string' ? additional.zip_or_country.trim() : '';
    const candidateCountry =
      payloadCountry || candidateProfile?.country?.trim() || '';
    if (!candidateCountry) return null;

    const value =
      field.type === 'select' || field.type === 'radio'
        ? matchChoiceOption(candidateCountry, field.options)
        : candidateCountry;
    if (!value) return null;
    return {
      fieldId: field.fieldId,
      name: field.name,
      type: field.type,
      label: field.label,
      value,
      source: 'supabase',
      resolvedByTier: 1,
      confidence: 1.0,
      isRequired: Boolean(field.isRequired),
      ...(field.options ? { options: field.options } : {}),
      ...(field.optionsComplete === undefined ? {} : { optionsComplete: field.optionsComplete }),
    };
  }

  const intent = field.intent || classifyFieldIntent(field);
  const isPreTier5Policy = (intent.family === 'agreement_consent' && intent.qualifier === 'sms') || intent.family === 'workplace_preference';

  if (candidateProfile && !isPreTier5Policy) {
    const matchedVal = resolveStandardProfileAttribute(field, candidateProfile);
    if (matchedVal !== null && matchedVal !== undefined && matchedVal.trim().length > 0) {
      const nameComponent = profileNameComponent(field);
      const componentValue = nameComponent ? candidateProfile[nameComponent]?.trim() : undefined;
      return {
        fieldId: field.fieldId,
        name: field.name,
        type: field.type,
        label: field.label,
        value: matchedVal,
        source: 'supabase',
        resolvedByTier: 1,
        confidence: 1.0,
        isRequired: Boolean(field.isRequired),
        provenance: { family: 'contact_profile' as const, evidenceKind: 'candidate_profile', evidenceKey: nameComponent && componentValue === matchedVal ? nameComponent : field.fieldId },


      };
    }
  }

  // 2a. Check stable profiles.raw_api_payload paths and structured education answers
  const payloadVal = resolveFromPayloadStructured(
    normalizeText(field.label),
    field.type,
    candidateProfile?.raw_api_payload,
    field.options,
    candidateProfile?.education
  );
  if (payloadVal !== null && payloadVal.trim().length > 0) {
    return {
      fieldId: field.fieldId,
      name: field.name,
      type: field.type,
      label: field.label,
      value: payloadVal,
      source: 'supabase',
      resolvedByTier: 1,
      confidence: 1.0,
      isRequired: Boolean(field.isRequired),
    };
  }

  // 2b. Check profiles.raw_api_payload JSONB for any matching key
  if (candidateProfile?.raw_api_payload) {
    const payloadVal = resolveFromRawApiPayload(field, candidateProfile.raw_api_payload);
    if (payloadVal !== null && payloadVal !== undefined && payloadVal.trim().length > 0) {
      return {
        fieldId: field.fieldId,
        name: field.name,
        type: field.type,
        label: field.label,
        value: payloadVal,
        source: 'supabase',
        resolvedByTier: 1,
        confidence: 0.95,
        provenance: { family: 'unknown' as const, evidenceKind: 'candidate_profile', evidenceKey: field.fieldId },
        isRequired: Boolean(field.isRequired),
      };
    }
  }

  // 3. candidate_qa_bank by fingerprint
  const fingerprint = generateFingerprint(field.label, field.type);
  const normLabel = normalizeText(field.label);
  const normName = normalizeText(field.name);
  const normId = normalizeText(field.fieldId);
  const isEmailField = /email/i.test(`${normLabel} ${normName} ${normId}`);
  const isUrlField = /linkedin|website|portfolio|github|url|blog/i.test(normLabel);

  // Email fields must always use company email — never QA bank personal email cache
  if (isEmailField && candidateProfile) {
    const compEmail = (candidateProfile.company_email && candidateProfile.company_email.trim().length > 0)
      ? candidateProfile.company_email.trim()
      : getCompanyEmail(candidateProfile);
    if (compEmail) {
      return {
        fieldId: field.fieldId,
        name: field.name,
        type: field.type,
        label: field.label,
        value: compEmail,
        provenance: { family: 'contact_profile' as const, evidenceKind: 'candidate_profile', evidenceKey: 'company_email' },
        source: 'supabase',
        resolvedByTier: 1,
        confidence: 1.0,
        isRequired: Boolean(field.isRequired),
      };
    }
    return null;
  }

  try {
    const inMemoryQA = (candidateProfile as any)?._qaMap?.get(fingerprint);
    const exactAnswer = execution?.readExactQaAnswer
      ? await execution.readExactQaAnswer(applywizzId, fingerprint)
      : await getAnswer(applywizzId, fingerprint);
    const cachedQA = inMemoryQA || exactAnswer;
    if (cachedQA && cachedQA.value && cachedQA.value.trim().length > 0) {
      let rawVal = cachedQA.value.trim();

      // Reject non-URL values for URL fields, or normalize domain-only URLs
      if (isUrlField && !/^https?:\/\//i.test(rawVal)) {
        if (/linkedin\.com|github\.com|portfolio/i.test(rawVal)) {
          rawVal = `https://${rawVal.replace(/^\/+/, '')}`;
        } else {
          return null;
        }
      }

      // Reject generic fallback sentences from QA bank
      if (rawVal.includes('I possess relevant professional') || rawVal.includes('Throughout my career as a')) {
        return null;
      }

      let finalValue: string | null = rawVal;
      if (finalValue !== null && field.options && field.options.length > 0) {
        finalValue = matchBestOption(finalValue, field.options, field.label);
      }
      if (finalValue === null) return null;

      return {
        fieldId: field.fieldId,
        name: field.name,
        type: field.type,
        label: field.label,
        value: finalValue,
        provenance: { family: 'unknown' as const, evidenceKind: 'qa_bank', evidenceKey: fingerprint },
        source: 'supabase',
        resolvedByTier: 1,
        confidence: cachedQA.confidence ? Number(cachedQA.confidence) : 1.0,
        isRequired: Boolean(field.isRequired),
      };
    }
  } catch {
    // Ignore QA bank lookup error
  }

  // Tier 1 miss: detect corporate default trivia pattern and attach hint
  const hint = getCorporateDefaultHint(field.label, candidateProfile);
  if (hint) {
    (field as any).corporateDefaultHint = hint;
  }

  return null;
}

export const CORPORATE_DEFAULT_PATTERNS: Array<{
  pattern: RegExp;
  defaultHint: string;
}> = [
  { pattern: /interview(ed)?.*(before|previously|us|here)/i, defaultHint: 'No' },
  { pattern: /hear about us|referral source|how did you (find|learn)/i, defaultHint: 'LinkedIn or the first job board option available' },
  { pattern: /arbitration|dispute resolution|binding agreement|waive.*jury/i, defaultHint: 'Yes / agree / checked' },
  { pattern: /AI.*(policy|agreement|tool)|use of AI/i, defaultHint: 'Yes / agree / checked' },
  { pattern: /^county$/i, defaultHint: 'Derive from candidate city/state location' },
];

export function getCorporateDefaultHint(
  fieldLabel: string,
  profile?: ProfileRow | null
): string | null {
  const trimmed = (fieldLabel || '').trim();
  const match = CORPORATE_DEFAULT_PATTERNS.find((p) => p.pattern.test(trimmed));
  if (!match) return null;

  if (/^county$/i.test(trimmed)) {
    const loc =
      profile?.location ||
      ((profile as any)?.city ? `${(profile as any).city || ''}, ${(profile as any).state || ''}`.trim() : '');
    if (loc) {
      return `Derive from candidate city/state location: "${loc}"`;
    }
  }
  return match.defaultHint;
}

export default resolveTier1;
