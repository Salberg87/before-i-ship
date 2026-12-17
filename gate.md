# Holding a release

This policy is for a multi-tenant JavaScript app with a preview deployment. The gate runs two scanners and checks a record supplied by a trusted reviewer or CI job. It can stop a release only when your deployment depends on its exit code.

## Set up the runner

Use a trusted checkout of this toolkit, a full Git checkout of the application and a private directory outside both. Run from the toolkit root. Use an isolated runner with no production credentials. Keep application scripts and agent sessions away from the evidence file and tool binaries.

I tested Bun 1.3.4, Git 2.50, [Gitleaks](https://github.com/gitleaks/gitleaks) 8.30.1 and [OSV-Scanner](https://github.com/google/osv-scanner) 2.7.0 on macOS. The runner needs a writable home directory. Both scanners must be on PATH.

Prepare the [OSV offline cache](https://google.github.io/osv-scanner/usage/offline-mode/) separately. Download the [npm archive](https://osv-vulnerabilities.storage.googleapis.com/npm/all.zip) into `osv-scalibr/npm/all.zip` under the OSV cache root. Set `OSV_SCANNER_LOCAL_DB_CACHE_DIRECTORY` to an absolute cache root for a custom location. Refresh it before releases. This project rejects a file modification time older than seven days or in the future. A fresh file timestamp alone cannot establish the age of every advisory.

## Collect the evidence

Create the evidence file outside the application repository. The gate refuses an evidence or waivers file inside the candidate repository, because anything the candidate can write, an agent working on it can write too.

```sh
bun run scripts/evidence.ts init ../my-app ../private/evidence.json
```

This records the full candidate SHA as `commit` and adds every required check as `unknown`. Add application-specific checks as extra arguments, for example `payments email`. They follow the same rule as the required ones. Put unresolved release blocker IDs in `openBlockers`. Keep it empty only when there are none.

Record a check after a reviewer has verified it on that candidate. The reference is a private run or report ID.

```sh
bun run scripts/evidence.ts attest ../private/evidence.json rollback "restore-drill-2026-12-16"
bun run scripts/evidence.ts attest ../private/evidence.json authorization "ci-run-881" --fail
bun run scripts/evidence.ts status ../private/evidence.json
```

GitHub can supply some results for the exact commit. This reads the commit status and check runs with `gh` and records what it finds. A missing or running result stays `unknown` and never replaces a human attestation. A failed result is recorded as `fail`.

```sh
bun run scripts/evidence.ts github ../private/evidence.json owner/my-app \
  --preview Vercel --static "Vercel Security Review" --static CodeQL --ci
```

`--preview` names the deployment status context, `Vercel` by default. `--static` names check runs that must all succeed for `staticAnalysis`. `--ci` adds a `ci` check that passes only when every check run on the commit has finished without failing. A green status means the job reported success. It doesn't mean anyone read its results.

A missing, failed or unknown result holds the release. The output groups failed extra checks under `evidence:additional`. With `--explain` the gate names them on stderr. These references are attestations. The gate cannot authenticate the author, inspect a remote report or detect a fabricated result.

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
bun run scripts/gate.ts ../my-app ../private/evidence.json [--waivers ../private/waivers.json] [--explain]
```

In a terminal, the gate prints a report: the decision, each scanner, each evidence check and the open findings with their waiver IDs. `NO_COLOR` turns off colour. In a pipe or a CI job it prints one JSON decision on stdout instead. `--json` and `--pretty` force either one. The report shows private paths and package names, so keep it out of shared logs.

A typical failed check in JSON looks like this, with the commit shortened here for readability.

```json
{"commit":"9ab12ef…","blockers":["evidence:tenantIsolation"],"waived":0,"decision":"hold"}
```

`--explain` prints the private detail to stderr: the waiver ID, rule, file and line of each secret finding, and the package, version, advisory and lockfile of each dependency finding. It never prints the secret. Keep that output out of public logs.

| Exit | Meaning |
| --- | --- |
| 0 | Both scans and all required attestations passed. A human still decides whether to ship. |
| 1 | Hold. Review the blocker IDs, fix the cause and run again. |
| 2 | Hold. Check the arguments, repository root, available history and runner setup. |

## Waive a finding

Some findings are safe to ship. A localStorage key can look like an API key, and an advisory can affect a CLI that never reaches the browser. A waivers file records that decision with its reason and an end date. Copy [waivers.json](templates/waivers.json) into the private directory and add one entry per finding, using the ID from `--explain`.

- `id` names one finding. A secret is waived by its Gitleaks fingerprint, which includes the commit, file, rule and line. A dependency advisory is waived as `osv:<package>@<version>:<advisory>`. Upgrading the package ends the waiver.
- `reason` needs at least ten characters. Write what makes the finding safe, so a reviewer can check it.
- `expires` is a date no more than 90 days ahead. An expired waiver no longer applies, and `--explain` says so.

A waiver that matches nothing is reported as no longer needed. A malformed file holds the release with `waivers:invalid`. Inline `gitleaks:allow` comments and the app's `.gitleaksignore` are still ignored. The JSON decision counts waived findings and doesn't name them.

In CI, require a successful job before promotion. Keep the review policy and evidence outside the candidate's control. Match the reported SHA to the immutable build being promoted. A branch can move after the check. Require fresh evidence after a new commit and review any environment changes separately.

## What the scanners see

- Gitleaks scans Git history reachable from the candidate using its default rules. Shallow checkouts block. Project ignore lists and inline exceptions don't waive the check.
- OSV reads every committed `bun.lock`, `package-lock.json`, `pnpm-lock.yaml` and `yarn.lock` file offline. It collects advisories from all of them and stops on the first scanner problem. It checks npm packages. Missing lockfiles, binary `bun.lockb`, unsupported entries, empty results and reported findings block. A database load message from OSV 2.7 is required because a package inventory alone can look successful. If that message changes, the gate holds.
- The gate works from committed objects. It skips uncommitted changes, build artifacts and the contents of separate submodule repositories. Review those separately. Each lockfile is copied to a private working directory under the runner's home and removed on normal exit. Use an ephemeral runner for sensitive builds.
- The JSON output omits filenames, scanner logs, evidence references and waiver IDs. Investigate a blocker in a private environment. Keep raw findings out of public issues.

The [toolkit workflow](.github/workflows/checks.yml) runs Bun tests and CodeQL on this repository. Your application needs its own tests, analysis and deployment rules.
