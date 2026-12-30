/**
 * Covers SC-833, SC-834, SC-835, SC-836 (HARNESS-STANDARD.md).
 *
 * #144 — `IssueCloseGuard` predicts, from the text of a Bash command, whether
 * that command will close a protected issue. Five consecutive security-review
 * rounds on 2026-10-06 each found a real differential between what it
 * believes and what the shell plus `gh` actually do, and the class does not
 * close: `gh api -X PATCH repos/o/n/issues/23 -f state=closed` mentions
 * neither of the words the hook looks for, and neither does a wrapper script.
 *
 * Jason's decision of 2026-10-08 was Option C — keep the hook as fast
 * feedback, move the control to an outcome check. So these tests are about
 * the OUTCOME check, and AC-5 is explicit that no new round may be opened
 * against the hook's parser. None is.
 *
 * AC-1 asks for positive controls, and names the failure they exist to
 * catch: "an audit that reopens every closed issue satisfies the negative
 * case and is worse than nothing."
 */
import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  classifyClosure,
  closedWithoutRecord,
  report,
  shouldReopen,
  sandboxRefusal,
  CROSS_REFERENCE_FIELD,
  EXEMPT_LABEL,
  FINDING_LABEL,
  KIND_ORDER,
  LABEL_FOR_KIND,
  LINK_LOST_LABEL,
  SECTION_FOR_KIND,
  toClosedIssue,
  NOT_PLANNED,
  AUDIT_EPOCH,
  PROTECTED_LABELS,
  openWithMergedCloser,
  openCloserReport,
  toMergedCloser,
  mergedPullNodes,
  type ClosedIssue,
  type ClosureFinding,
} from "../lib/issue-closure-audit";

const ROOT = join(import.meta.dir, "..");
const SCRIPT = join(ROOT, "scripts", "audit-issue-closures.ts");
const WORKFLOW = join(ROOT, ".github", "workflows", "issue-audit.yml");
const HOOK = join(ROOT, "hooks", "IssueCloseGuard.hook.ts");
const scratch: string[] = [];

afterEach(() => {
  while (scratch.length) rmSync(scratch.pop()!, { recursive: true, force: true });
});

/** Closed after the epoch unless a case says otherwise. */
const AFTER = "2026-10-14T12:00:00Z";
const BEFORE = "2026-10-01T12:00:00Z";

const issue = (over: Partial<ClosedIssue> = {}): ClosedIssue => ({
  number: 1,
  title: "an issue",
  closedBy: null,
  stateReason: "completed",
  labels: [],
  closedAt: AFTER,
  mergedReferences: [],
  ...over,
});

describe("#144 SC-833: the audit reads the outcome, not the command", () => {
  test("a close the hook cannot see is caught by the audit", () => {
    // AC-2's named regression: `gh api -X PATCH repos/o/n/issues/N -f
    // state=closed`. The hook is EXPECTED to miss it — it mentions neither
    // `issue` nor `close` in the shape the parser looks for — and the audit
    // is expected to catch it. That close leaves GitHub nothing to attribute
    // the closure to, which is the whole signal.
    const found = closedWithoutRecord([issue({ number: 23, closedBy: null })]);
    expect(found.length, "a raw REST close was not caught").toBe(1);
    expect(found[0].issue.number).toBe(23);
  });

  test("a close the pipeline made is left alone", () => {
    // The positive control AC-1 demands. An audit that flags everything
    // satisfies the case above and is worse than nothing.
    const found = closedWithoutRecord([
      issue({ number: 1, closedBy: "pull request #376" }),
      issue({ number: 2, closedBy: "commit d23c40dd" }),
    ]);
    expect(found, "the audit flagged issues that shipped normally").toEqual([]);
  });

  test("the two cases are distinguished in one call, not by two predicates", () => {
    // Both shapes in one list. A predicate that answered them separately
    // could be right twice and still wrong about a mixed tracker.
    const found = closedWithoutRecord([
      issue({ number: 1, closedBy: "pull request #376" }),
      issue({ number: 2, closedBy: null }),
      issue({ number: 3, closedBy: "commit abc1234" }),
      issue({ number: 4, closedBy: null }),
    ]);
    expect(found.map(f => f.issue.number)).toEqual([2, 4]);
  });

  test("an empty tracker produces no findings and does not throw", () => {
    expect(closedWithoutRecord([])).toEqual([]);
  });
});

describe("#144 SC-834: a deliberate close is not a false positive", () => {
  // AC-4. There is prior art in this repo for a check that cried wolf until
  // it was switched off, and this is the axis it would do it on.
  test("closed as not planned is left alone", () => {
    expect(closedWithoutRecord([issue({ stateReason: NOT_PLANNED })])).toEqual([]);
  });

  test("an explicit exemption label is honoured", () => {
    expect(closedWithoutRecord([issue({ labels: [EXEMPT_LABEL] })])).toEqual([]);
  });

  test("the audit does not re-report what it already flagged", () => {
    expect(closedWithoutRecord([issue({ labels: [FINDING_LABEL] })])).toEqual([]);
  });

  test("the exemption label and the finding label are different words", () => {
    // Collapsing them would let the audit silence itself on its second run:
    // it applies the mark, then reads its own mark as an exemption, and the
    // finding disappears while the issue stays closed.
    expect(EXEMPT_LABEL).not.toBe(FINDING_LABEL);
  });

  test("an exemption does not require the other exemptions", () => {
    // Each branch alone must suppress, or the audit is really one check
    // wearing three names.
    expect(closedWithoutRecord([issue({ stateReason: NOT_PLANNED, labels: [] })])).toEqual([]);
    expect(closedWithoutRecord([issue({ stateReason: "completed", labels: [EXEMPT_LABEL] })]))
      .toEqual([]);
    expect(closedWithoutRecord([issue({ stateReason: "completed", labels: ["bug"] })]).length)
      .toBe(1);
  });
});

describe("#144 SC-834: the ratchet starts from a recorded date", () => {
  // Measured 2026-10-13: without an epoch the audit reports 19 of the last
  // 100 closed issues in this repo, and spot-checking five found no merge
  // commit, no closing PR and no Completion Report on any of them. They are
  // true positives. Flagging all nineteen on day one is still the behaviour
  // that gets a check switched off, so the control banks the number and
  // ratchets forward.
  test("a close from before the epoch is not a finding", () => {
    expect(closedWithoutRecord([issue({ closedAt: BEFORE })])).toEqual([]);
  });

  test("a close from after the epoch is", () => {
    expect(closedWithoutRecord([issue({ closedAt: AFTER })]).length).toBe(1);
  });

  test("the epoch is a constant, not a default that can be raised by forgetting", () => {
    expect(Number.isNaN(Date.parse(AUDIT_EPOCH)), `${AUDIT_EPOCH} is not a date`).toBe(false);
    // Called with no epoch argument at all, it must still cut off.
    expect(closedWithoutRecord([issue({ closedAt: BEFORE })])).toEqual([]);
  });

  test("a missing or unparseable close date is NOT treated as old", () => {
    // Otherwise a malformed reading is the cheapest way past the audit,
    // which is the fail-open this whole control replaces.
    expect(closedWithoutRecord([issue({ closedAt: null })]).length).toBe(1);
    expect(closedWithoutRecord([issue({ closedAt: "not a date" })]).length).toBe(1);
  });

  test("an explicit older epoch reaches history", () => {
    expect(closedWithoutRecord([issue({ closedAt: BEFORE })], "2020-01-01T00:00:00Z").length)
      .toBe(1);
  });
});

