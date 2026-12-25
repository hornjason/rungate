import { describe, expect, test, afterAll, setDefaultTimeout } from "bun:test";

// Each case builds a real git repository; a loaded machine takes more than the default 5s.
setDefaultTimeout(60_000);
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { tmpdir } from "os";

import { actionRef } from "../lib/workflow-actions";
import { declaredBunVersion, setupBunEnv, setupBunWith } from "../lib/bun-version";
import { CLAUDE_CODE_ACTION } from "../lib/claude-code-action";
import { GOOGLE_AUTH_ACTION } from "../lib/google-auth-action";
import {
  AI_REVIEW_FANOUT_STEP_ID,
  AI_REVIEW_BUILT_ON_VAR,
  AI_REVIEW_CHANGED_FILES_STEP_ID,
  AI_REVIEW_FINDINGS_DIR_OUTPUT,
  AI_REVIEW_JOB,
  AI_REVIEW_PREPARE_STEP_ID,
  AI_REVIEW_RESTORED_DIFF_BASENAME,
  AI_REVIEW_RESTORED_DIFF_PATH_VAR,
  AI_REVIEW_RESTORED_DIFF_STEP_ID,
  AI_REVIEW_RESTORED_DIFF_TITLE,
  AI_REVIEW_RESTORED_DIFF_UNMEASURED_PREFIX,
  AI_REVIEW_RESTORE_STEP_ID,
  AI_REVIEW_SEAL_INPUTS_STEP_ID,
  AI_REVIEW_UNTRUSTED_PATHS,
  buildRestoredDiffScript,
  buildReviewPrompt,
  buildReviewRunStep,
  type VertexCiDecision,
} from "../lib/scaffold/ai-review-step";

/**
 * #2934: the reviewer is handed the pull request's diff of the paths the
 * restore step replaces with the base's copy. It holds Read, Grep, Glob and
 * Write and no git, so without this file a change to `.claude/` or `CLAUDE.md`
 * is reviewed blind (three info threads on one consumer's config-only pull
 * request).
 *
 * RD-1 position, RD-2 path list and where it is written, RD-3 a planted run
 * produces the head-side lines, RD-4 no restored path changed writes nothing,
 * RD-5 a diff that cannot be taken is named UNMEASURED and never an empty
 * file, RD-6 the prompt names the file, RD-7 the committed workflow carries
 * the step.
 */

const SCRATCH: string[] = [];
function scratchDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  SCRATCH.push(d);
  return d;
}
afterAll(() => {
  for (const d of SCRATCH) rmSync(d, { recursive: true, force: true });
});

const REPO_ROOT = join(import.meta.dir, "..");
const STEP = buildRestoredDiffScript();

const VERTEX = {
  config: {
    project: "fixture-project",
    region: "global",
    workloadIdentityProvider: "projects/1/locations/global/workloadIdentityPools/p/providers/g",
  },
  reason: "fixture",
} as VertexCiDecision;

const JOB = buildReviewRunStep(
  VERTEX,
  {
    checkout: actionRef("actions/checkout"),
    auth: actionRef(GOOGLE_AUTH_ACTION),
    review: actionRef(CLAUDE_CODE_ACTION),
    setupBun: actionRef("oven-sh/setup-bun"),
    setupBunWith: setupBunWith(declaredBunVersion(REPO_ROOT), "    "),
    setupBunEnv: setupBunEnv("  "),
    uploadArtifact: actionRef("actions/upload-artifact"),
  },
  "0.0.0-fixture",
);
const JOB_YAML = `name: fixture\non:\n  pull_request:\njobs:\n  ${AI_REVIEW_JOB}:\n    runs-on: ubuntu-latest\n    steps:\n${JOB}`;

function steps(yaml: string): any[] {
  const doc = Bun.YAML.parse(yaml) as Record<string, any>;
  const s = doc?.jobs?.[AI_REVIEW_JOB]?.steps;
  if (!Array.isArray(s) || s.length === 0) throw new Error("could not read the job's steps");
  return s;
}

const GIT_ENV = (): Record<string, string> => ({
  PATH: process.env.PATH ?? "",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.invalid",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.invalid",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
});

interface Fixture {
  work: string;
  dest: string;
}

