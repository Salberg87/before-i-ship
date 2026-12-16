import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { review } from "./review";

const root = resolve(import.meta.dir, "..");
const repo = mkdtempSync(join(tmpdir(), "release-review-"));

function git(cwd: string, ...args: string[]) {
  const result = Bun.spawnSync(
    ["git", "-c", "core.hooksPath=/dev/null", "-c", "user.name=Test",
      "-c", "user.email=test@example.invalid", "-c", "commit.gpgSign=false", ...args],
    { cwd, env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } },
  );
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  return result.stdout.toString().trim();
}

beforeAll(() => {
  git(repo, "init", "-b", "main");
  git(repo, "commit", "--allow-empty", "-m", "base");
  git(repo, "tag", "v1.4.0");
  mkdirSync(join(repo, "api"));
  writeFileSync(join(repo, "api", "private name.ts"), "fixture content");
  writeFileSync(join(repo, "policy.sql"), "");
  git(repo, "add", ".");
  git(repo, "commit", "-m", "candidate");
  writeFileSync(join(repo, "bun.lock"), "uncommitted");
  git(repo, "add", "bun.lock");
});

afterAll(() => rmSync(repo, { recursive: true, force: true }));

test("compares committed trees and emits prompts without filenames or contents", () => {
  const output = review(repo, "v1.4.0");
  expect(output).toContain(git(repo, "rev-parse", "HEAD"));
  expect(output).toContain(git(repo, "rev-parse", "v1.4.0"));
  expect(output).toContain("2 changed paths");
  expect(output).toContain("Which records");
  expect(output).toContain("policy tests");
  expect(output).not.toContain("private name");
  expect(output).not.toContain("fixture content");
  expect(output).not.toContain("dependency tree");
  expect(output).toContain("no scans run");
  expect(output).toContain("Unknown");
});

test("handles identical commits and rejects missing or option-like refs", () => {
  expect(review(repo, "HEAD")).toContain("No committed file changes");
  for (const ref of ["missing-ref", "--help"]) expect(() => review(repo, ref)).toThrow();
});

test("shared instructions, skill links and relative Markdown links resolve", () => {
  expect(readFileSync(join(root, "CLAUDE.md"), "utf8").trim()).toBe("@AGENTS.md");
  for (const skill of ["release-scope", "preprod-review", "review-finding"]) {
    const file = join(root, ".agents/skills", skill, "SKILL.md");
    expect(realpathSync(join(root, ".claude/skills", skill, "SKILL.md"))).toBe(realpathSync(file));
    expect(readFileSync(file, "utf8")).toStartWith(`---\nname: ${skill}\n`);
  }
  const files = git(root, "ls-files", "--cached", "--others", "--exclude-standard")
    .split("\n").map(path => resolve(root, path));
  for (const file of files.filter(path => path.endsWith(".md"))) {
    for (const [, link] of readFileSync(file, "utf8").matchAll(/\]\(([^)]+)\)/g)) {
      if (!link.startsWith("https://")) expect(files).toContain(resolve(dirname(file), link));
    }
  }
});

test("private working material is ignored by default", () => {
  const paths = [".env", "report.md", ".local/notes.md", "templates/completed.md", ".claude/settings.local.json"];
  expect(git(root, "check-ignore", "--no-index", "--", ...paths).split("\n")).toEqual(paths);
});
