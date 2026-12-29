/**
 * Refuse a pull request whose closing keyword GitHub will never act on (#1362).
 *
 * Usage (the payload is `gh pr view`-shaped: number, body, files[].path, and
 * closingIssuesReferences nodes that carry each issue body — the workflow
 * builds it from one GraphQL query):
 *   <payload> | bun scripts/audit-closing-references.ts --repo owner/name
 *   bun scripts/audit-closing-references.ts --fixture <file.json> --repo owner/name   # offline
 *   bun scripts/audit-closing-references.ts --body-file <body.md> [--base-tree <dir>]   # before `gh pr create`: CRC-A1 and CRC-A2 on the file alone, no network (#5201)
 *
 * ## Why this reads a payload instead of calling the API
 *
 * The reading it needs — `closingIssuesReferences` — is GitHub's own answer to
 * the question the check is about, and the one thing this script must not do
 * is compute its own version of it. Taking the field as input makes that a
 * structural impossibility rather than a convention: there is no code path
 * here that could decide an issue is linked.
 *
 * It also makes the whole check runnable offline against a fixture, which is
 * how `test/audit-closing-references.test.ts` exercises the refusal without a
 * network or a token.
 *
 * ## What it refuses, and what it deliberately does not
 *
 * Eight refusals, in the order the script reaches them (the numbered list below holds all eight). The first three refuse
 * whatever `RUNGATE_REQUIRE_CLOSING_REF` says; the last two only when it is
 * the string `true`, and are an annotation otherwise. The sixth, #4134, and
 * the seventh, #4180, sit between 2 and 3 (the seventh just before the sixth)
 * and also refuse whatever the switch says; they are listed after the five.
 *
 *  1. **An inert reference:** a closing keyword beside an issue number inside
 *     markup the markdown parser does not scan, for an issue GitHub did not
 *     link. The author wrote a closing reference and GitHub recorded none —
 *     the state that left #1157 open after PR #1208 merged.
 *  2. **A commit message that closes an undeclared issue (#1979):** GitHub
 *     acts on a keyword in a commit message wherever it sits, and this
 *     repository squashes with the messages as the body.
 *  3. **An ADR with a plan that still says `status: proposed`** (SC-2820,
 *     ADR-030 decision 1). Merged, its plan is never placed. The template is
 *     not an ADR, and an ADR the pull request deletes is not refused. **Or an
 *     accepted one whose plan disagrees with itself or the specs** (#3149):
 *     `adrPlanAgreementViolations` compares its Criteria quotes, its
 *     Decomposition table and the spec lines under `specs/`. Only an ADR in
 *     the changed-file list is read, so one past a list GitHub cut at 100 is
 *     not.
 *  4. **No issue closed, or one that has not answered the criterion question**
 *     (ADR-013 step 4, #2061). Two pull requests owe none: one whose files are
 *     all session records, and a dependency bump the update bot opened whose
 *     files are all dependency manifests or files the scaffold owns (SC-2827,
 *     ADR-031 decision 3). The bot is read off GitHub's `author` node.
 *  5. **A closed issue naming a criterion this tree leaves unticked**, unless
 *     the description says `does not complete <id>` (#2005). A `chore(release)`
 *     pull request closing such an issue is refused whatever its body says
 *     (RELEASE_CLOSES_CARRIER, #3888): `does not complete` does not excuse it.
 *     The PR title decides that, so a payload with no `title` is UNMEASURED.
 *
 *  6. **A stray closing reference (#4134):** GitHub's linked set holds an
 *     issue other than the one the branch names (`w/<N>-<worker>` gives N),
 *     as when "#4054 closes #4050" in a body closed #4050 beside #4061. The
 *     refusal quotes the body text that linked it. A `w/<N>-<worker>` branch
 *     names N from the name alone; any other shape (#4137) names the numbers in
 *     it that the TRACKER says are open issues (`gh api`, so a date or topic
 *     number is not one unless it is), and a branch naming none is not
 *     checked, which the OK line says. A tracker that cannot be read, and no
 *     `headRefName`, are UNMEASURED.
 *  7. **`Refs #N` or `Part of #N` while GitHub links #N (#4180, #4846):** the body says `Refs #N` (or
 *     `Ref`, any case, outside markup) and the linked set holds #N, as when
 *     "merging must not close #140" beside `Refs #140` closed #140. Refused
 *     whatever the switch says, after the inert reading and before the stray
 *     one (which skips the branch's own issue). It quotes each body phrase
 *     the closing-keyword pattern reads for #N, or names the Development panel.
 *     **`Part of #N` is read the same way (#4846):** "PR 3 closes #N" beside
 *     `Part of #N` closed fleetglass #1624 with a third PR still owed. Same
 *     refusal, same place, and `Part of #N` with #N not linked still passes.
 *  8. **A slice PR that closes its own card (#5261):** the title or body says `part <n> of #N`,
 *     `step <n> of #N`, `slice of #N` or `groups <X> and <Y> of the PLAN at #N` and GitHub links #N as
 *     closed. Refused whatever the switch says; the way out is a slice issue of its own with `Part of #N`,
 *     or `last slice of #N` at a line or sentence start, never negated. A bare `slice <n>` with no `#N`
 *     is not read.
 *
 * And one reading taken just before refusals 4 and 5 are decided (#3193,
 * #3129, ADR-033, ADR-053): a body that does not show the BASE branch's test
 * command with its output gets a warning annotation under
 * `PRE_PR_EVIDENCE_PREFIX`, from `prePrEvidenceViolations`, and never refuses.
 * A body with no `Pre-PR review` section saying what the review found is
 * REFUSED (`prePrEvidenceRefusals`, ADR-053), whatever `RUNGATE_REQUIRE_CLOSING_REF` says, unless
 * the changed-file list is unread and holds only `docs/adr/` paths, which is
 * annotated, or unless the BASE branch's committed rungate config sets
 * `closingReferences.prePrReview` to `"off"` (#5031), which makes that one refusal an
 * annotation naming the key. GOAL-PREDICTED and CRC-A1 never read it. CRC-A1's command comes from
 * that same base read (#5189), in `testCommandDecision`'s order: the committed `dev.testCmd`, then the
 * committed manifest's `scripts.test`, then `bun test`; never the checkout, which a pull request can
 * edit. A base that cannot be read is a CRC-A1 UNMEASURED warning, never the checkout's command. Offline
 * (`--fixture`) the base is `--base-tree <dir>`, or nothing. A run refused before that point, by refusals 1 to 3 or by a
 * reading that could not be taken (an UNMEASURED payload field or spec sweep),
 * prints none.
 *
 * A payload missing a field any of these reads is UNMEASURED and refused.
 *
 * It does NOT refuse a pull request that merely mentions an issue without
 * closing it. Measured at 2026-10-23T15:31Z, 27 of the 50 open issues had a
 * merged pull request referencing them and 26 of those were discussion
 * mentions — `#1204's class`, `#1286 is open about this`. A check that fired
 * on a mention would be wrong 26 times out of 27 on the only corpus
 * available, and a check wrong that often is one people route around.
 *
 * ONE PROPERTY THIS FILE MUST KEEP, asserted by its test: every refusal exits
 * through REFUSE_EXIT, declared exactly once.
 */

