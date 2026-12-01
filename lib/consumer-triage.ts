/**
 * The verdict a consumer's issue gets — SC-2782, ADR-020 Decision 1.
 *
 * THE one decider. `rungate consumer-triage` reads each open `from-consumer`
 * issue that carries no verdict marker and asks {@link triageVerdict}; the
 * CLI writes what it answered and decides nothing itself. The first verdict
 * that fits wins, in the ADR's order:
 *
 * 1. **DUPLICATE #N** — the FindingArbiter's duplicate test
 *    (`duplicateCollisions`) matches an OLDER open issue. Older only, so two
 *    consumer reports of one problem cannot each be called the other's
 *    duplicate and both end up unplaced. A comment names #N; closing it stays
 *    a person's act.
 * 2. **PLACED** — `issuePlacement`, the SC-2779 decider, names a phase. Never a
 *    second placement rule here.
 * 3. **OVERLAPS #N** — its declared files meet an open issue's declared files
 *    or an open pull request's changed files (`lib/issue-file-overlap.ts`), or
 *    it names a criterion that issue names. It joins #N's milestone. Open work
 *    with no milestone is skipped: there is nothing to join, and joining
 *    "nothing" would leave the issue exactly where Ready never looks. No
 *    blocked-by link is written; a shared file is a conflict, not an order.
 * 4. **ACTIVE** — none of the above. It joins `activeMilestone`'s answer, the
 *    SC-2741 decider Ready itself refills from.
 *
 * Two outcomes are not verdicts and leave no marker, so a later run asks again:
 *
 * - **LEFT** — the issue already has a milestone that the placement decider
 *   did not name. A person put it there, and nothing here moves a milestone a
 *   person set, the rule `issuePlacement` keeps too. `consumer-intake` (SC-2783)
 *   counts a milestone as an answer, so the issue is not lost.
 *   **Also LEFT, with or without a milestone:** an issue `plan-issues
 *   --decompose` filed, which ends with the planner's own footer (#2415). It
 *   is not a consumer report, so it gets no verdict and no marker; its plan
 *   placed it, and a quoted footer elsewhere in a body does not count.
 * - **REFUSED** — the decider could not give a verdict without guessing: the
 *   phase it belongs in has no milestone, or no open issue sits in any phase.
 */
import { activeMilestone } from "./board-ready-rule";
import { criterionAnswer } from "./board-mirror";
import { duplicateCollisions, type Finding } from "./finding-arbiter";
import { readPlannedIssue } from "./issue-decomposition";
import { type IssueComment as FileComment, issueFilesReading, sharedFiles } from "./issue-file-overlap";
import { issuePlacement, type PlacingFamily } from "./issue-repair";

/** The label a consumer's report carries — the one the reporting rule tells consumers to set. */
export const CONSUMER_LABEL = "from-consumer";

export const VERDICT_KINDS = ["DUPLICATE", "PLACED", "OVERLAPS", "ACTIVE"] as const;
export type VerdictKind = (typeof VERDICT_KINDS)[number];

/** An open issue, as little of one as the decider reads. */
export interface TriageIssue {
  readonly number: number;
  readonly title: string;
  readonly body: string | null;
  readonly milestone: string | null;
  /** Its labels, when read; only the stopped-run check looks at them (#2364). */
  readonly labels?: readonly string[];
  /** True when the label list was cut at a page boundary, so an absent label is unread. */
  readonly labelsTruncated?: boolean;
  /** GitHub's comment count, when read. Absent reads as "maybe", never zero (`needsCommentRead`). */
  readonly comments?: number | null;
  /** Comments read for a `rungate:files` marker, for an issue whose body names no file (#3251). */
  readonly fileComments?: readonly FileComment[];
}

/** An open pull request: its changed files are what it shares. */
export interface OpenPull extends TriageIssue {
  readonly files: readonly string[];
}

export type Verdict =
  | { kind: "DUPLICATE"; of: number; keys: string[]; why: string }
  | { kind: "PLACED"; milestone: string; why: string }
  | { kind: "OVERLAPS"; of: number; ofKind: "issue" | "pull request"; milestone: string; shared: string[]; why: string }
  | { kind: "ACTIVE"; milestone: string; why: string };

export type Triage = Verdict | { kind: "LEFT"; why: string } | { kind: "REFUSED"; why: string };

