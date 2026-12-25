/**
 * What `rungate <command>` dispatches to (#363).
 *
 * Data, not a switch in the bin, because three separate things have to agree
 * and only one of them is code:
 *
 *   1. `bin/rungate.ts` can run the command
 *   2. `package.json`'s `files` ships the script it runs
 *   3. the AGENTS.md generator publishes the command to every consumer
 *
 * Before this existed they did not agree, and the disagreement was invisible
 * from every direction. `AGENTS.md` published `bunx rungate create-spec`;
 * `package.json` declared no `bin`, so the command could not run at all; and
 * `scripts/create-spec.ts` was not in `files`, so even a correct `bin` would
 * have shipped a dispatcher pointing at a script the consumer never received.
 * Three defects, each hiding behind the next.
 *
 * An agent reading `AGENTS.md` ran the command and it failed. An agent
 * reading `package.json` saw no `bin`, concluded rungate had no CLI and was
 * not distributable, and recommended hand-scaffolding a project. Both
 * readings of the repo were wrong, which is the state a single source fixes.
 *
 * ## A command script is run as an ENTRY MODULE, not imported
 *
 * This section used to read: "None of them guards on `import.meta.main`
 * … Adding an `import.meta.main` guard to any of them would silently turn its
 * subcommand into a no-op, so `test/cli-contract.test.ts` runs every command
 * for real." The hazard was named exactly. Both mitigations were false.
 *
 * Three scripts acquired the guard — and `import.meta.main` is FALSE for a
 * dynamically imported module, so `await import(script)` loaded them, ran
 * nothing, and exited 0. Measured on `3da782dc`, dispatcher against the same
 * script run directly, in bytes of output:
 *
 *   audit-specs          0  vs  2092     silent
 *   sync-spec-tests      0  vs  1254     silent
 *   extract-constraints  0  vs    57     silent
 *   ai-review-findings 270  vs   270     reached — see below
 *
 * Three of ten commands reported success having done nothing. The second
 * mitigation is why nobody saw it: `test/cli-contract.test.ts` ran ONE
 * command for real, `create-sc --list`, and its comment names this defect in
 * as many words. One member of the population was enough to hold the
 * assertion up while the other nine went unmeasured — the battery varied the
 * dispatcher and held the COMMAND fixed, and the defect was on that axis
 * (`.claude/rules/checks-must-be-able-to-fail.md`, seventh shape).
 *
 * `scripts/ai-review-findings.ts` is the one that still worked, and it is the
 * prior art rather than the exception: #675 hit this, documented the
 * mechanism in its docblock, and worked around it by calling `main`
 * unconditionally from a wrapper. That fixed one command and left the
 * dispatcher as it was.
 *
 * So the fix is here, in the one place that decides how a command is invoked,
 * rather than three more wrappers — a per-script workaround is three more
 * places to forget, and the forgetting reads as the command succeeding.
 * `runCommandScript` spawns the script with the running bun binary, which
 * makes it the entry module and `import.meta.main` true, exactly as
 * `bun scripts/audit-specs.ts` already was. A guard is now the normal thing
 * for a script to have, instead of a trap.
 */
import { spawnSync } from "child_process";

import { fencedBlocks } from "./markdown-fence";

export interface CliCommand {
  /** The script this runs, relative to the package root. Must be in `files`. */
  script: string;
  /** One line for `rungate --help`. */
  summary: string;
  /** Shown under the summary; the form a consumer types. */
  usage: string;
  /**
   * The script defaults its project root to its OWN location, so the
   * dispatcher must pass `--project-root <cwd>` or the command writes into
   * the installed package.
   *
   * `scripts/create-spec.ts` ends with
   * `const root = projectRoot ?? join(import.meta.dir, "..")`, which is
   * correct for `bun scripts/create-spec.ts` inside this repo and wrong for
   * every consumer: `bunx rungate create-spec "Title"` would write
   * `node_modules/rungate/specs/TITLE-SPEC.md` and print `Created
   * specs/TITLE-SPEC.md`, so the command reports success and the consumer's
   * project is untouched. That is the #363 defect one layer in — the
   * documented interface existing and doing the wrong thing.
   *
   * Flagged per-command rather than passed to everything, because a script
   * that does not accept the flag would take it as a positional argument.
   */
  projectRootFlag?: true;
}

/**
 * The status `bin/rungate.ts` exits with for a name this registry does not
 * have (#2676). Every refusal a command makes exits 1, and an install missing
 * a command's script or a dependency exits `INCOMPLETE_INSTALL_EXIT`, so a
 * generated workflow could tell "this package has no such command" from
 * either only by matching the sentence. 64 is `EX_USAGE` in `sysexits.h`:
 * the command was used incorrectly. Not 2, which commands exit for their OWN
 * bad arguments: an older version that has a command but not a flag must not
 * read the same as one with no such command. Declared beside the registry it
 * describes.
 */
export const UNKNOWN_COMMAND_EXIT = 64;

