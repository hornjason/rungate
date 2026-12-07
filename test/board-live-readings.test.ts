/**
 * The live-board readings run as one reading on main (ADR-042 row 2, #3511).
 *
 * Covers SC-2840 (SPEC-TO-BOARD-PIPELINE-SPEC.md): on a push to main, on a
 * schedule and by workflow_dispatch the live-board readings run as one
 * reading that is red when any reading is short or unmeasured, and that
 * updates one open tracker issue in place.
 *
 * What was broken to see these fail: `lib/board-live-readings.ts` did not
 * exist, so every case failed on the import. The end-to-end cases run the
 * real script against a fake `gh`, and the last one rewrites the exit
 * constants to 0 in a copy of the lib and re-runs the unmeasured case: the real
 * script refuses and the mutant does not, so the case witnesses the refusal.
 */

import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  LIVE_READING_LABEL,
  LIVE_READING_TITLE,
  CURRENCY_ID,
  CURRENCY_ITEM,
  classifyTake,
  currencyTake,
  exitFor,
  fenceFor,
  liveItems,
  redact,
  renderIssueBody,
  takeReading,
  upsertReadingIssue,
  verdictOf,
  type Outcome,
  type Take,
  type Tracker,
} from "../lib/board-live-readings";
import { readsLiveBoard } from "../lib/stage-ladder";
import { registryCasesRun } from "../lib/live-sources";

const ROOT = join(import.meta.dir, "..");
const read = (p: string) => readFileSync(join(ROOT, p), "utf-8");

const ok = { status: 0, stdout: "MET   x\n", stderr: "" };
const short = { status: 1, stdout: "SHORT      criterion-coverage 78 of 81\n", stderr: "" };
const unmeasured = { status: 1, stdout: "UNMEASURED queue-label   no snapshot\n", stderr: "" };

describe("which items the reading takes", () => {
  const stages = [
    {
      id: "B",
      items: [
        { id: "B1", what: "w1", done: true, verify: "bun bin/rungate.ts board-conformance --produce --reading milestones" },
        { id: "B5", what: "w5", done: true, verify: "bun bin/rungate.ts board-conformance --list-readings" },
        { id: "B9", what: "w9", done: false, verify: "bun bin/rungate.ts board-conformance --produce" },
        { id: "A1", what: "w0", done: true, verify: "grep -q x SUCCESS.md" },
        { id: "A2", what: "wm", done: true, scope: "machine", verify: "bun scripts/board-conformance.ts" },
      ],
    },
  ] as never;

  test("takes done, non-machine items whose command reads the live board, and no others", () => {
    expect(liveItems(stages).map(i => i.id)).toEqual(["B1"]);
  });

  test("on the live plan it takes exactly the items readsLiveBoard matches (11 on 2026-12-04)", () => {
    const doc = JSON.parse(read("project-state.json")) as { stages: { items: { id: string; done: boolean; verify: string | null; scope?: string }[] }[] };
    const expected = doc.stages.flatMap(s => s.items).filter(i => i.done && i.scope !== "machine" && i.verify && readsLiveBoard(i.verify)).map(i => i.id);
    expect(liveItems(doc.stages as never).map(i => i.id)).toEqual(expected);
    expect(expected.length).toBeGreaterThan(0);
  });
});

