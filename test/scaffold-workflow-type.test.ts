/**
 * SC-525: Add --type workflow flag to scaffold-project.ts
 *
 * Workflow projects get universal scaffold but skip harness-specific files.
 * They get a WORKFLOW-DEFINITION.md stub instead of harness config.
 */
import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { execSync, spawnSync } from 'child_process';
import { mkdtempSync, rmSync, existsSync, readFileSync, mkdirSync, writeFileSync, symlinkSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';

describe('SC-525: --type workflow flag', () => {
  let tempDir: string;
  const ROOT = join(import.meta.dir, '..');
  const scaffoldScript = join(ROOT, 'scripts/scaffold-project.ts');

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'scaffold-workflow-'));
    // Create a minimal project structure
    mkdirSync(join(tempDir, '.claude'), { recursive: true });
    mkdirSync(join(tempDir, 'specs'), { recursive: true });
    writeFileSync(join(tempDir, 'package.json'), JSON.stringify({
      name: 'test-project',
      version: '1.0.0'
    }, null, 2));
  });

  afterEach(() => {
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  // Each of these shells out to a full scaffold. Measured at 8.1s for the file
  // on this machine; CI saw a single run take 5006ms and die on bun's 5s
  // default, while its sibling passed at 1723ms — the budget was close enough
  // to the work that runner speed decided the result. 30s is ~4x measured.
  test('--type workflow flag is parsed and creates workflow project', () => {
    execSync(`bun ${scaffoldScript} ${tempDir} --type workflow --fix`, {
      cwd: ROOT,
      encoding: 'utf-8'
    });

    // Workflow projects should get WORKFLOW-DEFINITION.md
    const workflowDefPath = join(tempDir, 'specs/WORKFLOW-DEFINITION.md');
    expect(existsSync(workflowDefPath)).toBe(true);

    const content = readFileSync(workflowDefPath, 'utf-8');
    expect(content).toContain('## Trigger');
    expect(content).toContain('## Inputs');
    expect(content).toContain('## Process');
    expect(content).toContain('## Output');
  }, 30_000);

  test('workflow projects skip harness-specific rungate.json fields', () => {
    execSync(`bun ${scaffoldScript} ${tempDir} --type workflow --fix`, {
      cwd: ROOT,
      encoding: 'utf-8'
    });

    const rungatePath = join(tempDir, '.claude/rungate.json');

    if (existsSync(rungatePath)) {
      const config = JSON.parse(readFileSync(rungatePath, 'utf-8'));

      // Workflow projects should not have harness-specific fields
      expect(config.roles).toBeUndefined();
      expect(config.gates).toBeUndefined();
      expect(config.shipWorkflow).toBeUndefined();
    }
  }, 30_000);

  test('--type code (default) behavior is unchanged', () => {
    execSync(`bun ${scaffoldScript} ${tempDir} --type code --fix`, {
      cwd: ROOT,
      encoding: 'utf-8'
    });

    // Code projects should NOT get WORKFLOW-DEFINITION.md
    const workflowDefPath = join(tempDir, 'specs/WORKFLOW-DEFINITION.md');
    expect(existsSync(workflowDefPath)).toBe(false);

    // Code projects should get harness config
    const rungatePath = join(tempDir, '.claude/rungate.json');
    if (existsSync(rungatePath)) {
      const config = JSON.parse(readFileSync(rungatePath, 'utf-8'));
      // Code projects may have roles/gates depending on configuration
      // Just verify the file exists for code projects
      expect(config).toBeDefined();
    }
  }, 30_000);

  test('default (no --type flag) uses code behavior', () => {
    execSync(`bun ${scaffoldScript} ${tempDir} --fix`, {
      cwd: ROOT,
      encoding: 'utf-8'
    });

    // Default should be code, so no WORKFLOW-DEFINITION.md
    const workflowDefPath = join(tempDir, 'specs/WORKFLOW-DEFINITION.md');
    expect(existsSync(workflowDefPath)).toBe(false);
  }, 30_000);

  test('invalid --type value shows error', () => {
    try {
      execSync(`bun ${scaffoldScript} ${tempDir} --type invalid --fix`, {
        cwd: ROOT,
        encoding: 'utf-8',
        stdio: 'pipe'
      });
      expect(false).toBe(true); // Should have thrown
    } catch (error: any) {
      expect(error.status).toBeGreaterThan(0);
    }
  });
});

