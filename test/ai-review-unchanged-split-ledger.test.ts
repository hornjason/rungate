/**
 * #4651 (CRC-N2) — the unchanged-diff decide step reads a findings ledger that
 * is split across comments.
 *
 * Since #4580 a round too large for one comment is written as a ledger comment
 * plus continuation comments, and since #4641 the carry step reads it whole.
 * The decide step ("Decide whether this diff was already reviewed") used to read
 * only the ledger comment's own json block, which on a split ledger is the first
 * chunk of a cut document: every push then read "the ledger's rounds could not be
 * read" and ran a full three-run review, however unchanged its diff.
 *
 * Each case runs the real generated decide script (`buildUnchangedScript`) on a
 * real git fixture whose merge ref moved with the base while the diff did not,
 * with `curl` stubbed to answer from files. The split is built here in the
 * persist step's write shape (DS-0 binds it to the library reader).
 *
 * This does not complete CRC-N2: it keeps the unchanged-diff repeat working on
 * a pull request whose ledger is split.
 */

import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  AI_REVIEW_BUILT_ON_VAR,
  AI_REVIEW_EVENT_ACTION_VAR,
  AI_REVIEW_EVENT_VAR,
  AI_REVIEW_LEDGER_API_VAR,
  AI_REVIEW_LEDGER_BOT_LOGIN,
  AI_REVIEW_LEDGER_MARKER,
  AI_REVIEW_LEDGER_MAX_BODY,
  AI_REVIEW_LEDGER_PART_CHUNK_BYTES,
  AI_REVIEW_LEDGER_PART_MARKER_PREFIX,
  AI_REVIEW_LEDGER_PARTS_MARKER_PREFIX,
  AI_REVIEW_LEDGER_PR_VAR,
  AI_REVIEW_LEDGER_REPO_VAR,
  AI_REVIEW_LEDGER_TOKEN_VAR,
  buildUnchangedScript,
} from "../lib/scaffold/ai-review-step.ts";
import { AI_REVIEW_LEDGER_READ, selectLedgerComment } from "../lib/ai-review-rounds.ts";
import { commitFixture, configureFixtureIdentity, initFixtureRepo } from "./helpers/git-fixture.ts";

setDefaultTimeout(60_000);

const FENCE = "```";
const RUN_ID = "9001";
const PINNED = "0.0.0-test";

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, stdio: "pipe", encoding: "utf8" }).trim();

interface Rig {
  dir: string;
  repo: string;
  bin: string;
  base1: string;
  merge1: string;
  digest: string;
}

let cached: Rig | undefined;
afterAll(() => {
  if (cached) rmSync(cached.dir, { recursive: true, force: true });
});

function bot(id: number, body: string) {
  return { id, user: { type: "Bot", login: AI_REVIEW_LEDGER_BOT_LOGIN }, body };
}
type Comment = ReturnType<typeof bot>;

