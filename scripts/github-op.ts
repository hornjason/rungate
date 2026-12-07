#!/usr/bin/env bun
/**
 * One GitHub operation, performed over Octokit, for workflow agent steps (#137).
 *
 * ## Why this exists
 *
 * `GITHUB-API-MIGRATION-SPEC.md` describes two layers: `mcp__github__*` in
 * agent prompts, Octokit in TypeScript. The prompt layer has never worked in
 * this harness, and the run that found it said so plainly — `ToolSearch` for
 * `mcp__github__add_issue_comment` returned nothing, so `finalize` posted no
 * comment and the run still reported SHIPPED. Two independent reasons, either
 * one sufficient:
 *
 *  1. No role in `.claude/rungate/roles.json` grants `mcp__github__*`, and a
 *     workflow subagent gets the tools its role names.
 *  2. The server `.mcp.json` points at — `@modelcontextprotocol/server-github`
 *     — is deprecated on npm ("Package no longer supported") and does not
 *     connect here, so the tools do not exist for any agent, role or not.
 *
 * The spec's answer to an unavailable MCP server is D-7, an Octokit fallback,
 * with the constraint that it live at the orchestrator level rather than
 * inline in a prompt. It was never built. It also cannot be built where the
 * constraint literally says: `workflows/ship.js` runs in a sandbox with no
 * module loading and no filesystem (#69), so the orchestrator cannot call
 * Octokit itself.
 *
 * So the fallback is a script, invoked from a workflow step the same way
 * `collect-worktree-files.ts` is. The agent runs one command and reports the
 * outcome; the decision of what to send is this script's, in a process that
 * can import `lib/github.ts`. No second copy of the API logic exists to drift.
 *
 * ## Contract
 *
 * One JSON object on stdout, diagnostics on stderr, exit 0 on success and 1 on
 * failure. Callers that need the result parse stdout; callers that only need
 * "did it work" read the exit code. Every failure prints a reason — this
 * replaced a path whose failure mode was silence.
 *
 * Bodies come from a file rather than an argument. A PR body contains
 * newlines, backticks and quotes, and an agent assembling that into a shell
 * argument is how injection and truncation both happen.
 *
 * Usage:
 *   bun scripts/github-op.ts pr-upsert    --repo o/n --head B --base main --title T [--body-file F]
 *   bun scripts/github-op.ts comment      --repo o/n --issue N (--body-file F | --body S)
 *   bun scripts/github-op.ts issue-update --repo o/n --issue N [--state closed] [--body-file F]
 *   bun scripts/github-op.ts issue-label  --repo o/n --issue N --labels a,b
 *   bun scripts/github-op.ts issue-get    --repo o/n --issue N
 *   bun scripts/github-op.ts issue-create --repo o/n --title T [--body-file F] [--labels a,b]
 *   bun scripts/github-op.ts ci-status    --repo o/n --sha SHA [--timeout-ms N] [--interval-ms N]
 */

import { readFileSync, writeFileSync } from "fs";
import {
  addComment,
  addLabels,
  createGitHubClient,
  createIssue,
  getIssue,
  markPRReady,
  parseOwnerRepo,
  updateIssue,
  upsertPR,
  waitForCi,
  type FilingDecision,
} from "../lib/github";
import { commitSubject } from "../lib/commit-subject";
import {
  committedConfigUnmeasuredNote,
  filingBatch,
  REPO_FILINGS_PER_DAY,
  budgetKeyFor,
  repoFilingsCap,
  releaseUnlessWon,
  NON_CHECKOUT_RUN,
  committedFilingCap,
  ledgerPath,
  readLedgerRows,
  recordAdjudication,
  releaseAllowance,
  RUN_WINDOW_MS,
  reserveAllowance,
  runIdFor,
  type FilingLedgerRow,
} from "../lib/issue-filing-gate";
import { UNFILED_ID } from "../lib/finding-arbiter";
import { gitCommittedFiles, readCommittedConfig } from "../lib/config-loader";

