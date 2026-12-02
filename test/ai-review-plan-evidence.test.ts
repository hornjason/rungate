/**
 * CRC-B15: when a pull request changes a `docs/adr/*.md` file that has a
 * Decomposition table, the AI review job writes `plan-issues --decompose <adr>
 * --json` (the dry run, no `--write`) into the findings directory, and the
 * reviewer's prompt says that file is how the filing tool parsed the table
 * (#2924, ADR-030 decision 5).
 *
 * Why: on one consumer's two ADR pull requests the reviewer said
 * twice that a comma in a Blocked by cell splits one blocker into two. The dry
 * run linked both correctly, and the reviewer, holding Read, Grep, Glob and
 * Write only, could not run it.
 *
 * Every case runs the GENERATED step script under `bash -e`, as a `run:` block
 * is run, against a scratch checkout and a stub `bunx` that records what it
 * was asked. Nothing here reaches npm or GitHub.
 *
 * The failures written down before the build, one case each:
 *
 * - the dry run is not run, or is run with `--write`, or without `--json`;
 * - it runs inside the checkout, where the branch's own package files would
 *   resolve `bunx`;
 * - a tracker read that failed is written as `read`, or as an empty file, so
 *   the reviewer reads an unmeasured parse as a measured one;
 * - a symlinked ADR, or a symlinked `docs/adr`, is read, so plan-issues
 *   echoes the lines of a file outside the checkout into what the reviewer
 *   reads;
 * - the shell's "has a Decomposition table" disagrees with
 *   `hasDecompositionTable`, the filing tool's own, in the direction that
 *   drops an ADR the tool would file.
 */

import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { declaredBunVersion, setupBunEnv, setupBunWith } from "../lib/bun-version";
import { CLAUDE_CODE_ACTION } from "../lib/claude-code-action";
import { GOOGLE_AUTH_ACTION } from "../lib/google-auth-action";
import { hasDecompositionTable } from "../lib/issue-decomposition";
import {
  AI_REVIEW_ADJUDICATOR_PACKAGE,
  AI_REVIEW_BASELINE_STEP_ID,
  AI_REVIEW_CHANGED_FILES_BASENAME,
  AI_REVIEW_CHANGED_FILES_PATH_VAR,
  AI_REVIEW_CHANGED_FILES_STEP_ID,
  AI_REVIEW_JOB,
  AI_REVIEW_PLAN_EVIDENCE_BASENAME,
  AI_REVIEW_PLAN_EVIDENCE_KEY,
  AI_REVIEW_PLAN_EVIDENCE_NONE,
  AI_REVIEW_PLAN_EVIDENCE_PATH_VAR,
  AI_REVIEW_PLAN_EVIDENCE_READ,
  AI_REVIEW_PLAN_EVIDENCE_REPO_VAR,
  AI_REVIEW_PLAN_EVIDENCE_STEP_ID,
  AI_REVIEW_PLAN_EVIDENCE_TOKEN_VAR,
  AI_REVIEW_PLAN_EVIDENCE_UNMEASURED,
  AI_REVIEW_PREPARE_STEP_ID,
  AI_REVIEW_PROMPT_PATH_EXPRESSIONS,
  AI_REVIEW_SEAL_INPUTS_STEP_ID,
  buildPlanEvidenceScript,
  buildReviewPrompt,
  buildReviewRunStep,
  stripScriptComments,
  type VertexCiDecision,
} from "../lib/scaffold/ai-review-step";
import { createCiWorkflows } from "../lib/scaffold/steps";
import { actionRef } from "../lib/workflow-actions";
import { stubBunx } from "./helpers/stub-bunx";

const SCRATCH: string[] = [];
const scratch = (prefix: string): string => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  SCRATCH.push(d);
  return d;
};
afterAll(() => {
  for (const d of SCRATCH) rmSync(d, { recursive: true, force: true });
});

const REPO_ROOT = join(import.meta.dir, "..");
const VERSION = "0.0.0-fixture";
const SCRIPT = buildPlanEvidenceScript(VERSION);

