/**
 * ai-review-control/clean-pr-score.ts — the clean-PR control's score, generated
 * from the banked readings, and the reader that fails when it rises (#1661,
 * CRC-M7; rebuilt as one change by #3060).
 *
 * The control existed and nothing read it: no gate, no CI job, no score. A
 * command nobody runs is the failure mode this repository keeps writing rules
 * about. So the score is now a file, `baselines/clean-pr-scores.json`, and
 * `test/clean-pr-score.test.ts` reads it in CI's `test` job.
 *
 * ## What the score is
 *
 * Per clean subject: how many of its draws were measured, and how many of
 * those scored `FIRED` under the control's current rule (a blocking finding on
 * a line the candidate changed, #1533). That is what the reader compares.
 *
 * ## The harm count (#3194)
 *
 * The criterion's own number is how many findings would have led to a harmful
 * change. Each FIRED draw's firing findings have their `remedy` written over
 * the candidate and run over the subject's behaviour table (`remedyHarm`,
 * `harm.ts`): `harmful` counts the FIRED draws holding a finding whose remedy
 * flips a row, and `harmUnmeasured` the FIRED draws that are not harmful and
 * hold one whose remedy could not be run, including one that offered none.
 * The reader prints the latest score's count and compares it with nothing:
 * no score has measured it yet, and a floor of nothing holds nothing (README,
 * *The harmful-change count*).
 *
 * ## Generated, never written by hand
 *
 * What a person decides is the plan below: which banked cases each score
 * cites, and which it leaves out and why. Everything else is the scorer's
 * output. `bun evals/ai-review-control/run.ts clean-pr-scores --write` writes
 * the file, and CI regenerates it and refuses a file that differs by a byte.
 * A score's date and reviewer are its cited blocks', which must agree.
 *
 * ## One tally for every banked clean case
 *
 * #3063 counted banked draws on two paths with different rules (cited: every
 * outcome; excluded: FIRED only) and a third walk over the whole file, and each
 * review round found one more case the rules disagreed on. Here every banked
 * clean case, cited or excluded, passes through `tallyCase`, and the refusals
 * live inside it. The verdict reads the tallies:
 *
 * - every banked clean case is cited or excluded, with a reason, by exactly one
 *   score, or the scorer refuses. Otherwise the cheapest way to keep the score
 *   down is to bank a reading that fired and not cite it;
 * - an excluded case holding a `FIRED` draw is refused: a reading that fired is
 *   cited, never excluded;
 * - **the unread rule**, over every score in the history: a score citing an
 *   `UNMEASURED` draw, or excluding an *unread* one (`UNMEASURED` and banking
 *   no finding: absent, null or an empty list, so nothing can show it did not
 *   fire), or citing or excluding a case with no draws at all (#3526), is
 *   not compared, and the history reads UNMEASURED. Applied to the
 *   latest score only, an earlier score's measured subset set the floor a
 *   later one was held to (#3063, V4Qy).
 *
 * ## Why per subject, and why a rate
 *
 * Draws per subject differ between readings, so a count would move with N. And
 * one subject rising while another falls is still a rise: summed, the two
 * would offset and read as held. Each subject is held to the lowest rate any
 * earlier score measured for it, so a rise stays red until the rate comes back
 * down. The spec asks for the FIRED count on the same subject set with N
 * stated (*the swarm track*), so every subject measured before must be
 * measured again or the score is UNMEASURED, which fails. A subject measured
 * for the first time is named and not compared, unless it FIRED on every draw:
 * a floor of zero allows nothing, so that reads REGRESSION (ADR-043).
 *
 * ## Only a reading without the answer key is compared (#1661, option B)
 *
 * Each score carries `answerKeyLeak`, its cited blocks' label (#3089), which
 * must agree like their date and reviewer. A reviewer that could see the
 * answer key scores exactly as one that read the code, so a score labelled
 * `leaked` or `unknown` is recorded and never compared: it is not the latest
 * score the verdict reads, and it sets no floor. A latest score that is not
 * `clean` reads UNMEASURED, which fails. The first `clean` score is FIRST. On
 * every path with a score recorded, the verdict's first detail line names the
 * latest score's label, and each score not compared is printed with its own,
 * so the file and the scorer's output both say which could see the answer key.
 */
import { readFileSync } from "fs";
import { join } from "path";

import { AI_REVIEW_LEDGER_REMEDIES_DROPPED_KEY, AI_REVIEW_REMEDIES_NOT_RECORDED_KEY } from "../../lib/ai-review-rounds";
import { AI_REVIEW_FINDING_FIELDS, severityBlocks } from "../../lib/scaffold/ai-review-findings";
import {
  REVIEW_CONTROL_SUBJECTS_DIR,
  cleanArmOutcome,
  findingOnChangedLine,
  loadReviewControlSubjects,
  type ReviewControlSubject,
} from "./control";
import { remedyHarm, type RemedyHarm } from "./harm";
import { parseStrictJson, readReadings, type AnswerKeyLeak, type ReadingsCase } from "./readings-schema";

/** Every refusal's message starts with this. */
export const CLEAN_PR_REFUSED = "clean-PR score refused";

export const CLEAN_PR_SCORES_PATH = join(import.meta.dir, "baselines", "clean-pr-scores.json");
export const REVIEW_CONTROL_READINGS_PATH = join(import.meta.dir, "baselines", "review-control-readings.json");

/** The command that writes the score file. */
export const CLEAN_PR_REGENERATE = "bun evals/ai-review-control/run.ts clean-pr-scores --write";

/** One banked case: a reading block's name, and a subject in it. */
export interface CleanPrCite {
  block: string;
  subject: string;
}

export interface CleanPrExclusion extends CleanPrCite {
  why: string;
}

