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

function run(data: unknown = evidence(), ...flags: string[]) {
  const file = join(work, "evidence.json");
  writeFileSync(file, JSON.stringify(data));
  return gate(file, ...flags);
}

function gate(file: string, ...flags: string[]) {
  const result = Bun.spawnSync([process.execPath, join(import.meta.dir, "gate.ts"), app, file, ...flags], {
    env: { PATH: bin, HOME: work },
    cwd: work,
  });
  const stderr = result.stderr.toString();
  if (!flags.includes("--explain")) expect(stderr).toBe("");
  return { code: result.exitCode, report: JSON.parse(result.stdout.toString()), stderr };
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
  expect(run()).toEqual({ code: 0, report: { commit, blockers: [], waived: 0, decision: "pass" }, stderr: "" });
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

// --- Waivers -------------------------------------------------------------

const fingerprint = "c0ffee:docs/list.html:generic-api-key:49";

function leakingScanner() {
  scanner(
    "gitleaks",
    `while [ $# -gt 0 ]; do [ "$1" = "--report-path" ] && out="$2"; shift; done
echo '[{"RuleID":"generic-api-key","File":"docs/list.html","StartLine":49,"Commit":"c0ffee","Secret":"REDACTED","Fingerprint":"${fingerprint}"}]' > "$out"
exit 10`,
  );
}

function vulnerableScanner(...ids: string[]) {
  writeFileSync(join(work, "test-db"), "fixture");
  const vulns = ids.map((id) => ({ id }));
  const report = JSON.stringify({
    results: [{ packages: [{ package: { name: "js-yaml", version: "3.13.1", ecosystem: "npm" }, vulnerabilities: vulns }] }],
  });
  scanner(
    "osv-scanner",
    `echo "Loaded npm local db from $HOME/test-db" >&2
echo '${report}'
exit 1`,
  );
}

function waivers(list: unknown[], where = join(work, "waivers.json")) {
  writeFileSync(where, JSON.stringify({ waivers: list }));
  return where;
}

const soon = new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10);

test("a waived secret finding passes, and the report counts it without naming it", () => {
  successfulScans();
  leakingScanner();
  expect(run().report.blockers).toContain("gitleaks:finding");
  const file = waivers([{ id: "gitleaks:" + fingerprint, reason: "localStorage key name, not a secret", expires: soon }]);
  const { code, report } = run(evidence(), "--waivers", file);
  expect(code).toBe(0);
  expect(report.waived).toBe(1);
  expect(JSON.stringify(report)).not.toContain("list.html");
});

test("every dependency advisory must be waived by package version and ID", () => {
  successfulScans();
  vulnerableScanner("GHSA-aaaa", "GHSA-bbbb");
  const one = waivers([{ id: "osv:js-yaml@3.13.1:GHSA-aaaa", reason: "CLI only, never bundled", expires: soon }]);
  expect(run(evidence(), "--waivers", one).report.blockers).toContain("osv-scanner:finding");
  const both = waivers([
    { id: "osv:js-yaml@3.13.1:GHSA-aaaa", reason: "CLI only, never bundled", expires: soon },
    { id: "osv:js-yaml@3.13.1:GHSA-bbbb", reason: "CLI only, never bundled", expires: soon },
  ]);
  expect(run(evidence(), "--waivers", both)).toMatchObject({ code: 0, report: { waived: 2 } });
  const otherVersion = waivers([
    { id: "osv:js-yaml@3.14.0:GHSA-aaaa", reason: "CLI only, never bundled", expires: soon },
    { id: "osv:js-yaml@3.14.0:GHSA-bbbb", reason: "CLI only, never bundled", expires: soon },
  ]);
  expect(run(evidence(), "--waivers", otherVersion).code).toBe(1);
});

test("expired, vague, open-ended or malformed waivers never clear a finding", () => {
  successfulScans();
  leakingScanner();
  const id = "gitleaks:" + fingerprint;
  const expired = waivers([{ id, reason: "localStorage key name", expires: "2020-01-01" }]);
  const { report, stderr } = run(evidence(), "--waivers", expired, "--explain");
  expect(report.blockers).toContain("gitleaks:finding");
  expect(stderr).toContain("waiver expired 2020-01-01");
  for (const bad of [
    { id, reason: "ok", expires: soon },
    { id, reason: "localStorage key name", expires: "2099-01-01" },
    { id, reason: "localStorage key name" },
    { id: "anything", reason: "localStorage key name", expires: soon },
  ]) {
    expect(run(evidence(), "--waivers", waivers([bad])).report.blockers).toContain("waivers:invalid");
  }
  writeFileSync(join(work, "broken.json"), "{");
  expect(run(evidence(), "--waivers", join(work, "broken.json")).report.blockers).toContain("waivers:invalid");
});

