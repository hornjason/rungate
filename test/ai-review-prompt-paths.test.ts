/**
 * The reviewer cannot read an environment variable.
 *
 * `buildReviewPrompt()` told the reviewer, five times, to obtain a path from
 * "the `X` environment variable". The reviewer is launched with
 * `--allowedTools Read,Grep,Glob,Write` and none of those four returns the
 * value of an environment variable, so the instruction is unfollowable and
 * what the agent does instead is guess.
 *
 * Measured on the first transcript the #1391 recorder ever captured — run
 * 41544545181 attempt 2, PR #1730. The review itself was healthy: 37 turns of
 * a budget of 80, `is_error:false`, no permission denial, and a well-formed
 * 1,934-character payload handed to the single `Write` call. It went to
 *
 *     /home/runner/work/_temp/ai-review-findings-41544545181-2.json
 *
 * while the workflow read
 *
 *     /home/runner/work/_temp/ai-review-findings-41544545181-2.d/ai-review-findings.json
 *
 * One path segment apart, and the round was recorded UNMEASURED.
 *
 * ## Why four of the five never showed a symptom
 *
 * The asymmetry is the whole mechanism and it is why this is a population
 * test rather than a test about the findings path.
 *
 * - The four INPUT paths are files that already exist, so `Glob` finds them
 *   and the reviewer never needs the variable. They work **by accident**.
 * - The OUTPUT path does not exist yet. There is nothing to glob, so the
 *   name has to be invented, and a guess is right only sometimes — which is
 *   exactly the ~38% UNMEASURED rate seen on 2026-11-02.
 *
 * Repairing only the one that showed a symptom would leave four live
 * instances of the same defect, each one glob-dependent and silent.
 *
 * ## What was broken to prove this can fail
 *
 * `promptNamesEnvVars()` is the one binding. Re-adding any single variable
 * name to the prompt turns the population case red and the message names
 * which one; the control below plants a mention and asserts the detector
 * sees it, so a case that passes because the detector stopped matching is
 * distinguishable from one that passes because the prompt is clean.
 */

import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as step from "../lib/scaffold/ai-review-step";

/**
 * Every `*_PATH_VAR` the module exports, discovered rather than listed, so a
 * sixth path variable added later is in this population without anybody
 * remembering to add it here.
 */
function pathVarNames(mod: Record<string, unknown>): string[] {
  return Object.entries(mod)
    .filter(([k, v]) => /_PATH_VAR$/.test(k) && typeof v === "string")
    .map(([, v]) => v as string)
    .sort();
}

/**
 * The single binding this file mutates: which path-variable NAMES appear in
 * a prompt. A name in the prompt is only ever an instruction to read the
 * environment, because the name is useless to the agent for anything else.
 */
export function promptNamesEnvVars(prompt: string, names: string[]): string[] {
  return names.filter(n => prompt.includes(n));
}

