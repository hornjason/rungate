/**
 * Covers SC-2846 (SPEC-TO-BOARD-PIPELINE-SPEC.md), ADR-047 decision 5, #3903:
 * `rungate scaffold --ai-review vertex|oauth|api-key|none` writes the
 * `ci.vertex` block (or removes the review job for `none`), offers only the
 * providers the providers spike measured, prints the credential as one command
 * and checks it, and prints an unreadable credential as UNMEASURED.
 * Every case runs the real function against a scratch project with fake
 * probes; what was written is read back from disk, not from the report.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import {
  AI_REVIEW_MODES,
  AI_REVIEW_SETUP_PROVIDERS,
  AI_REVIEW_WORKFLOW_FILE,
  aiReviewCredentialState,
  aiReviewProviderReading,
  aiReviewVertexBlock,
  parseAiReviewFlags,
  vertexCiConfig,
  type AiReviewSetupReading,
} from "../lib/scaffold/ai-review-step";
import type { HumanStepProbes } from "../lib/scaffold/human-steps";
import {
  applyAiReviewFlag,
  readAiReviewSetup,
  evaluateSteps,
  readSetup,
  SETUP_STEPS,
  type SetupContext,
  type SetupProbes,
} from "../lib/scaffold/setup-steps";

const ROOT = join(import.meta.dir, "..");
const read = <T>(value: T) => ({ kind: "READ", value }) as const;
const unmeasured = (why: string) => ({ kind: "UNMEASURED", why }) as const;

const scratch: string[] = [];
afterAll(() => scratch.forEach(d => rmSync(d, { recursive: true, force: true })));

const PROVIDER = "projects/123456789/locations/global/workloadIdentityPools/gh/providers/rungate";

/** A scaffolded-looking project: a config, ci.yml and ai-review.yml. */
function project(ci: Record<string, unknown> = {}): string {
  const root = mkdtempSync(join(tmpdir(), "setup-ai-review-"));
  scratch.push(root);
  mkdirSync(join(root, ".claude", "rungate"), { recursive: true });
  writeFileSync(join(root, ".claude", "rungate", "config.json"), JSON.stringify({ project: "x", ci }, null, 2) + "\n");
  mkdirSync(join(root, ".github", "workflows"), { recursive: true });
  writeFileSync(join(root, ".github", "workflows", "ci.yml"), "name: ci\n");
  writeFileSync(join(root, ".github", "workflows", AI_REVIEW_WORKFLOW_FILE), "name: AI Review\n");
  return root;
}

const configOf = (root: string) => JSON.parse(readFileSync(join(root, ".claude", "rungate", "config.json"), "utf-8"));

function probes(secrets: ReturnType<typeof read<string[]>> | ReturnType<typeof unmeasured>): SetupProbes {
  const human: HumanStepProbes = {
    slug: () => read("o/n"),
    boardId: () => read(null),
    secret: async () => read(false),
    variable: async () => read(null),
    protection: async () => ({ branch: "main", contexts: [], unreadable: undefined } as never),
  };
  return {
    human,
    run: () => ({ status: 1, stdout: "" }),
    secretNames: async () => secrets,
    trust: () => unmeasured("not in this test"),
  };
}

const VERTEX = ["--ai-review", "vertex", "--vertex-project", "my-gcp-proj", "--vertex-provider", PROVIDER];