/** A table the filing tool reads, with a Blocked by cell holding a comma. */
const ADR_WITH_TABLE = [
  "---",
  "doc-type: adr",
  "status: proposed",
  "---",
  "",
  "# ADR-999 — fixture",
  "",
  "## Decomposition",
  "",
  "| Criterion | Outcome | Files | Milestone | Blocked by |",
  "|---|---|---|---|---|",
  "| SC-1 | First outcome | lib/a.ts | — | — |",
  "| SC-2 | Second outcome | lib/b.ts | — | #10, #11 |",
  "",
].join("\n");

const ADR_WITHOUT_TABLE = ["---", "doc-type: adr", "status: accepted", "---", "", "# ADR-998 — no plan", ""].join("\n");

/** What plan-issues prints when its tracker read fails, verbatim in shape. */
const TRACKER_REFUSAL = JSON.stringify(
  {
    reading: "UNMEASURED",
    unmeasuredReasons: [
      "gh api --paginate repos/o/r/issues?state=open&per_page=100 failed: HTTP 403: Resource not accessible by integration",
      "Nothing was created. Re-run when the read succeeds.",
    ],
    rejected: [],
  },
  null,
  2,
);

const MEASURED = JSON.stringify(
  { reading: "MEASURED", plan: "x", wouldCreate: 2, alreadyOpen: 0, alreadyClosed: 0, wrote: false, created: [], edges: [], alreadyWired: [], failed: [] },
  null,
  2,
);

interface Fixture {
  /** Repo-relative path → content, written under the checkout. */
  files?: Record<string, string>;
  /** Repo-relative path → absolute target, made as symlinks in the checkout. */
  links?: Record<string, string>;
  /** The changed-file list, or `null` for no list written. */
  list: string[] | null;
  /** What the stub `bunx` prints on stdout, and its exit code. */
  reply?: string;
  code?: number;
  /** Replace the stub `bunx` body entirely. */
  bunxBody?: string;
}

interface Run {
  code: number;
  stdout: string;
  stderr: string;
  /** The evidence file, or `null` when none was written. */
  evidence: string | null;
  /** One entry per `bunx` call: its cwd, the token it saw, and its argv. */
  calls: { cwd: string; token: string; args: string[] }[];
  ws: string;
  findings: string;
}

