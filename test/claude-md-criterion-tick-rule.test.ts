/**
 * CLAUDE.md tells a worker what to do with a criterion its issue names (#4414).
 *
 * Serves no criterion: it moves the readout's `criteria-progress` row, which
 * on 2026-12-11 read BROKEN (1443 -> 1443 of 2028 ticked, 40 rungate-bot PRs
 * merged in 24h) while CRC-N2, CRC-N6 and CRC-M1 stayed open. The rule is prose, so the test reads the bullet it lives in, not the
 * whole file: the same words elsewhere in CLAUDE.md (the DA-owned bullet, a
 * quoted example) must not satisfy it.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const claudeMd = readFileSync(join(import.meta.dir, "..", "CLAUDE.md"), "utf8");

/** The "SUCCESS.md is the measure" bullet: from its marker to the next bullet. */
function measureBullet(text: string): string {
  const start = text.indexOf("- **SUCCESS.md is the measure**");
  if (start === -1) return "";
  const rest = text.slice(start + 1);
  const next = rest.search(/\n- \*\*/);
  return next === -1 ? rest : rest.slice(0, next);
}

describe("CLAUDE.md criterion tick rule (#4414)", () => {
  const bullet = measureBullet(claudeMd).replace(/\s+/g, " ");

  test("the measure bullet exists", () => {
    expect(bullet).toContain("SUCCESS.md is the measure");
  });

  test("a PR whose issue names a criterion ticks it in the same PR", () => {
    expect(bullet).toMatch(/names a criterion/i);
    expect(bullet).toMatch(/ticks? it in the same PR/i);
    // a negated rule must fail: no "not"/"never" directly before "tick"
    expect(bullet).not.toMatch(/\b(not|never|no)\s+(either\s+)?ticks?\b/i);
  });

  test("the tick goes in the spec, never in the DA-owned SUCCESS.md", () => {
    expect(bullet).toMatch(/sync-sc-status --only <ID>/);
    expect(bullet).toMatch(/never in\s+SUCCESS\.md/i);
  });

  test("or files the tick issue before the PR merges", () => {
    expect(bullet).toMatch(/files? the tick issue before the PR merges/i);
  });

  test("a PR that serves no criterion says so in its body", () => {
    expect(bullet).toMatch(/serves no criterion/i);
    expect(bullet).toMatch(/in its body/i);
  });

  test("the rule stays out of the DA-owned bullet", () => {
    const daStart = claudeMd.indexOf("- **PROJECT-STATE.md at milestones");
    expect(daStart).toBeGreaterThan(-1);
    const da = claudeMd.slice(daStart);
    const daBullet = da.slice(0, da.search(/\n- \*\*SCs without tests/)).replace(/\s+/g, " ");
    expect(daBullet).not.toMatch(/ticks? it in the same PR/i);
  });
});
