/**
 * #1225 — the finding-outcome taxonomy, and the comparison a filter has to pass.
 *
 * The control next door (#1169) answers "did the reviewer find the bug". This
 * one answers the other half: "of the findings it wrote, how many were worth
 * writing". Recall alone cannot separate a filter that drops a third of the
 * noise from one that drops a third of the real bugs, and two filters are being
 * built against exactly that blind spot right now.
 *
 * Every case here either asserts a mutant is red or names the input that
 * separates pass from fail. The two that matter most:
 *
 * - the pre-filing citation filter, because dropping it relabels 28 real rows
 *   in this repo's history (`fix(#547)` commits from three weeks before #547
 *   existed are SC ids, not citations);
 * - `compareReviewOutcomes`, because an instrument that reports REGRESSION when
 *   the true-finding count falls is the only thing standing between a noise
 *   metric and a tool for suppressing true findings.
 */
import { describe, expect, test } from "bun:test";
import { spawnSync } from "child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import {
  MERGED_THREADS_QUERY,
  authorshipBlock,
  buildCorpus,
  graftedRoots,
  threadCorpus,
} from "../evals/ai-review-control/outcomes-run";
import {
  REVIEW_OUTCOME_PLANTS,
  compareReviewOutcomes,
  findingFromThread,
  readFindingOutcomes,
  readThreadOutcomes,
  summariseFindingOutcomes,
  verifyOutcomePlants,
  type FindingOutcome,
  type FindingThread,
  type ReviewFinding,
} from "../evals/ai-review-control/outcomes";
import { readReviewAgentLogins } from "../lib/config-readers";
import { threadBody } from "../lib/scaffold/ai-review-findings";

/** 2026-10-01T00:00:00Z, so every relative time below reads at a glance. */
const T = 1759276800;
const DAY = 86400;

function finding(over: Partial<ReviewFinding> & { id: string }): ReviewFinding {
  return {
    filedAt: T,
    closed: true,
    citations: [],
    closedInFavourOf: [],
    declared: null,
    ...over,
  };
}

/** A citation dated after its finding that changed something: the FIXED shape. */
function cite(at: number, filesChanged = 3) {
  return { sha: "a".repeat(40), at, filesChanged };
}

function outcomes(findings: ReviewFinding[], shipped: string[] = []): Map<string, FindingOutcome> {
  const readings = readFindingOutcomes(findings, new Set(shipped));
  return new Map(readings.map(r => [r.id, r.outcome]));
}

describe("#1225: FIXED is derived from the diff, and from nothing else", () => {
  test("a citing commit dated after the filing that changed files is FIXED", () => {
    const f = finding({ id: "1", citations: [cite(T + DAY)] });
    expect(outcomes([f]).get("1")).toBe("FIXED");
  });

  test("a citation dated BEFORE the filing is dropped, and the finding is not FIXED", () => {
    // The real shape: `fix(#547): verify gate regression fix` is dated
    // 2026-09-27 and issue #547 was filed 2026-10-17. The 547 is an SC id.
    // A commit cannot cite an issue that does not exist yet.
    const f = finding({ id: "547", citations: [cite(T - 20 * DAY)] });
    const [reading] = readFindingOutcomes([f], new Set());

    expect(reading.outcome).toBe("NO_ACTION");
    expect(reading.citations).toEqual([]);
    expect(reading.dropped.map(d => d.reason)).toEqual(["PREDATES_FILING"]);
  });

  test("the cheapest wrong fix — keeping pre-filing citations — flips that row to FIXED", () => {
    // Applying the wrong fix and measuring it. If the row were FIXED either
    // way the filter would be untested, so the separating input is stated and
    // read here rather than asserted in prose: the SAME finding, with its one
    // citation moved to after the filing, is FIXED.
    const kept = finding({ id: "547", citations: [cite(T + DAY)] });
    expect(outcomes([kept]).get("547")).toBe("FIXED");
  });

  test("a citation that changed no file is dropped — a merge of nothing is not a fix", () => {
    const f = finding({ id: "2", citations: [cite(T + DAY, 0)] });
    const [reading] = readFindingOutcomes([f], new Set());

    expect(reading.outcome).toBe("NO_ACTION");
    expect(reading.dropped.map(d => d.reason)).toEqual(["CHANGED_NOTHING"]);
  });

  test("an open finding has no outcome at all, rather than counting as noise", () => {
    expect(outcomes([finding({ id: "3", closed: false })]).get("3")).toBe("OPEN");
  });
});

describe("#1225: SUPERSEDED follows the chain, because duplicates are filed in chains", () => {
  test("a finding closed in favour of a FIXED one is SUPERSEDED", () => {
    const fixed = finding({ id: "10", citations: [cite(T + DAY)] });
    const dup = finding({ id: "11", closedInFavourOf: ["10"] });
    expect(outcomes([fixed, dup]).get("11")).toBe("SUPERSEDED");
  });

  test("a duplicate OF a duplicate is SUPERSEDED, and the chain is recorded", () => {
    // The case that caught the first version of this module. #547 names #530,
    // and #530 is itself a duplicate; a non-transitive walk scored both as
    // NO_ACTION and overstated the noise bucket by 26 rows out of 98. A noise
    // metric biased upward is the one that gets used to suppress.
    const fixed = finding({ id: "20", citations: [cite(T + DAY)] });
    const mid = finding({ id: "21", closedInFavourOf: ["20"] });
    const outer = finding({ id: "22", closedInFavourOf: ["21"] });

    const readings = readFindingOutcomes([fixed, mid, outer], new Set());
    const walked = readings.find(r => r.id === "22");

    expect(walked?.outcome).toBe("SUPERSEDED");
    expect(walked?.supersedeChain).toEqual(["21", "20"]);
  });

  test("a chain ending in NO_ACTION stays NO_ACTION — superseding nothing is not an answer", () => {
    const dead = finding({ id: "30" });
    const pointer = finding({ id: "31", closedInFavourOf: ["30"] });
    expect(outcomes([dead, pointer]).get("31")).toBe("NO_ACTION");
  });

  test("a reference to a merged pull request terminates the chain as SUPERSEDED", () => {
    // #473's close names #483, which is a PR and never appears in the issue
    // corpus. Without the shipped set it reads as a dangling reference.
    const dup = finding({ id: "473", closedInFavourOf: ["483"] });
    expect(outcomes([dup], ["483"]).get("473")).toBe("SUPERSEDED");
  });

  test("a reference cycle terminates instead of hanging, and is not SUPERSEDED", () => {
    const a = finding({ id: "40", closedInFavourOf: ["41"] });
    const b = finding({ id: "41", closedInFavourOf: ["40"] });
    expect(outcomes([a, b])).toEqual(new Map([["40", "NO_ACTION"], ["41", "NO_ACTION"]]));
  });
});

