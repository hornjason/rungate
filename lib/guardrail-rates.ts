/**
 * The guardrail: the revert rate and the incident rate, each read over a
 * window and over the window of the same length before it, and whether
 * either one rose (#3231, a slice of #3143).
 *
 * The code-review convergence spec's measurement section names these two
 * rates as the guardrail on everything else it builds: if they rise, human
 * time was moved, not saved. One rate in one window cannot rise, so this
 * module reads two adjacent windows and compares them.
 *
 * ## The two rates
 *
 * - **Revert rate** — `readRevertRate` in `./revert-rate`, unchanged:
 *   reverts per merge on the ref's first-parent line.
 * - **Incident rate** — `readIncidentRate`, below: confirmed rows of the
 *   incident case set (`./incident-cases`) whose `fixedBy` pull request
 *   merged in the window, over the window's merges. It is dated by the fix,
 *   as the revert rate is dated by the revert: both count harm FOUND in the
 *   window. A merge names its pull request by the `(#N)` that ends a squash
 *   subject, or by GitHub's `Merge pull request #N from …`; a merge naming
 *   neither stays in the population and is counted as `unnumbered`, because
 *   no case can be matched to it. When a window holds one and a row matches
 *   no numbered merge there, the window is UNMEASURED: that row's fix may be
 *   the unnumbered merge (a rebase merge, a retitled squash).
 *
 * The incident rate is a floor of what the case set holds, and the set is
 * filled by people (`evals/incident-cases/README.md`). Only a confirmed row
 * counts. A set with no confirmed row is UNMEASURED — never a rate of zero,
 * because zero over N there reads as "no incidents" while nobody has looked.
 * So is a WINDOW holding an unconfirmed row: confirmation lags the incident,
 * so the newest window holds the most unconfirmed rows, and counting them as
 * zero would read a doubling of incidents as a fall.
 *
 * The case set is read from the pinned commit (`git show <sha>:<path>`), not
 * from the working tree, so an uncommitted edit cannot change a reading that
 * names a commit.
 *
 * ## The windows
 *
 * The current window is `[since, until]`. The previous one has the same
 * length and ends ONE SECOND before `since`: git's `--since` and `--until`
 * are both inclusive, and commit dates have one-second resolution, so
 * windows sharing an edge would count a commit at that instant twice.
 *
 * All four readings run against one commit, resolved from the ref once
 * before anything else is read. A ref that moves between reads would
 * otherwise hand the comparison two different histories.
 *
 * ## The verdict
 *
 * Each rate's trend is ROSE, HELD or FELL, or UNMEASURED when either window
 * could not be read. The guardrail is TRIPPED when any trend ROSE, even with
 * the other UNMEASURED, since a measured rise is a rise. It is HELD only when
 * both trends were read and neither rose, and UNMEASURED otherwise.
 *
 * It is a READING, not a gate: nothing refuses a merge on it. Making it one
 * is a gate change, and a gate change needs an ADR.
 */
import {
  CONFIRMATIONS_PATH,
  INCIDENT_CASES_PATH,
  parseConfirmationRecords,
  gitRowWriters,
  readIncidentCasesFrom,
  type ConfirmationRecords,
  type IncidentCase,
  type IncidentCaseReading,
} from "./incident-cases";
import {
  GIT_LOG_FAILED,
  LOG_FORMAT,
  NOT_A_GIT_REPOSITORY,
  NO_MERGES_IN_WINDOW,
  REF_UNREAD,
  SHALLOW_HISTORY,
  readRevertRate,
  runGit,
  type GitRunner,
  type RevertRateReading,
} from "./revert-rate";

/** The case set holds no row a person confirmed. */
export const NO_CONFIRMED_CASES = "NO_CONFIRMED_CASES";
/** Rows fixed in this window are in the case set and no person has confirmed them yet. */
export const UNCONFIRMED_IN_WINDOW = "UNCONFIRMED_IN_WINDOW";
/** The case set could not be read, or a row in it is malformed. */
export const CASE_SET_REFUSED = "CASE_SET_REFUSED";
/**
 * A row no numbered merge in this window places, while a merge here names no
 * pull request: the row's fix may be that merge (a rebase merge, a retitled
 * squash), so counting it as no incident could read a rise as a fall.
 */
