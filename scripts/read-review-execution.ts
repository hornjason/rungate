#!/usr/bin/env bun
/**
 * Read what the Claude review run actually did, and refuse on UNMEASURED.
 *
 * Written for the trial reviewer's post-step (#732 AC-1/AC-2). The trial was
 * deleted in #2627. ADR-025 retired CRC-M18 (#2651), and this script is kept
 * for CRC-M13: its tool-call census is what that criterion needs the required
 * reviewer to report. Its caller is the CLI: `rungate read-review-execution`
 * dispatches here (`lib/cli-commands.ts`, #1663), and `package.json`'s `files`
 * ships it, so a consumer's `bunx rungate@<pin>` can run it. The required
 * reviewer's report step calls it on both no-payload routes, once per review
 * run, with `--execution-file` only (`report_reading` in
 * `lib/scaffold/ai-review-step.ts`, #3132). It prints the report and never
 * reads the exit code. That reviewer posts no GitHub review and has no gather
 * step, so each of those readings also carries REVIEW_COUNT_UNAVAILABLE and
 * DIFF_SCOPE_UNAVAILABLE. Neither bears on the tool-call census.
 * Every decision is `reviewExecutionReading`'s; this file reads argv, reads a
 * file, prints, and exits. There is exactly ONE `process.exit` with a non-zero
 * argument in it and that argument is `REVIEW_UNMEASURED_EXIT`, declared once
 * in `lib/review-execution-reading.ts` — so a mutant with the constant set to
 * `0` cannot be bypassed by a second inlined refusal.
 *
 * ```
 * bun scripts/read-review-execution.ts \
 *   --execution-file "$RUNNER_TEMP/claude-execution-output.json" \
 *   --reviews-before 2 --reviews-after 3 \
 *   --files-read 2 --files-seen 2
 * ```
 *
 * The two file counts were the trial's gather-step outputs (#1934): files
 * whose whole diff reached the agent, of the files in the pull request. That
 * step, scripts/review-diff-subject.ts, was deleted in #2651, so nothing
 * produces them now; a caller that passes none gets `DIFF_SCOPE_UNAVAILABLE`,
 * never "whole".
 *
 * Two counts, differenced here, because a TOTAL makes the second run of any
 * reviewed PR unfalsifiable: #746's first dispatch left one review on it, and
 * a total would have read `1` for every run after that including one that
 * posted nothing.
 *
 * Both counts must be the reviewer's own reviews on the pull request, not all
 * of them. Two integers carry no author, so a human review submitted while the
 * agent runs would otherwise read as this run's review (review of #3121). The
 * caller is the only party that can filter by author, and the usage
 * `rungate read-review-execution --help` prints says so.
 *
 * Either count absent, non-numeric, or the string `unknown` means the caller
 * could not count: that is `REVIEW_COUNT_UNAVAILABLE`, not zero. An absent
 * count and a count of zero are different states and only one of them is a
 * finding about the review.
 */

import { existsSync, readFileSync } from "node:fs";
import {
  REVIEW_UNMEASURED_EXIT,
  reviewExecutionReading,
  reviewReadingReport,
} from "../lib/review-execution-reading";

function flag(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? undefined : process.argv[i + 1];
}

const executionFile = flag("execution-file");
// A path that exists and cannot be read — a directory, a file without read
// permission — is UNREADABLE, never ABSENT: the file is there. The empty
// string is the bytes that were read, which the reading refuses by name, and
// the IO error is printed with the report so the annotation says why (review
// of #3121). Without the catch, the throw escaped as a stack trace with no
// report and no annotation.
let executionFileRaw: string | null = null;
let readError: string | null = null;
if (executionFile && existsSync(executionFile)) {
  try {
    executionFileRaw = readFileSync(executionFile, "utf8");
  } catch (err) {
    executionFileRaw = "";
    readError = `could not read ${executionFile}: ${(err as NodeJS.ErrnoException).code ?? (err as Error).message}`;
  }
}

const count = (name: string): number | null => {
  const raw = flag(name);
  return raw === undefined || !/^\d+$/.test(raw) ? null : Number(raw);
};
const before = count("reviews-before");
const after = count("reviews-after");
const reviewsPosted = before === null || after === null ? null : Math.max(0, after - before);

const filesRead = count("files-read");
const filesSeen = count("files-seen");

const reading = reviewExecutionReading({
  executionFileRaw,
  reviewsPosted,
  diffScope: filesRead === null || filesSeen === null ? null : { filesRead, filesSeen },
});

const report = reviewReadingReport(reading) + (readError ? `\n  (${readError})` : "");
console.log(report);

if (reading.reading === "UNMEASURED") {
  // A GitHub annotation, so the state is visible on the run page and not only
  // in a log nobody opens. `::error::` collapses newlines, hence the join.
  console.log(`::error title=Claude review UNMEASURED::${report.split("\n").join(" | ")}`);
  process.exit(REVIEW_UNMEASURED_EXIT);
}
