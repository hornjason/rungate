/**
 * The dry-run command and the ADR template, written by the scaffold — #2048,
 * ADR-014 row 5, SC-2746.
 *
 * Step 2 of the four-step process is "an ADR from `docs/adr/TEMPLATE.md` …
 * `/dry-run` until the owner agrees", and a consumer had neither file: the
 * scaffold created `docs/adr/` empty and installed no `.claude/commands/`.
 * Both are rendered from `templates/process/`, and this repository's copies
 * are the rendered ones.
 *
 * Two differences between a consumer's copy and ours, both in the command:
 *
 * - **The CLI.** `bunx rungate <command>` in a consumer, `bun bin/rungate.ts`
 *   here — the switch `commands-routing.md` already makes.
 * - **What Ready holds now.** This repository reads it with
 *   `scripts/work-status.ts`, which is not a published command; a consumer
 *   reads it with `board-ready --top-up` and no `--write`, which changes
 *   nothing and prints what a top-up would move.
 *
 * #2484, ADR-023 row 5, SC-2791: `/board` is the third. It runs the CLI
 * from the repository it sits in and names no repository, so the one
 * difference between the two renderings is the CLI.
 *
 * #2486, ADR-023 row 8, SC-2794: the work loop is the fourth. Its test
 * step renders from `testRule` (#3512), the producer of AGENTS.md's Rules
 * line, so the loop and the Rules line cannot disagree; given no command it
 * defers to that line (#3285).
 */
import { existsSync, readFileSync } from "fs";
import { join } from "path";
import { DEFAULT_TEST_COMMAND, testRule } from "../test-command";

export const DRY_RUN_COMMAND_PATH = ".claude/commands/dry-run.md";
export const ADR_TEMPLATE_PATH = "docs/adr/TEMPLATE.md";
export const BOARD_COMMAND_PATH = ".claude/commands/board.md";
export const WORK_LOOP_COMMAND_PATH = ".claude/commands/work-loop.md";

/** Where the two sources ship. `templates/` is in `package.json` `files[]`. */
export const PROCESS_TEMPLATES_DIR = join(import.meta.dir, "..", "..", "templates", "process");

// #3883: no token on a command line. The scripts read GITHUB_TOKEN, GH_TOKEN, then
// gh's own login in-process; board-ready takes `BOARD_PROJECT_TOKEN` from the
// environment, which the owner exports (a ProjectsV2 token the lane account lacks).
const READY_NOW = {
  harness: "   - what Ready holds now: `bun scripts/work-status.ts` (START HERE section only)",
  consumer:
    "   - what Ready holds now, and what a top-up would move into it (read-only as written; run as the board owner, " +
    "`gh auth switch`, with `BOARD_PROJECT_TOKEN` exported in your environment): " +
    "`bunx rungate board-ready --repo <owner/name> --project <board id> --actor <your login> --top-up`",
};

/**
 * What a harness work loop with no `agentTestCmd` adds to the test step (#3285,
 * #3995). `census-routing` names rungate's own census tests and does not ship
 * (ADR-023), so a consumer's loop leaves the clause out; this repository's names
 * agent-test, which runs the census line itself.
 */
export const CENSUS_AGAIN_CLAUSE = " (run `bun scripts/census-routing.ts` again now and run the census tests it names too: they follow the diff, and the change adds rows the test-first run did not see)";
export const CENSUS_CLAUSE = ", plus the census tests `bun scripts/census-routing.ts` names for your diff";

/**
 * #3995: when the config names a test command (not `prose:`), it is
 * `scripts/agent-test.ts`, which runs the census line itself, so the two census
 * clauses above would run every routed suite twice. They render only for a
 * harness loop with no such command. Step 5's re-run then reads from a `--base`.
 * The text this returns follows "run the same tests again" and ends the sentence.
 */
export function reviewRerunClause(harness: boolean, agentTestCmd?: string | null): string {
  if (!harness) return ", so the body shows the last run's output";
  if (!hasAgentTestCommand(agentTestCmd)) return `${CENSUS_AGAIN_CLAUSE}, so the body shows the last run's output`;
  const cmd = String(agentTestCmd).replace(/`/g, "");
  return ` as \`${cmd} --base <the commit your last green run measured>\` (it routes the text-dependents of only what changed since that run, and keeps the branch's own census rows, read at the merge base, so a sweep an earlier commit turned red is run again; run no second census line). The pull request body carries both outputs: the full run with its commit, and the re-run with its base, so it says which commits each number covers`;
}

/** The same reading `testRule` makes of `dev.agentTestCmd`: set and not `prose:`. */
function hasAgentTestCommand(agentTestCmd?: string | null): boolean {
  return Boolean(agentTestCmd) && !agentTestCmd!.startsWith("prose:");
}


/** A rendered process file, or why it could not be. */
export type ProcessFile = { path: string; content: string } | { path: string; content: null; why: string };

function source(name: string, dir: string): string | null {
  const p = join(dir, name);
  return existsSync(p) ? readFileSync(p, "utf-8") : null;
}

/** Every process file, rendered for this repository (`harness`) or a consumer. */
export function processFiles(harness: boolean, dir: string = PROCESS_TEMPLATES_DIR, testCmd: string = DEFAULT_TEST_COMMAND, agentTestCmd?: string | null): ProcessFile[] {
  // #3512: step 4 renders from `testRule`, the producer of AGENTS.md's Rules
  // line. A caller with no command gets the default one, as generateAgentsMd does.
  const { loopRun: testRun, loopNote: testNote } = testRule(testCmd, agentTestCmd);
  const missing = (path: string, name: string): ProcessFile => ({
    path,
    content: null,
    why: `templates/process/${name} is missing from this rungate installation`,
  });
  const command = source("dry-run.md", dir);
  const template = source("adr-template.md", dir);
  const board = source("board.md", dir);
  const workLoop = source("work-loop.md", dir);
  const cli = harness ? "bun bin/rungate.ts" : "bunx rungate";
  const censusLoop = harness && !hasAgentTestCommand(agentTestCmd);
  return [
    command === null
      ? missing(DRY_RUN_COMMAND_PATH, "dry-run.md")
      : {
          path: DRY_RUN_COMMAND_PATH,
          content: command
            .replaceAll("{{CLI}}", cli)
            .replace("{{READY_NOW}}", harness ? READY_NOW.harness : READY_NOW.consumer),
        },
    template === null ? missing(ADR_TEMPLATE_PATH, "adr-template.md") : { path: ADR_TEMPLATE_PATH, content: template },
    board === null
      ? missing(BOARD_COMMAND_PATH, "board.md")
      : { path: BOARD_COMMAND_PATH, content: board.replaceAll("{{CLI}}", cli) },
    workLoop === null
      ? missing(WORK_LOOP_COMMAND_PATH, "work-loop.md")
      : { path: WORK_LOOP_COMMAND_PATH, content: workLoop.replaceAll("{{CLI}}", cli).replaceAll("{{TEST_RUN}}", () => testRun).replaceAll("{{TEST_NOTE}}", () => testNote).replaceAll("{{CENSUS}}", censusLoop ? CENSUS_CLAUSE : "").replaceAll("{{CENSUS_AGAIN}}", censusLoop ? CENSUS_AGAIN_CLAUSE : "").replaceAll("{{REVIEW_RERUN}}", () => reviewRerunClause(harness, agentTestCmd)) },
  ];
}