function run(f: Fixture): Run {
  const root = scratch("ai-review-plan-evidence-");
  const ws = join(root, "ws");
  const findings = join(root, "findings");
  const temp = join(root, "temp");
  for (const d of [ws, findings, temp]) mkdirSync(d, { recursive: true });
  for (const [rel, text] of Object.entries(f.files ?? {})) {
    mkdirSync(join(ws, rel, ".."), { recursive: true });
    writeFileSync(join(ws, rel), text);
  }
  for (const [rel, target] of Object.entries(f.links ?? {})) {
    mkdirSync(join(ws, rel, ".."), { recursive: true });
    symlinkSync(target, join(ws, rel));
  }
  const listPath = join(findings, AI_REVIEW_CHANGED_FILES_BASENAME);
  if (f.list !== null) writeFileSync(listPath, f.list.map(l => `${l}\n`).join(""));
  const evidencePath = join(findings, AI_REVIEW_PLAN_EVIDENCE_BASENAME);
  const calls = join(root, "bunx-calls");
  const reply = join(root, "bunx-reply");
  writeFileSync(reply, f.reply ?? MEASURED);
  const body =
    f.bunxBody ??
    [
      `{ printf 'cwd=%s\\n' "$(pwd -P)"; printf 'token=%s\\n' "\${GITHUB_TOKEN:-}";`,
      `  for a in "$@"; do printf 'arg=%s\\n' "$a"; done; printf -- '--\\n'; } >> "$STUB_CALLS"`,
      `cat "$STUB_REPLY"`,
      `exit ${f.code ?? 0}`,
    ].join("\n");
  const scriptPath = join(root, "step.sh");
  writeFileSync(scriptPath, SCRIPT);
  const r = Bun.spawnSync(["bash", "-e", scriptPath], {
    cwd: ws,
    env: {
      PATH: stubBunx(body),
      HOME: process.env.HOME ?? root,
      GITHUB_WORKSPACE: ws,
      RUNNER_TEMP: temp,
      STUB_CALLS: calls,
      STUB_REPLY: reply,
      [AI_REVIEW_PLAN_EVIDENCE_PATH_VAR]: evidencePath,
      [AI_REVIEW_CHANGED_FILES_PATH_VAR]: listPath,
      [AI_REVIEW_PLAN_EVIDENCE_REPO_VAR]: "o/r",
      [AI_REVIEW_PLAN_EVIDENCE_TOKEN_VAR]: "fixture-token",
    },
  });
  const parsed: Run["calls"] = [];
  if (existsSync(calls)) {
    for (const block of readFileSync(calls, "utf-8").split("--\n")) {
      if (block.trim() === "") continue;
      const lines = block.split("\n").filter(l => l !== "");
      parsed.push({
        cwd: lines.find(l => l.startsWith("cwd="))!.slice(4),
        token: lines.find(l => l.startsWith("token="))!.slice(6),
        args: lines.filter(l => l.startsWith("arg=")).map(l => l.slice(4)),
      });
    }
  }
  return {
    code: r.exitCode,
    stdout: new TextDecoder().decode(r.stdout),
    stderr: new TextDecoder().decode(r.stderr),
    evidence: existsSync(evidencePath) ? readFileSync(evidencePath, "utf-8") : null,
    calls: parsed,
    ws,
    findings,
  };
}

const firstLine = (s: string | null): string => (s ?? "").split("\n")[0];
const state = (word: string): string => `${AI_REVIEW_PLAN_EVIDENCE_KEY}=${word}`;

