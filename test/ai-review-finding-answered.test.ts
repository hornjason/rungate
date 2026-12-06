/**
 * #2832: part of the "every finding is answered" criterion in
 * specs/CODE-REVIEW-CONVERGENCE-SPEC.md, and not all of it.
 *
 * Every finding is answered: fixed, or resolved with a stated reason. #1162
 * closed the half where a finding was silently dropped, because every round's
 * findings are now posted as review threads. This file is the other half. A
 * thread can be resolved with no reply, so a finding could leave without
 * anyone saying it was fixed or why it was not.
 *
 * From the next round on, the adjudicator reads every earlier finding thread
 * the carry step wrote. Any that no person has replied to is named in a
 * `::warning` (#3584: the round's exit code no longer reads it, and the
 * `ai-review-answered` status holds the reply). A reply is the stated reason:
 * "fixed in <sha>" and "not fixing, because ..." both count. A class thread is
 * left to CRC-N7, whose reply must also state the population, so one thread is
 * never named twice.
 *
 * What separates pass from fail: the reading's `unanswered` list (FA-1 to
 * FA-7), and whether the round names it as a warning and still exits 0 (FA-8,
 * FA-9). A mutant `findingsUnanswered` that counts a bot reply clears FA-2. One
 * that ignores the key marker reds FA-4. Putting the outcome override back reds
 * FA-8. The spawned script (FA-11) reds if the wrapper stops passing the
 * reading to `main`.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { findingsUnansweredFromThreads } from "../lib/ai-review-suppression";
import {
  AI_REVIEW_FINDING_UNANSWERED_TITLE,
  AI_REVIEW_FINDING_UNANSWERED_UNMEASURED_TITLE,
  advisoryNotice,
  type AiReviewFindingsReading,
  findingsUnanswered,
  main,
  readAiReviewFindings,
  reviewThreadRequests,
  threadBody,
} from "../lib/scaffold/ai-review-findings";
import { AI_REVIEW_OUTCOME_LINE, AI_REVIEW_THREADS_PATH_VAR } from "../lib/scaffold/ai-review-step";

let SCRATCH = "";
beforeAll(() => {
  SCRATCH = mkdtempSync(join(tmpdir(), "ai-review-finding-answered-"));
});
afterAll(() => {
  rmSync(SCRATCH, { recursive: true, force: true });
});

const FINDING = {
  severity: "low",
  file: "lib/a.ts",
  line: 3,
  summary: "The retry loop never sleeps between attempts",
  failure_scenario: "a flaky endpoint is called five times in one millisecond",
};
const keyed = (summary = FINDING.summary, key = "k") => threadBody({ ...FINDING, summary }, key);

function captured(fn: () => number): { lines: string[]; code: number } {
  const out: string[] = [];
  const log = console.log;
  const err = console.error;
  console.log = (...a: unknown[]) => void out.push(a.map(String).join(" "));
  console.error = (...a: unknown[]) => void out.push(a.map(String).join(" "));
  let code: number;
  try {
    code = fn();
  } finally {
    console.log = log;
    console.error = err;
  }
  return { lines: out.join("\n").split("\n"), code };
}

let seq = 0;
function cleanPayload(): string {
  const path = join(SCRATCH, `findings-${seq++}.json`);
  writeFileSync(path, JSON.stringify({ findings: [], verdict: "PASS" }));
  return path;
}

const unansweredOf = (r: ReturnType<typeof findingsUnanswered>): string[] => (r.status === "MEASURED" ? r.unanswered : ["<UNMEASURED>"]);

describe("#2832: which earlier finding threads are unanswered", () => {
  test("FA-1: a finding thread with no reply is unanswered, and named", () => {
    const r = findingsUnanswered([{ body: keyed(), replies: [] }]);
    expect(unansweredOf(r)).toHaveLength(1);
    expect(unansweredOf(r)[0]).toContain("The retry loop never sleeps between attempts");
  });

  test("FA-2: a bot's reply is not an answer", () => {
    const r = findingsUnanswered([{ body: keyed(), replies: [{ body: "Fixed in abc123.", bot: true }] }]);
    expect(unansweredOf(r)).toHaveLength(1);
  });

  test("FA-3: any reply from a person answers it, whatever it says", () => {
    for (const body of ["Fixed in abc123.", "Not fixing: the loop is bounded by the caller.", "ok"]) {
      expect(findingsUnanswered([{ body: keyed(), replies: [{ body, bot: false }] }]), body).toMatchObject({
        status: "MEASURED",
        unanswered: [],
      });
    }
  });

  test("FA-4: a thread that is not a posted finding is not this rule's", () => {
    // A person's own review comment carries no key marker.
    const human = "Could this use the shared retry helper?";
    expect(findingsUnanswered([{ body: human, replies: [] }])).toMatchObject({ status: "MEASURED", unanswered: [] });
    // A finding body written without a key is not a posted thread either.
    expect(findingsUnanswered([{ body: threadBody(FINDING), replies: [] }])).toMatchObject({ status: "MEASURED", unanswered: [] });
  });

  test("FA-5: a class thread is CRC-N7's, so it is not refused a second time here", () => {
    const classBody = threadBody({ ...FINDING, population: 4 }, "k");
    expect(findingsUnanswered([{ body: classBody, replies: [] }])).toMatchObject({ status: "MEASURED", unanswered: [] });
  });

  test("FA-6: a thread whose replies were not carried makes only itself unknown", () => {
    const unread = { body: keyed("Unread finding", "u"), replies: undefined };
    const owing = { body: keyed("Owing finding", "o"), replies: [] };
    const answered = { body: keyed("Answered finding", "a"), replies: [{ body: "done", bot: false }] };
    for (const list of [[unread, owing], [owing, unread]]) {
      const r = findingsUnanswered(list);
      expect(r.status).toBe("MEASURED");
      expect(unansweredOf(r).map(u => u.includes("Owing finding"))).toEqual([true]);
    }
    const mixed = findingsUnanswered([answered, unread]);
    expect(mixed.status).toBe("UNMEASURED");
    expect(mixed.status === "UNMEASURED" ? mixed.reason : "").toContain("1 of 2");
  });

  /**
   * Review of #2851: the first draft skipped a thread whose key did not
   * decode, so a posted finding with a damaged key was neither checked nor
   * counted, and the round read MEASURED and clean.
   */
  test("FA-12: a posted finding whose key is damaged is still checked, and a missing first comment is unknown", () => {
    const damaged = keyed().replace(/(ai-review-finding-key:v1 )\S+/, "$1%%%not-base64%%%");
    expect(damaged).not.toBe(keyed());
    expect(unansweredOf(findingsUnanswered([{ body: damaged, replies: [] }]))).toHaveLength(1);
    expect(findingsUnanswered([{ body: damaged, replies: [{ body: "fixed", bot: false }] }])).toMatchObject({ status: "MEASURED", unanswered: [] });
    const missing = findingsUnanswered([{ body: null, replies: [] }]);
    expect(missing.status).toBe("UNMEASURED");
  });

  test("FA-7: read from the bytes the carry step writes", () => {
    const owing = JSON.stringify([{ isResolved: true, body: keyed(), replies: [] }]);
    const answered = JSON.stringify([{ isResolved: true, body: keyed(), replies: [{ body: "fixed", bot: false }] }]);
    const older = JSON.stringify([{ isResolved: false, body: keyed() }]);
    expect(unansweredOf(findingsUnansweredFromThreads(owing))).toHaveLength(1);
    expect(findingsUnansweredFromThreads(answered)).toMatchObject({ status: "MEASURED", unanswered: [] });
    expect(findingsUnansweredFromThreads(older).status).toBe("UNMEASURED");
    expect(findingsUnansweredFromThreads(null).status).toBe("UNMEASURED");
    expect(findingsUnansweredFromThreads("{ not json").status).toBe("UNMEASURED");
  });
});

