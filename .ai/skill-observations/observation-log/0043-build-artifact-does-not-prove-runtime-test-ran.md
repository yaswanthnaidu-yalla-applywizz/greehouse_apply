---
id: 43
title: "Build artifact verification must be separated from runtime test execution"
status: open
type: internal
skill: [principle-prove-it-works, verify-greenhouse-apply]
proposes_skill: []
target_file: []
siblings_checked: "No skill-family registry exists in this project anchor; verification and project workflow skills checked, both apply to distinguishing build/package evidence from executed runtime behavior."
area: "Checkpoint reporting and runtime verification"
date: 2026-12-03
session_context: "A multi-repository implementation checkpoint had a built, hashed package and documented browser test command, but the browser test was not started before the work window ended."
parked_until:
resolved:
resolution:
reference: ".ai/local-mcp-agent-handoff.md"
---

**Issue:** A package can be built and its hash verified while the runtime test that would establish behavior remains unstarted. A handoff that places both facts near each other can make the build appear to prove the runtime path.

**Suggested improvement:** Record build/package verification and test execution as separate evidence fields. State explicitly when a test is pending, and resume by running the exact documented command before making behavior claims.

**Principle:** Artifact integrity and runtime behavior are different claims and need separate evidence.
