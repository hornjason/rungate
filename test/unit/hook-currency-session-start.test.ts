import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync, spawnSync } from 'child_process';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { preCommitHookScript } from '../../lib/scaffold/steps';
import { prePushHookScript } from '../../lib/scaffold/pre-push-hook';
import { freshenBase, generatorTreeIsCurrent, hooksDirIsForeign, installHook } from '../../scripts/check-installed-hook-currency';

/**
 * #879 — nothing RAN the installed-hook currency check, so #874's and #891's
 * fixes reached nobody by themselves.
 *
 * `.git/hooks/` is untracked. No position in the repository can see what is
 * installed there, no CI job installs it, and `createGitHooks` only runs on a
 * re-scaffold — so "the generator is fixed" and "the hook on my machine is
 * fixed" are two claims and only the first has ever had evidence. Measured on
 * this repository on 2026-10-21: BOTH installed hooks were stale, the
 * `pre-commit` by five secret-scanner expressions and the `pre-push` by the
 * whole of #728, while every test in the tree was green.
 *
 * This file is about the SessionStart hook that takes the reading. What the
 * reading SAYS is `test/unit/installed-hook-currency.test.ts`'s subject and is
 * deliberately not re-asserted here; the two questions are kept apart so
 * neither can go green on half a repair (#484).
 *
 * Every case drives the real hook file as a subprocess against a planted
 * repository. Nothing here reads this machine's own `.git/hooks`, whose state
 * moves under the suite, and nothing reads `~/.claude/settings.json`, which is
 * machine state no checkout can see — the registration is asserted in the
 * COMMITTED `.claude/settings.json`, which is why the hook is project-scoped
 * (#199: "this cannot be checked" is a claim, and splitting the population by
 * what the repo can see is the usable form of the answer).
 */

const REPO_ROOT = join(import.meta.dir, '..', '..');
const HOOK_SOURCE_PATH = join(REPO_ROOT, 'hooks', 'HookCurrency.hook.ts');
const hookSource = readFileSync(HOOK_SOURCE_PATH, 'utf-8');
/**
 * The hook the cases RUN: the snapshot's copy (#4348). The hook takes its
 * generator from its own location (`defaultGeneratorRoot()`), and refuses a
 * generator whose lib/, scripts/ or package.json has an uncommitted change
 * (`generatorTreeIsCurrent`). Run from the checkout under test, the three
 * #3729 reinstall cases went red on any dirty working tree, which is exactly
 * the state agent-test runs in before a commit.
 */
let HOOK = HOOK_SOURCE_PATH;
/** The clean generator the hook runs from: the working tree's bytes, committed. */
let SNAPSHOT = '';
const settings = JSON.parse(readFileSync(join(REPO_ROOT, '.claude', 'settings.json'), 'utf-8'));
const registry = JSON.parse(
  readFileSync(join(REPO_ROOT, '.claude', 'rungate', 'hooks.json'), 'utf-8'),
);

let FIX = '';
/** What the generator produces for a bare fixture repository, byte for byte. */
let CURRENT = '';

beforeAll(() => {
  FIX = mkdtempSync(join(tmpdir(), 'hook-currency-session-'));
  CURRENT = preCommitHookScript(FIX);

  // The generator snapshot: a committed copy of this working tree's hooks/,
  // lib/, scripts/ and package.json, so the cases exercise the bytes under
  // test (uncommitted edits included) from a generator that is itself clean.
  SNAPSHOT = join(FIX, 'generator-snapshot');
  mkdirSync(SNAPSHOT, { recursive: true });
  for (const entry of ['hooks', 'lib', 'scripts', 'package.json']) {
    cpSync(join(REPO_ROOT, entry), join(SNAPSHOT, entry), { recursive: true });
  }
  symlinkSync(join(REPO_ROOT, 'node_modules'), join(SNAPSHOT, 'node_modules'));
  git(SNAPSHOT, ['init', '-q', '-b', 'main']);
  git(SNAPSHOT, ['config', 'user.email', 't@example.com']);
  git(SNAPSHOT, ['config', 'user.name', 'T']);
  writeFileSync(join(SNAPSHOT, '.git', 'info', 'exclude'), 'node_modules\n');
  git(SNAPSHOT, ['add', '-A']);
  git(SNAPSHOT, ['commit', '-q', '-m', 'snapshot of the working tree']);
  HOOK = join(SNAPSHOT, 'hooks', 'HookCurrency.hook.ts');
}, 60_000);
afterAll(() => {
  if (FIX) rmSync(FIX, { recursive: true, force: true });
});

