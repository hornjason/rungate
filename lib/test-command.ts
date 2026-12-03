/**
 * The one test command for a project (#488).
 *
 * The scaffold read `dev.testCmd` in four places and wrote it into
 * everything an agent reads — AGENTS.md's Commands table, the agent briefs,
 * the ship workflow — and then generated a CI workflow that ran `bun test`
 * regardless. `createCiWorkflows` had `harness` in scope and reached for
 * `harness?.ci?.bunVersion`, `?.runner` and `?.branches` four lines above
 * the hardcode.
 *
 * The divergence is silent in both directions. If the consumer's command is
 * a superset, CI is weaker than the gate every agent was told about. If
 * `bun test` does not work in their project at all, CI is red for a reason
 * no config change can fix, because the field that would fix it is not
 * read.
 *
 * ## Why this is a module and not four `||` chains that agree
 *
 * They did not agree. Four sites resolved the same question four ways:
 *
 * | Site | Ladder |
 * |---|---|
 * | `createCiWorkflows` | `"bun test"` |
 * | `generateAgentsMdContent` | `dev.testCmd \|\| "bun test"` |
 * | `scanProject` | `package.json scripts.test \|\| "bun test"` |
 * | `generateAgentBriefs` | `dev.testCmd \|\| scan.testCmd \|\| "bun test"` |
 *
 * So a consumer with a `scripts.test` and no `dev.testCmd` was told one
 * command by AGENTS.md and another by CI, and two sites that happen to
 * agree today are one decider too many — only a mutation of a SHARED
 * binding can show that the agreement is load-bearing rather than
 * coincidental. This is #87's fix for the type check, applied to the step
 * directly below the one #87 collapsed.
 *
 * ## The rungs, and what each one is not
 *
 * 1. **`dev.testCmd` from the rungate config.** The operator said so, in
 *    the field the harness documents for exactly this.
 * 2. **`package.json` `scripts.test`, verbatim.** The value, not `bun run
 *    test`. That is the existing behaviour of `scanProject`, so this rung
 *    is a collapse rather than a new judgement — and `bun run test` would
 *    fire `pretest`/`posttest`, which on this repo means CI running
 *    `sync-sc-status.ts` and writing to the tree.
 * 3. **`bun test`.** Unchanged for every consumer that declares neither.
 *
 * ## What this does NOT cover
 *
 * `workflows/ship.js` resolves `test.command || dev.testCmd || 'bun test'`
 * and cannot import (#69). It is the fifth site and it stays its own, which
 * is a known gap rather than an oversight — the subprocess boundary is how
 * workflows comply with `.claude/rules/config-access.md`.
 */
import { existsSync, readFileSync } from "fs";
import { join } from "path";
import { tryLoadRungateConfig } from "./config-loader";

export type TestCommandSource = "config" | "package-script" | "default";

export interface TestCommandDecision {
  /** The shell command. Never null — every project can run something. */
  command: string;
  source: TestCommandSource;
  /** Why this command and not another. */
  reason: string;
}

export const DEFAULT_TEST_COMMAND = "bun test";

export function testCommandDecision(root: string): TestCommandDecision {
  // Through the loader, never a constructed path to `.claude/rungate*`
  // (`.claude/rules/config-access.md`). It also means both config layouts
  // are honoured — a consumer who followed the documented migration to the
  // directory form is the exact population a monolith-only read loses.
  //
  // It THROWS on a malformed config, deliberately: a corrupt config is
  // never a missing config, and `catch {}` here is the conversion that rule
  // exists to forbid. The one step that does not come through here is the
  // one that WRITES `dev.testCmd`: it calls `inferredTestCommand`, because
  // asking for the value it is about to write is circular — see below. No
  // step sees a corrupt config; the scaffold refuses one first (#2520).
  const config = tryLoadRungateConfig(root) as { dev?: { testCmd?: unknown } } | null;
  const declared = config?.dev?.testCmd;
  if (typeof declared === "string" && declared.trim() !== "") {
    return {
      command: declared,
      source: "config",
      reason: "the project declares `dev.testCmd`, which beats anything inferred",
    };
  }

  return inferredTestCommand(root);
}

/**
 * The command an agent runs before committing, when the project says it is
 * not the full suite: `dev.agentTestCmd`, or null (#2707).
 *
 * Read through the same loader as `testCommandDecision`, and it throws on a
 * malformed config for the same reason. Null means "agents run the full
 * suite", which is what every project without the key has always been told.
 * A blank value is null: a rule naming an empty command tells an agent
 * nothing.
 */
export function agentTestCommand(root: string): string | null {
  const config = tryLoadRungateConfig(root) as { dev?: { agentTestCmd?: unknown } } | null;
  const declared = config?.dev?.agentTestCmd;
  return typeof declared === "string" && declared.trim() !== "" ? declared.trim() : null;
}