describe("#1225: the three verbal categories are UNMEASURED, not guessed", () => {
  test("NO_ACTION is the union of wrong, intentional and didn't-matter — never one of them", () => {
    // Nothing in the close path records which. Routing the whole bucket into
    // any single category would be a number with no evidence under it, and
    // three real categories beat four where one is a guess.
    const readings = readFindingOutcomes([finding({ id: "50" })], new Set());
    expect(readings[0].outcome).toBe("NO_ACTION");
    expect(readings[0].detail.join(" ")).toContain("wrong, intentional or didn't-matter");
  });

  test("a declared disposition is honoured, because that is the responder answering", () => {
    const f = finding({ id: "51", declared: "intentional" });
    expect(outcomes([f]).get("51")).toBe("INTENTIONAL");
  });

  test("a disposition that contradicts a fix commit is UNMEASURED, not a tiebreak", () => {
    // "the behaviour is intentional" and "here is the commit that changed it"
    // are both evidence and they disagree. Picking one silently is how a
    // contradiction becomes a clean number.
    const f = finding({ id: "52", declared: "wrong", citations: [cite(T + DAY)] });
    const [reading] = readFindingOutcomes([f], new Set());

    expect(reading.outcome).toBe("UNMEASURED");
    expect(reading.detail.join(" ")).toContain("contradicts");
  });

  test("the noise rate is withheld, not zero, while nothing declares a disposition", () => {
    const run = summariseFindingOutcomes(
      readFindingOutcomes([finding({ id: "60", citations: [cite(T + DAY)] }), finding({ id: "61" })], new Set()),
      "test corpus",
    );
    expect(run.declaredCoverage).toBe(0);
    expect(run.noiseRate).toBeNull();
  });

  test("once dispositions exist the rate is a number, so the null is a reading and not a stub", () => {
    const run = summariseFindingOutcomes(
      readFindingOutcomes(
        [finding({ id: "70", citations: [cite(T + DAY)] }), finding({ id: "71", declared: "wrong" })],
        new Set(),
      ),
      "test corpus",
    );
    expect(run.declaredCoverage).toBe(1);
    expect(run.noiseRate).toBe(0.5);
  });
});

describe("#1225: every number names the population it came from", () => {
  test("the summary carries the population size and the filter, not just the counts", () => {
    const run = summariseFindingOutcomes(
      readFindingOutcomes([finding({ id: "80", citations: [cite(T + DAY)] })], new Set()),
      "566 closed issues in hornjason/pai-harness",
    );
    expect(run.population).toBe(1);
    expect(run.filter).toBe("566 closed issues in hornjason/pai-harness");
    expect(run.citationFilter).toContain("PREDATES_FILING");
  });

  test("dropped citations are reported rather than silently applied", () => {
    const run = summariseFindingOutcomes(
      readFindingOutcomes(
        [finding({ id: "90", citations: [cite(T - DAY), cite(T + DAY, 0)] })],
        new Set(),
      ),
      "test corpus",
    );
    expect(run.droppedCitations).toBe(2);
  });

  test("an empty run is not a pass — zero failures over zero findings is vacuous", () => {
    const run = summariseFindingOutcomes([], "test corpus");
    expect(run.usable).toBe(false);
    expect(run.detail.join(" ")).toContain("measured nothing");
  });

  test("a run with no closed finding is not usable either", () => {
    const run = summariseFindingOutcomes(
      readFindingOutcomes([finding({ id: "100", closed: false })], new Set()),
      "test corpus",
    );
    expect(run.usable).toBe(false);
  });
});

describe("#1225: the comparison cannot be read as a licence to suppress", () => {
  const corpus = (fixedIds: string[], noiseIds: string[]) =>
    summariseFindingOutcomes(
      readFindingOutcomes(
        [
          ...fixedIds.map(id => finding({ id, citations: [cite(T + DAY)] })),
          ...noiseIds.map(id => finding({ id })),
        ],
        new Set(),
      ),
      "test corpus",
    );

  /** The same six candidates, with `withheld` suppressed by a filter. */
  const filtered = (withheld: string[]) =>
    summariseFindingOutcomes(
      readFindingOutcomes(
        [
          ...["1", "2", "3"].map(id =>
            finding({ id, citations: [cite(T + DAY)], suppressed: withheld.includes(id) }),
          ),
          ...["4", "5", "6"].map(id => finding({ id, suppressed: withheld.includes(id) })),
        ],
        new Set(),
      ),
      "test corpus",
    );

  test("cutting noise while keeping every true finding is IMPROVED", () => {
    const result = compareReviewOutcomes(corpus(["1", "2", "3"], ["4", "5", "6"]), filtered(["5", "6"]));

    expect(result.fixedDelta).toBe(0);
    expect(result.costDelta).toBe(-2);
    expect(result.verdict).toBe("IMPROVED");
  });

  test("a suppressed candidate stays in the population, so the corpus cannot shrink", () => {
    // Without this the only way to model a filter is a smaller sweep, and a
    // smaller sweep reads as an improvement on every count at once.
    const after = filtered(["5", "6"]);
    expect(after.population).toBe(6);
    expect(after.suppressed).toBe(2);
    expect(after.closed).toBe(4);
  });

  test("losing one true finding is REGRESSION even when the noise falls to zero", () => {
    // The whole reason this function exists. A filter that silenced every
    // finding would read as a perfect noise score on any single-number metric.
    const result = compareReviewOutcomes(corpus(["1", "2", "3"], ["4", "5", "6"]), filtered(["3", "4", "5", "6"]));

    expect(result.fixedDelta).toBe(-1);
    expect(result.costDelta).toBe(-3);
    expect(result.verdict).toBe("REGRESSION");
    expect(result.detail.join(" ")).toContain("catching real bugs first");
  });

  test("silencing the reviewer entirely is REGRESSION, not a perfect score", () => {
    const result = compareReviewOutcomes(corpus(["1", "2", "3"], ["4", "5", "6"]), filtered(["1", "2", "3", "4", "5", "6"]));

    expect(result.costDelta).toBe(-3);
    expect(result.verdict).toBe("REGRESSION");
  });

  test("holding noise steady while keeping every true finding is NEUTRAL, not a win", () => {
    const before = corpus(["1", "2", "3"], ["4", "5", "6"]);
    const after = corpus(["1", "2", "3"], ["4", "5", "6"]);
    expect(compareReviewOutcomes(before, after).verdict).toBe("NEUTRAL");
  });

  test("two corpora of different sizes are UNMEASURED — a smaller sweep is not an improvement", () => {
    const before = corpus(["1", "2", "3"], ["4", "5", "6"]);
    const after = corpus(["1", "2", "3"], ["4"]);

    const result = compareReviewOutcomes(before, after);
    expect(result.verdict).toBe("UNMEASURED");
    expect(result.detail.join(" ")).toContain("not the same corpus");
  });

  test("an unusable reading on either side is UNMEASURED rather than defaulted", () => {
    const empty = summariseFindingOutcomes([], "test corpus");
    expect(compareReviewOutcomes(corpus(["1"], ["2"]), empty).verdict).toBe("UNMEASURED");
    expect(compareReviewOutcomes(empty, corpus(["1"], ["2"])).verdict).toBe("UNMEASURED");
  });
});

