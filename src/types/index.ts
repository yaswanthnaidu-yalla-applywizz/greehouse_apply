/**
 * @fileoverview Core TypeScript domain definitions and data contracts for the Greenhouse
 * Job Application Automation System (V1).
 *
 * References:
 * - 02-trd.md (Technical Requirements Document)
 * - 05-backend-schema.md (Backend Schema & Data Specifications)
 * - 06-implementation.md (Implementation Plan)
 */

// ============================================================================
// Branch 1: Playwright Unique Link DOM Scanned Field & Template Schemas
// ============================================================================

/**
 * Permitted input control types detected on Greenhouse application forms.
 */
export type ScannedFieldType =
  | 'text'
  | 'date'
  | 'textarea'
  | 'select'
  | 'radio'
  | 'checkbox'
  | 'file'
  | 'location_autocomplete'
  | 'url';

export type FieldClassification = 'answerable' | 'system_field' | 'system_widget';
export type FieldFamily =
  | 'contact_profile' | 'employer_history' | 'work_authorization' | 'sponsorship'
  | 'legal_history' | 'agreement_consent' | 'workplace_preference' | 'residence'
  | 'compensation' | 'demographics' | 'availability_education' | 'creative' | 'system' | 'cover_letter' | 'unknown';
export interface FieldIntent { family: FieldFamily; qualifier?: string }
export interface JobPostingFacts { location?: string; locations?: string[]; raw?: Record<string, unknown> }
export interface ResolutionProvenance {
  family: FieldFamily;
  evidenceKind?: string;
  evidenceKey?: string;
  policyId?: string;
  choiceMatch?: string;
  confidence?: number;
}

/**
 * Additional DOM context metadata captured during form scraping.
 */
export interface ScannedFieldMetadata {
  /** CSS selector used by Playwright to locate the element */
  selector?: string;
  /** Native HTML input type when available (for example, date or tel) */
  inputType?: string;
  /** Input placeholder captured from the live form */
  placeholder?: string;
  /** Form's recognizable expected date representation, when detectable */
  expectedDateFormat?: string;
  /** Grouping section name (e.g., 'Personal Information', 'Demographics') */
  section?: string;
  /** Field identifier upon which this conditional field depends */
  dependsOn?: string;
  /** Option or toggle value on parent field that triggers this field's visibility */
  triggerValue?: string;
  /** Multiple option values on parent field that trigger this field's visibility */
  triggerValues?: string[];
  /** Flag indicating if multiple parents or conflicting triggers reveal this field */
  ambiguousAttribution?: boolean;
  /** Operator uploaded document filename */
  filename?: string;
  /** Storage path in Supabase Storage or local cache */
  storagePath?: string;
  /** Temporary signed URL for download or preview */
  url?: string;
  /** Indicates the file was manually uploaded by an operator */
  isOperatorUploaded?: boolean;
  /** ISO timestamp when operator uploaded the file */
  uploadedAt?: string;
  /** File size in bytes */
  size?: number;
}

/**
 * Represents a single scanned form question/field extracted from the Greenhouse DOM.
 */
export interface ScannedField {
  /** Unique normalized identifier for the field */
  fieldId: string;
  /** HTML input name attribute (e.g., 'first_name', 'job_application[answers][123]') */
  name: string;
  /** Form control type */
  type: ScannedFieldType;
  /** Human-readable label displayed on the form (with trailing asterisks stripped) */
  label: string;
  /** Whether the field is mandatory for submission */
  isRequired: boolean;
  required?: boolean;
  is_required?: boolean;
  corporateDefaultHint?: string;
  /** Extracted option labels/values for dropdown (select) and radio button groups */
  options?: string[];
  /** Whether the option list is exhaustive; false means the live control must validate the answer. */
  optionsComplete?: boolean;
  /** Optional metadata containing selector and section hierarchy */
  metadata?: ScannedFieldMetadata;
  classification?: FieldClassification;
  intent?: FieldIntent;
}

/**
 * Represents the complete form schema extracted for a unique Greenhouse job posting URL.
 */