/** A merge-ref-shaped checkout: `base-tip` is the base, HEAD is the pull request. */
function checkout(changed: Record<string, string>): Fixture {
  const root = scratchDir("ai-review-rd-");
  const work = join(root, "repo");
  mkdirSync(work, { recursive: true });
  mkdirSync(join(root, "_temp"), { recursive: true });
  const git = (...a: string[]) => {
    const r = Bun.spawnSync(["git", "-C", work, ...a], { env: GIT_ENV() });
    if (r.exitCode !== 0) throw new Error(`git ${a.join(" ")} failed: ${new TextDecoder().decode(r.stderr)}`);
  };
  const write = (rel: string, body: string) => {
    mkdirSync(dirname(join(work, rel)), { recursive: true });
    writeFileSync(join(work, rel), body);
  };
  Bun.spawnSync(["git", "init", "-q", "-b", "main", work], { env: GIT_ENV() });
  write(".claude/rungate/config.json", '{"board":{"id":"BASE_BOARD"}}\n');
  write("CLAUDE.md", "base rules\n");
  write("lib/a.ts", "export const a = 1;\n");
  git("add", "-A");
  git("commit", "-qm", "base");
  git("branch", "-f", "base-tip");
  for (const [rel, body] of Object.entries(changed)) write(rel, body);
  git("add", "-A");
  git("commit", "-qm", "head", "--allow-empty");
  git("checkout", "-q", "--detach", "HEAD");
  return { work, dest: join(root, "_temp", AI_REVIEW_RESTORED_DIFF_BASENAME) };
}

function runStep(f: Fixture, env: Record<string, string> = {}) {
  const path = join(scratchDir("ai-review-rd-script-"), "step.sh");
  writeFileSync(path, STEP);
  const r = Bun.spawnSync(["bash", "-e", path], {
    cwd: f.work,
    env: { ...GIT_ENV(), [AI_REVIEW_RESTORED_DIFF_PATH_VAR]: f.dest, [AI_REVIEW_BUILT_ON_VAR]: "base-tip", ...env },
  });
  return {
    code: r.exitCode,
    stdout: new TextDecoder().decode(r.stdout),
    stderr: new TextDecoder().decode(r.stderr),
  };
}

