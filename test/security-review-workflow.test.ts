/**
 * Covers CRC-C1 (CODE-REVIEW-CONVERGENCE-SPEC.md), #3156, ADR-032:
 * security review is a separate automated pass. `rungate scaffold` emits
 * `.github/workflows/security-review.yml`, a CodeQL analysis of every pull
 * request's TypeScript, JavaScript and workflow files, beside `ai-review` and
 * independent of it, in a tree whose config sets `ci.codeql: true`. This
 * repository sets it, and its copy is the generated one.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { loadRungateConfig } from "../lib/config-loader";
import { OWNED_FILES } from "../lib/scaffold/owned-files";
import {
  CODEQL_LANGUAGES,
  SECURITY_REVIEW_JOB,
  SECURITY_REVIEW_WORKFLOW_FILE,
  buildSecurityReviewWorkflow,
  codeqlEnabled,
  maskSecurityReview,
} from "../lib/scaffold/security-review-workflow";
import { createCiWorkflows } from "../lib/scaffold/steps";
import { workflowCensus } from "../lib/scaffold/workflow-census";
import { FULL_SHA, actionPin, actionRef } from "../lib/workflow-actions";

const ROOT = join(import.meta.dir, "..");
const scratch: string[] = [];
afterAll(() => {
  for (const d of scratch) rmSync(d, { recursive: true, force: true });
});

/** Scaffold the workflows into a scratch tree whose `ci` is `ci`, and report what it did. */
function scaffold(ci: Record<string, unknown>): { root: string; actions: string[] } {
  const root = mkdtempSync(join(tmpdir(), "rg-3156-"));
  scratch.push(root);
  mkdirSync(join(root, ".claude", "rungate"), { recursive: true });
  writeFileSync(
    join(root, ".claude", "rungate", "config.json"),
    JSON.stringify({ slug: "codeql3156", test: { command: "bun test", timeout: 300000 }, ci }),
  );
  const actions: string[] = [];
  createCiWorkflows(root, actions, { force: true });
  return { root, actions };
}

const generatedPath = (root: string) => join(root, ".github", "workflows", SECURITY_REVIEW_WORKFLOW_FILE);

type Step = { uses?: string; with?: Record<string, string>; run?: string };
type Doc = {
  on: Record<string, Record<string, unknown> | null>;
  permissions: Record<string, string>;
  jobs: Record<
    string,
    {
      permissions?: Record<string, string>;
      strategy?: { "fail-fast"?: boolean; matrix?: { include?: Record<string, string>[] } };
      steps: Step[];
    }
  >;
};

/** The workflow the scaffold wrote for a tree that opts in, parsed. */
function emitted(): { text: string; doc: Doc } {
  const { root } = scaffold({ codeql: true });
  const text = readFileSync(generatedPath(root), "utf-8");
  return { text, doc: Bun.YAML.parse(text) as Doc };
}

