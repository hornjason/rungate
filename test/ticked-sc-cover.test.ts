/**
 * A tick is a claim that something was proven (#327).
 *
 * Covers SC-891, SC-892, SC-893, SC-894 (HARNESS-STANDARD.md).
 *
 * #149 replaced "a test file mentions the id" with "a test file DECLARES the
 * id" and eight criteria lost their only coverage claim without losing their
 * tick. Three spot-checked then were certified by, in order, a line of
 * unrelated fixture text, a key-formatting test, and a duplicate-detection
 * record. None asserted anything about the criterion it certified.
 *
 * Classifying the eight found 161 more behind them: ticked, with no
 * declaring claim, no passing conformity assertion, no behavioural
 * exemption and no supersession. Four of the eight are unticked in this
 * change; the rest of the backlog is banked per spec and cannot grow.
 *
 * `lib/sc-cover.ts` is the single binding that decides what cover is, so
 * these cases can short-circuit it and watch the ratchet stop refusing.
 */

import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { scScanTestTimeout } from "./helpers/sc-scan-budget";
import {
  isSuperseded,
  ratchetViolations,
  uncoveredBySpec,
  uncoveredTickedScs,
} from "../lib/sc-cover";
import {
  checkConformitySCs,
  claimedScKeys,
  findTestFilesForSCs,
  findUncheckedSCs,
  readScRegistry,
  scopedKey,
} from "../scripts/sync-sc-status";
import { detectDrift } from "../scripts/detect-sc-drift";

// Reaches the whole-tree scan through `claimedScKeys` (#1271). Measured
// 3317ms at load 160 against the 5000ms this file used to inherit — inside
// the line, but not by the margin a contended afternoon respects.
setDefaultTimeout(scScanTestTimeout());

const REPO = join(import.meta.dir, "..");
const SPECS = join(REPO, "specs");

/**
 * What the tree currently owes, banked (#327 SC-5).
 *
 * SC-5 asks for zero. It cannot be zero today without writing 157 tests or
 * withdrawing 157 ticks, and a guard written to pass over a backlog it
 * cannot see is the defect this issue is about. Lowering these is the work;
 * the list ratchets both ways so a spec that improves must say so here.
 */
const BANKED: Record<string, number> = {
  // 120 -> 118 on 2026-10-22 (#1217). SC-108, SC-135 and SC-237 were
  // unticked: the first two each claim a `workflow-state.json` field that
  // #317 deleted from the schema as an orphan declaration, and the third
  // claims a JSON schema for `.rungate/navigability-score.json`, which
  // nothing in the tree writes. Two of the three were in this census.
  // Down by withdrawal, not by anybody proving a criterion.
  // 118 -> 117 on 2026-12-05 (#3816): SC-73 is claimed by test/scaffold-fresh-repo.test.ts.
  "bootstrap-data-flow/success-criteria.md": 117,
  // 12 -> 11 on 2026-10-22 (#1161). SC-453 — "runBehavioralCompliance
  // spawns fresh agent + auditor" — was ticked while no declaration, export,
  // caller or test for that function existed, 167 lines below the same
  // spec's own "(to be built)". It is now a SUPERSEDED pointer to SC-242 of
  // bootstrap-data-flow/success-criteria.md, which tracks the same criterion
  // and is correctly unticked, so it leaves this census as a pointer rather
  // than as a criterion anybody proved. The honest way down, by withdrawal.
  "INSTRUCTION-COMPLIANCE-SPEC.md": 11,
  "AGENTS-MD-TEMPLATE-SPEC.md": 10,
  "CONFIG-DRIVEN-TESTING-SPEC.md": 8,
  // 2 -> 3 on 2026-12-09 (#4203), written without the ids, since a bare id here
  // would itself be read as a claim: the census named one more criterion of this
  // spec bare once test/decomposed-ship-dispatch.test.ts was deleted (it read
  // workflows/ship.js, ADR-051). That test's ids belong to
  // PARALLEL-AGENT-COORDINATION-SPEC, but claims are read unscoped, so this
  // spec's two adjacent brief criteria rode on it; one moved from claimed to
  // unclaimed in test/sc-binding-split.test.ts the same way. A cover lost by
  // deletion, not a new untested criterion.
  "AGENT-BRIEF-TEMPLATE-SPEC.md": 3,
  // 2 -> 0 on 2026-12-09 (#4198): SC-440 and SC-441 read workflows/ship.js and
  // ship-and-heal.js, which ADR-051 deletes; both are unticked and moved to
  // the spec's Deliberately not adopted. Down by withdrawal, not by proof.
  "HOOK-ARCHITECTURE-SPEC.md": 1,
};

