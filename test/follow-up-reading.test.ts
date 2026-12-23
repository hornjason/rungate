/**
 * #4877: `scripts/follow-up-reading.ts` reads review follow-ups by kind (M1, M2)
 * and rounds per merged pull request over a window. Serves no criterion: it is
 * the baseline for lane goal 2. Every case runs `main` over a stubbed `gh`, so
 * nothing here reaches the network.
 *
 * Case numbers (1 to 9) are the issue's "How we will know" list; the mutants it
 * names are run by hand and reported in the pull request:
 *   drop the cut/fix split (5), count a cut-short comment list (4), read part 1
 *   of a split ledger without the join (3), count an UNMEASURED pull request as
 *   one round (4), include a close at `since` (6).
 */
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  AI_REVIEW_LEDGER_COMMENT_MARKER,
  ledgerPartBodies,
  splitLedgerBodies,
} from "../lib/ai-review-rounds";
import {
  FLEETGLASS_RULES_V,
  RULES,
  RULES_V,
  classify,
  filesOf,
  isReleaseCut,
  readCloses,
  resolveWindow,
  roundsOf,
  rulesVersion,
  sourcePr,
  type PrNode,
  type RestIssue,
} from "../lib/follow-up-reading";
import { FOLLOW_UP_READING_REFUSED, main, type Deps, type GhResult } from "../scripts/follow-up-reading";

setDefaultTimeout(30_000);

const FIXTURES = JSON.parse(
  readFileSync(join(import.meta.dir, "fixtures/follow-up-reading/issues.json"), "utf8"),
) as { number: number; title: string; body: string; user: string }[];
const fixture = (n: number) => {
  const f = FIXTURES.find(x => x.number === n)!;
  return { number: n, title: f.title, body: f.body, user: f.user, labels: [], created_at: "", closed_at: null };
};

const NOW = new Date("2026-12-19T12:00:00Z");
const WINDOW = resolveWindow("2026-12-12", "2026-12-19", NOW) as Exclude<ReturnType<typeof resolveWindow>, { error: string }>;

// ───────────────────────────── builders ─────────────────────────────

const BOT = { login: "github-actions" };

const round = (n: number, extra: Record<string, unknown> = {}) => ({
  at: "2026-12-15T00:00:00Z",
  sha: "f".repeat(40),
  round: n,
  findings: [],
  ...extra,
});

const ledgerOf = (rounds: unknown[]): string =>
  [AI_REVIEW_LEDGER_COMMENT_MARKER, "", "```json", JSON.stringify({ rounds, truncated: 0 }), "```", ""].join("\n");

const prNode = (number: number, mergedAt: string | null, bodies: string[], totalCount = bodies.length): PrNode => ({
  number,
  mergedAt,
  updatedAt: mergedAt,
  comments: { totalCount, nodes: bodies.map(body => ({ author: BOT, body })) },
});

/** Part 1 and its continuations, written by the repository's own splitter. */
function splitLedger(rounds: unknown[]): string[] {
  const whole = ledgerOf(rounds);
  const payload = JSON.stringify({ rounds, truncated: 0 });
  const chunks = splitLedgerBodies(payload, Math.ceil(payload.length / 3), null)!;
  return ledgerPartBodies(whole, chunks)!;
}

const issue = (number: number, title: string, body: string, closedAt: string, extra: Partial<RestIssue> = {}): RestIssue => ({
  number,
  title,
  body,
  user: { login: "someone" },
  labels: [],
  created_at: "2026-12-01T00:00:00Z",
  closed_at: closedAt,
  ...extra,
});

interface Stub {
  issuePages?: (page: number) => GhResult;
  merged?: GhResult[];
  open?: GhResult[];
}
const ok = (stdout: unknown): GhResult => ({ status: 0, stdout: typeof stdout === "string" ? stdout : JSON.stringify(stdout), stderr: "" });
const prPage = (nodes: PrNode[], hasNextPage = false) =>
  ok({ data: { repository: { pullRequests: { pageInfo: { hasNextPage, endCursor: hasNextPage ? "c1" : null }, nodes } } } });

