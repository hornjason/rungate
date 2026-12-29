/**
 * Which criteria a closed issue leaves owed by nobody, and the successor issue
 * each one gets — #2490, serving SC-2625.
 *
 * When a criterion's last open issue closes and the criterion is still
 * unticked, `declared-work` reads it as naming no open issue. Until #2490
 * every successor was filed and milestoned by hand (#2437, #2463), and each
 * hand milestone is an edit SC-2625's reading counts. This decides what to
 * file; `scripts/criterion-successor.ts` reads and writes.
 *
 * Owed means what `declaredWorkUnaccounted` in `scripts/board-conformance.ts`
 * returns: an unticked criterion of an opted-in spec, placed in a phase, that
 * no open issue names. The caller passes that list in, so the board and this
 * command cannot disagree about what is uncovered. This file narrows it to
 * what the closed issue named, because only those were left uncovered by this
 * close; an owed criterion nobody named is a gap the board already reports,
 * and not this run's to file.
 *
 * A successor is placed in its criterion's phase milestone: the spec's own
 * `board.prefix` and its Phase placement row, matched against the live
 * milestones by `phaseInFamily`, the anchored parse every reader of a family
 * uses. An owed criterion whose spec cannot be read, whose placement is not a
 * phase, or whose phase has no milestone refuses the WHOLE plan, by name.
 * Filing it unplaced would trade one hand edit for another, and filing the
 * others alone would read like a complete run.
 *
 * `sweepSuccessors` (#2541) asks the same question of every owed criterion
 * rather than one close's, for the closes whose event the workflow missed. It
 * cites the most recent closed issue that named each one, and groups by that
 * issue so each group is a `planSuccessors` call: one planner, so the two
 * modes cannot disagree about what a successor is or where it goes.
 */
import { criterionMentionsOutsideForms, outOfFormLine } from "./board-mirror";
import { howWeWillKnow, SUCCESSOR_ISSUE_MARKER } from "./issue-decomposition";
import { parseCriteria } from "./spec-evidence";
import { boardDeclaration, PHASE_VALUE, phaseInFamily, placementsById } from "./spec-placement";

export interface ClosedIssue {
  number: number;
  /** The criteria it names, by `criterionAnswer` — the one decider of what an issue names. */
  names: readonly string[];
}

/** The merged pull request that closed an issue, and the files it changed (#5341). */
export interface ClosingPr {
  pr: number;
  files: readonly string[];
}

/** AGENTS.md rule 3: under ten files per issue, so at most the first nine are listed. */
export const CLOSING_FILES_CAP = 9;

/** The reason a declined close leaves a criterion, said once for both modes. */
export function deferredWhy(n: number): string {
  return `#${n} was closed as not planned, which is the decision to leave what it names as it is for now: no successor is filed, and an unticked criterion it names stays a gap in declared-work`;
}

/** A trusted author's closed issue, with the criteria it names. */
export interface TrustedClose {
  number: number;
  closedAt: string;
  stateReason: string | null;
  names: readonly string[];
}

/**
 * The one rule both modes read (#3351): the newest trusted close that names a
 * criterion is its latest word. "Not planned" leaves it, "completed" (or no
 * reason yet) is the issue to succeed, and any other reason, "duplicate"
 * included, is neither and is skipped, whichever path asked.
 */
export function decideCloses(closes: readonly TrustedClose[], wanted: readonly string[]): { lastNamer: Map<string, number>; deferred: Map<string, number> } {
  const lastNamer = new Map<string, number>();
  const deferred = new Map<string, number>();
  const newestFirst = [...closes].sort((a, b) => b.closedAt.localeCompare(a.closedAt) || b.number - a.number);
  for (const id of new Set(wanted)) {
    const newest = newestFirst.find(i => i.names.includes(id) && (i.stateReason === "completed" || i.stateReason === null || i.stateReason === "not_planned"));
    if (newest === undefined) continue;
    if (newest.stateReason === "not_planned") deferred.set(id, newest.number);
    else lastNamer.set(id, newest.number);
  }
  return { lastNamer, deferred };
}

/** An owed criterion, as `declaredWorkUnaccounted` reports it. */
export interface OwedCriterion {
  id: string;
  /** The spec's repo-relative path. */
  source: string;
}

export interface SuccessorMilestone {
  number: number;
  title: string;
}

