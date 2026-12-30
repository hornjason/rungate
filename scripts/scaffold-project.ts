#!/usr/bin/env bun
/**
 * scaffold-project.ts — Bootstrap any project to scaffold conformity.
 *
 * Usage: bun ~/Projects/rungate/scripts/scaffold-project.ts /path/to/project [--fix]
 * Without --fix, scaffold rehearses against a discarded copy and writes nothing to the tree; --fix writes. --board, --hold-labels, --bot and the repository-setting flags write to GitHub and the config only with --fix; an audit refuses them.
 *
 * Orchestrator-only: calls scanner, passes data to generators, writes output.
 * All logic lives in lib/scaffold/steps.ts and lib/validators/spec-validators.ts.
 */
import { existsSync, lstatSync, readdirSync, statSync } from "fs";
import { basename, join, resolve } from "path";
import { detectProjectType } from "../lib/scanner";
import { reportDocRules, reportScaffoldActions } from "../lib/scaffold/steps";
import { assertScaffoldConfigReadable, runScaffoldWriteSteps, ScaffoldConfigUnreadable } from "../lib/scaffold/write-steps";
import { acknowledgeCommand, applyAiReviewFlag, auditWriteFlagRefusal, applySetupAndBoard, LIVE_SETUP_PROBES, parseSetupFlags, printOwedSteps } from "../lib/scaffold/setup-steps";
import { parseBotFlag } from "../lib/scaffold/setup-bot";
import { parseAiReviewFlags, reviewModelPinNote } from "../lib/scaffold/ai-review-step";
import { tryLoadRungateConfig } from "../lib/config-loader";
import { parseBoardFlags } from "../lib/board-init";
import { scaffoldBoardStep } from "../lib/scaffold/board-step";
import { cloneForRehearsal, discardRehearsal, rehearsalNotice, REHEARSAL_SENTENCE } from "../lib/scaffold/rehearsal";
import type { ProjectType } from "../lib/generators/types";
import { isStepIncluded, parseProfile, STEPS_NOT_MINIMAL, type ScaffoldProfile } from "../lib/scaffold/profiles";

// ── CLI argument parsing ───────────────────────────────────────

const args = process.argv.slice(2);
// ADR-047, SC-2842. `--acknowledge <step>` takes a value, which is not the project path.
const { setup, acknowledge, valueAt } = parseSetupFlags(args);
// ADR-047, SC-2845: `--board new|<id>` takes a value; `--hold-labels` takes one only as `=a,b`.
const boardFlags = parseBoardFlags(args, { audit: !args.includes('--fix') });
const boardValueAts = boardFlags.kind === "on" ? boardFlags.valueAts : [];
const projectPath = args.find((arg, i) => !arg.startsWith('--') && i !== valueAt && i !== parseBotFlag(args, false).valueAt && !boardValueAts.includes(i) && !parseAiReviewFlags(args).valueAts.includes(i)); // SC-2846: `--ai-review` and `--vertex-*` take values too
const typeFlag = args.find(arg => arg.startsWith('--type='))?.split('=')[1] ||
                 (args.indexOf('--type') !== -1 ? args[args.indexOf('--type') + 1] : null);
const fix = args.includes('--fix');
// #216: both default false — re-scaffold is how a consumer takes an UPDATE.
const force = args.includes('--force'), commit = args.includes('--commit');
// #42. Auto-fix is opt-OUT: a re-scaffold that reports a gap it could have
// closed is a worse onboarding than one that closes it. Pruning consumers is
// opt-IN and separate — see `pruneStaleConsumers` for why deleting a config
// entry is not in the same risk class as adding a frontmatter line.
const autoFix = !args.includes('--no-auto-fix');
const pruneConsumers = args.includes('--prune-consumers');
// #449. Orthogonal to --type: that selects WHICH generators run, this selects
// whether the harness-only ones run at all.
const profileFlag = args.find(arg => arg.startsWith('--profile='))?.split('=')[1] ||
                 (args.indexOf('--profile') !== -1 ? args[args.indexOf('--profile') + 1] : null);

