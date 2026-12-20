/**
 * The last round's finding threads are held to an answer by a commit status
 * (ADR-045 row 1, #3574).
 *
 * `findingsUnanswered` and `populationOwed` refuse the NEXT round while a
 * finding thread has no reply from a person, so they never run after the last
 * one. A thread resolved with no reply passes GitHub's own merge rule, which
 * asks for resolved and not for answered. The status `ai-review-answered`
 * reads the same two readers on every review and every reply, so the last
 * round is held too.
 *
 * Four groups, each about a different way this can read green while holding
 * nothing:
 *
 *  - `answeredStatus`, the decision, over planted threads and head facts. Each
 *    refusal has a control beside it that differs only in the thing the
 *    refusal reads, so a decision that returned `success` for everything would
 *    fail the refusal and one that refused everything would fail the control.
 *  - the generated workflow's text: who triggers it, what it may write, and
 *    that it runs no pull-request code.
 *  - the script end to end, through a stub `gh` on PATH that records the one
 *    call that writes: the status it sets is what a pull request shows.
 *  - the scaffold: the file is written, owned, and the command is registered.
 *
 * This change adds a status and does not tick the criterion: the finding that
 * never became a thread is still held to nothing (ADR-045 decision 9).
 */

import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  AI_REVIEW_ANSWERED_CONTEXT,
  AI_REVIEW_ANSWERED_DESCRIPTION_MAX,
  AI_REVIEW_POPULATION_REPLY_FORM,
  AI_REVIEW_THREAD_POPULATION_MARKER,
  AI_REVIEW_THREAD_SEVERITY_MARKER,
  answeredStatus,
  describeWithRemedy,
  type AnsweredHeadFacts,
  type AnsweredThread,
  findingsUnanswered,
  owedReplies,
  populationOwed,
} from "../lib/scaffold/ai-review-findings";
import { AI_REVIEW_LEDGER_UNCHANGED_KEY } from "../lib/ai-review-rounds";
import { replyNamedFinding } from "../lib/finding-reply-disposition";
import { findingId } from "../lib/ai-review-split";
import { headCovered, headWaived, jsonValues } from "../scripts/ai-review-answered";
import {
  AI_REVIEW_LEDGER_UNCHANGED_FIELD,
  AI_REVIEW_OVERRIDE_LABEL,
  AI_REVIEW_THREAD_KEY_MARKER,
  AI_REVIEW_THREAD_UNKEYED_MARKER,
} from "../lib/scaffold/ai-review-step";
import {
  AI_REVIEW_ANSWERED_COMMAND,
  AI_REVIEW_ANSWERED_JOB,
  AI_REVIEW_ANSWERED_WORKFLOW_FILE,
  buildAiReviewAnsweredWorkflow,
} from "../lib/scaffold/ai-review-answered-workflow";
import { OWNED_FILES } from "../lib/scaffold/owned-files";
import { CLI_COMMANDS } from "../lib/cli-commands";

const ROOT = join(import.meta.dir, "..");
const HEAD = "a".repeat(40);
const OLD = "b".repeat(40);

function finding(title: string, opts: { commit?: string; replies?: AnsweredThread["replies"]; classOf?: number } = {}): AnsweredThread {
  const marker = `<!-- ${AI_REVIEW_THREAD_KEY_MARKER} ${Buffer.from(title).toString("base64")} -->`;
  const cls = opts.classOf === undefined ? "" : `\n<!-- ${AI_REVIEW_THREAD_POPULATION_MARKER} ${opts.classOf} -->`;
  return {
    body: `**blocking** — ${title}\n\n${marker}${cls}`,
    replies: opts.replies ?? [],
    commitOid: opts.commit ?? HEAD,
  };
}

const person = (body: string) => ({ body, bot: false });
const bot = (body: string) => ({ body, bot: true });

/** A head the review covered: one finished run, a measured round, nothing odd. */
const COVERED: AnsweredHeadFacts = { completedConclusions: ["success"], roundMeasured: true };

describe("ai-review-answered: the decision", () => {
  test("a final-round finding thread with no reply from a person is failure", () => {
    const d = answeredStatus({ trigger: "review", threads: [finding("Missing null check")], head: COVERED, headSha: HEAD });
    expect(d.write).toBe(true);
    if (!d.write) return;
    expect(d.state).toBe("failure");
    expect(d.description).toContain("Missing null check");
  });

  test("control: the same thread answered by a person is success", () => {
    const d = answeredStatus({
      trigger: "review",
      threads: [finding("Missing null check", { replies: [person("fixed in 1234abc")] })],
      head: COVERED,
      headSha: HEAD,
    });
    expect(d).toEqual({ write: true, state: "success", description: expect.any(String) });
  });

  test("a bot's reply answers nothing", () => {
    const d = answeredStatus({
      trigger: "review",
      threads: [finding("Missing null check", { replies: [bot("thanks")] })],
      head: COVERED,
      headSha: HEAD,
    });
    expect(d.write && d.state).toBe("failure");
  });

  test("a class thread whose reply states no population is failure; stating it is success", () => {
    const owed = answeredStatus({
      trigger: "review",
      threads: [finding("Same bug in every handler", { classOf: 4, replies: [person("fixed the one line")] })],
      head: COVERED,
      headSha: HEAD,
    });
    expect(owed.write && owed.state).toBe("failure");

    const stated = answeredStatus({
      trigger: "review",
      threads: [
        finding("Same bug in every handler", {
          classOf: 4,
          replies: [person("population: 4 sites, 4 defective — search: grep -rn handle( src")],
        }),
      ],
      head: COVERED,
      headSha: HEAD,
    });
    expect(stated.write && stated.state).toBe("success");
  });

  test("a thread from an earlier round, answered by nobody, is held too", () => {
    const d = answeredStatus({
      trigger: "review",
      threads: [finding("Round one finding", { commit: OLD }), finding("Round two finding", { replies: [person("ok")] })],
      head: COVERED,
      headSha: HEAD,
    });
    expect(d.write && d.state).toBe("failure");
  });

  test("a thread list that could not be read is error, never success", () => {
    const d = answeredStatus({ trigger: "review", threads: null, threadsReason: "GraphQL answered 502", head: COVERED, headSha: HEAD });
    expect(d.write && d.state).toBe("error");
    expect(d.write && d.description).toContain("502");
  });

  test("a thread whose replies were not carried is error, and a named unanswered thread still wins as failure", () => {
    const unread: AnsweredThread = { ...finding("Unread"), replies: undefined };
    expect(answeredStatus({ trigger: "review", threads: [unread], head: COVERED, headSha: HEAD })).toMatchObject({
      write: true,
      state: "error",
    });
    expect(
      answeredStatus({ trigger: "review", threads: [unread, finding("Silent")], head: COVERED, headSha: HEAD }),
    ).toMatchObject({ write: true, state: "failure" });
  });

  test("a person's own review comment, with no marker, is not held", () => {
    const own: AnsweredThread = { body: "nit: rename this", replies: [], commitOid: HEAD };
    const d = answeredStatus({ trigger: "review", threads: [own], head: COVERED, headSha: HEAD });
    expect(d.write && d.state).toBe("success");
  });

  test("a description never passes GitHub's 140-character cap", () => {
    const long = "x".repeat(400);
    const threads = [finding(long), finding(long + "2")];
    const d = answeredStatus({ trigger: "review", threads, head: COVERED, headSha: HEAD });
    expect(d.write && d.description.length).toBeLessThanOrEqual(AI_REVIEW_ANSWERED_DESCRIPTION_MAX);
    const e = answeredStatus({ trigger: "review", threads: null, threadsReason: long, head: COVERED, headSha: HEAD });
    expect(e.write && e.description.length).toBeLessThanOrEqual(AI_REVIEW_ANSWERED_DESCRIPTION_MAX);
  });

  // #4499: a long reason or conclusion list is shortened, never the remedy.
  const describe_ = (d: ReturnType<typeof answeredStatus>) => (d.write ? d.description : "");
  test("a long unread reason is shortened and the remedy stays whole", () => {
    const reasons = [
      `page 2: pageInfo.hasNextPage is undefined, not a boolean, so "no more pages" cannot be read from it`,
      "x".repeat(400),
    ];
    for (const threadsReason of reasons) {
      const text = describe_(answeredStatus({ trigger: "review", threads: null, threadsReason, head: COVERED, headSha: HEAD }));
      expect(text.length).toBe(AI_REVIEW_ANSWERED_DESCRIPTION_MAX);
      expect(text.endsWith("…. Re-run to clear.")).toBe(true);
    }
    const ledger = describe_(
      answeredStatus({ trigger: "review", threads: [], head: { completedConclusions: ["success"], roundMeasured: false, ledgerUnread: "y".repeat(300) }, headSha: HEAD }),
    );
    expect(ledger.length).toBe(AI_REVIEW_ANSWERED_DESCRIPTION_MAX);    expect(ledger.endsWith("…. Re-run to clear.")).toBe(true);
  });

  test("three run conclusions keep the whole unchanged-diff remedy", () => {
    const text = describe_(
      answeredStatus({
        trigger: "review",
        threads: [],
        head: { completedConclusions: ["cancelled", "failure", "startup_failure"], roundMeasured: false },
        headSha: HEAD,
      }),
    );
    expect(text.length).toBe(AI_REVIEW_ANSWERED_DESCRIPTION_MAX);
    expect(text.endsWith("Push an unchanged-diff commit; a re-run replays the same merge commit.")).toBe(true);
  });

  test("a description that fits is written as before; no room falls back to the cut", () => {
    expect(describeWithRemedy("Lead: ", "short", ". Fix.")).toBe("Lead: short. Fix.");
    const fixed = describeWithRemedy("a".repeat(100), "v", "b".repeat(100));
    expect(fixed.length).toBe(AI_REVIEW_ANSWERED_DESCRIPTION_MAX);
    expect(fixed.endsWith("…")).toBe(true);
    const timedOut = describe_(
      answeredStatus({ trigger: "review", threads: [], head: { completedConclusions: ["failure", "cancelled", "timed_out"], roundMeasured: false }, headSha: HEAD }),
    );
    expect(timedOut).toBe(
      "No review covered this head: AI Review failure, cancelled, timed_out. Push an unchanged-diff commit; a re-run replays the same merge commit.",
    );
  });
});

