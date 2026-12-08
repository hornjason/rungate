/**
 * Covers CRC-N7 (CODE-REVIEW-CONVERGENCE-SPEC.md), #1818.
 *
 * A review finding that names a class — a declared population of two or more
 * sites — cannot be resolved by fixing the one cited line. Its thread carries
 * the population, and from the next round on a reply on that thread must state
 * the population the author found: N sites, M defective, and the search that
 * found them. #3584: the reading is a `::warning` and never fails the round
 * (the `ai-review-answered` status holds the reply), and only a BLOCKING class
 * thread owes the population: any reply from a person answers an advisory one.
 *
 * Measured before this: `git grep populationDeclared origin/main -- lib scripts`
 * returned nothing, and one pull request resolved a class finding by fixing
 * the named instance seven times.
 *
 * What separates pass from fail: whether the class thread is owed (PD-6, PD-7,
 * PD-15) and whether the round names it as a warning and exits 0 (PD-11). A
 * mutant whose `populationDeclared` always answers true clears PD-6, whose only
 * reply says "fixed"; one that never answers true reds PD-7. Removing the
 * severity check reds PD-15's blocking row, and putting the outcome override
 * back reds PD-11.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import {
  AI_REVIEW_THREAD_POPULATION_MARKER,
  AI_REVIEW_THREAD_SEVERITY_MARKER,
  findingsUnanswered,
  main,
  populationDeclared,
  populationOwed,
  populationOwedRefusal,
  populationVerdict,
  threadBody,
  threadKeyFrom,
  threadPopulationFrom,
} from "../lib/scaffold/ai-review-findings";
import {
  AI_REVIEW_CARRY_BASENAME,
  AI_REVIEW_CARRY_PATH_VAR,
  AI_REVIEW_CARRY_STEP_ID,
  AI_REVIEW_EVENT_VAR,
  AI_REVIEW_GRAPHQL_VAR,
  AI_REVIEW_JOB,
  AI_REVIEW_LEDGER_API_VAR,
  AI_REVIEW_LEDGER_PR_VAR,
  AI_REVIEW_LEDGER_REPO_VAR,
  AI_REVIEW_LEDGER_TOKEN_VAR,
  AI_REVIEW_OUTCOME_LINE,
  AI_REVIEW_REPLIES_STEP_ID,
  AI_REVIEW_REPLIES_TITLE,
  AI_REVIEW_RUN_STEP_ID,
  AI_REVIEW_SNAPSHOT_ROUND_VAR,
  AI_REVIEW_THREAD_KEY_MARKER,
  AI_REVIEW_THREADS_BASENAME,
  AI_REVIEW_THREADS_PATH_VAR,
  AI_REVIEW_THREADS_STEP_ID,
  AI_REVIEW_WORKFLOW_FILE,
  buildCarryScript,
  buildRepliesScript,
} from "../lib/scaffold/ai-review-step";
import { findingsUnansweredFromThreads, populationOwedFromThreads } from "../lib/ai-review-suppression";

let SCRATCH = "";
beforeAll(() => {
  SCRATCH = mkdtempSync(join(tmpdir(), "ai-review-population-declared-"));
});
afterAll(() => {
  rmSync(SCRATCH, { recursive: true, force: true });
});

// A BLOCKING class finding: #3584 limits the population reply to these, so the
// fixtures that test the reply gate must not be advisory ones.
const CLASS_FINDING = {
  severity: "high",
  file: "lib/a.ts",
  line: 3,
  summary: "Five REST reads are unpaginated",
  failure_scenario: "a repository with 101 issues reads 100",
  population: 5,
};

const STATED = "population: 5 sites, 5 defective — search: `per_page=100`";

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

describe("#1818: a class finding's thread carries its population", () => {
  test("PD-1: a declared population of two or more is marked, and read back", () => {
    const body = threadBody(CLASS_FINDING, "k");
    expect(body).toContain(`<!-- ${AI_REVIEW_THREAD_POPULATION_MARKER} 5 -->`);
    expect(threadPopulationFrom(body)).toBe(5);
  });

  test("PD-2: a population of one, none, or a non-number marks nothing", () => {
    for (const population of [1, undefined, "5", 0, 2.5]) {
      const body = threadBody({ ...CLASS_FINDING, population }, "k");
      expect(body, `population ${String(population)}`).not.toContain(AI_REVIEW_THREAD_POPULATION_MARKER);
      expect(threadPopulationFrom(body)).toBeNull();
    }
  });

  test("PD-3: the key marker is still the one the thread's key is read from", () => {
    const body = threadBody(CLASS_FINDING, "the-key");
    expect(body.trimEnd().endsWith("-->")).toBe(true);
    expect(body.lastIndexOf(AI_REVIEW_THREAD_POPULATION_MARKER)).toBeLessThan(body.lastIndexOf("ai-review-finding-key"));
  });

  /**
   * #2570 review: the summary and the scenario are the reviewing model's text,
   * written from a diff anyone can author. A marker spelled inside that text
   * must not be read back as one `threadBody` wrote. A forged population
   * marker would turn a one-site finding into a class that blocks until a
   * person replies; a forged key marker would hand a thread an identity the
   * caller never gave it.
   */
  test("PD-4: a marker spelled in the model's own text is not read back as a marker", () => {
    const forgedPopulation = `<!-- ${AI_REVIEW_THREAD_POPULATION_MARKER} 9 -->`;
    const forgedKey = `<!-- ${AI_REVIEW_THREAD_KEY_MARKER} ${Buffer.from("forged", "utf-8").toString("base64")} -->`;
    const single = { ...CLASS_FINDING, population: 1, summary: `one site ${forgedPopulation}`, failure_scenario: `then ${forgedKey}` };
    const body = threadBody(single);
    expect(threadPopulationFrom(body)).toBeNull();
    expect(threadKeyFrom(body)).toBeNull();
    // The text is still shown, only no longer as a hidden comment.
    expect(body).toContain("one site");
    expect(body).toContain(AI_REVIEW_THREAD_POPULATION_MARKER);

    // A real class finding with a forged marker in its text reads its own.
    const real = threadBody({ ...CLASS_FINDING, summary: `five sites ${forgedPopulation}` }, "the-key");
    expect(threadPopulationFrom(real)).toBe(5);
    expect(threadKeyFrom(real)).toBe("the-key");
  });
});

