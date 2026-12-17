import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import type { Finding } from "./gate";

// A terminal report for the person running the gate. It shows private detail
// (paths, packages, check names), so the gate only prints it to a terminal or
// on --pretty. Pipes and CI get the JSON decision.

export type Report = {
  commit: string;
  blockers: string[];
  waived: number;
  open: Finding[];
  waivedFindings: Finding[];
  notes: string[];
};

export type Context = {
  repo: string;
  branch: string;
  evidenceFile: string;
  seconds: number;
  width: number;
  color: boolean;
};

const PROBLEMS: Record<string, string> = {
  missing: "not installed",
  error: "scanner failed",
  incomplete: "incomplete report",
  database: "no proof of an advisory lookup",
  stale: "advisory database older than 7 days",
  "no-lockfile": "no supported lockfile",
  unsupported: "unsupported lockfile",
};

const MESSAGES: Record<string, string> = {
  "evidence:commit": "The evidence file is for a different commit.",
  "evidence:openBlockers": "The evidence file lists open blockers.",
  "evidence:unreadable": "The evidence file can't be read.",
  "evidence:location":
    "The evidence file is inside the app repository. Move it out.",
  "waivers:location":
    "The waivers file is inside the app repository. Move it out.",
  "waivers:invalid":
    "The waivers file is invalid. Check each reason and end date.",
  "git:shallow": "The Git history is incomplete. Fetch the full history.",
};

type State = "pass" | "fail" | "todo";

export function evidenceRows(file: string, commit: string): [State, string][] {
  try {
    const data = JSON.parse(readFileSync(file, "utf8"));
    if (data?.commit !== commit || typeof data.checks !== "object") return [];
    return Object.entries(
      data.checks as Record<string, { status?: string; ref?: string }>,
    ).map(([name, check]) => {
      const state: State =
        check?.status === "pass" &&
        typeof check.ref === "string" &&
        check.ref.trim()
          ? "pass"
          : check?.status === "fail"
            ? "fail"
            : "todo";
      return [state, name];
    });
  } catch {
    return [];
  }
}

const clean = (text: string) =>
  text.replace(/[\u0000-\u001f\u007f-\u009f]/g, "");

export function render(report: Report, ctx: Context) {
  const width = Math.max(36, Math.min(ctx.width - 4, 78));
  const paint = (text: string, style: string) =>
    ctx.color ? `\x1b[${style}m${text}\x1b[0m` : text;
  const out: string[] = [];
  const say = (text = "") => out.push(text ? "  " + text : "");
  const wrap = (text: string, style = "", indent = "") => {
    let line = "";
    for (const word of text.split(" ")) {
      if (line && (indent + line + " " + word).length > width) {
        say(paint(indent + line, style || "0"));
        line = word;
      } else line = line ? line + " " + word : word;
    }
    if (line) say(style ? paint(indent + line, style) : indent + line);
  };
  const heading = (text: string) => {
    say();
    say(paint(text, "1;36"));
  };
  const marks: Record<State, [string, string]> = {
    pass: ["✓", "1;32"],
    fail: ["✗", "1;31"],
    todo: ["○", "33"],
  };
  const mark = (state: State) => paint(...marks[state]);
  const rule = paint("─".repeat(width), "2");
  const blocked = report.blockers.length > 0;

  say();
  wrap(
    `${clean(ctx.repo)}  ·  ${clean(ctx.branch) || "HEAD"}  ·  ${report.commit.slice(0, 12)}`,
    "1",
  );
  say(rule);
  say(
    (blocked ? paint(" HOLD ", "1;97;41") : paint(" PASS ", "1;30;42")) +
      "  " +
      paint(blocked ? "Don't ship yet" : "Ready for a human to approve", "1"),
  );

  heading("Scans");
  for (const [tool, label, prefix] of [
    ["gitleaks", "Gitleaks", "gitleaks:"],
    ["osv-scanner", "OSV-Scanner", "osv:"],
  ]) {
    const problem = report.blockers
      .find((b) => b.startsWith(tool + ":"))
      ?.split(":")[1];
    const open = report.open.filter((f) => f.id.startsWith(prefix)).length;
    const waived = report.waivedFindings.filter((f) =>
      f.id.startsWith(prefix),
    ).length;
    let detail: string;
    if (!problem) detail = "no open findings";
    else if (problem === "finding")
      detail = open
        ? `${open} open finding${open === 1 ? "" : "s"}`
        : "finding, report unreadable";
    else detail = PROBLEMS[problem] ?? "unknown problem";
    if (waived) detail += `, ${waived} waived`;
    say(`${mark(problem ? "fail" : "pass")}  ${label.padEnd(13)}${detail}`);
  }

  const rows = evidenceRows(ctx.evidenceFile, report.commit);
  if (rows.length) {
    const passed = rows.filter(([state]) => state === "pass").length;
    heading(`Evidence  ·  ${passed}/${rows.length} passed`);
    const columns = width >= 50 ? 2 : 1;
    const height = Math.ceil(rows.length / columns);
    const cell = Math.floor(width / columns);
    for (let i = 0; i < height; i++) {
      const line = rows
        .filter((_, j) => j % height === i)
        .map(
          ([state, name]) =>
            `${mark(state)}  ${clean(name)
              .slice(0, cell - 5)
              .padEnd(cell - 3)}`,
        )
        .join("");
      say(line.trimEnd());
    }
  }

  if (report.open.length) {
    heading("Open findings");
    wrap("Fix each one, or waive it by ID in a private waivers file.", "2");
    for (const f of report.open) {
      say(clean(f.id));
      wrap(clean(f.detail), "2", "    ");
    }
  }

  const messages = report.blockers
    .filter(
      (b) =>
        !/^(gitleaks|osv-scanner):/.test(b) &&
        !(
          b.startsWith("evidence:") &&
          rows.length &&
          b !== "evidence:commit" &&
          b !== "evidence:openBlockers" &&
          b !== "evidence:location"
        ),
    )
    .map((b) => MESSAGES[b] ?? `Blocked: ${b}`);
  const notes = report.notes.filter(
    (n) => !n.startsWith("evidence check not passed"),
  );
  if (messages.length || notes.length) {
    say();
    for (const m of messages) wrap("! " + m, "33");
    for (const n of notes) wrap("· " + clean(n), "2");
  }

  say(rule);
  const file = ctx.evidenceFile.replace(homedir(), "~");
  wrap(`${ctx.seconds.toFixed(1)} s  ·  offline scans  ·  ${file}`, "2");
  say();
  return out.join("\n") + "\n";
}