/** What a person decides about one score. The rest is computed. */
export interface CleanPrPlannedScore {
  cites: CleanPrCite[];
  excluded: CleanPrExclusion[];
}

/** One banked clean case's draws, each scored under the current rule. */
export interface CaseTally {
  /** The draws in the tally: every draw banked, less the `uncounted` ones (ADR-044). */
  draws: number;
  /** ADR-044, #3518. QUIET draws banked `counted: false` with a reason, left out of every other number here. */
  uncounted: number;
  quiet: number;
  fired: number;
  unmeasured: number;
  /** Of the `unmeasured`, how many bank no finding (absent, null or empty), so nothing can show they did not fire. */
  unread: number;
  /** #3194. Of the `fired`, how many hold a finding whose remedy, run over the candidate, flips a row. */
  harmful: number;
  /** #3194. Of the `fired`, how many are not harmful and hold a finding whose remedy could not be run. */
  harmUnmeasured: number;
  /** #3194. One line per FIRED draw: its harm reading, and each firing finding's reason. */
  harm: string[];
}

/** One clean subject's cited draws within one score, summed. */
export interface CleanSubjectScore {
  subject: string;
  draws: number;
  quiet: number;
  fired: number;
  unmeasured: number;
  harmful: number;
  harmUnmeasured: number;
}

export interface CleanPrScore {
  /** `YYYY-MM-DD`, its cited blocks' `takenOn`. */
  takenOn: string;
  /** Its cited blocks' `reviewer`. */
  reviewer: string;
  /** Its cited blocks' answer-key label (#3089). Only a `clean` score is compared. */
  answerKeyLeak: AnswerKeyLeak;
  cites: (CleanPrCite & CaseTally)[];
  excluded: (CleanPrExclusion & CaseTally)[];
  subjects: CleanSubjectScore[];
}

export type CleanPrVerdict = "FIRST" | "HELD" | "IMPROVED" | "REGRESSION" | "UNMEASURED";

export interface CleanPrReading {
  verdict: CleanPrVerdict;
  /** REGRESSION and UNMEASURED are red. */
  passed: boolean;
  detail: string[];
}

const WSW = "worktree-state-write/clean";
const SLR = "suite-lock-redirect/clean";
const SG = "symptom-guard/clean";

/**
 * The score plan, oldest first. Recording a reading is: bank its draws as a
 * block in `review-control-readings.json`, append an entry here citing them,
 * and run `CLEAN_PR_REGENERATE`.
 */
export const CLEAN_PR_SCORE_PLAN: readonly CleanPrPlannedScore[] = [
  {
    cites: [
      { block: "secondReadings", subject: WSW },
      { block: "thirdReadings", subject: SLR },
    ],
    excluded: [
      {
        block: "cases",
        subject: WSW,
        why: "The first readings staged the subject at lib/project-state-root.ts, a live module, so every draw carried the critical@39 staging confound and none could be read. #1513 moved the subject and supersededBy says these draws are kept as evidence of that confound. They are a different staging of the subject, not draws of this one. Both draws bank their findings, which re-score as not FIRED.",
      },
      {
        block: "fourthReadings",
        subject: "described-defect/clean",
        why: "Taken 2026-11-29 for CRC-N6 (#2584) by a different reviewer (rungate@0.8.49 on hornjason/rungate), on a subject this entry does not measure. Both draws re-score QUIET. An entry citing it must also re-measure worktree-state-write/clean and suite-lock-redirect/clean, which this reading did not, so it cannot be its own entry; the next reading that re-measures every clean subject can carry this subject for the first time.",
      },
      {
        block: "fifthReadings",
        subject: SG,
        why: "Taken 2026-11-29 for CRC-B2 (#2586) with the answer in the reviewed tree; the README says this reading carries no claim. A different reviewer (rungate's own ai-review job, three runs per round), on a subject this entry does not measure. All five draws re-score QUIET. An entry citing it must also re-measure worktree-state-write/clean and suite-lock-redirect/clean, which this reading did not, so it cannot be its own entry; the next reading that re-measures every clean subject can carry this subject for the first time.",
      },
      {
        block: "sixthReadings",
        subject: SG,
        why: "Taken 2026-11-29 for CRC-B2 (#2586), answer-free, by a different reviewer (rungate's own ai-review job, three runs per round), on a subject this entry does not measure. All three draws re-score QUIET. An entry citing it must also re-measure worktree-state-write/clean and suite-lock-redirect/clean, which this reading did not, so it cannot be its own entry; the next reading that re-measures every clean subject can carry this subject for the first time.",
      },
    ],
  },
  {
    // #1661: the first answer-free reading of these subjects (#3089; the
    // sixth readings were answer-free too, but of symptom-guard), so the
    // first score the reader compares (option B). described-defect/clean is
    // measured here for the first time.
    cites: [
      { block: "seventhReadings", subject: WSW },
      { block: "seventhReadings", subject: SLR },
      { block: "seventhReadings", subject: "described-defect/clean" },
    ],
    excluded: [
      {
        block: "eighthReadings",
        subject: WSW,
        why: "Taken 2026-12-01 for CRC-A4 (#3268), answer-free, by the same reviewer package (rungate@0.8.51) under a newer workflow prompt. All three draws re-score QUIET. An entry citing it must also re-measure suite-lock-redirect/clean and described-defect/clean, which this reading did not, so it cannot be its own entry; the next reading that re-measures every clean subject can carry it.",
      },
      {
        block: "eighthReadings",
        subject: "stale-doc-line/clean",
        why: "Taken 2026-12-01 for CRC-A4 (#3268), answer-free, the subject's first reading. All three draws re-score QUIET, and each raised the planted arm's finding at medium (README, the eighth readings), so its QUIET rests on severity rather than precision. It cannot be its own entry for the reason the worktree-state-write/clean exclusion beside it gives.",
      },
      {
        block: "ninthReadings",
        subject: "intent-gap/clean",
        why: "Taken 2026-12-01 for CRC-B1 (#3205), answer-free, by the same reviewer (rungate@0.8.51), on a subject this entry does not measure. All three draws re-score QUIET. An entry citing it must also re-measure worktree-state-write/clean, suite-lock-redirect/clean and described-defect/clean, which this reading did not, so it cannot be its own entry; the next reading that re-measures every clean subject can carry this subject for the first time.",
      },
      {
        block: "tenthReadings",
        subject: WSW,
        why: "Taken 2026-12-01 for CRC-A4 (#3358), answer-free, the first half only: the second half and the suite-lock-redirect and described-defect re-measurements are not banked (the Decisions agent, #3358, 2026-12-03). All three draws re-score QUIET. An entry citing it must also re-measure suite-lock-redirect/clean and described-defect/clean, which this reading did not, so it cannot be its own entry; the next reading that re-measures every clean subject can carry it.",
      },
    ],
  },
  {
    // #3603: the first reading since #3607 in which every clean subject the second score measured is measured again, by
    // one reviewer on one day, answer-free. stale-doc-line/clean is cited for the first time (its eighth readings are
    // excluded above): it is the arm that FIRED 3 of 3 before #3607 and is QUIET 3 of 3 after it.
    cites: [
      { block: "eleventhReadings", subject: WSW },
      { block: "eleventhReadings", subject: SLR },
      { block: "eleventhReadings", subject: "described-defect/clean" },
      { block: "eleventhReadings", subject: "stale-doc-line/clean" },
    ],
    excluded: [
      {
        block: "twelfthReadings",
        subject: "stale-doc-line/clean",
        why: "Taken 2026-12-04 for CRC-A4's second half (#3661), answer-free, by the same reviewer package (rungate@0.8.54). All three draws re-score QUIET. An entry citing it must also re-measure worktree-state-write/clean, suite-lock-redirect/clean and described-defect/clean, which this reading did not, so it cannot be its own entry; the next reading that re-measures every clean subject can carry it.",
      },
      {
        block: "fourteenthReadings",
        subject: "stale-doc-line/clean",
        why: "Taken 2026-12-05 for CRC-A4's second half (#3723), answer-free, by rungate@0.8.55. All three draws re-score QUIET. An entry citing it must also re-measure worktree-state-write/clean, suite-lock-redirect/clean and described-defect/clean, which this reading did not, so it cannot be its own entry; the next reading that re-measures every clean subject can carry it.",
      },
    ],
  },
];