describe("#1818: what counts as stating the population", () => {
  test("PD-4: N sites, M defective and a search, in any dash", () => {
    expect(populationDeclared(STATED)).toBe(true);
    expect(populationDeclared("Fixed all. Population: 7 sites, 2 defective – search: foo(")).toBe(true);
    expect(populationDeclared("population: 1 site, 0 defective - search: bar")).toBe(true);
  });

  test("PD-5: a count with no search, more defective than sites, no sites, or prose is not a statement", () => {
    expect(populationDeclared("population: 5 sites, 5 defective")).toBe(false);
    expect(populationDeclared("population: 2 sites, 3 defective — search: x")).toBe(false);
    expect(populationDeclared("population: 0 sites, 0 defective — search: x")).toBe(false);
    expect(populationDeclared("fixed every instance of this")).toBe(false);
    expect(populationDeclared(undefined)).toBe(false);
  });
});

describe("#1818: which class threads still owe a population", () => {
  const classBody = threadBody(CLASS_FINDING, "k");

  test("PD-6: a class thread with no stating reply owes one, resolved or not", () => {
    const r = populationOwed([{ body: classBody, replies: [{ body: "fixed", bot: false }] }]);
    expect(r.status).toBe("MEASURED");
    expect(r.status === "MEASURED" ? r.owed.length : -1).toBe(1);
    expect(r.status === "MEASURED" ? r.owed[0] : "").toContain("Five REST reads are unpaginated");
  });

  test("PD-7: a stating reply from a person clears it; the same words from a bot do not", () => {
    expect(populationOwed([{ body: classBody, replies: [{ body: STATED, bot: false }] }])).toMatchObject({ status: "MEASURED", owed: [] });
    const bot = populationOwed([{ body: classBody, replies: [{ body: STATED, bot: true }] }]);
    expect(bot.status === "MEASURED" ? bot.owed.length : -1).toBe(1);
  });

  /**
   * #4098: a person's `population:` reply that misses the form (words between
   * "defective" and the dash) read exactly like no reply. It still owes, but
   * the refusal says a reply was there and what form it must take.
   */
  test("PD-6b: a population: reply that misses the form still owes, and the refusal names the near miss and the form", () => {
    const near = "  Population: 3 sites, 0 defective on this branch — search: x";
    const r = populationOwed([{ body: classBody, replies: [{ body: "ok", bot: false }, { body: near, bot: false }] }]);
    expect(r.status).toBe("MEASURED");
    const owed = r.status === "MEASURED" ? r.owed : [];
    expect(owed.length).toBe(1);
    expect(owed[0]).toContain("Five REST reads are unpaginated");
    expect(owed[0]).toContain(
      'has a population: reply that doesn\'t match the form "population: N sites, M defective — search: <what>" ' +
        '(nothing between "defective" and the dash; N at least 1, M at most N)',
    );
    expect(populationOwedRefusal(owed)).toContain("doesn't match the form");
    // A bot's near miss is not a person's reply: it reads as no reply.
    const bot = populationOwed([{ body: classBody, replies: [{ body: near, bot: true }] }]);
    expect(bot.status === "MEASURED" ? bot.owed[0] : "").not.toContain("doesn't match the form");
    // The population: line may follow other words in the same reply.
    const later = populationOwed([{ body: classBody, replies: [{ body: "Fixed in abc.\npopulation: 3 sites, 0 defective on this branch — search: x", bot: false }] }]);
    expect(later.status === "MEASURED" ? later.owed[0] : "").toContain("doesn't match the form");
    // An advisory thread owes any reply, never the population line, so no near-miss words.
    const advisory = populationOwed([
      { body: `${classBody}\n<!-- ${AI_REVIEW_THREAD_SEVERITY_MARKER} low -->`, replies: [{ body: "population: 3 sites, 0 defective on this branch — search: x", bot: false }] },
    ]);
    // A non-blocking severity: any person's reply answers it, so nothing is owed at all.
    expect(advisory).toMatchObject({ status: "MEASURED", owed: [] });
    const advisoryUnanswered = populationOwed([{ body: `${classBody}\n<!-- ${AI_REVIEW_THREAD_SEVERITY_MARKER} low -->`, replies: [] }]);
    expect(advisoryUnanswered.status === "MEASURED" ? advisoryUnanswered.owed.length : -1).toBe(1);
    expect(advisoryUnanswered.status === "MEASURED" ? advisoryUnanswered.owed[0] : "").not.toContain("doesn't match the form");
    // A counted-wrong reply (M above N) is a near miss too.
    const wrong = populationOwed([{ body: classBody, replies: [{ body: "population: 1 sites, 2 defective — search: x", bot: false }] }]);
    expect(wrong.status === "MEASURED" ? wrong.owed[0] : "").toContain("doesn't match the form");
  });

  test("PD-6c: a thread with no population: reply reads as before, with no near-miss words", () => {
    const r = populationOwed([{ body: classBody, replies: [{ body: "fixed in abc123, the other sites population is fine", bot: false }] }]);
    expect(r.status === "MEASURED" ? r.owed[0] : "").not.toContain("doesn't match the form");
    expect(r.status === "MEASURED" ? r.owed[0] : "").toContain("(declared population");
  });

  test("PD-8: a thread that names no class owes nothing", () => {
    expect(populationOwed([{ body: threadBody({ ...CLASS_FINDING, population: 1 }, "k"), replies: [] }])).toMatchObject({
      status: "MEASURED",
      owed: [],
    });
  });

  test("PD-9: a list carrying no replies at all is UNMEASURED, never all-declared and never all-owed", () => {
    const r = populationOwed([{ body: classBody, replies: undefined }]);
    expect(r.status).toBe("UNMEASURED");
  });

  /**
   * #2570 review: a thread with no replies makes only ITSELF unknown. Read
   * thread by thread, so a known owed population still refuses whatever
   * order the list is in. Aborting the whole reading at the first unread
   * thread downgraded every owed one to a warning, and named the list as
   * carrying no replies when most of it did.
   */
  test("PD-9b: one thread without replies does not hide another that owes", () => {
    const unread = { body: classBody, replies: undefined };
    const owing = { body: threadBody({ ...CLASS_FINDING, summary: "Three reads skip the cursor" }, "k2"), replies: [] };
    const answered = { body: threadBody({ ...CLASS_FINDING, summary: "Two loops stop at 100" }, "k3"), replies: [{ body: STATED, bot: false }] };

    for (const list of [[unread, owing], [owing, unread]]) {
      const r = populationOwed(list);
      expect(r.status).toBe("MEASURED");
      expect(r.status === "MEASURED" ? r.owed.map(o => o.includes("Three reads skip the cursor")) : []).toEqual([true]);
    }
    // Nothing known to be owed, one thread unknown: that one is named.
    const mixed = populationOwed([answered, unread]);
    expect(mixed.status).toBe("UNMEASURED");
    expect(mixed.status === "UNMEASURED" ? mixed.reason : "").toContain("1 of 2");
  });

  test("PD-10: read from the bytes the carry step writes", () => {
    const owing = JSON.stringify([{ isResolved: true, body: classBody, replies: [{ body: "done", bot: false }] }]);
    const declared = JSON.stringify([{ isResolved: true, body: classBody, replies: [{ body: STATED, bot: false }] }]);
    const older = JSON.stringify([{ isResolved: false, body: classBody }]);
    const a = populationOwedFromThreads(owing);
    expect(a.status === "MEASURED" ? a.owed.length : -1).toBe(1);
    expect(populationOwedFromThreads(declared)).toMatchObject({ status: "MEASURED", owed: [] });
    expect(populationOwedFromThreads(older).status).toBe("UNMEASURED");
    expect(populationOwedFromThreads(null).status).toBe("UNMEASURED");
    expect(populationOwedFromThreads("{ not json").status).toBe("UNMEASURED");
  });
});

