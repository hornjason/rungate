/**
 * #2855: part of the "every finding is answered" criterion in
 * specs/CODE-REVIEW-CONVERGENCE-SPEC.md, and not all of it.
 *
 * #2832 made the next round refuse while a finding thread has no reply from
 * a person. That only holds a finding that BECAME a thread. Three kinds never
 * did: a finding on a file this pull request does not touch (`PRE_EXISTING`),
 * a blocking one demoted for the same reason (`unlocatableReported`), and one
 * naming no file the poster can read. GitHub refuses a review comment on a
 * path outside the diff (#1740: 422 at the line and at the file), so the
 * poster skipped them, and they survived only in the advisory annotation.
 *
 * Now each is a file-level review thread on the pull request's first changed
 * file, saying where the finding really is. It carries the finding's key, so
 * `findingsUnanswered` reads it like any other thread, and branch protection
 * holds the merge until it is resolved. Only when no changed file can be read
 * AND the finding has no readable path is it left unplaced — and then the
 * threads step names it rather than dropping it in silence.
 *
 * What separates pass from fail: the same off-diff finding is refused as
 * unanswered with no reply and cleared with one (FP-2), which is only
 * possible if it became a keyed thread. Measured mutants, baseline 0 fails:
 * leaving every off-diff finding unplaced (the old skip) reds 7; placing it
 * at its own path reds FP-1, FP-3, FP-7 and FP-8; writing the placement note
 * above the summary reds FP-2 and FP-9; dropping the key from the placed
 * body reds FP-2 and FP-9; dropping the unplaced names from the poster's
 * detail reds FP-6.
 */
import { describe, expect, test } from "bun:test";

import { postReviewThreads, type AiReviewThreadPoster } from "../lib/ai-review-threads";
import {
  advisoryNotice,
  findingsUnanswered,
  findingsUnansweredRefusal,
  readAiReviewFindings,
  reviewThreadPlan,
  reviewThreadRequests,
  type AiReviewFindingsReading,
} from "../lib/scaffold/ai-review-findings";
import { AI_REVIEW_THREAD_KEY_MARKER } from "../lib/scaffold/ai-review-step";

/** A reading whose changed-file scope WAS taken, raw as `readAiReviewChangedFiles` carries it. */
function scoped(reported: unknown[], files: string[], unlocatableReported: unknown[] | null = null): AiReviewFindingsReading {
  return {
    outcome: "CLEAN",
    reported,
    unlocatableReported,
    scope: { status: "MEASURED", files, reason: null, detail: "" },
  } as unknown as AiReviewFindingsReading;
}

/** A reading carrying no scope at all, so no changed file is known. */
function unscoped(reported: unknown[], unlocatableReported: unknown[] | null = null): AiReviewFindingsReading {
  return { outcome: "CLEAN", reported, unlocatableReported } as unknown as AiReviewFindingsReading;
}

const inDiff = { severity: "low", file: "src/a.ts", line: 12, summary: "off-by-one in the loop bound" };
const offDiff = {
  severity: "medium",
  file: "lib/github.ts",
  line: 259,
  summary: "The retry never backs off",
  failure_scenario: "a 502 storm is retried in a tight loop",
};
const pathless = { severity: "low", summary: "Every caller repeats the same parse" };

/** The key the production caller would supply; any non-empty string makes a marker. */
const keyFor = (f: Record<string, unknown>): string => `key:${String(f.summary)}`;

