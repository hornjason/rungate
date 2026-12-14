/**
 * #4641 — the carry step reads a findings ledger that is split across comments.
 *
 * Since #4580 a round too large for one comment is written as a ledger comment
 * plus continuation comments. The carry step ("Carry forward what earlier
 * rounds raised…") used to read only the ledger comment's own json block, which
 * on a split ledger is the first chunk of a cut document: every later round
 * read the carry as UNMEASURED and started from nothing. CRC-N4's "a blocking
 * finding is re-reported until it is fixed" carried nothing there.
 *
 * Each case runs the real generated carry script under `bash -e` with `curl`
 * stubbed to answer from files, over a comment list in the persist step's write
 * shape. The fixture is built here (CS-0 binds it to the library reader), not
 * produced by running the persist step.
 */

import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  AI_REVIEW_CARRY_BASENAME,
  AI_REVIEW_CARRY_PATH_VAR,
  AI_REVIEW_CARRY_READ,
  AI_REVIEW_CARRY_STATE_KEY,
  AI_REVIEW_CARRY_UNMEASURED,
  AI_REVIEW_EVENT_VAR,
  AI_REVIEW_FINDINGS_KEY,
  AI_REVIEW_LEDGER_API_VAR,
  AI_REVIEW_LEDGER_BOT_LOGIN,
  AI_REVIEW_LEDGER_IDENTITY_V1,
  AI_REVIEW_LEDGER_MARKER,
  AI_REVIEW_LEDGER_PART_CHUNK_BYTES,
  AI_REVIEW_LEDGER_PART_MARKER_PREFIX,
  AI_REVIEW_LEDGER_PARTS_MARKER_PREFIX,
  AI_REVIEW_LEDGER_PR_VAR,
  AI_REVIEW_LEDGER_REPO_VAR,
  AI_REVIEW_LEDGER_ROUNDS_FIELD,
  AI_REVIEW_LEDGER_TEXT_FIELD,
  AI_REVIEW_LEDGER_TOKEN_VAR,
  buildCarryScript,
} from "../lib/scaffold/ai-review-step.ts";
import * as step from "../lib/scaffold/ai-review-step.ts";
import {
  AI_REVIEW_LEDGER_READ,
  readLedger,
  selectLedgerComment,
} from "../lib/ai-review-rounds.ts";

setDefaultTimeout(60_000);

const FENCE = "```";
const FILE = "src/a.ts";
const LINE_TEXT = "const alpha = 1;";

function bot(id: number, body: string, login: string = AI_REVIEW_LEDGER_BOT_LOGIN) {
  return { id, user: { type: "Bot", login }, body };
}

function round(n: number, summary: string, padBytes: number) {
  return {
    at: `t${n}`,
    sha: `sha${n}`,
    run: `run-${n}`,
    attempt: "1",
    identity: AI_REVIEW_LEDGER_IDENTITY_V1,
    round: n,
    padding: "x".repeat(padBytes),
    [AI_REVIEW_FINDINGS_KEY]: [
      { severity: "high", file: FILE, line: 1, summary, [AI_REVIEW_LEDGER_TEXT_FIELD]: LINE_TEXT },
    ],
  };
}

/** Two rounds of about 70,000 bytes each: one document of about 140,000 bytes. */
function document(): string {
  return JSON.stringify({
    [AI_REVIEW_LEDGER_ROUNDS_FIELD]: [round(1, "first round finding", 70_000), round(2, "second round finding", 70_000)],
    truncated: 0,
  });
}

