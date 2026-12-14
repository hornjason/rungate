/**
 * ai-review-control/filter-ab.ts — A/B a finding filter on real pull requests'
 * recorded verifier votes, with the sampling variance bounded (CRC-B6, #3442).
 *
 * ## What is compared
 *
 * Arm A is no filter: every finding the verifier group voted on keeps blocking.
 * Arm B is a filter over the same findings: it drops the ones its rule says to
 * drop. The population is the findings whose ledger entry carries `votes` — the
 * rows `lib/ai-review-jury.ts` writes (#1481, #4397) — read from the
 * `rungate:ai-review-ledger:v1` comment on merged pull requests. Both arms read
 * the same findings, so a difference between them is about the filter.
 *
 * ## Why the variance is bounded and not assumed
 *
 * The verifier group is a sampled instrument: each verifier is one draw of a
 * model on the same finding. Two outcomes of a filter's drop count differ for
 * two reasons: the filter moved something, or a draw landed the other way. The
 * second is not zero, and a reading of zero for it would be the counterfeit
 * `variance-capture.ts` warns about. So the draw-to-draw rate is READ, from
 * the group's own disagreement on the same finding: for each finding, the
 * votes that differ from its majority are deviant draws, and `deviationRate`
 * is deviant votes over all votes pooled across the population. With no
 * deviant vote anywhere the rate is UNMEASURED, not zero: a group that never
 * disagreed over a handful of findings has shown nothing about how often it
 * would.
 *
 * Under that rate, each finding's drop probability is computed from its
 * majority label (a majority-real finding loses each vote to the other side
 * with probability `deviationRate`, and conversely). Summed over the
 * population, that gives the number of drops sampling noise alone produces on
 * findings the group's majority calls real (`noiseDrops`), and its standard
 * deviation. A filter's drops split the same way:
 *
 * - `stable`: it dropped a finding the majority calls not real. A resample of
 *   the group keeps dropping it.
 * - `variance`: it dropped a finding the majority calls real, because a
 *   deviant draw sat in the ballot. A resample may not.
 *
 * A filter's gain is `stable`; the loss to noise is `noiseDrops` (what the same
 * rule drops on majority-real findings by chance alone) plus `NOISE_SIGMAS`
 * standard deviations. A filter whose gain does not clear that band is
 * WITHIN_NOISE: its arm differs from A by about as much as a resample would.
 *
 * ## What this does not measure
 *
 * Votes are the group's judgement, not ground truth. "The majority calls it not
 * real" does not say it was not real; whether a dropped finding would have been
 * fixed is the outcome side (`outcomes.ts`), joined to nothing here. So a
 * filter that is EFFECT here is one whose drops are stable across draws, not
 * one proved right. Findings re-raised across rounds of one pull request are
 * counted once per file and line, and a pull request's findings are not
 * independent of each other; the band does not model that clustering.
 */

import { spawnSync } from "child_process";
import { existsSync, readFileSync, writeFileSync } from "fs";

import { AI_REVIEW_LEDGER_READ, selectLedgerComment } from "../../lib/ai-review-rounds";
import { demotionReading, VERIFIER_GROUP_SIZE } from "../../lib/finding-jury";

export const REFUSED = 2;
/** Standard deviations the gain must clear above the noise expectation. */
export const NOISE_SIGMAS = 2;
/** Fewest distinct findings and pull requests before any filter is read. */
export const MIN_FINDINGS = 30;
export const MIN_PULLS = 10;
/**
 * Fewest stable drops before an arm can read EFFECT. One finding is a
 * reading, not a rate, and the noise band is computed on a different set.
 */
export const MIN_STABLE = 3;
export const LEDGER_MARKER = "rungate:ai-review-ledger:v1";

export interface VotedFinding {
  pr: number;
  run: string | null;
  round: number | null;
  sha: string | null;
  file: string;
  line: number | null;
  severity: string | null;
  existenceClaim: boolean;
  /** One entry per verifier: did that verifier say the finding is real. */
  votes: boolean[];
}

export interface Corpus {
  provenance: {
    repo: string;
    /** Pull requests whose ledger comment was read. */
    pullsRead: number;
    /** Pull requests whose ledger was present but could not be read whole (ambiguous, a missing part, bad JSON): left out, counted here. */
    pullsUnreadable?: number;
    /** The merged pull requests listed (the window), ascending; `pullsRead` and `pullsUnreadable` say how many of them held a readable ledger. */
    pullNumbers: number[];
    command: string;
  };
  findings: VotedFinding[];
}

