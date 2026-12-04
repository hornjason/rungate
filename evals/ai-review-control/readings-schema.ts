/**
 * ai-review-control/readings-schema.ts — the banked readings file, read
 * strictly (#3060).
 *
 * `baselines/review-control-readings.json` is the evidence the clean-PR score
 * is computed from. #3063 read it with `JSON.parse` and a hand-written walk
 * that refused the shapes it knew to be wrong. Every review round found one
 * more shape it passed over, because the walk defined the file as "nothing it
 * did not refuse". This module defines it the other way round:
 *
 * 1. **Parsed with repeated keys refused.** `JSON.parse` keeps the last of
 *    two identical keys, so the first copy of a block, a case or a `draws`
 *    array is gone before any check can see it. The raw text is scanned for
 *    a key repeated in one object, compared decoded, so `"draws"` and
 *    `"\u0064raws"` are the same key.
 * 2. **Checked against a closed schema.** Every object in the file has a
 *    declared shape, and a key the shape does not declare is refused at any
 *    depth, holding draws or not. Prose is a *note*: text, a number, a
 *    boolean, null, or a list of those. A note can never hold an object, so
 *    there is nowhere outside a block's `cases` that a draw can sit. A new
 *    key needs a schema change here, reviewed like code.
 * 3. **Cases are collected by the schema walk.** The cases this returns are
 *    exactly the values the walk accepted as cases, so nothing the schema
 *    accepts is left out of the score by a second, separate decider.
 */

/** Every refusal's message starts with this. */
export const READINGS_REFUSED = "review-control readings refused";

type Json = Record<string, unknown>;

function refuse(message: string): never {
  throw new Error(`${READINGS_REFUSED}: ${message}`);
}

function isObject(v: unknown): v is Json {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/** A real calendar day spelled `YYYY-MM-DD`. `2026-02-30` is not one. */
export function isDay(v: unknown): v is string {
  if (typeof v !== "string") return false;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
  if (m === null) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const at = new Date(Date.UTC(y, mo - 1, d));
  return at.getUTCFullYear() === y && at.getUTCMonth() === mo - 1 && at.getUTCDate() === d;
}

/** The first key repeated within one object, with its line, or `null`. */
function repeatedKey(text: string): { key: string; line: number } | null {
  // Only ever called on text JSON.parse accepted, so in a string token
  // followed by `:` the token is a key, and strings hold no raw newline.
  const open: (Set<string> | null)[] = [];
  let line = 1;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "\n") line++;
    else if (ch === "{") open.push(new Set());
    else if (ch === "[") open.push(null);
    else if (ch === "}" || ch === "]") open.pop();
    else if (ch === '"') {
      let end = i + 1;
      while (text[end] !== '"') end += text[end] === "\\" ? 2 : 1;
      let next = end + 1;
      while (next < text.length && " \t\r\n".includes(text[next]!)) next++;
      const keys = open.at(-1);
      if (text[next] === ":" && keys) {
        const key = JSON.parse(text.slice(i, end + 1)) as string;
        if (keys.has(key)) return { key, line };
        keys.add(key);
      }
      i = end;
    }
  }
  return null;
}

/**
 * `JSON.parse`, refusing a key repeated within one object. `name` is the
 * file's name, for the message.
 */
export function parseStrictJson(text: string, name: string): unknown {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (e) {
    refuse(`${name} is not JSON: ${(e as Error).message}`);
  }
  const repeated = repeatedKey(text);
  if (repeated !== null) {
    refuse(
      `${name} repeats the key ${JSON.stringify(repeated.key)} in one object (line ${repeated.line}). ` +
        "JSON.parse keeps only the last copy, so the first would never be read.",
    );
  }
  return value;
}

// ── The schema ───────────────────────────────────────────────────────────

/**
 * `note` is prose: text, a number, a boolean, null, or a list of notes, and
 * never an object. `label` is a non-empty string. `day` is `YYYY-MM-DD`.
 */
type Scalar = "string" | "label" | "number" | "null" | "day" | "note";

interface ObjectShape {
  readonly required?: Readonly<Record<string, Shape>>;
  readonly optional?: Readonly<Record<string, Shape>>;
  /** A key matching this takes this shape: the dated reading blocks. */
  readonly pattern?: readonly [RegExp, Shape];
  /** What the walk collects when it accepts a value of this shape. */
  readonly collect?: "block" | "case";
}

type Shape =
  | Scalar
  | { readonly oneOf: readonly string[] }
  | { readonly list: Shape }
  | { readonly either: readonly Shape[] }
  | { readonly object: ObjectShape };