export const CLI_COMMANDS: Record<string, CliCommand> = {
  scaffold: {
    script: "scripts/scaffold-project.ts",
    summary: "Generate or refresh a project's agent files, rules and conformity suite. Without --fix, scaffold rehearses against a discarded copy and writes nothing to the tree; --fix writes. --board, --hold-labels, --bot and the repository-setting flags write to GitHub and the config only with --fix; an audit refuses them.",
    usage: "rungate scaffold <path> [--type code|workflow] [--fix] [--force] [--commit] [--no-auto-fix] [--prune-consumers]",
  },
  // #4292: `createGitHooks` alone. A clone carries no `.git/hooks`, and a full
  // scaffold run was the only way to get them. `projectRootFlag` is load-bearing:
  // the hooks are written under the consumer's `.git`, not rungate's.
  "install-hooks": {
    script: "scripts/install-hooks.ts",
    summary: "Install only the generated git hooks (pre-commit, pre-push) into this checkout, keeping any hand-written hook",
    usage: "rungate install-hooks [--project-root <dir>]   (prints CREATED, UPDATED or SKIP per hook; exit 1 when there is no .git/hooks folder)",
    projectRootFlag: true,
  },
  "create-spec": {
    script: "scripts/create-spec.ts",
    summary: "Create a spec file with the required frontmatter",
    usage: 'rungate create-spec "Title" ["what it governs"] [--sc "statement"]',
    projectRootFlag: true,
  },
  "create-success": {
    script: "scripts/create-success.ts",
    summary: "Seed SUCCESS.md — what this project is for, and the claims that prove it",
    usage: "rungate create-success [--owner <name>] [--force] [--thing <s> --not <s> --claim <s> --fails <s> --measure <s>] [--add-claim <file>]",
    projectRootFlag: true,
  },
  // #2606 / ADR-024 decision 7: the consumer-side audit. It drafts upstream
  // reports and never files one, so it needs no repository argument.
  "prompt-audit": {
    script: "scripts/prompt-audit.ts",
    summary: "Lint what this project's agents load; draft rungate's findings as upstream reports",
    usage: "rungate prompt-audit [--out <dir>] [--user]",
    projectRootFlag: true,
  },
  // #2922, ADR-030: `projectRootFlag` is load-bearing, as on `sync-sc-status`.
  // Without it a consumer's id came from rungate's packaged specs and
  // reservation store, and a deferred spec moved rungate's bank.
  "create-sc": {
    script: "scripts/create-sc.ts",
    summary: "Write a success-criterion line from a registered pattern, or a behavioural one as stated",
    usage: "rungate create-sc (--pattern <name> --params '<json>' | --behavioral <sentence>) [--spec <file>] [--owner <name>] [--project-root <dir>]",
    projectRootFlag: true,
  },
  "convert-spec": {
    script: "scripts/convert-spec.ts",
    summary: "Convert an existing document into a testable spec",
    usage: 'rungate convert-spec <file> [--dry-run] [--title "..."] [--governs "..."]',
    projectRootFlag: true,
  },
  "audit-specs": {
    script: "scripts/audit-specs.ts",
    summary: "Report which success criteria are matched, unmatched or uncovered",
    usage: "rungate audit-specs",
  },
  // #2360: a consumer ticks its own criteria from its own test claims. The
  // script was in `files[]` and reachable from nothing, and it read
  // `join(import.meta.dir, "..")` — run from node_modules it ticked nothing
  // of the consumer's and reported on rungate's specs. `projectRootFlag` is
  // load-bearing, as on `audit-spec-evidence`.
  "sync-sc-status": {
    script: "scripts/sync-sc-status.ts",
    summary: "Tick each criterion a passing test claims, in this project's specs",
    usage: "rungate sync-sc-status [--dry-run] [--report] [--only <SC-id,…>] [--project-root <dir>]",
    projectRootFlag: true,
  },
  // #4128: a red test shard names its failing cases from its own JUnit report.
  // Reads one file, so no `projectRootFlag`.
  "junit-failures": {
    script: "scripts/junit-failures.ts",
    summary: "Name the failing cases of a test shard from its JUnit report",
    usage: "rungate junit-failures <report> [--annotate] [--summary-file <path>]   (a reading always exits 0, UNMEASURED naming why; a bad command line exits 2)",
  },
  // Registered because `create-spec` SHIPS and stamps every generated spec
  // with `evidence: required`, and this is the only thing that enforces that
  // key (#1639). Without the entry the published package emitted a document
  // declaring itself gated and carried no gate — half of a generator/checker
  // pair, which is the shape the `create-spec` note above records this
  // registry already having been built for once.
  //
  // Raised by the required reviewer on EVERY round of #1639, rounds 1 through
  // 5, and answered on none of them: its finding anchors `package.json`,
  // which is not in that pull request's diff, so `ai-review-threads` could
  // not create the thread (422, "path could not be resolved") and the job
  // failed with a message naming the posting failure rather than the finding.
  // A finding on a file outside the diff is invisible to anyone reading
  // review threads. Read the ledger.
  //
  // `projectRootFlag` is load-bearing: the script defaults its root to its
  // own location, so without the flag `bunx rungate audit-spec-evidence`
  // would walk `node_modules/rungate/specs/` and report RUNGATE's compliance
  // as the consumer's — a pass about a tree it never opened.
  "audit-spec-evidence": {
    script: "scripts/audit-spec-evidence.ts",
    summary: "Refuse a ticked criterion that does not name what proved it",
    usage: "rungate audit-spec-evidence [--json] [--record-fingerprints]",
    projectRootFlag: true,
  },
  // Step 2 of `docs/adr/ADR-003-spec-to-tracker-mapping.md`, which was eight
  // `gh` commands typed by hand before this existed (#1647). Registered
  // rather than left a script because the whole point is that a CONSUMER can
  // turn their own spec into their own milestones — the derivation is not
  // about this repository's phases, and a script in `scripts/` reaches
  // nobody who installed the package.
  //
  // `projectRootFlag` is load-bearing for the same reason it is on
  // `audit-spec-evidence`: the spec path is resolved against the root, so
  // without the flag `bunx rungate plan-spec specs/X.md` would read
  // `node_modules/rungate/specs/X.md` and derive RUNGATE's phases into the
  // consumer's repository.
  "plan-spec": {
    script: "scripts/plan-spec.ts",
    summary: "Derive a repo's milestones from each criterion's placement line",
    usage: "rungate plan-spec <spec.md> --repo <owner/name> --prefix <name> [--rename-from <old name>] [--write] [--json] | <spec.md> --placement | <spec.md> --convert-placement [--write] | <spec.md> --activate --prefix <name> [--write]",
    projectRootFlag: true,
  },
  // Registered after two hours of building a weaker version of it beside it
  // (#1647). This script has produced the full criterion-to-issue-to-PR-to-
  // test matrix since it was written, and was reachable from nothing: not a
  // command, not in `files[]`, not in CI, named in no always-loaded document.
  // `rungate plan-spec`'s coverage column was written in ignorance of it and
  // duplicated its matcher. An unregistered tool is indistinguishable from an
  // absent one, which is the whole of #1309 and is why that registry exists.
  //
  // `projectRootFlag`, and the script REFUSES a `--project-root` without a
  // `--spec`: its default spec is rungate's own convergence document.
  "criterion-inventory": {
    script: "scripts/criterion-inventory.ts",
    summary: "Trace every criterion to the tests, issues and pull requests that name it",
    usage: "rungate criterion-inventory --spec <path> [--snapshot <cache-dir>] [--repo <owner/name>] [--json] [--markdown]",
    projectRootFlag: true,
  },
  // Step 3 of ADR-003 made VISIBLE (#1647). The issue body declares which
  // criteria the work serves and the board renders fields, not bodies, so the
  // declaration was invisible without opening every issue in turn. This
  // derives a text column from the bodies and writes it.
  //
  // The direction is load-bearing and stated in `lib/board-mirror.ts`: the
  // body is the source, the column is a mirror. A project custom field cannot
  // be read through `gh` at all, so nothing an agent acts on may live there.
  //
  // `projectRootFlag` for the same reason as its neighbours — the spec path
  // resolves against the root, and without it a consumer would mirror
  // RUNGATE's criteria onto their own board.
  // `--spec` is BRACKETED, and that is load-bearing rather than cosmetic.
  // Spelling it as required tells a reader to narrow the sweep to one spec,
  // which blanks the cell of every issue serving any other spec — SC-2610,
  // the defect the flag was made optional to fix. This registry is a second
  // place that documents the same contract as `USAGE` in
  // `scripts/board-mirror.ts`, so `test/board-mirror.test.ts` asserts the two
  // agree: the AI review of #1679 raised this stale string on ten rounds
  // running and each round found it unswept, because a fix applied to the
  // script never reached the sibling that describes it.
  "board-mirror": {
    script: "scripts/board-mirror.ts",
    summary: "Show every spec's criteria, and what is ready to pick up, on the project board",
    usage:
      "rungate board-mirror --project <node-id> [--spec <spec.md>] [--field <name>] [--write] [--ready] [--json]",
    projectRootFlag: true,
  },
  // Item B5 of the ladder in `project-state.json`, and the plan's terminal
  // condition: the overall goal's verify command is this one with no
  // arguments. Five of Stage B's six items are each one of its readings, so
  // it is also the command most likely to be made vacuous — a skeleton
  // exiting 0 would turn the whole plan green at once.
  //
  // It therefore refuses in three states rather than two. `unmeasured` is
  // not `met`: with no `--snapshot` nothing has been read, and a board
  // nobody could read has not passed. `test/board-conformance.test.ts`
  // proves each refusal against a mutant with the exit constant zeroed.
  //
  // No `projectRootFlag`: it takes an explicit `--snapshot` path and reads
  // nothing relative to a root, so adding the flag would hand the script an
  // argument it would read as a positional.
  "board-conformance": {
    script: "scripts/board-conformance.ts",
    summary: "Whether the board says what the spec says, reading by reading",
    usage: "rungate board-conformance [--reading <name>] [--snapshot <path>] [--list-readings]",
  },
  // Step 4 of ADR-003, in reverse. The issue template's own footer says a
  // GitHub issue form cannot set a milestone or a dependency; this does both
  // from a plan somebody approved. `--repair` fixes issues that already
  // exist.
  //
  // `projectRootFlag` because the plan path resolves against the root.
  "plan-issues": {
    script: "scripts/plan-issues.ts",
    summary:
      "Apply an approved issue plan: --decompose files issues, --repair links and demotes them",
    usage:
      "rungate plan-issues ((--repair | --decompose) <plan.md> | --place [--issue <N>]) --repo <owner/name> [--dry-run | --write] [--json]",
    projectRootFlag: true,
  },
  // ADR-020 Decision 1 (SC-2782): every open `from-consumer` issue with no
  // verdict marker gets exactly one, from `lib/consumer-triage.ts`. Reads the
  // tracker AND the tree (the opted-in specs place an issue), hence the root flag.
  "consumer-triage": {
    script: "scripts/consumer-triage.ts",
    summary: "Give each consumer-filed issue with no verdict exactly one",
    usage: "rungate consumer-triage --repo <owner/name> [--write] [--json]",
    projectRootFlag: true,
  },
  // #2020, published by #2470 so #2467 can scaffold the workflow into
  // consumers: `needs-criterion` on an open issue that names no criterion and
  // does not say it serves none, and off again when it does. Reads the
  // tracker and the working directory's specs, so it takes no root flag.
  "criterion-label": {
    script: "scripts/criterion-label.ts",
    summary: "Label open issues that name no criterion",
    usage: "rungate criterion-label --repo <owner/name> [--issue <n>] [--comment] [--write]",
  },
  // #3117, ADR-031 decision 7: the filing half of the weekly dependency read.
  // Reads the tracker and a candidates file; takes no root flag.
  "adoption-issues": {
    script: "scripts/adoption-issues.ts",
    summary: "File at most three issues a run from a dependency reader's candidates",
    usage: "rungate adoption-issues --repo <owner/name> --candidates <file> [--write]",
  },
  // #2275, onboarding existing specs. Read-only: what each spec holds, its
  // `board:` setting, and a looks-done hint per unticked criterion. It never
  // ticks. Reads the working directory, so it takes no root flag.
  "board-scope": {
    script: "scripts/board-scope.ts",
    summary: "Spec criteria and opt-in, with looks-done hints",
    usage: "rungate board-scope [--spec <path>] [--json]",
  },
  // #2330. The pinned "where we are" view as a command a consumer can run:
  // every family's phases with their open issues and blockers. Reads the
  // working directory and its origin remote, so it takes no root flag.
  board: {
    script: "scripts/status-view.ts",
    summary: "Each phase's open issues and blockers",
    usage: "rungate board [--repo <owner/name>] [--markdown]   (repository defaults to GITHUB_REPOSITORY, then the origin remote)",
  },
  // ADR-023 (#2482): what is being worked, what is Ready, and the plan, read
  // live for the repository the command is run in. No `projectRootFlag`: the
  // script's root already defaults to the working directory.
  "work-status": {
    script: "scripts/work-status.ts",
    summary: "What is being worked, what is Ready next, and the plan, read live",
    usage:
      'rungate work-status [--repo <owner/name>] [--milestone "<name>"|none] [--project-root <dir>]   (repository defaults to GITHUB_REPOSITORY, then the origin remote)',
  },
  // #3055 (the fleet coordinator's ADR-010): the live sessions on this machine,
  // their helpers, and each one's issue, lane, PR and CI. Read-only. It
  // reads `claude agents --json` and ~/.claude, not a project tree, so it
  // takes no root flag. It ships through `files`' `lib/` entry.
  "fleet-view": {
    script: "lib/fleet-view.ts",
    summary: "Every live session, its helpers, and each one's issue, lane, PR and CI",
    usage: "rungate fleet-view [--json]   (at most 40 lines; reads claude agents --json, ~/.claude/teams and GitHub over REST)",
  },
  // ADR-046 Amendment A1 (#5167): prove a `needs: run` criterion by the one
  // `reading:` command its own spec block declares. It runs from main's tip in
  // the working directory (or --project) and takes no command or exit code.
  "run-recorder": {
    script: "scripts/run-recorder.ts",
    summary: "Run a needs-run criterion's declared reading command and record proved-by: run on exit 0",
    usage: "rungate run-recorder --spec <specs/FILE.md> --criterion <ID> [--project <dir>]   (takes no command and no exit code: it reads the `reading:` line from main and runs it itself)",
  },
  // ADR-023 (#2483): the pinned merge and its after-merge check, as the
  // work loop runs them. The working directory's origin is the remote it
  // compares against, so no projectRootFlag.
  "verify-merge-ref": {
    script: "scripts/verify-merge-ref.ts",
    summary: "Print the head to pin a merge to, or confirm after a merge that the work is on main",
    usage: "rungate verify-merge-ref --pr <N> [--after-merge | --by-hand] [--repo <owner/name>] [--remote <name|path>]",
  },
  // Step 8 of the work loop (#3498, Claim 5): one wait over REST that prints
  // one named terminal state. No projectRootFlag: it reads the working
  // directory's origin, as verify-merge-ref does.
  "pr-wait": {
    script: "scripts/pr-wait.ts",
    summary: "Wait on a PR and print one terminal state: merged, red, closed, blocked or held-by-review",
    usage: "rungate pr-wait --pr <N> [--repo <owner/name>] [--max-min <minutes>]",
  },
  // SC-2855, ADR-050: the pin pull request a release needs, opened by the
  // tool. It runs in the consumer's working directory, so no projectRootFlag
  // (the script defaults its root to the cwd and takes --project-root itself).
  upgrade: {
    script: "lib/rungate-upgrade.ts",
    summary: "Set the rungate pin in package.json, bun.lock and a tracked package-lock.json, run that version's scaffold --fix, open one rungate-upgrade pull request and arm squash auto-merge on it",
    usage: "rungate upgrade <version> [--project-root <dir>] [--registry <url>] [--base <branch>] | rungate upgrade --check [--project-root <dir>] [--registry <url>]",
  },
  // Step 5 of ADR-003, as ADR-021 reworded it: the `blocked by` links an
  // accepted ADR's Decomposition declares, never the order of the milestones
  // (SC-2606). AGENTS.md rule 4 — ordering is data, not prose.
  //
  // No `projectRootFlag`: the one tree it reads is docs/adr/, under the
  // working directory or the script's own --project-root.
  "plan-deps": {
    script: "scripts/plan-deps.ts",
    summary: "Write the blocked-by links accepted ADRs declare onto the tracker",
    usage:
      "rungate plan-deps --repo <owner/name> --milestone-prefix <name> [--write] [--json] [--include-closed]",
  },
  // The two scripts ADR-014's process workflows ran and no consumer could
  // (#2044, SC-2742). A consumer has `node_modules/rungate`, not `scripts/`,
  // so `board-ready.yml`, `adr-accepted.yml` and `closing-references.yml`
  // could only be emitted for a consumer once these were commands.
  //
  // No `projectRootFlag` on either: both read their project from
  // `process.cwd()`, which the dispatcher's child inherits, and neither
  // parses `--project-root`, so an appended flag would be ignored at best.
  // `board-ready`'s own `--project-root` is #1968.
  "board-ready": {
    script: "scripts/board-ready.ts",
    summary: "Move work a closed blocker freed, or the backlog's top, into the Ready lane",
    usage:
      "rungate board-ready --repo <owner/name> [--project <node-id>] [--project-root <dir>] [--closed-issue <n>] " +
      "[--top-up] [--moving-issue <n>] [--actor <login>] [--write]   (at least one of --closed-issue, --top-up; " +
      "--project defaults to board.id in the rungate config)",
  },
  // #2507: ships before the generated board-flow.yml that calls it (#2481).
  // The board is --project, else board.id in the working directory's config.
  "board-flow": {
    script: "scripts/board-flow.ts",
    summary: "Move an issue's card to the lane an issue or pull request event decides",
    usage: "rungate board-flow --repo <owner/name> --event <kind> [--project <id>] [--actor <login>] [--write]   (board defaults to board.id)",
  },
  // #2173. For a generated workflow that works in shell (`board-intake.yml`,
  // #2166) and so cannot read the config through the loader itself. No
  // `projectRootFlag`: it reads `process.cwd()`, which the child inherits.
  "board-id": {
    script: "scripts/board-id.ts",
    summary: "Print the board's node id from config",
    usage: "rungate board-id [--project-root <dir>]   (UNMEASURED and exit 2 when the config names no board)",
  },
  // #2503. A consumer test reads this instead of hand-listing the jobs rungate
  // generates; it runs the scaffold's own workflow generator into a scratch dir.
  "owned-jobs": {
    script: "scripts/owned-jobs.ts",
    summary: "Print the workflow jobs the scaffold owns, for this project's config",
    usage: "rungate owned-jobs [--json] [--project-root <dir>]   (UNMEASURED and exit 2 when the config cannot be read)",
  },
  // ADR-023 (#2480): every board command assumes a board somebody made.
  // This makes it, and writes board.id and board.fields. Writes only with
  // --write; the root defaults to the working directory, so no projectRootFlag.
  "board-init": {
    script: "scripts/board-init.ts",
    summary: "Make this repository's project board and write its ids into the config",
    usage: "rungate board-init [--repo <owner/name>] [--owner <login>] [--project-root <dir>] [--write]",
  },
  // #2273, the command half of #1046: a merged PR's CI breakdown. Ships before
  // #1046's generated job-summary step, which calls it through `bunx`. Reads
  // the API only, so no `projectRootFlag`.
  "ci-reading": {
    script: "scripts/ci-reading.ts",
    summary: "Print a merged PR's CI breakdown: time, queue, critical path",
    usage: "rungate ci-reading --pr <N> [--repo <owner/name>] [--format text|markdown]   (a reading always exits 0, UNMEASURED naming why; a bad command line exits 2)",
  },
  // #2877: the specs-changed question of specs-placed.yml's merge-triggered
  // gate (#2862), as a tested command. Reads the API only, so no `projectRootFlag`.
  "specs-changed": {
    script: "scripts/specs-changed.ts",
    summary: "Whether specs/ changed between the last successful specs-placed run and main",
    usage: "rungate specs-changed --last <sha> --main <sha> [--repo <owner/name>]   (prints go, skip or UNMEASURED with a reason, always exit 0; a bad command line exits 2)",
  },
  // #2193 (part 1 of #2183): the board-intake move step as a tested command.
  // `board-intake.yml` switches to it in #2183, once a release carries it.
  "board-intake-move": {
    script: "scripts/board-intake-move.ts",
    summary: "Move a board item to a column, verified in the item and in the board's search index",
    usage: "rungate board-intake-move --project <node-id> --item <item-id> --column <name>   (exit 1 naming the cause on every refusal)",
  },
  // #2100. The prose half of declared work: `board-conformance`'s
  // `declared-work` reading covers criteria and stage items. No
  // `projectRootFlag`: it reads `process.cwd()`, which the child inherits.
  "unaccounted-work": {
    script: "scripts/unaccounted-work.ts",
    summary: "Undone work declared in prose that no open issue covers",
    usage:
      "rungate unaccounted-work [--project-root <dir>] [--repo <owner/name>] [--issues-fixture <file.json>] [--json]   " +
      "(exit 1 when work is unaccounted, 2 when a source could not be read)",
  },
  // #4443: what `rungate-upgrade.yml` runs before and after its re-scaffold, to say
  // which required checks and variables the new version added. No `projectRootFlag`:
  // the root is the first argument.
  "upgrade-owed": {
    script: "scripts/upgrade-owed.ts",
    summary: "What a rungate upgrade asks of the repository settings that the tree before it did not: required checks and variables",
    usage:
      "rungate upgrade-owed snapshot <root> --out <file>   |   rungate upgrade-owed report <root> --before <file> " +
      "--repo <owner/name> --branch <name> --out <file>   (writes the comment only when something is owed; exit 2 on a bad argument)",
  },
  // #2248: the command #2233 (fix-commits on push to main) and #2234
  // (gate-refusals at the end of a ship run) call, per #1126's decision that
  // each intake source runs on its own trigger.
  intake: {
    script: "scripts/intake.ts",
    summary: "Run each intake source and print its reading, MEASURED or UNMEASURED",
    usage:
      "rungate intake [--project-root <dir>] [--source <id>] [--json]   " +
      "(advisory: an unreadable source prints UNMEASURED and exits 0; exit 2 on a bad argument)",
  },
  // #2892, SC-2815: reads the manifest at `--manifest` (default
  // `feature-manifest.json`) in `--project-root`, which defaults to
  // `process.cwd()`, so no `projectRootFlag`. The page is on stdout: no write.
  "feature-map": {
    script: "scripts/feature-map.ts",
    summary: "Render a feature manifest as one self-contained page of overview and drill-down cards",
    usage:
      "rungate feature-map [--manifest <path>] [--project-root <dir>] > feature-map.html   " +
      "(a refused manifest, or a card whose count disagrees with its rows, exits 1 and prints no page; a bad argument exits 2)",
  },
  // #1660: the revert half of CRC-M10's guardrail. Reads `git log`, so no
  // `projectRootFlag`: it reads `process.cwd()`, which the child inherits.
  "revert-rate": {
    script: "scripts/revert-rate.ts",
    summary: "Reverts per merge over a window, beside the git command",
    usage:
      "rungate revert-rate [--since <YYYY-MM-DD|ISO instant>] [--until <YYYY-MM-DD|ISO instant>] [--ref <ref>] [--project-root <dir>] [--tiers] [--json]   " +
      "(a reading always exits 0, UNMEASURED naming why; a bad argument exits 2)",
  },
  // #3231: CRC-M10's two rates over two windows, and whether either rose.
  // Reads `git log`, and the case set at the pinned commit (`git show <sha>:…`),
  // in `--project-root`, which defaults to `process.cwd()` as `revert-rate`'s does.
  "guardrail-rates": {
    script: "scripts/guardrail-rates.ts",
    summary: "Revert and incident rates over a window and the one before it, and whether either rose",
    usage:
      "rungate guardrail-rates [--since <YYYY-MM-DD|ISO instant>] [--until <YYYY-MM-DD|ISO instant>] --ref <ref> [--project-root <dir>] [--json]   " +
      "(a reading always exits 0, UNMEASURED naming why; a bad argument, a missing --ref included, exits 2)",
  },
  // Reads a `gh pr view`-shaped payload on stdin, which the dispatcher passes
  // through (`stdio: "inherit"`), or `--fixture` offline.
  "audit-closing-references": {
    script: "scripts/audit-closing-references.ts",
    summary: "Refuse a PR whose closing reference GitHub ignores, or that closes no issue",
    usage: "<payload> | rungate audit-closing-references --repo <owner/name>  |  " +
      "rungate audit-closing-references --fixture <file.json> --repo <owner/name>  |  " +
      "rungate audit-closing-references --body-file <file> [--base-tree <dir>]",
  },
  // ADR-022 (#2496): a merge made by automation runs no closing keywords, so
  // the issues its pull request declares are closed here. Writes only with
  // --write; the generated workflow that passes it is #2497.
  "close-merged-references": {
    script: "scripts/close-merged-references.ts",
    summary: "Close the issues a pull request merged by automation declares",
    usage:
      "rungate close-merged-references --since <sha> | --since-last-run <workflow.yml> [--repo <owner/name>] [--project-root <dir>] [--write]   |   --fixture <prs.json>",
  },
  "criterion-successor": {
    script: "scripts/criterion-successor.ts",
    summary: "File a successor for each criterion a closed issue leaves owed by nobody",
    usage: "rungate criterion-successor --issue <N> [--repo <owner/name>] [--project-root <dir>] [--write]",
  },
  "sync-spec-tests": {
    script: "scripts/sync-spec-tests.ts",
    summary: "Regenerate the conformity suite from specs",
    usage: "rungate sync-spec-tests",
  },
  "generate-code-map": {
    script: "scripts/generate-code-map.ts",
    summary: "Regenerate CODE-MAP.md from the source tree",
    usage: "rungate generate-code-map",
  },
  "extract-constraints": {
    script: "scripts/extract-constraints.ts",
    summary: "Extract constraints from a project's docs into rules",
    usage: "rungate extract-constraints",
  },
  // The two doors, registered by #1938 and #1939. Both scripts existed and
  // were tested for weeks while being unreachable: `HYGIENE-3` fails a file
  // in `scripts/` with ZERO references and a test counts as a reference, so
  // a script with a test and no registry entry passes every orphan check and
  // can still be run by nobody. The same shape as #675 above, and as #1935.
  //
  // `finding-promotion` is the one that mattered. It decides whether a gap
  // belongs to a criterion (the front door) or to the side door, and while
  // it was unreachable that decision fell to whoever found the gap — a
  // self-classification, which takes the cheaper door every time. Sixteen
  // issues were filed by hand on 2026-11-09 for exactly that reason.
  // `projectRootFlag` is load-bearing here for the #363 reason stated at the
  // top of this file, and registering the command is what made it live: the
  // script resolved `ROOT` from `import.meta.dir`, its own install location.
  // Run as `bunx rungate finding-promotion` from a consumer, that is
  // `node_modules/rungate` — so `--spec specs/MY-SPEC.md` resolved inside the
  // installed package, refused SPEC_ABSENT with the consumer's spec sitting
  // right there, and on a name collision would have appended a criterion
  // into a tree the next install wipes while printing "Appended to …".
  "finding-promotion": {
    script: "scripts/finding-promotion.ts",
    projectRootFlag: true,
    summary: "Turn a review finding naming real work into a spec criterion",
    // TWO modes, and the usage says so because the script has two outcomes.
    // #1940 added `--declines` after this registration was written, so the
    // merged tree had a `required("declines")` the usage did not mention —
    // which is exactly what the usage-vs-required-flags sweep is for. Neither
    // pull request could see it alone; it appeared on the merge ref.
    usage:
      "rungate finding-promotion --issue <N> --spec <path> --outcome <text> --symbol <name> " +
      "--module <path> [--project-root <path>] [--write]  |  " +
      "rungate finding-promotion --issue <N> --declines <why> [--write]",
  },
  "claim-files": {
    script: "scripts/claim-files.ts",
    summary: "Claim the files an issue will change, so parallel agents don't collide",
    usage:
      "rungate claim-files [--check <path>] [--claim <path> --owner <branch> --issue <N>] [--release --owner <branch>] [--list] [--prune]",
  },
  // Registered so the GENERATED ai-review workflow has something to run. The
  // reader has existed and been tested since #631 and nothing executed it:
  // `lib/scaffold/ai-review-step.ts` emitted a warning saying so by name,
  // because a scaffolded consumer has no copy of rungate's sources at a path
  // the workflow could hardcode. This registry is the path (#675).
  //
  // No `projectRootFlag`: the arguments are the findings payload and the
  // changed-path list, both of which live outside the checkout by design
  // (`RUNNER_TEMP`), and appending `--project-root <cwd>` would arrive as a
  // third positional. That absence is now load-bearing twice over — it is
  // also why the changed-path list may safely BE a positional.
  "ai-review-findings": {
    script: "scripts/ai-review-findings.ts",
    summary: "Adjudicate an AI review's findings payload; non-zero on a blocking finding",
    // The second positional is the pull request's changed-path list, one path
    // per line (#1204, #1435). It is OPTIONAL: no generated job supplies it
    // yet, and an absent list reports its own state rather than switching a
    // check off in silence.
    usage:
      "rungate ai-review-findings <path-to-findings.json> [<path-to-changed-files.txt>] | rungate ai-review-findings --replay --repo <owner/name> --pr <n> [--round <k>]",
  },
  // Registered for the same reason `ai-review-findings` is, one workflow
  // over (#1488): the generated `ai-review-unmeasured.yml` runs in a
  // consumer's repository, which has no copy of rungate's sources at any
  // path the workflow could name. This registry is the path.
  //
  // No `projectRootFlag`: every argument is a flag and the script reads no
  // project tree at all — it talks to the GitHub API about a repository it
  // is told the name of, so an appended `--project-root <cwd>` would be
  // refused by `parseArgs` as an unknown argument.
  // Registered for the same reachability reason as the two around it
  // (#1612): the generated `ai-review` job runs in a consumer's repository,
  // which holds no copy of rungate's sources at any path a workflow could
  // name. This registry is that path.
  //
  // SEPARATE from `ai-review-findings` on purpose. That command exits
  // non-zero on a blocking finding — so a poster sharing its entry point
  // could never run on the review that actually found something, which is
  // the only review worth posting.
  //
  // No `projectRootFlag`: the payload lives outside the checkout in
  // `RUNNER_TEMP`, everything else is a flag, and an appended
  // `--project-root <cwd>` would arrive as a second positional, which
  // `parse` refuses by name rather than silently reading as the payload.
  "ai-review-threads": {
    script: "scripts/ai-review-threads.ts",
    summary: "Post an AI review's findings onto the PR's diff as review threads",
    usage:
      "rungate ai-review-threads <path-to-findings.json> --repo <owner/name> " +
      "--pr <n> --commit <sha> [--changed-files <path>]",
  },
  "ai-review-merge-drafts": {
    script: "scripts/ai-review-merge-drafts.ts",
    summary: "Merge an AI review round's drafts into one payload, duplicates removed",
    usage:
      "rungate ai-review-merge-drafts --out <payload.json> " +
      "[--outcome <o> --execution <path> ... --github-output <path>] <draft.json> [<draft.json> ...]",
  },
  "ai-review-fanout": {
    script: "scripts/ai-review-fanout.ts",
    summary: "Run an AI review round's reviewer sessions at once, each in its own copy of the tree",
    usage:
      "rungate ai-review-fanout --tree <dir> --prompt-file <file> --runs <n> --out-dir <dir> " +
      "--scratch <dir> --timeout-seconds <s> [--github-output <file>] -- <reviewer> [args...]",
  },
  // ADR-045 row 1 (#3574): the generated `ai-review-answered.yml` runs in a
  // consumer's repository, which holds no copy of rungate's sources at any
  // path a workflow could name. This registry is that path. No
  // `projectRootFlag`: every argument is a flag and nothing reads the tree.
  "ai-review-answered": {
    script: "scripts/ai-review-answered.ts",
    summary: "Set the answered status from finding threads",
    usage: "rungate ai-review-answered --repo <owner/name> --pr <n> --sha <head> --trigger <reply|review>",
  },
  // #3848: what the `ai-review-answered` status points a shepherd at. Run by a
  // person or a worker against a pull request, never from a workflow, so it
  // needs no `projectRootFlag`: every argument is a flag.
  "ai-review-reply": {
    script: "scripts/ai-review-reply.ts",
    summary: "List the finding threads that owe a reply, or post one reply to one",
    usage:
      "rungate ai-review-reply --repo <owner/name> --pr <n> (--list | --thread <id> " +
      "--word <Fixed|Wrong|Intentional|Unimportant|Noted> --reason <text> [--population <N>,<M> --search <text>]), or " +
      "--thread <id> --word Intentional --split <N> [--key <position|digest>] --reason <text> for a finding a Decisions ruling split into open issue #N " +
      "(--key names which finding of a shared thread it split: use it when --list prints indented choice lines under the thread; " +
      "--population <N>,<M> --search <text> goes with a finding that names a defect at M of N sites, the search being how to count them again; " +
      "a plain Fixed, Wrong, Unimportant or Noted answers the whole thread and takes no --key or --split), or " +
      "--thread <id> --again --word <Fixed|Wrong|Intentional|Unimportant|Noted> --reason <text> for one more reply on a thread that is answered and still open, or " +
      "--resolve <id> to resolve a thread that is answered and still open (a reply that clears its thread resolves it already, #5007)",
  },
  // #4187: run by the generated `ai-review` job in a consumer's repository,
  // through `bunx rungate@<pin>`, when the override label is on a pull request
  // whose review BLOCKED. Every argument is a flag and nothing reads the tree.
  "ai-review-waiver": {
    script: "scripts/ai-review-waiver.ts",
    summary: "Decide whether the override label may waive a blocked AI review",
    usage:
      "rungate ai-review-waiver --repo <owner/name> --pr <n> --head-sha <sha> " +
      "[--payload <findings.json>] [--actors <login>,<login>]",
  },
  "record-ai-review-unmeasured": {
    script: "scripts/record-ai-review-unmeasured.ts",
    summary: "Record which kind of unmeasured each AI-review round was",
    usage:
      "rungate record-ai-review-unmeasured --repo <owner/name> " +
      "[--head-sha <sha> | --pr <n> | --limit <n>] [--write]",
  },
  // #1663: published so that the required reviewer, which runs in a
  // consumer's repository through `bunx rungate@<pin>`, can call it. Its
  // report step does, on both no-payload routes, with `--execution-file`
  // only (#3132). A script outside this registry and `files` does
  // not exist for that caller.
  "read-review-execution": {
    script: "scripts/read-review-execution.ts",
    summary: "Read what an AI review run did — tool calls, reviews posted; refuse on UNMEASURED",
    usage:
      "rungate read-review-execution --execution-file <path> --reviews-before <n> --reviews-after <n> " +
      "--files-read <n> --files-seen <n>   (both review counts are the reviewer's own reviews on the pull " +
      "request, not all reviews; nothing produces the file counts any more, and without them the reading " +
      "is DIFF_SCOPE_UNAVAILABLE; exit 1 on any UNMEASURED reading, naming its reason: EXECUTION_FILE_ABSENT, " +
      "EXECUTION_FILE_UNREADABLE, NO_TOOL_CALLS, NO_REVIEW_POSTED, REVIEW_COUNT_UNAVAILABLE, DIFF_TRUNCATED, " +
      "DIFF_SCOPE_UNAVAILABLE)   [--checkout-root <dir> --changed-files <file> --carry-file <file> " +
      "--conventions-file <path>... --input-dir <dir>... [--scope-json]]   (the scope reading: what the run read, " +
      "path by path, against the changed files, the carried findings' files and the conventions files; a read " +
      "under an --input-dir is neutral, any other read outside the checkout is outside the scope; a scope entry " +
      "that is a directory is dropped; it reads CONFINED, WIDENED with each path, or UNMEASURED naming " +
      "EXECUTION_FILE_ABSENT, EXECUTION_FILE_UNREADABLE, NO_CHANGED_FILES, CHECKOUT_ROOT_UNUSABLE, " +
      "UNRESOLVED_CALL or NO_READ_IN_SCOPE; --scope-json prints only that reading as one JSON line, takes no " +
      "census and exits 0)",
  },
  // #4196 (slice 2 of #4106): the generated `ai-review` job runs in a consumer's
  // repository, which holds no copy of rungate's sources, so the evidence step
  // reaches the question writer through this registry. `--root` is a flag the
  // script owns, so there is no `projectRootFlag`.
  "same-finding-pairs": {
    script: "scripts/same-finding-pairs.ts",
    summary: "Write the same-finding questions the verifier group votes on, or list the pairs its ballots voted on",
    usage:
      "rungate same-finding-pairs queries --findings <findings.json> --threads <threads.json> --root <checkout> " +
      "--out <queries.json>   |   rungate same-finding-pairs list <ballot-dir>   (an unreadable " +
      "input writes an empty question list and says why)",
  },
};