describe("CRC-B15: the review job writes the plan-issues dry run for a changed ADR with a Decomposition table", () => {
  test("CRC-B15: a changed ADR with a table gets the dry run, --json and no --write, from outside the checkout, into the findings directory", () => {
    const r = run({ files: { "docs/adr/ADR-999-fixture.md": ADR_WITH_TABLE }, list: ["lib/x.ts", "docs/adr/ADR-999-fixture.md"] });
    expect(r.code, r.stderr).toBe(0);
    expect(r.calls).toHaveLength(1);
    const [call] = r.calls;
    expect(call.args).toEqual([
      `${AI_REVIEW_ADJUDICATOR_PACKAGE}@${VERSION}`,
      "plan-issues",
      "--decompose",
      "docs/adr/ADR-999-fixture.md",
      "--repo",
      "o/r",
      "--json",
      "--project-root",
      r.ws,
    ]);
    expect(call.args).not.toContain("--write");
    // plan-issues reads GITHUB_TOKEN and drops GH_TOKEN (adr-accepted.yml says so).
    expect(call.token).toBe("fixture-token");
    // bunx resolves its config walking up from its cwd: never the checkout,
    // never the findings directory the reviewer can write.
    expect(call.cwd.startsWith(r.ws)).toBe(false);
    expect(call.cwd.startsWith(r.findings)).toBe(false);
    expect(firstLine(r.evidence)).toBe(state(AI_REVIEW_PLAN_EVIDENCE_READ));
    expect(r.evidence).toContain("== docs/adr/ADR-999-fixture.md\nexit=0\n");
    expect(r.evidence).toContain(MEASURED);
  });

  test("an ADR with no table, a non-ADR path, a nested or non-markdown path, and a deleted ADR run nothing and read none", () => {
    const r = run({
      files: {
        "docs/adr/ADR-998-plain.md": ADR_WITHOUT_TABLE,
        "docs/adr/sub/ADR-997.md": ADR_WITH_TABLE,
        "docs/adr/ADR-996.txt": ADR_WITH_TABLE,
        "docs/ADR-995.md": ADR_WITH_TABLE,
      },
      list: [
        "docs/adr/ADR-998-plain.md",
        "docs/adr/sub/ADR-997.md",
        "docs/adr/ADR-996.txt",
        "docs/ADR-995.md",
        "docs/adr/ADR-994-deleted.md",
        // git's quoted form of a nested path: as far from docs/adr/<name>.md as its unquoted twin.
        '"docs/adr/sub/c\\"d.md"',
      ],
    });
    expect(r.code, r.stderr).toBe(0);
    expect(r.calls).toEqual([]);
    expect(r.evidence).toBe(`${state(AI_REVIEW_PLAN_EVIDENCE_NONE)}\n`);
  });

  test("a tracker read that failed reads unmeasured, with plan-issues' own reason kept verbatim, never read", () => {
    const r = run({ files: { "docs/adr/ADR-999-fixture.md": ADR_WITH_TABLE }, list: ["docs/adr/ADR-999-fixture.md"], reply: TRACKER_REFUSAL, code: 1 });
    expect(r.code, r.stderr).toBe(0);
    expect(r.calls).toHaveLength(1);
    expect(firstLine(r.evidence)).toBe(state(AI_REVIEW_PLAN_EVIDENCE_UNMEASURED));
    expect(r.evidence).not.toContain(state(AI_REVIEW_PLAN_EVIDENCE_READ));
    expect(r.evidence).toContain("== docs/adr/ADR-999-fixture.md\nexit=1\n");
    expect(r.evidence).toContain(TRACKER_REFUSAL);
    expect(r.stderr).toContain("::warning title=");
  });

  test("a dry run that printed nothing keeps its stderr, and still reads unmeasured", () => {
    const r = run({
      files: { "docs/adr/ADR-999-fixture.md": ADR_WITH_TABLE },
      list: ["docs/adr/ADR-999-fixture.md"],
      bunxBody: `echo "error: rungate@${VERSION} failed to resolve" >&2\nexit 1`,
    });
    expect(r.code, r.stderr).toBe(0);
    expect(firstLine(r.evidence)).toBe(state(AI_REVIEW_PLAN_EVIDENCE_UNMEASURED));
    expect(r.evidence).toContain(`error: rungate@${VERSION} failed to resolve`);
  });

  test("one measured ADR and one refused ADR read unmeasured: a partial reading is not a read", () => {
    const r = run({
      files: { "docs/adr/ADR-1.md": ADR_WITH_TABLE, "docs/adr/ADR-2.md": ADR_WITH_TABLE },
      list: ["docs/adr/ADR-1.md", "docs/adr/ADR-2.md"],
      bunxBody: [
        `case "$4" in *ADR-1.md) printf '%s\\n' '{"reading":"MEASURED"}'; exit 0;; esac`,
        `printf '%s\\n' '{"reading":"UNMEASURED","unmeasuredReasons":["could not read the tracker"]}'`,
        `exit 1`,
      ].join("\n"),
    });
    expect(r.code, r.stderr).toBe(0);
    expect(firstLine(r.evidence)).toBe(state(AI_REVIEW_PLAN_EVIDENCE_UNMEASURED));
    expect(r.evidence).toContain("== docs/adr/ADR-1.md\nexit=0\n");
    expect(r.evidence).toContain("== docs/adr/ADR-2.md\nexit=1\n");
  });

  test("a symlinked ADR is not read: nothing runs, the path is named, and the target's lines never reach the evidence", () => {
    const outside = scratch("ai-review-plan-evidence-outside-");
    const secret = join(outside, "secret.md");
    writeFileSync(secret, `${ADR_WITH_TABLE}\nSECRET-LINE-NOT-FOR-THE-REVIEWER\n`);
    const r = run({ links: { "docs/adr/ADR-999-link.md": secret }, list: ["docs/adr/ADR-999-link.md"] });
    expect(r.code, r.stderr).toBe(0);
    expect(r.calls).toEqual([]);
    expect(firstLine(r.evidence)).toBe(state(AI_REVIEW_PLAN_EVIDENCE_UNMEASURED));
    expect(r.evidence).toContain("docs/adr/ADR-999-link.md");
    expect(r.evidence).not.toContain("SECRET-LINE-NOT-FOR-THE-REVIEWER");
  });

  test("an ADR under a symlinked docs/adr is not read either", () => {
    const outside = scratch("ai-review-plan-evidence-outside-dir-");
    writeFileSync(join(outside, "ADR-999.md"), ADR_WITH_TABLE);
    const r = run({ links: { "docs/adr": outside }, list: ["docs/adr/ADR-999.md"] });
    expect(r.code, r.stderr).toBe(0);
    expect(r.calls).toEqual([]);
    expect(firstLine(r.evidence)).toBe(state(AI_REVIEW_PLAN_EVIDENCE_UNMEASURED));
    expect(r.evidence).toContain("docs/adr/ADR-999.md");
  });

  test("an ADR whose name git quotes in the changed-file list is named, not skipped: it reads unmeasured, never none", () => {
    // `git -c core.quotePath=false diff --name-only` still C-quotes a name
    // holding a double quote, a backslash or a control character, and these
    // two lines are what it writes for these two files. The step does not
    // guess at the decoding (normaliseRepoPath refuses the same form), so
    // the path is named and the reading is unmeasured.
    const r = run({
      files: { 'docs/adr/ADR-"x".md': ADR_WITH_TABLE, "docs/adr/a\\b.md": ADR_WITH_TABLE },
      list: ['"docs/adr/ADR-\\"x\\".md"', '"docs/adr/a\\\\b.md"'],
    });
    expect(r.code, r.stderr).toBe(0);
    expect(r.calls).toEqual([]);
    expect(firstLine(r.evidence)).toBe(state(AI_REVIEW_PLAN_EVIDENCE_UNMEASURED));
    expect(r.evidence).toContain('"docs/adr/ADR-\\"x\\".md" (git quoted its name');
    expect(r.evidence).toContain('"docs/adr/a\\\\b.md" (git quoted its name');
  });

  test("an ADR the step cannot open reads unmeasured, never none: whether it has a table was not read", () => {
    // Built by hand rather than through run(): the file is made unreadable
    // after it is written and before the step runs.
    const root = scratch("ai-review-plan-evidence-unreadable-");
    const ws = join(root, "ws");
    mkdirSync(join(ws, "docs/adr"), { recursive: true });
    const adr = join(ws, "docs/adr/ADR-1.md");
    writeFileSync(adr, ADR_WITH_TABLE);
    chmodSync(adr, 0o000);
    const findings = join(root, "findings");
    mkdirSync(findings);
    const list = join(findings, AI_REVIEW_CHANGED_FILES_BASENAME);
    writeFileSync(list, "docs/adr/ADR-1.md\n");
    const evidence = join(findings, AI_REVIEW_PLAN_EVIDENCE_BASENAME);
    const calls = join(root, "calls");
    const script = join(root, "step.sh");
    writeFileSync(script, SCRIPT);
    const out = Bun.spawnSync(["bash", "-e", script], {
      cwd: ws,
      env: {
        PATH: stubBunx(`echo called >> "${calls}"`),
        GITHUB_WORKSPACE: ws,
        RUNNER_TEMP: root,
        [AI_REVIEW_PLAN_EVIDENCE_PATH_VAR]: evidence,
        [AI_REVIEW_CHANGED_FILES_PATH_VAR]: list,
      },
    });
    chmodSync(adr, 0o644);
    expect(out.exitCode).toBe(0);
    expect(existsSync(calls)).toBe(false);
    const text = readFileSync(evidence, "utf-8");
    expect(firstLine(text)).toBe(state(AI_REVIEW_PLAN_EVIDENCE_UNMEASURED));
    expect(text).toContain("docs/adr/ADR-1.md (whether it has a Decomposition table could not be read)");
  });

  test("no changed-file list reads unmeasured, never none: which ADRs changed is not known", () => {
    const r = run({ files: { "docs/adr/ADR-999-fixture.md": ADR_WITH_TABLE }, list: null });
    expect(r.code, r.stderr).toBe(0);
    expect(r.calls).toEqual([]);
    expect(firstLine(r.evidence)).toBe(state(AI_REVIEW_PLAN_EVIDENCE_UNMEASURED));
  });

  test("it leaves nothing in the findings directory but the evidence and the list, so the seal reads only what the reviewer is told about", () => {
    const r = run({ files: { "docs/adr/ADR-999-fixture.md": ADR_WITH_TABLE }, list: ["docs/adr/ADR-999-fixture.md"], reply: TRACKER_REFUSAL, code: 1 });
    const left = Bun.spawnSync(["ls", "-A", r.findings]).stdout.toString().trim().split("\n").sort();
    expect(left).toEqual([AI_REVIEW_PLAN_EVIDENCE_BASENAME, AI_REVIEW_CHANGED_FILES_BASENAME].sort());
  });
});

