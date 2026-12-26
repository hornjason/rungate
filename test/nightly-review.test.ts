/**
 * #1667: a nightly review over code that is already merged.
 *
 * Every other reviewer in this repository is started by a pull request and
 * scoped to its diff, so nothing reads merged code. These cases hold the job
 * that does: a schedule with no pull request behind it, a fixed rotation
 * through the source tree, the PR reviewer's own pin, model and tool grant,
 * and a reading that says UNMEASURED rather than zero when no review happened.
 *
 * The criterion this serves is `needs: run`, and nothing here ticks it: a test
 * can prove the job is wired, but only a scheduled run that produced findings
 * can prove the sweep works.
 */
import { describe, expect, test } from "bun:test";
import { spawnSync } from "child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { loadRungateConfig } from "../lib/config-loader";
import { CLAUDE_CODE_ACTION } from "../lib/claude-code-action";
import {
  AI_REVIEW_CREDS_RELOCATE_STEP_ID,
  AI_REVIEW_FANOUT_ARGS_VAR,
  AI_REVIEW_FANOUT_STEP_ID,
  AI_REVIEW_PREPARE_STEP_ID,
  AI_REVIEW_VERTEX_AUTH_STEP_ID,
  AI_REVIEW_WORKFLOW_FILE,
  aiReviewClaudeArgs,
  buildCredsRelocateScript,
  vertexCiConfig,
} from "../lib/scaffold/ai-review-step";
import {
  NIGHTLY_REVIEW_ACTION_STEP_ID,
  NIGHTLY_REVIEW_AUTH_STEP_ID,
  NIGHTLY_REVIEW_FILES_BASENAME,
  NIGHTLY_REVIEW_FINDINGS_BASENAME,
  NIGHTLY_REVIEW_JOB,
  NIGHTLY_REVIEW_REFUSAL_EXIT,
  NIGHTLY_REVIEW_SLICE_SIZE,
  NIGHTLY_REVIEW_UNMEASURED_TITLE,
  NIGHTLY_REVIEW_WORKFLOW_FILE,
  buildNightlyReviewWorkflow,
  readSweepFindings,
  selectSlice,
} from "../scripts/nightly-review";

const ROOT = join(import.meta.dir, "..");
const SCRIPT = join(ROOT, "scripts", "nightly-review.ts");
const WORKFLOWS = join(ROOT, ".github", "workflows");

const committed = (): string => readFileSync(join(WORKFLOWS, NIGHTLY_REVIEW_WORKFLOW_FILE), "utf-8");
// `on` folds to the boolean `true` under YAML 1.1; accept either spelling.
const triggersOf = (doc: any): any => doc.on ?? doc[true as unknown as string];
const stepsOf = (doc: any): any[] => doc.jobs?.[NIGHTLY_REVIEW_JOB]?.steps ?? [];
const stepWithId = (doc: any, id: string): any => stepsOf(doc).find(s => s.id === id);

function scratch(prefix: string): string {
  return mkdtempSync(join(tmpdir(), `rg-nightly-review-${prefix}-`));
}

function run(args: string[], env: Record<string, string> = {}, cwd = ROOT) {
  const out = spawnSync("bun", [SCRIPT, ...args], {
    cwd,
    encoding: "utf-8",
    env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", ...env },
  });
  return { code: out.status, stdout: out.stdout ?? "", stderr: out.stderr ?? "" };
}