function uncovered() {
  // `claimedScKeys` is the one owner of the credit rule (#441). This was
  // written out longhand here, and #441 needed the same set in a second
  // place — two implementations of the credit rule is how this class of bug
  // arrives, and it is why `uncoveredTickedScs` takes `claimed` rather than
  // computing it.
  return uncoveredTickedScs({
    specsDir: SPECS,
    projectRoot: REPO,
    claimed: claimedScKeys(SPECS),
    scopedKey,
  });
}

describe("SC-891: no ticked criterion is uncovered beyond what is banked", () => {
  test("the census is non-empty, so the ratchet below is not vacuous", () => {
    // Cover-everything satisfies every case in this file. The backlog is
    // real and large; if this ever reaches zero the ratchet comes out.
    expect(uncovered().length, "nothing was measured at all").toBeGreaterThan(50);
  });

  test("every spec is within its banked number, and none is below it", () => {
    const violations = ratchetViolations(uncoveredBySpec(uncovered()), BANKED);
    expect(violations, violations.join("\n")).toEqual([]);
  });

  test("a spec OVER its number is refused, naming the ids", () => {
    // Proven able to fail, over a planted census rather than the tree.
    const over = new Map([["A-SPEC.md", ["SC-1", "SC-2", "SC-3"]]]);
    const out = ratchetViolations(over, { "A-SPEC.md": 2 });
    expect(out).toHaveLength(1);
    expect(out[0]).toContain("3 ticked criteria have no cover");
    expect(out[0], "the new id is not named, so nobody can act on it").toContain("SC-3");
  });

  test("a spec UNDER its number is refused too", () => {
    // Ratchets both ways. An entry that has stopped being a violation is an
    // entry nobody will ever remove, and the list rots into one more
    // artefact that certifies nothing.
    const out = ratchetViolations(new Map([["A-SPEC.md", ["SC-1"]]]), { "A-SPEC.md": 2 });
    expect(out).toHaveLength(1);
    expect(out[0]).toContain("banked at 2 but only 1 remain");
  });

  test("a spec not banked at all is allowed nothing", () => {
    const out = ratchetViolations(new Map([["NEW-SPEC.md", ["SC-1"]]]), {});
    expect(out).toHaveLength(1);
    expect(out[0]).toContain("0 allowed");
  });
});

describe("SC-892: the four kinds of cover are distinguished, not conflated", () => {
  test("a superseded tick is a pointer, and is read as one", () => {
    // GITHUB-API-MIGRATION-SPEC.md does this three times in a row — SC-499,
    // SC-500, SC-501. The line records what the criterion USED to say and
    // why it was wrong; demanding a test for a criterion that explicitly no
    // longer applies would push the spec to delete its own history.
    expect(isSuperseded("SUPERSEDED by SC-531/SC-534 (#137) — was \"…\"")).toBe(true);
    expect(isSuperseded("  SUPERSEDED by SC-9 ")).toBe(true);
  });

  test("merely mentioning supersession is not being superseded", () => {
    // The citation-vs-claim boundary again. A criterion ABOUT supersession
    // is still a criterion, and reading it as exempt would let any spec
    // excuse a tick by discussing the idea.
    expect(isSuperseded("the gate refuses a SUPERSEDED criterion that is still ticked")).toBe(false);
    expect(isSuperseded("not SUPERSEDED by anything")).toBe(false);
  });

  test("a matcher that FAILS is not cover, only one that passes is", () => {
    // `sync-sc-status` reports matched, failing and unmatchable as three
    // states precisely because conflating the first two certifies a broken
    // assertion. Driven over a planted spec whose assertion cannot pass.
    const out = uncoveredTickedScs({
      specsDir: SPECS,
      projectRoot: "/nonexistent-root-for-sc-cover",
      claimed: new Set(),
      scopedKey,
    });
    const all = uncoveredTickedScs({
      specsDir: SPECS,
      projectRoot: REPO,
      claimed: new Set(),
      scopedKey,
    });
    // Against a root where no file exists, every file-shaped assertion fails,
    // so strictly more criteria are uncovered than against the real tree.
    expect(out.length, "the project root was never consulted").toBeGreaterThan(all.length);
  });

  test("a claim removes a criterion from the census", () => {
    const withoutClaims = uncoveredTickedScs({
      specsDir: SPECS, projectRoot: REPO, claimed: new Set(), scopedKey,
    });
    const withClaims = uncovered();
    expect(withClaims.length, "the claim set was never consulted")
      .toBeLessThan(withoutClaims.length);
  });
});

