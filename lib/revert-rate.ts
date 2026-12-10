/**
 * Reverts per merge over a window, read off a ref's first-parent history
 * (#1660, slice 2).
 *
 * The revert half of the guardrail the code-review convergence spec names in
 * CRC-M10: if reverts rise while review rounds fall, human time was moved,
 * not saved. The incident half waits on #1658's case set, so this module
 * reads reverts only.
 *
 * ## The population
 *
 * A MERGE is one commit on `<ref>`'s first-parent line inside the window — a
 * squash merge, a merge commit, or a direct push. Commits inside a merged
 * branch are not merges: they never landed on their own. A merge commit's
 * branch IS read, though — the commits it brought in (`^<first parent>
 * <other parents>`) — because a revert landed by `git merge` lives there. The
 * rate is reverts over merges, revert merges included in the denominator.
 *
 * The reading prints the git command it ran beside the rate, so a reader
 * re-runs it and gets the same population. Zero reverts over N merges is a
 * reading, and N is always printed so a zero cannot pass for "nothing was
 * read". A window with no merges is UNMEASURED: a rate over nothing is not 0.
 *
 * ## The detector — `classifyRevert`, the one binding
 *
 * A merge's TITLE is its subject, except for a GitHub merge commit, whose
 * subject is `Merge pull request #N from owner/branch` and whose PR title is
 * the body's first line.
 *
 * A merge's LINES are git's own `This reverts commit <sha>.` lines in its
 * message and, for a merge commit, in the commits its branch brought in. A
 * line's commit LANDED when it is an ancestor of `<ref>` and not one of the
 * commits this merge itself brought in.
 *
 * A merge whose lines ALL name commits that never landed is NOT a revert,
 * whatever its title: it reverted nothing that landed. A squash merge pastes
 * the branch's commit messages into its body, so a PR branch that reverted
 * one of its OWN commits carries the line too. Measured on this repository's
 * `main` on 2026-11-30: two squash merges carry the line (f2c362f75,
 * 0b028f1bc) and neither reverted anything that landed. Those are listed in
 * `notCounted`, not dropped silently. When the ancestry cannot be read, a
 * merge with lines is listed in `undecided` instead.
 *
 * Otherwise a merge is a REVERT when either:
 *
 * - its title starts with `Revert "` — a PR titled the way GitHub's Revert
 *   button titles it, or the subject `git revert` writes by default; or
 * - one of its lines names a commit that landed. This catches a `git
 *   revert` whose subject was rewritten, git's `Reapply "…"` (a revert of a
 *   revert), and a revert branch landed by `git merge`.
 *
 * ## What this does NOT count
 *
 * - **A hand-titled revert with git's line removed** — `revert: back out X`
 *   with no `This reverts commit` line. It undercounts, which is the
 *   dangerous direction for a guardrail; it is asserted as a case in
 *   `test/revert-rate.test.ts` rather than described here and left unread.
 * - **A revert of a revert reads as a revert.** It reverted a change that
 *   landed, so by this definition it is one.
 * - **A revert of a commit that never reached `<ref>` itself** — a stale
 *   branch reverting the pre-squash commit of work that landed as a squash.
 *   To this detector it is the same shape as a branch reverting its own WIP,
 *   so it is listed in `notCounted`, with its subject, rather than counted.
 *
 * ## UNMEASURED, by name
 *
 * Not a repository, a shallow clone (a truncated history makes every count a
 * floor), a log git could not read (an unknown ref), a window with no merges,
 * and an ancestry that could not be read while a revert line needed it.
 */
import { spawnSync } from "child_process";

import type { MergeOutcome, OutcomeRecord } from "./risk-tier";

export const NOT_A_GIT_REPOSITORY = "NOT_A_GIT_REPOSITORY";
export const SHALLOW_HISTORY = "SHALLOW_HISTORY";
export const GIT_LOG_FAILED = "GIT_LOG_FAILED";
export const NO_MERGES_IN_WINDOW = "NO_MERGES_IN_WINDOW";
export const ANCESTRY_UNREAD = "ANCESTRY_UNREAD";
/** #3105: the ref could not be resolved to one commit to pin both reads to. */
export const REF_UNREAD = "REF_UNREAD";
/** #3105: the revert read and the size read describe different merges in one window. */
export const READS_DISAGREE = "READS_DISAGREE";

