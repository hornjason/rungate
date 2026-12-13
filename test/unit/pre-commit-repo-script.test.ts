import { afterAll, describe, expect, it, setDefaultTimeout } from 'bun:test';
import { spawnSync } from 'child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { delimiter, dirname, join } from 'path';
// A namespace import, deliberately: a named import of a binding the module
// does not export is a LINK error in Bun, and a file that cannot load reports
// no failures (.claude/rules/checks-must-be-able-to-fail.md).
import * as steps from '../../lib/scaffold/steps';

setDefaultTimeout(30_000);

/**
 * #4513: the managed pre-commit hook runs a TRACKED `scripts/pre-commit.ts`
 * after the secret scan and before the PROJECT-STATE update, the way the
 * pre-push hook runs `scripts/pre-push.ts` (#4381).
 *
 * Every case EXECUTES the generated hook, installed in a real temp repository,
 * through `git commit`. The evidence a script ran is a sentinel file it writes
 * and the text it prints, never the hook's exit alone: a refusal has other
 * causes (the secret scan, a missing identity), so each refusing case also
 * asserts on the line only this step prints.
 */

const made: string[] = [];
afterAll(() => {
  for (const d of made) rmSync(d, { recursive: true, force: true });
});

function git(cwd: string, args: string[], env?: NodeJS.ProcessEnv) {
  // The running bun's own directory is put on PATH, so "bun is on PATH" is a
  // fact of the fixture rather than of whichever shell started the suite.
  const withBun = {
    ...process.env,
    PATH: dirname(process.execPath) + delimiter + (process.env.PATH ?? ''),
  };
  return spawnSync('git', args, { cwd, encoding: 'utf-8', env: env ?? withBun });
}

interface Repo {
  root: string;
  commit: (env?: NodeJS.ProcessEnv) => { code: number; out: string; err: string };
  commits: () => number;
}

/** A repository with the generated hook installed and one staged file. */
function repo(opts: { script?: string; tracked?: boolean }): Repo {
  const root = mkdtempSync(join(tmpdir(), 'rungate-precommit-repo-'));
  made.push(root);
  git(root, ['init', '-q', '-b', 'main']);
  git(root, ['config', 'user.email', 't@example.com']);
  git(root, ['config', 'user.name', 'T']);
  git(root, ['config', 'commit.gpgsign', 'false']);
  writeFileSync(join(root, 'seed.txt'), 'seed\n');
  git(root, ['add', 'seed.txt']);
  expect(git(root, ['commit', '-q', '--no-verify', '-m', 'seed']).status).toBe(0);

  const hook = join(root, '.git', 'hooks', 'pre-commit');
  mkdirSync(dirname(hook), { recursive: true });
  writeFileSync(hook, steps.preCommitHookScript(root), { mode: 0o755 });

  if (opts.script !== undefined) {
    mkdirSync(join(root, 'scripts'), { recursive: true });
    writeFileSync(join(root, 'scripts', 'pre-commit.ts'), opts.script);
    if (opts.tracked !== false) {
      // Tracked with --no-verify so the hook under test does not run on its
      // own fixture; the case commit below is the one that is measured.
      git(root, ['add', 'scripts/pre-commit.ts']);
      expect(git(root, ['commit', '-q', '--no-verify', '-m', 'script']).status).toBe(0);
    }
  }

  writeFileSync(join(root, 'change.txt'), 'change\n');
  git(root, ['add', 'change.txt']);
  return {
    root,
    commits: () => Number(git(root, ['rev-list', '--count', 'HEAD']).stdout.trim()),
    commit: (env) => {
      const r = git(root, ['commit', '-q', '-m', 'case'], env);
      return { code: r.status ?? -1, out: r.stdout, err: r.stderr };
    },
  };
}

/** A script that records that it ran, prints, and exits `code`. */
function script(code: number): string {
  return [
    'import { writeFileSync } from "fs";',
    'writeFileSync("ran.sentinel", "ran\\n");',
    'console.log("REPO-CHECK-SAYS: no personal names");',
    `process.exit(${code});`,
    '',
  ].join('\n');
}

const HOOK_LINE = "the repository's own scripts/pre-commit.ts exited";