/** The commands the AGENTS.md generator may publish to a consumer. */
export function publishedCommands(): string[] {
  return Object.keys(CLI_COMMANDS);
}

/** What a dispatched command returned, and what it wrote when captured. */
export interface CommandRun {
  /** The code to exit with. Never `null` — a killed or unspawnable child is non-zero. */
  code: number;
  /** Present only when `capture` was asked for. */
  stdout?: string;
  stderr?: string;
}

/**
 * Run a command's script AS AN ENTRY MODULE, and return the code to exit with.
 *
 * THE single binding for how a subcommand is invoked. The dispatcher calls
 * nothing else, so there is one place to mutate and a test can watch the
 * invocation stop being an entry-module run — see the docblock at the top of
 * this file for the three commands that were silently no-ops when this was
 * `await import(script)`.
 *
 * `process.execPath` rather than the string `"bun"`: the child must be the
 * same runtime the parent is already running under, and a consumer's PATH is
 * not ours to assume.
 *
 * ## Every way this can fail to run is non-zero
 *
 * `spawnSync` reports `status: null` for a child that never produced an exit
 * code — killed by a signal, or never spawned at all. Mapping that to 0 would
 * reinstate the defect this function exists to remove, one layer out: a
 * command that did not run, reporting success.
 *
 * ONE `??`, not a `signal` branch beside it. The first version had both, and
 * the separate branch made `?? 1` unreachable — no input could distinguish it
 * from `?? 0`, so the case asserting "a script that cannot run is a failure"
 * passed under that mutation. It was green because a missing script makes
 * *bun* exit non-zero, which is a real status the `??` never sees
 * (`.claude/rules/checks-must-be-able-to-fail.md`, third shape: an assertion
 * holding for a reason that is not the one claimed). Collapsed to one path,
 * a SIGKILLed child reaches it and the mutation is caught.
 */
