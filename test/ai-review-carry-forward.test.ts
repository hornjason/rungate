/**
 * #1381 — the walker. `lib/ai-review-rounds.ts` has exported
 * `readLedger → priorFindings → carryForward → noRepeatsInstruction` since
 * #1351 and nothing called any of them: the ledger had a writer and a reader
 * and no walker, and the reviewer's prompt said so out loud until #1351
 * removed the sentence and left the behaviour. A finding re-posted on every
 * round is arithmetically an extra round, and the tail is where this gate's
 * cost is.
 *
 * ## What these cases are written against
 *
 * Not *"carry-forward works"*. A case asserting only that a finding gets
 * carried is green against a walker that carries resolved findings, against
 * one that carries on an unreadable ledger, and against one that cannot tell
 * a re-emission from a new finding. The property is **the three states stay
 * distinguishable**, and the row that makes the rest mean anything is the
 * DROP: a recorded anchor that differs from the line now must produce an
 * empty carry, because without it a walker that carries everything
 * unconditionally passes every other row in the file.
 *
 * ## Why they execute the bash
 *
 * The walker is a `run:` block. Asserting on its SOURCE would pass against a
 * script that cannot run at all, and every property here — "an unreadable
 * ledger is not an empty one", "a finding with no anchor is carried" — is a
 * behaviour. Each case spawns the real generated script under `bash -e`,
 * which is what Actions runs it with, against a planted git index and a
 * `curl` that answers from a FILE (a ledger body carries ```json fences, and
 * a fixture routed through a shell makes those command substitution).
 */

import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import {
  AI_REVIEW_ANCHOR_BY_LINE,
  AI_REVIEW_ANCHOR_BY_TEXT,
  AI_REVIEW_ANCHOR_NONE,
  AI_REVIEW_CARRY_ABSENT,
  AI_REVIEW_CARRY_BASENAME,
  AI_REVIEW_CARRY_MARK,
  AI_REVIEW_CARRY_MAX_PAGES,
  AI_REVIEW_CARRY_PATH_VAR,
  AI_REVIEW_CHANGED_FILES_PATH_VAR,
  AI_REVIEW_CARRY_READ,
  AI_REVIEW_CARRY_STATE_KEY,
  AI_REVIEW_CARRY_STEP_ID,
  AI_REVIEW_FANOUT_STEP_ID,
  AI_REVIEW_CARRY_UNMEASURED,
  AI_REVIEW_EVENT_VAR,
  AI_REVIEW_FINDINGS_DIR_OUTPUT,
  AI_REVIEW_GRAPHQL_VAR,
  AI_REVIEW_FINDINGS_KEY,
  AI_REVIEW_LEDGER_API_VAR,
  AI_REVIEW_LEDGER_BOT_LOGIN,
  AI_REVIEW_LEDGER_IDENTITY_V1,
  AI_REVIEW_LEDGER_MARKER,
  AI_REVIEW_LEDGER_PR_VAR,
  AI_REVIEW_LEDGER_REPO_VAR,
  AI_REVIEW_LEDGER_ROUNDS_FIELD,
  AI_REVIEW_LEDGER_SNAPSHOT_BASENAME,
  AI_REVIEW_LEDGER_SNAPSHOT_PATH_VAR,
  AI_REVIEW_LEDGER_TEXT_FIELD,
  AI_REVIEW_LEDGER_TOKEN_VAR,
  AI_REVIEW_PREPARE_STEP_ID,
  AI_REVIEW_RUN_STEP_ID,
  AI_REVIEW_SNAPSHOT_ROUND_KEY,
  AI_REVIEW_SNAPSHOT_ROUND_VAR,
  AI_REVIEW_THREADS_BASENAME,
  AI_REVIEW_THREADS_PATH_VAR,
  buildCarryScript,
  AI_REVIEW_PROMPT_PATH_EXPRESSIONS,
  buildReviewPrompt,
} from "../lib/scaffold/ai-review-step.ts";
import { closureText } from "./helpers/ai-review-scaffold-modules";
// The READER of the file this step writes. Imported so the two sides of the
// snapshot's format are held together by a test rather than by two authors
// agreeing — the writer is bash and the reader is TypeScript, which is the
// arrangement #1568 was.
import {
  priorKeysFrom,
} from "../lib/ai-review-suppression.ts";
import { threadBody } from "../lib/scaffold/ai-review-findings.ts";
import { findingId } from "../lib/ai-review-split";
import {
  AI_REVIEW_LEDGER_COMMENT_MARKER,
  AI_REVIEW_LEDGER_FINDING_TEXT,
  AI_REVIEW_LEDGER_IDENTITY,
  AI_REVIEW_LEDGER_ROUNDS_KEY,
  type CarriedFinding,
  carryForward,
  carryKey,
  priorFindings,
  readLedger,
} from "../lib/ai-review-rounds.ts";

setDefaultTimeout(60_000);

const ROOT = join(import.meta.dir, "..");
const WORKFLOW = join(ROOT, ".github", "workflows", "ai-review.yml");

function botComment(id: number, body: string) {
  return { id, user: { type: "Bot", login: AI_REVIEW_LEDGER_BOT_LOGIN }, body };
}

/** A ledger comment body in the shape the writer emits. */
function ledgerBody(payload: unknown): string {
  return [
    AI_REVIEW_LEDGER_MARKER,
    "### AI review findings ledger",
    "",
    "```json",
    JSON.stringify(payload),
    "```",
  ].join("\n");
}

function windowBody(rounds: unknown[]): string {
  return ledgerBody({ [AI_REVIEW_LEDGER_ROUNDS_FIELD]: rounds });
}

/** One recorded round, stamped with the identity rule the reader knows. */
function round(n: number, findings: unknown, identity: string = AI_REVIEW_LEDGER_IDENTITY_V1) {
  return { at: `t${n}`, sha: `sha${n}`, run: `run-${n}`, attempt: "1", identity, round: n, [AI_REVIEW_FINDINGS_KEY]: findings };
}

interface Rig {
  /** The comment list the GET answers with. `null` makes the GET FAIL. */
  list?: unknown[] | null;
  /** Per-page answers, for the pagination cases. */
  pages?: unknown[][];
  /** A raw body, for the shapes `JSON.stringify` cannot express. */
  listRaw?: string;
  /** Files planted in the checkout AND added to its index. */
  files?: Record<string, string>;
  /** Environment overrides. */
  env?: Record<string, string>;
  /** A mutant in place of the real script. */
  script?: string;
  /** Suppress writing the carry path into the environment. */
  noPath?: boolean;
  /** Suppress writing the ledger-snapshot path into the environment (#1586). */
  noSnapshotPath?: boolean;
  /**
   * AC-1. The review threads the GraphQL POST answers with, as pages. A
   * `null` makes the POST FAIL, which is the state the adjudicator must read
   * as UNMEASURED rather than as "this pull request has no threads".
   * Undefined serves one empty page, so every pre-existing row still drives
   * the fetch rather than leaving it unexercised.
   */
  threadPages?: Array<Array<{ isResolved: unknown; body: unknown }>> | null;
  /** A raw GraphQL response, for the shapes the helper cannot express. */
  threadsRaw?: string;
  /** Suppress writing the threads path into the environment. */
  noThreadsPath?: boolean;
  /**
   * #4494. The pull request's changed-file list, one path per line, as the
   * "Record the paths this pull request changed" step writes it. Absent leaves
   * `AI_REVIEW_CHANGED_FILES_PATH` unset; `[]` writes an empty file.
   */
  changedFiles?: string[];
}

/** One page of the GraphQL answer, in the shape the query asks for. */
function graphqlPage(
  nodes: Array<{ isResolved: unknown; body: unknown }>,
  endCursor: string | null,
): string {
  return JSON.stringify({
    data: {
      repository: {
        pullRequest: {
          reviewThreads: {
            pageInfo: { hasNextPage: endCursor !== null, endCursor },
            nodes: nodes.map(n => ({
              isResolved: n.isResolved,
              comments: { nodes: [{ body: n.body }] },
            })),
          },
        },
      },
    },
  });
}

interface Carried {
  round: number | string;
  file: string;
  line: string;
  severity: string;
  summary: string;
  /** #3971: the `[finding id …]` the line ends in, absent when the step stamped none. */
  id?: string;
}

function runCarry(rig: Rig = {}) {
  const dir = mkdtempSync(join(tmpdir(), "ai-review-carry-"));
  try {
    const bin = join(dir, "bin");
    mkdirSync(bin);
    const argvPath = join(dir, "curl-argv.txt");

    const list = rig.list === undefined ? [] : rig.list;
    const listPath = join(dir, "list.json");
    if (list !== null) writeFileSync(listPath, JSON.stringify(list));
    if (rig.listRaw !== undefined) writeFileSync(listPath, rig.listRaw);
    if (rig.pages !== undefined) {
      rig.pages.forEach((p, i) => writeFileSync(join(dir, `page-${i + 1}.json`), JSON.stringify(p)));
    }

    // The GraphQL answers, one file per page, selected by the CURSOR the
    // step sends — so a step that forgot to page, or paged with the wrong
    // cursor, serves page 1 twice and the count comes back wrong.
    const threadPages = rig.threadPages === undefined ? [[]] : rig.threadPages;
    if (threadPages !== null) {
      threadPages.forEach((nodes, i) => {
        const last = i === threadPages.length - 1;
        writeFileSync(
          join(dir, `gql-${i === 0 ? "first" : `c${i}`}.json`),
          rig.threadsRaw !== undefined && last
            ? rig.threadsRaw
            : graphqlPage(nodes, last ? null : `c${i + 1}`),
        );
      });
    }

    const curl = [
      "#!/usr/bin/env bash",
      `printf '%s\\n' "$@" >> ${JSON.stringify(argvPath)}`,
      // The GraphQL POST, told apart by its URL the way the real endpoint is.
      'is_gql=no',
      'for a in "$@"; do case "$a" in *graphql*) is_gql=yes;; esac; done',
      'if [ "$is_gql" = yes ]; then',
      ...(threadPages === null
        ? ["  exit 22"]
        : [
            "  cur=first",
            `  body=""`,
            `  prev=""`,
            `  for a in "$@"; do if [ "$prev" = "-d" ]; then body="$a"; fi; prev="$a"; done`,
            // Whitespace stripped first. `jq -n` pretty-prints unless told
            // not to, so a pattern written against the compact spelling
            // would serve page one forever the day somebody drops `-c` —
            // a red that says "pagination is broken" about a request that
            // is still perfectly valid.
            `  body=\$(printf '%s' "$body" | tr -d ' \\n\\t')`,
            `  case "$body" in *'"cursor":"c'*) cur="\${body##*'"cursor":"'}"; cur="\${cur%%\\"*}";; esac`,
            `  f=${JSON.stringify(dir)}/gql-\${cur}.json`,
            '  if [ -f "$f" ]; then cat "$f"; else printf "{}"; fi',
            "  exit 0",
          ]),
      "fi",
      ...(rig.pages === undefined
        ? []
        : [
            "pg=1",
            'for a in "$@"; do case "$a" in *page=*) pg="${a##*page=}"; pg="${pg%%&*}";; esac; done',
            `f=${JSON.stringify(dir)}/page-\${pg}.json`,
            'if [ -f "$f" ]; then cat "$f"; else printf "[]"; fi',
            "exit 0",
          ]),
      list === null && rig.listRaw === undefined ? "exit 22" : `cat ${JSON.stringify(listPath)}`,
    ].join("\n");
    writeFileSync(join(bin, "curl"), `${curl}\n`, { mode: 0o755 });

    // The "checkout". `cwd` is pinned to it for every case, because the
    // walker resolves a finding's `file` relatively and an unpinned cwd
    // would have it reading this repository's own sources.
    const work = join(dir, "work");
    mkdirSync(work);
    for (const [rel, contents] of Object.entries(rig.files ?? {})) {
      const abs = join(work, rel);
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, contents);
    }
    const git = (...args: string[]) =>
      spawnSync("git", args, {
        cwd: work,
        env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" },
        encoding: "utf8",
      });
    git("init", "-q", "-b", "main", ".");
    git("add", "-A");

    const carryPath = join(dir, AI_REVIEW_CARRY_BASENAME);
    const snapshotPath = join(dir, AI_REVIEW_LEDGER_SNAPSHOT_BASENAME);
    const threadsPath = join(dir, AI_REVIEW_THREADS_BASENAME);
    const script = join(dir, "carry.sh");
    writeFileSync(script, rig.script ?? buildCarryScript());

    const env: Record<string, string> = {
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      GITHUB_WORKSPACE: work,
      [AI_REVIEW_LEDGER_PR_VAR]: "77",
      [AI_REVIEW_LEDGER_REPO_VAR]: "o/r",
      [AI_REVIEW_LEDGER_API_VAR]: "https://api.github.test",
      [AI_REVIEW_LEDGER_TOKEN_VAR]: "t",
      [AI_REVIEW_EVENT_VAR]: "pull_request",
      ...rig.env,
    };
    if (rig.noPath !== true) env[AI_REVIEW_CARRY_PATH_VAR] = carryPath;
    if (rig.noSnapshotPath !== true) env[AI_REVIEW_LEDGER_SNAPSHOT_PATH_VAR] = snapshotPath;
    if (rig.noThreadsPath !== true) env[AI_REVIEW_THREADS_PATH_VAR] = threadsPath;
    if (rig.changedFiles !== undefined) {
      const changedPath = join(dir, "changed-files.txt");
      writeFileSync(changedPath, rig.changedFiles.map(p => `${p}\n`).join(""));
      env[AI_REVIEW_CHANGED_FILES_PATH_VAR] = changedPath;
    }
    if (env[AI_REVIEW_GRAPHQL_VAR] === undefined) {
      env[AI_REVIEW_GRAPHQL_VAR] = "https://api.github.test/graphql";
    }
    // The round the snapshot PRECEDES, which the deployed step takes from
    // `steps.ai-review-rounds.outputs.round`. Defaulted here rather than
    // left unset, because unset is its own case (`AC-C7`) and a rig that
    // only ever ran the unset path would have every other row measuring a
    // snapshot no reader accepts.
    if (env[AI_REVIEW_SNAPSHOT_ROUND_VAR] === undefined) {
      env[AI_REVIEW_SNAPSHOT_ROUND_VAR] = "4";
    }

    const r = spawnSync("bash", ["-e", script], {
      cwd: work,
      env,
      encoding: "utf8",
      timeout: 60_000,
    });

    const file = existsSync(carryPath) ? readFileSync(carryPath, "utf8") : null;
    const state =
      file === null
        ? null
        : (file.split("\n")[0]?.replace(`${AI_REVIEW_CARRY_STATE_KEY}=`, "") ?? null);
    // One row per carried finding, parsed back out of the rendering the
    // reviewer actually reads — not out of an intermediate the test alone
    // can see.
    const carried: Carried[] = (file ?? "")
      .split("\n")
      .map(l => /^ {2}- \[round (.+?)\] (.*?):(.*?) \[(.*?)\] — (.*?)(?: \[finding id ([0-9a-f]{12})\])?$/.exec(l))
      .filter((m): m is RegExpExecArray => m !== null)
      .map(m => ({
        round: m[1]!,
        file: m[2]!,
        line: m[3]!,
        severity: m[4]!,
        summary: m[5]!,
        ...(m[6] === undefined ? {} : { id: m[6] }),
      }));
    const argv = existsSync(argvPath)
      ? readFileSync(argvPath, "utf8").split("\n").filter(Boolean)
      : [];
    // `null` for "the step wrote no snapshot" — distinct from `""`, which is
    // a snapshot of an empty body and is a different fact (#1586).
    const snapshot = existsSync(snapshotPath) ? readFileSync(snapshotPath, "utf8") : null;
    // `null` for "the step wrote no thread list", which is the only thing
    // that makes a failed fetch distinguishable from a pull request with no
    // threads — an empty FILE would be the second statement (AC-4).
    const threads = existsSync(threadsPath) ? readFileSync(threadsPath, "utf8") : null;
    return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "", file, state, carried, argv, snapshot, threads };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** A finding as the writer records it, with the anchor it was raised against. */