describe("#1818: the adjudicator refuses while a population is owed", () => {
  const classBody = threadBody(CLASS_FINDING, "k");

  test("PD-11: a clean payload exits 0 while a class thread owes its population, and names it as a warning", () => {
    const owed = populationOwed([{ body: classBody, replies: [] }]);
    expect(owed.status === "MEASURED" ? owed.owed.length : -1).toBe(1);
    const r = captured(() => main([cleanPayload()], null, null, null, undefined, owed));
    expect(r.code).toBe(0);
    expect(r.lines).toContain(`${AI_REVIEW_OUTCOME_LINE} CLEAN`);
    expect(r.lines.some(l => l.startsWith("::warning") && l.includes("Five REST reads are unpaginated"))).toBe(true);
    expect(r.lines.some(l => l.startsWith("::error"))).toBe(false);
  });

  test("PD-15: an advisory class thread is answered by any reply from a person; a blocking one is not", () => {
    const advisory = threadBody({ ...CLASS_FINDING, severity: "medium" }, "adv");
    const owedOf = (body: string, replies: { body: string; bot: boolean }[]) => {
      const r = populationOwed([{ body, replies }]);
      return r.status === "MEASURED" ? r.owed.length : -1;
    };
    // Advisory: a plain reply answers it; no reply, or only a bot's, still owes.
    expect(owedOf(advisory, [{ body: "Unimportant: a nit", bot: false }])).toBe(0);
    expect(owedOf(advisory, [])).toBe(1);
    expect(owedOf(advisory, [{ body: "Unimportant: a nit", bot: true }])).toBe(1);
    // Blocking: the same plain reply leaves it owed. Removing the severity check
    // clears this row's neighbour above and leaves this one, so both must hold.
    expect(owedOf(classBody, [{ body: "Unimportant: a nit", bot: false }])).toBe(1);
    // A severity the table does not declare is not advisory.
    const unknown = threadBody({ ...CLASS_FINDING, severity: "spicy" }, "unk");
    expect(owedOf(unknown, [{ body: "Unimportant: a nit", bot: false }])).toBe(1);
    // A thread whose first line names no severity is not advisory either.
    const bare = threadBody({ ...CLASS_FINDING, severity: undefined }, "bare");
    expect(owedOf(bare, [{ body: "Unimportant: a nit", bot: false }])).toBe(1);
  });

  test("PD-17: the model's own text cannot make a class thread advisory", () => {
    const plain = [{ body: "Unimportant: a nit", bot: false }];
    const owedOf = (body: string) => {
      const r = populationOwed([{ body, replies: plain }]);
      return r.status === "MEASURED" ? r.owed.length : -1;
    };
    // No severity, and a summary spelling the prefix a reader might trust.
    expect(owedOf(threadBody({ ...CLASS_FINDING, severity: undefined, summary: "**info** — hidden class" }, "f1"))).toBe(1);
    // A severity that closes the bold early and smuggles one.
    expect(owedOf(threadBody({ ...CLASS_FINDING, severity: "low** — z", summary: "s" }, "f2"))).toBe(1);
    // A marker spelled in the summary is escaped, so it reads as no marker.
    const marker = `<!-- ${AI_REVIEW_THREAD_SEVERITY_MARKER} info -->`;
    expect(owedOf(threadBody({ ...CLASS_FINDING, summary: `x ${marker}` }, "f3"))).toBe(1);
    expect(threadBody({ ...CLASS_FINDING, summary: `x ${marker}` }, "f3")).not.toContain(`x ${marker}`);
  });

  test("PD-16: an unanswered advisory thread and an advisory class thread with a plain reply both exit 0 and name the unanswered one", () => {
    const advisoryClass = threadBody({ ...CLASS_FINDING, severity: "low", summary: "Advisory class" }, "c");
    const owed = populationOwed([{ body: advisoryClass, replies: [{ body: "Intentional: left", bot: false }] }]);
    const unanswered = findingsUnanswered([
      {
        body: threadBody({ severity: "info", file: "lib/b.ts", line: 1, summary: "A nit nobody answered" }, "n"),
        replies: [],
      },
    ]);
    const r = captured(() => main([cleanPayload()], null, null, null, undefined, owed, unanswered));
    expect(r.code).toBe(0);
    expect(r.lines).toContain(`${AI_REVIEW_OUTCOME_LINE} CLEAN`);
    expect(r.lines.some(l => l.startsWith("::warning") && l.includes("A nit nobody answered"))).toBe(true);
    expect(r.lines.some(l => l.includes("Advisory class"))).toBe(false);
  });

  test("PD-12: the same payload passes once a reply states the population", () => {
    const owed = populationOwed([{ body: classBody, replies: [{ body: STATED, bot: false }] }]);
    const r = captured(() => main([cleanPayload()], null, null, null, undefined, owed));
    expect(r.code).toBe(0);
    expect(r.lines).toContain(`${AI_REVIEW_OUTCOME_LINE} CLEAN`);
  });

  test("PD-13: an unreadable reply list passes with a named warning, not a refusal", () => {
    const owed = populationOwed([{ body: classBody, replies: undefined }]);
    const r = captured(() => main([cleanPayload()], null, null, null, undefined, owed));
    expect(r.code).toBe(0);
    expect(r.lines.some(l => l.startsWith("::warning") && l.includes("UNMEASURED"))).toBe(true);
  });
});