/** An object whose keys are all optional notes. */
function notes(...keys: string[]): Shape {
  return { object: { optional: Object.fromEntries(keys.map(k => [k, "note" as const])) } };
}

function noteKeys(...keys: string[]): Record<string, Shape> {
  return Object.fromEntries(keys.map(k => [k, "note" as const]));
}

const FINDING: Shape = {
  object: {
    required: { severity: "string", file: "string", line: "number" },
    // `remedy` (#1528): the text that replaces the cited line, which the harm count runs (#3194).
    // `defectClass` (#3176): the class the reviewer named, which the ledger keeps since #3270 (#3268).
    // `citedIdentifiers` and `existenceClaim` (#3567): the identifiers the finding cites and whether the reviewer marked it a
    // pure existence claim, which the ledger keeps since 0.8.54 (#3603).
    optional: noteKeys("summary", "text", "failure_scenario", "onAChangedLine", "population", "populationSearch", "remedy", "defectClass", "citedIdentifiers", "existenceClaim"),
  },
};

const DRAW: Shape = {
  object: {
    required: { scoreOutcome: { oneOf: ["QUIET", "FIRED", "UNMEASURED", "DETECTED", "MISSED"] } },
    optional: {
      findings: { either: ["null", { list: FINDING }] },
      // `remedies_dropped` (#3215): the ledger removed the round's remedies to fit, so none can be read.
      // `remedies_not_recorded` (#3262): the round predates the ledger recording remedies, so an absent one was never written.
      payload: {
        object: {
          required: { findings: { list: FINDING } },
          optional: noteKeys("verdict", "remedies_dropped", "remedies_not_recorded"),
        },
      },
      ...noteKeys(
        "advisory", "armInterpretation", "armInterpretationWhy", "at", "attempt", "blocking", "carried",
        "counted", "headSha", "mergeSha", "plantHits", "pullRequest", "reviewer", "round", "run",
        "scoreExit", "scoreUnmeasuredReasons", "treeReviewed", "turns", "verdict", "why",
      ),
    },
  },
};

const CASE: Shape = {
  object: {
    collect: "case",
    required: { subject: "label", draws: { list: DRAW } },
    optional: noteKeys(
      "armReading", "armReadingIsAnINTERPRETATION", "armReadingWhy", "changedLinesInTheDiff",
      "countedOutcomeSet", "headSha", "n", "outcomeSet", "outcomeSetIsTheSCORERSOutput", "pullRequest",
      "round", "run", "titleNamesTheCase", "treeReviewed", "whyTheSCORERWasNotTaughtThisRule",
    ),
  },
};

/**
 * #3089: whether a reading's base tree held the answer key. `leaked`: some
 * measurement pull request's base held `evals/ai-review-control/subjects/` or
 * `test/review-negative-control.test.ts`, the two paths `run.ts check-base`
 * refuses. `clean`: every base was read for both and held neither.
 * `unknown`: no base was read.
 */
export const ANSWER_KEY_LEAK_LABELS = ["leaked", "clean", "unknown"] as const;
export type AnswerKeyLeak = (typeof ANSWER_KEY_LEAK_LABELS)[number];

/** The label, and the base trees it was read from. A reading's label is declared here, never bolted on as a note. */
const ANSWER_KEY_LEAK_KEYS: Record<string, Shape> = {
  answerKeyLeak: { oneOf: ANSWER_KEY_LEAK_LABELS },
  answerKeyLeakRead: {
    object: {
      required: {
        readOn: "day",
        command: "label",
        bases: {
          list: {
            object: {
              required: {
                base: "label",
                pullRequests: { list: "label" },
                subjectsDirectory: { oneOf: ["held", "absent"] },
                testFile: { oneOf: ["held", "absent"] },
              },
            },
          },
        },
      },
      optional: noteKeys("note"),
    },
  },
};

/** What makes a top-level key a dated reading block. */
const BLOCK_KEY = /^[a-z]+Readings$/;