describe("the reviewer's prompt names no value its toolset cannot obtain", () => {
  const prompt = step.buildReviewPrompt();
  const names = pathVarNames(step as unknown as Record<string, unknown>);

  test("the premise: the granted toolset has no tool that reads an environment variable", () => {
    const granted = step.AI_REVIEW_ALLOWED_TOOLS.split(",").map(s => s.trim());
    expect(granted.length, "the allow-list is empty — this file is measuring nothing").toBeGreaterThan(0);

    // If any of these is ever granted the reviewer CAN read its environment,
    // and the rule this file enforces may be relaxed deliberately rather than
    // by a prompt edit nobody connected to the toolset.
    const canReadEnv = ["Bash", "BashOutput", "Task", "SlashCommand"];
    expect(
      granted.filter(g => canReadEnv.includes(g)),
      `the reviewer now holds a tool that can read its environment, so the premise of ` +
        `this file has changed — revisit it deliberately rather than deleting cases`,
    ).toEqual([]);
  });

  test("the population is non-empty, so the case below cannot pass vacuously", () => {
    expect(
      names.length,
      "no `*_PATH_VAR` export was discovered — the detector is looking at nothing",
    ).toBeGreaterThanOrEqual(5);
  });

  test("CONTROL: the detector sees a planted mention", () => {
    // Without this, a prompt that is clean and a detector that stopped
    // matching produce the same empty list.
    const planted = `read the file named in the ${names[0]} environment variable`;
    expect(promptNamesEnvVars(planted, names)).toEqual([names[0]]);
  });

  test("no path variable is named in the prompt — the whole population, not the one that broke", () => {
    expect(
      promptNamesEnvVars(prompt, names),
      `the prompt tells the reviewer to read these from its environment, and ` +
        `\`${step.AI_REVIEW_ALLOWED_TOOLS}\` cannot read an environment variable. ` +
        `The reviewer will guess the value. Put the resolved path in the prompt instead.`,
    ).toEqual([]);
  });

  test("every path is actually IN the prompt — deleting the sentence is not the fix", () => {
    // The cheapest wrong fix for the case above is deleting the sentences
    // rather than resolving them. That leaves the reviewer with no
    // destination at all, which reaches the same UNMEASURED outcome by a
    // shorter route and would leave the population case green.
    const missing = Object.entries(step.AI_REVIEW_PROMPT_PATH_EXPRESSIONS)
      .filter(([, expression]) => !prompt.includes(expression))
      .map(([name]) => name);
    expect(
      missing,
      "the prompt names neither the variable nor the path for these — the " +
        "reviewer has no way to reach the file at all",
    ).toEqual([]);
  });

  test("a partial record is REFUSED, not interpolated as `undefined`", () => {
    // Raised in review of this change. An index signature does not model a
    // missing key, so a caller overriding three of the five type-checks
    // cleanly and would have shipped a prompt saying "write to undefined" —
    // this file's own defect a second time. One case per required key, so a
    // guard that only checks the findings path is red here.
    for (const key of Object.keys(step.AI_REVIEW_PROMPT_PATH_EXPRESSIONS)) {
      const partial = { ...step.AI_REVIEW_PROMPT_PATH_EXPRESSIONS };
      delete (partial as Record<string, string>)[key];
      expect(
        () => step.buildReviewPrompt(partial),
        `omitting ${key} did not refuse — the prompt carries "undefined" as a path`,
      ).toThrow(key);
    }
    // Blank is the same defect wearing a string. `${""}` interpolates to
    // nothing at all, which is a prompt naming no destination.
    expect(() =>
      step.buildReviewPrompt({
        ...step.AI_REVIEW_PROMPT_PATH_EXPRESSIONS,
        [step.AI_REVIEW_FINDINGS_PATH_VAR]: "   ",
      }),
    ).toThrow(step.AI_REVIEW_FINDINGS_PATH_VAR);
  });

  test("CONTROL: the complete record is accepted, so the refusal is not unconditional", () => {
    // Without this, a guard that threw on everything would pass the case
    // above while making the generator unusable.
    expect(() => step.buildReviewPrompt(step.AI_REVIEW_PROMPT_PATH_EXPRESSIONS)).not.toThrow();
    expect(step.buildReviewPrompt().length).toBeGreaterThan(1000);
  });

  test("every key in the record is a real exported path variable", () => {
    // A subset, deliberately, not an equality: three path variables —
    // AI_REVIEW_DISARM_CLI_PATH, AI_REVIEW_LEDGER_SNAPSHOT_PATH and
    // AI_REVIEW_THREADS_PATH — belong to later SHELL steps and correctly
    // never reach the reviewer. The case above is what covers a sixth
    // reviewer-facing variable, because it runs over all eight.
    const keys = Object.keys(step.AI_REVIEW_PROMPT_PATH_EXPRESSIONS);
    expect(keys.filter(k => !names.includes(k)), "a key that is not a path variable").toEqual([]);
    expect(keys).toContain(step.AI_REVIEW_FINDINGS_PATH_VAR);
  });

  test("the shipped workflow's `env:` block and the prompt name the same file", () => {
    // Asserted against the workflow this repository actually runs, not a
    // fixture: the two were typed out separately before, which is how the
    // prompt came to name a variable the reviewer cannot read while the
    // shell steps read a path.
    const yml = readFileSync(
      join(import.meta.dir, "..", ".github", "workflows", "ai-review.yml"),
      "utf-8",
    );
    for (const [name, expression] of Object.entries(step.AI_REVIEW_PROMPT_PATH_EXPRESSIONS)) {
      expect(yml, `the shipped \`env:\` block does not set ${name}`).toContain(
        `${name}: ${expression}`,
      );
      expect(prompt, `the \`env:\` block and the prompt disagree about ${name}`).toContain(
        expression,
      );
    }
  });
});

// #3273: the prompt is written by a shell step, not carried in `prompt:`.
describe("the prompt step writes the prompt the reviewer is given", () => {
  const scratch: string[] = [];
  afterAll(() => scratch.forEach(d => rmSync(d, { recursive: true, force: true })));

  // Values chosen to break a naive substitution: a space, `&` and a backslash.
  const values = Object.fromEntries(
    Object.keys(step.AI_REVIEW_PROMPT_PATH_EXPRESSIONS).map(n => [n, `/runner/a & b\\c/${n}.txt`]),
  );

  function run(env: Record<string, string>): { code: number; output: string } {
    const dir = mkdtempSync(join(tmpdir(), "ai-review-prompt-step-"));
    scratch.push(dir);
    writeFileSync(join(dir, "script.sh"), step.buildPromptStepScript());
    writeFileSync(join(dir, "out"), "");
    const r = spawnSync("bash", ["-e", join(dir, "script.sh")], {
      env: { PATH: process.env.PATH ?? "", ...env, GITHUB_OUTPUT: join(dir, "out") },
    });
    return { code: r.status ?? -1, output: readFileSync(join(dir, "out"), "utf-8") };
  }

  test("run by bash, its output is buildReviewPrompt with each path substituted, byte for byte", () => {
    const { code, output } = run(values);
    expect(code).toBe(0);
    const expected = step.buildReviewPrompt(values).trimEnd();
    expect(output).toBe(`prompt<<AI_REVIEW_PROMPT_OUTPUT\n${expected}\nAI_REVIEW_PROMPT_OUTPUT\n`);
    expect(expected, "no path reached the text, so the substitution was not exercised").toContain(values[step.AI_REVIEW_FINDINGS_PATH_VAR]);
  });

  test("an empty path gives an empty prompt and a warning, not a prompt naming a blank path", () => {
    for (const name of Object.keys(values)) {
      const { code, output } = run({ ...values, [name]: "" });
      expect(code).toBe(0);
      expect(output, `${name} empty still produced a prompt`).toBe("prompt=\n");
    }
  });

  test("the script carries no workflow expression, so GitHub's expression limit does not apply to it", () => {
    expect(step.buildPromptStepScript()).not.toContain("${{");
  });

  test("promptTextOfScript reads the text back as buildReviewPrompt() builds it", () => {
    expect(step.promptTextOfScript(step.buildPromptStepScript())).toBe(step.buildReviewPrompt().trimEnd());
    expect(step.promptTextOfScript("echo nothing here"), "a script with no prompt must read as null").toBeNull();
  });
});