function run(argv: string[], stub: Stub): { code: number; out: string[]; err: string[]; calls: string[][] } {
  const out: string[] = [];
  const err: string[] = [];
  const calls: string[][] = [];
  let mergedI = 0;
  let openI = 0;
  const deps: Deps = {
    gh: args => {
      calls.push(args);
      if (args[1] === "graphql") {
        const q = args.find(a => a.startsWith("query="))!;
        if (q.includes("states:MERGED")) return (stub.merged ?? [prPage([])])[mergedI++] ?? prPage([]);
        return (stub.open ?? [prPage([])])[openI++] ?? prPage([]);
      }
      if (/\/comments\?/.test(args[1]!)) return ok([]);
      const page = Number(/&page=(\d+)/.exec(args[1]!)![1]);
      return (stub.issuePages ?? (() => ok([])))(page);
    },
    out: l => out.push(l),
    err: l => err.push(l),
    defaultRepo: "o/r",
    now: NOW,
  };
  return { code: main(argv, deps), out, err, calls };
}

const text = (out: string[]) => out.join("\n");

// ───────────────────────────── 1. classifier parity ─────────────────────────────

describe("1: the classifier is fleetglass's", () => {
  test("named issues land in the buckets the reading in use puts them in", () => {
    expect(classify(fixture(4121), ["Jason"])).toEqual({ bucket: "Review split / PR follow-up", rule: "Review:decisions-split" });
    expect(classify(fixture(4585), ["Jason"])).toEqual({ bucket: "Review split / PR follow-up", rule: "Review:followups" });
    const fix = classify(fixture(4555), ["Jason"]);
    expect(fix.bucket).toBe("Release");
    expect(isReleaseCut(fixture(4555).title)).toBe(false);
    const cut = classify(fixture(4582), ["Jason"]);
    expect(cut.bucket).toBe("Release");
    expect(isReleaseCut(fixture(4582).title)).toBe(true);
  });

  test("a Source line wins over every rule", () => {
    const i = { ...fixture(4582), body: `Source: review split\n${fixture(4582).body}` };
    expect(classify(i, [])).toEqual({ bucket: "Review split / PR follow-up", rule: "source" });
  });
});

// ───────────────────────────── 2. source pull request and files ─────────────────────────────

describe("2: source pull request and files", () => {
  test("`split from PR #4577` gives 4577; `split from #4783` gives 4783", () => {
    expect(sourcePr({ title: "t", body: "This is split from PR #4577 by a ruling." })).toBe(4577);
    expect(sourcePr({ title: "t", body: "split from PR #4783" })).toBe(4783);
    expect(sourcePr({ title: "t", body: "(split from #4783)" })).toBeNull();
    expect(sourcePr({ title: "t", body: "nothing here" })).toBeNull();
  });

  test("each path under `## Files this will change` counts once per issue", () => {
    const body = [
      "intro",
      "## Files this will change",
      "",
      "- lib/a.ts:10 (the thing)",
      "- `lib/b.ts` (new)",
      "- lib/a.ts (again)",
      "",
      "## How we will know",
      "- test/not-this.test.ts",
    ].join("\n");
    expect(filesOf(body)).toEqual(["lib/a.ts", "lib/b.ts"]);
    expect(filesOf("no section")).toBeNull();
    const reading = readCloses(
      [issue(1, "x", `Source: review split\n${body}`, "2026-12-15T00:00:00Z"), issue(2, "y", `Source: review split\n${body}`, "2026-12-15T00:00:00Z")],
      WINDOW,
      [],
    );
    expect(reading.review.byFile).toEqual([{ key: "lib/a.ts", n: 2 }, { key: "lib/b.ts", n: 2 }]);
  });
});

// ───────────────────────────── 3. rounds ─────────────────────────────