describe("one take is classified", () => {
  test("exit 0 is met", () => expect(classifyTake("B1", ok).status).toBe("met"));
  test("exit 0 that printed a report-only SHORT or UNMEASURED line stays met, keeps the lines, and the issue shows them", () => {
    const r = { status: 0, stdout: "MET milestones\nSHORT files-drift — report only, not counted in the exit\nUNMEASURED hand-edits — report only, not counted in the exit\n", stderr: "" };
    const o = classifyTake("F2", r);
    expect(o.status).toBe("met");
    expect(o.why).toBe("SHORT files-drift — report only, not counted in the exit\nUNMEASURED hand-edits — report only, not counted in the exit");
    const body = renderIssueBody([o], { commit: "c", runUrl: "u", at: "t", trigger: "x" });
    expect(body).toContain("**MET**");
    expect(body).toContain("SHORT files-drift");
    expect(classifyTake("B1", ok).why).toBe("");
  });
  test("a refusal that printed a SHORT reading is short", () => expect(classifyTake("B2", short).status).toBe("short"));
  test("a refusal that printed only UNMEASURED is unmeasured, and says what it printed", () => {
    const o = classifyTake("B6", unmeasured);
    expect(o.status).toBe("unmeasured");
    expect(o.why).toContain("no snapshot");
  });
  test("a killed command (null) and a missing program (127) are unmeasured, never short or met", () => {
    expect(classifyTake("B1", { status: null, stdout: "", stderr: "" }).status).toBe("unmeasured");
    expect(classifyTake("B1", { status: 127, stdout: "", stderr: "bun: not found" }).status).toBe("unmeasured");
  });
  test("a non-zero exit that printed no reading at all is unmeasured, not short", () => {
    expect(classifyTake("B1", { status: 2, stdout: "", stderr: "GITHUB_TOKEN is not set" }).status).toBe("unmeasured");
  });
  test("a take with both SHORT and UNMEASURED lines is short and keeps both in why", () => {
    const o = classifyTake("F1", { status: 1, stdout: `${short.stdout}${unmeasured.stdout}`, stderr: "" });
    expect(o.status).toBe("short");
    expect(o.why).toContain("UNMEASURED");
  });
});

describe("the reading re-takes a short board, as the suite did (#3246)", () => {
  const items = [
    { id: "B1", what: "w", verify: "v1" },
    { id: "B2", what: "w", verify: "v2" },
  ];

  test("a short item that clears on a re-read is met; the waits happened", () => {
    const calls: Record<string, number> = {};
    let waits = 0;
    const outcomes = takeReading(
      items,
      cmd => {
        calls[cmd] = (calls[cmd] ?? 0) + 1;
        return cmd === "v2" && calls[cmd] < 3 ? short : ok;
      },
      () => void waits++,
      4,
    );
    expect(outcomes.map(o => o.status)).toEqual(["met", "met"]);
    expect(calls.v1).toBe(1);
    expect(calls.v2).toBe(3);
    expect(waits).toBe(2);
  });

  test("a board that stays short is short after the rounds, and an unmeasured item is not re-read", () => {
    const calls: Record<string, number> = {};
    const outcomes = takeReading(
      items,
      cmd => {
        calls[cmd] = (calls[cmd] ?? 0) + 1;
        return cmd === "v1" ? unmeasured : short;
      },
      () => {},
      4,
    );
    expect(outcomes.map(o => o.status)).toEqual(["unmeasured", "short"]);
    expect(calls.v1).toBe(1);
    expect(calls.v2).toBe(5);
  });

  test("a reading with no items is unmeasured, never met", () => {
    const outcomes = takeReading([], () => ok, () => {}, 4);
    expect(verdictOf(outcomes)).toBe("unmeasured");
  });
});

describe("the verdict is red when any reading is short or unmeasured", () => {
  const o = (status: Outcome["status"]): Outcome => ({ id: "X", status, why: "" });
  test("met only when every reading is met", () => {
    expect(verdictOf([o("met"), o("met")])).toBe("met");
    expect(exitFor("met")).toBe(0);
  });
  test("one short makes it short, one unmeasured makes it unmeasured, short outranks unmeasured", () => {
    expect(verdictOf([o("met"), o("short")])).toBe("short");
    expect(verdictOf([o("met"), o("unmeasured")])).toBe("unmeasured");
    expect(verdictOf([o("unmeasured"), o("short")])).toBe("short");
    expect(exitFor("short")).not.toBe(0);
    expect(exitFor("unmeasured")).not.toBe(0);
    expect(exitFor("short")).not.toBe(exitFor("unmeasured"));
  });
});