describe("#1225: what counts as a citation, which is where the first defect was", () => {
  const commit = (subject: string, filesChanged = 4) => ({
    sha: "b".repeat(40),
    at: T + DAY,
    subject,
    filesChanged,
  });
  const issue = (number: number) => ({
    number,
    state: "closed",
    created_at: "2026-10-01T00:00:00Z",
  });

  test("the conventional-commit subject scope is a citation", () => {
    const { findings } = buildCorpus([issue(1169)], new Map(), [commit("feat(#1169): a control")]);
    expect(findings[0].citations).toHaveLength(1);
  });

  test("a multi-id scope cites every id in it", () => {
    const { findings } = buildCorpus(
      [issue(1203), issue(1205)],
      new Map(),
      [commit("fix(#1203,#1205,#1146): the tokeniser")],
    );
    expect(findings.map(f => f.citations.length)).toEqual([1, 1]);
  });

  test("the trailing (#N) is the pull request, not a citation of a finding", () => {
    // `fix(#1169): … (#1201)` cites #1169 and merges as #1201. Counting the
    // trailing number would make every merge look like a fixed finding.
    const { findings, shipped } = buildCorpus(
      [issue(1201)],
      new Map(),
      [commit("feat(#1169): a control (#1201)")],
    );
    expect(findings[0].citations).toEqual([]);
    expect(shipped.has("1201")).toBe(true);
  });

  test("a closing keyword in the commit BODY is NOT a citation", () => {
    // The regression the plants caught. Scanning bodies moved 21 findings into
    // FIXED, and both sampled were prose: `gh closes #23 in unprotected/x` is
    // a test command being described. The body is no longer read at all, so
    // the input that separates pass from fail is a subject with no scope —
    // which must yield nothing whatever a body might have said.
    const { findings } = buildCorpus([issue(23)], new Map(), [commit("Resolve the token (#142)")]);
    expect(findings[0].citations).toEqual([]);
  });

  test("the supersede target comes from the close, and a finding never supersedes itself", () => {
    const { findings } = buildCorpus(
      [issue(473)],
      new Map([[473, "Duplicate of #481, which shipped in #483. See also #473."]]),
      [],
    );
    expect(findings[0].closedInFavourOf).toEqual(["481", "483"]);
  });

  test("an open finding's comments are not read as a close", () => {
    const open = { ...issue(900), state: "open" };
    const { findings } = buildCorpus([open], new Map([[900, "related to #901"]]), []);
    expect(findings[0].closedInFavourOf).toEqual([]);
  });
});

describe("#1225: the truncated-history refusal, proved against a real shallow clone", () => {
  /**
   * A two-commit origin built from nothing, and the two clones of it.
   *
   * It does NOT clone this repository, which the first two drafts did and
   * which was wrong twice for the same reason: the ambient checkout's shape
   * is not a property of the guard. Asserting the graft COUNT passed locally
   * against a squash tip and failed on CI against a merge tip, because
   * `--depth 1` writes one boundary entry per parent. Cloning `--branch main`
   * then exited 128 on CI, because the Actions checkout has no local `main`.
   * Both reds were the fixture describing the runner rather than the code.
   *
   * Built here, the fixture states its own premise: a linear two-commit
   * history, so the full clone has exactly one real root and the depth-1
   * clone has exactly one graft, on every runner.
   */
  function fixtureOrigin(): string {
    const src = mkdtempSync(join(tmpdir(), "outcome-origin-"));
    const git = (...args: string[]) => {
      const r = spawnSync("git", ["-C", src, ...args], { encoding: "utf-8" });
      if (r.status !== 0) throw new Error(`git ${args[0]} failed: ${r.stderr}`);
    };
    git("init", "--quiet", "--initial-branch", "main");
    git("config", "user.email", "control@test");
    git("config", "user.name", "Outcome control");
    for (const n of [1, 2]) {
      writeFileSync(join(src, `f${n}.txt`), `${n}\n`);
      git("add", "-A");
      git("commit", "--quiet", "-m", `commit ${n}`);
    }
    return src;
  }

  function cloneOf(src: string, depth: string[]): string {
    const dir = mkdtempSync(join(tmpdir(), "outcome-clone-"));
    rmSync(dir, { recursive: true, force: true });
    const clone = spawnSync(
      "git",
      ["clone", ...depth, "--no-local", "--branch", "main", `file://${src}`, dir, "--quiet"],
      { encoding: "utf-8" },
    );
    expect(clone.status).toBe(0);
    return dir;
  }

  test("a full clone has no grafted root on main", () => {
    const src = fixtureOrigin();
    const full = cloneOf(src, []);
    try {
      expect(graftedRoots(full)).toEqual([]);
    } finally {
      rmSync(src, { recursive: true, force: true });
      rmSync(full, { recursive: true, force: true });
    }
  }, 120_000);

  test("a depth-1 clone does, and names the graft", () => {
    // The guard that would have silently ruined this instrument: a shallow
    // `git log origin/main` returns a well-formed history starting at the
    // cut, and every finding older than it lands in NO_ACTION. The depth-1
    // clone is the input that separates pass from fail, and it is run here
    // rather than asserted. Its tip has one parent by construction, so the
    // count IS a property of the fixture now and can be asserted.
    const src = fixtureOrigin();
    const shallow = cloneOf(src, ["--depth", "1"]);
    try {
      const roots = graftedRoots(shallow);
      expect(roots).toHaveLength(1);
      expect(roots[0]).toMatch(/^[0-9a-f]{40}$/);
      // And it really is the truncation, not the real root: the full clone
      // of the same origin reports none, two assertions up.
      expect(roots[0]).not.toBe(
        spawnSync("git", ["-C", src, "rev-list", "--max-parents=0", "main"], {
          encoding: "utf-8",
        }).stdout.trim(),
      );
    } finally {
      rmSync(src, { recursive: true, force: true });
      rmSync(shallow, { recursive: true, force: true });
    }
  }, 120_000);
});