function git(cwd: string, args: string[]) {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf-8' }).trim();
}

/**
 * A repository whose installed `pre-commit` is exactly `preCommit`, with a
 * CURRENT `pre-push` beside it so each case varies exactly one reading
 * (#585). A fixture missing the second hook would be refused for a reason no
 * case here is asking about.
 */
function repo(name: string, preCommit: string | null): string {
  const dir = join(FIX, name);
  mkdirSync(dir, { recursive: true });
  git(dir, ['init', '-q', '-b', 'main']);
  git(dir, ['config', 'user.email', 't@example.com']);
  git(dir, ['config', 'user.name', 'T']);
  const hooks = join(dir, '.git', 'hooks');
  mkdirSync(hooks, { recursive: true });
  const at = join(hooks, 'pre-commit');
  if (preCommit === null) rmSync(at, { force: true });
  else writeFileSync(at, preCommit, { mode: 0o755 });
  writeFileSync(join(hooks, 'pre-push'), prePushHookScript(), { mode: 0o755 });
  return dir;
}

/** The hook, run the way a session runs it: from inside the project. */
function runHook(cwd: string, env: Record<string, string> = {}) {
  // A session's opt-in to the folder sync (#3067) would run it against every
  // fixture, which has no HEAD commit and prints a line no case asks about.
  const { RUNGATE_FOLDER_SYNC: _optIn, ...inherited } = process.env;
  const r = spawnSync('bun', [HOOK], { cwd, encoding: 'utf-8', env: { ...inherited, ...env } });
  return { code: r.status, out: r.stdout ?? '', err: r.stderr ?? '' };
}

// ── Where it is registered, and how often it fires ───────────────────────

describe('#879: the check runs without anyone remembering it', () => {
  test('AC-1: the hook is registered for SessionStart in the committed settings', () => {
    // The position matters as much as the fact. A machine-scoped registration
    // in ~/.claude/settings.json is invisible to every checkout, which is how
    // five hooks in this tree sat inert for four weeks (#199).
    const events = Object.keys(settings.hooks ?? {});
    const naming = events.filter(e =>
      JSON.stringify(settings.hooks[e]).includes('HookCurrency.hook.ts'),
    );
    expect(naming, 'the hook is registered under no event, so nothing runs it').toContain(
      'SessionStart',
    );

    const entry = (registry.hooks ?? registry).find?.((h: any) => h.name === 'HookCurrency');
    expect(entry, 'HookCurrency has no entry in .claude/rungate/hooks.json').toBeTruthy();
    expect(entry.hookFor).toBe('SessionStart');
    expect(entry.enabled, 'the entry exists but is disabled, which runs nothing').toBe(true);

    // The fourth position self-referential-tests.md Tier 2 requires for a new
    // hook. Written here by #879 because the census that owned the spec table
    // enforced a FLOOR -- "at least 14 rows" -- so deleting this hook's row
    // was measured at 0 red (row M10). A floor cannot witness an addition.
    //
    // #898 replaced that floor with a named agreement over every hook on
    // disk, so this line is now REDUNDANT for its original purpose and is
    // kept deliberately rather than deleted: it is the per-hook case the
    // census generalises, and the two go red for different reasons. Remove
    // the row and both fail; point the census at the wrong file and only the
    // census fails; stop generating this hook and only this fails. A
    // redundancy that distinguishes causes is not duplication (#898 AC-2).
    expect(
      readFileSync(join(REPO_ROOT, 'specs', 'HOOK-ARCHITECTURE-SPEC.md'), 'utf-8'),
      'the hook has no row in the HOOK-ARCHITECTURE-SPEC current state table',
    ).toContain('| HookCurrency | HookCurrency.hook.ts |');
  });

  test('AC-2: it fires once per session and the stated cadence is the registered one', () => {
    // #879 asks for the cadence to be STATED rather than implied, and a
    // sentence in a file is not a cadence. Two positions, compared: the
    // declared trigger and the prose that explains it. A hook registered for
    // PreToolUse while its comment says "once per session" is the #621 shape
    // -- two documents naming one fact with nothing comparing them.
    const events = Object.keys(settings.hooks ?? {}).filter(e =>
      JSON.stringify(settings.hooks[e]).includes('HookCurrency.hook.ts'),
    );
    expect(
      events,
      'the hook is registered for more than one event, so the cadence is whatever fires most',
    ).toEqual(['SessionStart']);
    expect(hookSource, 'the TRIGGER line does not name the event it is registered for').toContain(
      'TRIGGER: SessionStart',
    );
    expect(
      hookSource,
      'the cadence is implied by the registration and stated nowhere (#879 asks for both)',
    ).toMatch(/once per session/i);
  });
});

