import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import {
  binomialPmf,
  CORPUS_PATH,
  deviationRate,
  distinctFindings,
  FILTERS,
  main,
  majorityOf,
  MIN_FINDINGS,
  MIN_PULLS,
  MIN_STABLE,
  NOISE_SIGMAS,
  parseLedgerVotes,
  readCorpus,
  renderFilterAB,
  runFilterAB,
  votedFindingsFromLedger,
  type VotedFinding,
} from "../evals/ai-review-control/filter-ab";

setDefaultTimeout(30_000);

const vote = (real: number, k = 3): boolean[] => Array.from({ length: k }, (_, i) => i < real);

let seq = 0;
function finding(pr: number, real: number, over: Partial<VotedFinding> = {}): VotedFinding {
  seq += 1;
  return {
    pr,
    run: `run-${pr}`,
    round: 1,
    sha: null,
    file: `lib/f${seq}.ts`,
    line: seq,
    severity: "high",
    existenceClaim: false,
    votes: vote(real),
    ...over,
  };
}

/** `n` findings per pull request over `pulls` pull requests, all unanimous real. */
function population(pulls: number, perPull: number): VotedFinding[] {
  const out: VotedFinding[] = [];
  for (let p = 1; p <= pulls; p++) for (let i = 0; i < perPull; i++) out.push(finding(p, 3));
  return out;
}

const ledgerBody = (rounds: unknown): string =>
  `<!-- rungate:ai-review-ledger:v1 -->\n<details>\n\n\`\`\`json\n${JSON.stringify(rounds)}\n\`\`\`\n</details>`;

describe("CRC-B6: the ledger's votes are read as the population", () => {
  test("a finding with votes is read, one with votes null or none is not", () => {
    const body = ledgerBody({
      truncated: 0,
      rounds: [
        {
          run: "49373541721",
          round: 2,
          sha: "abc",
          findings: [
            {
              severity: "high",
              file: "a.ts",
              line: 4,
              existenceClaim: true,
              votes: [
                { verifier: "verifier-1", real: false },
                { verifier: "verifier-2", real: false },
                { verifier: "verifier-3", real: true },
              ],
              disagreed: true,
            },
            { severity: "high", file: "b.ts", line: 1, votes: null },
            { severity: "low", file: "c.ts", line: 2 },
          ],
        },
        { run: "2", round: 3, findings: null },
      ],
    });
    const got = votedFindingsFromLedger(7, body);
    expect(got).toHaveLength(1);
    expect(got[0]).toMatchObject({ pr: 7, run: "49373541721", round: 2, file: "a.ts", line: 4, existenceClaim: true });
    expect(got[0]?.votes).toEqual([false, false, true]);
  });

  test("a body with no json block, bad json, or a non-boolean vote yields nothing", () => {
    expect(votedFindingsFromLedger(1, "no block here")).toEqual([]);
    expect(votedFindingsFromLedger(1, "```json\n{not json\n```")).toEqual([]);
    const bad = ledgerBody({ rounds: [{ findings: [{ file: "a", votes: [{ verifier: "v", real: "yes" }] }] }] });
    expect(votedFindingsFromLedger(1, bad)).toEqual([]);
  });

  test("an unreadable ledger is null, so the caller counts it unread and never as a ledger with no votes", () => {
    expect(parseLedgerVotes(1, "no block here")).toBeNull();
    expect(parseLedgerVotes(1, "```json\n{not json\n```")).toBeNull();
    expect(parseLedgerVotes(1, "```json\nnull\n```")).toBeNull();
    expect(parseLedgerVotes(1, ledgerBody({ rounds: [{ findings: [{ file: "a", votes: [null] }] }] }))).toEqual([]);
    expect(parseLedgerVotes(1, ledgerBody({ rounds: [] }))).toEqual([]);
    expect(parseLedgerVotes(1, ledgerBody({ truncated: 2, rounds: [] }))).toBeNull();
  });

  test("the headline names the deployed filter's reading beside the population's", () => {
    const corpus = readCorpus()!;
    const ab = runFilterAB(corpus.findings);
    // Recorded 2026-12-23 over #4382..#5200: the deployed arm reads WITHIN_NOISE, so the headline is MEASURED.
    expect(renderFilterAB(ab, corpus.provenance)).toContain("CRC-B6 filter A/B: MEASURED; deployed filter (deployed-demotion): WITHIN_NOISE");
  });

  test("a later round re-raising a finding is one finding; two at one line in one round are two", () => {
    const a = finding(1, 3, { file: "x.ts", line: 9, run: "r1", round: 1 });
    const reRaise = { ...a, run: "r2", round: 2 };
    const twin = { ...a, votes: vote(0) };
    const got = distinctFindings([a, twin, reRaise, { ...twin, run: "r2", round: 2 }]);
    expect(got).toHaveLength(2);
    expect(got.map(f => f.votes.filter(Boolean).length).sort()).toEqual([0, 3]);
  });
});

