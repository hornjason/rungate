/**
 * ai-review-credentialed-job.test.ts — the reviewer that actually runs (#631).
 *
 * Covers AC-1, AC-2, AC-3, AC-6, AC-6b, and the `model pin` / `no conditional`
 * / `mode exclusivity` cases the issue's AC-7 and AC-8 name by pattern.
 *
 * #630 shipped the auth-detect step and the UNMEASURED branch for mode `none`.
 * It said nothing about the other three modes, so a repository WITH a
 * credential got a green "AI Review" check having reviewed nothing. This file
 * is about the steps that close that door: a SHA-pinned vertex auth step and a
 * SHA-pinned `anthropics/claude-code-action`, each credential reaching the
 * action only in its own mode, one pinned model, and a prompt that names the
 * findings payload through the module's own constants.
 *
 * ## Why the generated FILE and not only the builder
 *
 * Every AC here is a claim about `.github/workflows/ai-review.yml`, so the
 * fixture scaffolds a project and reads the file back through a YAML parser —
 * which is what GitHub does. Asserting on the builder's string alone would be
 * asserting that a template literal contains what the template literal
 * contains (`.claude/rules/checks-must-be-able-to-fail.md`, third shape), and
 * would not notice a block scalar that mangles the prompt.
 *
 * ## Why presence is asserted before anything is compared
 *
 * An absent step makes "no `if:` on the review step" vacuously true, and
 * deleting the step is the cheapest repair for a failing case — so it would
 * certify the regression it exists to catch (#518). Presence is its own
 * assertion in every block below.
 *
 * ## Why the interpolation cases MUTATE the module
 *
 * AC-6b says the prompt names the findings path and key by interpolating the
 * exported constants. `expect(prompt).toContain(AI_REVIEW_FINDINGS_PATH_VAR)` is
 * satisfied by a prompt with the value typed into it a second time — the
 * assertion passes over exactly the duplication the AC forbids. So the cases
 * build a copy of `lib/scaffold/ai-review-step.ts` with the constant changed,
 * import it from a temp directory, and require the rendered prompt to move
 * with it. The input on which the mutant and the original differ, named rather
 * than assumed: the constant's own value.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { createCiWorkflows } from "../lib/scaffold/steps";
import {
  AI_REVIEW_FANOUT_STEP_ID,
  AI_REVIEW_FANOUT_ARGS_VAR,
  AI_REVIEW_FANOUT_PROMPT_VAR,
  AI_REVIEW_FANOUT_CLAUDE_VAR,
  AI_REVIEW_CONFINE_STEP_ID,
  AI_REVIEW_CONFINE_DENY_OUTPUT,
  AI_REVIEW_CREDS_RELOCATE_STEP_ID,
  AI_REVIEW_CREDS_DENY_OUTPUT,
  AI_REVIEW_VERIFIER_STEP_IDS,
  AI_REVIEW_VERIFIER_GROUP_SIZE,
  AI_REVIEW_VERIFIERS_STEP_ID,
  aiReviewVerifierEnvVar,
  AI_REVIEW_AUTH_PRECEDENCE,
  AI_REVIEW_AUTH_STEP_ID,
  AI_REVIEW_PREPARE_STEP_ID,
  AI_REVIEW_PROMPT_PATH_EXPRESSIONS,
  AI_REVIEW_PROMPT_INPUT,
  AI_REVIEW_PROMPT_STEP_ID,
  promptTextOfScript,
  AI_REVIEW_FINDINGS_KEY,
  AI_REVIEW_FINDINGS_PATH_VAR,
  AI_REVIEW_JOB,
  AI_REVIEW_MODEL,
  AI_REVIEW_RUN_STEP_ID,
  AI_REVIEW_VERTEX_AUTH_STEP_ID,
  AI_REVIEW_WORKFLOW_FILE,
  MODEL_FAMILY_ALIASES,
  buildReviewPrompt,
  buildReviewRunStep,
  modelAliasViolations,
  vertexCiConfig,
  type VertexCiDecision,
  AI_REVIEW_MERGE_STEP_ID,
  AI_REVIEW_BASELINE_STEP_ID,
  AI_REVIEW_CLAUDE_INSTALL_STEP_ID,
  AI_REVIEW_CLAUDE_INSTALL_PATH_INPUT,
  AI_REVIEW_CLAUDE_CODE_VERSION_VAR,
  AI_REVIEW_PROMPT_GIVEN_VAR,
} from "../lib/scaffold/ai-review-step";
import { closureText, writeMutantClosure } from "./helpers/ai-review-scaffold-modules";
import { CLAUDE_CODE_ACTION, CLAUDE_CODE_ACTION_INSTALLS, CLAUDE_CODE_ACTION_SHA } from "../lib/claude-code-action";
import { GOOGLE_AUTH_ACTION, GOOGLE_AUTH_ACTION_SHA } from "../lib/google-auth-action";
import { UPDATE_BOT_LOGIN } from "../lib/github";
import { actionRef } from "../lib/workflow-actions";
import { declaredBunVersion, setupBunEnv, setupBunWith } from "../lib/bun-version";

/**
 * The fixture's `ci` block, and the one reading of it every case shares.
 *
 * `ci.vertex` declares only the two REQUIRED fields, so the harness defaults
 * for `region` and `model` are the ones under test here — a fixture that
 * named a model would make `AI_REVIEW_MODEL` unreachable from this file and
 * the AC-6 cases below would be asserting their own input.
 *
 * The values are nobody's: `test/ai-review-wif.test.ts` greps `lib/` for this
 * repository's real project and provider, and a fixture carrying them would
 * defeat that case.
 */