describe("#1667: the committed workflow is the generator's, for this repository's config", () => {
  test("nightly-review.yml exists and equals what the generator writes from .claude/rungate/config.json", () => {
    const path = join(WORKFLOWS, NIGHTLY_REVIEW_WORKFLOW_FILE);
    expect(existsSync(path), `no ${NIGHTLY_REVIEW_WORKFLOW_FILE}: nothing reviews merged code`).toBe(true);
    const want = buildNightlyReviewWorkflow(loadRungateConfig(ROOT).ci);
    expect(
      committed(),
      `the committed workflow and the generator disagree; run \`bun scripts/nightly-review.ts write\` and commit it`,
    ).toBe(want);
  });

  test("`write --check` agrees with the test above, and refuses a hand edit", () => {
    expect(run(["write", "--check"]).code).toBe(0);

    // The break, performed: a copy of the project whose workflow was edited by
    // hand. The check must refuse it, through the one exit constant.
    const root = scratch("check");
    try {
      const copy = join(root, ".github", "workflows");
      spawnSync("mkdir", ["-p", copy, join(root, ".claude")]);
      spawnSync("cp", ["-R", join(ROOT, ".claude", "rungate"), join(root, ".claude", "rungate")]);
      writeFileSync(join(copy, NIGHTLY_REVIEW_WORKFLOW_FILE), committed().replace("cron:", "cron:  "));
      const r = run(["write", "--check", "--project", root]);
      expect(r.code, r.stdout + r.stderr).toBe(NIGHTLY_REVIEW_REFUSAL_EXIT);
      expect(r.stderr).toContain(NIGHTLY_REVIEW_WORKFLOW_FILE);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("#1667: it runs on a schedule, with no pull request behind it", () => {
  const doc = () => Bun.YAML.parse(committed()) as any;

  test("triggers are a cron and a dispatch, and nothing a pull request or a push fires", () => {
    const on = triggersOf(doc());
    expect(Object.keys(on).sort()).toEqual(["schedule", "workflow_dispatch"]);
    expect(on.schedule).toHaveLength(1);
    expect(on.schedule[0].cron).toMatch(/^\d+ \d+ \* \* \*$/);
  });

  test("the checkout is the default branch's tree, whatever branch a dispatch ran from, with no credentials left in .git/config", () => {
    const checkout = stepsOf(doc()).find(s => String(s.uses ?? "").startsWith("actions/checkout@"));
    expect(checkout, "no checkout step: the reviewer would read an empty workspace").toBeDefined();
    // With no ref, a dispatch from a feature branch checks that branch out and
    // the reviewer reads unmerged code under a prompt that calls it merged.
    expect(checkout.with?.ref).toBe("${{ github.event.repository.default_branch }}");
    expect(checkout.with?.["persist-credentials"]).toBe(false);
  });

  test("the job asks for read access to contents and nothing that could write to the repository", () => {
    const perms = doc().permissions;
    expect(perms.contents).toBe("read");
    for (const [k, v] of Object.entries(perms)) {
      if (k === "id-token") continue; // Vertex federation mints its token from it.
      expect(`${k}: ${v}`).not.toMatch(/write/);
    }
  });
});

describe("#1667: the reviewer is the PR reviewer, pointed at merged files instead of a diff", () => {
  const nightly = () => Bun.YAML.parse(committed()) as any;
  const prReview = () => readFileSync(join(WORKFLOWS, AI_REVIEW_WORKFLOW_FILE), "utf-8");

  test("the same claude-code-action pin as ai-review.yml", () => {
    const pin = (text: string) =>
      [...text.matchAll(new RegExp(`uses: (${CLAUDE_CODE_ACTION}@[0-9a-f]{40})`, "g"))].map(m => m[1]);
    const theirs = new Set(pin(prReview()));
    const ours = pin(committed());
    expect(ours).toHaveLength(1);
    // #5255: ai-review.yml runs every reviewer and verifier session as a direct
    // claude step now, so it carries no action pin to be the same as. Either it
    // carries none, or, if an action step returns, it is this one.
    expect(theirs.size, "ai-review.yml carries more than one reviewer pin").toBeLessThanOrEqual(1);
    for (const t of theirs) expect(ours[0]).toBe(t);
  });

  test("claude_args is the committed PR reviewer's, byte for byte: model, tool grant, deny list", () => {
    const action = stepWithId(nightly(), NIGHTLY_REVIEW_ACTION_STEP_ID);
    expect(action, `no step ${NIGHTLY_REVIEW_ACTION_STEP_ID}`).toBeDefined();
    // Against the committed ai-review.yml, not the function both are built
    // from: a nightly job that stopped calling it, or an ai-review.yml that
    // moved on without a re-scaffold, is a reviewer that differs from the PR's.
    // #5231 PR 3: the review runs are one fan-out step that hands claude its
    // args in its env; any action step left that is not a verifier would be a
    // second review run, and its args join the set so a split is still caught.
    const steps = (Bun.YAML.parse(prReview()) as any).jobs["ai-review"].steps as any[];
    const fanout = steps.find((s: any) => s?.id === AI_REVIEW_FANOUT_STEP_ID);
    expect(fanout?.env?.[AI_REVIEW_FANOUT_ARGS_VAR], `no ${AI_REVIEW_FANOUT_ARGS_VAR} on step ${AI_REVIEW_FANOUT_STEP_ID}`).toBeString();
    // The fan-out narrows the bare Write grant to an Edit allow on each run's own findings dir (Ops CHANGES a668f955c6); nothing else differs, so undo that one swap before comparing.
    const widened = (a: string): string => a.replace("--allowedTools Read,Grep,Glob,Edit(/@@AI_REVIEW_FINDINGS_DIR@@/**) ", "--allowedTools Read,Grep,Glob,Write ");
    const theirs = new Set([
      widened(fanout.env[AI_REVIEW_FANOUT_ARGS_VAR]),
      ...steps
        .filter((s: any) => String(s.uses ?? "").startsWith(`${CLAUDE_CODE_ACTION}@`))
        .map((s: any) => s.with.claude_args)
        // CRC-B4's verifier invocations are a different instrument with their own grant.
        .filter((a: string) => !a.includes("ai-review-verifier-evidence")),
    ]);
    expect(theirs.size, "ai-review.yml's review runs disagree among themselves").toBe(1);
    expect(action.with.claude_args).toBe([...theirs][0]);
    expect(action.with.claude_args).toBe(aiReviewClaudeArgs(vertexCiConfig(loadRungateConfig(ROOT).ci)));
  });

  test("a declared ci.vertex that the PR reviewer's reader refuses is refused here, by its reason, never written as no Vertex", () => {
    const provider = "projects/1/locations/global/workloadIdentityPools/github/providers/github-actions";
    const refused = { vertex: { project: "jhorn_pai", workloadIdentityProvider: provider } };
    const reason = vertexCiConfig(refused).reason;
    expect(vertexCiConfig(refused).config, "the fixture must be one the reader refuses").toBeNull();
    expect(() => buildNightlyReviewWorkflow(refused)).toThrow(reason);
    // Not declaring one is not a refusal: the job runs on the other two credentials.
    expect(buildNightlyReviewWorkflow({})).not.toContain(AI_REVIEW_VERTEX_AUTH_STEP_ID);
    expect(buildNightlyReviewWorkflow(undefined)).not.toContain(AI_REVIEW_VERTEX_AUTH_STEP_ID);
  });

  test("the reviewer and the federation carry continue-on-error, so a failure reaches the report as an outcome", () => {
    const doc = nightly();
    expect(stepWithId(doc, NIGHTLY_REVIEW_ACTION_STEP_ID)["continue-on-error"]).toBe(true);
    if (vertexCiConfig(loadRungateConfig(ROOT).ci).config !== null) {
      expect(stepWithId(doc, AI_REVIEW_VERTEX_AUTH_STEP_ID)["continue-on-error"]).toBe(true);
    }
  });

  test("the step ids claude_args reads exist, so --add-dir and the credential deny rule resolve", () => {
    const doc = nightly();
    expect(stepWithId(doc, AI_REVIEW_PREPARE_STEP_ID), `no ${AI_REVIEW_PREPARE_STEP_ID}`).toBeDefined();
    if (vertexCiConfig(loadRungateConfig(ROOT).ci).config !== null) {
      const auth = stepWithId(doc, AI_REVIEW_VERTEX_AUTH_STEP_ID);
      const relocate = stepWithId(doc, AI_REVIEW_CREDS_RELOCATE_STEP_ID);
      expect(auth).toBeDefined();
      expect(relocate).toBeDefined();
      // The relocation is the PR reviewer's script, not a copy of it.
      expect(relocate.run.trimEnd()).toBe(buildCredsRelocateScript().trimEnd());
      // The credential leaves the workspace before the reviewer can read it.
      const ids = stepsOf(doc).map(s => s.id);
      expect(ids.indexOf(AI_REVIEW_CREDS_RELOCATE_STEP_ID)).toBe(ids.indexOf(AI_REVIEW_VERTEX_AUTH_STEP_ID) + 1);
      expect(ids.indexOf(NIGHTLY_REVIEW_ACTION_STEP_ID)).toBeGreaterThan(ids.indexOf(AI_REVIEW_CREDS_RELOCATE_STEP_ID));
      // The mode is read after the federation, from its outcome.
      expect(ids.indexOf(NIGHTLY_REVIEW_AUTH_STEP_ID)).toBeGreaterThan(ids.indexOf(AI_REVIEW_VERTEX_AUTH_STEP_ID));
      expect(ids.indexOf(NIGHTLY_REVIEW_AUTH_STEP_ID)).toBeLessThan(ids.indexOf(NIGHTLY_REVIEW_ACTION_STEP_ID));
    }
  });

  test("the prompt points at tonight's file list and the findings path, and says there is no diff", () => {
    const prompt: string = stepWithId(nightly(), NIGHTLY_REVIEW_ACTION_STEP_ID).with.prompt;
    expect(prompt).toContain(`outputs.dir }}/${NIGHTLY_REVIEW_FILES_BASENAME}`);
    expect(prompt).toContain(`outputs.dir }}/${NIGHTLY_REVIEW_FINDINGS_BASENAME}`);
    expect(prompt).toMatch(/There is NO diff/);
  });

  test("the mode step, executed: a failed federation falls through to the other credentials, or to none", () => {
    const step = stepWithId(nightly(), NIGHTLY_REVIEW_AUTH_STEP_ID);
    expect(step, `no step ${NIGHTLY_REVIEW_AUTH_STEP_ID}`).toBeDefined();
    const modeFor = (env: Record<string, string>): string => {
      const root = scratch("mode");
      try {
        const out = join(root, "github-output");
        writeFileSync(out, "");
        const r = spawnSync("bash", ["-e", "-c", step.run], {
          encoding: "utf-8",
          env: { PATH: process.env.PATH ?? "", GITHUB_OUTPUT: out, ...env },
        });
        expect(r.status, r.stderr).toBe(0);
        return readFileSync(out, "utf-8").match(/^mode=(.*)$/m)?.[1] ?? "<none written>";
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    };
    expect(modeFor({ CLAUDE_CODE_OAUTH_TOKEN: "t" })).toBe("oauth");
    expect(modeFor({ ANTHROPIC_API_KEY: "k" })).toBe("api-key");
    expect(modeFor({})).toBe("none");
    if (vertexCiConfig(loadRungateConfig(ROOT).ci).config !== null) {
      expect(modeFor({ VERTEX_AUTH_OUTCOME: "success", CLAUDE_CODE_OAUTH_TOKEN: "t" })).toBe("vertex");
      expect(modeFor({ VERTEX_AUTH_OUTCOME: "failure", CLAUDE_CODE_OAUTH_TOKEN: "t" })).toBe("oauth");
      expect(modeFor({ VERTEX_AUTH_OUTCOME: "failure" })).toBe("none");
    }
  });

  test("the credential mode is resolved inside run:, and no step is skipped on it", () => {
    const doc = nightly();
    expect(stepWithId(doc, NIGHTLY_REVIEW_AUTH_STEP_ID)?.run).toContain("mode=");
    for (const s of stepsOf(doc)) {
      // `always()` is the only condition: it widens when a step runs, never narrows it.
      if (s.if !== undefined) expect(s.if).toBe("always()");
    }
  });
});

describe("#1667: a fixed rotation reaches every file", () => {
  const files = Array.from({ length: 23 }, (_, i) => `lib/f${String(i).padStart(2, "0")}.ts`);

  test("ceil(n / size) consecutive nights cover every file", () => {
    const size = 5;
    const seen = new Set<string>();
    for (let night = 1000; night < 1000 + Math.ceil(files.length / size); night++) {
      for (const f of selectSlice(files, night, size)) seen.add(f);
    }
    expect([...seen].sort()).toEqual([...files].sort());
  });

  test("the same night picks the same files whatever order the listing came in", () => {
    const shuffled = [...files].reverse();
    expect(selectSlice(shuffled, 42, 7)).toEqual(selectSlice(files, 42, 7));
    expect(selectSlice(files, 42, 7)).not.toEqual(selectSlice(files, 43, 7));
  });

  test("a slice larger than the tree is the whole tree once, and an empty tree is empty", () => {
    expect(selectSlice(files.slice(0, 3), 9, 10).sort()).toEqual(files.slice(0, 3));
    expect(selectSlice([], 9, 10)).toEqual([]);
  });

  test("the nightly slice is a positive whole number", () => {
    expect(Number.isInteger(NIGHTLY_REVIEW_SLICE_SIZE) && NIGHTLY_REVIEW_SLICE_SIZE > 0).toBe(true);
  });
});

describe("#1667: select writes the list where the reviewer reads it", () => {
  test("a dispatch's paths are taken verbatim, and a path git does not track is refused", () => {
    const root = scratch("select");
    try {
      const out = join(root, "out");
      const ghOutput = join(root, "github-output");
      writeFileSync(ghOutput, "");
      const ok = run(["select", "--out-dir", out], {
        GITHUB_OUTPUT: ghOutput,
        NIGHTLY_REVIEW_PATHS: "lib/config-loader.ts lib/workflow-actions.ts",
      });
      expect(ok.code, ok.stderr).toBe(0);
      expect(readFileSync(join(out, NIGHTLY_REVIEW_FILES_BASENAME), "utf-8")).toBe(
        "lib/config-loader.ts\nlib/workflow-actions.ts\n",
      );
      const outputs = readFileSync(ghOutput, "utf-8");
      expect(outputs).toContain(`dir=${out}\n`);
      expect(outputs).toContain(`path=${join(out, NIGHTLY_REVIEW_FINDINGS_BASENAME)}\n`);

      const bad = run(["select", "--out-dir", join(root, "out2")], {
        GITHUB_OUTPUT: ghOutput,
        NIGHTLY_REVIEW_PATHS: "../../etc/passwd",
      });
      expect(bad.code).toBe(NIGHTLY_REVIEW_REFUSAL_EXIT);
      expect(bad.stderr).toContain("../../etc/passwd");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("with no paths it takes tonight's slice of tracked source, tests excluded", () => {
    const root = scratch("slice");
    try {
      const out = join(root, "out");
      const r = run(["select", "--out-dir", out, "--night", "7"], { GITHUB_OUTPUT: join(root, "o") });
      expect(r.code, r.stderr).toBe(0);
      const picked = readFileSync(join(out, NIGHTLY_REVIEW_FILES_BASENAME), "utf-8").trim().split("\n");
      expect(picked).toHaveLength(NIGHTLY_REVIEW_SLICE_SIZE);
      for (const p of picked) {
        expect(p).toMatch(/^(lib|scripts|gates|hooks|bin)\/.*\.ts$/);
        expect(p).not.toMatch(/\.test\.ts$/);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("#1667: no payload, or an unreadable one, is UNMEASURED and never zero", () => {
  const withPayload = (body: string | null, fn: (path: string) => void) => {
    const root = scratch("payload");
    try {
      const path = join(root, NIGHTLY_REVIEW_FINDINGS_BASENAME);
      if (body !== null) writeFileSync(path, body);
      fn(path);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };

  test("absent, malformed, and a finding with no file are each UNMEASURED with a reason", () => {
    withPayload(null, p => expect(readSweepFindings(p)).toMatchObject({ kind: "UNMEASURED" }));
    withPayload("{not json", p => expect(readSweepFindings(p)).toMatchObject({ kind: "UNMEASURED" }));
    withPayload('{"review_summary":"x"}', p => expect(readSweepFindings(p)).toMatchObject({ kind: "UNMEASURED" }));
    withPayload(
      JSON.stringify({ review_summary: "x", findings: [{ severity: "high", line: 3, summary: "s" }] }),
      p => {
        const r = readSweepFindings(p);
        expect(r.kind).toBe("UNMEASURED");
        if (r.kind === "UNMEASURED") expect(r.reason).toContain("file");
      },
    );
    withPayload(
      JSON.stringify({ review_summary: "x", findings: [{ severity: "urgent", file: "a.ts", line: 3, summary: "s" }] }),
      p => expect(readSweepFindings(p)).toMatchObject({ kind: "UNMEASURED" }),
    );
  });

  test("an empty findings list is MEASURED, and so is a list of well-formed findings", () => {
    withPayload('{"review_summary":"clean","findings":[]}', p =>
      expect(readSweepFindings(p)).toMatchObject({ kind: "MEASURED", findings: [] }),
    );
    const f = { severity: "high", file: "lib/a.ts", line: 3, summary: "s", failure_scenario: "f" };
    withPayload(JSON.stringify({ review_summary: "one", findings: [f] }), p =>
      expect(readSweepFindings(p)).toMatchObject({ kind: "MEASURED", findings: [f] }),
    );
  });

  test("report annotates each finding at its file and line, and stays green", () => {
    const root = scratch("report");
    try {
      const f = { severity: "high", file: "lib/a.ts", line: 3, summary: "a guard that cannot fail", failure_scenario: "x" };
      writeFileSync(join(root, NIGHTLY_REVIEW_FINDINGS_BASENAME), JSON.stringify({ review_summary: "s", findings: [f] }));
      writeFileSync(join(root, NIGHTLY_REVIEW_FILES_BASENAME), "lib/a.ts\n");
      const summary = join(root, "summary.md");
      const r = run(["report"], {
        NIGHTLY_REVIEW_DIR: root,
        NIGHTLY_REVIEW_MODE: "vertex",
        NIGHTLY_REVIEW_ACTION_OUTCOME: "success",
        GITHUB_STEP_SUMMARY: summary,
      });
      expect(r.code, r.stderr).toBe(0);
      expect(r.stdout).toContain("::warning file=lib/a.ts,line=3,title=Nightly review (high)::a guard that cannot fail");
      expect(r.stdout).not.toContain(NIGHTLY_REVIEW_UNMEASURED_TITLE);
      // The finding gave no reason a diff review missed it, and the count says so.
      expect(r.stdout).toContain("1 finding(s) over 1 file(s); 0 say why a diff review missed it");
      expect(readFileSync(summary, "utf-8")).toContain("lib/a.ts");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("report says UNMEASURED, naming the credentials, when no credential resolved", () => {
    const root = scratch("nocred");
    try {
      const r = run(["report"], {
        NIGHTLY_REVIEW_DIR: root,
        NIGHTLY_REVIEW_MODE: "none",
        NIGHTLY_REVIEW_ACTION_OUTCOME: "failure",
      });
      expect(r.code, r.stderr).toBe(0);
      expect(r.stdout).toContain(`::warning title=${NIGHTLY_REVIEW_UNMEASURED_TITLE}::`);
      for (const c of ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY", "ci.vertex"]) expect(r.stdout).toContain(c);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("report counts the findings that say why a diff review missed them", () => {
    const root = scratch("why");
    try {
      const base = { severity: "medium", file: "lib/a.ts", line: 1, summary: "s", failure_scenario: "x" };
      const findings = [
        { ...base, why_diff_missed: "the caller in lib/b.ts changed after this merged" },
        { ...base, why_diff_missed: "   " },
        base,
      ];
      writeFileSync(join(root, NIGHTLY_REVIEW_FINDINGS_BASENAME), JSON.stringify({ review_summary: "s", findings }));
      const r = run(["report"], { NIGHTLY_REVIEW_DIR: root, NIGHTLY_REVIEW_MODE: "oauth", NIGHTLY_REVIEW_ACTION_OUTCOME: "success" });
      expect(r.code, r.stderr).toBe(0);
      expect(r.stdout).toContain("3 finding(s) over 0 file(s); 1 say why a diff review missed it");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("report tells a failed federation apart from no credential, and both from a credential step that never ran", () => {
    const root = scratch("fed");
    try {
      const failed = run(["report"], {
        NIGHTLY_REVIEW_DIR: root,
        NIGHTLY_REVIEW_MODE: "none",
        NIGHTLY_REVIEW_ACTION_OUTCOME: "failure",
        NIGHTLY_REVIEW_VERTEX_AUTH_OUTCOME: "failure",
      });
      expect(failed.stdout).toContain(`::warning title=${NIGHTLY_REVIEW_UNMEASURED_TITLE}::Vertex federation did not authenticate`);
      const never = run(["report"], { NIGHTLY_REVIEW_DIR: root, NIGHTLY_REVIEW_MODE: "", NIGHTLY_REVIEW_ACTION_OUTCOME: "skipped" });
      expect(never.stdout).toContain(`::warning title=${NIGHTLY_REVIEW_UNMEASURED_TITLE}::the credential step never ran`);
      for (const r of [failed, never]) expect(r.code, r.stderr).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("report says UNMEASURED when the reviewer wrote a payload and then did not succeed: a partial night is not a clean one", () => {
    const root = scratch("partial");
    try {
      writeFileSync(join(root, NIGHTLY_REVIEW_FINDINGS_BASENAME), '{"review_summary":"read 3 of 10","findings":[]}');
      writeFileSync(join(root, NIGHTLY_REVIEW_FILES_BASENAME), "lib/a.ts\nlib/b.ts\n");
      for (const outcome of ["failure", "cancelled", ""]) {
        const r = run(["report"], { NIGHTLY_REVIEW_DIR: root, NIGHTLY_REVIEW_MODE: "vertex", NIGHTLY_REVIEW_ACTION_OUTCOME: outcome });
        expect(r.code, r.stderr).toBe(0);
        expect(r.stdout, `outcome ${JSON.stringify(outcome)}`).toContain(`::warning title=${NIGHTLY_REVIEW_UNMEASURED_TITLE}::`);
        expect(r.stdout, `outcome ${JSON.stringify(outcome)}`).not.toContain("Nightly review MEASURED");
        expect(r.stdout).toContain(outcome || "unknown");
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("report says UNMEASURED, naming the action's outcome, when a credential resolved and no payload came back", () => {
    const root = scratch("nopayload");
    try {
      const r = run(["report"], {
        NIGHTLY_REVIEW_DIR: root,
        NIGHTLY_REVIEW_MODE: "vertex",
        NIGHTLY_REVIEW_ACTION_OUTCOME: "failure",
      });
      expect(r.code, r.stderr).toBe(0);
      expect(r.stdout).toContain(`::warning title=${NIGHTLY_REVIEW_UNMEASURED_TITLE}::`);
      expect(r.stdout).toContain("failure");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
