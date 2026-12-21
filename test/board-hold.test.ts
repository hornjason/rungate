import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  HOLD_COLUMN,
  HOLD_LABEL,
  applyHold,
  holdAuthorised,
  parseHoldComment,
  type HoldDeps,
  type HoldTarget,
} from "../lib/board-hold";
import { excuseHoldRunWrites, handEditVerdict, holdRunMarker, parseHoldRunMarker } from "../lib/hand-edits";
import { EXIT_REFUSED, liveDeps, main, report } from "../scripts/board-hold";
import { useNoGhLogin } from "./helpers/no-gh-login";

useNoGhLogin();

/**
 * #3789: a `Hold:` comment makes the pipeline label a payload issue and move
 * its card to Backlog, and the hand-edit reading does not count either write
 * as a hand edit. Written before the code; each case names what it breaks.
 */

const OWNER = "hornjason";
const BOT = "rungate-bot";
const LABELS = ["board-reading", HOLD_LABEL];
const SINCE = "2026-12-01T00:00:00Z";
const ID = { account: BOT, since: SINCE };

describe("#3789: what a comment declares", () => {
  test("`Hold:` and `Unhold:` at the start declare; anything else does not", () => {
    expect(parseHoldComment("Hold: waiting on Jason")).toEqual({ kind: "hold", reason: "waiting on Jason" });
    expect(parseHoldComment("Hold:data not landed\nsecond line")).toEqual({ kind: "hold", reason: "data not landed\nsecond line" });
    // The workflow's `startsWith` filter starts no run for a leading space or newline,
    // so the parser must not read one as a declaration either.
    expect(parseHoldComment("  Hold: indented")).toBeNull();
    expect(parseHoldComment("\nHold: after a newline")).toBeNull();
    expect(parseHoldComment("Unhold: Jason answered")).toEqual({ kind: "unhold", reason: "Jason answered" });
    expect(parseHoldComment("Unhold:")).toEqual({ kind: "unhold", reason: "" });
    expect(parseHoldComment("Hold:")).toEqual({ kind: "hold", reason: "" });
    for (const body of ["hold: lower case", "Please Hold: this", "Holding: x", "Held: x", "", "Hold this", null, 7]) {
      expect(parseHoldComment(body), String(body)).toBeNull();
    }
  });

  test("only the owner and the pipeline account may declare, compared without case", () => {
    expect(holdAuthorised("HornJason", OWNER, BOT)).toBe(true);
    expect(holdAuthorised("Rungate-Bot", OWNER, BOT)).toBe(true);
    expect(holdAuthorised("rungate-bot2", OWNER, BOT)).toBe(false);
    expect(holdAuthorised("stranger", OWNER, BOT)).toBe(false);
    expect(holdAuthorised("", OWNER, BOT)).toBe(false);
    // An unconfigured pipeline account authorises nobody by that name.
    expect(holdAuthorised("rungate-bot", OWNER, null)).toBe(false);
    expect(holdAuthorised("anyone", "", null)).toBe(false);
  });
});

function fakeDeps(target: Partial<HoldTarget> = {}, moveRefusal: string | null = null) {
  const calls: string[] = [];
  const t: HoldTarget = { issueId: "I_1", labelId: "L_1", labeled: false, itemId: "PVTI_1", closed: false, ...target };
  const deps: HoldDeps = {
    read: async n => {
      calls.push(`read #${n}`);
      return t;
    },
    setLabel: async (_t, on) => {
      calls.push(on ? "label on" : "label off");
    },
    clear: async (_t, extra) => {
      calls.push(`clear ${extra.name}`);
    },
    move: async (item, column) => {
      calls.push(`move ${item} -> ${column}`);
      return moveRefusal;
    },
  };
  return { deps, calls };
}

const input = (body: string, author = OWNER, over: Record<string, unknown> = {}) => ({
  issue: 3125,
  body,
  author,
  owner: OWNER,
  pipelineAccount: BOT,
  holdLabels: LABELS,
  ...over,
});

