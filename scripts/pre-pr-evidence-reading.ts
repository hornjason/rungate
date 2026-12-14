#!/usr/bin/env bun
/**
 * Take the run reading for a pre-PR artefact over the pull requests merged
 * since a named time, and print it (#3201, ADR-033 decision 5).
 *
 * ```sh
 * bun scripts/pre-pr-evidence-reading.ts --since 2026-11-30T14:03:33Z
 * bun scripts/pre-pr-evidence-reading.ts --since 2026-11-30T14:03:33Z --until 2026-12-01T08:24:26Z
 * bun scripts/pre-pr-evidence-reading.ts --since 2026-11-30 --repo owner/name --limit 300
 * bun scripts/pre-pr-evidence-reading.ts --since 2026-11-30 --limit 300 --save saved.json
 * bun scripts/pre-pr-evidence-reading.ts --from saved.json   # the page --save wrote, read again
 * bun scripts/pre-pr-evidence-reading.ts --since <check-in-CI time> --record   # write the run proof
 * ```
 *
 * `--criterion` names the artefact's criterion (default `CRC-A1`), `--project`
 * the checkout whose config names the test command (default the working
 * directory). The reading is `lib/pre-pr-evidence-reading.ts`; this fetches
 * and prints. It exits 0 on a MEASURED reading whatever it reads, because it
 * is a reading and not a gate, and non-zero when the reading could not be
 * taken: no start, a fetch that failed, a page that filled its limit, a saved
 * page this script did not write, or a window where nothing owed the artefact.
 *
 * ## The window is named by its ends, not by a count
 *
 * "The last 50" rolls as pull requests merge, so two readings of it are about
 * different cohorts. `--since` and `--until` name the cohort, and a reading
 * with no `--until` ends at the moment it was taken. A recorded proof's command
 * passes the typed `--since` and the newest row's merge time as `--until`, which
 * re-takes the same cohort; the printed oldest-to-newest span is not what it
 * passes. Each bound is a date, or a date and time with an
 * explicit zone (`windowBound`), and a page that fills `--limit` is refused
 * rather than read as the whole window.
 *
 * ## A saved page carries the limit and window it was fetched with
 *
 * gh's JSON records no page size, and `gh pr list` with no `-L` stops at 30,
 * so a saved file cut short looks exactly like a whole window, and a size
 * typed beside it is only the operator's word. `--save` writes the page with
 * the `-L` this script asked for and the window it searched, and `--from`
 * reads only such a file: the limit and window come from it, and a bare gh
 * array, or `--limit`, `--since` or `--until` beside `--from`, is refused
 * (#3269). The page is then checked exactly as a fetched one is.
 */

import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

import { join } from "node:path";

import {
  GITHUB_SEARCH_CAP,
  parseGhPrList,
  readPrePrEvidence,
  renderPrePrEvidenceReading,
  readRunProofWindowStart,
  recordRunProof,
  runProofRecordConfig,
  windowBound,
  windowStartRefusal,
} from "../lib/pre-pr-evidence-reading.ts";
import { localCalendarDay } from "../lib/local-calendar-day.ts";
import { agentTestCommand, testCommandDecision } from "../lib/test-command.ts";
import { flipCheckboxes, withProofLine } from "./sync-sc-status.ts";

/** The spec whose criteria this records a run proof for (ADR-046). */
const RUN_PROOF_SPEC = "CODE-REVIEW-CONVERGENCE-SPEC.md";

/** The one exit code every refusal routes through. */
export const UNMEASURED_EXIT = 1;

/** The page size a fetch asks for when `--limit` is not passed. A saved page carries its own. */
const DEFAULT_LIMIT = 200;

function refuse(message: string): never {
  process.stderr.write(`pre-pr-evidence-reading: UNMEASURED: ${message}\n`);
  process.exit(UNMEASURED_EXIT);
}

interface Args {
  since?: string;
  until?: string;
  from?: string;
  save?: string;
  repo?: string;
  limit?: number;
  criterion: string;
  project: string;
  record: boolean;
}