describe("CRC-B15: the shell's table check agrees with hasDecompositionTable, the filing tool's own", () => {
  // Each text is written as the one changed ADR. Whether the step called
  // `bunx` is the shell's answer; `hasDecompositionTable` is the tool's.
  const cases: [string, string][] = [
    ["the plain header", "| Criterion | Outcome | Files |\n|---|---|---|\n"],
    ["no spaces in the header", "|Criterion|Outcome|Files|\n"],
    ["indented three spaces", "   | Criterion | Outcome |\n"],
    ["indented four spaces (a code block)", "    | Criterion | Outcome |\n"],
    ["tabs around the words", "|\tCriterion\t|\tOutcome\t|\n"],
    ["the header split across lines", "| Criterion\n| Outcome |\n"],
    ["a non-breaking space around a word", "|\u00a0Criterion\u00a0| Outcome |\n"],
    ["a byte-order mark around a word", "| \ufeffCriterion | Outcome |\n"],
    ["CRLF line endings", "intro\r\n| Criterion | Outcome |\r\n"],
    // JavaScript's `^` under /m starts a line after CR, U+2028 and U+2029 as
    // well as LF (review round 2).
    ["a lone CR before the header", "intro\r| Criterion | Outcome |\r"],
    ["a line separator (U+2028) before the header", "intro\u2028| Criterion | Outcome |\n"],
    ["a paragraph separator (U+2029) before the header", "intro\u2029| Criterion | Outcome |\n"],
    ["the header after prose", "# Title\n\nSome text.\n\n| Criterion | Outcome | Files |\n"],
    ["Outcome before Criterion", "| Outcome | Criterion |\n"],
    ["lowercase words", "| criterion | outcome |\n"],
    ["a table with other columns", "| Name | Value |\n|---|---|\n"],
    ["Criterion and Outcome in prose", "Each Criterion has an Outcome.\n"],
    ["an empty file", ""],
    ["no trailing pipe after Outcome", "| Criterion | Outcome\n"],
  ];

  for (const [label, text] of cases) {
    test(`agrees on ${label}`, () => {
      const r = run({ files: { "docs/adr/ADR-1.md": text }, list: ["docs/adr/ADR-1.md"] });
      expect(r.code, r.stderr).toBe(0);
      expect({ label, shell: r.calls.length === 1 }).toEqual({ label, shell: hasDecompositionTable(text) });
    });
  }

  test("the one known disagreement is in the safe direction: a NEL (U+0085) the tool does not count as space, the shell does", () => {
    // Perl's Unicode whitespace class holds U+0085 and JavaScript's does not.
    // So the shell runs the dry run on an ADR the tool would not read as a
    // table, and plan-issues says so in the evidence. The other direction, an
    // ADR the tool would file and the shell drops, is the one that must not exist.
    const text = "|\u0085Criterion | Outcome |\n";
    expect(hasDecompositionTable(text)).toBe(false);
    const r = run({ files: { "docs/adr/ADR-1.md": text }, list: ["docs/adr/ADR-1.md"] });
    expect(r.calls).toHaveLength(1);
  });

  test("CONTROL: the cases include both answers, so agreement is not two detectors that always say no", () => {
    const answers = new Set(cases.map(([, t]) => hasDecompositionTable(t)));
    expect([...answers].sort()).toEqual([false, true]);
  });
});