describe("#3789: applying a hold", () => {
  test("`Hold: <reason>` from the owner labels the issue and moves its card to Backlog, in that order", async () => {
    const { deps, calls } = fakeDeps();
    const out = await applyHold(input("Hold: waiting on Jason"), deps);
    expect(out.status).toBe("applied");
    expect(calls).toEqual(["read #3125", "label on", `move PVTI_1 -> ${HOLD_COLUMN}`]);
    expect(HOLD_COLUMN).toBe("Backlog");
  });

  test("a hold on an issue that already carries the label still moves the card, without a second label write", async () => {
    const { deps, calls } = fakeDeps({ labeled: true });
    expect((await applyHold(input("Hold: again", BOT), deps)).status).toBe("applied");
    expect(calls).toEqual(["read #3125", `move PVTI_1 -> Backlog`]);
  });

  test("a card already in Backlog is moved but the run does not claim a Status write (#3794)", async () => {
    const { deps } = fakeDeps({ labeled: true, column: HOLD_COLUMN });
    const out = await applyHold(input("Hold: again", BOT), deps);
    expect(out.status === "applied" && out.wrote).toEqual([]);
    const elsewhere = await applyHold(input("Hold: x", BOT), fakeDeps({ labeled: true, column: "Ready" }).deps);
    expect(elsewhere.status === "applied" && elsewhere.wrote).toEqual([`project status ${HOLD_COLUMN}`]);
  });

  test("`Unhold:` removes the label and does not move the card", async () => {
    const { deps, calls } = fakeDeps({ labeled: true });
    const out = await applyHold(input("Unhold: Jason answered"), deps);
    expect(out.status).toBe("applied");
    expect(calls).toEqual(["read #3125", "label off"]);
  });

  test("`Unhold:` on an unlabelled issue writes nothing", async () => {
    const { deps, calls } = fakeDeps({ labeled: false });
    expect((await applyHold(input("Unhold: x"), deps)).status).toBe("applied");
    expect(calls).toEqual(["read #3125"]);
  });

  test("a comment from anybody else is ignored, with nothing read or written", async () => {
    const { deps, calls } = fakeDeps();
    const out = await applyHold(input("Hold: keep it off the board", "stranger"), deps);
    expect(out.status).toBe("ignored");
    expect(out.status === "ignored" && out.why).toContain("stranger");
    expect(calls).toEqual([]);
  });

  test("a comment that declares nothing is ignored", async () => {
    const { deps, calls } = fakeDeps();
    expect((await applyHold(input("looks good"), deps)).status).toBe("ignored");
    expect(calls).toEqual([]);
  });

  test("`Hold:` with no reason is refused by name, with nothing written", async () => {
    const { deps, calls } = fakeDeps();
    const out = await applyHold(input("Hold:   "), deps);
    expect(out.status).toBe("refused");
    expect(out.status === "refused" && out.why).toContain("no reason");
    expect(calls).toEqual([]);
  });

  test("a config that does not hold the label is refused: the label would hold nothing", async () => {
    const { deps, calls } = fakeDeps();
    const out = await applyHold(input("Hold: x", OWNER, { holdLabels: ["board-reading"] }), deps);
    expect(out.status).toBe("refused");
    expect(out.status === "refused" && out.why).toContain("board.holdLabels");
    expect(calls).toEqual([]);
  });

  test("a Hold: on a closed issue is refused and writes nothing", async () => {
    const f = fakeDeps({ closed: true });
    const r = await applyHold(input("Hold: parked"), f.deps);
    expect(r.status === "refused" && r.why).toContain("is closed");
    expect(f.calls).toEqual(["read #3125"]);
  });

  test("a missing label, a missing card and a refused move are each refused, naming which", async () => {
    const noLabel = await applyHold(input("Hold: x"), fakeDeps({ labelId: null }).deps);
    expect(noLabel.status === "refused" && noLabel.why).toContain(`no "${HOLD_LABEL}" label`);
    const noCard = await applyHold(input("Hold: x"), fakeDeps({ itemId: null }).deps);
    expect(noCard.status === "refused" && noCard.why).toContain("no card");
    const stuck = await applyHold(input("Hold: x"), fakeDeps({}, "INDEX_LAGGING: the search index disagrees").deps);
    expect(stuck.status === "refused" && stuck.why).toContain("INDEX_LAGGING");
  });

  test("a read or write that throws is a refusal, never an applied hold", async () => {
    const { deps } = fakeDeps();
    const read = await applyHold(input("Hold: x"), { ...deps, read: async () => { throw new Error("502"); } });
    expect(read.status === "refused" && read.why).toContain("502");
    const write = await applyHold(input("Hold: x"), { ...deps, setLabel: async () => { throw new Error("403"); } });
    expect(write.status === "refused" && write.why).toContain("UNKNOWN");
  });

  test("a refusal exits non-zero and an applied or ignored comment exits zero", () => {
    expect(EXIT_REFUSED).not.toBe(0);
    expect(report({ status: "refused", why: "x" }).code).toBe(EXIT_REFUSED);
    expect(report({ status: "applied", message: "x", wrote: [] }).code).toBe(0);
    expect(report({ status: "ignored", why: "x" }).code).toBe(0);
    expect(report({ status: "refused", why: "x" }).lines[0]).toContain("::error");
  });
});