/** The ledger comment and its continuations, in the persist step's write shape. */
function splitLedger(doc: string = document()): Array<ReturnType<typeof bot>> {
  const chunks: string[] = [];
  for (let i = 0; i < doc.length; i += AI_REVIEW_LEDGER_PART_CHUNK_BYTES) {
    chunks.push(doc.slice(i, i + AI_REVIEW_LEDGER_PART_CHUNK_BYTES));
  }
  const total = chunks.length;
  const comments = [
    bot(
      100,
      [
        AI_REVIEW_LEDGER_MARKER,
        `${AI_REVIEW_LEDGER_PARTS_MARKER_PREFIX}1/${total} -->`,
        "### AI review findings ledger",
        "",
        `${FENCE}json`,
        chunks[0]!,
        FENCE,
        "</details>",
        "",
      ].join("\n"),
    ),
  ];
  for (let k = 2; k <= total; k++) {
    comments.push(bot(100 + k, continuation(k, total, chunks[k - 1]!)));
  }
  return comments;
}

function continuation(k: number, total: number, chunk: string): string {
  return [
    `${AI_REVIEW_LEDGER_PART_MARKER_PREFIX}${k}/${total} -->`,
    "<details>",
    `<summary>AI review findings ledger, part ${k} of ${total}</summary>`,
    "",
    `${FENCE}json`,
    chunk,
    FENCE,
    "</details>",
    "",
  ].join("\n");
}

