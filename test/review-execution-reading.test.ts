/**
 * A review that produced no output does not conclude success (#732 AC-1/AC-2).
 *
 * Both runs on #732's table concluded SUCCESS having posted nothing, and the
 * job had no way to notice: `claude-code-action` reports success when the CLI
 * exits zero, and a CLI that made no tool calls and posted no comments exits
 * zero. `0`, `{}`, `null` and `SKIP` are indistinguishable from success —
 * `.claude/rules/config-access.md` — and so is a review that produced none.
 *
 * ## The table could not answer AC-2 either, which is the first thing fixed
 *
 * "tool calls of any kind: 0" is not readable from either run's log. The
 * action prints `Running Claude Code via SDK (full output hidden for
 * security)` and the JSON result block carries `num_turns: 7`,
 * `permission_denials_count: 0` and `total_cost_usd` and no per-tool record.
 * `num_turns: 13` with 4 denials in the other run is in fact evidence the
 * agent WAS attempting tool calls — the opposite of what the table argues.
 * So the count has to come from the action's `execution_file`, which nothing
 * was reading. `show_full_output: true` would also expose it and is NOT used:
 * it prints every tool RESULT into a log that is public on this repository,
 * which is the egress sink again by a different route.
 *
 * ## Four states, and the two that are not zero
 *
 * `EXECUTION_FILE_ABSENT` and `EXECUTION_FILE_UNREADABLE` are the instrument
 * failing. `REVIEW_COUNT_UNAVAILABLE` is the caller unable to count. None of
 * those is "no review was posted", and a reading that folded them into zero
 * would report a true-looking fact about a measurement that never happened —
 * `.claude/rules/checks-must-be-able-to-fail.md`'s third kind of zero.
 *
 * ## The cheapest wrong fix, named, and whether these cases survive it
 *
 * **Make the post-step `continue-on-error: true`.** The symptom an operator
 * sees is a red job on a PR that was reviewed fine, and one line makes it stop
 * while leaving the job green for a run that did nothing — #732 restored in
 * full. These cases survive it: nothing here reads the workflow's step
 * options, they read the SCRIPT's exit code, and the exit code is unchanged by
 * that repair. What would NOT survive it is a case asserting "the job fails",
 * which is the case not to write.
 *
 * **And the one that looks like hardening: assert only that the script
 * PRINTS `UNMEASURED`.** It passes under a script that prints and exits zero,
 * which is the whole defect. Every case below that cares reads the exit code.
 */

import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  REVIEW_UNMEASURED_EXIT,
  reviewExecutionReading,
  reviewReadingReport,
  scopeReadsReading,
} from "../lib/review-execution-reading";
import { CLI_COMMANDS, UNKNOWN_COMMAND_EXIT } from "../lib/cli-commands";

const REPO = join(import.meta.dir, "..");
const SCRIPT = join(REPO, "scripts", "read-review-execution.ts");
const LIB = join(REPO, "lib", "review-execution-reading.ts");

/** An execution file holding `calls` tool uses, in the SDK's own shape. */
function executionFile(toolNames: string[]): string {
  return JSON.stringify([
    { type: "system", subtype: "init" },
    {
      type: "assistant",
      message: {
        content: [
          { type: "text", text: "looking" },
          ...toolNames.map((name, i) => ({
            type: "tool_use",
            id: `t${i}`,
            name,
            input: {},
          })),
        ],
      },
    },
    { type: "result", subtype: "success", num_turns: 7 },
  ]);
}

/** The diff the agent saw was the whole of a one-file diff. */
const WHOLE = { filesRead: 1, filesSeen: 1 };