describe("#5116: `Unhold:` also takes off the other hold labels a hold placed", () => {
  const extra = (name: string, placedBy: string | null) => ({ name, labelId: `L_${name}`, placedBy });
  const LABELS3 = ["board-reading", HOLD_LABEL, "needs-run"];

  test("a board-reading label the pipeline account placed is removed, and the marker lists it", async () => {
    const { deps, calls } = fakeDeps({ labeled: false, extras: [extra("board-reading", BOT)] });
    const out = await applyHold(input("Unhold: released", OWNER, { holdLabels: LABELS3 }), deps);
    expect(out.status === "applied" && out.wrote).toEqual(["unlabeled board-reading"]);
    expect(calls).toEqual(["read #3125", "clear board-reading"]);
  });

  test("helm-hold and board-reading are both removed, helm-hold first, each listed", async () => {
    const { deps, calls } = fakeDeps({ labeled: true, extras: [extra("board-reading", OWNER)] });
    const out = await applyHold(input("Unhold: released", BOT, { holdLabels: LABELS3 }), deps);
    expect(out.status === "applied" && out.wrote).toEqual(["unlabeled helm-hold", "unlabeled board-reading"]);
    expect(calls).toEqual(["read #3125", "label off", "clear board-reading"]);
  });

  test("needs-run stays: it has its own route, even when the pipeline placed it", async () => {
    const { deps, calls } = fakeDeps({ labeled: true, extras: [extra("needs-run", BOT)] });
    const out = await applyHold(input("Unhold: released", OWNER, { holdLabels: LABELS3 }), deps);
    expect(out.status === "applied" && out.wrote).toEqual(["unlabeled helm-hold"]);
    expect(calls).toEqual(["read #3125", "label off"]);
  });

  test("a label another account wrote, or one whose writer is unknown, stays", async () => {
    const { deps, calls } = fakeDeps({ labeled: false, extras: [extra("board-reading", "stranger")] });
    const out = await applyHold(input("Unhold: released", OWNER, { holdLabels: LABELS3 }), deps);
    expect(out.status === "applied" && out.wrote).toEqual([]);
    expect(calls).toEqual(["read #3125"]);
    const unknown = fakeDeps({ labeled: false, extras: [extra("board-reading", null)] });
    await applyHold(input("Unhold: released", OWNER, { holdLabels: LABELS3 }), unknown.deps);
    expect(unknown.calls).toEqual(["read #3125"]);
  });

  test("a label that is not in board.holdLabels is never removed", async () => {
    const { deps, calls } = fakeDeps({ labeled: true, extras: [extra("board-reading", BOT)] });
    const out = await applyHold(input("Unhold: released", OWNER, { holdLabels: [HOLD_LABEL] }), deps);
    expect(out.status === "applied" && out.wrote).toEqual(["unlabeled helm-hold"]);
    expect(calls).toEqual(["read #3125", "label off"]);
  });

  test("only board.holdLabels[0] goes with helm-hold: an owner-placed ready-for-human and needs-info stay (aCC list)", async () => {
    const ACC = [HOLD_LABEL, "ready-for-human", "needs-info"];
    const { deps, calls } = fakeDeps({
      labeled: true,
      extras: [extra("ready-for-human", OWNER), extra("needs-info", OWNER)],
    });
    const out = await applyHold(input("Unhold: released", BOT, { holdLabels: ACC }), deps);
    expect(out.status === "applied" && out.wrote).toEqual(["unlabeled helm-hold"]);
    expect(calls).toEqual(["read #3125", "label off"]);
    // Where [0] is another label, a later owner-placed entry still stays.
    const rg = fakeDeps({ labeled: true, extras: [extra("board-reading", BOT), extra("ready-for-human", OWNER)] });
    const out2 = await applyHold(input("Unhold: released", BOT, { holdLabels: ["board-reading", HOLD_LABEL, "ready-for-human"] }), rg.deps);
    expect(out2.status === "applied" && out2.wrote).toEqual(["unlabeled helm-hold", "unlabeled board-reading"]);
    expect(rg.calls).toEqual(["read #3125", "label off", "clear board-reading"]);
  });

  test("a hold never touches the other labels", async () => {
    const { deps, calls } = fakeDeps({ extras: [extra("board-reading", BOT)] });
    await applyHold(input("Hold: waiting"), deps);
    expect(calls).toEqual(["read #3125", "label on", `move PVTI_1 -> ${HOLD_COLUMN}`]);
  });

  test("a removal that faults after helm-hold came off still names the write it made", async () => {
    const { deps } = fakeDeps({ labeled: true, extras: [extra("board-reading", BOT)] });
    deps.clear = async () => {
      throw new Error("HTTP 502");
    };
    const out = await applyHold(input("Unhold: x", OWNER, { holdLabels: LABELS3 }), deps);
    expect(out.status).toBe("refused");
    expect(out.status === "refused" && out.wrote).toEqual(["unlabeled helm-hold"]);
  });

  test("the hand-edit reading counts the run's removal as excused, and the same removal with no marker as a hand edit", async () => {
    const { deps } = fakeDeps({ labeled: false, extras: [extra("board-reading", BOT)] });
    const out = await applyHold(input("Unhold: released", OWNER, { holdLabels: LABELS3 }), deps);
    const wrote = out.status === "applied" ? out.wrote : [];
    expect(wrote).toEqual(["unlabeled board-reading"]);
    const marker = parseHoldRunMarker(holdRunMarker("900", wrote))!;
    const at = "2026-12-21T10:00:00Z";
    const removal = { issue: 4037, kind: "unlabeled", detail: "board-reading", actor: BOT, actorType: "User", at: "2026-12-21T09:59:30Z" };
    const placed = { issue: 4037, kind: "project status", detail: "Backlog", actor: BOT, actorType: "User", at: "2026-12-21T09:00:00Z", holdRun: "800" };
    const excused = excuseHoldRunWrites([placed, removal], [{ issue: 4037, ...marker, at }]);
    expect(excused.find(w => w.kind === "unlabeled")!.holdRun).toBe("900");
    expect(handEditVerdict(excused, ID, null).status).toBe("met");
    const bare = handEditVerdict([placed, removal], ID, null);
    expect(bare.status).toBe("short");
    expect(bare.status === "short" && bare.edits.join("\n")).toContain("unlabeled board-reading");
  });
});