describe("CRC-C1: security review is a separate automated pass — CodeQL, generated beside ai-review", () => {
  test("CRC-C1: a tree that sets ci.codeql gets security-review.yml, and its one job is analyze", () => {
    const { doc } = emitted();
    expect(Object.keys(doc.jobs), "the job is analyze, never CodeQL: that name is the result check").toEqual([
      SECURITY_REVIEW_JOB,
    ]);
    expect(SECURITY_REVIEW_JOB).toBe("analyze");
  });

  test("CRC-C1: every pull request is analysed — no paths or paths-ignore under any trigger", () => {
    const { doc } = emitted();
    expect(Object.keys(doc.on).sort(), "pull_request, the merge queue, push to the base, and weekly").toEqual([
      "merge_group",
      "pull_request",
      "push",
      "schedule",
    ]);
    for (const event of ["pull_request", "merge_group", "push"] as const) {
      const trigger = doc.on[event] ?? {};
      // A required check whose workflow skips a pull request never reports,
      // and the merge waits on it forever (ADR-032 decision 2).
      expect(Object.keys(trigger), `${event} carries a path filter`).not.toContain("paths");
      expect(Object.keys(trigger), `${event} carries a path filter`).not.toContain("paths-ignore");
    }
    // No base filter on a pull request (#1136): a stacked one would run nothing.
    // Types, and nothing else: `edited` hears a stacked pull request retargeted to main.
    expect(doc.on.pull_request, "pull_request is filtered").toEqual({
      types: ["opened", "synchronize", "reopened", "edited"],
    });
    // A queue's gh-readonly-queue/ ref matches no branch list (#765).
    expect(doc.on.merge_group, "merge_group is filtered").toBeNull();
    expect((doc.on.push ?? {}).branches, "push runs on the default branch").toEqual(["main"]);
  });

  test("CRC-C1: it analyses javascript-typescript and actions, build-mode none, on the default suite", () => {
    const { doc } = emitted();
    const job = doc.jobs[SECURITY_REVIEW_JOB]!;
    expect(job.strategy?.matrix?.include).toEqual([
      { language: "javascript-typescript", "build-mode": "none" },
      { language: "actions", "build-mode": "none" },
    ]);
    expect([...CODEQL_LANGUAGES]).toEqual(["javascript-typescript", "actions"]);
    // One language failing must not cancel the other's analysis.
    expect(job.strategy?.["fail-fast"]).toBe(false);

    const init = job.steps.find(s => (s.uses ?? "").startsWith("github/codeql-action/init@"));
    expect(init, "no codeql-action/init step").toBeDefined();
    expect(init!.with?.languages).toBe("${{ matrix.language }}");
    expect(init!.with?.["build-mode"]).toBe("${{ matrix.build-mode }}");
    expect(init!.with ?? {}, "a queries: input replaces the default suite").not.toHaveProperty("queries");
    expect(init!.with ?? {}, "a config file can replace the default suite").not.toHaveProperty("config-file");

    const analyze = job.steps.find(s => (s.uses ?? "").startsWith("github/codeql-action/analyze@"));
    expect(analyze, "no codeql-action/analyze step, so nothing is uploaded").toBeDefined();
    expect(analyze!.with?.category).toBe("/language:${{ matrix.language }}");
    const order = job.steps.map(s => s.uses ?? "");
    expect(order.findIndex(u => u.startsWith("actions/checkout@")), "checkout runs first").toBe(0);
    expect(order.indexOf(analyze!.uses!), "analyze runs after init").toBeGreaterThan(order.indexOf(init!.uses!));
  });

  test("CRC-C1: the job may upload results, and the workflow grants nothing else to write", () => {
    const { doc } = emitted();
    expect(doc.permissions).toEqual({ contents: "read" });
    expect(doc.jobs[SECURITY_REVIEW_JOB]!.permissions).toEqual({
      actions: "read",
      contents: "read",
      "security-events": "write",
    });
  });

  test("CRC-C1: codeql-action is declared and pinned to a full commit SHA, so Renovate leaves it alone", () => {
    const { text } = emitted();
    for (const action of ["github/codeql-action/init", "github/codeql-action/analyze"]) {
      const pin = actionPin(action);
      expect(pin, `${action} is not declared in lib/workflow-actions.ts`).not.toBeNull();
      expect(pin!.style, `${action} is third-party and must be SHA-pinned`).toBe("sha");
      expect(pin!.sha).toMatch(FULL_SHA);
      expect(text, `${action} is not emitted at its declared pin`).toContain(`uses: ${actionRef(action)}`);
    }
    // One commit for both halves of the action: a split pin runs an init and
    // an analyze from two different releases.
    expect(actionPin("github/codeql-action/init")!.sha).toBe(actionPin("github/codeql-action/analyze")!.sha);
  });

  test("CRC-C1: it is separate from ai-review — its own file, no Claude action, and no dependency on that job", () => {
    const { root } = scaffold({ codeql: true });
    const text = readFileSync(generatedPath(root), "utf-8");
    const aiReview = readFileSync(join(root, ".github", "workflows", "ai-review.yml"), "utf-8");
    expect(text).not.toContain("claude-code-action");
    expect(text).not.toMatch(/workflow_run|needs:/);
    // The review runs the claude CLI directly (#5231, #5255): its executable
    // variable is the mark that the review is still in the file.
    expect(aiReview, "the AI review must stay, beside it").toContain("AI_REVIEW_CLAUDE_EXECUTABLE");
    expect(aiReview).not.toContain("codeql-action");
  });
});

