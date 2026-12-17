import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, relative, resolve } from "node:path";

const env = {
  PATH: process.env.PATH,
  HOME: homedir(),
  GIT_OPTIONAL_LOCKS: "0",
  GIT_ALLOW_PROTOCOL: "",
  GIT_NO_LAZY_FETCH: "1",
  GIT_NO_REPLACE_OBJECTS: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  OSV_SCANNER_LOCAL_DB_CACHE_DIRECTORY:
    process.env.OSV_SCANNER_LOCAL_DB_CACHE_DIRECTORY,
};

const DAY = 24 * 60 * 60 * 1000;
export const MAX_WAIVER_DAYS = 90;
export const REQUIRED = [
  "preview",
  "authorization",
  "tenantIsolation",
  "staticAnalysis",
  "rollback",
];

// A finding the scanners reported. `id` is what a waiver must name. `detail` is private:
// it may contain paths and package names, so it only goes to stderr with --explain.
export type Finding = { id: string; detail: string };

type Waiver = { id: string; reason: string; expires: string };

// Read committed blobs by object ID. Never follow a link or write a path supplied by the app.
function dependencies(
  git: (...args: string[]) => string,
  commit: string,
  cwd: string,
) {
  const findings = new Map<string, Finding>();
  const osv = Bun.which("osv-scanner");
  if (!osv) return { problem: "missing", findings };
  const files = git("ls-tree", "-r", "-z", commit).split("\0");
  let count = 0;
  for (const entry of files) {
    const tab = entry.indexOf("\t");
    const path = entry.slice(tab + 1);
    const name = path.split("/").pop()!;
    if (name === "bun.lockb") return { problem: "unsupported", findings };
    if (
      ![
        "bun.lock",
        "package-lock.json",
        "yarn.lock",
        "pnpm-lock.yaml",
      ].includes(name)
    )
      continue;
    const [mode, type, id] = entry.slice(0, tab).split(" ");
    if (!mode.startsWith("100") || type !== "blob")
      return { problem: "unsupported", findings };
    const folder = resolve(cwd, String(++count));
    mkdirSync(folder);
    const lock = resolve(folder, name);
    writeFileSync(lock, git("cat-file", "blob", id), { mode: 0o600 });
    const result = Bun.spawnSync(
      [
        osv,
        "scan",
        "source",
        "--offline",
        "--format=json",
        "--all-packages",
        "--lockfile",
        lock,
      ],
      { cwd: folder, env, timeout: 120_000, stderr: "pipe" },
    );
    if (result.exitCode !== 0 && result.exitCode !== 1)
      return { problem: "error", findings };
    let vulnerable = 0;
    try {
      const { results } = JSON.parse(result.stdout.toString());
      const packages = results?.[0]?.packages;
      if (
        !Array.isArray(results) ||
        results.length !== 1 ||
        !Array.isArray(packages) ||
        !packages.length
      )
        throw new Error("incomplete");
      for (const item of packages) {
        const pkg = item?.package;
        if (!pkg?.name || !pkg.version || pkg.ecosystem !== "npm")
          throw new Error("incomplete");
        for (const advisory of item.vulnerabilities ?? []) {
          if (typeof advisory?.id !== "string" || !advisory.id)
            throw new Error("incomplete");
          const key = `osv:${pkg.name}@${pkg.version}:${advisory.id}`;
          vulnerable++;
          const seen = findings.get(key);
          if (seen && !seen.detail.endsWith(path)) seen.detail += ", " + path;
          if (seen) continue;
          findings.set(key, {
            id: key,
            detail: `${pkg.name}@${pkg.version} ${advisory.id} in ${path}`,
          });
        }
      }
    } catch {
      // OSV said it found something but the report can't be read: block without a waivable ID.
      return {
        problem: result.exitCode === 1 ? "finding" : "incomplete",
        findings,
      };
    }
    if (result.exitCode === 1 && vulnerable === 0)
      return { problem: "finding", findings };
    if (result.exitCode === 0 && vulnerable > 0)
      return { problem: "incomplete", findings };
    // OSV 2.7 can return a package inventory without consulting any advisory data.
    const db = /^Loaded npm local db from (.+)$/m.exec(
      result.stderr.toString(),
    )?.[1];
    if (!db) return { problem: "database", findings };
    try {
      const age = Date.now() - statSync(db).mtimeMs;
      if (age < 0 || age > 7 * DAY) return { problem: "stale", findings };
    } catch {
      return { problem: "database", findings };
    }
  }
  return { problem: count ? null : "no-lockfile", findings };
}