describe("#3789: the workflow", () => {
  const yml = readFileSync(join(import.meta.dir, "..", ".github", "workflows", "board-hold.yml"), "utf-8");

  test("runs on a created comment, skips pull requests, and runs the script", () => {
    expect(yml).toMatch(/issue_comment:\s*\n\s*types: \[created\]/);
    expect(yml).toContain("!github.event.issue.pull_request");
    expect(yml).toContain("bun scripts/board-hold.ts");
  });

  test("the comment body reaches the script through the environment, never a run line", () => {
    expect(yml.indexOf("run: |")).toBeGreaterThan(-1);
    // Every `run:` block, not just the first: none may interpolate an expression.
    const runs = yml.split(/^\s*run: \|\n/m).slice(1).map(s => s.split(/^\s{0,6}- /m)[0]!);
    expect(runs.length).toBeGreaterThan(0);
    for (const r of runs) expect(r).not.toContain("${{");
    expect(yml).toContain("COMMENT_BODY: ${{ github.event.comment.body }}");
  });

  test("it writes with the pipeline's project token, not the built-in one", () => {
    expect(yml).toContain("GH_TOKEN: ${{ secrets.RUNGATE_PROJECT_TOKEN }}");
  });

  test("a newline in a reason cannot start a workflow command in the run log", async () => {
    const f = fakeDeps({ labelId: "L", itemId: "I" });
    const out = await applyHold(input("Hold: x\n::stop-commands::tok"), f.deps);
    expect(out.status === "applied" && out.message).not.toMatch(/[\r\n]/);
  });

  test("the concurrency group is per issue, so one issue's runs cannot drop another issue's pending run", () => {
    expect(yml).toMatch(/group: board-hold-\$\{\{ github\.event\.issue\.number \}\}/);
    expect(yml).toContain("cancel-in-progress: false");
  });

  test("the `if:` filter and the parser agree on what begins a hold comment", () => {
    const m = /startsWith\(github\.event\.comment\.body, '([^']+)'\) \|\| startsWith\(github\.event\.comment\.body, '([^']+)'\)/.exec(yml);
    expect(m?.slice(1)).toEqual(["Hold:", "Unhold:"]);
    for (const w of [" Hold: x", "\nUnhold: x"]) expect(parseHoldComment(w)).toBeNull();
  });
});