function recorded(file: string, line: number, summary: string, text?: string) {
  return {
    severity: "high",
    file,
    line,
    summary,
    ...(text === undefined ? {} : { [AI_REVIEW_LEDGER_TEXT_FIELD]: text }),
  };
}

// ── AC-C4 (#1601): an anchor survives an edit elsewhere in the file ──────

/**
 * The live defect, as a fixture.
 *
 * On PR #1597 a `high` raised at `lib/issue-filing-gate.ts:1827` on round 5
 * was absent from rounds 6 and 7, and nothing had been fixed — the agent
 * working the PR said so in its own report. Unrelated edits had shifted the
 * file, so line 1827 now held a comment, the recorded text did not match it,
 * and the finding was classified RESOLVED. The required check reported
 * `CLEAN` over a live blocker, twice.
 *
 * The three branches of the carry rule's `select` were always built to fail
 * TOWARD carrying — a null anchor carries, an unreadable anchor carries —
 * and a successfully read WRONG line was indistinguishable from a genuinely
 * fixed one. That is the single failure-open branch, and it is the one
 * ordinary editing produces on every push.
 *
 * Rows 1 and 3 below are not padding. They are what tells "the rule is
 * broken" from "my harness is broken": a battery in which every row reports
 * `dropped` cannot distinguish a real finding from a probe that never
 * worked, and row 2 is the only row whose value changed in #1601.
 */
describe("AC-C4 (#1601): a finding is anchored by its TEXT, not by a line number", () => {
  const ANCHOR = "  const priorRows = (options.readLedger ?? (() => readLedgerRows()))();";
  const SHIFTED = `// a comment nobody asked for\n// and another\n${ANCHOR}\n`;

  const ledger = (text: string | undefined = ANCHOR) => [
    botComment(5, windowBody([round(5, [recorded("lib/a.ts", 1, "TOCTOU on the cap", text)])])),
  ];

  test("AC-C4: row 1 — an unchanged anchor carries (control)", () => {
    const r = runCarry({ list: ledger(), files: { "lib/a.ts": `${ANCHOR}\n` } });
    expect(r.state).toBe(AI_REVIEW_CARRY_READ);
    expect(r.carried).toHaveLength(1);
  });

  test("AC-C4: row 2 — the anchor SHIFTED by an edit above it still carries", () => {
    // The red this change exists to turn green. The finding is recorded at
    // line 1; two lines are inserted above it, so line 1 now holds an
    // unrelated comment and the text sits at line 3. Nothing was fixed.
    const r = runCarry({ list: ledger(), files: { "lib/a.ts": SHIFTED } });
    expect(r.state).toBe(AI_REVIEW_CARRY_READ);
    expect(
      r.carried,
      "the finding was dropped by an edit above it — #1601, and the check goes CLEAN over it",
    ).toHaveLength(1);
    expect(r.carried[0]!.summary).toBe("TOCTOU on the cap");
  });

  test("AC-C4: row 3 — an unreadable anchor carries (control)", () => {
    // No such file in the checkout, so the path does not resolve at all.
    const r = runCarry({ list: ledger(), files: { "lib/other.ts": "x\n" } });
    expect(r.carried).toHaveLength(1);
  });

  // #4494. A finding whose file left the pull request: absent from this
  // commit's checkout AND not named by the changed-file list. PR #4489's round
  // 2 carried a round-1 finding on a claim file the branch no longer held, and
  // the reviewer posted three threads saying it could not check it.
  test("AC-C4 (#4494): absent from the checkout and unlisted — dropped, and the carry file says so", () => {
    const r = runCarry({
      list: ledger(),
      files: { "lib/other.ts": "x\n" },
      changedFiles: ["lib/other.ts"],
    });
    expect(r.state).toBe(AI_REVIEW_CARRY_READ);
    expect(r.carried, "a finding whose file left the pull request was carried").toHaveLength(0);
    expect(r.file, "the drop left no line in the carry file").toContain("lib/a.ts");
    expect(r.file).toMatch(/^Dropped 1 finding\(s\) /m);
  });

  test("AC-C4 (#4494): absent from the checkout but LISTED — a deletion the pull request still makes carries", () => {
    const r = runCarry({
      list: ledger(),
      files: { "lib/other.ts": "x\n" },
      changedFiles: ["lib/other.ts", "lib/a.ts"],
    });
    expect(r.carried).toHaveLength(1);
    expect(r.file).not.toMatch(/^Dropped /m);
  });

  test("AC-C4 (#4494): absent with no changed-file list carries — missing, empty and unlisted are undecidable", () => {
    const missing = runCarry({ list: ledger(), files: { "lib/other.ts": "x\n" } });
    expect(missing.carried).toHaveLength(1);
    const empty = runCarry({ list: ledger(), files: { "lib/other.ts": "x\n" }, changedFiles: [] });
    expect(empty.carried).toHaveLength(1);
    const unreadable = runCarry({
      list: ledger(),
      files: { "lib/other.ts": "x\n" },
      env: { [AI_REVIEW_CHANGED_FILES_PATH_VAR]: "/nonexistent/changed-files.txt" },
    });
    expect(unreadable.carried).toHaveLength(1);
  });

  test("AC-C4 (#4494): a list the step cannot decide on carries — unreadable, CRLF, quoted, or a path spelled another way", () => {
    const files = { "lib/other.ts": "x\n" };
    const unreadablePath = join(mkdtempSync(join(tmpdir(), "carry-4494-unreadable-")), "changed-files.txt");
    writeFileSync(unreadablePath, "lib/other.ts\n");
    chmodSync(unreadablePath, 0o000);
    const unreadable = runCarry({ list: ledger(), files, env: { [AI_REVIEW_CHANGED_FILES_PATH_VAR]: unreadablePath } });
    expect(unreadable.carried, "a non-empty list that cannot be read is undecidable").toHaveLength(1);
    const crlf = runCarry({ list: ledger(), files, changedFiles: ["lib/other.ts\r", "lib/a.ts\r"] });
    expect(crlf.carried, "a CRLF list cannot be compared by equality").toHaveLength(1);
    const quoted = runCarry({ list: ledger(), files, changedFiles: ["lib/other.ts", '"lib/a b.ts"'] });
    expect(quoted.carried, "a quoted line is a spelling this comparison cannot match").toHaveLength(1);
    for (const spelled of ["./lib/a.ts", "lib//a.ts", "lib/./a.ts"]) {
      const r = runCarry({
        list: [botComment(5, windowBody([round(5, [recorded(spelled, 1, "odd spelling", ANCHOR)])]))],
        files,
        changedFiles: ["lib/other.ts", "lib/a.ts"],
      });
      expect(r.carried, `${spelled} names a listed file`).toHaveLength(1);
    }
  });

  // #4576. The file left, but the finding's text did not: it moved. Dropping it
  // reports a still-true finding as answered.
  test("AC-C4 (#4576): the text moved into a file this pull request ADDS — carried, not dropped", () => {
    const r = runCarry({
      list: ledger(),
      files: { "lib/c.ts": `// moved\n  ${ANCHOR}  \n`, "lib/other.ts": "x\n" },
      changedFiles: ["lib/other.ts", "lib/c.ts"],
    });
    expect(r.carried, "a finding whose text moved into an added file was dropped").toHaveLength(1);
    expect(r.file).not.toMatch(/^Dropped /m);
  });

  test("AC-C4 (#4576): the base branch RENAMED the file — the text is live at the new path, so it carries", () => {
    // The rename is on the base side: the new path is in the checkout and the
    // pull request's own diff names neither path.
    const r = runCarry({
      list: ledger(),
      files: { "lib/renamed.ts": `${ANCHOR.toUpperCase().replace(/ +/g, "   ")}\n`, "lib/other.ts": "x\n" },
      changedFiles: ["lib/other.ts"],
    });
    expect(r.carried, "a finding whose file the base renamed was dropped").toHaveLength(1);
  });

  test("AC-C4 (#4576): text found NOWHERE still drops, and the carry file names it", () => {
    const r = runCarry({
      list: ledger(),
      files: { "lib/c.ts": "something else entirely\n", "lib/other.ts": "x\n" },
      changedFiles: ["lib/other.ts", "lib/c.ts"],
    });
    expect(r.carried).toHaveLength(0);
    expect(r.file).toMatch(/^Dropped 1 finding\(s\) .*lib\/a\.ts/m);
  });

  test("AC-C4 (#4576): a finding with no recorded text on a file that left CARRIES: nothing to follow, so undecidable", () => {
    const r = runCarry({
      list: [botComment(5, windowBody([round(5, [recorded("lib/a.ts", 1, "no anchor")])]))],
      files: { "lib/other.ts": "x\n" },
      changedFiles: ["lib/other.ts"],
    });
    expect(r.carried).toHaveLength(1);
  });

  test("AC-C4 (#4494): an unsafe path carries: it is undecidable, not absent", () => {
    const unsafe = (file: string) => [
      botComment(5, windowBody([round(5, [recorded(file, 1, "odd path", ANCHOR)])])),
    ];
    for (const file of ["/etc/hosts-4494-absent", "../4494-absent.ts", "-4494-absent.ts", "lib/4494-absent.ts:12", "lib/4494-absent/"]) {
      const r = runCarry({ list: unsafe(file), files: { "lib/other.ts": "x\n" }, changedFiles: ["lib/other.ts"] });
      expect(r.carried, `${file} left the pull request by spelling alone`).toHaveLength(1);
    }
  });

  test("AC-C4: the premise — row 2's fixture really does move the cited line", () => {
    // #500's shape: without this, row 2 is satisfied by a fixture in which
    // nothing shifted and the case stops being about anything.
    const lines = SHIFTED.split("\n");
    expect(lines[0], "line 1 still holds the anchor, so nothing shifted").not.toBe(ANCHOR);
    expect(lines.indexOf(ANCHOR), "the anchor is not in the shifted file at all").toBe(2);
  });

  test("AC-C4: text that is GONE is still resolved — the drop did not stop deciding", () => {
    // The direction this must not be wrong in. Content-addressing must not
    // become "carry everything": a count of zero is the one route to
    // resolved and it has to stay reachable, or every finding is immortal.
    const r = runCarry({ list: ledger(), files: { "lib/a.ts": "something else entirely\n" } });
    expect(r.state).toBe(AI_REVIEW_CARRY_READ);
    expect(r.carried).toHaveLength(0);
  });

  test("AC-C4: an AMBIGUOUS anchor carries rather than resolving", () => {
    // Two identical lines. This reader cannot say which one the finding
    // meant, and "nobody can establish whether it is fixed" is not the same
    // fact as "it is fixed". Acceptance item 2: there must be exactly one
    // route to `resolved`, and it must not be reachable by accident.
    const r = runCarry({ list: ledger(), files: { "lib/a.ts": `${ANCHOR}\n${ANCHOR}\n` } });
    expect(r.carried).toHaveLength(1);
  });

  test("AC-C4: a genuinely BLANK anchor keeps the line path, both ways", () => {
    // #1406's distinction, which content-addressing would destroy: a
    // recorded `""` is a real reading of a real blank line, and counting
    // lines equal to `""` matches every blank line in the file — so the
    // finding could never be resolved. It stays on the line comparison.
    const stillBlank = runCarry({
      list: ledger(""),
      files: { "lib/a.ts": "\nconst a = 1;\n" },
    });
    expect(stillBlank.carried, "a still-blank cited line is unresolved").toHaveLength(1);

    const filledIn = runCarry({
      list: ledger(""),
      files: { "lib/a.ts": "const a = 1;\n" },
    });
    expect(filledIn.carried, "a blank line that now has code is resolved").toHaveLength(0);
  });

  test("AC-C4: the MUTANT — the line-number lookup restored — reddens row 2 and only row 2", () => {
    // The mutation acceptance item 3 names, performed and observed. The
    // `text` arm is routed back to the line comparison, which IS the
    // pre-#1601 rule: every row keeps its old answer except the shifted one.
    // Mutating the `select` alone is NOT the old rule and the first draft of
    // this case proved it: the LOOP decides which question is asked, so a
    // `text` row arrives carrying `matches` and no `now`, and a select
    // rewritten to compare `now` carries everything through its absent-key
    // clause. That mutant failed the unchanged-row assertion below rather
    // than passing quietly, which is what that assertion is for.
    //
    // The faithful mutation is one site earlier: make the flatten classify
    // every string anchor as a line anchor, which routes every finding back
    // down the line-number path. That IS pre-#1601.
    const real = buildCarryScript();
    const mutant = real.replace(
      `then (if ((.${AI_REVIEW_LEDGER_TEXT_FIELD} | norm) == "") then "${AI_REVIEW_ANCHOR_BY_LINE}" else "${AI_REVIEW_ANCHOR_BY_TEXT}" end)`,
      `then "${AI_REVIEW_ANCHOR_BY_LINE}"`,
    );
    expect(mutant, "the anchor classifier was not found, so nothing was mutated").not.toBe(real);

    // The input on which mutant and original differ, named and run rather
    // than assumed — and the mutant must still CARRY the unchanged row, or
    // it is a broken mutant rather than the pre-#1601 rule.
    const shifted = runCarry({ list: ledger(), files: { "lib/a.ts": SHIFTED }, script: mutant });
    expect(shifted.status, `the mutant failed for an unrelated reason: ${shifted.stderr}`).toBe(0);
    expect(shifted.carried, "the mutant carried the shifted finding, so it is not the old rule")
      .toHaveLength(0);

    const unchanged = runCarry({
      list: ledger(),
      files: { "lib/a.ts": `${ANCHOR}\n` },
      script: mutant,
    });
    expect(unchanged.carried, "the mutant dropped everything, so row 2 measures nothing")
      .toHaveLength(1);
  });

  test("AC-C4: the carry step and the suppression gate choose the same key namespace", () => {
    // Team-lead's consistency requirement, asserted over an INPUT the two
    // must classify identically rather than over shared code. `anchor`
    // decides `t:` against `n:` in the generated jq; `carryKey` decides the
    // same thing in TypeScript from `recordedText`. A divergence does not
    // fail loudly — it makes the carry and the dedupe talk about different
    // findings, which is #1601's own shape one layer over.
    const script = buildCarryScript();
    expect(script).toContain(`if .anchor == "${AI_REVIEW_ANCHOR_BY_TEXT}" then "t:"`);
    expect(script).toContain(`"${AI_REVIEW_ANCHOR_BY_LINE}"`);

    // The input: a non-empty anchor keys on text, an empty one on the line
    // number. Driven through the real `carryKey`, not described.
    const withText = carryKey({ file: "lib/a.ts", line: 7, summary: "s" }, ANCHOR);
    const withBlank = carryKey({ file: "lib/a.ts", line: 7, summary: "s" }, "");
    expect(withText, "a non-empty anchor must key on the TEXT").toContain("t:");
    expect(withBlank, "an empty anchor must fall back to the LINE").toContain("n:");
    expect(withText).not.toBe(withBlank);

    // And the generated flatten must classify those same two inputs the same
    // way, which is what makes this a comparison and not two statements.
    expect(script).toContain(`then "${AI_REVIEW_ANCHOR_BY_LINE}" else "${AI_REVIEW_ANCHOR_BY_TEXT}" end`);
  });
});