function secrets(repo: string, commit: string, cwd: string) {
  const findings = new Map<string, Finding>();
  const leaks = Bun.which("gitleaks");
  if (!leaks) return { problem: "missing", findings };
  writeFileSync(resolve(cwd, "rules.toml"), "[extend]\nuseDefault = true\n");
  const report = resolve(cwd, "leaks.json");
  const result = Bun.spawnSync(
    [
      leaks,
      "git",
      "--redact",
      "--no-banner",
      "--exit-code=10",
      "--report-format=json",
      "--report-path",
      report,
      "--config",
      resolve(cwd, "rules.toml"),
      "--gitleaks-ignore-path",
      cwd,
      "--ignore-gitleaks-allow",
      "--log-opts=--no-textconv --no-ext-diff " + commit,
      resolve(repo),
    ],
    { cwd, env, timeout: 120_000, stdout: "ignore", stderr: "ignore" },
  );
  if (result.exitCode === 0) return { problem: null, findings };
  if (result.exitCode !== 10) return { problem: "error", findings };
  try {
    const items = JSON.parse(readFileSync(report, "utf8"));
    if (!Array.isArray(items) || !items.length) throw new Error("empty");
    for (const item of items) {
      const { Fingerprint, RuleID, File, StartLine, Commit } = item ?? {};
      if (typeof Fingerprint !== "string" || !Fingerprint)
        throw new Error("fingerprint");
      const key = "gitleaks:" + Fingerprint;
      findings.set(key, {
        id: key,
        detail: `${RuleID} ${File}:${StartLine} in ${String(Commit).slice(0, 12)}`,
      });
    }
  } catch {
    // Exit 10 means Gitleaks found something. Without a readable report nothing can be waived.
    return { problem: "finding", findings: new Map<string, Finding>() };
  }
  return { problem: null, findings };
}

export function readWaivers(file: string, now = Date.now()) {
  const data = JSON.parse(readFileSync(file, "utf8"));
  if (!Array.isArray(data?.waivers)) throw new Error("waivers");
  const today = new Date(now).toISOString().slice(0, 10);
  const latest = new Date(now + MAX_WAIVER_DAYS * DAY)
    .toISOString()
    .slice(0, 10);
  const active = new Map<string, Waiver>();
  const expired: Waiver[] = [];
  for (const item of data.waivers) {
    const { id, reason, expires } = item ?? {};
    const valid =
      typeof id === "string" &&
      /^(gitleaks|osv):\S+$/.test(id) &&
      typeof reason === "string" &&
      reason.trim().length >= 10 &&
      typeof expires === "string" &&
      /^\d{4}-\d{2}-\d{2}$/.test(expires) &&
      !Number.isNaN(Date.parse(expires)) &&
      expires <= latest;
    if (!valid) throw new Error("waiver");
    if (expires < today) expired.push({ id, reason, expires });
    else active.set(id, { id, reason, expires });
  }
  return { active, expired };
}

// The evidence and waivers must not live in the repository being judged. Anything the
// candidate can write, an agent working on the candidate can write too.
function outside(repo: string, file: string) {
  let real: string;
  try {
    real = realpathSync(file);
  } catch {
    return true; // unreadable files are reported by the reader
  }
  const rel = relative(realpathSync(repo), real);
  return rel.startsWith("..") || resolve(rel) === rel;
}

export type Options = { waivers?: string; now?: number };

export function inspect(
  repo: string,
  evidenceFile: string,
  options: Options = {},
) {
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(["git", "-C", resolve(repo), ...args], {
      env,
    });
    if (result.exitCode !== 0) throw new Error("git");
    return args[0] === "rev-parse"
      ? result.stdout.toString().trim()
      : result.stdout.toString();
  };
  if (
    git("rev-parse", "--show-prefix") ||
    git("rev-parse", "--is-inside-work-tree") !== "true"
  ) {
    throw new Error("Expected the repository root");
  }
  const commit = git("rev-parse", "--verify", "HEAD^{commit}");
  const blockers: string[] = [];
  const notes: string[] = [];
  if (!outside(repo, evidenceFile)) blockers.push("evidence:location");
  try {
    const data = JSON.parse(readFileSync(evidenceFile, "utf8"));
    if (data?.commit !== commit) blockers.push("evidence:commit");
    if (!Array.isArray(data?.openBlockers) || data.openBlockers.length !== 0) {
      blockers.push("evidence:openBlockers");
    }
    const passed = (check?: { status?: string; ref?: string }) =>
      check?.status === "pass" &&
      typeof check.ref === "string" &&
      check.ref.trim().length > 0;
    for (const name of REQUIRED) {
      if (!passed(data?.checks?.[name])) blockers.push("evidence:" + name);
    }
    const extra = Object.keys(data?.checks ?? {}).filter(
      (name) => !REQUIRED.includes(name),
    );
    const missing = extra.filter((name) => !passed(data.checks[name]));
    if (missing.length) {
      blockers.push("evidence:additional");
      for (const name of missing)
        notes.push("evidence check not passed: " + name);
    }
  } catch {
    blockers.push("evidence:unreadable");
  }

  let waivers = { active: new Map<string, Waiver>(), expired: [] as Waiver[] };
  if (options.waivers) {
    if (!outside(repo, options.waivers)) blockers.push("waivers:location");
    else {
      try {
        waivers = readWaivers(options.waivers, options.now);
      } catch {
        blockers.push("waivers:invalid");
      }
    }
  }

  if (git("rev-parse", "--is-shallow-repository") !== "false")
    blockers.push("git:shallow");
  const cwd = mkdtempSync(resolve(homedir(), ".before-i-ship-"));
  const findings: Finding[] = [];
  try {
    const leaks = secrets(repo, commit, cwd);
    if (leaks.problem) blockers.push("gitleaks:" + leaks.problem);
    findings.push(...leaks.findings.values());
    const deps = dependencies(git, commit, cwd);
    if (deps.problem) blockers.push("osv-scanner:" + deps.problem);
    findings.push(...deps.findings.values());
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }

  const open = findings.filter((f) => !waivers.active.has(f.id));
  const waived = findings.filter((f) => waivers.active.has(f.id));
  for (const tool of ["gitleaks", "osv"]) {
    const blocker = (tool === "osv" ? "osv-scanner" : tool) + ":finding";
    if (
      open.some((f) => f.id.startsWith(tool + ":")) &&
      !blockers.includes(blocker)
    )
      blockers.push(blocker);
  }
  const used = new Set(findings.map((f) => f.id));
  for (const w of waivers.expired)
    if (used.has(w.id)) notes.push(`waiver expired ${w.expires}: ${w.id}`);
  for (const w of waivers.active.values())
    if (!used.has(w.id)) notes.push(`waiver no longer needed: ${w.id}`);
  return {
    commit,
    blockers,
    waived: waived.length,
    open,
    waivedFindings: waived,
    notes,
  };
}

