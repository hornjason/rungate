/**
 * Where each review follow-up came from (#4888): split, runway, own, misread or
 * unattributed, and the pull request it names by the origin's own shapes, never
 * by a bare `#N`. It serves no criterion: it is lane goal 2, step 2.2 (causes).
 * Every fixture is fictional text, and every number is built from one base `B` at
 * run time, so no real issue's number is in a fixture. `main` runs over a stub
 * `gh`, so no case makes a network call.
 */

import { describe, expect, setDefaultTimeout, test } from "bun:test";

import { AI_REVIEW_LEDGER_COMMENT_MARKER } from "../lib/ai-review-rounds";
import { classify, readCloses, readOrigin, resolveWindow, REVIEW_BUCKET, slimIssue, type RestIssue } from "../lib/follow-up-reading";
import { main, type Deps, type GhResult } from "../scripts/follow-up-reading";

setDefaultTimeout(30_000);

const B = 910_000;
const NOW = new Date("2026-12-19T12:00:00Z");
const CLOSED = "2026-12-15T00:00:00Z";
const WINDOW = resolveWindow("2026-12-12", "2026-12-19", NOW) as Exclude<ReturnType<typeof resolveWindow>, { error: string }>;

const ok = (stdout: unknown): GhResult => ({ status: 0, stdout: typeof stdout === "string" ? stdout : JSON.stringify(stdout), stderr: "" });
const prPage = (nodes: unknown[]) => ok({ data: { repository: { pullRequests: { pageInfo: { hasNextPage: false, endCursor: null }, nodes } } } });

/** A body with the `Cannot be a comment:` line and a lead; each case writes both. */
const body = (line: string | null, lead = ""): string => `${line === null ? "" : `Cannot be a comment: ${line}\n\n`}${lead}`;
const issue = (number: number, title: string, text: string, extra: Partial<RestIssue> = {}): RestIssue => ({
  number,
  title,
  body: text,
  user: { login: "someone" },
  labels: [],
  created_at: "2026-12-01T00:00:00Z",
  closed_at: CLOSED,
  ...extra,
});

/** A split ruling asked for: `decisions-split` reads it, but places an issue only when the text names an origin (#4888). */
const RULING = "A Decisions ruling asked for a split reply.";
/** A Source line places an issue in the review bucket whatever its text names, so a misread can still be a follow-up. */
const PLACED = "Source: Review split";

interface Run {
  code: number;
  out: string[];
  calls: string[][];
}
/** `main` over a stub: `closed` is the issues page; `comments` answers a comments path by issue number. */
function run(closed: RestIssue[], comments: (n: number) => GhResult = () => ok([]), merged: unknown[] = [], extra: string[] = []): Run {
  const out: string[] = [];
  const calls: string[][] = [];
  const deps: Deps = {
    gh: args => {
      calls.push(args);
      if (args[1] === "graphql") return args.find(a => a.startsWith("query="))!.includes("states:MERGED") ? prPage(merged) : prPage([]);
      const c = /issues\/(\d+)\/comments\?per_page=5$/.exec(args[1]!);
      if (c) return comments(Number(c[1]));
      return /&page=1$/.test(args[1]!) ? ok(closed) : ok([]);
    },
    out: l => out.push(l),
    err: () => {},
    defaultRepo: "o/r",
    now: NOW,
  };
  return { code: main(["--since", "2026-12-12", "--until", "2026-12-19", "--owner", "Someone", ...extra], deps), out, calls };
}
const comment = (n: number, body_: string) => ({ ...issue(n, "", ""), body: body_ });
const marked = ok([{ body: "helm-file after: PR merge" }]);

describe("1: a split reads the Cannot be a comment: line first", () => {
  test("the line's PR, not the title's bare parent issue number", () => {
    const o = readOrigin({ title: `a successor (split from #${B + 50})`, body: body(`out-of-pr-diff, split from PR #${B + 1}`) });
    expect(o).toEqual({ kind: "split", pr: B + 1 });
  });
  test("the line's PR wins over a different PR the title names", () => {
    const o = readOrigin({ title: `a successor (split from PR #${B + 60})`, body: body(`out-of-pr-diff, split from PR #${B + 61}`) });
    expect(o).toEqual({ kind: "split", pr: B + 61 });
  });
});