// ---------------------------------------------------------------------------
// Reading the ledger
// ---------------------------------------------------------------------------

/**
 * Every finding in a ledger comment body that carries a `votes` array. A
 * finding with `votes: null` is a round the group did not vote on and is not in
 * the population. An unreadable body yields nothing, and the caller counts it.
 */
export function votedFindingsFromLedger(pr: number, body: string): VotedFinding[] {
  return parseLedgerVotes(pr, body) ?? [];
}

/** As `votedFindingsFromLedger`, but `null` when the body cannot be read as a ledger at all. */
export function parseLedgerVotes(pr: number, body: string): VotedFinding[] | null {
  const m = /```json\s*\n([\s\S]*?)\n```/.exec(body);
  if (m === null) return null;
  let ledger: { rounds?: unknown };
  try {
    ledger = JSON.parse(m[1] ?? "") as { rounds?: unknown };
  } catch {
    return null;
  }
  if (typeof ledger !== "object" || ledger === null || !Array.isArray(ledger.rounds)) return null;
  // A ledger that dropped earlier rounds is an incomplete population: unreadable, so the caller counts it.
  if ((ledger as { truncated?: unknown }).truncated !== undefined && (ledger as { truncated?: unknown }).truncated !== 0) return null;
  const out: VotedFinding[] = [];
  for (const round of ledger.rounds as Record<string, unknown>[]) {
    if (typeof round !== "object" || round === null || !Array.isArray(round.findings)) continue;
    for (const f of round.findings as Record<string, unknown>[]) {
      if (typeof f !== "object" || f === null || !Array.isArray(f.votes)) continue;
      const votes = (f.votes as ({ real?: unknown } | null)[]).map(v => v?.real);
      if (votes.some(v => typeof v !== "boolean")) continue;
      out.push({
        pr,
        run: typeof round.run === "string" ? round.run : null,
        round: typeof round.round === "number" ? round.round : null,
        sha: typeof round.sha === "string" ? round.sha : null,
        file: String(f.file ?? ""),
        line: typeof f.line === "number" ? f.line : null,
        severity: typeof f.severity === "string" ? f.severity : null,
        existenceClaim: f.existenceClaim === true,
        votes: votes as boolean[],
      });
    }
  }
  return out;
}

/**
 * One finding per pull request, file, line and place among the findings of
 * that round at that line: a later round re-raising it is not a new draw, and
 * two findings one round makes at one line are two findings.
 */
