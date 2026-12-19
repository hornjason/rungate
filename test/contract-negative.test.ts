import { test, expect, describe } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { execSync } from "child_process";
import { useNoGhLogin } from "./helpers/no-gh-login";

useNoGhLogin();

// The governing spec these fixtures cite, resolved from this file rather than
// from the developer's home directory (#71). It used to read
// `join(process.env.HOME, "Projects/rungate/specs/...")` — the path where Jason
// happens to keep his checkout. The gate resolves absolute paths as-is, so
// projectRoot never rescued it: on CI, HOME is /home/runner while the checkout
// is /home/runner/work/pai-harness/pai-harness, the file is not there, and
// `governing-spec-exists` fails. That single missing file produced three of the
// 28 CI failures, because gate-executor runs the scope checks inside verify and
// ship too, and ship then cascaded on verify's recorded FAIL.
const GOVERNING_SPEC = join(import.meta.dir, "..", "specs", "BOOTSTRAP-DATA-FLOW-SPEC.md");

const TEST_BASE = "/tmp/harness-contract-neg";
const GATES_DIR = join(import.meta.dir, "..", "gates");

function runGate(gate: string, slug: string): { pass: number; fail: number; output: string } {
  const gateRunner = join(GATES_DIR, "run-gate.ts");
  const cmd = `RUNGATE_WORK_DIR=${TEST_BASE} RUNGATE_SKIP_AGENTS=1 bun run ${gateRunner} --gate ${gate} --slug ${slug} --issue 9999 2>&1`;
  try {
    // No token (#2613). The ship gate's prove-label check reads the issue's
    // labels; with a token it asked api.github.com about `test/repo`, which
    // does not exist, and a failed read with a token present REFUSES — one
    // more failure on every case, for a reason no case is about. Without a
    // token the read is never attempted and the check reports UNMEASURED.
    const output = execSync(cmd, { encoding: "utf-8", timeout: 30000, env: { ...process.env, GITHUB_TOKEN: "", GH_TOKEN: "" } });
    const passMatch = output.match(/(\d+) pass/);
    const failMatch = output.match(/(\d+) fail/);
    return { pass: passMatch ? parseInt(passMatch[1]) : 0, fail: failMatch ? parseInt(failMatch[1]) : 0, output };
  } catch (e: any) {
    const out = (e.stdout || "") + (e.stderr || "");
    const passMatch = out.match(/(\d+) pass/);
    const failMatch = out.match(/(\d+) fail/);
    return { pass: passMatch ? parseInt(passMatch[1]) : 0, fail: failMatch ? parseInt(failMatch[1]) : 0, output: out };
  }
}

function makeNegFixture(slug: string, state: any): void {
  const dir = join(TEST_BASE, slug);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "workflow-state.json"), JSON.stringify(state, null, 2));
  if (state.agents?.marcus?.spawned) {
    const acIds = (state.acs || []).map((ac: any) => ac.id).join(", ");
    writeFileSync(join(dir, "marcus-brief.md"), `# Marcus Brief\n\nCovers: ${acIds}\n\n${(state.acs || []).map((ac: any) => `## ${ac.id}\n${ac.statement}`).join("\n\n")}\n`);
  }
}

const BASE = {
  schemaVersion: 2, repo: "test/repo", issueRepo: "test/repo",
  projectRoot: "/tmp/test", phase: "DONE",
  sizing: { predicted: "S", ceremonyTier: "STANDARD" },
  sourceSpecs: [{ path: GOVERNING_SPEC, citedInDiscovery: true }],
  gates: { scope: { result: "PASS", attempt: 1, failures: [] }, verify: { result: "PASS", attempt: 1, failures: [] } },
  environments: { local: { api: "PASS", ui: "PASS", tests: "PASS" } },
  agents: { marcus: { spawned: true, verdict: "PASS" } },
  buildCommit: "abc1234", changelog: [], bootstrappedFrom: "ship-workflow",
};