describe("#144 SC-835: what the audit does about it, and what it does not", () => {
  // AC-3: the action is stated and justified. Label and report; reopen only
  // behind a flag, and then only for the issues the hook itself protects.
  const finding = (labels: string[]): ClosureFinding =>
    ({ issue: issue({ labels }), kind: "NO_TRACE", reason: "x" });

  test("reopen is off by default, whatever the labels say", () => {
    expect(shouldReopen(finding(PROTECTED_LABELS), false)).toBe(false);
    expect(shouldReopen(finding([]), false)).toBe(false);
  });

  test("with --reopen, only ship-priority issues are reopened", () => {
    expect(shouldReopen(finding(["p1-ship-next"]), true)).toBe(true);
    expect(shouldReopen(finding(["p2-this-week"]), true)).toBe(true);
    expect(shouldReopen(finding(["bug"]), true), "a flag that reopened everything would make the cautious default pointless")
      .toBe(false);
    expect(shouldReopen(finding([]), true)).toBe(false);
  });

  test("a shipped LINK_LOST close is labelled, never reopened, even when protected", () => {
    const lost: ClosureFinding = { ...finding(["p1-ship-next"]), kind: "LINK_LOST" };
    expect(shouldReopen(lost, true), "the work is on the default branch; reopening re-queues it").toBe(false);
    expect(shouldReopen(finding(["p1-ship-next"]), true)).toBe(true);
  });

  test("the report says so when it found nothing", () => {
    // A control that prints nothing on a clean run is indistinguishable from
    // one that did not run.
    expect(report([], 42)).toContain("42 closed issues scanned, none");
  });

  test("the report names every finding", () => {
    const out = report(closedWithoutRecord([issue({ number: 7, title: "seven" })]), 9);
    expect(out).toContain("#7 seven");
    expect(out).toContain("1 of 9");
  });
});

describe("#144 SC-836: the GraphQL reading becomes the decision's input", () => {
  test("a pull-request closer is a record", () => {
    expect(toClosedIssue({
      number: 1, title: "t", stateReason: "COMPLETED", labels: { nodes: [] },
      closedAt: AFTER,
      timelineItems: { nodes: [{ closer: { __typename: "PullRequest", number: 376 } }] },
    })).toEqual({
      number: 1, title: "t", stateReason: "completed", labels: [],
      closedAt: AFTER, closedBy: "pull request #376", mergedReferences: [],
    });
  });

  test("a commit closer is a record", () => {
    expect(toClosedIssue({
      number: 2, title: "t", stateReason: null, labels: { nodes: [{ name: "bug" }] },
      timelineItems: { nodes: [{ closer: { __typename: "Commit", oid: "abc" } }] },
    }).closedBy).toBe("commit abc");
  });

  test("a null closer is the signal, and so is an absent timeline", () => {
    expect(toClosedIssue({
      number: 3, title: "t", labels: { nodes: [] },
      timelineItems: { nodes: [{ closer: null }] },
    }).closedBy).toBeNull();
    expect(toClosedIssue({ number: 4, title: "t" }).closedBy).toBeNull();
  });

  test("stateReason is lowercased, because GraphQL shouts it", () => {
    // GraphQL returns NOT_PLANNED; the decision compares against not_planned.
    // A case mismatch here would silently disable the whole exemption.
    const got = toClosedIssue({ number: 5, title: "t", stateReason: "NOT_PLANNED" });
    expect(got.stateReason).toBe(NOT_PLANNED);
    expect(closedWithoutRecord([got]), "the case mismatch disabled the exemption").toEqual([]);
  });
});

/**
 * #1279 — the audit had one bucket for two facts.
 *
 * Measured against `hornjason/pai-harness` on 2026-10-23 through this
 * module's own query and `toClosedIssue`, over the 299 issues closed between
 * 2026-10-19T17:37:16Z and 2026-10-23T14:29:51Z (the window three GraphQL
 * pages of 100, ordered by UPDATED_AT, reach past the epoch). The full table
 * and its provenance are in specs/HARNESS-STANDARD.md:
 *
 *   closed BY a pull request        : 181   not findings, and never were
 *   closed BY a commit              :  12   not findings
 *   no closer, not_planned          :  13   exempt
 *   no closer, COMPLETED            :  93   the population reported on
 *     of which a merged PR names it :  77   LINK_LOST — shipped, link lost
 *     of which nothing names it     :  16   NO_TRACE  — the actual signal
 *
 * So the finding people learnt to scroll past was 83% one thing and the
 * thing worth reading was one row in six. Both are still findings here —
 * both break `.claude/rules/ship-workflow.md` — but they cost different work
 * and now say which.
 */