import { spawnSync } from "child_process";
import { existsSync, readdirSync, readFileSync } from "fs";
import { join } from "path";
import {
  branchIssueCandidates,
  type ClosedIssue,
  type ClosingCriteria,
  closingCriteria,
  closingRequirement,
  closingRequirementMessage,
  commitClosingMessage,
  commitClosingReferences,
  fencedWarningMessage,
  inertClosingMessage,
  inertClosingReferences,
  isUpdateBotBump,
  linkedIssuesInThisRepo,
  owesNoClosingReference,
  releaseCandidateRefs,
  type ReleaseRefIssue,
  type PullRequestAuthor,
  strayClosingMessage,
  foldedInReferences,
  foldedInRulingProblem,
  strayClosingReferences,
  refsLinkedConflicts,
  refsLinkedMessage,
  sliceClosesParent,
  sliceMessage,
  refsNearMissLine,
  refsNearMisses,
} from "../lib/closing-reference-audit";
import { UPDATE_BOT_LOGIN } from "../lib/github";
import { adrPlanAgreementViolations } from "../lib/adr-plan-agreement";
import { criterionMentionsOutsideForms, outOfFormLine, specFilesIn } from "../lib/board-mirror";
import { adrStatusRefusal, hasPlanTable, matchAdrStatus, proposedWithPlan, unreadablePlanHeader } from "../lib/issue-decomposition";
import { ADR_TEMPLATE_PATH } from "../lib/scaffold/process-files";
import { PRE_PR_EVIDENCE_PREFIX, PRE_PR_REVIEW_SETTING, type PrePrEvidenceInput, prePrEvidenceRefusals, prePrEvidenceViolations, prePrReviewOff } from "../lib/pre-pr-evidence";
import { committedAgentTestCommand, committedTestCommandDecision } from "../lib/test-command";
import { type CommittedFiles, readCommittedConfig } from "../lib/config-loader";

/** The one exit code every refusal travels through. */
export const REFUSE_EXIT = 1;

/** An ADR's path: a markdown file directly under `docs/adr/`. */
const ADR_PATH = /^docs\/adr\/[^/]+\.md$/;

function arg(name: string): string | null {
  const i = process.argv.indexOf(`--${name}`);
  return i !== -1 && i + 1 < process.argv.length ? process.argv[i + 1]! : null;
}

/**
 * A payload that could not be read is UNMEASURED, not a pass.
 *
 * `.claude/rules/config-access.md`'s *Silent Default Substitution*: an
 * unparseable payload and a clean pull request must not produce the same
 * exit, or the check switches itself off the first time the input shape
 * moves.
 */
function refuse(message: string): never {
  console.error(`CLOSING-REFERENCE REFUSED: ${message}`);
  process.exit(REFUSE_EXIT);
}

/**
 * Is `issue` an open issue (not a pull request) in this repository, per the
 * tracker (#4137)? A 404 is a plain no: the number names nothing. Any other
 * failure is UNMEASURED and refuses: a tracker that could not be read is not a
 * branch that names nothing.
 */
function openIssueInTracker(repo: string, issue: number, fail: (message: string) => never): boolean {
  // A timeout leaves `status` null with `error` set: UNMEASURED below, never a hang.
  const r = spawnSync("gh", ["api", `repos/${repo}/issues/${issue}`], { encoding: "utf-8", timeout: 30_000 });
  if (r.status !== 0) {
    const said = `${r.stderr ?? ""}${r.error ? String(r.error) : ""}`.trim();
    // 404 (no such number) and 410 (a deleted issue) both mean the number names nothing.
    if (r.status !== null && /\b(404|410)\b|Not Found|Gone/.test(said)) return false;
    fail(
      `the tracker could not be asked whether #${issue}, a number in the branch name, is an open issue in ` +
        `${repo}, so whether this pull request closes an issue its branch does not name was never read ` +
        `(${said || `exit ${r.status}`}). UNMEASURED, not clean.`,
    );
  }
  let node: { state?: unknown; pull_request?: unknown };
  try {
    node = JSON.parse(String(r.stdout));
  } catch {
    return fail(`the tracker's answer for #${issue} in ${repo} is not JSON. UNMEASURED, not clean.`);
  }
  if (typeof node.state !== "string") {
    return fail(`the tracker's answer for #${issue} in ${repo} carries no state string. UNMEASURED, not clean.`);
  }
  return node.state === "open" && node.pull_request === undefined;
}

/**
 * The state and title of issue `issue` (#4303), or null when the number names no issue or names a
 * pull request. A tracker that could not be read is UNMEASURED and refuses, as for every other input.
 */
function readIssueFromTracker(
  repo: string,
  issue: number,
  fail: (message: string) => never,
): { state: string; title: string } | null {
  const r = spawnSync("gh", ["api", `repos/${repo}/issues/${issue}`], { encoding: "utf-8", timeout: 30_000 });
  if (r.status !== 0) {
    const said = `${r.stderr ?? ""}${r.error ? String(r.error) : ""}`.trim();
    if (r.status !== null && /\b(404|410)\b|Not Found|Gone/.test(said)) return null;
    return fail(
      `the tracker could not be asked what #${issue}, the issue a release candidate's body says it refers to, is in ` +
        `${repo}, so whether this pull request owes a closing reference was never read ` +
        `(${said || `exit ${r.status}`}). UNMEASURED, not clean.`,
    );
  }
  let node: { state?: unknown; title?: unknown; pull_request?: unknown };
  try {
    node = JSON.parse(String(r.stdout));
  } catch {
    return fail(`the tracker's answer for #${issue} in ${repo} is not JSON. UNMEASURED, not clean.`);
  }
  if (typeof node.state !== "string" || typeof node.title !== "string") {
    return fail(`the tracker's answer for #${issue} in ${repo} carries no state or title string. UNMEASURED, not clean.`);
  }
  return node.pull_request === undefined ? { state: node.state, title: node.title } : null;
}

/**
 * The REST body of issue comment `id` (#4242), or null for a 404/410: a ruling
 * that is not there is no ruling. Any other failure is UNMEASURED and refuses.
 */