describe("#3648: a finding the poster could not key is held to an answer too", () => {
  // A finding with neither file nor summary: `carryKey` returns null for it.
  const KEYLESS = { severity: "low", failure_scenario: "a flaky endpoint is called five times in one millisecond" };
  const scoped = (findings: unknown[]): AiReviewFindingsReading =>
    ({
      outcome: "REPORTED",
      reported: findings,
      unlocatableReported: null,
      scope: { status: "MEASURED", files: ["lib/a.ts"], reason: null, detail: "" },
    }) as unknown as AiReviewFindingsReading;
  const keylessBody = (): string => {
    const out = reviewThreadRequests(scoped([KEYLESS]), () => null);
    expect(out, "the fixture must post a thread, or the assertions below are vacuous").toHaveLength(1);
    return out[0]!.body;
  };

  test("FA-14: a keyless finding thread resolved with no reply is unanswered, and named", () => {
    const body = keylessBody();
    const r = findingsUnanswered([{ body, replies: [] }]);
    expect(unansweredOf(r), "the keyless finding escaped the gate").toHaveLength(1);
  });

  test("FA-15: any reply from a person answers it; a bot's does not", () => {
    const body = keylessBody();
    expect(findingsUnanswered([{ body, replies: [{ body: "Fixed in abc123.", bot: false }] }])).toMatchObject({ status: "MEASURED", unanswered: [] });
    expect(unansweredOf(findingsUnanswered([{ body, replies: [{ body: "Fixed", bot: true }] }]))).toHaveLength(1);
    expect(findingsUnanswered([{ body, replies: undefined }]).status, "unread replies are unknown, as for a keyed thread").toBe("UNMEASURED");
  });

  test("FA-16: read from the carry step's bytes, resolved with no reply, the next round's gate refuses", () => {
    const owing = JSON.stringify([{ isResolved: true, body: keylessBody(), replies: [] }]);
    expect(unansweredOf(findingsUnansweredFromThreads(owing))).toHaveLength(1);
    const unanswered = findingsUnansweredFromThreads(owing);
    const r = captured(() => main([cleanPayload()], null, null, null, undefined, null, unanswered));
    expect(r.code).toBe(0);
    expect(r.lines).toContain(`${AI_REVIEW_OUTCOME_LINE} CLEAN`);
    expect(r.lines.some(l => l.startsWith(`::warning title=${AI_REVIEW_FINDING_UNANSWERED_TITLE}::`))).toBe(true);
  });

  test("FA-17: a caller that supplied no key function still posts an unmarked thread, as before", () => {
    const out = reviewThreadRequests(scoped([KEYLESS]));
    expect(out).toHaveLength(1);
    expect(findingsUnanswered([{ body: out[0]!.body, replies: [] }])).toMatchObject({ status: "MEASURED", unanswered: [] });
  });
});

