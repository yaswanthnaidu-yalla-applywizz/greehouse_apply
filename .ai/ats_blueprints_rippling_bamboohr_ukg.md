# Multi-ATS Blueprint: Rippling, BambooHR, and UKG (UltiPro)

**Date:** 2026-11-25  
**Context:** Feasibility, Scanner Architecture, and Submitter Playwright Mechanics for extending `greenhouse_apply` beyond Greenhouse and Ashby.

---

## Executive Summary & Feasibility Matrix

| ATS Platform | Scanner Method | Submitter Type | CAPTCHA / Bot Defense | Guest Apply? | Implementation Feasibility | Recommended Priority |
|---|---|---|---|---|---|---|
| **Greenhouse** | Public REST Board API | Single-page HTML DOM | Email OTP (Fast REST / Zoho) | ✅ Yes | **Production Ready** | Shipped |
| **Ashby** | Public REST Posting API | Single-page React SPA | Cloudflare Turnstile / Passive | ✅ Yes | **Production Ready** | Shipped |
| **Rippling** | Public REST Board API (`api.rippling.com`) | Single-page React DOM (`data-testid`) | Passive Cloudflare Turnstile | ✅ Yes | **High / Straightforward** (Near Greenhouse parity) | 🟢 **Next Tier 1 Target** |
| **BambooHR** | Public REST List + Detail API | Single-page Inline Form | Google reCAPTCHA v2 checkbox + Honeypot | ✅ Yes | **Medium** (Gated by reCAPTCHA) | 🟡 **Tier 2 (Requires CAPTCHA routing)** |
| **UKG (UltiPro)** | JSON Search POST API (`LoadSearchResults`) | Auth0 Universal Login Wall (`signin-us.ultipro.com`) | Auth0 Account Authentication | ❌ No (Hard Login Wall) | **Hard / High Complexity** (Requires account bot) | 🔴 **Defer / Low Priority** |

---

## 1. Rippling ATS

### 1.1 Scanner Architecture (API Discovery)
- **Endpoint:** `GET https://api.rippling.com/platform/api/ats/v1/board/{company_slug}/jobs`
- **Authentication:** None required.
- **Headers:**
  ```http
  Accept: application/json
  User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64)
  ```
- **Response Schema:**
  ```json
  [
    {
      "uuid": "00dbe4a0-da1e-4696-8c15-d4724a402c42",
      "name": "Business Systems Developer",
      "url": "https://ats.rippling.com/rippling/jobs/00dbe4a0-da1e-4696-8c15-d4724a402c42",
      "department": { "id": "dep_123", "label": "Engineering" },
      "workLocation": { "id": "loc_456", "label": "San Francisco, CA" }
    }
  ]
  ```
- **Filter Engine Compatibility:** 100% compatible with existing `scraper/shared/filterEngine.ts`.
- **Harvesting Sample:** Tested against 12 live companies (`rippling`, `accelerant`, `franki`, `rsa-security`, `aalo-atomics`, `adelaide`, etc.), harvesting 975 jobs and 143 US tech positions in seconds.

### 1.2 Submitter Architecture (Playwright Form Filler)
- **Application Page URL Pattern:**
  `https://ats.rippling.com/{company_slug}/jobs/{uuid}/apply?jobBoardSlug={company_slug}&jobId={uuid}&step=application`
- **Entry Action:** Navigate to posting URL, click `button[data-testid="Apply now"]`.
- **DOM Field Selectors (Deterministic `data-testid`):**
  - **Resume Upload:** `input[data-testid="input-resume"]` (type `file`). Accepts `.pdf`, `.docx`. Triggering `setInputFiles` auto-parses candidate name, email, and phone.
  - **First Name:** `input[data-testid="input-first_name"]`
  - **Last Name:** `input[data-testid="input-last_name"]`
  - **Email:** `input[data-testid="input-email"]`
  - **Phone Number:** `input[data-testid="input-phone_number"]` (country dropdown defaults to US/detected locale).
  - **Location Autocomplete:** `input[placeholder="Location"]`. Typing triggers Google Places dropdown `[role="listbox"]`. Clicking first option sets hidden `externalPlaceId`.
  - **LinkedIn:** `input[data-testid="input-linkedin_link"]`
  - **SMS / Consent Radio Buttons:** Native `<input type="radio">` is hidden behind `aria-hidden="true"`. Must click visible container `[role="radiogroup"] [role="radio"]`.
  - **Submit Button:** `button[data-testid="Apply"]`. Starts `disabled`, dynamically becomes enabled when all required fields and resume upload complete.