export interface TriageContext {
  /** Every open issue, the one being triaged included or not. */
  readonly openIssues: readonly TriageIssue[];
  readonly openPulls: readonly OpenPull[];
  /** Every opted-in family, as `placingFamilies` read them. */
  readonly families: readonly PlacingFamily[];
  /** `board.milestonePrefix`, the engine family Ready draws from first. */
  readonly enginePrefix: string | null;
  /**
   * `board.queueLabel`, which a triage run writes BEFORE the milestone and
   * the marker (review of #2367) — so a milestone a run set always has it
   * beside it, and it is the only evidence that a run, not a person, set an
   * unmarked issue's milestone (#2364). Null or absent: no such evidence.
   */
  readonly queueLabel?: string | null;
}

const asFinding = (i: TriageIssue): Finding => ({ id: String(i.number), title: i.title, body: i.body ?? "" });

/**
 * The plan a planned issue's OWN footer names, or null (#2415).
 * `readPlannedIssue` decides it, the reading the filing gate's trust check and
 * corpus also read, so a body's TEXT reads as planned to triage exactly when
 * it does to the gate (#2927). A footer whose path cannot be read still marks
 * the issue planned, naming the path unread.
 *
 * **What triage does not check: the author** (review of #3046). The gate
 * also requires the workflow bot (`trustedAuthor`); a `TriageIssue` carries
 * no author, so a report anybody files with the footer after a `---` rule is
 * LEFT unjudged here, as it was before #2927. Reading the author needs
 * `scripts/consumer-triage.ts` to fetch it, which is a change of its own.
 */
export function plannedFrom(body: string | null | undefined): string | null {
  const reading = readPlannedIssue(body);
  return reading.kind === "unplanned" ? null : reading.plan;
}

export function triageVerdict(issue: TriageIssue, ctx: TriageContext): Triage {
  // 0. A planned issue is not a consumer report, whatever label brought it
  // here (#2415). #2289 and #2290, two rows of one ADR, were judged as
  // reports and one was marked a DUPLICATE of its sibling.
  const plan = plannedFrom(issue.body);
  if (plan !== null) {
    return { kind: "LEFT", why: `filed by plan-issues from ${plan}; a planned issue is not a consumer report, so triage never judges it` };
  }

  // 1. DUPLICATE — of an older open issue only.
  const older = ctx.openIssues.filter(o => o.number < issue.number).map(asFinding);
  const dup = duplicateCollisions(asFinding(issue), older)[0];
  if (dup !== undefined) {
    return {
      kind: "DUPLICATE",
      of: Number(dup.id),
      keys: dup.keys,
      why: `the FindingArbiter's duplicate test matches #${dup.id} on ${dup.keys.length} shared key(s): ${dup.keys.slice(0, 6).join(", ")}`,
    };
  }

  // 2. PLACED — the SC-2779 decider, never a second one.
  const move = issuePlacement(issue, ctx.families);
  if (move.kind === "move") return { kind: "PLACED", milestone: move.milestone, why: move.why };
  if (move.kind === "stay" && issue.milestone !== null) return { kind: "PLACED", milestone: issue.milestone, why: move.why };
  if (move.kind === "refuse") return { kind: "REFUSED", why: move.why };

  if (issue.milestone !== null) {
    // An unmarked issue a run set the milestone AND queue label on, then stopped
    // before the marker (review of #2356): finish it. The label is the
    // evidence; the recommendation matching is not, because a person's
    // milestone can match by coincidence (#2364). Any other milestone was set by
    // a person and is never moved.
    const runLabelled = ctx.queueLabel != null && (issue.labels ?? []).includes(ctx.queueLabel);
    // A cut label list cannot say the label is absent (review of #2367).
    if (!runLabelled && ctx.queueLabel != null && issue.labelsTruncated === true) {
      return {
        kind: "REFUSED",
        why: `its labels were cut at a page boundary without ${ctx.queueLabel}, so whether a run set "${issue.milestone}" is unread`,
      };
    }
    const again = runLabelled ? unplacedVerdict({ ...issue, milestone: null }, ctx) : null;
    if (again !== null && again.kind !== "REFUSED" && again.milestone === issue.milestone) {
      return { ...again, why: `${again.why}; it already sits there, so this finishes a run that stopped before the marker` };
    }
    return { kind: "LEFT", why: `already in "${issue.milestone}", which a person set; a milestone a person set is never moved` };
  }
  return unplacedVerdict(issue, ctx);
}