describe("#2832: the adjudicator refuses while a finding is unanswered", () => {
  /**
   * Review of #2851: the advisory notice said nothing in the pipeline
   * requires an advisory finding to be answered, which this rule now
   * contradicts for every finding placed on the diff.
   */
  test("FA-13: the advisory notice says a posted finding must be answered, and where a finding off the diff goes", () => {
    const notice = advisoryNotice(readAiReviewFindings(JSON.stringify({ findings: [FINDING], verdict: "PASS" })));
    expect(notice).not.toBeNull();
    expect(notice).not.toContain("nothing in this pipeline requires it to be fixed");
    expect(notice).toContain("the ai-review-answered status stays red while a finding thread has no reply from a person");
    // #2855: a finding off the diff is placed, not left unposted.
    expect(notice).toContain("goes on the first file it changes");
  });

  test("FA-8: a clean payload exits 0 while an earlier finding has no reply, and names it as a warning (#3584)", () => {
    const unanswered = findingsUnanswered([{ body: keyed(), replies: [] }]);
    const r = captured(() => main([cleanPayload()], null, null, null, undefined, null, unanswered));
    expect(r.code).toBe(0);
    expect(r.lines).toContain(`${AI_REVIEW_OUTCOME_LINE} CLEAN`);
    const warning = r.lines.find(l => l.startsWith(`::warning title=${AI_REVIEW_FINDING_UNANSWERED_TITLE}::`));
    expect(warning).toBeDefined();
    expect(warning).toContain("The retry loop never sleeps between attempts");
    expect(r.lines.some(l => l.startsWith("::error"))).toBe(false);
  });

  test("FA-9: the same payload passes once a person replies", () => {
    const unanswered = findingsUnanswered([{ body: keyed(), replies: [{ body: "Fixed in abc123.", bot: false }] }]);
    const r = captured(() => main([cleanPayload()], null, null, null, undefined, null, unanswered));
    expect(r.code).toBe(0);
    expect(r.lines).toContain(`${AI_REVIEW_OUTCOME_LINE} CLEAN`);
    expect(r.lines.some(l => l.includes(AI_REVIEW_FINDING_UNANSWERED_TITLE))).toBe(false);
  });

  test("FA-10: replies that were not carried pass with a named warning, not a refusal", () => {
    const unanswered = findingsUnanswered([{ body: keyed(), replies: undefined }]);
    const r = captured(() => main([cleanPayload()], null, null, null, undefined, null, unanswered));
    expect(r.code).toBe(0);
    expect(r.lines.some(l => l.startsWith(`::warning title=${AI_REVIEW_FINDING_UNANSWERED_UNMEASURED_TITLE}::`) && l.includes("UNMEASURED"))).toBe(
      true,
    );
  });

  test("FA-11: the command CI runs reads the carried thread list and refuses on it", async () => {
    const threads = join(SCRATCH, "threads.json");
    writeFileSync(threads, JSON.stringify([{ isResolved: true, body: keyed(), replies: [] }]));
    const run = async (file: string) => {
      const proc = Bun.spawn(["bun", join(import.meta.dir, "..", "scripts", "ai-review-findings.ts"), cleanPayload()], {
        cwd: SCRATCH,
        env: { ...process.env, [AI_REVIEW_THREADS_PATH_VAR]: file },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
      return { text: `${out}\n${err}`, code };
    };
    const blocked = await run(threads);
    expect(blocked.text).toContain(`${AI_REVIEW_OUTCOME_LINE} CLEAN`);
    expect(blocked.text).toContain(`::warning title=${AI_REVIEW_FINDING_UNANSWERED_TITLE}::`);
    expect(blocked.code).toBe(0);

    writeFileSync(threads, JSON.stringify([{ isResolved: true, body: keyed(), replies: [{ body: "fixed", bot: false }] }]));
    const cleared = await run(threads);
    expect(cleared.text).toContain(`${AI_REVIEW_OUTCOME_LINE} CLEAN`);
    expect(cleared.code).toBe(0);
  });
});