describe("CRC-B6: the variance is read, never assumed zero", () => {
  test("a majority is the larger side, and a tie has none", () => {
    expect(majorityOf([true, true, false])).toBe("REAL");
    expect(majorityOf([false, false, true])).toBe("NOT_REAL");
    expect(majorityOf([true, false])).toBeNull();
  });

  test("the rate is deviant votes over votes, pooled across findings", () => {
    const r = deviationRate([finding(1, 3), finding(1, 2), finding(2, 0), finding(2, 1)]);
    // [3/3] 0 deviant, [2/3] 1, [0/3] 0, [1/3] 1: 2 of 12.
    expect(r).toMatchObject({ deviant: 2, votes: 12, scored: 4, unscored: 0 });
    expect(r.rate).toBeCloseTo(2 / 12, 10);
  });

  test("a group that never disagreed reads UNMEASURED, not a zero variance", () => {
    const ab = runFilterAB(population(MIN_PULLS + 2, 4));
    expect(ab.findings).toBeGreaterThanOrEqual(MIN_FINDINGS);
    expect(ab.deviation.rate).toBeNull();
    expect(ab.verdict).toBe("UNMEASURED");
    expect(ab.arms.every(a => a.verdict === "UNMEASURED")).toBe(true);
    expect(ab.detail.join(" ")).toContain("zero by construction");
  });

  test("too few findings or pull requests reads UNMEASURED however the votes fall", () => {
    const few = [...population(2, 3), finding(1, 2)];
    expect(runFilterAB(few).verdict).toBe("UNMEASURED");
    // Enough findings, one pull request.
    const oneRequest = Array.from({ length: MIN_FINDINGS + 5 }, (_, i) =>
      finding(1, i % 5 === 0 ? 2 : 3),
    );
    const ab = runFilterAB(oneRequest);
    expect(ab.pulls).toBe(1);
    expect(ab.verdict).toBe("UNMEASURED");
  });

  test("the noise a filter drops on majority-real findings is the binomial mass, summed", () => {
    // 36 findings over 12 pull requests; 3 carry one deviant vote.
    const f = population(MIN_PULLS + 2, 3);
    for (let i = 0; i < 3; i++) f[i * 5] = finding(f[i * 5]?.pr ?? 1, 2);
    const ab = runFilterAB(f);
    const r = ab.deviation.rate as number;
    expect(r).toBeCloseTo(3 / (f.length * 3), 10);
    const arm = ab.arms.find(a => a.name === "unanimity-required");
    const pDrop = 1 - (1 - r) ** 3;
    expect(arm?.noiseDrops).toBeCloseTo(f.length * pDrop, 8);
    expect(arm?.noiseSigma).toBeCloseTo(Math.sqrt(f.length * pDrop * (1 - pDrop)), 8);
    expect(arm?.bar).toBeCloseTo((arm?.noiseDrops ?? 0) + NOISE_SIGMAS * (arm?.noiseSigma ?? 0), 10);
    expect(binomialPmf(3, 0.5)).toEqual([0.125, 0.375, 0.375, 0.125]);
  });
});