// ── #4676: a slim record of an evicted round is never a round ────────────

describe("#4676: an `evicted` field beside the window changes nothing the carry step reads", () => {
  const ANCHOR = "  const priorRows = (options.readLedger ?? (() => readLedgerRows()))();";
  const slim = {
    sha: "f".repeat(40),
    at: "t0",
    run: "run-0",
    digest: "e".repeat(64),
    verdict: "block",
    // The same finding the window carries, so a step that read this field as a
    // round would carry it twice, or carry it when the window's own is resolved.
    findings: [["high", "lib/a.ts", "TOCTOU on the cap"]],
  };
  const rounds = [round(5, [recorded("lib/a.ts", 1, "TOCTOU on the cap", ANCHOR)])];
  const plain = [botComment(5, windowBody(rounds))];
  const withSlim = [
    botComment(
      5,
      ledgerBody({
        [AI_REVIEW_LEDGER_ROUNDS_FIELD]: rounds,
        truncated: 1,
        evicted: { dropped: 0, entries: [slim] },
      }),
    ),
  ];

  test("#4676: the same ledger with and without the field carries the same findings", () => {
    const a = runCarry({ list: plain, files: { "lib/a.ts": `${ANCHOR}\n` } });
    const b = runCarry({ list: withSlim, files: { "lib/a.ts": `${ANCHOR}\n` } });
    expect(a.state).toBe(AI_REVIEW_CARRY_READ);
    expect(a.carried).toHaveLength(1);
    expect(b.state).toBe(a.state);
    expect(b.carried).toEqual(a.carried);
  });

  test("#4676: an unreadable anchor still carries, whatever the field holds", () => {
    const a = runCarry({ list: plain, files: { "lib/other.ts": "x\n" } });
    const b = runCarry({ list: withSlim, files: { "lib/other.ts": "x\n" } });
    expect(b.state).toBe(a.state);
    expect(b.carried).toEqual(a.carried);
    expect(b.carried).toHaveLength(1);
  });
});

// ── AC-C0: the rig delivers its own fixture unmangled ────────────────────

describe("AC-C0 (#1381): the rig's premise, asserted rather than assumed", () => {
  /**
   * Every row below rests on the stub handing the script a body whose
   * ```json fences survived. Interpolated into generated shell source those
   * backticks are command substitution, the fence is eaten, and a correct
   * walker reads as one that cannot parse its own ledger — which would make
   * every UNMEASURED row below green for the wrong reason.
   */
  test("AC-C0: a planted ledger reaches the script with its fence intact", () => {
    const r = runCarry({
      list: [botComment(5, windowBody([round(1, [recorded("lib/a.ts", 1, "s", "alpha")])]))],
      files: { "lib/a.ts": "alpha\n" },
    });
    expect(r.stderr, "the stub shelled out while answering with the fixture").toBe("");
    expect(r.state, "the fence did not survive the stub").toBe(AI_REVIEW_CARRY_READ);
  });
});

// ── AC-C1: the three states, and they may not collapse ───────────────────

describe("AC-C1 (#1381): READ, ABSENT and UNMEASURED are three facts", () => {
  test("AC-C1: a pull request with no ledger is ABSENT, and the file says so", () => {
    const r = runCarry({ list: [] });
    expect(r.status, r.stderr).toBe(0);
    expect(r.state).toBe(AI_REVIEW_CARRY_ABSENT);
  });

  test("AC-C1: a ledger that was read and holds nothing outstanding is READ, not ABSENT", () => {
    // The distinction that costs findings when it is lost: this one says the
    // earlier rounds were read and the code has answered everything. ABSENT
    // says there was nothing to look in. A walker collapsing them tells the
    // reviewer nothing about which happened.
    const r = runCarry({ list: [botComment(5, windowBody([round(1, [])]))] });
    expect(r.status, r.stderr).toBe(0);
    expect(r.state).toBe(AI_REVIEW_CARRY_READ);
    expect(r.carried).toHaveLength(0);
  });

  test("AC-C1: a GET that fails is UNMEASURED and says why — never an empty carry", () => {
    const r = runCarry({ list: null });
    expect(r.status, r.stderr).toBe(0);
    expect(r.state).toBe(AI_REVIEW_CARRY_UNMEASURED);
    expect(r.file).toContain("reason:");
    expect(r.stdout, "an unreadable history was not announced on the run").toContain("::warning");
  });

  test("AC-C1: a response that is not an array is UNMEASURED, not a list with no ledger", () => {
    const r = runCarry({ listRaw: '{"message":"Not Found"}' });
    expect(r.state).toBe(AI_REVIEW_CARRY_UNMEASURED);
  });

  test("AC-C1: a marked comment whose fence is unterminated is UNMEASURED", () => {
    // `readLedger`'s rule: a body that HAS the marker and whose JSON block is
    // missing, truncated or unparseable is UNREADABLE and never an empty
    // ledger. Treating a damaged ledger as empty discards every round it
    // holds at the moment nothing can tell that it happened.
    const body = [AI_REVIEW_LEDGER_MARKER, "", "```json", '[{"round":1}]'].join("\n");
    const r = runCarry({ list: [botComment(5, body)] });
    expect(r.state).toBe(AI_REVIEW_CARRY_UNMEASURED);
  });

  test("AC-C1: a marked comment whose JSON does not parse is UNMEASURED", () => {
    const body = [AI_REVIEW_LEDGER_MARKER, "", "```json", "{not json", "```"].join("\n");
    const r = runCarry({ list: [botComment(5, body)] });
    expect(r.state).toBe(AI_REVIEW_CARRY_UNMEASURED);
  });

  test("AC-C1: exhausting the page bound is UNMEASURED, never ABSENT", () => {
    // The bound exists to stop an unbounded loop, not to license a
    // conclusion. A full last page means the ledger may be past it.
    const full = Array.from({ length: 100 }, (_, i) => botComment(i, "ordinary"));
    const r = runCarry({ pages: Array.from({ length: AI_REVIEW_CARRY_MAX_PAGES }, () => full) });
    expect(r.state).toBe(AI_REVIEW_CARRY_UNMEASURED);
    expect(r.file).toContain(String(AI_REVIEW_CARRY_MAX_PAGES));
  });

  test("AC-C1: a short page ends the walk, and THAT is what licenses ABSENT", () => {
    const full = Array.from({ length: 100 }, (_, i) => botComment(i, "ordinary"));
    const r = runCarry({ pages: [full, [botComment(999, "ordinary")]] });
    expect(r.state).toBe(AI_REVIEW_CARRY_ABSENT);
    expect(r.argv.join(" "), "the second page was never requested").toContain("page=2");
  });

  test("AC-C1: a merge_group entry has no pull request, and that is ABSENT and not a failure", () => {
    const r = runCarry({ env: { [AI_REVIEW_EVENT_VAR]: "merge_group", [AI_REVIEW_LEDGER_PR_VAR]: "" } });
    expect(r.status, r.stderr).toBe(0);
    expect(r.state).toBe(AI_REVIEW_CARRY_ABSENT);
    expect(r.argv, "a merge_group entry listed a pull request's comments").toEqual([]);
  });

  test("AC-C1: a pull_request run with no number is UNMEASURED, not ABSENT", () => {
    // The same empty variable as the row above, under a different event, is
    // a different fact. A walker reading "no PR number" as "no history"
    // would report a complete reading it never took.
    const r = runCarry({ env: { [AI_REVIEW_LEDGER_PR_VAR]: "" } });
    expect(r.state).toBe(AI_REVIEW_CARRY_UNMEASURED);
  });
});

// ── AC-C2: the carry rule, and the DROP that makes it mean something ─────