describe("#1225: the plants, so a sweep returning zero is not mistaken for a blind one", () => {
  test("every plant names a real finding, an expected outcome and why", () => {
    expect(REVIEW_OUTCOME_PLANTS.length).toBeGreaterThanOrEqual(3);
    for (const plant of REVIEW_OUTCOME_PLANTS) {
      // A string id since #1253, so assert the property that matters — an id
      // that identifies something — rather than the numeric ordering that
      // `toBeGreaterThan(0)` used to stand in for. An empty string is the
      // failure this is guarding: a plant keyed on nothing matches nothing.
      expect(plant.id).not.toBe("");
      expect(plant.why.length).toBeGreaterThan(20);
    }
  });

  test("the plants cover all three measurable outcomes, not three of the easy one", () => {
    const covered = new Set(REVIEW_OUTCOME_PLANTS.map(p => p.expect));
    expect(covered).toEqual(new Set(["FIXED", "SUPERSEDED", "NO_ACTION"]));
  });

  test("a sweep that agrees with every plant verifies", () => {
    const readings = REVIEW_OUTCOME_PLANTS.map(p => ({
      id: p.id,
      outcome: p.expect as FindingOutcome,
      citations: [],
      dropped: [],
      supersedeChain: [],
      detail: [],
    }));
    expect(verifyOutcomePlants(readings).verified).toBe(true);
  });

  test("a sweep that misses one plant fails, and names which", () => {
    const plant = REVIEW_OUTCOME_PLANTS[0];
    const readings = REVIEW_OUTCOME_PLANTS.map(p => ({
      id: p.id,
      outcome: (p.id === plant.id ? "NO_ACTION" : p.expect) as FindingOutcome,
      citations: [],
      dropped: [],
      supersedeChain: [],
      detail: [],
    }));
    const result = verifyOutcomePlants(readings);

    expect(result.verified).toBe(false);
    expect(result.detail.join(" ")).toContain(`#${plant.id}`);
  });

  test("a sweep missing a plant entirely fails — a plant absent from the corpus is blindness", () => {
    expect(verifyOutcomePlants([]).verified).toBe(false);
  });
});

describe("#1253: a corpus it cannot score unambiguously is refused, not scored wrong", () => {
  test("two findings sharing an id do not silently merge, and the fixed one keeps its citations", () => {
    // What #1225 shipped: `kept.set(f.id, …)` ran once per finding, so the
    // second row's empty citation list overwrote the first row's real one and
    // a genuinely FIXED finding came back NO_ACTION. Measured on b80c4985:
    // `7:NO_ACTION 7:NO_ACTION 99:NO_ACTION`, fixed=0, usable=true, nothing
    // said. The direction is what makes it serious — a row moves OUT of
    // `fixed` and INTO `cost`, manufacturing the exact REGRESSION reading
    // `compareReviewOutcomes` exists to detect.
    const readings = readFindingOutcomes(
      [
        finding({ id: "7", citations: [cite(T + DAY)] }),
        finding({ id: "7" }),
        finding({ id: "99", closedInFavourOf: ["7"] }),
      ],
      new Set(),
    );
    const run = summariseFindingOutcomes(readings, "test corpus");

    expect(run.usable).toBe(false);
    expect(run.detail.join(" ")).toContain("7");
    expect(run.detail.join(" ")).toMatch(/duplicate/i);
  });

  test("the refusal names every repeated id, not just the first", () => {
    const run = summariseFindingOutcomes(
      readFindingOutcomes(
        [
          finding({ id: "a" }),
          finding({ id: "a" }),
          finding({ id: "b", citations: [cite(T + DAY)] }),
          finding({ id: "b" }),
          finding({ id: "c", citations: [cite(T + DAY)] }),
        ],
        new Set(),
      ),
      "test corpus",
    );
    const said = run.detail.join(" ");
    expect(run.usable).toBe(false);
    expect(said).toContain("a");
    expect(said).toContain("b");
  });

  test("a unique corpus is unaffected — the refusal is not a blanket one", () => {
    // The input that separates pass from fail. Same three rows, distinct ids:
    // the fixed one is FIXED and the run is usable.
    const run = summariseFindingOutcomes(
      readFindingOutcomes(
        [
          finding({ id: "7", citations: [cite(T + DAY)] }),
          finding({ id: "8" }),
          finding({ id: "99", closedInFavourOf: ["7"] }),
        ],
        new Set(),
      ),
      "test corpus",
    );
    expect(run.usable).toBe(true);
    expect(run.fixed).toBe(1);
    expect(run.superseded).toBe(1);
  });

  test("a refused corpus cannot be compared, in either position", () => {
    // Otherwise the refusal is advisory: a caller that ignores `usable` still
    // gets a verdict, and the mis-scored row reads as a real regression.
    const dup = summariseFindingOutcomes(
      readFindingOutcomes([finding({ id: "x" }), finding({ id: "x" })], new Set()),
      "test corpus",
    );
    const ok = summariseFindingOutcomes(
      readFindingOutcomes([finding({ id: "x", citations: [cite(T + DAY)] })], new Set()),
      "test corpus",
    );
    expect(compareReviewOutcomes(dup, ok).verdict).toBe("UNMEASURED");
    expect(compareReviewOutcomes(ok, dup).verdict).toBe("UNMEASURED");
  });

  test("an id is a string, so an unfiled candidate's hash cannot collide with an issue number", () => {
    // A withheld candidate has no issue number and never will. Encoding its
    // symptom hash as a number is this same bug with a harder trigger: hash
    // 1169 and issue #1169 would key the same row.
    const run = summariseFindingOutcomes(
      readFindingOutcomes(
        [
          finding({ id: "1169", citations: [cite(T + DAY)] }),
          finding({ id: "sym:9f3a1c", suppressed: true }),
        ],
        new Set(),
      ),
      "test corpus",
    );
    expect(run.usable).toBe(true);
    expect(run.fixed).toBe(1);
    expect(run.suppressed).toBe(1);
  });
});