export function runCommandScript(
  script: string,
  args: string[],
  opts?: { capture?: boolean },
): CommandRun {
  const r = spawnSync(process.execPath, [script, ...args], {
    stdio: opts?.capture ? "pipe" : "inherit",
    encoding: "utf-8",
  });
  const captured = opts?.capture ? { stdout: r.stdout ?? "", stderr: r.stderr ?? "" } : {};
  // A spawn error is not a verdict the script reached. Say so on stderr —
  // under `stdio: "inherit"` the child wrote nothing and a bare exit code
  // would be the silent failure again, one layer out.
  if (r.error) {
    const why = `rungate: could not run ${script}: ${r.error.message}`;
    if (!opts?.capture) console.error(why);
    return { code: 1, ...captured, ...(opts?.capture ? { stderr: why } : {}) };
  }
  return { code: r.status ?? 1, ...captured };
}

export function helpText(): string {
  const rows = Object.entries(CLI_COMMANDS).map(
    ([name, c]) => `  ${name.padEnd(20)}${c.summary}\n  ${" ".repeat(20)}${c.usage}`,
  );
  return [
    "rungate — ship harness: conformity tests, scaffold, and agent briefs",
    "",
    "Usage: rungate <command> [options]",
    "",
    "Commands:",
    ...rows,
    "",
    "Run a command with no arguments for its own usage where it has one.",
  ].join("\n");
}

