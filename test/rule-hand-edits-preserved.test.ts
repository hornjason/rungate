/**
 * Covers SC-1948 (RULE-LIFECYCLE-AND-CONTEXT-BUDGET-SPEC.md), #4762.
 *
 * "Hand-edited rule files are preserved across all of the above and reported,
 * not silently regenerated." A consumer puts its own rules into
 * `.claude/rules/`, and the next harness update must not wipe them.
 *
 * "All of the above" is read as the two writers the rule lifecycle has: the
 * scaffold (a re-scaffold also runs the doc-rule scan in the same run) and
 * `scripts/extract-constraints.ts --apply` (retirement and promotion, which
 * writes `AGENTS.md`). A third writer adds its own case here.
 *
 * Both are the real scripts, run over a committed copy of the golden fixture:
 * one stamped rule is extended by a line (`agent-principles.md`: "hand-edited
 * since the harness wrote it") and one is replaced by a body with no stamp
 * (`key-files.md`: "hand-authored"). The control case comes first, because a
 * scaffold that preserved every rule would pass the cases after it alone.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "child_process";
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { commitFixture, initFixtureRepo } from "./helpers/git-fixture";

const ROOT = join(import.meta.dir, "..");
const FIXTURE = join(import.meta.dir, "fixtures", "golden-project");
const SCAFFOLD = join(ROOT, "scripts", "scaffold-project.ts");
const EXTRACT = join(ROOT, "scripts", "extract-constraints.ts");
const scratch = mkdtempSync(join(tmpdir(), "rg-4762-rule-hand-edits-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const STAMPED = "agent-principles.md";
const UNSTAMPED = "key-files.md";
const EDITED = [STAMPED, UNSTAMPED];
const STAMPED_REASON = "hand-edited since the harness wrote it";
const UNSTAMPED_REASON = "hand-authored — no harness provenance marker";
const HAND_LINE = "\n- Hand rule: never merge on a Friday (a consumer's own constraint)\n";
const HAND_BODY = "# Key files (ours)\n\nHand-written; the harness did not write this.\n";

const env = { ...process.env, GITHUB_TOKEN: "", GH_TOKEN: "", GITHUB_API_URL: "http://127.0.0.1:1" };
const rulesDir = (root: string) => join(root, ".claude", "rules");

/** `scaffold-project.ts <root> --fix`, offline, asserted to exit 0; returns its stdout. */
function scaffoldFix(root: string): string {
  const r = spawnSync("bun", [SCAFFOLD, root, "--fix"], { cwd: root, encoding: "utf-8", timeout: 120_000, env });
  expect(r.status, `scaffold of ${root} exited ${r.status}:\n${r.stderr}`).toBe(0);
  return r.stdout;
}

/** Every rule file name -> bytes. */
function rules(root: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const f of readdirSync(rulesDir(root)).sort()) out.set(f, readFileSync(join(rulesDir(root), f)).toString("hex"));
  return out;
}

/** The report lines that name one rule file, by their prefix: `<VERB>: .claude/rules/<file>`. */
function reportLines(report: string, verb: string): string[] {
  const prefix = `${verb}: .claude/rules/`;
  return report.split("\n").map(l => l.trim()).filter(l => l.startsWith(prefix));
}
const named = (lines: string[]) => lines.map(l => l.split(" ")[1].slice(".claude/rules/".length)).sort();

let root = "";
let before = new Map<string, string>(); // the rules as the first scaffold wrote them
let afterEdit = new Map<string, string>(); // ... with the two hand edits in place
let report = ""; // the re-scaffold's stdout
let afterScaffold = new Map<string, string>();
let agentsBefore = "";
let afterApply = new Map<string, string>();
let agentsAfter = "";
let applyStatus: number | null = null;