const FIXTURE_CI = {
  runner: "ubuntu-latest",
  bunVersion: "1.2.0",
  vertex: {
    project: "fixture-vertex-project",
    workloadIdentityProvider:
      "projects/111122223333/locations/global/workloadIdentityPools/fixture-pool/providers/fixture-provider",
  },
};

const VERTEX: VertexCiDecision = vertexCiConfig(FIXTURE_CI);
/**
 * `setupBunWith` is read from the PROJECT the case compares against, not from
 * this repository (#1013). `declaredBunVersion` prefers `.bun-version` over
 * `ci.bunVersion`, and the fixture scaffolded below declares only the second —
 * so a reference taken here would differ from the generated file for a reason
 * that is about the two fixtures rather than about the step.
 */
function REFS(root: string) {
  return {
    checkout: actionRef("actions/checkout"),
    auth: actionRef(GOOGLE_AUTH_ACTION),
    review: actionRef(CLAUDE_CODE_ACTION),
    updateBot: UPDATE_BOT_LOGIN,
    setupBun: actionRef("oven-sh/setup-bun"),
    uploadArtifact: actionRef("actions/upload-artifact"),
    setupBunWith: setupBunWith(declaredBunVersion(root), "    "),
    setupBunEnv: setupBunEnv("  "),
    claudeCodeVersion: CLAUDE_CODE_ACTION_INSTALLS.version,
  };
}

/**
 * The GENERATING version (#1013). This file compares the builder's output to a
 * REAL scaffold, so the two have to be driven with the same version — a
 * fixture would make the comparison fail for a reason that is not about the
 * prompt it is checking.
 */
function harnessVersion(): string {
  const pkg = JSON.parse(readFileSync(join(import.meta.dir, "..", "package.json"), "utf-8"));
  return String(pkg.version);
}

// The closure, not the one file: code that moves into a sibling stays in view (#3191).
const source = closureText();

const SHA40 = /^[0-9a-f]{40}$/;

const scratch: string[] = [];
afterAll(() => {
  while (scratch.length) rmSync(scratch.pop()!, { recursive: true, force: true });
});

function scratchDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  scratch.push(dir);
  return dir;
}

// ── The generated file ───────────────────────────────────────────────────

let PROJECT = "";
const generated = () =>
  readFileSync(join(PROJECT, ".github", "workflows", AI_REVIEW_WORKFLOW_FILE), "utf-8");

/** The parsed `ai-review` job's step list, with presence established first. */
function steps(): any[] {
  const doc = Bun.YAML.parse(generated()) as any;
  expect(Object.keys(doc.jobs ?? {}), "the ai-review job is gone").toContain(AI_REVIEW_JOB);
  const list = doc.jobs[AI_REVIEW_JOB].steps;
  expect(Array.isArray(list), "the job declares no steps").toBe(true);
  return list as any[];
}

function step(id: string): any {
  const found = steps().find(s => s && s.id === id);
  expect(found, `no step with id ${id} in the generated job:\n${generated()}`).toBeDefined();
  return found;
}

/**
 * #5231 PR 3: the round's three reviewer sessions are one direct `claude` step
 * (`ai-review-fanout`), so the only action invocations left in the job are the
 * verifiers. The per-invocation counts below are counted against this.
 */
const ACTION_INVOCATIONS = 0;

/**
 * #5255: the verifiers are no longer action invocations either. The group is ONE
 * direct `claude` step (`ai-review-verifiers`) that starts its sessions at once,
 * so each verifier is a set of env vars (args, prompt, ballot directory) on that
 * step. A verifier slot is `{ id, env, args }`, `id` being its ballot slot.
 */
function verifiersStep(list: any[] = steps()): any {
  const found = list.find(s => s?.id === AI_REVIEW_VERIFIERS_STEP_ID);
  expect(found, `no ${AI_REVIEW_VERIFIERS_STEP_ID} step in the generated job`).toBeDefined();
  expect(found.env, `${AI_REVIEW_VERIFIERS_STEP_ID} has no env: the sessions would run with no credential`).toBeDefined();
  expect(found.uses, `${AI_REVIEW_VERIFIERS_STEP_ID} is an action again`).toBeUndefined();
  expect(typeof found.run, `${AI_REVIEW_VERIFIERS_STEP_ID} runs no script`).toBe("string");
  return found;
}

/** The verifier slots of the one verifiers step, each with its own args from the step's env. */
function verifierSteps(list: any[] = steps()): { id: string; env: Record<string, any>; args: string }[] {
  const env = verifiersStep(list).env as Record<string, any>;
  expect(AI_REVIEW_VERIFIER_STEP_IDS).toHaveLength(AI_REVIEW_VERIFIER_GROUP_SIZE);
  return AI_REVIEW_VERIFIER_STEP_IDS.map((id, i) => {
    const args = env[aiReviewVerifierEnvVar("ARGS", i + 1)];
    expect(args, `no args reach verifier ${i + 1}`).toBeDefined();
    return { id, env, args: String(args) };
  });
}

/** The fan-out step's env, presence of the step and of an env block established first. */
function fanoutEnv(list: any[] = steps()): Record<string, any> {
  const fanout = list.find(s => s?.id === AI_REVIEW_FANOUT_STEP_ID);
  expect(fanout, `no ${AI_REVIEW_FANOUT_STEP_ID} step in the job`).toBeDefined();
  expect(fanout.env, "the fan-out step has no env: the sessions would run with no credential").toBeDefined();
  return fanout.env;
}