describe("CRC-B6: a filter's arm differs from no filter by more than a resample, or it is noise", () => {
  /** 40 findings: 36 unanimous real, 3 with a deviant draw, and `notReal` unanimous not-real. */
  function mixed(notReal: number, existence = false): VotedFinding[] {
    const f: VotedFinding[] = [];
    for (let p = 1; p <= 12; p++) for (let i = 0; i < 3; i++) f.push(finding(p, 3));
    for (let i = 0; i < 3; i++) f[i * 7] = finding(f[i * 7]?.pr ?? 1, 2);
    for (let i = 0; i < notReal; i++) f.push(finding(1 + (i % 12), 0, { existenceClaim: existence }));
    return f;
  }

  test("stable drops split from drops a deviant draw caused", () => {
    const ab = runFilterAB(mixed(4));
    expect(ab.verdict).toBe("PARTIAL"); // no existence claim here, so the deployed arm is UNMEASURED
    expect(runFilterAB(mixed(4, true)).verdict).toBe("MEASURED");
    const arm = (n: string) => ab.arms.find(a => a.name === n);
    // Unanimous-not-real drops exactly the four 0/3 findings, none of the 2/3.
    expect(arm("unanimous-not-real")).toMatchObject({ stable: 4, variance: 0, verdict: "EFFECT" });
    // Unanimity-required drops those four and also the three 2/3 majority-real findings.
    expect(arm("unanimity-required")).toMatchObject({ stable: 4, variance: 3 });
    // Its noise band, ~3 expected plus two sigma, is not cleared by 4.
    expect(arm("unanimity-required")?.verdict).toBe("WITHIN_NOISE");
  });

  test("the deployed arm is an existence claim every verifier calls not real, via demotionReading", () => {
    const plain = runFilterAB(mixed(4, false)).arms.find(a => a.name === "deployed-demotion");
    // No existence claim in the population: the rule could not have dropped anything.
    expect(plain).toMatchObject({ stable: 0, variance: 0, verdict: "UNMEASURED", bar: null });
    expect(plain?.detail).toContain("holds none");
    const claims = runFilterAB(mixed(4, true)).arms.find(a => a.name === "deployed-demotion");
    expect(claims).toMatchObject({ stable: 4, variance: 0, verdict: "EFFECT" });
    // A 2/3 existence claim is not unanimous, so the deployed rule keeps it.
    const split = FILTERS.find(f => f.name === "deployed-demotion");
    expect(split?.dropsOn(1, 3, true)).toBe(false);
    expect(split?.dropsOn(0, 3, true)).toBe(true);
  });

  test("fewer than MIN_STABLE stable drops is a reading, not an effect, even past the noise bar", () => {
    const arm = (n: number, name: string) => runFilterAB(mixed(n)).arms.find(a => a.name === name)!;
    for (const name of ["unanimous-not-real", "majority-not-real"]) {
      const one = arm(MIN_STABLE - 1, name);
      expect(one.stable).toBe(MIN_STABLE - 1);
      expect(one.bar!).toBeLessThan(one.stable);
      expect(one.verdict).toBe("WITHIN_NOISE");
      expect(arm(MIN_STABLE, name).verdict).toBe("EFFECT");
    }
  });

  test("a group of another size is another instrument and is left out, with a note", () => {
    const f = [...mixed(2), finding(1, 1, { votes: vote(1, 5) })];
    const ab = runFilterAB(f);
    expect(ab.findings).toBe(mixed(2).length);
    expect(ab.detail.join(" ")).toContain("other than 3");
  });
});