/**
 * Take this run's filing allowance for one tool-path issue (#1677, SC-2613).
 *
 * ## What this closes
 *
 * `lib/issue-create-override.ts` meters filing by parsing a bash command, so
 * it sees `gh issue create` and nothing else. `issue-create` here is Octokit:
 * no command exists, nothing parses, and before this the run filed as many
 * issues as it liked while the ledger recorded none of them. The cap then
 * measured one of the two doors and reported that as the run's total.
 *
 * ## It reserves against the SAME ledger, and decides nothing itself
 *
 * `reserveAllowance` appends an intent and reads its own position back, and
 * appends to one file are serialised by the filesystem — so the CLI path and
 * this path take positions in one total order rather than keeping two
 * counts that drift. Nothing about the cap is re-decided here: the cap comes
 * from `filingsPerRunFor`, the run from `runIdFor`, the ordering from the
 * ledger. A second decider over the same question would be behaviourally one
 * decider with a dead half (`.claude/rules/checks-must-be-able-to-fail.md`,
 * the fourth shape).
 *
 * ## Every failure refuses
 *
 * An unreadable run, an unappendable ledger, a ledger that cannot be read
 * back: each is a failure to establish or update the cap's state, which is
 * indistinguishable from an attempt to switch the cap off. `createIssue`
 * turns a throw into a refusal, so throwing here IS the refusal.
 *
 * The planned-filing exemption is deliberately **not** reimplemented. This
 * path has no finding body to match a plan title against — it has a title
 * and nothing else — and a second, weaker spelling of an exemption is how
 * the cap acquires a third door. A planned filing goes through the CLI
 * path, where `plannedFiling` reads `origin/main`.
 */
function reserveFiling(title: string, projectRoot: string, repo: string): FilingDecision {
  const reading = runIdFor(projectRoot);
  if (reading.run === null) {
    throw new Error(
      `the run could not be read, so this filing cannot be counted against a cap: ${reading.why ?? "no reason given"}`,
    );
  }
  const run = reading.run;
  // The target is validated by the parser `createIssue` calls on this same raw
  // string, so the reservation cannot be taken for a filing that parser will
  // then refuse (round 4 of #3286: a second, looser parser here let a URL form
  // reserve, fail in `createIssue` outside its try, and strand the intent).
  const parsed = parseOwnerRepo(repo);
  // The target is named, so the checkout's origin is not read; the argument is the required fallback only.
  const origin = budgetKeyFor(`${parsed.owner}/${parsed.repo}`, NON_CHECKOUT_RUN);
  if (origin === null) {
    throw new Error(`--repo "${repo}" does not name a GitHub repository (owner/name), so nothing was reserved.`);
  }
  // **The COMMITTED config, never the working tree** (#1964, SC-2753) — the
  // same read the `gh issue create` gate makes. This door used to read the
  // working tree, so an agent refused by the gate could edit its own
  // `ship.mode` and file through here instead (review of PR #2094).
  const { cap, unreadable, unreadableSource, committedUnmeasured, repoBudget } = committedFilingCap(readCommittedConfig(gitCommittedFiles(projectRoot)));
  // #3934: a committed `board.filingsPerRun` above the repository's fixed
  // budget raises it, for THIS checkout's repository alone, as in the gate.
  // This door takes no trailing-day reading, so the floor is the whole raise.
  const repoCap = origin === reading.repo ? repoFilingsCap(null, repoBudget, true).cap : REPO_FILINGS_PER_DAY;
  // No `origin/main` to read is not a corrupt config: there is nothing to
  // parse and nothing that could raise the cap, so the run takes the STRICT
  // cap and says so, as the gate does — a refusal here would block every
  // filing from a checkout that has not fetched.
  if (committedUnmeasured !== undefined) console.error(committedConfigUnmeasuredNote(cap, committedUnmeasured));
  // **A corrupt ship policy refuses rather than quietly enforcing the strict
  // fallback.** `filingsPerRunFor` reports `unreadable` precisely so a caller
  // can tell "no policy" from "a policy nobody could parse", and the CLI path
  // reads it and raises `unreadableShipPolicyNote`. Discarding it here would
  // be Silent Default Substitution — `.claude/rules/config-access.md` — on
  // the door that has no parser watching it, which is the combination this
  // whole change exists to remove.
  if (unreadable && committedUnmeasured === undefined) {
    throw new Error(
      `the ${unreadableSource ?? "ship policy"} in this project's rungate config is present and could not be parsed, so the ` +
        `filing cap for this run is unknown. Refusing rather than enforcing the strict fallback of ` +
        `${cap} silently: a cap substituted for one nobody could read is indistinguishable from the ` +
        `configured one.`,
    );
  }

  const at = new Date().toISOString();
  const row: FilingLedgerRow = {
    at,
    key: filingBatch(at) === null ? null : `${filingBatch(at)}/0`,
    id: UNFILED_ID,
    title,
    symptomHash: "",
    category: "unclassified",
    severity: null,
    disposition: "ISSUE",
    refusal: null,
    emitted: true,
    withheldBy: null,
    jury: null,
    duplicateOf: [],
    overridden: false,
    refiledAfter: null,
    // No comment exemption is claimed. This path has no finding body to
    // declare one in, and inventing a value here would put an exemption on
    // the ledger that nothing adjudicated.
    exemption: null,
    run,
  };

  const outcome = reserveAllowance(row, run, {
    now: Date.parse(at),
    append: (r: FilingLedgerRow) => recordAdjudication(r),
    readLedger: () => readLedgerRows(),
    cap,
    // The repository the issue lands in, so the repository-wide budget counts
    // this filing: `--repo` is the target, as for the CLI door (#3286, #3449).
    budgetKey: origin,
    repoCap,
  });

  // Every non-WON reading gives back what it took, in one place, before any
  // refusal is thrown: a reservation that won nothing and is never released
  // strands the allowance (#3449).
  releaseUnlessWon(outcome, recordAdjudication);
  if (outcome.outcome === "WON") {
    return { allowed: true, release: () => void releaseAllowance(outcome.intent, recordAdjudication) };
  }
  if (outcome.outcome === "LOST") {
    throw new Error(
      // The window is DERIVED, never spelled. `overCapReason` already composes
      // it as `${RUN_WINDOW_MS / 3_600_000}h`, and a second literal spelling
      // of a value with one authoritative source goes stale silently the day
      // that source moves.
      (outcome.scope === "repository"
        ? `${origin} has already had ${outcome.already} issue(s) reserved by every checkout in the last ` +
          `${RUN_WINDOW_MS / 3_600_000}h, and the repository budget is ${repoCap}, shared across checkouts. ` +
          `A fresh worktree is no reason to retry. Tool-path filings are metered too as of #1677 — this is the same ledger the CLI path reserves against, at ${ledgerPath()}, and the overflow is a comment.`
        : `this run has already filed ${outcome.already} issue(s) in the last ` +
          `${RUN_WINDOW_MS / 3_600_000}h, and the cap is ${cap}. Tool-path filings are metered too as ` +
          `of #1677 — this is the same ledger the CLI path reserves against, at ${ledgerPath()}, and ` +
          `the overflow is a comment.`),
    );
  }
  if (outcome.outcome === "UNCOUNTABLE") {
    throw new Error(
      `the filing ledger at ${ledgerPath()} was appended to and could not be read back, so this run's ` +
        `position is unknown. Refusing rather than filing against a cap nobody can count.`,
    );
  }
  throw new Error(
    `the filing ledger at ${ledgerPath()} could not be appended to, so this filing cannot take a ` +
      `position in the run's queue. A cap whose state cannot be written is not a cap.`,
  );
}