/**
 * The routing table for `.claude/rules/commands-routing.md`, generated.
 *
 * #1309 in one function. The scaffold routed specs, docs, key files and
 * managed files and did not route COMMANDS, so a command reached an agent
 * only if somebody had hand-written a row for it in `AGENTS.md`'s Commands
 * table — four of ten, and the four were the four somebody happened to need
 * in 2026-09. Measured over the always-loaded surface on `11a60f67`, seven of
 * the ten were named in no file an agent loads, including `audit-specs`,
 * whose whole job is reporting spec status. An agent spent a day
 * hand-building a tracking mechanism that was already a subcommand.
 *
 * Generated from `CLI_COMMANDS` rather than written, because a hand-list is
 * precisely what failed: the generated table is present and plausible, reads
 * as complete, and nothing in it signals that six more commands exist.
 *
 * ## No usage strings here, deliberately
 *
 * `helpText()` carries them and `--help` prints them. This table is the
 * rule that loads when an agent edits the CLI (#3676: it left the launch
 * surface, which `SURFACE_BUDGET_BYTES` still bounds) — adding ten usage
 * lines would cost ~600 bytes to save one `--help`, and the thing
 * an agent cannot discover by running a command is that the command EXISTS.
 * The summary is what makes `audit-specs` findable by someone thinking "which
 * criteria are covered"; the arguments are one invocation away.
 */