- **Anti-Bot / CAPTCHA Behavior:**
  - Cloudflare Turnstile token validation runs in the background (`challenges.cloudflare.com/cdn-cgi/challenge-platform/...`).
  - Headless Chromium with standard browser flags passes cleanly without human intervention.
- **Submission Confirmation:**
  - Page navigates to `&step=confirmation`.
  - Header: `"You have successfully applied to {Job Title}"`.
- **Live Proof:** Live test application submitted end-to-end to `rippling/jobs/00dbe4a0-da1e-4696-8c15-d4724a402c42` with mock applicant `Alex Morgan`. Confirmation step verified.

---

## 2. BambooHR

### 2.1 Scanner Architecture (API Discovery)
- **List Endpoint:** `GET https://{company_subdomain}.bamboohr.com/careers/list`
- **Detail Endpoint:** `GET https://{company_subdomain}.bamboohr.com/careers/{job_id}/detail`
- **Authentication:** None required.
- **List Response Schema:**
  ```json
  {
    "meta": {},
    "result": [
      {
        "id": "185",
        "jobOpeningName": "Junior QA Engineer",
        "location": { "city": "Ottawa", "state": "ON" },
        "atsLocation": { "city": "Ottawa", "state": "ON", "country": "Canada" },
        "isRemote": null,
        "locationType": "1",
        "employmentStatusLabel": "Full-Time"
      }
    ]
  }
  ```
- **Detail Response Schema:**
  ```json
  {
    "result": {
      "jobOpening": {
        "jobOpeningName": "Junior QA Engineer",
        "description": "<p>Job description HTML...</p>",
        "datePosted": "2026-11-20",
        "jobOpeningShareUrl": "https://1valet.bamboohr.com/careers/185"
      }
    }
  }
  ```
- **Special Redirect Handling:**
  - 302 bounce to `www.bamboohr.com` means the subdomain is not a live tenant (synthetic 404).
  - 302 bounce to `/login.php` or account suspended paths means the board is private.

### 2.2 Submitter Architecture (Playwright Form Filler)
- **Application Page URL Pattern:** `https://{company_subdomain}.bamboohr.com/careers/{job_id}`
- **Entry Action:** Navigate to URL, click `button:has-text("Apply for This Job")`. Form expands inline on the same page.
- **Honeypot Trap (CRITICAL):**
  - BambooHR injects a honeypot field:
    `<input type="text" name="nickname_hpcsaf" id="nickname_hpcsaf" placeholder="Enter your text here">`
    inside container labeled `"Please leave this field blank"`.
  - **Rule:** Any automated form filler MUST explicitly ignore inputs with `_hp`, `nickname_`, or enclosed by `"leave this field blank"`. Filling this field causes silent form rejection.
- **DOM Field Selectors:**
  - **First Name:** `input#firstName` (name: `firstName`)
  - **Last Name:** `input#lastName` (name: `lastName`)
  - **Email:** `input#email` (name: `email`)
  - **Phone:** `input#phone` (name: `phone`)
  - **Address Fields (when present):**
    - Street: `input[name="streetAddress.value"]`
    - City: `input[name="city.value"]`
    - State: `select[name="state.value"]`
    - Zip: `input[name="zip.value"]`
    - Country: `select[name="countryId.value"]`
  - **Resume Upload:** `input[type="file"][aria-label="file-input"]`. Uploading sets hidden input `name="resumeFileId"`.
  - **Desired Pay:** `input#desiredPay`
  - **LinkedIn:** `input#linkedinUrl`
  - **Website:** `input#websiteUrl`
  - **Referred By:** `input#referredBy`
  - **EEOC Demographics:**
    - Gender: `select#genderId`
    - Ethnicity: `select#ethnicityId`
    - Veteran: `input#declineToAnswer`, `input#notVeteran`, `input#veteran`
  - **Submit Button:** `button[type="submit"]:has-text("Submit Application")`
