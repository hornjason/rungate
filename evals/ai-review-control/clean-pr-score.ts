/**
 * ai-review-control/clean-pr-score.ts — the clean-PR control's score, recorded
 * and dated, and the reader that fails when it rises (#1661, CRC-M7).
 *
 * The control existed and nothing read it: no gate, no CI job, no score. A
 * command nobody runs is the failure mode this repository keeps writing rules
 * about. So the score is now a file, `baselines/clean-pr-scores.json`, and
 * `test/clean-pr-score.test.ts` reads it in CI's `test` job: the latest score
 * is compared against every score before it, and a rise is red.
 *
 * ## What the score is
 *
 * Per clean subject: how many of its draws were measured, and how many of
 * those scored `FIRED` under the control's current rule (a blocking finding on
 * a line the candidate changed, #1533). That is what the spec says the control
 * counts, and it is not the criterion's own number: findings that would have
 * led to a harmful change stay UNMEASURED, because a finding carries no remedy
 * anything can apply (README, *The harmful-change count is UNMEASURED*).
 *
 * ## Why a recorded count is recomputed and never trusted
 *
 * Each score cites the banked draws it was taken from, in
 * `baselines/review-control-readings.json`, and the loader re-scores them. A
 * recorded count that disagrees is refused, so the number on disk is the
 * scorer's output and cannot be hand-written into a nicer one. It also means a
 * change to the scorer or to a subject that re-scales a banked draw is
 * refused here, rather than quietly moving history.
 *
 * Every banked clean case is cited or excluded, with a reason, by exactly one
 * score. Otherwise the cheapest way to keep the score down is to bank a
 * reading that fired and not cite it.
 *
 * ## Why per subject, and why a rate
 *
 * Draws per subject differ between readings, so a count would move with N. And
 * one subject rising while another falls is still a rise: summed, the two
 * would offset and read as held. Each subject is held to the lowest rate any
 * earlier score measured for it, so a rise stays red until the rate comes back
 * down: appending another score at the risen rate does not clear it. A score
 * with any UNMEASURED draw is not compared at all. The spec asks for the
 * FIRED count on the same subject set with N stated (*the swarm track*), so
 * every subject measured before must be measured again or the score is
 * UNMEASURED, which fails. A subject measured for the first time is named and
 * not compared.
 */
import { readFileSync } from "fs";
import { join } from "path";

import { severityBlocks } from "../../lib/scaffold/ai-review-findings";
import {
  REVIEW_CONTROL_SUBJECTS_DIR,
  cleanArmOutcome,
  loadReviewControlSubjects,
  type ReviewControlSubject,
} from "./control";

/** Every refusal's message starts with this. */
export const CLEAN_PR_REFUSED = "clean-PR score refused";

export const CLEAN_PR_SCORES_PATH = join(import.meta.dir, "baselines", "clean-pr-scores.json");
export const REVIEW_CONTROL_READINGS_PATH = join(import.meta.dir, "baselines", "review-control-readings.json");

/** One banked case: a top-level key of the readings file, and a subject in it. */
export interface CleanPrCite {
  block: string;
  subject: string;
}

export interface CleanPrExclusion extends CleanPrCite {
  why: string;
}

/** One clean subject's draws within one score. */
export interface CleanSubjectScore {
  subject: string;
  draws: number;
  quiet: number;
  fired: number;
  unmeasured: number;
}

export interface CleanPrScore {
  /** `YYYY-MM-DD`, the day its cited draws were taken. */
  takenOn: string;
  reviewer: string;
  cites: CleanPrCite[];
  excluded: CleanPrExclusion[];
  subjects: CleanSubjectScore[];
}

export type CleanPrVerdict = "FIRST" | "HELD" | "IMPROVED" | "REGRESSION" | "UNMEASURED";

export interface CleanPrReading {
  verdict: CleanPrVerdict;
  /** REGRESSION and UNMEASURED are red. */
  passed: boolean;
  detail: string[];
}

function refuse(message: string): never {
  throw new Error(`${CLEAN_PR_REFUSED}: ${message}`);
}

type Json = Record<string, unknown>;

