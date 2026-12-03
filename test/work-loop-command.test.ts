/**
 * Covers SC-2794 (SPEC-TO-BOARD-PIPELINE-SPEC.md), #2486, ADR-023 row 8:
 * `rungate scaffold` installs the work loop as `.claude/commands/work-loop.md`
 * (pick from Ready with `rungate work-status`, claim, work in a worktree off
 * the default branch, test first with the project's own test command, open a
 * pull request with `Fixes #N`, merge pinned with `rungate verify-merge-ref`),
 * naming only commands a consumer has.
 *
 * The loop an agent ran here lived in a user-level prompt and named this
 * repository's own scripts: `bun scripts/work-status.ts`, `census-routing`,
 * `bun scripts/verify-merge-ref.ts`. A consumer has none of those paths, and
 * ADR-023 decided `census-routing` does not ship at all.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { bunxInvocations, CLI_COMMANDS } from "../lib/cli-commands";
import { DOES_NOT_COMPLETE } from "../lib/closing-reference-audit";
import { ADR_TEMPLATE_PATH, BOARD_COMMAND_PATH, DRY_RUN_COMMAND_PATH, processFiles, WORK_LOOP_COMMAND_PATH } from "../lib/scaffold/process-files";
import { runScaffoldWriteSteps, writeProcessFiles } from "../lib/scaffold/write-steps";
import { generateAgentsMd } from "../lib/generators/agents-md";
import type { ProjectScan } from "../lib/generators/types";
import { scanProject } from "../lib/scanner";
import { structuralCut } from "../lib/source-slice";
import { agentTestCommand, testCommandDecision, testRule } from "../lib/test-command";

const ROOT = join(import.meta.dir, "..");
const PKG = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf-8")) as { files: string[] };

function scaffoldConsumer(pkg: Record<string, unknown>, edit?: (root: string) => void) {
  const root = mkdtempSync(join(tmpdir(), "rg-work-loop-"));
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "consumer", version: "0.0.0", ...pkg }));
  const first: string[] = [];
  runScaffoldWriteSteps(root, "node" as never, first);
  const second: string[] = [];
  if (edit) {
    edit(root);
    runScaffoldWriteSteps(root, "node" as never, second);
  }
  const p = join(root, WORK_LOOP_COMMAND_PATH);
  return { root, first, second, command: existsSync(p) ? readFileSync(p, "utf-8") : "" };
}

/** The lines an agent is told to run: every inline code span. */
const spans = (text: string) => [...text.matchAll(/`([^`\n]+)`/g)].map(m => m[1]);

describe("SC-2794: rungate scaffold installs the work loop, naming only commands a consumer has", () => {
  test("a consumer's scaffold writes it, and every rungate command it runs is registered and shipped", () => {
    const { root, first, command } = scaffoldConsumer({});
    try {
      expect(command, "no work-loop command was written").not.toBe("");
      expect(first.join("\n")).toContain(`GENERATED: ${WORK_LOOP_COMMAND_PATH}`);
      expect(command, "a provenance marker keeps a consumer's edits").toMatch(/^generated-sha: /m);
      const invoked = bunxInvocations(command, "rungate");
      for (const name of ["work-status", "verify-merge-ref"]) expect(invoked).toContain(name);
      for (const name of invoked) {
        const entry = CLI_COMMANDS[name];
        expect(entry, `bunx rungate ${name} is not a registered command`).toBeDefined();
        const shipped = PKG.files.some(f => f === entry.script || (f.endsWith("/") && entry.script.startsWith(f)));
        expect(shipped, `${entry.script} (bunx rungate ${name}) is not in package.json files[]`).toBe(true);
      }
      expect(command, "a consumer has no bin/ or scripts/ of rungate's").not.toMatch(/\bbun (bin|scripts)\//);
      expect(command, "census-routing does not ship (ADR-023)").not.toContain("census-routing");
      const repoFlags = spans(command).filter(s => /(^|\s)(--repo|-R)(\s|=|$)/.test(s) || s.includes("github.com/"));
      expect(repoFlags, "the loop works on the repository it sits in").toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("the steps come in the loop's order: pick, claim, worktree, test first, pull request, pinned merge, check after", () => {
    const { root, command } = scaffoldConsumer({});
    try {
      const marks = [
        "bunx rungate work-status",
        "--add-assignee @me",
        "git worktree add",
        "origin/HEAD",
        testCommandDecision(root).command,
        "Fixes #",
        "bunx rungate verify-merge-ref --pr",
        "--match-head-commit",
        // Review of #2518: --auto only arms, so the check after the merge
        // needs a wait for CI between them, or it runs against an open PR.
        "gh pr checks <PR> --watch --fail-fast",
        "--after-merge",
      ];
      const at = marks.map(m => command.indexOf(m));
      expect(at.filter(i => i < 0).length, `missing: ${marks.filter((_, i) => at[i] < 0).join(", ")}`).toBe(0);
      expect([...at].sort((a, b) => a - b)).toEqual(at);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("the test step names the project's own test command, never a fixed one", () => {
    const { root, command } = scaffoldConsumer({ scripts: { test: "vitest run --reporter=dot" } });
    try {
      expect(testCommandDecision(root).command).toBe("vitest run --reporter=dot");
      expect(command).toContain("`vitest run --reporter=dot`");
      expect(command).not.toContain("`bun test`");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // Review of #2518: a string replacement reads `$$`, `$&` and `$'` as
  // patterns, so a test command holding one was rendered as a different command.
  test("a test command holding $ patterns is written exactly as the project declares it", () => {
    const declared = "server & PID=$$; jest $& $' $1; kill $PID";
    const rendered = processFiles(false, undefined, declared).find(f => f.path === WORK_LOOP_COMMAND_PATH)?.content ?? "";
    expect(rendered).toContain("`" + declared + "`");
  });

  // #2519: a backtick inside the command closed a one-backtick code span
  // early, so the step showed a truncated command. The fence is a run longer
  // than any inside, padded with a space when the command starts or ends with
  // a backtick (CommonMark strips one space from each side of such a span).
  test("a test command holding backticks renders as one code span, exactly", () => {
    const render = (declared: string) => processFiles(false, undefined, declared).find(f => f.path === WORK_LOOP_COMMAND_PATH)?.content ?? "";
    expect(render("FOO=`date` bun test")).toContain("run ``FOO=`date` bun test``, and see it fail");
    expect(render("`which bun` test")).toContain("run `` `which bun` test ``, and see it fail");
    expect(render("echo ``x`` && bun test")).toContain("run ```echo ``x`` && bun test```, and see it fail");
  });

  // #2519: the unread config's reason replaced whatever processFiles refused
  // the work loop for, so a missing template was reported as a config problem.
  test("a missing template with an unreadable config names the missing template", () => {
    const root = mkdtempSync(join(tmpdir(), "rg-work-loop-bad-config-no-template-"));
    const empty = mkdtempSync(join(tmpdir(), "rg-work-loop-no-templates-"));
    try {
      writeFileSync(join(root, "package.json"), JSON.stringify({ name: "consumer", version: "0.0.0" }));
      mkdirSync(join(root, ".claude", "rungate"), { recursive: true });
      writeFileSync(join(root, ".claude", "rungate", "config.json"), "{ not json");
      const actions: string[] = [];
      writeProcessFiles(root, actions, empty);
      const refusal = actions.find(a => a.startsWith(`REFUSED: ${WORK_LOOP_COMMAND_PATH}`)) ?? "";
      expect(refusal).toContain("templates/process/work-loop.md is missing from this rungate installation");
      expect(refusal).not.toContain("the rungate config could not be read");
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(empty, { recursive: true, force: true });
    }
  });

  // Review of #2518: the work loop's test command comes from the config, and a
  // malformed config made the process-file step throw before dry-run.md, the
  // ADR template and board.md were written. It refuses the work loop by name.
  test("a config that cannot be read refuses the work loop by name, and the other process files are still written", () => {
    const root = mkdtempSync(join(tmpdir(), "rg-work-loop-bad-config-"));
    try {
      writeFileSync(join(root, "package.json"), JSON.stringify({ name: "consumer", version: "0.0.0" }));
      mkdirSync(join(root, ".claude", "rungate"), { recursive: true });
      writeFileSync(join(root, ".claude", "rungate", "config.json"), "{ not json");
      const actions: string[] = [];
      expect(() => writeProcessFiles(root, actions)).not.toThrow();
      for (const path of [DRY_RUN_COMMAND_PATH, ADR_TEMPLATE_PATH, BOARD_COMMAND_PATH]) {
        expect(existsSync(join(root, path)), `${path} was not written`).toBe(true);
      }
      expect(existsSync(join(root, WORK_LOOP_COMMAND_PATH))).toBe(false);
      const refusal = actions.find(a => a.startsWith(`REFUSED: ${WORK_LOOP_COMMAND_PATH}`)) ?? "";
      expect(refusal).toContain("the rungate config could not be read");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("this repository's copy is the rendered one", () => {
    const ours = processFiles(true, undefined, testCommandDecision(ROOT).command, agentTestCommand(ROOT)).find(f => f.path === WORK_LOOP_COMMAND_PATH);
    expect(ours?.content, "processFiles renders no work loop").toBeTruthy();
    const onDisk = readFileSync(join(ROOT, WORK_LOOP_COMMAND_PATH), "utf-8").replace(/^generated-sha: .*\n/m, "");
    expect(onDisk).toBe(ours!.content!);
    expect(onDisk).toContain("bun bin/rungate.ts work-status");
    expect(onDisk).toContain("bun bin/rungate.ts verify-merge-ref --pr");
  });

  test("a hand-edited work loop is preserved and reported", () => {
    const { root, second, command } = scaffoldConsumer({}, r => {
      writeFileSync(join(r, WORK_LOOP_COMMAND_PATH), readFileSync(join(r, WORK_LOOP_COMMAND_PATH), "utf-8") + "\nmine\n");
    });
    try {
      expect(second.join("\n")).toContain(`PRESERVED: ${WORK_LOOP_COMMAND_PATH}`);
      expect(command).toContain("\nmine\n");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("an installation missing the source refuses by name", () => {
    const empty = mkdtempSync(join(tmpdir(), "rg-work-loop-templates-"));
    try {
      expect(processFiles(false, empty, "bun test").find(f => f.path === WORK_LOOP_COMMAND_PATH)).toEqual({
        path: WORK_LOOP_COMMAND_PATH,
        content: null,
        why: "templates/process/work-loop.md is missing from this rungate installation",
      });
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  });
});

/**
 * #1656: between "I think this is done" and "a PR exists", the agent shows what
 * it ran, and a reviewer with no memory of writing the change reads the diff.
 * The test step keeps the command and its verbatim output for the body, a new
 * step before `gh pr create` has a fresh-context subagent review the diff, and
 * the body carries both. Instructions only: a pasted block shows the block
 * exists, not that the command ran, so neither criterion the issue names is
 * ticked by this file.
 *
 * Every case cuts its step out first, from its own heading to the next step's
 * number, so a phrase in another step cannot satisfy it.
 */
describe("#1656: the work loop shows the test output and has the diff reviewed before the pull request opens", () => {
  const declared = "vitest run --reporter=dot";
  const command = processFiles(false, undefined, declared).find(f => f.path === WORK_LOOP_COMMAND_PATH)?.content ?? "";
  // Whitespace folded after the cut: a re-wrapped line is the same instruction.
  const step = (heading: string, next: number) =>
    structuralCut(command, heading, { endAnchor: `\n${next}. ` }).replace(/\s+/g, " ");

  test("the test step keeps the project's own test command and its verbatim output for the pull request", () => {
    const testStep = step("4. **Test first:**", 5);
    expect(testStep).toContain("`" + declared + "`");
    expect(testStep).toContain("verbatim output");
    expect(testStep).toContain("pull request body");
  });

  test("a fresh-context review of the diff is its own step, after the tests and before gh pr create", () => {
    const review = step("5. **Fresh-context review:**", 6);
    expect(review).toContain("`git diff origin/HEAD...`");
    expect(review).toContain("only that diff and the issue");
    const at = ["4. **Test first:**", "5. **Fresh-context review:**", "gh pr create"].map(m => command.indexOf(m));
    expect(at.filter(i => i < 0), "a step is missing").toEqual([]);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
  });

  // Review round 1 of #3124: `git diff origin/HEAD...` reads committed work
  // only, and step 4 committed only the failing test, so the reviewer could be
  // handed a diff without the change. And a fix made after the review left the
  // kept output describing an earlier tree.
  test("the change is committed before the review reads the diff, and a fix after it re-runs the tests", () => {
    const testStep = step("4. **Test first:**", 5);
    const passes = testStep.indexOf("until it passes");
    expect(passes, "step 4 no longer says until it passes").toBeGreaterThan(-1);
    expect(testStep.slice(passes)).toContain("commit it");
    const review = step("5. **Fresh-context review:**", 6);
    expect(review).toContain("committed work only");
    expect(review).toContain("run `" + declared + "` again");
  });

  test("the pull request body carries both: the command with its verbatim output, and the review's findings", () => {
    const pr = step("6. **Pull request:**", 7);
    expect(pr).toContain("`Fixes #<N>`");
    expect(pr).toContain("verbatim output");
    expect(pr).toContain("the review's findings");
  });

  test("after the renumbering, the wait step still sends a red check back to the pinned merge", () => {
    expect(command).toContain("\n7. **Merge pinned:**");
    expect(step("8. **Wait for it:**", 9)).toContain("pin again from step 7");
  });
  // #3247: closing-references refuses a PR that closes a criterion-bearing
  // issue unless the criterion is ticked or the body says the phrase with the
  // ID straight after it. Workers learned this from a refusal, one CI round
  // each. The phrase is read from the constant, never restated here.
  test("the pull request step states closing-references' criterion rule, in the audit's own phrase", () => {
    const pr = step("6. **Pull request:**", 7);
    expect(pr).toContain("`" + DOES_NOT_COMPLETE + " <ID>`");
    expect(pr).toContain("ID straight after");
    expect(pr).toContain("sync-sc-status");
    expect(pr).toContain("commit the tick, then run");
    expect(pr).toContain("in lowercase");
    expect(pr).not.toContain("closing-reference-audit");
  });
});

// #3512: the work loop's step 4 and AGENTS.md's Rules line said what to run
// in two producers, and the two disagreed (default Rules line: the full
// suite; step 4: the touched tests). One producer, `testRule`, renders both.
describe("#3512: the work loop's test step and the AGENTS.md Rules line agree on what to run", () => {
  const FULL = "bun test --bail";
  const BRANCHES: Array<{ branch: string; agentTestCmd: string | null; run: string }> = [
    { branch: "default", agentTestCmd: null, run: "`" + FULL + "`" },
    { branch: "agentTestCmd", agentTestCmd: "bun scripts/agent-test.ts", run: "`bun scripts/agent-test.ts`" },
    { branch: "prose", agentTestCmd: "prose:the suites under test/foo/", run: "the suites under test/foo/" },
    { branch: "bare prose", agentTestCmd: "prose:", run: "`" + FULL + "`" },
  ];
  const loopStep4 = (agentTestCmd: string | null) => {
    const command = processFiles(false, undefined, FULL, agentTestCmd).find(f => f.path === WORK_LOOP_COMMAND_PATH)?.content ?? "";
    return structuralCut(command, "4. **Test first:**", { endAnchor: "\n5. " }).replace(/\s+/g, " ");
  };
  const rulesLine = (agentTestCmd: string | null) => testRule(FULL, agentTestCmd).rulesLine;

  for (const { branch, agentTestCmd, run } of BRANCHES) {
    test(`${branch}: step 4 and the Rules line name the same thing to run`, () => {
      expect(loopStep4(agentTestCmd)).toContain(`run ${run}, and see it fail`);
      expect(rulesLine(agentTestCmd)).toContain(run);
      expect(testRule(FULL, agentTestCmd).run).toBe(run);
    });
  }

  test("a project that sets agentTestCmd is not told to run the full suite before it commits, in either place", () => {
    expect(loopStep4("bun scripts/agent-test.ts")).not.toContain(`run \`${FULL}\``);
    expect(rulesLine("bun scripts/agent-test.ts")).not.toContain("Run full test suite");
  });

  test("the rendered AGENTS.md Rules line is the producer's line", () => {
    for (const { branch, agentTestCmd } of BRANCHES) {
      const root = mkdtempSync(join(tmpdir(), "rg-3512-"));
      try {
        const scan = { ...scanProject(root), testCmd: FULL, agentTestCmd } as ProjectScan;
        expect(generateAgentsMd(scan), branch).toContain(rulesLine(agentTestCmd));
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  });
});

// #3512 review: `processFiles` took the new argument, but the scaffold's own
// callers did not pass it, so a consumer with `dev.agentTestCmd` still got a
// work loop that said to run the full suite beside an AGENTS.md that said
// otherwise.
describe("#3512: the scaffold hands dev.agentTestCmd to the work loop", () => {
  test("a consumer's scaffolded work loop and AGENTS.md name the same command to run", () => {
    const { root, command } = scaffoldConsumer({ scripts: { test: "vitest run" } }, r => {
      mkdirSync(join(r, ".claude", "rungate"), { recursive: true });
      writeFileSync(join(r, ".claude", "rungate", "config.json"), JSON.stringify({ project: "consumer", dev: { agentTestCmd: "bash scripts/unit.sh" } }));
    });
    try {
      const step4 = structuralCut(command, "4. **Test first:**", { endAnchor: "\n5. " }).replace(/\s+/g, " ");
      expect(step4).toContain("run `bash scripts/unit.sh`, and see it fail");
      expect(readFileSync(join(root, "AGENTS.md"), "utf-8")).toContain("run the tests your change touches (`bash scripts/unit.sh`)");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
