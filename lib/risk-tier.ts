/**
 * Risk tiers, the classifier that reads a change to set one (#1437), and a
 * second classifier that can ask for a person when the tier says nobody (#1662).
 *
 * Covers CRC-E1, CRC-E2, CRC-E3, CRC-E4 (specs/CODE-REVIEW-CONVERGENCE-SPEC.md,
 * Layer 5 — human approval scaled by risk).
 *
 * ## What problem this is pointed at
 *
 * Measured on this repository on 2026-10-23 at 19:15Z: 15 open pull requests,
 * 2 with auto-merge armed. Nine were red on `ai-review` and not one of them
 * for a defect in its own code — five because `main` had moved
 * `.github/workflows/ai-review.yml` underneath them, and five because they
 * EDIT that file, which the action refuses by construction.
 *
 * The thing deciding whether each of those merges was a person reading
 * fifteen diffs. That is the bottleneck a tier is for: a change that needs
 * nobody should not wait for somebody.
 *
 * ## CRC-E2 — the change sets the tier, not the author
 *
 * `classifyChange` takes a change. There is no author, actor, login, team or
 * branch name in `ChangeUnderReview`, and `test/risk-tier.test.ts` asserts
 * that the key set contains no such field, because the criterion is about
 * what the function is ALLOWED to read and a docblock promising it cannot be
 * checked. A classifier that can see who wrote something will eventually be
 * asked to be lenient about it.
 *
 * ## CRC-E4 — a CI workflow file always needs a human
 *
 * `ALWAYS_HIGH_PREFIXES` is the floor and it is not reachable from config.
 * Owner-listed sensitive paths ADD to it; nothing subtracts. A deployment
 * that could configure its way out of "a CI workflow file needs a person"
 * has a setting whose only use is to switch the criterion off, and the
 * criterion exists because that is the change class where switching it off is
 * most attractive and worst.
 *
 * Today this repository satisfies CRC-E4 by accident and in its worst form:
 * `ai-review` refuses any pull request whose copy of its own workflow file
 * differs from the default branch's, so a change to the reviewer cannot pass
 * the reviewer, and the documented escape — the `ai-review-override` label —
 * WAIVES the check rather than routing to a person. A waiver records nothing
 * about whether anybody read the diff. A tier does.
 *
 * ## CRC-E3 — a second classifier asks even when the tier says no
 *
 * The tier reads size and path prefixes. Some files do not fit that reading:
 * the tier puts them in LOW, yet a one-line change to them does more than its
 * size says. One line in a manifest or lockfile brings in a package of code
 * nobody here wrote. One line in `CLAUDE.md`, `AGENTS.md` or `.claude/`
 * changes what every later agent session does. `secondOpinion` asks about
 * those, and only those, and its answer is kept apart from the tier: a LOW
 * change it asks about stays `tier: "low"` with `humansRequired: 1`, so a
 * reader sees that the two classifiers disagreed.
 *
 * It must be able to disagree in both directions, or it is the tier again.
 * A second classifier that agrees with the tier on every input is one
 * classifier, and no behavioural test can tell which of the two is live
 * (`.claude/rules/checks-must-be-able-to-fail.md`, *two deciders that agree*).
 * So it reads nothing the tier reads: no size and no CRC-E4 prefix. It only
 * ever adds a person; it never lowers a count and never sets a tier.
 *
 * ## UNMEASURED is not LOW
 *
 * A change list that could not be read is not a small change. Every refusal
 * here returns `tier: null` with the entries that caused it, and a caller
 * that treats `null` as "fine" has rebuilt the fail-open this module exists
 * to avoid. `.claude/rules/config-access.md` calls the alternative *Silent
 * Default Substitution*; in a risk classifier it is the whole failure.
 *
 * ## Where the numbers came from, and how they move (#3105)
 *
 * `LOW_MAX_FILES` and `LOW_MAX_LINES` are the strict rung, and they are not
 * evidence-based: nothing measured what size of change reaches main without
 * a defect. The tier-loosening criterion in the spec's Layer 5 is what makes
 * them move, and `ceilingsFromEvidence` is the one place they do. Every tier
 * starts strict. A tier loosens one rung after `CLEAN_OUTCOMES_PER_STEP`
 * clean recorded outcomes at that tier, and snaps back to strict on any
 * revert of a change merged at it. `classifyChange` reads the ceiling that
 * function returns and no other, so a tier moves because of recorded
 * outcomes, never because of an edit.
 *
 * Only LOW has rungs to climb. MEDIUM is everything over LOW's ceiling, so
 * the only way to loosen it is to raise LOW's. HIGH is CRC-E4's floor, which
 * nothing lowers, and evidence is not an exception to "nothing".
 *
 * The outcome record is read from git by `readOutcomeRecord` in
 * `lib/revert-rate.ts`, the same reading the revert rate comes from. It does
 * not carry a tier per merge, and cannot: a merge's tier depends on the
 * ceiling in force when it landed, which depends on every outcome before it.
 * So `ceilingsFromEvidence` replays the record oldest first, classifying each
 * merge at the ceiling of its moment. Classified at the strict rung instead,
 * a six-file change merged as LOW under a loosened ceiling would be recorded
 * as MEDIUM, its revert would land on a tier with nothing to snap, and LOW
 * would keep the ceiling that let it through.
 *
 * A revert whose change the record does not hold, or that names no change at
 * all, could be a revert at any tier, so it snaps every tier. Starting strict,
 * and falling back to strict whenever the evidence is unread, is the
 * direction this is allowed to be wrong in.
 */

