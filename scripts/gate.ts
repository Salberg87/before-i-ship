import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";

const env = {
  PATH: process.env.PATH,
  HOME: homedir(),
  GIT_OPTIONAL_LOCKS: "0",
  GIT_ALLOW_PROTOCOL: "",
  GIT_NO_LAZY_FETCH: "1",
  GIT_NO_REPLACE_OBJECTS: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  OSV_SCANNER_LOCAL_DB_CACHE_DIRECTORY: process.env.OSV_SCANNER_LOCAL_DB_CACHE_DIRECTORY,
};

// Read committed blobs by object ID. Never follow a link or write a path supplied by the app.
function dependencies(git: (...args: string[]) => string, commit: string, cwd: string) {
  const osv = Bun.which("osv-scanner");
  if (!osv) return "missing";
  const files = git("ls-tree", "-r", "-z", commit).split("\0");
  let count = 0;
  for (const entry of files) {
    const tab = entry.indexOf("\t");
    const name = entry
      .slice(tab + 1)
      .split("/")
      .pop()!;
    if (name === "bun.lockb") return "unsupported";
    if (!["bun.lock", "package-lock.json", "yarn.lock", "pnpm-lock.yaml"].includes(name)) continue;
    const [mode, type, id] = entry.slice(0, tab).split(" ");
    if (!mode.startsWith("100") || type !== "blob") return "unsupported";
    const folder = resolve(cwd, String(++count));
    mkdirSync(folder);
    const lock = resolve(folder, name);
    writeFileSync(lock, git("cat-file", "blob", id), { mode: 0o600 });
    const result = Bun.spawnSync(
      [osv, "scan", "source", "--offline", "--format=json", "--all-packages", "--lockfile", lock],
      { cwd: folder, env, timeout: 120_000, stderr: "pipe" },
    );
    if (result.exitCode !== 0) return result.exitCode === 1 ? "finding" : "error";
    try {
      const { results } = JSON.parse(result.stdout.toString());
      const packages = results?.[0]?.packages;
      if (!Array.isArray(results) || results.length !== 1 || !Array.isArray(packages) || !packages.length)
        return "incomplete";
      for (const item of packages) {
        if (!item?.package?.name || !item.package.version || item.package.ecosystem !== "npm")
          return "incomplete";
        if (item.vulnerabilities?.length) return "finding";
      }
      // OSV 2.7 can return a package inventory without consulting any advisory data.
      const db = /^Loaded npm local db from (.+)$/m.exec(result.stderr.toString())?.[1];
      if (!db) return "database";
      const age = Date.now() - statSync(db).mtimeMs;
      if (age < 0 || age > 7 * 24 * 60 * 60 * 1000) return "stale";
    } catch {
      return "incomplete";
    }
  }
  return count ? null : "no-lockfile";
}

function inspect(repo: string, evidenceFile: string) {
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(["git", "-C", resolve(repo), ...args], { env });
    if (result.exitCode !== 0) throw new Error("git");
    return args[0] === "rev-parse" ? result.stdout.toString().trim() : result.stdout.toString();
  };
  if (git("rev-parse", "--show-prefix") || git("rev-parse", "--is-inside-work-tree") !== "true") {
    throw new Error("Expected the repository root");
  }
  const commit = git("rev-parse", "--verify", "HEAD^{commit}");
  const blockers: string[] = [];
  try {
    const data = JSON.parse(readFileSync(evidenceFile, "utf8"));
    if (data?.commit !== commit) blockers.push("evidence:commit");
    if (!Array.isArray(data?.openBlockers) || data.openBlockers.length !== 0) {
      blockers.push("evidence:openBlockers");
    }
    const required = ["preview", "authorization", "tenantIsolation", "staticAnalysis", "rollback"];
    const passed = (check?: { status?: string; ref?: string }) =>
      check?.status === "pass" && typeof check.ref === "string" && check.ref.trim().length > 0;
    for (const name of required) {
      if (!passed(data?.checks?.[name])) blockers.push("evidence:" + name);
    }
    const extra = Object.keys(data?.checks ?? {}).filter((name) => !required.includes(name));
    if (extra.some((name) => !passed(data.checks[name]))) blockers.push("evidence:additional");
  } catch {
    blockers.push("evidence:unreadable");
  }
  if (git("rev-parse", "--is-shallow-repository") !== "false") blockers.push("git:shallow");
  const cwd = mkdtempSync(resolve(homedir(), ".before-i-ship-"));
  try {
    const leaks = Bun.which("gitleaks");
    if (!leaks) blockers.push("gitleaks:missing");
    else {
      writeFileSync(resolve(cwd, "rules.toml"), "[extend]\nuseDefault = true\n");
      const result = Bun.spawnSync(
        [
          leaks,
          "git",
          "--redact",
          "--no-banner",
          "--exit-code=10",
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
      if (result.exitCode !== 0)
        blockers.push(result.exitCode === 10 ? "gitleaks:finding" : "gitleaks:error");
    }
    const problem = dependencies(git, commit, cwd);
    if (problem) blockers.push("osv-scanner:" + problem);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
  return { commit, blockers };
}

if (import.meta.main) {
  const args = Bun.argv.slice(2);
  try {
    if (args.length !== 2 || !args.every(Boolean)) throw new Error("usage");
    const report = inspect(args[0], args[1]);
    const blocked = report.blockers.length > 0;
    console.log(JSON.stringify({ ...report, decision: blocked ? "hold" : "pass" }));
    process.exitCode = blocked ? 1 : 0;
  } catch {
    console.log(JSON.stringify({ decision: "hold", blockers: ["input:invalid"] }));
    process.exitCode = 2;
  }
}