beforeAll(() => {
  PROJECT = scratchDir("ai-review-credentialed-");
  mkdirSync(join(PROJECT, ".claude", "rungate"), { recursive: true });
  writeFileSync(
    join(PROJECT, ".claude", "rungate", "config.json"),
    JSON.stringify(
      { project: "ai-review-fixture", ci: FIXTURE_CI },
      null,
      2,
    ) + "\n",
  );
  createCiWorkflows(PROJECT, []);
});

// ── The mutant ───────────────────────────────────────────────────────────
//
// A copy of the module with one constant replaced, written OUTSIDE the repo
// and imported from there. Running it from there also re-proves what
// `test/ai-review-scaffold.test.ts` asserts: the module has no relative
// imports, so a mutant cannot die on module resolution and read as a refusal.

interface Mutant {
  buildReviewPrompt: () => string;
  buildReviewRunStep: (
    vertex: VertexCiDecision,
    refs: ReturnType<typeof REFS>,
    version: string,
    indent?: string,
  ) => string;
}

let mutantSeq = 0;

async function mutate(name: string, from: string, to: string): Promise<Mutant> {
  const needle = `export const ${name} = ${JSON.stringify(from)}`;
  const count = source.split(needle).length - 1;
  if (count !== 1) {
    throw new Error(
      `could not build the mutant: \`${needle}\` appears ${count} times in ` +
        `lib/scaffold/ai-review-step.ts`,
    );
  }
  const copy = writeMutantClosure({
    mutate: s => s.replace(needle, `export const ${name} = ${JSON.stringify(to)}`),
    dir: scratchDir(`ai-review-mutant-${mutantSeq++}-`),
  });
  return (await import(copy.entry)) as Mutant;
}

// ── AC-1: vertex, authenticated by a pinned action and used by a pinned one ──

describe("AC-1: the job authenticates vertex and runs the review, both SHA-pinned", () => {
  test("AC-1: the vertex auth step is a SHA-pinned google-github-actions/auth", () => {
    const auth = step(AI_REVIEW_VERTEX_AUTH_STEP_ID);
    expect(GOOGLE_AUTH_ACTION_SHA, "the pin is not a 40-character commit sha").toMatch(SHA40);
    expect(auth.uses, "the vertex auth step is not pinned to a commit").toBe(
      `${GOOGLE_AUTH_ACTION}@${GOOGLE_AUTH_ACTION_SHA}`,
    );
    // A tag pin is a mutable pin: the same tag can point at new code tomorrow.
    expect(auth.uses).not.toMatch(/@v\d/);
  });

  test("AC-1: the job holds no anthropics/claude-code-action invocation: the fan-out and the verifiers are direct claude runs", () => {
    // #5255. The pin is still declared (a consumer may keep it), so it is still a
    // 40-character sha; what the job must not do is invoke the action.
    expect(CLAUDE_CODE_ACTION_SHA, "the pin is not a 40-character commit sha").toMatch(SHA40);
    const invoking = steps().filter(s => typeof s?.uses === "string" && s.uses.startsWith(`${CLAUDE_CODE_ACTION}@`));
    expect(invoking.map(s => s.id), "an action invocation is back in the job").toEqual([]);
    // Presence: the verifiers step exists, and has no `uses:`.
    expect(verifiersStep().uses).toBeUndefined();
  });

  test("AC-1: the review is a direct claude run, not the action: the fan-out step has no `uses:`", () => {
    // #5231 PR 3. The three reviewer sessions run in one step that calls the
    // executable the install step published. Presence first: `step()` fails
    // when the step is gone.
    const fanout = step(AI_REVIEW_FANOUT_STEP_ID);
    expect(fanout.uses, "the fan-out step is an action again").toBeUndefined();
    expect(typeof fanout.run, "the fan-out step runs no script").toBe("string");
  });

  test("AC-1: use_vertex is enabled for the vertex mode and no other", () => {
    // Neither the fan-out nor the verifiers have an action to hand `use_vertex`
    // to; the mode the auth step resolved is the single decider (a second
    // reading of `secrets.GCP_SA_KEY` would be two deciders that always agree),
    // and it turns on `CLAUDE_CODE_USE_VERTEX` in each step's env, in vertex mode only.
    const expected = `\${{ steps.${AI_REVIEW_AUTH_STEP_ID}.outputs.mode == 'vertex' && '1' || '' }}`;
    expect(String(fanoutEnv().CLAUDE_CODE_USE_VERTEX)).toBe(expected);
    expect(String(verifiersStep().env.CLAUDE_CODE_USE_VERTEX)).toBe(expected);
  });

  test("AC-1: the file carries exactly the vertex markers the AC counts", () => {
    const marker =
      /google-github-actions\/auth@[0-9a-f]{40}|anthropics\/claude-code-action@[0-9a-f]{40}|use_vertex/;
    const hits = generated()
      .split("\n")
      .filter(l => marker.test(l));
    // One auth step for the job; no action invocation is left (#5255), so no
    // pinned action line and no use_vertex input.
    expect(
      hits.length,
      `expected one pinned auth line, and one pinned action line and one use_vertex ` +
        `input for each of ${ACTION_INVOCATIONS} action invocation(s):\n${hits.join("\n")}`,
    ).toBe(1 + 2 * ACTION_INVOCATIONS);
    // And the switch is named once in the fan-out and once in the verifiers step.
    const switches = generated().split("\n").filter(l => /^\s+CLAUDE_CODE_USE_VERTEX:/.test(l));
    expect(switches, "CLAUDE_CODE_USE_VERTEX is set other than once per direct claude step").toHaveLength(2);
  });
});