describe("CRC-B15: the generated job and the reviewer's prompt", () => {
  const VERTEX = { config: null, reason: "fixture" } as unknown as VertexCiDecision;
  const JOB = buildReviewRunStep(
    VERTEX,
    {
      checkout: actionRef("actions/checkout"),
      auth: actionRef(GOOGLE_AUTH_ACTION),
      review: actionRef(CLAUDE_CODE_ACTION),
      setupBun: actionRef("oven-sh/setup-bun"),
      setupBunWith: setupBunWith(declaredBunVersion(REPO_ROOT), "    "),
      setupBunEnv: setupBunEnv("  "),
      uploadArtifact: actionRef("actions/upload-artifact"),
    },
    VERSION,
  );
  const steps = (yaml: string): Record<string, any>[] => {
    const doc = Bun.YAML.parse(`name: f\non:\n  pull_request:\njobs:\n  ${AI_REVIEW_JOB}:\n    runs-on: ubuntu-latest\n    steps:\n${yaml}`) as any;
    return doc.jobs[AI_REVIEW_JOB].steps;
  };
  const generated = steps(JOB);
  const committed = (Bun.YAML.parse(readFileSync(join(REPO_ROOT, ".github/workflows/ai-review.yml"), "utf-8")) as any).jobs[AI_REVIEW_JOB]
    .steps as Record<string, any>[];

  for (const [label, list] of [
    ["the generator's output", generated],
    ["the committed workflow", committed],
  ] as const) {
    test(`${label}: the step runs after the changed-file list and before the baseline and the seal, with no if:`, () => {
      const ids = list.map(s => String(s.id ?? ""));
      const at = ids.indexOf(AI_REVIEW_PLAN_EVIDENCE_STEP_ID);
      expect(at, "the plan evidence step is missing").toBeGreaterThan(-1);
      expect(at).toBeGreaterThan(ids.indexOf(AI_REVIEW_CHANGED_FILES_STEP_ID));
      expect(at).toBeLessThan(ids.indexOf(AI_REVIEW_BASELINE_STEP_ID));
      expect(at).toBeLessThan(ids.indexOf(AI_REVIEW_SEAL_INPUTS_STEP_ID));
      const s = list[at];
      expect("if" in s).toBe(false);
      expect(s.env[AI_REVIEW_PLAN_EVIDENCE_PATH_VAR]).toBe(AI_REVIEW_PROMPT_PATH_EXPRESSIONS[AI_REVIEW_PLAN_EVIDENCE_PATH_VAR]);
      expect(s.env[AI_REVIEW_CHANGED_FILES_PATH_VAR]).toBe(AI_REVIEW_PROMPT_PATH_EXPRESSIONS[AI_REVIEW_CHANGED_FILES_PATH_VAR]);
      expect(s.env[AI_REVIEW_PLAN_EVIDENCE_REPO_VAR]).toBe("${{ github.repository }}");
      expect(s.env[AI_REVIEW_PLAN_EVIDENCE_TOKEN_VAR]).toBe("${{ secrets.GITHUB_TOKEN }}");
    });
  }

  test("the generator's step runs the plan evidence script", () => {
    const s = generated.find(x => x.id === AI_REVIEW_PLAN_EVIDENCE_STEP_ID)!;
    expect(String(s.run).trimEnd()).toBe(stripScriptComments(SCRIPT).trimEnd());
  });

  test("the evidence path is in the findings directory, named once", () => {
    expect(AI_REVIEW_PROMPT_PATH_EXPRESSIONS[AI_REVIEW_PLAN_EVIDENCE_PATH_VAR]).toBe(
      `\${{ steps.${AI_REVIEW_PREPARE_STEP_ID}.outputs.dir }}/${AI_REVIEW_PLAN_EVIDENCE_BASENAME}`,
    );
  });

  test("CRC-B15: the prompt names the file, says it is how the filing tool parsed the table, and says what unmeasured does and does not mean", () => {
    const prompt = buildReviewPrompt();
    expect(prompt).toContain(AI_REVIEW_PROMPT_PATH_EXPRESSIONS[AI_REVIEW_PLAN_EVIDENCE_PATH_VAR]);
    expect(prompt).toContain("plan-issues --decompose <adr> --json");
    expect(prompt).toContain("how the filing tool parsed the table");
    for (const word of [AI_REVIEW_PLAN_EVIDENCE_NONE, AI_REVIEW_PLAN_EVIDENCE_READ, AI_REVIEW_PLAN_EVIDENCE_UNMEASURED]) {
      expect(prompt).toContain(`  ${word} — `);
    }
    expect(prompt).toContain(`\`${AI_REVIEW_PLAN_EVIDENCE_KEY}=\``);
    expect(prompt).toContain("the parse was not measured");
    expect(prompt).toContain("do not treat the table as verified");
    expect(prompt).toContain("do not treat it as unverified");
    // What the file holds, by the release that wrote it (#3014, review round 2):
    // the step runs the pinned release, and only a release carrying #3014
    // prints `planned`. So the prompt says how to use it where it is present,
    // and what the file cannot show where it is not.
    expect(prompt).toContain("WHAT IT HOLDS");
    expect(prompt).toContain("its counts: how many rows");
    expect(prompt).toContain("with each refused line and that line's text");
    const flat = prompt.replace(/\s+/g, " ");
    expect(flat).toContain("A release that carries #3014 also puts `planned` in the JSON, even when the tracker could not be read");
    expect(flat).toContain("its `rows` are the issues the table would file and its `edges` are each Blocked by cell split into its blockers");
    expect(flat).toContain("Where `planned` is present, compare each Blocked by cell with its edges");
    expect(flat).toContain("Where it is absent, as from an earlier release, the file cannot by itself confirm how a Blocked by cell was split");
    expect(flat).not.toContain("does not yet list the planned rows");
    expect(flat).not.toContain("and no parse");
  });
});

