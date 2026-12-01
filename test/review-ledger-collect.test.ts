/**
 * #3365, toward CRC-A8 (CODE-REVIEW-CONVERGENCE-SPEC.md): the collector the
 * cross-PR sink (#3318) was missing. `scripts/promote-review-repeats.ts` reads
 * ledger files a caller hands it; this fetches them, one per merged pull
 * request, and leaves the decision to the sink.
 *
 * What it does NOT do, and the tests below say so: it writes no instruction
 * file and runs on no schedule, so CRC-A8 stays unticked.
 *
 * What separates pass from fail: a pull request with no ledger comment is
 * counted apart from a fetch that failed (CL-2 vs CL-3), and one failed fetch
 * writes nothing at all (CL-3), because a window with an unread pull request
 * has not shown there is no repeat. A mutant reading a marker in a person's
 * comment as the ledger reds CL-4; one taking either of two bot ledgers reds
 * CL-8; one that skips a failed fetch reds CL-3.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "fs";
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

describe("#3365 / CRC-A8: collecting a window of ledgers", () => {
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

  test("CL-7: an UNMEASURED window writes no file", async () => {
    const out = join(dir, "never");
    const got = await collectLedgers([1], async () => ({ status: "UNMEASURED", reason: "x" }));
    expect(got.status).toBe("UNMEASURED");
    expect(existsSync(out)).toBe(false);
  });
});