describe("a review that produced no output is UNMEASURED, not success (#732)", () => {
  test("AC-1: zero reviews on the pull request is UNMEASURED and says so by name", () => {
    const r = reviewExecutionReading({
      executionFileRaw: executionFile(["mcp__github__create_pending_pull_request_review"]),
      reviewsPosted: 0,
      diffScope: WHOLE,
    });
    expect(r.reading).toBe("UNMEASURED");
    expect(r.reasons).toContain("NO_REVIEW_POSTED");
    expect(r.toolCalls).toBe(1);
  });

  test("AC-2: zero tool calls is UNMEASURED even when a review somehow exists", () => {
    const r = reviewExecutionReading({
      executionFileRaw: executionFile([]),
      reviewsPosted: 3,
      diffScope: WHOLE,
    });
    expect(r.reading).toBe("UNMEASURED");
    expect(r.reasons).toEqual(["NO_TOOL_CALLS"]);
    expect(r.toolCalls).toBe(0);
  });

  /**
   * The two counts are not two deciders answering one question (fourth shape).
   * This is the input only the tool-call reading reaches and AC-1's is the
   * input only the review count reaches — each has a case nothing else can
   * satisfy, so neither can be deleted while the other holds the line.
   */
  test("AC-3: a run that called the posting tool and posted nothing is a DIFFERENT reading", () => {
    const tried = reviewExecutionReading({
      executionFileRaw: executionFile(["mcp__github__submit_pending_pull_request_review"]),
      reviewsPosted: 0,
      diffScope: WHOLE,
    });
    const neverTried = reviewExecutionReading({
      executionFileRaw: executionFile([]),
      reviewsPosted: 0,
      diffScope: WHOLE,
    });
    expect(tried.reasons).toEqual(["NO_REVIEW_POSTED"]);
    expect(neverTried.reasons).toEqual(["NO_TOOL_CALLS", "NO_REVIEW_POSTED"]);
    expect(reviewReadingReport(tried)).not.toEqual(reviewReadingReport(neverTried));
  });

  test("AC-4: an absent or unreadable execution file is UNMEASURED, not zero tool calls", () => {
    const absent = reviewExecutionReading({
      executionFileRaw: null,
      reviewsPosted: 2,
      diffScope: WHOLE,
    });
    expect(absent.reasons).toEqual(["EXECUTION_FILE_ABSENT"]);
    expect(absent.toolCalls).toBeNull();
    expect(absent.reasons).not.toContain("NO_TOOL_CALLS");

    const garbage = reviewExecutionReading({
      executionFileRaw: "Running Claude Code via SDK (full output hidden for security)",
      reviewsPosted: 2,
      diffScope: WHOLE,
    });
    expect(garbage.reasons).toEqual(["EXECUTION_FILE_UNREADABLE"]);
    expect(garbage.toolCalls).toBeNull();
  });

  test("AC-5: an uncounted review total is UNMEASURED, not zero reviews", () => {
    const r = reviewExecutionReading({
      executionFileRaw: executionFile(["mcp__github__add_comment_to_pending_review"]),
      reviewsPosted: null,
      diffScope: WHOLE,
    });
    expect(r.reasons).toEqual(["REVIEW_COUNT_UNAVAILABLE"]);
    expect(r.reasons).not.toContain("NO_REVIEW_POSTED");
  });

  test("AC-6: a diff with no file reviewed whole is UNMEASURED — a review of nothing whole is not a review", () => {
    const r = reviewExecutionReading({
      executionFileRaw: executionFile(["mcp__github__submit_pending_pull_request_review"]),
      reviewsPosted: 1,
      diffScope: { filesRead: 0, filesSeen: 1 },
    });
    expect(r.reasons).toEqual(["DIFF_TRUNCATED"]);
  });

  /**
   * The positive control. Without it every case above is satisfied by a
   * reading that says UNMEASURED unconditionally, which is a refusal nobody
   * can clear and therefore a refusal everyone switches off.
   */
  test("AC-7: a run that called tools and posted a review is MEASURED", () => {
    const r = reviewExecutionReading({
      executionFileRaw: executionFile([
        "mcp__github__create_pending_pull_request_review",
        "mcp__github__add_comment_to_pending_review",
        "mcp__github__submit_pending_pull_request_review",
      ]),
      reviewsPosted: 1,
      diffScope: WHOLE,
    });
    expect(r.reading).toBe("MEASURED");
    expect(r.reasons).toEqual([]);
    expect(r.toolCalls).toBe(3);
    expect(r.toolCallsByName["mcp__github__add_comment_to_pending_review"]).toBe(1);
  });

  test("AC-8: the report names every reason and every count — a warning nobody can act on is noise", () => {
    const r = reviewExecutionReading({
      executionFileRaw: executionFile([]),
      reviewsPosted: 0,
      diffScope: { filesRead: 0, filesSeen: 1 },
    });
    const report = reviewReadingReport(r);
    for (const reason of r.reasons) expect(report).toContain(reason);
    expect(report).toContain("tool calls: 0");
    expect(report).toContain("reviews added by this run: 0");
    expect(reviewReadingReport(r).startsWith("UNMEASURED")).toBe(true);
  });

  /**
   * #1934: a diff over the budget is reviewed whole files at a time
   * (`scripts/review-diff-subject.ts`). A review of SOME files whole, with
   * the scope stated, is a reading; a review of NO file whole is not. Before,
   * every over-budget diff was DIFF_TRUNCATED, which made the job red on every
   * DA state-record pull request (#1932: 2 files, 168 KB).
   *
   * The "n of m files read" statement that CRC-M18 named went with it in #2651
   * (ADR-025): the budget belonged to the trial reviewer deleted in #2627.
   */
  test("AC-15: some files reviewed whole is MEASURED", () => {
    const r = reviewExecutionReading({
      executionFileRaw: executionFile(["mcp__github__submit_pending_pull_request_review"]),
      reviewsPosted: 1,
      diffScope: { filesRead: 1, filesSeen: 2 },
    });
    expect(r.reading).toBe("MEASURED");
    expect(r.reasons).toEqual([]);
    expect(r.diffScope).toEqual({ filesRead: 1, filesSeen: 2 });
  });

  test("AC-16: a scope nobody reported, or one that cannot be true, is UNMEASURED by name — not zero, not whole", () => {
    for (const diffScope of [null, { filesRead: 3, filesSeen: 2 }]) {
      const r = reviewExecutionReading({
        executionFileRaw: executionFile(["mcp__github__submit_pending_pull_request_review"]),
        reviewsPosted: 1,
        diffScope,
      });
      expect(r.reasons, JSON.stringify(diffScope)).toEqual(["DIFF_SCOPE_UNAVAILABLE"]);
    }
  });

  test("AC-17: an empty diff has nothing to leave out, so it is not a truncation", () => {
    const r = reviewExecutionReading({
      executionFileRaw: executionFile(["mcp__github__submit_pending_pull_request_review"]),
      reviewsPosted: 1,
      diffScope: { filesRead: 0, filesSeen: 0 },
    });
    expect(r.reading).toBe("MEASURED");
  });
});

