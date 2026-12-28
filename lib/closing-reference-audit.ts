/**
 * A closing keyword GitHub will never act on (#1362).
 *
 * `.claude/rules/ship-workflow.md` says to put `Fixes #<N>` in the PR body and
 * let the merge close the issue. What it cannot say, because nothing in the
 * tree measured it until now, is that **a closing keyword inside a code span
 * is inert**. GitHub parses the body as markdown and does not link a reference
 * it finds inside backticks or a fenced block, so the PR merges, the author
 * sees the sentence they wrote, and the issue stays open.
 *
 * Measured on a user-owned repository at 2026-10-23T15:31Z: of **50** open
 * issues, **27** carry at least one merged pull request cross-reference, from
 * **65** distinct merged pull requests. Running this detector over all 65
 * produced **one** report — PR #1208, naming #1148 and #1157. Its second line
 * is the keyword and the number wrapped in backticks, the pull request says in
 * prose that the work is done and verified, and `closingIssuesReferences` is
 * empty. #1148 was rescued by the squash commit subject `fix(#1148): …`;
 * #1157 was not in the title and is still open.
 *
 * ## Why this reports the INERT ones and not the live ones
 *
 * A function that decided which references DO close an issue would be a second
 * decider competing with GitHub's own parser, and the two would agree on
 * almost every input — `.claude/rules/checks-must-be-able-to-fail.md`'s fourth
 * shape, where no behavioural test can tell a dead guard from a live one.
 *
 * This reports only what a caller can check against the API's own answer: the
 * caller already knows `closingIssuesReferences`, and an empty one beside a
 * keyword the author clearly meant is a disagreement worth refusing on. The
 * question asked here is "did you write something that looks like it closes an
 * issue and does not", which GitHub does not answer anywhere.
 *
 * ## Why the keyword must be ADJACENT to the number
 *
 * This repository writes negations constantly — `.claude/rules/` tells agents
 * never to put a closing keyword next to an issue number they are not closing,
 * and they comply by writing the denial in prose instead.
 *
 * The negative control, over the same 65 merged pull requests: loosening
 * "adjacent" to "within 40 characters" produced **21** candidates, of which
 * the same two were true and **19** were false. Three kinds of false, and only
 * the first is a negation:
 *
 * - a denial — `Closes nothing — #523 stays open`, `Fixes nothing on its own —
 *   leaving #713 open`, `Neither issue is closed by this PR`;
 * - prose about a DIFFERENT issue — `| #1281 | … | fixed, merged as #1288 |`;
 * - a window artefact, where the 40 characters end mid-number and the
 *   candidate names an issue nobody wrote.
 *
 * So adjacency is not a convenience, it is the whole precision of the check,
 * and widening it is the cheapest wrong fix available here: on the only corpus
 * that exists, the loosened rule is wrong nineteen times out of twenty-one.
 */

import { NAMES_NONE, answerableIds, criterionAnswer, nearMissDeclaration, nearMissLine, specCriteriaIn } from "./board-mirror";
import { TRUSTED_ASSOCIATIONS, UPDATE_BOT_LOGIN } from "./github";
import { idBoundedPattern } from "./sc-ids";
import { declaredClosingIn } from "./local-work";
import { fencedBlocks } from "./markdown-fence";
import { ownedFileFor } from "./scaffold/owned-files";

/**
 * The issues a pull request closes **in this repository**, from `gh`'s shape.
 *
 * ai-review round 2 of #1978. `closingIssuesReferences` resolves GitHub's
 * closing keywords and those match across repositories: a body writing
 * `Fixes other-org/other-repo#9` produces a node numbered 9 that has nothing
 * to do with this tracker. Counting it made a cross-repo reference satisfy
 * the branch's own-issue requirement, so a pull request on `rg/1950-foo`
 * closing somebody else's #9 printed "closing references OK" — the exact
 * PR-#1903 shape this change exists to catch, let through by the check
 * itself.
 *
 * Identical to the defect `declaredClosingIn` was added for in round 5 of
 * #1974, one consumer over, which is why that function is called here rather
 * than re-implemented: "which of these nodes belong to us" has one decider.
 *
 * This only adapts the SHAPE. `gh pr view --json closingIssuesReferences`
 * returns `repository: { name, owner: { login } }` where the GraphQL field
 * `declaredClosingIn` was written against returns `nameWithOwner`. A node
 * missing either half composes to a string that matches no repository, which
 * is the safe direction: it can cause a reference to be ignored and a
 * refusal raised, never a refusal suppressed.
 */
export function linkedIssuesInThisRepo(
  nodes: readonly unknown[],
  repoNameWithOwner: string,
): Set<number> {
  const shaped = nodes
    .filter((n): n is Record<string, any> => n !== null && typeof n === "object")
    .filter(n => typeof n.number === "number")
    .map(n => ({
      number: n.number as number,
      repository: { nameWithOwner: `${n.repository?.owner?.login}/${n.repository?.name}` },
    }));
  return new Set(declaredClosingIn(shaped, repoNameWithOwner));
}

/**
 * The verbs GitHub acts on, in one declaring position.
 *
 * Taken from GitHub's documented list rather than invented. Every form is
 * spelled out instead of stemmed: `close|closes|closed` and not `close[sd]?`
 * with a comment, because a reader checking this against the documentation
 * compares a list to a list.
 */
export const CLOSING_KEYWORDS: readonly string[] = [
  "close",
  "closes",
  "closed",
  "fix",
  "fixes",
  "fixed",
  "resolve",
  "resolves",
  "resolved",
];

/** One closing keyword that is present in the prose and inert in the markup. */
export interface InertClosingReference {
  /** The issue number the author wrote. */
  issue: number;
  /** The keyword as they spelled it, case preserved, for the message. */
  keyword: string;
  /** Which markup swallowed it. */
  reason: "code-span" | "fenced-block";
  /** The matched text, so a message can quote what to change. */
  text: string;
}

/**
 * Byte ranges the GitHub markdown parser will not scan for references.
 *
 * Fenced blocks are taken first and their ranges removed from the input the
 * span scanner sees, because a fence contains backticks by definition and a
 * span scanner run over the raw body would pair the fence delimiters with each
 * other and report nonsense.
 */
function maskedRanges(body: string): { start: number; end: number; reason: InertClosingReference["reason"] }[] {
  const out: { start: number; end: number; reason: InertClosingReference["reason"] }[] = [];
  // The shared reader (#2130). The regex this replaced required the close to
  // repeat the opening run exactly, so a longer close was missed and the
  // block ran on; and an unclosed fence, which GitHub renders as code to the
  // end, read as live.
  for (const b of fencedBlocks(body)) out.push({ ...b, reason: "fenced-block" });
  const inFence = (i: number) => out.some(r => i >= r.start && i < r.end);
  // Single-line code spans. `[^`\n]+` keeps a span from spilling across a line,
  // which is what an unmatched backtick in ordinary prose would otherwise do —
  // and an unmatched backtick is common in a body that quotes shell.
  for (const m of body.matchAll(/(`+)([^`\n]+?)\1/g)) {
    if (inFence(m.index!)) continue;
    out.push({ start: m.index!, end: m.index! + m[0].length, reason: "code-span" });
  }
  return out;
}

/**
 * A closing keyword beside an issue number: `Fixes #12`, `closes: #12`.
 *
 * The one place the keyword list and its adjacency are decided, for a pull
 * request body and a commit message alike (#1979). Two patterns would be two
 * deciders, free to disagree about the same text.
 */
function closingKeywordPattern(): RegExp {
  // `(` as well as `:` may sit between verb and number: GitHub closed #1148
  // from the squash subject "fix(#1148): …" (PR #1208), the conventional-commit
  // form most subjects here take.
  // And an optional `owner/repo` before the `#` (AI review of #2120):
  // `Fixes <owner>/<repo>#1717` closes #1717 as surely as the bare form.
  // Group 1 the keyword, 2 the repository if spelled, 3 the number.
  return new RegExp(
    `\\b(${CLOSING_KEYWORDS.join("|")})\\b[ \\t]*[:(]?[ \\t]*([\\w.-]+\\/[\\w.-]+)?#(\\d+)\\b`,
    "gi",
  );
}