/**
 * The `--format` the log runs with. `%x1f`/`%x1e` are git's own hex escapes,
 * so the printed command is plain ASCII and re-runs as printed.
 */
export const LOG_FORMAT = "%H%x1f%P%x1f%cI%x1f%s%x1f%b%x1e";

/** The `--format` a merge commit's branch is read with: each commit's sha and whole message. */
export const BRANCH_FORMAT = "%H%x1f%B%x1e";

export interface RevertRateWindow {
  /** The ref whose first-parent line is read. */
  ref: string;
  /** An ISO 8601 instant: the window's start. */
  since: string;
  /** An ISO 8601 instant: the window's end. Absent reads up to the ref's tip. */
  until?: string;
}

export interface RevertMerge {
  sha: string;
  /** Committer date, strict ISO 8601. */
  date: string;
  subject: string;
  via: "subject" | "trailer";
  /** The landed commits its `This reverts commit` lines name. Empty for a subject-only revert. */
  reverts: string[];
}

export interface NotCountedMerge {
  sha: string;
  subject: string;
  /** The commits its `This reverts commit` lines name, none of which is an ancestor of the ref. */
  names: string[];
}

export interface RevertRateReading {
  reading: "MEASURED" | "UNMEASURED";
  unmeasuredReasons: string[];
  /** Every git command that produced this reading, in the order they ran. */
  commands: string[];
  window: RevertRateWindow;
  /** First-parent commits in the window. `null` when the log was never read. */
  merges: number | null;
  reverts: RevertMerge[];
  notCounted: NotCountedMerge[];
  /** Merges carrying revert lines while the ancestry that decides them could not be read. */
  undecided: NotCountedMerge[];
  /** `reverts / merges`. `null` whenever the reading is UNMEASURED. */
  rate: number | null;
}

export type RevertVerdict =
  | { kind: "revert"; via: "subject" | "trailer"; reverts: string[] }
  | { kind: "trailer-not-landed"; names: string[] }
  | { kind: "not-a-revert" };

const REVERT_SUBJECT = /^Revert "/;
const REVERT_LINE = /This reverts commit ([0-9a-f]{40})/g;
const GITHUB_MERGE_SUBJECT = /^Merge pull request #\d+ from \S+$/;

/** A merge's title: its subject, or for a GitHub merge commit the body's first non-blank line. */
export function titleOf(subject: string, body: string): string {
  if (!GITHUB_MERGE_SUBJECT.test(subject)) return subject;
  return body.split("\n").find(l => l.trim() !== "")?.trim() ?? "";
}

/** The shas a message's `This reverts commit <sha>` lines name, in order, deduplicated. */
export function revertLines(message: string): string[] {
  return [...new Set([...message.matchAll(REVERT_LINE)].map(m => m[1]!))];
}

/**
 * THE detector. One binding, so there is one thing to mutate: a second place
 * deciding "is this merge a revert" would survive any mutation of this one.
 * `introduced` is the messages of the commits a merge commit's branch brought
 * in, read for lines only; the title comes from `subject` and `body`.
 */
export function classifyRevert(
  subject: string,
  body: string,
  landed: (sha: string) => boolean,
  introduced = "",
): RevertVerdict {
  const names = revertLines(`${body}\n${introduced}`);
  const reverted = names.filter(landed);
  if (names.length > 0 && reverted.length === 0) return { kind: "trailer-not-landed", names };
  if (REVERT_SUBJECT.test(titleOf(subject, body))) return { kind: "revert", via: "subject", reverts: reverted };
  if (reverted.length > 0) return { kind: "revert", via: "trailer", reverts: reverted };
  return { kind: "not-a-revert" };
}

const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;
const ZONED_INSTANT =
  /^(\d{4})-(\d{2})-(\d{2})T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;

/**
 * The window start a person typed, as an ISO instant with no milliseconds,
 * or `null` when it is not one. A bare `YYYY-MM-DD` is midnight UTC; a
 * date-time must carry `Z` or an offset. Refused: git's relative forms
 * (`30 days ago`), a zoneless date-time (Date reads it in the process zone,
 * so one typed value names different instants on different machines), and
 * a day or hour the calendar does not have (Date rolls `2026-02-30` into
 * March). The printed command must name the instant it read.
 */