// ── Proven able to fail: a planted pair, measured rather than asserted ───

describe('#879: a stale hook produces the message and a current one does not', () => {
  test('AC-3: the pair differs in exactly one line, and only one half reports STALE', () => {
    // #585's discipline. The stale half is DERIVED from the current half by
    // appending one line, so the two cannot carry a second difference -- a
    // pair of hand-written literals is two literals, and the next edit
    // touches one of them.
    const drifted = `${CURRENT}# a line somebody added by hand\n`;
    expect(drifted.split('\n').length, 'the pair differs by more than the appended line').toBe(
      CURRENT.split('\n').length + 1,
    );

    const clean = runHook(repo('pair-current', CURRENT));
    const stale = runHook(repo('pair-stale', drifted));

    expect(clean.code, `a current tree was failed:\n${clean.err}`).toBe(0);
    expect(stale.code, `a stale tree failed the session:\n${stale.err}`).toBe(0);

    expect(stale.out, 'a stale installed hook produced no staleness message').toContain('STALE');
    expect(stale.out, 'the message does not name the hook that is stale').toContain('pre-commit');
    expect(
      clean.out,
      'a tree whose hooks are all current was reported STALE, so the message means nothing',
    ).not.toContain('STALE');
    expect(clean.out, 'a clean reading is silent, which is indistinguishable from not running')
      .toMatch(/current/i);
  });
});

// ── #3729: a merged hook change reaches an existing checkout ─────────────

/** `HEAD` is always an ancestor of itself: the generator tree counts as current. */
const CURRENT_TREE = { RUNGATE_HOOK_REFRESH_BASE: 'HEAD' };