describe("3: rounds", () => {
  test("a two-entry ledger with an unchanged run on round 2 reads 2; a one-entry PASS reads 1", () => {
    const two = prNode(1, "2026-12-15T00:00:00Z", [ledgerOf([round(1, { verdict: "BLOCK" }), round(2, { verdict: "PASS", unchanged: ["r1", "r2"] })])]);
    expect(roundsOf(two, true)).toEqual({ number: 1, rounds: 2 });
    const one = prNode(2, "2026-12-15T00:00:00Z", [ledgerOf([round(1, { verdict: "PASS" })])]);
    expect(roundsOf(one, true)).toEqual({ number: 2, rounds: 1 });
  });

  test("a three-part split ledger holding rounds 1 to 6 reads 6, and part 1 alone reads UNMEASURED, never 3", () => {
    const rounds = [1, 2, 3, 4, 5, 6].map(n => round(n, { verdict: "BLOCK", pad: "x".repeat(200) }));
    const parts = splitLedger(rounds);
    expect(parts).toHaveLength(3);
    expect(roundsOf(prNode(3, "2026-12-15T00:00:00Z", parts), true)).toEqual({ number: 3, rounds: 6 });
    const alone = roundsOf(prNode(3, "2026-12-15T00:00:00Z", [parts[0]!]), true);
    expect(alone).toMatchObject({ number: 3, refusal: "LEDGER_UNREADABLE" });
    expect("rounds" in alone).toBe(false);
  });
});

// ───────────────────────────── 4. UNMEASURED pull requests ─────────────────────────────