function runCarry(pages: unknown[][], script: string = buildCarryScript()) {
  const dir = mkdtempSync(join(tmpdir(), "ai-review-carry-split-"));
  try {
    const bin = join(dir, "bin");
    mkdirSync(bin);
    pages.forEach((p, i) => writeFileSync(join(dir, `page-${i + 1}.json`), JSON.stringify(p)));
    writeFileSync(
      join(bin, "curl"),
      [
        "#!/usr/bin/env bash",
        'pg=1',
        'for a in "$@"; do case "$a" in *page=*) pg="${a##*page=}"; pg="${pg%%&*}";; esac; done',
        `f=${JSON.stringify(dir)}/page-\${pg}.json`,
        'if [ -f "$f" ]; then cat "$f"; else printf "[]"; fi',
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    const work = join(dir, "work");
    mkdirSync(join(work, "src"), { recursive: true });
    writeFileSync(join(work, FILE), `${LINE_TEXT}\n`);
    const git = (...args: string[]) =>
      spawnSync("git", args, {
        cwd: work,
        env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" },
        encoding: "utf8",
      });
    git("init", "-q", "-b", "main", ".");
    git("add", "-A");

    const carryPath = join(dir, AI_REVIEW_CARRY_BASENAME);
    writeFileSync(join(dir, "carry.sh"), script);
    const r = spawnSync("bash", ["-e", join(dir, "carry.sh")], {
      cwd: work,
      env: {
        PATH: `${bin}:${process.env.PATH ?? ""}`,
        GITHUB_WORKSPACE: work,
        [AI_REVIEW_LEDGER_PR_VAR]: "77",
        [AI_REVIEW_LEDGER_REPO_VAR]: "o/r",
        [AI_REVIEW_LEDGER_API_VAR]: "https://api.github.test",
        [AI_REVIEW_LEDGER_TOKEN_VAR]: "t",
        [AI_REVIEW_EVENT_VAR]: "pull_request",
        [AI_REVIEW_CARRY_PATH_VAR]: carryPath,
      },
      encoding: "utf8",
      timeout: 60_000,
    });
    const file = existsSync(carryPath) ? readFileSync(carryPath, "utf8") : "";
    const state = file.split("\n")[0]?.replace(`${AI_REVIEW_CARRY_STATE_KEY}=`, "") ?? "";
    return { status: r.status, stderr: r.stderr ?? "", file, state };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** A page of 100 filler comments by a person, so the next page is read. */
function filler(from: number): unknown[] {
  return Array.from({ length: 100 }, (_, i) => ({ id: from + i, user: { type: "User", login: "someone" }, body: "hi" }));
}

describe("#4641: the carry step reads a split ledger whole", () => {
  test("CS-0: the fixture is three comments, and the library reader reads it whole", () => {
    const comments = splitLedger();
    expect(comments.length).toBe(3);
    const sel = selectLedgerComment(
      comments.map(c => ({ id: c.id, type: c.user.type, login: c.user.login, body: c.body })),
    );
    expect(sel.status).toBe(AI_REVIEW_LEDGER_READ);
    const reading = readLedger((sel as { comment: { body: string } }).comment.body);
    expect(reading.status).toBe(AI_REVIEW_LEDGER_READ);
    expect((reading as { rounds: unknown[] }).rounds.length).toBe(2);
  });

  test("CS-1: a split ledger reads READ, and both rounds' findings on an unchanged line are carried", () => {
    const r = runCarry([splitLedger()]);
    expect(r.status).toBe(0);
    expect(r.state).toBe(AI_REVIEW_CARRY_READ);
    expect(r.file).toContain("first round finding");
    expect(r.file).toContain("second round finding");
  });

  test("CS-2: parts on a later page than the ledger comment are read", () => {
    const [ledger, ...parts] = splitLedger();
    const r = runCarry([[ledger!, ...filler(1000).slice(1)], [...filler(2000), ...parts].slice(0, 100), parts.slice(0)]);
    // Page 1 is full (the ledger and 99 fillers), so the walk must go on; page
    // 2 is full of fillers; the parts sit on page 3, a short page.
    expect(r.state).toBe(AI_REVIEW_CARRY_READ);
    expect(r.file).toContain("second round finding");
  });

  test("CS-3: a missing part reads UNMEASURED, says the ledger is split, and carries nothing", () => {
    const [ledger, first] = splitLedger();
    const r = runCarry([[ledger!, first!]]);
    expect(r.state).toBe(AI_REVIEW_CARRY_UNMEASURED);
    expect(r.file).toContain("split across comments");
    expect(r.file).not.toContain("first round finding");
  });

  test("CS-4: a part on two comments reads UNMEASURED", () => {
    const comments = splitLedger();
    const r = runCarry([[...comments, bot(900, comments[2]!.body)]]);
    expect(r.state).toBe(AI_REVIEW_CARRY_UNMEASURED);
    expect(r.file).toContain("split across comments");
  });

  test("CS-4b: a split ledger whose parts may lie past the page bound reads UNMEASURED and says so", () => {
    const pages: unknown[][] = [[splitLedger()[0]!, ...filler(1).slice(1)]];
    for (let p = 2; p <= 25; p++) pages.push(filler(p * 1000));
    const r = runCarry(pages);
    expect(r.state).toBe(AI_REVIEW_CARRY_UNMEASURED);
    expect(r.file).toContain("split across comments");
    expect(r.file).toContain("pages of comments");
  });

  test("CS-4c: a part of another total in place of a real part reads UNMEASURED", () => {
    const comments = splitLedger();
    const last = comments[comments.length - 1]!;
    const total = comments.length; // the ledger comment is part 1 of N
    const other = { ...last, body: last.body.replace(`${total}/${total} -->`, `${total}/${total + 1} -->`) };
    expect(other.body).not.toBe(last.body);
    const r = runCarry([[...comments.slice(0, -1), other]]);
    expect(r.state).toBe(AI_REVIEW_CARRY_UNMEASURED);
    expect(r.file).toContain("split across comments");
    expect(r.file).not.toContain("first round finding");
  });

  test("CS-5: a continuation that quotes the marker and is older than the ledger comment is never the ledger", () => {
    const comments = splitLedger();
    // Its chunk quotes the ledger marker; it opens with the continuation marker.
    const quoting = bot(1, `${AI_REVIEW_LEDGER_PART_MARKER_PREFIX}2/9 -->\n${AI_REVIEW_LEDGER_MARKER}\n${FENCE}json\n[]\n${FENCE}\n`);
    const r = runCarry([[quoting, ...comments]]);
    expect(r.state).toBe(AI_REVIEW_CARRY_READ);
    expect(r.file).toContain("first round finding");
  });

  test("CS-6 (control): a one-comment ledger reads as before", () => {
    const body = [
      AI_REVIEW_LEDGER_MARKER,
      "### AI review findings ledger",
      "",
      `${FENCE}json`,
      JSON.stringify({ [AI_REVIEW_LEDGER_ROUNDS_FIELD]: [round(1, "only round finding", 0)] }),
      FENCE,
      "",
    ].join("\n");
    const r = runCarry([[bot(100, body)]]);
    expect(r.state).toBe(AI_REVIEW_CARRY_READ);
    expect(r.file).toContain("only round finding");
  });

  test("CS-7: the carry step and the persist step both contain the one assembly program", () => {
    expect(step.AI_REVIEW_LEDGER_ASSEMBLE_JQ).toContain('error("parts")');
    const workflow = readFileSync(join(import.meta.dir, "..", ".github", "workflows", "ai-review.yml"), "utf8");
    // The committed workflow holds it in the carry step and in the persist
    // step, each indented as the YAML block is: read the indent off the first
    // program line, apply it to every line, and count whole-program matches.
    const lines = step.AI_REVIEW_LEDGER_ASSEMBLE_JQ.split("\n");
    const firstLine = lines.find(l => l.trim() !== "")!;
    const at = workflow.indexOf(firstLine.trim());
    const lineStart = workflow.lastIndexOf("\n", at) + 1;
    const prefix = workflow.slice(lineStart, at).slice(0, -(firstLine.length - firstLine.trimStart().length));
    const indented = lines.map(l => (l.trim() === "" ? l : prefix + l)).join("\n");
    expect(workflow.split(indented).length - 1).toBe(2);
    expect(buildCarryScript()).toContain(step.AI_REVIEW_LEDGER_ASSEMBLE_JQ);
    // The persist generator runs the constant too, and the program is spelled
    // once in the generator source: a byte-identical inline copy in the persist
    // step would keep the workflow count at 2 but fail both lines below.
    expect(step.buildPersistScript()).toContain(step.AI_REVIEW_LEDGER_ASSEMBLE_JQ);
    const source = readFileSync(join(import.meta.dir, "..", "lib", "scaffold", "ai-review-step.ts"), "utf8");
    expect(source.split("def chunk").length - 1).toBe(1);
  });

  describe("CS-8: hand mutants of the carry step are each caught", () => {
    const real = buildCarryScript();

    function mutate(from: string, to: string): string {
      expect(real.split(from).length - 1).toBe(1);
      return real.replace(from, () => to);
    }

    test("M1: without the continuation exclusion, CS-5's input no longer reads READ", () => {
      const m = mutate(
        "(.body | startswith($pm) | not) and ",
        "",
      );
      expect(m).not.toBe(real);
      const comments = splitLedger();
      const quoting = bot(1, `${AI_REVIEW_LEDGER_PART_MARKER_PREFIX}2/9 -->\n${AI_REVIEW_LEDGER_MARKER}\n${FENCE}json\n[]\n${FENCE}\n`);
      const r = runCarry([[quoting, ...comments]], m);
      // The mutant takes the quoting continuation (an empty array) for the
      // ledger: it reads READ and carries nothing, where CS-5's real script
      // carries the first round's finding.
      expect(r.status).toBe(0);
      expect(r.state).toBe(AI_REVIEW_CARRY_READ);
      expect(r.file).not.toContain("first round finding");
    });

    test("M2: never noticing the split reads only part 1, and CS-1's input is no longer READ", () => {
      const m = mutate("      carry_split=yes\n", "      carry_split=no\n      carry_read_complete=yes\n      break\n");
      const r = runCarry([splitLedger()], m);
      expect(r.state).toBe(AI_REVIEW_CARRY_UNMEASURED);
    });

    test("M3: stopping the walk at the ledger comment misses parts on a later page", () => {
      const m = mutate("      carry_split=yes\n", "      carry_split=yes\n      carry_read_complete=yes\n      break\n");
      const [ledger, ...parts] = splitLedger();
      const r = runCarry([[ledger!, ...filler(1000).slice(1)], parts], m);
      expect(r.state).toBe(AI_REVIEW_CARRY_UNMEASURED);
    });
  });
});
