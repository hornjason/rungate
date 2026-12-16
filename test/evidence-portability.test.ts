/**
 * `evidence-target-valid` asserted nothing, and the rebuild changed its name
 * (#338).
 *
 * The deleted check gated on `codeCommittedPaths` — which no config authors
 * — and past that early return computed an `outside` list and discarded it
 * under a comment saying outside refs are common. No `expect`. It was a name
 * in `config/ceremony-profiles.json` and nothing else.
 *
 * #338 asked for a threshold with evidence behind it before any code. The
 * measurement is in `specs/GATE-CONTRACTS-SPEC.md` and it killed the
 * original premise: across 82 completed runs, 278 of 542 classifiable
 * evidence file references fall OUTSIDE the AC's own `contextFiles`, and the
 * largest single category is the test file that proves the AC. "Within
 * scope" is not a property real runs have.
 *
 * What the same measurement found is what this checks: 50 of 452 evidence
 * commands — 11.1%, across 11 of 82 runs — hardcode a path into a
 * developer's home directory and cannot run anywhere else.
 *
 * Covers SC-792..795 of GATE-CONTRACTS-SPEC.md.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "fs";
import { spawnSync } from "child_process";
import { tmpdir } from "os";
import { join } from "path";
import {
  evidencePortabilityViolations,
  machinePathsIn,
  MACHINE_PATH,
  PORTABLE_FORMS,
} from "../lib/evidence-portability";

const REPO = join(import.meta.dir, "..");

function ac(id: string, command: string | null) {
  return { id, type: "OUTCOME", evidenceMethod: command === null ? null : { type: "COMMAND", command } };
}

/** Built rather than written, so this file does not carry a literal home path. */
const HOME_PREFIX = ["", "Users", "someone", "Projects", "thing"].join("/");

describe("#338: an evidence command pinned to one machine is refused", () => {
  test("a command hardcoding a home path is a violation", () => {
    const v = evidencePortabilityViolations([
      ac("AC-1", `HARNESS_ROOT=${HOME_PREFIX} bun test test/x.test.ts`),
    ]);
    expect(v.length).toBe(1);
    expect(v[0]).toContain("AC-1");
    expect(v[0]).toContain(HOME_PREFIX);
  });

  test("the refusal names the portable form, so it is actionable", () => {
    // A violation a reader cannot act on is the other half of the defect
    // class this repo keeps finding: a report nobody can do anything with.
    const v = evidencePortabilityViolations([ac("AC-1", `cd ${HOME_PREFIX} && bun test`)]);
    expect(v[0]).toContain("$HARNESS_ROOT");
    expect(v[0]).toContain("relative to the project root");
    for (const form of PORTABLE_FORMS) expect(v[0]).toContain(form);
  });

  test("a portable command is NOT a violation", () => {
    // The positive control. A check that refuses everything satisfies every
    // case above and blocks every run.
    expect(
      evidencePortabilityViolations([
        ac("AC-1", "bun test test/evidence-portability.test.ts"),
        ac("AC-2", '$HARNESS_ROOT/scripts/typecheck.ts'),
        ac("AC-3", "bun -e \"import {x} from './lib/y.ts'\""),
      ]),
    ).toEqual([]);
  });

  test("/tmp and /usr are not machine-specific and are left alone", () => {
    // Deliberately narrow. 9 commands in the corpus use /tmp legitimately,
    // and a detector that argued with correct commands would be switched
    // off — which is how the check being replaced died in the first place.
    expect(
      evidencePortabilityViolations([
        ac("AC-1", "bun test --tmpdir /tmp/fixture"),
        ac("AC-2", "/usr/bin/env bun test"),
        ac("AC-3", "ls /var/log"),
      ]),
    ).toEqual([]);
  });

  test("both /Users and /home are recognised", () => {
    const linux = ["", "home", "someone", "src", "proj"].join("/");
    expect(machinePathsIn(`cd ${linux} && bun test`)).toEqual([linux]);
    expect(machinePathsIn(`cd ${HOME_PREFIX} && bun test`)).toEqual([HOME_PREFIX]);
  });

  test("the same path twice is reported once; two different paths are two", () => {
    // Deduped on the whole path, not on its root. `…/thing/a.ts` and
    // `…/thing/b.ts` are two unportable references and collapsing them
    // would hide the second from whoever fixes the first.
    const twice = evidencePortabilityViolations([
      ac("AC-1", `cd ${HOME_PREFIX} && bun test && cd ${HOME_PREFIX}`),
    ]);
    expect(twice.length).toBe(1);
    expect(twice[0].split(HOME_PREFIX).length - 1).toBe(1);

    const two = evidencePortabilityViolations([
      ac("AC-1", `bun ${HOME_PREFIX}/a.ts && bun ${HOME_PREFIX}/b.ts`),
    ]);
    expect(two.length).toBe(1);
    expect(two[0]).toContain(`${HOME_PREFIX}/a.ts`);
    expect(two[0]).toContain(`${HOME_PREFIX}/b.ts`);
    expect(two[0]).toContain("paths");
  });

  test("every offending AC is reported, not just the first", () => {
    // One violation per run is enough to refuse, which is exactly why a
    // check that stops at the first makes the second invisible until the
    // first is fixed — two rounds instead of one.
    const v = evidencePortabilityViolations([
      ac("AC-1", `bun ${HOME_PREFIX}/a.ts`),
      ac("AC-2", "bun test"),
      ac("AC-3", `bun ${HOME_PREFIX}/b.ts`),
    ]);
    expect(v.length).toBe(2);
    expect(v.map(x => x.slice(0, 4))).toEqual(["AC-1", "AC-3"]);
  });
});

