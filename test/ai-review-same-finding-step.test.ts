/**
 * #4196 (slice 2 of #4106): the generated ai-review step asks the verifier group
 * whether a reworded re-raise is the same finding as a split one, gathers each
 * verifier's own answers into a flat directory, and names that directory for the
 * suppression read. At main nothing set `AI_REVIEW_SAME_FINDING_BALLOT_DIR`, so
 * `sameFindingVerifierFromBallots` was never handed a verifier in production.
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SAME_FINDING_BALLOT_DIR_VAR } from "../lib/ai-review-split";
import {
  AI_REVIEW_BALLOT_DIR_ENV,
  AI_REVIEW_SAME_FINDING_BASENAME,
  AI_REVIEW_SAME_FINDING_BALLOT_DIR_ENV,
  AI_REVIEW_SAME_FINDING_DIR_EXPRESSION,
  AI_REVIEW_SAME_FINDING_STEP_ID,
  AI_REVIEW_VERIFIER_GROUP_SIZE,
  buildSameFindingCollectScript,
  buildVerifierPrompt,
} from "../lib/scaffold/ai-review-step";

const REPO = join(import.meta.dir, "..");
const WORKFLOW = join(REPO, ".github", "workflows", "ai-review.yml");

/** Every step of every job, in the workflow the scaffold committed. */
function steps(): Array<{ id?: string; env?: Record<string, string> }> {
  const doc = Bun.YAML.parse(readFileSync(WORKFLOW, "utf8")) as any;
  return Object.values(doc.jobs as Record<string, any>).flatMap(j => (j.steps ?? []) as any[]);
}

describe("#4196: the same-finding ballot directory is wired in the generated workflow", () => {
  test("the variable name here is the one the suppression reader looks up", () => {
    expect(AI_REVIEW_SAME_FINDING_BALLOT_DIR_ENV).toBe(SAME_FINDING_BALLOT_DIR_VAR);
  });

  test("the two steps that read the suppression gate get it from the collect step's output", () => {
    const setting = steps().filter(s => s.env && AI_REVIEW_SAME_FINDING_BALLOT_DIR_ENV in s.env);
    expect(setting.map(s => s.id).sort()).toEqual(["ai-review-run", "ai-review-threads"]);
    for (const s of setting) expect(s.env![AI_REVIEW_SAME_FINDING_BALLOT_DIR_ENV]).toBe(AI_REVIEW_SAME_FINDING_DIR_EXPRESSION);
    expect(steps().some(s => s.id === AI_REVIEW_SAME_FINDING_STEP_ID)).toBe(true);
  });

  test("each verifier's prompt names only its own directory for the same-finding file", () => {
    for (let n = 1; n <= AI_REVIEW_VERIFIER_GROUP_SIZE; n++) {
      const named = [...buildVerifierPrompt(n).matchAll(new RegExp(`/(verifier-\\d+)/${AI_REVIEW_SAME_FINDING_BASENAME}`, "g"))].map(m => m[1]);
      expect(named, `verifier ${n}`).toEqual([`verifier-${n}`]);
    }
  });
});

describe("#4196: the collect step copies each verifier's own vote and nothing else", () => {
  function run(setup: (ballots: string) => void): { files: string[]; out: string } {
    const root = mkdtempSync(join(tmpdir(), "rg-4196-collect-"));
    try {
      const ballots = join(root, "ballots");
      for (let k = 1; k <= AI_REVIEW_VERIFIER_GROUP_SIZE; k++) mkdirSync(join(ballots, `verifier-${k}`), { recursive: true });
      setup(ballots);
      const output = join(root, "output.txt");
      writeFileSync(output, "");
      const script = join(root, "collect.sh");
      writeFileSync(script, buildSameFindingCollectScript());
      const r = Bun.spawnSync(["bash", "-e", script], {
        cwd: root,
        env: { PATH: process.env.PATH ?? "", [AI_REVIEW_BALLOT_DIR_ENV]: ballots, GITHUB_OUTPUT: output, RUNNER_TEMP: root },
      });
      expect(r.exitCode).toBe(0);
      let files: string[] = [];
      try {
        const published = /^same_finding_dir=(.*)$/m.exec(readFileSync(output, "utf8"))?.[1] ?? "";
        files = readdirSync(published).sort();
      } catch {
        files = [];
      }
      return { files, out: readFileSync(output, "utf8") };
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  test("three files are gathered as verifier-1..3.json and the directory is published", () => {
    const r = run(b => {
      for (let k = 1; k <= 3; k++) writeFileSync(join(b, `verifier-${k}`, AI_REVIEW_SAME_FINDING_BASENAME), `{"pairs":[]}`);
    });
    expect(r.files).toEqual(["verifier-1.json", "verifier-2.json", "verifier-3.json"]);
    expect(r.out).toMatch(/^same_finding_dir=.*\/ai-review-same-finding\.[A-Za-z0-9]+\n$/);
  });

  test("a missing file and a symlink are not gathered", () => {
    const r = run(b => {
      writeFileSync(join(b, "verifier-1", AI_REVIEW_SAME_FINDING_BASENAME), `{"pairs":[]}`);
      writeFileSync(join(b, "elsewhere.json"), `{"pairs":[]}`);
      symlinkSync(join(b, "elsewhere.json"), join(b, "verifier-2", AI_REVIEW_SAME_FINDING_BASENAME));
      // verifier-3 wrote none.
    });
    expect(r.files).toEqual(["verifier-1.json"]);
  });

  test("files planted where the old flat directory sat are not published: a verifier cannot supply another's vote", () => {
    const r = run(b => {
      writeFileSync(join(b, "verifier-1", AI_REVIEW_SAME_FINDING_BASENAME), `{"pairs":[]}`);
      mkdirSync(join(b, "same-finding"), { recursive: true });
      for (const k of [2, 3]) writeFileSync(join(b, "same-finding", `verifier-${k}.json`), `{"pairs":[]}`);
    });
    expect(r.files).toEqual(["verifier-1.json"]);
  });

  test("a vote written in another verifier's directory is not taken for this one", () => {
    const r = run(b => {
      writeFileSync(join(b, "verifier-1", AI_REVIEW_SAME_FINDING_BASENAME), `{"pairs":[]}`);
      writeFileSync(join(b, "verifier-1", "verifier-2.json"), `{"pairs":[]}`);
    });
    expect(r.files).toEqual(["verifier-1.json"]);
  });
});