/**
 * #1296: the refusal must not recommend the defect it is reporting.
 *
 * #1253 shipped the duplicate-id refusal with the advice "give it its symptom
 * hash". #1272 then established that `symptomHash` is not a key — it hashes
 * the sorted symptom key SET while the dedupe matches on the key
 * INTERSECTION — so an agent hitting this refusal with a candidate ledger was
 * being sent straight back into the bug that produced it. `CandidateRecord.key`
 * (#1263) is the answer, and it is `null` until the caller names a batch.
 */
describe("#1296: the refusal names a key that works, and says what a null id means", () => {
  const row = (id: string) => finding({ id });

  test("the refusal no longer recommends the symptom hash", () => {
    const run = summariseFindingOutcomes(
      readFindingOutcomes([row("7"), row("7")], new Set()),
      "duplicate corpus",
    );
    expect(run.usable).toBe(false);
    expect(run.detail.join(" ")).not.toContain("symptom hash");
  });

  test("it names the key that is unique by construction, and the batch it needs", () => {
    const run = summariseFindingOutcomes(
      readFindingOutcomes([row("7"), row("7")], new Set()),
      "duplicate corpus",
    );
    const said = run.detail.join(" ");
    expect(said).toContain("CandidateRecord.key");
    expect(said).toContain("batch");
  });

  test("an all-null corpus is named as null rather than printed as nothing", () => {
    // The case a consumer hits FIRST: `arbitrateBatch` emits `key: null` for
    // every row until a caller names a batch, so the whole ledger keys alike.
    // The refusal already fired; what it could not do is say what fired it —
    // `: .` names no id at all.
    const nulls = [row(null as unknown as string), row(null as unknown as string)];
    const run = summariseFindingOutcomes(readFindingOutcomes(nulls, new Set()), "unnamed batch");

    expect(run.usable).toBe(false);
    const said = run.detail.join(" ");
    expect(said).toContain("(null)");
    expect(said).not.toContain("scored: .");
  });

  test("an empty-string id is named too — it is the same failure spelled differently", () => {
    const run = summariseFindingOutcomes(
      readFindingOutcomes([row(""), row("")], new Set()),
      "empty ids",
    );
    expect(run.usable).toBe(false);
    expect(run.detail.join(" ")).toContain("(empty)");
  });

  test("CONTROL: a unique corpus says none of this", () => {
    // Without this the four cases above pass on any message that happens to
    // contain the words, including one emitted unconditionally.
    const run = summariseFindingOutcomes(
      readFindingOutcomes([row("7"), row("8")], new Set()),
      "unique corpus",
    );
    expect(run.usable).toBe(true);
    expect(run.detail.join(" ")).not.toContain("CandidateRecord.key");
  });
});

/**
 * #1296: the recommendation cannot come back without the correction.
 *
 * Four sites named `symptomHash` as the identity for an unfiled candidate,
 * all written in #1253 and all wrong after #1272. Two survive, both now
 * explaining why the hash is NOT a key. This keeps that true.
 *
 * **What it cannot catch, stated rather than implied:** a recommendation
 * added to a file that already cites #1272. The guard is a floor — a new file
 * or a reintroduced one that does not carry the correction fails — not a
 * proof that every mention is a warning. A stronger detector would have to
 * read intent, and a detector narrower than what it detects is worse than an
 * honest floor (`.claude/rules/checks-must-be-able-to-fail.md`).
 */
describe("#1296: no file names the symptom hash as an id without citing the correction", () => {
  const dir = join(import.meta.dir, "..", "evals", "ai-review-control");
  const files = readdirSync(dir).filter(f => f.endsWith(".ts") || f.endsWith(".md"));

  test("CONTROL: the population is real and someone still mentions the hash", () => {
    // Without both halves this passes vacuously — an empty glob and a tree
    // where nobody mentions it produce the same green.
    expect(files.length).toBeGreaterThanOrEqual(5);
    const mentioning = files.filter(f =>
      /symptomHash|symptom hash/i.test(readFileSync(join(dir, f), "utf-8")),
    );
    expect(mentioning.length).toBeGreaterThan(0);
  });

  test("every mention sits in a file that also cites #1272", () => {
    const offenders = files.filter(f => {
      const src = readFileSync(join(dir, f), "utf-8");
      return /symptomHash|symptom hash/i.test(src) && !src.includes("1272");
    });

    expect(
      offenders,
      `${offenders.join(", ")} name the symptom hash without citing #1272, which established ` +
        "it is a similarity identity and not a row identity. Key an unfiled candidate on " +
        "`CandidateRecord.key` (#1263). If the mention is explaining why the hash is NOT a " +
        "key, cite #1272 in the same file.",
    ).toEqual([]);
  });
});