// #5105: a fresh `--type workflow` repository passes the conformity suite the scaffold wrote,
// with no hand edit. The suite is run as the consumer runs it on first push.
describe('#5105: a fresh --type workflow repository passes its own conformity suite', () => {
  const ROOT = join(import.meta.dir, '..');
  const scaffoldScript = join(ROOT, 'scripts/scaffold-project.ts');
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'scaffold-workflow-fresh-'));
    // A package.json with no `type` field, as `npm init` leaves it.
    writeFileSync(join(tempDir, 'package.json'), JSON.stringify({ name: 'fresh-workflow', version: '1.0.0' }, null, 2));
  });

  afterEach(() => {
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  test('the scaffolded conformity suite passes on the scaffold output, unedited', () => {
    // Under a git hook GIT_DIR and friends are set; without this the temp repo's git would act on the real one.
    const env = { ...process.env };
    for (const k of Object.keys(env)) if (k.startsWith('GIT_')) delete env[k];
    const git = (args: string) => execSync(`git -c user.email=t@t.t -c user.name=t -c commit.gpgsign=false -c core.hooksPath=/dev/null ${args}`, { cwd: tempDir, stdio: 'pipe', env });
    git('init -q');
    execSync(`bun ${scaffoldScript} ${tempDir} --type workflow --fix`, { cwd: ROOT, encoding: 'utf-8', stdio: 'pipe', timeout: 45_000, env });
    // A first push has a commit behind it: the suite reads git dates.
    git('add -A');
    git('commit -q -m init');
    // The suite imports `rungate/…`; a consumer has it installed, this one links the checkout under test.
    mkdirSync(join(tempDir, 'node_modules'), { recursive: true });
    symlinkSync(ROOT, join(tempDir, 'node_modules', 'rungate'));

    const junit = join(tempDir, ".suite-junit.xml");
    const suite = spawnSync('bun', ['test', 'test/scaffold-conformity.test.ts', '--reporter=junit', `--reporter-outfile=${junit}`], { cwd: tempDir, encoding: 'utf-8', timeout: 45_000, env });
    // A run that died before writing the junit file should show its own output, not a bare ENOENT.
    expect(existsSync(junit), `${suite.stdout}\n${suite.stderr}`).toBe(true);
    const xml = readFileSync(junit, 'utf-8');
    // The run reached the checks the defect lived in, so a green exit is not an empty run.
    for (const name of ['PKG-2: required fields present', 'HYGIENE-2: All specs have updated field in frontmatter', 'DRIFT-4']) {
      expect(xml).toContain(name);
      // A check that was skipped is not a check that passed.
      expect(xml).not.toMatch(new RegExp(`name="\\S[^"]*${name}[^"]*"[^>]*>\\s*<skipped`));
    }
    expect(xml.match(/<failure/g) ?? []).toEqual([]);
    expect(suite.status, `${suite.stdout}\n${suite.stderr}`).toBe(0);

    // What the scaffold wrote, field by field.
    const spec = readFileSync(join(tempDir, 'specs/WORKFLOW-DEFINITION.md'), 'utf-8');
    expect(spec).toMatch(/^testable: false$/m);
    expect(spec).toMatch(/^updated: \d{4}-\d{2}-\d{2}$/m);
    expect(spec).toMatch(/^criteria: none$/m);
    expect(spec).toMatch(/^criteria-reason: \S/m);
    expect(JSON.parse(readFileSync(join(tempDir, 'package.json'), 'utf-8')).type).toBe('module');
  }, 120_000);

  test('a package.json that already has a type is left as it is', () => {
    writeFileSync(join(tempDir, 'package.json'), JSON.stringify({ name: 'cjs-workflow', version: '1.0.0', type: 'commonjs' }, null, 2));
    execSync(`bun ${scaffoldScript} ${tempDir} --type workflow --fix`, { cwd: ROOT, encoding: 'utf-8', stdio: 'pipe', timeout: 45_000 });
    expect(JSON.parse(readFileSync(join(tempDir, 'package.json'), 'utf-8')).type).toBe('commonjs');
  }, 60_000);

  test('a code repository git cannot list is not given "type": "module" (#5188: see scaffold-fresh-repo.test.ts)', () => {
    execSync(`bun ${scaffoldScript} ${tempDir} --type code --fix`, { cwd: ROOT, encoding: 'utf-8', stdio: 'pipe', timeout: 45_000 });
    expect(JSON.parse(readFileSync(join(tempDir, 'package.json'), 'utf-8')).type).toBeUndefined();
  }, 60_000);
});
