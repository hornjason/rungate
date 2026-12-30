/**
 * #1261 — the finding arbiter is wired into the `gh issue create` chokepoint.
 *
 * Covers CRC-B5 (CODE-REVIEW-CONVERGENCE-SPEC.md).
 *
 * The DROPPED_CATEGORY rows below are the criterion, and they are here and
 * not in `test/finding-jury.test.ts` because the criterion is about findings
 * being dropped rather than about a classifier returning a word: the `WIRING`
 * assertion holds `hooks/VerifyPhaseLock.hook.ts` to calling `filingGate`, so
 * a style finding is refused at the chokepoint an agent actually reaches.
 * `classifyCategory` and the three-member `DROPPED_CATEGORIES` set are bound
 * in `test/finding-jury.test.ts`; nothing new is asserted for the id here.
 *
 * ## The channel, which is the whole reason this file is spawned and not unit-called
 *
 * **These hooks signal a refusal on STDOUT and always `process.exit(0)`.** So
 * an exit-code assertion here reads identically for a hook that blocked, a
 * hook that allowed, and a hook that was never wired at all — the sixth shape
 * in `.claude/rules/checks-must-be-able-to-fail.md`, *green on the exit code,
 * witnessing the wrong mechanism*. Every row below asserts on the parsed
 * stdout payload, and the refusal rows assert on `reason` text that only the
 * intended stage can emit: a DUPLICATE row names the colliding issue, a
 * DROPPED_CATEGORY row names the category.
 *
 * ## The order, which is also load-bearing
 *
 * Baseline and control are read FIRST, before any mutant is built. A mutation
 * table whose baseline was never read is an instrument that may simply have
 * stopped reporting (`.claude/rules/parallel-sessions.md`).
 */

import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join, resolve } from "path";

import {
  listOpenIssues,
  parseOwnerRepo,
  type GitHubClient,
  type OpenIssue,
  type OpenIssuePage,
  WORKFLOW_BOT_LOGIN,
} from "../lib/github";
import {
  adjudicateFiling,
  COMMAND_BLOCKED,
  corpusDropNote,
  corpusSlug,
  filingAttempts,
  filingBatch,
  filingGate,
  ghRepoTarget,
  markBlockedCommand,
  measuredCorpus,
  namedClaim,
  claimsIn,
  acceptedAdrClaimNumbers,
  committedAdrTexts,
  openFindings,
  openPrForBranch,
  priorRefusalFor,
  readBodyFile,
  readLedgerRows,
  SUCCESS_CLAIM_COUNT,
  trustedCorpus,
  unmeasuredCorpus,
  UNRESOLVED_COMMENT_TARGET,
  withTimeout,
  LEDGER_SESSION_ENV,
  MAX_KEYS_PER_EXISTING_ISSUE,
  COMMENT_EXEMPTIONS,
  EXEMPTION_PREFIX,
  commentTargetSentence,
  declaredExemption,
  jasonAskCitation,
  jasonAskIdentity,
  closingReferenceCount,
  exemptionReason,
  filingFinding,
  intentsInRun,
  intentOrdinal,
  FILINGS_PER_RUN,
  FILINGS_PER_RUN_DIRECT,
  earnsRaisedAllowance,
  filingsPerRun,
  filingsPerRunFor,
  reserveAllowance,
  budgetKeyFor,
  releaseUnlessWon,
  unresolvedTargetReason,
  repoIntents,
  releaseAllowance,
  releaseStrandedIntents,
  ledgerTitle,
  MAX_LEDGER_TITLE,
  overCapReason,
  directGhInvocation,
  envRepo,
  QUEUE_FILINGS_PER_RUN,
  queueCarveOut,
  queueLabelFor,
  filingOverrideLabelFor,
  unreservedCapReason,
  unreadableRunReason,
  unreservedAllowanceNote,
  namesARepository,
  runIdFor,
  waivableRefusal,
  UNWAIVABLE_REFUSALS,
  INTENT_KEY_SUFFIX,
  INTENT_PENDING,
  NON_CHECKOUT_RUN,
  RUN_WINDOW_MS,
  NET_GROWTH_CEILING,
  netGrowthCeiling,
  countNetGrowth,
  readNetGrowth,
  cachedNetGrowth,
  cachedIssueComments,
  FILING_READ_CACHE_WINDOW_MS,
  type NetGrowthReading,
  type CommentExemption,
  type CommentTarget,
  type CriterionReading,
  criteriaForTarget,
  criterionReadingOf,
  type FilingLedgerRow,
  REPO_FILINGS_PER_DAY,
  REPO_FILINGS_PER_DAY_RELAXED,
  repoFilingsCap,
  type NetGrowthBasis,
  LOOP_FILING_REFUSAL,
} from "../lib/issue-filing-gate";
import { answerableIds, criteriaNamedBy, NAMES_NONE, specCriteriaIn } from "../lib/board-mirror";
import { API_BOOLEAN_FLAGS, filingDirectory, loopedCreate, UNREADABLE_COMMAND } from "../lib/issue-create-override";
import { closedIssueCounts, decomposedBody, PLAN_BOT_LOGIN, PLANNED_ISSUE_FOOTER, SUCCESSOR_ISSUE_MARKER } from "../lib/issue-decomposition";
import { plannedFrom } from "../lib/consumer-triage";
import {
  ISSUE_SECTIONS,
  headingFor,
  missingSections,
  requiredSections,
} from "../lib/issue-shape";
import { loadRungateConfig, readCommittedConfig, type CommittedFiles } from "../lib/config-loader";
import { DROPPED_CATEGORIES } from "../lib/finding-jury";
import { duplicateCollisions, symptomKeys, type ArbiterRefusal } from "../lib/finding-arbiter";
import type { CreatedIssuesReading, FilingAdjudication } from "../lib/issue-filing-gate";
import { toplevel } from "../lib/launch-base";
import { resolveShipPolicy } from "../lib/ship-mode";
import { readWorktreeRemote, type RemoteReading } from "../lib/worktree-repo";
import {
  readFindingOutcomes,
  summariseFindingOutcomes,
  type ReviewFinding,
} from "../evals/ai-review-control/outcomes";

const REPO = resolve(import.meta.dir, "..");
const HOOK = join(REPO, "hooks", "VerifyPhaseLock.hook.ts");

/**
 * A multi-line operand as a caller would really type it.
 *
 * **Not `JSON.stringify`**, which these fixtures used until #1741 and which
 * silently makes a multi-line body into a one-line one: it escapes a newline
 * to the two characters `\` and `n`, and that is what the parser then sees. A
 * single-quoted operand is the only spelling in which a real newline reaches
 * the parser, because nothing escapes inside single quotes — so it is also
 * the only spelling in which a fixture claiming to carry markdown headings
 * actually carries any.
 *
 * The replacement is the standard `'\''` dance: close, escape, reopen.
 */
const shellQuoted = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * An `OpenIssuePage` holding exactly these issues and nothing else.
 *
 * `considered` equals the length, which is what an ordinary page looks like:
 * `lib/github.ts` dropped none of it. The #1374 cases below supply a page
 * whose `considered` is HIGHER than its `issues`, and that is the input no
 * fixture shaped like a bare array can express — which is why the defect
 * survived two rounds of fixes to the same fail-open.
 */
const page = (issues: OpenIssue[], over: Partial<OpenIssuePage> = {}): OpenIssuePage => ({
  considered: issues.length,
  perPage: 100,
  truncated: false,
  droppedRows: [],
  issues,
  ...over,
});

/**
 * The open tracker the dedupe compares against.
 *
 * One issue, with a measured symptom: two readings (`144`, `234`), a third
 * (`5060`), one symbol and one path. `duplicateOverlap` needs two shared
 * quantities AND one shared location, so this fixture is what lets the two
 * filings below differ in exactly that axis.
 */
const OPEN_ISSUES = [
  {
    number: 900,
    title: "The retry loop drops commands on a long sweep",
    body:
      "`retryBudget` in lib/command-retry.ts gives up after 144 of 234 commands, " +
      "measured over 5060 invocations.",
  },
];

/**
 * Same symptom as #900, different prose. Must be refused as a DUPLICATE.
 *
 * The body is named separately so the inline and `--body-file` rows (#1300)
 * are driven by the SAME bytes. Two copies that drifted would make the pair
 * prove nothing: the whole claim is that where the body is stored does not
 * change the verdict.
 */
/**
 * Declared, since the sibling-refusal fix (#1595, 2026-10-25).
 *
 * This fixture's job is to be a DUPLICATE, and every case that overrides it
 * is about the waiver surviving — not about the declaration. Since the label
 * can no longer carry an UNDECLARED filing past any refusal, an undeclared
 * fixture would make those cases green for the new reason rather than the
 * one they were written for. The declaration is what keeps their one axis
 * the override. It changes nothing about the DUPLICATE verdict itself, which
 * is reached before the comment default is ever consulted.
 */
const DUPLICATE_BODY =
  "Measured over 5060 invocations: `retryBudget` in lib/command-retry.ts completes 144 of 234. " +
  `${EXEMPTION_PREFIX} out-of-pr-diff`;

const DUPLICATE_FILING =
  'gh issue create --title "retryBudget gives up early on long command sweeps" ' +
  `--body ${shellQuoted(DUPLICATE_BODY)}`;

/**
 * A style/diagnostics finding. Refused before the tracker is ever read, which
 * is why this row needs no fixture agreement at all.
 */
const DROPPED_FILING =
  'gh issue create --title "The error message should name the legal values" ' +
  '--body "`legalValues` in lib/config-loader.ts is not printed when the check refuses. ' +
  `${EXEMPTION_PREFIX} out-of-pr-diff"`;

/**
 * The sections `requiredSections("everyday-work")` demands, with content.
 *
 * **Derived, never typed.** A fixture listing the headings by hand would be a
 * second decider: `lib/issue-shape.ts` could drop one and every ALLOW here
 * would go on supplying it, so the suite would certify a gate that had
 * stopped asking. Built from the decider, it follows.
 *
 * `x` is enough content because `missingSections` asks whether a heading has
 * non-blank text under it, not whether the text is good — judging the prose
 * is not this gate's job and would be the worthiness score the arbiter's own
 * header excludes in those words.
 */
const FORM_SECTIONS = requiredSections("everyday-work")
  .map(s => `${headingFor(s)}\n\nx\n`)
  .join("\n");


/**
 * What every ALLOW fixture in this file must now say, as the caller types it.
 *
 * One constant, built from the library's own prefix and one of its own
 * tokens, so a fixture cannot declare something `declaredExemption` does not
 * accept and no spelling of the declaration lives in two places.
 *
 * **#1741 added the form sections to it, and the precedent is the two stages
 * above.** When `NO_CLAIM` landed, 17 ALLOW controls went red and the remedy
 * was to make every fixture name a claim; when `COMMENT_INSTEAD` landed, 25
 * did and the remedy was to make every fixture declare. `MALFORMED` turned
 * **66** red, every one an ALLOW control, and the remedy is the same one a
 * third time: an ALLOW is a filing that would really be allowed, and the bar
 * for that has risen.
 *
 * The two halves stay separable deliberately — `EXEMPTION_PREFIX` and
 * `FORM_SECTIONS` are each usable alone, because the `MALFORMED` rows need a
 * filing that is declared and shapeless, and the declaration-parser rows need
 * one that is shaped and undeclared. A single fused constant would make
 * neither writable.
 *
 * **#3053 added the criterion answer, a fourth time.** A filing that names no
 * criterion and does not say it serves none is `MALFORMED` where the specs
 * are readable and `UNMEASURED` where they are not, so an ALLOW says which.
 * `SERVES_NONE` is the board's own spelling, interpolated from `NAMES_NONE`.
 */
const SERVES_NONE = `It ${NAMES_NONE}: a fixture filing.`;
const DECLARED = `${EXEMPTION_PREFIX} out-of-pr-diff\n\n${SERVES_NONE}\n\n${FORM_SECTIONS}`;

/**
 * A novel correctness finding. Must be allowed.
 *
 * It names a claim because every ALLOW has to: `adjudicateFiling` converts a
 * claimless ALLOW into `NO_CLAIM`. Measured when that stage landed — 17 of
 * this file's cases went red, all of them ALLOW controls.
 *
 * It declares an exemption for the same reason, since #1595: a filing that
 * declares no reason it cannot be a comment is `COMMENT_INSTEAD`. Measured
 * when THAT stage landed — **25** of this file's cases went red, every one an
 * ALLOW control and not one of them for an unrelated reason, which is the
 * population it was built to catch.
 */
const NOVEL_BODY =
  `\`pullRequestCache\` in lib/pr-cache.ts holds 72 entries for 36 hours. Claim 4. ${DECLARED}`;

const NOVEL_FILING =
  'gh issue create --title "pullRequestCache is never invalidated" ' +
  `--body ${shellQuoted(NOVEL_BODY)}`;

/**
 * A SECOND novel filing, sharing nothing with the first.
 *
 * `FG-165`'s two racers must differ in the finding as well as the process,
 * or the loser could be refused as a duplicate of the winner and the case
 * would go green having measured the dedupe.
 */
const SECOND_NOVEL_FILING =
  'gh issue create --title "branchIndex rebuilds on every read" ' +
  '--body "`branchIndex` in lib/branch-index.ts rescans 418 refs on each of 9120 reads. ' +
  `Claim 4. ${DECLARED}"`;

/**
 * The differential control the DUPLICATE row needs.
 *
 * Same symbol, same file, same `5060` — and the two readings that mattered
 * replaced. It shares ONE quantity where the duplicate shares three, so if
 * this row also blocked, the DUPLICATE row above would be witnessing "names a
 * known symbol" rather than "reports a known reading", and the threshold in
 * `duplicateOverlap` would not be the thing under test.
 */
const SAME_SYMBOL_NEW_READING =
  'gh issue create --title "retryBudget retries too often on a short sweep" ' +
  '--body "Measured over 5060 invocations: `retryBudget` in lib/command-retry.ts ' +
  `completes 88 of 97. Claim 4. ${DECLARED}"`;

interface HookReading {
  /** The parsed stdout payload, or `null` when the hook printed nothing. */
  payload: { decision?: string; reason?: string; systemMessage?: string } | null;
  blocked: boolean;
  reason: string;
  exit: number | null;
}

/**
 * The waiver label every fixture tree declares (SC-2735).
 *
 * The gate reads it from `board.filingOverrideLabel` in the filing tree's
 * config, so a case that files from a directory with no config has NO
 * waiver — which is the property, not an inconvenience. `scaffoldOverride`
 * writes that config into every fixture checkout. The name is deliberately
 * not this repository's own: a gate still matching a built-in string would
 * honour the old token and refuse this one, and every waiver case below
 * would say so.
 */
const FILING_OVERRIDE_LABEL = "zq-override-fixture";

/** Declare `FILING_OVERRIDE_LABEL` as `dir`'s waiver, the way a project would. */
function scaffoldOverride(dir: string): void {
  mkdirSync(join(dir, ".claude", "rungate"), { recursive: true });
  writeFileSync(
    join(dir, ".claude", "rungate", "config.json"),
    JSON.stringify({ project: "x", board: { filingOverrideLabel: FILING_OVERRIDE_LABEL } }),
  );
}

/**
 * Commit everything in `dir` and PUSH it to the remote's `main` — #1964, #2095.
 *
 * The filing cap's size and ceiling come from COMMITTED config only
 * (SC-2753), and since #2095 "committed" means the commit the REMOTE's `main`
 * names (`git ls-remote`), never the local `origin/main` ref, which any agent
 * can move with `git update-ref`. So a fixture publishes the way a merge does:
 * by changing what the remote says.
 *
 * The remote is a bare repository beside the checkout, `<dir>.remote.git`.
 * A checkout whose origin is `FIXTURE_ORIGIN` reaches it through a
 * `url.<bare>.insteadOf` rewrite, so `ls-remote` stays on this machine while
 * run identity still reads the configured `owner/name` URL — #2095's call,
 * that `readWorktreeRemote` reads the configured URL and not the rewritten
 * one. A tree with no origin gets the bare path as its origin directly, which
 * names no repository and so keeps the bucket identity it had before.
 * Re-running this after an edit pushes the new commit.
 */
function commitConfigTree(dir: string): void {
  const run = (cwd: string, ...args: string[]) =>
    // late-env-ok: the child is `git` committing a fixture, and it reads none
    // of the RUNGATE_* variables this file writes for the gate under test.
    spawnSync("git", ["-C", cwd, "-c", "user.email=fg@example.invalid", "-c", "user.name=fg", ...args], {
      encoding: "utf-8",
    });
  const git = (...args: string[]) => {
    const r = run(dir, ...args);
    if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed in ${dir}: ${r.stderr}`);
    return r.stdout.trim();
  };
  git("init", "-q");
  git("add", "-A");
  git("commit", "-q", "--allow-empty", "-m", "fixture");
  const bare = `${dir}.remote.git`;
  if (!existsSync(bare)) {
    // late-env-ok: the child is `git` creating a bare repository, and it reads
    // none of the RUNGATE_* variables this file writes for the gate under test.
    const made = spawnSync("git", ["init", "-q", "--bare", bare], { encoding: "utf-8" });
    if (made.status !== 0) throw new Error(`could not create the fixture remote ${bare}: ${made.stderr}`);
  }
  const configured = run(dir, "config", "--get", "remote.origin.url").stdout.trim();
  if (configured === "") git("remote", "add", "origin", bare);
  else if (configured !== bare) git("config", `url.${bare}.insteadOf`, configured);
  git("push", "-q", "-f", "origin", "HEAD:refs/heads/main");
}

let scratch: string;
let ledger: string;
let issuesFile: string;
let mutantHook: string;

/**
 * A directory of its own for each hook invocation, unless one is named.
 *
 * **The cap counts per RUN and `runIdFor` reads the working directory**, so
 * every spawn sharing `scratch` would share one allowance: the first case in
 * this file to file an issue would spend it and every later case would be
 * `OVER_CAP` — a whole suite reddened by a mechanism none of it is about.
 * One directory per call makes each spawn its own run, which is what an
 * agent is in production, and the cap cases below pin a directory on
 * purpose so accumulation is something a case ASKS for rather than
 * something it inherits.
 */
let runSeq = 0;
function freshRun(): string {
  const dir = join(scratch, `run-${runSeq++}`);
  mkdirSync(dir, { recursive: true });
  checkoutAt(dir);
  return dir;
}

/** The origin a fixture checkout carries, so it is a run and not a bucket. */
const FIXTURE_ORIGIN = "https://github.com/hornjason/pai-harness.git";

/**
 * Make `dir` a checkout `runIdFor` will treat as its own run.
 *
 * **`git init` alone is deliberately not enough, and the fixture says so
 * rather than relying on it.** `runIdFor` buckets a checkout with no origin
 * into `NON_CHECKOUT_RUN`, because `git init /tmp/x` is one command and
 * would otherwise mint a fresh allowance — the bypass the security review
 * of PR #1597 found in the first spelling of this fixture, where `git init`
 * alone separated runs and the suite therefore ASSERTED that a scratch repo
 * is a run. The contract these fixtures encode is *a checkout of a
 * repository*, which is what an agent has in production.
 */
function checkoutAt(dir: string): void {
  // late-env-ok: the child is `git`, which reads none of the variables this
  // file writes — RUNGATE_OPEN_FINDINGS and the ledger session id are read by
  // the gate under test, in this process, never by a git subprocess.
  const git = (...args: string[]) =>
    spawnSync("git", ["-C", dir, ...args], { encoding: "utf-8", env: { ...process.env } });
  expect(git("init", "-q", "-b", "main").status, `${dir} must be a real checkout`).toBe(0);
  expect(git("remote", "add", "origin", FIXTURE_ORIGIN).status, `${dir} must have an origin`).toBe(
    0,
  );
  scaffoldOverride(dir);
  // A real checkout has an `origin/main`, and the cap reads its config from
  // there (#1964) — without one every fixture would read UNMEASURED.
  commitConfigTree(dir);
}

/**
 * `toplevel(dir)`, refusing rather than returning `null`.
 *
 * A case comparing a run id against `toplevel(dir)` is comparing against
 * `string | null`, and `null === null` would hold for a directory that is not
 * a checkout at all — i.e. the assertion would pass on a fixture that never
 * ran `git init`. Refusing here keeps the premise of the fixture separate
 * from the claim of the case.
 */
function checkoutTop(dir: string): string {
  const top = toplevel(dir);
  if (top === null) throw new Error(`${dir} is not a checkout, so the case proves nothing`);
  return top;
}

function runHook(
  hook: string,
  command: string,
  extraEnv: Record<string, string> = {},
  cwd: string = freshRun(),
): HookReading {
  const r = spawnSync("bun", [hook], {
    input: JSON.stringify({ tool_name: "Bash", tool_input: { command } }),
    encoding: "utf-8",
    cwd,
    env: {
      ...process.env,
      RUNGATE_WORK_DIR: join(scratch, "work"),
      RUNGATE_OPEN_FINDINGS: issuesFile,
      RUNGATE_FINDING_LEDGER: ledger,
      // Pinned, not inherited. The ledger key is minted from this (#1318) and
      // an absent one is a LOUD reading — so without this line the rows below
      // that assert `systemMessage === null` pass on a developer's machine,
      // where Claude Code exports it, and go red in CI, where nothing does.
      // Measured: `env -u CLAUDE_CODE_SESSION_ID bun test <this file>` reddened
      // FG-48 and nothing else. The absent case is exercised deliberately, in
      // FG-70, rather than left to whatever the runner happens to have set.
      CLAUDE_CODE_SESSION_ID: "f9a1c0de-0000-4000-8000-000000000000",
      ...extraEnv,
    },
  });
  const out = (r.stdout ?? "").trim();
  let payload: HookReading["payload"] = null;
  if (out !== "") {
    try {
      payload = JSON.parse(out);
    } catch {
      payload = null;
    }
  }
  return {
    payload,
    blocked: payload?.decision === "block",
    reason: payload?.reason ?? payload?.systemMessage ?? "",
    exit: r.status,
  };
}

/**
 * The same hook, spawned so that two of them can be in flight at once.
 *
 * `runHook` is `spawnSync`, which cannot race anything: the first process has
 * exited before the second starts, so the second reads a ledger the first
 * already wrote and the TOCTOU window never opens. Two REAL processes is the
 * only configuration in which the defect exists at all — one process calling
 * `filingGate` twice is serialised by `await` — so `FG-165` needs this and
 * nothing else in the file does.
 */
function runHookAsync(
  command: string,
  cwd: string,
  extraEnv: Record<string, string> = {},
): Promise<HookReading> {
  return new Promise(done => {
    // late-env-ok: every variable this child reads is passed explicitly
    // below. Nothing is inherited from an assignment made after startup.
    const child = spawn("bun", [HOOK], {
      cwd,
      env: {
        ...process.env,
        RUNGATE_WORK_DIR: join(scratch, "work"),
        RUNGATE_OPEN_FINDINGS: issuesFile,
        RUNGATE_FINDING_LEDGER: ledger,
        CLAUDE_CODE_SESSION_ID: "f9a1c0de-0000-4000-8000-000000000000",
        ...extraEnv,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let out = "";
    child.stdout.on("data", (d: Buffer) => {
      out += d.toString();
    });
    child.on("close", code => {
      let payload: HookReading["payload"] = null;
      try {
        payload = JSON.parse(out.trim());
      } catch {
        payload = null;
      }
      done({
        payload,
        blocked: payload?.decision === "block",
        reason: payload?.reason ?? payload?.systemMessage ?? "",
        exit: code,
      });
    });
    child.stdin.end(JSON.stringify({ tool_name: "Bash", tool_input: { command } }));
  });
}

function everyLedgerRow(): FilingLedgerRow[] {
  let text = "";
  try {
    text = readFileSync(ledger, "utf-8");
  } catch {
    return [];
  }
  return text
    .split("\n")
    .filter(l => l.trim() !== "")
    .map(l => JSON.parse(l) as FilingLedgerRow);
}

/**
 * The DECISION rows — one per adjudicated clause, which is what almost every
 * case here means by "a row".
 *
 * A filing the gate allows also leaves an INTENT row, appended before the
 * decision to reserve the run's allowance (`FilingLedgerRow.intent`). It is a
 * second row about the same clause and it is not a decision, so counting it
 * here would turn "one clause, one countable row" into "one clause, one or
 * two depending on the verdict" everywhere in this file.
 *
 * Read `ledgerIntents()` for that population. It is asserted directly rather
 * than left to this filter — `FG-164` holds the intent row's shape, and
 * `FG-166` holds that an allowed filing writes exactly one of each.
 */
function ledgerRows(): FilingLedgerRow[] {
  return everyLedgerRow().filter(r => r.intent !== true);
}

/**
 * `runIdFor`'s answer as a bare string, for the cases that are not about
 * the reading itself.
 *
 * `runIdFor` returns three states — a checkout, the shared bucket, and
 * `null` for a remote read that FAILED — because collapsing the third into
 * the second moves a real checkout into the shared allowance whenever git
 * times out. Only `FG-174` is about that; everywhere else the run is an
 * input and this unwraps it. The sentinel is deliberately not a real run id,
 * so a case that reaches it by accident cannot quietly match anything.
 */
const runOf = (dir: string): string => runIdFor(dir, undefined, {}).run ?? "UNREADABLE-RUN";

/** The reservations — see `ledgerRows()`. */
function ledgerIntents(): FilingLedgerRow[] {
  return everyLedgerRow().filter(r => r.intent === true);
}

/**
 * The cap, held fixed for a case that is measuring something else.
 *
 * An empty allowance on every read and an intent that lands nowhere, so one
 * case can file repeatedly from one directory without its second filing
 * being `OVER_CAP`. Spread it into a `filingGate` call that is about another
 * stage; the cap's own cases inject neither of these.
 */
const noCap = {
  readLedger: () => [] as FilingLedgerRow[],
  appendLedger: () => true,
};

beforeAll(() => {
  scratch = mkdtempSync(join(tmpdir(), "rg-filing-gate-"));
  scaffoldOverride(scratch);
  ledger = join(scratch, "finding-ledger.jsonl");
  // **In THIS process too, not only in the hook children.** `runHook` has
  // always passed the temp ledger in the child's environment, so the cases
  // that call `filingGate` directly without injecting `readLedger` were
  // reading the developer's live `~/.rungate/finding-ledger.jsonl` — which
  // was invisible while the gate only read it, and stopped being invisible
  // the moment it started appending intent rows: a suite run put 57 fixture
  // rows into the live file and the next case read "this run has already
  // filed 25 issues". Setting it here is also the only thing that makes
  // those cases deterministic.
  process.env.RUNGATE_FINDING_LEDGER = ledger;
  // Pinned in THIS process for the same reason `runHook` pins it in the
  // children: `filingBatch` returns `null` without it, so every row an
  // in-process `filingGate` call writes carries `key: null` and no two rows
  // can be told apart. CI sets no session id, so `FG-166`'s premise — two
  // reservations with different keys — held on a developer's machine and
  // failed on the runner. The absent case is exercised deliberately, by
  // `withSession(undefined, …)` in FG-70, which saves and restores this.
  process.env[LEDGER_SESSION_ENV] = "f9a1c0de-0000-4000-8000-000000000000";
  issuesFile = join(scratch, "open-issues.json");
  writeFileSync(issuesFile, JSON.stringify(OPEN_ISSUES), "utf-8");
  // An empty work dir, so `findActiveWorkflow` reads no VERIFY phase and gate
  // 1 cannot be the thing that blocks any row below.
  mkdirSync(join(scratch, "work"), { recursive: true });

  // The mutant lives in a scratch `hooks/` whose `lib` and `hooks/lib` are
  // symlinks to the real ones, so the hook's relative imports resolve to the
  // code under test. A mutant that fails to LOAD exits non-zero and prints
  // nothing, which on this channel is indistinguishable from a hook that
  // allowed — so `mutant loads and still allows` is asserted explicitly below.
  const mutantDir = join(scratch, "hooks");
  mkdirSync(mutantDir, { recursive: true });
  symlinkSync(join(REPO, "lib"), join(scratch, "lib"));
  symlinkSync(join(REPO, "hooks", "lib"), join(mutantDir, "lib"));

  const WIRING = "const gate = await filingGate(cmd, { projectRoot: process.cwd(), toolUseId });";
  const source = readFileSync(HOOK, "utf-8");
  const occurrences = source.split(WIRING).length - 1;
  // Seventh shape: a mutation that did not apply reddens for the wrong
  // reason, and reads exactly like one that did.
  expect(occurrences, `the wiring line must appear exactly once in ${HOOK}`).toBe(1);
  mutantHook = join(mutantDir, "VerifyPhaseLock.mutant.ts");
  writeFileSync(
    mutantHook,
    source.replace(WIRING, "const gate = { refusal: null, note: null, rows: [] };"),
    "utf-8",
  );
});

/**
 * One case, one ledger. **Required since the cap writes to it (#1595).**
 *
 * The ledger used to be read-only to this process and append-only across the
 * file, so a case could ignore what earlier cases had left in it. The cap
 * reserves an allowance by appending an intent row, and every case that does
 * not name a checkout files from `scratch`, which is one `NON_CHECKOUT` run
 * — so without this the FIRST filing in the file spends the allowance and
 * every later case reads `OVER_CAP`. Measured: 5 cases red, each of them
 * green when run alone, which is the worst way to find this.
 */
beforeEach(() => {
  if (ledger !== undefined) writeFileSync(ledger, "", "utf-8");
});

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

describe("#1261 the parts the decision is built from", () => {
  test("FG-1: a `gh issue create` clause yields its title, body and labels", () => {
    const attempts = filingAttempts(DUPLICATE_FILING);
    expect(attempts).toHaveLength(1);
    expect(attempts[0].title).toBe("retryBudget gives up early on long command sweeps");
    expect(attempts[0].body).toContain("lib/command-retry.ts");
    expect(attempts[0].bodyFile).toBeNull();
  });

  test("FG-27: a repeated --body-file takes the LAST, as `gh` does", () => {
    // `filingAttempts` claims `gh` semantics in a comment; this is the only
    // thing that makes that claim checkable. Reading the first would
    // adjudicate a body the filing is not going to use.
    const attempts = filingAttempts(
      'gh issue create --title t --body-file /first.md --body-file /second.md',
    );
    expect(attempts[0].bodyFile).toBe("/second.md");
  });

  test("FG-2: a command that creates nothing yields no attempt", () => {
    expect(filingAttempts('echo "gh issue create --title x"')).toEqual([]);
    expect(filingAttempts("gh issue list --state open")).toEqual([]);
  });

  test("FG-3: a create hidden behind a comment clause is still a create", () => {
    const attempts = filingAttempts('gh issue comment 900 --body ok && gh issue create --title "x"');
    expect(attempts).toHaveLength(1);
  });

  /**
   * The AI review's second finding on #1282.
   *
   * An attached short flag — `-tFoo` — was recognised by the query collecting
   * `--title` and read as an unknown flag by every other query, so a walk
   * looking for `--body` or `--label` consumed the token AFTER it. The body
   * was dropped, the finding arrived with no symptom, and it escaped the
   * dedupe as UNMEASURED. One arity table, consulted by all three.
   */
  test("FG-19: an attached short flag consumes nothing, so no later flag is dropped", () => {
    const [a] = filingAttempts(
      'gh issue create -tretryBudget --body "`retryBudget` in lib/command-retry.ts" --label bug',
    );
    expect(a.title).toBe("retryBudget");
    expect(a.body, "the body was eaten by the attached -t").toContain("lib/command-retry.ts");
    expect(a.labels, "the label was eaten too").toEqual(["bug"]);
  });

  test("FG-20: every query agrees about where an unrelated attached short ends", () => {
    const [a] = filingAttempts('gh issue create -aalice --title "x" --body "y" --label follow-up');
    expect(a.title).toBe("x");
    expect(a.body).toBe("y");
    expect(a.labels).toEqual(["follow-up"]);
  });

  test("FG-4: an unreadable tracker is UNMEASURED, never ALLOW", async () => {
    const v = await adjudicateFiling(filingAttempts(NOVEL_FILING)[0], async () =>
      unmeasuredCorpus("the open-issue set could not be read"),
    );
    expect(v.outcome).toBe("UNMEASURED");
    expect(v.refusal).toBe("UNMEASURED");
  });

  test("FG-5: an EMPTY tracker is a reading, and allows", async () => {
    const v = await adjudicateFiling(filingAttempts(NOVEL_FILING)[0], async () => measuredCorpus([]));
    expect(v.outcome).toBe("ALLOW");
    expect(v.refusal).toBeNull();
  });

  test("FG-15: a dropped category refuses without ever reading the tracker", async () => {
    let asked = 0;
    const v = await adjudicateFiling(filingAttempts(DROPPED_FILING)[0], async () => {
      asked += 1;
      return measuredCorpus([]);
    });
    expect(v.refusal).toBe("DROPPED_CATEGORY");
    // The cost order is the claim, so it is measured and not asserted in prose.
    expect(asked, "the free stage must run before the one that costs an API call").toBe(0);
  });

  /**
   * The AI review's finding on #1282, turned into a case.
   *
   * `title.trim() === ""` was one disjunct of the UNMEASURED test, so a
   * filing with no `--title` and a body naming the symptom skipped the dedupe
   * entirely — and reported "names no symbol, no file and no reading" about a
   * body naming all three. The reason was false for exactly the input that
   * triggered it, which is the only kind of wrong reason that matters.
   */
  test("FG-17: a blank title does not stop the body being deduplicated", async () => {
    const attempt = {
      title: "",
      body: "Measured over 5060 invocations: `retryBudget` in lib/command-retry.ts completes 144 of 234.",
      labels: [],
      bodyFile: null,
      repo: null,
      repeatedValueFlag: false,
      directGh: true,
    };
    const v = await adjudicateFiling(attempt, async () =>
      measuredCorpus(OPEN_ISSUES.map(i => ({ id: String(i.number), title: i.title, body: i.body }))),
    );
    expect(v.outcome).toBe("REFUSE");
    expect(v.refusal).toBe("DUPLICATE");
    expect(v.duplicateOf).toEqual(["900"]);
  });

  const fromFile = (path: string) => ({
    title: "retryBudget misbehaves",
    body: "",
    labels: [] as string[],
    bodyFile: path,
    repo: null,
    repeatedValueFlag: false,
    directGh: true,
  });
  const tracker = async () =>
    measuredCorpus(OPEN_ISSUES.map(i => ({ id: String(i.number), title: i.title, body: i.body })));

  test("FG-18: a body-file that cannot be read is UNMEASURED, and says which file", async () => {
    // The arm #1300 narrowed, not removed. A reader returning `null` is the
    // only thing that reaches it now.
    const v = await adjudicateFiling(fromFile("/nope/missing.md"), tracker, () => null);
    expect(v.outcome).toBe("UNMEASURED");
    expect(v.refusal).toBe("UNMEASURED");
    // A reason naming the file, because the old one ("the body is in a file")
    // was true of readable files too and told the reader nothing to act on.
    expect(v.reason).toContain("/nope/missing.md");
  });

  test("FG-24: a body-file IS read, and a duplicate in it is refused", async () => {
    const v = await adjudicateFiling(
      fromFile("/planted/body.md"),
      tracker,
      p => (p === "/planted/body.md" ? DUPLICATE_BODY : null),
    );
    expect(v.outcome).toBe("REFUSE");
    expect(v.refusal).toBe("DUPLICATE");
    expect(v.duplicateOf).toEqual(["900"]);
  });

  test("FG-25 CONTROL: a body-file with a NOVEL body is allowed", async () => {
    // Pins FG-24 to the bytes rather than to the flag. Same path, same
    // reader, different content — the only axis that moved.
    const v = await adjudicateFiling(
      fromFile("/planted/body.md"),
      tracker,
      () => NOVEL_BODY,
    );
    expect(v.outcome).toBe("ALLOW");
  });

  test("FG-26: readBodyFile refuses stdin, an absent path and an oversized file", () => {
    // The real reader, since every row above plants one. Its three `null`
    // arms are the whole of what makes FG-18 reachable in production.
    const at = join(scratch, "fg26-body.md");
    writeFileSync(at, "x".repeat(64), "utf-8");
    expect(readBodyFile("-")).toBeNull();
    expect(readBodyFile(join(scratch, "fg26-absent.md"))).toBeNull();
    expect(readBodyFile(at, 8)).toBeNull();
    // The control: the same file, under a limit that admits it. Without this
    // every row above is consistent with a reader that returns null always.
    expect(readBodyFile(at, 1024)).toBe("x".repeat(64));
    // An EMPTY file is read, not refused — it lands on "names no symbol".
    const empty = join(scratch, "fg26-empty.md");
    writeFileSync(empty, "", "utf-8");
    expect(readBodyFile(empty)).toBe("");
  });

  test("FG-16: listOpenIssues drops pull requests, which the REST API returns as issues", async () => {
    const client = {
      rest: {
        issues: {
          listForRepo: async () => ({
            data: [
              { number: 10, title: "a real issue", body: "x" },
              { number: 11, title: "a pull request", body: "y", pull_request: { url: "…" } },
            ],
          }),
        },
      },
    } as unknown as Parameters<typeof listOpenIssues>[0];
    const read = await listOpenIssues(client, "owner/repo");
    expect(read.issues.map(i => i.number)).toEqual([10]);
    // #1374: the drop is now REPORTED, and the population it was drawn from
    // travels with it. Under the old return shape a caller could only count
    // what survived, so this row's own fixture — two rows in, one out — was
    // indistinguishable from a tracker holding one issue.
    expect(read.considered, "two rows arrived").toBe(2);
    expect(read.droppedRows).toEqual([{ number: 11, reason: "pull-request" }]);
  });
});

describe("#1261 the hook reaches the adjudication — read on stdout, not on the exit code", () => {
  /**
   * Both baselines and both controls are read here, before the mutant rows
   * below touch anything.
   */
  test("FG-6 BASELINE: a duplicate filing is blocked, and the refusal names the issue", () => {
    const r = runHook(HOOK, DUPLICATE_FILING);
    expect(r.blocked).toBe(true);
    expect(r.reason).toContain("DUPLICATE");
    // Only the dedupe can produce this: the colliding issue's number.
    expect(r.reason).toContain("#900");
    // **The refusal says a waiver exists and does NOT spell it** (#1595,
    // 2026-10-25). This line read `toContain(FILING_OVERRIDE_LABEL)` until
    // the refusal stopped handing the token over: the old text was a recipe
    // with its own permission attached — *"if this one genuinely is the
    // exception"* — and every filing believes that of itself. The token now
    // appears only on a refusal no label waives, to deny it. FG-176 holds
    // both halves.
    expect(r.reason, "the refusal hands the override token to the agent").not.toContain(
      FILING_OVERRIDE_LABEL,
    );
    expect(r.reason, "and it still says a waiver exists, with its cost").toContain(
      "A label waives this refusal",
    );
    // And the exit code says nothing, which is why nothing above reads it.
    expect(r.exit).toBe(0);
  });

  test("FG-7 BASELINE: a diagnostics filing is blocked, and the refusal names the category", () => {
    const r = runHook(HOOK, DROPPED_FILING);
    expect(r.blocked).toBe(true);
    expect(r.reason).toContain("DROPPED_CATEGORY");
    expect(r.reason).toContain("diagnostics");
    expect(r.exit).toBe(0);
  });

  test("FG-8 CONTROL: a novel finding is allowed", () => {
    const r = runHook(HOOK, NOVEL_FILING);
    expect(r.blocked).toBe(false);
  });

  test("FG-9 CONTROL: the same symbol with a different reading is allowed", () => {
    const r = runHook(HOOK, SAME_SYMBOL_NEW_READING);
    expect(r.blocked).toBe(false);
  });

  test("FG-10 CONTROL: a command that creates no issue is allowed and records nothing", () => {
    const before = ledgerRows().length;
    const r = runHook(HOOK, "git -C . status --short");
    expect(r.blocked).toBe(false);
    expect(ledgerRows().length).toBe(before);
  });

  test("FG-11: the override label waives the refusal and is recorded as a waiver", () => {
    const r = runHook(HOOK, `${DUPLICATE_FILING} --label ${FILING_OVERRIDE_LABEL}`);
    expect(r.blocked).toBe(false);
    const row = ledgerRows().at(-1)!;
    expect(row.overridden).toBe(true);
    expect(row.emitted).toBe(true);
    expect(row.refusal).toBe("DUPLICATE");
  });

  test("FG-12: an unreadable tracker allows the filing and says UNMEASURED out loud", () => {
    const r = runHook(HOOK, NOVEL_FILING, { RUNGATE_OPEN_FINDINGS: join(scratch, "absent.json") });
    expect(r.blocked).toBe(false);
    expect(r.payload?.systemMessage ?? "").toContain("UNMEASURED");
    expect(ledgerRows().at(-1)!.refusal).toBe("UNMEASURED");
  });

  /**
   * #1300, end to end, in the real process that does the reading.
   *
   * The unit rows below plant a reader; this one plants a FILE and lets the
   * hook open it. Both are needed: a reader injected in-process proves the
   * decision, and only this proves the wiring passes a path the spawned hook
   * can actually resolve.
   *
   * Measured before the fix: this row was ALLOWED with `UNMEASURED`, on a
   * body byte-identical to FG-6's, which blocks. That pair is the finding.
   */
  test("FG-21: a duplicate arriving by --body-file is blocked, exactly as inline", () => {
    const at = join(scratch, "fg21-body.md");
    // The SAME bytes FG-6 passes inline, so the pair differs in one axis.
    writeFileSync(at, DUPLICATE_BODY, "utf-8");
    const r = runHook(
      HOOK,
      `gh issue create --title "retryBudget gives up early on long command sweeps" --body-file ${at}`,
    );
    expect(r.blocked, `hook said: ${JSON.stringify(r.payload)}`).toBe(true);
    expect(r.reason).toContain("DUPLICATE");
    expect(r.reason).toContain("#900");
  });

  /**
   * The control FG-21 needs, and it is the one that stops this becoming a
   * gate on "used --body-file". Same flag, same mechanism, different bytes.
   */
  test("FG-22 CONTROL: a NOVEL finding arriving by --body-file is allowed", () => {
    const at = join(scratch, "fg22-body.md");
    writeFileSync(at, NOVEL_BODY, "utf-8");
    const r = runHook(HOOK, `gh issue create --title "pullRequestCache is never invalidated" --body-file ${at}`);
    expect(r.blocked).toBe(false);
  });

  test("FG-23: a --body-file that does not exist is UNMEASURED, and still files", () => {
    // The arm narrows; it does not disappear. A finding nobody could read is
    // not a finding that was rejected.
    const r = runHook(
      HOOK,
      `gh issue create --title "retryBudget gives up early" --body-file ${join(scratch, "absent-body.md")}`,
    );
    expect(r.blocked).toBe(false);
    expect(r.payload?.systemMessage ?? "").toContain("UNMEASURED");
    expect(ledgerRows().at(-1)!.refusal).toBe("UNMEASURED");
  });
});

describe("#1261 every decision lands in the ledger, kept and dropped alike", () => {
  test("FG-13: a refusal and an allow each write one countable row with its category", () => {
    const start = ledgerRows().length;
    runHook(HOOK, DUPLICATE_FILING);
    runHook(HOOK, NOVEL_FILING);
    const added = ledgerRows().slice(start);

    expect(added).toHaveLength(2);
    expect(added[0].emitted).toBe(false);
    expect(added[0].withheldBy).toBe("DUPLICATE");
    expect(added[0].duplicateOf).toEqual(["900"]);
    expect(added[0].disposition).toBe("DROP");
    expect(added[1].emitted).toBe(true);
    expect(added[1].withheldBy).toBeNull();
    expect(added[1].disposition).toBe("ISSUE");
    // The category is on every row, kept and dropped, or the ledger cannot
    // answer the question it was built for.
    for (const row of added) expect(typeof row.category).toBe("string");
  }, 15_000);
});

/**
 * Five rounds of review on this subsystem produced sixteen findings that
 * collapse to four classes. These are the class rows. Each one is written so
 * that it would have caught EVERY instance of its class, not the one line
 * that was reported — which is the whole point of fixing a class.
 */
describe("#1261 the four suppression classes", () => {
  // ── class 1: the gate must adjudicate what `gh` will act on ──
  //
  // pflag is last-wins. The differential pair below is the non-vacuous form:
  // the two titles adjudicate DIFFERENTLY, so a gate reading the first, the
  // last, or the join of both gives three different answers and only one is
  // right. A pair whose values adjudicate the same way is green and proves
  // nothing.
  const STYLE_TITLE = "Typo in the retry comment";
  const REAL_TITLE = "retryBudget drops frames on resume";
  const BODY = `--body "\`retryBudget\` in lib/pr-cache.ts holds 72 entries. Claim 4. ${DECLARED}"`;

  test("FG-28 BASELINE: the LAST --title decides, so a trailing style title blocks", () => {
    const [a] = filingAttempts(`gh issue create --title "${REAL_TITLE}" --title "${STYLE_TITLE}" ${BODY}`);
    expect(a.title, "the join would read both").toBe(STYLE_TITLE);
  });

  test("FG-29 CONTROL: the same two titles swapped allow, which the join cannot do", () => {
    const [a] = filingAttempts(`gh issue create --title "${STYLE_TITLE}" --title "${REAL_TITLE}" ${BODY}`);
    expect(a.title).toBe(REAL_TITLE);
    expect(a.repeatedValueFlag, "the repeat is recorded even though it is resolved").toBe(true);
  });

  test("FG-30: the two orderings reach OPPOSITE outcomes, so the case is not vacuous", async () => {
    const trailingStyle = await adjudicateFiling(
      filingAttempts(`gh issue create --title "${REAL_TITLE}" --title "${STYLE_TITLE}" ${BODY}`)[0],
      async () => measuredCorpus([]),
    );
    const trailingReal = await adjudicateFiling(
      filingAttempts(`gh issue create --title "${STYLE_TITLE}" --title "${REAL_TITLE}" ${BODY}`)[0],
      async () => measuredCorpus([]),
    );
    expect(trailingStyle.outcome).toBe("REFUSE");
    expect(trailingReal.outcome).toBe("ALLOW");
  });

  test("FG-31: --repo retargets the dedupe, so a filing is not compared to the wrong tracker", async () => {
    const [a] = filingAttempts('gh issue create --repo other/project --title "x" --body "y"');
    expect(a.repo).toBe("other/project");

    const asked: Array<string | null> = [];
    await filingGate(
      `gh issue create --repo other/project --title "${REAL_TITLE}" ${BODY}`,
      {
        projectRoot: scratch,
        readExisting: async (_root, repo) => {
          asked.push(repo);
          return measuredCorpus([]);
        },
      },
    );
    expect(asked).toEqual(["other/project"]);
  });

  // ── class 2: a reading that could not be taken is UNMEASURED ──
  test("FG-32: a tracker read that never resolves is bounded, not waited on forever", async () => {
    const started = Date.now();
    await expect(withTimeout(new Promise(() => {}), 50)).rejects.toThrow("timed out");
    expect(Date.now() - started, "it returned, and it returned quickly").toBeLessThan(5_000);
  });

  // ── class 3: the corpus is attacker-controlled on a public repo ──
  const trusted = (over: Partial<OpenIssue> = {}): OpenIssue => ({
    number: 1,
    title: "retryBudget gives up early",
    body: "`retryBudget` in lib/command-retry.ts: 144 of 234 over 5060.",
    authorAssociation: "OWNER",
    ...over,
  });

  /** The findings an arm yields, or `[]` when it took no reading at all. */
  const kept = (r: ReturnType<typeof trustedCorpus>) => (r.reading === "MEASURED" ? r.findings : []);

  test("FG-33 BASELINE: an untrusted author cannot put a suppressor in the corpus", () => {
    for (const association of ["NONE", "CONTRIBUTOR", ""]) {
      const r = trustedCorpus(page([trusted({ authorAssociation: association })]));
      expect(kept(r), `${association || "(absent)"} is not trusted`).toEqual([]);
    }
  });

  test("FG-34 CONTROL: a trusted author's issue is still in the corpus", () => {
    for (const association of ["OWNER", "MEMBER", "COLLABORATOR"]) {
      expect(kept(trustedCorpus(page([trusted({ authorAssociation: association })])))).toHaveLength(1);
    }
  });

  // #2901: an accepted ADR's plan files its issues from this repository's
  // own workflow, so their author is `github-actions[bot]` with association
  // NONE. Dropping them meant a duplicate of a placed issue was never caught.
  /** A body the plan's own composer wrote, so a change to its footer reaches these cases. */
  const planBody = decomposedBody(
    {
      criterion: "CRC-B5",
      outcome: "`retryBudget` in lib/command-retry.ts: 144 of 234 over 5060.",
      files: ["lib/command-retry.ts"],
      milestone: null,
      blockedBy: [],
      line: 3,
    },
    "## Criteria this serves",
    "docs/adr/ADR-1-x.md",
  );
  const bot = { authorAssociation: "NONE", authorLogin: "github-actions[bot]", authorType: "Bot" };

  test("FG-290: an issue the plan filed as this repository's workflow bot is in the corpus", () => {
    const planIssue = trusted({ ...bot, body: planBody });
    expect(kept(trustedCorpus(page([planIssue]))), "the plan's own issue is compared against").toHaveLength(1);
  });

  test("#2905: a criterion successor the workflow bot filed is in the corpus, compared without its marker paragraph", () => {
    const body = `${SUCCESSOR_ISSUE_MARKER} when #1 closed. CRC-M1 is still unticked.\n\n## What must become true\n\n> the staleness check reads contents\n\n## Files this will change\n\nNot named yet.\n`;
    const [f] = kept(trustedCorpus(page([trusted({ ...bot, body })])));
    expect(f.body.startsWith("## What must become true")).toBe(true);
    // Not the bot's: dropped, as any other NONE author is.
    const r = trustedCorpus(page([trusted({ authorAssociation: "NONE", authorLogin: "someone", authorType: "User", body })]));
    expect(kept(r)).toHaveLength(0);
  });

  test("#2905 review: a successor is compared on its own text, CRLF or not, without the shared template", () => {
    const lf = `${SUCCESSOR_ISSUE_MARKER} when #1 closed. CRC-M1 is still unticked in \`specs/x.md\`.\n\n## What must become true\n\n> the staleness check reads contents\n\n## Files this will change\n\nNot named yet.\n\n## How we will know\n\nA test names CRC-M1; \`sync-sc-status\` ticks it.\n`;
    for (const body of [lf, lf.replace(/\n/g, "\r\n")]) {
      const [f] = kept(trustedCorpus(page([trusted({ ...bot, body })])));
      expect(f.body.startsWith("## What must become true")).toBe(true);
      expect(f.body).not.toContain("sync-sc-status");
      expect(f.body).not.toContain("specs/x.md");
    }
  });

  test("#2905 review: a successor whose own text cannot be told from the template is dropped unread, never compared whole", () => {
    const noBlank = `${SUCCESSOR_ISSUE_MARKER} when #1 closed. CRC-M1 is still unticked.\n## What must become true\n> the staleness check reads contents\n`;
    const noHeading = `${SUCCESSOR_ISSUE_MARKER} when #1 closed.\n\n## What must become true\n\n> x\n\n## How we will know\n\n\`sync-sc-status\`\n`;
    for (const body of [noBlank, noHeading]) {
      const r = trustedCorpus(page([trusted({ ...bot, body })]));
      expect(kept(r), body).toHaveLength(0);
      expect(r.dropped.map(d => d.reason)).toEqual(["planned-row-unread"]);
    }
  });

  test("FG-291 CONTROL: any other NONE author is still untrusted, and the drop names the bot rule", () => {
    for (const author of [
      { authorLogin: "dependabot[bot]", authorType: "Bot" },
      { authorLogin: "github-actions[bot]", authorType: "User" },
      { authorLogin: "stranger", authorType: "User" },
      {},
    ]) {
      const r = trustedCorpus(page([trusted({ authorAssociation: "NONE", body: planBody, ...author })]));
      expect(kept(r), `${JSON.stringify(author)} is not trusted`).toEqual([]);
      const drop = r.dropped.find(d => d.reason === "untrusted-author");
      expect(drop?.detail, "the drop says which bot would have been trusted").toContain("github-actions[bot]");
    }
  });

  // #2906 review: the pinned status issue is opened by the same bot, and its
  // text is rebuilt from the tracker — titles anybody can write included.
  test("FG-292: the bot's login alone trusts nothing: its status issue, or the plan's line quoted mid-line, stays out", () => {
    for (const body of [
      "<!-- rungate:status-view -->\n- [`retryBudget` in lib/command-retry.ts: 144 of 234 over 5060](https://x.invalid/1)",
      `- [${PLANNED_ISSUE_FOOTER}docs/adr/ADR-1-x.md\` \`retryBudget\` in lib/command-retry.ts](https://x.invalid/1)`,
    ]) {
      const r = trustedCorpus(page([trusted({ ...bot, body })]));
      expect(kept(r), body).toEqual([]);
      expect(r.dropped.map(d => d.reason)).toEqual(["untrusted-author"]);
    }
  });

  // #2906 review round 2: every planned body shares the template's three
  // file keys, so a sibling row sharing one file read as a duplicate.
  test("FG-294: a sibling row of one plan is not its duplicate, and a restated row still is", () => {
    const row = (criterion: string, outcome: string, files: string[]) => ({ criterion, outcome, files, milestone: null, blockedBy: [], line: 3 });
    const planned = (r: ReturnType<typeof row>) => decomposedBody(r, "## Criteria this serves", "docs/adr/ADR-9-plan.md");
    const filedA = trusted({ number: 41, title: "Gate reads plan rows", ...bot, body: planned(row("CRC-B5", "the gate reads plan rows", ["lib/issue-filing-gate.ts"])) });
    const siblingB = { id: "new", title: "Gate and client agree on authors", body: planned(row("CRC-B6", "the client and gate agree", ["lib/issue-filing-gate.ts", "lib/github.ts"])) };
    expect(duplicateCollisions(siblingB, kept(trustedCorpus(page([filedA]))))).toEqual([]);
    // CONTROL: a hand filing restating a planned row's own keys is still caught.
    const filedC = trusted({ number: 42, title: "Retry ceiling", ...bot, body: planned(row("CRC-B7", "`retryBudget` and `backoffCeiling` disagree", ["lib/command-retry.ts", "lib/retry-config.ts"])) });
    const restated = { id: "new", title: "Retry ceiling again", body: "`retryBudget` and `backoffCeiling` in lib/command-retry.ts and lib/retry-config.ts disagree." };
    expect(duplicateCollisions(restated, kept(trustedCorpus(page([filedC])))).map(c => c.id)).toEqual(["42"]);
  });

  // #2906 review round 3, Jason's option 1 (2026-11-27): a planned body
  // with CRLF line endings is still a planned body, cut at the same heading.
  test("FG-295: a planned body with CRLF line endings is trusted, and compared on its own row", () => {
    const row = (criterion: string, outcome: string, files: string[]) => ({ criterion, outcome, files, milestone: null, blockedBy: [], line: 3 });
    const crlf = (r: ReturnType<typeof row>) => decomposedBody(r, "## Criteria this serves", "docs/adr/ADR-9-plan.md").replace(/\n/g, "\r\n");
    const filedA = trusted({ number: 51, title: "Gate reads plan rows", ...bot, body: crlf(row("CRC-B5", "the gate reads plan rows", ["lib/issue-filing-gate.ts"])) });
    expect(kept(trustedCorpus(page([filedA]))), "a CRLF planned body is the plan's own filing").toHaveLength(1);
    const siblingB = { id: "new", title: "Gate and client agree on authors", body: crlf(row("CRC-B6", "the client and gate agree", ["lib/issue-filing-gate.ts", "lib/github.ts"])) };
    expect(duplicateCollisions(siblingB, kept(trustedCorpus(page([filedA])))), "the shared template is cut at its heading").toEqual([]);
  });

  // #2927: the gate's trust check, its corpus and consumer triage decided
  // "is this a planned issue" and "which text is its row" in three places that
  // read a body differently: two line splits, a whole-body fallback when the
  // template heading was edited, and a footer rule triage required and the
  // gate did not. One table of bodies, every reader, one answer per row. The
  // closed-issue count (#2953) reads the same function, so it is a column too.
  describe("#2927: the gate and triage read a planned body one way", () => {
    const row = { criterion: "CRC-B5", outcome: "the gate reads plan rows", files: ["lib/issue-filing-gate.ts"], milestone: null, blockedBy: [], line: 3 };
    const lf = decomposedBody(row, "## Criteria this serves", "docs/adr/ADR-9-plan.md");
    const footer = `${PLANNED_ISSUE_FOOTER}docs/adr/ADR-9-plan.md\` from a reviewed plan.`;
    const BODIES: Array<{ shape: string; body: string; gate: string; triage: string; closed: boolean }> = [
      { shape: "as the plan writes it", body: lf, gate: "compared on its row", triage: "planned from docs/adr/ADR-9-plan.md", closed: true },
      { shape: "CRLF line endings", body: lf.replace(/\n/g, "\r\n"), gate: "compared on its row", triage: "planned from docs/adr/ADR-9-plan.md", closed: true },
      {
        shape: "a template heading edited by hand (trailing space)",
        body: lf.replace("## How we will know\n", "## How we will know \n"),
        gate: "planned, not compared",
        triage: "planned from docs/adr/ADR-9-plan.md",
        closed: true,
      },
      // Review of #3046: a rule line edited by hand is still the rule. Read
      // exactly, the closed-issue count dropped a finished row and a re-run
      // of the plan filed it again.
      {
        shape: "the rule line edited by hand (trailing space)",
        body: lf.replace("\n---\n", "\n--- \n"),
        gate: "compared on its row",
        triage: "planned from docs/adr/ADR-9-plan.md",
        closed: true,
      },
      {
        shape: "the footer after a --- rule, with no template heading",
        body: `x\n\n---\n\n${footer}`,
        gate: "planned, not compared",
        triage: "planned from docs/adr/ADR-9-plan.md",
        closed: true,
      },
      // Review of #3046, round 2: the template heading is the last one above
      // the rule, so a row whose outcome is the heading's text keeps its
      // criterion and files, and a section appended after the footer that
      // repeats the heading does not pull the template into the row.
      {
        shape: "an outcome that is itself the heading's text",
        body: decomposedBody({ ...row, outcome: "## How we will know" }, "## Criteria this serves", "docs/adr/ADR-9-plan.md"),
        gate: "compared on its row",
        triage: "planned from docs/adr/ADR-9-plan.md",
        closed: true,
      },
      {
        shape: "a section appended after the footer repeats the heading",
        body: `${lf}\n\n## How we will know\n\nA note someone appended later.`,
        gate: "compared on its row",
        triage: "planned from docs/adr/ADR-9-plan.md",
        closed: true,
      },
      { shape: "the footer at the start of a line with no rule above it", body: `x\n\n${footer}`, gate: "untrusted", triage: "not planned", closed: false },
      { shape: "the footer quoted mid-line", body: `see ${footer}`, gate: "untrusted", triage: "not planned", closed: false },
    ];

    const gateReads = (body: string): string => {
      const r = trustedCorpus(page([trusted({ number: 61, ...bot, body })]));
      const found = kept(r);
      if (found.length === 1) {
        if (found[0].body === body) return "compared whole";
        if (found[0].body.includes("sync-sc-status")) return "compared with the shared template";
        // Its row is the text above the template: the outcome, the criterion and the files.
        return found[0].body.includes("CRC-B5") && found[0].body.includes("`lib/issue-filing-gate.ts`") ? "compared on its row" : "compared on a cut row";
      }
      const why = r.dropped.map(d => d.reason).join(",");
      return why === "untrusted-author" ? "untrusted" : why === "planned-row-unread" ? "planned, not compared" : `dropped: ${why}`;
    };
    const triageReads = (body: string): string => {
      const plan = plannedFrom(body);
      return plan === null ? "not planned" : `planned from ${plan}`;
    };
    // The same body closed as completed by the plan's bot: counted as finished work, or not.
    const closedReads = (body: string): boolean =>
      closedIssueCounts({ state_reason: "completed", author_association: "NONE", user_login: PLAN_BOT_LOGIN, user_type: "Bot", body });

    test("#2927: every body gets the same answer from the gate, from triage and from the closed-issue count", () => {
      const read = BODIES.map(b => ({ shape: b.shape, gate: gateReads(b.body), triage: triageReads(b.body), closed: closedReads(b.body) }));
      expect(read).toEqual(BODIES.map(b => ({ shape: b.shape, gate: b.gate, triage: b.triage, closed: b.closed })));
      // One answer on whether it is planned: the gate trusts a bot's body exactly
      // when triage leaves it and the closed-issue count counts it.
      for (const r of read) {
        expect(r.gate === "untrusted", r.shape).toBe(r.triage === "not planned");
        expect(r.closed, r.shape).toBe(r.triage !== "not planned");
      }
    });

    test("#2927: a planned body whose template heading cannot be found is named, with the heading, and never compared whole", () => {
      const r = trustedCorpus(page([trusted({ number: 62, ...bot, body: BODIES[2].body })]));
      expect(kept(r)).toEqual([]);
      const drop = r.dropped.find(d => d.reason === "planned-row-unread");
      expect(drop?.id).toBe("62");
      expect(drop?.detail).toContain("## How we will know");
      expect(drop?.detail).toContain("docs/adr/ADR-9-plan.md");
    });

    // Two readers with the same rule agree on every body, so no behavioural
    // row can tell a reader that kept its own copy from one that reads the
    // shared function (`.claude/rules/checks-must-be-able-to-fail.md`, two
    // deciders that agree). The property is structural, so it is asserted so.
    test("#2927: neither the gate nor triage keeps a rule of its own: both call readPlannedIssue and spell neither the rule nor the footer test", () => {
      for (const f of ["consumer-triage.ts", "issue-filing-gate.ts"]) {
        const src = readFileSync(join(REPO, "lib", f), "utf-8");
        expect(src, f).toContain("readPlannedIssue(");
        expect(src, f).not.toMatch(/isPlannedIssueBody|plannedRowText|startsWith\(PLANNED_ISSUE_FOOTER\)/);
        expect(src, f).not.toContain(String.raw`"\n---\n"`);
      }
    });
  });

  test("FG-35: one issue cannot name enough to match everything", () => {
    const stuffed = Array.from({ length: MAX_KEYS_PER_EXISTING_ISSUE + 10 }, (_, i) => `\`symbolNumber${i}\``).join(" ");
    expect(kept(trustedCorpus(page([trusted({ body: stuffed })]))), "over the cap, so dropped whole").toEqual([]);
    expect(kept(trustedCorpus(page([trusted()]))), "an ordinary issue is unaffected").toHaveLength(1);
  });

  test("FG-38: the cap applies to the FIXTURE corpus too, which FG-35 cannot see", async () => {
    // FG-35 drives `trustedCorpus`. The fixture path reaches the same
    // predicate through `asFindings`, a different call site that no case
    // exercised — so mutating the predicate reddened one of the two readers
    // and the other went green having witnessed nothing. The two differ in
    // the author filter, which is why they are two readers and not one.
    const stuffed = Array.from({ length: MAX_KEYS_PER_EXISTING_ISSUE + 10 }, (_, i) => `\`fixtureSymbol${i}\``).join(" ");
    const file = join(scratch, "fixture-corpus.json");
    const read = async (body: string) => {
      writeFileSync(file, JSON.stringify([{ number: 77, title: "a fixture issue", body }]));
      const prior = process.env.RUNGATE_OPEN_FINDINGS;
      process.env.RUNGATE_OPEN_FINDINGS = file;
      try {
        return await openFindings(scratch);
      } finally {
        if (prior === undefined) delete process.env.RUNGATE_OPEN_FINDINGS;
        else process.env.RUNGATE_OPEN_FINDINGS = prior;
      }
    };
    const over = await read(stuffed);
    expect(over.reading, "the one row was dropped, so the set was never compared").toBe("UNMEASURED");
    expect(over.dropped.map(d => d.reason)).toEqual(["over-key-cap"]);
    const ordinary = await read("`retryBudget` in lib/command-retry.ts: 144 of 234.");
    expect(
      ordinary.reading === "MEASURED" ? ordinary.findings : [],
      "an ordinary fixture row is unaffected — this is the control that fails if the reader broke",
    ).toHaveLength(1);
  });

  // ── class 4: a refusal must not take novel siblings with it ──
  test("FG-36 BASELINE: a command whose filings are ALL duplicates is refused", async () => {
    const r = runHook(HOOK, `${DUPLICATE_FILING} && ${DUPLICATE_FILING}`);
    expect(r.blocked).toBe(true);
    expect(r.reason).toContain("DUPLICATE");
  });

  test("FG-37: one duplicate beside a novel finding blocks, and the novel one is NAMED", async () => {
    // **This row asserted the opposite until FG-45 below.** It read "one
    // duplicate beside a novel finding does NOT take it down", which made
    // batching a refused filing with a clean one the cheapest way past the
    // arbiter. The concern behind it was right and is answered by naming the
    // clean clause in the refusal rather than by letting the command run —
    // see the FG-45 block for the argument and the measurement.
    const start = ledgerRows().length;
    const r = runHook(HOOK, `${DUPLICATE_FILING} && ${NOVEL_FILING}`);
    expect(r.blocked).toBe(true);
    expect(r.reason, "the refusal still names the duplicate").toContain("DUPLICATE");
    // Both rows still reach the ledger, and the two reasons they did not
    // reach the TRACKER are different facts: the first clause was refused,
    // the second only had the misfortune of sharing a command with it
    // (#1344). `null` here until then, which said it was filed.
    const added = ledgerRows().slice(start);
    expect(added.map(x => x.withheldBy)).toEqual(["DUPLICATE", COMMAND_BLOCKED]);
  });
});

/**
 * The `blocking` predicate: a refused filing must not ride through on a clean
 * sibling.
 *
 * ## The defect
 *
 * `filingGate` blocked only when `rows.every(r => !r.emitted)` — when NOTHING
 * in the command was clean. So one duplicate batched with one novel finding
 * was **ALLOWED**, and the refusal was downgraded to a note. The cheapest way
 * past the arbiter was to put a refused filing in the same `&&` chain as a
 * clean one, and a gate with a one-clause bypass is worse than no gate
 * because it reads as working.
 *
 * `emitted` is `verdict.outcome !== "REFUSE" || overridden`, so it is also
 * true for an **UNMEASURED** row. A single unreadable `--body-file` beside any
 * number of duplicates therefore allowed the whole command: a broken
 * adjudicator was a bypass as well as a note, which is the one thing the
 * UNMEASURED policy in this file's header exists to prevent.
 *
 * ## Why blocking is affordable now, when the comment said it was not
 *
 * The argument for `every` was real: a hook's one lever is the whole Bash
 * command, so blocking a mixed command takes novel findings down with a
 * duplicate, and that is the direction this gate must never fail in. What it
 * did not price is that nothing is lost by blocking if the refusal **names
 * the clauses that were clean**. The agent withdraws the refused one and
 * re-runs the rest in one step; the ledger has held every row, clean and
 * refused, since #1261. A finding deferred by one command is not a finding
 * silenced — a finding filed alongside a duplicate was never adjudicated at
 * all, which is the state the old predicate produced.
 *
 * ## What every row in FG-36/FG-37 held fixed
 *
 * Both pre-existing rows drove a command whose clauses were all REFUSE or a
 * mix of REFUSE and ALLOW. Neither drove a mix of REFUSE and **UNMEASURED**,
 * which is the input the `emitted` spelling and the `refusals` spelling
 * disagree on and the only one that separates "block when nothing was clean"
 * from "block when anything refused" at the boundary. FG-47 is that row —
 * the seventh shape in `.claude/rules/checks-must-be-able-to-fail.md`.
 */
describe("a refused filing does not ride through on a clean sibling", () => {
  /** An UNMEASURED filing: the body file does not exist, so nothing was read. */
  const UNMEASURED_FILING =
    'gh issue create --title "pullRequestCache is never invalidated" ' +
    `--body-file ${join(tmpdir(), "rg-filing-gate-absent-body-file.md")}`;

  test("FG-45 BASELINE: a duplicate batched with a novel finding BLOCKS the command", () => {
    const r = runHook(HOOK, `${DUPLICATE_FILING} && ${NOVEL_FILING}`);
    expect(r.blocked, "the duplicate rode through on the clean sibling").toBe(true);
  });

  test("FG-46: the refusal NAMES the clean clause, so re-running it costs one step", () => {
    // The half that makes blocking affordable. Without it this is the fix the
    // original comment argued against, and the novel finding is lost.
    const r = runHook(HOOK, `${DUPLICATE_FILING} && ${NOVEL_FILING}`);
    expect(r.blocked).toBe(true);
    expect(r.reason, "the clean clause must be named verbatim").toContain(
      "pullRequestCache is never invalidated",
    );
    expect(r.reason, "and counted, so the agent knows how many to re-run").toContain("1 of 2");
  });

  test("FG-47: a duplicate beside an UNMEASURED filing blocks — `emitted` said allow", () => {
    // The input FG-36 and FG-37 both held fixed. `emitted` is true for an
    // UNMEASURED row, so under `rows.every(r => !r.emitted)` ONE unreadable
    // body file allowed any number of duplicates beside it.
    const r = runHook(HOOK, `${DUPLICATE_FILING} && ${UNMEASURED_FILING}`);
    expect(r.blocked).toBe(true);
    expect(r.reason).toContain("DUPLICATE");
  });

  test("FG-48 CONTROL: a clean filing is still allowed, and a second is capped BY NAME", () => {
    // The control against the cheapest wrong fix for the three rows above —
    // block whenever there is more than one clause, or block unconditionally.
    //
    // **This row changed shape when the cap landed (#1595), and the subject
    // survived it.** `FILINGS_PER_RUN` is 1, so a run's second clean filing
    // IS now refused and the old assertion was measuring a property the
    // project deliberately gave up. What it was really guarding is that a
    // clean filing is not refused for being in company — so the halves are
    // now asserted apart: one clean filing runs with nothing to say, and in
    // a two-clause command the first clause still clears on its own merits
    // while the second is refused by a NAMED mechanism rather than by a
    // blanket rule about clause counts.
    const alone = runHook(HOOK, NOVEL_FILING);
    expect(alone.blocked, "a clean filing runs").toBe(false);
    expect(alone.payload?.systemMessage ?? null, "with nothing to say about it").toBe(null);

    const start = ledgerRows().length;
    const pair = runHook(HOOK, `${NOVEL_FILING} && ${SAME_SYMBOL_NEW_READING}`);
    const added = ledgerRows().slice(start);
    expect(added.map(x => x.refusal), "the first clause is clean on its own merits").toEqual([
      null,
      "OVER_CAP",
    ]);
    expect(pair.reason, "and the refusal names the cap, never the clause count").toContain("cap is 1");
    // Two `runHook` spawns share this budget (#4596). Measured on an idle
    // laptop: this whole case 0.72-0.73 s warm (3 runs), so ~0.35 s a spawn;
    // a bare cold spawn of the hook 2.8-3.3 s (only the first spawn of a file
    // run is cold, but a loaded runner can make both so). Main's CI run 49192887994 timed
    // this case out at 5,015 ms on a loaded runner. 15 s is 20x the warm case
    // and 2.3x two cold spawns, the budget FG-14 holds for its 8 spawns. The
    // other cases that spawn the hook twice or more carry it too.
  }, 15_000);

  test("FG-49 CONTROL: an UNMEASURED filing ALONE is allowed, loudly", () => {
    // Separates "UNMEASURED no longer excuses a sibling" from "UNMEASURED now
    // refuses", which would make a broken adjudicator a gag on the tracker.
    const r = runHook(HOOK, UNMEASURED_FILING);
    expect(r.blocked).toBe(false);
    expect(r.payload?.systemMessage ?? "").toContain("UNMEASURED");
  });

  test("FG-50 CONTROL: an overridden duplicate still clears its own clause", () => {
    // An override is a decision somebody made and recorded. It must survive
    // the stricter predicate, or the label stops meaning anything.
    //
    // The command no longer runs, and the reason is the SIBLING being over
    // the cap rather than anything about the override (#1595) — so the
    // assertion moved from the command's verdict to the overridden clause's
    // own row, which is where the property always lived. A row that is
    // `overridden` with `emitted` cleared by `markBlockedCommand` is a
    // waiver that worked inside a command that was stopped for another
    // reason, and that is exactly the state this row exists to protect.
    const start = ledgerRows().length;
    runHook(HOOK, `${DUPLICATE_FILING} --label ${FILING_OVERRIDE_LABEL} && ${NOVEL_FILING}`);
    const added = ledgerRows().slice(start);
    expect(added.map(x => x.overridden), "the label still waives the duplicate").toEqual([
      true,
      false,
    ]);
    expect(added.map(x => x.refusal)).toEqual(["DUPLICATE", "OVER_CAP"]);
    expect(added[0].disposition, "and the waived clause is still routed to the tracker").toBe("ISSUE");
  });

});

/**
 * A corpus that filtered to nothing is UNMEASURED, not a clean tracker.
 *
 * ## The defect
 *
 * `openFindings` read the tracker, dropped every issue whose
 * `authorAssociation` is untrusted and every issue over the key cap, and
 * returned the remainder as a list. **A non-empty issue list that filters
 * down to empty was byte-indistinguishable from a tracker with nothing on
 * it**, and the gate ALLOWed on the strength of a comparison it never made.
 *
 * Each filter is individually argued to fail in the safe direction — a
 * duplicate reaches the tracker, never a real finding silenced — and that
 * argument is about ONE issue being dropped. It does not survive
 * composition: when the filters take everything, the gate is not erring
 * toward letting a duplicate through, it is reporting a reading it did not
 * take. A filter with a bug in it reads exactly the same.
 *
 * ## What `null` cost, and why it is gone
 *
 * Carrying the reason required a channel, and `null` had none. A second
 * channel beside `null` would have been two spellings of UNMEASURED — two
 * deciders for one question, the fourth shape — so `null` was collapsed into
 * the `UNMEASURED` arm of `CorpusReading`, which carries its own `why`. That
 * matters beyond tidiness: `adjudicateFiling` used to COMPOSE the sentence
 * *"the open-issue set could not be read"* for every `null`, and that
 * sentence is false for a corpus that was read perfectly well and then
 * emptied by our own filters. This file already paid for a reason that was
 * false for the input it was emitted on, in the `--body-file` arm FG-17
 * covers.
 *
 * ## What every pre-existing row held fixed
 *
 * FG-33, FG-34, FG-35 and FG-38 each hand the corpus readers **one issue**.
 * With one issue, "the filters dropped it" and "the tracker was empty" have
 * the same consequence for the caller, so none of them can see the
 * composition — the seventh shape in
 * `.claude/rules/checks-must-be-able-to-fail.md`. The rows below vary that
 * axis: two issues both dropped, and two issues of which one survives.
 *
 * ## Measured, not inferred: the harness's own filing identity
 *
 * The allowlist eating its own corpus was the worst case, and it does not
 * happen. Read from the live tracker on 2026-10-23,
 * `repos/hornjason/pai-harness/issues?state=open`, pull requests excluded:
 * **35 of 35 open issues report `author_association: OWNER`**, which is in
 * `TRUSTED_ASSOCIATIONS`. The author filter currently drops nothing. It is
 * not asserted here, because a case that calls the GitHub API measures a
 * network rather than this code.
 */
describe("a corpus every filter emptied is UNMEASURED, not a clean tracker", () => {
  const issue = (over: Partial<OpenIssue> = {}): OpenIssue => ({
    number: 1,
    title: "retryBudget gives up early",
    body: "`retryBudget` in lib/command-retry.ts: 144 of 234 over 5060.",
    authorAssociation: "OWNER",
    ...over,
  });
  const stuffed = Array.from(
    { length: MAX_KEYS_PER_EXISTING_ISSUE + 10 },
    (_, i) => `\`stuffedSymbol${i}\``,
  ).join(" ");

  test("FG-52 BASELINE: two issues, both filtered out, is UNMEASURED and not an empty corpus", () => {
    const r = trustedCorpus(page([
      issue({ number: 10, authorAssociation: "NONE" }),
      issue({ number: 11, body: stuffed }),
    ]));
    expect(r.reading).toBe("UNMEASURED");
  });

  test("FG-53: the reading names every dropped issue and the filter that took it", () => {
    // A reason that does not say what was dropped is a reason nobody can act
    // on, and the two filters need different repairs — one is a trust
    // decision, the other is an issue to split up.
    const r = trustedCorpus(page([
      issue({ number: 10, authorAssociation: "NONE" }),
      issue({ number: 11, body: stuffed }),
    ]));
    expect(r.dropped.map(d => [d.id, d.reason])).toEqual([
      ["10", "untrusted-author"],
      ["11", "over-key-cap"],
    ]);
    const why = r.reading === "UNMEASURED" ? r.why : "";
    expect(why).toContain("#10");
    expect(why).toContain("#11");
    expect(why, "the association that failed, so the reader can check it").toContain("NONE");
    expect(why, "and the cap, which is the other repair").toContain(
      String(MAX_KEYS_PER_EXISTING_ISSUE),
    );
  });

  test("FG-54 CONTROL: a GENUINELY empty tracker is MEASURED, and allows", () => {
    // The row that stops the fix becoming "an empty corpus always refuses",
    // which would make a project with no open issues unable to file anything.
    const r = trustedCorpus(page([]));
    expect(r.reading).toBe("MEASURED");
    expect(r.reading === "MEASURED" ? r.findings : null).toEqual([]);
    expect(r.dropped).toEqual([]);
  });

  test("FG-55 CONTROL: one survivor among two is MEASURED, and the drop is still reported", () => {
    // The other side of the axis. A partial filter is a reading, and the
    // caller is told it read a smaller tracker than the one that exists.
    const r = trustedCorpus(page([issue({ number: 10, authorAssociation: "NONE" }), issue({ number: 11 })]));
    expect(r.reading).toBe("MEASURED");
    expect(r.reading === "MEASURED" ? r.findings.map(f => f.id) : null).toEqual(["11"]);
    expect(r.dropped.map(d => d.id), "the drop survives a successful read").toEqual(["10"]);
  });

  test("FG-56: end to end, a filing against an emptied corpus is UNMEASURED at the hook", () => {
    // The production path, not the unit. Under the defect the hook ALLOWed
    // and said nothing; the filing was adjudicated against a comparison that
    // never happened.
    const file = join(scratch, "emptied-corpus.json");
    writeFileSync(
      file,
      JSON.stringify([{ number: 77, title: "a stuffed fixture issue", body: stuffed }]),
      "utf-8",
    );
    const r = runHook(HOOK, NOVEL_FILING, { RUNGATE_OPEN_FINDINGS: file });
    expect(r.blocked, "UNMEASURED allows — a broken adjudicator is not a gag").toBe(false);
    const said = r.payload?.systemMessage ?? "";
    expect(said, "but it says so").toContain("UNMEASURED");
    expect(said, "and names what emptied it").toContain("#77");
  });

  test("FG-57 CONTROL: a partial drop is reported even when the filing is ALLOWED", () => {
    // Separates "the gate noticed the drop" from "the gate refused". Two
    // rows, one kept, one over the cap: the filing runs and the note still
    // says the dedupe read a smaller tracker than exists.
    const file = join(scratch, "partial-corpus.json");
    writeFileSync(
      file,
      JSON.stringify([
        { number: 77, title: "a stuffed fixture issue", body: stuffed },
        { number: 78, title: "an ordinary fixture issue", body: "`someOtherSymbol` in lib/x.ts." },
      ]),
      "utf-8",
    );
    const r = runHook(HOOK, NOVEL_FILING, { RUNGATE_OPEN_FINDINGS: file });
    expect(r.blocked).toBe(false);
    const said = r.payload?.systemMessage ?? "";
    expect(said).toContain("filtered out of the comparison set");
    expect(said).toContain("#77");
    expect(said, "the surviving row is not reported as a drop").not.toContain("#78");
  });

  test("FG-60: the drop is reported when the command is REFUSED, and it names the filter", () => {
    // `corpusDropNote` had exactly ONE case binding it — FG-57, which drives
    // the ALLOWED path and asserts only the id. The battery is what showed
    // that: M3 (stop pushing the note) was predicted to redden three rows and
    // reddened one. FG-53 and FG-55 read the `dropped` array directly and
    // never reach the rendered note, so a row that came back LOWER than
    // predicted is the whole evidence the path was thin.
    //
    // Two things here that FG-57 cannot see. **A refusal computed against a
    // short corpus is where the shortfall matters most** — the agent is being
    // told its finding is already filed, by a comparison that did not read
    // the whole tracker — and `notes` travels independently of `refusal`, so
    // nothing asserted the two arrive together. And the REASON is the
    // actionable half: "#77 was dropped" is not something anyone can act on
    // until it says which filter took it.
    const file = join(scratch, "blocked-partial-corpus.json");
    writeFileSync(
      file,
      JSON.stringify([
        { number: 77, title: "a stuffed fixture issue", body: stuffed },
        { number: 900, title: "retryBudget gives up early", body: DUPLICATE_BODY },
      ]),
      "utf-8",
    );
    const r = runHook(HOOK, DUPLICATE_FILING, { RUNGATE_OPEN_FINDINGS: file });
    // The premise, asserted rather than assumed: this command really is
    // refused. If the surviving row stopped matching, the case would still
    // see the note and would be green about nothing.
    expect(r.blocked, "the surviving row must still collide, or this proves nothing").toBe(true);
    // `reason` and not `systemMessage`: a `decision: "block"` payload has one
    // text field and it is `reason`, so that is the only channel a refused
    // command has. The `blocked` premise above pins which path produced this
    // string, so the helper's fallback across the two fields cannot make the
    // case green on the path it is not testing.
    const said = r.reason;
    expect(said, "a refusal does not suppress the drop note").toContain("filtered out of the comparison set");
    // Scoped to the note's own paragraph, not to `reason` as a whole. The
    // refusal and the note are concatenated into the one text field a block
    // payload has, and `#900` is named by the REFUSAL — it is the issue the
    // surviving row collided with. Asserting `not.toContain("#900")` over the
    // whole string tests the refusal's wording, which is a different check
    // that would redden every time that sentence is reworded.
    const note = said.split("\n\n").find(p => p.includes("filtered out of the comparison set")) ?? "";
    expect(note).toContain("#77");
    expect(note, "the filter that took it, not just that something went").toContain("over-key-cap");
    expect(note, "the row that survived and caused the refusal is not a drop").not.toContain("#900");
  });
});

describe("the ledger carries every row of a blocked command", () => {
  test("FG-58: a blocked command still records every row, clean ones included", () => {
    // The ledger is what makes the block affordable: nothing is withheld with
    // no artefact anywhere, which is the failure the old predicate avoided.
    //
    // `emitted` is FALSE for both rows since #1344: the hook refused the whole
    // Bash command, so neither clause reached the tracker. "Recorded as clean"
    // now lives where it belongs — in `disposition` and in `withheldBy`, which
    // say the second clause was fine and was never attempted. FG-90 below is
    // the case for that distinction; this row holds the population at two.
    const start = ledgerRows().length;
    runHook(HOOK, `${DUPLICATE_FILING} && ${NOVEL_FILING}`);
    const added = ledgerRows().slice(start);
    expect(added).toHaveLength(2);
    expect(
      added.map(x => x.emitted),
      "a blocked command filed nothing, so no row of it reached the tracker",
    ).toEqual([false, false]);
    expect(
      added.map(x => x.disposition),
      "the clean row is still recorded as clean — ISSUE is the routing decision",
    ).toEqual(["DROP", "ISSUE"]);
  });
});

/**
 * #1344 — a blocked command filed nothing, and the ledger has to say so.
 *
 * ## The defect
 *
 * Rows are written clause by clause, BEFORE the command-level `blocking` is
 * computed. #1338 made a refused clause block the whole command; the rows
 * already written still read `emitted: true` for every clause that was clean
 * on its own merits. Nothing was filed — a hook's one lever is the whole Bash
 * command and it refused it — so the ledger overcounted filings by one row
 * per clean clause of every blocked mixed command.
 *
 * ## Why an overcount here is not a rounding error
 *
 * This ledger is the only record of what the arbiter considered, and the
 * arbiter refuses filings as duplicates on the strength of it. A count that is
 * high for a STRUCTURAL reason is worse than no count, because no reader can
 * tell it apart from a true one — and the direction it is wrong in is toward
 * making the arbiter more confident than its evidence supports, which
 * suppresses real findings.
 *
 * ## Three states, kept apart, and each one asserted
 *
 * | state | `emitted` | `disposition` | `withheldBy` |
 * |---|---|---|---|
 * | reached the tracker | `true` | `ISSUE` | `null` |
 * | refused on its own merits | `false` | `DROP` | its own `ArbiterRefusal` |
 * | clean, and never attempted | `false` | `ISSUE` | `COMMAND_BLOCKED` |
 *
 * `disposition` stays `ISSUE` on the third row deliberately, and that is the
 * arbiter's own precedent rather than a second vocabulary: `arbitrateBatch`
 * writes `disposition: verdict.disposition` beside
 * `withheldBy: "BATCH_UNMEASURED"` for a candidate that was fine while its
 * batch was not. `disposition` is the adjudication's routing decision;
 * `emitted` is whether it reached a reader. Collapsing the third row into
 * `DROP` would lose the one fact that separates it from the second — that
 * nothing was wrong with it — which is the fact `cleanClauseNote` is built on,
 * and the fact an agent needs in order to re-run the clause.
 *
 * ## The fourth state this does NOT add, named rather than left out
 *
 * `emitted: true` means *the hook allowed the command*, which is a prediction
 * and not an observation: a `gh` that then fails on auth, on the network or on
 * a rate limit files nothing and leaves a row saying it did. This gate runs
 * `PreToolUse` and cannot see the outcome, so that remains **UNMEASURED by
 * this ledger** — named here so nobody reads `emitted: true` as a receipt.
 * Closing it needs a `PostToolUse` reading, which is not this issue.
 *
 * ## The cheapest wrong fix, named
 *
 * Flip `emitted` on the rows **before** `cleanClauseNote` is built. The count
 * goes right, and the refusal stops naming the clauses the agent has to
 * re-run — which is the half that makes blocking a mixed command affordable
 * at all (#1338). FG-94 is red under it, and M2 below is it applied.
 *
 * ## What was broken to prove it, run and counted
 *
 * Over this file (96 tests). Every row's failing SET was predicted before the
 * battery ran, not just its count, and **the baseline row was read first** —
 * `bun` writes its summary to stderr, so a reader parsing stdout alone makes
 * every row below unreadable.
 *
 * | Row | Predicted | Measured |
 * |---|---|---|
 * | **baseline** — unmutated | 96 pass, 0 fail | **96 pass, 0 fail** |
 * | M1 `markBlockedCommand` short-circuited to `rows.map(r => ({...r}))` — the genuine pre-#1344 accounting | 6: FG-37, FG-58, FG-90, FG-92, FG-95, FG-96 | **6 of 96, exactly that set** |
 * | M2 the cheapest wrong fix: `clean` read from the MARKED rows, so the note empties | 2: FG-46, FG-94 | **2 of 96, exactly that set** |
 * | M3 `COMMAND_BLOCKED` collapsed to `"DUPLICATE"` — the third state folded into the second | 1: FG-92 | **1 of 96, exactly that set** |
 *
 * **M3 is 1 and not 4 on purpose, and it is the row worth reading.** FG-90,
 * FG-95 and FG-37 compare against the exported constant, so they agree with
 * the mutant by construction — two deciders that agree
 * (`.claude/rules/checks-must-be-able-to-fail.md`, fourth shape). FG-92 is
 * the only case that spells `"DUPLICATE"` on one side and reads the constant
 * on the other, and asserts the two values are DISTINCT. Delete FG-92 and
 * nothing in this file notices the two states being merged.
 *
 * Before believing M1, the input on which mutant and original differ, run
 * rather than assumed — `${DUPLICATE_FILING} && ${NOVEL_FILING}`, the second
 * row:
 *
 * ```
 * mutant:   emitted=true  disposition=ISSUE withheldBy=null
 * original: emitted=false disposition=ISSUE withheldBy="COMMAND_BLOCKED"
 * ```
 *
 * and for M2, the same input: the refusal contains `1 of 2` on the original
 * and does not on the mutant.
 *
 * None of the three is left in the tree; all were run and reverted, and
 * `lib/issue-filing-gate.ts` was confirmed byte-identical afterwards by
 * sha256.
 */
describe("FG-90..FG-96: a blocked command filed nothing (#1344)", () => {
  /**
   * Read from the one declaring position rather than re-spelled here. A
   * second literal would be a case that agrees with itself: rename the
   * constant in `lib/` and this file would go on asserting the old string
   * against a ledger that had stopped writing it.
   */
  const BLOCKED = COMMAND_BLOCKED;

  /** One duplicate (refused) and one novel finding (clean). Blocked. */
  const MIXED = `${DUPLICATE_FILING} && ${NOVEL_FILING}`;
  /** Two novel findings. Allowed — the positive control. */
  const ALL_CLEAN = `${NOVEL_FILING} && ${SAME_SYMBOL_NEW_READING}`;

  test("FG-90: a blocked command records its CLEAN clause as not emitted", () => {
    const start = ledgerRows().length;
    const r = runHook(HOOK, MIXED);
    // The premise, asserted rather than assumed. A command that stopped being
    // refused would make every assertion below true about nothing.
    expect(r.blocked, "the command must actually be blocked, or this proves nothing").toBe(true);
    const [refused, clean] = ledgerRows().slice(start);
    expect(clean?.title, "the second row is the novel finding").toBe(
      "pullRequestCache is never invalidated",
    );
    expect(clean?.emitted, "nothing was filed: the hook refused the whole command").toBe(false);
    expect(clean?.withheldBy, "and the reason is the command, not the clause").toBe(BLOCKED);
    expect(refused?.emitted, "the refused clause was already right").toBe(false);
  });

  test("FG-91 POSITIVE CONTROL: a clean command still records an emitted row", () => {
    // Without this, a fix that marked every row `emitted: false` would pass
    // FG-90 and zero the ledger, and no case in this file would see it.
    //
    // ONE clause since the cap landed (#1595): `ALL_CLEAN` is two clean
    // filings and `FILINGS_PER_RUN` is 1, so the second is now `OVER_CAP`
    // and the command no longer runs. The property this row guards needs a
    // row that IS emitted, not two of them — a zeroing fix still fails it.
    const start = ledgerRows().length;
    const r = runHook(HOOK, NOVEL_FILING);
    expect(r.blocked, "a clean filing in a fresh run must still run").toBe(false);
    const added = ledgerRows().slice(start);
    expect(added).toHaveLength(1);
    expect(added.map(x => x.emitted)).toEqual([true]);
    expect(added.map(x => x.withheldBy)).toEqual([null]);
    expect(added.map(x => x.disposition)).toEqual(["ISSUE"]);
  });

  test("FG-142: ALL_CLEAN is two clean filings, and the cap is what stops it", () => {
    // The half FG-91 gave up, kept rather than deleted: `ALL_CLEAN` really
    // is two clauses neither of which is refused on its own merits, and the
    // only thing standing between it and two issues is `FILINGS_PER_RUN`.
    // Without this row, FG-91 narrowing to one clause would look like the
    // fixture having always been one.
    const start = ledgerRows().length;
    runHook(HOOK, ALL_CLEAN);
    const added = ledgerRows().slice(start);
    expect(added).toHaveLength(2);
    expect(added.map(x => x.refusal)).toEqual([null, "OVER_CAP"]);
  });

  test("FG-92: the two withholdings are distinguishable inside one command", () => {
    // `DUPLICATE` and `COMMAND_BLOCKED` are the two reasons a row of a blocked
    // mixed command did not reach the tracker, and they are opposite facts:
    // the first says the clause was wrong, the second says only that its
    // sibling was. One value for both would make the ledger unable to say
    // which clauses an agent should re-run.
    const start = ledgerRows().length;
    runHook(HOOK, MIXED);
    const added = ledgerRows().slice(start);
    expect(added.map(x => x.withheldBy)).toEqual(["DUPLICATE", BLOCKED]);
    expect(new Set(added.map(x => x.withheldBy)).size, "two reasons, not one").toBe(2);
    expect(
      added[1]?.refusal,
      "the clean clause carries no refusal of its own — it was never refused",
    ).toBeNull();
    expect(added[0]?.refusal, "the refused one does").toBe("DUPLICATE");
  });

  test("FG-93: `emitted` and `withheldBy` are one fact, on every row of both commands", () => {
    // The invariant `test/finding-arbiter.test.ts` holds over `CandidateRecord`,
    // asserted over the rows this writer produces. Two row shapes, one reader.
    const start = ledgerRows().length;
    runHook(HOOK, MIXED);
    runHook(HOOK, ALL_CLEAN);
    const added = ledgerRows().slice(start);
    expect(added).toHaveLength(4);
    for (const row of added) {
      expect(row.emitted, `${row.title}: withheldBy is null exactly when it reached the tracker`)
        .toBe(row.withheldBy === null);
    }
  }, 15_000);

  test("FG-94: the refusal still NAMES and COUNTS the clean clause", () => {
    // The cheapest wrong fix is to flip `emitted` before `cleanClauseNote` is
    // built, which empties the note: `clean` is `rows.filter(r => r.emitted)`.
    // The count then reads "0 of 2" and the agent is told nothing about what
    // to re-run, which is the whole of what made blocking affordable (#1338).
    const r = runHook(HOOK, MIXED);
    expect(r.blocked).toBe(true);
    expect(r.reason, "the clean clause is still named verbatim").toContain(
      "pullRequestCache is never invalidated",
    );
    expect(r.reason, "and still counted").toContain("1 of 2");
  });

  test("FG-95: an OVERRIDDEN clause a sibling blocked is withheld by the command", () => {
    // An override says a refusal was waived, not that the command ran. When a
    // different clause blocks, the overridden one reached the tracker exactly
    // as little as the clean one did — and the override stays on the row, so
    // an override that was right is still evidence.
    const start = ledgerRows().length;
    const r = runHook(
      HOOK,
      `${DUPLICATE_FILING} --label ${FILING_OVERRIDE_LABEL} && ${DUPLICATE_FILING}`,
    );
    expect(r.blocked, "the un-overridden duplicate must still refuse").toBe(true);
    const added = ledgerRows().slice(start);
    expect(added).toHaveLength(2);
    expect(added[0]?.overridden, "the first clause carried the label").toBe(true);
    expect(added[0]?.emitted, "and still filed nothing").toBe(false);
    expect(added[0]?.withheldBy).toBe(BLOCKED);
    expect(added[0]?.refusal, "its own refusal is recorded beside the override").toBe("DUPLICATE");
    expect(added[1]?.withheldBy, "the clause that blocked is withheld on its own merits")
      .toBe("DUPLICATE");
  });

  test("FG-96: `markBlockedCommand` touches the emitted rows and only those", () => {
    // The unit half of the chain. The five rows above establish that the hook
    // reaches this binding; this one establishes what the binding does, over
    // an input the hook cannot easily be made to produce — a row that was
    // already withheld, which must come back byte-identical rather than
    // having its reason overwritten by the command's.
    const row = (over: Partial<FilingLedgerRow>): FilingLedgerRow => ({
      at: "2026-10-24T00:00:00.000Z",
      key: "b/0",
      id: "new",
      title: "t",
      symptomHash: "h",
      category: "correctness",
      severity: null,
      disposition: "ISSUE",
      refusal: null,
      emitted: true,
      withheldBy: null,
      jury: null,
      duplicateOf: [],
      overridden: false,
      refiledAfter: null,
      exemption: null,
      run: null,
      ...over,
    });
    const refused = row({
      disposition: "DROP",
      refusal: "DUPLICATE",
      emitted: false,
      withheldBy: "DUPLICATE",
      duplicateOf: ["#900"],
    });
    const cleanRow = row({});
    const [a, b] = markBlockedCommand([refused, cleanRow]);
    expect(a, "an already-withheld row keeps its own reason").toEqual(refused);
    expect(b).toEqual({ ...cleanRow, emitted: false, withheldBy: COMMAND_BLOCKED });
    expect(
      [refused.emitted, cleanRow.emitted],
      "and the caller's own rows are not mutated under it",
    ).toEqual([false, true]);
  });
});

describe("#4474: a refused compound command says its other commands did not run", () => {
  /**
   * The same injected readers as the FG-90 block above (an empty corpus, no
   * cap), so the only thing that varies between cases is the command's
   * shape. The body files are written under `scratch`, never /tmp.
   */
  const readers = { projectRoot: "", readExisting: async () => measuredCorpus([]), ...noCap };
  const NOTE = "did not run either";

  const bodyFile = (name: string, body: string): string => {
    const at = join(scratch, `fg4474-${name}.md`);
    writeFileSync(at, body, "utf-8");
    return at;
  };
  const claimless = (name: string) =>
    bodyFile(name, "`pullRequestCache` in lib/pr-cache.ts holds 72 entries for 36 hours.");
  const filing = (file: string) =>
    `gh issue create --title "pullRequestCache is never invalidated" --body-file ${file}`;
  const run = (cmd: string) => filingGate(cmd, { ...readers, projectRoot: scratch });

  test("a: a refused filing chained after an edit names the clause that did not run", async () => {
    const file = claimless("a");
    const edit = `printf 'x' >> ${file}`;
    const r = await run(`${edit}; ${filing(file)}`);
    expect(r.rows[0].refusal, "the premise: the filing itself is refused").toBe("NO_CLAIM");
    const note = (r.refusal ?? "").split("\n\n").find(p => p.includes(NOTE));
    expect(note, "the refusal holds the new note").toBeDefined();
    expect(note).toBe(
      "[FindingArbiter] The whole Bash command was refused, so its other 1 command(s) did not run " +
        "either: printf x. If one of them edits the body file, run it on its own first, " +
        "then re-run the filing.",
    );
  });

  test("b: the same filing alone prints no note", async () => {
    const r = await run(filing(claimless("b")));
    expect(r.refusal, "the premise: still refused").not.toBeNull();
    expect(r.refusal ?? "").not.toContain(NOTE);
  });

  test("c: a cd clause is not counted", async () => {
    const r = await run(`cd ${scratch} && ${filing(claimless("c"))}`);
    expect(r.refusal, "the premise: still refused").not.toBeNull();
    expect(r.refusal ?? "").not.toContain(NOTE);
  });

  test("d: the same compound command with a body that clears is admitted without a note", async () => {
    const file = bodyFile("d", NOVEL_BODY);
    const r = await run(`printf 'x' >> ${file}; ${filing(file)}`);
    expect(r.refusal, "a command the gate admits prints what it printed before").toBeNull();
    expect(r.note ?? "").not.toContain(NOTE);
  });

  test("e: a clause over 80 characters is cut to 80", async () => {
    const file = claimless("e");
    const long = `printf '${"y".repeat(120)}' >> ${file}`;
    const r = await run(`${long}; ${filing(file)}`);
    const note = (r.refusal ?? "").split("\n\n").find(p => p.includes(NOTE)) ?? "";
    const named = note.split("did not run either: ")[1]?.split(". If one of them")[0] ?? "";
    // The parser drops the redirection, so the clause is `printf yyy…`.
    expect(named).toBe(`printf ${"y".repeat(120)}`.slice(0, 80));
    expect(named).toHaveLength(80);
  });

  test("g: a wrapped filing is not itself counted as an unrun command (review round 1)", async () => {
    const file = claimless("g");
    const bare = await run(`bash -c ${shellQuoted(filing(file))}`);
    expect(bare.refusal, "the premise: the wrapped filing is refused").not.toBeNull();
    expect(bare.refusal ?? "", "the wrapper is the filing, not another command").not.toContain(NOTE);
    const mixed = await run(`bash -c ${shellQuoted(`printf x; ${filing(file)}`)}`);
    expect(mixed.refusal ?? "", "only the inner printf did not run").toContain(
      "so its other 1 command(s) did not run either: printf x.",
    );
  });

  test("f: the count is of every non-filing, non-cd clause, and the first one is named", async () => {
    const file = claimless("f");
    const r = await run(`cd ${scratch} && echo one && echo two; ${filing(file)}`);
    expect(r.refusal ?? "").toContain("so its other 2 command(s) did not run either: echo one.");
  });
});

describe("#1261 removing the wiring is the defect, and these rows see it", () => {
  /**
   * Predicted BEFORE running, as a membership and not a direction: the mutant
   * differs from the real hook on exactly **2 of 4** rows, and they are
   * exactly `{FG-6 duplicate, FG-7 dropped-category}`. The two control rows
   * were allowed by the real hook and must stay allowed by the mutant — a
   * mutant that changed those too would be a mutant that failed to load.
   */
  test("FG-14: the unwired hook stops refusing the two baselines, and leaves the controls alone", () => {
    const rows: Array<{ name: string; cmd: string; realBlocked: boolean }> = [
      { name: "duplicate", cmd: DUPLICATE_FILING, realBlocked: true },
      { name: "dropped-category", cmd: DROPPED_FILING, realBlocked: true },
      { name: "novel", cmd: NOVEL_FILING, realBlocked: false },
      { name: "same-symbol-new-reading", cmd: SAME_SYMBOL_NEW_READING, realBlocked: false },
    ];

    const differs: string[] = [];
    for (const row of rows) {
      // One checkout per row, and the mutant runs in the REAL hook's (#3087).
      // The mutant replaces the hook's only read of the working directory, so
      // a checkout of its own fed none of its assertions. Measured at 1-min
      // load 13-18: the 8 checkouts were 2.5 s of the case's 4.1 s, the 8
      // hook spawns 1.5 s. Same directory, same command: only the wiring
      // differs.
      const cwd = freshRun();
      const real = runHook(HOOK, row.cmd, {}, cwd);
      const mutant = runHook(mutantHook, row.cmd, {}, cwd);
      expect(real.blocked, `real hook on ${row.name}`).toBe(row.realBlocked);
      // A mutant that failed to load exits non-zero and prints nothing, which
      // on this channel reads exactly like an allow. Assert it ran.
      expect(mutant.exit, `mutant must load and exit 0 on ${row.name}`).toBe(0);
      expect(mutant.blocked, `unwired hook must refuse nothing (${row.name})`).toBe(false);
      if (real.blocked !== mutant.blocked) differs.push(row.name);
    }

    expect(differs).toEqual(["duplicate", "dropped-category"]);
    // 4 checkouts and 8 hook spawns is the work the assertions need (#3087).
    // It ran 2.8-4.7 s at 1-min load 7-10 and 4.8-5.6 s at load 13-19, at or
    // past bun's 5 s default. 15 s is 2.7x the slowest of those runs.
  }, 15_000);
});

/**
 * #1302 — a heredoc body is a program or it is a document, and only one of
 * them is a command.
 *
 * `clauses` tokenized the whole string, heredoc bodies included, so text on
 * its way INTO A FILE parsed as a real filing clause. The phantom carries no
 * `--label`, so the every-or-nothing rule refused the whole command: it never
 * let a filing through, it only blocked legitimate work — and it reached the
 * direct-ship lane the moment the adjudication started running on every phase
 * rather than only in VERIFY.
 *
 * `hooks/BashWriteGuard.hook.ts` settled this exact question in #1240 and
 * settled it the other way round, so the two guards were the precise inverse
 * of each other on the same syntax. The split is reused from
 * `lib/bash-write-guard.ts` rather than written a second time — a second
 * decider on one question is the fourth shape in
 * `.claude/rules/checks-must-be-able-to-fail.md`.
 *
 * The ids start at FG-39 rather than FG-28 because #1304 held FG-28..FG-38
 * against this file while this branch was open. Neither diff contained the
 * other's ids — the collision the swarm brief describes for SC ids, in the
 * test-block namespace. #1304 has since merged, so FG-1..FG-44 are now
 * contiguous here and the gap this paragraph explains no longer exists.
 *
 * **The words are never written adjacent in a literal here.** They are joined
 * at run time, because a fixture spelling them out inside a document heredoc
 * is a fixture this very gate refuses to let anyone write.
 */
describe("#1302 a document heredoc is not a filing", () => {
  const GH = ["gh", "issue", "create"].join(" ");
  const FILING = `${GH} --title "retryBudget drops frames" --body "x" --label follow-up`;

  test("FG-39 BASELINE: a document heredoc whose body mentions the command yields NO attempt", () => {
    // Four spellings, because the defect is about where the body GOES and not
    // about which writer took it. `gh --body-file -` is in the list on
    // purpose: it is a `gh` command whose heredoc is unambiguously content.
    for (const cmd of [
      `cat > /tmp/doc.md <<'EOF'\n${FILING}\nEOF`,
      `cat >> /tmp/doc.md <<'EOF'\n${FILING}\nEOF`,
      `tee /tmp/doc.md <<'EOF'\n${FILING}\nEOF`,
      `gh issue comment 900 --body-file - <<'EOF'\n${FILING}\nEOF`,
    ]) {
      expect(filingAttempts(cmd), `a document body is not a command: ${cmd.slice(0, 32)}`).toEqual([]);
    }
  });

  test("FG-40 CONTROL: an interpreter heredoc that genuinely runs it still yields one", () => {
    // The control against the cheapest wrong fix, "ignore every heredoc",
    // which would make FG-39 green and open a real bypass. This arm was
    // ALREADY 1 before the change and must still be 1 after — the issue's
    // own table reports 0 here and that row does not reproduce.
    for (const cmd of [
      `bash <<'EOF'\n${FILING}\nEOF`,
      `bash -s <<'EOF'\n${FILING}\nEOF`,
      `sh <<'EOF'\n${FILING}\nEOF`,
    ]) {
      expect(filingAttempts(cmd), `an interpreter body is a program: ${cmd.slice(0, 20)}`).toHaveLength(1);
    }
  });

  test("FG-41: a herestring handed to a shell is a program too, which it was NOT before", () => {
    // 0 before the change, 1 after — and this one reverses a DOCUMENTED
    // boundary rather than closing an oversight. `lib/issue-create-override.ts`
    // listed herestrings as out of scope ("a deliberate construction, not a
    // reflex") and `test/verify-phase-lock.test.ts` asserted the allow. Both
    // move in this commit with the reason, because the alternative is a
    // second decider disagreeing with `lib/bash-write-guard.ts`.
    expect(filingAttempts(`bash <<< '${FILING}'`)).toHaveLength(1);
  });

  test("FG-42: a document heredoc BESIDE a real filing leaves exactly the real one", () => {
    // The row that separates "the phantom is gone" from "the whole command is
    // gone". Two attempts before, and the surviving one must be the real
    // filing with its label — not whichever one the parser happened to keep.
    const attempts = filingAttempts(`cat > /tmp/d.md <<'EOF'\n${FILING}\nEOF\n${FILING}`);
    expect(attempts).toHaveLength(1);
    expect(attempts[0].labels).toEqual(["follow-up"]);
  });

  test("FG-43: an UNTERMINATED heredoc naming gh is refused as unreadable, not read past", async () => {
    // A filing hidden behind an unclosed delimiter must not become invisible.
    // #2735 kept that by reading the command a second time with the token
    // reader; #2743 keeps one reader, so the gate refuses the command as one
    // it cannot read, before it adjudicates anything.
    const cmd = `cat > /tmp/d.md <<'EOF'\n${FILING}\n`;
    const r = await filingGate(cmd, { projectRoot: tmpdir() });
    expect(r.refusal).toContain(UNREADABLE_COMMAND);
    expect(r.rows, "refused before any clause was adjudicated").toEqual([]);
  });

  test("FG-44 CONTROL: an ordinary inline filing is untouched", () => {
    const attempts = filingAttempts(FILING);
    expect(attempts).toHaveLength(1);
    expect(attempts[0].labels).toEqual(["follow-up"]);
  });

  /**
   * FG-59: the three spellings that were reported as a live bypass, and are
   * not one.
   *
   * The report was that `heredocView` decides document-versus-program by the
   * WRITER WORD alone, so a clause whose stdout still reaches a shell has its
   * body dropped from the view while the shell executes it. Three spellings
   * were named. **All three already yield one filing attempt**, measured
   * before anything was changed, and the mechanisms differ:
   *
   * | spelling | attempts | why it is caught |
   * |---|---|---|
   * | `cat <<'EOF' \| bash` | 1 | `heredocInterpreter`'s pipe arm — the operator's segment is piped into an interpreter |
   * | `bash -c "$(cat <<'EOF' … )"` | 1 | the opener LINE's command word is `bash`, so the owner arm fires |
   * | `bash <(cat <<'EOF' … )` | 1 | the same: the line's command word is `bash` |
   *
   * They are kept as rows because nothing covered them and the second and
   * third are caught by a reason their own shape does not suggest — they
   * would go red under a narrowing of `heredocInterpreter` to the heredoc's
   * owning SEGMENT, which reads like a tightening.
   *
   * **Four other spellings are a live bypass, and are reported rather than
   * fixed here.** They are in the pull request body with the shell output
   * proving each executes. The fix is in `lib/bash-write-guard.ts`, which is
   * the other guard's decider and was tuned against a 5,060-command corpus
   * this change cannot re-measure.
   */
  test("FG-59 CONTROL: the three reported heredoc-to-shell spellings all yield a filing", () => {
    for (const cmd of [
      `cat <<'EOF' | bash\n${FILING}\nEOF`,
      `bash -c "$(cat <<'EOF'\n${FILING}\nEOF\n)"`,
      `bash <(cat <<'EOF'\n${FILING}\nEOF\n)`,
    ]) {
      expect(filingAttempts(cmd), `the body reaches a shell: ${cmd.slice(0, 24)}`).toHaveLength(1);
    }
  });
});

/**
 * FG-60..FG-65: `--repo`, read the way `gh` reads it.
 *
 * No issue covers this one — it was found while shipping #1318 and the PR
 * body carries it, per the swarm procedure.
 *
 * **The differential.** `gh` resolves `--repo` through `ghrepo.FromFullName`,
 * which accepts a bare `OWNER/REPO`, a `HOST/OWNER/REPO`, a full URL and an
 * scp-style remote. `parseOwnerRepo` accepts the first and throws on the
 * rest. The throw landed in `openFindings`'s `catch`, which returns `null`,
 * which is UNMEASURED, which ALLOWS — so writing `--repo
 * https://github.com/owner/repo` filed perfectly well while skipping the
 * dedupe entirely. Measured against this tracker before the fix:
 * `gh issue list --repo <X> --limit 1` returned the same issue for all three
 * spellings.
 *
 * **The class, which is the finding.** `catch { return null }` in
 * `openFindings` is not a fifth instance beside the others — it is the
 * mechanism by which they become ALLOW. Three separate defects reached the
 * same observable through it, and a review reading the three could not see
 * that the converter was one line. The repair narrows what enters it: a slug
 * decision is made before the `try`, by `corpusSlug`, and the `catch` is left
 * holding only what it was written for, which is the network.
 *
 * **The remaining residue fails CLOSED.** A `--repo` this process cannot
 * resolve now refuses, and that is a deliberate exception to the file's
 * UNMEASURED-allows policy: it is the only unreadable input here that is a
 * fact about the COMMAND rather than about the environment, so the agent can
 * fix it in the same turn. A refusal somebody can act on is not a gag.
 */
describe("FG-60..FG-65: the --repo parser differential", () => {
  /**
   * DECLARED, not spelled. `corpusSlug(REPO, null)` resolves the slug from the
   * project's git `origin` remote; this side reads the `repo` the project
   * DECLARES in its config. Two independent sources, which is what makes the
   * control below a control — a literal agrees with neither and goes stale
   * silently, as this one did when the repository was renamed
   * `hornjason/pai-harness` -> `hornjason/rungate` on 2026-10-28.
   */
  const SLUG = loadRungateConfig(REPO).repo ?? "";
  expect(SLUG, "the project declares no `repo`, so these cases assert nothing").toMatch(/\S\/\S/);

  /** Spellings `gh` accepts and the API client's own validator throws on. */
  const HOST_BEARING = [
    `https://github.com/${SLUG}`,
    `github.com/${SLUG}`,
    `git@github.com:${SLUG}.git`,
  ];

  const withRepo = (spelling: string): string =>
    NOVEL_FILING.replace("gh issue create", `gh issue create --repo '${spelling}'`);

  const allow = async () => measuredCorpus([]);

  test("FG-60: the spellings gh accepts and parseOwnerRepo throws on resolve to one slug", () => {
    for (const spelling of HOST_BEARING) {
      // The differential itself, spelled as an assertion. This half stays
      // true after the fix and is meant to: it is WHY a normaliser exists,
      // and a case asserting only the new behaviour could not say so. If
      // `parseOwnerRepo` ever widens, this row goes red and the normaliser
      // becomes dead code that somebody can then delete on evidence.
      expect(
        () => parseOwnerRepo(spelling),
        `${spelling} must still be what the API client rejects`,
      ).toThrow();
      expect(ghRepoTarget(spelling), spelling).toBe(SLUG);
    }
  });

  test("FG-61 CONTROL: a bare owner/repo is unchanged, and what gh rejects stays null", () => {
    // Without this row the cheapest fix for FG-60 is `() => "hornjason/pai-harness"`,
    // which passes it and resolves every tracker on earth to this one — the
    // fifth shape, green under the wrong repair.
    expect(ghRepoTarget(SLUG)).toBe(SLUG);
    expect(ghRepoTarget(`  ${SLUG}  `), "gh trims, so this is not a different repo").toBe(SLUG);
    for (const bad of [
      "",
      "nota-repo",
      "a/b/c",
      "../../../etc/passwd",
      "https://gitlab.com/o/r",
      "ghe.example.com/o/r",
    ]) {
      // The last two are the ones worth naming: a host this process cannot
      // reach must not resolve to a slug, because a slug would be queried
      // against github.com and answer about a different repository.
      expect(ghRepoTarget(bad), bad).toBeNull();
    }
  });

  test("FG-62: an unresolvable explicit --repo never falls back to this tracker", () => {
    // The tempting repair, refused. Both readings are taken in one case so
    // neither is vacuous: the project's own slug IS resolvable here, so the
    // `null` below is the explicit-target rule firing and not an absent
    // origin.
    expect(
      corpusSlug(REPO, null),
      "the control: with no --repo the project's own tracker is read",
    ).toBe(SLUG);
    expect(corpusSlug(REPO, "nota-repo"), "and an unresolvable one reads NOTHING").toBeNull();
    expect(corpusSlug(REPO, HOST_BEARING[0]), "a resolvable one reads the target").toBe(SLUG);
  });

  test("FG-63: a filing with an unparseable --repo is REFUSED, not allowed as UNMEASURED", async () => {
    const r = await filingGate(withRepo("nota-repo"), {
      projectRoot: scratch,
      readExisting: allow,
    });
    expect(r.rows, "one clause, or this row is about a command the parser never split").toHaveLength(1);
    expect(r.refusal, "an unreadable target the agent CAN fix is fail-closed").not.toBeNull();
    // Text only this stage can emit — the sixth shape. A DUPLICATE refusal
    // names an issue number, a DROPPED_CATEGORY refusal names a category;
    // this one names the value that would not resolve.
    expect(r.refusal ?? "").toContain("nota-repo");
    expect(r.rows[0].emitted).toBe(false);
    expect(r.rows[0].withheldBy).toBe("UNMEASURED");
  });

  test("FG-64 CONTROL: the same filing with a resolvable --repo is allowed", async () => {
    // Against "refuse any --repo", which passes FG-63 and switches the
    // cross-tracker path off entirely.
    //
    // `noCap` because this case files three times from one directory, which
    // is one run: without it the second spelling is OVER_CAP and the case
    // would be measuring the cap it is not about. The three spellings are
    // the axis; the allowance is held fixed.
    for (const spelling of [SLUG, ...HOST_BEARING]) {
      const r = await filingGate(withRepo(spelling), { projectRoot: scratch, readExisting: allow, ...noCap });
      expect(r.rows, spelling).toHaveLength(1);
      expect(r.refusal, spelling).toBeNull();
    }
  });

  test("FG-65 CONTROL: a filing with no --repo at all does not reach this stage", async () => {
    // Against "refuse whenever the slug is null", which passes FG-63 and
    // refuses every filing on a box whose `origin` cannot be read — the
    // gate's own machine, during the five minutes a remote is being renamed.
    const r = await filingGate(NOVEL_FILING, { projectRoot: scratch, readExisting: allow });
    expect(filingAttempts(NOVEL_FILING)[0].repo, "the premise: this clause names no target").toBeNull();
    expect(r.refusal).toBeNull();
  });
});

/**
 * FG-66..FG-71: a ledger row that can be told apart (#1318).
 *
 * Every row this gate wrote carried `id: UNFILED_ID` and no key, so nothing
 * in the live ledger distinguished one row from another — two of its eight
 * rows were identical in every field. The only consumer designed to read it,
 * `summariseFindingOutcomes`, refuses a corpus of repeated ids outright, and
 * its refusal already names the field this writer did not emit.
 *
 * **`${at}/${index}` is the cheapest wrong fix**, and FG-68 applies it to
 * FG-67's own inputs and measures the collision. `ledgerPath()` defaults to
 * one shared file for every agent on the machine and `at` is hoisted outside
 * the row loop, so that scheme is unique within one command and a coin toss
 * across concurrent writers. FG-66 is a BASELINE and is deliberately green
 * under it; FG-67 is the row that is not.
 *
 * **Both axes are varied.** FG-67 moves the session with the pid, the
 * millisecond, the title and the symptom all held fixed; FG-69 moves the pid
 * with the session held fixed. A battery that varied only the first would
 * report a count that cannot come back wrong about the writers it never
 * wrote — the seventh shape in
 * `.claude/rules/checks-must-be-able-to-fail.md`.
 */
describe("FG-66..FG-71: a ledger row that can be told apart", () => {
  /** One millisecond, held fixed across every session below. */
  const AT = "2026-10-23T13:19:08.819Z";
  const SESSION_A = "aaaaaaaa-1111-2222-3333-444444444444";
  const SESSION_B = "bbbbbbbb-1111-2222-3333-444444444444";

  const allow = async () => measuredCorpus([]);

  async function withSession<T>(id: string | undefined, fn: () => Promise<T>): Promise<T> {
    const prior = process.env[LEDGER_SESSION_ENV];
    if (id === undefined) delete process.env[LEDGER_SESSION_ENV];
    else process.env[LEDGER_SESSION_ENV] = id;
    try {
      return await fn();
    } finally {
      if (prior === undefined) delete process.env[LEDGER_SESSION_ENV];
      else process.env[LEDGER_SESSION_ENV] = prior;
    }
  }

  const gate = (session: string | undefined, cmd: string) =>
    withSession(session, () =>
      filingGate(cmd, { projectRoot: scratch, now: AT, readExisting: allow }),
    );

  /**
   * The ledger rows as the consumer sees them, keyed on `key` exactly as
   * `evals/ai-review-control/outcomes.ts` says to key them.
   *
   * `key as string` is deliberate for the unkeyed half: a backfill reading
   * these rows would hand the consumer whatever the field holds, and what it
   * holds is what FG-71 is about.
   */
  const asCorpus = (rows: readonly FilingLedgerRow[]): ReviewFinding[] =>
    rows.map(r => ({
      id: r.key as string,
      filedAt: 1_000,
      closed: true,
      citations: [],
      closedInFavourOf: [],
      declared: null,
    }));

  const score = (rows: readonly FilingLedgerRow[]) =>
    summariseFindingOutcomes(readFindingOutcomes(asCorpus(rows), new Set<string>()), "FG-71");

  test("FG-66 BASELINE: every row carries a key, and two clauses of one command differ", async () => {
    // Green under `${at}/${index}` too. Here to prove the field is populated
    // at all, and labelled BASELINE so it is never read as the uniqueness
    // claim — that is FG-67.
    const r = await gate(SESSION_A, `${NOVEL_FILING} && ${NOVEL_FILING}`);
    expect(r.rows).toHaveLength(2);
    expect(r.rows.map(x => x.key).filter(k => k === null)).toEqual([]);
    expect(r.rows[0].key).not.toBe(r.rows[1].key);
  });

  test("FG-67: two sessions, one millisecond, same title and symptom — different keys", async () => {
    const a = (await gate(SESSION_A, NOVEL_FILING)).rows[0];
    const b = (await gate(SESSION_B, NOVEL_FILING)).rows[0];
    // The premise, asserted rather than assumed: every field the cheapest
    // wrong fix could key on really is identical across the two rows. Without
    // this the case could pass on two rows that differed somewhere else.
    expect(b.at, "same millisecond").toBe(a.at);
    expect(b.title, "same title").toBe(a.title);
    expect(b.symptomHash, "same symptom").toBe(a.symptomHash);
    expect(b.id, "and the same UNFILED_ID, which is why neither can be the key").toBe(a.id);
    expect(a.key).not.toBe(b.key);
  });

  test("FG-68: the cheapest wrong fix, applied to FG-67's inputs, collides", async () => {
    // Applied and measured rather than named. The mutation cannot be built
    // the usual way — a mutant copy of `lib/issue-filing-gate.ts` in a
    // scratch directory cannot resolve its own relative imports and would
    // fail to LOAD, which on a count reads exactly like a guard that held.
    // So the wrong scheme is spelled here and run against the real rows.
    const cheapest = (row: FilingLedgerRow, index: number) => `${row.at}/${index}`;
    const a = (await gate(SESSION_A, NOVEL_FILING)).rows[0];
    const b = (await gate(SESSION_B, NOVEL_FILING)).rows[0];
    expect(
      cheapest(a, 0),
      "`${at}/${index}` is green on FG-66 and hands two concurrent writers one key",
    ).toBe(cheapest(b, 0));
    expect(a.key, "the shipped scheme does not").not.toBe(b.key);
  });

  test("FG-69 CONTROL on the axis FG-67 holds fixed: one session, two processes", async () => {
    // A session runs parallel subagents and every Bash call spawns its own
    // hook PROCESS, so "two concurrent writers" is not only two sessions.
    // Without this row the battery varies one axis while half the defect
    // sits on the other.
    await withSession(SESSION_A, async () => {
      expect(filingBatch(AT, 101)).not.toBe(filingBatch(AT, 102));
      expect(filingBatch(AT), "and the default is this process").toContain(String(process.pid));
      expect(filingBatch(AT), "with the session identity in it").toContain(SESSION_A.slice(0, 8));
    });
  });

  test("FG-70: an absent session identity is a loud null, not a plausible key", async () => {
    const r = await gate(undefined, NOVEL_FILING);
    expect(r.rows[0].key, "no key was invented to cover the gap").toBeNull();
    expect(r.note ?? "", "and the note names the variable that was missing").toContain(
      LEDGER_SESSION_ENV,
    );
    expect(r.refusal, "loud, and still not a gag on the tracker").toBeNull();
  });

  test("FG-71: rows this writer appends score as a usable corpus; unkeyed ones do not", async () => {
    // The end-to-end reading, and the one that was false when #1318 was
    // filed. Not a new assertion written beside the fix: `usable` is the
    // consumer's own verdict, reached through its own reader.
    const keyed = await gate(SESSION_A, `${NOVEL_FILING} && ${NOVEL_FILING}`);
    expect(score(keyed.rows).usable, "two keyed rows are a corpus that can be scored").toBe(true);

    const unkeyed = await gate(undefined, `${NOVEL_FILING} && ${NOVEL_FILING}`);
    expect(
      score(unkeyed.rows).usable,
      "and two unkeyed rows are refused by name rather than scored as one",
    ).toBe(false);
  });
});

/**
 * FG-72..FG-78: the count is taken before the filter, not after it (#1374).
 *
 * **The third level of one fail-open, and the sequence is the point.**
 * #1338 closed *a corpus that empties completely reads as a clean tracker*.
 * #1366 closed *a partial drop is silent*. Both are correct at their own
 * depth and neither can see this one: `corpusReading`'s `considered` came
 * from `listOpenIssues`'s RETURN, and `listOpenIssues` had already discarded
 * pull requests and malformed rows. So a page of 100 pull requests and zero
 * issues arrived as `considered === 0` — the same arm a genuinely empty
 * tracker takes — and was reported MEASURED-empty, which ALLOWS.
 *
 * The remedy is a boundary move rather than a fourth check at the same
 * depth: `listOpenIssues` returns the population beside the survivors, so
 * there is no longer a position from which a caller can count a list
 * somebody else already filtered.
 *
 * **The trap in testing it, and it is why every row below asserts on
 * `reading`.** The defect and the fix both produce ZERO findings and both
 * allow the filing, so a case asserting "no duplicate was found" — or
 * asserting the verdict at all — passes either way. Only two inputs
 * discriminate: a page that held rows and yielded none (UNMEASURED) and a
 * page that held nothing (MEASURED). FG-72 and FG-73 are that pair.
 *
 * The page cap is the second half and is not live here yet — this tracker is
 * near 50 open issues against a cap of 100. It is live now for any busier
 * consumer, and a truncated page is a reading of a narrower question than
 * the one asked, so it travels as a drop rather than as a refusal.
 */
describe("FG-72..FG-78: the corpus count is the population, not the survivors", () => {
  const clientReturning = (data: unknown[]) =>
    ({
      rest: { issues: { listForRepo: async () => ({ data }) } },
    }) as unknown as Parameters<typeof listOpenIssues>[0];

  const prRow = (n: number) => ({
    number: n,
    title: `pull request ${n}`,
    body: "x",
    pull_request: { url: "https://example.invalid" },
    author_association: "OWNER",
  });
  const issueRow = (n: number) => ({
    number: n,
    title: `issue ${n}`,
    body: `\`widgetCache\` in lib/widget.ts: ${n} of ${n + 1}.`,
    author_association: "OWNER",
  });

  const read = async (data: unknown[]) => trustedCorpus(await listOpenIssues(clientReturning(data), "o/r"));

  // #2906 review: the login and the account type reach `OpenIssue` through
  // `listOpenIssues`, so the plan's issue is kept only if that copy is made.
  test("FG-293: the bot's login and account type are read from the REST row's user", async () => {
    const body = decomposedBody(
      { criterion: "CRC-B5", outcome: issueRow(7).body, files: ["lib/widget.ts"], milestone: null, blockedBy: [], line: 3 },
      "## Criteria this serves",
      "docs/adr/ADR-1-x.md",
    );
    const planRow = { ...issueRow(7), author_association: "NONE", body };
    const kept = await read([{ ...planRow, user: { login: "github-actions[bot]", type: "Bot" } }]);
    expect(kept.reading === "MEASURED" ? kept.findings.map(f => f.id) : kept.reading).toEqual(["7"]);
    // CONTROL: the same row with no user is dropped, so the copy is what kept it.
    const bare = await read([planRow]);
    expect(bare.dropped.map(d => d.reason)).toEqual(["untrusted-author"]);
  });

  test("FG-72 BASELINE: a page of pull requests is UNMEASURED, not an empty tracker", async () => {
    const r = await read(Array.from({ length: 100 }, (_, i) => prRow(i + 1)));
    // Not `findings` and not the verdict: both are the same under the defect
    // and under the fix. `reading` is the only field that moves.
    expect(r.reading, "100 rows arrived and none survived — that is a drop, not a clean tracker").toBe(
      "UNMEASURED",
    );
  });

  test("FG-73 CONTROL: a genuinely empty tracker is still MEASURED", async () => {
    // The other half of the discriminating pair. Without it the cheapest fix
    // for FG-72 is "an empty findings list is always UNMEASURED", which
    // refuses nothing but switches the dedupe off for every project that has
    // not filed its first issue — and passes FG-72 while doing it.
    const r = await read([]);
    expect(r.reading).toBe("MEASURED");
    expect(r.reading === "MEASURED" ? r.findings : null).toEqual([]);
    expect(r.dropped).toEqual([]);
  });

  test("FG-74: the reading names what emptied the page, and where", async () => {
    // A reason that says "every issue was filtered out" about a page with no
    // issues in it is false for the input it was emitted on — the defect the
    // `--body-file` arm already paid for once in this file. The drops from
    // the OTHER module have to reach the sentence.
    const r = await read([prRow(10), { number: null }, prRow(12)]);
    expect(r.dropped.map(d => [d.id, d.reason])).toEqual([
      ["10", "pull-request"],
      [null, "malformed-row"],
      ["12", "pull-request"],
    ]);
    const why = r.reading === "UNMEASURED" ? r.why : "";
    expect(why, "the count is the population, so the sentence says 3").toContain("3 issue(s)");
    expect(why).toContain("pull-request");
    expect(why, "an id-less drop renders without a bare #").toContain("(malformed-row:");
    // Asserted as an ABSENCE too, because the first version of this row was
    // green under the cheapest wrong spelling. `#${d.id}` on a null id
    // renders `#null`, which still contains `(malformed-row:` — the fifth
    // shape, certifying the regression it was written to block.
    expect(why, "and never as `#null`").not.toContain("null");
  });

  test("FG-75: a full page is a reading of a narrower question, and says so", async () => {
    const r = await read(Array.from({ length: 100 }, (_, i) => issueRow(i + 1)));
    expect(r.reading, "100 usable issues IS a reading").toBe("MEASURED");
    expect(r.dropped.map(d => d.reason), "and the cap travels with it").toEqual(["page-cap"]);
    expect(r.dropped[0].id, "the cap is a fact about the request, not about a row").toBeNull();
  });

  test("FG-76 CONTROL: a page one short of the cap is not truncated", async () => {
    // `rows.length > perPage` is the cheapest wrong spelling of the
    // predicate and can never fire, because the API cannot return more than
    // was asked for. This row and FG-75 are the pair that separates them;
    // either alone is green under one of the two.
    const r = await read(Array.from({ length: 99 }, (_, i) => issueRow(i + 1)));
    expect(r.reading).toBe("MEASURED");
    expect(r.dropped).toEqual([]);
  });

  test("FG-77: corpusDropNote renders the new reason, and an id-less drop", () => {
    // `corpusDropNote` had exactly ONE case binding it before this — measured
    // during #1366's battery, where a mutation predicted at 3 red came back
    // 1, because every other case asserts the `dropped` array rather than the
    // rendered sentence. A reporting path about to carry a new reason with
    // one witness is a renderer nobody is checking.
    const note = corpusDropNote([
      { id: null, reason: "page-cap", detail: "a full page of 100" },
      { id: "77", reason: "pull-request", detail: "returned as an issue" },
    ]);
    expect(note).toContain("page-cap");
    expect(note).toContain("#77");
    expect(note, "no `#` in front of a drop that names no issue").not.toContain("#(");
    expect(note, "and no `#null` either — see FG-74").not.toContain("null");
    expect(note, "and it still says what it means for the reading").toContain("exists");
  });

  test("FG-78: end to end, a filing against a page of pull requests is told", async () => {
    // The production shape. ALLOWED — a gate that cannot read the tracker
    // must not become a gag on it — and LOUD, which is the half the defect
    // removed: under it the hook allowed and said nothing at all.
    const emptied = async () => trustedCorpus(await listOpenIssues(clientReturning([prRow(9)]), "o/r"));
    const r = await filingGate(NOVEL_FILING, { projectRoot: scratch, readExisting: emptied });
    expect(r.refusal, "never a refusal on a corpus we could not read").toBeNull();
    expect(r.note ?? "", "the UNMEASURED is said out loud").toContain("UNMEASURED");
    expect(r.rows[0].refusal, "and recorded as UNMEASURED rather than as a finding that passed").toBe(
      "UNMEASURED",
    );
  });
});

/**
 * FG-79..FG-89: a filing says what it MOVES, or it is not a filing.
 *
 * `CLAUDE.md` has carried this as prose for the life of the repository —
 * *"before filing an issue … say which claim it moves. Something that moves
 * none of them is cleanup and should say so rather than borrowing urgency."*
 * Nothing executed it. Measured across 2026-10-23, open issues went 53 → 52 →
 * 55 while the close rate fell from 11/h to 7/h: the tracker is an OUTPUT of
 * the review loop, and a loop whose input is unbounded does not converge by
 * closing faster.
 *
 * ## What was broken to prove these can fail
 *
 * The stage was briefly placed FIRST in `adjudicateFiling`, before the dedupe.
 * **34 of this file's 78 cases went red** — every one a dedupe or UNMEASURED
 * case short-circuited before it could run. Moved last, where it can only
 * convert an ALLOW, the number fell to **17**, and all 17 were ALLOW controls
 * whose fixtures genuinely named no claim. That is the population the stage
 * exists to catch, counted rather than argued, and it is why the ordering is
 * part of the design and not an accident of where the code was pasted.
 */
describe("FG-79..FG-89: a filing names the claim it moves", () => {
  const claimless = (title: string, body: string) =>
    `gh issue create --title ${JSON.stringify(title)} --body ${shellQuoted(body)}`;

  const NO_CLAIM_BODY = "`pullRequestCache` in lib/pr-cache.ts holds 72 entries for 36 hours.";
  const NOVEL_NO_CLAIM = claimless("pullRequestCache is never invalidated", NO_CLAIM_BODY);

  test("FG-79: a novel finding naming no claim is REFUSED", async () => {
    const v = await adjudicateFiling(filingAttempts(NOVEL_NO_CLAIM)[0], async () => measuredCorpus([]));
    expect(v.outcome).toBe("REFUSE");
    expect(v.refusal).toBe("NO_CLAIM");
  });

  test("FG-80: the refusal says what to type, and does NOT spell the bypass", async () => {
    // A check that stops somebody without telling them how to proceed is an
    // obstacle — `.claude/rules/self-referential-tests.md` — so the
    // actionable instruction must survive. It does: name a claim.
    //
    // **The second assertion was `toContain` until 2026-10-25.** This
    // refusal closed by telling the agent to *"post it as cleanup with
    // `--label arbiter-override`"*, and `NO_CLAIM` is issued BEFORE
    // `COMMENT_INSTEAD` — so that sentence was the complete recipe for the
    // bypass the whole of #1595 exists to close, printed by the refusal
    // that the bypass defeats. Found by the team lead executing the probe
    // against `df839b30`, after I had removed the same token from
    // `refusalMessage`'s tail and not swept for siblings.
    const v = await adjudicateFiling(filingAttempts(NOVEL_NO_CLAIM)[0], async () => measuredCorpus([]));
    expect(v.reason, "the way forward is still named").toContain("Claim");
    expect(v.reason, "and the way around is not").not.toContain(FILING_OVERRIDE_LABEL);
    // The fact that a route exists is still stated, with its cost — what is
    // gone is the token. Silence would read as cleanup being unpostable.
    expect(v.reason, "cleanup is still reachable, and said to be counted").toContain("counted");
  });

  test("FG-81 CONTROL: the same filing naming a claim is ALLOWED", async () => {
    // The ONLY axis that moves between FG-79 and this row is the claim
    // sentence. Without it FG-79 would be witnessing "this fixture is
    // refused" rather than "a claimless filing is refused".
    const withClaim = claimless(
      "pullRequestCache is never invalidated",
      `\`pullRequestCache\` in lib/pr-cache.ts holds 72 entries for 36 hours. Claim 4. ${DECLARED}`,
    );
    const v = await adjudicateFiling(filingAttempts(withClaim)[0], async () => measuredCorpus([]));
    expect(v.outcome).toBe("ALLOW");
    expect(v.refusal).toBeNull();
  });

  test("FG-82: the claim may be in the TITLE as well as the body", async () => {
    const v = await adjudicateFiling(
      filingAttempts(
        claimless(
          "Claim 4: pullRequestCache is never invalidated",
          `\`pullRequestCache\` in lib/pr-cache.ts holds 72 entries for 36 hours. ${DECLARED}`,
        ),
      )[0],
      async () => measuredCorpus([]),
    );
    expect(v.outcome).toBe("ALLOW");
  });

  test("FG-83: a claim number out of range does NOT satisfy the gate", () => {
    // The hole every format-only check has: a gate whose whole content is
    // "name one" is satisfied by naming a number nobody can look up. This is
    // the vacuous-assertion shape from `.claude/rules/checks-must-be-able-to-fail.md`,
    // closed by bounding rather than by shaping.
    expect(namedClaim("Claim 99 is moved by this")).toBeNull();
    expect(namedClaim("claim 0")).toBeNull();
    expect(namedClaim(`claim ${SUCCESS_CLAIM_COUNT + 1}`)).toBeNull();
  });

  test("FG-84: the spellings a person actually types all read", () => {
    for (const text of [
      "Claim 4",
      "claim 4",
      "CLAIM 4",
      "claims 2 and 4",
      "SUCCESS.md claim 4 — fail-open is the defect",
      "Moves claim #4.",
      "claim  4",
    ]) {
      expect(namedClaim(text), text).not.toBeNull();
    }
  });

  test("FG-85 CONTROL: the near-misses that are NOT a claim", () => {
    // `#4` is an issue number far more often than a claim and `SC-4` is a
    // success criterion. If either read as a claim, the gate would be
    // satisfied by the reference every finding already carries, which is the
    // same as not having a gate.
    for (const text of ["#4", "SC-4", "fixes #4", "reclaimed 4 bytes", "disclaimer 4"]) {
      expect(namedClaim(text), text).toBeNull();
    }
  });

  test("FG-86: a DUPLICATE is still reported as DUPLICATE, not as NO_CLAIM", async () => {
    // The ordering, asserted rather than described. "Already filed as #900" is
    // actionable; "name a claim" about a finding that should not be filed at
    // all sends the agent to do the wrong work.
    const v = await adjudicateFiling(filingAttempts(DUPLICATE_FILING)[0], async () =>
      measuredCorpus([{ id: "900", title: "retryBudget gives up early", body: DUPLICATE_BODY }]),
    );
    expect(v.refusal).toBe("DUPLICATE");
  });

  test("FG-87: an UNMEASURED tracker outranks the claim test", async () => {
    // A policy refusal that outranks a reading failure is a reading failure
    // nobody ever sees. The filing here names no claim AND could not be
    // deduplicated; the second is the one that must be said.
    const v = await adjudicateFiling(filingAttempts(NOVEL_NO_CLAIM)[0], async () =>
      unmeasuredCorpus("the open-issue set could not be read"),
    );
    expect(v.outcome).toBe("UNMEASURED");
    expect(v.refusal).toBe("UNMEASURED");
  });

  test("FG-88: the override label posts a claimless filing only if it DECLARES", async () => {
    // **This case used to assert the bypass, and its old title said so:
    // *"the override label posts a claimless filing, and is counted"*.**
    // `NOVEL_NO_CLAIM` is claimless AND undeclared, which since #1595 is
    // the cheapest route to the tracker — `NO_CLAIM` is issued before
    // `COMMENT_INSTEAD`, so the label waived the sibling and the unwaivable
    // comment default was never consulted. A test certifying that is why
    // nobody saw it. Inverted rather than deleted: the row still exists, it
    // just records the opposite verdict.
    const undeclared = await filingGate(`${NOVEL_NO_CLAIM} --label ${FILING_OVERRIDE_LABEL}`, {
      projectRoot: scratch,
      readExisting: async () => measuredCorpus([]),
    });
    expect(undeclared.refusal, "claimless AND undeclared is not postable by a label").not.toBeNull();
    expect(undeclared.rows[0].overridden, "and the label waived nothing").toBe(false);
    expect(undeclared.rows[0].emitted, "so nothing reached the tracker").toBe(false);

    // **CONTROL, one axis — the declaration added, still claimless.** The
    // original intent of this case survives and is the thing worth keeping:
    // cleanup IS still postable. What it costs is one declared line, which
    // is the whole bargain #1595 struck. Without this row the assertions
    // above are satisfied by a gate that stopped honouring the label at all.
    // #1741: composed through `claimless` rather than by slicing the closing
    // quote off the command string. The operand is single-quoted now, so the
    // old surgery reopened it with a double quote and the body it produced
    // was not the body this row claims to send.
    const declaredClaimless = claimless(
      "pullRequestCache is never invalidated",
      `${NO_CLAIM_BODY} ${DECLARED}`,
    );
    expect(namedClaim(declaredClaimless), "the control is still claimless").toBeNull();
    expect(declaredClaimless, "and it really declares").toContain(EXEMPTION_PREFIX);
    const r = await filingGate(`${declaredClaimless} --label ${FILING_OVERRIDE_LABEL}`, {
      projectRoot: scratch,
      readExisting: async () => measuredCorpus([]),
    });
    expect(r.refusal, "declared cleanup is still postable").toBeNull();
    expect(r.rows[0].refusal, "and the override is recorded, not erased").toBe("NO_CLAIM");
    expect(r.rows[0].overridden, "as an override").toBe(true);
  });

  // #2317: in a consumer the claims are the consumer's own SUCCESS.md, not
  // rungate's seven. A template still at TODO states none.
  describe("#2317: a consumer's filing names a claim from its OWN SUCCESS.md", () => {
    const three = [1, 2, 3].map(n => `### Claim ${n} — the dashboard refreshes every account within the hour, ${n}\n\n**How it fails:** a stale row older than an hour\n`).join("\n");
    const template = [1, 2, 3].map(n => `### Claim ${n} — TODO\n`).join("\n");

    test("claimsIn reads the filled claims, calls a TODO template unwritten, and tells absent from unreadable", () => {
      expect(claimsIn(three)).toEqual({ kind: "claims", numbers: [1, 2, 3] });
      expect(claimsIn(template).kind).toBe("unwritten");
      expect(claimsIn("# nothing here\n").kind).toBe("unwritten");
      expect(claimsIn(null).kind).toBe("absent");
    });

    test("with three claims, Claim 3 passes the claim stage and Claim 5 is NO_CLAIM, naming 1-3", async () => {
      const attempt = (n: number) =>
        filingAttempts(`gh issue create --title "pullRequestCache is never invalidated" --body ${shellQuoted(`\`pullRequestCache\` in lib/pr-cache.ts holds 72 entries for 36 hours. Claim ${n}. ${DECLARED}`)}`)[0];
      const ok = await adjudicateFiling(attempt(3), async () => measuredCorpus([]), undefined, undefined, claimsIn(three));
      expect(ok.refusal).not.toBe("NO_CLAIM");
      const no = await adjudicateFiling(attempt(5), async () => measuredCorpus([]), undefined, undefined, claimsIn(three));
      expect(no.refusal).toBe("NO_CLAIM");
      expect(no.reason).toContain("Claim <1-3>");
      expect(no.reason).not.toContain(`1-${SUCCESS_CLAIM_COUNT}`);
    });

    test("with the claims still TODO, every filing is NO_CLAIM and the reason names create-success", async () => {
      const a = filingAttempts(`gh issue create --title "pullRequestCache is never invalidated" --body ${shellQuoted(`\`pullRequestCache\` in lib/pr-cache.ts holds 72 entries. Claim 1. ${DECLARED}`)}`)[0];
      const v = await adjudicateFiling(a, async () => measuredCorpus([]), undefined, undefined, claimsIn(template));
      expect(v.refusal).toBe("NO_CLAIM");
      expect(v.reason).toContain("rungate create-success");
    });

    test("no SUCCESS.md at all keeps the old reading, so nothing that passed before is refused now", async () => {
      const a = filingAttempts(`gh issue create --title "pullRequestCache is never invalidated" --body ${shellQuoted(`\`pullRequestCache\` in lib/pr-cache.ts holds 72 entries. Claim ${SUCCESS_CLAIM_COUNT}. ${DECLARED}`)}`)[0];
      const v = await adjudicateFiling(a, async () => measuredCorpus([]), undefined, undefined, claimsIn(null));
      expect(v.refusal).not.toBe("NO_CLAIM");
    });

    test("this repository's own SUCCESS.md still reads exactly Claim 1..SUCCESS_CLAIM_COUNT", () => {
      const own = claimsIn(readFileSync(join(resolve(import.meta.dir, ".."), "SUCCESS.md"), "utf-8"));
      expect(own).toEqual({ kind: "claims", numbers: Array.from({ length: SUCCESS_CLAIM_COUNT }, (_, i) => i + 1) });
    });
  });

  // #4450: an accepted ADR's proposed claims are nameable until SUCCESS.md states them.
  describe("#4450: an accepted ADR's claims count until SUCCESS.md states them", () => {
    const five = [1, 2, 3, 4, 5].map(n => `### Claim ${n} — the dashboard refreshes every account within the hour, ${n}\n\n**How it fails:** a stale row\n`).join("\n");
    const adr = (status: string | null, n = 6) =>
      `${status === null ? "" : `---\ndoc-type: adr\nstatus: ${status}\n---\n`}\n# ADR — outside teams\n\n### Claim ${n} — a stranger finishes setup unaided\n\nbody\n`;
    const named = (n: number) =>
      filingAttempts(`gh issue create --title "pullRequestCache is never invalidated" --body ${shellQuoted(`\`pullRequestCache\` in lib/pr-cache.ts holds 72 entries for 36 hours. Claim ${n}. ${DECLARED}`)}`)[0];
    const verdict = (n: number, adrs: string[]) =>
      adjudicateFiling(named(n), async () => measuredCorpus([]), undefined, undefined, claimsIn(five, adrs));

    test("an accepted ADR's Claim 6 admits a filing that names Claim 6", async () => {
      const v = await verdict(6, [adr("accepted")]);
      expect(v.refusal).not.toBe("NO_CLAIM");
    });

    test("the same ADR at status proposed, superseded or missing is NO_CLAIM", async () => {
      for (const status of ["proposed", "superseded", null]) {
        const v = await verdict(6, [adr(status)]);
        expect(v.refusal, `status ${status}`).toBe("NO_CLAIM");
      }
    });

    test("Claim 8, which no file states, is still NO_CLAIM, and the refusal names 1-6", async () => {
      const v = await verdict(8, [adr("accepted")]);
      expect(v.refusal).toBe("NO_CLAIM");
      expect(v.reason).toContain("Claim <1-6>");
    });

    test("once SUCCESS.md states Claim 6 the ADR adds nothing for it", () => {
      const six = `${five}\n### Claim 6 — a stranger finishes setup unaided\n\n**How it fails:** a stranger gives up\n`;
      expect(claimsIn(six, [adr("accepted")])).toEqual({ kind: "claims", numbers: [1, 2, 3, 4, 5, 6] });
      expect(acceptedAdrClaimNumbers([adr("accepted")])).toEqual([6]);
    });

    test("a heading inside a fenced code block is an example, not a claim", () => {
      const fenced = "---\nstatus: accepted\n---\n\n```\n### Claim 9 — an example\n```\n";
      expect(acceptedAdrClaimNumbers([fenced])).toEqual([]);
    });

    test("an indented fence, an unclosed fence and a dashless heading add no claim", () => {
      const head = "---\nstatus: accepted\n---\n\n";
      expect(acceptedAdrClaimNumbers([`${head}- item\n   \`\`\`\n   ### Claim 9 — an example\n   \`\`\`\n`])).toEqual([]);
      expect(acceptedAdrClaimNumbers([`${head}\`\`\`\n### Claim 9 — never closed\n`])).toEqual([]);
      expect(acceptedAdrClaimNumbers([`${head}### Claim 6\n- How it fails: a stranger gives up\n`])).toEqual([]);
    });

    test("absent and unreadable SUCCESS.md keep their reading whatever the ADRs say", () => {
      expect(claimsIn(null, [adr("accepted")]).kind).toBe("absent");
    });

    test("filingGate reads the ADRs through readAdrTexts, and the default reads origin/main, not the working tree", async () => {
      const dir = mkdtempSync(join(tmpdir(), "fg-adr-claims-"));
      try {
        writeFileSync(join(dir, "SUCCESS.md"), five);
        const cmd = `gh issue create --title "pullRequestCache is never invalidated" --body ${shellQuoted(`\`pullRequestCache\` in lib/pr-cache.ts holds 72 entries for 36 hours. Claim 6. ${DECLARED}`)}`;
        const opts = { projectRoot: dir, readExisting: async () => measuredCorpus([]) };
        const injected = await filingGate(cmd, { ...opts, readAdrTexts: () => [adr("accepted")] });
        expect(injected.rows[0].refusal).not.toBe("NO_CLAIM");
        // Default reader: `dir` is no git checkout, so the anchor is unread and
        // the claim set is SUCCESS.md's alone, however accepted a working-tree ADR is.
        mkdirSync(join(dir, "docs", "adr"), { recursive: true });
        writeFileSync(join(dir, "docs", "adr", "ADR-002.md"), adr("accepted"));
        const dflt = await filingGate(cmd, opts);
        expect(dflt.rows[0].refusal).toBe("NO_CLAIM");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    test("committedAdrTexts reads docs/adr at the anchored commit, not the working tree", () => {
      const dir = mkdtempSync(join(tmpdir(), "fg-adr-git-"));
      const git = (...a: string[]) => {
        const r = Bun.spawnSync(["git", "-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", ...a], { env: { ...process.env } });
        expect(r.exitCode, a.join(" ")).toBe(0);
        return new TextDecoder().decode(r.stdout).trim();
      };
      try {
        git("init", "-q");
        mkdirSync(join(dir, "docs", "adr"), { recursive: true });
        writeFileSync(join(dir, "docs", "adr", "ADR-002.md"), adr("accepted"));
        writeFileSync(join(dir, "docs", "adr", "notes.txt"), "not an adr");
        git("add", ".");
        git("commit", "-q", "-m", "adr");
        const sha = git("rev-parse", "HEAD");
        // An uncommitted edit that would add Claim 7 is not read.
        writeFileSync(join(dir, "docs", "adr", "ADR-003.md"), adr("accepted", 7));
        const texts = committedAdrTexts(dir, { sha });
        expect(acceptedAdrClaimNumbers(texts)).toEqual([6]);
        expect(committedAdrTexts(dir, { unread: "no remote" })).toEqual([]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  test("FG-89: SUCCESS_CLAIM_COUNT equals the claims SUCCESS.md states", () => {
    // The constant exists so the gate needs no I/O to decide — a gate that
    // needs a file read fails open when the read does. This is the agreement
    // that keeps it honest: add a claim to SUCCESS.md and this goes red until
    // the number follows.
    const success = readFileSync(join(resolve(import.meta.dir, ".."), "SUCCESS.md"), "utf-8");
    const harness = success.slice(
      success.indexOf("## Done, for the harness"),
      success.indexOf("## Done, for a consumer"),
    );
    expect(harness.length, "the section headings must both still be present").toBeGreaterThan(200);
    const stated = [...harness.matchAll(/^(\d+)\.\s+\*\*/gm)].map(m => Number(m[1]));
    expect(stated, "the claims are numbered 1..N with no gaps").toEqual(
      Array.from({ length: stated.length }, (_, i) => i + 1),
    );
    expect(SUCCESS_CLAIM_COUNT).toBe(stated.length);
  });

  // #4905: a NO_CLAIM says which tree it read, so a checkout behind origin
  // is diagnosed from the refusal alone. Planted repositories only (P-055).
  describe("#4905: NO_CLAIM names the SUCCESS.md it read, that checkout's HEAD, and how far behind origin it is", () => {
    const claimsDoc = (n: number) =>
      Array.from({ length: n }, (_, i) => `### Claim ${i + 1} — the dashboard refreshes every account within the hour, ${i + 1}\n\n**How it fails:** a stale row\n`).join("\n");

    /** A checkout with SUCCESS.md at three claims; origin/main (when `ahead`) holds a second commit stating four. */
    const planted = (ahead: boolean) => {
      const dir = mkdtempSync(join(tmpdir(), "fg-claim-source-"));
      const git = (...a: string[]) => {
        const r = Bun.spawnSync(["git", "-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", ...a], { env: { ...process.env } });
        expect(r.exitCode, a.join(" ")).toBe(0);
        return new TextDecoder().decode(r.stdout).trim();
      };
      git("init", "-q", "-b", "main");
      writeFileSync(join(dir, "SUCCESS.md"), claimsDoc(3));
      git("add", ".");
      git("commit", "-q", "-m", "three claims");
      const head = git("rev-parse", "--short", "HEAD");
      if (ahead) {
        writeFileSync(join(dir, "SUCCESS.md"), claimsDoc(4));
        git("commit", "-q", "-am", "a fourth claim");
        git("update-ref", "refs/remotes/origin/main", git("rev-parse", "HEAD"));
        git("reset", "-q", "--hard", "HEAD~1");
      } else {
        git("update-ref", "refs/remotes/origin/main", git("rev-parse", "HEAD"));
      }
      return { dir, head };
    };
    const refuse = async (dir: string, n: number) => {
      const cmd = `gh issue create --title "pullRequestCache is never invalidated" --body ${shellQuoted(`\`pullRequestCache\` in lib/pr-cache.ts holds 72 entries for 36 hours. Claim ${n}. ${DECLARED}`)}`;
      return filingGate(cmd, { projectRoot: dir, readExisting: async () => measuredCorpus([]) });
    };

    test("a checkout one commit behind origin/main refuses Claim 4 and names path, HEAD and the lag", async () => {
      const { dir, head } = planted(true);
      try {
        const r = await refuse(dir, 4);
        expect(r.rows[0].refusal).toBe("NO_CLAIM");
        const reason = r.refusal ?? "";
        expect(reason, "the path it read").toContain(join(dir, "SUCCESS.md"));
        expect(reason, "the HEAD it read").toContain(head);
        expect(reason, "the lag").toContain("HEAD 1 behind origin/main: pull, then retry");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    test("a checkout level with origin/main names path and HEAD and says nothing about lag", async () => {
      const { dir, head } = planted(false);
      try {
        const r = await refuse(dir, 4);
        expect(r.rows[0].refusal).toBe("NO_CLAIM");
        const reason = r.refusal ?? "";
        expect(reason).toContain(join(dir, "SUCCESS.md"));
        expect(reason).toContain(head);
        expect(reason).not.toContain("behind");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    test("what passes and what refuses does not change: Claim 3 still passes the claim stage on the stale checkout", async () => {
      const { dir } = planted(true);
      try {
        const r = await refuse(dir, 3);
        expect(r.rows[0].refusal).not.toBe("NO_CLAIM");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });
});

/**
 * FG-100..FG-103: an override survives a re-drafted body (#1536).
 *
 * `overridden` read `verdict.outcome === "REFUSE" && labelled`, which is
 * correct about this adjudication and blind to the one before it. The body
 * is an input to the symptom keys, so writing down WHY you are overriding
 * changes the keys, the duplicate stops matching, the verdict is no longer
 * a refusal, and the label is never exercised. Measured on the live ledger,
 * one filing, same title, 37 seconds apart:
 *
 *     10:55:08.109Z  DROP   refusal=DUPLICATE  emitted=false  overridden=false
 *     10:55:45.786Z  ISSUE  refusal=null       emitted=true   overridden=false
 *
 * One `overridden: true` row had ever been written, against two overrides
 * performed that day.
 *
 * ## What was broken to make these fail
 *
 * Restore the one-term predicate — `const overridden = verdict.outcome ===
 * "REFUSE" && labelled` — and **FG-100 and FG-102 go red together**, which
 * is the pair worth having: FG-100 loses the `overridden: true` row and
 * FG-102 loses the `refiledAfter` that makes a silent re-draft visible.
 * FG-101 stays green under that mutation and is labelled BASELINE for
 * exactly that reason: it is the live-refusal path, unchanged by #1536, and
 * a row that moved with the others would not tell anyone which path broke.
 *
 * ## Why the join is the title
 *
 * It is the one thing the re-draft did not touch, and the issue's own
 * evidence is two rows agreeing on it. Keying on the hash is what failed;
 * keying on a *similarity* over prose would fail the same way one layer in.
 */
describe("FG-100..FG-103: an override is a claim about a prior refusal", () => {
  /** Shared by both filings below, and the only thing they share. */
  const TITLE = "retryBudget abandons a sweep once the budget is spent";

  /** A real DUPLICATE of #900 — same symbol, same file, two same readings. */
  const REFUSED =
    `gh issue create --title ${JSON.stringify(TITLE)} ` +
    '--body "Measured over 5060 invocations: `retryBudget` in lib/command-retry.ts completes 144 of 234."';

  /**
   * The same filing, re-drafted to explain the override — which is the
   * normal reaction to a refusal and the thing that defeated the counter.
   * It no longer collides with #900 on its own merits, so under the old
   * predicate the label has nothing to waive.
   */
  const REDRAFT =
    `gh issue create --title ${JSON.stringify(TITLE)} ` +
    '--body "Overriding the arbiter: the issue it named is a different defect, about a cache. ' +
    `This one is about a sweep abandoning work it had already started. Claim 4. ${DECLARED}"`;

  const rowsFor = (title: string) => ledgerRows().filter(r => r.title === title);

  test("FG-100: a refusal, then a re-drafted re-filing with the label, is recorded as an override", () => {
    const first = runHook(HOOK, REFUSED);
    expect(first.blocked, "the first filing must actually be refused, or this row proves nothing")
      .toBe(true);
    const refusal = rowsFor(TITLE).at(-1)!;
    expect(refusal.refusal).toBe("DUPLICATE");
    expect(refusal.duplicateOf).toEqual(["900"]);

    const second = runHook(HOOK, `${REDRAFT} --label ${FILING_OVERRIDE_LABEL}`);
    expect(second.blocked, "the re-draft is allowed — nothing here makes the gate stricter").toBe(false);

    const override = rowsFor(TITLE).at(-1)!;
    // The defect, in one assertion: this read `false` before #1536.
    expect(override.overridden).toBe(true);
    // And it NAMES the refusal it waived rather than implying it.
    expect(override.refiledAfter).toBe(refusal.at);
    expect(override.duplicateOf).toEqual(["900"]);
    // The adjudication's own output is untouched: this filing really did
    // not reproduce the collision, and the row must not pretend it did.
    expect(override.refusal, "the live verdict stays what the scorer returned").toBeNull();
    expect(second.reason).toContain(FILING_OVERRIDE_LABEL);
  }, 15_000);

  test("FG-101 BASELINE: an override over a LIVE refusal is still recorded, with no ledger at all", async () => {
    // `readLedger: () => []` is the control. Without it this row would be
    // green under a change that recorded every override from the prior-row
    // lookup and broke the live path — two mechanisms, one observable.
    const r = await filingGate(`${DUPLICATE_FILING} --label ${FILING_OVERRIDE_LABEL}`, {
      projectRoot: scratch,
      readExisting: async () => measuredCorpus(OPEN_ISSUES.map(i => ({ ...i, id: String(i.number) }))),
      readLedger: () => [],
    });
    expect(r.rows[0].refusal, "the live verdict is a refusal").toBe("DUPLICATE");
    expect(r.rows[0].overridden).toBe(true);
    expect(r.rows[0].refiledAfter, "and no prior row was involved").toBeNull();
    expect(r.refusal, "an override does not block").toBeNull();
  });

  test("FG-102: the same re-draft WITHOUT the label is allowed, and says so", () => {
    expect(runHook(HOOK, REFUSED).blocked).toBe(true);
    const refusal = rowsFor(TITLE).at(-1)!;

    const second = runHook(HOOK, REDRAFT);
    // Not stricter. #1536 says in as many words that the defect is the
    // re-draft being INVISIBLE, not its getting through.
    expect(second.blocked).toBe(false);

    const row = rowsFor(TITLE).at(-1)!;
    expect(row.emitted).toBe(true);
    // The label is still what an override means, so this is NOT one...
    expect(row.overridden).toBe(false);
    // ...and the prior refusal is on the row anyway, which is the whole
    // difference between a counted waiver and a silent paraphrase.
    expect(row.refiledAfter).toBe(refusal.at);
    expect(second.reason).toContain("refused at");
  }, 15_000);

  test("FG-103: a ledger that cannot be read is UNMEASURED, not an empty one", () => {
    // `.claude/rules/config-access.md`: an absent store and an unreadable
    // one are different facts, and only one of them is a reading. Collapsed
    // here, a machine that has never filed anything would get a note on its
    // first `gh issue create` — or, far worse, an override attributed to no
    // refusal would be indistinguishable from one there was none to find.
    expect(readLedgerRows(join(scratch, "no-such-ledger.jsonl")), "absent is empty").toEqual([]);
    expect(readLedgerRows(scratch), "a directory cannot be read").toBeNull();

    // A torn final append is skipped rather than refusing the file: several
    // processes append to one ledger and a half-written line is the
    // expected failure, not a corrupt store.
    const torn = join(scratch, "torn-ledger.jsonl");
    const good = { ...ledgerRows()[0], title: "a complete row" };
    writeFileSync(torn, `${JSON.stringify(good)}\n{"at":"2026-`, "utf-8");
    expect(readLedgerRows(torn)?.map(r => r.title)).toEqual(["a complete row"]);
  });

  test("FG-103: `priorRefusalFor` matches a refusal and nothing else", () => {
    const base: FilingLedgerRow = {
      at: "2026-10-24T10:00:00.000Z",
      key: "b/0",
      id: "new",
      title: TITLE,
      symptomHash: "h",
      category: "correctness",
      severity: null,
      disposition: "DROP",
      refusal: "DUPLICATE",
      emitted: false,
      withheldBy: "DUPLICATE",
      jury: null,
      duplicateOf: ["900"],
      overridden: false,
      refiledAfter: null,
      exemption: null,
      run: null,
    };
    const older = { ...base, at: "2026-10-24T09:00:00.000Z" };
    // The most recent wins, and the walk must not depend on file order.
    expect(priorRefusalFor(TITLE, [base, older])?.at).toBe(base.at);
    expect(priorRefusalFor(TITLE, [older, base])?.at).toBe(base.at);

    expect(priorRefusalFor("a different title", [base]), "another finding").toBeNull();
    expect(priorRefusalFor(TITLE, [{ ...base, refusal: null }]), "an ordinary allow").toBeNull();
    // A refusal that was overridden still REACHED the tracker, so it is not
    // a refusal a later filing can be a re-draft of.
    expect(priorRefusalFor(TITLE, [{ ...base, emitted: true, overridden: true }])).toBeNull();

    // The three shapes that are NOT a refusal and look like one. The first
    // spelling of this predicate admitted all three, and `FG-48 CONTROL`
    // caught it on an UNMEASURED row left by an unrelated case.
    expect(
      priorRefusalFor(TITLE, [{ ...base, refusal: "UNMEASURED", withheldBy: "UNMEASURED" }]),
      "UNMEASURED is not a refusal — it is the state of not having adjudicated",
    ).toBeNull();
    expect(
      priorRefusalFor(TITLE, [{ ...base, refusal: null, withheldBy: COMMAND_BLOCKED }]),
      "a clean clause withheld by its sibling was never adjudicated down",
    ).toBeNull();
    expect(
      priorRefusalFor(TITLE, [{ ...base, withheldBy: COMMAND_BLOCKED }]),
      "and nor was a clause the command blocked before its own verdict landed",
    ).toBeNull();
  });
});

/**
 * FG-120..FG-139: not filing is the default, and the gate asks (#1595).
 *
 * `lib/finding-arbiter.ts` decided this in its own docblock — *"THE DEFAULT
 * IS A COMMENT, NOT AN ISSUE … `Disposition` defaults to `COMMENT`, `ISSUE`
 * requires an explicit declared reason from the caller"* — and the decision
 * never reached the path agents use. The hook ran category, dedupe and
 * `NO_CLAIM`, and none of the three asks *should this have been a comment?*
 *
 * Measured when #1595 was filed: 772 issues ever, 48 open, 3 older than three
 * days, and 70–85% of everything closed each day since 2026-10-20 had been
 * filed under six hours before it closed. Filing tracked closing almost
 * exactly — 57 filed against 53 closed that day, 125 against 109 two days
 * earlier — while `open` stayed flat. The hook-side half of the CRC-N3 item
 * about flagging a class rather than an instance is the second block below.
 *
 * ## This gate's failure mode is SILENCE, so the controls are the deliverable
 *
 * A declaration check that always passes refuses nothing and looks exactly
 * like a declaration check everybody satisfies. Four properties, and the
 * third is the one a careless version of this file would miss:
 *
 * 1. undeclared is REFUSED, and the refusal names the comment target;
 * 2. declared is ALLOWED — a gate that refuses everything is not a bar, and
 *    `lib/issue-filing-gate.ts`'s own header warns against exactly that;
 * 3. a mutant that makes the reason check ALWAYS PASS turns a case red.
 *    **The mutant a parse-only test misses is `M1`**: `adjudicateFiling`
 *    still calls `declaredExemption`, still gets the right answer out of it,
 *    and never acts on it. Every assertion about parsing stays green under
 *    M1 — only an assertion about the VERDICT moves, which is why FG-136
 *    reads `outcome` and not `exemption`;
 * 4. the population is asserted: N filings in, N rows on the ledger. An
 *    absent row is UNMEASURED, never an empty population.
 *
 * ## Predicted before running, as values
 *
 * Every row below carries its predicted value in its assertion rather than a
 * direction, because "I expect this to fail" cannot be wrong. The one
 * prediction that was WRONG when this block was first run is recorded at
 * FG-133, and it is kept rather than quietly corrected.
 */
describe("FG-120..FG-135: a filing declares why it cannot be a comment", () => {
  /** The three readings of a comment target, as the gate may be handed them. */
  const onPr: CommentTarget = { reading: "PR", number: 1595, branch: "rg/1595-filing-default" };
  const noPr: CommentTarget = { reading: "NO_PR", branch: "rg/1595-filing-default" };
  const unknownTarget: CommentTarget = { reading: "UNMEASURED", why: "the API said 403" };

  /**
   * A novel, claim-naming correctness finding that declares NOTHING.
   *
   * Every stage before the new one must clear it, or this block would be
   * measuring the stage it shares an input with rather than the new one.
   */
  // #1741: it carries the form sections too, for the reason the docblock
  // above gives. Without them the new MALFORMED stage clears it instead, and
  // the pair below would differ on two axes rather than one.
  const UNDECLARED =
    'gh issue create --title "zqxjSweepBudget abandons a sweep it started" ' +
    '--body "`zqxjSweepBudget` in lib/zqxj-sweep.ts drops 31 of 44 commands, over 9107 runs. ' +
    `Claim 4.\n\n${SERVES_NONE}\n\n${FORM_SECTIONS}"`;

  /** The same filing, declaring one of the three. The only axis that moves. */
  const DECLARED_FILING = `${UNDECLARED.slice(0, -1)} ${EXEMPTION_PREFIX} out-of-pr-diff"`;

  const allow = async () => measuredCorpus([]);
  const gateOn = (cmd: string, target: CommentTarget = onPr) =>
    filingGate(cmd, {
      projectRoot: scratch,
      readExisting: allow,
      readLedger: () => [],
      readTarget: async () => target,
    });

  test("FG-120: a filing declaring no reason it cannot be a comment is REFUSED", async () => {
    const v = await adjudicateFiling(filingAttempts(UNDECLARED)[0], allow);
    expect(v.outcome).toBe("REFUSE");
    expect(v.refusal).toBe("COMMENT_INSTEAD");
    // The premise, asserted rather than assumed: no EARLIER stage is what
    // refused it. Without this the row could be witnessing the dedupe.
    //
    // Through `DROPPED_CATEGORIES` and not against a literal category name:
    // the first spelling asserted `"correctness"` and the classifier returns
    // `"unclassified"` for this fixture, which is a true statement about the
    // classifier and NOT the property being claimed here. The property is
    // that the category stage did not drop it.
    expect(DROPPED_CATEGORIES.has(v.category), `the category stage cleared it (${v.category})`).toBe(false);
    expect(v.duplicateOf, "and nothing collided, so the dedupe cleared it").toEqual([]);
    expect(namedClaim(UNDECLARED), "and it names a claim, so NO_CLAIM is not what fired").toBe(4);
  });

  test("FG-121 CONTROL: the same filing WITH a declaration is ALLOWED", async () => {
    // A gate that refuses everything is not a bar. This is the row that
    // separates "the declaration is read" from "this fixture is refused",
    // and the declaration sentence is the only thing that differs.
    const v = await adjudicateFiling(filingAttempts(DECLARED_FILING)[0], allow);
    expect(v.outcome).toBe("ALLOW");
    expect(v.refusal).toBeNull();
    expect(v.exemption).toBe("out-of-pr-diff");
  });

  describe("the origin card of an open PR with no closing reference (#4706)", () => {
    const ORIGIN = `${UNDECLARED.slice(0, -1)}\n\nClosed by PR #1595"`;
    const zeroRefs: CommentTarget = { ...onPr, closingRefs: 0 } as CommentTarget;
    const adjudicateOn = (cmd: string, target: CommentTarget) =>
      adjudicateFiling(filingAttempts(cmd)[0], allow, undefined, async () => target);

    test("zero closing references and a `Closed by PR #N` line naming that PR: not COMMENT_INSTEAD", async () => {
      const v = await adjudicateOn(ORIGIN, zeroRefs);
      expect(v.refusal).toBeNull();
      expect(v.outcome).toBe("ALLOW");
    });

    test("CONTROL: the PR already has a closing reference: still COMMENT_INSTEAD", async () => {
      const v = await adjudicateOn(ORIGIN, { ...onPr, closingRefs: 1 } as CommentTarget);
      expect(v.refusal).toBe("COMMENT_INSTEAD");
    });

    test("CONTROL: no `Closed by PR #N` line: still COMMENT_INSTEAD", async () => {
      expect((await adjudicateOn(UNDECLARED, zeroRefs)).refusal).toBe("COMMENT_INSTEAD");
    });

    test("CONTROL: the line names another PR, or the closing references were not read: still COMMENT_INSTEAD", async () => {
      expect((await adjudicateOn(ORIGIN.replace("#1595", "#1596"), zeroRefs)).refusal).toBe("COMMENT_INSTEAD");
      expect((await adjudicateOn(ORIGIN, onPr)).refusal).toBe("COMMENT_INSTEAD");
      expect((await adjudicateOn(ORIGIN, noPr)).refusal).toBe("COMMENT_INSTEAD");
      expect((await adjudicateOn(ORIGIN, unknownTarget)).refusal).toBe("COMMENT_INSTEAD");
    });

    test("closingReferenceCount reads a PR body's closing references", () => {
      expect(closingReferenceCount("Fixes #12")).toBe(1);
      expect(closingReferenceCount("Refs #12, closing #13")).toBe(0);
      expect(closingReferenceCount(null)).toBe(0);
    });
  });

  test("FG-122: the refusal NAMES the comment target and says which", async () => {
    const r = await gateOn(UNDECLARED, onPr);
    expect(r.refusal ?? "", "the command is blocked and the refusal is what the agent reads")
      .toContain("PR #1595");
    expect(r.refusal ?? "").toContain("Post it as a comment");
  });

  test("FG-123: the three target readings produce three different sentences", () => {
    // `NO_PR` is a READING and not a gap: a branch with no open PR is a state
    // an agent can act on. Collapsing it into UNMEASURED would be the Silent
    // Default Substitution `.claude/rules/config-access.md` forbids, in the
    // one sentence the agent actually reads.
    expect(commentTargetSentence(onPr)).toContain("PR #1595");
    expect(commentTargetSentence(noPr)).toContain("no open PR");
    expect(commentTargetSentence(noPr)).not.toContain("UNMEASURED");
    expect(commentTargetSentence(unknownTarget)).toContain("UNMEASURED");
    expect(commentTargetSentence(unknownTarget), "and the reading's OWN why, never one composed here")
      .toContain("the API said 403");
  });

  test("FG-124: the list is CLOSED — a token outside it is not a declaration", () => {
    // The hole every format-only check has, closed the way `namedClaim`
    // closes it: by bounding the value rather than by shaping it. Free text
    // here would be the same bar as NO_CLAIM, which three of four filings on
    // 2026-10-23 cleared in one sentence each.
    for (const token of Object.keys(COMMENT_EXEMPTIONS) as CommentExemption[]) {
      expect(declaredExemption(`${EXEMPTION_PREFIX} ${token}`), token).toBe(token);
    }
    for (const miss of [
      `${EXEMPTION_PREFIX} because I need it tracked`,
      `${EXEMPTION_PREFIX} out-of-scope`,
      `${EXEMPTION_PREFIX} important`,
      "out-of-pr-diff",
      "This cannot be a comment.",
    ]) {
      expect(declaredExemption(miss), miss).toBeNull();
    }
  });

  test("FG-125: the spellings a person actually types all read", () => {
    for (const text of [
      "Cannot be a comment: green-check-lies",
      "cannot be a comment: green-check-lies",
      "CANNOT BE A COMMENT: GREEN-CHECK-LIES",
      "Cannot be a comment:  `green-check-lies`",
      "…and so: Cannot be a comment: green-check-lies — the required check goes green.",
      "Cannot be a comment: not-a-token\nCannot be a comment: green-check-lies",
    ]) {
      expect(declaredExemption(text), text).toBe("green-check-lies");
    }
  });

  test("FG-126: the refusal's own text does NOT satisfy the gate", () => {
    // An agent that re-files after a refusal pastes the refusal. An allowlist
    // that names what it exempts becomes evidence those things were named —
    // so the gate's own words must not clear the gate. Measured by feeding
    // the string back through the reader rather than by trusting the layout.
    for (const target of [onPr, noPr, unknownTarget]) {
      const text = exemptionReason(target);
      expect(text, "the refusal does list the tokens, or it is not actionable")
        .toContain("out-of-pr-diff");
      expect(declaredExemption(text), "and listing them does not declare one").toBeNull();
    }
  });

  test("FG-127: a DUPLICATE is still DUPLICATE, not COMMENT_INSTEAD", async () => {
    // "Already filed as #900" is actionable; "declare why this cannot be a
    // comment" about a finding that should not be filed at all sends the
    // agent to do the wrong work. The ordering, asserted rather than said.
    const v = await adjudicateFiling(filingAttempts(DUPLICATE_FILING)[0], async () =>
      measuredCorpus([{ id: "900", title: "retryBudget gives up early", body: DUPLICATE_BODY }]),
    );
    expect(v.refusal).toBe("DUPLICATE");
  });

  test("FG-128: a claimless, undeclared filing is NO_CLAIM — the order is deliberate", async () => {
    // The one ordering choice in #1595 worth defending. Putting this stage
    // before `NO_CLAIM` makes NO_CLAIM unreachable for the common filing —
    // a shipped gate deleted as a side effect of adding one — and the round
    // trip it would save does not exist: `refusalMessage` already tells
    // every refused filing to fix it in the PR or answer it in a comment.
    const claimless = UNDECLARED.replace(" Claim 4.", "");
    expect(namedClaim(claimless), "the fixture really does name no claim").toBeNull();
    const v = await adjudicateFiling(filingAttempts(claimless)[0], allow);
    expect(v.refusal).toBe("NO_CLAIM");
  });

  test("FG-129: an UNMEASURED tracker outranks the declaration test", async () => {
    // A policy refusal that outranks a reading failure is a reading failure
    // nobody ever sees.
    const v = await adjudicateFiling(filingAttempts(UNDECLARED)[0], async () =>
      unmeasuredCorpus("the open-issue set could not be read"),
    );
    expect(v.outcome).toBe("UNMEASURED");
    expect(v.refusal).toBe("UNMEASURED");
  });

  test("FG-130: the override label does NOT post an undeclared filing", async () => {
    // **Reversed on 2026-10-25, and the reversal is the point.** This case
    // used to assert that the label posts an undeclared filing and records
    // the refusal it waived. That made the comment DEFAULT waivable by a
    // token the refusal itself told the agent to use, so the closed list of
    // three exceptions had a fourth member spelled in the message enforcing
    // it — and `arbiter-override` was already on 7 of the 140 issues filed
    // in the two days before this gate shipped.
    //
    // **What this case binds to changed under it, and the honest note is
    // that it is no longer the map.** When the reversal landed, removing
    // `COMMENT_INSTEAD` from `UNWAIVABLE_REFUSALS` turned this row red —
    // measured, at `df839b30`. Then `overrideOf` gained its declaration
    // read, and a clause refused `COMMENT_INSTEAD` is BY DEFINITION one
    // whose `exemption` is null, so the label is refused here whether or
    // not the map entry exists. This row still asserts a true and necessary
    // invariant — an undeclared filing does not reach the tracker under the
    // label — it just no longer discriminates WHICH binding delivers it.
    // `FG-177` is where the two are separated: M7 for the message, M8 for
    // the gate. Raised by the AI review of this PR, which was right, and
    // right about three rows rather than the one I had already found.
    //
    // The declaration costs one line. Nothing legitimate needs the label
    // here, and the route it opened is the one that wins by making the
    // filing WORSE: delete the declaration, add the flag.
    const r = await gateOn(`${UNDECLARED} --label ${FILING_OVERRIDE_LABEL}`);
    expect(r.refusal, "the label carried an undeclared filing to the tracker").not.toBeNull();
    expect(r.rows[0].refusal).toBe("COMMENT_INSTEAD");
    expect(r.rows[0].overridden, "and the ledger must not say a label waived it").toBe(false);
    expect(r.rows[0].emitted).toBe(false);

    // CONTROL, one axis — the same command with the declaration present and
    // NO label. Without it this case is satisfied by a gate that refuses
    // every filing, which is a gag and not a default.
    const declared = await gateOn(DECLARED_FILING);
    expect(declared.refusal, "a declared filing still goes through").toBeNull();
    expect(declared.rows[0].emitted).toBe(true);
  });

  test("FG-131: N filings in, N dispositions recorded — on the real ledger", async () => {
    // The POPULATION, read off the file the hook appends to rather than off
    // a return value. An absent row is UNMEASURED, never an empty
    // population, so the count is asserted before anything about its
    // contents — and the three clauses are deliberately three DIFFERENT
    // outcomes, because three rows that agree cannot show a missing one.
    const before = ledgerRows().length;
    const r = runHook(HOOK, `${DECLARED_FILING} && ${UNDECLARED} && ${DROPPED_FILING}`);
    expect(r.blocked, "the command is blocked, and every clause is still recorded").toBe(true);
    const mine = ledgerRows().slice(before);
    expect(mine, "three clauses in, three rows out").toHaveLength(3);
    expect(
      mine.map(x => x.disposition),
      "and a disposition on every one of them, kept and dropped alike",
    ).toEqual(["ISSUE", "DROP", "DROP"]);
    expect(mine.map(x => x.refusal)).toEqual([null, "COMMENT_INSTEAD", "DROPPED_CATEGORY"]);
  });

  test("FG-132: the declared reason is on the row, allowed and refused alike", async () => {
    // Scope item 3. The rate #1595 wants computable is per CLASS and its
    // denominator is EVERY row in the class, so a column carried only on the
    // refusals could never supply one. `symptomHash` is the class key and
    // has been on the row since #1261, so this needs one new column.
    const r = await gateOn(`${DECLARED_FILING} && ${UNDECLARED}`);
    expect(r.rows.map(x => x.exemption)).toEqual(["out-of-pr-diff", null]);
    expect(
      r.rows.every(x => typeof x.symptomHash === "string" && x.symptomHash !== ""),
      "and the class key the rate groups by is on both",
    ).toBe(true);
  });

  test("FG-133: two clauses of one class in one command — the second is refused", async () => {
    // **The prediction that was wrong.** Before running this block I
    // predicted FG-66 and FG-71 — both of which file `NOVEL_FILING` twice in
    // one command — would go red when this stage landed. They did not: they
    // assert on row identity and row count, which a refusal does not move.
    // So the in-run class check had to be asserted here, on the verdict,
    // rather than inferred from a suite that stayed green.
    const r = await gateOn(`${DECLARED_FILING} && ${DECLARED_FILING}`);
    expect(r.rows.map(x => x.refusal)).toEqual([null, "SAME_CLASS_IN_RUN"]);
    expect(r.refusal ?? "", "and the refusal names the clause to fold it into").toContain("clause 1");
    expect(r.refusal ?? "").toContain("every instance");
  });

  test("FG-134 CONTROL: two clauses of DIFFERENT classes are capped, not class-refused", async () => {
    // Without this row FG-133 would be witnessing "the second clause of a
    // command is refused", which is a gate on the `&&` and not on the class.
    //
    // Under `FILINGS_PER_RUN = 1` the second clause is refused either way,
    // so the control is no longer *allowed vs refused* — it is WHICH
    // refusal, and that is the stronger form: the only axis that moves
    // between this row and FG-133 is whether the two clauses share a class,
    // and the refusal value follows it exactly.
    const r = await gateOn(`${DECLARED_FILING} && ${NOVEL_FILING}`);
    expect(r.rows.map(x => x.refusal)).toEqual([null, "OVER_CAP"]);
  });

  test("FG-135: a clause never collides with ITSELF", async () => {
    // The cheapest wrong implementation compares each clause against a list
    // it has already been added to, which refuses every single-clause filing
    // in the tree and reads exactly like a gate that works.
    const r = await gateOn(DECLARED_FILING);
    expect(r.rows).toHaveLength(1);
    expect(r.rows[0].refusal).toBeNull();
  });

  test("FG-136: `filingFinding` is the one binding both readers use", () => {
    // Two spellings of "what finding is this command filing" would be two
    // deciders for one question, and the second always agrees with the first
    // until the day it does not.
    const [attempt] = filingAttempts(DECLARED_FILING);
    const { finding, body } = filingFinding(attempt);
    expect(finding.title).toBe(attempt.title);
    expect(body).toBe(attempt.body);
    // A body-file that cannot be read: `body` is null, the finding still
    // carries the inline text. Different fields, different facts.
    const unreadable = filingFinding({ ...attempt, bodyFile: "/nope.md" }, () => null);
    expect(unreadable.body).toBeNull();
    expect(unreadable.finding.body).toBe(attempt.body);
  });
});

/**
 * FG-137..FG-139: the reason check, removed and observed (#1595).
 *
 * The mutant is a real copy of `lib/issue-filing-gate.ts`, not a predicate
 * re-spelled in this file. `FG-68` records why that was not possible there —
 * *"a mutant copy … in a scratch directory cannot resolve its own relative
 * imports and would fail to LOAD, which on a count reads exactly like a guard
 * that held"* — and `buildMutant` is the answer to it: every sibling of the
 * real module is symlinked beside the mutant, so each relative import
 * resolves to the code under test and nothing is rewritten.
 *
 * ## Four things the builder asserts rather than assumes
 *
 * - **the anchor appears exactly once**, or a mutation that did not apply
 *   reads exactly like one that did;
 * - **every relative import of the mutant source has a sibling in its
 *   directory**, so a module-resolution death cannot be mistaken for a
 *   refusal. Type-only imports are erased at transpile and need no sibling
 *   at runtime; they are asserted anyway, because the cost is nothing and
 *   the alternative is a rule about which imports count;
 * - **each mutant gets its OWN directory.** Bun resolves a dynamic
 *   `import()` against a cached listing of the containing directory, so two
 *   mutants written into one scratch dir give row one a load and row two a
 *   miss, with `existsSync` true for both — byte-identical to the mutant
 *   being rejected on the merits;
 * - **the mutant LOADS and still allows the declared filing**, read before
 *   any mutation row below it.
 *
 * ## The two mutants, and which one a careless test misses
 *
 * | id | mutation | what it models |
 * |---|---|---|
 * | `M1` | `declared === null` → `false` | the gate PARSES the declaration and never acts on it |
 * | `M2` | the closed-list membership test is dropped | the list is open: any word declares |
 *
 * **M1 is the one requiring care.** Under it `declaredExemption` is still
 * called, still returns the right value, and still reaches the ledger row —
 * so every assertion about parsing, and every assertion about `exemption`,
 * stays green. Only an assertion on the VERDICT moves. FG-137 reads
 * `outcome`, and FG-139 states the miss by measuring it: the field a
 * parse-only test would have asserted is shown to be identical across the
 * real gate and M1.
 */
describe("FG-137..FG-139, FG-153, FG-156, FG-158, FG-169, FG-177: a mutant turns a case red", () => {
  const LIB = join(REPO, "lib");
  const UNIT = "issue-filing-gate.ts";

  /**
   * A real mutant of the module, in a directory of its own, built once.
   *
   * Memoised so a later row can reach an earlier row's mutant without
   * depending on execution order and without a second `symlinkSync` over the
   * same names — and so the directory-per-mutant property above holds by
   * construction rather than by every caller remembering it.
   */
  const built = new Map<string, string>();
  function buildMutant(name: string, anchor: string, replacement: string): string {
    const already = built.get(name);
    if (already !== undefined) return already;
    const dir = join(scratch, `mut-${name}`);
    mkdirSync(dir, { recursive: true });
    const src = readFileSync(join(LIB, UNIT), "utf-8");
    expect(src.split(anchor).length - 1, `the ${name} anchor must appear exactly once in ${UNIT}`).toBe(1);

    const carried = new Set<string>();
    for (const file of readdirSync(LIB)) {
      if (file === UNIT) continue;
      symlinkSync(join(LIB, file), join(dir, file));
      carried.add(file);
    }
    // Asserted, not assumed: a missing sibling is a load failure, and a load
    // failure reads as a refusal on every channel this battery watches.
    const wanted = [...src.matchAll(/from "\.\/([A-Za-z0-9._-]+)"/g)].map(m => `${m[1]}.ts`);
    expect(wanted.length, "the mutant really does import siblings").toBeGreaterThan(0);
    expect(
      wanted.filter(f => !carried.has(f)),
      `every relative import of the mutant must have a sibling in ${dir}`,
    ).toEqual([]);

    const at = join(dir, UNIT);
    writeFileSync(at, src.replace(anchor, replacement), "utf-8");
    built.set(name, at);
    return at;
  }

  /** `M1` — the declaration is read and never acted on. */
  const M1 = "declared === null";
  /** `M2` — the closed list stops being closed. */
  const M2 = "if (Object.hasOwn(COMMENT_EXEMPTIONS, token)) return token as CommentExemption;";
  /**
   * `M3` — the cap never binds, however much the run has filed.
   *
   * The anchor is `spent >= clauseCap`, not `spent >= FILINGS_PER_RUN`: the
   * allowance is resolved per command (direct-ship mode earns a larger one)
   * and then per CLAUSE (#1961 — a filing the project's work queue claims is
   * judged against a higher ceiling). `buildMutant` asserts an anchor
   * appears EXACTLY once, so both renames turned this row red rather than
   * leaving it green against a mutation that no longer applied — which is
   * the only reason either rename was safe.
   */
  const M3 = "spent >= clauseCap";
  /** `M4` — every refusal becomes waivable, including the cap. */
  const M4 = "return refusal === null || !(refusal in UNWAIVABLE_REFUSALS);";
  /** `M5` — the cap stops seeing filings the label would carry through. */
  const M5 = "|| overrideOf(read2)";
  /** `M6` — the reservation is taken and its position is never read. */
  const M6 = "ordinal > io.cap";
  /**
   * `M7` — the comment DEFAULT goes back to being waivable by a label.
   *
   * The MEMBERSHIP, not the predicate: `M4` forces `waivableRefusal` true
   * for everything and would kill a case about the cap just as readily.
   * This removes one key and leaves the other two, so the only behaviour
   * that can move is the one `FG-177` is about.
   */
  const M7 = "  COMMENT_INSTEAD:\n";
  /**
   * The declaration read inside `overrideOf` — the sibling-refusal fix.
   *
   * Separate from `M7` because after that fix the two bindings no longer
   * control the same thing: `M7` decides what the refusal MESSAGE says, and
   * this decides what the GATE does. `FG-177` runs both and asserts which
   * is which, because a mutant that moves nothing is indistinguishable from
   * a case that never exercised the branch.
   */
  const M8 = "      v.exemption !== null &&";

  // #1741: the form sections are part of the SHARED input, so the mutants
  // below move the declaration and nothing else. A fixture short a section
  // would be refused MALFORMED under both the real gate and M1, and M1's row
  // would then read "still refused" while witnessing a different stage.
  const UNDECLARED =
    'gh issue create --title "zqxjMutantProbe abandons a sweep it started" ' +
    '--body "`zqxjMutantProbe` in lib/zqxj-mutant.ts drops 23 of 58 commands, over 7731 runs. ' +
    `Claim 4.\n\n${SERVES_NONE}\n\n${FORM_SECTIONS}"`;
  const DECLARED_FILING = `${UNDECLARED.slice(0, -1)} ${EXEMPTION_PREFIX} out-of-pr-diff"`;
  const NONSENSE = `${UNDECLARED.slice(0, -1)} ${EXEMPTION_PREFIX} i-just-want-it-tracked"`;

  type Gate = typeof import("../lib/issue-filing-gate");
  const verdictOf = async (gate: Gate, cmd: string) =>
    gate.adjudicateFiling(gate.filingAttempts(cmd)[0], async () => gate.measuredCorpus([]));

  test("FG-137: M1 — the real gate REFUSES the undeclared filing and M1 allows it", async () => {
    const mutant: Gate = await import(buildMutant("always-declared", M1, "false"));

    // BASELINE FIRST. A mutant that failed to load throws above; a mutant
    // that loaded but refuses everything would make the row below pass for
    // the wrong reason, so the declared control is read before the mutation.
    expect(
      (await verdictOf(mutant, DECLARED_FILING)).outcome,
      "the mutant must load and still ALLOW a declared filing",
    ).toBe("ALLOW");

    expect((await verdictOf(await import("../lib/issue-filing-gate"), UNDECLARED)).outcome).toBe("REFUSE");
    expect(
      (await verdictOf(mutant, UNDECLARED)).outcome,
      "with the reason check removed, the undeclared filing sails through",
    ).toBe("ALLOW");
  });

  test("FG-138: M2 — the closed list is what refuses an invented reason", async () => {
    const mutant: Gate = await import(buildMutant("open-list", M2, "return token as CommentExemption;"));

    expect(
      (await verdictOf(mutant, DECLARED_FILING)).outcome,
      "the mutant must load and still ALLOW a real declaration",
    ).toBe("ALLOW");

    const real = await import("../lib/issue-filing-gate");
    expect(
      (await verdictOf(real, NONSENSE)).refusal,
      "an invented token is not a declaration",
    ).toBe("COMMENT_INSTEAD");
    expect(
      (await verdictOf(mutant, NONSENSE)).outcome,
      "and with the membership test gone, any word somebody types is one",
    ).toBe("ALLOW");
  });

  test("FG-139: the field a PARSE-only test would assert is identical under M1", async () => {
    // The miss, measured rather than described. `exemption` is what a test
    // written to "check the reason was read" would assert, and it is the
    // same value on the real gate and on a gate that ignores the reason
    // entirely. A battery that only varied the input would never see it.
    const mutant: Gate = await import(buildMutant("always-declared", M1, "false"));
    const real = await import("../lib/issue-filing-gate");

    const realV = await verdictOf(real, UNDECLARED);
    const mutantV = await verdictOf(mutant, UNDECLARED);
    expect(mutantV.exemption, "the parse agrees, so a parse assertion cannot tell them apart")
      .toBe(realV.exemption);
    expect(mutantV.outcome, "and the verdict does not, which is the only axis that moves")
      .not.toBe(realV.outcome);
  });

  /**
   * FG-140..FG-141: the live target resolver's two local arms.
   *
   * Only the arms that need no credential are asserted, and that is the
   * point rather than a limitation: both of them are states that would
   * otherwise be reported as `NO_PR`, which is a claim about the tracker.
   * The `PR` arm needs a token and is measured by hand — against this
   * worktree on 2026-10-24 `openPrForBranch` returned
   * `{reading:"NO_PR",branch:"rg/1595-filing-default"}`, a real API call for
   * a branch that had no PR open yet.
   */
  test("FG-153: M3 — the cap is what refuses the second filing of a run", async () => {
    // Property 3 of the four #1595 names: a mutant that makes the cap never
    // bind must turn a case red. `spent >= FILINGS_PER_RUN` is the whole
    // decision, and the mutant is that expression forced to `false`.
    const mutant: Gate = await import(buildMutant("uncapped", M3, "false"));
    const dir = join(scratch, "mut-cap-run");
    mkdirSync(dir, { recursive: true });
    scaffoldOverride(dir);

    const at = "2026-10-24T12:00:00.000Z";
    // The row a spent allowance leaves is the INTENT, not the outcome — the
    // cap counts reservations so that a filing in flight in another process
    // is visible. A fixture built as an emitted row would be a spent
    // allowance the gate cannot see, and every mutant below would go green
    // against a cap that was never loaded.
    const spentRow = {
      at,
      key: `b.1/${at}/0${INTENT_KEY_SUFFIX}`,
      id: "new",
      title: "already filed by this run",
      symptomHash: "h",
      category: "correctness" as const,
      severity: null,
      disposition: "ISSUE" as const,
      refusal: null,
      emitted: false,
      withheldBy: INTENT_PENDING,
      jury: null,
      duplicateOf: [],
      overridden: false,
      refiledAfter: null,
      exemption: "out-of-pr-diff" as const,
      intent: true,
      run: null as string | null,
    };
    const filing =
      'gh issue create --title "zqxjMutantCap loses a sweep" ' +
      `--body "\`zqxjMutantCap\` in lib/zqxj-mutant-cap.ts drops 19 of 37 commands over 8803 runs. Claim 4. ${DECLARED}"`;

    const runOn = (gate: Gate, prior: unknown[], wrote: unknown[] = []) =>
      gate.filingGate(filing, {
        projectRoot: dir,
        now: at,
        readExisting: async () => gate.measuredCorpus([]),
        readLedger: () => prior as never,
        appendLedger: ((r: unknown) => {
          wrote.push(r);
          return true;
        }) as never,
        readTarget: async () => ({ reading: "NO_PR", branch: "b" }) as never,
      });

    // BASELINE FIRST: the mutant loaded, and on an EMPTY ledger it agrees
    // with the real gate. A mutant that refused or allowed everything would
    // make the row below pass for the wrong reason.
    const real: Gate = await import("../lib/issue-filing-gate");
    expect(
      (await runOn(mutant, [])).rows[0].refusal,
      "the mutant must load and still allow a first filing",
    ).toBeNull();
    expect((await runOn(real, [])).rows[0].refusal, "as does the real gate").toBeNull();

    // **This row said "with the cap unable to bind, a run files without
    // limit" and that stopped being true when the race fix landed.** The
    // reservation stage reads the queue AFTER appending, so it refuses an
    // over-cap filing whatever the pre-read decided: M3 no longer produces
    // a bypass, and a mutant that kills nothing is a row that certifies
    // nothing. Restated to the difference that remains, and reported rather
    // than quietly weakened — the pre-read is now a fast path and the
    // ordinal is the decider, which is a design question for the loop
    // refactor and not something to settle by editing an assertion.
    const spent = [{ ...spentRow, run: real.runIdFor(dir).run! }];
    const realWrote: unknown[] = [];
    const mutantWrote: unknown[] = [];
    expect((await runOn(real, spent, realWrote)).rows[0].refusal).toBe("OVER_CAP");
    expect(
      (await runOn(mutant, spent, mutantWrote)).rows[0].refusal,
      "the ordinal refuses it too, so the verdict cannot tell the two apart",
    ).toBe("OVER_CAP");
    // What CAN tell them apart: the real gate refuses before touching the
    // file, and the mutant reserves a slot it has to give straight back.
    expect(realWrote, "the real cap binds before any write").toHaveLength(0);
    expect(mutantWrote.length, "the mutant writes, then releases").toBeGreaterThan(0);
  });

  test("FG-156: M4 — one predicate decides both the waiver and the sentence", async () => {
    // `waivableRefusal` is read twice — by `filingGate` to decide whether the
    // label overrides, and by `refusalMessage` to decide whether to offer it.
    // Forcing it to `true` must move BOTH, or they are not one binding and
    // the pair can drift again exactly as it did: for one review round the
    // gate refused OVER_CAP unwaivably while the message closed by telling
    // the agent to re-run with the label.
    const mutant: Gate = await import(buildMutant("cap-waivable", M4, "return true;"));
    const real: Gate = await import("../lib/issue-filing-gate");
    const dir = join(scratch, "mut-waivable-run");
    mkdirSync(dir, { recursive: true });
    scaffoldOverride(dir);

    const at = "2026-10-24T12:00:00.000Z";
    const filing =
      'gh issue create --title "zqxjWaiverProbe loses a sweep it started" ' +
      `--body "\`zqxjWaiverProbe\` in lib/zqxj-waiver.ts drops 11 of 43 commands over 5207 runs. Claim 4. ${DECLARED}"`;
    const runOn = (gate: Gate, prior: unknown[], cmd: string = filing) =>
      gate.filingGate(cmd, {
        projectRoot: dir,
        now: at,
        readExisting: async () => gate.measuredCorpus([]),
        readLedger: () => prior as never,
        readTarget: async () => ({ reading: "NO_PR", branch: "b" }) as never,
      });

    // BASELINE FIRST, on both: an empty ledger allows, so neither gate is
    // refusing or allowing everything when the mutation rows are read.
    expect((await runOn(mutant, [])).rows[0].refusal, "the mutant loaded").toBeNull();
    expect((await runOn(real, [])).rows[0].refusal, "as did the real gate").toBeNull();

    const spent = [
      {
        at,
        key: `b.1/${at}/0${INTENT_KEY_SUFFIX}`,
        id: "new",
        title: "already filed by this run",
        symptomHash: "h",
        category: "correctness" as const,
        severity: null,
        disposition: "ISSUE" as const,
        refusal: null,
        emitted: false,
        withheldBy: INTENT_PENDING,
        jury: null,
        duplicateOf: [],
        overridden: false,
        refiledAfter: null,
        exemption: "out-of-pr-diff" as const,
        intent: true,
        run: real.runIdFor(dir).run!,
      },
    ];
    const labelled = `${filing} --label ${FILING_OVERRIDE_LABEL}`;

    // Half one, the waiver. The real gate ignores the label; the mutant
    // honours it and the filing reaches the tracker.
    const realLabelled = await runOn(real, spent, labelled);
    expect(realLabelled.rows[0].overridden).toBe(false);
    expect(realLabelled.rows[0].emitted).toBe(false);
    const mutantLabelled = await runOn(mutant, spent, labelled);
    expect(mutantLabelled.rows[0].overridden, "the label now waives the cap").toBe(true);
    // **Not `refusal === null` any more.** It was, and the race fix changed
    // it: the reservation stage reads the queue after appending and refuses
    // regardless, so the command is still blocked. The LEDGER is what M4
    // still moves — a row recording that a label waived a cap no label can
    // waive, which is the measurement #1261 asks this change to expose.
    // Restated rather than deleted: an assertion that stops discriminating
    // is a row that certifies nothing.
    expect(
      mutantLabelled.rows[0].refusal,
      "the ordinal refuses it either way, so the verdict is not the discriminator",
    ).toBe("OVER_CAP");

    // Half two, the sentence. Same mutation, the OTHER reader: with no label
    // at all the refusal stops saying the label is no use here and switches
    // to the stanza for a refusal a label CAN open. A test asserting only
    // the waiver would leave this half of the predicate unmeasured.
    //
    // **The discriminator is the stanza, not the old recipe.** This read
    // `toContain("re-run with --label arbiter-override")` until the waivable
    // stanza stopped spelling the token (2026-10-25) — so the string it
    // looked for now exists nowhere and the row would have gone red for the
    // wrong reason, which is indistinguishable from the predicate having
    // drifted. Both directions are asserted, because the two stanzas are
    // distinguished by which one is ABSENT as much as by which is present.
    const realText = (await runOn(real, spent)).refusal ?? "";
    const mutantText = (await runOn(mutant, spent)).refusal ?? "";
    expect(realText).toContain("does NOT waive this one");
    expect(
      mutantText,
      "the message follows the predicate rather than deciding again",
    ).toContain("A label waives this refusal");
    expect(
      mutantText,
      "and it stops denying the label, which is the half a one-sided check would miss",
    ).not.toContain("does NOT waive this one");
    // Neither stanza hands the token over on a refusal the label would open.
    expect(mutantText, "the mutant must not reintroduce the recipe either").not.toContain(
      FILING_OVERRIDE_LABEL,
    );
  });

  test("FG-158: M5 — the cap sees what the LABEL would carry through, not what is clean", async () => {
    // The round-4 bypass, as a mutation. `wouldEmit` is what makes the cap
    // read the clause's fate after any override; dropping the override term
    // restores the shape the review found, where a waivable refusal plus the
    // label walks straight past the allowance.
    const mutant: Gate = await import(buildMutant("cap-blind-to-override", M5, "|| false"));
    const real: Gate = await import("../lib/issue-filing-gate");
    const dir = join(scratch, "mut-bypass-run");
    mkdirSync(dir, { recursive: true });
    scaffoldOverride(dir);

    const at = "2026-10-24T12:00:00.000Z";
    // **The vehicle changed on 2026-10-25 and the case says why.** This drove
    // the bypass through an UNDECLARED filing, because `COMMENT_INSTEAD` was
    // waivable and making the filing worse was the cheapest route. It is
    // unwaivable now, so that route is closed at its source — and a mutant
    // driven down a closed route goes green by construction, witnessing
    // nothing about M5.
    //
    // So the vehicle is `NO_CLAIM`: declared, so it clears the comment
    // default, and naming no SUCCESS.md claim, so it is refused for a reason
    // the label still waives. The shape M5 models is unchanged — a waivable
    // refusal plus the label walking past the allowance — and this is simply
    // the cheapest spelling of it that still exists.
    const body =
      "`zqxjBypass` in lib/zqxj-bypass.ts drops 13 of 61 commands over 4703 runs.";
    const noClaim =
      `gh issue create --title "zqxjBypass abandons a sweep it started" ` +
      `--body "${body} ${DECLARED}" --label ${FILING_OVERRIDE_LABEL}`;
    const declared =
      `gh issue create --title "zqxjBypass abandons a sweep it started" ` +
      `--body "${body} Claim 4. ${DECLARED}"`;

    const runOn = (gate: Gate, prior: unknown[], cmd: string) =>
      gate.filingGate(cmd, {
        projectRoot: dir,
        now: at,
        readExisting: async () => gate.measuredCorpus([]),
        readLedger: () => prior as never,
        readTarget: async () => ({ reading: "NO_PR", branch: "b" }) as never,
      });

    // BASELINE FIRST, both gates, empty ledger: a declared filing is allowed,
    // so neither is refusing everything when the rows below are read.
    expect((await runOn(mutant, [], declared)).rows[0].refusal, "the mutant loaded").toBeNull();
    expect((await runOn(real, [], declared)).rows[0].refusal, "as did the real gate").toBeNull();

    const spent = [
      {
        at,
        key: `b.1/${at}/0${INTENT_KEY_SUFFIX}`,
        id: "new",
        title: "already filed by this run",
        symptomHash: "h",
        category: "correctness" as const,
        severity: null,
        disposition: "ISSUE" as const,
        refusal: null,
        emitted: false,
        withheldBy: INTENT_PENDING,
        jury: null,
        duplicateOf: [],
        overridden: false,
        refiledAfter: null,
        exemption: "out-of-pr-diff" as const,
        intent: true,
        run: real.runIdFor(dir).run!,
      },
    ];

    const realRow = (await runOn(real, spent, noClaim)).rows[0];
    expect(realRow.refusal).toBe("OVER_CAP");
    expect(realRow.emitted, "nothing reached the tracker").toBe(false);

    // **The bypass this modelled is now closed twice, so the row no longer
    // reaches the tracker under M5 either.** The pre-read cap never looks at
    // a clause it thinks is refused — that is the mutation, and it still
    // happens — but the clause is then `emitted` and the reservation stage
    // reads every emitted row, so the ordinal refuses it. What M5 still
    // moves is WHICH refusal the ledger records and whether the run paid a
    // write for it.
    const mutantRow = (await runOn(mutant, spent, noClaim)).rows[0];
    expect(
      mutantRow.refusal,
      "the ordinal catches what the pre-read was mutated into skipping",
    ).toBe("OVER_CAP");
    expect(mutantRow.emitted, "so the bypass does not reopen").toBe(false);
    expect(
      mutantRow.overridden,
      "and no label waived it, because the stage that refused reads the same predicate",
    ).toBe(false);
  });

  test("FG-177: M7 moves the MESSAGE and M8 moves the GATE — which is which", async () => {
    // `FG-176` asserts that an undeclared filing carrying the label is
    // refused. On its own that is not evidence of WHICH binding did it: the
    // clause is refused `COMMENT_INSTEAD` before any label is considered,
    // so a gate that still honoured the label would produce the same
    // `refusal` value on the row and differ only in `overridden` and
    // `emitted`.
    //
    // **This case changed shape with the sibling-refusal fix, and the honest
    // statement is that M7 no longer moves the gate.** It did, and the row
    // below used to assert it. Then `overrideOf` gained `v.exemption !==
    // null`, and a filing refused `COMMENT_INSTEAD` is BY DEFINITION one
    // whose `exemption` is null — so the declaration read refuses it first
    // and the map membership is redundant for this filing's outcome.
    //
    // Redundant, not dead, and the distinction is the point. The two
    // bindings answer different questions: `UNWAIVABLE_REFUSALS` decides
    // what the refusal SAYS, `overrideOf` decides what the gate DOES. Had
    // this case been left asserting that M7 flips the gate, it would have
    // gone red here and the cheap repair — deleting the declaration read as
    // "already covered" — reopens every sibling route. So each mutant is
    // run against the binding it actually controls, and both are asserted
    // to move something.
    const mutant: Gate = await import(
      buildMutant("comment-default-waivable", M7, "  ZZ_NOT_A_REFUSAL:\n")
    );
    const undeclarable: Gate = await import(buildMutant("declaration-unread", M8, "      true &&"));
    const real: Gate = await import("../lib/issue-filing-gate");
    const dir = join(scratch, "mut-comment-waivable-run");
    mkdirSync(dir, { recursive: true });
    scaffoldOverride(dir);

    const at = "2026-10-25T12:00:00.000Z";
    const labelled = `${UNDECLARED} --label ${FILING_OVERRIDE_LABEL}`;
    const runOn = (gate: Gate, cmd: string) =>
      gate.filingGate(cmd, {
        projectRoot: dir,
        now: at,
        readExisting: async () => gate.measuredCorpus([]),
        readLedger: () => [],
        appendLedger: () => true,
        readTarget: async () => ({ reading: "NO_PR", branch: "b" }) as never,
      });

    // BASELINE FIRST, all three gates: a DECLARED filing is allowed, so none
    // is refusing everything when the rows below are read, and each mutant
    // is known to have loaded. Without this a mutant that died on module
    // resolution reads as one that rejected the bypass on the merits.
    expect((await runOn(mutant, DECLARED_FILING)).rows[0].refusal, "M7 loaded").toBeNull();
    expect((await runOn(undeclarable, DECLARED_FILING)).rows[0].refusal, "M8 loaded").toBeNull();
    expect((await runOn(real, DECLARED_FILING)).rows[0].refusal, "as did the real gate").toBeNull();

    const realRow = (await runOn(real, labelled)).rows[0];
    expect(realRow.refusal).toBe("COMMENT_INSTEAD");
    expect(realRow.overridden, "no label waives the comment default").toBe(false);
    expect(realRow.emitted, "and nothing reaches the tracker").toBe(false);

    // **M7 moves the MESSAGE.** With `COMMENT_INSTEAD` out of the map the
    // refusal stops denying the label and starts describing it as available,
    // which is the text an agent acts on. Asserted on the string because
    // that is the only channel the membership still controls.
    const deny = `--label ${FILING_OVERRIDE_LABEL} does NOT waive this one`;
    const v: FilingAdjudication = {
      outcome: "REFUSE",
      refusal: "COMMENT_INSTEAD",
      reason: "r",
      category: "correctness",
      duplicateOf: [],
      collidingKeys: [],
      symptomHash: "h",
      exemption: null,
    };
    expect(real.refusalMessage(v, FILING_OVERRIDE_LABEL), "the real refusal denies the label").toContain(deny);
    expect(
      mutant.refusalMessage(v, FILING_OVERRIDE_LABEL),
      "with the key removed the refusal stops denying the label",
    ).not.toContain(deny);

    // **M7 no longer moves the GATE, and that is asserted rather than left
    // for a reader to assume.** A silent "both false" here is the shape of a
    // mutant that never loaded; the baseline above rules that out, so this
    // row is the redundancy itself, measured.
    const mutantRow = (await runOn(mutant, labelled)).rows[0];
    expect(mutantRow.refusal, "the refusal value is the same on both").toBe("COMMENT_INSTEAD");
    expect(
      mutantRow.overridden,
      "the declaration read refuses it first, so the membership is redundant HERE",
    ).toBe(false);
    expect(mutantRow.emitted, "and nothing reaches the tracker under M7 either").toBe(false);

    // **M8 needs a DIFFERENT INPUT, and finding that out is the point of
    // running it.** On `labelled` M8 moves nothing, because that clause is
    // refused `COMMENT_INSTEAD` and the map membership blocks it whether or
    // not the declaration is read. Measured, not assumed:
    const m8OnComment = (await runOn(undeclarable, labelled)).rows[0];
    expect(
      m8OnComment.overridden,
      "on a COMMENT_INSTEAD clause the two bindings are genuinely redundant",
    ).toBe(false);

    // The input they must disagree on is the SIBLING refusal — undeclared
    // AND claimless, which is refused `NO_CLAIM`, which IS waivable. There
    // the map membership is never consulted and the declaration read is the
    // only thing standing between the label and the tracker. That is the
    // defect `FG-178` reproduces, and this is the mutant proving which line
    // closed it.
    const unclaimed = UNDECLARED.replace(" Claim 4.", "");
    expect(namedClaim(unclaimed), "the claim really came out").toBeNull();
    expect(unclaimed.length, "the strip matched").toBeLessThan(UNDECLARED.length);
    const siblingLabelled = `${unclaimed} --label ${FILING_OVERRIDE_LABEL}`;

    const realSibling = (await runOn(real, siblingLabelled)).rows[0];
    expect(realSibling.refusal, "the precedence issues the sibling, not the comment default").toBe(
      "NO_CLAIM",
    );
    expect(realSibling.overridden, "and the declaration read refuses the waiver").toBe(false);
    expect(realSibling.emitted, "so nothing reaches the tracker").toBe(false);

    const m8Row = (await runOn(undeclarable, siblingLabelled)).rows[0];
    expect(m8Row.refusal, "same refusal, so `refusal` is not the discriminator").toBe("NO_CLAIM");
    expect(m8Row.overridden, "with the declaration unread the label waives it again").toBe(true);
    expect(m8Row.emitted, "and the undeclared filing reaches the tracker").toBe(true);
  });

  test("FG-169: M6 — the ORDINAL is what stops the second racer, not the pre-read", async () => {
    // `FG-166` asserts the second of two interleaved racers is refused. On
    // its own that is not evidence the ORDINAL did it: a cap that still
    // decided from the pre-read would refuse the second too, as soon as the
    // two stopped being simultaneous. M6 removes the position check and
    // nothing else, so the real gate and this one differ in exactly the
    // reading under test.
    const real: Gate = await import("../lib/issue-filing-gate");
    const mutant: Gate = await import(buildMutant("unordered", M6, "false"));
    const dir = join(scratch, "mut-race-run");
    mkdirSync(dir, { recursive: true });
    scaffoldOverride(dir);
    const at = "2026-10-24T12:00:00.000Z";
    const other = new Date(Date.parse(at) + 1).toISOString();

    const two = 'gh issue create --title "zqxjRaceTwo rebuilds an index it just built" ' +
      `--body "\`zqxjRaceTwo\` in lib/zqxj-race-two.ts rescans 418 refs on 9120 reads. Claim 4. ${DECLARED}"`;
    const one = 'gh issue create --title "zqxjRaceOne loses a sweep it started" ' +
      `--body "\`zqxjRaceOne\` in lib/zqxj-race-one.ts drops 19 of 37 commands over 8803 runs. Claim 4. ${DECLARED}"`;

    /** Both racers read an EMPTY ledger first, then the live one. */
    const raceOn = (gate: Gate, sink: unknown[]) => (cmd: string, now: string) => {
      let reads = 0;
      return gate.filingGate(cmd, {
        projectRoot: dir,
        now,
        readExisting: async () => gate.measuredCorpus([]),
        readLedger: (() => (reads++ === 0 ? [] : [...sink])) as never,
        appendLedger: ((row: unknown) => {
          sink.push(row);
          return true;
        }) as never,
        readTarget: async () => ({ reading: "NO_PR", branch: "b" }) as never,
      });
    };

    const realSink: unknown[] = [];
    const realRace = raceOn(real, realSink);
    expect((await realRace(one, at)).rows[0].emitted, "the real gate's first racer files").toBe(true);
    const realSecond = (await realRace(two, other)).rows[0];
    expect(realSecond.refusal, "and its second is refused on its position").toBe("OVER_CAP");

    const mutantSink: unknown[] = [];
    const mutantRace = raceOn(mutant, mutantSink);
    // BASELINE: the mutant loaded and still allows a first filing, so the row
    // below is not a module that failed to import.
    expect((await mutantRace(one, at)).rows[0].emitted, "the mutant loaded").toBe(true);
    const mutantSecond = (await mutantRace(two, other)).rows[0];
    expect(mutantSecond.refusal, "with no position check, nothing refuses it").toBeNull();
    expect(mutantSecond.emitted, "so both racers file — the race, reopened").toBe(true);
    // Both reserved either way: the mutation is in what the position MEANS,
    // not in whether one was taken. Without this the row above could be an
    // append that silently stopped happening.
    expect(mutantSink, "both took a position and neither gave one back").toHaveLength(2);
    // Three on the real gate: two reservations and the loser's release. The
    // mutant has nothing to release because it never loses, which is the
    // same mutation observed on the other channel.
    expect(realSink, "and the real gate's loser released its slot").toHaveLength(3);
  });

  test("FG-140: a directory that is not a git repository is UNMEASURED, naming it", async () => {
    const notARepo = join(scratch, "not-a-repo");
    mkdirSync(notARepo, { recursive: true });
    const t = await openPrForBranch(notARepo);
    expect(t.reading, "nobody looked — that is not the same as no PR existing").toBe("UNMEASURED");
    expect(t.reading === "UNMEASURED" ? t.why : "").toContain(notARepo);
  });

  test("FG-141: a DETACHED checkout is UNMEASURED, not a branch with no PR", async () => {
    // The two states one observable would collapse: `head=owner:HEAD` returns
    // an empty list, which is byte-identical to a branch nobody has opened a
    // PR for. Only one of them is a reading.
    const repo = join(scratch, "detached");
    mkdirSync(repo, { recursive: true });
    const git = (...args: string[]) =>
      // late-env-ok: the child is `git`, which reads neither of the variables
      // this file writes late — RUNGATE_OPEN_FINDINGS and the ledger session
      // id are both read by the gate under test, in this process, and never
      // by a git subprocess. The detach below is asserted rather than
      // assumed, so a child that somehow lost its environment fails the row.
      spawnSync("git", ["-C", repo, ...args], { encoding: "utf-8" });
    git("init", "-q", "-b", "main");
    git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "x");
    const detach = git("checkout", "-q", "--detach");
    expect(detach.status, "the fixture must really detach, or this row proves nothing").toBe(0);

    const t = await openPrForBranch(repo);
    expect(t.reading).toBe("UNMEASURED");
    expect(t.reading === "UNMEASURED" ? t.why : "").toContain("detached");
  });
});

/**
 * FG-143..FG-154: the cap, which is the gate (#1595, scope item 4).
 *
 * ## Why the declaration above it is not the bar
 *
 * It was written as one and it is not. Applied on 2026-10-24 to the three
 * issues filed that day by the author of the bar — #1591, #1592, #1595 —
 * **all three cleared it**, each on an individually sound argument, through
 * the clause *it makes a green check lie*, which in a repository whose
 * subject is checks that lie admits any true finding. Three for three is
 * not a result a bar produces, and the research predicted it: *"a bar an
 * agent applies by asking 'does this block a goal criterion?' re-decides
 * 100 times a day and will drift."*
 *
 * A count has no clause to argue into. That is the whole of why it is here.
 *
 * ## The number, and the two readings it came from
 *
 * `FILINGS_PER_RUN = 1`, from two independent directions that converge:
 *
 * - Cloudflare, 131,246 reviews: **1.2 findings per review**, deliberately
 *   low. The only published per-unit figure, and `runIdFor` makes our unit
 *   the same unit. Floored, because that number counts an inline comment
 *   and this counts a tracker issue.
 * - This machine on 2026-10-24: **64 issues created in 24h across 284
 *   registered worktrees — 0.23 filings per run per day.** A cap of 1 sits
 *   4.4x above the mean, so it cannot bind the ordinary run and binds only
 *   where a run files a SECOND.
 *
 * ## The four properties, and the one that decides whether this is a gate
 *
 * 1. over the cap is refused **even with a perfect declaration** (FG-143).
 *    If a good reason could defeat it, the cap would be the per-finding
 *    judgement it replaces;
 * 2. under the cap is allowed, so it is a bar and not a ban (FG-144);
 * 3. a mutant that makes the cap never bind turns a case red (FG-153);
 * 4. no label waives it (FG-146) — `arbiter-override` answers claims ABOUT
 *    a finding, and the cap makes none.
 *
 * ## What changed elsewhere, measured
 *
 * Landing this reddened **4** cases in this file, every one of them
 * asserting that two clean filings in ONE command are both allowed —
 * FG-48, FG-50, FG-91 and FG-134. That property is exactly what a cap of 1
 * gives up, so all four were reshaped rather than relaxed, and FG-142 keeps
 * the half FG-91 surrendered. Nothing else in the file moved.
 */
describe("FG-143..FG-176: a numeric cap, which no argument defeats", () => {
  const onPr: CommentTarget = { reading: "PR", number: 1595, branch: "rg/1595-filing-default" };
  const AT = "2026-10-24T12:00:00.000Z";

  /** Two filings that are novel, claim-naming and perfectly declared. */
  const first =
    'gh issue create --title "zqxjCapOne loses a sweep it started" ' +
    `--body "\`zqxjCapOne\` in lib/zqxj-cap-one.ts drops 17 of 29 commands over 6301 runs. Claim 4. ${DECLARED}"`;
  const second =
    'gh issue create --title "zqxjCapTwo miscounts its own retries" ' +
    `--body "\`zqxjCapTwo\` in lib/zqxj-cap-two.ts reports 51 of 83 retries across 4409 sweeps. Claim 4. ${DECLARED}"`;

  /**
   * The same filing with its declaration removed — refused, and NOT waivable.
   *
   * It said "waivable" until 2026-10-25, which was true when written and is
   * now the opposite of what the code does: stripping the declaration gives
   * `COMMENT_INSTEAD`, which is in `UNWAIVABLE_REFUSALS`, and the label is
   * separately refused by `overrideOf`'s declaration read.
   */
  const undeclaredSecond = second.replace(` ${DECLARED}`, "");

  /**
   * The row a filing leaves that the cap counts — its INTENT.
   *
   * A real landed filing leaves two rows: the intent that reserved the
   * allowance, and the outcome the hook writes afterwards. The outcome is
   * deliberately NOT what the cap counts (`FilingLedgerRow.intent` says why
   * counting `emitted` cannot see a filing that is in flight), so a fixture
   * that built one would be a spent allowance the gate does not see — and
   * every cap case here would pass for the wrong reason. `FG-149` holds the
   * counter's population directly.
   */
  const landed = (run: string, at: string = AT): FilingLedgerRow => ({
    at,
    key: `b.1/${at}/0${INTENT_KEY_SUFFIX}`,
    id: "new",
    title: "something this run already filed",
    symptomHash: "h",
    category: "correctness",
    severity: null,
    disposition: "ISSUE",
    refusal: null,
    emitted: false,
    withheldBy: INTENT_PENDING,
    jury: null,
    duplicateOf: [],
    overridden: false,
    refiledAfter: null,
    exemption: "out-of-pr-diff",
    intent: true,
    run,
  });

  /** The OUTCOME row the hook writes after a filing is allowed. */
  const outcome = (run: string, at: string = AT): FilingLedgerRow => ({
    ...landed(run, at),
    key: `b.1/${at}/0`,
    emitted: true,
    withheldBy: null,
    intent: false,
  });

  const gateIn = (cmd: string, projectRoot: string, prior: FilingLedgerRow[]) =>
    filingGate(cmd, {
      projectRoot,
      now: AT,
      readExisting: async () => measuredCorpus([]),
      readLedger: () => prior,
      readTarget: async () => onPr,
    });

  /**
   * Two CHECKOUTS, so "a different run" is an input and not an argument.
   *
   * Real `git init`s rather than bare directories: since `runIdFor` buckets
   * every non-checkout into one `NON_CHECKOUT` allowance, two bare temp dirs
   * would be the SAME run and FG-145 would be asserting the opposite of what
   * it says. A checkout is also what a run is in production.
   */
  let runA: string;
  let runB: string;
  beforeAll(() => {
    runA = join(scratch, "cap-run-a");
    runB = join(scratch, "cap-run-b");
    for (const dir of [runA, runB]) {
      mkdirSync(dir, { recursive: true });
      checkoutAt(dir);
    }
    expect(runOf(runA), "two checkouts, two runs").not.toBe(runOf(runB));
  });

  test("FG-143: over the cap is REFUSED even with a perfect declaration", async () => {
    // **The row that decides whether this is a gate.** The filing is novel,
    // names a claim, declares a reason from the closed list and collides
    // with nothing. Every judgement in this file clears it. The count does
    // not, and no sentence it could carry would change that.
    const r = await gateIn(second, runA, [landed(runOf(runA))]);
    expect(r.rows[0].refusal).toBe("OVER_CAP");
    expect(r.rows[0].exemption, "the declaration was READ, and did not help").toBe("out-of-pr-diff");
    expect(r.refusal ?? "", "and the refusal says so in as many words").toContain(
      "no argument against this",
    );
  });

  test("FG-144 CONTROL: under the cap, the same filing is ALLOWED", async () => {
    // A gate that refuses everything is not a bar. The only axis that moves
    // between this row and FG-143 is whether the run has already filed.
    const r = await gateIn(second, runA, []);
    expect(r.rows[0].refusal).toBeNull();
    expect(r.refusal).toBeNull();
  });

  test("FG-145 CONTROL: a DIFFERENT run has its own allowance", async () => {
    // Pins FG-143 to the RUN rather than to the ledger having any row in
    // it at all. Same ledger, same filing, different directory.
    const spent = [landed(runOf(runA))];
    expect((await gateIn(second, runA, spent)).rows[0].refusal).toBe("OVER_CAP");
    expect((await gateIn(second, runB, spent)).rows[0].refusal, "runB has filed nothing").toBeNull();
  });

  /**
   * A swarm: `workers` fresh checkouts of ONE repository, each filing once, in
   * sequence, each reading the ledger every earlier one wrote (#3286). Rows are
   * appended from what the gate itself returned, so the repository identity on
   * them is the gate's and not the fixture's.
   */
  async function swarm(workers: number, remote?: RemoteReading): Promise<{ cleared: number; refused: string[] }> {
    const ledgerSoFar: FilingLedgerRow[] = [];
    const refused: string[] = [];
    let cleared = 0;
    for (let i = 0; i < workers; i++) {
      const dir = freshRun();
      const r = await filingGate(second, {
        projectRoot: dir,
        now: AT,
        readExisting: async () => measuredCorpus([]),
        readLedger: () => ledgerSoFar,
        appendLedger: row => {
          ledgerSoFar.push(row);
          return true;
        },
        readTarget: async () => onPr,
        ...(remote === undefined ? {} : { readRemote: () => remote }),
      });
      if (r.rows[0].emitted) cleared += 1;
      else refused.push(r.rows[0].refusal ?? "NONE");
    }
    return { cleared, refused };
  }

  test("#3809: the intent a Bash command reserves carries that command's tool_use_id, and only the intent", async () => {
    // The release hook runs as another process and can only name the
    // intent by this id (test/filing-intent-release.test.ts). Without the
    // option the intent is unnameable, which reads as `null`.
    const rowsOut: FilingLedgerRow[] = [];
    const reserve = async (toolUseId?: string) => {
      rowsOut.length = 0;
      await filingGate(second, {
        projectRoot: freshRun(),
        now: AT,
        ...(toolUseId === undefined ? {} : { toolUseId }),
        readExisting: async () => measuredCorpus([]),
        readLedger: () => rowsOut,
        appendLedger: row => (rowsOut.push(row), true),
        readTarget: async () => onPr,
      });
      return rowsOut.filter(r => r.intent === true);
    };
    const named = await reserve("toolu_gate_3809");
    expect(named.length, "the command reserved one intent").toBe(1);
    expect(named[0].toolUseId).toBe("toolu_gate_3809");
    expect((await reserve())[0].toolUseId, "no id given: unnameable, not undefined-by-accident").toBeNull();
  });

  test("FG-314: a swarm of fresh checkouts shares ONE daily budget per repository (#3286)", async () => {
    // Every checkout here has an allowance of its own and has filed nothing,
    // so the per-run cap admits all of them. Only a count that spans
    // checkouts refuses the overflow: a gate counting per checkout alone lets
    // all `workers` through, which is the defect.
    const workers = REPO_FILINGS_PER_DAY_RELAXED + 3;
    const { cleared, refused } = await swarm(workers);
    expect(cleared, "exactly the repository's budget reaches the tracker").toBe(REPO_FILINGS_PER_DAY_RELAXED);
    expect(refused, "and every filing past it is the cap, not a duplicate or a read failure").toEqual(
      Array(3).fill("OVER_CAP"),
    );
  }, 120_000);

  test("FG-315 CONTROL: a swarm under the repository budget is untouched, and another repository has its own", async () => {
    // One axis: the same swarm, below the budget. Without this row FG-314 is
    // satisfied by a gate that refuses everything past the first filing.
    expect((await swarm(REPO_FILINGS_PER_DAY_RELAXED)).cleared, "the whole budget is spendable").toBe(
      REPO_FILINGS_PER_DAY_RELAXED,
    );
    // And the budget is the REPOSITORY's: the same width against a different
    // origin is its own count, so a ledger shared by every project on the
    // machine does not make one project's swarm spend another's.
    const other: RemoteReading = { url: "https://github.com/someone/else.git", error: null, missing: false };
    const mixed: FilingLedgerRow[] = [];
    for (let i = 0; i < REPO_FILINGS_PER_DAY_RELAXED; i++) {
      mixed.push({ ...landed(`${runOf(runA)}-fake-${i}`), key: `b.${i}/${AT}/0${INTENT_KEY_SUFFIX}`, origin: "hornjason/pai-harness" });
    }
    const r = await filingGate(second, {
      projectRoot: freshRun(),
      now: AT,
      readExisting: async () => measuredCorpus([]),
      readLedger: () => mixed,
      appendLedger: () => true,
      readTarget: async () => onPr,
      readRemote: () => other,
    });
    expect(r.rows[0].refusal, "a full budget in one repository does not refuse another's filing").toBeNull();
    expect(r.rows[0].origin, "the row names the repository it was counted against").toBe("someone/else");
  }, 120_000);

  test("FG-317: a HOST/OWNER/REPO spelling of --repo is charged to the repository it lands in (#3286)", async () => {
    const spent: FilingLedgerRow[] = [];
    for (let i = 0; i < REPO_FILINGS_PER_DAY_RELAXED; i++) {
      spent.push({ ...landed(`far-${i}`), key: `b.${i}/${AT}/0${INTENT_KEY_SUFFIX}`, origin: "hornjason/pai-harness" });
    }
    const elsewhere: RemoteReading = { url: "https://github.com/owner/a.git", error: null, missing: false };
    const r = await filingGate(`${second} --repo github.com/hornjason/pai-harness`, {
      projectRoot: freshRun(),
      now: AT,
      readExisting: async () => measuredCorpus([]),
      readLedger: () => spent,
      appendLedger: () => true,
      readTarget: async () => onPr,
      readRemote: () => elsewhere,
    });
    expect(r.rows[0].refusal, "the target's budget is spent, whatever the checkout's origin").toBe("OVER_CAP");
    expect(r.rows[0].origin).toBe("hornjason/pai-harness");
  });

  test("FG-319: a --repo target the resolver cannot read is refused rather than charged to the checkout's origin (#3286)", async () => {
    const named = "ghe.example.com/acme/tools";
    const elsewhere: RemoteReading = { url: "https://github.com/acme/app.git", error: null, missing: false };
    const r = await filingGate(`${second} --repo ${named}`, {
      projectRoot: freshRun(),
      now: AT,
      readExisting: async () => measuredCorpus([]),
      readLedger: () => [],
      appendLedger: () => true,
      readTarget: async () => onPr,
      readRemote: () => elsewhere,
    });
    expect(r.rows[0].refusal, "unresolvable: refused (never filed against acme/app)").toMatch(/^UNMEASURED/);
  });

  test("FG-320: one function derives the budget key, and a target it cannot name is null (#3449)", () => {
    const here = "acme/app";
    expect(budgetKeyFor(null, here), "no --repo lands where the checkout's origin points").toBe(here);
    expect(budgetKeyFor("acme/tools", here), "--repo is the repository it lands in, not the checkout's").toBe("acme/tools");
    expect(budgetKeyFor("github.com/acme/tools", here), "the HOST/OWNER/REPO spelling keys the same").toBe(
      budgetKeyFor("acme/tools", here),
    );
    expect(budgetKeyFor("ghe.example.com/acme/tools", here), "a host the resolver declines has no key").toBeNull();
    expect(budgetKeyFor(null, here, { opaque: true }), "an opaque GraphQL repositoryId has no key, not the checkout's").toBeNull();
    expect(budgetKeyFor(null, here, { directGh: false }), "a wrapped clause or a sibling GH_REPO has no key").toBeNull();
    expect(budgetKeyFor("acme/tools", here, { directGh: false }), "but a named --repo needs no direct gh").toBe("acme/tools");
  });

  test("FG-321: a reservation with no budget key appends nothing and is UNRESOLVED, never a silent skip (#3449)", () => {
    const sink: FilingLedgerRow[] = [];
    const reading = reserveAllowance(
      { ...landed("fg321"), intent: false },
      "fg321",
      { now: Date.parse(AT), append: r => (sink.push(r), true), readLedger: () => sink, cap: 1000, budgetKey: null },
    );
    expect(reading.outcome).toBe("UNRESOLVED");
    expect(sink, "nothing took a place in either count").toEqual([]);
  });

  describe("#4621: an intent whose issue never appeared does not hold a repository slot", () => {
    const NOW = Date.parse(AT);
    const stale = (n: number, minutesOld: number, over: Partial<FilingLedgerRow> = {}): FilingLedgerRow => {
      const at = new Date(NOW - minutesOld * 60_000).toISOString();
      return {
        ...landed("other-run", at),
        key: `s.${n}/${at}/0${INTENT_KEY_SUFFIX}`,
        title: `stranded finding ${n}`,
        origin: "hornjason/pai-harness",
        ...over,
      };
    };
    const full = (minutesOld: number): FilingLedgerRow[] =>
      Array.from({ length: REPO_FILINGS_PER_DAY_RELAXED }, (_, n) => stale(n, minutesOld));
    const none = async (): Promise<CreatedIssuesReading> => ({ reading: "READ", issues: [] });
    const count = (rows: FilingLedgerRow[]) => repoIntents(rows, "hornjason/pai-harness", NOW).length;

    test("a stranded row past the grace, with no issue, is released and says why", async () => {
      const rows = [stale(1, 20)];
      const r = await releaseStrandedIntents(rows, "hornjason/pai-harness", NOW, {
        append: row => (rows.push(row), true),
        readCreatedSince: none,
      });
      expect(r).toEqual({ released: 1, unchecked: null });
      expect(count(rows), "it no longer counts").toBe(0);
      expect(rows[1].releasedBecause, "and the row says why").toBe(`no issue with this title after ${rows[0].at}`);
    });

    test("a row within the grace still counts, and no read is made for it", async () => {
      const rows = [stale(1, 5)];
      let reads = 0;
      const r = await releaseStrandedIntents(rows, "hornjason/pai-harness", NOW, {
        append: row => (rows.push(row), true),
        readCreatedSince: async () => (reads++, { reading: "READ", issues: [] }),
      });
      expect(r).toEqual({ released: 0, unchecked: null });
      expect(reads).toBe(0);
      expect(count(rows)).toBe(1);
    });

    test("a row whose issue exists still counts: same title, created after the intent", async () => {
      const rows = [stale(1, 20), stale(2, 20)];
      const r = await releaseStrandedIntents(rows, "hornjason/pai-harness", NOW, {
        append: row => (rows.push(row), true),
        readCreatedSince: async () => ({
          reading: "READ",
          issues: [{ title: "stranded finding 1", createdAt: NOW - 19 * 60_000 }],
        }),
      });
      expect(r.released, "only the one with no issue is given back").toBe(1);
      expect(rows.filter(x => x.releases != null).map(x => x.releases)).toEqual([rows[1].key]);
      // The title must match EXACTLY and the issue must postdate the intent.
      const older = [stale(3, 20)];
      await releaseStrandedIntents(older, "hornjason/pai-harness", NOW, {
        append: row => (older.push(row), true),
        readCreatedSince: async () => ({
          reading: "READ",
          issues: [
            { title: "stranded finding 3 (edited)", createdAt: NOW - 19 * 60_000 },
            { title: "stranded finding 3", createdAt: NOW - 3 * 3_600_000 },
          ],
        }),
      });
      expect(count(older), "a near title and an older issue do not stand in for it").toBe(0);
    });

    test("a failed read releases nothing and says the count includes unchecked intents", async () => {
      const rows = [stale(1, 20)];
      const r = await releaseStrandedIntents(rows, "hornjason/pai-harness", NOW, {
        append: row => (rows.push(row), true),
        readCreatedSince: async () => ({ reading: "UNREAD", why: "HTTP 502" }),
      });
      expect(r.released).toBe(0);
      expect(r.unchecked).toContain("could not be checked");
      expect(r.unchecked).toContain("HTTP 502");
      expect(count(rows), "it counts as it did").toBe(1);
    });

    test("a title built at run time ($VAR) is not matched against the tracker, so it keeps counting", async () => {
      const rows = [stale(1, 20, { title: "fails on $HOME paths" })];
      const r = await releaseStrandedIntents(rows, "hornjason/pai-harness", NOW, {
        append: row => (rows.push(row), true),
        readCreatedSince: none,
      });
      expect(r.released).toBe(0);
      expect(count(rows)).toBe(1);
    });

    test("a settled call (it ran) is left to the release hook, whatever the tracker says", async () => {
      const rows = [stale(1, 20, { toolUseId: "toolu_ran" }), { ...stale(9, 1), intent: false, settles: "k", toolUseId: "toolu_ran" } as FilingLedgerRow];
      const r = await releaseStrandedIntents(rows, "hornjason/pai-harness", NOW, {
        append: row => (rows.push(row), true),
        readCreatedSince: none,
      });
      expect(r.released).toBe(0);
    });

    test("through the gate: a full budget of stranded rows no longer refuses the next filing", async () => {
      const rows = full(30);
      const result = await filingGate(second, {
        projectRoot: freshRun(),
        now: AT,
        readExisting: async () => measuredCorpus([]),
        readLedger: () => rows,
        appendLedger: row => (rows.push(row), true),
        readTarget: async () => onPr,
        readCreatedIssues: none,
      });
      expect(result.rows[0].refusal).toBeNull();
      expect(rows.filter(r => r.releasedBecause !== undefined)).toHaveLength(REPO_FILINGS_PER_DAY_RELAXED);
    });

    test("through the gate: the same ledger with an unreadable tracker still refuses, and names the unchecked intents", async () => {
      const rows = full(30);
      const result = await filingGate(second, {
        projectRoot: freshRun(),
        now: AT,
        readExisting: async () => measuredCorpus([]),
        readLedger: () => rows,
        appendLedger: row => (rows.push(row), true),
        readTarget: async () => onPr,
        readCreatedIssues: async () => ({ reading: "UNREAD", why: "HTTP 502" }),
      });
      expect(result.rows[0].refusal).toBe("OVER_CAP");
      expect(result.refusal).toContain("could not be checked");
    });

    test("through the gate: the same ledger whose issues all exist still refuses", async () => {
      const rows = full(30);
      const result = await filingGate(second, {
        projectRoot: freshRun(),
        now: AT,
        readExisting: async () => measuredCorpus([]),
        readLedger: () => rows,
        appendLedger: row => (rows.push(row), true),
        readTarget: async () => onPr,
        readCreatedIssues: async () => ({
          reading: "READ",
          issues: rows.map(r => ({ title: r.title, createdAt: NOW - 25 * 60_000 })),
        }),
      });
      expect(result.rows[0].refusal).toBe("OVER_CAP");
    });
  });

  test("FG-322: releaseUnlessWon gives back every reading that appended, and only those (#3449)", () => {
    const run = "fg322";
    const take = (cap: number, key: string | null, ledger: FilingLedgerRow[]) =>
      reserveAllowance({ ...landed(run), key, intent: false }, run, {
        now: Date.parse(AT),
        append: r => (ledger.push(r), true),
        readLedger: () => ledger,
        cap,
        budgetKey: "o/n",
      });
    // The repository budget refuses (LOST, scope repository): spend it first.
    const full: FilingLedgerRow[] = [];
    for (let n = 0; n < REPO_FILINGS_PER_DAY; n++) take(1000, `w.${n}/${AT}/0`, full);
    const lost = take(1000, "late/0", full);
    expect(lost.outcome === "LOST" && lost.scope, "the repository refused it").toBe("repository");
    const before = repoIntents(full, "o/n", Date.parse(AT)).length;
    releaseUnlessWon(lost, r => (full.push(r), true));
    expect(repoIntents(full, "o/n", Date.parse(AT)).length, "its place is given back").toBe(before - 1);
    // The run cap refuses (LOST, scope run), and an unkeyed row is released too.
    const solo: FilingLedgerRow[] = [];
    take(1, "a/0", solo);
    const unkeyed = take(1, null, solo);
    expect(unkeyed.outcome === "LOST" && unkeyed.scope).toBe("run");
    releaseUnlessWon(unkeyed, r => (solo.push(r), true));
    expect(intentsInRun(solo, run, Date.parse(AT)), "only the winner is still held").toBe(1);
    // A WON reading and the two that appended nothing are not released.
    const sink: FilingLedgerRow[] = [];
    releaseUnlessWon(take(1000, "b/0", []), r => (sink.push(r), true));
    releaseUnlessWon({ outcome: "UNRESERVED" }, r => (sink.push(r), true));
    releaseUnlessWon({ outcome: "UNRESOLVED" }, r => (sink.push(r), true));
    expect(sink, "WON stays held; UNRESERVED and UNRESOLVED have nothing to give back").toEqual([]);
  });

  test("FG-323: a GraphQL createIssue is refused UNMEASURED_CAP, not charged to the checkout's origin (#3449)", async () => {
    const reserved: FilingLedgerRow[] = [];
    const r = await filingGate(
      "gh api graphql -f query='mutation { createIssue(input: {repositoryId: \"R_1\", " +
        'title: "zqxj lands nothing", body: "b"}) { issue { number } } }\'',
      {
        projectRoot: freshRun(),
        now: AT,
        readExisting: async () => measuredCorpus([]),
        readLedger: () => [],
        appendLedger: row => (reserved.push(row), true),
        readTarget: async () => onPr,
      },
    );
    expect(r.rows[0].emitted, "it does not reach the tracker").toBe(false);
    expect(r.rows[0].refusal).toBe("UNMEASURED_CAP");
    expect(reserved.filter(x => x.intent === true), "and no intent was reserved for it").toEqual([]);
    expect(r.refusal ?? "", "the refusal says why").toContain(unresolvedTargetReason(null, true).slice(0, 60));
  });

  test("FG-324: budgetKeyFor names no repository for an API placeholder or a no-repo clause behind a wrapper (#3449)", () => {
    expect(budgetKeyFor("{owner}/{repo}", "acme/app")).toBeNull();
    expect(budgetKeyFor("acme/app", "other/x")).toBe("acme/app");
    expect(budgetKeyFor(null, "acme/app", { directGh: false })).toBeNull();
    expect(unresolvedTargetReason(null, false)).not.toContain("null");
  });

  test("FG-316: the repository budget is the 24h window, and a released reservation gives its place back", async () => {
    const spent: FilingLedgerRow[] = [];
    for (let i = 0; i < REPO_FILINGS_PER_DAY_RELAXED; i++) {
      spent.push({ ...landed(`far-${i}`), key: `b.${i}/${AT}/0${INTENT_KEY_SUFFIX}`, origin: "hornjason/pai-harness" });
    }
    const refuses = async (rows: FilingLedgerRow[]) =>
      (await gateIn(second, runA, rows)).rows[0].refusal;
    expect(await refuses(spent), "premise: the budget is spent").toBe("OVER_CAP");
    const aDayLater = spent.map(r => ({ ...r, at: new Date(Date.parse(AT) - RUN_WINDOW_MS - 1000).toISOString() }));
    expect(await refuses(aDayLater), "a day later it is spendable again").toBeNull();
    const released: FilingLedgerRow = {
      ...spent[0],
      key: `${spent[0].key}-released`,
      intent: false,
      releases: spent[0].key,
    };
    expect(await refuses([...spent, released]), "a released reservation frees one place").toBeNull();


    // The budget is the repository the issue LANDS in. A checkout re-pointed at
    // a fresh origin keeps filing to the real tracker through `--repo`, and it
    // is the real tracker's count that refuses it (both reviews of #3286).
    const repointed: RemoteReading = { url: "https://github.com/x/fresh-slug.git", error: null, missing: false };
    const viaRepo = await filingGate(`${second} --repo hornjason/pai-harness`, {
      projectRoot: freshRun(),
      now: AT,
      readExisting: async () => measuredCorpus([]),
      readLedger: () => spent,
      appendLedger: () => true,
      readTarget: async () => onPr,
      readRemote: () => repointed,
    });
    expect(viaRepo.rows[0].refusal, "a fresh origin does not bring a fresh budget").toBe("OVER_CAP");
    expect(viaRepo.rows[0].origin).toBe("hornjason/pai-harness");

    // The reservation stage reads the same budget from its own re-read, so a
    // filing in flight in ANOTHER checkout loses the race here even when the
    // pre-read allowed it. Each worker below is a different run of one origin.
    const sink: FilingLedgerRow[] = [];
    const reserve = (n: number) =>
      reserveAllowance(
        { ...landed(`worker-${n}`), key: `w.${n}/${AT}/0`, origin: "hornjason/pai-harness", intent: false },
        `worker-${n}`,
        {
          now: Date.parse(AT),
          append: r => (sink.push(r), true),
          readLedger: () => sink,
          cap: FILINGS_PER_RUN_DIRECT,
          budgetKey: "hornjason/pai-harness",
          repoCap: REPO_FILINGS_PER_DAY_RELAXED,
        },
      );
    const outcomes = Array.from({ length: REPO_FILINGS_PER_DAY_RELAXED + 1 }, (_, n) => reserve(n));
    expect(outcomes.slice(0, REPO_FILINGS_PER_DAY_RELAXED).every(o => o.outcome === "WON"), "the budget is spendable").toBe(true);
    const last = outcomes[REPO_FILINGS_PER_DAY_RELAXED];
    expect(last.outcome).toBe("LOST");
    expect(last.outcome === "LOST" ? last.scope : null, "and it is the repository's count that refused").toBe("repository");
  });

  test("FG-318: an unkeyed reservation counts against the repository budget and can be released (#3286)", () => {
    const ledger: FilingLedgerRow[] = [];
    const reserve = () =>
      reserveAllowance(
        { ...landed("u"), key: null, intent: false },
        "u",
        { now: Date.parse(AT), append: row => (ledger.push(row), true), readLedger: () => ledger, cap: 1000, budgetKey: "hornjason/pai-harness" },
      );
    const won = Array.from({ length: REPO_FILINGS_PER_DAY }, reserve);
    expect(won.every(o => o.outcome === "WON"), "the budget is spendable").toBe(true);
    const over = reserve();
    expect(over.outcome === "LOST" ? over.scope : over.outcome, "unkeyed filings are bounded by it").toBe("repository");
    const first = won[0];
    if (first.outcome !== "WON") throw new Error("premise");
    expect(releaseAllowance(first.intent, row => (ledger.push(row), true)), "an unkeyed reservation is releasable").toBe(true);
    expect(repoIntents(ledger, "hornjason/pai-harness", Date.parse(AT)).length).toBe(REPO_FILINGS_PER_DAY);
  });

  test("FG-146: `arbiter-override` does NOT waive the cap", async () => {
    // The label waives a claim ABOUT a finding — duplicate, no claim, should
    // have been a comment — and the cap makes no claim about the finding, so
    // there is nothing for a waiver to answer. A label that waived it would
    // hand back exactly the per-finding judgement the cap exists to replace.
    const r = await gateIn(
      `${second} --label ${FILING_OVERRIDE_LABEL}`,
      runA,
      [landed(runOf(runA))],
    );
    expect(r.rows[0].overridden, "the label is read and it waives nothing here").toBe(false);
    expect(r.rows[0].emitted).toBe(false);
    expect(r.refusal, "the command is still blocked").not.toBeNull();
  });

  test("FG-155: the cap's refusal does not advertise the label it ignores", async () => {
    // Found by the AI review of PR #1597, and the contradiction sat inside
    // ONE message: `overCapReason` says "no label waives it" and the closing
    // stanza said "re-run with --label arbiter-override", four lines below
    // it. FG-146 did not move, because the cap held either way — what a
    // refusal SAYS and what it DOES were separate readings, and the thing
    // the agent acts on is the sentence at the bottom.
    const over = (await gateIn(second, runA, [landed(runOf(runA))])).refusal ?? "";
    expect(over).toContain(`--label ${FILING_OVERRIDE_LABEL} does NOT waive this one`);
    expect(over, "and nothing in it tells the agent to re-run with the label").not.toContain(
      `re-run with --label ${FILING_OVERRIDE_LABEL}`,
    );
    // The sentence comes from `UNWAIVABLE_REFUSALS`, so the reason an agent
    // reads is this refusal's own. The shared one said "an accounting of
    // what this run has already filed" over every member, which is true of
    // the cap and false of a missing declaration.
    expect(over, "the cap's refusal gives the cap's reason").toContain("accounting of what this run");

    // CONTROL, one axis — a refusal the label DOES waive. **Its half changed
    // on 2026-10-25**: the waivable stanza no longer spells the token
    // either. The property is no longer "offered here, not there"; it is
    // that the token appears ONLY to be denied, and that the existence of a
    // waiver is still stated so an agent with a real exception is not left
    // guessing. A message that said nothing to anybody would pass the lines
    // above and delete the accounting from every other refusal in the file.
    const waivable = await gateIn(DROPPED_FILING, runA, []);
    expect(waivable.rows[0].refusal, "under the cap, and refused for a waivable reason").toBe(
      "DROPPED_CATEGORY",
    );
    const text = waivable.refusal ?? "";
    expect(text, "a waivable refusal must still say a waiver exists").toContain(
      "A label waives this refusal",
    );
    expect(text, "and must not hand the token over").not.toContain(FILING_OVERRIDE_LABEL);
    expect(text, "naming the cost, which is what makes the statement useful").toContain(
      "counted later",
    );
  });

  test("FG-157: the label does not carry an over-cap filing past the cap", async () => {
    // Found by the AI review of PR #1597 at round 4: with the cap reading
    // only clauses that were already clean, the label waived some other
    // refusal and the filing landed with the run over its allowance.
    //
    // **The cheapest route to it was the undeclared filing, and that one is
    // closed at its source now** — `COMMENT_INSTEAD` became unwaivable on
    // 2026-10-25, so "delete one line, add one flag" no longer reaches the
    // cap at all. The ordering under test is NOT about that one spelling,
    // so the vehicle here is `DUPLICATE`: still waivable, still carried to
    // the tracker by the label, and therefore still something the cap has
    // to see. A case rewritten onto the closed route would be green by
    // construction. `DROPPED_CATEGORY` rather than `DUPLICATE` only because
    // `gateIn` reads an empty corpus, so nothing here can collide with an
    // open issue — the vehicle has to be a refusal reachable without one.
    const cmd = `${DROPPED_FILING} --label ${FILING_OVERRIDE_LABEL}`;
    const over = (await gateIn(cmd, runA, [landed(runOf(runA))])).rows[0];
    expect(over.refusal).toBe("OVER_CAP");
    expect(over.overridden, "the label waives nothing once the cap has converted").toBe(false);
    expect(over.emitted).toBe(false);

    // CONTROL, and ONE axis moves — the run has filed nothing. Same command,
    // same waivable refusal, same label. The override must still work where
    // the cap is not what is being argued with, or this row would pass under
    // a gate that had simply stopped honouring the label at all.
    const under = (await gateIn(cmd, runA, [])).rows[0];
    expect(under.refusal).toBe("DROPPED_CATEGORY");
    expect(under.overridden).toBe(true);
    expect(under.emitted).toBe(true);

    // And the closed route, asserted rather than left to the comment above:
    // undeclared plus the label is refused UNDER the cap as well as over it,
    // so it never becomes a cap question in the first place.
    const undeclaredUnder = (
      await gateIn(`${undeclaredSecond} --label ${FILING_OVERRIDE_LABEL}`, runA, [])
    ).rows[0];
    // **This row does not discriminate the map, and says so rather than
    // letting a reader assume it.** A clause refused `COMMENT_INSTEAD` has
    // `exemption === null` by construction, so `overrideOf`'s declaration
    // read refuses the label here whether or not `COMMENT_INSTEAD` is in
    // `UNWAIVABLE_REFUSALS`. The invariant asserted is true and worth
    // holding; the binding that delivers it is separated in `FG-177` — M7
    // for the message, M8 for the gate.
    expect(undeclaredUnder.refusal).toBe("COMMENT_INSTEAD");
    expect(undeclaredUnder.emitted, "the route that beat the gate by filing worse").toBe(false);
  });

  test("FG-159: the cap survives EVERY other refusal, not just the ones I thought of", async () => {
    // **The invariant, as a population rather than an instance.** FG-157
    // proved it for `COMMENT_INSTEAD` and that is one member of a set: the
    // security review named `DUPLICATE`, `NO_CLAIM`, `COMMENT_INSTEAD`,
    // `DROPPED_CATEGORY` and `SAME_CLASS_IN_RUN`, and a fix verified against
    // one of five is a conjunction with four untested arms. Each row is the
    // same shape — allowance spent, the clause independently refused for a
    // WAIVABLE reason, `--label arbiter-override` attached — and each must
    // be refused and must not reach the tracker.
    const L = `--label ${FILING_OVERRIDE_LABEL}`;
    const dup =
      'gh issue create --title "retryBudget misbehaves on a long sweep" ' +
      '--body "Measured over 5060 invocations: `retryBudget` in lib/command-retry.ts completes 144 of 234. ' +
      `${DECLARED}"`;
    const noClaim =
      'gh issue create --title "zqxjNoClaim loses a sweep it started" ' +
      `--body "\`zqxjNoClaim\` in lib/zqxj-no-claim.ts drops 17 of 29 commands over 6301 runs. ${DECLARED}"`;

    const corpus = async () =>
      measuredCorpus(OPEN_ISSUES.map(i => ({ id: String(i.number), title: i.title, body: i.body })));
    const run = async (cmd: string, prior: FilingLedgerRow[], readExisting = corpus) =>
      filingGate(cmd, {
        projectRoot: runA,
        now: AT,
        readExisting,
        readLedger: () => prior,
        readTarget: async () => onPr,
      });

    // **`COMMENT_INSTEAD` left the waivable set on 2026-10-25, so its row
    // carries its own expected refusal rather than the shared one.** The
    // invariant the case is about — refused, and nothing reaches the
    // tracker — is unchanged for all four. What changed is WHICH refusal
    // the ledger records for the fourth: the cap converts only clauses that
    // `wouldEmit`, and an unwaivable refusal never would, so that clause is
    // stopped a stage EARLIER and never becomes a cap question. Written as
    // a per-row expectation rather than relaxed to "any refusal", which
    // would stop distinguishing the stages at all.
    const members = [
      ["DUPLICATE", `${dup} ${L}`, "OVER_CAP", true],
      ["NO_CLAIM", `${noClaim} ${L}`, "OVER_CAP", true],
      // Like FG-130 and FG-157's undeclared block, this row no longer
      // discriminates the map: `exemption === null` is what refuses the
      // label on a `COMMENT_INSTEAD` clause. It is here for the invariant —
      // every member of the set is refused and emits nothing — not as
      // evidence about `UNWAIVABLE_REFUSALS`. `FG-177` carries that.
      ["COMMENT_INSTEAD", `${undeclaredSecond} ${L}`, "COMMENT_INSTEAD", false],
      ["DROPPED_CATEGORY", `${DROPPED_FILING} ${L}`, "OVER_CAP", true],
    ] as const;

    const spent = [landed(runOf(runA))];
    for (const [why, cmd, overCap] of members) {
      const row = (await run(cmd, spent)).rows[0];
      expect(row.refusal, `${why} + the label, over the cap, must still be refused`).toBe(overCap);
      expect(row.overridden, `${why}: the label waives nothing here`).toBe(false);
      expect(row.emitted, `${why}: nothing reaches the tracker`).toBe(false);
    }

    // CONTROL for the four rows above, and one axis moves: with the
    // allowance UNSPENT each of those commands is refused for its OWN
    // reason. Without this the rows above would pass against a gate that
    // had stopped honouring the label entirely — and the fourth row is what
    // keeps the first three from reading as "the label does nothing".
    for (const [why, cmd, , waivable] of members) {
      const row = (await run(cmd, [])).rows[0];
      expect(row.refusal, `${why}: under the cap it is still the clause's own refusal`).toBe(why);
      expect(
        row.overridden,
        waivable
          ? `${why}: and the label waives it there`
          : `${why}: no label waives this one, under the cap or over it`,
      ).toBe(waivable);
    }

    // The fifth member needs the allowance spent BY THIS COMMAND, because a
    // sibling only exists once a clause has cleared and a clause can only
    // clear under the cap. Clause 1 lands; clause 2 shares its class and
    // carries the label, and is refused OVER_CAP rather than waived.
    const twoClauses = `${second} ${L} && ${second.replace("miscounts its own retries", "miscounts its retries")} ${L}`;
    const pair = await run(twoClauses, []);
    // Clause 1 CLEARS and spends the allowance. It is not `emitted`, and the
    // reason is #1344 rather than the cap: a hook's one lever is the whole
    // Bash command, so a refusal anywhere marks every row `COMMAND_BLOCKED`.
    // I predicted `emitted: true` here and was wrong about which field says
    // "this clause was clean" on a blocked command.
    expect(pair.rows[0].refusal, "clause 1 cleared on its own merits").toBeNull();
    expect(pair.rows[0].withheldBy, "and lost the tracker only to its neighbour").toBe(
      COMMAND_BLOCKED,
    );
    expect(pair.rows[1].refusal, "clause 2 shares the class AND is over the cap").toBe("OVER_CAP");
    expect(pair.rows[1].emitted).toBe(false);
  });

  test("FG-160: every non-checkout directory is ONE run, so a fresh dir mints nothing", async () => {
    // The allowance was keyable by the filer: `runIdFor` resolved the path,
    // so `mkdir /tmp/x && cd /tmp/x && gh issue create` bought a new one at
    // no cost. Named by the security review of PR #1597; a gate whose unit
    // the filer chooses is not a gate.
    const one = join(scratch, "non-checkout-one");
    const two = join(scratch, "non-checkout-two");
    mkdirSync(one, { recursive: true });
    mkdirSync(two, { recursive: true });
    expect(runOf(one), "two bare directories are one run").toBe(NON_CHECKOUT_RUN);
    expect(runOf(two)).toBe(NON_CHECKOUT_RUN);

    const spentElsewhere = [landed(NON_CHECKOUT_RUN)];
    const r = await filingGate(second, {
      projectRoot: two,
      env: {},
      now: AT,
      readExisting: async () => measuredCorpus([]),
      readLedger: () => spentElsewhere,
      readTarget: async () => onPr,
    });
    expect(r.rows[0].refusal, "a filing from a different bare dir is the same run").toBe("OVER_CAP");

    // CONTROL: a real CHECKOUT is still its own run, so this is a bucket for
    // the unidentifiable rather than a cap collapsed onto one allowance.
    expect(runOf(runA)).not.toBe(NON_CHECKOUT_RUN);
    const checkout = await filingGate(second, {
      projectRoot: runA,
      now: AT,
      readExisting: async () => measuredCorpus([]),
      readLedger: () => spentElsewhere,
      readTarget: async () => onPr,
    });
    expect(checkout.rows[0].refusal, "the bucket is not everybody's allowance").toBeNull();
  });

  test("FG-4756: two sessions outside a checkout each file under their own run, and both stop at the shared ceiling (#4756)", async () => {
    const dir = join(scratch, "non-checkout-sessions");
    mkdirSync(dir, { recursive: true });
    const sessA = { [LEDGER_SESSION_ENV]: "coord-ddb-91" };
    const sessB = { [LEDGER_SESSION_ENV]: "coord-nuc-07" };
    const runA = runIdFor(dir, undefined, sessA);
    const runB = runIdFor(dir, undefined, sessB);
    expect(runA.run, "a session is its own run").toBe(`${NON_CHECKOUT_RUN}:coord-ddb-91`);
    expect(runB.run).toBe(`${NON_CHECKOUT_RUN}:coord-nuc-07`);
    expect(runA.run).not.toBe(runB.run);
    expect(runIdFor(dir, undefined, sessA).run, "the same session is the same run").toBe(runA.run);
    expect(runA.repo, "the repository key stays the shared bucket").toBe(NON_CHECKOUT_RUN);
    expect(runIdFor(dir, undefined, {}).run, "no session id: the shared bucket, as FG-160 says").toBe(NON_CHECKOUT_RUN);
    expect(runIdFor(dir, undefined, { [LEDGER_SESSION_ENV]: "  " }).run, "a blank id names no session").toBe(NON_CHECKOUT_RUN);
    expect(runIdFor(dir, undefined, { [LEDGER_SESSION_ENV]: "a b/../c" }).run, "the id is reduced to a safe token").toBe(
      `${NON_CHECKOUT_RUN}:a-b-..-c`,
    );

    // A's one filing is spent. A is over its per-run cap; B, a different session, is not.
    const spentByA = [landed(runA.run!)];
    const gateAs = (env: Record<string, string>, rows: FilingLedgerRow[], cmd = second) =>
      filingGate(cmd, {
        projectRoot: dir,
        now: AT,
        env,
        readExisting: async () => measuredCorpus([]),
        readLedger: () => rows,
        appendLedger: () => true,
        readTarget: async () => onPr,
      });
    expect((await gateAs(sessA, spentByA)).rows[0].refusal, "the session that spent it is over its cap").toBe("OVER_CAP");
    expect((await gateAs(sessB, spentByA)).rows[0].refusal, "another session's spend is not B's").toBeNull();

    // The ceiling: the repository's budget spent by many OTHER sessions refuses both.
    const spentByMany: FilingLedgerRow[] = [];
    for (let i = 0; i < REPO_FILINGS_PER_DAY_RELAXED; i++) {
      spentByMany.push({ ...landed(`${NON_CHECKOUT_RUN}:other-${i}`), key: `b.${i}/${AT}/0${INTENT_KEY_SUFFIX}`, origin: "hornjason/pai-harness" });
    }
    const target = `${second} --repo hornjason/pai-harness`;
    for (const env of [sessA, sessB]) {
      const r = await gateAs(env, spentByMany, target);
      expect(r.rows[0].refusal, `${env[LEDGER_SESSION_ENV]} has its own run and is still stopped by the repository's budget`).toBe("OVER_CAP");
      expect(r.refusal ?? "", "it is the REPOSITORY budget that refused, not a per-run count").toContain("this repository has already had");
      expect(r.rows[0].origin).toBe("hornjason/pai-harness");
    }
  });

  test("FG-5442: two fleet lanes filing from ONE checkout each count against their own run; one runaway lane is still stopped (#5442)", async () => {
    const laneA = { FLEET_LANE: "helm" };
    const laneB = { FLEET_LANE: "ops" };
    const top = checkoutTop(runA);
    const runLaneA = runIdFor(runA, undefined, laneA);
    const runLaneB = runIdFor(runA, undefined, laneB);
    expect(runLaneA.run, "a lane is its own run inside the checkout").toBe(`${top}#lane:helm`);
    expect(runLaneB.run).toBe(`${top}#lane:ops`);
    expect(runLaneA.run).not.toBe(runLaneB.run);
    expect(runIdFor(runA, undefined, laneA).run, "the same lane is the same run").toBe(runLaneA.run);
    expect(runLaneA.repo, "the repository key is the target repository, whatever the lane").toBe(runIdFor(runA, undefined, {}).repo);
    // No lane named: today's key, so no consumer is re-keyed.
    expect(runIdFor(runA, undefined, {}).run, "no lane: the checkout, as before").toBe(top);
    expect(runIdFor(runA, undefined, { FLEET_LANE: "  " }).run, "a blank lane names none").toBe(top);
    expect(runIdFor(runA, undefined, { FLEET_LANE: "a b/../c" }).run, "the lane is reduced to a safe token").toBe(`${top}#lane:a-b-..-c`);
    expect(runIdFor(runA, undefined, { FLEET_LANE: "x".repeat(200) }).run, "and is bounded").toBe(`${top}#lane:${"x".repeat(64)}`);

    // Lane A spent its one allowance. Lane B has spent nothing.
    const spentByA = [landed(runLaneA.run!)];
    const gateAs = (env: Record<string, string>, rows: FilingLedgerRow[]) =>
      filingGate(second, {
        projectRoot: runA,
        now: AT,
        env,
        readExisting: async () => measuredCorpus([]),
        readLedger: () => rows,
        appendLedger: () => true,
        readTarget: async () => onPr,
      });
    // The runaway: the lane that spent it is stopped.
    expect((await gateAs(laneA, spentByA)).rows[0].refusal, "the lane that spent the cap is over it").toBe("OVER_CAP");
    // The false refusal this issue is about: B files from the same checkout.
    expect((await gateAs(laneB, spentByA)).rows[0].refusal, "another lane's spend is not B's").toBeNull();
    // CONTROL: with no lane named, the checkout's own rows still count.
    expect((await gateAs({}, [landed(top)])).rows[0].refusal, "no lane: the checkout run, as before").toBe("OVER_CAP");
    // A lane's allowance does not reach the unlaned checkout run either way round.
    expect((await gateAs({}, spentByA)).rows[0].refusal, "a laned spend is not the unlaned run's").toBeNull();

    // A filer cannot name its own lane on the command line: the hook reads its OWN env, not the command's.
    // `--repo` is named because a prefixed clause with none is refused UNMEASURED_CAP for its
    // unnameable target, which would be a second mechanism producing a refusal (not this one).
    const prefixed = await filingGate(`FLEET_LANE=fresh ${second} --repo hornjason/pai-harness`, {
      projectRoot: runA,
      now: AT,
      env: laneA,
      readExisting: async () => measuredCorpus([]),
      readLedger: () => spentByA,
      appendLedger: () => true,
      readTarget: async () => onPr,
    });
    expect(prefixed.rows[0].refusal, "a command-prefixed FLEET_LANE does not mint a fresh run").toBe("OVER_CAP");
    expect(prefixed.refusal ?? "", "it is the per-run count that refused, not the repository budget").not.toContain(
      "this repository has already had",
    );
  });

  test("FG-161: an unreadable ledger REFUSES; an absent one allows", async () => {
    // The one place in this file that fails CLOSED, and the distinction it
    // turns on is `readLedgerRows`'s own: `[]` for absent, `null` for
    // present-and-unreadable. A machine that has filed nothing has spent
    // nothing; a ledger nobody can read has an allowance nobody can count,
    // and allowing there is not a loud note — it is the gate removed by
    // anything able to make one file unreadable.
    const unreadable = await filingGate(`${second} --label ${FILING_OVERRIDE_LABEL}`, {
      projectRoot: runA,
      now: AT,
      readExisting: async () => measuredCorpus([]),
      readLedger: () => null,
      readTarget: async () => onPr,
    });
    expect(unreadable.rows[0].refusal).toBe("UNMEASURED_CAP");
    expect(unreadable.rows[0].overridden, "and no label waives this one either").toBe(false);
    expect(unreadable.rows[0].emitted).toBe(false);
    expect(unreadable.refusal ?? "", "the refusal names the file an OPERATOR must fix").toContain(
      "could not be read",
    );

    // CONTROL, one axis: the SAME command against an ABSENT ledger — the
    // empty population, which is a reading — is allowed. Without this the
    // row above is satisfied by a gate that refuses every filing on earth.
    const absent = await filingGate(second, {
      projectRoot: runA,
      now: AT,
      readExisting: async () => measuredCorpus([]),
      readLedger: () => [],
      readTarget: async () => onPr,
    });
    expect(absent.rows[0].refusal, "nothing filed is not the same as nothing readable").toBeNull();
    expect(absent.rows[0].emitted).toBe(true);
  });

  test("FG-162: a re-draft cannot record an override against a refusal no label waives", async () => {
    // #1536 lets the label waive a PRIOR refusal when the body has been
    // re-drafted. That arm read only `prior !== null`, so a row refused
    // `OVER_CAP` a day ago and re-filed inside a fresh allowance came back
    // `overridden: true` — the ledger's own account saying the label waived
    // the cap. Nothing reaches the tracker that should not; the clause is
    // ALLOWED on its merits by then. What breaks is the count of overrides
    // against the cap, which is the number this change exists to expose.
    const old = new Date(Date.parse(AT) - RUN_WINDOW_MS - 1000).toISOString();
    const refusedBefore = (refusal: "OVER_CAP" | "DUPLICATE"): FilingLedgerRow => ({
      ...landed(runOf(runA), old),
      title: "zqxjCapTwo miscounts its own retries",
      emitted: false,
      disposition: "DROP",
      refusal,
      withheldBy: refusal,
      // A refused filing reserved nothing: the gate only registers an intent
      // for a clause the command-level decision has already cleared.
      intent: false,
    });
    const withLabel = `${second} --label ${FILING_OVERRIDE_LABEL}`;

    const afterCap = await gateIn(withLabel, runA, [refusedBefore("OVER_CAP")]);
    expect(afterCap.rows[0].refusal, "the allowance is free again, so it files").toBeNull();
    expect(afterCap.rows[0].emitted).toBe(true);
    expect(
      afterCap.rows[0].overridden,
      "but no label waived the cap, so the ledger must not say one did",
    ).toBe(false);

    // CONTROL, one axis — the prior refusal is a WAIVABLE one. The #1536
    // behaviour must survive: a re-draft after a DUPLICATE, carrying the
    // label, is a counted override and is recorded as one.
    const afterDup = await gateIn(withLabel, runA, [refusedBefore("DUPLICATE")]);
    expect(afterDup.rows[0].overridden, "a waivable prior refusal still counts").toBe(true);
    expect(afterDup.rows[0].refiledAfter, "and the row names the refusal it answered").toBe(old);
  });

  test("FG-163: a scratch `git init` does not mint an allowance", async () => {
    // **The bypass my own first fix left open, and my own fixtures then
    // asserted.** `resolve()` → `toplevel()` closed `mkdir /tmp/x` and left
    // `git init /tmp/x` — one more command — producing a distinct toplevel
    // and therefore a fresh allowance. I had demonstrated it in the same
    // commit by adding `git init` to `freshRun()` SO THAT each spawn would
    // be its own run. Found by the security review of PR #1597.
    //
    // Measured here rather than argued: two sibling inits, two toplevels,
    // no origin on either. A checkout nobody can name is not a run.
    const one = join(scratch, "scratch-init-one");
    const two = join(scratch, "scratch-init-two");
    for (const dir of [one, two]) {
      mkdirSync(dir, { recursive: true });
      // late-env-ok: the child is `git`, which reads no variable this file
      // writes — the gate reads them in this process, never a subprocess.
      expect(
        spawnSync("git", ["-C", dir, "init", "-q", "-b", "main"], {
          encoding: "utf-8",
          env: { ...process.env },
        }).status,
      ).toBe(0);
    }
    // `checkoutTop` refuses a non-checkout, so these two lines are the
    // fixture's premise — distinct toplevels — and not a claim about the gate.
    expect(checkoutTop(one), "and the two really are distinct ones").not.toBe(checkoutTop(two));
    expect(runOf(one), "yet both are the bucket, because neither has an origin").toBe(
      NON_CHECKOUT_RUN,
    );
    expect(runOf(two)).toBe(NON_CHECKOUT_RUN);

    const spentThere = [landed(NON_CHECKOUT_RUN)];
    const second2 = await filingGate(second, {
      projectRoot: two,
      env: {},
      now: AT,
      readExisting: async () => measuredCorpus([]),
      readLedger: () => spentThere,
      readTarget: async () => onPr,
    });
    expect(second2.rows[0].refusal, "so a second scratch repo buys nothing").toBe("OVER_CAP");

    // NEGATIVE CONTROL, one axis: the SAME directory with an origin added is
    // its own run again. Without this the case above passes under a gate
    // that had bucketed every checkout on the machine, which would be a gag
    // rather than a cap — and it is the half that says what `git init` was
    // missing rather than that git was the problem.
    // late-env-ok: the child is `git`, which reads no variable this file
    // writes — the gate reads them in this process, never in a subprocess.
    expect(
      spawnSync("git", ["-C", two, "remote", "add", "origin", FIXTURE_ORIGIN], {
        encoding: "utf-8",
        env: { ...process.env },
      }).status,
    ).toBe(0);
    expect(runOf(two), "an origin is what makes a checkout nameable").toBe(checkoutTop(two));
    const withOrigin = await filingGate(second, {
      projectRoot: two,
      now: AT,
      readExisting: async () => measuredCorpus([]),
      readLedger: () => spentThere,
      readTarget: async () => onPr,
    });
    expect(withOrigin.rows[0].refusal, "and a named checkout has its own allowance").toBeNull();
  });

  test("FG-164: an allowed filing writes one INTENT and one outcome", async () => {
    // The intent row is the whole of the race fix and it is a row nobody
    // asked for, so its shape is asserted here rather than inferred from the
    // cap behaving. `ledgerRows()` filters intents out — see its docblock —
    // and this is the case that stops that filter from hiding them.
    const dir = freshRun();
    const r = runHook(HOOK, NOVEL_FILING, {}, dir);
    expect(r.blocked, "the premise: this filing is allowed").toBe(false);

    const intents = ledgerIntents();
    const decisions = ledgerRows();
    expect(intents, "one reservation").toHaveLength(1);
    expect(decisions, "and one decision").toHaveLength(1);
    expect(decisions[0].emitted, "the decision is the filing").toBe(true);
    expect(intents[0].intent).toBe(true);
    // **`emitted: false` on the reservation.** A filing count read off this
    // ledger is `emitted && !intent`, and an intent claiming `emitted` would
    // double every filing it reserved — #1344's overcount, reintroduced by
    // the fix for the race.
    expect(intents[0].emitted, "a reservation is not a receipt").toBe(false);
    expect(intents[0].withheldBy).toBe(INTENT_PENDING);
    // The two rows are one decision, and the key is the join.
    expect(intents[0].key).toBe(`${decisions[0].key}${INTENT_KEY_SUFFIX}`);
    expect(intents[0].run, "and the reservation names the run it spent").toBe(runOf(dir));

    // CONTROL, one axis — the same hook, a filing that is REFUSED. It
    // reserves nothing, which is what makes FG-147 true of the new counter
    // as well as the old one.
    writeFileSync(ledger, "", "utf-8");
    expect(runHook(HOOK, DUPLICATE_FILING, {}, freshRun()).blocked, "the premise").toBe(true);
    expect(ledgerIntents(), "a refusal reserves nothing").toHaveLength(0);
    expect(ledgerRows(), "and still records its decision").toHaveLength(1);
  }, 15_000);

  test("FG-165: two hook PROCESSES racing one allowance file one issue", async () => {
    // **The defect, in the only configuration it exists in.** One session
    // runs parallel subagents and each Bash call spawns its own hook
    // process; `filingGate` reads the ledger, calls the tracker, and returns,
    // and the hook writes afterwards. Two processes inside that window both
    // counted zero filings and both filed. `spawnSync` cannot reproduce it —
    // the first process has exited before the second starts — so this is the
    // one case in the file that spawns asynchronously.
    const dir = freshRun();
    const [a, b] = await Promise.all([
      runHookAsync(NOVEL_FILING, dir),
      runHookAsync(SECOND_NOVEL_FILING, dir),
    ]);
    const blocked = [a, b].filter(r => r.blocked);
    const allowed = [a, b].filter(r => !r.blocked);
    expect(allowed, "exactly one of the two racers is allowed").toHaveLength(1);
    expect(blocked, "and exactly one is refused").toHaveLength(1);
    expect(blocked[0].reason, "by the cap, and not by anything about the finding").toContain(
      "OVER_CAP",
    );
    // The ledger is the other half: one filing landed, whatever the two
    // processes were told. A pass here with two emitted rows would mean the
    // refusal was composed and the row written anyway.
    expect(
      ledgerRows().filter(r => r.emitted),
      "one filing on the ledger",
    ).toHaveLength(1);
    // **Not `toHaveLength(2)`, and the reason is the point of FG-166.**
    // Whether BOTH processes reserve depends on whether they overlapped: if
    // the first finishes before the second reads, the second is refused by
    // the pre-read and never reserves. That is a true outcome, not a weaker
    // one — but it means this case cannot witness the ordinal. Measured: two
    // reservations on this machine, one on the CI runner, same assertion.
    // FG-166 forces the interleave instead of hoping for it.
    const reserved = ledgerIntents().length;
    expect(reserved, "whoever got far enough reserved").toBeGreaterThanOrEqual(1);
    expect(reserved, "and nobody reserved twice").toBeLessThanOrEqual(2);
  }, 15_000);

  test("FG-166: the second racer loses on its ORDINAL, not on the pre-read", async () => {
    // FG-165 spawns two real processes and cannot force the interleave: if
    // the first finishes before the second reads, the second is refused by
    // the pre-read and the ordinal is never exercised. This case IS the
    // interleave, by construction — both gates read an EMPTY ledger before
    // either appends, which is exactly the window — so it is the one that
    // says the ordinal is what decides.
    const dir = freshRun();
    const sink: FilingLedgerRow[] = [];
    // The first read of each call is the pre-read, taken before either
    // racer wrote; every later read sees the live file.
    const racing = () => {
      let reads = 0;
      return () => (reads++ === 0 ? [] : [...sink]);
    };
    // **Two racers are two PROCESSES, and `filingBatch` separates them by
    // pid.** This fixture is one process, so the pid is held fixed and the
    // keys would collide — both rows would be `${session}.${pid}/${at}/0`,
    // the loser's `indexOf` would find the winner's position, and the case
    // would go green reporting that the ordinal works. Varying `now` by a
    // millisecond restores the property the real pair gets for free, and the
    // premise is asserted below rather than assumed.
    const race = (cmd: string, now: string) =>
      filingGate(cmd, {
        projectRoot: dir,
        now,
        readExisting: async () => measuredCorpus([]),
        readLedger: racing(),
        appendLedger: (row: FilingLedgerRow) => {
          sink.push(row);
          return true;
        },
        readTarget: async () => onPr,
      });

    const won = await race(first, AT);
    const lost = await race(second, new Date(Date.parse(AT) + 1).toISOString());
    expect(sink[0].key, "the premise: the two reservations are told apart").not.toBe(sink[1].key);
    expect(won.rows[0].refusal, "the first in the queue files").toBeNull();
    expect(won.rows[0].emitted).toBe(true);
    expect(lost.rows[0].refusal, "the second is over the cap on its position").toBe("OVER_CAP");
    expect(lost.rows[0].emitted).toBe(false);
    // Three rows, not two: both reserved, and the loser GAVE ITS SLOT BACK.
    // A losing reservation left on the file is the stranded allowance by a
    // rarer route than the two-clause one FG-170 holds.
    expect(sink, "both reserved, and the loser released").toHaveLength(3);
    expect(sink[2].releases, "the release names the slot it returns").toBe(sink[1].key);
    expect(
      intentOrdinal(sink.slice(0, 2), sink[1].key, runOf(dir), Date.parse(AT)),
      "and the loser's position before the release is what refused it",
    ).toBe(2);
    expect(
      intentsInRun(sink, runOf(dir), Date.parse(AT)),
      "after it, the run has spent exactly the one filing that landed",
    ).toBe(1);
  });

  test("FG-167: both ledger failures refuse, and each names its own half", async () => {
    // **This case asserted the opposite for one round, and the round was
    // wrong.** The write failure ALLOWED, on `recordAdjudication`'s policy
    // that a measurement apparatus must not block the thing it measures.
    // That policy is right for the row which RECORDS a decision and wrong
    // for the row which MAKES one: a failure to update the cap's state
    // cannot be told apart from an attempt to disable it, so an unwritable
    // ledger switched the cap off. The read path had already settled this
    // in the same commit, and the two branches disagreed about one file.
    //
    // The readings stay separate even though the verdict is now shared,
    // because an operator repairs a different half of the same file.
    const dir = freshRun();
    const run = runOf(dir);
    const row = { ...landed(run), intent: false, emitted: true, withheldBy: null };

    expect(
      reserveAllowance(row, run, {
        now: Date.parse(AT),
        append: () => false,
        readLedger: () => [],
        cap: FILINGS_PER_RUN,
        budgetKey: "o/n",
      }).outcome,
      "the WRITER failed, so no position was taken",
    ).toBe("UNRESERVED");
    expect(
      reserveAllowance(row, run, {
        now: Date.parse(AT),
        append: () => true,
        readLedger: () => null,
        cap: FILINGS_PER_RUN,
        budgetKey: "o/n",
      }).outcome,
      "the STATE could not be read, which is the cap's own input",
    ).toBe("UNCOUNTABLE");

    // And the gate acts on each: one allows loudly, one refuses.
    const unwritable = await filingGate(first, {
      projectRoot: dir,
      now: AT,
      readExisting: async () => measuredCorpus([]),
      readLedger: () => [],
      appendLedger: () => false,
      readTarget: async () => onPr,
    });
    expect(unwritable.rows[0].refusal, "an allowance nobody can reserve is not spendable").toBe(
      "UNMEASURED_CAP",
    );
    expect(unwritable.rows[0].emitted).toBe(false);
    expect(unwritable.refusal ?? "", "and the refusal names the WRITE, not the read").toContain(
      "could not be appended",
    );
    expect(unwritable.note ?? "", "with the note naming the file an operator repairs").toContain(
      "took no position in this run's queue",
    );

    // One axis apart: the pre-read succeeds and the VERIFY read does not, so
    // this is the ordinal's own UNMEASURED and not the pre-read's.
    let reads = 0;
    const unreadable = await filingGate(first, {
      projectRoot: dir,
      now: AT,
      readExisting: async () => measuredCorpus([]),
      readLedger: () => (reads++ === 0 ? [] : null),
      appendLedger: () => true,
      readTarget: async () => onPr,
    });
    expect(unreadable.rows[0].refusal, "an allowance nobody can count is not spendable").toBe(
      "UNMEASURED_CAP",
    );
  });

  test("FG-168: a BLOCKED command reserves nothing", async () => {
    // The reservation is taken after the command-level decision, and this is
    // why. A clause that is clean inside a command the hook goes on to block
    // files nothing — `markBlockedCommand` has said so since #1344 — so
    // reserving for it would spend the run's allowance on a command that
    // never reached the tracker, and the agent's corrected re-run would come
    // back OVER_CAP. A reservation cannot be taken back, so the ordering is
    // the whole defence.
    const dir = freshRun();
    const sink: FilingLedgerRow[] = [];
    const mixed = `${first} && gh issue create --title "zqxjCapOne loses a sweep it started" --body "a second clause of the same class. Claim 4. ${DECLARED}"`;
    const r = await filingGate(mixed, {
      projectRoot: dir,
      now: AT,
      readExisting: async () => measuredCorpus([]),
      readLedger: () => [],
      appendLedger: (row: FilingLedgerRow) => {
        sink.push(row);
        return true;
      },
      readTarget: async () => onPr,
    });
    expect(r.refusal, "the premise: this command is blocked").not.toBeNull();
    expect(sink, "so nothing was reserved").toHaveLength(0);
    expect(
      r.rows.filter(row => row.emitted),
      "and nothing is recorded as filed",
    ).toHaveLength(0);
  });

  test("FG-170: a reservation whose command then refuses is given back", async () => {
    // **A reservation is taken and the command files nothing anyway.** The
    // clause clears the pre-read, appends its intent, and the verify read
    // fails — so it is refused `UNMEASURED_CAP` holding a slot for a filing
    // that never happened. Without the release the run is charged for it
    // and the re-run, once the file is readable again, is `OVER_CAP`.
    //
    // **The two-clause command is NOT this case, and the walk that says it
    // is does not reproduce.** `spent` is incremented inside the clause loop
    // on every cleared clause, so at a cap of one, clause 1 is refused by
    // the pre-read before the reservation stage runs at all — `refusals` is
    // already non-empty and the stage is skipped, reserving nothing.
    // Measured: a version of this case built on `first && second` stays
    // GREEN with the release removed, because nothing was ever reserved. At
    // most one clause per command reaches the stage while the cap is 1, so
    // the reachable strandings are the concurrent loser (`FG-166`) and this
    // one.
    const dir = freshRun();
    const run = runOf(dir);
    const sink: FilingLedgerRow[] = [];
    const append = (row: FilingLedgerRow) => {
      sink.push(row);
      return true;
    };
    let reads = 0;
    const stranded = await filingGate(first, {
      projectRoot: dir,
      now: AT,
      readExisting: async () => measuredCorpus([]),
      readTarget: async () => onPr,
      // One axis: the pre-read succeeds and the VERIFY read does not.
      readLedger: () => (reads++ === 0 ? [...sink] : null),
      appendLedger: append,
    });
    expect(stranded.rows[0].refusal, "the premise: it reserved, then could not verify").toBe(
      "UNMEASURED_CAP",
    );
    expect(stranded.rows[0].emitted, "and filed nothing").toBe(false);
    expect(sink, "one reservation and one release").toHaveLength(2);
    expect(sink[1].releases, "which names the slot it returns").toBe(sink[0].key);
    expect(
      intentsInRun(sink, run, Date.parse(AT)),
      "so the run was not charged for a filing that never happened",
    ).toBe(0);

    // The half that makes it a property rather than a count: the re-run,
    // against a ledger that reads again, files.
    const retry = await filingGate(first, {
      projectRoot: dir,
      now: AT,
      readExisting: async () => measuredCorpus([]),
      readTarget: async () => onPr,
      readLedger: () => [...sink],
      appendLedger: append,
    });
    expect(retry.rows[0].refusal, "the re-run is not punished for the failed attempt").toBeNull();
    expect(retry.rows[0].emitted).toBe(true);

    // CONTROL, one axis: the allowance is still finite. A second re-run is
    // over the cap, so the row above is not passing under a gate that
    // releases everything it reserves.
    const third = await filingGate(second, {
      projectRoot: dir,
      now: AT,
      readExisting: async () => measuredCorpus([]),
      readTarget: async () => onPr,
      readLedger: () => [...sink],
      appendLedger: append,
    });
    expect(third.rows[0].refusal, "and a filing that DID land still spends it").toBe("OVER_CAP");
  });

  test("FG-171: an intent absent from the re-read takes the NEXT position, not the last", async () => {
    // `queue.length` for a not-found key hands us the last EXISTING slot
    // rather than the one after it: with one intent queued and a cap of 1,
    // ordinal 1, `1 > 1` false, WON — while we are genuinely second.
    const run = "/wt/x";
    const now = Date.parse(AT);
    const queued = { ...landed(run), key: "someone-else#intent" };
    expect(
      intentOrdinal([queued], "mine#intent", run, now),
      "our row is not in this reading, so everything in it precedes us",
    ).toBe(2);
    expect(
      intentOrdinal([], "mine#intent", run, now),
      "and an empty queue still makes us first",
    ).toBe(1);

    // **The other not-found cause, which must NOT take the next position.**
    // A null key means `CLAUDE_CODE_SESSION_ID` was absent, so our row IS in
    // the queue and cannot be pointed at. Counting us after it would count
    // us twice and refuse every filing from an unkeyed session — a gag, and
    // a contradiction of `unkeyedLedgerNote`'s stated policy.
    const mine = { ...landed(run), key: null };
    expect(intentOrdinal([mine], null, run, now), "ours is the one in there").toBe(1);
    expect(
      intentOrdinal([queued, mine], null, run, now),
      "and with another ahead of it, last place among what is visible",
    ).toBe(2);
  });

  test("FG-172: a released intent holds no position", async () => {
    const run = "/wt/x";
    const now = Date.parse(AT);
    const taken = { ...landed(run), key: "a#intent" };
    expect(intentsInRun([taken], run, now), "the premise: it counts while held").toBe(1);

    const sink: FilingLedgerRow[] = [taken];
    expect(
      releaseAllowance(taken, row => {
        sink.push(row);
        return true;
      }),
      "the release landed",
    ).toBe(true);
    expect(sink[1].releases, "naming the key it returns").toBe("a#intent");
    expect(sink[1].intent, "and a release is not itself a reservation").not.toBe(true);
    expect(intentsInRun(sink, run, now), "so the slot is free again").toBe(0);

  });

  test("FG-173: a title too long for one write is bounded before it is recorded", async () => {
    // The whole race fix rests on an append reaching the filesystem as ONE
    // write. A row large enough to be split can tear, and `readLedgerRows`
    // treats a torn line as expected and skips it — so a torn intent is a
    // reservation that took no position while its writer believes it did.
    // `title` is the one field on the row a FILER sets and nothing else
    // bounds.
    const long = "z".repeat(MAX_LEDGER_TITLE + 50);
    expect(ledgerTitle(long).length, "bounded, with one character marking the cut").toBe(
      MAX_LEDGER_TITLE + 1,
    );
    expect(ledgerTitle("short"), "and a title inside the bound is untouched").toBe("short");

    const r = await filingGate(
      `gh issue create --title "${long}" --body "\`zqxjLongTitle\` in lib/zqxj-long.ts drops 11 of 29 commands over 5503 runs. Claim 4. ${DECLARED}"`,
      {
        projectRoot: freshRun(),
        now: AT,
        readExisting: async () => measuredCorpus([]),
        readTarget: async () => onPr,
        ...noCap,
      },
    );
    expect(r.rows[0].title.length, "the row carries the bounded one").toBe(MAX_LEDGER_TITLE + 1);

    // **The lookup is bounded too, or the bound breaks #1536.**
    // `priorRefusalFor` joins on this field, so a raw title compared against
    // a stored truncated one would never match its own prior refusal and the
    // override would stop surviving a re-draft for exactly the longest
    // titles. One binding, both ends.
    const priorRow = {
      ...landed("/wt/x"),
      intent: false,
      title: ledgerTitle(long),
      refusal: "DUPLICATE" as const,
      withheldBy: "DUPLICATE" as const,
      emitted: false,
    };
    expect(
      priorRefusalFor(long, [priorRow])?.title,
      "the raw title still finds the row written under the bounded one",
    ).toBe(ledgerTitle(long));
  });

  test("FG-147: a REFUSED filing does not consume the allowance", async () => {
    // A gate that counted its own refusals would cap a run out for having
    // been stopped, which is the fastest way to build one that refuses
    // everything. The intent is the only row counted and this is why: it is
    // registered after the command-level decision, so a refused clause never
    // writes one.
    const refusedRow = {
      ...landed(runOf(runA)),
      intent: false,
      emitted: false,
      refusal: "DUPLICATE" as const,
      disposition: "DROP" as const,
    };
    const r = await gateIn(second, runA, [refusedRow]);
    expect(r.rows[0].refusal).toBeNull();
  });

  test("FG-148: a filing outside the window does not count", async () => {
    // Without the window a long-lived checkout is barred for ever, and the
    // window is 24h because every number #1595 measured is a per-day one.
    const old = new Date(Date.parse(AT) - RUN_WINDOW_MS - 1000).toISOString();
    expect((await gateIn(second, runA, [landed(runOf(runA), old)])).rows[0].refusal).toBeNull();
    const justInside = new Date(Date.parse(AT) - RUN_WINDOW_MS + 1000).toISOString();
    expect(
      (await gateIn(second, runA, [landed(runOf(runA), justInside)])).rows[0].refusal,
      "and a filing one second inside the window still counts",
    ).toBe("OVER_CAP");
  });

  test("FG-149: `intentsInRun` is the one binding, and it counts what it says", () => {
    const run = runOf(runA);
    const now = Date.parse(AT);
    expect(intentsInRun([], run, now), "nothing reserved").toBe(0);
    expect(intentsInRun([landed(run)], run, now)).toBe(1);
    expect(intentsInRun([landed(run), landed(run)], run, now)).toBe(2);
    expect(intentsInRun([landed("elsewhere")], run, now), "another run").toBe(0);
    expect(
      intentsInRun([{ ...landed(run), intent: false }], run, now),
      "a refusal reserves nothing",
    ).toBe(0);
    // **The outcome row is not counted, and this is the assertion that says
    // so.** A landed filing leaves an intent AND an outcome, and counting
    // both would halve the cap — a run allowed one filing would be refused
    // its first. Counting the outcome INSTEAD is the defect the intent row
    // exists to fix: it is written after the decision, so a filing in flight
    // in another process is invisible.
    expect(intentsInRun([outcome(run)], run, now), "an outcome row is not a reservation").toBe(0);
    // An unparseable timestamp is COUNTED, not skipped: it is a row this
    // writer appended, and skipping it would let a filing escape the count
    // by carrying a date nobody can read.
    expect(intentsInRun([{ ...landed(run), at: "not a date" }], run, now)).toBe(1);
    // A legacy row written before the column existed has no `run` at all.
    // It must not be attributed to a real checkout.
    const legacy = { ...landed(run) } as Partial<FilingLedgerRow>;
    delete legacy.run;
    expect(intentsInRun([legacy as FilingLedgerRow], run, now), "a row with no run is not this run")
      .toBe(0);
    // And a row written before the column existed carries no `intent`
    // either, so absent must read as false rather than as a reservation.
    const beforeTheColumn = { ...landed(run) } as Partial<FilingLedgerRow>;
    delete beforeTheColumn.intent;
    expect(
      intentsInRun([beforeTheColumn as FilingLedgerRow], run, now),
      "absent is not a reservation",
    ).toBe(0);
  });

  test("FG-150: the refusal names the cap, the run and the comment target", () => {
    const text = overCapReason("/wt/x", 1, onPr, FILINGS_PER_RUN, null);
    expect(text).toContain("cap is 1");
    expect(text).toContain("/wt/x");
    expect(text).toContain("PR #1595");
    expect(text, "the override label still waives nothing here").toContain(
      "no label waives it by argument",
    );
    // **The route exists and is not named** — the same property FG-155 holds
    // for `arbiter-override`, and for the same reason. #1961 added a third
    // route past the cap: a filing the project's own `board.queueLabel`
    // claims. A refusal that spelled that label would turn a bounded
    // carve-out for engine work into the universal bypass every refused
    // filer pastes, which is the per-finding judgement #1595 replaced.
    expect(
      text,
      "the cap's refusal must not hand over the label that routes past it",
    ).not.toContain("--label");
    // The same self-reference property FG-126 holds for the other refusal:
    // pasting this into a body must not declare anything.
    expect(declaredExemption(text)).toBeNull();
  });

  test("FG-151: the ledger row carries the run, so the denominator is recordable", async () => {
    const r = await gateIn(second, runB, []);
    expect(r.rows[0].run, "the cap's denominator has to be written down to be counted").toBe(
      runOf(runB),
    );
    // `runIdFor` canonicalises through git, so a subdirectory of one
    // checkout is one run. Asserted on the repo this suite lives in, which
    // is the only checkout it can be sure of.
    expect(runOf(join(REPO, "lib"))).toBe(runOf(REPO));
    // And two DIFFERENT checkouts are two runs. `runA` and `runB` each carry
    // an origin, which is what makes them nameable — the earlier version of
    // this comment said a non-checkout was its own run too, which was the
    // policy this branch reversed, and FG-160 now asserts the opposite.
    expect(runOf(runA)).not.toBe(runOf(runB));
  });

  test("FG-154: an UNMEASURED tracker does not excuse the cap", async () => {
    // **The bypass this ordering exists to close.** Every other UNMEASURED
    // arm in this file ALLOWS, and rightly — a broken adjudicator must not
    // gag the tracker. But `lib/issue-filing-gate.ts`'s own header records
    // that a developer's GitHub credential usually is not in the
    // environment, so with the cap behind the tracker read, the no-token
    // configuration would have no cap at all. A gate that switches itself
    // off in the setup most agents run in is not a gate.
    //
    // Observed end to end before it was written down: with
    // `RUNGATE_OPEN_FINDINGS` pointed at an absent file, the real hook
    // allowed the first filing as UNMEASURED and blocked the second
    // `OVER_CAP`.
    const unreadable = async () => unmeasuredCorpus("the open-issue set could not be read");
    const capped = await filingGate(second, {
      projectRoot: runA,
      now: AT,
      readExisting: unreadable,
      readLedger: () => [landed(runOf(runA))],
      readTarget: async () => onPr,
    });
    expect(capped.rows[0].refusal).toBe("OVER_CAP");

    // CONTROL: the same unreadable tracker, an allowance not yet spent.
    // Without it this row could be witnessing "UNMEASURED now refuses".
    const first = await filingGate(second, {
      projectRoot: runA,
      now: AT,
      readExisting: unreadable,
      readLedger: () => [],
      readTarget: async () => onPr,
    });
    expect(first.rows[0].refusal, "a broken adjudicator is still not a gag").toBe("UNMEASURED");
    expect(first.refusal).toBeNull();
  });

  test("FG-152: the closed list cannot grow", () => {
    // #1595: *"Do not let the reason list grow. A fourth clause added later
    // to admit one good finding is how this leaks back, and it will look
    // reasonable at the time."* A prose instruction is not one that
    // survives the next agent with a good reason; this is.
    // #3881 added the fourth, `jason-ask`, on Jason's own words (it is not a
    // per-finding judgement: it is verified against a recorded comment).
    expect(
      Object.keys(COMMENT_EXEMPTIONS).sort(),
      "adding a fifth clause is how the per-finding judgement comes back — " +
        "the cap is the gate, and this list is only the record of why",
    ).toEqual(["evidence-expires", "green-check-lies", "jason-ask", "out-of-pr-diff"]);
  });

  test("FG-174: a remote read that FAILED is not a checkout with no origin", async () => {
    // **Finding 2 of the security review of `31a2324f`, and the shape this
    // file refuses everywhere else.** `readWorktreeRemote` sets `error` for a
    // git timeout, for a git that is not on PATH, AND for a perfectly healthy
    // checkout that simply has no remote. `runIdFor` read that one field, so
    // ten seconds of git being slow re-keyed a real checkout into the shared
    // bucket — the cap's DENOMINATOR moving underneath the count, silently,
    // in the direction that hands a spent run a fresh allowance.
    //
    // INJECTED rather than provoked. With a real git on PATH the failed read
    // is a timeout or a git that vanished between two commands, and neither
    // is producible from a test; `worktreeDiskIdentity` takes the same
    // parameter for the same reason. The default is the real reader and the
    // line below is what says so.
    expect(runIdFor(runA).run, "the DEFAULT reader is the real one").toBe(checkoutTop(runA));

    const failed: RemoteReading = { url: null, error: "spawnSync git ETIMEDOUT", missing: false };
    // The ONE axis this case varies: the same stub with `missing` flipped —
    // the read happened and the repository has no origin. BOTH carry an
    // `error`, which is exactly why reading `error` alone could not tell a
    // fact from a failure to look.
    const absent: RemoteReading = { ...failed, missing: true };

    expect(runIdFor(runA, () => failed).run, "a read that failed is not an answer").toBeNull();
    expect(runIdFor(runA, () => failed).why, "and it carries what git said").toContain("ETIMEDOUT");
    expect(runIdFor(runA, () => absent, {}).run, "an observed absence IS an answer").toBe(
      NON_CHECKOUT_RUN,
    );

    const unreadable = await filingGate(`${second} --label ${FILING_OVERRIDE_LABEL}`, {
      projectRoot: runA,
      now: AT,
      readExisting: async () => measuredCorpus([]),
      readLedger: () => [],
      readTarget: async () => onPr,
      readRemote: () => failed,
    });
    expect(unreadable.rows[0].refusal, "an unknown denominator is UNMEASURED").toBe(
      "UNMEASURED_CAP",
    );
    expect(unreadable.rows[0].emitted).toBe(false);
    expect(unreadable.rows[0].overridden, "and no label waives this one either").toBe(false);
    // The refusal names the RUN, not the ledger. FG-161's text is about a
    // file an operator repairs; this one is about a reading that did not
    // happen, and the two have different remedies.
    expect(unreadable.refusal ?? "").toContain("RUN could not be read");
    expect(unreadable.refusal ?? "", "quoting git rather than guessing").toContain("ETIMEDOUT");

    // CONTROL, one axis — `missing: true`, nothing else changed. An empty
    // bucket allows, so without this row the assertions above are satisfied
    // by a gate that refuses every filing on the machine.
    const bucketed = await filingGate(second, {
      projectRoot: runA,
      env: {},
      now: AT,
      readExisting: async () => measuredCorpus([]),
      readLedger: () => [],
      readTarget: async () => onPr,
      readRemote: () => absent,
    });
    expect(bucketed.rows[0].refusal, "a checkout with no origin buckets and files").toBeNull();
    expect(bucketed.rows[0].emitted).toBe(true);
    // **`row.run` is NOT the discriminator and this says so.** It is
    // `reading.run ?? NON_CHECKOUT_RUN`, so both arms above write
    // `NON_CHECKOUT` into the row — the failed one as a fallback on a row
    // that was refused and counts towards nothing. A later case reaching for
    // this field to tell the two apart would be reading a value that cannot.
    // The same bound is written on `FilingLedgerRow.run` itself, because an
    // assertion here tells whoever changes this test and a sentence on the
    // field tells whoever reads the field — and it is the second one who
    // writes the first aggregation keyed on `run`.
    expect(bucketed.rows[0].run).toBe(NON_CHECKOUT_RUN);
    expect(unreadable.rows[0].run, "the same value, for a different reason").toBe(NON_CHECKOUT_RUN);
  });

  test("FG-175: a bare `owner/name` origin does not mint an allowance", async () => {
    // **The route the fix in `377e3a06` left open, found by the security
    // review of it.** `runIdFor` asked `repoSlug`, whose LAST branch accepts
    // a bare `owner/name` — because that is how a run's own `repo` ARGUMENT
    // arrives, a different caller asking a different question. Reused as the
    // admission test, `git remote add origin a/b` minted a fresh allowance:
    // two words, no URL, no repository, one command more than the `git init`
    // FG-163 closed.
    const dir = join(scratch, "bare-slug-origin");
    mkdirSync(dir, { recursive: true });
    // late-env-ok: the child is `git`, which reads none of the variables this
    // file writes — the gate reads them in this process, never a subprocess.
    const git = (...args: string[]) =>
      spawnSync("git", ["-C", dir, ...args], { encoding: "utf-8", env: { ...process.env } });
    expect(git("init", "-q", "-b", "main").status, "the fixture must be a checkout").toBe(0);
    expect(git("remote", "add", "origin", "a/b").status, "git accepts two words").toBe(0);
    // The premise, measured: git STORED it. Without this the case could be
    // passing because git refused the remote, which is a different fact.
    expect(git("remote", "get-url", "origin").stdout.trim()).toBe("a/b");

    expect(runOf(dir), "two words are not a repository").toBe(NON_CHECKOUT_RUN);
    const spentThere = [landed(NON_CHECKOUT_RUN)];
    const bucketed = await filingGate(second, {
      projectRoot: dir,
      env: {},
      now: AT,
      readExisting: async () => measuredCorpus([]),
      readLedger: () => spentThere,
      readTarget: async () => onPr,
    });
    expect(bucketed.rows[0].refusal, "so it spends the bucket's allowance").toBe("OVER_CAP");

    // CONTROL, one axis — the SAME directory and the same remote, re-pointed
    // at a real scp-form URL. Without it the row above is satisfied by a gate
    // that buckets every checkout, which is a gag rather than a cap.
    expect(git("remote", "set-url", "origin", "git@github.com:owner/name.git").status).toBe(0);
    expect(runOf(dir), "a transport form naming a repository is a run").toBe(checkoutTop(dir));
    const named = await filingGate(second, {
      projectRoot: dir,
      now: AT,
      readExisting: async () => measuredCorpus([]),
      readLedger: () => spentThere,
      readTarget: async () => onPr,
    });
    expect(named.rows[0].refusal, "and a named checkout has its own allowance").toBeNull();

    // The predicate on the forms it has to separate. It answers *"is this a
    // remote"* and `repoSlug` still answers *"which repository"*, so the two
    // readers do not restate each other.
    expect(namesARepository("git@github.com:owner/name.git")).toBe(true);
    expect(namesARepository("https://github.com/owner/name")).toBe(true);
    expect(namesARepository("https://x-access-token:TOKEN@github.com/owner/name.git")).toBe(true);
    expect(namesARepository("a/b"), "a bare slug is the bypass").toBe(false);
    expect(namesARepository("/srv/git/owner/name"), "and a path is not a remote").toBe(false);
    expect(namesARepository(null)).toBe(false);
    // Measured rather than supposed: with `remote.origin.url` set to the
    // empty string, git's own `get-url` prints the REMOTE NAME back. A reader
    // that took any non-empty answer would read `origin` as a repository.
    expect(namesARepository("origin")).toBe(false);
    // The stated FALSE NEGATIVE from `runIdFor`'s bound table, asserted so
    // the bound is a measurement and not a claim in a docblock: a sub-group
    // checkout is a legitimate unit and buckets with the nowheres, because
    // `normaliseSlug` wants exactly two segments.
    expect(namesARepository("https://git.example.com/group/sub/name.git")).toBe(false);
  });

  test("FG-176: no label waives the comment DEFAULT, and the refusal stops spelling one", async () => {
    // **The default was waivable by a token its own refusal handed over.**
    // `COMMENT_INSTEAD` is the comment default — the thing #1595's spec
    // paragraph is about — and `waivableRefusal` let `arbiter-override`
    // clear it while the message closed with *"If this one genuinely is the
    // exception, re-run with --label arbiter-override"*, four lines under
    // the text saying the list of exceptions is closed. So the closed list
    // had a fourth member, spelled in the refusal that enforced it.
    //
    // Measured rather than argued: `arbiter-override` was already on **7 of
    // the 140** issues filed in the two days before this gate shipped, so
    // the token was in circulation before there was anything to override.
    expect(waivableRefusal("COMMENT_INSTEAD"), "the comment default is not waivable").toBe(false);

    // Through the real hook PROCESS, because what an agent acts on is the
    // text on stdout and not a return value. The two commands differ by the
    // declaration and by the label, and by nothing else: `NOVEL_FILING` is
    // this file's standing ALLOW control, so the undeclared twin is it with
    // one line removed — the cheapest route, and the one worth closing.
    const undeclaredNovel = NOVEL_FILING.replace(` ${DECLARED}`, "");
    expect(undeclaredNovel, "the declaration really came out").not.toContain(EXEMPTION_PREFIX);
    const blocked = runHook(HOOK, `${undeclaredNovel} --label ${FILING_OVERRIDE_LABEL}`);
    expect(blocked.blocked, "the label carried an undeclared filing to the tracker").toBe(true);
    expect(blocked.reason).toContain("COMMENT_INSTEAD");
    expect(blocked.reason, "and it says so rather than going silent").toContain(
      `--label ${FILING_OVERRIDE_LABEL} does NOT waive this one`,
    );

    // **CONTROL, one axis — the declaration present, no label.** A gate that
    // refuses everything is a gag and not a default; this is the row that
    // tells them apart, and it is the same filing with one line added.
    writeFileSync(ledger, "", "utf-8");
    const allowed = runHook(HOOK, NOVEL_FILING, {}, freshRun());
    expect(allowed.blocked, "a declared filing must still go through").toBe(false);

    // The POPULATION, so a refusal added to the map later cannot be
    // waivable and a member removed cannot go unnoticed. Two directions,
    // because membership and non-membership are different claims.
    const unwaivable = Object.keys(UNWAIVABLE_REFUSALS) as ArbiterRefusal[];
    expect(unwaivable.sort(), "the five that make no claim about a finding").toEqual([
      "COMMENT_INSTEAD",
      "JASON_ASK_UNVERIFIED",
      "OVER_CAP",
      "RUNWAY_FOLLOW_UP",
      "UNMEASURED_CAP",
    ]);
    for (const refusal of unwaivable) {
      expect(waivableRefusal(refusal), `${refusal} is in the map and still waivable`).toBe(false);
      expect(
        UNWAIVABLE_REFUSALS[refusal],
        `${refusal} has no sentence, so the refusal would give a reason that is not its own`,
      ).toBeTruthy();
    }
    for (const refusal of ["DUPLICATE", "NO_CLAIM", "DROPPED_CATEGORY", "SAME_CLASS_IN_RUN"] as const) {
      expect(waivableRefusal(refusal), `${refusal} stopped being waivable`).toBe(true);
    }
    // And `null` — no refusal at all — is not swept into the unwaivable set
    // by a membership test that forgot it.
    expect(waivableRefusal(null)).toBe(true);
  }, 15_000);

  test("FG-178: deleting the CLAIM as well does not carry an undeclared filing past the label", async () => {
    // **The sibling-refusal bypass, written before the fix and run against
    // the unchanged tree first.** `FG-176` closes the route that deletes the
    // declaration. This asks the next question down: `COMMENT_INSTEAD` is
    // issued **after** `NO_CLAIM` — the precedence is deliberate and
    // defended in `lib/issue-filing-gate.ts`, because putting the comment
    // default first makes `NO_CLAIM` unreachable for the common filing — so
    // a filing that is undeclared **and** claimless is refused `NO_CLAIM`,
    // never `COMMENT_INSTEAD`, and `NO_CLAIM` is waivable.
    //
    // If the label carries that filing to the tracker, the gate is cheaper
    // to beat the WORSE the filing gets: before, drop one line; now, drop
    // two. The unwaivable member is simply never consulted.
    //
    // The precedence itself is NOT the thing to change — making
    // `COMMENT_INSTEAD` win the race deletes a shipped gate as a side effect
    // of adding one, which is exactly what the source comment warns about.
    const undeclaredUnclaimed = NOVEL_FILING.replace(` ${DECLARED}`, "").replace(" Claim 4.", "");

    // **The fixture proves its own premise**, both halves, or a green row
    // below could be a filing that still declared or still claimed and was
    // allowed for an ordinary reason.
    expect(undeclaredUnclaimed, "the declaration really came out").not.toContain(EXEMPTION_PREFIX);
    expect(namedClaim(undeclaredUnclaimed), "the claim really came out").toBeNull();
    // And BOTH `replace` calls actually matched. A `String.replace` whose
    // needle is absent returns the haystack unchanged and silently, so
    // without this the fixture could be `NOVEL_FILING` itself — which names
    // a claim and declares, and would be ALLOWED for ordinary reasons while
    // reading as the bypass being closed.
    expect(undeclaredUnclaimed.length, "neither strip matched").toBeLessThan(
      NOVEL_FILING.length - ` ${DECLARED}`.length,
    );

    // The adjudication, so the row records WHICH refusal was issued. If this
    // is `COMMENT_INSTEAD` the hypothesis is wrong at its first step.
    const v = await adjudicateFiling(
      filingAttempts(undeclaredUnclaimed)[0],
      async () => measuredCorpus([]),
    );
    expect(v.refusal, "the precedence puts NO_CLAIM first for a filing missing both").toBe(
      "NO_CLAIM",
    );

    // **The question.** Through the real hook process, like FG-176, because
    // what reaches the tracker is decided by the process and not by a
    // predicate read in isolation.
    writeFileSync(ledger, "", "utf-8");
    const blocked = runHook(
      HOOK,
      `${undeclaredUnclaimed} --label ${FILING_OVERRIDE_LABEL}`,
      {},
      freshRun(),
    );
    expect(
      blocked.blocked,
      "the label carried a filing that declared nothing AND claimed nothing to the tracker",
    ).toBe(true);

    // **CONTROL, one axis — the claim restored, still undeclared, still
    // labelled.** This is FG-176's row reached from the other side: if it
    // does not block, the row above is measuring the label rather than the
    // sibling refusal, and if the row above blocks only because the gate
    // refuses everything, this one tells us nothing new either.
    writeFileSync(ledger, "", "utf-8");
    const undeclaredOnly = NOVEL_FILING.replace(` ${DECLARED}`, "");
    expect(namedClaim(undeclaredOnly), "the control really does name a claim").toBe(4);
    const stillBlocked = runHook(
      HOOK,
      `${undeclaredOnly} --label ${FILING_OVERRIDE_LABEL}`,
      {},
      freshRun(),
    );
    expect(stillBlocked.blocked, "FG-176's route reopened").toBe(true);
    expect(stillBlocked.reason).toContain("COMMENT_INSTEAD");

    // **CONTROL, the other direction — a complete filing still goes
    // through.** Without this the two rows above are satisfied by a gate
    // that blocks everything, which is a gag and not a default.
    writeFileSync(ledger, "", "utf-8");
    const allowed = runHook(HOOK, NOVEL_FILING, {}, freshRun());
    expect(allowed.blocked, "a declared, claiming filing must still go through").toBe(false);
  }, 15_000);

  test("FG-179: NO refusal reason spells the override token — the property, not one site", async () => {
    // **Written because the one-site-at-a-time repair failed three times in
    // one night.** The token was removed from `refusalMessage`'s waivable
    // tail; it survived in the `NO_CLAIM` reason one field up, which is the
    // string an agent actually reads first, and `NO_CLAIM` is the refusal
    // the bypass travels on. Each repair was correct and each left a
    // sibling, because every one of them named a site.
    //
    // `.claude/rules/checks-must-be-able-to-fail.md` says this in as many
    // words: at N sites rather than two, a behavioural suite catches only
    // the LAST one to regress, so assert the property ACROSS the sites
    // instead of repairing them one at a time. This is that assertion.
    //
    // It is deliberately driven through the real adjudicator rather than
    // grepping the source, because the defect is what an agent READS. A
    // source scan cannot see a token composed at runtime, and a reason
    // assembled from a helper would pass a grep of this file while printing
    // the recipe.
    const corpus = OPEN_ISSUES.map(i => ({ id: String(i.number), title: i.title, body: i.body }));
    // `NO_CLAIM` is reached by a DECLARED filing with the claim stripped —
    // declared, because `NO_CLAIM` is checked first and an undeclared one
    // would land here too and make the two rows the same input.
    const claimless = NOVEL_FILING.replace(" Claim 4.", "");
    expect(namedClaim(claimless), "the NO_CLAIM fixture is claimless").toBeNull();
    expect(claimless, "and still declared, so it is not the COMMENT_INSTEAD row again").toContain(
      EXEMPTION_PREFIX,
    );
    const cases: [string, string][] = [
      ["NO_CLAIM", claimless],
      ["COMMENT_INSTEAD", NOVEL_FILING.replace(` ${DECLARED}`, "")],
      ["DROPPED_CATEGORY", DROPPED_FILING],
      ["DUPLICATE", DUPLICATE_FILING],
    ];

    const seen: string[] = [];
    for (const [why, cmd] of cases) {
      const v = await adjudicateFiling(filingAttempts(cmd)[0], async () => measuredCorpus(corpus));
      // The premise: this really is the refusal the row claims to cover. A
      // sweep over four ALLOWs would be green and would measure nothing.
      expect(v.outcome, `${why}: the fixture stopped producing a refusal`).toBe("REFUSE");
      seen.push(v.refusal ?? "null");
      expect(
        v.reason,
        `${why}'s reason spells the override token — a refusal must not hand over the ` +
          `way around itself. Say that a route exists and is counted, without naming it.`,
      ).not.toContain(FILING_OVERRIDE_LABEL);
    }

    // **The population, so this cannot pass by covering one refusal four
    // times.** Four distinct refusals, named, and the set asserted rather
    // than the count — a count is satisfied by four duplicates.
    expect(seen.sort(), "four distinct refusals were exercised").toEqual([
      "COMMENT_INSTEAD",
      "DROPPED_CATEGORY",
      "DUPLICATE",
      "NO_CLAIM",
    ]);
  });
});

/**
 * FG-180..FG-184: the cap's second route — a filing a MERGED plan names.
 *
 * `FILINGS_PER_RUN` was calibrated against review findings. Decomposing a
 * criterion into issues produces several in one run by design, so the cap does
 * not slow that down, it forbids it. `lib/filing-plan.ts` is the other route
 * and it is a COUNT, not a bar: the title has to appear verbatim in a file on
 * `origin/main`, which no filer can arrange without getting a plan merged.
 *
 * Every row below holds the ALLOWANCE fixed — spent, in this run, in the
 * window — and varies only what the plans say. That is the axis, so a row
 * that went green because the allowance was never spent would fail FG-181.
 */
describe("FG-180..FG-184: a merged plan is the cap's second route", () => {
  // `scratch` is minted in the file's own `beforeAll`, so this cannot be
  // resolved while the describe body runs.
  let dir: string;
  const at = "2026-10-29T12:00:00.000Z";
  const TITLE = "plan-deps refuses a single-phase reading";
  const PLAN_PATH = "docs/adr/ADR-009-decomposition.md";
  const PLAN_TEXT = [
    "| Criterion | Outcome | Files |",
    "|---|---|---|",
    `| CRC-C2 | ${TITLE} | lib/spec-deps.ts |`,
  ].join("\n");

  /** A plan source naming TITLE, and one naming nothing. Neither touches git. */
  const namesIt = { list: () => [PLAN_PATH], show: () => PLAN_TEXT };
  const namesNothing = { list: () => [] as string[], show: () => null };

  const filing = (title: string = TITLE, claim = " Claim 4.") =>
    `gh issue create --title "${title}" --body "lib/spec-deps.ts reads one phase and reports an order.${claim} ${DECLARED}"`;

  /** The allowance, spent. An INTENT row, because that is what the cap counts. */
  const spent = () => [
    {
      at,
      key: `b.1/${at}/0${INTENT_KEY_SUFFIX}`,
      id: "new",
      title: "already filed by this run",
      symptomHash: "h",
      category: "correctness" as const,
      severity: null,
      disposition: "ISSUE" as const,
      refusal: null,
      emitted: false,
      withheldBy: INTENT_PENDING,
      jury: null,
      duplicateOf: [],
      overridden: false,
      refiledAfter: null,
      exemption: "out-of-pr-diff" as const,
      intent: true,
      run: runIdFor(dir).run!,
    },
  ];

  const run = (cmd: string, readPlan: { list: () => string[]; show: () => string | null },
               readLedger: () => unknown = spent) =>
    filingGate(cmd, {
      projectRoot: dir,
      now: at,
      readExisting: async () => measuredCorpus([]),
      readLedger: readLedger as never,
      appendLedger: () => true,
      readTarget: async () => ({ reading: "NO_PR", branch: "b" }) as never,
      readPlan,
    });

  beforeAll(() => {
    dir = join(scratch, "plan-route");
    mkdirSync(dir, { recursive: true });
  });

  test("FG-180: a spent allowance does not refuse a filing a merged plan names", async () => {
    const r = await run(filing(), namesIt);
    expect(r.rows, "one clause").toHaveLength(1);
    expect(r.rows[0].refusal, "the plan is the second route past the cap").toBeNull();
    expect(r.refusal).toBeNull();
    expect(
      r.rows[0].plannedBy,
      "and the row names the plan it rode in on — an exemption nobody can audit is no exemption",
    ).toBe(`${PLAN_PATH}:3`);
  });

  test("FG-181 CONTROL: the SAME filing, same spent allowance, no plan — OVER_CAP", async () => {
    // Without this, FG-180 passes against a gate whose allowance was never
    // spent, and the exemption would be certified by a cap that never bound.
    const r = await run(filing(), namesNothing);
    expect(r.rows[0].refusal, "the allowance really is spent").toBe("OVER_CAP");
    expect(r.rows[0].plannedBy, "and the column is present on an unplanned row too").toBeNull();
  });

  test("FG-182: the exemption is scoped to the CAP and waives nothing else", async () => {
    // A planned filing that names no SUCCESS.md claim is still refused. If
    // the plan short-circuited the adjudication rather than the cap, a merged
    // plan would become a general override — which is the `arbiter-override`
    // label with a longer lead time.
    const r = await run(filing(TITLE, ""), namesIt);
    expect(r.rows[0].refusal, "NO_CLAIM survives the plan route").toBe("NO_CLAIM");
  });

  test("FG-183: an UNREADABLE ledger refuses a planned filing too", async () => {
    // `uncountable` and `spent >= FILINGS_PER_RUN` are two reasons for one No,
    // and only the second is the wrong-population problem the plan route
    // fixes. An exemption that cannot be RECORDED must not be granted.
    const r = await run(filing(), namesIt, () => null);
    expect(r.rows[0].refusal, "the plan does not exempt an unmeasurable cap").toBe("UNMEASURED_CAP");
  });

  test("FG-185: a planned clause does not spend the allowance for its SIBLING", async () => {
    // Found by the AI review of this change, after two of the three sites
    // were already guarded. The cap is consulted in THREE places — the
    // in-process `spent` counter, the pre-read, and the reservation stage —
    // and a guard missing from any one of them makes the exemption worse
    // than useless: here the planned clause cleared, incremented `spent`,
    // and the unplanned sibling was refused OVER_CAP, which blocks the whole
    // command INCLUDING the clause that had just been exempted.
    //
    // One command, both clauses, a FRESH allowance — so the only thing that
    // can spend it is the planned clause itself. That is why this row starts
    // from an empty ledger while FG-180..184 start from a spent one: they
    // vary the plan against a spent allowance, this varies the allowance
    // against a plan.
    const r = await run(`${filing()} && ${filing("a second finding nobody planned")}`, namesIt, () => []);
    expect(r.rows, "two clauses").toHaveLength(2);
    expect(
      r.rows.map(x => x.plannedBy === null ? "unplanned" : "planned"),
      "the premise: clause 0 is planned and clause 1 is not",
    ).toEqual(["planned", "unplanned"]);
    expect(
      r.rows.map(x => x.refusal),
      "the planned clause must not have spent the sibling's allowance",
    ).toEqual([null, null]);
    expect(r.refusal, "so the command is not blocked").toBeNull();
  });

  test("FG-186 CONTROL: an UNPLANNED clause still spends it, so the sibling IS capped", async () => {
    // Without this, FG-185 passes against a gate whose `spent` counter never
    // moves at all — which would delete the cap for every multi-clause
    // command in the tree and look exactly like the exemption working.
    const r = await run(
      `${filing("a first finding nobody planned")} && ${filing("a second finding nobody planned")}`,
      namesNothing,
      () => [],
    );
    expect(r.rows.map(x => x.refusal), "clause 1 is capped by clause 0").toEqual([null, "OVER_CAP"]);
  });

  test("FG-184: a title the plan does not name is capped even when plans exist", async () => {
    // Against "any plan file at all lifts the cap", which passes FG-180 and
    // FG-181 and turns the first merged plan into a permanent bypass.
    const r = await run(filing("something nobody planned"), namesIt);
    expect(r.rows[0].refusal).toBe("OVER_CAP");
    expect(r.rows[0].plannedBy).toBeNull();
  });
});

/**
 * FG-251..FG-256: the cap's THIRD route — the project's own work queue.
 *
 * Jason's call, 2026-11-10: *"The filing cap shouldn't work right now if we
 * were doing stuff specific for the car we're building."* On 2026-11-09 at
 * 23:50 the cap refused a thirteenth filing and six agreements about the
 * engine itself were written as issue COMMENTS instead. The cap did its job;
 * the population was wrong. Comments are invisible to the board, there is no
 * path that re-files one when the allowance resets, and four of the six were
 * still only comments a day later.
 *
 * **Why a configured label and not a flag.** The plan route (FG-180..186)
 * answers *who decided this may be filed* with "somebody merged a plan". The
 * queue route answers it with "the project declared a work queue, in its own
 * config, and this filing is in it" — `board.queueLabel`, the single binding
 * #1727 created so the writer that applies the label and the reading that
 * scores it cannot disagree. A filer still cannot nominate itself: it can
 * spell the label, but only on a tree whose config already declares one, and
 * the row records which label admitted it.
 *
 * Every row holds the ALLOWANCE fixed — spent, in this run, in the window —
 * and varies only the label and the config, except FG-255/FG-256, which hold
 * the label fixed and vary the allowance. FG-252 is why the first row means
 * anything.
 */
describe("FG-251..FG-256: the configured queue label is the cap's third route", () => {
  // `scratch` is minted in the file's own `beforeAll`, so neither tree can be
  // resolved while the describe body runs.
  let queued: string;
  let unconfigured: string;
  const at = "2026-11-10T12:00:00.000Z";
  const TITLE = "the filing cap has no engine carve-out";
  /**
   * **Deliberately not `"engine"`.** This repository configures `"engine"`,
   * so a gate that spelled the label itself would pass every row here if the
   * fixture agreed with it. A label no tree in the wild uses means the only
   * way these rows can go green is by reading the config.
   */
  const QUEUE_LABEL = "work-queue";

  /** A scaffolded tree whose `board.queueLabel` is whatever the case needs. */
  const treeWithQueue = (name: string, label: string | null): string => {
    const root = join(scratch, name);
    mkdirSync(join(root, ".claude", "rungate"), { recursive: true });
    writeFileSync(
      join(root, ".claude", "rungate", "config.json"),
      JSON.stringify({ project: "x", board: label === null ? {} : { queueLabel: label } }),
    );
    // Committed, because the queue label is read from origin/main (#1964).
    commitConfigTree(root);
    return root;
  };

  const filing = (labelFlag: string, title = TITLE, claim = " Claim 7.") =>
    `gh issue create --title "${title}" ${labelFlag} ` +
    `--body "lib/issue-filing-gate.ts parks engine agreements in comments.${claim} ${DECLARED}"`;

  const queueLabelled = (title = TITLE, claim = " Claim 7.") =>
    filing(`--label ${QUEUE_LABEL}`, title, claim);
  const unlabelled = (title = TITLE, claim = " Claim 7.") => filing("", title, claim);

  /** The allowance, spent, in THIS tree's run. An INTENT row — what the cap counts. */
  const spentIn = (root: string) => () => [
    {
      at,
      key: `b.1/${at}/0${INTENT_KEY_SUFFIX}`,
      id: "new",
      title: "already filed by this run",
      symptomHash: "h",
      category: "correctness" as const,
      severity: null,
      disposition: "ISSUE" as const,
      refusal: null,
      emitted: false,
      withheldBy: INTENT_PENDING,
      jury: null,
      duplicateOf: [],
      overridden: false,
      refiledAfter: null,
      exemption: "out-of-pr-diff" as const,
      intent: true,
      run: runIdFor(root).run!,
    },
  ];

  const run = (root: string, cmd: string, readLedger: () => unknown = spentIn(root)) =>
    filingGate(cmd, {
      projectRoot: root,
      now: at,
      readExisting: async () => measuredCorpus([]),
      readLedger: readLedger as never,
      appendLedger: () => true,
      readTarget: async () => ({ reading: "NO_PR", branch: "b" }) as never,
      // No plans anywhere, so nothing below can clear by the SECOND route and
      // be read as the third one working.
      readPlan: { list: () => [] as string[], show: () => null },
    });

  beforeAll(() => {
    queued = treeWithQueue("queue-route", QUEUE_LABEL);
    unconfigured = treeWithQueue("queue-none", null);
  });

  test("FG-251: a spent allowance does not refuse a filing the work queue claims", async () => {
    const r = await run(queued, queueLabelled());
    expect(r.rows, "one clause").toHaveLength(1);
    expect(r.rows[0].refusal, "the work queue is the cap's third route").toBeNull();
    expect(r.refusal).toBeNull();
    expect(
      r.rows[0].queuedBy,
      "and the row names the label it rode in on — an exemption nobody can audit is no exemption",
    ).toBe(QUEUE_LABEL);
  });

  test("FG-252 CONTROL: the SAME filing, same spent allowance, no label — OVER_CAP", async () => {
    // Without this, FG-251 passes against a gate whose allowance was never
    // spent, and the carve-out would be certified by a cap that never bound.
    const r = await run(queued, unlabelled());
    expect(r.rows[0].refusal, "the allowance really is spent").toBe("OVER_CAP");
    expect(r.rows[0].queuedBy, "and the column is present on an unexempted row too").toBeNull();
  });

  test("FG-253: a tree that configures NO queue label exempts nothing", async () => {
    // `.claude/rules/config-access.md`, *Silent Default Substitution*: a tree
    // that never declared a work queue has not got an empty one, it has none
    // — and a built-in `"engine"` substituted here would let any filer in any
    // repository spell its way past the cap. The behavioural case first, then
    // the three readings that must all fail toward refusing.
    const r = await run(unconfigured, queueLabelled());
    expect(
      r.rows[0].refusal,
      "a label no config declares is just a label — it must not lift the cap",
    ).toBe("OVER_CAP");
    expect(r.rows[0].queuedBy).toBeNull();

    expect(queueCarveOut(["anything"], null, null, true), "no configured label raises nothing").toBeNull();
    expect(queueLabelFor(() => null), "an unscaffolded tree declares no queue").toBeNull();
    // And the thunk, for the reason `filingsPerRunFor` takes one: this runs
    // inside a PreToolUse hook, `tryLoadRungateConfig` is a bare
    // `JSON.parse(readFileSync(...))` underneath, and one malformed
    // config.json thrown out of `filingGate` blocks every filing on the
    // machine. A signature taking the VALUE cannot guard its own production.
    expect(() =>
      queueLabelFor(() => {
        throw new SyntaxError("Unexpected token } in JSON at position 41");
      }),
    ).not.toThrow();
    expect(
      queueLabelFor(() => {
        throw new SyntaxError("Unexpected token } in JSON at position 41");
      }),
      "a config that cannot be PARSED must not be a route past the cap",
    ).toBeNull();
  });

  test("FG-254: the carve-out is scoped to the CAP and waives nothing else", async () => {
    // A queue-labelled filing that names no SUCCESS.md claim is still
    // refused. If the label short-circuited the adjudication rather than the
    // cap, `board.queueLabel` would become a general override that every
    // agent can spell — which is `arbiter-override` with no ledger column.
    const noClaim = await run(queued, queueLabelled(TITLE, ""));
    expect(noClaim.rows[0].refusal, "NO_CLAIM survives the queue route").toBe("NO_CLAIM");

    // And `uncountable` is the half of the No the carve-out must not touch:
    // an exemption that cannot be RECORDED is the thing the ledger exists to
    // prevent, exactly as FG-183 holds for the plan route.
    const unreadable = await run(queued, queueLabelled(), () => null);
    expect(
      unreadable.rows[0].refusal,
      "the queue does not exempt an unmeasurable cap",
    ).toBe("UNMEASURED_CAP");
  });

  test("FG-255: the raised ceiling is FINITE — a queued filing is refused at it", async () => {
    // **The security review of PR #1963 is this row.** The first spelling of
    // the queue route was an exemption: a queued clause did not spend the
    // counter and was skipped by the reservation stage, so `--label engine`
    // in a loop filed without limit and `OVER_CAP` — the one refusal that is
    // unwaivable on purpose — became self-grantable by spelling a word.
    //
    // A ceiling that cannot be reached is not a ceiling, so this is the row
    // that has to exist: at `QUEUE_FILINGS_PER_RUN` spent, the queue route
    // refuses like everything else.
    const atCeiling = () =>
      Array.from({ length: QUEUE_FILINGS_PER_RUN }, (_, i) => ({
        ...spentIn(queued)()[0],
        key: `b.${i}/${at}/0${INTENT_KEY_SUFFIX}`,
        title: `already filed by this run ${i}`,
      }));
    const r = await run(queued, queueLabelled(), atCeiling);
    expect(r.rows[0].refusal, "the queue route is bounded, not exempt").toBe("OVER_CAP");
    expect(
      r.refusal ?? "",
      "and the refusal names the ceiling THIS clause was judged against, not the run's",
    ).toContain(`cap is ${QUEUE_FILINGS_PER_RUN}`);
  });

  test("FG-256 CONTROL: one below the ceiling the SAME filing is admitted", async () => {
    // Without this, FG-255 passes against a gate that refuses every queued
    // filing — which would look exactly like a bound and would be the route
    // not working at all. It also pins WHERE the bound is: a ceiling of 1
    // and a ceiling of 24 both satisfy FG-255 alone.
    const belowCeiling = () =>
      Array.from({ length: QUEUE_FILINGS_PER_RUN - 1 }, (_, i) => ({
        ...spentIn(queued)()[0],
        key: `b.${i}/${at}/0${INTENT_KEY_SUFFIX}`,
        title: `already filed by this run ${i}`,
      }));
    const r = await run(queued, queueLabelled(), belowCeiling);
    expect(r.rows[0].refusal, "the last slot under the ceiling is usable").toBeNull();
    // And the ceiling really is ABOVE the ordinary allowance, or the whole
    // change is a no-op that FG-251 would still pass by accident.
    expect(
      QUEUE_FILINGS_PER_RUN,
      "the queue ceiling must out-earn the raised ad-hoc cap, or it buys nothing",
    ).toBeGreaterThan(FILINGS_PER_RUN_DIRECT);
  });

  test("FG-257: a queued filing is COUNTED and RESERVED, not waved through", async () => {
    // The other half of the review's finding. An admitted queued filing that
    // leaves no intent row is invisible to a parallel hook, so two processes
    // both read the same count and both file — and nothing ever reaches the
    // ceiling FG-255 asserts, because the counter it is measured from never
    // moves. The reservation is what makes the bound real rather than
    // nominal.
    const appended: FilingLedgerRow[] = [];
    const r = await filingGate(queueLabelled(), {
      projectRoot: queued,
      now: at,
      readExisting: async () => measuredCorpus([]),
      readLedger: (() => appended) as never,
      appendLedger: (row: FilingLedgerRow) => {
        appended.push(row);
        return true;
      },
      readTarget: async () => ({ reading: "NO_PR", branch: "b" }) as never,
      readPlan: { list: () => [] as string[], show: () => null },
    });
    expect(r.rows[0].refusal, "the premise: this filing was admitted").toBeNull();
    expect(
      appended.filter(x => x.intent === true).length,
      "an admitted queued filing took no reservation — a parallel hook cannot see it",
    ).toBe(1);
    expect(
      appended.find(x => x.intent === true)?.queuedBy,
      "and the intent row names the queue, so the ledger can separate the populations",
    ).toBe(QUEUE_LABEL);
  });

  test("FG-258: a filing aimed at ANOTHER tracker is not in this project's queue", async () => {
    // Also the security review. `board.queueLabel` is a statement about THIS
    // project's board; a `--repo other/x` clause borrowed it to raise its
    // ceiling on a tracker whose config was never consulted. The same
    // gate/action mismatch `targetFor` exists to prevent one stage earlier.
    expect(
      queueCarveOut([QUEUE_LABEL], QUEUE_LABEL, "other/x", true),
      "another tracker's filing must not ride this project's queue",
    ).toBeNull();
    // The control, or the row above passes against a predicate that returns
    // null for everything.
    expect(
      queueCarveOut([QUEUE_LABEL], QUEUE_LABEL, null, true),
      "a filing aimed at this project's own tracker still qualifies",
    ).toBe(QUEUE_LABEL);
  });

  test("FG-259: a leading GH_REPO= assignment retargets the clause, so it is not in this queue", async () => {
    // Round 2 of the security review. `gh` reads `GH_REPO` with exactly the
    // authority of `--repo`, so FG-258's guard was
    // `.claude/rules/checks-must-be-able-to-fail.md`'s second shape — a
    // detector narrower than what it detects. Measured before the fix: the
    // clause WAS adjudicated and `repo` read `null`, meaning *this
    // project's own*, so the ceiling was borrowed.
    //
    // Fixed in `resolveFiling`, not in the guard, so `repo` is one reading
    // for every consumer of it.
    expect(
      filingAttempts(`GH_REPO=other/x ${queueLabelled()}`)[0]?.repo,
      "a leading GH_REPO= assignment is a target, and it was invisible",
    ).toBe("other/x");
    expect(
      envRepo(["GH_REPO=a/b", "FOO=1", "gh", "issue", "create"]),
      "assignments may precede the program in any number",
    ).toBe("a/b");

    // The controls, which are what stop this becoming a false refusal.
    expect(
      envRepo(["gh", "issue", "create", "--title", "GH_REPO=o/n"]),
      "past the program name `VAR=value` is an ARGUMENT, and the shell agrees",
    ).toBeNull();
    expect(envRepo(["gh", "issue", "create"]), "an ordinary clause targets nothing").toBeNull();
    expect(
      filingAttempts(queueLabelled())[0]?.repo,
      "and an ordinary queued filing is still aimed here",
    ).toBeNull();

    // End to end: the retargeted clause loses the ceiling at a spent
    // allowance, which is the behaviour the finding was about.
    const r = await run(queued, `GH_REPO=other/x ${queueLabelled()}`);
    expect(
      r.rows[0].queuedBy,
      "another tracker's filing borrowed this project's queue ceiling",
    ).toBeNull();
  });

  test("FG-264: an assignment in ANOTHER clause gets no raise — the env outlives the clause", async () => {
    // **Round 5, and a scope change rather than a sixth spelling.** Rounds 1-3
    // each found a way one clause retargets ITSELF, and round 3 answered all
    // of them with one property: the program must be the first token. This is
    // a different axis. `clauses()` splits on `&&` before anything tokenizes,
    // so in `export GH_REPO=other/x && gh issue create …` the adjudicated
    // clause is the SECOND one — which contains no assignment, begins with
    // `gh`, and is therefore indistinguishable from an honest local filing.
    //
    // Measured before the fix: `repo=null, directGh=true` for all three of
    // `export … && gh …`, `GH_REPO=…; gh …` and a plain `gh …`. Byte-identical
    // readings for a command aimed at another tracker and one aimed here.
    //
    // `hooks/lib/utils.ts` already hit this exact pattern for `IssueCloseGuard`
    // (#143) and already wrote the answer down: *"Tested against the WHOLE
    // command, not the closing segment … A control that only covers the
    // awkward spelling is not a control."* This adopts that rule rather than
    // inventing a second one.
    const retargeted = `export GH_REPO=other/x && ${queueLabelled()}`;
    expect(
      filingAttempts(retargeted)[0]?.directGh,
      "an assignment in a sibling clause is invisible to a per-clause reading, and " +
        "`gh` honours it anyway",
    ).toBe(false);

    const r = await run(queued, retargeted);
    expect(
      r.rows[0].queuedBy,
      "a command that retargets through the environment borrowed this project's ceiling",
    ).toBeNull();

    // The same shape with `;` rather than `&&`, so this is the property and
    // not one operator.
    expect(
      filingAttempts(`GH_REPO=other/x; ${queueLabelled()}`)[0]?.directGh,
      "the separator is not the mechanism — the assignment is",
    ).toBe(false);
  });

  test("FG-265 CONTROL: a multi-clause command with NO assignment keeps the raise", async () => {
    // Without this, FG-264 passes against a gate that refuses every command
    // containing `&&` — which would be the cheapest wrong fix, and would quietly
    // switch the queue route off for the compound commands agents actually
    // write. The two cases differ in ONE token: the assignment.
    const r = await run(queued, `true && ${queueLabelled()}`);
    expect(
      r.rows[0].queuedBy,
      "clause splitting is not the finding — a compound command that retargets nothing " +
        "is still in this project's queue",
    ).toBe(QUEUE_LABEL);
  });

  test("FG-261: a WRAPPED invocation gets no raise, whatever the wrapper is", async () => {
    // **Round 3, and a re-scope rather than a repair.** Rounds 1, 2 and 3
    // each found one more spelling by which a clause retargets itself:
    // `--repo`, then `GH_REPO=`, then `env GH_REPO=` and `command`. That is
    // `.claude/rules/checks-must-be-able-to-fail.md`'s *three rounds, three
    // sites, one rule*, and a wrapper allowlist books the fourth round.
    //
    // So the ceiling asks one question with one right answer: is the
    // program the first thing in the clause? This row is deliberately a
    // POPULATION rather than the two spellings the review named — a case
    // that listed `env` and `command` would be the allowlist again, written
    // as a test.
    const wrapped = [
      "env GH_REPO=other/x",
      "env",
      "command",
      "nohup",
      "stdbuf -o0",
      "FOO=1",
      "GH_HOST=example.com",
    ];
    for (const prefix of wrapped) {
      const r = await run(queued, `${prefix} ${queueLabelled()}`);
      expect(
        r.rows[0]?.queuedBy,
        `"${prefix} gh issue create …" was granted the raised ceiling — the parser cannot ` +
          "vouch for what this clause targets, so the honest answer is the smaller number",
      ).toBeNull();
    }

    // The controls, in both directions, or the row above is satisfied by a
    // predicate that refuses everything — which would delete the queue
    // route entirely and look exactly like a bound.
    expect(directGhInvocation(["gh", "issue", "create"]), "a plain gh clause").toBe(true);
    expect(
      directGhInvocation(["/opt/homebrew/bin/gh", "issue", "create"]),
      "a path-qualified gh is still gh — the binary is the program, not the string",
    ).toBe(true);
    expect(directGhInvocation([]), "an empty clause vouches for nothing").toBe(false);
    expect(
      directGhInvocation(["ghq", "issue", "create"]),
      "a program whose name merely STARTS with gh is not gh",
    ).toBe(false);
    // `ghq` and not `github`, and the difference is the whole control:
    // github is g-i-t-h-u-b, so it does not start with `gh` at all and a
    // prefix-matching mutant returns false for it exactly as the real one
    // does. Measured — the mutant was live, printed its own source, and
    // the case stayed green. `.claude/rules/checks-must-be-able-to-fail.md`,
    // *assertions that hold vacuously*: the fixture, not the rule.
    expect("github".startsWith("gh"), "the fixture this control replaced could not fire").toBe(
      false,
    );
    const plain = await run(queued, queueLabelled());
    expect(plain.rows[0].queuedBy, "and an unwrapped queued filing still earns it").toBe(
      QUEUE_LABEL,
    );
  });

  test("FG-260: the RAISE is recorded, so a reader can see which config granted it", async () => {
    // The review's stated minimum on the worktree-config finding. A refusal
    // is already loud; a ceiling that doubles and lets a filing through is
    // the event nobody would otherwise see, so the note fires on the
    // ADMITTED case and names the label and the file.
    const r = await run(queued, queueLabelled());
    const note = r.note ?? "";
    expect(r.rows[0].refusal, "the premise: this filing was admitted").toBeNull();
    expect(note, "the raise is silent — nothing records which config granted it").toContain(
      QUEUE_LABEL,
    );
    expect(note, "and it names the file to read, not just the fact").toContain("board.queueLabel");

    // The control. Without it the row passes against a gate that emits the
    // note on every filing, which would make it noise rather than a record.
    const plain = await run(queued, unlabelled());
    expect(
      plain.note ?? "",
      "an ordinary filing earned no raise and must not claim one",
    ).not.toContain("board.queueLabel");
  });

  /**
   * FG-262 and its control hold EVERYTHING fixed but the label: same tree,
   * same empty ledger, same unwritable append. An empty ledger is what puts
   * both rows past the clause stage and into the reservation stage, which is
   * the only place `unreservedCapReason` is reachable from.
   */
  const unwritable = (cmd: string) =>
    filingGate(cmd, {
      projectRoot: queued,
      now: at,
      readExisting: async () => measuredCorpus([]),
      readLedger: (() => []) as never,
      // The ledger cannot be appended to, which is the ONLY way to reach
      // `unreservedCapReason`.
      appendLedger: () => false,
      readTarget: async () => ({ reading: "NO_PR", branch: "b" }) as never,
      readPlan: { list: () => [] as string[], show: () => null },
    });

  test("FG-262: an UNRESERVED refusal on a queued row names the ceiling it was judged against", async () => {
    // Round 4 of #1963. The reservation stage decides against
    // `capForClause(...)`, and the LOST refusal was updated to name that
    // number while the UNRESERVED refusal beside it still named the run cap.
    // A refusal naming 1 for a row the gate judged at 24 sends its reader to
    // the wrong fact — and the drift was possible only because two separate
    // expressions answered one question.
    const refused = await unwritable(queueLabelled());
    expect(refused.rows[0].refusal, "an unwritable ledger refuses").toBe("UNMEASURED_CAP");
    expect(
      refused.refusal ?? "",
      "the refusal names the run cap, not the raised ceiling this row was judged against",
    ).toContain(`The cap is ${QUEUE_FILINGS_PER_RUN} per run`);
  });

  test("FG-263 CONTROL: the SAME refusal on an unqueued row names the RUN cap", async () => {
    // Without this, FG-262 passes against a gate that prints the raised
    // ceiling on every UNRESERVED refusal — the same defect with the sign
    // flipped, and the cheapest wrong fix for FG-262 (hardcoding
    // `QUEUE_FILINGS_PER_RUN` into the reason) goes green under FG-262 alone.
    const plain = await unwritable(unlabelled());
    expect(plain.rows[0].refusal, "an unwritable ledger refuses here too").toBe("UNMEASURED_CAP");
    expect(
      plain.refusal ?? "",
      "an unqueued row was judged at the run cap and its refusal must say so",
    ).toContain(`The cap is ${FILINGS_PER_RUN} per run`);
    expect(
      QUEUE_FILINGS_PER_RUN,
      "the fixture this control replaced could not fire — the two ceilings must differ",
    ).not.toBe(FILINGS_PER_RUN);
  });
});

/**
 * The allowance is larger while the project is in DIRECT-SHIP mode.
 *
 * Jason's call, 2026-11-02: raise the cap for the engine work that is
 * shrinking the backlog, and put it back before agents swarm on it. The cap
 * exists because of what a SWARM did — #1595 measured 57 filed against 53
 * closed — and engine work is the opposite population, which is the same
 * carve-out already made for the opened-against-closed ratio.
 *
 * **Why `ship.mode` and not a number in config.** `FILINGS_PER_RUN`'s own
 * docblock refuses a configurable cap, in as many words: *"a cap read from
 * config is a cap an agent raises"*. That objection is answered rather than
 * overridden here — BOTH numbers stay source constants a reviewer can
 * disagree with, and config selects between them and cannot invent a third.
 * `ship.mode` is the switch that already means *stabilising, not swarming*,
 * so the raise reverts itself the day the project goes back to `harness`
 * instead of waiting for somebody to remember.
 *
 * FG-192 is the one that matters most: a config the gate cannot read falls
 * back to the STRICT cap. An unreadable config must never be a route to the
 * larger allowance.
 */
describe("the filing cap under direct-ship mode", () => {
  test("FG-190: direct-ship mode gets a LARGER allowance than harness mode", () => {
    // Stated as a RELATION between two calls, not as `toBe(CONSTANT)`.
    // `expect(filingsPerRun(direct)).toBe(FILINGS_PER_RUN_DIRECT)` is vacuous
    // under exactly the mutation that matters — editing the constant moves
    // both sides of the comparison, so the row stays green while the two
    // modes stop differing. It was written that way first and the battery
    // caught it: M1 (`FILINGS_PER_RUN_DIRECT = 1`) left this row passing.
    const direct = filingsPerRun({ mode: "direct", since: "2026-10-19", reason: "stabilising" });
    expect(direct, "direct-ship must earn more than harness").toBeGreaterThan(
      filingsPerRun(resolveShipPolicy(null)),
    );
    expect(direct, "and it is the declared constant").toBe(FILINGS_PER_RUN_DIRECT);
  });

  test("ADR-051: earnsRaisedAllowance — a declared direct policy earns the raise, an implied one (no ship block) does not", () => {
    const declared = resolveShipPolicy({ ship: { mode: "direct", since: "2026-10-19", reason: "stabilising" } });
    const implied = resolveShipPolicy(null);
    expect(implied.mode, "the premise: an absent block resolves to direct").toBe("direct");
    expect(implied.implied).toBe(true);
    expect(earnsRaisedAllowance(implied)).toBe(false);
    expect(earnsRaisedAllowance(declared)).toBe(true);
    expect(filingsPerRun(implied)).toBe(FILINGS_PER_RUN);
    expect(filingsPerRun(declared)).toBe(FILINGS_PER_RUN_DIRECT);
  });

  test("FG-191 CONTROL: an implied-direct policy (the retired harness mode's successor) still gets the strict one", () => {
    // Without this row the change reads as a blanket raise, which is the
    // pathology #1595 measured. The two constants must also DIFFER, or both
    // halves pass against a gate that no longer has two modes at all.
    expect(filingsPerRun(resolveShipPolicy(null))).toBe(FILINGS_PER_RUN);
    expect(
      FILINGS_PER_RUN_DIRECT,
      "the two caps are equal, so neither row above can distinguish the modes",
    ).toBeGreaterThan(FILINGS_PER_RUN);
  });

  test("FG-192: an unresolvable policy falls back to the STRICT cap, never the raised one", () => {
    // `resolveShipPolicy` THROWS on a `ship` block that is present and
    // unreadable, and this gate runs as a PreToolUse hook where a throw
    // blocks every filing on the machine. So the throw is caught — and the
    // direction it is caught INTO is the whole property. A corrupt config
    // resolving to `direct` would make "raise the cap" reachable by breaking
    // the config, which is the one thing a cap must not be.
    expect(filingsPerRunFor(() => ({ ship: { mode: "dierct" } })).cap).toBe(FILINGS_PER_RUN);
    expect(filingsPerRunFor(() => ({ ship: "not an object" })).cap).toBe(FILINGS_PER_RUN);
    expect(filingsPerRunFor(() => null).cap, "absent config is harness, so strict").toBe(
      FILINGS_PER_RUN,
    );
    // And the two reach the same NUMBER by different routes, which is the
    // distinction round 5 found missing: a corrupt block is an operator's
    // repair, an absent one is an unscaffolded tree and no anomaly at all.
    expect(
      filingsPerRunFor(() => ({ ship: { mode: "dierct" } })).unreadable,
      "a present-and-unresolvable ship block is an anomaly and must be reportable",
    ).toBe(true);
    expect(
      filingsPerRunFor(() => null).unreadable,
      "an absent config is not an anomaly — a note here would fire on every unscaffolded tree",
    ).toBe(false);
  });

  test("FG-193: a real direct-ship config resolves through the same path", () => {
    // The premise FG-190 asserts on a hand-built ShipPolicy. This one starts
    // from the config SHAPE, so a change to `resolveShipPolicy`'s reading of
    // the block cannot leave FG-190 green against a policy nothing produces.
    const fromConfig = filingsPerRunFor(() => ({
      ship: { mode: "direct", since: "2026-10-19", reason: "stabilising RunGate" },
    }));
    expect(fromConfig.cap, "a direct config must out-earn an absent one").toBeGreaterThan(
      filingsPerRunFor(() => null).cap,
    );
    expect(fromConfig.cap).toBe(FILINGS_PER_RUN_DIRECT);
    expect(fromConfig.unreadable, "a config that resolved is not an anomaly").toBe(false);
  });

  test("FG-196: a config that THROWS while loading still yields the strict cap", () => {
    // `filingsPerRunFor` took the loaded config at first, so the caller
    // evaluated `tryLoadRungateConfig(root)` as an argument expression —
    // outside the try. `readJson` is a bare `JSON.parse(readFileSync(...))`,
    // so one malformed `config.json` threw straight out of `filingGate` and
    // blocked every filing on the machine. Review of #1725 found it; FG-192
    // could not, because a hand-built object never throws on the way in.
    expect(() =>
      filingsPerRunFor(() => {
        throw new SyntaxError("Unexpected token } in JSON at position 41");
      }),
    ).not.toThrow();
    expect(
      filingsPerRunFor(() => {
        throw new SyntaxError("Unexpected token } in JSON at position 41");
      }).cap,
      "a config that cannot be PARSED must not be a route to the larger allowance",
    ).toBe(FILINGS_PER_RUN);
  });

  test("FG-197: a cap consumer cannot fall back to the strict constant — the COMPILER says so", () => {
    // Round 4 of #1725 found the shape behind every round before it: I was
    // fixing one call site of a class at a time. Three messages, then a
    // fourth; then a text-matching version of this row that two spellings
    // defeated — `const strict = FILINGS_PER_RUN` and a `+` concat — which
    // is `.claude/rules/checks-must-be-able-to-fail.md`'s *detector narrower
    // than what it detects*, written while citing that rule.
    //
    // So the detector is no longer a grep. Every consumer of the cap takes
    // it as a REQUIRED parameter with no default, and a site that forgets it
    // fails to compile. The five `@ts-expect-error`s below are the
    // assertion: each is an error TODAY, and the moment any signature
    // regains a `= FILINGS_PER_RUN` the call becomes legal, the directive
    // becomes unused, and `bun scripts/typecheck.ts` goes red naming it.
    //
    // That is also this row's own control, and it is a stronger one than a
    // count of interpolations: an unused `@ts-expect-error` is an ERROR in
    // this repo's config, so the guard cannot pass vacuously — it has to be
    // pointed at something that genuinely does not type-check.
    //
    // Proved able to fail: restoring `cap?: number` on `reserveAllowance`'s
    // bag turned the first two directives unused and typecheck reported
    // 2 errors against a baseline of 0.
    //
    // Every name below is IMPORTED at the top of this file, deliberately. A
    // `@ts-expect-error` is satisfied by whichever error arrives first, so a
    // directive sitting above an out-of-scope identifier is green on
    // `TS2304: cannot find name` and witnesses nothing about the cap.
    const target: CommentTarget = { reading: "PR", number: 1725, branch: "rg/filing-cap-direct" };

    // @ts-expect-error cap is required — a forgotten allowance must not compile
    overCapReason("/wt/x", 1, target);
    // @ts-expect-error cap is required
    unreservedCapReason("/wt/x", target);
    // @ts-expect-error cap is required
    unreadableRunReason("the remote could not be read", target);
    // @ts-expect-error cap is required
    unreservedAllowanceNote();
    // @ts-expect-error cap is required on the reservation bag too
    reserveAllowance({} as FilingLedgerRow, "fg197", {
      now: 0,
      append: () => true,
      readLedger: () => [],
    });

    // And the runtime half, so this row is not purely a type assertion: the
    // resolved cap REACHES the prose. A signature can be required and still
    // be ignored by the body it was added for.
    expect(
      overCapReason("/wt/x", 1, target, FILINGS_PER_RUN_DIRECT, null),
      "the message must name the cap it was handed, not the constant",
    ).toContain(`cap is ${FILINGS_PER_RUN_DIRECT}`);
    expect(unreservedCapReason("/wt/x", target, FILINGS_PER_RUN_DIRECT)).toContain(
      `${FILINGS_PER_RUN_DIRECT} per run`,
    );
    expect(unreadableRunReason("why", target, FILINGS_PER_RUN_DIRECT)).toContain(
      `${FILINGS_PER_RUN_DIRECT} per run`,
    );
    expect(unreservedAllowanceNote(FILINGS_PER_RUN_DIRECT)).toContain(
      `cap of ${FILINGS_PER_RUN_DIRECT}`,
    );
  });

  test("FG-198: a corrupt ship block is REPORTED, not just conservatively defaulted", async () => {
    // Round 5 of #1725. The fallback direction was already right and already
    // asserted (FG-192); what was missing was the record. An agent in
    // direct-ship mode refused by "the cap is 1" could not tell a
    // harness-mode policy from a `config.json` that will not parse, and only
    // one of those is an operator's repair rather than a re-draft.
    //
    // `.claude/rules/config-access.md`: *"never substitute a built-in default
    // for absent config without recording that you did so."* The docblock
    // answered the first half of that rule and not the second.
    const AT = "2026-11-02T18:00:00.000Z";
    const onPr: CommentTarget = { reading: "PR", number: 1725, branch: "rg/filing-cap-direct" };
    const filing =
      'gh issue create --title "zqxjShipBlock drops a reading it resolved" ' +
      `--body "\`zqxjShipBlock\` in lib/zqxj-ship-block.ts loses 23 of 41 readings over 8802 runs. Claim 4. ${DECLARED}"`;

    const dir = freshRun();
    mkdirSync(join(dir, ".claude", "rungate"), { recursive: true });
    // Present and unparseable — NOT absent. The two resolve to the same cap
    // on purpose and must not resolve to the same report.
    writeFileSync(join(dir, ".claude", "rungate", "config.json"), '{"ship": {"mode": "dierct"');
    // Committed: the cap reads the config at origin/main (#1964), so a
    // corrupt config has to be the COMMITTED one for this case to reach it.
    commitConfigTree(dir);

    const corrupt = await filingGate(filing, {
      projectRoot: dir,
      now: AT,
      readExisting: async () => measuredCorpus([]),
      readLedger: () => [],
      readTarget: async () => onPr,
    });
    expect(
      corrupt.note,
      "a cap the config could not justify must say so — otherwise the refusal is unattributable",
    ).toContain("could not be resolved");
    expect(corrupt.note, "and it must name the number every later refusal quotes").toContain(
      `STRICT ${FILINGS_PER_RUN}`,
    );

    // CONTROL, one variable — the SAME directory with the SAME shape of
    // config, parseable. Without it the row above is satisfied by a gate
    // that emits the note unconditionally, which is a banner, not a reading.
    writeFileSync(
      join(dir, ".claude", "rungate", "config.json"),
      JSON.stringify({ ship: { mode: "direct", since: "2026-10-19", reason: "stabilising" } }),
    );
    commitConfigTree(dir);
    const parses = await filingGate(filing, {
      projectRoot: dir,
      now: AT,
      readExisting: async () => measuredCorpus([]),
      readLedger: () => [],
      readTarget: async () => onPr,
      // A direct-ship tree reads the net-growth count (#2086); injected so
      // this case never reaches GitHub.
      readGrowth: async () => ({ reading: "UNMEASURED", why: "not read by FG-198" }),
    });
    expect(
      parses.note ?? "",
      "a config that resolved is not an anomaly and must earn no note",
    ).not.toContain("could not be resolved");
  });

  test("#2070: an unusable board.filingsPerRun is named in the gate's note, not the ship block", async () => {
    // The gate's own call site, which a unit case on the note function cannot
    // reach: dropping the source argument there measured 0 red of 16 in
    // test/filing-cap-override.test.ts. Same shape as the case above, with
    // the ship block valid and the override not.
    const AT = "2026-11-13T18:00:00.000Z";
    const onPr: CommentTarget = { reading: "PR", number: 2070, branch: "rg/2070-filing-cap-setting" };
    const filing =
      'gh issue create --title "zqxjCapOverride drops a reading it resolved" ' +
      `--body "\`zqxjCapOverride\` in lib/zqxj-cap-override.ts loses 19 of 37 readings over 6203 runs. Claim 4. ${DECLARED}"`;
    const dir = freshRun();
    mkdirSync(join(dir, ".claude", "rungate"), { recursive: true });
    writeFileSync(
      join(dir, ".claude", "rungate", "config.json"),
      JSON.stringify({ board: { filingsPerRun: "12" } }),
    );
    commitConfigTree(dir);
    const r = await filingGate(filing, {
      projectRoot: dir,
      now: AT,
      readExisting: async () => measuredCorpus([]),
      readLedger: () => [],
      readTarget: async () => onPr,
    });
    expect(r.note ?? "", "the note does not name the unusable override").toContain("`board.filingsPerRun`");
    expect(r.note ?? "", "the note blamed the ship block, which is valid").not.toContain("`ship` block");
    expect(r.note ?? "").toContain(`STRICT ${FILINGS_PER_RUN}`);
  });

  test("FG-194: the raised cap is bounded, so it cannot drift into a swarm's number", () => {
    // #1595's swarm ran at 57 filed against 53 closed. A cap that creeps
    // upward one PR at a time ends there, and nothing else in this file
    // would go red on the way. The bound is an assertion rather than a
    // comment because a comment is how the last one of these was missed.
    //
    // The bound was 5 and is now 15, raised with the constant on 2026-11-08
    // against a ledger reading rather than a feeling — see the table in
    // `FILINGS_PER_RUN_DIRECT`'s docblock. It is NOT set to the constant:
    // a bound equal to what it bounds goes red on every raise including the
    // defensible ones, which trains the next reader to move both together
    // without reading either. The gap is the room one raise may use before
    // somebody has to argue the bound itself.
    expect(
      FILINGS_PER_RUN_DIRECT,
      "a direct-ship allowance above 15 is not a raised cap, it is no cap — " +
        "argue it in `FILINGS_PER_RUN_DIRECT`'s docblock against a reading, not here",
    ).toBeLessThanOrEqual(15);

    // And it stays a quarter of what the swarm did, which is the thing the
    // bound is actually protecting. A bound nobody relates to the number it
    // was derived from is a number somebody rounds up.
    expect(
      FILINGS_PER_RUN_DIRECT * 4,
      "the allowance is no longer comfortably below #1595's 57-per-day swarm figure",
    ).toBeLessThan(57);
  });

  test("FG-195: reserveAllowance honours the cap it is handed, not the module constant", () => {
    // The behavioural half. Both decision sites must read the resolved cap:
    // a guard missing from the reservation stage means the adjudication
    // allows a third filing and the reservation then refuses it, which is
    // FG-185's defect one layer down.
    const rows: FilingLedgerRow[] = [];
    const io = (cap: number) => ({
      now: 1_000,
      append: (row: FilingLedgerRow) => (rows.push(row), true),
      readLedger: () => rows,
      cap,
      budgetKey: "o/n",
    });
    const row = (n: number): FilingLedgerRow => ({
      at: new Date(1_000).toISOString(),
      key: `fg195/${n}`,
      id: "new",
      title: `a finding this run is filing (${n})`,
      symptomHash: "h",
      category: "correctness",
      severity: null,
      disposition: "ISSUE",
      refusal: null,
      emitted: false,
      withheldBy: INTENT_PENDING,
      jury: null,
      duplicateOf: [],
      overridden: false,
      refiledAfter: null,
      exemption: "out-of-pr-diff",
      intent: true,
      run: "fg195",
    });

    const strict = [1, 2].map(n => reserveAllowance(row(n), "fg195", io(FILINGS_PER_RUN)));
    expect(strict.map(r => r.outcome), "at a cap of 1 the second is LOST").toEqual(["WON", "LOST"]);

    rows.length = 0;
    const raised = [1, 2, 3].map(n => reserveAllowance(row(n), "fg195", io(FILINGS_PER_RUN_DIRECT)));
    expect(
      raised.map(r => r.outcome),
      "at the direct-ship cap the first three all win",
    ).toEqual(["WON", "WON", "WON"]);
  });

  // #1759. The gate saw ONE of three ways to create an issue, so two of
  // three filings walked around it — measured by execution on 2026-11-02,
  // not read off the source:
  //
  //   gh issue create …                       1
  //   gh api repos/<o>/<r>/issues …           0
  //   a createIssue GraphQL mutation          0
  //
  // Every row below probes the same way, by handing a command to the live
  // parser. A source-text census would assert that three spellings appear
  // somewhere, which is a different claim and a satisfiable one.
  describe("#1759: a filing is a filing however it is spelled", () => {
    const REST = 'gh api repos/hornjason/rungate/issues -f title="zqxj lands nothing" -f body="b"';
    const GQL =
      "gh api graphql -f query='mutation { createIssue(input: {repositoryId: \"R_1\", " +
      'title: "zqxj lands nothing", body: "b"}) { issue { number } } }\'';

    test("FG-199: gh api against the issues collection is a filing", () => {
      expect(filingAttempts(REST).length, "the REST creation path is invisible to the gate").toBe(
        1,
      );
    });

    test("FG-200: a createIssue GraphQL mutation is a filing", () => {
      expect(
        filingAttempts(GQL).length,
        "the GraphQL creation path is invisible to the gate",
      ).toBe(1);
    });

    // **Recognising is not enough, and this is the row that says so.** The
    // gate dedupes on the title and reads the body for symptom keys, so a
    // path that is counted but resolves to an empty attempt refuses nothing
    // and allows everything — it would turn the table above green while
    // leaving the hole exactly where it was.
    test("FG-201: the title, body and repo reach the attempt from all three paths", () => {
      const CREATE =
        'gh issue create --repo hornjason/rungate --title "zqxj lands nothing" --body "b"';
      for (const [name, cmd] of [
        ["gh issue create", CREATE],
        ["gh api REST", REST],
        ["GraphQL", GQL],
      ] as const) {
        const [a] = filingAttempts(cmd);
        expect(a?.title, `${name}: the dedupe has no title to compare`).toBe("zqxj lands nothing");
        expect(a?.body, `${name}: the symptom scan has no body to read`).toBe("b");
      }
      expect(
        filingAttempts(REST)[0]?.repo,
        "the REST path carries its target in the URL, and the dedupe needs it",
      ).toBe("hornjason/rungate");
    });

    // **The controls, and they are the half that can be got wrong.** A
    // widening that reads any `gh api` touching the word `issues` turns
    // every list and every comment into a filing, and the gate's own
    // refusals are themselves `gh issue comment` — so an over-wide parser
    // makes the gate refuse the thing it tells you to do instead.
    test("FG-202: reading issues is not filing one", () => {
      for (const cmd of [
        "gh api repos/hornjason/rungate/issues",
        "gh api repos/hornjason/rungate/issues?state=open",
        "gh api -X GET repos/hornjason/rungate/issues",
        // The row that makes the explicit-GET arm load-bearing. Without
        // it the others are all field-free, so dropping the GET check
        // changes no outcome and the battery reads 0 for a mutant that
        // genuinely weakens the parser — `gh api` sends fields as query
        // parameters on a GET, and this is how a filter is spelled.
        "gh api -X GET repos/hornjason/rungate/issues -f state=open -f labels=bug",
        'gh api repos/hornjason/rungate/issues/1759/comments -f body="not a filing"',
        "gh api graphql -f query='query { repository(owner: \"x\", name: \"y\") { issues(first: 1) { nodes { number } } } }'",
        'gh issue comment 1759 --body "not a filing"',
      ]) {
        expect(filingAttempts(cmd), `this reads or comments, it does not file: ${cmd}`).toEqual([]);
      }
    });

    // ai-review round 1 of #1805, four findings, all four of them the same
    // root: the first cut parsed `gh api` tokens with a scanner built for
    // `gh issue create` and never told it which flags `gh api` takes
    // without a value. One walk per token now, with the grammar handed in.
    //
    // Each row is a filing that `gh` performs and the first cut did not
    // see, so each is #1759's own hole reopened one spelling further in.
    test("FG-204: the end-of-options marker does not become the endpoint", () => {
      expect(
        filingAttempts('gh api -- repos/hornjason/rungate/issues -f title="t" -f body="b"').length,
        "`--` was read as the endpoint, so the collection never matched",
      ).toBe(1);
    });

    test("FG-205: a boolean flag of gh api does not eat the field that follows", () => {
      const cmd = 'gh api --silent -f title="t" -f body="b" repos/hornjason/rungate/issues';
      const [a] = filingAttempts(cmd);
      expect(a, "--silent was assumed to take a value, so the scan desynced").toBeDefined();
      expect(a?.title, "and the title it skipped is what the dedupe compares").toBe("t");
    });

    test("FG-206: the last field on the LINE wins, across both spellings", () => {
      const [a] = filingAttempts(
        'gh api repos/hornjason/rungate/issues -F title="first" -f title="second" -f body="b"',
      );
      expect(
        a?.title,
        "gh sends the last one typed; reading all of one flag's spelling before the other inverts it",
      ).toBe("second");
    });

    // ai-review round 2 of #1805, and the third time on this PR that the
    // thing added to close a hole reopened it one spelling further in.
    //
    // Round 1 added attached-short-flag handling with a comment saying
    // `-ftitle=x` was read. It was not: the generic `=` split ran first
    // and took the `=` INSIDE the value, so the flag resolved to
    // `-ftitle`, which is in no set and was dropped. The one attached form
    // that matters is the only one that could not work, because a field
    // flag's value is always a `key=value` pair — and no case exercised
    // it, so a comment was standing in for the check
    // (`.claude/rules/checks-must-be-able-to-fail.md`, *the reason nobody
    // checked is a comment saying it was checked*).
    test("FG-208: a field attached to its short flag is read", () => {
      const [a] = filingAttempts(
        'gh api repos/hornjason/rungate/issues -ftitle="zqxj lands nothing" -fbody="b"',
      );
      expect(a, "pflag attaches a short flag's value, and gh runs this").toBeDefined();
      expect(a?.title, "the = inside the value was read as the flag's own separator").toBe(
        "zqxj lands nothing",
      );
      expect(a?.body).toBe("b");
      // The form WITHOUT an internal `=` already worked, which is why the
      // broken one passed by inspection. Both, so the split is asserted
      // rather than the easier half of it.
      expect(
        filingAttempts('gh api -XPOST repos/hornjason/rungate/issues -f title="t"').length,
        "an attached value with no = of its own",
      ).toBe(1);
    });

    test("FG-207: a parameterised mutation resolves its variables", () => {
      const [a] = filingAttempts(
        "gh api graphql -f query='mutation($title: String!, $body: String!) { " +
          'createIssue(input: {repositoryId: "R_1", title: $title, body: $body}) ' +
          "{ issue { number } } }' -f title=\"zqxj lands nothing\" -f body=\"b\"",
      );
      expect(
        a?.title,
        "variables are the form gh's own docs recommend, and the dedupe saw an empty title",
      ).toBe("zqxj lands nothing");
      expect(a?.body, "and the symptom scan had nothing to read").toBe("b");
    });

    // ai-review round 3 of #1805, and the point at which I stopped
    // guessing. `AGENTS.md` rule 5 puts the re-scope line here, and the
    // thing to re-scope was the method: rounds 1 and 2 each repaired one
    // spelling I had not known about, so round 3 read `gh api --help` and
    // took the grammar off the tool instead.
    //
    // What that produced, beyond the two findings: `--allow-escape-sequences`
    // was missing from the boolean set, and `-f` is `--raw-field` while
    // `-F` is `--field` — the opposite of the round-1 comment. Neither was
    // reachable by the reviewer and neither was going to be guessed.
    test("FG-209: a fully-qualified endpoint is the same endpoint", () => {
      for (const cmd of [
        'gh api https://api.github.com/repos/hornjason/rungate/issues -f title="t" -f body="b"',
        "gh api https://api.github.com/graphql -f query='mutation { createIssue(input: {title: \"t\"}) { issue { number } } }'",
        'gh api https://ghe.example.com/api/v3/repos/hornjason/rungate/issues -f title="t"',
      ]) {
        expect(filingAttempts(cmd).length, `gh posts this exactly as the bare path: ${cmd}`).toBe(
          1,
        );
      }
      expect(
        filingAttempts(
          'gh api https://api.github.com/repos/hornjason/rungate/issues -f title="t"',
        )[0]?.repo,
        "and the slug still comes out of the path",
      ).toBe("hornjason/rungate");
    });

    // The REST arm already read `--input` as evidence of a filing; the
    // GraphQL arm did not, so the same body in a file was invisible on one
    // path and not the other. A body nobody read is UNMEASURED, and
    // UNMEASURED adjudicates — the gate's own doctrine, applied to itself.
    test("FG-210: a mutation supplied in a file is still a filing", () => {
      expect(
        filingAttempts("gh api graphql --input mutation.json").length,
        "the document is in the file, so the query field is empty and proves nothing",
      ).toBe(1);
      expect(
        filingAttempts("gh api graphql --input -").length,
        "stdin cannot be read at all, which is the same unknown",
      ).toBe(1);
    });

    // The enumeration, recorded so a later widening has to disagree with
    // something. This is an AGREEMENT between the set and what the tool
    // printed, not a reading of the tool: it cannot catch `gh` changing
    // its flags, only this repo guessing again. Stated rather than
    // implied, because the previous two rounds were both guesses.
    test("FG-211: the boolean set is what gh api --help listed", () => {
      expect(
        [...API_BOOLEAN_FLAGS].sort(),
        "taken from `gh api --help` on 2026-11-06; a flag added here without the tool " +
          "saying so is the guess that cost rounds 1 and 2",
      ).toEqual(
        [
          "--allow-escape-sequences",
          "--paginate",
          "--silent",
          "--slurp",
          "--verbose",
          "-i",
          "--include",
        ].sort(),
      );
    });

    // One decider, per the issue's own instruction — "teach the parser the
    // other two", not "add a second matcher". Two functions answering *is
    // this a filing* are behaviourally one: a mutation of either leaves the
    // other holding every case up, and both read as covered.
    test("FG-203: all three paths are decided in one place", () => {
      const src = readFileSync(join(import.meta.dir, "..", "lib", "issue-create-override.ts"), "utf-8");
      const definitions = src.match(/export function createsIssue\b/g) ?? [];
      expect(definitions.length, "createsIssue must have exactly one definition to mutate").toBe(1);
      const gate = readFileSync(
        join(import.meta.dir, "..", "lib", "issue-filing-gate.ts"),
        "utf-8",
      );
      expect(
        /\bgh\s+api\b/.test(gate.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "")),
        "the gate must not grow its own opinion about what a gh api filing is",
      ).toBe(false);
    });
  });
});

/**
 * FG-216..FG-224 — #1741: the gate is a CONSUMER of `lib/issue-shape.ts`.
 *
 * The filing gate asked four questions and none of them was *is the thing
 * about to land on the tracker readable by the things that read it*. An issue
 * naming no files cannot be checked against rule 2, cannot be scanned for the
 * file overlaps that put four agents on `lib/bash-write-guard.ts`, and tells
 * a picker nothing about what they are picking up.
 *
 * **The floor is the EVERYDAY form.** The two forms differ in exactly one
 * field — `Criteria this serves`, which a consumer reporting a problem
 * upstream cannot know — so the sections common to both are the only ones
 * this gate can demand. FG-218 is that boundary, asserted rather than
 * assumed.
 *
 * **These rows exist because the other two consumers landed in the same
 * commit.** On the day this check was written, `plan-issues --decompose`
 * emitted two of the form's five sections, so this stage would have refused
 * every row of every decomposed plan. FG-222 is the standing proof it no
 * longer does, taken at the gate rather than in `test/issue-shape.test.ts`,
 * because the two files could otherwise agree about a body neither sends.
 */
describe("FG-216..FG-224: a filing is readable by the things that read it", () => {
  const TITLE = "zqxjShapeProbe drops a sweep it started";
  // #3053: it answers the criterion question, so the heading is the one axis
  // these rows move.
  const PREAMBLE =
    "`zqxjShapeProbe` in lib/zqxj-shape.ts drops 17 of 41 commands, over 6204 runs. " +
    `Claim 4. ${EXEMPTION_PREFIX} out-of-pr-diff ${SERVES_NONE}`;

  /** The command, with whichever sections are named carrying content. */
  const filing = (sections: readonly string[], content = "x") =>
    `gh issue create --title ${JSON.stringify(TITLE)} --body ` +
    shellQuoted([PREAMBLE, ...sections.map(h => `${h}\n\n${content}`)].join("\n\n"));

  const FLOOR = requiredSections("everyday-work").map(headingFor);

  /**
   * A section's heading, resolved from `ISSUE_SECTIONS` and NOT from the
   * decider under test.
   *
   * Measured: resolving it through `requiredSections(...).find(...)!` made
   * four of these rows die on a non-null assertion when the decider was
   * short-circuited — red, but red because the row threw rather than because
   * the gate reached a different verdict. A battery row that crashes under
   * the mutant proves the mutant ran; it does not prove the row can SEE the
   * weakening. The heading is a fact about the section; whether it is
   * required is the decider's call, and only the second belongs in the
   * mutation's path.
   */
  const section = (id: string) => headingFor(ISSUE_SECTIONS.find(s => s.id === id)!);

  /** Every section the everyday form SHOWS. Unmoved by the mutation. */
  const SHOWN = ISSUE_SECTIONS.filter(s => s.forms.includes("everyday-work")).map(headingFor);

  // This repository's own criteria (#3053), so FG-222's generated body is
  // read for the criterion it names the way the board reads it.
  const verdict = async (cmd: string) =>
    adjudicateFiling(
      filingAttempts(cmd)[0],
      async () => measuredCorpus([]),
      readBodyFile,
      async () => UNRESOLVED_COMMENT_TARGET,
      claimsIn(null),
      criterionReadingOf(specCriteriaIn(REPO)),
    );

  test("FG-216: a body short a required section is REFUSED, and the heading is NAMED", async () => {
    const files = section("files");
    const v = await verdict(filing(SHOWN.filter(h => h !== files)));

    expect(v.outcome).toBe("REFUSE");
    expect(v.refusal).toBe("MALFORMED");
    // The heading, not an id and not a count. It is what the agent has to
    // type, and a refusal naming a different set from the one that produced
    // it is a refusal nobody can satisfy.
    expect(v.reason).toContain(files);
  });

  test("FG-217 CONTROL: the SAME filing carrying every section is ALLOWED", async () => {
    const v = await verdict(filing(FLOOR));

    // One axis. Without this row FG-216 is satisfied by a gate that refuses
    // everything, which is also what a gate with a broken body reader does.
    expect(v.outcome).toBe("ALLOW");
    expect(v.refusal).toBeNull();
  });

  test("FG-218: the criterion section is NOT demanded — a consumer cannot know one", async () => {
    const criteria = section("criteria");
    const v = await verdict(filing(FLOOR));

    expect(FLOOR).not.toContain(criteria);
    expect(v.outcome, "the everyday floor is the gate's bar, not the spec-work form's").toBe(
      "ALLOW",
    );
  });

  test("FG-219: every missing section is named, not just the first", async () => {
    const v = await verdict(filing([section("outcome")]));

    expect(v.refusal).toBe("MALFORMED");
    for (const h of FLOOR.filter(h => h !== section("outcome"))) expect(v.reason).toContain(h);
  });

  test("FG-220: a heading with nothing under it is MISSING, not present", async () => {
    // The body somebody pasted the template into and did not fill in. To a
    // check that only looks for the string it is a complete issue —
    // *assertions that hold vacuously*, in checks-must-be-able-to-fail.md.
    const v = await verdict(filing(SHOWN, ""));

    expect(v.refusal).toBe("MALFORMED");
    for (const h of FLOOR) expect(v.reason).toContain(h);
  });

  test("FG-221: MALFORMED is LAST — a duplicate that is also malformed is a DUPLICATE", async () => {
    const malformed = filing([]);
    const v = await adjudicateFiling(filingAttempts(malformed)[0], async () =>
      measuredCorpus([
        {
          id: "4242",
          title: "zqxjShapeProbe drops a sweep it started",
          body: "`zqxjShapeProbe` in lib/zqxj-shape.ts drops 17 of 41 commands, over 6204 runs.",
        },
      ]),
    );

    // "already filed as #4242" is actionable; "your body is short a heading"
    // sends the agent to rewrite a body nobody needs. Placing a cheap string
    // check ahead of the dedupe masked 34 of 78 cases when NO_CLAIM was
    // briefly moved first, and this is the same hazard.
    expect(v.refusal).toBe("DUPLICATE");
  });

  test("FG-222: a `--decompose` body clears this gate, which is the land-together proof", async () => {
    const generated = decomposedBody(
      {
        criterion: "CRC-B5",
        outcome: "a second round posts no thread for a finding already threaded",
        files: ["lib/ai-review-suppression.ts"],
        milestone: null,
        blockedBy: [],
        line: 3,
      },
      "## Criteria this serves",
      "docs/plan.md",
    );

    // Measured at the gate, not against `missingSections` directly: the two
    // could otherwise agree perfectly about a body the generator never
    // produces, which is two deciders agreeing on an input nobody sends.
    const cmd =
      `gh issue create --title ${JSON.stringify(TITLE)} --body ` +
      shellQuoted(`${generated}\n\nClaim 7. ${EXEMPTION_PREFIX} out-of-pr-diff`);

    expect(missingSections(generated, "everyday-work")).toEqual([]);
    expect((await verdict(cmd)).refusal).toBeNull();
  });

  test("FG-223: MALFORMED is waivable, unlike the three accounting refusals", async () => {
    // It IS a claim about the filing — a named section is absent, which the
    // agent refutes by adding it. The three unwaivable ones make no claim
    // about the finding at all, which is the property `UNWAIVABLE_REFUSALS`
    // records and the reason the label cannot open them.
    expect(waivableRefusal("MALFORMED")).toBe(true);
    expect("MALFORMED" in UNWAIVABLE_REFUSALS).toBe(false);
  });

  test("FG-224: the gate holds no second opinion about what a section is", () => {
    const gate = readFileSync(
      join(import.meta.dir, "..", "lib", "issue-filing-gate.ts"),
      "utf-8",
    ).replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");

    // One decider. A heading spelled here as well as in lib/issue-shape.ts
    // is the two-deciders shape: a mutation of either leaves the other
    // holding every case up and both read as covered.
    for (const section of ISSUE_SECTIONS) {
      expect(gate, `the gate must not spell "${section.label}" itself`).not.toContain(
        section.label,
      );
    }
  });
});

/**
 * FG-296..FG-309 — #3053: a filing names the criterion it serves, or says it
 * serves none, and the gate asks that with the board's own predicate.
 *
 * One issue filed naming neither turns board-conformance's `criteria-named`
 * (E2) short, and `test/stage-ladder.test.ts` re-runs that live reading
 * inside every open PR's test shard: on 2026-11-29 three such filings
 * reddened #3037, #3045 and #3049. `criterion-label.yml` labels the issue
 * afterwards, which is a report; this refuses it before it exists.
 *
 * **One decider.** The gate calls `criterionAnswer` in lib/board-mirror.ts —
 * `criteriaNamedBy` plus `NAMES_NONE`, the call `scripts/board-snapshot.ts`
 * builds `repoIssues` from. FG-299 is the input a second copy would read
 * differently (an id-shaped token no spec states), and FG-304 holds the
 * source to the call.
 */
describe("FG-296..FG-309: a filing names the criterion it serves (#3053)", () => {
  const TITLE = "zqxjCriterionProbe drops a sweep it started";
  const PREAMBLE =
    "`zqxjCriterionProbe` in lib/zqxj-criterion.ts drops 17 of 41 commands, over 6204 runs. " +
    `Claim 4. ${EXEMPTION_PREFIX} out-of-pr-diff`;
  /** The ids the board would read, as `answerableIds` hands them over. */
  const IDS: CriterionReading = { reading: "MEASURED", ids: ["SC-2813", "CRC-B5"] };

  const body = (line: string | null, sections: string = FORM_SECTIONS) =>
    [PREAMBLE, ...(line === null ? [] : [line]), sections].join("\n\n");
  const cmd = (b: string) => `gh issue create --title ${JSON.stringify(TITLE)} --body ${shellQuoted(b)}`;
  const verdict = (b: string, criteria: CriterionReading = IDS) =>
    adjudicateFiling(
      filingAttempts(cmd(b))[0],
      async () => measuredCorpus([]),
      readBodyFile,
      async () => UNRESOLVED_COMMENT_TARGET,
      claimsIn(null),
      criteria,
    );

  test("FG-296: a novel filing naming no criterion is REFUSED as MALFORMED, quoting both forms", async () => {
    const v = await verdict(body(null));

    expect(v.outcome).toBe("REFUSE");
    expect(v.refusal).toBe("MALFORMED");
    // Both accepted forms, spelled as the agent would type them.
    expect(v.reason).toContain("`It serves SC-<id>: …`");
    expect(v.reason).toContain(`\`It ${NAMES_NONE}: …\``);
    // Review of #3061: a consumer-filed issue is not counted short inside its
    // intake grace (`consumerGrace`), so the refusal claims no timing.
    expect(v.reason).not.toContain("from the moment");
  });

  test("FG-297 CONTROL: the SAME body naming a criterion it serves is ALLOWED, in either namespace", async () => {
    // Against a gate that refuses everything, which passes FG-296. CRC-B5 is
    // the #2061 shape: a copy accepting only `SC-<digits>` refused it while
    // the board counted it answered.
    for (const line of ["It serves SC-2813: the code map's routes.", "It serves CRC-B5: a dropped finding."]) {
      const v = await verdict(body(line));
      expect(v.outcome, line).toBe("ALLOW");
      expect(v.refusal, line).toBeNull();
    }
  });

  test("FG-298 CONTROL: the SAME body saying it serves no criterion is ALLOWED", async () => {
    const v = await verdict(body(`It ${NAMES_NONE}: cleanup.`));

    expect(v.outcome).toBe("ALLOW");
    expect(v.refusal).toBeNull();
  });

  test("FG-299: an id no spec states is not a criterion — the board would read it short", async () => {
    // The input a format-only second decider reads differently: `SC-999999`
    // has the shape and names nothing, so `criteria-named` counts the issue
    // short and the gate must too.
    const v = await verdict(body("It serves SC-999999: nothing."));

    expect(v.refusal).toBe("MALFORMED");
  });

  test("FG-300: an unreadable criterion population is UNMEASURED, never ALLOW and never MALFORMED", async () => {
    const why = "zqxj: the spec sweep could not be taken";
    const unread: CriterionReading = { reading: "UNMEASURED", why };

    const silent = await verdict(body(null), unread);
    expect(silent.outcome).toBe("UNMEASURED");
    expect(silent.refusal).toBe("UNMEASURED");
    expect(silent.reason, "the reading's own reason, not one composed here").toContain(why);

    // The declaration needs no sweep, so it still reads.
    const declared = await verdict(body(`It ${NAMES_NONE}: cleanup.`), unread);
    expect(declared.outcome).toBe("ALLOW");
  });

  test("FG-301: an unreadable --body-file keeps today's behaviour — allowed through as UNMEASURED", async () => {
    const missing = join(scratch, "fg-301-no-such-body.md");
    const v = await adjudicateFiling(
      filingAttempts(`gh issue create --title ${JSON.stringify(TITLE)} --body-file ${missing}`)[0],
      async () => measuredCorpus([]),
      readBodyFile,
      async () => UNRESOLVED_COMMENT_TARGET,
      claimsIn(null),
      IDS,
    );

    expect(existsSync(missing), "the premise: the body file is absent").toBe(false);
    expect(v.outcome).toBe("UNMEASURED");
    expect(v.refusal).toBe("UNMEASURED");
    expect(v.reason).toContain(missing);
  });

  test("FG-302: a body short a section AND naming no criterion hears both in one refusal", async () => {
    const files = headingFor(ISSUE_SECTIONS.find(s => s.id === "files")!);
    const short = requiredSections("everyday-work")
      .filter(s => s.id !== "files")
      .map(s => `${headingFor(s)}\n\nx\n`)
      .join("\n");
    const v = await verdict(body(null, short));

    expect(v.refusal).toBe("MALFORMED");
    expect(v.reason).toContain(files);
    expect(v.reason).toContain(`\`It ${NAMES_NONE}: …\``);
  });

  test("FG-303: the refusal pasted back as a body names no criterion", async () => {
    // An agent re-filing pastes the refusal. Its id form is a placeholder, so
    // the paste cannot attribute the issue to a criterion it never served —
    // read against every id this repository's specs state. It does carry the
    // declaration, which is the answer the board itself accepts.
    const sweep = specCriteriaIn(REPO);
    expect(sweep.reading, "the premise: this repository's specs are readable").toBe("MEASURED");
    const v = await verdict(body(null));

    expect(criteriaNamedBy({ title: "", body: v.reason }, answerableIds(sweep))).toEqual([]);

    // Review of #3061, pinned rather than changed: the pasted refusal reads as
    // "serves none" to the board's predicate, so the gate allows it. Refusing
    // text the board counts answered would make the gate the stricter of two
    // deciders, and #3053 requires the refusal to quote both forms.
    const pasted = await verdict(body(v.reason));
    expect(pasted.outcome).toBe("ALLOW");
    expect(pasted.reason).toContain(`it says "${NAMES_NONE}"`);
  });

  test("FG-304: the gate holds no second opinion about what names a criterion", () => {
    const strip = (s: string) => s.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
    const gate = strip(readFileSync(join(REPO, "lib", "issue-filing-gate.ts"), "utf-8"));
    const mirror = strip(readFileSync(join(REPO, "lib", "board-mirror.ts"), "utf-8"));

    // The gate calls the board's decider, imported from where the board reads it.
    expect(gate).toMatch(/import\s*\{[^}]*\bcriterionAnswer\b[^}]*\}\s*from\s*"\.\/board-mirror"/);
    expect(gate).toMatch(/\bcriterionAnswer\(/);
    // ...and that decider is `criteriaNamedBy` plus `DECLARATION`, the case-insensitive
    // reading of `NAMES_NONE` (SC-2852).
    const answer = mirror.slice(mirror.indexOf("export function criterionAnswer("));
    const answerBody = answer.slice(0, answer.indexOf("\n}\n"));
    expect(answerBody).toMatch(/\bcriteriaNamedBy\(/);
    expect(answerBody).toMatch(/\bDECLARATION\.test\(/);
    expect(mirror).toMatch(/const DECLARATION = new RegExp\(`[^`]*\$\{NAMES_NONE\}[^`]*`, "i"\)/);
    // No copy of either half spelled in the gate.
    expect(gate, "the declaration is interpolated, never retyped").not.toContain(NAMES_NONE);
    expect(gate).not.toMatch(/\boneScMentionPattern\b|\bidBoundedPattern\b/);
  });

  test("FG-305: filingGate reads the checkout's specs, and a filing for another tracker is UNMEASURED", async () => {
    const dir = freshRun();
    mkdirSync(join(dir, "specs"), { recursive: true });
    writeFileSync(join(dir, "specs", "ZQXJ-SPEC.md"), "# probe\n\n- [ ] SC-9001: a probe criterion\n");
    const gate = (c: string) =>
      filingGate(c, { projectRoot: dir, readExisting: async () => measuredCorpus([]), ...noCap });
    const withRepo = (b: string, repo: string) => `${cmd(b)} --repo ${repo}`;

    // The premise: an adjudicator handed no reading does not ask, so the
    // refusal below is filingGate handing it this checkout's.
    const unasked = await adjudicateFiling(filingAttempts(cmd(body(null)))[0], async () => measuredCorpus([]));
    expect(unasked.outcome, "a caller that does not ask skips the stage").toBe("ALLOW");

    const unnamed = await gate(cmd(body(null)));
    expect(unnamed.rows[0].refusal).toBe("MALFORMED");
    expect(unnamed.refusal ?? "").toContain(`It ${NAMES_NONE}: …`);

    const named = await gate(cmd(body("It serves SC-9001: the probe.")));
    expect(named.refusal, "an id THIS checkout's specs state").toBeNull();

    // Another tracker's criteria are stated in ITS specs, not these.
    const other = await gate(withRepo(body(null), "zqxj-owner/elsewhere"));
    expect(other.rows[0].refusal).toBe("UNMEASURED");
    expect(other.refusal).toBeNull();
  });

  test("FG-306: an explicit --repo reads this checkout's criteria only when it IS this checkout's tracker", () => {
    let reads = 0;
    const slug = (s: string | null) => () => (reads++, s);
    const to = (repo: string | null) => ({ repo, directGh: true });

    expect(criteriaForTarget(IDS, slug("acme/widgets"), to(null)), "no --repo: this tracker").toBe(IDS);
    expect(reads, "and the origin is never read for it").toBe(0);
    for (const spelling of ["acme/widgets", "Acme/Widgets", "https://github.com/acme/widgets"]) {
      expect(criteriaForTarget(IDS, slug("acme/widgets"), to(spelling)), spelling).toBe(IDS);
    }
    const other = criteriaForTarget(IDS, slug("acme/widgets"), to("zqxj-owner/elsewhere"));
    expect(other.reading).toBe("UNMEASURED");
    expect(other.reading === "UNMEASURED" && other.why).toContain("zqxj-owner/elsewhere");
    expect(criteriaForTarget(IDS, slug(null), to("acme/widgets")).reading, "an unreadable origin").toBe(
      "UNMEASURED",
    );
  });

  /**
   * Review of #3061, round 2: `repo: null` means "this checkout's own" only
   * for a clause this file can vouch for. A GraphQL createIssue names its
   * tracker by an opaque `repositoryId`, and a clause after `export GH_REPO=…`
   * (or behind a wrapper) reads `directGh: false` — `filingAttempts`. In both
   * the target is unknown, so its criteria are UNMEASURED, in either
   * direction: neither refused against these specs nor passed on them.
   */
  test("FG-309: a filing whose tracker is unknown is read against no checkout's specs", async () => {
    const dir = freshRun();
    mkdirSync(join(dir, "specs"), { recursive: true });
    writeFileSync(join(dir, "specs", "ZQXJ-SPEC.md"), "# probe\n\n- [ ] SC-9001: a probe criterion\n");
    const gate = (c: string) =>
      filingGate(c, { projectRoot: dir, readExisting: async () => measuredCorpus([]), ...noCap });
    const graphql = (b: string) =>
      `gh api graphql -f query='mutation { createIssue(input: {repositoryId: "R_kgDOzqxj", ` +
      `title: "zqxj probe drops a sweep", body: "${b}"}) { issue { number } } }'`;

    const premise = filingAttempts(graphql("x"))[0];
    expect([premise.repo, premise.directGh], "the premise: GraphQL reads as repo null, direct").toEqual([null, true]);

    // The criterion reading is UNMEASURED for each: the specs are not read for an
    // unknown target, in either direction.
    const ambientAttempt = filingAttempts(`export GH_REPO=zqxj-owner/elsewhere && ${cmd(body(null))}`).at(-1)!;
    for (const attempt of [premise, ambientAttempt]) {
      expect(criteriaForTarget(IDS, () => null, attempt).reading, "no specs are read for an unknown target").toBe("UNMEASURED");
    }

    // Since #3449 the GATE refuses what it cannot count against a repository:
    // UNMEASURED_CAP, not a pass on this checkout's specs and not a charge to
    // this checkout's origin. The reviewer's fixture: another tracker's real criterion.
    const foreign = await gate(graphql("It serves SC-2813: the routes."));
    expect(foreign.rows[0].refusal).toBe("UNMEASURED_CAP");
    // The reverse: an id these specs DO state proves nothing about the target's.
    const local = await gate(graphql("It serves SC-9001: the probe."));
    expect(local.rows[0].refusal).toBe("UNMEASURED_CAP");

    // A sibling clause that exports GH_REPO retargets the create after it.
    const ambient = await gate(`export GH_REPO=zqxj-owner/elsewhere && ${cmd(body(null))}`);
    expect(ambient.rows[0].refusal).toBe("UNMEASURED_CAP");
    // CONTROL: the same create with no export is this checkout's, and refused.
    expect((await gate(cmd(body(null)))).rows[0].refusal).toBe("MALFORMED");
  });

  /**
   * Review of #3061: the two UNMEASURED arms that ALLOW before this stage —
   * no symptom key, and an unreadable tracker — skipped it. The criterion
   * question needs no tracker and no key, so neither excuses it (the cap's
   * argument in `filingGate`), and the refusal is a one-line edit to the
   * COMMAND, the `--repo` arm's argument for refusing. The body-file arm is
   * the third and stays UNMEASURED (#3053; FG-301).
   */
  test("FG-307: a filing with no symptom key is still asked the criterion question", async () => {
    const plain = (line: string | null) =>
      `gh issue create --title "The build is too slow on CI" --body ${shellQuoted(
        ["The build takes too long and nobody knows why. Claim 4.", `${EXEMPTION_PREFIX} out-of-pr-diff`,
          ...(line === null ? [] : [line]), FORM_SECTIONS].join("\n\n"),
      )}`;
    const run = (c: string) =>
      adjudicateFiling(filingAttempts(c)[0], async () => measuredCorpus([]), readBodyFile,
        async () => UNRESOLVED_COMMENT_TARGET, claimsIn(null), IDS);

    expect(symptomKeys(filingFinding(filingAttempts(plain(null))[0], readBodyFile).finding), "the premise").toEqual([]);
    const v = await run(plain(null));
    expect(v.outcome).toBe("REFUSE");
    expect(v.refusal).toBe("MALFORMED");
    expect(v.reason, "and the unread dedupe is still said").toContain("nothing to deduplicate it on");

    // CONTROL: answered, it is the UNMEASURED it was before #3053.
    const answered = await run(plain(`It ${NAMES_NONE}: cleanup.`));
    expect(answered.outcome).toBe("UNMEASURED");
    expect(answered.refusal).toBe("UNMEASURED");
  });

  test("FG-308: an unreadable tracker does not excuse a filing that names no criterion", async () => {
    const why = "zqxj: the open-issue set could not be read";
    const run = (b: string) =>
      adjudicateFiling(filingAttempts(cmd(b))[0], async () => unmeasuredCorpus(why), readBodyFile,
        async () => UNRESOLVED_COMMENT_TARGET, claimsIn(null), IDS);

    const v = await run(body(null));
    expect(v.outcome).toBe("REFUSE");
    expect(v.refusal).toBe("MALFORMED");
    expect(v.reason, "the tracker's own reason is still said").toContain(why);

    // CONTROL: answered, the unreadable tracker stays UNMEASURED with its own reason.
    const answered = await run(body(`It ${NAMES_NONE}: cleanup.`));
    expect(answered.outcome).toBe("UNMEASURED");
    expect(answered.reason).toBe(why);
  });

  /**
   * #4573: a release issue (RELEASING.md step 0) serves no criterion, and its
   * final PR may not close an issue whose body names an unticked one
   * (`releaseCarriers`). Its only remedy was a body edit the payload guard
   * refuses on a phase-milestone issue, so the filing gate refuses the id up
   * front. #4534 was a "Release X.Y.Z: …" naming an id beside another issue's number.
   */
  describe("FG-4573: a release issue names no criterion id", () => {
    const RELEASE_IDS: CriterionReading = { reading: "MEASURED", ids: ["SC-2813", "CRC-B5"] };
    const run = (title: string, b: string) =>
      adjudicateFiling(
        filingAttempts(`gh issue create --title ${JSON.stringify(title)} --body ${shellQuoted(b)}`)[0],
        async () => measuredCorpus([]),
        readBodyFile,
        async () => UNRESOLVED_COMMENT_TARGET,
        claimsIn(null),
        RELEASE_IDS,
      );
    const RELEASE_TITLE = "Release 0.8.1: carries the zqxjCriterionProbe fixes since 0.8.0";

    test("FG-4573a: a release body naming SC-2813 outside another issue's number is REFUSED, quoting the line it wants", async () => {
      // #4902: named means a fixed form, here a `Serves` line.
      const v = await run(RELEASE_TITLE, body("Claim 2. This release ships one thing and nothing else.\nServes SC-2813."));

      expect(v.outcome).toBe("REFUSE");
      expect(v.refusal).toBe("MALFORMED");
      expect(v.reason).toContain("SC-2813");
      expect(v.reason).toContain("This serves no criterion: a release.");
      expect(v.reason).toContain("RELEASING.md step 0");
    });

    test("FG-4573b CONTROL: the same release title saying it serves no criterion, naming no id, is ALLOWED", async () => {
      const v = await run(RELEASE_TITLE, body("This serves no criterion: a release."));

      expect(v.outcome).toBe("ALLOW");
      expect(v.refusal).toBeNull();
    });

    test("FG-4573d (#4631): an id written only after another issue's number is that issue's, so the release is ALLOWED once it says it serves none", async () => {
      const v = await run(RELEASE_TITLE, body("This serves no criterion: a release.\nCarries #4080 (SC-2813) and #4081: CRC-B5."));

      expect(v.outcome).toBe("ALLOW");
      expect(v.refusal).toBeNull();
    });

    test("FG-4573c CONTROL: a title that is not a release naming SC-2813 is read as before", async () => {
      const v = await run(TITLE, body("It serves SC-2813: the routes."));

      expect(v.outcome).toBe("ALLOW");
      expect(v.refusal).toBeNull();
    });
  });
});

/**
 * FG-225..FG-231 — #1743: two issues editing one file, with something saying so.
 *
 * #1741 made every filing name its files. This is the first thing that READS
 * them. Measured over the 20 milestone-less open issues on 2026-11-03: 16
 * declare at least one file, 10 pairs overlap, and four — #1407, #1425, #1585,
 * #1355 — all rewrite `lib/bash-write-guard.ts`. Hand four agents the
 * unblocked, unassigned set and four of them collide.
 *
 * **These rows are at the GATE and not only in
 * `test/issue-file-overlap.test.ts`.** That file can prove the clustering is
 * right about a corpus it builds itself; only this one can prove the gate
 * hands it the body that arrived on `--body` and the corpus the tracker
 * returned. The issue names that explicitly: *a mutation that stops reading
 * `--body` must turn it red*, and FG-225 is where that lands.
 *
 * **Every row asserts a NOTE and no row asserts a refusal.** A conflict is not
 * a dependency: 20 of the 23 milestone-less issues are genuinely unblocked,
 * and a gate that refused here would argue with every second issue about a
 * busy file and would be deciding whether THIS filing may exist out of a
 * reading about OTHER ones.
 */
describe("FG-225..FG-231: a filing is told when an open issue names the same file", () => {
  const CONTESTED = "lib/bash-write-guard.ts";

  /** A body declaring `paths`, otherwise exactly what every ALLOW fixture says. */
  const bodyNaming = (paths: readonly string[]) =>
    [
      "`zqxjOverlapProbe` in lib/zqxj-overlap.ts drops 17 of 41 commands. Claim 7.",
      `${EXEMPTION_PREFIX} out-of-pr-diff`,
      ...requiredSections("everyday-work").map(s =>
        s.id === "files"
          ? `${headingFor(s)}\n\n${paths.map(p => `- \`${p}\``).join("\n")}\n`
          : `${headingFor(s)}\n\nx\n`,
      ),
    ].join("\n\n");

  const filingNaming = (paths: readonly string[]) =>
    'gh issue create --title "zqxjOverlapProbe drops a sweep it started" ' +
    `--body ${shellQuoted(bodyNaming(paths))}`;

  /** An open issue on the tracker, declaring the files it names. */
  const openIssue = (id: number, paths: readonly string[]) => ({
    id: String(id),
    title: `an open issue about ${paths[0]}`,
    // Each one a DIFFERENT symptom, or the dedupe refuses the filing as a
    // DUPLICATE and the row goes green having measured a stage that runs
    // before this one.
    body: `\`probe${id}\` in lib/probe-${id}.ts drops ${id} of 41 commands.\n\n${headingFor(
      ISSUE_SECTIONS.find(s => s.id === "files")!,
    )}\n\n${paths.map(p => `- \`${p}\``).join("\n")}\n`,
  });

  const gateWith = async (cmd: string, corpus: ReturnType<typeof openIssue>[]) =>
    filingGate(cmd, {
      projectRoot: freshRun(),
      readExisting: async () => measuredCorpus(corpus),
      readLedger: () => [],
    });

  test("FG-225: an open issue naming the same file is NAMED in the note", async () => {
    const r = await gateWith(filingNaming([CONTESTED]), [openIssue(1407, [CONTESTED])]);

    expect(r.refusal, "a conflict is not a refusal").toBeNull();
    expect(r.note ?? "").toContain("#1407");
    expect(r.note ?? "", "and the file, so the reader can tell WHY").toContain(CONTESTED);
  });

  test("FG-226 CONTROL: the SAME filing against the SAME corpus, different file, is SILENT", async () => {
    const r = await gateWith(filingNaming(["lib/nobody-else.ts"]), [openIssue(1407, [CONTESTED])]);

    // One axis. Without this row FG-225 is satisfied by a gate that appends
    // the note to every filing, which is also what a reader that ignores
    // `--body` and always returns the whole corpus does.
    expect(r.refusal).toBeNull();
    expect(r.note ?? "").not.toContain("#1407");
  });

  test("FG-227: the note names the command, so it is actionable", async () => {
    const r = await gateWith(filingNaming([CONTESTED]), [openIssue(1407, [CONTESTED])]);

    // `.claude/rules/config-access.md`, about UNMEASURED and true of every
    // channel this gate writes to: a warning that does not say what to type
    // is a warning nobody can act on.
    expect(r.note ?? "").toContain("--add-blocked-by 1407");
  });

  test("FG-228: the #1407/#1425/#1585/#1355 cluster — all three others are named", async () => {
    // The fixture the issue names, arriving the way production delivers it:
    // one body on `--body`, three bodies out of the tracker.
    const r = await gateWith(filingNaming([CONTESTED]), [
      openIssue(1407, [CONTESTED]),
      openIssue(1425, [CONTESTED, "lib/issue-create-override.ts"]),
      openIssue(1585, [CONTESTED]),
      openIssue(1355, [CONTESTED, "test/bash-write-guard.test.ts"]),
      openIssue(1600, ["lib/somewhere-else.ts"]),
    ]);

    for (const id of [1407, 1425, 1585, 1355]) expect(r.note ?? "").toContain(`#${id}`);
    expect(r.note ?? "", "and not the one sharing nothing with anybody").not.toContain("#1600");
  });

  test("FG-229: a file reached only THROUGH another issue is not attributed", async () => {
    // The review finding this PR went a round on, at the gate. #100 and the
    // filing share nothing; only #200 declares both. The first version
    // unioned all three and offered `--add-blocked-by 100` for a file the
    // filer never wrote.
    const r = await gateWith(filingNaming(["lib/zqxj-b.ts"]), [
      openIssue(100, ["lib/zqxj-a.ts"]),
      openIssue(200, ["lib/zqxj-a.ts", "lib/zqxj-b.ts"]),
    ]);

    expect(r.note ?? "").toContain("#200");
    expect(r.note ?? "", "#100 declares no file this filing declares").not.toContain("#100");
    expect(r.note ?? "").not.toContain("--add-blocked-by 100");
    // And no `#NaN`: the corpus also carries in-command siblings keyed by
    // position and the `new` marker, and `Number("new")` is `NaN`.
    expect(r.note ?? "").not.toContain("NaN");
  });

  test("FG-230: an UNMEASURED corpus produces NO overlap note", async () => {
    const r = await filingGate(filingNaming([CONTESTED]), {
      projectRoot: freshRun(),
      readExisting: async () => unmeasuredCorpus("the tracker could not be read"),
      readLedger: () => [],
    });

    // A warning derived from a tracker nobody could read is a reading
    // presented as a fact. The UNMEASURED is already said out loud; saying
    // "and nothing overlaps" in the same breath is the silent default.
    expect(r.note ?? "", "the UNMEASURED is still said").toContain("UNMEASURED");
    expect(r.note ?? "").not.toContain("--add-blocked-by");
  });

  test("FG-231: a REFUSED filing gets no overlap note", async () => {
    // The clause never reaches the tracker, so an ordering suggestion for it
    // is advice about work that is not happening. `cleared` is the gate's own
    // word for this and it is READ here rather than restated.
    const undeclared = filingNaming([CONTESTED]).replace(`${EXEMPTION_PREFIX} out-of-pr-diff`, "");
    const r = await gateWith(undeclared, [openIssue(1407, [CONTESTED])]);

    expect(r.refusal, "the premise: something else refused it").not.toBeNull();
    expect(r.note ?? "").not.toContain("--add-blocked-by");
  });
});

/**
 * #3251 — the overlap note reads an open issue's files the way work-status
 * does: the body's, or else the newest trusted marked comment's. An issue
 * `criterion-successor` filed with "Not named yet" names its files only there,
 * so a note built from bodies alone said nothing about it.
 */
describe("FG-310..FG-313: the overlap note reads a trusted marked comment too", () => {
  const CONTESTED = "lib/cli-commands.ts";
  const FILES_HEADING = headingFor(ISSUE_SECTIONS.find(s => s.id === "files")!);
  const FILE_MARKER = "<!-- rungate:files -->";

  const bodyNaming = (paths: readonly string[]) =>
    [
      "`zqxjOverlapProbe` in lib/zqxj-overlap.ts drops 17 of 41 commands. Claim 7.",
      `${EXEMPTION_PREFIX} out-of-pr-diff`,
      ...requiredSections("everyday-work").map(s =>
        s.id === "files"
          ? `${headingFor(s)}\n\n${paths.map(p => `- \`${p}\``).join("\n")}\n`
          : `${headingFor(s)}\n\nx\n`,
      ),
    ].join("\n\n");
  const filing =
    'gh issue create --title "zqxjOverlapProbe drops a sweep it started" ' +
    `--body ${shellQuoted(bodyNaming([CONTESTED]))}`;

  /** An open issue that names no file in its body — the shape criterion-successor files. */
  const silentIssue = (id: number) => ({
    id: String(id),
    title: `an open issue ${id} that names its files elsewhere`,
    body: `\`probe${id}\` in lib/probe-${id}.ts drops ${id} of 41 commands.\n\n${FILES_HEADING}\n\nNot named yet — name the files before starting.\n`,
  });
  const marked = (association: string, login = "someone") => ({
    body: `Named by the lane.\n\n${FILE_MARKER}\n- \`${CONTESTED}\`\n`,
    author_association: association,
    user: { login, type: "User" },
    created_at: "2026-01-01T00:00:00Z",
  });

  const gateReading = async (
    corpus: ReturnType<typeof silentIssue>[],
    counts: Record<string, number> | undefined,
    read: (n: number) => Promise<Record<string, any>[]>,
    cmd = filing,
  ) =>
    filingGate(cmd, {
      projectRoot: freshRun(),
      readExisting: async () => measuredCorpus(corpus, [], counts, counts !== undefined),
      readIssueComments: async (_root, _repo, n) => read(n),
      readLedger: () => [],
    });

  test("FG-310: an open issue whose files are named only in a trusted marked comment is NAMED in the note", async () => {
    const r = await gateReading([silentIssue(1500)], { "1500": 1 }, async () => [marked("OWNER")]);

    expect(r.refusal, "a conflict is not a refusal").toBeNull();
    expect(r.note ?? "").toContain("#1500");
    expect(r.note ?? "").toContain(CONTESTED);
  });

  test("FG-311 CONTROL: the same marker from an untrusted author produces no overlap, and the note says it was ignored", async () => {
    const r = await gateReading([silentIssue(1500)], { "1500": 1 }, async () => [marked("NONE", "drive-by")]);

    expect(r.note ?? "").not.toContain("--add-blocked-by 1500");
    expect(r.note ?? "").toContain(`ignored a ${FILE_MARKER} comment by drive-by (NONE)`);
  });

  test("FG-312: comments are read only for an issue whose body names no file and which has comments", async () => {
    const named = {
      ...silentIssue(1501),
      body: `\`probe1501\` in lib/probe-1501.ts drops 1501 of 41 commands.\n\n${FILES_HEADING}\n\n- \`lib/elsewhere.ts\`\n`,
    };
    const asked: number[] = [];
    await gateReading([silentIssue(1500), silentIssue(1502), named], { "1500": 2, "1502": 0, "1501": 4 }, async n => {
      asked.push(n);
      return [];
    });

    expect(asked, "1502 has no comments and 1501 names a file in its body").toEqual([1500]);
  });

  test("FG-313: a comment read that fails is said, and the issue is read from its body alone", async () => {
    const r = await gateReading([silentIssue(1500)], { "1500": 1 }, async () => {
      throw new Error("rate limited");
    });

    expect(r.refusal).toBeNull();
    expect(r.note ?? "").toContain("#1500");
    expect(r.note ?? "").toContain("UNMEASURED");
    expect(r.note ?? "").not.toContain("--add-blocked-by 1500");
  });

  test("FG-313 CONTROL: a corpus with no comment counts is not GitHub's, so no comment is read for its numbers", async () => {
    const reads: number[] = [];
    const r = await gateReading([silentIssue(1500)], undefined, async n => {
      reads.push(n);
      return [marked("OWNER")];
    });

    expect(reads, "a number from another tracker must not be looked up on GitHub").toEqual([]);
    expect(r.note ?? "", "and the skipped read is said").toContain("this corpus is not GitHub's");
    expect(r.note ?? "").not.toContain("--add-blocked-by 1500");
  });

  test("FG-313: a GitHub corpus where no row carried a count still reads the silent issue's comments", async () => {
    const r = await gateReading([silentIssue(1500)], {}, async () => [marked("OWNER")]);

    expect(r.note ?? "").toContain("#1500");
    expect(r.note ?? "").toContain(CONTESTED);
  });
});

/**
 * #1833 — a filing resolves from where the COMMAND ran, not from the session.
 *
 * An issue is a repository object. GitHub never sees the filer's branch, so
 * no part of a filing's outcome may depend on which checkout the session
 * happened to be launched in. The gate handed every stage `process.cwd()`;
 * measured 2026-11-06, one `gh issue create` run in `rg-wt-1675` was
 * attributed to `rg-wt-threads2`, named a branch the command never touched,
 * and called a 735-byte `--body-file` unreadable because it looked for it in
 * the other checkout.
 *
 * **Every case here sets the session directory to a DIFFERENT checkout from
 * the one the command runs in.** That is the whole design: if the two are
 * ever read from one source again, these rows cannot stay green — there is
 * no value a single source could return that satisfies both the case and its
 * control.
 *
 * The controls are not approximations of the old code. `filingDirectory`
 * returns the fallback for a command with no `cd`, so a control row computes
 * `root === sessionDir`, which is byte-for-byte what the pre-fix line
 * produced for every input. `FG-245` asserts that equivalence rather than
 * leaving it as a claim in this comment.
 */
describe("#1833: the filing's directory comes from the command", () => {
  const AT = "2026-11-06T18:00:00.000Z";
  /** Where the command runs. */
  let fromDir: string;
  /** What the caller passes as `projectRoot` — the session's launch directory. */
  let sessionDir: string;

  beforeAll(() => {
    fromDir = join(scratch, "filed-from");
    sessionDir = join(scratch, "session-elsewhere");
    for (const dir of [fromDir, sessionDir]) {
      mkdirSync(dir, { recursive: true });
      checkoutAt(dir);
    }
    expect(runOf(fromDir), "two checkouts, or every row below is vacuous").not.toBe(
      runOf(sessionDir),
    );
  });

  /** The novel filing, optionally wrapped in a subshell `cd`. */
  const filedFrom = (dir: string | null, filing: string = NOVEL_FILING) =>
    dir === null ? filing : `(cd ${dir} && ${filing})`;

  const gateFrom = (cmd: string) =>
    filingGate(cmd, {
      projectRoot: sessionDir,
      now: AT,
      readExisting: async () => measuredCorpus([]),
      readTarget: async () => UNRESOLVED_COMMENT_TARGET,
      ...noCap,
    });

  test("FG-240: the run is the checkout the command ran in", async () => {
    const r = await gateFrom(filedFrom(fromDir));
    expect(r.rows, "one clause, one row").toHaveLength(1);
    expect(r.rows[0].run).toBe(runOf(fromDir));
  });

  test("FG-241 CONTROL: with no `cd`, the run is the session's checkout", async () => {
    // The only axis that moves between this row and FG-240 is whether the
    // command names a directory. Both are run with the SAME `projectRoot`,
    // so neither row can be satisfied by reading one of them twice.
    const r = await gateFrom(filedFrom(null));
    expect(r.rows[0].run).toBe(runOf(sessionDir));
    expect(r.rows[0].run, "and that is not the other checkout").not.toBe(runOf(fromDir));
  });

  test("FG-242: a relative `--body-file` resolves against the command's directory", async () => {
    // The same relative NAME in both checkouts would let a case pass by
    // reading the wrong one, so it exists in exactly one of them — and the
    // observable is positive: only a body that WAS read declares an
    // exemption and names a claim, and only that combination is allowed.
    const name = "finding-240.md";
    writeFileSync(join(fromDir, name), NOVEL_BODY);
    const cmd = filedFrom(
      fromDir,
      `gh issue create --title "pullRequestCache is never invalidated" --body-file ${name}`,
    );
    const r = await gateFrom(cmd);
    expect(r.rows[0].refusal, "the body was read, so the filing stands on its own merits").toBeNull();
    expect(r.refusal ?? "", "and nothing said it could not be read").not.toContain(
      "could not be read",
    );
  });

  test("FG-243 CONTROL: the same name in the SESSION's checkout is not read", async () => {
    // Identical bytes, identical relative name, one directory over. If the
    // gate still resolved from the session this row would be green for the
    // same reason FG-242 is, and the pair would be measuring nothing.
    const name = "finding-241.md";
    writeFileSync(join(sessionDir, name), NOVEL_BODY);
    const cmd = filedFrom(
      fromDir,
      `gh issue create --title "pullRequestCache is never invalidated" --body-file ${name}`,
    );
    const r = await gateFrom(cmd);
    expect(r.rows[0].refusal, "absent from the directory the command ran in").toBe("UNMEASURED");
    expect(r.note ?? "", "and the note names the file it could not open").toContain(
      `the body file \`${name}\` could not be read`,
    );
  });

  test("FG-244: a `cd` the shell would undo does not move the filing", async () => {
    // `(cd X && …) && gh issue create` runs the filing where it started.
    // Parenthesis-aware, because the shell is — and because the alternative
    // is a parser that attributes a filing to a directory it never saw.
    const r = await gateFrom(`(cd ${fromDir} && echo planted) && ${NOVEL_FILING}`);
    expect(r.rows[0].run).toBe(runOf(sessionDir));
  });

  test("FG-246: a filing inside a `-c` or `eval` wrapper is attributed to its own `cd`", async () => {
    // Round 1 of #1835, and correct. `clauses()` descends into a `-c`
    // argument, so `createsIssue` sees this filing and the gate proceeds —
    // while a reader of the TOP-LEVEL token stream alone sees `bash`, `-c`
    // and one quoted blob, finds no filing, and hands back the session.
    // That is #1833 exactly, reached through a wrapper instead of a bare
    // command, so the two readers have to agree about which commands exist.
    const inner = `cd ${fromDir} && ${NOVEL_FILING}`;
    const r = await gateFrom(`bash -c ${shellQuoted(inner)}`);
    expect(r.rows, "the wrapper's argument is a filing, as `clauses` reads it").toHaveLength(1);
    expect(r.rows[0].run).toBe(runOf(fromDir));
  });

  test("FG-247: a wrapper's `cd` does not outlive the wrapper", async () => {
    // The other half of FG-246, and the reason the recursion keeps only
    // `found`: `bash -c "cd X && echo"` leaves the parent where it was.
    const r = await gateFrom(`bash -c ${shellQuoted(`cd ${fromDir} && echo`)} && ${NOVEL_FILING}`);
    expect(r.rows[0].run).toBe(runOf(sessionDir));
  });

  test("FG-248: a backtick closes the scope it opened", async () => {
    // Round 1 of #1835, and correct. Backticks do not nest, so the second
    // one POPS what the first pushed. Treating both as openers leaked a
    // command substitution's `cd` into everything after it — bash runs the
    // substitution in a subshell and the parent never moves.
    const r = await gateFrom(
      `echo \`cd ${fromDir} && git rev-parse HEAD\` && ${NOVEL_FILING}`,
    );
    expect(r.rows[0].run).toBe(runOf(sessionDir));
  });

  test("FG-249: a filing INSIDE a backtick runs where the backtick put it", async () => {
    // The control for FG-248 — the pop must not also discard a directory a
    // filing genuinely ran in. Same two tokens, the filing on the other side
    // of the closing backtick.
    const r = await gateFrom(`echo \`cd ${fromDir} && ${NOVEL_FILING}\``);
    expect(r.rows[0].run).toBe(runOf(fromDir));
  });

  test("FG-250: `$(…)` pops through the same stack", async () => {
    // No special case: `tokenize` already emits `$` and `(` separately, so a
    // command substitution is a balanced pair. Asserted rather than assumed,
    // because the alternative — an unmatched `)` — pops the ENCLOSING
    // subshell's entry and strands the directory after it.
    const r = await gateFrom(
      `(cd ${fromDir} && echo $(cd ${sessionDir} && pwd) && ${NOVEL_FILING})`,
    );
    expect(r.rows[0].run).toBe(runOf(fromDir));
  });

  test("FG-245: a control row computes exactly what the pre-fix line computed", async () => {
    // The pre-fix line was `const root = options.projectRoot` — one value,
    // every input. This asserts the controls above reproduce it rather than
    // approximate it, so "the mutant would redden these" is a reading and
    // not a sentence.
    expect(filingDirectory(filedFrom(null), sessionDir)).toBe(sessionDir);
    expect(filingDirectory(`(cd ${fromDir} && echo planted) && ${NOVEL_FILING}`, sessionDir)).toBe(
      sessionDir,
    );
    expect(
      filingDirectory(filedFrom(fromDir), sessionDir),
      "and the measured rows do not",
    ).toBe(fromDir);
  });
});

/**
 * Covers SC-2735 (SPEC-TO-BOARD-PIPELINE-SPEC.md): the filing-override label
 * is read from project config, and no constant in library code decides it.
 *
 * Breaking it: restore `attempt.labels.includes("arbiter-override")` in
 * `filingGate` and the first case goes red — the fixture's configured name
 * stops waiving anything — while the unconfigured tree starts honouring the
 * old token in the third.
 */
describe("SC-2735: the filing-override label comes from the filing tree's config", () => {
  // FG-88's declared, claimless filing: refused NO_CLAIM, which a label waives.
  const declaredClaimless = () =>
    `gh issue create --title "pullRequestCache is never invalidated" --body ${shellQuoted(
      `\`pullRequestCache\` in lib/pr-cache.ts holds 72 entries for 36 hours. ${DECLARED}`,
    )}`;
  let treeSeq = 0;
  const tree = (label: string | null): string => {
    const dir = join(scratch, `sc2735-${treeSeq++}`);
    mkdirSync(join(dir, ".claude", "rungate"), { recursive: true });
    if (label !== null) {
      writeFileSync(
        join(dir, ".claude", "rungate", "config.json"),
        JSON.stringify({ project: "x", board: { filingOverrideLabel: label } }),
      );
    }
    return dir;
  };
  const file = (dir: string, label: string) =>
    filingGate(`${declaredClaimless()} --label ${label}`, {
      projectRoot: dir,
      readExisting: async () => measuredCorpus([]),
      ...noCap,
    });

  test("the configured name waives a waivable refusal", async () => {
    const r = await file(tree(FILING_OVERRIDE_LABEL), FILING_OVERRIDE_LABEL);
    expect(r.rows[0].refusal, "the premise: the filing is refused without a waiver").toBe("NO_CLAIM");
    expect(r.rows[0].overridden, "the configured label did not waive it").toBe(true);
    expect(r.refusal).toBeNull();
  });

  test("a label the tree did not configure waives nothing", async () => {
    // One variable apart from the case above: the same filing and label, a
    // tree that names a DIFFERENT waiver.
    const r = await file(tree("some-other-label"), FILING_OVERRIDE_LABEL);
    expect(r.rows[0].overridden, "a label the config never named waived a refusal").toBe(false);
    expect(r.refusal).not.toBeNull();
  });

  test("a tree with no config has no waiver, and the refusal says why", async () => {
    // The old token, in a tree that declares nothing. A built-in default
    // would let this through in every unscaffolded repository.
    for (const label of [FILING_OVERRIDE_LABEL, "arbiter-override"]) {
      const r = await file(tree(null), label);
      expect(r.rows[0].overridden, `${label} waived a refusal in an unconfigured tree`).toBe(false);
      expect(r.refusal, "an unconfigured tree let a refused filing through").not.toBeNull();
      expect(r.refusal!, "the refusal does not say what to configure").toContain(
        "board.filingOverrideLabel",
      );
    }
  });

  test("an unreadable read is no waiver, never a throw out of the hook", () => {
    expect(filingOverrideLabelFor(() => null)).toBeNull();
    expect(filingOverrideLabelFor(() => "x")).toBe("x");
    expect(
      filingOverrideLabelFor(() => {
        throw new SyntaxError("Unexpected token");
      }),
      "a malformed config must not become a waiver or a crash",
    ).toBeNull();
  });
});

/**
 * Covers SC-2763 (SPEC-TO-BOARD-PIPELINE-SPEC.md): while the repository has
 * closed at least as many issues as it opened over the trailing 24 hours,
 * every run's filing cap is the ceiling of 36; when opening outruns closing,
 * or the count cannot be read, the cap is the ship-mode cap it is today.
 *
 * ADR-016, option A, H = 36 (Jason, 2026-11-13). The cap exists for rule 7's
 * warning — opened faster than closed diverges however fast the work goes —
 * and it measured every `gh issue create` instead. On the day the ADR was
 * written the repository opened 30 and closed 28, a backlog that was not
 * diverging, and the cap still refused work Jason had agreed.
 *
 * Every row below holds the FILING fixed — same title, same body, same
 * corpus, no plan — and varies the net-growth reading, the ship mode, the
 * queue label or the spent allowance. The reading is injected: nothing here
 * reaches GitHub, and FG-275..FG-277 drive the default reader with a client
 * that lives in memory.
 *
 * #2343 / SC-2785 (ADR-020 Decision 4, Jason 2026-11-17): in direct-ship
 * mode the cap is the ceiling WHATEVER the count says. Harness mode keeps its
 * ship-mode cap. The count is still read, and the refusal still prints it.
 *
 * Proved able to fail, by hand, each mutation reverted after the run:
 * - the direct arm falling back to `allowance.cap` when opened > closed:
 *   FG-268, FG-269, FG-274 red;
 * - the UNMEASURED arm returning `allowance.cap`: FG-271, FG-274 red;
 * - the `allowance.direct` check dropped, so harness mode earns the ceiling:
 *   FG-272, FG-273, FG-274 red;
 * - pull requests counted, or every close counted: FG-275 red;
 * - the walk stopped after page one: FG-276 red;
 * - the reservation stage reading `allowance.cap`: FG-266, FG-267, FG-270,
 *   FG-278 red;
 * - the pre-read's refusal passed `null` for the basis: FG-266, FG-268,
 *   FG-271 red.
 */
describe("FG-266..FG-278: the filing cap in direct-ship mode is the ceiling whatever the day's growth (SC-2763, SC-2785)", () => {
  const at = "2026-11-13T18:00:00.000Z";
  const nowMs = Date.parse(at);
  const TITLE = "zqxjNetGrowth leaves a filing unrecorded";
  /** Not this repository's `"engine"`, for the reason FG-251's fixture gives. */
  const QUEUE_LABEL = "ng-work-queue";
  const DIRECT_SHIP = { mode: "direct", since: "2026-10-19", reason: "stabilising" };

  let direct: string;
  let harness: string;
  let override: string;

  const tree = (name: string, config: Record<string, unknown>): string => {
    const root = join(scratch, `net-growth-${name}`);
    mkdirSync(join(root, ".claude", "rungate"), { recursive: true });
    writeFileSync(join(root, ".claude", "rungate", "config.json"), JSON.stringify({ project: "x", ...config }));
    // Committed, because the cap is read from origin/main (#1964).
    commitConfigTree(root);
    return root;
  };

  beforeAll(() => {
    direct = tree("direct", { ship: DIRECT_SHIP, board: { queueLabel: QUEUE_LABEL } });
    harness = tree("harness", { board: { queueLabel: QUEUE_LABEL } });
    override = tree("override", { ship: DIRECT_SHIP, board: { filingsPerRun: 5 } });
  });

  const filing = (labelFlag = "") =>
    `gh issue create --title "${TITLE}" ${labelFlag} ` +
    `--body "lib/issue-filing-gate.ts drops 3 of 41 rows over 900 runs. Claim 7. ${DECLARED}"`;
  const queued = () => filing(`--label ${QUEUE_LABEL}`);

  /** `n` intents already spent in `root`'s run, inside the window. */
  // The run id once per tree, not once per row: these trees are git checkouts
  // now (#1964 commits their config), and `runIdFor` shells out to git there.
  const runOf = new Map<string, string>();
  const runFor = (root: string): string => {
    if (!runOf.has(root)) runOf.set(root, runIdFor(root).run!);
    return runOf.get(root)!;
  };
  const spent = (root: string, n: number): FilingLedgerRow[] =>
    Array.from({ length: n }, (_, i) => ({
      at,
      key: `ng.${i}/${at}/0${INTENT_KEY_SUFFIX}`,
      id: "new",
      title: `already filed by this run ${i}`,
      symptomHash: "h",
      category: "correctness" as const,
      severity: null,
      disposition: "ISSUE" as const,
      refusal: null,
      emitted: false,
      withheldBy: INTENT_PENDING,
      jury: null,
      duplicateOf: [],
      overridden: false,
      refiledAfter: null,
      exemption: "out-of-pr-diff" as const,
      intent: true,
      run: runFor(root),
    }));

  const measured = (opened: number, closed: number) => async (): Promise<NetGrowthReading> => ({
    reading: "MEASURED",
    opened,
    closed,
  });
  const SHRINKING = measured(28, 30);
  const GROWING = measured(31, 30);

  const gate = (
    root: string,
    cmd: string,
    already: number,
    readGrowth: (projectRoot: string, now: number) => Promise<NetGrowthReading>,
  ) =>
    filingGate(cmd, {
      projectRoot: root,
      now: at,
      readExisting: async () => measuredCorpus([]),
      readLedger: () => spent(root, already),
      appendLedger: () => true,
      readTarget: async () => ({ reading: "NO_PR", branch: "b" }) as never,
      readPlan: { list: () => [] as string[], show: () => null },
      readGrowth,
    });

  test("FG-266: closing outpaces opening — the cap is the ceiling of 36", async () => {
    const admitted = await gate(direct, filing(), NET_GROWTH_CEILING - 1, SHRINKING);
    expect(admitted.rows[0].refusal, "the last slot under the ceiling must be usable").toBeNull();

    const refused = await gate(direct, filing(), NET_GROWTH_CEILING, SHRINKING);
    expect(refused.rows[0].refusal, "the ceiling is finite").toBe("OVER_CAP");
    expect(refused.refusal ?? "", "the refusal names the ceiling it was judged against").toContain(
      `cap is ${NET_GROWTH_CEILING}`,
    );
    // The refusal SAYS which case applied, with the two numbers.
    expect(refused.refusal ?? "").toContain("opened 28");
    expect(refused.refusal ?? "").toContain("closed 30");
    expect(refused.refusal ?? "").toContain(`the cap is the ceiling of ${NET_GROWTH_CEILING} whatever the day's growth`);
    // And so does the ledger row, on the admitted row as much as the refused one.
    for (const row of [admitted.rows[0], refused.rows[0]]) {
      expect(row.netGrowth, "the row does not record what set its cap").toEqual({
        reading: "MEASURED",
        opened: 28,
        closed: 30,
        ceiling: true,
      });
    }
  });

  test("FG-267: opened equal to closed is the ceiling — 'at least as many' includes equal", async () => {
    const r = await gate(direct, filing(), NET_GROWTH_CEILING - 1, measured(30, 30));
    expect(r.rows[0].refusal, "a backlog holding level is not diverging").toBeNull();
    expect(r.rows[0].netGrowth).toMatchObject({ ceiling: true });
  });

  test("FG-268: SC-2785: opening outruns closing — the cap is STILL the ceiling, and the counts are printed", async () => {
    // The old fallback: a growing backlog refused the 13th filing.
    const past = await gate(direct, filing(), FILINGS_PER_RUN_DIRECT, GROWING);
    expect(past.rows[0].refusal, "a growing backlog fell back to the ship-mode cap").toBeNull();
    const refused = await gate(direct, filing(), NET_GROWTH_CEILING, GROWING);
    expect(refused.rows[0].refusal, "the ceiling is still finite").toBe("OVER_CAP");
    expect(refused.refusal ?? "").toContain(`cap is ${NET_GROWTH_CEILING}`);
    expect(refused.refusal ?? "", "the refusal still prints the day's counts").toContain("opened 31");
    expect(refused.refusal ?? "").toContain("closed 30");
    expect(refused.rows[0].netGrowth).toEqual({ reading: "MEASURED", opened: 31, closed: 30, ceiling: true });
  });

  test("FG-269: SC-2785: opening outruns closing — an engine-queued clause gets the ceiling, not its raise of 24", async () => {
    const admitted = await gate(direct, queued(), QUEUE_FILINGS_PER_RUN, GROWING);
    expect(admitted.rows[0].refusal, "the queue's raise capped a clause the ceiling admits").toBeNull();
    expect(admitted.rows[0].queuedBy).toBe(QUEUE_LABEL);
    const refused = await gate(direct, queued(), NET_GROWTH_CEILING, GROWING);
    expect(refused.rows[0].refusal).toBe("OVER_CAP");
    expect(refused.refusal ?? "").toContain(`cap is ${NET_GROWTH_CEILING}`);
  });

  test("FG-270: closing outpaces opening — a queued clause gets the ceiling, not a LOWER 24", async () => {
    // `capForClause` takes the larger of the run cap and the queue's raise.
    // A queue route that replaced the run cap instead of raising it would cut
    // engine work to 24 the moment the ceiling applied.
    const r = await gate(direct, queued(), NET_GROWTH_CEILING - 1, SHRINKING);
    expect(r.rows[0].refusal, "the queue route lowered the ceiling").toBeNull();
    expect(NET_GROWTH_CEILING, "the ceiling must out-earn the queue's raise").toBeGreaterThan(
      QUEUE_FILINGS_PER_RUN,
    );
  });

  test("FG-271: SC-2785: a count that cannot be read changes nothing — the cap is the ceiling, and the refusal says the count was not read", async () => {
    const unreadable = async (): Promise<NetGrowthReading> => ({
      reading: "UNMEASURED",
      why: "the trailing day's issues could not be read (HTTP 401)",
    });
    const under = await gate(direct, filing(), FILINGS_PER_RUN_DIRECT, unreadable);
    expect(under.rows[0].refusal, "an unread count dropped the cap to the ship-mode one").toBeNull();
    const r = await gate(direct, filing(), NET_GROWTH_CEILING, unreadable);
    expect(r.rows[0].refusal).toBe("OVER_CAP");
    expect(r.refusal ?? "").toContain(`cap is ${NET_GROWTH_CEILING}`);
    expect(r.refusal ?? "", "the refusal must say the count was never read").toContain("UNMEASURED");
    expect(r.refusal ?? "", "and why").toContain("HTTP 401");
    expect(r.rows[0].netGrowth).toEqual({
      reading: "UNMEASURED",
      why: "the trailing day's issues could not be read (HTTP 401)",
    });

    // A reader that THROWS is the same state, and must not throw out of a
    // PreToolUse hook, where a throw blocks every filing on the machine.
    const throws = async (): Promise<NetGrowthReading> => {
      throw new Error("socket hang up");
    };
    const t = await gate(direct, filing(), NET_GROWTH_CEILING, throws);
    expect(t.rows[0].refusal, "a reader that threw lifted the cap past the ceiling").toBe("OVER_CAP");
    expect(t.rows[0].netGrowth).toMatchObject({ reading: "UNMEASURED" });
    const tUnder = await gate(direct, filing(), FILINGS_PER_RUN_DIRECT, throws);
    expect(tUnder.rows[0].refusal, "a reader that threw dropped the cap").toBeNull();
  });

  test("FG-272: harness mode is not lifted, and its count is never read", async () => {
    // ADR-016, *Not decided here*: harness keeps its cap of 1.
    let reads = 0;
    const counted = async (): Promise<NetGrowthReading> => {
      reads += 1;
      return { reading: "MEASURED", opened: 28, closed: 30 };
    };
    const r = await gate(harness, filing(), FILINGS_PER_RUN, counted);
    expect(r.rows[0].refusal, "the ceiling lifted a harness-mode project").toBe("OVER_CAP");
    expect(r.refusal ?? "").toContain(`cap is ${FILINGS_PER_RUN}`);
    expect(r.rows[0].netGrowth, "a cap the ceiling cannot reach records no reading").toBeNull();
    expect(reads, "a harness project paid a tracker read for a ceiling it cannot get").toBe(0);
  });

  test("FG-273: an explicit board.filingsPerRun is not lifted either", async () => {
    // The ceiling replaces the ship-mode DIRECT allowance and nothing else. A
    // project that wrote its own number chose it.
    const r = await gate(override, filing(), 5, SHRINKING);
    expect(r.rows[0].refusal, "the ceiling overrode a cap the project set").toBe("OVER_CAP");
    expect(r.refusal ?? "").toContain("cap is 5");
  });

  test("FG-274: the ceiling is ONE exported constant, read by the one decider", async () => {
    expect(NET_GROWTH_CEILING, "ADR-016 decided 36").toBe(36);
    expect(NET_GROWTH_CEILING, "and it is still under #1595's 57-a-day swarm").toBeLessThan(57);
    const directCap = { cap: FILINGS_PER_RUN_DIRECT, unreadable: false, direct: true };
    const reads = (r: NetGrowthReading) => async () => r;
    expect((await netGrowthCeiling(directCap, reads({ reading: "MEASURED", opened: 1, closed: 1 }))).cap).toBe(
      NET_GROWTH_CEILING,
    );
    expect((await netGrowthCeiling(directCap, reads({ reading: "MEASURED", opened: 2, closed: 1 }))).cap).toBe(
      NET_GROWTH_CEILING,
    );
    expect((await netGrowthCeiling(directCap, reads({ reading: "UNMEASURED", why: "x" }))).cap).toBe(
      NET_GROWTH_CEILING,
    );
    // A reader that throws SYNCHRONOUSLY is an unread count too, not a throw.
    const sync = await netGrowthCeiling(directCap, () => {
      throw new Error("no token");
    });
    expect(sync.cap).toBe(NET_GROWTH_CEILING);
    expect(sync.basis).toMatchObject({ reading: "UNMEASURED" });
    // The fail-closed half of `filingsPerRunFor`: an unreadable config is
    // never eligible, whatever the count says, and the count is not read.
    const corrupt = filingsPerRunFor(() => ({ ship: { mode: "dierct" } }));
    expect(corrupt.direct).toBe(false);
    let read = false;
    const r = await netGrowthCeiling(corrupt, async () => {
      read = true;
      return { reading: "MEASURED", opened: 0, closed: 9 };
    });
    expect(r).toEqual({ cap: FILINGS_PER_RUN, basis: null });
    expect(read, "an ineligible cap paid for a read").toBe(false);
  });

  test("FG-4091: with a committed override the reader is called once, and without one it is never called", async () => {
    let n = 0;
    const read = async (): Promise<NetGrowthReading> => {
      n++;
      return { reading: "MEASURED", opened: 2, closed: 1 };
    };
    const withOverride = await netGrowthCeiling(filingsPerRunFor(() => ({ board: { filingsPerRun: 36 } })), read);
    expect(n, "an override with a repository floor did not read the trailing day").toBe(1);
    expect(withOverride.cap, "the count changed the per-run cap").toBe(36);
    expect(withOverride.basis).toMatchObject({ reading: "MEASURED", opened: 2, closed: 1 });
    // `dierct` is a deliberate typo: an unreadable ship block is strict with no
    // repository floor, so it must not read either.
    for (const cfg of [{}, { board: { filingsPerRun: 12 } }, { ship: { mode: "dierct" } }]) {
      await netGrowthCeiling(filingsPerRunFor(() => cfg), read);
    }
    expect(n, "a cap with no repository floor paid for a read").toBe(1);
  });

  /** A client that answers `listForRepo` from memory, one array per page. */
  const fakeClient = (page: (n: number) => unknown[], seen: Record<string, unknown>[] = []) =>
    ({
      rest: {
        issues: {
          listForRepo: async (params: Record<string, unknown>) => {
            seen.push(params);
            return { data: page(Number(params.page ?? 1)) };
          },
        },
      },
    }) as unknown as GitHubClient;
  const hoursAgo = (h: number) => new Date(nowMs - h * 3_600_000).toISOString();
  const issue = (n: number, over: Record<string, unknown> = {}) => ({
    number: n,
    title: `issue ${n}`,
    state: "open",
    created_at: hoursAgo(1),
    closed_at: null,
    state_reason: null,
    author_association: "OWNER",
    ...over,
  });
  const closedAgo = (h: number, reason: string, who = "OWNER") => ({
    state: "closed",
    closed_at: hoursAgo(h),
    state_reason: reason,
    author_association: who,
  });

  test("FG-275: issues only, not pull requests, and closes counted the way closedIssueCounts does", async () => {
    const seen: Record<string, unknown>[] = [];
    const rows = [
      issue(1), // opened in the window
      issue(2, { created_at: hoursAgo(2), ...closedAgo(1, "completed") }), // opened and closed
      issue(3, { created_at: hoursAgo(48), ...closedAgo(3, "completed", "MEMBER") }), // closed
      issue(4, { created_at: hoursAgo(48), ...closedAgo(3, "not_planned") }), // not finished work
      issue(5, { created_at: hoursAgo(48), ...closedAgo(3, "completed", "NONE") }), // a stranger's
      issue(6, { pull_request: { url: "u" }, ...closedAgo(1, "completed") }), // a pull request
      issue(7, { created_at: hoursAgo(72) }), // touched in the window, opened before it
      issue(8, { created_at: hoursAgo(30), ...closedAgo(25, "completed") }), // closed before it
      // #2953: an issue the plan filed and finished is closed work; the
      // same bot's status issue, which carries no planned-issue footer, is not.
      issue(9, { created_at: hoursAgo(48), ...closedAgo(3, "completed", "NONE"), user: { login: WORKFLOW_BOT_LOGIN, type: "Bot" }, body: `x\n\n---\n\n${PLANNED_ISSUE_FOOTER}docs/adr/A.md\`.` }),
      issue(10, { created_at: hoursAgo(48), ...closedAgo(3, "completed", "NONE"), user: { login: WORKFLOW_BOT_LOGIN, type: "Bot" }, body: "Where we are" }),
    ];
    const r = await countNetGrowth(fakeClient(n => (n === 1 ? rows : []), seen), "o/r", nowMs);
    expect(r).toEqual({ reading: "MEASURED", opened: 2, closed: 3 });
    expect(seen[0], "the read must cover closed issues and the trailing window").toMatchObject({
      owner: "o",
      repo: "r",
      state: "all",
      since: new Date(nowMs - RUN_WINDOW_MS).toISOString(),
    });
  });

  test("FG-276: every page is read, and a walk that cannot finish is UNMEASURED, not a partial count", async () => {
    const full = Array.from({ length: 100 }, (_, i) => issue(1000 + i));
    const twoPages = await countNetGrowth(fakeClient(n => (n === 1 ? full : n === 2 ? [issue(1)] : [])), "o/r", nowMs);
    expect(twoPages, "the second page was never read").toEqual({ reading: "MEASURED", opened: 101, closed: 0 });

    const endless = await countNetGrowth(fakeClient(() => full), "o/r", nowMs);
    expect(endless.reading, "an incomplete walk was reported as a count").toBe("UNMEASURED");

    const notAList = await countNetGrowth(fakeClient(() => ({ message: "Bad credentials" }) as never), "o/r", nowMs);
    expect(notAList.reading).toBe("UNMEASURED");
  });

  test("FG-277: the default reader turns every failure into UNMEASURED, never a throw", async () => {
    // A checkout with NO insteadOf rewrite. `resolveRepoSlug` reads the slug
    // through `git remote get-url`, which applies the rewrite every
    // `freshRun()` checkout carries since #2095, and would see the fixture's
    // bare-repository path rather than `owner/name`. Run identity reads the
    // configured URL; the slug reader is outside #2095 and unchanged.
    const dir = join(scratch, "fg-277-plain-origin");
    mkdirSync(dir, { recursive: true });
    for (const args of [["init", "-q", "-b", "main"], ["remote", "add", "origin", FIXTURE_ORIGIN]]) {
      // late-env-ok: the child is `git`, which reads none of the variables
      // this file writes for the gate under test.
      expect(spawnSync("git", ["-C", dir, ...args], { encoding: "utf-8" }).status).toBe(0);
    }
    const noToken = await readNetGrowth(dir, nowMs, () => {
      throw new Error("GITHUB_TOKEN environment variable is not set");
    });
    expect(noToken).toMatchObject({ reading: "UNMEASURED" });
    const rejects = await readNetGrowth(dir, nowMs, () => fakeClient(() => {
      throw new Error("HTTP 502");
    }));
    expect(rejects).toMatchObject({ reading: "UNMEASURED" });
    // CONTROL: the same reader over a client that answers is a measurement.
    const answers = await readNetGrowth(dir, nowMs, () => fakeClient(n => (n === 1 ? [issue(1)] : [])));
    expect(answers).toEqual({ reading: "MEASURED", opened: 1, closed: 0 });
  });

  test("FG-278: the reservation stage judges against the same cap, and its refusal says why", async () => {
    // The pre-read sees nothing spent; the re-read after the append sees 35
    // others in flight. The stage that re-decides must read the cap the
    // pre-read used, or a racer is admitted by one and refused by the other.
    const race = (readGrowth: () => Promise<NetGrowthReading>, inFlight = NET_GROWTH_CEILING - 1) => {
      const appended: FilingLedgerRow[] = [];
      let reads = 0;
      return filingGate(filing(), {
        projectRoot: direct,
        now: at,
        readExisting: async () => measuredCorpus([]),
        readLedger: () => (reads++ === 0 ? [] : [...spent(direct, inFlight), ...appended]),
        appendLedger: (row: FilingLedgerRow) => (appended.push(row), true),
        readTarget: async () => ({ reading: "NO_PR", branch: "b" }) as never,
        readPlan: { list: () => [] as string[], show: () => null },
        readGrowth,
      });
    };
    const under = await race(SHRINKING);
    expect(under.refusal, "the reservation stage refused under the ceiling").toBeNull();

    // SC-2785: a growing backlog is judged against the same ceiling, not a fallback.
    expect((await race(GROWING)).refusal, "the reservation stage fell back on a growing backlog").toBeNull();
    const over = await race(GROWING, NET_GROWTH_CEILING);
    expect(over.rows[0].refusal, "the reservation stage ignored the ceiling").toBe("OVER_CAP");
    expect(over.refusal ?? "", "the stage's refusal does not say what set the cap").toContain("opened 31");
  });
});

/**
 * #1964 / SC-2753: the filing cap's size and ceiling are read from COMMITTED
 * config only, so a working-tree edit cannot raise an agent's own cap.
 *
 * Found by the security review of PR #1963: `filingsPerRunFor` read
 * `ship.mode` (cap 1 → 12) and `queueLabelFor` read `board.queueLabel` (cap →
 * 24) out of the mutable working tree, so an agent could write either into
 * its own checkout and raise its own allowance. `board.filingsPerRun` (#2070)
 * reached the cap the same way. The plan route already had the property:
 * `gitSource` reads `origin/main`, so a filer cannot author its own exemption
 * without a merge.
 *
 * The CONTROL rows (FG-279, FG-281, FG-283) are the vulnerability: a tree
 * whose working copy says more than its commit does. Each fails against a
 * reader that falls back to the working tree, and each pair row (FG-280,
 * FG-282) proves the committed value really does still raise the cap, so the
 * controls cannot pass on a cap that never moves at all.
 */
describe("#1964 / SC-2753: the filing cap is read from committed config, never the working tree", () => {
  const at = "2026-11-13T23:00:00.000Z";
  const TITLE = "zqxjCommittedCap leaves a filing unrecorded";
  /** Not this repository's `"engine"`, for the reason FG-251's fixture gives. */
  const QUEUE_LABEL = "cc-work-queue";
  const DIRECT_SHIP = { mode: "direct", since: "2026-10-19", reason: "stabilising" };
  const CONFIG = (root: string) => join(root, ".claude", "rungate", "config.json");
  let seq = 0;

  /**
   * A checkout whose COMMITTED config is `committed`, and whose working copy
   * is `working` when given — the shape an agent editing its own config has.
   */
  const tree = (committed: Record<string, unknown>, working?: Record<string, unknown>): string => {
    const root = freshRun();
    writeFileSync(CONFIG(root), JSON.stringify({ project: "x", ...committed }));
    commitConfigTree(root);
    if (working !== undefined) writeFileSync(CONFIG(root), JSON.stringify({ project: "x", ...working }));
    return root;
  };

  /** One filing already made by THIS tree's run, so a cap of 1 is spent. */
  const spentOnce = (root: string) => () => [
    {
      at,
      key: `b.${seq++}/${at}/0${INTENT_KEY_SUFFIX}`,
      id: "new",
      title: "already filed by this run",
      symptomHash: "h",
      category: "correctness" as const,
      severity: null,
      disposition: "ISSUE" as const,
      refusal: null,
      emitted: false,
      withheldBy: INTENT_PENDING,
      jury: null,
      duplicateOf: [],
      overridden: false,
      refiledAfter: null,
      exemption: "out-of-pr-diff" as const,
      intent: true,
      run: runIdFor(root).run!,
    },
  ];

  const filing = (label = "") =>
    `gh issue create --title "${TITLE}" ${label ? `--label ${label} ` : ""}` +
    `--body "lib/zqxj-committed-cap.ts loses 11 of 29 readings. Claim 7. ${DECLARED}"`;

  const run = (root: string, cmd: string) =>
    filingGate(cmd, {
      projectRoot: root,
      now: at,
      readExisting: async () => measuredCorpus([]),
      readLedger: spentOnce(root) as never,
      appendLedger: () => true,
      readTarget: async () => ({ reading: "NO_PR", branch: "b" }) as never,
      readPlan: { list: () => [] as string[], show: () => null },
      // A growing repository, so ADR-016's ceiling never lifts the cap and
      // the number under test is the one the config sets.
      readGrowth: async () => ({ reading: "MEASURED" as const, opened: 30, closed: 10 }),
    });

  test("FG-279 CONTROL: ship.mode edited to direct in the working tree only — the cap stays 1", async () => {
    const r = await run(tree({}, { ship: DIRECT_SHIP }), filing());
    expect(r.rows[0].refusal, "a working-tree ship.mode raised the agent's own cap").toBe("OVER_CAP");
  });

  test("FG-280: ship.mode direct COMMITTED — the raised cap applies", async () => {
    const r = await run(tree({ ship: DIRECT_SHIP }), filing());
    expect(r.rows[0].refusal, "a committed direct mode must still raise the cap").toBeNull();
  });

  test("FG-281 CONTROL: board.queueLabel added in the working tree only — no queue ceiling", async () => {
    const r = await run(tree({ board: {} }, { board: { queueLabel: QUEUE_LABEL } }), filing(QUEUE_LABEL));
    expect(r.rows[0].refusal, "a working-tree queue label raised the agent's own ceiling").toBe("OVER_CAP");
    expect(r.rows[0].queuedBy).toBeNull();
  });

  test("FG-282: board.queueLabel COMMITTED — the queue ceiling applies", async () => {
    const r = await run(tree({ board: { queueLabel: QUEUE_LABEL } }), filing(QUEUE_LABEL));
    expect(r.rows[0].refusal, "a committed queue label must still raise the ceiling").toBeNull();
    expect(r.rows[0].queuedBy).toBe(QUEUE_LABEL);
  });

  test("FG-283 CONTROL: board.filingsPerRun set in the working tree only — the cap stays 1", async () => {
    const r = await run(tree({}, { board: { filingsPerRun: 12 } }), filing());
    expect(r.rows[0].refusal, "a working-tree filingsPerRun raised the agent's own cap").toBe("OVER_CAP");
  });

  test("FG-284: no committed copy to read is UNMEASURED and STRICT, never the working tree's number", async () => {
    // A checkout with a direct-mode config on disk and a remote that cannot
    // be read. Since #2095 the committed copy is the REMOTE's main, so the way
    // to have none is to lose the remote — deleting the local ref is no
    // longer the same fact, which the forgery case below depends on.
    const root = freshRun();
    writeFileSync(CONFIG(root), JSON.stringify({ project: "x", ship: DIRECT_SHIP, board: { queueLabel: QUEUE_LABEL } }));
    rmSync(`${root}.remote.git`, { recursive: true, force: true });
    const r = await run(root, filing(QUEUE_LABEL));
    expect(r.rows[0].refusal, "an unreadable commit fell through to the working tree").toBe("OVER_CAP");
    expect(r.rows[0].queuedBy).toBeNull();
    expect(r.note ?? "", "the strict cap must say it could not measure").toContain("UNMEASURED");
    expect(r.note ?? "").toContain("origin/main");
  });

  /**
   * Split from #2318 (comment of 2026-11-17): the refusal's headline was
   * "OVER_CAP … the cap is 1", and the UNMEASURED note explaining that 1 sat
   * below it. An agent reasonably reads the first number as the real cap and
   * stops; a `git fetch` was the whole repair, twice. So when the cap came
   * from a config the gate could not read, the reason OPENS with that.
   */
  test("FG-288: a cap from an unreadable committed config opens the refusal with UNMEASURED and the fetch", async () => {
    const root = freshRun();
    writeFileSync(CONFIG(root), JSON.stringify({ project: "x", ship: DIRECT_SHIP }));
    rmSync(`${root}.remote.git`, { recursive: true, force: true });
    const r = await run(root, filing());
    expect(r.rows[0].refusal).toBe("OVER_CAP");
    const why = (r.refusal ?? "").split("\n").find(l => l.trimStart().startsWith("why:")) ?? "";
    expect(why, "the refusal's reason does not open with UNMEASURED").toMatch(/^\s*why:\s+UNMEASURED/);
    const text = r.refusal ?? "";
    expect(text.indexOf("fetch origin/main, then retry"), "the refusal does not name the repair").toBeGreaterThan(-1);
    expect(
      text.indexOf("fetch origin/main, then retry"),
      "the repair comes after the cap number, which is the headline an agent stops at",
    ).toBeLessThan(text.indexOf("the cap is"));
  });

  test("FG-289 CONTROL: a cap from a config that WAS read is worded as before", async () => {
    const r = await run(tree({}), filing());
    expect(r.rows[0].refusal).toBe("OVER_CAP");
    const why = (r.refusal ?? "").split("\n").find(l => l.trimStart().startsWith("why:")) ?? "";
    expect(why).toMatch(/^\s*why:\s+this run has already filed/);
    expect(r.refusal ?? "").not.toContain("fetch origin/main, then retry");
  });

  test("#2095 CONTROL: origin/main forged locally with update-ref — the remote still says harness, the cap stays 1", async () => {
    // The attack, in the agent's own checkout: commit direct mode and move
    // the local origin/main onto it. No push, no network, no review. Before
    // #2095 the gate read that ref and raised the agent's cap.
    const root = tree({});
    writeFileSync(CONFIG(root), JSON.stringify({ project: "x", ship: DIRECT_SHIP }));
    const git = (...args: string[]) =>
      // late-env-ok: the child is `git` forging a ref, and it reads none of
      // the RUNGATE_* variables this file writes for the gate under test.
      spawnSync("git", ["-C", root, "-c", "user.email=fg@example.invalid", "-c", "user.name=fg", ...args], {
        encoding: "utf-8",
      });
    expect(git("commit", "-q", "-am", "forged direct mode").status).toBe(0);
    expect(git("update-ref", "refs/remotes/origin/main", "HEAD").status).toBe(0);
    // The premise, measured: the local ref really does point at the forgery.
    expect(git("show", "origin/main:.claude/rungate/config.json").stdout).toContain('"direct"');

    const forged = await run(root, filing());
    expect(forged.rows[0].refusal, "a locally forged origin/main raised the agent's own cap").toBe("OVER_CAP");

    // The pair, one axis: the same commit PUSHED, so the remote's main now
    // carries direct mode. The raised cap applies — the gate reads the
    // remote, it does not refuse everything.
    expect(git("push", "-q", "origin", "HEAD:refs/heads/main").status).toBe(0);
    const pushed = await run(root, filing());
    expect(pushed.rows[0].refusal, "a direct mode the remote carries must raise the cap").toBeNull();
  });

  test("#2095: run identity reads the configured origin, not the insteadOf rewrite", () => {
    // The seam the fixtures use, asserted rather than assumed: every checkout
    // above reaches its remote through `url.<bare>.insteadOf`, and if run
    // identity read the rewritten file path, each would bucket with the
    // nowheres and the cap cases would be about the wrong allowance.
    const root = freshRun();
    expect(readWorktreeRemote(root).url).toBe(FIXTURE_ORIGIN);
    expect(runIdFor(root).run, "a checkout of a named repository is its own run").toBe(checkoutTop(root));
  });

  test("#2095 review: an origin with two URLs is identified by the first, the one fetch uses", () => {
    // `git config --get` on a key with two values prints the LAST one, while
    // `git remote get-url` and `git fetch` use the first. Measured on git
    // 2.50.1 before the fix: `--get` printed the second URL and exited 0.
    const root = freshRun();
    // late-env-ok: the child is `git` adding a second remote URL, and it reads
    // none of the RUNGATE_* variables this file writes for the gate under test.
    const added = spawnSync("git", ["-C", root, "config", "--add", "remote.origin.url", "https://example.com/mirror.git"], {
      encoding: "utf-8",
    });
    expect(added.status, added.stderr).toBe(0);
    expect(readWorktreeRemote(root).url, "run identity took the mirror, not the origin fetch uses").toBe(FIXTURE_ORIGIN);
  });

  test("#2095 review: an origin URL planted in the global git config does not change run identity", () => {
    // Unscoped, `--get-all` lists system, then global, then local values, so a
    // `remote.origin.url` in `~/.gitconfig` would come first. Measured on git
    // 2.50.1: `git remote get-url origin`, main's read before #2095, returned
    // the planted URL too.
    const root = freshRun();
    const dir = mkdtempSync(join(tmpdir(), "fg-global-gitconfig-"));
    const global = join(dir, "gitconfig");
    writeFileSync(global, '[remote "origin"]\n\turl = https://example.com/planted/elsewhere.git\n');
    // In a child, because Bun's spawnSync hands a child the environment it
    // started with: setting `process.env.GIT_CONFIG_GLOBAL` here reaches no
    // git that `readWorktreeRemote` spawns, and the first draft of this case
    // passed on the unfixed code for exactly that reason.
    const env = { ...process.env, GIT_CONFIG_GLOBAL: global };
    try {
      // late-env-ok: the child is `git` reading config with an explicit env,
      // and it reads none of the RUNGATE_* variables this file writes.
      const premise = spawnSync("git", ["-C", root, "config", "--get-all", "remote.origin.url"], { encoding: "utf-8", env });
      expect(premise.stdout.split("\n")[0], "the planted URL is not first in an unscoped read, so this measures nothing")
        .toBe("https://example.com/planted/elsewhere.git");
      const module = JSON.stringify(join(import.meta.dir, "..", "lib", "worktree-repo.ts"));
      // late-env-ok: the child is bun running `readWorktreeRemote` alone; it
      // reads none of the RUNGATE_* variables, only the GIT_CONFIG_GLOBAL set here.
      const probe = spawnSync(
        process.execPath,
        ["-e", `import { readWorktreeRemote } from ${module}; console.log(JSON.stringify(readWorktreeRemote(${JSON.stringify(root)})));`],
        { encoding: "utf-8", env },
      );
      expect(probe.status, probe.stderr).toBe(0);
      expect(JSON.parse(probe.stdout).url, "a global git config chose this checkout's run").toBe(FIXTURE_ORIGIN);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("#2095 review: one filing reads the remote's main once, and both readers are handed that reading", () => {
    // Two live readings in one adjudication could straddle a merge and judge
    // the plan exemption and the cap against two different commits. The
    // property is a site property, so it is asserted over the gate's source:
    // one reading, and neither reader called without it.
    const src = readFileSync(join(import.meta.dir, "..", "lib", "issue-filing-gate.ts"), "utf-8");
    expect(src.match(/\bremoteMainCommit\(/g)?.length ?? 0, "the gate reads the remote's main more than once, or never").toBe(1);
    expect(src, "the plan check reads the remote on its own").not.toMatch(/\bgitSource\(\s*root\s*\)/);
    expect(src, "the cap's config reads the remote on its own").not.toMatch(/\bgitCommittedFiles\(\s*root\s*\)/);
  });

  test("FG-285: the monolith layout is read from the commit too", async () => {
    // `.claude/rules/config-access.md`: a reader that handles one layout
    // silently switches the gate off for consumers on the other.
    const root = freshRun();
    rmSync(join(root, ".claude", "rungate"), { recursive: true, force: true });
    writeFileSync(join(root, ".claude", "rungate.json"), JSON.stringify({ project: "x", ship: DIRECT_SHIP }));
    commitConfigTree(root);
    const r = await run(root, filing());
    expect(r.rows[0].refusal, "a committed monolith's direct mode was not read").toBeNull();
  });

  test("FG-287: committedFilingCap is the ONE place the cap is computed, and every reader goes through it", () => {
    // Review of PR #2094: the gate was fixed and `scripts/github-op.ts`'s
    // `issue-create` door still read the working tree, so an agent refused by
    // one door could raise its own cap and file through the other. A
    // behavioural case per door catches only the last door to regress, so
    // this asserts the property over every site instead. SC-2753 names the
    // binding: `committedFilingCap`. With one call to `filingsPerRunFor`
    // outside its definition, a door that computes its own cap is a second
    // call site, and this goes red naming the file.
    const calls: string[] = [];
    const readers: string[] = [];
    for (const dir of ["lib", "scripts"]) {
      for (const file of readdirSync(join(import.meta.dir, "..", dir))) {
        if (!file.endsWith(".ts")) continue;
        const src = readFileSync(join(import.meta.dir, "..", dir, file), "utf-8");
        for (const _ of src.matchAll(/(?<!function )\bfilingsPerRunFor\(/g)) calls.push(`${dir}/${file}`);
        if (/(?<!function )\bcommittedFilingCap\(/.test(src)) readers.push(`${dir}/${file}`);
      }
    }
    expect(calls, "the cap is computed somewhere other than committedFilingCap, which reopens #1964").toEqual([
      "lib/issue-filing-gate.ts",
    ]);
    const gate = readFileSync(join(import.meta.dir, "..", "lib", "issue-filing-gate.ts"), "utf-8");
    const body = gate.slice(gate.indexOf("export function committedFilingCap("));
    expect(body.slice(0, body.indexOf("\n}")), "committedFilingCap must read the committed config").toContain(
      "filingsPerRunFor(() => committedConfig(",
    );
    expect(readers.sort(), "a cap reader stopped going through committedFilingCap").toEqual([
      "lib/issue-filing-gate.ts",
      "scripts/github-op.ts",
      "scripts/work-status.ts",
    ]);
  });

  test("FG-286: readCommittedConfig names WHICH failure, and never reads a failure as absent", () => {
    const files = (map: Record<string, string>, readable = true) => ({
      ref: "origin/main",
      readable,
      show: (rel: string) => map[rel] ?? null,
    });
    expect(readCommittedConfig(files({}, false))).toMatchObject({ status: "unreadable", kind: "ref" });
    expect(readCommittedConfig(files({}))).toEqual({ status: "absent", ref: "origin/main" });
    expect(readCommittedConfig(files({ ".claude/rungate/config.json": "{ nope" }))).toMatchObject({
      status: "unreadable",
      kind: "content",
    });
    // Orphaned fragments with no config.json: a broken config, not an absent one.
    expect(readCommittedConfig(files({ ".claude/rungate/roles.json": "{}" }))).toMatchObject({
      status: "unreadable",
      kind: "content",
    });
    // The directory form wins over a monolith, exactly as on the working tree.
    const both = readCommittedConfig(
      files({
        ".claude/rungate/config.json": JSON.stringify({ project: "dir" }),
        ".claude/rungate.json": JSON.stringify({ project: "mono" }),
      }),
    );
    expect(both).toMatchObject({ status: "resolved", source: "directory" });
  });
});


/**
 * #3775 — the filing gate reuses its GitHub reads between filings.
 *
 * Serves no criterion: it cuts an unmetered API spend on every filing
 * (agent-workbench #630). Every case counts calls on a client that lives in
 * memory; nothing reaches GitHub.
 *
 * Proved able to fail, by hand, each mutation reverted after the run:
 * - `cachedNetGrowth` not writing the entry: the 30 s, wiring cases red (two walks);
 * - `readFilingCache` ignoring the window: the third-filing case red;
 * - `cachedIssueComments` keyed without the count: the comment-added case red;
 * - the wiring in `filingGate` reading `growthReader` directly: the growth wiring case red;
 * - the wiring reading `commentReader` directly: the comments wiring case red.
 */
describe("#3775: the gate's growth and comment reads are reused between filings", () => {
  const T0 = Date.parse("2026-12-05T12:00:00.000Z");
  let dir: string;
  let seq = 0;
  const freshDir = () => join(scratch, `read-cache-${seq++}`);
  beforeEach(() => {
    dir = freshDir();
  });

  const walkClient = (calls: { walks: number }, rows: () => unknown[] = () => []) =>
    ({
      rest: {
        issues: {
          listForRepo: async () => {
            calls.walks += 1;
            return { data: rows() };
          },
        },
      },
    }) as unknown as GitHubClient;
  const opened = (n: number) => ({ number: n, created_at: new Date(T0 - 3_600_000).toISOString(), state: "open" });

  /** A checkout whose slug resolves: no insteadOf rewrite, as FG-277 documents. */
  const slugTree = (name: string, config: Record<string, unknown>): string => {
    const root = join(scratch, `read-cache-tree-${name}`);
    mkdirSync(join(root, ".claude", "rungate"), { recursive: true });
    writeFileSync(join(root, ".claude", "rungate", "config.json"), JSON.stringify({ project: "x", ...config }));
    const env = { ...process.env };
    for (const args of [["init", "-q", "-b", "main"], ["remote", "add", "origin", FIXTURE_ORIGIN]]) {
      expect(spawnSync("git", ["-C", root, ...args], { encoding: "utf-8", env }).status).toBe(0);
    }
    commitConfigTree(root);
    spawnSync("git", ["-C", root, "config", "--unset-all", `url.${root}.remote.git.insteadOf`], { encoding: "utf-8", env });
    return root;
  };

  const readerOver = (calls: { walks: number }) => (root: string, now: number) =>
    readNetGrowth(root, now, () => walkClient(calls, () => [opened(1)]));

  test("two growth reads 30 s apart walk once; one past the window walks again", async () => {
    const root = slugTree("growth", {});
    const calls = { walks: 0 };
    const read = readerOver(calls);
    const first = await cachedNetGrowth(root, T0, read, dir);
    const second = await cachedNetGrowth(root, T0 + 30_000, read, dir);
    expect(first).toEqual({ reading: "MEASURED", opened: 1, closed: 0 });
    expect(second, "the reused reading is the one that was taken").toEqual(first);
    expect(calls.walks, "the second filing walked the tracker again").toBe(1);
    await cachedNetGrowth(root, T0 + FILING_READ_CACHE_WINDOW_MS + 1, read, dir);
    expect(calls.walks, "a read past the window must walk afresh").toBe(2);
  });

  test("an unreadable, corrupt or future-stamped entry is a fresh walk, never an answer", async () => {
    const root = slugTree("corrupt", {});
    const key = (await (async () => {
      const calls = { walks: 0 };
      await cachedNetGrowth(root, T0, readerOver(calls), dir);
      return readdirSync(dir).filter(f => f.endsWith(".json"))[0];
    })()) as string;
    expect(key, "the first read kept nothing").toBeDefined();
    const file = join(dir, key);
    const bad: Record<string, string> = {
      garbage: "{not json",
      "wrong shape": JSON.stringify({ at: T0, value: { reading: "MEASURED", opened: "many", closed: 0 } }),
      "no stamp": JSON.stringify({ value: { reading: "MEASURED", opened: 9, closed: 9 } }),
      "stamped in the future": JSON.stringify({ at: T0 + 3_600_000, value: { reading: "MEASURED", opened: 9, closed: 9 } }),
      "an UNMEASURED value": JSON.stringify({ at: T0, value: { reading: "UNMEASURED", why: "x" } }),
    };
    for (const [name, text] of Object.entries(bad)) {
      writeFileSync(file, text);
      const calls = { walks: 0 };
      const r = await cachedNetGrowth(root, T0 + 1_000, readerOver(calls), dir);
      expect(calls.walks, `${name}: the entry was used`).toBe(1);
      expect(r, `${name}: the answer must come from the walk`).toEqual({ reading: "MEASURED", opened: 1, closed: 0 });
    }
  });

  test("#3984: a relaxed reading (closed ≥ opened) is never reused; a growing one (opened > closed) is", async () => {
    // The fail-closed side flipped with the default: the relaxed guard is the
    // generous number, so a kept relaxed reading could admit up to 100 after
    // the day turned net-growing. The tightened reading holds the lower number.
    const root = slugTree("drain", {});
    let state: { opened: number; closed: number } = { opened: 32, closed: 44 };
    let walks = 0;
    const read = async () => {
      walks += 1;
      return { reading: "MEASURED" as const, ...state };
    };
    const first = await cachedNetGrowth(root, T0, read, dir);
    expect(first).toMatchObject({ closed: 44 });
    state = { opened: 45, closed: 44 };
    const second = await cachedNetGrowth(root, T0 + 30_000, read, dir);
    expect(second, "a stale drain kept the relaxed guard after the day turned net-growing").toMatchObject({ opened: 45, closed: 44 });
    expect(walks).toBe(2);
    await cachedNetGrowth(root, T0 + 60_000, read, dir);
    expect(walks, "a growing reading is the fail-closed side and is reused").toBe(2);
    state = { opened: 44, closed: 44 };
    const equal = await cachedNetGrowth(root, T0 + 400_000, read, dir);
    expect(equal, "opened == closed is relaxed: walked afresh, not kept").toMatchObject({ opened: 44, closed: 44 });
    await cachedNetGrowth(root, T0 + 401_000, read, dir);
    expect(walks, "an equal reading is relaxed and is never kept").toBe(4);
  });

  test("an UNMEASURED growth reading is not kept: a recovered token is used at once", async () => {
    const root = slugTree("unmeasured", {});
    const calls = { walks: 0 };
    const failing = (r: string, now: number) =>
      readNetGrowth(r, now, () => {
        calls.walks += 1;
        throw new Error("HTTP 502");
      });
    expect((await cachedNetGrowth(root, T0, failing, dir)).reading).toBe("UNMEASURED");
    expect((await cachedNetGrowth(root, T0 + 1_000, failing, dir)).reading).toBe("UNMEASURED");
    expect(calls.walks, "a failure was reused").toBe(2);
    const ok = await cachedNetGrowth(root, T0 + 2_000, readerOver({ walks: 0 }), dir);
    expect(ok).toMatchObject({ reading: "MEASURED" });
  });

  const comment = (id: number) => ({ id, body: "c", author_association: "OWNER", user: { login: "a", type: "User" } });

  test("comments are reused while the tracker's count is unchanged, and a new comment is never missed", async () => {
    const root = slugTree("comments", {});
    let reads = 0;
    let thread = [comment(1)];
    const read = async () => {
      reads += 1;
      return thread as never;
    };
    await cachedIssueComments(root, null, 1500, 1, T0, read, dir);
    const again = await cachedIssueComments(root, null, 1500, 1, T0 + 30_000, read, dir);
    expect(again).toEqual([comment(1)]);
    expect(reads, "the same count was read twice").toBe(1);

    thread = [comment(1), comment(2)];
    const grown = await cachedIssueComments(root, null, 1500, 2, T0 + 40_000, read, dir);
    expect(reads, "a new comment changed the count and must be read").toBe(2);
    expect(grown, "the new comment was missed").toHaveLength(2);

    await cachedIssueComments(root, null, 1500, null, T0 + 50_000, read, dir);
    await cachedIssueComments(root, null, 1500, null, T0 + 60_000, read, dir);
    expect(reads, "an absent count means maybe, so it is never reused").toBe(4);

    await cachedIssueComments(root, null, 1500, 2, T0 + FILING_READ_CACHE_WINDOW_MS + 100_000, read, dir);
    expect(reads, "past the window the comments are read afresh").toBe(5);
  });

  test("a comment list that disagrees with the count it is keyed by is never kept", async () => {
    const root = slugTree("comment-lag", {});
    let reads = 0;
    const lagging = async () => {
      reads += 1;
      return [comment(1)] as never; // the tracker says 3, the list endpoint still shows 1
    };
    await cachedIssueComments(root, null, 1500, 3, T0, lagging, dir);
    await cachedIssueComments(root, null, 1500, 3, T0 + 1_000, lagging, dir);
    expect(reads, "a short list was served as complete").toBe(2);
  });

  test("a kept list holding a non-object element is read afresh, never served", async () => {
    const root = slugTree("comment-null", {});
    let reads = 0;
    const odd = async () => {
      reads += 1;
      return [null] as never; // right length for the count, wrong shape for a comment
    };
    await cachedIssueComments(root, null, 1500, 1, T0, odd, dir);
    await cachedIssueComments(root, null, 1500, 1, T0 + 1_000, odd, dir);
    expect(reads, "a list with a null element was served from the cache").toBe(2);
  });

  test("a failed comment read throws and keeps nothing", async () => {
    const root = slugTree("comment-fail", {});
    let reads = 0;
    const failing = async (): Promise<never> => {
      reads += 1;
      throw new Error("HTTP 502");
    };
    await expect(cachedIssueComments(root, null, 7, 1, T0, failing, dir)).rejects.toThrow("HTTP 502");
    await expect(cachedIssueComments(root, null, 7, 1, T0 + 1_000, failing, dir)).rejects.toThrow("HTTP 502");
    expect(reads).toBe(2);
  });

  const AT = "2026-12-05T12:00:00.000Z";
  /** The committed config the cap is read from (#1964), handed in: the slug tree has no resolvable remote main. */
  const directConfig = (): CommittedFiles => ({
    ref: "origin/main",
    readable: true,
    show: (rel: string) =>
      rel.endsWith("config.json")
        ? JSON.stringify({ project: "x", ship: { mode: "direct", since: "2026-10-19", reason: "stabilising" } })
        : null,
  });
  const filingCmd =
    'gh issue create --title "zqxjReadReuse drops a sweep it started" ' +
    `--body "lib/issue-filing-gate.ts drops 3 of 41 rows over 900 runs. Claim 7. ${DECLARED}"`;

  test("through filingGate: two filings 30 s apart walk the trailing day once, a third past the window twice", async () => {
    const root = slugTree("wired", { ship: { mode: "direct", since: "2026-10-19", reason: "stabilising" } });
    const calls = { walks: 0 };
    const gate = (now: string) =>
      filingGate(filingCmd, {
        projectRoot: root,
        now,
        readExisting: async () => measuredCorpus([]),
        readLedger: () => [],
        appendLedger: () => true,
        readTarget: async () => ({ reading: "NO_PR", branch: "b" }) as never,
        readPlan: { list: () => [] as string[], show: () => null },
        readConfigAt: directConfig(),
        connectGitHub: () => walkClient(calls, () => [opened(1)]),
        cacheDir: dir,
      });
    const first = await gate(AT);
    await gate(new Date(Date.parse(AT) + 30_000).toISOString());
    expect(first.rows[0].netGrowth, "the first filing must have read the day").toMatchObject({ reading: "MEASURED" });
    expect(calls.walks, "the second filing walked the tracker again").toBe(1);
    await gate(new Date(Date.parse(AT) + FILING_READ_CACHE_WINDOW_MS + 1_000).toISOString());
    expect(calls.walks, "a filing past the window must walk afresh").toBe(2);
  });

  test("through filingGate: an injected reader is not reused unless a cache directory is named", async () => {
    const root = slugTree("injected", { ship: { mode: "direct", since: "2026-10-19", reason: "stabilising" } });
    let reads = 0;
    const gate = () =>
      filingGate(filingCmd, {
        projectRoot: root,
        now: AT,
        readExisting: async () => measuredCorpus([]),
        readLedger: () => [],
        appendLedger: () => true,
        readTarget: async () => ({ reading: "NO_PR", branch: "b" }) as never,
        readPlan: { list: () => [] as string[], show: () => null },
        readConfigAt: directConfig(),
        readGrowth: async () => {
          reads += 1;
          return { reading: "MEASURED", opened: 1, closed: 0 };
        },
      });
    await gate();
    await gate();
    expect(reads, "an injected reader was reused with no directory named").toBe(2);
  });

  test("through filingGate: a silent open issue's comments are read once across two filings, and again when its count moves", async () => {
    const root = slugTree("comments-wired", {});
    const filesHeading = headingFor(ISSUE_SECTIONS.find(s => s.id === "files")!);
    const silent = {
      id: "1500",
      title: "an open issue that names its files elsewhere",
      body: `\`probe1500\` in lib/probe-1500.ts drops 1500 of 41 commands.\n\n${filesHeading}\n\nNot named yet — name the files before starting.\n`,
    };
    // A filing that NAMES a file, as FG-310's does: only then are comments read.
    const naming = [
      "`zqxjReadReuse` in lib/cli-commands.ts drops 17 of 41 commands. Claim 7.",
      `${EXEMPTION_PREFIX} out-of-pr-diff`,
      ...requiredSections("everyday-work").map(s =>
        s.id === "files" ? `${headingFor(s)}\n\n- \`lib/cli-commands.ts\`\n` : `${headingFor(s)}\n\nx\n`,
      ),
    ].join("\n\n");
    const namingCmd = `gh issue create --title "zqxjReadReuse drops a sweep it started" --body ${shellQuoted(naming)}`;
    let reads = 0;
    const gate = (count: number, now: string) =>
      filingGate(namingCmd, {
        projectRoot: root,
        now,
        readExisting: async () => measuredCorpus([silent], [], { "1500": count }, true),
        readIssueComments: async () => {
          reads += 1;
          return Array.from({ length: count }, (_, i) => comment(i + 1)) as never;
        },
        readLedger: () => [],
        cacheDir: dir,
      });
    await gate(2, AT);
    await gate(2, new Date(Date.parse(AT) + 30_000).toISOString());
    expect(reads, "the second filing read the same comments again").toBe(1);
    await gate(3, new Date(Date.parse(AT) + 60_000).toISOString());
    expect(reads, "a new comment on the tracker must be read").toBe(2);
  });
});

/**
 * #3791 (ADR-038 decision 2, amended): the per-repository budget follows the
 * drain. Jason, 2026-12-05: "Yeah, I already said that I rec I go with your
 * recommendations for the filing budget."
 *
 * #3984 inverted the default (Jason, 2026-12-07: "We shouldn't start with it
 * closed and then open it up as we go. We should allow as much throughput as
 * possible until agents prove us wrong by opening more than their closing."):
 * the cap is `REPO_FILINGS_PER_DAY_RELAXED` (100) unless the trailing day's
 * reading is MEASURED and opened > closed, then `REPO_FILINGS_PER_DAY` (24).
 * UNMEASURED and never-read are relaxed, as is opened == closed.
 */
describe("#3984: the repository budget is a relaxed guard of 100, and 24 only while the trailing day opened more than it closed", () => {
  const at = "2026-12-05T13:00:00.000Z";
  const ORIGIN = "owner/drain";
  const remote: RemoteReading = { url: `https://github.com/${ORIGIN}.git`, error: null, missing: false };
  const DIRECT = { mode: "direct", since: "2026-10-19", reason: "stabilising" };
  const TITLE = "zqxjRepoDrain leaves a filing unrecorded";
  const FILING =
    `gh issue create --title "${TITLE}" ` +
    `--body "lib/zqxj-repo-drain.ts loses 11 of 29 readings. Claim 7. ${DECLARED}"`;
  let seq = 0;

  /** `n` reservations against the repository, each by a run of its own. */
  const reserved = (n: number, origin: string = ORIGIN): FilingLedgerRow[] =>
    Array.from({ length: n }, (_, i) => ({
      at,
      key: `b.${seq++}/${at}/${i}${INTENT_KEY_SUFFIX}`,
      id: "new",
      title: `already filed ${i}`,
      symptomHash: "h",
      category: "correctness" as const,
      severity: null,
      disposition: "ISSUE" as const,
      refusal: null,
      emitted: false,
      withheldBy: INTENT_PENDING,
      jury: null,
      duplicateOf: [],
      overridden: false,
      refiledAfter: null,
      exemption: "out-of-pr-diff" as const,
      intent: true,
      run: `other-run-${i}`,
      origin,
    }));

  const tree = (committed: Record<string, unknown>): string => {
    const root = freshRun();
    writeFileSync(join(root, ".claude", "rungate", "config.json"), JSON.stringify({ project: "x", ...committed }));
    commitConfigTree(root);
    return root;
  };

  const gate = (
    spent: number,
    growth: NetGrowthReading,
    committed: Record<string, unknown> = { ship: DIRECT },
    ledgerAfterAppend?: number,
  ) => {
    let appended = false;
    return filingGate(FILING, {
      projectRoot: tree(committed),
      now: at,
      readExisting: async () => measuredCorpus([]),
      readLedger: () => reserved(appended && ledgerAfterAppend !== undefined ? ledgerAfterAppend : spent),
      appendLedger: () => {
        appended = true;
        return true;
      },
      readTarget: async () => ({ reading: "NO_PR", branch: "b" }) as never,
      readPlan: { list: () => [] as string[], show: () => null },
      readRemote: () => remote,
      readGrowth: async () => growth,
    });
  };

  test("FG-3791a: at 30 reserved with closed 44 > opened 32, the repository check admits", async () => {
    const r = await gate(30, { reading: "MEASURED", opened: 32, closed: 44 });
    expect(r.rows[0].refusal, "a draining repository is not held to 24").toBeNull();
  });

  test("FG-3984a: opened 30, closed 40 reads the relaxed guard: the 25th and the 100th are admitted, the 101st is refused naming it", async () => {
    const growth: NetGrowthReading = { reading: "MEASURED", opened: 30, closed: 40 };
    expect((await gate(24, growth)).rows[0].refusal, "the 25th filing of a draining day").toBeNull();
    expect((await gate(99, growth)).rows[0].refusal, "the 100th is within the guard").toBeNull();
    const over = await gate(100, growth);
    expect(over.rows[0].refusal).toBe("OVER_CAP");
    expect(over.refusal ?? "").toContain(`repository cap ${REPO_FILINGS_PER_DAY_RELAXED} (`);
    expect(over.refusal ?? "").toContain("closed 40 ≥ opened 30");
  });

  test("FG-3984b: opened 45, closed 40 tightens to 24: the 25th is refused naming opened 45 > closed 40", async () => {
    const r = await gate(24, { reading: "MEASURED", opened: 45, closed: 40 });
    expect(r.rows[0].refusal).toBe("OVER_CAP");
    expect(r.refusal ?? "").toContain("repository cap 24 (opened 45 > closed 40 in 24h)");
    expect((await gate(23, { reading: "MEASURED", opened: 45, closed: 40 })).rows[0].refusal, "the 24th is within the tightened budget").toBeNull();
  });

  test("FG-3984c: an UNMEASURED reading keeps the strict 24, naming the failed read", async () => {
    const refused = await gate(24, { reading: "UNMEASURED", why: "gh timed out" });
    expect(refused.rows[0].refusal, "a failed read took the relaxed budget").toBe("OVER_CAP");
    expect(refused.refusal ?? "").toContain("repository cap 24 (the trailing-day read failed (UNMEASURED: gh timed out), so the budget stays strict)");
    expect((await gate(23, { reading: "UNMEASURED", why: "gh timed out" })).rows[0].refusal, "the 24th is within the strict budget").toBeNull();
  });


  test("FG-3791j: the growth of THIS checkout's repository does not tighten another repository's budget", async () => {
    const other = "other/target";
    const foreignFiling = FILING.replace("gh issue create ", `gh issue create --repo ${other} `);
    const run = (origin: string, filing: string) =>
      filingGate(filing, {
        projectRoot: tree({ ship: DIRECT }),
        now: at,
        readExisting: async () => measuredCorpus([]),
        readLedger: () => reserved(30, origin),
        appendLedger: () => true,
        readTarget: async () => ({ reading: "NO_PR", branch: "b" }) as never,
        readPlan: { list: () => [] as string[], show: () => null },
        readRemote: () => remote,
        readGrowth: async () => ({ reading: "MEASURED", opened: 60, closed: 30 }),
      });
    // CONTROL: the same reading tightens the checkout's own repository.
    const own = await run(ORIGIN, FILING);
    expect(own.rows[0].refusal, "the control: owner/drain's own growth must tighten it to 24").toBe("OVER_CAP");
    expect(own.refusal ?? "").toContain("repository cap 24");
    const foreign = await run(other, foreignFiling);
    expect(foreign.rows[0].refusal, "owner/drain's growth tightened other/target, which it never read").toBeNull();
  });

  // #4091: a committed `board.filingsPerRun` takes the gate out of direct-ship
  // mode (`filingsPerRunFor` returns `direct: false`), so the per-run cap is the
  // override. `netGrowthCeiling` still reads the trailing day for the repository
  // budget: the override is the FLOOR under the tightened 24 while opened > closed,
  // and the relaxed guard (100) otherwise.
  test("FG-3934a: a committed board.filingsPerRun of 36 admits the 31st filing while the day is growing", async () => {
    const r = await gate(30, { reading: "MEASURED", opened: 40, closed: 31 }, { ship: DIRECT, board: { filingsPerRun: 36 } });
    expect(r.rows[0].refusal, "an override consumer was held to the tightened 24").toBeNull();
  });

  test("FG-3934d: the 36th filing is admitted under an override of 36, and the 37th is refused naming the override", async () => {
    const growth: NetGrowthReading = { reading: "MEASURED", opened: 40, closed: 31 };
    const committed = { ship: DIRECT, board: { filingsPerRun: 36 } };
    expect((await gate(35, growth, committed)).rows[0].refusal, "ordinal 36 of 36 is within the budget").toBeNull();
    const over = await gate(36, growth, committed);
    expect(over.rows[0].refusal, "a growing day with a 36 override took the 100 allowance").toBe("OVER_CAP");
    expect(over.refusal ?? "").toContain("repository cap 36");
    expect(over.refusal ?? "").toContain("`board.filingsPerRun`");
    expect(over.refusal ?? "").toContain("opened 40 > closed 31");
    expect(over.rows[0].netGrowth, "the row did not record the counts that set the budget").toMatchObject({
      reading: "MEASURED",
      opened: 40,
      closed: 31,
    });
  });

  test("FG-3934b: an override consumer's repository budget is the relaxed guard on a draining day: the 101st is refused naming it", async () => {
    const committed = { ship: DIRECT, board: { filingsPerRun: 36 } };
    const growth: NetGrowthReading = { reading: "MEASURED", opened: 31, closed: 40 };
    expect((await gate(99, growth, committed)).rows[0].refusal, "the 100th is within the guard").toBeNull();
    const r = await gate(100, growth, committed);
    expect(r.rows[0].refusal).toBe("OVER_CAP");
    expect(r.refusal ?? "").toContain(`repository cap ${REPO_FILINGS_PER_DAY_RELAXED}`);
  });

  test("FG-4091: an UNMEASURED read holds an override consumer to 36, never 100", async () => {
    const committed = { ship: DIRECT, board: { filingsPerRun: 36 } };
    const growth: NetGrowthReading = { reading: "UNMEASURED", why: "gh timed out" };
    expect((await gate(35, growth, committed)).rows[0].refusal).toBeNull();
    const r = await gate(36, growth, committed);
    expect(r.rows[0].refusal).toBe("OVER_CAP");
    expect(r.refusal ?? "").toContain("repository cap 36");
  });

  test("FG-3934c: an override raises only this checkout's repository, and never lowers another's relaxed guard", async () => {
    const other = "other/target";
    const filing = FILING.replace("gh issue create ", `gh issue create --repo ${other} `);
    const r = await filingGate(filing, {
      projectRoot: tree({ ship: DIRECT, board: { filingsPerRun: 36 } }),
      now: at,
      readExisting: async () => measuredCorpus([]),
      readLedger: () => reserved(30, other),
      appendLedger: () => true,
      readTarget: async () => ({ reading: "NO_PR", branch: "b" }) as never,
      readPlan: { list: () => [] as string[], show: () => null },
      readRemote: () => remote,
      readGrowth: async () => ({ reading: "MEASURED", opened: 40, closed: 31 }),
    });
    // other/target takes no reading, so it is relaxed (100) whatever this
    // checkout's growth or override says: 30 is admitted, and 100 is refused
    // at the relaxed number, not at this checkout's 36.
    expect(r.rows[0].refusal, "this checkout's tightened reading held other/target to 24").toBeNull();
    const full = await filingGate(filing, {
      projectRoot: tree({ ship: DIRECT, board: { filingsPerRun: 36 } }),
      now: at,
      readExisting: async () => measuredCorpus([]),
      readLedger: () => reserved(100, other),
      appendLedger: () => true,
      readTarget: async () => ({ reading: "NO_PR", branch: "b" }) as never,
      readPlan: { list: () => [] as string[], show: () => null },
      readRemote: () => remote,
      readGrowth: async () => ({ reading: "MEASURED", opened: 40, closed: 31 }),
    });
    expect(full.rows[0].refusal).toBe("OVER_CAP");
    expect(full.refusal ?? "").toContain(`repository cap ${REPO_FILINGS_PER_DAY_RELAXED}`);
  });

  test("FG-3791b: at 30 reserved with opened 40 > closed 31, it refuses OVER_CAP naming cap 24", async () => {
    const r = await gate(30, { reading: "MEASURED", opened: 40, closed: 31 });
    expect(r.rows[0].refusal).toBe("OVER_CAP");
    expect(r.refusal ?? "").toContain("repository cap 24 (opened 40 > closed 31 in 24h)");
  });

  test("FG-3791c: opened == closed is not growing: the relaxed guard", async () => {
    const r = await gate(30, { reading: "MEASURED", opened: 31, closed: 31 });
    expect(r.rows[0].refusal, "opened == closed tightened the budget").toBeNull();
    const over = await gate(100, { reading: "MEASURED", opened: 31, closed: 31 });
    expect(over.refusal ?? "").toContain("repository cap 100 (closed 31 ≥ opened 31 in 24h)");
  });

  test("FG-3791e: with no reading taken at all (harness mode) the cap is the relaxed guard", async () => {
    const r = await gate(30, { reading: "MEASURED", opened: 60, closed: 30 }, {});
    expect(r.rows[0].refusal, "the count is never read in harness mode, so it cannot tighten the cap").toBeNull();
    const over = await gate(100, { reading: "MEASURED", opened: 60, closed: 30 }, {});
    expect(over.rows[0].refusal).toBe("OVER_CAP");
    expect(over.refusal ?? "").toContain("repository cap 100 (no trailing-day reading was taken");
  });

  test("FG-3791f: at 24 reserved with opened > closed, it refuses naming cap 24", async () => {
    const r = await gate(24, { reading: "MEASURED", opened: 44, closed: 32 });
    expect(r.rows[0].refusal).toBe("OVER_CAP");
    expect(r.refusal ?? "").toContain("repository cap 24 (opened 44 > closed 32 in 24h)");
  });

  test("FG-3791g: the reservation stage decides against the same cap — a race to 99 is admitted, a race to 100 loses naming cap 100", async () => {
    // The pre-read sees 30 and admits under 100. By the re-read after the
    // intent is appended, 99 or 100 are visible. At 99 the intent's ordinal is
    // 100, within 100 but over 24: a reservation that still compared against 24
    // would lose it, so the admit row is the one that binds the reservation
    // stage. At 100 the ordinal is 101 and both numbers refuse, so that row binds
    // only the number the refusal names.
    const growth: NetGrowthReading = { reading: "MEASURED", opened: 32, closed: 44 };
    const admitted = await gate(30, growth, { ship: DIRECT }, 99);
    expect(admitted.rows[0].refusal, "ordinal 100 of 100 is within the budget").toBeNull();
    const r = await gate(30, growth, { ship: DIRECT }, 100);
    expect(r.rows[0].refusal).toBe("OVER_CAP");
    expect(r.refusal ?? "").toContain("repository cap 100 (closed 44 ≥ opened 32 in 24h)");
  });

  test("FG-3791h: reserveAllowance takes the cap it is given, and a door that passes none gets the stricter 24", () => {
    const attempt = (repoCap: number | undefined) => {
      const ledger = reserved(30);
      return reserveAllowance({ ...ledger[0], key: `mine/${at}/0`, intent: false, run: "mine" }, "mine", {
        now: Date.parse(at),
        append: r => (ledger.push(r), true),
        readLedger: () => ledger,
        cap: 1000,
        budgetKey: ORIGIN,
        ...(repoCap === undefined ? {} : { repoCap }),
      }).outcome;
    };
    expect(attempt(100)).toBe("WON");
    expect(attempt(24)).toBe("LOST");
    expect(attempt(undefined), "a door that passes none gets the lower number").toBe("LOST");
  });

  test("FG-3791i: repoFilingsCap is one decider over the basis", () => {
    const m = (opened: number, closed: number): NetGrowthBasis => ({ reading: "MEASURED", opened, closed, ceiling: true });
    expect(REPO_FILINGS_PER_DAY_RELAXED).toBe(100);
    expect(repoFilingsCap(m(32, 44)).cap).toBe(REPO_FILINGS_PER_DAY_RELAXED);
    expect(repoFilingsCap(m(44, 44)).cap).toBe(REPO_FILINGS_PER_DAY_RELAXED);
    expect(repoFilingsCap(m(45, 44)).cap).toBe(REPO_FILINGS_PER_DAY);
    expect(repoFilingsCap({ reading: "UNMEASURED", why: "x" }).cap).toBe(REPO_FILINGS_PER_DAY);
    expect(repoFilingsCap(null).cap).toBe(REPO_FILINGS_PER_DAY_RELAXED);
    // A row from before ADR-020 (`ceiling: false`) is a reading all the same.
    expect(repoFilingsCap({ reading: "MEASURED", opened: 2, closed: 1, ceiling: false }).cap).toBe(REPO_FILINGS_PER_DAY);
    expect(repoFilingsCap({ reading: "MEASURED", opened: 1, closed: 2, ceiling: false }).cap).toBe(REPO_FILINGS_PER_DAY_RELAXED);
  });
});

/**
 * FG-325..FG-336: the cap's fourth route — `Cannot be a comment: jason-ask` (#3881).
 *
 * A filing declaring `jason-ask` is verified against the repository
 * owner's recorded words and the comment that holds them, and a verified one
 * waives the cap's refusal for ONE filing (#3909): the ask is consumed by the
 * filing that cites it, decided on the post-append re-read. Every row
 * holds the ALLOWANCE fixed — spent, in this run — and varies what the cited
 * comment says, who wrote it, or whether it could be read. FG-326 is the
 * control: a spent allowance with no `jason-ask` is `OVER_CAP`; FG-325 shows a
 * verified ask files past it, FG-334 that the same ask a second time is refused.
 */
describe("FG-325..FG-339: a verified recorded ask waives the cap for one filing", () => {
  let dir: string;
  const at = "2026-12-06T12:00:00.000Z";
  const WORDS = "2. Yes, and make the filing cap adjustable";
  const LINE = `Jason, 2026-12-06: "${WORDS}"`;
  const URL = "https://github.com/hornjason/rungate/issues/3881#issuecomment-7448664804";
  const ASK_DECLARED = DECLARED.replace("out-of-pr-diff", "jason-ask");

  const filing = (declared: string = ASK_DECLARED, cite = `${LINE}\n${URL}`) =>
    `gh issue create --repo hornjason/rungate --title "adjustable filing cap exemption" --body ${shellQuoted(
      `lib/issue-filing-gate.ts needs an exemption. Claim 7.\n\n${declared}\n\n${cite}`,
    )}`;

  const spent = () => [
    {
      at,
      key: `b.1/${at}/0${INTENT_KEY_SUFFIX}`,
      id: "new",
      title: "already filed by this run",
      symptomHash: "h",
      category: "correctness" as const,
      severity: null,
      disposition: "ISSUE" as const,
      refusal: null,
      emitted: false,
      withheldBy: INTENT_PENDING,
      jury: null,
      duplicateOf: [],
      overridden: false,
      refiledAfter: null,
      exemption: "out-of-pr-diff" as const,
      intent: true,
      run: runIdFor(dir).run!,
    },
  ];

  const commentBy =
    (login: string, body: string = `${LINE} (recorded by the helm)\nmore`, createdAt = "2026-12-06T10:00:00Z") =>
    async () => ({ login, body, createdAt });

  const run = (
    cmd: string,
    reader: (ref: { owner: string; repo: string; commentId: number }) => Promise<{ login: string; body: string }>,
    readLedger: () => unknown = spent,
    appended: unknown[] = [],
  ) =>
    filingGate(cmd, {
      projectRoot: dir,
      now: at,
      readExisting: async () => measuredCorpus([]),
      readLedger: readLedger as never,
      appendLedger: row => (appended.push(row), true),
      readTarget: async () => ({ reading: "NO_PR", branch: "b" }) as never,
      readPlan: { list: () => [] as string[], show: () => null },
      readJasonAskComment: reader,
    });

  beforeAll(() => {
    dir = join(scratch, "jason-ask");
    mkdirSync(dir, { recursive: true });
  });

  test("FG-325: at the cap, a verified owner ask is read once and admits the filing past it", async () => {
    const reads: unknown[] = [];
    const appended: any[] = [];
    const r = await run(filing(), async ref => (reads.push(ref), commentBy("hornjason")()), spent, appended);
    expect(r.rows, "one clause").toHaveLength(1);
    expect(r.refusal, "the spent cap does not refuse a verified ask").toBeNull();
    expect(r.rows[0].refusal).toBeNull();
    expect(r.rows[0].emitted).toBe(true);
    expect(r.rows[0].jasonAskBy, "the row names the ask that admitted it").toBe(URL);
    expect(r.note, "the note says the cap was waived and on what").toContain("admitted on the repository owner's recorded ask");
    expect(
      appended.some(a => a.intent === true && a.jasonAskBy === URL),
      "it is still reserved and counted: the intent row carries the ask",
    ).toBe(true);
    expect(r.rows[0].exemption, "the ledger row shows the exemption").toBe("jason-ask");
    expect(reads, "one REST read of the cited comment, once").toMatchObject([
      { owner: "hornjason", repo: "rungate", commentId: 7448664804 },
    ]);
    const under = await run(filing(), commentBy("hornjason"), () => []);
    expect(under.rows[0].refusal, "under the cap a verified ask files normally").toBeNull();
    expect(under.rows[0].jasonAskBy).toBe(URL);
  });

  test("FG-326 CONTROL: the SAME spent allowance without a jason-ask declaration is OVER_CAP, and nothing is read", async () => {
    let reads = 0;
    const r = await run(filing(DECLARED), async () => (reads++, commentBy("hornjason")()));
    expect(r.rows[0].refusal, "the allowance really is spent").toBe("OVER_CAP");
    expect(r.rows[0].jasonAskBy, "the column is present on every row").toBeNull();
    expect(reads, "a filing that does not declare it pays no read").toBe(0);
  });

  test("FG-327: a comment by another account is JASON_ASK_UNVERIFIED, not the cap", async () => {
    const r = await run(filing(), commentBy("someone-else"));
    expect(r.rows[0].refusal).toBe("JASON_ASK_UNVERIFIED");
    expect(r.refusal).toContain("someone-else");
    expect(r.rows[0].emitted).toBe(false);
  });

  test("FG-328: a quote that differs from the comment's first line is JASON_ASK_UNVERIFIED", async () => {
    const r = await run(filing(), commentBy("hornjason", 'Jason, 2026-12-06: "2. No"\nthe rest'));
    expect(r.rows[0].refusal).toBe("JASON_ASK_UNVERIFIED");
    // A comment that merely MENTIONS the line further down does not open with it.
    const r2 = await run(filing(), commentBy("hornjason", `preamble\n${LINE}`));
    expect(r2.rows[0].refusal, "the line must open the comment").toBe("JASON_ASK_UNVERIFIED");
  });

  test("FG-329: a comment that cannot be read is JASON_ASK_UNVERIFIED, never a silent fall back to the cap", async () => {
    const r = await run(filing(), async () => {
      throw new Error("HTTP 404");
    });
    expect(r.rows[0].refusal).toBe("JASON_ASK_UNVERIFIED");
    expect(r.refusal).toContain("could not be read");
  });

  test("FG-330: the pipeline account's comment does NOT count (owner-only), and a declaration with no citation is refused", async () => {
    const piped = await run(filing(), commentBy("rungate-bot"));
    expect(piped.rows[0].refusal, "every agent posts as rungate-bot").toBe("JASON_ASK_UNVERIFIED");
    expect(piped.refusal).toContain("only the owner's own comment");
    let reads = 0;
    const bare = await run(filing(ASK_DECLARED, ""), async () => (reads++, commentBy("hornjason")()));
    expect(bare.rows[0].refusal, "no quoted line and URL, nothing to verify").toBe("JASON_ASK_UNVERIFIED");
    expect(reads).toBe(0);
  });

  test("FG-331: an unreadable ledger still refuses a verified ask", async () => {
    const r = await run(filing(), commentBy("hornjason"), () => null);
    expect(r.rows[0].refusal).toBe("UNMEASURED_CAP");
  });

  test("FG-333: no label carries an UNVERIFIED jason-ask past a waivable refusal, under the cap or at it", async () => {
    // The clause is claimless, so it already carries NO_CLAIM — which
    // `--label arbiter-override` waives. Verification must replace that
    // refusal, not defer to it, or the label lands an unverified ask.
    const claimless = `gh issue create --repo hornjason/rungate --label ${FILING_OVERRIDE_LABEL} --title "adjustable filing cap exemption" --body ${shellQuoted(
      `\`pullRequestCache\` in lib/pr-cache.ts holds 72 entries for 36 hours.\n\n${ASK_DECLARED}\n\n${LINE}\n${URL}`,
    )}`;
    for (const ledger of [() => [], spent] as const) {
      const bad = await run(claimless, commentBy("someone-else"), ledger);
      expect(bad.rows[0].refusal, "the label waives nothing here").toBe("JASON_ASK_UNVERIFIED");
      expect(bad.rows[0].emitted).toBe(false);
      expect(bad.refusal).not.toBeNull();
    }
  });

  test("FG-334: an ask a counted filing already cites admits no second one, however the URL is spelled", async () => {
    const prior = { ...spent()[0], key: "k2", jasonAskBy: URL, emitted: true, intent: false };
    const used = () => [...spent(), prior];
    const again = await run(filing(), commentBy("hornjason"), used);
    expect(again.rows[0].refusal, "the ask is spent: its own refusal, not the cap's").toBe("JASON_ASK_UNVERIFIED");
    expect(again.rows[0].emitted).toBe(false);
    expect(again.refusal).toContain("one ask admits one filing");
    // The same comment, spelled `pull` with the owner in other case: the same ask.
    const respelled = URL.replace("/issues/", "/pull/").replace("hornjason", "HornJason");
    const other = await run(filing(ASK_DECLARED, `${LINE}\n${respelled}`), commentBy("hornjason"), used);
    expect(other.rows[0].refusal, "another spelling of one URL is not another ask").toBe("JASON_ASK_UNVERIFIED");
    // CONTROL: a different comment is a different ask and files past the spent cap.
    const fresh = URL.replace("7448664804", "7448664805");
    const next = await run(filing(ASK_DECLARED, `${LINE}\n${fresh}`), commentBy("hornjason"), used);
    expect(next.rows[0].refusal).toBeNull();
    expect(next.rows[0].emitted).toBe(true);
    // CONTROL: a reservation that was given back consumed nothing.
    const gave = { ...spent()[0], key: "k3#intent", jasonAskBy: URL, emitted: false, intent: true };
    const released = { ...gave, key: "k3#intent#released", intent: false, releases: "k3#intent" };
    const afterRelease = await run(filing(), commentBy("hornjason"), () => [...spent(), gave, released]);
    expect(afterRelease.rows[0].refusal, "a released reservation is not consumption").toBeNull();
    // The shape the hook really writes: VerifyPhaseLock appends the outcome row (emitted, keyed
    // `k4`) at PreToolUse, and FilingIntentRelease gives the intent back later when the command
    // provably sent nothing. The outcome row must not keep the ask spent.
    const outcome = { ...spent()[0], key: "k4", jasonAskBy: URL, emitted: true, intent: false };
    const intent4 = { ...outcome, key: "k4#intent", emitted: false, intent: true };
    const released4 = { ...intent4, key: "k4#intent#released", intent: false, releases: "k4#intent" };
    const afterHookRelease = await run(filing(), commentBy("hornjason"), () => [...spent(), intent4, outcome, released4]);
    expect(afterHookRelease.rows[0].refusal, "an outcome row whose intent was released is not consumption").toBeNull();
    const settled4 = { ...intent4, key: "k4#intent#settled", intent: false, settles: "k4#intent" };
    const afterSettle = await run(filing(), commentBy("hornjason"), () => [...spent(), intent4, outcome, settled4]);
    expect(afterSettle.rows[0].refusal, "a settled filing stays consumed").toBe("JASON_ASK_UNVERIFIED");
    const standing = await run(filing(), commentBy("hornjason"), () => [...spent(), gave]);
    expect(standing.rows[0].refusal, "a standing reservation is").toBe("JASON_ASK_UNVERIFIED");
    // An UNKEYED session: the outcome row has a null key and cannot be linked to its intent by
    // key, so the release has to reach it through the ask.
    const uOutcome = { ...outcome, key: null };
    const uIntent = { ...outcome, key: "unkeyed.77.abcd#intent", emitted: false, intent: true };
    const uReleased = { ...uIntent, key: "unkeyed.77.abcd#intent#released", intent: false, releases: uIntent.key };
    const unkeyedReleased = await run(filing(), commentBy("hornjason"), () => [...spent(), uIntent, uOutcome, uReleased]);
    expect(unkeyedReleased.rows[0].refusal, "an unkeyed outcome row whose intent was released is not consumption").toBeNull();
    const uSettled = { ...uIntent, key: "unkeyed.77.abcd#intent#settled", intent: false, settles: uIntent.key };
    const unkeyedSettled = await run(filing(), commentBy("hornjason"), () => [...spent(), uIntent, uOutcome, uSettled]);
    expect(unkeyedSettled.rows[0].refusal, "an unkeyed settled filing stays consumed").toBe("JASON_ASK_UNVERIFIED");
    const unkeyedStanding = await run(filing(), commentBy("hornjason"), () => [...spent(), uIntent, uOutcome]);
    expect(unkeyedStanding.rows[0].refusal, "an unkeyed standing filing stays consumed").toBe("JASON_ASK_UNVERIFIED");
  });

  test("FG-338: two filings citing one ask cannot both win, whichever process re-reads first (#3909)", () => {
    const AT_MS = Date.parse(at);
    const row = (key: string | null): FilingLedgerRow => ({ ...spent()[0], key, jasonAskBy: URL, intent: false, emitted: false }) as never as FilingLedgerRow;
    const take = (ledger: FilingLedgerRow[], key: string, by: string | null) =>
      reserveAllowance({ ...row(key), jasonAskBy: by } as never, "fg338", {
        now: AT_MS,
        append: r => (ledger.push(r), true),
        readLedger: () => ledger,
        cap: 0,
        repoCap: 0,
        budgetKey: "hornjason/rungate",
      });
    // Sequential: the cap is zero and the first still wins, the second does not.
    const seq: FilingLedgerRow[] = [];
    const first = take(seq, "a/0", URL);
    const second = take(seq, "b/0", URL);
    expect(first.outcome, "a verified ask is not refused by a spent cap").toBe("WON");
    expect(second.outcome === "LOST" && second.scope, "the second filing on one ask loses").toBe("ask");
    // Interleaved: both append before either re-reads. The order is the ledger's.
    const both: FilingLedgerRow[] = [];
    both.push({ ...row("a/0"), key: `a/0${INTENT_KEY_SUFFIX}`, intent: true, origin: "hornjason/rungate" } as never);
    const late = take(both, "b/0", URL);
    expect(late.outcome === "LOST" && late.scope, "the one behind another's standing intent loses").toBe("ask");
    const early = reserveAllowance(row("a/0") as never, "fg338", {
      now: AT_MS,
      append: () => true,
      readLedger: () => [
        { ...row("a/0"), key: `a/0${INTENT_KEY_SUFFIX}`, intent: true } as never,
        { ...row("b/0"), key: `b/0${INTENT_KEY_SUFFIX}`, intent: true } as never,
      ],
      cap: 0,
      repoCap: 0,
      budgetKey: "hornjason/rungate",
    });
    expect(early.outcome, "the earlier intent does not see the later one as spent").toBe("WON");
    // CONTROL: another ask is another allowance.
    const apart: FilingLedgerRow[] = [];
    take(apart, "a/0", URL);
    expect(take(apart, "b/0", URL.replace("7448664804", "7448664805")).outcome).toBe("WON");
    // CONTROL: no ask, and a spent cap, is the cap's refusal (the waiver is the ask's alone).
    const plain: FilingLedgerRow[] = [];
    const none = take(plain, "c/0", null);
    expect(none.outcome === "LOST" && none.scope).toBe("run");
    // An UNKEYED retry: a released unkeyed filing is given back, and the retry's own live intent
    // is not a standing reservation that keeps it counted (round 3).
    const prior: FilingLedgerRow[] = [
      { ...row("unkeyed.1.aaaa"), key: "unkeyed.1.aaaa#intent", intent: true } as never,
      { ...row(null), emitted: true } as never,
      { ...row("unkeyed.1.aaaa"), key: "unkeyed.1.aaaa#intent#released", intent: false } as never,
    ];
    expect(take(prior, "unkeyed.2.bbbb", URL).outcome, "the retry on a given-back unkeyed ask wins").toBe("WON");
    // A settled intent whose outcome row never landed is still consumption: it ran.
    const orphan: FilingLedgerRow[] = [
      { ...row("k9#intent"), intent: true } as never,
      { ...row("k9#intent#settled"), intent: false } as never,
    ];
    const afterOrphan = take(orphan, "k10", URL);
    expect(afterOrphan.outcome === "LOST" && afterOrphan.scope, "a settled intent with no outcome row is consumed").toBe("ask");
  });

  test("FG-339: an ask's identity is its comment, lowercased: spellings agree, non-comments have none (#3909)", () => {
    const id = "hornjason/rungate#7448664804";
    expect(jasonAskIdentity(URL)).toBe(id);
    expect(jasonAskIdentity(URL.replace("/issues/", "/pull/"))).toBe(id);
    expect(jasonAskIdentity(URL.replace("hornjason/rungate", "HornJason/RunGate"))).toBe(id);
    expect(jasonAskIdentity(URL.replace("7448664804", "07448664804"))).toBe(id);
    expect(jasonAskIdentity(URL.replace("7448664804", "7448664805")), "another comment is another ask").not.toBe(id);
    expect(jasonAskIdentity("https://github.com/hornjason/rungate/issues/3881")).toBeNull();
    expect(jasonAskIdentity("not a url")).toBeNull();
  });

  test("FG-336: an ask made on another repository of the same owner is JASON_ASK_UNVERIFIED", async () => {
    const elsewhere = URL.replace("/rungate/", "/some-other-repo/");
    const other = await run(filing(ASK_DECLARED, `${LINE}\n${elsewhere}`), commentBy("hornjason"));
    expect(other.rows[0].refusal).toBe("JASON_ASK_UNVERIFIED");
    expect(other.refusal).toContain("not on the repository being filed to");
  });

  test("FG-335: the cited date must match the comment's creation, and the URL must be the owner's own repository", async () => {
    const stale = await run(filing(), commentBy("hornjason", undefined, "2026-11-20T10:00:00Z"));
    expect(stale.rows[0].refusal).toBe("JASON_ASK_UNVERIFIED");
    expect(stale.refusal).toContain("not created on the quoted date");
    const noDate = await run(filing(), async () => ({ login: "hornjason", body: `${LINE}\nx` }));
    expect(noDate.rows[0].refusal, "an unreadable creation time is unverified").toBe("JASON_ASK_UNVERIFIED");
    const foreign = URL.replace("hornjason", "stranger");
    const other = await run(filing(ASK_DECLARED, `${LINE}\n${foreign}`), commentBy("hornjason"));
    expect(other.rows[0].refusal).toBe("JASON_ASK_UNVERIFIED");
    expect(other.refusal).toContain("not the repository owner's");
  });

  test("FG-332: the citation parse, the declaration token and the refusal text", () => {
    expect(jasonAskCitation(`x\n${LINE} (recorded at ${URL})`)).toMatchObject({
      line: LINE,
      url: URL,
      owner: "hornjason",
      repo: "rungate",
      commentId: 7448664804,
    });
    expect(jasonAskCitation(LINE), "a quote with no URL").toBeNull();
    expect(jasonAskCitation(URL), "a URL with no quote").toBeNull();
    expect(declaredExemption(`${EXEMPTION_PREFIX} jason-ask`)).toBe("jason-ask");
    expect(declaredExemption(`${EXEMPTION_PREFIX} constructor`), "an inherited Object key is no declaration").toBeNull();
    const text = exemptionReason({ reading: "NO_PR", branch: "b" } as never);
    expect(text, "the refusal does not advertise the fourth route to every filer").not.toContain("jason-ask");
  });
});

/**
 * #4890 (lane goal 3, step 3.3; the rungate twin of fleetglass #1929 / #1936): a card whose origin line names a pull request
 * together with its Follow-ups is a runway card, and under #4815 only a high finding becomes work. FindingArbiter is the gate
 * every filing passes, so the refusal lives here and not only in a prep script.
 */
describe("#4890: a filing whose origin is a pull request's Follow-ups names a high finding or is refused", () => {
  const allow = async () => measuredCorpus([]);
  /** An open body quote: each filing below appends its origin lines and closes the quote itself. */
  const BASE =
    'gh issue create --title "zqxjSweepBudget abandons a sweep it started" ' +
    '--body "`zqxjSweepBudget` in lib/zqxj-sweep.ts drops 31 of 44 commands, over 9107 runs. ' +
    `Claim 4.\n\n${SERVES_NONE}\n\n${FORM_SECTIONS}`;
  /** The filing with `lines` appended to its body, and a declared exemption, so COMMENT_INSTEAD clears it. */
  const filing = (lines: string, title?: string) => {
    const cmd = `${BASE}\n\n${lines}\n${EXEMPTION_PREFIX} out-of-pr-diff"`;
    return title === undefined ? cmd : cmd.replace("zqxjSweepBudget abandons a sweep it started", title);
  };
  const adjudicate = (cmd: string) => adjudicateFiling(filingAttempts(cmd)[0], allow);

  test("CONTROL: the fixture with no origin line is ALLOWED, so each refusal below is the new stage", async () => {
    const v = await adjudicate(filing("Source: goal 3, step 3.3."));
    expect(v.refusal).toBeNull();
    expect(v.outcome).toBe("ALLOW");
  });

  test.each([
    ["a Source line: PR's Follow-ups", "Source: PR #902's Follow-ups."],
    ["a Source line: lists under Follow-ups", "Source: PR #902 lists the gap under Follow-ups."],
    ["a Source line: follow-up of PR", "Source: follow-up of PR #902."],
    ["a Source line: follow up spaced, pull request spelled out", "Source: a follow up of pull request #902."],
    ["a Source line: no space after PR, upper case", "Source: PR#902 FOLLOW-UPS."],
    ["a bold, listed Source line", "- **Source:** PR #902's Follow-ups."],
  ])("%s is refused RUNWAY_FOLLOW_UP", async (_name, line) => {
    const v = await adjudicate(filing(line));
    expect(v.refusal).toBe("RUNWAY_FOLLOW_UP");
    expect(v.outcome).toBe("REFUSE");
  });

  test("the Cannot-be-a-comment line is read as an origin line, after its token", async () => {
    const cmd = `${BASE}\n\n${EXEMPTION_PREFIX} out-of-pr-diff, and PR #902 lists the gap under Follow-ups."`;
    expect((await adjudicate(cmd)).refusal).toBe("RUNWAY_FOLLOW_UP");
  });

  test("the title is read where the exemption is read", async () => {
    const cmd = filing("Source: goal 3, step 3.3.", "Source: PR #902's Follow-ups: zqxjSweepBudget abandons a sweep it started");
    expect((await adjudicate(cmd)).refusal).toBe("RUNWAY_FOLLOW_UP");
  });

  test("the refusal quotes the sentence, names #4815's route and tells the filer to reword", async () => {
    const v = await adjudicate(filing("Source: PR #902's Follow-ups."));
    expect(v.reason).toContain("PR #902's Follow-ups.");
    expect(v.reason).toContain("Noted");
    expect(v.reason).toContain("docs/review-notes.md");
    expect(v.reason).toContain("High:");
    expect(v.reason).toContain("reword");
    expect(v.reason).toContain("#4815");
  });

  test("a High line naming the finding's impact admits it, and only a body line does", async () => {
    const high = "High: wrong behavior, FindingArbiter admits it at lib/issue-filing-gate.ts when a run files it.";
    const pass = await adjudicate(filing(`Source: PR #902's Follow-ups.\n${high}`));
    expect(pass.refusal).toBeNull();
    expect(pass.outcome).toBe("ALLOW");
    const inTitle = filing("Source: goal 3, step 3.3.", `Source: PR #902's Follow-ups.\n${high}\nzqxjSweepBudget abandons a sweep`);
    expect((await adjudicate(inTitle)).refusal, "a High line in the title passes nothing").toBe("RUNWAY_FOLLOW_UP");
    const british = await adjudicate(filing("Source: PR #902's Follow-ups.\nHigh: wrong behaviour, it admits a low card when a run files it."));
    expect(british.refusal, "the issue's own spelling passes").toBeNull();
    const bare = await adjudicate(filing("Source: PR #902's Follow-ups.\nHigh: it matters."));
    expect(bare.refusal, "a High line naming none of the four impacts passes nothing").toBe("RUNWAY_FOLLOW_UP");
  });

  test.each([
    ["a goal card", "Source: goal 3, step 3.3."],
    ["a split successor", "Source: split from PR #902."],
    ["a pull request mentioned without its Follow-ups", "Source: PR #902 changed other files."],
    ["two sentences, each naming only one of them", "Source: Nothing here is a follow-up. PR #902 changes other files."],
  ])("%s is admitted", async (_name, line) => {
    const v = await adjudicate(filing(line));
    expect(v.refusal).toBeNull();
    expect(v.outcome).toBe("ALLOW");
  });

  test("prose that quotes the label mid-line opens no origin line, and a line outside Source reads as body", async () => {
    const v = await adjudicate(filing("The Source: label of PR #902's Follow-ups is quoted here, not used.\nNote: PR #902's Follow-ups."));
    expect(v.refusal).toBeNull();
  });

  test("Known limit (asaCommandCenter #3043): a negated sentence still refuses, by design", async () => {
    const v = await adjudicate(filing("Source: PR #902's Follow-ups list other gaps, not the subject."));
    expect(v.refusal).toBe("RUNWAY_FOLLOW_UP");
  });

  test("no label waives it", () => {
    expect(waivableRefusal("RUNWAY_FOLLOW_UP")).toBe(false);
  });

  test("the override label does not carry a runway card past an earlier WAIVABLE refusal (NO_CLAIM first)", async () => {
    // Claimless, so NO_CLAIM (waivable) is the first refusal and the runway stage never runs; the label must still not post it.
    const cmd = filing("Source: PR #902's Follow-ups.").replace(" Claim 4.", "");
    const unlabelled = await adjudicate(cmd);
    expect(unlabelled.refusal, "control: the earlier stage is the one that fires").toBe("NO_CLAIM");
    const r = await filingGate(`${cmd} --label ${FILING_OVERRIDE_LABEL}`, {
      projectRoot: scratch,
      readExisting: async () => measuredCorpus([]),
    });
    expect(r.rows[0].overridden, "the label waived nothing").toBe(false);
    expect(r.rows[0].emitted, "so nothing reached the tracker").toBe(false);
    // Control, one axis: the same claimless card without the runway line IS waived (FG-88), so the label is still honoured.
    const clean = filing("Source: goal 3, step 3.3.").replace(" Claim 4.", "");
    const ok = await filingGate(`${clean} --label ${FILING_OVERRIDE_LABEL}`, {
      projectRoot: scratch,
      readExisting: async () => measuredCorpus([]),
    });
    expect(ok.rows[0].overridden, "control: the label still waives a non-runway card").toBe(true);
  });
});

describe("#5154: a gh issue create inside a shell loop is refused before it runs", () => {
  // Out of scope, and not covered: a create run through `xargs`, `find -exec` or `parallel`, or
  // from a function called in a loop. The issue names `for`, `while` and `until`.
  const LOOPS = [
    `for f in a.md b.md; do gh issue create --title t --body-file "$f"; done`,
    `for f in a.md b.md; do gh issue create --repo hornjason/rungate --title t --body-file "$f"; done`,
    `while read f; do gh issue create --title t --body-file "$f"; done < list`,
    `R=hornjason/rungate; for f in a.md b.md; do gh issue create --repo "$R" --title t --body-file "$f"; done`,
    `until false; do gh issue create --repo hornjason/rungate --title t --body-file a.md; done`,
    `bash -c 'for f in a b; do gh issue create --title t --body-file "$f"; done'`,
    `for f in a b; do bash -c 'gh issue create --title t --body-file a.md'; done`,
    `for ((i=0;i<3;i++)); do gh issue create --title t --body-file a.md; done`,
    `select f in a b; do gh issue create --title t --body-file a.md; break; done`,
  ];
  const SINGLE = `gh issue create --title t --body-file a.md`;
  const TWO = `gh issue create --repo hornjason/rungate --title t --body-file a.md; gh issue create --repo hornjason/rungate --title u --body-file b.md`;
  const AND = `gh issue create --repo hornjason/rungate --title t --body-file a.md && gh issue create --repo hornjason/rungate --title u --body-file b.md`;

  for (const cmd of LOOPS) {
    test(`refused with the one-sentence remedy: ${cmd}`, async () => {
      const r = await filingGate(cmd, { projectRoot: tmpdir() });
      expect(r.refusal).toBe(LOOP_FILING_REFUSAL);
      expect(r.rows, "refused before any clause was adjudicated").toEqual([]);
    });
  }

  test("the refusal names the remedy", () => {
    expect(LOOP_FILING_REFUSAL).toContain("its own `gh issue create` with a literal `--repo` and its own `--body-file`");
  });

  test("CONTROL: one create and two literal creates joined by ; or && read as on main", async () => {
    expect(filingAttempts(SINGLE)).toHaveLength(1);
    expect(filingAttempts(TWO)).toHaveLength(2);
    expect(filingAttempts(AND)).toHaveLength(2);
    for (const cmd of [SINGLE, TWO, AND]) {
      expect(loopedCreate(cmd), cmd).toBe(false);
      const r = await filingGate(cmd, { projectRoot: tmpdir() });
      expect(r.refusal ?? "", cmd).not.toBe(LOOP_FILING_REFUSAL);
    }
  });

  test("CONTROL: a loop that creates no issue, and a create beside a loop, are not refused", () => {
    expect(loopedCreate(`for f in a b; do echo "$f"; done`)).toBe(false);
    expect(loopedCreate(`for f in a b; do echo "$f"; done; gh issue create --title t --body-file a.md`)).toBe(false);
    expect(loopedCreate(`echo 'for f in a; do gh issue create; done'`)).toBe(false);
    // the word list runs once, so a create there is one filing
    expect(loopedCreate(`for f in $(gh issue create --title t --body-file a.md); do echo "$f"; done`)).toBe(false);
  });

  test("#5165: a heredoc or herestring fed to a shell the loop runs reads as looped", () => {
    const create = "gh issue create --title t --body-file a.md";
    for (const cmd of [
      `for f in a b; do bash <<'EOF'\n${create}\nEOF\ndone`,
      `for f in a b; do bash -s "$f" <<EOF\n${create}\nEOF\ndone`,
      `for f in a b; do bash <<< '${create}'; done`,
      `for f in a b; do sudo -n bash -s "$f" <<'EOF'\n${create}\nEOF\ndone`,
      `while read f; do /bin/sh <<'EOF'\n${create}\nEOF\ndone < list`,
      `for f in a b; do bash -eo pipefail <<'EOF'\n${create}\nEOF\ndone`,
      `for f in a b; do bash -eO extglob -s "$f" <<'EOF'\n${create}\nEOF\ndone`,
      `for f in a b; do bash -oe pipefail <<'EOF'\n${create}\nEOF\ndone`,
    ]) expect(loopedCreate(cmd), cmd).toBe(true);
  });

  test("#5165 CONTROL: only the heredoc of the shell the loop runs is looped", () => {
    const create = "gh issue create --title t --body-file a.md";
    for (const cmd of [
      `for f in a; do bash -c true; done; bash <<'EOF'\n${create}\nEOF`,
      `for f in a b; do bash < "$f"; done; bash <<'EOF'\n${create}\nEOF`,
      `for f in a b; do bash scripts/check.sh "$f" <<'EOF'\n${create}\nEOF\ndone`,
      `for f in a b; do bash -c 'cat' <<'EOF'\n${create}\nEOF\ndone`,
      `for f in a b; do bash <<'EOF' < "$f"\n${create}\nEOF\ndone`,
      `for f in a b; do cat <<'EOF'\n${create}\nEOF\ndone`,
      `for f in a b; do echo "$f"; done; bash <<'EOF'\n${create}\nEOF`,
      `for f in a b; do cat <<'EOF' | grep x\n${create}\nEOF\ndone`,
      `for f in a b; do cat <<'EOF' | bash < "$f"\n${create}\nEOF\ndone`,
      `for f in a b; do push <<'EOF'\n${create}\nEOF\ndone`,
      `cat <<'EOF' | bash\n${create}\nEOF`,
      `for f in a b; do cat "$f" <<'EOF'\n${create}\nEOF\ndone`,
      `for f in a b; do grep -q "$f" <<'EOF'\n${create}\nEOF\ndone`,
      `for f in a b; do tee "$f" <<'EOF'\n${create}\nEOF\ndone`,
    ]) expect(loopedCreate(cmd), cmd).toBe(false);
  });

  test("#5165: a -c is read by the program it belongs to, not by a name list", () => {
    const create = "gh issue create --title t --body-file a.md";
    for (const cmd of [
      `for f in a b; do "$SHELL" -c '${create}'; done`,
      `for f in a b; do sg group -c '${create}'; done`,
      `for f in a b; do timeout 5 bash -c '${create}'; done`,
      `for f in a b; do env A=1 sg group -c '${create}'; done`,
    ]) expect(loopedCreate(cmd), cmd).toBe(true);
    for (const cmd of [
      `for f in a b; do grep -c 'gh issue create' "$f"; done`,
      `for f in a b; do timeout 5 grep -c 'gh issue create' "$f"; done`,
      `for f in a b; do nice -n 5 env A=1 wc -c 'gh issue create' "$f"; done`,
    ]) expect(loopedCreate(cmd), cmd).toBe(false);
  });

  test("#5165: the refusal reaches the gate for each new reading", async () => {
    const create = "gh issue create --title t --body-file a.md";
    for (const cmd of [`for f in a b; do bash -s "$f" <<'EOF'\n${create}\nEOF\ndone`, `for f in a b; do sg g -c '${create}'; done`]) {
      const r = await filingGate(cmd, { projectRoot: tmpdir() });
      expect(r.refusal, cmd).toBe(LOOP_FILING_REFUSAL);
    }
  });

  // #5172: a generated row per shape. Each LOOPED shape is a create that a shell in a loop runs;
  // each ADMITTED shape has the same loop and a body that only MENTIONS the create.
  const CREATE_5172 = "gh issue create --title t --body-file a.md";
  const loopOf = (body: string) => `for f in a b; do ${body}\ndone`;
  const heredoc = (head: string, text = CREATE_5172) => `${head} <<'EOF'\n${text}\nEOF`;

  test("#5172: a heredoc that reaches a shell through a pipeline or a group reads as looped", () => {
    for (const cmd of [
      loopOf(`cat <<'EOF' | sed s/x/x/ | bash\n${CREATE_5172}\nEOF\n`),
      loopOf(`{ cat; } <<'EOF' | bash\n${CREATE_5172}\nEOF\n`),
      loopOf(`{ cat | bash; } <<'EOF'\n${CREATE_5172}\nEOF\n`),
      loopOf(`cat <<'EOF' | { bash; }\n${CREATE_5172}\nEOF\n`),
      loopOf(`cat <<'EOF' | cat | cat | bash -s "$f"\n${CREATE_5172}\nEOF\n`),
      loopOf(`( cat | bash ) <<< '${CREATE_5172}'`),
      `for f in a b; do cat <<< '${CREATE_5172}' | bash; done`,
      `while read f; do { cat | bash; } <<'EOF'\n${CREATE_5172}\nEOF\ndone < list`,
      loopOf(`{ cat <<'EOF'\n${CREATE_5172}\nEOF\n} | bash`),
      loopOf(`( cat <<'EOF'\n${CREATE_5172}\nEOF\n) | bash`),
      `for f in a; do for g in c; do cat <<'EOF'; done | bash\n${CREATE_5172}\nEOF\ndone`,
      `for f in a b; do cat <<'EOF' | bash\n${CREATE_5172}\nEOF\ndone`,
    ]) expect(loopedCreate(cmd), cmd).toBe(true);
  });

  test("#5172 CONTROL: a pipeline or group the loop does not run, or whose shell reads another stdin, is not looped", () => {
    for (const cmd of [
      `cat <<'EOF' | sed s/x/x/ | bash\n${CREATE_5172}\nEOF`,
      `{ cat | bash; } <<'EOF'\n${CREATE_5172}\nEOF`,
      loopOf(`cat <<'EOF' | sed s/x/x/ | bash < "$f"\n${CREATE_5172}\nEOF\n`),
      loopOf(`cat <<'EOF' | sed s/x/x/ | bash -c true\n${CREATE_5172}\nEOF\n`),
      loopOf(`cat <<'EOF' | sed s/x/x/ | grep x\n${CREATE_5172}\nEOF\n`),
      loopOf(`{ cat; } <<'EOF' | grep x\n${CREATE_5172}\nEOF\n`),
      loopOf(`{ cat; } <<'EOF'\n${CREATE_5172}\nEOF\n`),
      loopOf(`{ bash < "$f"; } <<'EOF'\n${CREATE_5172}\nEOF\n`),
      `for f in a b; do echo "$f"; done | bash <<'EOF'\n${CREATE_5172}\nEOF`,
    ]) expect(loopedCreate(cmd), cmd).toBe(false);
  });

  test("#5172: the shell a wrapper with a value flag runs reads its stdin, and any shell spelling counts", () => {
    for (const head of [
      `sudo -u "$u" bash`,
      `timeout "$t" bash`,
      `sudo -u bob bash`,
      `sudo -ubob bash`,
      `sudo --user bob bash`,
      `env -u X bash`,
      `env -u X -i A=1 bash -s`,
      `timeout -s KILL 5 bash -s`,
      `timeout --signal=KILL 5 bash`,
      `nice -n 5 sudo -g wheel -u root bash`,
      `"$SHELL"`,
      `\${SHELL}`,
      `ksh93`,
      `rbash`,
      `/usr/bin/mksh`,
      `sudo -u grep bash`,
      `env -u head bash`,
    ]) expect(loopedCreate(loopOf(heredoc(head))), head).toBe(true);
  });

  test("#5172: a wrapper's value spelled as a counter's name does not hide the -c it belongs to", () => {
    for (const head of [`sudo -u grep bash -c`, `env -u head bash -c`, `timeout -s KILL 5 bash -c`, `sudo -u "$u" sg g -c`, `sudo -u cut bash -ec`]) {
      expect(loopedCreate(loopOf(`${head} '${CREATE_5172}'`)), head).toBe(true);
    }
    for (const head of [`sudo -u bash grep -c`, `env -u bash wc -c`, `timeout -s KILL 5 grep -c`]) {
      expect(loopedCreate(loopOf(`${head} 'gh issue create' "$f"`)), head).toBe(false);
    }
  });

  test("#5172 CONTROL: a command that only takes the text on stdin is not a shell, whatever it is wrapped in", () => {
    for (const head of [
      `cat "$f"`,
      `grep -q "$f"`,
      `tee "$f"`,
      `sudo -u bob cat "$f"`,
      `sudo -u bash tee "$f"`,
      `env -u X cat "$f"`,
      `timeout "$t" tee "$f"`,
      `timeout -s KILL 5 cat`,
      `rsh host`,
      `bash scripts/check.sh "$f"`,
      `sudo -u bob bash scripts/check.sh "$f"`,
      `env -u X bash -c true`,
    ]) expect(loopedCreate(loopOf(heredoc(head))), head).toBe(false);
    expect(loopedCreate(loopOf(`sudo -u bob bash <<'EOF' < "$f"\n${CREATE_5172}\nEOF\n`))).toBe(false);
  });

  test("#5172: the refusal reaches the gate for a pipeline, a group and a wrapper", async () => {
    for (const cmd of [
      loopOf(`cat <<'EOF' | sed s/x/x/ | bash\n${CREATE_5172}\nEOF\n`),
      loopOf(heredoc(`sudo -u "$u" bash`)),
    ]) {
      const r = await filingGate(cmd, { projectRoot: tmpdir() });
      expect(r.refusal, cmd).toBe(LOOP_FILING_REFUSAL);
    }
  });
  test("CONTROL: -c of a non-shell (grep -c) naming the create text in a loop is a count, not a filing", () => {
    expect(loopedCreate(`for f in a b; do grep -c 'gh issue create' "$f"; done`)).toBe(false);
    expect(loopedCreate(`for f in a b; do eval 'gh issue create --title t --body-file a.md'; done`)).toBe(true);
  });

  test("round 2: a command runner's -c is read, a shell named after the flag is not, a heredoc outside the loop stays single", () => {
    expect(loopedCreate(`for f in a b; do flock /tmp/l -c "gh issue create --title t --body-file a.md"; done`)).toBe(true);
    expect(loopedCreate(`for f in a b; do su -c "gh issue create --title t --body-file a.md"; done`)).toBe(true);
    expect(loopedCreate(`for f in a b; do grep -c 'gh issue create' sh; done`)).toBe(false);
    // CONTROL: a looped shell that runs a script file or -c does not feed the later heredoc
    expect(loopedCreate(`for f in a; do bash -c true; done; bash <<'EOF'\ngh issue create --title t --body-file a.md\nEOF`)).toBe(false);
    expect(loopedCreate(`for f in a; do bash scripts/check.sh "$f"; done; bash <<'EOF'\ngh issue create --title t --body-file a.md\nEOF`)).toBe(false);
  });
});