// #3584: the status reads the same `populationOwed`, so it inherits "an advisory
// class thread owes no population". Both rows must hold: an advisory class
// thread with a plain reply is success, and the same thread BLOCKING is failure.
describe("ai-review-answered: only a blocking class thread owes a population (#3584)", () => {
  const classThread = (severity: string): AnsweredThread => ({
    body: `**${severity}** — Five reads are unpaginated\n\n<!-- ${AI_REVIEW_THREAD_POPULATION_MARKER} 5 -->\n\n<!-- ${AI_REVIEW_THREAD_SEVERITY_MARKER} ${severity} -->\n\n<!-- ${AI_REVIEW_THREAD_KEY_MARKER} ${Buffer.from("k").toString("base64")} -->`,
    replies: [person("Unimportant: a nit")],
    commitOid: HEAD,
  });

  test("an advisory class thread with a plain reply from a person is success", () => {
    const d = answeredStatus({ trigger: "review", threads: [classThread("medium")], head: COVERED, headSha: HEAD });
    expect(d.write && d.state).toBe("success");
  });

  test("the same class thread, blocking, with the same plain reply is failure", () => {
    const d = answeredStatus({ trigger: "review", threads: [classThread("high")], head: COVERED, headSha: HEAD });
    expect(d.write && d.state).toBe("failure");
  });
});

describe("ai-review-answered: whether the review covered the head", () => {
  const answered = [finding("Done", { replies: [person("fixed")] })];

  test("a reply on a head whose review has not finished writes nothing", () => {
    const d = answeredStatus({ trigger: "reply", threads: answered, head: { completedConclusions: [], roundMeasured: false }, headSha: HEAD });
    expect(d.write).toBe(false);
  });

  test("but an unanswered thread is failure at once, review finished or not", () => {
    const d = answeredStatus({
      trigger: "reply",
      threads: [finding("Open")],
      head: { completedConclusions: [], roundMeasured: false },
      headSha: HEAD,
    });
    expect(d.write && d.state).toBe("failure");
  });

  test("a success run that reviewed nothing (no measured round) is error naming it", () => {
    const d = answeredStatus({ trigger: "review", threads: answered, head: { completedConclusions: ["success"], roundMeasured: false }, headSha: HEAD });
    expect(d.write && d.state).toBe("error");
    expect(d.write && d.description).toContain("no review ran");
    expect(d.write && d.description).toContain("Push an unchanged-diff commit; a re-run replays the same merge commit.");
    expect(d.write && d.description).not.toContain("Re-run the review");
  });

  test("a failed run that posted nothing on this head is error naming the conclusion", () => {
    const older = [finding("Done", { commit: OLD, replies: [person("fixed")] })];
    const d = answeredStatus({ trigger: "review", threads: older, head: { completedConclusions: ["failure"], roundMeasured: false }, headSha: HEAD });
    expect(d.write && d.state).toBe("error");
    expect(d.write && d.description).toContain("failure");
    expect(d.write && d.description).toStartWith("No review covered this head");
    expect(d.write && d.description).toContain("Push an unchanged-diff commit; a re-run replays the same merge commit.");
    expect(d.write && d.description).not.toContain("Re-run the review");
  });

  test("a failed run is never success, even with an answered thread posted on this head", () => {
    const d = answeredStatus({
      trigger: "review",
      threads: [finding("Blocking", { replies: [person("fixed")] })],
      head: { completedConclusions: ["failure"], roundMeasured: false },
      headSha: HEAD,
    });
    expect(d.write && d.state).toBe("error");
  });

  test("a thread from an older head does not show a failed run covered this one", () => {
    const d = answeredStatus({
      trigger: "review",
      threads: [finding("Old", { commit: OLD, replies: [person("fixed")] })],
      head: { completedConclusions: ["failure"], roundMeasured: false },
      headSha: HEAD,
    });
    expect(d.write && d.state).toBe("error");
  });

  test("a cancelled sibling cannot overwrite the success another run on the head earned", () => {
    const d = answeredStatus({
      trigger: "review",
      threads: answered,
      head: { completedConclusions: ["cancelled", "success"], roundMeasured: true },
      headSha: HEAD,
    });
    expect(d.write && d.state).toBe("success");
  });

  test("every conclusion that is not success leaves the head uncovered", () => {
    for (const c of ["cancelled", "timed_out", "startup_failure", "skipped", "neutral", "action_required", "stale", "surprise"]) {
      const d = answeredStatus({ trigger: "review", threads: answered, head: { completedConclusions: [c], roundMeasured: true }, headSha: HEAD });
      expect(d.write && d.state).toBe("error");
      expect(d.write && d.description).toContain(c);
    }
  });

  test("a review-trigger run with no AI Review run on the head at all is error", () => {
    const d = answeredStatus({ trigger: "review", threads: answered, head: { completedConclusions: [], roundMeasured: false }, headSha: HEAD });
    expect(d.write && d.state).toBe("error");
  });
});