export interface ScannedJobTemplate {
  /** Canonical job posting URL */
  jobUrl: string;
  /** Extracted company name */
  companyName: string;
  /** Extracted job title */
  jobTitle: string;
  /** Array of all scanned form fields */
  fields: ScannedField[];
  /** ISO timestamp when the job posting was scanned */
  scannedAt: string;
  /** Flag indicating if the job posting has closed or returns a 404 */
  isExpired: boolean;
  ats?: 'greenhouse' | 'ashby' | 'lever';
  jobPostingLocation?: string;
  jobPostingFacts?: JobPostingFacts;
}

// ============================================================================
// Branch 2: ApplyWizz Candidate Profile Schemas
// ============================================================================

/**
 * Academic credential record within candidate profile.
 */
export interface CandidateEducation {
  /** Name of the university or academic institution */
  institution: string;
  /** Degree attained or pursued (e.g., "Bachelor of Science", "Master of Science") */
  degree: string;
  /** Academic major or field of study (e.g., "Computer Science") */
  fieldOfStudy: string;
  /** Graduation year (e.g., "2024") */
  graduationYear: string;
}

/**
 * Professional work experience record within candidate profile.
 */
export interface CandidateWorkExperience {
  /** Company or employer organization name */
  company: string;
  /** Job title / position held */
  title: string;
  /** Start date string (e.g., "01/2022") */
  startDate: string;
  /** End date string or "Present" */
  endDate: string;
  /** Detailed summary of accomplishments and duties */
  description: string;
}

/**
 * Demographic and survey preferences from ApplyWizz additional information.
 */
export interface CandidateDemographics {
  gender?: string;
  isHispanicLatino?: string;
  raceEthnicity?: string;
  veteranStatus?: string;
  disabilityStatus?: string;
  willingToRelocate?: boolean;
  canWorkInOffice?: boolean;
  salaryRange?: string;
  yearsOfExperience?: string;
  currentRole?: string;
}

/**
 * Rich candidate profile retrieved from the ApplyWizz Client API.
 */
export interface ApplyWizzProfile {
  /** Unique candidate identifier (e.g., "AWL-36144") */
  applywizzId: string;
  /** Full name of the candidate */
  clientName: string;
  /** Candidate first name */
  firstName: string;
  /** Candidate last name */
  lastName: string;
  /** Primary contact email address */
  email: string;
  /** Primary contact phone number */
  phone: string;
  /** Primary residential location (City, State / Country) */
  location: string;
  /** Primary residential country (e.g., "India", "United States") */
  country?: string;
  /** Primary phone country calling code (e.g., "+91", "+1") */
  countryCode?: string;
  /** Candidate LinkedIn profile URL */
  linkedinUrl: string;
  /** Optional portfolio / personal website URL */
  websiteUrl?: string;
  /** Optional GitHub profile URL */
  githubUrl?: string;
  /** Work authorization status (e.g., "US Citizen", "Green Card", "H1B", "F1 OPT") */
  workAuthorization: string;
  /** Whether the candidate requires employer visa sponsorship */
  requiresSponsorship: boolean;
  /** Chronological academic history */
  education: CandidateEducation[];
  /** Chronological professional employment history */
  workExperience: CandidateWorkExperience[];
  /** Remote URL to download master PDF resume */
  resumeUrl: string;
  /** Local filesystem path where the downloaded PDF resume is stored */
  localResumePath: string;
  /** Optional demographic and survey metadata */
  demographics?: CandidateDemographics;
  /** Raw extracted text from candidate resume */
  resumeText?: string;
  /** Structured facts (experience, skills, projects) extracted from resume */
  resumeFacts?: any;
  /** Assigned Career Associate email address */
  ca_email?: string | null;
  caEmail?: string | null;
  raw_api_payload?: Record<string, any> | null;
  zoho_connected?: boolean;
}

/**
 * Type alias for ApplyWizzProfile providing explicit candidate terminology.
 */
export type ApplyWizzCandidateProfile = ApplyWizzProfile;

/**
 * Represents a single job assignment mapped to a candidate in the CSV.
 */
