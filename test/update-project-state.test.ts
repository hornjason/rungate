/**
 * #1135 — every fixture below used to be written into the real checkout.
 *
 * `ROOT` was `join(import.meta.dir, "..")`, so `writeTestJson` replaced the
 * live `project-state.json`, the renderer rewrote the live
 * `PROJECT-STATE.md`, one case deleted `project-state.json` outright, and
 * `afterAll` put everything back. Measured, that left the two DA-owned
 * records in 36 distinct states across a single run — one of them ABSENT —
 * and for 48.4% of the run a concurrent reader got a document it could not
 * use. `test/project-state-currency.test.ts` and `test/closing-keywords.test.ts`
 * are deliberately pointed at those live files, and several agents share this
 * checkout.
 *
 * Restoring in `afterAll` is not a fix: the window stays open for the whole
 * run and the originals are lost on a crash. So the fixtures moved to a temp
 * root instead, via the seam `test/project-state-shape.test.ts` already
 * drives — see `test/helpers/project-state-temp-root.ts`.
 *
 * A side effect worth naming: `specs/` in the temp root is EMPTY, so SC
 * promotion is now exactly what each test puts there. Against the real tree
 * these cases were also scanning several hundred committed SC checkboxes,
 * which is where the "21 flips" in the filed issue came from — flips of
 * `"done": false` inside `project-state.json`, not edits to any spec.
 *
 * Guarded by `test/project-state-suite-isolation.test.ts`.
 */
import { describe, test, expect, beforeAll, afterAll, beforeEach, afterEach } from "bun:test";
import { existsSync, readFileSync, writeFileSync, rmSync, mkdirSync, symlinkSync, cpSync } from "fs";
import { join } from "path";
import { spawnSync } from "child_process";
import { gitInitTempRoot, makeProjectStateTempRoot, type ProjectStateTempRoot, type TempRootGit } from "./helpers/project-state-temp-root";
import { PROJECT_STATE_ZONE, RENDERED_PRIORITIES_MAX, SESSION_PLACEHOLDER, boundedPriorities, projectStateDay } from "../lib/project-state-shape";
import { localCalendarDay } from "../lib/local-calendar-day";

/** The real checkout. Read-only here: used to assert the script is shipped. */
const REPO = join(import.meta.dir, "..");

let tmp: ProjectStateTempRoot;
let ROOT: string;
let STATE_JSON: string;
let STATE_MD: string;
let SPECS_DIR: string;

