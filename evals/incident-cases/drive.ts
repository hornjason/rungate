#!/usr/bin/env bun
/**
 * evals/incident-cases/drive.ts: put each confirmed incident case in front of
 * the reviewer under test, and write what it found where `score.ts` reads it
 * (#1659).
 *
 *   bun evals/incident-cases/drive.ts --project . --repo <owner/name> --tag <run> \
 *       --reviewer <id> --findings <dir> [--reviewer-ref HEAD] \
 *       [--default-ref origin/main] [--unchanged-from <ref>] \
 *       [--deadline-minutes 60] [--poll-seconds 30]
 *   bun evals/incident-cases/drive.ts --project . --repo <owner/name> --tag <run> --sweep-only
 *
 * ## The route (Jason's choice on #1659, 2026-12-01)
 *
 * The deployed reviewer only runs as the `ai-review` job on a pull request,
 * so each case gets one: a draft pull request between two branches this
 * script pushes with rungate-bot's token (`RUNGATE_BOT_TOKEN`, which needs
 * the `repo` and `workflow` scopes: the base rewrites a workflow file). A pull
 * request opened with `GITHUB_TOKEN` starts no workflow.
 *
 * - **base** is where the causing pull request forked: the merge-base of its
 *   own head and the base it was opened against. The reviewer under test's
 *   `.github/workflows/ai-review.yml` and `REVIEW.md` are written over it. The
 *   job runs its workflow from the merge ref and reads `REVIEW.md` from the
 *   base. Everything else it runs comes from the release that workflow pins,
 *   so nothing else needs to match.
 * - **head** is the causing pull request's own head (`refs/pull/<n>/head`),
 *   with the same overlay, committed on top of base. Its diff is the diff
 *   GitHub showed and the reviewer read, however the pull request merged.
 *
 * The reviewer reads the pull request's title and body as its intent, so the
 * measurement carries the causing pull request's own. `@` mentions, `#`
 * references and links to github.com are defanged with a zero-width space,
 * so a daily run notifies nobody and cross-references no issue. Branches are
 * `measurement/<tag>-c<index>-{base,head}`.
 *
 * Both trees drop `evals/incident-cases/`, which names the case, and
 * `.github/workflows/reviewer-eval.yml`, so a measurement can never open
 * measurements of its own. An incident whose diff touched any of those paths,
 * renames included, cannot be replayed under another reviewer without
 * changing what the reviewer reads, so it reads UNMEASURED.
 *
 * Once the job has finished, round 1 is captured from the ledger comment
 * (`evals/ai-review-control/capture.ts`). It is written to
 * `<findings>/<causedBy>.json` with the reviewer id, plus the changed files
 * and line counts the gate demotes by, recomputed from the two trees by the
 * gate's own rules.
 *
 * ## What it will not measure, and says so
 *
 * - **A changed `ai-review.yml`.** claude-code-action declines a run whose
 *   workflow file differs from the default branch's copy
 *   (`lib/ai-review-unmeasured.ts`). So when `--default-ref`'s copy differs,
 *   nothing is opened: a prompt, tools or model change can only be scored by
 *   the daily run after it merges.
 * - **An unchanged reviewer.** With `--unchanged-from` (the pull request's
 *   base), nothing is opened when both overlaid files match it. The run would
 *   pay to score the base's reviewer again.
 *
 * ## Every failure is a named case, and nothing is left open
 *
 * These read UNMEASURED: an unreadable or unmerged cause, a head that cannot
 * be fetched, a head or base missing from the clone, an unreplayable diff, a
 * review unfinished at the deadline, an unreadable ledger, a round that
 * cannot be captured, and three forge errors in a row on one call for one
 * measurement. None of them gets a payload, so
 * `score.ts` names each one. With no token, nothing is opened, and a warning
 * annotation names the secret. Every pull request the run opened is closed
 * and every branch it pushed is deleted, however the run ends.
 * `--sweep-only` does the same from the tag alone, for a cancelled job.
 *
 * What it costs per confirmed case per run: three reviewer passes, the CI
 * suite and the other `pull_request` workflows the historical tree carries,
 * and a card `board-intake` adds to the project board.
 */