describe('#3729: a stale managed hook is reinstalled at session start', () => {
  test('#4348 precondition: the generator the hook runs from is clean, whatever state the checkout is in', () => {
    // Named once here, so a dirty generator is one red and not three unrelated
    // ones. Pointed at REPO_ROOT this is non-null whenever the checkout has an
    // uncommitted edit under lib/, scripts/ or package.json.
    expect(generatorTreeIsCurrent(SNAPSHOT, 'HEAD')).toBeNull();
    expect(HOOK.startsWith(SNAPSHOT), 'the cases run the checkout\'s hook, not the snapshot\'s').toBe(true);
  });

  test('#4348: a session\'s RUNGATE_FOLDER_SYNC opt-in does not reach the fixtures', () => {
    const dir = repo('folder-sync-optin', CURRENT);
    // The control: the variable, passed straight through, DOES print the line,
    // so its absence from runHook's output is the filter and not a quiet hook.
    const control = spawnSync('bun', [HOOK], {
      cwd: dir,
      encoding: 'utf-8',
      env: { ...process.env, ...CURRENT_TREE, RUNGATE_FOLDER_SYNC: 'true' },
    });
    expect(control.stdout ?? '', 'the control never ran the folder sync').toMatch(/Folder sync/);

    const before = process.env.RUNGATE_FOLDER_SYNC;
    process.env.RUNGATE_FOLDER_SYNC = 'true';
    try {
      const r = runHook(dir, { ...CURRENT_TREE });
      expect(r.code, r.err).toBe(0);
      expect(r.out).not.toMatch(/Folder sync/);
    } finally {
      if (before === undefined) delete process.env.RUNGATE_FOLDER_SYNC;
      else process.env.RUNGATE_FOLDER_SYNC = before;
    }
  });

  test('a stale pre-push and pre-commit are rewritten to the generator output, and said so', () => {
    // #3732 changed only the generator; the copy git runs stayed on its old
    // text, dated 2026-11-07, and printed the whole suite on every push. The
    // fixture is DERIVED from the generator output (one appended line), so the
    // only difference the hook can see is staleness (#585).
    const dir = repo('refresh-stale', `${CURRENT}# stale\n`);
    const pushAt = join(dir, '.git', 'hooks', 'pre-push');
    const commitAt = join(dir, '.git', 'hooks', 'pre-commit');
    writeFileSync(pushAt, `${prePushHookScript()}# stale\n`, { mode: 0o755 });

    const r = runHook(dir, CURRENT_TREE);

    expect(r.code, r.err).toBe(0);
    expect(readFileSync(pushAt, 'utf-8'), 'the stale pre-push was left as it was').toBe(
      prePushHookScript(),
    );
    expect(readFileSync(commitAt, 'utf-8'), 'the stale pre-commit was left as it was').toBe(CURRENT);
    expect(r.out, 'it rewrote the hooks and said nothing').toMatch(/reinstalled/);
    expect(r.out).toContain('pre-push');
    // Read again, the tree is current: the same session does not also call it stale.
    expect(r.out).toMatch(/2 installed hook\(s\) current/);
  });

  test('a generator tree behind its base, or with an unreadable base, writes nothing and says why', () => {
    // The shared `.git/hooks` must not be rewritten to the OLD text by a session
    // whose own tree predates the fix. A ref that does not exist cannot be an
    // ancestor, so it takes the same path as "behind".
    const stale = `${CURRENT}# stale\n`;
    const dir = repo('refresh-behind', stale);
    const r = runHook(dir, { RUNGATE_HOOK_REFRESH_BASE: 'refs/heads/no-such-base' });
    expect(r.code, r.err).toBe(0);
    expect(readFileSync(join(dir, '.git', 'hooks', 'pre-commit'), 'utf-8')).toBe(stale);
    expect(r.out).toMatch(/NOT reinstalled/);
    expect(r.out).toContain('STALE');
    expect(r.out).not.toMatch(/was STALE, reinstalled/);
  });

  test('generatorTreeIsCurrent: equal is current, a base ahead of HEAD is behind', () => {
    const dir = join(FIX, 'ancestry');
    mkdirSync(dir, { recursive: true });
    git(dir, ['init', '-q', '-b', 'main']);
    git(dir, ['config', 'user.email', 't@example.com']);
    git(dir, ['config', 'user.name', 'T']);
    git(dir, ['commit', '-q', '--allow-empty', '-m', 'one']);
    git(dir, ['commit', '-q', '--allow-empty', '-m', 'two']);
    git(dir, ['branch', 'ahead']);
    git(dir, ['reset', '-q', '--hard', 'HEAD~1']);
    expect(generatorTreeIsCurrent(dir, 'HEAD')).toBeNull();
    expect(generatorTreeIsCurrent(dir, 'ahead')).toMatch(/behind ahead/);
    expect(generatorTreeIsCurrent(dir, 'nope')).toMatch(/could not be read/);
  });

  test('generatorTreeIsCurrent: uncommitted or unmerged generator inputs are refused', () => {
    const dir = join(FIX, 'inputs');
    mkdirSync(join(dir, 'lib', 'scaffold'), { recursive: true });
    git(dir, ['init', '-q', '-b', 'main']);
    git(dir, ['config', 'user.email', 't@example.com']);
    git(dir, ['config', 'user.name', 'T']);
    writeFileSync(join(dir, 'lib', 'scaffold', 'steps.ts'), 'export const a = 1;\n');
    git(dir, ['add', '.']);
    git(dir, ['commit', '-q', '-m', 'base']);
    git(dir, ['branch', 'base']);
    expect(generatorTreeIsCurrent(dir, 'base')).toBeNull();
    // uncommitted edit
    writeFileSync(join(dir, 'lib', 'scaffold', 'steps.ts'), 'export const a = 2;\n');
    expect(generatorTreeIsCurrent(dir, 'base')).toMatch(/uncommitted changes/);
    // committed on a branch ahead of base: not merged text
    git(dir, ['commit', '-q', '-am', 'edit']);
    expect(generatorTreeIsCurrent(dir, 'base')).toMatch(/differ from base/);
  });

  test('generatorTreeIsCurrent: a generator inside another repository, or an input outside lib/scaffold, is refused', () => {
    const outer = join(FIX, 'outer');
    mkdirSync(join(outer, 'lib'), { recursive: true });
    mkdirSync(join(outer, 'node_modules', 'gen', 'lib'), { recursive: true });
    git(outer, ['init', '-q', '-b', 'main']);
    git(outer, ['config', 'user.email', 't@example.com']);
    git(outer, ['config', 'user.name', 'T']);
    writeFileSync(join(outer, 'lib', 'harness-identity.ts'), 'export const a = 1;\n');
    git(outer, ['add', '.']);
    git(outer, ['commit', '-q', '-m', 'base']);
    git(outer, ['branch', 'base']);
    // the enclosing repository passes every ancestry and diff check: only the toplevel test refuses
    expect(generatorTreeIsCurrent(outer, 'base')).toBeNull();
    expect(generatorTreeIsCurrent(join(outer, 'node_modules', 'gen'), 'base')).toMatch(
      /not a git checkout of its own/,
    );
    // an edit to a module the generator imports from outside lib/scaffold
    writeFileSync(join(outer, 'lib', 'harness-identity.ts'), 'export const a = 2;\n');
    expect(generatorTreeIsCurrent(outer, 'base')).toMatch(/uncommitted changes/);
    git(outer, ['checkout', '-q', '--', 'lib']);
    expect(generatorTreeIsCurrent(outer, 'base')).toBeNull();
    // the updater the pre-commit names lives under scripts/, and the package name in package.json
    mkdirSync(join(outer, 'scripts'), { recursive: true });
    writeFileSync(join(outer, 'scripts', 'update-project-state.ts'), 'export {};\n');
    expect(generatorTreeIsCurrent(outer, 'base')).toMatch(/uncommitted changes/);
  });

  test('freshenBase: a remote-tracking base that cannot be fetched is refused; a local base is not fetched', () => {
    const dir = join(FIX, 'fetch');
    mkdirSync(dir, { recursive: true });
    git(dir, ['init', '-q', '-b', 'main']);
    git(dir, ['config', 'user.email', 't@example.com']);
    git(dir, ['config', 'user.name', 'T']);
    git(dir, ['commit', '-q', '--allow-empty', '-m', 'one']);
    // no remote named origin: the fetch fails, which must not read as "fresh"
    expect(freshenBase(dir, 'origin/main')).toMatch(/could not be fetched/);
    expect(freshenBase(dir, 'HEAD')).toBeNull();
    expect(freshenBase(dir, 'refs/heads/main')).toBeNull();
    // a reachable remote fetches cleanly
    const remote = join(FIX, 'fetch-remote');
    mkdirSync(remote, { recursive: true });
    git(remote, ['init', '-q', '--bare', '-b', 'main']);
    git(dir, ['remote', 'add', 'origin', remote]);
    git(dir, ['push', '-q', 'origin', 'main']);
    expect(freshenBase(dir, 'origin/main')).toBeNull();
  });

  test('a stale managed hook in a core.hooksPath directory is not written, and says why', () => {
    const stale = `${CURRENT}# stale\n`;
    const dir = repo('refresh-hookspath', stale);
    const shared = join(FIX, 'shared-hooks');
    mkdirSync(shared, { recursive: true });
    writeFileSync(join(shared, 'pre-commit'), stale, { mode: 0o755 });
    git(dir, ['config', 'core.hooksPath', shared]);
    const r = runHook(dir, CURRENT_TREE);
    expect(r.code, r.err).toBe(0);
    expect(readFileSync(join(shared, 'pre-commit'), 'utf-8')).toBe(stale);
    expect(r.out).toMatch(/NOT reinstalled.*core\.hooksPath/);
    // and the same repository's own hooks dir is still written
    expect(hooksDirIsForeign(dir, join(dir, '.git', 'hooks', 'pre-commit'))).toBeNull();
  });

  test('installHook replaces by rename: a new inode, no temp file left, executable', () => {
    const dir = join(FIX, 'atomic');
    mkdirSync(dir, { recursive: true });
    const p = join(dir, 'pre-push');
    writeFileSync(p, 'old\n', { mode: 0o755 });
    const before = statSync(p).ino;
    installHook(p, 'new\n');
    expect(readFileSync(p, 'utf-8')).toBe('new\n');
    expect(statSync(p).ino, 'written in place, not renamed over').not.toBe(before);
    expect(statSync(p).mode & 0o111).not.toBe(0);
    expect(readdirSync(dir)).toEqual(['pre-push']);
  });

  test('a hand-written hook is not replaced', () => {
    const body = '#!/bin/sh\n# mine\nexit 0\n';
    const dir = repo('refresh-hand-written', body);
    const r = runHook(dir, CURRENT_TREE);
    expect(r.code, r.err).toBe(0);
    expect(readFileSync(join(dir, '.git', 'hooks', 'pre-commit'), 'utf-8')).toBe(body);
    expect(r.out).not.toMatch(/reinstalled/);
  });

  test('a symlinked hook is reported, never written through, and does not stop the next hook', () => {
    // pre-commit is declared before pre-push: a symlinked pre-commit must not
    // end the loop before the stale pre-push is reached.
    const dir = repo('refresh-symlink', CURRENT);
    const hooks = join(dir, '.git', 'hooks');
    const commitAt = join(hooks, 'pre-commit');
    const pushAt = join(hooks, 'pre-push');
    const elsewhere = join(dir, 'elsewhere-pre-commit');
    writeFileSync(elsewhere, `${CURRENT}# stale\n`);
    rmSync(commitAt);
    symlinkSync(elsewhere, commitAt);
    writeFileSync(pushAt, `${prePushHookScript()}# stale\n`, { mode: 0o755 });

    const r = runHook(dir, CURRENT_TREE);

    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain('UNMEASURED');
    expect(readFileSync(elsewhere, 'utf-8'), 'wrote through a symlink').toBe(`${CURRENT}# stale\n`);
    expect(readFileSync(pushAt, 'utf-8'), 'a symlinked pre-commit hid the stale pre-push').toBe(
      prePushHookScript(),
    );
  });
});