const runScript = (rig: Rig, script: string) => {
  const out = join(rig.dir, "out.txt");
  writeFileSync(out, "");
  const sh = join(rig.dir, "decide.sh");
  writeFileSync(sh, script);
  const r = spawnSync("bash", ["-e", sh], {
    cwd: rig.repo,
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${rig.bin}:${process.env.PATH}`,
      GITHUB_OUTPUT: out,
      [AI_REVIEW_EVENT_VAR]: "pull_request",
      [AI_REVIEW_EVENT_ACTION_VAR]: "synchronize",
      [AI_REVIEW_LEDGER_PR_VAR]: "12",
      [AI_REVIEW_LEDGER_TOKEN_VAR]: "t",
      [AI_REVIEW_LEDGER_REPO_VAR]: "o/r",
      [AI_REVIEW_LEDGER_API_VAR]: "https://api.example.invalid",
      [AI_REVIEW_BUILT_ON_VAR]: rig.base1,
      GITHUB_RUN_ID: RUN_ID,
      GITHUB_WORKFLOW_REF: "",
      GITHUB_RUN_NUMBER: "",
    },
  });
  const outputs: Record<string, string> = {};
  for (const l of readFileSync(out, "utf8").split("\n")) {
    const i = l.indexOf("=");
    if (i > 0) outputs[l.slice(0, i)] = l.slice(i + 1);
  }
  return { code: r.status, stdout: r.stdout, stderr: r.stderr, outputs };
};

function buildRig(): Rig {
  const dir = mkdtempSync(join(tmpdir(), "ai-review-unchanged-split-"));
  const repo = join(dir, "repo");
  mkdirSync(repo);
  initFixtureRepo(repo);
  configureFixtureIdentity(repo);
  writeFileSync(join(repo, "a.txt"), "one\ntwo\nthree\n");
  writeFileSync(join(repo, "other.txt"), "x\n");
  commitFixture(repo, "base0");
  const base0 = git(repo, "rev-parse", "HEAD");
  git(repo, "checkout", "-q", "-b", "feature");
  writeFileSync(join(repo, "a.txt"), "one\ntwo\nthree\nfour\n");
  commitFixture(repo, "the pull request's change");
  git(repo, "checkout", "-q", "-B", "main", base0);
  writeFileSync(join(repo, "other.txt"), "y\n");
  commitFixture(repo, "base moves");
  const base1 = git(repo, "rev-parse", "HEAD");
  git(repo, "checkout", "-q", "-B", "merge1", base1);
  git(repo, "merge", "-q", "--no-ff", "-m", "merge1", "feature");
  const merge1 = git(repo, "rev-parse", "HEAD");
  const bin = join(dir, "bin");
  mkdirSync(bin);
  // Pages of comments come from comments-<page>.json; a PATCH is kept by comment id.
  writeFileSync(
    join(bin, "curl"),
    `#!/usr/bin/env bash
dir=${JSON.stringify(dir)}
case "$*" in
  *"-X PATCH"*) all="$*"; id="\${all##*/issues/comments/}"; id="\${id%% *}"; cat > "$dir/patch-$id.json"; printf '%s\\n' "$id" >> "$dir/patches.log"; printf '{}' ;;
  *"/actions/runs/"*) printf '{"conclusion":"success"}' ;;
  *"/comments"*) all="$*"; pg="\${all##*page=}"; pg="\${pg%% *}"; [ -f "$dir/comments-$pg.json" ] || exit 22; cat "$dir/comments-$pg.json" ;;
  *) exit 22 ;;
