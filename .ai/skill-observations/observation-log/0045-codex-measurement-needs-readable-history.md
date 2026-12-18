---
id: 45
title: "Codex repository measurement needs readable temporary history"
status: actioned
type: internal
skill: [repo-quality-evaluation-measure-ext]
proposes_skill: []
target_file: []
siblings_checked: "This applies to the installed measurement skill's Codex provider. The Claude provider uses a different file tool and session setup."
area: "Windows sandbox compatibility and model evidence"
date: 2026-12-18
session_context: "Initial GPT-6.2 Sol reports marked both lanes scored even when the model reported unreadable source or history. The final rerun measured both after adapting the prompts to read-only shell commands and inheriting the disposable workspace ACL."
parked_until:
resolved: 2026-12-18
resolution: "Applied the fixes in a temporary skill copy. Verified the resulting report against the same commit and confirmed 51 task summaries and logic depth 5."
reference: "tmp/Greenhouse-Apply-Repo-Quality-Report-d91eab0/measurement.json"
---

Before accepting a scored lane, check that it could read both the checkout and the prepared history. For Codex on Windows, keep both in one disposable read-only workspace and make the history directory inherit its ACL so the sandbox can read it.
