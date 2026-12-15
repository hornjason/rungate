/**
 * #4650: the three readers outside the review job read a findings ledger that
 * is split across comments (#4568, #4633) WHOLE.
 *
 * Covers CRC-M16 and CRC-M12 (specs/CODE-REVIEW-CONVERGENCE-SPEC.md), which
 * stay true on a pull request whose ledger is split: the step-back reading
 * reports it past round 3 instead of reading it UNMEASURED, and the recorder
 * writes each round's reading instead of failing on a body over the limit.
 *
 * Every case reads a split ledger written by the persist step itself
 * (`buildPersistScript`, run twice under `bash -e` with `curl` stubbed, the
 * writes replayed onto the comment list), never one this file spelled out: a
 * fixture the reader's author wrote agrees with the reader by construction.
 *
 *  - SR-0 (fixture): rounds 4 and 5 sit across three comments and
 *    `selectLedgerComment` reads them whole.
 *  - SR-1/SR-2/SR-3: `readPull` (step-back-reading).
 *  - SR-5/SR-6: `scripts/crc-reading.ts` over a stubbed `gh`.
 *  - SR-8/SR-8b/SR-9: `scripts/record-ai-review-unmeasured.ts` over a stubbed
 *    `gh` that refuses a body over 65,536 characters, as the API does.
 *  - SR-11: `splitLedgerBodies`, `isGraphqlLedgerComment`, `wholeLedgerBody`.
 *
 * The hand mutants of the shared reader and the writer (SR-4, SR-7, SR-10) are
 * run by hand and reported in the pull request: each is one perl edit of the
 * source, a run of this file, and a `git checkout`.
 */
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  AI_REVIEW_EXECUTION_FILE_VAR,
  AI_REVIEW_FINDINGS_PATH_VAR,
  AI_REVIEW_LEDGER_API_VAR,
  AI_REVIEW_LEDGER_MAX_BODY,
  AI_REVIEW_LEDGER_PART_CHUNK_BYTES,
  AI_REVIEW_LEDGER_PR_VAR,
  AI_REVIEW_LEDGER_REPO_VAR,
  AI_REVIEW_LEDGER_SHA_VAR,
  AI_REVIEW_LEDGER_TOKEN_VAR,
  AI_REVIEW_ROUND_PATH_VAR,
  buildPersistScript,
} from "../lib/scaffold/ai-review-step";
import {
  AI_REVIEW_LEDGER_COMMENT_MARKER,
  AI_REVIEW_LEDGER_PART_MARKER_PREFIX,
  AI_REVIEW_LEDGER_READ,
  AI_REVIEW_LEDGER_UNREADABLE,
  STEP_BACK_REPAIRED,
  STEP_BACK_UNMEASURED,
  isGraphqlLedgerComment,
  ledgerPartOf,
  ledgerPartsDeclared,
  readLedger,
  selectLedgerComment,
  splitLedgerBodies,
  wholeLedgerBody,
} from "../lib/ai-review-rounds";
import { allRoundsFor } from "../lib/crc-reading";
import { ledgerWrites } from "../scripts/record-ai-review-unmeasured";
import { readPull } from "../scripts/step-back-reading";

setDefaultTimeout(120_000);

const REPO_ROOT = join(import.meta.dir, "..");
const LOGIN = "github-actions[bot]";

interface Rest {
  id: number;
  body: string;
  login: string;
  type: string;
}
interface Write {
  method: string;
  url: string;
  body: string;
}

const scratchDirs: string[] = [];
function scratch(): string {
  const d = mkdtempSync(join(tmpdir(), "sr-readers-"));
  scratchDirs.push(d);
  return d;
}
process.on("exit", () => {
  for (const d of scratchDirs) rmSync(d, { recursive: true, force: true });
});

