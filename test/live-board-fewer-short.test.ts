/**
 * #4667: a live-board item that owes LESS at the head than at the merge base,
 * and names no issue the merge base does not, is the same short (SC-2850). PR
 * #4639 (an ADR and a claim file) went red because `shortDifference` refused any
 * change in the shortfall before it compared the issues named.
 */
import { describe, expect, test } from "bun:test";
import { shortDifference, splitInherited } from "../lib/stage-ladder.ts";

const CRC = "CRC-N6 (specs/CODE-REVIEW-CONVERGENCE-SPEC.md) names no open issue";
const OTHER = "CRC-N7 (specs/CODE-REVIEW-CONVERGENCE-SPEC.md) names no open issue";
const ADR_LINE = "planned by an ADR this change accepts (1): CRC-A2 (specs/CODE-REVIEW-CONVERGENCE-SPEC.md)";

const reading = (shortfall: string, offenders: string[], extra: string[] = [], tail = "") =>
  `SHORT       declared-work   ${shortfall}${tail}\n             every declared criterion names an issue  [F2]\n${extra.map((e) => `             ${e}`).join("\n")}${extra.length ? "\n" : ""}${offenders.map((o) => `               ${o}`).join("\n")}`;

const inheritedBy = (head: string, base: string) =>
  splitInherited([{ id: "F2", report: "F2 exited 1", measured: head }], () => ({ read: "short", report: "r", measured: base }), "27b40cec1234");

describe("#4667: a head that owes less and names nothing new is the same short", () => {
  test("SC-2850: PR #4639's shape, 1 short at the head and 2 short at the merge base, is inherited", () => {
    const head = reading("12 of 13 — 1 short", [CRC], [ADR_LINE]);
    const base = reading("11 of 13 — 2 short", [CRC]);
    expect(shortDifference(head, base)).toBeNull();
    const { own, inherited } = inheritedBy(head, base);
    expect(own).toEqual([]);
    expect(inherited.length).toBe(1);
    expect(inherited[0]?.line).toContain("INHERITED: short on main too");
  });

  test("SC-2850: the planned-by-ADR line at the reading's indent is not an issue the head names", () => {
    const head = reading("12 of 13 — 1 short", [CRC], [ADR_LINE]);
    const base = reading("11 of 13 — 2 short", [CRC, OTHER]);
    expect(shortDifference(head, base)).toBeNull();
    // the same, with a merge base that names only the one issue the head names
    expect(shortDifference(head, reading("11 of 13 — 2 short", [CRC]))).toBeNull();
  });

  test("SC-2850: CONTROL: owes less but names an issue the merge base does not stays the pull request's own", () => {
    const head = reading("12 of 13 — 1 short", [OTHER]);
    const base = reading("11 of 13 — 2 short", [CRC]);
    const why = shortDifference(head, base);
    expect(why).not.toBeNull();
    expect(why).toContain(OTHER);
    expect(inheritedBy(head, base).inherited).toEqual([]);
  });

  test("SC-2850: CONTROL: owes more, or the same count with other issues, is refused as before", () => {
    const one = reading("12 of 13 — 1 short", [CRC]);
    const two = reading("11 of 13 — 2 short", [CRC, OTHER]);
    expect(shortDifference(two, one)).toMatch(/shortfall moved/);
    expect(shortDifference(reading("11 of 13 — 2 short", [CRC, OTHER]), reading("11 of 13 — 2 short", [CRC]))).toMatch(/different issues/);
    expect(shortDifference(reading("12 of 13 — 1 short", [OTHER]), one)).toMatch(/different issues/);
    // more owed with the same issues
    expect(shortDifference(reading("11 of 13 — 2 short", [CRC]), one)).toMatch(/shortfall moved/);
  });

  test("SC-2850: CONTROL: a cut list, a counted/report-only mismatch and a shortfall that is not a count never owe less", () => {
    const cut = reading("12 of 13 — 1 short", [CRC, "… and 3 more"]);
    expect(shortDifference(cut, reading("11 of 13 — 2 short", [CRC]))).toMatch(/lists only some/);
    const notCount = reading("board unread", [CRC]);
    expect(shortDifference(notCount, reading("11 of 13 — 2 short", [CRC]))).toMatch(/shortfall moved/);
    expect(shortDifference(reading("11 of 13 — 2 short", [CRC]), notCount)).toMatch(/shortfall moved/);
    const reportOnly = `${reading("12 of 13 — 1 short", [CRC])}`.replace("[F2]", "[F2] — report only");
    expect(shortDifference(reportOnly, reading("11 of 13 — 2 short", [CRC]))).toMatch(/report-only/);
  });
});