describe("2: a split read from the lead, in each shape", () => {
  test("Successor of #M / PR #N", () => {
    const o = readOrigin({ title: "t", body: body("out-of-pr-diff", `Successor of #${B + 50} / PR #${B + 2}, by a ruling.`) });
    expect(o).toEqual({ kind: "split", pr: B + 2 });
  });
  const shapes: [string, string][] = [
    ["split from PR #N", `This is split from PR #${B + 10}.`],
    ["split from #N is a bare number: PR-paired only", `This is split from #${B + 50} (PR #${B + 10}).`],
    ["split out of PR #N", `We split out of PR #${B + 10}.`],
    ["split this out of PR #N", `I split this out of PR #${B + 10}.`],
    ["Successor to PR #N", `Successor to PR #${B + 10}.`],
    ["Successor of #N (#M)", `Successor of PR #${B + 10} (#${B + 50}).`],
    ["Why it is split out: PR #N", `Why it is split out: PR #${B + 10}`],
    ["the split target for … PR #N", `It is the split target for the six blocking findings of PR #${B + 10}'s latest review round.`],
    ["the half of #M that PR #N drops", `This is the half of #${B + 50} that PR #${B + 10} drops.`],
  ];
  for (const [name, lead] of shapes) {
    test(name, () => {
      expect(readOrigin({ title: "t", body: body("out-of-pr-diff", lead) })).toEqual({ kind: "split", pr: B + 10 });
    });
  }
  test("`split to #N` is a reply form, not a shape", () => {
    expect(readOrigin({ title: "t", body: body("out-of-pr-diff", `Raised again; split to #${B + 9}.`) }).kind).toBe("misread");
  });
});

describe("3: a bare number names an issue, never a pull request", () => {
  test("paired with its pull request in the lead, it reads that pull request", () => {
    const o = readOrigin({ title: `t (split from #${B + 51})`, body: body("out-of-pr-diff", `The parent is #${B + 51} (PR #${B + 3}).`) });
    expect(o).toEqual({ kind: "split", pr: B + 3 });
    const slash = readOrigin({ title: `t (split from #${B + 51})`, body: body("out-of-pr-diff", `The parent is #${B + 51} / PR #${B + 3}.`) });
    expect(slash.pr).toBe(B + 3);
  });
  test("with no pairing it reads split, source unnamed", () => {
    expect(readOrigin({ title: `t (split from #${B + 51})`, body: body("out-of-pr-diff", "Nothing else.") })).toEqual({ kind: "split", pr: null });
  });
});

describe("4: runway and own, by the filing prep's mark", () => {
  const text = body(`out-of-pr-diff. PR #${B + 4}'s Follow-ups name this gap.`);
  const fu = issue(B + 100, "gap", text);
  const read = (marks: Map<number, boolean>) => readCloses([fu], WINDOW, ["Someone"], marks);

  test("a mark in the comments reads runway, source PR #N; none reads own", () => {
    expect(readOrigin({ title: "gap", body: text })).toEqual({ kind: "followups", pr: B + 4 });
    const a = read(new Map([[B + 100, true]]));
    expect(a.rows[0]).toMatchObject({ origin: "runway", sourcePr: B + 4 });
    const b = read(new Map([[B + 100, false]]));
    expect(b.rows[0]).toMatchObject({ origin: "own", sourcePr: B + 4 });
  });

  const fshapes: [string, string][] = [
    ["PR #N's Follow-ups names", `PR #${B + 10}'s Follow-ups names this card's gap.`],
    ["PR #N (#M) lists … under ## Follow-ups", `PR #${B + 10} (#${B + 50}) lists the gap under \`## Follow-ups\`.`],
    ["PR #N lists … under Follow-ups", `PR #${B + 10} lists the same gap under Follow-ups.`],
    ["PR #N, which …, is merged, and its own Follow-ups name", `PR #${B + 10}, which added the append, is merged, and its own Follow-ups name this gap.`],
    ["follow-up of PR #N", `A follow-up of PR #${B + 10}.`],
    ["merged as PR #N, listed this gap under Not in this issue", `It merged as PR #${B + 10}, which listed this gap under Not in this issue.`],
  ];
  for (const [name, lead] of fshapes) {
    test(`shape: ${name}`, () => {
      expect(readOrigin({ title: "t", body: body("out-of-pr-diff", lead) })).toEqual({ kind: "followups", pr: B + 10 });
    });
  }
});