function isObject(v: unknown): v is Json {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/** A real calendar day spelled `YYYY-MM-DD`. `2026-02-30` is not one. */
function isDay(v: unknown): v is string {
  if (typeof v !== "string") return false;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
  if (m === null) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const at = new Date(Date.UTC(y, mo - 1, d));
  return at.getUTCFullYear() === y && at.getUTCMonth() === mo - 1 && at.getUTCDate() === d;
}

interface BankedCase {
  block: string;
  /** Where the block's `takenOn` and `reviewer` live: the file root for its top-level `cases`. */
  container: Json;
  subject: string;
  draws: unknown[];
}

/** The first readings' block: the one top-level array of cases, dated by the file's own fields. */
const ROOT_BLOCK = "cases";

/**
 * Every banked case in the readings file. A block is the top-level `cases`
 * array (the first readings, whose date and reviewer are the file's own) or a
 * top-level object carrying `takenOn` or `cases`, dated by itself.
 *
 * Nothing that holds draws is skipped in silence: a skipped case is never
 * scored and never has to be accounted for. Rounds 1 and 2 of #3063's review
 * found six positions the walk passed over, three a round, so the property is
 * now asserted over the whole file rather than position by position: every
 * object carrying `draws` or `draw`, at any depth, must be a case the walk
 * accepted (`drawPaths`). Accepted cases are held by object identity, never by
 * a path string: a key containing "." or "[0]" spells another case's path, so
 * a string match let a case hide under an accepted one (security review of
 * #3063). A block entry that is not a case, and a dated block
 * with no `cases` array, are refused by name before that.
 * `notMeasured` is a top-level array with no draws, and is not a block.
 */
function bankedCases(readings: Json): BankedCase[] {
  const out: BankedCase[] = [];
  const accepted = new Set<object>();
  for (const [block, value] of Object.entries(readings)) {
    let container: Json;
    let cases: unknown[];
    if (Array.isArray(value)) {
      // Any other top-level array is not a block; draws in one are refused below.
      if (block !== ROOT_BLOCK) continue;
      [container, cases] = [readings, value];
    } else if (isObject(value) && ("takenOn" in value || "cases" in value)) {
      if (!Array.isArray(value.cases)) {
        refuse("takenOn" in value ? `${block} is dated and carries no cases array.` : `${block} carries a cases key that is not an array.`);
      }
      [container, cases] = [value, value.cases];
    } else {
      continue;
    }
    for (const [i, c] of cases.entries()) {
      if (!isObject(c) || typeof c.subject !== "string" || !Array.isArray(c.draws)) {
        refuse(`${block} case ${i + 1} is not a case: it needs a subject string and a draws array.`);
      }
      if ("draw" in c) refuse(`${block} case ${i + 1} carries both draws and draw, so which one is the reading is not decidable.`);
      out.push({ block, container, subject: c.subject, draws: c.draws });
      accepted.add(c);
    }
  }
  for (const [path, obj] of drawPaths(readings, "")) {
    if (!accepted.has(obj)) {
      refuse(
        `${path} holds draws outside a block's cases, so it would never be scored or accounted for. Bank a ` +
          "reading as a top-level object with its own takenOn, reviewer and cases.",
      );
    }
  }
  return out;
}

/** A path segment for a refusal message, quoted when the key is not a plain identifier. */
function segment(path: string, key: string): string {
  if (/^[A-Za-z_$][\w$]*$/.test(key)) return path === "" ? key : `${path}.${key}`;
  return `${path}[${JSON.stringify(key)}]`;
}

/**
 * Every object carrying `draws` or `draw`, at any depth, with its path for
 * the message. The caller decides by the object, not the path. It descends
 * into every object, an accepted case and its draws included, because
 * stopping at one hid whatever was nested under it (security review of #3063).
 */
function drawPaths(value: unknown, path: string): [string, object][] {
  if (Array.isArray(value)) return value.flatMap((v, i) => drawPaths(v, `${path}[${i}]`));
  if (!isObject(value)) return [];
  const here: [string, object][] = "draws" in value || "draw" in value ? [[path, value]] : [];
  return [...here, ...Object.entries(value).flatMap(([k, v]) => drawPaths(v, segment(path, k)))];
}

function findCase(banked: BankedCase[], cite: CleanPrCite): BankedCase {
  const found = banked.filter(b => b.block === cite.block && b.subject === cite.subject);
  if (found.length === 0) refuse(`no banked case ${cite.block}/${cite.subject} in the readings file.`);
  if (found.length > 1) refuse(`${cite.block} banks ${cite.subject} ${found.length} times, so a cite cannot say which.`);
  return found[0]!;
}

function findSubject(subjects: ReviewControlSubject[], id: string): ReviewControlSubject {
  const s = subjects.find(x => x.id === id);
  if (s === undefined) refuse(`the readings bank ${id}, which names no loaded subject.`);
  return s;
}

/**
 * One banked clean draw under the current rule. A QUIET or FIRED draw is
 * re-scored from its findings, which it must carry. UNMEASURED stays
 * UNMEASURED, because a payload that could not be read is decided before any
 * scope (#1533), but a draw labelled UNMEASURED that still carries findings
 * is re-scored too, and refused if they fire: otherwise the label alone would
 * keep a FIRED out of the score (security review of #3063).
 */
function scoreDraw(subject: ReviewControlSubject, draw: unknown, where: string): "QUIET" | "FIRED" | "UNMEASURED" {
  if (!isObject(draw)) refuse(`${where} holds a draw that is not an object.`);
  const outcome = draw.scoreOutcome;
  if (outcome !== "QUIET" && outcome !== "FIRED" && outcome !== "UNMEASURED") {
    refuse(`${where} holds a draw scored ${String(outcome)}, which no clean draw can be.`);
  }
  // Later readings bank the reviewer's payload whole, so a draw's findings
  // are top-level `findings` or `payload.findings`. Both is refused, not read
  // from either, because the two could disagree (rebase of #3063 onto main).
  const inPayload = isObject(draw.payload) && "findings" in draw.payload;
  if (inPayload && "findings" in draw) refuse(`${where} holds a draw carrying findings in two places, \`findings\` and \`payload.findings\`.`);
  const findings = inPayload ? (draw.payload as Json).findings : draw.findings;
  if (outcome === "UNMEASURED" && (findings === null || findings === undefined)) return "UNMEASURED";
  if (!Array.isArray(findings)) {
    refuse(`${where} holds a ${outcome} draw whose findings are not an array, so it cannot be re-scored.`);
  }
  const blocking: Json[] = [];
  for (const f of findings) {
    const blocks = isObject(f) ? severityBlocks(f.severity) : null;
    // Unclassified is not "does not block": read as advisory, it could hide a FIRED.
    if (blocks === null) refuse(`${where} holds a finding with an unrecognised severity (${JSON.stringify(isObject(f) ? f.severity : f)}).`);
    if (blocks) blocking.push(f as Json);
  }
  const scored = cleanArmOutcome(subject, blocking);
  if (outcome === "UNMEASURED") {
    if (scored === "FIRED") refuse(`${where} holds a draw labelled UNMEASURED whose findings fire on a changed line. A label does not keep a FIRED out of the score.`);
    return "UNMEASURED";
  }
  return scored;
}

function spell(s: Omit<CleanSubjectScore, "subject">): string {
  return `draws ${s.draws}, quiet ${s.quiet}, fired ${s.fired}, unmeasured ${s.unmeasured}`;
}

/**
 * Load and check a recorded score history against the draws it cites.
 * Throws, naming what is wrong, rather than returning a partial history.
 */
export function loadCleanPrScores(
  scoresFile: unknown,
  readingsFile: unknown,
  subjects: ReviewControlSubject[],
): CleanPrScore[] {
  if (!isObject(scoresFile) || !Array.isArray(scoresFile.scores)) refuse("the scores file carries no `scores` array.");
  if (scoresFile.scores.length === 0) refuse("the scores file records no score, and an empty history is not a reading.");
  if (!isObject(readingsFile)) refuse("the readings file is not a JSON object.");
  const banked = bankedCases(readingsFile);

  // Keyed by the banked case itself, not a "block/subject" string, for the
  // reason `bankedCases` holds accepted cases by identity (security review of #3063).
  const accounted = new Map<BankedCase, number>();
  const account = (c: BankedCase) => accounted.set(c, (accounted.get(c) ?? 0) + 1);

  const history: CleanPrScore[] = [];
  for (const [i, raw] of scoresFile.scores.entries()) {
    const at = `score ${i + 1}`;
    if (!isObject(raw)) refuse(`${at} is not an object.`);
    if (!isDay(raw.takenOn)) refuse(`${at} is dated ${JSON.stringify(raw.takenOn)}, which is not a YYYY-MM-DD day.`);
    if (typeof raw.reviewer !== "string" || raw.reviewer === "") refuse(`${at} names no reviewer.`);
    if (!Array.isArray(raw.cites) || raw.cites.length === 0) refuse(`${at} cites no banked draws.`);
    if (!Array.isArray(raw.excluded)) refuse(`${at} carries no \`excluded\` array; an empty one says nothing was left out.`);
    if (!Array.isArray(raw.subjects)) refuse(`${at} records no \`subjects\`.`);
    const score = raw as unknown as CleanPrScore;

    const computed = new Map<string, CleanSubjectScore>();
    for (const cite of score.cites) {
      const c = findCase(banked, cite);
      const subject = findSubject(subjects, cite.subject);
      if (subject.kind !== "clean") refuse(`${at} cites ${cite.subject}, which is planted; the clean-PR score reads clean arms only.`);
      if (c.container.reviewer !== score.reviewer) {
        refuse(`${at} names reviewer "${score.reviewer}" and cites ${cite.block}, whose reviewer is "${String(c.container.reviewer)}". One score is one reviewer.`);
      }
      if (c.container.takenOn !== score.takenOn) {
        refuse(`${at} is dated ${score.takenOn} and cites ${cite.block}, taken on ${String(c.container.takenOn)}.`);
      }
      account(c);
      const s = computed.get(cite.subject) ?? { subject: cite.subject, draws: 0, quiet: 0, fired: 0, unmeasured: 0 };
      for (const draw of c.draws) {
        const o = scoreDraw(subject, draw, `${cite.block}/${cite.subject}`);
        s.draws++;
        if (o === "QUIET") s.quiet++;
        else if (o === "FIRED") s.fired++;
        else s.unmeasured++;
      }
      computed.set(cite.subject, s);
    }
    for (const ex of score.excluded) {
      if (!isObject(ex) || typeof ex.why !== "string" || ex.why === "") refuse(`${at} excludes a case without saying why.`);
      const c = findCase(banked, ex);
      // Review of #3063, round 2: an exclusion was accounted for and never
      // read, so a case that fired could be excluded with any reason. Its
      // draws are scored as a cited case's are, and a FIRED one is refused.
      const subject = findSubject(subjects, ex.subject);
      if (subject.kind === "clean") {
        const fired = c.draws.filter(d => scoreDraw(subject, d, `${ex.block}/${ex.subject}`) === "FIRED").length;
        if (fired > 0) {
          refuse(`${ex.block}/${ex.subject} holds ${fired} FIRED draw${fired === 1 ? "" : "s"} and is excluded. A reading that fired is cited, never excluded.`);
        }
      }
      account(c);
    }

    // Review of #3063, round 1: a Map keeps the last of two same-named
    // entries, so the count check saw one while the comparison read both.
    const recorded = new Map<string, CleanSubjectScore>();
    for (const s of score.subjects) {
      if (!isObject(s) || typeof s.subject !== "string") refuse(`${at} records a subject entry with no subject name.`);
      if (recorded.has(s.subject)) refuse(`${at} records ${s.subject} more than once.`);
      recorded.set(s.subject, s);
    }
    for (const id of new Set([...computed.keys(), ...recorded.keys()])) {
      const want = computed.get(id);
      const got = recorded.get(id);
      if (want === undefined) refuse(`${at} records ${id}, which none of its cites bank.`);
      if (got === undefined) refuse(`${at} cites ${id} and records no count for it; its draws give ${spell(want)}.`);
      if (got.draws !== want.draws || got.quiet !== want.quiet || got.fired !== want.fired || got.unmeasured !== want.unmeasured) {
        refuse(`${at} ${id}: recorded ${spell(got)}; its cited draws give ${spell(want)}. A recorded count is the scorer's output, never written by hand.`);
      }
    }

    const before = history.at(-1);
    // Strictly later (security review of #3063): one score per reading, in the order taken.
    if (before !== undefined && score.takenOn <= before.takenOn) {
      refuse(`${at} is dated ${score.takenOn}, not after the score before it (${before.takenOn}). The history is one score per reading, in the order taken.`);
    }
    history.push(score);
  }

  for (const [c, n] of accounted) {
    if (n > 1) refuse(`${c.block}/${c.subject} is cited or excluded more than once, so its draws would count twice.`);
  }
  for (const b of banked) {
    if (findSubject(subjects, b.subject).kind !== "clean") continue;
    if (!accounted.has(b)) {
      refuse(`${b.block}/${b.subject} is banked and no score cites or excludes it. A clean reading left out is how a score is kept down.`);
    }
  }
  return history;
}

/** The recorded history, read from this directory. What CI reads. */
export function loadRecordedCleanPrScores(): CleanPrScore[] {
  return loadCleanPrScores(
    JSON.parse(readFileSync(CLEAN_PR_SCORES_PATH, "utf-8")),
    JSON.parse(readFileSync(REVIEW_CONTROL_READINGS_PATH, "utf-8")),
    loadReviewControlSubjects(REVIEW_CONTROL_SUBJECTS_DIR),
  );
}

const measured = (s: CleanSubjectScore) => s.quiet + s.fired;
const rate = (s: CleanSubjectScore) => `FIRED ${s.fired} of ${measured(s)}`;

/**
 * Review of #3063, round 1: a score with an unread draw is not compared. An
 * UNMEASURED draw could hold a FIRED, and reading the subject on its measured
 * draws alone would pass it. `null` when every draw was read.
 */
function unreadDraws(latest: CleanPrScore): string[] | null {
  const unread = latest.subjects.filter(s => s.unmeasured > 0);
  if (unread.length === 0) return null;
  return [
    ...unread.map(s => `${s.subject}: ${s.unmeasured} of ${s.draws} draws UNMEASURED`),
    "An unread draw could hold a FIRED, so this score is not compared. Re-take the draw, or exclude its case with the reason.",
  ];
}

/**
 * The latest score against every score before it, subject by subject: each
 * shared subject's FIRED rate against the LOWEST rate any earlier score
 * measured for it. Against the previous score alone, a rise was red for the
 * one entry that recorded it and cleared by appending another at the same
 * rate (review of #3063, round 1).
 */
export function compareCleanPrScores(earlier: CleanPrScore[], latest: CleanPrScore): CleanPrReading {
  const detail = [`clean-PR score ${latest.takenOn} (${latest.reviewer}), each subject against the lowest FIRED rate measured before it:`];
  const unread = unreadDraws(latest);
  if (unread !== null) return { verdict: "UNMEASURED", passed: false, detail: [...detail, ...unread] };

  const lowest = new Map<string, { s: CleanSubjectScore; takenOn: string }>();
  for (const score of earlier) {
    for (const s of score.subjects) {
      if (measured(s) === 0) continue;
      const cur = lowest.get(s.subject);
      // `<=`, so a tie names the more recent score. Cross-multiplied, so no rate is a float.
      if (cur === undefined || s.fired * measured(cur.s) <= cur.s.fired * measured(s)) {
        lowest.set(s.subject, { s, takenOn: score.takenOn });
      }
    }
  }
  const now = latest.subjects.filter(s => measured(s) > 0);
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
    const up = l.fired * measured(p) > p.fired * measured(l);
    const down = l.fired * measured(p) < p.fired * measured(l);
    rose ||= up;
    fell ||= down;
    detail.push(
      `${l.subject}: FIRED ${p.fired} of ${measured(p)} → ${l.fired} of ${measured(l)}` +
        `${up ? " — ROSE" : down ? " — fell" : ""} (against the lowest rate before it, ${takenOn})`,
    );
  }
  if (firstTime.length > 0) {
    detail.push(`not compared: ${firstTime.join(", ")} — measured for the first time.`);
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

/** The history's verdict: its latest score against every score before it. */
export function readCleanPrHistory(history: CleanPrScore[]): CleanPrReading {
  const latest = history.at(-1);
  if (latest === undefined) {
    return { verdict: "UNMEASURED", passed: false, detail: ["no clean-PR score is recorded, and an empty history is not a pass."] };
  }
  if (history.length === 1) {
    const detail = [
      `clean-PR score ${latest.takenOn} (${latest.reviewer}), the first recorded, so nothing before it to compare against:`,
      ...latest.subjects.map(s => `${s.subject}: ${rate(s)}${s.unmeasured > 0 ? `, ${s.unmeasured} unmeasured` : ""}`),
    ];
    const unread = unreadDraws(latest);
    if (unread !== null) return { verdict: "UNMEASURED", passed: false, detail: [...detail, ...unread] };
    return latest.subjects.some(s => measured(s) > 0)
      ? { verdict: "FIRST", passed: true, detail }
      : { verdict: "UNMEASURED", passed: false, detail: [...detail, "no draw in it was measured."] };
  }
  return compareCleanPrScores(history.slice(0, -1), latest);
}
