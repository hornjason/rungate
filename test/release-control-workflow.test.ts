/**
 * release-control-workflow.test.ts — the shape of `.github/workflows/release-control.yml` (#5325).
 *
 * This serves no criterion: it is lane goal 2's release-process measure, and it
 * changes no criterion text. ADR-036's guarantee for CRC-F2 is kept here: the
 * `ai-review-control` check run on a release candidate reads `success` only on
 * a control that passed (`evals/ai-review-control/release-control.ts` decides
 * that; this workflow only carries its exit code and its line to the check run).
 *
 * The workflow cannot run in CI (it needs a release-candidate tag, a PR-opening
 * secret and two deployed AI Review runs), so what a test can hold is its shape:
 *
 *  - it runs on `v*-rc.*` tag pushes only, apart from release.yml;
 *  - `checks: write` (and the two other write scopes) sit on its one job, never
 *    at the top level and never in release.yml;
 *  - the check run is published by an `if: always()` step whose conclusion is
 *    `success` only when the scoring step succeeded AND printed its success line;
 *  - the wait for each ledger comment is bounded and a timeout exits non-zero;
 *  - the measurement pull requests are closed and their branches deleted by an
 *    `if: always()` step, whatever happened before it.
 *
 * `shapeProblems` is the whole check; the mutant cases below run it over edited
 * copies of the real file and require each to name a problem, and each edit is
 * asserted to have applied (a mutant whose edit matched nothing reads green for
 * the wrong reason, `.claude/rules/checks-must-be-able-to-fail.md`).
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const WORKFLOW = readFileSync(join(ROOT, ".github", "workflows", "release-control.yml"), "utf-8");
const RELEASE_YML = readFileSync(join(ROOT, ".github", "workflows", "release.yml"), "utf-8");

/** Lines that read `checks: write`, counted by a walk over the lines (no pattern to backtrack). */
function checksWriteLines(text: string): number {
  return text.split("\n").filter((l) => l.trim().replace(/ +/g, " ") === "checks: write").length;
}

// The PR-opening PAT pushes and opens the pull requests, so the job's own token needs only these.
const JOB_SCOPES = { contents: "read", checks: "write" };

/** `jobs.<one>.steps`, parsed; a throw here is a problem the caller reports. */
function parse(yml: string): any {
  return Bun.YAML.parse(yml) as any;
}

