#!/usr/bin/env bun
/**
 * HookCurrency.hook.ts — reinstall stale installed git hooks, report the rest (#879, #3729)
 *
 * SC-370 (HOOK-ARCHITECTURE-SPEC): Hook SC traceability
 * SC-371 (HOOK-ARCHITECTURE-SPEC): No hook exceeds 150 lines
 *
 * TRIGGER: SessionStart
 *
 * CADENCE, stated rather than implied: once per session. Not PreToolUse. A
 * message an operator sees forty times an hour is a message they stop
 * reading, which is the failure this hook exists to avoid.
 *
 * #874 and #891 taught the check which hooks git runs; neither reached anybody
 * until something ran it, because `.git/hooks/` is untracked and nothing in
 * the repository can say a pre-commit predates a fix. Thin trigger: every
 * decision is `scripts/check-installed-hook-currency.ts`, including the one write: reinstalling a stale managed hook (#3729).
 *
 * ## The second reading: Claude Code hooks, not git hooks (#1216)
 *
 * A hook registration names a DIRECTORY, so nothing can see which commit the
 * bytes it executes are on. Why a startup report, why this hook survives the
 * staleness it reports: `lib/hook-tree-currency.ts`.
 *
 * ## First, the folder sync (#3067) — opt-in, `RUNGATE_FOLDER_SYNC=true`
 *
 * Before both readings, the session's folder and each hook tree are
 * fast-forwarded to origin/main when that is safe, and the report says what
 * changed — `updated <old>..<new> (N commits)` and every merged commit that
 * touched `hooks/`. Tracked edits, a branch other than main, a git operation
 * in progress, a locked or filtered file in the path: reported, never touched.
 * What "safe" means, and why the write calls carry their own overrides:
 * `syncFolderToOriginMain`. The roots come from the census read BEFORE the
 * update, so a tree the update itself registers is synced next session.
 * The reading stays query-only — `test/unit/hook-tree-currency.test.ts` HC-16;
 * the writes are exactly fetch and merge — SY-10.
 */

import { spawnSync } from 'child_process';
import { existsSync, readFileSync, readdirSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';
import { tryLoadRungateConfig } from '../lib/config-loader';
import { repoRootFrom } from '../lib/paths';
import {
  WRITE_TIMEOUT_MS, type RegistrationInput, currencyReportLines, folderSyncEnabled, readRegistrationCurrency,
  registeredHookDirs, spawnGitRunner, statFlagsReader, syncFolderToOriginMain, syncReportLines, syncRoots,
} from '../lib/hook-tree-currency';
import { acquireSyncLock } from '../lib/folder-sync-lock';
import { liveClaimReport } from '../lib/hook-scopes';
import {
  readHookCurrency,
  refreshStaleHooks,
  currencyClass,
  currencyLines,
  defaultGeneratorRoot,
  REFUSAL_PREFIX,
} from '../scripts/check-installed-hook-currency';

/**
 * A SessionStart hook never fails the session. Every exit here is 0 (#879's
 * third criterion), so it never fails on a stale hook: it reinstalls it (#3729) or SAYS so.
 * That is why the refusal CLASS matters more than the exit code: without it,
 * "no pre-commit is installed" and "the pre-commit predates #728" arrive
 * under one label, and the harmless one trains the operator to ignore both.
 */
function report(line: string): void {
  console.log(line);
}

const PROJECT_ROOT = repoRootFrom(process.cwd());
if (!PROJECT_ROOT) {
  // UNMEASURED by name: a session outside a repository has not been asked.
  report('Hook currency UNMEASURED: cwd is not inside a git repository');
  process.exit(0);
}

// A tree the scaffold has never touched has no hooks of ours to be stale.
if (!existsSync(join(PROJECT_ROOT, '.git')) && !existsSync(join(PROJECT_ROOT, '.git/hooks'))) {
  process.exit(0);
}

// `spawnGitRunner`, never an inline spawn: these directories are the
// unsupervised ones, and git executes its own config. See the module.
const git = spawnGitRunner(spawnSync);
const hooksDir = join(PROJECT_ROOT, 'hooks');
/** The census input, read from disk — once for the sync's roots, again after it. */
function registrationInput(): (RegistrationInput & { registry: unknown[] }) | null {
  if (!existsSync(hooksDir)) return null;
  const registry = (tryLoadRungateConfig(PROJECT_ROOT!) as { hooks?: unknown[] } | null)?.hooks ?? [];
  return {
    repoRoot: PROJECT_ROOT!,
    home: homedir(),
    // Named at the call site, not defaulted inside the module — its header says why.
    base: 'origin/main',
    readFile: (p: string) => (existsSync(p) ? readFileSync(p, 'utf-8') : null),
    ownedHooks: readdirSync(hooksDir).filter(n => n.endsWith('.hook.ts')).map(n => n.replace(/\.hook\.ts$/, '')),
    registryCommands: registry.map(h => String((h as { command?: string })?.command ?? h)),
    registry,
    git,
  };
}

// ── First: the folder sync (#3067), before the readings, so they read what is now on disk.
// Opt-in: nothing is fetched or merged unless RUNGATE_FOLDER_SYNC is exactly "true".
try {
  if (folderSyncEnabled(process.env)) {
    const deps = { git, write: spawnGitRunner(spawnSync, WRITE_TIMEOUT_MS), flags: statFlagsReader(spawnSync), lock: acquireSyncLock };
    const before = registrationInput();
    const roots = syncRoots(PROJECT_ROOT, before ? registeredHookDirs(before) : [], git);
    for (const line of syncReportLines(roots.map(r => syncFolderToOriginMain(r, deps)))) report(line);
  }
} catch (e) {
  report(`Folder sync UNMEASURED: ${e instanceof Error ? e.message : String(e)}`);
}

try {
  for (const line of await refreshStaleHooks(PROJECT_ROOT, defaultGeneratorRoot(), process.env.RUNGATE_HOOK_REFRESH_BASE || 'origin/main')) report(line); // #3729, before the read
  const { current, refusals } = await readHookCurrency(PROJECT_ROOT, defaultGeneratorRoot());
  const cls = currencyClass(refusals);
  if (cls === null) {
    // Said out loud: silence is indistinguishable from a hook that did not run.
    report(`Hook currency: ${current.length} installed hook(s) current`);
  } else {
    // No remedy line here: the refusal carries one, composed by the code that
    // knows WHICH fix the installed copy predates.
    report(`${REFUSAL_PREFIX[cls]}: ${currencyLines(refusals)}`);
    if (current.length > 0) report(`  (current: ${current.length} other hook(s))`);
  }
} catch (e) {
  // Swallowing this would make a broken check byte-indistinguishable from a clean tree.
  report(`Hook currency UNMEASURED: ${e instanceof Error ? e.message : String(e)}`);
}

// ── Second reading: how old are the hooks a session actually executes (#1216).
// Its own `try`: one reading throwing must not take the other's with it. The
// census is rebuilt here, after the sync, so a hook the update added is read.
try {
  const input = registrationInput();
  if (input) {
    // #1986 first, and it catches its own failure: a git error below cannot silence it.
    for (const line of liveClaimReport(input)) report(line);
    for (const line of currencyReportLines(readRegistrationCurrency(input))) report(line);
  }
} catch (e) {
  report(`Hook tree currency UNMEASURED: ${e instanceof Error ? e.message : String(e)}`);
}

process.exit(0);