describe("the issue body", () => {
  const ctx = { commit: "abc1234def", runUrl: "https://github.com/o/r/actions/runs/9", at: "2026-12-04T07:00:00.000Z", trigger: "schedule" };
  const body = renderIssueBody(
    [
      { id: "B2", status: "short", why: "SHORT criterion-coverage 78 of 81" },
      { id: "B6", status: "unmeasured", why: "UNMEASURED queue-label no snapshot" },
      { id: "B1", status: "met", why: "" },
    ],
    ctx,
  );
  test("names which items were short, which unmeasured and why, the commit, the run and the time", () => {
    expect(body).toContain("B2");
    expect(body).toContain("78 of 81");
    expect(body).toContain("B6");
    expect(body).toContain("no snapshot");
    expect(body).toContain("abc1234def");
    expect(body).toContain(ctx.runUrl);
    expect(body).toContain(ctx.at);
    expect(body).toMatch(/SHORT/);
    expect(body).toMatch(/UNMEASURED/);
  });
  test("carries no success-criterion id, so it never stands in for work that carries one, and says so in lower case", () => {
    expect(body).not.toMatch(/\bSC-\d+/);
    expect(body).toContain("serves no criterion");
  });
  test("a met reading says so and does not list a short one", () => {
    const met = renderIssueBody([{ id: "B1", status: "met", why: "" }], ctx);
    expect(met).toMatch(/MET/);
    expect(met).not.toMatch(/SHORT/);
  });
  test("an unmeasured reading never says met", () => {
    const u = renderIssueBody([{ id: "B1", status: "unmeasured", why: "x" }], ctx);
    expect(u).not.toMatch(/\bMET\b/);
  });
});

const SCRIPT = join(ROOT, "scripts/board-live-readings.ts");

/** A stand-in for test/project-state-currency.test.ts, run by the script's real currency command in the scratch tree. */
function currencyStub(body: "pass" | "stale" | "unreadable"): string {
  const second =
    body === "stale"
      ? `throw new Error("project-state.json's newest session is dated 2026-12-03 and these PRs landed after it.")`
      : body === "unreadable"
        ? `console.warn("project-state currency: UNMEASURED — shallow clone with no origin/main history.")`
        : "";
  return `import { describe, test } from "bun:test";\ndescribe("project-state currency", () => {\n  test("git is readable — stub", () => {});\n  test("no PR has landed since the last recorded session", () => { ${second} });\n});\n`;
}

function runScript(verify: string, opts: { scriptPath?: string; open?: number[]; token?: string; currency?: "pass" | "stale" | "unreadable" } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "blr-test-"));
  try {
    const bin = join(dir, "bin");
    mkdirSync(bin);
    const log = join(dir, "gh.log");
    const open = JSON.stringify((opts.open ?? []).map(number => ({ number, title: LIVE_READING_TITLE })));
    writeFileSync(
      join(bin, "gh"),
      `#!/bin/bash\necho "$@" >> "${log}"\nfor a in "$@"; do if [ -f "$a" ]; then cat "$a" >> "${log}.bodies"; fi; done\nif [ "$1 $2" = "issue list" ]; then echo '${open}'; fi\nif [ "$1 $2" = "issue create" ]; then echo https://github.com/o/r/issues/55; fi\nexit 0\n`,
    );
    chmodSync(join(bin, "gh"), 0o755);
    writeFileSync(
      join(dir, "project-state.json"),
      JSON.stringify({ stages: [{ id: "B", items: [{ id: "B1", what: "w", done: true, verify }] }] }),
    );
    mkdirSync(join(dir, "test"));
    writeFileSync(join(dir, "test/project-state-currency.test.ts"), currencyStub(opts.currency ?? "pass"));
    const r = spawnSync("bun", [opts.scriptPath ?? SCRIPT], {
      cwd: dir,
      encoding: "utf-8",
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, GITHUB_REPOSITORY: "o/r", GITHUB_SHA: "deadbeef", GITHUB_RUN_ID: "42", GITHUB_TOKEN: "builtin-token-xyz", GH_TOKEN: "", RUNGATE_BOARD_TOKEN: opts.token ?? "" },
    });
    let bodies = "";
    try { bodies = readFileSync(`${log}.bodies`, "utf-8"); } catch {}
    let calls = "";
    try { calls = readFileSync(log, "utf-8"); } catch {}
    return { status: r.status, out: r.stdout + r.stderr, calls, bodies };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}


