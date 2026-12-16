/**
 * SC-to-behaviour binding for the conformity engine (#209).
 *
 * Until this file existed, `extractSCs` matched only `- [ ]`, so every CHECKED
 * SC — the ones claiming to be done — was never collected and never asserted.
 * The handful that were collected ran inside `try { assertion(root) } catch {}`,
 * so even those could not fail. The suite reported 0 fail while asserting
 * nothing about 261 completed criteria.
 *
 * What was broken to prove these checks can fail, run and reverted:
 *   - restoring the `- \[ \]`-only regex in extractSCs turns the floor test and
 *     every checked-SC test in this file red (0 checked SCs collected)
 *   - re-wrapping the generated body in try/catch turns
 *     "assertion failures propagate" red
 *   - unchecking one `- [x] SC-` line in any spec turns the no-regression
 *     count test red
 *
 * SPEC-REF: CONFIG-DRIVEN-TESTING-SPEC.md § Success Criteria
 * SPEC-REF: HOOK-ARCHITECTURE-SPEC.md § Success Criteria (SC-369)
 */
import { describe, test, expect } from "bun:test";
import { readdirSync, readFileSync } from "fs";
import { join, resolve } from "path";
import {
  extractSCs,
  collectTestableSpecs,
  planSCTests,
  parseFrontmatter,
  type ParsedSC,
} from "../lib/conformity";

const ROOT = resolve(import.meta.dir, "..");
const SPECS_DIR = join(ROOT, "specs");

/**
 * The pre-change baseline, measured on the parent of this commit:
 *   grep -rhc '^- \[x\] SC-' specs/*.md | paste -sd+ - | bc  ->  261
 * The number may only ever go UP. A drop means an SC was unchecked or deleted,
 * which is the cheapest way to make a newly-enforced suite green.
 */
const CHECKED_SC_BASELINE = 261;

/**
 * `UNMATCHED_CHECKED_RATCHET` lived here and is gone (#441).
 *
 * It counted checked SCs the engine can build no assertion for, and read
 * that as debt: marked done, no assertion, therefore wishes. True at 54.
 * It stopped being true once the repo started writing criteria about
 * REFUSALS, because the registry's vocabulary — file-exists,
 * content-contains, count-threshold, json-field-equals — is claims about
 * the STATE OF THE TREE, and no state of a tree expresses "X refuses, and
 * says which of two things happened".
 *
 * 239 → 242 → 252 → 258 across #397, #398 and #399, every rise for criteria
 * covered by executed tests, and the only route down was to rewrite them as
 * weaker claims about file contents. The number was measuring the matcher's
 * vocabulary and being read as the project's honesty.
 *
 * `test/sc-binding-split.test.ts` carries both halves now, and the
 * replacement is strictly tighter rather than a ratchet deleted for green:
 * 154 unclaimed bounded above, plus the claimed-but-unbindable half bounded
 * in BOTH directions — 254 against the 258 this allowed when the split
 * landed, with the half that used to rise freely now pinned exactly. The
 * second number is banked in that file rather than quoted here; it went 100
 * -> 66 in #574, and a count repeated in two places is a count that drifts
 * in one of them.
 *
 * 300 -> 320 on 2026-11-07 (#1718). The sentence above says this number
 * "refuses only a collapse, never an honest criterion", and that was not
 * true of 300: the split's two halves summed to 297, but the LIVE unmatched
 * count was also 300, so the headroom over the thing it bounds was zero.
 * Ticking SC-2618 and SC-2619 — two honest criteria, each with a `proved-by:`
 * naming what ran — took it to 302 and reddened this. A backstop calibrated
 * to the live reading is a third equality ratchet wearing a `<=`, and the
 * two in `test/sc-binding-split.test.ts` are the ones that are supposed to
 * refuse a tick. 320 is 18 above the live 302 and 23 above the split's sum,
 * which is a margin stated here rather than a number that tracks the tree.
 *
 * 320 -> 340 on 2026-11-14 (#2045). The same drift as #1718: honest ticks
 * since had brought the live count back to 320, and ticking SC-2743 —
 * proved by `test/audit-closing-references.test.ts` — took it to 321. The
 * split's halves then summed to 316 (150 + 166). 340 is 19 above the live 321
 * and 24 above that sum, the same margin #1718 chose.
 *
 * 340 -> 360 on 2026-11-19 (#2495). Honest ticks brought the live count back
 * to 340, and ticking SC-2787, proved by `test/board-merge-workflow.test.ts`,
 * took it to 341. The split's halves then summed to 335 (150 + 185). 360 is
 * 19 above the live 341 and 25 above that sum, the margin #1718 and #2045 chose.
 *
 * 360 -> 380 on 2026-11-22 (#2651). Honest ticks brought the live count back
 * to 360 (SC-2625 among them, #1722), and ticking CRC-M19, proved by
 * `test/review-execution-reading.test.ts`, took it to 361. The split's halves
 * then summed to 355 (150 + 205). 380 is 19 above the live 361 and 25 above
 * that sum, the margin #1718, #2045 and #2495 chose.
 * Ticking CRC-B10 (#2647), proved by `test/ai-review-model-alias.test.ts`,
 * then took the live count to 362, inside the same bound.
 *
 * 380 -> 400 on 2026-11-29 (#2924). Honest ticks since brought the live count
 * to 380, and ticking CRC-B15, proved by `test/ai-review-plan-evidence.test.ts`
 * and `test/ai-review-changed-files-step.test.ts`, took it to 381. The split's
 * halves sum to 374 (150 + 224). 400 is 19 above the live 381 and 26 above
 * that sum, the margin #1718, #2045 and #2495 chose.
 *
 * 400 -> 420 on 2026-12-02 (#2923). Ticking CRC-B14 and SC-2831 took the live
 * count to 401; the halves now sum to 394 (150 + 244). 420 is 19 above 401.
 * 400 -> 420 on 2026-12-02 (#2892). Ticking SC-2815, proved by
 * `test/feature-map.test.ts`, took the live count to 401. The split's halves
 * sum to 394 (150 + 244); 420 is 19 above the live 401, the same margin.
 * Ticking SC-2816 (#2893) took it to 402, 18 below 420.
 * Ticking SC-2824 (#3114) as well took it to 403, 17 below 420.
 *
 * 420 -> 440 on 2026-12-15 (#4749). Honest ticks since reached the ceiling: the live
 * count was 420, and ticking SC-1946 took it to 421. The split's halves sum to 414
 * (150 + 264); 440 is 19 above 421, the margin the earlier raises chose.
 */