function parseArgs(argv: readonly string[]): Args {
  const out: Args = { criterion: "CRC-A1", project: process.cwd(), record: false };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i]!;
    if (flag === "--record") {
      out.record = true;
      continue;
    }
    const value = argv[i + 1];
    if (value === undefined || value.startsWith("--")) refuse(`${flag} needs a value`);
    i++;
    if (flag === "--since") out.since = value;
    else if (flag === "--until") out.until = value;
    else if (flag === "--from") out.from = value;
    else if (flag === "--save") out.save = value;
    else if (flag === "--repo") out.repo = value;
    else if (flag === "--criterion") out.criterion = value;
    else if (flag === "--project") out.project = value;
    else if (flag === "--limit") {
      const n = Number(value);
      if (!Number.isInteger(n) || n < 1) refuse(`--limit must be a whole number above 0, not "${value}"`);
      // GitHub's search returns at most 1000 results, so a larger page never fills and a truncated window reads MEASURED.
      if (n > GITHUB_SEARCH_CAP) {
        refuse(`--limit must be ${GITHUB_SEARCH_CAP} or less, GitHub's search cap, not ${n}: narrow the window with --since and --until instead`);
      }
      out.limit = n;
    } else refuse(`unknown argument "${flag}"`);
  }
  if (out.from !== undefined) {
    // A saved page carries its own limit and window, so any typed beside it would be the operator's word again.
    for (const flag of ["limit", "since", "until", "save"] as const) {
      if (out[flag] !== undefined) {
        refuse(`--${flag} cannot be passed with --from: the file --save wrote carries its limit and window, and reads them`);
      }
    }
  }
  if (out.record && out.from !== undefined) {
    // A saved file is a page somebody could have edited; the proof's command re-takes a live fetch.
    refuse("--record cannot be passed with --from: a run proof is a reading taken live, so its command can be run again");
  }
  if (out.record && out.repo !== undefined) {
    // The recorded command re-takes the cohort in this checkout's repository; another's PRs would not reproduce there.
    refuse("--record cannot be passed with --repo: a run proof is read over this repository's own pull requests");
  }
  // Read from git, in the checkout --project names, and only when recording: a plain reading needs no start.
  const windowStart = out.record ? readRunProofWindowStart(out.project) : null;
  if (windowStart !== null) {
    // Before any fetch: with the start UNMEASURED there is nothing a reading could prove.
    const notLive = windowStartRefusal(windowStart.start, windowStart.reason);
    if (notLive !== null) refuse(`not recorded: ${notLive}`);
  }
  for (const flag of ["since", "until"] as const) {
    const value = out[flag];
    if (value === undefined) continue;
    const bound = windowBound(value, flag === "until" ? "end" : "start");
    if (bound === null) {
      refuse(
        `--${flag} must be a date, or a date and time with a zone, such as 2026-11-30 or ` +
          `2026-11-30T14:03:33Z, not "${value}"`,
      );
    }
    out[flag] = bound;
  }
  if (windowStart?.start != null && out.since !== undefined && !(Date.parse(out.since) >= Date.parse(windowStart.start))) {
    // Also before any fetch: a window that opens before the check reached CI cannot be recorded, whatever it reads.
    refuse(`not recorded: the window starts ${out.since}, before the check reached CI at ${windowStart.start}`);
  }
  if (out.from === undefined && out.since === undefined) {
    refuse("pass --since <ISO time> to name the window's start, or --from <file> to read a saved one");
  }
  return out;
}

/** What `--save` writes: the page as gh printed it, with the limit and window it was fetched with. */
interface SavedPage {
  readonly limit: number;
  readonly since: string;
  readonly until: string | null;
  readonly prs: unknown;
}