export function commandRoutingTable(): string {
  const rows = Object.entries(CLI_COMMANDS).map(
    ([name, c]) => `| \`${name}\` | ${c.summary} |`,
  );
  return ["| Command | What it does |", "|---------|--------------|", ...rows].join("\n");
}

/**
 * The files whose edit loads `commands-routing.md` (#3676).
 *
 * The rule is 4.9 KB and was in every session's launch surface. What an agent
 * must have BEFORE its first edit is that each command exists, which
 * `commandNamesLine()` carries in AGENTS.md; the summaries load when the agent
 * is working on the CLI, its package pin or the specs the commands read.
 */
export const COMMANDS_RULE_PATHS = ["bin/**", "lib/cli-commands.ts", "package.json", "specs/**"];

/**
 * The Commands-table cell naming every command, for AGENTS.md (#3676).
 *
 * #1309's defect was a command no always-loaded file names. Scoping the rule
 * with the table moves the table out of launch, so this line keeps the names
 * there; `commandRoutingReading` over the launch surface reads this line, so a
 * command added to `CLI_COMMANDS` and not regenerated is still refused.
 */
export function commandNamesLine(): string {
  const names = Object.keys(CLI_COMMANDS).map(n => `\`${n}\``).join(", ");
  return `${names}; each is described in the commands-routing rule, which loads when you edit bin/, lib/cli-commands.ts, package.json or specs/ (--help prints arguments)`;
}

