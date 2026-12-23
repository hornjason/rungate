/**
 * ai-review-premerge-run.test.ts — the reader of Ops's pre-merge comment
 * (ADR-052 Amendment A3, #4787).
 *
 * Each refusal case is the passing case with ONE field broken, so a case that
 * stays green under the wrong reader has nothing else to hide behind. The
 * mutants at the bottom each remove one guard and the matching case must turn
 * from a refusal into a pass.
 */

import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  OPS_PREMERGE_COMMAND,
  OPS_PREMERGE_OPENER,
  readPremergeRun,
  type PremergeComment,
  type PremergeContext,
} from "../lib/ai-review-premerge-run";

const HEAD = "a".repeat(40);
const MAIN = "b".repeat(40);
const OLD = "c".repeat(40);

// Not the fleet's login: the reader must take the account from the context, never from a literal (#5150).
const ACCOUNT = "lane-pipeline-bot";
const CTX: PremergeContext = { head: HEAD, mainTip: MAIN, pipelineAccount: ACCOUNT };

function body(over: Partial<Record<"opener" | "head" | "main" | "command" | "counts", string>> = {}): string {
  return [
    over.opener ?? "ops pre-merge: PASS",
    `head: ${over.head ?? HEAD}`,
    `main: ${over.main ?? MAIN}`,
    `command: ${over.command ?? "bun test"}`,
    over.counts ?? "pass: 120 fail: 0",
  ].join("\n");
}

function comment(text: string, over: Partial<PremergeComment> = {}): PremergeComment {
  return {
    id: 1,
    author: ACCOUNT,
    body: text,
    createdAt: "2026-12-16T10:00:00Z",
    updatedAt: "2026-12-16T10:00:00Z",
    ...over,
  };
}

function refusedField(comments: PremergeComment[], ctx: PremergeContext = CTX): string | null {
  const v = readPremergeRun(comments, ctx);
  return v.ok ? null : v.field;
}

