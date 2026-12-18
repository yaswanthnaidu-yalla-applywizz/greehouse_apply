export const task1CaseCategories = [
  'apply-hidden-form',
  'optionality-mis-scan',
  'conditional-field',
  'custom-control',
  'missing-candidate-evidence',
  'uncertain-confirmation',
  'already-working-form',
] as const;

export type Task1CaseCategory = (typeof task1CaseCategories)[number];

export type Task1Case = {
  caseId: string;
  category: Task1CaseCategory;
  provenance: 'synthetic';
  expectedForm: string;
  expectedField: string | null;
  expectedOutcome: string;
  evidenceReference: string;
};

export const task1Cases = [
  {
    caseId: 'synthetic-apply-hidden-form',
    category: 'apply-hidden-form',
    provenance: 'synthetic',
    expectedForm: 'Application form appears after activating Apply.',
    expectedField: null,
    expectedOutcome: 'Continue scanning after Apply and capture the newly visible form.',
    evidenceReference: 'Synthetic reproduction of the Apply-hidden anchor failure in the baseline spec.',
  },
  {
    caseId: 'synthetic-optionality-mis-scan',
    category: 'optionality-mis-scan',
    provenance: 'synthetic',
    expectedForm: 'Form contains a required work-authorization question.',
    expectedField: 'Work authorization',
    expectedOutcome: 'Record the field as required and block completion until it has a supported answer.',
    evidenceReference: 'Synthetic reproduction of the optionality-mis-scan anchor failure in the baseline spec.',
  },
  {
    caseId: 'synthetic-conditional-field',
    category: 'conditional-field',
    provenance: 'synthetic',
    expectedForm: 'Selecting an answer reveals a dependent follow-up field.',
    expectedField: 'Conditional follow-up',
    expectedOutcome: 'Rescan the visible form and include the revealed field in required-field checks.',
    evidenceReference: 'Synthetic conditional-field fixture; no production form evidence is claimed.',
  },
  {
    caseId: 'synthetic-custom-control',
    category: 'custom-control',
    provenance: 'synthetic',
    expectedForm: 'Form uses a custom searchable choice control.',
    expectedField: 'Searchable choice',
    expectedOutcome: 'Select an exact listed option and verify the control reflects that selection.',
    evidenceReference: 'Synthetic custom-control fixture; no production form evidence is claimed.',
  },
  {
    caseId: 'synthetic-missing-candidate-evidence',
    category: 'missing-candidate-evidence',
    provenance: 'synthetic',
    expectedForm: 'Form requires a candidate-specific eligibility answer.',
    expectedField: 'Eligibility answer',
    expectedOutcome: 'Leave the answer unresolved and require review when candidate evidence is absent.',
    evidenceReference: 'Synthetic missing-evidence fixture; no candidate profile or resume is included.',
  },
  {
    caseId: 'synthetic-uncertain-confirmation',
    category: 'uncertain-confirmation',
    provenance: 'synthetic',
    expectedForm: 'Submission returns without a definitive confirmation signal.',
    expectedField: null,
    expectedOutcome: 'Keep the result unconfirmed until authoritative confirmation evidence is observed.',
    evidenceReference: 'Synthetic confirmation fixture; no production submission is claimed.',
  },
  {
    caseId: 'synthetic-already-working-form',
    category: 'already-working-form',
    provenance: 'synthetic',
    expectedForm: 'Ordinary supported form exposes its fields before submission.',
    expectedField: null,
    expectedOutcome: 'Preserve the existing successful scan, fill, and confirmation path.',
    evidenceReference: 'Synthetic control fixture for a working form; no production success is claimed.',
  },
] satisfies readonly Task1Case[];

export type Task1AnswerAuditEntry = {
  auditId: string;
  caseId: string;
  field: string;
  support: 'supported' | 'unsupported' | 'ambiguous';
  evidenceReference: string;
};

export const task1AnswerAudit = [
  {
    auditId: 'synthetic-answer-supported',
    caseId: 'synthetic-missing-candidate-evidence',
    field: 'Work authorization',
    support: 'supported',
    evidenceReference: 'Synthetic evidence fixture explicitly contains a matching answer.',
  },
  {
    auditId: 'synthetic-answer-unsupported',
    caseId: 'synthetic-missing-candidate-evidence',
    field: 'Prior employment at this company',
    support: 'unsupported',
    evidenceReference: 'Synthetic evidence fixture contains no answer for this field.',
  },
  {
    auditId: 'synthetic-answer-ambiguous',
    caseId: 'synthetic-missing-candidate-evidence',
    field: 'Sponsorship requirement',
    support: 'ambiguous',
    evidenceReference: 'Synthetic evidence fixture contains conflicting signals.',
  },
] satisfies readonly Task1AnswerAuditEntry[];