function explain(report: ReturnType<typeof inspect>) {
  const lines: string[] = [];
  if (report.open.length) {
    lines.push(
      "Open findings. Fix them, or waive one by its ID in a private waivers file:",
    );
    for (const f of report.open) lines.push(`  ${f.id}\n      ${f.detail}`);
  }
  if (report.waivedFindings.length) {
    lines.push("Waived findings:");
    for (const f of report.waivedFindings) lines.push(`  ${f.detail}`);
  }
  for (const note of report.notes) lines.push("Note: " + note);
  return lines.join("\n");
}

if (import.meta.main) {
  const args = Bun.argv.slice(2);
  const flags = { explain: false, waivers: "", json: false, pretty: false };
  const positional: string[] = [];
  const usage = "Usage: bun run scripts/gate.ts <app-repo> <evidence.json> [--waivers <file>] [--explain] [--json | --pretty]";
  try {
    for (let i = 0; i < args.length; i++) {
      if (args[i] === "--explain") flags.explain = true;
      else if (args[i] === "--json") flags.json = true;
      else if (args[i] === "--pretty") flags.pretty = true;
      else if (args[i] === "--waivers" && args[i + 1]) flags.waivers = args[++i];
      else if (args[i].startsWith("--")) throw new Error("usage");
      else positional.push(args[i]);
    }
    if (positional.length !== 2 || !positional.every(Boolean) || (flags.json && flags.pretty))
      throw new Error("usage");
    // A person at a terminal gets the report. Pipes and CI get one JSON line.
    const pretty = flags.pretty || (!flags.json && process.stdout.isTTY === true);
    const tty = process.stdout.isTTY === true;
    const started = performance.now();
    if (pretty && tty) process.stdout.write("  Checking …");
    const report = inspect(positional[0], positional[1], { waivers: flags.waivers || undefined });
    if (pretty && tty) process.stdout.write("\r" + " ".repeat(14) + "\r");
    const blocked = report.blockers.length > 0;
    if (pretty) {
      const { render } = await import("./render");
      const branch = Bun.spawnSync(["git", "-C", resolve(positional[0]), "branch", "--show-current"], { env });
      process.stdout.write(
        render(report, {
          repo: basename(realpathSync(positional[0])),
          branch: branch.stdout.toString().trim(),
          evidenceFile: resolve(positional[1]),
          seconds: (performance.now() - started) / 1000,
          width: process.stdout.columns || 80,
          color: tty && !("NO_COLOR" in process.env) && process.env.TERM !== "dumb",
        }),
      );
    } else {
      console.log(
        JSON.stringify({
          commit: report.commit,
          blockers: report.blockers,
          waived: report.waived,
          decision: blocked ? "hold" : "pass",
        }),
      );
      if (flags.explain) {
        const text = explain(report);
        if (text) console.error(text);
      }
    }
    process.exitCode = blocked ? 1 : 0;
  } catch {
    console.log(JSON.stringify({ decision: "hold", blockers: ["input:invalid"] }));
    if (flags.explain || flags.pretty || process.stdout.isTTY) console.error(usage);
    process.exitCode = 2;
  }
}