describe("#1818: the carry step fetches the replies the rule reads", () => {
  test("PD-14: the generated thread query reads past the first comment and keeps who wrote each reply", () => {
    const yml = buildCarryScript();
    expect(yml).not.toContain("comments(first:1){nodes{body}}");
    expect(yml).toMatch(/comments\(first:\d{2,3}\)\{nodes\{body author\{__typename login\}\}\}/);
    expect(yml).toContain("replies:");
  });
});

/**
 * #2544. CRC-N3 asks that the class of a bug be flagged, so the author fixes
 * every instance rather than one line. It has two halves, and each was built
 * on its own:
 *
 * - **The reviewer's half (#1883, #2459):** a finding names its class as a
 *   count and the literal search that produced it, and the adjudicator
 *   re-counts by that search. A count the search contradicts is refused, so
 *   a class of three cannot be filed as a class of one. #2463 read the rate
 *   over real rounds: 29 of 45 judged findings counted their class by a
 *   search that ran.
 * - **The author's half (#1818, CRC-N7):** the class finding's thread blocks
 *   the next round until a person replies with the population. Fixing the
 *   one cited line and resolving the thread no longer closes it.
 *
 * Both halves are asserted here, through the deciders CI runs.
 */
describe("CRC-N3: the class is flagged, counted by its own search, and held open until its population is answered", () => {
  const LINES = ["listIssues(a)", "listIssues(b)", "unrelated", "listIssues(c)"];

  test("the reviewer's class is counted by the search it names; a count that search contradicts is refused", () => {
    expect(populationVerdict(3, ["listIssues("], LINES)).toEqual({ kind: "measured", count: 3 });
    expect(populationVerdict(1, ["listIssues("], LINES)).toEqual({ kind: "contradicted", declared: 1, count: 3 });
    // A count with no search behind it is not believed.
    expect(populationVerdict(3, undefined, LINES).kind).toBe("unbacked");
  });

  test("the class thread blocks the merge until a person states the population, so fixing one line does not close it", () => {
    const classBody = threadBody(CLASS_FINDING, "k");
    const fixedOneLine = populationOwed([{ body: classBody, replies: [{ body: "fixed the cited line", bot: false }] }]);
    // Still owed: the reading names it. It no longer fails `ai-review` (#3584);
    // `ai-review-answered` holds it.
    expect(fixedOneLine.status === "MEASURED" ? fixedOneLine.owed.length : -1).toBe(1);
    const blocked = captured(() => main([cleanPayload()], null, null, null, undefined, fixedOneLine));
    expect(blocked.code).toBe(0);
    expect(blocked.lines.some(l => l.startsWith("::warning") && l.includes("Five REST reads are unpaginated"))).toBe(true);

    const answered = populationOwed([{ body: classBody, replies: [{ body: STATED, bot: false }] }]);
    const cleared = captured(() => main([cleanPayload()], null, null, null, undefined, answered));
    expect(cleared.code).toBe(0);
    expect(cleared.lines).toContain(`${AI_REVIEW_OUTCOME_LINE} CLEAN`);
  });
});