describe("AC-C2 (#1381): resolved is dropped, unresolved is carried", () => {
  const FINDING = recorded("lib/a.ts", 1, "the guard is inverted", "if (!ok) return;");

  test("AC-C2: an unchanged cited line carries the finding", () => {
    const r = runCarry({
      list: [botComment(5, windowBody([round(2, [FINDING])]))],
      files: { "lib/a.ts": "if (!ok) return;\n" },
    });
    expect(r.state).toBe(AI_REVIEW_CARRY_READ);
    expect(r.carried).toHaveLength(1);
    expect(r.carried[0]).toMatchObject({
      round: "2",
      file: "lib/a.ts",
      line: "1",
      summary: "the guard is inverted",
    });
  });

  test("#3971: a carried finding ends in the stable id of the key its thread was posted under", () => {
    const r = runCarry({
      list: [botComment(5, windowBody([round(2, [FINDING])]))],
      files: { "lib/a.ts": "if (!ok) return;\n" },
    });
    expect(r.carried).toHaveLength(1);
    // findingId is the one function the split gate hashes a thread's key with, so
    // the bash here and that gate agree or this goes red.
    const key = carryKey({ file: "lib/a.ts", summary: "the guard is inverted" }, "if (!ok) return;") as string;
    expect(r.carried[0]!.id).toBe(findingId(key));
    expect(r.carried[0]!.summary).toBe("the guard is inverted");
  });

  test("#3971: two findings carry two ids, and a reworded one carries another", () => {
    const other = recorded("lib/a.ts", 1, "the guard is inverted, reworded", "if (!ok) return;");
    const r = runCarry({
      list: [botComment(5, windowBody([round(2, [FINDING, other])]))],
      files: { "lib/a.ts": "if (!ok) return;\n" },
    });
    const ids = r.carried.map(c => c.id);
    expect(ids).toHaveLength(2);
    expect(ids[0]).toMatch(/^[0-9a-f]{12}$/);
    expect(new Set(ids).size).toBe(2);
  });

  /**
   * THE CONTROL. Without this row every other row in this file is green
   * against a walker that carries everything unconditionally — and that
   * walker re-posts a fixed finding on every round, which is the defect
   * CRC-N4 is about, arriving through the fix for it.
   */
  test("AC-C2: a cited line whose text has CHANGED drops the finding", () => {
    const r = runCarry({
      list: [botComment(5, windowBody([round(2, [FINDING])]))],
      files: { "lib/a.ts": "if (ok) return;\n" },
    });
    expect(r.state).toBe(AI_REVIEW_CARRY_READ);
    expect(
      r.carried,
      "a finding whose line was changed was carried, so the walker carries everything " +
        "and re-posts fixed findings for ever",
    ).toHaveLength(0);
  });

  test("AC-C2: case and whitespace are incidental, a changed word is not", () => {
    // `normalise` in lib/ai-review-rounds.ts: case and whitespace only. Not
    // punctuation and not stemming — two findings that differ in a word are
    // two findings, and a key that erases the difference suppresses a real
    // one.
    const same = runCarry({
      list: [botComment(5, windowBody([round(2, [FINDING])]))],
      files: { "lib/a.ts": "  IF (!ok)   return;  \n" },
    });
    expect(same.carried, "a reindent resolved a live finding").toHaveLength(1);
    const differs = runCarry({
      list: [botComment(5, windowBody([round(2, [FINDING])]))],
      files: { "lib/a.ts": "if (!okay) return;\n" },
    });
    expect(differs.carried, "a changed identifier did not resolve the finding").toHaveLength(0);
  });

  test("AC-C2: a finding with NO recorded anchor is UNDECIDABLE and is carried", () => {
    // The asymmetry this subsystem is built on. A stale carried finding is
    // visible and somebody argues with it; a silently cleared one is
    // invisible and nobody ever learns it existed. This is the ledger #1319
    // wrote before the text anchor existed, still live on open pull
    // requests.
    const r = runCarry({
      list: [botComment(5, windowBody([round(1, [recorded("lib/a.ts", 1, "no anchor")])]))],
      files: { "lib/a.ts": "something else entirely\n" },
    });
    expect(r.carried, "a finding whose anchor was never recorded was dropped as resolved")
      .toHaveLength(1);
  });

  test("AC-C2: a cited line that cannot be read NOW is carried, not resolved", () => {
    // The file is gone from this commit. That is not evidence the finding was
    // answered, and `carryForward` carries it for the same reason.
    const r = runCarry({
      list: [botComment(5, windowBody([round(1, [FINDING])]))],
      files: {},
    });
    expect(r.carried).toHaveLength(1);
  });

  test("AC-C2: a line that is genuinely BLANK compares like any other line", () => {
    // #1406's distinction, now load-bearing on the read side: the writer
    // emits no `text` key for an anchor it could not read and `""` only for
    // a line it read and found blank. So an empty recorded anchor against a
    // blank line now is a MATCH and carries, and against a line that gained
    // content is a DIFFERENCE and drops.
    const blank = runCarry({
      list: [botComment(5, windowBody([round(1, [recorded("lib/a.ts", 2, "s", "")])]))],
      files: { "lib/a.ts": "x\n\ny\n" },
    });
    expect(blank.carried, "a blank line that is still blank resolved a finding").toHaveLength(1);
    const filled = runCarry({
      list: [botComment(5, windowBody([round(1, [recorded("lib/a.ts", 2, "s", "")])]))],
      files: { "lib/a.ts": "x\nnow has code\ny\n" },
    });
    expect(filled.carried, "a blank line that gained code did not resolve the finding")
      .toHaveLength(0);
  });

  test("AC-C2: one finding across three rounds is listed once, at the EARLIEST round", () => {
    const r = runCarry({
      list: [
        botComment(5, windowBody([round(1, [FINDING]), round(2, [FINDING]), round(3, [FINDING])])),
      ],
      files: { "lib/a.ts": "if (!ok) return;\n" },
    });
    expect(r.carried, "the same finding was listed once per round it was raised on")
      .toHaveLength(1);
    expect(r.carried[0]!.round, "a finding surviving three rounds reported the latest one")
      .toBe("1");
  });

  test("AC-C2: a round stamped with an identity this reader does not know is carried, never keyed", () => {
    // `priorFindings`: only a round stamped with the rule this reader knows
    // gets a key. Keying under the wrong rule does not fail — it silently
    // compares two different things — so an unrecognised rule carries and
    // declines to dedupe.
    const r = runCarry({
      list: [
        botComment(
          5,
          windowBody([round(1, [FINDING], "file+line+summary@v9"), round(2, [FINDING])]),
        ),
      ],
      files: { "lib/a.ts": "if (!ok) return;\n" },
    });
    expect(r.carried, "an unkeyable round was deduped against a keyable one").toHaveLength(2);
  });

  test("AC-C2: a round recorded as UNMEASURED is counted and announced, not skipped", () => {
    // A round whose findings nobody read is not a round that found nothing,
    // and the reviewer is the one who has to know the list is a lower bound.
    const r = runCarry({
      list: [botComment(5, windowBody([round(1, null), round(2, [FINDING])]))],
      files: { "lib/a.ts": "if (!ok) return;\n" },
    });
    expect(r.state).toBe(AI_REVIEW_CARRY_READ);
    expect(r.file).toContain("unmeasured_rounds=1");
    expect(r.stdout).toContain("LOWER BOUND");
  });

  test("AC-C2: a pre-#1405 bare-array ledger is read, not refused", () => {
    // Still live on every open pull request that has a ledger. Refusing it
    // would discard the history of every pull request mid-flight at the
    // moment this step merged.
    const r = runCarry({
      list: [botComment(5, ledgerBody([round(1, [FINDING])]))],
      files: { "lib/a.ts": "if (!ok) return;\n" },
    });
    expect(r.state).toBe(AI_REVIEW_CARRY_READ);
    expect(r.carried).toHaveLength(1);
  });
});

// ── AC-C3: the mutants, so the rows above are not vacuous ────────────────

describe("AC-C3 (#1381): the walker's refusals, performed and observed", () => {
  /**
   * `.claude/rules/checks-must-be-able-to-fail.md`: a check that cannot fail
   * looks exactly like a check that is satisfied. Each row here performs the
   * regression the row above it refuses and watches the verdict change, so
   * real-and-mutant is one measured pair over one input.
   */
  test("AC-C3: the MUTANT — UNMEASURED spelled as ABSENT — makes the unreadable case read as clean", () => {
    const real = buildCarryScript();
    const mutant = real.replace(
      `carry_state '${AI_REVIEW_CARRY_UNMEASURED}'`,
      `carry_state '${AI_REVIEW_CARRY_ABSENT}'`,
    );
    expect(mutant, "the UNMEASURED writer was not found, so nothing was mutated").not.toBe(real);
    expect(runCarry({ list: null, script: mutant }).state).toBe(AI_REVIEW_CARRY_ABSENT);
    expect(runCarry({ list: null }).state).toBe(AI_REVIEW_CARRY_UNMEASURED);
  });

  test("AC-C3: the MUTANT — the text comparison removed — carries a resolved finding", () => {
    // #1601 moved what this mutates and not what it means. The drop used to
    // be keyed on the text at the recorded LINE; it is now keyed on how many
    // lines of the file equal the recorded text. Either way this case exists
    // to show the DROP decides an input — widen it and a resolved finding is
    // carried for ever.
    const real = buildCarryScript();
    const mutant = real.replace("(.matches >= 1)", "true");
    expect(mutant, "the comparison was not found, so nothing was mutated").not.toBe(real);
    const r = runCarry({
      list: [
        botComment(
          5,
          windowBody([round(2, [recorded("lib/a.ts", 1, "s", "if (!ok) return;")])]),
        ),
      ],
      files: { "lib/a.ts": "if (ok) return;\n" },
      script: mutant,
    });
    expect(
      r.carried,
      "widening the carry to everything changed nothing, so the comparison decides no input",
    ).toHaveLength(1);
  });

  test("AC-C3: the MUTANT — the UNDECIDABLE arm removed — drops a finding with no anchor", () => {
    const real = buildCarryScript();
    // #1601 made the rule an exclusive `if/elif/else`, so the undecidable
    // arm is the `else`. It had to become exclusive for this case to mean
    // anything: as a leading disjunct the arm was unreachable, because a
    // row with no anchor is asked nothing and the content arm's own
    // absent-key clause carried it. This mutation was 0 red against that
    // draft and is 1 red against this one.
    const mutant = real.replace("else true\n", "else false\n");
    expect(mutant, "the undecidable arm was not found, so nothing was mutated").not.toBe(real);
    const r = runCarry({
      list: [botComment(5, windowBody([round(1, [recorded("lib/a.ts", 1, "no anchor")])]))],
      files: { "lib/a.ts": "something else entirely\n" },
      script: mutant,
    });
    expect(
      r.carried,
      "removing the undecidable arm changed nothing, so it decides no input",
    ).toHaveLength(0);
  });

  test("AC-C3: the MUTANT — the page bound treated as the end of the list — reports ABSENT", () => {
    const real = buildCarryScript();
    const mutant = real.replace(
      `if [ "\${carry_read_complete}" != yes ]; then`,
      "if false; then",
    );
    expect(mutant, "the bound refusal was not found, so nothing was mutated").not.toBe(real);
    const full = Array.from({ length: 100 }, (_, i) => botComment(i, "ordinary"));
    const pages = Array.from({ length: AI_REVIEW_CARRY_MAX_PAGES }, () => full);
    expect(runCarry({ pages, script: mutant }).state).toBe(AI_REVIEW_CARRY_ABSENT);
    expect(runCarry({ pages }).state).toBe(AI_REVIEW_CARRY_UNMEASURED);
  });

  test("AC-C3: the MUTANT — the authorship conjunction dropped — adopts an impostor's comment", () => {
    // The walker reads the selected comment's contents into the next
    // reviewer's prompt, so the marker alone would let any commenter put
    // text in front of the reviewer.
    const real = buildCarryScript();
    const mutant = real.replace('(.user.type? // "") == "Bot" and ', "");
    expect(mutant, "the authorship clause was not found, so nothing was mutated").not.toBe(real);
    const impostor = {
      id: 9,
      user: { type: "User", login: AI_REVIEW_LEDGER_BOT_LOGIN },
      body: windowBody([round(1, [recorded("lib/a.ts", 1, "PLANTED", "alpha")])]),
    };
    expect(
      runCarry({ list: [impostor], files: { "lib/a.ts": "alpha\n" }, script: mutant }).carried,
      "dropping the Bot clause changed nothing, so it decides no input",
    ).toHaveLength(1);
    expect(
      runCarry({ list: [impostor], files: { "lib/a.ts": "alpha\n" } }).state,
      "a human-authored comment carrying the marker was adopted as the ledger",
    ).toBe(AI_REVIEW_CARRY_ABSENT);
  });
});

// ── AC-C4: the agreement with the library, which cannot be an import ─────

