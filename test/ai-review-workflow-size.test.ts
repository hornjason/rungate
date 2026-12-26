/**
 * ai-review-workflow-size.test.ts — the generated `.github/workflows/ai-review.yml`
 * stays under a byte budget (#3036). This issue serves no criterion.
 *
 * GitHub refuses a workflow file over 512,000 bytes before the workflow runs.
 * There is no failed check, only a "workflow file issue" run on push, so the
 * required `ai-review` check never appears and every pull request that needs
 * it waits BLOCKED. Main's file was 507,340 bytes when this was filed, and 44%
 * of it was comment lines inside the generated `run:` scripts. Those comments
 * stay in `lib/scaffold/ai-review-step.ts`, where they explain the source; the
 * emitter drops them on the way into the workflow (`stripScriptComments`).
 *
 * ## The budget
 *
 * 366,000 bytes today (see `AI_REVIEW_WORKFLOW_BUDGET_BYTES` for its history); it was
 * 408,000 bytes (406,000 until #3693, which makes the unchanged-diff step wait for an earlier round of the same
 * pull request before it reads the ledger, about 1.6 KB; 400,000 until #4196, which adds the same-finding vote: the evidence
 * questions, three prompt paragraphs and a collect step, about 5.5 KB; 405,000 until #4312, which adds
 * the re-run's previous-attempt read to the unchanged-diff compare, 421 bytes). The limit is 512,000, so the budget
 * leaves 104,000 bytes between a red test here and a workflow GitHub will not
 * run. Both the committed file and the generator's own output for this
 * repository's config are held to it: the committed one is what GitHub reads,
 * and the generator's is what the next re-scaffold writes.
 *
 * ## What may be dropped
 *
 * A comment line is one whose first non-blank character is `#`, read where
 * bash would read it as a comment. A heredoc body, a quoted string that spans
 * lines, a `${{ }}` expression that spans lines, and the line a trailing
 * backslash continues onto are not that, whatever they start with, and a `#!`
 * line is never dropped. Each is a fixture below, written as the lines that
 * stay and the lines that go.
 *
 * ## Why bash is asked too
 *
 * The fixtures check the lexer against what its author expected, and an
 * author's blind spot is shared by both. So every script the workflow emits,
 * and every fixture, is also handed to bash: wrapped as a function body,
 * defined without being run, and printed back with `declare -f`. Bash prints
 * a function without its comments and with its heredocs and strings intact,
 * so the original and the stripped script must print the same. A line the
 * lexer dropped that bash would have run changes that print.
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AI_REVIEW_DEPTHS,
  AI_REVIEW_JOB,
  AI_REVIEW_WORKFLOW_FILE,
  type AiReviewActionRefs,
  type ReviewDepthDecision,
  type VertexCiConfig,
  type VertexCiDecision,
  buildAuthDetectScript,
  buildAuthDetectStep,
  buildBaselineScript,
  buildCarryScript,
  buildConfineScript,
  buildChangedFilesScript,
  buildRestoredDiffScript,
  buildCredsRelocateScript,
  buildDisarmScript,
  buildDriftScript,
  buildPromptStepScript,
  buildClaudeInstallScript,
  buildResolveScript,
  buildFanoutScript,
  buildFanoutInputsCheckScript,
  buildExecutionStageScript,
  buildMergeDraftsScript,
  buildPersistScript,
  buildPlanEvidenceScript,
  buildPrepareScript,
  buildRepliesScript,
  buildRestoreScript,
  buildReviewRunScript,
  buildReviewRunStep,
  buildRoundsScript,
  buildUnchangedScript,
  buildSealInputsScript,
  buildVerifierEvidenceScript,
  buildVerifiersScript,
  buildSameFindingCollectScript,
  buildThreadsScript,
  reviewDepthConfig,
  reviewPinConfig,
  stripScriptComments,
  vertexCiConfig,
} from "../lib/scaffold/ai-review-step";
import * as AI_REVIEW_STEP from "../lib/scaffold/ai-review-step";
import { createCiWorkflows, readHarnessVersion } from "../lib/scaffold/steps";
import { siblingClosure } from "./helpers/ai-review-scaffold-modules";

/** GitHub's limit, for the failure message: 500 KiB. */
const GITHUB_WORKFLOW_LIMIT_BYTES = 512_000;

