import { describe, expect, test } from "bun:test";
import { applyEdge, parseEdgeComment, type EdgeDeps, type EdgeIssue } from "../lib/board-edge";
import { parseHoldRunMarker } from "../lib/hand-edits";
import { EXIT_REFUSED, liveEdgeDeps, main } from "../scripts/board-hold";

/**
 * #4228: a `Blocked-by: #N <reason>` comment from the owner or the pipeline
 * account adds the edge through a run that leaves a marker, so recording a
 * dependency is not a hand edit (SC-2625). Written before the code.
 */

const OWNER = "hornjason";
const BOT = "rungate-bot";

describe("#4228: what a comment declares", () => {
  test("`Blocked-by: #N` and `Unblocked-by: #N` at the start declare; anything else does not", () => {
    expect(parseEdgeComment("Blocked-by: #4144 waits on the marker")).toEqual({ kind: "add", target: 4144, reason: "waits on the marker" });
    expect(parseEdgeComment("Unblocked-by: #4144 shipped")).toEqual({ kind: "remove", target: 4144, reason: "shipped" });
    expect(parseEdgeComment("Blocked-by:#7\nsecond line")).toEqual({ kind: "add", target: 7, reason: "second line" });
    // A declaration naming no issue is still one, so it is refused by name.
    expect(parseEdgeComment("Blocked-by: the marker")).toEqual({ kind: "add", target: null, reason: "the marker" });
    expect(parseEdgeComment("Blocked-by: #12abc")?.target).toBeNull();
    expect(parseEdgeComment("Blocked-by: #0 zero")?.target).toBeNull();
    for (const body of ["  Blocked-by: #1 x", "blocked-by: #1 x", "It is Blocked-by: #1", "Blocked by #1", "Hold: x", "", null, 3]) {
      expect(parseEdgeComment(body), String(body)).toBeNull();
    }
  });
});

function fakeDeps(issues: Record<number, EdgeIssue | null>, fault?: string) {
  const calls: string[] = [];
  const deps: EdgeDeps = {
    read: async n => {
      calls.push(`read #${n}`);
      if (fault) throw new Error(fault);
      return issues[n] ?? null;
    },
    add: async (a, b) => void calls.push(`add ${a} <- ${b}`),
    remove: async (a, b) => void calls.push(`remove ${a} <- ${b}`),
  };
  return { deps, calls };
}
const ISSUES = { 3555: { id: "I_3555", blockedBy: [] as number[] }, 4144: { id: "I_4144", blockedBy: [] as number[] } };
const input = (body: string, author = OWNER) => ({ issue: 3555, body, author, owner: OWNER, pipelineAccount: BOT });