import { underPrefix, normaliseRepoPath } from "./repo-path";

/** Low needs no human, medium one, high two. */
export type RiskTier = "low" | "medium" | "high";

export interface TierPolicy {
  /** CRC-E1: how many PEOPLE must approve. An agent is never one of them. */
  readonly humansRequired: 0 | 1 | 2;
  readonly meaning: string;
}

/**
 * CRC-E1: the tiers, written down, in one place.
 *
 * `humansRequired` is a count of people. CRC-E6 — an agent's approval never
 * counts as a person's — is a property of whoever reads this number, and this
 * repository cannot currently observe it: branch protection declares no
 * required reviews, so there is no approval state for an agent to pollute.
 * The field is named `humansRequired` rather than `approvalsRequired` so that
 * the day there is one, the distinction is already in the type.
 */
export const RISK_TIERS: Record<RiskTier, TierPolicy> = {
  low: {
    humansRequired: 0,
    meaning: "Checks are the review. Arm auto-merge and move on.",
  },
  medium: {
    humansRequired: 1,
    meaning: "One person reads the diff before it merges.",
  },
  high: {
    humansRequired: 2,
    meaning: "Two people read the diff. No waiver substitutes for either.",
  },
};

/**
 * CRC-E4's floor. Any changed path at or under one of these is HIGH, and no
 * configuration can lower it.
 *
 * `.github/workflows/` is a GitHub fact, not a consumer-specific value, which
 * is why it is built in rather than read from a project's config — a consumer
 * that has never configured anything still gets the criterion.
 */
export const ALWAYS_HIGH_PREFIXES: readonly string[] = [".github/workflows"];

/** Below these a change may be LOW. They are the strict rung of `LOW_LADDER` (#3105). */
export const LOW_MAX_FILES = 5;
export const LOW_MAX_LINES = 150;

export type RiskReason =
  /** CRC-E4, the built-in floor. */
  | "CI_WORKFLOW_FILE"
  /** CRC-E4, an owner-listed path. */
  | "OWNER_SENSITIVE_PATH"
  /** Too many files or lines to call small. */
  | "SIZE"
  /** The size of the change was not supplied, so it is not known to be small. */
  | "SIZE_UNKNOWN"
  /** Nothing raised it. */
  | "NO_ESCALATION";

export type RiskRefusal =
  /** The list could not be read at all — a caller passed null. */
  | "CHANGED_FILES_UNREADABLE"
  /** The list was read and is empty. A change touching nothing is not small. */
  | "CHANGED_FILES_EMPTY"
  /** At least one entry is not a repository path. */
  | "CHANGED_FILE_UNREADABLE"
  /**
   * An owner CONFIGURED a sensitive path the classifier cannot read.
   *
   * This is the refusal it is most tempting to skip, and the most dangerous
   * to. `underPrefix` returns false on a prefix it cannot read, so a
   * configured `billing/**` or `src/auth/*` would match nothing, every path
   * under it would read as not-sensitive, and the owner would see LOW on
   * exactly the changes they wrote the setting to catch. The classifier
   * being silent is what makes it worse than having no setting at all.
   */
  | "SENSITIVE_PATH_UNREADABLE";

