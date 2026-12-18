import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { matchCorporatePolicy } from '../src/resolver/corporatePolicies.js';

describe('corporatePolicies Batch 1 fixes', () => {
  const baseProfile: any = {
    applywizz_id: 'AWL-TEST',
    work_authorization: 'F1',
    requires_sponsorship: true,
    us_work_authorized: true,
  };

  it('answers No to post-employment restrictions', () => {
    const res = matchCorporatePolicy(
      {
        fieldId: 'q1',
        label: 'Please indicate below (yes or no) if you are subject to any post-employment restrictions from any current or former employers.',
        type: 'select',
        options: ['Yes', 'No'],
        isRequired: true,
      },
      baseProfile
    );
    assert.equal(res, 'No');
  });

  it('answers No to current Twitch/Amazon employee and prior Amazon application', () => {
    assert.equal(
      matchCorporatePolicy({ fieldId: 'q2', label: 'Are you currently a Twitch employee?', type: 'select', options: ['Yes', 'No'], isRequired: true }, baseProfile),
      'No'
    );
    assert.equal(
      matchCorporatePolicy({ fieldId: 'q3', label: 'Are you a current employee with Amazon or any Amazon subsidiary (outside of Twitch)?', type: 'select', options: ['Yes', 'No'], isRequired: true }, baseProfile),
      'No'
    );
    assert.equal(
      matchCorporatePolicy({ fieldId: 'q4', label: 'Have you previously applied to Amazon or any Amazon subsidiary?', type: 'select', options: ['Yes', 'No'], isRequired: true }, baseProfile),
      'No'
    );
  });

  it('answers immediate legal eligibility and H-1B 6-year history from profile', () => {
    assert.equal(
      matchCorporatePolicy({ fieldId: 'q5', label: 'If offered employment by Amazon, would you be legally eligible to begin employment immediately?', type: 'select', options: ['Yes', 'No'], isRequired: true }, baseProfile),
      'Yes'
    );
    assert.equal(
      matchCorporatePolicy({ fieldId: 'q6', label: 'Have you held H-1B status, or had an H-1B petition approved on your behalf, within the preceding 6 years?', type: 'select', options: ['Yes', 'No'], isRequired: true }, baseProfile),
      'No'
    );
    assert.equal(
      matchCorporatePolicy({ fieldId: 'q6b', label: 'Have you held H-1B status, or had an H-1B petition approved on your behalf, within the preceding 6 years?', type: 'select', options: ['Yes', 'No'], isRequired: true }, { ...baseProfile, work_authorization: 'H1B' }),
      'Yes'
    );
  });

  it('answers Yes to future opportunities consideration and 50-mile onsite with relocation', () => {
    assert.equal(
      matchCorporatePolicy({ fieldId: 'q7', label: 'Would you like to be considered for future opportunities at Twitch when you apply?', type: 'select', options: ['Yes', 'No'], isRequired: true }, baseProfile),
      'Yes'
    );
    assert.equal(
      matchCorporatePolicy({ fieldId: 'q8', label: 'REGENT is located in North Kingstown, Rhode Island. Are you either located within a 50 mile radius or available to work on-site with relocation support?', type: 'select', options: ['Yes', 'No'], isRequired: true }, baseProfile),
      'Yes'
    );
  });
});