- **Anti-Bot / CAPTCHA Behavior:**
  - **Google reCAPTCHA v2 Checkbox** (`sitekey=6LfZ4KEsAAAAAP7osErua7mOIzcdDjnUdaZfp08m`).
  - Present on 100% of tested public BambooHR forms.
  - Per system safety rules, reCAPTCHA cannot and must not be solved or bypassed by the agent. Applications on BambooHR require operator handoff (`manual:captcha`) or human-in-the-loop review.

---

## 3. UKG Pro (UltiPro)

### 3.1 Scanner Architecture (API Discovery)
- **Slug Format:** `<host>:<companyCode>:<boardGuid>` (e.g. `recruiting.ultipro.com:AME1058AMECS:fcdd5634-1774-41fd-982f-92b3b69e46c3`).
- **Hosts:** `recruiting.ultipro.com`, `recruiting2.ultipro.com`, `recruiting.ultipro.ca`.
- **Search Endpoint:** `POST https://{host}/{companyCode}/JobBoard/{boardGuid}/JobBoardView/LoadSearchResults`
- **Request Payload:**
  ```json
  {
    "opportunitySearch": {
      "Top": 50,
      "Skip": 0,
      "QueryString": "",
      "OrderBy": [{ "Value": "postedDateOpportunity", "PropertyName": "PostedDate", "Ascending": false }],
      "Filters": []
    },
    "matchCriteria": {
      "PreferredJobs": [],
      "Educations": [],
      "LicenseAndCertifications": [],
      "Skills": [],
      "hasNoLicenses": false,
      "SkippedSkills": []
    }
  }
  ```
- **Response Schema:**
  ```json
  {
    "totalCount": 142,
    "opportunities": [
      {
        "Id": "b7f72c3e-70ea-4004-a24b-f66ca64d8c5c",
        "Title": "Software Developer",
        "BriefDescription": "Designs, develops, tests, and maintains...",
        "PostedDate": "2026-10-16T00:00:00Z",
        "RequisitionNumber": "SOFTW001628",
        "JobCategoryName": "Information Technology",
        "FullTime": true,
        "Locations": [
          {
            "LocalizedName": "Illinois",
            "Address": { "City": "Chicago", "State": { "Code": "IL", "Name": "Illinois" }, "Country": { "Code": "USA" } }
          }
        ]
      }
    ]
  }
  ```
- **Detail URL:** `https://{host}/{companyCode}/JobBoard/{boardGuid}/OpportunityDetail?opportunityId={Id}`
- **Description Extraction:** The HTML embeds the opportunity JSON: `\"Description\":\"((?:[^\"\\\\]|\\\\.)*)\"`.

### 3.2 Submitter Architecture (Authentication Wall)
- **DOM Architecture:** Built using custom Web Components with Shadow DOM (`UKG-IGNITE-SHELL`, `UKG-BUTTON`, `UKG-CARD`).
- **Apply Button:** `<ukg-button data-automation="apply-now-button">Apply now</ukg-button>`.
- **The Login Wall (Hard Constraint):**
  - Clicking "Apply now" triggers an immediate 302 redirect to Auth0/Okta universal login:
    `https://signin-us.ultipro.com/u/login?state=...&orgname={companyCode}`
  - UKG does **not** support guest applications.
  - To submit an application, a candidate must:
    1. Register an account with email and password at `signin-us.ultipro.com`.
    2. Confirm their email address via verification link.
    3. Log in to establish an authenticated session.
    4. Complete a multi-step enterprise application wizard.