describe("#1279: a hand-typed close is two different facts, and the audit says which", () => {
  const shipped = (over: Partial<ClosedIssue> = {}) =>
    issue({ number: 1190, mergedReferences: [1215], ...over });
  const untraceable = (over: Partial<ClosedIssue> = {}) =>
    issue({ number: 1238, mergedReferences: [], ...over });

  test("AC-1: the two are classified apart, and BOTH are still findings", () => {
    // The anti-silencing case. The cheapest wrong fix for #1279 is to stop
    // reporting LINK_LOST — the list drops 95 to 16 and the symptom is gone,
    // along with every hand-typed close of an issue some unrelated merged PR
    // happens to mention. This case goes red under it.
    const found = closedWithoutRecord([shipped(), untraceable()]);
    expect(found.length, "a kind was dropped from the report").toBe(2);
    expect(found.map(f => [f.issue.number, f.kind])).toEqual([
      [1190, "LINK_LOST"],
      [1238, "NO_TRACE"],
    ]);
  });

  test("AC-1: the evidence names the pull request, so the remedy is one click", () => {
    const [f] = closedWithoutRecord([shipped({ mergedReferences: [1215, 1228] })]);
    expect(f.reason).toContain("#1215");
    expect(f.reason).toContain("#1228");
    expect(f.reason, "a reader cannot tell this from work nobody can find")
      .toContain("do not re-do the work");
  });

  test("AC-2: an UNMERGED pull request is not a ship record", () => {
    // The direction this is allowed to be wrong in. Counting an open or
    // abandoned PR would move a genuinely untraceable close into the bucket
    // nobody re-reads, which is the defect arriving from the other side.
    const node = {
      number: 7, title: "t", stateReason: "COMPLETED", closedAt: AFTER,
      labels: { nodes: [] },
      timelineItems: { nodes: [{ closer: null }] },
      [CROSS_REFERENCE_FIELD]: {
        nodes: [
          { source: { number: 101, merged: false } },
          { source: { number: 102, merged: true } },
          { source: {} }, // a cross-reference from an issue, not a PR
        ],
      },
    };
    expect(toClosedIssue(node).mergedReferences).toEqual([102]);
  });

  test("AC-2: the reader and the query name one field, declared once", () => {
    // #530's shape: a consumer reading a key no producer writes returns `[]`,
    // which is byte-identical to "no merged PR references this" — every
    // finding would silently become NO_TRACE and the split would read as
    // working. So the alias is a constant both sides use, and this asserts
    // the script interpolates it rather than spelling its own.
    const src = readFileSync(SCRIPT, "utf-8");
    expect(src, "the query does not ask for cross-references")
      .toContain("CROSS_REFERENCED_EVENT");
    expect(src, "the query spells the alias instead of using the constant")
      .toContain("${CROSS_REFERENCE_FIELD}: timelineItems");
    expect(src, "a literal spelling of the alias is a second declaring position")
      .not.toContain(CROSS_REFERENCE_FIELD);
    // And the closer selection is still its OWN `last: 1` on CLOSED_EVENT.
    // Folding both into one `itemTypes` would push the ClosedEvent off the
    // end of a chatty issue's window, and the classifier would start
    // manufacturing the findings it exists to classify.
    expect(src).toContain("timelineItems(last: 1, itemTypes: [CLOSED_EVENT])");
  });

  test("AC-3: the report leads with NO_TRACE and sections both kinds", () => {
    const out = report(closedWithoutRecord([shipped(), untraceable()]), 299);
    expect(out).toContain("NO_TRACE 1");
    expect(out).toContain("LINK_LOST 1");
    expect(out.indexOf(SECTION_FOR_KIND.NO_TRACE),
      "LINK_LOST is 83% of the volume; putting it first buries the signal")
      .toBeLessThan(out.indexOf(SECTION_FOR_KIND.LINK_LOST));
    expect(out).toContain("#1238");
    expect(out).toContain("#1190");
  });

  test("AC-3: the report reads `kind`, it does not re-derive one", () => {
    // Two deciders that agree are behaviourally one, and a mutation of either
    // leaves the other holding the case up. The input that separates them is
    // a finding whose `kind` and whose `mergedReferences` disagree: a report
    // that sections off the array puts this under LINK_LOST.
    const contradictory = {
      issue: issue({ number: 55, mergedReferences: [999] }),
      kind: "NO_TRACE" as const,
      reason: "planted",
    };
    const out = report([contradictory], 1);
    const noTrace = out.indexOf(SECTION_FOR_KIND.NO_TRACE);
    expect(noTrace, "the report re-derived the kind from mergedReferences")
      .toBeGreaterThanOrEqual(0);
    expect(out).not.toContain(SECTION_FOR_KIND.LINK_LOST);
  });

  test("AC-4: each kind has its own label, and all three labels differ", () => {
    // The split has to be queryable on the tracker, not only in a job log.
    // One label for both kinds leaves `label:closed-without-ship` 83% rows
    // nobody needs to act on, which is the defect one level down.
    expect(new Set([EXEMPT_LABEL, FINDING_LABEL, LINK_LOST_LABEL]).size).toBe(3);
    expect(LABEL_FOR_KIND.NO_TRACE).toBe(FINDING_LABEL);
    expect(LABEL_FOR_KIND.LINK_LOST).toBe(LINK_LOST_LABEL);
    expect(Object.keys(LABEL_FOR_KIND).sort()).toEqual([...KIND_ORDER].sort());
    expect(Object.keys(SECTION_FOR_KIND).sort()).toEqual([...KIND_ORDER].sort());
  });

  test("AC-4: the labeller looks the label up from the kind, it does not pick one", () => {
    // A source-text link, and said so plainly: nothing here runs `--apply`,
    // because that path needs a client. What it rules out is the mutation
    // that makes the map correct and the call site ignore it — the map and
    // the writer disagreeing is two deciders with the artefact in between.
    const src = readFileSync(SCRIPT, "utf-8");
    expect(src, "the apply path does not read the kind").toContain("LABEL_FOR_KIND[finding.kind]");
    expect(src, "a hardcoded label at the call site survives any change to the map")
      .not.toMatch(/addLabels\([^)]*\[\s*(FINDING_LABEL|LINK_LOST_LABEL)\s*\]/);
  });

  test("AC-4: EITHER finding label suppresses re-reporting", () => {
    // The audit must not read its own mark as new work. Adding a second
    // finding label without adding it here would report every LINK_LOST
    // issue every morning until somebody switched the job off.
    expect(closedWithoutRecord([shipped({ labels: [LINK_LOST_LABEL] })])).toEqual([]);
    expect(closedWithoutRecord([untraceable({ labels: [FINDING_LABEL] })])).toEqual([]);
    expect(closedWithoutRecord([shipped({ labels: [FINDING_LABEL] })])).toEqual([]);
  });

  test("AC-5: classification never reaches an exempt or pre-epoch close", () => {
    // The positive controls, restated against the new axis. A split that
    // started reporting the issues the old code exempted would be a bigger
    // regression than the one it fixes.
    expect(closedWithoutRecord([shipped({ closedBy: "pull request #1215" })])).toEqual([]);
    expect(closedWithoutRecord([shipped({ stateReason: NOT_PLANNED })])).toEqual([]);
    expect(closedWithoutRecord([shipped({ labels: [EXEMPT_LABEL] })])).toEqual([]);
    expect(closedWithoutRecord([shipped({ closedAt: BEFORE })])).toEqual([]);
  });

  test("AC-5: classifyClosure is total and agrees with what the list reports", () => {
    for (const probe of [shipped(), untraceable()]) {
      const direct = classifyClosure(probe);
      const [viaList] = closedWithoutRecord([probe]);
      expect(KIND_ORDER).toContain(direct.kind);
      expect(viaList.kind, "the list classified differently from the binding").toBe(direct.kind);
      expect(viaList.reason).toBe(direct.reason);
    }
  });
});

function mutantScript(): string {
  const src = readFileSync(SCRIPT, "utf-8");
  const DECL = "export const REFUSE_EXIT = 1;";
  const n = src.split(DECL).length - 1;
  if (n !== 1) throw new Error(`could not build the mutant: the exit constant appears ${n} times`);
  let out = src.replace(DECL, "export const REFUSE_EXIT = 0;");
  out = out.replace(/from "(\.\.?\/[^"]+)"/g,
    (_m, spec) => `from ${JSON.stringify(join(ROOT, "scripts", spec))}`);
  if (/from "\.\.?\//.test(out)) {
    throw new Error("could not build the mutant: a relative import survived rewriting");
  }
  const dir = mkdtempSync(join(tmpdir(), "rungate-closemut-"));
  scratch.push(dir);
  const path = join(dir, "audit.mutant.ts");
  writeFileSync(path, out);
  return path;
}

function fixtureFile(nodes: unknown[]): string {
  const dir = mkdtempSync(join(tmpdir(), "rungate-closefix-"));
  scratch.push(dir);
  const path = join(dir, "nodes.json");
  writeFileSync(path, JSON.stringify(nodes));
  return path;
}