describe("#3137: a finding thread's bucket is what the person replied, not a hand declaration", () => {
  const BOT = "github-actions";
  const thread = (id: string, ...replies: string[]): FindingThread => ({
    id,
    openedAt: T,
    opener: BOT,
    replies: replies.map(body => ({ author: "hornjason", authorType: "User", body })),
  });
  const outcomeOf = (t: FindingThread) => readFindingOutcomes([findingFromThread(t).finding], new Set())[0]!.outcome;

  test("each spoken bucket is filled from the reply's first word", () => {
    expect(findingFromThread(thread("1/a", "Wrong: the guard is above.")).finding.declared).toBe("wrong");
    expect(outcomeOf(thread("1/a", "Wrong: the guard is above."))).toBe("WRONG");
    expect(outcomeOf(thread("1/b", "Intentional: see the ADR."))).toBe("INTENTIONAL");
    expect(outcomeOf(thread("1/c", "Unimportant: a comment typo."))).toBe("DIDNT_MATTER");
  });

  test("a declared fix reads FIXED with no citing commit, since a thread's fix is squashed into its pull request", () => {
    expect(findingFromThread(thread("1/d", "Fixed in 6b9e70c41.")).finding.citations).toEqual([]);
    expect(outcomeOf(thread("1/d", "Fixed in 6b9e70c41."))).toBe("FIXED");
  });

  test("a declared fix and a citing commit agree, so the finding is FIXED and not a contradiction", () => {
    const f = finding({ id: "80", declared: "fixed", citations: [cite(T + DAY)] });
    expect(outcomes([f]).get("80")).toBe("FIXED");
  });

  test("CONTROL: a spoken bucket that contradicts a citing commit is still UNMEASURED", () => {
    const f = finding({ id: "81", declared: "intentional", citations: [cite(T + DAY)] });
    expect(outcomes([f]).get("81")).toBe("UNMEASURED");
  });

  test("an undeclared or unanswered thread declares nothing", () => {
    const undeclared = findingFromThread(thread("1/e", "Declined at round 3."));
    const unanswered = findingFromThread(thread("1/f"));
    expect([undeclared.reply, undeclared.finding.declared]).toEqual(["UNDECLARED", null]);
    expect([unanswered.reply, unanswered.finding.declared]).toEqual(["UNANSWERED", null]);
  });

  test("the four buckets, UNDECLARED and UNANSWERED add up to the threads read, and the rate is a number", () => {
    const run = readThreadOutcomes(
      [
        thread("1/a", "Fixed in abc."),
        thread("1/b", "Fixed in def."),
        thread("1/c", "Wrong: no producer."),
        thread("1/d", "Intentional: documented."),
        thread("1/e", "Unimportant: a typo."),
        thread("1/f", "Valid, fixed in a80ed9e19."),
        thread("1/g"),
      ],
      "test threads",
      [],
    );
    const s = run.summary;
    expect([s.fixed, s.wrong, s.intentional, s.didntMatter, run.undeclared, run.unanswered]).toEqual([2, 1, 1, 1, 1, 1]);
    expect(s.fixed + s.wrong + s.intentional + s.didntMatter + run.undeclared + run.unanswered).toBe(s.population);
    expect(s.population).toBe(7);
    expect(s.noiseRate).toBeCloseTo(3 / 7);
    expect(s.usable).toBe(true);
  });

  test("CONTROL: a run with no thread read is not usable, whatever the counts say", () => {
    expect(readThreadOutcomes([], "no threads", []).summary.usable).toBe(false);
  });
});

describe("#3137: the merged pull requests' finding threads, read off GitHub's answer", () => {
  const MARKED = threadBody({ file: "lib/a.ts", line: 3, summary: "off by one", failure_scenario: "n=0" }, "k1");
  const comment = (body: string, login: string | null = "hornjason") => ({
    author: login === null ? null : { login },
    body,
    createdAt: "2026-11-01T00:00:00Z",
  });
  const done = { hasNextPage: false };
  const threadNode = (id: string, comments: unknown[], page: unknown = done) => ({
    id,
    comments: { pageInfo: page, nodes: comments },
  });
  const pull = (number: number, threads: unknown[], page: unknown = done) => ({
    number,
    reviewThreads: { pageInfo: page, nodes: threads },
  });

  test("a thread is a finding only when its first comment carries the finding-key marker", () => {
    const corpus = threadCorpus([
      pull(10, [
        threadNode("T1", [comment(MARKED, "github-actions"), comment("Wrong: the guard is above.")]),
        threadNode("T2", [comment("a person's own question about line 4"), comment("Fixed.")]),
      ]),
    ]);
    expect(corpus.threads.map(t => t.id)).toEqual(["10/T1"]);
    expect(corpus.threads[0]).toMatchObject({ opener: "github-actions", replies: [{ author: "hornjason", body: "Wrong: the guard is above." }] });
    expect(corpus.pulls).toBe(1);
    expect(corpus.pullsWithThreads).toBe(1);
  });

  test("a thread with more comments than one page is not read, and is counted, since its deciding reply may be past the page", () => {
    const corpus = threadCorpus([
      pull(11, [threadNode("T3", [comment(MARKED, "github-actions"), comment("Declined.")], { hasNextPage: true })]),
    ]);
    expect(corpus.threads).toEqual([]);
    expect(corpus.unreadThreads).toEqual(["11/T3"]);
    expect(corpus.pullsWithThreads).toBe(1);
  });

  test("a pull request with more threads than one page, or whose page cannot say, is named", () => {
    const corpus = threadCorpus([
      pull(12, [threadNode("T4", [comment(MARKED, "github-actions")])], { hasNextPage: true }),
      pull(13, [], {}),
      pull(14, []),
    ]);
    expect(corpus.truncatedPulls).toEqual([12, 13]);
    expect(corpus.threads.map(t => t.id)).toEqual(["12/T4"]);
    expect(corpus.pulls).toBe(3);
  });

  test("review of #3138: a null thread node, or a thread whose first comment is null, is counted as unreadable, not dropped", () => {
    // Either may be a finding thread the token cannot see, so neither is in
    // the population and both are counted where the not-read line names them.
    const corpus = threadCorpus([pull(15, [null, threadNode("T5", [null, comment("x")])])]);
    expect(corpus.threads).toEqual([]);
    expect(corpus.pulls).toBe(1);
    expect(corpus.unreadNodes).toBe(2);
  });

  test("CONTROL: a person's thread, whose first comment is readable and carries no marker, is not counted as unreadable", () => {
    const corpus = threadCorpus([pull(17, [threadNode("T6", [comment("a person's question"), comment("Fixed.")])])]);
    expect(corpus.unreadNodes).toBe(0);
  });

  test("review of #3138: a null pull request node is counted as read-and-unreadable, never dropped from the denominator", () => {
    // A null pull request may hide finding threads, so it stays in `pulls`
    // and is counted apart, where the not-read line names it.
    const corpus = threadCorpus([null, pull(16, [])]);
    expect(corpus.pulls).toBe(2);
    expect(corpus.unreadPulls).toBe(1);
  });

  test("end to end: GitHub's answer, read and bucketed", () => {
    const corpus = threadCorpus([
      pull(20, [
        threadNode("A", [comment(MARKED, "github-actions"), comment("Fixed in abc.")]),
        threadNode("B", [comment(MARKED, "github-actions"), comment("Unimportant: a typo.")]),
        threadNode("C", [comment(MARKED, "github-actions")]),
      ]),
    ]);
    const run = readThreadOutcomes(corpus.threads, "fixture", []);
    expect([run.summary.fixed, run.summary.didntMatter, run.unanswered]).toEqual([1, 1, 1]);
  });

  test("review of #3138: a reply opening with 'Constructor' stays UNDECLARED through to the summary", () => {
    const corpus = threadCorpus([
      pull(21, [threadNode("D", [comment(MARKED, "github-actions"), comment("Constructor already validates this input.")])]),
    ]);
    const run = readThreadOutcomes(corpus.threads, "fixture", []);
    expect([run.undeclared, run.summary.didntMatter, run.summary.declaredCoverage]).toEqual([1, 0, 0]);
  });
});