beforeAll(() => {
  root = join(scratch, "consumer");
  cpSync(FIXTURE, root, { recursive: true });
  initFixtureRepo(root);
  commitFixture(root, "init fixture consumer");
  scaffoldFix(root);
  before = rules(root);

  writeFileSync(join(rulesDir(root), STAMPED), readFileSync(join(rulesDir(root), STAMPED), "utf-8") + HAND_LINE);
  writeFileSync(join(rulesDir(root), UNSTAMPED), HAND_BODY);
  afterEdit = rules(root);

  report = scaffoldFix(root);
  afterScaffold = rules(root);

  agentsBefore = readFileSync(join(root, "AGENTS.md"), "utf-8");
  const apply = spawnSync("bun", [EXTRACT, root, "--apply"], { cwd: root, encoding: "utf-8", timeout: 120_000, env });
  applyStatus = apply.status;
  afterApply = rules(root);
  agentsAfter = readFileSync(join(root, "AGENTS.md"), "utf-8");
}, 300_000);

describe("SC-1948: hand-edited rule files are preserved across the lifecycle and reported", () => {
  test("control: the re-scaffold ran the doc-rule scan and rewrote the untouched rules, neither edited file among them", () => {
    // Without this, a scaffold that preserved everything (or ran nothing)
    // would satisfy every case below.
    expect(before.size, "the first scaffold wrote too few rules for a comparison to mean anything").toBeGreaterThanOrEqual(5);
    for (const f of EDITED) expect(before.has(f), `${f} was not written by the first scaffold`).toBe(true);
    for (const f of EDITED) {
      expect(afterEdit.get(f), `${f} was not changed by the setup, so the edit proves nothing`).not.toBe(before.get(f));
    }
    // The scan's own reading, "DOC-RULES: <n> candidate rule(s) in <n> docs": the
    // UNMEASURED and "no docs to scan" lines also start with `DOC-RULES:` and mean it did not run.
    expect(
      report.split("\n").some(l => /^DOC-RULES: \d+ candidate rules? in \d+ docs/.test(l.trim())),
      "the re-scaffold printed no DOC-RULES count reading, so the doc-rule scan did not run",
    ).toBe(true);
    const untouched = [...before.keys()].filter(f => !EDITED.includes(f)).sort();
    expect(named(reportLines(report, "UPDATED")), "the re-scaffold did not rewrite exactly the untouched rules").toEqual(untouched);
  });

  test("both edited files are byte-identical after the re-scaffold", () => {
    for (const f of EDITED) {
      expect(afterScaffold.get(f), `${f} was regenerated over its hand edit`).toBe(afterEdit.get(f));
    }
  });

  test("the re-scaffold names each edited file exactly once, with the reason, and names no untouched file", () => {
    const preserved = reportLines(report, "PRESERVED");
    expect(named(preserved), "PRESERVED must name the two edited files, once each, and nothing else").toEqual([...EDITED].sort());
    const reasonOf = (f: string) => preserved.find(l => l.startsWith(`PRESERVED: .claude/rules/${f} (`))!;
    expect(reasonOf(STAMPED).startsWith(`PRESERVED: .claude/rules/${STAMPED} (${STAMPED_REASON})`)).toBe(true);
    expect(reasonOf(UNSTAMPED).startsWith(`PRESERVED: .claude/rules/${UNSTAMPED} (${UNSTAMPED_REASON})`)).toBe(true);
    // Preserved is not also reported as rewritten.
    for (const verb of ["UPDATED", "GENERATED"]) {
      const rewritten = named(reportLines(report, verb));
      for (const f of EDITED) expect(rewritten, `${f} is reported ${verb} as well as PRESERVED`).not.toContain(f);
    }
  });

  test("extract-constraints --apply changes AGENTS.md and leaves every rule file byte-identical", () => {
    expect(applyStatus, "extract-constraints --apply did not exit 0").toBe(0);
    // The run did something: a run that wrote nothing would also leave the rules alone.
    expect(agentsAfter, "--apply left AGENTS.md unchanged, so it may not have run").not.toBe(agentsBefore);
    expect([...afterApply.keys()], "--apply added or removed a rule file").toEqual([...afterScaffold.keys()]);
    const changed = [...afterScaffold.keys()].filter(f => afterApply.get(f) !== afterScaffold.get(f));
    expect(changed, "--apply rewrote these rule files").toEqual([]);
  });
});