export interface ChangeUnderReview {
  /**
   * Every path the change touches. `null` means the list could not be read,
   * which is UNMEASURED and never LOW.
   */
  readonly changedFiles: readonly unknown[] | null;
  /** Added plus deleted lines. Absent means unknown, which is never LOW. */
  readonly linesChanged?: number;
  /** Owner-listed sensitive paths. These ADD to the floor; none subtracts. */
  readonly sensitivePaths?: readonly string[];
}

/** Why the second classifier asked for a person (CRC-E3). */
export type SecondOpinionReason =
  /** A dependency manifest or lockfile. */
  | "DEPENDENCY_MANIFEST"
  /** A file an agent loads before it acts. */
  | "AGENT_INSTRUCTIONS";

/**
 * CRC-E3: the file names the second classifier asks about, wherever they sit.
 * These are the manifests and lockfiles of the JavaScript package managers
 * rungate scaffolds for. Written in lower case because `normaliseRepoPath`
 * folds case.
 */
export const DEPENDENCY_MANIFEST_NAMES: readonly string[] = [
  "package.json",
  "bun.lock",
  "bun.lockb",
  "package-lock.json",
  "npm-shrinkwrap.json",
  "yarn.lock",
  "pnpm-lock.yaml",
];

/** CRC-E3: instruction files an agent loads, wherever they sit. */
export const AGENT_INSTRUCTION_NAMES: readonly string[] = ["claude.md", "agents.md"];

/** CRC-E3: the agent configuration directory, at the repository root. */
export const AGENT_INSTRUCTION_PREFIXES: readonly string[] = [".claude"];

const SECOND_OPINION_MEANING: Record<SecondOpinionReason, string> = {
  DEPENDENCY_MANIFEST:
    "one line here can bring in a package of code nobody in this repository wrote.",
  AGENT_INSTRUCTIONS:
    "one line here changes what every later agent session does.",
};

export interface SecondOpinion {
  /** CRC-E3: whether this change needs another person, whatever its tier says. */
  readonly asksForPerson: boolean;
  readonly reasons: readonly SecondOpinionReason[];
  /** One line per path it asked about. */
  readonly detail: readonly string[];
}

export interface RiskReading {
  /** `null` is UNMEASURED. It is not a tier and it is not LOW. */
  readonly tier: RiskTier | null;
  /**
   * How many people must approve: the tier's count, raised to one when the
   * second classifier asks (CRC-E3). Never lowered by it.
   */
  readonly humansRequired: number | null;
  /**
   * The second classifier's answer, kept apart from `tier` so that a
   * disagreement stays visible. `null` when the change could not be read.
   */
  readonly secondOpinion: SecondOpinion | null;
  readonly reasons: readonly RiskReason[];
  readonly refusals: readonly RiskRefusal[];
  /** Human-readable lines naming what was read and what it implied. */
  readonly detail: readonly string[];
}

/**
 * CRC-E4, as ONE exported decision site.
 *
 * Every escalation to HIGH goes through this function, so a mutation of it is
 * a mutation of the whole criterion and `test/risk-tier.test.ts` can prove the
 * classifier is able to fail. A later branch that inlines its own prefix
 * comparison bypasses that mutation and the criterion goes green having
 * witnessed nothing — `.claude/rules/checks-must-be-able-to-fail.md`.
 *
 * Returns `null` when nothing about the path forces HIGH. An unreadable path
 * also returns `null` here: it is not a REASON for HIGH, it is a refusal, and
 * `classifyChange` handles it one layer up so the two states stay distinct.
 */
export function alwaysHighReason(
  path: unknown,
  sensitivePaths: readonly string[] = [],
): RiskReason | null {
  // A string here would be iterated letter by letter, and "b" from "billing"
  // is a prefix of "b/x.ts". There is no refusal to return from this function,
  // so it throws; `admit` refuses the same input before `classifyChange` gets
  // here.
  if (!Array.isArray(sensitivePaths)) {
    throw new TypeError(
      "alwaysHighReason: sensitivePaths must be a list of directories; " +
        "classifyChange refuses anything else as SENSITIVE_PATH_UNREADABLE",
    );
  }
  for (const prefix of ALWAYS_HIGH_PREFIXES) {
    if (underPrefix(path, prefix)) return "CI_WORKFLOW_FILE";
  }
  for (const prefix of sensitivePaths) {
    if (underPrefix(path, prefix)) return "OWNER_SENSITIVE_PATH";
  }
  return null;
}