describe("5: a split wins over a Follow-ups shape, and reads no comments", () => {
  test("the lead's split shape wins; the stub's call log shows no comments call", () => {
    const text = body("out-of-pr-diff", `${RULING} I split this out of PR #${B + 5}, from the \`## Follow-ups\` draft in that PR's body. PR #${B + 5}'s Follow-ups name this gap.`);
    const r = run([issue(B + 101, "t", text)], () => marked);
    expect(readOrigin({ title: "t", body: text })).toEqual({ kind: "split", pr: B + 5 });
    expect(r.out.join("\n")).toContain("follow-ups by origin: split 1, runway 0, own 0, misread 0, unattributed 0");
    expect(r.calls.some(c => /\/comments/.test(c[1] ?? ""))).toBe(false);
  });
});

describe("6: misread", () => {
  test("a line naming no split and no Follow-ups still counts in M1 and reads misread, source unnamed", () => {
    const text = body("out-of-pr-diff. Nothing is open against the reply tool.", PLACED);
    const r = run([issue(B + 102, "a reply change", text), issue(B + 103, "unrelated", "x")]);
    const out = r.out.join("\n");
    expect(out).toContain("M1 review follow-ups 1/2 = 50.0%");
    expect(out).toContain("follow-ups by origin: split 0, runway 0, own 0, misread 1, unattributed 0");
    const list = run([issue(B + 102, "a reply change", text)], () => ok([]), [], ["--list"]).out.join("\n");
    expect(list).toContain(`#${B + 102} Review split / PR follow-up source origin misread source unnamed`);
  });
  test("no line and no shape reads unattributed", () => {
    expect(readOrigin({ title: "t", body: "nothing" })).toEqual({ kind: "unattributed", pr: null });
  });
});

describe("7: the rounds part lists a follow-up beside the pull request it names", () => {
  test("PR #B+1 at 6 rounds lists the split; the parent issue is in no by-source entry", () => {
    const rounds = [1, 2, 3, 4, 5, 6].map(n => ({ at: CLOSED, sha: "f".repeat(40), round: n, findings: [], verdict: n === 6 ? "PASS" : "BLOCK" }));
    const ledger = [AI_REVIEW_LEDGER_COMMENT_MARKER, "", "```json", JSON.stringify({ rounds, truncated: 0 }), "```", ""].join("\n");
    const node = { number: B + 1, mergedAt: CLOSED, updatedAt: CLOSED, comments: { totalCount: 1, nodes: [{ author: { login: "github-actions" }, body: ledger }] } };
    const text = body(`out-of-pr-diff, split from PR #${B + 1}`, RULING);
    const r = run([issue(B + 104, `t (split from #${B + 50})`, text)], () => ok([]), [node]);
    const out = r.out.join("\n");
    expect(out).toContain(`#${B + 1} 6 rounds; follow-up issues: #${B + 104}`);
    const bySource = out.split("\n").find(l => l.includes("by source pull request"))!;
    expect(bySource).toContain(`#${B + 1} 1 (#${B + 104})`);
    expect(bySource).not.toContain(`#${B + 50}`);
  });
});

describe("8: the origin counts, beside an M1 that does not change", () => {
  test("10 closes holding 4 follow-ups: one each split, runway, own, misread", () => {
    const items = [
      issue(B + 1, "s", body(`out-of-pr-diff, split from PR #${B + 21}`, RULING)),
      issue(B + 2, "r", body(`out-of-pr-diff. PR #${B + 22}'s Follow-ups name this gap.`)),
      issue(B + 3, "o", body(`out-of-pr-diff. PR #${B + 23}'s Follow-ups name this gap.`)),
      issue(B + 4, "m", body("out-of-pr-diff. No pull request changes it.", PLACED)),
      ...[5, 6, 7, 8, 9, 10].map(k => issue(B + k, `plain ${k}`, "x")),
    ];
    const r = run(items, n => (n === B + 2 ? marked : ok([])));
    const out = r.out.join("\n");
    expect(out).toContain("M1 review follow-ups 4/10 = 40.0%");
    expect(out).toContain("follow-ups by origin: split 1, runway 1, own 1, misread 1, unattributed 0");
    for (const [o, n] of [["split", B + 1], ["runway", B + 2], ["own", B + 3], ["misread", B + 4]] as const) {
      expect(out).toContain(`  ${o} 1/10 = 10.0% of closed: #${n}`);
    }
    expect(out).not.toContain("unattributed 1/10");
  });
});

