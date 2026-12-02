# Greenhouse page adapter

This package exposes the versioned in-process adapter for a caller-owned Playwright `Page`.

- Import `createGreenhousePageAdapter`, `PageControlTarget`, and adapter errors from `@applywizz/greenhouse-page-adapter`.
- Import wire-safe snapshots and values from `@applywizz/greenhouse-page-adapter/contracts`.
- Build from the Greenhouse repository with `npm run build:autobots-adapter`.
- Pack the allowlisted artifact with `npm pack packages/greenhouse-page-adapter --pack-destination <local-artifact-directory>`.
- The package declares `playwright` `1.62.1` as a peer and includes only its `dist/` output in the tarball.

The caller supplies the Page and exact visible control Locator, owns field resolution and full-page observation, and performs a full fresh observation after each commit. This adapter does not create or navigate pages, resolve answers, access databases, submit forms, or accept filesystem paths. Resume uploads use caller-provided bytes in memory.\n