import { spawnSync } from "child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join, resolve } from "path";

import { AI_REVIEW_LEDGER_READ, readLedger, selectLedgerComment, type LedgerCandidate } from "../../lib/ai-review-rounds";
import { readIncidentCases, type IncidentCase } from "../../lib/incident-cases";
import { escapeAnnotation } from "../../lib/scaffold/ai-review-findings";
import { captureRoundPayload } from "../ai-review-control/capture";

/** Bad arguments, an unreadable ref, or a refused case set. The one non-zero exit. */
export const DRIVE_REFUSAL_EXIT = 2;

/** The secret holding rungate-bot's token, read from the environment. */
export const TOKEN_ENV = "RUNGATE_BOT_TOKEN";

/** What the reviewer under test is, written over both trees. */
export const OVERLAY_PATHS = [".github/workflows/ai-review.yml", "REVIEW.md"] as const;

/** The overlay file claude-code-action holds to the default branch's copy. */
export const GATE_WORKFLOW_PATH = OVERLAY_PATHS[0];

/** Dropped from both trees: the answer key, and the eval itself. */
export const DROPPED_PATHS = ["evals/incident-cases/", ".github/workflows/reviewer-eval.yml"] as const;

/** Every measurement branch starts with this; the workflow never evaluates one. */
export const BRANCH_PREFIX = "measurement/";

/** The check run the `ai-review` job reports. */
export const REVIEW_CHECK = "ai-review";

/** Consecutive forge errors on one measurement before it is given up. */
export const FORGE_ERRORS_TOLERATED = 3;

const IDENTITY = {
  GIT_AUTHOR_NAME: "rungate-bot",
  GIT_AUTHOR_EMAIL: "rungate-bot@users.noreply.github.com",
  GIT_COMMITTER_NAME: "rungate-bot",
  GIT_COMMITTER_EMAIL: "rungate-bot@users.noreply.github.com",
};

/**
 * A file's line count as the gate's changed-files step takes it: an
 * unterminated last line counts, a lone `\r` is a break and `\r\n` is one.
 * `test/incident-drive.test.ts` holds this to awk running the step's program.
 */
export function countLines(text: string): number {
  if (text === "") return 0;
  const records = text.split("\n");
  if (records[records.length - 1] === "") records.pop();
  let n = 0;
  for (const r of records) n += 1 + (r.replace(/\r$/, "").match(/\r/g)?.length ?? 0);
  return n;
}

/**
 * Text that GitHub will not turn into a notification or a cross-reference:
 * a zero-width space after `@` and `#`, and inside `github.com/` links.
 */