describe("CRC-B15 (#3228): the job's token can read the tracker the filing tool reads", () => {
  // GET /repos/{owner}/{repo}/issues is listed only under "Issues". Without
  // the grant the dry run's read does not fail on a public repository: it comes
  // back without the issues, and the evidence reads `read` with every row a
  // wouldCreate. Match the key itself, never a substring of a comment.
  const permissions = (Bun.YAML.parse(readFileSync(join(REPO_ROOT, ".github/workflows/ai-review.yml"), "utf-8")) as any)
    .permissions as Record<string, string>;

  test("the committed ai-review workflow grants issues: read, and no write on issues", () => {
    expect(permissions.issues).toBe("read");
  });

  test("a fresh regeneration grants issues: read, last in the block, so the grant comes from the generator and not only the committed file", () => {
    const dir = mkdtempSync(join(tmpdir(), "ai-review-issues-read-"));
    try {
      mkdirSync(join(dir, ".claude"), { recursive: true });
      cpSync(join(REPO_ROOT, ".claude", "rungate"), join(dir, ".claude", "rungate"), { recursive: true });
      cpSync(join(REPO_ROOT, ".bun-version"), join(dir, ".bun-version"));
      createCiWorkflows(dir, []);
      const emitted = readFileSync(join(dir, ".github", "workflows", "ai-review.yml"), "utf-8");
      const perms = (Bun.YAML.parse(emitted) as any).permissions as Record<string, string>;
      expect(perms.issues).toBe("read");
      // Last, because a job-preserving merge appends a new key to a consumer's block.
      expect(Object.keys(perms).at(-1)).toBe("issues");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