describe("#3146: each bucket says who wrote its deciding reply, and noiseRate counts only a person's", () => {
  const OPENER = "github-actions";
  const AGENTS = ["hornjason", "rungate-bot"];
  const thread = (id: string, body: string, author: string | null, authorType: string | null = "User"): FindingThread => ({
    id,
    openedAt: T,
    opener: OPENER,
    replies: [{ author, authorType, body }],
  });

  test("each bucket is split into person, agent and unattributed, and names every login", () => {
    const run = readThreadOutcomes(
      [
        thread("1/a", "Wrong: no producer.", "hornjason"),
        thread("1/b", "Wrong: the guard is above.", "Rungate-Bot"),
        thread("1/c", "Wrong: parse() refuses it.", "alice"),
        thread("1/d", "Fixed in abc.", "rungate-bot"),
        thread("1/e", "Unimportant: a typo.", null),
      ],
      "fixture",
      AGENTS,
    );
    expect(run.deciders.wrong).toEqual({
      person: 1,
      agent: 2,
      unattributed: 0,
      byLogin: { hornjason: 1, "Rungate-Bot": 1, alice: 1 },
    });
    expect(run.deciders.fixed).toMatchObject({ person: 0, agent: 1, unattributed: 0 });
    expect(run.deciders["didnt-matter"]).toEqual({ person: 0, agent: 0, unattributed: 1, byLogin: { "(no author)": 1 } });
    expect(run.deciders.intentional).toEqual({ person: 0, agent: 0, unattributed: 0, byLogin: {} });
    expect(run.agentLogins).toEqual(AGENTS);
  });

  test("the split adds up to each bucket's count, so no deciding reply is dropped or counted twice", () => {
    const run = readThreadOutcomes(
      [thread("1/a", "Wrong.", "hornjason"), thread("1/b", "Wrong.", "alice"), thread("1/c", "Fixed.", null)],
      "fixture",
      AGENTS,
    );
    const total = (b: { person: number; agent: number; unattributed: number }) => b.person + b.agent + b.unattributed;
    expect([total(run.deciders.fixed), total(run.deciders.wrong)]).toEqual([run.summary.fixed, run.summary.wrong]);
  });

  test("noiseRate counts only the replies a person wrote, over every closed thread", () => {
    const run = readThreadOutcomes(
      [
        thread("1/a", "Wrong: no producer.", "hornjason"),
        thread("1/b", "Intentional: see the ADR.", "rungate-bot"),
        thread("1/c", "Wrong: parse() refuses it.", "alice"),
        thread("1/d", "Fixed in abc.", "alice"),
      ],
      "fixture",
      AGENTS,
    );
    expect(run.summary.declaredCoverage).toBe(3);
    expect(run.summary.noiseRate).toBeCloseTo(1 / 4);
  });

  test("when agents wrote every spoken reply, as on this repository, noiseRate is withheld and says why", () => {
    // The 2026-11-30 reading: 18 spoken replies, every one posted as hornjason
    // by a lane. Before #3146 it printed noiseRate=0.006 as if people wrote them.
    const run = readThreadOutcomes(
      [
        thread("1/a", "Wrong: no producer.", "hornjason"),
        thread("1/b", "Intentional: by design.", "hornjason"),
        thread("1/c", "Unimportant: a typo.", "hornjason"),
        thread("1/d", "Fixed in abc.", "hornjason"),
      ],
      "fixture",
      AGENTS,
    );
    expect([run.summary.wrong, run.summary.intentional, run.summary.didntMatter, run.summary.fixed]).toEqual([1, 1, 1, 1]);
    expect(run.summary.declaredCoverage).toBe(3);
    expect(run.summary.noiseRate).toBeNull();
    expect(run.summary.detail.some(d => d.startsWith("noiseRate is withheld") && d.includes("no person wrote"))).toBe(true);
  });

  test("review of #3146: the deciding reply is credited, not the first or the last one in the thread", () => {
    // An agent's undeclared reply on either side of a person's spoken one. A
    // reading that credited replies[0] or replies.at(-1) would credit hornjason.
    const t: FindingThread = {
      id: "1/m",
      openedAt: T,
      opener: OPENER,
      replies: [
        { author: "hornjason", authorType: "User", body: "Declined at round 3." },
        { author: "alice", authorType: "User", body: "Wrong: parse() refuses it." },
        { author: "hornjason", authorType: "User", body: "population: 1 sites, 1 defective" },
      ],
    };
    const run = readThreadOutcomes([t], "fixture", AGENTS);
    expect(run.deciders.wrong).toEqual({ person: 1, agent: 0, unattributed: 0, byLogin: { alice: 1 } });
    expect(run.summary.noiseRate).toBe(1);
  });

  test("review of #3146: when every spoken reply is unattributed, the withheld line does not blame agents", () => {
    const run = readThreadOutcomes([thread("1/u", "Wrong: no producer.", "alice", null)], "fixture", []);
    const line = run.summary.detail.find(d => d.startsWith("noiseRate is withheld"));
    expect(line).toContain("0 by an agent, 1 unattributed");
    expect(line).not.toContain("the agents'");
    expect(line).toContain("so the rate would not be what people did with the comments.");
  });

  test("review of #3209: a login named like an Object.prototype key is tallied as a number", () => {
    // `constructor` and `toString` are valid GitHub logins. Read through `??`,
    // the inherited function is not nullish, and the tally becomes a string.
    const run = readThreadOutcomes(
      [thread("1/a", "Wrong: no producer.", "constructor"), thread("1/b", "Wrong: the guard is above.", "constructor")],
      "fixture",
      AGENTS,
    );
    expect(run.deciders.wrong).toEqual({ person: 2, agent: 0, unattributed: 0, byLogin: { constructor: 2 } });
  });

  test("the merged-threads query asks GitHub for each comment author's type", () => {
    // Without __typename every reply reads as unattributed, so this fails
    // toward crediting no person; still, a dropped field must not pass silently.
    expect(MERGED_THREADS_QUERY).toContain("author { __typename login }");
  });

  test("CONTROL: the same threads answered by a person give a number, so the null above is the authorship", () => {
    const run = readThreadOutcomes(
      [thread("1/a", "Wrong: no producer.", "alice"), thread("1/b", "Fixed in abc.", "alice")],
      "fixture",
      AGENTS,
    );
    expect(run.summary.noiseRate).toBeCloseTo(1 / 2);
  });

  test("with no agent logins declared, no reply is a person's and noiseRate is withheld", () => {
    const run = readThreadOutcomes([thread("1/a", "Wrong: no producer.", "alice")], "fixture", null);
    expect(run.deciders.wrong).toMatchObject({ person: 0, unattributed: 1 });
    expect(run.summary.noiseRate).toBeNull();
    expect(run.agentLogins).toBeNull();
    expect(run.summary.detail.some(d => d.includes("no agent logins were given"))).toBe(true);
  });

  test("GitHub's author type is read off the answer, so a Bot's reply is an agent's end to end", () => {
    const MARKED = threadBody({ file: "lib/a.ts", line: 3, summary: "off by one", failure_scenario: "n=0" }, "k1");
    const node = (body: string, login: string, typename: string) => ({
      author: { __typename: typename, login },
      body,
      createdAt: "2026-11-01T00:00:00Z",
    });
    const corpus = threadCorpus([
      {
        number: 30,
        reviewThreads: {
          pageInfo: { hasNextPage: false },
          nodes: [
            {
              id: "B",
              comments: {
                pageInfo: { hasNextPage: false },
                nodes: [node(MARKED, OPENER, "Bot"), node("Wrong: the guard is above.", "copilot", "Bot")],
              },
            },
            {
              id: "P",
              comments: {
                pageInfo: { hasNextPage: false },
                nodes: [node(MARKED, OPENER, "Bot"), node("Wrong: parse() refuses it.", "alice", "User")],
              },
            },
          ],
        },
      },
    ]);
    expect(corpus.threads[0]!.replies[0]).toMatchObject({ author: "copilot", authorType: "Bot" });
    const run = readThreadOutcomes(corpus.threads, "fixture", []);
    expect(run.deciders.wrong).toMatchObject({ person: 1, agent: 1 });
  });
});

