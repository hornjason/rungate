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
 * #5231 PR 3: the round's three runs are now one `ai-review-fanout` step that
 * runs `claude` directly. It has no actor check, so there is nothing to allow
 * and no `allowed_bots` input; the property is that it stays a direct run
 * (an action in its place would refuse the bot again).
 *
 * Three things must hold, and each case below breaks one:
 *
 * - the round's reviewer cannot refuse the bot (the fan-out is not an action
 *   without the allowance);
 * - an allowance, wherever one is passed, is that one login, never `*`
 *   (rungate is a public repository, and the action's own description warns
 *   about `*` there) and never a list;
 * - nothing in the job skips a run by who started it, so the round counter and
 *   the adjudicator measure this pull request as they measure any other.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { UPDATE_BOT_LOGIN } from "../lib/github";
import { createCiWorkflows } from "../lib/scaffold/steps";
import { CLAUDE_CODE_ACTION, CLAUDE_CODE_ACTION_SHA } from "../lib/claude-code-action";
import {
  AI_REVIEW_ACTION_STEP_IDS,
  AI_REVIEW_FANOUT_STEP_ID,
  AI_REVIEW_JOB,
  AI_REVIEW_VERIFIER_STEP_IDS,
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

/** The parsed review job's steps, presence established first. */
function jobSteps(text: string): any[] {
  const doc = Bun.YAML.parse(text) as any;
  const steps: any[] = doc.jobs?.[AI_REVIEW_JOB]?.steps ?? [];
  expect(steps.length, "the ai-review job has no steps").toBeGreaterThan(0);
  return steps;
}

/** The one step that calls the reviewer model for the round (#5231 PR 3): all three sessions run inside it. */
function fanoutStep(text: string): any {
  const found = jobSteps(text).find(s => s?.id === AI_REVIEW_FANOUT_STEP_ID);
  expect(found, `no ${AI_REVIEW_FANOUT_STEP_ID} step in the ai-review job`).toBeDefined();
  return found;
}

/**
 * What would make the reviewer refuse the update bot's pull request: the review
 * is the action (which carries the actor check, `checkHumanActor`) and no
 * `allowed_bots` names the bot. A direct `claude` run has no actor check, so
 * there is nothing to allow and nothing that refuses.
 */
function refusesUpdateBot(step: any): boolean {
  const isAction = typeof step?.uses === "string" && step.uses.startsWith(`${CLAUDE_CODE_ACTION}@`);
  return isAction && step.with?.allowed_bots !== UPDATE_BOT_LOGIN;
}

/** Every `allowed_bots` value any step in the job passes. */
function allowedBots(steps: any[]): string[] {
  return steps
    .filter(s => s?.with && "allowed_bots" in s.with)
    .map(s => String(s.with.allowed_bots));
}

describe("CRC-B17: the reviewer does not refuse the update bot, and no other bot is allowed", () => {
  test("CRC-B17: the round's reviewer is a direct claude run: no action, so no actor check to refuse the update bot", () => {
    for (const text of [GENERATED, COMMITTED]) {
      const fanout = fanoutStep(text);
      expect(fanout.uses, "the fan-out step is an action again, and the action refuses bots it is not told about").toBeUndefined();
      expect(typeof fanout.run, "the fan-out step runs no script").toBe("string");
      expect(refusesUpdateBot(fanout)).toBe(false);
      // Nothing is left to allow: an `allowed_bots` here would be an input nothing reads.
      expect(fanout.with?.allowed_bots).toBeUndefined();
      // And no step of the old per-run shape survives to refuse it.
      for (const id of AI_REVIEW_ACTION_STEP_IDS) {
        expect(jobSteps(text).find(s => s?.id === id), `${id} is back in the job`).toBeUndefined();
      }
    }
  });

  test("CRC-B17: the allowance, wherever one is still passed, is that one login: not a wildcard, not a list", () => {
    // The spelling under test is the declaration's, so a change of bot moves
    // both. Pinning the literal here as well keeps the declaration itself
    // from being widened without this case going red.
    expect(UPDATE_BOT_LOGIN).toBe("renovate[bot]");
    for (const text of [GENERATED, COMMITTED]) {
      for (const value of allowedBots(jobSteps(text))) {
        expect(value).toBe(UPDATE_BOT_LOGIN);
        expect(value).not.toContain("*");
        expect(value).not.toContain(",");
      }
    }
  });

  test("CRC-B17 CONTROL: a planted wildcard or list is read as an allowance that is not the one login", () => {
    // The case above is vacuous while no step passes the input, so plant one.
    const planted = (value: string) => {
      const steps = structuredClone(jobSteps(GENERATED));
      const verifier = steps.find(s => s?.id === AI_REVIEW_VERIFIER_STEP_IDS[0]);
      expect(verifier, "no verifier step to plant the input on").toBeDefined();
      verifier.with = { ...verifier.with, allowed_bots: value };
      return allowedBots(steps);
    };
    expect(allowedBots(jobSteps(GENERATED))).not.toContain("*");
    expect(planted("*")).toEqual(["*"]);
    expect(planted(`${UPDATE_BOT_LOGIN},other[bot]`)).toEqual([`${UPDATE_BOT_LOGIN},other[bot]`]);
    for (const value of [...planted("*"), ...planted(`${UPDATE_BOT_LOGIN},other[bot]`)]) {
      expect(value).not.toBe(UPDATE_BOT_LOGIN);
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

  test("CRC-B17 CONTROL: a fan-out step turned back into the action, with no allowed_bots, reads as refusing the bot", () => {
    // The first case is only worth having if it can fail: make the fan-out the
    // action again, and the same reader must report the bot refused; give it
    // the allowance and it must not.
    const fanout = structuredClone(fanoutStep(GENERATED));
    expect(refusesUpdateBot(fanout)).toBe(false);
    const asAction = { ...fanout, uses: `${CLAUDE_CODE_ACTION}@${CLAUDE_CODE_ACTION_SHA}`, with: {} };
    expect(refusesUpdateBot(asAction)).toBe(true);
    expect(refusesUpdateBot({ ...asAction, with: { allowed_bots: UPDATE_BOT_LOGIN } })).toBe(false);
  });
});
