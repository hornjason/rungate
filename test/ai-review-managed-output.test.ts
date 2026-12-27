import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { spawnSync } from "child_process";
import { tmpdir } from "os";
import { join } from "path";

import { productionSuppression } from "../lib/ai-review-suppression";
import { managedBlockAt } from "../lib/scaffold/managed-workflow";
import {
  AI_REVIEW_FINDING_FIELDS,
  AI_REVIEW_FINDINGS_KEY,
  AI_REVIEW_SEVERITIES,
  AI_REVIEW_VERDICT_KEY,
  readAiReviewFindings,
  aiReviewScopeLine,
  aiReviewRefusal,
} from "../lib/scaffold/ai-review-findings";
import { AI_REVIEW_CHECKOUT_ROOT_VAR, AI_REVIEW_SPLIT_REPLAY_VAR } from "../lib/scaffold/ai-review-step";
import { createCiWorkflows } from "../lib/scaffold/steps";
import { withManagedOutput } from "../lib/ai-review-managed-output";

/**
 * #5253: a blocking finding on a rungate-managed ("do not edit") consumer file,
 * at lines equal to what the running rungate generates for that consumer, is
 * reported and does not block, and says rungate owns it. A hand-edited managed
 * file blocks as before; a file the check cannot compare blocks and says
 * UNMEASURED. The #4062 replay reads the same gate.
 *
 * The case that started it: a consumer pin-bump PR, AI Review round 2 (#5253), a
 * `high` finding on `.github/workflows/ai-review.yml`'s `mode=vertex` line.
 */

const WORKFLOW = ".github/workflows/ai-review.yml";
const BLOCKING_SEVERITY = Object.keys(AI_REVIEW_SEVERITIES).filter(s => AI_REVIEW_SEVERITIES[s])[0];
const scratch: string[] = [];
afterAll(() => {
  for (const d of scratch) rmSync(d, { recursive: true, force: true });
});

/** The consumer's own config: nobody's project, vertex configured, so `mode=vertex` is generated. */
const CI = {
  runner: "ubuntu-latest",
  bunVersion: "1.2.0",
  vertex: {
    project: "fixture-vertex-project",
    workloadIdentityProvider:
      "projects/111122223333/locations/global/workloadIdentityPools/fixture-pool/providers/fixture-provider",
  },
};

/** A consumer scaffolded by the code under test, so its managed files are what the generator writes. */
function consumer(topLevel: Record<string, string> = {}): string {
  const root = mkdtempSync(join(tmpdir(), "rungate-5253-"));
  scratch.push(root);
  mkdirSync(join(root, ".github", "workflows"), { recursive: true });
  mkdirSync(join(root, ".claude", "rungate"), { recursive: true });
  writeFileSync(join(root, ".claude", "rungate", "config.json"), JSON.stringify({ project: "managed-output-fixture", ci: CI }, null, 2) + "\n");
  for (const [name, body] of Object.entries(topLevel)) writeFileSync(join(root, name), body);
  createCiWorkflows(root, []);
  // The base is a commit the clone holds: the review step restores the base's config and reads the head's from git.
  git(root, "init", "-q", "-b", "work");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "base");
  git(root, "update-ref", "refs/remotes/origin/main", "HEAD");
  return root;
}