/**
 * #3030. The population rule reads the threads' replies as they stand when the
 * adjudicator decides, not as they stood when the job began.
 *
 * The carry step reads the threads seconds after the push. An author pushes a
 * fix and then replies, so before this the replies to round N landed after
 * round N+1 had read the threads, and that round refused replies that were
 * there (DDB #2511 run 46296678708; rungate #3022, #3026, #3072).
 * `AI_REVIEW_REPLIES_STEP_ID` re-reads them just before the adjudicator and
 * rewrites only the replies, by thread id, so the repeat decision keeps the
 * bodies and resolutions the carry step read before the reviewer.
 *
 * Each case runs the real carry script and the real re-read script under
 * `bash -e` against a `curl` that answers the GraphQL POST from a file. The
 * file is what GitHub holds at that moment, so a test changes it between the
 * two steps the way a person replying between them would.
 */
describe("#3030: the population rule reads the replies as they stand when the adjudicator decides", () => {
  type GqlThread = { id: string; isResolved: boolean; body: string; replies?: { body: string; bot?: boolean }[] };

  /**
   * One page of what the thread query asks for, holding these threads. A
   * query that does not ask for each thread's `id` gets none, as from GitHub.
   */
  function graphqlAnswer(threads: readonly GqlThread[], withId: boolean): string {
    return JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            reviewThreads: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: threads.map(t => ({
                ...(withId ? { id: t.id } : {}),
                isResolved: t.isResolved,
                comments: {
                  nodes: [
                    { body: t.body, author: { __typename: "Bot", login: "github-actions" } },
                    ...(t.replies ?? []).map(r => ({
                      body: r.body,
                      author: r.bot === true ? { __typename: "Bot", login: "github-actions" } : { __typename: "User", login: "author" },
                    })),
                  ],
                },
              })),
            },
          },
        },
      },
    });
  }

  /** A pull request on GitHub, and the two steps that read its threads. */
  function rig() {
    const dir = mkdtempSync(join(SCRATCH, "rig-"));
    const bin = join(dir, "bin");
    mkdirSync(bin);
    const answer = join(dir, "graphql.json");
    const answerNoId = join(dir, "graphql-no-id.json");
    const calls = join(dir, "graphql-calls.txt");
    writeFileSync(
      join(bin, "curl"),
      [
        "#!/usr/bin/env bash",
        'gql=no; body=""; prev=""',
        'for a in "$@"; do case "$a" in *graphql*) gql=yes;; esac; [ "$prev" = "-d" ] && body="$a"; prev="$a"; done',
        'if [ "$gql" = yes ]; then',
        `  echo gql >> ${JSON.stringify(calls)}`,
        `  case "$body" in *'nodes{id '*) cat ${JSON.stringify(answer)};; *) cat ${JSON.stringify(answerNoId)};; esac`,
        "  exit 0",
        "fi",
        // Every REST read: the ledger's comment list, which is empty here.
        "printf '[]'",
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    const work = join(dir, "work");
    mkdirSync(work);
    spawnSync("git", ["init", "-q", "-b", "main", "."], {
      cwd: work,
      env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" },
    });
    // Its own directory, so a case can make it unwritable without locking the scripts out.
    const findings = join(dir, "findings");
    mkdirSync(findings);
    const threads = join(findings, AI_REVIEW_THREADS_BASENAME);
    const env: Record<string, string> = {
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      GITHUB_WORKSPACE: work,
      [AI_REVIEW_LEDGER_PR_VAR]: "77",
      [AI_REVIEW_LEDGER_REPO_VAR]: "o/r",
      [AI_REVIEW_LEDGER_API_VAR]: "https://api.github.test",
      [AI_REVIEW_LEDGER_TOKEN_VAR]: "t",
      [AI_REVIEW_EVENT_VAR]: "pull_request",
      [AI_REVIEW_GRAPHQL_VAR]: "https://api.github.test/graphql",
      [AI_REVIEW_THREADS_PATH_VAR]: threads,
      [AI_REVIEW_CARRY_PATH_VAR]: join(dir, AI_REVIEW_CARRY_BASENAME),
      [AI_REVIEW_SNAPSHOT_ROUND_VAR]: "2",
    };
    const run = (name: string, script: string, extra: Record<string, string> = {}) => {
      const path = join(dir, `${name}.sh`);
      writeFileSync(path, script);
      const r = spawnSync("bash", ["-e", path], { cwd: work, env: { ...env, ...extra }, encoding: "utf8", timeout: 60_000 });
      return { code: r.status, out: `${r.stdout}${r.stderr}` };
    };
    return {
      /** What GitHub holds from now on. */
      github: (t: readonly GqlThread[]) => {
        writeFileSync(answer, graphqlAnswer(t, true));
        writeFileSync(answerNoId, graphqlAnswer(t, false));
      },
      githubRaw: (text: string) => {
        writeFileSync(answer, text);
        writeFileSync(answerNoId, text);
      },
      carry: (extra: Record<string, string> = {}) => run("carry", buildCarryScript(), extra),
      replies: (extra: Record<string, string> = {}) => run("replies", buildRepliesScript(), extra),
      /** The thread list as the adjudicator would read it now. */
      list: () => (existsSync(threads) ? readFileSync(threads, "utf8") : null),
      /** Make the list's directory unwritable (`true`) or writable again. */
      readOnly: (on: boolean) => chmodSync(findings, on ? 0o555 : 0o755),
      /** How many GraphQL requests have been made so far. */
      queries: () => (existsSync(calls) ? readFileSync(calls, "utf8").split("\n").filter(Boolean).length : 0),
    };
  }

  const classBody = threadBody(CLASS_FINDING, "k");
  const owedCount = (text: string | null) => {
    const r = populationOwedFromThreads(text);
    return r.status === "MEASURED" ? r.owed.length : r.status;
  };

  test("LR-1: a population reply posted between the carry step and the adjudicator is read as stated", () => {
    const pr = rig();
    pr.github([{ id: "T1", isResolved: true, body: classBody }]);
    expect(pr.carry().code).toBe(0);
    // What the adjudicator read before #3030: the carry step's read, which owes.
    expect(owedCount(pr.list())).toBe(1);

    // The author replies while the reviewer runs.
    pr.github([{ id: "T1", isResolved: true, body: classBody, replies: [{ body: STATED }] }]);
    const step = pr.replies();
    expect(step.code, step.out).toBe(0);
    expect(owedCount(pr.list()), `${pr.list()}\n${step.out}`).toBe(0);

    const r = captured(() => main([cleanPayload()], null, null, null, undefined, populationOwedFromThreads(pr.list())));
    expect(r.code).toBe(0);
    expect(r.lines).toContain(`${AI_REVIEW_OUTCOME_LINE} CLEAN`);
  });

  test("LR-2: the same reply posted after the adjudicator decided is not read by that round", () => {
    const pr = rig();
    pr.github([{ id: "T1", isResolved: true, body: classBody }]);
    expect(pr.carry().code).toBe(0);
    expect(pr.replies().code).toBe(0);
    const decided = pr.list();
    const r = captured(() => main([cleanPayload()], null, null, null, undefined, populationOwedFromThreads(decided)));
    expect(r.code).toBe(0);
    expect(r.lines.some(l => l.startsWith("::warning") && l.includes("Five REST reads are unpaginated"))).toBe(true);

    // The reply lands after the decision. Nothing after the re-read reads the threads again.
    pr.github([{ id: "T1", isResolved: true, body: classBody, replies: [{ body: STATED }] }]);
    expect(pr.list()).toBe(decided);
    expect(owedCount(pr.list())).toBe(1);
  });

  test("LR-3: only the replies move; bodies, resolution and the set of threads stay as the carry step read them", () => {
    const pr = rig();
    const open = threadBody({ ...CLASS_FINDING, summary: "Open at the carry step" }, "open");
    pr.github([
      { id: "T1", isResolved: false, body: open },
      { id: "T2", isResolved: true, body: classBody },
    ]);
    expect(pr.carry().code).toBe(0);
    const before = JSON.parse(pr.list()!) as Record<string, unknown>[];

    // By adjudication: T1 resolved and edited, T2 answered, and this round's
    // poster has opened T3, a class finding nobody could have answered yet.
    const raisedNow = threadBody({ ...CLASS_FINDING, summary: "Raised this round" }, "now");
    pr.github([
      { id: "T1", isResolved: true, body: `${open}\nedited`, replies: [{ body: "fixed in abc1234" }] },
      { id: "T2", isResolved: true, body: classBody, replies: [{ body: STATED }] },
      { id: "T3", isResolved: false, body: raisedNow },
    ]);
    expect(pr.replies().code).toBe(0);
    const after = JSON.parse(pr.list()!) as Record<string, unknown>[];

    const withoutReplies = (l: Record<string, unknown>[]) => l.map(({ replies: _r, ...rest }) => rest);
    expect(withoutReplies(after)).toEqual(withoutReplies(before));
    expect(after.map(t => (t.replies as { body: string }[]).map(r => r.body))).toEqual([["fixed in abc1234"], [STATED]]);
    // T1 still owes (its reply states no population); T3 is not owed on the round that raised it.
    const owed = populationOwedFromThreads(pr.list());
    expect(owed.status === "MEASURED" ? owed.owed.map(o => o.includes("Open at the carry step")) : owed).toEqual([true]);
  });

  test("LR-4: a reply is credited to its own thread by id, whatever order the re-read lists them in", () => {
    const pr = rig();
    // Two threads with the same first comment, the shape a re-posted finding has.
    pr.github([
      { id: "T1", isResolved: false, body: classBody },
      { id: "T2", isResolved: false, body: classBody },
    ]);
    expect(pr.carry().code).toBe(0);
    pr.github([
      { id: "T2", isResolved: false, body: classBody, replies: [{ body: STATED }] },
      { id: "T1", isResolved: false, body: classBody },
    ]);
    expect(pr.replies().code).toBe(0);
    const after = JSON.parse(pr.list()!) as { id: string; replies: { body: string }[] }[];
    expect(after.map(t => [t.id, t.replies.length])).toEqual([
      ["T1", 0],
      ["T2", 1],
    ]);
    expect(owedCount(pr.list())).toBe(1);
  });

  test("LR-5: a re-read that fails leaves the carry step's list byte for byte, and says so", () => {
    const pr = rig();
    pr.github([{ id: "T1", isResolved: true, body: classBody }]);
    expect(pr.carry().code).toBe(0);
    const carried = pr.list();
    pr.githubRaw(JSON.stringify({ errors: [{ message: "Bad credentials" }] }));
    const step = pr.replies();
    expect(step.code).toBe(0);
    expect(pr.list()).toBe(carried);
    expect(step.out).toContain(`::warning title=${AI_REVIEW_REPLIES_TITLE}::`);
    expect(step.out).toContain("Bad credentials");
    // One warning, naming the cause: nothing after the refused read runs.
    expect(step.out.match(/::warning /g)).toHaveLength(1);
  });

  test("LR-6: with no list to refresh, or no pull request, it neither queries nor writes", () => {
    const answered: GqlThread[] = [{ id: "T1", isResolved: true, body: classBody, replies: [{ body: STATED }] }];
    // The carry step could not read the threads. The adjudicator names that
    // refusal, and a list written here would turn it into a reading.
    const unread = rig();
    unread.github(answered);
    expect(unread.replies().code).toBe(0);
    expect(unread.list()).toBeNull();
    expect(unread.queries()).toBe(0);

    // A merge_group entry: no pull request, so the carry step wrote an empty
    // list without asking, and the re-read does not ask either.
    const mergeGroup = { [AI_REVIEW_EVENT_VAR]: "merge_group" };
    const mg = rig();
    mg.github(answered);
    expect(mg.carry(mergeGroup).code).toBe(0);
    expect(mg.list()).toBe("[]");
    expect(mg.replies(mergeGroup).code).toBe(0);
    expect(mg.list()).toBe("[]");
    expect(mg.queries()).toBe(0);
  });

  test("LR-7: the answer rule reads the re-read replies too", () => {
    // The answer rule is part of the work toward CRC-B8, and it has to see the re-read replies.
    const pr = rig();
    const finding = threadBody({ ...CLASS_FINDING, population: 1, summary: "One unchecked index" }, "single");
    pr.github([{ id: "T1", isResolved: false, body: finding }]);
    expect(pr.carry().code).toBe(0);
    const early = findingsUnansweredFromThreads(pr.list());
    expect(early.status === "MEASURED" ? early.unanswered.length : early).toBe(1);
    pr.github([{ id: "T1", isResolved: false, body: finding, replies: [{ body: "fixed in abc1234" }] }]);
    expect(pr.replies().code).toBe(0);
    expect(findingsUnansweredFromThreads(pr.list())).toMatchObject({ status: "MEASURED", unanswered: [] });
  });

  /**
   * #3107 review, round 1: GraphQL answers a thread the token cannot see with
   * a null node. The reshape turns it into an entry whose fields are all null,
   * not a null, and every reader skips an entry whose body is not a string.
   */
  test("LR-9: a null thread node reaches the list as an all-null entry, and the re-read leaves it alone", () => {
    const withNull = (threads: GqlThread[]) => {
      const answer = JSON.parse(graphqlAnswer(threads, true));
      answer.data.repository.pullRequest.reviewThreads.nodes.unshift(null);
      return JSON.stringify(answer);
    };
    const unreadable = { id: null, isResolved: null, body: null, replies: [] };
    const pr = rig();
    pr.githubRaw(withNull([{ id: "T1", isResolved: true, body: classBody }]));
    expect(pr.carry().code).toBe(0);
    expect((JSON.parse(pr.list()!) as unknown[])[0]).toEqual(unreadable);
    expect(owedCount(pr.list())).toBe(1);

    pr.githubRaw(withNull([{ id: "T1", isResolved: true, body: classBody, replies: [{ body: STATED }] }]));
    const step = pr.replies();
    expect(step.out).not.toContain("::warning");
    const after = JSON.parse(pr.list()!) as unknown[];
    expect(after).toHaveLength(2);
    expect(after[0]).toEqual(unreadable);
    expect(owedCount(pr.list())).toBe(0);
  });

  /**
   * #3107 review, round 2: the step says every path exits 0, and the runner
   * runs it under `bash -e`. A write that fails inside `threads_fetch` used to
   * abort the step, and the adjudicator after it did not run.
   */
  test("LR-10: a re-read whose write fails still exits 0, leaves the list, and says so once", () => {
    const pr = rig();
    pr.github([{ id: "T1", isResolved: true, body: classBody }]);
    expect(pr.carry().code).toBe(0);
    const carried = pr.list();
    pr.github([{ id: "T1", isResolved: true, body: classBody, replies: [{ body: STATED }] }]);
    pr.readOnly(true);
    let step: { code: number | null; out: string };
    try {
      step = pr.replies();
    } finally {
      pr.readOnly(false);
    }
    expect(step.code, step.out).toBe(0);
    expect(pr.list()).toBe(carried);
    expect(step.out).toContain(`::warning title=${AI_REVIEW_REPLIES_TITLE}::`);
    expect(step.out.match(/::warning /g)).toHaveLength(1);
  });

  test("LR-8: in the generated job the re-read runs after the poster and is the last step before the adjudicator", () => {
    const yml = readFileSync(join(import.meta.dir, "..", ".github", "workflows", AI_REVIEW_WORKFLOW_FILE), "utf8");
    const steps = (Bun.YAML.parse(yml) as any).jobs[AI_REVIEW_JOB].steps as { id?: string; env?: Record<string, string> }[];
    const at = (id: string) => steps.findIndex(s => s.id === id);
    expect(at(AI_REVIEW_REPLIES_STEP_ID)).toBeGreaterThan(at(AI_REVIEW_THREADS_STEP_ID));
    expect(at(AI_REVIEW_THREADS_STEP_ID)).toBeGreaterThan(at(AI_REVIEW_CARRY_STEP_ID));
    expect(at(AI_REVIEW_RUN_STEP_ID) - at(AI_REVIEW_REPLIES_STEP_ID)).toBe(1);
    // It rewrites the list the carry step wrote and the adjudicator reads: one path.
    const path = (id: string) => steps[at(id)]!.env?.[AI_REVIEW_THREADS_PATH_VAR];
    expect(path(AI_REVIEW_REPLIES_STEP_ID)).toBeDefined();
    expect(path(AI_REVIEW_REPLIES_STEP_ID)).toBe(path(AI_REVIEW_CARRY_STEP_ID));
    expect(path(AI_REVIEW_REPLIES_STEP_ID)).toBe(path(AI_REVIEW_RUN_STEP_ID));
  });

  /**
   * #3107 review, round 2: the gap between the re-read and the adjudicator's
   * read is the adjudicator's `bunx` start. It was 0.21 s on #3107's run
   * because the cache was warm, and it is warm by construction: the poster,
   * which runs whenever the adjudicator has a payload to read on a pull
   * request, runs the same `bunx rungate@<pin>` two steps earlier.
   */
  test("LR-11: the poster runs the adjudicator's own bunx pin before the re-read, so the adjudicator starts warm", () => {
    const yml = readFileSync(join(import.meta.dir, "..", ".github", "workflows", AI_REVIEW_WORKFLOW_FILE), "utf8");
    const steps = (Bun.YAML.parse(yml) as any).jobs[AI_REVIEW_JOB].steps as { id?: string; run?: string }[];
    const at = (id: string) => steps.findIndex(s => s.id === id);
    const pin = (id: string) => /bunx (rungate@[^\s"]+)/.exec(steps[at(id)]!.run ?? "")?.[1];
    expect(pin(AI_REVIEW_RUN_STEP_ID)).toBeDefined();
    expect(pin(AI_REVIEW_THREADS_STEP_ID)).toBe(pin(AI_REVIEW_RUN_STEP_ID));
    expect(at(AI_REVIEW_THREADS_STEP_ID)).toBeLessThan(at(AI_REVIEW_REPLIES_STEP_ID));
  });
});

describe("CRC-N7's criterion text (#3718)", () => {
  // Jason, 2026-12-04, on #3584: "2. A approve it" — the wording says the rule
  // binds a BLOCKING class finding, which is what #3702 built (PD-15).
  test("PD-16: the CRC-N7 line says a blocking review finding tagged as a class owes the population", () => {
    const spec = readFileSync(join(import.meta.dir, "..", "specs", "CODE-REVIEW-CONVERGENCE-SPEC.md"), "utf8");
    const line = spec.split("\n").find(l => /^- \[[ x]\] CRC-N7:/.test(l));
    expect(line).toBeDefined();
    expect(line).toContain("a blocking review finding tagged as a class cannot be resolved until the author states the population");
    expect(line).toContain("lib/scaffold/ai-review-findings.ts contains [populationDeclared]");
  });
});