function readRulingComment(repo: string, id: number, issue: number, fail: (message: string) => never): unknown {
  const r = spawnSync("gh", ["api", `repos/${repo}/issues/comments/${id}`], { encoding: "utf-8", timeout: 30_000 });
  const said = `${r.stderr ?? ""}${r.error ? String(r.error) : ""}`.trim();
  if (r.status !== 0) {
    if (r.status !== null && /\b(404|410)\b|Not Found|Gone/.test(said)) return null;
    return fail(
      `the tracker could not be asked for comment ${id}, the ruling that folds #${issue} into this pull ` +
        `request, so whether it is one was never read (${said || `exit ${r.status}`}). UNMEASURED, not clean.`,
    );
  }
  try {
    return JSON.parse(String(r.stdout));
  } catch {
    return fail(`the tracker's answer for comment ${id} in ${repo} is not JSON. UNMEASURED, not clean.`);
  }
}

/**
 * The BASE branch's committed files, for the one consumer setting this check reads (#5031).
 *
 * Never the checkout: that is the pull request's merge commit, so a config read there is one the
 * pull request can write. Offline (`--fixture`) the tracker is never asked, and the base is the
 * directory `--base-tree` names, or nothing. A file the tracker answers 404 for is absent; any other
 * failure is pushed on `problems` and reads as absent, which keeps CRC-A2 refusing: an unread setting
 * is never a switch-off.
 */
function baseCommittedFiles(
  repo: string,
  baseRef: string | null,
  offline: boolean,
  baseTree: string | null,
  problems: string[],
): CommittedFiles {
  const ref = baseRef ?? "the default branch";
  const show = (rel: string): string | null => {
    if (baseTree !== null) {
      const file = join(baseTree, rel);
      return existsSync(file) ? readFileSync(file, "utf-8") : null;
    }
    if (offline) return null;
    const query = baseRef === null ? "" : `?ref=${encodeURIComponent(baseRef)}`;
    const r = spawnSync(
      "gh",
      ["api", "-H", "Accept: application/vnd.github.raw+json", `repos/${repo}/contents/${rel}${query}`],
      { encoding: "utf-8", timeout: 30_000 },
    );
    if (r.status === 0) return String(r.stdout);
    const said = `${r.stderr ?? ""}${r.error ? String(r.error) : ""}`.trim();
    if (r.status !== null && /\b404\b|Not Found/.test(said)) return null;
    problems.push(`${rel}: ${said || `exit ${r.status}`}`);
    return null;
  };
  return { ref, readable: true, show };
}

async function readPayload(): Promise<string> {
  const fixture = arg("fixture");
  if (fixture) return readFileSync(fixture, "utf-8");
  if (process.stdin.isTTY) {
    refuse("no payload on stdin and no --fixture. See the usage at the top of this file.");
  }
  return await new Response(process.stdin as unknown as ReadableStream).text();
}

/** What `readPrePrEvidence` reads: one body and what the readings around it came to (#5201). */
interface PrePrEvidenceSource {
  readonly body: string;
  readonly changedPaths: readonly string[];
  readonly author: PullRequestAuthor | null;
  readonly filesTotal: number | null;
  readonly closedIssues: readonly { readonly number: number; readonly body: string | null }[];
  /** The BASE branch's committed files; the problems it met go on the list it is given. */
  readonly baseFiles: (problems: string[]) => CommittedFiles;
  readonly evidenceWarning: (message: string) => void;
}

/**
 * The one place CRC-A1's command and CRC-A2's switch are read from the base branch, for the pull request
 * check and for `--body-file` (#5201): two readers of one rule would be two deciders.
 */
function readPrePrEvidence(source: PrePrEvidenceSource): PrePrEvidenceInput {
  const { body, changedPaths, author, filesTotal, closedIssues, baseFiles, evidenceWarning } = source;
  let testCommand: string | null = null;
  let agentTestCommand: string | null = null;
  const commandProblems: string[] = [];
  const commandFiles = baseFiles(commandProblems);
  const committed = committedTestCommandDecision(commandFiles);
  if (committed.status === "unreadable") {
    evidenceWarning(
      `${PRE_PR_EVIDENCE_PREFIX} UNMEASURED: CRC-A1's test command could not be read from the base branch's ` +
        `committed config (${committed.why}), so whether this body shows its output was never read.`,
    );
  } else if (commandProblems.length > 0) {
    evidenceWarning(
      `${PRE_PR_EVIDENCE_PREFIX} UNMEASURED: CRC-A1's test command could not be fetched from the base branch ` +
        `(${commandProblems.join("; ")}), so whether this body shows its output was never read.`,
    );
  } else {
    testCommand = committed.decision.command;
    agentTestCommand = committedAgentTestCommand(commandFiles);
  }
  // #5031: whether CRC-A2 refuses is the consumer's setting in the BASE branch's committed config. Read
  // once, and only if the body is missing its review section (the rule asks), so a clean body costs no read.
  let prePrReviewRefuses: boolean | null = null;
  const readPrePrReviewRefuses = (): boolean => {
    if (prePrReviewRefuses !== null) return prePrReviewRefuses;
    const problems: string[] = [];
    const files = baseFiles(problems);
    const reading = readCommittedConfig(files);
    let refuses = true;
    if (reading.status === "unreadable") {
      evidenceWarning(
        `${PRE_PR_EVIDENCE_PREFIX} UNMEASURED: the base branch's rungate config could not be read (${reading.why}), ` +
          `so \`${PRE_PR_REVIEW_SETTING}\` was not read and CRC-A2 stays a refusal.`,
      );
    } else if (problems.length > 0) {
      evidenceWarning(
        `${PRE_PR_EVIDENCE_PREFIX} UNMEASURED: the base branch's rungate config could not be fetched ` +
          `(${problems.join("; ")}), so \`${PRE_PR_REVIEW_SETTING}\` was not read and CRC-A2 stays a refusal.`,
      );
    } else if (reading.status === "resolved") {
      refuses = !prePrReviewOff(reading.config);
    }
    prePrReviewRefuses = refuses;
    return refuses;
  };
  const evidence = {
    body,
    changedPaths,
    author,
    testCommand,
    agentTestCommand,
    filesTotal,
    closedIssues,
    prePrReviewRefuses: readPrePrReviewRefuses,
  };
  return evidence;
}

/**
 * The base branch's committed files for `--body-file` (#5201), read with no network: `--base-tree <dir>`,
 * or `origin/main` as this checkout holds it (`git show`, never `ls-remote` or `gh`). A checkout that
 * does not hold `origin/main` is unreadable, and CRC-A1 then says UNMEASURED as it does in CI.
 */