function git(root: string, ...args: string[]): string {
  const r = spawnSync("git", ["-C", root, "-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", ...args], { encoding: "utf-8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout;
}

const BASE_ENV = { GITHUB_BASE_REF: "main" };

/** The PR head commit: everything in the tree now. The base's config is then put back, as the restore step does. */
function headCommit(root: string): void {
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "head");
  git(root, "checkout", "origin/main", "--", ".claude");
}

/** The head's config, regenerating the workflows from it, so the head file is what the head's own config generates. */
function headConfig(root: string, change: (ci: Record<string, unknown>) => void): void {
  const path = join(root, ".claude", "rungate", "config.json");
  const config = JSON.parse(readFileSync(path, "utf-8"));
  change(config.ci);
  writeFileSync(path, JSON.stringify(config, null, 2) + "\n");
  createCiWorkflows(root, []);
}

const read = (root: string, file = WORKFLOW) => readFileSync(join(root, file), "utf-8");
const write = (root: string, text: string, file = WORKFLOW) => writeFileSync(join(root, file), text);

/** The 1-based line of the first line containing `needle`. */
function lineOf(text: string, needle: string): number {
  const at = text.split("\n").findIndex(l => l.includes(needle));
  if (at < 0) throw new Error(`fixture has no line containing ${needle}`);
  return at + 1;
}

function finding(file: string, line: number): Record<string, unknown> {
  const f = AI_REVIEW_FINDING_FIELDS;
  return {
    [f.severity]: BLOCKING_SEVERITY,
    [f.file]: file,
    [f.line]: line,
    [f.summary]: "mode=vertex follows mode=none, so the oauth/api-key detection never runs",
    [f.failureScenario]: "a consumer with an API key and no vertex block is read as vertex",
  };
}

const payloadOf = (f: Record<string, unknown>) =>
  JSON.stringify({ [AI_REVIEW_VERDICT_KEY]: "BLOCK", [AI_REVIEW_FINDINGS_KEY]: [f] });

/** The adjudicator as the generated step runs it: the gate `productionSuppression` assembles. */
function adjudicate(root: string, f: Record<string, unknown>, env: Record<string, string | undefined> = BASE_ENV) {
  const { splitDemotion, linesOf } = productionSuppression(undefined, root, env);
  return readAiReviewFindings(payloadOf(f), undefined, null, linesOf, undefined, null, splitDemotion);
}

describe("#5253: a finding on unchanged rungate-managed output does not block", () => {
  test("fixture: the generated file opens with the managed banner and carries mode=vertex", () => {
    const root = consumer();
    expect(read(root).split("\n").slice(0, 3).some(l => l.startsWith("# Managed by rungate"))).toBe(true);
    expect(read(root)).toContain("mode=vertex");
  });

  test("unchanged managed output: CLEAN, still reported, rungate named as the owner, the move counted", () => {
    const root = consumer();
    const r = adjudicate(root, finding(WORKFLOW, lineOf(read(root), "mode=vertex")));
    expect(r.outcome).toBe("CLEAN");
    expect(r.blocked).toBe(false);
    expect(r.blockingReported).toEqual([]);
    expect(r.reported, "the finding was dropped, not demoted: no thread would be posted").toHaveLength(1);
    const text = r.detail.join("\n");
    expect(text).toContain("rungate");
    expect(text).toContain("5253");
    expect(text).not.toContain("UNMEASURED");
    expect(aiReviewScopeLine(r)).toContain("moved off blocking: 1,");
  });

  test("a consumer that declares .bun-version and tsconfig.json: its unchanged output is still compared to a twin generated WITH them", () => {
    const root = consumer({ ".bun-version": "1.2.3\n", "tsconfig.json": "{}\n" });
    const text = read(root);
    expect(text, "the fixture must make the generator read .bun-version").toContain(".bun-version");
    const r = adjudicate(root, finding(WORKFLOW, lineOf(text, "mode=vertex")));
    expect(r.outcome).toBe("CLEAN");
    expect(r.blockingReported).toEqual([]);
    expect(aiReviewScopeLine(r)).toContain("moved off blocking: 1,");
  });

  test("a hand-edited line inside the cited job: blocks as today", () => {
    const root = consumer();
    const text = read(root);
    const line = lineOf(text, "mode=vertex");
    const edited = text.split("\n");
    edited[line - 1] = `${edited[line - 1]} # edited by hand`;
    write(root, edited.join("\n"));
    const r = adjudicate(root, finding(WORKFLOW, line));
    expect(r.outcome).toBe("BLOCKED");
    expect(r.blockingReported).toHaveLength(1);
    expect(aiReviewScopeLine(r)).toContain("moved off blocking: 0,");
  });

  test("a hand edit in the same job but another line: the job no longer equals the generated one, blocks", () => {
    const root = consumer();
    const text = read(root);
    const line = lineOf(text, "mode=vertex");
    const lines = text.split("\n");
    // The first line of the cited job's own block, which is not the cited line.
    const block = managedBlockAt(text, line);
    expect(block).not.toBeNull();
    lines.splice(block!.start - 1 + 1, 0, "    # a hand-added line");
    write(root, lines.join("\n"));
    const r = adjudicate(root, finding(WORKFLOW, lineOf(lines.join("\n"), "mode=vertex")));
    expect(r.outcome).toBe("BLOCKED");
  });

  test("a hand edit in ANOTHER job makes the whole file the consumer's: the cited job's finding blocks", () => {
    const root = consumer();
    const text = read(root);
    const line = lineOf(text, "mode=vertex");
    write(root, text + "\n  consumer-job:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo hi\n");
    const r = adjudicate(root, finding(WORKFLOW, line));
    expect(r.outcome).toBe("BLOCKED");
    expect(r.detail.join("\n")).not.toContain("UNMEASURED");
  });

  test("a pin bump in the head's config: the twin is generated with the head's pin, so the bumped file is CLEAN", () => {
    const root = consumer();
    headConfig(root, ci => { ci.reviewPin = "0.8.77"; });
    const text = read(root);
    expect(text).toContain("0.8.77");
    headCommit(root);
    // The base's config is in the tree and has no pin: without the head's pin the twin differs and blocks.
    const r = adjudicate(root, finding(WORKFLOW, lineOf(text, "mode=vertex")));
    expect(r.outcome).toBe("CLEAN");
    expect(r.managedOwnedReported).toHaveLength(1);
  });

  test("a head config that changes another key, with the output edited to match: blocks (only the pin is read from the head)", () => {
    const root = consumer();
    headConfig(root, ci => { ci.reviewPin = "0.8.77"; ci.runner = "self-hosted-fixture"; });
    const text = read(root);
    headCommit(root);
    const r = adjudicate(root, finding(WORKFLOW, lineOf(text, "mode=vertex")));
    expect(r.outcome).toBe("BLOCKED");
  });

  test("#3323's shape: the head bumps package.json's rungate pin and changes bun.lock and .claude/: CLEAN, and the same shape with a hand edit blocks", () => {
    const pkg = (v: string) => JSON.stringify({ name: "consumer-fixture", version: "1.0.0", devDependencies: { rungate: v } }, null, 2) + "\n";
    const shaped = (edit: boolean) => {
      const root = consumer({ "package.json": pkg("0.8.73"), "bun.lock": "lock 1\n" });
      writeFileSync(join(root, "package.json"), pkg("0.8.76"));
      writeFileSync(join(root, "bun.lock"), "lock 2\n");
      mkdirSync(join(root, ".claude", "commands"), { recursive: true });
      writeFileSync(join(root, ".claude", "commands", "work-loop.md"), "changed\n");
      createCiWorkflows(root, []);
      const text = read(root);
      const line = lineOf(text, "mode=vertex");
      if (edit) write(root, text.split("\n").map((l, i) => (i === line - 1 ? `${l} # by hand` : l)).join("\n"));
      headCommit(root);
      return { root, line };
    };
    const clean = shaped(false);
    const r = adjudicate(clean.root, finding(WORKFLOW, clean.line));
    expect(r.outcome).toBe("CLEAN");
    expect(r.managedOwnedReported).toHaveLength(1);
    const edited = shaped(true);
    expect(adjudicate(edited.root, finding(WORKFLOW, edited.line)).outcome).toBe("BLOCKED");
  });

  test("rungate's own repository (the base holds lib/scaffold/steps.ts): a regenerated workflow never demotes, and does not say UNMEASURED", () => {
    const root = consumer();
    const text = read(root);
    mkdirSync(join(root, "lib", "scaffold"), { recursive: true });
    writeFileSync(join(root, "lib", "scaffold", "steps.ts"), "export const x = 1;\n");
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "base2");
    git(root, "update-ref", "refs/remotes/origin/main", "HEAD");
    writeFileSync(join(root, "touch.txt"), "x\n");
    headCommit(root);
    const r = adjudicate(root, finding(WORKFLOW, lineOf(text, "mode=vertex")));
    expect(r.outcome).toBe("BLOCKED");
    expect(r.detail.join("\n")).not.toContain("UNMEASURED");
  });

  test("a head whose config cannot be read: blocks, and the verdict itself says UNMEASURED", () => {
    const root = consumer();
    const text = read(root);
    git(root, "rm", "-q", "--cached", ".claude/rungate/config.json");
    git(root, "commit", "-q", "-m", "head without config");
    const r = adjudicate(root, finding(WORKFLOW, lineOf(text, "mode=vertex")));
    expect(r.outcome).toBe("BLOCKED");
    expect(aiReviewRefusal(r)).toContain("managed-output check was UNMEASURED for 1");
  });

  test("a head that adds a top-level input (.bun-version) and regenerates to match: the twin uses the BASE's input, so it blocks", () => {
    const root = consumer();
    writeFileSync(join(root, ".bun-version"), "1.2.4\n");
    createCiWorkflows(root, []);
    const text = read(root);
    expect(text, "the fixture must make the generator read .bun-version").toContain(".bun-version");
    headCommit(root);
    const r = adjudicate(root, finding(WORKFLOW, lineOf(text, "mode=vertex")));
    expect(r.outcome).toBe("BLOCKED");
    expect(r.detail.join("\n")).not.toContain("UNMEASURED");
  });

  test("no base ref (a merge-group run): blocks and says UNMEASURED", () => {
    const root = consumer();
    const r = adjudicate(root, finding(WORKFLOW, lineOf(read(root), "mode=vertex")), {});
    expect(r.outcome).toBe("BLOCKED");
    expect(r.detail.join("\n")).toContain("UNMEASURED");
  });

  test("the scope line says UNMEASURED for findings the check could not compare", () => {
    const root = consumer();
    const other = ".github/workflows/not-generated.yml";
    write(root, read(root), other);
    const r = adjudicate(root, finding(other, lineOf(read(root), "mode=vertex")));
    expect(aiReviewScopeLine(r)).toContain("managed-output check UNMEASURED, so these findings kept blocking: 1, ");
  });

  test("a file with no managed banner is the consumer's own: blocks, and says nothing of UNMEASURED", () => {
    const root = consumer();
    const own = ".github/workflows/own.yml";
    write(root, "name: own\non: push\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo mode=vertex\n", own);
    const r = adjudicate(root, finding(own, 7));
    expect(r.outcome).toBe("BLOCKED");
    expect(r.detail.join("\n")).not.toContain("UNMEASURED");
  });

  test("a managed file the generator does not write: blocks and says UNMEASURED", () => {
    const root = consumer();
    const other = ".github/workflows/not-generated.yml";
    write(root, read(root), other);
    const r = adjudicate(root, finding(other, lineOf(read(root), "mode=vertex")));
    expect(r.outcome).toBe("BLOCKED");
    expect(r.detail.join("\n")).toContain("UNMEASURED");
  });

  test("a config the generator cannot read: blocks and says UNMEASURED", () => {
    const root = consumer();
    const line = lineOf(read(root), "mode=vertex");
    writeFileSync(join(root, ".claude", "rungate", "config.json"), "{ not json");
    const r = adjudicate(root, finding(WORKFLOW, line));
    expect(r.outcome).toBe("BLOCKED");
    expect(r.detail.join("\n")).toContain("UNMEASURED");
  });

  test("a split reply on the thread does not drop the managed-output UNMEASURED flag", () => {
    const gate = withManagedOutput(
      () => ({ demote: false, splitReplied: true, reason: "split reply names it" }),
      () => ({ demote: false, unmeasured: true, reason: "UNMEASURED: twin not read" }),
    )!;
    const d = gate({});
    expect(d.unmeasured).toBe(true);
    expect(d.splitReplied).toBe(true);
    expect(d.reason).toContain("split reply names it");
    expect(d.reason).toContain("UNMEASURED");
  });

  test("no checkout named: nothing is read, nothing demoted", () => {
    const { splitDemotion } = productionSuppression(undefined, null);
    expect(splitDemotion).toBeNull();
  });

  test("#4062: the replay (every other gate dropped) reads the same check", () => {
    const root = consumer();
    const line = lineOf(read(root), "mode=vertex");
    const file = join(root, "payload.json");
    writeFileSync(file, payloadOf(finding(WORKFLOW, line)));
    const run = (env: Record<string, string>) => {
      const r = spawnSync("bun", [join(import.meta.dir, "..", "scripts", "ai-review-findings.ts"), file], {
        encoding: "utf-8",
        env: { ...process.env, [AI_REVIEW_CHECKOUT_ROOT_VAR]: root, [AI_REVIEW_SPLIT_REPLAY_VAR]: "1", ...BASE_ENV, ...env },
      });
      return { code: r.status ?? -1, out: `${r.stdout}${r.stderr}` };
    };
    const replay = run({});
    expect(replay.out).toContain("owned by rungate (unchanged managed output) and moved off blocking: 1");
    expect(replay.code, replay.out).toBe(0);
    // The control: break the file and the same replay blocks.
    write(root, read(root).replace("mode=vertex", "mode=vertex2"));
    const edited = run({});
    expect(edited.code, edited.out).not.toBe(0);
  });
});