/**
 * Every code span in a markdown document — fenced blocks and inline spans.
 *
 * `commandNamed` searches this slice rather than the whole document, and the
 * slice is the point: `.claude/rules/harness-managed.md` says "a re-scaffold
 * rewrites them" and `AGENTS.md` says "Re-scaffold", and neither of those
 * routes anyone to the `scaffold` command. A command name is a thing you
 * TYPE, so the region where it counts is the region reserved for things you
 * type (`.claude/rules/checks-must-be-able-to-fail.md`, "search the slice,
 * not the document").
 */
export function codeSpans(markdown: string): string {
  // Fenced blocks through `lib/markdown-fence.ts` (#2135). The regex this
  // replaced ignored `~~~` fences and ended a ```` block at its first ```.
  const blocks = fencedBlocks(markdown);
  const fenced = blocks.map(b => markdown.slice(b.start, b.end));
  let withoutFences = markdown;
  for (const b of [...blocks].reverse()) {
    withoutFences = withoutFences.slice(0, b.start) + "\n" + withoutFences.slice(b.end);
  }
  const inline = withoutFences.match(/`[^`\n]+`/g) ?? [];
  return [...fenced, ...inline].join("\n");
}

/**
 * Is `name` typed, as a whole word, anywhere in this document's code spans?
 *
 * `.` is in the boundary class alongside `-` so that `scripts/convert-spec.ts`
 * does not count as routing the `convert-spec` COMMAND. It is the script the
 * command runs, named in the form a consumer cannot use, and treating a path
 * as a routing is how `convert-spec` read as present while `bunx rungate
 * convert-spec` was documented nowhere.
 *
 * The direction this is allowed to be wrong in is toward reporting a command
 * UNROUTED: a routing form nobody thought of costs one generated row, and the
 * other direction is a command that reads as discoverable and is not — which
 * is the whole of #1309.
 */
export function commandNamed(markdown: string, name: string): boolean {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![a-z0-9.-])${escaped}(?![a-z0-9.-])`).test(codeSpans(markdown));
}

