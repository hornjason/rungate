/**
 * #3365, toward CRC-A8 (CODE-REVIEW-CONVERGENCE-SPEC.md): the collector the
 * cross-PR sink (#3318) was missing. `scripts/promote-review-repeats.ts` reads
 * ledger files a caller hands it; this fetches them, one per merged pull
 * request, and leaves the decision to the sink.
 *
 * What it does NOT do, and the tests below say so: it writes no instruction
 * file and runs on no schedule; CRC-A8's tick is #3400's.
 *
 * What separates pass from fail: a pull request with no ledger comment is
 * counted apart from a fetch that failed (CL-2 vs CL-3), and one failed fetch
 * writes nothing at all (CL-3), because a window with an unread pull request
 * has not shown there is no repeat. A mutant reading a marker in a person's
 * comment as the ledger reds CL-4; one taking either of two bot ledgers reds
 * CL-8; one that skips a failed fetch reds CL-3.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { AI_REVIEW_LEDGER_COMMENT_MARKER } from "../lib/ai-review-rounds";
import { collectLedgers, pickLedgerComment, writeLedgerFiles } from "../lib/review-ledger-collect";
import { crossPrRepeats, readLedgerComment } from "../lib/review-repeat-sink";

const ledger = (cls: string, round = 1) =>
  `${AI_REVIEW_LEDGER_COMMENT_MARKER}\n<details>\n\n\`\`\`json\n` +
  JSON.stringify({
    identity: "file+text+summary@v1",
    rounds: [{ round, findings: [{ file: "a.ts", text: "t", summary: `s ${cls}`, defectClass: cls }] }],
    truncated: false,
  }) +
  "\n```\n</details>";

let dir: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "ledger-collect-"));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("#3365: collecting a window of ledgers", () => {
  const bot = (body: string, id = 1) => ({ id, body, login: "github-actions[bot]", type: "Bot" });
  const person = (body: string, id = 2) => ({ id, body, login: "somebody", type: "User" });

  test("CL-1: the workflow bot's ledger comment is the ledger", () => {
    const l = ledger("real-class");
    expect(pickLedgerComment([person("hello"), bot(l)])).toEqual({ status: "FOUND", body: l });
    expect(pickLedgerComment([person("hello")])).toEqual({ status: "NONE" });
  });

  test("CL-4: a person's comment that carries or quotes the marker is not a ledger", () => {
    const real = ledger("real-class");
    const forged = ledger("planted-class");
    const quoted = `I saw ${AI_REVIEW_LEDGER_COMMENT_MARKER} in the output and wondered`;
    expect(pickLedgerComment([bot(real), person(forged), person(quoted, 3)])).toEqual({ status: "FOUND", body: real });
    expect(pickLedgerComment([person(forged)])).toEqual({ status: "NONE" });
  });

  test("CL-8: two bot ledgers are UNMEASURED, never the first or the last", () => {
    const got = pickLedgerComment([bot(ledger("a"), 1), bot(ledger("b"), 9)]);
    expect(got.status).toBe("UNMEASURED");
  });

  test("CL-2: a pull request with no ledger is counted apart from a failed fetch", async () => {
    const got = await collectLedgers([1, 2, 3], async pr =>
      pr === 2 ? { status: "NONE" } : { status: "FOUND", body: ledger(`c${pr}`) },
    );
    expect(got.status).toBe("MEASURED");
    if (got.status !== "MEASURED") return;
    expect(got.ledgers.map(l => l.pr)).toEqual(["1", "3"]);
    expect(got.noLedger).toEqual(["2"]);
  });

  test("CL-3: one failed fetch makes the whole window UNMEASURED and names it", async () => {
    const got = await collectLedgers([1, 2, 3], async pr =>
      pr === 2 ? { status: "UNMEASURED", reason: "HTTP 502" } : { status: "FOUND", body: ledger("c") },
    );
    expect(got.status).toBe("UNMEASURED");
    if (got.status !== "UNMEASURED") return;
    expect(got.unmeasured).toEqual([{ pr: "2", reason: "HTTP 502" }]);
  });

  test("CL-3b: a fetcher that throws is UNMEASURED, never an empty window", async () => {
    const got = await collectLedgers([7], async () => {
      throw new Error("network down");
    });
    expect(got.status).toBe("UNMEASURED");
  });

  test("CL-5: an empty window of pull requests is UNMEASURED, not 'nothing recurs'", async () => {
    const got = await collectLedgers([], async () => ({ status: "NONE" }));
    expect(got.status).toBe("UNMEASURED");
  });

  test("CL-5b: a window where no pull request had a ledger is UNMEASURED", async () => {
    const got = await collectLedgers([1, 2], async () => ({ status: "NONE" }));
    expect(got.status).toBe("UNMEASURED");
  });

  test("CL-6: written files are the names the sink reads, and the sink counts distinct PRs from them", async () => {
    const got = await collectLedgers([11, 12, 13, 14], async pr =>
      pr === 14 ? { status: "NONE" } : { status: "FOUND", body: ledger("shared-class", pr) },
    );
    if (got.status !== "MEASURED") throw new Error("expected MEASURED");
    const out = join(dir, "window");
    const paths = writeLedgerFiles(out, got.ledgers);
    expect(readdirSync(out).sort()).toEqual(["pr-11.md", "pr-12.md", "pr-13.md"]);
    expect(paths.length).toBe(3);

    const readings = paths.map(p => {
      const pr = p.replace(/^.*pr-/, "").replace(/\.md$/, "");
      return readLedgerComment(pr, readFileSync(p, "utf-8"));
    });
    const repeats = crossPrRepeats(readings, { date: "2026-12-01T00:00:00Z" });
    expect(repeats.length).toBe(1);
  });

  test("CL-7: a directory that already holds a window's files is refused, and the old files are untouched", () => {
    const out = join(dir, "stale");
    writeLedgerFiles(out, [{ pr: "1", body: ledger("old") }]);
    expect(() => writeLedgerFiles(out, [{ pr: "2", body: ledger("new") }])).toThrow(/already holds 1 ledger file/);
    expect(readdirSync(out)).toEqual(["pr-1.md"]);
  });

  test("CL-8: a write that fails partway leaves none of this call's files behind", () => {
    const out = join(dir, "partial");
    mkdirSync(out, { recursive: true });
    // pr-x/y.md names a directory that does not exist, so the second write throws (ENOENT)
    // after pr-1.md is on disk; the stale-file check passes because nothing matches pr-*.md yet.
    expect(() => writeLedgerFiles(out, [{ pr: "1", body: ledger("a") }, { pr: "x/y", body: ledger("b") }])).toThrow(/ENOENT/);
    expect(readdirSync(out)).toEqual([]);
  });
});

/**
 * The script, run for real with a stand-in `gh` first on PATH: pagination
 * (`--slurp` pages), the bot rule, and "a failed fetch writes nothing" are
 * properties of the script's own flow, so they are observed there.
 */