- **Feasibility Recommendation:** UKG is a high-effort integration. Because it requires pre-registered credentials per tenant or persistent Auth0 sessions, it should be deferred behind single-page ATS platforms (Rippling, BambooHR, Lever, Workable).

---

## 4. Harvested 10-Job Samples (Ready for Verification)

### Rippling Sample (10 Live Tech Jobs)
1. `https://ats.rippling.com/rippling/jobs/00dbe4a0-da1e-4696-8c15-d4724a402c42` — Business Systems Developer (San Francisco, CA)
2. `https://ats.rippling.com/rippling/jobs/14eb25e4-1e0e-43a0-aa31-e1291b5cfa3d` — Data Platform Lead (San Francisco, CA)
3. `https://ats.rippling.com/rippling/jobs/d0295861-5989-4089-9831-d8ec3c0db69c` — Senior Staff Software Engineer - AI (San Francisco, CA)
4. `https://ats.rippling.com/rippling/jobs/2d9fbb34-31ea-4279-b1d5-bc4beaf8ea82` — Senior Staff Software Engineer - Core Infrastructure (San Francisco, CA)
5. `https://ats.rippling.com/rippling/jobs/d6205739-0635-4674-8aa4-3c82542a27ff` — Staff Software Engineer - Search Platform (San Francisco, CA)
6. `https://ats.rippling.com/accelerant/jobs/d708d591-62f4-4191-8848-18e3845b4c10` — Senior Analytics Engineer (Remote - US)
7. `https://ats.rippling.com/franki/jobs/52c80917-0f81-43ee-9b04-a551ce27a20c` — Senior Backend Engineer (Austin, TX)
8. `https://ats.rippling.com/aalo-atomics/jobs/b2eb2ec5-7977-440d-b108-9dfc12658a5d` — Thermal Systems Engineer (Austin, TX)
9. `https://ats.rippling.com/rsa-security/jobs/ea4f7e2c-e1b0-4dbb-a454-9a4f6bb99bc5` — Principal Cloud Software Engineer (Bedford, MA)
10. `https://ats.rippling.com/adelaide/jobs/fcf29969-e70a-4a25-a1c6-1eec5784b80b` — Senior Software Engineer, Platform (New York, NY)

### BambooHR Sample (10 Live Tech Jobs)
1. `https://35n.bamboohr.com/careers/30` — Commissioning Engineer (All Levels) - Life Sciences (Raleigh, NC)
2. `https://3fs.bamboohr.com/careers/57` — Software Engineer, Infrastructure & Backend (Remote / Kranj)
3. `https://3fs.bamboohr.com/careers/43` — Technical Product Owner (Remote / Kranj)
4. `https://1valet.bamboohr.com/careers/185` — Junior QA Engineer (Ottawa, ON)
5. `https://1valet.bamboohr.com/careers/177` — Systems Analyst - Technical Support (Ottawa, ON)
6. `https://1valet.bamboohr.com/careers/189` — Systems Integration Support Technician (Vancouver, BC)
7. `https://100percentgroup.bamboohr.com/careers/111` — Retail Maintenance Engineer (Manchester, UK)
8. `https://17live.bamboohr.com/careers/740` — Jr./Sr. Site Reliability Engineer (Taipei)
9. `https://35n.bamboohr.com/careers/56` — Life Sciences Business Developer (Raleigh, NC)
10. `https://401auto.bamboohr.com/careers/2465` — IT Systems & Support Specialist (Cambridge, ON)

