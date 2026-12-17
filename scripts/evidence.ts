import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { REQUIRED } from "./gate";

// Fill the evidence file the gate reads, without hand-editing JSON.
//
//   init   <app-repo> <evidence.json> [extra-check ...]
//   attest <evidence.json> <check> <ref> [--fail]
//   github <evidence.json> <owner/repo> [--preview <status-context>] [--static <check-run>]... [--ci]
//   status <evidence.json>
//
// `attest` records what a human verified. `github` records what GitHub reports for the
// exact commit in the file. Neither runs anything from the app.

type Check = {
  status: "pass" | "fail" | "unknown";
  ref: string;
  at?: string;
  source?: string;
};
type Evidence = {
  commit: string;
  openBlockers: string[];
  checks: Record<string, Check>;
};

const NAME = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const SHA = /^[0-9a-f]{40}$/;

function load(file: string): Evidence {
  const data = JSON.parse(readFileSync(file, "utf8"));
  if (
    !SHA.test(data?.commit) ||
    typeof data.checks !== "object" ||
    !Array.isArray(data.openBlockers)
  )
    throw new Error("Not an evidence file: " + file);
  return data;
}

function save(file: string, data: Evidence) {
  const temp = file + ".tmp";
  writeFileSync(temp, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
  renameSync(temp, file);
}

function head(repo: string) {
  const result = Bun.spawnSync(
    ["git", "-C", resolve(repo), "rev-parse", "--verify", "HEAD^{commit}"],
    {
      env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1" },
    },
  );
  if (result.exitCode !== 0) throw new Error("Not a Git repository: " + repo);
  return result.stdout.toString().trim();
}

export function init(repo: string, file: string, extra: string[] = []) {
  if (existsSync(file)) throw new Error("Refusing to overwrite " + file);
  for (const name of extra)
    if (!NAME.test(name)) throw new Error("Invalid check name: " + name);
  const checks: Record<string, Check> = {};
  for (const name of [...REQUIRED, ...extra])
    checks[name] = { status: "unknown", ref: "" };
  const data = { commit: head(repo), openBlockers: [], checks };
  writeFileSync(file, JSON.stringify(data, null, 2) + "\n", {
    mode: 0o600,
    flag: "wx",
  });
  return data;
}

export function attest(
  file: string,
  check: string,
  ref: string,
  status: "pass" | "fail" = "pass",
) {
  if (!NAME.test(check)) throw new Error("Invalid check name: " + check);
  if (!ref.trim())
    throw new Error("A reference to the run or report is required");
  const data = load(file);
  data.checks[check] = {
    status,
    ref: ref.trim(),
    at: new Date().toISOString(),
    source: "attest",
  };
  save(file, data);
  return data.checks[check];
}

type Gh = (path: string) => unknown;

function ghApi(path: string) {
  const gh = Bun.which("gh");
  if (!gh) throw new Error("gh is not on PATH");
  const result = Bun.spawnSync([gh, "api", "--paginate", "--slurp", path], {
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      GH_TOKEN: process.env.GH_TOKEN,
    },
    timeout: 60_000,
  });
  if (result.exitCode !== 0)
    throw new Error("gh api failed for " + path.split("?")[0]);
  return JSON.parse(result.stdout.toString());
}

const OK = new Set(["success", "neutral", "skipped"]);

export type GithubOptions = {
  preview?: string;
  static?: string[];
  ci?: boolean;
};