/** One persist-step run over `list`, with `curl` stubbed; the writes it made, in order. */
function runPersist(list: Rest[], round: number, scenario: string): Write[] {
  const dir = scratch();
  const bin = join(dir, "bin");
  mkdirSync(bin);
  const writesDir = join(dir, "writes");
  mkdirSync(writesDir);
  const listPath = join(dir, "list.json");
  writeFileSync(
    listPath,
    JSON.stringify(list.map(c => ({ id: c.id, body: c.body, user: { type: c.type, login: c.login } }))),
  );
  const curl = [
    "#!/usr/bin/env bash",
    "mode=read; prev=''; body=''; last=''",
    'for a in "$@"; do',
    '  if [ "$prev" = "-X" ]; then mode="$a"; fi',
    '  if [ "$prev" = "--data-binary" ]; then body="$a"; fi',
    '  prev="$a"; last="$a"',
    "done",
    'if [ "$mode" != "read" ]; then',
    `  n=$(ls ${JSON.stringify(writesDir)}/*.head 2>/dev/null | wc -l | tr -d ' '); n=$((n + 1))`,
    `  printf '%s\\n%s\\n' "$mode" "$last" > ${JSON.stringify(writesDir)}/$n.head`,
    `  printf "%s" "$body" > ${JSON.stringify(writesDir)}/$n.body`,
    '  printf "%s" "{\\"id\\":5,\\"body\\":\\"run-9 ok\\"}"',
    "  exit 0",
    "fi",
    'pg=1; for a in "$@"; do case "$a" in *page=*) pg="${a##*page=}"; pg="${pg%%&*}";; esac; done',
    `if [ "$pg" = "1" ]; then cat ${JSON.stringify(listPath)}; else printf "[]"; fi`,
  ].join("\n");
  writeFileSync(join(bin, "curl"), `${curl}\n`, { mode: 0o755 });

  const work = join(dir, "work");
  mkdirSync(join(work, "lib"), { recursive: true });
  writeFileSync(join(work, "lib", "a.ts"), "one\ntwo\nthree\n");
  const git = (...args: string[]) =>
    spawnSync("git", args, {
      cwd: work,
      env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" },
      encoding: "utf8",
    });
  git("init", "-q", "-b", "main", ".");
  git("add", "-A");

  const findings = join(dir, "findings.json");
  writeFileSync(
    findings,
    JSON.stringify({
      verdict: "BLOCK",
      findings: [{ severity: "high", file: "lib/a.ts", line: 2, summary: "s", failure_scenario: scenario }],
    }),
  );
  const roundFile = join(dir, "round.txt");
  writeFileSync(roundFile, `review_round=${round}\nround_budget=3\nround_budget_spent=no\n`);
  const script = join(dir, "persist.sh");
  writeFileSync(script, buildPersistScript());
  const r = spawnSync("bash", ["-e", script], {
    cwd: work,
    env: {
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      GITHUB_RUN_ID: `run-${round}`,
      GITHUB_RUN_ATTEMPT: "1",
      GITHUB_SHA: "mergecommit0",
      [AI_REVIEW_FINDINGS_PATH_VAR]: findings,
      [AI_REVIEW_EXECUTION_FILE_VAR]: join(dir, "execution.json"),
      [AI_REVIEW_ROUND_PATH_VAR]: roundFile,
      [AI_REVIEW_LEDGER_PR_VAR]: "77",
      [AI_REVIEW_LEDGER_SHA_VAR]: "deadbeef",
      [AI_REVIEW_LEDGER_REPO_VAR]: "o/r",
      [AI_REVIEW_LEDGER_API_VAR]: "https://api.github.test",
      [AI_REVIEW_LEDGER_TOKEN_VAR]: "t",
    },
    encoding: "utf8",
    timeout: 90_000,
  });
  expect(r.status, `persist step failed: ${r.stderr}`).toBe(0);
  expect(r.stdout, "the round was not recorded").not.toContain("NOT recorded");
  const out: Write[] = [];
  for (let n = 1; ; n++) {
    let head: string;
    try {
      head = readFileSync(join(writesDir, `${n}.head`), "utf8");
    } catch {
      break;
    }
    const [method, url] = head.split("\n");
    const raw = readFileSync(join(writesDir, `${n}.body`), "utf8");
    out.push({ method, url, body: raw === "" ? "" : (JSON.parse(raw).body as string) });
  }
  return out;
}