/** One always-loaded document, as `measureSurface` reports the population. */
export interface SurfaceDoc {
  file: string;
  text: string;
}

export interface CommandRoutingReading {
  /** UNMEASURED FAILS. An empty search is not a clean one. */
  reading: "MEASURED" | "UNMEASURED";
  unmeasuredReasons: string[];
  /** Registered commands named nowhere in the surface. */
  unrouted: string[];
  filesSearched: number;
  /** Bytes of code span searched. Zero is the instrument, not the answer. */
  spanBytes: number;
}

/**
 * Which registered commands are named nowhere an agent loads.
 *
 * Takes the surface as an argument rather than deriving it, because the
 * population of always-loaded files is already decided once, by
 * `measureSurface` in `scripts/check-instruction-surface.ts`. A second
 * definition here would be two deciders that agree, and the one that matters
 * — whether a `paths:` key has quietly moved a rule out of the launch surface
 * — would be invisible to a check that had its own idea of what loads.
 *
 * The three UNMEASURED states are all ways this returns `[]` while having
 * searched nothing: no documents, no code spans in any of them, or an empty
 * registry. Each of them reads exactly like a tree where every command is
 * routed (`.claude/rules/config-access.md`).
 */
export function commandRoutingReading(surface: SurfaceDoc[]): CommandRoutingReading {
  const reasons: string[] = [];
  const spans = surface.map(d => codeSpans(d.text)).join("\n");
  const spanBytes = Buffer.byteLength(spans, "utf-8");
  const names = publishedCommands();

  if (surface.length === 0) {
    reasons.push("the always-loaded surface came back empty — no documents were searched");
  }
  if (spanBytes === 0) {
    reasons.push(
      `${surface.length} document(s) yielded no code spans at all; a command name is only ` +
        `counted inside one, so every command would read as unrouted for an instrument reason`,
    );
  }
  if (names.length === 0) {
    reasons.push("CLI_COMMANDS is empty — nothing to route, which is not the same as routed");
  }

  return {
    reading: reasons.length > 0 ? "UNMEASURED" : "MEASURED",
    unmeasuredReasons: reasons,
    unrouted: names.filter(n => !surface.some(d => commandNamed(d.text, n))),
    filesSearched: surface.length,
    spanBytes,
  };
}

/**
 * Every `bunx <pkg> <cmd>` invocation in a markdown command table.
 *
 * Used in both directions by `test/cli-contract.test.ts`: a published command
 * must dispatch, and a dispatching command's script must be shipped. Written
 * to find the invocation ANYWHERE in the text rather than only in a table
 * row, because a documented-but-broken command is just as broken in a prose
 * sentence as in a table.
 */
export function bunxInvocations(markdown: string, pkg: string): string[] {
  const pattern = new RegExp(String.raw`\bbunx\s+${pkg}\s+([a-z][a-z0-9-]*)`, "g");
  return [...new Set([...markdown.matchAll(pattern)].map(m => m[1]))];
}