/**
 * The budget both the committed workflow and the generator's output must stay under.
 *
 * Moved from 408_000 to 416_000 by #4397 (CRC-B4): writing the verifiers' votes
 * into the PR ledger put a jq merge that mirrors the jury's refusals into the
 * persist step, 7_357 bytes over main's 405_484 at 4b2e8d12d (`git show
 * 4b2e8d12d:.github/workflows/ai-review.yml | wc -c`). The program is the part
 * that cannot shrink: each refusal it spells is one the jury reads, and the
 * binding test in test/ai-review-ledger-step.test.ts holds them to each other. With
 * main's 408_000 budget already taken, the merged file measured 414_325 bytes
 * on 2026-12-13 (`wc -c .github/workflows/ai-review.yml`).
 *
 * Moved from 416_000 to 432_000 by #4568: recording a round over the comment limit
 * across several comments is new behaviour in the persist step (the reassembly of a
 * split prior ledger, the cut, the writes and the stale-part cleanup), 8_783 bytes over
 * main's 414_461 (`git show origin/main:.github/workflows/ai-review.yml | wc -c`). The shell
 * is the part that cannot shrink: it is the writer the reader in lib/ai-review-rounds.ts
 * is bound to. 512_000 is still GitHub's limit.
 *
 * Moved from 432_000 to 436_000 by #4651: the unchanged-diff decide step reads a
 * findings ledger split across comments whole (the walk that keeps every part, the
 * join by the shared assembly program, the record into the last part alone), which
 * took the generated file to 435_058 bytes. The shell is the part that cannot shrink:
 * it reads the document the persist step writes, and the new test binds the two.
 *
 * Moved from 432_000 to 436_000 by #4647: the confine step writes the whole kept scope
 * to a file, the persist step reads a refused in-scope read against it, and one-segment
 * deny rules are anchored to the checkout; 2_375 bytes over main's 430_865
 * (`git show origin/main:.github/workflows/ai-review.yml | wc -c`).
 *
 * Moved from 436_000 to 440_000 by #4651 on top of #4647: both changes land in the same
 * generated file, which measured 437_495 bytes after the merge of origin/main.
 *
 * Moved from 440_000 to 450_000 by #4789 (CRC-N9): the disarm step reads the land route
 * itself (main's tip, the Ops comment, the A3 fields), 7_284 bytes over main's 439_907
 * (`git show origin/main:.github/workflows/ai-review.yml | wc -c`). The shell is the part
 * that cannot shrink: the step has no published command to call the reader through, and
 * test/ai-review-waiver-disarm.test.ts holds it to `readPremergeRun` row by row.
 *
 * Moved from 450_000 to 452_000 by #4930: the review prompt gains a short completeness section,
 * printed twice in the generated file, 1_054 bytes over main's 449_385 (615 spare under 450_000).
 *
 * Moved from 452_000 to 456_000 by #5216: the step that installs Claude Code once per job and the
 * `path_to_claude_code_executable` line on each of the seven action steps, 2_836 bytes over #5215's
 * 451_718 (454_554 with both). The script is the part that cannot shrink: it is the action's own
 * install with the action's three tries, and test/ai-review-claude-install.test.ts runs it.
 *
 * Moved from 456_000 to 366_000 by #5231 PR 3: one fan-out step, one inputs check and one drift
 * check replace the three action runs, their keep and drift steps and the spare, and the generated
 * file measured 362_714 bytes (`wc -c .github/workflows/ai-review.yml`), 3_286 bytes of headroom.
 */
const AI_REVIEW_WORKFLOW_BUDGET_BYTES = 366_000;

const REPO = join(import.meta.dir, "..");
const CONFIG_PATH = join(REPO, ".claude", "rungate", "config.json");

/** "under", or a sentence naming the file, its size, the budget and the limit. */
function budgetReading(label: string, text: string): string {
  const size = Buffer.byteLength(text, "utf8");
  if (size < AI_REVIEW_WORKFLOW_BUDGET_BYTES) return "under";
  return (
    `${label} is ${size} bytes, over the ${AI_REVIEW_WORKFLOW_BUDGET_BYTES}-byte budget ` +
    `(GitHub refuses a workflow over ${GITHUB_WORKFLOW_LIMIT_BYTES}). Strip more from the ` +
    `generated scripts in lib/scaffold/ai-review-step.ts, or say in the PR why the budget moves.`
  );
}

/** The ai-review workflow the scaffold writes for this repository's own config. */
function generatedForThisRepo(): string {
  return generatedFor(readFileSync(CONFIG_PATH, "utf8"));
}

