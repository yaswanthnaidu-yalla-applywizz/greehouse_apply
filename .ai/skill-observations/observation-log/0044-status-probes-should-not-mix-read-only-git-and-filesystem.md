---
id: 44
title: "Checkpoint status probes should separate repository trust failures from filesystem reads"
status: actioned
type: internal
skill: [show-me-your-work]
proposes_skill: []
target_file: []
siblings_checked: "No skill-family registry exists in this project anchor; show-me-your-work is the directly relevant workflow skill and no sibling shares this checkpoint evidence requirement."
area: "Multi-checkout checkpoint evidence collection"
date: 2026-12-03
session_context: "Git status and HEAD reads from three temporary implementation worktrees were refused by Git safe.directory ownership checks, while a combined probe also listed files and created mixed evidence."
parked_until:
resolved: 2026-12-03
resolution: "Checkpoint procedure narrowed to recording the known checkout pointers and reporting the ownership refusal as an evidence limit; no repository trust settings or worktree contents were changed."
reference: ".ai/local-mcp-agent-handoff.md"
---

**Issue:** Combining filesystem inspection with Git status/HEAD commands obscures which evidence succeeded when Git rejects a temporary checkout for ownership. It can also tempt a global safe.directory change unrelated to the checkpoint.

**Suggested improvement:** Keep filesystem listing and Git metadata reads separate. If Git refuses a temporary checkout, report the exact evidence limit and preserve the checkout instead of broadening trust settings.

**Principle:** A checkpoint should label partial evidence precisely and avoid changing global trust configuration just to improve its report.