/**
 * Closing keywords in `body` that name an issue and will not fire.
 *
 * Deduplicated by issue number: a body that names the same issue twice inside
 * backticks is one mistake, not two, and a message listing it twice reads as
 * two problems to fix.
 */
export function inertClosingReferences(body: string): InertClosingReference[] {
  if (!body) return [];
  const ranges = maskedRanges(body);
  const pattern = closingKeywordPattern();
  const seen = new Map<number, number>();
  const out: InertClosingReference[] = [];
  for (const m of body.matchAll(pattern)) {
    const hit = ranges.find(r => m.index! >= r.start && m.index! < r.end);
    if (!hit) continue;
    // A spelled-out repository is left out here, as it always was: the body
    // check compares numbers against this repository's linked set, and another
    // repository's #9 is not this one's.
    if (m[2] !== undefined) continue;
    const issue = Number.parseInt(m[3]!, 10);
    // #4371: a repeat keeps the first row, except that a code span outranks a
    // fenced block, because only the span refuses when the PR links an issue.
    const at = seen.get(issue);
    if (at !== undefined) {
      if (out[at]!.reason === "fenced-block" && hit.reason === "code-span") {
        out[at] = { issue, keyword: m[1]!, reason: hit.reason, text: m[0] };
      }
      continue;
    }
    seen.set(issue, out.length);
    out.push({ issue, keyword: m[1]!, reason: hit.reason, text: m[0] });
  }
  return out;
}

/**
 * The files whose pull requests owe no closing reference (ADR-013, SC-2737).
 *
 * The session record, and nothing else: a state update closes no issue and is
 * expected not to. Paths are repository-relative and exact — the root copies,
 * never a file of the same name somewhere else in the tree.
 */
export const SESSION_RECORD_FILES: readonly string[] = [
  "project-state.json",
  "PROJECT-STATE.md",
  "SUCCESS.md",
];

/**
 * Is every changed file a session-record file?
 *
 * **Decided from the diff, never from the branch name.** #1950 decided whether
 * a reference was owed from the branch, and the AI review of #1989 refused
 * that: a branch that does not open with an issue number skipped the check
 * whatever it changed. A file-set rule has no such door — touching one other
 * file makes the pull request owe a reference.
 *
 * An empty list is `false`. A pull request with no readable files has not
 * shown it is a session record, and the caller refuses an absent list as
 * UNMEASURED before this is reached.
 */
export function isSessionRecordOnly(paths: readonly string[]): boolean {
  return paths.length > 0 && paths.every(p => SESSION_RECORD_FILES.includes(p));
}

/**
 * The dependency manifests a bump may change, by file name in any directory
 * (ADR-031 decision 3), plus any file whose name starts with `Dockerfile`.
 * In any directory because Renovate's managers match there: a consumer's
 * `dashboard/package.json` and `dashboard/bun.lock` move in the same bump.
 */
export const DEPENDENCY_MANIFESTS: readonly string[] = ["package.json", "bun.lock", ".bun-version"];

export function isDependencyManifest(path: string): boolean {
  const name = path.slice(path.lastIndexOf("/") + 1);
  return DEPENDENCY_MANIFESTS.includes(name) || name.startsWith("Dockerfile");
}

/**
 * Who opened the pull request, as GitHub's GraphQL `author` node gives it:
 * `null` for a deleted account. A bot's login there carries no `[bot]`.
 */
export interface PullRequestAuthor {
  readonly login: string;
  readonly __typename: string;
}

/**
 * Did the update bot open it? Read from the author node only: account type
 * `Bot` and the login, both. Never a title, label or branch name, which
 * anyone opening a pull request writes.
 */
export function updateBotAuthored(author: PullRequestAuthor | null): boolean {
  return author !== null && author.__typename === "Bot" && `${author.login}[bot]` === UPDATE_BOT_LOGIN;
}

/**
 * SC-2827: a pull request the update bot opened, every changed file a
 * dependency manifest or a file the scaffold owns (`ownedFileFor`, the one
 * matcher for `OWNED_FILES`). The diff decides, as for the session record:
 * one other file and it owes a closing reference again. No files is `false`.
 */
export function isUpdateBotBump(paths: readonly string[], author: PullRequestAuthor | null): boolean {
  return (
    updateBotAuthored(author) &&
    paths.length > 0 &&
    paths.every(p => isDependencyManifest(p) || ownedFileFor(p) !== null)
  );
}

/** Does this pull request owe no closing reference? The two exemptions, decided in one place. */
export function owesNoClosingReference(paths: readonly string[], author: PullRequestAuthor | null): boolean {
  return isSessionRecordOnly(paths) || isUpdateBotBump(paths, author);
}

/** `chore(release): 7.7.73-rc.0 — x` → "7.7.73"; a final, or any other title, → null (#4303). */
export function releaseCandidateVersion(prTitle: string | null): string | null {
  if (prTitle === null) return null;
  const m = /^chore\(release\)!?:\s*v?(\d+\.\d+\.\d+)-rc\.\d+(?![\w.])/i.exec(prTitle.trim());
  return m ? m[1]! : null;
}

/**
 * #4303: the issues a release candidate's body refers to (`Refs #N`, outside code, this
 * repository), which the script reads off the tracker. Empty for any title that is not a candidate's.
 */
export function releaseCandidateRefs(prTitle: string | null, body: string, repoNameWithOwner: string): number[] {
  if (releaseCandidateVersion(prTitle) === null || !body) return [];
  const ranges = maskedRanges(body);
  const refs = refsIssueNumbers(body, repoNameWithOwner, index => !ranges.some(r => index >= r.start && index < r.end));
  return [...refs].sort((a, b) => a - b);
}

/**
 * Every issue number a `Refs` keyword names in `body`, a list included (`Refs #1, #2 and #3`), for this
 * repository, at an index `live` accepts. Reading only the first number let a second one through.
 */
export function refsIssueNumbers(body: string, repoNameWithOwner: string, live: (index: number) => boolean): Set<number> {
  return keywordIssueNumbers(/\brefs?\b/, body, repoNameWithOwner, live);
}

/**
 * #4846: every issue number a `Part of` keyword names in `body`, read the way `refsIssueNumbers` reads
 * `Refs`. A separate reader, not a widening of that one: `releaseCandidateRefs` feeds on `Refs` alone.
 */
export function partOfIssueNumbers(body: string, repoNameWithOwner: string, live: (index: number) => boolean): Set<number> {
  return keywordIssueNumbers(/\bpart[ \t]+of\b/, body, repoNameWithOwner, live);
}