/**
 * CRC-E3, as ONE exported decision site: does this path make the second
 * classifier ask for a person?
 *
 * Every reason `secondOpinion` gives comes from here, so a mutation of this
 * function is a mutation of the whole criterion. It reads no size and no
 * CRC-E4 prefix: if it read what the tier reads, it would agree with the
 * tier, and two deciders that agree are one decider.
 *
 * Returns `null` for an unreadable path; `secondOpinion` refuses on that one
 * layer up, as `classifyChange` does.
 */
export function secondOpinionReason(path: unknown): SecondOpinionReason | null {
  const repoPath = normaliseRepoPath(path);
  if (repoPath === null) return null;
  const name = repoPath.slice(repoPath.lastIndexOf("/") + 1);
  if (DEPENDENCY_MANIFEST_NAMES.includes(name)) return "DEPENDENCY_MANIFEST";
  if (AGENT_INSTRUCTION_NAMES.includes(name)) return "AGENT_INSTRUCTIONS";
  for (const prefix of AGENT_INSTRUCTION_PREFIXES) {
    if (underPrefix(repoPath, prefix)) return "AGENT_INSTRUCTIONS";
  }
  return null;
}

/**
 * CRC-E3: the second classifier. Asks whether this change needs another
 * person, whatever its tier says.
 *
 * It takes the same input as `classifyChange`, so CRC-E2 holds for it too:
 * nothing in `ChangeUnderReview` names who wrote the change. It refuses
 * exactly where `classifyChange` refuses, through the same `admit`, so one
 * change never gets an answer from one entry point and UNMEASURED from the
 * other. A refusal is `null`, never `asksForPerson: false`, because "I could
 * not read this" is not "nobody is needed".
 */
export function secondOpinion(change: ChangeUnderReview): SecondOpinion | null {
  const admitted = admit(change);
  return admitted.refused === null ? opinionOn(admitted.changedFiles) : null;
}

/** The second classifier over a list already known to be readable. */
function opinionOn(changedFiles: readonly unknown[]): SecondOpinion {
  const reasons = new Set<SecondOpinionReason>();
  const detail: string[] = [];
  for (const path of changedFiles) {
    const reason = secondOpinionReason(path);
    if (reason === null) continue;
    reasons.add(reason);
    detail.push(
      `${normaliseRepoPath(path)} asks for a person (${reason}): ` +
        SECOND_OPINION_MEANING[reason],
    );
  }
  return { asksForPerson: reasons.size > 0, reasons: [...reasons], detail };
}

/**
 * The one place a change is refused, for both entry points.
 *
 * `classifyChange` and `secondOpinion` both read a change through this, so
 * they cannot disagree about whether it was readable: a second copy of these
 * checks would be a second decider that agrees with the first until one of
 * them is edited.
 */
type Admission =
  | { readonly refused: RiskReading }
  | { readonly refused: null; readonly changedFiles: readonly unknown[] };

function admit(change: ChangeUnderReview): Admission {
  const { changedFiles, sensitivePaths = [] } = change;
  const refuse = (refusals: RiskRefusal[], detail: string[]): Admission => ({
    refused: unmeasured(refusals, detail),
  });

  // Not only `null`: a config or caller can hand over one path where a list
  // belongs, and reading it as a list would throw, not refuse.
  if (changedFiles === null || !Array.isArray(changedFiles)) {
    return refuse(["CHANGED_FILES_UNREADABLE"], [
      "The changed-file list could not be read as a list. A change whose " +
        "extent is unknown is UNMEASURED, never low risk.",
    ]);
  }
  if (changedFiles.length === 0) {
    return refuse(["CHANGED_FILES_EMPTY"], [
      "The changed-file list was read and is empty. Either the change " +
        "touches nothing, or the list was produced wrongly; those are " +
        "different facts and neither is low risk.",
    ]);
  }

  if (!Array.isArray(sensitivePaths)) {
    return refuse(["SENSITIVE_PATH_UNREADABLE"], [
      `The configured sensitive paths are not a list: ` +
        `${JSON.stringify(sensitivePaths)}. Write them as a list of ` +
        `directories, even when there is one.`,
    ]);
  }

  // The CONFIGURED side is read before the change is. `underPrefix` refuses a
  // prefix it cannot read by returning false, which at this call site would
  // mean "not sensitive" — so the decision it defers to the caller is taken
  // here, explicitly, and taken toward refusing.
  const badPrefixes = sensitivePaths.filter(
    s => normaliseRepoPath(typeof s === "string" ? s.replace(/\/+$/, "") : s) === null,
  );
  if (badPrefixes.length > 0) {
    return refuse(["SENSITIVE_PATH_UNREADABLE"], [
      `${badPrefixes.length} configured sensitive path(s) could not be read ` +
        `as a repository path: ` +
        `${badPrefixes.slice(0, 3).map(p => JSON.stringify(p)).join(", ")}. ` +
        `Globs are not supported — write the directory. A prefix the ` +
        `classifier cannot read is a prefix it cannot enforce, and matching ` +
        `nothing would report LOW on exactly the paths the setting exists ` +
        `to catch.`,
    ]);
  }

  const unreadable = changedFiles.filter(p => normaliseRepoPath(p) === null);
  if (unreadable.length > 0) {
    return refuse(["CHANGED_FILE_UNREADABLE"], [
      `${unreadable.length} of ${changedFiles.length} changed-file entr(ies) ` +
        `could not be read as a repository path: ` +
        `${unreadable.slice(0, 3).map(p => JSON.stringify(p)).join(", ")}. ` +
        `A path the classifier cannot read is a path it cannot compare ` +
        `against a sensitive prefix.`,
    ]);
  }

  return { refused: null, changedFiles };
}

