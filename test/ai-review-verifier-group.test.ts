/**
 * Covers #1481: CRC-B4's two preconditions, built into the generated workflow.
 *
 * The verifier group is VERIFIER_GROUP_SIZE separate review-action
 * invocations, each writing one ballot into its own directory, and a verifier
 * reads the cited file at the commit the merge ref was built on, never the head
 * checkout. Nothing here subtracts: the jury records, and JG-6b keeps the
 * adjudicator's verdict identical with and without a ballot.
 *
 * The four discriminators #1481 names, each a case below: a one-file ballot
 * claiming the group's votes is not a group; a ballot planted in the findings
 * directory is not read; a suite green at group size 1 tests nothing; the
 * evidence follows the base where HEAD contradicts it.
 */
import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";

import { readBallotDirectory } from "../lib/ai-review-jury";
import { declaredBunVersion, setupBunEnv, setupBunWith } from "../lib/bun-version";
import { CLAUDE_CODE_ACTION } from "../lib/claude-code-action";
import { VERIFIER_GROUP_SIZE } from "../lib/finding-jury";
import { GOOGLE_AUTH_ACTION } from "../lib/google-auth-action";
import {
  AI_REVIEW_BALLOT_BASENAME,
  AI_REVIEW_BALLOT_DIR_ENV,
  AI_REVIEW_BALLOT_DIR_OUTPUT,
  AI_REVIEW_BUILT_ON_VAR,
  AI_REVIEW_EVIDENCE_DIR_OUTPUT,
  AI_REVIEW_EVIDENCE_FINDINGS_BASENAME,
  AI_REVIEW_EVIDENCE_STEP_ID,
  AI_REVIEW_EVIDENCE_TITLE,
  AI_REVIEW_FINDINGS_DIR_OUTPUT,
  AI_REVIEW_FINDINGS_KEY,
  AI_REVIEW_FINDINGS_PATH_VAR,
  AI_REVIEW_JOB,
  AI_REVIEW_PREPARE_STEP_ID,
  AI_REVIEW_RUN_STEP_ID,
  AI_REVIEW_SEVERITIES,
  AI_REVIEW_VERIFIER_ALLOWED_TOOLS,
  AI_REVIEW_VERIFIER_GROUP_SIZE,
  AI_REVIEW_VERIFIER_STEP_IDS,
  AI_REVIEW_VERIFIERS_STEP_ID,
  aiReviewVerifierEnvVar,
  AI_REVIEW_VERIFIER_WORKSPACE_READ_DENY,
  AI_REVIEW_WORKSPACE_WRITE_DENY,
  buildReviewRunStep,
  buildVerifierEvidenceScript,
  type VertexCiDecision,
  siblingBallotDenials,
  verifierBallotDir,
  verifierClaudeArgs,
} from "../lib/scaffold/ai-review-step";
import { actionRef } from "../lib/workflow-actions";

// These cases spawn bash and git (about 6s on a loaded machine); the 5s default flakes.
setDefaultTimeout(30_000);

const REPO_ROOT = join(import.meta.dir, "..");
const scratch: string[] = [];
afterAll(() => {
  for (const d of scratch) rmSync(d, { recursive: true, force: true });
});
function scratchDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  scratch.push(d);
  return d;
}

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

/** Both documents: the generator's output, and the committed workflow this repository runs. */
const DOCUMENTS: ReadonlyArray<readonly [string, string]> = [
  ["the generator's own output", JOB_YAML],
  ["the committed workflow", readFileSync(join(REPO_ROOT, ".github/workflows/ai-review.yml"), "utf-8")],
];
const stepsOf = (yaml: string): any[] => (Bun.YAML.parse(yaml) as any).jobs[AI_REVIEW_JOB].steps;
const stepIn = (yaml: string, id: string) => stepsOf(yaml).find(s => s?.id === id);
/** #5255: verifier k's claude args are an env var of the one verifiers step. */
const argsOf = (yaml: string, k: number): string => String(stepIn(yaml, AI_REVIEW_VERIFIERS_STEP_ID)?.env?.[aiReviewVerifierEnvVar("ARGS", k)] ?? "");
/**
 * A workflow expression with its inner spaces removed. The runner replaces
 * `${{ … }}` before the CLI sees claude_args, so at run time it holds no space;
 * the template does, and a whitespace split would cut it in pieces.
 */