const run = (script: string, args: string[]) => {
  const r = spawnSync("bun", [script, ...args], { encoding: "utf-8", timeout: 120_000 });
  return { code: r.status, out: (r.stdout ?? "") + (r.stderr ?? "") };
};

describe("#144 SC-836: the script runs, refuses through one exit, and writes nothing by default", () => {
  const BARE = {
    number: 23, title: "closed by a raw PATCH", stateReason: "COMPLETED",
    closedAt: "2099-01-01T00:00:00Z",
    labels: { nodes: [] }, timelineItems: { nodes: [{ closer: null }] },
  };
  const SHIPPED = {
    number: 24, title: "closed by a merged PR", stateReason: "COMPLETED",
    closedAt: "2099-01-01T00:00:00Z",
    labels: { nodes: [] },
    timelineItems: { nodes: [{ closer: { __typename: "PullRequest", number: 99 } }] },
  };

  // #1279: the same shape as BARE, except a merged PR names it.
  const LINK_LOST = {
    number: 25, title: "shipped, link lost", stateReason: "COMPLETED",
    closedAt: "2099-01-01T00:00:00Z",
    labels: { nodes: [] }, timelineItems: { nodes: [{ closer: null }] },
    [CROSS_REFERENCE_FIELD]: { nodes: [{ source: { number: 1215, merged: true } }] },
  };

  test("#1279: both kinds are reported, sectioned, and the run is still red", () => {
    const r = run(SCRIPT, ["--fixture", fixtureFile([BARE, LINK_LOST, SHIPPED])]);
    expect(r.out, "the untraceable close went missing").toContain("#23 closed by a raw PATCH");
    expect(r.out, "the lost-link close was silenced").toContain("#25 shipped, link lost");
    expect(r.out, "the evidence does not name the merge").toContain("#1215");
    expect(r.out).toContain("NO_TRACE 1");
    expect(r.out).toContain("LINK_LOST 1");
    expect(r.out, "the shipped issue was reported too").not.toContain("#24");
    expect(r.code, "findings left the scheduled job green").not.toBe(0);
    // The refusal line carries the split too, so a reader who sees only the
    // last line of a red job still knows how many rows need a human.
    expect(r.out).toContain("1 with no merged pull request referencing them at all");
  }, 180_000);

  test("a bare close is reported and the run is red", () => {
    const r = run(SCRIPT, ["--fixture", fixtureFile([BARE, SHIPPED])]);
    expect(r.out).toContain("#23 closed by a raw PATCH");
    expect(r.out, "the shipped issue was reported too").not.toContain("#24");
    expect(r.code, "findings left the scheduled job green").not.toBe(0);
  }, 180_000);

  test("a clean tracker exits 0 and says what it scanned", () => {
    const r = run(SCRIPT, ["--fixture", fixtureFile([SHIPPED])]);
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain("1 closed issues scanned, none");
  }, 180_000);

  test("it writes nothing without --apply", () => {
    // A scheduled job that labels by default is one bad predicate away from
    // editing the whole tracker. The read-only default is the safety.
    const r = run(SCRIPT, ["--fixture", fixtureFile([BARE])]);
    expect(r.out).toContain("read-only");
    expect(r.out).toContain("--apply");
  }, 180_000);

  const NEGATIVE: Array<[string, string[], string]> = [
    ["no repo and no fixture", [], "--repo owner/name is required"],
    ["an unreadable fixture", ["--fixture", "/nope/nope.json"], "could not read the fixture"],
    ["a limit out of range", ["--repo", "o/n", "--limit", "500"], "--limit must be an integer"],
  ];
  for (const [name, args, expected] of NEGATIVE) {
    test(`refuses ${name}, and the mutant does not`, () => {
      const real = run(SCRIPT, args);
      expect(real.code, `the real script allowed ${name}`).not.toBe(0);
      expect(real.out).toContain(expected);
      const mutant = run(mutantScript(), args);
      expect(mutant.code, "zeroing REFUSE_EXIT changed nothing — the refusal has another path")
        .toBe(0);
      expect(mutant.out).toContain(expected);
    }, 180_000);
  }

  test("the mutant builder aborts rather than passing quietly when its target moves", () => {
    const src = readFileSync(SCRIPT, "utf-8");
    expect(src.split("export const REFUSE_EXIT = 1;").length - 1).toBe(1);
    expect(/process\.exit\((?!REFUSE_EXIT)/.test(src),
      "a literal process.exit() would slip past the mutation").toBe(false);
  });
});

describe("#144 SC-835: the hook is reclassified, and the control is scheduled", () => {
  test("the hook's own source states that it is not an authorization boundary", () => {
    // The important half of the decision. As long as the hook is DESCRIBED as
    // a boundary, every security review is correct to keep finding bypasses,
    // and each round is cheap to generate and expensive to answer. AC-5 says
    // a new round against the parser means this reclassification did not
    // take — so the scope has to be where a reviewer reads it.
    // Exact case, deliberately. SC-835's generated conformity test does a
    // case-sensitive `contains`, and a laxer assertion here would go green
    // over a capitalisation that turns that one red — two checks of the same
    // fact disagreeing is worse than one.
    const src = readFileSync(HOOK, "utf-8");
    expect(src, "the hook does not say what it is not").toContain("not an authorization boundary");
    expect(src, "the hook does not say what it IS").toContain("speed bump");
  });

  test("the audit runs on a schedule, not when someone remembers", () => {
    const wf = readFileSync(WORKFLOW, "utf-8");
    // Anchored to the JOB KEY, not to the string anywhere. A bare
    // `toContain("audit-issue-closures")` is satisfied by the script's own
    // path on the run: line, so renaming the job scored 0 of 34 — the
    // detector was reading the wrong thing, which is this repo's own
    // recurring defect met one more time.
    expect(wf, "no job is named audit-issue-closures").toMatch(/^ {2}audit-issue-closures:$/m);
    expect(wf, "a control that only fires locally is the same fail-open as #140")
      .toMatch(/^\s*schedule:/m);
    expect(wf).toMatch(/cron:\s*"/);
    expect(wf, "the job does not run the audit").toContain("scripts/audit-issue-closures.ts");
  });

  test("the workflow can write issues and nothing else", () => {
    const wf = readFileSync(WORKFLOW, "utf-8");
    expect(wf).toMatch(/issues:\s*write/);
    expect(wf, "a token that can push is more than this job needs")
      .toMatch(/contents:\s*read/);
  });

  test("every action is pinned to a commit SHA", () => {
    const uses = readFileSync(WORKFLOW, "utf-8")
      .split("\n")
      .filter(l => /^\s*-?\s*uses:/.test(l));
    expect(uses.length).toBeGreaterThan(0);
    for (const line of uses) {
      const ref = line.split("uses:")[1].trim().split(/\s+#/)[0];
      expect(ref, `not pinned to a SHA: ${ref}`).toMatch(/@[0-9a-f]{40}$/);
    }
  });

  test("no workflow input reaches a shell as interpolated text", () => {
    const src = readFileSync(WORKFLOW, "utf-8")
      .split("\n")
      .filter(l => !/^\s*#/.test(l));
    const ENV_ASSIGNMENT = /^\s*[A-Za-z_][A-Za-z0-9_]*:\s*\$\{\{[^}]+\}\}\s*$/;
    for (const line of src.filter(l => l.includes("${{"))) {
      expect(ENV_ASSIGNMENT.test(line), `an expression reaches a shell: ${line.trim()}`).toBe(true);
    }
  });
});

/**
 * #1952 / SC-2751: a merged pull request whose closing reference names an
 * issue that is still open is reported naming both, so shipped work never
 * reads as outstanding.
 *
 * #1937 merged with `closingIssuesReferences` resolving to #1948 before and
 * after the merge, and #1948 stayed OPEN. Nobody can clear that state
 * correctly by hand (#925), so the audit has to say it exists.
 */
describe("#1952 / SC-2751: an open issue whose closer merged is reported, naming both", () => {
  const pull = (number: number, closes: { number: number; state: string }[], totalCount = closes.length) => ({
    number,
    closingIssuesReferences: { totalCount, nodes: closes },
  });

  test("SC-2751: the open issue and the merged pull request are both named", () => {
    const reading = openWithMergedCloser([
      toMergedCloser(pull(1937, [{ number: 1948, state: "OPEN" }])),
      toMergedCloser(pull(1940, [{ number: 1941, state: "CLOSED" }])),
    ]);
    expect(reading.open).toEqual([{ pull: 1937, issue: 1948 }]);
    expect(reading.unmeasured).toEqual([]);
    const text = openCloserReport(reading, 2);
    expect(text).toContain("#1948");
    expect(text).toContain("#1937");
  });

  test("a closed issue, or a pull request that closes nothing, is not a finding", () => {
    const reading = openWithMergedCloser([
      toMergedCloser(pull(10, [{ number: 11, state: "CLOSED" }])),
      toMergedCloser(pull(12, [])),
    ]);
    expect(reading.open).toEqual([]);
    expect(openCloserReport(reading, 2)).toContain("none");
  });

  test("a truncated closing list is UNMEASURED, never read as nothing open", () => {
    // 51 references, 50 returned: the 51st may be the open one.
    const reading = openWithMergedCloser([toMergedCloser(pull(20, [{ number: 21, state: "CLOSED" }], 51))]);
    expect(reading.open).toEqual([]);
    expect(reading.unmeasured).toEqual([20]);
    expect(openCloserReport(reading, 1)).toContain("UNMEASURED");
  });

  test("a node with no closing-reference field is UNMEASURED, not an empty list", () => {
    const reading = openWithMergedCloser([toMergedCloser({ number: 30 })]);
    expect(reading.unmeasured).toEqual([30]);
  });

  test("the script reports it and goes red, and only through REFUSE_EXIT", () => {
    const issues = fixtureFile([]);
    const pulls = fixtureFile([pull(1937, [{ number: 1948, state: "OPEN" }])]);
    const real = run(SCRIPT, ["--fixture", issues, "--pulls-fixture", pulls]);
    expect(real.code, real.out).not.toBe(0);
    expect(real.out).toContain("#1948 is OPEN, but #1937 merged closing it");
    const mutant = run(mutantScript(), ["--fixture", issues, "--pulls-fixture", pulls]);
    expect(mutant.code, "zeroing REFUSE_EXIT changed nothing — the refusal has another path").toBe(0);
    expect(mutant.out).toContain("#1948 is OPEN, but #1937 merged closing it");
  });

  test("a clean pulls reading leaves an otherwise clean run green", () => {
    const pulls = fixtureFile([pull(10, [{ number: 11, state: "CLOSED" }])]);
    const r = run(SCRIPT, ["--fixture", fixtureFile([]), "--pulls-fixture", pulls]);
    expect(r.code, r.out).toBe(0);
  });
});

describe("#1952 review round 1: no false clean, and no other repository's issues", () => {
  test("a closing reference into another repository is not this tracker's issue", () => {
    const node = {
      number: 50,
      closingIssuesReferences: {
        totalCount: 2,
        nodes: [
          { number: 42, state: "OPEN", repository: { name: "other-repo", owner: { login: "otherorg" } } },
          { number: 43, state: "CLOSED", repository: { name: "n", owner: { login: "o" } } },
        ],
      },
    };
    const reading = openWithMergedCloser([toMergedCloser(node, "o/n")]);
    expect(reading.open, "otherorg/other-repo#42 was reported against this tracker").toEqual([]);
    expect(reading.unmeasured, "a filtered reference read as a truncated list").toEqual([]);
    // Without the repository to compare, nothing is dropped.
    expect(openWithMergedCloser([toMergedCloser(node)]).open).toEqual([{ pull: 50, issue: 42 }]);
  });

  test("a response with no pull request list is no reading, not an empty one", () => {
    expect(mergedPullNodes({ repository: null })).toBeNull();
    expect(mergedPullNodes({ repository: { pullRequests: null } })).toBeNull();
    expect(mergedPullNodes(undefined)).toBeNull();
    expect(mergedPullNodes({ repository: { pullRequests: { nodes: [] } } })).toEqual([]);
  });

  test("the script drops another repository's open issue when --repo names this one", () => {
    const pulls = fixtureFile([{
      number: 50,
      closingIssuesReferences: { totalCount: 1, nodes: [{ number: 42, state: "OPEN", repository: { name: "x", owner: { login: "y" } } }] },
    }]);
    const r = run(SCRIPT, ["--fixture", fixtureFile([]), "--pulls-fixture", pulls, "--repo", "o/n"]);
    expect(r.code, r.out).toBe(0);
    expect(r.out).not.toContain("#42 is OPEN");
  });
});

/**
 * #5426 (P-055): the tests run with no real token and a fake API, so nothing
 * reaches GitHub. A run marked as a sandbox (`bun test` sets NODE_ENV=test)
 * refuses before any client exists unless a token is set and the API base is a
 * loopback fake.
 */
function sandboxEnv(over: Record<string, string | undefined>): Record<string, string> {
  const env: Record<string, string | undefined> = { ...process.env, NODE_ENV: "test" };
  delete env.GITHUB_TOKEN;
  delete env.GH_TOKEN;
  delete env.GITHUB_API_URL;
  delete env.RUNGATE_AUDIT_SANDBOX;
  Object.assign(env, over);
  return Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined)) as Record<string, string>;
}

const runIn = (script: string, args: string[], env: Record<string, string>) => {
  const r = spawnSync("bun", [script, ...args], { encoding: "utf-8", timeout: 120_000, env });
  return { code: r.status, out: (r.stdout ?? "") + (r.stderr ?? "") };
};

describe("#5426 P-055: a sandbox run never calls a real API host", () => {
  const LIVE = ["--repo", "o/n", "--apply", "--reopen"];
  const REAL = [
    ["no token, a loopback base", { GITHUB_API_URL: "http://127.0.0.1:9" }, "GITHUB_TOKEN unset"],
    ["a token, no base URL", { GITHUB_TOKEN: "fake" }, "no GITHUB_API_URL"],
    ["a token, the real API host", { GITHUB_TOKEN: "fake", GITHUB_API_URL: "https://api.github.com" }, "api.github.com"],
    ["a token, a look-alike host", { GITHUB_TOKEN: "fake", GITHUB_API_URL: "http://127.0.0.1.evil.com" }, "127.0.0.1.evil.com"],
  ] as const;
  for (const [name, over, why] of REAL) {
    test(`refuses ${name}`, () => {
      const r = runIn(SCRIPT, LIVE, sandboxEnv(over));
      expect(r.code).not.toBe(0);
      expect(r.out, "refused for another reason").toContain(why);
      expect(r.out).toContain("AUDIT REFUSED: sandbox run");
    }, 180_000);
  }

  test("a token and a loopback base pass the guard (the call then fails on the closed port, not on the guard)", () => {
    const r = runIn(SCRIPT, LIVE, sandboxEnv({ GITHUB_TOKEN: "fake", GITHUB_API_URL: "http://127.0.0.1:9" }));
    expect(r.out).not.toContain("sandbox run");
    expect(r.out).toContain("could not read closed issues");
  }, 180_000);

  test("outside a sandbox the guard is silent (the workflow sets neither marker)", () => {
    expect(sandboxRefusal({})).toBeNull();
    expect(sandboxRefusal({ NODE_ENV: "test" })).not.toBeNull();
    expect(sandboxRefusal({ RUNGATE_AUDIT_SANDBOX: "1" })).not.toBeNull();
  });

  test("a one-issue run with no token is refused too (the --issue client is guarded)", () => {
    const r = runIn(SCRIPT, [...LIVE, "--issue", "24"], sandboxEnv({ GITHUB_API_URL: "http://127.0.0.1:9" }));
    expect(r.code).not.toBe(0);
    expect(r.out).toContain("AUDIT REFUSED: sandbox run with GITHUB_TOKEN unset");
  }, 180_000);

  test("a worker's --apply by hand (no sandbox marker, not in Actions) is refused", () => {
    expect(sandboxRefusal({ GITHUB_TOKEN: "t" }, true), "--apply outside Actions was allowed").not.toBeNull();
    expect(sandboxRefusal({ GITHUB_TOKEN: "t", GITHUB_ACTIONS: "true" }, true), "the workflow was refused").toBeNull();
    expect(sandboxRefusal({ GITHUB_TOKEN: "t" }, false), "a read-only run was refused").toBeNull();
    const env = sandboxEnv({ GITHUB_TOKEN: "t", NODE_ENV: undefined });
    delete env.NODE_ENV;
    delete env.GITHUB_ACTIONS;
    const r = runIn(SCRIPT, LIVE, env);
    expect(r.code).not.toBe(0);
    expect(r.out).toContain("AUDIT REFUSED: sandbox run with no GITHUB_API_URL");
  }, 180_000);

  test("every client the script makes goes through the guard", () => {
    const src = readFileSync(SCRIPT, "utf-8");
    expect(src.match(/createGitHubClient\(\)/g)?.length, "a second client bypasses the guard").toBe(1);
    expect(src).toContain("sandboxRefusal(process.env, flag(\"apply\"))");
  });
});

/**
 * #5426: `--issue N` audits one issue, for the `issues: closed` trigger.
 * Each row runs the real script against a loopback fake API (the P-055 guard
 * above forbids anything else) and reads what the fake was asked to write.
 */
interface FakeNode {
  number: number;
  state?: string;
  labels?: string[];
  closer?: { __typename: string; number: number } | null;
  /** The window says it is cut short but hands out no cursor to page it with. */
  refsCut?: boolean;
  /** Every cross-reference, oldest first; the fake serves only the newest 100 in the first reading. */
  refs?: { number: number; merged?: boolean; repo?: string }[];
}
const FIRST_LABELS = 30;
const REF_WINDOW = 100;
const refNode = (r: NonNullable<FakeNode["refs"]>[number]) => ({
  source: { number: r.number, merged: r.merged ?? true, repository: { nameWithOwner: r.repo ?? "o/n" } },
});
/**
 * The first reading, as the real API windows it: the first 30 labels, the last
 * 100 cross-references. A cursor is an index into the full list.
 */
const nodeFor = (n: FakeNode) => {
  const labels = n.labels ?? [];
  const refs = n.refs ?? [];
  const from = Math.max(0, refs.length - REF_WINDOW);
  return {
    number: n.number,
    title: `issue ${n.number}`,
    state: n.state ?? "CLOSED",
    stateReason: "COMPLETED",
    closedAt: "2099-01-01T00:00:00Z",
    labels: {
      pageInfo: { hasNextPage: labels.length > FIRST_LABELS, endCursor: String(FIRST_LABELS) },
      nodes: labels.slice(0, FIRST_LABELS).map(name => ({ name })),
    },
    timelineItems: { nodes: [{ closer: n.closer ?? null }] },
    [CROSS_REFERENCE_FIELD]: {
      pageInfo: n.refsCut === true
        ? { hasNextPage: true, endCursor: null }
        : { hasNextPage: from > 0, endCursor: String(from) },
      nodes: refs.slice(from).map(refNode),
    },
  };
};
/** A later page: 100 labels after the cursor, or the 100 cross-references before it. */
function pageFor(n: FakeNode, v: { labelsAfter?: string; refsBefore?: string }) {
  if (v.labelsAfter !== undefined) {
    const labels = n.labels ?? [];
    const at = Number(v.labelsAfter);
    return {
      labels: {
        pageInfo: { hasNextPage: labels.length > at + 100, endCursor: String(at + 100) },
        nodes: labels.filter((_, i) => i >= at && i < at + 100).map(name => ({ name })),
      },
    };
  }
  const refs = n.refs ?? [];
  const end = Number(v.refsBefore);
  const from = Math.max(0, end - REF_WINDOW);
  return {
    [CROSS_REFERENCE_FIELD]: {
      pageInfo: { hasNextPage: from > 0, endCursor: String(from) },
      nodes: refs.slice(from, end).map(refNode),
    },
  };
}

async function withFake<T>(
  issues: FakeNode[],
  opts: { failLabels?: boolean; failPaging?: boolean },
  body: (env: Record<string, string>, writes: string[]) => Promise<T>,
): Promise<T> {
  const writes: string[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const path = new URL(req.url).pathname;
      if (path.endsWith("/graphql")) {
        const { variables } = (await req.json()) as {
          variables: { number?: number; labelsAfter?: string; refsBefore?: string };
        };
        if (variables.labelsAfter !== undefined || variables.refsBefore !== undefined) {
          // A paging read: one issue's next window, by cursor.
          if (opts.failPaging) return new Response("{}", { status: 502 });
          const one = issues.find(i => i.number === variables.number);
          return Response.json({ data: { repository: { issue: one ? pageFor(one, variables) : null } } });
        }
        const all = issues.map(nodeFor);
        // A script that ignored --issue would find every issue in the list.
        return Response.json({
          data: {
            repository: {
              issue: all.find(i => i.number === variables.number) ?? null,
              issues: { nodes: all },
              pullRequests: { nodes: [] },
            },
          },
        });
      }
      const body = req.method === "GET" ? "" : await req.text();
      writes.push(`${req.method} ${path} ${body}`);
      if (opts.failLabels && path.endsWith("/labels")) return new Response("{}", { status: 500 });
      return Response.json(path.endsWith("/labels") ? [] : {});
    },
  });
  try {
    return await body(
      sandboxEnv({ GITHUB_TOKEN: "fake", GITHUB_API_URL: `http://127.0.0.1:${server.port}` }),
      writes,
    );
  } finally {
    server.stop(true);
  }
}