describe("#4228: applying an edge", () => {
  test("the owner's `Blocked-by:` adds the edge and names the event on each issue's timeline", async () => {
    const { deps, calls } = fakeDeps(ISSUES);
    const out = await applyEdge(input("Blocked-by: #4144 needs the marker"), deps);
    expect(out.status === "applied" && out.writes).toEqual([
      { issue: 3555, wrote: "blocked-by added #4144" },
      { issue: 4144, wrote: "blocking added #3555" },
    ]);
    expect(calls).toEqual(["read #3555", "read #4144", "add I_3555 <- I_4144"]);
  });

  test("the pipeline account may declare one; `Unblocked-by:` removes an edge that exists", async () => {
    const { deps, calls } = fakeDeps({ ...ISSUES, 3555: { id: "I_3555", blockedBy: [4144] } });
    const out = await applyEdge(input("Unblocked-by: #4144 merged", BOT), deps);
    expect(out.status === "applied" && out.writes.map(w => w.wrote)).toEqual(["blocked-by removed #4144", "blocking removed #3555"]);
    expect(calls).toContain("remove I_3555 <- I_4144");
  });

  test("an edge already there, or one to remove that is not, writes nothing and claims nothing", async () => {
    const has = fakeDeps({ ...ISSUES, 3555: { id: "I_3555", blockedBy: [4144] } });
    const a = await applyEdge(input("Blocked-by: #4144 again"), has.deps);
    expect(a.status === "applied" && a.writes).toEqual([]);
    expect(has.calls.some(c => c.startsWith("add"))).toBe(false);
    const none = fakeDeps(ISSUES);
    const r = await applyEdge(input("Unblocked-by: #4144 x"), none.deps);
    expect(r.status === "applied" && r.writes).toEqual([]);
    expect(none.calls.some(c => c.startsWith("remove"))).toBe(false);
  });

  test("a comment from anybody else is ignored, with nothing read or written", async () => {
    const { deps, calls } = fakeDeps(ISSUES);
    const out = await applyEdge(input("Blocked-by: #4144 sneaky", "stranger"), deps);
    expect(out.status).toBe("ignored");
    expect(out.status === "ignored" && out.why).toContain("stranger");
    expect(calls).toEqual([]);
  });

  test("a missing issue, no number, a self-edge, no reason and an unreadable issue each write nothing and say why", async () => {
    const cases: [string, RegExp, EdgeDeps][] = [
      ["Blocked-by: #9999 x", /#9999 does not exist/, fakeDeps(ISSUES).deps],
      ["Blocked-by: nothing", /names no issue/, fakeDeps(ISSUES).deps],
      ["Blocked-by: #3555 self", /cannot be blocked by itself/, fakeDeps(ISSUES).deps],
      ["Blocked-by: #4144", /names no reason/, fakeDeps(ISSUES).deps],
      ["Unblocked-by: #4144", /Unblocked-by: #4144.*names no reason/, fakeDeps(ISSUES).deps],
      ["Blocked-by: #4144 x", /could not be read.*boom/, fakeDeps(ISSUES, "boom").deps],
    ];
    for (const [body, why, deps] of cases) {
      const out = await applyEdge(input(body), deps);
      expect(out.status, body).toBe("refused");
      expect(out.status === "refused" && out.why, body).toMatch(why);
    }
  });

  test("a write that throws is refused as UNKNOWN, not applied", async () => {
    const { deps } = fakeDeps(ISSUES);
    deps.add = async () => {
      throw new Error("HTTP 502");
    };
    const out = await applyEdge(input("Blocked-by: #4144 x"), deps);
    expect(out.status === "refused" && out.why).toContain("UNKNOWN");
  });
});

describe("#4228: the run leaves a marker on each issue, and is red when it cannot", () => {
  const env = (body: string, author = OWNER) => ({
    REPO: "hornjason/rungate",
    ISSUE: "3555",
    COMMENT_AUTHOR: author,
    COMMENT_BODY: body,
    RUN_ID: "555",
    MARKER_TOKEN: "t",
  });
  const run = async (e: Record<string, string>, poster?: (r: string, i: number, b: string) => Promise<void>) => {
    const { deps } = fakeDeps(ISSUES);
    return main(e, "/nonexistent-root-4228", { edgeDeps: deps, poster });
  };

  test("a successful add posts one marker per issue, each listing that issue's event", async () => {
    const posted: [number, string][] = [];
    const code = await run(env("Blocked-by: #4144 needs the marker"), async (_r, i, b) => void posted.push([i, b]));
    expect(code).toBe(0);
    expect(posted.map(([i, b]) => [i, parseHoldRunMarker(b)])).toEqual([
      [3555, { run: "555", wrote: ["blocked-by added #4144"] }],
      [4144, { run: "555", wrote: ["blocking added #3555"] }],
    ]);
  });

  test("a third account writes nothing and posts no marker", async () => {
    const posted: number[] = [];
    expect(await run(env("Blocked-by: #4144 x", "stranger"), async (_r, i) => void posted.push(i))).toBe(0);
    expect(posted).toEqual([]);
  });

  test("a marker that cannot be posted, or a missing RUN_ID, is red", async () => {
    const failing = async () => {
      throw new Error("HTTP 403");
    };
    // Text only the edge path prints, so a fall-through into the hold path (which refuses on its own
    // missing board id with the same exit code) cannot satisfy these.
    const errors: string[] = [];
    const real = console.error;
    console.error = (...a: unknown[]) => void errors.push(a.join(" "));
    try {
      expect(await run(env("Blocked-by: #4144 x"), failing)).toBe(EXIT_REFUSED);
      expect(await run({ ...env("Blocked-by: #4144 x"), RUN_ID: "" }, async () => {})).toBe(EXIT_REFUSED);
    } finally {
      console.error = real;
    }
    expect(errors[0]).toContain("Board edge");
    expect(errors[0]).toContain("marker comment on #3555 was not posted");
    expect(errors[1]).toContain("is not a run number");
  });

  test("a refused edge (no such issue) is red and posts nothing", async () => {
    const posted: number[] = [];
    const errors: string[] = [];
    const real = console.error;
    console.error = (...a: unknown[]) => void errors.push(a.join(" "));
    try {
      expect(await run(env("Blocked-by: #9999 x"), async (_r, i) => void posted.push(i))).toBe(EXIT_REFUSED);
    } finally {
      console.error = real;
    }
    expect(errors[0]).toContain("#9999 does not exist");
    expect(posted).toEqual([]);
  });
});

describe("#4228: the live reader maps GitHub's NOT_FOUND to a missing issue", () => {
  test("a NOT_FOUND error reads as null; any other error propagates", async () => {
    const notFound = liveEdgeDeps("hornjason/rungate", async () => {
      throw new Error("Could not resolve to an Issue with the number of 9999.");
    });
    expect(await notFound.read(9999)).toBeNull();
    const boom = liveEdgeDeps("hornjason/rungate", async () => {
      throw new Error("HTTP 502");
    });
    await expect(boom.read(1)).rejects.toThrow("HTTP 502");
    const ok = liveEdgeDeps("hornjason/rungate", async () => ({
      repository: { issue: { id: "I_1", blockedBy: { pageInfo: { hasNextPage: false }, nodes: [{ number: 5 }] } } },
    }));
    expect(await ok.read(1)).toEqual({ id: "I_1", blockedBy: [5] });
  });
});