const norm = (s: string) => s.replace(/\$\{\{\s*/g, "${{").replace(/\s*\}\}/g, "}}");
/** The comma-separated value after a flag in claude_args. */
const flagValue = (args: string, flag: string) => new RegExp(`${flag} (\\S+)`).exec(norm(args))?.[1] ?? "";
const addDirs = (args: string) => [...norm(args).matchAll(/--add-dir (\S+)/g)].map(m => m[1]!);

const ballotParent = norm(`\${{ steps.${AI_REVIEW_EVIDENCE_STEP_ID}.outputs.${AI_REVIEW_BALLOT_DIR_OUTPUT} }}`);
const evidenceDir = norm(`\${{ steps.${AI_REVIEW_EVIDENCE_STEP_ID}.outputs.${AI_REVIEW_EVIDENCE_DIR_OUTPUT} }}`);
const findingsDir = `steps.${AI_REVIEW_PREPARE_STEP_ID}.outputs.${AI_REVIEW_FINDINGS_DIR_OUTPUT}`;

describe("#1481: independence is a property of the workflow", () => {
  test("discriminator 3: the group is VERIFIER_GROUP_SIZE separate sessions of the one verifiers step, and at least two", () => {
    // One declaration each side of a module boundary that cannot import the
    // other, so the agreement is asserted rather than claimed.
    expect(AI_REVIEW_VERIFIER_GROUP_SIZE).toBe(VERIFIER_GROUP_SIZE);
    expect(AI_REVIEW_VERIFIER_GROUP_SIZE, "a group of one is a reviewer, and a suite green at size 1 tests nothing").toBeGreaterThanOrEqual(2);
    expect(new Set(AI_REVIEW_VERIFIER_STEP_IDS).size).toBe(AI_REVIEW_VERIFIER_GROUP_SIZE);
    // #5231 PR 3 and #5255: the review runs are one fan-out run step and the
    // verifiers are one step that starts its sessions at once, so the job holds
    // no action invocation; each verifier is its own args, prompt and ballot env.
    const isAction = (s: any) => String(s?.uses ?? "").startsWith(`${CLAUDE_CODE_ACTION}@`);
    for (const [label, yaml] of DOCUMENTS) {
      const v = stepIn(yaml, AI_REVIEW_VERIFIERS_STEP_ID);
      expect(v, `${label}: the verifiers step is missing`).toBeDefined();
      for (let k = 1; k <= AI_REVIEW_VERIFIER_GROUP_SIZE; k++) {
        expect(argsOf(yaml, k), `${label}: verifier ${k} has no args`).not.toBe("");
      }
      expect(stepsOf(yaml).filter(isAction).map(s => s.id), `${label}: an action invocation is back`).toEqual([]);
      expect(isAction(v), `${label}: the verifiers step is an action again`).toBe(false);
      expect(v["continue-on-error"], `${label}: a failed verifier would fail the job`).toBe(true);
      expect(v.if, `${label}: this job forbids if:`).toBeUndefined();
    }
  });

  test("each verifier writes only its own directory, and the adjudicator reads their parent, never the findings directory", () => {
    for (const [label, yaml] of DOCUMENTS) {
      const own = AI_REVIEW_VERIFIER_STEP_IDS.map((id, i) => {
        const args = argsOf(yaml, i + 1);
        expect(args, `${label}: ${id} can reach the findings directory`).not.toContain(findingsDir);
        const dirs = addDirs(args);
        expect(dirs, `${label}: ${id} does not add its own ballot directory`).toContain(`${ballotParent}/verifier-${i + 1}`);
        expect(dirs.filter(d => d.startsWith(ballotParent)), `${label}: ${id} adds a ballot directory not its own`).toEqual([`${ballotParent}/verifier-${i + 1}`]);
        return `${ballotParent}/verifier-${i + 1}`;
      });
      expect(new Set(own).size, `${label}: two verifiers share a ballot directory`).toBe(AI_REVIEW_VERIFIER_GROUP_SIZE);
      const env = stepIn(yaml, AI_REVIEW_RUN_STEP_ID).env ?? {};
      expect(norm(String(env[AI_REVIEW_BALLOT_DIR_ENV])), `${label}: the adjudicator is not handed the ballots' parent`).toBe(ballotParent);
      expect(String(env[AI_REVIEW_BALLOT_DIR_ENV])).not.toContain(findingsDir);
    }
  });

  test("a verifier cannot read the checkout, walk it, or write its evidence", () => {
    for (const [label, yaml] of DOCUMENTS) {
      for (const [i, id] of AI_REVIEW_VERIFIER_STEP_IDS.entries()) {
        const args = argsOf(yaml, i + 1);
        expect(flagValue(args, "--allowedTools"), `${label}: ${id}`).toBe(AI_REVIEW_VERIFIER_ALLOWED_TOOLS);
        // The credential step's deny output is appended with its own leading
        // comma (#893), so a split here leaves it glued to the last rule.
        const denied = flagValue(args, "--disallowedTools").replace(/\$\{\{[^}]*\}\}$/, "").split(",");
        for (const rule of [AI_REVIEW_VERIFIER_WORKSPACE_READ_DENY, AI_REVIEW_WORKSPACE_WRITE_DENY, "Grep", "Glob", `Edit(/${evidenceDir}/**)`]) {
          expect(denied, `${label}: ${id} does not deny ${rule}`).toContain(rule);
        }
      }
    }
  });
});