describe("#338: what is NOT measured is not reported as clean", () => {
  test("an AC with no command is left to all-acs-have-evidence", () => {
    // Not a fail-open: that check refuses a missing command, and two checks
    // judging one fact disagree the moment either changes.
    expect(evidencePortabilityViolations([ac("AC-1", null), ac("AC-2", "")])).toEqual([]);
  });

  test("a state with no acs array yields nothing rather than throwing", () => {
    expect(evidencePortabilityViolations(undefined)).toEqual([]);
    expect(evidencePortabilityViolations("not an array")).toEqual([]);
  });
});

describe("#338: the gate and the ceremony profiles name the same check", () => {
  /**
   * The check is SPAWNED against a planted state, not grepped for.
   *
   * A mutation that left the call in place and threw its result away —
   * `const violations: string[] = []; const _u = evidencePortabilityViolations(…)`
   * — scored **0 red** against a source-text assertion. The grep saw the
   * call and the gate was inert. That is the defect class this whole issue
   * is about, reintroduced inside the test meant to catch it.
   *
   * So the gate check is run twice over the same planted workflow-state:
   * once with an unportable command and once without. `ran === 1` is
   * asserted first, because a `-t` filter matching nothing reports zero
   * failures and is indistinguishable from the check passing.
   */
  function runGateCheck(command: string): { ran: number; failed: number; output: string } {
    const dir = mkdtempSync(join(tmpdir(), "ev-port-"));
    writeFileSync(
      join(dir, "workflow-state.json"),
      JSON.stringify({
        schemaVersion: 1,
        issue: 338,
        phase: "VERIFY",
        acs: [{ id: "AC-1", type: "OUTCOME", evidenceMethod: { type: "COMMAND", command } }],
      }),
    );
    const r = spawnSync(
      "bun",
      ["test", join(REPO, "gates", "workflow.test.ts"), "-t", "evidence-portable"],
      { cwd: REPO, encoding: "utf-8", env: { ...process.env, TEST_WORK_DIR: dir }, timeout: 120_000 },
    );
    const output = `${r.stdout ?? ""}${r.stderr ?? ""}`;
    rmSync(dir, { recursive: true, force: true });
    const pass = /^\s*(\d+) pass\s*$/m.exec(output);
    const fail = /^\s*(\d+) fail\s*$/m.exec(output);
    return {
      ran: (pass ? +pass[1] : 0) + (fail ? +fail[1] : 0),
      failed: fail ? +fail[1] : 0,
      output,
    };
  }

  test("the gate REFUSES a planted unportable command", () => {
    const r = runGateCheck(`HARNESS_ROOT=${HOME_PREFIX} bun test`);
    expect(r.ran, `the check did not run:\n${r.output}`).toBe(1);
    expect(r.failed, r.output).toBe(1);
    // A suite that failed to load is also red, so the refusal text is
    // asserted too — otherwise a broken import reads as the guard working.
    expect(r.output).toContain("home directory");
  }, 180_000);

  test("the gate PASSES a planted portable command", () => {
    const r = runGateCheck("bun test test/evidence-portability.test.ts");
    expect(r.ran, `the check did not run:\n${r.output}`).toBe(1);
    expect(r.failed, r.output).toBe(0);
  }, 180_000);

  test("the profiles that named the deleted check name this one", () => {
    // SC-4: added in the same change, so the profile and the test cannot
    // disagree. #315 removed `evidence-target-valid` from STANDARD and
    // THOROUGH `verify`; those are the two lists restored.
    const profiles = JSON.parse(
      readFileSync(join(REPO, "config", "ceremony-profiles.json"), "utf-8"),
    );
    for (const tier of ["STANDARD", "THOROUGH"]) {
      expect(profiles.tiers[tier].checks.verify, tier).toContain("evidence-portable");
    }
    // LIGHT carried neither, then or now — this is a restoration, not growth.
    expect(profiles.tiers.LIGHT.checks.verify).not.toContain("evidence-portable");
  });

  test("the check that asserted nothing is gone from both", () => {
    const src = readFileSync(join(REPO, "gates", "workflow.test.ts"), "utf-8");
    const profiles = readFileSync(join(REPO, "config", "ceremony-profiles.json"), "utf-8");
    expect(src).not.toContain('test("evidence-target-valid');
    expect(profiles).not.toContain("evidence-target-valid");
  });
});