describe("SC-893 of GITHUB-API-MIGRATION-SPEC.md: gh never reaches a subprocess", () => {
  /**
   * SC-502, given the test its tick always implied.
   *
   * Its statement — "No `execSync.*gh ` or `Bun.spawnSync.*gh` patterns in
   * lib/, hooks/, gates/" — is a mechanical absence check wearing a
   * `(behavioral)` tag, and that tag exempted it from every check. The
   * criterion is satisfied; it simply had nothing that would notice if it
   * stopped being.
   *
   * Absence checks are the easiest thing in a codebase to write vacuously,
   * so the scan is asserted to have READ something before it is asserted to
   * have found nothing.
   */
  const DIRS = ["lib", "hooks", "gates"];

  function sourceFiles(): Array<{ path: string; text: string }> {
    const out: Array<{ path: string; text: string }> = [];
    for (const d of DIRS) {
      const dir = join(REPO, d);
      for (const f of readdirSync(dir, { recursive: true, encoding: "utf-8" })) {
        if (typeof f !== "string" || !/\.(ts|js)$/.test(f)) continue;
        out.push({ path: `${d}/${f}`, text: readFileSync(join(dir, f), "utf-8") });
      }
    }
    return out;
  }

  // `gh` reached as a subprocess. Not `github`, not `gh-pages`, not a word
  // ending in gh — the boundary is what makes the scan narrow enough to be
  // worth running and is asserted below rather than trusted.
  const GH_SPAWN =
    /(?:execSync|execFileSync|spawnSync|spawn|exec)\s*\(\s*[`"'][^`"']*\bgh(?:\s|[`"'])/;

  test("the scan reads a substantial corpus, so finding nothing means something", () => {
    const files = sourceFiles();
    expect(files.length, "the walk found no source at all").toBeGreaterThan(40);
    expect(
      files.reduce((n, f) => n + f.text.length, 0),
      "the walk found files but read nothing out of them",
    ).toBeGreaterThan(100_000);
  });

  /**
   * Empty, as of #395.
   *
   * It was banked at one. SC-502 had been classified "satisfied, needs a
   * test" off a grep, and the grep was wrong: `gates/workflow.test.ts`
   * reached the GitHub CLI with the exec on one line and the command on the
   * next, so a line-oriented search saw nothing. The criterion had been
   * ticked over a live violation for its whole life, and #327 unticked it.
   *
   * #395 removed the call — the gate reads labels through `getIssueLabels`
   * in `lib/github.ts` now, with the issue number and repo slug as
   * arguments rather than interpolated into a command string — so the list
   * goes empty and SC-502 is ticked again, with its `(behavioral)` tag
   * removed because the criterion is mechanically checkable and that tag is
   * what exempted it from every check.
   *
   * The list ratchets both ways, so this cannot quietly refill.
   */
  const KNOWN_GH_SUBPROCESS: string[] = [
    // #3548: `gh auth token` is the only way to read the keyring account a
    // close would run as; a hook has no Octokit token of its own to ask.
    "hooks/lib/close-account.ts",
    // #3817: with GITHUB_TOKEN and GH_TOKEN unset the hand-edits hook (which
    // runs in the harness's environment, not the command's) has only gh's
    // stored login; `ghAuthToken` asks for it, pinned to github.com.
    "lib/github.ts",
    // #4074, SC-2855, ADR-050 decision 1: `rungate upgrade` pushes and opens
    // its pull request as the lane's login, which is whatever gh holds
    // (`gh auth token`, `gh pr create`); it has no Octokit token of its own.
    "lib/rungate-upgrade.ts",
  ];

  test("no gh subprocess in lib/, hooks/ or gates/ beyond the one known", () => {
    const offenders = sourceFiles()
      .filter(f => GH_SPAWN.test(f.text))
      .map(f => f.path)
      .sort();
    expect(
      offenders,
      "gh is reached as a subprocess. Infrastructure uses Octokit; agent prompts " +
        "use the MCP tools. See GITHUB-API-MIGRATION-SPEC.md. If one was REMOVED, " +
        "delete it from KNOWN_GH_SUBPROCESS in the same commit.",
    ).toEqual([...KNOWN_GH_SUBPROCESS].sort());
  });

  test("the detector finds a gh subprocess when there is one", () => {
    // Proven able to fail on every run rather than once in a PR body.
    expect(GH_SPAWN.test(`execSync("gh issue list --limit 200")`)).toBe(true);
    expect(GH_SPAWN.test(`spawnSync("gh", ["pr", "view"])`)).toBe(true);
    expect(GH_SPAWN.test("execSync(`gh pr merge ${n}`)")).toBe(true);
    expect(GH_SPAWN.test(`Bun.spawnSync("gh pr list")`)).toBe(true);
  });

  test("the detector does not fire on a word that merely ends in gh", () => {
    // The positive control. A pattern wide enough to catch `through` would
    // make the case above pass for a reason unrelated to the criterion, and
    // the first thing anyone would do is weaken it until it went quiet.
    expect(GH_SPAWN.test(`execSync("ghost --version")`)).toBe(false);
    expect(GH_SPAWN.test(`execSync("git push")`)).toBe(false);
    expect(GH_SPAWN.test(`execSync("bun run high-throughput")`)).toBe(false);

    // The cases the leading `\b` actually decides, and the only ones that
    // do. Measured: with the three above alone, removing `\b` from the
    // pattern scored ZERO red — "ghost" fails on the character AFTER `gh`
    // and "high-throughput" does too, so neither ever reached the boundary.
    // A command ENDING in `gh`, before a space or the closing quote, is
    // where the two readings differ.
    expect(GH_SPAWN.test(`execSync("make dough ")`)).toBe(false);
    expect(GH_SPAWN.test(`execSync("bun run sigh")`)).toBe(false);
    expect(GH_SPAWN.test("execSync(`plough ${target}`)")).toBe(false);
  });
});

/**
 * The other half of a tick (#3165): a claim with no tick is drift.
 *
 * Everything above asks whether a TICKED criterion has cover. This asks the
 * mirror question: which UNTICKED criteria would a bare
 * `bun scripts/sync-sc-status.ts --dry-run` tick? On 2026-11-30 the answer
 * on main was 36, and nothing held it there. Lanes were told to run a bare
 * sync, so any lane would have landed those ticks in an unrelated pull
 * request, false credits included: a test title that names two ids as
 * fixture input, a quoted table row, and a comment whose line wrap put an id
 * first.
 *
 * The reading is the script's own legs, composed in its order: the unticked
 * criteria, the test claims the credit rule accepts, the conformity engine
 * over the unclaimed rest, then the drifted and stale ones removed. It does
 * NOT run the claiming test files, which the script does, so the two
 * readings part in one place: a claim whose test fails is in this reading
 * and not in the script's. CI runs every test file, so that tree is red on
 * its own, and the failure message says to fix the test first. "a claim
 * whose test fails is the one place the two readings part" below asserts it.
 * "the reading agrees with the script's own dry run" below holds the
 * composition to the script on a fixture, so a leg the script gains or this
 * drops shows up as a disagreement rather than as a quieter number.
 */
function bareSyncFlips(root: string): string[] {
  const specsDir = join(root, "specs");
  const unchecked = findUncheckedSCs(specsDir, { authoredOnly: true });
  const registry = readScRegistry(specsDir, { authoredOnly: true });
  const credits = findTestFilesForSCs(unchecked, registry, join(root, "test"));
  const claimed = new Set([...credits.values()].flat().map(c => scopedKey(c.specFile, c.id)));
  const unclaimed = unchecked.filter(s => !claimed.has(scopedKey(s.specFile, s.id)));
  const flips = new Set([...claimed, ...checkConformitySCs(unclaimed, root).passing]);
  const drift = detectDrift(specsDir, root);
  for (const [specFile, details] of [...drift.drifted, ...drift.stale]) {
    for (const d of details) flips.delete(scopedKey(specFile, d.scId));
  }
  return [...flips].sort();
}

/** What the bank is missing, and what it holds that the tree no longer would flip. */
function bareSyncBankViolations(flips: readonly string[], banked: readonly string[]) {
  return {
    unbanked: flips.filter(k => !banked.includes(k)),
    slack: banked.filter(k => !flips.includes(k)),
  };
}

/**
 * Every criterion a bare dry run would tick on this tree, by name (#3165).
 *
 * Zero is the goal and is not reachable in one change: the rest belong to
 * their criteria's owners, and the convergence ones are watched closely.
 * #3165's pull request reworded five false credits out of declaring
 * positions and left these. The list ratchets both ways: a new entry is a
 * new drift, and an entry the tree no longer flips must come out in the same
 * change, so the bank cannot excuse its return.
 */
const BARE_SYNC_BANKED: readonly string[] = [
  // CRC-M1 (#3125): the case set and its test are claimed, but the tick is split out to #4087
  // until a check proves a person wrote case 2991's confirmedBy. Delete this line in the
  // change that ticks it.
  "CODE-REVIEW-CONVERGENCE-SPEC.md::CRC-M1",
  // Built and claimed by a dedicated test; the tick was never run.
  "AGENT-BRIEF-TEMPLATE-SPEC.md::SC-2131",
  "AGENT-BRIEF-TEMPLATE-SPEC.md::SC-2132",
  "AGENT-BRIEF-TEMPLATE-SPEC.md::SC-2133",
  "AGENT-BRIEF-TEMPLATE-SPEC.md::SC-2134",
  "AGENT-BRIEF-TEMPLATE-SPEC.md::SC-2135",
  "AGENT-BRIEF-TEMPLATE-SPEC.md::SC-2136",
  "AGENT-BRIEF-TEMPLATE-SPEC.md::SC-2137",
  "AGENT-BRIEF-TEMPLATE-SPEC.md::SC-2138",
  "AGENT-BRIEF-TEMPLATE-SPEC.md::SC-2139",
  "HARNESS-STANDARD.md::SC-2016",
  "HARNESS-STANDARD.md::SC-2017",
  "HARNESS-STANDARD.md::SC-2018",
  "HARNESS-STANDARD.md::SC-2019",
  "HARNESS-STANDARD.md::SC-2151",
  "HARNESS-STANDARD.md::SC-2152",
  "HARNESS-STANDARD.md::SC-2153",
  "HARNESS-STANDARD.md::SC-2154",
  "HARNESS-STANDARD.md::SC-2155",
  "HARNESS-STANDARD.md::SC-2156",
  "HARNESS-STANDARD.md::SC-2157",
  "HARNESS-STANDARD.md::SC-2158",
  "PARALLEL-AGENT-COORDINATION-SPEC.md::SC-2630",
  "PARALLEL-AGENT-COORDINATION-SPEC.md::SC-2631",
  "PARALLEL-AGENT-COORDINATION-SPEC.md::SC-2766",
  // Retired by ADR-051 (#4112, CRC-M21; #4197): unticked in HARNESS-STANDARD.md, but the
  // tests that read the ship pipeline still claim them until the Decomposition rows that delete
  // those tests merge. Each of those rows deletes the entries its tests claimed, in the same
  // change (the slack check below refuses a stale one).
  "HARNESS-STANDARD.md::SC-503",
  "HARNESS-STANDARD.md::SC-539",
  "HARNESS-STANDARD.md::SC-541",
  "HARNESS-STANDARD.md::SC-542",
  "HARNESS-STANDARD.md::SC-543",
  "HARNESS-STANDARD.md::SC-555",
  "HARNESS-STANDARD.md::SC-556",
  "HARNESS-STANDARD.md::SC-557",
  // SC-559 stays banked after #4199 deleted its test: no test claims it now, but the conformity
  // engine still passes it against workflows/ship.js, so a bare sync would tick it. The row that
  // deletes the workflows removes this entry.
  "HARNESS-STANDARD.md::SC-559",
  "HARNESS-STANDARD.md::SC-566",
  "HARNESS-STANDARD.md::SC-567",
  "HARNESS-STANDARD.md::SC-571",
  "HARNESS-STANDARD.md::SC-572",
  "HARNESS-STANDARD.md::SC-575",
  "HARNESS-STANDARD.md::SC-583",
  "HARNESS-STANDARD.md::SC-584",
  "HARNESS-STANDARD.md::SC-586",
  "HARNESS-STANDARD.md::SC-589",
  "HARNESS-STANDARD.md::SC-603",
  "HARNESS-STANDARD.md::SC-604",
  "HARNESS-STANDARD.md::SC-607",
  "HARNESS-STANDARD.md::SC-608",
  "HARNESS-STANDARD.md::SC-612",
  // SC-621 stays banked after #4213 trimmed its test (the SC-559 case): no test claims it now, but
  // the conformity engine still passes it against workflows/ship.js, so a bare sync would tick it.
  // The row that deletes the workflows removes this entry.
  "HARNESS-STANDARD.md::SC-621",
  "HARNESS-STANDARD.md::SC-629",
  "HARNESS-STANDARD.md::SC-631",
  "HARNESS-STANDARD.md::SC-633",
  "HARNESS-STANDARD.md::SC-636",
  "HARNESS-STANDARD.md::SC-642",
  "HARNESS-STANDARD.md::SC-643",
  "HARNESS-STANDARD.md::SC-644",
  "HARNESS-STANDARD.md::SC-650",
  "HARNESS-STANDARD.md::SC-651",
  "HARNESS-STANDARD.md::SC-652",
  "HARNESS-STANDARD.md::SC-653",
  "HARNESS-STANDARD.md::SC-664",
  "HARNESS-STANDARD.md::SC-665",
  "HARNESS-STANDARD.md::SC-666",
  "HARNESS-STANDARD.md::SC-668",
  "HARNESS-STANDARD.md::SC-669",
  "HARNESS-STANDARD.md::SC-672",
  "HARNESS-STANDARD.md::SC-673",
  "HARNESS-STANDARD.md::SC-674",
  "HARNESS-STANDARD.md::SC-675",
  "HARNESS-STANDARD.md::SC-676",
  "HARNESS-STANDARD.md::SC-688",
  "HARNESS-STANDARD.md::SC-689",
  "HARNESS-STANDARD.md::SC-690",
  // SC-853, SC-854, SC-878, SC-879 and SC-1473 stay banked after #4205 deleted or trimmed their
  // tests (the SC-559 case): no test claims them now, but the conformity engine still passes them
  // against workflows/ship.js, so a bare sync would tick them. The row that deletes the workflows
  // removes these entries.
  "HARNESS-STANDARD.md::SC-853",
  "HARNESS-STANDARD.md::SC-854",
  "HARNESS-STANDARD.md::SC-867",
  "HARNESS-STANDARD.md::SC-871",
  "HARNESS-STANDARD.md::SC-872",
  "HARNESS-STANDARD.md::SC-878",
  "HARNESS-STANDARD.md::SC-879",
  "HARNESS-STANDARD.md::SC-881",
  "HARNESS-STANDARD.md::SC-1446",
  "HARNESS-STANDARD.md::SC-1448",
  "HARNESS-STANDARD.md::SC-1465",
  "HARNESS-STANDARD.md::SC-1473",
  "HARNESS-STANDARD.md::SC-2049",
  "HARNESS-STANDARD.md::SC-2121",
  "HARNESS-STANDARD.md::SC-2772",
  "HARNESS-STANDARD.md::SC-2773",
  "HARNESS-STANDARD.md::SC-2775",
  // Claimed on purpose by tests of partial work, while the spec's own entry
  // says the box stays open.
  "CODE-REVIEW-CONVERGENCE-SPEC.md::CRC-B4",
  "CODE-REVIEW-CONVERGENCE-SPEC.md::CRC-N2",
  // A claim or a conformity pass that may say less than the criterion asks.
  "GATE-CONTRACTS-SPEC.md::SC-2770",
  "HARNESS-STANDARD.md::SC-2767",
  // Retired by ADR-051 under issue 4198 and unticked, but the file each one
  // reads, or the test that claims it, still exists, so the engine or the
  // claim would tick it again. Each stays here until the pipeline deletion
  // or the reader's deletion removes its last source; the no-slack
  // check then reddens that change, and it deletes the line.
  "AGENT-BRIEF-TEMPLATE-SPEC.md::SC-425",
  "DA-COMPLIANCE-SPEC.md::SC-442",
  "DA-COMPLIANCE-SPEC.md::SC-450",
  "GITHUB-API-MIGRATION-SPEC.md::SC-531",
  "GITHUB-API-MIGRATION-SPEC.md::SC-535",
  "HARNESS-GATES.md::SC-1469",
  "INSTRUCTION-COMPLIANCE-SPEC.md::SC-764",
  "INSTRUCTION-COMPLIANCE-SPEC.md::SC-765",
  "INSTRUCTION-COMPLIANCE-SPEC.md::SC-766",
  "INSTRUCTION-COMPLIANCE-SPEC.md::SC-767",
  // The conformity engine passes it although #1256 unticked it: the fields it
  // names appear in no file but a ratchet's own JSON. No test title to reword.
  "bootstrap-data-flow/success-criteria.md::SC-237",
];

const REMEDY_UNBANKED =
  "a bare `bun scripts/sync-sc-status.ts --dry-run` would tick these. Each is either claimed by a test, or " +
  "claimed by no test and passed by the conformity engine. A claimed one ticks only once its test passes: " +
  "this reading runs no test and the script skips a claim whose test fails, so if a claiming test is red, " +
  "fix that first. If the criterion is met, tick it with `--only <ID>` in a pull request that names what " +
  "proves it. If a test's mention is not a claim, move it out of the declaring position " +
  "(.claude/rules/claiming-sc-coverage.md; #3144 did five). If no test claims it and it is not met, the " +
  "conformity pattern that passes it is the defect. Adding it to BARE_SYNC_BANKED banks a drift nobody resolved.";
const REMEDY_SLACK =
  "the tree no longer flips these, because each was ticked or its claim went away. Delete them from " +
  "BARE_SYNC_BANKED in the same change, or the bank would let them return unnoticed.";

describe("#3165: a bare sync-sc-status dry run flips nothing beyond what is banked", () => {
  let reading: string[] | null = null;
  const treeFlips = () => (reading ??= bareSyncFlips(REPO));

  test("the reading is non-empty, so the two cases below are not vacuous", () => {
    // Red at zero, on purpose. When the bank empties, delete this case and the
    // bank, and assert the reading is [] instead: the zero-flip check #3165
    // asked for.
    expect(treeFlips().length, "nothing was read at all").toBeGreaterThan(0);
  });

  test("every criterion a bare sync would tick is banked by name", () => {
    const { unbanked } = bareSyncBankViolations(treeFlips(), BARE_SYNC_BANKED);
    expect(unbanked, `${REMEDY_UNBANKED}\n${unbanked.join("\n")}`).toEqual([]);
  });

  test("the bank carries no slack: every banked criterion would still be ticked", () => {
    const { slack } = bareSyncBankViolations(treeFlips(), BARE_SYNC_BANKED);
    expect(slack, `${REMEDY_SLACK}\n${slack.join("\n")}`).toEqual([]);
  });

  describe("planted", () => {
    const SPEC =
      "---\ndoc-type: spec\ntestable: true\n---\n\n# Demo\n\n" +
      "- [ ] SC-9365: the demo works\n" +
      "- [ ] SC-9366: lib/demo.ts contains [demoThing]\n" +
      "- [ ] SC-9367: nothing in the tree speaks to this one\n" +
      "- [ ] SC-9368: lib/demo.ts contains [missingThing]\n";
    const UNCLAIMED_TEST = 'import { test, expect } from "bun:test";\ntest("the demo works", () => expect(1).toBe(1));\n';
    // The second title claims a criterion whose keyword lib/demo.ts lacks, so
    // the drift leg is what keeps it out of both readings.
    const CLAIMED_TEST =
      'import { test, expect } from "bun:test";\ntest("SC-9365: the demo works", () => expect(1).toBe(1));\n' +
      'test("SC-9368: the missing thing", () => expect(1).toBe(1));\n';

    function plant(testSource: string): string {
      const root = mkdtempSync(join(tmpdir(), "rg-3165-bare-sync-"));
      mkdirSync(join(root, "specs"), { recursive: true });
      mkdirSync(join(root, "test"), { recursive: true });
      mkdirSync(join(root, "lib"), { recursive: true });
      writeFileSync(join(root, "specs", "DEMO-SPEC.md"), SPEC);
      writeFileSync(join(root, "lib", "demo.ts"), "export const demoThing = 1;\n");
      writeFileSync(join(root, "test", "demo.test.ts"), testSource);
      return root;
    }

    test("a test title gaining a criterion id in a declaring position turns the check red", () => {
      const root = plant(UNCLAIMED_TEST);
      try {
        // Before: only the conformity pass, and it is banked. No test names
        // it, so the remedy has to say what to do about a flip like this one.
        const banked = ["DEMO-SPEC.md::SC-9366"];
        expect(bareSyncFlips(root)).toEqual(banked);
        expect(REMEDY_UNBANKED).toContain("claimed by no test and passed by the conformity engine");
        expect(bareSyncBankViolations(bareSyncFlips(root), banked)).toEqual({ unbanked: [], slack: [] });

        // After: the title names the id, and nothing ticked it.
        writeFileSync(join(root, "test", "demo.test.ts"), CLAIMED_TEST);
        expect(bareSyncBankViolations(bareSyncFlips(root), banked))
          .toEqual({ unbanked: ["DEMO-SPEC.md::SC-9365"], slack: [] });
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    test("a banked criterion the tree stops flipping is slack, and refused", () => {
      const root = plant(UNCLAIMED_TEST);
      try {
        const banked = ["DEMO-SPEC.md::SC-9365", "DEMO-SPEC.md::SC-9366"];
        expect(bareSyncBankViolations(bareSyncFlips(root), banked))
          .toEqual({ unbanked: [], slack: ["DEMO-SPEC.md::SC-9365"] });
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    test("the reading agrees with the script's own dry run", () => {
      // The claim leg, the conformity leg, the drift leg and a criterion none
      // of them reaches, in one tree. The script runs the claiming test, so this is the one case
      // here that spawns: a disagreement means the composition above drifted
      // from the script it stands in for.
      const root = plant(CLAIMED_TEST);
      try {
        const scripted = scriptedFlips(root);
        expect(scripted).toEqual(["DEMO-SPEC.md::SC-9365", "DEMO-SPEC.md::SC-9366"]);
        expect(bareSyncFlips(root)).toEqual(scripted);
        expect(readFileSync(join(root, "specs", "DEMO-SPEC.md"), "utf-8"), "a dry run wrote the spec").toBe(SPEC);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    test("a claim whose test fails is the one place the two readings part, and the remedy says so", () => {
      // Review of #3175. The script runs each claiming file and skips a claim
      // whose test fails; this reading runs nothing. That tree is red in CI on
      // its own, but the failure message must not tell its author to tick.
      const root = plant('import { test, expect } from "bun:test";\ntest("SC-9365: the demo works", () => expect(1).toBe(2));\n');
      try {
        const scripted = scriptedFlips(root);
        expect(scripted).toEqual(["DEMO-SPEC.md::SC-9366"]);
        expect(bareSyncFlips(root).filter(k => !scripted.includes(k))).toEqual(["DEMO-SPEC.md::SC-9365"]);
        expect(REMEDY_UNBANKED).toContain("the script skips a claim whose test fails");
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    /** What the script's own dry run says it would flip, read from what it prints. */
    function scriptedFlips(root: string): string[] {
      const script = join(REPO, "scripts", "sync-sc-status.ts");
      const r = spawnSync("bun", [script, "--dry-run", "--project-root", root], {
        cwd: root, encoding: "utf-8", timeout: 120_000,
      });
      const out = r.stdout + r.stderr;
      expect(r.status, out).toBe(0);
      return [...out.matchAll(/^Would flip \d+ SCs in (\S+): (.+)$/gm)]
        .flatMap(m => m[2].split(", ").map(id => scopedKey(m[1], id)))
        .sort();
    }
  });
});