export const UNPLACED_BESIDE_UNNUMBERED = "UNPLACED_BESIDE_UNNUMBERED";

/** A closed window on a ref. Both edges are ISO 8601 instants, both inclusive. */
export interface GuardrailWindow {
  ref: string;
  since: string;
  until: string;
}

export interface IncidentRateReading {
  reading: "MEASURED" | "UNMEASURED";
  unmeasuredReasons: string[];
  /** Every git command that produced this reading, in the order they ran. */
  commands: string[];
  window: GuardrailWindow;
  /** First-parent commits in the window. `null` when the log was never read. */
  merges: number | null;
  /** Merges in the window that name no pull request. */
  unnumbered: number;
  /** Confirmed cases whose `fixedBy` pull request merged in the window. */
  incidents: IncidentCase[];
  /** Unconfirmed cases whose `fixedBy` pull request merged in the window. */
  unconfirmed: number;
  /** `incidents / merges`. `null` whenever the reading is UNMEASURED. */
  rate: number | null;
}

export type RateTrend = "ROSE" | "HELD" | "FELL" | "UNMEASURED";
export type GuardrailVerdict = "TRIPPED" | "HELD" | "UNMEASURED";

export interface GuardrailReading {
  verdict: GuardrailVerdict;
  /** The guardrail's own reasons: the ref could not be resolved. */
  unmeasuredReasons: string[];
  /** The command that resolved the ref. Each rate carries its own. */
  commands: string[];
  ref: string;
  /** The commit all four readings ran against. `null` when the ref did not resolve. */
  sha: string | null;
  previous: { since: string; until: string };
  current: { since: string; until: string };
  revert: { previous: RevertRateReading; current: RevertRateReading; trend: RateTrend };
  incident: { previous: IncidentRateReading; current: IncidentRateReading; trend: RateTrend };
}