esac
`,
  );
  chmodSync(join(bin, "curl"), 0o755);
  const rig: Rig = { dir, repo, bin, base1, merge1, digest: "" };
  // The digest of this diff, read the way the step reads it: no comments, so it stops after digesting.
  const r = runScript(rig, buildUnchangedScript(PINNED));
  rig.digest = r.outputs.digest ?? "";
  return rig;
}

function makeRig(): Rig {
  cached ??= buildRig();
  for (const f of readdirSync(cached.dir)) {
    if (/^(comments-|patch-|patches\.log)/.test(f)) rmSync(join(cached.dir, f), { force: true });
  }
  return cached;
}

/**
 * Findings with an em dash in them, in a unit whose length is not a divisor of jq's
 * 64 KiB stdin buffer, so a character straddles it: jq 1.8.1 reads a multi-byte
 * character cut by that buffer as U+FFFD when it slurps raw stdin (`-Rs`).
 */
const DASH_UNIT = "aaaaaaaaaaaaaaa—";

/** The document cut into parts of at most AI_REVIEW_LEDGER_PART_CHUNK_BYTES bytes, never inside a character. */
function chunksByBytes(doc: string): string[] {
  const out: string[] = [];
  let cur = "";
  let bytes = 0;
  for (const ch of doc) {
    const b = Buffer.byteLength(ch);
    if (bytes + b > AI_REVIEW_LEDGER_PART_CHUNK_BYTES) {
      out.push(cur);
      cur = "";
      bytes = 0;
    }
    cur += ch;
    bytes += b;
  }
  out.push(cur);
  return out;
}

function round(n: number, digest: string, padBytes: number, unit = "x") {
  return {
    at: `2026-12-14T00:00:0${n}Z`,
    sha: `sha${n}`,
    run: `11${n}`,
    round: n,
    verdict: "PASS",
    digest,
    padding: unit.repeat(Math.floor(padBytes / Buffer.byteLength(unit))),
    findings: [],
  };
}

/** Two rounds of about 65,000 bytes each, round 2 at this diff's digest. */
function document(digest: string): string {
  return JSON.stringify({ rounds: [round(1, "0".repeat(40), 65_000), round(2, digest, 65_000)], truncated: 0 });
}

function chunksOf(doc: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < doc.length; i += AI_REVIEW_LEDGER_PART_CHUNK_BYTES) {
    out.push(doc.slice(i, i + AI_REVIEW_LEDGER_PART_CHUNK_BYTES));
  }
  return out;
}

const continuation = (k: number, total: number, chunk: string, extra = "") =>
  [
    `${AI_REVIEW_LEDGER_PART_MARKER_PREFIX}${k}/${total} -->`,
    "<details>",
    `<summary>AI review findings ledger, part ${k} of ${total}</summary>`,
    "",
    `${FENCE}json`,
    chunk,
    FENCE,
    "</details>",
    extra,
  ].join("\n");

/** The ledger comment and its continuations, in the persist step's write shape. */
function splitLedger(chunks: string[]): Comment[] {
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
  for (let k = 2; k <= total; k++) comments.push(bot(100 + k, continuation(k, total, chunks[k - 1]!)));
  return comments;
}

function oneComment(digest: string): Comment[] {
  const doc = JSON.stringify({ rounds: [round(1, "0".repeat(40), 100), round(2, digest, 100)], truncated: 0 });
  return [bot(77, `${AI_REVIEW_LEDGER_MARKER}\n<details>\n\n${FENCE}json\n${doc}\n${FENCE}\n</details>`)];
}

function page(rig: Rig, n: number, comments: unknown[]) {
  writeFileSync(join(rig.dir, `comments-${n}.json`), JSON.stringify(comments));
}

const patched = (rig: Rig) =>
  existsSync(join(rig.dir, "patches.log")) ? readFileSync(join(rig.dir, "patches.log"), "utf8").trim().split("\n") : [];

const asCandidates = (cs: Comment[]) => cs.map(c => ({ id: c.id, type: c.user.type, login: c.user.login, body: c.body }));

/** The ledger document the library reader assembles from these comments. */
function readDocument(cs: Comment[]): { rounds: Array<Record<string, unknown>> } {
  const sel = selectLedgerComment(asCandidates(cs));
  expect(sel.status).toBe(AI_REVIEW_LEDGER_READ);
  const body = (sel as unknown as { comment: { body: string } }).comment.body;
  return JSON.parse(body.split(`${FENCE}json\n`)[1]!.split(`\n${FENCE}`)[0]!);
}

const IN_FULL_PARTS = "the ledger is split across comments and a part could not be read";

describe("#4651: the decide step reads a split ledger whole", () => {
  test("DS-0: the fixture is three comments, over one comment's limit, and the library reader reads both rounds", () => {
    const rig = makeRig();
    expect(rig.digest).toMatch(/^[0-9a-f]{40}$/);
    const comments = splitLedger(chunksOf(document(rig.digest)));
    expect(comments.length).toBe(3);
    expect(document(rig.digest).length).toBeGreaterThan(AI_REVIEW_LEDGER_MAX_BODY);
    expect(readDocument(comments).rounds.length).toBe(2);
  });

  test("DS-1: an unchanged push repeats round 2, and the record goes into the last part alone", () => {
    const rig = makeRig();
    const comments = splitLedger(chunksOf(document(rig.digest)));
    page(rig, 1, comments);
    const r = runScript(rig, buildUnchangedScript(PINNED));
    expect(r.outputs).toMatchObject({ unchanged: "yes", of_round: "2", conclusion: "success", digest: rig.digest });
    expect(patched(rig)).toEqual(["103"]);
    const body = (JSON.parse(readFileSync(join(rig.dir, "patch-103.json"), "utf8")) as { body: string }).body;
    expect(Buffer.byteLength(body)).toBeLessThanOrEqual(AI_REVIEW_LEDGER_MAX_BODY);
    comments[2]!.body = body;
    const doc = readDocument(comments);
    expect(doc.rounds.length).toBe(2);
    expect(doc.rounds[1]!.unchanged).toEqual([RUN_ID]);
    expect(doc.rounds[0]!.unchanged).toBeUndefined();
  });

  test("DS-8: a split ledger whose findings hold multi-byte characters is read and recorded whole", () => {
    const rig = makeRig();
    const doc = JSON.stringify({
      rounds: [round(1, "0".repeat(40), 65_000, DASH_UNIT), round(2, rig.digest, 65_000, DASH_UNIT)],
      truncated: 0,
    });
    const comments = splitLedger(chunksByBytes(doc));
    expect(comments.length).toBe(3);
    expect(doc).toContain("—");
    page(rig, 1, comments);
    const r = runScript(rig, buildUnchangedScript(PINNED));
    expect(r.outputs).toMatchObject({ unchanged: "yes", of_round: "2", conclusion: "success" });
    expect(patched(rig)).toEqual(["103"]);
    const body = (JSON.parse(readFileSync(join(rig.dir, "patch-103.json"), "utf8")) as { body: string }).body;
    expect(body).not.toContain("�");
    comments[2]!.body = body;
    const after = readDocument(comments);
    expect(after.rounds[1]!.unchanged).toEqual([RUN_ID]);
    expect(JSON.stringify({ rounds: after.rounds.map(x => ({ ...x, unchanged: undefined })), truncated: 0 })).toBe(doc);
  });

  test("DS-2: the ledger comment on page 1 beside 99 others, its parts on page 2", () => {
    const rig = makeRig();
    const comments = splitLedger(chunksOf(document(rig.digest)));
    const others = Array.from({ length: 99 }, (_, i) => ({ id: 5000 + i, user: { type: "User", login: "someone" }, body: "hi" }));
    page(rig, 1, [comments[0], ...others]);
    page(rig, 2, comments.slice(1));
    const r = runScript(rig, buildUnchangedScript(PINNED));
    expect(r.outputs).toMatchObject({ unchanged: "yes", of_round: "2" });
    expect(patched(rig)).toEqual(["103"]);
  });

  test("DS-3: a part missing runs the round in full, says the ledger is split, and writes nothing", () => {
    const rig = makeRig();
    const comments = splitLedger(chunksOf(document(rig.digest)));
    page(rig, 1, comments.filter(c => c.id !== 102));
    const r = runScript(rig, buildUnchangedScript(PINNED));
    expect(r.outputs.unchanged).toBe("no");
    expect(r.stdout).toContain(IN_FULL_PARTS);
    expect(patched(rig)).toEqual([]);
    // The last part missing is the same: the total says three, only two are found.
    page(rig, 1, comments.filter(c => c.id !== 103));
    const last = runScript(rig, buildUnchangedScript(PINNED));
    expect(last.outputs.unchanged).toBe("no");
    expect(last.stdout).toContain(IN_FULL_PARTS);
    expect(patched(rig)).toEqual([]);
  });

  test("DS-4: a continuation that quotes the marker, listed before the ledger comment, is not the ledger", () => {
    const rig = makeRig();
    const chunks = chunksOf(document(rig.digest));
    const comments = splitLedger(chunks);
    comments[1] = bot(102, continuation(2, 3, chunks[1]!, AI_REVIEW_LEDGER_MARKER));
    page(rig, 1, [comments[1], comments[0], comments[2]]);
    const r = runScript(rig, buildUnchangedScript(PINNED));
    expect(r.outputs).toMatchObject({ unchanged: "yes", of_round: "2" });
    expect(patched(rig)).toEqual(["103"]);
  });

  test("DS-5 (control): a one-comment ledger is read and PATCHed as before", () => {
    const rig = makeRig();
    const comments = oneComment(rig.digest);
    page(rig, 1, comments);
    const r = runScript(rig, buildUnchangedScript(PINNED));
    expect(r.outputs).toMatchObject({ unchanged: "yes", of_round: "2", conclusion: "success" });
    expect(patched(rig)).toEqual(["77"]);
    const body = (JSON.parse(readFileSync(join(rig.dir, "patch-77.json"), "utf8")) as { body: string }).body;
    const doc = JSON.parse(body.split(`${FENCE}json\n`)[1]!.split(`\n${FENCE}`)[0]!);
    expect(doc.rounds[1].unchanged).toEqual([RUN_ID]);
  });

  test("DS-5b (#4744): a rewritten body whose json block does not parse is not PATCHed, and the round runs in full", () => {
    const rig = makeRig();
    page(rig, 1, oneComment(rig.digest));
    const realJq = execFileSync("bash", ["-c", `PATH=${JSON.stringify(process.env.PATH)} command -v jq`], { encoding: "utf8" }).trim();
    const shim = join(rig.bin, "jq");
    // Plants a `\^` (no JSON escape) in the output of the one jq call that splices the new block into the body.
    writeFileSync(
      shim,
      String.raw`#!/usr/bin/env bash