export interface CandidateJobRecord {
  /** Original raw job URL from CSV */
  rawUrl: string;
  /** Canonical normalized Greenhouse URL */
  canonicalUrl: string;
  /** Batch date string */
  date: string;
  /** Internal job match score */
  score: string | number;
  /** Internal scored job reference ID */
  scoredJobId: string;
  /** Status in CSV (e.g., 'PENDING') */
  status: string;
  taskId?: string;
}

/**
 * Segregated candidate record linking candidate profile with all assigned jobs.
 */
export interface CandidateSegment {
  /** Unique candidate identifier */
  applywizzId: string;
  /** Candidate full name */
  clientName: string;
  /** Candidate profile details synced from ApplyWizz API or local cache */
  profile?: ApplyWizzCandidateProfile;
  /** List of job postings assigned to this candidate */
  jobs: CandidateJobRecord[];
  /** Total number of assigned jobs */
  totalJobs: number;
  /** ISO timestamp when the candidate segment was processed */
  syncedAt: string;
}

export interface IngestFilterApplication {
  applywizzId: string;
  jobUrl: string;
}

export interface IngestFilterReport {
  clearanceLinks: string[];
  excludedCompanyApplications: IngestFilterApplication[];
  latestEmployerApplications: IngestFilterApplication[];
  filteredOutApplications: IngestFilterApplication[];
}

// ============================================================================
// Multi-Tier Answer Resolution & Queue Schemas
// ============================================================================

/**
 * Granular source attribution tags indicating how an answer was resolved:
 * - 'supabase': Resolved via Tier 1 profile direct match or exact QA bank lookup.
 * - 'resume_parse': Resolved via Tier 2 parsed resume cache/extractor.
 * - 'fuzzy_match': Resolved via Tier 3 Fuse.js match against QA bank.
 * - 'api': Resolved via Tier 4 ApplyWizz live API refetch.
 * - 'ai': Synthesized via Tier 5 LLM.
 * - 'manual': Modified directly by operator.
 * - 'unresolved': Could not be resolved by any tier.
 */
export interface ResolutionExecution {
  mode?: 'live' | 'dry-run' | 'shadow' | 'evaluation' | 'autobots';
  optionalPolicy?: 'known-only';
  recordDecision?: (decision: any) => void;
  readExactQaAnswer?: (applywizzId: string, fingerprint: string) => Promise<{ value: string; confidence?: number } | null>;
  resolveRequiredTier5?: (input: { applywizzId: string; fields: ScannedField[]; profile: import('../db/profiles.js').ProfileRow; jobContext: { companyName: string; jobTitle: string; jobUrl?: string; role?: string }; resumeText: string; jobDescription: string }) => Promise<ResolvedField[]>;
  semanticSearchAdapters?: SemanticSearchAdapters;
}

export interface SemanticSearchAdapters {
  embedTexts: (texts: string[]) => Promise<Array<number[] | null>>;
  // Evaluation callers must bind this query to the same read-only evidence session.
  matchCandidateQa: (args: {
    queryVector: number[];
    matchApplywizzId: string;
    matchThreshold: number;
    matchCount: number;
  }) => Promise<{
    data: Array<{ question_label?: unknown; value?: unknown; similarity?: unknown }> | null;
    error?: { message?: string } | null;
  }>;
}

export type SourceTag =
  | 'supabase'
  | 'resume_parse'
  | 'semantic'
  | 'fuzzy_match'
  | 'api'
  | 'ai'
  | 'manual'
  | 'policy'
  | 'unresolved';

export type AnswerSource = SourceTag;

/**
 * Represents a resolved form answer for a specific candidate and job field.
 */