describe("9: a failed comments page makes the by-origin line UNMEASURED and nothing else", () => {
  const items = [
    issue(B + 1, "s", body(`out-of-pr-diff, split from PR #${B + 21}`, RULING)),
    issue(B + 2, "r", body(`out-of-pr-diff. PR #${B + 22}'s Follow-ups name this gap.`)),
  ];
  for (const [name, bad] of [
    ["a non-zero exit", { status: 1, stdout: "", stderr: "HTTP 502 from gh" }],
    ["a non-JSON page", ok("<html>bad gateway</html>")],
  ] as [string, GhResult][]) {
    test(name, () => {
      const r = run(items, () => bad);
      const out = r.out.join("\n");
      expect(out).toContain(`follow-ups by origin: UNMEASURED: gh api repos/o/r/issues/${B + 2}/comments?per_page=5`);
      expect(out).toMatch(bad.status === 1 ? /HTTP 502 from gh/ : /printed no JSON/);
      expect(out).not.toContain("follow-ups by origin: split");
      expect(out).toContain("M1 review follow-ups 2/2 = 100.0%");
      expect(out).toContain("by rule:");
      expect(out).toContain("by file:");
      expect(out).toContain("by source pull request:");
    });
  }
});

describe("10: a card that only talks about the split route is no follow-up (Ops coord-ops-176, on the helm's word)", () => {
  const line = "out-of-pr-diff. No pull request changes it.";
  const talk: [string, string, string][] = [
    ["a reply-tool card", "reply tool: answer a thread", body(line, RULING)],
    ["a reviewer-rule card", "reviewer rule for the split route", body(line, "Decisions asked for a successor rule here.")],
    ["a hand fix", "fix the split gate replay", body(line, "A successor of nothing: the ruling of rule 5 is quoted below.")],
    ["an ADR proposal", "ADR: successor policy", body(line, "Rule 5 says a Decisions ruling splits the card; this proposes who writes it.")],
    ["a replay defect", "split gate replays a ruling", body(line, "Filed by a ruling on a release issue; the successor is not this card.")],
    ["a finding the reviewer raised", "fix a lookup", body(line, "ai-review raised a finding on the reply tool that no pull request carries.")],
    ["another finding card", "fix a second lookup", body(line, "A finding that ai-review reached on its own, with no split.")],
    ["a Decisions answer card", "carry an answer", body(line, "The Decisions agent's ruling is to split the reply in two; nothing was split.")],
    ["a card that quotes an old split far down", "reviewer rule for a repeated block", body(line, `${"Background. ".repeat(140)}A Decisions ruling split out of PR #${B + 99} earlier.`)],
    ["a criterion card with no line", "Z-1: a split under a Decisions ruling is waived", "x"],
    ["a card that says it is split out, with no origin", "carry a lookup", body(line, "Why it is split out: it is a separate gap.")],
  ];
  test("each of eleven leaves the review bucket, so M1 does not count it", () => {
    expect(talk).toHaveLength(11);
    for (const [what, title, text] of talk) {
      const got = classify(slimIssue(issue(B + 200, title, text)), ["Someone"]);
      expect({ what, bucket: got.bucket }).not.toEqual({ what, bucket: REVIEW_BUCKET });
    }
  });
  test("a split and a runway card that carry the same words keep their kind", () => {
    const split = slimIssue(issue(B + 201, "t", body(`out-of-pr-diff, successor to PR #${B + 31}`, RULING)));
    expect(classify(split, ["Someone"])).toEqual({ bucket: REVIEW_BUCKET, rule: "Review:decisions-split" });
    const fu = slimIssue(issue(B + 202, "t", body(`PR #${B + 32}, which added it, is merged, and its own Follow-ups name this gap.`, "ai-review raised a finding about it.")));
    expect(classify(fu, ["Someone"]).bucket).toBe(REVIEW_BUCKET);
    expect(readOrigin(fu)).toEqual({ kind: "followups", pr: B + 32 });
  });
  test("M1 counts only the split among twelve closes holding it and the eleven", () => {
    const items = [issue(B + 210, "s", body(`out-of-pr-diff, successor to PR #${B + 41}`, RULING)), ...talk.map(([, t, x], k) => issue(B + 211 + k, t, x))];
    const out = run(items).out.join("\n");
    expect(out).toContain("M1 review follow-ups 1/12 = 8.3%");
    expect(out).toContain("follow-ups by origin: split 1, runway 0, own 0, misread 0, unattributed 0");
  });
});