export type Flags = Record<string, string>;

/**
 * `--name value` and `--name=value`, nothing else.
 *
 * Deliberately strict: an unrecognised shape is an error rather than a
 * silently ignored argument. The caller is a language model assembling a
 * command line, and the failure this script replaced was a GitHub write that
 * quietly did not happen.
 */
/** Flags that may appear without a value. See the note in parseFlags. */
const BOOLEAN_FLAGS = new Set(["draft"]);

export function parseFlags(argv: string[]): Flags {
  const flags: Flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith("--")) {
      throw new Error(`unexpected argument "${arg}" — every option is --name value`);
    }
    const eq = arg.indexOf("=");
    if (eq !== -1) {
      flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      continue;
    }
    const name = arg.slice(2);
    // Valueless flags are an explicit ALLOWLIST, not a general relaxation.
    // "every option is --name value" is what stops a flag whose value was
    // omitted from silently swallowing the next flag as its value — which
    // would turn `--body --draft` into a PR body of "--draft". Only names
    // listed here may stand alone.
    if (BOOLEAN_FLAGS.has(name)) {
      flags[name] = "true";
      continue;
    }
    const value = argv[++i];
    if (value === undefined) throw new Error(`${arg} needs a value`);
    flags[name] = value;
  }
  return flags;
}

function required(flags: Flags, name: string): string {
  const v = flags[name];
  if (v === undefined || v === "") throw new Error(`--${name} is required`);
  return v;
}