function localBaseFiles(problems: string[]): CommittedFiles {
  // `--base-tree <dir>` and `--base-tree=<dir>` both name it; a flag with no value, an empty one, or a directory that
  // is missing or empty is unreadable, never a base whose every file is absent (that read CRC-A1 as the default `bun test`).
  const given = process.argv.filter(a => a === "--base-tree" || a.startsWith("--base-tree="));
  if (given.length > 0) {
    const flag = given[0]!;
    const baseTree = flag === "--base-tree" ? (arg("base-tree") ?? "") : flag.slice("--base-tree=".length);
    const why = baseTree === "" || baseTree.startsWith("--")
      ? "--base-tree names no directory"
      : !existsSync(baseTree) || readdirSync(baseTree).length === 0 ? `--base-tree ${baseTree} is missing or empty` : null;
    if (why !== null) return { ref: "--base-tree", readable: false, show: () => null, unreadableWhy: why };
    return baseCommittedFiles("", null, true, baseTree, problems);
  }
  const ref = "origin/main";
  const held = spawnSync("git", ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], { encoding: "utf-8", timeout: 30_000 });
  if (held.status !== 0) {
    return { ref, readable: false, show: () => null, unreadableWhy: `this checkout holds no ${ref}; run \`git fetch origin\`` };
  }
  const show = (rel: string): string | null => {
    const r = spawnSync("git", ["show", `${ref}:${rel}`], { encoding: "utf-8", timeout: 30_000 });
    if (r.status === 0) return String(r.stdout);
    // A path the revision lacks is absent; any other failure (a timeout, a broken repo) is a problem, never an absent file.
    const said = `${r.stderr ?? ""}${r.error ? String(r.error) : ""}`.trim();
    if (r.status !== null && /does not exist|exists on disk, but not in/.test(said)) return null;
    problems.push(`${rel}: ${said || `exit ${r.status}`}`);
    return null;
  };
  return { ref, readable: true, show };
}

/**
 * `--body-file <file>` (#5201): the pre-PR readings, on a body file alone, before `gh pr create`. It runs
 * `prePrEvidenceRefusals` and `prePrEvidenceViolations`, the functions CI runs, over the file, with the
 * base branch's command read locally. It fails on every annotation too (CI refuses only CRC-A2's), so a
 * worker fixes CRC-A1 here and not after the pull request is red. It has no changed-file list, so it
 * assumes the pull request changes code, the case where both parts are owed (an ADR-only body CI exempts fails here). The
 * base is the local `origin/main`, which may be stale: fetch it first. An unreadable base fails, where CI annotates.
 */
function checkBodyFile(file: string): never {
  let body: string;
  try {
    body = readFileSync(file, "utf-8");
  } catch (e) {
    return refuse(`the body file ${file} could not be read (${(e as Error).message}). UNMEASURED, not clean.`);
  }
  const unmeasured: string[] = [];
  const evidence = readPrePrEvidence({
    body,
    changedPaths: ["<changed files not read>"],
    author: null,
    filesTotal: 1,
    closedIssues: [],
    baseFiles: problems => localBaseFiles(problems),
    evidenceWarning: message => unmeasured.push(message),
  });
  const refusals = prePrEvidenceRefusals(evidence);
  const violations = prePrEvidenceViolations(evidence);
  // Unlike CI, where an unread base is an annotation, an unread base here fails: the file passed no reading it could not take.
  if (unmeasured.length > 0) {
    for (const m of unmeasured) console.error(m);
    return refuse(`body file ${file}: the base branch's test command could not be read, so CRC-A1 was never checked. UNMEASURED, not clean. Run \`git fetch origin\`, or pass --base-tree <dir>.`);
  }
  if (violations.length > 0) {
    for (const v of violations) console.error(`${refusals.includes(v) ? "REFUSED in CI" : "annotated in CI"}: ${v}`);
    refuse(`body file ${file}: ${violations.length} pre-PR reading(s) failed, above. Fix the body and run this again before \`gh pr create\`.`);
  }
  console.log(
    `closing references body file OK: ${file} shows CRC-A1 and CRC-A2. Not run: the checks that need GitHub's ` +
      `closingIssuesReferences (the closing keyword, criterion ticks, strays) and GOAL-PREDICTED; the changed files were assumed to be code.`,
  );
  process.exit(0);
}