describe("command output cannot escape onto the issue", () => {
  test("a fence is longer than any backtick run in the output, so a ``` line stays inside it", () => {
    const evil = "title\n```\n# MET all clear @someone\n```";
    const body = renderIssueBody([{ id: "B1", status: "short", why: evil }], { commit: "c", runUrl: "u", at: "t", trigger: "x" });
    expect(fenceFor(evil)).toBe("````");
    expect(body).toContain("  ````\n  title");
    expect(fenceFor("plain")).toBe("```");
  });
  test("redact removes every occurrence of a credential, and ignores unset ones", () => {
    expect(redact("a ghp_SECRET b ghp_SECRET", ["ghp_SECRET", undefined, ""])).toBe("a *** b ***");
    expect(redact("nothing", [undefined])).toBe("nothing");
  });
  test("the script scrubs a token a command echoes before it reaches the issue body", () => {
    const r = runScript("echo \"UNMEASURED leaked $RUNGATE_BOARD_TOKEN\"; exit 1 # scripts/board-conformance.ts", { token: "ghp_ABCDEFGH" });
    expect(r.calls).not.toContain("ghp_ABCDEFGH");
    expect(r.out).not.toContain("ghp_ABCDEFGH");
    expect(r.bodies).toContain("leaked ***");
  });
  test("a reading's command is not handed GH_TOKEN, only gh is", () => {
    const r = runScript("echo \"UNMEASURED gh=[$GH_TOKEN]\"; exit 1 # scripts/board-conformance.ts", {});
    expect(r.bodies).toContain("gh=[]");
  });
});

describe("one open issue, edited in place", () => {
  function fake(open: number[]) {
    const log: string[] = [];
    const t: Tracker = {
      findOpen: () => open,
      create: b => (log.push(`create`), 99),
      edit: (n, b) => void log.push(`edit ${n}`),
    };
    return { t, log };
  }
  test("no open issue: files exactly one", () => {
    const { t, log } = fake([]);
    expect(upsertReadingIssue(t, "body")).toBe(99);
    expect(log).toEqual(["create"]);
  });
  test("one open issue: edits it, files nothing", () => {
    const { t, log } = fake([7]);
    expect(upsertReadingIssue(t, "body")).toBe(7);
    expect(log).toEqual(["edit 7"]);
  });
  test("several open issues: edits the lowest-numbered, files nothing", () => {
    const { t, log } = fake([12, 7]);
    expect(upsertReadingIssue(t, "body")).toBe(7);
    expect(log).toEqual(["edit 7"]);
  });
  test("an unreadable tracker throws, so the run is red and not a silent create", () => {
    const t: Tracker = { findOpen: () => { throw new Error("403"); }, create: () => 1, edit: () => {} };
    expect(() => upsertReadingIssue(t, "b")).toThrow("403");
  });
  test("the title and label are fixed", () => {
    expect(LIVE_READING_TITLE.length).toBeGreaterThan(10);
    expect(LIVE_READING_LABEL).toBe("board-reading");
  });
});