export function defang(text: string): string {
  return text
    .replace(/@(?=[A-Za-z0-9_-])/g, "@\u200b")
    .replace(/#(?=\d)/g, "#\u200b")
    .replace(/github\.com\//gi, m => `${m.slice(0, 6)}\u200b${m.slice(6)}`);
}

// ── Staging ──────────────────────────────────────────────────────────────

function gitIn(root: string, args: string[], env: Record<string, string> = {}): { ok: boolean; out: string; err: string } {
  const r = spawnSync("git", ["-C", root, ...args], {
    encoding: "utf-8",
    maxBuffer: 512 * 1024 * 1024,
    env: { ...process.env, ...env },
  });
  return { ok: r.status === 0, out: r.stdout ?? "", err: (r.stderr ?? "").trim() };
}

/** A command's output, trimmed: for ids and lists, never for file content. */
function must(root: string, args: string[], env: Record<string, string> = {}): string {
  const r = gitIn(root, args, env);
  if (!r.ok) throw new Error(`git ${args.join(" ")} failed: ${r.err}`);
  return r.out.trim();
}

/** A blob's bytes as text, untrimmed: its leading and trailing lines count. */
function blobText(root: string, rev: string, path: string): string | null {
  const kind = gitIn(root, ["cat-file", "-t", `${rev}:${path}`]);
  if (!kind.ok || kind.out.trim() !== "blob") return null;
  const r = gitIn(root, ["cat-file", "blob", `${rev}:${path}`]);
  if (!r.ok) throw new Error(`git cat-file blob ${rev}:${path} failed: ${r.err}`);
  return r.out;
}

/** The blob id at `ref:path`, `null` when the path is absent; throws when git cannot read the ref. */
export function blobAt(root: string, ref: string, path: string): string | null {
  if (!gitIn(root, ["rev-parse", "--verify", "-q", `${ref}^{commit}`]).ok) throw new Error(`git cannot read ${ref}`);
  const r = gitIn(root, ["rev-parse", "--verify", "-q", `${ref}:${path}`]);
  return r.ok ? r.out.trim() : null;
}

const dropped = (p: string) => DROPPED_PATHS.some(d => (d.endsWith("/") ? p.startsWith(d) : p === d));

/** A path list, one per line, never trimmed: a path's own leading or trailing space is part of it. */
function paths(root: string, args: string[]): string[] {
  const r = gitIn(root, ["-c", "core.quotePath=false", ...args]);
  if (!r.ok) throw new Error(`git ${args.join(" ")} failed: ${r.err}`);
  return r.out.split("\n").filter(p => p !== "");
}

export interface StageInput {
  root: string;
  /**
   * The causing pull request's own head, and the base it was opened against.
   * The replay is its diff from the merge-base of the two, which is the diff
   * GitHub showed and the reviewer read, however the pull request merged: a
   * rebase merge's commit carries only its last commit.
   */
  headSha: string;
  baseSha: string;
  reviewerRef: string;
  tag: string;
  /** 1-based position among this run's cases. Names the branches instead of the case. */
  index: number;
  /** The causing pull request's title: the head commit's message, defanged. */
  subject: string;
}

export interface Staged {
  base: string;
  head: string;
  baseBranch: string;
  headBranch: string;
  changedFiles: string[];
  lineCounts: Record<string, number>;
}

/** Build the two measurement commits for one case, or say why it cannot be replayed. */
export function stageCase(input: StageInput): Staged | { why: string } {
  const { root, headSha, baseSha } = input;
  for (const [what, sha] of [["head", headSha], ["base", baseSha]] as const) {
    if (!gitIn(root, ["cat-file", "-e", `${sha}^{commit}`]).ok) {
      return { why: `the pull request's ${what} commit ${sha} is not in this clone's history (the checkout needs fetch-depth: 0)` };
    }
  }
  const fork = gitIn(root, ["merge-base", baseSha, headSha]);
  if (!fork.ok || fork.out.trim() === "") {
    return { why: `the pull request's head ${headSha} and base ${baseSha} share no history, so there is no diff to replay` };
  }
  const parent = fork.out.trim();
  // --no-renames: a rename out of a dropped or overlaid path is a change to it.
  const touched = paths(root, ["diff", "--no-renames", "--name-only", parent, headSha])
    .filter(p => dropped(p) || (OVERLAY_PATHS as readonly string[]).includes(p));
  if (touched.length > 0) {
    return {
      why:
        `the incident's diff touches ${touched.join(", ")}, which a measurement overwrites or drops, ` +
        `so it cannot be replayed under another reviewer without changing what the reviewer reads`,
    };
  }

  const overlay = OVERLAY_PATHS.map(p => ({ path: p, blob: blobAt(root, input.reviewerRef, p) }));
  const scratch = mkdtempSync(join(tmpdir(), "incident-stage-"));
  try {
    const treeOf = (rev: string): string => {
      const env = { GIT_INDEX_FILE: join(scratch, `index-${rev}`) };
      must(root, ["read-tree", rev], env);
      // -f: this index is scratch, so git's check that the path matches HEAD
      // or the working tree protects nothing and refuses any historical tree.
      for (const d of DROPPED_PATHS) must(root, ["rm", "-r", "-f", "-q", "--cached", "--ignore-unmatch", "--", d.replace(/\/$/, "")], env);
      for (const o of overlay) {
        if (o.blob === null) must(root, ["rm", "-f", "-q", "--cached", "--ignore-unmatch", "--", o.path], env);
        else must(root, ["update-index", "--add", "--cacheinfo", `100644,${o.blob},${o.path}`], env);
      }
      return must(root, ["write-tree"], env);
    };
    const label = `${input.tag}-c${input.index}`;
    const base = must(root, ["commit-tree", treeOf(parent), "-p", parent, "-m", "Base"], IDENTITY);
    const head = must(root, ["commit-tree", treeOf(headSha), "-p", base, "-m", defang(input.subject) || "Change"], IDENTITY);

    // The gate's own command, so the list is the one it would demote by.
    const changedFiles = paths(root, ["diff", "--name-only", base, head]);
    const lineCounts: Record<string, number> = {};
    for (const p of changedFiles) {
      const counts = [head, base].map(rev => blobText(root, rev, p)).filter((t): t is string => t !== null).map(countLines);
      if (counts.length > 0) lineCounts[p] = Math.max(...counts);
    }
    return {
      base,
      head,
      baseBranch: `${BRANCH_PREFIX}${label}-base`,
      headBranch: `${BRANCH_PREFIX}${label}-head`,
      changedFiles,
      lineCounts,
    };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

// ── The forge ────────────────────────────────────────────────────────────

export interface CausingPull {
  /** The pull request's own head commit, as GitHub keeps it at `refs/pull/<n>/head`. */
  headSha: string;
  /** The commit its base branch pointed at, which GitHub diffed the head against. */
  baseSha: string;
  title: string;
  body: string;
}

/** Everything the run asks of GitHub. Injected so a test never reaches it. */
export interface Forge {
  /** The causing pull request's head, base, title and body, or why it cannot be replayed. */
  causingPull(pr: number): Promise<CausingPull | { why: string }>;
  /** Make the pull request's head commit present in the clone: a merged branch is often deleted. */
  fetchHead(pr: number): Promise<void>;
  push(sha: string, branch: string): Promise<void>;
  openDraft(head: string, base: string, title: string, body: string): Promise<number>;
  reviewState(pr: number, headSha: string): Promise<"pending" | "done">;
  ledgerComments(pr: number): Promise<LedgerCandidate[]>;
  close(pr: number, comment: string): Promise<void>;
  deleteBranch(branch: string): Promise<void>;
  /** Open pull requests whose head is one of this tag's measurement branches. */
  openMeasurements(tag: string): Promise<{ pr: number; head: string; base: string }[]>;
  /** Branches on the remote starting with `prefix`. */
  branches(prefix: string): Promise<string[]>;
}

/**
 * GitHub through `gh`, authenticated as rungate-bot for every call and every
 * push. `ghBin` is the executable, injectable so a test can stand in for it.
 */
export function githubForge(root: string, repo: string, token: string, ghBin = "gh"): Forge {
  const env = { ...process.env, GH_TOKEN: token };
  const gh = (args: string[]): string => {
    const r = spawnSync(ghBin, args, { encoding: "utf-8", env, maxBuffer: 64 * 1024 * 1024 });
    if (r.status !== 0) throw new Error(`gh ${args.slice(0, 3).join(" ")} failed: ${(r.stderr ?? "").trim()}`);
    return r.stdout ?? "";
  };
  const lines = (out: string) => out.split("\n").filter(l => l.trim() !== "");
  const tagPrefix = (tag: string) => `${BRANCH_PREFIX}${tag}-`;
  return {
    async causingPull(pr) {
      const v = JSON.parse(gh(["api", `repos/${repo}/pulls/${pr}`, "--jq", "{merged_at, head: .head.sha, base: .base.sha, title, body}"]));
      if (!v.merged_at || typeof v.head !== "string" || typeof v.base !== "string") return { why: `#${pr} is not merged` };
      return { headSha: v.head, baseSha: v.base, title: String(v.title ?? ""), body: String(v.body ?? "") };
    },
    async fetchHead(pr) {
      const r = spawnSync(
        "git",
        ["-C", root, "-c", "credential.helper=", "-c", `credential.helper=!${ghBin} auth git-credential`,
          "fetch", "-q", `https://github.com/${repo}.git`, `+refs/pull/${pr}/head:refs/rungate/pull/${pr}`],
        { encoding: "utf-8", env },
      );
      if (r.status !== 0) throw new Error(`git fetch refs/pull/${pr}/head failed: ${(r.stderr ?? "").trim()}`);
    },
    async push(sha, branch) {
      // The checkout keeps no credential (persist-credentials: false), so the
      // only one git can use is gh's, which answers with GH_TOKEN.
      const r = spawnSync(
        "git",
        ["-C", root, "-c", "credential.helper=", "-c", `credential.helper=!${ghBin} auth git-credential`,
          "push", "-q", `https://github.com/${repo}.git`, `${sha}:refs/heads/${branch}`],
        { encoding: "utf-8", env },
      );
      if (r.status !== 0) throw new Error(`git push ${branch} failed: ${(r.stderr ?? "").trim()}`);
    },
    async openDraft(head, base, title, body) {
      return Number(
        gh(["api", `repos/${repo}/pulls`, "-f", `title=${title}`, "-f", `head=${head}`, "-f", `base=${base}`,
          "-f", `body=${body}`, "-F", "draft=true", "--jq", ".number"]).trim(),
      );
    },
    async reviewState(_pr, headSha) {
      const states = JSON.parse(
        gh(["api", `repos/${repo}/commits/${headSha}/check-runs?check_name=${REVIEW_CHECK}&per_page=100`,
          "--jq", "[.check_runs[].status]"]),
      ) as string[];
      // No check run yet is a review that has not started, never one that finished.
      return states.length > 0 && states.every(s => s === "completed") ? "done" : "pending";
    },
    async ledgerComments(pr) {
      return lines(
        gh(["api", "--paginate", `repos/${repo}/issues/${pr}/comments?per_page=100`,
          "--jq", ".[] | {id, body, login: .user.login, type: .user.type} | @json"]),
      ).map(l => JSON.parse(l) as LedgerCandidate);
    },
    async close(pr, comment) {
      // Closed first: the note is a courtesy, and a failed POST must not
      // leave the measurement open.
      gh(["api", "-X", "PATCH", `repos/${repo}/pulls/${pr}`, "-f", "state=closed"]);
      gh(["api", `repos/${repo}/issues/${pr}/comments`, "-f", `body=${comment}`]);
    },
    async deleteBranch(branch) {
      gh(["api", "-X", "DELETE", `repos/${repo}/git/refs/heads/${branch}`]);
    },
    async openMeasurements(tag) {
      return lines(
        gh(["api", "--paginate", `repos/${repo}/pulls?state=open&per_page=100`, "--jq",
          `.[] | select(.head.ref | startswith(${JSON.stringify(tagPrefix(tag))})) | {pr: .number, head: .head.ref, base: .base.ref} | @json`]),
      ).map(l => JSON.parse(l));
    },
    async branches(prefix) {
      return lines(gh(["api", "--paginate", `repos/${repo}/git/matching-refs/heads/${prefix}`, "--jq", '.[].ref | sub("^refs/heads/"; "")']));
    },
  };
}

// ── The run ──────────────────────────────────────────────────────────────

export interface DriveInput {
  root: string;
  reviewer: string;
  reviewerRef: string;
  findingsDir: string;
  tag: string;
  /** `null` when the token is absent: nothing is opened, and the run says so. */
  forge: Forge | null;
  deadlineMs: number;
  pollMs: number;
  say: (line: string) => void;
  sweepOnly?: boolean;
  /** The default branch: a gate workflow differing from its copy is declined by the action. */
  defaultRef?: string;
  /** A pull request's base: an overlay identical to it has nothing new to measure. */
  unchangedFrom?: string;
}

export type DriveResult =
  | { status: "REFUSED"; why: string }
  | { status: "DONE"; written: number[]; unmeasured: { causedBy: number; why: string }[] };

/** No issue reference: a daily run must cross-reference no issue. */
const CLOSING_NOTE = "Closed by the Reviewer eval run that opened it. It measured the reviewer; it is not a change to merge.";

async function sweep(forge: Forge, tag: string, say: (s: string) => void): Promise<void> {
  // Each listing is read on its own: a forge error in one must not stop the
  // other half, and a listing that could not be read is a leak someone has
  // to see, so it is a warning annotation and not a log line.
  const unread = (what: string, e: unknown) =>
    say(`::warning title=Incident eval sweep::${escapeAnnotation(`could not list this run's ${what}, so some may be left open: ${(e as Error).message}`)}`);
  const branches = new Set<string>();
  let open: { pr: number; head: string; base: string }[] = [];
  try {
    open = await forge.openMeasurements(tag);
  } catch (e) {
    unread("measurement pull requests", e);
  }
  for (const m of open) {
    branches.add(m.head);
    branches.add(m.base);
    try {
      await forge.close(m.pr, CLOSING_NOTE);
      say(`drive: closed measurement #${m.pr}`);
    } catch (e) {
      say(`drive: could not close measurement #${m.pr}: ${(e as Error).message}`);
    }
  }
  try {
    for (const b of await forge.branches(`${BRANCH_PREFIX}${tag}-`)) branches.add(b);
  } catch (e) {
    unread("measurement branches", e);
  }
  for (const b of branches) {
    try {
      await forge.deleteBranch(b);
    } catch (e) {
      say(`drive: could not delete ${b}: ${(e as Error).message}`);
    }
  }
}

/** Why the reviewer under test is not measured this run, or `null` to measure it. Throws on a ref git cannot read. */
function notMeasurable(input: DriveInput): string | null {
  const at = (ref: string, p: string) => blobAt(input.root, ref, p);
  if (input.unchangedFrom) {
    const same = OVERLAY_PATHS.every(p => at(input.reviewerRef, p) === at(input.unchangedFrom!, p));
    if (same) {
      return `the reviewer the job runs (${OVERLAY_PATHS.join(", ")}) is unchanged from ${input.unchangedFrom}, so there is nothing new to measure`;
    }
  }
  if (input.defaultRef && at(input.reviewerRef, GATE_WORKFLOW_PATH) !== at(input.defaultRef, GATE_WORKFLOW_PATH)) {
    return (
      `${GATE_WORKFLOW_PATH} differs from ${input.defaultRef}'s, and claude-code-action declines a run whose workflow ` +
      `file differs from the default branch's, so this reviewer cannot be put in front of a pull request before it ` +
      `merges; the daily run scores it after`
    );
  }
  return null;
}

export async function drive(input: DriveInput): Promise<DriveResult> {
  const { forge, say } = input;
  const warn = (why: string) => say(`::warning title=Incident eval UNMEASURED::${escapeAnnotation(why.replace(/\s+/g, " "))}`);

  if (input.sweepOnly) {
    if (forge === null) warn(`${TOKEN_ENV} is not set, so the sweep could not close this run's measurements`);
    else await sweep(forge, input.tag, say);
    return { status: "DONE", written: [], unmeasured: [] };
  }

  const set = readIncidentCases(input.root);
  if (set.reading === "REFUSED") return { status: "REFUSED", why: `the case set is refused: ${set.problems.join("; ")}` };
  if (set.confirmed.length === 0) {
    say(`drive: the set holds ${set.rows.length} rows and no confirmed case, so nothing was put in front of the reviewer`);
    return { status: "DONE", written: [], unmeasured: [] };
  }
  const all = (why: string): DriveResult => {
    warn(`none of the ${set.confirmed.length} confirmed case(s) was put in front of the reviewer: ${why}`);
    return { status: "DONE", written: [], unmeasured: set.confirmed.map(c => ({ causedBy: c.causedBy, why })) };
  };
  let skip: string | null;
  try {
    skip = notMeasurable(input);
  } catch (e) {
    return { status: "REFUSED", why: (e as Error).message };
  }
  if (skip !== null) return all(skip);
  if (forge === null) return all(`${TOKEN_ENV} is not set (a fork's pull request is never given it)`);

  mkdirSync(input.findingsDir, { recursive: true });
  const unmeasured: { causedBy: number; why: string }[] = [];
  const written: number[] = [];
  const opened: { pr: number; c: IncidentCase; staged: Staged; errors: { review: number; ledger: number } }[] = [];
  const pushed: string[] = [];
  const miss = (c: IncidentCase, why: string) => {
    unmeasured.push({ causedBy: c.causedBy, why });
    say(`drive: #${c.causedBy} UNMEASURED: ${why}`);
  };

  try {
    for (const [i, c] of set.confirmed.entries()) {
      // One unreadable cause is that case's reason, not the run's: a row
      // naming an issue rather than a pull request reads as a 404.
      let cause: CausingPull | { why: string };
      try {
        cause = await forge.causingPull(c.causedBy);
      } catch (e) {
        cause = { why: `#${c.causedBy} could not be read as a pull request: ${(e as Error).message}` };
      }
      if ("why" in cause) {
        miss(c, cause.why);
        continue;
      }
      try {
        await forge.fetchHead(c.causedBy);
      } catch (e) {
        miss(c, `the head of #${c.causedBy} could not be fetched: ${(e as Error).message}`);
        continue;
      }
      const staged = stageCase({
        root: input.root, headSha: cause.headSha, baseSha: cause.baseSha, reviewerRef: input.reviewerRef, tag: input.tag,
        index: i + 1, subject: cause.title,
      });
      if ("why" in staged) {
        miss(c, staged.why);
        continue;
      }
      await forge.push(staged.base, staged.baseBranch);
      pushed.push(staged.baseBranch);
      await forge.push(staged.head, staged.headBranch);
      pushed.push(staged.headBranch);
      // The reviewer reads the title and body as the change's intent, so they
      // are the causing pull request's own, defanged.
      const pr = await forge.openDraft(staged.headBranch, staged.baseBranch, defang(cause.title), defang(cause.body));
      opened.push({ pr, c, staged, errors: { review: 0, ledger: 0 } });
      say(`drive: #${c.causedBy} is measurement #${pr}`);
    }

    const pending = new Set(opened);
    const deadline = Date.now() + input.deadlineMs;
    while (pending.size > 0 && Date.now() < deadline) {
      for (const o of [...pending]) {
        // A forge error is retried on the next poll. Each call keeps its own
        // count and resets it when it answers, so only the same call failing
        // in a row gives the case up: a review state that answers every poll
        // cannot hide a ledger read that never does.
        const failed = (call: "review" | "ledger", e: unknown) => {
          const n = ++o.errors[call];
          say(`drive: reading measurement #${o.pr} failed (${n} of ${FORGE_ERRORS_TOLERATED}): ${(e as Error).message}`);
          if (n >= FORGE_ERRORS_TOLERATED) {
            pending.delete(o);
            miss(o.c, `reading measurement #${o.pr} failed ${n} times in a row: ${(e as Error).message}`);
          }
        };
        let state: "pending" | "done";
        try {
          state = await forge.reviewState(o.pr, o.staged.head);
        } catch (e) {
          failed("review", e);
          continue;
        }
        o.errors.review = 0;
        if (state !== "done") continue;
        let comments: LedgerCandidate[];
        try {
          comments = await forge.ledgerComments(o.pr);
        } catch (e) {
          failed("ledger", e);
          continue;
        }
        o.errors.ledger = 0;
        pending.delete(o);
        const sel = selectLedgerComment(comments);
        if (sel.status !== AI_REVIEW_LEDGER_READ) {
          miss(o.c, `the ledger on measurement #${o.pr} could not be read (${sel.status})`);
          continue;
        }
        const cap = captureRoundPayload(readLedger(sel.comment.body), 1, null);
        if (cap.status !== "CAPTURED" || cap.payload === null) {
          miss(o.c, `round 1 on measurement #${o.pr} could not be captured: ${cap.detail.join(" ")}`);
          continue;
        }
        const payload = {
          ...(JSON.parse(cap.payload) as Record<string, unknown>),
          reviewer: input.reviewer,
          changedFiles: o.staged.changedFiles,
          lineCounts: o.staged.lineCounts,
        };
        writeFileSync(join(input.findingsDir, `${o.c.causedBy}.json`), JSON.stringify(payload, null, 2) + "\n");
        written.push(o.c.causedBy);
        say(`drive: #${o.c.causedBy} payload written from measurement #${o.pr}`);
      }
      if (pending.size > 0) await new Promise(r => setTimeout(r, input.pollMs));
    }
    for (const o of pending) miss(o.c, `the review on measurement #${o.pr} did not finish within ${Math.round(input.deadlineMs / 60000)} minute(s)`);
  } catch (e) {
    const why = `the forge failed mid-run: ${(e as Error).message}`;
    say(`drive: ${why}`);
    const done = new Set([...written, ...unmeasured.map(u => u.causedBy)]);
    for (const c of set.confirmed) if (!done.has(c.causedBy)) miss(c, why);
  } finally {
    for (const o of opened) {
      try {
        await forge.close(o.pr, CLOSING_NOTE);
      } catch (e) {
        say(`drive: could not close measurement #${o.pr}: ${(e as Error).message}`);
      }
    }
    for (const b of pushed) {
      try {
        await forge.deleteBranch(b);
      } catch (e) {
        say(`drive: could not delete ${b}: ${(e as Error).message}`);
      }
    }
  }

  if (unmeasured.length > 0) {
    warn(`${unmeasured.length} of ${set.confirmed.length} confirmed case(s) got no payload: ${unmeasured.map(u => `#${u.causedBy}: ${u.why}`).join("; ")}`);
  }
  return { status: "DONE", written, unmeasured };
}

// ── The script ───────────────────────────────────────────────────────────

const USAGE =
  "usage: drive.ts --project <root> --repo <owner/name> --tag <run> " +
  "(--reviewer <id> --findings <dir> [--reviewer-ref <ref>] [--default-ref <ref>] [--unchanged-from <ref>] " +
  "[--deadline-minutes N] [--poll-seconds N] | --sweep-only)";

export async function main(argv: string[]): Promise<number> {
  const opts: Record<string, string> = {};
  let sweepOnly = false;
  const known = [
    "--project", "--repo", "--tag", "--reviewer", "--findings", "--reviewer-ref",
    "--default-ref", "--unchanged-from", "--deadline-minutes", "--poll-seconds",
  ];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--sweep-only") {
      sweepOnly = true;
      continue;
    }
    const value = argv[i + 1];
    if (!known.includes(a) || value === undefined || value.startsWith("--")) {
      console.log(`drive: REFUSED: unexpected or incomplete argument ${a}\n${USAGE}`);
      return DRIVE_REFUSAL_EXIT;
    }
    opts[a.slice(2)] = value;
    i++;
  }
  const refuse = (why: string) => {
    console.log(`drive: REFUSED: ${why}\n${USAGE}`);
    return DRIVE_REFUSAL_EXIT;
  };
  if (!sweepOnly && !opts.reviewer?.trim()) return refuse("--reviewer is required: the payloads must name the reviewer they came from");
  if (!sweepOnly && !opts.findings) return refuse("--findings is required");
  if (!opts.repo || !/^[\w.-]+\/[\w.-]+$/.test(opts.repo)) return refuse("--repo must be <owner>/<name>");
  if (!opts.tag || !/^[\w.-]+$/.test(opts.tag)) return refuse("--tag is required, and is letters, digits, dots, dashes or underscores");
  const minutes = Number(opts["deadline-minutes"] ?? "60");
  const seconds = Number(opts["poll-seconds"] ?? "30");
  if (!(minutes > 0) || !(seconds > 0)) return refuse("--deadline-minutes and --poll-seconds must be positive numbers");

  const root = resolve(opts.project ?? ".");
  const token = process.env[TOKEN_ENV]?.trim();
  const result = await drive({
    root,
    reviewer: opts.reviewer?.trim() ?? "",
    reviewerRef: opts["reviewer-ref"] ?? "HEAD",
    findingsDir: resolve(opts.findings ?? "."),
    tag: opts.tag,
    forge: token ? githubForge(root, opts.repo, token) : null,
    deadlineMs: minutes * 60_000,
    pollMs: seconds * 1000,
    say: s => console.log(s),
    sweepOnly,
    // An empty value is "not given": the workflow passes one on every event.
    defaultRef: opts["default-ref"] || undefined,
    unchangedFrom: opts["unchanged-from"] || undefined,
  });
  if (result.status === "REFUSED") return refuse(result.why);
  return 0;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