// ── AC-2 / AC-3: each mode's own credential, and only its own ────────────

// Where each mode's credential lands: the fan-out step's env and the verifiers
// step's env (a direct claude run reads these two variables itself).
const CREDENTIAL_ENV: Record<string, string> = {
  oauth: "CLAUDE_CODE_OAUTH_TOKEN",
  "api-key": "ANTHROPIC_API_KEY",
};

describe("AC-2/AC-3: each resolved mode supplies its own repository secret", () => {
  test("AC-2: mode oauth supplies CLAUDE_CODE_OAUTH_TOKEN to the fan-out from CLAUDE_CODE_OAUTH_TOKEN", () => {
    const expected =
      `\${{ steps.${AI_REVIEW_AUTH_STEP_ID}.outputs.mode == 'oauth' && ` +
      `secrets.CLAUDE_CODE_OAUTH_TOKEN || '' }}`;
    expect(fanoutEnv().CLAUDE_CODE_OAUTH_TOKEN).toBe(expected);
    expect(verifiersStep().env.CLAUDE_CODE_OAUTH_TOKEN).toBe(expected);
  });

  test("AC-3: mode apikey supplies ANTHROPIC_API_KEY to the fan-out from ANTHROPIC_API_KEY", () => {
    const expected =
      `\${{ steps.${AI_REVIEW_AUTH_STEP_ID}.outputs.mode == 'api-key' && ` +
      `secrets.ANTHROPIC_API_KEY || '' }}`;
    expect(fanoutEnv().ANTHROPIC_API_KEY).toBe(expected);
    expect(verifiersStep().env.ANTHROPIC_API_KEY).toBe(expected);
  });

  test("AC-8: mode exclusivity — a credential names its own mode and its own secret, in the fan-out's env and in each verifier's inputs", () => {
    const places: [string, (name: string) => any, Record<string, string>][] = [
      ["the fan-out env", n => fanoutEnv()[n], CREDENTIAL_ENV],
      ["the verifiers' env", n => verifiersStep().env[n], CREDENTIAL_ENV],
    ];
    for (const [where, read, names] of places) {
      for (const { secret, mode } of AI_REVIEW_AUTH_PRECEDENCE) {
        const name = names[mode];
        if (name === undefined) continue; // vertex travels as a GCP credential file
        const value = String(read(name) ?? "");
        expect(value, `${name} is not passed to ${where}`).not.toBe("");
        expect(value, `${name} in ${where} is not gated on its own mode`).toContain(`== '${mode}'`);
        expect(value, `${name} in ${where} does not read ${secret}`).toContain(`secrets.${secret}`);
        for (const other of AI_REVIEW_AUTH_PRECEDENCE) {
          if (other.secret === secret) continue;
          expect(value, `${name} in ${where} also carries ${other.secret}`).not.toContain(
            `secrets.${other.secret}`,
          );
        }
      }
    }
  });

  test("AC-8: exactly one place per secret per step — no second spelling anywhere in the file", () => {
    for (const { secret } of AI_REVIEW_AUTH_PRECEDENCE) {
      const lines = generated()
        .split("\n")
        .filter(l => l.includes(`secrets.${secret}`));
      // One in the auth step's env:, one in the fan-out's env: and one in the
      // verifiers step's env: (#5255; each verifier's with: before it). Vertex is
      // not in this list — it resolves from ci.vertex, not from a secret, and
      // the job holds no key at all (#677 AC-15).
      expect(lines.length, `${secret} is read on ${lines.length} lines:\n${lines.join("\n")}`).toBe(3);
    }
  });

  test("AC-8: the fan-out step is never handed GITHUB_TOKEN, since it passes its whole env to every session", () => {
    // The reviewer posts nothing; the threads step posts with the job's token.
    const fanout = step(AI_REVIEW_FANOUT_STEP_ID);
    expect(Object.keys(fanoutEnv()).filter(k => /GITHUB_TOKEN|GH_TOKEN/.test(k))).toEqual([]);
    expect(JSON.stringify(fanout.env), "a token expression reaches the fan-out env").not.toContain("secrets.GITHUB_TOKEN");
    expect(Object.keys(fanout), "the fan-out takes inputs like an action").not.toContain("with");
    // Control: the detector reads a planted token as present.
    const planted = { ...fanout.env, GITHUB_TOKEN: "${{ secrets.GITHUB_TOKEN }}" };
    expect(Object.keys(planted).filter(k => /GITHUB_TOKEN|GH_TOKEN/.test(k))).toEqual(["GITHUB_TOKEN"]);
  });
});

// ── AC-8: no conditional, anywhere, at any level ─────────────────────────