case "$*" in
  *'split($c)'*) ${JSON.stringify(realJq)} "$@" | sed 's/"round"/"r\\^@ound"/g' ;;
  *) exec ${JSON.stringify(realJq)} "$@" ;;
esac
`,
    );
    chmodSync(shim, 0o755);
    try {
      const r = runScript(rig, buildUnchangedScript(PINNED));
      expect(r.outputs.unchanged).toBe("no");
      expect(r.stdout).toContain("could not be written onto round 2");
      expect(patched(rig)).toEqual([]);
    } finally {
      rmSync(shim);
    }
    // Control: without the shim the same input is written.
    const ok = runScript(rig, buildUnchangedScript(PINNED));
    expect(ok.outputs.unchanged).toBe("yes");
    expect(patched(rig)).toEqual(["77"]);
  });

  /** The last part holds only the document's closing, so the record would change the part before it. */
  function closingOnlyLast(digest: string): string[] {
    const doc = document(digest);
    const tail = doc.slice(doc.lastIndexOf("]"));
    expect(tail).toBe('],"truncated":0}');
    return [...chunksOf(doc.slice(0, doc.length - tail.length)), tail];
  }

  test("DS-6: when the record would change an earlier part, the round runs in full and nothing is written", () => {
    const rig = makeRig();
    page(rig, 1, splitLedger(closingOnlyLast(rig.digest)));
    const r = runScript(rig, buildUnchangedScript(PINNED));
    expect(r.outputs.unchanged).toBe("no");
    expect(r.stdout).toContain("could not be written onto round 2");
    expect(patched(rig)).toEqual([]);
  });

  describe("DS-7: hand mutants of the decide step are each caught", () => {
    const mutate = (from: string, to: string) => {
      const real = buildUnchangedScript(PINNED);
      expect(real.split(from).length - 1).toBe(1);
      return real.replace(from, () => to);
    };

    test("M1: without the continuation exclusion, DS-4's input runs in full", () => {
      const rig = makeRig();
      const chunks = chunksOf(document(rig.digest));
      const comments = splitLedger(chunks);
      comments[1] = bot(102, continuation(2, 3, chunks[1]!, AI_REVIEW_LEDGER_MARKER));
      page(rig, 1, [comments[1], comments[0], comments[2]]);
      const m = runScript(rig, mutate("(.body | startswith($pm) | not) and ", ""));
      expect(m.outputs.unchanged).toBe("no");
    });

    test("M2: never noticing the split reads only part 1, and runs in full", () => {
      const rig = makeRig();
      page(rig, 1, splitLedger(chunksOf(document(rig.digest))));
      const m = runScript(rig, mutate("startswith($p)' >/dev/null 2>&1; then", "startswith(\"never\")' >/dev/null 2>&1; then"));
      expect(m.outputs.unchanged).toBe("no");
    });

    test("M3: without the earlier-parts check, DS-6's input is written", () => {
      const rig = makeRig();
      page(rig, 1, splitLedger(closingOnlyLast(rig.digest)));
      const m = runScript(rig, mutate("if ($new | startswith($pre)) then", "if true then"));
      expect(m.outputs.unchanged).toBe("yes");
      // The closing-only fixture has four parts: the mutant writes the last one, and the ledger no longer reads.
      expect(patched(rig)).toEqual(["104"]);
    });
  });

  test("the committed workflow carries the split-aware walk and record", () => {
    const wf = readFileSync(join(import.meta.dir, "..", ".github", "workflows", "ai-review.yml"), "utf8");
    expect(wf).toContain(AI_REVIEW_LEDGER_PARTS_MARKER_PREFIX);
    expect(wf).toContain(IN_FULL_PARTS);
  });
});