describe("CRC-C1 / ADR-032 decision 5: only a tree that sets ci.codeql to true gets the workflow", () => {
  test("CRC-C1: the switch reads the boolean true and nothing else", () => {
    expect(codeqlEnabled({ codeql: true })).toBe(true);
    for (const value of [undefined, null, false, "true", "TRUE", 1, {}, []]) {
      expect(codeqlEnabled({ codeql: value }), `ci.codeql = ${JSON.stringify(value)} turned it on`).toBe(false);
    }
    expect(codeqlEnabled(undefined)).toBe(false);
    expect(codeqlEnabled(null)).toBe(false);
  });

  test("CRC-C1: a tree without ci.codeql gets no security-review.yml, and the report says why", () => {
    for (const ci of [{}, { codeql: "true" }, { codeql: false }]) {
      const { root, actions } = scaffold(ci);
      expect(existsSync(generatedPath(root)), `ci = ${JSON.stringify(ci)} wrote the workflow`).toBe(false);
      // The rest of the set is still written, so the absence is this switch's.
      expect(existsSync(join(root, ".github", "workflows", "ai-review.yml"))).toBe(true);
      const said = actions.filter(a => a.includes(SECURITY_REVIEW_WORKFLOW_FILE));
      expect(said.length, `ci = ${JSON.stringify(ci)}: the scaffold said nothing about it`).toBe(1);
      expect(said[0]).toMatch(/^SKIP: .*ci\.codeql/);
    }
  });

  test("CRC-C1: a config that does not parse stops the scaffold, so it never reads as ci.codeql being off", () => {
    const dir = mkdtempSync(join(tmpdir(), "rg-3156-bad-"));
    scratch.push(dir);
    mkdirSync(join(dir, ".claude", "rungate"), { recursive: true });
    writeFileSync(join(dir, ".claude", "rungate", "config.json"), '{"ci":{"codeql":true,}');
    const actions: string[] = [];
    expect(() => createCiWorkflows(dir, actions, { force: true })).toThrow(/JSON/);
    expect(actions.filter(a => a.includes(SECURITY_REVIEW_WORKFLOW_FILE)), "a SKIP line was written about a config nobody read").toEqual([]);
    expect(existsSync(generatedPath(dir))).toBe(false);
  });

  test("CRC-C1: a tree that sets it is told the file was written", () => {
    const { actions } = scaffold({ codeql: true });
    const said = actions.filter(a => a.includes(SECURITY_REVIEW_WORKFLOW_FILE));
    expect(said.length, actions.join("\n")).toBe(1);
    expect(said[0]).not.toMatch(/^SKIP|^REFUSED/);
  });

  test("CRC-C1: ci.runner and ci.branches reach it, as they reach ci.yml — branches on push only", () => {
    const { root } = scaffold({ codeql: true, runner: "ubuntu-24.04", branches: ["main", "release/*"] });
    const doc = Bun.YAML.parse(readFileSync(generatedPath(root), "utf-8")) as Doc & {
      jobs: Record<string, { "runs-on": string }>;
    };
    expect(doc.jobs[SECURITY_REVIEW_JOB]!["runs-on"]).toBe("ubuntu-24.04");
    expect((doc.on.push ?? {}).branches).toEqual(["main", "release/*"]);
    // ci.branches never narrows the pull requests it analyses (#1136).
    expect(doc.on.pull_request).toEqual({ types: ["opened", "synchronize", "reopened", "edited"] });
  });
});

describe("CRC-C1: the scaffold owns it, and this repository runs it", () => {
  test("CRC-C1: the file is a job-preserving owned file", () => {
    const row = OWNED_FILES.find(f => f.path === `.github/workflows/${SECURITY_REVIEW_WORKFLOW_FILE}`);
    expect(row?.strategy, "security-review.yml is not in OWNED_FILES").toBe("job-preserving");
    expect(row!.avoid).toContain("`analyze`");
    expect(row!.customize).toContain("ci.codeql");
  });

  test("CRC-C1: this repository sets ci.codeql to true", () => {
    expect(codeqlEnabled(loadRungateConfig(ROOT).ci)).toBe(true);
  });

  test("CRC-C1: this repository's copy is the generated one, untouched", () => {
    const row = workflowCensus(ROOT).files.find(f => f.name === SECURITY_REVIEW_WORKFLOW_FILE);
    expect(row?.status, row?.detail).toBe("generated-and-unchanged");
  });

  test("CRC-C1: the builder is what the scaffold wrote, so the cases above read the real text", () => {
    const { root } = scaffold({ codeql: true });
    const body = buildSecurityReviewWorkflow({
      runsOn: '"ubuntu-latest"',
      branches: ["main"],
      checkout: actionRef("actions/checkout"),
      init: actionRef("github/codeql-action/init"),
      analyze: actionRef("github/codeql-action/analyze"),
    });
    expect(readFileSync(generatedPath(root), "utf-8")).toContain(body.split("\n").slice(1).join("\n"));
  });
});

