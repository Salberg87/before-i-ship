# Before I ship

A solo dev's probably futile attempt to keep AI-written code safe from swarms of agents, including the ones I asked to write it.

This is my pre-prod security stack for Next.js, Supabase and Vercel. Before I push live, I want to know what a user can do now that they couldn't do yesterday.

Say I ask an agent to add an invoice export. It writes a test that clicks the button and checks that a CSV downloads. The test passes. My first question is whose invoices are in the file.

I'd give workspace A invoice 101 and workspace B invoice 102. Then I'd check that A's CSV contains exactly one invoice, 101.

## Try it on a release

From this checkout, point the script at a local Git repo and the version that's live. Here, `v1.4.0` is an example tag in the app repo.

```sh
bun run scripts/review.ts ../my-app v1.4.0
```

The script compares the tag with `HEAD` in the app repo and prints a Markdown review sheet. It skips uncommitted work. The sheet includes both commit IDs and a few questions based on which paths changed. Filenames and file contents stay out of the output.

You need Git and [Bun](https://bun.sh/). There's nothing to install from this repo. You can also [use the blank sheet](templates/review.md) by hand.

## What I check

| Change | Evidence I want before I ship |
| --- | --- |
| A new route or server action | A test showing what an ordinary user is allowed to do and what gets denied. Hiding a button doesn't count. |
| A Supabase migration | The policy tests for the roles that use the table, on the schema I'm about to deploy. |
| A preview build | The commit it was built from and confirmation that it uses the intended test services. |
| A new dependency | The lockfile diff and a decision on any relevant [OSV-Scanner](https://github.com/google/osv-scanner) findings. |
| A change to config or CI | A [Gitleaks](https://github.com/gitleaks/gitleaks) result covering the release and a look at which secrets the job can read. |

## What stops a release

The review sheet gives me questions. When I'm ready to ship, I run a separate check against the commit I'm about to deploy.

```sh
bun run scripts/gate.ts ../my-app ../private/evidence.json
```

It runs Gitleaks and OSV-Scanner offline and checks that I have evidence for the preview, permissions, tenant isolation, static analysis and rollback. A missing scanner, an open blocker or a report for yesterday's commit gives me a nonzero exit code. In a terminal it shows me which findings and which evidence are missing. In CI it prints one line of JSON.

Filling in the evidence is one command per check. GitHub can fill in the preview and the analysis jobs for the exact commit.

```sh
bun run scripts/evidence.ts init ../my-app ../private/evidence.json
bun run scripts/evidence.ts github ../private/evidence.json me/my-app --static CodeQL
bun run scripts/evidence.ts attest ../private/evidence.json rollback "restore-drill-12-16"
```

A false positive still needs a decision. I write it in a private waivers file with a reason and an end date, and the gate counts it without naming it.

The gate trusts whoever filled in the evidence file. I still have to read the test that says invoice 102 stayed out. [Set up the gate](gate.md) before wiring it into a deployment.

## What I ask the agent

[Codex](AGENTS.md) and [Claude Code](CLAUDE.md) share the same instructions. Here's the kind of review I'd ask for on that export.

> Review the invoice export using only the diff and the redacted test report I supplied. Which test shows that a workspace gets only its own invoices? Quote the test name and commit. If you can't find one, say what's missing.

There's a [scope sheet](templates/scope.md) for work on someone else's system and a [finding template](templates/finding.md) for following a fix through a retest. Keep filled copies outside this public checkout.
