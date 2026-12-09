#!/usr/bin/env bun
/**
 * `rungate junit-failures <report> [--annotate] [--summary-file <path>]`
 * — name the failing cases of a red test shard from its own JUnit report
 * (#4128), so a reader never downloads a whole job log to find them.
 *
 * Three readings, and they are three different answers:
 *
 *   failed      FAILED <n> case(s), then `<file> :: <full case name>` each
 *   none        the report is readable and lists no failing case: the suite
 *               died, or something failed outside a case
 *   unmeasured  `UNMEASURED: <reason>` — the report is missing or is not a
 *               bun JUnit report. Never "0 failing cases".
 *
 * `--annotate` also prints one `::error` workflow command per failing case,
 * capped at {@link ANNOTATION_CAP} with an "… and N more" line; the
 * annotations land in the check run's output. `--summary-file` appends the
 * markdown reading to that file (`$GITHUB_STEP_SUMMARY`).
 *
 * **A reading always exits 0.** The step this serves is advisory and must
 * not change a job's result; only a malformed command line exits non-zero
 * ({@link EXIT_USAGE}).
 */
import { appendFileSync } from "fs";
import { readJunitOutcomes } from "../lib/junit-checks";

/** The one non-zero exit: the command line, not the reading. */
export const EXIT_USAGE = 2;

/** GitHub shows ten annotations per step; more would be dropped silently. */
export const ANNOTATION_CAP = 10;

export type JunitFailuresReading =
  | { kind: "failed"; cases: { name: string; file: string }[]; ran: number }
  | { kind: "none"; ran: number }
  | { kind: "unmeasured"; reason: string };

export function junitFailuresReading(path: string): JunitFailuresReading {
  const r = readJunitOutcomes(path);
  // `passed: null` is the unreadable report. It must reach the reader as
  // unmeasured, never as an empty failure list.
  if (r.passed === null) return { kind: "unmeasured", reason: r.reason ?? "the JUnit report could not be read" };
  const ran = r.passed.length + r.failed.length;
  if (r.failedCases.length === 0) return { kind: "none", ran };
  return { kind: "failed", cases: r.failedCases, ran };
}

const NONE_LINE = (ran: number): string =>
  `no failing case in the report (${ran} case${ran === 1 ? "" : "s"} ran): the suite died, or it failed outside a case.`;

export function renderText(reading: JunitFailuresReading): string {
  if (reading.kind === "unmeasured") return `UNMEASURED: ${reading.reason}`;
  if (reading.kind === "none") return NONE_LINE(reading.ran);
  const lines = [`FAILED ${reading.cases.length} failing case${reading.cases.length === 1 ? "" : "s"} of ${reading.ran}:`];
  // A newline in a name would start a new stdout line, which GitHub reads for
  // workflow commands; keep each case on its own line.
  for (const c of reading.cases) lines.push(`${c.file} :: ${c.name.replace(/\r?\n|\r/g, " ")}`);
  return lines.join("\n");
}

export function renderMarkdown(reading: JunitFailuresReading): string {
  if (reading.kind === "unmeasured") return `### Failing cases\n\nUNMEASURED: ${reading.reason}\n`;
  if (reading.kind === "none") return `### Failing cases\n\n${NONE_LINE(reading.ran)}\n`;
  const items = reading.cases.map(c => `- \`${c.file}\` — ${c.name}`);
  return `### Failing cases\n\n${reading.cases.length} failing case${reading.cases.length === 1 ? "" : "s"} of ${reading.ran}:\n\n${items.join("\n")}\n`;
}

const escData = (s: string): string => s.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
const escProp = (s: string): string => escData(s).replace(/:/g, "%3A").replace(/,/g, "%2C");

/** Workflow commands: one `::error` per failing case up to the cap, then a count. */
export function renderAnnotations(reading: JunitFailuresReading): string {
  if (reading.kind === "unmeasured") {
    return `::warning title=${escProp("Failing cases UNMEASURED")}::${escData(`UNMEASURED: ${reading.reason}`)}`;
  }
  if (reading.kind === "none") {
    return `::warning title=${escProp("No failing case in the report")}::${escData(NONE_LINE(reading.ran))}`;
  }
  const shown = reading.cases.slice(0, ANNOTATION_CAP);
  const lines = shown.map(
    c => `::error ${c.file === "" ? "" : `file=${escProp(c.file)},`}title=${escProp("Failing case")}::${escData(c.name)}`,
  );
  const more = reading.cases.length - shown.length;
  if (more > 0) lines.push(`::notice title=${escProp("More failing cases")}::${escData(`… and ${more} more`)}`);
  return lines.join("\n");
}

/** The command line, parsed once so every field the run uses is a const. */
export function parseArgs(args: string[]): { report: string; annotate: boolean; summaryFile: string; bad: string } {
  let report = "";
  let annotate = false;
  let summaryFile = "";
  let bad = "";
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--annotate") annotate = true;
    else if (a === "--summary-file") summaryFile = args[++i] ?? "";
    else if (a.startsWith("--")) bad = `unknown flag ${a}`;
    else if (report === "") report = a;
    else bad = `unexpected argument ${a}`;
  }
  if (bad === "" && report === "") bad = "no report path";
  if (bad === "" && args.includes("--summary-file") && summaryFile === "") bad = "--summary-file needs a path";
  return { report, annotate, summaryFile, bad };
}

if (import.meta.main) {
  const { report, annotate, summaryFile, bad } = parseArgs(process.argv.slice(2));
  if (bad !== "") {
    console.error(`${bad}\nusage: rungate junit-failures <report> [--annotate] [--summary-file <path>]`);
    process.exit(EXIT_USAGE);
  }
  const reading = junitFailuresReading(report);
  console.log(renderText(reading));
  if (annotate) console.log(renderAnnotations(reading));
  if (summaryFile !== "") {
    try {
      appendFileSync(summaryFile, `${renderMarkdown(reading)}\n`);
    } catch {
      console.log("UNMEASURED: the job summary could not be written");
    }
  }
}