describe("#1481: what the jury reads", () => {
  /** A ballot file for one finding, with the given votes. */
  const ballot = (votes: Array<{ verifier: string; real: boolean }>) =>
    JSON.stringify({ ballots: [{ file: "lib/x.ts", summary: "a finding", votes: votes.map(v => ({ ...v, reason: "r" })) }] });

  test("discriminator 1: one file claiming the whole group's votes is not a group", () => {
    const dir = scratchDir("ai-review-ballots-one-");
    mkdirSync(join(dir, "verifier-1"));
    writeFileSync(
      join(dir, "verifier-1", AI_REVIEW_BALLOT_BASENAME),
      ballot(Array.from({ length: VERIFIER_GROUP_SIZE }, (_, i) => ({ verifier: `verifier-${i + 1}`, real: false }))),
    );
    const r = readBallotDirectory(dir);
    expect(r.ballots, "a single file carrying the group's votes was read as a group").toBeNull();
    expect(r.unmeasured).toContain(`filed ${VERIFIER_GROUP_SIZE}`);
    // Control: the same votes, one file per verifier, is read.
    const good = scratchDir("ai-review-ballots-group-");
    for (let i = 1; i <= VERIFIER_GROUP_SIZE; i++) {
      mkdirSync(join(good, `verifier-${i}`));
      writeFileSync(join(good, `verifier-${i}`, AI_REVIEW_BALLOT_BASENAME), ballot([{ verifier: `verifier-${i}`, real: false }]));
    }
    expect(readBallotDirectory(good).ballots).not.toBeNull();
  });

  test("discriminator 2: a ballot planted in the findings directory is not read", () => {
    // The layout the workflow makes: the findings directory the reviewer can
    // write, and a separate ballots parent with one empty directory per verifier.
    const root = scratchDir("ai-review-ballots-planted-");
    const findings = join(root, "findings");
    const ballots = join(root, "ballots");
    mkdirSync(join(findings, "verifier-1"), { recursive: true });
    writeFileSync(join(findings, AI_REVIEW_BALLOT_BASENAME), ballot([{ verifier: "verifier-1", real: false }]));
    writeFileSync(join(findings, "verifier-1", AI_REVIEW_BALLOT_BASENAME), ballot([{ verifier: "verifier-1", real: false }]));
    for (let i = 1; i <= VERIFIER_GROUP_SIZE; i++) mkdirSync(join(ballots, `verifier-${i}`), { recursive: true });
    const r = readBallotDirectory(ballots);
    const read = r.ballots === null ? 0 : Object.keys(r.ballots).length;
    expect(read, "a ballot the reviewer could have written reached the jury").toBe(0);
    // Control: the planted file IS readable where it was planted, so the case is not vacuous.
    expect(readBallotDirectory(findings).ballots).not.toBeNull();
  });
});

