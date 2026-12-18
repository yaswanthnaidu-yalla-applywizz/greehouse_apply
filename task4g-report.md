# Task 4G adapter report

Goal: export a safe, versioned Greenhouse native-control adapter for an Autobots-owned caller `Page`.

- Base: `22d34f138f60bb0c2db8d805153e3c0f2ea93a5b`.
- Commit: `4ebd168730546d0b7e35af2b08ec14807f946efd` (`feat(agent): export safe page-level Greenhouse adapter`).
- Public package: `@applywizz/greenhouse-page-adapter`, contract version 1, exact Playwright peer `1.62.1`.
- Root exports: `createGreenhousePageAdapter`, `PageControlTarget`, `StaleObservationError`, `UnsupportedControlError`, and `InvalidCommitValueError`.
- Contracts subpath: `@applywizz/greenhouse-page-adapter/contracts` exports the version, control snapshots, observation, and resolved-value types.
- Adapter methods: `bindControl({referenceId, locator})`, `observe(target)`, and `commitField({target, observation, value})`.
- Build: `npm run build:autobots-adapter`. Pack: `npm pack ./packages/greenhouse-page-adapter --pack-destination <local-dir>`.
- Artifact: `C:\Users\yaswa\AppData\Local\Temp\greenhouse-page-adapter-task4g\applywizz-greenhouse-page-adapter-1.0.0.tgz` (4,821 bytes; SHA-1 `420c62a5d8075ee8f3f4f7443f11bbed03f86166`).
- Packed files: package manifest, npm-included README, `dist/pageAdapter.{js,d.ts}`, and `dist/contracts.{js,d.ts}`. No app source or environment files.
- Verification: adapter build passed; G `npm run typecheck` passed; controlled headless DOM suite passed 11/11 on Chromium for Playwright 1.62.1; staged `git diff --cached --check` passed.
- Tests cover one-target mutation/readback, stale observation and choice rejection, repeated labels via exact caller locator, checkbox/radio/select, in-memory upload, unsupported passwords, disabled control, ambiguous labels, and rejected readback.
- Limits: native visible controls only. Caller retains Page/browser lifecycle, answer resolution, full-page fresh observation after each action, and final-submit policy. No real ATS run or production parity is claimed; custom controls remain for the generic captain. File upload accepts caller-authorized bytes only.
- Existing production submitter/scanner code was not changed. The four pre-existing Task2 untracked artifacts remain untouched.

- Graphify query failed because its configured Python executable returned Access denied; the refresh attempt emitted a skill/package version mismatch warning and was not verified to completion.

## Adapter review fix round

- Upload constraints: the adapter now checks the native `accept` list (case-insensitive extension, exact MIME, and MIME wildcard matching) and enforces configurable `maxUploadBytes` with a 20 MiB default before setting files. It accepts one in-memory file per commit, rejects malformed array-shaped input, and reports uncommitted if file constraints change during the action. README documents the option and behavior.
- DOM race: reproduced replacement of the observed input during its pre-action state read. The prior locator action could resolve a replacement element; commits now retain the physical `ElementHandle` from observation, validate and act on that same node, and reject when it detaches. Post-action readback also stays on that node. No claim is made that arbitrary page handlers are atomic.
- Race reproduction output: `Locator re-resolved to and filled the replacement node.` The adapter regression now rejects this same replacement during commit.
- Regression evidence: before the fix, the added upload test failed with `Missing expected rejection (InvalidCommitValueError)` for a `.txt` upload into `.pdf, application/*`. After the fix, the controlled suite passed 14/14, including wrong accept, oversize, malformed multi-value, accepted MIME wildcard, replacement node rejection, and post-action accept mutation.
- Verification after the final source edits: `npm.cmd run build:autobots-adapter` passed; `npm.cmd run typecheck` passed; `git diff --check` passed. The controlled DOM suite used the installed Chrome executable because the worktree Playwright browser cache was absent; the checked-in test remains browser-path agnostic.
- Regenerated package: `C:\Users\yaswa\AppData\Local\Temp\greenhouse-page-adapter-task4g\applywizz-greenhouse-page-adapter-1.0.0.tgz`; SHA-1 `daa4b358544790a69c459e7a27376f64c40fce6b`; SHA-256 `27D2A15435F7EE8CDC155341EB279B0EA0C1E0B5F2756B606623D20232F1FA64`. Archive listing contains only package manifest, README, and built contracts/adapter JS and declarations.

## Task 4G literal-newline repair

- Correction: the prior final-format source contained literal `\n` separators, so its recorded green checks did not validate that committed source. Reproduced `npm EJSONPARSE`; the adapter DOM test file had the same syntax corruption.
- Repaired only newline formatting in the seven Task 4G source/config/test files. No behavior or assertions changed. Commit: `bb776e68dc8406c2329c3a11b4124a771aceb804`.
- On that committed HEAD: `npm run build:autobots-adapter` passed; `npm run typecheck` passed; `node --import tsx --test tests/autobotsPageAdapter.test.ts` passed 11/11; `git diff --check` passed.
- Regenerated artifact: `C:\Users\yaswa\AppData\Local\Temp\greenhouse-page-adapter-task4g\applywizz-greenhouse-page-adapter-1.0.0.tgz`; SHA-1 `428251751d125db5fe276b0025b9d8e06305b46d`; SHA-256 `E56B429CD340AB128A8633D1A104245ABC41928B830F22CBAC57751F99F99240`.
- Tarball contains only `package.json`, `README.md`, and `dist/{contracts,pageAdapter}.{js,d.ts}`. Existing untracked Task 2 artifacts were untouched.
