import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const questions: [RegExp, string][] = [
  [/(^|\/)(auth|middleware|proxy|session|permissions?)([./_-]|$)/i,
    "Which roles gained or lost access? Check a successful case and a denied case."],
  [/(^|\/)(api|route|actions?|exports?)([./_-]|$)/i,
    "Which records and fields can each caller receive? Check the actual response against the expected data."],
  [/(^|\/)(supabase|migrations?|schema)([./_-]|$)|\.sql$/i,
    "Which policy tests ran on the proposed schema? How would a rollback affect existing data?"],
  [/(^|\/)(bun\.lockb?|package(-lock)?\.json|pnpm-lock\.yaml|yarn\.lock|deno\.lock)$/i,
    "What changed in the dependency tree? Check new install scripts and relevant advisories."],
  [/(^|\/)(\.github\/workflows|\.env|vercel\.json|next\.config|dockerfile)([./_-]|$)/i,
    "Which build jobs and environments can read these settings? Check what ends up in the browser."],
];

function git(repo: string, ...args: string[]) {
  const result = Bun.spawnSync(
    ["git", "--no-pager", "--no-replace-objects", "-C", resolve(repo), ...args],
    {
      env: {
        PATH: process.env.PATH,
        GIT_ALLOW_PROTOCOL: "",
        GIT_NO_LAZY_FETCH: "1",
        GIT_OPTIONAL_LOCKS: "0",
      },
    },
  );
  if (result.exitCode !== 0) {
    throw new Error("Could not read both commits locally. Check the repository, live ref and available history.");
  }
  return result.stdout.toString();
}

export function review(repo: string, liveRef: string) {
  const commit = (ref: string) =>
    git(repo, "rev-parse", "--verify", "--end-of-options", ref + "^{commit}").trim();
  const base = commit(liveRef);
  const head = commit("HEAD");
  const changed = git(repo, "diff", "--no-ext-diff", "--no-textconv", "--no-renames",
    "--ignore-submodules=none", "--name-only", "-z", base, head, "--");
  const paths = changed.split("\0").filter(Boolean);
  const prompts = questions
    .filter(([pattern]) => paths.some(path => pattern.test(path)))
    .map(([, question]) => "- " + question);
  if (!paths.length) prompts.push("- No committed file changes. Check for environment-only changes.");
  else if (!prompts.length) prompts.push("- No path-specific prompts matched. Review the changed behavior manually.");

  const tools = ["gitleaks", "osv-scanner"].map(tool =>
    `- ${tool} (${Bun.which(tool) ? "on PATH" : "missing from PATH"})`);
  const template = readFileSync(join(import.meta.dir, "../templates/review.md"), "utf8");
  const extra = [
    `## Questions from ${paths.length} changed paths`, "",
    ...prompts, "", "## Tool availability (no scans run)", "", ...tools, "",
    "## Checks",
  ];
  return template
    .replace("- Live commit", "- Live commit (supplied) " + base)
    .replace("- Candidate commit", "- Candidate commit (HEAD) " + head)
    .replace("## Checks", extra.join("\n"));
}

if (import.meta.main) {
  const args = Bun.argv.slice(2);
  if (args.length !== 2 || !args.every(Boolean)) {
    console.error("Usage: bun run scripts/review.ts <local-repo> <live-ref>");
    process.exit(2);
  }
  try {
    process.stdout.write(review(args[0], args[1]));
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Unable to generate review.");
    process.exitCode = 1;
  }
}