// Results are per commit SHA, so a later push can't turn an old run green.
export function github(
  file: string,
  repo: string,
  options: GithubOptions,
  api: Gh = ghApi,
) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error("Expected owner/repo");
  const data = load(file);
  const at = new Date().toISOString();
  const pages = (value: unknown) => (Array.isArray(value) ? value : [value]);
  const statuses = pages(
    api(`repos/${repo}/commits/${data.commit}/status?per_page=100`),
  ).flatMap((page: any) => page?.statuses ?? []);
  const runs = pages(
    api(`repos/${repo}/commits/${data.commit}/check-runs?per_page=100`),
  ).flatMap((page: any) => page?.check_runs ?? []);
  const summary: string[] = [];
  const record = (
    check: string,
    status: Check["status"],
    ref: string,
    why: string,
  ) => {
    const previous = data.checks[check];
    // Never downgrade a human attestation to unknown because GitHub has nothing yet.
    if (
      status === "unknown" &&
      previous?.status &&
      previous.status !== "unknown"
    ) {
      summary.push(`${check}: kept ${previous.status} (${why})`);
      return;
    }
    data.checks[check] = { status, ref, at, source: "github" };
    summary.push(`${check}: ${status} (${why})`);
  };

  const context = options.preview ?? "Vercel";
  const preview = statuses.find((s: any) => s?.context === context);
  if (!preview)
    record(
      "preview",
      "unknown",
      "",
      `no "${context}" status on ${data.commit.slice(0, 12)}`,
    );
  else if (preview.state === "success")
    record(
      "preview",
      "pass",
      String(preview.target_url ?? context),
      "deployed",
    );
  else if (preview.state === "pending")
    record("preview", "unknown", "", "still deploying");
  else
    record(
      "preview",
      "fail",
      String(preview.target_url ?? context),
      preview.state,
    );

  const named = options.static ?? [];
  if (named.length) {
    const found = named.map((name) =>
      runs.filter((r: any) => r?.name === name),
    );
    const latest = found.map(
      (list) =>
        list.sort((a: any, b: any) =>
          a.started_at < b.started_at ? 1 : -1,
        )[0],
    );
    const missing = named.filter((_, i) => !latest[i]);
    const pending = latest.filter((r: any) => r && r.status !== "completed");
    const failed = latest.filter(
      (r: any) => r?.status === "completed" && !OK.has(r.conclusion),
    );
    const ref = latest
      .map((r: any) => r?.html_url)
      .filter(Boolean)
      .join(" ");
    if (failed.length)
      record(
        "staticAnalysis",
        "fail",
        ref,
        "failed: " + failed.map((r: any) => r.name).join(", "),
      );
    else if (missing.length)
      record("staticAnalysis", "unknown", "", "missing: " + missing.join(", "));
    else if (pending.length)
      record(
        "staticAnalysis",
        "unknown",
        "",
        "running: " + pending.map((r: any) => r.name).join(", "),
      );
    else
      record(
        "staticAnalysis",
        "pass",
        ref,
        "all completed: " + named.join(", "),
      );
  }

  if (options.ci) {
    const pending = runs.filter((r: any) => r?.status !== "completed");
    const failed = runs.filter(
      (r: any) => r?.status === "completed" && !OK.has(r.conclusion),
    );
    const ref = `https://github.com/${repo}/commit/${data.commit}/checks`;
    if (!runs.length) record("ci", "unknown", "", "no check runs");
    else if (failed.length)
      record(
        "ci",
        "fail",
        ref,
        "failed: " + [...new Set(failed.map((r: any) => r.name))].join(", "),
      );
    else if (pending.length)
      record("ci", "unknown", "", `${pending.length} still running`);
    else record("ci", "pass", ref, `${runs.length} check runs passed`);
  }
  save(file, data);
  return summary;
}

export function status(file: string) {
  const data = load(file);
  const lines = [`commit ${data.commit}`];
  if (data.openBlockers.length)
    lines.push(`open blockers: ${data.openBlockers.length}`);
  for (const [name, check] of Object.entries(data.checks)) {
    const mark =
      check.status === "pass" && check.ref?.trim()
        ? "pass"
        : check.status === "fail"
          ? "FAIL"
          : "todo";
    lines.push(
      `${mark.padEnd(5)} ${name}${check.source ? `  (${check.source}${check.at ? " " + check.at.slice(0, 16) : ""})` : ""}`,
    );
  }
  return lines.join("\n");
}

if (import.meta.main) {
  const [command, ...rest] = Bun.argv.slice(2);
  const usage = `Usage:
  bun run scripts/evidence.ts init   <app-repo> <evidence.json> [extra-check ...]
  bun run scripts/evidence.ts attest <evidence.json> <check> <ref> [--fail]
  bun run scripts/evidence.ts github <evidence.json> <owner/repo> [--preview <status-context>] [--static <check-run>]... [--ci]
  bun run scripts/evidence.ts status <evidence.json>`;
  try {
    if (command === "init" && rest.length >= 2) {
      init(rest[0], rest[1], rest.slice(2));
      console.log(status(rest[1]));
    } else if (
      command === "attest" &&
      (rest.length === 3 || (rest.length === 4 && rest[3] === "--fail"))
    ) {
      attest(rest[0], rest[1], rest[2], rest[3] === "--fail" ? "fail" : "pass");
      console.log(status(rest[0]));
    } else if (command === "github" && rest.length >= 2) {
      const options: GithubOptions = { static: [] };
      for (let i = 2; i < rest.length; i++) {
        if (rest[i] === "--preview" && rest[i + 1]) options.preview = rest[++i];
        else if (rest[i] === "--static" && rest[i + 1])
          options.static!.push(rest[++i]);
        else if (rest[i] === "--ci") options.ci = true;
        else throw new Error(usage);
      }
      for (const line of github(rest[0], rest[1], options)) console.log(line);
    } else if (command === "status" && rest.length === 1) {
      console.log(status(rest[0]));
    } else throw new Error(usage);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 2;
  }
}