describe("#338: driven against the corpus the threshold came from", () => {
  /**
   * Every case above hands the function a hand-written command, which proves
   * it can read a string. The threshold was measured on real runs, so the
   * rule is run against a corpus with that population too — otherwise the
   * 11.1% is a number in a commit message rather than something the suite
   * can still see.
   *
   * The corpus is `test/fixtures/evidence-portability-corpus.json`, written
   * into a store this case creates (#4745). It is never the machine's live
   * run store: `~/.rungate` is the documented fallback for
   * `RUNGATE_WORK_DIR`, so its contents depend on what else ran on the box,
   * and the first three spellings of this row each went red on a true fact
   * about that shared path. The fixture reproduces the population #338
   * measured: 82 runs, 452 evidence commands, 50 of them in 11 runs naming a
   * home directory. The home path is a placeholder in the file and is
   * substituted when the store is written, so no developer path is committed.
   */
  type FixtureRun = { run: string; acs: unknown[] };
  const PLACEHOLDER = "{{HOME_PREFIX}}";
  const fixtureRuns: FixtureRun[] = JSON.parse(
    readFileSync(join(REPO, "test", "fixtures", "evidence-portability-corpus.json"), "utf-8"),
  );

  /** Half the runs sit in the store, half in `.archive`, as a live store has them. */
  function materialize(store: string, runs: FixtureRun[]): void {
    for (const [i, r] of runs.entries()) {
      const base = i % 2 === 0 ? store : join(store, ".archive");
      mkdirSync(join(base, r.run), { recursive: true });
      writeFileSync(
        join(base, r.run, "workflow-state.json"),
        JSON.stringify({ acs: r.acs }).split(PLACEHOLDER).join(HOME_PREFIX),
      );
    }
  }

  function stateFiles(store: string): string[] {
    const out: string[] = [];
    for (const base of [store, join(store, ".archive")]) {
      if (!existsSync(base)) continue;
      for (const d of readdirSync(base)) {
        const p = join(base, d, "workflow-state.json");
        if (existsSync(p)) out.push(p);
      }
    }
    return out;
  }

  /**
   * The vanished-corpus reading: the store holds fewer readable states than
   * the fixture wrote. Null when every run is there. A store with run
   * directories and no state file at all is the limit case of the same thing.
   */
  function corpusLoss(store: string, expected: number): string | null {
    const found = stateFiles(store).length;
    if (found === expected) return null;
    return (
      `${store} holds ${found} workflow-state.json of the ${expected} the fixture wrote — ` +
      "the corpus did not fail to exist, it went missing"
    );
  }

  function withStore<T>(runs: FixtureRun[], fn: (store: string) => T): T {
    const store = mkdtempSync(join(tmpdir(), "ev-port-corpus-"));
    try {
      materialize(store, runs);
      return fn(store);
    } finally {
      rmSync(store, { recursive: true, force: true });
    }
  }

  test("the rule finds the population the threshold was set from", () => {
    withStore(fixtureRuns, store => {
      expect(corpusLoss(store, fixtureRuns.length)).toBeNull();
      const files = stateFiles(store);
      let withCommand = 0;
      let offending = 0;
      const runsHit = new Set<string>();
      for (const f of files) {
        // No try/catch: the store is ours, so unreadable JSON is a defect
        // here, not a run to step over.
        const state = JSON.parse(readFileSync(f, "utf-8")) as { acs: unknown[] };
        for (const a of state.acs) {
          const cmd = (a as { evidenceMethod?: { command?: unknown } })?.evidenceMethod?.command;
          if (typeof cmd === "string" && cmd.trim() !== "") withCommand++;
        }
        const v = evidencePortabilityViolations(state.acs as Parameters<typeof evidencePortabilityViolations>[0]);
        offending += v.length;
        if (v.length > 0) runsHit.add(f);
      }
      // The corpus is fixed, so the counts are exact: the 11.1% is 50 of 452.
      expect(files.length).toBe(82);
      expect(withCommand).toBe(452);
      expect(offending).toBe(50);
      expect(runsHit.size).toBe(11);
      // And the claim the counts serve: the rule discriminates — it fires on
      // some runs and not on most of them.
      expect(
        runsHit.size / files.length,
        `fires on ${runsHit.size} of ${files.length} runs — measured at 11 of 82 when this shipped`,
      ).toBeLessThan(0.5);
    });
  });

  test("a run whose state file is gone reads as a vanished corpus", () => {
    withStore(fixtureRuns, store => {
      const files = stateFiles(store);
      rmSync(files[0]);
      const loss = corpusLoss(store, fixtureRuns.length);
      expect(loss).not.toBeNull();
      expect(loss).toContain(`holds ${fixtureRuns.length - 1} workflow-state.json of the ${fixtureRuns.length}`);
      expect(loss).toContain("went missing");
    });
  });

  test("run directories holding no state file read as a vanished corpus, not as an empty one", () => {
    withStore(fixtureRuns, store => {
      for (const f of stateFiles(store)) rmSync(f);
      // The run directories are still there; only what they held is gone.
      expect(readdirSync(join(store, ".archive")).length).toBeGreaterThan(0);
      expect(corpusLoss(store, fixtureRuns.length)).toContain("holds 0 workflow-state.json");
    });
  });

  test("a global regex cannot leak lastIndex between calls", () => {
    // MACHINE_PATH carries /g, so an implementation using `.exec` without
    // running it to exhaustion leaves lastIndex advanced and the NEXT call
    // on the same input returns nothing — a check that passes because of
    // where the last one stopped reading.
    //
    // Called three times with different inputs interleaved, because two
    // identical calls are satisfied by an implementation that resets only
    // when it reaches the end of the string.
    const a = `cd ${HOME_PREFIX} && bun test`;
    const b = `bun ${HOME_PREFIX}/x.ts`;
    expect(machinePathsIn(a)).toEqual([HOME_PREFIX]);
    expect(machinePathsIn(b)).toEqual([`${HOME_PREFIX}/x.ts`]);
    expect(machinePathsIn(a)).toEqual([HOME_PREFIX]);
    expect(MACHINE_PATH.lastIndex).toBe(0);

    // And through the exported entry point, where the leak would actually
    // bite: two ACs in one call, the second one short.
    const v = evidencePortabilityViolations([
      ac("AC-1", `bun ${HOME_PREFIX}/a-very-long-path-here.ts`),
      ac("AC-2", `cd ${HOME_PREFIX}`),
    ]);
    expect(v.length).toBe(2);
  });
});