/**
 * Read a change and say which tier it is in, or refuse.
 *
 * The order is deliberate and is the same ordering lesson as the filing gate:
 * **refusals are read before escalations are counted.** A list with an
 * unreadable entry is UNMEASURED even if another entry already forced HIGH,
 * because "HIGH, and also I could not read part of this" is a reading the
 * caller must see rather than one it should be spared.
 */
export function classifyChange(change: ChangeUnderReview, record?: OutcomeRecord | null): RiskReading {
  const evidence = ceilingsFromEvidence(record, change.sensitivePaths ?? []);
  const ceiling = evidence.low;
  return classifyAt(change, ceiling, ceilingNote(evidence));
}

/**
 * The classification itself, at a given LOW ceiling. Not exported: the only
 * ceilings it is handed are `ceilingsFromEvidence`'s, from `classifyChange`
 * and from the replay inside `ceilingsFromEvidence`.
 */
function classifyAt(change: ChangeUnderReview, ceiling: TierCeiling, note: string | null): RiskReading {
  const detail: string[] = [];
  const admitted = admit(change);
  if (admitted.refused !== null) return admitted.refused;
  const { changedFiles } = admitted;
  const { linesChanged, sensitivePaths = [] } = change;

  // CRC-E3: asked once the list is known to be readable, before the tier is
  // known, so its answer cannot depend on the tier's.
  const second = opinionOn(changedFiles);

  const reasons = new Set<RiskReason>();
  for (const path of changedFiles) {
    const reason = alwaysHighReason(path, sensitivePaths);
    if (reason !== null) {
      reasons.add(reason);
      detail.push(
        `${normaliseRepoPath(path)} forces HIGH (${reason}): ` +
          `${RISK_TIERS.high.meaning}`,
      );
    }
  }
  if (reasons.size > 0) return at("high", [...reasons], detail, second);

  if (typeof linesChanged !== "number" || !Number.isFinite(linesChanged)) {
    detail.push(
      "The size of this change was not supplied, so it is not known to be " +
        "small. Unknown size is MEDIUM, not LOW.",
    );
    return at("medium", ["SIZE_UNKNOWN"], detail, second);
  }
  if (note !== null) detail.push(note);
  if (changedFiles.length > ceiling.maxFiles || linesChanged > ceiling.maxLines) {
    detail.push(
      `${changedFiles.length} file(s) and ${linesChanged} line(s) changed, ` +
        `over the LOW ceiling of ${ceiling.maxFiles} file(s) and ` +
        `${ceiling.maxLines} line(s).`,
    );
    return at("medium", ["SIZE"], detail, second);
  }

  // The tier's sentence says to arm auto-merge. Beside a second classifier
  // that asks for a person it would contradict the count, so it is left out
  // and `at` says why a person is needed instead.
  detail.push(
    `${changedFiles.length} file(s) and ${linesChanged} line(s) changed, no ` +
      `sensitive path touched.` +
      (second.asksForPerson ? "" : ` ${RISK_TIERS.low.meaning}`),
  );
  return at("low", ["NO_ESCALATION"], detail, second);
}