test("evidence and waivers inside the candidate repository are refused", () => {
  successfulScans();
  leakingScanner();
  const inside = waivers(
    [{ id: "gitleaks:" + fingerprint, reason: "localStorage key name", expires: soon }],
    join(app, "waivers.json"),
  );
  expect(run(evidence(), "--waivers", inside).report.blockers).toContain("waivers:location");
  const file = join(app, "evidence.json");
  writeFileSync(file, JSON.stringify(evidence()));
  expect(gate(file).report.blockers).toContain("evidence:location");
});

test("--explain lists waivable IDs on stderr only, never the secret", () => {
  successfulScans();
  leakingScanner();
  vulnerableScanner("GHSA-aaaa");
  const { report, stderr } = run(evidence(), "--explain");
  expect(report.blockers).toEqual(expect.arrayContaining(["gitleaks:finding", "osv-scanner:finding"]));
  expect(stderr).toContain("gitleaks:" + fingerprint);
  expect(stderr).toContain("osv:js-yaml@3.13.1:GHSA-aaaa");
  expect(stderr).not.toContain("REDACTED");
  expect(JSON.stringify(report)).not.toContain("GHSA");
});

test("dependency scanning continues past the first vulnerable lockfile", () => {
  successfulScans();
  vulnerableScanner("GHSA-aaaa");
  mkdirSync(join(app, "functions"));
  writeFileSync(join(app, "functions", "package-lock.json"), "{}");
  git("add", ".");
  git("commit", "-m", "second lockfile");
  commit = git("rev-parse", "HEAD");
  const { stderr } = run(evidence(), "--explain");
  expect(stderr).toContain("in bun.lock");
  expect(stderr).toContain("bun.lock, functions/package-lock.json");
});

test("an unknown flag is an input error, not a pass", () => {
  successfulScans();
  expect(run(evidence(), "--skip-scans").code).toBe(2);
});

// --- Terminal report -----------------------------------------------------

test("--pretty shows the decision, scans, evidence and waivable IDs, and keeps the exit code", () => {
  successfulScans();
  leakingScanner();
  vulnerableScanner("GHSA-aaaa");
  const file = join(work, "evidence.json");
  const data = evidence();
  data.checks.rollback = { status: "unknown", ref: "" };
  writeFileSync(file, JSON.stringify(data));
  const w = waivers([{ id: "gitleaks:" + fingerprint, reason: "localStorage key name", expires: soon }]);
  const result = Bun.spawnSync(
    [process.execPath, join(import.meta.dir, "gate.ts"), app, file, "--waivers", w, "--pretty"],
    { env: { PATH: bin, HOME: work }, cwd: work },
  );
  const text = result.stdout.toString();
  expect(result.exitCode).toBe(1);
  expect(text).toContain("HOLD");
  expect(text).toContain("Gitleaks     no open findings, 1 waived");
  expect(text).toContain("OSV-Scanner  1 open finding");
  expect(text).toContain("Evidence  ·  4/5 passed");
  expect(text).toContain("○  rollback");
  expect(text).toContain("osv:js-yaml@3.13.1:GHSA-aaaa");
  expect(text).not.toContain("REDACTED");
  expect(text).not.toContain("\x1b[");
});

test("--pretty on a clean candidate says PASS", () => {
  successfulScans();
  const file = join(work, "evidence.json");
  writeFileSync(file, JSON.stringify(evidence()));
  const result = Bun.spawnSync([process.execPath, join(import.meta.dir, "gate.ts"), app, file, "--pretty"], {
    env: { PATH: bin, HOME: work },
    cwd: work,
  });
  expect(result.exitCode).toBe(0);
  expect(result.stdout.toString()).toContain("PASS");
  expect(result.stdout.toString()).toContain("Evidence  ·  5/5 passed");
});

test("--json and --pretty together are an input error", () => {
  successfulScans();
  const file = join(work, "evidence.json");
  writeFileSync(file, JSON.stringify(evidence()));
  const result = Bun.spawnSync(
    [process.execPath, join(import.meta.dir, "gate.ts"), app, file, "--json", "--pretty"],
    { env: { PATH: bin, HOME: work }, cwd: work },
  );
  expect(result.exitCode).toBe(2);
  expect(JSON.parse(result.stdout.toString()).blockers).toEqual(["input:invalid"]);
  expect(result.stderr.toString()).toContain("Usage");
});