/** Every reason `yml` is not the release-control workflow ADR-036 and #5325 describe. Empty means it is. */
export function shapeProblems(yml: string): string[] {
  const problems: string[] = [];
  let doc: any;
  try {
    doc = parse(yml);
  } catch (e) {
    return [`not parseable YAML: ${(e as Error).message}`];
  }

  // 1. trigger
  const on = doc.on ?? doc.true;
  if (JSON.stringify(Object.keys(on ?? {})) !== JSON.stringify(["push"])) problems.push("trigger is not push alone");
  if (JSON.stringify(on?.push?.tags) !== JSON.stringify(["v*-rc.*"])) problems.push("push does not read tags: v*-rc.* alone");
  if (on?.push?.branches !== undefined) problems.push("push names branches");

  // 2. permissions
  if (JSON.stringify(doc.permissions) !== JSON.stringify({ contents: "read" })) {
    problems.push("top-level permissions are not contents: read alone");
  }
  const jobs = doc.jobs ?? {};
  const names = Object.keys(jobs);
  if (names.length !== 1) problems.push(`expected one job, found ${names.length}`);
  const job = jobs[names[0] ?? ""] ?? {};
  if (JSON.stringify(job.permissions) !== JSON.stringify(JOB_SCOPES)) {
    problems.push("the job's permissions are not exactly contents: read and checks: write");
  }

  // 3. steps, in order
  const steps: any[] = Array.isArray(job.steps) ? job.steps : [];
  const byId = (id: string) => steps.findIndex((s) => s.id === id);
  const cred = byId("cred");
  const cut = byId("cut");
  const wait = byId("wait");
  const score = byId("score");
  const publish = steps.findIndex((s) => typeof s.run === "string" && s.run.includes("/check-runs"));
  const cleanup = steps.findIndex((s) => typeof s.run === "string" && /gh pr close/.test(s.run));
  if (cred < 0 || cut < 0 || wait < 0 || score < 0 || publish < 0 || cleanup < 0) {
    problems.push("a step is missing (cred, cut, wait, score, a check-runs publish, a pr close)");
    return problems;
  }
  if (!(cred < cut && cut < wait && wait < score && score < publish && publish < cleanup)) {
    problems.push("steps are not in the order cred, cut, wait, score, publish, cleanup");
  }

  // 4. the credential gate: every measurement step reads it, none runs without
  for (const i of [cut, wait, score]) {
    // Never always(): a wait that timed out must leave no score step, so no check run.
    if (String(steps[i].if ?? "").includes("always()")) problems.push(`step ${steps[i].id} runs after a failure (always())`);
    if (!String(steps[i].if ?? "").includes("steps.cred.outputs.have == 'true'")) {
      problems.push(`step ${steps[i].id} runs without the credential gate`);
    }
  }
  if (!/\[ -z "\$PR_TOKEN" \]/.test(steps[cred].run)) problems.push("the credential step does not test the secret for empty");

  // 5. the bounded wait: a deadline, and a timeout that exits non-zero
  const waitRun: string = steps[wait].run;
  if (!/deadline=/.test(waitRun) || !/SECONDS/.test(waitRun)) problems.push("the wait has no deadline");
  if (!/exit 1/.test(waitRun)) problems.push("the wait's timeout does not exit non-zero");
  if (!waitRun.includes("ledger:v1 -->")) problems.push("the wait does not read the ai-review ledger comment");

  // 6. the scoring step: capture, score and release-control, the reviewer named, the exit kept
  const scoreRun: string = steps[score].run;
  for (const needle of ["ctl capture", "ctl score stale-doc-line/planted", "ctl score stale-doc-line/clean", "ctl release-control", '--reviewer "rungate@']) {
    if (!scoreRun.includes(needle)) problems.push(`the scoring step lacks: ${needle}`);
  }
  // The verdict is main's scorer, not the candidate's own: nothing in this step runs run.ts from the checkout.
  if (/^\s*(line="\$\()?bun [^\n]*run\.ts /m.test(scoreRun)) problems.push("the scoring step runs the candidate's own scorer");
  if (!/ctl\(\) \{ \(cd "\$TOOLS" && bun /.test(scoreRun)) problems.push("the scoring step does not run from the origin/main worktree");
  if (!/exit "\$rc"/.test(scoreRun)) problems.push("the scoring step does not exit with release-control's code");
  if (!/GITHUB_OUTPUT/.test(scoreRun)) problems.push("the scoring step does not hand its line on");
  // a bare line="$(...)" under the default bash -e aborts before the reading is kept
  if (/^\s*line="\$\((?:bun|ctl) [^\n]*\)"\s*$/m.test(scoreRun)) problems.push("the scoring step assigns release-control output with a bare substitution (bash -e aborts it)");

  // 7. the publish step: always() but never for a skipped or cancelled score; conclusion from the score alone
  const pub = steps[publish];
  const pubIf = String(pub.if ?? "");
  if (!pubIf.includes("always()")) problems.push("the publish step is not if: always()");
  if (!pubIf.includes("steps.score.outcome != 'skipped'")) problems.push("the publish step still runs after a skipped score");
  if (!pubIf.includes("steps.score.outcome != 'cancelled'")) problems.push("the publish step still runs after a cancelled score");
  const conclusion = String(pub.env?.CONCLUSION ?? "");
  const wantConclusion =
    "${{ steps.score.outcome == 'success' && startsWith(steps.score.outputs.line, 'ai-review-control: success') && 'success' || 'failure' }}";
  if (conclusion !== wantConclusion) problems.push(`the publish conclusion is not the score-gated expression: ${conclusion}`);
  if (!/name=ai-review-control/.test(pub.run)) problems.push("the publish step does not name the check run ai-review-control");
  if (!/head_sha="\$CANDIDATE_SHA"/.test(pub.run)) problems.push("the publish step is not on the candidate sha");
  if (/conclusion=success/.test(pub.run)) problems.push("the publish step hard-codes a success");
  // `outcome` is the step's result before continue-on-error; `conclusion` is after it, and reads success for a failed step.
  if (/steps\.score\.conclusion/.test(pubIf + conclusion)) problems.push("the publish step reads the score step's conclusion, not its outcome");
  if (String(pub.env?.GH_TOKEN ?? "") !== "${{ github.token }}") problems.push("the check run is not published with the workflow's own token");

  // 8. cleanup always runs, with the PR-opening token, and deletes the branches
  const clean = steps[cleanup];
  if (!String(clean.if ?? "").includes("always()")) problems.push("the cleanup step is not if: always()");
  if (!String(clean.if ?? "").includes("steps.cred.outputs.have == 'true'")) problems.push("the cleanup step runs without the credential gate");
  if (!/git\/refs\/heads/.test(clean.run) || !/DELETE/.test(clean.run)) problems.push("the cleanup step does not delete the branches");

  // 9. pins and the answer key: every `uses:` on a SHA, branch names that name no case
  for (const s of steps) {
    if (typeof s.uses === "string") {
      if (!/@[0-9a-f]{40}$/.test(s.uses)) problems.push(`not pinned to a SHA: ${s.uses}`);
    }
  }
  const cutRun: string = steps[cut].run;
  for (const needle of ["ctl prune-base", "ctl check-base", "gh pr create --draft", "MEASUREMENT — DO NOT MERGE"]) {
    if (!cutRun.includes(needle)) problems.push(`the cut step lacks: ${needle}`);
  }
  // The token must not reach .git/config: later steps (score runs the candidate's code) read the workspace.
  if (/remote set-url|git config[^\n]*(url\.|token)|x-access-token:\$\{?GH_TOKEN[^\n]*@github/.test(cutRun)) problems.push("the cut step writes the token into the remote URL or git config");
  // The base is cut and judged by main's tooling: a candidate whose base-keeps.txt was edited would judge its own base.
  if (!/git worktree add[^\n]*"\$TOOLS" origin\/main/.test(cutRun)) problems.push("the cut step has no worktree of origin/main to run the base tooling from");
  if (!/ctl\(\) \{ \(cd "\$TOOLS" && bun /.test(cutRun)) problems.push("the base tooling does not run from the origin/main worktree");
  if (/^\s*bun [^\n]*run\.ts (prune-base|check-base)/m.test(cutRun)) problems.push("prune-base or check-base runs from the candidate's own tree");
  // The candidate's own run.ts commands run in this step: none may inherit the token through the environment.
  if ("GH_TOKEN" in (steps[cut].env ?? {}) || "GITHUB_TOKEN" in (steps[cut].env ?? {})) problems.push("the cut step exports the token to every command in it");
  if (!/unset PR_TOKEN/.test(cutRun)) problems.push("the cut step leaves the token in the environment of the candidate's own commands");
  if (!/-c "http\.[^\n]*extraheader=/.test(cutRun)) problems.push("the cut step does not authenticate a push by a per-command header");
  if (/git [^\n]*\bpush\b/.test(cutRun.replace(/^\s*push\(\) \{[^\n]*\}$/m, ""))) problems.push("the cut step pushes without the per-command header");
  if (/--add-label|gh pr merge|--auto/.test(cutRun)) problems.push("the cut step labels or merges a measurement pull request");
  if (/measurement\/[^"\s]*(planted|clean)/.test(cutRun)) problems.push("a branch name names its case");
  return problems;
}

describe("release-control.yml (#5325)", () => {
  test("the shipped workflow has no shape problem", () => {
    expect(shapeProblems(WORKFLOW)).toEqual([]);
  });

  test("release.yml gains no checks: write", () => {
    expect(checksWriteLines(RELEASE_YML)).toBe(0);
  });

  test("checks: write appears once in the file, on the job", () => {
    const doc = parse(WORKFLOW);
    const job = doc.jobs[Object.keys(doc.jobs)[0]!];
    expect(job.permissions.checks).toBe("write");
    expect(checksWriteLines(WORKFLOW)).toBe(1);
  });

  describe("mutants: each edit applies, and the shape check names it", () => {
    const mutants: Array<[string, (s: string) => string, RegExp]> = [
      [
        "publishes success unconditionally",
        (s) => s.replace(/CONCLUSION: "\$\{\{[^\n]*\}\}"/, "CONCLUSION: success"),
        /publish conclusion/,
      ],
      [
        "publishes a success the shell hard-codes",
        (s) => s.replace('-f conclusion="$CONCLUSION"', "-f conclusion=success"),
        /hard-codes a success/,
      ],
      [
        "publish step loses always()",
        (s) => s.replace(/(name: Publish[^\n]*\n\s+if: )\$\{\{ always\(\) && /, "$1${{ "),
        /not if: always\(\)/,
      ],
      [
        "publish step runs after a skipped score",
        (s) => s.replace(" && steps.score.outcome != 'skipped'", ""),
        /skipped score/,
      ],
      [
        "the wait times out without failing",
        (s) => s.replace(/exit 1 # timeout/, "exit 0 # timeout"),
        /timeout does not exit non-zero/,
      ],
      [
        "checks: write moves to the top level",
        (s) => s.replace(/^permissions:\n  contents: read\n/m, "permissions:\n  contents: read\n  checks: write\n"),
        /top-level permissions/,
      ],
      [
        "the job loses checks: write",
        (s) => s.replace(/^      checks: write\n/m, ""),
        /job's permissions/,
      ],
      [
        "the trigger widens to every tag",
        (s) => s.replace(/- "v\*-rc\.\*"/, '- "v*"'),
        /v\*-rc\.\* alone/,
      ],
      [
        "the scoring step assigns the reading with a bare substitution",
        (s) => s.replace('--reviewer "rungate@${GITHUB_REF_NAME#v}")" && rc=0 || rc=$?', '--reviewer "rungate@${GITHUB_REF_NAME#v}")"'),
        /bare substitution/,
      ],
      [
        "the scoring step runs after a failed wait",
        (s) => s.replace("id: score\n        if: steps.cred.outputs.have == 'true'", "id: score\n        if: always() && steps.cred.outputs.have == 'true'"),
        /score runs after a failure/,
      ],
      [
        "cleanup stops running after a failure",
        (s) => s.replace(/(name: Close[^\n]*\n\s+if: )always\(\) && /, "$1"),
        /cleanup step is not if: always/,
      ],
      [
        "the job asks for contents: write it never uses",
        (s) => s.replace("      contents: read\n      checks: write", "      contents: write\n      checks: write"),
        /job's permissions/,
      ],
      [
        "the job asks for pull-requests: write it never uses",
        (s) => s.replace("      contents: read\n      checks: write", "      contents: read\n      pull-requests: write\n      checks: write"),
        /job's permissions/,
      ],
      [
        "the token goes into the remote URL",
        (s) => s.replace('AUTH="$(printf', 'git remote set-url origin "https://x-access-token:${GH_TOKEN}@github.com/x.git"\n          AUTH="$(printf'),
        /remote URL or git config/,
      ],
      [
        "the cut step exports the token as GH_TOKEN",
        (s) => s.replace("          PR_TOKEN: ${{ secrets.RELEASE_CONTROL_TOKEN }}\n        run: |\n          set -euo pipefail\n          git config", "          GH_TOKEN: ${{ secrets.RELEASE_CONTROL_TOKEN }}\n        run: |\n          set -euo pipefail\n          git config"),
        /exports the token to every command/,
      ],
      [
        "the cut step keeps the token in the environment",
        (s) => s.replace('; unset PR_TOKEN', ""),
        /leaves the token in the environment/,
      ],
      [
        "check-base runs from the candidate's own tree",
        (s) => s.replace('ctl check-base "$id" "$head"', 'bun evals/ai-review-control/run.ts check-base "$id" "$head"'),
        /runs from the candidate's own tree/,
      ],
      [
        "the tooling worktree is cut from the candidate, not main",
        (s) => s.replace('"$TOOLS" origin/main', '"$TOOLS" "$CANDIDATE_SHA"'),
        /no worktree of origin\/main/,
      ],
      [
        "the verdict is computed by the candidate's own scorer",
        (s) => s.replace('line="$(ctl release-control', 'line="$(bun evals/ai-review-control/run.ts release-control'),
        /candidate's own scorer/,
      ],
      [
        "a push goes out without the header",
        (s) => s.replace('push "$dir" "HEAD:refs/heads/$head"', 'git -C "$dir" push -q origin "HEAD:refs/heads/$head"'),
        /pushes without the per-command header/,
      ],
      [
        "cleanup loses the credential gate",
        (s) => s.replace("if: always() && steps.cred.outputs.have == 'true'", "if: always()"),
        /cleanup step runs without the credential gate/,
      ],
      [
        "the publish value reads conclusion, not outcome",
        (s) => s.replace("steps.score.outcome == 'success'", "steps.score.conclusion == 'success'"),
        /reads the score step's conclusion/,
      ],
      [
        "the publish guard reads conclusion, not outcome",
        (s) => s.replace("steps.score.outcome != 'skipped'", "steps.score.conclusion != 'skipped'"),
        /reads the score step's conclusion/,
      ],
      [
        "an action is pinned to a tag",
        (s) => s.replace(/actions\/checkout@[0-9a-f]{40}/, "actions/checkout@v4"),
        /not pinned/,
      ],
    ];
    for (const [name, edit, expected] of mutants) {
      test(name, () => {
        const mutated = edit(WORKFLOW);
        expect(mutated, "the edit matched nothing, so this mutant is the real file").not.toBe(WORKFLOW);
        const problems = shapeProblems(mutated);
        expect(problems.join("\n")).toMatch(expected);
      });
    }
  });
});