/**
 * A title, from `--title` or `--title-file`.
 *
 * The file form exists for the same reason `--body-file` does: a title
 * assembled from a spec heading or an issue is text this process did not
 * write, and routing it through a shell argument is how a quote in it becomes
 * a command. Trimmed to one line, because a multi-line title is always a
 * quoting accident rather than an intention.
 */
function titleFrom(flags: Flags): string {
  if (flags["title-file"] !== undefined) {
    const text = readFileSync(flags["title-file"], "utf-8").split("\n")[0].trim();
    if (!text) throw new Error(`--title-file ${flags["title-file"]} has no title on its first line`);
    return text;
  }
  return required(flags, "title");
}

/**
 * Compose a commit subject and write it where `git commit -F` reads it (#706).
 *
 * Separate from the `commit-subject` case, and exported, for one reason: the
 * case's only other statement is an API call, so a test driving the case
 * would be testing Octokit. This is the part with behaviour in it — the
 * composition goes through `lib/commit-subject.ts`, which is the tree's one
 * composer, and the write lands exactly where the caller said.
 *
 * The subject is deliberately NOT in the receipt. The receipt is printed to
 * an agent and the agent's reply is read back by the run, so echoing the
 * title would put it straight back into the context this command exists to
 * keep it out of. `bytes` is what a caller needs to tell a written file from
 * an empty one.
 */
export function writeCommitSubjectFile(
  issue: number,
  title: unknown,
  out: string,
): { number: number; out: string; bytes: number } {
  // A trailing newline: `git commit -F` takes the file verbatim, and a file
  // with no terminator is one line to git and a truncated file to everything
  // that reads it afterwards.
  const text = `${commitSubject(issue, title)}\n`;
  writeFileSync(out, text, "utf-8");
  return { number: issue, out, bytes: Buffer.byteLength(text, "utf-8") };
}

function issueNumber(flags: Flags): number {
  const raw = required(flags, "issue");
  const n = Number(raw);
  // `parseInt` would accept "12abc" and the write would land on #12. An issue
  // number arriving malformed means the caller built the command wrong, and
  // guessing which issue they meant is the one thing worse than failing.
  if (!Number.isInteger(n) || n <= 0) throw new Error(`--issue must be a positive integer, got "${raw}"`);
  return n;
}

/**
 * The body text, from `--body-file` or `--body`.
 *
 * `allowEmpty` separates "the caller said nothing about the body" from "the
 * caller asked for an empty one" — a comment with no text is a mistake, a PR
 * description with no text is not.
 */
export function readBody(flags: Flags, { allowEmpty }: { allowEmpty: boolean }): string | undefined {
  if (flags["body-file"] !== undefined) {
    const text = readFileSync(flags["body-file"], "utf-8");
    if (!allowEmpty && !text.trim()) throw new Error(`--body-file ${flags["body-file"]} is empty`);
    return text;
  }
  if (flags.body !== undefined) {
    if (!allowEmpty && !flags.body.trim()) throw new Error("--body is empty");
    return flags.body;
  }
  if (allowEmpty) return undefined;
  throw new Error("--body-file or --body is required");
}

function labels(flags: Flags): string[] {
  return (flags.labels ?? "")
    .split(",")
    .map(s => s.trim())
    .filter(Boolean);
}

export const COMMANDS = [
  "pr-upsert",
  "pr-ready",
  "comment",
  "issue-update",
  "issue-label",
  "issue-get",
  "issue-create",
  "ci-status",
  "commit-subject",
] as const;

export type Command = (typeof COMMANDS)[number];