export interface ResolvedField {
  /** Unique field identifier corresponding to ScannedField.fieldId */
  fieldId: string;
  /** Form input name corresponding to ScannedField.name */
  name: string;
  /** Form input type corresponding to ScannedField.type */
  type: string;
  /** Human-readable field label */
  label: string;
  /** The populated answer value (or selected option) */
  value: string;
  /** Scanned form options for choice controls */
  options?: string[];
  /** Whether options is exhaustive; false means submission must validate against the live control. */
  optionsComplete?: boolean;
  /** Captured form-control hints for rendering and submission. */
  metadata?: ScannedFieldMetadata;
  /** Granular source attribution tag */
  source: SourceTag;
  /** Tier that resolved the answer (1-5), or null if unresolved */
  resolvedByTier: 1 | 2 | 3 | 4 | 5 | null;
  /** Confidence score between 0.0 and 1.0 */
  confidence: number;
  /** Flag indicating if the operator has modified this field manually */
  isEdited?: boolean;
  /** Carried over from the scanned field; drives the required-marker in the dashboard */
  isRequired?: boolean;
  /** Optional hint for corporate default answer injection at Tier 5 */
  corporateDefaultHint?: string;
  provenance?: ResolutionProvenance;
  /** Immutable Tier 5 model lineage for later answer review. */
  tier5Provenance?: Tier5Provenance;
  /** Real-time in-browser remediation incident record if resolved or attempted by submitter AI agent. */
  remediation?: FieldRemediationReport;
}

export interface FieldRemediationReport {
  issueFaced: string;
  issueFixed: string;
  status: 'resolved' | 'failed_closed';
  attemptedAt: string;
  controlType: string;
  liveOptions?: string[];
  failureReason?: string;
}

export interface Tier5ModelAttempt {
  model: string;
  status: 'accepted' | 'rejected' | 'error';
  confidence?: number;
  promptTokens?: number;
  completionTokens?: number;
  cost?: number;
  error?: string;
}

export interface Tier5Provenance {
  /** Stable SHA-256(label|type) fingerprint. */
  fieldKey: string;
  winningModel: string;
  attempts: Tier5ModelAttempt[];
}

/**
 * Application processing status in the review queue.
 */
export type ApplicationStatus =
  | 'READY_FOR_REVIEW'
  | 'APPROVED'
  | 'DRY_RUN_COMPLETE'
  | 'QUEUED'
  | 'APPLYING'
  | 'APPLIED'
  | 'FAILED'
  | 'RETRY'
  | 'EXPIRED'
  | 'OTP_REQUIRED'
  | 'EMAIL_PROOF_PENDING'
  | 'SKIPPED'
  | 'FILTERED_OUT';


/**
 * Segregated candidate job queue item rendered in the operator dashboard.
 */
export interface CandidateJobQueueItem {
  /** Unique candidate identifier */
  applywizzId: string;
  /** Candidate full name */
  clientName: string;
  /** Greenhouse job posting URL */
  jobUrl: string;
  /** Company name */
  companyName: string;
  /** Job title */
  jobTitle: string;
  /** Queue state */
  status: ApplicationStatus;
  /** Form fields with resolved answers and source tags */
  formFields: ResolvedField[];
}

/**
 * Application record representation pairing candidate and resolved form questions.
 */
export interface CandidateJobApplication {
  /** Unique candidate identifier */
  applywizzId: string;
  /** Candidate full name */
  candidateName: string;
  /** Greenhouse job posting URL */
  jobUrl: string;
  /** Company name */
  companyName: string;
  /** Job title */
  jobTitle: string;
  /** Application state */
  status: ApplicationStatus;
  /** List of resolved fields */
  resolvedFields: ResolvedField[];
  /** Assigned Career Associate email */
  assignedCaEmail?: string | null;
  taskId?: string | null;
  ats?: 'greenhouse' | 'ashby' | 'lever';
}

// ============================================================================
// Input Ingestion CSV Row Schema
// ============================================================================

/**
 * Raw row structure from `greenhouse_only_applywizz_prod(in).csv`.
 */
export interface InputJobRow {
  /** Batch ingestion date string */
  Date: string;
  /** Unique candidate identifier */
  'Applywizz ID': string;
  /** Candidate full name */
  'Client Name': string;
  /** Target Greenhouse job posting URL */
  url: string;
  /** Internal job match score */
  score: string | number;
  /** Scored job reference identifier */
  scored_jobId: string;
  /** Processing status flag */
  status: string;
}
