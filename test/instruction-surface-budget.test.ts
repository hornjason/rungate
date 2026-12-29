/**
 * Covers SC-2440..SC-2447 and SC-1933..SC-1937
 * (RULE-LIFECYCLE-AND-CONTEXT-BUDGET-SPEC.md).
 *
 * `scripts/check-instruction-surface.ts` — the instruction surface an agent
 * loads, measured and refused when it exceeds its declared budget (#1009,
 * #544).
 *
 * #544 extended the measurement from the launch surface to the PEAK: for
 * every file in the repository, the launch surface plus every scoped rule
 * whose globs match that file. The launch reading is the peak's floor, so one
 * budget governs both and there is no second constant.
 *
 * The case that made this necessary is in this file, below SC-2444: *"a huge
 * path-scoped rule does not blow the budget"* passed, and passed for a reason
 * it never stated — its fixture plants a rule scoped to `src/**` in a tree
 * with no `src/` directory. The glob matched nothing, so the exclusion was
 * never tested against a file that would have exercised it. On the real tree
 * the same hole was 9,484 real bytes: `harness-managed.md` is path-scoped,
 * was excluded at `bytes: 0`, and put `.claude/agents/aditi.md` at 66,124
 * against a 64,000 budget that reported clean.
 *
 * The defect this guards is not "a file got long". It is that the growth is
 * invisible from inside: every agent pays 44,000 tokens before it reads its
 * issue, nothing in the repository states the number, and the only reason it
 * was ever measured is that somebody read a system prompt by hand. #1009 moved
 * 120,256 bytes of measurement records into `reference/`; without an enforced
 * number they come back, because each individual addition is defensible.
 *
 * Every negative case runs TWICE: once against the real script, and once
 * against a mutant copy whose single exit-code constant is set to 0. The
 * second run is the evidence — "exit code != 0" cannot tell a refusal from a
 * crash, a typo or a module-resolution failure, and
 * `.claude/rules/checks-must-be-able-to-fail.md` counts five shipped bugs of
 * exactly that shape in one day.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";
import {
  MAX_EXPANDED_PATTERNS,
  ORDINARY_ROW_BYTES,
  CONSUMER_BUDGET_SLACK,
  SURFACE_BUDGET_BYTES,
  SurfaceUnmeasured,
  WARN_AT_FRACTION,
  ceiling,
  expandBraces,
  headroom,
  isPathScoped,
  measureConcurrentLoad,
  measureSessionProfiles,
  measureSurface,
  profileOverBudget,
  profileReport,
  ruleBody,
  rulePaths,
} from "../scripts/check-instruction-surface";
import { configuredSessionProfiles, configuredSurfaceBudget } from "../lib/config-loader";
import { instructionSurfaceViolations } from "../lib/conformity";

const REPO_ROOT = join(import.meta.dir, "..");
const SCRIPT = join(REPO_ROOT, "scripts", "check-instruction-surface.ts");
const source = readFileSync(SCRIPT, "utf-8");

const scratch: string[] = [];
afterAll(() => {
  for (const d of scratch.splice(0)) rmSync(d, { recursive: true, force: true });
});

// ── The mutant ───────────────────────────────────────────────────────────
//
// Built once, in a temp directory OUTSIDE the repo. Running it from there is
// what proves the script has no relative imports: a later `from "../lib/..."`
// would make every mutant die on module resolution, exiting non-zero, which
// would read as "the mutation was rejected on the merits" when in fact the
// mutant never ran.
let MUTANT = "";
let MUTANT_DIR = "";

beforeAll(() => {
  MUTANT_DIR = mkdtempSync(join(tmpdir(), "surface-mutant-"));
  scratch.push(MUTANT_DIR);
  const mutated = source.replace(/REFUSE_EXIT\s*=\s*1\b/, "REFUSE_EXIT = 0");
  if (mutated === source) {
    throw new Error(
      "could not build the mutant: no `REFUSE_EXIT = 1` in scripts/check-instruction-surface.ts",
    );
  }
  MUTANT = join(MUTANT_DIR, "check-instruction-surface.ts");
  writeFileSync(MUTANT, mutated);
});

function run(script: string, args: string[]) {
  const r = spawnSync("bun", [script, ...args], { encoding: "utf-8", timeout: 60_000 });
  return { code: r.status, out: r.stdout ?? "", err: r.stderr ?? "" };
}

/** Assert the real script refuses AND that the mutant does not. */
function refusesAndMutantDoesNot(args: string[]) {
  const real = run(SCRIPT, args);
  expect(real.code, `the real script accepted [${args.join(" ")}]\n${real.out}${real.err}`).toBe(1);
  const mutant = run(MUTANT, args);
  expect(
    mutant.code,
    `the mutant (REFUSE_EXIT = 0) still exited ${mutant.code} for [${args.join(" ")}] — ` +
      `this case is not being caught by the refusal under test.\n${mutant.err}`,
  ).toBe(0);
  return real;
}

/**
 * A tree shaped like a scaffolded repo, with the rule bodies given.
 *
 * `opts.files` plants ordinary repository files — the population the peak
 * reading is taken over. Before #544 no fixture here planted one, which is
 * why the scoped-rule exclusion could be asserted against a glob that matched
 * nothing.
 */
function plantedRoot(
  rules: Record<string, string>,
  opts: { claude?: string | null; files?: Record<string, string> } = {},
): string {
  const root = mkdtempSync(join(tmpdir(), "surface-root-"));
  scratch.push(root);
  if (opts.claude !== null) writeFileSync(join(root, "CLAUDE.md"), opts.claude ?? "# rules\n");
  writeFileSync(join(root, "AGENTS.md"), "# project\n");
  mkdirSync(join(root, ".claude", "rules"), { recursive: true });
  for (const [name, body] of Object.entries(rules)) {
    const p = join(root, ".claude", "rules", name);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, body);
  }
  for (const [name, body] of Object.entries(opts.files ?? {})) {
    const p = join(root, name);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, body);
  }
  return root;
}

const filler = (n: number) => "x".repeat(n) + "\n";

// ── The properties the mutant protects ───────────────────────────────────

