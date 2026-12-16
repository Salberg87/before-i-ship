---
name: preprod-review
description: Review a release candidate using a local diff, a review sheet and approved test results.
---

Read [the review rules](../../../AGENTS.md). Start with the supplied sheet or the [blank review](../../../templates/review.md).

1. Compare the candidate and baseline references with the versions in the supplied evidence. Flag mismatches before relying on a report.
2. Summarize how the change affects users, data and permissions. Path-based prompts are hints. Add checks for behavior the filenames miss.
3. For each material change, write one concrete expectation. Compare it with an observed result and cite a test name, build or redacted evidence ID. Separate a test definition from proof that it ran.
4. Mark each check passed, failed, unknown or out of scope. Explain exclusions. A check with no matching evidence stays unknown.
5. Report blockers first. For each, state who can resolve it and the smallest piece of evidence still needed. Use a [finding](../../../templates/finding.md) for confirmed problems.

When the owner supplies a [gate decision](../../../gate.md), match its full commit to the candidate. Report each blocker. Keep missing evidence unknown and leave the human decision to the owner. Never turn a passing toolkit test into evidence for the application.

Do not run application code, contact services or approve the release.