describe("#3789: the live deps, against a fake graphql", () => {
  const PROJECT = "PVT_board";
  function fake(issue: Record<string, unknown> | null, label: { id: string } | null = { id: "LA_1" }) {
    const calls: { q: string; v: Record<string, unknown> }[] = [];
    const graphql = async (q: string, v: Record<string, unknown>) => {
      calls.push({ q, v });
      return { repository: { label, issue } };
    };
    return { calls, deps: liveDeps("acme/widgets", PROJECT, graphql) };
  }
  const issueNode = (over: Record<string, unknown> = {}) => ({
    id: "I_1",
    state: "OPEN",
    labels: { pageInfo: { hasNextPage: false }, nodes: [{ name: "Engine" }] },
    projectItems: {
      pageInfo: { hasNextPage: false },
      nodes: [
        { id: "PVTI_other", project: { id: "PVT_other" } },
        { id: "PVTI_mine", project: { id: PROJECT } },
      ],
    },
    ...over,
  });

  test("read asks for the label, the issue's labels and its cards, and picks the card on the configured project", async () => {
    const f = fake(issueNode());
    const t = await f.deps.read(3125, HOLD_LABEL);
    expect(t).toEqual({ issueId: "I_1", labelId: "LA_1", labeled: false, itemId: "PVTI_mine", column: null, closed: false, extras: [] });
    expect(f.calls[0]!.v).toEqual({ owner: "acme", name: "widgets", number: 3125, label: HOLD_LABEL });
    for (const part of ["label(name:$label)", "labels(first:100)", "projectItems(first:50)", "project{ id }"]) {
      expect(f.calls[0]!.q).toContain(part);
    }
  });

  test("read sees an existing label without case, a missing label, and a card on no configured project", async () => {
    const labelled = fake(issueNode({ labels: { pageInfo: { hasNextPage: false }, nodes: [{ name: "Helm-Hold" }] } }));
    expect((await labelled.deps.read(1, HOLD_LABEL)).labeled).toBe(true);
    const none = fake(issueNode({ projectItems: { pageInfo: { hasNextPage: false }, nodes: [{ id: "x", project: { id: "PVT_other" } }] } }), null);
    const t = await none.deps.read(1, HOLD_LABEL);
    expect(t.itemId).toBeNull();
    expect(t.labelId).toBeNull();
  });

  test("read refuses a missing issue and a truncated page rather than reading it as 'not labelled'", async () => {
    await expect(fake(null).deps.read(1, HOLD_LABEL)).rejects.toThrow(/was not found/);
    const long = fake(issueNode({ labels: { pageInfo: { hasNextPage: true }, nodes: [] } }));
    await expect(long.deps.read(1, HOLD_LABEL)).rejects.toThrow(/past one page/);
  });

  test("#5116: read names each other hold label on the issue with the account that last labeled it", async () => {
    const f = fake(
      issueNode({
        labels: {
          pageInfo: { hasNextPage: false },
          nodes: [{ name: "Board-Reading", id: "LA_br" }, { name: "needs-run", id: "LA_nr" }, { name: "Engine", id: "LA_e" }, { name: "x-label", id: "LA_x" }],
        },
        timelineItems: {
          pageInfo: { hasPreviousPage: false },
          nodes: [
            { createdAt: "2026-12-07T10:00:00Z", label: { name: "board-reading" }, actor: { login: "hornjason" } },
            { createdAt: "2026-12-08T10:00:00Z", label: { name: "board-reading" }, actor: { login: "rungate-bot" } },
            { createdAt: "2026-12-06T10:00:00Z", label: { name: "needs-run" }, actor: { login: "someone" } },
            { createdAt: "2026-12-05T10:00:00Z", label: { name: "board-reading" }, actor: { login: "older-stranger" } },
          ],
        },
      }),
    );
    const t = await f.deps.read(4037, HOLD_LABEL, ["board-reading", HOLD_LABEL, "needs-run"]);
    expect(t.extras).toEqual([
      { name: "Board-Reading", labelId: "LA_br", placedBy: "rungate-bot" },
      { name: "needs-run", labelId: "LA_nr", placedBy: "someone" },
    ]);
    expect(f.calls[0]!.q).toContain("timelineItems");
    expect(f.calls[0]!.q).toContain("LABELED_EVENT");
  });

  test("#5116: two labeled events in the same second: the later one, in timeline order, decides the writer", async () => {
    const f = fake(
      issueNode({
        labels: { pageInfo: { hasNextPage: false }, nodes: [{ name: "board-reading", id: "LA_br" }] },
        timelineItems: {
          pageInfo: { hasPreviousPage: false },
          nodes: [
            { createdAt: "2026-12-08T10:00:00Z", label: { name: "board-reading" }, actor: { login: "rungate-bot" } },
            { createdAt: "2026-12-08T10:00:00Z", label: { name: "board-reading" }, actor: { login: "stranger" } },
          ],
        },
      }),
    );
    expect((await f.deps.read(1, HOLD_LABEL, ["board-reading"])).extras).toEqual([{ name: "board-reading", labelId: "LA_br", placedBy: "stranger" }]);
  });

  test("#5116: a hold label with no labeled event in the timeline has no known writer", async () => {
    const f = fake(
      issueNode({
        labels: { pageInfo: { hasNextPage: false }, nodes: [{ name: "board-reading", id: "LA_br" }] },
        timelineItems: { pageInfo: { hasPreviousPage: true }, nodes: [] },
      }),
    );
    expect((await f.deps.read(1, HOLD_LABEL, ["board-reading"])).extras).toEqual([{ name: "board-reading", labelId: "LA_br", placedBy: null }]);
  });

  test("#5116: clear removes the other label by its own node id", async () => {
    const f = fake(issueNode());
    const target: HoldTarget = { issueId: "I_1", labelId: "LA_1", labeled: true, itemId: "PVTI_mine", closed: false };
    await f.deps.clear(target, { name: "board-reading", labelId: "LA_br", placedBy: "rungate-bot" });
    expect(f.calls[0]!.q).toContain("removeLabelsFromLabelable");
    expect(f.calls[0]!.v).toEqual({ id: "I_1", labels: ["LA_br"] });
  });

  test("setLabel adds with addLabelsToLabelable and removes with removeLabelsFromLabelable, by node id", async () => {
    const f = fake(issueNode());
    const target: HoldTarget = { issueId: "I_1", labelId: "LA_1", labeled: false, itemId: "PVTI_mine", closed: false };
    await f.deps.setLabel(target, true);
    await f.deps.setLabel(target, false);
    expect(f.calls[0]!.q).toContain("addLabelsToLabelable");
    expect(f.calls[1]!.q).toContain("removeLabelsFromLabelable");
    for (const c of f.calls) expect(c.v).toEqual({ id: "I_1", labels: ["LA_1"] });
  });
});