export function windowStart(raw: string): string | null {
  const m = DATE_ONLY.exec(raw) ?? ZONED_INSTANT.exec(raw);
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const day = new Date(Date.UTC(y, mo - 1, d));
  if (day.getUTCFullYear() !== y || day.getUTCMonth() !== mo - 1 || day.getUTCDate() !== d) return null;
  const at = new Date(DATE_ONLY.test(raw) ? `${raw}T00:00:00Z` : raw);
  if (Number.isNaN(at.getTime())) return null;
  return at.toISOString().replace(/\.\d{3}Z$/, "Z");
}

/** The instant `days` before `now`, in the same spelling as `windowStart`. */
export function daysBefore(now: Date, days: number): string {
  return new Date(now.getTime() - days * 86_400_000).toISOString().replace(/\.\d{3}Z$/, "Z");
}

export interface GitResult {
  status: number;
  out: string;
  err: string;
}
export type GitRunner = (root: string, args: string[]) => GitResult;

/** The real runner. Exported so a test can wrap it and fail one call. */
export const runGit: GitRunner = (root, args) => {
  const r = spawnSync("git", ["-C", root, ...args], {
    timeout: 120_000,
    maxBuffer: 256 * 1024 * 1024,
    encoding: "utf-8",
  });
  if (r.error) return { status: -1, out: "", err: r.error.message };
  return { status: r.status ?? -1, out: r.stdout ?? "", err: (r.stderr ?? "").trim() };
};

/**
 * Git's stderr as one line: a reason lands in a one-line reading, and a host whose scratch
 * directory is on another filesystem makes git print a second line there (#4254).
 */
export function oneLine(text: string): string {
  return text
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(l => l !== "")
    .join(" / ");
}

/** A runner whose `err` is one line, so no reason built from it can split a reading. */
function oneLineErr(run: GitRunner): GitRunner {
  return (root, args) => {
    const r = run(root, args);
    return { ...r, err: oneLine(r.err) };
  };
}