/** The ai-review workflow the scaffold writes for a config.json holding this text. */
function generatedFor(configText: string): string {
  const root = mkdtempSync(join(tmpdir(), "rg-3036-size-"));
  try {
    mkdirSync(join(root, ".claude", "rungate"), { recursive: true });
    writeFileSync(join(root, ".claude", "rungate", "config.json"), configText);
    writeFileSync(join(root, "package.json"), readFileSync(join(REPO, "package.json"), "utf8"));
    writeFileSync(join(root, ".bun-version"), readFileSync(join(REPO, ".bun-version"), "utf8"));
    createCiWorkflows(root, [], { force: true });
    return readFileSync(join(root, ".github", "workflows", AI_REVIEW_WORKFLOW_FILE), "utf8");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("#3036: ai-review.yml stays under the budget", () => {
  test("the committed workflow is under the budget", () => {
    const committed = readFileSync(join(REPO, ".github", "workflows", AI_REVIEW_WORKFLOW_FILE), "utf8");
    expect(budgetReading(`.github/workflows/${AI_REVIEW_WORKFLOW_FILE}`, committed)).toBe("under");
  });

  test("the generator's output for this repository's config is under the budget", () => {
    const generated = generatedForThisRepo();
    // Presence first: an empty string is under any budget.
    expect((Bun.YAML.parse(generated) as any).jobs[AI_REVIEW_JOB].steps.length).toBeGreaterThan(20);
    expect(budgetReading(`the generated ${AI_REVIEW_WORKFLOW_FILE}`, generated)).toBe("under");
  });
});

const KEEP = true;
const DROP = false;

/** A fixture as the lines it holds, each marked kept or dropped. */
type Fixture = [line: string, keep: boolean][];

const input = (f: Fixture) => f.map(([l]) => l).join("\n") + "\n";
const expected = (f: Fixture) => f.filter(([, k]) => k).map(([l]) => l).join("\n") + "\n";

/** The heredoc fixture the issue asks for: byte-identical apart from true comment lines. */
const HEREDOC: Fixture = [
  ["#!/usr/bin/env bash", KEEP],
  ["# a comment line, dropped", DROP],
  ["set -euo pipefail", KEEP],
  ["  # an indented comment line, dropped", DROP],
  ['cat <<EOF >"${out}"', KEEP],
  ["# a heredoc body line, kept", KEEP],
  ["  # an indented heredoc body line, kept", KEEP],
  ["EOF", KEEP],
  ["# dropped", DROP],
  ["cat <<'QUOTED'", KEEP],
  ["# a quoted-delimiter heredoc body line, kept", KEEP],
  ["QUOTED", KEEP],
  ["\tcat <<-TABS", KEEP],
  ["\t# a <<- heredoc body line, kept", KEEP],
  ["\tTABS", KEEP],
  ['while read -r line; do echo "${line}"; done <<A; cat <<"B"', KEEP],
  ["# body of A, kept", KEEP],
  ["A", KEEP],
  ["# body of B, kept", KEEP],
  ["B", KEEP],
  ['echo "done" # a trailing comment stays with its line', KEEP],
  ["let x=1<<3", KEEP],
  ['echo "a', KEEP],
  ["3", KEEP],
  ["# bash reads the <<3 above as a heredoc too, so this is a comment line, dropped", DROP],
];

const QUOTED: Fixture = [
  ["jq -n '", KEEP],
  ["# inside a single-quoted jq program, kept", KEEP],
  ["{}'", KEEP],
  ['x="first', KEEP],
  ["# inside a double-quoted string, kept", KEEP],
  ['last"', KEEP],
  ["y=$'it\\'s", KEEP],
  ["# inside an ANSI-C string, past an escaped quote, kept", KEEP],
  ["two'", KEEP],
  ["w=`printf a", KEEP],
  ["# inside backticks, kept", KEEP],
  ["`", KEEP],
  ["z=$(printf '%s' \"a", KEEP],
  ["# inside a double-quoted string inside a substitution, kept", KEEP],
  ['b")', KEEP],
  ["# after every string closed, dropped", DROP],
];

const EXPRESSION: Fixture = [
  ["echo ${{ github.event_name ==", KEEP],
  ["# inside a ${{ }} expression, kept", KEEP],
  ["'push' }}", KEEP],
  ["# after it closed, dropped", DROP],
];

const CONTINUATION: Fixture = [
  ["curl -sS \\", KEEP],
  ["  # the line a backslash continues onto, kept", KEEP],
  ["  -o out", KEEP],
  ["# not continued, dropped", DROP],
];

const NOT_FIRST: Fixture = [
  ["echo ok # it's a trailing comment, and its quote opens nothing", KEEP],
  ["# so this is still a comment line, dropped", DROP],
  ['[ "$#" -eq 0 ] && n=${#x} && y=${x#a}', KEEP],
  ["x=1#2", KEEP],
  ["# dropped", DROP],
  ["v=1#'two", KEEP],
  ["# inside the quote a mid-word # did not end, kept", KEEP],
  ["'", KEEP],
  ["# dropped", DROP],
  ["cat $(which cat)#x <<EOF", KEEP],
  ["# a heredoc body line: a # glued to a substitution's ) is mid-word, kept", KEEP],
  ["EOF", KEEP],
  ["echo a\\", KEEP],
  ["#b 'x", KEEP],
  ["# inside the quote: the # above joins the word before the backslash, kept", KEEP],
  ["y'", KEEP],
  ["(true)#c a subshell's ) ends the word, so this is a comment", KEEP],
  ["# dropped", DROP],
  ["x=$((1))#'", KEEP],
  ["# inside the quote: a # glued to the )) of an arithmetic expansion is mid-word, kept", KEEP],
  ["'", KEEP],
  ["echo a\\ #'", KEEP],
  ["# inside the quote: a # after an escaped blank is mid-word, kept", KEEP],
  ["'", KEEP],
  ["cat <(true)#x '", KEEP],
  ["# inside the quote: a # glued to a process substitution is mid-word, kept", KEEP],
  ["'", KEEP],
  ["echo $(true)\\", KEEP],
  ["#x <<EOF", KEEP],
  ["# a heredoc body line: the # above joins the word the substitution ends, kept", KEEP],
  ["EOF", KEEP],
  ["echo $(true)\\", KEEP],
  ["#b 'x", KEEP],
  ["# inside the quote: the # above joins the word the substitution ends, kept", KEEP],
  ["'", KEEP],
  ["((1))#c an arithmetic command's )) ends the word, so this is a comment", KEEP],
  ["# dropped", DROP],
];

/** A `<<` that is not a heredoc: arithmetic shifts and a here-string. */
const NOT_HEREDOC: Fixture = [
  ["echo $((1 << 2))", KEEP],
  ["(( n = 1 << 3 ))", KEEP],
  ['grep -q x <<< "${y}"', KEEP],
  ["# no heredoc was opened above, so this is a comment line, dropped", DROP],
];

/**
 * Bash keeps a `$(…)`'s text as written, so `declare -f` prints a comment
 * inside one back and cannot prove dropping it safe. Kept. A `{ }` group and a
 * `( )` subshell are parsed, and their comment lines go.
 */
const SUBSTITUTION: Fixture = [
  ["out=$(", KEEP],
  ["  # inside a command substitution, kept", KEEP],
  ["  date", KEEP],
  [")", KEEP],
  ["out=$( (cd / && pwd)", KEEP],
  ["  # still inside it: the subshell's ) closed the subshell, kept", KEEP],
  [")", KEEP],
  ["out=$( (", KEEP],
  ["  # inside a subshell inside a substitution, kept", KEEP],
  ["  cd / && pwd", KEEP],
  [") )", KEEP],
  ["{", KEEP],
  ["  # inside a group, dropped", DROP],
  ["  echo grouped", KEEP],
  ["} >/dev/null", KEEP],
  ["(", KEEP],
  ["  # inside a subshell, dropped", DROP],
  ["  cd / && pwd", KEEP],
  [")", KEEP],
];

const FIXTURES: Record<string, Fixture> = {
  heredoc: HEREDOC,
  quoted: QUOTED,
  expression: EXPRESSION,
  continuation: CONTINUATION,
  "not-first": NOT_FIRST,
  "not-heredoc": NOT_HEREDOC,
  substitution: SUBSTITUTION,
};

describe("#3036: stripScriptComments drops comment lines and nothing else", () => {
  test("a script with heredocs comes out byte-identical apart from its comment lines", () => {
    // Presence first: the fixture holds heredoc lines that start with `#`.
    expect(HEREDOC.filter(([l, k]) => k && /^\s*#(?!!)/.test(l)).length).toBe(6);
    expect(stripScriptComments(input(HEREDOC))).toBe(expected(HEREDOC));
  });

  test("a #! line is never dropped", () => {
    const script = "#!/bin/bash\n# dropped\necho hi\n";
    expect(stripScriptComments(script)).toBe("#!/bin/bash\necho hi\n");
  });

  for (const name of ["quoted", "expression", "continuation", "not-first", "not-heredoc", "substitution"]) {
    test(`${name}: the lines kept and dropped are the ones marked`, () => {
      expect(stripScriptComments(input(FIXTURES[name]!))).toBe(expected(FIXTURES[name]!));
    });
  }

  test("a script the lexer cannot close is returned whole, comments and all", () => {
    for (const script of [
      "cat <<EOF\n# body\n# no terminator\n",
      "x='never closed\n# inside\n",
      "# a comment\necho \"open\n",
    ]) {
      expect(stripScriptComments(script)).toBe(script);
    }
  });
});

/** The repository's own config, read through the same two readers the scaffold uses. */
const CI = JSON.parse(readFileSync(CONFIG_PATH, "utf8")).ci;
const VERTEX = vertexCiConfig(CI);
const DEPTH = reviewDepthConfig(CI);
const VERSION = "0.0.0-fixture";

/** A script the step emitters write into a `run:` body, and the builder that wrote it. */
type NamedScript = { name: string; script: string };

/**
 * Every script the two step emitters write into a `run:` body, by builder,
 * for one reading of the config. `buildDriftScript` is emitted twice, once
 * right after the fan-out and once at the end (#5231 PR 3).
 */
function scriptsFor(vertex: VertexCiDecision, depth: ReviewDepthDecision, version: string): NamedScript[] {
  return [
    { name: "buildAuthDetectScript", script: buildAuthDetectScript(vertex) },
    { name: "buildPrepareScript", script: buildPrepareScript() },
    ...(vertex.config === null ? [] : [{ name: "buildCredsRelocateScript", script: buildCredsRelocateScript() }]),
    { name: "buildRestoreScript", script: buildRestoreScript() },
    { name: "buildUnchangedScript", script: buildUnchangedScript(version) },
    { name: "buildRoundsScript", script: buildRoundsScript() },
    { name: "buildChangedFilesScript", script: buildChangedFilesScript() },
    { name: "buildRestoredDiffScript", script: buildRestoredDiffScript() },
    { name: "buildPlanEvidenceScript", script: buildPlanEvidenceScript(version) },
    { name: "buildCarryScript", script: buildCarryScript() },
    { name: "buildConfineScript", script: buildConfineScript() },
    { name: "buildPromptStepScript", script: buildPromptStepScript() },
    // #5216: the scaffold always passes the version, so every config's job installs once.
    { name: "buildClaudeInstallScript", script: buildClaudeInstallScript() },
    // #5247: resolves the pinned rungate before the baseline.
    { name: "buildResolveScript", script: buildResolveScript(version) },
    { name: "buildBaselineScript", script: buildBaselineScript() },
    { name: "buildSealInputsScript", script: buildSealInputsScript() },
    // #5231 PR 3: one fan-out step, one check of the sealed inputs after it,
    // and two drift steps: one right after the sessions and the last one,
    // after the merge and the verifiers (#3448: it says another thing about
    // the spare). The three action runs, their keep steps, the per-run drift
    // checks and the spare's decide step are no longer emitted.
    { name: "buildFanoutScript", script: buildFanoutScript(version) },
    { name: "buildFanoutInputsCheckScript", script: buildFanoutInputsCheckScript() },
    { name: "buildDriftScript (after the sessions)", script: buildDriftScript() },
    { name: "buildDriftScript (final)", script: buildDriftScript({ spareDecided: true }) },
    { name: "buildMergeDraftsScript", script: buildMergeDraftsScript(version) },
    { name: "buildVerifierEvidenceScript", script: buildVerifierEvidenceScript() },
    // #5255: the verifiers are one script step that runs the group's sessions at once.
    { name: "buildVerifiersScript", script: buildVerifiersScript() },
    { name: "buildSameFindingCollectScript", script: buildSameFindingCollectScript() },
    { name: "buildPersistScript", script: buildPersistScript() },
    { name: "buildThreadsScript", script: buildThreadsScript(version) },
    { name: "buildExecutionStageScript", script: buildExecutionStageScript() },
    { name: "buildRepliesScript", script: buildRepliesScript() },
    { name: "buildReviewRunScript", script: buildReviewRunScript(version, depth) },
    { name: "buildDisarmScript", script: buildDisarmScript() },
  ];
}

const SCRIPTS: string[] = scriptsFor(VERTEX, DEPTH, VERSION).map(s => s.script);

/**
 * Each file's `declare -f` print, in argument order, separated by a marker
 * line. A file bash could not define prints `UNDEFINED` instead.
 */
function bashPrints(dir: string, scripts: string[], tag: string): { out: string[]; stderr: string } {
  const files = scripts.map((s, i) => {
    const path = join(dir, `${tag}-${i}.sh`);
    writeFileSync(path, s);
    return path;
  });
  const driver = join(dir, `${tag}-driver.sh`);
  writeFileSync(
    driver,
    [
      'for f in "$@"; do',
      "  unset -f rg_3036_body 2>/dev/null",
      '  if eval "rg_3036_body() {',
      '$(<"$f")',
      '}"; then declare -f rg_3036_body; else echo UNDEFINED; fi',
      "  echo '--- rg-3036 ---'",
      "done",
      "",
    ].join("\n"),
  );
  const r = Bun.spawnSync(["bash", "-e", driver, ...files], { cwd: dir, env: { PATH: process.env.PATH ?? "" } });
  const out = r.stdout.toString().split("--- rg-3036 ---\n").slice(0, -1);
  return { out, stderr: r.stderr.toString() };
}

describe("#3036: bash reads every emitted script the same with or without its comments", () => {
  test("every run: body the two step emitters write is its builder's script without comment lines", () => {
    const refs = {
      checkout: "actions/checkout@fixture",
      auth: "google-github-actions/auth@fixture",
      review: "anthropics/claude-code-action@fixture",
      setupBun: "oven-sh/setup-bun@fixture",
      uploadArtifact: "actions/upload-artifact@fixture",
      setupBunWith: "    bun-version: 1.3.14",
      setupBunEnv: "  env:\n    FIXTURE: 1",
      claudeCodeVersion: "2.1.303",
    };
    const yaml = buildAuthDetectStep(VERTEX) + buildReviewRunStep(VERTEX, refs, VERSION, "      ", DEPTH);
    const steps = (Bun.YAML.parse(`steps:\n${yaml}`) as any).steps as { run?: string }[];
    const runs = steps.filter(s => typeof s.run === "string").map(s => s.run!);
    expect(runs.length).toBe(SCRIPTS.length);
    const want = SCRIPTS.map(s => stripScriptComments(s).trimEnd() + "\n");
    expect([...runs].sort()).toEqual([...want].sort());
  });

  test("bash's declare -f print of each script and each fixture is unchanged by stripping", () => {
    const dir = mkdtempSync(join(tmpdir(), "rg-3036-bash-"));
    try {
      const originals = [...SCRIPTS, ...Object.values(FIXTURES).map(input)];
      const before = bashPrints(dir, originals, "original");
      const after = bashPrints(dir, originals.map(stripScriptComments), "stripped");
      // Presence first: bash defined every original, so the comparison below
      // is between two real prints and not two empty ones.
      expect(before.stderr).toBe("");
      expect(before.out.length).toBe(originals.length);
      expect(before.out.filter(p => !p.startsWith("rg_3036_body"))).toEqual([]);
      // And the stripping did something, or the comparison is the identity:
      // every script holding a comment line came back shorter. One the lexer
      // could not close comes back whole, and would be named here.
      const untouched = originals
        .map((s, i) => ({ i, s }))
        .filter(({ s }) => /^[ \t]*#(?!!)/m.test(s) && stripScriptComments(s) === s)
        .map(({ i }) => i);
      expect(untouched).toEqual([]);
      expect(after.stderr).toBe("");
      for (let i = 0; i < originals.length; i++) expect(after.out[i]).toBe(before.out[i]!);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

/**
 * #3065: the check above, over every config a consumer can hold.
 *
 * The scripts depend on the config. No `ci.vertex` drops the credential
 * relocation script and changes the auth-detect script, each
 * `ci.reviewDepth` writes its own turn budget and lever into the review-run
 * script, and `ci.reviewPin` (#1665) writes the version every `bunx rungate@`
 * names. So the same bash check runs over a matrix of configs, built from the
 * generator's own options rather than listed by hand:
 *
 *   ci.vertex       absent | refused | required fields only | every field
 *   ci.reviewDepth  absent | each of AI_REVIEW_DEPTHS
 *   ci.reviewPin    absent | an exact version
 *
 * Every combination is a cell. The cell with no key is a config with no `ci`
 * section at all, which is the defaults. Each cell is scaffolded through
 * `createCiWorkflows` from a config.json on disk, so its readings are the ones
 * the scaffold takes.
 *
 * A new option reaches the matrix, or a test says it is missing: a new depth
 * is a new column with no edit here; a new `ci.vertex` field is a type error in
 * `VERTEX_EVERY_FIELD` until it has a value; a new `ci` key read inside the
 * module while the scaffold writes any cell, or by an export taking `ci`, by a
 * get, an `in` or an enumeration, fails the coverage test until it has an
 * axis; and a new input threaded into either step emitter fails it too, and is
 * a type error in `EmitterInputsAreTheAxes`. The keys the scaffold reads
 * outside the module (runs-on, the push branches) are not axes: they reach no
 * run: body, which a test shows by comparing this repository's run: bodies
 * with those of a config holding only its axis keys.
 */

/**
 * One accepted value per `ci.vertex` field, each different from the default
 * the reader substitutes when the field is absent. Typed by the field list, so
 * a field added to `VertexCiConfig` is a type error here until it has a value.
 */
const VERTEX_EVERY_FIELD: Record<keyof VertexCiConfig, string> = {
  project: "fixture-project-3065",
  workloadIdentityProvider: "projects/123456/locations/global/workloadIdentityPools/fixture/providers/fixture",
  region: "us-east5",
  model: "claude-sonnet-5-5",
};

const VERTEX_FIELDS = Object.keys(VERTEX_EVERY_FIELD) as (keyof VertexCiConfig)[];

/** A `ci.vertex` block holding these fields and no others. */
const vertexBlock = (fields: readonly (keyof VertexCiConfig)[]) =>
  Object.fromEntries(fields.map(k => [k, VERTEX_EVERY_FIELD[k]]));

/** The fields the reader refuses the block without: asked of the reader, not listed. */
const VERTEX_REQUIRED = VERTEX_FIELDS.filter(
  k => vertexCiConfig({ vertex: vertexBlock(VERTEX_FIELDS.filter(f => f !== k)) }).config === null,
);

/** The fields the reader fills with a default when they are absent. */
const VERTEX_DEFAULTED = VERTEX_FIELDS.filter(k => !VERTEX_REQUIRED.includes(k));

/** An axis value of `undefined` is a config without the key. */
type Axis = { label: string; value: unknown }[];

const VERTEX_AXIS: Axis = [
  { label: "no ci.vertex", value: undefined },
  { label: "ci.vertex refused", value: vertexBlock(VERTEX_DEFAULTED) },
  { label: "ci.vertex with required fields only", value: vertexBlock(VERTEX_REQUIRED) },
  { label: "ci.vertex with every field", value: vertexBlock(VERTEX_FIELDS) },
];

const DEPTH_AXIS: Axis = [
  { label: "no ci.reviewDepth", value: undefined },
  ...AI_REVIEW_DEPTHS.map(d => ({ label: `ci.reviewDepth ${d}`, value: d })),
];

/** A version no release carries, so a cell's pin can only come from the key. */
const PIN_FIXTURE = "0.0.0-pin-3065";

const PIN_AXIS: Axis = [
  { label: "no ci.reviewPin", value: undefined },
  { label: `ci.reviewPin ${PIN_FIXTURE}`, value: PIN_FIXTURE },
];

/** The `ci` keys the matrix varies, each with its axis. */
const AXES: Record<string, Axis> = { vertex: VERTEX_AXIS, reviewDepth: DEPTH_AXIS, reviewPin: PIN_AXIS };

type Cell = { label: string; config: { ci?: Record<string, unknown> } };

/** Every combination of one value per axis. */
const CELLS: Cell[] = Object.entries(AXES)
  .reduce<{ label: string; ci: Record<string, unknown> }[]>(
    (cells, [key, axis]) =>
      cells.flatMap(cell =>
        axis.map(({ label, value }) => ({
          label: cell.label === "" ? label : `${cell.label}, ${label}`,
          ci: value === undefined ? cell.ci : { ...cell.ci, [key]: value },
        })),
      ),
    [{ label: "", ci: {} }],
  )
  .map(({ label, ci }) => ({ label, config: Object.keys(ci).length === 0 ? {} : { ci } }));

/** What is recorded when something enumerates `ci`: every key, so no axis list can match it. */
const EVERY_KEY = "<every key: a reader enumerates ci>";

/** `ci` wrapped so each key read off it is noted: a get, an `in`, a descriptor, or an enumeration. */
function recordingCi(ci: Record<string, unknown>, note: (key: string) => void): Record<string, unknown> {
  const noteString = (key: string | symbol) => {
    if (typeof key === "string") note(key);
  };
  return new Proxy(ci, {
    get: (target, key, receiver) => (noteString(key), Reflect.get(target, key, receiver)),
    has: (target, key) => (noteString(key), Reflect.has(target, key)),
    getOwnPropertyDescriptor: (target, key) => (noteString(key), Reflect.getOwnPropertyDescriptor(target, key)),
    ownKeys: target => (note(EVERY_KEY), Reflect.ownKeys(target)),
  });
}

/** An export's source opening with a first parameter named `ci`, as a declaration or an arrow. */
const CI_FIRST_PARAMETER = /^(?:async\s+)?(?:function\b[^(]*\(\s*ci\b|\(\s*ci\b|ci\s*=>)/;

/**
 * The `ci` keys the module's exported readers touch: every export whose first
 * parameter is `ci`, called on every cell's `ci`, so it runs down the path
 * that cell takes (absent, refused, accepted with defaults, accepted in full,
 * each depth) and a key read after an early return on one path is read on
 * another. `scaffold` below covers readers the scaffold calls, whatever they
 * name the parameter and however the call passes `ci`.
 */
function ciKeysRead(): { readers: string[]; keys: string[] } {
  const exports = AI_REVIEW_STEP as unknown as Record<string, unknown>;
  const readers = Object.keys(exports)
    .filter(
      name => typeof exports[name] === "function" && CI_FIRST_PARAMETER.test(Function.prototype.toString.call(exports[name])),
    )
    .sort();
  const keys = new Set<string>();
  for (const name of readers) {
    for (const cell of CELLS) {
      (exports[name] as (ci: unknown) => unknown)(recordingCi({ ...cell.config.ci }, key => keys.add(key)));
    }
  }
  return { readers, keys: [...keys].sort() };
}

/**
 * Every file of the module, as a stack frame names it: the entry and each
 * sibling it reaches (#3494). A reader that moves into a sibling is still "in
 * the module"; attributing by the entry's path alone would count its reads as
 * the scaffold's own.
 */
const AI_REVIEW_MODULE_PATHS = siblingClosure().map(name => join("lib", "scaffold", name));

/** Whether a stack has a frame in any of `paths`. */
const stackIsInModule = (stack: string, paths: readonly string[]): boolean => paths.some(p => stack.includes(p));

/** A cell's generated workflow, and the `ci` keys the scaffold read while writing it. */
type Scaffolded = {
  workflow: string;
  /** Read with a file of the `ai-review-step.ts` closure on the stack: by a reader in the module. */
  inModule: Set<string>;
  /** Read with no frame of the module on the stack: by the scaffold itself, for its other lines. */
  outsideModule: Set<string>;
};

const SCAFFOLDED = new Map<string, Scaffolded>();

/**
 * Scaffold a config, recording every `ci` key read off it. The config.json the
 * scaffold parses is the one place every reader's `ci` comes from, so its `ci`
 * is wrapped at the parse: a read is recorded whatever function makes it, what
 * it names its parameter, and whether `ci` reached it as one argument of
 * several or through an alias. Each read is attributed by the stack at the
 * moment it happens.
 */
function scaffold(configText: string): Scaffolded {
  const cached = SCAFFOLDED.get(configText);
  if (cached) return cached;
  const inModule = new Set<string>();
  const outsideModule = new Set<string>();
  const note = (key: string) =>
    (stackIsInModule(new Error().stack ?? "", AI_REVIEW_MODULE_PATHS) ? inModule : outsideModule).add(key);
  const parse = JSON.parse;
  JSON.parse = ((text: string, reviver?: Parameters<typeof JSON.parse>[1]) => {
    const value = parse(text, reviver);
    if (text !== configText || value?.ci === null || typeof value?.ci !== "object") return value;
    return { ...value, ci: recordingCi({ ...value.ci }, note) };
  }) as typeof JSON.parse;
  let workflow: string;
  try {
    workflow = generatedFor(configText);
  } finally {
    JSON.parse = parse;
  }
  const result = { workflow, inModule, outsideModule };
  SCAFFOLDED.set(configText, result);
  return result;
}

/** The config.json text a cell is scaffolded from. */
const cellConfigText = (cell: Cell): string => JSON.stringify(cell.config, null, 2);

/** The run: bodies of the ai-review job in a generated workflow. */
const runBodies = (workflow: string): string[] =>
  ((Bun.YAML.parse(workflow) as any).jobs[AI_REVIEW_JOB].steps as { run?: string }[])
    .filter(s => typeof s.run === "string")
    .map(s => s.run!);

/**
 * A function's parameter names, read from its source: the list between its
 * first `(` and the `)` that closes it, split at top-level commas.
 */
function parameterNames(fn: Function): string[] {
  const src = Function.prototype.toString.call(fn);
  const pieces: string[] = [];
  let depth = 0;
  let quote = "";
  let piece = "";
  for (let i = src.indexOf("("); i < src.length; i++) {
    const c = src[i]!;
    if (quote !== "") {
      if (c === "\\") piece += c + (src[++i] ?? "");
      else {
        if (c === quote) quote = "";
        piece += c;
      }
      continue;
    }
    if (c === '"' || c === "'" || c === "`") quote = c;
    else if ("([{".includes(c) && ++depth === 1) continue;
    else if (")]}".includes(c) && --depth === 0) {
      pieces.push(piece);
      break;
    } else if (c === "," && depth === 1) {
      pieces.push(piece);
      piece = "";
      continue;
    }
    piece += c;
  }
  return pieces.map(p => /^\s*(?:\.\.\.)?([A-Za-z_$][\w$]*)/.exec(p)?.[1] ?? p.trim()).filter(n => n !== "");
}

/**
 * The inputs the two step emitters take: the two readings the matrix varies,
 * plus refs, version, indent and the auth step's `continueOnError` option, which carry no consumer config into a script.
 * A new input threaded in from the scaffold fails the coverage test, by name,
 * until it has an axis and this list names it.
 */
const EMITTER_PARAMETERS: { buildAuthDetectStep: string[]; buildReviewRunStep: string[] } = {
  // `opts` is the intake workflow's `continueOnError` (#3550): one
  // `continue-on-error: true` line, no consumer config, and the review job never passes it.
  buildAuthDetectStep: ["vertex", "indent", "opts"],
  // `pipelineAccount` is `board.pipelineAccount` (#5151): one login in the disarm step's env, never a `ci` key.
  buildReviewRunStep: ["vertex", "refs", "version", "indent", "depth", "pipelineAccount"],
};

/** `true` when A and B are the same type. */
type Same<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type Holds<T extends true[]> = T;

/**
 * The same inputs by type, checked by `bun run typecheck` and never at
 * runtime: an input whose type changes is a type error here.
 */
type EmitterInputsAreTheAxes = Holds<
  [
    Same<Parameters<typeof buildAuthDetectStep>, [VertexCiDecision, string?, { continueOnError?: boolean }?]>,
    Same<
      Parameters<typeof buildReviewRunStep>,
      [VertexCiDecision, AiReviewActionRefs, string, string?, ReviewDepthDecision?, unknown?]
    >,
  ]
>;

/** Where two `declare -f` prints first differ, for the failure message. */
function firstDifference(before: string, after: string): string {
  const a = before.split("\n");
  const b = after.split("\n");
  let i = 0;
  while (i < Math.max(a.length, b.length) && a[i] === b[i]) i++;
  return `print line ${i + 1}: ${JSON.stringify(a[i] ?? "<none>")} became ${JSON.stringify(b[i] ?? "<none>")}`;
}

describe("#3065: bash reads every emitted script the same with or without its comments, for every consumer config", () => {
  test("the axes reach every state the two readers return", () => {
    // ci.vertex: the reader requires some fields and defaults others, so the
    // refused cell is a refusal and the required-only cell takes a default.
    expect(VERTEX_REQUIRED.length).toBeGreaterThan(0);
    expect(VERTEX_DEFAULTED.length).toBeGreaterThan(0);
    const vertex = VERTEX_AXIS.map(({ value }) => vertexCiConfig(value === undefined ? {} : { vertex: value }));
    expect(vertex.map(v => v.config === null)).toEqual([true, true, false, false]);
    expect(vertex[0]!.reason).toContain("declares no ci.vertex");
    expect(vertex[1]!.reason).toContain("refused as a whole");
    for (const k of VERTEX_DEFAULTED) expect(vertex[2]!.config![k]).not.toBe(VERTEX_EVERY_FIELD[k]);
    expect(vertex[3]!.config).toEqual(VERTEX_EVERY_FIELD);
    // ci.reviewDepth: absent reads undeclared, and each depth reads as itself.
    const depth = DEPTH_AXIS.map(({ value }) => reviewDepthConfig(value === undefined ? {} : { reviewDepth: value }));
    expect(depth.map(d => d.declared)).toEqual([false, ...AI_REVIEW_DEPTHS.map(() => true)]);
    expect(depth.slice(1).map(d => d.depth)).toEqual([...AI_REVIEW_DEPTHS]);
    // ci.reviewPin: absent reads undeclared at the generating version, and the pin reads as itself.
    const pin = PIN_AXIS.map(({ value }) => reviewPinConfig(value === undefined ? {} : { reviewPin: value }, "9.9.9"));
    expect(pin.map(p => [p.declared, p.version])).toEqual([[false, "9.9.9"], [true, PIN_FIXTURE]]);
    // Every combination, and exactly one of them is the config with no ci section.
    expect(CELLS.length).toBe(VERTEX_AXIS.length * DEPTH_AXIS.length * PIN_AXIS.length);
    expect(CELLS.filter(c => c.config.ci === undefined).map(c => c.label)).toEqual([
      "no ci.vertex, no ci.reviewDepth, no ci.reviewPin",
    ]);
  });

  test("the matrix has an axis for every ci key the module reads and every input the step emitters take", () => {
    const { readers, keys } = ciKeysRead();
    const scaffolded = CELLS.map(cell => scaffold(cellConfigText(cell)));
    const inModule = [...new Set(scaffolded.flatMap(s => [...s.inModule]))];
    // Presence first: the export probe found readers, and the scaffold's reads
    // were seen and split both ways, so an empty list below is a reading and
    // not a detector that saw nothing.
    expect(readers.length).toBeGreaterThan(0);
    expect(inModule.length).toBeGreaterThan(0);
    expect(scaffolded.filter((_, i) => CELLS[i]!.config.ci !== undefined).every(s => s.outsideModule.size > 0)).toBe(true);
    expect([...new Set([...keys, ...inModule])].sort()).toEqual(Object.keys(AXES).sort());
    expect({
      buildAuthDetectStep: parameterNames(buildAuthDetectStep),
      buildReviewRunStep: parameterNames(buildReviewRunStep),
    }).toEqual(EMITTER_PARAMETERS);
  });

  test("a read from a sibling of the entry is attributed to the module, and the entry alone would miss it (#3494)", () => {
    const frame = (name: string) => `Error\n    at read (${join("/repo", "lib", "scaffold", name)}:10:3)\n    at scaffold (/repo/lib/scaffold/steps.ts:1:1)`;
    const entry = join("lib", "scaffold", "ai-review-step.ts");
    const sibling = join("lib", "scaffold", "ai-review-contract.ts");
    expect(stackIsInModule(frame("ai-review-contract.ts"), [entry, sibling]), "a closure member's frame").toBe(true);
    expect(stackIsInModule(frame("ai-review-contract.ts"), [entry]), "the entry-only attribution, which is the defect").toBe(false);
    expect(stackIsInModule(frame("steps.ts"), [entry, sibling]), "the scaffold's own frame").toBe(false);
    expect(AI_REVIEW_MODULE_PATHS, "the real closure starts at the entry").toContain(entry);
  });

  test("the ci keys the scaffold reads outside the module change no run: body", () => {
    // They reach the workflow's other lines (runs-on, the push branches). A
    // run: body comes only from the two step emitters, so one of these keys
    // could reach it only as an emitter input, which EMITTER_PARAMETERS pins,
    // or by the scaffold changing a reading before passing it on. This
    // repository's config sets most of them, so its run: bodies must be the
    // ones a config holding only its axis keys gets.
    const repoText = readFileSync(CONFIG_PATH, "utf8");
    const repoCi = JSON.parse(repoText).ci as Record<string, unknown>;
    const axesOnly = { ci: Object.fromEntries(Object.keys(AXES).filter(k => k in repoCi).map(k => [k, repoCi[k]])) };
    const repo = scaffold(repoText);
    // Presence first: the comparison varies keys the scaffold does read.
    expect(Object.keys(repoCi).filter(k => repo.outsideModule.has(k)).length).toBeGreaterThan(0);
    expect(runBodies(repo.workflow)).toEqual(runBodies(scaffold(JSON.stringify(axesOnly, null, 2)).workflow));
  });

  const version = readHarnessVersion(REPO);
  for (const cell of CELLS) {
    test(`${cell.label}: each run: body is its builder's script stripped, and stripping changes no declare -f print`, () => {
      const runs = runBodies(scaffold(cellConfigText(cell)).workflow);
      const scripts = scriptsFor(
        vertexCiConfig(cell.config.ci),
        reviewDepthConfig(cell.config.ci),
        reviewPinConfig(cell.config.ci, version).version,
      );
      // The builder list is every script this config's workflow runs, so the
      // bash check below covers the whole file and not a list beside it.
      expect(runs.length).toBe(scripts.length);
      const want = scripts.map(s => stripScriptComments(s.script).trimEnd() + "\n");
      expect([...runs].sort()).toEqual([...want].sort());

      const dir = mkdtempSync(join(tmpdir(), "rg-3065-matrix-"));
      try {
        const before = bashPrints(dir, scripts.map(s => s.script), "original");
        const after = bashPrints(dir, scripts.map(s => stripScriptComments(s.script)), "stripped");
        // Presence first: bash defined every original, so the comparison is
        // between real prints, and stripping did something to each script
        // that holds a comment line.
        expect(before.stderr).toBe("");
        expect(before.out.length).toBe(scripts.length);
        expect(before.out.filter(p => !p.startsWith("rg_3036_body"))).toEqual([]);
        expect(
          scripts
            .filter(s => /^[ \t]*#(?!!)/m.test(s.script) && stripScriptComments(s.script) === s.script)
            .map(s => s.name),
        ).toEqual([]);
        // Named before bash's stderr is read: a stripped script bash cannot
        // define prints UNDEFINED, which this names with its config.
        const changed = scripts
          .map((s, i) => ({ s, i }))
          .filter(({ i }) => after.out[i] !== before.out[i])
          .map(
            ({ s, i }) =>
              `${cell.label} ${JSON.stringify(cell.config)}: ${s.name}: ` +
              firstDifference(before.out[i]!, after.out[i] ?? ""),
          );
        expect(changed).toEqual([]);
        expect(after.stderr).toBe("");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }
});