function keywordIssueNumbers(
  keyword: RegExp,
  body: string,
  repoNameWithOwner: string,
  live: (index: number) => boolean,
): Set<number> {
  const refs = new Set<number>();
  const pattern = new RegExp(
    `${keyword.source}[ \\t]*[:(]?[ \\t]*([\\w.-]+\\/[\\w.-]+)?#(\\d+)\\b((?:[ \\t]*(?:,[ \\t]*and|,|&|and)[ \\t]*#\\d+\\b)*)`,
    "gi",
  );
  for (const m of body.matchAll(pattern)) {
    if (!live(m.index!)) continue;
    if (m[1] !== undefined && m[1].toLowerCase() !== repoNameWithOwner.toLowerCase()) continue;
    refs.add(Number.parseInt(m[2]!, 10));
    for (const n of m[3]!.matchAll(/#(\d+)/g)) refs.add(Number.parseInt(n[1]!, 10));
  }
  return refs;
}

/** An issue a release candidate's PR refers to, as the tracker reads it (#4303). */
export interface ReleaseRefIssue {
  readonly issue: number;
  readonly state: string;
  readonly title: string;
}

/**
 * #4303: a release candidate's PR (`chore(release): X.Y.Z-rc.N`) closes nothing: it says `Refs #N`
 * for the OPEN issue titled `Release X.Y.Z…`, and the final's PR closes it. A final, a closed
 * issue, or an issue with another title leaves the PR owing a closing reference as ever.
 */
/**
 * The files a release PR changes (RELEASING.md step 3): the bump, the standing line, the workflow pins.
 * The candidate exemption is decided from this diff as well as the title, so a change to source, tests
 * or docs titled as a candidate still owes its closing reference (the title is author-written). The
 * test is by path: it cannot tell a pin move from a logic edit inside package.json or a workflow, and
 * says so rather than claim it can. A worker branch also carries its claim file (#4398), one
 * `.claude/file-claims/*.json` directly under that directory: it rides along but is not a release
 * file, so a diff of claim files alone is not a release.
 */
export function isReleaseBumpOnly(paths: readonly string[]): boolean {
  const isClaimFile = (p: string) => /^\.claude\/file-claims\/[^/]+\.json$/.test(p);
  const isReleaseFile = (p: string) => p === "package.json" || p === "SUCCESS.md" || p.startsWith(".github/workflows/");
  return paths.some(isReleaseFile) && paths.every(p => isReleaseFile(p) || isClaimFile(p));
}

export function isReleaseCandidateRef(prTitle: string | null, refs: readonly ReleaseRefIssue[]): boolean {
  const version = releaseCandidateVersion(prTitle);
  if (version === null) return false;
  const titled = new RegExp(`^Release\\s+v?${version.replace(/[\\.]/g, "\\$&")}(?![\\d.]*\\d)`, "i");
  return refs.some(r => r.state === "open" && titled.test(r.title.trim()));
}

/** An issue this pull request closes, as the workflow's one query returns it. */
export interface ClosedIssue {
  readonly title: string;
  readonly body: string;
}

/**
 * Every id an issue can answer the criterion question with, read from the
 * checkout's `specs/` — or `null` when the sweep could not be taken.
 *
 * `null` is UNMEASURED, never an empty list: read as "no ids", every issue
 * naming a criterion would be refused for naming none (#2061).
 */
export function closingCriteria(root: string): ClosingCriteria | null {
  const sweep = specCriteriaIn(root);
  if (sweep.reading === "UNMEASURED") return null;
  // Only the ids ONE spec states (`sweep.ids`). A collided id is reported,
  // never attributed (AI review of #2115): a tick could not say which spec's
  // box to tick, so it is not demanded here either.
  const unambiguous = new Set(sweep.ids);
  // A criterion a spec tables as retired is owed no tick (#4296): drop, per
  // spec, the ids that spec's own "Deliberately not adopted" table lists. Per
  // spec on purpose: an id tabled in one spec and still unticked in another
  // that states it stays owed there. `ids` is untouched, so naming a retired
  // criterion still answers the criterion question.
  // The subtraction is made where `unticked` is produced (`specCriteriaIn`), so
  // every reader of it agrees (AI review of #4296).
  const owed = sweep.specs.flatMap(s => s.unticked);
  const unticked = [...new Set(owed)].filter(id => unambiguous.has(id));
  return { ids: answerableIds(sweep), unticked };
}

export { tabledIds } from "./board-mirror";

/**
 * The criteria a closing check reads from the checkout (#2061, #2005): every
 * id an issue can name, and the ids still unticked in at least one spec that
 * states them. The checkout is the pull request's merge commit, so a tick the
 * pull request makes is already here.
 */
export interface ClosingCriteria {
  readonly ids: readonly string[];
  readonly unticked: readonly string[];
}

/**
 * The words a pull request writes when it closes an issue naming a criterion
 * it does not finish, followed by the id (#2005): `does not complete SC-12`.
 * For a criterion more than one issue carries, so the last of them is the one
 * that has to tick it. Exact, like the criterion declaration: a looser match
 * would let a sentence excuse a criterion by accident.
 */
export const DOES_NOT_COMPLETE = "does not complete";

/** Does this pull request body excuse `id` with the exact words? */
export function excusesCriterion(prBody: string, id: string): boolean {
  return idBoundedPattern(`${DOES_NOT_COMPLETE} `, id).test(prBody);
}

/**
 * Why a pull request fails ADR-013's step 4, or `null` when it does not.
 *
 * Two failures, in the order a fix has to happen: closing no issue in this
 * repository, then closing one that has not answered the criterion question.
 * Every value the message names is carried here, the rule rounds 1 and 3 of
 * #1978 arrived at: a claim the message cannot support is a claim it cannot
 * spell.
 *
 * **The criterion question is `criterionAnswer`'s, not this file's** (#2061).
 * The `needs-criterion` label and the `criteria-named` reading ask it there;
 * a copy here accepted any `SC-<digits>`, so a payload issue naming `CRC-B4`
 * was refused a closing pull request while the board counted it answered.
 */
export type ClosingRequirementFailure =
  | { kind: "NO_ISSUE"; rawReferenceCount: number; repoNameWithOwner: string; rerun: string }
  | { kind: "RELEASE_CLOSES_CARRIER"; carriers: { issue: number; ids: string[]; /** #4104: this carrier is the release issue itself (title `Release <semver>`). */ isReleaseIssue: boolean }[]; /** `#77 (SC-12)`, one per carrier: what the message names. */ named: string; /** #4104: the remedy for each carrier, against its own issue number (`releaseCarrierRemedy`). */ remedy: string }
  | { kind: "NO_CRITERION"; issues: number[]; rerun: string; nearMisses: string }
  | {
      kind: "UNTICKED";
      /** Each closed issue and the unticked, unexcused criteria it names. */
      unticked: { issue: number; ids: string[] }[];
      /** `#77 (SC-12, SC-13)`, one per issue: what the message names. */
      named: string;
      /** The one sync command per criterion that ticks it. */
      ticks: string;
      /** The exact words that excuse each criterion instead. */
      excuses: string;
    };

/**
 * A release pull request's title (RELEASING.md step 8): `chore(release): X.Y.Z — …`.
 * The audit reads the title only for this question, and only when the payload carries one.
 */
export const RELEASE_TITLE = /^chore\(release\)[:(!]/i;

/** #4104: the release issue's own title (RELEASING.md step 0): `Release 0.8.59: …`. */
export const RELEASE_ISSUE_TITLE = /^Release\s+v?\d+\.\d+\.\d+/i;

/**
 * #3888: a release closes the release issue filed for it (RELEASING.md step 0), never an
 * issue that carries a criterion. #3750 and #3768 were criterion-label carriers and also
 * a release's issue, so each release's merge closed a criterion's only open issue and
 * board-conformance read "names no open issue" until the helm reopened it by hand.
 */
export function releaseCarriers(
  prTitle: string | null,
  linkedIssues: ReadonlyMap<number, ClosedIssue>,
  criteria: ClosingCriteria,
): { issue: number; ids: string[]; isReleaseIssue: boolean }[] {
  if (prTitle === null || !RELEASE_TITLE.test(prTitle.trim())) return [];
  return [...linkedIssues]
    .sort(([a], [b]) => a - b)
    .map(([issue, body]) => {
      const isReleaseIssue = RELEASE_ISSUE_TITLE.test(body.title.trim());
      // #4902: `criterionAnswer` reads only the fixed forms, so an id a release issue lists after another issue's number (#4421) is never read.
      return { issue, ids: criterionAnswer({ ...body, number: issue }, criteria.ids).names.filter(id => criteria.unticked.includes(id)), isReleaseIssue };
    })
    .filter(c => c.ids.length > 0);
}

/**
 * #4104: the remedy for each carrier, against its own issue number. The release issue itself
 * (RELEASING.md step 0) is the one the release must close, so its remedy is to reword its body;
 * "Refs" is only right for a different issue. Built here, not in the message, because
 * `closingRequirementMessage` may only interpolate fields of the failure.
 */
export function releaseCarrierRemedy(carriers: ReturnType<typeof releaseCarriers>, rerun: string): string {
  const own = carriers.filter(c => c.isReleaseIssue);
  const others = carriers.filter(c => !c.isReleaseIssue);
  const fmt = (cs: typeof own) => cs.map(c => `#${c.issue} (${c.ids.join(", ")})`).join(", ");
  const remedies: string[] = [];
  if (others.length > 0) {
    remedies.push(
      `For ${fmt(others)}: it is a criterion's carrier, not the release's issue. Change its closing keyword ` +
        `in the body to "Refs"` +
        (own.length > 0 ? `; the release issue #${own.map(c => c.issue).join(", #")} keeps "Fixes" (its own remedy is below).` : ` and say "Fixes #<release issue>".`) +
        (own.length === 0 ? ` Editing the body re-runs this check by itself.` : ``),
    );
  }
  if (own.length > 0) {
    remedies.push(
      `For ${fmt(own)}: this is the release issue itself, and the release must close it, so it must not become a "Refs" reference. ` +
        `Its own body names ${own.flatMap(c => c.ids).join(", ")}; reword that issue's body to drop the ` +
        `id(s), so its criterion answer reads "${NAMES_NONE}: a release." Editing the issue ` +
        `fires no pull-request event, so re-run this check after: ${rerun}`,
    );
  }
  return remedies.join("\n");
}

/**
 * Third, after an issue is closed and has answered the criterion question
 * (#2005): every criterion it names is ticked in this tree, or this pull
 * request says it does not complete it. A merge that removes a criterion's
 * last open issue without a tick turns `criterion-coverage` short on main for
 * every other pull request, and no pull request can repair that from its own
 * tree — #2003 closing #1998 and #2094 closing #1964 both did.
 */
export function closingRequirement(
  changedPaths: readonly string[],
  author: PullRequestAuthor | null,
  linkedIssues: ReadonlyMap<number, ClosedIssue>,
  criteria: ClosingCriteria,
  prBody: string,
  rawReferenceCount: number,
  repoNameWithOwner: string,
  rerun: string,
  prTitle: string | null = null,
  releaseRefs: readonly ReleaseRefIssue[] = [],
): ClosingRequirementFailure | null {
  if (owesNoClosingReference(changedPaths, author)) return null;
  if (linkedIssues.size === 0 && isReleaseBumpOnly(changedPaths) && isReleaseCandidateRef(prTitle, releaseRefs)) return null;
  if (linkedIssues.size === 0) {
    return { kind: "NO_ISSUE", rawReferenceCount, repoNameWithOwner, rerun };
  }
  const carriers = releaseCarriers(prTitle, linkedIssues, criteria);
  if (carriers.length > 0) return { kind: "RELEASE_CLOSES_CARRIER", carriers, named: carriers.map(c => `#${c.issue} (${c.ids.join(", ")})`).join(", "), remedy: releaseCarrierRemedy(carriers, rerun) };
  const ordered = [...linkedIssues].sort(([a], [b]) => a - b);
  const issues = ordered
    .filter(([n, issue]) => !criterionAnswer({ ...issue, number: n }, criteria.ids).answered)
    .map(([n]) => n);
  if (issues.length > 0) {
    // #3847: an issue that wrote the declaration with a spelling that does not count is told so,
    // by number. `criterionAnswer` reads any letter case (SC-2852); what is named here is another spelling.
    const nearMisses = issues
      .map(n => {
        const issue = linkedIssues.get(n)!;
        const match = nearMissDeclaration(`${issue.title}\n${issue.body}`);
        return match === null ? "" : `\n#${n}: ${nearMissLine(match)}`;
      })
      .join("");
    return { kind: "NO_CRITERION", issues, rerun, nearMisses };
  }

  const unticked = ordered
    .map(([issue, body]) => ({
      issue,
      ids: criterionAnswer({ ...body, number: issue }, criteria.ids).names.filter(
        id => criteria.unticked.includes(id) && !excusesCriterion(prBody, id),
      ),
    }))
    .filter(u => u.ids.length > 0);
  if (unticked.length === 0) return null;
  const ids = [...new Set(unticked.flatMap(u => u.ids))];
  return {
    kind: "UNTICKED",
    unticked,
    named: unticked.map(u => `#${u.issue} (${u.ids.join(", ")})`).join(", "),
    ticks: ids.map(id => `bun scripts/sync-sc-status.ts --only ${id}`).join("; "),
    excuses: ids.map(id => `"${DOES_NOT_COMPLETE} ${id}"`).join(", "),
  };
}

/** The refusal text for the above. Names what was read, and the remedy. */
export function closingRequirementMessage(f: ClosingRequirementFailure, prNumber: number): string {
  if (f.kind === "NO_ISSUE") {
    return (
      `PR #${prNumber} closes no issue in ${f.repoNameWithOwner}` +
      (f.rawReferenceCount === 0
        ? ` — closingIssuesReferences is empty.\n\n`
        : `: none of the ${f.rawReferenceCount} closing reference(s) GitHub recorded belongs to it.\n\n`) +
      `Every pull request closes an issue (ADR-013, step 4). Add "Fixes #<N>" to the BODY, ` +
      `not inside backticks, naming the issue this work was filed under. Only a pull request ` +
      `whose changed files are all session-record files owes none, and a dependency bump the ` +
      `update bot opened that changes only dependency manifests and files the scaffold owns. ` +
      `Editing the body re-runs this check by itself.`
    );
  }
  if (f.kind === "RELEASE_CLOSES_CARRIER") {
    return (
      `PR #${prNumber} is a release and closes issue(s) that carry an unticked criterion: ${f.named}. Merging ` +
      `may close the criterion's only open issue, and board-conformance would then read it as naming no ` +
      `open issue until somebody reopens the carrier by hand (#3888).\n\n` +
      `A release closes the issue filed for it (RELEASING.md step 0), whose body says ` +
      `"${NAMES_NONE}: a release."\n\n` +
      `${f.remedy}`
    );
  }
  if (f.kind === "UNTICKED") {
    return (
      `PR #${prNumber} closes issue(s) naming criteria that are not ticked in its own tree: ` +
      `${f.named}. Merging would leave each criterion with one fewer open issue and no tick, ` +
      `and criterion-coverage would read short on main for every other pull request.\n\n` +
      `Tick each in this pull request (${f.ticks}, then its proved-by: line), or, if another ` +
      `open issue still carries it, write the exact words ${f.excuses} in this description. ` +
      `Editing the description re-runs this check by itself.`
    );
  }
  return (
    `PR #${prNumber} closes issue(s) #${f.issues.join(", #")}, whose title and body name ` +
    `neither a criterion any spec states, in a fixed form, nor "${NAMES_NONE}".\n\n` +
    `The fixed forms are a "## Criteria this serves" heading with the ids under it, or a line that begins ` +
    `"It serves" or "Serves" followed by the ids (for example "It serves SC-123"); an id anywhere else is not read. ` +
    `Add one of them to the issue, or the exact words "${NAMES_NONE}" if it is cleanup. ` +
    `Editing an issue fires no pull-request event, so re-run this check after: ` +
    `${f.rerun}${f.nearMisses}`
  );
}

/** A closing keyword in a commit message, which GitHub acts on wherever it sits. */
export interface CommitClosingReference {
  readonly sha: string;
  readonly issue: number;
  /** The matched text, so the message can quote what to reword. */
  readonly text: string;
}

/** A `(folded in: <ruling URL>)` written beside an issue number in the body (#4242). */
export interface FoldedInReference {
  readonly issue: number;
  /** The URL as written, quoted back in a refusal. */
  readonly url: string;
  /** The issue whose thread the URL says the ruling sits on. */
  readonly urlIssue: number;
  readonly commentId: number;
}

/**
 * The `#N (folded in: <URL>)` phrases in the body, outside markup, whose URL is
 * a comment URL in THIS repository. A phrase whose URL is anything else is not
 * returned, so the stray it sits beside stays refused. Only the claim is read
 * here: whether the ruling is real is `foldedInRulingProblem`'s question, and
 * GitHub's linked set still decides what is stray (#4242).
 */
export function foldedInReferences(body: string, repoNameWithOwner: string): Map<number, FoldedInReference> {
  const ranges = maskedRanges(body);
  const found = new Map<number, FoldedInReference>();
  for (const m of body.matchAll(/#(\d{1,6})\s*\(folded in:\s*([^\s)]+)\s*\)/gi)) {
    if (ranges.some(r => m.index! >= r.start && m.index! < r.end)) continue;
    const u = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/issues\/(\d{1,6})#issuecomment-(\d+)$/.exec(m[2]!);
    if (!u || u[1]!.toLowerCase() !== repoNameWithOwner.toLowerCase()) continue;
    const issue = Number.parseInt(m[1]!, 10);
    if (!found.has(issue)) {
      found.set(issue, { issue, url: m[2]!, urlIssue: Number.parseInt(u[2]!, 10), commentId: Number.parseInt(u[3]!, 10) });
    }
  }
  return found;
}

/** The opening words a ruling comment must carry (#4242). */
const RULING_OPENING = /^\s*Decided by the (?:Decisions agent|helm)\b/;

/**
 * Why `comment` (the REST body of an issue comment) is not a ruling that folds
 * `fold.issue` into this pull request, or null when it is one: a comment on the
 * thread the URL names, which is the branch's issue or the folded one, by an
 * author in `TRUSTED_ASSOCIATIONS` (never a drive-by
 * commenter), opening `Decided by the Decisions agent` or `Decided by the
 * helm`, and naming the folded issue.
 */
export function foldedInRulingProblem(
  comment: unknown,
  fold: FoldedInReference,
  branchIssues: readonly number[],
  prNumber: number,
): string | null {
  const c = (comment ?? {}) as {
    issue_url?: unknown;
    body?: unknown;
    author_association?: unknown;
    user?: { login?: unknown; type?: unknown } | null;
  };
  const thread = typeof c.issue_url === "string" ? /\/issues\/(\d+)$/.exec(c.issue_url) : null;
  if (!thread) return "the comment names no issue thread";
  const threadIssue = Number.parseInt(thread[1]!, 10);
  if (threadIssue !== fold.urlIssue) return `the comment is on #${threadIssue}, not on #${fold.urlIssue} as the URL says`;
  if (threadIssue !== fold.issue && !branchIssues.includes(threadIssue)) {
    return `the comment is on #${threadIssue}, which is neither #${fold.issue} nor the issue the branch names`;
  }
  const trusted = TRUSTED_ASSOCIATIONS.has(typeof c.author_association === "string" ? c.author_association : "");
  if (!trusted) return "its author is not an owner, member or collaborator";
  const body = typeof c.body === "string" ? c.body : "";
  if (!RULING_OPENING.test(body)) return 'it does not open with "Decided by the Decisions agent" or "Decided by the helm"';
  if (!new RegExp(`(?<![\\w/])#${fold.issue}(?!\\d)`).test(body)) {
    return `it does not name #${fold.issue}`;
  }
  // A comment on the folded issue's own thread names that issue by sitting
  // there, so it must also name what ties it to THIS pull request: the
  // branch's issue or the PR number. Otherwise any trusted "Decided by"
  // comment on that issue, about anything, would clear the refusal.
  if (threadIssue === fold.issue) {
    const tie = [...branchIssues, prNumber].map(n => `#${n}(?!\\d)`).join("|");
    if (!new RegExp(`(?<![\\w/])(?:${tie})`).test(body)) {
      return `it is on #${fold.issue}'s own thread and names neither the branch's issue nor #${prNumber}`;
    }
  }
  return null;
}

/** An issue GitHub linked as closed by this pull request that its branch does not name (#4134). */
export interface StrayClosingReference {
  readonly issue: number;
  /** The body text that links it (`closes #4050`), or null when no body text matches. */
  readonly text: string | null;
}

/**
 * The linked issues, in this repository, other than the one the branch names.
 *
 * GitHub's linked set is the input and the body is read only to QUOTE what
 * linked each stray, so this is no second decider of what is linked (#4134,
 * PR #4063: "#4054 closes #4050" closed a second issue from a body that was
 * meant to say the opposite). A match inside markup is skipped: it linked
 * nothing, so it cannot be what linked this.
 */
export function strayClosingReferences(
  linked: ReadonlySet<number>,
  ownIssue: number | readonly number[],
  body: string,
  repoNameWithOwner: string,
): StrayClosingReference[] {
  const own = new Set(typeof ownIssue === "number" ? [ownIssue] : ownIssue);
  const ranges = maskedRanges(body);
  const quoted = new Map<number, string>();
  for (const m of body.matchAll(closingKeywordPattern())) {
    if (ranges.some(r => m.index! >= r.start && m.index! < r.end)) continue;
    if (m[2] !== undefined && m[2].toLowerCase() !== repoNameWithOwner.toLowerCase()) continue;
    const issue = Number.parseInt(m[3]!, 10);
    if (!quoted.has(issue)) quoted.set(issue, m[0]);
  }
  return [...linked]
    .filter(n => !own.has(n))
    .sort((a, b) => a - b)
    .map(issue => ({ issue, text: quoted.get(issue) ?? null }));
}

/** An issue the body says `Refs` and GitHub linked as closed anyway (#4180). */
export interface RefsLinkedConflict {
  readonly issue: number;
  /** The words the body says it with; `Refs` wins when it says both (#4846). */
  readonly keyword: "Refs" | "Part of";
  /** Every body phrase outside markup that the closing-keyword pattern reads for it; empty when none does. */
  readonly phrases: readonly string[];
}

/**
 * The issues the body says `Part of #N` (#4846) or `Refs #N` (or `Ref #N`, any case, outside a code
 * span or fenced block) for that GitHub's linked set holds in this repository.
 *
 * The linked set decides, and the body is read only to say what linked it, as
 * with `strayClosingReferences`: a pull request said `Refs #140` and
 * "merging must not close #140", and the second sentence closed #140.
 */
export function refsLinkedConflicts(
  linked: ReadonlySet<number>,
  body: string,
  repoNameWithOwner: string,
): RefsLinkedConflict[] {
  if (!body || linked.size === 0) return [];
  const ranges = maskedRanges(body);
  const live = (index: number) => !ranges.some(r => index >= r.start && index < r.end);
  const inThisRepo = (repo: string | undefined) => repo === undefined || repo.toLowerCase() === repoNameWithOwner.toLowerCase();
  const refsSaid = refsIssueNumbers(body, repoNameWithOwner, live);
  // #4846: `Part of #N` is the same statement, that the merge leaves #N open.
  const partOfSaid = partOfIssueNumbers(body, repoNameWithOwner, live);
  const refs = new Set<number>([...refsSaid, ...partOfSaid].filter(n => linked.has(n)));
  const phrases = new Map<number, string[]>();
  for (const m of body.matchAll(closingKeywordPattern())) {
    if (!live(m.index!) || !inThisRepo(m[2])) continue;
    const issue = Number.parseInt(m[3]!, 10);
    if (!refs.has(issue)) continue;
    const list = phrases.get(issue) ?? [];
    if (!list.includes(m[0])) list.push(m[0]);
    phrases.set(issue, list);
  }
  return [...refs]
    .sort((a, b) => a - b)
    .map(issue => ({
      issue,
      keyword: refsSaid.has(issue) ? ("Refs" as const) : ("Part of" as const),
      phrases: phrases.get(issue) ?? [],
    }));
}

/**
 * #4902: a body line that looks like `Refs #N` / `Part of #N` for an issue GitHub links, but is not one of the
 * forms `refsLinkedConflicts` reads. Those forms are the keyword, an optional `:` or `(`, then the number
 * (`Part of #N`, `Part of: #N`, `Refs: #N`); a near miss is a line with words between (`Part of the work on #N`,
 * `Refs the list: #N`). It is NAMED
 * in the check's output and never decided on, so no new spelling is ever added to the refusal. A number the
 * fixed forms already read anywhere in the body is not named again (its conflict is the refusal's).
 */
export function refsNearMisses(
  linked: ReadonlySet<number>,
  body: string,
  repoNameWithOwner: string,
): { line: number; issue: number; text: string }[] {
  if (!body || linked.size === 0) return [];
  const ranges = maskedRanges(body);
  const live = (index: number) => !ranges.some(r => index >= r.start && index < r.end);
  const decided = new Set([...refsIssueNumbers(body, repoNameWithOwner, live), ...partOfIssueNumbers(body, repoNameWithOwner, live)]);
  const out: { line: number; issue: number; text: string }[] = [];
  let offset = 0;
  body.split("\n").forEach((text, i) => {
    const start = offset;
    offset += text.length + 1;
    if (!live(start) || !/\b(?:refs?|part[ \t]+of)\b/i.test(text)) return;
    for (const m of text.matchAll(/(?:([\w.-]+\/[\w.-]+))?#(\d+)\b/g)) {
      if (!live(start + m.index!)) continue;
      if (m[1] !== undefined && m[1].toLowerCase() !== repoNameWithOwner.toLowerCase()) continue;
      const issue = Number.parseInt(m[2]!, 10);
      if (!linked.has(issue) || decided.has(issue) || out.some(o => o.line === i + 1 && o.issue === issue)) continue;
      // `Fixes #N` is a closing line, not a near-miss of Refs/Part of: a keyword right before the number says so.
      if (/\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)[\s:]*$/i.test(text.slice(0, m.index))) continue;
      out.push({ line: i + 1, issue, text: text.trim() });
    }
  });
  return out;
}

/** The words for one {@link refsNearMisses} entry, for a check's output. */
export function refsNearMissLine(pr: number, m: { line: number; issue: number; text: string }): string {
  return (
    `PR #${pr} body line ${m.line} ("${m.text.slice(0, 120)}") sits near Refs/Part of beside #${m.issue}, which this merge closes. ` +
    `Only "Refs #N" and "Part of #N" are read, so this line is not read and nothing was decided on it.`
  );
}

/** The refusal for a body that says `Refs #N` or `Part of #N` while the merge closes #N. */
export function refsLinkedMessage(conflicts: readonly RefsLinkedConflict[], prNumber: number): string {
  const rows = conflicts
    .map(c =>
      c.phrases.length > 0
        ? `  #${c.issue}: linked by the body text ${c.phrases.map(p => `"${p}"`).join(", ")}.`
        : `  #${c.issue}: linked, and no closing keyword in the body matches it. It is linked in the ` +
          `Development panel of the pull request: unlink it there.`,
    )
    .join("\n");
  const said = (["Refs", "Part of"] as const)
    .map(k => ({ k, issues: conflicts.filter(c => c.keyword === k) }))
    .filter(g => g.issues.length > 0)
    .map(g => `${g.k} ${g.issues.map(c => `#${c.issue}`).join(", ")}`)
    .join(" and ");
  return (
    `PR #${prNumber} says ${said} in its body, and ` +
    `GitHub links ${conflicts.length === 1 ? "it" : "them"} as closed by this pull request:\n${rows}\n\n` +
    `Merging closes each of these, against the body's own words. Reword the phrase without the ` +
    `keyword before the number (no close, fix or resolve verb sits before it), or put it in backticks, ` +
    `then edit the body: the check re-runs on an edit. If closing it is intended, write "Fixes #N" ` +
    `instead of Refs or Part of.`
  );
}

/** A slice phrase in a title or body (#5261): the words, and the parent issue it names, if it names one. */
export interface SliceClaim {
  readonly phrase: string;
  readonly parent: number;
}

/** What {@link sliceClaims} read: the slice phrases, and the issues a `last slice of #N` excuses. */
export interface SliceReading {
  readonly claims: readonly SliceClaim[];
  readonly lastSliceOf: ReadonlySet<number>;
}

const SLICE_PARENT = "(?:([\\w.-]+\\/[\\w.-]+))?#(\\d+)\\b";
/** `part 2 of #N`, `step 2 of #N`, `first part of #N`, `Part 1 of 3 for #N`, `slice of #N`: read only with a plain `#N` after "of" or "for" and a digit or first/second/third count, so "ADR-013 step 4" and "part 2 of the fix" are prose. Not read (moved to #5284): number words, Roman numerals, higher ordinals, `Part 2/3 of #N`, `parts 2 and 3 of #N`, a markup-wrapped `[#N](...)` or `**#N**`, `slice #1`. */
const NUMBERED_OF = new RegExp(`\\b(?:(?:part|step|slice)[ \\t]+\\d+(?:[ \\t]+of[ \\t]+\\d+)?|(?:first|second|third|1st|2nd|3rd)[ \\t]+(?:part|step|slice)|slice)[ \\t]+(?:of|for)[ \\t]+${SLICE_PARENT}`, "gi");
/** `groups A and B of the PLAN at #N`. */
const GROUPS_OF_PLAN = new RegExp(`\\bgroups?\\b[^\\n#]{1,40}?\\bof[ \\t]+the[ \\t]+plan[ \\t]+at[ \\t]+${SLICE_PARENT}`, "gi");
/** `last slice of #N`; it excuses only at a line or sentence start (LAST_SLICE_LEAD), so "not the", "isn't a" and "not an" before it deny it. */
const LAST_SLICE = new RegExp(`\\blast[ \\t]+slice[ \\t]+of[ \\t]+${SLICE_PARENT}`, "gi");
/** What may stand between a sentence start and `last slice of #N` for it to be the excuse: nothing, or "This is the". */
const LAST_SLICE_LEAD = /^[ \t>#*+-]*(?:(?:this(?:[ \t]+(?:pr|pull[ \t]+request|change|one))?|it)[ \t]+is[ \t]+|it's[ \t]+)?(?:the[ \t]+)?$/i;

/**
 * #5261: the slice phrases a pull request's title or body says (`part <n> of #N`,
 * `step <n> of #N`, `groups <X> and <Y> of the PLAN at #N`), and the issues it says it is the last
 * slice of (`last slice of #N`). The body is read outside code spans and fenced blocks, as
 * `refsLinkedConflicts` reads it; the title has no markup to skip. A number in another repository
 * is not this repository's.
 */
export function sliceClaims(title: string | null, body: string, repoNameWithOwner: string): SliceReading {
  const texts: { text: string; live: (index: number) => boolean }[] = [];
  if (title) texts.push({ text: title, live: () => true });
  if (body) {
    const ranges = maskedRanges(body);
    texts.push({ text: body, live: index => !ranges.some(r => index >= r.start && index < r.end) });
  }
  const inThisRepo = (repo: string | undefined) => repo === undefined || repo.toLowerCase() === repoNameWithOwner.toLowerCase();
  const claims: SliceClaim[] = [];
  const lastSliceOf = new Set<number>();
  for (const { text, live } of texts) {
    for (const re of [NUMBERED_OF, GROUPS_OF_PLAN]) {
      for (const m of text.matchAll(re)) {
        if (live(m.index!) && inThisRepo(m[1])) claims.push({ phrase: m[0], parent: Number.parseInt(m[2]!, 10) });
      }
    }
    for (const m of text.matchAll(LAST_SLICE)) {
      // The excuse stands only at a line or sentence start: "not the", "isn't a", "not an" before it deny it.
      const before = text.slice(0, m.index!);
      const lead = before.split(/[\n.!?]/).pop()!;
      // A negation wrapped onto the line above ("This is not" / "the last slice of #N") still denies it: the sentence did not end there.
      const wrapped = before[before.length - lead.length - 1] === "\n" && /(?:\b(?:not|never|no)|n't)[ \t]*$/i.test(before.slice(0, before.length - lead.length - 1).split("\n").pop()!);
      if (live(m.index!) && inThisRepo(m[1]) && !wrapped && LAST_SLICE_LEAD.test(lead)) lastSliceOf.add(Number.parseInt(m[2]!, 10));
    }
  }
  return { claims, lastSliceOf };
}

/** An issue a pull request calls itself a slice of, and GitHub links as closed by it (#5261). */
export interface SliceConflict {
  readonly issue: number;
  /** The slice phrases that name it. */
  readonly phrases: readonly string[];
}

/**
 * #5261: the issues in GitHub's linked set that this pull request closes while its title or body calls
 * it a slice of them. A phrase that names a parent `#N` conflicts with #N when #N is linked; `last slice of #N` (at a line or sentence start, not negated)
 * excuses #N alone. A bare `slice <n>` with no parent number is not read here (moved to a successor of #5261).
 */
export function sliceClosesParent(
  linked: ReadonlySet<number>,
  title: string | null,
  body: string,
  repoNameWithOwner: string,
): SliceConflict[] {
  if (linked.size === 0) return [];
  const { claims, lastSliceOf } = sliceClaims(title, body, repoNameWithOwner);
  if (claims.length === 0) return [];
  const found = new Map<number, string[]>();
  const add = (issue: number, phrase: string) => {
    if (!linked.has(issue) || lastSliceOf.has(issue)) return;
    const list = found.get(issue) ?? [];
    if (!list.includes(phrase)) list.push(phrase);
    found.set(issue, list);
  };
  for (const c of claims) add(c.parent, c.phrase);
  return [...found].sort((a, b) => a[0] - b[0]).map(([issue, phrases]) => ({ issue, phrases }));
}

/** The refusal for a pull request that calls itself a slice of an issue it closes (#5261). */
export function sliceMessage(conflicts: readonly SliceConflict[], prNumber: number): string {
  const rows = conflicts.map(c => `  #${c.issue}: ${c.phrases.map(p => `"${p}"`).join(", ")}.`).join("\n");
  const first = `#${conflicts[0]!.issue}`;
  return (
    `PR #${prNumber} calls itself a slice, part or step of an issue it also closes:\n${rows}\n\n` +
    `Merging closes ${conflicts.length === 1 ? "it" : "them"} with work left. Pick one: ` +
    `(1) close a slice issue filed for this part ("Fixes #<slice issue>") and name the card with ` +
    `"Part of ${first}", with no closing keyword before the card's number; or ` +
    `(2) if this is the final slice, say "last slice of ${first}" in the body. ` +
    `The check re-runs on an edit.`
  );
}

/** The most numbers one branch name is asked about, so a pathological name costs a bounded number of calls. */
export const BRANCH_CANDIDATE_CAP = 8;

/**
 * The numbers in a branch name that MIGHT name an issue (#4137): each digit run
 * of one to six digits that stands alone between non-alphanumerics.
 *
 * Which of them do is not decidable from the name (a date, a topic number and
 * an issue number look alike), so this is only the candidate list; the tracker
 * decides. Dates (`2026-12-08`) and versions (`v1.2.3`) are removed first: they
 * are the shapes the name DOES settle, and each would cost a call per part.
 */
export function branchIssueCandidates(branch: string): number[] {
  const stripped = branch.replace(/\d{4}-\d{2}-\d{2}/g, " ").replace(/v?\d+(?:\.\d+)+/g, " ");
  const found: number[] = [];
  for (const m of stripped.matchAll(/(?<![A-Za-z0-9])(\d{1,6})(?![A-Za-z0-9])/g)) {
    const n = Number.parseInt(m[1]!, 10);
    if (n > 0 && !found.includes(n)) found.push(n);
  }
  return found.slice(0, BRANCH_CANDIDATE_CAP);
}

/** The refusal for a pull request that also closes an issue its branch does not name. */
export function strayClosingMessage(
  strays: readonly StrayClosingReference[],
  prNumber: number,
  ownIssue: number | readonly number[],
  branch: string,
): string {
  const named = (typeof ownIssue === "number" ? [ownIssue] : [...ownIssue]).map(n => `#${n}`).join(", ");
  const rows = strays
    .map(s =>
      s.text !== null
        ? `  #${s.issue}: linked by the body text "${s.text}". Write "Refs #${s.issue}" instead.`
        : `  #${s.issue}: linked, and no closing keyword in the body matches it. Unlink it in the ` +
          `Development panel of the pull request.`,
    )
    .join("\n");
  return (
    `PR #${prNumber} (branch ${branch}, which names ${named}) closes an issue other than ` +
    `${named}:\n${rows}\n\n` +
    `Merging closes each of these, and a closed issue drops out of the board's open set while the ` +
    `pull request is open. A closing keyword beside another issue's number (including a sentence ` +
    `such as "#4054 closes #4050") links it. Reword it, then edit the body: the check re-runs on ` +
    `an edit. If a ruling folded that issue's work into this pull request, write ` +
    `"Fixes #N (folded in: <ruling comment URL>)": the comment must be on the branch's issue or on #N, ` +
    `by an owner, member or collaborator, open "Decided by the Decisions agent" or "Decided by the ` +
    `helm", and name #N (#4242). Otherwise rename the branch so it names that issue, or open a ` +
    `separate pull request.`
  );
}

/**
 * Every closing keyword in these commit messages, backticks and fences
 * included (#1979).
 *
 * A commit message is not markdown. GitHub reads a keyword in it wherever it
 * sits, so the markup that makes `Fixes #12` inert in a pull request body
 * changes nothing here. That asymmetry closed #1717: PR #1978's squash commit
 * quoted a backticked keyword while describing the defect.
 */
export function commitClosingReferences(
  commits: readonly { readonly sha: string; readonly message: string }[],
  repoNameWithOwner: string,
): CommitClosingReference[] {
  const out: CommitClosingReference[] = [];
  for (const c of commits) {
    for (const m of c.message.matchAll(closingKeywordPattern())) {
      // Bare `#N`, or this repository spelled out. Another repository's issue
      // is not this pull request's to declare.
      if (m[2] !== undefined && m[2].toLowerCase() !== repoNameWithOwner.toLowerCase()) continue;
      out.push({ sha: c.sha, issue: Number.parseInt(m[3]!, 10), text: m[0] });
    }
  }
  return out;
}

/** The refusal for a commit message that would close an issue this pull request does not declare. */
export function commitClosingMessage(refs: readonly CommitClosingReference[], prNumber: number): string {
  const rows = refs.map(r => `  ${r.sha.slice(0, 8)}: "${r.text}" would close #${r.issue}`).join("\n");
  return (
    `PR #${prNumber} carries commit messages with a closing keyword for an issue it does ` +
    `not declare:\n${rows}\n\n` +
    `This repository squashes with the commit messages as the body, and merge and rebase ` +
    `keep them as they are, so the merge closes each of these. Backticks do not stop it ` +
    `in a commit message. Reword the commit so the number is not beside the verb ` +
    `(write "issue #N"), then push. Or, if closing it is intended, add "Fixes #N" to this ` +
    `description so the pull request declares it.`
  );
}

/**
 * #4371: which of the three cases a refusal is. A keyword in a code span refuses
 * whatever the PR links (#1362); one in a fenced block refuses only when the PR
 * links no issue in this repository, and warns otherwise (`fencedWarningMessage`),
 * so a refusing fenced row is always one where nothing in this repository is linked.
 * Every case present among the refusing rows is named, not only the first.
 */
function inertCaseLine(refs: InertClosingReference[]): string {
  const lines: string[] = [];
  if (refs.some(r => r.reason === "code-span")) {
    lines.push("Case: a closing keyword inside a code span. This refuses whatever else the pull request links.");
  }
  if (refs.some(r => r.reason === "fenced-block")) {
    lines.push(
      "Case: a closing keyword inside a fenced block, and the pull request links no issue in this repository, so this refuses.",
    );
  }
  return lines.join("\n");
}

/**
 * #4371: the annotation for a keyword found only in a fenced block when the PR
 * already links an issue in this repository. It names the keyword and the issue
 * and does not refuse: a fenced block is quoted output, and the live link closes
 * what the author meant to close (a pull request, `Fixes #42` in a test log).
 */
export function fencedWarningMessage(
  fenced: InertClosingReference[],
  prNumber: number,
  linkedIssues: ReadonlySet<number>,
): string {
  const linked = [...linkedIssues].sort((a, b) => a - b).map(n => `#${n}`).join(", ");
  const rows = fenced.map(r => `  ${r.text}  — inside a fenced block (issue #${r.issue})`).join("\n");
  return (
    `PR #${prNumber} links ${linked}, and its body also quotes ` +
    `${fenced.length === 1 ? "a closing keyword" : "closing keywords"} inside a fenced block:\n${rows}\n\n` +
    `Case: a closing keyword inside a fenced block, and the pull request already links an issue in this repository, ` +
    `so this warns and does not refuse. GitHub does not read a fenced block, so ` +
    `${fenced.length === 1 ? "that issue" : "those issues"} will not close on this merge. ` +
    `If you meant it to close, move the line out of the fence.`
  );
}

/**
 * The refusal text. It names the issue, the markup and the remedy, because
 * `.claude/rules/self-referential-tests.md` is explicit that a check without a
 * remedy is an obstacle.
 *
 * #3227: the refusal states the linked set it was judged against. It once said
 * "has no closingIssuesReferences" whatever the set held, and on PR #3223, which
 * linked #3222, that sentence sent two sessions after a registration race and a
 * token that cannot see links. The cause was two backticked `fix(#N` in the body.
 */
export function inertClosingMessage(
  allRefs: InertClosingReference[],
  prNumber: number,
  linkedIssues: ReadonlySet<number>,
  rawReferenceCount: number,
): string {
  // "not among them" is only true of an issue the linked set lacks, so the
  // sentence is built from those, whatever the caller already filtered.
  const unlinked = allRefs.filter(r => !linkedIssues.has(r.issue));
  const refs = unlinked.length > 0 ? unlinked : allRefs;
  const rows = refs
    .map(r => `  ${r.text}  — inside a ${r.reason}, so GitHub never linked it (issue #${r.issue})`)
    .join("\n");
  const linked = [...linkedIssues].sort((a, b) => a - b).map(n => `#${n}`);
  const opening =
    linked.length === 0
      ? rawReferenceCount === 0
        ? `PR #${prNumber} has no closingIssuesReferences, and its body names `
        : `PR #${prNumber} has ${rawReferenceCount} closing reference(s) read, none of them in this repository, and its body names `
      : `PR #${prNumber} links ${linked.join(", ")}, and its body also names `;
  // When every reference is already linked, nothing is "not among them".
  const closing =
    linked.length === 0 || unlinked.length === 0
      ? "with a closing keyword that the markdown parser cannot see"
      : "with a closing keyword that the markdown parser cannot see, so " +
        `${refs.length === 1 ? "that issue is" : "those issues are"} not among them`;
  return (
    opening +
    `${refs.length === 1 ? "an issue" : "issues"} ${closing}:\n${rows}\n\n` +
    `${inertCaseLine(refs)}\n\n` +
    `GitHub does not read a reference inside backticks or a fenced block, so this ` +
    `pull request records no link to them and the merge will not close them. ` +
    `Something else still might — PR #1208 carried two inert references and its squash ` +
    `commit subject, "fix(#1148): …", closed that one anyway, while #1157 was not in ` +
    `the title and stayed open after the body said in prose it was done. Do not rely ` +
    `on that: it is a conventional-commit prefix that happens to be a closing keyword. ` +
    `Remove the backticks from that line, then re-read the field rather than the body: ` +
    `gh pr view ${prNumber} --json closingIssuesReferences. If the reference is ` +
    `deliberately inert because you are quoting a keyword rather than using one, move ` +
    `the quote so the number is not adjacent to the verb.`
  );
}

/**
 * #2496 (ADR-022): one merged pull request, as the closing command reads it.
 *
 * A merge made with `GITHUB_TOKEN` starts no workflow, and GitHub does not act
 * on its closing keywords, so the issues it names stay open. What GitHub does
 * still record is `closingIssuesReferences`: the links it would have acted on.
 * Each link carries what the four-part rule below needs and nothing else; the
 * body is deliberately not here, so a mention in prose has no path to a close.
 */
export interface MergedPullRequest {
  number: number;
  mergedAt: string;
  /** When the description was last edited, or null when it never was. */
  lastEditedAt: string | null;
  closing: Array<{
    id: string;
    number: number;
    state: string;
    repository: { nameWithOwner: string };
    /** The newest `reopened` event on the issue, or null when it was never reopened. */
    lastReopenedAt: string | null;
  }>;
}

export type MergedPullRequestReading =
  | { kind: "READ"; pr: MergedPullRequest }
  | { kind: "UNMEASURED"; why: string };

/**
 * Read one GraphQL `PullRequest` node into a `MergedPullRequest`, or say what
 * could not be read. Every field the rule reads must be present: a link with
 * no state, no repository or an unread timeline is UNMEASURED, never "not
 * owed", and a pull request with more links than were read is refused rather
 * than read as the shorter list.
 */
export function mergedPullRequestFrom(node: unknown): MergedPullRequestReading {
  const no = (why: string): MergedPullRequestReading => ({ kind: "UNMEASURED", why });
  if (node === null || typeof node !== "object") return no("a pull request entry is not an object");
  const n = node as Record<string, any>;
  if (!Number.isInteger(n.number)) return no(`a pull request carries no number (${JSON.stringify(n.number)})`);
  const at = `#${n.number}`;
  if (typeof n.mergedAt !== "string" || Number.isNaN(Date.parse(n.mergedAt))) {
    return no(`${at}: mergedAt is ${JSON.stringify(n.mergedAt)}, not a time, so a reopen cannot be placed before or after it`);
  }
  const refs = n.closingIssuesReferences;
  if (refs === null || typeof refs !== "object" || !Array.isArray(refs.nodes) || !Number.isInteger(refs.totalCount)) {
    return no(`${at}: closingIssuesReferences was not read`);
  }
  if (refs.totalCount !== refs.nodes.length) {
    return no(`${at}: GitHub records ${refs.totalCount} closing links and ${refs.nodes.length} were read`);
  }
  if (n.lastEditedAt !== null && (typeof n.lastEditedAt !== "string" || Number.isNaN(Date.parse(n.lastEditedAt)))) {
    return no(`${at}: lastEditedAt is ${JSON.stringify(n.lastEditedAt)}, so an edit after the merge cannot be ruled out`);
  }
  const closing: MergedPullRequest["closing"] = [];
  for (const r of refs.nodes as unknown[]) {
    if (r === null || typeof r !== "object") return no(`${at}: a closing link is not an object`);
    const l = r as Record<string, any>;
    if (typeof l.id !== "string" || !Number.isInteger(l.number)) return no(`${at}: a closing link carries no id or number`);
    if (typeof l.state !== "string") return no(`${at}: closing link #${l.number} carries no state`);
    if (typeof l.repository?.nameWithOwner !== "string") return no(`${at}: closing link #${l.number} carries no repository`);
    const events = l.timelineItems?.nodes;
    if (!Array.isArray(events)) return no(`${at}: closing link #${l.number}'s timeline was not read, so a reopen after the merge cannot be ruled out`);
    const last = events.length === 0 ? null : (events[events.length - 1] as { createdAt?: unknown })?.createdAt;
    if (last !== null && (typeof last !== "string" || Number.isNaN(Date.parse(last)))) {
      return no(`${at}: closing link #${l.number}'s reopen carries no time`);
    }
    closing.push({ id: l.id, number: l.number, state: l.state, repository: { nameWithOwner: l.repository.nameWithOwner }, lastReopenedAt: last });
  }
  return { kind: "READ", pr: { number: n.number, mergedAt: n.mergedAt, lastEditedAt: n.lastEditedAt, closing } };
}

export type MergedReferenceVerdict =
  | { issue: number; pr: number; close: true; id: string }
  | { issue: number; pr: number; close: false; why: string };

/**
 * ADR-022 decision 4: which of a merged pull request's closing links are still
 * owed a close. All four must hold: GitHub linked it (it is in the list at
 * all), it is in this repository, it is still open, and its newest reopen is
 * not after the merge. The last is what keeps an issue a person reopened after
 * the merge from being closed again; "open" alone cannot tell "never closed"
 * from "reopened". Every link gets a verdict, so what was left says why.
 *
 * "In this repository" is `declaredClosingIn`'s, the one decider for which
 * links belong to this tracker.
 *
 * "It declares" means at the merge. GitHub reads the links from the
 * description as it is now, so a description edited after the merge may name
 * issues the merge never declared, and its author can edit it whoever merged
 * it. Such a pull request's links are all left, saying so, rather than acted
 * on (security review of #2496).
 */
export function mergedReferencesToClose(pr: MergedPullRequest, repoNameWithOwner: string): MergedReferenceVerdict[] {
  const merged = Date.parse(pr.mergedAt);
  const editedAfter = pr.lastEditedAt !== null && Date.parse(pr.lastEditedAt) > merged;
  return pr.closing.map((l): MergedReferenceVerdict => {
    const base = { issue: l.number, pr: pr.number };
    // Asked per link, not as a set of numbers: owner/repo#1 and other/repo#1
    // share a number, and a set would let the second ride on the first.
    if (declaredClosingIn([l], repoNameWithOwner).length !== 1) {
      return { ...base, close: false, why: `it is in another repository (${l.repository.nameWithOwner})` };
    }
    if (l.state !== "OPEN") return { ...base, close: false, why: `it is already closed (${l.state.toLowerCase()})` };
    if (editedAfter) {
      return { ...base, close: false, why: `#${pr.number}'s description was edited after the merge (${pr.lastEditedAt}), so its links may not be the ones the merge declared` };
    }
    if (l.lastReopenedAt !== null && Date.parse(l.lastReopenedAt) > merged) {
      return { ...base, close: false, why: `it was reopened after the merge (${l.lastReopenedAt}), so a person has decided it is not done` };
    }
    return { ...base, close: true, id: l.id };
  });
}