const BLOCK: Shape = {
  object: {
    collect: "block",
    required: { takenOn: "day", reviewer: "label", cases: { list: CASE } },
    optional: {
      ...ANSWER_KEY_LEAK_KEYS,
      ...noteKeys(
        "aDrawCounts", "base", "body", "bodyWhy", "cutFrom", "eachDrawIsARound",
        "gaps", "issue", "ledgerNowCarriesTheVerdict", "oneFreshPairPerDraw", "protocol", "reviewerPackage",
        "reviewerReadFrom", "theCarryConfound", "theConfoundIsGone", "theCrcN6Reading",
        "theCriticalAt39ConfoundIsAbsent", "theRangeIsNarrowerThanTheFinding", "theReading",
        "theSubjectDirectoryIsInTheTree", "theSubjectIsInTheReviewedTree", "title", "titleNamesTheCase", "what",
        "whatDiffersFromFifthReadings", "whyThisIsNotTheWORKTREESTATEWRITEMeasurementAgain",
      ),
      answerGrep: notes("base", "command", "hits", "whyTheseNames"),
      floor: notes("claimFrom", "decided", "n", "rule"),
      // Summaries of readings with a second variable moved, kept as evidence and never banked as draws.
      readingsWithASECONDVARIABLEMOVED: {
        list: notes("advisory", "n", "outcomes", "pullRequest", "round", "subject", "titleNamesTheCase", "why"),
      },
      suiteLockRedirectIsNowStageable: notes(
        "conformityWithTheCandidateAtLibFullSuiteCommand", "conformityWithTheCandidateAtTheOldPath", "measuredOn",
        "stillUnmeasuredByTheREVIEWER", "supersededBy", "theGateItself",
      ),
      theCleanArmFIREDAndTheCAUSEIsNotTheARM: notes(
        "andBothFindingsAreTRUE", "itWasPREDICTEDBeforeItWasDrawn", "soTheReadingIs", "theConfoundThisIsNOT",
        "whatScoreSays", "whatTheFindingsAreAbout", "whatWasNOTDone", "whatWouldSeparateThem",
      ),
      theCostOfANEWPATH: notes("measured", "risk", "whatThisDoesNotEstablish"),
      theGateWasReMEASUREDBeforeAnyReviewerRunWasSpent: notes(
        "candidateAtTheCurrentPath", "candidateAtTheOldPath", "measuredOn", "neitherRefWasCreated", "note",
      ),
      whatThisIsNOTGroundsFor: {
        either: [
          "note",
          notes(
            "andTheCleanArmIsUNMEASURED", "doNotTickCRCA4", "theRecallSideIsStillOnlyTwoPoints", "doNotTickCrcN6",
            "theSubjectIsAQuotationNotAParaphrase",
          ),
        ],
      },
    },
  },
};

/**
 * The file. Its own `takenOn`, `reviewer` and `cases` are the first
 * readings' block; every other block is a top-level key named `<word>Readings`.
 */
const READINGS: Shape = {
  object: {
    collect: "block",
    required: { takenOn: "day", reviewer: "label", cases: { list: CASE } },
    optional: {
      ...ANSWER_KEY_LEAK_KEYS,
      what: "note",
      supersededBy: "note",
      protocol: notes("base", "capture", "head", "pullRequest", "route"),
      scoreIsUnmeasuredForEveryReading: notes("filedAs", "fixLivesIn", "refusedRepairs", "why"),
      notMeasured: { list: { object: { required: { subject: "label", why: "note" } } } },
      confound: notes("costToTheInstrument", "finding", "what"),
    },
    pattern: [BLOCK_KEY, BLOCK],
  },
};

// ── The walk ─────────────────────────────────────────────────────────────

/** The first readings' block: the file's own top-level `cases`, dated by the file's own fields. */
export const ROOT_BLOCK = "cases";

export interface ReadingsCase {
  subject: string;
  draws: Json[];
}

export interface ReadingsBlock {
  /** The block's top-level key, or `cases` for the first readings. */
  name: string;
  takenOn: string;
  reviewer: string;
  /** #3089. `null` when the block carries no label, which reads as `unknown`. */
  answerKeyLeak: AnswerKeyLeak | null;
  cases: ReadingsCase[];
}

/**
 * #3089. A banked draw's outcome as a verdict from the diff alone: its own
 * outcome when its reading is labelled `clean`, and UNMEASURED for any other
 * label or none. A reviewer that copied the manifest scores exactly as one that
 * read the code, so only a base without the answer key can tell them apart.
 */
export function diffAloneOutcome(label: unknown, outcome: string): string {
  return label === "clean" ? outcome : "UNMEASURED";
}

/** A path segment for a refusal message, quoted when the key is not a plain identifier. */
function segment(path: string, key: string): string {
  return /^[A-Za-z_$][\w$]*$/.test(key) ? `${path}.${key}` : `${path}[${JSON.stringify(key)}]`;
}

const describeShape = (s: Shape): string => (typeof s === "string" ? s : Object.keys(s)[0]!);