function at(
  tier: RiskTier,
  reasons: RiskReason[],
  detail: string[],
  second: SecondOpinion,
): RiskReading {
  const tierCount = RISK_TIERS[tier].humansRequired;
  const humansRequired = second.asksForPerson ? Math.max(tierCount, 1) : tierCount;
  if (humansRequired > tierCount) {
    detail.push(
      `The ${tier} tier needs ${tierCount} person(s); the second classifier ` +
        `asks for ${humansRequired} (${second.reasons.join(", ")}).`,
    );
  }
  return {
    tier,
    humansRequired,
    reasons,
    refusals: [],
    detail,
    secondOpinion: second,
  };
}

function unmeasured(refusals: RiskRefusal[], detail: string[]): RiskReading {
  return {
    tier: null,
    humansRequired: null,
    reasons: [],
    refusals,
    detail,
    secondOpinion: null,
  };
}

// ── #3105: tiers start strict and loosen with evidence ───────────

/** The largest change a tier admits: over either number, the change is not in it. */
export interface TierCeiling {
  readonly maxFiles: number;
  readonly maxLines: number;
}

/** Frozen, so a hand edit at run time throws instead of moving a tier. */
const rung = (maxFiles: number, maxLines: number): TierCeiling => Object.freeze({ maxFiles, maxLines });

/**
 * LOW's rungs, strictest first. Rung 0 is the ceiling the size axis has
 * always used. The rungs above it are a default decided on #3105, not a
 * measurement: each is the size a change may grow to once the rung below
 * has a clean record.
 */
export const LOW_LADDER: readonly TierCeiling[] = Object.freeze([
  rung(LOW_MAX_FILES, LOW_MAX_LINES),
  rung(8, 250),
  rung(12, 400),
]);

/** The rung every tier starts on, and snaps back to. */
export const STRICT_STEP = 0;

/** Clean outcomes at a tier, since it last moved, that loosen it one rung. A default decided on #3105. */
export const CLEAN_OUTCOMES_PER_STEP = 20;

/** How many rungs each tier has. Only LOW climbs: see the module docblock. */
const RUNGS: Readonly<Record<RiskTier, number>> = { low: LOW_LADDER.length, medium: 1, high: 1 };
const TIERS: readonly RiskTier[] = ["low", "medium", "high"];

/** One merge on the read ref's first-parent line, as `readOutcomeRecord` reads it. */
export interface MergeOutcome {
  readonly sha: string;
  /** Every path it changed against its first parent; a rename names both sides. */
  readonly changedFiles: readonly string[];
  /** Lines added plus lines deleted. `null` when git could not count a file's (a binary file). */
  readonly linesChanged: number | null;
  /**
   * `null` when the merge is not a revert. Otherwise the landed commits it
   * reverted — empty for a revert that names none, such as a hand-titled
   * `Revert "…"` with git's line removed.
   */
  readonly reverts: readonly string[] | null;
}

/** The outcome record: `lib/revert-rate.ts`'s `readOutcomeRecord` writes it, and nothing else should. */
export interface OutcomeRecord {
  readonly reading: "MEASURED" | "UNMEASURED";
  readonly unmeasuredReasons: readonly string[];
  /** Every git command that produced it, in the order they ran. */
  readonly commands: readonly string[];
  /** Oldest first. */
  readonly outcomes: readonly MergeOutcome[];
}

/** Where one tier stands after the record is replayed. */
export interface TierStanding {
  /** Its rung. `STRICT_STEP` is strict. */
  readonly step: number;
  /** Clean outcomes at this tier since it last moved. */
  readonly clean: number;
  /** Outcomes the replay classified at this tier. */
  readonly outcomes: number;
  /** Reverts of changes merged at this tier. */
  readonly reverts: number;
}

export interface EvidenceCeilings {
  /**
   * `NONE`: no record was handed over. `UNMEASURED`: one was, and it could
   * not be read. Every tier is strict in both, and they are different facts.
   */
  readonly evidence: "NONE" | "MEASURED" | "UNMEASURED";
  /** The LOW ceiling `classifyChange` classifies at. */
  readonly low: TierCeiling;
  readonly tiers: Readonly<Record<RiskTier, TierStanding>>;
  /** Reverts naming no change the record holds, oldest first. Each one snapped every tier. */
  readonly unattributedReverts: readonly string[];
  readonly detail: readonly string[];
}