/** Replay one write onto a comment list, as the API would. */
function apply(list: Rest[], w: Write): Rest[] {
  const idOf = () => Number(w.url.split("/").pop());
  if (w.method === "POST") {
    const next = Math.max(1000, ...list.map(c => c.id)) + 1;
    return [...list, { id: next, body: w.body, login: LOGIN, type: "Bot" }];
  }
  if (w.method === "PATCH") return list.map(c => (c.id === idOf() ? { ...c, body: w.body } : c));
  if (w.method === "DELETE") return list.filter(c => c.id !== idOf());
  throw new Error(`unknown write ${w.method}`);
}
const replay = (list: Rest[], ws: Write[]): Rest[] => ws.reduce(apply, list);

const marker = AI_REVIEW_LEDGER_COMMENT_MARKER;
/** Round 5's text quotes the ledger marker, so the last continuation does too (SR-2). */
const ROUND5 = `${marker} ${"y".repeat(20_000)}`;

/** The split ledger of the issue: round 4 (70,000 bytes), then round 5 (20,000), over three comments. */
function splitLedger(round5Text = ROUND5): Rest[] {
  const first = replay([], runPersist([], 4, "x".repeat(70_000)));
  return replay(first, runPersist(first, 5, round5Text));
}
const afterRound4 = (): Rest[] => replay([], runPersist([], 4, "x".repeat(70_000)));

const graphql = (list: Rest[]) =>
  list.map(c => ({ author: { login: "github-actions" }, body: c.body }));
const pullNode = (list: Rest[]) => ({
  number: 77,
  state: "OPEN",
  body: "a pull request with no re-scope line",
  comments: { totalCount: list.length, nodes: graphql(list) },
});

describe("SR-0: the fixture is a split ledger the reader reads whole", () => {
  test("rounds 4 and 5 sit across three comments", () => {
    const list = splitLedger();
    expect(list).toHaveLength(3);
    expect(ledgerPartsDeclared(list[0].body)).toBe(3);
    const sel = selectLedgerComment(list);
    expect(sel.status).toBe(AI_REVIEW_LEDGER_READ);
    const reading = readLedger((sel as { comment: { body: string } }).comment.body) as { rounds: { round: number }[] };
    expect(reading.rounds.map(r => r.round)).toEqual([4, 5]);
  });
});

describe("the step-back reading of a split ledger (CRC-M16)", () => {
  test("SR-1: the split ledger reads REPAIRED at round 5", () => {
    const row = readPull(pullNode(splitLedger()));
    expect(row.state).toBe(STEP_BACK_REPAIRED);
    expect(row.round).toBe(5);
  });

  test("SR-2: a continuation whose chunk quotes the ledger marker is not a second ledger", () => {
    const list = splitLedger();
    const quoting = list.slice(1).filter(c => c.body.includes(marker));
    expect(quoting.length, "no continuation quotes the marker: the case holds nothing").toBeGreaterThan(0);
    const row = readPull(pullNode(list));
    expect(row.state).toBe(STEP_BACK_REPAIRED);
    expect(row.round).toBe(5);
  });

  test("SR-3: with part 3 removed the reading is UNMEASURED and names the part", () => {
    const list = splitLedger().filter(c => !c.body.startsWith(`${AI_REVIEW_LEDGER_PART_MARKER_PREFIX}3/3`));
    expect(list).toHaveLength(2);
    const row = readPull(pullNode(list));
    expect(row.state).toBe(STEP_BACK_UNMEASURED);
    expect(row.detail).toContain("part 3 is missing");
  });
});