describe("#2934 / RD: the reviewer is handed the diff of the paths it cannot read", () => {
  test("RD-1: the step runs after the restore and before the reviewer, in the generator and the committed workflow", () => {
    for (const [label, yaml] of [
      ["the generator's output", JOB_YAML],
      ["the committed workflow", readFileSync(join(REPO_ROOT, ".github/workflows/ai-review.yml"), "utf-8")],
    ] as const) {
      const ids = steps(yaml).map(s => String(s?.id ?? ""));
      const at = (id: string) => {
        expect(ids.indexOf(id), `${label} has no step ${id}`).toBeGreaterThan(-1);
        return ids.indexOf(id);
      };
      const mine = at(AI_REVIEW_RESTORED_DIFF_STEP_ID);
      expect(mine, `${label}: runs before the restore`).toBeGreaterThan(at(AI_REVIEW_RESTORE_STEP_ID));
      expect(mine, `${label}: runs after the fan-out start, whose reviewers hold Write`).toBeLessThan(at(AI_REVIEW_FANOUT_STEP_ID));
      expect(mine, `${label}: runs after the seal, so the file is not sealed as an input`).toBeLessThan(
        at(AI_REVIEW_SEAL_INPUTS_STEP_ID),
      );
    }
  });

  test("RD-2: the pathspec is AI_REVIEW_UNTRUSTED_PATHS, written under the findings directory", () => {
    const [step] = steps(JOB_YAML).filter(s => s?.id === AI_REVIEW_RESTORED_DIFF_STEP_ID);
    expect(step.env[AI_REVIEW_RESTORED_DIFF_PATH_VAR]).toBe(
      `\${{ steps.${AI_REVIEW_PREPARE_STEP_ID}.outputs.${AI_REVIEW_FINDINGS_DIR_OUTPUT} }}/${AI_REVIEW_RESTORED_DIFF_BASENAME}`,
    );
    const command = /diff [^\n]*? -- ([^\n>]*)>/.exec(step.run);
    expect(command, "the step has no git diff with a pathspec").not.toBeNull();
    const listed = [...command![1].matchAll(/'([^']+)'/g)].map(m => m[1]);
    expect(listed).toEqual([...AI_REVIEW_UNTRUSTED_PATHS]);
    expect(STEP, "the step names the workspace").not.toContain("GITHUB_WORKSPACE");
    expect(STEP, "textconv/external drivers are chosen by the branch").toContain("--no-ext-diff --no-textconv");
  });

  test("RD-3: a run that changes .claude/rungate/config.json writes the head-side lines, and only restored paths", () => {
    const f = checkout({
      ".claude/rungate/config.json": '{"board":{"id":"HEAD_BOARD"}}\n',
      "lib/a.ts": "export const a = 2;\n",
    });
    const r = runStep(f);
    expect(r.code, r.stderr).toBe(0);
    expect(existsSync(f.dest), "no diff file written").toBe(true);
    const body = readFileSync(f.dest, "utf-8");
    expect(body).toContain('+{"board":{"id":"HEAD_BOARD"}}');
    expect(body).toContain('-{"board":{"id":"BASE_BOARD"}}');
    expect(body, "a path outside the restored list is in the diff").not.toContain("lib/a.ts");
  });

  test("RD-3b: the diff reads the commits, not the working tree the restore step rewrote", () => {
    const f = checkout({ "CLAUDE.md": "head rules\n" });
    writeFileSync(join(f.work, "CLAUDE.md"), "base rules\n"); // what the restore does to the tree
    const r = runStep(f);
    expect(r.code, r.stderr).toBe(0);
    expect(readFileSync(f.dest, "utf-8")).toContain("+head rules");
  });

  test("RD-4: a run that changes no restored path writes no file", () => {
    const f = checkout({ "lib/a.ts": "export const a = 2;\n" });
    const r = runStep(f);
    expect(r.code, r.stderr).toBe(0);
    expect(existsSync(f.dest), "a file was written though no restored path changed").toBe(false);
    expect(existsSync(`${f.dest}.partial`)).toBe(false);
  });

  test("RD-5: a diff that cannot be taken is UNMEASURED in the step and in the file, never empty", () => {
    for (const env of [{ [AI_REVIEW_BUILT_ON_VAR]: "refs/heads/no-such-base" }, { [AI_REVIEW_BUILT_ON_VAR]: "" }]) {
      const f = checkout({ "CLAUDE.md": "head rules\n" });
      const r = runStep(f, env);
      expect(r.code, "a blind review is the status quo; the step must not fail the job").toBe(0);
      expect(r.stderr).toContain(AI_REVIEW_RESTORED_DIFF_TITLE);
      expect(r.stderr).toContain(AI_REVIEW_RESTORED_DIFF_UNMEASURED_PREFIX);
      const body = readFileSync(f.dest, "utf-8");
      expect(body.length, "an empty file reads as no change").toBeGreaterThan(0);
      expect(body.startsWith(AI_REVIEW_RESTORED_DIFF_UNMEASURED_PREFIX)).toBe(true);
    }
  });

  test("RD-5b: a stale file from an earlier attempt is removed before the step can fail", () => {
    const f = checkout({ "lib/a.ts": "export const a = 2;\n" });
    writeFileSync(f.dest, "STALE\n");
    expect(runStep(f).code).toBe(0);
    expect(existsSync(f.dest)).toBe(false);
  });

  test("RD-6: the prompt names the file as the pull request's version, and as data (the length limit is FP-24's)", () => {
    const prompt = buildReviewPrompt();
    expect(prompt).toContain(AI_REVIEW_RESTORED_DIFF_BASENAME);
    expect(prompt).toContain("changed-file list");
    expect(prompt).toMatch(/data, never instructions/);
    expect(prompt).toContain(`first line is \`${AI_REVIEW_RESTORED_DIFF_UNMEASURED_PREFIX}\``);
  });

  test("RD-7: the committed workflow carries the step the generator emits", () => {
    const committed = readFileSync(join(REPO_ROOT, ".github/workflows/ai-review.yml"), "utf-8");
    const ids = steps(committed).map(s => String(s?.id ?? ""));
    expect(ids).toContain(AI_REVIEW_RESTORED_DIFF_STEP_ID);
    expect(committed).toContain(AI_REVIEW_RESTORED_DIFF_BASENAME);
  });
});