describe("findings that were never posted are placed on the first changed file (#2855)", () => {
  test("FP-1: a finding on a file the pull request does not touch becomes a file-level thread on the first changed file", () => {
    const { requests, unplaced } = reviewThreadPlan(scoped([inDiff, offDiff], ["src/a.ts", "src/b.ts"]), keyFor);
    expect(requests.map(r => [r.path, r.line])).toEqual([
      ["src/a.ts", 12],
      ["src/a.ts", null],
    ]);
    expect(requests[1]!.body).toContain("`lib/github.ts:259`");
    expect(requests[1]!.body).toContain("which this pull request does not change");
    expect(unplaced).toEqual([]);
  });

  test("FP-2: the placed thread is held to an answer — refused with no reply, cleared by a person's reply", () => {
    const [, placed] = reviewThreadRequests(scoped([inDiff, offDiff], ["src/a.ts"]), keyFor);
    expect(placed!.body).toContain(`<!-- ${AI_REVIEW_THREAD_KEY_MARKER} `);

    const silent = findingsUnanswered([{ body: placed!.body, replies: [] }]);
    expect(silent).toMatchObject({ status: "MEASURED", unanswered: [`"The retry never backs off"`] });

    const answered = findingsUnanswered([
      { body: placed!.body, replies: [{ body: "Pre-existing; out of scope here.", bot: false }] },
    ]);
    expect(answered).toMatchObject({ status: "MEASURED", unanswered: [] });
  });

  test("FP-3: a blocking finding demoted because its file is not in the diff is placed the same way", () => {
    const { requests } = reviewThreadPlan(scoped([offDiff], ["src/a.ts"], [offDiff]), keyFor);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.path).toBe("src/a.ts");
    expect(requests[0]!.line).toBeNull();
    expect(requests[0]!.body).toContain("`lib/github.ts:259`");
  });

  test("FP-4: a finding naming no file the poster can read is placed, saying so", () => {
    const { requests, unplaced } = reviewThreadPlan(scoped([pathless], ["src/a.ts"]), keyFor);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.path).toBe("src/a.ts");
    expect(requests[0]!.line).toBeNull();
    expect(requests[0]!.body).toContain("names no file this review could place");
    expect(unplaced).toEqual([]);
  });

  test("FP-5: CONTROL — a finding in the diff stays at its own path and line, with no placement note", () => {
    const [only] = reviewThreadRequests(scoped([inDiff], ["src/b.ts", "src/a.ts"]), keyFor);
    expect([only!.path, only!.line]).toEqual(["src/a.ts", 12]);
    expect(only!.body).not.toContain("the first file this pull request changes");
  });

  test("FP-6: with no changed file known, a finding that cannot be placed is named by the poster, not dropped", async () => {
    const reading = unscoped([pathless, offDiff], [offDiff]);
    const { requests, unplaced } = reviewThreadPlan(reading, keyFor);
    expect(requests).toEqual([]);
    expect(unplaced).toHaveLength(2);

    const sent: string[] = [];
    const post: AiReviewThreadPoster = async req => (sent.push(req.path), { ok: true });
    const r = await postReviewThreads(reading, post, keyFor);
    expect(sent).toEqual([]);
    expect(r.outcome).toBe("FAILED");
    const named = r.detail.filter(l => l.startsWith("not posted:"));
    expect(named).toHaveLength(2);
    expect(named.some(l => l.includes("Every caller repeats the same parse"))).toBe(true);
    expect(named.some(l => l.includes("`lib/github.ts:259` is not in this pull request's diff"))).toBe(true);
  });

  test("FP-7: the #1740 shape — GitHub refuses the finding's own path, and the placed thread posts and stays green", async () => {
    const sent: { path: string; line: number | null }[] = [];
    const post: AiReviewThreadPoster = async req => {
      sent.push({ path: req.path, line: req.line });
      return req.path === "lib/github.ts"
        ? { ok: false, status: 422, message: 'Validation Failed: {"field":"pull_request_review_thread.path"}' }
        : { ok: true };
    };
    const r = await postReviewThreads(scoped([offDiff], ["lib/work-status.ts"]), post, keyFor);
    expect(sent).toEqual([{ path: "lib/work-status.ts", line: null }]);
    expect(r.outcome).toBe("POSTED");
    expect(r.posted).toBe(1);
  });

  test("FP-8: the anchor is the diff's own spelling of the first changed file the poster can read", () => {
    // A C-quoted entry is unreadable (`repoPathSpelling` answers null), so the
    // next one is the anchor, in the case the diff wrote — the API matches
    // the path byte for byte (#1992).
    const { requests } = reviewThreadPlan(scoped([offDiff], ['"we\\tird.ts"', "Src/Main.ts"]), keyFor);
    expect(requests.map(r => r.path)).toEqual(["Src/Main.ts"]);
  });

  test("FP-9: the summary stays the first line, so an unanswered refusal quotes the finding and not the note", () => {
    const [placed] = reviewThreadRequests(scoped([offDiff], ["src/a.ts"]), keyFor);
    expect(placed!.body.split("\n")[0]).toBe("**medium** — The retry never backs off");
    const reading = findingsUnanswered([{ body: placed!.body, replies: [] }]);
    if (reading.status !== "MEASURED") throw new Error("expected a measured reading");
    expect(findingsUnansweredRefusal(reading.unanswered)).toContain('"The retry never backs off"');
  });

  test("FP-10: the advisory notice no longer says a finding off the diff is not posted", () => {
    const notice = advisoryNotice(
      readAiReviewFindings(JSON.stringify({ findings: [offDiff], verdict: "PASS" })),
    );
    expect(notice).not.toBeNull();
    expect(notice).not.toContain("is not posted: this annotation is the only place it survives the job");
    expect(notice).toContain("goes on the first file it changes");
    expect(notice).toContain("the ai-review-answered status stays red while a finding thread has no reply from a person");
  });
});