describe("CRC-B6: the filters were A/B tested on real pull requests", () => {
  const corpus = readCorpus();

  test("the corpus is a reading of merged pull requests, with its command", () => {
    expect(corpus).not.toBeNull();
    const c = corpus!;
    expect(c.provenance.repo).toBe("hornjason/rungate");
    expect(c.provenance.command).toContain("filter-ab.ts --live --repo hornjason/rungate");
    expect(c.provenance.pullsRead).toBeGreaterThan(0);
    // Real Actions run ids, not the planted-looking synthetic ones this file uses.
    expect(c.findings.every(f => /^\d{9,}$/.test(f.run ?? ""))).toBe(true);
    expect(c.findings.every(f => f.pr >= c.provenance.pullNumbers[0]!)).toBe(true);
    // The window reaches back to the first reading's start (#4433) and so holds it and everything merged after.
    expect(c.provenance.pullNumbers[0]!).toBeLessThanOrEqual(4433);
    expect(c.provenance.pullNumbers.at(-1)!).toBeGreaterThanOrEqual(5200);
    expect([c.provenance.pullsRead, c.provenance.pullsUnreadable]).toEqual([395, 5]);
  });

  test("the reading is MEASURED, with a variance that is neither null nor zero", () => {
    const ab = runFilterAB(corpus!.findings);
    expect(ab.verdict).toBe("MEASURED");
    expect(ab.findings).toBeGreaterThanOrEqual(MIN_FINDINGS);
    expect(ab.pulls).toBeGreaterThanOrEqual(MIN_PULLS);
    expect(ab.deviation.rate).not.toBeNull();
    expect(ab.deviation.rate!).toBeGreaterThan(0);
    for (const a of ab.arms.filter(x => x.verdict !== "UNMEASURED")) {
      expect(a.noiseDrops).not.toBeNull();
      expect(a.bar).not.toBeNull();
    }
  });

  test("what it read: the deployed demotion is WITHIN_NOISE on one existence claim, and two filters read EFFECT", () => {
    const ab = runFilterAB(corpus!.findings);
    const arm = (n: string) => ab.arms.find(a => a.name === n)!;
    // Recorded 2026-12-23 over 521 findings and 118 pull requests, #4382..#5200: 50 deviant votes in 1,563 (0.0320).
    expect([ab.findings, ab.pulls, ab.deviation.deviant]).toEqual([521, 118, 50]);
    expect(ab.deviation.rate!.toFixed(4)).toBe("0.0320");
    expect(distinctFindings(corpus!.findings).filter(f => f.existenceClaim)).toHaveLength(1);
    expect(arm("deployed-demotion")).toMatchObject({ stable: 0, variance: 0, verdict: "WITHIN_NOISE" });
    expect(arm("unanimous-not-real")).toMatchObject({ stable: 23, variance: 0, verdict: "EFFECT" });
    expect(arm("majority-not-real")).toMatchObject({ stable: 37, variance: 0, verdict: "EFFECT" });
    expect(arm("unanimity-required")).toMatchObject({ stable: 37, variance: 36, verdict: "WITHIN_NOISE" });
    expect(arm("unanimity-required").noiseDrops!.toFixed(2)).toBe("44.98");
    const text = renderFilterAB(ab, corpus!.provenance);
    expect(text).toContain("not measured here: whether a dropped finding was real");
  });

  test("the CLI reads the committed corpus and refuses a missing one", () => {
    // The CLI's exit follows the headline: MEASURED over the committed corpus exits 0.
    expect(main([])).toBe(0);
    const dir = mkdtempSync(join(tmpdir(), "crc-b6-"));
    try {
      expect(main(["--corpus", join(dir, "absent.json")])).toBe(2);
      writeFileSync(join(dir, "empty.json"), JSON.stringify({ ...corpus, findings: [] }));
      expect(main(["--corpus", join(dir, "empty.json")])).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the spec's status line carries the reading", () => {
    const spec = readFileSync(join(import.meta.dir, "..", "specs", "CODE-REVIEW-CONVERGENCE-SPEC.md"), "utf-8");
    const line = spec.split("\n").find(l => l.includes("**CRC-B6** (#3442)"));
    expect(line).toBeDefined();
    expect(line).toContain("evals/ai-review-control/filter-ab.ts");
    expect(line).toContain("deployed-demotion");
    expect(CORPUS_PATH).toContain("filter-ab-corpus.json");
  });
});