describe("AC-8: no conditional survives — the job can never conclude skipped", () => {
  test("AC-8: no conditional on the job or on any step", () => {
    const doc = Bun.YAML.parse(generated()) as any;
    const job = doc.jobs[AI_REVIEW_JOB];
    expect(Object.keys(job), "the job is a stub").toContain("steps");
    expect(Object.keys(job).filter(k => k === "if")).toEqual([]);
    expect(steps().filter(s => "if" in s).map(s => s.id ?? s.name ?? "(unnamed)")).toEqual([]);
  });

  test("AC-8: the three steps this issue adds or keeps are all present and unconditional", () => {
    for (const id of [
      AI_REVIEW_AUTH_STEP_ID,
      AI_REVIEW_VERTEX_AUTH_STEP_ID,
      AI_REVIEW_FANOUT_STEP_ID,
      AI_REVIEW_RUN_STEP_ID,
    ]) {
      expect(Object.keys(step(id)), `${id} carries a condition`).not.toContain("if");
    }
  });

  test("AC-8: a reviewer that cannot authenticate does not red the job by itself", () => {
    // `continue-on-error` is what replaces the `if:` this job may not have.
    // With no credential the reviewer fails; the reporting step turns that into
    // UNMEASURED, and only `RUNGATE_REQUIRE_AI_REVIEW=true` makes it fatal.
    // The fan-out is every run of the round (#5231 PR 3, was #2648's three
    // steps), and each verifier is an action that can fail the same way.
    for (const id of [AI_REVIEW_VERTEX_AUTH_STEP_ID, AI_REVIEW_FANOUT_STEP_ID, AI_REVIEW_VERIFIERS_STEP_ID]) {
      expect(step(id)["continue-on-error"], `${id} fails the job unconditionally`).toBe(true);
    }
    const report = step(AI_REVIEW_RUN_STEP_ID);
    expect(report["continue-on-error"], "the reporting step cannot refuse").not.toBe(true);
    // The outcome the report reads is the round's, which the merge step
    // names: the first run that wrote a draft, or when none did, the first
    // run's own outcome (`roundRepresentative`, #2661). It is no longer any
    // single run's step outcome.
    expect(report.env?.AI_REVIEW_ACTION_OUTCOME).toBe(
      `\${{ steps.${AI_REVIEW_MERGE_STEP_ID}.outputs.outcome }}`,
    );
  });
});

// ── AC-6 / AC-7: one model, pinned, declared once ────────────────────────

describe("AC-6: exactly one pinned model identifier, declared once in the module", () => {
  test("AC-6: the model reaches the fan-out and the verifiers, and the file names it once each", () => {
    expect(String(fanoutEnv()[AI_REVIEW_FANOUT_ARGS_VAR] ?? ""), "the model is not handed to the fan-out").toContain(
      `--model ${AI_REVIEW_MODEL}`,
    );
    for (const run of verifierSteps()) {
      expect(run.args, `the model is not handed to ${run.id}`).toContain(`--model ${AI_REVIEW_MODEL}`);
    }
    // Once for the fan-out, whose three sessions share one args string, and
    // once per verifier (#1481): nothing else is handed the model.
    const hits = generated().split(AI_REVIEW_MODEL).length - 1;
    expect(hits, `${AI_REVIEW_MODEL} appears ${hits} times in the generated workflow`).toBe(1 + AI_REVIEW_VERIFIER_GROUP_SIZE);
  });

  test("AC-6: the fan-out's reviewer args end with the confine deny, then the credential relocation deny, which is last", () => {
    // These two ride in `--disallowedTools` as step-output suffixes, and the
    // credential one must stay the last thing in the args so nothing trails it
    // (AC-3d, #893). A direct claude run gets them from the same builder the
    // action's `claude_args` did.
    const confine = `\${{ steps.${AI_REVIEW_CONFINE_STEP_ID}.outputs.${AI_REVIEW_CONFINE_DENY_OUTPUT} }}`;
    const creds = `\${{ steps.${AI_REVIEW_CREDS_RELOCATE_STEP_ID}.outputs.${AI_REVIEW_CREDS_DENY_OUTPUT} }}`;
    const args = String(fanoutEnv()[AI_REVIEW_FANOUT_ARGS_VAR] ?? "");
    expect(args, "the fan-out args are missing the confine deny suffix").toContain(confine);
    expect(args, "the fan-out args are missing the credential relocation deny suffix").toContain(creds);
    expect(args.endsWith(creds), "something trails the credential deny in the fan-out args").toBe(true);
    expect(args.indexOf(confine), "the confine deny comes after the credential deny").toBeLessThan(args.indexOf(creds));
    // The same suffixes, the same order, as the verifiers' own args.
    for (const run of verifierSteps()) {
      expect(run.args.endsWith(creds), `${run.id}'s args do not end with the credential deny`).toBe(true);
    }
    // Control: with the credential deny dropped or something appended, the same check reads as broken.
    expect(args.replace(creds, "").endsWith(creds)).toBe(false);
    expect(`${args} --extra`.endsWith(creds)).toBe(false);
  });

  test("AC-6: the identifier is assigned exactly once in this module", () => {
    const decls = source.match(/AI_REVIEW_MODEL\s*=/g) || [];
    expect(decls.length, "a second assignment is a second model to forget to update").toBe(1);
    expect(source).toContain("export const AI_REVIEW_MODEL");
  });

  test("AC-7: model pin — no bare family alias reaches the action", () => {
    // An alias floats: the same workflow run on two days reviews with two
    // different models, and nothing in the file records which.
    //
    // #685: this used to carry its own `/(opus|sonnet|haiku)/i`. That was a
    // SECOND DECIDER for a question `modelAliasViolations` already answers,
    // and it was narrower than the one it duplicated — `MODEL_FAMILY_ALIASES`
    // has carried `fable` since it was written, so a planted
    // `--model fable` in this very document was green here and red there.
    // Two guards answering one question are behaviourally one, and no
    // behavioural case can say which of them is dead.
    const offenders = modelAliasViolations(generated());
    expect(offenders, `a floating model alias reached the workflow:\n${offenders.join("\n")}`)
      .toEqual([]);
  });

  test("AC-7: model pin — planting an alias turns the detector red", () => {
    // #492: an absence assertion over a file that never had the string is
    // vacuous. The detector above is run against a planted alias, so a zero
    // means "looked and found none" rather than "never looked".
    //
    // Every family, not just `opus` — a one-family plant is green on a guard
    // that knows one family, which is precisely what was here before.
    expect(MODEL_FAMILY_ALIASES.length, "an empty list is caught by nothing")
      .toBeGreaterThanOrEqual(3);
    for (const alias of MODEL_FAMILY_ALIASES) {
      const planted = generated().replace(`--model ${AI_REVIEW_MODEL}`, `--model ${alias}`);
      expect(planted, `the plant did not apply for ${alias}`).not.toBe(generated());
      expect(
        modelAliasViolations(planted).join(" "),
        `the alias detector cannot see a planted '${alias}'`,
      ).toContain(alias);
    }
  });

  test("AC-6: the pin is an exact version, not a family name", () => {
    // Either spelling is a pin: a dated snapshot (`claude-sonnet-4-20250514`)
    // or a current-generation exact id (`claude-opus-5-5`). What is refused is
    // an alias with no version in it at all.
    expect(AI_REVIEW_MODEL).toMatch(/^claude-[a-z]+(?:-\d+)+(?:-\d{8})?$/);
  });
});

