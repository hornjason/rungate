import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { readPipelineAccount, readPipelineSince } from "../lib/config-readers";
import { holdRunMarker } from "../lib/hand-edits";
import { HAND_EDITS_LIMIT_EXIT, HAND_EDITS_REFUSAL_EXIT, ORDER_TOLERANCE_MS, main, type HandEditsSource } from "../scripts/hand-edits";

/**
 * #1722: `scripts/hand-edits.ts` end to end, against a board handed to it.
 *
 * The verdict itself is `test/hand-edits.test.ts`. These cases hold the
 * reader: which issues it reads, that an issue moved out of the payload by
 * hand is still read, that a failed read is UNMEASURED, and that every
 * refusal exits through the one constant.
 */

const ROOT = join(import.meta.dir, "..");
const BOT = "rungate-bot";
const ID = { account: BOT, since: "2026-11-18T10:00:00Z" };
const REPO = "acme/widgets";

const actor = (login: string, type = "User") => ({ __typename: type, login });

interface FakeIssue {
  number: number;
  events: Record<string, unknown>[];
  edits?: Record<string, unknown>[];
}

/** A board: milestones with their issues, each issue's timeline, and the repo's event feed. */
/** The oldest event of any feed read to its start: without one the reader refuses (#3423 round 4). */
const PRE_WINDOW = { event: "labeled", created_at: "2020-01-01T00:00:00Z", issue: { number: 1 } };

function board(opts: {
  milestones: { title: string; issues: number[] }[];
  issues: FakeIssue[];
  repoEvents?: Record<string, unknown>[];
  /** Several pages of the event feed, page 1 first. */
  pages?: Record<string, unknown>[][];
  /** GitHub's REST 422 for any events page past this one (#3598). */
  limitAfter?: number;
  fail?: string;
  /** How many issues a milestone's page holds (GitHub's is 100); the default is all of them on one page. */
  issuePage?: number;
  /** What a milestone's later pages answer instead of the real next page; gets the cursor and the milestone's number. */
  laterPage?: (after: string | null, milestone: number) => unknown;
}): {
  source: (repo: string) => HandEditsSource;
  asked: number[];
  eventPages: number[];
  /** Each later page of a milestone's issues that was asked for, as `<milestone number>@<cursor>`. */
  issuePages: string[];
} {
  const asked: number[] = [];
  const eventPages: number[] = [];
  const issuePages: string[] = [];
  const size = opts.issuePage ?? Number.POSITIVE_INFINITY;
  const pageOf = (numbers: number[], from: number) => {
    const to = from + size;
    return {
      pageInfo: to < numbers.length ? { hasNextPage: true, endCursor: String(to) } : { hasNextPage: false, endCursor: null },
      nodes: numbers.slice(from, to).map(number => ({ number })),
    };
  };
  const source = (): HandEditsSource => ({
    graphql: async (q, v) => {
      if (opts.fail) throw new Error(opts.fail);
      if (q.includes("milestones(")) {
        // A milestone's `number` is its place in the list, and only when the query asks for it.
        const asksNumber = q.includes("nodes{ number title");
        return {
          repository: {
            milestones: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: opts.milestones.map((m, k) => ({
                ...(asksNumber ? { number: k + 1 } : {}),
                title: m.title,
                issues: pageOf(m.issues, 0),
              })),
            },
          },
        };
      }
      if (q.includes("milestone(")) {
        const ms = v.milestone as number;
        const after = (v.after as string | null) ?? null;
        issuePages.push(`${ms}@${after}`);
        if (opts.laterPage) return opts.laterPage(after, ms);
        const m = opts.milestones[ms - 1];
        if (!m) return { repository: { milestone: null } };
        return { repository: { milestone: { issues: pageOf(m.issues, Number(after ?? 0)) } } };
      }
      const n = v.number as number;
      asked.push(n);
      const i = opts.issues.find(x => x.number === n);
      if (!i) return { repository: { issue: null } };
      return {
        repository: {
          issue: {
            number: n,
            createdAt: "2026-11-01T00:00:00Z",
            userContentEdits: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: i.edits ?? [] },
            timelineItems: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: withRunMarkers(i.events) },
          },
        },
      };
    },
    repoEvents: async page => {
      eventPages.push(page);
      if (opts.limitAfter !== undefined && page > opts.limitAfter) {
        throw new Error("In order to keep the API fast for everyone, pagination is limited for this resource. Check the rel=last link relation in the Link response header to see how far back you can traverse.");
      }
      return opts.pages ? opts.pages[page - 1] ?? [] : page === 1 ? [...(opts.repoEvents ?? []), PRE_WINDOW] : [];
    },
  });
  return { source, asked, eventPages, issuePages };
}

/**
 * A pipeline run's write (#4227): GitHub's feed carries the write signed as the
 * account, and the run's marker, a Bot comment 5s later, accounts for it.
 */