// ── A tree with nothing installed is UNMEASURED, and survivable ──────────

describe('#879: a fresh clone is not a failure', () => {
  test('AC-4: no installed hook reports UNMEASURED and exits 0', () => {
    // The criterion this file exists for, and the property the cheapest wrong
    // fix violates: registering `scripts/check-installed-hook-currency.ts`
    // itself as the SessionStart command is one line and no new file.
    // Measured on a fresh `git init` carrying a current pre-push and no
    // pre-commit -- the script exits 1 and this hook exits 0, so that
    // registration opens every fresh clone and every CI checkout with a
    // failing SessionStart hook.
    //
    // Note what this case does and does not do. It establishes the property.
    // The case that goes RED when somebody makes that swap is AC-1/AC-2,
    // which read the registration itself (battery row M1, 2 red); this one
    // keeps running against the hook file either way. Said explicitly
    // because "survives the wrong fix" reads as coverage when it is not.
    const r = runHook(repo('fresh-clone', null));
    expect(r.code, `a fresh clone failed the session:\n${r.err}`).toBe(0);
    expect(r.out, 'an absent hook was not reported as UNMEASURED').toContain('UNMEASURED');
    expect(
      r.out,
      'an absent hook was reported STALE, which tells the operator to --install over nothing',
    ).not.toContain('STALE');
  });

  test('AC-5: a hand-written hook is UNMEASURED, not STALE', () => {
    // Not ours to judge, and calling it stale told the operator to run
    // --install, which would overwrite their file.
    const r = runHook(repo('hand-written', '#!/bin/sh\n# mine\nexit 0\n'));
    expect(r.code, `a hand-written hook failed the session:\n${r.err}`).toBe(0);
    expect(r.out).toContain('UNMEASURED');
    expect(r.out).not.toContain('STALE');
  });

  test('AC-6: a cwd outside any repository is UNMEASURED and exits 0', () => {
    const outside = mkdtempSync(join(tmpdir(), 'hook-currency-norepo-'));
    try {
      const r = runHook(outside);
      expect(r.code, `a non-repository cwd failed the session:\n${r.err}`).toBe(0);
      expect(r.out, 'a session opened outside a repository reported nothing at all').toContain(
        'UNMEASURED',
      );
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });
});

// ── The hook decides nothing ─────────────────────────────────────────────

describe('#879: the hook is a trigger, not a second checker', () => {
  test('AC-7: the population and the strongest-class comparison are not restated here', () => {
    // A hook that walked `GENERATED_HOOKS` itself, or compared classes
    // itself, would be a second decider agreeing with the script until the
    // day it did not -- and no behavioural case could tell them apart.
    expect(hookSource, 'the hook names the hook population itself').not.toContain(
      'GENERATED_HOOKS',
    );
    expect(hookSource, 'the hook decides the strongest class itself').not.toMatch(
      /cls === ['"]STALE['"]|=== ['"]STALE['"]/,
    );
    expect(hookSource, 'the hook does not take its reading from the one binding').toContain(
      'readHookCurrency(',
    );
    expect(hookSource, 'the hook does not consult the one class decider').toContain(
      'currencyClass(',
    );
  });

  test('AC-8: the hook cannot end a session, whatever it reads', () => {
    // Every exit is 0. A SessionStart hook that can fail is a hook somebody
    // disables, and a disabled hook reports nothing -- which is the state
    // #879 found the repository in, reached by a different road.
    const exits = hookSource.match(/process\.exit\((\d+)\)/g) || [];
    expect(exits.length, 'the hook has no explicit exit at all').toBeGreaterThan(0);
    for (const e of exits) {
      expect(e, 'a non-zero exit would fail the session on a tree the hook merely dislikes').toBe(
        'process.exit(0)',
      );
    }
    expect(hookSource, 'a throw from the reading is not caught, so it would surface as an error')
      .toContain('} catch (e) {');
  });
});
