/**
 * Adjudicate a `gh issue create` BEFORE it becomes an issue (#1261).
 *
 * ## The gap this closes
 *
 * `lib/finding-arbiter.ts`, `lib/finding-jury.ts` and
 * `scripts/arbitrate-finding.ts` decide whether a finding is worth filing.
 * All three are built and tested. Measured on `origin/main` at `3969cdae`:
 * `hooks/VerifyPhaseLock.hook.ts` contained **zero** references to either
 * `arbiter` or `arbitrate`, and the only mention of the CLI anywhere in the
 * tree is `package.json`'s `files[]` — the line that *publishes* it. So the
 * adjudicator existed and nothing on the filing path called it, which is
 * #1241's defect ("a library function with no production caller is not
 * shipped, however well tested") standing in front of the mechanism that is
 * supposed to control the intake rate of the whole backlog.
 *
 * What the chokepoint gated on instead was whether the agent had typed
 * `--label follow-up`. That is a test that somebody typed a string, not a
 * test that a finding earned a filing, and every agent who wants to file
 * learns to type it.
 *
 * ## Only two stages are decidable here, and that is on purpose
 *
 * `arbitrate` runs five stages. Three of them cannot run at a PreToolUse
 * hook: there is no verifier group to convene, no PR whose changed files
 * would make `Pre-existing` decidable, and no branch to scope against.
 * `arbitrate` says so itself — `votes === undefined` is `UNMEASURED`, so
 * calling it from here would refuse every filing for a reason that is about
 * the hook and not about the finding.
 *
 * So this runs the two stages that ARE decidable from a command line and an
 * issue list, through the arbiter's own bindings rather than new ones:
 *
 * | stage | question | binding | on failure |
 * |---|---|---|---|
 * | category | is it the kind we post at all? | `classifyCategory` + `DROPPED_CATEGORIES` | `DROPPED_CATEGORY` |
 * | dedupe | is this new? | `duplicateCollisions` | `DUPLICATE` |
 *
 * Category first, because it is free and the dedupe costs a `gh issue list`.
 * That is `arbitrate`'s own cost-order doctrine, applied to a different pair
 * of instruments. It is also the pair #1261 asks for in those words — *the
 * blog's mechanism is about duplicates and already-known, which is
 * measurable* — and the reason there is deliberately **no severity gate and
 * no worthiness score** here.
 *
 * ## UNMEASURED: where the issue and the lane brief disagreed, and why
 *
 * Stated because the two instructions this was built from point in opposite
 * directions and a reader will otherwise assume one of them was missed.
 *
 * - #1261's body: *"Anything unreadable → allow and annotate, do not refuse:
 *   a broken adjudicator must not become a gag on the tracker."*
 * - The lane brief: *"An arbiter that cannot run is UNMEASURED, not a pass.
 *   Do not fall through to allowing the filing silently. Say which state you
 *   are in."*
 *
 * They are reconcilable and the resolution is the word *silently*. The
 * **decider** is fail-closed: `adjudicateFiling` never reports `ALLOW` for a
 * reading it did not take — `UNMEASURED` is its own outcome value and is
 * never collapsed into a pass. That is the shape of `resolveThroughLinks` in
 * `lib/bash-write-guard.ts`, whose `catch` returns a distinct "cannot be
 * resolved" rather than a missing one. The **policy** over that outcome is
 * allow, announce it on `systemMessage`, and write the row to the ledger
 * marked `UNMEASURED` so it is countable afterwards.
 *
 * The issue is right about the direction and the argument is worth keeping:
 * this runs on a PreToolUse hook with no retry, so a fail-closed `gh issue
 * list` timeout gags the tracker on a network hiccup, which is strictly worse
 * than the status quo it replaces. The brief is right that a silent
 * fall-through is how a guard rots. Doing both costs one extra outcome value.
 *
 * ## WHAT THIS DOES NOT COVER
 *
 * - **Anything that is not Bash.** `curl` against the REST API, the GitHub
 *   MCP tools and a filing from another machine never reach a PreToolUse hook
 *   on Bash. `lib/issue-create-override.ts` lists the rest of that boundary
 *   and it is unchanged here; this file adds a second question at the same
 *   chokepoint, not a wider one.
 * - **A body passed as `--body-file` that cannot be READ** — absent,
 *   oversized, or stdin. The file itself is now opened and adjudicated
 *   (#1300); only a genuine failure to read it is `UNMEASURED`.
 *
 *   This entry used to say that *every* `--body-file` was UNMEASURED, which
 *   was true, documented, and much larger than it sounds: across the last 300
 *   issues on this tracker, 300 have bodies over five lines and 283 exceed
 *   2,000 characters, so the exempted class was in practice the whole
 *   population — and the gate adjudicated the short filings while waving
 *   through the long ones. Worth keeping as a worked instance of the second
 *   shape in `.claude/rules/checks-must-be-able-to-fail.md`: the limitation
 *   was stated plainly and still hid its own size, because nothing had
 *   measured how much of the input it covered. **A declared limitation is not
 *   a priced one.**
 * - **Whether a refusal was right.** The ledger records what was adjudicated,
 *   not what the outcome should have been. It supplies the left-hand side of
 *   that join and nothing more, exactly as `CandidateRecord` says of itself.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "fs";
import { homedir } from "os";
import { spawnSync } from "child_process";
import { commandNamesHook } from "./hook-trees";
import { dirname, join, resolve } from "path";

import { githubSlugFromRemoteUrl, resolveRepoSlug } from "./branch-cleanup";
import { answerableIds, criterionAnswer, NAMES_NONE, specCriteriaIn, type SpecSweep } from "./board-mirror";
import {
  createGitHubClient,
  listIssueCommentRows,
  listOpenIssues,
  listPRs,
  parseOwnerRepo,
  TRUSTED_ASSOCIATIONS,
  WORKFLOW_BOT_LOGIN,
  type GitHubClient,
  type OpenIssue,
  type OpenIssuePage,
} from "./github";
import { RELEASE_ISSUE_TITLE } from "./closing-reference-audit";
import { closedIssueCounts, PLANNED_ISSUE_FOOTER, readPlannedIssue, SUCCESSOR_ISSUE_MARKER, trustedAuthored } from "./issue-decomposition";
import { branchOf, toplevel } from "./launch-base";
import { CLOSING_REFERENCE } from "./commit-subject";
import { readWorktreeRemote, repoSlug, type RemoteReading } from "./worktree-repo";
import {
  duplicateCollisions,
  symptomHash,
  symptomKeys,
  UNFILED_ID,
  type ArbiterRefusal,
  type Finding,
  type WithheldBy,
} from "./finding-arbiter";
import {
  classifyCategory,
  DROPPED_CATEGORIES,
  type Disposition,
  type FindingCategory,
  type JuryReading,
  type Severity,
} from "./finding-jury";
import {
  apiFilingRepo,
  apiRestFields,
  clauses,
  filingDirectory,
  commandArguments,
  createsIssue,
  flagValues,
  graphqlDocument,
  graphqlVariables,
  labelValues,
  loopedCreate,
  unreadableFiling,
} from "./issue-create-override";
import { headingFor, ISSUE_SECTIONS, missingSections, requiredSections } from "./issue-shape";
import { readFences } from "./markdown-fence";
import { readSuccessDoc, successClaimNumbers, UNREADABLE as SUCCESS_UNREADABLE } from "./success-doc";
import { asIssueFiles, attachFileComments, declaredFiles, type IssueComment as FileComment, markerLines, needsCommentRead, overlapNote } from "./issue-file-overlap";
import { gitSource, plannedFiling, type PlanSource } from "./filing-plan";
import { resolveShipPolicy, type ShipPolicy } from "./ship-mode";
import {
  CommittedConfigUnreadable,
  COMMITTED_READ_TIMEOUT_MS,
  committedConfig,
  gitCommittedFiles,
  readCommittedConfig,
  remoteMainCommit,
  type CommittedConfigReading,
  type CommittedFiles,
  type RemoteMain,
} from "./config-loader";
import { queueLabelIn, readFilingOverrideLabel } from "./config-readers";

// The heading that opens the files section: read from issue-shape, the one decider of section names.
const FILES_HEADING = headingFor(ISSUE_SECTIONS.find((x) => x.id === "files")!);

/**
 * What a criterion successor supplied: its text after the marker paragraph and
 * before the template sections every successor shares, line endings read as
 * `readPlannedIssue` reads them. `null` when that text cannot be told from the
 * template (no blank line after the marker paragraph, or no files heading): as
 * for a planned row, such a body is reported unread and never compared whole.
 */
function successorRow(body: string): string | null {
  const text = body.replace(/\r\n?/g, "\n");
  const blank = text.indexOf("\n\n");
  if (blank < 0) return null;
  const lines = text.slice(blank + 2).split("\n");
  const at = lines.findIndex((l) => l.trim() === FILES_HEADING);
  return at < 0 ? null : lines.slice(0, at).join("\n");
}

/**
 * The label that waives this gate — `board.filingOverrideLabel`, or `null`.
 *
 * Separate from `OVERRIDE_LABELS`, which waives the VERIFY-phase lock. The
 * two gates answer different questions about the same command — *should you
 * be filing right now* and *is this finding worth filing* — and one label
 * waiving both would make it impossible to count how often each was
 * overridden, which is the measurement #1261 exists to start.
 *
 * **Config, not a constant** (SC-2735). It was `FILING_OVERRIDE_LABEL`, so
 * the library chose every consumer's waiver token. `null` means NO waiver
 * exists — absent, blank, non-string and unparseable alike — because a
 * built-in name substituted for absent config would open the gate in every
 * repository that never declared one.
 *
 * **It takes a THUNK for the reason `queueLabelFor` does**: the read is a
 * bare `JSON.parse` underneath, and evaluated as an argument expression a
 * malformed config would throw straight out of a PreToolUse hook.
 */
export function filingOverrideLabelFor(load: () => string | null): string | null {
  try {
    return load();
  } catch {
    return null;
  }
}

/**
 * The refusals no label waives, each with the sentence saying why.
 *
 * **One object, because the membership and the explanation are one fact.**
 * They were two: a predicate listing the refusals and a message composing
 * the sentence, which is the two-deciders shape
 * `.claude/rules/checks-must-be-able-to-fail.md` names — and the drift was
 * already live, because the shared sentence said *"an accounting of what
 * this run has already filed"* over every member, which is true of the cap
 * and false of a missing declaration. A reader told the wrong reason stops
 * believing the refusal.
 *
 * The common property is not severity and not policy preference: **the label
 * answers a claim ABOUT a finding, and none of these makes one.** A count
 * does not, a missing count does not, and an absent declaration does not —
 * it reports a fact about the COMMAND, which the agent fixes by writing one
 * line rather than by arguing.
 *
 * `COMMENT_INSTEAD` joined on 2026-10-25, and it is the one that was costing
 * something. It is the comment DEFAULT, and the default was waivable by a
 * label the refusal itself told the agent to use — *"If this one genuinely
 * is the exception, re-run with --label arbiter-override"* — four lines
 * under the text explaining that the list of exceptions is closed. So the
 * closed list had a fourth member, spelled in the refusal that enforced it,
 * and `arbiter-override` was already on 7 of the 140 issues filed in the two
 * days before the gate shipped: the token was in circulation before there
 * was anything to override.
 *
 * Nothing legitimate is lost. The declarations remain, cost one line,
 * and a filing carrying one still goes through — `FG-176` is that control.
 * What is removed is the route that beats the gate by making the filing
 * WORSE: delete the declaration, add the label.
 */
export const UNWAIVABLE_REFUSALS: Partial<Record<ArbiterRefusal, string>> = {
  OVER_CAP:
    "It answers a claim about a finding, and this refusal makes none — it is an " +
    "accounting of what this run has already filed.",
  UNMEASURED_CAP:
    "It answers a claim about a finding, and this refusal makes none — the run's " +
    "allowance could not be counted, which no argument about the finding changes.",
  JASON_ASK_UNVERIFIED:
    "It answers a claim about a finding, and this refusal makes none — the filing " +
    "declared that the repository owner asked for it, and the recorded ask could not be verified.",
  COMMENT_INSTEAD:
    "It answers a claim about a finding, and this refusal makes none — it reports " +
    "that no declaration was given. Write one of the three, or post the comment.",
  RUNWAY_FOLLOW_UP:
    "It answers a claim about a finding, and this refusal makes none — it reports " +
    "that the card's origin is a pull request's Follow-ups. Name a high finding on a High line, or answer a low one Noted.",
};

/**
 * Does the filing-override label waive this refusal?
 *
 * **ONE binding, and it exists because there were briefly two.** `filingGate`
 * decided it when it chose whether the label overrides, and `refusalMessage`
 * decided it again when it chose whether to offer the label — two deciders
 * over one question, behaviourally one decider with a spare. They disagreed
 * the moment the cap landed: the gate made `OVER_CAP` unwaivable and the
 * message went on closing with *"re-run with --label arbiter-override"*, so
 * the one refusal no label could open was also the one advertising the
 * bypass. Found by the AI review of PR #1597.
 *
 * Derived from `UNWAIVABLE_REFUSALS` rather than restating its membership,
 * so a refusal added there cannot be waivable here.
 */
export function waivableRefusal(refusal: ArbiterRefusal | null): boolean {
  return refusal === null || !(refusal in UNWAIVABLE_REFUSALS);
}

/**
 * How many claims `SUCCESS.md` states under "Done, for the harness".
 *
 * A constant and not a read, because this decision runs inside a hook from an
 * arbitrary working directory and a gate that needs I/O to decide is a gate
 * that fails open when the I/O does. `test/issue-filing-gate.test.ts` binds it
 * to the file — add a claim to `SUCCESS.md` and the suite goes red until this
 * number follows.
 */
export const SUCCESS_CLAIM_COUNT = 7;

/**
 * Which `SUCCESS.md` claim a filing says it moves, or `null` for none.
 *
 * `CLAUDE.md` has required this since the file was written — *"before filing
 * an issue … say which claim it moves. Something that moves none of them is
 * cleanup and should say so rather than borrowing urgency."* It was prose, so
 * nothing executed it, and the tracker grew faster than it drained: measured
 * across 2026-10-23, open issues went 53 → 52 → 55 while the close rate fell
 * from 11/h to 7/h. A backlog that is an output of the review loop cannot be
 * drained by closing faster.
 *
 * The number is BOUNDED rather than merely shaped. `Claim 99` would otherwise
 * satisfy a gate whose whole content is "name one", which is the hole any
 * format-only check has — see `.claude/rules/checks-must-be-able-to-fail.md`
 * on assertions that hold vacuously.
 *
 * Deliberately NOT accepted: a bare `#4`, which is an issue number far more
 * often than a claim, and `SC-4`, which is a success criterion and a different
 * register entirely. The word has to be there.
 */
export function namedClaim(text: string, claims: ClaimReading = OWN_CLAIMS): number | null {
  const valid = claimNumbers(claims);
  for (const m of text.matchAll(/\bclaims?\s*#?\s*(\d+)/gi)) {
    const n = Number(m[1]);
    if (valid.includes(n)) return n;
  }
  return null;
}

/**
 * The claims a filing may name — #2317. In a consumer they are the consumer's
 * OWN `SUCCESS.md`, not this repository's seven: `Claim <1-7>` named claims
 * that live in a different repository, and a consumer whose claims were still
 * the template's TODO had no honest claim to name and was not told why.
 *
 * - `claims`: the filled claims, by number.
 * - `unwritten`: a SUCCESS.md that states no filled claim — every filing is
 *   refused, and the refusal names `rungate create-success`.
 * - `absent`: no SUCCESS.md at all. The old reading, 1..{@link SUCCESS_CLAIM_COUNT},
 *   so nothing that passed before is refused now; scaffold seeds the file, so
 *   this is the unscaffolded tree.
 * - `unreadable`: present and could not be read. Refused — a gate that needs
 *   a read must not fail open when the read does.
 */
export type ClaimReading = (
  | { kind: "claims"; numbers: number[] }
  | { kind: "unwritten" }
  | { kind: "absent" }
  | { kind: "unreadable" }
) & {
  /**
   * #4905: which tree the reading came from — the SUCCESS.md path, that
   * checkout's HEAD and, when it lags its origin ref, by how much. Only the
   * NO_CLAIM refusal text reads it; absent for a caller that did not ask.
   */
  source?: string;
};

/** This repository's own reading, and the absent-file default. */
const OWN_CLAIMS: ClaimReading = { kind: "absent" };

/** The claim numbers a reading accepts. */
function claimNumbers(claims: ClaimReading): number[] {
  if (claims.kind === "claims") return claims.numbers;
  if (claims.kind === "absent") return Array.from({ length: SUCCESS_CLAIM_COUNT }, (_, i) => i + 1);
  return [];
}

/**
 * The claim numbers an ACCEPTED ADR proposes under `### Claim <N> —` headings
 * (#4450). An ADR whose front matter `status:` is anything but `accepted`
 * (`proposed`, `superseded`, absent) adds nothing, and a heading inside a
 * fenced code block is an example, not a claim.
 */
export function acceptedAdrClaimNumbers(adrTexts: readonly string[]): number[] {
  const found = new Set<number>();
  for (const text of adrTexts) {
    const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
    if (front === null || !/^status:\s*["']?accepted["']?\s*$/m.test(front[1]!)) continue;
    const lines = text.slice(front[0].length).split("\n");
    const { roles } = readFences(lines);
    lines.forEach((line, i) => {
      if (roles[i] !== "prose") return;
      const m = /^###[ \t]+Claim[ \t]+(\d+)[ \t]*[—–-]/.exec(line);
      if (m !== null) found.add(Number(m[1]));
    });
  }
  return [...found].sort((a, b) => a - b);
}

/**
 * A SUCCESS.md's text, or `null` for none, as a claim reading — #2317.
 *
 * `adrTexts` are the ADRs on the committed tree (#4450). The claims an
 * accepted one proposes that SUCCESS.md does not yet state also count, because
 * the filing that writes them into SUCCESS.md (`create-success`) could
 * otherwise never be filed: it moves no claim SUCCESS.md holds. Once
 * SUCCESS.md states Claim N the ADR adds nothing for N. An absent or
 * unreadable SUCCESS.md keeps its reading.
 */
export function claimsIn(text: string | null, adrTexts: readonly string[] = [], source?: string): ClaimReading {
  const reading = ((): ClaimReading => {
    if (text === null) return { kind: "absent" };
    if (text === SUCCESS_UNREADABLE) return { kind: "unreadable" };
    const own = successClaimNumbers(text);
    const proposed = acceptedAdrClaimNumbers(adrTexts).filter(n => !own.includes(n));
    const numbers = [...own, ...proposed].sort((a, b) => a - b);
    return numbers.length === 0 ? { kind: "unwritten" } : { kind: "claims", numbers };
  })();
  return source === undefined ? reading : { ...reading, source };
}

/**
 * #4905: where a claim reading came from, as one sentence for the NO_CLAIM
 * refusal: the SUCCESS.md path, the checkout's short HEAD and, when HEAD lags
 * the origin default branch's LAST-FETCHED ref, how far. Local refs only — no
 * fetch, no network. A git read that fails drops its part rather than the
 * sentence: the path is always said.
 */
export function claimSourceNote(root: string): string {
  const git = (...args: string[]): string | null => {
    const r = spawnSync("git", ["-C", root, ...args], { encoding: "utf-8", timeout: COMMITTED_READ_TIMEOUT_MS });
    return r.error !== undefined || r.status !== 0 ? null : String(r.stdout ?? "").trim();
  };
  const path = join(root, "SUCCESS.md");
  const head = git("rev-parse", "--short", "HEAD");
  if (head === null || head === "") return `SUCCESS.md read at ${path} (HEAD unread: not a git checkout)`;
  const originDefault = git("symbolic-ref", "--short", "refs/remotes/origin/HEAD") ?? "origin/main";
  const behind = git("rev-list", "--count", `HEAD..${originDefault}`);
  const lag = behind !== null && /^\d+$/.test(behind) && Number(behind) > 0
    ? `; HEAD ${behind} behind ${originDefault}: pull, then retry`
    : "";
  return `SUCCESS.md read at ${path}, HEAD ${head}${lag}`;
}

/**
 * Every `docs/adr/*.md` on the commit the remote's `main` names, as text
 * (#4450). Read at the same anchor as the committed config, never the working
 * tree: an agent could otherwise write itself an accepted ADR. An anchor that
 * could not be read yields none, so the claim set stays SUCCESS.md's alone.
 */
export function committedAdrTexts(root: string, anchor: RemoteMain): string[] {
  if ("unread" in anchor) return [];
  const listed = spawnSync("git", ["-C", root, "ls-tree", "-r", "--name-only", anchor.sha, "--", "docs/adr"], {
    encoding: "utf-8",
    timeout: COMMITTED_READ_TIMEOUT_MS,
  });
  if (listed.error !== undefined || listed.status !== 0) return [];
  const paths = String(listed.stdout ?? "").split("\n").filter(p => /^docs\/adr\/[^/]+\.md$/.test(p));
  if (paths.length === 0) return [];
  const r = spawnSync("git", ["-C", root, "cat-file", "--batch"], {
    input: paths.map(p => `${anchor.sha}:${p}`).join("\n") + "\n",
    timeout: COMMITTED_READ_TIMEOUT_MS,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (r.error !== undefined || r.status !== 0 || !Buffer.isBuffer(r.stdout)) return [];
  const out = r.stdout;
  const texts: string[] = [];
  let at = 0;
  for (let i = 0; i < paths.length; i++) {
    const eol = out.indexOf(0x0a, at);
    if (eol === -1) break;
    const header = out.subarray(at, eol).toString("utf-8");
    at = eol + 1;
    if (header.endsWith(" missing") || header.endsWith(" ambiguous")) continue;
    const size = Number(header.split(" ")[2]);
    if (!Number.isInteger(size) || size < 0) break;
    texts.push(out.subarray(at, at + size).toString("utf-8"));
    at += size + 1;
  }
  return texts;
}

/** How a refusal spells the claims a reading accepts: `1-3` when contiguous, else a list. */
function claimRange(numbers: readonly number[]): string {
  const contiguous = numbers.every((n, i) => n === numbers[0]! + i);
  return contiguous && numbers.length > 1 ? `${numbers[0]}-${numbers[numbers.length - 1]}` : numbers.join(", ");
}

/**
 * How many issues one run may file. **The gate (#1595, scope item 4).**
 *
 * ## Why a count, and not the declaration below it
 *
 * The declared-reason check in this file is a per-finding judgement, and the
 * research #1595 was built on predicted exactly how that ends: *"a bar an
 * agent applies by asking 'does this block a goal criterion?' re-decides 100
 * times a day and will drift."* Measured on 2026-10-24, against the three
 * issues filed that day by the author of the bar: **all three cleared it**,
 * each on an individually sound argument, through the clause *it makes a
 * green check lie* — which in a repository whose subject is checks that lie
 * admits any true finding. Three for three is not a result a bar produces.
 *
 * A count has no clause to argue into. It is the only item on #1595's list
 * that needs no reasoning to apply, and that is the whole of why it is the
 * gate while the declaration is the record.
 *
 * ## The number, from two independent readings that converge
 *
 * - **Cloudflare, 131,246 reviews (Mar–Apr 2026): 1.2 findings per review,
 *   deliberately low.** The only published per-unit number anywhere, and
 *   `runIdFor` makes our unit the same unit — one checkout is one piece of
 *   work. Floored to the integer below it, because what Cloudflare counts
 *   is an inline COMMENT and what this counts is a tracker issue, which
 *   costs an agent a whole context to close.
 * - **This machine, 2026-10-24: 64 issues created in 24 hours across 284
 *   registered worktrees — 0.23 filings per run per day.** A cap of 1 sits
 *   4.4x above the mean, so it cannot bind on the ordinary run; it binds
 *   only where a run files a SECOND, which is where the 1→N pathology that
 *   #1595 measured actually lives.
 *
 * Tricorder's fourth criterion — a warning should occur *"with a small but
 * noticeable frequency"* — is the same direction from a third source and is
 * not a number, so it is not used as one.
 *
 * **Not configurable, on purpose.** A cap read from config is a cap an agent
 * raises, and #1595 says in as many words that a cap nobody can defend is a
 * cap someone raises. Changing it is an edit here, against the two readings
 * above, which a reviewer can disagree with. `FILINGS_PER_RUN_DIRECT` is the
 * second of exactly two numbers this file declares, and config SELECTS
 * between them rather than supplying one — see its docblock for why that
 * answers the objection instead of overriding it.
 */
export const FILINGS_PER_RUN = 1;

/**
 * The allowance while the project is in DIRECT-SHIP mode.
 *
 * Jason's call, 2026-11-02: *"raise the cap for this work until we have
 * these stages completed and ready for agents to swarm"*.
 *
 * **Raised 3 → 12 on 2026-11-08, Jason's call again**: *"You can increase the
 * cap for the work we're doing. I keep telling you that we need to have this
 * not being an issue… We're doing the fundamental work here that needs to get
 * through."* Second time he has had to say it, which is itself the reading
 * that 3 was wrong for this population.
 *
 * ## Why this does not reopen the hole the docblock above closes
 *
 * The objection is *"a cap read from config is a cap an agent raises"*, and
 * it is about a NUMBER in config. There is no number in config here. Both
 * allowances are source constants a reviewer can disagree with, and
 * `.claude/rungate/config.json` chooses which one applies by declaring what
 * kind of work the project is doing. An agent cannot invent a third value,
 * and raising its own allowance means flipping `ship.mode`, which rewrites a
 * generated rule file that every agent loads and is therefore loud.
 *
 * ## Why `ship.mode` is the right switch and a date is not
 *
 * `ship.mode: "direct"` already means *stabilising RunGate and clearing the
 * backlogs, until we get RunGate under control* — declared 2026-10-19, with
 * its own `since` and `reason`. That is the same condition Jason stated, so
 * the raise ENDS when the project deletes its `ship` block (the `"harness"`
 * mode it once went back to is retired, ADR-051) rather than when
 * somebody remembers to lower a constant. A dated expiry would have to be
 * guessed, and an expired one is read as a bug rather than a policy.
 *
 * ## Why 12, and why 3 was wrong
 *
 * The cap exists because of what a SWARM did — #1595 measured 57 filed
 * against 53 closed in a day — and the engine work is the opposite
 * population: it is what makes the backlog shrink, which is the carve-out
 * already granted to the opened-against-closed ratio.
 *
 * **3 was set from one run's shortfall and it was measured from the wrong
 * end.** It was *"the count Stage B actually needed"* — a run that spent
 * its allowance and then had two findings left over. That is the count a
 * run had left over on one day, not the count the work generates, and the
 * two are different numbers whenever the day is busier than the one that
 * was sampled.
 *
 * Measured from the ledger instead, `~/.rungate/finding-ledger.jsonl`,
 * 24 hours to 2026-11-08 15:30Z, one run-directory doing engine work:
 *
 * | reading | count |
 * |---|---|
 * | distinct findings that reached the tracker | 6 |
 * | distinct findings refused `OVER_CAP` | 8 |
 * | of those, later admitted on a retry | 3 |
 * | distinct findings LOST to the cap | 5 |
 *
 * So the day's real demand was about eleven and the allowance was three. A
 * cap of 5 would still have refused six of them, which is why this is not
 * the one-step raise `FG-194`'s old bound invited.
 *
 * Twelve is 4.75x below #1595's per-day figure, so it still binds a swarm
 * hard — a swarm hits it before lunch. `FG-194` keeps the anti-creep job
 * and its bound moves with it, so the next raise is still an argument
 * against a reading rather than an edit nobody has to defend.
 *
 * A PLANNED filing is already exempt from the cap entirely (`plannedFiling`),
 * so this number governs ad-hoc findings only — the decompose path that
 * creates seven issues from a merged plan never consulted it.
 */
export const FILINGS_PER_RUN_DIRECT = 12;

/**
 * The allowance a given ship policy earns.
 *
 * One decider, so a second site cannot answer the same question differently
 * — `.claude/rules/checks-must-be-able-to-fail.md`, *two deciders that
 * agree*. Both call sites that consult the cap take the number from here.
 */
export function filingsPerRun(policy: ShipPolicy): number {
  return earnsRaisedAllowance(policy) ? FILINGS_PER_RUN_DIRECT : FILINGS_PER_RUN;
}

/**
 * Whether the policy EARNS the raised allowance: a project that wrote
 * `ship.mode: "direct"`. With the harness mode gone (ADR-051) an absent
 * `ship` block resolves to a direct policy marked `implied`, and that one
 * keeps the strict cap: the raise is a declaration somebody made, and a
 * consumer that never wrote one must not receive it by a default changing.
 */
export function earnsRaisedAllowance(policy: ShipPolicy): boolean {
  return policy.mode === "direct" && policy.implied !== true;
}

/**
 * The allowance a loaded harness config earns, resolving the ship policy.
 *
 * **An unresolvable `ship` block falls back to the STRICT cap, and the
 * direction is the property.** `resolveShipPolicy` throws on a block that is
 * present and unreadable, which is right for a generator and wrong here:
 * this runs inside a `PreToolUse` hook, where a throw blocks every filing on
 * the machine. So the throw is caught — into `FILINGS_PER_RUN`, never into
 * the raised one. A corrupt config that RAISED the cap would make "file more
 * issues" reachable by breaking a file, which is the one thing a cap must
 * not be, and `FG-192` is the assertion rather than this sentence.
 *
 * This is not the `catch {}` `.claude/rules/config-access.md` forbids: that
 * rule is about converting corruption into ABSENCE and then into a feature
 * silently switched off. Here corruption and absence resolve to the same
 * answer on purpose, and it is the conservative one.
 *
 * **But they must not resolve to the same REPORT, and for one round they
 * did.** The same rule's other half — *"never substitute a built-in default
 * for absent config without recording that you did so"* — was not satisfied
 * by a conservative number: an agent in direct-ship mode, refused at its
 * first filing by a message reading *"the cap is 1"*, could not tell a
 * harness-mode policy from a `config.json` that will not parse. One of those
 * is the cap working and the other is an operator's repair, and the refusal
 * named neither. So this returns a READING rather than a number, and
 * `filingGate` pushes `unreadableShipPolicyNote` when `unreadable` is set.
 * Round 5 of #1725 found it; `FG-198` is the assertion.
 *
 * It stays ONE function returning both halves, rather than a number plus a
 * `shipPolicyUnreadable()` predicate beside it. Two exported functions
 * answering one question about one input are two deciders over that input,
 * and a mutation of either would leave the other holding the case up —
 * `.claude/rules/checks-must-be-able-to-fail.md`, the fourth shape.
 *
 * **It takes a THUNK, not a config, and that is the whole guard.** The first
 * spelling took the loaded config, so the caller evaluated
 * `tryLoadRungateConfig(root)` as an argument expression — OUTSIDE this
 * `try`. `readJson` is a bare `JSON.parse(readFileSync(...))` with no catch,
 * so one malformed `config.json` threw straight out of `filingGate` and
 * blocked every filing on the machine, which is the opposite of a
 * conservative fallback and strictly worse than the state it was written to
 * handle. The review of #1725 caught it. A signature taking the VALUE cannot
 * guard its own production; one taking the thunk can only be called the
 * right way. `FG-196` is the assertion.
 */
export type FilingCapReading = {
  /** The allowance to enforce. Strict whenever the policy could not be read. */
  cap: number;
  /**
   * Whether the `ship` block was present and unresolvable. **Not "absent"** —
   * an unscaffolded tree has no policy to read and is not an anomaly, so it
   * reports `false` and earns no note. This is the corrupt case alone.
   */
  unreadable: boolean;
  /**
   * The committed `board.filingsPerRun`, when it is above
   * `REPO_FILINGS_PER_DAY` (#3934): the floor `repoFilingsCap` takes, so the
   * repository's budget follows the run cap this consumer set. Absent in
   * every other state, including a corrupt override, which raises nothing.
   */
  repoBudget?: number;
  /**
   * Which setting could not be read, for the note (#2070). Absent when
   * `unreadable` is false; the note's default names the `ship` block.
   */
  unreadableSource?: string;
  /**
   * Set when the COMMITTED config could not be read at all — the revision did
   * not resolve, so nothing was read (#1964). It carries why, for the
   * UNMEASURED note. A commit that carries a malformed config is the other
   * case, and reports through `unreadableSource` like a malformed working tree
   * did, because that config IS present.
   */
  committedUnmeasured?: string;
  /**
   * The cap is the DIRECT-ship allowance, derived from `ship.mode` — not a
   * `board.filingsPerRun` override, not harness mode, not a fallback (#2086).
   *
   * The only cap ADR-016's net-growth ceiling may replace. A project that
   * wrote its own number chose it, harness mode keeps its cap of 1 (the
   * ADR's *Not decided here*), and a cap nobody could read must never be a
   * route to the larger number. Carried on this reading, rather than asked
   * again from the config, so one decider answers both "what is the cap" and
   * "where did it come from".
   *
   * An override reads the count for the repository budget only (#4091): it is
   * never `direct`, so the ceiling never replaces its cap, but `repoBudget`
   * makes `netGrowthCeiling` read the day so the budget can tighten to it.
   */
  direct: boolean;
};

// `FILING_CAP_OVERRIDE_MAX`, the highest `board.filingsPerRun` may set, is declared
// below `REPO_FILINGS_PER_DAY_RELAXED`, which it reads (a `const` read before its
// declaration is a TDZ error).

/** The per-run cap override's config path, as the note names it (#2070). */
export const FILING_CAP_OVERRIDE_SOURCE = "`board.filingsPerRun`";

/**
 * `board.filingsPerRun`, the cap set apart from `ship.mode` (#2070).
 *
 * `null` when it is not set, so the ship-mode derivation stands. A value
 * that is present and is not a positive integer is `"unusable"`, never
 * coerced: `Number("12")` or `Math.floor(1.5)` would turn a typo into a cap
 * nobody chose, and the direction a bad config may push this is down.
 */
export function filingCapOverride(config: Record<string, unknown> | null | undefined): number | null | "unusable" {
  const board = config?.board;
  if (board === undefined || board === null) return null;
  if (typeof board !== "object" || Array.isArray(board)) return "unusable";
  if (!("filingsPerRun" in board)) return null;
  const raw = (board as Record<string, unknown>).filingsPerRun;
  return typeof raw === "number" && Number.isInteger(raw) && raw > 0 && raw <= FILING_CAP_OVERRIDE_MAX
    ? raw
    : "unusable";
}

export function filingsPerRunFor(
  load: () => Record<string, unknown> | null | undefined,
): FilingCapReading {
  try {
    const config = load();
    // The override is read FIRST, and a valid one returns before the ship
    // block is touched: it does not depend on the ship block, so a corrupt
    // one must not be able to discard it (review of #2075).
    const override = filingCapOverride(config);
    if (typeof override === "number") {
      return {
        cap: override,
        unreadable: false,
        direct: false,
        ...(override > REPO_FILINGS_PER_DAY ? { repoBudget: override } : {}),
      };
    }
    if (override === "unusable") {
      return { cap: FILINGS_PER_RUN, unreadable: true, unreadableSource: FILING_CAP_OVERRIDE_SOURCE, direct: false };
    }
    const policy = resolveShipPolicy(config);
    return { cap: filingsPerRun(policy), unreadable: false, direct: earnsRaisedAllowance(policy) };
  } catch (e) {
    // #1964: a committed config that could not be read is named, not merely
    // strict. `ref` means no revision resolved; `content` means the commit
    // carries a config that will not resolve, which is the malformed case.
    if (e instanceof CommittedConfigUnreadable) {
      return e.kind === "ref"
        ? { cap: FILINGS_PER_RUN, unreadable: true, committedUnmeasured: e.message, direct: false }
        : { cap: FILINGS_PER_RUN, unreadable: true, unreadableSource: `committed config (at \`${e.ref}\`)`, direct: false };
    }
    return { cap: FILINGS_PER_RUN, unreadable: true, direct: false };
  }
}

/**
 * The filing cap, read from COMMITTED config only — SC-2753's one binding
 * (#1964).
 *
 * Every reader of the cap calls this: the `gh issue create` gate,
 * `scripts/github-op.ts`'s Octokit `issue-create` door, and `work-status`'s
 * FILING CAP line. Round 1 of PR #2094 found the second door still reading
 * the working tree after the gate was fixed, so an agent refused at one door
 * could raise its own cap and file through the other. One function means a
 * door that computes its own cap is a second call to `filingsPerRunFor`,
 * which FG-287 refuses by file name.
 *
 * Takes the reading, not a root, because the gate reads the committed config
 * once per command and also takes the queue label from that same reading.
 */
export function committedFilingCap(reading: CommittedConfigReading): FilingCapReading {
  return filingsPerRunFor(() => committedConfig(reading));
}

/**
 * **The cap's THIRD route: a filing the project's own work queue claims.**
 *
 * Jason's call, 2026-11-10: *"The filing cap shouldn't work right now if we
 * were doing stuff specific for the car we're building."* On 2026-11-09 at
 * 23:50 the cap refused a thirteenth filing and six agreements about the
 * engine itself were written as issue COMMENTS instead. The cap worked; the
 * population was wrong, the same way it was wrong for the decompose path the
 * plan route exists for. A comment is invisible to the board and there is no
 * path that re-files one when the allowance resets, so four of the six were
 * still only comments a day later.
 *
 * **Why this is not the `arbiter-override` hole reopened.** That label waives
 * a claim about a FINDING, which is a per-filing judgement, and `OVER_CAP` is
 * unwaivable precisely because a valid-sounding reason defeating a count IS
 * the bar that let three of three filings through on 2026-10-24. This waives
 * nothing and argues nothing: it asks whether the PROJECT, in its own
 * committed config, declared a work queue and whether this filing is in it.
 * A filer can spell the label; it cannot make a tree declare one.
 *
 * **`board.queueLabel` and no new key**, read through `readQueueLabel` —
 * #1727's single binding, created so the writer that applies the label
 * (`plan-issues --decompose`) and the reading that scores it
 * (`board-conformance`) cannot disagree about what the queue is called. A
 * second config key here would be a third opinion on one question.
 *
 * **It RAISES the ceiling and exempts nothing** — see `QUEUE_FILINGS_PER_RUN`.
 * This sentence used to say it exempted the SPENT arm the way `plannedFiling`
 * does, which was true of the FIRST design and false of the shipped one, and
 * round 6 of the review was right to keep pointing at it: a reader who
 * believed it could reintroduce the authorization bypass the security review
 * already rejected once. A queued clause increments `spent` like every other
 * (`if (!planned.planned) spent += 1`); only the number it is compared
 * against moves, and only via `capForClause`.
 *
 * The parting `plannedFiling` makes does still apply: `uncountable` is never
 * cleared by either route, because a ledger that cannot be read cannot RECORD
 * what it admitted, and an admission nobody can audit is what the ledger
 * exists to prevent.
 *
 * **It takes a THUNK for the reason `filingsPerRunFor` does.**
 * `readQueueLabel` calls `tryLoadRungateConfig`, which is a bare
 * `JSON.parse(readFileSync(...))` underneath with no catch. Evaluated as an
 * argument expression it would throw straight out of `filingGate` — a
 * PreToolUse hook — and block every filing on the machine, which is strictly
 * worse than the state it guards. A signature taking the VALUE cannot guard
 * its own production; one taking the thunk can only be called the right way.
 *
 * Absent, blank, non-string and unparseable all resolve to `null`, and the
 * direction is the property: `null` raises nothing. A built-in substituted
 * for absent config would let a filer in any unscaffolded repository spell
 * its way past the cap — `.claude/rules/config-access.md`, *Silent Default
 * Substitution*. `FG-253` is the assertion rather than this sentence.
 */
export function queueLabelFor(load: () => string | null): string | null {
  try {
    return load();
  } catch {
    return null;
  }
}

/**
 * The configured queue label this filing carries, or `null` for one it does
 * not — and `null` for every filing when the tree configures no queue.
 *
 * Separate from `queueLabelFor` because they answer different questions about
 * different inputs — *what is the queue called* and *is this filing in it* —
 * and returning the LABEL rather than a boolean is what lets the ledger row
 * name which queue admitted it. A raise that reaches the tracker without
 * naming what granted it is indistinguishable from the cap not having run.
 */
export function queueCarveOut(
  labels: string[],
  queueLabel: string | null,
  repo: string | null,
  directGh: boolean,
): string | null {
  // **An invocation this file cannot vouch for gets no raise** — round 3,
  // and a re-scope rather than a fourth spelling. See `directGhInvocation`.
  if (!directGh) return null;
  // **A filing aimed at ANOTHER tracker is never in this project's queue**
  // — the security review of PR #1963 found this, and it is a real hole:
  // `board.queueLabel` is a statement about THIS project's board, and a
  // `gh issue create --repo other/x --label engine` clause borrowed it to
  // raise its ceiling on a tracker whose config was never consulted. The
  // same mismatch `targetFor` exists to prevent one stage earlier.
  if (repo !== null) return null;
  if (queueLabel === null) return null;
  return labels.includes(queueLabel) ? queueLabel : null;
}

/**
 * The allowance for filings the project's own work queue claims.
 *
 * ## This is a RAISED CEILING, not an exemption, and the first spelling was
 * an exemption
 *
 * PR #1963 shipped the queue route as a full bypass of the SPENT arm, beside
 * `plannedFiling`: a queued clause did not spend the counter and was skipped
 * by the reservation stage entirely. The security review called it an
 * *authorization bypass / self-granted exemption of an unwaivable control*
 * and was right. The plan route can be an exemption because a filer cannot
 * get a title onto `origin/main` without somebody merging it. A LABEL has no
 * such author: on a tree that declares a queue — this one declares
 * `"engine"` — any agent can spell it, and `OVER_CAP` is unwaivable
 * precisely so that no argument a filer can make defeats a count. An
 * uncounted route is the strongest argument there is.
 *
 * So the queue route is counted, reserved, and raced exactly like every
 * other filing. What it gets is a HIGHER number.
 *
 * ## Why a higher ceiling fixes what actually went wrong
 *
 * The 2026-11-09 failure was not that the cap existed. It was that engine
 * work ran out of allowance **behind ad-hoc filings** — the run reached 12
 * and the next six findings, all of them about the engine, became comments.
 * A ceiling of 24 means the engine filings are the ones still admitted when
 * the ad-hoc population has spent its 12, which is the whole of it.
 *
 * ## Why 24, and the residual it leaves
 *
 * Twice `FILINGS_PER_RUN_DIRECT`, and the factor is the defensible part
 * rather than the digit: the ledger reading that set 12 measured ~11 real
 * findings a day in one engine run-directory, so one more run's worth of
 * headroom is the smallest bound that cannot re-run 2026-11-09. It still
 * binds a runaway loop at 24 in a day, where the first spelling bound it at
 * nothing.
 *
 * **The residual, stated rather than hidden: ONE counter, two ceilings.** A
 * run that spends 20 on ad-hoc findings leaves the queue route 4, not 24.
 * A second ledger lane would separate them and is the stronger design; it
 * needs `runIntents`, `intentOrdinal` and `reserveAllowance` to carry a
 * population, which is a bigger change than this finding justifies in one
 * round. The direction of the weakness is toward REFUSING, which is the
 * side a cap is allowed to be wrong on.
 */
export const QUEUE_FILINGS_PER_RUN = 2 * FILINGS_PER_RUN_DIRECT;

/**
 * The ceiling THIS clause is judged against — the one decider, read by the
 * pre-read and by the reservation stage so the two cannot disagree.
 *
 * A clause the queue does not claim is judged against the run's ordinary
 * allowance, unchanged. `FG-197` holds every cap consumer to taking the
 * number rather than reaching for a constant, and this is now the thing they
 * take.
 */
export function capForClause(queuedBy: string | null, runCap: number): number {
  return queuedBy === null ? runCap : Math.max(runCap, QUEUE_FILINGS_PER_RUN);
}

/**
 * The per-run cap while the repository closes issues at least as fast as it
 * opens them (ADR-016, #2086).
 *
 * ## What the cap was for, and what it measured instead
 *
 * The cap exists for rule 7's warning: opened faster than closed, the
 * backlog diverges however fast the work goes. It measured every
 * `gh issue create` instead. On 2026-11-13 the repository opened 30 issues
 * and closed 28 in a day — a backlog that was not diverging — and the cap
 * still refused work Jason had agreed: the README (#2081) and a split he had
 * asked for (#2082) were filed by hand.
 *
 * So the count changes and nothing else does. While trailing-day
 * *opened − closed* is zero or below, every run's cap is this number. Above
 * zero, or when the count cannot be read, it is the ship-mode cap, so the
 * fallback is always the lower number. The duplicate, no-claim and
 * comment-instead refusals are untouched — a review finding still defaults to
 * a PR comment.
 *
 * ## Why 36
 *
 * Jason's number, after the dry run. Three times `FILINGS_PER_RUN_DIRECT`,
 * and still well under the 57 a day `FG-194` was written against. One runaway
 * session that pushes opened above closed drops every run back to 12 within
 * the window, which is the bound `FG-194` exists to keep.
 *
 * `FG-274` holds the value; `netGrowthCeiling` is the only reader of the
 * per-run cap. The per-repository budget no longer reads it (#3984): it was
 * the raise a draining day earned, and the relaxed guard replaced it.
 */
export const NET_GROWTH_CEILING = 36;

/**
 * The repository's filing budget while the trailing day is NOT net-growing: a
 * high runaway guard, not a throttle (#3984, ADR-038 decision 2 as amended).
 *
 * Jason, 2026-12-07: "We shouldn't start with it closed and then open it up as
 * we go. We should allow as much throughput as possible until agents prove us
 * wrong by opening more than their closing." 100 is the DA's number by default
 * (reply on #3984 to reverse), about twice the 57 a day `FG-194` was written
 * against. **In code, never config**, for #1595's reason.
 */
export const REPO_FILINGS_PER_DAY_RELAXED = 100;

/**
 * The highest per-run cap `board.filingsPerRun` may set (#2070 review, #3934,
 * #4001).
 *
 * `REPO_FILINGS_PER_DAY_RELAXED`, read rather than copied so the two cannot
 * drift: a consumer that commits its own budget must never get less than the
 * relaxed default it would get by setting nothing (it was
 * `NET_GROWTH_CEILING`'s 36 until #4001, so a committed 100 was cut to 36).
 * #1595's swarm filed 57 in a day; an override with no ceiling walked straight
 * past the bound (#2070), so the ceiling is the relaxed runaway guard, not
 * unbounded. A value above it is refused, not clamped: a silent clamp is a cap
 * nobody chose, reported as if somebody had. In code, never config: the config
 * picks a number up to this, a raise of the ceiling is a reviewed commit
 * (SC-2753).
 */
export const FILING_CAP_OVERRIDE_MAX = REPO_FILINGS_PER_DAY_RELAXED;

/**
 * The repository's trailing-day issue counts, or why they could not be read.
 *
 * `UNMEASURED` is never zeros. Zero opened and zero closed is a quiet day and
 * earns the ceiling; a count nobody took earns nothing.
 */
export type NetGrowthReading =
  | { reading: "MEASURED"; opened: number; closed: number }
  | { reading: "UNMEASURED"; why: string };

/**
 * What set a run's cap, as the ledger row records it (#2086).
 *
 * The measured counts plus whether the ceiling applied, or the UNMEASURED
 * reading as it was taken. `null` where the ceiling was never consulted —
 * harness mode, a `board.filingsPerRun` at or under the repository budget, an
 * unreadable config — because no count was read for a cap the ceiling cannot
 * reach. `forBudget` marks a count read for the repository budget alone, under
 * a committed override above it (#4091): the per-run cap is the override.
 */
export type NetGrowthBasis =
  | { reading: "MEASURED"; opened: number; closed: number; ceiling: boolean; forBudget?: true }
  | { reading: "UNMEASURED"; why: string; forBudget?: true };

/**
 * **The one decider: the run's cap, given its ship-mode cap and the count.**
 *
 * Returns the cap with the basis that set it, so the refusal and the ledger
 * row cannot describe a different decision from the one enforced.
 *
 * - Not the direct-ship allowance (`allowance.direct` false): the cap
 *   stands, records nothing, and **the count is never read**. Harness mode
 *   keeps its ship-mode cap (SC-2785). The one exception is a committed
 *   `board.filingsPerRun` above the repository budget (`allowance.repoBudget`):
 *   the count is read for the budget only, the per-run cap is still the
 *   override, and the basis is marked `forBudget` (#4091).
 * - The direct-ship allowance: `NET_GROWTH_CEILING`, **whatever the count
 *   says** (ADR-020 Decision 4, SC-2785, Jason 2026-11-17). On 2026-11-17 the
 *   count fell back to 12 while consumer reports pushed opened above closed,
 *   and a release issue waited four hours behind it. The count is still read,
 *   so the refusal prints the day's opened and closed numbers; an unread count
 *   is recorded as UNMEASURED and changes nothing.
 *
 * **It takes a THUNK, and that is what keeps eligibility to one site.** With
 * a value, the caller has to decide whether to read before calling, and that
 * guard and the one in here are two deciders over one question — mutate
 * either and the other holds the harness case up
 * (`.claude/rules/checks-must-be-able-to-fail.md`, the fourth shape). The
 * catch lives here too, because this runs inside a PreToolUse hook where a
 * throw blocks every filing on the machine.
 *
 * The engine raise is applied AFTER this, by `capForClause`, exactly as
 * before: a queued clause gets the larger of this and `QUEUE_FILINGS_PER_RUN`.
 */
export async function netGrowthCeiling(
  allowance: FilingCapReading,
  read: () => Promise<NetGrowthReading>,
): Promise<{ cap: number; basis: NetGrowthBasis | null }> {
  // A committed override above the repository budget still reads the day, for
  // the budget alone (#4091): `repoFilingsCap` tightens to the override as its
  // floor while opened > closed. The per-run cap stays the override.
  const forBudget = !allowance.direct && allowance.repoBudget !== undefined;
  if (!allowance.direct && !forBudget) return { cap: allowance.cap, basis: null };
  // `then(read)`, not `read()`: a reader that throws SYNCHRONOUSLY would
  // otherwise escape the catch below.
  const growth = await Promise.resolve()
    .then(read)
    .catch((e: unknown) => unmeasuredGrowth(`the trailing day's issues could not be read (${errorText(e)})`));
  if (forBudget) {
    return {
      cap: allowance.cap,
      basis:
        growth.reading === "MEASURED"
          ? { reading: "MEASURED", opened: growth.opened, closed: growth.closed, ceiling: false, forBudget: true }
          : { ...growth, forBudget: true },
    };
  }
  if (growth.reading !== "MEASURED") return { cap: NET_GROWTH_CEILING, basis: growth };
  return {
    cap: NET_GROWTH_CEILING,
    basis: { reading: "MEASURED", opened: growth.opened, closed: growth.closed, ceiling: true },
  };
}

/** Rows per page of the trailing-day read: the REST maximum. */
export const NET_GROWTH_PER_PAGE = 100;

/**
 * Pages the trailing-day read walks before it gives up as UNMEASURED.
 *
 * 1,000 issues and pull requests touched in a day is several times anything
 * this repository has seen, and the read runs inside a PreToolUse hook. A
 * walk that hits the bound reports that it did not finish rather than
 * returning the count it had, because a partial count is a wrong count — it
 * can be missing opens as easily as closes.
 */
export const NET_GROWTH_MAX_PAGES = 10;

function unmeasuredGrowth(why: string): NetGrowthReading {
  return { reading: "UNMEASURED", why };
}

/** A thrown value as a bounded sentence fragment, for an UNMEASURED `why`. */
function errorText(e: unknown): string {
  return (e instanceof Error ? e.message : String(e)).slice(0, 200);
}

/**
 * Count the issues opened and closed in the trailing `RUN_WINDOW_MS` (#2086).
 *
 * One `listForRepo` walk with `state: "all"` and `since` at the window's
 * start. `since` filters on `updated_at`, and both opening and closing an
 * issue update it, so every row that can count is inside the walk; rows
 * merely touched in the window are read and counted as neither.
 *
 * - **Pull requests are not issues.** The endpoint returns them as issues and
 *   every one carries a `pull_request` key — `listOpenIssues` drops them for
 *   the same reason.
 * - **Opened** is every issue created in the window, by anyone. Counting a
 *   stranger's issue can only push the cap DOWN.
 * - **Closed** is an issue closed in the window that `closedIssueCounts`
 *   accepts: closed as completed, by an author `trustedAuthored` trusts. On a
 *   public repository anyone can open an issue and close it themselves, and a
 *   close that counted would be a stranger raising our cap.
 *
 * A page that is not a list, a row without a readable `created_at`, or a walk
 * that has not finished at `maxPages` is UNMEASURED, never a partial count.
 */
export async function countNetGrowth(
  client: GitHubClient,
  repoSlug: string,
  nowMs: number,
  maxPages: number = NET_GROWTH_MAX_PAGES,
): Promise<NetGrowthReading> {
  const { owner, repo } = parseOwnerRepo(repoSlug);
  const from = nowMs - RUN_WINDOW_MS;
  const since = new Date(from).toISOString();
  let opened = 0;
  let closed = 0;
  for (let page = 1; page <= maxPages; page++) {
    const response = await client.rest.issues.listForRepo({
      owner,
      repo,
      state: "all",
      since,
      per_page: NET_GROWTH_PER_PAGE,
      page,
    });
    const rows: unknown = response?.data;
    if (!Array.isArray(rows)) {
      return unmeasuredGrowth(`page ${page} of ${repoSlug}'s trailing-day issues was not a list`);
    }
    for (const row of rows) {
      if (row === null || typeof row !== "object") {
        return unmeasuredGrowth(`page ${page} of ${repoSlug}'s trailing-day issues held a malformed row`);
      }
      const r = row as Record<string, unknown>;
      if (r.pull_request !== undefined) continue;
      const created = typeof r.created_at === "string" ? Date.parse(r.created_at) : Number.NaN;
      if (!Number.isFinite(created)) {
        return unmeasuredGrowth(`issue ${String(r.number)} on ${repoSlug} has no readable created_at`);
      }
      if (created >= from) opened += 1;
      const closedAt = r.state === "closed" && typeof r.closed_at === "string" ? Date.parse(r.closed_at) : Number.NaN;
      const user = r.user !== null && typeof r.user === "object" ? (r.user as Record<string, unknown>) : undefined;
      if (
        Number.isFinite(closedAt) &&
        closedAt >= from &&
        closedIssueCounts({
          state_reason: typeof r.state_reason === "string" ? r.state_reason : null,
          author_association: typeof r.author_association === "string" ? r.author_association : "",
          // #2953: so an issue the plan filed and finished counts as closed.
          user_login: typeof user?.login === "string" ? user.login : "",
          user_type: typeof user?.type === "string" ? user.type : "",
          body: typeof r.body === "string" ? r.body : null,
        })
      ) {
        closed += 1;
      }
    }
    if (rows.length < NET_GROWTH_PER_PAGE) return { reading: "MEASURED", opened, closed };
  }
  return unmeasuredGrowth(
    `more than ${maxPages * NET_GROWTH_PER_PAGE} issues and pull requests on ${repoSlug} changed in the ` +
      "trailing day, so the count was not finished",
  );
}

/**
 * The live trailing-day reading for the checkout at `projectRoot` (#2086).
 *
 * The same route the dedupe corpus takes — the repository slug from
 * `resolveRepoSlug`, an Octokit client from the environment's token, the
 * `OPEN_ISSUE_TIMEOUT_MS` ceiling — so a session that can read its tracker
 * for one can read it for the other. `connect` is injectable so a test can
 * hand in a client that lives in memory.
 *
 * Every failure is UNMEASURED with its reason: no slug, no token, a 401, a
 * timeout, a walk that did not finish. That is the fail-closed direction for the per-run cap (the repository budget too keeps the strict 24 on an UNMEASURED read, ADR-038 decision 2) —
 * `netGrowthCeiling` gives an unread count the ship-mode cap.
 */
export async function readNetGrowth(
  projectRoot: string,
  nowMs: number,
  connect: () => GitHubClient = createGitHubClient,
): Promise<NetGrowthReading> {
  try {
    const slug = resolveRepoSlug({ projectRoot }).slug;
    if (slug === null) return unmeasuredGrowth("no repository slug could be resolved for this checkout");
    return await withTimeout(countNetGrowth(connect(), slug, nowMs), OPEN_ISSUE_TIMEOUT_MS);
  } catch (e) {
    return unmeasuredGrowth(`the trailing day's issues could not be read (${errorText(e)})`);
  }
}

/**
 * How long one filing's GitHub reads stay reusable by the next (#3775).
 *
 * Every `gh issue create` runs this gate in a fresh process with the session's
 * own token, outside the fleet's call ledger, and a burst of filings used to
 * repeat the same reads against an almost unchanged tracker. Measured on
 * a live tracker 2026-12-05: a filing that names files costs one corpus
 * read, two net-growth pages, one `listComments` per open issue that has
 * comments (22 of 23 open issues), and one PR lookup.
 */
export const FILING_READ_CACHE_WINDOW_MS = 5 * 60 * 1000;

/** Where the reuse is kept: beside the finding ledger, one file per read. */
export function filingReadCacheDir(): string {
  const work = process.env.RUNGATE_WORK_DIR || process.env.PAI_WORK_DIR || join(homedir(), ".rungate");
  return join(work, "filing-read-cache");
}

function filingReadCacheFile(dir: string, key: string): string {
  return join(dir, `${encodeURIComponent(key)}.json`);
}

/**
 * A kept value, or `undefined` for every reason there is not one: absent,
 * unreadable, corrupt, older than the window, or stamped in the future (a
 * clock that went backwards). **Every one of those is a fresh read**, which
 * spends calls and never changes an answer — the only direction a cache in
 * this gate is allowed to fail in.
 */
export function readFilingCache(dir: string, key: string, nowMs: number): unknown {
  try {
    const entry: unknown = JSON.parse(readFileSync(filingReadCacheFile(dir, key), "utf-8"));
    if (entry === null || typeof entry !== "object") return undefined;
    const at = (entry as { at?: unknown }).at;
    if (typeof at !== "number" || !Number.isFinite(at)) return undefined;
    const age = nowMs - at;
    if (!(age >= 0 && age <= FILING_READ_CACHE_WINDOW_MS)) return undefined;
    return (entry as { value?: unknown }).value;
  } catch {
    return undefined;
  }
}

/** Keep a value for the next filing. A cache that cannot be written is no cache, never an error. */
export function writeFilingCache(dir: string, key: string, nowMs: number, value: unknown): void {
  try {
    mkdirSync(dir, { recursive: true });
    const file = filingReadCacheFile(dir, key);
    // Written whole and renamed, so a concurrent filing reads the old entry or
    // the new one and never half of either.
    const part = `${file}.${process.pid}.part`;
    writeFileSync(part, JSON.stringify({ at: nowMs, value }), "utf-8");
    renameSync(part, file);
  } catch {
    // intentionally empty: see the docblock.
  }
}

function isMeasuredGrowth(v: unknown): v is Extract<NetGrowthReading, { reading: "MEASURED" }> {
  if (v === null || typeof v !== "object") return false;
  const r = v as Record<string, unknown>;
  return (
    r.reading === "MEASURED" &&
    Number.isInteger(r.opened) &&
    (r.opened as number) >= 0 &&
    Number.isInteger(r.closed) &&
    (r.closed as number) >= 0
  );
}

/**
 * The trailing-day reading, reused for `FILING_READ_CACHE_WINDOW_MS`.
 *
 * **Reused only on the fail-closed side.** `netGrowthCeiling` gives a
 * direct-ship run the ceiling whatever the count says (ADR-020 Decision 4),
 * but the count does decide the repository budget (#3984): `repoFilingsCap`
 * tightens it from the relaxed guard to 24 only while *opened > closed*. A
 * kept reading that is NOT growing could be a day that has since turned, and
 * would admit up to the relaxed guard's 76 filings over the tightened budget
 * for the rest of the window, so it is never reused: a relaxed reading is read
 * afresh every time. A kept reading with *opened > closed* can only hold the
 * budget at 24, the lower number, so it is reused. Only a MEASURED reading is
 * kept: an UNMEASURED one is the absence of a reading, and keeping it would
 * hide a recovered token for the whole window.
 */
export async function cachedNetGrowth(
  projectRoot: string,
  nowMs: number,
  read: (projectRoot: string, nowMs: number) => Promise<NetGrowthReading>,
  dir: string,
): Promise<NetGrowthReading> {
  let slug: string | null = null;
  try {
    slug = resolveRepoSlug({ projectRoot }).slug;
  } catch {
    // no slug: nothing to key on, so read straight through
  }
  if (slug === null) return read(projectRoot, nowMs);
  const key = `growth:${slug}`;
  const kept = readFilingCache(dir, key, nowMs);
  if (isMeasuredGrowth(kept) && kept.opened > kept.closed) return kept;
  const fresh = await read(projectRoot, nowMs);
  if (fresh.reading === "MEASURED" && fresh.opened > fresh.closed) writeFilingCache(dir, key, nowMs, fresh);
  return fresh;
}

/**
 * The sentence a cap refusal carries about what set the cap (#2086).
 *
 * `null` where the ceiling was never consulted, so a harness-mode refusal
 * reads exactly as it did before. The word UNMEASURED is spelled out: an
 * unread count that read like a measured one would be the Silent Default
 * Substitution `.claude/rules/config-access.md` names.
 */
export function netGrowthSentence(basis: NetGrowthBasis | null | undefined): string | null {
  // `undefined` too: a ledger row written before the column existed carries
  // none, and that row is a refusal with nothing to say about the ceiling.
  if (basis === null || basis === undefined) return null;
  const window = `${RUN_WINDOW_MS / 3_600_000}h`;
  const direct = `in direct-ship mode the cap is the ceiling of ${NET_GROWTH_CEILING} whatever the day's growth (ADR-020).`;
  // #4091: a count read under a committed override sets the repository budget
  // only; the per-run cap is the override, so neither the ceiling nor the
  // pre-ADR-020 fallback describes it.
  const floor = `the per-run cap is the committed ${FILING_CAP_OVERRIDE_SOURCE}, which is also the floor under the repository's tightened budget`;
  if (basis.forBudget === true) {
    return basis.reading === "UNMEASURED"
      ? `Whether the repository closed as many issues as it opened in the last ${window} is UNMEASURED (${basis.why}), so its budget stays strict; ${floor}.`
      : `The repository opened ${basis.opened} and closed ${basis.closed} issue(s) in the last ${window}; ${floor}.`;
  }
  if (basis.reading === "UNMEASURED") {
    return `Whether the repository closed as many issues as it opened in the last ${window} is UNMEASURED (${basis.why}); ${direct}`;
  }
  const counts = `The repository opened ${basis.opened} and closed ${basis.closed} issue(s) in the last ${window}`;
  // `ceiling: false` is a row written before ADR-020, when a growing backlog
  // fell back to the ship-mode cap. It is rendered as what it was.
  return basis.ceiling
    ? `${counts}; ${direct}`
    : `${counts}: opening outran closing, so the cap was the ship-mode one (ADR-016, before ADR-020).`;
}

/**
 * How far back the cap counts.
 *
 * 24 hours, and the window is read off the instrument that measured the
 * pathology rather than chosen: every number in #1595 is a per-day one —
 * *"70–85% of everything closed each day"*, *"57 filed / 53 closed"* — and
 * `~/.rungate/swarm-throughput.sh` names its column `churn24`. A run that
 * has spent its allowance gets it back a day later, which is also what stops
 * a long-lived checkout being permanently barred.
 */
export const RUN_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * How many issues the gate lets reach the tracker per repository per
 * `RUN_WINDOW_MS`, counted across EVERY checkout (#3286, ADR-038).
 *
 * `runIdFor` makes the per-run cap's unit one checkout, and a swarm gives each
 * worker a fresh worktree, so N workers carried N allowances and the fleet as a
 * whole carried none. Measured 2026-12-01: 45 rungate issues opened against 31
 * closed, 94 ISSUE verdicts across 54 sessions and 2 `OVER_CAP` refusals. This
 * is the ceiling on the fleet's inflow whatever its width.
 *
 * 24 is `QUEUE_FILINGS_PER_RUN`: the existing ceiling for the one population
 * the project itself declares, so no new calibration is claimed. It sits below
 * the day's 45 opened and above the 14 the repository closed from machine
 * filings alone, and ADR-038 is where Jason edits it. **In code, never config**,
 * for #1595's reason: a number an agent can raise is not a cap.
 *
 * This is the TIGHTENED budget (#3984): it binds only while a MEASURED
 * trailing day opened more than it closed. `repoFilingsCap` is the one reader
 * that decides when it applies, and `REPO_FILINGS_PER_DAY_RELAXED` is the
 * budget in every other state. The Octokit door takes no reading and keeps
 * this number as its fail-closed default.
 */
export const REPO_FILINGS_PER_DAY = 24;

/**
 * The repository's budget for the trailing day, and the sentence that says
 * why that number applied (#3984, ADR-038 decision 2 as amended twice).
 *
 * **Relaxed by default, tightened on evidence.** `REPO_FILINGS_PER_DAY`
 * exists for rule 7's warning about a backlog that grows, so it binds only
 * while the backlog is MEASURED growing: *opened > closed* in the trailing day.
 * In every other state — closed ≥ opened, or never read (harness
 * mode takes no reading) — the budget is `REPO_FILINGS_PER_DAY_RELAXED`, a
 * runaway guard and not a throttle. Jason, 2026-12-07: "We shouldn't start
 * with it closed and then open it up as we go. We should allow as much
 * throughput as possible until agents prove us wrong by opening more than
 * their closing." This reverses #3791, which started at 24 and raised to 36
 * only while closes beat opens.
 *
 * **The one decider.** Every read of the repository's budget — the pre-read,
 * the reservation's re-read and both refusals — calls this, so a refusal
 * cannot name a number the stage did not decide against. In code, never
 * config, for #1595's reason.
 */
export function repoFilingsCap(
  basis: NetGrowthBasis | null | undefined,
  /**
   * The committed `board.filingsPerRun`, when it is above the budget (#3934):
   * a FLOOR under the tightened 24 (#3984: the relaxed guard is at or above
   * every legal override since #4001 made the ceiling equal it, so it only ever
   * binds while tightened). A run cap of
   * 36 under a repository budget of 24 would refuse the 25th filing of a
   * consumer that chose 36. It never lowers the budget, and it is read from committed config
   * only (`FilingCapReading.repoBudget`), so a session cannot raise its own.
   */
  floor?: number | null,
  /**
   * The committed config could not be read, or the caller is a door that takes
   * no reading (the Octokit door): the STRICT budget, never the relaxed one.
   * Corruption must not be a route to the larger allowance (FG-192).
   */
  strict = false,
): { cap: number; why: string } {
  const base = strict
    ? { cap: REPO_FILINGS_PER_DAY, why: "the committed config could not be read, or this door takes no reading, so the budget stays strict" }
    : repoFilingsCapByReading(basis);
  if (typeof floor === "number" && floor > REPO_FILINGS_PER_DAY && floor >= base.cap) {
    return { cap: floor, why: `${FILING_CAP_OVERRIDE_SOURCE} sets ${floor} in the committed config, at or above ${base.cap} (${base.why})` };
  }
  return base;
}

function repoFilingsCapByReading(basis: NetGrowthBasis | null | undefined): { cap: number; why: string } {
  const window = `${RUN_WINDOW_MS / 3_600_000}h`;
  if (basis === null || basis === undefined) {
    return { cap: REPO_FILINGS_PER_DAY_RELAXED, why: "no trailing-day reading was taken, so it is not tightened" };
  }
  if (basis.reading === "UNMEASURED") {
    return { cap: REPO_FILINGS_PER_DAY, why: `the trailing-day read failed (UNMEASURED: ${basis.why}), so the budget stays strict` };
  }
  if (basis.opened > basis.closed) {
    return { cap: REPO_FILINGS_PER_DAY, why: `opened ${basis.opened} > closed ${basis.closed} in ${window}` };
  }
  return { cap: REPO_FILINGS_PER_DAY_RELAXED, why: `closed ${basis.closed} ≥ opened ${basis.opened} in ${window}` };
}

/**
 * The one run every non-checkout directory shares.
 *
 * A sentinel rather than a path, so it cannot collide with a real toplevel
 * and so a reader of the ledger can see at a glance which rows were filed
 * from nowhere in particular. See `runIdFor` for why they share.
 */
export const NON_CHECKOUT_RUN = "NON_CHECKOUT";

/**
 * Which run a directory belongs to, or why that could not be read.
 *
 * **Three readings, because collapsing the third into the second is a
 * fact-collapse in the cap's denominator.** `run` is a checkout's toplevel
 * (with `#lane:<lane>` appended when `FLEET_LANE` names one, #5442),
 * or `NON_CHECKOUT_RUN` for the shared bucket — both of them ANSWERS. `null`
 * is not an answer: the remote could not be read at all, and a gate that
 * spelled that the same as "no origin" would move a real checkout into the
 * shared allowance whenever git timed out. With a session id
 * (#4756) the bucket is `NON_CHECKOUT:<session>`, so each session has its own.
 */
export interface RunReading {
  /** The run, or `null` when the reading failed. */
  run: string | null;
  /** Why it failed. Present only when `run` is null. */
  why?: string;
  /**
   * The repository the checkout's origin names (`owner/name`), which the
   * repository-wide budget counts against (#3286). `NON_CHECKOUT_RUN` for the
   * shared bucket, and absent where `run` is null.
   */
  repo?: string;
}

/**
 * Which RUN a filing belongs to — the checkout it was filed from.
 *
 * **Not the session, and the measurement is why.** `filingBatch` mints
 * `${session}.${pid}`, and on the live ledger that resolves to **two**
 * session values across 186 emitted rows while the pid changes on every
 * hook invocation: one Claude Code session hosts every subagent, and each
 * Bash call is its own process. So the key identifies a COMMAND and a
 * SESSION and nothing in between, and a cap keyed on either is a cap
 * shared by two hundred agents or a cap that resets every command.
 *
 * The checkout is the unit that is neither. It is one agent's piece of work
 * from start to finish, it is the same unit Cloudflare's 1.2-per-review is
 * measured over, and it is already in this gate's hand as `projectRoot`.
 *
 * Through `toplevel` from `lib/launch-base.ts`, so `/wt/x` and `/wt/x/lib`
 * are one run and there is one binding for "which checkout is this".
 *
 * **A checkout counts as its own run only if it has an origin remote.**
 * `toplevel` alone was not enough and the second review round said so: a
 * bare `git -C <dir> rev-parse --show-toplevel` answers for a directory
 * somebody `git init`ed a second ago, so `git init /tmp/x && cd /tmp/x`
 * minted a fresh allowance for one command. Measured: two sibling `git
 * init`s return two distinct toplevels and **no origin**. The remote is
 * read through `readWorktreeRemote`/`repoSlug`, the same pair
 * `lib/launch-base.ts` reads, so there is one opinion about what a
 * repository is.
 *
 * ## The bound. This is a DEFAULT, not a boundary — four routes stand open
 *
 * Stated so a reader knows the shape of what is not covered, rather than
 * rediscovering it one route at a time. Three fixes narrowed this predicate
 * — `resolve()` → `toplevel()` → `toplevel()` + a real origin — and each
 * left a cheaper route, because **the thing being defended against is not
 * reachable from here at all.** A filer owns its own directory; no identity
 * derived from that directory can resist one.
 *
 * | route | cost | still open |
 * |---|---|---|
 * | `git worktree add /tmp/y` | 1 command, carries the parent's origin | **yes** |
 * | `git init` + `git remote add origin <real url>` | 2 commands | **yes** |
 * | `git remote remove origin` | 1 command, re-keys an EXISTING checkout out of its own run and into the bucket | **yes** |
 * | a sub-group checkout (`host:group/sub/name`) | not a bypass — `normaliseSlug` wants exactly two segments, so a legitimate unit is bucketed with the nowheres | **false negative** |
 *
 * `git worktree add` is the one that should NOT be read as a hole: one
 * agent, one worktree, one piece of work is exactly the unit the cap is
 * meant to meter, so a new worktree getting a new allowance is the unit
 * working. What separates it from `git init /tmp/x` is not cost — it is
 * that one is a unit of work and the other is a directory made to obtain a
 * number. The residual exposure is an agent that creates a real worktree in
 * order to launder a filing, and nothing in this function can see that.
 *
 * **The defence is a SECOND key with its own ceiling, keyed on the TARGET
 * repository** — the one value in this gate's hand that the filer does not
 * pick — refusing when either key is over. Not usable as the unit on its
 * own: 284 registered worktrees against a measured 64 issues a day makes
 * one allowance per repository a 98% refusal rate, which is a gag and not a
 * cap, and with no `--repo` the target derives from origin, so as an
 * admission test it is circular. Its number has to come from measurement
 * and is deliberately not invented here.
 *
 * **Every directory that is not a checkout is ONE run, `NON_CHECKOUT_RUN`.**
 * (Since #4756 it is one run PER SESSION, `NON_CHECKOUT:<session>`, where a session
 * id is set, and the paragraph below that the filer may not choose the
 * cap's denominator no longer holds for a filer that sets its own session
 * id on the github-op door; read the last paragraph of this block first.)
 * This read `resolve(projectRoot)` first, so each non-checkout directory was
 * its own run — and that made the allowance keyable by the filer: `mkdir
 * /tmp/x && cd /tmp/x && gh issue create` mints a fresh one, every time, at
 * no cost. The first docblock said so out loud and argued the exposure was
 * acceptable because nothing else here tracks a `cd` either. It is not
 * acceptable for THIS field, because this one is the cap's denominator: a
 * gate whose unit the filer chooses is not a gate. Reversed on 2026-10-24
 * after the security review of PR #1597 named it, and the earlier reasoning
 * is kept here rather than deleted because it is the argument a later agent
 * will reach for again.
 *
 * The cost is real and is the one the first spelling was avoiding: every
 * filing from outside a checkout on this machine now shares one allowance.
 * That is the fail-closed direction, and it is narrow — an agent works in a
 * worktree, which is a checkout, and `toplevel` resolves `/wt/x/lib` to
 * `/wt/x` so sub-directories were never separate runs in the first place.
 *
 * Legacy rows are unaffected: they carry `run: null`, which matches no run
 * and is counted towards nothing, so this does not fold them into the
 * bucket. `null` and `NON_CHECKOUT_RUN` are different readings and stay so.
 *
 * What this still does NOT defend against is a filing that never reaches
 * this chokepoint — `curl`, the MCP tools, another machine. This file's own
 * header lists those, and the cap governs the default.
 *
 * **One bound on the INPUT, which this function cannot fix.** `projectRoot`
 * reaches here from `process.cwd()` in `hooks/VerifyPhaseLock.hook.ts`,
 * which is the SESSION's directory and not necessarily the agent's
 * worktree — a hook has no way to learn the latter when they differ. So
 * several agents hosted by one session, working in different worktrees, can
 * share one allowance. Recorded as a stated limit rather than left implicit
 * (#1595, after the security review of PR #1597).
 *
 * `read` is injectable **only so the failed-read state can be driven**: with
 * a real git on PATH that state is a timeout or a git that vanished between
 * two commands, and neither is producible in a test. It defaults to the real
 * reader, and `worktreeDiskIdentity` takes the same parameter for the same
 * reason — a gate whose default reader is a stub is the check that never
 * looked, so the default is asserted rather than assumed.
 *
 * **A session outside a checkout is its own run (#4756).** Every lane
 * coordinator launches from a directory that is not a checkout, so the one
 * shared bucket made one lane's filings spend every other lane's per-run
 * cap: one lane was refused a release card at 24 of 24 that it had not
 * spent. The bucket is now keyed by the session, `NON_CHECKOUT:<session id>`,
 * read from `LEDGER_SESSION_ENV`. The filer still cannot mint allowance by
 * choosing a DIRECTORY, but this DOES partly reverse FG-160 for a filer that
 * sets its own session id: on the `scripts/github-op.ts` door, which reads
 * `process.env`, `CLAUDE_CODE_SESSION_ID=<new> bun scripts/github-op.ts …`
 * is a fresh per-run key on every call, so outside a checkout the per-run
 * cap is a unit the filer can choose there. Only the repository budget
 * (`budgetKeyFor`, ADR-038), which counts rows by their TARGET repository
 * whatever run wrote them, bounds that door. That is the trade #4756
 * requirement 2 asks for, chosen over the observed harm of one lane's
 * filings starving every other lane. The `gh issue create` hook reads its
 * own env and is not affected. The same bucket serves a git toplevel with no
 * origin, not only a directory that is not a checkout. With no session id
 * the shared bucket is unchanged, and `repo` stays `NON_CHECKOUT_RUN` either
 * way.
 */
export function runIdFor(
  projectRoot: string,
  read: (worktreePath: string) => RemoteReading = readWorktreeRemote,
  env: Record<string, string | undefined> = process.env,
): RunReading {
  const bucket = sessionBucket(env);
  const top = toplevel(projectRoot);
  if (top === null) return { run: bucket, repo: NON_CHECKOUT_RUN };
  const remote = read(top);
  // **The read failing is not the same fact as there being no origin.**
  // `readWorktreeRemote` sets `error` for a timeout, a missing git and a
  // healthy checkout with no remote alike; `missing` is the half that was
  // observed. Without this split a ten-second git timeout re-buckets a real
  // checkout into the shared allowance — one value carrying two facts, in
  // the field that decides the cap's denominator, which is the shape this
  // file already refuses for the ledger.
  if (remote.error !== null && !remote.missing) {
    return { run: null, why: remote.error };
  }
  // A checkout nobody can name is not a run. `git init` makes a toplevel in
  // one command; it does not make an origin.
  if (!namesARepository(remote.url)) return { run: bucket, repo: NON_CHECKOUT_RUN };
  return { run: `${top}${laneSuffix(env)}`, repo: repoSlug(remote.url) ?? NON_CHECKOUT_RUN };
}

/**
 * The environment variable a fleet launcher sets to name the lane a session
 * belongs to (a short lane name such as `helm` or `ops`) (#5442).
 */
export const FLEET_LANE_ENV = "FLEET_LANE";

/**
 * `#lane:<lane>` when the hook's own environment names a lane, else `""`.
 *
 * **Why a lane is part of a checkout's run (#5442).** One checkout is one run
 * (the table above), but several fleet lanes file to one consumer repository
 * from one checkout, each through `(cd <checkout> && gh issue create …)`: 87
 * filings from 49 sessions in 7 days counted as ONE run, so a lane was
 * refused at a cap it had not spent. A lane id is stable across handoffs,
 * which a session id is not, so it is the unit "each session's own runaway
 * guard" (ADR-038) can be measured over here.
 *
 * **Read from the hook's own environment, never from the command.**
 * `FLEET_LANE=x gh issue create …` sets the variable for `gh`, not for the
 * hook process, which reads the session's env, so a command cannot reset it.
 * (FG-5442 asserts that the gate takes the lane from its `env` option and does
 * not parse it out of the command; that the hook process does not inherit a
 * command prefix is the shell's rule, not something this repo tests.)
 * What stays open is what `sessionBucket` leaves open: a filer that starts a
 * child session with its own `FLEET_LANE` takes a fresh run, which is no more
 * than `git worktree add` already gives (the route table in `runIdFor`).
 * **The `scripts/github-op.ts` door is a real widening inside a checkout:** it
 * reads `process.env`, so `FLEET_LANE=<new> bun scripts/github-op.ts …` takes a
 * fresh per-run allowance per call, where before this change a checkout run
 * there was keyed by the checkout and not choosable. It is the same trade
 * #4756 made for `CLAUDE_CODE_SESSION_ID` outside a checkout; only the
 * repository budget (`budgetKeyFor`, ADR-038), which counts by TARGET whatever
 * run wrote the row, bounds it. With the variable unset the run is the
 * checkout alone, so no consumer is re-keyed. The token is reduced like the
 * session's, so it carries no separator the ledger or a path would read.
 */
function laneSuffix(env: Record<string, string | undefined>): string {
  const token = (env[FLEET_LANE_ENV] ?? "").trim().replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 64);
  return token === "" ? "" : `#lane:${token}`;
}

/**
 * The run for a directory that is not a checkout: `NON_CHECKOUT_RUN` alone
 * when no session names itself, `NON_CHECKOUT:<session>` when one does. The
 * id is reduced to a short safe token, so it cannot carry a separator the
 * ledger or a path would read.
 */
function sessionBucket(env: Record<string, string | undefined>): string {
  const token = (env[LEDGER_SESSION_ENV] ?? "").trim().replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 64);
  return token === "" ? NON_CHECKOUT_RUN : `${NON_CHECKOUT_RUN}:${token}`;
}

/**
 * Is this remote a URL or scp form naming a repository?
 *
 * **Narrower than `repoSlug` on purpose, and the extra condition is the
 * point.** `repoSlug` accepts a bare `owner/name` as its last branch,
 * because that is how a run's own `repo` ARGUMENT arrives — a different
 * caller answering a different question. Reused here it makes
 * `git remote add origin a/b` mint an allowance: two words, no URL, no
 * repository, a fresh run. Found by the security review of `377e3a06`.
 *
 * So the transport form is required first and `repoSlug` still decides what
 * a slug is. That is one reader per question rather than two informally
 * aligned ones: this says *"is this a remote"*, `repoSlug` says *"which
 * repository"*, and neither restates the other.
 */
export function namesARepository(url: string | null): boolean {
  if (url === null) return false;
  const s = url.trim();
  // `scheme://…` or scp-style `user@host:path`. A bare slug matches neither,
  // and a filesystem path has no authority, so neither does it.
  const transported = /^[a-z][a-z0-9+.-]*:\/\/\S+$/i.test(s) || /^[^/\s]*@[^/:\s]+:\S+$/.test(s);
  return transported && repoSlug(s) !== null;
}

/**
 * The suffix that tells an intent row apart from the outcome row it reserves.
 *
 * The two rows are one decision and the join between them matters, so the
 * intent takes the outcome's key plus this rather than a key of its own.
 * `summariseFindingOutcomes` refuses a corpus of repeated ids, so they cannot
 * simply share one.
 */
export const INTENT_KEY_SUFFIX = "#intent";

/**
 * How long an intent that names a `tool_use_id` may go with no Post event
 * before it counts as one that never ran (#3821).
 *
 * A `gh issue create` a sibling PreToolUse hook denied (TopLevelCdGuard, say)
 * never runs and fires neither PostToolUse nor PostToolUseFailure, so its
 * intent held a repository slot for the whole 24 h window. PreToolUse hooks run
 * in parallel, so the reservation cannot wait for their verdicts. What can be
 * told is that a call which RAN is settled by one of the two Post events
 * (`settleCommandIntents`), and Bash stops a call at 10 minutes at the longest
 * (its 600 000 ms default timeout). Thirty minutes covers that plus sibling-hook
 * latency; with no settle by then the call is taken never to have run.
 *
 * **It fails closed in these ways.** Nothing lapses until the ledger holds proof the
 * settle hook is installed: a settle row WRITTEN BY THE PostToolUse HOOK (a settle, or the heartbeat `recordHeartbeat` writes on
 * any Bash call), or a `Registration` row `recordRegistrationProof` writes when
 * the hook is registered on PostToolUse for Bash in a settings scope, **of the intent's own checkout** (`run`;
 * the ledger is one machine-wide file, so another checkout's proof says nothing about this one), sits inside the window:
 * the release hook's failure settles prove nothing about the success path, so a
 * consumer with only VerifyPhaseLock, or with VerifyPhaseLock and
 * FilingIntentRelease, keeps the 24 h behaviour. An intent naming no `tool_use_id` can only age out with the
 * day. And the Post hooks settle a call whatever it printed.
 *
 * **What it does not cover:** a Post event that is lost (the settle hook crashes
 * or times out, its append fails, the CLI dies mid-command) lets a call that DID
 * file lapse after this long — the one fail-open edge, accepted because the
 * alternative is 24 h of slots held by calls that never ran. The same edge holds
 * for a call still waiting on a permission prompt, or running under a raised Bash
 * timeout (`BASH_MAX_TIMEOUT_MS` above 30 min), past this bound. The proof is
 * also written by any Bash call (`recordHeartbeat`), so a ledger with no such row
 * inside the window (hook not installed, or silent for a day) keeps the 24 h
 * hold (fail-closed); a failed call that filed anyway, in a
 * consumer without FilingIntentRelease, lapses like a lost Post event (fail-open).
 * Both are accepted.
 */
export const ORPHAN_AFTER_MS = 30 * 60 * 1000;

/** The suffix on the row that gives an intent back. See `releaseAllowance`. */
export const RELEASE_KEY_SUFFIX = "#released";

/** The suffix on the row that settles an intent. See `settleCommandIntents`. */
export const SETTLE_KEY_SUFFIX = "#settled";

/**
 * Every intent this run has registered inside the window, in ledger order.
 *
 * **One walk, two questions.** "How many has this run reserved" and "where in
 * the queue is mine" are the same population read two ways, and two walks
 * would be the fourth shape in `.claude/rules/checks-must-be-able-to-fail.md`
 * — a mutation of either leaves the other holding the case up.
 *
 * **Intents and not `emitted` rows, since the race fix.** An intent is
 * appended before the gate decides and an `emitted` row after, so a counter
 * reading `emitted` cannot see a filing that is in flight — which is exactly
 * the window two parallel hook processes both read in. See
 * `FilingLedgerRow.intent`.
 *
 * A refused filing still consumes nothing: an intent is only ever appended
 * for a clause the command-level decision has already cleared, so a clause
 * refused on its merits, and every clause of a blocked command, registers
 * none.
 *
 * A row whose `at` cannot be parsed is **counted**, not skipped. It is a row
 * this writer appended; the alternative is a filing that escapes the count
 * by carrying a timestamp nobody can read.
 */
export function runIntents(
  rows: readonly FilingLedgerRow[],
  run: string,
  now: number,
  window: number = RUN_WINDOW_MS,
): (string | null)[] {
  return liveIntents(rows, row => (row.run ?? null) === run, now, window);
}

/**
 * Every live intent a whole repository has registered inside the window, in
 * ledger order, across every checkout (#3286).
 *
 * The same walk as `runIntents` with a different membership test, so a release,
 * the window and an unparseable `at` mean the same thing in both. A row written
 * before `origin` existed names no repository and is not counted: it ages out
 * of the window within a day.
 */
export function repoIntents(
  rows: readonly FilingLedgerRow[],
  origin: string,
  now: number,
  window: number = RUN_WINDOW_MS,
): (string | null)[] {
  return liveIntents(rows, row => (row.origin ?? null) === origin, now, window);
}

/**
 * **The one place a filing's repository-budget key is derived** (#3449).
 *
 * Ten review rounds on #3417 each found another door that spelled this
 * differently. Every door now calls this, and none computes a key itself:
 *
 * - `target` is the repository the issue LANDS in, as `--repo` spells it, or
 *   `null` for a clause that names none, which `gh` resolves to the
 *   checkout's own origin (`checkoutOrigin`). Never the checkout's origin for
 *   a clause that names another repository, and never a raw spelling: re-pointing
 *   `origin` or varying the spelling must not mint a fresh budget.
 * - `null` back means **the target cannot be named** (a host-qualified form
 *   `ghRepoTarget` declines, a GraphQL `repositoryId`, which is opaque, or a
 *   clause with no `--repo` that is not a plain `gh` call), so
 *   the caller refuses UNMEASURED rather than charging a repository the issue
 *   never reached.
 */
export function budgetKeyFor(
  target: string | null,
  checkoutOrigin: string,
  how: { opaque?: boolean; directGh?: boolean } = {},
): string | null {
  if (how.opaque === true) return null;
  // A clause that names no repository lands where `gh` resolves it, and this
  // file can vouch for that only for a plain `gh` invocation: behind a wrapper
  // or after a sibling `export GH_REPO=…` the target is unknown, the same
  // reading `criteriaForTarget` makes (#3449).
  if (target === null) return how.directGh === false ? null : checkoutOrigin;
  // A GitHub API placeholder (`{owner}/{repo}`) is not a repository name: it
  // would mint a bucket of its own beside the real one (#3449, round 1).
  if (/[{}]/.test(target)) return null;
  return repoSlug(ghRepoTarget(target));
}

function liveIntents(
  rows: readonly FilingLedgerRow[],
  inScope: (row: FilingLedgerRow) => boolean,
  now: number,
  window: number,
): (string | null)[] {
  // **One pass, in file order, and a release only cancels an intent that
  // PRECEDES it.** Collecting released keys up front and filtering on the
  // set is the shorter spelling and it is wrong: `filingBatch` mints the
  // key from the session, the pid and the timestamp, so a retry inside the
  // same millisecond reuses it — and a release written for the first
  // attempt would free the second attempt's live reservation. Measured
  // while building `FG-170`, where three calls shared a pinned `now`: the
  // third filing was allowed against a spent allowance. Order is what tells
  // a cancelled reservation from a later one wearing the same name, and
  // this file is append-only, so order is the thing it always has.
  const live: (string | null)[] = [];
  // #3821: which calls a Post event settled, and whether this ledger has PROVEN
  // the PostToolUse settle hook installed for the intent's own checkout (a proof
  // row of the same `run` inside the window). See ORPHAN_AFTER_MS.
  const settled = new Set<string>();
  // The proof is per CHECKOUT (`run`): the ledger is one file per machine, and
  // another checkout's settle hook says nothing about whether this one has it.
  const provenRuns = new Set<string>();
  for (const row of rows) {
    if (row.settles == null) continue;
    const written = Date.parse(row.at);
    if (
      (row.settledOn === "PostToolUse" || row.settledOn === "Registration") &&
      typeof row.run === "string" &&
      Number.isFinite(written) &&
      now - written <= window
    ) {
      provenRuns.add(row.run);
    }
    if (typeof row.toolUseId === "string") settled.add(row.toolUseId);
  }
  for (const row of rows) {
    const gave = row.releases ?? null;
    if (gave !== null) {
      const at = live.lastIndexOf(gave);
      if (at !== -1) live.splice(at, 1);
      continue;
    }
    if (row.intent !== true) continue;
    if (!inScope(row)) continue;
    const at = Date.parse(row.at);
    if (Number.isFinite(at) && now - at > window) continue;
    if (
      typeof row.run === "string" &&
      provenRuns.has(row.run) &&
      typeof row.toolUseId === "string" &&
      !settled.has(row.toolUseId) &&
      Number.isFinite(at) &&
      now - at > ORPHAN_AFTER_MS
    ) {
      continue;
    }
    live.push(row.key);
  }
  return live;
}

/**
 * How many filings this run has already registered inside the window.
 *
 * Exported so a test reads the same answer the gate acts on.
 */
export function intentsInRun(
  rows: readonly FilingLedgerRow[],
  run: string,
  now: number,
  window: number = RUN_WINDOW_MS,
): number {
  return runIntents(rows, run, now, window).length;
}

/**
 * Where one intent sits in its run's queue, 1-based. **The race verdict.**
 *
 * `key` is the intent row's own key — the outcome row's, plus
 * `INTENT_KEY_SUFFIX`.
 *
 * **Two different things produce "not found" and they take different
 * positions.** Collapsing them to one answer is wrong in one direction or
 * the other, and the first spelling of this function collapsed them:
 *
 * - **`key === null`** — `filingBatch` returned `null` because
 *   `CLAUDE_CODE_SESSION_ID` is absent, so the row has no identity. Our
 *   intent **is** in this queue; we appended it and cannot point at it. The
 *   safe position is `queue.length`: last among what is visible, and `1`
 *   when ours is the only one. Reading `queue.length + 1` here would count
 *   us twice and refuse **every** filing from an unkeyed session, which is a
 *   gag and contradicts `unkeyedLedgerNote`'s stated policy that such a
 *   filing proceeds.
 * - **a key that is genuinely absent** — the re-read did not contain our own
 *   append. Our intent is **not** in this queue, so every row in it precedes
 *   us and the only safe position is `queue.length + 1`. Reading
 *   `queue.length` here hands us the last EXISTING slot rather than the next
 *   one, so with one other intent queued and a cap of 1 we would compute
 *   ordinal 1 and win while genuinely second. Found by the security review
 *   of `822d5d7d`.
 *
 * An empty queue with a null key is `0` — nothing has reserved anything,
 * which is the same answer an absent ledger gives, and it cannot arise from
 * our own append because that append put a row in the queue.
 *
 * **`lastIndexOf`, so two rows sharing a key take the LATER position.**
 * `filingBatch` makes the key unique across live writers by carrying the pid,
 * so a collision should not happen — but if one ever does, `indexOf` hands
 * the loser the winner's position and the loser files. Reading from the back
 * costs nothing and fails in the direction a cap must fail in.
 */
export function intentOrdinal(
  rows: readonly FilingLedgerRow[],
  key: string | null,
  run: string,
  now: number,
  window: number = RUN_WINDOW_MS,
): number {
  const queue = runIntents(rows, run, now, window);
  if (key === null) return queue.length;
  const at = queue.lastIndexOf(key);
  return at === -1 ? queue.length + 1 : at + 1;
}

/**
 * An intent row's `withheldBy`, between the append and the re-read.
 *
 * One exported constant for the same reason `COMMAND_BLOCKED` is one: a
 * single declaring position for the string the ledger carries.
 */
export const INTENT_PENDING = "INTENT_PENDING" satisfies WithheldBy;

/**
 * The refusal for a filing whose repository `budgetKeyFor` could not name.
 * One sentence for the pre-read and the reservation stage both (#3449).
 */
export function unresolvedTargetReason(repo: string | null, opaque: boolean): string {
  return (
    `The repository this filing lands in could not be named (${
      opaque
        ? "a GraphQL createIssue names it by an opaque repositoryId"
        : repo === null
          ? "the clause names no `--repo`, and runs behind a wrapper or a sibling `GH_REPO`"
          : `\`--repo ${repo}\``
    }), so the repository's daily budget cannot be counted. File it with \`gh issue create --repo OWNER/REPO\`.`
  );
}

/**
 * Which count a refusal came from: this checkout's, the repository's (#3286),
 * or the one ask a `jason-ask` filing cites, already spent (#3909).
 */
export type CapScope = "run" | "repository" | "ask";

/**
 * An intent `reserveAllowance` appended. Its key is never null: an unkeyed
 * session gets one of its own, so every intent can be named and released.
 */
export type ReservedIntent = FilingLedgerRow & { key: string };

/**
 * What the queue said about one intent.
 *
 * Every outcome that APPENDED carries the row it appended, because the caller
 * has to be able to release it. `UNRESERVED` and `UNRESOLVED` are the two that
 * did not.
 */
export type AllowanceReading =
  | { outcome: "WON"; intent: ReservedIntent }
  /** `already` is how many intents preceded this one. */
  | { outcome: "LOST"; already: number; intent: ReservedIntent; scope: CapScope }
  /** The intent could not be appended, so no position was taken. */
  | { outcome: "UNRESERVED" }
  /** `budgetKey` was null: the filing's repository cannot be named, nothing was appended (#3449). */
  | { outcome: "UNRESOLVED" }
  /** The intent was appended and the queue could not be read back. */
  | { outcome: "UNCOUNTABLE"; intent: ReservedIntent };

/**
 * Take a position in this run's queue, then read it back. **The race fix.**
 *
 * ## The race
 *
 * `read the ledger → decide → write the row` has the decision in the middle,
 * and the hook does the writing after `filingGate` returns. Two hook
 * processes — one session, parallel subagents, a `gh issue create` each —
 * that both read before either wrote both counted zero filings and both
 * filed, and the ledger afterwards is indistinguishable from two filings a
 * day apart. The window is the whole of `filingGate`, which makes a network
 * call to the tracker, so it is hundreds of milliseconds wide and not a
 * theoretical one.
 *
 * ## Append-then-verify, and why there is no lock
 *
 * The intent is appended FIRST and the verdict is read off its position
 * afterwards. Appends to one file are serialised by the filesystem, so the
 * positions are a total order every process agrees on without coordinating:
 * the first `FILINGS_PER_RUN` intents in a run's window win and every later
 * one is `OVER_CAP`. Both racers see the same file; they just see themselves
 * in different places in it.
 *
 * A lock would need a second artefact, an owner, and an answer for the
 * process that dies holding it — and a hook that blocks on a stale lock file
 * is a gate that stops every filing on the machine. The ordering the ledger
 * already has is free.
 *
 * ## Both ledger failures REFUSE, and the first spelling got one of them wrong
 *
 * - **The re-read failed** (`UNCOUNTABLE`) — the file is present and
 *   unreadable. The ledger is the cap's STATE rather than its apparatus, so
 *   this refuses exactly as `UNMEASURED_CAP` does everywhere else here.
 * - **The append failed** (`UNRESERVED`) — this ALLOWED, loudly, on
 *   `recordAdjudication`'s policy that a measurement apparatus must not block
 *   the thing it measures. That policy is right for the row that RECORDS a
 *   decision and wrong for the row that MAKES one: a failure to update the
 *   cap's state is indistinguishable from an attempt to disable it, so an
 *   unwritable ledger switched the cap off. The two branches were written in
 *   one commit and took opposite positions about the same file. Both refuse
 *   now, and `unreservedCapReason` names the write so an operator knows which
 *   half to repair.
 *
 * ## The caller must RELEASE what it reserved
 *
 * The intent is on the ledger from the moment `append` returns true, whatever
 * the outcome. A command that goes on to file nothing has to give it back —
 * `releaseAllowance` — or the ordinary two-clause command at a cap of one
 * strands the run's allowance. The reading carries the row it appended so the
 * caller has something to release.
 */
export function reserveAllowance(
  row: FilingLedgerRow,
  run: string,
  io: {
    now: number;
    append: (row: FilingLedgerRow) => boolean;
    readLedger: () => FilingLedgerRow[] | null;
    window?: number;
    /**
     * The repository budget's key, from `budgetKeyFor`. **Required, and `null`
     * is a refusal rather than a skip** (#3449): `origin` was optional on the
     * row and a reservation without one silently took no place in the budget,
     * which is how a door could forget it. The intent is stamped with this key
     * whatever `row.origin` says, so the count and the row cannot disagree.
     */
    budgetKey: string | null;
    /**
     * The run's allowance. **Required, and the absence of a default is the
     * point.** It was `cap?: number` falling back to `FILINGS_PER_RUN`, which
     * is the shape review found at round 4 of #1725: a defaulted cap makes
     * "a call site that forgot to pass it" a silent behaviour change that
     * only a reviewer or a text-matching test can catch, one occurrence at a
     * time. With no default the compiler catches it, at every site, for free
     * — see `filingsPerRun` for the pair of constants this resolves between.
     */
    cap: number;
    /**
     * The repository budget, from `repoFilingsCap` (#3791). **Optional, and
     * the default is the stricter number on purpose**: a door that cannot read
     * the trailing day (`scripts/github-op.ts` takes no growth reading) gets
     * `REPO_FILINGS_PER_DAY`, the fail-closed side, never the raised one.
     */
    repoCap?: number;
  },
): AllowanceReading {
  // Nothing is appended for a filing whose repository cannot be named: there
  // is no budget to count it against, and a row with no key would count as
  // nothing (#3449).
  if (io.budgetKey === null) return { outcome: "UNRESOLVED" };
  const intent: ReservedIntent = {
    ...row,
    // An unkeyed session (no CLAUDE_CODE_SESSION_ID) still gets a key of its
    // own on the INTENT row, so the repository budget counts it and
    // `releaseAllowance` can give it back: a null key can be neither named nor
    // released (#3286). The pid plus a nonce keeps it unique across writers.
    key:
      row.key === null
        ? `unkeyed.${process.pid}.${Math.random().toString(36).slice(2, 10)}${INTENT_KEY_SUFFIX}`
        : `${row.key}${INTENT_KEY_SUFFIX}`,
    origin: io.budgetKey,
    intent: true,
    // A reservation is not a receipt and makes no judgement: the outcome row
    // carries both. See `FilingLedgerRow.intent` for why `emitted` here would
    // double every filing this reserves.
    emitted: false,
    withheldBy: INTENT_PENDING,
    refusal: null,
    overridden: false,
  };
  if (!io.append(intent)) return { outcome: "UNRESERVED" };
  const after = io.readLedger();
  if (after === null) return { outcome: "UNCOUNTABLE", intent };
  // **A filing a verified `jason-ask` admitted is counted and is not refused
  // by either ceiling** (#3909, #3881), and the ask it cites admits ONE filing.
  // The decision is read off the row, once: `jasonAskBy` was set by
  // `verifyJasonAsk` and nothing else, so a caller has no second flag to get
  // wrong. The consumed check is made HERE, on the re-read that includes this
  // intent, for the reason the cap is: two filings citing one ask that both
  // read the ledger first would both see it unspent. The intents are in one
  // total order, so the first to be appended wins and the later one is `LOST`
  // with scope `ask`, whichever process ran first.
  if (typeof row.jasonAskBy === "string") {
    const id = jasonAskIdentity(row.jasonAskBy);
    // The LAST row with this key, as the repository count below takes it: a duplicate key
    // placed earlier must not hide a filing between it and this intent.
    const mine = after.map(r => r.key).lastIndexOf(intent.key);
    // An intent the re-read does not show is placed last, as the repository
    // count below places it: everything on the ledger is then ahead of it.
    const spentBefore =
      id === null
        ? 1
        : [...askFilings(after, mine === -1 ? after.length : mine).entries()].filter(
            ([base, f]) => f.counted && jasonAskIdentity(f.by) === id && base !== intent.key.slice(0, -INTENT_KEY_SUFFIX.length),
          ).length;
    if (spentBefore > 0) return { outcome: "LOST", already: spentBefore, intent, scope: "ask" };
    return { outcome: "WON", intent };
  }
  const ordinal = intentOrdinal(after, intent.key, run, io.now, io.window);
  if (ordinal > io.cap) return { outcome: "LOST", already: ordinal - 1, intent, scope: "run" };
  // The repository's budget, from the SAME re-read, so a filing in flight in
  // another checkout is as visible here as one in this one (#3286).
  const queue = repoIntents(after, io.budgetKey, io.now, io.window);
  const at = queue.lastIndexOf(intent.key);
  const repoOrdinal = at === -1 ? queue.length + 1 : at + 1;
  if (repoOrdinal > (io.repoCap ?? REPO_FILINGS_PER_DAY)) {
    return { outcome: "LOST", already: repoOrdinal - 1, intent, scope: "repository" };
  }
  return { outcome: "WON", intent };
}

/**
 * Give back whatever a reading took, unless it won (#3449).
 *
 * **The one release for every non-WON path.** The doors each wrote their own
 * `if (LOST) release; if (UNCOUNTABLE) release` and a door that forgot one
 * stranded an allowance, in the repository's budget as well as the run's.
 * `UNRESERVED` and `UNRESOLVED` appended nothing, so there is nothing to give
 * back. A WON reading is the caller's to release when its filing fails.
 */
export function releaseUnlessWon(
  reading: AllowanceReading,
  append: (row: FilingLedgerRow) => boolean,
): void {
  if (reading.outcome === "LOST" || reading.outcome === "UNCOUNTABLE") {
    releaseAllowance(reading.intent, append);
  }
}

/**
 * Give back a reservation, by appending rather than by rewriting.
 *
 * Nothing in this file rewrites a row: the total order that appends give is
 * the property the race fix rests on, and a file being rewritten underneath a
 * concurrent reader has no order at all. So a release is a row naming the key
 * it gives back, and `liveIntents` subtracts it from the run's count and the
 * repository's alike.
 *
 * Returns whether the release landed. A release that fails leaves the
 * reservation standing, which costs the run an allowance it did not spend —
 * loud, and the same direction as every other failure here.
 */
export function releaseAllowance(
  intent: ReservedIntent,
  append: (row: FilingLedgerRow) => boolean,
  because?: string,
): boolean {
  return append({
    ...intent,
    key: `${intent.key}${RELEASE_KEY_SUFFIX}`,
    intent: false,
    releases: intent.key,
    ...(because === undefined ? {} : { releasedBecause: because }),
    emitted: false,
    disposition: "DROP",
    withheldBy: COMMAND_BLOCKED,
  });
}

/**
 * How long an intent may stand with no issue under its title before the gate
 * looks for one (#4621). Shorter than `ORPHAN_AFTER_MS`, which waits on a Post
 * event this machine may not have installed: this one asks the tracker.
 */
export const STRANDED_INTENT_GRACE_MS = 10 * 60 * 1000;

/** Slack toward "found": GitHub's clock and this machine's differ, and a miss here would release a real filing. */
const STRANDED_CLOCK_SLACK_MS = 60 * 1000;

/** One issue as the stranded-intent check reads it. */
export interface CreatedIssue {
  title: string;
  createdAt: number;
}

/** The repository's issues created since a time: the read, or why it could not be made. */
export type CreatedIssuesReading = { reading: "READ"; issues: CreatedIssue[] } | { reading: "UNREAD"; why: string };

/**
 * The live reader: the repository's issues (pull requests excluded) created at
 * or after `sinceMs`, by REST, under the tracker's ceiling. A walk that does
 * not finish is UNREAD, never a partial answer.
 */
export async function openIssuesCreatedSince(
  repoSlug: string,
  sinceMs: number,
  connect: () => GitHubClient = createGitHubClient,
): Promise<CreatedIssuesReading> {
  try {
    const { owner, repo } = parseOwnerRepo(repoSlug);
    const client = connect();
    const since = new Date(sinceMs).toISOString();
    const issues: CreatedIssue[] = [];
    for (let page = 1; page <= NET_GROWTH_MAX_PAGES; page++) {
      const response = await withTimeout(
        client.rest.issues.listForRepo({ owner, repo, state: "all", since, per_page: NET_GROWTH_PER_PAGE, page }),
        OPEN_ISSUE_TIMEOUT_MS,
      );
      const rows: unknown = response?.data;
      if (!Array.isArray(rows)) return { reading: "UNREAD", why: `page ${page} of ${repoSlug}'s issues was not a list` };
      for (const row of rows) {
        if (row === null || typeof row !== "object") return { reading: "UNREAD", why: `page ${page} of ${repoSlug}'s issues held a malformed row` };
        const r = row as Record<string, unknown>;
        if (r.pull_request !== undefined) continue;
        const createdAt = typeof r.created_at === "string" ? Date.parse(r.created_at) : Number.NaN;
        if (typeof r.title !== "string" || !Number.isFinite(createdAt)) {
          return { reading: "UNREAD", why: `issue ${String(r.number)} on ${repoSlug} has no readable title or created_at` };
        }
        issues.push({ title: r.title, createdAt });
      }
      if (rows.length < NET_GROWTH_PER_PAGE) return { reading: "READ", issues };
    }
    return { reading: "UNREAD", why: `more than ${NET_GROWTH_MAX_PAGES * NET_GROWTH_PER_PAGE} issues on ${repoSlug} changed since the oldest intent` };
  } catch (e) {
    return { reading: "UNREAD", why: errorText(e) };
  }
}

/** What `releaseStrandedIntents` did. `unchecked` is set when a read failed and the count still includes intents it could not check. */
export interface StrandedReading {
  released: number;
  unchecked: string | null;
}

/**
 * Give back the repository's intents whose issue never appeared (#4621).
 *
 * A `gh issue create` that another PreToolUse hook refused never ran, fires no
 * Post event, and so `liveIntents` cannot tell it from one in flight on a
 * machine without the settle hook: its intent held a repository slot for 24 h.
 * Here a live intent older than `STRANDED_INTENT_GRACE_MS`, with no settle row
 * (a settled call ran, and its filing is the release hook's to judge), is
 * looked for on the tracker by its exact title, created at or after the
 * intent. One REST read covers every candidate. Found: it keeps counting.
 * Absent: a release row is appended carrying `releasedBecause`. The read
 * failing releases nothing and says so (`unchecked`), so an unread tracker never
 * reads as a free slot.
 */
export async function releaseStrandedIntents(
  rows: readonly FilingLedgerRow[],
  origin: string,
  now: number,
  io: {
    append: (row: FilingLedgerRow) => boolean;
    readCreatedSince: (repoSlug: string, sinceMs: number) => Promise<CreatedIssuesReading>;
  },
): Promise<StrandedReading> {
  const settled = new Set<string>();
  for (const row of rows) if (row.settles != null && typeof row.toolUseId === "string") settled.add(row.toolUseId);
  const rowOf = new Map<string, FilingLedgerRow>();
  for (const row of rows) if (row.intent === true && typeof row.key === "string") rowOf.set(row.key, row);
  const stranded: { intent: FilingLedgerRow; at: number }[] = [];
  for (const key of repoIntents(rows, origin, now)) {
    const intent = key === null ? undefined : rowOf.get(key);
    if (intent === undefined || typeof intent.title !== "string" || intent.title === "") continue;
    // A title built at run time ($VAR, $(...), a backtick) is not what the issue will carry: leave it counting.
    if (/[$`]/.test(intent.title)) continue;
    if (typeof intent.toolUseId === "string" && settled.has(intent.toolUseId)) continue;
    const at = Date.parse(intent.at);
    if (!Number.isFinite(at) || now - at <= STRANDED_INTENT_GRACE_MS) continue;
    stranded.push({ intent, at });
  }
  if (stranded.length === 0) return { released: 0, unchecked: null };
  const oldest = Math.min(...stranded.map(s => s.at)) - STRANDED_CLOCK_SLACK_MS;
  const read = await io.readCreatedSince(origin, oldest);
  if (read.reading === "UNREAD") {
    return { released: 0, unchecked: `${stranded.length} intent(s) past the ${STRANDED_INTENT_GRACE_MS / 60000}-minute grace could not be checked for an issue (${read.why})` };
  }
  let released = 0;
  let failed = 0;
  for (const { intent, at } of stranded) {
    const found = read.issues.some(i => i.createdAt >= at - STRANDED_CLOCK_SLACK_MS && ledgerTitle(i.title) === intent.title);
    if (found) continue;
    const gave = releaseAllowance(intent as ReservedIntent, io.append, `no issue with this title after ${intent.at}`);
    if (gave) released++;
    else failed++;
  }
  return {
    released,
    unchecked: failed === 0 ? null : `${failed} intent(s) with no issue could not be released (the ledger write failed)`,
  };
}


/** What a Bash command's own output says about an issue it created: the URL `gh issue create` prints. */
export const FILED_ISSUE_URL = /https?:\/\/[^\s/]+\/[^\s/]+\/[^\s/]+\/issues\/\d+/;

/**
 * What `releaseCommandIntents` concluded. Every outcome but `RELEASED` leaves
 * the intent standing — the cap fails closed (#3809).
 */
export type CommandReleaseReading =
  /** The command failed with an error that proves nothing was sent: its intents were given back. */
  | { outcome: "RELEASED"; released: number }
  /** The command's output names a created issue, so its intent is a real filing. */
  | { outcome: "KEPT_FILED" }
  /** The outcome cannot be read (succeeded without a URL, interrupted, no output): intent kept. */
  | { outcome: "KEPT_UNREADABLE" }
  /** The ledger could not be read or a release could not be written: intent kept, and says so. */
  | { outcome: "UNMEASURED" }
  /** No live intent carries this `tool_use_id`: nothing to do, nothing written. */
  | { outcome: "NO_INTENT" };

/**
 * `gh issue create` errors raised BEFORE any request reaches GitHub: a body
 * file that cannot be read, no credentials, a flag or usage error. Each is
 * matched by a case in test/filing-intent-release.test.ts. Anything else —
 * network, timeout, 5xx, a kill, unknown text — is not in this list.
 */
export const PROVABLY_UNSENT_ERROR = new RegExp(
  [
    String.raw`open [^\n]+: no such file or directory`,
    String.raw`open [^\n]+: permission denied`,
    String.raw`gh auth login`,
    String.raw`unknown flag: `,
    String.raw`required flag\(s\) .* not set`,
    String.raw`must provide \`?--title\`? and \`?--body\``,
    String.raw`accepts \d+ arg\(s\), received \d+`,
    String.raw`unknown command "`,
    // gh resolves `--label` names before it creates the issue (#4384).
    String.raw`could not add label: '[^'\n]*' not found`,
  ].join("|"),
);

/**
 * Whether a Bash command is one simple invocation (or `(cd <dir> && <one
 * create>)`, see `SUBSHELL_CD_CREATE`), so its failure IS its
 * `gh issue create`'s. Any chaining, pipe, redirection, substitution, newline
 * or backslash fails closed — including one inside a quoted title, which costs
 * that command its release and nothing else. Absent text is not plain.
 */
export function isPlainCommand(command: string | null | undefined): boolean {
  if (typeof command !== "string" || command.trim() === "") return false;
  const inner = SUBSHELL_CD_CREATE.exec(command)?.[1];
  const text = inner ?? command;
  return !/[;&|<>`\\\n\r]|\$\(/.test(text);
}

/**
 * `(cd <dir> && gh issue create …)`: the form the kit's filing helper prints (#4384).
 * A subshell of exactly one `cd` to a literal directory and one create joined by
 * `&&`: the cd's failure ends the subshell before the create runs, so a failure
 * is still the create's or proves nothing was sent. Capture 1 is the create,
 * which `isPlainCommand` then checks like any other command; anything around
 * the subshell, or inside it besides these two, does not match.
 */
const SUBSHELL_CD_CREATE = /^\s*\(\s*cd\s+(?:"[^"$`\\\n]*"|'[^'\n]*'|[^\s;&|<>()$`\\'"]+)\s+&&\s+(gh issue create\b[^\n]*)\)\s*$/;

/**
 * The intents a `tool_use_id` reserved that nothing has released yet.
 *
 * File order again (see `liveIntents`): a release cancels only an intent that
 * precedes it, so a second call reusing a key is not freed by the first's.
 */
function liveIntentsOfCall(rows: readonly FilingLedgerRow[], toolUseId: string): ReservedIntent[] {
  const live: ReservedIntent[] = [];
  for (const row of rows) {
    if (row.releases != null) {
      const at = live.map(i => i.key).lastIndexOf(row.releases);
      if (at !== -1) live.splice(at, 1);
      continue;
    }
    if (row.intent === true && row.toolUseId === toolUseId && typeof row.key === "string") {
      live.push(row as ReservedIntent);
    }
  }
  return live;
}

export type CommandSettleReading =
  | { outcome: "SETTLED"; settled: number }
  /** No live, unsettled intent carries this id: nothing written. */
  | { outcome: "NO_INTENT" }
  | { outcome: "UNMEASURED" };

/**
 * Record that a Bash call ran, whatever it printed (#3821): the Post event
 * fired, so its intents are real reservations and stop being candidates for
 * `ORPHAN_AFTER_MS`. Never releases; `releaseCommandIntents` decides that.
 */
export function settleCommandIntents(
  call: { toolUseId: string | null | undefined; event: "PostToolUse" | "PostToolUseFailure"; at?: string },
  io: { readLedger: () => FilingLedgerRow[] | null; append: (row: FilingLedgerRow) => boolean },
): CommandSettleReading {
  if (!call.toolUseId) return { outcome: "NO_INTENT" };
  const rows = io.readLedger();
  if (rows === null) return { outcome: "UNMEASURED" };
  // By `toolUseId`, the join `liveIntents` reads, so the two cannot disagree.
  if (rows.some(r => r.settles != null && r.toolUseId === call.toolUseId)) return { outcome: "NO_INTENT" };
  const todo = liveIntentsOfCall(rows, call.toolUseId);
  if (todo.length === 0) return { outcome: "NO_INTENT" };
  let settled = 0;
  for (const intent of todo) {
    const wrote = io.append({
      ...intent,
      key: `${intent.key}${SETTLE_KEY_SUFFIX}`,
      // The write time, not the intent's: `liveIntents` windows the proof by it.
      at: call.at ?? new Date().toISOString(),
      intent: false,
      settles: intent.key,
      settledOn: call.event,
      emitted: false,
      disposition: "DROP",
      withheldBy: COMMAND_BLOCKED,
    });
    if (wrote) settled++;
  }
  return settled === todo.length ? { outcome: "SETTLED", settled } : { outcome: "UNMEASURED" };
}

/** How stale the newest PostToolUse proof may get before a Bash call writes a fresh one. */
export const HEARTBEAT_EVERY_MS = 60 * 60 * 1000;

/**
 * Write the proof `liveIntents` needs that the PostToolUse settle hook is
 * installed, on a Bash call that settled nothing (#3821).
 *
 * Without it the proof only exists once a successful `gh issue create` has
 * settled, so the first denied create in a fresh ledger would hold its slot for
 * 24 h. A heartbeat is a settle row naming no intent (`settles`: the heartbeat
 * key itself), written only when the newest PostToolUse-written row is older
 * than `HEARTBEAT_EVERY_MS`: the hook running keeps the proof alive, so it
 * does not age out of the window under a lapsed intent, at about one ledger
 * write an hour rather than one per call. It never counts as an intent, a
 * release or a filing.
 */
export function recordHeartbeat(
  io: { readLedger: () => FilingLedgerRow[] | null; append: (row: FilingLedgerRow) => boolean },
  run: string | null,
  now: number = Date.now(),
): "WRITTEN" | "FRESH" | "UNMEASURED" {
  // The proof names the checkout it was written in; with none nameable it proves nothing.
  if (typeof run !== "string") return "UNMEASURED";
  const rows = io.readLedger();
  if (rows === null) return "UNMEASURED";
  for (const row of rows) {
    if (row.settles == null || row.settledOn !== "PostToolUse" || row.run !== run) continue;
    const at = Date.parse(row.at);
    if (Number.isFinite(at) && now - at <= HEARTBEAT_EVERY_MS) return "FRESH";
  }
  const at = new Date(now).toISOString();
  const key = `heartbeat/${at}${SETTLE_KEY_SUFFIX}`;
  const wrote = io.append({
    at,
    run,
    key,
    id: "heartbeat",
    title: "FilingIntentSettle heartbeat",
    symptomHash: "heartbeat",
    category: "correctness",
    severity: null,
    disposition: "DROP",
    refusal: null,
    emitted: false,
    withheldBy: COMMAND_BLOCKED,
    jury: null,
    duplicateOf: [],
    overridden: false,
    refiledAfter: null,
    exemption: null,
    intent: false,
    settles: key,
    settledOn: "PostToolUse",
  } as FilingLedgerRow);
  return wrote ? "WRITTEN" : "UNMEASURED";
}

/**
 * Write the proof `liveIntents` needs from the hook's REGISTRATION, not from a
 * Post event, on the PreToolUse path (#3821, edge (a)).
 *
 * A ledger whose first Bash call is a `gh issue create` a sibling denies has no
 * PostToolUse-written row: the settle hook and its heartbeat run only after a
 * call that ran. When `FilingIntentSettle` is registered in a settings scope
 * (`hookRegistered`), the hook WILL fire after any call that runs, so its
 * absence for this intent says the call never ran, and that is the evidence the
 * lapse needs. Not registered, or not measurable, writes nothing: a create that
 * ran in a consumer without the hook keeps the 24 h hold. At most one row an
 * hour, like `recordHeartbeat`, so it stays inside the window under a lapsed
 * intent.
 */
export function recordRegistrationProof(
  io: { readLedger: () => FilingLedgerRow[] | null; append: (row: FilingLedgerRow) => boolean },
  hookRegistered: () => boolean,
  run: string | null,
  now: number = Date.now(),
): "WRITTEN" | "FRESH" | "NOT_REGISTERED" | "UNMEASURED" {
  if (typeof run !== "string") return "UNMEASURED";
  let registered = false;
  try {
    registered = hookRegistered();
  } catch {
    return "UNMEASURED";
  }
  if (!registered) return "NOT_REGISTERED";
  const rows = io.readLedger();
  if (rows === null) return "UNMEASURED";
  for (const row of rows) {
    if (row.settles == null || row.settledOn !== "Registration" || row.run !== run) continue;
    const at = Date.parse(row.at);
    if (Number.isFinite(at) && now - at <= HEARTBEAT_EVERY_MS) return "FRESH";
  }
  const at = new Date(now).toISOString();
  const key = `registration/${at}${SETTLE_KEY_SUFFIX}`;
  const wrote = io.append({
    at,
    run,
    key,
    id: "registration",
    title: "FilingIntentSettle registered",
    symptomHash: "registration",
    category: "correctness",
    severity: null,
    disposition: "DROP",
    refusal: null,
    emitted: false,
    withheldBy: COMMAND_BLOCKED,
    jury: null,
    duplicateOf: [],
    overridden: false,
    refiledAfter: null,
    exemption: null,
    intent: false,
    settles: key,
    settledOn: "Registration",
  } as FilingLedgerRow);
  return wrote ? "WRITTEN" : "UNMEASURED";
}

/**
 * Does any settings document register `hook` on PostToolUse with a matcher that
 * covers Bash? Name alone is not enough: the same command under Stop, or under
 * a Write matcher, would never fire after a Bash call. A document that does not
 * parse throws, so the caller reads UNMEASURED rather than "not registered".
 */
export function settingsRegisterPostToolUseBash(docs: readonly string[], hook: string): boolean {
  for (const doc of docs) {
    const parsed = JSON.parse(doc) as { hooks?: { PostToolUse?: unknown } };
    const groups = parsed?.hooks?.PostToolUse;
    if (!Array.isArray(groups)) continue;
    for (const g of groups as { matcher?: unknown; hooks?: unknown }[]) {
      const m = typeof g?.matcher === "string" ? g.matcher : "";
      const coversBash = m === "" || m === "*" || new RegExp(`^(?:${m})$`).test("Bash");
      if (!coversBash || !Array.isArray(g.hooks)) continue;
      if ((g.hooks as { command?: unknown }[]).some(h => typeof h?.command === "string" && commandNamesHook(h.command, hook))) return true;
    }
  }
  return false;
}

/** Is `FilingIntentSettle` registered on PostToolUse for Bash in a settings scope of this project or machine? Throws on an unparseable scope. */
export function filingIntentSettleRegistered(projectRoot: string, home: string = homedir()): boolean {
  const docs = [
    join(projectRoot, ".claude", "settings.json"),
    join(projectRoot, ".claude", "settings.local.json"),
    join(home, ".claude", "settings.json"),
    join(home, ".claude", "settings.local.json"),
  ]
    .filter(p => existsSync(p))
    .map(p => readFileSync(p, "utf-8"));
  return settingsRegisterPostToolUseBash(docs, "FilingIntentSettle");
}

/**
 * Give back the intents a Bash command reserved when it ended without filing (#3809).
 *
 * `hooks/VerifyPhaseLock.hook.ts` releases only when its own stage refuses, so
 * an admitted `gh issue create` that then fails (missing `--body-file`, no
 * network, no auth) left its intent live for the whole window. The tool door
 * releases on a failed create; this is the Bash door's equivalent, run by a
 * PostToolUseFailure hook that cannot rebuild the intent's key and so finds it
 * by `toolUseId`.
 *

 * **Only a failure whose output matches `PROVABLY_UNSENT_ERROR` releases.** A successful call (`failed`
 * false) never does, whatever it printed: gh prints the URL on success and a
 * success without one was redirected, which is unreadable, not unfiled. An
 * interrupted call may have created the issue before the interrupt.
 */
export function releaseCommandIntents(
  call: {
    toolUseId: string | null | undefined;
    failed: boolean;
    interrupted?: boolean;
    output: string | null | undefined;
    /** The Bash command text. Released only when it is one plain `gh issue create`, bare or as `(cd <dir> && gh issue create …)` (see `isPlainCommand`). */
    command?: string | null;
  },
  io: { readLedger: () => FilingLedgerRow[] | null; append: (row: FilingLedgerRow) => boolean },
): CommandReleaseReading {
  if (!call.toolUseId) return { outcome: "NO_INTENT" };
  const rows = io.readLedger();
  if (rows === null) return { outcome: "UNMEASURED" };
  const live = liveIntentsOfCall(rows, call.toolUseId);
  if (live.length === 0) return { outcome: "NO_INTENT" };
  if (typeof call.output === "string" && FILED_ISSUE_URL.test(call.output)) return { outcome: "KEPT_FILED" };
  // A failure is the COMMAND's, not necessarily the create's: in
  // `URL=$(gh issue create …) && gh issue comment …` or `gh issue create … >/dev/null; false`
  // the issue exists and its URL is not in the output. Only a command with no
  // operator that could separate the two reads as "the create failed".
  if (!call.failed || call.interrupted === true || typeof call.output !== "string" || !isPlainCommand(call.command)) {
    return { outcome: "KEPT_UNREADABLE" };
  }
  // Only an error that proves nothing was sent releases (Decisions ruling,
  // #3809 comment): a network error, timeout, kill or any unrecognised output
  // may follow a create the server already accepted, so those keep the intent.
  if (!PROVABLY_UNSENT_ERROR.test(call.output)) return { outcome: "KEPT_UNREADABLE" };
  let released = 0;
  for (const intent of live) if (releaseAllowance(intent, io.append)) released++;
  return released === live.length ? { outcome: "RELEASED", released } : { outcome: "UNMEASURED" };
}

/** The refusal an agent reads when the run has spent its allowance. */
export function overCapReason(
  run: string,
  already: number,
  target: CommentTarget,
  cap: number,
  /**
   * What set the cap (#2086). Required, for the reason `cap` is: a site that
   * forgot it would refuse without saying whether the ceiling applied.
   * `null` where the ceiling was never consulted.
   */
  growth: NetGrowthBasis | null,
  /**
   * Why the committed config could not be read, when it could not (#2318's
   * split). Then `cap` is the strict fallback, not the project's number, and
   * the reason says so FIRST: a refusal leading with "the cap is 1" is read as
   * the real cap, and the agent stops when a fetch was the whole repair.
   */
  unreadConfig?: string,
  /** Which count refused (#3286). The repository's says so, and says it is shared. */
  scope: CapScope = "run",
  /** The committed override that raised the repository's budget (#3934), so the number named is the one decided. */
  repoBudget?: number,
  /** The committed config was unreadable, so the repository budget was decided strict (#3984): name the number the stage decided against. */
  repoStrict = false,
  /** Intents the count includes that could not be checked against the tracker (#4621). */
  uncheckedIntent?: string,
): string {
  // The repository's refusal names its own cap and why (#3791); the per-run
  // sentence about the ceiling would describe a different number beside it.
  const basis = scope === "repository" ? null : netGrowthSentence(growth);
  const repoReading = repoFilingsCap(growth, repoBudget, repoStrict || unreadConfig !== undefined);
  return [
    ...(unreadConfig === undefined
      ? []
      : [
          `UNMEASURED — the committed config could not be read (${unreadConfig}), so fetch origin/main, then retry. ` +
            `The cap below is the strict fallback, not this project's own.`,
          "",
        ]),
    scope === "repository"
      ? `this repository has already had ${already} issue(s) filed in the last ${RUN_WINDOW_MS / 3_600_000}h ` +
        // The number and its reason come from ONE call, so they cannot describe
        // different decisions; for this scope the `cap` parameter is not read.
        `across every checkout, and the budget is ${repoReading.cap}: repository cap ${repoReading.cap} (${repoReading.why}). ` +
        `The overflow is a comment. It is ONE budget ` +
        `for the whole fleet, so a fresh worktree does not bring a fresh allowance.` +
        (uncheckedIntent === undefined ? "" : ` The count includes intents that were not given back: ${uncheckedIntent}.`)
      : `this run has already filed ${already} issue(s) in the last ${RUN_WINDOW_MS / 3_600_000}h, and the cap is ` +
        `${cap}. The overflow is a comment.`,
    ...(basis === null ? [] : ["", `  ${basis}`]),
    "",
    `  ${commentTargetSentence(target)}`,
    "",
    `  run: ${run}`,
    "",
    "  There is no argument against this and no label waives it by argument. It is a count, not",
    "  a judgement about your finding, which may well be a good one — the cap exists because a",
    "  per-finding judgement drifts and a count does not. If several findings belong on the",
    "  tracker, they are one issue naming every instance, not several.",
    "",
    "  Two routes exist and neither is an argument. A title a MERGED plan names is exempt,",
    "  because somebody had to merge the plan. Work the project has itself declared to be in",
    "  its work queue gets a HIGHER ceiling — still counted, still reserved, still finite, and",
    "  the number above is already that ceiling if this filing qualified. Both are recorded on",
    "  the row.",
  ].join("\n");
}

/**
 * The refusal when the allowance cannot be RESERVED (#1595).
 *
 * Separate text from `uncountableCapReason`, because an operator repairs a
 * different half: that one is a file that cannot be read, this one a file
 * that cannot be written. The refusal is the same because the consequence is
 * the same — the cap's state did not change, so the cap did not hold.
 */
export function unreservedCapReason(
  run: string,
  target: CommentTarget,
  cap: number,
): string {
  return [
    `this run's allowance could not be RESERVED: the intent row could not be appended to ` +
      `${ledgerPath()}. The cap is ${cap} per run and it is not measurable right now.`,
    "",
    `  ${commentTargetSentence(target)}`,
    "",
    `  run: ${run}`,
    "",
    "  This refuses rather than allowing, and the symmetry is deliberate: a ledger that cannot",
    "  be WRITTEN is not a broken instrument beside the gate, it is the gate's own state failing",
    "  to change. Allowing here would mean anything able to make one file unwritable switches the",
    "  cap off. Repair or move the file — an operator's job, not a re-draft of this filing.",
  ].join("\n");
}

/**
 * The refusal when the allowance cannot be counted at all (#1595).
 *
 * Names the ledger, because this is the one refusal in the file an OPERATOR
 * has to act on rather than the agent: nothing the filer writes will change
 * it, and the remedy is to repair or move the file. Says so, so the agent
 * does not spend a turn re-drafting a body that was never the problem.
 */
export function unreadableRunReason(
  why: string,
  target: CommentTarget,
  cap: number,
): string {
  return [
    `this filing's RUN could not be read, so there is no denominator to count against:`,
    `${why}. The cap is ${cap} per run and this directory's run is unknown.`,
    "",
    `  ${commentTargetSentence(target)}`,
    "",
    "  This is NOT the same as filing from somewhere that is not a checkout — that is an",
    "  answer, and it shares one allowance with every other such directory. A read that",
    "  failed is not an answer, and treating it as one would move a real checkout into the",
    "  shared allowance every time git timed out. Nothing about your finding is in question.",
  ].join("\n");
}

export function uncountableCapReason(run: string, target: CommentTarget): string {
  return [
    `the filing ledger at ${ledgerPath()} is present and could not be read, so this run's`,
    `allowance cannot be counted. An unreadable ledger is not an empty one — an ABSENT ledger`,
    "is a machine that has filed nothing and allows — so this refuses rather than restoring a",
    "full allowance to anything that can make one file unreadable.",
    "",
    `  ${commentTargetSentence(target)}`,
    "",
    `  run: ${run}`,
    "",
    "  Nothing about your finding is in question and re-drafting it will not help. Repair or",
    "  move the ledger, or post the comment above. No label waives this one either.",
  ].join("\n");
}

/**
 * The closed list of reasons a finding cannot be a comment (#1595).
 *
 * **THE RECORD, NOT THE GATE. `FILINGS_PER_RUN` above is the gate.** This
 * check was written as the bar and it is not one: applied on 2026-10-24 to
 * the three issues filed that day, all three cleared it on individually
 * sound arguments, because *it makes a green check lie* admits any true
 * finding in a repository about checks that lie. It stays because a
 * declaration is cheap to read, cheap to audit, and is the column that makes
 * a per-class not-useful rate computable later. It stops nothing on its own.
 *
 * **DO NOT ADD A FOURTH.** A clause added later to admit one good finding is
 * how the leak comes back, and it will look reasonable at the time.
 * `test/issue-filing-gate.test.ts` binds the size of this object for exactly
 * that reason — growing it fails the suite, which is the only form of "do
 * not" that survives the next agent who has a good reason.
 *
 * **A declaration, not a judgement.** `lib/finding-arbiter.ts`'s header has
 * said since it was written that `Disposition` defaults to `COMMENT` and that
 * `ISSUE` requires an explicit declared reason from the caller
 * (`Finding.outOfScope`). That decision never reached this file: the header
 * above lists three stages that genuinely cannot run at a PreToolUse hook —
 * no verifier group, no PR diff, no branch to scope against — and the
 * out-of-scope declaration travelled with them without being one of them. It
 * needs nothing but the command line this hook already holds.
 *
 * **Closed, and not free text.** A free-text `--reason` is the same bar as
 * `NO_CLAIM`, which three of four filings on 2026-10-23 cleared in one
 * sentence each. The research behind #1595 is that per-finding judgement
 * drifts and categorical lists do not: Cloudflare's 1.2-findings-per-review
 * comes from a *"What NOT to Flag"* exclusion list, and Google Tricorder's
 * only published threshold acts on the analyzer rather than on the finding.
 *
 * **This is NOT a severity gate and NOT a worthiness score.** Both are
 * excluded deliberately above and #1261 asked for duplicates-and-already-known
 * in those words. Nothing here reads how bad the finding is. It reads whether
 * somebody said which of three things is true of it.
 *
 * The first three values are the #1595 names, verbatim; #3881 added `jason-ask`. Adding another is an edit
 * to this object and a row in `test/issue-filing-gate.test.ts`; widening it to
 * anything a caller can spell is the failure the whole mechanism exists to
 * prevent.
 */
export const COMMENT_EXEMPTIONS = {
  "out-of-pr-diff": "the subject is outside any open PR's diff",
  "evidence-expires": "the evidence expires — logs, or a measurement population",
  "green-check-lies": "it makes a green check lie",
  // The fourth (#3881), and the only one whose claim the gate CHECKS: a
  // declaration naming it is verified against a comment on the tracker
  // (`jasonAskCitation`, `verifyJasonAsk`) before it waives anything. It is
  // not listed in the refusal that offers the other three
  // (`exemptionReason`): the refusal must not advertise it to every filer.
  "jason-ask": "the repository owner asked for this issue, in words recorded on the tracker",
} as const;

/** One of the four declarations above (the fourth, `jason-ask`, is #3881). There is no fifth and no `other`. */
export type CommentExemption = keyof typeof COMMENT_EXEMPTIONS;

/**
 * The words a caller writes to declare one.
 *
 * In the title or body rather than in a flag, for two reasons. It is where
 * `namedClaim` already looks, so a filing carries its declarations in one
 * place and the chokepoint needs one reading; and the declaration ends up in
 * the issue a human later opens, which is the only position from which the
 * per-class not-useful rate this records can ever be interpreted.
 *
 * Deliberately not a `--label`: a label `gh` does not already know about
 * fails the create outright, with a message about labels, which would hide
 * this gate behind an unrelated error.
 */
export const EXEMPTION_PREFIX = "Cannot be a comment:";

/**
 * The `MALFORMED` sentence, naming every section the body is short (#1741).
 *
 * Composed here rather than at the refusal site so the refusal carries one
 * string the suite can assert on, and so the list comes from
 * `requiredSections` rather than being retyped — a refusal that names a
 * different set of sections from the one that produced it is a refusal an
 * agent cannot satisfy.
 *
 * **It names the headings, not the field ids.** The heading is what an agent
 * has to type into the body; an id is a fact about a YAML file they are not
 * editing.
 */
export function malformedReason(missing: readonly string[]): string {
  const both = requiredSections("everyday-work").map(headingFor);
  return (
    `the body is short ${missing.length} section(s) every issue needs: ${missing.join(", ")}. ` +
    `An issue naming no files cannot be checked against rule 2 and cannot be scanned for the ` +
    `file overlaps that put four agents on one file, and an issue with no "how we will know" ` +
    `is one nobody can close on evidence. The floor is ${both.join(", ")} — spec work also ` +
    `needs ${headingFor(requiredSections("spec-work").find(s => s.id === "criteria")!)}, ` +
    `which the form asks for as a heading and this gate does not, because a consumer reporting a ` +
    `problem upstream cannot know a criterion id`
  );
}

/**
 * The criterion ids a filing can name, or why they could not be read (#3053).
 *
 * `MEASURED` carries `answerableIds` of the checkout's spec sweep — the
 * population `scripts/board-snapshot.ts` hands `criterionAnswer` when it
 * builds `criteria-named`. `UNMEASURED` is never an empty list: read as "no
 * ids", every filing naming a real criterion would be refused for naming
 * none, which is the reason `closingCriteria` returns `null` rather than `[]`.
 */
export type CriterionReading =
  | { reading: "MEASURED"; ids: readonly string[] }
  | { reading: "UNMEASURED"; why: string };

/** A spec sweep as a criterion reading — the sweep's own reasons when it refused. */
export function criterionReadingOf(sweep: SpecSweep): CriterionReading {
  return sweep.reading === "UNMEASURED"
    ? { reading: "UNMEASURED", why: `the spec sweep could not be taken: ${sweep.unmeasuredReasons.join("; ")}` }
    : { reading: "MEASURED", ids: answerableIds(sweep) };
}

/**
 * The criterion population for a filing bound for `attempt`'s tracker (#3053).
 *
 * A filing bound for ANOTHER tracker names criteria that tracker's specs
 * state, which this checkout does not hold, so it is UNMEASURED rather than
 * read against the wrong population — the argument `corpusSlug` makes for the
 * dedupe, and the tracker is compared through `corpusSlug`'s own binding.
 * Read against this checkout's specs instead, a consumer naming the target's
 * real criterion would be refused for naming none. `ownSlug` is a thunk so
 * the origin is read only for a clause that names a `--repo`.
 *
 * **`repo: null` is this checkout's own only for a clause this file can
 * vouch for** (review of #3061, round 2). A GraphQL createIssue names its
 * tracker by an opaque `repositoryId` (`targetOpaque`), and a clause behind
 * a wrapper or after a sibling `export GH_REPO=…` reads `directGh: false`.
 * Either target is unknown, so either is UNMEASURED: in both directions an
 * answer read from these specs would be about the wrong repository.
 */
export function criteriaForTarget(
  own: CriterionReading,
  ownSlug: () => string | null,
  attempt: Pick<FilingAttempt, "repo" | "directGh" | "targetOpaque">,
): CriterionReading {
  const { repo } = attempt;
  if (repo === null) {
    if (attempt.targetOpaque === true) {
      return {
        reading: "UNMEASURED",
        why:
          "the filing names its tracker by an opaque node id (a GraphQL createIssue's " +
          "repositoryId), so whose specs state the criteria it can name is unknown",
      };
    }
    if (!attempt.directGh) {
      return {
        reading: "UNMEASURED",
        why:
          "the clause does not invoke gh directly, or a sibling clause sets GH_REPO, so which " +
          "tracker it reaches, and whose specs state its criteria, is unknown",
      };
    }
    return own;
  }
  const target = ghRepoTarget(repo);
  const mine = ownSlug();
  if (target !== null && mine !== null && target.toLowerCase() === mine.toLowerCase()) return own;
  return {
    reading: "UNMEASURED",
    why:
      `the filing targets \`${repo}\`, whose criteria that repository's specs state, and this ` +
      `checkout ${mine === null ? "names no GitHub repository it could be compared with" : `is \`${mine}\``}`,
  };
}

/**
 * The `MALFORMED` sentence for a filing that names no criterion (#3053).
 *
 * **Both accepted forms, and the id form is a placeholder on purpose.** An
 * agent re-filing pastes the refusal. `SC-<id>` names no criterion, so the
 * paste cannot attribute the issue to one it never served; the declaration
 * half does read, and that is the answer the board itself accepts, so a
 * pasted refusal can only ever say "none". `NAMES_NONE` is interpolated,
 * never retyped, so the spelling the board matches is the one shown.
 */
export function noCriterionReason(): string {
  return (
    `the filing names no criterion and does not say it serves none, so board-conformance's ` +
    `criteria-named reading counts it short, and that reading runs inside every open pull ` +
    `request's stage-ladder shard. Name the criterion it serves as ` +
    `\`It serves SC-<id>: …\`, using an id a spec under specs/ states, or, if it serves none, ` +
    `write \`It ${NAMES_NONE}: …\` — those words, single-spaced, in any letter case`
  );
}

/**
 * Which declaration a filing makes, or `null` for none.
 *
 * **The token must be one of the four.** A prefix with an unknown word after
 * it reads as no declaration at all rather than as a declaration of something
 * else, because the hole in every format-only check is a value nobody can
 * look up — the same hole `namedClaim` closes by BOUNDING the claim number
 * instead of merely requiring a digit.
 *
 * All matches are scanned and the first recognised one wins, so a body that
 * discusses the mechanism before declaring against it still reads.
 *
 * ## The refusal text must not satisfy this
 *
 * `exemptionRefusal` lists the three tokens, and an agent that pastes a
 * refusal into the body it re-files with would otherwise clear the gate using
 * the gate's own words — an allowlist that names what it exempts becomes
 * evidence those things were named. The list is rendered so that no line of
 * it parses here, and `test/issue-filing-gate.test.ts` asserts that by feeding
 * the refusal back through this function rather than by trusting the layout.
 */
export function declaredExemption(text: string): CommentExemption | null {
  for (const m of text.matchAll(/cannot\s+be\s+a\s+comment\s*:\s*`?([a-z][a-z-]*)/gi)) {
    const token = m[1].toLowerCase();
    if (Object.hasOwn(COMMENT_EXEMPTIONS, token)) return token as CommentExemption;
  }
  return null;
}

/**
 * Runway cards (#4890; the twin of a classifier kept elsewhere, which this copies,
 * so a card its prep refuses is a card this gate refuses). The lane goals' rule: a runway card comes from a goal step or a
 * consumer's milestone, never from a merged pull request's `## Follow-ups`, and under #4815 only a high finding becomes a
 * card. In one consumer repository's week to 2026-12-19, 21 of its 108 closes were runway cards (that repository's #3116, goal-3.2 count).
 *
 * A card names its own origin on two lines: a line-start `Source:` line (bold or a list item allowed) and the
 * `Cannot be a comment:` exemption line. Only those are read, one sentence at a time. The exemption line counts only when a
 * token follows its colon, as `declaredExemption` reads it, so prose quoting the label mid-line opens no origin line.
 * Known limit (that consumer's #3043): a sentence's negation isn't read, so "PR #N's Follow-ups list other gaps, not the
 * subject" refuses. That fails closed, and the refusal quotes the sentence and says to reword it.
 */
const RUNWAY_ORIGIN_LINE = /(?:^[ \t>*_-]*(Source)[*_]*[ \t]*:|cannot\s+be\s+a\s+comment\s*:(?=\s*`?[a-z][a-z-]*))([^\n]*)/gim; // regex-backtracking-ok: `^` under the m flag starts only at line starts and the leading class excludes the literal after it, so the cost is linear (4x input, 4x time, measured)
/** A sentence naming a pull request, and one naming its Follow-ups (or its issue's Not-in-this-issue list). */
const RUNWAY_PR_REF = /\b(?:PR|pull request) ?#\d+/i;
const RUNWAY_FOLLOW_UPS = /\bfollow[- ]?ups?\b|\bnot in this issue\b/i;
/** A high finding, as #4815 words it: one of its four kinds at the start of a `High:` line, then where real use reaches it. */
const RUNWAY_HIGH_LINE = /^[ \t>*_-]*High[*_]*[ \t]*:[*_ \t]*(?:(?:an?|the)[ \t]+)?(?:wrong behaviou?r|data loss|security|broken gate)\b[^\n\w]*\w/im; // regex-backtracking-ok: same shape as RUNWAY_ORIGIN_LINE: line-start anchored, the leading class excludes the literal after it

/** The origin line and the sentence on it that names a pull request's Follow-ups as the card's source, or null when none does. */
export function runwaySource(text: string): { line: "Source" | "Cannot be a comment"; sentence: string } | null {
  for (const m of text.matchAll(RUNWAY_ORIGIN_LINE)) {
    for (const s of m[2].split(/(?<=[.!?])\s+/)) {
      if (RUNWAY_PR_REF.test(s) && RUNWAY_FOLLOW_UPS.test(s)) {
        return { line: m[1] ? "Source" : "Cannot be a comment", sentence: s.trim() };
      }
    }
  }
  return null;
}

/**
 * The refusal reason for a card whose origin line names a pull request's Follow-ups with no `High:` line, or null.
 * The origin lines are read from the title and the body (the text `declaredExemption` reads); the High line from the body
 * only, so a title cannot pass a card.
 */
export function runwayFollowUpReason(title: string, body: string): string | null {
  const src = runwaySource(`${title}\n${body}`);
  if (src === null || RUNWAY_HIGH_LINE.test(body)) return null;
  return (
    `its ${src.line} line names a pull request's Follow-ups as its source ("${src.sentence.slice(0, 200)}"), and a runway ` +
    `card comes from a goal step or a consumer's milestone, never from a merged pull request's Follow-ups (rungate #4815: ` +
    `only a high finding becomes work). A low finding is answered Noted onto docs/review-notes.md in its own pull request, ` +
    `and nothing is filed. A high one passes with a line "High: <wrong behavior, data loss, security or broken gate>, ` +
    `<where real use reaches it>". A card a goal step sources names that step on its Source line, with no Follow-ups wording: ` +
    `reword the quoted sentence if it is not the card's source`
  );
}

/** The recorded ask a `jason-ask` filing cites, read out of its body (#3881). */
export interface JasonAskCitation {
  /** `Jason, <YYYY-MM-DD>: "<words>"` — the line the comment must open with. */
  line: string;
  /** The `https://github.com/<owner>/<repo>/issues/<N>#issuecomment-<id>` URL, as written. */
  url: string;
  owner: string;
  repo: string;
  commentId: number;
}

/**
 * The recorded ask a body cites, or `null` when it names no complete one.
 *
 * Two things together: a line `Jason, <YYYY-MM-DD>: "<words>"` (text may
 * follow the closing quote on that line) and the URL of a GitHub comment. The
 * first of each wins. Neither is believed here — `verifyJasonAsk` reads the
 * comment — so this is the parse and nothing more. The `words` hold no double
 * quote, so the line's end is unambiguous and the comparison is exact.
 */
export function jasonAskCitation(body: string): JasonAskCitation | null {
  const quoted = /^[ \t]*(Jason, (\d{4}-\d{2}-\d{2}): "[^"\n]+")/m.exec(body);
  const link = /https:\/\/github\.com\/([A-Za-z0-9][A-Za-z0-9-]*)\/([A-Za-z0-9._-]+)\/(?:issues|pull)\/\d+#issuecomment-(\d+)/.exec(body);
  if (quoted === null || link === null) return null;
  return { line: quoted[1], url: link[0], owner: link[1], repo: link[2], commentId: Number(link[3]) };
}

/**
 * The identity of the comment an ask is recorded in: `owner/repo#commentId`,
 * lowercased (#3909). **The ask is the comment, not its spelling**: the owner's
 * case, `issues` against `pull` in the path, and a leading-zero id are the same
 * comment, so a second spelling of one URL cannot be a second ask. `null` when
 * `url` is not a comment URL. `jasonAskCitation` is the one parse; this reads
 * the URL through it.
 */
export function jasonAskIdentity(url: string): string | null {
  const c = jasonAskCitation(`Jason, 2000-01-01: "x"\n${url}`);
  return c === null ? null : `${c.owner.toLowerCase()}/${c.repo.toLowerCase()}#${c.commentId}`;
}

/**
 * The filings in a ledger that carry a `jason-ask`, one entry per filing (#3909).
 *
 * **A filing is counted once.** The Bash path writes an intent row
 * (`<key>#intent`) and later an outcome row (`<key>`), both carrying the same
 * `jasonAskBy`, so a filing is named by its base key: the outcome row's key, or
 * the intent row's key minus the suffix. It is `counted` when its outcome row
 * was emitted and its intent was not released, or its intent row was not released
 * (standing or settled: a settled one ran, so it stays spent even if no outcome row landed). A RELEASED reservation never
 * reached the tracker, so neither its intent nor the outcome row written ahead of
 * it is consumption of the ask; a SETTLED one stands behind its outcome row, so
 * the ask stays spent. A row with no session key is its own filing under a private base.
 *
 * `before` limits WHICH filings are looked at to those with a row ahead of that
 * ledger position, so a reservation can ask what came before it; every row is
 * still read for the release, settle and outcome that decide whether they count.
 */
export function askFilings(
  rows: readonly FilingLedgerRow[],
  before: number = rows.length,
): Map<string, { by: string; counted: boolean }> {
  const keys = new Set(rows.map(r => r.key));
  const baseOf = (r: FilingLedgerRow, i: number): string =>
    typeof r.key !== "string"
      ? `\u0000unkeyed#${i}`
      : r.intent === true && r.key.endsWith(INTENT_KEY_SUFFIX)
        ? r.key.slice(0, -INTENT_KEY_SUFFIX.length)
        : r.key;
  const inWindow = new Set<string>();
  rows.forEach((r, i) => {
    if (i < before && typeof r.jasonAskBy === "string") inWindow.add(baseOf(r, i));
  });
  // An unkeyed session's outcome row (null key) cannot be linked to its intent by key, so the
  // release of that intent never reaches it. Link them by the ask: such an outcome row is given
  // back when an unkeyed intent citing the same ask was released and none of them still stands
  // or was settled. Fail-closed otherwise.
  const unkeyedState = new Map<string, { released: boolean; live: boolean }>();
  for (const [i, r] of rows.entries()) {
    // Only intents AHEAD of the position asking: the asking filing's own live intent is not a
    // standing reservation that keeps an earlier released one counted.
    if (i >= before || r.intent !== true || typeof r.key !== "string" || typeof r.jasonAskBy !== "string" || !r.key.startsWith("unkeyed.")) continue;
    const s = unkeyedState.get(r.jasonAskBy) ?? { released: false, live: false };
    if (keys.has(`${r.key}${RELEASE_KEY_SUFFIX}`)) s.released = true;
    else s.live = true;
    unkeyedState.set(r.jasonAskBy, s);
  }
  const filings = new Map<string, { by: string; counted: boolean }>();
  rows.forEach((r, i) => {
    if (typeof r.jasonAskBy !== "string") return;
    const base = baseOf(r, i);
    if (!inWindow.has(base)) return;
    const unkeyedGivenBack = typeof r.key !== "string" && unkeyedState.get(r.jasonAskBy)?.released === true && !unkeyedState.get(r.jasonAskBy)?.live;
    const counted =
      r.intent === true
        ? typeof r.key !== "string" || !keys.has(`${r.key}${RELEASE_KEY_SUFFIX}`)
        : // The hook appends the outcome row at PreToolUse and releases the INTENT later, when the
          // command provably sent nothing: an outcome row whose intent was released is not consumption.
          r.emitted === true && (typeof r.key !== "string" ? !unkeyedGivenBack : !keys.has(`${r.key}${INTENT_KEY_SUFFIX}${RELEASE_KEY_SUFFIX}`));
    const prev = filings.get(base);
    filings.set(base, { by: r.jasonAskBy, counted: counted || (prev?.counted ?? false) });
  });
  return filings;
}

/** The facts of a cited comment the check reads: who wrote it, what it says, when. */
export interface JasonAskComment {
  login: string;
  body: string;
  /** ISO `created_at` of the comment; absent or unparseable is unverified. */
  createdAt?: string;
}

const DAY_MS = 86_400_000;

/**
 * Is the cited comment the repository owner's record of the quoted ask? (#3881)
 *
 * **Owner-only (Jason, 2026-12-06, PR #3882).** The pipeline account,
 * the configured bot login, is the login every agent posts as, so trusting it lets
 * the agents the cap constrains write their own waiver. Only a comment whose
 * author is the owner of the repository the filing goes to counts, and the
 * owner in the URL has to be that same owner. A filer with no resolvable owner
 * verifies nothing.
 *
 * **Every way to be unsure is a refusal, spelled out.** An unreadable comment,
 * another author, a first line that is not the cited one, or a comment created
 * more than a day from the cited date is `verified: false` with a reason, and
 * the caller refuses `JASON_ASK_UNVERIFIED` — never the cap's refusal.
 */
export async function verifyJasonAsk(
  body: string,
  filingSlug: string | null,
  read: (ref: { owner: string; repo: string; commentId: number }) => Promise<JasonAskComment>,
): Promise<{ verified: true; url: string } | { verified: false; reason: string }> {
  const cited = jasonAskCitation(body);
  if (cited === null) {
    return {
      verified: false,
      reason:
        'the filing declares jason-ask but names no recorded ask: it needs a line `Jason, <YYYY-MM-DD>: "<words>"` ' +
        "and the URL of the GitHub issue comment that opens with that same line",
    };
  }
  const filingOwner = filingSlug === null ? null : filingSlug.split("/")[0];
  if (filingSlug === null || filingOwner === null || filingOwner === "") {
    return { verified: false, reason: "the repository being filed to has no resolvable owner, so no comment can be the owner's" };
  }
  if (cited.owner.toLowerCase() !== filingOwner.toLowerCase()) {
    return {
      verified: false,
      reason: `the cited comment ${cited.url} is on ${cited.owner}'s repository, not the repository owner's (${filingOwner})`,
    };
  }
  if (`${cited.owner}/${cited.repo}`.toLowerCase() !== filingSlug.toLowerCase()) {
    return {
      verified: false,
      reason: `the cited comment ${cited.url} is on ${cited.owner}/${cited.repo}, not on the repository being filed to (${filingSlug}): an ask binds to the repository it was made on`,
    };
  }
  let comment: JasonAskComment;
  try {
    comment = await read(cited);
  } catch (e) {
    return {
      verified: false,
      reason: `the cited comment ${cited.url} could not be read (${e instanceof Error ? e.message : String(e)}), so the ask was not checked`,
    };
  }
  const author = String(comment.login ?? "").toLowerCase();
  if (author !== filingOwner.toLowerCase()) {
    return {
      verified: false,
      reason:
        `the cited comment ${cited.url} was written by ${author === "" ? "an unnamed account" : author}, ` +
        `not by the repository owner (${filingOwner}): only the owner's own comment records the ask`,
    };
  }
  const first = String(comment.body ?? "").trimStart().split("\n", 1)[0];
  if (!first.startsWith(cited.line)) {
    return {
      verified: false,
      reason: `the cited comment ${cited.url} does not begin with the quoted line ${cited.line}`,
    };
  }
  const written = Date.parse(String(comment.createdAt ?? ""));
  const claimed = Date.parse(`${cited.line.slice("Jason, ".length, "Jason, ".length + 10)}T00:00:00Z`);
  if (Number.isNaN(written) || Number.isNaN(claimed) || Math.abs(written - (claimed + DAY_MS / 2)) > DAY_MS) {
    return {
      verified: false,
      reason: `the cited comment ${cited.url} was not created on the quoted date (created ${comment.createdAt ?? "at an unknown time"})`,
    };
  }
  return { verified: true, url: cited.url };
}

/** The live reader of a cited comment: one REST read, under the tracker's ceiling. */
export async function openJasonAskComment(
  ref: { owner: string; repo: string; commentId: number },
  connect: () => GitHubClient = createGitHubClient,
): Promise<JasonAskComment> {
  const res = await withTimeout(
    connect().rest.issues.getComment({ owner: ref.owner, repo: ref.repo, comment_id: ref.commentId }),
    OPEN_ISSUE_TIMEOUT_MS,
  );
  return {
    login: String(res.data?.user?.login ?? ""),
    body: String(res.data?.body ?? ""),
    createdAt: String(res.data?.created_at ?? ""),
  };
}

/**
 * Where the comment should go instead, when this gate refuses a filing.
 *
 * **A refusal that does not name the alternative becomes a refusal everybody
 * routes around**, which is the argument `refusalMessage` already makes and
 * the three VERIFY-lock bypasses in `lib/issue-create-override.ts` are what
 * it looks like when it is ignored. #1595 asks for the target by name — *post
 * this as a comment on PR #N or issue #M* — and for the message to say which.
 *
 * One discriminator, and `NO_PR` is a reading rather than a gap: a branch
 * with no open PR is a real state an agent can act on (open the PR, or post
 * on the issue the work is claimed under), and it is a different fact from a
 * lookup that could not be performed. Collapsing them would be the Silent
 * Default Substitution `.claude/rules/config-access.md` forbids, in the one
 * sentence the agent actually reads.
 */
export type CommentTarget =
  /**
   * `closingRefs` is how many closing references the PR's body carries
   * (#4706); absent means it was not read, which never excuses a refusal.
   */
  | { reading: "PR"; number: number; branch: string; closingRefs?: number }
  | { reading: "NO_PR"; branch: string }
  | { reading: "UNMEASURED"; why: string };

/**
 * No target was looked up, said as a reading.
 *
 * The DEFAULT for `adjudicateFiling`, so the adjudicator stays a pure
 * function of what it was handed and a caller that wants the network says so.
 * `filingGate` supplies the live one; `evals/` and the unit rows do not, and
 * an eval that silently opened a GitHub connection would be measuring the
 * network as well as the adjudicator.
 */
export const UNRESOLVED_COMMENT_TARGET: CommentTarget = {
  reading: "UNMEASURED",
  why: "no comment-target reader was supplied, so no open PR was looked up",
};

/**
 * Is this filing the origin issue of the open PR it would otherwise be a
 * comment on (#4706)? True only when the target is the open PR for the branch,
 * that PR's body has ZERO closing references (read, not assumed), and a line
 * of the filing says `Closed by PR #<that number>`.
 *
 * Once the PR already closes an issue, or the filing names another PR or none,
 * this is false and the `COMMENT_INSTEAD` refusal stands.
 */
export function isOriginCardOfOpenPr(text: string, target: CommentTarget): boolean {
  if (target.reading !== "PR" || target.closingRefs !== 0) return false;
  const line = new RegExp(`^[\\s>*_-]*closed by pr\\s+#${target.number}\\b(?!\\d)`, "im");
  return line.test(text);
}

/** How many closing references a PR body carries, by the grammar `neutraliseClosingKeywords` reads. */
export function closingReferenceCount(prBody: unknown): number {
  const text = String(prBody ?? "");
  return [...text.matchAll(new RegExp(CLOSING_REFERENCE.source, "gi"))].length;
}

/**
 * The alternative, in one sentence that names it and says which kind it is.
 *
 * Composed HERE and not at the refusal site, because the reading is the only
 * thing that knows which of the three states it is in — the same reason
 * `CorpusReading` carries its own `why` rather than letting a caller write a
 * sentence that can be false for the input it is emitted on.
 */
export function commentTargetSentence(target: CommentTarget): string {
  switch (target.reading) {
    case "PR":
      return `Post it as a comment on PR #${target.number}, the open PR for branch \`${target.branch}\`.`;
    case "NO_PR":
      return (
        `Branch \`${target.branch}\` has no open PR, so there is no diff to comment on yet: ` +
        "post it on the issue this work is claimed under, or open the PR and comment there."
      );
    case "UNMEASURED":
      return (
        `UNMEASURED comment target — ${target.why}. The refusal stands: whether you declared a ` +
        "reason is a fact about this command, not about the tracker. Post it on the PR or issue " +
        "you are working, and say which."
      );
  }
}

/** How many open issues the dedupe compares against. */
export const OPEN_ISSUE_LIMIT = 100;

/**
 * The largest `--body-file` this will read (#1300).
 *
 * A bound and not a guess: the longest issue body on this tracker across its
 * last 300 is a few thousand characters, so 256 KiB is two orders of
 * magnitude of headroom and still refuses to pull an arbitrary file into the
 * hook. Over it is UNMEASURED, which allows — the cap can cost a dedupe, it
 * can never cost a filing.
 */
export const MAX_BODY_FILE_BYTES = 256 * 1024;

/**
 * How long the tracker read gets before the reading is UNMEASURED.
 *
 * Restored after the `gh` → Octokit move deleted it: the CLI call carried a
 * `spawnSync` timeout and Octokit has none by default, so a hung API call
 * hung the agent's Bash tool with no ceiling. A hook has no retry and no
 * patience to spend.
 */
export const OPEN_ISSUE_TIMEOUT_MS = 20_000;

/**
 * The most symptom keys one open issue may contribute to the corpus.
 *
 * A single issue that names a hundred symbols, files and readings matches
 * almost anything, so it suppresses almost anything. On a public repo that is
 * a one-issue denial of service against our own quality mechanism, and it
 * needs no write access to this repository at all.
 *
 * Forty is above every real issue on this tracker — the largest measured,
 * #1261 itself, is well under it — and an issue over the cap is dropped from
 * the comparison set rather than truncated. Truncating would silently keep
 * whichever keys sorted first, which is a reading nobody chose.
 */
export const MAX_KEYS_PER_EXISTING_ISSUE = 40;

/** The most colliding keys a refusal message will quote back. */
const MAX_QUOTED_KEYS = 6;

/** Resolve, or reject, after `ms`. One ceiling for any tracker read. */
export async function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * One `gh issue create` clause, resolved the way `gh` itself would resolve it.
 *
 * **Every field here is what the consumer will act on, not what the command
 * mentions.** That is the whole contract of this type, and it exists because
 * the first version did not have it: the gate adjudicated `flagValues(...)`
 * joined together while `gh` uses pflag, which is LAST-WINS — so
 * `--title <benign> --title <real finding>` was adjudicated on both and filed
 * as the second. Five rounds of review produced four separate reports of that
 * one shape (first-vs-last title, the body read, the `--repo` target, the
 * page cap), which is the signature of a class rather than four defects.
 * `resolveFiling` is the single binding, so a fifth cannot be written.
 */
export interface FilingAttempt {
  title: string;
  body: string;
  labels: string[];
  /**
   * The path given to `--body-file` / `-F`, or `null` when the body is
   * inline. `"-"` is stdin and is not a path.
   *
   * The PATH and not a boolean (#1300): a flag saying only *that* the body is
   * elsewhere is enough to declare the filing unreadable and not enough to
   * read it, which is how the dedupe came to skip the filings most worth
   * deduplicating.
   */
  bodyFile: string | null;
  /**
   * The tracker this filing targets, from `--repo`/`-R`, or `null` for the
   * working directory's own. Read because deduplicating a filing aimed at
   * one repository against a different repository's open issues is not a
   * weaker reading, it is the wrong one.
   */
  repo: string | null;
  /**
   * A title, body or body-file flag appeared more than once.
   *
   * Recorded rather than refused. Last-wins already resolves it to what `gh`
   * will post, so there is no differential left to guard against — but the
   * shape is not one anybody types by accident, and a column that can be
   * counted later is worth more than a refusal nobody can audit.
   */
  repeatedValueFlag: boolean;
  /**
   * The clause invokes `gh` directly, with no wrapper and no assignment
   * prefix — `directGhInvocation`. The QUEUE CEILING reads this, and so does
   * `criteriaForTarget` (#3053): an invocation this file cannot vouch for has
   * no known tracker (#1963, review round 3).
   */
  directGh: boolean;
  /**
   * The clause names its tracker by an opaque node id — a GraphQL
   * createIssue's `repositoryId` — so `repo: null` here does NOT mean this
   * checkout's own (review of #3061, round 2). Absent everywhere else.
   * `criteriaForTarget` reads it; no other reader is changed by this PR.
   */
  targetOpaque?: true;
}

/**
 * ALLOW and REFUSE are decisions. UNMEASURED is neither, and it is a value of
 * its own so that no caller can mistake it for the first one.
 */
export type FilingOutcome = "ALLOW" | "REFUSE" | "UNMEASURED";

export interface FilingAdjudication {
  outcome: FilingOutcome;
  refusal: ArbiterRefusal | null;
  /** Why, in words a reader can act on without re-running anything. */
  reason: string;
  category: FindingCategory;
  duplicateOf: string[];
  collidingKeys: string[];
  symptomHash: string;
  /**
   * Which reason the caller declared, or `null` for none (#1595).
   *
   * Carried on EVERY adjudication and not only on the refusal, because the
   * population is the point: the per-class not-useful rate #1595 asks to make
   * computable is `(closed wontfix/duplicate/no-change) / (all closed in that
   * class)`, and a column present only on the rows that were refused can
   * never supply its denominator.
   */
  exemption: CommentExemption | null;
}

/**
 * One adjudication, in the field names `CandidateRecord` already uses.
 *
 * Deliberately a superset of that interface rather than a new vocabulary:
 * `arbitrateBatch` writes `CandidateRecord` rows for findings it considered
 * inside a review round, this writes rows for findings somebody tried to
 * file, and the whole value of either is the population they form together.
 * A second set of names for `category` / `refusal` / `withheldBy` would make
 * that union a join nobody can write.
 *
 * `severity` and `jury` are always `null` **when this file writes the row**,
 * and are present anyway, so the two row shapes parse under one reader. A
 * chokepoint has no verifier group, and an absent vote is not a severity of
 * `Important`.
 *
 * They are typed `| null` rather than `null` since #1467. They were the bare
 * literal, which made the row shape unable to *hold* a vote rather than merely
 * not carrying one here — and `scripts/arbitrate-finding.ts`, the one path in
 * the tree that takes a ballot, writes to this same ledger. CRC-B4 asks that
 * the ledger record every verifier's individual vote and whether the verifiers
 * disagreed; a field typed `null` cannot, whatever is wired to it. The
 * chokepoint's own rows are unchanged and still write `null` for both.
 */
export interface FilingLedgerRow {
  /**
   * The plan that authorised this filing — `<path>:<line>` on `origin/main` —
   * or `null` for one no plan names.
   *
   * On EVERY row, not only the exempted ones, for the same reason
   * `FilingAdjudication.exemption` is: the question the cap's second route
   * raises is *how much of what we file is planned*, and that is a ratio. A
   * column present only where the exemption fired can supply its numerator
   * and never its denominator.
   *
   * It is also the audit trail for the exemption itself. An exemption that
   * reaches the tracker without naming the merged plan it rode in on is
   * indistinguishable from the cap not having been applied.
   */
  plannedBy?: string | null;
  /**
   * The URL of the recorded ask by the repository owner that waived this
   * filing's cap (#3881), or `null` for a filing that waived nothing.
   *
   * **A waiver of the REFUSAL, never of the COUNT.** Unlike `plannedBy`, a
   * clause carrying this is still reserved and still counted: the 24-hour
   * count stays honest, and the reservation stage reads this value off the
   * row rather than verifying the comment a second time.
   */
  jasonAskBy?: string | null;
  /**
   * The configured work-queue label that raised this filing's ceiling, or
   * `null` for one the queue does not claim (#1961).
   *
   * **A raise, never an exemption** — the row is written for every queued
   * clause precisely because those clauses ARE counted. `plannedBy` marks a
   * filing the cap never counted; this one marks a filing the cap counted
   * against a bigger number.
   *
   * On EVERY row for the same reason `plannedBy` is: *how much of what we
   * file is engine work* is a ratio, and a column present only where the
   * raise fired supplies a numerator and no denominator. It is also the
   * audit trail for the raise — it names WHICH label, so a reader can check
   * that label against the tree's `board.queueLabel` rather than taking the
   * raise on trust.
   */
  queuedBy?: string | null;
  /**
   * What set this run's cap (#2086, ADR-016): the repository's trailing-day
   * opened and closed counts and whether the net-growth ceiling applied, or
   * the UNMEASURED reading with why.
   *
   * `null` where the ceiling was never consulted — harness mode, an explicit
   * `board.filingsPerRun`, an unreadable config — and absent on every row
   * written before this existed and on rows from writers that cap nothing.
   * On EVERY row of a direct-ship command, admitted or refused, for the
   * reason `queuedBy` is: *how often does the ceiling apply* is a ratio.
   */
  netGrowth?: NetGrowthBasis | null;
  /**
   * CRC-B4's deciding half (#3546): the evidence a finding was demoted on, written
   * at decision time because a re-run would read a different tree. Present only on
   * a row `identifierDemotionLedgerRow` writes: the file, the head and base commits,
   * and each cited identifier's occurrence count at each.
   */
  identifierDemotion?: {
    file: string;
    head: string | null;
    base: string | null;
    headCounts: Record<string, number>;
    baseCounts: Record<string, number>;
    /** #3567: the reviewer marked the finding a pure existence claim. */
    existenceClaim?: boolean;
    /** #3567, #3717: the finding was demoted: marked an existence claim, absent at head and base, and voted not real by the verifier group. `false` blocked. */
    demoted?: boolean;
    /** #3717: what the verifier group said (`null`: none was asked). The votes themselves are in the row's `jury`. */
    verifier?: { demote: boolean; reason: string; refusal: string | null } | null;
  };
  at: string;
  /**
   * This row, told apart from every other row on a shared ledger (#1318).
   *
   * **The same field, the same composition and the same `null` as
   * `CandidateRecord.key`** — `${batch}/${index}` — because the value of the
   * two row shapes is the population they form together, and two schemes
   * answering "which row is this" is one decider with a spare
   * (`.claude/rules/checks-must-be-able-to-fail.md`, the fourth shape).
   * Neither of the fields that look as though they could do this job can:
   * `id` is `UNFILED_ID` for every row this writer emits, and `symptomHash`
   * is a similarity identity, not a row identity — 6 of the 8 rows on the
   * live ledger share one value.
   *
   * `null` when the session identity is absent, and that is a reading rather
   * than a gap: `summariseFindingOutcomes` already refuses a corpus of
   * repeated ids and names this field in the refusal. A plausible-looking key
   * would be the Silent Default Substitution `.claude/rules/config-access.md`
   * forbids, and the one failure mode that silently shrinks a corpus.
   */
  key: string | null;
  id: string;
  title: string;
  symptomHash: string;
  category: FindingCategory;
  severity: Severity | null;
  disposition: Disposition;
  refusal: ArbiterRefusal | null;
  /** Did it reach the tracker? */
  emitted: boolean;
  withheldBy: WithheldBy | null;
  /** The vote, when one was taken. `null` when no group was convened. */
  jury: JuryReading | null;
  duplicateOf: string[];
  /** The refusal was overridden with `--label arbiter-override`. */
  overridden: boolean;
  /**
   * The `at` of a prior REFUSE row for this same title, when one exists.
   *
   * **The field that makes an override survive a re-drafted body (#1536).**
   * `overridden` used to read `verdict.outcome === "REFUSE" && labelled`,
   * which is correct about this adjudication and blind to the one that came
   * before it: the body feeds `symptomHash`, so writing down *why* you are
   * overriding changes the keys, the duplicate stops matching, the verdict
   * is no longer a refusal and the label is never exercised. Measured on the
   * live ledger — the #1520 filing, same title, 37 seconds apart:
   *
   *     10:55:08.109Z  DROP   refusal=DUPLICATE  emitted=false  overridden=false
   *     10:55:45.786Z  ISSUE  refusal=null       emitted=true   overridden=false
   *
   * One `overridden: true` row had ever been written, against two overrides
   * performed that day. The countability `refusalMessage` promises was 50%
   * in the only sample there was.
   *
   * The join is the **title**, not the hash, and that is the whole point: an
   * override is a claim about a specific prior refusal, so it has to be
   * recognised by something the re-draft does not touch. `duplicateOf` on
   * this row then carries that refusal's targets, so the row names what was
   * waived rather than implying it.
   *
   * `null` also when the ledger could not be read — `priorRefusalFor`
   * returns `null` for "nothing matched" and the gate pushes
   * `unreadableLedgerNote` for "could not look", because those are different
   * states and only one of them is a reading.
   */
  refiledAfter: string | null;
  /**
   * Which of the three reasons the caller declared, or `null` (#1595).
   *
   * **Recorded on every row, kept and dropped alike, and that is the whole of
   * #1595's third scope item.** The rate it makes computable is per CLASS —
   * `(closed wontfix/duplicate/no-change) / (all closed in that class)` — and
   * the class key is `symptomHash`, already on this row since #1261. So the
   * join needs one new column and not a new store: group the rows by
   * `symptomHash`, read the declared reason off each, and the denominator is
   * every row in the group rather than only the ones somebody refused.
   *
   * The rate is deliberately NOT computed here or anywhere in #1595. Google
   * Tricorder's 10%/25% thresholds act on an ANALYZER over a population of a
   * reviewer's clicks; a closed-as-wontfix tracker issue costs an agent a
   * whole context, so the ratio is borrowed and the denominator is different.
   * Writing the column is what makes the question answerable later; writing a
   * threshold now would be the same unmeasured judgement this gate refuses.
   *
   * `null` is honest on three different rows and they are not told apart
   * here: a refused filing that declared nothing, an overridden one, and the
   * rows `scripts/arbitrate-finding.ts` and `lib/ai-review-jury.ts` write,
   * where no command line exists to carry a declaration. `refusal` and
   * `emitted` already separate those three, so a second encoding of the same
   * split would be a decider with a spare.
   */
  exemption: CommentExemption | null;
  /**
   * This row RESERVES the allowance; it does not record an outcome (#1595).
   *
   * **The whole of the race fix, written down as a column.** The cap used to
   * read the ledger, decide, and let the hook write the outcome afterwards —
   * three steps with the decision in the middle, so two hook processes that
   * both read before either wrote both saw a spent count of zero and both
   * filed. Nothing in the ledger could even show it afterwards: the two rows
   * are indistinguishable from two filings a day apart.
   *
   * An intent row is appended BEFORE the gate decides, and the decision is
   * then read off its POSITION among this run's intents in the window
   * (`intentsInRun`). Appends to one file are ordered by the filesystem, so
   * the position is a total order that needs no lock and no second file: the
   * first `FILINGS_PER_RUN` intents win and every later one is `OVER_CAP`.
   *
   * **`emitted: false`, always, and that is not a technicality.** A filing
   * count read off this ledger is `emitted && !intent`, and an intent row
   * that claimed `emitted: true` would double every filing it reserved —
   * #1344's overcount, reintroduced by the fix for the race. The outcome
   * lands on its own row, written by the hook as it always was, sharing this
   * row's key without the `INTENT_KEY_SUFFIX`.
   *
   * **A losing intent is never retracted, and it costs nothing.** It stays on
   * the ledger holding its ordinal, so later reads count it. That cannot gag
   * a run that has not spent its allowance: an intent can only lose when
   * `FILINGS_PER_RUN` intents precede it, and by induction those all won — so
   * a count at or above the cap always means the cap was genuinely reached.
   *
   * Absent on every row written before this existed, and on the rows
   * `scripts/arbitrate-finding.ts` and `lib/ai-review-jury.ts` write, neither
   * of which reserves anything. Absent reads as `false`.
   */
  intent?: boolean;
  /**
   * The `key` of an intent row this row gives back (#1595).
   *
   * **An intent that reserved an allowance for a command that then filed
   * nothing has to be released, and an append-only file releases by
   * appending.** The reservation is taken after the command-level decision
   * so a command already refused reserves nothing — but a refusal GENERATED
   * by the reservation loop, which is what a two-clause command at a cap of
   * one produces every time, arrives after clause 0 has already reserved.
   * Without this column that command files nothing and spends the run's only
   * allowance, and the corrected re-run is `OVER_CAP`: the exact outcome the
   * ordering exists to prevent, reached by the ordinary multi-clause path.
   *
   * `runIntents` subtracts released keys, so a released intent holds no
   * position. It is not retracted in place — nothing in this file rewrites a
   * row, because the total order appends give is the property the whole race
   * fix rests on.
   *
   * **A `null`-keyed intent cannot be released**, because nothing can name
   * it. That session's blocked multi-clause command does strand its
   * allowance for the window, and `unkeyedLedgerNote` already tells it that
   * its rows cannot be told apart. Fail-closed, stated rather than fixed by
   * inventing an identity.
   *
   * A release is visible only to reads that happen after it, so a racer that
   * already lost against a since-released intent stays lost and re-runs.
   * Conservative in the direction a cap must be conservative in.
   */
  releases?: string | null;
  /** Why a release row gave its intent back, when the gate did it on its own reading (#4621). */
  releasedBecause?: string;
  /**
   * The `key` of an intent whose Bash call a Post event confirmed ran (#3821).
   * A settle row keeps the intent's count for the whole window; an intent with
   * a `toolUseId` that never gets one lapses after `ORPHAN_AFTER_MS`.
   */
  settles?: string | null;
  /** Which Post event wrote a settle row. `PostToolUse` proves the success-path hook is installed by its running; `Registration` by its settings entry (`recordRegistrationProof`). */
  settledOn?: "PostToolUse" | "PostToolUseFailure" | "Registration" | null;
  /**
   * The `tool_use_id` of the Bash call this intent reserved for (#3809).
   *
   * **The one name a post-command hook can use.** The intent's `key` ends in
   * the pid of the PreToolUse hook that wrote it, and the PostToolUse /
   * PostToolUseFailure hook is another process with another pid, so it cannot
   * rebuild the key. Claude Code puts the same `tool_use_id` on all three
   * inputs, so this is the join. Only intent rows carry it; absent or `null`
   * means the call could not be named, and such an intent can only age out.
   */
  toolUseId?: string | null;
  /**
   * Which run filed it — the checkout, from `runIdFor` (#1595).
   *
   * **The cap's denominator, and it had to be written down before it could
   * be counted.** Nothing on this row could identify a run before: `key` is
   * `${session}.${pid}`, and on the live ledger that is two session values
   * across 186 emitted rows with the pid changing on every hook invocation.
   * So the existing identity answers "which command" and "which session"
   * and nothing in between, and the cap needs the unit between them.
   *
   * `null` on the rows `scripts/arbitrate-finding.ts` and
   * `lib/ai-review-jury.ts` write — neither adjudicates a `gh issue create`
   * from a checkout — and on every row written before this column existed.
   * **Not on a chokepoint filing from a directory that is not a checkout:**
   * `runIdFor` returns the `NON_CHECKOUT_RUN` bucket rather than `null`, so
   * the row still names a run and is still counted. Merging every
   * non-checkout filing on the machine into one allowance is deliberate and
   * is the fail-closed direction — see `runIdFor`, which first did the
   * opposite and was reversed. Since #4756 the bucket is
   * keyed by session where one is set, so the allowance is shared per session and the
   * repository budget bounds the total.
   *
   * `emittedInRun` counts only rows whose `run` equals the run being
   * adjudicated, so a `null` row counts towards nothing. That is the honest
   * direction: a row that cannot name its run cannot be attributed to one,
   * and attributing it to all of them would cap every run on this machine
   * out of the backlog the column was added to measure.
   *
   * ## On an `UNMEASURED_CAP` row this field is a PLACEHOLDER, not a reading
   *
   * The gate writes `reading.run ?? NON_CHECKOUT_RUN`, and `runIdFor`
   * returns `null` when the remote read FAILED — a git timeout, a git that
   * vanished. So a row refused `UNMEASURED_CAP` for an unreadable run says
   * `NON_CHECKOUT`, which is a different fact: *"this is not a checkout"*
   * and *"I could not tell"* spelled identically, in the field that is the
   * cap's denominator. The same value, for two reasons — exactly the
   * conflation `RemoteReading.missing` exists to end one level down.
   *
   * It is harmless **today and only today**, for a reason that is a property
   * of the current readers rather than of the value: nothing aggregates by
   * `run`, and the two counters that read it (`intentsInRun`,
   * `emittedInRun`) key off `intent`/`emitted`, which are both false on an
   * `UNMEASURED_CAP` row. **The first reader that groups rows by `run` will
   * silently fold unreadable runs into the non-checkout bucket**, and it
   * will do so without touching this file.
   *
   * So: do not read this field off a refused row, and do not reach for it as
   * a discriminator between the two states — `FG-174` asserts that both
   * arms write the same value precisely so that a later case cannot. The fix
   * is a third sentinel, deliberately deferred to the decision-loop refactor
   * rather than added as a fifth patch to `runIdFor` (#1595, PR #1603).
   */
  run: string | null;
  /**
   * The repository the checkout's origin names, which the repository-wide
   * budget counts rows by (#3286). `NON_CHECKOUT_RUN` for the shared bucket.
   * Absent on rows written before the budget existed, which count towards
   * nothing.
   */
  origin?: string | null;
}

/**
 * The three flags this gate reads, through the same arity walk the VERIFY
 * lock uses. None is comma-separated: `gh` splits a `--label` list on commas
 * and a title containing one is still a title.
 */
const TITLE_FLAG = { long: "--title", short: "-t" };
const BODY_FLAG = { long: "--body", short: "-b" };
const BODY_FILE_FLAG = { long: "--body-file", short: "-F" };
const REPO_FLAG = { long: "--repo", short: "-R" };

/**
 * The value `gh` will act on when a flag is given more than once.
 *
 * **pflag is last-wins, and this one line is the whole parser-differential
 * class.** The first version joined the values, so
 * `--title <benign> --title <real finding>` was adjudicated on the pair and
 * filed as the second — a complete bypass for anyone who knew it, and
 * reachable by accident. Joining is the intuitive reading and it is wrong
 * about every repeated flag; `at(-1)` is what the consumer does.
 */
const asGhWould = (values: string[]): string => values.at(-1) ?? "";

/**
 * The repository `gh` will file against, as `owner/repo` — or `null` because
 * this gate cannot read that tracker (#1318 PR, the `--repo` differential).
 *
 * **`asGhWould` above is last-wins; this is the other half of the same
 * class.** `gh` resolves `--repo` through `ghrepo.FromFullName`, which accepts
 * a bare `OWNER/REPO`, a `HOST/OWNER/REPO`, a full `https://` URL and an
 * scp-style `git@github.com:owner/repo.git`. `parseOwnerRepo` accepts only
 * the first of those and **throws** on the rest, inside the `catch` in
 * `openFindings` — so for three spellings `gh` files perfectly well against,
 * the corpus read came back `null`, the dedupe never ran, and the filing was
 * ALLOWED as UNMEASURED. Measured against this tracker: `gh issue list --repo`
 * returned the same first issue for `owner/repo`,
 * `https://github.com/owner/repo` and `github.com/owner/repo`,
 * while `parseOwnerRepo` threw `Invalid repo format` for the last two.
 *
 * `githubSlugFromRemoteUrl` already parses every host-bearing form — it is
 * what `resolveRepoSlug` runs the `origin` remote through — so this is a
 * composition and not a second parser. **`parseOwnerRepo` remains the only
 * validator**: whatever this returns, it returned because that function
 * accepted it, so no second opinion about what a slug is can drift from the
 * one the API client holds (the fourth shape in
 * `.claude/rules/checks-must-be-able-to-fail.md`).
 *
 * The `catch` is fail-CLOSED and that is the difference from the one it
 * replaces: `null` here routes to a refusal, not to an allow.
 *
 * **A non-github.com host is `null` on purpose.** `gh` accepts
 * `HOST/OWNER/REPO` for an enterprise instance; `createGitHubClient` talks to
 * github.com and nothing else. A tracker this process genuinely cannot read
 * must not resolve to a slug that names a different one.
 */
export function ghRepoTarget(value: string): string | null {
  const trimmed = value.trim();
  if (trimmed === "") return null;
  const candidate = githubSlugFromRemoteUrl(trimmed) ?? trimmed.replace(/\.git$/i, "");
  try {
    const { owner, repo } = parseOwnerRepo(candidate);
    return `${owner}/${repo}`;
  } catch {
    return null;
  }
}

/**
 * One clause, resolved to what `gh` would resolve it to.
 *
 * The single binding for "what will actually be filed". Four of the sixteen
 * review findings on this subsystem were one instance each of the gate
 * reading a different value than the consumer acts on; they are answered
 * here, together, so a fifth cannot be written against a second parser.
 *
 * ## What this deliberately does not resolve
 *
 * **A `cd` in an earlier clause.** `cd /other/repo && gh issue create …`
 * targets another tracker and this reads the session's directory. Resolving
 * it means tracking directory state across clauses, which is the shell
 * interpreter `lib/issue-create-override.ts` explicitly declines to be, and
 * the failure is in the safe direction: the dedupe runs against the wrong
 * corpus, finds nothing, and the filing is allowed. `--repo` IS read,
 * because it is in the clause and costs one more query.
 */
/**
 * A `title:` / `body:` argument inside a GraphQL document, resolved.
 *
 * Two spellings, because both are ordinary. A literal — `title: "…"` — is
 * read out of the document. A variable — `title: $title` — is looked up in
 * the fields the clause passes alongside the query, which is the form
 * `gh`'s own documentation recommends because it avoids escaping quotes by
 * hand. ai-review round 1 of #1805: reading only the literal left the
 * idiomatic form resolving to an empty title, counted as a filing and
 * compared against nothing.
 *
 * Crude on purpose beyond those two: the alternative is a GraphQL parser,
 * and what the gate needs is the two strings it compares and scans. A
 * document this cannot read yields `null`, the attempt resolves empty, and
 * the gate lands on its existing "names no symbol" arm — the same place an
 * unreadable `--body-file` already lands.
 */
function graphqlArgument(doc: string, name: string, vars: Map<string, string>): string | null {
  const m = new RegExp(`\\b${name}\\s*:\\s*(?:"((?:[^"\\\\]|\\\\.)*)"|\\$(\\w+))`).exec(doc);
  if (m === null) return null;
  if (m[2] !== undefined) return vars.get(m[2]) ?? null;
  return m[1].replace(/\\(.)/g, "$1");
}

/**
 * The tracker a leading `GH_REPO=` assignment targets, or `null`.
 *
 * A clause may be prefixed with `VAR=value` assignments that apply to that
 * command alone — `GH_REPO=o/n gh issue create …` — and `gh` reads `GH_REPO`
 * with exactly the authority of `--repo`. A reading that saw only the flag
 * was `.claude/rules/checks-must-be-able-to-fail.md`'s second shape, *a
 * detector narrower than what it detects*: the clause was adjudicated, and
 * only its target was wrong.
 *
 * **Leading assignments only, and that is the shell's own rule.** `VAR=value`
 * is a command prefix; the same text after the program name is an ARGUMENT,
 * not an assignment. So this stops at the first token that is not one, which
 * is what makes `gh issue create --title "GH_REPO=o/n"` not a retarget.
 *
 * **The ambient `process.env.GH_REPO` is NOT read, and the reason is a false
 * refusal.** The hook's own environment is not a property of the clause: a
 * session that legitimately exported its own slug would have every filing
 * read as cross-repo and lose the queue ceiling for work that is plainly in
 * this project's queue. The per-clause prefix is the thing a filer writes to
 * retarget one command, and it is the thing this reads.
 */
export function envRepo(tokens: string[]): string | null {
  let found: string | null = null;
  for (const token of tokens) {
    const m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s.exec(token);
    // The first non-assignment token is the program; everything past it is
    // an argument and no longer an assignment.
    if (m === null) break;
    // Last-wins among the prefix, which is what the shell does.
    if (m[1] === "GH_REPO") found = m[2] === "" ? null : m[2]!;
  }
  return found;
}

/**
 * Is this clause a PLAIN `gh` invocation — `gh …` or `/path/to/gh …`?
 *
 * **Round 3 of PR #1963's review, and a re-scope rather than a repair.**
 * Rounds 1, 2 and 3 each found one more spelling by which a clause can
 * retarget itself: `--repo`, then `GH_REPO=`, then `env GH_REPO=` and
 * `command`. `.claude/rules/checks-must-be-able-to-fail.md` names this —
 * *three rounds, three sites, one rule* — and AGENTS.md rule 5 says to stop
 * repairing at the third and re-scope. A wrapper ALLOWLIST is the fourth
 * round pre-booked: `nohup`, `stdbuf`, `timeout`, `setsid`, `doas` and
 * whatever is next.
 *
 * So the queue ceiling asks a question with ONE right answer instead: is
 * the program the first thing in the clause? Everything else — a wrapper, an
 * assignment prefix, an interpreter, anything this file's parser cannot
 * vouch for — is UNMEASURED for the queue route and gets the ordinary cap.
 *
 * **This is a whitelist of one shape, so there is no list to extend.** It
 * fails toward REFUSING the raise, never toward granting it, and the cost
 * is a false non-raise: a legitimate `env FOO=1 gh issue create --label
 * engine` loses the ceiling and keeps the ordinary allowance. That is a
 * filing refused a bigger number, not a filing refused.
 *
 * **It governs the CEILING only, and nothing else in this file.** Every
 * other reading — the dedupe, the claim check, the cap itself — still sees
 * a wrapped clause exactly as before. `lib/issue-create-override.ts`'s
 * header explains why the phase lock does not chase wrappers, and that
 * reasoning is unchanged; what is different here is that the decision being
 * guarded is *how much allowance you get*, which is the filer's own
 * interest, and the honest answer to an unreadable invocation is the
 * smaller number.
 */
export function directGhInvocation(tokens: string[]): boolean {
  const first = tokens[0];
  if (first === undefined) return false;
  return first.replace(/^.*\//, "") === "gh";
}

export function resolveFiling(tokens: string[]): FilingAttempt {
  const doc = graphqlDocument(tokens);
  if (doc !== null) {
    const vars = graphqlVariables(tokens) ?? new Map<string, string>();
    return {
      title: graphqlArgument(doc, "title", vars) ?? "",
      body: graphqlArgument(doc, "body", vars) ?? "",
      labels: [],
      bodyFile: null,
      // A createIssue carries `repositoryId`, an opaque node id rather than
      // a slug, so this is honestly unknown rather than guessed. `null` is
      // what a `gh issue create` with no `--repo` already resolves to, which
      // is why `targetOpaque` says the two apart (#3053).
      repo: null,
      repeatedValueFlag: false,
      directGh: directGhInvocation(tokens),
      targetOpaque: true,
    };
  }
  const apiRest = apiRestFields(tokens);
  if (apiRest !== null) {
    return {
      title: apiRest.get("title") ?? "",
      body: apiRest.get("body") ?? "",
      labels: (apiRest.get("labels") ?? "")
        .split(",")
        .map(l => l.trim())
        .filter(l => l !== ""),
      bodyFile: null,
      repo: apiFilingRepo(tokens),
      repeatedValueFlag: false,
      directGh: directGhInvocation(tokens),
    };
  }
  const titles = flagValues(tokens, TITLE_FLAG);
  const bodies = flagValues(tokens, BODY_FLAG);
  const bodyFiles = flagValues(tokens, BODY_FILE_FLAG);
  const repos = flagValues(tokens, REPO_FLAG);
  return {
    title: asGhWould(titles),
    body: asGhWould(bodies),
    labels: labelValues(tokens),
    // The PATH, last-wins, or `null` when the body is inline (#1300). The
    // same `asGhWould` reading as the title and the body — a repeated
    // `--body-file` overrides rather than accumulating.
    bodyFile: bodyFiles.length > 0 ? asGhWould(bodyFiles) : null,
    // **`--repo`, else a leading `GH_REPO=` assignment** — round 2 of the
    // security review of PR #1963. `gh` reads the environment variable with
    // exactly the authority of the flag, so `GH_REPO=other/x gh issue
    // create …` targets another tracker while this field read `null`,
    // meaning *this project's own*. Measured: the clause is recognised and
    // adjudicated, and only the target was wrong.
    //
    // **Fixed here rather than at the one caller that found it.** The
    // reviewer pointed at `queueCarveOut`, where a wrong `null` borrowed
    // this project's queue ceiling. It is the same wrong answer everywhere
    // `repo` is read: the dedupe corpus compares the filing against this
    // repository's open issues, and `targetFor` composes a comment target
    // on this repository's PR. One field, one reading, so a second consumer
    // cannot be fixed and a third left behind.
    repo: repos.length > 0 ? asGhWould(repos) : envRepo(tokens),
    repeatedValueFlag: titles.length > 1 || bodies.length > 1 || bodyFiles.length > 1,
    directGh: directGhInvocation(tokens),
  };
}

/**
 * Does this command set `GH_REPO` ANYWHERE in it?
 *
 * **Round 5 of PR #1963's review, and a change of SCOPE rather than a sixth
 * spelling.** Rounds 1-3 were all one axis — a clause retargeting *itself* —
 * and `directGhInvocation` answered the whole axis. This is a different one.
 * `clauses()` splits on `&&`, `;` and `|` before anything tokenizes, so in
 *
 *     export GH_REPO=other/x && gh issue create --label engine …
 *
 * the adjudicated clause is the SECOND. It contains no assignment, it begins
 * with `gh`, and it is byte-identical to an honest local filing — while the
 * shell has already put `GH_REPO` in the environment `gh` reads. Measured
 * before the fix: `repo=null, directGh=true`, the same reading a plain
 * `gh issue create` produces.
 *
 * **`hooks/lib/utils.ts` already found and answered this**, for
 * `IssueCloseGuard` (#143), and its comment is the rule adopted here: *"Tested
 * against the WHOLE command, not the closing segment. The first version
 * checked the segment and so caught the inline-prefix form while missing the
 * natural one … A control that only covers the awkward spelling is not a
 * control."* A per-clause reading cannot see an environment that outlives the
 * clause, so the question has to be asked of the whole string.
 *
 * **It fails toward refusing the raise.** A `--body "GH_REPO=x"` costs a
 * legitimate filing its bigger ceiling and nothing else: a smaller allowance,
 * never a blocked filing. The opposite error hands this project's queue
 * ceiling to a command aimed at somebody else's tracker, which is the
 * authorization shape rounds 2 and 3 were closing.
 */
export function ambientRetarget(cmd: string): boolean {
  return /\bGH_REPO=/.test(cmd);
}

/**
 * Every `gh issue create` in this command, one entry per clause.
 *
 * Per clause and not per command, for the reason `verifyPhaseRefusal` is:
 * `gh issue comment … && gh issue create …` is a create, and a reading over
 * the whole string lets the first half excuse the second.
 *
 * **One property is read from the whole command and not the clause**, and it
 * is `directGh` — see `ambientRetarget`. `directGh` means *an invocation this
 * file can vouch for*, and a sibling clause that exports `GH_REPO` is exactly
 * an invocation it cannot. Nothing else widens: the dedupe, the claim check
 * and the cap all still read the clause.
 */
export function filingAttempts(cmd: string): FilingAttempt[] {
  const retargeted = ambientRetarget(cmd);
  return clauses(cmd)
    .filter(createsIssue)
    .map(tokens => {
      const attempt = resolveFiling(tokens);
      return retargeted ? { ...attempt, directGh: false } : attempt;
    });
}

/**
 * A `--body-file`, or `null` when it could not be read (#1300).
 *
 * `null` for every failure, and the failures are not told apart on purpose:
 * absent, unreadable, a directory, oversized and stdin all mean the same
 * thing to the caller — nobody read the symptom — and all of them ALLOW. The
 * one distinction that matters here is read / not-read, and an empty file is
 * READ: it returns `""`, which yields no symptom keys and lands on the
 * existing "names no symbol" arm rather than on this one.
 *
 * `"-"` is stdin. `gh` accepts it and there is nothing on disk to open, so it
 * stays unreadable exactly as before.
 *
 * The path comes from a command the agent is about to run anyway, so reading
 * it grants this hook no reach it did not already have.
 */
export function readBodyFile(path: string, limit: number = MAX_BODY_FILE_BYTES): string | null {
  if (path === "-" || path.trim() === "") return null;
  try {
    if (statSync(path).size > limit) return null;
    return readFileSync(path, "utf-8");
  } catch {
    return null;
  }
}

/**
 * A resolved clause, as a `Finding` — the ONE binding (#1595).
 *
 * `adjudicateFiling` resolved this inline and `filingGate` now needs the same
 * object to compare a clause against its own siblings. Two spellings of "what
 * finding is this command filing" would be two deciders for one question, and
 * the second one always agrees with the first until the day it does not
 * (`.claude/rules/checks-must-be-able-to-fail.md`, the fourth shape).
 *
 * `body` is `null` for a `--body-file` that could not be read, which is the
 * UNMEASURED arm downstream; `finding.body` falls back to the inline value so
 * the keys are taken over whatever text there actually is. Those are
 * deliberately different fields and not one: an empty body that WAS read and
 * a body nobody could read are different facts.
 */
export function filingFinding(
  attempt: FilingAttempt,
  readBody: (path: string) => string | null = readBodyFile,
): { body: string | null; finding: Finding } {
  const body = attempt.bodyFile === null ? attempt.body : readBody(attempt.bodyFile);
  return { body, finding: { id: UNFILED_ID, title: attempt.title, body: body ?? attempt.body } };
}

/**
 * The single place that decides whether a filing may proceed.
 *
 * `readExisting` is a thunk and not a value so the `gh issue list` is never
 * paid for a finding the category stage already drops. It returns a
 * `CorpusReading`, whose `UNMEASURED` arm is "could not be read" and carries
 * its own `why` — a different fact from an empty tracker, which is the
 * distinction `.claude/rules/config-access.md` makes about a corrupt config,
 * applied to the one input this gate cannot produce itself.
 */
export async function adjudicateFiling(
  attempt: FilingAttempt,
  readExisting: () => Promise<CorpusReading>,
  readBody: (path: string) => string | null = readBodyFile,
  readTarget: () => Promise<CommentTarget> = async () => UNRESOLVED_COMMENT_TARGET,
  claims: ClaimReading = OWN_CLAIMS,
  // #3053. Absent means the caller did not ask, and the criterion stage is
  // skipped, as before it existed: the variance eval and the rule's example
  // call this for the stages before it. `filingGate` always asks — FG-305.
  criteria?: CriterionReading,
): Promise<FilingAdjudication> {
  // ── where is the body? ──
  //
  // Resolved before anything reads it, because every stage below wants the
  // real one. `null` means "there is a file and it could not be read", which
  // is UNMEASURED further down — distinct from an inline body, and never
  // collapsed into an empty one.
  //
  // This read happens before the category stage, which inverts the
  // cost-ordering doctrine one paragraph up. Deliberate, and the costs are
  // not comparable: this is one bounded local `readFileSync`, the thing that
  // doctrine protects is a network round trip to the GitHub API. Paying it
  // first buys the category stage the body it classifies on.
  const { body, finding } = filingFinding(attempt, readBody);
  const category = classifyCategory(finding);
  const declared = declaredExemption(`${attempt.title}\n${body ?? attempt.body}`);
  const base = {
    category,
    symptomHash: symptomHash(finding),
    duplicateOf: [] as string[],
    collidingKeys: [] as string[],
    exemption: declared,
  };

  // ── is it the kind we post at all? ──
  if (DROPPED_CATEGORIES.has(category)) {
    return {
      ...base,
      outcome: "REFUSE",
      refusal: "DROPPED_CATEGORY",
      reason:
        `the title reads as a ${category} finding, and ${category} findings are ` +
        `dropped outright: they cost a review round and change no behaviour`,
    };
  }

  // ── can the symptom be read out of this command at all? ──
  //
  // Two UNMEASURED arms, and they are separate because they are separate
  // facts. The first cut asked `title.trim() === "" || keys.length === 0`,
  // which the AI review on #1282 caught: a filing with a blank `--title` and
  // a full `--body` HAS a readable symptom, so that disjunct skipped the
  // dedupe on an input it could have adjudicated — and then printed "names no
  // symbol, no file and no reading" about a body naming all three. A reason
  // that is false for the input it was emitted on is worse than no reason.
  //
  // The title is read by `classifyCategory` above and nowhere here, so a
  // blank one costs the category stage its input and costs the dedupe
  // nothing: `symptomKeys` contributes title symbols and paths but no
  // quantities, so a title is never what makes a pair a duplicate anyway.
  //
  // The body-file arm NARROWED rather than disappeared (#1300). It used to
  // fire on every `--body-file`, which measured against this tracker is
  // essentially every real filing — a detector narrower than what it
  // detects, and narrowed in the worst direction, since the findings that
  // need a file are the long detailed ones. It now fires only when the file
  // genuinely could not be read.
  if (body === null) {
    return {
      ...base,
      outcome: "UNMEASURED",
      refusal: "UNMEASURED",
      reason:
        `the body file \`${attempt.bodyFile}\` could not be read (absent, unreadable, ` +
        `stdin, or over ${MAX_BODY_FILE_BYTES} bytes), so there was nothing to deduplicate on`,
    };
  }

  // #3053: does it name the criterion it serves, or say it serves none?
  // `criterionAnswer` is the board's own decider — `criteria-named` and the
  // `needs-criterion` label both read it — so the gate cannot pass a filing
  // the board then counts short. Asked here, once, because two arms below
  // ALLOW as UNMEASURED and the question needs neither a symptom key nor the
  // tracker: neither may excuse it, which is the cap's argument in
  // `filingGate`. Refusing there is not a gag — it is a one-line edit to the
  // command, the `--repo` arm's argument. The body-file arm above stays
  // UNMEASURED: no body was read to ask about (#3053; review of #3061).
  const answer = criterionAnswer(
    { title: attempt.title, body },
    criteria?.reading === "MEASURED" ? criteria.ids : [],
  );
  // #4573: a release issue names no criterion (RELEASING.md step 0). Its final
  // PR is refused by `closing-references` when the issue names an unticked id,
  // and the only remedy was a body edit the payload guard refuses on a
  // phase-milestone issue. Refused here, where it is a one-line edit to the command.
  if (RELEASE_ISSUE_TITLE.test(attempt.title.trim()) && answer.names.length > 0) {
    return {
      ...base,
      outcome: "REFUSE",
      refusal: "MALFORMED",
      reason:
        `a release issue claims no criterion, and this body names ${answer.names.join(", ")}: ` +
        `if an id is still unticked, the release's final cannot close it without a body edit the payload guard refuses ` +
        `(docs/guides/RELEASING.md step 0). Drop ${answer.names.length === 1 ? "that id" : "those ids"} ` +
        `and write the line \`This ${NAMES_NONE}: a release.\``,
    };
  }
  const unnamed = criteria?.reading === "MEASURED" && !answer.answered;
  /** An UNMEASURED reading, unless the criterion question already refuses. */
  const unmeasured = (reason: string): FilingAdjudication =>
    unnamed
      ? {
          ...base,
          outcome: "REFUSE",
          refusal: "MALFORMED",
          reason: `${noCriterionReason()}. Separately, this adjudication was UNMEASURED: ${reason}`,
        }
      : { ...base, outcome: "UNMEASURED", refusal: "UNMEASURED", reason };

  if (symptomKeys(finding).length === 0) {
    return unmeasured(
      "the filing names no symbol, no file and no reading, so there is nothing to deduplicate it on",
    );
  }

  // ── which tracker is this going to? ──
  //
  // **The one UNMEASURED in this file that REFUSES, and the reason it is not
  // an exception to the policy above.** Every other unreadable input here is
  // a fact about the environment — no token, a 403, a rate limit, an
  // unreachable API — which the agent cannot fix and must not be gagged by.
  // This one is a fact about the COMMAND: the agent wrote a `--repo` value,
  // it is in the clause, and re-spelling it as `owner/repo` is a one-token
  // edit. A refusal somebody can act on in the same turn is not a gag.
  //
  // `outcome` and `refusal` are separate fields precisely so the policy can
  // differ from the reading. Every other site sets them in lockstep, which is
  // what makes the lockstep look like an invariant; it never was one.
  //
  // Fail-closed here because the alternative is the fail-open that made the
  // differential exploitable in the first place: `gh` accepts more spellings
  // of `--repo` than this process can read, and a spelling we cannot read
  // must not be the cheapest way past the dedupe.
  if (attempt.repo !== null && ghRepoTarget(attempt.repo) === null) {
    return {
      ...base,
      outcome: "REFUSE",
      refusal: "UNMEASURED",
      reason:
        `\`--repo ${attempt.repo}\` does not resolve to a github.com \`owner/repo\`, so the ` +
        `open issues of the tracker this would file against were never read. Re-run with ` +
        `\`--repo owner/repo\`; an enterprise host is not readable from here at all`,
    };
  }

  // ── is this new? ──
  const existing = await readExisting();
  if (existing.reading === "UNMEASURED") {
    // The reason is the READING's own, never composed here. A sentence
    // written at this distance from the failure can be false for the input
    // it is emitted on, which this file already paid for once in the
    // `--body-file` arm above.
    return unmeasured(existing.why);
  }
  const collisions = duplicateCollisions(finding, existing.findings);
  if (collisions.length > 0) {
    return {
      ...base,
      outcome: "REFUSE",
      refusal: "DUPLICATE",
      duplicateOf: collisions.map(c => c.id),
      collidingKeys: collisions[0].keys,
      reason:
        `the symptom is already reported as ${collisions.map(c => `#${c.id}`).join(", ")} — ` +
        `shared ${collisions[0].keys.length} key(s): ${collisions[0].keys.slice(0, 6).join(", ")}`,
    };
  }

  // ── it is novel and postable. does it say what it MOVES? ──
  //
  // **Last, and the ordering is the design.** A regex over a string already in
  // hand is the cheapest test in this function, so the cost doctrine every
  // other stage follows would put it first — and first is wrong here, twice
  // over. A duplicate must be refused as DUPLICATE, because "already filed as
  // #1173" is actionable and "name a claim" is not; and an UNMEASURED tracker
  // must stay UNMEASURED, because a policy refusal that outranks a reading
  // failure is a reading failure nobody ever sees. This stage only ever
  // converts an ALLOW, so it can mask nothing.
  //
  // Measured when it was briefly placed first: 34 of 78 cases in this file's
  // own suite went red, every one a dedupe or UNMEASURED case short-circuited
  // before it could run. That is the mask, observed rather than reasoned
  // about.
  //
  // This REFUSES rather than noting, and the difference is the whole point.
  // `CLAUDE.md` has carried the rule as prose for the life of this repository
  // — *"say which claim it moves"* — and nothing executed it, so the tracker
  // grew faster than it drained: open issues went 53 → 52 → 55 across
  // 2026-10-23 while the close rate fell from 11/h to 7/h. A rule nothing
  // executes is not a rule; `.claude/rules/config-access.md` says that about
  // ADRs and it was true of this line too.
  //
  // Cleanup is still postable, and this used to say so by spelling the
  // token: *"post it as cleanup with `--label arbiter-override`"*.
  //
  // **That was the complete bypass recipe, one field up from the tail it was
  // removed from on 2026-10-25.** `NO_CLAIM` is issued BEFORE
  // `COMMENT_INSTEAD`, so a filing that is undeclared and claimless is
  // refused here — and this sentence then handed over the label that waived
  // it, which carried the filing to the tracker without the comment default
  // ever being consulted. The refusal taught the route around itself, and
  // the route it taught was the cheapest one in the file.
  //
  // The sentence that replaces it keeps what was true — cleanup is postable
  // and the route is counted — and drops the recipe. An agent that already
  // holds the token still has it; one that does not does not learn it from
  // a refusal. `refusalMessage`'s waivable tail makes the same trade and
  // the argument is written out there.
  //
  // It is also no longer a sufficient instruction: since the sibling fix the
  // label alone posts nothing, so a filing that really is cleanup needs the
  // declaration too. A half-recipe that still worked would be worse than
  // either.
  if (namedClaim(`${attempt.title}\n${body}`, claims) === null) {
    // #4905: which tree the claims were read from, so a checkout behind origin is told apart from a gate bug.
    const read = claims.source === undefined ? "" : ` (${claims.source})`;
    // #2317: say which claims THIS repository states, or why it states none.
    const ask =
      claims.kind === "unwritten"
        ? `This repository's SUCCESS.md states no claim yet — its claims are still the template's ` +
          `placeholders. Write them: \`rungate create-success --thing … --not … --claim … --fails … --measure …\` writes the first one in a single command. Then name it.`
        : claims.kind === "unreadable"
          ? `This repository's SUCCESS.md is present and could not be read, so no claim can be checked.`
          : `Name one as "Claim <${claimRange(claimNumbers(claims))}>" in the title or body.`;
    return {
      ...base,
      outcome: "REFUSE",
      refusal: "NO_CLAIM",
      reason:
        `the filing is novel, and names no SUCCESS.md claim — nothing says what it moves. ${ask}${read} Genuine cleanup ` +
        `is still postable by a route that is deliberately not spelled in a refusal, and that ` +
        `route is recorded against this run and counted later`,
    };
  }

  // ── it says what it moves. does anybody say why it cannot be a COMMENT? ──
  //
  // **The stage #1595 is about, and the one the header above was missing.**
  // Everything before this asks whether the finding is worth posting. This
  // one asks the question the arbiter's own docblock says comes first — *the
  // default is a comment, not an issue* — and nothing on the live filing path
  // asked it. Measured when #1595 was filed: 772 issues ever, 48 open, 3
  // older than three days, and 70–85% of everything closed each day since
  // 2026-10-20 had been filed less than six hours before it closed. Filing
  // tracked closing almost exactly. A tracker that is an output of the review
  // loop cannot be drained by closing faster.
  //
  // **LAST, and after `NO_CLAIM` specifically.** The cost doctrine would put
  // a regex over a string already in hand first, and first is wrong for the
  // reason the stage above gives: a duplicate must be refused as DUPLICATE
  // and an UNMEASURED tracker must stay UNMEASURED, because a policy refusal
  // that outranks a reading failure is a reading failure nobody ever sees.
  // Only an ALLOW reaches here, so this can mask nothing. (The #4890 stage below follows it, and
  // also reads only an ALLOW: add a later stage after that one.)
  //
  // After `NO_CLAIM` rather than before it, which is the one ordering choice
  // here worth defending. Putting it first makes `NO_CLAIM` unreachable for
  // the common filing — a shipped gate deleted as a side effect of adding
  // one — and the round trip it would save does not exist: `refusalMessage`
  // already tells every refused filing to resolve it in the PR or answer it
  // in a comment, so a `NO_CLAIM` refusal has already routed the agent here.
  //
  // **A declaration, never an inference.** There is no heuristic that reads
  // "this looks out of scope", because an inferred exception is exactly how a
  // filing default comes back — `Finding.outOfScope` says so in those words.
  //
  // **The one stated exception (#4706): the origin card of an open PR.** A pull
  // request with zero closing references is refused `NO_ISSUE` by
  // `closingRequirement`, so it needs an origin issue, and that issue's subject
  // is the PR's own diff — which the three reasons below never cover. The
  // exception is a READING, not an inference: the PR is the open one for this
  // branch, the PR body carries no closing reference, and the issue body names
  // that PR as the one that will close it. Anything unread leaves the refusal.
  if (declared === null) {
    const target = await readTarget();
    if (isOriginCardOfOpenPr(`${attempt.title}\n${body ?? attempt.body}`, target)) {
      // fall through to the stages below, as a declared filing does
    } else {
      return {
        ...base,
        outcome: "REFUSE",
        refusal: "COMMENT_INSTEAD",
        reason: exemptionReason(target),
      };
    }
  }

  // ── it can be filed. does it come from a pull request's Follow-ups, with no high finding named? (#4890) ──
  //
  // LAST among the policy stages and after `COMMENT_INSTEAD`, for the same reason that stage is: only an ALLOW reaches
  // here, so a duplicate stays DUPLICATE and an unmeasured tracker stays UNMEASURED. It reads a declaration the filing
  // made about itself (its origin lines), never an inference from its subject.
  const runway = runwayFollowUpReason(attempt.title, body);
  if (runway !== null) {
    return { ...base, outcome: "REFUSE", refusal: "RUNWAY_FOLLOW_UP", reason: runway };
  }

  // ── it belongs on the tracker. is it READABLE by the things that read it? ──
  //
  // **#1741, and it is LAST for the reason every late stage here is last.**
  // Only an ALLOW reaches this line, so it can mask nothing: a duplicate is
  // still refused as DUPLICATE, an unreadable ledger is still UNMEASURED_CAP,
  // and a filing with no declaration still hears about the comment default
  // first. Placing a cheap string check ahead of those would convert every
  // one of them into "your body is short a heading", which is the mask
  // measured at 34 of 78 cases when `NO_CLAIM` was briefly moved first.
  //
  // **The floor is the EVERYDAY form, not the spec-work one.** The two forms
  // differ in exactly one field — `Criteria this serves`, which a consumer
  // reporting upstream cannot know — so the sections common to both are the
  // only ones this gate can demand without refusing a legitimate consumer
  // report. The spec-work form enforces its extra field where it belongs, on
  // the form. A gate that demanded it would be a second, stricter decider
  // sitting over the first.
  //
  // This is the half of #1741 that could not be built before the other two
  // consumers: `plan-issues --decompose` emitted two of the form's five
  // sections, so this check on the day it was written would have refused
  // every row of every decomposed plan. `test/issue-shape.test.ts`'s IS-31
  // is the standing proof that it no longer does.
  const malformed = missingSections(body, "everyday-work");
  // #3053: one refusal names both shortfalls, so the agent repairs the body
  // once. An unreadable population refuses nothing it could not read: the
  // declaration still reads, and anything else is UNMEASURED below, never
  // ALLOW.
  if (malformed.length > 0 || unnamed) {
    return {
      ...base,
      outcome: "REFUSE",
      refusal: "MALFORMED",
      reason: [
        ...(malformed.length > 0 ? [malformedReason(malformed)] : []),
        ...(unnamed ? [noCriterionReason()] : []),
      ].join(". And "),
    };
  }
  if (criteria?.reading === "UNMEASURED" && !answer.answered) {
    return {
      ...base,
      outcome: "UNMEASURED",
      refusal: "UNMEASURED",
      reason: `whether the filing names a criterion it serves was never read — ${criteria.why}`,
    };
  }
  const serves =
    criteria === undefined
      ? ""
      : answer.names.length > 0
        ? `it serves ${answer.names.join(", ")}, `
        : `it says "${NAMES_NONE}", `;

  return {
    ...base,
    outcome: "ALLOW",
    refusal: null,
    reason:
      `no open issue shares this symptom, ${category} is not a dropped category, ` +
      `it names SUCCESS.md claim ${namedClaim(`${attempt.title}\n${body}`, claims)}, ` +
      serves +
      (declared !== null
        ? `and it declares \`${declared}\` — ${COMMENT_EXEMPTIONS[declared]}`
        : "and it is the origin issue of an open PR with no closing reference, which it names as its closer"),
  };
}

/**
 * Why this filing was refused, and where the comment goes instead.
 *
 * ## The three tokens are rendered so that this sentence cannot satisfy the gate
 *
 * An agent that re-files after reading a refusal pastes the refusal. If the
 * list below spelled `Cannot be a comment: out-of-pr-diff` the gate's own
 * words would clear the gate — an allowlist that names what it exempts
 * becomes evidence those things were named. So the prefix never appears
 * adjacent to a token: the instruction line carries a `<placeholder>`, which
 * `declaredExemption` does not match, and the tokens are listed on their own
 * lines with no prefix. `test/issue-filing-gate.test.ts` feeds this string
 * back through `declaredExemption` rather than trusting the layout.
 */
export function exemptionReason(target: CommentTarget): string {
  return [
    "nobody declared a reason this finding cannot be a comment, and a comment is the default.",
    "",
    `  ${commentTargetSentence(target)}`,
    "",
    "  If filing genuinely IS the exception, say which of these three is true of it, on its",
    `  own line in the title or body, as \`${EXEMPTION_PREFIX} <one-token-from-below>\`:`,
    "",
    ...Object.entries(COMMENT_EXEMPTIONS)
      .filter(([token]) => token !== "jason-ask")
      .map(([token, meaning]) => `      ${token} — ${meaning}`),
    "",
    "  The list is closed. A reason that is not one of those three is a reason to comment.",
  ].join("\n");
}

/**
 * Why one existing issue was kept out of the comparison set.
 *
 * **Five reasons across two modules, and that is the point of #1374.** The
 * first two are this file's own filters. The last three happen in
 * `lib/github.ts`, before this file sees a row at all, and they used to
 * happen silently — the count this file took was already post-filter, so a
 * page holding 100 pull requests and no issues reached `corpusReading` as
 * `considered === 0` and was reported as a clean tracker. A drop nobody
 * records is a drop nobody can reason about, wherever it happens.
 */
export interface CorpusDrop {
  /**
   * The issue number as a string, or `null` for a drop that is not about one
   * issue — a malformed row that carried no number, or the page cap, which
   * is a fact about the request rather than about any row in the answer.
   */
  id: string | null;
  reason:
    | "untrusted-author"
    | "over-key-cap"
    | "pull-request"
    | "malformed-row"
    | "page-cap"
    | "planned-row-unread";
  /** The producing filter's own sentence, so the report is not re-derived. */
  detail: string;
}

/**
 * What a corpus read yielded, and what it had to drop to get there.
 *
 * **One discriminator.** `reading` is the whole answer — there is no `null`
 * beside it meaning the same thing, because two spellings of UNMEASURED are
 * two deciders for one question and the second one always agrees with the
 * first (`.claude/rules/checks-must-be-able-to-fail.md`, the fourth shape).
 * Every path that could not take a reading returns `UNMEASURED` **with its
 * own `why`**, because a reason composed downstream is a reason that can be
 * false for the input it was emitted on, which this file already paid for
 * once in the `--body-file` arm above.
 *
 * `dropped` is carried on BOTH arms. A read that succeeded after dropping
 * three issues is a different fact from one that dropped none, and the caller
 * cannot ask afterwards.
 */
export type CorpusReading =
  | {
      reading: "MEASURED";
      findings: readonly Finding[];
      dropped: readonly CorpusDrop[];
      /**
       * GitHub's comment count per finding id, where the tracker said one.
       * Absent for an id means "maybe", never zero — `needsCommentRead` — so
       * a corpus that carries none reads as before, every silent issue asked.
       */
      commentCounts?: Readonly<Record<string, number>>;
      /**
       * True when the corpus came from the GitHub tracker, whether or not any
       * row carried a count. A corpus from another tracker (RUNGATE_OPEN_FINDINGS)
       * has numbers that mean nothing on GitHub, so no comment is read for them.
       */
      fromTracker?: true;
    }
  | { reading: "UNMEASURED"; why: string; dropped: readonly CorpusDrop[] };

/** A reading that was taken. */
export function measuredCorpus(
  findings: readonly Finding[],
  dropped: readonly CorpusDrop[] = [],
  commentCounts?: Readonly<Record<string, number>>,
  /** Said, never inferred: true only for a corpus read from the GitHub tracker. */
  fromTracker = false,
): CorpusReading {
  return {
    reading: "MEASURED",
    findings,
    dropped,
    ...(commentCounts !== undefined && Object.keys(commentCounts).length > 0 ? { commentCounts } : {}),
    ...(fromTracker ? { fromTracker: true as const } : {}),
  };
}

/** A reading that was not taken, and why. */
export function unmeasuredCorpus(why: string, dropped: readonly CorpusDrop[] = []): CorpusReading {
  return { reading: "UNMEASURED", why, dropped };
}

/**
 * The open issues, as findings, or an UNMEASURED reading naming why not.
 *
 * An empty tracker means nothing is a duplicate; an unreadable one means
 * nobody asked. Every failure path here is `UNMEASURED` rather than an empty
 * list, so a `gh` that is missing, unauthenticated, rate-limited, slow or
 * returning something unexpected cannot be mistaken for a clean tracker.
 *
 * **Through Octokit and never the GitHub CLI.** `lib/`, `hooks/` and `gates/`
 * may not reach `gh` as a subprocess — GITHUB-API-MIGRATION-SPEC.md's SC-893,
 * enforced by a ratchet in `test/ticked-sc-cover.test.ts` whose known-offender
 * list #395 emptied and which refuses in both directions. The first cut of
 * this file shelled out and CI caught it. The architectural reason is the one
 * `getIssueLabels` records: a hook runs in whatever environment the session
 * has, and a subprocess needs the CLI installed and authenticated there.
 *
 * **The cost, stated because it decides what this gate does on a dev box:**
 * `createGitHubClient` needs `GITHUB_TOKEN`, `GH_TOKEN` or (#3817) the token
 * `gh auth token` prints, and a developer's GitHub credential usually lives
 * in the CLI's keyring and not in the environment, which the #3817 fallback
 * now reads. With no token anywhere (including a logged-out `gh`) the dedupe is UNMEASURED,
 * and only the category stage runs. That is visible rather than silent — the
 * ledger row says `UNMEASURED` and the agent is told — and it is the honest
 * reading: nobody asked the tracker. Export a token, or supply the set below.
 *
 * `RUNGATE_OPEN_FINDINGS` names a JSON file to read instead of calling the
 * API. It is a production seam and not a test hook — a consumer on a
 * non-GitHub tracker, an agent working offline, or a session with no token
 * has no other way to supply the comparison set. Pointing it at an empty
 * array switches the dedupe off, and that is the direction this gate is
 * allowed to be wrong in: the result is a duplicate reaching the tracker,
 * never a real finding silenced.
 */
/**
 * Which tracker the dedupe asks about. One binding, so there is one answer.
 *
 * **An explicit `--repo` that does not resolve is `null`, never the working
 * directory's slug.** Falling back is the tempting repair and it is the worse
 * one: this gate would then adjudicate a filing bound for one tracker against
 * another tracker's issues, which is not a weaker reading — it is the wrong
 * one, and it is wrong in both directions at once (a real duplicate on the
 * target is invisible, an unrelated issue here can refuse it). The same
 * argument `filingGate` makes for caching per target rather than per command.
 *
 * `null` from here is UNMEASURED to `openFindings`, and the POLICY over an
 * unparseable explicit target is decided in `adjudicateFiling`, from
 * `attempt.repo`, before this is ever called. Both read `ghRepoTarget`; one
 * decides what to query, the other decides what to do about not being able
 * to — two questions, one predicate.
 */
export function corpusSlug(projectRoot: string, repo: string | null): string | null {
  if (repo !== null) return ghRepoTarget(repo);
  return resolveRepoSlug({ projectRoot }).slug;
}

export async function openFindings(
  projectRoot: string,
  repo: string | null = null,
): Promise<CorpusReading> {
  const override = process.env.RUNGATE_OPEN_FINDINGS;
  if (override !== undefined && override !== "") {
    try {
      return asFindings(JSON.parse(readFileSync(override, "utf-8")));
    } catch {
      return unmeasuredCorpus(
        `the supplied comparison set \`${override}\` could not be read or parsed, so whether ` +
          "this symptom is already filed was never asked",
      );
    }
  }
  try {
    const slug = corpusSlug(projectRoot, repo);
    if (slug === null) {
      return unmeasuredCorpus(
        repo === null
          ? "no repository slug could be resolved, so there was no tracker to compare against"
          : `\`--repo ${repo}\` does not resolve to a github.com \`owner/repo\`, so there ` +
            "was no tracker to compare against",
      );
    }
    const page = await withTimeout(
      listOpenIssues(createGitHubClient(), slug, OPEN_ISSUE_LIMIT),
      OPEN_ISSUE_TIMEOUT_MS,
    );
    return trustedCorpus(page);
  } catch {
    // Every failure lands here as UNMEASURED, which is "nobody asked" and not
    // "nothing matched" — a missing token, a 403, a rate limit and an
    // unreachable API are all states this must not report as a clean tracker.
    return unmeasuredCorpus(
      "the open-issue set could not be read, so whether this symptom is already filed was never asked",
    );
  }
}

/**
 * The open PR for this working directory's branch — the comment target.
 *
 * **Only ever called on the refusal arm**, so the allow path pays nothing for
 * it. The reading is composed from two probes and neither may be guessed:
 *
 * - the branch, through `branchOf` in `lib/launch-base.ts` — ONE binding for
 *   "what branch is this directory on", rather than a second `rev-parse`
 *   here that would agree with it until the day it did not;
 * - the open PRs whose head is that branch, through the same Octokit client
 *   and the same `withTimeout` ceiling the corpus read uses.
 *
 * `HEAD` is filtered: a detached checkout has no branch to query a PR by, and
 * `head=owner:HEAD` would return an empty list that reads exactly like a
 * branch with no PR open. Two states, one observable — so the one that was
 * never asked says UNMEASURED.
 *
 * Every failure is UNMEASURED carrying its own `why`, never `NO_PR`. A
 * missing token, a 403 and a rate limit are all states where nobody looked,
 * and "this branch has no open PR" is a claim about the tracker. The refusal
 * stands either way: whether a reason was declared is a fact about the
 * command line, and the target is the helpful half of the sentence rather
 * than the deciding one.
 */
export async function openPrForBranch(
  projectRoot: string,
  repo: string | null = null,
): Promise<CommentTarget> {
  const branch = branchOf(projectRoot);
  if (branch === null || branch === "HEAD") {
    return {
      reading: "UNMEASURED",
      why:
        branch === "HEAD"
          ? `\`${projectRoot}\` is a detached checkout, so there is no branch to find a PR for`
          : `the branch of \`${projectRoot}\` could not be read`,
    };
  }
  const slug = corpusSlug(projectRoot, repo);
  if (slug === null) {
    return { reading: "UNMEASURED", why: "no repository slug resolved, so no PR list was asked for" };
  }
  try {
    const { owner } = parseOwnerRepo(slug);
    const prs = await withTimeout(
      listPRs(createGitHubClient(), slug, { state: "open", head: `${owner}:${branch}`, per_page: 5 }),
      OPEN_ISSUE_TIMEOUT_MS,
    );
    const pr = prs.find(p => typeof p?.number === "number");
    return pr === undefined
      ? { reading: "NO_PR", branch }
      : { reading: "PR", number: pr.number, branch, closingRefs: closingReferenceCount(pr.body) };
  } catch {
    return {
      reading: "UNMEASURED",
      why: `the open PRs of ${slug} could not be read, so the PR for \`${branch}\` was never found`,
    };
  }
}

/**
 * One open issue's comments, whole, for the file-marker reader (#3251).
 *
 * Through Octokit like every read in this file, under the same ceiling as the
 * corpus read. A failure THROWS: the caller says which issue went unread and
 * reads it from its body alone, because "no comments" is a claim about the
 * tracker that a failed read cannot make.
 */
export async function openIssueComments(
  projectRoot: string,
  repo: string | null,
  issue: number,
  connect: () => GitHubClient = createGitHubClient,
): Promise<FileComment[]> {
  const slug = corpusSlug(projectRoot, repo);
  if (slug === null) throw new Error("no repository slug resolved");
  return (await withTimeout(listIssueCommentRows(connect(), slug, issue), OPEN_ISSUE_TIMEOUT_MS)) as FileComment[];
}

/**
 * One open issue's comments, reused while the tracker still says the issue
 * has the same number of them (#3775).
 *
 * **The key is the count the corpus read supplies on THIS filing**, fresh
 * every time, so a comment added since the kept read changes the count and
 * the kept entry is not used: a new `rungate:files` marker can never be
 * missed. The window bounds only the cases a count cannot see: a comment
 * edited in place, or one deleted as another is added. Those can hide a
 * marker for at most the window, and what the marker feeds is the advisory
 * overlap note (`overlapNote`), never a duplicate refusal, which is read from
 * the corpus and stays fresh. The kept file is local and unauthenticated: a
 * writer of `~/.rungate/filing-read-cache` can plant a list, with the same
 * advisory-only reach. An absent count (`null`) means "maybe", as everywhere in
 * this gate, and is read through uncached. A failed read throws and keeps
 * nothing, so the caller's "this issue went unread" note still fires.
 */
export async function cachedIssueComments(
  projectRoot: string,
  repo: string | null,
  issue: number,
  count: number | null,
  nowMs: number,
  read: (projectRoot: string, repo: string | null, issue: number) => Promise<readonly FileComment[]>,
  dir: string,
): Promise<readonly FileComment[]> {
  let slug: string | null = null;
  try {
    slug = corpusSlug(projectRoot, repo);
  } catch {
    // no slug: read straight through, which throws exactly as it did
  }
  if (count === null || slug === null) return read(projectRoot, repo, issue);
  const key = `comments:${slug}#${issue}`;
  const kept = readFilingCache(dir, key, nowMs) as { count?: unknown; comments?: unknown } | undefined;
  if (
    kept !== undefined &&
    kept !== null &&
    kept.count === count &&
    Array.isArray(kept.comments) &&
    kept.comments.length === count &&
    kept.comments.every(c => typeof c === "object" && c !== null)
  ) {
    return kept.comments as FileComment[];
  }
  const fresh = await read(projectRoot, repo, issue);
  // The hit above also requires the kept list to hold `count` comments: a
  // lagging or page-capped list stored under the corpus's count is never
  // served as complete. The one decider of that is the hit, not this write.
  writeFilingCache(dir, key, nowMs, { count, comments: fresh });
  return fresh;
}

/**
 * The open issues that may be used to suppress a filing.
 *
 * Two filters, and both exist because **this repository is public, so the
 * corpus is attacker-controlled input**. An open issue here is not evidence
 * that something was already reported; it is text somebody on the internet
 * wrote, and this gate turns it into a refusal.
 *
 * - **Author trust.** `OWNER`/`MEMBER`/`COLLABORATOR`, or an issue an
 *   accepted ADR's plan or `criterion-successor` filed as this repository's
 *   workflow bot; see `trustedAuthor`.
 * - **A key cap per issue.** One issue stuffed with symptom keys matches
 *   everything, so it is dropped rather than allowed to.
 *
 * Both fail in the direction of a duplicate reaching the tracker, never a
 * real finding silenced. That asymmetry is the whole design and it is why
 * neither of these is a refusal.
 */
/**
 * Whether one existing issue may join the comparison set.
 *
 * One binding, because both corpus readers below apply it and the mutation
 * battery could not mutate either on its own while the predicate was spelled
 * twice — an anchor matching two sites is a mutation nobody chose, and a
 * battery that reports `ANCHOR x2` is telling you about its own range rather
 * than about the guard (`.claude/rules/checks-must-be-able-to-fail.md`, the
 * seventh shape). Dropped whole rather than truncated: truncating keeps
 * whichever keys sorted first, which is a reading nobody picked.
 */
function withinKeyCap(finding: Finding): boolean {
  return symptomKeys(finding).length <= MAX_KEYS_PER_EXISTING_ISSUE;
}

/**
 * A corpus that filtered to nothing is UNMEASURED, not a clean tracker.
 *
 * **One binding, because both readers below reach it and because this is the
 * fail-open the filters create.** Each filter is individually argued to fail
 * in the safe direction — a duplicate reaches the tracker, never a real
 * finding silenced — and that argument is about ONE issue being dropped. It
 * does not survive composition: a non-empty issue list that filters down to
 * an empty one is byte-indistinguishable from a tracker with nothing on it,
 * and the gate then ALLOWs on the strength of a comparison it never made.
 * That is not the safe direction; it is no direction at all, and a filter
 * with a bug in it would read exactly the same.
 *
 * `dropped` travels either way, so a read that succeeded after dropping three
 * issues can be told from one that dropped none.
 */
function corpusReading(
  considered: number,
  findings: readonly Finding[],
  dropped: readonly CorpusDrop[],
  source: string,
  commentCounts?: Readonly<Record<string, number>>,
): CorpusReading {
  if (considered === 0 || findings.length > 0) return measuredCorpus(findings, dropped, commentCounts, source === "tracker");
  return unmeasuredCorpus(
    `the ${source} held ${considered} issue(s) and every one of them was filtered out of the ` +
      "comparison set, so whether this symptom is already filed was never asked — an empty " +
      `corpus that was emptied BY US is not a clean tracker. Dropped: ${describeDrops(dropped)}`,
    dropped,
  );
}

/** The drops as one sentence, each with the filter's own reason. */
export function describeDrops(dropped: readonly CorpusDrop[]): string {
  if (dropped.length === 0) return "nothing — the list was non-empty and the filters took none of it, which should be impossible here";
  return dropped
    .map(d => (d.id === null ? `(${d.reason}: ${d.detail})` : `#${d.id} (${d.reason}: ${d.detail})`))
    .join("; ");
}

/**
 * Whether an issue's text may be used to suppress a filing. The rule is
 * `trustedAuthored` in `lib/issue-decomposition.ts`, described there once.
 */
export function trustedAuthor(issue: Pick<OpenIssue, "authorAssociation" | "authorLogin" | "authorType" | "body">): boolean {
  return trustedAuthored({ association: issue.authorAssociation, login: issue.authorLogin ?? "", type: issue.authorType ?? "", body: issue.body });
}

/**
 * The open-issue page as a comparison set, or the reading that says why not.
 *
 * **It takes the PAGE and not the issues** (#1374). The count that decides
 * MEASURED from UNMEASURED has to be the population the tracker returned, and
 * the only place that number exists is beside the rows `lib/github.ts`
 * dropped. Taking `issues.length` here — which is what this did — asks "did
 * OUR filters empty it?" of a list somebody else had already emptied.
 */
export function trustedCorpus(page: OpenIssuePage): CorpusReading {
  const { issues } = page;
  const out: Finding[] = [];
  const dropped: CorpusDrop[] = [];
  const commentCounts: Record<string, number> = {};
  for (const row of page.droppedRows) {
    dropped.push({
      id: row.number === null ? null : String(row.number),
      reason: row.reason,
      detail:
        row.reason === "pull-request"
          ? "the REST issues endpoint returns pull requests as issues, and a PR body quotes the symptom of the issue it fixes"
          : "the row carried no usable number or title, so there was nothing to compare against",
    });
  }
  if (page.truncated) {
    // Not an UNMEASURED on its own: a full page IS a reading, of a narrower
    // question than the one asked. It travels as a drop so the agent is told
    // the comparison could not see the whole tracker, which is the fact a
    // bare "no duplicate found" hides.
    dropped.push({
      id: null,
      reason: "page-cap",
      detail:
        `the tracker returned a full page of ${page.perPage} and this gate does not paginate, ` +
        "so any issue past that position was never compared against",
    });
  }
  for (const issue of issues) {
    const id = String(issue.number);
    if (!trustedAuthor(issue)) {
      dropped.push({
        id,
        reason: "untrusted-author",
        detail:
          `author association ${issue.authorAssociation === "" ? "(absent)" : issue.authorAssociation}` +
          ` is not one of ${[...TRUSTED_ASSOCIATIONS].join("/")}, and it is not an issue the plan or criterion-successor filed as this repository's workflow bot (${WORKFLOW_BOT_LOGIN}, a ${JSON.stringify(PLANNED_ISSUE_FOOTER.trim())} footer after a --- rule, or a ${JSON.stringify(SUCCESSOR_ISSUE_MARKER)} opening)`,
      });
      continue;
    }
    // A planned issue is compared on what its row supplied, not on the
    // template every row of every plan shares (#2906 review): otherwise two
    // sibling rows that share one file read as duplicates. One whose row
    // cannot be told from the template is named and not compared, never
    // compared whole (#2927).
    const planned = readPlannedIssue(issue.body);
    if (planned.kind === "planned-row-unread") {
      dropped.push({ id, reason: "planned-row-unread", detail: `planned from ${planned.plan}, but ${planned.why}` });
      continue;
    }
    // A successor opens with the same marker paragraph as every other (#2905),
    // as a planned issue shares its template: compared on the text after it, so
    // two successors do not read as duplicates on their boilerplate.
    const successor = planned.kind === "unplanned" && issue.body.startsWith(SUCCESSOR_ISSUE_MARKER);
    const row = successor ? successorRow(issue.body) : null;
    if (successor && row === null) {
      dropped.push({
        id,
        reason: "planned-row-unread",
        detail: "a criterion successor whose own text cannot be told from the template every successor shares, so it is not compared",
      });
      continue;
    }
    const body = planned.kind === "planned" ? planned.row : (row ?? issue.body);
    const finding: Finding = { id, title: issue.title, body };
    if (!withinKeyCap(finding)) {
      dropped.push({
        id,
        reason: "over-key-cap",
        detail: `names ${symptomKeys(finding).length} symptom keys, over the cap of ${MAX_KEYS_PER_EXISTING_ISSUE}`,
      });
      continue;
    }
    out.push(finding);
    if (typeof issue.comments === "number") commentCounts[id] = issue.comments;
  }
  // `page.considered`, never `issues.length`. That one substitution is #1374.
  return corpusReading(page.considered, out, dropped, "tracker", commentCounts);
}

/** Supplied rows as `Finding`s, or UNMEASURED if the shape is not what we asked for. */
function asFindings(parsed: unknown): CorpusReading {
  const malformed = (what: string) =>
    unmeasuredCorpus(
      `the supplied comparison set is ${what}, so whether this symptom is already filed was never asked`,
    );
  if (!Array.isArray(parsed)) return malformed("not an array");
  const out: Finding[] = [];
  const dropped: CorpusDrop[] = [];
  for (const row of parsed) {
    if (row === null || typeof row !== "object") return malformed("not a list of objects");
    const r = row as Record<string, unknown>;
    const id = r.number ?? r.id;
    if (typeof id !== "number" && typeof id !== "string") return malformed("missing a row id");
    if (typeof r.title !== "string") return malformed("missing a row title");
    const finding: Finding = {
      id: String(id),
      title: r.title,
      body: typeof r.body === "string" ? r.body : "",
    };
    // The key cap applies here too, through the SAME predicate. This file is
    // operator-supplied rather than attacker-supplied, so the AUTHOR filter
    // does not, but one row naming everything suppresses everything whoever
    // wrote it.
    if (!withinKeyCap(finding)) {
      dropped.push({
        id: finding.id,
        reason: "over-key-cap",
        detail: `names ${symptomKeys(finding).length} symptom keys, over the cap of ${MAX_KEYS_PER_EXISTING_ISSUE}`,
      });
      continue;
    }
    out.push(finding);
  }
  return corpusReading(parsed.length, out, dropped, "supplied comparison set");
}

/**
 * The environment variable the session identity comes from.
 *
 * One exported constant because it is named in the UNMEASURED note an agent
 * reads, and a variable named in prose and read in code from two places is
 * two spellings of one fact.
 */
export const LEDGER_SESSION_ENV = "CLAUDE_CODE_SESSION_ID";

/**
 * The batch every row of one command shares, or `null` when there is no
 * session identity to build one from (#1318).
 *
 * **`${at}/${index}` is the cheapest wrong fix and it does not hold.**
 * `ledgerPath()` defaults to `~/.rungate/finding-ledger.jsonl` — one file for
 * every agent on the machine, not one per worktree — and `at` is a single
 * `new Date().toISOString()` hoisted outside the row loop. So `${at}/${index}`
 * is unique *within* one command and only probabilistically across concurrent
 * writers, and the live ledger already carries two rows identical in every
 * field including `at`. #1263 asks for unique **by construction**, and a
 * coin-toss you only have to lose once silently reintroduces the defect.
 *
 * Three components, and each closes a case the others leave open:
 *
 * - **the session**, first 8 chars of `CLAUDE_CODE_SESSION_ID` — the same cut
 *   `hooks/TeamInit.hook.ts` takes, so a ledger row joins to that session's
 *   `teams/session-<8>` directory rather than needing a second identity;
 * - **the pid**, because one session runs parallel subagents and each Bash
 *   call spawns its own hook PROCESS. Two of them can append in the same
 *   millisecond with the same session and the same clause index, which is
 *   every other component held fixed. A pid is unique among live processes,
 *   and a process that is appending is live;
 * - **`at` and the clause index**, which separate one process's own rows.
 *
 * `null`, loudly, when the variable is absent — never a fallback that merely
 * looks unique. `.claude/rules/config-access.md`, *Silent Default
 * Substitution*: `0`, `{}` and a plausible key are indistinguishable from
 * success; UNMEASURED is not.
 */
export function filingBatch(at: string, pid: number = process.pid): string | null {
  const session = (process.env[LEDGER_SESSION_ENV] ?? "").trim();
  if (session === "") return null;
  return `${session.slice(0, 8)}.${pid}/${at}`;
}

/** Where the adjudications land. One line of JSON per decision. */
export function ledgerPath(): string {
  const explicit = process.env.RUNGATE_FINDING_LEDGER;
  if (explicit !== undefined && explicit !== "") return explicit;
  const work = process.env.RUNGATE_WORK_DIR || process.env.PAI_WORK_DIR || join(homedir(), ".rungate");
  return join(work, "finding-ledger.jsonl");
}

/**
 * Append one row. Returns whether it landed.
 *
 * **A ledger that cannot be written must not refuse a filing.** The record
 * exists to measure the gate, and a measurement apparatus that blocks the
 * thing it measures is worse than no measurement — so this reports its own
 * failure to the caller rather than throwing into the hook, and the caller
 * says so on `systemMessage`. That is the same split as the UNMEASURED policy
 * in this file's header: the writer is honest about failing, the policy over
 * that failure is to proceed loudly.
 */
export function recordAdjudication(row: FilingLedgerRow, path: string = ledgerPath()): boolean {
  try {
    mkdirSync(dirname(path), { recursive: true });
    appendFileSync(path, `${JSON.stringify(row)}\n`, "utf-8");
    return true;
  } catch {
    return false;
  }
}

/**
 * Every row on the ledger, or `null` when the file is there and unreadable.
 *
 * **An absent ledger is an empty one; a corrupt ledger is neither.** That is
 * `.claude/rules/config-access.md`'s distinction, applied to the one file
 * this gate now reads as well as writes: a machine that has never adjudicated
 * a filing genuinely has no prior refusals, and saying UNMEASURED there would
 * put a note on the first `gh issue create` anybody ever runs.
 *
 * A single malformed line is skipped rather than refusing the file. The
 * ledger is append-only from several processes and a torn final write is the
 * expected failure, not a corrupted store — but a file that cannot be opened
 * at all is `null`, because that one cannot be told apart from a lookup
 * nobody performed.
 */
export function readLedgerRows(path: string = ledgerPath()): FilingLedgerRow[] | null {
  if (!existsSync(path)) return [];
  let text: string;
  try {
    text = readFileSync(path, "utf-8");
  } catch {
    return null;
  }
  const rows: FilingLedgerRow[] = [];
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    try {
      rows.push(JSON.parse(line) as FilingLedgerRow);
    } catch {
      // A torn append, not a corrupt store.
    }
  }
  return rows;
}

/**
 * The most recent refusal of a filing under this exact title, if any.
 *
 * Exported so the gate has ONE binding for "has this been refused before?"
 * and a test can read the same answer the gate acts on — two spellings of
 * this question would be the fourth shape in
 * `.claude/rules/checks-must-be-able-to-fail.md`.
 *
 * **Exact title, and no time bound.** A title is what the issue's own
 * evidence shows surviving a re-draft, and loosening it to a similarity
 * would re-introduce exactly the thing #1536 is about: a judgement over
 * prose, defeated by changing the prose. A window would be a second
 * threshold with no corpus behind it, and the cost of attributing an
 * override to a refusal from last month is a row that says so — visible,
 * and nothing is withheld by it.
 *
 * ## THREE ROWS THAT ARE NOT A REFUSAL, AND LOOK LIKE ONE
 *
 * The first spelling of this was `refusal !== null && !emitted`, and
 * `FG-48 CONTROL` turned it red inside the hour — a filing that had nothing
 * to do with #1536 started carrying `refiledNote` because an earlier row on
 * the shared ledger had the same title.
 *
 * - **`UNMEASURED` is not a refusal.** It is this file's whole doctrine
 *   that a filing nobody could adjudicate and a filing somebody refused are
 *   different states, and the first predicate collapsed them.
 * - **A clean clause blocked by a sibling** carries `withheldBy: BLOCKED`
 *   and `refusal: null` — withheld by the command, never adjudicated down.
 * - **A refusal that was overridden** reached the tracker. The next filing
 *   of that title is a second finding, not a re-draft of a waived one.
 *
 * So the test is that the row's OWN adjudication withheld it:
 * `withheldBy === refusal` is what distinguishes a refusal the row earned
 * from one it inherited, and it is the field `markBlockedCommand` moves.
 */
export function priorRefusalFor(
  title: string,
  rows: readonly FilingLedgerRow[],
): FilingLedgerRow | null {
  // Bounded on the way in, because it was bounded on the way out: a title
  // over `MAX_LEDGER_TITLE` is stored truncated, so comparing the raw one
  // would never match its own prior row and the #1536 override would stop
  // surviving a re-draft for exactly the longest titles.
  const wanted = ledgerTitle(title);
  let best: FilingLedgerRow | null = null;
  for (const row of rows) {
    if (row.title !== wanted) continue;
    if (row.refusal === null || row.refusal === "UNMEASURED") continue;
    if (row.emitted || row.overridden) continue;
    if (row.withheldBy !== row.refusal) continue;
    if (best === null || row.at >= best.at) best = row;
  }
  return best;
}

export interface FilingGateReading {
  /** The block reason, or `null` to allow. */
  refusal: string | null;
  /** Something the agent should see even though nothing was blocked. */
  note: string | null;
  /** One row per `gh issue create` clause, in clause order. */
  rows: FilingLedgerRow[];
}

/**
 * The refusal for a create inside a shell loop (#5154): one sentence, the same
 * whether `--repo` is literal, a variable or absent, because the defect is the
 * loop and not the repository. A loop passed as ONE filing however many issues
 * it created, so the daily budget could not fail on it.
 */
export const LOOP_FILING_REFUSAL =
  "[FindingArbiter] A `gh issue create` inside a shell loop is one filing to the budget however many issues it creates: " +
  "file each issue as its own `gh issue create` with a literal `--repo` and its own `--body-file`.";

/** Nothing here created an issue, so there is nothing to adjudicate. */
const NO_FILING: FilingGateReading = { refusal: null, note: null, rows: [] };

/**
 * Adjudicate every filing in one Bash command.
 *
 * One exported entry so `hooks/VerifyPhaseLock.hook.ts` stays a trigger and
 * the decision stays in `lib/` (#365, HOOK-ARCHITECTURE-SPEC).
 */
export async function filingGate(
  cmd: string,
  options: {
    projectRoot: string;
    now?: string;
    /**
     * The hook input's `tool_use_id`, written onto each intent this command
     * reserves so `releaseCommandIntents` can give it back if the command
     * files nothing (#3809). Absent: the intents cannot be named afterwards.
     */
    toolUseId?: string | null;
    readExisting?: (projectRoot: string, repo: string | null) => Promise<CorpusReading>;
    /**
     * One open issue's comments, for the `rungate:files` marker (#3251).
     * Called only for an issue whose body names no file and which has
     * comments. Injectable for the reason `readExisting` is.
     */
    readIssueComments?: (projectRoot: string, repo: string | null, issue: number) => Promise<readonly FileComment[]>;
    /** The adjudications already on the ledger. `null` means unreadable. */
    readLedger?: () => FilingLedgerRow[] | null;
    /**
     * Append one row, reporting whether it landed.
     *
     * The gate writes exactly one kind of row itself — the intent that
     * reserves the allowance (`reserveAllowance`) — and the hook still writes
     * every outcome row afterwards. Injectable so a test can drive the race
     * without a filesystem, and so the two racers in `FG-165` can share one.
     */
    appendLedger?: (row: FilingLedgerRow) => boolean;
    /**
     * Where a comment should go instead, when a filing is refused for having
     * declared no reason (#1595). Injectable for the same reason
     * `readExisting` is: the live one talks to GitHub.
     */
    readTarget?: (projectRoot: string, repo: string | null) => Promise<CommentTarget>;
    /**
     * The checkout's `origin`, for `runIdFor`. Injectable only so a FAILED
     * read can be driven — see `runIdFor`, where the default lives.
     */
    readRemote?: (worktreePath: string) => RemoteReading;
    /** The environment `runIdFor` reads the session from (#4756). Injectable so a test names its own sessions. */
    env?: Record<string, string | undefined>;
    /**
     * The merged plans, for the cap's second route (`lib/filing-plan.ts`).
     *
     * Injectable for the same reason `readExisting` is — the live one shells
     * out to git. The DEFAULT is the only one that ships, and it reads
     * `origin/main`: a caller that passed the working tree here would hand
     * every agent the power to write its own exemption.
     */
    readPlan?: PlanSource;
    /**
     * The cited comment of a `jason-ask` filing (#3881). Injectable for the
     * reason `readExisting` is — the live one, `openJasonAskComment`, makes
     * one REST read through `connectGitHub`. Only called for a clause that
     * declares `jason-ask`, so no other filing pays a read.
     */
    readJasonAskComment?: (ref: { owner: string; repo: string; commentId: number }) => Promise<JasonAskComment>;
    /**
     * The committed config the cap is read from (#1964, SC-2753). Same rule
     * as `readPlan`: injectable so a test can hand it a fixture, and the
     * default — `origin/main`, never the working tree — is the only one that
     * ships. A caller passing the working tree here reopens #1964.
     */
    readConfigAt?: CommittedFiles;
    /**
     * The ADR texts the claim set adds accepted ADRs' proposed claims from
     * (#4450). Injectable; the default reads `docs/adr` at the remote's `main`.
     */
    readAdrTexts?: () => string[];
    /**
     * The repository's trailing-day opened and closed issue counts, for the
     * net-growth ceiling (#2086). Injectable for the reason `readExisting`
     * is — the live one, `readNetGrowth`, talks to GitHub. Only called when
     * the ceiling can apply, so a harness-mode filing pays no read.
     */
    readGrowth?: (projectRoot: string, nowMs: number) => Promise<NetGrowthReading>;
    /**
     * The GitHub client the DEFAULT growth and comment readers use (#3775),
     * so a test can count calls on one that lives in memory.
     */
    connectGitHub?: () => GitHubClient;
    /**
     * The repository's issues created since a time, for the stranded-intent check (#4621).
     * Injectable for the reason `readGrowth` is; the default makes one REST read.
     */
    readCreatedIssues?: (repoSlug: string, sinceMs: number) => Promise<CreatedIssuesReading>;
    /**
     * Where the growth and comment reads are kept between filings (#3775).
     * Absent: the live directory when the default reader is used, and **no
     * reuse at all for an injected reader**, so a test that hands in its own
     * reader never writes a file under `~/.rungate`. Present: reuse for
     * whichever reader is in play.
     */
    cacheDir?: string;
  },
): Promise<FilingGateReading> {
  // One reader per command (#2743): a command the grammar cannot read, that
  // names gh, is refused here rather than read a second way.
  const unreadable = unreadableFiling(cmd);
  if (unreadable !== null) return { refusal: `[FindingArbiter] ${unreadable}`, note: null, rows: [] };
  if (loopedCreate(cmd)) return { refusal: LOOP_FILING_REFUSAL, note: null, rows: [] };
  const attempts = filingAttempts(cmd);
  if (attempts.length === 0) return NO_FILING;

  const at = options.now ?? new Date().toISOString();
  const read = options.readExisting ?? openFindings;
  // **Where the command ran, which is not necessarily where the session
  // lives** (#1833). `options.projectRoot` is the caller's directory — for
  // the live caller, `hooks/VerifyPhaseLock.hook.ts`, that is the session's
  // launch directory. Every stage below reads this instead, because every
  // one of them is asking about the checkout the filing was made FROM: its
  // config, its tracker, its branch's PR, its run id, and the plans on its
  // `origin/main`. See `filingDirectory` for why the answer is in the
  // command text and for the two cases it cannot resolve.
  const root = filingDirectory(cmd, options.projectRoot);
  // A relative `--body-file` is relative to the command's directory too, and
  // this is the one place that can say so. `"-"` is stdin and has no path to
  // resolve; `readBodyFile` is what decides that, so it stays its decision.
  const readBody = (path: string): string | null =>
    readBodyFile(path === "-" ? path : resolve(root, path));
  // ONE reading of the remote's main for the whole command, handed to both
  // readers below. Two live readings could straddle a merge and judge the
  // plan exemption and the cap against two commits (review of #2140).
  let remoteMain: RemoteMain | undefined;
  const anchor = (): RemoteMain => (remoteMain ??= remoteMainCommit(root));
  const planSource = options.readPlan ?? gitSource(root, anchor);
  // **The cap's config is the COMMITTED config, never the working tree**
  // (#1964, SC-2753). `ship.mode`, `board.filingsPerRun` and `board.queueLabel`
  // each move the cap, and read from the working tree any one of them let an
  // agent raise its own allowance by editing its own checkout. Read from the
  // commit the REMOTE's `main` names (#2095), never the local `origin/main`
  // ref, which an agent can forge with `git update-ref`. An unreadable commit
  // is the STRICT cap and an UNMEASURED note, never a fall-through to disk.
  const committed = readCommittedConfig(options.readConfigAt ?? gitCommittedFiles(root, anchor()));
  // The run's allowance, resolved ONCE per command. Per clause would let two
  // clauses of one command be adjudicated against two different caps if the
  // config moved underneath them, which is the shape `readFor` is cached to
  // avoid one line below. A config that cannot be read resolves to the
  // STRICT cap — `filingsPerRunFor`, through `committedFilingCap`.
  const allowance = committedFilingCap(committed);
  // The net-growth ceiling (ADR-016), resolved ONCE per command for the same
  // reason. `netGrowthCeiling` is the one decider — it alone decides whether
  // the count is read at all — and every cap consumer below reads `cap`, and
  // every refusal and row reads `growth.basis`.
  const growthReader = options.readGrowth ?? ((r: string, n: number) => readNetGrowth(r, n, options.connectGitHub));
  const growthDir = options.cacheDir ?? (options.readGrowth === undefined ? filingReadCacheDir() : null);
  const readGrowth =
    growthDir === null ? growthReader : (r: string, n: number) => cachedNetGrowth(r, n, growthReader, growthDir);
  // The same reuse rule for the per-issue comment reads (#3775): the live
  // reader reuses, an injected one only when the caller names a directory.
  const commentReader =
    options.readIssueComments ?? ((r: string, repo: string | null, n: number) => openIssueComments(r, repo, n, options.connectGitHub));
  const commentDir = options.cacheDir ?? (options.readIssueComments === undefined ? filingReadCacheDir() : null);
  const growth = await netGrowthCeiling(allowance, () => readGrowth(root, Date.parse(at)));
  const cap = growth.cap;
  // The repository's budget, decided ONCE per command from the same reading,
  // and read by the pre-read, the reservation and both refusals (#3791).
  const repoCap = repoFilingsCap(growth.basis, allowance.repoBudget, allowance.unreadable).cap;
  // The work queue's name, resolved ONCE per command for the same reason the
  // allowance is: per clause would let two clauses of one command be
  // adjudicated against two different queues if the config moved underneath
  // them. A tree that declares none resolves to `null`, which raises
  // nothing — `queueLabelFor`.
  //
  // No note when it is absent. A config the gate cannot PARSE already earns
  // `unreadableShipPolicyNote` below, from `filingsPerRunFor`, which catches
  // the same throw from the same file; a second note over one fact would be
  // two voices on one repair.
  const queueLabel = queueLabelFor(() => queueLabelIn(committedConfig(committed)));
  // The waiver's name, once per command for the same reason (SC-2735). `null`
  // waives nothing — `filingOverrideLabelFor`.
  const overrideLabel = filingOverrideLabelFor(() => readFilingOverrideLabel(root));
  // #2317: the claims THIS repository states, read once per command. A
  // consumer names its own claims, not this package's seven.
  const claims = claimsIn(
    readSuccessDoc(root),
    options.readAdrTexts?.() ?? committedAdrTexts(root, anchor()),
    claimSourceNote(root),
  );
  // #3053: the criterion ids THIS checkout's specs state, swept once per
  // command — the same sweep the board's `criteria-named` reads. The origin
  // is read only when a clause names a `--repo`, and at most once.
  const ownCriteria = criterionReadingOf(specCriteriaIn(root));
  let ownSlug: string | null | undefined;
  const ownTracker = () => (ownSlug === undefined ? (ownSlug = corpusSlug(root, null)) : ownSlug);
  // Read once per TARGET TRACKER, not once per command and not once per
  // clause. Once per clause would adjudicate two creates against two
  // different snapshots; once per command would adjudicate a `--repo other/x`
  // filing against THIS repository's issues, which is not a weaker reading,
  // it is the wrong one. The PROMISE is cached rather than its value, so two
  // clauses on one tracker cannot both start a request before either resolves.
  const cached = new Map<string, Promise<CorpusReading>>();
  const readFor = (repo: string | null) => {
    const key = repo ?? "";
    const hit = cached.get(key);
    if (hit !== undefined) return hit;
    const started = read(root, repo);
    cached.set(key, started);
    return started;
  };

  // The comment target, cached per tracker exactly as the corpus is, and
  // LAZY in a way the corpus is not: the thunk is only called on the
  // COMMENT_INSTEAD arm, so a command every clause of which is allowed pays
  // nothing for it. A hook has no retry and no patience to spend on a read
  // that only composes a sentence.
  const readTarget = options.readTarget ?? openPrForBranch;
  const targets = new Map<string, Promise<CommentTarget>>();
  const targetFor = (repo: string | null) => {
    const key = repo ?? "";
    const hit = targets.get(key);
    if (hit !== undefined) return hit;
    const started = readTarget(root, repo);
    targets.set(key, started);
    return started;
  };

  const rows: FilingLedgerRow[] = [];
  const refusals: string[] = [];
  const notes: string[] = [];
  // One read per open issue per command, so two clauses share it (#3251).
  const commentReads = new Map<string, Promise<readonly FileComment[]>>();

  // A cap the config could not justify is still enforced, and now it says so.
  // Pushed here rather than at the resolve above because `notes` does not
  // exist yet there, and the ordering is deliberate: this is the first note a
  // reader sees, because it is the one that explains the NUMBER every later
  // refusal quotes.
  if (allowance.unreadable) {
    notes.push(
      allowance.committedUnmeasured !== undefined
        ? committedConfigUnmeasuredNote(cap, allowance.committedUnmeasured)
        : unreadableShipPolicyNote(cap, allowance.unreadableSource),
    );
  }
  /** The queue-ceiling note is one fact about the project, said once. */
  let notedQueueCeiling = false;

  // One batch per command, so every row of one adjudication shares it and the
  // clause index separates them — `CandidateRecord.key`'s scheme exactly.
  const batch = filingBatch(at);
  if (batch === null) notes.push(unkeyedLedgerNote());

  // Read ONCE per command, before any clause, for the same reason the
  // corpus is: two clauses adjudicated against two snapshots of the same
  // store are two readings nobody can compare. `null` is a failed read and
  // is said out loud rather than standing in for "no prior refusal".
  let priorRows = (options.readLedger ?? (() => readLedgerRows()))();
  if (priorRows === null) notes.push(unreadableLedgerNote());

  // ── One issue per finding CLASS per run, never per instance (#1595) ──
  //
  // **Decided here and not in `adjudicateFiling`, because the unit is the
  // COMMAND.** `markBlockedCommand` is the same shape for the same reason: a
  // property of several clauses together cannot be read by a function that
  // sees one. *"Flag the class of bug, so the author fixes every instance,
  // not one line"* is CRC-N3, and this is its hook-side half — two clauses
  // sharing a class are one item saying *every instance*.
  //
  // Every sibling carries its CLAUSE INDEX as its id. `UNFILED_ID` for all of
  // them would make the comparison a no-op in exactly the configuration it is
  // written for, which `lib/finding-arbiter.ts` records happening once
  // already: *"treating the label as an identity is what made the in-batch
  // dedupe a no-op"*.
  //
  // Only clauses that CLEARED become siblings. The refusal says "fold it into
  // clause N", and that is only an instruction worth following if clause N is
  // itself going to be filed.
  const siblings: Finding[] = [];
  const siblingTitles = new Map<string, string>();

  // ── The cap (#1595, scope item 4) ──
  //
  // **The gate. Everything else in this file is a judgement and this is a
  // count.** Resolved once per command, because the run is a property of
  // the command's directory and a `rev-parse` per clause would be three
  // spellings of one answer.
  //
  // `spent` carries the in-command emissions as well as the ledger's, so a
  // three-clause command cannot file three issues under a cap of one by
  // adjudicating every clause against a snapshot taken before any of them
  // landed. That is the same shape as the sibling list above.
  //
  // **An UNREADABLE ledger REFUSES, and this is the one place in the file
  // that fails closed.** It allowed at first, on the standing policy that a
  // measurement apparatus must not block the thing it measures — which is
  // right for `recordAdjudication` returning `false` rather than throwing,
  // and wrong here. The ledger is not the apparatus for the cap; it is the
  // cap's STATE. "Could not read it" means the allowance is unknown, and
  // allowing on an unknown allowance is not a loud note, it is the gate
  // removed by anything that can make one file unreadable.
  //
  // The two readings this turns on already exist and are already separated:
  // `readLedgerRows` returns `[]` for a genuinely absent file and `null`
  // for present-and-unreadable. An empty population is an answer — a
  // machine that has never filed has spent nothing — and it allows. `null`
  // is not an answer, and it refuses as `UNMEASURED_CAP`, which
  // `waivableRefusal` excludes so the label cannot clear it either.
  // **A run that could not be READ is a third state and rides the same
  // conversion as an unreadable ledger.** `runIdFor` returns `null` only for
  // a remote read that failed — a git timeout, git missing — never for a
  // directory that simply has no origin, which is an answer and buckets.
  // Without the split the timeout silently re-keys a real checkout into the
  // shared allowance, which is the denominator changing underneath the count.
  const reading = runIdFor(root, options.readRemote, options.env);
  const run = reading.run ?? NON_CHECKOUT_RUN;
  const nowMs = Date.parse(at);
  // **Give back the intents whose issue never appeared, before anything is counted** (#4621).
  // One read per repository this command targets; a read that fails releases nothing and is
  // named in the repository refusal, so an unchecked intent never reads as a free slot.
  const uncheckedIntents = new Map<string, string>();
  if (priorRows !== null && reading.run !== null) {
    const readCreated =
      options.readCreatedIssues ?? ((slug: string, since: number) => openIssuesCreatedSince(slug, since, options.connectGitHub));
    const append = options.appendLedger ?? ((r: FilingLedgerRow) => recordAdjudication(r));
    const targetOrigin = reading.repo ?? NON_CHECKOUT_RUN;
    let released = 0;
    for (const key of new Set(
      attempts.map(a => budgetKeyFor(a.repo, targetOrigin, { opaque: a.targetOpaque === true, directGh: a.directGh })),
    )) {
      if (key === null) continue;
      const result = await releaseStrandedIntents(priorRows, key, Date.parse(at), { append, readCreatedSince: readCreated });
      released += result.released;
      if (result.unchecked !== null) uncheckedIntents.set(key, result.unchecked);
    }
    if (released > 0) priorRows = (options.readLedger ?? (() => readLedgerRows()))() ?? priorRows;
  }
  const uncountable = priorRows === null || reading.run === null;
  let spent = uncountable ? 0 : intentsInRun(priorRows ?? [], run, nowMs);
  // The repository-wide count (#3286): every checkout's live intents against
  // the same origin, beside the per-run one and never instead of it.
  //
  // **Keyed by the repository the issue LANDS in, not by the checkout's own
  // origin** (both reviews of #3286): a worker that re-pointed `origin` at a
  // fresh slug would otherwise mint a fresh budget while `--repo` kept filing
  // to the real tracker. A clause with no `--repo` lands where the checkout's
  // origin points, which is what `gh` resolves, so that is its key. A target
  // `ghRepoTarget` cannot resolve (a host-qualified form) has NO key, and the
  // clause is refused UNMEASURED_CAP below: keying it by the checkout's origin
  // charges a repository it never filed to, and keying it by its raw spelling
  // lets a caller mint a fresh budget by varying the spelling. The derivation
  // is `budgetKeyFor`, the one every door calls (#3449).
  const checkoutOrigin = reading.repo ?? NON_CHECKOUT_RUN;
  // The trailing-day reading is of THIS checkout's repository, so it tightens
  // the budget of that repository alone: a clause filing into another one has
  // no reading, so it takes the relaxed guard, never a growth it did not read
  // (#3791, #3984).
  const budgetKeyOf = (a: { repo: string | null; targetOpaque?: boolean; directGh?: boolean }): string | null =>
    budgetKeyFor(a.repo, checkoutOrigin, { opaque: a.targetOpaque === true, directGh: a.directGh });
  // The committed override floors the tightened budget of this checkout's
  // repository alone, for the same reason the reading does (#3934).
  const repoCapFor = (key: string | null): { cap: number; basis: NetGrowthBasis | null; floor?: number } =>
    key === checkoutOrigin
      ? { cap: repoCap, basis: growth.basis, floor: allowance.repoBudget }
      : { cap: repoFilingsCap(null, undefined, allowance.unreadable).cap, basis: null };
  const emittedInCommand = new Map<string, number>();
  const repoSpentFor = (key: string): number =>
    (uncountable ? 0 : repoIntents(priorRows ?? [], key, nowMs).length) + (emittedInCommand.get(key) ?? 0);
  // One binding for the UNMEASURED_CAP sentence, because there are now two
  // ways to be uncountable and they name different things to repair: a
  // ledger nobody can read, and a run nobody could resolve.
  const uncountableReason = (target: CommentTarget) =>
    reading.run === null
      ? unreadableRunReason(reading.why ?? "the remote could not be read", target, cap)
      : uncountableCapReason(run, target);
  // The per-clause verdicts, kept so the race stage below can compose the
  // same refusal message the loop composes. One array, written once per
  // clause beside `rows`, so `rows[i]` and `verdicts[i]` are one clause.
  const verdicts: FilingAdjudication[] = [];

  for (const [index, attempt] of attempts.entries()) {
    const read1 = await adjudicateFiling(
      attempt,
      () => readFor(attempt.repo),
      readBody,
      () => targetFor(attempt.repo),
      claims,
      criteriaForTarget(ownCriteria, ownTracker, attempt),
    );
    // The in-run class check, applied to anything the per-filing stages did
    // not already refuse. It converts an UNMEASURED as well as an ALLOW, and
    // that is deliberate: this reading needs no tracker, so an unreadable
    // tracker is no reason to let one command file a class twice. The note
    // below is keyed off `read1` rather than `verdict` so the unreadable
    // tracker is still said out loud when that happens.
    const { finding } = filingFinding(attempt, readBody);
    // **The cap is applied before anything READS THE TRACKER'S ANSWER, and
    // it converts an UNMEASURED.** Every other
    // UNMEASURED arm in this file allows, which is right for a reading about
    // the environment — but if the cap sat behind them, a session with no
    // `GITHUB_TOKEN` would have no cap at all, and this file's own header
    // says a developer's credential usually is not in the environment. A
    // gate that switches itself off in the configuration most agents run in
    // is not a gate. The cap needs no tracker, so nothing about the tracker
    // may excuse it.
    //
    // **Against the OTHER refusal in this block, the class check runs first,
    // and that ordering is forced.** The two are not in tension with the
    // paragraph above: the tracker is what the cap must not wait for, and
    // the class check reads no tracker either.
    // At `FILINGS_PER_RUN = 1` a run's second clause is over the cap
    // whatever it says, so a cap placed first makes `SAME_CLASS_IN_RUN`
    // unreachable — a refusal nothing can ever emit, which is a check that
    // cannot fail. Measured when the cap landed with the cap first: FG-133
    // and FG-134 both went red and the class refusal was dead code.
    //
    // Nothing is weakened by the order, because BOTH refuse. What changes is
    // which sentence the agent reads, and for two clauses of one class
    // *"fold this into clause 1 and say every instance"* is strictly more
    // actionable than *"post a comment"* — the same argument this file makes
    // for reporting DUPLICATE ahead of NO_CLAIM.
    const sameClass =
      read1.outcome === "REFUSE" ? [] : duplicateCollisions(finding, siblings);
    const read2Class: FilingAdjudication =
      sameClass.length === 0
        ? read1
        : {
            ...read1,
            outcome: "REFUSE",
            refusal: "SAME_CLASS_IN_RUN",
            collidingKeys: sameClass[0].keys,
            // NOT `duplicateOf`: that field holds ISSUE numbers a reader can
            // open, and a clause index is not one. The reason names the
            // clause instead.
            reason:
              `clause ${Number(sameClass[0].id) + 1} of this same command already files this ` +
              `class — "${siblingTitles.get(sameClass[0].id)}" — sharing ` +
              `${sameClass[0].keys.length} key(s): ${sameClass[0].keys.slice(0, MAX_QUOTED_KEYS).join(", ")}. ` +
              "One issue per finding class per run, never per instance: fold this instance into " +
              "that filing and say *every instance* in it, rather than filing the second one.",
          };
    // **The cap's fourth route: the repository owner asked for this issue**
    // (#3881). Read only for a clause that DECLARES `jason-ask`, once, over
    // REST. A declaration that cannot be verified is refused on its own
    // reason (`JASON_ASK_UNVERIFIED`) whether or not the cap is hit — it is a
    // false claim about who asked, and falling back to the cap would report on
    // the count, which was never the question. Verified, it waives the cap's
    // REFUSAL below and nothing else (#3909): the clause is still counted,
    // reserved and written to the ledger, so the 24-hour count stays honest,
    // and the reservation stage admits ONE filing per ask.
    let jasonAskBy: string | null = null;
    let read2: FilingAdjudication = read2Class;
    if (read2Class.exemption === "jason-ask") {
      let filingSlug: string | null = null;
      try {
        filingSlug = corpusSlug(root, attempt.repo) ?? null;
      } catch {
        // an unresolvable repository leaves no owner, and so no comment that verifies
      }
      const checked = await verifyJasonAsk(
        filingFinding(attempt, readBody).body ?? attempt.body,
        filingSlug,
        options.readJasonAskComment ?? (ref => openJasonAskComment(ref, options.connectGitHub)),
      );
      // One ask admitting one filing is NOT decided here: this read cannot see
      // a filing in flight in another process. `reserveAllowance` decides it,
      // on the re-read that includes the filing's own intent (#3909).
      if (checked.verified) {
        jasonAskBy = checked.url;
      } else {
        const reason = checked.reason;
        // Replaces a refusal the clause already carried (NO_CLAIM, DUPLICATE)
        // too: those are waivable by the override label, and an unverified
        // `jason-ask` must reach no label that could carry it to the tracker.
        read2 = { ...read2Class, outcome: "REFUSE", refusal: "JASON_ASK_UNVERIFIED", reason };
      }
    }
    const labelled = overrideLabel !== null && attempt.labels.includes(overrideLabel);
    const prior = priorRows === null ? null : priorRefusalFor(attempt.title, priorRows);
    // **An override waives A REFUSAL, and the refusal need not be this
    // adjudication's** (#1536). `verdict.outcome === "REFUSE" && labelled`
    // is blind to the re-drafted body that stopped colliding — see
    // `FilingLedgerRow.refiledAfter` for the two live rows 37 seconds apart
    // that measured it. Nothing here is stricter: `prior` cannot cause a
    // refusal, only name one that already happened.
    // **`OVER_CAP` is not waivable, and that is the whole point of it**
    // (#1595). The override waives a claim about a FINDING — this is a
    // duplicate, this names no claim, this should have been a comment — and
    // every one of those is an argument the filer can answer. The cap makes
    // no claim about the finding at all, so there is nothing to answer, and
    // a label that waived it would hand back exactly the per-filing
    // judgement the cap exists to replace: a valid reason defeating the cap
    // IS the bar that let three of three filings through on 2026-10-24.
    //
    // ONE binding, applied to two inputs. The cap below has to know whether
    // the label would carry this clause to the tracker BEFORE it decides,
    // and the row has to record whether it did AFTER. Written as two
    // expressions those are two deciders over one question, which is how the
    // bypass this closes got in.
    //
    // The `prior` arm reads `waivableRefusal` too, and for the same reason
    // the current arm does. Without it a row re-drafted after an `OVER_CAP`
    // or `UNMEASURED_CAP` refusal records `overridden: true` — the label
    // waiving, in the ledger's own account, a refusal no label can waive.
    // Nothing reaches the tracker that should not, because the clause is
    // being ALLOWED on its merits by then; what breaks is the measurement,
    // and the count of overrides against the cap is the number this whole
    // change exists to make readable. Raised by the AI review at round 6.
    // **`v.exemption !== null` is the sibling-refusal fix, and it is not a
    // new policy** (#1595, 2026-10-25). The adjudicator returns the FIRST
    // refusal it reaches, so waiving that one emits a filing whose later
    // refusals were never computed. `COMMENT_INSTEAD` is issued last, after
    // `NO_CLAIM` — deliberately, and the reason is defended at the stage
    // itself — so a filing that is undeclared AND claimless is refused
    // `NO_CLAIM`, the label waives that, and the unwaivable member is never
    // consulted. The route this change closed was "delete the declaration";
    // the route that replaced it was "delete the declaration AND the claim".
    // A gate that gets cheaper to beat the worse the filing gets is not a
    // gate, and there is no reason to believe `NO_CLAIM` is the only sibling
    // that can win the race.
    //
    // Keying unwaivability on the refusal ISSUED was the actual defect:
    // absence of a declaration is a property of the ATTEMPT, and which
    // refusal fired is a property of the precedence. Reading `exemption` —
    // which `adjudicateFiling` already computed and carries on EVERY
    // adjudication, so this is not a second decider — asks the attempt
    // directly and closes every sibling at once.
    //
    // **Not by making `COMMENT_INSTEAD` win the precedence race.** That
    // deletes `NO_CLAIM` for the common filing as a side effect of adding
    // one gate, which is exactly what the comment at that stage warns
    // against. The ordering is untouched; `FG-178` asserts the refusal is
    // still `NO_CLAIM`, so a later change that reorders goes red and says so.
    //
    // The invariant this restores, stated so it can be tested as one: **no
    // filing without a declaration reaches the tracker, label or no label.**
    // Without the label that was already true — undeclared is
    // `COMMENT_INSTEAD` and `COMMENT_INSTEAD` is not emitted. The label was
    // the only hole.
    // (#4706 adds one stated exception: the origin issue of an open PR with no
    // closing reference, which names that PR as its closer; its row records
    // `exemption: null` and the ALLOW reason says why.)
    // **The runway reading is a property of the ATTEMPT, so it is asked here too (#4890).** `RUNWAY_FOLLOW_UP` is issued
    // only when every earlier stage allows, so a runway card that an earlier WAIVABLE stage (DUPLICATE, NO_CLAIM)
    // refused first would have its label waive that stage and reach the tracker with the runway reading never run.
    const runwayCard = runwayFollowUpReason(attempt.title, filingFinding(attempt, readBody).body ?? attempt.body) !== null;
    const overrideOf = (v: FilingAdjudication) =>
      labelled &&
      !runwayCard &&
      v.exemption !== null &&
      waivableRefusal(v.refusal) &&
      (v.outcome === "REFUSE" || (prior !== null && waivableRefusal(prior.refusal)));

    // **The cap applies to anything that would REACH THE TRACKER, not to
    // anything that happens to be clean.** Gating it on `read1` being an
    // ALLOW — which is how it was first written, and what the AI review of
    // PR #1597 found at round 4 — makes `--label arbiter-override` a cap
    // bypass: a clause refused for any WAIVABLE reason skips the cap
    // entirely, the label then waives that refusal, and the filing lands
    // with the run already over its allowance. It is not a corner either.
    // The cheapest way to reach it was to DELETE the declaration: an
    // undeclared filing is `COMMENT_INSTEAD`, which was waivable, so
    // dropping one line and adding the label beat the gate. A cap that any
    // agent can step around by making its filing *worse* is not a cap.
    //
    // `COMMENT_INSTEAD` became unwaivable on 2026-10-25, so that specific
    // route is closed at its source as well as here. **This ordering stays**
    // — it is not the fix for one spelling of the bypass. Every remaining
    // waivable refusal reaches the tracker under the label, and the cap has
    // to be applied to all of them or it is applied to none.
    //
    // `SAME_CLASS_IN_RUN` keeps its precedence, because a clause refused for
    // it is not emitted and `wouldEmit` is therefore false — the conversion
    // only touches clauses that were going to reach the tracker.
    //
    // `uncountable` rides the same conversion rather than a second one. The
    // question *"may this clause reach the tracker?"* has one answer and one
    // place that applies it; "the allowance is spent" and "the allowance
    // cannot be read" are two reasons for the same No, and splitting them
    // across two branches is how the first bypass got in.
    const wouldEmit = read2.outcome !== "REFUSE" || overrideOf(read2);
    // **The cap's second route: a filing a MERGED plan names** (`lib/filing-plan.ts`).
    //
    // The number above was calibrated against one population — a review
    // finding filed mid-change. Decomposing a criterion into issues is the
    // other one, and it produces several issues in one run BY DESIGN, so a
    // cap of 1 does not slow it down, it forbids it.
    //
    // This is not a label and not a bar. The filer cannot argue into it and
    // cannot nominate its own plan: the title has to appear verbatim in a
    // file on `origin/main`, which means somebody merged it. That merged
    // plan is the human reading the cap stands in for.
    //
    // **It exempts the SPENT arm only, never `uncountable`.** Those are two
    // reasons for one No elsewhere in this function, and here they part: a
    // spent allowance is the cap doing its job on the wrong population, and
    // an unreadable ledger means this exemption cannot be RECORDED. An
    // exemption nobody can audit is the thing the ledger exists to prevent,
    // so it refuses with the rest.
    //
    // It exempts the cap and nothing else. A planned filing that duplicates
    // an open issue is still `DUPLICATE`, and one that declares no reason is
    // still `COMMENT_INSTEAD`; `read2` is untouched above.
    const planned = plannedFiling(attempt.title, planSource);
    // **The cap's third route: work the project's own queue claims** (#1961).
    //
    // **A raised CEILING, not an exemption** — see `QUEUE_FILINGS_PER_RUN`
    // for why the first spelling of this was an authorization bypass. A
    // queued clause is counted, reserved and raced exactly like every other
    // one; the only thing it gets is a bigger number, and `capForClause` is
    // the one place that decides which number. Both cap sites read it.
    const queuedBy = queueCarveOut(attempt.labels, queueLabel, attempt.repo, attempt.directGh);
    const clauseCap = capForClause(queuedBy, cap);
    // Said once per command even when several clauses qualify: the note is
    // about the project's declaration, which is one fact, and repeating it
    // per clause is how a note becomes something a reader skips.
    if (queuedBy !== null && clauseCap > cap && !notedQueueCeiling) {
      notedQueueCeiling = true;
      notes.push(queueCeilingNote(queuedBy, clauseCap, cap));
    }
    const runOver = spent >= clauseCap;
    const budgetKey = budgetKeyFor(attempt.repo, checkoutOrigin, { opaque: attempt.targetOpaque === true, directGh: attempt.directGh });
    const unresolvedTarget = budgetKey === null;
    const origin = budgetKey ?? checkoutOrigin;
    const repoSpent = repoSpentFor(origin);
    const clauseRepo = repoCapFor(budgetKey);
    const repoOver = repoSpent >= clauseRepo.cap;
    // An unnamed repository blocks a filing that would reach the tracker and is
    // not planned: a plan exempts the cap alone and takes no place in the
    // budget. An `UNMEASURED` reading above does NOT excuse it: that policy lets
    // the clause through, and a clause that reaches the tracker must be counted
    // against SOME repository, so the reservation stage refuses it too (#3449).
    const unresolvedBlocks = unresolvedTarget && !planned.planned;
    // A verified `jason-ask` waives the SPENT arm only, like a plan: an
    // unreadable ledger or an unnamed repository still refuses, because the
    // filing has to be countable for its waiver to be recorded (#3881, #3909).
    const capped = uncountable || unresolvedBlocks || ((runOver || repoOver) && !planned.planned && jasonAskBy === null);
    if (jasonAskBy !== null && wouldEmit && (runOver || repoOver) && !planned.planned) {
      notes.push(
        `[FindingArbiter] "${attempt.title}" is over the filing cap and was admitted on the repository owner's recorded ask ${jasonAskBy}. ` +
          "It is counted and written to the ledger with exemption jason-ask; only the cap's refusal was waived, and that ask admits no other filing.",
      );
    }
    const verdict: FilingAdjudication =
      wouldEmit && capped
        ? {
            ...read2,
            outcome: "REFUSE",
            refusal: uncountable || unresolvedBlocks ? "UNMEASURED_CAP" : "OVER_CAP",
            reason: uncountable
              ? uncountableReason(await targetFor(attempt.repo))
              : unresolvedBlocks
                ? unresolvedTargetReason(attempt.repo, attempt.targetOpaque === true)
                : runOver
                ? overCapReason(run, spent, await targetFor(attempt.repo), clauseCap, growth.basis, allowance.committedUnmeasured)
                : overCapReason(run, repoSpent, await targetFor(attempt.repo), clauseRepo.cap, clauseRepo.basis, allowance.committedUnmeasured, "repository", clauseRepo.floor, allowance.unreadable, uncheckedIntents.get(origin)),
          }
        : read2;
    const overridden = overrideOf(verdict);
    // **This clause's own reading, and nothing about the command.** The
    // command-level decision is not available yet — it needs every clause —
    // so `emitted` here is provisional and `markBlockedCommand` below applies
    // the second half. #1344 is what happens when it is not applied: a clause
    // that cleared on its own merits inside a command the hook went on to
    // refuse was recorded as having reached the tracker.
    const cleared = verdict.outcome !== "REFUSE" || overridden;

    verdicts.push(verdict);
    rows.push({
      at,
      key: batch === null ? null : `${batch}/${index}`,
      id: UNFILED_ID,
      title: ledgerTitle(attempt.title),
      symptomHash: verdict.symptomHash,
      category: verdict.category,
      severity: null,
      // The adjudication's ROUTING decision, which is a different question
      // from whether anything was filed and stays answered on a blocked
      // command. `arbitrateBatch` does the same: a candidate withheld
      // `BATCH_UNMEASURED` keeps the disposition its verdict gave it.
      disposition: cleared ? "ISSUE" : "DROP",
      refusal: verdict.refusal,
      emitted: cleared,
      withheldBy: cleared ? null : verdict.refusal,
      jury: null,
      // This adjudication's collisions when it had any; otherwise the ones
      // the refusal being waived named, so the row NAMES the refusal rather
      // than leaving a reader to infer it from a timestamp. #1536 asks for
      // exactly this and points at the field.
      duplicateOf: verdict.duplicateOf.length > 0 ? verdict.duplicateOf : (prior?.duplicateOf ?? []),
      overridden,
      refiledAfter: prior?.at ?? null,
      exemption: verdict.exemption,
      plannedBy: planned.planned ? `${planned.plan}:${planned.line}` : null,
      jasonAskBy: wouldEmit ? jasonAskBy : null,
      queuedBy,
      netGrowth: growth.basis,
      run,
      origin,
    });

    // A cleared clause is what a later clause of this command is compared
    // against, and it is what the cap counts. Both are applied AFTER the row,
    // so the clause never collides with itself and never caps itself out — a
    // self-collision would refuse every single-clause filing in the tree and
    // read exactly like a gate that works.
    //
    // `spent` moves on `cleared` and not on `emitted`, and they differ for
    // one row shape: a clean clause inside a command the hook goes on to
    // BLOCK. `markBlockedCommand` clears `emitted` on those below, so the
    // ledger never counts them and a re-run of that command gets its
    // allowance back. Reading `cleared` here is still right, because within
    // this command the clause is provisionally filing and a sibling must not
    // be allowed to file under the same allowance.
    // **A planned clause does not spend the allowance — here either.**
    //
    // This is the THIRD consumer of one fact, and the AI review of this
    // change found it after the first two were already written: a planned
    // clause that cleared still incremented `spent`, so in a multi-clause
    // command the next clause read the allowance as gone, was refused
    // `OVER_CAP`, and the refusal blocked the whole command — including the
    // exempt clause that had just cleared. The exemption would have made a
    // two-clause planned filing WORSE than a one-clause one.
    //
    // Named as one property rather than three guards, because three sites
    // answering one question is how a behavioural suite comes to catch only
    // the last of them to regress (`.claude/rules/checks-must-be-able-to-fail.md`,
    // the fourth shape): **a planned filing never touches the allowance — not
    // this counter, not the pre-read, not the reservation queue.** All three
    // read the one `planned` reading — this site and the pre-read read the
    // local directly, the reservation stage reads the `plannedBy` it was
    // written onto, because it runs after this loop. `FG-185` exercises all
    // three in one command.
    //
    // `siblings` still gets the clause. That is the DEDUPE corpus, not the
    // allowance: two planned clauses filing the same finding twice is still a
    // duplicate, and the plan route exempts the cap alone.
    if (cleared) {
      if (!planned.planned) {
        spent += 1;
        emittedInCommand.set(origin, (emittedInCommand.get(origin) ?? 0) + 1);
      }
      siblings.push({ ...finding, id: String(index) });
      siblingTitles.set(String(index), attempt.title);
    }

    if (verdict.outcome === "REFUSE" && !overridden) refusals.push(refusalMessage(verdict, overrideLabel));
    // `read1`, never `verdict`: a clause whose tracker could not be read AND
    // whose class a sibling already files is both facts at once, and the
    // conversion above keeps only the second. An UNMEASURED nobody sees is
    // the silent pass this file's header exists to prevent.
    if (read1.outcome === "UNMEASURED") notes.push(unmeasuredNote(read1));
    if (overridden) notes.push(overrideNote(verdict, overrideLabel!, prior));
    // A re-draft that cleared the gate on its own is not refused and not
    // blocked — the gate does not get stricter here (#1536). It is SAID, so
    // the honest filer who labels the override and the filer who reworded
    // until it passed stop producing the same ledger.
    else if (prior !== null && verdict.outcome !== "REFUSE") notes.push(refiledNote(attempt.title, prior, overrideLabel));

    // ── #1743: this body names a file an open issue already names ──────────
    //
    // **A NOTE, never a refusal.** `AGENTS.md` rule 2 already makes every
    // issue name its files and nothing read them, so two issues rewriting one
    // file both sit in the pickable set with nothing saying so. Measured over
    // the 20 milestone-less open issues on 2026-11-03: 16 declare a file, 10
    // pairs overlap, and four of them — #1407, #1425, #1585, #1355 — rewrite
    // the same one.
    //
    // A refusal here would be wrong twice. It would argue with every second
    // issue about a busy file, and it would be a reading about OTHER issues
    // deciding whether THIS one may exist. The gate's refusals are all about
    // the filing in hand.
    //
    // **Only on a clause that is actually filing**, and only on a MEASURED
    // corpus. A warning derived from a tracker nobody could read would be a
    // reading presented as a fact — `unmeasuredNote` above already says the
    // corpus was unreadable, and saying "no overlap" in the same breath is
    // the silent default `.claude/rules/config-access.md` names.
    if (cleared) {
      const corpus = await readFor(attempt.repo);
      if (corpus.reading === "MEASURED") {
        // #3251: an open issue whose body names no file may name them in a
        // trusted marked comment, as work-status reads it. Only when this
        // filing names a file — otherwise there is nothing to collide — and
        // only for the issues `needsCommentRead` picks.
        const rows = corpus.findings.flatMap(f => {
          const number = Number(f.id);
          return Number.isInteger(number) && number > 0
            ? [{ number, id: f.id, body: f.body, comments: corpus.commentCounts?.[f.id] ?? null, fileComments: undefined as readonly FileComment[] | undefined }]
            : [];
        });
        const unread: number[] = [];
        // Only a corpus read from the GitHub tracker (`fromTracker`) is the
        // tracker the comments are read from: a RUNGATE_OPEN_FINDINGS file
        // from another tracker has numbers that mean nothing on GitHub, so
        // reading #7's comments there would match an unrelated issue's marker.
        if (corpus.fromTracker === true && declaredFiles(finding.body).length > 0) {
          await attachFileComments([rows], async n => {
            const key = `${attempt.repo ?? ""}#${n}`;
            let read = commentReads.get(key);
            if (read === undefined) {
              read = Promise.resolve().then(() =>
                commentDir === null
                  ? commentReader(root, attempt.repo, n)
                  : cachedIssueComments(
                      root,
                      attempt.repo,
                      n,
                      corpus.commentCounts?.[String(n)] ?? null,
                      Date.parse(at),
                      commentReader,
                      commentDir,
                    ),
              );
              commentReads.set(key, read);
            }
            try {
              return await read;
            } catch {
              unread.push(n);
              return [];
            }
          });
        }
        // A corpus from another tracker is not read for comments, and that is
        // SAID: a filing that names files while a silent issue exists must not
        // read as compared against every open issue.
        if (corpus.fromTracker !== true && declaredFiles(finding.body).length > 0 && rows.some(r => needsCommentRead({ body: r.body }))) {
          notes.push(
            "[FindingArbiter] UNMEASURED — this corpus is not GitHub's, so no issue's comments were read; " +
              "an overlap named only in a trusted marked comment is unseen.",
          );
        }
        const note = overlapNote(finding.body, asIssueFiles(rows));
        if (note !== null) notes.push(note);
        const ignored = markerLines(rows);
        if (ignored.length > 0) notes.push(ignored.join("\n"));
        if (unread.length > 0) {
          notes.push(
            `[FindingArbiter] UNMEASURED — the comments of ${unread.map(n => `#${n}`).join(", ")} could not be read, ` +
              "so their files were read from the body alone and an overlap named only in a comment is unseen.",
          );
        }
      }
    }
  }

  // ── A refusal blocks the COMMAND, and every clean clause is NAMED in the
  //    refusal so none of them is lost ───────────────────────────────────
  //
  // This read `rows.length > 0 && rows.every(r => !r.emitted)` — block only
  // when NOTHING in the command was clean. The concern behind it was real: a
  // hook's one lever is the whole Bash command, so blocking a mixed command
  // takes novel findings down with a duplicate, and withholding a real
  // finding with no artefact anywhere is the direction nothing here may fail
  // in.
  //
  // What it did not price is the bypass. One duplicate batched with one novel
  // finding was ALLOWED and the refusal downgraded to a note, so the cheapest
  // way past the arbiter became putting a refused filing in the same `&&`
  // chain as a clean one. A gate with a one-clause bypass is worse than no
  // gate, because it reads as working.
  //
  // And `emitted` is `outcome !== "REFUSE" || overridden`, so it is true for
  // an **UNMEASURED** row too: one unreadable `--body-file` beside any number
  // of duplicates allowed the whole command. A broken adjudicator was a
  // bypass as well as a note, which is the one thing the UNMEASURED policy in
  // this file's header exists to prevent.
  //
  // Blocking is affordable because nothing is lost by it. The refusal
  // ENUMERATES the clauses that were clean, so the agent withdraws the
  // refused one and re-runs the rest in one step, and the ledger has carried
  // every row — clean and refused — since the rows above were written. A
  // finding deferred by one command is not a finding silenced; a finding
  // filed alongside a duplicate was never adjudicated at all.
  //
  // An OVERRIDDEN refusal is deliberately not in `refusals`, so it does not
  // block: an override is a decision somebody made and recorded.
  //
  // The rows above are written clause by clause, so they cannot yet know
  // this. `markBlockedCommand` is where the command-level decision reaches
  // them, and `clean` is read BEFORE it so the refusal still enumerates the
  // clauses an agent should re-run — see that function's header for why that
  // ordering is the whole of #1344's wrong fix.
  // ── The cap again, this time against the clauses that will actually file
  //    (#1595) ────────────────────────────────────────────────────────────
  //
  // Everything above decided from a snapshot READ BEFORE the decision, which
  // is the race: `filingGate` calls the tracker in between, so the window is
  // hundreds of milliseconds and two parallel hooks both counted zero.
  // `reserveAllowance` closes it by appending first and reading the position
  // back — see its header for why there is no lock.
  //
  // **Only when nothing else refuses, and that ordering is load-bearing.** A
  // blocked command files nothing, so reserving for it would spend the run's
  // allowance on a command that was never going to reach the tracker, and the
  // agent's corrected re-run would then be `OVER_CAP`. It is the same rule
  // `markBlockedCommand` applies to `emitted`, applied one step earlier
  // because a reservation cannot be taken back.
  //
  // **Everything reserved is released if the command ends up filing
  // nothing**, and the guard above is not enough for that. `refusals.length
  // === 0` tests the refusals that existed BEFORE this stage; the stage
  // generates its own, and at `FILINGS_PER_RUN = 1` every command with two
  // emitting clauses generates one — clause 0 wins, clause 1 loses, the
  // refusal blocks the command, and clause 0's reservation sits on the
  // ledger holding the run's only allowance for a command that filed
  // nothing. That is the ordinary multi-clause path, not an edge case, and
  // the comment above was right about the invariant while the code guarded
  // it against the wrong population. Found by the security review of
  // `822d5d7d`.
  //
  // So: stop at the first clause that does not win, and give back every
  // reservation this command took. `releaseAllowance` appends rather than
  // rewriting, because the order appends give is what the whole fix rests
  // on.
  if (refusals.length === 0) {
    const append = options.appendLedger ?? ((r: FilingLedgerRow) => recordAdjudication(r));
    const readAgain = options.readLedger ?? (() => readLedgerRows());
    const reserved: ReservedIntent[] = [];
    for (const [index, row] of rows.entries()) {
      if (!row.emitted) continue;
      // **A planned filing takes no position in the queue, because it is not
      // in the cap's accounting at all.**
      //
      // This stage re-decides the cap — deliberately, so that a filing in
      // flight in another process is visible — and `FG-153` records that it
      // refuses an over-cap clause *"whatever the pre-read decided"*. That
      // makes it the second consumer of one question, and the exemption has
      // to reach both or the earlier one is dead code: without this line
      // `FG-180` reads `OVER_CAP` with the pre-read having allowed it, which
      // is the fourth shape in `.claude/rules/checks-must-be-able-to-fail.md`
      // pointed at my own change.
      //
      // It is not a second DECIDER. `plannedBy` was computed once, above, and
      // written onto the row; this reads that value rather than asking
      // `plannedFiling` again. A second call would be two deciders over one
      // input, and a mutation of either would leave the other holding the
      // case up.
      //
      // Reserving one and immediately releasing it would also work and is
      // worse: it writes two rows per planned filing into the ledger the cap
      // is measured from, so `intentsInRun` would count planned work against
      // the population the number was calibrated on.
      // **`queuedBy` does NOT ride this line, and that is the security
      // review's finding** (#1963). A queued clause is in the cap's
      // accounting; it just has a bigger ceiling. Skipping the reservation
      // would leave the one route a filer can self-grant as the only route
      // with no race protection and no intent row — unlimited in a loop and
      // invisible to a parallel hook. It reserves with the rest, against
      // `capForClause`, so the number the stage re-decides against is the
      // number the pre-read used.
      if (row.plannedBy != null && row.jasonAskBy == null) continue;
      // The ceiling THIS row is judged against, which is not always the run's:
      // a queued row carries the raised one. **One local, read by the
      // reservation AND by every refusal below it** — round 4 of #1963 found
      // the second `capForClause` call drifting from the first, with
      // `unreservedCapReason` naming the run cap while the stage had already
      // decided against the raised one. Two expressions answering one question
      // are behaviourally one decider that can disagree
      // (`.claude/rules/checks-must-be-able-to-fail.md`).
      const rowCap = capForClause(row.queuedBy ?? null, cap);
      const reading = reserveAllowance({ ...row, toolUseId: options.toolUseId ?? null }, run, {
        now: nowMs,
        append,
        readLedger: readAgain,
        cap: rowCap,
        repoCap: repoCapFor(budgetKeyOf(attempts[index])).cap,
        budgetKey: budgetKeyOf(attempts[index]),
      });
      if (reading.outcome === "WON") {
        reserved.push(reading.intent);
        continue;
      }
      // Whatever this clause took and did not win is given back now, by the
      // one function every door uses (#3449). The WON ones above wait for the
      // end of the stage, because a later clause's refusal releases them.
      releaseUnlessWon(reading, append);
      // A spent ASK is `JASON_ASK_UNVERIFIED`, not the cap: the filing's claim
      // is that the owner asked for THIS issue, and the ask it cites already
      // admitted another (#3909).
      const askSpent = reading.outcome === "LOST" && reading.scope === "ask";
      const refusal = askSpent ? "JASON_ASK_UNVERIFIED" : reading.outcome === "LOST" ? "OVER_CAP" : "UNMEASURED_CAP";
      const target = await targetFor(attempts[index].repo);
      // Every refusal names `rowCap` — the number the stage above actually
      // decided against. A refusal naming the wrong number sends its reader
      // to the wrong fact.
      const reason =
        reading.outcome === "LOST" && reading.scope === "ask"
          ? `the recorded ask ${row.jasonAskBy} has already admitted ${reading.already} filing(s): one ask admits one filing. ` +
            "Ask again in a new comment, or file this as a comment on the issue it belongs to."
          : reading.outcome === "LOST"
          ? reading.scope === "repository"
            ? overCapReason(run, reading.already, target, repoCapFor(budgetKeyOf(attempts[index])).cap, repoCapFor(budgetKeyOf(attempts[index])).basis, allowance.committedUnmeasured, "repository", repoCapFor(budgetKeyOf(attempts[index])).floor, allowance.unreadable, uncheckedIntents.get(budgetKeyOf(attempts[index]) ?? ""))
            : overCapReason(run, reading.already, target, rowCap, growth.basis, allowance.committedUnmeasured)
          : reading.outcome === "UNRESERVED"
            ? unreservedCapReason(run, target, rowCap)
            : reading.outcome === "UNRESOLVED"
              ? unresolvedTargetReason(attempts[index].repo, attempts[index].targetOpaque === true)
              : uncountableReason(target);
      if (reading.outcome === "UNRESERVED") notes.push(unreservedAllowanceNote(rowCap));
      // **`waivableRefusal` is READ here, not restated.** Writing
      // `overridden: false` with a comment saying the predicate agrees makes
      // this a third place that decides whether a label waives something,
      // and a mutation of the predicate would leave this one holding the
      // case up — the fourth shape in
      // `.claude/rules/checks-must-be-able-to-fail.md`. It evaluates false
      // for both of these refusals; the point is that it evaluates.
      rows[index] = {
        ...row,
        emitted: false,
        disposition: "DROP",
        refusal,
        withheldBy: refusal,
        overridden: row.overridden && waivableRefusal(refusal),
      };
      refusals.push(refusalMessage({ ...verdicts[index], outcome: "REFUSE", refusal, reason }, overrideLabel));
      // Nothing after this clause can file — the refusal blocks the command
      // — so reserving for it would strand another allowance.
      break;
    }
    if (refusals.length > 0) for (const intent of reserved) releaseAllowance(intent, append);
  }

  const blocking = refusals.length > 0;
  const clean = rows.filter(r => r.emitted);
  if (blocking && clean.length > 0) refusals.push(cleanClauseNote(clean, rows.length));
  if (blocking) {
    const unrun = unrunClauseNote(cmd);
    if (unrun !== null) refusals.push(unrun);
  }
  const recorded = blocking ? markBlockedCommand(rows) : rows;

  // Whatever the verdict, say what the comparison set lost on the way in.
  // A dedupe run over a corpus three issues short is a weaker reading than
  // one run over the whole tracker, and no reader can tell them apart from
  // the outcome — the drop is only visible here, once per target tracker.
  for (const pending of cached.values()) {
    const reading = await pending;
    if (reading.dropped.length > 0) notes.push(corpusDropNote(reading.dropped));
  }

  return {
    refusal: blocking ? refusals.join("\n\n") : null,
    note: notes.length > 0 ? notes.join("\n\n") : null,
    rows: recorded,
  };
}

/**
 * Why a clause of a BLOCKED command did not reach the tracker when nothing
 * was wrong with the clause (#1344).
 *
 * One exported constant, so there is one thing to mutate and one declaring
 * position for the string the ledger carries.
 */
export const COMMAND_BLOCKED = "COMMAND_BLOCKED" satisfies WithheldBy;

/**
 * The command-level decision, applied to rows written clause by clause.
 *
 * ## What it fixes
 *
 * `filingGate` adjudicates one clause at a time and writes a row for each,
 * and the decision that matters — block the command, or let it run — is not
 * knowable until every clause has been read. So for the whole of #1338's
 * life, a command the hook went on to REFUSE left rows reading
 * `emitted: true` for every clause that had been clean on its own merits.
 * Nothing was filed: a hook's one lever is the entire Bash command. The
 * ledger overcounted filings by one row per clean clause of every blocked
 * mixed command, and an overcount there is not decoration — this ledger is
 * the record the arbiter's confidence is read off, and the direction it was
 * wrong in was toward suppressing real findings as duplicates.
 *
 * ## Three states, and the one that is new
 *
 * | state | `emitted` | `disposition` | `withheldBy` |
 * |---|---|---|---|
 * | reached the tracker | `true` | `ISSUE` | `null` |
 * | refused on its own merits | `false` | `DROP` | its own `ArbiterRefusal` |
 * | clean, and never attempted | `false` | `ISSUE` | `COMMAND_BLOCKED` |
 *
 * The third is the one this adds, and it must not be either of the others.
 * Marking it `DROP` with the sibling's refusal would say this clause was
 * wrong, which is the only thing the ledger knows it was not; leaving it
 * `emitted` says it was filed, which is #1344. `disposition` is deliberately
 * untouched — it is the adjudication's ROUTING decision, and
 * `arbitrateBatch` keeps it the same way for a candidate it withholds as
 * `BATCH_UNMEASURED`.
 *
 * The invariant `withheldBy === null` exactly when `emitted` — the one
 * `test/finding-arbiter.test.ts` holds over `CandidateRecord` — is preserved,
 * because the two row shapes exist to be read as one population.
 *
 * ## Call it AFTER `cleanClauseNote`, never before
 *
 * The cheapest wrong fix for #1344 is to flip `emitted` where the rows are
 * written. The count then comes out right and the refusal goes quiet: the
 * note that names the clean clauses is built from `rows.filter(r =>
 * r.emitted)`, so it would find none and tell the agent "0 of 2" with
 * nothing to re-run. That note is the half that makes blocking a mixed
 * command affordable at all (#1338), so the ordering is load-bearing and
 * `FG-94` is the case that holds it.
 *
 * ## What this does NOT claim
 *
 * `emitted: true` means the hook ALLOWED the command. It is a prediction,
 * not a receipt: this gate runs `PreToolUse`, and a `gh` that then fails on
 * auth, the network or a rate limit files nothing. That outcome is
 * **UNMEASURED by this ledger** and no value here stands in for it — a
 * fourth state inferred from something the gate cannot see would be exactly
 * the plausible-looking reading `.claude/rules/config-access.md` forbids.
 */
export function markBlockedCommand(rows: readonly FilingLedgerRow[]): FilingLedgerRow[] {
  return rows.map(row =>
    row.emitted ? { ...row, emitted: false, withheldBy: COMMAND_BLOCKED } : { ...row },
  );
}

/**
 * The refusal an agent reads.
 *
 * It names the category, the signal that matched, and the override — because
 * a refusal nobody can act on becomes a refusal everybody routes around, and
 * the three VERIFY-lock bypasses in `lib/issue-create-override.ts` are what
 * that looks like when it happens.
 *
 * **The override stanza is printed only when the label would actually waive
 * this refusal**, read from `waivableRefusal` rather than decided here. For
 * one review round it was unconditional, so an `OVER_CAP` refusal said *"no
 * label waives it"* in `overCapReason` and then closed by telling the agent
 * to re-run with the label — in the same message, four lines apart. The cap
 * holds either way, because `filingGate` reads the same predicate; what the
 * contradiction costs is the next agent, who is taught by the gate's own
 * output to reach for the override on the gate it cannot open.
 *
 * ## The two stanzas treat the label's NAME differently, on purpose
 *
 * **Unwaivable: the label is named, to deny it.** An agent that has read
 * about the override and finds silence tries it anyway, spends a round, and
 * silence is also indistinguishable from a message written before the
 * refusal became unwaivable. The sentence comes from
 * `UNWAIVABLE_REFUSALS`, so the reason given is this refusal's own.
 *
 * **Waivable: the label is NOT named, and no step is offered.** The old text
 * was a complete recipe with its own permission attached — *"If this one
 * genuinely is the exception, re-run with --label …"* — and *this one
 * genuinely is the exception* is a judgement every filing makes about
 * itself, so the condition admits everything. A refusal that supplies both
 * the verdict and the way around it is read as the way around it. The fact
 * that a waiver exists is still stated, with its cost, because an agent
 * acting on a real exception needs to know the route is recorded and
 * counted; what it no longer does is spell the token for an agent that did
 * not already have it. Naming-to-deny and naming-to-offer are different
 * acts, and only the first is worth the words (#1595, 2026-10-25).
 */
export function refusalMessage(v: FilingAdjudication, overrideLabel: string | null): string {
  // **The BRANCH is `waivableRefusal`, the WORDS are the map.** Reading the
  // map for both would make this a second decider over "does the label
  // waive this" — the drift FG-156 exists to catch, and the mutation that
  // forces the predicate true would stop moving this message.
  const unwaivable = waivableRefusal(v.refusal)
    ? undefined
    : v.refusal === null
      ? undefined
      : UNWAIVABLE_REFUSALS[v.refusal];
  const tail = unwaivable
    ? [
        overrideLabel === null
          ? `No label waives this one. ${unwaivable}`
          : `--label ${overrideLabel} does NOT waive this one. ${unwaivable}`,
        `The attempt is recorded in ${ledgerPath()} either way.`,
      ]
    : overrideLabel === null
      ? [
          "No label waives this refusal here: this project configures no filing-override",
          "label (board.filingOverrideLabel), so there is no route around it to record.",
        ]
      : [
        "A label waives this refusal. It is deliberately not spelled here and not offered",
        "as a step: every filing believes it is the exception, so a refusal that hands over",
        "the way around itself is read as the way around itself. If you reach for it, it is",
        `recorded in ${ledgerPath()} against this run and counted later.`,
      ];
  return [
    "[FindingArbiter] This filing was adjudicated and refused before it reached the tracker.",
    "",
    `  refusal:  ${v.refusal}`,
    `  category: ${v.category}`,
    `  why:      ${v.reason}`,
    "",
    "Resolve it where the finding is, in this order: fix it in the PR you are",
    "already in; or answer it in a PR comment with a reason. A reason closes a",
    "finding and silence does not. Filing is the exception, not the default.",
    "",
    ...tail,
  ].join("\n");
}

/**
 * The clauses that were clean, named inside the refusal that blocks them.
 *
 * This is the half that makes blocking a mixed command affordable. A hook can
 * only block the whole Bash command, so a refusal that said nothing about the
 * clean clauses would cost the agent the work of reconstructing them — which
 * is the argument the `every`-based predicate was built on. Naming them turns
 * "the command was blocked" into "withdraw one, re-run these", and the titles
 * are quoted verbatim so the re-run is a copy rather than a recollection.
 */
export function cleanClauseNote(clean: readonly FilingLedgerRow[], total: number): string {
  return [
    `[FindingArbiter] ${clean.length} of ${total} filings in this command WERE clean and are`,
    "not the reason it was blocked. A hook's one lever is the whole Bash command, so they are",
    `named here rather than lost, and all ${total} rows are recorded in ${ledgerPath()}.`,
    "Withdraw the refused one(s) and re-run these:",
    "",
    ...clean.map(r => `  - ${r.title}`),
  ].join("\n");
}

/** How much of the first unrun clause the note quotes (#4474). */
const UNRUN_CLAUSE_CHARS = 80;

/**
 * The command's other clauses, named inside the refusal that blocks it (#4474).
 *
 * A hook refuses the whole Bash command, so an edit chained before the filing
 * (`perl -pi … <file>; gh issue create --body-file <file>`) never ran either,
 * and the refusal never said so. A shepherd re-read the same unedited body
 * file four times. `null` when every clause is a filing or a `cd`: a skipped
 * `cd <dir>` changes nothing the filing reads, and `cd <dir> && gh issue
 * create` is the form `helm-file.ts` prints.
 */
export function unrunClauseNote(cmd: string): string | null {
  // A wrapper (`bash -c '…'`, `eval …`) is listed by `clauses` beside the
  // clauses inside it, so it is skipped: its inner clauses are the ones that
  // did not run, and the wrapper itself may be the filing.
  const unrun = clauses(cmd).filter(
    tokens => !createsIssue(tokens) && tokens[0] !== "cd" && commandArguments(tokens).length === 0,
  );
  if (unrun.length === 0) return null;
  return (
    `[FindingArbiter] The whole Bash command was refused, so its other ${unrun.length} command(s) ` +
    `did not run either: ${unrun[0].join(" ").slice(0, UNRUN_CLAUSE_CHARS)}. ` +
    "If one of them edits the body file, run it on its own first, then re-run the filing."
  );
}

/**
 * What the comparison set lost on the way in, said out loud.
 *
 * A dedupe run over a corpus three issues short is a weaker reading than one
 * run over the whole tracker, and the two produce the same ALLOW. The drops
 * are the only thing that can tell them apart, and they are invisible by the
 * time a verdict exists.
 */
export function corpusDropNote(dropped: readonly CorpusDrop[]): string {
  return (
    `[FindingArbiter] ${dropped.length} open issue(s) were filtered out of the comparison set ` +
    `before this filing was adjudicated, so the dedupe read a smaller tracker than the one ` +
    `that exists: ${describeDrops(dropped)}.`
  );
}

/** Said out loud, because an UNMEASURED that nobody sees is a silent pass. */
export function unmeasuredNote(v: FilingAdjudication): string {
  return (
    `[FindingArbiter] UNMEASURED — this filing was NOT adjudicated: ${v.reason}. ` +
    "It is allowed through, because a broken adjudicator must not become a gag on " +
    `the tracker, and the row is recorded in ${ledgerPath()} as UNMEASURED rather ` +
    "than as a finding that passed. Those are different states."
  );
}

/**
 * Said out loud for the same reason `unmeasuredNote` is: a row that cannot be
 * joined to anything is not a row that recorded something.
 *
 * The filing still proceeds — the ledger measures this gate and a measurement
 * apparatus must not block the thing it measures, which is the policy
 * `recordAdjudication` states for a ledger that cannot be written at all.
 * What must not happen is the quiet version: a key that looks fine.
 */
export function unkeyedLedgerNote(): string {
  return (
    `[FindingArbiter] UNMEASURED row identity — \`${LEDGER_SESSION_ENV}\` is not set, so the ` +
    `rows this command appends to ${ledgerPath()} carry \`key: null\` and cannot be told apart ` +
    "from any other unkeyed row on that shared ledger. The filing is allowed and recorded; " +
    "what is lost is the join to its outcome, and it is lost permanently, because the " +
    "identity exists only at the moment of writing. No key was invented to cover the gap: " +
    "a plausible one reads as a measurement that was taken."
  );
}

/**
 * The cap could not take a position in the queue, so it did not hold.
 *
 * Said out loud for the reason `unkeyedLedgerNote` is said out loud: the
 * filing proceeds, and what proceeds is a filing nothing counted. A silent
 * version of this is a cap that switches itself off whenever one file cannot
 * be written, which is the shape `.claude/rules/config-access.md` calls
 * Silent Default Substitution.
 *
 * It allows rather than refusing because this is the WRITER failing, not the
 * state being unknown — `reserveAllowance` has the two apart, and the other
 * one refuses.
 */
export function unreservedAllowanceNote(cap: number): string {
  return (
    "[FindingArbiter] UNMEASURED allowance — this filing's intent row could NOT be appended to " +
    `${ledgerPath()}, so it took no position in this run's queue and the per-run cap of ` +
    `${cap} could not hold for it. The filing is REFUSED, not allowed: see ` +
    "`unreservedCapReason`. This note names the writer so an operator repairs the file rather " +
    "than the filing."
  );
}

/**
 * How long a title may be on a ledger row. **An atomicity bound, not a
 * cosmetic one.**
 *
 * The whole race fix rests on appends to one file being serialised, and that
 * holds for a write small enough to reach the filesystem as one. A row large
 * enough to be split can tear, and a torn row is a reservation that took no
 * position while its writer believes it did — the one failure this design
 * has no reading for. `readLedgerRows` already treats a torn final line as
 * expected and skips it, which is exactly the silent slot loss.
 *
 * The title is the one field on the row a FILER sets and nothing else
 * bounds: `--title` takes whatever the command line carries. So it is bounded
 * here, and `ledgerTitle` is the single binding — the lookup in
 * `priorRefusalFor` joins on this field, so a title bounded when written and
 * not when read would stop matching its own prior row.
 *
 * 200 is comfortably inside any plausible single-write limit with the rest of
 * the row, and about twice the longest title on the live ledger. Do not raise
 * it without saying what makes the larger write atomic.
 */
export const MAX_LEDGER_TITLE = 200;

/** A title bounded for the ledger. One binding — see `MAX_LEDGER_TITLE`. */
export function ledgerTitle(title: string): string {
  return title.length <= MAX_LEDGER_TITLE ? title : `${title.slice(0, MAX_LEDGER_TITLE)}…`;
}

/**
 * An override is a decision somebody made, so it leaves a trace.
 *
 * `prior` is the ledger row this filing is waiving when the body was
 * re-drafted and the collision no longer reproduces. Naming its timestamp
 * rather than describing it is the point: a reader can find the refusal.
 */
export function overrideNote(
  v: FilingAdjudication,
  overrideLabel: string,
  prior: FilingLedgerRow | null = null,
): string {
  if (v.refusal !== null) {
    return (
      `[FindingArbiter] Allowed by --label ${overrideLabel}, over a ${v.refusal} ` +
      `refusal: ${v.reason}. Recorded in ${ledgerPath()}.`
    );
  }
  return (
    `[FindingArbiter] Allowed by --label ${overrideLabel}, over the ${prior?.refusal} ` +
    `refusal of this same title at ${prior?.at}. This adjudication did not reproduce it — the ` +
    "body has changed since, and the body is an input to the symptom keys — so the override is " +
    `recorded against that row rather than this one. Recorded in ${ledgerPath()}.`
  );
}

/**
 * The `ship` block is present and will not resolve, so the allowance is the
 * strict one for a reason the config cannot account for.
 *
 * **Not a refusal, and not a weaker cap.** The number is already conservative
 * — `filingsPerRunFor` never falls back UPWARD — so nothing about the
 * adjudication changes. What was missing is the sentence: an agent in
 * direct-ship mode refused by *"the cap is 1"* had no way to tell a
 * harness-mode policy from a `config.json` that will not parse, and only one
 * of those is an operator's job. Round 5 of #1725.
 *
 * Takes the cap for the same reason the four refusals do: prose that states
 * an allowance it was not handed is the stale-copy class this file keeps
 * meeting, and with no default the compiler refuses a caller that forgets.
 */
/**
 * A clause in this command was judged against the RAISED ceiling.
 *
 * Round 2 of PR #1963's security review asked, at minimum, that the raise be
 * recorded where a reader can see which config declared the queue. It is the
 * `.claude/rules/config-access.md` rule applied to a control rather than a
 * feature: *never substitute a built-in default for config without recording
 * that you did so* — and a ceiling that doubles silently is the same defect
 * wearing the opposite sign.
 *
 * **Not a refusal, and it fires on the ADMITTED case.** That is the point: a
 * refusal is already loud, and a raise that let a filing through is the
 * event nobody would otherwise see. It names the label and the file, so the
 * reader can check both against the tree rather than taking the raise on
 * trust.
 */
export function queueCeilingNote(label: string, ceiling: number, runCap: number): string {
  return (
    `[FindingArbiter] This filing carries \`${label}\`, which \`board.queueLabel\` in ` +
    `\`.claude/rungate/config.json\` declares to be this project's work queue, so it was judged ` +
    `against a ceiling of ${ceiling} rather than this run's ${runCap}. It is still counted, still ` +
    `reserved and still finite — the queue route raises the number and exempts nothing. If that ` +
    `declaration is not what you expected, the config is the thing to read.`
  );
}

/**
 * The committed config could not be read at all, so the cap is strict and
 * nothing in the working tree can raise it (#1964, SC-2753).
 *
 * Its own note rather than `unreadableShipPolicyNote`, because that one says
 * the config "is present and could not be resolved" and names the file to
 * repair. Here nothing was read: the repair is a fetch, or a checkout that
 * has an `origin/main`, and an edit to the config file changes nothing.
 */
export function committedConfigUnmeasuredNote(cap: number, why: string): string {
  return (
    `[FindingArbiter] UNMEASURED — ${why}. The filing cap is read from committed config only ` +
    `(origin/main, never the working tree), so the per-run cap is the STRICT ${cap} and no ` +
    `work-queue label raises it. The filing is NOT blocked by this note. The repair is a ` +
    `\`git fetch\` in a checkout that has an \`origin\` remote; editing \`.claude/rungate/config.json\` ` +
    `changes nothing until it merges.`
  );
}

export function unreadableShipPolicyNote(cap: number, source: string = "`ship` block"): string {
  return (
    `[FindingArbiter] This project's ${source} is present and could not be resolved, so the ` +
    `per-run cap is the STRICT ${cap} rather than whatever the config meant. The filing is NOT ` +
    `blocked by this note and the number is deliberately the conservative one — a corrupt config ` +
    `must never be a route to a larger allowance. But if you expected direct-ship mode's raised ` +
    `cap and were refused, this is why, and the repair is \`.claude/rungate/config.json\`, not a ` +
    `re-draft of your filing.`
  );
}

/**
 * This title was refused before and is being filed again without the label.
 *
 * **Not a refusal.** #1536 says in as many words not to make the gate
 * stricter: the defect is that a re-draft was *invisible*, not that it got
 * through. So this is the visibility, and the filing proceeds.
 */
export function refiledNote(title: string, prior: FilingLedgerRow, overrideLabel: string | null): string {
  return (
    `[FindingArbiter] This title was refused at ${prior.at} (${prior.refusal}` +
    `${prior.duplicateOf.length > 0 ? `, against ${prior.duplicateOf.map(d => `#${d}`).join(", ")}` : ""}) ` +
    "and this adjudication does not reproduce it, because the body has changed and the body is " +
    `an input to the symptom keys. The filing is ALLOWED and nothing is blocked. ` +
    (overrideLabel === null
      ? "This project configures no filing-override label, so there is no override to declare; if the "
      : `If you meant to override that refusal, say so with --label ${overrideLabel} so it is counted; if the `) +
    `re-draft genuinely describes a different finding, this note is the only record that the two ` +
    `share a title. Title: ${title}`
  );
}

/**
 * The prior-refusal lookup could not be performed, which is not the same as
 * finding nothing.
 *
 * Same split as `unmeasuredNote` and for the same reason: an override
 * attributed to no refusal and an override whose refusal could not be looked
 * up are different states, and only one of them is a reading.
 */
export function unreadableLedgerNote(): string {
  return (
    `[FindingArbiter] UNMEASURED prior refusals — ${ledgerPath()} exists and could not be read, ` +
    "so this command's rows carry `refiledAfter: null` meaning *not looked up* rather than *none " +
    "found*. The same read is the cap's state, so the filing is also refused `UNMEASURED_CAP` " +
    "rather than allowed: an unreadable ledger is not an empty one, and an allowance that cannot " +
    "be counted is not an allowance that is free."
  );
}
