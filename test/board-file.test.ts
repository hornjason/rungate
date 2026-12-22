import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { holdRunMarker, parseHoldRunMarker } from "../lib/hand-edits";
import { EXIT_REFUSED, main, placeFiling, report, specPhasesOf, type FileDeps, type FilingIssue } from "../scripts/board-file";

/**
 * #4852: a filing's queue label and phase milestone are written by a marked
 * run, so the hand-edit reading (SC-2625) does not count them as hand edits.
 * Each case names what it breaks.
 */

const OWNER = "o";
const BOT = "rungate-bot";
const QUEUE = "engine";
const PHASE_1 = "Convergence Phase 1 — stop the repeats";
const PHASE_2 = "Convergence Phase 2 — later";
const SERVES_1 = "## Criteria this serves\n- SC-1: x";
const SPEC = [
  "# Spec", "", "- [ ] SC-1: one", "      placement: Phase 1",
  "- [ ] SC-2: two", "      placement: Phase 2",
  "- [ ] SC-3: three", "      placement: Blocked", "",
].join("\n");
const SPEC_PHASES = specPhasesOf(SPEC);

function fakeDeps(
  issue: Partial<Omit<FilingIssue, "labels">> & { labels?: string[]; cutShort?: boolean } = {},
  over: Partial<FileDeps> = {},
) {
  const calls: string[] = [];
  const { labels = [], cutShort = false, ...rest } = issue;
  const i: FilingIssue = {
    isPullRequest: false,
    open: true,
    author: BOT,
    labels: { nodes: labels, pageInfo: { hasNextPage: cutShort } },
    milestone: null,
    title: "an issue",
    body: SERVES_1,
    ...rest,
  };
  const deps: FileDeps = {
    read: async n => {
      calls.push(`read #${n}`);
      return i;
    },
    openMilestones: async () => {
      calls.push("read milestones");
      return [{ id: "MI_2", title: PHASE_2 }, { id: "MI_1", title: PHASE_1 }, { id: "MI_X", title: "Other Phase 1" }];
    },
    addLabel: async (n, l) => void calls.push(`label #${n} ${l}`),
    setMilestone: async (n, m) => void calls.push(`milestone #${n} ${m}`),
    ...over,
  };
  return { deps, calls };
}

const input = (over: Record<string, unknown> = {}) => ({
  issue: 7,
  owner: OWNER,
  pipelineAccount: BOT,
  queueLabel: QUEUE,
  enginePrefix: "Convergence",
  specPhases: SPEC_PHASES,
  ...over,
});