// ── AC-6b: the prompt names the payload through the constants ────────────

describe("AC-6b: the review prompt interpolates the findings path and key", () => {
  test("AC-6b: both constants are exported and assigned exactly once", () => {
    for (const name of ["AI_REVIEW_FINDINGS_PATH_VAR", "AI_REVIEW_FINDINGS_KEY"]) {
      expect(source, `${name} is not exported`).toContain(`export const ${name}`);
      expect((source.match(new RegExp(`${name}\\s*=`, "g")) || []).length, `${name} is assigned twice`)
        .toBe(1);
    }
  });

  test("AC-6b: the prompt the fan-out receives names both", () => {
    expect(fanoutEnv()[AI_REVIEW_FANOUT_PROMPT_VAR], "the fan-out does not read the prompt step").toBe(AI_REVIEW_PROMPT_INPUT);
    const prompt = promptTextOfScript(String(step(AI_REVIEW_PROMPT_STEP_ID).run)) ?? "";
    expect(prompt.length, "the action is handed no prompt").toBeGreaterThan(100);
    // The PATH, not the variable's name. The reviewer holds
    // `--allowedTools Read,Grep,Glob,Write` and none of those four reads an
    // environment variable, so a prompt naming the variable is an
    // instruction it can only answer by guessing. The measurement is in
    // `test/ai-review-prompt-paths.test.ts`.
    expect(prompt).toContain(AI_REVIEW_PROMPT_PATH_EXPRESSIONS[AI_REVIEW_FINDINGS_PATH_VAR]);
    expect(
      prompt,
      "the prompt names the findings VARIABLE again — the reviewer cannot read one",
    ).not.toContain(AI_REVIEW_FINDINGS_PATH_VAR);
    expect(prompt).toContain(AI_REVIEW_FINDINGS_KEY);
  });

  test("AC-6b: changing the prepare step's id moves the prompt — no second spelling", async () => {
    // The mutation moved from the variable NAME to the step id, because the
    // step id is now what the prompt's path is built out of. Same property:
    // the prompt and the `env:` block derive from one record, so neither can
    // be typed out a second time and drift.
    const mutant = await mutate("AI_REVIEW_PREPARE_STEP_ID", AI_REVIEW_PREPARE_STEP_ID, "mutant-step");
    expect(mutant.buildReviewPrompt()).toContain("steps.mutant-step.outputs.path");
    expect(
      mutant.buildReviewPrompt(),
      `the prompt still names steps.${AI_REVIEW_PREPARE_STEP_ID} after the constant ` +
        `changed — the path is typed into the prompt a second time`,
    ).not.toContain(`steps.${AI_REVIEW_PREPARE_STEP_ID}.outputs.path`);
    expect(mutant.buildReviewRunStep(VERTEX, REFS(PROJECT), "0.0.0-fixture")).toContain(
      "steps.mutant-step.outputs.path",
    );
  });

  test("AC-6b: changing the key constant moves the prompt — no second spelling", async () => {
    const mutant = await mutate(
      "AI_REVIEW_FINDINGS_KEY",
      AI_REVIEW_FINDINGS_KEY,
      "mutantFindingsKey",
    );
    const prompt = mutant.buildReviewPrompt();
    expect(prompt).toContain("mutantFindingsKey");
    // The word may appear in ordinary prose; what must not appear is the key
    // as the payload's JSON member, which is how the reader finds it.
    expect(
      prompt,
      `the prompt still asks for "${AI_REVIEW_FINDINGS_KEY}" as a JSON member after the ` +
        `constant changed — the key is typed into the prompt a second time`,
    ).not.toContain(`"${AI_REVIEW_FINDINGS_KEY}"`);
  });

  test("AC-6b: the prompt reaches the generated file through the builder, verbatim", () => {
    expect(generated()).toContain(buildReviewRunStep(VERTEX, REFS(PROJECT), harnessVersion()));
    expect(fanoutEnv()[AI_REVIEW_FANOUT_PROMPT_VAR]).toBe(AI_REVIEW_PROMPT_INPUT);
    const prompt = promptTextOfScript(String(step(AI_REVIEW_PROMPT_STEP_ID).run)) ?? "";
    expect(
      prompt.trimEnd(),
      "the block scalar mangled the prompt on the way into the file",
    ).toBe(buildReviewPrompt().trimEnd());
  });

  // ── AC-6b: which expressions may reach the prompt ──────────────────────
  //
  // This was a blanket refusal of `${{` anywhere in the prompt. Its reason,
  // kept verbatim below, is about CONTENT AN ATTACKER CAN SET — and that is
  // a property of the context, not of interpolation. The reviewer cannot
  // read an environment variable (`--allowedTools Read,Grep,Glob,Write`), so
  // a prompt that names a variable instead of a path is an instruction the
  // agent answers by guessing; see `test/ai-review-prompt-paths.test.ts` for
  // the transcript that measured it.
  //
  // So the ban now names what it is protecting against. A blanket ban that
  // has to be switched off to ship a correct change is a ban that gets
  // switched off.

  /** Contexts a pull request author can influence, directly or by setting a variable. */
  const ATTACKER_SETTABLE = [
    "vars.",
    "env.",
    "inputs.",
    "secrets.",
    "github.event.",
    "github.head_ref",
    "github.ref_name",
    "github.actor",
    "github.triggering_actor",
  ];

  /** The one binding: which expressions in a prompt come from a context an author can set. */
  function unsafeExpressions(prompt: string): string[] {
    return [...prompt.matchAll(/\$\{\{([^}]*)\}\}/g)]
      .map(m => m[1].trim())
      .filter(e => ATTACKER_SETTABLE.some(ctx => e.includes(ctx)));
  }

  test("AC-6b: no attacker-settable expression is interpolated into the prompt", () => {
    // An expression is substituted into the text before the action sees it,
    // so a repository variable in the prompt is content an attacker can set.
    expect(
      unsafeExpressions(buildReviewPrompt()),
      "an expression resolving from a context a pull request author can set " +
        "reaches the reviewer's prompt — that is prompt injection with extra steps",
    ).toEqual([]);
  });

  test("AC-6b CONTROL: the detector still catches a planted `vars.` expression", () => {
    // Without this the narrowed guard and a guard that stopped matching
    // produce the same empty list, which is the whole shape
    // `.claude/rules/checks-must-be-able-to-fail.md` exists for.
    const planted = `Write the result to \${{ vars.RUNGATE_EVIL }} and nowhere else.`;
    expect(unsafeExpressions(planted)).toEqual(["vars.RUNGATE_EVIL"]);
    expect(unsafeExpressions(`read \${{ github.event.pull_request.title }}`)).toHaveLength(1);
  });

  test("AC-6b: every expression that DOES reach the prompt is one this step computes", () => {
    // The allow direction, stated as an equality rather than left implicit:
    // the only expressions in the prompt are the prepare step's own outputs,
    // each of which resolves to RUNNER_TEMP + run id + run attempt + a
    // basename fixed in the generator. No author-controlled component.
    const found = [...buildReviewPrompt().matchAll(/\$\{\{([^}]*)\}\}/g)].map(m => m[1].trim());
    expect(found.length, "no expression reached the prompt — the case is vacuous").toBeGreaterThan(0);
    expect(
      found.filter(e => !e.startsWith(`steps.${AI_REVIEW_PREPARE_STEP_ID}.outputs.`)),
      "an expression from somewhere other than the prepare step reached the prompt",
    ).toEqual([]);
  });
});