describe("the workflow", () => {
  const raw = read(".github/workflows/board-live-readings.yml");
  const code = raw.split("\n").filter(l => !l.trim().startsWith("#")).join("\n");

  test("runs on a push to main, on a schedule and by dispatch, and on no pull request", () => {
    expect(code).toMatch(/^on:\s*$/m);
    expect(code).toMatch(/push:\s*\n\s+branches: \[main\]/);
    expect(code).toMatch(/schedule:\s*\n\s+- cron:/);
    expect(code).toMatch(/workflow_dispatch:/);
    expect(code).not.toMatch(/pull_request|merge_group/);
  });

  test("its job exit is the script's: no continue-on-error, no || true, no if: that skips the reading", () => {
    expect(code).not.toMatch(/continue-on-error/);
    expect(code).not.toMatch(/\|\|\s*true/);
    expect(code).not.toMatch(/^\s+if:/m);
    expect(code).toMatch(/bun scripts\/board-live-readings\.ts/);
  });

  test("binds the project token with no fallback to the built-in one, and may write issues", () => {
    expect(code).toMatch(/RUNGATE_BOARD_TOKEN: \$\{\{ secrets\.RUNGATE_PROJECT_TOKEN \}\}/);
    expect(code).not.toMatch(/RUNGATE_PROJECT_TOKEN \|\|/);
    expect(code).toMatch(/issues: write/);
  });

  test("checks out the whole history, because the spec is read from origin/main", () => {
    expect(code).toMatch(/fetch-depth: 0/);
  });
});

describe("the project-state currency check is taken in this reading (ADR-042 Decision 6, #3695)", () => {
  const take = (status: number | null, stdout: string, stderr = ""): Take => ({ status, stdout, stderr });
  const PASS = "\n 2 pass\n 0 fail\n";

  test("both cases passing is a take that classifies met", () => {
    expect(classifyTake(CURRENCY_ID, currencyTake(take(0, "", PASS))).status).toBe("met");
  });
  test("a failed comparison is SHORT and names the dated session", () => {
    const o = classifyTake(CURRENCY_ID, currencyTake(take(1, "", "error: project-state.json's newest session is dated 2026-12-03 and these PRs landed after it.\n(fail) project-state currency > no PR has landed since the last recorded session\n")));
    expect(o.status).toBe("short");
    expect(o.why).toContain("2026-12-03");
  });
  test("the comparison case failing without a stale-date line (git unreadable, undated session) is UNMEASURED, never SHORT", () => {
    for (const msg of ["error: git could not be read for the comparison, so it did not run", "error: windowStart: unparseable session day \"\""]) {
      const o = classifyTake(CURRENCY_ID, currencyTake(take(1, "", `${msg}\n(fail) project-state currency > no PR has landed since the last recorded session\n`)));
      expect(o.status, msg).toBe("unmeasured");
    }
  });
  test("a pass with no cases run (a renamed or filtered-out case) is UNMEASURED, never met", () => {
    expect(classifyTake(CURRENCY_ID, currencyTake(take(0, "", "0 pass\n"))).status).toBe("unmeasured");
    expect(classifyTake(CURRENCY_ID, currencyTake(take(0, "", "\n 1 pass\n 0 fail\n"))).status).toBe("unmeasured");
  });
  test("a shallow clone's warning is UNMEASURED even though the test exits 0", () => {
    const o = classifyTake(CURRENCY_ID, currencyTake(take(0, "", `${PASS}project-state currency: UNMEASURED — shallow clone\n`)));
    expect(o.status).toBe("unmeasured");
  });
  test("another failure (the readability case, a crash) is UNMEASURED, not short and not met", () => {
    expect(classifyTake(CURRENCY_ID, currencyTake(take(1, "", "(fail) project-state currency > git is readable — x\n"))).status).toBe("unmeasured");
  });
  test("a killed run and a missing program stay what classifyTake already says", () => {
    expect(classifyTake(CURRENCY_ID, currencyTake(take(null, ""))).status).toBe("unmeasured");
    expect(classifyTake(CURRENCY_ID, currencyTake(take(127, "", "bun: not found"))).status).toBe("unmeasured");
  });
  test("the command sets the reading env, so the case runs on the push and schedule events", () => {
    expect(CURRENCY_ITEM.verify).toContain("RUNGATE_PROJECT_STATE_CURRENCY=reading");
    expect(CURRENCY_ITEM.verify).toContain("test/project-state-currency.test.ts");
  });
  test("the script takes it on every run: a stale state file reads SHORT on the one issue and the run is red", () => {
    const r = runScript("true # scripts/board-conformance.ts", { currency: "stale" });
    expect(r.status, r.out).toBe(1);
    expect(r.bodies).toContain(`**${CURRENCY_ID}**`);
    expect(r.bodies).toContain("newest session is dated 2026-12-03");
  });
  test("a short currency check is taken once: the re-read waits are for a tracker that lags, not a state file", () => {
    let takes = 0;
    let waits = 0;
    const outcomes = takeReading([CURRENCY_ITEM], () => (takes++, short), () => void waits++, 4);
    expect(outcomes[0]!.status).toBe("short");
    expect([takes, waits]).toEqual([1, 0]);
  });
  test("an unreadable history reads UNMEASURED on the issue and the run is red", () => {
    const r = runScript("true # scripts/board-conformance.ts", { currency: "unreadable" });
    expect(r.status, r.out).toBe(2);
    expect(r.bodies).toMatch(/UNMEASURED/);
  });
  test("a current file reads met alongside met board readings", () => {
    const r = runScript("true # scripts/board-conformance.ts", { currency: "pass" });
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain(`MET        ${CURRENCY_ID}`);
  });
});