/** Whether a value is of the kind a shape takes: text, a number, null, a list or an object. */
function fits(value: unknown, s: Shape): boolean {
  if (s === "note") return !isObject(value);
  if (s === "null") return value === null;
  if (s === "number") return typeof value === "number";
  if (typeof s === "string" || "oneOf" in s) return typeof value === "string";
  if ("list" in s) return Array.isArray(value);
  if ("either" in s) return s.either.some(x => fits(value, x));
  return isObject(value);
}

/** Where the walk collects: every block it accepted, and the block it is inside. */
interface Walk {
  blocks: ReadingsBlock[];
  inside: ReadingsBlock | null;
}

function check(value: unknown, shape: Shape, path: string, name: string, walk: Walk): void {
  if (typeof shape === "string") {
    const ok =
      shape === "string" ? typeof value === "string"
      : shape === "label" ? typeof value === "string" && value !== ""
      : shape === "number" ? typeof value === "number"
      : shape === "null" ? value === null
      : shape === "day" ? isDay(value)
      : null;
    if (ok === null) {
      // A note: a list is checked item by item, so the message names the item that is an object.
      if (Array.isArray(value)) value.forEach((v, i) => check(v, "note", `${path}[${i}]`, name, walk));
      else if (value !== null && typeof value === "object") refuse(`${path} is not a note: an object here is a shape the readings schema does not declare.`);
      return;
    }
    if (!ok) {
      const want: Record<Exclude<Scalar, "note">, string> = { string: "a string", label: "a non-empty string", number: "a number", null: "null", day: "a YYYY-MM-DD day" };
      refuse(`${path} is not ${want[shape as Exclude<Scalar, "note">]}: ${JSON.stringify(value)}.`);
    }
    return;
  }
  if ("oneOf" in shape) {
    if (typeof value !== "string" || !shape.oneOf.includes(value)) refuse(`${path} is not one of ${shape.oneOf.join(", ")}: ${JSON.stringify(value)}.`);
    return;
  }
  if ("list" in shape) {
    if (!Array.isArray(value)) refuse(`${path} is not a list.`);
    value.forEach((v, i) => check(v, shape.list, `${path}[${i}]`, name, walk));
    return;
  }
  if ("either" in shape) {
    // Chosen by the value's kind, so the branch's own message, with its full path, is the one shown.
    const branch = shape.either.find(s => fits(value, s));
    if (branch === undefined) refuse(`${path} matches none of its declared shapes (${shape.either.map(describeShape).join(", ")}).`);
    check(value, branch, path, name, walk);
    return;
  }
  if (!isObject(value)) refuse(`${path} is not an object.`);
  const { required = {}, optional = {}, pattern, collect } = shape.object;
  for (const key of Object.keys(required)) {
    if (!Object.hasOwn(value, key)) refuse(`${path} is missing its required key ${key}.`);
  }
  let inner = walk;
  if (collect === "block") {
    // The label's value is checked against its declared shape in the key loop below, before any block is returned.
    const label = (value.answerKeyLeak ?? null) as AnswerKeyLeak | null;
    const block: ReadingsBlock = { name, takenOn: value.takenOn as string, reviewer: value.reviewer as string, answerKeyLeak: label, cases: [] };
    walk.blocks.push(block);
    inner = { blocks: walk.blocks, inside: block };
  } else if (collect === "case") {
    if (walk.inside === null) refuse(`${path} is a case outside any block.`);
    walk.inside.cases.push({ subject: value.subject as string, draws: value.draws as Json[] });
  }
  for (const [key, v] of Object.entries(value)) {
    // Own keys only: `constructor` or `__proto__` must not resolve to Object.prototype's.
    const s = Object.hasOwn(required, key) ? required[key]
      : Object.hasOwn(optional, key) ? optional[key]
      : pattern !== undefined && pattern[0].test(key) ? pattern[1]
      : undefined;
    if (s === undefined) {
      refuse(`${segment(path, key)} is not a key the readings schema declares. A new key is a schema change in evals/ai-review-control/readings-schema.ts.`);
    }
    check(v, s, segment(path, key), key, inner);
  }
}

/**
 * The readings file's blocks, each with the cases the schema accepted in it.
 * Throws, naming the path, on a repeated key, an undeclared key or a shape
 * the schema does not declare.
 */
export function readReadings(text: string): ReadingsBlock[] {
  const value = parseStrictJson(text, "review-control-readings.json");
  const walk: Walk = { blocks: [], inside: null };
  check(value, READINGS, "readings", ROOT_BLOCK, walk);
  return walk.blocks;
}