/** Run a script of this repository with `gh` stubbed: state in `dir`, one bun script as `gh`. */
function stubbedGh(dir: string, comments: Rest[]): { env: NodeJS.ProcessEnv; stateFile: string; writesFile: string } {
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  const stateFile = join(dir, "state.json");
  const writesFile = join(dir, "writes.jsonl");
  writeFileSync(stateFile, JSON.stringify(comments));
  writeFileSync(writesFile, "");
  writeFileSync(
    join(dir, "graphql.json"),
    JSON.stringify({
      data: {
        repository: {
          pullRequests: {
            nodes: [{ number: 77, merged: true, comments: { totalCount: comments.length, nodes: graphql(comments) } }],
          },
        },
      },
    }),
  );
  const gh = `#!/usr/bin/env bun
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
const dir = ${JSON.stringify(dir)};
const a = process.argv.slice(2);
const state = () => JSON.parse(readFileSync(dir + "/state.json", "utf8"));
if (a[0] === "api" && a[1] === "graphql") {
  process.stdout.write(readFileSync(dir + "/graphql.json", "utf8"));
} else if (a[0] === "api" && a.includes("--paginate")) {
  for (const c of state()) console.log(JSON.stringify({ id: c.id, body: c.body, login: c.login, type: c.type }));
} else if (a[0] === "api" && a.includes("--method")) {
  const method = a[a.indexOf("--method") + 1];
  const url = a.find((x) => x.startsWith("repos/")) ?? "";
  const f = a.indexOf("-f");
  const body = f === -1 ? "" : a[f + 1].replace(/^body=/, "");
  if (body.length > ${AI_REVIEW_LEDGER_MAX_BODY}) {
    console.error("gh: Validation Failed (HTTP 422): Body is too long");
    process.exit(1);
  }
  appendFileSync(dir + "/writes.jsonl", JSON.stringify({ method, url, body }) + "\\n");
  let list = state();
  const id = Number(url.split("/").pop());
  if (method === "POST") list.push({ id: Math.max(1000, ...list.map((c) => c.id)) + 1, body, login: "${LOGIN}", type: "Bot" });
  else if (method === "PATCH") list = list.map((c) => (c.id === id ? { ...c, body } : c));
  else if (method === "DELETE") list = list.filter((c) => c.id !== id);
  writeFileSync(dir + "/state.json", JSON.stringify(list));
} else {
  console.error("gh stub: unexpected " + a.join(" "));
  process.exit(1);
}
`;
  writeFileSync(join(bin, "gh"), gh);
  chmodSync(join(bin, "gh"), 0o755);
  return { env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}` }, stateFile, writesFile };
}

describe("the CRC reading of a split ledger (CRC-M16)", () => {
  function runCrc(list: Rest[]) {
    const dir = scratch();
    const g = stubbedGh(dir, list);
    const save = join(dir, "entries.json");
    const r = spawnSync(
      "bun",
      [join(REPO_ROOT, "scripts/crc-reading.ts"), "--lo", "77", "--hi", "77", "--repo", "o/r", "--save", save],
      { env: g.env, encoding: "utf8", cwd: dir },
    );
    return { r, save };
  }

  test("SR-5: crc-reading reads the split ledger whole and saves it whole", () => {
    const { r, save } = runCrc(splitLedger());
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).not.toContain("#77 UNMEASURED");
    const entries = JSON.parse(readFileSync(save, "utf8")) as { number: number; body: string }[];
    expect(entries).toHaveLength(1);
    expect(readLedger(entries[0].body).status).toBe(AI_REVIEW_LEDGER_READ);
    const counted = allRoundsFor(entries[0] as Parameters<typeof allRoundsFor>[0]);
    expect("refusal" in counted, JSON.stringify(counted)).toBe(false);
    expect((counted as { rounds: number }).rounds).toBe(2);
  });

  test("SR-6 (control): with a part missing crc-reading still prints UNMEASURED LEDGER_UNREADABLE", () => {
    const list = splitLedger().filter(c => !c.body.startsWith(`${AI_REVIEW_LEDGER_PART_MARKER_PREFIX}3/3`));
    const { r } = runCrc(list);
    expect(r.stdout).toContain("#77 UNMEASURED LEDGER_UNREADABLE");
  });
});

describe("the recorder writes a split ledger back across parts (CRC-M12)", () => {
  function runRecorder(list: Rest[]) {
    const dir = scratch();
    const g = stubbedGh(dir, list);
    const r = spawnSync(
      "bun",
      [join(REPO_ROOT, "scripts/record-ai-review-unmeasured.ts"), "--repo", "o/r", "--pr", "77", "--write"],
      { env: g.env, encoding: "utf8", cwd: dir },
    );
    const writes = readFileSync(g.writesFile, "utf8")
      .split("\n")
      .filter(Boolean)
      .map(l => JSON.parse(l) as Write);
    const state = JSON.parse(readFileSync(g.stateFile, "utf8")) as Rest[];
    return { r, writes, state };
  }
  const roundsOf = (list: Rest[]) => {
    const sel = selectLedgerComment(list);
    expect(sel.status).toBe(AI_REVIEW_LEDGER_READ);
    const reading = readLedger((sel as { comment: { body: string } }).comment.body) as {
      status: string;
      rounds: { round: number; findings: { failure_scenario: string }[] | null }[];
    };
    expect(reading.status).toBe(AI_REVIEW_LEDGER_READ);
    return reading.rounds;
  };

  test("SR-8: the recorder exits 0, records both rounds whole, sends nothing over the limit", () => {
    const before = splitLedger();
    const { r, writes, state } = runRecorder(before);
    expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(0);
    expect(r.stdout).toContain("posted: log_unreadable 2");
    for (const w of writes) expect(w.body.length).toBeLessThanOrEqual(AI_REVIEW_LEDGER_MAX_BODY);
    const rounds = roundsOf(state);
    const was = roundsOf(before);
    expect(rounds.map(x => x.round)).toEqual([4, 5]);
    expect(rounds.map(x => x.findings?.[0]?.failure_scenario)).toEqual(was.map(x => x.findings?.[0]?.failure_scenario));
    const stored = (selectLedgerComment(state) as { comment: { body: string } }).comment.body;
    expect(stored.split("log_unreadable").length - 1, "each round carries its recorded reading").toBeGreaterThanOrEqual(2);
    // No part of the old total is left: every continuation names the ledger comment's own total.
    const head = state.find(c => ledgerPartsDeclared(c.body) !== null)!;
    const total = ledgerPartsDeclared(head.body)!;
    const parts = state.filter(c => c.body.startsWith(AI_REVIEW_LEDGER_PART_MARKER_PREFIX));
    expect(parts).toHaveLength(total - 1);
    for (const p of parts) expect(ledgerPartOf(p.body)?.total, "a part of another total is left").toBe(total);
    expect(total, "the new total must not be the old one").not.toBe(3);
  });

  test.each([
    ["a three-comment ledger", () => splitLedger()],
    ["a two-comment ledger whose rewrite cuts to the old total", afterRound4],
  ])("SR-8b: %s reads whole after every write the recorder makes", (_name, make) => {
    const before = make();
    const { r, writes } = runRecorder(before);
    expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(0);
    expect(writes.length).toBeGreaterThan(1);
    const was = JSON.stringify(roundsOf(before).map(x => x.round));
    let list = before;
    for (const w of writes) {
      list = apply(list, w);
      const sel = selectLedgerComment(list);
      expect(sel.status, `after ${w.method} ${w.url}`).toBe(AI_REVIEW_LEDGER_READ);
      const reading = readLedger((sel as { comment: { body: string } }).comment.body) as { status: string; rounds: { round: number }[] };
      expect(reading.status).toBe(AI_REVIEW_LEDGER_READ);
      expect(JSON.stringify(reading.rounds.map(x => x.round))).toBe(was);
    }
    // The ledger comment is patched after every new continuation and before every old one is deleted.
    const methods = writes.map(w => w.method);
    expect(methods.lastIndexOf("POST")).toBeLessThan(methods.indexOf("PATCH"));
    if (methods.includes("DELETE")) expect(methods.indexOf("PATCH")).toBeLessThan(methods.indexOf("DELETE"));
  });

  test("SR-9 (control): a one-comment ledger that fits gets one PATCH and no part", () => {
    const small = replay([], runPersist([], 2, "small"));
    expect(small).toHaveLength(1);
    const { r, writes } = runRecorder(small);
    expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(0);
    expect(writes.map(w => w.method)).toEqual(["PATCH"]);
  });
});

describe("the shared pieces (SR-11)", () => {
  test("splitLedgerBodies: joined is the document; each chunk fits; 2 or more; never the old total", () => {
    const doc = `a${"é".repeat(40)}𝒳${"b".repeat(200)}`;
    for (const max of [8, 11, 64, 1000]) {
      for (const avoid of [null, 2, 3, 5]) {
        const chunks = splitLedgerBodies(doc, max, avoid);
        expect(chunks, `max ${max} avoid ${avoid}`).not.toBeNull();
        expect(chunks!.join("")).toBe(doc);
        expect(chunks!.length).toBeGreaterThanOrEqual(2);
        expect(chunks!.length).not.toBe(avoid);
        for (const c of chunks!) {
          expect(c).not.toBe("");
          expect(c).not.toContain("�");
        }
      }
    }
    for (const c of splitLedgerBodies(doc, 11, null)!.slice(1)) {
      expect(Buffer.byteLength(c, "utf8")).toBeLessThanOrEqual(11);
    }
    expect(splitLedgerBodies("x", 100, null)).toBeNull();
  });

  test("isGraphqlLedgerComment: the Actions bot and the marker, never a continuation or a person", () => {
    const body = `${marker}\nrest`;
    expect(isGraphqlLedgerComment({ author: { login: "github-actions" }, body })).toBe(true);
    expect(isGraphqlLedgerComment({ author: { login: "someone" }, body })).toBe(false);
    expect(isGraphqlLedgerComment({ author: null, body })).toBe(false);
    expect(
      isGraphqlLedgerComment({ author: { login: "github-actions" }, body: `${AI_REVIEW_LEDGER_PART_MARKER_PREFIX}2/3 -->\n${marker}` }),
    ).toBe(false);
  });

  test("wholeLedgerBody: one comment is itself; a missing part is named, not shortened", () => {
    const list = splitLedger();
    const g = graphql(list);
    const whole = wholeLedgerBody(list[0].body, g);
    expect(whole.status).toBe(AI_REVIEW_LEDGER_READ);
    expect(readLedger((whole as { body: string }).body).status).toBe(AI_REVIEW_LEDGER_READ);
    const short = wholeLedgerBody(list[0].body, g.slice(0, 2));
    expect(short.status).toBe(AI_REVIEW_LEDGER_UNREADABLE);
    expect((short as { reason: string }).reason).toContain("part 3 is missing");
    const single = `${marker}\n\`\`\`json\n[]\n\`\`\``;
    expect(wholeLedgerBody(single, [])).toEqual({ status: AI_REVIEW_LEDGER_READ, body: single });
  });

  test("ledgerWrites refuses a plan whose replay would not read whole", () => {
    const list = splitLedger();
    const candidates = list.map((c, i) => ({ id: i + 1, body: c.body, login: LOGIN, type: "Bot" }));
    const whole = (selectLedgerComment(candidates) as { comment: { body: string } }).comment.body;
    const primary = { id: 1, body: whole };
    const plan = ledgerWrites(candidates, primary, whole);
    expect("writes" in plan).toBe(true);
    // A body that is not a ledger cannot be written.
    const bad = ledgerWrites(candidates, primary, "nothing here");
    expect("error" in bad).toBe(true);
    expect(AI_REVIEW_LEDGER_PART_CHUNK_BYTES).toBeLessThan(AI_REVIEW_LEDGER_MAX_BODY);
  });
});