describe("#3334 / ADR-032 decision 7: a pull request from a fork — the policy is fail-closed, and it is written down", () => {
  // The configs the generator accepts: the default, a custom runner, and a branch list.
  const CONFIGS: Record<string, unknown>[] = [
    { codeql: true },
    { codeql: true, runner: "ubuntu-24.04" },
    { codeql: true, branches: ["main", "release/*"] },
  ];

  test("#3334: a fork's pull request runs on pull_request, never pull_request_target, and the only write grant is the upload's", () => {
    for (const ci of CONFIGS) {
      const { root } = scaffold(ci);
      const text = readFileSync(generatedPath(root), "utf-8");
      const doc = Bun.YAML.parse(text) as Doc;
      // pull_request_target hands a fork's change a write token and secrets.
      expect(Object.keys(doc.on), `ci = ${JSON.stringify(ci)}`).not.toContain("pull_request_target");
      expect(text, `ci = ${JSON.stringify(ci)}`).not.toContain("pull_request_target");
      // The only write grant is the upload's, on the job: a fork's token is downgraded to read.
      expect(doc.permissions).toEqual({ contents: "read" });
      expect(doc.jobs[SECURITY_REVIEW_JOB]!.permissions).toEqual({
        actions: "read",
        contents: "read",
        "security-events": "write",
      });
    }
  });

  test("#3334: nothing turns a fork's failed upload into a pass — no continue-on-error, no fork skip, no if on the job or its steps", () => {
    for (const ci of CONFIGS) {
      const { root } = scaffold(ci);
      const text = readFileSync(generatedPath(root), "utf-8");
      const job = (Bun.YAML.parse(text) as Doc).jobs[SECURITY_REVIEW_JOB]! as unknown as Record<string, unknown> & { steps: Record<string, unknown>[] };
      // An allowlist per level: a key that is not named here (continue-on-error, if,
      // needs, timeout-minutes) is refused, so a tolerance nobody thought of fails too.
      expect(Object.keys(job).sort(), "an unlisted job key could let a fork's failure pass").toEqual(["permissions", "runs-on", "steps", "strategy"]);
      const strategy = job.strategy as Record<string, unknown>;
      expect(Object.keys(strategy).sort(), "an unlisted strategy key").toEqual(["fail-fast", "matrix"]);
      expect(strategy["fail-fast"]).toBe(false);
      for (const step of job.steps) {
        expect(Object.keys(step).every(k => k === "uses" || k === "with"), "an unlisted step key (continue-on-error, if, timeout-minutes)").toBe(true);
      }
      expect(text, "a fork test on head.repo is a skip written as an expression").not.toContain("head.repo");
    }
  });

  test("#3334: the generator docblock states the fork policy beside the ADR", () => {
    // Fails if the docblock section is deleted or its three commitments are dropped.
    const src = readFileSync(join(ROOT, "lib", "scaffold", "security-review-workflow.ts"), "utf-8").replace(/\n \*\s+/g, " ");
    expect(src.includes("## A pull request from a fork: fail-closed"), "docblock fork heading removed").toBe(true);
    expect(src.includes("nothing here turns a fork's missing result into a pass"), "docblock policy sentence removed").toBe(true);
    expect(src.includes("`pull_request`, never `pull_request_target`"), "docblock pull_request_target line removed").toBe(true);
    expect(src.includes("no `continue-on-error`"), "docblock continue-on-error line removed").toBe(true);
  });

  test("#3334: ADR-032 the ADR-032 decision 7 lines (the ADR only; the docblock is prose)", () => {
    // The behaviour is bound by the workflow assertions above; this binds the
    // decision's text to its exact lines, so a reversal edits a line this test names.
    const adrFile = readdirSync(join(ROOT, "docs", "adr")).find(f => f.startsWith("ADR-032"))!;
    const adr = readFileSync(join(ROOT, "docs", "adr", adrFile), "utf-8");
    const lines = adr.split("\n");
    expect(lines.some(l => l.startsWith("   - **Chosen:** run the analysis as for any pull request and accept the outcome.")), "decision 7 Chosen bullet changed").toBe(true);
    expect(lines.some(l => l.startsWith("   - **Declined: a neutral result**")), "decision 7 omits the declined neutral result").toBe(true);
    expect(lines.some(l => l.startsWith("   - **Declined: `pull_request_target`.**")), "decision 7 omits the declined pull_request_target").toBe(true);
    const undecided = adr.match(/## Not decided here([\s\S]*?)(?:\n## |$)/)?.[1];
    expect(undecided, "ADR-032 has no Not decided here section to check").toBeDefined();
    expect(undecided!, "ADR-032 still lists the fork policy as undecided").not.toMatch(/\bfork/i);
  });
});

describe("#3990: maskSecurityReview strips trailing newlines in linear time (js/polynomial-redos)", () => {
  test("a body of 100,000 newlines inside the text masks in under 100 ms, and trailing newlines still go", () => {
    const adversarial = "a" + "\n".repeat(100_000) + "b";
    const started = performance.now();
    const masked = maskSecurityReview(adversarial);
    const elapsed = performance.now() - started;
    expect(masked.startsWith("a\n")).toBe(true);
    expect(masked.endsWith("b")).toBe(true);
    expect(elapsed, `took ${elapsed.toFixed(0)} ms`).toBeLessThan(100);
    expect(maskSecurityReview("x\n\n\n")).toBe("x");
  });
});
