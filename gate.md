# Holding a release

This policy is for a multi-tenant JavaScript app with a preview deployment. The gate runs two scanners and checks a record supplied by a trusted reviewer or CI job. It can stop a release only when your deployment depends on its exit code.

## Set up the runner

Use a trusted checkout of this toolkit, a full Git checkout of the application and a private directory outside both. Run from the toolkit root. Use an isolated runner with no production credentials. Keep application scripts and agent sessions away from the evidence file and tool binaries.

I tested Bun 1.3.4, Git 2.50, [Gitleaks](https://github.com/gitleaks/gitleaks) 8.30.1 and [OSV-Scanner](https://github.com/google/osv-scanner) 2.7.0 on macOS. The runner needs a writable home directory. Both scanners must be on PATH.

Prepare the [OSV offline cache](https://google.github.io/osv-scanner/usage/offline-mode/) separately. Download the [npm archive](https://osv-vulnerabilities.storage.googleapis.com/npm/all.zip) into `osv-scalibr/npm/all.zip` under the OSV cache root. Set `OSV_SCANNER_LOCAL_DB_CACHE_DIRECTORY` to an absolute cache root for a custom location. Refresh it before releases. This project rejects a file modification time older than seven days or in the future. A fresh file timestamp alone cannot establish the age of every advisory.

## Collect the evidence

Copy [evidence.json](templates/evidence.json) into the private directory. Record the full candidate SHA as `commit`. Put unresolved release blocker IDs in `openBlockers`. Keep it empty only when there are none.

For every check, set `status` to `pass` only after a reviewer has verified the result on that candidate. Use a nonempty private run or report ID as `ref`. A missing, failed or unknown result holds the release. You can add application-specific entries under `checks`. They follow the same rule. The output groups any failures under `evidence:additional` to keep private names out of the log. These references are attestations. The gate cannot authenticate the author, inspect a remote report or detect a fabricated result.

| Check | What to verify |
| --- | --- |
| `preview` | Match the Vercel preview build to the candidate. Confirm its Supabase project and other integrations belong to the test environment. |
| `authorization` | Run the application's server-side permission tests against synthetic data. Cover allowed and denied actions, including fields that each role may read or change. |
| `tenantIsolation` | Run the app's row-level security tests on the candidate schema with the intended user roles. Check the returned records and the resulting state after writes. |
| `staticAnalysis` | Review the application's static analysis results for that SHA. Record unresolved blockers. A completed analysis job alone tells you only that it ran. |
| `rollback` | Check how the previous build behaves after the migration and record the recovery rehearsal or verified restore plan. |

The authorization checks draw on [OWASP ASVS v5.0.0, chapter 8](https://github.com/OWASP/ASVS/blob/v5.0.0/5.0/en/0x17-V8-Authorization.md), particularly 8.2.1–8.2.3, 8.3.1 and 8.4.1. This is a small selection of controls. It doesn't establish ASVS compliance.

## Run the gate

```sh
bun run scripts/gate.ts ../my-app ../private/evidence.json
```

The command prints one JSON decision. A typical failed check looks like this, with the commit shortened here for readability.

```json
{"commit":"9ab12ef…","blockers":["evidence:tenantIsolation"],"decision":"hold"}
```

| Exit | Meaning |
| --- | --- |
| 0 | Both scans and all required attestations passed. A human still decides whether to ship. |
| 1 | Hold. Review the blocker IDs, fix the cause and run again. |
| 2 | Hold. Check the arguments, repository root, available history and runner setup. |

In CI, require a successful job before promotion. Keep the review policy and evidence outside the candidate's control. Match the reported SHA to the immutable build being promoted. A branch can move after the check. Require fresh evidence after a new commit and review any environment changes separately.

## What the scanners see

- Gitleaks scans Git history reachable from the candidate using its default rules. Shallow checkouts block. Project ignore lists and inline exceptions don't waive the check.
- OSV reads committed `bun.lock`, `package-lock.json`, `pnpm-lock.yaml` and `yarn.lock` files offline, stopping on the first problem. It checks npm packages. Missing lockfiles, binary `bun.lockb`, unsupported entries, empty results and reported findings block. A database load message from OSV 2.7 is required because a package inventory alone can look successful. If that message changes, the gate holds.
- The gate works from committed objects. It skips uncommitted changes, build artifacts and the contents of separate submodule repositories. Review those separately. Each lockfile is copied to a private working directory under the runner's home and removed on normal exit. Use an ephemeral runner for sensitive builds.
- The JSON output omits filenames, scanner logs and evidence references. Investigate a blocker in a private environment. Keep raw findings out of public issues.

The [toolkit workflow](.github/workflows/checks.yml) runs Bun tests and CodeQL on this repository. Your application needs its own tests, analysis and deployment rules.