describe('#4513: the pre-commit hook runs a tracked scripts/pre-commit.ts', () => {
  it('a tracked script that exits 1 refuses the commit and prints its own output', () => {
    const r = repo({ script: script(1) });
    const before = r.commits();
    const res = r.commit();
    expect(res.code).not.toBe(0);
    expect(res.err).toContain('REPO-CHECK-SAYS: no personal names');
    expect(res.err).toContain(`${HOOK_LINE} 1`);
    expect(existsSync(join(r.root, 'ran.sentinel'))).toBe(true);
    expect(r.commits()).toBe(before);
  });

  it('names the script\'s own exit status, not a fixed one', () => {
    const r = repo({ script: script(7) });
    const res = r.commit();
    expect(res.code).not.toBe(0);
    expect(res.err).toContain(`${HOOK_LINE} 7`);
  });

  it('prints the script\'s output verbatim: a backslash sequence is not interpreted by the shell', () => {
    const r = repo({
      script: 'console.log("path a\\\\nb"); process.exit(1);\n',
    });
    const res = r.commit();
    expect(res.code).not.toBe(0);
    expect(res.err).toContain('path a\\nb');
  });

  it('a tracked script that exits 0 lets the commit through', () => {
    const r = repo({ script: script(0) });
    const before = r.commits();
    const res = r.commit();
    expect(res.err).not.toContain(HOOK_LINE);
    expect(res.code).toBe(0);
    expect(existsSync(join(r.root, 'ran.sentinel'))).toBe(true);
    expect(r.commits()).toBe(before + 1);
  });

  it('an UNTRACKED script on disk does not run', () => {
    const r = repo({ script: script(1), tracked: false });
    const before = r.commits();
    const res = r.commit();
    expect(res.code).toBe(0);
    expect(existsSync(join(r.root, 'ran.sentinel'))).toBe(false);
    expect(r.commits()).toBe(before + 1);
  });

  it('a repository without the file is untouched: no output of this step, the commit lands', () => {
    const r = repo({});
    const before = r.commits();
    const res = r.commit();
    expect(res.code).toBe(0);
    expect(res.err).not.toContain('scripts/pre-commit.ts');
    expect(r.commits()).toBe(before + 1);
  });

  it('with no bun on PATH and the file tracked, refuses and says so', () => {
    const r = repo({ script: script(0) });
    // A PATH holding only what the hook needs, none of it bun.
    const bin = mkdtempSync(join(tmpdir(), 'rungate-precommit-bin-'));
    made.push(bin);
    for (const tool of ['git', 'grep', 'sh', 'sed', 'cat', 'dirname', 'tr', 'head', 'tail', 'mkdir']) {
      const which = spawnSync('sh', ['-c', `command -v ${tool}`], { encoding: 'utf-8' }).stdout.trim();
      if (which) symlinkSync(which, join(bin, tool));
    }
    expect(existsSync(join(bin, 'bun'))).toBe(false);
    const before = r.commits();
    const res = r.commit({ ...process.env, PATH: bin });
    expect(res.code).not.toBe(0);
    expect(res.err).toContain('scripts/pre-commit.ts is tracked but bun is not on PATH');
    expect(existsSync(join(r.root, 'ran.sentinel'))).toBe(false);
    expect(r.commits()).toBe(before);
  });

  it('runs after the secret scan: a staged secret refuses before the script runs', () => {
    const r = repo({ script: script(0) });
    writeFileSync(join(r.root, 'leak.txt'), `key = ${'AKIA'}${'ABCDEFGHIJKLMNOP'}\n`);
    git(r.root, ['add', 'leak.txt']);
    const res = r.commit();
    expect(res.code).not.toBe(0);
    expect(res.out + res.err).toContain('Potential');
    expect(existsSync(join(r.root, 'ran.sentinel'))).toBe(false);
  });

  it('runs before the PROJECT-STATE update: a refusal leaves the state files unstaged', () => {
    const r = repo({ script: script(1) });
    writeFileSync(join(r.root, 'project-state.json'), '{"session": 1}\n');
    writeFileSync(join(r.root, 'PROJECT-STATE.md'), '# state\n');
    // Not staged: only the hook's own `git add` could stage them.
    const res = r.commit();
    expect(res.code).not.toBe(0);
    expect(res.err).toContain(`${HOOK_LINE} 1`);
    expect(res.err).not.toContain('project-state:');
    const staged = git(r.root, ['diff', '--cached', '--name-only']).stdout;
    expect(staged).not.toContain('PROJECT-STATE.md');
  });
});

// Keep the PATH helper honest about what the other cases rely on: bun resolves.
describe('fixture', () => {
  it('bun is reachable for the cases that need it', () => {
    const r = spawnSync('bun', ['--version'], {
      encoding: 'utf-8',
      env: { ...process.env, PATH: dirname(process.execPath) + delimiter + (process.env.PATH ?? '') },
    });
    expect(r.status).toBe(0);
  });
});