### UKG (UltiPro) Sample (10 Live Tech Jobs)
1. `https://recruiting.ultipro.com/AME1058AMECS/JobBoard/fcdd5634-1774-41fd-982f-92b3b69e46c3/OpportunityDetail?opportunityId=b7f72c3e-70ea-4004-a24b-f66ca64d8c5c` — Software Developer (Chicago, IL)
2. `https://recruiting.ultipro.com/AME1058AMECS/JobBoard/fcdd5634-1774-41fd-982f-92b3b69e46c3/OpportunityDetail?opportunityId=87bd44da-8ae9-4d34-b0c0-54bc7e8a9d45` — Senior Programmer Analyst (Chicago, IL)
3. `https://recruiting.ultipro.com/AME1095ACHM/JobBoard/c52f9a39-fdc5-4ae2-9eaf-cb8a7bda923e/OpportunityDetail?opportunityId=aeec764e-4be8-427d-9a1f-f30edc2ade49` — TE26P5 Lead Software Engineer (Washington DC)
4. `https://recruiting.ultipro.com/AME1095ACHM/JobBoard/c52f9a39-fdc5-4ae2-9eaf-cb8a7bda923e/OpportunityDetail?opportunityId=242a7fd7-f498-45bf-80f1-90e3633f3f26` — Senior Architect, API Platforms (Washington DC)
5. `https://recruiting.ultipro.com/AME1095ACHM/JobBoard/c52f9a39-fdc5-4ae2-9eaf-cb8a7bda923e/OpportunityDetail?opportunityId=341529c5-ccf5-449f-95eb-a0e19cbb9f65` — Senior Manager, Solution Architecture (Washington DC)
6. `https://recruiting.ultipro.com/AME1095ACHM/JobBoard/c52f9a39-fdc5-4ae2-9eaf-cb8a7bda923e/OpportunityDetail?opportunityId=9bf93685-61fb-41c4-b499-56c4aa029f60` — Solutions Architect (Washington DC)
7. `https://recruiting.ultipro.com/AME1095ACHM/JobBoard/c52f9a39-fdc5-4ae2-9eaf-cb8a7bda923e/OpportunityDetail?opportunityId=8f7f2b1c-c373-455d-b0ad-e2d43105ff7d` — TE11P5 Sr Cloud Engineer/Architect (Washington DC)
8. `https://recruiting.ultipro.com/AME1095ACHM/JobBoard/c52f9a39-fdc5-4ae2-9eaf-cb8a7bda923e/OpportunityDetail?opportunityId=0c32b95b-c299-46e2-9b24-1a3b567b545f` — TE59P2- Software Engineer (Washington DC)
9. `https://recruiting.ultipro.com/ANA1003ALOG/JobBoard/a4de26ba-aa2d-4502-9d0f-577ea07dc7ca/OpportunityDetail?opportunityId=327f7e9d-c535-4d13-ae19-286cd54389c0` — Sr. Software Engineer (Microservices, C++, Linux) (Salem, NH)
10. `https://recruiting.ultipro.com/AMG1002AMGC/JobBoard/f40ecd9c-1926-422b-82bf-5d5df3c0ad54/OpportunityDetail?opportunityId=fddc1eee-5b0b-4fff-8b9c-a76bc3ac1e72` — Software Reliability Engineer- Contract (Auburn Hills, MI)

---

## 5. Strategic Integration Recommendations

1. **Rippling is the Clear Winner for Next Implementation:**
   - Public JSON REST API returns entire board without auth.
   - React application form has deterministic `data-testid` selectors on 100% of inputs.
   - Clean headless Chromium passes Cloudflare Turnstile without challenge prompts.
   - No account creation required. Guest submission completes in seconds.
2. **BambooHR is a Viable Second Tier:**
   - REST API is fast and zero-token (`/careers/list` and `/careers/{id}/detail`).
   - Form fill is straightforward but has a honeypot (`nickname_hpcsaf`) that must be skipped.
   - Submission is gated by Google reCAPTCHA v2 checkbox; best suited for automated pre-filling with operator one-click human verification.
3. **UKG (UltiPro) Should Be Deprioritized:**
   - Scanning is viable via POST `LoadSearchResults`.
   - Submitter requires a complete account creation bot, email verification loop, and session manager for `signin-us.ultipro.com`.
   - Other platforms (e.g. Lever, Workable, SmartRecruiters) offer vastly higher ROI because they support guest submission.
