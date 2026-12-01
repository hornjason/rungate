#!/usr/bin/env bun
/**
 * Take the run reading for a pre-PR artefact over the pull requests merged
 * since a named time, and print it (#3201, ADR-033 decision 5).
 *
 * ```sh
 * bun scripts/pre-pr-evidence-reading.ts --since 2026-11-30T14:03:33Z
 * bun scripts/pre-pr-evidence-reading.ts --since 2026-11-30T14:03:33Z --until 2026-12-01T08:24:26Z
 * bun scripts/pre-pr-evidence-reading.ts --since 2026-11-30 --repo owner/name --limit 300
 * bun scripts/pre-pr-evidence-reading.ts --from saved.json --limit 300   # gh pr list's JSON, saved with -L 300
 * ```
 *
 * `--criterion` names the artefact's criterion (default `CRC-A1`), `--project`
 * the checkout whose config names the test command (default the working
 * directory). The reading is `lib/pre-pr-evidence-reading.ts`; this fetches
 * and prints. It exits 0 on a MEASURED reading whatever it reads, because it
 * is a reading and not a gate, and non-zero when the reading could not be
 * taken: no start, a fetch that failed, a page that filled its limit, a saved
 * page with no limit, or a window where nothing owed the artefact.
 *
 * ## The window is named by its ends, not by a count
 *
 * "The last 50" rolls as pull requests merge, so two readings of it are about
 * different cohorts. `--since` and `--until` name the cohort, and a reading
 * with no `--until` ends at the moment it was taken, so its printed span is
 * what a re-take passes. Each bound is a date, or a date and time with an
 * explicit zone (`windowBound`), and a page that fills `--limit` is refused
 * rather than read as the whole window.
 *
 * ## A saved page names the limit it was saved with
 *
 * gh's JSON records no page size, and `gh pr list` with no `-L` stops at 30,
 * so a saved file cut short looks exactly like a whole window. `--from`
 * therefore needs `--limit`, the `-L` the file was saved with, and the page is
 * checked against it exactly as a fetched page is (#3269).
 */

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

import {
  GITHUB_SEARCH_CAP,
  parseGhPrList,
  readPrePrEvidence,
  renderPrePrEvidenceReading,
  windowBound,
} from "../lib/pre-pr-evidence-reading.ts";
import { testCommandDecision } from "../lib/test-command.ts";

/** The one exit code every refusal routes through. */
export const UNMEASURED_EXIT = 1;

/** The page size a fetch asks for when `--limit` is not passed. A saved page has no default. */
const DEFAULT_LIMIT = 200;

function refuse(message: string): never {
  process.stderr.write(`pre-pr-evidence-reading: UNMEASURED: ${message}\n`);
  process.exit(UNMEASURED_EXIT);
}

interface Args {
  since?: string;
  until?: string;
  from?: string;
  repo?: string;
  limit?: number;
  criterion: string;
  project: string;
}

function parseArgs(argv: readonly string[]): Args {
  const out: Args = { criterion: "CRC-A1", project: process.cwd() };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i]!;
    const value = argv[i + 1];
    if (value === undefined || value.startsWith("--")) refuse(`${flag} needs a value`);
    i++;
    if (flag === "--since") out.since = value;
    else if (flag === "--until") out.until = value;
    else if (flag === "--from") out.from = value;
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
  if (out.from === undefined && out.since === undefined) {
    refuse("pass --since <ISO time> to name the window's start, or --from <file> to read a saved one");
  }
  if (out.from !== undefined && out.limit === undefined) {
    refuse(
      "--from needs --limit, the -L the file was saved with: a saved page records no limit, and gh pr list " +
        "with no -L stops at 30, so a page cut short would read as the whole window",
    );
  }
  return out;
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

let raw: unknown;
if (args.from !== undefined) {
  try {
    raw = JSON.parse(readFileSync(args.from, "utf8"));
  } catch (err) {
    refuse(`could not read ${args.from}: ${(err as Error).message}`);
  }
} else {
  raw = fetchMerged(args);
}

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

const reading = readPrePrEvidence(parsed.prs, args.criterion, testCommand, {
  since: args.since,
  until: args.until,
  // A saved page is checked against the -L it was saved with, as a fetched page is against the one it asked for.
  limit: args.limit ?? DEFAULT_LIMIT,
  saved: args.from !== undefined,
  malformed: parsed.malformed,
});
process.stdout.write(renderPrePrEvidenceReading(reading));
if (reading.reading === "UNMEASURED") refuse(reading.reason ?? "the reading could not be taken");