const UNMATCHED_BACKSTOP = 440;
function specFiles(): string[] {
  return readdirSync(SPECS_DIR).filter(f => f.endsWith(".md"));
}

// ── AC-1: extractSCs sees both checkbox states ──────────────

describe("AC-1: extractSCs records checkbox state", () => {
  // IDs in the 9000 range deliberately. A single-digit ID written anywhere in
  // a test file — fixture text and comments included — is read by
  // sync-sc-status as a coverage claim for the real criterion of that number
  // (#149, test/sync-sc-status-matching.test.ts). Fixture SCs therefore use
  // numbers this repo does not issue, and this comment avoids naming the one
  // it is warning about.
  const sample = [
    "---",
    "testable: true",
    "---",
    "- [x] SC-9001: done thing",
    "- [ ] SC-9002: pending thing",
    "- [X] SC-9003: done with capital X",
  ].join("\n");

  test("collects checked and unchecked SCs alike", () => {
    const scs = extractSCs(sample, "TEST-SPEC.md");
    expect(scs.map(s => s.id)).toEqual(["SC-9001", "SC-9002", "SC-9003"]);
  });

  test("checked is true for [x] and [X], false for [ ]", () => {
    const byId = new Map(extractSCs(sample, "TEST-SPEC.md").map(s => [s.id, s.checked]));
    expect(byId.get("SC-9001")).toBe(true);
    expect(byId.get("SC-9002")).toBe(false);
    expect(byId.get("SC-9003")).toBe(true);
  });

  test("real specs contribute checked SCs — not zero", () => {
    const checked = specFiles()
      .flatMap(f => extractSCs(readFileSync(join(SPECS_DIR, f), "utf-8"), f))
      .filter(sc => sc.checked);
    expect(checked.length).toBeGreaterThanOrEqual(CHECKED_SC_BASELINE);
  });
});

// ── AC-3: plan shape, and no swallowing ─────────────────────