const SQUASH_PR = /\(#(\d+)\)\s*$/;
const MERGE_COMMIT_PR = /^Merge pull request #(\d+) from \S/;

/** The pull request a first-parent commit's subject names, or `null` for a direct push. */
export function pullRequestOf(subject: string): number | null {
  const m = SQUASH_PR.exec(subject) ?? MERGE_COMMIT_PR.exec(subject);
  return m ? Number(m[1]) : null;
}

const instant = (ms: number): string => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

/** The window of the same length before `w`, ending one second before `w.since`. */
export function previousWindow(w: { since: string; until: string }): { since: string; until: string } {
  const since = Date.parse(w.since);
  const until = Date.parse(w.until);
  return { since: instant(since - (until - since)), until: instant(since - 1000) };
}

/** Whether a rate went up from the previous window to the current one. */
export function trendOf(previous: number | null, current: number | null): RateTrend {
  if (previous === null || current === null) return "UNMEASURED";
  if (current > previous) return "ROSE";
  return current === previous ? "HELD" : "FELL";
}

function shellWord(s: string): string {
  return /^[\w./:=%@+,-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
}

function printed(root: string, args: string[]): string {
  return ["git", "-C", root, ...args].map(shellWord).join(" ");
}

/** Read the incident rate of `window.ref` over the window. Never throws on a git failure. */
export function readIncidentRate(
  root: string,
  window: GuardrailWindow,
  cases: IncidentCaseReading,
  deps: { git?: GitRunner } = {},
): IncidentRateReading {
  const git = deps.git ?? runGit;
  const reasons: string[] = [];
  const commands: string[] = [];
  if (cases.reading === "REFUSED") {
    reasons.push(`${CASE_SET_REFUSED}: ${cases.problems.join("; ")}`);
  } else if (cases.reading === "UNMEASURED") {
    reasons.push(
      cases.why
        ? `${NO_CONFIRMED_CASES}: the case set holds ${cases.rows.length} row(s) and its confirmations were not read — ${cases.why} — ` +
            "so a rate over it would read as no incidents while nobody has looked"
        : `${NO_CONFIRMED_CASES}: the case set holds ${cases.rows.length} row(s) and a person has confirmed none, ` +
            "so a rate over it would read as no incidents while nobody has looked",
    );
  }
  // Rows whose confirmations were never read prove nothing, so none is listed as an incident (#4559).
  const rows = cases.reading === "REFUSED" || (cases.reading === "UNMEASURED" && cases.why) ? [] : cases.rows;
  const reading = (merges: number | null, prs: Set<number> = new Set(), unnumbered = 0): IncidentRateReading => {
    const fixedHere = rows.filter(r => prs.has(r.fixedBy));
    const incidents = fixedHere.filter(r => r.confirmedBy !== null);
    const unconfirmed = fixedHere.filter(r => r.confirmedBy === null);
    if (unconfirmed.length > 0) {
      reasons.push(
        `${UNCONFIRMED_IN_WINDOW}: ${unconfirmed.length} row(s) fixed in this window (by ` +
          `${unconfirmed.map(r => `#${r.fixedBy}`).join(", ")}) await a person's confirmation, and counting them as no ` +
          "incident would read a rise as a fall",
      );
    }
    const unplaced = rows.filter(r => !prs.has(r.fixedBy));
    if (unnumbered > 0 && unplaced.length > 0) {
      reasons.push(
        `${UNPLACED_BESIDE_UNNUMBERED}: ${unnumbered} merge(s) in this window name no pull request, and ` +
          `${unplaced.length} row(s) (fixed by ${unplaced.map(r => `#${r.fixedBy}`).join(", ")}) match no numbered merge here, ` +
          "so a row's fix may be one of those merges and counting it as no incident could read a rise as a fall",
      );
    }
    const measured = reasons.length === 0;
    return {
      reading: measured ? "MEASURED" : "UNMEASURED",
      unmeasuredReasons: reasons,
      commands,
      window,
      merges,
      unnumbered,
      incidents,
      unconfirmed: unconfirmed.length,
      rate: measured && merges ? incidents.length / merges : null,
    };
  };

  const shallow = git(root, ["rev-parse", "--is-shallow-repository"]);
  if (shallow.status !== 0) {
    reasons.push(`${NOT_A_GIT_REPOSITORY}: ${root} — ${shallow.err || `git exited ${shallow.status}`}`);
    return reading(null);
  }
  if (shallow.out.trim() === "true") {
    reasons.push(`${SHALLOW_HISTORY}: ${root} is a shallow clone, so every count would be a floor`);
    return reading(null);
  }

  // The revert rate's own log, so the two rates share one population.
  const logArgs = [
    "log",
    "--first-parent",
    `--since=${window.since}`,
    `--until=${window.until}`,
    `--format=${LOG_FORMAT}`,
    window.ref,
    "--",
  ];
  commands.push(printed(root, logArgs));
  const log = git(root, logArgs);
  if (log.status !== 0) {
    reasons.push(`${GIT_LOG_FAILED}: ${log.err || `git exited ${log.status}`}`);
    return reading(null);
  }
  const subjects = log.out
    .split("\x1e")
    .map(r => r.replace(/^\n/, ""))
    .filter(r => r.length > 0)
    .map(r => r.split("\x1f")[3] ?? "");
  if (subjects.length === 0) {
    reasons.push(`${NO_MERGES_IN_WINDOW}: no commit on ${window.ref}'s first-parent line in the window. A rate over nothing is not zero.`);
    return reading(0);
  }
  const prs = new Set<number>();
  let unnumbered = 0;
  for (const s of subjects) {
    const pr = pullRequestOf(s);
    if (pr === null) unnumbered++;
    else prs.add(pr);
  }
  return reading(subjects.length, prs, unnumbered);
}

function unreadRevert(window: GuardrailWindow, reason: string): RevertRateReading {
  return {
    reading: "UNMEASURED",
    unmeasuredReasons: [reason],
    commands: [],
    window,
    merges: null,
    reverts: [],
    notCounted: [],
    undecided: [],
    rate: null,
  };
}

function unreadIncident(window: GuardrailWindow, reason: string): IncidentRateReading {
  return {
    reading: "UNMEASURED",
    unmeasuredReasons: [reason],
    commands: [],
    window,
    merges: null,
    unnumbered: 0,
    incidents: [],
    unconfirmed: 0,
    rate: null,
  };
}

/** The case set as the pinned commit holds it. A path the commit lacks is refused, not empty. */
function casesAt(root: string, sha: string, git: GitRunner, commands: string[]): IncidentCaseReading {
  const showArgs = ["show", `${sha}:${INCIDENT_CASES_PATH}`];
  commands.push(printed(root, showArgs));
  const shown = git(root, showArgs);
  if (shown.status !== 0) {
    return {
      reading: "REFUSED",
      problems: [`${INCIDENT_CASES_PATH} could not be read at ${sha} (${shown.err || `git exited ${shown.status}`})`],
    };
  }
  // The confirmations are read at the same commit as the set: a confirmation
  // from later proves nothing about the set as it stood then (#4559).
  const recordsArgs = ["show", `${sha}:${CONFIRMATIONS_PATH}`];
  commands.push(printed(root, recordsArgs));
  const recordsShown = git(root, recordsArgs);
  const records: ConfirmationRecords =
    recordsShown.status === 0
      ? parseConfirmationRecords(recordsShown.out)
      : {
          problem: `${CONFIRMATIONS_PATH} could not be read at ${sha} (${recordsShown.err || `git exited ${recordsShown.status}`})`,
          unmeasured: true,
        };
  // Each confirmed row is bound to the commit that last wrote it AT the pinned
  // sha, as the live reader binds it on the tree (#4796). History that cannot
  // be read is UNMEASURED, never a clean set.
  return readIncidentCasesFrom(shown.out, records, confirmed => gitRowWriters(root, confirmed, sha, args => commands.push(printed(root, args))));
}

/**
 * Read both rates over `window` and the window before it, against one
 * resolved commit. The case set defaults to the one that commit holds.
 */
export function readGuardrail(
  root: string,
  window: GuardrailWindow,
  deps: { git?: GitRunner; cases?: IncidentCaseReading } = {},
): GuardrailReading {
  const git = deps.git ?? runGit;
  const previous = previousWindow(window);
  const current = { since: window.since, until: window.until };
  const revArgs = ["rev-parse", "--verify", "--quiet", `${window.ref}^{commit}`];
  const commands = [printed(root, revArgs)];
  const rev = git(root, revArgs);
  const sha = rev.out.trim();

  if (rev.status !== 0 || !/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(sha)) {
    const reason = `${REF_UNREAD}: ${window.ref} did not resolve to one commit — ${rev.err || `git exited ${rev.status}`}`;
    const at = (w: { since: string; until: string }) => ({ ref: window.ref, ...w });
    return {
      verdict: "UNMEASURED",
      unmeasuredReasons: [reason],
      commands,
      ref: window.ref,
      sha: null,
      previous,
      current,
      revert: { previous: unreadRevert(at(previous), reason), current: unreadRevert(at(current), reason), trend: "UNMEASURED" },
      incident: {
        previous: unreadIncident(at(previous), reason),
        current: unreadIncident(at(current), reason),
        trend: "UNMEASURED",
      },
    };
  }

  const cases = deps.cases ?? casesAt(root, sha, git, commands);
  const at = (w: { since: string; until: string }): GuardrailWindow => ({ ref: sha, ...w });
  const revertPrevious = readRevertRate(root, at(previous), { git });
  const revertCurrent = readRevertRate(root, at(current), { git });
  const incidentPrevious = readIncidentRate(root, at(previous), cases, { git });
  const incidentCurrent = readIncidentRate(root, at(current), cases, { git });
  const revertTrend = trendOf(revertPrevious.rate, revertCurrent.rate);
  const incidentTrend = trendOf(incidentPrevious.rate, incidentCurrent.rate);
  const trends = [revertTrend, incidentTrend];
  const verdict: GuardrailVerdict = trends.includes("ROSE")
    ? "TRIPPED"
    : trends.every(t => t === "HELD" || t === "FELL")
      ? "HELD"
      : "UNMEASURED";

  return {
    verdict,
    unmeasuredReasons: [],
    commands,
    ref: window.ref,
    sha,
    previous,
    current,
    revert: { previous: revertPrevious, current: revertCurrent, trend: revertTrend },
    incident: { previous: incidentPrevious, current: incidentCurrent, trend: incidentTrend },
  };
}