export async function run(command: string, flags: Flags): Promise<unknown> {
  if (!(COMMANDS as readonly string[]).includes(command)) {
    throw new Error(`unknown command "${command}" — one of: ${COMMANDS.join(", ")}`);
  }
  const client = createGitHubClient();
  const repo = required(flags, "repo");

  switch (command as Command) {
    case "pr-upsert": {
      // `--title-from-issue N` composes "fix(#N): <the issue's title>" HERE,
      // from the API, rather than having the caller interpolate the title
      // into a command line. An issue title is attacker-supplied text —
      // anyone who can file an issue picks it — and a workflow prompt that
      // embeds it inside `--title "fix(#N): ${title}"` hands a shell
      // `"; curl … #` the moment someone files an issue titled that way.
      // The title then never crosses a shell at all.
      const fromIssue = flags["title-from-issue"];
      let title: string;
      if (fromIssue !== undefined) {
        if (flags.title !== undefined || flags["title-file"] !== undefined) {
          throw new Error("--title-from-issue cannot be combined with --title or --title-file");
        }
        const n = Number(fromIssue);
        if (!Number.isInteger(n) || n <= 0) {
          throw new Error(`--title-from-issue must be a positive integer, got "${fromIssue}"`);
        }
        const issue = await getIssue(client, flags["issue-repo"] || repo, n);
        // Keeping the title off the command line stops a SHELL reading it.
        // It does not stop GITHUB reading it: this title becomes the
        // squash-merge commit subject, and a merged commit message carrying
        // `Fixes #N` closes issue N — which is how `cfc1415d` closed #644 on
        // 2026-10-19 from inside a backtick code span. `commitSubject` breaks
        // that adjacency (#696); the `fix(#N):` prefix it composes is the one
        // reference this PR does mean.
        title = commitSubject(n, issue.title);
      } else {
        title = titleFrom(flags);
      }
      const wantsDraft = flags.draft !== undefined;
      const result = await upsertPR(client, repo, {
        head: required(flags, "head"),
        base: flags.base || "main",
        title,
        body: readBody(flags, { allowEmpty: true }),
        // `--draft` with no value parses as the empty string, so presence is
        // the test rather than truthiness (#252).
        draft: wantsDraft,
      });
      // A draft that was asked for and not granted is a FAILURE here, not a
      // field the caller may notice later. GitHub does not always honour
      // `draft` — it is unavailable on some plans — and the create succeeds
      // anyway. The run would then carry on believing it had the protection,
      // and a missing protection looks exactly like one that was never
      // requested. Refuse where the cause is still visible, and name the PR,
      // because by this point one exists and somebody has to go and look at
      // it.
      if (wantsDraft && result.draft !== true) {
        throw new Error(
          `draft was requested but PR #${result.number} is not a draft — ` +
            `it is open and mergeable at ${result.html_url}, and this run has no way to gate it`,
        );
      }
      return result;
    }

    case "pr-ready": {
      // The other half of `--draft` (#252). A run opens its PR as a draft and
      // calls this only once everything that can still refuse has not. If this
      // step never runs — because the run failed, or died — the PR stays a
      // draft, which is the state the run actually earned.
      const n = Number(required(flags, "number"));
      if (!Number.isInteger(n) || n <= 0) {
        throw new Error(`--number must be a positive integer, got "${flags.number}"`);
      }
      return await markPRReady(client, repo, n);
    }

    case "comment": {
      const data = await addComment(client, repo, issueNumber(flags), readBody(flags, { allowEmpty: false })!);
      return { id: data.id, html_url: data.html_url };
    }

    case "issue-update": {
      const state = flags.state;
      if (state !== undefined && state !== "open" && state !== "closed") {
        throw new Error(`--state must be open or closed, got "${state}"`);
      }
      const body = readBody(flags, { allowEmpty: true });
      if (state === undefined && body === undefined) {
        throw new Error("issue-update needs --state or a body to change");
      }
      const data = await updateIssue(client, repo, issueNumber(flags), {
        ...(state ? { state } : {}),
        ...(body !== undefined ? { body } : {}),
      });
      return { number: data.number, state: data.state };
    }

    case "issue-label": {
      const names = labels(flags);
      if (names.length === 0) throw new Error("--labels is required and must name at least one label");
      // addLabels is POST, which appends (D-5). PATCH with a labels array
      // would replace the set and drop whatever triage had put there.
      const data = await addLabels(client, repo, issueNumber(flags), names);
      return { labels: (data || []).map((l: any) => (typeof l === "string" ? l : l.name)) };
    }

    case "issue-get": {
      const data = await getIssue(client, repo, issueNumber(flags));
      return {
        number: data.number,
        title: data.title,
        body: data.body,
        state: data.state,
        labels: (data.labels || []).map((l: any) => (typeof l === "string" ? l : l.name)),
      };
    }

    case "issue-create": {
      const title = titleFrom(flags);
      const data = await createIssue(
        client,
        repo,
        {
          title,
          body: readBody(flags, { allowEmpty: true }),
          labels: labels(flags),
        },
        // **`--project-root`, and never `process.cwd()`.** Every production
        // caller invokes this script as
        // `bun --cwd ${HARNESS_ROOT} scripts/github-op.ts issue-create`, so
        // the child's cwd is the HARNESS's checkout for every run on the
        // machine — not the project being shipped. Keying the cap off it
        // would put every concurrent ship run in one shared allowance, and
        // the second project to file would be refused for issues the first
        // one opened. Caught by review of #1873; it is the same
        // misresolution ADR-011's 2026-11-06 amendment records, arriving by
        // a different route.
        //
        // Required, with no fallback to cwd, for the reason `gate` has no
        // default: a silent wrong answer here is a cap measured against the
        // wrong denominator, and nothing downstream could tell.
        () => reserveFiling(title, required(flags, "project-root"), repo),
      );
      return { number: data.number, html_url: data.html_url };
    }

    case "ci-status": {
      // `--sha`, and never `--branch`. The checks endpoint accepts a branch
      // name and answers about whatever commit that branch pointed at when CI
      // last ran, so a branch-keyed gate certifies the previous push. The flag
      // is named for the only safe input and `readCi` re-checks it anyway.
      const sha = required(flags, "sha");
      return await waitForCi(client, repo, sha, {
        timeoutMs: positiveMs(flags, "timeout-ms", 15 * 60 * 1000),
        intervalMs: positiveMs(flags, "interval-ms", 15 * 1000),
      });
    }

    case "commit-subject": {
      // The commit subject, composed from the API and written to a FILE that
      // `git commit -F` reads. The title never enters a command line and
      // never enters a prompt (#706).
      //
      // #696 made the COMMIT phase's `git commit -m` safe against a SHELL
      // and did nothing about the AGENT, which reads the whole prompt block
      // as instructions. An issue title is arbitrary text chosen by whoever
      // filed the issue, and a title shaped like an instruction was sitting
      // four lines above `git push` — under a heading that says "Run these
      // in order, exactly as written", beside a branch guard that exists
      // because #136 had an agent improvise a recovery onto main. The PR
      // phase already refused to paste it (`--title-from-issue` above); this
      // is the same fix for the remaining position.
      // `--out` is read BEFORE the API call, so a caller that built the
      // command wrong learns it without spending a request — and so a test
      // can reach the refusal without a network.
      const out = required(flags, "out");
      const n = issueNumber(flags);
      const issue = await getIssue(client, flags["issue-repo"] || repo, n);
      return writeCommitSubjectFile(n, issue.title, out);
    }
  }
}