const botMove = (at: string) => ({ __typename: "ProjectV2ItemStatusChangedEvent", createdAt: at, actor: actor(BOT), status: "Ready", accountedByRun: true });
/** The same write with no run behind it: what an agent session signing as the account leaves. */
const agentMove = (at: string) => ({ __typename: "ProjectV2ItemStatusChangedEvent", createdAt: at, actor: actor(BOT), status: "Ready" });

function withRunMarkers(events: Record<string, unknown>[]): Record<string, unknown>[] {
  return events.flatMap(e => {
    if (e.accountedByRun !== true) return [e];
    const { accountedByRun: _drop, ...event } = e;
    const marker = {
      __typename: "IssueComment",
      createdAt: new Date(Date.parse(String(e.createdAt)) + 5_000).toISOString(),
      author: actor("github-actions", "Bot"),
      body: holdRunMarker("777", [`project status ${String(e.status)}`]),
    };
    return [event, marker];
  });
}
const labeled = (at: string, who: ReturnType<typeof actor>, name = "engine") => ({
  __typename: "LabeledEvent",
  createdAt: at,
  actor: who,
  label: { name },
});

const scratch: string[] = [];
afterAll(() => {
  for (const d of scratch) rmSync(d, { recursive: true, force: true });
});

describe("#1722: the hand-edit reader", () => {
  test("MET: the window is open and every write since is the pipeline's or a bot's; only family milestones are read", async () => {
    const b = board({
      milestones: [
        { title: "Convergence Phase 1 — first", issues: [9001] },
        { title: "Engine Phase 1 — not this family", issues: [9050] },
      ],
      issues: [{ number: 9001, events: [botMove("2026-11-18T10:00:00Z"), labeled("2026-11-18T11:00:00Z", actor("github-actions", "Bot"))] }],
    });
    const out = await main(["--prefix", "Convergence", "--repo", REPO], { source: b.source, identity: ID });
    expect(out.code, out.lines.join("\n")).toBe(0);
    expect(out.lines[0]).toContain("MET");
    expect(b.asked).toEqual([9001]);
  });

  test("SHORT: a person's label after the window opens is named, and the exit is the refusal constant", async () => {
    const b = board({
      milestones: [{ title: "Convergence Phase 1", issues: [9001] }],
      issues: [{ number: 9001, events: [botMove("2026-11-18T10:00:00Z"), labeled("2026-11-18T12:00:00Z", actor("hornjason"))] }],
    });
    const out = await main(["--prefix", "Convergence", "--repo", REPO], { source: b.source, identity: ID });
    expect(out.code).toBe(HAND_EDITS_REFUSAL_EXIT);
    expect(out.lines).toEqual([
      "hand-edits: SHORT — 1 hand edit(s) since 2026-11-18T10:00:00Z on the Convergence family:",
      "  #9001 labeled engine — by hornjason at 2026-11-18T12:00:00Z",
      "  (largest event-time inversion read: 0s of 120s allowed)",
    ]);
  });

  // #4227: an agent session signs as the pipeline account; no run marker, so it is a hand edit.
  test("SHORT: a write signed rungate-bot that no run accounts for is named with its signer", async () => {
    const b = board({
      milestones: [{ title: "Convergence Phase 1", issues: [9001] }],
      issues: [{ number: 9001, events: [botMove("2026-11-18T10:00:00Z"), agentMove("2026-11-18T12:00:00Z")] }],
    });
    const out = await main(["--prefix", "Convergence", "--repo", REPO], { source: b.source, identity: ID });
    expect(out.code).toBe(HAND_EDITS_REFUSAL_EXIT);
    expect(out.lines[0]).toContain("SHORT — 1 hand edit(s)");
    expect(out.lines[1]).toBe("  #9001 project status Ready — by rungate-bot (the pipeline account; no pipeline run accounts for it) at 2026-11-18T12:00:00Z");
  });

  // #5021: a fleet tool's ledger comment (signed by the pipeline account) accounts for its write; the account reaches the reader.
  test("MET: a fleet tool's write and its ledger comment read as the pipeline's; the same write with no ledger is SHORT", async () => {
    const ledger = {
      __typename: "IssueComment",
      createdAt: "2026-11-18T12:00:20Z",
      author: actor(BOT),
      lastEditedAt: null,
      body: "<!-- fleet-board-write tool=lane.ts wrote=project status Ready -->",
    };
    const run = async (events: Record<string, unknown>[]) => {
      const b = board({ milestones: [{ title: "Convergence Phase 1", issues: [9001] }], issues: [{ number: 9001, events: [botMove("2026-11-18T10:00:00Z"), ...events] }] });
      return main(["--prefix", "Convergence", "--repo", REPO], { source: b.source, identity: ID });
    };
    const withLedger = await run([agentMove("2026-11-18T12:00:00Z"), ledger]);
    expect(withLedger.code, withLedger.lines.join("\n")).toBe(0);
    expect(withLedger.lines[0]).toContain("MET");
    const bare = await run([agentMove("2026-11-18T12:00:00Z")]);
    expect(bare.code).toBe(HAND_EDITS_REFUSAL_EXIT);
  });

  test("an issue taken out of a family milestone by hand after the window opens is still read, and its edit named", async () => {
    const b = board({
      milestones: [{ title: "Convergence Phase 1", issues: [9001] }],
      issues: [
        { number: 9001, events: [botMove("2026-11-18T10:00:00Z")] },
        {
          number: 9002,
          events: [
            { __typename: "DemilestonedEvent", createdAt: "2026-11-18T13:00:00Z", actor: actor("hornjason"), milestoneTitle: "Convergence Phase 1" },
          ],
        },
      ],
      repoEvents: [
        { event: "demilestoned", created_at: "2026-11-18T13:00:00Z", milestone: { title: "Convergence Phase 1" }, issue: { number: 9002 } },
        { event: "labeled", created_at: "2026-11-18T12:00:00Z", issue: { number: 9003 } },
        { event: "milestoned", created_at: "2026-11-17T00:00:00Z", milestone: { title: "Convergence Phase 1" }, issue: { number: 9004 } },
      ],
    });
    const out = await main(["--prefix", "Convergence", "--repo", REPO], { source: b.source, identity: ID });
    expect(out.code).toBe(HAND_EDITS_REFUSAL_EXIT);
    expect(out.lines[1]).toBe("  #9002 demilestoned Convergence Phase 1 — by hornjason at 2026-11-18T13:00:00Z");
    // 9004 left before the window opened, and 9003 was never in the family.
    expect(b.asked).toEqual([9001, 9002]);
  });

  test("a move on page 2 of the event feed is found: a full page inside the window does not end the read", async () => {
    const filler = Array.from({ length: 100 }, (_, k) => ({
      event: "labeled",
      created_at: `2026-11-18T20:${String(59 - Math.floor(k / 2)).padStart(2, "0")}:00Z`,
      issue: { number: 8000 + k },
    }));
    const b = board({
      milestones: [{ title: "Convergence Phase 1", issues: [9001] }],
      issues: [
        { number: 9001, events: [botMove("2026-11-18T10:00:00Z")] },
        {
          number: 9050,
          events: [
            { __typename: "DemilestonedEvent", createdAt: "2026-11-18T13:00:00Z", actor: actor("hornjason"), milestoneTitle: "Convergence Phase 1" },
          ],
        },
      ],
      pages: [
        filler,
        [
          { event: "demilestoned", created_at: "2026-11-18T13:00:00Z", milestone: { title: "Convergence Phase 1" }, issue: { number: 9050 } },
          { event: "labeled", created_at: "2026-11-17T00:00:00Z", issue: { number: 9051 } },
        ],
      ],
    });
    const out = await main(["--prefix", "Convergence", "--repo", REPO], { source: b.source, identity: ID });
    expect(out.lines[1]).toBe("  #9050 demilestoned Convergence Phase 1 — by hornjason at 2026-11-18T13:00:00Z");
    expect(b.asked).toEqual([9001, 9050]);
  });

  test("round 3: the pipeline's first write was on an issue that has left the family; both hand edits are still named", async () => {
    // Pipeline writes on A (9060) at 10:30. A person moves A out at 11:00
    // and labels B (9061) at 11:30. The pipeline writes on B at 12:00. Only
    // B is in the family now.
    const b = board({
      milestones: [{ title: "Convergence Phase 1", issues: [9061] }],
      issues: [
        {
          number: 9060,
          events: [
            botMove("2026-11-18T10:30:00Z"),
            { __typename: "DemilestonedEvent", createdAt: "2026-11-18T11:00:00Z", actor: actor("hornjason"), milestoneTitle: "Convergence Phase 1" },
          ],
        },
        { number: 9061, events: [labeled("2026-11-18T11:30:00Z", actor("hornjason")), botMove("2026-11-18T12:00:00Z")] },
      ],
      repoEvents: [
        { event: "labeled", created_at: "2026-11-18T11:30:00Z", issue: { number: 9061 } },
        { event: "demilestoned", created_at: "2026-11-18T11:00:00Z", milestone: { title: "Convergence Phase 1" }, issue: { number: 9060 } },
        { event: "labeled", created_at: "2026-11-17T00:00:00Z", issue: { number: 1 } },
      ],
    });
    const out = await main(["--prefix", "Convergence", "--repo", REPO], { source: b.source, identity: ID });
    expect(out.code).toBe(HAND_EDITS_REFUSAL_EXIT);
    expect(out.lines.slice(1)).toEqual([
      "  #9060 demilestoned Convergence Phase 1 — by hornjason at 2026-11-18T11:00:00Z",
      "  #9061 labeled engine — by hornjason at 2026-11-18T11:30:00Z",
      "  (largest event-time inversion read: 0s of 120s allowed)",
    ]);
  });

  test("an event feed that is not newest-first is refused, not read as ending on page 1", async () => {
    const b = board({
      milestones: [{ title: "Convergence Phase 1", issues: [9001] }],
      issues: [{ number: 9001, events: [botMove("2026-11-18T10:00:00Z")] }],
      repoEvents: [
        { event: "labeled", created_at: "2026-11-01T00:00:00Z", issue: { number: 1 } },
        { event: "demilestoned", created_at: "2026-11-18T13:00:00Z", milestone: { title: "Convergence Phase 1" }, issue: { number: 9050 } },
      ],
    });
    const out = await main(["--prefix", "Convergence", "--repo", REPO], { source: b.source, identity: ID });
    expect(out.code).toBe(HAND_EDITS_REFUSAL_EXIT);
    expect(out.lines[0]).toContain("not newest-first");
  });

  // #3423: GET /issues/events is newest-first by id, not strictly by created_at.
  test("#3423: a one-second inversion between neighbours is MEASURED, and a move after it is still found", async () => {
    const b = board({
      milestones: [{ title: "Convergence Phase 1", issues: [9001] }],
      issues: [
        { number: 9001, events: [botMove("2026-11-18T10:00:00Z")] },
        {
          number: 9050,
          events: [
            { __typename: "DemilestonedEvent", createdAt: "2026-11-18T13:00:00Z", actor: actor("hornjason"), milestoneTitle: "Convergence Phase 1" },
          ],
        },
      ],
      repoEvents: [
        { event: "labeled", created_at: "2026-11-18T13:00:10Z", issue: { number: 1 } },
        { event: "labeled", created_at: "2026-11-18T13:00:11Z", issue: { number: 2 } },
        { event: "demilestoned", created_at: "2026-11-18T13:00:00Z", milestone: { title: "Convergence Phase 1" }, issue: { number: 9050 } },
      ],
    });
    const out = await main(["--prefix", "Convergence", "--repo", REPO], { source: b.source, identity: ID });
    expect(out.lines[0]).not.toContain("not newest-first");
    expect(out.lines.join("\n")).toContain("#9050 demilestoned Convergence Phase 1");
  });

  test("#3423: an inverted pair straddling the window start does not end the read before an in-window move on the next page", async () => {
    // Page 1 is full and ends 09:59:56Z, four seconds before `since`; page 2 opens
    // with 10:00:00Z, the inverted neighbour. A stop with no tolerance never reads page 2.
    const filler = Array.from({ length: 99 }, (_, k) => ({
      event: "labeled",
      created_at: "2026-11-18T10:00:00Z",
      issue: { number: 8000 + k },
    }));
    const b = board({
      milestones: [{ title: "Convergence Phase 1", issues: [9001] }],
      issues: [
        { number: 9001, events: [botMove("2026-11-18T10:00:00Z")] },
        {
          number: 9050,
          events: [
            { __typename: "DemilestonedEvent", createdAt: "2026-11-18T10:00:00Z", actor: actor("hornjason"), milestoneTitle: "Convergence Phase 1" },
          ],
        },
      ],
      pages: [
        [...filler, { event: "labeled", created_at: "2026-11-18T09:59:56Z", issue: { number: 1 } }],
        [
          { event: "demilestoned", created_at: "2026-11-18T10:00:00Z", milestone: { title: "Convergence Phase 1" }, issue: { number: 9050 } },
          { event: "labeled", created_at: "2026-11-17T00:00:00Z", issue: { number: 9051 } },
        ],
      ],
    });
    const out = await main(["--prefix", "Convergence", "--repo", REPO], { source: b.source, identity: ID });
    expect(out.lines.join("\n")).toContain("#9050 demilestoned Convergence Phase 1");
    expect(b.asked).toEqual([9001, 9050]);
  });

  test("#3598: the read stops once no later event can be in the window, so GitHub's page limit is never reached", async () => {
    const filler = Array.from({ length: 99 }, (_, k) => ({ event: "labeled", created_at: "2026-11-18T10:00:00Z", issue: { number: 8000 + k } }));
    const b = board({
      milestones: [{ title: "Convergence Phase 1", issues: [9001] }],
      issues: [{ number: 9001, events: [botMove("2026-11-18T10:00:00Z")] }],
      // Page 1 ends three minutes before `since`, past the tolerance (2 min): page 2 holds nothing in the window.
      pages: [[...filler, { event: "labeled", created_at: "2026-11-18T09:57:00Z", issue: { number: 1 } }]],
      limitAfter: 1,
    });
    const out = await main(["--prefix", "Convergence", "--repo", REPO], { source: b.source, identity: ID });
    expect(out.code).toBe(0);
    expect(out.lines[0]).toContain("MET");
    expect(b.eventPages, "page 2 was asked for, past where the window ends").toEqual([1]);
  });

  test("#3598: a real hand edit inside the window still fails when the read stops early", async () => {
    const filler = Array.from({ length: 98 }, (_, k) => ({ event: "labeled", created_at: "2026-11-18T10:30:00Z", issue: { number: 8000 + k } }));
    const b = board({
      milestones: [{ title: "Convergence Phase 1", issues: [9001] }],
      issues: [
        { number: 9001, events: [botMove("2026-11-18T10:00:00Z")] },
        { number: 9050, events: [{ __typename: "DemilestonedEvent", createdAt: "2026-11-18T10:30:00Z", actor: actor("hornjason"), milestoneTitle: "Convergence Phase 1" }] },
      ],
      pages: [
        [
          ...filler,
          { event: "demilestoned", created_at: "2026-11-18T10:30:00Z", milestone: { title: "Convergence Phase 1" }, issue: { number: 9050 } },
          { event: "labeled", created_at: "2026-11-18T09:59:00Z", issue: { number: 1 } },
        ],
      ],
      limitAfter: 1,
    });
    const out = await main(["--prefix", "Convergence", "--repo", REPO], { source: b.source, identity: ID });
    expect(out.code).toBe(HAND_EDITS_REFUSAL_EXIT);
    expect(out.lines.join("\n")).toContain("#9050 demilestoned Convergence Phase 1");
  });

  test("#3598: a limit hit before the window start is UNMEASURED with its page, and exits with the limit code, not the refusal code", async () => {
    const full = (day: string) => Array.from({ length: 100 }, (_, k) => ({ event: "labeled", created_at: `2026-11-${day}T10:00:00Z`, issue: { number: 8000 + k } }));
    const b = board({
      milestones: [{ title: "Convergence Phase 1", issues: [9001] }],
      issues: [{ number: 9001, events: [botMove("2026-11-18T10:00:00Z")] }],
      pages: [full("30"), full("29"), full("28")],
      limitAfter: 3,
    });
    const out = await main(["--prefix", "Convergence", "--repo", REPO], { source: b.source, identity: ID });
    expect(out.code).toBe(HAND_EDITS_LIMIT_EXIT);
    expect(out.code).not.toBe(HAND_EDITS_REFUSAL_EXIT);
    expect(out.code).not.toBe(0);
    expect(out.lines[0]).toContain("UNMEASURED");
    expect(out.lines[0]).toContain("stopped at page 4");
    expect(out.lines[0]).toContain("pagination is limited");
  });

  test("#3598: a limit hit with a hand edit already read still fails, and names it", async () => {
    const b = board({
      milestones: [{ title: "Convergence Phase 1", issues: [9001] }],
      issues: [
        { number: 9001, events: [botMove("2026-11-18T10:00:00Z")] },
        { number: 9050, events: [{ __typename: "DemilestonedEvent", createdAt: "2026-11-28T10:00:00Z", actor: actor("hornjason"), milestoneTitle: "Convergence Phase 1" }] },
      ],
      pages: [
        [
          { event: "demilestoned", created_at: "2026-11-28T10:00:00Z", milestone: { title: "Convergence Phase 1" }, issue: { number: 9050 } },
          ...Array.from({ length: 99 }, (_, k) => ({ event: "labeled", created_at: "2026-11-28T09:00:00Z", issue: { number: 8000 + k } })),
        ],
      ],
      limitAfter: 1,
    });
    const out = await main(["--prefix", "Convergence", "--repo", REPO], { source: b.source, identity: ID });
    expect(out.code).toBe(HAND_EDITS_REFUSAL_EXIT);
    expect(out.lines.join("\n")).toContain("#9050 demilestoned Convergence Phase 1");
  });

  test("#3598: any other failure of the event read stays a refusal, not a limit", async () => {
    const b = board({
      milestones: [{ title: "Convergence Phase 1", issues: [9001] }],
      issues: [{ number: 9001, events: [botMove("2026-11-18T10:00:00Z")] }],
    });
    const src = b.source;
    const out = await main(["--prefix", "Convergence", "--repo", REPO], {
      source: r => ({ ...src(r), repoEvents: async () => { throw new Error("HTTP 502 bad gateway"); } }),
      identity: ID,
    });
    expect(out.code).toBe(HAND_EDITS_REFUSAL_EXIT);
    expect(out.lines[0]).toContain("502");
  });

  test("#3423: a feed that ends before the window start is UNMEASURED, not MET", async () => {
    const b = board({
      milestones: [{ title: "Convergence Phase 1", issues: [9001] }],
      issues: [{ number: 9001, events: [botMove("2026-11-18T10:00:00Z")] }],
      pages: [[{ event: "labeled", created_at: "2026-11-18T13:00:00Z", issue: { number: 5 } }]],
    });
    const out = await main(["--prefix", "Convergence", "--repo", REPO], { source: b.source, identity: ID });
    expect(out.lines.join("\n")).toContain("start of the window was never read");
    expect(out.lines.join("\n")).not.toContain("MET");
  });

  test("#4013: a 26 s inversion inside the window is MEASURED, names the in-window move and the largest inversion read", async () => {
    // The shape of board-conformance run 47883846973: 18:04:17Z follows 18:03:51Z.
    const b = board({
      milestones: [{ title: "Convergence Phase 1", issues: [9001] }],
      issues: [
        { number: 9001, events: [botMove("2026-11-18T10:00:00Z")] },
        {
          number: 9050,
          events: [
            { __typename: "DemilestonedEvent", createdAt: "2026-11-18T18:03:00Z", actor: actor("hornjason"), milestoneTitle: "Convergence Phase 1" },
          ],
        },
      ],
      repoEvents: [
        { event: "labeled", created_at: "2026-11-18T18:03:51Z", issue: { number: 1 } },
        { event: "labeled", created_at: "2026-11-18T18:04:17Z", issue: { number: 2 } },
        { event: "demilestoned", created_at: "2026-11-18T18:03:00Z", milestone: { title: "Convergence Phase 1" }, issue: { number: 9050 } },
      ],
    });
    const out = await main(["--prefix", "Convergence", "--repo", REPO], { source: b.source, identity: ID });
    const text = out.lines.join("\n");
    expect(text).not.toContain("not newest-first");
    expect(text).toContain("#9050 demilestoned Convergence Phase 1");
    expect(text).toContain("largest event-time inversion read: 26s");
  });

  test("#4013: a MET reading with an inverted pair names the inversion; a strictly ordered feed names 0s", async () => {
    const run = (times: string[]) =>
      main(["--prefix", "Convergence", "--repo", REPO], {
        source: board({
          milestones: [{ title: "Convergence Phase 1", issues: [9001] }],
          issues: [{ number: 9001, events: [botMove("2026-11-18T10:00:00Z")] }],
          repoEvents: times.map((created_at, k) => ({ event: "labeled", created_at, issue: { number: k + 1 } })),
        }).source,
        identity: ID,
      });
    const inverted = await run(["2026-11-18T13:00:00Z", "2026-11-18T13:00:11Z"]);
    expect(inverted.code).toBe(0);
    expect(inverted.lines[0]).toContain("MET");
    expect(inverted.lines[0]).toContain("largest event-time inversion read: 11s");
    expect((await run(["2026-11-18T13:00:11Z", "2026-11-18T13:00:00Z"])).lines[0]).toContain("largest event-time inversion read: 0s");
  });

  test("#4013: the stop rule uses the same bound: a milestoned event 26 s out of order just past `since` is still read", async () => {
    // Page 1 is full and ends 09:59:45Z, 15 s before `since`; page 2 opens with
    // an in-window move at 10:00:11Z, 26 s newer than the page's oldest event.
    // A stop rule tighter than the refusal bound never reads page 2.
    const filler = Array.from({ length: 99 }, (_, k) => ({ event: "labeled", created_at: "2026-11-18T10:00:00Z", issue: { number: 8000 + k } }));
    const b = board({
      milestones: [{ title: "Convergence Phase 1", issues: [9001] }],
      issues: [
        { number: 9001, events: [botMove("2026-11-18T10:00:00Z")] },
        {
          number: 9050,
          events: [{ __typename: "DemilestonedEvent", createdAt: "2026-11-18T10:00:11Z", actor: actor("hornjason"), milestoneTitle: "Convergence Phase 1" }],
        },
      ],
      pages: [
        [...filler, { event: "labeled", created_at: "2026-11-18T09:59:45Z", issue: { number: 1 } }],
        [
          { event: "demilestoned", created_at: "2026-11-18T10:00:11Z", milestone: { title: "Convergence Phase 1" }, issue: { number: 9050 } },
          { event: "labeled", created_at: "2026-11-17T00:00:00Z", issue: { number: 9051 } },
        ],
      ],
    });
    const out = await main(["--prefix", "Convergence", "--repo", REPO], { source: b.source, identity: ID });
    expect(out.lines.join("\n")).toContain("#9050 demilestoned Convergence Phase 1");
    expect(b.eventPages).toContain(2);
  });

  test("#3423, #4013: times that creep upward still refuse once past the bound, and the edge is the bound accepted, one second more refused", async () => {
    const run = async (times: string[]) => {
      const b = board({
        milestones: [{ title: "Convergence Phase 1", issues: [9001] }],
        issues: [{ number: 9001, events: [botMove("2026-11-18T10:00:00Z")] }],
        repoEvents: times.map((created_at, k) => ({ event: "labeled", created_at, issue: { number: k + 1 } })),
      });
      return main(["--prefix", "Convergence", "--repo", REPO], { source: b.source, identity: ID });
    };
    const climbing = await run(["2026-11-18T10:00:00Z", "2026-11-18T10:01:30Z", "2026-11-18T10:03:00Z"]);
    expect(climbing.code).toBe(HAND_EDITS_REFUSAL_EXIT);
    expect(climbing.lines[0]).toContain("not newest-first");
    const at = (s: number) => new Date(Date.parse("2026-11-18T13:00:00Z") + s * 1000).toISOString();
    const bound = ORDER_TOLERANCE_MS / 1000;
    expect((await run([at(0), at(bound)])).lines[0]).not.toContain("not newest-first");
    expect((await run([at(0), at(bound + 1)])).lines[0]).toContain("not newest-first");
  });

  test("#3423: an inversion of minutes, or an ascending page, still refuses", async () => {
    for (const [a, c] of [
      ["2026-11-18T13:00:00Z", "2026-11-18T13:05:00Z"],
      ["2026-11-18T13:00:00Z", "2026-11-18T14:00:00Z"],
    ]) {
      const b = board({
        milestones: [{ title: "Convergence Phase 1", issues: [9001] }],
        issues: [{ number: 9001, events: [botMove("2026-11-18T10:00:00Z")] }],
        repoEvents: [
          { event: "labeled", created_at: a, issue: { number: 1 } },
          { event: "labeled", created_at: c, issue: { number: 2 } },
        ],
      });
      const out = await main(["--prefix", "Convergence", "--repo", REPO], { source: b.source, identity: ID });
      expect(out.code).toBe(HAND_EDITS_REFUSAL_EXIT);
      expect(out.lines[0]).toContain("not newest-first");
    }
  });

  test("UNMEASURED, by name, for each read that did not happen", async () => {
    const run = (argv: string[], b: ReturnType<typeof board>, account: string | null = BOT, since: string | null = ID.since) =>
      main(argv, { source: b.source, identity: { account, since } });
    const ok = board({ milestones: [{ title: "Convergence Phase 1", issues: [9001] }], issues: [{ number: 9001, events: [botMove("t")] }] });

    const cases: [string, Promise<{ code: number; lines: string[] }>, string][] = [
      ["no flags", run([], ok), "--prefix and --repo are both required"],
      ["no account", run(["--prefix", "Convergence", "--repo", REPO], ok, null), "board.pipelineAccount"],
      ["no start", run(["--prefix", "Convergence", "--repo", REPO], ok, BOT, null), "board.pipelineSince"],
      [
        "no scope",
        run(["--prefix", "Convergence", "--repo", REPO], board({ milestones: [], issues: [], fail: "INSUFFICIENT_SCOPES read:project" })),
        "INSUFFICIENT_SCOPES read:project",
      ],
      ["no family", run(["--prefix", "Convergence", "--repo", REPO], board({ milestones: [{ title: "Engine Phase 1", issues: [1] }], issues: [] })), "no milestone belongs to the Convergence family"],
      [
        "window shut",
        run(
          ["--prefix", "Convergence", "--repo", REPO],
          board({ milestones: [{ title: "Convergence Phase 1", issues: [9001] }], issues: [{ number: 9001, events: [labeled("t", actor("hornjason"))] }] }),
        ),
        "no board write signed by rungate-bot",
      ],
      [
        "issue unreadable",
        run(["--prefix", "Convergence", "--repo", REPO], board({ milestones: [{ title: "Convergence Phase 1", issues: [9009] }], issues: [] })),
        "#9009 could not be read",
      ],
    ];
    for (const [name, p, says] of cases) {
      const out = await p;
      expect(out.code, name).toBe(HAND_EDITS_REFUSAL_EXIT);
      expect(out.lines[0], name).toContain("UNMEASURED");
      expect(out.lines[0], name).toContain(says);
    }
  });

  test("the refusal exit is one constant, written once, and non-zero", () => {
    const src = readFileSync(join(ROOT, "scripts", "hand-edits.ts"), "utf-8");
    expect(HAND_EDITS_REFUSAL_EXIT).not.toBe(0);
    expect(src.match(/HAND_EDITS_REFUSAL_EXIT = /g)).toHaveLength(1);
    expect(src.match(/HAND_EDITS_LIMIT_EXIT = /g)).toHaveLength(1);
    expect(HAND_EDITS_LIMIT_EXIT).not.toBe(HAND_EDITS_REFUSAL_EXIT);
    expect(HAND_EDITS_LIMIT_EXIT).not.toBe(0);
    expect(src).not.toMatch(/process\.exit\(\s*1\s*\)/);
  });
});

