/**
 * Covers SC-2794 (SPEC-TO-BOARD-PIPELINE-SPEC.md), #2486, ADR-023 row 8:
 * `rungate scaffold` installs the work loop as `.claude/commands/work-loop.md`
 * (pick from Ready with `rungate work-status`, claim, work in a worktree off
 * the default branch, test first with the test command in AGENTS.md's Rules section, open a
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
import { structuralCut } from "../lib/source-slice";
import { generateAgentsMd } from "../lib/generators/agents-md";
import type { ProjectScan } from "../lib/generators/types";
import { scanProject } from "../lib/scanner";
import { testCommandDecision } from "../lib/test-command";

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
        "the test command in AGENTS.md's Rules section",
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

  // #3285: the loop carried its own copy of dev.testCmd while the Rules line
  // names dev.agentTestCmd when set, so one case had two commands. The loop
  // defers to the Rules line and names no test command of its own.
  test("the test step defers to the Rules line and names no test command of its own", () => {
    const { root, command } = scaffoldConsumer({ scripts: { test: "vitest run --reporter=dot" } });
    try {
      expect(command).toContain("with the test command in AGENTS.md's Rules section");
      expect(command).not.toContain("vitest run --reporter=dot");
      expect(command).not.toContain("`bun test`");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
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
  test("a config that cannot be read no longer refuses the work loop: it names no command (#3285), and every process file is written", () => {
    const root = mkdtempSync(join(tmpdir(), "rg-work-loop-bad-config-"));
    try {
      writeFileSync(join(root, "package.json"), JSON.stringify({ name: "consumer", version: "0.0.0" }));
      mkdirSync(join(root, ".claude", "rungate"), { recursive: true });
      writeFileSync(join(root, ".claude", "rungate", "config.json"), "{ not json");
      const actions: string[] = [];
      expect(() => writeProcessFiles(root, actions)).not.toThrow();
      for (const path of [DRY_RUN_COMMAND_PATH, ADR_TEMPLATE_PATH, BOARD_COMMAND_PATH, WORK_LOOP_COMMAND_PATH]) {
        expect(existsSync(join(root, path)), `${path} was not written`).toBe(true);
      }
      expect(actions.find(a => a.startsWith(`REFUSED: ${WORK_LOOP_COMMAND_PATH}`))).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("this repository's copy is the rendered one", () => {
    const ours = processFiles(true).find(f => f.path === WORK_LOOP_COMMAND_PATH);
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
      expect(processFiles(false, empty).find(f => f.path === WORK_LOOP_COMMAND_PATH)).toEqual({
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
  const command = processFiles(false).find(f => f.path === WORK_LOOP_COMMAND_PATH)?.content ?? "";
  // Whitespace folded after the cut: a re-wrapped line is the same instruction.
  const step = (heading: string, next: number) =>
    structuralCut(command, heading, { endAnchor: `\n${next}. ` }).replace(/\s+/g, " ");

  test("the test step defers to the Rules line's command and keeps its verbatim output for the pull request", () => {
    const testStep = step("4. **Test first:**", 5);
    expect(testStep).toContain("with the test command in AGENTS.md's Rules section");
    expect(testStep).not.toContain(declared);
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
    expect(review).toContain("run the same tests again");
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

describe("#3285: the work loop runs the tests a change touches, never the bare suite", () => {
  const declared = "bun test";
  const render = (harness: boolean) =>
    processFiles(harness).find(f => f.path === WORK_LOOP_COMMAND_PATH)?.content ?? "";
  const stepOf = (command: string, heading: string, next: number) =>
    structuralCut(command, heading, { endAnchor: `\n${next}. ` }).replace(/\s+/g, " ");

  test("steps 4 and 5 point the Rules line's command at the touched test files, and say the suite is CI's", () => {
    for (const harness of [true, false]) {
      const command = render(harness);
      const testStep = stepOf(command, "4. **Test first:**", 5);
      expect(testStep).toContain("with the test command in AGENTS.md's Rules section, on that test file");
      expect(testStep).toContain("not the whole suite");
      expect(testStep).toContain("CI runs");
      expect(stepOf(command, "5. **Fresh-context review:**", 6)).toContain("run the same tests again");
    }
  });

  test("this repository's loop also names the census tests census-routing selects for the diff", () => {
    expect(stepOf(render(true), "4. **Test first:**", 5)).toContain("`bun scripts/census-routing.ts` names for your diff");
  });

  test("this repository's loop names the census tests again once the change exists, in step 4 and step 5", () => {
    const loop = render(true);
    expect(stepOf(loop, "4. **Test first:**", 5)).toContain("run the census tests it names too");
    expect(stepOf(loop, "5. **Fresh-context review:**", 6)).toContain("run the census tests it names too");
  });

  test("a consumer's loop names no census routing, which does not ship (ADR-023)", () => {
    expect(render(false)).not.toContain("census");
  });

  test("the loop never names the bare suite command: it runs the touched tests with the Rules line's command", () => {
    for (const harness of [true, false]) {
      const loop = render(harness);
      expect(loop).not.toContain("`bun test`");
      expect(loop).toContain("run the tests your change touches, with the test command in AGENTS.md's Rules section, on that test file");
    }
  });

  test("with no test command passed, the loop is still written: it names none (#3285)", () => {
    const file = processFiles(false).find(f => f.path === WORK_LOOP_COMMAND_PATH);
    expect(file?.content, "the loop was refused for a command it never renders").not.toBeNull();
    expect(file?.content).toContain("with the test command in AGENTS.md's Rules section");
  });

  test("where the Rules line names the full suite, the loop says to point that command at the test file (#3285)", () => {
    for (const harness of [true, false]) {
      expect(stepOf(render(harness), "4. **Test first:**", 5)).toContain("If the Rules line names the full suite, give that command the test file's path instead");
    }
  });
});

// #3512: step 4 and AGENTS.md's Rules line once said what to run in two
// places and disagreed. Step 4 now names no command and defers to the Rules
// line, so the one command lives in the Rules line. This pins that, for every
// way the Rules line is rendered (default, testCmd, agentTestCmd, prose): step 4
// never names a command of its own, and the Rules line names the one to run.
describe("#3512: step 4 defers to the Rules line, which names the one command to run", () => {
  const FULL = "bun test --bail";
  const BRANCHES: Array<{ branch: string; agentTestCmd: string | null; names: string }> = [
    { branch: "default", agentTestCmd: null, names: "Run full test suite (`" + FULL + "`)" },
    { branch: "agentTestCmd", agentTestCmd: "bun scripts/agent-test.ts", names: "touches (`bun scripts/agent-test.ts`)" },
    { branch: "prose", agentTestCmd: "prose:the suites under test/foo/", names: "touches: the suites under test/foo/." },
    { branch: "bare prose", agentTestCmd: "prose:", names: "Run full test suite (`" + FULL + "`)" },
  ];
  const step4 = () => {
    const command = processFiles(false).find(f => f.path === WORK_LOOP_COMMAND_PATH)?.content ?? "";
    return structuralCut(command, "4. **Test first:**", { endAnchor: "\n5. " }).replace(/\s+/g, " ");
  };

  // Step 4 has no per-project input (processFiles takes no agentTestCmd), so
  // it is one rendering; the Rules line is what varies by branch.
  test("step 4 sends the agent to the Rules line and names no command of its own", () => {
    expect(step4()).toContain("with the test command in AGENTS.md's Rules section");
    expect(step4()).not.toContain(FULL);
    expect(step4()).not.toContain("bun scripts/agent-test.ts");
    // Any runner, with or without a code span: step 4 names none.
    expect(step4()).not.toMatch(/\b(bun|npm|npx|pnpm|yarn|vitest|jest|pytest|cargo|go test)\b/);
  });

  for (const { branch, agentTestCmd, names } of BRANCHES) {
    test(`${branch}: the Rules line names ${names}`, () => {
      const root = mkdtempSync(join(tmpdir(), "rg-3512-"));
      try {
        const scan = { ...scanProject(root), testCmd: FULL, agentTestCmd } as ProjectScan;
        const rules = generateAgentsMd(scan).split("\n").filter(l => l.startsWith("- ") && /test/i.test(l) && /real output/i.test(l));
        expect(rules.length, "exactly one Rules line says what to run").toBe(1);
        expect(rules[0]).toContain(names);
        expect(rules[0], "a bare `prose:` is never rendered as the thing to run").not.toContain("prose:");
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  }
});
