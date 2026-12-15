/**
 * #4652 — the findings ledger keeps up to twelve rounds across comments, and
 * evicts only at the round cap.
 *
 * Serves CRC-N4 and CRC-N9 (CODE-REVIEW-CONVERGENCE-SPEC.md), both already
 * ticked: a window of a long pull request used to lose rounds at GitHub's
 * 65,536 character comment limit, long before the twelve-round cap, so a
 * blocking finding only an evicted round recorded was never carried again and
 * the waiver could not see three rounds. This does not complete CRC-N4 and
 * does not complete CRC-N9.
 *
 *  - WP-1  four rounds of the fleetglass #1361 shape are all kept, across parts
 *  - WP-2  each kept round's failure_scenario reads back byte for byte
 *  - WP-3  remedies are kept whole, no round is marked remedies_dropped
 *  - WP-4  (control) a window that fits is one PATCH and no part
 *  - WP-5  (control) the round cap still evicts the oldest round, and says so
 *  - WP-6  hand mutants: eviction put back where the split is, the one-comment
 *          ceiling raised out of reach; each is caught
 *
 * Each case runs the generated persist step with `curl` stubbed, replays its
 * writes onto the comment list and reads the result back through
 * `selectLedgerComment` and `readLedger`.
 */

import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AI_REVIEW_FINDINGS_PATH_VAR,
  AI_REVIEW_LEDGER_API_VAR,
  AI_REVIEW_LEDGER_MARKER,
  AI_REVIEW_LEDGER_MAX_BODY,
  AI_REVIEW_LEDGER_MAX_ROUNDS,
  AI_REVIEW_LEDGER_PR_VAR,
  AI_REVIEW_LEDGER_REMEDIES_DROPPED_FIELD,
  AI_REVIEW_LEDGER_REPO_VAR,
  AI_REVIEW_LEDGER_SHA_VAR,
  AI_REVIEW_LEDGER_TOKEN_VAR,
  AI_REVIEW_LEDGER_UNCHANGED_HEADROOM,
  AI_REVIEW_ROUND_PATH_VAR,
  buildPersistScript,
} from "../lib/scaffold/ai-review-step";
import { AI_REVIEW_LEDGER_READ, readLedger, selectLedgerComment } from "../lib/ai-review-rounds";

setDefaultTimeout(60_000);

const MAX = AI_REVIEW_LEDGER_MAX_BODY;
const TARGET = MAX - AI_REVIEW_LEDGER_UNCHANGED_HEADROOM;
/** The kept entries of fleetglass #1361, as the issue measured them: 16,198, 20,052 and 12,747 bytes. */
const SHAPE = [16_000, 20_000, 12_500];
const NEW_ROUND_SCENARIO = 15_000;
const REMEDY = "r".repeat(600);

const scenarioOf = (i: number, size: number) => `s${i}:`.padEnd(size, "x");

function priorRound(i: number, size: number, remedy?: string) {
  return {
    at: "2026-12-14T00:00:00Z",
    sha: "cafe",
    run: `old-${i}`,
    attempt: "1",
    round: i + 1,
    verdict: "BLOCK",
    findings: [
      {
        severity: "high",
        file: "lib/a.ts",
        line: 2,
        summary: `old finding ${i}`,
        failure_scenario: scenarioOf(i, size),
        ...(remedy === undefined ? {} : { remedy }),
      },
    ],
  };
}

const wrap = (doc: unknown) =>
  `${AI_REVIEW_LEDGER_MARKER}\n<details>\n\n\`\`\`json\n${JSON.stringify(doc)}\n\`\`\`\n</details>`;

interface Write {
  method: string;
  url: string;
  body: string;
}