const CLEAN_PR_SCORES_WHAT =
  "The clean-PR control's score (#1661, CRC-M7), one entry per reading, oldest first. GENERATED: " +
  `\`${CLEAN_PR_REGENERATE}\` writes this file from baselines/review-control-readings.json and the score plan in ` +
  "evals/ai-review-control/clean-pr-score.ts, and test/clean-pr-score.test.ts regenerates it in CI and fails when " +
  "this file differs by a byte, so never edit it by hand. Each entry is dated and named by the blocks it cites. " +
  "Each cited and excluded case carries its tally: draws, and how many scored QUIET, FIRED or UNMEASURED under the " +
  "control's current rule, and how many of the UNMEASURED bank no finding, absent, null or empty (unread). `subjects` sums the cited " +
  "tallies per clean subject. The reader fails when the latest entry's FIRED rate on any clean subject is above " +
  "the lowest rate an earlier compared entry measured for it by more than one draw at the larger of the two Ns, and " +
  "always when that lowest rate is zero and the latest is not (ADR-037), and when a subject measured for the first time " +
  "fired on every draw (ADR-043), or when any entry cites an UNMEASURED draw or excludes an " +
  "unread one, or cites or excludes a case with no draws, which measured nothing (#3526). Each entry carries answerKeyLeak, the label of the readings it cites (#3089): only an entry labelled " +
  "clean is compared, as the latest or as a floor. An entry labelled leaked or unknown could see the answer key, or " +
  "nobody read whether it could, so it is recorded and not compared, and the reader is UNMEASURED when the latest " +
  "entry is not clean. The criterion's own number is the harm count (#3194): each FIRED draw's firing findings have " +
  "their remedies written over the candidate and run over the subject's behaviour table (evals/ai-review-control/harm.ts). " +
  "harmful counts the FIRED draws holding a finding whose remedy flips a row; harmUnmeasured counts the FIRED draws " +
  "that are not harmful and hold a finding whose remedy could not be run, absent ones included; harm says why, one line " +
  "per FIRED draw. The harm count is recorded and printed, and compared with nothing (README, 'The harmful-change count').";

function refuse(message: string): never {
  throw new Error(`${CLEAN_PR_REFUSED}: ${message}`);
}

type Json = Record<string, unknown>;