export interface Successor {
  id: string;
  source: string;
  title: string;
  body: string;
  milestone: SuccessorMilestone;
  /** The tree's reading, kept so the default branch can be compared with it (#3350). */
  criterionText: string;
  /** The criterion's `needs:` kind, which decides what "How we will know" asks for. */
  needs: string | null;
  /** Labels the issue is created with: `needs-run` for a `needs: run` criterion, else none (#3911). */
  labels: string[];
  phase: string;
  prefix: string;
}

/**
 * The hold label a `needs: run` successor is filed with (#3911). No worker can make the
 * run, so the card must not enter Ready as startable: a repo that names this label in
 * `board.holdLabels` keeps it out.
 */
export const NEEDS_RUN_LABEL = "needs-run";

/** The labels a successor for a criterion of this `needs:` kind is filed with. */
export function successorLabels(needs: string | null): string[] {
  return needs?.trim() === "run" ? [NEEDS_RUN_LABEL] : [];
}

function holdParagraph(id: string): string {
  return [
    `This issue carries \`${NEEDS_RUN_LABEL}\`: ${id} is \`needs: run\`, and no worker can make the run, so a repo that names \`${NEEDS_RUN_LABEL}\` in \`board.holdLabels\` keeps this card out of Ready.`,
    `Whoever takes the run — the person or session that will run the command and record the reading — removes the label to start it.`,
    `Adding \`work-this-next\` does not lift \`${NEEDS_RUN_LABEL}\`: board-ready ranks \`work-this-next\` cards, but it checks held labels separately and first, and this issue keeps that order.`,
  ].join(" ");
}

export type SuccessorPlan = { file: Successor[]; leave: { id: string; why: string }[] } | { why: string };

/**
 * A title a person can scan: the id, then the criterion's own words, cut at a
 * word. A title is plain text, so the spec's bold markers go (#2544 printed
 * them); code spans stay, because a backticked name reads as a name either way.
 */