describe("#4605 / SC-2625: a family milestone holding more than one page of issues is read to its end", () => {
  const FAMILY = ["--prefix", "Convergence", "--repo", REPO];
  const none = (numbers: number[]): FakeIssue[] => numbers.map(number => ({ number, events: [] }));

  test("206 issues on three pages: all 206 timelines are read, and a hand edit on page 3 is named", async () => {
    const numbers = Array.from({ length: 206 }, (_, k) => 9001 + k);
    const issues = none(numbers);
    issues[0] = { number: 9001, events: [botMove("2026-11-18T10:00:00Z")] };
    issues[205] = { number: 9206, events: [labeled("2026-11-18T12:00:00Z", actor("hornjason"))] };
    const b = board({ milestones: [{ title: "Convergence Phase 1", issues: numbers }], issues, issuePage: 100 });
    const out = await main(FAMILY, { source: b.source, identity: ID });
    expect(out.code, out.lines.join("\n")).toBe(HAND_EDITS_REFUSAL_EXIT);
    expect(out.lines[0]).toContain("SHORT — 1 hand edit(s)");
    expect(out.lines[1]).toBe("  #9206 labeled engine — by hornjason at 2026-11-18T12:00:00Z");
    // The two later pages are asked for after the cursors the pages gave.
    expect(b.issuePages).toEqual(["1@100", "1@200"]);
    expect([...b.asked].sort((a, c) => a - c)).toEqual(numbers);
  });

  test("two family milestones at a page size of 2, one holding 5 issues: MET on 6 issues, each read once", async () => {
    const first = [9001, 9002, 9003, 9004, 9005];
    const b = board({
      milestones: [
        { title: "Convergence Phase 1", issues: first },
        { title: "Convergence Phase 2", issues: [9006] },
        { title: "Engine Phase 1 — not this family", issues: [9050, 9051, 9052] },
      ],
      issues: [{ number: 9001, events: [botMove("2026-11-18T10:00:00Z")] }, ...none([...first.slice(1), 9006])],
      issuePage: 2,
    });
    const out = await main(FAMILY, { source: b.source, identity: ID });
    expect(out.code, out.lines.join("\n")).toBe(0);
    expect(out.lines[0]).toContain("on 6 issues in the Convergence family");
    expect(b.issuePages).toEqual(["1@2", "1@4"]);
    expect([...b.asked].sort((a, c) => a - c)).toEqual([9001, 9002, 9003, 9004, 9005, 9006]);
  });

  const refused: [string, (after: string | null, milestone: number) => unknown, string][] = [
    ["a later page that answers no milestone", () => ({ repository: { milestone: null } }), "was not in the answer"],
    ["a later page that answers no issue list", () => ({ repository: { milestone: {} } }), "carried no issue list on a later page"],
    ["a later page with no pageInfo", () => ({ repository: { milestone: { issues: { nodes: [{ number: 9003 }] } } } }), "no pageInfo"],
    [
      "a later page that says there is more and gives no cursor",
      () => ({ repository: { milestone: { issues: { pageInfo: { hasNextPage: true, endCursor: null }, nodes: [{ number: 9003 }] } } } }),
      "no usable endCursor",
    ],
  ];
  for (const [name, laterPage, reason] of refused) {
    test(`${name} is UNMEASURED with the refusal exit, names the milestone, and reads no issue`, async () => {
      const b = board({
        milestones: [{ title: "Convergence Phase 1", issues: [9001, 9002, 9003] }],
        issues: none([9001, 9002, 9003]),
        issuePage: 2,
        laterPage,
      });
      const out = await main(FAMILY, { source: b.source, identity: ID });
      expect(out.code).toBe(HAND_EDITS_REFUSAL_EXIT);
      expect(out.lines[0]).toContain("UNMEASURED");
      expect(out.lines[0]).toContain("Convergence Phase 1");
      expect(out.lines[0]).toContain(reason);
      expect(b.issuePages).toHaveLength(1);
      expect(b.asked).toEqual([]);
    });
  }

  test("a full page on a milestone node with no number is UNMEASURED, and reads no issue", async () => {
    const b = board({
      milestones: [{ title: "Convergence Phase 1", issues: [9001, 9002, 9003] }],
      issues: none([9001, 9002, 9003]),
      issuePage: 2,
    });
    const real = b.source(REPO);
    const source = (): HandEditsSource => ({
      repoEvents: page => real.repoEvents(page),
      graphql: async (q, v) => {
        const r = (await real.graphql(q, v)) as { repository?: { milestones?: { nodes?: Record<string, unknown>[] } } };
        for (const m of r.repository?.milestones?.nodes ?? []) delete m.number;
        return r;
      },
    });
    const out = await main(FAMILY, { source, identity: ID });
    expect(out.code).toBe(HAND_EDITS_REFUSAL_EXIT);
    expect(out.lines[0]).toContain("UNMEASURED");
    expect(out.lines[0]).toContain("Convergence Phase 1");
    expect(b.issuePages).toEqual([]);
    expect(b.asked).toEqual([]);
  });
});

describe("#1722: the pipeline account comes from config, and absent is null", () => {
  test("set, trimmed; absent or blank is null", () => {
    const dir = (cfg: unknown) => {
      const d = mkdtempSync(join(tmpdir(), "rg-1722-config-"));
      scratch.push(d);
      mkdirSync(join(d, ".claude", "rungate"), { recursive: true });
      writeFileSync(join(d, ".claude", "rungate", "config.json"), JSON.stringify(cfg));
      return d;
    };
    expect(readPipelineAccount(dir({ board: { pipelineAccount: " rungate-bot " } }))).toBe("rungate-bot");
    expect(readPipelineAccount(dir({ board: {} }))).toBeNull();
    expect(readPipelineAccount(dir({ board: { pipelineAccount: "  " } }))).toBeNull();
    expect(readPipelineAccount(ROOT)).toBe("rungate-bot");
  });
});

describe("#4035: board.pipelineSince sits after the last named hand edit", () => {
  test("this repo's pipelineSince is the ruled value, in Z form (#1722 D15 A ruling, moved 2026-12-21 for #5097)", () => {
    expect(readPipelineSince(ROOT)).toBe("2026-12-21T08:56:04Z");
  });
});