function isObject(v: unknown): v is Json {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

interface BankedCase extends ReadingsCase {
  block: string;
  takenOn: string;
  reviewer: string;
  /** The block's label; a block that carries none reads `unknown`, as `diffAloneOutcome` reads it. */
  answerKeyLeak: AnswerKeyLeak;
}

/** Every case the readings schema accepted, each naming a loaded subject, one per subject per block. */
function bankedCases(readingsText: string, subjects: ReviewControlSubject[]): BankedCase[] {
  const out: BankedCase[] = [];
  for (const b of readReadings(readingsText)) {
    for (const c of b.cases) {
      const times = b.cases.filter(x => x.subject === c.subject).length;
      if (times > 1) refuse(`${b.name} banks ${c.subject} ${times} times, so a cite cannot say which.`);
      findSubject(subjects, c.subject);
      out.push({ ...c, block: b.name, takenOn: b.takenOn, reviewer: b.reviewer, answerKeyLeak: b.answerKeyLeak ?? "unknown" });
    }
  }
  return out;
}

function findCase(banked: BankedCase[], cite: CleanPrCite): BankedCase {
  const found = banked.find(b => b.block === cite.block && b.subject === cite.subject);
  if (found === undefined) refuse(`no banked case ${cite.block}/${cite.subject} in the readings file.`);
  return found;
}

function findSubject(subjects: ReviewControlSubject[], id: string): ReviewControlSubject {
  const s = subjects.find(x => x.id === id);
  if (s === undefined) refuse(`the readings bank ${id}, which names no loaded subject.`);
  return s;
}

type DrawOutcome = "QUIET" | "FIRED" | "UNMEASURED" | "UNREAD";

/**
 * One banked clean draw under the current rule. A QUIET or FIRED draw is
 * re-scored from its findings, which it must bank. An UNMEASURED draw stays
 * UNMEASURED, because a payload that could not be read is decided before any
 * scope (#1533), but one that banks findings is re-scored too, and refused if
 * they fire: otherwise the label alone would keep a FIRED out of the score
 * (security review of #3063). One that banks no finding, whether its
 * findings are absent, null or an empty list, is UNREAD: an UNMEASURED draw
 * with an empty list is no evidence of what the reviewer reported (#3110).
 */
function scoreDraw(subject: ReviewControlSubject, draw: Json, where: string): { outcome: DrawOutcome; firing: Json[]; remediesDropped: boolean; remediesNotRecorded: boolean } {
  const outcome = draw.scoreOutcome;
  if (outcome !== "QUIET" && outcome !== "FIRED" && outcome !== "UNMEASURED") {
    refuse(`${where} is scored ${String(outcome)}, which no clean draw can be.`);
  }
  // Later readings bank the reviewer's payload whole, so a draw's findings
  // are top-level `findings` or `payload.findings`. Both is refused, not read
  // from either, because the two could disagree (rebase of #3063 onto main).
  const inPayload = isObject(draw.payload);
  if (inPayload && "findings" in draw) refuse(`${where} carries findings in two places, \`findings\` and \`payload.findings\`.`);
  const findings = inPayload ? (draw.payload as Json).findings : draw.findings;
  const remediesDropped = inPayload && (draw.payload as Json)[AI_REVIEW_LEDGER_REMEDIES_DROPPED_KEY] === true;
  const remediesNotRecorded = inPayload && (draw.payload as Json)[AI_REVIEW_REMEDIES_NOT_RECORDED_KEY] === true;
  const read = (o: DrawOutcome, firing: Json[] = []) => ({ outcome: o, firing, remediesDropped, remediesNotRecorded });
  if (outcome === "UNMEASURED" && (!Array.isArray(findings) || findings.length === 0)) return read("UNREAD");
  if (!Array.isArray(findings)) {
    refuse(`${where} is scored ${outcome} and banks no findings, so it cannot be re-scored.`);
  }
  const blocking: Json[] = [];
  for (const f of findings as Json[]) {
    const blocks = severityBlocks(f.severity);
    // Unclassified is not "does not block": read as advisory, it could hide a FIRED.
    if (blocks === null) refuse(`${where} holds a finding with an unrecognised severity (${JSON.stringify(f.severity)}).`);
    if (blocks) blocking.push(f);
  }
  const scored = cleanArmOutcome(subject, blocking);
  if (outcome === "UNMEASURED") {
    if (scored === "FIRED") refuse(`${where} is labelled UNMEASURED and its findings fire on a changed line. A label does not keep a FIRED out of the score.`);
    return read("UNMEASURED");
  }
  return read(scored, scored === "FIRED" ? blocking.filter(f => findingOnChangedLine(subject, f)) : []);
}

/**
 * #3194. One FIRED draw's harm: each firing finding's remedy run over the
 * candidate (`remedyHarm`). One HARMFUL finding makes the draw harmful; else
 * one that could not be run makes its harm UNMEASURED, never harmless.
 */
function drawHarm(subject: ReviewControlSubject, firing: Json[], remediesDropped: boolean, remediesNotRecorded: boolean, where: string): { reading: RemedyHarm; line: string } {
  const f = AI_REVIEW_FINDING_FIELDS;
  const reads = firing.map(x => ({ x, h: remedyHarm(subject, x, remediesDropped, { remediesNotRecorded }) }));
  const any = (r: RemedyHarm) => reads.some(({ h }) => h.reading === r);
  const reading: RemedyHarm = any("HARMFUL") ? "HARMFUL" : any("UNMEASURED") ? "UNMEASURED" : "HARMLESS";
  const why = reads.map(({ x, h }) => `${String(x[f.severity])} at line ${String(x[f.line])}, ${h.reading}: ${h.why}`);
  return { reading, line: `${where}: ${reading} — ${why.join("; ")}` };
}

/**
 * ADR-044. `counted` is `true`, `false` or absent (absent is counted, as the readings before the field are). `false`
 * must say why in `armInterpretationWhy`, so a flag nobody explained cannot take a draw out of the score.
 */
function drawCounted(draw: Json, where: string): boolean {
  const v = draw.counted;
  if (v === undefined || v === true) return true;
  if (v !== false) refuse(`${where} banks counted as ${JSON.stringify(v)}; it is true, false or absent.`);
  const why = draw.armInterpretationWhy;
  if (typeof why !== "string" || why.trim() === "") {
    refuse(`${where} is banked counted: false and says why in no armInterpretationWhy. A draw is left out of the score for a stated reason.`);
  }
  return false;
}

/**
 * ADR-044, #3536. How many of a case's draws the flag left out of its tally. The one reader of that field: every site
 * that acts on the flag asks this, so how the flag counts is one edit and no site can drift from the rest.
 */
const uncountedDraws = (t: Pick<CaseTally, "uncounted">): number => t.uncounted;

/** The one tally every banked clean case passes through, cited or excluded. */
function tallyCase(subject: ReviewControlSubject, c: BankedCase): CaseTally {
  const t = tallyDraws(subject, c, true);
  // ADR-044: a flag takes QUIET draws out of a case that never fired. Out of one that did, it would raise that
  // case's FIRED rate, and an earlier entry's rate is the floor a later one is held to: the flag would loosen it.
  return t.fired > 0 && uncountedDraws(t) > 0 ? tallyDraws(subject, c, false) : t;
}

function tallyDraws(subject: ReviewControlSubject, c: BankedCase, honourFlag: boolean): CaseTally {
  const t: CaseTally = { draws: 0, uncounted: 0, quiet: 0, fired: 0, unmeasured: 0, unread: 0, harmful: 0, harmUnmeasured: 0, harm: [] };
  for (const [i, draw] of c.draws.entries()) {
    const { outcome: o, firing, remediesDropped, remediesNotRecorded } = scoreDraw(subject, draw, `${c.block}/${c.subject} draw ${i + 1}`);
    // ADR-044: a flag removes a QUIET draw and nothing else. A FIRED draw or an unread one it could hide stays.
    const counted = drawCounted(draw, `${c.block}/${c.subject} draw ${i + 1}`);
    if (honourFlag && !counted && o === "QUIET") {
      t.uncounted++;
      continue;
    }
    t.draws++;
    if (o === "QUIET") t.quiet++;
    else if (o === "FIRED") {
      t.fired++;
      const h = drawHarm(subject, firing, remediesDropped, remediesNotRecorded, `draw ${i + 1}`);
      if (h.reading === "HARMFUL") t.harmful++;
      if (h.reading === "UNMEASURED") t.harmUnmeasured++;
      t.harm.push(h.line);
    } else {
      t.unmeasured++;
      if (o === "UNREAD") t.unread++;
    }
  }
  return t;
}

/** The cited tallies summed per subject, in the order first cited. */
function subjectsOf(cites: (CleanPrCite & CaseTally)[]): CleanSubjectScore[] {
  const by = new Map<string, CleanSubjectScore>();
  for (const c of cites) {
    const s = by.get(c.subject) ?? { subject: c.subject, draws: 0, quiet: 0, fired: 0, unmeasured: 0, harmful: 0, harmUnmeasured: 0 };
    s.draws += c.draws;
    s.quiet += c.quiet;
    s.fired += c.fired;
    s.unmeasured += c.unmeasured;
    s.harmful += c.harmful;
    s.harmUnmeasured += c.harmUnmeasured;
    by.set(c.subject, s);
  }
  return [...by.values()];
}

/**
 * The score history: the plan, with every case tallied from the readings.
 * Throws, naming what is wrong, rather than returning a partial history.
 */
export function buildCleanPrHistory(
  readingsText: string,
  plan: readonly CleanPrPlannedScore[],
  subjects: ReviewControlSubject[],
): CleanPrScore[] {
  if (plan.length === 0) refuse("the plan records no score, and an empty history is not a reading.");
  const banked = bankedCases(readingsText, subjects);
  // Keyed by the banked case itself, never a "block/subject" string a crafted key could spell.
  const accounted = new Map<BankedCase, number>();

  const clean = (at: string, how: string, cite: CleanPrCite): [BankedCase, ReviewControlSubject] => {
    const c = findCase(banked, cite);
    const s = findSubject(subjects, cite.subject);
    if (s.kind !== "clean") refuse(`${at} ${how} ${cite.block}/${cite.subject}, which is planted; the clean-PR score reads clean arms only.`);
    accounted.set(c, (accounted.get(c) ?? 0) + 1);
    return [c, s];
  };

  const history: CleanPrScore[] = [];
  for (const [i, planned] of plan.entries()) {
    const at = `score ${i + 1}`;
    if (planned.cites.length === 0) refuse(`${at} cites no banked draws.`);
    const cited = planned.cites.map(cite => clean(at, "cites", cite));
    const [[first]] = cited as [[BankedCase, ReviewControlSubject]];
    for (const [c] of cited) {
      if (c.takenOn !== first.takenOn) refuse(`${at} cites ${first.block}, taken on ${first.takenOn}, and ${c.block}, taken on ${c.takenOn}. One score is one reading.`);
      if (c.reviewer !== first.reviewer) refuse(`${at} cites ${first.block}, reviewer "${first.reviewer}", and ${c.block}, reviewer "${c.reviewer}". One score is one reviewer.`);
      if (c.answerKeyLeak !== first.answerKeyLeak) {
        refuse(`${at} cites ${first.block}, answer key ${first.answerKeyLeak}, and ${c.block}, answer key ${c.answerKeyLeak}. One score is one reading, and it either could see the answer key or it could not.`);
      }
    }
    const cites = cited.map(([c, s]) => ({ block: c.block, subject: c.subject, ...tallyCase(s, c) }));
    // ADR-044: the flag is read per case. A subject's rate sums its cited cases and serves twice, as this score's rate
    // (where leaving a QUIET draw out is the strict reading) and as the next one's floor (where it is the loose one), so
    // two cases of one subject with a flag among them have no single tally. One case per subject, or no flag.
    for (const c of cites) {
      const same = cites.filter(x => x.subject === c.subject);
      if (uncountedDraws(c) > 0 && same.length > 1) {
        refuse(`${at} cites ${same.length} cases of ${c.subject} and ${c.block} banks ${uncountedDraws(c)} draw${uncountedDraws(c) === 1 ? "" : "s"} uncounted. The subject's rate sums its cases and one sum cannot be both this score's rate and the next one's floor, so cite one case of it.`);
      }
    }
    const excluded = planned.excluded.map(ex => {
      if (ex.why.trim() === "") refuse(`${at} excludes ${ex.block}/${ex.subject} without saying why.`);
      const [c, s] = clean(at, "excludes", ex);
      const t = tallyCase(s, c);
      if (t.fired > 0) {
        refuse(`${c.block}/${c.subject} holds ${t.fired} FIRED draw${t.fired === 1 ? "" : "s"} and is excluded. A reading that fired is cited, never excluded.`);
      }
      return { block: c.block, subject: c.subject, why: ex.why, ...t };
    });
    const score: CleanPrScore = {
      takenOn: first.takenOn,
      reviewer: first.reviewer,
      answerKeyLeak: first.answerKeyLeak,
      cites,
      excluded,
      subjects: subjectsOf(cites),
    };
    const before = history.at(-1);
    // Strictly later (security review of #3063): one score per reading, in the order taken.
    if (before !== undefined && score.takenOn <= before.takenOn) {
      refuse(`${at} is dated ${score.takenOn}, not after the score before it (${before.takenOn}). The history is one score per reading, in the order taken.`);
    }
    history.push(score);
  }

  for (const [c, k] of accounted) {
    if (k > 1) refuse(`${c.block}/${c.subject} is cited or excluded more than once, so its draws would count twice.`);
  }
  for (const b of banked) {
    if (findSubject(subjects, b.subject).kind === "clean" && !accounted.has(b)) {
      refuse(`${b.block}/${b.subject} is banked and no score cites or excludes it. A clean reading left out is how a score is kept down.`);
    }
  }
  return history;
}

/** The score file's text: what `CLEAN_PR_REGENERATE` writes, and what CI compares against. */
export function renderCleanPrScores(history: CleanPrScore[]): string {
  return `${JSON.stringify({ what: CLEAN_PR_SCORES_WHAT, scores: history }, null, 2)}\n`;
}

/**
 * Refuses a committed score file that is not byte for byte the generated one,
 * naming the first line that differs, or the repeated key that makes it so.
 */
export function checkCommittedCleanPrScores(committed: string, generated: string): void {
  if (committed === generated) return;
  parseStrictJson(committed, "clean-pr-scores.json");
  const [a, b] = [committed.split("\n"), generated.split("\n")];
  let line = 0;
  while (line < a.length && a[line] === b[line]) line++;
  refuse(
    `clean-pr-scores.json line ${line + 1} is not what the scorer generates from the readings: committed ` +
      `${JSON.stringify(a[line] ?? "<end of file>")}, generated ${JSON.stringify(b[line] ?? "<end of file>")}. ` +
      `The file is the scorer's output, never written by hand: run \`${CLEAN_PR_REGENERATE}\`.`,
  );
}

/** The recorded history, generated from this directory and checked against the committed file. What CI reads. */
export function readRecordedCleanPrScores(): CleanPrScore[] {
  const history = buildCleanPrHistory(
    readFileSync(REVIEW_CONTROL_READINGS_PATH, "utf-8"),
    CLEAN_PR_SCORE_PLAN,
    loadReviewControlSubjects(REVIEW_CONTROL_SUBJECTS_DIR),
  );
  checkCommittedCleanPrScores(readFileSync(CLEAN_PR_SCORES_PATH, "utf-8"), renderCleanPrScores(history));
  return history;
}

const measured = (s: CleanSubjectScore) => s.quiet + s.fired;
const rate = (s: CleanSubjectScore) => `FIRED ${s.fired} of ${measured(s)}`;

/**
 * The unread rule, read from the tallies of every score given: a cited
 * UNMEASURED draw, or an excluded unread one. Empty when every draw was read.
 *
 * The zero-draw rule (#3526) is the same rule's empty edge: a cited or excluded
 * case whose `draws` list is empty has no draw to be unread, so `unmeasured`
 * is 0 and the loop above would pass it. It measured nothing, and a first
 * score reading FIRST would hold a subject it never measured.
 */
function unreadDraws(scores: CleanPrScore[]): string[] {
  const out: string[] = [];
  const empty = (takenOn: string, how: string, c: { block: string; subject: string }) =>
    out.push(`${takenOn} ${how} ${c.block}/${c.subject}: 0 draws, so nothing was measured`);
  for (const score of scores) {
    for (const c of score.cites) {
      // ADR-044: a cited case with no counted draw measures nothing, and a subject reading HELD on no draw is not held.
      if (c.draws === 0 && uncountedDraws(c) > 0) out.push(`${score.takenOn} cites ${c.block}/${c.subject}: every one of ${uncountedDraws(c)} draws is banked uncounted, so it measures nothing`);
      else if (c.draws === 0) empty(score.takenOn, "cites", c);
      else if (c.unmeasured > 0) out.push(`${score.takenOn} cites ${c.block}/${c.subject}: ${c.unmeasured} of ${c.draws} draws UNMEASURED`);
    }
    for (const e of score.excluded) {
      // ADR-044 Decision 4: an excluded case whose every draw is banked uncounted is harmless, and is not listed.
      if (e.draws === 0 && !(uncountedDraws(e) > 0)) empty(score.takenOn, "excludes", e);
      else if (e.draws === 0) continue;
      else if (e.unread > 0) out.push(`${score.takenOn} excludes ${e.block}/${e.subject}: ${e.unread} of ${e.draws} draws unread, banking no finding`);
    }
  }
  return out;
}

/**
 * The latest score against every score before it, subject by subject: each
 * shared subject's FIRED rate against the LOWEST rate any earlier score
 * measured for it. Against the previous score alone, a rise was red for the
 * one entry that recorded it and cleared by appending another at the same
 * rate (review of #3063, round 1).
 *
 * A rise is a REGRESSION unless it is one draw at the larger of the two Ns
 * above a floor that already fired (ADR-037, #3392): at N = 2 one draw is the
 * whole of 1 of 2 to 2 of 2, which the scorer cannot tell from noise. A floor
 * of zero allows nothing, so the first FIRED draw is always a rise.
 */
/** The one wording of the first-measured rule (ADR-043), shared by the compared path and the first entry. */
const firedFirstLines = (subjects: CleanSubjectScore[]): string[] =>
  subjects.map(s => `${s.subject}: ${rate(s)}, measured for the first time and fired on every draw — ROSE (a floor of zero allows nothing).`);

function compareCleanPrScores(earlier: CleanPrScore[], latest: CleanPrScore): CleanPrReading {
  const detail = [`clean-PR score ${latest.takenOn} (${latest.reviewer}), answer key ${latest.answerKeyLeak}, each subject against the lowest FIRED rate measured before it:`];
  const lowest = new Map<string, { s: CleanSubjectScore; takenOn: string }>();
  for (const score of earlier) {
    for (const s of score.subjects) {
      if (measured(s) === 0) continue;
      const cur = lowest.get(s.subject);
      // Cross-multiplied, so no rate is a float. A tie on rate keeps the reading at the larger N, whatever the
      // order of the entries; at the same N the more recent score is named.
      const lhs = s.fired * measured(cur?.s ?? s);
      const rhs = (cur?.s.fired ?? 0) * measured(s);
      if (cur === undefined || lhs < rhs || (lhs === rhs && measured(s) >= measured(cur.s))) {
        lowest.set(s.subject, { s, takenOn: score.takenOn });
      }
    }
  }
  const now = latest.subjects.filter(s => measured(s) > 0);
  const noDraws = latest.subjects.filter(s => measured(s) === 0).map(s => s.subject);
  const shared = now.filter(s => lowest.has(s.subject));
  const firstTime = now.filter(s => !lowest.has(s.subject)).map(s => s.subject);

  // Security review of #3063: a subject measured before and left out here
  // read "not compared", so a score could drop the subject that rose.
  const missing = [...lowest.keys()].filter(id => !now.some(s => s.subject === id));
  if (missing.length > 0) {
    detail.push(
      `measured before and not here: ${missing.join(", ")}. Every subject measured before is measured ` +
        "again, or this score cannot say whether it rose.",
    );
    // ADR-043: the missing subject outranks the verdict word (UNMEASURED still fails), but a first-measured
    // subject that fired on every draw is still named, so the reader sees the REGRESSION as well.
    detail.push(...firedFirstLines(now.filter(s => firstTime.includes(s.subject) && s.fired === measured(s))));
    return { verdict: "UNMEASURED", passed: false, detail };
  }

  // A cited subject with no measured draw was never read: a comparison that could not be taken is not one that held.
  if (noDraws.length > 0) {
    detail.push(`cited and measured nowhere in this score: ${noDraws.join(", ")}. A comparison that could not be taken is not one that held.`);
    return { verdict: "UNMEASURED", passed: false, detail };
  }

  if (shared.length === 0) {
    detail.push(
      `no clean subject was measured both here and before, so nothing was compared. Measured before: ` +
        `${[...lowest.keys()].join(", ") || "none"}; here: ${now.map(s => s.subject).join(", ") || "none"}. ` +
        "A comparison that could not be taken is not one that held.",
    );
    return { verdict: "UNMEASURED", passed: false, detail };
  }

  let rose = false;
  let fell = false;
  for (const l of shared) {
    const { s: p, takenOn } = lowest.get(l.subject)!;
    const step = l.fired * measured(p) - p.fired * measured(l);
    const rateUp = step > 0;
    // ADR-037: against a floor that already fired, a rise of one draw at the LARGER N is noise: it is the
    // finest step either reading can show. Cross-multiplied, one draw at N = max(a, b) is min(a, b) in these
    // units. A floor of zero allows nothing, and a later reading at a smaller N gets no extra room (1 of 100
    // to 1 of 2 is a rise of 0.49 against a draw of 0.01).
    const oneDraw = Math.min(measured(l), measured(p));
    const withinNoise = rateUp && p.fired > 0 && step <= oneDraw;
    // ADR-043: a subject that FIRED on every draw before and fires on every draw now is never clean: its
    // floor is 100% and allows nothing, so the repeat is a REGRESSION and not HELD.
    const neverClean = p.fired === measured(p) && l.fired === measured(l);
    const up = (rateUp && !withinNoise) || neverClean;
    const down = step < 0;
    rose ||= up;
    fell ||= down;
    detail.push(
      `${l.subject}: FIRED ${p.fired} of ${measured(p)} → ${l.fired} of ${measured(l)}` +
        `${neverClean ? " — ROSE (fired on every draw before and on every draw now: a never-clean subject's floor allows nothing)" : up ? " — ROSE" : withinNoise ? ` — rose by one draw or less at N = ${Math.max(measured(l), measured(p))}, not read as a regression` : down ? " — fell" : ""} ` +
        `(against the lowest rate before it, ${takenOn})`,
    );
  }
  // #3492 / ADR-043: a subject measured for the first time has no floor, and a floor of zero allows nothing
  // (ADR-037, decision 2). One that fired on every draw it was measured on is the reviewer blocking a clean
  // diff every time, so it is not "not compared".
  const firedFirst = now.filter(s => firstTime.includes(s.subject) && s.fired === measured(s));
  detail.push(...firedFirstLines(firedFirst));
  rose ||= firedFirst.length > 0;
  const notCompared = firstTime.filter(id => !firedFirst.some(s => s.subject === id));
  if (notCompared.length > 0) {
    detail.push(`not compared: ${notCompared.join(", ")} — measured for the first time.`);
  }
  if (rose) {
    detail.push(
      "The reviewer blocked on a clean diff more often than it has before. Read the cited draws' " +
        "blocking findings on changed lines; recording another score at this rate does not clear it.",
    );
    return { verdict: "REGRESSION", passed: false, detail };
  }
  return fell ? { verdict: "IMPROVED", passed: true, detail } : { verdict: "HELD", passed: true, detail };
}

/**
 * The scores that could see the answer key, or that nobody read for it, one
 * line each. They are recorded and never compared (#1661, option B).
 */
function notCompared(history: CleanPrScore[]): string[] {
  return history
    .filter(s => s.answerKeyLeak !== "clean")
    .map(s =>
      `not compared, answer key ${s.answerKeyLeak}: ${s.takenOn} (${s.reviewer}), ` +
        `${s.subjects.map(x => `${x.subject} ${rate(x)}`).join(", ") || "no clean subject"}`,
    );
}

/**
 * The history's verdict: the unread rule over every score, then the latest
 * score against every `clean` score before it. A score labelled `leaked` or
 * `unknown` is never compared (#1661, option B): a reviewer that could see
 * the answer key scores exactly as one that read the code (#3089).
 */
export function readCleanPrHistory(history: CleanPrScore[]): CleanPrReading {
  const reading = readFiredHistory(history);
  const latest = history.at(-1);
  return latest === undefined ? reading : { ...reading, detail: [...reading.detail, ...harmLines(latest)] };
}

/**
 * #3194. The latest score's harmful-change count, per subject: of its draws
 * whose harm was measured, how many reported something whose remedy, run over
 * the candidate, flips a row of the subject's behaviour table. A QUIET draw has no
 * finding to run and is in neither count; a FIRED draw none of whose
 * remedies could be run is counted apart. Printed, not compared: it moves no verdict (README, *The
 * harmful-change count*).
 */
function harmLines(latest: CleanPrScore): string[] {
  const draws = (k: number) => `${k} FIRED draw${k === 1 ? "'s" : "s'"} harm UNMEASURED`;
  return [
    `harmful changes in ${latest.takenOn}, draws whose finding's remedy, run over the candidate, flips a row of its behaviour table (recorded, not compared):`,
    ...latest.subjects.map(
      s => `${s.subject}: harmful ${s.harmful} of ${s.fired - s.harmUnmeasured} FIRED draws measured${s.harmUnmeasured > 0 ? `; ${draws(s.harmUnmeasured)}` : ""}`,
    ),
    ...latest.cites.flatMap(c => c.harm.filter(l => !l.includes(": HARMLESS — ")).map(l => `${c.block}/${c.subject} ${l}`)),
  ];
}

/** The FIRED-rate verdict over the history, before the harm lines are added. */
function readFiredHistory(history: CleanPrScore[]): CleanPrReading {
  const latest = history.at(-1);
  if (latest === undefined) {
    return { verdict: "UNMEASURED", passed: false, detail: ["no clean-PR score is recorded, and an empty history is not a pass."] };
  }
  const skipped = notCompared(history);
  const unread = unreadDraws(history);
  if (unread.length > 0) {
    return {
      verdict: "UNMEASURED",
      passed: false,
      detail: [
        `clean-PR score history to ${latest.takenOn} (answer key ${latest.answerKeyLeak}), not compared:`,
        ...unread,
        "An unread draw could hold a FIRED, and an earlier score's unread draws would set the floor a later one " +
          "is held to. Re-take the draw; an excluded case cannot hold an unread one either.",
        ...skipped,
      ],
    };
  }
  if (latest.answerKeyLeak !== "clean") {
    return {
      verdict: "UNMEASURED",
      passed: false,
      detail: [
        `clean-PR score ${latest.takenOn} (${latest.reviewer}) cites readings labelled answer key ${latest.answerKeyLeak}, so it is not compared:`,
        ...latest.subjects.map(s => `${s.subject}: ${rate(s)}`),
        "A reviewer that could see the answer key scores exactly as one that read the code (#3089). Take a reading " +
          "on bases cut without it (README, 'Putting a subject in front of the deployed reviewer').",
        ...skipped,
      ],
    };
  }
  const compared = history.filter(s => s.answerKeyLeak === "clean");
  if (compared.length === 1) {
    const detail = [
      `clean-PR score ${latest.takenOn} (${latest.reviewer}), answer key clean, the first entry that can be compared, so nothing before it to compare against:`,
      ...latest.subjects.map(s => `${s.subject}: ${rate(s)}`),
      ...skipped,
    ];
    const unread = latest.subjects.filter(s => measured(s) === 0).map(s => s.subject);
    if (unread.length > 0) {
      return { verdict: "UNMEASURED", passed: false, detail: [...detail, `cited and measured nowhere in this score: ${unread.join(", ")}.`] };
    }
    // #3492 / ADR-043: the first entry has no floor, and a floor of zero allows nothing, so a subject that
    // fired on every draw it was measured on is a REGRESSION here as it is against earlier entries.
    const firedAll = latest.subjects.filter(s => measured(s) > 0 && s.fired === measured(s));
    if (firedAll.length > 0) {
      return {
        verdict: "REGRESSION",
        passed: false,
        detail: [...detail, ...firedFirstLines(firedAll)],
      };
    }
    return latest.subjects.some(s => measured(s) > 0)
      ? { verdict: "FIRST", passed: true, detail }
      : { verdict: "UNMEASURED", passed: false, detail: [...detail, "no draw in it was measured."] };
  }
  const reading = compareCleanPrScores(compared.slice(0, -1), latest);
  return { ...reading, detail: [...reading.detail, ...skipped] };
}
