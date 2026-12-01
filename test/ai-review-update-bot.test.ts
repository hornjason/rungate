/**
 * CRC-B17 (#3111, ADR-031 decision 3): the generated AI review reviews a
 * pull request the update bot opened as it reviews any other.
 *
 * At the review action's pinned commit, `checkHumanActor` refuses an actor
 * whose account type is not `User` unless `allowed_bots` names it, and the
 * input defaults to the empty string. So every reviewer run on a pull request
 * Renovate opened failed before the review began. The fix is one input on the
 * action step, naming one bot, spelled from `UPDATE_BOT_LOGIN` in
 * `lib/github.ts`, the declaration every generated flow that meets that bot
 * reads.
 *
 * Three things must hold, and each case below breaks one:
 *
 * - every one of the round's reviewer runs is told (a round is three runs
 *   merged, and one run that was refused fails the round);
 * - the list is that one login, never `*` (rungate is a public repository,
 *   and the action's own description warns about `*` there) and never a list;
 * - nothing in the job skips a run by who started it, so the round counter and
 *   the adjudicator measure this pull request as they measure any other.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { UPDATE_BOT_LOGIN } from "../lib/github";
import { createCiWorkflows } from "../lib/scaffold/steps";
import {
  AI_REVIEW_ACTION_STEP_IDS,
  AI_REVIEW_JOB,
  AI_REVIEW_RUNS,
  AI_REVIEW_WORKFLOW_FILE,
} from "../lib/scaffold/ai-review-step";

const FIXTURE_CI = {
  runner: "ubuntu-latest",
  bunVersion: "1.2.0",
  vertex: {
    project: "fixture-vertex-project",
    workloadIdentityProvider:
      "projects/111122223333/locations/global/workloadIdentityPools/fixture-pool/providers/fixture-provider",
  },
};

const scratch: string[] = [];
afterAll(() => {
  while (scratch.length) rmSync(scratch.pop()!, { recursive: true, force: true });
});

let GENERATED = "";
beforeAll(() => {
  const project = mkdtempSync(join(tmpdir(), "ai-review-update-bot-"));
  scratch.push(project);
  mkdirSync(join(project, ".claude", "rungate"), { recursive: true });
  writeFileSync(
    join(project, ".claude", "rungate", "config.json"),
    JSON.stringify({ project: "ai-review-fixture", ci: FIXTURE_CI }, null, 2) + "\n",
  );
  createCiWorkflows(project, []);
  GENERATED = readFileSync(join(project, ".github", "workflows", AI_REVIEW_WORKFLOW_FILE), "utf-8");
});

const COMMITTED = readFileSync(
  join(import.meta.dir, "..", ".github", "workflows", AI_REVIEW_WORKFLOW_FILE),
  "utf-8",
);

/** What a condition keyed to who started the run would contain. */
const ACTOR_CONDITION = /github\.actor|github\.triggering_actor|sender|user\.type|pull_request\.user|\[bot\]/;

/** The parsed review job's reviewer action steps, one per run, presence established first. */
function reviewerSteps(text: string): any[] {
  const doc = Bun.YAML.parse(text) as any;
  const steps: any[] = doc.jobs?.[AI_REVIEW_JOB]?.steps ?? [];
  expect(steps.length, "the ai-review job has no steps").toBeGreaterThan(0);
  const found = AI_REVIEW_ACTION_STEP_IDS.map(id => steps.find(s => s?.id === id));
  expect(AI_REVIEW_ACTION_STEP_IDS.length, "the round plans no runs").toBe(AI_REVIEW_RUNS);
  found.forEach((s, i) => expect(s, `no reviewer step for run ${i + 1}`).toBeDefined());
  return found;
}

describe("CRC-B17: the review action is told the update bot is allowed, and no other bot", () => {
  test("CRC-B17: every reviewer run in the generated job passes allowed_bots naming the update bot", () => {
    for (const [i, run] of reviewerSteps(GENERATED).entries()) {
      expect(run.with?.allowed_bots, `run ${i + 1} passes no allowed_bots, so the action refuses ${UPDATE_BOT_LOGIN}`).toBe(
        UPDATE_BOT_LOGIN,
      );
    }
  });

  test("CRC-B17: this repository's committed job passes it in every run too", () => {
    for (const [i, run] of reviewerSteps(COMMITTED).entries()) {
      expect(run.with?.allowed_bots, `committed run ${i + 1}`).toBe(UPDATE_BOT_LOGIN);
    }
  });

  test("CRC-B17: the allowance is that one login: not a wildcard, not a list", () => {
    // The spelling under test is the declaration's, so a change of bot moves
    // both. Pinning the literal here as well keeps the declaration itself
    // from being widened without this case going red.
    expect(UPDATE_BOT_LOGIN).toBe("renovate[bot]");
    for (const text of [GENERATED, COMMITTED]) {
      for (const run of reviewerSteps(text)) {
        const value = String(run.with?.allowed_bots ?? "");
        expect(value).not.toContain("*");
        expect(value).not.toContain(",");
        expect(value.length).toBeGreaterThan(0);
      }
    }
  });

  test("CRC-B17: no step or job is skipped by who started the run, so the round is measured as for any pull request", () => {
    const doc = Bun.YAML.parse(GENERATED) as any;
    const job = doc.jobs?.[AI_REVIEW_JOB];
    const steps: any[] = job?.steps ?? [];
    // Presence first: a job with no steps has no conditions, and an empty
    // list of violations over it would read as clean.
    expect(steps.length, "the case read no steps").toBeGreaterThan(1);
    const conditions: string[] = [String(job?.if ?? ""), ...steps.map(s => String(s?.if ?? ""))];
    for (const c of conditions) {
      expect(c, "a condition keyed to the actor would skip the bot's pull request").not.toMatch(ACTOR_CONDITION);
    }
  });

  test("CRC-B17 CONTROL: the actor-condition detector catches a planted condition", () => {
    expect("github.actor != 'renovate[bot]'").toMatch(ACTOR_CONDITION);
    expect("github.event.pull_request.user.type == 'User'").toMatch(ACTOR_CONDITION);
    expect("github.event_name == 'pull_request'").not.toMatch(ACTOR_CONDITION);
  });

  test("CRC-B17 CONTROL: a job whose reviewer steps lose the input reads as refused", () => {
    // The assertion above is only worth having if it can fail: strip the line
    // from the generated text and the same reader must report the input gone.
    const stripped = GENERATED.split("\n")
      .filter(l => !/^\s+allowed_bots:/.test(l))
      .join("\n");
    expect(stripped.length).toBeLessThan(GENERATED.length);
    for (const run of reviewerSteps(stripped)) {
      expect(run.with?.allowed_bots).toBeUndefined();
    }
  });
});