describe("#4852: placing a filing", () => {
  test("a bare filing gets its queue label and the lowest open phase, and names both writes", async () => {
    const { deps, calls } = fakeDeps();
    const out = await placeFiling(input(), deps);
    expect(out.status === "placed" && out.wrote).toEqual([`labeled ${QUEUE}`, `milestoned ${PHASE_1}`]);
    // Every read comes before the first write, so the marker lands inside its window of the writes.
    expect(calls).toEqual(["read #7", "read milestones", `label #7 ${QUEUE}`, "milestone #7 MI_1"]);
  });

  test("a milestone or label the marker format cannot carry is refused before any write", async () => {
    for (const bad of [" | x", " > x", "\nx"]) {
      const f = fakeDeps({}, { openMilestones: async () => [{ id: "MI_x", title: `Convergence Phase 1 ${bad}` }] });
      const out = await placeFiling(input(), f.deps);
      expect(out.status, JSON.stringify(bad)).toBe("refused");
      expect(out.status === "refused" && out.why).toContain("cannot carry");
      expect(f.calls.filter(c => c.startsWith("label") || c.startsWith("milestone #"))).toEqual([]);
    }
    const f = fakeDeps();
    const out = await placeFiling(input({ queueLabel: "a|b" }), f.deps);
    expect(out.status).toBe("refused");
    expect(f.calls.filter(c => c.startsWith("label"))).toEqual([]);
  });

  test("an engine milestone family that could not be read refuses before any write", async () => {
    const f = fakeDeps();
    const out = await placeFiling(input({ enginePrefix: null, enginePrefixUnmeasured: "UNMEASURED: no rungate config" }), f.deps);
    expect(out.status).toBe("refused");
    expect(out.status === "refused" && out.why).toContain("UNMEASURED: no rungate config");
    expect(f.calls.filter(c => c.startsWith("label") || c.startsWith("milestone #"))).toEqual([]);
  });

  test("what the issue already carries is neither written nor claimed", async () => {
    const both = fakeDeps({ labels: ["Engine"], milestone: PHASE_2 });
    const out = await placeFiling(input(), both.deps);
    expect(out.status === "placed" && out.wrote).toEqual([]);
    expect(both.calls).toEqual(["read #7"]);
    expect(both.calls.filter(c => c.startsWith("label") || c.startsWith("milestone #"))).toEqual([]);
    const half = await placeFiling(input(), fakeDeps({ labels: [QUEUE] }).deps);
    expect(half.status === "placed" && half.wrote).toEqual([`milestoned ${PHASE_1}`]);
  });

  test("a stranger's filing, a pull request and a closed issue are ignored and written nothing", async () => {
    for (const issue of [{ author: "stranger" }, { isPullRequest: true }, { open: false }]) {
      const { deps, calls } = fakeDeps(issue);
      const out = await placeFiling(input(), deps);
      expect(out.status, JSON.stringify(issue)).toBe("ignored");
      expect(calls.filter(c => !c.startsWith("read"))).toEqual([]);
    }
  });

  test("the owner's filing is placed even when no pipeline account is configured", async () => {
    const out = await placeFiling(input({ pipelineAccount: null }), fakeDeps({ author: OWNER }).deps);
    expect(out.status === "placed" && out.wrote.length).toBe(2);
  });

  test("a failed write is refused by name, and the write that did land is still listed for its marker", async () => {
    const f = fakeDeps({}, { setMilestone: async () => { throw new Error("HTTP 403"); } });
    const out = await placeFiling(input(), f.deps);
    expect(out.status).toBe("refused");
    expect(out.status === "refused" && out.wrote).toEqual([`labeled ${QUEUE}`]);
    expect(out.status === "refused" && out.why).toContain("HTTP 403");
  });

  test("a phase with no open milestone of that title, or an unread milestone list, is refused, never guessed", async () => {
    const none = await placeFiling(input(), fakeDeps({}, { openMilestones: async () => [] }).deps);
    expect(none.status).toBe("refused");
    const unread = await placeFiling(input(), fakeDeps({}, { openMilestones: async () => null }).deps);
    expect(unread.status).toBe("refused");
  });

  test("no queue label configured writes none, and says so", async () => {
    const out = await placeFiling(input({ queueLabel: null }), fakeDeps().deps);
    expect(out.status === "placed" && out.wrote).toEqual([`milestoned ${PHASE_1}`]);
    expect(out.status === "placed" && out.message).toContain("UNMEASURED");
  });
});