describe("SC-2846: --ai-review offers the providers the spike measured", () => {
  test("the options are the spike's four, and Bedrock, which the spike reports not wired, is refused", () => {
    expect([...AI_REVIEW_SETUP_PROVIDERS]).toEqual(["vertex", "oauth", "api-key", "none"]);
    expect([...AI_REVIEW_MODES]).toEqual(["vertex", "oauth", "api-key", "none"]);
    const spike = readFileSync(join(ROOT, "docs/spikes/ai-review-providers.md"), "utf-8");
    // Each offered provider has its own measured section in the spike…
    for (const heading of ["### 1. Anthropic API key", "### 2. Claude subscription OAuth token", "### 3. Vertex through Workload Identity Federation", "### 5. No AI review"]) {
      expect(spike, heading).toContain(heading);
    }
    // …and the one provider it did not wire is not an option.
    expect(spike).toMatch(/### 4\. Bedrock[\s\S]*?\*\*Setup\.\*\* Not available/);
    const refused = parseAiReviewFlags(["--ai-review", "bedrock"]);
    expect(refused.mode).toBeNull();
    expect(refused.refusal).toContain("vertex|oauth|api-key|none");
  });

  test("a value is not mistaken for the project path, and a vertex flag without vertex is refused", () => {
    const f = parseAiReviewFlags(["/proj", "--ai-review", "oauth"]);
    expect(f.mode).toBe("oauth");
    expect(f.valueAts).toEqual([2]);
    expect(parseAiReviewFlags(["--ai-review=none"]).mode).toBe("none");
    expect(parseAiReviewFlags(["--ai-review", "oauth", "--vertex-project", "p"]).refusal).toContain("only go with --ai-review vertex");
    expect(parseAiReviewFlags(["--ai-review"]).refusal).toContain("needs a value");
    expect(parseAiReviewFlags(["/proj"])).toMatchObject({ mode: null, refusal: null });
  });
});

describe("SC-2846: vertex writes the ci.vertex block the generated job accepts", () => {
  test("--fix writes the block, and the job's own reader accepts what was written", async () => {
    const root = project({ keep: 1 });
    const r = await applyAiReviewFlag(root, VERTEX, { audit: false, probes: probes(read([])) });
    const ci = configOf(root).ci;
    expect(ci.keep).toBe(1);
    expect(ci.vertex).toEqual({ project: "my-gcp-proj", workloadIdentityProvider: PROVIDER });
    expect(vertexCiConfig(ci).config?.project).toBe("my-gcp-proj");
    expect(r.lines.join("\n")).toContain("ci.vertex: written");
    expect(r.unmeasured).toBe(0);
  });

  test("a second run changes nothing", async () => {
    const root = project();
    await applyAiReviewFlag(root, VERTEX, { audit: false, probes: probes(read([])) });
    const first = readFileSync(join(root, ".claude", "rungate", "config.json"), "utf-8");
    const r = await applyAiReviewFlag(root, VERTEX, { audit: false, probes: probes(read([])) });
    expect(readFileSync(join(root, ".claude", "rungate", "config.json"), "utf-8")).toBe(first);
    expect(r.lines.join("\n")).toContain("ci.vertex: unchanged");
  });

  test("a region and model already in the block survive a rerun without those flags, and key order is not a change", async () => {
    const root = project({ vertex: { workloadIdentityProvider: PROVIDER, project: "my-gcp-proj", region: "europe-west4", model: "claude-opus-4-5" } });
    const before = readFileSync(join(root, ".claude", "rungate", "config.json"), "utf-8");
    const r = await applyAiReviewFlag(root, VERTEX, { audit: false, probes: probes(read([])) });
    expect(readFileSync(join(root, ".claude", "rungate", "config.json"), "utf-8")).toBe(before);
    expect(r.lines.join("\n")).toContain("ci.vertex: unchanged");
    const other = project({ vertex: { project: "old-proj", workloadIdentityProvider: PROVIDER, region: "europe-west4" } });
    await applyAiReviewFlag(other, VERTEX, { audit: false, probes: probes(read([])) });
    expect(configOf(other).ci.vertex).toEqual({ project: "my-gcp-proj", workloadIdentityProvider: PROVIDER, region: "europe-west4" });
  });

  test("an audit says what it would write and writes nothing", async () => {
    const root = project();
    const r = await applyAiReviewFlag(root, VERTEX, { audit: true, probes: probes(read([])) });
    expect(configOf(root).ci.vertex).toBeUndefined();
    expect(r.lines.join("\n")).toContain("would write");
  });

  test("a block the job would refuse is refused here, nothing is written, and the run counts it", async () => {
    const root = project();
    const bad = ["--ai-review", "vertex", "--vertex-project", "NOT A PROJECT", "--vertex-provider", PROVIDER];
    const r = await applyAiReviewFlag(root, bad, { audit: false, probes: probes(read([])) });
    expect(configOf(root).ci.vertex).toBeUndefined();
    expect(r.unmeasured).toBe(1);
    expect(r.lines.join("\n")).toContain("REFUSED");
    expect(aiReviewVertexBlock({ project: "my-gcp-proj", provider: null, region: null, model: null })).toHaveProperty("refusal");
    // The credential is Google's, not a secret: UNMEASURED, and it does not fail the run.
    const ok = await applyAiReviewFlag(project(), VERTEX, { audit: false, probes: probes(read([])) });
    expect(ok.lines.join("\n")).toContain("credential: UNMEASURED");
    expect(ok.unmeasured).toBe(0);
  });
});

describe("SC-2846: none removes the AI-review job", () => {
  test("--fix removes ai-review.yml and an audit keeps it", async () => {
    const root = project();
    const file = join(root, ".github", "workflows", AI_REVIEW_WORKFLOW_FILE);
    await applyAiReviewFlag(root, ["--ai-review", "none"], { audit: true, probes: probes(read([])) });
    expect(existsSync(file)).toBe(true);
    const r = await applyAiReviewFlag(root, ["--ai-review", "none"], { audit: false, probes: probes(read([])) });
    expect(existsSync(file)).toBe(false);
    expect(existsSync(join(root, ".github", "workflows", "ci.yml"))).toBe(true);
    expect(r.lines.join("\n")).toContain("removed");
    expect(r.lines.join("\n")).toContain("credential: none needs no credential");
    expect(r.lines.join("\n")).not.toContain("no AI-review job runs");
  });

  test("the write steps --fix runs next put the job back, so `after` removes it again", async () => {
    const root = project();
    const file = join(root, ".github", "workflows", AI_REVIEW_WORKFLOW_FILE);
    const r = await applyAiReviewFlag(root, ["--ai-review", "none"], { audit: false, probes: probes(read([])) });
    writeFileSync(file, "name: AI Review\n"); // what runScaffoldWriteSteps does
    r.after();
    expect(existsSync(file)).toBe(false);
    const kept = project();
    const keptFile = join(kept, ".github", "workflows", AI_REVIEW_WORKFLOW_FILE);
    const audit = await applyAiReviewFlag(kept, ["--ai-review", "none"], { audit: true, probes: probes(read([])) });
    audit.after();
    expect(existsSync(keptFile)).toBe(true);
  });
});

describe("SC-2846: none on a tree with no job file, and a null ci.vertex", () => {
  test("none on a tree with no ai-review.yml still registers `after`, which removes the file the write steps create", async () => {
    const root = project();
    const file = join(root, ".github", "workflows", AI_REVIEW_WORKFLOW_FILE);
    rmSync(file);
    const r = await applyAiReviewFlag(root, ["--ai-review", "none"], { audit: false, probes: probes(read([])) });
    writeFileSync(file, "name: AI Review\n"); // what runScaffoldWriteSteps does
    r.after();
    expect(existsSync(file)).toBe(false);
    expect(r.lines.join("\n")).not.toContain("already absent");
  });

  test("an authored `vertex: null` is absent, so --ai-review vertex writes the block instead of throwing", async () => {
    const root = project({ vertex: null });
    const r = await applyAiReviewFlag(root, VERTEX, { audit: false, probes: probes(read([])) });
    expect(r.unmeasured).toBe(0);
    expect(r.lines.join("\n")).not.toContain("could not be read or written");
    expect(configOf(root).ci.vertex).toEqual({ project: "my-gcp-proj", workloadIdentityProvider: PROVIDER });
  });
});

describe("SC-2846: a ci that is not an object is refused, never overwritten or crashed on", () => {
  const cfg = (root: string) => join(root, ".claude", "rungate", "config.json");
  test("vertex leaves a string ci untouched and counts it unmeasured", async () => {
    const root = project();
    writeFileSync(cfg(root), JSON.stringify({ project: "x", ci: "deep" }) + "\n");
    const before = readFileSync(cfg(root), "utf-8");
    const r = await applyAiReviewFlag(root, VERTEX, { audit: false, probes: probes(read([])) });
    expect(readFileSync(cfg(root), "utf-8")).toBe(before);
    expect(r.unmeasured).toBeGreaterThan(0);
    expect(r.lines.join("\n")).toContain("ci is not an object");
  });

  test("the setup reading calls a non-object ci unreadable, never 'no provider' or MET", () => {
    for (const ci of ["yes", [], null]) {
      const root = project();
      writeFileSync(cfg(root), JSON.stringify({ project: "x", ci }) + "\n");
      const r = readAiReviewSetup(root, "o/r", { kind: "READ", value: ["CLAUDE_CODE_OAUTH_TOKEN"] });
      expect(r.unreadable).toContain("ci is not an object");
    }
  });

  test("oauth with ci: null reports UNMEASURED instead of throwing", async () => {
    const root = project();
    writeFileSync(cfg(root), JSON.stringify({ project: "x", ci: null }) + "\n");
    const r = await applyAiReviewFlag(root, ["--ai-review", "oauth"], { audit: true, probes: probes(read([])) });
    expect(r.unmeasured).toBeGreaterThan(0);
    expect(r.lines.join("\n")).toContain("not an object");
  });
});

describe("SC-2846: a credential the job would not use is said, not reported met", () => {
  const API = ["--ai-review", "api-key"];
  test("an API key beside an OAuth token is shadowed: the job resolves oauth first", async () => {
    const r = await applyAiReviewFlag(project(), API, { audit: true, probes: probes(read(["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"])) });
    expect(r.lines.join("\n")).toContain("CLAUDE_CODE_OAUTH_TOKEN is also set");
    const alone = await applyAiReviewFlag(project(), API, { audit: true, probes: probes(read(["ANTHROPIC_API_KEY"])) });
    expect(alone.lines.join("\n")).not.toContain("also set");
  });

  test("oauth or api-key with no ai-review.yml in the tree says no job reads the credential", async () => {
    const root = project();
    rmSync(join(root, ".github", "workflows", AI_REVIEW_WORKFLOW_FILE));
    const r = await applyAiReviewFlag(root, ["--ai-review", "oauth"], { audit: true, probes: probes(read(["CLAUDE_CODE_OAUTH_TOKEN"])) });
    expect(r.lines.join("\n")).toContain("no job reads this credential");
    const present = await applyAiReviewFlag(project(), ["--ai-review", "oauth"], { audit: true, probes: probes(read(["CLAUDE_CODE_OAUTH_TOKEN"])) });
    expect(present.lines.join("\n")).not.toContain("no job reads");
  });
});

describe("SC-2846: the credential is one printed command, then checked", () => {
  test("oauth with the secret absent prints the one gh command and counts nothing unreadable", async () => {
    const r = await applyAiReviewFlag(project(), ["--ai-review", "oauth"], { audit: false, probes: probes(read(["OTHER"])) });
    expect(r.lines.join("\n")).toContain("credential: OWED: gh secret set CLAUDE_CODE_OAUTH_TOKEN -R o/n");
    expect(r.unmeasured).toBe(0);
  });

  test("api-key with the secret present is MET, by name", async () => {
    const r = await applyAiReviewFlag(project(), ["--ai-review", "api-key"], { audit: false, probes: probes(read(["ANTHROPIC_API_KEY"])) });
    expect(r.lines.join("\n")).toContain("credential: secret ANTHROPIC_API_KEY is set");
  });

  test("a secret list that cannot be read is printed UNMEASURED with its reason, never done or owed, and fails the run", async () => {
    const r = await applyAiReviewFlag(project(), ["--ai-review", "oauth"], { audit: false, probes: probes(unmeasured("gh secret list exited 1")) });
    expect(r.lines.join("\n")).toContain("credential: UNMEASURED: the repository's secrets were not read (gh secret list exited 1)");
    expect(r.unmeasured).toBe(1);
  });

  test("a valid ci.vertex wins over a secret, and the run says to remove it", async () => {
    const root = project({ vertex: { project: "my-gcp-proj", workloadIdentityProvider: PROVIDER } });
    const r = await applyAiReviewFlag(root, ["--ai-review", "oauth"], { audit: false, probes: probes(read(["CLAUDE_CODE_OAUTH_TOKEN"])) });
    expect(r.lines.join("\n")).toContain("OWED: ci.vertex is set and wins over the secret");
  });
});

describe("SC-2846: setup steps 7 and 8 read the provider and its credential", () => {
  const base = (over: Partial<AiReviewSetupReading>): AiReviewSetupReading => ({
    unreadable: null,
    ciPresent: true,
    reviewJobPresent: true,
    vertex: { config: null, reason: "none" },
    vertexDeclared: false,
    secrets: read([]),
    slug: "o/n",
    ...over,
  });

  test("no provider resolves: step 7 is OWED with the choosing command, step 8 follows it", () => {
    const r = aiReviewProviderReading(base({}));
    expect(r.mode).toBeNull();
    expect(r.state).toMatchObject({ kind: "OWED" });
    expect((r.state as { command: string }).command).toContain("--ai-review vertex|oauth|api-key|none");
  });

  test("oauth beats api-key as the job does, and names the one never used", () => {
    const r = aiReviewProviderReading(base({ secrets: read(["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"]) }));
    expect(r.mode).toBe("oauth");
    expect(JSON.stringify(r.state)).toContain("ANTHROPIC_API_KEY is also set and is never used");
  });

  test("an unreadable config or secret list is UNMEASURED, not 'no provider'", () => {
    expect(aiReviewProviderReading(base({ unreadable: "bad json" })).state).toMatchObject({ kind: "UNMEASURED" });
    expect(aiReviewProviderReading(base({ secrets: unmeasured("no gh") })).state).toMatchObject({ kind: "UNMEASURED" });
    expect(aiReviewCredentialState("api-key", unmeasured("no gh"), "o/n")).toMatchObject({ kind: "UNMEASURED" });
  });

  test("the table rows use the reading, and an absent reading stays UNMEASURED", async () => {
    const rows = (c: Partial<SetupContext>) => evaluateSteps({ ...(c as SetupContext) }, SETUP_STEPS.filter(s => s.key.startsWith("ai-review")));
    expect(rows({}).map(r => r.state.kind)).toEqual(["UNMEASURED", "UNMEASURED"]);
    const root = project();
    const c = await readSetup(root, probes(read(["CLAUDE_CODE_OAUTH_TOKEN"])), { tryToken: false });
    const states = evaluateSteps(c, SETUP_STEPS.filter(s => s.key.startsWith("ai-review")));
    expect(states.map(r => r.state.kind)).toEqual(["MET", "MET"]);
    expect(JSON.stringify(states[0].state)).toContain("oauth");
  });
});
