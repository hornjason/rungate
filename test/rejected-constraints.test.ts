/**
 * Covers SC-1940 (RULE-LIFECYCLE-AND-CONTEXT-BUDGET-SPEC.md), #5304.
 *
 * Rejecting a promoted rule writes its hash to
 * `reference/rejected-constraints.md`, and the rule is never promoted again.
 *
 * The read half (a hash in that table is withheld) already existed; nothing in
 * the tree wrote the table, so the criterion was half true. These cases drive
 * both halves end to end over real files under `mkdtemp`: reject through
 * `lib/rejected-constraints.ts`, then run the real extractor and the real
 * promoter against the file that rejection wrote — never against a hand-written
 * table.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { contentHash } from "../lib/content-hash";
import { classHash } from "../lib/finding-recurrence";
import { promoteCandidates } from "../lib/rule-promotion";
import { parseRejectedHashes, rejectConstraint, ruleHash } from "../lib/rejected-constraints";
import { extractConstraints } from "../scripts/extract-constraints";

const RULE = "Never remove the legacy adapter until the migration completes";

const dirs: string[] = [];
function project(): string {
  const d = mkdtempSync(join(tmpdir(), "rejected-constraints-"));
  dirs.push(d);
  mkdirSync(join(d, "docs"), { recursive: true });
  writeFileSync(join(d, "docs", "RULES.md"), `# Rules\n\n- ${RULE}.\n`);
  return d;
}
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

const tablePath = (d: string) => join(d, "reference", "rejected-constraints.md");

describe("SC-1940: rejecting a rule writes its hash to the veto table", () => {
  test("a project with no table gets one, holding the rule's hash", () => {
    const d = project();
    expect(existsSync(tablePath(d))).toBe(false);
    const r = rejectConstraint(d, { rule: RULE, source: "AGENTS.md:12", date: "2026-12-29" });
    expect(r.written).toBe(true);
    expect(r.hash).toBe(contentHash(RULE));
    const body = readFileSync(tablePath(d), "utf-8");
    expect(body).toContain(`| ${r.hash} |`);
    expect(body).toContain("AGENTS.md:12");
    expect(body).toContain("2026-12-29");
    expect(parseRejectedHashes(body).has(r.hash)).toBe(true);
  });

  test("a bullet and a trailing full stop do not change the hash", () => {
    expect(ruleHash(`- ${RULE}.`)).toBe(ruleHash(RULE));
  });

  test("rejecting the same rule twice writes one row", () => {
    const d = project();
    rejectConstraint(d, { rule: RULE, source: "a:1", date: "2026-12-29" });
    const again = rejectConstraint(d, { rule: `- ${RULE}.`, source: "b:2", date: "2026-12-30" });
    expect(again.written).toBe(false);
    const rows = readFileSync(tablePath(d), "utf-8").split("\n").filter(l => l.includes(`| ${again.hash} |`));
    expect(rows).toHaveLength(1);
  });

  test("a second, different rule appends and keeps the first", () => {
    const d = project();
    const a = rejectConstraint(d, { rule: RULE, source: "a:1", date: "2026-12-29" });
    const b = rejectConstraint(d, { rule: "Do not edit generated files by hand", source: "b:2", date: "2026-12-29" });
    const hashes = parseRejectedHashes(readFileSync(tablePath(d), "utf-8"));
    expect(hashes.has(a.hash)).toBe(true);
    expect(hashes.has(b.hash)).toBe(true);
  });

  test("a pipe in the rule cannot break the table row", () => {
    const d = project();
    const r = rejectConstraint(d, { rule: "Never run a | b in the hook", source: "c:3", date: "2026-12-29" });
    const row = readFileSync(tablePath(d), "utf-8").split("\n").find(l => l.includes(`| ${r.hash} |`))!;
    // hash, rule, source, date: four cells, so five unescaped pipes
    expect(row.replace(/\\\|/g, "").split("|")).toHaveLength(6);
  });

  test("an empty rule is refused rather than written as a hash of nothing", () => {
    const d = project();
    expect(() => rejectConstraint(d, { rule: "  ", source: "x:1", date: "2026-12-29" })).toThrow();
    expect(existsSync(tablePath(d))).toBe(false);
  });
});

describe("SC-1940: a rejected rule is never promoted again", () => {
  test("a prose rule the extractor mines after a sentence break is vetoed by its bare text", async () => {
    const d = project();
    writeFileSync(join(d, "docs", "RULES.md"), `# Rules\n\nThe adapter stays. ${RULE}.\n`);
    const mined = (await extractConstraints(d)).candidates.find(c => c.rule.endsWith(RULE))!;
    expect(mined.rule.startsWith(". ")).toBe(true);

    rejectConstraint(d, { rule: RULE, source: "docs/RULES.md:3", date: "2026-12-29" });

    const after = await extractConstraints(d);
    expect(after.candidates.some(c => c.rule.endsWith(RULE))).toBe(false);
  });

  test("the extractor mines the rule before rejection and not after", async () => {
    const d = project();
    const before = await extractConstraints(d);
    expect(before.candidates.some(c => c.rule === RULE)).toBe(true);

    rejectConstraint(d, { rule: RULE, source: "AGENTS.md:12", date: "2026-12-29" });

    const after = await extractConstraints(d);
    expect(after.candidates.some(c => c.rule === RULE)).toBe(false);
    expect(after.deduped.rejectedPrior).toBeGreaterThanOrEqual(1);
  });

  test("the promoter withholds a rejected candidate as REJECTED, whatever its evidence", async () => {
    const d = project();
    const mined = (await extractConstraints(d)).candidates.find(c => c.rule === RULE)!;
    rejectConstraint(d, { rule: RULE, source: "AGENTS.md:12", date: "2026-12-29" });
    const rejectedHashes = parseRejectedHashes(readFileSync(tablePath(d), "utf-8"));

    const reading = promoteCandidates(
      [{
        hash: mined.hash,
        rule: mined.rule,
        source: mined.source,
        evidence: { kind: "fix", date: "2026-12-01T00:00:00Z", citation: "abc1234", issues: [1] },
      } as never],
      { budget: 5, rejectedHashes },
    );
    expect(reading.promoted).toHaveLength(0);
    expect(reading.withheld.map(w => w.reason)).toEqual(["REJECTED"]);
  });
});

describe("SC-1940: scripts/reject-constraint.ts is the command that writes it", () => {
  const script = join(import.meta.dir, "..", "scripts", "reject-constraint.ts");
  const run = (...a: string[]) => Bun.spawnSync(["bun", script, ...a], { stdout: "pipe", stderr: "pipe" });

  test("it records the hash, then the extractor no longer mines the rule", async () => {
    const d = project();
    const p = run("--rule", `- ${RULE}.`, "--source", "AGENTS.md:12", "--project", d);
    expect(p.exitCode).toBe(0);
    expect(parseRejectedHashes(readFileSync(tablePath(d), "utf-8")).has(ruleHash(RULE))).toBe(true);
    expect((await extractConstraints(d)).candidates.some(c => c.rule === RULE)).toBe(false);
  });

  test("a missing --source is refused with exit 2 and writes nothing", () => {
    const d = project();
    const p = run("--rule", RULE, "--project", d);
    expect(p.exitCode).toBe(2);
    expect(existsSync(tablePath(d))).toBe(false);
  });
});

describe("SC-1940: a candidate keyed by something other than its text can be rejected by that key", () => {
  const script = join(import.meta.dir, "..", "scripts", "reject-constraint.ts");
  const run = (...a: string[]) => Bun.spawnSync(["bun", script, ...a], { stdout: "pipe", stderr: "pipe" });

  test("--hash writes the named key, not the hash of the label, and the reader sees it", () => {
    const d = project();
    const key = classHash("approach"); // what promote-review-repeats emits: 8 hex, not the hash of any rule text
    expect(key).toHaveLength(8);
    const p = run("--rule", "review class: approach (3 PRs)", "--hash", key, "--source", "review-repeats", "--project", d);
    expect(p.exitCode).toBe(0);
    const hashes = parseRejectedHashes(readFileSync(tablePath(d), "utf-8"));
    expect(hashes.has(key)).toBe(true);
    expect(hashes.has(ruleHash("review class: approach (3 PRs)"))).toBe(false);
  });

  test("a --hash that is not 8 to 12 hex characters is refused with exit 2 and writes nothing", () => {
    const d = project();
    const p = run("--rule", RULE, "--hash", "not-a-hash", "--source", "x:1", "--project", d);
    expect(p.exitCode).toBe(2);
    expect(existsSync(tablePath(d))).toBe(false);
  });

  test("a backslash before a pipe in the rule stays inside its cell", () => {
    const d = project();
    const r = rejectConstraint(d, { rule: "Never write a \\| b by hand", source: "c:3", date: "2026-12-29" });
    const row = readFileSync(tablePath(d), "utf-8").split("\n").find(l => l.includes(`| ${r.hash} |`))!;
    const cells = row.replace(/\\\\/g, "").replace(/\\\|/g, "").split("|");
    expect(cells).toHaveLength(6);
  });
});