/** Run the persist step over one prior ledger comment and return every write it made, in order. */
function runWriter(prior: unknown[], script = buildPersistScript()) {
  const dir = mkdtempSync(join(tmpdir(), "ai-review-window-parts-"));
  try {
    const bin = join(dir, "bin");
    mkdirSync(bin);
    const writes = join(dir, "writes");
    mkdirSync(writes);
    const listPath = join(dir, "list.json");
    const list = prior.length === 0 ? [] : [{ id: 5, user: { type: "Bot", login: "github-actions[bot]" }, body: wrap({ rounds: prior, truncated: 0 }) }];
    writeFileSync(listPath, JSON.stringify(list));
    // Every write, in order, as numbered files: a body carries backticks, so it never goes through a shell string.
    writeFileSync(
      join(bin, "curl"),
      [
        "#!/usr/bin/env bash",
        "mode=read",
        'prev=""',
        'body=""',
        'last=""',
        'for a in "$@"; do',
        '  if [ "$prev" = "-X" ]; then mode="$a"; fi',
        '  if [ "$prev" = "--data-binary" ]; then body="$a"; fi',
        '  prev="$a"',
        '  last="$a"',
        "done",
        'if [ "$mode" != "read" ]; then',
        `  n=$(ls ${JSON.stringify(writes)} | wc -l | tr -d ' '); n=$((n / 2 + 1))`,
        `  printf '%s\\n%s\\n' "$mode" "$last" > ${JSON.stringify(writes)}/$n.head`,
        `  printf "%s" "$body" > ${JSON.stringify(writes)}/$n.body`,
        '  printf "%s" "${STUB_WRITE_RESPONSE}"',
        "  exit 0",
        "fi",
        `cat ${JSON.stringify(listPath)}`,
      ].join("\n") + "\n",
      { mode: 0o755 },
    );
    const findings = join(dir, "findings.json");
    writeFileSync(
      findings,
      JSON.stringify({
        verdict: "BLOCK",
        findings: [
          {
            severity: "high",
            file: "lib/a.ts",
            line: 2,
            summary: "this round's finding",
            failure_scenario: scenarioOf(99, NEW_ROUND_SCENARIO),
            remedy: REMEDY,
          },
        ],
      }),
    );
    const round = join(dir, "round.txt");
    writeFileSync(round, `review_round=${prior.length + 1}\nround_budget=3\nround_budget_spent=no\n`);
    const work = join(dir, "work");
    mkdirSync(join(work, "lib"), { recursive: true });
    writeFileSync(join(work, "lib", "a.ts"), "one\ntwo\nthree\n");
    spawnSync("git", ["init", "-q", "-b", "main", "."], { cwd: work });
    spawnSync("git", ["add", "-A"], { cwd: work });
    writeFileSync(join(dir, "persist.sh"), script);
    const r = spawnSync("bash", ["-e", join(dir, "persist.sh")], {
      cwd: work,
      env: {
        PATH: `${bin}:${process.env.PATH ?? ""}`,
        STUB_WRITE_RESPONSE: JSON.stringify({ id: 5, body: "run-9 ok" }),
        GITHUB_RUN_ID: "run-9",
        GITHUB_RUN_ATTEMPT: "1",
        GITHUB_SHA: "mergecommit0",
        [AI_REVIEW_FINDINGS_PATH_VAR]: findings,
        [AI_REVIEW_ROUND_PATH_VAR]: round,
        [AI_REVIEW_LEDGER_PR_VAR]: "77",
        [AI_REVIEW_LEDGER_SHA_VAR]: "deadbeef",
        [AI_REVIEW_LEDGER_REPO_VAR]: "o/r",
        [AI_REVIEW_LEDGER_API_VAR]: "https://api.github.test",
        [AI_REVIEW_LEDGER_TOKEN_VAR]: "t",
      },
      encoding: "utf8",
    });
    expect(r.status, r.stderr).toBe(0);
    const sent: Write[] = [];
    const n = readdirSync(writes).length / 2;
    for (let i = 1; i <= n; i++) {
      const [method, url] = readFileSync(join(writes, `${i}.head`), "utf8").split("\n");
      sent.push({ method: method!, url: url!, body: readFileSync(join(writes, `${i}.body`), "utf8") });
    }
    // curl got the JSON-encoded body `{"body": "..."}`.
    const bodies = sent.map((w) => ({ ...w, body: (JSON.parse(w.body) as { body: string }).body }));
    return { writes: bodies, note: `${r.stdout}${r.stderr}`, comments: replay(list, bodies) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The comments the API would hold after the writes: a POST takes the next id, a PATCH replaces, a DELETE removes. */
function replay(list: { id: number; body: string }[], writes: Write[]) {
  const held = new Map<number, string>(list.map((c) => [c.id, c.body]));
  let next = 1000;
  for (const w of writes) {
    if (w.method === "POST") held.set(next++, w.body);
    else if (w.method === "PATCH") held.set(Number(w.url.split("/").pop()), w.body);
    else if (w.method === "DELETE") held.delete(Number(w.url.split("/").pop()));
  }
  return [...held].map(([id, body]) => ({ id, body, login: "github-actions[bot]", type: "Bot" }));
}

/** The ledger as a reader sees it, through its own selection. */
function readBack(comments: ReturnType<typeof replay>) {
  const sel = selectLedgerComment(comments as never) as { status: string; comment: { body: string } };
  expect(sel.status, "the ledger comment was not selected").toBe(AI_REVIEW_LEDGER_READ);
  const reading = readLedger(sel.comment.body) as any;
  expect(reading.status, "the ledger did not read back").toBe(AI_REVIEW_LEDGER_READ);
  return { rounds: (reading.rounds ?? reading.ledger?.rounds) as any[], truncated: (JSON.parse(sel.comment.body.split("```json\n")[1]!.split("\n```")[0]!) as { truncated?: number }).truncated };
}

const fourRoundWindow = () => SHAPE.map((s, i) => priorRound(i, s, REMEDY));

describe("WP: a window over one comment is written whole across parts (#4652)", () => {
  test("WP-1: four rounds of the fleetglass #1361 shape are all kept, across parts, none dropped", () => {
    const r = runWriter(fourRoundWindow());
    const read = readBack(r.comments);
    expect(read.rounds, "a round was evicted to make the window fit").toHaveLength(4);
    expect(read.rounds.map((x) => x.findings[0].summary)).toEqual(["old finding 0", "old finding 1", "old finding 2", "this round's finding"]);
    expect(Number(read.truncated ?? 0), "the truncated count moved").toBe(0);
    expect(r.note, "the write announced an eviction").not.toContain("were dropped");
    expect(r.writes.length, "the window was not split").toBeGreaterThan(1);
    for (const w of r.writes) expect(Buffer.byteLength(w.body, "utf8")).toBeLessThanOrEqual(MAX);
  });

  test("WP-2: each kept round's failure_scenario reads back byte for byte", () => {
    const read = readBack(runWriter(fourRoundWindow()).comments);
    const want = [...SHAPE.map((s, i) => scenarioOf(i, s)), scenarioOf(99, NEW_ROUND_SCENARIO)];
    expect(read.rounds.map((x) => x.findings[0].failure_scenario)).toEqual(want);
  });

  test("WP-3: remedies are kept whole, and no round is marked remedies_dropped", () => {
    const r = runWriter(fourRoundWindow());
    const read = readBack(r.comments);
    expect(read.rounds.map((x) => x.findings[0].remedy)).toEqual([REMEDY, REMEDY, REMEDY, REMEDY]);
    for (const x of read.rounds) expect(AI_REVIEW_LEDGER_REMEDIES_DROPPED_FIELD in x).toBe(false);
    expect(r.note).not.toContain("without its remedies");
  });

  test("WP-4 (control): a window that fits is one PATCH to the ledger comment and no part", () => {
    const r = runWriter([priorRound(0, 2_000)]);
    expect(r.writes.map((w) => w.method)).toEqual(["PATCH"]);
    expect(r.writes[0]!.url).toContain("/issues/comments/5");
    expect(Buffer.byteLength(r.writes[0]!.body, "utf8")).toBeLessThanOrEqual(TARGET);
    expect(readBack(r.comments).rounds).toHaveLength(2);
  });

  test("WP-5 (control): the round cap still evicts the oldest round and says so", () => {
    const prior = Array.from({ length: AI_REVIEW_LEDGER_MAX_ROUNDS }, (_, i) => priorRound(i, 200));
    const r = runWriter(prior);
    const read = readBack(r.comments);
    expect(read.rounds).toHaveLength(AI_REVIEW_LEDGER_MAX_ROUNDS);
    expect(read.rounds[0].findings[0].summary, "the oldest round was kept").toBe("old finding 1");
    expect(Number(read.truncated)).toBe(1);
    expect(r.note).toContain("-round cap");
    expect(r.writes.map((w) => w.method)).toEqual(["PATCH"]);
  });

  describe("WP-6: the cases can fail", () => {
    const script = buildPersistScript();
    const SPLIT = "split_needed=yes\nbreak\ndone";
    const CEILING = `-le ${TARGET} `;

    test("WP-6a: the anchors are present exactly once", () => {
      expect(script.split(SPLIT).length - 1, "the split branch moved").toBe(1);
      expect(script.split(CEILING).length - 1, "the one-comment ceiling moved").toBe(1);
    });

    test("M1: eviction put back where the split now is keeps fewer than 4 rounds", () => {
      const evict =
        'if [ "${keep}" -gt 1 ]; then keep=$((keep - 1)); continue; fi\nsplit_needed=yes\nbreak\ndone';
      const m = runWriter(fourRoundWindow(), script.replace(SPLIT, evict));
      expect(readBack(m.comments).rounds.length).toBeLessThan(4);
    });

    test("M2: a one-comment ceiling out of reach sends a body over the limit as one comment", () => {
      const m = runWriter(fourRoundWindow(), script.replace(CEILING, "-le 9999999 "));
      expect(m.writes).toHaveLength(1);
      expect(Buffer.byteLength(m.writes[0]!.body, "utf8")).toBeGreaterThan(MAX);
    });
  });
});