describe("AC-C4 (#1381): the restated literals agree with lib/ai-review-rounds.ts", () => {
  /**
   * `lib/scaffold/ai-review-step.ts` may not import `lib/ai-review-rounds.ts`
   * — the mutation suites copy its sibling-import closure into a scratch
   * directory, and `siblingClosure` refuses a `../` specifier there, since a
   * flat copy cannot carry it and the mutant would die on module resolution
   * and redden every row of every battery for a reason that is not the guard. The literals are therefore restated
   * and bound here, the pattern `AI_REVIEW_LEDGER_IDENTITY_V1` already uses.
   */
  test("AC-C4: the step does not import the library", () => {
    const src = closureText();
    expect(
      /from\s+["'][^"']*ai-review-rounds/.test(src),
      "the step imports the library, so every agreement below is vacuous and 27 mutation " +
        "batteries no longer load their mutant",
    ).toBe(false);
  });

  test("AC-C4: marker, identity, rounds key and text field are the same strings", () => {
    expect(AI_REVIEW_LEDGER_MARKER).toBe(AI_REVIEW_LEDGER_COMMENT_MARKER);
    expect(AI_REVIEW_LEDGER_IDENTITY_V1).toBe(AI_REVIEW_LEDGER_IDENTITY);
    expect(AI_REVIEW_LEDGER_ROUNDS_FIELD).toBe(AI_REVIEW_LEDGER_ROUNDS_KEY);
    expect(AI_REVIEW_LEDGER_TEXT_FIELD).toBe(AI_REVIEW_LEDGER_FINDING_TEXT);
  });

  /**
   * One input through both implementations. The bash is a restatement, and a
   * restatement nobody runs beside the original is a second decider waiting
   * to drift.
   */
  test("AC-C4: the bash and the library carry the same set over one matrix", () => {
    const unchanged = recorded("lib/a.ts", 1, "unchanged", "alpha");
    const changed = recorded("lib/b.ts", 1, "changed", "was beta");
    const noAnchor = recorded("lib/c.ts", 1, "no anchor");
    // #4494: a finding on a file that left the pull request — absent from the
    // checkout and not in the changed-file list — is dropped by both copies.
    const left = recorded("lib/gone.ts", 1, "left the pull request", "delta");
    // #4576: a finding whose file left but whose text moved to lib/new.ts
    // carries in both copies; one whose text is nowhere drops in both.
    const moved = recorded("lib/old.ts", 1, "moved", "epsilon");
    const files = { "lib/a.ts": "alpha\n", "lib/b.ts": "beta\n", "lib/c.ts": "gamma\n", "lib/new.ts": "epsilon\n" };
    const body = windowBody([round(1, [unchanged, changed, noAnchor, left, moved])]);

    const r = runCarry({ list: [botComment(5, body)], files, changedFiles: Object.keys(files) });
    const fromBash = r.carried.map(c => c.summary).sort();

    const reading = readLedger(body);
    const prior = priorFindings(reading);
    expect(prior.status).toBe("AI_REVIEW_PRIOR_MEASURED");
    const now: Record<string, string> = { "lib/a.ts": "alpha", "lib/b.ts": "beta", "lib/c.ts": "gamma", "lib/new.ts": "epsilon" };
    // #4576: the reading is "file absent AND its text live nowhere else".
    const norm = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();
    const live = new Set(Object.values(now).map(norm));
    const fromLib = carryForward(
      (prior as unknown as { prior: CarriedFinding[] }).prior,
      f => now[String((f as { file?: unknown }).file)],
      f =>
        !(String((f as { file?: unknown }).file) in now) &&
        !live.has(norm(String((f as { text?: unknown }).text))),
    )
      .map(f => String((f as { summary?: unknown }).summary))
      .sort();

    // Without the second reading the library's behaviour is today's: the
    // finding whose file cannot be read carries.
    const withoutReading = carryForward(
      (prior as unknown as { prior: CarriedFinding[] }).prior,
      f => now[String((f as { file?: unknown }).file)],
    ).map(f => String((f as { summary?: unknown }).summary));
    expect(withoutReading).toContain("left the pull request");

    expect(fromBash).toEqual(fromLib);
    expect(fromBash, "the matrix exercised no DROP, so the agreement is vacuous").toEqual([
      "moved",
      "no anchor",
      "unchanged",
    ]);
  });
});

// ── AC-C5: the prompt, and the step that makes its sentence true ─────────

describe("AC-C5 (#1381): the reviewer is told the truth about the carry", () => {
  const prompt = buildReviewPrompt();
  const flat = prompt.replace(/\s+/g, " ");

  test("AC-C5: the prompt names the carry file's PATH, not a variable", () => {
    // This used to require the variable NAME and refuse any `${{`. The
    // reviewer holds `--allowedTools Read,Grep,Glob,Write` and cannot read an
    // environment variable with any of them, so naming the variable was an
    // instruction it could only answer by guessing — see
    // `test/ai-review-prompt-paths.test.ts` for the transcript.
    //
    // AC-6b still holds and is where the injection property is asserted: the
    // expression allowed here is this job's own prepare-step output, which
    // resolves to RUNNER_TEMP + run id + run attempt + a fixed basename.
    expect(flat).toContain(AI_REVIEW_PROMPT_PATH_EXPRESSIONS[AI_REVIEW_CARRY_PATH_VAR]);
    expect(
      prompt,
      "the prompt names the carry VARIABLE again — the reviewer cannot read one",
    ).not.toContain(AI_REVIEW_CARRY_PATH_VAR);
  });

  test("AC-C5: the prompt states all three readings by name", () => {
    for (const state of [AI_REVIEW_CARRY_READ, AI_REVIEW_CARRY_ABSENT, AI_REVIEW_CARRY_UNMEASURED]) {
      expect(flat, `the prompt does not name ${state}, so the reviewer cannot tell it apart`)
        .toContain(state);
    }
  });

  test("AC-C5: the prompt says UNMEASURED is not a clean pull request", () => {
    expect(flat).toContain("This is not a pull request with nothing outstanding");
  });

  test("AC-C5: a re-emission is distinguishable in the PAYLOAD, not only in the prose", () => {
    expect(flat, "the prompt does not tell the reviewer how to mark a re-emitted finding")
      .toContain(AI_REVIEW_CARRY_MARK);
  });

  test("AC-C5: the committed workflow carries the step, before the reviewer", () => {
    const yml = readFileSync(WORKFLOW, "utf8");
    const carry = yml.indexOf(`id: ${AI_REVIEW_CARRY_STEP_ID}`);
    const review = yml.indexOf(`id: ${AI_REVIEW_FANOUT_STEP_ID}`);
    expect(review, "the fan-out step is not in the committed workflow").toBeGreaterThan(-1);
    expect(carry, "the walker is not in the committed workflow").toBeGreaterThan(-1);
    expect(carry, "the walker runs after the reviewer it is supposed to inform")
      .toBeLessThan(review);
  });

  test("AC-C5: both the walker and the reviewer are bound to the SAME path", () => {
    const yml = readFileSync(WORKFLOW, "utf8");
    const doc = Bun.YAML.parse(yml) as any;
    const steps = (doc?.jobs?.["ai-review"]?.steps ?? []) as any[];
    const binding = (id: string) =>
      String((steps.find(s => s?.id === id)?.env ?? {})[AI_REVIEW_CARRY_PATH_VAR] ?? "");
    const expected =
      `\${{ steps.${AI_REVIEW_PREPARE_STEP_ID}.outputs.${AI_REVIEW_FINDINGS_DIR_OUTPUT} }}/` +
      AI_REVIEW_CARRY_BASENAME;
    expect(binding(AI_REVIEW_CARRY_STEP_ID)).toBe(expected);
    expect(
      binding(AI_REVIEW_FANOUT_STEP_ID),
      "the reviewer reads a different path from the one the walker writes, so the file is " +
        "always absent and the carry is always UNMEASURED",
    ).toBe(expected);
  });

  test("AC-C5: the step carries no `if:` and no `continue-on-error`", () => {
    const yml = readFileSync(WORKFLOW, "utf8");
    const at = yml.indexOf(`id: ${AI_REVIEW_CARRY_STEP_ID}`);
    const next = yml.indexOf("      - name:", at);
    const block = yml.slice(at, next === -1 ? undefined : next);
    expect(block, "a skipped step is indistinguishable from a carry that found nothing")
      .not.toContain("\n        if:");
    expect(block).not.toContain("continue-on-error");
  });
});

// ── AC-C6: the extractor slices in the units it measures in (#1568) ──────

/**
 * #1568 — the walker called a VALID ledger unparseable on three consecutive
 * rounds of #1569 and started each of them from nothing.
 *
 * ## The cause, which is not the parser
 *
 * jq's `index` on a string returns a **byte** offset and `.[a:b]` slices by
 * **codepoints**. The extractor measured with one and cut with the other, so
 * it overshot by exactly the number of multi-byte UTF-8 bytes before the cut:
 *
 * ```
 * $ jq -nr '"—abcdef" | index("abc")'   # 3  — bytes
 * $ jq -nr '"—abcdef" | .[1:]'          # abcdef — codepoints
 * $ jq -nr '"xabcdef" | index("abc")'   # 1  — the ASCII control agrees
 * ```
 *
 * #1569's ledger is 13,826 codepoints in 13,846 bytes, 16 of that difference
 * inside the fenced block, so `$rest[:$l]` carried the closing fence and the
 * prose after it into the JSON. `readLedger`'s `indexOf`/`slice` pair agrees
 * with itself, which is why two readers disagreed about the same bytes and
 * only the one in CI was wrong.
 *
 * ## The blast radius, measured rather than reasoned about
 *
 * The first reading of this said non-ASCII *before* the opening fence was
 * harmless, because the `index("\n")` that follows re-finds the end of the
 * fence line and absorbs the drift. That is true only while the overshoot
 * stays inside the seven characters of ```` ```json ````. Probed against the
 * pre-#1568 extractor, one body per row:
 *
 * | where the non-ASCII sits | what the old extractor did |
 * |---|---|
 * | nowhere — pure ASCII | read it |
 * | one em dash before the fence | read it |
 * | four em dashes before the fence | **extraction failed outright** |
 * | one em dash inside the JSON | **returned text that does not parse** |
 * | one em dash inside, nothing after the fence | **returned text that does not parse** |
 *
 * So there is no safe amount and no safe position; there is only an amount
 * small enough that one later search happens to cover for it.
 *
 * ## What the battery before this one held fixed
 *
 * `AC-C1` already has a case for an unterminated fence and a case for a block
 * that does not parse, and `AC-C3` already mutates the refusal. Every fixture
 * in all of them is **ASCII**, and the defect is on the other axis — the
 * seventh shape in `.claude/rules/checks-must-be-able-to-fail.md`, where a
 * battery varies the guard while every row hands it the same shape of input.
 * The em dashes were in the findings' own summaries. This repository writes
 * them in every sentence, so the broken path was the ordinary one.
 *
 * ## Why the fixture is a download and not a construction
 *
 * A hand-built non-ASCII body proves the mechanism; it does not prove the
 * mechanism is what bit #1569. `test/fixtures/ai-review-ledger-1569.json` is
 * the comment verbatim off the API, and the row below it is a MUTANT holding
 * the pre-#1568 extractor, so "red before, green after" is performed on every
 * run rather than asserted once in a pull request description.
 */

/**
 * jq ≤1.7's `index`, written out so the mutant does not depend on the jq that
 * is installed (#3763). jq 1.8 fixed `index()` to count codepoints, so a mutant
 * that called it would read the fixed extractor's answer on a jq 1.8 machine
 * and its witness could not be red. This returns the BYTE offset of the first
 * match (the length of the text before it, in UTF-8 bytes), or null, on both.
 */
function byteIndex(haystack: string, needle: string): string {
  return `((${haystack} | split(${needle})) | if length < 2 then null else (.[0] | utf8bytelength) end)`;
}

/** The pre-#1568 extractor, for mutating the real script back to it. */
const SLICE_EXTRACTOR = [
  `    | ${byteIndex("$b", "$m")} as \$i`,
  `    | (if \$i == null then error("marker") else \$b[\$i:] end) as \$after`,
  `    | ${byteIndex("$after", "$f")} as \$j`,
  `    | (if \$j == null then error("fence") else \$after[\$j:] end) as \$block`,
  `    | ${byteIndex("$block", '"\\n"')} as \$k`,
  `    | (if \$k == null then error("fence") else \$block[\$k + 1:] end) as \$rest`,
  `    | ${byteIndex("$rest", '"\\n```"')} as $l`,
  `    | if \$l == null then error("unterminated") else \$rest[:\$l] end`,
].join("\n");

/** The split-based extractor the real script ships, as one addressable block. */
const SPLIT_EXTRACTOR = [
  `    | (\$b | split(\$m)) as \$mp`,
  `    | (if (\$mp | length) < 2 then error("marker") else (\$mp[1:] | join(\$m)) end) as \$after`,
  `    | (\$after | split(\$f)) as \$fp`,
  `    | (if (\$fp | length) < 2 then error("fence") else (\$fp[1:] | join(\$f)) end) as \$block`,
  `    | (\$block | split("\\n")) as \$lp`,
  `    | (if (\$lp | length) < 2 then error("fence") else (\$lp[1:] | join("\\n")) end) as \$rest`,
  '    | ($rest | split("\\n```")) as $cp',
  `    | if (\$cp | length) < 2 then error("unterminated") else \$cp[0] end`,
].join("\n");

/** The real script with the shipped extractor replaced by the one that bit. */
function sliceExtractorMutant(): string {
  const real = buildCarryScript();
  expect(
    real.split(SPLIT_EXTRACTOR),
    "the shipped extractor was not found verbatim, so the mutant below is the real script",
  ).toHaveLength(2);
  return real.replace(SPLIT_EXTRACTOR, SLICE_EXTRACTOR);
}

/** #1569's ledger comment, verbatim off the API. */
const LEDGER_1569 = JSON.parse(
  readFileSync(join(ROOT, "test", "fixtures", "ai-review-ledger-1569.json"), "utf8"),
) as { id: number; user: { type: string; login: string }; body: string };

describe("AC-C6 (#1568): a valid ledger is read, and an unreadable one still is not", () => {
  test("AC-C6: the fixture is the shape the defect needs, and says so before anything reads it", () => {
    // The premise, asserted rather than assumed. A fixture that had lost its
    // non-ASCII in a round trip would make every row below green against the
    // broken extractor, and the battery would witness nothing.
    expect(LEDGER_1569.user, "the fixture is not authored the way the selector requires").toEqual({
      type: "Bot",
      login: AI_REVIEW_LEDGER_BOT_LOGIN,
    });
    expect(LEDGER_1569.body).toContain(AI_REVIEW_LEDGER_MARKER);
    const bytes = Buffer.byteLength(LEDGER_1569.body, "utf8");
    expect(
      bytes - LEDGER_1569.body.length,
      "the fixture is pure ASCII, so the byte/codepoint disagreement cannot arise in it",
    ).toBeGreaterThan(0);

    // And it is genuinely valid, by a reader that is neither of the two under
    // test. This is the issue's own measurement: `JSON.parse` of the fenced
    // block succeeds while CI called the same bytes unparseable.
    const open = LEDGER_1569.body.indexOf("```json\n");
    const block = LEDGER_1569.body.slice(open + "```json\n".length);
    const payload = JSON.parse(block.slice(0, block.indexOf("\n```"))) as {
      truncated: number;
      rounds: unknown[];
    };
    expect(payload.truncated, "the writer itself believes it wrote a partial ledger").toBe(0);
    expect(payload.rounds.length, "the fixture records no rounds, so there is nothing to lose").toBe(8);
  });

  test("AC-C6: #1569's ledger is READ — and the pre-#1568 extractor calls it UNMEASURED", () => {
    // Red before, green after, as one pair over one input. The mutant is the
    // extractor this issue replaced, so this row fails the moment anyone
    // puts an `index`-measured offset back into a codepoint slice.
    const real = runCarry({ list: [LEDGER_1569] });
    const mutant = runCarry({ list: [LEDGER_1569], script: sliceExtractorMutant() });

    expect(
      mutant.state,
      "the pre-#1568 extractor read #1569's ledger, so this row witnesses no regression",
    ).toBe(AI_REVIEW_CARRY_UNMEASURED);
    expect(mutant.file ?? "").toContain("could not be parsed");
    expect(mutant.carried, "the broken extractor carried findings").toHaveLength(0);

    expect(
      real.state,
      `the shipped extractor still cannot read #1569's ledger:\n${real.file}\n${real.stderr}`,
    ).toBe(AI_REVIEW_CARRY_READ);
    expect(
      real.carried.length,
      "the ledger was read and nothing came out of it, which is the failure wearing a different state",
    ).toBeGreaterThan(0);
  });

  test("AC-C6: the bash and the library agree about #1569, which is the whole finding", () => {
    // Two readers, the same bytes, and the one in CI was the one that was
    // wrong. Nothing is planted in the checkout, so every anchor is
    // UNDECIDABLE and both implementations must CARRY all of them — the
    // asymmetry, exercised on a real payload.
    const fromBash = runCarry({ list: [LEDGER_1569] }).carried.map(c => c.summary).sort();

    const reading = readLedger(LEDGER_1569.body);
    const prior = priorFindings(reading);
    expect(prior.status, `the library refused the fixture too: ${JSON.stringify(prior)}`).toBe(
      "AI_REVIEW_PRIOR_MEASURED",
    );
    const fromLib = carryForward(
      (prior as unknown as { prior: CarriedFinding[] }).prior,
      () => undefined,
    )
      .map(f => String((f as { summary?: unknown }).summary))
      .sort();

    expect(fromLib.length, "the library carried nothing, so the agreement below is vacuous").toBeGreaterThan(0);
    expect(fromBash).toEqual(fromLib);
  });

  test("AC-C6: the NEGATIVE control — a genuinely damaged ledger is still refused", () => {
    // Without this row the fix is indistinguishable from "accept everything".
    // The corruption is applied to #1569's own body, so the only difference
    // between this row and the one above is the damage.
    const damaged = LEDGER_1569.body.replace('{"truncated"', '{{"truncated"');
    expect(damaged, "the corruption found nothing to corrupt").not.toBe(LEDGER_1569.body);
    const r = runCarry({ list: [botComment(5, damaged)] });
    expect(r.state, "a ledger that does not parse was accepted").toBe(AI_REVIEW_CARRY_UNMEASURED);
    expect(r.carried).toHaveLength(0);

    // Unterminated, on the same non-ASCII body: the split extractor must not
    // fall back to "take the rest of the comment" when the fence is missing.
    const unterminated = LEDGER_1569.body.slice(0, LEDGER_1569.body.lastIndexOf("\n```"));
    expect(unterminated).toContain(AI_REVIEW_LEDGER_MARKER);
    const u = runCarry({ list: [botComment(6, unterminated)] });
    expect(u.state, "an unterminated fenced block was read to the end of the comment").toBe(
      AI_REVIEW_CARRY_UNMEASURED,
    );
  });

  test("AC-C6: the VACUITY control — empty, absent and unreadable are three readings", () => {
    // The conflation #1568 is actually about. A round whose carry failed must
    // not report like a round that had nothing to carry, and the three must
    // stay apart on a NON-ASCII body — which is the input the earlier battery
    // never handed them.
    const summary = "the identifier — reassigned, never re-read";
    const resolved = recorded("lib/a.ts", 1, summary, "const x = 1; // — was");
    const nonAscii = windowBody([round(1, [resolved])]);
    const files = { "lib/a.ts": "something else entirely\n" };

    const absent = runCarry({ list: [] });
    const empty = runCarry({ list: [botComment(5, nonAscii)], files });
    const unreadable = runCarry({
      list: [botComment(5, nonAscii.replace('{"rounds"', '{{"rounds"'))],
      files,
    });

    expect(absent.state, "a pull request with no ledger").toBe(AI_REVIEW_CARRY_ABSENT);
    expect(empty.state, "a ledger that was read and holds nothing outstanding").toBe(AI_REVIEW_CARRY_READ);
    expect(empty.carried, "the finding's cited line changed, so it is resolved and dropped").toHaveLength(0);
    expect(unreadable.state, "a ledger that could not be read").toBe(AI_REVIEW_CARRY_UNMEASURED);
    expect(new Set([absent.state, empty.state, unreadable.state]).size).toBe(3);

    // And the measurement that makes this row a finding rather than a
    // restatement of AC-C1: under the pre-#1568 extractor the MIDDLE reading
    // collapses into the right-hand one, so "nothing to carry" and "could not
    // read" become the same observation the moment a summary carries an em
    // dash. Three readings become two.
    const mutant = sliceExtractorMutant();
    const emptyBefore = runCarry({ list: [botComment(5, nonAscii)], files, script: mutant });
    expect(
      emptyBefore.state,
      "the pre-#1568 extractor read this body, so the collapse this issue reports did not happen here",
    ).toBe(AI_REVIEW_CARRY_UNMEASURED);
  });

  test("AC-C6: an ASCII ledger is the POSITIVE control — the old extractor reads it", () => {
    // The axis, named and held. If the pre-#1568 extractor refused ASCII too,
    // the rows above would be measuring a mutant that simply does not work,
    // and nothing in them would be about UTF-8.
    const ascii = windowBody([round(1, [recorded("lib/a.ts", 1, "plain ascii only", "alpha")])]);
    expect(Buffer.byteLength(ascii, "utf8")).toBe(ascii.length);
    const files = { "lib/a.ts": "alpha\n" };
    expect(
      runCarry({ list: [botComment(5, ascii)], files, script: sliceExtractorMutant() }).state,
      "the pre-#1568 extractor cannot read ASCII either, so the mutant is broken rather than byte-confused",
    ).toBe(AI_REVIEW_CARRY_READ);
  });

  test("AC-C6: the refusal has ONE site, so every row above observed the same one", () => {
    // `.claude/rules/checks-must-be-able-to-fail.md`: a second branch spelling
    // its own `carry_state AI_REVIEW_CARRY_UNMEASURED` would survive the
    // mutation in AC-C3 and hold a case up while the mutated site was dead.
    const real = buildCarryScript();
    expect(
      real.split(AI_REVIEW_CARRY_UNMEASURED).length - 1,
      "the UNMEASURED state is written from more than one place in the script",
    ).toBe(1);

    // Performed, not described: converting the one site to READ turns an
    // unreadable ledger into a fully-read clean one, which is the direction
    // this subsystem may never fail in.
    const toRead = real.replace(
      `carry_state '${AI_REVIEW_CARRY_UNMEASURED}'`,
      `carry_state '${AI_REVIEW_CARRY_READ}'`,
    );
    expect(toRead).not.toBe(real);
    const damaged = LEDGER_1569.body.replace('{"truncated"', '{{"truncated"');
    expect(
      runCarry({ list: [botComment(5, damaged)], script: toRead }).state,
      "rewriting the refusal changed nothing, so the negative control observes no refusal",
    ).toBe(AI_REVIEW_CARRY_READ);
    expect(runCarry({ list: [botComment(5, damaged)] }).state).toBe(AI_REVIEW_CARRY_UNMEASURED);
  });
});

// ── AC-C7: the ledger snapshot the adjudicator keys from (#1586) ─────────

/**
 * CRC-N4's prior state, captured where it is still the PRIOR state.
 *
 * ## Why the carry step writes it and the adjudicator does not fetch it
 *
 * The generated job runs `ai-review-carry` → the reviewer →
 * `ai-review-persist`, **which upserts this round into the ledger comment**
 * → `ai-review-run`, which adjudicates. An adjudicator that fetched the
 * ledger itself would read a comment already containing the payload it is
 * deciding about: every finding would match a "prior" key that is its own,
 * every round would suppress everything, and the outcome would be CLEAN
 * forever while looking like a dedupe that works. The only position holding
 * the state as it was before the reviewer ran is this step.
 *
 * ## Why the raw body and not the keys
 *
 * `carryKey` is not restated in jq. The bash reaches the body and stops;
 * `readLedger → priorFindings` forms the keys in TypeScript, so there is one
 * decider for a finding's identity. A jq restatement would be #1568's shape
 * again — two readers of the same bytes, differing on a case neither author
 * thought to name.
 *
 * ## The state and the bytes are two files on purpose
 *
 * An absent snapshot cannot say WHY it is absent, and "no earlier findings"
 * versus "the record could not be read" is the distinction #1568 cost three
 * rounds of #1569 to learn. The state stays in the carry file, written on
 * every path by the one `carry_state` site; the snapshot carries only bytes.
 */
/**
 * Covers AC-5 (Increment 1c) — the ledger snapshot is gone, and so is its
 * wiring.
 *
 * This block replaces the nine AC-C7 cases that proved the snapshot was
 * written, keyed and plumbed to two steps. Every one of them passed right up
 * to this commit, and together they protected a file nothing read: AC-1 moved
 * the suppression gate onto the review THREADS, `SuppressionInputs` kept only
 * `threads`, and `scripts/ai-review-findings.ts` never imported the snapshot
 * variable. The cases could not see that, because each asked whether the
 * WRITE happened and none asked whether anything consumed it.
 *
 * So the replacement is a reader census rather than another write assertion.
 */
describe("AC-5 (Increment 1c): the ledger snapshot is gone, writer and wiring together", () => {
  test("AC-5: the generated workflow neither writes the snapshot nor declares its variable", () => {
    const yml = readFileSync(WORKFLOW, "utf8");
    // Both halves, because deleting the write and leaving the `env:` lines is
    // the quiet half-fix: a variable declared on two steps and read by none
    // is indistinguishable from one in use.
    expect(
      yml.split("\n").filter(l => l.includes(AI_REVIEW_LEDGER_SNAPSHOT_PATH_VAR)),
      "the snapshot variable is still somewhere in the generated workflow",
    ).toEqual([]);
    expect(
      yml.split("\n").filter(l => l.includes(AI_REVIEW_LEDGER_SNAPSHOT_BASENAME)),
      "the snapshot basename is still composed into a path",
    ).toEqual([]);
  });

  test("AC-5: the control — the carry still reads the ledger and still carries", () => {
    // Without this row the case above is satisfied by a carry step that
    // stopped working altogether, which is the same observable as a snapshot
    // cleanly removed. The scope gates still need the ledger; only the
    // snapshot went.
    const r = runCarry({
      list: [botComment(5, windowBody([round(1, [recorded("lib/a.ts", 1, "s", "alpha")])]))],
      files: { "lib/a.ts": "alpha\n" },
    });
    expect(r.state, "deleting the snapshot changed the carry's own reading").toBe(AI_REVIEW_CARRY_READ);
    expect(r.carried, "deleting the snapshot stopped findings being carried").toHaveLength(1);
  });

  test("AC-5: the adjudicator reads five AI_REVIEW_* variables, and the snapshot is not one", () => {
    // The property the nine deleted cases lacked. They proved a producer; this
    // proves there is a consumer, by reading the consumer.
    const script = readFileSync(join(ROOT, "scripts", "ai-review-findings.ts"), "utf8");
    const read = [...script.matchAll(/process\.env\[([A-Z_]+)\]/g)].map(m => m[1]);
    // Named in full rather than counted. `read.length > 0` was the earlier
    // form, and it could not fail for any of the three things this title
    // promises: it held for one variable, for five, and for a pair that
    // shared no name with these — so the title was the only place the
    // property was stated, which is the defect the deleted nine had.
    // These are the CONSTANT IDENTIFIERS as they are spelled in the
    // adjudicator's source, not the env names they resolve to; the
    // extractor reads source text, so that is what it can be wrong about.
    // The third since #1357: the changed files' line counts, which the
    // changed-files step writes before the reviewer runs.
    // The fourth since #4062: the replay mode, set by the unchanged-diff step on its one
    // command, which drops every gate but the split gate.
    expect(read, "the adjudicator no longer reads exactly these four AI_REVIEW_* variables itself")
      .toEqual([
        "AI_REVIEW_BALLOT_DIR_ENV",
        "AI_REVIEW_THREADS_PATH_VAR",
        "AI_REVIEW_LINE_COUNTS_PATH_VAR",
        "AI_REVIEW_SPLIT_REPLAY_VAR",
      ]);
    // The fifth since #2257: the checkout the suppression gate reads cited
    // lines from, because the generated step runs this outside the checkout.
    // Since #2669 it is read through `suppressionCheckoutRoot()`, the one
    // function the threads poster reads it through too, so it is asserted by
    // that call rather than by a `process.env[...]` in this file.
    expect(script.includes("suppressionCheckoutRoot()"), "the adjudicator no longer reads the checkout it is told")
      .toBe(true);
    expect(script, "the adjudicator imports the snapshot variable it never reads")
      .not.toContain(AI_REVIEW_LEDGER_SNAPSHOT_PATH_VAR);
  });
});

describe("AC-T1 (AC-1): the carry step writes the review threads", () => {
  const KEY = "lib/a.ts\u0000t:alpha\u0000unchecked index";
  const keyed = (key: string) => threadBody({ severity: "high", summary: "unchecked index" }, key);

  test("AC-T1a: a fetched thread reaches the gate's reader as a prior key", () => {
    const r = runCarry({ threadPages: [[{ isResolved: false, body: keyed(KEY) }]] });
    expect(r.threads, "the step wrote no thread list at all").not.toBeNull();
    const prior = priorKeysFrom(r.threads);
    expect(prior.status, `${r.threads}\n${r.stdout}${r.stderr}`).toBe("MEASURED");
    if (prior.status !== "MEASURED") throw new Error("unreachable");
    expect(prior.keys, "the bytes bash wrote parsed and produced no keys").toEqual([KEY]);
  });

  test("AC-T1b: the resolution flag survives the shell, both ways", () => {
    // Not decoration: `carryForwardFromThreads` drops a finding on this
    // field alone, and a transport that flattened it to a string would make
    // every thread read as open — which carries everything and looks fine.
    const r = runCarry({
      threadPages: [
        [
          { isResolved: true, body: keyed(`${KEY} one`) },
          { isResolved: false, body: keyed(`${KEY} two`) },
        ],
      ],
    });
    // `replies` since #1818 (CRC-N7): each thread's later comments, none here.
    // `id` since #3030, which this rig's threads do not carry.
    expect(JSON.parse(r.threads!)).toEqual([
      { id: null, isResolved: true, body: keyed(`${KEY} one`), replies: [] },
      { id: null, isResolved: false, body: keyed(`${KEY} two`), replies: [] },
    ]);
  });

  test("AC-T1c: every page is walked, and the cursor is the one GraphQL gave", () => {
    const r = runCarry({
      threadPages: [
        [{ isResolved: false, body: keyed("one") }],
        [{ isResolved: false, body: keyed("two") }],
        [{ isResolved: true, body: keyed("three") }],
      ],
    });
    const prior = priorKeysFrom(r.threads);
    expect(prior.status, `${r.threads}\n${r.stdout}${r.stderr}`).toBe("MEASURED");
    // Three, in order. A step that ignored the cursor serves page one three
    // times and this reads `["one","one","one"]`, which a length check alone
    // would not catch.
    expect(prior.status === "MEASURED" ? prior.keys : null).toEqual(["one", "two", "three"]);
  });

  test("AC-T1d: a failed POST writes NO file, and says so on the run", () => {
    // AC-4 at the writer. An empty list here would assert the pull request
    // has no threads, and the next round would post a duplicate of every
    // finding while reporting nothing unusual.
    const r = runCarry({ threadPages: null });
    expect(r.threads, "a failed fetch left bytes the adjudicator will key from").toBeNull();
    expect(r.stdout + r.stderr).toContain("could not be read");
    expect(priorKeysFrom(r.threads).status).toBe("UNMEASURED");
  });

  test("AC-T1e: a GraphQL error response writes NO file either", () => {
    // HTTP 200 with an `errors` array — a bad credential, a missing scope, a
    // deleted pull request. `curl -f` succeeds on all three, so this is the
    // failure a fetch cannot see from its exit code.
    const r = runCarry({
      threadsRaw: JSON.stringify({ errors: [{ message: "Bad credentials" }] }),
    });
    expect(r.threads).toBeNull();
    expect(r.stdout + r.stderr).toContain("Bad credentials");
  });

  test("AC-T1f: an unplumbed path writes nothing and does not disturb the carry", () => {
    // Every consumer that has not re-scaffolded. The step must behave as it
    // did before AC-1 rather than refusing.
    const r = runCarry({
      list: [botComment(5, windowBody([round(1, [recorded("lib/a.ts", 1, "unchecked index", "alpha")])]))],
      files: { "lib/a.ts": "alpha\n" },
      noThreadsPath: true,
    });
    expect(r.threads).toBeNull();
    expect(r.state, "an unplumbed thread path changed the carry's own reading").toBe(
      AI_REVIEW_CARRY_READ,
    );
    expect(r.carried, "the carry itself stopped working when the threads were not plumbed").toHaveLength(1);
  });

  test("AC-T1g: a merge_group entry writes an EMPTY list, which is a reading", () => {
    // No pull request, so nothing has been raised on one. MEASURED and
    // empty, not UNMEASURED — and it must not reach the network at all.
    const r = runCarry({ env: { [AI_REVIEW_EVENT_VAR]: "merge_group" } });
    expect(r.threads).toBe("[]");
    expect(priorKeysFrom(r.threads)).toEqual({ status: "MEASURED", keys: [] });
    expect(
      r.argv.some(a => a.includes("graphql")),
      "a merge_group entry queried GitHub for threads on a pull request it does not have",
    ).toBe(false);
  });

  test("AC-T1h: the MUTANT — the write removed — leaves the readers with nothing", () => {
    // Performed. Without this row every assertion above is satisfied by a
    // step that writes the file for some other reason.
    const real = buildCarryScript();
    // #3030: `threads_fetch` writes to the path it is handed, which the
    // carry step hands as this variable.
    const mutant = real.replace(`printf '%s' "\${threads_acc}" > "\${threads_out}"`, ":");
    expect(mutant, "the thread write was not found, so nothing was mutated").not.toBe(real);
    const pages = [[{ isResolved: false, body: keyed(KEY) }]];
    const m = runCarry({ threadPages: pages, script: mutant });
    expect(m.threads, "removing the write changed nothing, so the write decides no input").toBeNull();
    expect(runCarry({ threadPages: pages }).threads).not.toBeNull();
  });

  test("AC-T1i: the path is declared in the five steps that use it", () => {
    // One writer and TWO readers — the adjudicator and the thread poster —
    // and a step's `env:` does not carry forward. The poster is the one that
    // can open a duplicate, so a declaration missing there is AC-3 failing
    // while AC-1 looks satisfied. The fourth since #3030: the step that
    // re-reads the replies just before the adjudicator. The fifth since #4196:
    // the verifier-evidence step, which reads the sealed list for the questions.
    const yml = readFileSync(WORKFLOW, "utf8");
    const declarations = yml
      .split("\n")
      .filter(l => new RegExp(`^\\s+${AI_REVIEW_THREADS_PATH_VAR}: \\S`).test(l));
    expect(declarations, declarations.join("\n")).toHaveLength(5);
    expect(new Set(declarations.map(l => l.trim())).size, "the steps name different paths").toBe(1);
    expect(yml).toContain(`/${AI_REVIEW_THREADS_BASENAME}`);
  });
});

/**
 * AC-2 (Increment 1b): carry-forward decides "still unanswered" from an OPEN
 * thread, and treats a RESOLVED one as answered.
 *
 * ## The gate and this reader deliberately disagree, and that is the point
 *
 * `aiReviewSuppressionGate` asks "has this already been RAISED?", so a
 * resolved thread counts as raised and the finding is not posted twice. This
 * reader asks "is this still UNANSWERED?", so a resolved thread counts as
 * answered and the finding is dropped. Same input, two questions, two
 * answers. A single shared helper returning one boolean would have to pick
 * one of them and silently break the other — which is why the resolution flag
 * is read here rather than folded away in `priorKeysFrom`.
 *
 * ## Why this is not the anchor rule in different clothes
 *
 * The anchor rule asks the CODE whether a finding is fixed. It cannot see an
 * answer that is not a code change — a false positive closed with a reason,
 * which CRC-C3 exists for. Before this, answering such a thread left the
 * finding carried forever and the reviewer re-raised it every round. That is
 * CRC-N4 measured on #1616: eleven threads for three distinct findings.
 */
describe("AC-C8 (AC-2): a RESOLVED thread answers a carried finding", () => {
  const TEXT = "const n = xs[i]";
  const SUMMARY = "unchecked index";
  const FILE = "lib/a.ts";
  // `carryKey` is nullable, and a null here would spell "no key in the body",
  // which every row below would read as "no thread matched" — row (b) would
  // fail for a reason that has nothing to do with resolution. Refuse it at
  // the fixture rather than diagnosing it at the assertion.
  const liveKey = (): string => {
    const k = carryKey({ file: FILE, line: 1, summary: SUMMARY }, TEXT);
    if (k === null) throw new Error("carryKey returned null, so this fixture cannot key a thread");
    return k;
  };
  const ledger = () => [botComment(5, windowBody([round(5, [recorded(FILE, 1, SUMMARY, TEXT)])]))];
  const files = { [FILE]: `${TEXT}\n` };
  const thread = (isResolved: boolean, key: string = liveKey()) => ({
    isResolved,
    body: threadBody({ severity: "high", summary: SUMMARY }, key),
  });

  test("AC-C8a: the control — an OPEN thread leaves the finding carried", () => {
    // Without this row the next one is satisfied by a step that drops
    // everything the moment any thread exists.
    const r = runCarry({ list: ledger(), files, threadPages: [[thread(false)]] });
    expect(r.state).toBe(AI_REVIEW_CARRY_READ);
    expect(r.carried, "an open thread stopped the finding being carried").toHaveLength(1);
  });

  test("AC-C8b: a RESOLVED thread drops it, with the code UNCHANGED", () => {
    // The anchor still matches — `files` is identical to row (a) — so the
    // anchor rule carries. Only the resolution can drop it, which is the
    // whole criterion.
    const r = runCarry({ list: ledger(), files, threadPages: [[thread(true)]] });
    expect(r.state).toBe(AI_REVIEW_CARRY_READ);
    expect(
      r.carried,
      "a thread answered and resolved by a human still carried, so the reviewer re-raises it next round",
    ).toHaveLength(0);
  });

  test("AC-C8c: a resolved thread for a DIFFERENT finding drops nothing", () => {
    // The drop is keyed, not blanket. Without this, a reader that dropped
    // every finding whenever ANY resolved thread existed passes row (b).
    const r = runCarry({
      list: ledger(),
      files,
      threadPages: [[thread(true, `${FILE}\u0000t:something else\u0000a different summary`)]],
    });
    expect(r.carried, "an unrelated resolved thread answered this finding").toHaveLength(1);
  });

  test("AC-C8d: threads that could not be read carry, rather than resolving", () => {
    // The direction this must fail in. An unreadable thread list is not
    // evidence that anything was answered, and the costly error is the silent
    // drop — a live finding that vanishes with the check reporting CLEAN.
    const r = runCarry({ list: ledger(), files, threadPages: null });
    expect(
      r.carried,
      "an unreadable thread list was treated as every finding having been answered",
    ).toHaveLength(1);
  });
});

describe("AC-C8 (AC-2): the drop, performed", () => {
  const TEXT = "const n = xs[i]";
  const SUMMARY = "unchecked index";
  const FILE = "lib/a.ts";
  const ledger = () => [botComment(5, windowBody([round(5, [recorded(FILE, 1, SUMMARY, TEXT)])]))];
  const files = { [FILE]: `${TEXT}\n` };

  test("AC-C8e: the MUTANT — the resolved filter removed — carries the answered finding", () => {
    // Without this row, AC-C8b is satisfied by any step that drops the
    // finding for some other reason, and nothing says the resolution did it.
    // Removing the `--argjson` binding is the smallest edit that disarms the
    // filter without changing the jq program, so the mutant still parses.
    const real = buildCarryScript();
    const mutant = real.replace(` --argjson resolved "\${resolved_bodies}"`, ` --argjson resolved '[]'`);
    expect(mutant, "the resolved binding was not found, so nothing was mutated").not.toBe(real);

    const key = carryKey({ file: FILE, line: 1, summary: SUMMARY }, TEXT);
    expect(key, "the fixture could not key a thread").not.toBeNull();
    const pages = [[{ isResolved: true, body: threadBody({ severity: "high", summary: SUMMARY }, key) }]];

    expect(
      runCarry({ list: ledger(), files, threadPages: pages, script: mutant }).carried,
      "the mutant dropped it too, so the resolved threads are not what row (b) measures",
    ).toHaveLength(1);
    expect(
      runCarry({ list: ledger(), files, threadPages: pages }).carried,
      "the real script stopped dropping it, so row (b) is measuring nothing",
    ).toHaveLength(0);
  });
});

/**
 * AC-C9: the TWO NORMALISERS must fold case the same way.
 *
 * `carryKey` keys a thread body in TypeScript; the generated jq re-derives the
 * same key from that body with its own `norm`. They are two implementations of
 * one function, so the only thing that makes the pair correct is that they
 * agree on every input — and nothing above this block feeds either of them a
 * character the two could disagree about.
 *
 * jq's `norm` folds case with `ascii_downcase`. jq exposes no Unicode-aware
 * downcase at all (`builtins` offers `ascii_downcase` and `ascii_upcase` and
 * nothing else), so the agreement has to be bought on the TypeScript side:
 * `normalise` folds `[A-Z]` only, which is exactly what `ascii_downcase` does.
 *
 * Measured while writing this: the whitespace half of the same expression does
 * NOT diverge. Given `a b c　d`, jq's `[[:space:]]+` and JS's
 * `\s+` both yield `a b c d`, so the population of divergences in `norm` is
 * one, not two. The control below is what keeps this block honest if that ever
 * stops being true.
 */
describe("AC-C9 (AC-2): the jq and TypeScript normalisers fold case identically", () => {
  const TEXT = "const n = xs[i]";
  const FILE = "lib/a.ts";
  const files = { [FILE]: `${TEXT}\n` };

  // The pair differs in ONE respect: whether the summary carries a non-ASCII
  // uppercase letter. Everything else is held fixed, so a disagreement between
  // the rows can only be the case fold.
  const drops = (summary: string) => {
    const ledger = [botComment(5, windowBody([round(5, [recorded(FILE, 1, summary, TEXT)])]))];
    const key = carryKey({ file: FILE, line: 1, summary }, TEXT);
    expect(key, `the fixture could not key a thread for ${JSON.stringify(summary)}`).not.toBeNull();
    const pages = [[{ isResolved: true, body: threadBody({ severity: "high", summary }, key) }]];
    return runCarry({ list: ledger, files, threadPages: pages }).carried;
  };

  test("AC-C9a: the ASCII control — a resolved thread drops its finding", () => {
    // If this row ever goes red the next one proves nothing: both engines
    // would be failing to match for a reason that is not the case fold.
    expect(drops("UNCHECKED Index"), "the ASCII control did not drop").toHaveLength(0);
  });

  test("AC-C9b: a non-ASCII uppercase in the summary drops it too", () => {
    // Red before the fix. `.toLowerCase()` folded "É" to "é" while jq's
    // `ascii_downcase` left it alone, so the two engines keyed the same thread
    // differently, the resolved thread never matched, and the finding was
    // carried for ever — the reviewer re-raising a finding a human had already
    // answered, which is the CRC-N4 failure this whole increment exists to end.
    expect(
      drops("UNCHECKED Índex"),
      "a summary with a non-ASCII uppercase letter did not drop, so the TypeScript and jq " +
        "normalisers disagree about case and a resolved thread cannot answer the finding",
    ).toHaveLength(0);
  });

  test("AC-C9c: non-ASCII WHITESPACE folds the same way in both engines", () => {
    // `norm` has two axes and only one of them had a row. The whitespace
    // half was measured by hand — jq's `[[:space:]]+` and JS's `\s+` both
    // collapse NBSP, U+2028 and U+3000 — and then written down in a comment
    // instead of banked, which is the thing this repository keeps learning
    // not to do: a docblock saying a property holds is the reason nobody
    // tests it.
    //
    // It is green today, so this row is a REGRESSION control rather than a
    // bug fix. POSIX `[:space:]` is classically locale- and build-dependent,
    // so a future jq that narrowed it to ASCII while JS kept matching these
    // codepoints would reopen exactly the AC-C9b failure on the other axis,
    // silently, with nothing in the suite to catch it.
    expect(drops("unchecked index"), "NBSP folded differently").toHaveLength(0);
    expect(drops("unchecked index"), "U+2028 folded differently").toHaveLength(0);
    expect(drops("unchecked　index"), "U+3000 folded differently").toHaveLength(0);
  });
});

/**
 * AC-C10 (AC-2): an EMPTY thread file is unreadable, not "nothing resolved".
 *
 * `[ -f ]` asks whether the file exists. It does not ask whether it has any
 * bytes, and the two are different states: a job killed mid-write, a disk
 * that filled, an upload that produced the path and nothing else all leave a
 * present, zero-byte file.
 *
 * Measured: `jq -c '[...]' < /dev/null` exits **0** and prints **nothing** —
 * empty input is zero iterations, not an error. So the `if !` branch does not
 * fire, `resolved_bodies` becomes `""` instead of `'[]'`, and the later
 * `--argjson resolved ""` is handed something that is not JSON. jq's own
 * answer to that is `invalid JSON text passed to --argjson`, which kills the
 * carry jq outright — the one invocation that decides what carries.
 *
 * The guard is therefore the wrong SHAPE, not merely too narrow: it tests the
 * exit code of a command that succeeds in the failing case. The fix tests the
 * output instead. A non-empty stdout from `jq -c` is jq's own serialisation
 * and is valid JSON by construction, so emptiness is the whole check and no
 * second parse is needed.
 */
describe("AC-C10 (AC-2): a zero-byte thread file carries, rather than breaking the carry", () => {
  const TEXT = "const n = xs[i]";
  const SUMMARY = "unchecked index";
  const FILE = "lib/a.ts";
  const ledger = () => [botComment(5, windowBody([round(5, [recorded(FILE, 1, SUMMARY, TEXT)])]))];
  const files = { [FILE]: `${TEXT}\n` };

  // The partial write, performed on the INPUT. `threads_fetch` is made to
  // leave the file it always leaves, with no bytes in it — the shape an
  // interrupted job produces. The block under test is not touched.
  const truncatingWriter = () => {
    const real = buildCarryScript();
    const mutant = real.replace(`printf '%s' "\${threads_acc}" > "\${threads_out}"`, `: > "\${threads_out}"`);
    expect(mutant, "the thread write was not found, so no empty file was produced").not.toBe(real);
    return mutant;
  };

  test("AC-C10a: the control — a well-formed thread file leaves the carry working", () => {
    const r = runCarry({ list: ledger(), files, threadPages: [[]] });
    expect(r.state).toBe(AI_REVIEW_CARRY_READ);
    expect(r.carried, "the control did not carry, so row (b) proves nothing").toHaveLength(1);
  });

  test("AC-C10b: a present but EMPTY thread file still produces a reading", () => {
    const r = runCarry({ list: ledger(), files, threadPages: [[]], script: truncatingWriter() });
    expect(
      r.stdout + r.stderr,
      "jq was handed a non-JSON --argjson, so the one invocation that decides what carries died",
    ).not.toContain("invalid JSON text");
    expect(r.state, `${r.stdout}${r.stderr}`).toBe(AI_REVIEW_CARRY_READ);
    expect(
      r.carried,
      "an unreadable thread list dropped a finding instead of carrying it — the direction " +
        "that clears a live finding while the required check reports CLEAN",
    ).toHaveLength(1);
  });
});

/**
 * AC-T2 (AC-1): the malformed-repo guard tests for a MISSING SLASH.
 *
 * `threads_fetch` has to refuse a repository string it cannot address. The
 * first spelling asked `owner = name` — splitting on `/` and comparing the
 * halves — which is the right answer only because a slashless string leaves
 * both expansions equal to the whole string. It is also true of
 * `kubernetes/kubernetes`, `docker/docker`, `netty/netty` and every other
 * repository whose owner and name agree, and for those the step took the
 * UNMEASURED branch and never fetched. Thread-based suppression was dead for
 * that repository shape, permanently and quietly: reporting everything is the
 * designed fail-safe, so nothing goes red — the feature just never works.
 *
 * It did not bite this repository (`hornjason/pai-harness`), which is why
 * nothing here had caught it: the step shipped with no test over the guard at
 * all. The rows below are a triple rather than a pair, because a guard can be
 * wrong in two directions and the cheap fix for one direction is to delete
 * it:
 *
 *   (a) an ordinary `owner/name` is fetched           — the control
 *   (b) `owner` equal to `name` is fetched            — the false positive
 *   (c) a string with no slash is still REFUSED       — the true positive
 *
 * Row (c) is what stops "remove the guard" passing. Only the repository
 * string differs between the rows; the fake transport serves the same pages
 * whatever it is asked for, so a disagreement can only be the guard.
 */
describe("AC-T2 (AC-1): the malformed-repo guard reads the slash, not the halves", () => {
  const KEY = "lib/a.ts\u0000t:alpha\u0000unchecked index";
  const keyed = (key: string) => threadBody({ severity: "high", summary: "unchecked index" }, key);
  const pages = () => [[{ isResolved: false, body: keyed(KEY) }]];
  const withRepo = (repo: string) =>
    runCarry({ threadPages: pages(), env: { [AI_REVIEW_LEDGER_REPO_VAR]: repo } });

  test("AC-T2a: the control — an ordinary owner/name is fetched", () => {
    const r = withRepo("octocat/hello-world");
    expect(r.threads, `${r.stdout}${r.stderr}`).not.toBeNull();
    expect(priorKeysFrom(r.threads)).toEqual({ status: "MEASURED", keys: [KEY] });
  });

  test("AC-T2b: a repository whose owner EQUALS its name is fetched too", () => {
    const r = withRepo("kubernetes/kubernetes");
    expect(
      r.stdout + r.stderr,
      "a well-formed owner/name was called malformed, so suppression is dead for every " +
        "repository whose owner and name agree",
    ).not.toContain("is not owner/name");
    expect(r.threads, `${r.stdout}${r.stderr}`).not.toBeNull();
    expect(priorKeysFrom(r.threads)).toEqual({ status: "MEASURED", keys: [KEY] });
  });

  test("AC-T2c: a string with NO slash is still refused", () => {
    // Without this row, deleting the guard passes (a) and (b).
    const r = withRepo("pai-harness");
    expect(r.stdout + r.stderr, "a slashless repository string was accepted").toContain(
      "is not owner/name",
    );
    expect(r.threads, "a string that cannot address a query still produced a thread list").toBeNull();
  });
});

/**
 * AC-T3 (AC-4): an unreadable `pageInfo` is UNMEASURED, not "the last page".
 *
 * Every other reshape failure in `threads_fetch` goes through
 * `threads_unmeasured`. The end-of-pagination test did not, because it asked
 * `jq -e` for the value and treated any non-zero exit as "no more pages".
 * Measured on this jq:
 *
 * | response                  | `jq -e …pageInfo.hasNextPage` |
 * |---|---|
 * | `hasNextPage: true`       | 0 |
 * | `hasNextPage: false`      | 1 |
 * | `pageInfo` ABSENT         | 1 — the path yields null, and -e reports 1 for null |
 * | `pageInfo` a STRING       | 5 |
 *
 * The exit codes differ, and it makes no difference: the test was
 * `if ! <cmd>`, which takes ANY non-zero. All three lower rows were one
 * observable. A response that passed the `nodes | type == "array"` check and
 * then had no usable `pageInfo` wrote whatever had accumulated and returned
 * SUCCESS — a silently truncated thread list presented as a complete read.
 * Downstream that is the worst direction available: a short prior-key list
 * means a finding already raised is not recognised, so it is posted again,
 * which is the duplicate-per-round failure (#1616) this increment exists to
 * end.
 *
 * Row (c) is here because I first reasoned that a malformed `pageInfo` was
 * already safe, since jq distinguishes it with exit 5. It was not: the
 * branch never looked at which non-zero it got. Row (c) was red alongside
 * (b), and that is why the fix establishes the TYPE instead of refining the
 * exit-code reading.
 */
describe("AC-T3 (AC-4): the end of pagination is read as a value, not an exit code", () => {
  const page = (nodes: Array<{ isResolved: unknown; body: unknown }>, pageInfo: unknown) => ({
    data: {
      repository: {
        pullRequest: {
          reviewThreads: {
            ...(pageInfo === undefined ? {} : { pageInfo }),
            nodes: nodes.map(n => ({ isResolved: n.isResolved, comments: { nodes: [{ body: n.body }] } })),
          },
        },
      },
    },
  });
  const one = [{ isResolved: false, body: "k" }];

  test("AC-T3a: the control — hasNextPage false ends the walk and WRITES", () => {
    const r = runCarry({ threadsRaw: JSON.stringify(page(one, { hasNextPage: false, endCursor: null })) });
    expect(r.threads, `${r.stdout}${r.stderr}`).not.toBeNull();
    // `id` since #3030, which this page's thread does not carry.
    expect(JSON.parse(r.threads!)).toEqual([{ id: null, isResolved: false, body: "k", replies: [] }]);
  });

  test("AC-T3b: an ABSENT pageInfo is UNMEASURED, not a complete read", () => {
    const r = runCarry({ threadsRaw: JSON.stringify(page(one, undefined)) });
    expect(
      r.threads,
      "a response with no pageInfo wrote a thread list, so a truncated read is indistinguishable " +
        "from a complete one and every prior finding gets posted again",
    ).toBeNull();
    expect(r.stdout + r.stderr).toContain("pageInfo.hasNextPage");
  });

  test("AC-T3c: a MALFORMED pageInfo is UNMEASURED too", () => {
    // Red before the fix, alongside (b) — not, as I first assumed, already
    // refused because jq exits 5 here rather than 1. `if ! <cmd>` never
    // read the code.
    const r = runCarry({ threadsRaw: JSON.stringify(page(one, "not-an-object")) });
    expect(r.threads, "a malformed pageInfo produced a thread list").toBeNull();
  });
});
