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

The script checks whether Gitleaks and OSV-Scanner are on your PATH. You run the scans separately. I keep the reports private and put a reference beside each answer. If a check matters and I can't point to a result for this build, it stays open.

## What I ask the agent

[Codex](AGENTS.md) and [Claude Code](CLAUDE.md) share the same instructions. Here's the kind of review I'd ask for on that export.

> Review the invoice export using only the diff and the redacted test report I supplied. Which test shows that a workspace gets only its own invoices? Quote the test name and commit. If you can't find one, say what's missing.

There's a [scope sheet](templates/scope.md) for work on someone else's system and a [finding template](templates/finding.md) for following a fix through a retest. Keep filled copies outside this public checkout.