describe("ai-review-answered: the generated workflow", () => {
  const yml = buildAiReviewAnsweredWorkflow({
    runsOn: '"ubuntu-latest"',
    setupBun: "oven-sh/setup-bun@abc",
    setupBunWith: "          bun-version: 1.3.0",
    setupBunEnv: "",
    version: "9.9.9",
  });
  // Structural assertions read the YAML without its comments, which say what
  // the file does not do and so name the very triggers it must not have.
  const code = yml.split("\n").filter(l => !/^\s*#/.test(l)).join("\n");

  test("it triggers on a reply and on a finished AI Review, and on nothing with no pull request", () => {
    expect(yml).toContain("pull_request_review_comment:");
    expect(yml).toContain("types: [created, edited, deleted]");
    expect(yml).toContain('workflows: ["AI Review"]');
    expect(yml).toContain("types: [completed]");
    expect(code).not.toContain("merge_group");
    expect(code).not.toMatch(/^\s+push:/m);
  });

  test("it may read pull requests and runs and write statuses, and nothing else", () => {
    const perms = /^permissions:\n((?:  .+\n)+)/m.exec(code)![1]!;
    const keys = perms.split("\n").filter(l => /^  \S/.test(l)).map(l => l.trim().replace(/\s+#.*$/, ""));
    // contents: read is the API read of a cited file at the head (CRC-B18); nothing is checked out.
    expect(keys.sort()).toEqual(["actions: read", "contents: read", "pull-requests: read", "statuses: write"]);
  });

  test("it checks out nothing and runs no pull-request code", () => {
    expect(code).not.toContain("actions/checkout");
    expect(code).not.toContain("pull_request_target");
  });

  test("it serialises per pull request without cancelling a run", () => {
    expect(yml).toContain("concurrency:");
    expect(yml).toContain("cancel-in-progress: false");
  });

  test("it runs the registered command at the generating version, and the job and file are named", () => {
    expect(yml).toContain(`bunx rungate@9.9.9 ${AI_REVIEW_ANSWERED_COMMAND}`);
    expect(CLI_COMMANDS[AI_REVIEW_ANSWERED_COMMAND]?.script).toBe("scripts/ai-review-answered.ts");
    expect(yml).toContain(`${AI_REVIEW_ANSWERED_JOB}:`);
    expect(AI_REVIEW_ANSWERED_WORKFLOW_FILE).toBe("ai-review-answered.yml");
  });

  test("a comment body is never interpolated into the shell", () => {
    expect(yml).not.toContain("comment.body");
    expect(yml).not.toContain("github.event.comment");
  });

  test("the committed copy in this repository is the generated workflow (the scaffold conformity suite holds the bytes)", () => {
    const committed = readFileSync(join(ROOT, ".github/workflows", AI_REVIEW_ANSWERED_WORKFLOW_FILE), "utf8");
    expect(committed).toContain(`bunx rungate@`);
    expect(committed).toContain(`name: AI Review Answered`);
  });
});

/**
 * A stub `gh` that serves fixtures and records the write. It is a bash
 * script on PATH, so the script under test calls it exactly as it calls the
 * real one, and what is asserted is the status that would reach GitHub.
 */
function runScript(opts: {
  threads: unknown;
  runs: unknown;
  comments: unknown;
  trigger: "reply" | "review";
  graphqlFails?: boolean;
  /** The run listing fails every time; a string is what gh prints on stderr (default `boom`, "" prints none). */
  runsFail?: boolean | string;
  /** #4490: only the first run listing fails (`HTTP 502` on stderr); the next one succeeds. */
  runsFailOnce?: boolean;
  /** #4022: the comments read fails outright (a token or network error). */
  commentsFail?: boolean;
  /**
   * #4022: a `gh` older than 2.48, which has no `--slurp`: it refuses the flag,
   * and `--paginate` alone prints each page's array one after another, not
   * wrapped in one. Ubuntu 24.04's packaged `gh` is 2.45.
   */
  oldGh?: boolean;
  postFails?: boolean;
  /** #4969: the pull request's labels; `"fail"` makes the label listing fail. Absent: none. */
  labels?: string[] | "fail";
  noPr?: boolean;
  /** CRC-B18: what the contents and commit calls serve. Absent, they are unexpected calls. */
  head?: { files: Record<string, string>; prCommits: string[]; commits: Record<string, unknown> };
}): { code: number | null; status: Record<string, string> | null; out: string; runsCalls: number } {
  const dir = mkdtempSync(join(tmpdir(), "ai-review-answered-"));
  try {
    let headCases = "";
    if (opts.head) {
      mkdirSync(join(dir, "files"));
      for (const [p, text] of Object.entries(opts.head.files)) writeFileSync(join(dir, "files", p.replace(/\//g, "_")), text);
      writeFileSync(join(dir, "prcommits.json"), JSON.stringify([opts.head.prCommits.map(sha => ({ sha }))]));
      for (const [sha, body] of Object.entries(opts.head.commits)) writeFileSync(join(dir, `commit-${sha}.json`), JSON.stringify(body));
      headCases = `
  *contents/*) a="\${@: -1}"; p="\${a#*contents/}"; p="\${p%%\\?*}"; f="$D/files/\${p//\\//_}"; if [ -f "$f" ]; then cat "$f"; else echo "404" >&2; exit 1; fi ;;
  *pulls/*/commits*) ${opts.oldGh ? 'case "$*" in *--slurp*) echo "unknown flag: --slurp" >&2; exit 1 ;; esac; ' : ""}cat "$D/prcommits.json" ;;
  *repos/*/commits/*) a="\${@: -1}"; cat "$D/commit-\${a##*/}.json" ;;`;
    }
    writeFileSync(join(dir, "threads.json"), JSON.stringify(opts.threads));
    writeFileSync(join(dir, "runs.json"), JSON.stringify(opts.runs));
    writeFileSync(
      join(dir, "comments.json"),
      opts.oldGh ? (opts.comments as unknown[]).map(p => JSON.stringify(p)).join("") : JSON.stringify(opts.comments),
    );
    const stub = `#!/bin/bash
D="${dir}"
case "$*" in${headCases}
  *graphql*) ${opts.graphqlFails ? 'echo "boom" >&2; exit 1' : 'cat "$D/threads.json"'} ;;
  *actions/workflows/ai-review.yml/runs*) echo runs >> "$D/runs.calls"; ${
    opts.runsFail !== undefined && opts.runsFail !== false
      ? `${opts.runsFail === true ? "echo boom >&2" : opts.runsFail === "" ? ":" : `echo "${opts.runsFail}" >&2`}; exit 1`
      : opts.runsFailOnce
        ? 'if [ "$(wc -l < "$D/runs.calls")" -le 1 ]; then echo "HTTP 502" >&2; exit 1; fi; cat "$D/runs.json"'
        : 'cat "$D/runs.json"'
  } ;;
  *issues/*/labels*) ${
    opts.labels === "fail" ? 'echo "HTTP 502" >&2; exit 1' : `printf '%s\\n' ${(opts.labels ?? []).map(n => `'${n}'`).join(" ")}`.trimEnd()
  } ;;
  *issues/*/comments*) ${
    opts.commentsFail
      ? 'echo "HTTP 502" >&2; exit 1'
      : opts.oldGh
        ? 'case "$*" in *--slurp*) echo "unknown flag: --slurp" >&2; exit 1 ;; esac; cat "$D/comments.json"'
        : 'cat "$D/comments.json"'
  } ;;
  *statuses/*) ${opts.postFails ? 'echo denied >&2; exit 1' : 'printf \'%s\\n\' "$@" >> "$D/status.log"'} ;;
  *) echo "unexpected gh call: $*" >&2; exit 9 ;;
esac
`;
    writeFileSync(join(dir, "gh"), stub);
    chmodSync(join(dir, "gh"), 0o755);
    const args = ["scripts/ai-review-answered.ts", "--repo", "o/r", "--sha", HEAD, "--trigger", opts.trigger];
    if (!opts.noPr) args.push("--pr", "7");
    const r = spawnSync("bun", args, {
      cwd: ROOT,
      encoding: "utf8",
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}` },
    });
    let status: Record<string, string> | null = null;
    try {
      const lines = readFileSync(join(dir, "status.log"), "utf8").trim().split("\n");
      status = {};
      for (const l of lines) {
        const m = /^(state|context|description)=(.*)$/.exec(l);
        if (m) status[m[1]!] = m[2]!;
      }
    } catch {
      status = null;
    }
    let runsCalls = 0;
    try {
      runsCalls = readFileSync(join(dir, "runs.calls"), "utf8").trim().split("\n").length;
    } catch {
      runsCalls = 0;
    }
    return { code: r.status, status, out: `${r.stdout}${r.stderr}`, runsCalls };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const graphqlThreads = (threads: AnsweredThread[], isResolved = true) => ({
  data: {
    repository: {
      pullRequest: {
        reviewThreads: {
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: threads.map((t, i) => ({
            id: `T${i}`,
            path: "a.ts",
            line: 3,
            isResolved,
            comments: {
              nodes: [
                { body: t.body, author: { __typename: "Bot", login: "github-actions" }, originalCommit: { oid: t.commitOid } },
                ...(t.replies ?? []).map(r => ({
                  body: r.body,
                  author: { __typename: r.bot ? "Bot" : "User", login: "x" },
                  originalCommit: { oid: t.commitOid },
                })),
              ],
            },
          })),
        },
      },
    },
  },
});

const LEDGER = (sha: string) => ({
  id: 1,
  body:
    "<!-- rungate:ai-review-ledger:v1 -->\n```json\n" +
    JSON.stringify({ rounds: [{ round: 1, sha, findings: [], verdict: "pass" }] }) +
    "\n```",
  user: { login: "github-actions[bot]", type: "Bot" },
});

describe("ai-review-answered: the script sets the status", () => {
  const ranOk = { workflow_runs: [{ name: "AI Review", status: "completed", conclusion: "success" }] };

  test("a final-round finding resolved with no reply sets failure on the head", () => {
    const r = runScript({
      threads: graphqlThreads([finding("Resolved silently")]),
      runs: ranOk,
      comments: [[LEDGER(HEAD)]],
      trigger: "review",
    });
    expect(r.out).not.toContain("unexpected gh call");
    expect(r.status).toMatchObject({ state: "failure", context: AI_REVIEW_ANSWERED_CONTEXT });
    expect(r.status!.description).toContain("Resolved silently");
    expect(r.code).toBe(0);
  });

  test("control: a reply from a person flips the same pull request to success", () => {
    const r = runScript({
      threads: graphqlThreads([finding("Resolved silently", { replies: [person("fixed in abc1234")] })]),
      runs: ranOk,
      comments: [[LEDGER(HEAD)]],
      trigger: "reply",
    });
    expect(r.status).toMatchObject({ state: "success", context: AI_REVIEW_ANSWERED_CONTEXT });
  });

  // #4289 (CRC-B8): the job log prints the same lines `ai-review-reply --list` does, open-but-answered threads included.
  test("the job log names an open thread that owes no reply as a resolve line, and the status stays success", () => {
    const r = runScript({
      threads: graphqlThreads([finding("Answered but open", { replies: [person("ok")] })], false),
      runs: ranOk,
      comments: [[LEDGER(HEAD)]],
      trigger: "review",
    });
    expect(r.out).toContain("T0 a.ts:3 Answered but open resolve (answered)");
    expect(r.status).toMatchObject({ state: "success" });
  });

  test("control: the same thread, resolved, adds no line to the log", () => {
    const r = runScript({
      threads: graphqlThreads([finding("Answered but open", { replies: [person("ok")] })], true),
      runs: ranOk,
      comments: [[LEDGER(HEAD)]],
      trigger: "review",
    });
    expect(r.out).not.toContain("resolve (");
  });

  test("an unreadable thread list sets error, and exits 0 because the status carries the reading", () => {
    const r = runScript({ threads: {}, runs: ranOk, comments: [[LEDGER(HEAD)]], trigger: "review", graphqlFails: true });
    expect(r.status).toMatchObject({ state: "error" });
    expect(r.code).toBe(0);
  });

  test("a ledger with no round for this head leaves it uncovered even on a success run", () => {
    const r = runScript({
      threads: graphqlThreads([]),
      runs: ranOk,
      comments: [[LEDGER(OLD)]],
      trigger: "review",
    });
    expect(r.status).toMatchObject({ state: "error" });
    expect(r.status!.description).toContain("no review ran");
  });

  test("a reply on a head whose review has not finished sets nothing", () => {
    const r = runScript({
      threads: graphqlThreads([finding("Answered", { replies: [person("ok")] })]),
      runs: { workflow_runs: [{ name: "AI Review", status: "in_progress", conclusion: null }] },
      comments: [[LEDGER(OLD)]],
      trigger: "reply",
    });
    expect(r.status).toBeNull();
    expect(r.code).toBe(0);
    expect(r.out).toContain("writes nothing");
  });

  test("an unreadable run list sets error on a reply too, and does not leave the head silently pending", () => {
    const r = runScript({
      threads: graphqlThreads([finding("Answered", { replies: [person("ok")] })]),
      runs: ranOk,
      comments: [[LEDGER(HEAD)]],
      trigger: "reply",
      runsFail: true,
    });
    expect(r.status).toMatchObject({ state: "error" });
    expect(r.status!.description).toContain("not read");
    expect(r.runsCalls).toBe(2);
  });

  const unreadOpts = () => ({
    threads: graphqlThreads([finding("Answered", { replies: [person("ok")] })]),
    runs: ranOk,
    comments: [[LEDGER(HEAD)]],
    trigger: "reply" as const,
  });

  test("a run listing that fails once is tried again and reads success (#4490)", () => {
    const r = runScript({ ...unreadOpts(), runsFailOnce: true });
    expect(r.status).toMatchObject({ state: "success" });
    expect(r.runsCalls).toBe(2);
  });

  test("a run listing that succeeds the first time makes exactly one call (#4490)", () => {
    const r = runScript(unreadOpts());
    expect(r.status).toMatchObject({ state: "success" });
    expect(r.runsCalls).toBe(1);
  });

  test("an unread run list names gh's cause and the run to re-run (#4490)", () => {
    const r = runScript({ ...unreadOpts(), runsFail: "HTTP 502\nsecond line" });
    expect(r.status).toMatchObject({ state: "error" });
    expect(r.status!.description).toContain("HTTP 502");
    expect(r.status!.description).not.toContain("second line");
    expect(r.status!.description).toContain("this ai-review-answered run");
    expect(r.status!.description.length).toBeLessThanOrEqual(140);
  });

  test("a long cause is cut to fit the 140-character status, and the remedy survives (#4490)", () => {
    const short = runScript({ ...unreadOpts(), runsFail: "API rate limit exceeded" });
    expect(short.status!.description).toContain("API rate limit exceeded");
    const long = runScript({ ...unreadOpts(), runsFail: "x".repeat(300) });
    expect(long.status!.description.length).toBeLessThanOrEqual(140);
    expect(long.status!.description).toContain("…");
    expect(long.status!.description).toContain("AI Review itself needs no re-run).");
  }, 20000);

  test("an unread run list with no stderr says gh's exit code (#4490)", () => {
    const r = runScript({ ...unreadOpts(), runsFail: "" });
    expect(r.status).toMatchObject({ state: "error" });
    expect(r.status!.description).toContain("gh exited 1");
    expect(r.status!.description).toContain("this ai-review-answered run");
  });

  test("a null reply node is an unread reply, so the thread is error and never answered", () => {
    const g: any = graphqlThreads([finding("Answered", { replies: [person("ok")] })]);
    g.data.repository.pullRequest.reviewThreads.nodes[0].comments.nodes.push(null);
    const r = runScript({ threads: g, runs: ranOk, comments: [[LEDGER(HEAD)]], trigger: "review" });
    expect(r.status).toMatchObject({ state: "error" });
    expect(r.status!.description).toContain("not read");
  });

  test("a keyless finding thread posted by the review reads as unanswered, not invisible", () => {
    const g: any = graphqlThreads([finding("Keyless")]);
    g.data.repository.pullRequest.reviewThreads.nodes[0].comments.nodes[0].body = `**high** — no file, no summary key\n\n<!-- ${AI_REVIEW_THREAD_UNKEYED_MARKER} -->`;
    const r = runScript({ threads: g, runs: ranOk, comments: [[LEDGER(HEAD)]], trigger: "review" });
    expect(r.status).toMatchObject({ state: "failure" });
  });

  test("a keyless thread by someone other than the review is not a finding", () => {
    const g: any = graphqlThreads([finding("Keyless")]);
    const c = g.data.repository.pullRequest.reviewThreads.nodes[0].comments.nodes[0];
    c.body = "a person's own thread";
    c.author = { __typename: "User", login: "someone" };
    const r = runScript({ threads: g, runs: ranOk, comments: [[LEDGER(HEAD)]], trigger: "review" });
    expect(r.status).toMatchObject({ state: "success" });
  });

  test("a status that cannot be written exits non-zero, so the job is red", () => {
    const r = runScript({
      threads: graphqlThreads([finding("Open")]),
      runs: ranOk,
      comments: [[LEDGER(HEAD)]],
      trigger: "review",
      postFails: true,
    });
    expect(r.code).toBe(1);
    expect(r.out).toContain("could not set the status");
  });

  test("an event with no pull request sets nothing, and says so", () => {
    const r = runScript({ threads: graphqlThreads([]), runs: ranOk, comments: [[]], trigger: "review", noPr: true });
    expect(r.status).toBeNull();
    expect(r.code).toBe(0);
    expect(r.out).toContain("no pull request");
  });
});

// #4022: on fleetglass PR #222 every reply turned the status into "no measured
// round" although the ledger held two measured rounds for the head. The cause
// is not confirmed. One mechanism that produces exactly this status, and the
// one these cases exercise: the comments read asked for `--slurp`, a `gh` older
// than 2.48 refuses it, and the failed read was written as a ledger with no
// round. Two properties: the ledger is read on a `gh` with no `--slurp`, and a
// ledger that could not be read is reported as that, whatever the cause.
describe("ai-review-answered: a reply reads the head's measured round (#4022)", () => {
  const ranOk = { workflow_runs: [{ name: "AI Review", status: "completed", conclusion: "success" }] };
  const other = { id: 5, body: "looks good", user: { login: "someone", type: "User" } };
  const answered = () => graphqlThreads([finding("A finding", { replies: [person("fixed in abc1234")] })]);

  test("every thread replied, the ledger on page 2, a gh with no --slurp: success", () => {
    const r = runScript({ threads: answered(), runs: ranOk, comments: [[other], [LEDGER(HEAD)]], trigger: "reply", oldGh: true });
    expect(r.out).not.toContain("unexpected gh call");
    expect(r.status).toMatchObject({ state: "success", context: AI_REVIEW_ANSWERED_CONTEXT });
    expect(r.status!.description).not.toContain("no measured round");
  });

  test("control: one thread unreplied, the same gh, is still the thread owed", () => {
    const r = runScript({
      threads: graphqlThreads([finding("A finding", { replies: [person("fixed")] }), finding("Another one")]),
      runs: ranOk,
      comments: [[other], [LEDGER(HEAD)]],
      trigger: "reply",
      oldGh: true,
    });
    expect(r.status).toMatchObject({ state: "failure" });
    expect(r.status!.description).toContain("1 thread(s) owe a reply");
  });

  test("control: a ledger with no round for the head, on the same gh, is still 'no measured round'", () => {
    const r = runScript({ threads: answered(), runs: ranOk, comments: [[other], [LEDGER(OLD)]], trigger: "reply", oldGh: true });
    expect(r.status).toMatchObject({ state: "error" });
    expect(r.status!.description).toContain("no measured round");
  });

  // #4234: the round shape fleetglass #470's ledger carries at the head the status
  // read "no measured round" on (head 3f2359549, rungate 0.8.61): the sixteen keys its
  // rounds carry (none named `measured`; the writer can also record `unchanged`,
  // `remedies_dropped` and `unmeasured`), with three rounds on the one head.
  const REAL_ROUND = (verdict: string, findings: unknown) => ({
    at: "2026-12-09T18:40:00Z",
    sha: HEAD,
    merge: "",
    run: "48355723622",
    attempt: 1,
    identity: "file+text+summary@v1",
    version: "0.8.61",
    round: 2,
    turns: 12,
    verdict,
    review_scope: "full",
    scope_reads: 3,
    digest: "d",
    base: OLD,
    findings,
    posted: 0,
  });
  const realLedger = (rounds: unknown[]) => ({
    id: 1,
    body: `<!-- rungate:ai-review-ledger:v1 -->\n\`\`\`json\n${JSON.stringify({ truncated: 0, rounds })}\n\`\`\``,
    user: { login: "github-actions[bot]", type: "Bot" },
  });

  for (const oldGh of [false, true]) {
    test(`rounds in the writer's own shape, verdict PASS, on a success run: covered (oldGh ${oldGh})`, () => {
      const r = runScript({
        threads: answered(),
        runs: ranOk,
        comments: [[other], [realLedger([REAL_ROUND("BLOCK", [{}]), REAL_ROUND("PASS", []), REAL_ROUND("PASS", [{}, {}])])]],
        trigger: "reply",
        oldGh,
      });
      expect(r.status).toMatchObject({ state: "success", context: AI_REVIEW_ANSWERED_CONTEXT });
      expect(r.status!.description).not.toContain("no measured round");
    });
  }

  test("control: a round with a null findings payload is still 'no measured round'", () => {
    const r = runScript({
      threads: answered(),
      runs: ranOk,
      comments: [[other], [realLedger([REAL_ROUND("PASS", null)])]],
      trigger: "reply",
    });
    expect(r.status).toMatchObject({ state: "error" });
    expect(r.status!.description).toContain("no measured round");
  });

  test("a comments read that fails says the ledger was not read, and why, not 'no review ran'", () => {
    const r = runScript({ threads: answered(), runs: ranOk, comments: [[LEDGER(HEAD)]], trigger: "reply", commentsFail: true });
    expect(r.status).toMatchObject({ state: "error" });
    expect(r.status!.description).toContain("ledger not read");
    expect(r.status!.description).toContain("HTTP 502");
    expect(r.status!.description).not.toContain("no review ran");
  });

  test("jsonValues: concatenated pages, a slurped document and brackets inside strings all read", () => {
    expect(jsonValues('[{"a":1}][{"a":2}]')).toEqual([[{ a: 1 }], [{ a: 2 }]]);
    expect(jsonValues('[[{"a":1}],[{"a":2}]]').flat(2)).toEqual([{ a: 1 }, { a: 2 }]);
    expect(jsonValues('[{"body":"]\\"[ } {"}]\n[]')).toEqual([[{ body: ']"[ } {' }], []]);
    expect(jsonValues("")).toEqual([]);
  });

  test("jsonValues: a truncated page throws, so it is never read as fewer comments", () => {
    expect(() => jsonValues('[{"a":1}][{"a":')).toThrow();
  });

  test("the decision: a ledger that was asked for and not read names why, and a read one with no round does not", () => {
    const unread = answeredStatus({
      trigger: "reply",
      threads: [],
      head: { completedConclusions: ["success"], roundMeasured: false, ledgerUnread: "the comments could not be listed (HTTP 502)" },
      headSha: HEAD,
    });
    expect(unread).toMatchObject({ write: true, state: "error" });
    expect((unread as { description: string }).description).toContain("ledger not read: the comments could not be listed");
    const none = answeredStatus({ trigger: "reply", threads: [], head: { completedConclusions: ["success"], roundMeasured: false }, headSha: HEAD });
    expect((none as { description: string }).description).toContain("no measured round");
  });

  test("a ledger comment that cannot be parsed says so too", () => {
    const broken = { ...LEDGER(HEAD), body: "<!-- rungate:ai-review-ledger:v1 -->\n```json\n{ not json\n```" };
    const r = runScript({ threads: answered(), runs: ranOk, comments: [[broken]], trigger: "reply" });
    expect(r.status).toMatchObject({ state: "error" });
    expect(r.status!.description).toContain("ledger not read");
  });
});

// #3796: a merge of main that leaves the diff unchanged moves the head, and the
// #3585 skip step writes no round for it; it records its own run id on the
// round it repeats. The head is covered when a successful run on it is on a
// measured round's `unchanged` list, and on no other evidence.
describe("ai-review-answered: a head skipped for an unchanged diff is covered by the earlier round (#3796)", () => {
  const SKIPPED_RUN = 9001;
  const ranSkipped = { workflow_runs: [{ id: SKIPPED_RUN, name: "AI Review", status: "completed", conclusion: "success" }] };
  const ledgerOf = (round: Record<string, unknown>) => ({
    id: 1,
    body:
      "<!-- rungate:ai-review-ledger:v1 -->\n```json\n" +
      JSON.stringify({ rounds: [{ round: 1, sha: OLD, findings: [], verdict: "pass", ...round }] }) +
      "\n```",
    user: { login: "github-actions[bot]", type: "Bot" },
  });

  test("the skipped run's id on a measured round is success, not 'no measured round'", () => {
    const r = runScript({
      threads: graphqlThreads([]),
      runs: ranSkipped,
      comments: [[ledgerOf({ unchanged: [String(SKIPPED_RUN)] })]],
      trigger: "review",
    });
    expect(r.status).toMatchObject({ state: "success", context: AI_REVIEW_ANSWERED_CONTEXT });
  });

  test("control: the same run with the id on no round (the diff changed, or the record never landed) is still error", () => {
    const r = runScript({
      threads: graphqlThreads([]),
      runs: ranSkipped,
      comments: [[ledgerOf({ unchanged: ["1234"] })]],
      trigger: "review",
    });
    expect(r.status).toMatchObject({ state: "error" });
    expect(r.status!.description).toContain("no review ran");
  });

  test("control: a round with no `unchanged` list covers only its own head", () => {
    const r = runScript({ threads: graphqlThreads([]), runs: ranSkipped, comments: [[ledgerOf({})]], trigger: "review" });
    expect(r.status).toMatchObject({ state: "error" });
  });

  test("an unmeasured round carrying the id covers nothing", () => {
    const r = runScript({
      threads: graphqlThreads([]),
      runs: ranSkipped,
      comments: [[ledgerOf({ findings: null, unchanged: [String(SKIPPED_RUN)] })]],
      trigger: "review",
    });
    expect(r.status).toMatchObject({ state: "error" });
  });

  test("a covered head still holds an unanswered finding", () => {
    const r = runScript({
      threads: graphqlThreads([finding("Open")]),
      runs: ranSkipped,
      comments: [[ledgerOf({ unchanged: [String(SKIPPED_RUN)] })]],
      trigger: "review",
    });
    expect(r.status).toMatchObject({ state: "failure" });
  });

  test("headCovered: own sha, or a successful run id on a measured round; nothing else", () => {
    const own = { sha: HEAD, measured: true };
    const carried = { sha: OLD, measured: true, unchangedRuns: ["7"] };
    expect(headCovered([own], HEAD, [])).toBe(true);
    expect(headCovered([carried], HEAD, ["7"])).toBe(true);
    expect(headCovered([carried], HEAD, ["8"])).toBe(false);
    expect(headCovered([carried], HEAD, [])).toBe(false);
    expect(headCovered([{ ...carried, measured: false }], HEAD, ["7"])).toBe(false);
  });

  // #4969: a head AI Review passed by the override-label waiver measured no round.
  describe("the override waiver covers a head with no measured round", () => {
    const LABEL = AI_REVIEW_OVERRIDE_LABEL;
    const answered = [finding("Done", { replies: [person("fixed")] })];
    // The shape fleetglass #2003's round 9 had: on the head's sha, findings null.
    const unmeasuredOwn = { sha: HEAD, measured: false };
    const repeated = { sha: OLD, measured: false, unchangedRuns: ["7"] };

    test("waived, unchanged-diff route, run success: success, naming the waiver", () => {
      const waived = headWaived([repeated], HEAD, ["7"], [LABEL]);
      expect(waived).toBe(true);
      const d = answeredStatus({
        trigger: "review",
        threads: answered,
        head: { completedConclusions: ["success"], roundMeasured: false, waived },
        headSha: HEAD,
      });
      expect(d.write && d.state).toBe("success");
      expect(d.write && d.description).toContain(LABEL);
      expect(d.write && d.description).toContain("waiver");
      expect(headWaived([unmeasuredOwn], HEAD, ["9"], [LABEL])).toBe(true);
    });

    test("no waiver, run success, no measured round: the error stays, word for word", () => {
      expect(headWaived([unmeasuredOwn], HEAD, ["9"], [])).toBe(false);
      expect(headWaived([unmeasuredOwn], HEAD, ["9"], ["bug"])).toBe(false);
      const d = answeredStatus({ trigger: "review", threads: answered, head: { completedConclusions: ["success"], roundMeasured: false, waived: false }, headSha: HEAD });
      expect(d).toEqual({
        write: true,
        state: "error",
        description:
          "AI Review ended success but no review ran (no measured round). Push an unchanged-diff commit; a re-run replays the same merge commit.",
      });
    });

    test("the label present but the run ended failure: still not covered", () => {
      // readHead gathers success run ids only, so a failed run yields none.
      expect(headWaived([unmeasuredOwn], HEAD, [], [LABEL])).toBe(false);
      const d = answeredStatus({ trigger: "review", threads: answered, head: { completedConclusions: ["failure"], roundMeasured: false, waived: true }, headSha: HEAD });
      expect(d.write && d.state).toBe("error");
      expect(d.write && d.description).not.toContain("waiver");
    });

    // The script reads the label itself: these run it against a stub gh.
    const WAIVED_RUN = 9100;
    const runOf = (conclusion: string) => ({ workflow_runs: [{ id: WAIVED_RUN, name: "AI Review", status: "completed", conclusion }] });
    const ledgerWith = (sha: string) => ({
      id: 1,
      body:
        "<!-- rungate:ai-review-ledger:v1 -->\n```json\n" +
        JSON.stringify({ rounds: [{ round: 9, sha, findings: null, verdict: null }] }) +
        "\n```",
      user: { login: "github-actions[bot]", type: "Bot" },
    });
    const script = (o: { conclusion?: string; labels?: string[] | "fail"; ledgerSha?: string | null }) =>
      runScript({
        threads: graphqlThreads([]),
        runs: runOf(o.conclusion ?? "success"),
        comments: o.ledgerSha === null ? [[]] : [[ledgerWith(o.ledgerSha ?? HEAD)]],
        trigger: "review",
        labels: o.labels,
      });

    test("the script: label on the pull request, run success, head on an unmeasured round: success naming the waiver", () => {
      const r = script({ labels: ["bug", LABEL] });
      expect(r.status).toMatchObject({ state: "success", context: AI_REVIEW_ANSWERED_CONTEXT });
      expect(r.status!.description).toContain(LABEL);
    });

    test("the script: no label is the old error, word for word", () => {
      const r = script({ labels: ["bug"] });
      expect(r.status).toMatchObject({ state: "error" });
      expect(r.status!.description).toContain("AI Review ended success but no review ran (no measured round).");
    });

    test("the script: the label with the run ended failure is not covered", () => {
      const r = script({ conclusion: "failure", labels: [LABEL] });
      expect(r.status).toMatchObject({ state: "error" });
      expect(r.status!.description).not.toContain("waiver");
    });

    test("the script: the label, but the head is on no round (a later changed-diff head): not covered", () => {
      expect(script({ labels: [LABEL], ledgerSha: OLD }).status).toMatchObject({ state: "error" });
      expect(script({ labels: [LABEL], ledgerSha: null }).status).toMatchObject({ state: "error" });
    });

    test("the script: a label listing that fails is an unread head, not a waiver and not 'no round'", () => {
      const r = script({ labels: "fail" });
      expect(r.status).toMatchObject({ state: "error" });
      expect(r.status!.description).toContain("labels could not be listed");
    });

    test("waived earlier, but a later head with a changed diff and no round: not covered", () => {
      // The label is standing, so it is not enough alone: the head needs a round.
      const earlier = { sha: OLD, measured: false };
      expect(headWaived([earlier], HEAD, ["9"], [LABEL])).toBe(false);
      expect(headWaived([], HEAD, ["9"], [LABEL])).toBe(false);
    });
  });

  test("the ledger key the reader uses is the field the skip step writes", () => {
    expect(AI_REVIEW_LEDGER_UNCHANGED_KEY).toBe(AI_REVIEW_LEDGER_UNCHANGED_FIELD);
  });
});

describe("ai-review-answered: a refused class-finding reply names the form it wants (#3796)", () => {
  test("a class thread with no population reply: the description carries the form", () => {
    const d = answeredStatus({
      trigger: "review",
      threads: [finding("Same bug in every handler", { classOf: 4, replies: [person("fixed the one line")] })],
      head: COVERED,
      headSha: HEAD,
    });
    expect(d.write && d.state).toBe("failure");
    expect(d.write && d.description).toContain(AI_REVIEW_POPULATION_REPLY_FORM);
    expect(d.write && d.description.length).toBeLessThanOrEqual(AI_REVIEW_ANSWERED_DESCRIPTION_MAX);
  });

  test("with plain unanswered threads too, the count covers all and the population thread is counted apart (#3848)", () => {
    const d = answeredStatus({
      trigger: "review",
      threads: [finding("Plain one"), finding("Plain two"), finding("Class bug", { classOf: 4, replies: [person("fixed")] })],
      head: COVERED,
      headSha: HEAD,
    });
    expect(d.write && d.description).toContain("3 thread(s) owe a reply, 1 needs population:");
  });

  test("control: a plain unanswered thread does not claim a population form", () => {
    const d = answeredStatus({ trigger: "review", threads: [finding("Open")], head: COVERED, headSha: HEAD });
    expect(d.write && d.description).not.toContain("population");
  });
});

// #4857: a keyed reply (`<Word> (finding <digest>): <reason>`) answers the thread as a plain reply does.
describe("ai-review-answered: a keyed reply answers the thread (#4857)", () => {
  const keyed = "Intentional (finding 0123456789ab): meant";
  test("a person's keyed reply leaves the thread owing nothing; the same reply from a bot still owes", () => {
    const answered = owedReplies([finding("Shared", { replies: [person(keyed)] })]);
    expect(answered.status === "MEASURED" && answered.owing).toEqual([]);
    const byBot = owedReplies([finding("Shared", { replies: [bot(keyed)] })]);
    expect(byBot.status === "MEASURED" && byBot.owing.map(o => o.form)).toEqual(["reply"]);
  });
});

// #4866: a thread owes a reply until every finding it holds is named by a keyed reply, or a plain reply exists.
describe("ai-review-answered: a keyed reply answers only the finding it names (#4866)", () => {
  const two = (replies: AnsweredThread["replies"]): AnsweredThread => {
    const marker = (t: string) => `<!-- ${AI_REVIEW_THREAD_KEY_MARKER} ${Buffer.from(t).toString("base64")} -->`;
    return { body: `**blocking** — A\n\n${marker("A")}\n${marker("B")}`, replies, commitOid: HEAD };
  };
  const [A, B] = [findingId("A"), findingId("B")];
  const owing = (t: AnsweredThread) => {
    const r = owedReplies([t]);
    return r.status === "MEASURED" ? r.owing : null;
  };

  test("one keyed reply still owes the other finding; naming it too clears the thread", () => {
    const one = owing(two([person(`Fixed (finding ${A}): ok`)]));
    expect(one?.map(o => [o.form, o.unnamed])).toEqual([["reply", [B]]]);
    expect(owing(two([person(`Fixed (finding ${A}): ok`), person(`Wrong (finding ${B}): r`)]))).toEqual([]);
  });

  test("one plain reply clears it, alone or beside a keyed one", () => {
    expect(owing(two([person("Fixed: ok")]))).toEqual([]);
    expect(owing(two([person(`Fixed (finding ${A}): ok`), person("Intentional: all of it")]))).toEqual([]);
  });

  test("a bot's keyed reply names nothing, and a digest the thread lacks names nothing", () => {
    expect(owing(two([bot(`Fixed (finding ${A}): ok`)]))?.map(o => o.unnamed)).toEqual([undefined]);
    expect(owing(two([person(`Fixed (finding ${A}): ok`), person("Fixed (finding 0123456789ab): x")]))?.map(o => o.unnamed)).toEqual([[B]]);
  });

  test("a split reply names the finding it carries after the issue number, and no other", () => {
    const one = owing(two([person(`Intentional: split to #4 (finding ${A}): later`)]));
    expect(one?.map(o => o.unnamed)).toEqual([[B]]);
    expect(owing(two([person(`Intentional: split to #4 (finding ${A}): later`), person(`Wrong (finding ${B}): r`)]))).toEqual([]);
  });

  test("findingsUnanswered lists the half-answered thread", () => {
    const u = findingsUnanswered([two([person(`Fixed (finding ${A}): ok`)])]);
    expect(u.status === "MEASURED" && u.unanswered.length).toBe(1);
  });

  test("this module's reading of a keyed reply is lib/finding-reply-disposition's", () => {
    for (const body of [`Fixed (finding ${A}): ok`, `**Wrong** (finding ${B.toUpperCase()}): r`, "Fixed: plain"]) {
      const expected = replyNamedFinding(body);
      const read = owing(two([person(body)]));
      expect(expected === null ? read : read?.map(o => o.unnamed)).toEqual(expected === null ? [] : [[A, B].filter(d => d !== expected)]);
    }
  });
});


describe("ai-review-answered: the scaffold owns it", () => {
  test("the file is an owned file", () => {
    expect(OWNED_FILES.some(f => f.path === `.github/workflows/${AI_REVIEW_ANSWERED_WORKFLOW_FILE}`)).toBe(true);
  });
});

// #3848 works toward the answer rule CRC-B8 states: one decision, read three ways. `owedReplies` is built from
// `findingsUnanswered` and `populationOwed` and from nothing else, so the
// status, the job log and `ai-review-reply --list` cannot disagree.
describe("ai-review-answered: owedReplies names each owing thread and the form it needs (#3848)", () => {
  const sev = (severity: string) => `\n<!-- ${AI_REVIEW_THREAD_SEVERITY_MARKER} ${severity} -->`;
  const threadsABCD = (): AnsweredThread[] => {
    const a = finding("Plain finding");
    const b = finding("Advisory class finding", { classOf: 3 });
    b.body += sev("low");
    const c = finding("Blocking class finding", { classOf: 2, replies: [person("Unimportant: x")] });
    c.body += sev("high");
    const d = finding("Answered class finding", {
      classOf: 2,
      replies: [person("Fixed: x. population: 2 sites, 0 defective — search: y")],
    });
    d.body += sev("high");
    return [a, b, c, d];
  };

  test("A reply, B reply, C population, D left out — with each thread's index", () => {
    const r = owedReplies(threadsABCD());
    expect(r.status).toBe("MEASURED");
    if (r.status !== "MEASURED") return;
    expect(r.owing.map(o => [o.index, o.form])).toEqual([
      [0, "reply"],
      [1, "reply"],
      [2, "population"],
    ]);
  });

  test("the status counts all three and says one needs population", () => {
    const d = answeredStatus({ trigger: "review", threads: threadsABCD(), head: COVERED, headSha: HEAD });
    expect(d.write && d.state).toBe("failure");
    expect(d.write && d.description).toContain("3 thread(s) owe a reply, 1 needs population:");
    expect(d.write && d.description).toContain("rungate ai-review-reply --list");
    expect(d.write && d.description).not.toContain("class thread");
    expect(d.write && d.description.length).toBeLessThanOrEqual(AI_REVIEW_ANSWERED_DESCRIPTION_MAX);
  });

  test("control: with no population thread owing, the status does not name the population form", () => {
    const d = answeredStatus({ trigger: "review", threads: [finding("Open"), finding("Open too")], head: COVERED, headSha: HEAD });
    expect(d.write && d.description).toContain("2 thread(s) owe a reply.");
    expect(d.write && d.description).not.toContain("population");
  });

  test("the readers return the same index and sentence owedReplies carries", () => {
    const threads = threadsABCD();
    const u = findingsUnanswered(threads);
    const p = populationOwed(threads);
    expect(u.status === "MEASURED" && u.owing.map(o => o.index)).toEqual([0]);
    expect(p.status === "MEASURED" && p.owing.map(o => o.index)).toEqual([1, 2]);
    const r = owedReplies(threads);
    expect(r.status === "MEASURED" && r.owing[0]!.sentence).toBe(u.status === "MEASURED" ? u.unanswered[0] : "?");
  });

  test("an unread thread alone is UNMEASURED, never an empty list", () => {
    const t = finding("Unread");
    const r = owedReplies([{ ...t, replies: undefined }]);
    expect(r.status).toBe("UNMEASURED");
  });

  test("the job log prints every owing thread: id, path:line, first line, form", () => {
    const threads = threadsABCD();
    const out = runScript({
      threads: graphqlThreads(threads),
      runs: { workflow_runs: [{ name: "AI Review", status: "completed", conclusion: "success" }] },
      comments: [LEDGER(HEAD)],
      trigger: "review",
    }).out;
    expect(out).toContain("T0 a.ts:3 Plain finding reply");
    expect(out).toContain("T1 a.ts:3 Advisory class finding reply");
    expect(out).toContain("T2 a.ts:3 Blocking class finding population");
    expect(out).not.toContain("T3 ");
  });
});

/**
 * CRC-B18 (ADR-048): a finding thread whose cited line text is gone at the head
 * is answered by the commit that removed it.
 *
 * Covers CRC-B18 (CODE-REVIEW-CONVERGENCE-SPEC.md). Every refusal sits beside
 * a control that differs only in what the reader says about the cited line.
 */
const CITED = "const stale = readCache(path);";
const COMMIT_FIX = "c".repeat(40);

/** A finding thread posted under a real key: file, the cited line's text, summary. */
function keyed(text: string = CITED): AnsweredThread {
  const key = `a.ts\u0000t:${text.trim().toLowerCase()}\u0000the cache read is stale`;
  return {
    body: `**blocking** — The cache read is stale\n\n<!-- ${AI_REVIEW_THREAD_KEY_MARKER} ${Buffer.from(key).toString("base64")} -->`,
    replies: [],
    commitOid: OLD,
  };
}

const decide = (threads: AnsweredThread[], citedText?: Parameters<typeof answeredStatus>[0]["citedText"]) =>
  answeredStatus({ trigger: "review", threads, head: COVERED, headSha: HEAD, citedText });

describe("CRC-B18: the decision counts a removed cited line as an answer", () => {
  test("a thread with no reply whose text is gone is success, naming the removing commit", () => {
    const d = decide([keyed()], () => ({ kind: "gone", commit: COMMIT_FIX }));
    expect(d).toMatchObject({ write: true, state: "success" });
    expect((d as { description: string }).description).toContain(COMMIT_FIX.slice(0, 7));
  });

  test("control: the same thread, text still standing, is failure naming it", () => {
    const d = decide([keyed()], () => ({ kind: "stands" }));
    expect(d).toMatchObject({ write: true, state: "failure" });
    expect((d as { description: string }).description).toContain("The cache read is stale");
  });

  test("a head whose file could not be read leaves the thread unanswered", () => {
    expect(decide([keyed()], () => ({ kind: "unreadable", why: "x" }))).toMatchObject({ state: "failure" });
  });

  test("a key with no text anchor (the reader returns null) leaves the thread unanswered", () => {
    expect(decide([keyed()], () => null)).toMatchObject({ state: "failure" });
  });

  test("with no reader given, only a reply answers, as before", () => {
    expect(decide([keyed()])).toMatchObject({ state: "failure" });
  });

  test("a thread a person replied to is never put to the reader", () => {
    const t = { ...keyed(), replies: [person("fixed in abc")] };
    const d = decide([t], () => {
      throw new Error("the reader must not be asked about an answered thread");
    });
    expect(d).toMatchObject({ state: "success", description: "Every finding thread has a reply from a person." });
  });

  test("the reader is handed the thread's own path, since the key's file part is lowercased", () => {
    const seen: (string | null | undefined)[] = [];
    decide([{ ...keyed(), path: "Lib/Foo.ts" }], (_key, thread) => {
      seen.push(thread.path);
      return { kind: "stands" };
    });
    expect(seen).toEqual(["Lib/Foo.ts"]);
  });

  test("one removed and one standing: failure, and only the standing one is owed", () => {
    const gone = keyed("const gone = 1;");
    const stands = keyed("const stands = 2;");
    const r = owedReplies([gone, stands], (key) =>
      key.includes("const gone") ? { kind: "gone", commit: COMMIT_FIX } : { kind: "stands" },
    );
    expect(r.status === "MEASURED" && r.owing.map(o => o.index)).toEqual([1]);
    expect(r.status === "MEASURED" && r.removed?.map(x => x.index)).toEqual([0]);
  });
});

describe("CRC-B18: the script reads the head's file and the pull request's commits", () => {
  const ranOk = { workflow_runs: [{ name: "AI Review", status: "completed", conclusion: "success" }] };
  const patch = (line: string) => `@@ -1,2 +1,1 @@\n-    ${line}\n context`;
  const base = (over: Partial<NonNullable<Parameters<typeof runScript>[0]["head"]>>) => ({
    files: { "a.ts": "line one\nline two\n" },
    prCommits: [OLD, COMMIT_FIX, HEAD],
    commits: {
      [COMMIT_FIX]: { files: [{ filename: "a.ts", patch: patch(CITED) }] },
      [HEAD]: { files: [] },
    },
    ...over,
  });
  const run = (head: ReturnType<typeof base>, oldGh = false) =>
    runScript({ threads: graphqlThreads([keyed()]), runs: ranOk, comments: [[LEDGER(HEAD)]], trigger: "review", head, oldGh });

  // #4022: the commits read must not ask for `--slurp` either; a gh older than
  // 2.48 refuses it, and the removed-line path would then never run.
  test("a gh with no --slurp still lists the pull request's commits: success naming the removing commit", () => {
    const r = run(base({}), true);
    expect(r.out).not.toContain("unexpected gh call");
    expect(r.status).toMatchObject({ state: "success" });
    expect(r.status!.description).toContain(COMMIT_FIX.slice(0, 7));
  });

  test("text gone at the head, removed by a commit on the pull request: success naming that commit", () => {
    const r = run(base({}));
    expect(r.out).not.toContain("unexpected gh call");
    expect(r.status).toMatchObject({ state: "success" });
    expect(r.status!.description).toContain(COMMIT_FIX.slice(0, 7));
  });

  test("control: the same text still on a line of the file at the head is failure", () => {
    const r = run(base({ files: { "a.ts": `line one\n   ${CITED.toUpperCase()}  \n` } }));
    expect(r.status).toMatchObject({ state: "failure" });
  });

  test("a file that cannot be read at the head is failure, not success and not an error", () => {
    expect(run(base({ files: {} })).status).toMatchObject({ state: "failure" });
  });

  test("text gone but no commit on the pull request is shown to remove it is failure", () => {
    const r = run(base({ commits: { [COMMIT_FIX]: { files: [{ filename: "a.ts", patch: patch("something else") }] }, [HEAD]: { files: [] } } }));
    expect(r.status).toMatchObject({ state: "failure" });
  });

  test("a commit before the thread's own commit is not searched: that removal predates the finding", () => {
    const r = run(base({
      prCommits: [COMMIT_FIX, OLD, HEAD],
      commits: { [COMMIT_FIX]: { files: [{ filename: "a.ts", patch: patch(CITED) }] }, [HEAD]: { files: [] } },
    }));
    expect(r.status).toMatchObject({ state: "failure" });
  });

  test("a thread whose commit is not among the pull request's commits is unanswered, not searched from the first commit", () => {
    const r = run(base({ prCommits: [COMMIT_FIX, HEAD] }));
    expect(r.status).toMatchObject({ state: "failure" });
  });

  test("a finding cited in one file but placed on another is not answered by a removal in the placed file", () => {
    const key = `other/b.ts\u0000t:${CITED.toLowerCase()}\u0000the cache read is stale`;
    const t: AnsweredThread = {
      body: `**blocking** — The cache read is stale\n\n<!-- ${AI_REVIEW_THREAD_KEY_MARKER} ${Buffer.from(key).toString("base64")} -->`,
      replies: [],
      commitOid: OLD,
      path: "a.ts",
    } as AnsweredThread;
    const r = runScript({
      threads: graphqlThreads([t]), runs: ranOk, comments: [[LEDGER(HEAD)]], trigger: "review", head: base({}),
    });
    expect(r.status).toMatchObject({ state: "failure" });
  });

  test("a removed line that itself begins with -- (a SQL comment) is found", () => {
    const sql = "-- drop the cache";
    // The patch line for a removed `-- drop the cache` is `--- drop the cache`: no space after the sign.
    const r = runScript({
      threads: graphqlThreads([keyed(sql)]), runs: ranOk, comments: [[LEDGER(HEAD)]], trigger: "review",
      head: { ...base({}), commits: { [COMMIT_FIX]: { files: [{ filename: "a.ts", patch: `@@ -1,2 +1,1 @@\n-${sql}\n context` }] }, [HEAD]: { files: [] } } },
    });
    expect(r.status).toMatchObject({ state: "success" });
  });

  test("the file is read at the thread's own path, not at the key's lowercased file part", () => {
    const key = `A.TS\u0000t:${CITED.toLowerCase()}\u0000the cache read is stale`;
    const t: AnsweredThread = {
      body: `**blocking** — The cache read is stale\n\n<!-- ${AI_REVIEW_THREAD_KEY_MARKER} ${Buffer.from(key).toString("base64")} -->`,
      replies: [],
      commitOid: OLD,
    };
    const r = runScript({
      threads: graphqlThreads([t]), runs: ranOk, comments: [[LEDGER(HEAD)]], trigger: "review", head: base({}),
    });
    expect(r.status).toMatchObject({ state: "success" });
  });

  test("a commit whose files cannot be read leaves the thread unanswered", () => {
    const r = run(base({ commits: { [COMMIT_FIX]: {}, [HEAD]: { files: [] } } }));
    expect(r.status).toMatchObject({ state: "failure" });
  });

  test("a removal in another file is not this file's removal", () => {
    const r = run(base({ commits: { [COMMIT_FIX]: { files: [{ filename: "b.ts", patch: patch(CITED) }] }, [HEAD]: { files: [] } } }));
    expect(r.status).toMatchObject({ state: "failure" });
  });
});

/**
 * Covers CRC-B19 (CODE-REVIEW-CONVERGENCE-SPEC.md): after a reply with no new
 * push, `ai-review-answered` reads the head's latest measured round from the
 * ledger and counts the reply, and says "no measured round" only when the
 * ledger holds no measured round for that head. The ledger below is modelled on
 * fleetglass PR #222's of 2026-12-07 (synthetic shas): a round on an earlier
 * head and two on the reviewed head, an attempt and its re-run. The two cases
 * that decide a covered head run with `oldGh`, a `gh` that refuses `--slurp`
 * (the cause on #222, #4022), so putting the flag back turns them red.
 */
describe("CRC-B19: a reply with no new push is counted against the head's latest measured round", () => {
  const ranOk = { workflow_runs: [{ id: 47895999887, name: "AI Review", status: "completed", conclusion: "success" }] };
  const ledgerOf = (rounds: unknown[]) => ({
    id: 1,
    body: `<!-- rungate:ai-review-ledger:v1 -->\n\`\`\`json\n${JSON.stringify({ truncated: 0, rounds })}\n\`\`\``,
    user: { login: "github-actions[bot]", type: "Bot" },
  });
  const round = (sha: string, n: number, findings: unknown = []) => ({ round: n, sha, findings, verdict: "BLOCK" });
  const infoThread = (replies: AnsweredThread["replies"]): AnsweredThread => ({
    body: `**info** — A pre-existing comparator\n\n<!-- ${AI_REVIEW_THREAD_SEVERITY_MARKER} info -->\n\n<!-- ${AI_REVIEW_THREAD_KEY_MARKER} ${Buffer.from("i").toString("base64")} -->`,
    replies,
    commitOid: HEAD,
  });
  const twoRounds = [round(OLD, 1), round(HEAD, 2), round(HEAD, 2)];

  test("every thread replied to: success, never \"no measured round\"", () => {
    const r = runScript({
      threads: graphqlThreads([finding("A", { replies: [person("Fixed in abc1234")] }), finding("B", { replies: [person("Intentional: x")] })]),
      runs: ranOk,
      comments: [[ledgerOf(twoRounds)]],
      trigger: "reply",
      oldGh: true,
    });
    expect(r.out).not.toContain("unexpected gh call");
    expect(r.status).toMatchObject({ state: "success", context: AI_REVIEW_ANSWERED_CONTEXT });
    expect(r.status!.description).not.toContain("no measured round");
  });

  test("one thread still unreplied: failure naming the count, not error", () => {
    const r = runScript({
      threads: graphqlThreads([finding("A", { replies: [person("Fixed in abc1234")] }), finding("B")]),
      runs: ranOk,
      comments: [[ledgerOf(twoRounds)]],
      trigger: "reply",
    });
    expect(r.status).toMatchObject({ state: "failure" });
    expect(r.status!.description).toContain("1 thread(s) owe a reply");
  });

  test("a later measured round counts when an earlier round on the same head was not measured", () => {
    const r = runScript({
      threads: graphqlThreads([finding("A", { replies: [person("Fixed in abc1234")] })]),
      runs: ranOk,
      comments: [[ledgerOf([round(HEAD, 2, null), round(HEAD, 2)])]],
      trigger: "reply",
    });
    expect(r.status).toMatchObject({ state: "success" });
  });

  test("the ledger on a later page of comments is read the same way", () => {
    const r = runScript({
      threads: graphqlThreads([finding("A", { replies: [person("Fixed in abc1234")] })]),
      runs: ranOk,
      comments: [[{ id: 2, body: "a human comment", user: { login: "someone", type: "User" } }], [ledgerOf(twoRounds)]],
      trigger: "reply",
      oldGh: true,
    });
    expect(r.status).toMatchObject({ state: "success" });
  });

  test("\"no measured round\" is reported when the ledger holds none for the head", () => {
    const other = runScript({
      threads: graphqlThreads([finding("A", { replies: [person("ok")] })]),
      runs: ranOk,
      comments: [[ledgerOf([round(OLD, 1)])]],
      trigger: "reply",
    });
    expect(other.status).toMatchObject({ state: "error" });
    expect(other.status!.description).toContain("no measured round");
    const unmeasured = runScript({
      threads: graphqlThreads([finding("A", { replies: [person("ok")] })]),
      runs: ranOk,
      comments: [[ledgerOf([round(HEAD, 1, null)])]],
      trigger: "reply",
    });
    expect(unmeasured.status).toMatchObject({ state: "error" });
    expect(unmeasured.status!.description).toContain("no measured round");
  });

  test("a ledger that could not be read is named as unread, not as holding no round", () => {
    const r = runScript({
      threads: graphqlThreads([finding("A", { replies: [person("ok")] })]),
      runs: ranOk,
      comments: [[ledgerOf(twoRounds)]],
      trigger: "reply",
      commentsFail: true,
    });
    expect(r.status).toMatchObject({ state: "error" });
    expect(r.status!.description).toContain("ledger not read");
    expect(r.status!.description).not.toContain("no measured round");
  });

  test("a thread of info severity is never error: unreplied it is failure, replied it is success", () => {
    const owed = runScript({
      threads: graphqlThreads([infoThread([])]),
      runs: ranOk,
      comments: [[ledgerOf(twoRounds)]],
      trigger: "reply",
    });
    expect(owed.status).toMatchObject({ state: "failure" });
    expect(owed.status!.description).toContain("1 thread(s) owe a reply");
    const answered = runScript({
      threads: graphqlThreads([infoThread([person("Unimportant: pre-existing")])]),
      runs: ranOk,
      comments: [[ledgerOf(twoRounds)]],
      trigger: "reply",
    });
    expect(answered.status).toMatchObject({ state: "success" });
  });
});