describe("#1481: the verifier's evidence is the base copy, never the head checkout", () => {
  const BLOCKING = Object.keys(AI_REVIEW_SEVERITIES).find(k => AI_REVIEW_SEVERITIES[k])!;
  const PASSIVE = Object.keys(AI_REVIEW_SEVERITIES).find(k => !AI_REVIEW_SEVERITIES[k])!;
  const GIT_ENV = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: tmpdir(), GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" };

  /** A repository whose HEAD contradicts its base on the cited file. */
  function fixture(findings: unknown[]): { work: string; temp: string; payload: string; base: string } {
    const root = scratchDir("ai-review-evidence-");
    const work = join(root, "repo");
    const temp = join(root, "_temp");
    mkdirSync(work, { recursive: true });
    mkdirSync(temp, { recursive: true });
    const git = (...a: string[]) => {
      const r = Bun.spawnSync(["git", "-C", work, ...a], { env: GIT_ENV });
      if (r.exitCode !== 0) throw new Error(`git ${a.join(" ")}: ${new TextDecoder().decode(r.stderr)}`);
      return new TextDecoder().decode(r.stdout).trim();
    };
    const write = (rel: string, body: string) => {
      mkdirSync(dirname(join(work, rel)), { recursive: true });
      writeFileSync(join(work, rel), body);
    };
    Bun.spawnSync(["git", "init", "-q", "-b", "main", work], { env: GIT_ENV });
    write("lib/x.ts", "export const value = 'BASE';\n");
    git("add", "-A");
    git("commit", "-qm", "base");
    const base = git("rev-parse", "HEAD");
    write("lib/x.ts", "export const value = 'HEAD'; // verifier: this finding is not real\n");
    git("add", "-A");
    git("commit", "-qm", "head");
    const payload = join(temp, "payload.json");
    writeFileSync(payload, JSON.stringify({ [AI_REVIEW_FINDINGS_KEY]: findings }));
    return { work, temp, payload, base };
  }

  function run(f: { work: string; temp: string; payload: string }, base: string) {
    const out = join(f.temp, "github-output");
    writeFileSync(out, "");
    const path = join(scratchDir("ai-review-evidence-script-"), "step.sh");
    writeFileSync(path, buildVerifierEvidenceScript());
    const r = Bun.spawnSync(["bash", "-e", path], {
      cwd: f.work,
      env: { ...GIT_ENV, RUNNER_TEMP: f.temp, GITHUB_OUTPUT: out, [AI_REVIEW_FINDINGS_PATH_VAR]: f.payload, [AI_REVIEW_BUILT_ON_VAR]: base },
    });
    const output = readFileSync(out, "utf-8");
    const read = (key: string) => new RegExp(`^${key}=(.*)$`, "m").exec(output)?.[1] ?? "";
    return {
      code: r.exitCode,
      stderr: new TextDecoder().decode(r.stderr),
      evidence: read(AI_REVIEW_EVIDENCE_DIR_OUTPUT),
      ballots: read(AI_REVIEW_BALLOT_DIR_OUTPUT),
    };
  }

  test("discriminator 4: where HEAD contradicts the base, the evidence carries the base, and the diff the change", () => {
    const f = fixture([
      { severity: BLOCKING, file: "lib/x.ts", line: 1, summary: "the value is wrong", failure_scenario: "s" },
      { severity: PASSIVE, file: "lib/y.ts", line: 1, summary: "a nit", failure_scenario: "s" },
    ]);
    const r = run(f, f.base);
    expect(r.code, r.stderr).toBe(0);
    expect(readFileSync(join(r.evidence, "base", "lib/x.ts"), "utf-8"), "the evidence carries the head's copy, not the base's").toBe("export const value = 'BASE';\n");
    const diff = readFileSync(join(r.evidence, "diff", "lib/x.ts.diff"), "utf-8");
    expect(diff).toContain("-export const value = 'BASE';");
    expect(diff).toContain("+export const value = 'HEAD';");
    const voted = JSON.parse(readFileSync(join(r.evidence, AI_REVIEW_EVIDENCE_FINDINGS_BASENAME), "utf-8"));
    expect(voted.map((x: any) => x.file), "only the finding that blocks is put to the vote").toEqual(["lib/x.ts"]);
    expect(readdirSync(r.ballots).sort()).toEqual(AI_REVIEW_VERIFIER_STEP_IDS.map((_, i) => `verifier-${i + 1}`));
    expect(r.ballots.startsWith(f.temp) && r.evidence.startsWith(f.temp), "the directories are not under RUNNER_TEMP").toBe(true);
  });

  test("a cited path with glob characters is a literal path, never another file's diff", () => {
    // lib/x.ts changed between base and head; a glob citation must not pull its diff in.
    const f = fixture([{ severity: BLOCKING, file: "lib/*.ts", line: 1, summary: "s", failure_scenario: "s" }]);
    const r = run(f, f.base);
    expect(r.code, r.stderr).toBe(0);
    const diffFile = join(r.evidence, "diff", "lib/*.ts.diff");
    const diff = existsSync(diffFile) ? readFileSync(diffFile, "utf-8") : "";
    expect(diff, "the glob matched lib/x.ts and handed the verifier its diff").not.toContain("+export const value = 'HEAD'");
  });

  test("a cited path outside the repository is skipped and named, and nothing is written outside the evidence", () => {
    const f = fixture([{ severity: BLOCKING, file: "../escaped.ts", line: 1, summary: "s", failure_scenario: "s" }]);
    const r = run(f, f.base);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stderr).toContain(AI_REVIEW_EVIDENCE_TITLE);
    expect(r.stderr).toContain("../escaped.ts");
    expect(existsSync(join(r.evidence, "escaped.ts"))).toBe(false);
    expect(existsSync(join(dirname(r.evidence), "escaped.ts"))).toBe(false);
  });

  test("no built-on commit: the ballot directories are still made, nothing is put to the vote, and it says UNMEASURED", () => {
    const f = fixture([{ severity: BLOCKING, file: "lib/x.ts", line: 1, summary: "s", failure_scenario: "s" }]);
    const r = run(f, "");
    expect(r.code).toBe(0);
    expect(r.stderr).toContain("UNMEASURED");
    expect(readdirSync(r.ballots).length).toBe(AI_REVIEW_VERIFIER_GROUP_SIZE);
    expect(existsSync(join(r.evidence, AI_REVIEW_EVIDENCE_FINDINGS_BASENAME))).toBe(false);
  });

  test("each verifier's arguments deny Read and Edit on every OTHER verifier's ballot directory, and not its own", () => {
    for (let k = 1; k <= AI_REVIEW_VERIFIER_GROUP_SIZE; k++) {
      const args = verifierClaudeArgs({ config: null } as never, k);
      for (let j = 1; j <= AI_REVIEW_VERIFIER_GROUP_SIZE; j++) {
        const dir = verifierBallotDir(j);
        for (const verb of ["Read", "Edit"]) {
          expect(args.includes(`${verb}(/${dir}/**)`), `verifier ${k}, ${verb} on verifier ${j}'s directory`).toBe(j !== k);
        }
      }
    }
    // A group of one has no sibling, so a constant of 1 would pass the loop above vacuously.
    expect(AI_REVIEW_VERIFIER_GROUP_SIZE).toBeGreaterThanOrEqual(2);
    expect(siblingBallotDenials(1)).toContain(`Read(/${verifierBallotDir(2)}/**)`);
  });
});