describe("4: an unmeasured pull request is in no round count", () => {
  test("no ledger, an unreadable ledger and a cut-short list with no ledger each say why", () => {
    const none = roundsOf(prNode(10, "2026-12-15T00:00:00Z", []), true);
    expect(none).toMatchObject({ refusal: "LEDGER_ABSENT" });
    const broken = roundsOf(prNode(11, "2026-12-15T00:00:00Z", [`${AI_REVIEW_LEDGER_COMMENT_MARKER}\nno fence`]), true);
    expect(broken).toMatchObject({ refusal: "LEDGER_UNREADABLE" });
    const cut = roundsOf(prNode(12, "2026-12-15T00:00:00Z", [], 130), true);
    expect(cut).toMatchObject({ refusal: "COMMENTS_CUT_SHORT" });
    expect("rounds" in cut).toBe(false);
  });

  test("a cut-short list that shows the ledger is read: the ledger's place on the page is fixed (decided by default, #4877)", () => {
    const shown = roundsOf(prNode(15, "2026-12-15T00:00:00Z", [ledgerOf([round(1), round(2)])], 130), true);
    expect(shown).toEqual({ number: 15, rounds: 2 });
  });

  test("a printed reading lists them UNMEASURED and counts only the measured", () => {
    const merged = [
      prNode(10, "2026-12-15T00:00:00Z", []),
      prNode(12, "2026-12-15T00:00:00Z", [], 130),
      prNode(13, "2026-12-16T00:00:00Z", [ledgerOf([round(1)])]),
      prNode(14, "2026-12-16T00:00:00Z", [ledgerOf([round(1), round(2)])]),
    ];
    const r = run(["--since", "2026-12-12", "--until", "2026-12-19"], { merged: [prPage(merged)] });
    const t = text(r.out);
    expect(r.code).toBe(0);
    expect(t).toContain("ROUNDS: 4 merged, 2 measured (2 UNMEASURED)");
    expect(t).toContain("1 round 1, 2 rounds 1, 3 rounds 0, 4 rounds 0, 5 or more 0");
    expect(t).toContain("at 1 or 2 rounds: 2/2 = 100.0%");
    expect(t).toContain("#10 UNMEASURED LEDGER_ABSENT");
    expect(t).toContain("#12 UNMEASURED COMMENTS_CUT_SHORT");
  });

  test("a merged pull request at 3 or more rounds names the follow-up issues that name it; open slow ones sit beside", () => {
    const rounds = [1, 2, 3].map(n => round(n));
    const r = run(["--since", "2026-12-12", "--until", "2026-12-19"], {
      issuePages: () => ok([issue(900, "follow-up", "Source: review split\nsplit from PR #20\n", "2026-12-16T00:00:00Z")]),
      merged: [prPage([prNode(20, "2026-12-15T00:00:00Z", [ledgerOf(rounds)])])],
      open: [prPage([{ ...prNode(30, null, [ledgerOf([1, 2, 3, 4].map(n => round(n)))]) }])],
    });
    const t = text(r.out);
    expect(t).toContain("#20 3 rounds; follow-up issues: #900");
    expect(t).toMatch(/open, newest round 3 or more:\n\s+#30 4 rounds/);
  });
});

// ───────────────────────────── 5. M1 and M2 ─────────────────────────────

describe("5: M1 and M2", () => {
  const closedAt = "2026-12-15T00:00:00Z";
  const window10 = [
    issue(1, "Plain one", "nothing", closedAt),
    issue(2, "Plain two", "nothing", closedAt),
    issue(3, "Plain three", "nothing", closedAt),
    issue(4, "Plain four", "nothing", closedAt),
    issue(5, "Plain five", "nothing", closedAt),
    issue(6, "Follow-up one", "Source: review split\n", closedAt),
    issue(7, "Follow-up two", "Source: review split\n", closedAt),
    issue(8, "Release 1.2.3", "cut", closedAt),
    issue(9, "RELEASING step 5 runs the preflight", "x", closedAt),
    issue(10, "RELEASING step 6 names the tag", "x", closedAt),
  ];

  test("10 closes holding 2 follow-ups, 1 cut and 2 release-process fixes", () => {
    const r = run(["--since", "2026-12-12", "--until", "2026-12-19"], { issuePages: () => ok(window10) });
    const t = text(r.out);
    expect(t).toContain("M1 review follow-ups 2/10 = 20.0% (target at most 5%)");
    expect(t).toContain("M2 release-process fixes 2 (target at most 5); Release bucket 3, of which 1 cuts");
    expect(t).toContain("no --owner given: the owner rules place nothing");
  });

  test("pull requests in the issues list are left out", () => {
    const withPr = [...window10, issue(11, "A pull request", "x", closedAt, { pull_request: { url: "u" } })];
    expect(readCloses(withPr, WINDOW, []).closed).toBe(10);
  });

  test("closed as not planned counts in the denominator and prints beside it", () => {
    const r = readCloses([...window10, issue(12, "Won't do", "x", closedAt, { state_reason: "not_planned" })], WINDOW, []);
    expect(r.closed).toBe(11);
    expect(r.notPlanned).toBe(1);
  });
});

// ───────────────────────────── 6. window edges ─────────────────────────────

describe("6: (since, until]", () => {
  test("a close exactly at since is out and one exactly at until is in", () => {
    const rows = readCloses(
      [
        issue(1, "at since", "x", "2026-12-12T00:00:00Z"),
        issue(2, "at until", "x", "2026-12-19T00:00:00Z"),
        issue(3, "inside", "x", "2026-12-15T00:00:00Z"),
        issue(4, "after", "x", "2026-12-19T00:00:01Z"),
      ],
      WINDOW,
      [],
    ).rows.map(r => r.number);
    expect(rows).toEqual([2, 3]);
  });

  test("with neither edge it is the 7 days to now, and both edges print as instants", () => {
    const r = run([], {});
    expect(r.out[0]).toContain("(2026-12-12T12:00:00Z, 2026-12-19T12:00:00Z]");
  });

  test("a merge exactly at since is out too", () => {
    const merged = [prNode(1, "2026-12-12T00:00:00Z", [ledgerOf([round(1)])]), prNode(2, "2026-12-19T00:00:00Z", [ledgerOf([round(1)])])];
    const r = run(["--since", "2026-12-12", "--until", "2026-12-19"], { merged: [prPage(merged)] });
    expect(text(r.out)).toContain("ROUNDS: 1 merged");
  });
});

// ───────────────────────────── 7. a failed page ─────────────────────────────

describe("7: a failed page makes its part UNMEASURED and nothing else", () => {
  const ARGS = ["--since", "2026-12-12", "--until", "2026-12-19"];
  const NUMBERED = /M[12] (review follow-ups|release-process fixes) \d/;

  test("a failed issues page prints no M1 or M2 and exits 0, and the rounds still print", () => {
    const r = run(ARGS, {
      issuePages: () => ({ status: 1, stdout: "", stderr: "HTTP 502 bad gateway" }),
      merged: [prPage([prNode(1, "2026-12-15T00:00:00Z", [ledgerOf([round(1)])])])],
    });
    const t = text(r.out);
    expect(r.code).toBe(0);
    expect(t).toContain("CLOSES: UNMEASURED: gh api repos/o/r/issues?state=closed");
    expect(t).toContain("HTTP 502 bad gateway");
    expect(t).not.toMatch(NUMBERED);
    expect(t).toContain("M1 UNMEASURED");
    expect(t).toContain("ROUNDS: 1 merged, 1 measured");
  });

  test("a non-JSON issues page does the same", () => {
    const r = run(ARGS, { issuePages: () => ok("<html>rate limited</html>") });
    expect(r.code).toBe(0);
    expect(text(r.out)).toContain("printed no JSON");
    expect(text(r.out)).not.toMatch(NUMBERED);
  });

  test("a failed pull-request page prints the rounds UNMEASURED and leaves M1 and M2 printed", () => {
    const r = run(ARGS, {
      issuePages: () => ok([issue(1, "Follow-up", "Source: review split\n", "2026-12-15T00:00:00Z")]),
      merged: [{ status: 1, stdout: "", stderr: "GraphQL: timeout" }],
    });
    const t = text(r.out);
    expect(r.code).toBe(0);
    expect(t).toContain("ROUNDS: UNMEASURED: gh api graphql (MERGED pull requests)");
    expect(t).toContain("GraphQL: timeout");
    expect(t).toContain("M1 review follow-ups 1/1 = 100.0%");
    expect(t).not.toContain("ROUNDS: 0 merged");
  });

  test("a second page that fails leaves no number from the first", () => {
    const full = Array.from({ length: 100 }, (_, i) => issue(100 + i, `Plain ${i}`, "x", "2026-12-15T00:00:00Z"));
    const r = run(ARGS, { issuePages: p => (p === 1 ? ok(full) : { status: 1, stdout: "", stderr: "page 2 failed" }) });
    expect(text(r.out)).toContain("page=2");
    expect(text(r.out)).not.toMatch(NUMBERED);
    expect(text(r.out)).not.toContain("CLOSES: 100 closed");
  });

  test("issues are read page by page until a short page", () => {
    const full = Array.from({ length: 100 }, (_, i) => issue(100 + i, `Plain ${i}`, "x", "2026-12-15T00:00:00Z"));
    const r = run(ARGS, { issuePages: p => (p === 1 ? ok(full) : ok([issue(5, "Last", "x", "2026-12-16T00:00:00Z")])) });
    expect(text(r.out)).toContain("CLOSES: 101 closed");
  });
});

// ───────────────────────────── 8. bad arguments ─────────────────────────────

describe("8: a bad argument exits 2 and reads nothing", () => {
  for (const argv of [
    ["--bogus"],
    ["--since", "2026-12-19", "--until", "2026-12-12"],
    ["--repo", ""],
    ["--since", "yesterday"],
    ["--since"],
    ["--owner", ""],
    ["--repo", "not a repo"],
  ]) {
    test(JSON.stringify(argv), () => {
      const r = run(argv, {});
      expect(r.code).toBe(FOLLOW_UP_READING_REFUSED);
      expect(FOLLOW_UP_READING_REFUSED).toBe(2);
      expect(r.calls).toEqual([]);
      expect(r.out).toEqual([]);
    });
  }

  test("no repository at all is refused, naming it", () => {
    const out: string[] = [];
    const err: string[] = [];
    const code = main([], { gh: () => ok([]), out: l => out.push(l), err: l => err.push(l), defaultRepo: null, now: NOW });
    expect(code).toBe(2);
    expect(err.join("\n")).toContain("no repository");
  });
});

// ───────────────────────────── 9. the rules hash ─────────────────────────────

describe("9: the rules hash", () => {
  test("is printed, and differs from fleetglass RULES_V at d896989c since #4888", () => {
    expect(RULES_V).toBe("48dedd03");
    expect(FLEETGLASS_RULES_V).toBe("25c79c11");
    expect(RULES_V).not.toBe(FLEETGLASS_RULES_V);
    const r = run([], {});
    expect(r.out[1]).toBe("classifier: fleetglass d896989c, rules hash 48dedd03 (#4888: decisions-split, split-from-pr and ai-review-finding read the origin; #4898: followups and the origin read also read the Cannot be a comment: line; fleetglass #1945 fixes its copy of the first)");
  });

  test("changing one rule's pattern changes it", () => {
    const rule = RULES[0]!;
    const was = rule.label;
    try {
      rule.label = /^(retro-lever|follow-through|retro|lever|extra)$/i;
      expect(rulesVersion()).not.toBe("48dedd03");
    } finally {
      rule.label = was;
    }
    expect(rulesVersion()).toBe("48dedd03");
  });
});

// ───────────────────────────── 10. the three fleet-text patterns stay, each with its reason (#5153) ─────────────────────────────

describe("10: the three patterns that match the fleet's own text carry a reason beside each (#5153)", () => {
  const src = readFileSync(join(import.meta.dir, "..", "lib", "follow-up-reading.ts"), "utf8").split("\n");
  /** The comment line directly above the line that starts with `anchor`, or null with none. */
  const above = (anchor: string | RegExp): string | null => {
    const at = src.findIndex(l => (typeof anchor === "string" ? l.startsWith(anchor) : anchor.test(l)));
    return at < 1 ? null : src[at - 1]!.trim();
  };
  const SITES: [string, string | RegExp][] = [
    ["FLEET_MARK", "const FLEET_MARK = "],
    ["TWIN", "const TWIN = "],
    ["the friction lead", /id: "inferred", lead: /],
  ];

  for (const [name, anchor] of SITES) {
    test(`${name} has a \`// Kept (#5153):\` reason on the line above it`, () => {
      expect(above(anchor)).toMatch(/^\/\/ Kept \(#5153\): \S.{30,}/);
    });
  }

  test("the reading finds a site with no reason (it can fail)", () => {
    expect(above("const NO_SUCH_CONSTANT = ")).toBeNull();
    // A declaration whose line above is no `Kept` comment does not match the reason pattern.
    expect(above("const CRIT_ID = ")).not.toMatch(/^\/\/ Kept \(#5153\): \S.{30,}/);
  });

  test("the patterns still place the fleet's own text: a plugin twin and a worker-friction card", () => {
    const base = { user: "x", labels: [], created_at: "2026-12-01T00:00:00Z", closed_at: null, number: 1 };
    expect(classify({ ...base, title: "Port the fix to the plugin twin", body: "" }, []).bucket).toBe("Kit twin / plugin twin");
    expect(classify({ ...base, title: "Slow suite", body: "Every worker re-ran the suite by hand." }, []).bucket).toBe("Worker friction / HAND-FIX");
    // FLEET_MARK is read only by the `author` rule, which needs the owner's login: so the login is the one that proves it.
    const owner = { ...base, user: "hornjason", title: "Plain card" };
    expect(classify({ ...owner, body: "A card the owner typed." }, []).rule).toBe("Owner:author");
    expect(classify({ ...owner, body: "Filed by `rungate plan-issues`." }, []).rule).not.toBe("Owner:author");
  });
});