describe("#4745: the corpus case does not read the machine's live run store", () => {
  test("it passes with HOME pointing at an archive of run-less entries", () => {
    // The shape that failed on a laptop that runs the fleet: an `.archive`
    // of 22 entries, none holding a workflow-state.json. The corpus case
    // is run in a child with HOME there; before #4745 it read that archive
    // and failed on it. Counting passes first: a `-t` that matches nothing
    // reports zero failures. The child's `-t` filter must keep NOT matching
    // this describe's own name: a name containing "driven against the corpus"
    // would make the child spawn a child of its own, without end.
    const home = mkdtempSync(join(tmpdir(), "ev-port-home-"));
    try {
      for (let i = 0; i < 22; i++) mkdirSync(join(home, ".rungate", ".archive", `run-${i}`), { recursive: true });
      const r = spawnSync(
        "bun",
        ["test", join(REPO, "test", "evidence-portability.test.ts"), "-t", "driven against the corpus"],
        { cwd: REPO, encoding: "utf-8", env: { ...process.env, HOME: home }, timeout: 120_000 },
      );
      const output = `${r.stdout ?? ""}${r.stderr ?? ""}`;
      // A line walk: bun prints `N pass` and `N fail` each on a line of its own.
      const count = (word: string): number => {
        for (const line of output.split("\n")) {
          const [n, w, ...rest] = line.trim().split(" ");
          if (w === word && rest.length === 0 && n !== "" && !Number.isNaN(+n)) return +n;
        }
        return -1;
      };
      expect(count("pass"), output).toBeGreaterThanOrEqual(3);
      expect(count("fail"), output).toBe(0);
      expect(r.status).toBe(0);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }, 180_000);
});