function readSaved(path: string): SavedPage {
  let doc: unknown;
  try {
    doc = JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    refuse(`could not read ${path}: ${(err as Error).message}`);
  }
  if (Array.isArray(doc)) {
    refuse(
      `${path} is a bare gh array, which records no page size: gh pr list with no -L stops at 30, so a page cut ` +
        `short would read as the whole window. Save the window with --since, --limit and --save instead`,
    );
  }
  if (doc === null || typeof doc !== "object") refuse(`${path} is not a page --save wrote: it is not a JSON object`);
  const { limit, since, until, prs } = doc as Record<string, unknown>;
  if (!Number.isInteger(limit) || (limit as number) < 1 || (limit as number) > GITHUB_SEARCH_CAP) {
    refuse(`${path} is not a page --save wrote: its limit is ${JSON.stringify(limit)}, not a whole number from 1 to ${GITHUB_SEARCH_CAP}`);
  }
  if (typeof since !== "string" || windowBound(since) !== since) {
    refuse(`${path} is not a page --save wrote: its since is ${JSON.stringify(since)}, not a UTC time in whole seconds`);
  }
  if (until !== null && (typeof until !== "string" || windowBound(until, "end") !== until)) {
    refuse(`${path} is not a page --save wrote: its until is ${JSON.stringify(until)}, not null or a UTC time in whole seconds`);
  }
  return { limit: limit as number, since, until: until as string | null, prs };
}

function fetchMerged(args: Args): unknown {
  const gh = [
    "pr", "list", "--state", "merged",
    "--search", args.until === undefined ? `merged:>=${args.since}` : `merged:${args.since}..${args.until}`,
    "-L", String(args.limit ?? DEFAULT_LIMIT),
    "--json", "number,mergedAt,body,files,changedFiles,author",
    ...(args.repo ? ["-R", args.repo] : []),
  ];
  const r = spawnSync("gh", gh, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  if (r.status !== 0) refuse(`gh pr list exited ${r.status ?? r.signal}: ${(r.stderr ?? "").trim()}`);
  try {
    return JSON.parse(r.stdout);
  } catch (err) {
    refuse(`gh pr list printed something that is not JSON: ${(err as Error).message}`);
  }
}

const args = parseArgs(process.argv.slice(2));

let page: SavedPage;
if (args.from !== undefined) {
  page = readSaved(args.from);
} else {
  page = { limit: args.limit ?? DEFAULT_LIMIT, since: args.since!, until: args.until ?? null, prs: fetchMerged(args) };
  if (args.save !== undefined) {
    try {
      writeFileSync(args.save, `${JSON.stringify(page, null, 2)}\n`);
    } catch (err) {
      refuse(`could not save the page to ${args.save}: ${(err as Error).message}`);
    }
  }
}
const raw = page.prs;

let parsed: ReturnType<typeof parseGhPrList>;
try {
  parsed = parseGhPrList(raw);
} catch (err) {
  refuse((err as Error).message);
}

// Through the loader: a malformed config throws, and that is a refusal, never a default command.
let testCommand: string;
try {
  testCommand = testCommandDecision(args.project).command;
} catch (err) {
  refuse(`the test command could not be read from ${args.project}: ${(err as Error).message}`);
}

// `dev.agentTestCmd` is the command AGENTS.md tells an agent to paste (#3555); `prose:` is guidance, not a command.
let agentTest: string | null;
try {
  const declared = agentTestCommand(args.project);
  agentTest = declared !== null && !declared.startsWith("prose:") ? declared : null;
} catch (err) {
  refuse(`the agent test command could not be read from ${args.project}: ${(err as Error).message}`);
}

const reading = readPrePrEvidence(parsed.prs, args.criterion, testCommand, {
  agentTestCommand: agentTest,
  since: page.since,
  until: page.until ?? undefined,
  // A saved page is checked against the -L it was fetched with, which the file carries, as a fetched page is.
  limit: page.limit,
  saved: args.from !== undefined,
  malformed: parsed.malformed,
});
process.stdout.write(renderPrePrEvidenceReading(reading));
if (reading.reading === "UNMEASURED") refuse(reading.reason ?? "the reading could not be taken");

if (args.record) {
  const specsDir = join(args.project, "specs");
  const done = recordRunProof({
    reading,
    page,
    ...runProofRecordConfig(args.project),
    // A reading is a dated observation; the day is the day it was taken.
    date: localCalendarDay(),
    specText: readFileSync(join(specsDir, RUN_PROOF_SPEC), "utf8"),
    writer: withProofLine,
    flip: (id, proof) => flipCheckboxes(RUN_PROOF_SPEC, [id], specsDir, false, new Map([[id, proof]])),
  });
  if ("refusal" in done) refuse(`not recorded: ${done.refusal}`);
  process.stdout.write(`recorded ${args.criterion}: proved-by: ${done.proof}\n`);
}