describe("#3365: scripts/collect-review-ledgers.ts", () => {
  const SCRIPT = join(import.meta.dir, "..", "scripts", "collect-review-ledgers.ts");
  let fake: string;
  beforeAll(() => {
    fake = join(dir, "fake-gh");
    mkdirSync(fake, { recursive: true });
    writeFileSync(
      join(fake, "gh"),
      `#!/bin/sh
case "$1 $2" in
  "repo view") echo o/r ;;
  "pr list") cat "$FIX/prs" ;;
  "api repos/o/r/issues/"*) n=$(basename "$(dirname "$2")"); [ -f "$FIX/$n.fail" ] && { echo boom >&2; exit 1; }; cat "$FIX/$n.json" ;;
  *) echo "unexpected: $*" >&2; exit 9 ;;
esac
`,
    );
    chmodSync(join(fake, "gh"), 0o755);
  });

  const comment = (body: string, login = "github-actions[bot]", type = "Bot", id = 1) => ({ id, body, user: { login, type } });
  const setup = (name: string, prs: number[], pages: Record<number, unknown>, failing: number[] = []) => {
    const fix = join(dir, `fix-${name}`);
    mkdirSync(fix, { recursive: true });
    writeFileSync(join(fix, "prs"), prs.join("\n") + "\n");
    for (const [n, p] of Object.entries(pages)) writeFileSync(join(fix, `${n}.json`), JSON.stringify(p));
    for (const n of failing) writeFileSync(join(fix, `${n}.fail`), "");
    return fix;
  };
  const run = (fix: string, out: string) =>
    spawnSync("bun", [SCRIPT, "--out", out, "--limit", "5"], {
      encoding: "utf-8",
      env: { ...process.env, PATH: `${fake}:${process.env.PATH}`, FIX: fix },
    });

  test("CS-1: a ledger on the SECOND page is found, a forged one is not, and the files carry the bot's text", () => {
    const real = ledger("real");
    const fix = setup("ok", [10, 11], {
      10: [[comment("chatter", "somebody", "User", 5)], [comment(real)]],
      11: [[comment(ledger("planted"), "somebody", "User", 6)]],
    });
    const out = join(dir, "cs1");
    const r = run(fix, out);
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
    expect(readdirSync(out)).toEqual(["pr-10.md"]);
    expect(readFileSync(join(out, "pr-10.md"), "utf-8")).toBe(real);
    expect(r.stdout).toContain("#11");
  });

  test("CS-2: one pull request whose comments cannot be fetched refuses the window and writes nothing", () => {
    const fix = setup("fail", [10, 11], { 10: [[comment(ledger("a"))]] }, [11]);
    const out = join(dir, "cs2");
    const r = run(fix, out);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("UNMEASURED");
    expect(r.stderr).toContain("11");
    expect(existsSync(out)).toBe(false);
  });

  test("CS-3: a flag given as --name=value is refused, not read as absent", () => {
    const fix = setup("eq", [10], { 10: [[comment(ledger("a"))]] });
    const out = join(dir, "cs3");
    const r = spawnSync("bun", [SCRIPT, "--out", out, "--limit=5"], {
      encoding: "utf-8",
      env: { ...process.env, PATH: `${fake}:${process.env.PATH}`, FIX: fix },
    });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("--limit takes its value as the next argument");
    expect(existsSync(out)).toBe(false);
  });

  test("CS-4: a misspelled flag or a stray argument is refused, not read as absent", () => {
    const fix = setup("typo", [10], { 10: [[comment(ledger("a"))]] });
    for (const bad of [["--limt", "15"], ["--reop", "o/r"], ["stray"]]) {
      const out = join(dir, `cs4-${bad[0]}`);
      const r = spawnSync("bun", [SCRIPT, "--out", out, ...bad], {
        encoding: "utf-8",
        env: { ...process.env, PATH: `${fake}:${process.env.PATH}`, FIX: fix },
      });
      expect(r.status).toBe(2);
      expect(r.stderr).toContain("unknown argument");
      expect(existsSync(out)).toBe(false);
    }
  });
});
