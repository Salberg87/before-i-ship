---
name: review-finding
description: Assess a reported issue or decide whether supplied retest evidence meets a specific closure criterion.
---

Read [the review rules](../../../AGENTS.md) and fill in the [finding](../../../templates/finding.md) outside this checkout or return a redacted draft.

- Separate the expected behavior, observation and possible impact. If the evidence is incomplete, name the gap.
- Describe who could be affected and why the issue matters for this release. Agree on a measurable closure criterion.
- Compare the original result with the retest. Check the environment, build and relevant configuration. Explain any mismatch.
- Keep the original evidence reference. Append the new one and record whether the criterion was met. A merged change alone leaves verification pending.

Return the status, reasoning and next owner. Record a risk acceptance separately from a verified fix.
