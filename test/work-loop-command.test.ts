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
import { ADR_TEMPLATE_PATH, BOARD_COMMAND_PATH, DRY_RUN_COMMAND_PATH, processFiles, renderedCopyProblem, WORK_LOOP_COMMAND_PATH } from "../lib/scaffold/process-files";
import type { ScaffoldProfile } from "../lib/scaffold/profiles";
import { runScaffoldWriteSteps, writeProcessFiles } from "../lib/scaffold/write-steps";
import { structuralCut } from "../lib/source-slice";
import { generateAgentsMd } from "../lib/generators/agents-md";
import type { ProjectScan } from "../lib/generators/types";
import { scanProject } from "../lib/scanner";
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
      const repoFlags = spans(command).filter(s => /(^|\s)(--repo|-R)(\s|=|$)/.test(s) || /github\.com\//.test(s));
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
        "the full test suite (",
        "Fixes #",
        "bunx rungate verify-merge-ref --pr",
        "--match-head-commit",
        // Review of #2518: --auto only arms, so the check after the merge
        // needs a wait for CI between them, or it runs against an open PR.
        "bunx rungate pr-wait --pr",
        "--after-merge",
      ];
      const at = marks.map(m => command.indexOf(m));
      expect(at.filter(i => i < 0).length, `missing: ${marks.filter((_, i) => at[i] < 0).join(", ")}`).toBe(0);
      expect([...at].sort((a, b) => a - b)).toEqual(at);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // #3285, #3512: the loop used to carry its own copy of dev.testCmd while the
  // Rules line named dev.agentTestCmd when set, so one case had two commands.
  // Step 4 now renders from `testRule`, the Rules line's producer, so it names
  // the command the Rules line names.
  test("the test step names the command the AGENTS.md Rules line names", () => {
    const { root, command } = scaffoldConsumer({ scripts: { test: "vitest run --reporter=dot" } });
    try {
      expect(command).toContain("the full test suite (`vitest run --reporter=dot`)");
      expect(readFileSync(join(root, "AGENTS.md"), "utf-8")).toContain("`vitest run --reporter=dot`");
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
  test("a config that cannot be read refuses the work loop by name and still writes every other process file", () => {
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
      expect(existsSync(join(root, WORK_LOOP_COMMAND_PATH)), "the work loop was written from an unreadable config").toBe(false);
      expect(actions.find(a => a.startsWith(`REFUSED: ${WORK_LOOP_COMMAND_PATH}`)) ?? "").toContain("could not be read");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("this repository's copy is the rendered one", () => {
    const ours = processFiles(true, undefined, testCommandDecision(ROOT).command, agentTestCommand(ROOT)).find(f => f.path === WORK_LOOP_COMMAND_PATH);
    expect(ours?.content, "processFiles renders no work loop").toBeTruthy();
    const copy = readFileSync(join(ROOT, WORK_LOOP_COMMAND_PATH), "utf-8");
    expect(renderedCopyProblem(WORK_LOOP_COMMAND_PATH, copy, ROOT)).toBeNull();
    const onDisk = copy.replace(/^generated-sha: .*\n/m, "");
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

describe("#3498: step 8 says which hold held-by-review is before it gives a remedy", () => {
  test("the template tells a requested change from an unreadable hold, and says no push clears the first", () => {
    const t = readFileSync(join(ROOT, "templates/process/work-loop.md"), "utf-8");
    expect(t).toContain("`changes\n   requested by <who>`");
    expect(t).toContain("`REST cannot say why`");
    expect(t).toContain("no push does: say so and stop");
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

  test("the test step names the Rules line's command and keeps its verbatim output for the pull request", () => {
    const testStep = step("4. **Test first:**", 5);
    expect(testStep).toContain("run the full test suite (`bun test`)");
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

  // #3921: a reviewer spawned with worktree isolation cannot run git in the
  // worker's checkout (the isolation guard refuses the cd), so it traced the
  // code by hand. #3968: pasting it put a large diff in both contexts, and a
  // `$(cat <file>)` in the prompt reached the subagent as literal text, so the
  // worker writes the diff and the issue to files and gives the reviewer paths.
  test("the worker writes the diff and the issue to files outside the checkout, hands the reviewer the paths, and never sends it into the worker's checkout (#3921, #3968)", () => {
    const review = step("5. **Fresh-context review:**", 6);
    // `${TMPDIR:-/tmp}`: a Linux consumer's shell often has no TMPDIR, and `"$TMPDIR/x"` then writes to /x
    expect(review).toContain('git diff origin/HEAD... > "${TMPDIR:-/tmp}/');
    expect(review).toContain('gh issue view <N> --json title,body > "${TMPDIR:-/tmp}/');
    expect(review).toContain("outside your checkout");
    expect(review).toContain("absolute paths");
    expect(review).toContain("Paste neither into its prompt");
    expect(review).toContain("a prompt is not a shell");
    expect(review).not.toContain("Paste the output of");
    expect(review).not.toContain("into the reviewer's prompt");
    expect(review).toContain("never ask it to run git in your checkout");
    expect(review).toContain("its own isolated worktree");
    expect(review).toContain("never by changing into yours");
    expect(review).toContain("push the branch, then `git fetch` it there");
    // the opening no longer tells the reviewer to run the command itself
    expect(review).not.toContain("review `git diff origin/HEAD...`");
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
  // #4172: a red ai-review-answered owes replies, and the step used to say push.
  test("the wait step sends a red ai-review-answered to the replies, never a push, and any other red check back to step 7", () => {
    const wait = step("8. **Wait for it:**", 9);
    const answered = wait.slice(wait.indexOf("ai-review-answered"));
    expect(wait).toContain("ai-review-answered");
    expect(answered).toContain("never push for it");
    // The repo flag is named in words: the loop's other test refuses a `--repo` span (the loop works on the repository it sits in).
    expect(answered).toContain("ai-review-reply --pr <PR>");
    expect(wait).toContain("pin again from step 7");
  });
  // #5461 (P-129): a red test check is read from the failing cases CI kept
  // (`junit-failures --annotate` annotations, the `rungate-junit-<attempt>` report)
  // before anything runs again. The clause renders exactly where the CI emits those steps.
  describe("#5461: step 8 sends a red test check to the failing cases CI kept", () => {
    const TEMPLATE = readFileSync(join(ROOT, "templates", "process", "work-loop.md"), "utf-8");
    const loopFor = (cmd: string, profile?: ScaffoldProfile) =>
      processFiles(false, undefined, cmd, null, profile).find(f => f.path === WORK_LOOP_COMMAND_PATH)?.content ?? "";
    const waitOf = (loop: string) => structuralCut(loop, "8. **Wait for it:**", { endAnchor: "\n9. " });
    /** Step 8 as it reads with no clause: the template's own text, the placeholder emptied. */
    const today = waitOf(TEMPLATE.replace("{{RED_TEST}}", "").replaceAll("{{CLI}}", "bunx rungate"));

    test("the template carries the placeholder once, in step 8", () => {
      expect(TEMPLATE.split("{{RED_TEST}}")).toHaveLength(2);
      expect(waitOf(TEMPLATE)).toContain("{{RED_TEST}}");
    });

    test("a consumer whose CI names failing cases reads them first: annotations, junit-failures, then the log when that is UNMEASURED", () => {
      const wait = waitOf(loopFor("bun test")).replace(/\s+/g, " ");
      expect(wait).toContain("read the failing cases CI kept");
      expect(wait).toContain("check-runs");
      expect(wait).toContain("/annotations");
      expect(wait).toContain("rungate-junit-<attempt>");
      expect(wait).toContain("`bunx rungate junit-failures <the file in that folder>`");
      expect(wait).toContain("run again only the cases they name");
      expect(wait).toContain("UNMEASURED");
      expect(wait).toContain("read that job's log");
      expect(wait).toContain("the aggregate `test` carries none of the failing cases");
      expect(wait).not.toContain("{{");
      expect(waitOf(loopFor("bun test"))).not.toBe(today);
    });

    test("the clause names no --repo span and no token", () => {
      const clause = spans(waitOf(loopFor("bun test"))).filter(s => /annotations|check-runs|junit-failures/.test(s));
      expect(clause.length).toBeGreaterThan(0);
      for (const s of clause) {
        expect(s).not.toMatch(/(^|\s)(--repo|-R)(\s|=|$)/);
        expect(s).not.toMatch(/github\.com\/|token|GH_TOKEN|GITHUB_TOKEN/i);
      }
    });

    test("no clause, and step 8 as today's bytes, when the CI names no failing cases", () => {
      // A runner that is not bun's, a reporter of its own, and the profile that writes no CI.
      for (const [what, loop] of [
        ["a test command that is not bun's runner", loopFor("npm test")],
        ["a test command with its own reporter", loopFor("bun test --reporter=junit --reporter-outfile=r.xml")],
        ["the minimal profile", loopFor("bun test", "minimal")],
      ] as const) {
        expect(waitOf(loop), what).toBe(today);
        expect(loop, what).not.toContain("junit-failures");
      }
    });

    test("the clause names the sharded report as CI uploads it, and the annotation cap", () => {
      const wait = waitOf(loopFor("bun test")).replace(/\s+/g, " ");
      expect(wait).toContain("`rungate-junit-<attempt>-<shard>`");
      expect(wait).toContain("gh api --paginate \"repos/{owner}/{repo}/commits/<head sha>/check-runs\"");
      expect(wait).toContain("annotations are capped");
      expect(wait).toContain("-D \"\$TMPDIR/rungate-junit-<run id>\"");
      expect(wait).toContain("gh api --paginate \"repos/{owner}/{repo}/check-runs/<check run id>/annotations\"");
    });

    // The profile reaches the writer on the path a consumer runs: a processFiles-only
    // case stays green if `runScaffoldWriteSteps` stops passing it.
    test("a minimal scaffold writes the loop with no clause, a full one writes it", () => {
      for (const [profile, clause] of [["minimal", false], ["full", true]] as const) {
        const root = mkdtempSync(join(tmpdir(), "rg-5461-"));
        try {
          writeFileSync(join(root, "package.json"), JSON.stringify({ name: "consumer", version: "0.0.0" }));
          runScaffoldWriteSteps(root, "node" as never, [], { profile });
          const written = readFileSync(join(root, WORK_LOOP_COMMAND_PATH), "utf-8");
          expect(written.includes("junit-failures"), profile).toBe(clause);
        } finally {
          rmSync(root, { recursive: true, force: true });
        }
      }
    });

    test("the full profile, given explicitly, renders the clause as the default does", () => {
      expect(loopFor("bun test", "full")).toBe(loopFor("bun test"));
    });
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
    processFiles(harness, undefined, declared, "bun scripts/agent-test.ts").find(f => f.path === WORK_LOOP_COMMAND_PATH)?.content ?? "";
  const stepOf = (command: string, heading: string, next: number) =>
    structuralCut(command, heading, { endAnchor: `\n${next}. ` }).replace(/\s+/g, " ");

  test("steps 4 and 5 run the touched-tests command, and say the full suite is CI's", () => {
    for (const harness of [true, false]) {
      const command = render(harness);
      const testStep = stepOf(command, "4. **Test first:**", 5);
      expect(testStep).toContain("run `bun scripts/agent-test.ts`");
      expect(testStep).toContain("CI's `test` job runs the full suite (`bun test`)");
      expect(stepOf(command, "5. **Fresh-context review:**", 6)).toContain("run the same tests again");
    }
  });

  // #3995: agent-test already runs the census line (scripts/agent-test.ts), so
  // a loop that names agent-test and census-routing runs every routed suite twice.
  test("#3995: this repository's loop names agent-test alone in step 4, with no second census run", () => {
    const testStep = stepOf(render(true), "4. **Test first:**", 5);
    expect(testStep).toContain("run `bun scripts/agent-test.ts`");
    expect(testStep).not.toContain("census-routing.ts");
    expect(testStep).not.toContain("census tests");
  });

  test("#3995: step 5 re-runs agent-test from the commit the last green run measured, and the body carries both outputs", () => {
    const loop = render(true);
    const review = stepOf(loop, "5. **Fresh-context review:**", 6);
    expect(review).toContain("`bun scripts/agent-test.ts --base <the commit your last green run measured>`");
    expect(review).toContain("both outputs");
    expect(review).toContain("the full run with its commit");
    expect(review).toContain("the re-run with its base");
    expect(review).not.toContain("census-routing.ts");
  });

  test("#3995: a harness loop whose config names no agentTestCmd still carries the census clauses", () => {
    const loop = processFiles(true, undefined, "bun test").find(f => f.path === WORK_LOOP_COMMAND_PATH)?.content ?? "";
    expect(stepOf(loop, "4. **Test first:**", 5)).toContain("`bun scripts/census-routing.ts` names for your diff");
    expect(stepOf(loop, "4. **Test first:**", 5)).toContain("run the census tests it names too");
    const review = stepOf(loop, "5. **Fresh-context review:**", 6);
    expect(review).toContain("run the census tests it names too");
    expect(review).not.toContain("--base");
  });

  test("#3995: a prose agentTestCmd is not agent-test, so a harness loop keeps the census clauses", () => {
    const loop = processFiles(true, undefined, "bun test", "prose: the tests near your change").find(f => f.path === WORK_LOOP_COMMAND_PATH)?.content ?? "";
    expect(stepOf(loop, "4. **Test first:**", 5)).toContain("census-routing.ts");
    expect(loop).not.toContain("--base");
  });

  test("a consumer's loop names no census routing, which does not ship (ADR-023), and no --base (#3995)", () => {
    expect(render(false)).not.toContain("census");
    expect(render(false)).not.toContain("--base");
  });

});

// #3512: the work loop's step 4 and AGENTS.md's Rules line said what to run
// in two producers, and the two disagreed (default Rules line: the full
// suite; step 4: the touched tests). One producer, `testRule`, renders both.
describe("#3512: the work loop's test step and the AGENTS.md Rules line agree on what to run", () => {
  const FULL = "bun test --bail";
  const BRANCHES: Array<{ branch: string; agentTestCmd: string | null; run: string }> = [
    { branch: "default", agentTestCmd: null, run: "the full test suite (`" + FULL + "`)" },
    { branch: "agentTestCmd", agentTestCmd: "bun scripts/agent-test.ts", run: "`bun scripts/agent-test.ts`" },
    { branch: "prose", agentTestCmd: "prose:the suites under test/foo/", run: "the tests your change touches: the suites under test/foo/" },
    { branch: "bare prose", agentTestCmd: "prose:", run: "the full test suite (`" + FULL + "`)" },
  ];
  const loopStep4 = (agentTestCmd: string | null) => {
    const command = processFiles(false, undefined, FULL, agentTestCmd).find(f => f.path === WORK_LOOP_COMMAND_PATH)?.content ?? "";
    return structuralCut(command, "4. **Test first:**", { endAnchor: "\n5. " }).replace(/\s+/g, " ");
  };
  const rulesLine = (agentTestCmd: string | null) => testRule(FULL, agentTestCmd).rulesLine;

  for (const { branch, agentTestCmd, run } of BRANCHES) {
    test(`${branch}: step 4 and the Rules line name the same thing to run`, () => {
      expect(loopStep4(agentTestCmd)).toContain(`run ${run}, and see it fail`);
      expect(testRule(FULL, agentTestCmd).loopRun).toBe(run);
      expect(rulesLine(agentTestCmd)).toContain(run.replace("the full test suite (", "").replace(/\)$/, "").replace("the tests your change touches: ", ""));
    });
  }

  test("a project that sets agentTestCmd is not told to run the full suite before it commits, in either place", () => {
    expect(loopStep4("bun scripts/agent-test.ts")).not.toContain(`run \`${FULL}\``);
    expect(loopStep4("bun scripts/agent-test.ts")).toContain("run `bun scripts/agent-test.ts`, and see it fail");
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

// #3512 review: the scope (one file's tests, or the full suite) was written in
// both strings of each branch, and the command-span test could not see it
// drift; a `$'` in a command was read by replaceAll as a replacement pattern.
describe("#3512: the producer's scope agrees, and a command with $ renders verbatim", () => {
  for (const agentTestCmd of [null, "bun scripts/agent-test.ts", "prose:the suites under test/foo/", "prose:"]) {
    test(`agentTestCmd ${JSON.stringify(agentTestCmd)}: the Rules line and step 4 agree on full suite or touched tests`, () => {
      const rule = testRule("bun test --bail", agentTestCmd);
      const rulesFull = rule.rulesLine.includes("Run full test suite");
      expect(rule.loopRun.includes("full test suite"), `${rule.rulesLine} / ${rule.loopRun}`).toBe(rulesFull);
      expect(rule.loopRun.includes("touches"), `${rule.rulesLine} / ${rule.loopRun}`).toBe(!rulesFull && rule.rulesLine.includes("touches") && rule.loopRun.includes("touches"));
    });
  }

  test("a test command containing $' and $& reaches step 4 unchanged", () => {
    const cmd = "bun test -t '^add$' $& $$";
    const content = processFiles(false, undefined, cmd, null).find(f => f.path === WORK_LOOP_COMMAND_PATH)?.content ?? "";
    const step4 = structuralCut(content, "4. **Test first:**", { endAnchor: "\n5. " });
    expect(step4).toContain(`(\`${cmd}\`)`);
    expect(content).toContain("5. **Fresh-context review:**");
  });

});

// #3583, toward CRC-B8 without claiming it: step 7 treated a blocking thread and an advisory one the
// same, so every advisory finding bought a push and another ai-review round.
describe("#3583: step 7 pushes for a blocking finding and only replies to an advisory one", () => {
  const step7 = (command: string) => structuralCut(command, "7. **Merge pinned:**", { endAnchor: "\n8. " }).replace(/\s+/g, " ");

  test("the rendered step 7 names both cases, and the advisory one says reply, never push", () => {
    const { root, command } = scaffoldConsumer({});
    try {
      const s = step7(command);
      expect(s, "the signal that tells them apart").toMatch(/blocking when its thread is tagged `Important` and advisory when it is tagged `Nit`/);
      expect(s, "a red check with no Important thread is replies, not a finding").toMatch(/no `Important` thread is carried replies/);
      expect(s, "the blocking case").toMatch(/A blocking finding: disarm, push the fix, arm again, then reply and resolve/);
      expect(s, "an advisory thread is resolved too, or it holds the merge").toMatch(/advisory finding: reply, then resolve the thread/);
      expect(s, "the advisory case is named").toMatch(/advisory finding/i);
      expect(s, "the advisory case says reply").toMatch(/advisory finding[^.]*reply/i);
      expect(s, "the advisory case says never push for it").toMatch(/never push (only )?for (an advisory|it)/i);
      for (const word of ["Fixed", "Intentional", "Wrong", "Unimportant"]) expect(s, word).toContain(`**${word}**`);
      expect(s, "a follow-up in the PR body is the other way to answer").toContain("## Follow-ups");
      expect(s, "today's undifferentiated sentence").not.toMatch(/review thread blocks the merge:\s+push the fix/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("step 8's held-by-review remedy pushes only for a blocking thread (#3583 review)", () => {
    const installed = readFileSync(join(ROOT, WORK_LOOP_COMMAND_PATH), "utf-8");
    const s8 = structuralCut(installed, "8. **Wait for it:**", { endAnchor: "\n9. " }).replace(/\s+/g, " ");
    expect(s8).toMatch(/open and blocking, disarm with `gh pr merge <PR> --disable-auto`, push the fix/);
    expect(s8).toMatch(/advisory, reply and resolve it without a push/);
    expect(s8).not.toMatch(/if one is open, push the fix/);
  });

  test("this repository's installed copy carries the same step 7", () => {
    const installed = readFileSync(join(ROOT, WORK_LOOP_COMMAND_PATH), "utf-8");
    expect(step7(installed)).toMatch(/advisory finding[^.]*reply/i);
  });
});

// #4546, serves no criterion: GitHub keeps auto-merge armed across a push and `--match-head-commit` is
// read only when the merge is armed, so an arming pinned to the old head can merge a new head that
// verify-merge-ref never checked. Every push point in steps 7 and 8 disarms first.
describe("#4546: every push to a pull request with an armed merge disarms it first", () => {
  const DISARM = "gh pr merge <PR> --disable-auto";
  const cut = (command: string, anchor: string, end: string) =>
    structuralCut(command, anchor, { endAnchor: end }).replace(/\s+/g, " ");
  const step7 = (c: string) => cut(c, "7. **Merge pinned:**", "\n8. ");
  const step8 = (c: string) => cut(c, "8. **Wait for it:**", "\n9. ");
  const rendered = (): string => {
    const { root, command } = scaffoldConsumer({});
    rmSync(root, { recursive: true, force: true });
    return command;
  };
  const installed = () => readFileSync(join(ROOT, WORK_LOOP_COMMAND_PATH), "utf-8");

  for (const [name, get] of [["rendered consumer copy", rendered], ["this repository's installed copy", installed]] as const) {
    describe(name, () => {
      test("step 7 names the disarm, why, and the re-pin from the top of the step", () => {
        const s = step7(get());
        expect(s).toContain(DISARM);
        expect(s, "the disarm is tied to a push").toMatch(/Before any push to a pull request whose merge is armed, disarm it: `gh pr merge <PR> --disable-auto`/);
        expect(s, "the old arming is the hazard").toMatch(/`--match-head-commit` is read only when the merge is armed/);
        expect(s, "after the push the pin is redone on the new head").toMatch(/pin again from the top of this step: `[^`]*verify-merge-ref --pr <PR>` on the new head, then arm with that head/);
      });
      test("the blocking-finding push point disarms first", () => {
        expect(step7(get())).toMatch(/A blocking finding: disarm, push the fix, arm again, then reply and resolve/);
      });
      test("step 8's red push point disarms first", () => {
        expect(step8(get())).toMatch(/\(a required check failed: fix it, disarm with `gh pr merge <PR> --disable-auto`, push, and pin again from step 7/);
      });
      test("step 8's held-by-review push point disarms first", () => {
        expect(step8(get())).toMatch(/open and blocking, disarm with `gh pr merge <PR> --disable-auto`, push the fix, arm again from step 7/);
      });
    });
  }
});

// #4179: the merge step said `--squash` for every pull request. A consumer's release PR whose tag
// sits on a branch commit must merge with `--merge`, or the tagged commit is on no path to main.
describe("#4179: step 7 squashes an ordinary pull request and merges a release PR the way its guide says", () => {
  const step7 = (command: string) => structuralCut(command, "7. **Merge pinned:**", { endAnchor: "\n8. " }).replace(/\s+/g, " ");
  const check = (s: string) => {
    expect(s, "an ordinary pull request squashes").toMatch(/gh pr merge <PR> --squash --auto --match-head-commit <sha>/);
    expect(s, "a release PR merges with --merge").toMatch(/release PR .*?gh pr merge <PR> --merge --match-head-commit/);
    expect(s, "the release guide decides").toMatch(/release guide/);
    expect(s, "the tag on a branch commit is the case").toMatch(/tag sits on the release branch's commit/);
    expect(s, "the reason: a squash leaves that commit off main").toMatch(/squash leaves that commit off main/);
    expect(s, "the release merge is by hand, pinned, never --auto").toMatch(/--merge --match-head-commit <sha>/);
    expect(s, "no --merge --auto: ai-review-override refuses it").not.toMatch(/--merge --auto/);
    expect(s, "the guide may say --squash, as for a final").toMatch(/where the guide says `--squash`/);
    expect(s, "the pin is the by-hand reading").toMatch(/verify-merge-ref --pr <PR> --by-hand/);
  };

  test("the consumer's rendered step 7 carries both cases", () => {
    const { root, command } = scaffoldConsumer({});
    try {
      check(step7(command));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("this repository's installed copy carries both cases", () => {
    check(step7(readFileSync(join(ROOT, WORK_LOOP_COMMAND_PATH), "utf-8")));
  });
});

// Once a pull request is open, a merge of main into its branch is a push: it starts another Full
// suite and waits for CI again. Step 7 says nobody does it before the merge turn's update-branch,
// bar two cases, and the rule binds whoever updates the branch.
describe("step 7: no merge of main into an open pull request's branch before the merge turn", () => {
  const step7 = (command: string) => structuralCut(command, "7. **Merge pinned:**", { endAnchor: "\n8. " }).replace(/\s+/g, " ");
  const check = (s: string) => {
    expect(s, "the rule: nobody merges main into an open PR's branch").toMatch(/nobody merges (the base branch|main|origin\/main) into/i);
    expect(s, "until the merge turn's update-branch").toMatch(/until the merge turn's update-branch/);
    expect(s, "exception one: a conflict, read by merge-tree").toMatch(/git merge-tree --write-tree HEAD origin\/main/);
    expect(s, "merge-tree exit 1 is a conflict").toMatch(/merge-tree --write-tree HEAD origin\/main` exits 1/);
    expect(s, "exception one: or GitHub reads the PR as DIRTY").toMatch(/GitHub reads the PR as DIRTY/);
    expect(s, "exception two: a red required check that main fixes").toMatch(/required check on the head is red, and main carries its fix/);
    expect(s, "it binds whoever updates the branch, the owner's account included").toMatch(/whoever updates the branch, the owner's account included/);
    expect(s, "the scan of consumer templates stays green: no rungate number").not.toMatch(/#\d{2,}|ADR-\d+/);
  };

  test("the consumer's rendered step 7 carries the rule and both exceptions", () => {
    const { root, command } = scaffoldConsumer({});
    try {
      check(step7(command));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("this repository's installed copy carries the same rule", () => {
    check(step7(readFileSync(join(ROOT, WORK_LOOP_COMMAND_PATH), "utf-8")));
  });

  // Step 8's `blocked` reading names a branch behind its base; with step 7's rule the one allowed
  // route is the merge turn's update-branch, so step 8 has to say so.
  const step8Remedy = (command: string) => {
    const s = structuralCut(command, "8. **Wait for it:**", { endAnchor: "\n9. " }).replace(/\s+/g, " ");
    expect(s, "a branch behind its base gets a remedy: disarm, update-branch, pin again").toMatch(
      /a branch behind its base \(disarm the merge, run `gh pr update-branch <PR>`, and pin again from step 7\)/,
    );
  };

  test("step 8's behind-base reading names the remedy, in the consumer copy and this repository's", () => {
    const { root, command } = scaffoldConsumer({});
    try {
      step8Remedy(command);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
    step8Remedy(readFileSync(join(ROOT, WORK_LOOP_COMMAND_PATH), "utf-8"));
  });
});
