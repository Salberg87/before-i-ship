import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { attest, github, init, status } from "./evidence";

let work: string, app: string, file: string, commit: string;

function git(...args: string[]) {
  const result = Bun.spawnSync(
    [
      "git",
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      ...args,
    ],
    {
      cwd: app,
      env: { PATH: process.env.PATH, HOME: work, GIT_CONFIG_NOSYSTEM: "1" },
    },
  );
  expect(result.exitCode).toBe(0);
  return result.stdout.toString().trim();
}

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), "test-evidence-"));
  app = join(work, "app");
  mkdirSync(app);
  git("init", "-b", "main");
  writeFileSync(join(app, "a.txt"), "a");
  git("add", ".");
  git("commit", "-m", "fixture");
  commit = git("rev-parse", "HEAD");
  file = join(work, "evidence.json");
});
afterEach(() => rmSync(work, { recursive: true, force: true }));

const read = () => JSON.parse(readFileSync(file, "utf8"));

test("init writes a private file for HEAD with every required check unknown, and never overwrites", () => {
  init(app, file, ["payments"]);
  const data = read();
  expect(data.commit).toBe(commit);
  expect(Object.keys(data.checks)).toEqual([
    "preview",
    "authorization",
    "tenantIsolation",
    "staticAnalysis",
    "rollback",
    "payments",
  ]);
  expect(
    Object.values(data.checks).every((c: any) => c.status === "unknown"),
  ).toBe(true);
  expect(statSync(file).mode & 0o077).toBe(0);
  expect(() => init(app, file)).toThrow(/overwrite/);
  expect(() => init(app, join(work, "other.json"), ["bad name"])).toThrow(
    /check name/,
  );
});

test("attest records status, reference and time, and refuses an empty reference", () => {
  init(app, file);
  attest(file, "rollback", "runbook-7 rehearsal 16.12");
  attest(file, "authorization", "ci-run-88", "fail");
  const { checks } = read();
  expect(checks.rollback).toMatchObject({
    status: "pass",
    ref: "runbook-7 rehearsal 16.12",
    source: "attest",
  });
  expect(checks.authorization.status).toBe("fail");
  expect(() => attest(file, "preview", "  ")).toThrow(/reference/);
  expect(status(file)).toContain("FAIL  authorization");
});

function fakeApi(statuses: unknown[], runs: unknown[]) {
  const calls: string[] = [];
  const api = (path: string) => {
    calls.push(path);
    return path.includes("/status") ? [{ statuses }] : [{ check_runs: runs }];
  };
  return { api, calls };
}

const run = (
  name: string,
  conclusion: string | null,
  status = "completed",
) => ({
  name,
  status,
  conclusion,
  started_at: "2026-12-16T22:00:00Z",
  html_url: `https://github.com/o/r/runs/${name.length}`,
});

test("github evidence is read for the exact commit in the file", () => {
  init(app, file);
  const { api, calls } = fakeApi(
    [
      {
        context: "Vercel",
        state: "success",
        target_url: "https://vercel.com/o/p/dep1",
      },
    ],
    [
      run("Vercel Security Review", "success"),
      run("CodeQL", "success"),
      run("smoketest", "success"),
    ],
  );
  github(
    file,
    "o/r",
    { static: ["Vercel Security Review", "CodeQL"], ci: true },
    api,
  );
  expect(calls.every((c) => c.includes(commit))).toBe(true);
  const { checks } = read();
  expect(checks.preview).toMatchObject({
    status: "pass",
    ref: "https://vercel.com/o/p/dep1",
    source: "github",
  });
  expect(checks.staticAnalysis.status).toBe("pass");
  expect(checks.ci.status).toBe("pass");
});

test("a failed, missing or running analysis is never recorded as a pass", () => {
  const cases: [unknown[], string][] = [
    [[run("Vercel Security Review", "failure")], "fail"],
    [[run("CodeQL", "success")], "unknown"],
    [[run("Vercel Security Review", null, "in_progress")], "unknown"],
  ];
  for (const [runs, expected] of cases) {
    rmSync(file, { force: true });
    init(app, file);
    const { api } = fakeApi([], runs);
    github(file, "o/r", { static: ["Vercel Security Review"] }, api);
    expect(read().checks.staticAnalysis.status).toBe(expected);
    expect(read().checks.preview.status).toBe("unknown");
  }
  // A later missing result keeps the earlier failure.
  github(file, "o/r", { static: ["Vercel Security Review"] }, fakeApi([], [run("Vercel Security Review", "failure")]).api);
  github(file, "o/r", { static: ["Vercel Security Review"] }, fakeApi([], []).api);
  expect(read().checks.staticAnalysis.status).toBe("fail");
});

test("missing GitHub data never downgrades a human attestation", () => {
  init(app, file);
  attest(file, "preview", "checked by hand on preview-123");
  const { api } = fakeApi([], []);
  const summary = github(file, "o/r", {}, api);
  expect(read().checks.preview.status).toBe("pass");
  expect(summary[0]).toContain("kept pass");
});

test("a failed preview deployment is recorded as a failure", () => {
  init(app, file);
  const { api } = fakeApi(
    [
      {
        context: "Vercel",
        state: "failure",
        target_url: "https://vercel.com/x",
      },
    ],
    [],
  );
  github(file, "o/r", {}, api);
  expect(read().checks.preview.status).toBe("fail");
  expect(() => github(file, "not a repo", {}, api)).toThrow();
});