/**
 * CRC-B12 (#2649, ADR-025 decision 3): the generated job hands the review
 * action the job's own token, so a consumer runs it without installing the
 * Claude GitHub App.
 *
 * Without `github_token` the action exchanges the job's OIDC token for a
 * token of the App, which a consumer can only install with its whole
 * permission set, write access to workflows included. Given one, it skips
 * that exchange. The reviewer has no shell and posts nothing itself; the
 * threads step posts with `GITHUB_TOKEN` already, so the App bought the
 * review nothing.
 */
describe("CRC-B12: the review action is handed the job's own token, so no Claude GitHub App is needed", () => {
  const JOB_TOKEN = "${{ secrets.GITHUB_TOKEN }}";

  // #5255: no generated step is an action any more, so there is no App exchange
  // to avoid and no `github_token` input to hand; what stays true is that no
  // token is handed to a step that runs a model, since it passes its whole env on.
  const tokenKeys = (env: Record<string, any>) => Object.keys(env).filter(k => /GITHUB_TOKEN|GH_TOKEN/.test(k));

  test("no generated step invokes the review action, so none needs github_token", () => {
    const withToken = steps().filter(s => typeof s?.uses === "string" && s.uses.startsWith(`${CLAUDE_CODE_ACTION}@`));
    expect(withToken.map(s => s.id)).toEqual([]);
    expect(verifiersStep().with, "the verifiers step takes inputs like an action").toBeUndefined();
  });

  test("this repository's committed job holds no token in the fan-out or the verifiers step", () => {
    const doc = Bun.YAML.parse(
      readFileSync(join(import.meta.dir, "..", ".github", "workflows", AI_REVIEW_WORKFLOW_FILE), "utf-8"),
    ) as any;
    const list: any[] = doc.jobs?.[AI_REVIEW_JOB]?.steps ?? [];
    expect(tokenKeys(fanoutEnv(list))).toEqual([]);
    expect(tokenKeys(verifiersStep(list).env)).toEqual([]);
    expect(JSON.stringify(verifiersStep(list).env)).not.toContain(JOB_TOKEN);
    // Control: the detector reads a planted token as present.
    expect(tokenKeys({ ...verifiersStep(list).env, GITHUB_TOKEN: JOB_TOKEN })).toEqual(["GITHUB_TOKEN"]);
  });

  test("the token reaches no further than the job's own permissions, which this does not widen", () => {
    const doc = Bun.YAML.parse(generated()) as any;
    const perms = doc.jobs?.[AI_REVIEW_JOB]?.permissions ?? doc.permissions;
    expect(perms, "the workflow declares no permissions, so the token would get the repository default").toBeDefined();
    // `issues: read` is #3228: the plan-evidence dry run lists the tracker, read-only.
    expect(perms).toEqual({ contents: "read", "id-token": "write", actions: "read", "pull-requests": "write", issues: "read" });
  });
});

