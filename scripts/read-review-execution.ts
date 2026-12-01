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
 *
 * ## The scope reading (#3253)
 *
 * `--checkout-root` turns on a second reading, `scopeReadsReading`: what a
 * narrowed round READ, path by path, against the files it was told it could
 * read. Its inputs are the checkout, the job's changed-file list
 * (`--changed-files`), the carry file the carried findings' files are read
 * from (`--carry-file`), the conventions file the prompt names
 * (`--conventions-file`, repeatable) and the directory holding the job's own
 * inputs (`--input-dir`, repeatable). The required reviewer's persist step
 * calls it once per review run on a round whose carry file says
 * `review_scope=diff`, with `--scope-json`, and records the reading in the
 * round's ledger entry (`buildPersistScript` in
 * `lib/scaffold/ai-review-step.ts`).
 *
 * `--scope-json` prints that reading alone, as one JSON line, and takes no
 * census, so it exits 0: the refusal below is the census's and only the
 * census's. Without it the report gains the scope lines after the census.
 *
 * The reader is pure over path strings, so it cannot tell `lib` the directory
 * from a file, nor a file from a symlink to one outside the checkout. This
 * script has the checkout, so before the call it drops every scope entry that
 * is a directory there (review of #3254) or that is reached through a symlink
 * (review of #3279).
 */

import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { relative, resolve } from "node:path";
import {
  REVIEW_UNMEASURED_EXIT,
  carriedFilesFromCarry,
  reviewExecutionReading,
  reviewReadingReport,
  scopeReadsReading,
  scopeReadsReport,
} from "../lib/review-execution-reading";

function flag(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? undefined : process.argv[i + 1];
}

/** Every value a repeatable flag was given, in order. */
function flagAll(name: string): string[] {
  const values: string[] = [];
  process.argv.forEach((a, i) => {
    if (a === `--${name}` && i + 1 < process.argv.length) values.push(process.argv[i + 1]!);
  });
  return values;
}

/** A file's text, or `null` when it is absent or cannot be read. */
function readOrNull(path: string | undefined): string | null {
  if (!path || !existsSync(path)) return null;
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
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

const checkoutRoot = flag("checkout-root");
const scopeJson = process.argv.includes("--scope-json");

// The scope reading, when asked for. An unreadable changed-file list is
// `null`, which the reading names NO_CHANGED_FILES; an unreadable carry file
// carries no file, which errs toward a read of it being outside the scope.
const scope =
  checkoutRoot === undefined && !scopeJson
    ? null
    : (() => {
        const root = checkoutRoot ?? "";
        const isDirectory = (p: string) => {
          try {
            return root !== "" && statSync(resolve(root, p)).isDirectory();
          } catch {
            return false;
          }
        };
        // A Read follows a symlink, so an entry reached through one — the
        // file itself or any directory above it — would read as the changed
        // file while returning whatever the link points at (PR #3279 review).
        // Such an entry admits nothing. The root's own real path is taken
        // first, so a checkout under a linked directory (macOS's /var) is not
        // mistaken for a link in the entry. A path that does not exist (a
        // file the diff deleted) has nothing to follow and is kept; any other
        // failure to resolve drops the entry, which errs toward WIDENED.
        const realRoot = (() => {
          try {
            return root === "" ? "" : realpathSync(root);
          } catch {
            return "";
          }
        })();
        const reachedThroughALink = (p: string) => {
          if (realRoot === "") return false;
          try {
            return realpathSync(resolve(root, p)) !== resolve(realRoot, relative(resolve(root), resolve(root, p)));
          } catch (e) {
            return (e as NodeJS.ErrnoException).code !== "ENOENT";
          }
        };
        const files = (list: string[]) => list.filter(p => !isDirectory(p) && !reachedThroughALink(p));
        const changedRaw = readOrNull(flag("changed-files"));
        const changed = changedRaw === null ? null : changedRaw.split(/\r?\n/).filter(l => l !== "");
        return scopeReadsReading({
          executionFileRaw,
          checkoutRoot: root,
          changedFiles: changed === null ? null : files(changed),
          carriedFiles: files(carriedFilesFromCarry(readOrNull(flag("carry-file")) ?? "")),
          conventionFiles: files(flagAll("conventions-file")),
          inputDirs: flagAll("input-dir"),
        });
      })();

if (scopeJson) {
  console.log(JSON.stringify(scope));
} else {
  const reading = reviewExecutionReading({
    executionFileRaw,
    reviewsPosted,
    diffScope: filesRead === null || filesSeen === null ? null : { filesRead, filesSeen },
  });

  const report =
    reviewReadingReport(reading) +
    (readError ? `\n  (${readError})` : "") +
    (scope === null ? "" : `\n${scopeReadsReport(scope)}`);
  console.log(report);

  if (reading.reading === "UNMEASURED") {
    // A GitHub annotation, so the state is visible on the run page and not only
    // in a log nobody opens. `::error::` collapses newlines, hence the join.
    console.log(`::error title=Claude review UNMEASURED::${report.split("\n").join(" | ")}`);
    process.exit(REVIEW_UNMEASURED_EXIT);
  }
}
