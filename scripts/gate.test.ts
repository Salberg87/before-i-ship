import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

let work: string, app: string, bin: string, commit: string;
const checks = ["preview", "authorization", "tenantIsolation", "staticAnalysis", "rollback"];

function git(...args: string[]) {
  const result = Bun.spawnSync(
    ["git", "-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args],
    { cwd: app, env: { PATH: process.env.PATH, HOME: work, GIT_CONFIG_NOSYSTEM: "1" } },
  );
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  return result.stdout.toString().trim();
}

function evidence() {
  return {
    commit,
    openBlockers: [],
    checks: Object.fromEntries(checks.map((k) => [k, { status: "pass", ref: "run-42" }])),
  };
}

function run(data: unknown = evidence()) {
  const file = join(work, "evidence.json");
  writeFileSync(file, JSON.stringify(data));
  const result = Bun.spawnSync([process.execPath, join(import.meta.dir, "gate.ts"), app, file], {
    env: { PATH: bin, HOME: work },
    cwd: work,
  });
  expect(result.stderr.toString()).toBe("");
  return { code: result.exitCode, report: JSON.parse(result.stdout.toString()) };
}

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), "test-release-"));
  app = join(work, "app");
  bin = join(work, "bin");
  mkdirSync(app);
  mkdirSync(bin);
  symlinkSync(Bun.which("git")!, join(bin, "git"));
  git("init", "-b", "main");
  writeFileSync(join(app, "bun.lock"), "{}");
  git("add", ".");
  git("commit", "-m", "fixture");
  commit = git("rev-parse", "HEAD");
});
afterEach(() => rmSync(work, { recursive: true, force: true }));

test("both absent scanners block the candidate and are named in the report", () => {
  const { code, report } = run();
  expect(code).toBe(1);
  expect(report.commit).toBe(commit);
  expect(report.blockers).toContain("gitleaks:missing");
  expect(report.blockers).toContain("osv-scanner:missing");
});

test("wrong release, failed checks and missing evidence each block without printing private data", () => {
  const data = evidence();
  data.commit = "a".repeat(40);
  data.checks.authorization = { status: "fail", ref: "private-name" };
  data.checks.tenantIsolation.ref = " ";
  delete data.checks.rollback;
  data.checks.preview.status = "unknown";
  const { report } = run(data);
  for (const id of ["commit", "authorization", "tenantIsolation", "rollback", "preview"]) {
    expect(report.blockers).toContain("evidence:" + id);
  }
  expect(JSON.stringify(report)).not.toContain("private-name");
  expect(run(null).report.decision).toBe("hold");
});

function scanner(name: string, script: string) {
  writeFileSync(join(bin, name), "#!/bin/sh\n" + script, { mode: 0o700 });
}

test("a secret finding blocks and scanner output stays private", () => {
  scanner("gitleaks", "echo private-report >&2; exit 10");
  const { code, report } = run();
  expect(code).toBe(1);
  expect(report.blockers).toContain("gitleaks:finding");
  expect(JSON.stringify(report)).not.toContain("private-report");
});

test("dependency findings, scanner errors and empty reports all fail closed", () => {
  scanner("gitleaks", "exit 0");
  for (const [script, reason] of [
    ["exit 1", "finding"],
    ["exit 127", "error"],
    ["echo '{}'", "incomplete"],
  ]) {
    scanner("osv-scanner", script);
    const { code, report } = run();
    expect(code).toBe(1);
    expect(report.blockers).toContain("osv-scanner:" + reason);
  }
});

const clean = JSON.stringify({
  results: [{ packages: [{ package: { name: "demo", version: "1.0.0", ecosystem: "npm" } }] }],
});

test("an inventory without proof of an offline database lookup never counts as a scan", () => {
  scanner("gitleaks", "exit 0");
  scanner("osv-scanner", `echo '${clean}'`);
  expect(run().report.blockers).toContain("osv-scanner:database");
});

function successfulScans() {
  writeFileSync(join(work, "test-db"), "fixture");
  scanner("gitleaks", "exit 0");
  scanner(
    "osv-scanner",
    `echo "Loaded npm local db from $HOME/test-db" >&2
echo '${clean}'`,
  );
}

test("only complete evidence and both successful scans pass, and the decision names the checked commit", () => {
  successfulScans();
  expect(run()).toEqual({ code: 0, report: { commit, blockers: [], decision: "pass" } });
  expect(run({ ...evidence(), commit: commit.slice(0, 8) }).code).toBe(1);
  const data = evidence();
  data.checks.staticAnalysis.status = "unknown";
  expect(run(data).code).toBe(1);
  scanner("gitleaks", "exit 2");
  expect(run().report.blockers).toContain("gitleaks:error");
});

test("an explicit unresolved blocker in the evidence cannot be overridden by green results", () => {
  successfulScans();
  const { code, report } = run({ ...evidence(), openBlockers: ["internal-reference"] });
  expect(code).toBe(1);
  expect(report.blockers).toContain("evidence:openBlockers");
});

test("a reviewed subdirectory cannot hide lockfiles outside it", () => {
  successfulScans();
  mkdirSync(join(app, "site"));
  writeFileSync(join(app, "site", "yarn.lock"), "fixture");
  writeFileSync(join(app, "bun.lockb"), "unsupported");
  git("add", ".");
  git("commit", "-m", "workspace");
  commit = git("rev-parse", "HEAD");
  const root = app;
  app = join(root, "site");
  expect(run().code).not.toBe(0);
});

test("an outdated local database cannot clear a release", () => {
  successfulScans();
  writeFileSync(join(work, "test-db"), "");
  utimesSync(join(work, "test-db"), new Date(0), new Date(0));
  expect(run().report.blockers).toContain("osv-scanner:stale");
});

test("an extra app-specific check with an unresolved result also blocks", () => {
  successfulScans();
  const data = evidence();
  data.checks.privateProjectName = { status: "fail", ref: "private" };
  const { code, report } = run(data);
  expect(code).toBe(1);
  expect(report.blockers).toContain("evidence:additional");
  expect(JSON.stringify(report)).not.toContain("privateProjectName");
});