if (!projectPath) {
  console.error("Usage: scaffold-project.ts /path/to/project [--type code|content|infra|workflow] [--profile full|minimal] [--fix] [--force] [--commit] [--no-auto-fix] [--prune-consumers] [--setup] [--protect] [--merge-settings] [--require-closing-ref] [--ai-review vertex|oauth|api-key|none [--vertex-project <id> --vertex-provider <path> [--vertex-region <r>] [--vertex-model <m>]]] [--bot <login>] [--acknowledge renovate] [--board new|<project-id>] [--hold-labels[=a,b]]\nWithout --fix, scaffold rehearses against a discarded copy and writes nothing to the tree; --fix writes. --board, --hold-labels, --bot and the repository-setting flags write to GitHub and the config only with --fix; an audit refuses them.");
  process.exit(1);
}
const auditRefusal = auditWriteFlagRefusal(args, fix); // #4066: before anything runs, so a refused audit has applied nothing
if (auditRefusal !== null) { console.error(`ERROR: ${auditRefusal}`); process.exit(1); }
if (boardFlags.kind === "refused") {
  console.error(`ERROR: ${boardFlags.why}`);
  process.exit(1);
}

if (acknowledge !== undefined) {
  // Recorded and done: an acknowledgement is its own act, not part of a scaffold run.
  const r = acknowledgeCommand(projectPath, acknowledge, LIVE_SETUP_PROBES.run);
  (r.ok ? console.log : console.error)(r.message);
  process.exit(r.ok ? 0 : 1);
}

if (!existsSync(projectPath)) {
  console.error(`ERROR: Path does not exist: ${projectPath}`);
  process.exit(1);
}

if (!statSync(projectPath).isDirectory()) {
  console.error(`ERROR: Not a directory: ${projectPath}`);
  process.exit(1);
}

if (typeFlag && !['code', 'content', 'infra', 'workflow'].includes(typeFlag)) {
  console.error(`ERROR: Invalid --type value: ${typeFlag}`);
  console.error(`Valid values: code, content, infra, workflow`);
  process.exit(1);
}

// parseProfile throws rather than defaulting: a typo'd --profile=minimial that
// silently scaffolded the full harness would look like the flag was honoured.
let profile: ScaffoldProfile;
try {
  profile = parseProfile(profileFlag);
} catch (err) {
  console.error(`ERROR: ${(err as Error).message}`);
  process.exit(1);
}

// ── Main ───────────────────────────────────────────────────────

const actions: string[] = [];
// #5271: no manifest on disk (lstat: a dangling link is one) and nothing else but .git there, so write-steps will write one and the empty tree reads code on run 1 as on run 2. A tree that holds files keeps the type it had before (a docs-only tree reads content).
// #5354: .git plus any of the three files GitHub's new-repository form can add (by exact name, as regular files) is as empty as .git alone. Any other entry, another .md file included, keeps today's reading.
const GITHUB_SEED_FILES = new Set(["README.md", "LICENSE", ".gitignore"]);
const willWriteManifest = (() => { try { lstatSync(join(projectPath, "package.json")); return false; } catch { try { return readdirSync(projectPath, { withFileTypes: true }).every(e => e.name === ".git" || (GITHUB_SEED_FILES.has(e.name) && e.isFile())); } catch { return false; } } })();
const projectType: ProjectType = (typeFlag as ProjectType) || detectProjectType(projectPath, { willWriteManifest });
const projectName = basename(resolve(projectPath));

console.log(`Detected project type: ${projectType}`);
console.log(`Project: ${projectName}`);
console.log(`Path: ${projectPath}`);
console.log(`Profile: ${profile}${profile === "minimal" ? ` — not written: ${[...STEPS_NOT_MINIMAL.keys()].join(", ")}` : ""}`);
console.log("---");