describe("contract: negative — missing environments fails ship", () => {
  // #2615: the environment checks return early unless the project declares a
  // dev server, and this case's project used to be `/tmp/test`, which declares
  // nothing — so they never read `environments`, and `r.fail > 0` was
  // satisfied by fourteen unrelated failures. The project now declares
  // `dev.apiBase`, and the case asserts the check it is named after.
  test("fails on local-api-validated", () => {
    const project = mkdtempSync(join(tmpdir(), "rg-2615-env-project-"));
    try {
      mkdirSync(join(project, ".claude"), { recursive: true });
      writeFileSync(join(project, ".claude", "rungate.json"), JSON.stringify({ dev: { apiBase: "http://127.0.0.1:1" } }));
      makeNegFixture("broken-env", {
        ...BASE, projectRoot: project, issue: 9997, slug: "broken-env", issueGoal: "Broken env test",
        acs: [{ id: "AC-1", type: "CODE", statement: "Fix applied correctly to module", threshold: { op: "contains", value: "fix" }, evidenceMethod: { type: "BUN_TEST", command: "bun test" }, evidence: { type: "command-output", content: "24 pass" }, verdict: "PASS" }],
        environments: {},
      });
      const r = runGate("ship", "broken-env");
      expect(r.fail).toBeGreaterThan(0);
      expect(
        r.output,
        "ship failed, but not on the environment check — this case is satisfied by any unrelated failure unless it names its own",
      ).toMatch(/^\s*- local-api-validated: /m);
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });
});

describe("contract: negative — all-grep evidence fails ratio", () => {
  test("fails", () => {
    makeNegFixture("broken-grep", {
      ...BASE, issue: 9996, slug: "broken-grep", issueGoal: "Broken grep test",
      acs: [
        { id: "AC-1", type: "CODE", statement: "First check passes via grep only", threshold: { op: ">=", value: 10 }, evidenceMethod: { type: "grep", command: "grep x y" }, evidence: { type: "command-output", content: "10" }, verdict: "PASS" },
        { id: "AC-2", type: "CODE", statement: "Second check passes via grep only", threshold: { op: ">=", value: 10 }, evidenceMethod: { type: "grep", command: "grep x y" }, evidence: { type: "command-output", content: "10" }, verdict: "PASS" },
        { id: "AC-3", type: "CODE", statement: "Third check passes via grep only", threshold: { op: ">=", value: 10 }, evidenceMethod: { type: "grep", command: "grep x y" }, evidence: { type: "command-output", content: "10" }, verdict: "PASS" },
        { id: "AC-4", type: "CODE", statement: "Fourth check passes via grep only", threshold: { op: ">=", value: 10 }, evidenceMethod: { type: "grep", command: "grep x y" }, evidence: { type: "command-output", content: "10" }, verdict: "PASS" },
      ],
    });
    const r = runGate("ship", "broken-grep");
    expect(r.output).toContain("evidence-type-ratio");
  });
});

describe("contract: negative — missing AC evidence fails ship", () => {
  test("fails", () => {
    makeNegFixture("broken-evidence", {
      ...BASE, issue: 9995, slug: "broken-evidence", issueGoal: "Broken evidence test",
      acs: [
        { id: "AC-1", type: "CODE", statement: "Has evidence from test run output", threshold: { op: ">=", value: 10 }, evidenceMethod: { type: "BUN_TEST", command: "bun test" }, evidence: { type: "command-output", content: "24 pass" }, verdict: "PASS" },
        { id: "AC-2", type: "CODE", statement: "Missing evidence for grep verification", threshold: { op: ">=", value: 10 }, evidenceMethod: { type: "grep", command: "grep x y" }, verdict: "PENDING" },
      ],
    });
    const r = runGate("ship", "broken-evidence");
    // Same change as the sibling case in test/contract.test.ts, and the same
    // reasoning. #705 moved this detection into EVIDENCE PRE-VALIDATION:
    // AC-2's command runs and produces no output, so the gate refuses before
    // `all-acs-have-evidence` is reached and that check is FILTERED OUT
    // rather than red. The old assertion went red over improved behaviour.
    //
    // The property is unchanged — ship must not pass an AC with no evidence —
    // so the assertion names the property and the AC. `BLOCKED` alone would be
    // satisfied by this fixture's unrelated failures with AC-2 never examined.
    expect(r.output).toContain("BLOCKED");
    expect(
      r.output,
      "ship refused, but not for AC-2's missing evidence — the refusal must " +
        "name the AC, or this case is satisfied by any unrelated failure",
    ).toMatch(/AC-2: command runs but produces no output|all-acs-have-evidence/);
  });
});