function shellWord(s: string): string {
  return /^[\w./:=%@+,-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
}

function printed(root: string, args: string[]): string {
  return ["git", "-C", root, ...args].map(shellWord).join(" ");
}

/** Read the revert rate of `window.ref` over the window. Never throws on a git failure. */
export function readRevertRate(
  root: string,
  window: RevertRateWindow,
  deps: { git?: GitRunner } = {},
): RevertRateReading {
  const git = oneLineErr(deps.git ?? runGit);
  const reasons: string[] = [];
  const commands: string[] = [];
  const reading = (
    merges: number | null,
    reverts: RevertMerge[],
    notCounted: NotCountedMerge[],
    undecided: NotCountedMerge[] = [],
  ): RevertRateReading => {
    const measured = reasons.length === 0;
    return {
      reading: measured ? "MEASURED" : "UNMEASURED",
      unmeasuredReasons: reasons,
      commands,
      window,
      merges,
      reverts,
      notCounted,
      undecided,
      rate: measured && merges ? reverts.length / merges : null,
    };
  };

  const shallow = git(root, ["rev-parse", "--is-shallow-repository"]);
  if (shallow.status !== 0) {
    reasons.push(`${NOT_A_GIT_REPOSITORY}: ${root} — ${shallow.err || `git exited ${shallow.status}`}`);
    return reading(null, [], []);
  }
  if (shallow.out.trim() === "true") {
    reasons.push(
      `${SHALLOW_HISTORY}: ${root} is a shallow clone, so every count would be a floor. ` +
        "Fetch the full history (actions/checkout with fetch-depth: 0) and read again.",
    );
    return reading(null, [], []);
  }

  const logArgs = [
    "log",
    "--first-parent",
    `--since=${window.since}`,
    ...(window.until ? [`--until=${window.until}`] : []),
    `--format=${LOG_FORMAT}`,
    window.ref,
    "--",
  ];
  commands.push(printed(root, logArgs));
  const log = git(root, logArgs);
  if (log.status !== 0) {
    reasons.push(`${GIT_LOG_FAILED}: ${log.err || `git exited ${log.status}`}`);
    return reading(null, [], []);
  }

  const merges = log.out
    .split("\x1e")
    .map(r => r.replace(/^\n/, ""))
    .filter(r => r.length > 0)
    .map(r => {
      const [sha = "", parents = "", date = "", subject = "", body = ""] = r.split("\x1f");
      return { sha, parents: parents.split(" ").filter(Boolean), date, subject, body, introduced: "", brought: new Set<string>() };
    });

  if (merges.length === 0) {
    reasons.push(`${NO_MERGES_IN_WINDOW}: no commit on ${window.ref}'s first-parent line in the window. A rate over nothing is not zero.`);
    return reading(0, [], []);
  }

  // A merge commit's branch: the commits it brought in, read for revert lines.
  for (const m of merges) {
    if (m.parents.length < 2) continue;
    const branchArgs = ["log", `--format=${BRANCH_FORMAT}`, `^${m.parents[0]}`, ...m.parents.slice(1), "--"];
    commands.push(printed(root, branchArgs));
    const branch = git(root, branchArgs);
    if (branch.status !== 0) {
      reasons.push(`${GIT_LOG_FAILED}: the branch merged by ${m.sha} — ${branch.err || `git exited ${branch.status}`}`);
      continue;
    }
    for (const rec of branch.out.split("\x1e")) {
      const [sha = "", message = ""] = rec.replace(/^\n/, "").split("\x1f");
      if (!sha) continue;
      m.brought.add(sha);
      m.introduced += `${message}\n`;
    }
  }

  // Ancestry is read only when a revert line needs it.
  let landedSet: Set<string> | null = new Set();
  if (merges.some(m => revertLines(`${m.body}\n${m.introduced}`).length > 0)) {
    const revListArgs = ["rev-list", window.ref, "--"];
    commands.push(printed(root, revListArgs));
    const revList = git(root, revListArgs);
    if (revList.status === 0) {
      landedSet = new Set(revList.out.split("\n").filter(Boolean));
    } else {
      landedSet = null;
      reasons.push(
        `${ANCESTRY_UNREAD}: ${revList.err || `git exited ${revList.status}`} — a "This reverts commit" ` +
          "line cannot be told from a squashed branch's own revert without it",
      );
    }
  }

  const reverts: RevertMerge[] = [];
  const notCounted: NotCountedMerge[] = [];
  const undecided: NotCountedMerge[] = [];
  for (const m of merges) {
    // Ancestry unread: no line counts as landed, so a merge with a line goes to `undecided`.
    const landed = (sha: string) => (landedSet?.has(sha) ?? false) && !m.brought.has(sha);
    const verdict = classifyRevert(m.subject, m.body, landed, m.introduced);
    if (verdict.kind === "revert") {
      reverts.push({ sha: m.sha, date: m.date, subject: m.subject, via: verdict.via, reverts: verdict.reverts });
    } else if (verdict.kind === "trailer-not-landed") {
      (landedSet ? notCounted : undecided).push({ sha: m.sha, subject: m.subject, names: verdict.names });
    }
  }
  return reading(merges.length, reverts, notCounted, undecided);
}

/**
 * The `--format` the size read runs with: a record separator, the sha and
 * the committer date, then git's `--numstat` lines for that merge.
 */
export const NUMSTAT_FORMAT = "%x1e%H%x1f%cI";

/**
 * The outcome record tier ceilings loosen against (#3105): every merge in the
 * window, oldest first, with what it changed and what it reverted.
 *
 * It is the revert rate's reading, not a second detector. `readRevertRate`
 * decides which merges are reverts and which landed commits each one names,
 * through `classifyRevert`, and this adds one more read of the same window:
 * each merge's changed paths and line count, against its first parent. The
 * ref is resolved to one commit first, so both reads see one history.
 *
 * It carries no tier. A merge's tier depends on the ceiling in force when it
 * landed, so `ceilingsFromEvidence` in `lib/risk-tier.ts` assigns tiers as
 * it replays the record. Its `asOf` is the window's end — `until`, or the
 * moment of reading when that is earlier — so a revert after `until` is
 * outside the record, and the standing it gives holds as of then. An `until`
 * in the future is not believed: no merge has stood past now, and taking it
 * as the end would settle today's merges SETTLE_DAYS early.
 *
 * `--no-renames` makes a rename two changed paths, both sides, because a move
 * out of a sensitive directory touches it. A binary file has no line count,
 * so its merge's `linesChanged` is `null`. A path git still quotes (a tab, a
 * newline, a double quote) reaches the classifier quoted, which refuses it,
 * so that merge counts toward no tier.
 *
 * UNMEASURED whenever the revert reading is, when the ref cannot be resolved,
 * when git prints a size line this cannot read, or when the two reads
 * describe different merges: a different count, or a revert the size read
 * does not hold, which would otherwise be replayed as a clean merge. Its
 * outcomes are then empty, and an empty record loosens nothing.
 */
export function readOutcomeRecord(
  root: string,
  window: RevertRateWindow,
  deps: { git?: GitRunner; now?: () => Date } = {},
): OutcomeRecord {
  const git = oneLineErr(deps.git ?? runGit);
  const now = (deps.now ?? (() => new Date()))().toISOString().replace(/\.\d{3}Z$/, "Z");
  // No merge has stood past the moment of reading, so an `until` after it is not the record's end.
  const asOf = window.until !== undefined && Date.parse(window.until) < Date.parse(now) ? window.until : now;
  const commands: string[] = [];
  const unmeasured = (reasons: string[]): OutcomeRecord => ({
    reading: "UNMEASURED",
    unmeasuredReasons: reasons,
    commands,
    asOf,
    outcomes: [],
  });

  const tipArgs = ["rev-parse", "--verify", `${window.ref}^{commit}`];
  commands.push(printed(root, tipArgs));
  const tipRead = git(root, tipArgs);
  const tip = tipRead.out.trim();
  if (tipRead.status !== 0 || !/^[0-9a-f]{40}$/.test(tip)) {
    return unmeasured([`${REF_UNREAD}: ${window.ref} in ${root} — ${tipRead.err || `git exited ${tipRead.status}`}`]);
  }

  const rate = readRevertRate(root, { ...window, ref: tip }, { git });
  commands.push(...rate.commands);
  if (rate.reading !== "MEASURED") return unmeasured([...rate.unmeasuredReasons]);

  const sizeArgs = [
    "-c",
    "core.quotePath=false",
    "log",
    "--first-parent",
    "--diff-merges=first-parent",
    "--no-renames",
    `--since=${window.since}`,
    ...(window.until ? [`--until=${window.until}`] : []),
    `--format=${NUMSTAT_FORMAT}`,
    "--numstat",
    tip,
    "--",
  ];
  commands.push(printed(root, sizeArgs));
  const sizes = git(root, sizeArgs);
  if (sizes.status !== 0) {
    return unmeasured([`${GIT_LOG_FAILED}: ${sizes.err || `git exited ${sizes.status}`}`]);
  }

  const unreadLines: string[] = [];
  const merges = sizes.out
    .split("\x1e")
    .filter(r => r.trim().length > 0)
    .map(r => {
      const [head = "", ...lines] = r.split("\n");
      const [sha = "", date = ""] = head.split("\x1f");
      const changedFiles: string[] = [];
      let linesChanged: number | null = 0;
      for (const line of lines) {
        if (line.trim() === "") continue;
        const m = /^(\d+|-)\t(\d+|-)\t(.+)$/.exec(line);
        if (!m) {
          unreadLines.push(line);
          continue;
        }
        changedFiles.push(m[3]!);
        if (m[1] === "-" || m[2] === "-") linesChanged = null;
        else if (linesChanged !== null) linesChanged += Number(m[1]) + Number(m[2]);
      }
      return { sha: sha.trim(), date: date.trim(), changedFiles, linesChanged };
    });

  if (unreadLines.length > 0) {
    return unmeasured([
      `${GIT_LOG_FAILED}: ${unreadLines.length} line(s) of the size read are not --numstat lines, ` +
        `starting ${JSON.stringify(unreadLines[0]!.slice(0, 80))}. A change whose size was read in part is not small.`,
    ]);
  }
  const shas = new Set(merges.map(m => m.sha));
  const missing = rate.reverts.filter(r => !shas.has(r.sha)).map(r => r.sha);
  if (merges.length !== rate.merges || missing.length > 0) {
    return unmeasured([
      `${READS_DISAGREE}: over one pinned commit the revert read counted ${rate.merges} merge(s) and the ` +
        `size read ${merges.length}` +
        (missing.length > 0 ? `, and the size read holds no merge ${missing.join(", ")} the revert read counted` : "") +
        ". A record whose two halves describe different merges is not a record.",
    ]);
  }

  const revertOf = new Map(rate.reverts.map(r => [r.sha, r.reverts]));
  const outcomes: MergeOutcome[] = merges.reverse().map(m => ({ ...m, reverts: revertOf.get(m.sha) ?? null }));
  return { reading: "MEASURED", unmeasuredReasons: [], commands, asOf, outcomes };
}