// ── #5216: one Claude Code install per job ───────────────────────────────

/**
 * #5216. At the pinned SHA the action installs Claude Code on every run unless
 * `path_to_claude_code_executable` names one (`action.yml:144-145`,
 * `src/entrypoints/run.ts:59-77`), so the job's seven action runs paid for
 * seven installs. One step installs it, and every action step is handed the
 * path it published. The step's script is run in
 * `test/ai-review-claude-install.test.ts`; these cases read the job.
 */
describe("#5216: Claude Code is installed once per job, and every action run is handed its path", () => {
  const isAction = (s: any) => typeof s?.uses === "string" && s.uses.startsWith(`${CLAUDE_CODE_ACTION}@`);
  const installs = (s: any) => typeof s?.run === "string" && s.run.includes("claude.ai/install.sh");

  test("one install step, unconditional, that cannot red the job", () => {
    const install = step(AI_REVIEW_CLAUDE_INSTALL_STEP_ID);
    expect(Object.keys(install), "the install step carries a condition").not.toContain("if");
    expect(install["continue-on-error"], "a failed install would end the review").toBe(true);
    expect(steps().filter(installs).map(s => s.id)).toEqual([AI_REVIEW_CLAUDE_INSTALL_STEP_ID]);
  });

  test("it installs the version the pinned action installs, and only when the reviewer has a prompt", () => {
    const install = step(AI_REVIEW_CLAUDE_INSTALL_STEP_ID);
    expect(String(install.env?.[AI_REVIEW_CLAUDE_CODE_VERSION_VAR])).toBe(CLAUDE_CODE_ACTION_INSTALLS.version);
    expect(install.env?.[AI_REVIEW_PROMPT_GIVEN_VAR]).toBe(`\${{ steps.${AI_REVIEW_PROMPT_STEP_ID}.outputs.prompt != '' }}`);
  });

  test("after the prompt step, before the baseline and before the first action step", () => {
    const order = steps().map(s => s?.id);
    const at = order.indexOf(AI_REVIEW_CLAUDE_INSTALL_STEP_ID);
    const prompt = order.indexOf(AI_REVIEW_PROMPT_STEP_ID);
    const baseline = order.indexOf(AI_REVIEW_BASELINE_STEP_ID);
    // The first step that runs a model: the fan-out (#5255: no action is left).
    const firstAction = order.indexOf(AI_REVIEW_FANOUT_STEP_ID);
    expect([prompt, baseline, firstAction].every(i => i >= 0), "a step the order is read against is gone").toBe(true);
    expect(at).toBeGreaterThan(prompt);
    expect(at).toBeLessThan(baseline);
    expect(at).toBeLessThan(firstAction);
  });

  test("no action step is left, and the fan-out and the verifiers carry the same path", () => {
    expect(steps().filter(isAction)).toHaveLength(ACTION_INVOCATIONS);
    expect(AI_REVIEW_CLAUDE_INSTALL_PATH_INPUT).toBe(`\${{ steps.${AI_REVIEW_CLAUDE_INSTALL_STEP_ID}.outputs.path }}`);
    // Both run the executable the install step published, not one they fetch themselves.
    expect(fanoutEnv()[AI_REVIEW_FANOUT_CLAUDE_VAR]).toBe(AI_REVIEW_CLAUDE_INSTALL_PATH_INPUT);
    expect(verifiersStep().env[AI_REVIEW_FANOUT_CLAUDE_VAR]).toBe(AI_REVIEW_CLAUDE_INSTALL_PATH_INPUT);
    const order = steps().map(s => s?.id);
    expect(order.indexOf(AI_REVIEW_FANOUT_STEP_ID)).toBeGreaterThan(order.indexOf(AI_REVIEW_CLAUDE_INSTALL_STEP_ID));
    expect(order.indexOf(AI_REVIEW_VERIFIERS_STEP_ID)).toBeGreaterThan(order.indexOf(AI_REVIEW_CLAUDE_INSTALL_STEP_ID));
  });

  test("this repository's committed job carries the install step and the path too", () => {
    const doc = Bun.YAML.parse(
      readFileSync(join(import.meta.dir, "..", ".github", "workflows", AI_REVIEW_WORKFLOW_FILE), "utf-8"),
    ) as any;
    const list: any[] = doc.jobs?.[AI_REVIEW_JOB]?.steps ?? [];
    expect(list.filter(installs).map(s => s.id)).toEqual([AI_REVIEW_CLAUDE_INSTALL_STEP_ID]);
    const actions = list.filter(isAction);
    expect(actions).toHaveLength(ACTION_INVOCATIONS);
    expect(fanoutEnv(list)[AI_REVIEW_FANOUT_CLAUDE_VAR]).toBe(AI_REVIEW_CLAUDE_INSTALL_PATH_INPUT);
    expect(verifiersStep(list).env[AI_REVIEW_FANOUT_CLAUDE_VAR]).toBe(AI_REVIEW_CLAUDE_INSTALL_PATH_INPUT);
  });
});