describe("#3789: a corrupt board.pipelineAccount is refused, not read as unset", () => {
  const run = async (pipelineAccount: unknown) => {
    const root = mkdtempSync(join(tmpdir(), "board-hold-"));
    try {
      mkdirSync(join(root, ".claude"), { recursive: true });
      writeFileSync(
        join(root, ".claude", "rungate.json"),
        JSON.stringify({ board: { id: "PVT_x", ...(pipelineAccount === undefined ? {} : { pipelineAccount }) } }),
      );
      const errs: string[] = [];
      const orig = console.error;
      console.error = (...a: unknown[]) => void errs.push(a.join(" "));
      try {
        const code = await main({ REPO: "o/r", ISSUE: "7", COMMENT_AUTHOR: "o", COMMENT_BODY: "Hold: x" }, root);
        return { code, text: errs.join("\n") };
      } finally {
        console.error = orig;
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };

  test("a number or a blank string refuses by name; an absent one does not reach that refusal", async () => {
    for (const bad of [7, "   ", null]) {
      const r = await run(bad);
      expect(r.code).toBe(EXIT_REFUSED);
      expect(r.text).toContain("board.pipelineAccount");
    }
    const absent = await run(undefined);
    expect(absent.text).not.toContain("board.pipelineAccount");
  });
});

describe("#3794: a successful run leaves its marker, and a run that cannot is red", () => {
  const withRoot = async <T>(f: (root: string) => Promise<T>): Promise<T> => {
    const root = mkdtempSync(join(tmpdir(), "board-hold-"));
    try {
      mkdirSync(join(root, ".claude"), { recursive: true });
      writeFileSync(
        join(root, ".claude", "rungate.json"),
        JSON.stringify({ board: { id: "PVT_x", pipelineAccount: BOT, holdLabels: [HOLD_LABEL] } }),
      );
      return await f(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };
  const quiet = async (f: () => Promise<number>) => {
    const logs: string[] = [];
    const [ol, oe] = [console.log, console.error];
    console.log = console.error = (...a: unknown[]) => void logs.push(a.join(" "));
    try {
      return { code: await f(), text: logs.join("\n") };
    } finally {
      [console.log, console.error] = [ol, oe];
    }
  };
  const env = (over: Record<string, string> = {}) => ({
    REPO: "o/r",
    ISSUE: "7",
    COMMENT_AUTHOR: "o",
    COMMENT_BODY: "Hold: waiting",
    RUN_ID: "555",
    MARKER_TOKEN: "ghs_x",
    ...over,
  });

  test("applyHold names each write it made, and nothing it skipped", async () => {
    const fresh = await applyHold(input("Hold: x"), fakeDeps().deps);
    expect(fresh.status === "applied" && fresh.wrote).toEqual(["labeled helm-hold", "project status Backlog"]);
    const again = await applyHold(input("Hold: x"), fakeDeps({ labeled: true }).deps);
    expect(again.status === "applied" && again.wrote).toEqual(["project status Backlog"]);
    const off = await applyHold(input("Unhold: x"), fakeDeps({ labeled: true }).deps);
    expect(off.status === "applied" && off.wrote).toEqual(["unlabeled helm-hold"]);
    const noop = await applyHold(input("Unhold: x"), fakeDeps().deps);
    expect(noop.status === "applied" && noop.wrote).toEqual([]);
  });

  test("an applied hold posts exactly one marker listing its writes, on its own issue", async () => {
    const posted: { repo: string; issue: number; body: string }[] = [];
    const r = await withRoot(root =>
      quiet(() => main(env(), root, { deps: fakeDeps().deps, poster: async (repo, issue, body) => void posted.push({ repo, issue, body }) })),
    );
    expect(r.code).toBe(0);
    expect(posted).toEqual([{ repo: "o/r", issue: 7, body: holdRunMarker("555", ["labeled helm-hold", "project status Backlog"]) }]);
    expect(parseHoldRunMarker(posted[0]!.body)).toEqual({ run: "555", wrote: ["labeled helm-hold", "project status Backlog"] });
  });

  test("a refused run, an ignored comment and a no-op unhold post no marker", async () => {
    const posted: string[] = [];
    const poster = async (_r: string, _i: number, body: string) => void posted.push(body);
    await withRoot(async root => {
      const refused = await quiet(() => main(env(), root, { deps: fakeDeps({}, "no").deps, poster }));
      expect(refused.code).toBe(EXIT_REFUSED);
      const ignored = await quiet(() => main(env({ COMMENT_AUTHOR: "stranger" }), root, { deps: fakeDeps().deps, poster }));
      expect(ignored.code).toBe(0);
      const noop = await quiet(() => main(env({ COMMENT_BODY: "Unhold: x" }), root, { deps: fakeDeps().deps, poster }));
      expect(noop.code).toBe(0);
    });
    expect(posted).toEqual([]);
  });

  test("writes made but no marker posted is red and says the reading will count them", async () => {
    await withRoot(async root => {
      const failed = await quiet(() =>
        main(env(), root, { deps: fakeDeps().deps, poster: async () => { throw new Error("HTTP 403"); } }),
      );
      expect(failed.code).toBe(EXIT_REFUSED);
      expect(failed.text).toContain("HTTP 403");
      expect(failed.text).toContain("hand edit");
      const noToken = await quiet(() => main(env({ MARKER_TOKEN: "" }), root, { deps: fakeDeps().deps }));
      expect(noToken.code).toBe(EXIT_REFUSED);
      expect(noToken.text).toContain("MARKER_TOKEN");
      const noRun = await quiet(() => main(env({ RUN_ID: "" }), root, { deps: fakeDeps().deps, poster: async () => {} }));
      expect(noRun.code).toBe(EXIT_REFUSED);
    });
  });

  test("the workflow signs the marker with GITHUB_TOKEN, never the project token, and may write issues", () => {
    const yml = readFileSync(join(import.meta.dir, "..", ".github", "workflows", "board-hold.yml"), "utf-8");
    expect(yml).toContain("MARKER_TOKEN: ${{ github.token }}");
    expect(yml).toContain("RUN_ID: ${{ github.run_id }}");
    expect(yml).toMatch(/permissions:\s*\n\s*contents: read\s*\n\s*issues: write/);
    const src = readFileSync(join(import.meta.dir, "..", "scripts", "board-hold.ts"), "utf-8");
    expect(src).toContain("env.MARKER_TOKEN");
    expect(src).not.toMatch(/GH_TOKEN[^\n]*livePoster|livePoster\([^)]*GH_TOKEN/);
  });
});
