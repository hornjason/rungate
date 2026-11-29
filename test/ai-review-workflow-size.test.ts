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
 * 400,000 bytes, the issue's proposal. The limit is 512,000, so the budget
 * leaves 112,000 bytes between a red test here and a workflow GitHub will not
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
  AI_REVIEW_JOB,
  AI_REVIEW_RUNS,
  AI_REVIEW_WORKFLOW_FILE,
  buildAuthDetectScript,
  buildAuthDetectStep,
  buildBaselineScript,
  buildCarryScript,
  buildChangedFilesScript,
  buildCredsRelocateScript,
  buildDisarmScript,
  buildDriftScript,
  buildExecutionStageScript,
  buildKeepExecutionScript,
  buildMergeDraftsScript,
  buildPersistScript,
  buildPrepareScript,
  buildRestoreScript,
  buildReviewRunScript,
  buildReviewRunStep,
  buildRoundsScript,
  buildSealInputsScript,
  buildThreadsScript,
  reviewDepthConfig,
  stripScriptComments,
  vertexCiConfig,
} from "../lib/scaffold/ai-review-step";
import { createCiWorkflows } from "../lib/scaffold/steps";

/** GitHub's limit, for the failure message: 500 KiB. */
const GITHUB_WORKFLOW_LIMIT_BYTES = 512_000;

/** The budget both the committed workflow and the generator's output must stay under. */
const AI_REVIEW_WORKFLOW_BUDGET_BYTES = 400_000;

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
  const root = mkdtempSync(join(tmpdir(), "rg-3036-size-"));
  try {
    mkdirSync(join(root, ".claude", "rungate"), { recursive: true });
    writeFileSync(join(root, ".claude", "rungate", "config.json"), readFileSync(CONFIG_PATH, "utf8"));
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

/**
 * Every script the two step emitters write into a `run:` body, by builder.
 * `buildKeepExecutionScript` is emitted once per run and `buildDriftScript`
 * after every run, so both appear `AI_REVIEW_RUNS` times.
 */
const SCRIPTS: string[] = [
  buildAuthDetectScript(VERTEX),
  buildPrepareScript(),
  ...(VERTEX.config === null ? [] : [buildCredsRelocateScript()]),
  buildRestoreScript(),
  buildRoundsScript(),
  buildChangedFilesScript(),
  buildCarryScript(),
  buildBaselineScript(),
  buildSealInputsScript(),
  ...Array.from({ length: AI_REVIEW_RUNS }, (_, i) => buildKeepExecutionScript(i + 1)),
  ...Array.from({ length: AI_REVIEW_RUNS }, () => buildDriftScript()),
  buildMergeDraftsScript(VERSION),
  buildPersistScript(),
  buildThreadsScript(VERSION),
  buildExecutionStageScript(),
  buildReviewRunScript(VERSION, DEPTH),
  buildDisarmScript(),
];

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