export function distinctFindings(findings: readonly VotedFinding[]): VotedFinding[] {
  const seen = new Set<string>();
  const inRound = new Map<string, number>();
  const out: VotedFinding[] = [];
  for (const f of findings) {
    const at = `${f.pr}\0${f.run}\0${f.round}\0${f.file}\0${f.line}`;
    const ordinal = inRound.get(at) ?? 0;
    inRound.set(at, ordinal + 1);
    const key = `${f.pr}\0${f.file}\0${f.line}\0${ordinal}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(f);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Filters
// ---------------------------------------------------------------------------

export interface FilterArm {
  name: string;
  /** What the rule says, for the report. */
  rule: string;
  /** Drop on this many real votes of a group of `k`. Pure of everything else. */
  dropsOn: (realVotes: number, k: number, existenceClaim: boolean) => boolean;
  /**
   * The rule is gated on `existenceClaim`. A population holding none cannot
   * exercise it, so the arm reads UNMEASURED there, not WITHIN_NOISE.
   */
  needsExistenceClaim?: boolean;
}

const asVotes = (real: number, k: number) =>
  Array.from({ length: k }, (_, i) => ({ verifier: `verifier-${i + 1}`, real: i < real, reason: "" }));

export const FILTERS: readonly FilterArm[] = [
  {
    name: "deployed-demotion",
    rule:
      "an existence claim every verifier calls not real (lib/finding-jury.ts demotionReading, " +
      "#3717). The absent-at-head-and-base half is not in the ledger, so this arm is an upper " +
      "bound on what the deployed filter drops.",
    dropsOn: (real, k, existenceClaim) => existenceClaim && demotionReading(asVotes(real, k)).demote,
    needsExistenceClaim: true,
  },
  {
    name: "unanimous-not-real",
    rule: "any finding every verifier calls not real, existence claim or not",
    dropsOn: (real, k) => demotionReading(asVotes(real, k)).demote,
  },
  {
    name: "majority-not-real",
    rule: "any finding most verifiers call not real (a larger ballot, CRC-B3's premise)",
    dropsOn: (real, k) => real * 2 < k,
  },
  {
    name: "unanimity-required",
    rule: "any finding a verifier called not real; keep only the unanimously real",
    dropsOn: (real, k) => real < k,
  },
];

// ---------------------------------------------------------------------------
// Variance
// ---------------------------------------------------------------------------

export type Label = "REAL" | "NOT_REAL";
/** The group's majority; a tie has none, so it is not scored. */
export function majorityOf(votes: readonly boolean[]): Label | null {
  const real = votes.filter(Boolean).length;
  if (real * 2 === votes.length) return null;
  return real * 2 > votes.length ? "REAL" : "NOT_REAL";
}

/** Mass function of Binomial(k, p); index = the count. */
export function binomialPmf(k: number, p: number): number[] {
  const out: number[] = [];
  for (let i = 0; i <= k; i++) {
    let c = 1;
    for (let j = 1; j <= i; j++) c = (c * (k - i + j)) / j;
    out.push(c * p ** i * (1 - p) ** (k - i));
  }
  return out;
}

export interface DeviationReading {
  /** Deviant votes over all votes, or null when no vote deviated. */
  rate: number | null;
  deviant: number;
  votes: number;
  scored: number;
  unscored: number;
}

/**
 * The draw-to-draw rate: the share of votes that differ from their own
 * finding's majority. Findings with no majority (a tie) are left out and
 * counted.
 */
export function deviationRate(findings: readonly VotedFinding[]): DeviationReading {
  let deviant = 0;
  let votes = 0;
  let scored = 0;
  for (const f of findings) {
    const m = majorityOf(f.votes);
    if (m === null) continue;
    scored += 1;
    votes += f.votes.length;
    deviant += f.votes.filter(v => v !== (m === "REAL")).length;
  }
  return {
    rate: deviant === 0 ? null : deviant / votes,
    deviant,
    votes,
    scored,
    unscored: findings.length - scored,
  };
}

// ---------------------------------------------------------------------------
// The A/B
// ---------------------------------------------------------------------------

export type ArmVerdict = "EFFECT" | "WITHIN_NOISE" | "UNMEASURED";

export interface ArmReading {
  name: string;
  rule: string;
  verdict: ArmVerdict;
  /** Drops of findings the majority calls not real. */
  stable: number;
  /** Drops of findings the majority calls real. */
  variance: number;
  /** What noise alone drops on majority-real findings, and its deviation. */
  noiseDrops: number | null;
  noiseSigma: number | null;
  /** `noiseDrops + NOISE_SIGMAS * noiseSigma`, the bar `stable` must clear. */
  bar: number | null;
  detail: string;
}

export interface FilterAB {
  /** PARTIAL: the population was read but at least one arm (the deployed filter, when it holds no existence claim) could not be. */
  verdict: "MEASURED" | "PARTIAL" | "UNMEASURED";
  findings: number;
  pulls: number;
  groupSize: number;
  deviation: DeviationReading;
  arms: ArmReading[];
  detail: string[];
}

export function runFilterAB(
  all: readonly VotedFinding[],
  filters: readonly FilterArm[] = FILTERS,
): FilterAB {
  const distinct = distinctFindings(all);
  // Only the deployed group size: another size is another instrument.
  const findings = distinct.filter(f => f.votes.length === VERIFIER_GROUP_SIZE);
  const pulls = new Set(findings.map(f => f.pr)).size;
  const deviation = deviationRate(findings);
  const detail: string[] = [];
  if (findings.length !== distinct.length) {
    detail.push(
      `${distinct.length - findings.length} finding(s) with a group other than ${VERIFIER_GROUP_SIZE} ` +
        "verifiers were left out.",
    );
  }

  const unmeasured = (why: string): FilterAB => ({
    verdict: "UNMEASURED",
    findings: findings.length,
    pulls,
    groupSize: VERIFIER_GROUP_SIZE,
    deviation,
    detail: [...detail, why],
    arms: filters.map(f => ({
      name: f.name,
      rule: f.rule,
      verdict: "UNMEASURED",
      stable: 0,
      variance: 0,
      noiseDrops: null,
      noiseSigma: null,
      bar: null,
      detail: why,
    })),
  });

  if (findings.length < MIN_FINDINGS || pulls < MIN_PULLS) {
    return unmeasured(
      `${findings.length} voted finding(s) over ${pulls} pull request(s) is below the ` +
        `${MIN_FINDINGS} and ${MIN_PULLS} a reading needs; UNMEASURED, not neutral.`,
    );
  }
  if (deviation.rate === null) {
    return unmeasured(
      "no verifier deviated from its finding's majority, so the draw-to-draw rate is UNMEASURED. " +
        "A variance of zero here would be zero by construction, not a bound.",
    );
  }
  const r = deviation.rate;
  const k = VERIFIER_GROUP_SIZE;
  const scored = findings.filter(f => majorityOf(f.votes) !== null);

  const arms = filters.map((filter): ArmReading => {
    let stable = 0;
    let variance = 0;
    let noiseDrops = 0;
    let noiseVar = 0;
    for (const f of scored) {
      const real = f.votes.filter(Boolean).length;
      const majorityReal = majorityOf(f.votes) === "REAL";
      const drops = filter.dropsOn(real, k, f.existenceClaim);
      if (drops) {
        if (majorityReal) variance += 1;
        else stable += 1;
      }
      if (!majorityReal) continue;
      // Majority-real: each vote is real with probability 1 - r.
      const pmf = binomialPmf(k, 1 - r);
      let p = 0;
      for (let c = 0; c <= k; c++) if (filter.dropsOn(c, k, f.existenceClaim)) p += pmf[c] ?? 0;
      noiseDrops += p;
      noiseVar += p * (1 - p);
    }
    const noiseSigma = Math.sqrt(noiseVar);
    const bar = noiseDrops + NOISE_SIGMAS * noiseSigma;
    if (filter.needsExistenceClaim && !scored.some(f => f.existenceClaim)) {
      return {
        name: filter.name,
        rule: filter.rule,
        verdict: "UNMEASURED",
        stable: 0,
        variance: 0,
        noiseDrops: null,
        noiseSigma: null,
        bar: null,
        detail:
          "the rule drops only existence claims and this population holds none, so it could not " +
          "have dropped anything: UNMEASURED, not 'no effect'.",
      };
    }
    const verdict: ArmVerdict = stable >= MIN_STABLE && stable > bar ? "EFFECT" : "WITHIN_NOISE";
    return {
      name: filter.name,
      rule: filter.rule,
      verdict,
      stable,
      variance,
      noiseDrops,
      noiseSigma,
      bar,
      detail:
        `drops ${stable} the majority calls not real and ${variance} it calls real; ` +
        `sampling noise alone drops ${noiseDrops.toFixed(2)} (sd ${noiseSigma.toFixed(2)}) ` +
        `of the majority-real, so the gain must exceed ${bar.toFixed(2)} and reach ${MIN_STABLE}.`,
    };
  });

  const partial = arms.some(a => a.verdict === "UNMEASURED");
  return { verdict: partial ? "PARTIAL" : "MEASURED", findings: findings.length, pulls, groupSize: k, deviation, arms, detail };
}

export function renderFilterAB(ab: FilterAB, corpus: Corpus["provenance"]): string {
  const deployed = ab.arms.find(a => a.name === "deployed-demotion");
  const deployedNote = deployed === undefined ? "" : `; deployed filter (${deployed.name}): ${deployed.verdict}`;
  const lines = [
    `CRC-B6 filter A/B: ${ab.verdict}${deployedNote}`,
    `source: ${corpus.repo}, ${corpus.pullsRead} merged pull request(s) read${corpus.pullsUnreadable ? `, ${corpus.pullsUnreadable} left out as unreadable` : ""} (#${corpus.pullNumbers[0]}..#${corpus.pullNumbers.at(-1)}), \`${corpus.command}\``,
    `population: ${ab.findings} distinct voted finding(s) over ${ab.pulls} pull request(s), groups of ${ab.groupSize}`,
    ab.deviation.rate === null
      ? "draw-to-draw rate: UNMEASURED (no verifier deviated)"
      : `draw-to-draw rate: ${ab.deviation.deviant} deviant of ${ab.deviation.votes} votes = ${ab.deviation.rate.toFixed(4)} over ${ab.deviation.scored} scored finding(s), ${ab.deviation.unscored} tied`,
    ...ab.detail,
    "arms (A = no filter, every finding keeps blocking; B = the filter):",
  ];
  for (const a of ab.arms) lines.push(`  ${a.name.padEnd(20)}${a.verdict.padEnd(14)}${a.detail}`);
  lines.push(
    "not measured here: whether a dropped finding was real. Votes are the group's judgement, " +
      "not ground truth; the outcome side is outcomes.ts.",
  );
  return `${lines.join("\n")}\n`;
}

// ---------------------------------------------------------------------------
// Live read and CLI
// ---------------------------------------------------------------------------

function gh(args: string[]): string {
  const r = spawnSync("gh", args, { encoding: "utf-8", maxBuffer: 256 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`gh ${args.join(" ")} exited ${r.status}: ${r.stderr}`);
  return r.stdout;
}

/** Read the ledgers of the last `limit` merged pull requests through `gh`. */
export function readLive(repo: string, limit: number): Corpus {
  const pulls = JSON.parse(
    gh(["pr", "list", "-R", repo, "--state", "merged", "--limit", String(limit), "--json", "number"]),
  ) as { number: number }[];
  const numbers = pulls.map(p => p.number).sort((a, b) => a - b);
  const findings: VotedFinding[] = [];
  let pullsRead = 0;
  let pullsUnreadable = 0;
  for (const n of numbers) {
    const raw = gh(["api", "--paginate", `repos/${repo}/issues/${n}/comments`, "--jq", ".[] | {id, body, login: .user.login, type: .user.type} | tojson"]);
    const comments = raw.split("\n").filter(l => l.trim() !== "").map(l => JSON.parse(l) as { id: unknown; body: unknown; login: unknown; type: unknown });
    // The repository's own selection: bot author only, split ledgers joined, ambiguity refused.
    const sel = selectLedgerComment(comments);
    if (sel.status !== AI_REVIEW_LEDGER_READ) {
      if (sel.status !== "AI_REVIEW_LEDGER_ABSENT") pullsUnreadable += 1;
      continue;
    }
    const got = parseLedgerVotes(n, sel.comment.body);
    if (got === null) {
      pullsUnreadable += 1;
      continue;
    }
    pullsRead += 1;
    findings.push(...got);
  }
  return {
    provenance: {
      repo,
      pullsRead,
      pullsUnreadable,
      pullNumbers: numbers,
      command: `bun evals/ai-review-control/filter-ab.ts --live --repo ${repo} --limit ${limit}`,
    },
    findings,
  };
}

export const CORPUS_PATH = new URL("./filter-ab-corpus.json", import.meta.url).pathname;

export function readCorpus(path: string = CORPUS_PATH): Corpus | null {
  if (!existsSync(path)) return null;
  return JSON.parse(readFileSync(path, "utf-8")) as Corpus;
}

export function main(argv: string[]): number {
  const arg = (name: string): string | undefined => {
    const at = argv.indexOf(name);
    return at === -1 ? undefined : argv[at + 1];
  };
  let corpus: Corpus | null;
  if (argv.includes("--live")) {
    const repo = arg("--repo");
    if (repo === undefined) {
      process.stderr.write("usage: filter-ab.ts [--live --repo <owner/name> [--limit N] [--write-corpus <file>]] [--corpus <file>]\n");
      return REFUSED;
    }
    corpus = readLive(repo, Number(arg("--limit") ?? "100"));
    const out = arg("--write-corpus");
    if (out !== undefined) writeFileSync(out, `${JSON.stringify(corpus, null, 1)}\n`);
  } else {
    corpus = readCorpus(arg("--corpus") ?? CORPUS_PATH);
  }
  if (corpus === null) {
    process.stderr.write("no corpus: UNMEASURED. Read one with --live --repo <owner/name> --write-corpus <file>.\n");
    return REFUSED;
  }
  const ab = runFilterAB(corpus.findings);
  process.stdout.write(renderFilterAB(ab, corpus.provenance));
  return ab.verdict === "MEASURED" ? 0 : REFUSED;
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