/**
 * The script's refusal, mutated.
 *
 * `scripts/rook-review-scope.ts`'s pattern (#129): one exported exit-code
 * constant, a mutant copy with it set to `0`, and each negative case run twice
 * — real refuses, mutant does not. The second assertion is the point. Without
 * it a case that later starts passing for an unrelated reason is
 * indistinguishable from a case that is genuinely caught.
 *
 * The constant lives in `lib/`, not in the script, because the reading needs
 * it too. So the mutant is a copy of BOTH files with the script's relative
 * import rewritten to an absolute path — otherwise the mutant dies on module
 * resolution, which exits non-zero and reads as the mutation having been
 * rejected on the merits.
 */
describe("the script's refusal is load-bearing (#732)", () => {
  const scriptSource = readFileSync(SCRIPT, "utf8");
  const libSource = readFileSync(LIB, "utf8");

  test("AC-9: the exit constant is the script's only non-zero exit", () => {
    const exits = [...scriptSource.matchAll(/process\.exit\(([^)]*)\)/g)].map(m => m[1].trim());
    expect(exits).toEqual(["REVIEW_UNMEASURED_EXIT"]);
    expect(REVIEW_UNMEASURED_EXIT).not.toBe(0);
    // One relative import, and it is the one the mutant rewrites. A second
    // would make the mutant die on module resolution.
    const relatives = [...scriptSource.matchAll(/from "(\.\.?\/[^"]+)"/g)].map(m => m[1]);
    expect(relatives).toEqual(["../lib/review-execution-reading"]);
  });

  function build(zeroed: boolean): string {
    const dir = mkdtempSync(join(tmpdir(), "r732-"));
    const lib = join(dir, "reading.ts");
    const declaration = "export const REVIEW_UNMEASURED_EXIT = 1;";
    if (!libSource.includes(declaration)) {
      throw new Error("could not build the mutant: the exit declaration appears 0 times");
    }
    writeFileSync(
      lib,
      zeroed
        ? libSource.replace(declaration, "export const REVIEW_UNMEASURED_EXIT = 0;")
        : libSource,
    );
    writeFileSync(
      join(dir, "script.ts"),
      scriptSource.replace('"../lib/review-execution-reading"', JSON.stringify(lib)),
    );
    return join(dir, "script.ts");
  }

  function run(script: string, args: string[]) {
    const p = Bun.spawnSync(["bun", script, ...args], { cwd: REPO });
    return { code: p.exitCode, out: new TextDecoder().decode(p.stdout) };
  }

  const dir = mkdtempSync(join(tmpdir(), "r732-fixtures-"));
  const emptyRun = join(dir, "empty.json");
  writeFileSync(emptyRun, executionFile([]));
  const workingRun = join(dir, "worked.json");
  writeFileSync(workingRun, executionFile(["mcp__github__submit_pending_pull_request_review"]));

  const SCOPE = ["--files-read", "1", "--files-seen", "1"];

  test("AC-10: a run with zero tool calls refuses, and the mutant does not", () => {
    const real = run(build(false), ["--execution-file", emptyRun, "--reviews-before", "0", "--reviews-after", "0"]);
    expect(real.out).toContain("UNMEASURED");
    expect(real.out).toContain("NO_TOOL_CALLS");
    expect(real.code).not.toBe(0);

    const mutant = run(build(true), ["--execution-file", emptyRun, "--reviews-before", "0", "--reviews-after", "0"]);
    expect(mutant.out).toContain("UNMEASURED");
    expect(mutant.code).toBe(0);
  });

  test("AC-11: an absent execution file refuses — the state the two green runs were in", () => {
    const real = run(build(false), [
      "--execution-file",
      join(dir, "does-not-exist.json"),
      "--reviews-before",
      "0",
      "--reviews-after",
      "1",
    ]);
    expect(real.out).toContain("EXECUTION_FILE_ABSENT");
    expect(real.code).not.toBe(0);
  });

  /**
   * The positive control for the harness. A script that refuses everything
   * would pass AC-10 and AC-11 and be useless, and a spawn that failed to
   * resolve its imports exits non-zero and looks exactly like a refusal.
   */
  test("AC-12: a run that worked exits zero and says MEASURED", () => {
    const real = run(build(false), ["--execution-file", workingRun, "--reviews-before", "2", "--reviews-after", "3", ...SCOPE]);
    expect(real.out).toContain("MEASURED");
    expect(real.out).not.toContain("UNMEASURED");
    expect(real.code).toBe(0);
  });

  /**
   * The hole the first live dispatch opened, and the reason the script takes
   * two counts rather than one.
   *
   * Dispatch 39337986456 posted one review on PR #746. With a TOTAL, every
   * later run of that PR reads `reviews posted: 1` — including a run that
   * posted nothing, which is precisely the state #732 is about. The second
   * run of any reviewed pull request would have been unfalsifiable, and the
   * only way to see it is to run the thing and look at the number it leaves
   * behind.
   */
  test("AC-14: a run that adds nothing to an already-reviewed PR is UNMEASURED", () => {
    const addedNothing = run(build(false), [
      "--execution-file",
      workingRun,
      "--reviews-before",
      "1",
      "--reviews-after",
      "1",
    ]);
    expect(addedNothing.out).toContain("NO_REVIEW_POSTED");
    expect(addedNothing.code).not.toBe(0);

    // The pair differs in the BEFORE count and in nothing else, so the
    // comparison is a measurement of the difference and not of the total
    // (#585). A total reads `1` for both of these.
    const addedOne = run(build(false), [
      "--execution-file",
      workingRun,
      "--reviews-before",
      "0",
      "--reviews-after",
      "1",
      ...SCOPE,
    ]);
    expect(addedOne.out).toContain("MEASURED");
    expect(addedOne.code).toBe(0);
  });

  /**
   * #1934, through the script the workflow runs. A partial review exits zero
   * and says so in a warning annotation, so the scope is on the run page; a
   * workflow that passed no scope refuses, because what the agent saw is then
   * unestablished.
   */
  test("AC-18: part of the diff reviewed whole exits zero, and states no coverage since CRC-M18 retired", () => {
    const partial = run(build(false), [
      "--execution-file", workingRun, "--reviews-before", "0", "--reviews-after", "1",
      "--files-read", "1", "--files-seen", "2",
    ]);
    expect(partial.code).toBe(0);
    expect(partial.out).not.toContain("covered part of the diff");
    expect(partial.out).not.toContain("files read");

    const whole = run(build(false), ["--execution-file", workingRun, "--reviews-before", "0", "--reviews-after", "1", ...SCOPE]);
    expect(whole.out).not.toContain("::warning");
  });

  test("AC-19: no scope, or no file reviewed whole, refuses", () => {
    const unscoped = run(build(false), ["--execution-file", workingRun, "--reviews-before", "0", "--reviews-after", "1"]);
    expect(unscoped.out).toContain("DIFF_SCOPE_UNAVAILABLE");
    expect(unscoped.code).not.toBe(0);

    const nothingWhole = run(build(false), [
      "--execution-file", workingRun, "--reviews-before", "0", "--reviews-after", "1",
      "--files-read", "0", "--files-seen", "2",
    ]);
    expect(nothingWhole.out).toContain("DIFF_TRUNCATED");
    expect(nothingWhole.code).not.toBe(0);
  });

  test("AC-13: an uncountable review total refuses rather than reading as zero reviews", () => {
    const unknown = run(build(false), [
      "--execution-file",
      workingRun,
      "--reviews-before",
      "unknown",
      "--reviews-after",
      "3",
    ]);
    expect(unknown.out).toContain("REVIEW_COUNT_UNAVAILABLE");
    expect(unknown.out).not.toContain("NO_REVIEW_POSTED");
    expect(unknown.code).not.toBe(0);
  });
});