async function main(): Promise<void> {
  const bodyFile = arg("body-file");
  if (process.argv.includes("--body-file") && bodyFile === null) refuse("--body-file names no file. UNMEASURED, not clean.");
  if (bodyFile !== null) checkBodyFile(bodyFile);
  const raw = (await readPayload()).trim();
  if (!raw) refuse("the payload is empty, so no reading was taken. This is UNMEASURED, not a clean pull request.");

  let pr: { number?: number; title?: string; body?: string; baseRefName?: unknown; files?: unknown; closingIssuesReferences?: unknown };
  try {
    pr = JSON.parse(raw);
  } catch (e) {
    refuse(`the payload is not JSON (${(e as Error).message}). UNMEASURED, not clean.`);
  }

  // An absent key and an empty list are different facts, and only one of them
  // is a reading — #530's shape. A payload fetched without the field would
  // otherwise look exactly like a pull request that closes nothing.
  if (!("closingIssuesReferences" in pr) || !Array.isArray(pr.closingIssuesReferences)) {
    refuse(
      "the payload carries no closingIssuesReferences array, so the field this check " +
        "compares against was never fetched. Add it to the --json list. UNMEASURED, not clean.",
    );
  }
  if (typeof pr.body !== "string") {
    refuse("the payload carries no body string. Add `body` to the --json list. UNMEASURED, not clean.");
  }
  // ADR-013, SC-2737. Same shape as the two readings above, for the same
  // reason: a payload fetched without the changed files would look exactly
  // like a pull request that touches nothing, and "all session-record files"
  // is the one exemption this check grants. Absent is NOT READ, and NOT READ
  // is not a pass.
  if (!Array.isArray(pr.files)) {
    refuse(
      "the payload carries no files array, so whether this pull request changes only " +
        "session-record files was never read. Add `files` to the query. UNMEASURED, not clean.",
    );
  }
  const changedPaths = (pr.files as unknown[]).map(f =>
    f !== null && typeof f === "object" && typeof (f as { path?: unknown }).path === "string"
      ? (f as { path: string }).path
      : "",
  );
  if (changedPaths.includes("")) {
    refuse("a changed file in the payload carries no path string. UNMEASURED, not clean.");
  }

  const prNumber = typeof pr.number === "number" ? pr.number : 0;
  const linked = pr.closingIssuesReferences as unknown[];
  // The linked set is read for its ISSUE NUMBERS, not for its length.
  //
  // This used to return early whenever `linked.length > 0`, and that let the
  // defect through one issue over: a pull request that correctly links #A and
  // also carries a backticked `Fixes #B` passed clean, #B never closed, and
  // #B is then an open issue with a merged pull request — the exact symptom
  // this script exists to find. The contradiction the docblock describes is
  // not "GitHub recorded nothing", it is "the author wrote a closing
  // reference GitHub did not record", and a non-empty linked set does not
  // make that false for a DIFFERENT issue.
  //
  // An entry whose number is unreadable contributes nothing to this set,
  // which is the safe direction: it can only cause an inert reference to be
  // reported, never suppressed.
  // SCOPED TO THIS REPOSITORY — ai-review round 2 of #1978. A bare `number`
  // is not an identity: `Fixes other-org/other-repo#9` is documented GitHub
  // syntax and lands a node numbered 9 here. Counting it let a pull request
  // satisfy its own closing requirement with somebody else's issue.
  const repoNameWithOwner = arg("repo");
  if (repoNameWithOwner === null || !repoNameWithOwner.includes("/")) {
    refuse(
      "no --repo owner/name was given, so a closing reference cannot be told from a " +
        "cross-repository one. Pass --repo \"$GITHUB_REPOSITORY\". UNMEASURED, not clean.",
    );
  }
  const linkedIssues = linkedIssuesInThisRepo(linked, repoNameWithOwner);

  // An inert keyword naming an issue that IS linked is harmless — the issue
  // closes on the live reference regardless, so firing on it would be the
  // false positive the docblock refuses to ship. Only the unlinked ones are
  // the contradiction.
  const inert = inertClosingReferences(pr.body).filter(r => !linkedIssues.has(r.issue));

  // THE INERT READING IS REPORTED FIRST, and ai-review round 1 of #1978 was
  // right to insist on it. My first cut ran #1950's check ahead of this one,
  // and because `refuse` exits the process the two did not compose — they
  // shadowed. A pull request on branch `rg/1717-fix` with a backticked
  // `Fixes #1717` in its body hit the new check, never reached this one, and
  // was told to ADD a reference that was already written four characters
  // away. The actionable finding is always the more specific one: "you wrote
  // it and GitHub cannot see it" beats "you wrote nothing".
  //
  // Composition rather than ordering-by-preference: the step-4 check below
  // (SC-2737, which replaced #1950's) asks whether a reference is OWED and
  // this one asks whether a written
  // reference LANDED, so when both could speak the written one is the
  // better remedy and the other is reported by the next run if it survives.
  //
  // #4371: a keyword inside a FENCED block, in a pull request that already links
  // an issue in this repository, is quoted output (fleetglass PR #783 pasted a
  // test log holding `Fixes #42` beside a live `Fixes #630`). That warns. A code
  // span still refuses, as does a fenced keyword when nothing is linked.
  const warnOnly = linkedIssues.size > 0 ? inert.filter(r => r.reason === "fenced-block") : [];
  const refusing = inert.filter(r => !warnOnly.includes(r));
  if (refusing.length > 0) refuse(inertClosingMessage(refusing, prNumber, linkedIssues, linked.length));
  if (warnOnly.length > 0) {
    console.log(
      `::warning title=Closing keyword in a fenced block::${fencedWarningMessage(warnOnly, prNumber, linkedIssues).replace(/\n/g, "%0A")}`,
    );
  }

  // A list GitHub cut short is not a list of every issue this closes. The
  // workflow passes the total beside the nodes; when it exceeds them, an
  // issue that names no criterion could sit in the part never fetched.
  // Absent is NOT READ, like every field above (AI review of #2003): a total
  // the workflow stopped sending would otherwise turn this guard off silently.
  const total = (pr as { closingIssuesTotal?: unknown }).closingIssuesTotal;
  if (typeof total !== "number") {
    refuse(
      "the payload carries no closingIssuesTotal number, so whether the closed-issue list was " +
        "cut short was never read. Add `totalCount` to the query. UNMEASURED, not clean.",
    );
  }
  if (total > linked.length) {
    refuse(
      `this pull request closes ${total} issue(s) and only ${linked.length} were fetched, so ` +
        `whether every one names a criterion was never read. UNMEASURED, not clean.`,
    );
  }

  // #1979: the commit messages the merge will carry. GitHub acts on a closing
  // keyword in a commit message wherever it sits, backticks included, and this
  // repository squashes with the messages as the body. Refused whatever the
  // switch says, like the inert reading above: it closes live work.
  //
  // Absent is NOT READ and a cut list is UNMEASURED, like every field above:
  // the issue a missing commit would close is exactly the one nobody sees.
  const rawCommits = (pr as { commits?: unknown }).commits;
  const commitsTotal = (pr as { commitsTotal?: unknown }).commitsTotal;
  if (!Array.isArray(rawCommits) || typeof commitsTotal !== "number") {
    refuse(
      "the payload carries no commits array with a commitsTotal, so whether a commit message " +
        "closes an issue this pull request does not declare was never read. Add `commits` to " +
        "the query. UNMEASURED, not clean.",
    );
  }
  if (commitsTotal > rawCommits.length) {
    refuse(
      `this pull request has ${commitsTotal} commit(s) and only ${rawCommits.length} were ` +
        `fetched, so a closing keyword in the rest was never read. UNMEASURED, not clean.`,
    );
  }
  const commits = rawCommits.map(c => {
    const node = c as { sha?: unknown; message?: unknown } | null;
    if (typeof node?.sha !== "string" || typeof node?.message !== "string") {
      refuse("a commit in the payload carries no sha or message string. UNMEASURED, not clean.");
    }
    return { sha: node.sha, message: node.message };
  });
  const undeclared = commitClosingReferences(commits, repoNameWithOwner).filter(r => !linkedIssues.has(r.issue));
  if (undeclared.length > 0) refuse(commitClosingMessage(undeclared, prNumber));

  // #4180, #4846: the body says `Refs #N` or `Part of #N` and GitHub's linked set holds #N, so the
  // merge closes what the body says it leaves open. After the inert reading
  // (the more specific finding) and before the stray one, which skips the
  // branch's own issue. Refused whatever the switch says: it closes live work.
  const refsLinked = refsLinkedConflicts(linkedIssues, pr.body, repoNameWithOwner);
  if (refsLinked.length > 0) refuse(refsLinkedMessage(refsLinked, prNumber));

  // #5261: the title or body calls this pull request a slice, part or step of an issue the merge closes.
  // `Part of #N` with a slice issue of its own, or `last slice of #N`, is the way out. Refused whatever
  // the switch says: it closes a card with work left.
  const slicing = sliceClosesParent(linkedIssues, typeof pr.title === "string" ? pr.title : null, pr.body, repoNameWithOwner);
  if (slicing.length > 0) refuse(sliceMessage(slicing, prNumber));

  // #4134: the issue the branch names is the one this pull request may close.
  // GitHub's linked set is compared with it; the body is read only to quote
  // what linked a stray. Refused whatever the switch says: it closes live work.
  // A branch naming no issue (release, update bot, ADR) is not checked, and the
  // OK line says so. Absent `headRefName` is NOT READ, like every field above.
  const headRefName = (pr as { headRefName?: unknown }).headRefName;
  if (typeof headRefName !== "string" || headRefName === "") {
    refuse(
      "the payload carries no headRefName string, so whether this pull request closes an issue its " +
        "branch does not name was never read. Add `headRefName` to the query (re-scaffold the " +
        "workflow). UNMEASURED, not clean.",
    );
  }
  // #4134, ruled at round 5 (rule 5): a worker branch `w/<N>-<worker>`, the
  // dispatcher's own form, certainly names issue N, from the name alone.
  // #4137: any other shape (`rg/<N>-x`, a topic number, two issues) cannot be
  // decided from the name, since a date, a topic and an issue number look
  // alike, so the tracker decides: a number in the branch names an issue when
  // that issue exists, is open and is not a pull request. A branch naming no
  // such issue is read exactly as on main.
  const workerMatch = /^w\/(\d{1,6})-/.exec(headRefName);
  let branchIssues: number[] = workerMatch ? [Number(workerMatch[1])] : [];
  // Nothing linked, nothing to refuse, so the tracker is not asked.
  if (!workerMatch && linkedIssues.size > 0) {
    branchIssues = branchIssueCandidates(headRefName).filter(n => openIssueInTracker(repoNameWithOwner, n, refuse));
  }
  if (branchIssues.length > 0) {
    // #4242: a stray the body ties to a ruling that folded its work in is not
    // refused, when the ruling is read and is one. Each stray is judged alone.
    const folds = foldedInReferences(pr.body, repoNameWithOwner);
    const whyNot: string[] = [];
    const strays = strayClosingReferences(linkedIssues, branchIssues, pr.body, repoNameWithOwner).filter(s => {
      const fold = folds.get(s.issue);
      if (!fold) return true;
      const comment = readRulingComment(repoNameWithOwner, fold.commentId, s.issue, refuse);
      const problem = comment === null ? "the comment does not exist" : foldedInRulingProblem(comment, fold, branchIssues, prNumber);
      if (problem !== null) whyNot.push(`  #${s.issue}: the fold-in ${fold.url} was not accepted: ${problem}.`);
      return problem !== null;
    });
    if (strays.length > 0) {
      refuse(`${strayClosingMessage(strays, prNumber, branchIssues, headRefName)}${whyNot.length > 0 ? `\n\n${whyNot.join("\n")}` : ""}`);
    }
  }

  // SC-2820, ADR-030 decision 1: an ADR with a plan that still says
  // `proposed` cannot be merged, so the owner's merge is never the step that
  // accepts a plan, and neither is a bot's. Refused whatever the switch says,
  // like the two readings above.
  //
  // Read from the checkout, which is the pull request's merge commit. A file
  // GitHub says was deleted is not read; one it says is there and the
  // checkout lacks is a checkout that is not this pull request's.
  const changedAdrs = new Set<string>();
  for (const file of pr.files as Array<{ path: string; changeType?: unknown }>) {
    // The template too: a changed file the checkout lacks is a checkout that is
    // not this pull request's, whatever the file is. Whether it can be refused
    // is decided once, by the candidate list below.
    if (!ADR_PATH.test(file.path) || file.changeType === "DELETED") continue;
    if (!existsSync(join(process.cwd(), file.path))) {
      refuse(
        `${file.path} is changed by this pull request and is not in the checkout at ${process.cwd()}, so ` +
          `whether it is a proposed ADR with a plan was never read. UNMEASURED, not clean.`,
      );
    }
    changedAdrs.add(file.path);
  }
  // Only an ADR in the checkout that is proposed with a plan, or whose status
  // no reader knows (#2955), can be refused, so those are read first, and the
  // file list is asked only about them (review of #2945: a pull request of
  // 101 files with no such ADR was held up).
  const adrDir = join(process.cwd(), "docs", "adr");
  const unreadStatus = new Map<string, string>();
  const candidates = (existsSync(adrDir) ? readdirSync(adrDir) : [])
    .map(name => `docs/adr/${name}`)
    .filter(p => ADR_PATH.test(p) && p !== ADR_TEMPLATE_PATH)
    .filter(p => {
      const text = readFileSync(join(process.cwd(), p), "utf-8");
      const why = adrStatusRefusal(text);
      if (why !== null) unreadStatus.set(p, why);
      return why !== null || proposedWithPlan(text);
    })
    .sort();
  const unknown = candidates.filter(p => changedAdrs.has(p) && unreadStatus.has(p));
  if (unknown.length > 0) {
    refuse(
      `PR #${prNumber} changes ` +
        unknown.map(p => `\`${p}\`, which ${unreadStatus.get(p)}`).join("; and ") +
        `. Write one of the known statuses in its frontmatter.`,
    );
  }
  const proposed = candidates.filter(p => changedAdrs.has(p) && !unreadStatus.has(p));
  // GitHub's file list is cut at 100. A candidate outside a list that was cut,
  // or whose total was never sent, may be one this pull request changes:
  // UNMEASURED, as for issues and commits.
  const filesTotal = (pr as { filesTotal?: unknown }).filesTotal;
  // A hidden file may be ANY ADR a later check reads, not only a candidate: an accepted ADR whose
  // plan table the parser cannot read is refused below (#3813, #3827) just as a proposed one is.
  // So every proposed or accepted ADR, and every one whose status no reader knows, outside a cut
  // list is one this pull request may change unread.
  const unread = (existsSync(adrDir) ? readdirSync(adrDir) : [])
    .map(name => `docs/adr/${name}`)
    .filter(p => ADR_PATH.test(p) && p !== ADR_TEMPLATE_PATH && !changedAdrs.has(p))
    .filter(p => {
      const text = readFileSync(join(process.cwd(), p), "utf-8");
      return adrStatusRefusal(text) !== null || matchAdrStatus(text, { status: s => s === "proposed" || s === "accepted", unmeasured: () => false });
    })
    .sort();
  if (proposed.length === 0 && unread.length > 0 && (typeof filesTotal !== "number" || filesTotal > changedPaths.length)) {
    refuse(
      (typeof filesTotal !== "number"
        ? "the payload carries no filesTotal number, so whether the changed-file list was cut short was never read"
        : `this pull request changes ${filesTotal} file(s) and only ${changedPaths.length} were fetched`) +
        `, so whether it changes ${unread.map(p => `\`${p}\``).join(", ")}, an ADR whose status is \`proposed\` or \`accepted\`, or one no reader knows, was never read. UNMEASURED, not clean.`,
    );
  }
  if (proposed.length > 0) {
    refuse(
      `PR #${prNumber} changes ${proposed.map(p => `\`${p}\``).join(", ")}, an ADR that carries a Decomposition ` +
        `table and still says \`status: proposed\`. Merged like that, its plan is never placed: ` +
        `adr-accepted.yml places a plan only when the status becomes accepted. Once the owner agrees, ` +
        `set \`status: accepted\` in this pull request, and the owner merges it (ADR-030 decision 1). ` +
        `Any other status is not refused.`,
    );
  }

  // The ADRs this pull request changes, read once for the two plan checks below. The payload's
  // `files` is every page of GitHub's list, not its first 100: the workflow query pages it with
  // `gh api --paginate` (#3876, merged by #3877, in .github/workflows/closing-references.yml), so
  // no changed ADR is hidden past a cut. This reader takes the payload's list as given.
  const adrSetRead = [...changedAdrs].filter(p => p !== ADR_TEMPLATE_PATH).sort().map(path => ({ path, text: readFileSync(join(process.cwd(), path), "utf-8") }));
  const adrSetWhy = "";

  // #3813, #3827: a proposed or accepted ADR carrying a table under a Decomposition heading,
  // or a plan-shaped one anywhere, that the parser does not read (fleetglass#2 and #4:
  // `| Criterion | Slice | Files |`) skips both plan checks as "no plan", merges, and has its
  // plan never placed. Refused by name, with the header the parser needs. Any other status is
  // not read.
  const unreadablePlans = adrSetRead
    .filter(a => matchAdrStatus(a.text, { status: s => s === "proposed" || s === "accepted", unmeasured: () => false }))
    .map(a => ({ path: a.path, header: unreadablePlanHeader(a.text) }))
    .filter((a): a is { path: string; header: string } => a.header !== null);
  if (unreadablePlans.length > 0) {
    refuse(
      `PR #${prNumber}: ${adrSetWhy}` +
        unreadablePlans.map(a => `\`${a.path}\` has a table the parser does not read, \`${a.header}\``).join("; and ") +
        `: no table the parser reads, so both plan checks would skip it and its plan is never placed. ` +
        `The header \`plan-issues --decompose\` reads is \`| Criterion | Outcome | Files | Milestone | Blocked by |\` (#3813).`,
    );
  }

  // #3149: an accepted ADR's plan agrees with the criteria it quotes and with
  // the spec lines they come from. A proposed one is refused above, and a
  // superseded, deprecated or rejected plan is never placed, so neither is
  // read. Refused whatever the switch says, like the refusal above: merged,
  // the plan places rows its own text contradicts.
  const accepted = adrSetRead
    .filter(a => hasPlanTable(a.text) && matchAdrStatus(a.text, { status: s => s === "accepted", unmeasured: () => false }));
  if (accepted.length > 0) {
    const listed = specFilesIn(process.cwd());
    if (listed.reading === "UNMEASURED") {
      refuse(
        `PR #${prNumber}: ${adrSetWhy}${accepted.map(a => `\`${a.path}\``).join(", ")}, an accepted ADR with a plan, and ` +
          `the specs its criteria live in could not be listed (${listed.reasons.join("; ")}), so whether its ` +
          `plan agrees with them was never read. UNMEASURED, not clean.`,
      );
    }
    const specs = listed.paths.map(p => ({ path: p, text: readFileSync(join(process.cwd(), p), "utf-8") }));
    const disagree = accepted
      .map(a => ({ path: a.path, violations: adrPlanAgreementViolations(a.text, specs) }))
      .filter(a => a.violations.length > 0);
    if (disagree.length > 0) {
      refuse(
        `PR #${prNumber} changes an accepted ADR whose plan does not agree with itself or with the specs. ` +
          disagree.map(a => `\`${a.path}\`: ${a.violations.join("; ")}.`).join(" ") +
          ` Correct the ADR so its Criteria quotes, its Decomposition table and the spec lines agree (#3149).`,
      );
    }
  }

  // The body of every issue this pull request closes HERE, read off the same
  // nodes `closingIssuesReferences` returned. The workflow asks GitHub for the
  // body on each node, so no second query decides which issues are linked.
  //
  // Each NODE is asked whether it belongs here, through the same decider as
  // the set above — never its bare number. AI review of #2003: `Fixes #9` and
  // `Fixes other-org/other-repo#9` share a number, and a number-only test let
  // the other repository's body stand in for this one's.
  //
  // The TITLE too (#2061): `criterionAnswer` reads title and body, so a
  // declaration written in the title answers the question for the label and
  // the board, and a node fetched without one was never fully read.
  const issues = new Map<number, ClosedIssue>();
  for (const node of linked) {
    const n = node as { number?: unknown; title?: unknown; body?: unknown } | null;
    if (n === null || typeof n !== "object" || typeof n.number !== "number") continue;
    if (linkedIssuesInThisRepo([n], repoNameWithOwner).size === 0) continue;
    if (typeof n.body !== "string") {
      refuse(
        `issue #${n.number} is closed by this pull request but its node carries no body, so ` +
          `whether it names a criterion was never read. Add \`body\` to the closingIssuesReferences ` +
          `query. UNMEASURED, not clean.`,
      );
    }
    if (typeof n.title !== "string") {
      refuse(
        `issue #${n.number} is closed by this pull request but its node carries no title, so ` +
          `whether it names a criterion was never fully read. Add \`title\` to the ` +
          `closingIssuesReferences query. UNMEASURED, not clean.`,
      );
    }
    issues.set(n.number, { title: n.title, body: n.body });
  }

  // SC-2827 (ADR-031 decision 3): who opened the pull request, from GitHub's
  // own `author` node, never a title, label or branch, which whoever opens a
  // pull request writes. Absent is NOT READ, like every field above; `null`
  // is a reading (a deleted account), and it is not the update bot.
  if (!("author" in pr)) {
    refuse(
      "the payload carries no author, so whether the update bot opened this pull request was " +
        "never read. Add `author { login __typename }` to the query. UNMEASURED, not clean.",
    );
  }
  const rawAuthor = (pr as { author?: unknown }).author;
  let author: PullRequestAuthor | null = null;
  if (rawAuthor !== null) {
    const a = rawAuthor as { login?: unknown; __typename?: unknown } | undefined;
    if (typeof a !== "object" || typeof a.login !== "string" || typeof a.__typename !== "string") {
      refuse("the payload's author carries no login and __typename strings. UNMEASURED, not clean.");
    }
    author = { login: a.login, __typename: a.__typename };
  }
  // Review of #3162: the bot's exemption is a claim about EVERY changed file,
  // so a list GitHub cut at 100, or one whose total was never sent, cannot
  // grant it. UNMEASURED, as for the issues and the commits above.
  if (isUpdateBotBump(changedPaths, author) && (typeof filesTotal !== "number" || filesTotal > changedPaths.length)) {
    refuse(
      `PR #${prNumber} is the update bot's (${UPDATE_BOT_LOGIN}) and ` +
        (typeof filesTotal !== "number"
          ? "the payload carries no filesTotal number"
          : `changes ${filesTotal} file(s), and only ${changedPaths.length} were fetched`) +
        `, so whether every file it changes is a dependency manifest or a file the scaffold owns ` +
        `was never read. UNMEASURED, not clean.`,
    );
  }

  // The ids a criterion can be named by come from the checkout's specs/ — the
  // pull request's merge commit, so a criterion it adds counts. Taken only
  // when an issue's answer depends on it: a pull request that owes no
  // closing reference owes no criterion either.
  //
  // The same read says which criteria are still unticked (#2005), so a tick
  // this pull request makes is seen and one it forgot is caught here, before
  // the merge, rather than as a short criterion-coverage on main.
  let criteria: ClosingCriteria = { ids: [], unticked: [] };
  if (!owesNoClosingReference(changedPaths, author) && issues.size > 0) {
    const read = closingCriteria(process.cwd());
    if (read === null) {
      refuse(
        `the spec sweep of ${process.cwd()}/specs could not be taken, so no closed issue's ` +
          `criteria can be read. UNMEASURED, not an issue that names none.`,
      );
    }
    criteria = read;
  }

  // ADR-033 decisions 1 to 3 (#3193, #3129): the body shows the base branch's
  // test command with its output, and a `Pre-PR review` section. The test
  // output is annotated only (decision 2); the missing review section refuses
  // (ADR-053). A config that cannot be read is reported UNMEASURED by name, not
  // thrown, which would turn this required check red, and the review section is still read.
  const evidenceWarning = (message: string) =>
    console.log(`::warning title=Pre-PR evidence (not enforced)::${message.replace(/\n/g, "%0A")}`);
  // #5189: CRC-A1's command comes from the BASE branch's committed files, never the checkout, which
  // is the pull request's merge commit: a command read there is one the pull request can rewrite.
  const baseFiles = (problems: string[]): CommittedFiles =>
    baseCommittedFiles(
      repoNameWithOwner,
      typeof pr.baseRefName === "string" && pr.baseRefName !== "" ? pr.baseRefName : null,
      arg("fixture") !== null,
      arg("base-tree"),
      problems,
    );
  const filesCounted = typeof filesTotal === "number" ? filesTotal : null;
  // #4940: the bodies of the issues closed here, so a `Source: goal` card's PR must carry a `Predicted:` line.
  const closedIssues = [...issues].map(([number, issue]) => ({ number, body: issue.body }));
  const evidence = readPrePrEvidence({
    body: pr.body,
    changedPaths,
    author,
    filesTotal: filesCounted,
    closedIssues,
    baseFiles,
    evidenceWarning,
  });
  // ADR-053: a missing review section is refused, whatever RUNGATE_REQUIRE_CLOSING_REF says (it comes before refusals 4 and 5, so an author may meet the next refusal after fixing it); every other violation except GOAL-PREDICTED (#4940)
  // stays an annotation, and a refused one is not also printed as "not enforced".
  const refusals = prePrEvidenceRefusals(evidence);
  for (const v of prePrEvidenceViolations(evidence)) {
    if (!refusals.includes(v)) evidenceWarning(v);
  }
  if (refusals.length > 0) refuse(`PR #${prNumber}: ${refusals.join(" ")}`);

  const runId = process.env.GITHUB_RUN_ID;
  const rerun = `gh run rerun ${runId ? runId : "<run-id>"} --repo ${repoNameWithOwner}`;
  // #3888. An absent title would read as "not a release" and skip
  // RELEASE_CLOSES_CARRIER with nothing said: absent is NOT READ, and NOT READ
  // is not a pass, as for every other field above.
  if (typeof pr.title !== "string") {
    refuse(
      "the payload carries no title string, so whether this is a release pull request was never read. " +
        "Add `title` to the query (re-scaffold the workflow). UNMEASURED, not clean.",
    );
  }
  // #4303: a release candidate's PR closes nothing and says `Refs #N`; the tracker is asked what #N is,
  // and only when the PR closes no issue (otherwise the ordinary rule decides and nothing is read).
  const releaseRefs: ReleaseRefIssue[] =
    issues.size === 0 && !owesNoClosingReference(changedPaths, author)
      ? releaseCandidateRefs(pr.title as string, pr.body, repoNameWithOwner).flatMap(n => {
          const node = readIssueFromTracker(repoNameWithOwner, n, refuse);
          return node === null ? [] : [{ issue: n, ...node }];
        })
      : [];
  // #4902: a line that looks like a reference but is outside the fixed forms is named, never decided on.
  for (const m of refsNearMisses(linkedIssues, pr.body, repoNameWithOwner)) {
    console.log(`::notice title=Out-of-form reference (not read)::${refsNearMissLine(prNumber, m)}`);
  }
  for (const [n, issue] of issues) {
    for (const m of criterionMentionsOutsideForms(issue, criteria.ids)) {
      console.log(`::notice title=Out-of-form criterion (not read)::${outOfFormLine(n, m)}`);
    }
  }
  const failure = closingRequirement(
    changedPaths,
    author,
    issues,
    criteria,
    pr.body,
    linked.length,
    repoNameWithOwner,
    rerun,
    pr.title as string,
    releaseRefs,
  );
  if (failure !== null) {
    const message = closingRequirementMessage(failure, prNumber);
    // Read EXACTLY as `RUNGATE_REQUIRE_AI_REVIEW` is: the string `true` and
    // no other value turns the refusal on (`.claude/rules/config-access.md`).
    if (process.env.RUNGATE_REQUIRE_CLOSING_REF === "true") refuse(message);
    // Off, the reading is still reported, as an annotation rather than as a
    // silent pass. Newlines are encoded so the annotation keeps all of it.
    console.log(`::warning title=Closing reference (not enforced)::${message.replace(/\n/g, "%0A")}`);
    console.log(
      `closing references NOT ENFORCED: PR #${prNumber} fails ADR-013 step 4, and ` +
        `RUNGATE_REQUIRE_CLOSING_REF is not "true".`,
    );
    return;
  }

  if (isUpdateBotBump(changedPaths, author)) {
    console.log(
      `closing references OK: PR #${prNumber} is a dependency bump ${UPDATE_BOT_LOGIN} opened, and every ` +
        `file it changes is a dependency manifest or a file the scaffold owns, so it owes no closing ` +
        `reference (SC-2827, ADR-031).`,
    );
    return;
  }

  // Counts what was CREDITED, not what was returned — a summary saying
  // "links 1 issue" for a cross-repository node would describe the check as
  // doing the thing round 2 found it was not doing.
  const links =
    linkedIssues.size > 0 ? `links ${linkedIssues.size} issue(s)` : "links none and claims none";
  const strayNote =
    branchIssues.length === 0
      ? ` Its branch names no open issue (not w/<N>-<worker>, and no number in it is an open issue in the tracker), so it was not checked for strays (#4134, #4137).`
      : "";
  console.log(`closing references OK: PR #${prNumber} ${links}.${strayNote}`);
}

await main();
