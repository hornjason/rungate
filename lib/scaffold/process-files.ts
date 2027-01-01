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
import { stampProvenance } from "../rule-provenance";
import { mayInstrumentJunit } from "../test-command-positions";
import { DEFAULT_PROFILE, isStepIncluded, type ScaffoldProfile } from "./profiles";
import { agentTestCommand, DEFAULT_TEST_COMMAND, testCommandDecision, testRule } from "../test-command";

export const DRY_RUN_COMMAND_PATH = ".claude/commands/dry-run.md";
export const ADR_TEMPLATE_PATH = "docs/adr/TEMPLATE.md";
export const BOARD_COMMAND_PATH = ".claude/commands/board.md";
export const WORK_LOOP_COMMAND_PATH = ".claude/commands/work-loop.md";
/** #5132: the card template a consumer's own tracker is filed from; built from the filing gate's deciders (`test/issue-shape.test.ts`). */
export const CARD_TEMPLATE_PATH = ".github/ISSUE_TEMPLATE/card.md";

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

/**
 * #5461 (P-129): what step 8 says about a red `test` check, read from the
 * failing cases CI already kept (`buildJunitFailuresStep`: one `::error`
 * annotation per case on the failed job's check run, and the
 * `rungate-junit-<attempt>` report). It renders only where the CI emits those
 * steps: the profile writes CI and bun's own runner has no reporter of its own,
 * the two conditions `steps.ts` reads. Otherwise it is empty, and step 8 is
 * unchanged. The REST read takes `{owner}/{repo}` from the checkout's own
 * remote, so the line names no repository flag and no token.
 */
export function redTestClause(testCmd: string, profile: ScaffoldProfile): string {
  if (!isStepIncluded("createCiWorkflows", profile) || !mayInstrumentJunit(testCmd)) return "";
  return (
    "; for a red `test` check, read the failing cases CI kept before anything runs again: " +
    "the annotations on the check run of the test job or shard that failed (not the aggregate; in a sharded CI the aggregate `test` carries none of the failing cases): " +
    "`gh api --paginate \"repos/{owner}/{repo}/commits/<head sha>/check-runs\"` lists the head's check runs, and " +
    "`gh api --paginate \"repos/{owner}/{repo}/check-runs/<check run id>/annotations\"` reads one; " +
    "and that job's `rungate-junit-<attempt>` report (a sharded CI names it `rungate-junit-<attempt>-<shard>`; `<run id>` is in the check run's `html_url`: `gh run download <run id> -n <the report's name> -D \"$TMPDIR/rungate-junit-<run id>\"`, a folder outside the checkout), read with `{{CLI}} junit-failures <the file in that folder>`. " +
    "The annotations are capped and say how many more there are, so when they do, the report holds the rest. Then run again only the cases they name. When that reading is UNMEASURED, or names no failing case, the suite died or failed outside a case: read that job's log"
  );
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
export function processFiles(harness: boolean, dir: string = PROCESS_TEMPLATES_DIR, testCmd: string = DEFAULT_TEST_COMMAND, agentTestCmd?: string | null, profile: ScaffoldProfile = DEFAULT_PROFILE): ProcessFile[] {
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
  const card = source("card.md", dir);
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
      : { path: WORK_LOOP_COMMAND_PATH, content: workLoop.replaceAll("{{RED_TEST}}", () => redTestClause(testCmd, profile)).replaceAll("{{CLI}}", cli).replaceAll("{{TEST_RUN}}", () => testRun).replaceAll("{{TEST_NOTE}}", () => testNote).replaceAll("{{CENSUS}}", censusLoop ? CENSUS_CLAUSE : "").replaceAll("{{CENSUS_AGAIN}}", censusLoop ? CENSUS_AGAIN_CLAUSE : "").replaceAll("{{REVIEW_RERUN}}", () => reviewRerunClause(harness, agentTestCmd)) },
    // #5132: a consumer's card form. rungate keeps its own two issue forms, so the harness itself writes none.
    ...(harness ? [] : [card === null ? missing(CARD_TEMPLATE_PATH, "card.md") : { path: CARD_TEMPLATE_PATH, content: card }]),
  ];
}

/** The command that renders a generated copy again (#4721). `scaffold` is in `CLI_COMMANDS`; `--fix` writes. */
export const RERENDER_COMMAND = "bun bin/rungate.ts scaffold . --fix";

/** The template each generated command copy is rendered from, under `templates/process/` (#4721). */
export const COMMAND_TEMPLATES: Record<string, string> = {
  [DRY_RUN_COMMAND_PATH]: "templates/process/dry-run.md",
  [BOARD_COMMAND_PATH]: "templates/process/board.md",
  [WORK_LOOP_COMMAND_PATH]: "templates/process/work-loop.md",
};

/**
 * #4721: why a committed copy of a generated command is not what `processFiles`
 * renders for this repository, stamped, or null when it is. The copy is compared
 * with its `generated-sha` in place, so a stale stamp is a difference too. The
 * message names the copy, its template, the first line that differs and the fix:
 * the scaffold keeps a hand-edited copy as it is, so the copy goes first.
 */
export function renderedCopyProblem(path: string, onDisk: string, root: string): string | null {
  const template = COMMAND_TEMPLATES[path];
  if (!template) return `${path} is not a generated command copy (${Object.keys(COMMAND_TEMPLATES).join(", ")})`;
  const ours = processFiles(true, undefined, testCommandDecision(root).command, agentTestCommand(root)).find(f => f.path === path);
  if (!ours || ours.content === null) return `processFiles renders no ${path}`;
  const rendered = stampProvenance(ours.content);
  if (onDisk === rendered) return null;
  const have = onDisk.split("\n");
  const want = rendered.split("\n");
  let i = 0;
  while (i < have.length && i < want.length && have[i] === want[i]) i++;
  return (
    `${path} is generated from ${template}, and it differs from what the generator writes at line ${i + 1} ` +
    `(the copy has ${JSON.stringify(have[i] ?? "<end of file>")}, the generator writes ${JSON.stringify(want[i] ?? "<end of file>")}). ` +
    `Make the change in ${template}, never in the copy or its generated-sha; then delete ${path} and run \`${RERENDER_COMMAND}\`, ` +
    `which renders it again and stamps its generated-sha. Delete it first: the scaffold leaves a hand-edited copy as it is.`
  );
}