describe("update-project-state", () => {
  beforeAll(() => {
    tmp = makeProjectStateTempRoot("ps-update-");
    ROOT = tmp.root;
    STATE_JSON = join(ROOT, "project-state.json");
    STATE_MD = join(ROOT, "PROJECT-STATE.md");
    SPECS_DIR = tmp.specs;
  });

  afterAll(() => {
    tmp?.cleanup();
  });

  function writeTestJson(state: any) {
    writeFileSync(STATE_JSON, JSON.stringify(state, null, 2));
  }

  /**
   * Run the copied script. No shell: the root is an `mkdtemp` path and an
   * argument array keeps it one argument whatever characters it contains.
   */
  function exec(timeout = 10000, env: NodeJS.ProcessEnv = process.env): { status: number; out: string } {
    const r = spawnSync("bun", [tmp.script], { cwd: ROOT, encoding: "utf-8", timeout, env });
    return { status: r.status ?? 1, out: (r.stdout ?? "") + (r.stderr ?? "") };
  }

  function run() {
    const r = exec();
    // The old `execSync` threw on a non-zero exit, so a script that started
    // refusing would have failed loudly. `spawnSync` does not, so say it.
    expect(r.status, `the renderer exited ${r.status}:\n${r.out}`).toBe(0);
    return readFileSync(STATE_MD, "utf-8");
  }

  test("script exists", () => {
    // The shipped one, not the copy — a test that only ever checked its own
    // scratch copy would stay green after the script was deleted.
    expect(existsSync(join(REPO, "scripts/update-project-state.ts"))).toBe(true);
  });

  test("runs fast (under 2s)", () => {
    // Seeded, because the timing is of a run that RENDERS. Against the real
    // checkout this inherited whatever document happened to be committed; in
    // an empty root the script correctly skips, and timing a skip would make
    // this the fastest test in the file and measure nothing.
    writeTestJson({
      updated: "2026-01-01",
      priorities: ["Do the thing"],
      phases: [{ name: "Phase 0", scs: [{ id: "SC-9441", what: "A", done: true }] }],
      sessions: [{ date: "2026-10-17 session 48", items: ["x"] }],
    });
    const start = Date.now();
    run();
    expect(Date.now() - start).toBeLessThan(2000);
  });

  // #2785: the stamp is the day in the currency test's zone, not the day of
  // whatever zone the process runs in.
  test("#2785: updated is stamped in the record's zone, whatever zone the process is in", () => {
    // A zone whose day differs from the record's right now, so the old stamp
    // and the new one cannot agree by accident. UTC+14 differs from New York
    // from 05:00 there, UTC-11 until 06:00, so one of them always does.
    const now = new Date();
    const zone = ["Pacific/Kiritimati", "Pacific/Pago_Pago"].find(
      z => localCalendarDay(now, z) !== localCalendarDay(now, PROJECT_STATE_ZONE),
    );
    expect(zone, "no zone's day differs from the record's now, so this case would compare nothing").toBeDefined();
    writeTestJson({ updated: "2026-01-01", priorities: [], phases: [], sessions: [] });
    const before = localCalendarDay(new Date(), PROJECT_STATE_ZONE);
    const r = exec(10000, { ...process.env, TZ: zone! });
    const after = localCalendarDay(new Date(), PROJECT_STATE_ZONE);
    expect(r.status, r.out).toBe(0);
    const stamped = JSON.parse(readFileSync(STATE_JSON, "utf-8")).updated;
    // Before or after: the run may straddle the zone's midnight.
    expect([before, after]).toContain(stamped);
    expect(stamped).not.toBe(localCalendarDay(new Date(), zone!));
  });

  test("#2785: the stamp is the New York day at instants where UTC and the far zones disagree", () => {
    // 21:30 EST: UTC is already tomorrow — the #600 defect.
    expect(projectStateDay(new Date("2026-11-25T02:30:00Z"))).toBe("2026-11-24");
    // 06:00 EST: UTC+14 is already tomorrow.
    expect(projectStateDay(new Date("2026-11-25T11:00:00Z"))).toBe("2026-11-25");
    // 23:59 EDT in summer, an hour off EST.
    expect(projectStateDay(new Date("2026-07-02T03:59:00Z"))).toBe("2026-07-01");
    // The writer stamps through it, once, so these instants speak for the writer.
    const src = readFileSync(join(REPO, "scripts", "update-project-state.ts"), "utf-8");
    expect(src.match(/\bstate\.updated\s*=/g)?.length).toBe(1);
    expect(src).toContain("state.updated = projectStateDay();");
  });

  // #2809: a session's date is typed by hand, so the writer holds the session
  // it writes to the day it runs, and refuses an archived entry dated ahead.
  test("#2809: the writer refuses a session not dated the day it runs, and an entry dated ahead, writing nothing", () => {
    const today = projectStateDay();
    const earlier = projectStateDay(new Date(Date.now() - 36 * 3600 * 1000));
    expect(earlier).not.toBe(today);
    const base = { updated: "2026-01-01", priorities: [], phases: [], sessions: [] as unknown[] };
    const session = (date: string) => ({ number: 7, date, summary: "s", suite: "t" });
    const refused = (state: unknown, ...says: string[]) => {
      writeTestJson(state);
      const before = readFileSync(STATE_JSON, "utf-8");
      const r = exec();
      expect(r.status, r.out).toBe(1);
      for (const said of says) expect(r.out).toContain(said);
      expect(r.out).toContain("nothing was written");
      expect(readFileSync(STATE_JSON, "utf-8"), "the refusal wrote the file anyway").toBe(before);
    };
    // A day behind: the UTC habit's other half, typed the day before and written after midnight.
    refused({ ...base, session: session(earlier) }, `dated ${earlier}`, `today in ${PROJECT_STATE_ZONE} is ${today}`);
    // A day ahead.
    refused({ ...base, session: session("2999-01-01") }, "dated 2999-01-01");
    // A timestamp is no calendar day to the renderer, so none here either.
    refused({ ...base, session: session(`${today}T14:00 session 7`) }, "starts with no calendar day");
    // An archived entry dated ahead, named by index.
    refused({ ...base, session: session(today), sessions: [{ date: "2999-01-01 session 6", items: ["x"] }] }, "sessions[0] is dated 2999-01-01");
    // Dated today, with an older entry and an undated one, it writes.
    writeTestJson({ ...base, session: session(`${today} session 7`), sessions: [{ date: "2026-01-01 session 6", items: ["x"] }, { date: "undated", items: ["y"] }] });
    const ok = exec();
    expect(ok.status, ok.out).toBe(0);
  });

  test("#2818: --check passes a pair the writer rendered, and names the first line of one edited by hand, writing nothing", () => {
    const check = () => {
      const r = spawnSync("bun", [tmp.script, "--check"], { cwd: ROOT, encoding: "utf-8", timeout: 10000 });
      return { status: r.status ?? 1, out: (r.stdout ?? "") + (r.stderr ?? "") };
    };
    writeTestJson({ updated: "2026-01-01", priorities: ["ship the first thing", "then the second"], phases: [], sessions: [] });
    run();
    const ok = check();
    expect(ok.status, ok.out).toBe(0);
    expect(ok.out).toContain("is a render of project-state.json as recorded");
    // A priority changed in the record alone, as a hand edit or a refused writer run leaves it.
    const recorded = JSON.parse(readFileSync(STATE_JSON, "utf-8"));
    recorded.priorities[1] = "something else entirely";
    writeFileSync(STATE_JSON, JSON.stringify(recorded, null, 2) + "\n");
    const mdBefore = readFileSync(STATE_MD, "utf-8");
    const jsonBefore = readFileSync(STATE_JSON, "utf-8");
    const stale = check();
    expect(stale.status, stale.out).not.toBe(0);
    const line = mdBefore.split("\n").findIndex(l => l.includes("then the second")) + 1;
    expect(line).toBeGreaterThan(0);
    expect(stale.out).toContain(`differs from a render of project-state.json at line ${line}:`);
    expect(stale.out).toContain("then the second");
    expect(stale.out).toContain("something else entirely");
    // Nothing written: both files are as they were.
    expect(readFileSync(STATE_MD, "utf-8")).toBe(mdBefore);
    expect(readFileSync(STATE_JSON, "utf-8")).toBe(jsonBefore);
    // A missing markdown is a named refusal, not a crash, and is not created (#2827 review).
    rmSync(STATE_MD);
    const missing = check();
    expect(missing.status, missing.out).not.toBe(0);
    expect(missing.out).toContain("does not exist, so there is no markdown to compare");
    expect(missing.out).not.toContain("ENOENT");
    expect(existsSync(STATE_MD)).toBe(false);
    // Neither file: the writer has nothing to do, and the check compared nothing, so it does not pass (#2827 review).
    rmSync(STATE_JSON);
    const neither = check();
    expect(neither.status, neither.out).not.toBe(0);
    expect(neither.out).toContain("--check had nothing to compare");
    expect(exec().status, "the writer itself still treats this as nothing to do").toBe(0);
  });

  test("generates markdown from JSON", () => {
    writeTestJson({
      updated: "2026-01-01",
      priorities: ["Do the thing"],
      phases: [{ name: "Phase 0 — Test", scs: [
        { id: "SC-9441", what: "Test SC", done: true }
      ]}],
      sessions: []
    });
    const md = run();
    expect(md).toContain("# Project State");
    expect(md).toContain("| ✅ | SC-9441 | Test SC |");
    expect(md).toContain("Do the thing");
  });

  /**
   * #1946: one line per priority with SC-300's 200-line cap meant the next
   * writer to record a priority had to delete one, under push-time pressure.
   * The renderer bounds what it emits instead; the rest stay in the json.
   */
  test("#1946: more priorities than the bound render the first ones and say how many more the json holds", () => {
    const many = Array.from({ length: RENDERED_PRIORITIES_MAX + 7 }, (_, i) => `priority number ${i + 1}`);
    writeTestJson({ updated: "2026-01-01", priorities: many, phases: [], sessions: [] });
    const md = run();
    expect(md).toContain(`${RENDERED_PRIORITIES_MAX}. priority number ${RENDERED_PRIORITIES_MAX}\n`);
    expect(md, "a priority past the bound was rendered").not.toContain(`priority number ${RENDERED_PRIORITIES_MAX + 1}\n`);
    expect(md).toContain("…and 7 more in `project-state.json` `priorities`, not rendered here.");
  });

  test("#1946: adding a priority past the bound does not grow the document", () => {
    const base = Array.from({ length: RENDERED_PRIORITIES_MAX + 1 }, (_, i) => `p${i + 1}`);
    writeTestJson({ updated: "2026-01-01", priorities: base, phases: [], sessions: [] });
    const before = run().split("\n").length;
    writeTestJson({ updated: "2026-01-01", priorities: ["a new one", ...base], phases: [], sessions: [] });
    expect(run().split("\n").length).toBe(before);
  });

  test("#1946: at or under the bound every priority renders and nothing says more", () => {
    const exact = Array.from({ length: RENDERED_PRIORITIES_MAX }, (_, i) => `q${i + 1}`);
    writeTestJson({ updated: "2026-01-01", priorities: exact, phases: [], sessions: [] });
    const md = run();
    expect(md).toContain(`${RENDERED_PRIORITIES_MAX}. q${RENDERED_PRIORITIES_MAX}\n`);
    expect(md).not.toContain("more in `project-state.json`");
    expect(boundedPriorities(exact)).toEqual({ shown: exact, omitted: 0 });
    expect(boundedPriorities([...exact, "x"])).toEqual({ shown: exact, omitted: 1 });
  });

  test("phase emoji: all done = ✅", () => {
    writeTestJson({
      updated: "2026-01-01", priorities: [],
      phases: [{ name: "Phase 0 — Done", scs: [
        { id: "SC-9441", what: "A", done: true },
        { id: "SC-9442", what: "B", done: true }
      ]}],
      sessions: []
    });
    const md = run();
    expect(md).toContain("## ✅ Phase 0 — Done (COMPLETE)");
  });

  test("phase emoji: some done = 🔄", () => {
    writeTestJson({
      updated: "2026-01-01", priorities: [],
      phases: [{ name: "Phase 0 — Mixed", scs: [
        { id: "SC-9441", what: "A", done: true },
        { id: "SC-9442", what: "B", done: false }
      ]}],
      sessions: []
    });
    const md = run();
    expect(md).toContain("## 🔄 Phase 0 — Mixed (IN PROGRESS)");
  });

  test("phase emoji: none done = ⬜", () => {
    writeTestJson({
      updated: "2026-01-01", priorities: [],
      phases: [{ name: "Phase 1 — Empty", scs: [
        { id: "SC-9441", what: "A", done: false }
      ]}],
      sessions: []
    });
    const md = run();
    expect(md).toContain("## ⬜ Phase 1 — Empty (NOT STARTED)");
  });

  test("current phase = first phase with open SCs", () => {
    writeTestJson({
      updated: "2026-01-01", priorities: [],
      phases: [
        { name: "Phase 0 — Done", scs: [{ id: "SC-9441", what: "A", done: true }] },
        { name: "Phase 1 — Next", scs: [
          { id: "SC-9442", what: "B", done: false },
          { id: "SC-9443", what: "C", done: false }
        ]}
      ],
      sessions: []
    });
    const md = run();
    expect(md).toContain("**Current phase: Phase 1 — Next — 2 SCs open**");
  });

  /**
   * The headline and the phase sections must agree about what "complete"
   * means, because they are two readings of one question.
   *
   * `render`'s `current` had its own: the first phase with an open SC. A
   * phase carrying no SCs at all — the shape every planning phase has before
   * its criteria are bound — is invisible to it, so the document opened with
   * "All phases complete" while a section further down read "NOT STARTED"
   * with a note saying 30 engineering items remain. That is the file
   * AGENTS.md tells every session to read first, and its first line was
   * false. Raised by the AI review of #1684.
   */
  test("the headline does not say complete while a phase section says otherwise", () => {
    writeTestJson({
      updated: "2026-01-01", priorities: [],
      phases: [
        { name: "Phase 0 — Done", scs: [{ id: "SC-9441", what: "A", done: true }] },
        { name: "Phase 1 — Unbound", scs: [], note: "IN PROGRESS — 9 of 56 criteria bound" },
      ],
      sessions: []
    });
    const md = run();
    expect(md).toContain("## 🔄 Phase 1 — Unbound (IN PROGRESS)");
    expect(md, "the headline claims completion the section below contradicts").not.toContain(
      "All phases complete",
    );
    expect(md).toContain("**Current phase: Phase 1 — Unbound — IN PROGRESS**");
  });

  /**
   * The negative control for the case above. Without it, "never say All
   * phases complete" is satisfiable by deleting the string, and the headline
   * would be wrong in the other direction on a genuinely finished project.
   */
  /**
   * `"incomplete".includes("complete")` is TRUE.
   *
   * An SC-less phase's status was inferred by testing whether its note
   * contained the substring "complete" anywhere, so a note reading
   * `Status: incomplete, 9 of 56 criteria bound` rendered `✅ (COMPLETE)` —
   * and once the headline was derived from the same reading, it skipped the
   * phase and printed "All phases complete" above a section describing
   * unfinished work. The same contradiction the headline fix removed,
   * arriving by a different route. Raised by the AI review of #1684.
   *
   * Every note in this repo's own state begins with its status word —
   * `COMPLETE — 25 SCs`, `IN PROGRESS 2026-10-23`, `P0 PRIORITY`, `SHIPPED` —
   * so the leading token is read and nothing else is. A note reading
   * "completed" is therefore NOT credited, which is the direction this is
   * allowed to be wrong in: an uncredited phase costs one word in a note,
   * and the other direction puts a false headline on the handoff document.
   */
  test.each([
    // A note that does not say complete is somebody writing about work in
    // flight — IN PROGRESS, never NOT STARTED. Only an ABSENT note means
    // nothing is known, and that is the third row's whole point.
    ["Status: incomplete, 9 of 56 criteria bound", "\u{1F504}", "IN PROGRESS"],
    ["not complete yet", "\u{1F504}", "IN PROGRESS"],
    ["IN PROGRESS — nowhere near complete", "\u{1F504}", "IN PROGRESS"],
    [undefined, "\u2B1C", "NOT STARTED"],
    ["", "\u2B1C", "NOT STARTED"],
    ["COMPLETE — 25 SCs, all done", "\u2705", "COMPLETE"],
    ["complete", "\u2705", "COMPLETE"],
  ])("a note reading %j is %s", (note, emoji, status) => {
    writeTestJson({
      updated: "2026-01-01", priorities: [],
      phases: [{ name: "Phase X", scs: [], ...(note === undefined ? {} : { note }) }],
      sessions: []
    });
    expect(run()).toContain(`## ${emoji} Phase X (${status})`);
  });

  test("the headline still reads complete when every phase is", () => {
    writeTestJson({
      updated: "2026-01-01", priorities: [],
      phases: [
        { name: "Phase 0 — Done", scs: [{ id: "SC-9441", what: "A", done: true }] },
        { name: "Phase 1 — Also done", scs: [], note: "complete" },
      ],
      sessions: []
    });
    expect(run()).toContain("**Current phase: All phases complete**");
  });

  /**
   * `issues_created` is declared `string` and the DA has always written an
   * array of numbers, so `render` interpolated it through
   * `Array.prototype.toString` and produced a bare `1675,1676,1680` where
   * every other issue reference in the same document reads `#1675`.
   *
   * The second half is the one the review did not name and is the worse of
   * the two: `[]` is TRUTHY, so a session that closed nothing rendered the
   * label `Issues closed:` with nothing after it — byte-identical to a
   * session that never recorded the field. *Silent Default Substitution*,
   * in the handoff document (`.claude/rules/config-access.md`). Raised by
   * the AI review of #1684.
   */
  test("issue lists render as issue references, and an empty one is omitted rather than left blank", () => {
    writeTestJson({
      updated: "2026-01-01", priorities: [],
      phases: [{ name: "Phase 0", scs: [{ id: "SC-9441", what: "A", done: true }] }],
      session: { number: 1, date: projectStateDay(), summary: "s", suite: "t", issues_created: [1675, 1680], issues_closed: [] },
      sessions: []
    });
    const md = run();
    expect(md).toContain("Issues opened: #1675, #1680");
    // The premise: without the formatting there really would be a bare list.
    expect(md, "the raw Array.toString form survived").not.toContain("1675,1680");
    expect(md, "an empty list rendered a label with nothing after it").not.toContain("Issues closed");
  });

  // #2817: the renderer prints the number the shared reading gives, so a
  // string entry and a #-prefixed one render alike.
  test("#2817: issue entries written as strings render as the numbers they name", () => {
    writeTestJson({
      updated: "2026-01-01", priorities: [],
      phases: [{ name: "Phase 0", scs: [{ id: "SC-9441", what: "A", done: true }] }],
      session: { number: 1, date: projectStateDay(), summary: "s", suite: "t", issues_created: ["#1675", "1680", 1690] },
      sessions: []
    });
    expect(run()).toContain("Issues opened: #1675, #1680, #1690");
  });

  /**
   * A field that was never written renders nothing — not `#undefined`.
   *
   * Absent and empty reach `issueList` by different routes and the first
   * mutation battery had no case for the first, so `v === undefined` could
   * be changed to `v === null` and stay green while the document grew a
   * line reading `Issues opened: #undefined`.
   */
  test("a session with no issue fields renders no issue lines", () => {
    writeTestJson({
      updated: "2026-01-01", priorities: [],
      phases: [{ name: "Phase 0", scs: [{ id: "SC-9441", what: "A", done: true }] }],
      session: { number: 1, date: projectStateDay(), summary: "s", suite: "t" },
      sessions: []
    });
    const md = run();
    expect(md).not.toContain("Issues opened");
    expect(md).not.toContain("Issues closed");
    expect(md).not.toContain("PRs merged");
    expect(md, "an absent field rendered as the string undefined").not.toContain("undefined");
  });

  /** The control: a NON-empty closed list must still render. */
  test("a session that closed something still says so", () => {
    writeTestJson({
      updated: "2026-01-01", priorities: [],
      phases: [{ name: "Phase 0", scs: [{ id: "SC-9441", what: "A", done: true }] }],
      session: { number: 1, date: projectStateDay(), summary: "s", suite: "t", issues_closed: [1676] },
      sessions: []
    });
    expect(run()).toContain("Issues closed: #1676");
  });

  /**
   * #3004: a session's counts are derived from its own lists. The prose beside
   * them was typed by hand ("19 PRs merged", "19 issues closed"), nothing
   * compared it with the list it summarised, and session 109's "15 armed PRs"
   * was one too many. The renderer now prints each count from its list, and a
   * prose numeral that names a list and disagrees with it refuses the render.
   */
  const counted = (session: Record<string, unknown>, sessions: unknown[] = []) => ({
    updated: "2026-01-01", priorities: [],
    phases: [{ name: "Phase 0", scs: [{ id: "SC-9441", what: "A", done: true }] }],
    session: { number: 7, date: projectStateDay(), summary: "s", suite: "t", ...session },
    sessions,
  });
  const EIGHTEEN = Array.from({ length: 18 }, (_, i) => 2900 + i);

  // #3004, option B: the counted shape starts with the first session that
  // carries `prs_merged`. One written before renders exactly as it always has,
  // so the record committed before #3004 is a render of itself unchanged
  // (`--check`), and the DA writes the next session in the new shape.
  test("#3004: a session with no prs_merged renders its lists as before, with no counts", () => {
    writeTestJson(counted({ issues_created: [1675, 1680], issues_closed: [1676] }));
    const md = run();
    expect(md).toContain("Issues opened: #1675, #1680");
    expect(md).toContain("Issues closed: #1676");
    expect(md).not.toContain("Issues opened (");
    expect(md).not.toContain("PRs merged");
  });

  test("#3004: each count is derived from its list and printed by the renderer, merged pull requests included", () => {
    writeTestJson(counted({ issues_created: [1675, 1680], issues_closed: EIGHTEEN, prs_merged: [3001, "#3002", "3003"] }));
    const md = run();
    expect(md).toContain("Issues opened (2): #1675, #1680");
    expect(md).toContain(`Issues closed (18): ${EIGHTEEN.map(n => `#${n}`).join(", ")}`);
    expect(md).toContain("PRs merged (3): #3001, #3002, #3003");
  });

  test("#3004: a summary saying 19 issues closed beside an 18-entry issues_closed fails the render, naming both, and writes nothing", () => {
    writeTestJson(counted({ issues_closed: [1] }));
    const before = run();
    writeTestJson(counted({ summary: "A long day: 19 issues closed and a release cut.", issues_closed: EIGHTEEN }));
    const r = exec();
    expect(r.status, r.out).toBe(1);
    expect(r.out).toContain("session.summary");
    expect(r.out).toContain('"19 issues closed"');
    expect(r.out).toContain("session.issues_closed lists 18");
    expect(r.out).toContain("nothing was written");
    expect(readFileSync(STATE_MD, "utf-8"), "the markdown was rewritten by a refused render").toBe(before);
  });

  test.each([
    ["suite", { suite: "20 PRs merged (#3001 to #3019); no release.", prs_merged: EIGHTEEN }, "session.suite", '"20 PRs merged"', "session.prs_merged lists 18"],
    ["opened, verb first", { summary: "We opened 3 issues for follow-ups.", issues_created: [1, 2] }, "session.summary", '"opened 3 issues"', "session.issues_created lists 2"],
    ["filed", { summary: "4 issues filed from review.", issues_created: [1, 2] }, "session.summary", '"4 issues filed"', "session.issues_created lists 2"],
    ["pull requests, merged first", { summary: "Merged 2 pull requests.", prs_merged: [5] }, "session.summary", '"Merged 2 pull requests"', "session.prs_merged lists 1"],
  ])("#3004: a disagreeing count is refused wherever it is written: %s", (_label, session, where, said, lists) => {
    writeTestJson(counted(session as Record<string, unknown>));
    const r = exec();
    expect(r.status, r.out).toBe(1);
    expect(r.out).toContain(where);
    expect(r.out).toContain(said);
    expect(r.out).toContain(lists);
  });

  // Review round 1 of PR #3026: the phrasings a total is written in, read
  // as one grammar per list, and a count that names another session is that
  // session's, not this one's.
  test.each([
    ["a word between number and noun", "Closed 19 GitHub issues this session.", '"Closed 19 GitHub issues"'],
    ["passive", "19 issues were closed.", '"19 issues were closed"'],
    ["an adjective first", "19 open issues closed.", '"19 open issues closed"'],
    ["spelled out", "Nineteen issues closed; release cut.", '"Nineteen issues closed"'],
    ["spelled out and passive", "Nineteen issues were closed today.", '"Nineteen issues were closed"'],
    ["the verb as an adjective", "19 closed issues.", '"19 closed issues"'],
  ])("#3004: a disagreeing total is read %s", (_label, summary, said) => {
    writeTestJson(counted({ summary, issues_closed: EIGHTEEN }));
    const r = exec();
    expect(r.status, r.out).toBe(1);
    expect(r.out).toContain(said);
    expect(r.out).toContain("session.issues_closed lists 18");
  });

  test("#3004: merged pull requests are read in the same grammar, perfect and adjectival", () => {
    for (const [summary, said] of [
      ["19 issues were closed and 2 PRs have been merged.", '"2 PRs have been merged"'],
      ["19 merged PRs.", '"19 merged PRs"'],
    ]) {
      writeTestJson(counted({ summary, issues_closed: Array.from({ length: 19 }, (_, i) => 2900 + i), prs_merged: [5] }));
      const r = exec();
      expect(r.status, summary).toBe(1);
      expect(r.out, summary).toContain(said);
      expect(r.out, summary).toContain("session.prs_merged lists 1");
    }
  });

  test("#3004: a count that names another session is that session's, and this session's beside it is still read", () => {
    const NINETEEN = Array.from({ length: 19 }, (_, i) => 2900 + i);
    writeTestJson(counted({ summary: "Session 6 closed 15 issues; this session closed 19 issues.", issues_closed: NINETEEN }));
    expect(exec().status).toBe(0);
    writeTestJson(counted({ summary: "The last session closed 15 issues.", issues_closed: NINETEEN }));
    expect(exec().status).toBe(0);
    // This session's own count in the same sentence is still held to its list.
    writeTestJson(counted({ summary: "Session 6 closed 15 issues; this session closed 20 issues.", issues_closed: NINETEEN }));
    const r = exec();
    expect(r.status, r.out).toBe(1);
    expect(r.out).toContain('"closed 20 issues"');
    expect(r.out).not.toContain('"closed 15 issues"');
  });

  // Review round 2 of PR #3026: a spelled number with a space between tens
  // and unit, and the session a count belongs to read from the session its
  // clause is about, not the first one it mentions.
  test("#3004: \"Twenty one\" is twenty-one, read for agreement and for disagreement", () => {
    writeTestJson(counted({ summary: "Twenty one issues were closed.", issues_closed: Array.from({ length: 21 }, (_, i) => 2900 + i) }));
    expect(exec().status).toBe(0);
    writeTestJson(counted({ summary: "Twenty one issues closed.", issues_closed: Array.from({ length: 20 }, (_, i) => 2900 + i) }));
    const r = exec();
    expect(r.status, r.out).toBe(1);
    expect(r.out).toContain('"Twenty one issues closed"');
    expect(r.out).toContain("session.issues_closed lists 20");
  });

  test.each([
    ["a parenthetical names an earlier session", "Session 7 (follow-up to session 6) closed 20 issues."],
    ["a parenthetical names the previous session", "This session (it builds on the previous session) closed 20 issues."],
    ["an earlier session is what this one builds on", "Building on session 6, this session closed 20 issues."],
    ["an earlier session is a possessive", "Session 7 extended session 6's work and closed 20 issues."],
    ["this session is a possessive after an earlier one", "Building on session 6, this session's agents closed 20 issues."],
    ["another session is named only in an earlier sentence", "Session 6 closed 15 issues. 20 issues were closed."],
  ])("#3004: this session's own total is still read when %s", (_label, summary) => {
    writeTestJson(counted({ summary, issues_closed: Array.from({ length: 19 }, (_, i) => 2900 + i) }));
    const r = exec();
    expect(r.status, r.out).toBe(1);
    expect(r.out).toContain("session.issues_closed lists 19");
  });

  test("#3004: a count the clause gives to another session is still that session's", () => {
    for (const summary of ["In the last session, 15 issues were closed.", "Session 6 closed 15 issues.", "The previous session closed 15 issues."]) {
      writeTestJson(counted({ summary, issues_closed: Array.from({ length: 19 }, (_, i) => 2900 + i) }));
      expect(exec().status, summary).toBe(0);
    }
  });

  test("#3004: in the counted shape a list that is present and empty prints its zero; an absent one prints nothing", () => {
    writeTestJson(counted({ issues_closed: [], prs_merged: [] }));
    const md = run();
    expect(md).toContain("Issues closed (0): none");
    expect(md).toContain("PRs merged (0): none");
    expect(md, "an absent list was printed").not.toContain("Issues opened");
  });

  test("#3004: the archived entry for the same session is read too; an older session's prose is not", () => {
    const same = { date: `${projectStateDay()} session 7`, items: ["Closed 5 issues today."] };
    writeTestJson(counted({ issues_closed: [1, 2] }, [same]));
    const r = exec();
    expect(r.status, r.out).toBe(1);
    expect(r.out).toContain("sessions[0].items[0]");
    expect(r.out).toContain('"Closed 5 issues"');
    // An earlier session's entry is about that session's lists, which this record no longer holds.
    writeTestJson(counted({ issues_closed: [1, 2] }, [{ date: "2026-01-01 session 6", items: ["Closed 5 issues today."] }]));
    expect(exec().status).toBe(0);
  });

  test("#3004: prose that agrees, or names a count with no list to read, renders", () => {
    writeTestJson(counted({ summary: "2 issues closed, 3 PRs merged.", issues_closed: [1, 2], prs_merged: [4, 5, 6] }));
    expect(exec().status).toBe(0);
    // An English number is read for its value, and a part of a count ("3 of the issues") is not a total.
    writeTestJson(counted({ summary: "Twenty-one issues were closed.", issues_closed: Array.from({ length: 21 }, (_, i) => 2900 + i) }));
    expect(exec().status).toBe(0);
    writeTestJson(counted({ summary: "3 of the issues closed were old ones.", issues_closed: EIGHTEEN }));
    expect(exec().status).toBe(0);
    // No `prs_merged`: nothing to compare with, which is the live record's shape until the DA writes one.
    writeTestJson(counted({ summary: "19 PRs merged: the 15 session 109 listed as waiting." }));
    expect(exec().status).toBe(0);
  });

  test("#3004: a prs_merged that is not a list of distinct pull request numbers refuses the render, naming the entry", () => {
    for (const [prs, named] of [
      ["3001,3002", "session.prs_merged is"],
      [[3001, "x"], "session.prs_merged[1]"],
      [[3001, 3001], "session.prs_merged[1] names #3001 again"],
    ] as const) {
      writeTestJson(counted({ prs_merged: prs }));
      const r = exec();
      expect(r.status, JSON.stringify(prs)).toBe(1);
      expect(r.out, JSON.stringify(prs)).toContain(named);
      expect(r.out, JSON.stringify(prs)).toContain("does not have the shape the renderer reads");
    }
  });

  /**
   * #1745 — the three open improvements were written into project-state.json
   * and rendered nowhere. The only thing reading them was a `console.log`
   * inside a passing test, so what nothing could measure was invisible in the
   * document every session is told to read first, while the ladder reported
   * healthy because it scores stage ITEMS and an improvement is not an item.
   */
  /**
   * A VALID ladder. Minimal was enough until the security review of #1812
   * made the renderer run `stageLadderViolations` on `stages` before
   * rendering — so these fixtures must now be stages the validator accepts,
   * which is the right bar: a fixture the real refusal would reject cannot
   * tell anyone what the renderer does with real data.
   */
  const withStages = (improvements: unknown[]) => ({
    updated: "2026-01-01",
    priorities: [],
    phases: [{ name: "Phase 0", scs: [{ id: "SC-9441", what: "A", done: true }] }],
    sessions: [],
    stages: [
      {
        id: "A",
        name: "Write it down",
        goal: "the documents exist and say what they must",
        serves: 1,
        agreed: "2026-10-30 Jason",
        items: [{ id: "A1", what: "a thing", done: true, verify: "true" }],
        retro: { wentWell: ["a thing"], wentPoorly: ["another thing"], improvements },
      },
    ],
  });

  test("an OPEN improvement is rendered, with its mechanism", () => {
    writeTestJson(
      withStages([
        { what: "stop at round three", mechanism: "nothing yet, needs a decision", status: "open", verify: null },
      ]),
    );
    const md = run();

    expect(md).toContain("Outstanding improvements (1)");
    expect(md).toContain("stop at round three");
    // The mechanism, not only the title. "Nothing yet, needs a decision" is
    // a different state from a named mechanism nobody has built, and a line
    // that shows only the title cannot tell a reader which one this is.
    expect(md).toContain("nothing yet, needs a decision");
  });

  test("an improvement with no tracker issue SAYS so, rather than leaving a blank", () => {
    writeTestJson(
      withStages([{ what: "stop at round three", mechanism: "none yet", status: "open", verify: null }]),
    );

    // A blank where a link belongs is indistinguishable from a link nobody
    // noticed — the Silent Default Substitution this file already guards
    // against for the issue lists.
    expect(run()).toContain("not on the tracker");
  });

  test("an improvement WITH an issue renders the reference instead", () => {
    writeTestJson(
      withStages([{ what: "stop at round three", mechanism: "none yet", status: "open", verify: null, issue: 1745 }]),
    );
    const md = run();

    expect(md).toContain("#1745");
    expect(md, "it is on the tracker, so the absence notice must not fire too").not.toContain(
      "not on the tracker",
    );
  });

  test("an IN-PLACE improvement is not rendered — this section is what is outstanding", () => {
    writeTestJson(
      // Its own command, not item A1's `"true"`: the ladder refuses two proofs
      // sharing one (#2236), and the render would then refuse the whole plan.
      withStages([{ what: "already enforced", mechanism: "a test", status: "in-place", verify: "test -n enforced" }]),
    );
    const md = run();

    // The control. Without it the section is satisfied by a renderer that
    // lists every improvement, which would make the count meaningless on a
    // ladder where thirteen of sixteen are done.
    expect(md).not.toContain("Outstanding improvements");
    expect(md).not.toContain("already enforced");
  });

  test("a malformed ladder REFUSES, rather than rendering whatever is there", () => {
    // Security review of #1812. `projectStateViolations` has no `stages`
    // branch, so teaching this renderer to read `state.stages` had it
    // consuming a structure nothing on this path validated.
    writeTestJson(
      withStages([{ what: "x", mechanism: "none yet", status: "open", verify: null, issue: 0 }]),
    );
    const r = exec();

    // `issue: 0` reads as a link and resolves to nothing. The refusal for
    // it already existed in `stageLadderViolations` and this script never
    // called it, so the renderer would have printed `#0` and the
    // OPEN_WITHOUT_ISSUE ratchet would have counted the improvement as
    // filed — a ratchet satisfied by malformed data.
    expect(r.status, `the renderer accepted an invalid issue number:\n${r.out}`).toBe(1);
    expect(r.out).toContain("stage ladder the renderer cannot trust");
    expect(r.out, "and it names what to fix").toContain("issue");
  });

  test("CONTROL: the same ladder with a VALID issue number renders", () => {
    // Without this row the refusal above is satisfied by a renderer that
    // rejects every ladder, which is also what a broken validator call
    // produces — and that would have been invisible, because the four rows
    // above would then be failing for the same reason.
    writeTestJson(
      withStages([{ what: "x", mechanism: "none yet", status: "open", verify: null, issue: 1745 }]),
    );
    expect(run()).toContain("#1745");
  });

  test("no stages at all renders NO section, not an empty heading", () => {
    writeTestJson({
      updated: "2026-01-01",
      priorities: [],
      phases: [{ name: "Phase 0", scs: [{ id: "SC-9441", what: "A", done: true }] }],
      sessions: [],
    });

    // A project with no ladder is a real state and the renderer must not
    // refuse it or print a heading over nothing.
    expect(run()).not.toContain("Outstanding improvements");
  });

  test("promote-only: spec [x] promotes SC, spec [ ] does not demote", () => {
    writeFileSync(join(SPECS_DIR, "test-promote.md"), `- [x] SC-9441: promoted\n- [ ] SC-9442: still open in spec`);
    writeTestJson({
      updated: "2026-01-01", priorities: [],
      phases: [{ name: "Phase 0", scs: [
        { id: "SC-9441", what: "Should promote", done: false },
        { id: "SC-9442", what: "Should stay done", done: true }
      ]}],
      sessions: []
    });
    run();
    const json = JSON.parse(readFileSync(STATE_JSON, "utf-8"));
    const scs = json.phases[0].scs;
    expect(scs.find((s: any) => s.id === "SC-9441").done).toBe(true);
    expect(scs.find((s: any) => s.id === "SC-9442").done).toBe(true);
    rmSync(join(SPECS_DIR, "test-promote.md"));
  });

  test("is idempotent", () => {
    const first = run();
    const second = run();
    expect(first).toBe(second);
  });

  // Was "sessions capped at 3" asserting Day 1 and Day 3 present and Day 4
  // absent — the three OLDEST. That is the behaviour that made PROJECT-STATE.md
  // show ancient history while every appended session stayed invisible, and the
  // test locked it in. Inverted rather than deleted: the cap is still 3, but it
  // must be the three most recent, because this file is the session handoff
  // AGENTS.md tells the next session to read first.
  test("sessions capped at 3, newest first", () => {
    writeTestJson({
      updated: "2026-01-01", priorities: [],
      phases: [],
      sessions: [
        { date: "Day 1", items: ["a"] },
        { date: "Day 2", items: ["b"] },
        { date: "Day 3", items: ["c"] },
        { date: "Day 4", items: ["d"] },
        { date: "Day 5", items: ["e"] }
      ]
    });
    const md = run();
    expect(md).toContain("Day 5");
    expect(md).toContain("Day 4");
    expect(md).toContain("Day 3");
    expect(md).not.toContain("Day 2");
    expect(md).not.toContain("Day 1");
    // Newest must lead, not merely be present.
    expect(md.indexOf("Day 5")).toBeLessThan(md.indexOf("Day 3"));
  });

  test("updates SC count in notes after sync", () => {
    writeTestJson({
      updated: "2026-01-01",
      priorities: [],
      notes: "Session 11 — stuff happened.\nSuite: 1264 pass, 0 fail. 28/56 SCs done.\nMore stuff.",
      phases: [
        { name: "Phase 0", scs: [
          { id: "SC-9441", what: "A", done: true },
          { id: "SC-9442", what: "B", done: true },
          { id: "SC-9443", what: "C", done: false }
        ]}
      ],
      sessions: []
    });
    run();
    const json = JSON.parse(readFileSync(STATE_JSON, "utf-8"));
    // After sync, notes should say 2/3 SCs done (two done out of three)
    expect(json.notes).toContain("2/3 SCs done");
    expect(json.notes).not.toContain("28/56 SCs done");
    // Preserve surrounding text
    expect(json.notes).toContain("Session 11");
    expect(json.notes).toContain("More stuff.");
  });

  test("appends SC count to notes when no pattern exists", () => {
    writeTestJson({
      updated: "2026-01-01",
      priorities: [],
      notes: "Session 11 — no counts here.",
      phases: [
        { name: "Phase 0", scs: [
          { id: "SC-9441", what: "A", done: true },
          { id: "SC-9442", what: "B", done: false }
        ]}
      ],
      sessions: []
    });
    run();
    const json = JSON.parse(readFileSync(STATE_JSON, "utf-8"));
    expect(json.notes).toContain("Suite:");
    expect(json.notes).toContain("1/2 SCs done");
    // Original text preserved
    expect(json.notes).toContain("Session 11 — no counts here.");
  });

  test("appends SC count when notes field is absent", () => {
    writeTestJson({
      updated: "2026-01-01",
      priorities: [],
      phases: [
        { name: "Phase 0", scs: [
          { id: "SC-9441", what: "A", done: true }
        ]}
      ],
      sessions: []
    });
    run();
    const json = JSON.parse(readFileSync(STATE_JSON, "utf-8"));
    expect(json.notes).toContain("Suite:");
    expect(json.notes).toContain("1/1 SCs done");
  });

  test("refuses when project-state.json is missing but PROJECT-STATE.md is not (#354)", () => {
    // This used to assert a clean exit and the words "not found", which was
    // the behaviour #354 changed. A project with no state file and a project
    // that LOST one exited 0 with the same line — and in this repo, where a
    // pre-commit hook renders the artifact every commit and AGENTS.md tells
    // the next session to read it first, the second case meant the hook had
    // quietly stopped maintaining a file people are told to trust, while
    // saying "skipping".
    //
    // The distinction is the presence of the rendered output, so deleting
    // the source here — with PROJECT-STATE.md still on disk — is now the
    // refusing case. The skip case has no markdown either, and is covered in
    // test/project-state-shape.test.ts against a temp directory.
    //
    // #1135: this delete used to land on the checkout's own
    // `project-state.json`, which is where the ABSENT readings came from. It
    // is the temp root's copy now, so no backup is needed — but the file is
    // rebuilt anyway, because later tests in this describe share the root.
    //
    // The refusal needs PROJECT-STATE.md PRESENT and its source gone, so the
    // markdown is rendered here rather than inherited from whichever test ran
    // last — order-dependence is how this case would quietly stop testing
    // the refusal and start testing the skip.
    writeTestJson({ updated: "2026-01-01", priorities: [], phases: [], sessions: [] });
    run();
    expect(existsSync(STATE_MD)).toBe(true);
    const backup = readFileSync(STATE_JSON, "utf-8");
    rmSync(STATE_JSON);
    try {
      const r = exec(5000);
      expect(r.status).not.toBe(0);
      expect(r.out).toContain("outlived its source");
    } finally {
      writeFileSync(STATE_JSON, backup);
    }
  });

  // ── #572: the handoff shows the newest sessions, wherever they were written ──

  /**
   * Every fixture here plants the newest entry at `sessions[0]`, which is
   * where the DA actually wrote session 48 and where the old renderer could
   * not see it. A fixture that appends instead passes under the bug, which
   * is the whole reason this one does not.
   */
  function withSessions(sessions: Array<{ date: string; items: string[] }>) {
    writeTestJson({
      updated: "2026-01-01",
      notes: "",
      priorities: [],
      phases: [],
      sessions,
    });
    return run();
  }

  test("SC-1960: the newest session is rendered from the FRONT of the array", () => {
    const md = withSessions([
      { date: "2026-10-17 session 48", items: ["the newest, written first in the array"] },
      { date: "2026-10-01 session 40", items: ["older"] },
      { date: "2026-10-02 session 41", items: ["older still, but later in the array"] },
    ]);
    expect(md, "the newest session did not reach the handoff").toContain("the newest, written first in the array");

    // And it is FIRST, because the file is read top-down by the next
    // session and a correct entry buried under two older ones is the same
    // failure one step smaller.
    expect(md.indexOf("session 48")).toBeLessThan(md.indexOf("session 41"));
    expect(md.indexOf("session 41")).toBeLessThan(md.indexOf("session 40"));
  });

  test("SC-1961: the position in the array decides nothing", () => {
    // The same three entries in three orders must render identically. The
    // old renderer gives three different answers, and only one of them is
    // right — which is what "it just trusted a position" means.
    const entries = [
      { date: "2026-10-17 newest", items: ["c"] },
      { date: "2026-10-02 middle", items: ["b"] },
      { date: "2026-10-01 oldest", items: ["a"] },
    ];
    const a = withSessions([entries[0]!, entries[1]!, entries[2]!]);
    const b = withSessions([entries[2]!, entries[1]!, entries[0]!]);
    const c = withSessions([entries[1]!, entries[0]!, entries[2]!]);
    expect(b).toBe(a);
    expect(c).toBe(a);
    // …and the agreement is not three empty renders.
    expect(a).toContain("newest");
  });

  test("SC-1962: a fourth, older session is dropped and an undated one is named", () => {
    const md = withSessions([
      { date: "2026-10-17 d", items: ["d"] },
      { date: "2026-10-16 c", items: ["c"] },
      { date: "2026-10-15 b", items: ["b"] },
      { date: "2026-10-14 a", items: ["a"] },
    ]);
    expect(md).toContain("2026-10-15 b");
    expect(md, "the fourth-newest session was rendered, so the limit does nothing").not.toContain("2026-10-14 a");

    // An entry with no ISO date cannot be ordered, so it is never rendered.
    // Silence would make it indistinguishable from one that is merely old,
    // so the run says so by name.
    writeTestJson({
      updated: "2026-01-01",
      notes: "",
      priorities: [],
      phases: [],
      sessions: [
        { date: "someday", items: ["unorderable"] },
        { date: "2026-10-17 d", items: ["d"] },
      ],
    });
    const { status, out } = exec();
    expect(status, out).toBe(0);
    expect(out, "an unorderable entry was ranked without saying so").toContain("someday");
    expect(out).toContain("no ISO date");

    // Ranked below the dated entry, NOT dropped. A project whose dates are
    // all free-form must still get a handoff — excluding them would mean
    // fixing this bug by producing an empty file, which is worse than the
    // bug. Its position is the only thing that changes.
    const md2 = readFileSync(STATE_MD, "utf-8");
    expect(md2).toContain("unorderable");
    expect(md2.indexOf("2026-10-17 d")).toBeLessThan(md2.indexOf("someday"));
  });

  test("SC-1963: the run names the sessions it rendered, not just that it wrote", () => {
    // `rewrote PROJECT-STATE.md` was true on every run that dropped session
    // 48. A reader who sees yesterday's date in this line knows at once.
    writeTestJson({
      updated: "2026-01-01",
      notes: "",
      priorities: [],
      phases: [],
      sessions: [{ date: "2026-10-17 session 48", items: ["x"] }],
    });
    const { status, out } = exec();
    expect(status, out).toBe(0);
    expect(out).toContain("rendered 1 of 1 session(s)");
    expect(out, "the summary does not say which session reached the file").toContain("2026-10-17");
  });
});

// #2801 (piece 1 of the split): the writer stamps the span a session covers.
// `base` is origin/main when the session first appears; `written_at` is the
// instant. A later check reads a span as (previous base, base].
describe("update-project-state: the session stamp (#2801)", () => {
  // Each case spawns bun up to four times; the default 5s is too tight under a loaded suite.
  const it = (name: string, fn: () => void) => test(name, fn, 30000);
  const BASE_SHA = /^[0-9a-f]{40}$/;
  let t: ProjectStateTempRoot;
  let g: TempRootGit;
  let origin: string;

  const record = (number: number, extra: Record<string, unknown> = {}) => ({
    updated: "2026-01-01",
    notes: "",
    priorities: [],
    phases: [],
    sessions: [{ date: "2026-10-17 session 48", items: ["x"] }],
    session: { number, date: projectStateDay(), summary: "s", suite: "green", ...extra },
  });
  const put = (state: unknown) => writeFileSync(join(t.root, "project-state.json"), JSON.stringify(state, null, 2));
  const read = () => JSON.parse(readFileSync(join(t.root, "project-state.json"), "utf-8"));
  const run = (...args: string[]) => {
    const r = spawnSync("bun", [t.script, ...args], { cwd: t.root, encoding: "utf-8", timeout: 20000 });
    return { status: r.status ?? 1, out: (r.stdout ?? "") + (r.stderr ?? "") };
  };

  beforeEach(() => {
    t = makeProjectStateTempRoot("ps-stamp-");
    g = gitInitTempRoot(t.root);
    put(record(10));
    expect(run().status).toBe(0); // render the committed pair
    const head = g.commit("session 10");
    // origin/main is a commit the test chose, deliberately not HEAD.
    writeFileSync(join(t.root, "other.txt"), "x");
    origin = g.commit("origin side");
    g.setOriginMain(origin);
    g.git("reset", "-q", "--hard", head);
  });
  afterEach(() => t?.cleanup());

  it("a session new against HEAD is stamped with origin/main and the instant", () => {
    put(record(11));
    const before = Date.now();
    const r = run();
    expect(r.status, r.out).toBe(0);
    const s = read().session;
    expect(s.base, "base is not origin/main").toBe(origin);
    expect(s.base).toMatch(BASE_SHA);
    expect(s.base, "base was read from HEAD, not origin/main").not.toBe(g.git("rev-parse", "HEAD"));
    const at = Date.parse(s.written_at);
    expect(Number.isNaN(at), `written_at ${s.written_at} is not an instant`).toBe(false);
    expect(at).toBeGreaterThanOrEqual(before - 1000);
    expect(at).toBeLessThanOrEqual(Date.now() + 1000);
  });

  it("an ambient GIT_DIR pointing elsewhere does not redirect the stamp's git reads", () => {
    put(record(11));
    const r = spawnSync("bun", [t.script], {
      cwd: t.root,
      encoding: "utf-8",
      timeout: 20000,
      env: { ...process.env, GIT_DIR: join(t.root, "no-such-repo", ".git") },
    });
    expect(r.status, (r.stdout ?? "") + (r.stderr ?? "")).toBe(0);
    expect(read().session.base, "an ambient GIT_DIR redirected the stamp").toBe(origin);
  });

  it("a session HEAD already carries is not stamped", () => {
    put(record(10));
    const r = run();
    expect(r.status, r.out).toBe(0);
    expect(read().session.base).toBeUndefined();
    expect(read().session.written_at).toBeUndefined();
  });

  it("a stamp is never overwritten, by this run or the next", () => {
    put(record(11, { base: "a".repeat(40), written_at: "2026-11-01T00:00:00.000Z" }));
    expect(run().status).toBe(0);
    expect(read().session.base).toBe("a".repeat(40));
    expect(read().session.written_at).toBe("2026-11-01T00:00:00.000Z");

    put(record(11));
    run();
    const first = read().session;
    g.setOriginMain(g.git("rev-parse", "HEAD")); // origin/main moves
    run();
    expect(read().session, "a second run restamped the session").toEqual(first);
  });

  it("a stamp carried from HEAD onto a new session number is restamped", () => {
    const carried = { base: "a".repeat(40), written_at: "2026-11-01T00:00:00.000Z" };
    put(record(11, carried));
    g.commit("session 11 stamped");
    put(record(12, carried));
    const r = run();
    expect(r.status, r.out).toBe(0);
    expect(read().session.base, "session 12 kept session 11's span").toBe(origin);
    expect(read().session.written_at).not.toBe(carried.written_at);
  });

  it("a carried stamp is dropped, not kept, when origin/main does not resolve", () => {
    const carried = { base: "a".repeat(40), written_at: "2026-11-01T00:00:00.000Z" };
    put(record(11, carried));
    g.commit("session 11 stamped");
    g.git("update-ref", "-d", "refs/remotes/origin/main");
    put(record(12, carried));
    const r = run();
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain("UNMEASURED");
    expect(read().session.base).toBeUndefined();
    expect(read().session.written_at).toBeUndefined();
  });

  it("a null or malformed stamp is reported UNMEASURED, not kept as a span", () => {
    put(record(11, { base: null, written_at: null }));
    const r = run();
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain("UNMEASURED");
    expect(r.out).toContain("not a commit and an instant");
    // Cleared, so the new session is stamped afresh rather than keeping a non-measurement (round 4).
    expect(read().session.base).toBe(origin);
    expect(read().session.written_at).toMatch(/^\d{4}-/);
  });

  it("a malformed edit of a session HEAD already stamps is put back from HEAD", () => {
    const stamp = { base: "a".repeat(40), written_at: "2026-11-01T00:00:00.000Z" };
    put(record(11, stamp));
    g.commit("session 11 stamped");
    put(record(11, { base: null, written_at: null }));
    expect(run().status).toBe(0);
    expect(read().session.base).toBe(stamp.base);
    expect(read().session.written_at).toBe(stamp.written_at);
  });

  it("a half stamp on a session HEAD already stamps is completed from HEAD, not persisted", () => {
    const stamp = { base: "a".repeat(40), written_at: "2026-11-01T00:00:00.000Z" };
    put(record(11, stamp));
    g.commit("session 11 stamped");
    put(record(11, { base: stamp.base }));
    expect(run().status).toBe(0);
    expect(read().session.written_at).toBe(stamp.written_at);
  });

  it("a session HEAD already stamps, rewritten with no stamp, gets HEAD's span back", () => {
    const stamp = { base: "a".repeat(40), written_at: "2026-11-01T00:00:00.000Z" };
    put(record(11, stamp));
    g.commit("session 11 stamped");
    put(record(11));
    expect(run().status).toBe(0);
    expect(read().session.base).toBe(stamp.base);
    expect(read().session.written_at).toBe(stamp.written_at);
  });

  it("a stamp this session wrote on an earlier uncommitted run keeps its first instant", () => {
    // HEAD has session 10 stamped with origin's sha, the same base the new session will take.
    put(record(10, { base: origin, written_at: "2026-11-01T00:00:00.000Z" }));
    g.commit("session 10 stamped");
    put(record(11));
    expect(run().status).toBe(0);
    const first = read().session;
    expect(first.base).toBe(origin);
    run();
    expect(read().session, "a second run moved the first-write instant").toEqual(first);
  });

  it("a null session does not crash the writer", () => {
    put({ ...record(11), session: null });
    const r = run();
    expect(r.status, r.out).toBe(0);
  });

  it("a stamped session whose HEAD record cannot be read is reported UNMEASURED, not silently kept", () => {
    const bare = makeProjectStateTempRoot("ps-stamp-bare2-");
    try {
      const stamp = { base: "a".repeat(40), written_at: "2026-11-01T00:00:00.000Z" };
      writeFileSync(join(bare.root, "project-state.json"), JSON.stringify(record(11, stamp), null, 2));
      const r = spawnSync("bun", [bare.script], { cwd: bare.root, encoding: "utf-8", timeout: 20000 });
      const out = (r.stdout ?? "") + (r.stderr ?? "");
      expect(r.status, out).toBe(0);
      expect(out).toContain("UNMEASURED");
      expect(JSON.parse(readFileSync(join(bare.root, "project-state.json"), "utf-8")).session.base).toBe(stamp.base);
    } finally {
      bare.cleanup();
    }
  });

  it("--check writes nothing, so it stamps nothing", () => {
    put(record(11));
    const bytes = readFileSync(join(t.root, "project-state.json"), "utf-8");
    run("--check");
    expect(readFileSync(join(t.root, "project-state.json"), "utf-8"), "--check changed the record").toBe(bytes);
  });

  it("a root git cannot read is reported UNMEASURED and left unstamped, not refused", () => {
    // No repository at all: the stamp has no HEAD to compare with.
    const bare = makeProjectStateTempRoot("ps-stamp-bare-");
    try {
      writeFileSync(join(bare.root, "project-state.json"), JSON.stringify(record(11), null, 2));
      const r = spawnSync("bun", [bare.script], { cwd: bare.root, encoding: "utf-8", timeout: 20000 });
      const out = (r.stdout ?? "") + (r.stderr ?? "");
      expect(r.status, out).toBe(0);
      expect(out).toContain("UNMEASURED");
      expect(JSON.parse(readFileSync(join(bare.root, "project-state.json"), "utf-8")).session.base).toBeUndefined();
    } finally {
      bare.cleanup();
    }
  });

  it("no origin/main is UNMEASURED, and no written_at is stamped alone", () => {
    g.git("update-ref", "-d", "refs/remotes/origin/main");
    put(record(11));
    const r = run();
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain("UNMEASURED");
    expect(read().session.base).toBeUndefined();
    expect(read().session.written_at, "a half stamp: written_at without base").toBeUndefined();
  });

  it("half a stamp is named and dropped, never completed or written", () => {
    put(record(11, { base: "a".repeat(40) }));
    const r = run();
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain("only one of base and written_at");
    expect(read().session.written_at, "the writer completed a half stamp").toBeUndefined();
    expect(read().session.base, "the writer persisted half a stamp").toBeUndefined();
  });

  it("the record is read relative to the root, and a record past 1 MiB still reads", () => {
    // `git show` through spawnSync's default 1 MiB buffer reports ENOBUFS (Bun: status 0, `error` set; Node: status null).
    const big = record(10);
    (big.sessions as { date: string; items: string[] }[])[0]!.items = ["x".repeat(1_200_000)];
    put(big);
    g.commit("a large record");
    put({ ...big, session: record(11).session });
    const r = run();
    expect(r.status, r.out.slice(0, 500)).toBe(0);
    expect(read().session.base).toBe(origin);
  });

  it("a root inside a larger repository reads its own record, not the top level's", () => {
    // The top level carries a project-state.json at session 11; the root (a subdirectory) is at 10.
    const sub = join(t.root, "pkg");
    mkdirSync(join(sub, "scripts"), { recursive: true });
    symlinkSync(join(REPO, "lib"), join(sub, "lib"));
    symlinkSync(join(REPO, "node_modules"), join(sub, "node_modules"));
    cpSync(t.script, join(sub, "scripts", "update-project-state.ts"));
    writeFileSync(join(t.root, "project-state.json"), JSON.stringify(record(11)));
    writeFileSync(join(sub, "project-state.json"), JSON.stringify(record(10)));
    g.commit("nested");
    writeFileSync(join(sub, "project-state.json"), JSON.stringify(record(11)));
    const r = spawnSync("bun", [join(sub, "scripts", "update-project-state.ts")], { cwd: sub, encoding: "utf-8", timeout: 20000 });
    expect(r.status, (r.stdout ?? "") + (r.stderr ?? "")).toBe(0);
    expect(JSON.parse(readFileSync(join(sub, "project-state.json"), "utf-8")).session.base, "read the top level's record").toBe(origin);
  });
});


describe("update-project-state: --new-session (#4092)", () => {
  // Each case spawns bun a few times against a scratch git repository.
  const it = (name: string, fn: () => void) => test(name, fn, 30000);
  let t: ProjectStateTempRoot;
  let g: TempRootGit;
  let origin: string;
  let c0: string;
  let aSha: string;
  const today = projectStateDay();
  /** The first instant of today in the state file's zone. Found, not computed from an offset, so DST does not matter. */
  let midnight = 0;
  const MIN = 60_000;
  const A_AT = () => midnight - 30 * MIN; // 23:30 yesterday in New York, already tomorrow in UTC while New York is on EST or EDT
  const B_AT = () => midnight + 10 * MIN; // the first merge of today
  const C_AT = () => midnight + 90 * MIN;
  const yesterday = () => projectStateDay(new Date(midnight - 1));
  /**
   * `2026-12-08 05:10Z = 2026-12-08 00:10 America/New_York`, spelled out here so the script's formatter is not the oracle.
   * UTC-INTENTIONAL: the UTC half of the pair is the point, the New York half is passed in.
   */
  const pair = (at: number, nyDay: string, nyClock: string) => `${new Date(at).toISOString().slice(0, 10)} ${new Date(at).toISOString().slice(11, 16)}Z = ${nyDay} ${nyClock} America/New_York`;
  const aPair = () => pair(A_AT(), yesterday(), "23:30");
  const bPair = () => pair(B_AT(), today, "00:10");
  const cPair = () => pair(C_AT(), today, "01:30");

  const put = (state: unknown) => writeFileSync(join(t.root, "project-state.json"), JSON.stringify(state, null, 2));
  const read = () => JSON.parse(readFileSync(join(t.root, "project-state.json"), "utf-8"));
  /** #4160: a `gh` that answers from files in the temp root, first on PATH, so the run never reaches GitHub. */
  const ghEnv = (): NodeJS.ProcessEnv => ({ ...process.env, PATH: `${join(t.root, "fakebin")}:${process.env.PATH}`, FAKE_GH_DIR: join(t.root, "fakegh") });
  /** The committer date, as GitHub spells it (`Z`), of the first-parent commit on the fixture's origin/main that merged PR `pr`; null when none did. */
  const committerDateOf = (pr: number): string | null => {
    const lines = g.git("log", "--first-parent", "--format=%cI%x1f%s", "refs/remotes/origin/main").split("\n");
    const hit = lines.find(l => new RegExp(`\\(#${pr}\\)\\s*$|^[^\\x1f]*\\x1fMerge pull request #${pr} `).test(l));
    return hit === undefined ? null : new Date(hit.split("\x1f")[0]!).toISOString().replace(".000Z", "Z");
  };
  /** #5000: PR `pr`'s final head commit as the fake `gh pr view` reports it (40 hex digits). */
  const headOf = (pr: number): string => String(pr).padStart(40, "0");
  /** What GitHub records PR `pr` closed: `closes` are this repository's issues, `other` another repository's. */
  const fakePr = (pr: number, closes: number[], other: number[] = [], title?: string, mergedAt?: string | null) => {
    const refs = [
      ...closes.map(n => ({ number: n, url: `https://github.com/o/r/issues/${n}` })),
      ...other.map(n => ({ number: n, url: `https://github.com/o/other/issues/${n}` })),
    ];
    // #4797: GitHub's mergedAt. Unless a case says otherwise it is the PR's commit's committer date; `null` leaves the field out (GitHub gave none).
    const at = mergedAt === undefined ? committerDateOf(pr) : mergedAt;
    // #5000: the PR's final head commit, which `gh run list --commit` is asked about.
    writeFileSync(join(t.root, "fakegh", `pr-${pr}.json`), JSON.stringify({ url: `https://github.com/o/r/pull/${pr}`, headRefOid: headOf(pr), closingIssuesReferences: refs, ...(title === undefined ? {} : { title }), ...(at === null ? {} : { mergedAt: at }) }));
    // #4683: a closed issue is CLOSED on GitHub unless a case says otherwise with `fakeIssue`.
    for (const n of closes) if (!existsSync(join(t.root, "fakegh", `issue-${n}.json`))) fakeIssue(n, "CLOSED");
  };
  /** #4683: the current state GitHub reports for issue `n`, answered to `gh issue view <n> --json state`. */
  const fakeIssue = (n: number, state: "OPEN" | "CLOSED") => writeFileSync(join(t.root, "fakegh", `issue-${n}.json`), JSON.stringify({ state }));
  /** #5000: what `gh run list --workflow release.yml` answers; a case that writes none leaves the release runs unreadable. */
  const fakeReleaseRuns = (runs: Array<{ databaseId: number; headBranch: string; conclusion: string; createdAt: string }>) =>
    writeFileSync(join(t.root, "fakegh", "runs-release.yml.json"), JSON.stringify(runs.map(r => ({ ...r, event: "push", url: `https://github.com/o/r/actions/runs/${r.databaseId}` }))));
  /** #5000: what `gh run list --commit <headOf(pr)>` answers: the workflow runs on PR `pr`'s head commit, with their attempt numbers. */
  const fakeCi = (pr: number, runs: Array<{ workflowName: string; attempt: number; conclusion: string }>) =>
    writeFileSync(join(t.root, "fakegh", `ci-${headOf(pr)}.json`), JSON.stringify(runs.map((r, i) => ({ ...r, event: "pull_request", databaseId: 9000 + pr * 10 + i }))));
  /** First-parent commits added after the fixture's origin/main, which then moves to the last; HEAD stays where it was. */
  const landOnOrigin = (commits: Array<[message: string, at: number]>): string[] => {
    const head = g.git("rev-parse", "HEAD");
    g.git("reset", "-q", "--hard", origin);
    const shas = commits.map(([message, at]) => commitAt(message, at));
    g.setOriginMain(shas[shas.length - 1]!);
    g.git("reset", "-q", "--hard", head);
    return shas;
  };
  const run = (...args: string[]) => {
    const r = spawnSync("bun", [t.script, ...args], { cwd: t.root, encoding: "utf-8", timeout: 20000, env: ghEnv() });
    return { status: r.status ?? 1, out: (r.stdout ?? "") + (r.stderr ?? "") };
  };
  const runMutant = (from: string, to: string, ...args: string[]) => {
    const src = readFileSync(t.script, "utf-8");
    expect(src.split(from).length - 1, `the mutant's target ${JSON.stringify(from)} must appear exactly once`).toBe(1);
    const path = join(t.root, "scripts", "mutant.ts");
    writeFileSync(path, src.replace(from, to));
    const r = spawnSync("bun", [path, ...args], { cwd: t.root, encoding: "utf-8", timeout: 20000, env: ghEnv() });
    return { status: r.status ?? 1, out: (r.stdout ?? "") + (r.stderr ?? "") };
  };
  /** A commit whose committer date is `at`: what GitHub stamps on a squash merge. */
  const commitAt = (message: string, at: number): string => {
    const iso = new Date(at).toISOString();
    const env: Record<string, string | undefined> = { ...process.env, GIT_AUTHOR_DATE: iso, GIT_COMMITTER_DATE: iso };
    for (const k of ["GIT_DIR", "GIT_INDEX_FILE", "GIT_WORK_TREE", "GIT_COMMON_DIR"]) delete env[k];
    const r = spawnSync("git", ["-C", t.root, "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", message], { encoding: "utf-8", env });
    if (r.status !== 0) throw new Error(`git commit exited ${r.status}: ${r.stdout}${r.stderr}`);
    return g.git("rev-parse", "HEAD");
  };

  beforeEach(() => {
    let m = Date.now() - 36 * 60 * MIN;
    m -= m % (15 * MIN);
    while (projectStateDay(new Date(m)) !== today) m += 15 * MIN;
    midnight = m;
    t = makeProjectStateTempRoot("ps-newsession-");
    g = gitInitTempRoot(t.root);
    c0 = commitAt("base of session 10", midnight - 3 * 24 * 60 * MIN);
    // Session 10 is an older day's, stamped at c0. The markdown only has to exist.
    put({
      updated: "2026-01-01",
      notes: "",
      priorities: [],
      phases: [],
      sessions: [{ date: "2026-01-01 session 10 (earlier work)", items: ["earlier"] }],
      session: { number: 10, date: "2026-01-01", summary: "earlier", suite: "green", base: c0, written_at: new Date(midnight - 3 * 24 * 60 * MIN).toISOString() },
    });
    writeFileSync(join(t.root, "PROJECT-STATE.md"), "old\n");
    const head = g.commit("session 10");
    // #4160: a keyword in a commit message is what GitHub did NOT link ("Fixes #99" below), so it must not count.
    aSha = commitAt("Add a (#101)", A_AT());
    commitAt("Fix b (#102)\n\nFixes #99\nCloses hornjason/other#7", B_AT());
    origin = commitAt("Third (#103)\n\nresolves #98", C_AT());
    g.setOriginMain(origin);
    g.git("reset", "-q", "--hard", head);
    // After the reset and untracked, so no commit above carries them. The fake answers `gh pr view <N> --json …` from $FAKE_GH_DIR/pr-<N>.json and fails for a PR it was not given.
    mkdirSync(join(t.root, "fakebin"), { recursive: true });
    mkdirSync(join(t.root, "fakegh"), { recursive: true });
    writeFileSync(
      join(t.root, "fakebin", "gh"),
      // #5000: `gh run list --workflow W` answers runs-W.json and `--commit S` answers ci-S.json; a file it was not given fails like a gh that cannot read.
      '#!/bin/sh\nif [ "$1" = run ] && [ "$2" = list ]; then\n  k=""; shift 2\n  while [ $# -gt 0 ]; do case "$1" in --workflow) k="runs-$2";; --commit) k="ci-$2";; esac; shift; done\n  if [ -n "$k" ] && [ -f "$FAKE_GH_DIR/$k.json" ]; then cat "$FAKE_GH_DIR/$k.json"; exit 0; fi\n  echo "fake gh: no answer for run list $k" >&2; exit 1\nfi\nf="$FAKE_GH_DIR/$1-$3.json"\nif { [ "$1" = pr ] || [ "$1" = issue ]; } && [ "$2" = view ] && [ -f "$f" ]; then cat "$f"; else echo "fake gh: no answer for $*" >&2; exit 1; fi\n',
      { mode: 0o755 },
    );
    fakePr(101, []);
    fakePr(102, [55], [7]);
    fakePr(103, [56]);
  });
  afterEach(() => t?.cleanup());

  it("writes session N+1 with the PRs after the previous base, the issues they close and both merge times", () => {
    const r = run("--new-session");
    expect(r.status, r.out).toBe(0);
    const s = read();
    expect(s.session.number).toBe(11);
    expect(s.session.date).toBe(today);
    expect(s.session.prs_merged, "oldest first, the state commit (no PR number) left out").toEqual([101, 102, 103]);
    expect(s.session.issues_closed, "another repository's #7 is not this one's close").toEqual([55, 56]);
    expect(s.session.base, "stamped by the writer's own stamp").toBe(origin);
    expect(s.sessions).toHaveLength(2);
    expect(s.sessions[1].date, "the previous entry is kept").toContain("session 10");
    const entry = s.sessions[0];
    expect(entry.date).toBe(`${today} session 11 (${SESSION_PLACEHOLDER})`);
    const merged: string = entry.items.find((i: string) => i.startsWith("MERGED:"));
    expect(merged, "a MERGED item").toBeDefined();
    expect(merged).toContain(`#101 ${aPair()}`);
    expect(merged).toContain(`#102 ${bPair()}`);
    expect(merged).toContain(`#103 ${cPair()}`);
    const first: string = entry.items.find((i: string) => i.startsWith("FIRST MERGE:"));
    expect(first, "a FIRST MERGE item").toBeDefined();
    expect(first).toContain(`the first merge of ${today} is PR #102 at ${bPair()}`);
    expect(first, "the PR subject is free text that countViolations would read as a session count").not.toContain("Fix b");
    expect(first).toContain(`the last merge of ${yesterday()} is PR #101 at ${aPair()}`);
    expect(readFileSync(join(t.root, "PROJECT-STATE.md"), "utf-8"), "the markdown is rendered with the entry").toContain(`session 11 (${SESSION_PLACEHOLDER})`);
  });

  it("#4797: a merge's time is GitHub's mergedAt, not the commit's committer date, so a :59 commit lands in GitHub's minute", () => {
    // Committer date hh:mm:59; GitHub's mergedAt is the next minute (#4639: 16:59:59Z vs 17:00:00Z).
    landOnOrigin([["Late minute (#104)", C_AT() + 90 * MIN - 1000]]);
    const mergedAt = new Date(C_AT() + 90 * MIN).toISOString().replace(".000Z", "Z");
    fakePr(104, [], [], undefined, mergedAt);
    const r = run("--new-session");
    expect(r.status, r.out).toBe(0);
    const merged: string = read().sessions[0].items.find((i: string) => i.startsWith("MERGED:"));
    expect(merged, "GitHub's minute").toContain(`#104 ${pair(C_AT() + 90 * MIN, today, "03:00")}`);
    expect(merged, "never the committer date's minute").not.toContain(pair(C_AT() + 90 * MIN - 60_000, today, "02:59"));
  });

  it("#4797: a PR whose mergedAt cannot be read is named as unread, never given the commit's date", () => {
    fakePr(102, [55], [7], undefined, null);
    const r = run("--new-session");
    expect(r.status, r.out).toBe(0);
    const s = read();
    const merged: string = s.sessions[0].items.find((i: string) => i.startsWith("MERGED:"));
    expect(merged).toContain("#102 (merge time unread)");
    expect(merged, "the commit's date is not a fallback").not.toContain(bPair());
    expect(merged, "the other PRs keep their times").toContain(`#103 ${cPair()}`);
    const first: string = s.sessions[0].items.find((i: string) => i.startsWith("FIRST MERGE:"));
    expect(first, "the unread PR is named by the clause, since the first timed merge is #103").toContain("#102");
    expect(first).toContain("could not be read from GitHub");
    expect(r.out, "the run's output says it too").toContain("#102");
  });

  it("when nothing has merged today yet, FIRST MERGE says so and still names the last merge of the day before", () => {
    g.setOriginMain(aSha);
    const r = run("--new-session");
    expect(r.status, r.out).toBe(0);
    const s = read();
    expect(s.session.prs_merged).toEqual([101]);
    const first: string = s.sessions[0].items.find((i: string) => i.startsWith("FIRST MERGE:"));
    expect(first).toContain(`no merge on ${today} yet`);
    expect(first).toContain(`the last merge of ${yesterday()} is PR #101 at ${aPair()}`);
    expect(first).not.toContain("the first merge of");
  });

  it("a PR subject holding a count phrase, or two commits for one PR, still leave a record the next run accepts", () => {
    const head = g.git("rev-parse", "HEAD");
    g.git("reset", "-q", "--hard", origin);
    commitAt("Triage 2 issues closed as duplicates (#102)", B_AT() + MIN);
    origin = commitAt("Handle 2 PRs merged out of order (#103)", C_AT() + MIN);
    g.setOriginMain(origin);
    g.git("reset", "-q", "--hard", head);
    expect(run("--new-session").status).toBe(0);
    const s = read();
    expect(s.session.prs_merged, "#102 and #103 each appear once").toEqual([101, 102, 103]);
    const again = run("--check");
    expect(again.out, "no count phrase from a subject reaches the record").not.toContain("states a session count");
  });

  it("a (#0) subject and a `Fixes #0` body are no PR and no issue, so the record passes the writer's own shape check", () => {
    const head = g.git("rev-parse", "HEAD");
    g.git("reset", "-q", "--hard", origin);
    origin = commitAt("Tidy docs (#0)\n\nFixes #0", C_AT() + MIN);
    g.setOriginMain(origin);
    g.git("reset", "-q", "--hard", head);
    expect(run("--new-session").status).toBe(0);
    const s = read();
    expect(s.session.prs_merged).toEqual([101, 102, 103]);
    expect(s.session.issues_closed).toEqual([55, 56]);
  });

  it("#4160: issues_closed is what GitHub records the PRs closed, not a keyword in a commit message or the `(#issue) (#pr)` subject shape", () => {
    const head = g.git("rev-parse", "HEAD");
    g.git("reset", "-q", "--hard", origin);
    // "--fix (#4066)" is a loose word before a number; GitHub linked nothing for #104, and #105 closes #57 with a body keyword no squash message carries.
    commitAt("Audit refuses the write flags without --fix (#4066) (#104)", C_AT() + MIN);
    origin = commitAt("Plain subject (#105)", C_AT() + 2 * MIN);
    g.setOriginMain(origin);
    g.git("reset", "-q", "--hard", head);
    fakePr(104, []);
    fakePr(105, [57]);
    const r = run("--new-session");
    expect(r.status, r.out).toBe(0);
    const s = read();
    expect(s.session.prs_merged).toEqual([101, 102, 103, 104, 105]);
    expect(s.session.issues_closed, "55 and 56 and 57 are GitHub's; 99 and 98 are commit keywords it did not link, 4066 is a loose word, 7 is another repository's").toEqual([55, 56, 57]);
  });

  it("#4160: when gh cannot say what a PR closed the run refuses and writes nothing, not a short list", () => {
    rmSync(join(t.root, "fakegh", "pr-103.json"));
    const before = readFileSync(join(t.root, "project-state.json"), "utf-8");
    const r = run("--new-session");
    expect(r.status, r.out).toBe(1);
    expect(r.out).toContain("gh could not say which issues PR #103 closed");
    expect(readFileSync(join(t.root, "project-state.json"), "utf-8")).toBe(before);
  });

  it("#4683: an issue a PR closed that is OPEN again is left out of issues_closed and named in the summary line with its PR and the word reopened", () => {
    fakePr(102, [55, 58], [7]);
    fakeIssue(58, "OPEN");
    const r = run("--new-session");
    expect(r.status, r.out).toBe(0);
    expect(read().session.issues_closed, "58 is OPEN at write time").toEqual([55, 56]);
    expect(r.out).toContain("#58 closed by PR #102 was reopened and is left out of issues_closed");
  });

  it("#4683: a reopened issue two PRs both closed is named once, against the first PR", () => {
    fakePr(102, [55, 58], [7]);
    fakePr(103, [56, 58]);
    fakeIssue(58, "OPEN");
    const r = run("--new-session");
    expect(r.status, r.out).toBe(0);
    expect(read().session.issues_closed).toEqual([55, 56]);
    expect(r.out.split("#58 closed by PR").length - 1, r.out).toBe(1);
    expect(r.out).toContain("#58 closed by PR #102 was reopened");
  });

  it("#4683 MUTANT: without the seen-issues set a reopened issue two PRs closed is named twice", () => {
    fakePr(102, [55, 58], [7]);
    fakePr(103, [56, 58]);
    fakeIssue(58, "OPEN");
    const m = runMutant("if (closed.includes(n) || seenIssues.has(n)) continue;", "if (closed.includes(n)) continue;", "--new-session");
    expect(m.status, m.out).toBe(0);
    expect(m.out.split("#58 closed by PR").length - 1, "the mutant names it twice").toBe(2);
  });

  it("#4683: when gh cannot say an issue's state the run refuses and writes nothing, never leaves it out or lists it silently", () => {
    rmSync(join(t.root, "fakegh", "issue-56.json"));
    const before = readFileSync(join(t.root, "project-state.json"), "utf-8");
    const r = run("--new-session");
    expect(r.status, r.out).toBe(1);
    expect(r.out).toContain("gh could not say whether issue #56 is still closed");
    expect(readFileSync(join(t.root, "project-state.json"), "utf-8")).toBe(before);
  });

  it("#4683 MUTANT: with the state read skipped the reopened #58 is listed", () => {
    fakePr(102, [55, 58], [7]);
    fakeIssue(58, "OPEN");
    const m = runMutant('if (state === "OPEN")', 'if (false)', "--new-session");
    expect(m.status, m.out).toBe(0);
    expect(read().session.issues_closed, "the mutant lists 58").toEqual([55, 58, 56]);
  });

  it("#4683 MUTANT: with the left-out issue dropped from the summary line it is named nowhere", () => {
    fakePr(102, [55, 58], [7]);
    fakeIssue(58, "OPEN");
    const m = runMutant("newSessionReopened.push(`#${n} closed by", "void (`#${n} closed by", "--new-session");
    expect(m.status, m.out).toBe(0);
    expect(m.out).not.toContain("reopened");
  });

  it("#4160 MUTANT: without the repository check another repository's #7 is listed as closed", () => {
    // The real script's reading of the same input is the first test's [55, 56]. The mutant reads #7's state too (#4683), so it is answered.
    fakeIssue(7, "CLOSED");
    const m = runMutant("if (ref.url === `${repoUrl}/issues/${ref.number}` && ref.number > 0)", "if (ref.number > 0)", "--new-session");
    expect(m.status, m.out).toBe(0);
    expect(read().session.issues_closed, "the mutant lists 7").toEqual([55, 7, 56]);
  });

  it("#4276: a PR merged with a merge commit is listed with its title, its closed issues, and a commit matching neither form is named as left out", () => {
    const [, , direct] = landOnOrigin([
      ["Merge pull request #104 from o/feat-d\n\nAdd d title", C_AT() + 10 * MIN],
      ["Merge pull request #105 from o/feat-e", C_AT() + 20 * MIN],
      ["direct push to main", C_AT() + 30 * MIN],
    ]);
    fakePr(104, [57]);
    fakePr(105, [58], [], "Title from the PR for e");
    const r = run("--new-session");
    expect(r.status, r.out).toBe(0);
    const s = read();
    expect(s.session.prs_merged, "oldest first, squash and merge-commit PRs together").toEqual([101, 102, 103, 104, 105]);
    expect(s.session.issues_closed, "the closing-references read serves the merge-commit PRs too").toEqual([55, 56, 57, 58]);
    expect(r.out, "the body's first line is the subject").toContain("#104 Add d title");
    expect(r.out, "an empty body falls back to the PR's own title").toContain("#105 Title from the PR for e");
    expect(r.out, "named, never dropped silently").toContain(`left out`);
    expect(r.out).toContain(`${direct!.slice(0, 8)} direct push to main`);
    expect(s.sessions[0].items.find((i: string) => i.startsWith("MERGED:"))).toContain("5 PRs");
  });

  it("#4276: only the commit matching neither form (the fixture's bare 'session 10' state commit) is named as left out; squash PRs are not", () => {
    const r = run("--new-session");
    expect(r.status, r.out).toBe(0);
    const line = r.out.split("\n").find(l => l.includes("left out"));
    expect(line, r.out).toBeDefined();
    expect(line).toContain("session 10");
    expect(line, "a squash PR is counted, not left out").not.toContain("Add a");
    expect(line).toContain("1 first-parent commit(s)");
  });

  it("#4276 MUTANT: without the merge-commit form a merge-commit PR is left out of prs_merged", () => {
    landOnOrigin([["Merge pull request #104 from o/feat-d\n\nAdd d title", C_AT() + 10 * MIN]]);
    fakePr(104, [57]);
    const before = read();
    const m = runMutant("/^Merge pull request #(\\d+) from \\S+/", "/^NEVER MATCHES (\\d+)/", "--new-session");
    expect(m.status, m.out).toBe(0);
    expect(read().session.prs_merged, "the mutant drops it").toEqual([101, 102, 103]);
    put(before); // the same input again, for the real script
    expect(run("--new-session").status).toBe(0);
    expect(read().session.prs_merged, "the real script lists 104").toEqual([101, 102, 103, 104]);
  });

  it("#4160: an unknown flag, --help included, prints usage and exits non-zero without reading or writing state", () => {
    const before = readFileSync(join(t.root, "project-state.json"), "utf-8");
    const md = readFileSync(join(t.root, "PROJECT-STATE.md"), "utf-8");
    for (const flag of ["--help", "--bogus"]) {
      const r = run(flag);
      expect(r.status, `${flag}: ${r.out}`).toBe(1);
      expect(r.out).toContain("usage: bun scripts/update-project-state.ts");
      expect(r.out, "refused before the state was read: a read would have said something about the record").toContain("nothing was read or written");
      expect(readFileSync(join(t.root, "project-state.json"), "utf-8")).toBe(before);
      expect(readFileSync(join(t.root, "PROJECT-STATE.md"), "utf-8")).toBe(md);
    }
    const ok = run("--check", "--bogus");
    expect(ok.status, "a known flag beside an unknown one still refuses").toBe(1);
    expect(ok.out).toContain("unknown argument: --bogus");
  });

  it("#4160: --skip-tests, which the sync hook and the pre-commit hook pass, is still accepted", () => {
    // This fixture's session is dated 2026-01-01, so a run that reaches the state refuses on the dating: past argv, which is the point.
    const r = run("--skip-tests");
    expect(r.out).not.toContain("unknown argument");
    expect(r.out, "the run read the state, so the flag was accepted").toContain("A session is dated the day it is written");
  });

  it("#4160 MUTANT: with the refusal exit set to 0 an unknown flag no longer refuses", () => {
    expect(run("--bogus").status).toBe(1);
    const m = runMutant("export const PROJECT_STATE_REFUSE_EXIT = 1;", "export const PROJECT_STATE_REFUSE_EXIT = 0;", "--bogus");
    expect(m.status, m.out).toBe(0);
  });

  it("--check refuses the placeholder heading and passes once the writer has written it", () => {
    expect(run("--new-session").status).toBe(0);
    const refused = run("--check");
    expect(refused.status, refused.out).toBe(1);
    expect(refused.out, "refused for the placeholder, not for a stale markdown").toContain(SESSION_PLACEHOLDER);
    expect(refused.out).not.toContain("differs from a render");
    const s = read();
    s.sessions[0].date = `${today} session 11 (three PRs after midnight)`;
    s.session.summary = "three PRs";
    s.session.suite = "green";
    put(s);
    expect(run().status).toBe(0); // re-render
    const ok = run("--check");
    expect(ok.status, ok.out).toBe(0);
  });

  /** #5000: a release run `ago` minutes before the first instant of today, as GitHub spells a createdAt. */
  const runAt = (id: number, tag: string, conclusion: string, ago: number) => ({ databaseId: id, headBranch: tag, conclusion, createdAt: new Date(midnight - ago * MIN).toISOString().replace(".000Z", "Z") });
  const DAY = 24 * 60;
  /** The entry `--new-session` made, with the writer's own words filled in and `hand` added; re-rendered, so only the narrative can fail `--check`. */
  const finishSession = (hand: string[]) => {
    const s = read();
    s.sessions[0].date = `${today} session 11 (three PRs after midnight)`;
    s.session.summary = "three PRs";
    s.session.suite = "green";
    s.sessions[0].items.push(...hand);
    put(s);
    expect(run().status, "re-render").toBe(0);
  };

  it("#5000: --new-session also writes the PR count, the merge times in New York, the release runs and CI's first-attempt result as generated items", () => {
    fakeReleaseRuns([runAt(50589652840, "v7.7.73", "success", 1 * DAY), runAt(50369593772, "v7.7.72", "success", 9 * DAY)]);
    fakeCi(101, [{ workflowName: "test", attempt: 1, conclusion: "success" }, { workflowName: "ai-review", attempt: 1, conclusion: "success" }]);
    fakeCi(102, [{ workflowName: "test", attempt: 3, conclusion: "success" }, { workflowName: "ai-review", attempt: 1, conclusion: "success" }]);
    // #103 is given no CI answer: its first-attempt line is unread, never guessed.
    const r = run("--new-session");
    expect(r.status, r.out).toBe(0);
    const items: string[] = read().sessions[0].items;
    const item = (label: string): string => {
      const hit = items.find(i => i.startsWith(label));
      expect(hit, `a generated ${label} item`).toBeDefined();
      return hit!;
    };
    expect(item("PR COUNT:")).toBe("PR COUNT: 3 PRs merged: #101, #102, #103.");
    const times = item("MERGE TIMES:");
    expect(times).toContain("America/New_York");
    expect(times).toContain(`#101 ${yesterday()} 23:30`);
    expect(times).toContain(`#102 ${today} 00:10`);
    expect(times).toContain(`#103 ${today} 01:30`);
    const releases = item("RELEASES:");
    expect(releases).toContain("v7.7.73");
    expect(releases).toContain("run 50589652840");
    expect(releases).toContain("success");
    expect(releases, "a run before the previous session's base is another session's").not.toContain("v7.7.72");
    const ci = item("CI FIRST ATTEMPT:");
    expect(ci).toContain("#101 passed first time on its final head commit");
    expect(ci).toContain("#102 re-run 2 times");
    expect(ci).toContain("#103 unread");
  });

  it("#5000: a release run GitHub could not give is written as unread, never as none", () => {
    // No release runs answer at all: the fake gh fails the call.
    const r = run("--new-session");
    expect(r.status, r.out).toBe(0);
    const releases: string = read().sessions[0].items.find((i: string) => i.startsWith("RELEASES:"));
    expect(releases).toContain("unread");
    expect(releases, "unread is not 'no release'").not.toContain("no release");
    expect(r.out, "the run's output says it too").toContain("release runs");
    fakeReleaseRuns([]);
    g.git("checkout", "-q", "--", "project-state.json", "PROJECT-STATE.md");
    const again = run("--new-session");
    expect(again.status, again.out).toBe(0);
    const none: string = read().sessions[0].items.find((i: string) => i.startsWith("RELEASES:"));
    expect(none, "a readable empty list is a different statement").toContain("no release.yml run");
  });

  it("#5000: --check refuses a hand-written narrative item holding a run id, and points to the generated item", () => {
    expect(run("--new-session").status).toBe(0);
    finishSession(["The 7.7.73 release (run 50589652840) published after the merge."]);
    const refused = run("--check");
    expect(refused.status, refused.out).toBe(1);
    expect(refused.out).toContain("run id");
    expect(refused.out, "it names the generated item that holds it").toContain("RELEASES:");
  });

  it("#5000: --check also refuses a hand-written PR count, clock time or first-attempt claim", () => {
    for (const [said, names] of [
      ["Three PRs merged before noon.", "PR COUNT:"],
      ["Everything landed at 14:05.", "MERGE TIMES:"],
      ["CI passed on the first attempt for each.", "CI FIRST ATTEMPT:"],
      ["The test job was re-run twice.", "CI FIRST ATTEMPT:"],
    ] as const) {
      g.git("checkout", "-q", "--", "project-state.json", "PROJECT-STATE.md");
      expect(run("--new-session").status, said).toBe(0);
      finishSession([said]);
      const refused = run("--check");
      expect(refused.status, `${said}: ${refused.out}`).toBe(1);
      expect(refused.out, said).toContain(names);
    }
  });

  it("#5000: --check refuses retry wording, and a hand-written item that only opens with a generated label", () => {
    for (const [said, names] of [
      ["The CI job needed a retry.", "CI FIRST ATTEMPT:"],
      ["RELEASES: published as run 50589652840.", "RELEASES:"],
      ["PR COUNT: also the checks were re-run twice.", "CI FIRST ATTEMPT:"],
      ["MERGE TIMES: three PRs merged before noon.", "PR COUNT:"],
    ] as const) {
      g.git("checkout", "-q", "--", "project-state.json", "PROJECT-STATE.md");
      expect(run("--new-session").status, said).toBe(0);
      finishSession([said]);
      const refused = run("--check");
      expect(refused.status, `${said}: ${refused.out}`).toBe(1);
      expect(refused.out, said).toContain(names);
    }
  });

  it("#5000: a themes-only narrative passes --check, and so does an entry the older writer made", () => {
    expect(run("--new-session").status).toBe(0);
    // A file position (a.ts:12:34) is not a clock time, and a bare "rerun" with no CI word is not a CI claim.
    finishSession(["THEME: the review loop got cheaper once the state tool wrote what it can read (see lib/x.ts:12:34).", "THEME: a rerun of the migration script was skipped."]);
    const ok = run("--check");
    expect(ok.status, ok.out).toBe(0);
    // An entry with no PR COUNT item was written by hand or by the older writer: its times and run ids are history, not held to this rule.
    const s = read();
    s.sessions[0].items = s.sessions[0].items.filter((i: string) => !i.startsWith("PR COUNT:")).concat("The run 50589652840 published at 14:05.");
    put(s);
    expect(run().status).toBe(0);
    const legacy = run("--check");
    expect(legacy.status, legacy.out).toBe(0);
  });

  it("#5000 MUTANT: without the run-id refusal --check passes an item holding a run id", () => {
    expect(run("--new-session").status).toBe(0);
    finishSession(["The 7.7.73 release (run 50589652840) published after the merge."]);
    expect(run("--check").status).toBe(1);
    const m = runMutant("const RUN_ID_CLAIM = ", "const RUN_ID_CLAIM = /(?!)/; const RUN_ID_UNUSED = ", "--check");
    expect(m.status, m.out).toBe(0);
  });

  it("a second --new-session on the same day refuses and writes nothing", () => {
    expect(run("--new-session").status).toBe(0);
    const before = readFileSync(join(t.root, "project-state.json"), "utf-8");
    const r = run("--new-session");
    expect(r.status, r.out).toBe(1);
    expect(r.out).toContain("already recorded");
    expect(readFileSync(join(t.root, "project-state.json"), "utf-8")).toBe(before);
  });

  it("refuses when the newest session carries no base to start from", () => {
    const s = read();
    delete s.session.base;
    delete s.session.written_at;
    put(s);
    const before = readFileSync(join(t.root, "project-state.json"), "utf-8");
    const r = run("--new-session");
    expect(r.status, r.out).toBe(1);
    expect(r.out).toContain("base");
    expect(readFileSync(join(t.root, "project-state.json"), "utf-8")).toBe(before);
  });

  it("MUTANT: with the refusal exit set to 0 the second run no longer refuses", () => {
    expect(run("--new-session").status).toBe(0);
    expect(run("--new-session").status).toBe(1);
    const m = runMutant("export const PROJECT_STATE_REFUSE_EXIT = 1;", "export const PROJECT_STATE_REFUSE_EXIT = 0;", "--new-session");
    expect(m.status, m.out).toBe(0);
  });

  it("MUTANT: reading the merge day in UTC names the 23:30 New York merge as the first of today", () => {
    const m = runMutant("const MERGE_DAY_ZONE = PROJECT_STATE_ZONE;", 'const MERGE_DAY_ZONE = "UTC";', "--new-session");
    expect(m.status, m.out).toBe(0);
    const first: string = read().sessions[0].items.find((i: string) => i.startsWith("FIRST MERGE:"));
    expect(first, "the mutant picks #101: the UTC day is today at 23:30 New York").toContain("is PR #101");
  });

  it("MUTANT: without the placeholder check --check passes an entry nobody wrote", () => {
    expect(run("--new-session").status).toBe(0);
    expect(run("--check").status).toBe(1);
    const m = runMutant("const placeholderProblems = sessionPlaceholderViolations(parsed as ProjectState);", "const placeholderProblems: string[] = [];", "--check");
    expect(m.status, m.out).toBe(0);
  });
});