/**
 * The same decision with the config rung removed — what this project's test
 * command would be if the config said nothing.
 *
 * Exactly one caller, and it is not a convenience: `generateOrAuditProjectHarness`
 * chooses the value to WRITE into `dev.testCmd`, so asking the loader for
 * `dev.testCmd` first is circular. It was also kept off the throwing loader
 * so a malformed config could reach the step and be repaired; no run ever got
 * that far, and since #2520 the scaffold refuses an unreadable config by name
 * before writing anything, so the circularity is the reason that remains.
 *
 * Split rather than flagged, because a boolean parameter makes the two
 * behaviours one call site's argument rather than two named things, and the
 * shared rungs stay shared either way.
 */
export function inferredTestCommand(root: string): TestCommandDecision {
  const pkgPath = join(root, "package.json");
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, "utf-8"));
      const script = pkg?.scripts?.test;
      if (typeof script === "string" && script.trim() !== "") {
        return {
          command: script,
          source: "package-script",
          reason: "the project declares a `test` script and no `dev.testCmd`",
        };
      }
    } catch {
      // An unreadable package.json is not a reason to lose the test command.
      // The default below needs no package.json at all, and this module's
      // neighbours already shrug at this rather than killing the scaffold.
    }
  }

  return {
    command: DEFAULT_TEST_COMMAND,
    source: "default",
    reason: "the project declares neither `dev.testCmd` nor a `test` script",
  };
}

/**
 * `text` as one inline code span, exactly (CommonMark): fenced by a run of
 * backticks longer than any run inside it, and padded with a space on each
 * side when it starts or ends with a backtick, or starts and ends with a
 * space, since a renderer strips one space from each side of such a span.
 */
export function inlineCode(text: string): string {
  const longest = Math.max(0, ...[...text.matchAll(/`+/g)].map(m => m[0].length));
  const fence = "`".repeat(longest + 1);
  const pad = text.startsWith("`") || text.endsWith("`") || (text.startsWith(" ") && text.endsWith(" ")) ? " " : "";
  return `${fence}${pad}${text}${pad}${fence}`;
}

/** What AGENTS.md's Rules line and the work loop's step 4 say about running tests. */
export interface TestRule {
  /** The AGENTS.md Rules bullet. */
  rulesLine: string;
  /** What step 4 tells an agent to run: the same command the Rules line names. */
  loopRun: string;
  /** What step 4 adds about the suite CI runs. */
  loopNote: string;
}

/**
 * The one producer of the test-command rule (#3512, from #3285/#3467).
 *
 * The rule was written in two places that each ai-review round reworded one
 * of, and the same contradiction came back every time. `generateAgentsMd`
 * renders the Rules line from `rulesLine`; the work loop renders step 4 from
 * `loopRun` and `loopNote`, so both name the same command by construction.
 *
 * `agentTestCmd` is `dev.agentTestCmd` (#2707). A value starting `prose:` is
 * guidance, not a command, and is rendered with no code span (#3154); a bare
 * `prose:` names nothing, so it is unset, like a blank value.
 */
export function testRule(testCmd: string, agentTestCmd?: string | null): TestRule {
  const full = inlineCode(String(testCmd)); // a scan with no testCmd rendered "undefined" before; keep that rather than throw
  const ciRuns = `CI's \`test\` job runs the full suite (${full}) on every pull request`;
  const prose = agentTestCmd?.startsWith("prose:") ? agentTestCmd.slice("prose:".length).trim() : null;
  if (prose) {
    return {
      rulesLine: `- Before you commit, run the tests your change touches: ${prose}. Show real output — no summaries. ${ciRuns}`,
      loopRun: `the tests your change touches: ${prose}`,
      loopNote: `${ciRuns}.`,
    };
  }
  if (agentTestCmd && !agentTestCmd.startsWith("prose:")) {
    const touched = inlineCode(agentTestCmd);
    return {
      rulesLine: `- Before you commit, run the tests your change touches (${touched}) and show real output — no summaries. ${ciRuns}`,
      loopRun: touched,
      loopNote: `${ciRuns}.`,
    };
  }
  return {
    rulesLine: `- Run full test suite (${full}) and show real output — no summaries, no skipped files`,
    loopRun: `the full test suite (${full})`,
    loopNote: "CI runs the same command on every pull request.",
  };
}

/**
 * What step 4 says when no test command was passed (an unreadable config, or a
 * caller with none): it names none and points at the Rules line. Kept beside
 * `testRule` so the loop's test wording has one home (#3512).
 */
export const NO_COMMAND_RULE = {
  loopRun: "the tests your change touches, with the test command in AGENTS.md's Rules section, on that test file",
  loopNote: "Run the tests your change touches, not the whole suite: CI runs the whole suite, and several agents each running it at once overload the machine.",
};
