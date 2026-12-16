# Release review

- Live commit
- Candidate commit
- Preview build and environment
- Reviewer and date

## What changed for users?

Describe the new behavior and who should have access. Identify anything that must stay private.

## Checks

| Expectation | Result | Evidence for this build | Owner or next step |
| --- | --- | --- | --- |
| Preview matches the candidate and uses the intended services | Unknown | | |
| Each role can do only what the change allows | Unknown | | |
| Each workspace can access only its own rows and permitted fields | Unknown | | |
| Static analysis findings for this commit have been reviewed | Unknown | | |
| The release has been checked for exposed secrets | Unknown | | |
| Relevant dependency alerts have been reviewed | Unknown | | |
| The previous version can be restored safely | Unknown | | |

Use Pass, Fail, Unknown or Out of scope. Explain exclusions. Add a row for each release-specific check.

## Release decision

- Open blockers and missing evidence
- Owner and next step for each blocker
- Human decision, date and reason