/** Steps 3 and 4, for an issue no phase places: OVERLAPS, else ACTIVE. */
function unplacedVerdict(issue: TriageIssue, ctx: TriageContext): Extract<Triage, { kind: "OVERLAPS" | "ACTIVE" | "REFUSED" }> {
  // 3. OVERLAPS — shared declared/changed files, or a shared named criterion.
  const stated = [...new Set(ctx.families.flatMap(f => f.stated))];
  const mineFiles = issueFilesReading(issue.body, issue.fileComments).files;
  const mineCriteria = criterionAnswer(issue, stated).names;
  const others: { item: TriageIssue; kind: "issue" | "pull request"; files: readonly string[] }[] = [
    ...ctx.openIssues.filter(o => o.number !== issue.number).map(o => ({ item: o, kind: "issue" as const, files: issueFilesReading(o.body, o.fileComments).files })),
    ...ctx.openPulls.map(p => ({ item: p as TriageIssue, kind: "pull request" as const, files: p.files })),
  ].sort((a, b) => a.item.number - b.item.number);
  for (const o of others) {
    if (o.item.milestone === null) continue;
    const files = mineFiles.length === 0 ? [] : sharedFiles(mineFiles, o.files);
    const theirCriteria = new Set(criterionAnswer(o.item, stated).names);
    const criteria = mineCriteria.filter(id => theirCriteria.has(id));
    if (files.length === 0 && criteria.length === 0) continue;
    return {
      kind: "OVERLAPS",
      of: o.item.number,
      ofKind: o.kind,
      milestone: o.item.milestone,
      shared: [...files, ...criteria],
      why: `shares ${[...files, ...criteria].join(", ")} with open ${o.kind} #${o.item.number}, so it joins "${o.item.milestone}"`,
    };
  }

  // 4. ACTIVE — the focus Ready refills from.
  const active = activeMilestone(ctx.openIssues, ctx.enginePrefix);
  if (active.title === null) return { kind: "REFUSED", why: `nowhere to place it: ${active.why}` };
  return { kind: "ACTIVE", milestone: active.title, why: active.why };
}

/** The marker's fixed opening. `consumer-intake` (SC-2783) reads it through {@link verdictIn}. */
const MARKER_OPEN = "<!-- rungate:consumer-triage:v1";
const MARKER = new RegExp(`${MARKER_OPEN} (${VERDICT_KINDS.join("|")}) -->`);

export function verdictMarker(kind: VerdictKind): string {
  return `${MARKER_OPEN} ${kind} -->`;
}

/** One issue comment, with who wrote it. */
export interface IssueComment {
  readonly body: string;
  readonly author: string;
  /** GitHub's `author_association`: OWNER, MEMBER, COLLABORATOR, CONTRIBUTOR, NONE, … */
  readonly association: string;
}

/** The associations whose marker counts. A reporter cannot mark their own issue triaged. */
export const TRUSTED_ASSOCIATIONS: readonly string[] = ["OWNER", "MEMBER", "COLLABORATOR"];

/** The account a generated workflow's `GITHUB_TOKEN` posts as (SC-2784). */
export const WORKFLOW_BOT = "github-actions[bot]";

/**
 * The comment bodies whose marker counts: written by someone with push access,
 * or by the workflow that runs the triage. Anyone can comment on a public
 * issue, so a marker from anyone else would let a reporter skip triage, and
 * `consumer-intake` (SC-2783) would then read the issue as answered.
 */
export function trustedBodies(comments: readonly IssueComment[]): string[] {
  return comments.filter(c => TRUSTED_ASSOCIATIONS.includes(c.association) || c.author === WORKFLOW_BOT).map(c => c.body);
}

/** The verdict a set of comments records, or null when none carries a marker. Pass {@link trustedBodies}. */
export function verdictIn(comments: readonly string[]): VerdictKind | null {
  for (const c of comments) {
    const m = MARKER.exec(c);
    if (m) return m[1] as VerdictKind;
  }
  return null;
}

/** The comment that records a verdict: the marker on the first line, then the reason. */
export function verdictComment(v: Verdict): string {
  const head =
    v.kind === "DUPLICATE"
      ? `**Triage: DUPLICATE of #${v.of}.** Closing it is a person's call; nothing here closes it.`
      : v.kind === "OVERLAPS"
        ? `**Triage: OVERLAPS #${v.of}**, so it joins "${v.milestone}".`
        : `**Triage: ${v.kind}** in "${v.milestone}".`;
  return `${verdictMarker(v.kind)}\n${head}\n\nWhy: ${v.why}.\n\nWritten by \`rungate consumer-triage\` (ADR-020).`;
}