describe("#5128: a filing is placed in the phase of the criterion it names, never in the lowest open phase", () => {
  const written = (calls: string[]) => calls.filter(c => c.startsWith("milestone #"));

  test("one naming a criterion lands in that criterion's phase, not the lowest open one", async () => {
    // Phase 1 is the lowest; SC-2 is Phase 2. The old rule wrote MI_1 here.
    const f = fakeDeps({ body: "## Criteria this serves\n- SC-2: two" });
    const out = await placeFiling(input(), f.deps);
    expect(out.status === "placed" && out.wrote).toEqual([`labeled ${QUEUE}`, `milestoned ${PHASE_2}`]);
    expect(written(f.calls)).toEqual(["milestone #7 MI_2"]);
  });

  test("a family's phase is found by number inside the engine family only", async () => {
    // Only the other family has a Phase 1 here, so matching on the number alone would write MI_X.
    const f = fakeDeps({}, { openMilestones: async () => [{ id: "MI_X", title: "Other Phase 1" }, { id: "MI_2", title: PHASE_2 }] });
    const out = await placeFiling(input(), f.deps);
    expect(out.status).toBe("refused");
    expect(written(f.calls)).toEqual([]);
    const both = fakeDeps({}, { openMilestones: async () => [{ id: "MI_X", title: "Other Phase 1" }, { id: "MI_1", title: PHASE_1 }] });
    await placeFiling(input(), both.deps);
    expect(written(both.calls)).toEqual(["milestone #7 MI_1"]);
  });

  test("one declaring it serves no criterion stays unplaced, and still gets its queue label", async () => {
    const f = fakeDeps({ body: "serves no criterion" });
    const out = await placeFiling(input(), f.deps);
    expect(out.status === "placed" && out.wrote).toEqual([`labeled ${QUEUE}`]);
    expect(written(f.calls)).toEqual([]);
    expect(f.calls).not.toContain("read milestones");
  });

  test("one naming no criterion at all stays unplaced", async () => {
    const f = fakeDeps({ body: "just a bug report" });
    const out = await placeFiling(input(), f.deps);
    expect(out.status === "placed" && out.wrote).toEqual([`labeled ${QUEUE}`]);
    expect(written(f.calls)).toEqual([]);
  });

  test("one naming an unknown criterion stays unplaced", async () => {
    const f = fakeDeps({ body: "## Criteria this serves\n- SC-9999: nope" });
    const out = await placeFiling(input(), f.deps);
    expect(out.status === "placed" && out.wrote).toEqual([`labeled ${QUEUE}`]);
    expect(written(f.calls)).toEqual([]);
  });

  test("one naming a criterion the spec places outside every phase stays unplaced", async () => {
    const f = fakeDeps({ body: "## Criteria this serves\n- SC-3: parked" });
    const out = await placeFiling(input(), f.deps);
    expect(out.status === "placed" && out.wrote).toEqual([`labeled ${QUEUE}`]);
    expect(out.status === "placed" && out.message).toContain("placed in no phase");
  });

  test("criteria in two phases take the lowest, and say so", async () => {
    const f = fakeDeps({ body: "## Criteria this serves\n- SC-2: two\n- SC-1: one" });
    const out = await placeFiling(input(), f.deps);
    expect(written(f.calls)).toEqual(["milestone #7 MI_1"]);
    expect(out.status === "placed" && out.message).toContain("the lowest was chosen");
  });

  test("an unreadable engine spec refuses before any write; none configured places no phase", async () => {
    const f = fakeDeps();
    const out = await placeFiling(input({ specPhases: { unmeasured: "UNMEASURED: spec gone" } }), f.deps);
    expect(out.status).toBe("refused");
    expect(out.status === "refused" && out.why).toContain("spec gone");
    expect(f.calls.filter(c => c.startsWith("label") || c.startsWith("milestone #"))).toEqual([]);
    const none = fakeDeps();
    const o2 = await placeFiling(input({ specPhases: null }), none.deps);
    expect(o2.status === "placed" && o2.wrote).toEqual([`labeled ${QUEUE}`]);
  });

  test("a phase with no open milestone refuses rather than falling back to another phase", async () => {
    const f = fakeDeps({}, { openMilestones: async () => [{ id: "MI_2", title: PHASE_2 }] });
    const out = await placeFiling(input(), f.deps);
    expect(out.status).toBe("refused");
    expect(out.status === "refused" && out.why).toContain("phase 1");
  });

  test("specPhasesOf reads the engine spec's criteria and the phase of each placed one", () => {
    expect(SPEC_PHASES.ids).toEqual(["SC-1", "SC-2", "SC-3"]);
    expect([...SPEC_PHASES.phases]).toEqual([["SC-1", 1], ["SC-2", 2]]);
  });

  test("specPhasesOf refuses a spec whose placement reads UNMEASURED (both a table and lines)", () => {
    const both = [SPEC, "### Phase placement", "", "| Placement | Criteria |", "|---|---|", "| Phase 2 | SC-1 |", ""].join("\n");
    expect(() => specPhasesOf(both)).toThrow("UNMEASURED");
    expect(() => specPhasesOf("# Spec\n\n- [ ] SC-1: one\n")).toThrow("UNMEASURED");
  });

  test("specPhasesOf refuses an unrecognised placement value and a criterion placed twice", () => {
    const typo = ["# Spec", "", "- [ ] SC-1: one", "      placement: Phase 1", "- [ ] SC-2: two", "      placement: Phsae 2", ""].join("\n");
    expect(() => specPhasesOf(typo)).toThrow("Phsae 2");
    const twice = ["# Spec", "", "- [ ] SC-1: one", "      placement: Phase 1", "      placement: Phase 2", ""].join("\n");
    expect(() => specPhasesOf(twice)).toThrow();
  });

  test("main reads the spec the config names and an absent file refuses with nothing written", async () => {
    const root = mkdtempSync(join(tmpdir(), "board-file-spec-"));
    try {
      mkdirSync(join(root, ".claude"), { recursive: true });
      writeFileSync(
        join(root, ".claude", "rungate.json"),
        JSON.stringify({ board: { id: "PVT_x", pipelineAccount: BOT, queueLabel: QUEUE, milestonePrefix: "Convergence", engineSpec: "specs/MISSING.md" } }),
      );
      const f = fakeDeps();
      const logs: string[] = [];
      const oe = console.error;
      console.error = (...a: unknown[]) => void logs.push(a.join(" "));
      let code: number;
      try {
        code = await main({ REPO: "o/r", ISSUE: "7", RUN_ID: "1", MARKER_TOKEN: "x" }, root, { deps: f.deps, poster: async () => {} });
      } finally {
        console.error = oe;
      }
      expect(code).toBe(EXIT_REFUSED);
      expect(logs.join("\n")).toContain("could not be read");
      expect(f.calls.filter(c => c.startsWith("label") || c.startsWith("milestone #"))).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("#4852: the run leaves its marker, and a run that cannot is red", () => {
  const withRoot = async <T>(f: (root: string) => Promise<T>): Promise<T> => {
    const root = mkdtempSync(join(tmpdir(), "board-file-"));
    try {
      mkdirSync(join(root, ".claude"), { recursive: true });
      mkdirSync(join(root, "specs"), { recursive: true });
      writeFileSync(join(root, "specs", "ENGINE.md"), SPEC);
      writeFileSync(
        join(root, ".claude", "rungate.json"),
        JSON.stringify({ board: { id: "PVT_x", pipelineAccount: BOT, queueLabel: QUEUE, milestonePrefix: "Convergence", engineSpec: "specs/ENGINE.md" } }),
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
  const env = (over: Record<string, string> = {}) => ({ REPO: "o/r", ISSUE: "7", RUN_ID: "555", MARKER_TOKEN: "ghs_x", ...over });
  const WROTE = [`labeled ${QUEUE}`, `milestoned ${PHASE_1}`];

  test("a placed filing posts exactly one marker listing its writes, on its own issue", async () => {
    const posted: { repo: string; issue: number; body: string }[] = [];
    const r = await withRoot(root =>
      quiet(() => main(env(), root, { deps: fakeDeps().deps, poster: async (repo, issue, body) => void posted.push({ repo, issue, body }) })),
    );
    expect(r.code).toBe(0);
    expect(posted).toEqual([{ repo: "o/r", issue: 7, body: holdRunMarker("555", WROTE) }]);
    expect(parseHoldRunMarker(posted[0]!.body)).toEqual({ run: "555", wrote: WROTE });
  });

  test("a cut-short label list is refused and nothing is written or marked", async () => {
    const posted: string[] = [];
    await withRoot(async root => {
      const f = fakeDeps({ cutShort: true });
      const r = await quiet(() => main(env(), root, { deps: f.deps, poster: async (_r, _i, b) => void posted.push(b) }));
      expect(r.code).toBe(EXIT_REFUSED);
      expect(r.text).toContain("one page");
      expect(f.calls).toEqual(["read #7"]);
    });
    expect(posted).toEqual([]);
  });

  test("a no-op, an ignored filing and a bad REPO post no marker", async () => {
    const posted: string[] = [];
    const poster = async (_r: string, _i: number, body: string) => void posted.push(body);
    await withRoot(async root => {
      const noop = await quiet(() => main(env(), root, { deps: fakeDeps({ labels: [QUEUE], milestone: PHASE_1 }).deps, poster }));
      expect(noop.code).toBe(0);
      const ignored = await quiet(() => main(env(), root, { deps: fakeDeps({ author: "stranger" }).deps, poster }));
      expect(ignored.code).toBe(0);
      const bad = await quiet(() => main(env({ REPO: "nope" }), root, { deps: fakeDeps().deps, poster }));
      expect(bad.code).toBe(EXIT_REFUSED);
    });
    expect(posted).toEqual([]);
  });

  test("a write that failed after another landed is red and still marks the one that landed", async () => {
    const posted: string[] = [];
    await withRoot(async root => {
      const f = fakeDeps({}, { setMilestone: async () => { throw new Error("no"); } });
      const r = await quiet(() => main(env(), root, { deps: f.deps, poster: async (_r, _i, b) => void posted.push(b) }));
      expect(r.code).toBe(EXIT_REFUSED);
    });
    expect(posted.map(b => parseHoldRunMarker(b)?.wrote)).toEqual([[`labeled ${QUEUE}`]]);
  });

  test("writes made but no marker posted is red, names the write, and says the reading will count it", async () => {
    await withRoot(async root => {
      const failed = await quiet(() =>
        main(env(), root, { deps: fakeDeps().deps, poster: async () => { throw new Error("HTTP 403"); } }),
      );
      expect(failed.code).toBe(EXIT_REFUSED);
      expect(failed.text).toContain("HTTP 403");
      expect(failed.text).toContain("hand edit");
      expect(failed.text).toContain(`labeled ${QUEUE}`);
      expect(failed.text).toContain(`milestoned ${PHASE_1}`);
      const noToken = await quiet(() => main(env({ MARKER_TOKEN: "" }), root, { deps: fakeDeps().deps }));
      expect(noToken.code).toBe(EXIT_REFUSED);
      expect(noToken.text).toContain("MARKER_TOKEN");
      const noRun = await quiet(() => main(env({ RUN_ID: "" }), root, { deps: fakeDeps().deps, poster: async () => {} }));
      expect(noRun.code).toBe(EXIT_REFUSED);
      expect(noRun.text).toContain("RUN_ID");
    });
  });

  test("report maps placed and ignored to 0 and refused to EXIT_REFUSED", () => {
    expect(report({ status: "placed", message: "x", wrote: [] }).code).toBe(0);
    expect(report({ status: "ignored", why: "x" }).code).toBe(0);
    expect(report({ status: "refused", why: "x", wrote: [] })).toMatchObject({ code: EXIT_REFUSED });
    expect(report({ status: "refused", why: "x", wrote: [] }).lines[0]).toContain("::error");
  });
});

describe("#4852: the refusal is the exit code, not something earlier", () => {
  const src = readFileSync(join(import.meta.dir, "..", "scripts", "board-file.ts"), "utf-8");

  test("the exit constant is assigned once, and the script's relative imports are all under ../lib", () => {
    expect(src.match(/EXIT_REFUSED = /g)?.length).toBe(1);
    const rel = [...src.matchAll(/from "(\.[^"]*)"/g)].map(m => m[1]!);
    expect(rel.length).toBeGreaterThan(0);
    for (const r of rel) expect(r.startsWith("../lib/"), r).toBe(true);
  });

  test("a copy with EXIT_REFUSED = 0 exits 0 on a missing marker where the real script exits 1", async () => {
    const dir = mkdtempSync(join(tmpdir(), "board-file-mutant-"));
    try {
      const real = join(import.meta.dir, "..", "scripts", "board-file.ts");
      const mutant = join(import.meta.dir, "..", "scripts", `.board-file-mutant-${process.pid}.ts`);
      const mutated = src.replace("export const EXIT_REFUSED = 1;", "export const EXIT_REFUSED = 0;");
      expect(mutated).not.toBe(src);
      writeFileSync(mutant, mutated);
      try {
        const run = (script: string) =>
          Bun.spawnSync(["bun", script], {
            cwd: dir,
            // No REPO and no ISSUE: the refusal fires before any network or config read.
            env: { PATH: process.env.PATH ?? "", HOME: dir },
          });
        const a = run(real);
        const b = run(mutant);
        expect(a.exitCode).toBe(EXIT_REFUSED);
        expect(b.exitCode).toBe(0);
        expect(a.stderr.toString()).toContain("must be owner/name");
      } finally {
        rmSync(mutant, { force: true });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("#4852: the workflow", () => {
  const yml = readFileSync(join(import.meta.dir, "..", ".github", "workflows", "board-file.yml"), "utf-8");

  test("runs on an opened issue and runs the script", () => {
    expect(yml).toMatch(/issues:\s*\n\s*types: \[opened\]/);
    expect(yml).toContain("bun scripts/board-file.ts");
  });

  test("it writes with the project token and signs the marker with GITHUB_TOKEN, never the project token", () => {
    expect(yml).toContain("GH_TOKEN: ${{ secrets.RUNGATE_PROJECT_TOKEN }}");
    expect(yml).toContain("MARKER_TOKEN: ${{ github.token }}");
    expect(yml).toContain("RUN_ID: ${{ github.run_id }}");
    expect(yml).toMatch(/permissions:\s*\n\s*contents: read\s*\n\s*issues: write/);
    const src = readFileSync(join(import.meta.dir, "..", "scripts", "board-file.ts"), "utf-8");
    expect(src).toContain("env.MARKER_TOKEN");
    expect(src).not.toMatch(/GH_TOKEN[^\n]*livePoster|livePoster\([^)]*GH_TOKEN/);
  });

  test("no `run:` block interpolates an expression, and the concurrency group is per issue", () => {
    // A character walk over lines: a `run: |` block is the lines indented deeper than its key.
    const lines = yml.split("\n");
    const indent = (l: string) => l.length - l.trimStart().length;
    let blocks = 0;
    for (let n = 0; n < lines.length; n++) {
      if (lines[n]!.trim() !== "run: |") continue;
      blocks++;
      for (let m = n + 1; m < lines.length && (lines[m]!.trim() === "" || indent(lines[m]!) > indent(lines[n]!)); m++) {
        expect(lines[m]!, `line ${m + 1}`).not.toContain("${{");
      }
    }
    expect(blocks).toBeGreaterThan(0);
    expect(yml).toMatch(/group: board-file-\$\{\{ github\.event\.issue\.number \}\}/);
    expect(yml).toContain("cancel-in-progress: false");
  });
});