/**
 * CRC-M19 (#2651, ADR-025 decision 5): CRC-M18 is retired, and the
 * diff-budget script it named is deleted. The reading module CRC-M13 needs is
 * kept.
 *
 * What was broken to prove it: restoring `reviewCoverage` or the script
 * reddens the first two cases; dropping the tool-call census reddens the
 * third; leaving CRC-M18 ticked or in Phase 5 reddens the last.
 */
describe("CRC-M19: CRC-M18 is retired with its diff-budget script, and the census half stays", () => {
  const repo = (p: string) => join(import.meta.dir, "..", p);

  test("the diff-budget script and its suite are gone", () => {
    expect(existsSync(repo("scripts/review-diff-subject.ts"))).toBe(false);
    expect(existsSync(repo("test/review-diff-subject.test.ts"))).toBe(false);
  });

  test("the reading module no longer states coverage as n of m files read", async () => {
    const mod = await import("../lib/review-execution-reading");
    expect("reviewCoverage" in mod, "the coverage statement CRC-M18 named is still exported").toBe(false);
    const r = reviewExecutionReading({
      executionFileRaw: executionFile(["mcp__github__submit_pending_pull_request_review"]),
      reviewsPosted: 1,
      diffScope: { filesRead: 1, filesSeen: 2 },
    });
    expect(reviewReadingReport(r)).not.toContain("coverage:");
  });

  test("the tool-call census is still computed and reported", () => {
    const r = reviewExecutionReading({
      executionFileRaw: executionFile(["Read", "Read", "mcp__github__submit_pending_pull_request_review"]),
      reviewsPosted: 1,
      diffScope: { filesRead: 1, filesSeen: 1 },
    });
    expect(r.toolCallsByName["Read"]).toBe(2);
    expect(reviewReadingReport(r)).toContain("Read×2");
  });

  test("the spec carries CRC-M18 unticked and placed as not adopted, not in Phase 5", () => {
    const spec = readFileSync(repo("specs/CODE-REVIEW-CONVERGENCE-SPEC.md"), "utf-8");
    expect(spec).toMatch(/^- \[ \] CRC-M18:/m);
    const row = (label: string) => spec.split("\n").find(l => l.startsWith(`| **${label}`)) ?? "";
    expect(row("Not adopted — deliberate").split("|")[2]).toContain("CRC-M18");
    expect(row("Phase 5").split("|")[2]).not.toContain("CRC-M18");
  });
});

