import { describe, it, expect } from 'vitest';
import { enforceCorporatePolicy, matchCorporatePolicy } from '../src/resolver/corporatePolicies.js';
import { resolveTier1 } from '../src/resolver/tier1Supabase.js';
import { buildSinglePrompt } from '../src/resolver/llmSynthesizer.js';
import type { ProfileRow } from '../src/db/profiles.js';
import type { ResolvedField, ScannedField } from '../src/types/index.js';

const baseProfile: ProfileRow = {
  applywizz_id: 'AWL-32876',
  client_name: 'Rajasekhar Reddy',
  first_name: 'Rajasekhar',
  last_name: 'Reddy',
  email: 'raja@example.com',
  phone: '5551234567',
  location: 'Overland Park, KS, United States',
  work_authorization: 'Other',
  requires_sponsorship: true,
  raw_api_payload: {
    additional_information: {
      zip_or_country: '66210, United States',
    },
  },
};

describe('Scanner and Resolver Fixes (2026-11-26)', () => {
  it('enforceCorporatePolicy preserves Yes when profile.requires_sponsorship is true', () => {
    const field: ScannedField = {
      fieldId: 'q1',
      name: 'q1',
      type: 'select',
      label: 'Will you require sponsorship from UNION for employment now or in the future (e.g, H1B visa)?',
      isRequired: true,
      options: ['Yes', 'No'],
    };
    const resolved: ResolvedField = {
      ...field,
      value: 'Yes',
      source: 'supabase',
      resolvedByTier: 1,
      confidence: 1.0,
    };
    const out = enforceCorporatePolicy(field, resolved, baseProfile);
    expect(out.value).toBe('Yes');
  });

  it('matchCorporatePolicy resolves US export controls to None of the above for non-immigrant visa holders', () => {
    const field: ScannedField = {
      fieldId: 'q2',
      name: 'q2',
      type: 'select',
      label: 'EXPORT CONTROLS - This position requires access to information and technology that is subject to U.S. export controls.',
      isRequired: true,
      options: ['A United States citizen or national', 'None of the above'],
    };
    expect(matchCorporatePolicy(field, baseProfile)).toBe('None of the above');
  });

  it('resolveTier1 extracts 5-digit zipcode for Zipcode label', async () => {
    const field: ScannedField = {
      fieldId: 'zip',
      name: 'zip',
      type: 'text',
      label: 'Zipcode',
      isRequired: true,
    };
    const res = await resolveTier1('AWL-32876', field, baseProfile);
    expect(res?.value).toBe('66210');
  });

  it('buildSinglePrompt includes relocation and absence rules for choice fields', () => {
    const prompt = buildSinglePrompt(
      {
        fieldId: 'spec',
        name: 'spec',
        type: 'select',
        label: 'Which specialization fits you best?',
        isRequired: true,
        options: ['Coaching quality', 'Frontline', 'Talent and development'],
      },
      {
        applywizzId: 'AWL-32876',
        clientName: 'Rajasekhar Reddy',
        email: 'raja@example.com',
        phone: '5551234567',
        location: 'Cincinnati, OH (Open to Relocate)',
        workAuthorization: 'Other',
        requiresSponsorship: true,
      } as any,
      '',
      { title: 'Engineer', company: 'Valence' },
      null
    );
    expect(prompt).toContain('Open to Relocate');
    expect(prompt).toContain('absence checks');
  });

  it('resolveTier1 falls back to linkedin_url when required github field lacks github_url', async () => {
    const profWithoutGithub: ProfileRow = {
      ...baseProfile,
      github_url: null,
      linkedin_url: 'https://www.linkedin.com/in/raja-reddy',
    };
    const field: ScannedField = {
      fieldId: 'gh',
      name: 'gh',
      type: 'text',
      label: 'GitHub Profile',
      isRequired: true,
    };
    const res = await resolveTier1('AWL-32876', field, profWithoutGithub);
    expect(res?.value).toBe('https://www.linkedin.com/in/raja-reddy');
  });

  it('resolveTier1 extracts zipcode from full_address', async () => {
    const profWithFullAddr: ProfileRow = {
      ...baseProfile,
      raw_api_payload: {
        additional_information: {
          full_address: '7134 Rice Street, Falls Church, VA, 22043, United States',
        },
      },
    };
    const field: ScannedField = {
      fieldId: 'zip',
      name: 'zip',
      type: 'text',
      label: 'Zip / Postal',
      isRequired: true,
    };
    const res = await resolveTier1('AWL-32876', field, profWithFullAddr);
    expect(res?.value).toBe('22043');
  });

  it('matchCorporatePolicy resolves drug screening and certification absence', () => {
    const drugField: ScannedField = {
      fieldId: 'drug',
      name: 'drug',
      type: 'select',
      label: 'As a condition of employment, are you willing to submit to a drug screening test?',
      isRequired: true,
      options: ['Yes', 'No'],
    };
    expect(matchCorporatePolicy(drugField, baseProfile)).toBe('Yes');

    const certField: ScannedField = {
      fieldId: 'cert',
      name: 'cert',
      type: 'textarea',
      label: 'Do you have any Cloud Security focused certifications? If yes, please list.',
      isRequired: true,
    };
    expect(matchCorporatePolicy(certField, baseProfile)).toBe('None');
  });
});
