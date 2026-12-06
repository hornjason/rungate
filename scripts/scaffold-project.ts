#!/usr/bin/env bun
/**
 * scaffold-project.ts — Bootstrap any project to scaffold conformity.
 *
 * Usage: bun ~/Projects/rungate/scripts/scaffold-project.ts /path/to/project
 *
 * Orchestrator-only: calls scanner, passes data to generators, writes output.
 * All logic lives in lib/scaffold/steps.ts and lib/validators/spec-validators.ts.
 */
import { existsSync, statSync } from "fs";
import { basename } from "path";
import { detectProjectType } from "../lib/scanner";
import { reportDocRules, reportScaffoldActions } from "../lib/scaffold/steps";
import { assertScaffoldConfigReadable, runScaffoldWriteSteps, ScaffoldConfigUnreadable } from "../lib/scaffold/write-steps";
import { humanSteps, readHumanSteps, renovateAppStep } from "../lib/scaffold/human-steps";
import { acknowledgeCommand, applyRepoSettingFlags, evaluateSteps, LIVE_SETUP_PROBES, parseSetupFlags, readSetup, setupReport } from "../lib/scaffold/setup-steps";
import { reviewModelPinNote } from "../lib/scaffold/ai-review-step";
import { tryLoadRungateConfig } from "../lib/config-loader";
import { parseBoardFlags } from "../lib/board-init";
import { main as boardInitMain } from "./board-init";
import { cloneForRehearsal, discardRehearsal, rehearsalNotice } from "../lib/scaffold/rehearsal";
import type { ProjectType } from "../lib/generators/types";
import { isStepIncluded, parseProfile, STEPS_NOT_MINIMAL, type ScaffoldProfile } from "../lib/scaffold/profiles";

// ── CLI argument parsing ───────────────────────────────────────

const args = process.argv.slice(2);
// ADR-047, SC-2842. `--acknowledge <step>` takes a value, which is not the project path.
const { setup, acknowledge, valueAt } = parseSetupFlags(args);
// ADR-047, SC-2845: `--board new|<id>` and `--hold-labels a,b` take values too.
const boardFlags = parseBoardFlags(args, { audit: !args.includes('--fix') });
const boardValueAts = boardFlags.kind === "on" ? boardFlags.valueAts : [];
const projectPath = args.find((arg, i) => !arg.startsWith('--') && i !== valueAt && !boardValueAts.includes(i));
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
  console.error("Usage: scaffold-project.ts /path/to/project [--type code|content|infra|workflow] [--profile full|minimal] [--fix] [--force] [--commit] [--no-auto-fix] [--prune-consumers] [--setup] [--merge-settings] [--require-closing-ref] [--acknowledge renovate] [--board new|<project-id>] [--hold-labels[=a,b]]");
  process.exit(1);
}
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
const projectType: ProjectType = (typeFlag as ProjectType) || detectProjectType(projectPath);
const projectName = basename(projectPath);

console.log(`Detected project type: ${projectType}`);
console.log(`Project: ${projectName}`);
console.log(`Path: ${projectPath}`);
console.log(`Profile: ${profile}${profile === "minimal" ? ` — not written: ${[...STEPS_NOT_MINIMAL.keys()].join(", ")}` : ""}`);
console.log("---");

// #2520: a config the scaffold cannot read is a refusal with a message, not
// a stack trace. Checked here, on the real project, before either branch: an
// audit runs the steps against a clone it deletes before this catch prints,
// so the refusal raised inside the clone would name a path that is gone.
try {
assertScaffoldConfigReadable(projectPath);
if (fix) {
  runScaffoldWriteSteps(projectPath, projectType, actions, { force, commit, profile, autoFix, pruneConsumers });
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

// ADR-047, #3900: the flags write to GitHub with or without --fix (an audit says so); UNMEASURED exits 1. The table below only reads.
const repoSettingFlags = await applyRepoSettingFlags(projectPath, args, undefined, !fix);
for (const line of repoSettingFlags.lines) console.log(line);
// ADR-047, SC-2845: the board, its config keys and the labels, through board-init (the one writer of board.id).
let boardExit = 0;
if (boardFlags.kind === "on") {
  console.log("\nBoard:");
  boardExit = await boardInitMain([
    "--project-root", projectPath, "--write", "--keys-and-labels",
    ...(boardFlags.board !== "new" ? ["--board", boardFlags.board] : []),
    ...(boardFlags.holdLabels ? [`--hold-labels=${boardFlags.holdLabels.join(",")}`] : []),
  ]);
}
// #2051, SC-2749: what the scaffold cannot do. Read, never written, and
// printed after the report so it is the last thing a reader sees. Each line is
// one command, or UNMEASURED with why — never "done". It ends with the project
// board's row: board.id, and whether the project token can write it (#2485).
if (setup) {
  // ADR-047, SC-2842: the one table of setup steps replaces the three-step list
  // below, which it subsumes, and ends on one closing line. The table reads only.
  console.log("\nSetup:");
  for (const line of setupReport(evaluateSteps(await readSetup(projectPath)))) console.log(`  ${line}`);
} else {
console.log("\nHuman steps owed on GitHub:");
// #3115, SC-2823: the Renovate App first, so the board's row stays the last line.
const humanReadings = await readHumanSteps(projectPath);
// Only where this run wrote the config: `minimal` skips createCiWorkflows, which writes it.
if (isStepIncluded("createCiWorkflows", profile)) console.log(`  ${renovateAppStep(humanReadings.slug)}`);
for (const line of humanSteps(humanReadings)) console.log(`  ${line}`);
}

if (refusals > 0 || repoSettingFlags.unmeasured > 0 || boardExit !== 0) process.exit(1);