describe("AC-3: planSCTests binds checked SCs to real assertions", () => {
  function plan(statement: string, checked: boolean) {
    const sc: ParsedSC = { id: "SC-X", statement, specFile: "TEST-SPEC.md", checked };
    const entries = planSCTests([sc]);
    expect(entries.length).toBe(1);
    return entries[0];
  }

  test("checked + matchable -> assert", () => {
    expect(plan("AGENTS.md contains [Rules]", true).kind).toBe("assert");
  });

  test("unchecked + matchable -> todo (never a swallowed assertion)", () => {
    expect(plan("AGENTS.md contains [Rules]", false).kind).toBe("todo");
  });

  test("unchecked + unmatchable -> todo", () => {
    expect(plan("the agent feels confident about the work", false).kind).toBe("todo");
  });

  test("checked + unmatchable -> unmatched", () => {
    expect(plan("the agent feels confident about the work", true).kind).toBe("unmatched");
  });

  test("behavioral -> behavioral, regardless of checkbox", () => {
    expect(plan("Agent finds the file in 3 calls (behavioral)", true).kind).toBe("behavioral");
    expect(plan("Agent finds the file in 3 calls (behavioral)", false).kind).toBe("behavioral");
  });

  test("assertion failures propagate out of the plan entry — nothing is caught", () => {
    const entry = plan("lib/definitely-not-a-real-file.ts contains [anything]", true);
    expect(entry.kind).toBe("assert");
    if (entry.kind !== "assert") throw new Error("unreachable");
    expect(() => entry.assertion(ROOT)).toThrow();
  });

  test("a passing assertion does not throw", () => {
    const entry = plan("AGENTS.md contains [Rules]", true);
    if (entry.kind !== "assert") throw new Error("expected an assert entry");
    expect(() => entry.assertion(ROOT)).not.toThrow();
  });
});

// ── AC-4: every checked SC in this repo actually passes ─────

describe("AC-4: every checked, matchable SC in specs/ passes its assertion", () => {
  test("zero checked SCs fail", () => {
    const failures: string[] = [];
    let asserted = 0;
    for (const [specFile, meta] of collectTestableSpecs(ROOT)) {
      for (const entry of planSCTests(meta.scs)) {
        if (entry.kind !== "assert") continue;
        asserted++;
        try {
          entry.assertion(ROOT);
        } catch (e) {
          failures.push(`${specFile} ${entry.sc.id}: ${String((e as Error).message).split("\n")[0]}`);
        }
      }
    }
    // Vacuity guard: an empty loop would make `failures` trivially empty.
    expect(asserted).toBeGreaterThanOrEqual(150);
    expect(failures).toEqual([]);
  });

  test("unmatched checked SCs are bounded by the split, not by one number", () => {
    // The bound moved to `test/sc-binding-split.test.ts`, which separates
    // "nothing tests this" from "the registry has no shape for this". Kept
    // here as a loose backstop so deleting that file cannot silently remove
    // every bound at once — it is deliberately above both halves summed, so
    // it refuses only a collapse, never an honest criterion.
    let unmatched = 0;
    for (const [, meta] of collectTestableSpecs(ROOT)) {
      unmatched += planSCTests(meta.scs).filter(e => e.kind === "unmatched").length;
    }
    expect(unmatched).toBeLessThanOrEqual(UNMATCHED_BACKSTOP);
  });
});

// ── AC-5: no SC was unchecked or deleted to buy green ───────

describe("AC-5: checked SC count does not regress", () => {
  test(`at least ${CHECKED_SC_BASELINE} checked SC checkboxes across specs/`, () => {
    let checked = 0;
    for (const f of specFiles()) {
      checked += (readFileSync(join(SPECS_DIR, f), "utf-8").match(/^- \[[xX]\] SC-/gm) || []).length;
    }
    expect(checked).toBeGreaterThanOrEqual(CHECKED_SC_BASELINE);
  });
});

// ── AC-6: GateEnforcement is a thin trigger ─────────────────

describe("AC-6: hooks/GateEnforcement.hook.ts is a thin trigger", () => {
  test("under 100 lines", () => {
    const content = readFileSync(join(ROOT, "hooks/GateEnforcement.hook.ts"), "utf-8");
    expect(content.trimEnd().split("\n").length).toBeLessThan(100);
  });

  test("delegates to lib/gate-enforcement", () => {
    const content = readFileSync(join(ROOT, "hooks/GateEnforcement.hook.ts"), "utf-8");
    expect(content).toContain("runGateEnforcement");
    expect(content).toContain("../lib/gate-enforcement");
  });
});

// ── parseFrontmatter must see block-style keys (SC-423) ─────

describe("parseFrontmatter sees block-style keys", () => {
  const fm = [
    "---",
    "name: marcus",
    "tiers:",
    "  reinforcement: ['Testing Rules']",
    "  mechanical: ['Workflow']",
    "model: opus",
    "---",
    "body",
  ].join("\n");

  test("a key whose value is an indented block is present, not absent", () => {
    const parsed = parseFrontmatter(fm);
    expect(parsed?.tiers).toBeDefined();
    expect(parsed?.tiers).toContain("reinforcement");
  });

  test("inline keys around the block still parse", () => {
    const parsed = parseFrontmatter(fm);
    expect(parsed?.name).toBe("marcus");
    expect(parsed?.model).toBe("opus");
  });

  test("a key that is genuinely absent stays undefined", () => {
    expect(parseFrontmatter(fm)?.nosuchfield).toBeUndefined();
  });
});