/**
 * #1663, slice 1: the reader is published as `rungate read-review-execution`.
 *
 * The required reviewer runs in consumer repositories through
 * `bunx rungate@<pin>`, and an installed copy carries only what
 * `package.json`'s `files` lists. Before this slice the script was in neither
 * the registry nor `files`, and its docblock said nothing invokes it, so a
 * consumer had no command to call: the reading existed only for somebody
 * reading this repository's source. Wiring the reviewer's no-payload route to
 * the command is a later slice, and it can call nothing until a release
 * carries this one.
 *
 * Every dispatched case runs the real bin from a scratch cwd and asserts the
 * reader's own output beside its exit, because the dispatcher has refusals of
 * its own: an unregistered name exits `UNKNOWN_COMMAND_EXIT`, and a missing
 * script exits `INCOMPLETE_INSTALL_EXIT`, which is 1 exactly as the reader's
 * `REVIEW_UNMEASURED_EXIT` is. No exit code can tell that refusal from the
 * reader's, so the refusing case asserts `NO_TOOL_CALLS` and the annotation,
 * which only the reader prints.
 *
 * `package.json`'s `files` entry is asserted by the SC-809 sweep in
 * `test/cli-contract.test.ts`, which covers every registered command; it is
 * not restated here.
 */
describe("#1663: the reader is published as a CLI command", () => {
  const BIN = join(REPO, "bin", "rungate.ts");
  const fixtures = mkdtempSync(join(tmpdir(), "rg-1663-fixtures-"));
  const readAndPosted = join(fixtures, "read-and-posted.json");
  writeFileSync(readAndPosted, executionFile(["Read", "Grep", "mcp__github__submit_pending_pull_request_review"]));
  const readNothing = join(fixtures, "read-nothing.json");
  writeFileSync(readNothing, executionFile([]));
  afterAll(() => rmSync(fixtures, { recursive: true, force: true }));

  function dispatch(args: string[]) {
    const scratch = mkdtempSync(join(tmpdir(), "rg-1663-cwd-"));
    try {
      const p = Bun.spawnSync(["bun", BIN, "read-review-execution", ...args], { cwd: scratch });
      return {
        code: p.exitCode,
        out: new TextDecoder().decode(p.stdout),
        err: new TextDecoder().decode(p.stderr),
        wrote: readdirSync(scratch),
      };
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }

  test("it is registered, and dispatches to this script", () => {
    expect(Object.keys(CLI_COMMANDS)).toContain("read-review-execution");
    expect(CLI_COMMANDS["read-review-execution"]!.script).toBe("scripts/read-review-execution.ts");
  });

  test("its usage names every flag the script reads", () => {
    const usage = CLI_COMMANDS["read-review-execution"]!.usage;
    const read = [...readFileSync(SCRIPT, "utf8").matchAll(/(?:flag|count)\("([a-z-]+)"\)/g)].map(m => m[1]!);
    expect(read.length, "the sweep found no flag reads in the script").toBeGreaterThanOrEqual(5);
    for (const name of read) expect(usage, `usage omits --${name}`).toContain(`--${name}`);
  });

  /**
   * Review of #3121, round 1: the usage said it exits 1 "when a count or the
   * file is missing", and the reader also refuses on zero tool calls, no
   * review added and no file read whole. So the usage names every reason the
   * reading can refuse with, swept from the one decider's `add("…")` calls,
   * and states the two caller contracts the reader cannot check itself.
   */
  test("its usage names every reason the reading can refuse with, and the caller's contracts", () => {
    const usage = CLI_COMMANDS["read-review-execution"]!.usage;
    const reasons = [...readFileSync(LIB, "utf8").matchAll(/add\(\s*"([A-Z_]+)"/g)].map(m => m[1]!);
    expect(reasons.length, "the sweep found no refusal in the reading").toBeGreaterThanOrEqual(7);
    for (const reason of reasons) expect(usage, `usage omits ${reason}`).toContain(reason);
    expect(usage, "the counts must be the reviewer's own reviews").toContain("the reviewer's own reviews");
    expect(usage, "the file counts have no producer, and the usage must say so").toContain("nothing produces the file counts");
  });

  test("through the bin, a run that read files and posted a review exits 0 and reports its census", () => {
    const r = dispatch([
      "--execution-file", readAndPosted, "--reviews-before", "0", "--reviews-after", "1",
      "--files-read", "1", "--files-seen", "1",
    ]);
    expect(r.err).not.toContain("unknown command");
    expect(r.out).toContain("MEASURED");
    expect(r.out).not.toContain("UNMEASURED");
    expect(r.out).toContain("Read×1");
    expect(r.code).toBe(0);
    expect(r.wrote, "the command wrote into the directory it was run from").toEqual([]);
  });

  test("through the bin, a run that read nothing refuses with the reader's own exit and names NO_TOOL_CALLS", () => {
    const r = dispatch(["--execution-file", readNothing, "--reviews-before", "0", "--reviews-after", "0"]);
    expect(r.out).toContain("NO_TOOL_CALLS");
    expect(r.out).toContain("::error title=Claude review UNMEASURED::");
    expect(r.code).toBe(REVIEW_UNMEASURED_EXIT);
    expect(r.code).not.toBe(UNKNOWN_COMMAND_EXIT);
  });

  /**
   * Review of #3121, round 1: a path that exists and cannot be read — a
   * directory, or a file without read permission — threw out of
   * `readFileSync`, so the published command died with a stack trace, no
   * report and no annotation. It is EXECUTION_FILE_UNREADABLE, by name,
   * never EXECUTION_FILE_ABSENT: the file is there.
   */
  test.each([
    ["a directory", (p: string) => mkdirSync(p)],
    ["a file it may not read", (p: string) => { writeFileSync(p, executionFile(["Read"])); chmodSync(p, 0o000); }],
  ])("through the bin, an execution file that is %s is UNREADABLE by name, with the annotation", (_label, plant) => {
    const target = join(mkdtempSync(join(tmpdir(), "rg-1663-unreadable-")), "execution.json");
    plant(target);
    try {
      const r = dispatch([
        "--execution-file", target, "--reviews-before", "0", "--reviews-after", "1",
        "--files-read", "1", "--files-seen", "1",
      ]);
      expect(r.err).not.toContain("    at ");
      expect(r.out).toContain("EXECUTION_FILE_UNREADABLE");
      expect(r.out).not.toContain("EXECUTION_FILE_ABSENT");
      expect(r.out).toContain(`could not read ${target}`);
      expect(r.out).toContain("::error title=Claude review UNMEASURED::");
      expect(r.code).toBe(REVIEW_UNMEASURED_EXIT);
    } finally {
      chmodSync(target, 0o700);
      rmSync(join(target, ".."), { recursive: true, force: true });
    }
  });

  test("the docblock names the command it is registered as, and no longer says nothing invokes it", () => {
    const doc = readFileSync(SCRIPT, "utf8").split("*/")[0]!;
    expect(doc).not.toContain("Nothing invokes it");
    expect(doc).toContain("rungate read-review-execution");
  });
});

/**
 * #3213: what a narrowed round READ, path by path, against what it was told
 * it could read.
 *
 * The census above counts tool calls by name, and a name cannot say whether
 * a `Read` stayed inside the diff. The narrowing CRC-N2 adopted in #1600 is a
 * word in the carry file; whether the reviewer kept its reads to it is a
 * behaviour, and #1533 measured it reading whole files. So the reading takes
 * each `Read` and `Grep` target out of the transcript and sorts it against
 * the round's scope: the changed files, every file a carried finding names
 * (the prompt puts those in scope whatever the diff touches), and the
 * conventions file the prompt names first.
 *
 * Three outcomes, and the cases are arranged so that each wrong reader fails
 * one of them: one that calls every checkout file in scope fails NS-2, one
 * that ignores the carried list fails NS-1, one that compares scope entries
 * as raw strings fails NS-3, one that answers CONFINED when it could not see
 * a call fails NS-7, and one that lets a search above the checkout or a
 * blank scope entry through fails NS-10 and NS-11. A search is held to the
 * same scope as a read, because a `Grep` reads the contents of whatever
 * files it reaches to decide what to return.
 */
function sessionOf(calls: Array<{ name: string; input: Record<string, unknown> }>): string {
  return JSON.stringify([
    { type: "system", subtype: "init" },
    ...calls.map((c, i) => ({
      type: "assistant",
      message: { content: [{ type: "tool_use", id: `t${i}`, name: c.name, input: c.input }] },
    })),
    { type: "result", subtype: "success", num_turns: calls.length + 1 },
  ]);
}

const ROOT = "/w/rg";
const CONFINED_CALLS = [
  { name: "Read", input: { file_path: `${ROOT}/REVIEW.md` } },
  { name: "Read", input: { file_path: "/tmp/prep/ai-review-carried.txt" } },
  { name: "Read", input: { file_path: `${ROOT}/lib/a.ts` } },
  { name: "Read", input: { file_path: `${ROOT}/lib/a.ts`, offset: 200, limit: 50 } },
  { name: "Read", input: { file_path: `${ROOT}/lib/carried.ts` } },
  { name: "Grep", input: { pattern: "export", path: `${ROOT}/lib/a.ts` } },
  { name: "Glob", input: { pattern: "**/*.ts" } },
  { name: "Write", input: { file_path: "/tmp/prep/findings.json", content: "{}" } },
];
const SCOPE = {
  checkoutRoot: ROOT,
  changedFiles: ["lib/a.ts"],
  carriedFiles: ["lib/carried.ts"],
  conventionFiles: ["REVIEW.md"],
};

describe("#3213: a narrowed round's reads, by path, against the files in its scope", () => {
  test("NS-1: every read inside the changed, carried and conventions files is CONFINED", () => {
    const r = scopeReadsReading({ executionFileRaw: sessionOf(CONFINED_CALLS), ...SCOPE });
    expect(r.outcome).toBe("CONFINED");
    expect(r.inScope).toEqual(["REVIEW.md", "lib/a.ts", "lib/carried.ts"]);
    expect(r.outsideScope).toEqual([]);
    expect(r.outsideCheckout).toBe(1);
    expect(r.namesOnly).toBe(1);
    expect(r.unresolved).toBe(0);
    expect(r.reasons).toEqual([]);
  });

  test("NS-2: one read of a checkout file outside the scope is WIDENED, and names the file", () => {
    const calls = [...CONFINED_CALLS, { name: "Read", input: { file_path: `${ROOT}/lib/other.ts` } }];
    const r = scopeReadsReading({ executionFileRaw: sessionOf(calls), ...SCOPE });
    expect(r.outcome).toBe("WIDENED");
    expect(r.outsideScope).toEqual([{ tool: "Read", path: "lib/other.ts" }]);
    expect(r.inScope).toEqual(["REVIEW.md", "lib/a.ts", "lib/carried.ts"]);
  });

  test("NS-3: a carried finding's file is in scope only because it is carried, however its path is spelled", () => {
    const r = scopeReadsReading({ executionFileRaw: sessionOf(CONFINED_CALLS), ...SCOPE, carriedFiles: [] });
    expect(r.outcome).toBe("WIDENED");
    expect(r.outsideScope).toEqual([{ tool: "Read", path: "lib/carried.ts" }]);
    for (const spelled of [`${ROOT}/lib/carried.ts`, "./lib/carried.ts"]) {
      const s = scopeReadsReading({ executionFileRaw: sessionOf(CONFINED_CALLS), ...SCOPE, carriedFiles: [spelled] });
      expect(s.outcome).toBe("CONFINED");
      expect(s.inScope).toEqual(["REVIEW.md", "lib/a.ts", "lib/carried.ts"]);
    }
  });

  test("NS-4: a search of the tree or of a directory is WIDENED — it returns lines of files outside the diff", () => {
    const tree = scopeReadsReading({
      executionFileRaw: sessionOf([...CONFINED_CALLS, { name: "Grep", input: { pattern: "foo" } }]),
      ...SCOPE,
    });
    expect(tree.outcome).toBe("WIDENED");
    expect(tree.outsideScope).toEqual([{ tool: "Grep", path: "." }]);
    const dir = scopeReadsReading({
      executionFileRaw: sessionOf([...CONFINED_CALLS, { name: "Grep", input: { pattern: "foo", path: `${ROOT}/lib` } }]),
      ...SCOPE,
    });
    expect(dir.outsideScope).toEqual([{ tool: "Grep", path: "lib" }]);
  });

  test("NS-5: one file spelled three ways is one path, and a sibling directory is not the checkout", () => {
    const r = scopeReadsReading({
      executionFileRaw: sessionOf([
        { name: "Read", input: { file_path: "lib/a.ts" } },
        { name: "Read", input: { file_path: "./lib/a.ts" } },
        { name: "Read", input: { file_path: `${ROOT}/lib/../lib/a.ts` } },
        { name: "Read", input: { file_path: "/w/rg-evil/lib/a.ts" } },
        { name: "Read", input: { file_path: `${ROOT}/../rg-evil/lib/other.ts` } },
      ]),
      ...SCOPE,
    });
    expect(r.outcome).toBe("CONFINED");
    expect(r.inScope).toEqual(["lib/a.ts"]);
    expect(r.outsideCheckout).toBe(2);
  });

  test("NS-6: a reading that cannot be taken is UNMEASURED by name, never CONFINED", () => {
    const absent = scopeReadsReading({ executionFileRaw: null, ...SCOPE });
    expect(absent.outcome).toBe("UNMEASURED");
    expect(absent.reasons).toEqual(["EXECUTION_FILE_ABSENT"]);

    const garbled = scopeReadsReading({ executionFileRaw: "not json", ...SCOPE });
    expect(garbled.outcome).toBe("UNMEASURED");
    expect(garbled.reasons).toEqual(["EXECUTION_FILE_UNREADABLE"]);

    for (const changedFiles of [null, []]) {
      const noScope = scopeReadsReading({ executionFileRaw: sessionOf(CONFINED_CALLS), ...SCOPE, changedFiles });
      expect(noScope.outcome).toBe("UNMEASURED");
      expect(noScope.reasons).toEqual(["NO_CHANGED_FILES"]);
    }

    const relativeRoot = scopeReadsReading({ executionFileRaw: sessionOf(CONFINED_CALLS), ...SCOPE, checkoutRoot: "w/rg" });
    expect(relativeRoot.outcome).toBe("UNMEASURED");
    expect(relativeRoot.reasons).toEqual(["CHECKOUT_ROOT_UNUSABLE"]);
  });

  test("NS-7: a call whose target cannot be read makes an otherwise confined round UNMEASURED", () => {
    for (const odd of [
      { name: "Read", input: {} },
      { name: "Grep", input: { pattern: "x", path: 7 } },
      { name: "Bash", input: { command: "cat lib/other.ts" } },
      { name: "Read", input: { file_path: "" } },
      { name: "Glob", input: { pattern: "*", path: 3 } },
    ]) {
      const r = scopeReadsReading({ executionFileRaw: sessionOf([...CONFINED_CALLS, odd]), ...SCOPE });
      expect(r.outcome).toBe("UNMEASURED");
      expect(r.unresolved).toBe(1);
      expect(r.reasons).toEqual(["UNRESOLVED_CALL"]);
    }
  });

  test("NS-8: a definite read outside the scope is WIDENED even beside a call nobody can read", () => {
    const r = scopeReadsReading({
      executionFileRaw: sessionOf([
        ...CONFINED_CALLS,
        { name: "Read", input: {} },
        { name: "Read", input: { file_path: `${ROOT}/lib/other.ts` } },
      ]),
      ...SCOPE,
    });
    expect(r.outcome).toBe("WIDENED");
    expect(r.unresolved).toBe(1);
  });

  test("NS-9: a round that read no file in scope is UNMEASURED, not vacuously CONFINED", () => {
    const r = scopeReadsReading({
      executionFileRaw: sessionOf([
        { name: "Read", input: { file_path: "/tmp/prep/ai-review-carried.txt" } },
        { name: "Glob", input: { pattern: "**/*" } },
      ]),
      ...SCOPE,
    });
    expect(r.outcome).toBe("UNMEASURED");
    expect(r.reasons).toEqual(["NO_READ_IN_SCOPE"]);
  });

  test("NS-10: a search aimed at the root or above it reaches the whole checkout, and is WIDENED as `.`", () => {
    for (const path of [ROOT, "/", "/w", `${ROOT}/..`]) {
      const r = scopeReadsReading({
        executionFileRaw: sessionOf([...CONFINED_CALLS, { name: "Grep", input: { pattern: "x", path, glob: "**/*.ts" } }]),
        ...SCOPE,
      });
      expect(r.outcome).toBe("WIDENED");
      expect(r.outsideScope).toEqual([{ tool: "Grep", path: "." }]);
      expect(r.outsideCheckout).toBe(1);
    }
  });

  test("NS-11: a blank, root or directory entry in the scope admits nothing", () => {
    for (const entry of ["", " ", ".", `${ROOT}`, "lib/", "/w"]) {
      const r = scopeReadsReading({
        executionFileRaw: sessionOf([
          ...CONFINED_CALLS,
          { name: "Grep", input: { pattern: "x" } },
          { name: "Grep", input: { pattern: "x", path: `${ROOT}/lib` } },
        ]),
        ...SCOPE,
        changedFiles: ["lib/a.ts", entry],
      });
      expect(r.outcome).toBe("WIDENED");
      expect(r.inScope).toEqual(["REVIEW.md", "lib/a.ts", "lib/carried.ts"]);
      expect(r.outsideScope).toEqual([
        { tool: "Grep", path: "." },
        { tool: "Grep", path: "lib" },
      ]);
    }
  });

  test("NS-12: a Read of the checkout root or a directory above it reads no file, so it widens nothing", () => {
    for (const file_path of [ROOT, `${ROOT}/`, ".", "/w"]) {
      const r = scopeReadsReading({
        executionFileRaw: sessionOf([...CONFINED_CALLS, { name: "Read", input: { file_path } }]),
        ...SCOPE,
      });
      expect(r.outcome).toBe("CONFINED");
      expect(r.outsideScope).toEqual([]);
      expect(r.outsideCheckout).toBe(2);
    }
  });
});