type Standing = { step: number; clean: number; outcomes: number; reverts: number };

function snap(s: Standing): void { s.step = STRICT_STEP; s.clean = 0; }

function tierAt(o: MergeOutcome, ceiling: TierCeiling, sensitivePaths: readonly unknown[]): RiskTier | null {
  if (o === null || typeof o !== "object") return null;
  const change = { changedFiles: o.changedFiles, linesChanged: o.linesChanged ?? undefined, sensitivePaths };
  return classifyAt(change as ChangeUnderReview, ceiling, null).tier;
}

/**
 * Replay an outcome record, oldest first, and say where each tier stands.
 *
 * Each merge is classified at the LOW ceiling in force when it landed. A
 * revert snaps the tier its change merged at; a revert of a change the
 * record does not hold, or of one whose tier could not be read, or naming
 * none, snaps every tier. A merge whose change cannot be read counts toward
 * no tier. With no record, or one that is not MEASURED, every tier is strict.
 *
 * `sensitivePaths` are the owner paths `classifyChange` is given, so a past
 * merge is classified the way a change now would be.
 */
export function ceilingsFromEvidence(
  record?: OutcomeRecord | null,
  sensitivePaths: readonly unknown[] = [],
): EvidenceCeilings {
  const fresh = (): Standing => ({ step: STRICT_STEP, clean: 0, outcomes: 0, reverts: 0 });
  const state: Record<RiskTier, Standing> = { low: fresh(), medium: fresh(), high: fresh() };
  const unattributed: string[] = [];
  const detail: string[] = [];
  const result = (evidence: EvidenceCeilings["evidence"]): EvidenceCeilings => ({
    evidence,
    low: LOW_LADDER[state.low.step]!,
    tiers: { low: { ...state.low }, medium: { ...state.medium }, high: { ...state.high } },
    unattributedReverts: unattributed,
    detail,
  });

  if (record === undefined || record === null) {
    detail.push("No outcome record was handed over, so every tier is strict.");
    return result("NONE");
  }
  if (typeof record !== "object" || !Array.isArray(record.outcomes)) {
    detail.push("The outcome record could not be read as a record, so every tier is strict.");
    return result("UNMEASURED");
  }
  if (record.reading !== "MEASURED") {
    const why = Array.isArray(record.unmeasuredReasons) ? record.unmeasuredReasons.join("; ") : "no reason given";
    detail.push(`The outcome record is UNMEASURED (${why}), so every tier is strict.`);
    return result("UNMEASURED");
  }

  const tierOf = new Map<string, RiskTier | null>();
  for (const o of record.outcomes) {
    const sha = o !== null && typeof o === "object" ? String(o.sha) : String(o);
    if (o === null || typeof o !== "object" || o.reverts !== null) {
      const targets: readonly unknown[] =
        o !== null && typeof o === "object" && Array.isArray(o.reverts) ? o.reverts : [];
      const tiers = targets.map(t => (typeof t === "string" ? tierOf.get(t) : undefined));
      if (targets.length === 0 || tiers.some(t => t === undefined || t === null)) {
        unattributed.push(sha);
        for (const t of TIERS) snap(state[t]);
      }
      for (const t of tiers) {
        if (t === undefined || t === null) continue;
        state[t].reverts += 1;
        snap(state[t]);
      }
    }
    const tier = tierAt(o, LOW_LADDER[state.low.step]!, sensitivePaths);
    tierOf.set(sha, tier);
    if (tier === null) continue;
    const s = state[tier];
    s.outcomes += 1;
    s.clean += 1;
    if (s.clean < CLEAN_OUTCOMES_PER_STEP || s.step >= RUNGS[tier] - 1) continue;
    s.step += 1;
    s.clean = 0;
  }
  return result("MEASURED");
}

/** The line a reading carries when its LOW ceiling is not the strict rung, saying what moved it. */
function ceilingNote(read: EvidenceCeilings): string | null {
  const low = read.tiers.low;
  if (low.step === STRICT_STEP) return null;
  return (
    `The LOW ceiling is ${read.low.maxFiles} file(s) and ${read.low.maxLines} line(s), ` +
    `rung ${low.step} of ${LOW_LADDER.length - 1}, loosened by recorded outcomes: ` +
    `${low.outcomes} LOW outcome(s), ${low.reverts} revert(s), and none since it was last strict.`
  );
}