export function successorTitle(id: string, text: string): string {
  const MAX = 100;
  // Odd pieces of the split are code spans (a run of backticks, its body, the
  // same run again) and pass through untouched: `__init__` is a name, not
  // emphasis (review of #2545). Only the prose between them loses its markers.
  const flat = text
    .split(/(`+[^`]*?`+)/)
    .map((piece, i) =>
      i % 2 === 1 ? piece : piece.replace(/\*\*(.+?)\*\*|__(.+?)__/g, (_m, a: string | undefined, b: string | undefined) => a ?? b ?? ""),
    )
    .join("")
    .replace(/\s+/g, " ")
    .trim();
  if (flat.length <= MAX) return `${id}: ${flat}`;
  const cut = flat.slice(0, MAX);
  const at = cut.lastIndexOf(" ");
  return `${id}: ${(at > 40 ? cut.slice(0, at) : cut).replace(/[,;:]$/, "")}…`;
}

/** Which run filed the successor: on the close's own event, or a later sweep (#2541). */
export type SuccessorMode = "close" | "sweep";

/**
 * The "Files this will change" cell (#5341): the closing pull request's files
 * when one is known, as bullets the #3488 reader (`filesSectionItems`) parses,
 * else today's "Not named yet" text, so a failed read never names a wrong file.
 */
function filesCell(closed: number, closing: ClosingPr | null): string[] {
  const all = closing === null ? [] : closing.files.filter(f => f.trim() !== "" && !f.includes("`"));
  const files = all.slice(0, CLOSING_FILES_CAP);
  if (closing === null || files.length === 0) {
    return [`Not named yet. Read #${closed} and what merged for it, then name the files before starting (AGENTS.md rule 2), and split this issue if it is more than one change.`];
  }
  const cut = all.length > files.length ? ` The PR changed ${all.length} files; these are the first ${files.length}.` : "";
  return [`From #${closed}'s merged PR #${closing.pr}; confirm or narrow before starting.${cut}`, "", ...files.map(f => `- \`${f}\``)];
}

export function successorBody(
  id: string,
  source: string,
  text: string,
  closed: number,
  mode: SuccessorMode = "close",
  needs: string | null = null,
  closing: ClosingPr | null = null,
): string {
  const how =
    mode === "sweep"
      ? `${SUCCESSOR_ISSUE_MARKER}, on a run that was not answering #${closed}'s own close. #${closed} was the last issue to name ${id}, and it is closed.`
      : `${SUCCESSOR_ISSUE_MARKER} when #${closed} closed.`;
  return [
    `${how} ${id} is still unticked in \`${source}\`, and no open issue names it any more, so \`declared-work\` would read it as owed by nobody. This issue succeeds #${closed} as ${id}'s open issue.`,
    "",
    "## What must become true",
    "",
    `> ${text.replace(/\s+/g, " ").trim()}`,
    "",
    "## Files this will change",
    "",
    ...filesCell(closed, closing),
    "",
    "## How we will know",
    "",
    howWeWillKnow(id, needs),
    "",
    ...(successorLabels(needs).length > 0 ? [holdParagraph(id), ""] : []),
    "## Criteria this serves",
    "",
    id,
    "",
  ].join("\n");
}

export function planSuccessors(
  closed: ClosedIssue,
  owed: readonly OwedCriterion[],
  specText: (path: string) => string | null,
  milestones: readonly SuccessorMilestone[],
  mode: SuccessorMode = "close",
  closing: ClosingPr | null = null,
): SuccessorPlan {
  // Every spec that owes an id, never only the last: an id two specs both
  // state is a collision the spec sweep reports and never merges, and which
  // phase its successor belongs in cannot be decided (review of #2534).
  const owedById = new Map<string, OwedCriterion[]>();
  for (const o of owed) owedById.set(o.id, [...(owedById.get(o.id) ?? []), o]);
  const file: Successor[] = [];
  const leave: { id: string; why: string }[] = [];
  const refusals: string[] = [];
  for (const id of closed.names) {
    const owners = owedById.get(id) ?? [];
    if (owners.length > 1) {
      refusals.push(`${id}: ${owners.map(o => o.source).join(" and ")} both state it, so which phase its successor belongs in cannot be decided`);
      continue;
    }
    const o = owners[0];
    if (o === undefined) {
      leave.push({ id, why: "declared-work does not read it as owed: it is ticked, another open issue names it, or no opted-in spec places it in a phase" });
      continue;
    }
    const content = specText(o.source);
    if (content === null) {
      refusals.push(`${id}: ${o.source} could not be read`);
      continue;
    }
    const criterion = parseCriteria(content).find(c => c.id === id);
    const placement = placementsById(content).get(id);
    const phase = placement?.match(PHASE_VALUE)?.[1];
    const prefix = boardDeclaration(content).settings.prefix;
    if (criterion === undefined || phase === undefined || prefix === undefined) {
      refusals.push(
        `${id}: ${o.source} ${criterion === undefined ? "does not state it" : phase === undefined ? `places it at ${JSON.stringify(placement ?? "nowhere")}, not a phase` : "declares no board.prefix"}`,
      );
      continue;
    }
    // Every match, never the first (#2535): two open milestones that read as
    // one phase make the placement a guess, the shape a doubled placement or
    // a doubled owner already refuses on.
    const matches = milestones.filter(m => phaseInFamily(m.title, prefix) === Number(phase));
    if (matches.length > 1) {
      refusals.push(`${id}: ${matches.length} open milestones read as phase ${phase} of the ${prefix} family (${matches.map(m => JSON.stringify(m.title)).join(", ")}), so which one it belongs in cannot be decided`);
      continue;
    }
    const milestone = matches[0];
    if (milestone === undefined) {
      refusals.push(`${id}: no open milestone is phase ${phase} of the ${prefix} family, so it has nowhere to be placed (rungate plan-spec makes the family's milestones)`);
      continue;
    }
    file.push({
      id,
      source: o.source,
      criterionText: criterion.text,
      needs: criterion.needs,
      labels: successorLabels(criterion.needs),
      phase,
      prefix,
      title: successorTitle(id, criterion.text),
      body: successorBody(id, o.source, criterion.text, closed.number, mode, criterion.needs, closing),
      milestone: { number: milestone.number, title: milestone.title },
    });
  }
  if (refusals.length > 0) return { why: refusals.join("; ") };
  return { file, leave };
}

/**
 * Every owed criterion's successor, for a run with no single close to ask
 * about (#2541). `lastNamer` maps an owed id to the most recent issue that
 * named it and was closed as completed (or before GitHub recorded a reason),
 * read by the caller. An owed id with
 * no entry has nothing to succeed, and declared-work already reports it as a
 * gap, so it is left rather than filed. `deferred` maps an owed id to the
 * issue whose not-planned close is its latest decision (#3351): it is left
 * before `lastNamer` is asked, so an older completed issue cannot outvote the
 * decision. One refusal refuses the whole sweep, the per-issue path's rule.
 */
export function sweepSuccessors(
  owed: readonly OwedCriterion[],
  lastNamer: ReadonlyMap<string, number>,
  specText: (path: string) => string | null,
  milestones: readonly SuccessorMilestone[],
  deferred: ReadonlyMap<string, number> = new Map(),
  /** The issue whose close event this run answers, cited as "close"; any other is a "sweep" citation. */
  eventNumber?: number,
  /** The merged pull request that closed each issue, where one was read (#5341). */
  closingPrs: ReadonlyMap<number, ClosingPr> = new Map(),
): SuccessorPlan {
  const byIssue = new Map<number, string[]>();
  const leave: { id: string; why: string }[] = [];
  for (const id of [...new Set(owed.map(o => o.id))]) {
    const decided = deferred.get(id);
    if (decided !== undefined) {
      leave.push({ id, why: deferredWhy(decided) });
      continue;
    }
    const n = lastNamer.get(id);
    if (n === undefined) {
      leave.push({
        id,
        why: "no issue closed as completed names it (one closed as not planned or a duplicate may), so there is nothing to succeed; declared-work reports it as a gap",
      });
      continue;
    }
    byIssue.set(n, [...(byIssue.get(n) ?? []), id]);
  }
  const file: Successor[] = [];
  const refusals: string[] = [];
  for (const [number, names] of byIssue) {
    const plan = planSuccessors({ number, names }, owed, specText, milestones, number === eventNumber ? "close" : "sweep", closingPrs.get(number) ?? null);
    if ("why" in plan) {
      refusals.push(plan.why);
      continue;
    }
    file.push(...plan.file);
    leave.push(...plan.leave);
  }
  if (refusals.length > 0) return { why: refusals.join("; ") };
  // Spec order, not the order the closed issues happened to group them in.
  const order = new Map(owed.map((o, i) => [o.id, i] as const));
  file.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
  return { file, leave };
}

/**
 * Confirm a plan against the default branch (#3350). A run reads the specs of
 * its own tree, and a tree can be older than the branch it was cut from: #3338
 * and #3341 were filed for criteria main had ticked 20 and 10 minutes before.
 * `mainText` returns a spec as the default branch holds it, read when the
 * successors are about to be written. A successor whose criterion is ticked
 * there, or no longer stated there, is left, naming why. A spec that cannot be
 * read there refuses the whole plan: filing on the tree's word is the defect.
 */
export function confirmOnDefaultBranch(plan: { file: Successor[]; leave: { id: string; why: string }[] }, mainText: (path: string) => string | null): SuccessorPlan {
  const file: Successor[] = [];
  const leave = [...plan.leave];
  const refusals: string[] = [];
  for (const s of plan.file) {
    const content = mainText(s.source);
    if (content === null) {
      refusals.push(`${s.id}: ${s.source} could not be read on the default branch, so whether it is still unticked there is unknown`);
      continue;
    }
    const there = parseCriteria(content).find(c => c.id === s.id);
    if (there === undefined) {
      leave.push({ id: s.id, why: `${s.source} on the default branch no longer states it, so there is nothing to succeed` });
    } else if (there.ticked) {
      leave.push({ id: s.id, why: `ticked on the default branch in ${s.source}, after this tree was read` });
    } else if (
      there.text !== s.criterionText ||
      (there.needs?.trim() ?? null) !== (s.needs?.trim() ?? null) ||
      placementsById(content).get(s.id)?.match(PHASE_VALUE)?.[1] !== s.phase ||
      boardDeclaration(content).settings.prefix !== s.prefix ||
      boardDeclaration(content).scope !== "active"
    ) {
      // Placement, board prefix, wording and the `needs:` kind are facts of the tree too: a
      // successor filed from them would land in a milestone, or carry words,
      // main no longer holds. Leave it; a run from a fresh tree files it.
      leave.push({ id: s.id, why: `${s.source} on the default branch words or places it differently (phase, board.prefix, board scope, text or needs), so this tree's reading is stale; run again from a current tree` });
    } else {
      file.push(s);
    }
  }
  if (refusals.length > 0) return { why: refusals.join("; ") };
  return { file, leave };
}

/**
 * Why a run that was asked about a criterion neither filed nor left it (#3888).
 * A close event owes an answer for every criterion the closed issue names:
 * `planSuccessors` only sees the owed ones, so one that is ticked, or that an
 * open issue still names, produced no line at all and the run read as broken
 * (rungate #3768, 2026-12-05). `ticked` holds the ids every spec states and
 * none leaves unticked; `openNamers` maps an id to the open issues naming it.
 * An id with none of these reasons is one no opted-in spec places in a phase.
 */
export function unfiledReasons(
  names: readonly string[],
  accountedFor: ReadonlySet<string>,
  ticked: ReadonlySet<string>,
  openNamers: ReadonlyMap<string, readonly number[]>,
): { id: string; why: string }[] {
  const out: { id: string; why: string }[] = [];
  for (const id of new Set(names)) {
    if (accountedFor.has(id)) continue;
    const namers = openNamers.get(id) ?? [];
    if (ticked.has(id)) out.push({ id, why: "ticked" });
    else if (namers.length > 0) out.push({ id, why: `${namers.map(n => `#${n}`).join(", ")} still names it` });
    else out.push({ id, why: "owed by no one, yet no successor was planned: no opted-in spec places it in a phase, or it is not stated in any spec" });
  }
  return out;
}

/**
 * #4915: the open issues that name an owed criterion only OUTSIDE the fixed forms (#4902), by id.
 * `criterionAnswer.names` reads the fixed forms alone, so such an issue is not a carrier by that
 * reader and a criterion it alone names read as carried by nobody: a successor was filed over live
 * work. Such a mention is not read as service either, so the run does not file over it and says,
 * in words, which line it saw. `owedIds` bounds the report to the criteria in play.
 */
export function outOfFormCarriers(
  open: readonly { number: number; title: string; body: string | null }[],
  owedIds: readonly string[],
): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const i of open) {
    for (const m of criterionMentionsOutsideForms({ title: i.title, body: i.body, number: i.number }, owedIds)) {
      // A blockquote is the criterion's own text, as `successorBody` writes it: quoted, not worked on.
      if (m.text.startsWith(">")) continue;
      for (const id of m.ids) out.set(id, [...(out.get(id) ?? []), outOfFormLine(i.number, m)]);
    }
  }
  return out;
}

/** A claim file is one branch's own bookkeeping, written only by that branch (#5341): never a file to change. */
const CLAIM_FILE = /^\.claude\/file-claims\/[^/]+\.json$/;

/**
 * The merged pull request that closed issue `n` and its changed files, or null (#5341).
 * `run` is the REST reader (`gh api …` args to stdout), injected so a test can feed the readings.
 * Null whenever the answer is not certain, so the cell says "Not named yet" and never a wrong file:
 * the issue's LAST `closed` event must carry a commit (an issue reopened and closed by hand is not
 * that PR's), exactly one merged PR must have that commit as its merge commit (a rebase merge's
 * merge_commit_sha is usually not the commit that says "Fixes #N", so it falls back too), and any
 * failed read is null. Claim files and removed files are dropped from the list.
 */
export function readClosingPr(run: (args: readonly string[]) => string, repo: string, n: number): ClosingPr | null {
  try {
    const events = run(["api", "--paginate", `repos/${repo}/issues/${n}/timeline?per_page=100`, "--jq", '.[] | select(.event == "closed") | {commit_id} | @json'])
      .split("\n")
      .filter(l => l.trim() !== "")
      .map(l => JSON.parse(l) as { commit_id: string | null });
    const sha = events.at(-1)?.commit_id;
    if (typeof sha !== "string" || !/^[0-9a-f]{40}$/.test(sha)) return null;
    const prs = run(["api", `repos/${repo}/commits/${sha}/pulls`, "--jq", ".[] | {number, merged_at, merge_commit_sha} | @json"])
      .split("\n")
      .filter(l => l.trim() !== "")
      .map(l => JSON.parse(l) as { number: number; merged_at: string | null; merge_commit_sha: string | null })
      .filter(p => p.merged_at !== null && p.merge_commit_sha === sha);
    if (prs.length !== 1) return null;
    const pr = prs[0]!.number;
    const files = run(["api", "--paginate", `repos/${repo}/pulls/${pr}/files?per_page=100`, "--jq", ".[] | {filename, status} | @json"])
      .split("\n")
      .filter(l => l.trim() !== "")
      .map(l => JSON.parse(l) as { filename: string; status: string })
      .filter(f => f.status !== "removed" && !CLAIM_FILE.test(f.filename))
      .map(f => f.filename);
    return files.length === 0 ? null : { pr, files };
  } catch {
    return null;
  }
}