async function runAsync(script: string, args: string[], env: Record<string, string>) {
  const p = Bun.spawn(["bun", script, ...args], { env, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { code, out: out + err };
}

const ONE = ["--repo", "o/n", "--apply", "--reopen"];
const ISSUES: FakeNode[] = [
  { number: 23, labels: ["p1-ship-next"] },
  { number: 24, labels: [] },
  { number: 25, closer: { __typename: "PullRequest", number: 99 } },
  { number: 26, state: "OPEN", labels: ["p1-ship-next"] },
];
const writesTo = (writes: string[], n: number) => writes.filter(w => w.includes(`/issues/${n}`));

describe("#5426: --issue N audits one closed issue and acts on it", () => {
  test("a protected close with no record is labelled and reopened", async () => {
    await withFake(ISSUES, {}, async (env, writes) => {
      const r = await runAsync(SCRIPT, [...ONE, "--issue", "23"], env);
      expect(r.code, r.out).toBe(0);
      expect(writes.some(w => w.startsWith("POST /repos/o/n/issues/23/labels") && w.includes(FINDING_LABEL)), writes.join("\n")).toBe(true);
      expect(writes.some(w => w.startsWith("PATCH /repos/o/n/issues/23") && w.includes('"state":"open"')), writes.join("\n")).toBe(true);
    });
  }, 180_000);

  test("a re-close of an already-labelled protected issue is reopened again", async () => {
    await withFake([{ number: 23, labels: ["p1-ship-next", FINDING_LABEL] }], {}, async (env, writes) => {
      const r = await runAsync(SCRIPT, [...ONE, "--issue", "23"], env);
      expect(r.code, r.out).toBe(0);
      expect(writes.some(w => w.startsWith("PATCH /repos/o/n/issues/23") && w.includes('"state":"open"')), writes.join("\n")).toBe(true);
    });
    expect(closedWithoutRecord([issue({ labels: [FINDING_LABEL] })], undefined, true).length).toBe(1);
  }, 180_000);

  test("a cut-short cross-reference window that cannot be paged never reopens (#5433: it refuses UNMEASURED)", async () => {
    await withFake([{ number: 23, labels: ["p1-ship-next"], refsCut: true }], {}, async (env, writes) => {
      const r = await runAsync(SCRIPT, [...ONE, "--issue", "23"], env);
      expect(r.code, r.out).not.toBe(0);
      expect(r.out).toContain("UNMEASURED");
      expect(writes.filter(w => w.startsWith("PATCH")), "reopened on a reading that may hide the shipping PR").toEqual([]);
    });
  }, 180_000);

  test("an unprotected close with no record is labelled and stays closed", async () => {
    await withFake(ISSUES, {}, async (env, writes) => {
      const r = await runAsync(SCRIPT, [...ONE, "--issue", "24"], env);
      expect(r.code, r.out).toBe(0);
      expect(writes.some(w => w.startsWith("POST /repos/o/n/issues/24/labels") && w.includes(FINDING_LABEL)), writes.join("\n")).toBe(true);
      expect(writes.filter(w => w.startsWith("PATCH")), "an unprotected issue was reopened").toEqual([]);
    });
  }, 180_000);

  test("a close with a ship record is untouched", async () => {
    await withFake(ISSUES, {}, async (env, writes) => {
      const r = await runAsync(SCRIPT, [...ONE, "--issue", "25"], env);
      expect(r.code, r.out).toBe(0);
      expect(writes).toEqual([]);
    });
  }, 180_000);

  test("an issue that is not closed is untouched", async () => {
    await withFake(ISSUES, {}, async (env, writes) => {
      const r = await runAsync(SCRIPT, [...ONE, "--issue", "26"], env);
      expect(r.code, r.out).toBe(0);
      expect(r.out).toContain("not closed");
      expect(writes).toEqual([]);
    });
  }, 180_000);

  test("--issue N touches no other issue", async () => {
    await withFake(ISSUES, {}, async (env, writes) => {
      await runAsync(SCRIPT, [...ONE, "--issue", "24"], env);
      expect(writes.length, "nothing was written").toBeGreaterThan(0);
      for (const n of [23, 25, 26]) expect(writesTo(writes, n), `#${n} was written`).toEqual([]);
    });
  }, 180_000);

  test("a failed label call exits non-zero through the refusal exit", async () => {
    await withFake(ISSUES, { failLabels: true }, async (env, writes) => {
      const r = await runAsync(SCRIPT, [...ONE, "--issue", "24"], env);
      expect(r.code, "a failed label call left the job green").not.toBe(0);
      expect(r.out).toContain("AUDIT REFUSED");
      expect(r.out).toContain("could not label");
      const mutant = await runAsync(mutantScript(), [...ONE, "--issue", "24"], env);
      expect(mutant.code, "the label failure has another exit path").toBe(0);
    });
  }, 180_000);

  test("a read-only --issue run still goes red on a finding and writes nothing", async () => {
    await withFake(ISSUES, {}, async (env, writes) => {
      const r = await runAsync(SCRIPT, ["--repo", "o/n", "--issue", "24"], env);
      expect(r.code).not.toBe(0);
      expect(writes).toEqual([]);
    });
  }, 180_000);

  test("--issue wants a positive integer", () => {
    const r = runIn(SCRIPT, ["--repo", "o/n", "--issue", "abc"], sandboxEnv({}));
    expect(r.code).not.toBe(0);
    expect(r.out).toContain("--issue must be a positive integer");
  }, 180_000);

  test("mutant: widening shouldReopen past PROTECTED_LABELS reopens the unprotected issue", async () => {
    const WIDE = "return finding.issue.labels.some(l => PROTECTED_LABELS.includes(l));";
    const lib = readFileSync(join(ROOT, "lib", "issue-closure-audit.ts"), "utf-8");
    expect(lib.split(WIDE).length - 1, "the mutant target moved").toBe(1);
    const dir = mkdtempSync(join(tmpdir(), "rungate-closewide-"));
    scratch.push(dir);
    writeFileSync(
      join(dir, "lib.ts"),
      lib
        .replace(WIDE, "return true;")
        .replace(/from "\.\/github"/, `from ${JSON.stringify(join(ROOT, "lib", "github"))}`),
    );
    const src = readFileSync(SCRIPT, "utf-8")
      .replace(/from "\.\.\/lib\/issue-closure-audit"/, `from ${JSON.stringify(join(dir, "lib.ts"))}`)
      .replace(/from "\.\.\/lib\/graphql-cursor"/, `from ${JSON.stringify(join(ROOT, "lib", "graphql-cursor"))}`)
      .replace(/from "\.\.\/lib\/github"/, `from ${JSON.stringify(join(ROOT, "lib", "github"))}`);
    expect(src, "a relative import survived").not.toMatch(/from "\.\.?\//);
    writeFileSync(join(dir, "audit.ts"), src);
    await withFake(ISSUES, {}, async (env, writes) => {
      const real = await runAsync(SCRIPT, [...ONE, "--issue", "24"], env);
      expect(real.code, real.out).toBe(0);
      expect(writes.filter(w => w.startsWith("PATCH"))).toEqual([]);
      const mutant = await runAsync(join(dir, "audit.ts"), [...ONE, "--issue", "24"], env);
      expect(mutant.code, mutant.out).toBe(0);
      expect(writes.filter(w => w.startsWith("PATCH")).length, "the widened rule reopened nothing").toBe(1);
    });
  }, 180_000);

  test("the workflow runs on issues: closed, and passes the number through env", () => {
    const wf = readFileSync(WORKFLOW, "utf-8");
    expect(wf).toMatch(/^ {2}issues:\s*\n\s+types:\s*\[closed\]/m);
    expect(wf).toMatch(/ISSUE_NUMBER:\s*\$\{\{\s*github\.event\.issue\.number\s*\}\}/);
    expect(wf).toContain("--issue");
    expect(wf, "the closed event must apply and reopen").toContain("--apply --reopen");
    expect(wf, "the label is created if absent").toMatch(/gh label create closed-without-ship/);
  });
});

/**
 * #5433: the two windows `ISSUE_FIELDS` opens (the newest 100 cross-references,
 * the first 30 labels) are paged to the end, on the sweep and on `--issue`, or
 * the run goes red UNMEASURED. A cut-short list is never read as complete.
 */
describe("#5433: a cut-short window is paged to the end, never read as complete", () => {
  const PATHS: [string, string[]][] = [
    ["--issue", ["--issue", "30"]],
    ["sweep", []],
  ];
  const many = (n: number, at: number, hit: string, filler = "bug"): string[] =>
    Array.from({ length: n }, (_, i) => (i === at ? hit : `${filler}-${i}`));
  const wrote = (writes: string[], needle: string) => writes.some(w => w.includes(needle));

  for (const [path, extra] of PATHS) {
    test(`${path}: a merged PR older than the newest 100 cross-references is a ship record`, async () => {
      // 250 mentions, the merged one the OLDEST: two follow-up pages away.
      const refs = Array.from({ length: 250 }, (_, i) => ({ number: 1000 + i, merged: i === 0 }));
      await withFake([{ number: 30, refs }], {}, async (env, writes) => {
        await runAsync(SCRIPT, [...ONE, ...extra], env);
        expect(wrote(writes, LINK_LOST_LABEL), `LINK_LOST not written:\n${writes.join("\n")}`).toBe(true);
        expect(wrote(writes, FINDING_LABEL), "read as NO_TRACE: the window was taken for the whole list").toBe(false);
      });
    }, 180_000);

    test(`${path}: an exempt label past the 30th (and past the 130th) is read`, async () => {
      for (const at of [30, 130]) {
        await withFake([{ number: 30, labels: many(at + 1, at, EXEMPT_LABEL) }], {}, async (env, writes) => {
          const r = await runAsync(SCRIPT, [...ONE, ...extra], env);
          expect(r.code, `label at ${at}: ${r.out}`).toBe(0);
          expect(writes, `label at ${at}: an exempt hand close was written to`).toEqual([]);
        });
      }
    }, 180_000);

    test(`${path}: a protected label past the 30th still reopens`, async () => {
      await withFake([{ number: 30, labels: many(31, 30, "p1-ship-next") }], {}, async (env, writes) => {
        await runAsync(SCRIPT, [...ONE, ...extra], env);
        expect(writes.some(w => w.startsWith("PATCH /repos/o/n/issues/30") && w.includes('"state":"open"')), writes.join("\n")).toBe(true);
      });
    }, 180_000);

    test(`${path}: a merged PR from another repository is no ship record`, async () => {
      await withFake([{ number: 30, refs: [{ number: 7, repo: "other/x" }] }], {}, async (env, writes) => {
        await runAsync(SCRIPT, [...ONE, ...extra], env);
        expect(wrote(writes, FINDING_LABEL), writes.join("\n")).toBe(true);
        expect(wrote(writes, LINK_LOST_LABEL), "a cross-repo mention read as LINK_LOST").toBe(false);
      });
    }, 180_000);

    test(`${path}: a window that cannot be paged is UNMEASURED, and nothing is written`, async () => {
      await withFake([{ number: 30, labels: ["p1-ship-next"], refsCut: true }], {}, async (env, writes) => {
        const r = await runAsync(SCRIPT, [...ONE, ...extra], env);
        expect(r.code, r.out).not.toBe(0);
        expect(r.out).toContain("AUDIT REFUSED");
        expect(r.out).toContain("UNMEASURED");
        expect(writes, "acted on a reading known to be cut short").toEqual([]);
      });
    }, 180_000);

    test(`${path}: a failed labels page is a refusal too, never an exemption read as absent`, async () => {
      await withFake([{ number: 30, labels: many(31, 30, EXEMPT_LABEL) }], { failPaging: true }, async (env, writes) => {
        const r = await runAsync(SCRIPT, [...ONE, ...extra], env);
        expect(r.code, r.out).not.toBe(0);
        expect(r.out).toContain("AUDIT REFUSED");
        expect(writes).toEqual([]);
      });
    }, 180_000);

    test(`${path}: a failed paging read is a refusal, not a clean reading`, async () => {
      const refs = Array.from({ length: 101 }, (_, i) => ({ number: 1000 + i, merged: i === 0 }));
      await withFake([{ number: 30, refs }], { failPaging: true }, async (env, writes) => {
        const r = await runAsync(SCRIPT, [...ONE, ...extra], env);
        expect(r.code, r.out).not.toBe(0);
        expect(r.out).toContain("AUDIT REFUSED");
        expect(writes).toEqual([]);
      });
    }, 180_000);
  }

  test("toClosedIssue drops a merged pull request from another repository, and keeps one with no repository", () => {
    const node = (source: object) => ({ number: 1, [CROSS_REFERENCE_FIELD]: { nodes: [{ source }] } });
    expect(toClosedIssue(node({ number: 5, merged: true, repository: { nameWithOwner: "other/x" } }), "o/n").mergedReferences).toEqual([]);
    expect(toClosedIssue(node({ number: 5, merged: true, repository: { nameWithOwner: "O/N" } }), "o/n").mergedReferences).toEqual([5]);
    expect(toClosedIssue(node({ number: 5, merged: true }), "o/n").mergedReferences).toEqual([5]);
    expect(toClosedIssue(node({ number: 5, merged: true, repository: { nameWithOwner: "other/x" } })).mergedReferences).toEqual([5]);
  });
});