describe("#3146: the printed reading says whose replies filled each bucket", () => {
  const t = (id: string, body: string, author: string): FindingThread => ({
    id,
    openedAt: T,
    opener: "github-actions",
    replies: [{ author, authorType: "User", body }],
  });

  test("each bucket's line names person, agent and unattributed counts and every login, most first", () => {
    const run = readThreadOutcomes(
      [t("1/a", "Wrong.", "hornjason"), t("1/b", "Wrong.", "hornjason"), t("1/c", "Wrong.", "alice")],
      "fixture",
      ["hornjason"],
    );
    const block = authorshipBlock(run, "/p");
    expect(block).toContain("Agent logins: hornjason (`review.agentLogins` in the rungate config at /p)");
    expect(block).toMatch(/WRONG\s+person 1\s+agent 2\s+unattributed 0\s+hornjason 2, alice 1/);
  });

  test("an undeclared list is printed as undeclared, and an empty one as a declaration", () => {
    const one = [t("1/a", "Wrong.", "alice")];
    expect(authorshipBlock(readThreadOutcomes(one, "f", null), "/p")).toContain("none declared");
    expect(authorshipBlock(readThreadOutcomes(one, "f", []), "/p")).toContain("declares that no agent posts as a user");
  });
});

describe("#3146: the logins agents post as are read from the rungate config, and absent is not empty", () => {
  function project(config: unknown): string {
    const dir = mkdtempSync(join(tmpdir(), "rg-agent-logins-"));
    mkdirSync(join(dir, ".claude", "rungate"), { recursive: true });
    writeFileSync(join(dir, ".claude", "rungate", "config.json"), JSON.stringify(config));
    return dir;
  }
  const read = (config: unknown) => {
    const dir = project(config);
    try {
      return readReviewAgentLogins(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  test("a declared list is returned as written", () => {
    expect(read({ review: { agentLogins: ["hornjason", "rungate-bot"] } })).toEqual(["hornjason", "rungate-bot"]);
  });

  test("an empty list is a declaration that no agent posts as a user, not an absence", () => {
    expect(read({ review: { agentLogins: [] } })).toEqual([]);
  });

  test("no review section, or no agentLogins in it, reads as null", () => {
    expect(read({ project: "x" })).toBeNull();
    expect(read({ review: {} })).toBeNull();
  });

  test("a value that is not a list of logins throws, because a corrupt declaration is not an absent one", () => {
    expect(() => read({ review: { agentLogins: "hornjason" } })).toThrow(/review\.agentLogins/);
    expect(() => read({ review: { agentLogins: ["hornjason", 3] } })).toThrow(/review\.agentLogins/);
    expect(() => read({ review: { agentLogins: [" "] } })).toThrow(/review\.agentLogins/);
    expect(() => read({ review: "agents" })).toThrow(/review/);
    // Review of #3209: `"review": null` is present and malformed, not absent.
    expect(() => read({ review: null })).toThrow(/`review` is null/);
    expect(() => read({ review: { agentLogins: null } })).toThrow(/review\.agentLogins/);
  });
});