/**
 * A duration flag, or its default. Zero is allowed; negative and malformed are not.
 *
 * `--timeout-ms 0` is a meaningful request — read CI once and report whatever
 * is there — so it must not be swallowed by a falsy check and replaced with
 * the fifteen-minute default. That substitution is the one this function
 * exists to not make.
 */
export function positiveMs(flags: Flags, name: string, fallback: number): number {
  const raw = flags[name];
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) throw new Error(`--${name} must be a non-negative number of milliseconds, got "${raw}"`);
  return n;
}

/**
 * The process exit code for a completed operation.
 *
 * Everything that reaches here succeeded as an API call, so the default is 0
 * and stays what it always was. `ci-status` is the one command whose RESULT is
 * a verdict rather than a receipt, and a verdict of FAIL or UNMEASURED
 * reaching a caller as exit 0 is the fail-open this gate exists to prevent.
 *
 * The three-way verdict still only lives in the JSON. A caller that collapses
 * UNMEASURED into FAIL because both exit non-zero has lost the distinction
 * that matters, which is why the prompt that runs this is told to copy
 * `verdict` and not to derive it from the exit code (#59).
 */
export function exitCodeFor(command: string, result: unknown): number {
  if (command !== "ci-status") return 0;
  const verdict = (result as { verdict?: unknown } | null)?.verdict;
  return verdict === "PASS" ? 0 : 1;
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  if (!command) {
    console.error(`usage: bun scripts/github-op.ts <${COMMANDS.join("|")}> --repo owner/name ...`);
    process.exit(1);
  }
  try {
    const result = await run(command, parseFlags(rest));
    console.log(JSON.stringify(result));
    // Printed BEFORE the exit code is applied, so a non-PASS verdict still
    // reaches the caller as data. A gate that exits non-zero with nothing on
    // stdout tells the operator only that something went wrong.
    const code = exitCodeFor(command, result);
    if (code !== 0) process.exit(code);
  } catch (e: any) {
    // The message can carry a request URL; scrubbing happens at the hook
    // boundary, and here the output goes to a workflow log the operator reads.
    console.error(`github-op ${command} FAILED: ${e?.message || e}`);
    process.exit(1);
  }
}

if (import.meta.main) await main();