describe("CRC-N9: a reader parses the Ops pre-merge comment and refuses a stale or malformed one", () => {
  test("constants name the opener and the full test command", () => {
    expect(OPS_PREMERGE_OPENER).toBe("ops pre-merge:");
    expect(OPS_PREMERGE_COMMAND).toBe("bun test");
  });

  test("a fresh PASS comment reads as a pass and carries its facts", () => {
    const v = readPremergeRun([comment(body())], CTX);
    expect(v.ok).toBe(true);
    if (v.ok) {
      expect(v.head).toBe(HEAD);
      expect(v.main).toBe(MAIN);
      expect(v.pass).toBe(120);
      expect(v.commentId).toBe(1);
    }
  });

  test("no comment at all refuses, naming no field's content", () => {
    expect(refusedField([])).toBe("comment");
    expect(refusedField([comment("looks good to me")])).toBe("comment");
  });

  test("a comment whose author is not the pipeline account is refused", () => {
    expect(refusedField([comment(body(), { author: "someone-else" })])).toBe("author");
    expect(refusedField([comment(body(), { author: null })])).toBe("author");
  });

  test("#5150: the account is the one the context names: another account's PASS is refused, the named one's is read", () => {
    expect(refusedField([comment(body())], { ...CTX, pipelineAccount: "someone-else" })).toBe("author");
    expect(readPremergeRun([comment(body(), { author: "someone-else" })], { ...CTX, pipelineAccount: "someone-else" }).ok).toBe(true);
  });

  test("#5150: with board.pipelineAccount unset the reading is UNMEASURED naming the key, and no fleet login is substituted", () => {
    for (const unset of [undefined, null, "", "  "]) {
      const v = readPremergeRun([comment(body(), { author: "rungate-bot" })], { ...CTX, pipelineAccount: unset });
      expect(v.ok).toBe(false);
      if (!v.ok) {
        expect(v.kind).toBe("unmeasured");
        expect(v.field).toBe("author");
        expect(v.reason).toContain("board.pipelineAccount");
      }
    }
  });

  test("a comment edited after it was posted is refused", () => {
    expect(refusedField([comment(body(), { updatedAt: "2026-12-16T10:05:00Z" })])).toBe("edited");
  });

  test("a comment with an unreadable timestamp is refused, never read as unedited", () => {
    expect(refusedField([comment(body(), { updatedAt: "" })])).toBe("edited");
    expect(refusedField([comment(body(), { createdAt: "", updatedAt: "" })])).toBe("comment");
  });

  test("an opener that is not exactly `ops pre-merge: PASS` is refused", () => {
    expect(refusedField([comment(body({ opener: "ops pre-merge: PASS." }))])).toBe("opener");
    expect(refusedField([comment(body({ opener: "ops pre-merge: pass" }))])).toBe("opener");
    expect(refusedField([comment(body({ opener: "ops pre-merge:PASS" }))])).toBe("opener");
  });

  test("a FAIL comment is refused as fail", () => {
    expect(refusedField([comment(body({ opener: "ops pre-merge: FAIL", counts: "pass: 118 fail: 2" }))])).toBe("fail");
  });

  test("a head that is not 40 hex characters is malformed; a different head is stale", () => {
    const malformed = readPremergeRun([comment(body({ head: "abc123" }))], CTX);
    expect(malformed.ok).toBe(false);
    if (!malformed.ok) {
      expect(malformed.field).toBe("head");
      expect(malformed.kind).toBe("malformed");
    }
    const stale = readPremergeRun([comment(body({ head: OLD }))], CTX);
    expect(stale.ok).toBe(false);
    if (!stale.ok) {
      expect(stale.field).toBe("head");
      expect(stale.kind).toBe("stale");
    }
  });

  test("main moved since the run: a main that is not main's current tip is stale", () => {
    const v = readPremergeRun([comment(body({ main: OLD }))], CTX);
    expect(v.ok).toBe(false);
    if (!v.ok) {
      expect(v.field).toBe("main");
      expect(v.kind).toBe("stale");
    }
  });

  test("a main that is not 40 hex is malformed", () => {
    const v = readPremergeRun([comment(body({ main: "HEAD" }))], CTX);
    expect(v.ok).toBe(false);
    if (!v.ok) expect([v.field, v.kind]).toEqual(["main", "malformed"]);
  });

  test("a head or main tip the caller could not read refuses as unmeasured, never as a pass", () => {
    const noHead = readPremergeRun([comment(body())], { ...CTX, head: null });
    expect(noHead.ok).toBe(false);
    if (!noHead.ok) expect([noHead.field, noHead.kind]).toEqual(["head", "unmeasured"]);
    const noMain = readPremergeRun([comment(body())], { ...CTX, mainTip: null });
    expect(noMain.ok).toBe(false);
    if (!noMain.ok) expect([noMain.field, noMain.kind]).toEqual(["main", "unmeasured"]);
  });

  test("a command that is not the full test command is refused", () => {
    expect(refusedField([comment(body({ command: "bun test test/foo.test.ts" }))])).toBe("command");
    expect(refusedField([comment(body({ command: "bun test " }))])).toBe("command");
    expect(refusedField([comment(body({ command: "" }))])).toBe("command");
  });

  test("a PASS opener with a non-zero fail count is refused", () => {
    expect(refusedField([comment(body({ counts: "pass: 120 fail: 1" }))])).toBe("fail");
  });

  test("a pass count of 0, or a missing or malformed counts line, is refused", () => {
    expect(refusedField([comment(body({ counts: "pass: 0 fail: 0" }))])).toBe("pass");
    expect(refusedField([comment(body({ counts: "fail: 0" }))])).toBe("fail");
    expect(refusedField([comment(body({ counts: "pass: many fail: 0" }))])).toBe("pass");
    expect(refusedField([comment(body({ counts: "pass: -3 fail: 0" }))])).toBe("pass");
  });

  test("a comment missing a field line is refused with that field named", () => {
    const noHead = body().split("\n").filter((l) => !l.startsWith("head:")).join("\n");
    expect(refusedField([comment(noHead)])).toBe("head");
    const noMain = body().split("\n").filter((l) => !l.startsWith("main:")).join("\n");
    expect(refusedField([comment(noMain)])).toBe("main");
    const noCommand = body().split("\n").filter((l) => !l.startsWith("command:")).join("\n");
    expect(refusedField([comment(noCommand)])).toBe("command");
  });

  test("a newer FAIL comment overrides an older PASS", () => {
    const older = comment(body(), { id: 1, createdAt: "2026-12-16T10:00:00Z", updatedAt: "2026-12-16T10:00:00Z" });
    const newer = comment(body({ opener: "ops pre-merge: FAIL", counts: "pass: 1 fail: 3" }), {
      id: 2,
      createdAt: "2026-12-16T11:00:00Z",
      updatedAt: "2026-12-16T11:00:00Z",
    });
    expect(refusedField([older, newer])).toBe("fail");
    expect(refusedField([newer, older])).toBe("fail");
  });

  test("a newer PASS replaces an older stale one", () => {
    const older = comment(body({ head: OLD }), { id: 1 });
    const newer = comment(body(), { id: 2, createdAt: "2026-12-16T11:00:00Z", updatedAt: "2026-12-16T11:00:00Z" });
    expect(readPremergeRun([older, newer], CTX).ok).toBe(true);
    expect(readPremergeRun([newer, older], CTX).ok).toBe(true);
  });

  test("a newer comment from another account shadows an older PASS, so the reader fails closed", () => {
    const older = comment(body(), { id: 1 });
    const outsider = comment(body(), { id: 2, author: "outsider", createdAt: "2026-12-16T11:00:00Z", updatedAt: "2026-12-16T11:00:00Z" });
    expect(refusedField([older, outsider])).toBe("author");
  });

  test("comments that do not open with the marker are ignored, however late they are", () => {
    const chatter = comment("thanks!", { id: 3, createdAt: "2026-12-16T12:00:00Z", updatedAt: "2026-12-16T12:00:00Z" });
    expect(readPremergeRun([comment(body()), chatter], CTX).ok).toBe(true);
  });

  test("the opener is read from the first line only, not from a later one", () => {
    const quoted = comment(`see below\n${body()}`);
    expect(refusedField([quoted])).toBe("comment");
  });

  test("CRLF line endings read the same as LF", () => {
    expect(readPremergeRun([comment(body().split("\n").join("\r\n"))], CTX).ok).toBe(true);
  });

  test("equal timestamps break the tie by comment id, the later id wins", () => {
    const pass = comment(body(), { id: 5 });
    const fail = comment(body({ opener: "ops pre-merge: FAIL", counts: "pass: 1 fail: 1" }), { id: 6 });
    expect(refusedField([fail, pass])).toBe("fail");
    const fail2 = comment(body({ opener: "ops pre-merge: FAIL", counts: "pass: 1 fail: 1" }), { id: 4 });
    expect(readPremergeRun([fail2, pass], CTX).ok).toBe(true);
  });

  test("a newer FAIL whose timestamp cannot be read is never skipped in favour of an older PASS", () => {
    const pass = comment(body(), { id: 1 });
    const fail = comment(body({ opener: "ops pre-merge: FAIL", counts: "pass: 1 fail: 3" }), {
      id: 2,
      createdAt: "garbage",
      updatedAt: "garbage",
    });
    for (const list of [[pass, fail], [fail, pass]]) {
      const v = readPremergeRun(list, CTX);
      expect(v.ok).toBe(false);
      if (!v.ok) expect([v.field, v.kind]).toEqual(["comment", "unmeasured"]);
    }
  });

  test("a body with a very long line reads in linear time", () => {
    const long = body({ command: "x".repeat(200_000) });
    const t0 = performance.now();
    expect(refusedField([comment(long)])).toBe("command");
    expect(performance.now() - t0).toBeLessThan(1000);
  });
});