// #2520: a config the scaffold cannot read is a refusal with a message, not
// a stack trace. Checked here, on the real project, before either branch: an
// audit runs the steps against a clone it deletes before this catch prints,
// so the refusal raised inside the clone would name a path that is gone.
let aiReview: Awaited<ReturnType<typeof applyAiReviewFlag>> = { lines: [], unmeasured: 0, after: () => {} }; try {
assertScaffoldConfigReadable(projectPath);
aiReview = await applyAiReviewFlag(projectPath, args, { audit: !fix }); // SC-2846: before the write steps, so --fix regenerates ai-review.yml from the ci.vertex this run wrote
if (fix) {
  runScaffoldWriteSteps(projectPath, projectType, actions, { force, commit, profile, autoFix, pruneConsumers }); aiReview.after();
} else {
  // Audit does not PREDICT what --fix would do; it does it, against a clone,
  // and reports what the real steps said (#398). The previous audit branch was
  // four existsSync checks against twenty-five write steps and reported 0
  // changes on a tree --fix rewrote in 28 places.
  //
  // A rehearsal that cannot be set up safely REFUSES rather than falling
  // back to the old guesswork. An audit that reports nothing because it
  // could not look is indistinguishable from an audit that found nothing,
  // and that is the defect, not a lesser version of it.
  let rehearsal;
  try {
    rehearsal = cloneForRehearsal(projectPath);
  } catch (err) {
    console.error(`ERROR: ${(err as Error).message}`);
    process.exit(1);
  }
  try {
    console.log(rehearsalNotice(rehearsal));
    // The rehearsal gets the same flags, so an audit reports what --fix would
    // actually do rather than what it would do with different settings (#398).
    runScaffoldWriteSteps(rehearsal.dir, projectType, actions, { force, commit: false, rehearsing: true, profile, autoFix, pruneConsumers });
  } catch (err) {
    // A config that changed after the check above is refused inside the
    // clone, and the `finally` deletes the clone before the refusal prints,
    // so it is renamed onto the project first (review, PR #2553).
    throw err instanceof ScaffoldConfigUnreadable ? err.relocated(rehearsal.dir, rehearsal.source) : err;
  } finally {
    // #549: a cleanup failure is a sentence, not an exception. The report
    // has already printed by now, and throwing here threw it away.
    const leaked = discardRehearsal(rehearsal);
    if (leaked) console.error(`WARNING: ${leaked}`);
  }
}
} catch (err) {
  if (!(err instanceof ScaffoldConfigUnreadable)) throw err;
  console.error(err.message);
  process.exit(1);
}

// #2274 / SC-1947: the doc-rule scan, report mode only, in both branches.
// Read from the real project in either mode — it writes nothing, so there is
// nothing to rehearse — and after the write steps, so it reads the tree they
// left. Its result never fails the run. Kept OUT of `actions`: the audit
// branch marks every action line "[REHEARSAL — not applied]", and these lines
// are neither rehearsed nor applied by --fix (review, PR #2278).
const docRules: string[] = [];
await reportDocRules(projectPath, docRules);

// ── Report ─────────────────────────────────────────────────────

// A refusal that only prints is one nobody's CI notices (#216).
//
// `!fix` is the mode, read from the same flag the branch above dispatches on
// rather than from a second variable that could disagree with it (#642). The
// notice at the top of the run is not enough on its own: a report line is
// what a grep, a `| tail`, a scrolled terminal and an agent reading the last
// N lines of a tool result each receive, and without this every one of them
// was byte-identical to the line a run that really wrote the file prints.
const refusals = reportScaffoldActions(actions, { rehearsed: !fix });

console.log("\nRules your docs state (read from this tree; reported only, never written by scaffold):");
for (const line of docRules) console.log(`  ${line}`);

// #2926, CRC-B16: a review model pin other than the default is named, with the
// default and how to follow it. Printed, never written: the pin is kept. Read
// from the real project, as the doc rules are. Only on a profile that writes
// the review job (review of #2947): `minimal` writes none, so a note would
// name a job this run did not write, and `ci` is read here only where the
// workflow step has already read it.
if (isStepIncluded("createCiWorkflows", profile)) {
  const modelPinNote = reviewModelPinNote(tryLoadRungateConfig(projectPath)?.ci);
  if (modelPinNote) console.log(`\n${modelPinNote}`);
}

// ADR-047, #3900, #4066, SC-2845: the flags write only under --fix (an audit is refused above); UNMEASURED exits 1. The board (board-init, the one writer of board.id) runs BEFORE the --bot grant, which needs board.id (#5129).
const repoSettingFlags = await applySetupAndBoard(projectPath, args, !fix, { before: aiReview.lines, boardStep: async () => (boardFlags.kind === "on" ? await scaffoldBoardStep(projectPath, boardFlags, !fix) : 0) });
// #2051, SC-2749: what the scaffold cannot do, printed last. `minimal` skips createCiWorkflows, which writes the config the Renovate step reads.
await printOwedSteps(projectPath, setup, isStepIncluded("createCiWorkflows", profile), repoSettingFlags.bot);
if (!fix) console.log(`\n${REHEARSAL_SENTENCE}`); // #3997: the top notice is lost to a `| tail`
if (refusals > 0 || repoSettingFlags.unmeasured > 0 || aiReview.unmeasured > 0 || repoSettingFlags.boardExit !== 0) process.exit(1);