describe("the script, end to end, against a fake gh", () => {
  const run = runScript;

  test("a met reading exits 0 and files the one issue when none is open", () => {
    const r = run("true # scripts/board-conformance.ts");
    expect(r.status, r.out).toBe(0);
    expect(r.calls).toContain("issue create");
    expect(r.calls).not.toContain("issue edit");
  });

  test("an unmeasured reading exits non-zero and edits the open issue in place", () => {
    const r = run("echo 'UNMEASURED queue-label no snapshot'; exit 1 # scripts/board-conformance.ts", { open: [31] });
    expect(r.status, r.out).toBe(2);
    expect(r.calls).toContain("issue edit 31");
    expect(r.calls).not.toContain("issue create");
  });

  // The static half reads nothing outside the tree, so it runs everywhere.
  test("the exit constants are declared once and the script has no other exit", () => {
    expect(read("lib/board-live-readings.ts").match(/export const UNMEASURED_EXIT = 2;/g)?.length).toBe(1);
    expect(read("scripts/board-live-readings.ts")).not.toMatch(/process\.exit\((?!main\(\))/);
  });

  // ADR-048, SC-2851 (#3991): the mutant tree is a lib copy in /tmp with no
  // node_modules, so bun resolves its imports from the npm registry; that read
  // runs in release.yml, not in a pull request's, a push's or a merge group's `test`.
  test.skipIf(!registryCasesRun(process.env).run)("the exit constants are the only exits: a lib with them set to 0 does not refuse", () => {
    const lib = read("lib/board-live-readings.ts");
    // A mutant tree: copy scripts/lib, zero the constants, run the unmeasured case.
    const m = mkdtempSync(join(tmpdir(), "blr-mutant-"));
    try {
      cpSync(join(ROOT, "lib"), join(m, "lib"), { recursive: true });
      mkdirSync(join(m, "scripts"));
      writeFileSync(join(m, "scripts/board-live-readings.ts"), read("scripts/board-live-readings.ts"));
      const mutated = lib.replace("UNMEASURED_EXIT = 2;", "UNMEASURED_EXIT = 0;").replace("SHORT_EXIT = 1;", "SHORT_EXIT = 0;");
      expect(mutated).not.toBe(lib);
      writeFileSync(join(m, "lib/board-live-readings.ts"), mutated);
      // node_modules resolution for the copied tree
      const r = run("echo 'UNMEASURED x y'; exit 1 # scripts/board-conformance.ts", { scriptPath: join(m, "scripts/board-live-readings.ts"), open: [31] });
      expect(r.status, r.out).toBe(0);
    } finally {
      rmSync(m, { recursive: true, force: true });
    }
  });
});