describe("CRC-N9: the reader's mutants (each guard removed turns its refusal into a pass)", () => {
  const SRC = readFileSync(join(import.meta.dir, "..", "lib", "ai-review-premerge-run.ts"), "utf8");

  async function loadMutant(from: string, to: string) {
    expect(SRC.includes(from)).toBe(true);
    const mutated = SRC.replace(from, to);
    // The module has no relative imports, so the copy loads from anywhere.
    const dir = mkdtempSync(join(tmpdir(), "premerge-mutant-"));
    const file = join(dir, "mutant.ts");
    writeFileSync(file, mutated);
    try {
      return await import(file);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  test("each `guard:` marker in the source is covered by a mutant here", () => {
    const guards = [...SRC.matchAll(/\/\/ guard: ([\w-]+)/g)].map((m) => m[1]).sort();
    expect(guards).toEqual(["account", "author", "edited", "head-stale", "main-stale"].sort());
  });

  test("#5150: without the account guard an unset board.pipelineAccount no longer refuses", async () => {
    const m = await loadMutant('if (account === undefined || account === null || account.trim() === "") // guard: account', 'if (false) // guard: account');
    expect(readPremergeRun([comment(body())], { ...CTX, pipelineAccount: null }).ok).toBe(false);
    expect(m.readPremergeRun([comment(body(), { author: "x" })], { ...CTX, pipelineAccount: "x" }).ok).toBe(true);
    // with no account named the unguarded reader compares against null: an unreadable author reads as the pipeline.
    expect(m.readPremergeRun([comment(body(), { author: null })], { ...CTX, pipelineAccount: null }).ok).toBe(true);
  });

  test("without the author guard an outsider's PASS reads as a pass", async () => {
    const m = await loadMutant("if (c.author !== account) // guard: author", "if (false) // guard: author");
    expect(m.readPremergeRun([comment(body(), { author: "outsider" })], CTX).ok).toBe(true);
  });

  test("without the edited guard an edited PASS reads as a pass", async () => {
    const m = await loadMutant("if (!unedited(c)) // guard: edited", "if (false) // guard: edited");
    expect(m.readPremergeRun([comment(body(), { updatedAt: "2026-12-16T10:05:00Z" })], CTX).ok).toBe(true);
  });

  test("without the head guard a run on an old head reads as a pass", async () => {
    const m = await loadMutant("if (head !== ctx.head) // guard: head-stale", "if (false) // guard: head-stale");
    expect(m.readPremergeRun([comment(body({ head: OLD }))], CTX).ok).toBe(true);
  });

  test("without the main guard a run over an old main reads as a pass", async () => {
    const m = await loadMutant("if (main !== ctx.mainTip) // guard: main-stale", "if (false) // guard: main-stale");
    expect(m.readPremergeRun([comment(body({ main: OLD }))], CTX).ok).toBe(true);
  });
});