describe("SC-2440: the refusal has one site, and the mutant can reach it", () => {
  test("REFUSE_EXIT is declared once", () => {
    const decls = source.match(/REFUSE_EXIT\s*=/g) || [];
    expect(
      decls.length,
      "more than one assignment to REFUSE_EXIT — the mutant would only neutralise one of them",
    ).toBe(1);
  });

  test("no refusal bypasses the constant with a literal exit code", () => {
    const literals = source.match(/process\.exit\((?!main|0\))/g) || [];
    expect(
      literals,
      "a literal process.exit() bypasses REFUSE_EXIT, so the mutant cannot neutralise it",
    ).toEqual([]);
  });

  test("the script has no relative imports", () => {
    // Without this, the mutant run from a temp directory dies on module
    // resolution and every negative case reads as caught when it is not.
    const rel = (source.match(/from\s+"\.{1,2}\//g) || []).map(s => s.trim());
    expect(rel, "a relative import would make every mutant run fail to resolve").toEqual([]);
  });

  test("the budget has exactly one declaring position", () => {
    const decls = source.match(/SURFACE_BUDGET_BYTES\s*=/g) || [];
    expect(
      decls.length,
      "a second declaration of the budget is a second number to disagree with the first",
    ).toBe(1);
  });

  test("#1520: the reserved row has exactly one declaring position", () => {
    // Same property as the budget's, and for the same reason: the cases below
    // prove the floor by mutating this constant, and a second spelling of 230
    // would survive the mutation and hold them up.
    const decls = source.match(/ORDINARY_ROW_BYTES\s*=/g) || [];
    expect(
      decls.length,
      "a second declaration of the reserved row is a second number to disagree with the first",
    ).toBe(1);
  });

  test("#1520: nothing compares the peak against the bare budget any more", () => {
    // The floor REPLACED the ceiling rather than joining it. A surviving
    // `peakBytes > budgetBytes` would be the weaker of two deciders over one
    // measurement — it could never fail again, and mutating it would be 0 red.
    const bare = source.match(/peakBytes\s*>\s*\w*\.?budgetBytes/g) || [];
    expect(
      bare,
      "a bare budget comparison is subsumed by the ceiling() comparison and can never fail",
    ).toEqual([]);
  });
});

// ── UNMEASURED fails; it does not skip and it does not pass ──────────────

describe("SC-2441: a reading that could not be taken FAILS", () => {
  test("a tree with no rule files is refused, not scored as a small surface", () => {
    // The single likeliest way this check becomes decorative: the directory
    // moves, the walk finds nothing, the total is 4,538 bytes and the budget
    // is met forever. Zero files is a scan that did not happen.
    const root = plantedRoot({});
    rmSync(join(root, ".claude", "rules"), { recursive: true, force: true });
    const real = refusesAndMutantDoesNot(["--root", root]);
    expect(real.err).toContain("UNMEASURED");
    expect(real.err).toContain("a scan that did not happen");
  });

  test("a tree missing CLAUDE.md is refused rather than measured as lighter", () => {
    const root = plantedRoot({ "a.md": "## A\n\nrule.\n" }, { claude: null });
    const real = refusesAndMutantDoesNot(["--root", root]);
    expect(real.err).toContain("UNMEASURED");
    expect(real.err).toContain("CLAUDE.md");
  });

  test("the library refuses in the same two cases, so the exit is not the only guard", () => {
    const empty = plantedRoot({});
    rmSync(join(empty, ".claude", "rules"), { recursive: true, force: true });
    expect(() => measureSurface(empty)).toThrow(SurfaceUnmeasured);
    const noClaude = plantedRoot({ "a.md": "## A\n\nrule.\n" }, { claude: null });
    expect(() => measureSurface(noClaude)).toThrow(SurfaceUnmeasured);
  });
});

// ── Over budget fails, and says by how much ──────────────────────────────

describe("SC-2442: over the declared budget is a refusal carrying the measurement", () => {
  test("a tree one rule over budget is refused and the message names the file", () => {
    const root = plantedRoot({ "huge.md": `## Huge\n\n${filler(SURFACE_BUDGET_BYTES + 1_000)}` });
    const real = refusesAndMutantDoesNot(["--root", root]);
    expect(real.err).toContain("over the");
    expect(real.err).toContain("huge.md");
    expect(real.err, "the failure must carry the current reading, not only the verdict").toMatch(
      /\d{2},\d{3} bytes/,
    );
  });

  test("the remedy names moving records, not deleting them", () => {
    // The cheapest wrong fix for this check is to delete the records that made
    // the file long — the exact failure `checks-must-be-able-to-fail.md` exists
    // to prevent. A refusal that does not say so invites it.
    const root = plantedRoot({ "huge.md": `## Huge\n\n${filler(SURFACE_BUDGET_BYTES + 10)}` });
    const real = run(SCRIPT, ["--root", root]);
    expect(real.code).toBe(1);
    expect(real.err).toContain("Move the worked examples");
    expect(real.err).toContain("reference/");
  });

  test("a tree just under budget passes, so the refusal is not unconditional", () => {
    // The positive control. Without it, a script that refused everything would
    // satisfy every case above.
    const root = plantedRoot({ "small.md": "## Small\n\nrule.\n" });
    const r = run(SCRIPT, ["--root", root]);
    expect(r.code, `${r.out}${r.err}`).toBe(0);
    // `TOTAL` until #544, when the one line became two: the launch floor and
    // the peak. A single total can no longer say which was compared.
    expect(r.out).toContain("LAUNCH");
    expect(r.out).toContain("PEAK");
  });
});

// ── #1520: the budget reserves one ordinary row ──────────────────────────
//
// #1069's warning was the control for exactly this and it did not work: it
// was in place, it fired on every run, and the tree still reached 37 bytes of
// headroom before anybody acted. These cases bind the refusal that replaced
// it. Each is paired with the input on which the new threshold and the old
// bare budget comparison DISAGREE — without that pair the floor would be
// indistinguishable from the ceiling it replaced.
describe("#1520: a tree with less than one ordinary row of headroom is refused", () => {
  /** Peak sits under the budget and inside the reserved row. */
  const insideTheRow = () => plantedRoot({ "big.md": filler(SURFACE_BUDGET_BYTES - 120) });

  test("under budget but inside the reserved row REFUSES, and the mutant does not", () => {
    const root = insideTheRow();
    const reading = measureConcurrentLoad(root);
    // The disagreement, asserted rather than assumed: the old comparison
    // passes this tree and the new one refuses it. If this fixture ever drifts
    // out of the band the case below would be testing the ordinary over-budget
    // refusal while claiming to test the floor.
    expect(reading.peakBytes, "the fixture is over budget, so it proves nothing new").toBeLessThanOrEqual(
      SURFACE_BUDGET_BYTES,
    );
    expect(
      SURFACE_BUDGET_BYTES - reading.peakBytes,
      "the fixture is not inside the reserved row",
    ).toBeLessThan(ORDINARY_ROW_BYTES);

    const real = refusesAndMutantDoesNot(["--root", root]);
    expect(real.err).toContain("ordinary rule table row");
    expect(real.err, "the refusal must name the ceiling it compared against").toContain(
      ceiling(SURFACE_BUDGET_BYTES).toLocaleString(),
    );
  });

  test("one row of headroom more PASSES — the refusal is the band, not the fixture", () => {
    // The positive control. Without it a script that refused every large tree
    // would satisfy the case above.
    const root = plantedRoot({ "big.md": filler(SURFACE_BUDGET_BYTES - 600) });
    const reading = measureConcurrentLoad(root);
    expect(SURFACE_BUDGET_BYTES - reading.peakBytes).toBeGreaterThan(ORDINARY_ROW_BYTES);
    const r = run(SCRIPT, ["--root", root]);
    expect(r.code, `${r.out}${r.err}`).toBe(0);
  });

  test("setting the reserved row to 0 stops the refusal — so the constant is load-bearing", () => {
    // The mutation that matters here is not REFUSE_EXIT (the case above runs
    // it) but ORDINARY_ROW_BYTES itself. At 0 the ceiling collapses back onto
    // the budget and this tree is legal again, which is the pre-#1520
    // behaviour. A case that stayed red under this mutation would be
    // witnessing the ordinary over-budget refusal.
    const mutantSrc = source.replace(/ORDINARY_ROW_BYTES = 230\b/, "ORDINARY_ROW_BYTES = 0");
    expect(mutantSrc, "the ORDINARY_ROW_BYTES declaration moved — the mutation is not applied").not.toBe(
      source,
    );
    const p = join(MUTANT_DIR, "row-mutant.ts");
    writeFileSync(p, mutantSrc);
    const root = insideTheRow();
    expect(run(SCRIPT, ["--root", root]).code, "the real script does not refuse this tree").toBe(1);
    const m = run(p, ["--root", root]);
    expect(m.code, `the row-0 mutant still refused:\n${m.err}`).toBe(0);
  });
});

// ── The population is derived, not spelled ───────────────────────────────

describe("SC-2443: the population is derived from the tree", () => {
  test("a rule file nobody listed is counted", () => {
    // The staleness mode named in the issue: hardcode eleven filenames and the
    // check goes blind the moment somebody adds a twelfth.
    const base = plantedRoot({ "a.md": "## A\n\nrule.\n" });
    const before = measureSurface(base).totalBytes;
    const grown = plantedRoot({ "a.md": "## A\n\nrule.\n", "z-new.md": `## Z\n\n${filler(5_000)}` });
    const after = measureSurface(grown).totalBytes;
    expect(after - before, "a newly added rule file did not move the total").toBeGreaterThan(4_900);
  });

  test("a rule in a nested directory is counted", () => {
    const flat = plantedRoot({ "a.md": "## A\n\nrule.\n" });
    const nested = plantedRoot({ "a.md": "## A\n\nrule.\n", "sub/b.md": `## B\n\n${filler(3_000)}` });
    expect(measureSurface(nested).totalBytes - measureSurface(flat).totalBytes).toBeGreaterThan(
      2_900,
    );
  });
});

// ── What loads at launch, and what does not ──────────────────────────────

describe("SC-2444: a path-scoped rule is not part of the launch surface", () => {
  test("a huge path-scoped rule is not in the LAUNCH surface", () => {
    // `paths:` is the only frontmatter key Claude Code reads; a rule carrying
    // one loads on demand. Counting it at launch would make the budget a
    // number about a surface no agent pays for, and the first fix anyone
    // reached for — narrowing a glob — would not move it.
    //
    // #544: this fixture plants NO file under `src/`, so the glob matches
    // nothing and the rule is free at the peak as well as at launch. That is
    // what the case is now about, and the paired case below is the one that
    // plants the file. Until #544 only this half existed, and it read as
    // proof that a scoped rule is free — which on the real tree cost 9,484
    // bytes of unmeasured `harness-managed.md`.
    const huge = `---\npaths:\n  - "src/**"\n---\n\n## Huge\n\n${filler(SURFACE_BUDGET_BYTES * 2)}`;
    const root = plantedRoot({ "scoped.md": huge });
    const r = run(SCRIPT, ["--root", root]);
    expect(r.code, `${r.out}${r.err}`).toBe(0);
    expect(r.out).toContain("path-scoped");
    expect(measureSurface(root).totalBytes).toBeLessThan(1_000);
    expect(measureConcurrentLoad(root).peakFile, "no file matches `src/**` in this tree").toBe(
      null,
    );
  });

  test("the SAME rule with one matching file present IS refused at the peak", () => {
    // The input on which the two readings differ, and the whole of #544: the
    // bytes are identical, the frontmatter is identical, and the only change
    // is that the tree now contains a file the glob matches.
    const huge = `---\npaths:\n  - "src/**"\n---\n\n## Huge\n\n${filler(SURFACE_BUDGET_BYTES * 2)}`;
    const root = plantedRoot({ "scoped.md": huge }, { files: { "src/app.ts": "export {};\n" } });
    const real = refusesAndMutantDoesNot(["--root", root]);
    expect(real.err).toContain("peak instruction surface");
    expect(real.err).toContain("src/app.ts");
    expect(real.err).toContain("scoped.md");
    // The launch reading on this same tree is tiny. Without this line the
    // case would also pass if the peak had simply started billing every
    // scoped rule unconditionally, which is the over-correction.
    expect(measureSurface(root).totalBytes).toBeLessThan(1_000);
  });

  test("the same body without `paths:` DOES blow it — the exclusion is load-bearing", () => {
    // The input on which the scoped and unscoped readings differ. Without this
    // the exclusion could be unconditional and every case above would pass.
    const body = `## Huge\n\n${filler(SURFACE_BUDGET_BYTES * 2)}`;
    refusesAndMutantDoesNot(["--root", plantedRoot({ "unscoped.md": `---\ndescription: x\n---\n\n${body}` })]);
  });

  test("isPathScoped reads the frontmatter block and not the body", () => {
    expect(isPathScoped('---\npaths:\n  - "a"\n---\n\nbody\n')).toBe(true);
    expect(isPathScoped("---\ndescription: x\n---\n\npaths: not frontmatter\n")).toBe(false);
    expect(isPathScoped("## no frontmatter\n\npaths: nope\n")).toBe(false);
  });
});

describe("SC-2445: the measurement is of the body, because frontmatter is stripped", () => {
  test("frontmatter does not count toward the budget", () => {
    const bare = plantedRoot({ "a.md": "## A\n\nrule.\n" });
    const stamped = plantedRoot({
      "a.md": `---\ndescription: ${"d".repeat(2_000)}\ngenerated-sha: abc\n---\n\n## A\n\nrule.\n`,
    });
    expect(
      measureSurface(stamped).totalBytes,
      "frontmatter is stripped before a rule enters context, so it must not be billed",
    ).toBe(measureSurface(bare).totalBytes);
  });

  test("ruleBody strips exactly one leading block", () => {
    expect(ruleBody("---\na: 1\n---\n\nbody\n")).toBe("body\n");
    expect(ruleBody("no frontmatter\n")).toBe("no frontmatter\n");
  });
});

// ── This repository, measured ────────────────────────────────────────────

describe("SC-2446: this repository is inside its own budget", () => {
  test("the real tree measures under SURFACE_BUDGET_BYTES at its PEAK", () => {
    // #544: this was `measureSurface` — the launch floor — and it was green
    // while editing any file under `.claude/agents/**` or `.claude/rules/**`
    // cost 66,124 bytes. The peak is what an agent pays; the floor is what it
    // pays before it does anything.
    // #1520: against `ceiling(...)`, not the bare budget. One threshold, the
    // same one `main()` compares against — a second, weaker assertion here
    // would be a decider that can never fail.
    const reading = measureConcurrentLoad(REPO_ROOT);
    expect(
      reading.peakBytes,
      `the peak surface is ${reading.peakBytes} bytes on ${reading.peakFile} against a budget ` +
        `of ${SURFACE_BUDGET_BYTES} less ${ORDINARY_ROW_BYTES} bytes reserved for one ordinary ` +
        `rule table row. Narrow a glob, or move a record into reference/ and route to it from ` +
        `.claude/rules/docs-routing.md — see #1009, #544 and #1520. Raising the budget is a ` +
        `decision, not a fix.`,
    ).toBeLessThanOrEqual(ceiling(SURFACE_BUDGET_BYTES));
  });

  test("the reading is not vacuously small", () => {
    // Guards the guard. A walk that found one file would pass the case above
    // for the worst possible reason.
    const reading = measureSurface(REPO_ROOT);
    const loaded = reading.entries.filter(e => !e.excluded);
    // 9 launch files until #3676 scoped commands-routing.md, then 8; #4266 scoped the rest, leaving
    // CLAUDE.md, AGENTS.md and agent-principles.md at launch. A walk that lost the tree finds 1-2,
    // so the launch floor is 3, and the whole population (scoped rules too) stays above 7.
    expect(loaded.length, "too few files in the population — the walk is broken").toBeGreaterThan(2);
    expect(reading.entries.length, "too few files in the whole population — the walk is broken").toBeGreaterThan(7);
    expect(reading.totalBytes, "the total is implausibly small").toBeGreaterThan(8_000);
    expect(loaded.map(e => e.file)).toContain("CLAUDE.md");
    expect(loaded.map(e => e.file)).toContain("AGENTS.md");
    expect(loaded.map(e => e.file)).toContain(".claude/rules/agent-principles.md");
  });

  test("SC-2447: the budget tracks the tree and cannot be inflated past it", () => {
    /**
     * Added because the battery said to add it. Predicted 3 red for the
     * mutation `SURFACE_BUDGET_BYTES = 64_000` → `10_000_000`; measured **0**.
     *
     * The cause is the shape this repository calls an assertion that holds
     * vacuously: every fixture above sizes its filler from the constant, so
     * raising the constant raises the fixtures with it and no case can tell
     * one budget from another. The check enforced that the surface was under
     * *some* number — which is the thing the issue says a budget must not be.
     *
     * The input on which mutant and original differ is this repository's own
     * tree: at 64,000 the budget sits 15% above the 55,764 it was set from; at
     * 10,000,000 it sits 17,840% above and governs nothing. So the bound is
     * stated against the MEASUREMENT rather than against a second constant —
     * a second constant would be two deciders that agree, and the mutation of
     * either would leave the other holding the case up.
     *
     * The budget bounded is the one this tree is held to: its configured
     * `instructionSurface.budgetBytes` (#4598 set 52,000 in
     * `.claude/rungate/config.json`, 1.34x the trimmed peak of 38,842; #5307
     * cut the census table and config-access's incident history, peak 34,989,
     * and set 47,200; #5314 cut incident history from CLAUDE.md and the
     * claim-coverage rule, peak 34,534, and set 46,612; ADR-054 turned the commands-routing table into a pointer to `--help`, peak 32,126, and set 43,362; ADR-054 row 2 scoped the harness-only spec routing rule to `specs/**`, peak 27,962, and set 37,700: under 1.35x of 27,962 (37,749), under both this checkout's reading and the scaffold clone's, which CI holds the budget to), else the
     * 64,000 consumer default. The ratio is CONSUMER_BUDGET_SLACK (1.35), as SC-2447's text says
     * ("within 35%"); #4598 trimmed four rules and left the 64,000 default 65%
     * above the peak, so this tree configures its own budget instead of
     * relaxing the ratio. 1.35 is headroom for roughly two more rules of ordinary size. Raising
     * the budget to accommodate real growth stays legal and stays one visible
     * line in the diff; inflating it so it stops binding does not.
     */
    // #544: bound against the PEAK, because the peak is what the budget now
    // governs. Binding it to the launch floor while the comparison was
    // against the peak would be the two-deciders shape in miniature.
    const measured = measureConcurrentLoad(REPO_ROOT).peakBytes;
    const ceiling = Math.round(measured * CONSUMER_BUDGET_SLACK);
    const held = configuredSurfaceBudget(REPO_ROOT) ?? SURFACE_BUDGET_BYTES;
    expect(
      held,
      `the budget is ${held} against a measured surface of ${measured}. A budget ` +
        `more than 35% above what it governs is a number that cannot go red. Move a record into ` +
        `reference/ instead of raising it (#1009).`,
    ).toBeLessThanOrEqual(ceiling);
  });

  test("the script agrees with the library on this repository", () => {
    // Two readers of one fact would be a pair that cannot disagree if the
    // script recomputed the total itself. It does not — this asserts that.
    const r = run(SCRIPT, ["--root", REPO_ROOT, "--json"]);
    expect(r.code, `${r.out}${r.err}`).toBe(0);
    const emitted = JSON.parse(r.out);
    expect(emitted.totalBytes).toBe(measureSurface(REPO_ROOT).totalBytes);
    expect(emitted.concurrent.peakBytes).toBe(measureConcurrentLoad(REPO_ROOT).peakBytes);
  });
});

// ── #3150: the edit-time rules load on demand ────────────────────────────

/**
 * The four rules a session needs only while it edits. Each list starts with
 * the globs #3150 names; review rounds 1 and 2 on PR #3177 added every other
 * repository path the rule's own text names, as the named-paths case below
 * requires. Written out rather than read back from the files, because a list
 * derived from the thing it checks agrees with it by construction.
 *
 * In this repository all four are hand-authored: none carries a
 * `generated-sha:` stamp, and `scaffold . --fix` preserves them, so their
 * frontmatter is source here, not generated output.
 */
const EDIT_TIME_RULES: Record<string, string[]> = {
  "self-referential-tests.md": [
    "test/**", "specs/**", "lib/**", "scripts/**", "docs/**", ".claude/rules/**",
    "gates/**", "hooks/**", "bin/**", "workflows/**", ".github/**",
    "prompts/**", "config/**", ".claude/*.json", ".claude/rungate/**", "package.json", ".gitignore",
  ],
  "checks-must-be-able-to-fail.md": ["test/**", "gates/**", "lib/**", "scripts/**", "hooks/**", ".github/workflows/**"],
  "config-access.md": [
    "lib/**", "scripts/**", "workflows/**", "test/config-access-adoption.test.ts",
    ".claude/rungate/**", ".claude/config-access-ratchet.json",
  ],
  "claiming-sc-coverage.md": ["test/**", "lib/sc-claim-forms.ts", "scripts/sync-sc-status.ts"],
};

describe("#3150: the four edit-time rules load only when a matching file is touched", () => {
  const ruleText = (name: string) => readFileSync(join(REPO_ROOT, ".claude", "rules", name), "utf-8");

  for (const [name, globs] of Object.entries(EDIT_TIME_RULES)) {
    test(`${name} is scoped to exactly ${globs.join(", ")}`, () => {
      expect(rulePaths(ruleText(name))).toEqual(globs);
    });
  }

  test("none of the four is billed at launch", () => {
    const entries = measureSurface(REPO_ROOT).entries;
    for (const name of Object.keys(EDIT_TIME_RULES)) {
      const entry = entries.find(e => e.file === `.claude/rules/${name}`);
      expect(entry, `${name} is missing from the walk`).toBeDefined();
      expect(entry!.excluded, `${name} still loads in every session`).not.toBeNull();
    }
  });

  test("a file the scorecard asks about loads its rule, and an unrelated file loads none", () => {
    // Matched with Bun.Glob, the matcher measureConcurrentLoad uses, over the
    // globs as the rule files declare them.
    const loadedOn = (file: string) =>
      Object.keys(EDIT_TIME_RULES).filter(name => rulePaths(ruleText(name)).some(g => new Bun.Glob(g).match(file)));
    expect(loadedOn("lib/config-loader.ts")).toContain("config-access.md");
    expect(loadedOn("scripts/census-routing.ts")).toContain("self-referential-tests.md");
    expect(loadedOn("test/rule-provenance.test.ts")).toContain("claiming-sc-coverage.md");
    expect(loadedOn("lib/sc-claim-forms.ts")).toContain("claiming-sc-coverage.md");
    expect(loadedOn(".github/workflows/ci.yml")).toContain("checks-must-be-able-to-fail.md");
    expect(loadedOn("config/check-registry.json")).toContain("self-referential-tests.md");
    expect(loadedOn("tsconfig.json")).toEqual([]);
    expect(loadedOn("reference/check-failure-worked-instances.md")).toEqual([]);
  });

  test("every repository path a scoped rule names in backticks is inside its own globs, but the kinds NOT_GOVERNED names", () => {
    // Round 1 on PR #3177: claiming-sc-coverage names lib/sc-claim-forms.ts as
    // its owner, and test/** alone never loaded it there. Round 2: this search
    // read nine top-level directories only, so the config/ and .claude/ files
    // the rules tell you to edit were invisible to it. It now reads every
    // backticked token naming a path present in this tree: a directory is
    // probed with a file inside it, and a `*` with a literal name.
    const NOT_GOVERNED: [RegExp, string][] = [
      [/^reference\//, "a worked record the rule points to for reading"],
      [/^\.claude\/rules\//, "another rule it cites"],
      [/^(AGENTS|CLAUDE)\.md$/, "Read at session start by instruction, and a scoped rule loads on Read as well as Edit, so a glob here loads it in sessions that edit nothing"],
    ];
    const present = (token: string) => {
      const parts = token.split("/");
      const glob = parts.findIndex(s => s.includes("*"));
      const base = (glob === -1 ? parts : parts.slice(0, glob)).join("/").replace(/\/$/, "");
      return base !== "" && existsSync(join(REPO_ROOT, base));
    };
    const probe = (token: string) => {
      const p = token.replace(/\*+/g, "x");
      const dir = token.endsWith("/") || (!token.includes("*") && statSync(join(REPO_ROOT, token)).isDirectory());
      return dir ? `${p.replace(/\/$/, "")}/x` : p;
    };
    let sites = 0;
    const outside: string[] = [];
    for (const name of Object.keys(EDIT_TIME_RULES)) {
      const text = ruleText(name);
      const globs = rulePaths(text).map(g => new Bun.Glob(g));
      const tokens = new Set([...text.matchAll(/`([^`\s]+)`/g)].map(m => m[1]!.replace(/:\d+$/, "")));
      for (const token of tokens) {
        if (!/[/.]/.test(token) || !present(token) || NOT_GOVERNED.some(([re]) => re.test(token))) continue;
        sites++;
        if (!globs.some(g => g.match(probe(token)))) outside.push(`${name}: ${token}`);
      }
    }
    // #5307: 36 named paths remain after the self-referential-tests rule's
    // census table (most of the paths it named) became a pointer to
    // `census-routing.ts --all`. The floor still has to fail on a search that
    // read nothing, so it sits just under the measured population.
    expect(sites, "the search found no named paths, so it read nothing").toBeGreaterThan(30);
    expect(
      outside,
      `each path must match one of its rule's globs, or be a kind that is not governed: ` +
        NOT_GOVERNED.map(([re, why]) => `${re.source} (${why})`).join("; "),
    ).toEqual([]);
  });
});

// ── #544: the peak, not the floor ────────────────────────────────────────

describe("SC-1933: the peak is the launch surface plus one file's scoped rules", () => {
  test("the reading names the maximum and the file that produces it", () => {
    const root = plantedRoot(
      {
        "a.md": `---\npaths:\n  - "lib/**"\n---\n\n${filler(3_000)}`,
        "b.md": `---\npaths:\n  - "lib/hot.ts"\n---\n\n${filler(2_000)}`,
        "c.md": `---\npaths:\n  - "docs/**"\n---\n\n${filler(9_000)}`,
      },
      { files: { "lib/hot.ts": "x\n", "lib/cold.ts": "x\n", "docs/g.md": "x\n" } },
    );
    const reading = measureConcurrentLoad(root);
    // `lib/hot.ts` loads a.md + b.md = 5,002 of filler; `docs/g.md` loads
    // 9,001 alone. The peak is the single worst FILE, so the larger single
    // rule wins and the overlap does not — which is the distinction a
    // "largest rule" reading and a "most rules" reading both get wrong.
    expect(reading.peakFile).toBe("docs/g.md");
    expect(reading.peakRules.map(r => r.file)).toEqual([".claude/rules/c.md"]);
    expect(reading.peakBytes - reading.launch.totalBytes).toBe(9_001);
  });

  test("overlapping rules on one file are summed", () => {
    const root = plantedRoot(
      {
        "a.md": `---\npaths:\n  - "lib/**"\n---\n\n${filler(3_000)}`,
        "b.md": `---\npaths:\n  - "lib/hot.ts"\n---\n\n${filler(9_000)}`,
      },
      { files: { "lib/hot.ts": "x\n", "lib/cold.ts": "x\n" } },
    );
    const reading = measureConcurrentLoad(root);
    expect(reading.peakFile).toBe("lib/hot.ts");
    expect(reading.peakRules.map(r => r.file)).toEqual([
      ".claude/rules/b.md",
      ".claude/rules/a.md",
    ]);
    expect(reading.peakBytes - reading.launch.totalBytes).toBe(12_002);
  });

  test("the launch surface is the peak's floor, so one budget governs both", () => {
    // The property that makes a second constant unnecessary. Asserted rather
    // than argued: if the peak could come back BELOW the launch reading, the
    // #1009 comparison would have been dropped for a weaker one.
    const reading = measureConcurrentLoad(REPO_ROOT);
    expect(reading.peakBytes).toBeGreaterThanOrEqual(reading.launch.totalBytes);
  });

  test("a walk that loses the tree is UNMEASURED, not a peak equal to the floor", () => {
    // Reachable only because the floor is stated against what the launch
    // reading already read. The mutation: make `walkFiles` skip every
    // directory, which is what a bad SKIP_DIRS entry does.
    const root = plantedRoot({ "a.md": "## A\n\nrule.\n" });
    const mutantSrc = source.replace(
      "const SKIP_DIRS = new Set([",
      "const SKIP_DIRS = new Set([String.raw`.claude`, ",
    );
    expect(mutantSrc, "the SKIP_DIRS declaration moved — this mutation is no longer applied").not.toBe(
      source,
    );
    const p = join(MUTANT_DIR, "walk-mutant.ts");
    writeFileSync(p, mutantSrc);
    const r = run(p, ["--root", root]);
    expect(r.code, `${r.out}${r.err}`).toBe(1);
    expect(r.err).toContain("UNMEASURED");
    expect(r.err).toContain("a walk that did not happen");
    // And the unmutated script is fine on the same tree — so the refusal is
    // the mutation's doing and not the fixture's.
    expect(run(SCRIPT, ["--root", root]).code).toBe(0);
  });
});

describe("SC-1934: over budget at the peak FAILs and names the overlapping rules", () => {
  test("the refusal names every rule loading on the worst file", () => {
    const root = plantedRoot(
      {
        "wide.md": `---\npaths:\n  - "lib/**"\n---\n\n${filler(SURFACE_BUDGET_BYTES / 2)}`,
        "narrow.md": `---\npaths:\n  - "lib/hot.ts"\n---\n\n${filler(SURFACE_BUDGET_BYTES / 2)}`,
      },
      { files: { "lib/hot.ts": "x\n" } },
    );
    const real = refusesAndMutantDoesNot(["--root", root]);
    expect(real.err).toContain("lib/hot.ts");
    expect(real.err).toContain("wide.md");
    expect(real.err).toContain("narrow.md");
  });

  test("glob-narrowing is the FIRST remedy and eviction the last", () => {
    // The spec's order, and the reason for it: an over-budget repository is
    // fixed by making a rule load less often before it is fixed by deleting
    // a rule that is right. A message that led with eviction would get the
    // good rule deleted, which is the cheapest wrong fix here.
    const root = plantedRoot(
      { "wide.md": `---\npaths:\n  - "lib/**"\n---\n\n${filler(SURFACE_BUDGET_BYTES + 10)}` },
      { files: { "lib/hot.ts": "x\n" } },
    );
    const r = run(SCRIPT, ["--root", root]);
    expect(r.code).toBe(1);
    const narrow = r.err.indexOf("NARROW A GLOB");
    const move = r.err.indexOf("Move the worked examples");
    const evict = r.err.indexOf("Evict the rule");
    expect(narrow).toBeGreaterThan(-1);
    expect(narrow).toBeLessThan(move);
    expect(move).toBeLessThan(evict);
  });

  test("the comparison is against the budget it is given, not against a constant", () => {
    /**
     * The #1009 lesson applied to the new reading. Every process-level case
     * above sizes its filler from `SURFACE_BUDGET_BYTES`, so raising the
     * constant raises the fixture and none of them can tell one budget from
     * another — measured as 0 red for that mutation, which is why SC-2447
     * exists.
     *
     * This case names an input on which two budgets differ: one tree, two
     * literal budgets, opposite verdicts. The sizes are literals and do not
     * move when the constant does.
     */
    const root = plantedRoot(
      { "wide.md": `---\npaths:\n  - "lib/**"\n---\n\n${filler(5_000)}` },
      { files: { "lib/hot.ts": "x\n" } },
    );
    const peak = measureConcurrentLoad(root, 4_000).peakBytes;
    expect(peak).toBeGreaterThan(4_000);
    expect(peak).toBeLessThan(8_000);
    expect(measureConcurrentLoad(root, 4_000).budgetBytes).toBe(4_000);
    expect(measureConcurrentLoad(root, 8_000).budgetBytes).toBe(8_000);
  });
});

describe("SC-1935: the total rule count is not capped — only concurrent load is", () => {
  test("forty rules that never co-match cost one rule's worth", () => {
    // The reading a count-based cap gets backwards. `docs/research/context-
    // management.md` measures collapse past ~16 rules IN CONTEXT; forty that
    // never load together are never in context together.
    const rules: Record<string, string> = {};
    const files: Record<string, string> = {};
    for (let i = 0; i < 40; i++) {
      rules[`r${i}.md`] = `---\npaths:\n  - "mod${i}/**"\n---\n\n${filler(1_000)}`;
      files[`mod${i}/a.ts`] = "x\n";
    }
    const reading = measureConcurrentLoad(plantedRoot(rules, { files }));
    expect(reading.peakBytes - reading.launch.totalBytes).toBe(1_001);
    expect(run(SCRIPT, ["--root", plantedRoot(rules, { files })]).code).toBe(0);
  });

  test("two rules that always co-match cost two", () => {
    // The other half. Without it, a check that ignored overlap entirely
    // would satisfy the case above.
    const root = plantedRoot(
      {
        "a.md": `---\npaths:\n  - "mod/**"\n---\n\n${filler(1_000)}`,
        "b.md": `---\npaths:\n  - "mod/**"\n---\n\n${filler(1_000)}`,
      },
      { files: { "mod/a.ts": "x\n" } },
    );
    const reading = measureConcurrentLoad(root);
    expect(reading.peakBytes - reading.launch.totalBytes).toBe(2_002);
  });
});

describe("SC-1936: a glob matching every file is reported as unscoped", () => {
  test("a rule scoped to `**` is refused, naming the rule and the count", () => {
    // An un-narrowed glob converts a mined rule into a baseline one while
    // still reading as scoped — so it is excluded from the launch surface
    // and paid on every file. Strictly worse than declaring no `paths:`.
    const root = plantedRoot(
      { "everything.md": `---\npaths:\n  - "**"\n---\n\n${filler(500)}` },
      { files: { "lib/a.ts": "x\n" } },
    );
    const real = refusesAndMutantDoesNot(["--root", root]);
    expect(real.err).toContain("UNSCOPED");
    expect(real.err).toContain("everything.md");
    expect(real.err).toContain("A glob that excludes nothing is not a scope");
  });

  test("a rule that misses one file is NOT reported", () => {
    // The positive control. A check that fired on every scoped rule would
    // satisfy the case above and refuse the whole repository.
    const root = plantedRoot(
      { "nearly.md": `---\npaths:\n  - "lib/**"\n---\n\n${filler(500)}` },
      { files: { "lib/a.ts": "x\n", "other/b.ts": "x\n" } },
    );
    expect(measureConcurrentLoad(root).unscoped).toEqual([]);
    expect(run(SCRIPT, ["--root", root]).code).toBe(0);
  });

  test("this repository has no unscoped mined rule", () => {
    expect(measureConcurrentLoad(REPO_ROOT).unscoped.map(r => r.file)).toEqual([]);
  });
});

describe("SC-1937: per-rule glob expansion and size stay inside Claude Code's limits", () => {
  test("brace groups multiply, as the platform counts them", () => {
    expect(expandBraces("{a,b}/{c,d}/*.{ts,tsx}")).toHaveLength(8);
    expect(expandBraces("lib/**")).toEqual(["lib/**"]);
    expect(expandBraces("{a,{b,c}}/x")).toEqual(["a/x", "b/x", "c/x"]);
    // An unclosed brace is not an expansion. Returning [] here would make an
    // over-budget pattern read as costing nothing.
    expect(expandBraces("{a,b/x")).toEqual(["{a,b/x"]);
  });

  test("a rule over the 1,000-pattern budget is refused", () => {
    // 4 groups of 6 alternatives each: 1,296 patterns from one line.
    const g = "{a,b,c,d,e,f}";
    const root = plantedRoot(
      { "many.md": `---\npaths:\n  - "${g}/${g}/${g}/${g}/x.ts"\n---\n\n${filler(100)}` },
      { files: { "lib/a.ts": "x\n" } },
    );
    const real = refusesAndMutantDoesNot(["--root", root]);
    expect(real.err).toContain("GLOB BUDGET");
    expect(real.err).toContain("many.md");
    expect(measureConcurrentLoad(root).globOverruns[0]!.expandedPatterns).toBeGreaterThan(
      MAX_EXPANDED_PATTERNS,
    );
  });

  test("a rule just under the budget is not refused", () => {
    // 3 groups of 6: 216 patterns. The positive control for the case above.
    const g = "{a,b,c,d,e,f}";
    const root = plantedRoot(
      { "few.md": `---\npaths:\n  - "${g}/${g}/${g}/x.ts"\n---\n\n${filler(100)}` },
      { files: { "lib/a.ts": "x\n" } },
    );
    expect(measureConcurrentLoad(root).globOverruns).toEqual([]);
    expect(run(SCRIPT, ["--root", root]).code).toBe(0);
  });

  test("this repository's rules stay inside both limits", () => {
    const reading = measureConcurrentLoad(REPO_ROOT);
    expect(reading.globOverruns.map(r => r.file)).toEqual([]);
    expect(reading.oversized.map(r => r.file)).toEqual([]);
  });
});

// ── #1069: a passing reading reports how close it came ───────────────────
//
// The gate failed at 100% and was silent at 99.94%, so the first report of
// 36 bytes of headroom was a red shard on a file the agent had never opened.
// Each case below is paired with the control that makes it mean something:
// a warning that fires at 95% is only evidence if it is also observed NOT
// firing at 94%, and a warning that does not change the exit code is only
// evidence if the same tree is observed exiting 0.
describe("#1069: headroom is reported, and the last 5% warns without refusing", () => {
  // One tree, two budgets. Measuring one fixture against a budget on either
  // side of the threshold is what rules out the reading moving instead of the
  // threshold deciding — the thing under test is the comparison, not the file.
  const tree = () => plantedRoot({ "a.md": filler(1_000) });

  test("inside the band warns, and one byte of budget more does not", () => {
    const root = tree();
    const measured = measureConcurrentLoad(root).peakBytes;

    // Smallest budget for which `peak / budget` is still below the fraction.
    const justUnder = Math.floor(measured / WARN_AT_FRACTION) + 1;
    expect(headroom(measureConcurrentLoad(root, justUnder)).warn).toBe(false);
    expect(headroom(measureConcurrentLoad(root, justUnder - 1)).warn).toBe(true);
  });

  test("headroom is the budget minus the peak, and goes negative over it", () => {
    const root = tree();
    const measured = measureConcurrentLoad(root).peakBytes;
    expect(headroom(measureConcurrentLoad(root, measured + 500)).bytes).toBe(500);
    // Over budget is a reading, not an absence of one: the refusal is a
    // separate decision and this function must not pre-empt it.
    const over = headroom(measureConcurrentLoad(root, measured - 500));
    expect(over.bytes).toBe(-500);
    expect(over.warn).toBe(true);
  });

  test("the script prints the warning on stderr and still exits 0", () => {
    // 95% of 64,000 is 60,800. A body that size is under the budget, so the
    // only thing that can make this run non-zero is the warning doing more
    // than warn.
    const root = plantedRoot({ "big.md": filler(61_000) });
    const r = run(SCRIPT, ["--root", root]);
    expect(r.code, `${r.out}${r.err}`).toBe(0);
    expect(r.err).toContain("HEADROOM");
    expect(r.out).toContain("HEADROOM");
  });

  test("a tree well under budget prints headroom and no warning", () => {
    const root = plantedRoot({ "small.md": filler(1_000) });
    const r = run(SCRIPT, ["--root", root]);
    expect(r.code, `${r.out}${r.err}`).toBe(0);
    expect(r.out).toContain("HEADROOM");
    expect(r.err).not.toContain("HEADROOM");
  });

  test("--json carries the headroom so a caller need not recompute it", () => {
    const root = tree();
    const r = run(SCRIPT, ["--root", root, "--json"]);
    expect(r.code, `${r.out}${r.err}`).toBe(0);
    const emitted = JSON.parse(r.out);
    expect(emitted.headroom).toEqual(headroom(measureConcurrentLoad(root)));
  });

  test("this repository reports a headroom somebody can act on", () => {
    // Not a second budget — SC-2446 owns that. This asserts the REPORT is
    // live on the real tree: a figure of zero would mean the reading never
    // reached the renderer, which is how 36 bytes went unremarked.
    const h = headroom(measureConcurrentLoad(REPO_ROOT));
    expect(h.bytes, "no headroom left — see SC-2446's remedy").toBeGreaterThan(0);
    expect(h.used).toBeGreaterThan(0);
    expect(h.used).toBeLessThan(1);
  });
});

describe("rulePaths reads both YAML spellings", () => {
  test("block and inline lists both parse, and the body does not", () => {
    // A spelling this misses measures as un-scoped, which moves the rule
    // into the launch surface and changes its BYTES, not only a label.
    expect(rulePaths('---\npaths:\n  - "lib/**"\n  - "gates/**"\ndescription: x\n---\n\nbody\n')).toEqual([
      "lib/**",
      "gates/**",
    ]);
    expect(rulePaths('---\npaths: ["lib/**", "gates/**"]\n---\n\nbody\n')).toEqual([
      "lib/**",
      "gates/**",
    ]);
    expect(rulePaths("---\ndescription: x\n---\n\npaths:\n  - lib/**\n")).toEqual([]);
    expect(rulePaths("## no frontmatter\n")).toEqual([]);
  });

  test("it agrees with isPathScoped on this repository's rules", () => {
    // Two readers of one fact. If `isPathScoped` says scoped and `rulePaths`
    // returns nothing, the rule is excluded from the launch surface AND
    // matches no file — free at both readings, which is the escape hatch.
    for (const r of measureConcurrentLoad(REPO_ROOT).peakRules) {
      expect(r.globs.length, `${r.file} is path-scoped but parsed to zero globs`).toBeGreaterThan(0);
    }
    const scoped = measureSurface(REPO_ROOT).entries.filter(e => e.excluded);
    expect(scoped.length, "no path-scoped rule in the tree — this case is vacuous").toBeGreaterThan(
      0,
    );
    for (const e of scoped) {
      expect(
        rulePaths(readFileSync(join(REPO_ROOT, e.file), "utf-8")).length,
        `${e.file} is excluded from the launch surface but declares no parseable globs`,
      ).toBeGreaterThan(0);
    }
  });
});

// ── #4598: the four largest rule bodies ──────────────────────────────────

/**
 * Written out, not derived: a list read back from the tree agrees with it by
 * construction. These four loaded in nearly every worker session and were
 * 32,674 bytes together on 2026-12-14 (agent-workbench #681, `worker-context`).
 */
const LARGEST_RULES = [
  "self-referential-tests.md",
  "checks-must-be-able-to-fail.md",
  "harness-managed.md",
  "parallel-sessions.md",
];
const LARGEST_RULES_BUDGET_BYTES = 20_000;
/** Below this the run warns (never fails): a routine one-word row edit needs room (#5122). */
const LARGEST_RULES_SLACK_WARN_BYTES = 500;

function slackReading(total: number): { slack: number; low: boolean; text: string } {
  const slack = LARGEST_RULES_BUDGET_BYTES - total;
  const text = slack >= 0
    ? `${slack} bytes of slack under ${LARGEST_RULES_BUDGET_BYTES}`
    : `${-slack} bytes OVER ${LARGEST_RULES_BUDGET_BYTES}; trim at least ${-slack} bytes`;
  return { slack, low: slack < LARGEST_RULES_SLACK_WARN_BYTES, text };
}

/** Early signal only: warns through `warn` when slack is low, and never throws (#5122). */
function warnIfLow(reading: { low: boolean }, warn: (msg: string) => void = console.warn): boolean {
  if (reading.low) warn(`WARNING: trim a record before the next edit`);
  return reading.low;
}

/** Section names that code, tests and rules cite; a rename needs every citation changed with it. */
const CITED_SECTIONS: Record<string, string[]> = {
  "self-referential-tests.md": ["## Tier 1", "## Tier 2", "Cannot find module", "## If you are writing one of these"],
  "checks-must-be-able-to-fail.md": [
    "Fail-open error handling", "A detector narrower than what it detects", "Assertions that hold vacuously",
    "Two deciders that agree", "A case that goes green under the WRONG fix",
    "Green on the exit code, witnessing the wrong mechanism", "A battery that varies one axis",
    "## For a script whose job is to exit non-zero", "## For a gate check, where the guard is itself a test",
    "prove it fails", "watch it go red", "Seven shapes to watch for",
  ],
  "harness-managed.md": ["| File | Strategy |", "`.github/workflows/ai-review.yml`"],
  "parallel-sessions.md": ["## Claim the issue before you write code", "## Pin the head when you merge"],
};

describe("#4598: the four largest rule bodies fit 20,000 bytes together", () => {
  const body = (f: string) => ruleBody(readFileSync(join(REPO_ROOT, ".claude", "rules", f), "utf-8"));

  test("together they measure at most LARGEST_RULES_BUDGET_BYTES", () => {
    const sizes = LARGEST_RULES.map(f => [f, Buffer.byteLength(body(f))] as const);
    const total = sizes.reduce((n, [, b]) => n + b, 0);
    const reading = slackReading(total);
    // Bun prints an assertion message only on a failure, so the reading is
    // logged on every run: a pass states how much room a routine row edit has
    // (#5122), and a fail also carries it, with how many bytes to trim.
    console.log(`four largest rule bodies: ${reading.text}`);
    expect(total, `${reading.text}; bodies are ${sizes.map(([f, b]) => `${f} ${b}`).join(", ")}; move a record to reference/ or docs/, never a rule statement`)
      .toBeLessThanOrEqual(LARGEST_RULES_BUDGET_BYTES);
    // Early signal only: this never fails the run, or the cliff just moves 500 bytes earlier.
    warnIfLow(reading);
  });

  test("warnIfLow prints the warning below 500 bytes of slack and prints nothing above", () => {
    const seen: string[] = [];
    expect(warnIfLow(slackReading(19_501), m => seen.push(m))).toBe(true);
    expect(seen).toEqual(["WARNING: trim a record before the next edit"]);
    seen.length = 0;
    expect(warnIfLow(slackReading(19_400), m => seen.push(m))).toBe(false);
    expect(seen).toEqual([]);
  });

  test("slackReading names the bytes left, the bytes over, and flags low slack", () => {
    expect(slackReading(19_400)).toEqual({ slack: 600, low: false, text: "600 bytes of slack under 20000" });
    expect(slackReading(19_999).low).toBe(true);
    expect(slackReading(19_999).text).toBe("1 bytes of slack under 20000");
    expect(slackReading(20_100)).toEqual({ slack: -100, low: true, text: "100 bytes OVER 20000; trim at least 100 bytes" });
  });

  test("the cut kept the sections other files cite, so the budget is not met by emptying them", () => {
    for (const f of LARGEST_RULES) {
      const text = body(f);
      expect(Buffer.byteLength(text), `${f} is implausibly small`).toBeGreaterThan(3_000);
      for (const anchor of CITED_SECTIONS[f]) {
        expect(text, `${f} lost the section or phrase "${anchor}", which is cited`).toContain(anchor);
      }
    }
  });
});

// ── #5288: the surface a session KIND loads, not only the repository's ───
//
// `measureConcurrentLoad` sees a root's CLAUDE.md, AGENTS.md and rules. A
// session also loads its agent body file and its brief, which that reading
// never opens. A profile names them; its files join the launch floor and the
// peak, and the one `ceiling()` decides.

describe("#5288: session profiles count the files a session kind loads", () => {
  /** A small tree: launch is a few hundred bytes, so a profile's files decide the result. */
  const small = () => plantedRoot({ "a.md": filler(200) }, { files: { "src/a.ts": "export {};\n" } });
  const KINDS = ["helm", "ops", "coordinator", "builder", "decisions", "bridge", "worker", "shepherd"];

  function profilesFile(profiles: unknown): string {
    const dir = mkdtempSync(join(tmpdir(), "surface-profiles-"));
    scratch.push(dir);
    const p = join(dir, "profiles.json");
    writeFileSync(p, JSON.stringify(profiles));
    return p;
  }

  test("a profile whose brief pushes the session over the ceiling FAILS, and the mutant does not", () => {
    const root = small();
    writeFileSync(join(root, "shepherd-brief.md"), filler(SURFACE_BUDGET_BYTES));
    const file = profilesFile([{ name: "shepherd", briefFile: "shepherd-brief.md" }]);
    const real = refusesAndMutantDoesNot(["--root", root, "--profiles", file]);
    expect(real.err).toContain("shepherd");
    expect(real.err).toMatch(/launch [\d,]+ bytes/);
    expect(real.err).toMatch(/peak [\d,]+ bytes/);
  });

  test("the SAME tree with the profile's brief left out of the count is green: the case can fail", () => {
    const root = small();
    writeFileSync(join(root, "shepherd-brief.md"), filler(SURFACE_BUDGET_BYTES));
    const without = profilesFile([{ name: "shepherd", agentFile: "agent.md" }]);
    writeFileSync(join(root, "agent.md"), filler(100));
    const r = run(SCRIPT, ["--root", root, "--profiles", without]);
    expect(r.code, r.err).toBe(0);
  });

  test("an unreadable profile file reads UNMEASURED and fails; it is never 0 bytes", () => {
    const root = small();
    const file = profilesFile([{ name: "worker", briefFile: "no-such-brief.md" }]);
    const real = refusesAndMutantDoesNot(["--root", root, "--profiles", file]);
    expect(real.err).toContain("UNMEASURED");
    expect(real.err).toContain("no-such-brief.md");
    const reading = measureConcurrentLoad(root);
    expect(() => measureSessionProfiles(root, [{ name: "worker", briefFile: "no-such-brief.md" }], reading)).toThrow(
      SurfaceUnmeasured,
    );
  });

  test("a path that leaves the root is UNMEASURED, not read", () => {
    const root = small();
    const reading = measureConcurrentLoad(root);
    for (const bad of ["../outside.md", "/etc/hostname", "a/../../b.md"]) {
      expect(() => measureSessionProfiles(root, [{ name: "x", briefFile: bad }], reading), bad).toThrow(SurfaceUnmeasured);
    }
  });

  test("a profile that names no file is refused: it would count as 0", () => {
    const root = small();
    const reading = measureConcurrentLoad(root);
    expect(() => measureSessionProfiles(root, [{ name: "x" }], reading)).toThrow(SurfaceUnmeasured);
  });

  test("all eight session kinds print their launch and peak bytes, launch = floor + files, peak >= launch", () => {
    const root = small();
    const reading = measureConcurrentLoad(root);
    const profiles = KINDS.map((name, i) => {
      const f = `kinds/${name}.md`;
      mkdirSync(join(root, "kinds"), { recursive: true });
      writeFileSync(join(root, f), filler(1_000 * (i + 1)));
      return i < 6 ? { name, agentFile: f } : { name, briefFile: f };
    });
    const out = measureSessionProfiles(root, profiles, reading);
    expect(out.map(r => r.name)).toEqual(KINDS);
    out.forEach((r, i) => {
      const want = reading.launch.totalBytes + 1_000 * (i + 1) + 1;
      expect(r.launchBytes, r.name).toBe(want);
      expect(r.peakBytes, r.name).toBeGreaterThanOrEqual(r.launchBytes);
      expect(profileOverBudget(r), r.name).toBe(false);
      expect(profileReport(r), r.name).toContain(`${r.launchBytes.toLocaleString()}`);
    });
    const cli = run(SCRIPT, ["--root", root, "--profiles", profilesFile(profiles)]);
    expect(cli.code, cli.err).toBe(0);
    for (const k of KINDS) expect(cli.out, k).toMatch(new RegExp(`PROFILE ${k}\\b.*launch [\\d,]+.*peak [\\d,]+`));
  });

  test("the peak adds the profile's files to the worst file's scoped rules", () => {
    const root = plantedRoot(
      { "s.md": `---\npaths:\n  - "src/**"\n---\n${filler(500)}` },
      { files: { "src/a.ts": "export {};\n", "agent.md": filler(300) } },
    );
    const reading = measureConcurrentLoad(root);
    expect(reading.peakBytes).toBeGreaterThan(reading.launch.totalBytes);
    const [r] = measureSessionProfiles(root, [{ name: "k", agentFile: "agent.md" }], reading);
    expect(r!.launchBytes).toBe(reading.launch.totalBytes + 300 + 1);
    expect(r!.peakBytes).toBe(reading.peakBytes + 300 + 1);
  });

  test("a profile over its budget is judged by overPeakBudget's ceiling, so the reserved row applies", () => {
    const root = small();
    const reading = measureConcurrentLoad(root);
    const room = ceiling(SURFACE_BUDGET_BYTES) - reading.peakBytes;
    writeFileSync(join(root, "fits.md"), "x".repeat(room));
    writeFileSync(join(root, "over.md"), "x".repeat(room + 1));
    const [fits, over] = measureSessionProfiles(
      root,
      [
        { name: "fits", agentFile: "fits.md" },
        { name: "over", agentFile: "over.md" },
      ],
      reading,
    );
    expect(profileOverBudget(fits!)).toBe(false);
    expect(profileOverBudget(over!)).toBe(true);
  });
});

describe("#5288: a plugin: path resolves the installed plugin, and says which route found it", () => {
  function home(): string {
    const h = mkdtempSync(join(tmpdir(), "surface-home-"));
    scratch.push(h);
    return h;
  }
  const plant = (dir: string, rel: string, bytes: number) => {
    const p = join(dir, rel);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, "x".repeat(bytes));
  };
  const cacheDir = (h: string, v: string) => join(h, ".claude", "plugins", "cache", "fleetglass", "fleetglass", v);
  function installed(h: string, installPath: string) {
    mkdirSync(join(h, ".claude", "plugins"), { recursive: true });
    writeFileSync(
      join(h, ".claude", "plugins", "installed_plugins.json"),
      JSON.stringify({ version: 2, plugins: { "fleetglass@fleetglass": [{ scope: "user", installPath, version: "x" }] } }),
    );
  }
  const root = () => plantedRoot({ "a.md": filler(200) }, { files: { "src/a.ts": "export {};\n" } });
  const BRIEF = "plugin:fleetglass/src/coordinator/shepherd-brief.md";
  const measure = (r: string, env: Record<string, string>, h: string) =>
    measureSessionProfiles(r, [{ name: "shepherd", briefFile: BRIEF }], measureConcurrentLoad(r), { env, home: h })[0]!;

  test("the env var wins over the installed folder and the cache", () => {
    const h = home();
    const checkout = mkdtempSync(join(tmpdir(), "surface-checkout-"));
    scratch.push(checkout);
    plant(checkout, "src/coordinator/shepherd-brief.md", 111);
    plant(cacheDir(h, "0.0.50"), "src/coordinator/shepherd-brief.md", 222);
    installed(h, cacheDir(h, "0.0.50"));
    const r = measure(root(), { RUNGATE_PLUGIN_DIR_FLEETGLASS: checkout }, h);
    expect(r.files[0]!.bytes).toBe(111);
    expect(r.files[0]!.resolvedBy).toBe("env RUNGATE_PLUGIN_DIR_FLEETGLASS");
  });

  test("installed_plugins.json beats a NEWER cache folder: sessions load the installed one", () => {
    const h = home();
    plant(cacheDir(h, "0.0.50"), "src/coordinator/shepherd-brief.md", 500);
    plant(cacheDir(h, "0.0.51"), "src/coordinator/shepherd-brief.md", 900);
    installed(h, cacheDir(h, "0.0.50"));
    const r = measure(root(), {}, h);
    expect(r.files[0]!.bytes).toBe(500);
    expect(r.files[0]!.resolvedBy).toBe("installed_plugins.json");
    expect(r.files[0]!.pluginVersion).toBe("0.0.50");
    expect(profileReport(r)).toContain("installed_plugins.json");
    expect(profileReport(r)).toContain("0.0.50");
  });

  test("with no env var and no installed entry, the highest cache version is read, numerically", () => {
    const h = home();
    plant(cacheDir(h, "0.0.9"), "src/coordinator/shepherd-brief.md", 90);
    plant(cacheDir(h, "0.0.10"), "src/coordinator/shepherd-brief.md", 100);
    const r = measure(root(), {}, h);
    expect(r.files[0]!.bytes).toBe(100);
    expect(r.files[0]!.resolvedBy).toBe("cache");
    expect(r.files[0]!.pluginVersion).toBe("0.0.10");
  });

  test("no plugin on the machine is UNMEASURED and there is no skip switch", () => {
    const h = home();
    expect(() => measure(root(), {}, h)).toThrow(SurfaceUnmeasured);
    expect(() => measure(root(), { RUNGATE_SKIP_MISSING_PLUGIN: "1", RUNGATE_ALLOW_MISSING_PLUGIN: "1" }, h)).toThrow(
      SurfaceUnmeasured,
    );
    expect(source).not.toMatch(/RUNGATE_(SKIP|ALLOW)/);
  });

  test("an installed entry whose folder lacks the file is UNMEASURED, not a fall-through to the cache", () => {
    const h = home();
    plant(cacheDir(h, "0.0.51"), "src/coordinator/shepherd-brief.md", 900);
    installed(h, cacheDir(h, "0.0.50"));
    expect(() => measure(root(), {}, h)).toThrow(SurfaceUnmeasured);
  });

  test("an unreadable installed_plugins.json is UNMEASURED rather than skipped", () => {
    const h = home();
    plant(cacheDir(h, "0.0.51"), "src/coordinator/shepherd-brief.md", 900);
    mkdirSync(join(h, ".claude", "plugins"), { recursive: true });
    writeFileSync(join(h, ".claude", "plugins", "installed_plugins.json"), "{not json");
    expect(() => measure(root(), {}, h)).toThrow(SurfaceUnmeasured);
  });

  test("a plugin name or path that climbs out of the plugin folder is UNMEASURED", () => {
    const h = home();
    plant(cacheDir(h, "0.0.51"), "x.md", 1);
    const r = root();
    for (const bad of ["plugin:fleetglass/../../secret.md", "plugin:../x/y.md", "plugin:fleetglass"]) {
      expect(
        () => measureSessionProfiles(r, [{ name: "k", briefFile: bad }], measureConcurrentLoad(r), { env: {}, home: h }),
        bad,
      ).toThrow(SurfaceUnmeasured);
    }
  });
});

describe("#5288: the consumer's config carries the profiles and conformity reads them", () => {
  function consumerWith(profiles: unknown, files: Record<string, string>): string {
    const root = plantedRoot({ "a.md": filler(200) }, { files: { "src/a.ts": "export {};\n", ...files } });
    mkdirSync(join(root, ".claude", "rungate"), { recursive: true });
    writeFileSync(
      join(root, ".claude", "rungate", "config.json"),
      JSON.stringify({ project: "c", instructionSurface: { sessionProfiles: profiles } }),
    );
    return root;
  }

  test("configuredSessionProfiles returns what the config names, and [] when it names none", () => {
    const root = consumerWith([{ name: "worker", briefFile: "w.md" }], { "w.md": "x" });
    expect(configuredSessionProfiles(root)).toEqual([{ name: "worker", briefFile: "w.md" }]);
    expect(configuredSessionProfiles(plantedRoot({ "a.md": "x\n" }))).toEqual([]);
  });

  test("a malformed profile list throws: empty name, no file, duplicate names", () => {
    for (const bad of [
      [{ name: "", briefFile: "w.md" }],
      [{ name: "w" }],
      [{ name: "w", briefFile: "a.md" }, { name: "w", briefFile: "b.md" }],
      [{ name: "w", briefFile: "" }],
      "worker",
    ]) {
      expect(() => configuredSessionProfiles(consumerWith(bad, {})), JSON.stringify(bad)).toThrow();
    }
  });

  test("SURFACE-1: a profile over the ceiling is a violation naming the kind; without it the tree is clean", () => {
    const over = consumerWith([{ name: "shepherd", briefFile: "brief.md" }], { "brief.md": filler(SURFACE_BUDGET_BYTES) });
    const verdict = instructionSurfaceViolations(over);
    expect(verdict.unmeasured).toBeNull();
    expect(verdict.violations.join("\n")).toContain("shepherd");
    const clean = consumerWith([], { "brief.md": filler(SURFACE_BUDGET_BYTES) });
    expect(instructionSurfaceViolations(clean)).toEqual({ unmeasured: null, violations: [] });
  });

  test("SURFACE-1: an unreadable profile file is UNMEASURED, never a pass", () => {
    const root = consumerWith([{ name: "worker", briefFile: "gone.md" }], {});
    const verdict = instructionSurfaceViolations(root);
    expect(verdict.unmeasured).toContain("UNMEASURED");
    expect(verdict.unmeasured).toContain("gone.md");
  });
});

describe("#5288: review repairs — what the profile reader refuses instead of guessing", () => {
  const mk = () => plantedRoot({ "a.md": filler(200) }, { files: { "src/a.ts": "export {};\n" } });
  const home = () => {
    const h = mkdtempSync(join(tmpdir(), "surface-home-"));
    scratch.push(h);
    return h;
  };
  const putInstalled = (h: string, plugins: unknown) => {
    mkdirSync(join(h, ".claude", "plugins"), { recursive: true });
    writeFileSync(join(h, ".claude", "plugins", "installed_plugins.json"), JSON.stringify({ version: 2, plugins }));
  };
  const plantFile = (p: string, bytes: number) => {
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, "x".repeat(bytes));
  };
  const BRIEF = "plugin:fleetglass/b.md";
  const one = (r: string, h: string) =>
    measureSessionProfiles(r, [{ name: "k", briefFile: BRIEF }], measureConcurrentLoad(r), { env: {}, home: h })[0]!;

  test("a project-scope install is skipped: the user-scope one is what a session loads", () => {
    const h = home();
    const a = join(h, "p40");
    const b = join(h, "p50");
    plantFile(join(a, "b.md"), 40);
    plantFile(join(b, "b.md"), 50);
    putInstalled(h, {
      "fleetglass@m": [
        { scope: "project", projectPath: "/other", installPath: a },
        { scope: "user", installPath: b },
      ],
    });
    expect(one(mk(), h).files[0]!.bytes).toBe(50);
  });

  test("an entry that is not a list, or an installPath that is not absolute, is UNMEASURED", () => {
    const r = mk();
    const h1 = home();
    putInstalled(h1, { "fleetglass@m": { scope: "user", installPath: join(h1, "x") } });
    expect(() => one(r, h1)).toThrow(SurfaceUnmeasured);
    const h2 = home();
    putInstalled(h2, { "fleetglass@m": [{ scope: "user", installPath: "relative/dir" }] });
    expect(() => one(r, h2)).toThrow(SurfaceUnmeasured);
  });

  test("a user-scope entry with no installPath, or a file that is not an object, is UNMEASURED, never the cache", () => {
    const r = mk();
    const h1 = home();
    plantFile(join(h1, ".claude", "plugins", "cache", "m", "fleetglass", "0.0.51", "b.md"), 50);
    putInstalled(h1, { "fleetglass@m": [{ scope: "user", version: "0.0.52" }] });
    expect(() => one(r, h1)).toThrow(SurfaceUnmeasured);
    for (const raw of ["null", "[]", '"s"']) {
      const h = home();
      plantFile(join(h, ".claude", "plugins", "cache", "m", "fleetglass", "0.0.51", "b.md"), 50);
      writeFileSync(join(h, ".claude", "plugins", "installed_plugins.json"), raw);
      expect(() => one(r, h), raw).toThrow(SurfaceUnmeasured);
    }
  });

  test("a `plugins` that is present but not a plain object is UNMEASURED, never the cache", () => {
    const r = mk();
    for (const plugins of [null, "s", [{ installPath: "/x" }]]) {
      const h = home();
      plantFile(join(h, ".claude", "plugins", "cache", "m", "fleetglass", "0.0.51", "b.md"), 50);
      putInstalled(h, plugins as never);
      expect(() => one(r, h), JSON.stringify(plugins)).toThrow(SurfaceUnmeasured);
    }
  });

  test("a project-scope entry whose projectPath is the measured root is the install that loads", () => {
    const r = mk();
    const h = home();
    const a = join(h, "p77");
    plantFile(join(a, "b.md"), 77);
    plantFile(join(h, ".claude", "plugins", "cache", "m", "fleetglass", "0.0.51", "b.md"), 50);
    putInstalled(h, { "fleetglass@m": [{ scope: "project", projectPath: r, installPath: a }] });
    expect(one(r, h).files[0]!.bytes).toBe(77);
    const h2 = home();
    putInstalled(h2, { "fleetglass@m": [{ scope: "project", projectPath: r }] });
    expect(() => one(r, h2)).toThrow(SurfaceUnmeasured);
  });

  test("a root-scoped project entry wins over a user entry listed before it", () => {
    const r = mk();
    const h = home();
    const a = join(h, "p77");
    const u = join(h, "u50");
    plantFile(join(a, "b.md"), 77);
    plantFile(join(u, "b.md"), 50);
    putInstalled(h, {
      "fleetglass@m": [
        { scope: "user", installPath: u },
        { scope: "project", projectPath: r, installPath: a },
      ],
    });
    expect(one(r, h).files[0]!.bytes).toBe(77);
  });

  test("a projectPath that reaches the root through a symlink is the root", () => {
    const r = mk();
    const h = home();
    const a = join(h, "p77");
    plantFile(join(a, "b.md"), 77);
    plantFile(join(h, ".claude", "plugins", "cache", "m", "fleetglass", "0.0.51", "b.md"), 50);
    const link = join(h, "rootlink");
    symlinkSync(r, link);
    putInstalled(h, { "fleetglass@m": [{ scope: "project", projectPath: link, installPath: a }] });
    expect(one(r, h).files[0]!.bytes).toBe(77);
  });

  test("an entry with a scope the reader does not know is UNMEASURED, not skipped to the cache", () => {
    for (const scope of ["managed", "", 5, null]) {
      const r = mk();
      const h = home();
      const a = join(h, "p77");
      plantFile(join(a, "b.md"), 77);
      plantFile(join(h, ".claude", "plugins", "cache", "m", "fleetglass", "0.0.51", "b.md"), 50);
      putInstalled(h, { "fleetglass@m": [{ scope, installPath: a }] } as never);
      expect(() => one(r, h), JSON.stringify(scope)).toThrow(SurfaceUnmeasured);
    }
  });

  test("a symlink that leaves the root or the plugin folder is UNMEASURED, not followed", () => {
    const r = mk();
    const outside = join(mkdtempSync(join(tmpdir(), "surface-outside-")), "secret.md");
    scratch.push(dirname(outside));
    plantFile(outside, 10);
    symlinkSync(outside, join(r, "link.md"));
    expect(() => measureSessionProfiles(r, [{ name: "k", agentFile: "link.md" }], measureConcurrentLoad(r))).toThrow(
      SurfaceUnmeasured,
    );
    const h = home();
    const dir = join(h, "p");
    mkdirSync(dir, { recursive: true });
    symlinkSync(outside, join(dir, "b.md"));
    putInstalled(h, { "fleetglass@m": [{ scope: "user", installPath: dir }] });
    expect(() => one(r, h)).toThrow(SurfaceUnmeasured);
  });

  test("a profile file that is not a string reads UNMEASURED with the refusal exit, not a crash", () => {
    const r = mk();
    for (const bad of [5, null, ""]) {
      expect(() =>
        measureSessionProfiles(r, [{ name: "k", agentFile: bad as unknown as string }], measureConcurrentLoad(r)),
      ).toThrow(SurfaceUnmeasured);
    }
    const dir = mkdtempSync(join(tmpdir(), "surface-profiles-"));
    scratch.push(dir);
    const f = join(dir, "p.json");
    writeFileSync(f, JSON.stringify([{ name: "w", agentFile: 5 }]));
    const real = refusesAndMutantDoesNot(["--root", r, "--profiles", f]);
    expect(real.err).toContain("UNMEASURED");
    expect(real.err).not.toContain("TypeError");
  });

  test("prerelease versions sort numerically: rc.10 is newer than rc.9", () => {
    const h = home();
    for (const [v, n] of [["1.0.0-rc.9", 9], ["1.0.0-rc.10", 10]] as const) {
      plantFile(join(h, ".claude", "plugins", "cache", "m", "fleetglass", v, "b.md"), n);
    }
    expect(one(mk(), h).files[0]!.bytes).toBe(10);
  });

  test("a budget the config sets is judged against the heaviest session, so a profile raises what it may set", () => {
    const root = plantedRoot({ "a.md": filler(10_000) }, { files: { "src/a.ts": "export {};\n", "brief.md": filler(70_000) } });
    mkdirSync(join(root, ".claude", "rungate"), { recursive: true });
    const cfg = (budgetBytes: number) =>
      writeFileSync(
        join(root, ".claude", "rungate", "config.json"),
        JSON.stringify({ project: "c", instructionSurface: { budgetBytes, sessionProfiles: [{ name: "s", briefFile: "brief.md" }] } }),
      );
    // Root peak ~10.4k; the session's peak ~80.4k. 100,000 is within 35% of the session, far above the root.
    cfg(100_000);
    expect(instructionSurfaceViolations(root).violations.join("\n")).not.toContain("more than 35% above");
    cfg(120_000);
    expect(instructionSurfaceViolations(root).violations.join("\n")).toContain("more than 35% above");
  });
});
