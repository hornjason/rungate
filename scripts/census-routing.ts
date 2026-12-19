#!/usr/bin/env bun
/**
 * Print the census tests a change can trip — the ones the import graph cannot
 * reach (#990).
 *
 * `.claude/rules/self-referential-tests.md` carries a "What to run before you
 * push" list. It is prose, and prose routes what its author remembered. #990
 * is the measured cost: its `specs/` row names the pair that an *edit* to a
 * spec trips, and nothing names the three that a *tick* trips. A criterion
 * went `- [ ]` -> `- [x]`, every targeted suite was green locally, and CI went
 * red in `test/sc-binding-split.test.ts` — a file the change does not touch.
 *
 * ## Why this is not `scripts/select-affected-tests.ts`
 *
 * That script selects by import graph. A census test imports none of the
 * things that move it: `test/sc-binding-split.test.ts` walks `specs/`, it does
 * not import any spec. Measured on this tree at the time of writing, with
 * `specs/HARNESS-STANDARD.md` as the only changed file, `affectedTests`
 * returns MEASURED with 112 of its files selected and:
 *
 *   test/ticked-sc-cover.test.ts        selected, as a sweep
 *   test/sc-binding-split.test.ts       MISSING
 *   test/behavioral-sc-ratchet.test.ts  MISSING
 *
 * So the gap #990 reports in the prose list is also in the automated selector,
 * and for a reason the selector cannot fix: a census test's input is the shape
 * of the tree, which no edge expresses. The two are complements. This one
 * routes by what the diff DID; that one routes by what the diff IMPORTS.
 *
 * ## Why the triggers read the diff, not just the path list
 *
 * An edit to a spec and a tick inside one are the same path and different
 * events, with different blast radii. A router that sees only
 * `git diff --name-only` is definitionally unable to tell them apart, which is
 * the whole of #990. So a change here carries its added and removed lines.
 *
 * ## What this does NOT do
 *
 * It does not enforce. It prints a command; running it is still a decision,
 * and an agent that reads neither the rule nor this script is unaffected by
 * both. Refusing a push whose census tests were not in the run's measured set
 * needs a notion of "what this session ran" that does not exist here.
 */
import { execFileSync } from "child_process";
import { existsSync, readdirSync, readFileSync } from "fs";
import { builtinModules } from "module";
import { join, resolve, sep } from "path";
import ts from "typescript";

import { FILE_CLAIMS_DIR } from "../lib/file-claims";
import { LINE_CITATION } from "../lib/line-citation";
import { LOCAL_TIMEOUT_MS } from "../lib/local-test-budget";
import { DA_OWNED_STATE } from "../lib/project-state-derivation";
import { SC_SOURCE_DIRS, scMentionPattern, TRACKED_ID_PREFIX_SOURCE } from "../lib/sc-ids";
import { repoRootIdents } from "../lib/scratch-roots";
import { stripJsComments } from "../lib/strip-js-comments";
import { SWEPT_DIRS, SWEPT_JS_DIRS, WRITE_PRIMITIVES } from "../lib/spec-write-sweep";

/**
 * One changed file, with enough of the diff to tell an edit from an event.
 *
 * `added`/`removed` hold the payload of the `+`/`-` lines without their
 * marker. A file with no textual diff (a rename, a mode change, a binary) is
 * still a change; its line arrays are simply empty, and only the triggers
 * that ask about the path will fire.
 */
export interface Change {
  /** Repo-relative, forward slashes. */
  path: string;
  /** The file does not exist on the base. */
  isNew: boolean;
  added: string[];
  removed: string[];
  /**
   * New-side hunk positions, 1-based, as `@@ -a,b +start,lines @@` gives
   * them. No census trigger reads these — `lib/text-dependents.ts` (#1054)
   * does, to say whether a change landed inside a region some other file
   * lifts. They ride along here rather than in a second `git diff` because
   * two readings of the same diff are two things that can disagree.
   */
  hunks: { start: number; lines: number }[];
}

export interface CensusTrigger {
  /** Stable name, used in output and in the rule file's block. */
  id: string;
  /** The event, phrased the way the agent who caused it would describe it. */
  event: string;
  /** Repo-relative test paths. Empty on a row that derives its targets. */
  tests: string[];
  /**
   * Whether this change trips the row. `tree` is for a row whose event is a
   * property of the changed FILE rather than of its diff lines (#3019).
   */
  fires(c: Change, tree: CensusTree): boolean;
  /**
   * Targets resolved against the TREE rather than written down (#1442).
   *
   * A fixed list is wrong for a per-document suite: the pair
   * `specs/<NAME>.md` / `test/<name>.test.ts` is a convention, and a literal
   * row would be wrong the moment a spec gains a suite or a suite is
   * renamed. `exists` is injected rather than read here so the convention is
   * one expression with one reading of the filesystem behind it.
   *
   * **An empty return means the row does not fire for that change at all** —
   * see `censusTestsFor`. A row that fired with no target would read exactly
   * like a spec whose suite was renamed away, and those are different facts.
   */
  derive?(c: Change, exists: (path: string) => boolean, tree: CensusTree): string[];
  /**
   * The rule file's table cell for a derived row, since there is no path
   * list to render. It must spell no concrete test path: the document's
   * section is compared to `allCensusTests()`, a derived row contributes
   * nothing to that set, and a concrete path in this prose would read as a
   * routed test. `test/census-routing.test.ts` asserts it.
   */
  derivedTarget?: string;
}

/**
 * #1927. The suites `generatedWorkflowCensusSuites` cannot reach, carried so
 * the derivation WIDENS the row and never narrows it.
 *
 * The walk asks one question — does this suite's source name the workflows
 * directory, or call an emitter. These three never do, and are still real
 * catchers: they reach the generated YAML through a scaffold run into an
 * `mkdtemp`, or through a reading that is not a file read at all.
 *
 * `no-fixed-window-slices` is the one with recorded evidence of a catch
 * (#1387 — a `slice(at - 400, at + 400)` that ran off the construct and read
 * one of three occurrences), and it is why this constant exists rather than
 * being deleted as the walk's residue. A straight swap to the derivation
 * would drop it in a change whose whole purpose is to stop under-routing.
 *
 * **This list SHRINKS as the walk improves, and that is the design.** It held
 * 24 when the walk resolved paths structurally, 21 after bound-variable
 * resolution, and 3 once the structural parse was replaced by a predicate
 * with no spelling to get wrong. `test/census-routing.test.ts` asserts the
 * two sets are disjoint, so an entry the walk has learned to see cannot sit
 * here covering for a walk that silently regressed — that case reported 18
 * of these rather than my noticing them.
 *
 * Three unguarded paths is the honest remaining cost: deleting one is
 * silent. Twenty-one would not have been acceptable; three is small enough
 * to read.
 *
 * #2966 added a fourth, `census-emitter-shapes`, because it named no emitter.
 * #2995 took it out again: it now names the emitters it expects on this tree,
 * so the walk sees it, and its last case asserts a `lib/scaffold/` change
 * still routes it.
 */
export const WORKFLOW_SUITES_THE_WALK_CANNOT_SEE = [
  "test/failure-intake-promotion.test.ts",
  "test/no-fixed-window-slices.test.ts",
  "test/test-command-agreement.test.ts",
];

const isMarkdown = (p: string) => p.endsWith(".md");
const inDir = (p: string, dir: string) => p.startsWith(`${dir}/`);

// `DA_OWNED_STATE` (#296, #1515) is declared in lib/project-state-derivation.ts
// and read here by the `state-write` row (#4165): board-ready cannot import
// this script, which the published package does not carry.

/**
 * What `#541`'s ratchet counts as a line citation — asked of the ratchet's
 * own binding rather than respelled here.
 *
 * It used to be a hand-written `/[\w./-]+\.tsx?:\d+/`, which is a second
 * spelling of `lib/line-citation.ts`'s `LINE_CITATION`, and the two
 * disagreed in both directions: `.js` and `.json` citations are counted by
 * the ratchet and were invisible here, and a `.tsx:12` is matched here and
 * counted by nothing. PR #1466 rewrote `PROJECT-STATE.md` and removed
 * `ship.js:2931` and `workflows/ship.js:1705` — both `.js` — so this row
 * stayed silent and CI went red on `NoLineCitationsError` for a banked
 * document that now yielded none. One round, on a docs-only change (#1442).
 *
 * `LINE_CITATION` is global, and `.test()` on a `/g` regex carries
 * `lastIndex` between calls, so the source is recompiled without the flag:
 * a stateful reader would skip every other line.
 */
const LINE_CITATION_LINE = new RegExp(LINE_CITATION.source);

/**
 * The suite named after a spec document, whether or not it exists.
 *
 * `specs/CODE-REVIEW-CONVERGENCE-SPEC.md` -> `test/code-review-convergence-spec.test.ts`.
 * Nested specs collapse to their basename, which is the convention the tree
 * already follows. Exported so there is ONE expression of the convention;
 * a second one would survive any mutation of the first.
 */
export function ownSpecTestPath(specPath: string): string {
  const base = specPath.slice(specPath.lastIndexOf("/") + 1).replace(/\.md$/, "");
  return `test/${base.toLowerCase()}.test.ts`;
}

/**
 * A criterion checkbox, ticked. The space inside `[ ]` is the discriminator.
 *
 * The PREFIX comes from `TRACKED_ID_PREFIX_SOURCE` and is not respelled here.
 * It used to be a hand-written `SC-`, and #1298 added a second tracked
 * namespace — `CRC-A1`..`CRC-N5` in `specs/CODE-REVIEW-CONVERGENCE-SPEC.md` —
 * which this row could not see. Ticking one of those routed the spec-edit
 * pair and nothing else, while moving `UNCLAIMED_RATCHET` and
 * `CLAIMED_UNBINDABLE` in `test/sc-binding-split.test.ts` and the per-spec
 * census in `test/ticked-sc-cover.test.ts`, all three of which this row
 * exists to route. That is #990 exactly — the same event, in the same file,
 * invisible to the same router — one namespace later, and it was found by
 * running this script on the first diff that ticked a `CRC-` id.
 *
 * `lib/sc-ids.ts` says the list is the only thing that decides what a tracked
 * criterion id is. A reader that respells it is a reader that decides again.
 */
const TICKED_CRITERION = new RegExp(`^\\s*[-*]\\s*\\[[xX]\\]\\s*${TRACKED_ID_PREFIX_SOURCE}-`);
const UNTICKED_CRITERION = new RegExp(`^\\s*[-*]\\s*\\[ \\]\\s*${TRACKED_ID_PREFIX_SOURCE}-`);

/**
 * The routing table.
 *
 * Every row is one event, not one directory. Rows overlap on purpose — a new
 * rule file is a new file AND a doc AND a rule doc — because the union is what
 * you run and the per-row reasons are what make the union readable.
 */
/** A call to any primitive the write-site sweep counts (#2150). */
// Longest first: alternation takes the first match, so `writeFile` listed
// before `writeFileSync` would eat the prefix and the `\s*\(` would fail.
// Same guard as TRACKED_ID_PREFIX_SOURCE in lib/sc-ids.ts.
const WRITE_CALL = new RegExp(
  `\\b(?:${[...WRITE_PRIMITIVES]
    .sort((a, b) => b.length - a.length)
    .map(n => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("|")})\\s*\\(`,
);

/**
 * The directories `test/anti.test.ts` walks for non-test `.ts` files (#2477).
 * A second spelling of that suite's `findTsFiles` calls, held to them by
 * `test/census-routing.test.ts`: the suite is a test file, so this script
 * cannot import the list from it.
 */
export const ANTI_SCANNED_DIRS = ["gates", "lib", "scripts"] as const;

/**
 * A `process.env.<CAPS>` write, and a `delete` of one: the two spellings that put
 * a test file into `test/late-env-spawn.test.ts`'s population (#3019). A
 * second spelling of `ENV_WRITE` and `ENV_DELETE` in `lib/late-env-spawn.ts`,
 * which keeps them private; `test/census-routing.test.ts` holds the two
 * sources byte-identical. No `g` flag, so `.test` keeps no state between lines.
 */
export const LATE_ENV_WRITE = /\bprocess\.env\.([A-Z][A-Z0-9_]*)\s*=(?![=>])/;
export const LATE_ENV_DELETE = /\bdelete\s+process\.env\.([A-Z][A-Z0-9_]*)/;

/**
 * Whether a test file's source puts it in the late-env scan's population,
 * read the way the scan reads it: over the whole comment- and
 * literal-blanked text, so a write in a comment or a string is not one, and
 * a write split across lines still is (the `\s*` spans the newline).
 */
export function writesProcessEnv(testFileText: string): boolean {
  const blanked = stripJsComments(testFileText, { blankLiterals: true });
  return LATE_ENV_WRITE.test(blanked) || LATE_ENV_DELETE.test(blanked);
}

export const CENSUS_TRIGGERS: CensusTrigger[] = [
  {
    id: "new-file",
    //
    // `harness-fixed-point` is here as of #1732, and the `rule-doc` row is
    // NOT where it belongs alone. That row fires on an edit to a
    // `.claude/rules/` file, which catches the case where you change a
    // generated rule and forget to regenerate — but several of those rules
    // carry a COUNT derived from scanning a directory, so adding a file
    // makes one stale WITHOUT touching it, and the row cannot fire.
    //
    // Measured on this PR: adding `docs/adr/ADR-011-…md` routed five
    // suites, none of them this one, and CI then failed #827 with
    // `.claude/rules/docs-routing.md` as the only file in its diff — the
    // ADR count read 10 against 11 on disk. #1009 records the same shape
    // from `reference/` and fixed only the half where the rule is also
    // edited.
    //
    // On `isNew` rather than a list of scanned directories, deliberately.
    // The directories live in `categories` in `lib/scaffold/steps.ts` and
    // are not exported; copying them here would be two deciders over *what
    // the generator scans*, and the copy would drift the first time one is
    // added. Any new file can move a generated count, so the cheap correct
    // predicate is the event this row already fires on.
    //
    // One exemption, #4388: a worker claim file under `FILE_CLAIMS_DIR`.
    // The generator scans the docs directories and no routed suite reads a
    // claim, so a claim-only commit paid for three suites that cannot move.
    // The directory comes from `lib/file-claims.ts` rather than a copied
    // string, so moving it moves the exemption. A new file elsewhere under
    // `.claude/` still fires.
    event: "added or renamed a file",
    tests: [
      "test/scaffold-conformity.test.ts",
      "test/package-closure.test.ts",
      "test/harness-fixed-point.test.ts",
    ],
    fires: c => c.isNew && !inDir(c.path, FILE_CLAIMS_DIR),
  },
  {
    id: "doc",
    event: "added a doc, or edited one containing file:line citations",
    tests: ["test/line-citation-ratchet.test.ts", "test/agents-md-refs.test.ts"],
    fires: c =>
      isMarkdown(c.path) &&
      (c.isNew || [...c.added, ...c.removed].some(l => LINE_CITATION_LINE.test(l))),
  },
  {
    // Deliberately NOT folded into the `doc` row above, whose predicate
    // fires only on a NEW markdown file or a changed line carrying a
    // `path:NNN` citation. DOC-DIST's subject is a sentence that spells its
    // distance in words — "167 lines below this line" — which carries no
    // citation and arrives in an ordinary edit to an existing file, so the
    // `doc` row would route it exactly never.
    id: "prose-distance",
    // Fixtures are excluded because the suite excludes them: `docs()` filters
    // `test/fixtures/` and `DOC-DIST-7` asserts it does, since a fixture's
    // whole job is to hold prose the rule must refuse. Routing a fixture edit
    // here would hand an agent a suite that structurally cannot see the file
    // they changed, and a green run that looked at nothing reads exactly like
    // a green run that looked. Round 10 of the #1624 review; it is the same
    // scope mismatch this row already caused once, in the other direction —
    // the scan then covered four directories while the event said "any
    // markdown", and that one was fixed by widening the scan because the
    // narrowness was accidental. This exclusion is deliberate, so the row
    // moves instead.
    event: "edited any markdown outside test/fixtures/",
    tests: ["test/prose-self-distance.test.ts"],
    fires: c => isMarkdown(c.path) && !c.path.startsWith("test/fixtures/"),
  },
  {
    // Not in the prose list before #990, and the rule file's own closing
    // section records this check catching that file on its first run. The
    // list has been missing the test that caught the list's author.
    // #1009 widened this past `.claude/rules/`: `CLAUDE.md` and `AGENTS.md`
    // are loaded at launch too, so an edit to either moves the instruction
    // surface and can put it over its budget — in a test the diff does not
    // touch, which is the whole shape of this router.
    id: "rule-doc",
    //
    // `harness-fixed-point` is here because #1009 paid for its absence: a
    // `.claude/rules/` file the scaffold generates carries a count derived
    // from a scan, so adding two documents to `reference/` made `scaffold .
    // --fix` rewrite a tracked file. Local census said green; CI did not.
    //
    // `commands-routed` is here because it counts the always-loaded surface
    // (`excluded === null` entries, with a floor): scoping a rule behind
    // `paths:` or adding one moves that count. #4273 passed its targeted tests
    // and went red only in CI (#4323).
    event: "added or edited CLAUDE.md, AGENTS.md or a .claude/rules/ doc",
    tests: [
      "test/rule-provenance.test.ts",
      "test/instruction-surface-budget.test.ts",
      "test/harness-fixed-point.test.ts",
      "test/commands-routed.test.ts",
    ],
    fires: c =>
      isMarkdown(c.path) &&
      (c.path.startsWith(".claude/rules/") || c.path === "CLAUDE.md" || c.path === "AGENTS.md"),
  },
  {
    // #1547. The first three members were the whole row until an agent on
    // #1286 (PR #1537) ran everything this router printed and shipped a red
    // `test-shard (3)` anyway, reddened by `scratch-cleanup` — a census over
    // the test population that no row named.
    //
    // The three additions below are not a longer hand list: the population is
    // DERIVED by `testPopulationCensusSuites` and held against this row by
    // `test/census-routing.test.ts`, so the next suite that reads the `test/`
    // population from the tree is red until somebody decides about it. What
    // the derivation cannot decide is whether an ADDITION can redden a given
    // member, so each of these three carries the measurement that put it
    // here — a planted probe file, run against a 0-fail baseline of the whole
    // derived population:
    //
    //   scratch-cleanup                 a file binding an inline-rooted
    //                                   `mkdtempSync`. Red in *"every file in
    //                                   test/ parses to the same idents … as
    //                                   the frozen reference"*. #1286's own
    //                                   event.
    //   consumer-no-rebuild-delegation  a file named `test/consumer-*.test.ts`.
    //                                   Red in *"no consumer-* file on disk
    //                                   escapes the list"* — its `SCANNED_FILES`
    //                                   is a Tier 2 hand list over that name.
    //   ai-review-runner-shell-parity   a file named `test/ai-review-*.test.ts`
    //                                   that hands a script to bash. Red in
    //                                   *"no suite drives a generated step as
    //                                   plain bash"*. Already routed by
    //                                   `generated-workflow`, which a diff
    //                                   adding only a test file does not fire.
    //   unit/ambiguous-anchor           a file passing a COMPUTED anchor to
    //                                   `structuralCut` over a doc bound to a
    //                                   read of `workflows/ship.js`. Red in
    //                                   *"no UNREADABLE anchor is pointed at
    //                                   ship.js"*, which is the Tier 2 row
    //                                   that says there is no exemption list
    //                                   by design. Found by the AI review on
    //                                   PR #1556: it lives under `test/unit/`
    //                                   and the first cut of
    //                                   `testPopulationCensusSuites` read
    //                                   only the top level, so the
    //                                   completeness case could not see it.
    //
    // Three of the eight derived members are NOT here, and the reason is in
    // `MONOTONE_OVER_TEST_POPULATION` in the test file: their assertion over
    // the population is a lower bound, so an addition moves it the safe way
    // and only a deletion can refuse. A trivial probe reddens none of the
    // eight, which is why the measurement needs a realistic member and not an
    // empty file.
    id: "new-test-file",
    event: "added a test file",
    tests: [
      "test/sc-id-namespace.test.ts",
      // Added after it reddened CI on a branch whose local census was green
      // (#1624). `sc-id-namespace` refuses an UNQUALIFIED `SC-N` mention and
      // `sc-fixture-namespace` refuses a fixture id inside the LIVE range —
      // different refusals, and a new test file quoting an id can trip
      // either, so routing only the first sends an agent away believing the
      // question was asked. It cost two red shards and two pushes: the id
      // was in a fixture string, then in the comment explaining why the
      // fixture string had changed.
      "test/sc-fixture-namespace.test.ts",
      "test/scratch-paths-unique.test.ts",
      "test/scratch-cleanup.test.ts",
      "test/consumer-no-rebuild-delegation.test.ts",
      "test/ai-review-runner-shell-parity.test.ts",
      "test/unit/ambiguous-anchor.test.ts",
      // Its re-prefix scan reads the whole test/ population, so a new test
      // file importing lib/source-census can redden it (#1803 round 2).
      "test/source-census.test.ts",
      // #1849. Its corpus case walks every test/*.test.ts and bounds the
      // share the title scanner cannot nest, so a new file the scanner
      // chokes on reddens it — and a file with no literal title at all
      // reddens the other bound.
      "test/verify-title-check.test.ts",
      // #1547 itself. Its subject IS "a new test file censuses the test
      // population and nothing routes it", so adding one is exactly the
      // event that reddens it — and it was absent from this row, so the
      // guard against #1286 was the one suite #1286 could still happen to.
      // Found by it going red in CI on a branch whose local routed set was
      // green, which is the #1624 shape over again (#1803 round 2).
      "test/census-routing.test.ts",
      // #4027. Its fixed-scratch-folder guard reads every test file's text,
      // so a new test file that declares a fixed `/tmp/rungate-*` folder
      // reddens it.
      "test/phase-0-collection-stability.test.ts",
      // #4918. It reads every test source's write targets, so a new test
      // that writes inside the checkout at a path .gitignore does not cover
      // reddens it.
      "test/checkout-writes-ignored.test.ts",
    ],
    fires: c => c.isNew && /^test\/.*\.test\.tsx?$/.test(c.path),
  },
  {
    // #4027, round 1. The new-test-file row fires only on an ADDED test file, but the
    // fixed-scratch guard reads every test file, so an edit that adds a fixed
    // `/tmp/rungate-*` folder to an existing test reddens it with nothing routed.
    id: "fixed-scratch-folder",
    event: "added a /tmp/rungate- or rungate- scratch name in a test file",
    tests: ["test/phase-0-collection-stability.test.ts"],
    fires: c => /^test\/.*\.tsx?$/.test(c.path) && c.added.some(l => /rungate-/.test(l)),
  },
  {
    // #2150. sc-fixture-namespace reads every criterion id spelled in
    // `SC_SOURCE_DIRS`; sc-id-namespace reads test/ only, so routing it for
    // the other three over-triggers, the safe direction. `new-test-file`
    // reached them only when a file was ADDED. On #2149 an existing suite gained fixture ids below the floor;
    // the router said nothing was reachable and sc-fixture-namespace refused
    // on CI. The directories and the id shape are the census's own (review of
    // PR #2158: `SC-\d+` misses `SC-A1` and `CRC-`, and test/ is one of four).
    id: "source-criterion-id",
    event: `added a criterion id in ${SC_SOURCE_DIRS.map(d => `${d}/`).join(", ")}`,
    tests: ["test/sc-id-namespace.test.ts", "test/sc-fixture-namespace.test.ts"],
    fires: c => SC_SOURCE_DIRS.some(d => inDir(c.path, d)) && c.added.some(l => scMentionPattern().test(l)),
  },
  {
    // #4418. sync-sc-status reads a criterion id in a test's comment, or in a
    // describe/test/it title, as a claim, and ticked-sc-cover refuses a tick
    // nobody banked. `source-criterion-id` stops at the two namespace suites,
    // so a title naming two live ids passed locally and went red on CI (PR
    // #4181 and three others). Test files only: no claim is read from lib/,
    // scripts/ or gates/, and the #990 control for a non-specs change stays.
    id: "test-criterion-claim",
    event: "added a criterion id in a test file",
    tests: ["test/ticked-sc-cover.test.ts"],
    fires: c => /^test\/.*\.test\.tsx?$/.test(c.path) && c.added.some(l => scMentionPattern().test(l)),
  },
  {
    // #2150, second instance (#2148): an added writeFileSync in lib/scaffold
    // reddened spec-write-chokepoint on CI. The directories and the call
    // names are the sweep's own, so this row and that suite read one list.
    id: "write-site",
    event: "added a file write where the write-site sweep looks",
    tests: ["test/spec-write-chokepoint.test.ts"],
    fires: c =>
      [...SWEPT_DIRS, ...SWEPT_JS_DIRS].some(d => inDir(c.path, d)) && c.added.some(l => WRITE_CALL.test(l)),
  },
  {
    // #3019. `test/late-env-spawn.test.ts` (#1096) asks every spawn without
    // `env:` in a test file that writes `process.env` for a stated reason.
    // PR #3009 added such a write, passed the census line (137 files)
    // locally and failed two of its cases on CI.
    //
    // The scan's population is a property of the FILE, not of a line: a
    // bare spawn added beside an unchanged write, an `env:` dropped from a
    // spawn, or a write un-commented by deleting only `/*` and `*/` each
    // redden it with no write on any diff line (round 1, PR #3033). So the
    // row reads the changed file as it is now, the way the scan reads it. A
    // removed write fires too: the file may have left the population, and
    // the scan asserts that population is non-empty.
    id: "late-env-write",
    event: "touched a test file that writes process.env",
    tests: ["test/late-env-spawn.test.ts"],
    fires: (c, tree) =>
      inDir(c.path, "test") &&
      c.path.endsWith(".test.ts") &&
      (c.removed.some(l => LATE_ENV_WRITE.test(l) || LATE_ENV_DELETE.test(l)) ||
        (existsSync(join(tree.root, c.path)) && writesProcessEnv(readFileSync(join(tree.root, c.path), "utf8")))),
  },
  {
    // #2477. `test/anti.test.ts` refuses a consumer's name in any non-test
    // `.ts` file under these directories, and its known-file list only
    // shrinks, so a removed line reddens it as surely as an added one.
    // PR #2476 added a lib/scaffold file naming a consumer in a doc comment;
    // this router printed 136 suites without it and CI refused on SC-A1.
    // Any change fires, not a name match: the names live in the suite, and
    // it runs in well under a second.
    id: "anti",
    event: "changed a non-test .ts file in gates/, lib/ or scripts/",
    tests: ["test/anti.test.ts"],
    fires: c =>
      ANTI_SCANNED_DIRS.some(d => inDir(c.path, d)) && c.path.endsWith(".ts") && !c.path.endsWith(".test.ts"),
  },
  {
    id: "spec-edit",
    event: "touched specs/",
    tests: ["test/agents-md-spec-listing.test.ts", "test/spec-requirements.test.ts"],
    fires: c => inDir(c.path, "specs") && isMarkdown(c.path),
  },
  {
    // #1306. ADDING a spec is a third event, and it reddens census files that
    // neither an edit nor a tick can touch: `audit-specs` refuses a testable
    // spec without `compliance: strict`, and `scanner`'s live-tree case holds
    // `.claude/rules/docs-routing.md`'s `specs/ (N files)` row to a recursive
    // count. PR #1298 paid a CI round for the first; neither is reachable
    // from the import graph, and the spec it names imports nothing.
    //
    // Measured rather than grepped: a probe spec was planted and the 143 test
    // files whose source names `specs` were run against a 0-fail baseline.
    // Five went red. Three were already routed — `scaffold-conformity` by
    // `new-file`, `agents-md-spec-listing` by `spec-edit`, and
    // `spec-drift.test.ts`, whose whole body is the same `runSpecDrift(ROOT)`
    // call `scaffold-conformity` already makes, so routing it would run one
    // check twice. These two were routed by nothing, and cost 1.3s together.
    //
    // Scoped to `isNew` on purpose. On the `spec-edit` row these would run on
    // every prose edit to every spec, and a router that names more than it
    // has to is a router people stop running — which is the state #990 is
    // about, arriving from the other side.
    id: "new-spec",
    event: "added a specs/ file",
    tests: ["test/audit-specs.test.ts", "test/scanner.test.ts"],
    fires: c => c.isNew && inDir(c.path, "specs") && isMarkdown(c.path),
  },
  {
    // #990 itself. Fires on a tick in EITHER direction: an untick lowers the
    // same three numbers, and `test/sc-binding-split.test.ts` brackets both of
    // its counts with an equality, so a fall is red there even where the
    // per-spec ratchet's `<=` stays green.
    id: "spec-tick",
    event: "ticked or unticked an SC (ran sync-sc-status)",
    //
    // `ticked-sc-absent-symbol` joined in #1161, and it is the row's most
    // literal member: it refuses a tick naming a symbol the tree does not
    // contain, which is an event only a spec edit can cause, in a file the
    // spec edit does not touch.
    //
    // `spec-evidence` joined in #2116: a tick in a spec that declares
    // `evidence: required` must record a `fingerprint:` beside its
    // `proved-by:`, and PR #2114 passed the four suites above locally and
    // went red in CI on that one, one push from the tool that writes it.
    //
    // `conformity-sc-binding` joined in #2168: its backstop bounds the live
    // count of ticked criteria no matcher can assert, so a tick raises the
    // number it reads. PR #2164 passed the five suites above locally and
    // went red in CI on it, 321 against a backstop of 320.
    tests: [
      "test/sc-binding-split.test.ts",
      "test/ticked-sc-cover.test.ts",
      "test/behavioral-sc-ratchet.test.ts",
      "test/ticked-sc-absent-symbol.test.ts",
      "test/spec-evidence.test.ts",
      "test/conformity-sc-binding.test.ts",
    ],
    fires: c =>
      inDir(c.path, "specs") &&
      (c.added.some(l => TICKED_CRITERION.test(l)) ||
        c.removed.some(l => TICKED_CRITERION.test(l))),
  },
  {
    // #1442. The three rows above route the same fixed set for an edit, a
    // tick and an add, and none of them routes the suite whose entire
    // subject is the document that changed.
    //
    // Measured twice, four days apart, on two branches: #1439 ticked `CRC-E4`
    // and #1450 ticked `CRC-M11` in `specs/CODE-REVIEW-CONVERGENCE-SPEC.md`,
    // each left the criterion in the not-done bucket, each ran the six suites
    // this router printed, each was green locally, and each went red in CI on
    // `test/code-review-convergence-spec.test.ts` — *"criteria in TWO
    // buckets"*. A tick and a bucket entry are the SAME edit for any spec
    // that keeps a per-criterion remainder list, so the gap is not random:
    // this router was reliably silent on exactly the follow-on a tick
    // creates.
    //
    // DERIVED rather than literal, because the population moves. One pair
    // resolves on this tree and it is the pair that cost the two rounds.
    //
    // The obvious widening — also accept the name with a trailing `-spec`
    // removed — was measured and REJECTED. It adds four candidates, and
    // `test/gate-contracts.test.ts`, `test/instruction-compliance.test.ts`
    // and `test/scaffold-decomposition.test.ts` contain their spec's
    // filename zero times and open no spec document at all; they read
    // `gates/`, `lib/compliance.ts` and `scripts/scaffold-project.ts`. An
    // edit to the spec cannot redden any of them. The fourth,
    // `test/agent-brief-template.test.ts`, names its spec once, in a
    // `describe` title. Routing four suites a spec edit cannot redden is the
    // thing the `new-spec` row above is scoped to avoid.
    id: "spec-own-test",
    event: "touched a specs/ file that has a suite named after it",
    tests: [],
    // Kept short on purpose: this cell is rendered into an always-loaded
    // rule file, whose peak surface sits inside 400 bytes of its budget.
    derivedTarget: "the suite named after it: `test/` + its basename lowercased + `.test.ts`",
    derive: (c, exists) => [ownSpecTestPath(c.path)].filter(exists),
    fires: c => inDir(c.path, "specs") && isMarkdown(c.path),
  },
  {
    id: "gates-hooks-scaffold",
    event: "touched gates/, hooks/ or the scaffold",
    tests: [
      "test/gate-contracts.test.ts",
      "test/scaffold-ownership.test.ts",
      "test/hook-traceability.test.ts",
    ],
    fires: c => inDir(c.path, "gates") || inDir(c.path, "hooks") || inDir(c.path, "lib/scaffold"),
  },
  {
    // #1368. The row above routes the OWNERSHIP family — which files the
    // scaffold owns, which gates exist, which hooks are traceable. Nothing
    // routed to the suites that read the committed workflow and assert
    // properties of its TEXT, and those are the self-referential shape this
    // whole table exists for: they go red on a change in a file they do not
    // name, for a reason the diff does not contain.
    //
    // Paid for on PR #1351. Shard 3 went red on `AC-2 (#1116)` in
    // `ai-review-runner-shell-parity` — two new `rf=$(...)` assignments were
    // #1110's shape — after every suite this router named came back green.
    // The guard is unreachable from the diff by any route an agent takes:
    // not the source file's own suite, not the ownership family, and its
    // name shares no string with anything that changed.
    //
    // Fires on BOTH halves on purpose. The two usually move together, but an
    // edit to `lib/scaffold/**` without a re-scaffold, and a hand edit to a
    // workflow with no source change, are each a real event — and the second
    // fired no row at all before this one existed.
    // #1401 added the last two, and the membership rule is worth stating
    // because three attempts to DERIVE it all failed and the measurements
    // are the reason this list is still hand-kept:
    //
    //   - suites that CO-CHANGE with `lib/scaffold/**`, over 202 such
    //     commits: `ai-review-wif` scores 2 and `no-fixed-window-slices`
    //     scores 0. Both are known catchers. Co-change finds the suites an
    //     author edited, and these two catch by going red UNTOUCHED, which
    //     is the opposite population.
    //   - suites that READ the generated YAML or import a scaffold builder:
    //     138 of 588 test files. Routing 138 is routing everything, and it
    //     still misses `no-fixed-window-slices`, which reads neither.
    //   - suites named beside a redness word in the commit messages of those
    //     202 commits: 13, and neither of the two. The catches were reported
    //     in a rebase, not written down here.
    //
    // So a suite joins this row on EVIDENCE OF A CATCH, recorded inline.
    // Nothing derivable from the tree reproduces the list, and all three
    // instruments above have a control that fails — which is why none of
    // them is wired up as a check.
    //
    // `ai-review-wif` (#1387, reported by rg-crc-bind): a comment written
    // INSIDE the generated bash, explaining that the PR title and body are
    // never interpolated, spelled the interpolation construct literally. A
    // shell `#` does not hide it — the runner substitutes over the whole
    // `run:` body, comments included. Strictly wider than the author's own
    // AC-S8a, which greps for `github.event.pull_request.body` and
    // structurally could not have seen it.
    //
    // `no-fixed-window-slices` (#1387, same report): an assertion used
    // `yml.slice(at - 400, at + 400)` around an annotation. #664's guard was
    // right twice over — the fixed window runs off the end of the construct,
    // and it read only the first occurrence while the generator emits three.
    //
    // Both landed on shard 4 and both survived a targeted run of every suite
    // this file named at the time.
    id: "generated-workflow",
    event: "changed a generated workflow, or the scaffold source that emits one",
    // DERIVED, not listed. See `generatedWorkflowCensusSuites`.
    tests: [],
    derivedTarget:
      "every suite that calls a workflow emitter or reads the committed " +
      "`.github/workflows` — `bun scripts/census-routing.ts` names them",
    derive: (_c, exists, tree) =>
      [...new Set([...tree.generatedWorkflowSuites(), ...WORKFLOW_SUITES_THE_WALK_CANNOT_SEE])]
        .filter(exists)
        .sort(),
    // #3029: a file outside lib/scaffold that an emitter writes its workflow
    // text through is scaffold source too (review round 1 of PR #3052).
    fires: (c, tree) =>
      inDir(c.path, ".github/workflows") ||
      inDir(c.path, "lib/scaffold") ||
      (/\.tsx?$/.test(c.path) && !inDir(c.path, "test") && tree.emitters().sources.has(c.path)),
  },
  {
    // #1547, the second direction: not a census test nobody routes TO, but a
    // path class nobody routes FROM. Before this row the string `config/`
    // appeared ZERO times in this file.
    //
    // `config/` holds declarations that other files are reconciled against,
    // so an edit to one moves an agreement in a file the diff does not touch
    // — the exact shape this table exists for. A newly ADDED config file
    // already picked up `scaffold-conformity` and `package-closure` through
    // `new-file`, neither of which is about registry agreement; an EDIT to an
    // existing one fired nothing at all. Reported on #1540 (PR #1546), where
    // the same logical change had to land in both `ProveEvidenceSchema` and
    // `config/prove-evidence.schema.json` and the agent found the second
    // consumer by grepping.
    //
    // ROUTED EXPLICITLY rather than derived, and that is a choice with
    // numbers behind it rather than an omission. Deriving this direction —
    // every path class a census suite reads is named by some row — was
    // measured and rejected: over the 610 suites under `test/`,
    // `censusDirsRead` yields 43 (suite, directory) pairs across 14
    // directories, and requiring a change in D to route every suite
    // enumerating D leaves 42 of the 43 unrouted — so satisfying it means
    // firing census suites on substantially every diff to `lib/`,
    // `scripts/`, `test/` and `workflows/`. The argument is in
    // `test/census-routing.test.ts` and the sweep in
    // `reference/self-referential-tests-worked-instances.md`.
    //
    // Both members MEASURED, on this tree, each against a 0-fail baseline of
    // the eleven suites that name `config/`:
    //
    //   config/check-registry.json, one check entry removed
    //     -> test/check-registry.test.ts, 3 cases of "#339: every named check
    //        resolves, in both directions"
    //   config/matcher-registry.json, last element spliced off
    //     -> test/matcher-registry-parity.test.ts, 1 case, and nothing else
    //
    // `test/matcher-registry.test.ts` is NOT here: it is green on that edit.
    // An earlier mutation that `delete`d an array index reported four files
    // and was discarded — it leaves a `null` hole, so it measured a corrupt
    // registry rather than a moved agreement, and a fixture that cannot prove
    // its own premise is not evidence for a row.
    id: "config-registry",
    event: "touched config/",
    tests: ["test/check-registry.test.ts", "test/matcher-registry-parity.test.ts"],
    fires: c => inDir(c.path, "config"),
  },
  {
    // #1515. The three files with the NARROWEST set of people who may edit
    // them — DA-owned (#296), and an agent in a worktree is forbidden to
    // write them — matched no row at all. `new-file` needs `isNew`; `doc`
    // needs `isNew` or a line citation, and a session summary has neither;
    // `rule-doc` is scoped to `CLAUDE.md`, `AGENTS.md` and `.claude/rules/`;
    // and `project-state.json` is not markdown, so nothing could see it.
    //
    // Measured on commit `9a174688`, a state write touching
    // `project-state.json` and `PROJECT-STATE.md` and nothing else: the
    // router printed `no census test is reachable from this change`, and
    // `test/closing-keywords.test.ts` went red on `#590` — *"no closing
    // keyword at all was found in the live summary"* — reading the live
    // `project-state.json` the diff had just rewritten. The same suite is
    // green at `009562dc`, the merged write with the keyword restored. So
    // `no census test is reachable` and UNMEASURED were the same output,
    // which is the `0`/`{}`/`null` reading this project refuses everywhere
    // else.
    //
    // FIXED rather than derived, and all three derivations are written up in
    // `test/census-routing.test.ts` with their counts. The short version:
    // naming the paths gives 68 test files, the issue's hand list of nine is
    // wrong in three places, and the one detector that reproduces this set
    // exactly — a trio path resolved against a repo-root constant — agrees
    // by SPELLING, since `test/project-state-suite-isolation.test.ts`
    // escapes it only through a `DA_OWNED` array. That detector is used as a
    // one-directional membership guard in the test file and NOT as the
    // mechanism here. A fixed row also keeps the rename control: *"every
    // routed test exists on disk"* goes red the day one of these seven is
    // renamed away, where a derived row would silently stop routing it.
    //
    // Each member reads one of the three from the repo root, so the file's
    // CONTENT is an input to it. Three candidates were excluded on evidence:
    // `distribution-currency` names the three paths zero times (and so does
    // `lib/distribution-currency.ts`), `project-state-derivation` scans the
    // tree for a generator rather than reading the record, and
    // `suite-isolation` asserts the trio is byte-identical before and after
    // a run — content-invariant by construction.
    id: "state-write",
    event: "wrote the DA-owned session state (project-state.json, PROJECT-STATE.md, SUCCESS.md)",
    tests: [
      "test/closing-keywords.test.ts",
      "test/project-state-currency.test.ts",
      "test/project-state-shape.test.ts",
      "test/update-project-state.test.ts",
      "test/success-doc.test.ts",
      "test/distribution-standing.test.ts",
      "test/rule-lifecycle-spec.test.ts",
      // #1889. `project-state.json`'s prose states figures about the board
      // that nothing re-derived; this is the refusal that re-derives them.
      // It reads the live record from the repo root against a stated board,
      // so a state write moves it.
      //
      // `test/state-claim-readings.test.ts` is deliberately NOT here. It is
      // a unit test over prose with no live file in it, so a state write
      // genuinely cannot redden it — and this row's own membership guard
      // said so, correctly, the first time it was added.
      "test/check-state-claims.test.ts",
    ],
    // Exact repo-root paths, not a basename match. A consumer fixture at
    // `test/fixtures/project-state.json` is not the live record, and a
    // substring row would route seven suites for it.
    fires: c => DA_OWNED_STATE.includes(c.path),
  },
  {
    // #3920. A suite that asserts a key of the committed config exactly is a
    // census the table above did not name: a diff to `board.holdLabels` fired
    // no row, and `test/board-ready-rule.test.ts` was found by the pre-PR
    // review, not by the router (rg-w380, #3911).
    //
    // DERIVED, by the scan the issue allows: the keys the diff changes
    // against the suites that read the committed config and spell the key. A
    // declared list would be wrong the day a suite starts reading a key.
    // `committedConfigKeyReaders` over-routes on purpose (a short key name
    // spelled in a config-reading suite routes it); it never under-routes a
    // suite that spells the key.
    id: "committed-config-keys",
    event: "changed a key of the committed rungate config",
    tests: [],
    derivedTarget:
      "every suite that reads the committed config and spells a key the diff " +
      "changes — `bun scripts/census-routing.ts` names them",
    derive: (c, exists, tree) => committedConfigKeyReaders(tree.root, c).filter(exists),
    fires: c => isCommittedConfig(c.path),
  },
];

// A diff path to compare, never a read of the config. Compared by segment:
// CONFIG-1 counts a spelled path to the config directory, and this is not one.
function isCommittedConfig(path: string): boolean {
  const [top, dir, file, ...rest] = path.split("/");
  return top === ".claude" && dir === "rungate" && file === "config.json" && rest.length === 0;
}

/** The JSON keys a config diff names, on either side of it. */
export function configKeysChanged(c: Change): string[] {
  const keys = new Set<string>();
  for (const line of [...c.added, ...c.removed]) {
    for (const m of line.matchAll(/"([^"\\]+)"\s*:/g)) keys.add(m[1]!);
  }
  return [...keys].sort();
}

/** Test files under `<root>/test`, sorted, fixtures excluded. */
function testFilesUnder(root: string, dir = "test"): string[] {
  const out: string[] = [];
  let entries;
  try {
    entries = readdirSync(join(root, dir), { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const rel = `${dir}/${e.name}`;
    if (e.isDirectory()) {
      if (e.name !== "fixtures" && e.name !== "node_modules") out.push(...testFilesUnder(root, rel));
    } else if (e.name.endsWith(".test.ts")) out.push(rel);
  }
  return out.sort();
}

/**
 * The suites that read the committed config and spell a key `c` changes.
 * "Reads the committed config" is the file name `config.json` beside
 * `rungate` in the suite's text; "spells the key" is the key as a whole word.
 */
export function committedConfigKeyReaders(root: string, c: Change): string[] {
  const keys = configKeysChanged(c);
  // A -U0 hunk inside a multi-line array names no key. The row then widens to
  // every suite that reads the committed config, never to none.
  const anyKey = keys.length === 0 && (c.added.length > 0 || c.removed.length > 0);
  if (keys.length === 0 && !anyKey) return [];
  const keyRes = keys.map(k => new RegExp(`(?<![\\w$])${k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w$])`));
  return testFilesUnder(root).filter(t => {
    const text = readFileSync(join(root, t), "utf-8");
    return /config\.json/.test(text) && /rungate/.test(text) && (anyKey || keyRes.some(re => re.test(text)));
  });
}

export interface CensusRouting {
  /**
   * Rows that fired, in table order, each with the paths that fired it and
   * the tests THAT reading resolved to. A fixed row's `tests` is the row's
   * own list; a derived row's is what the tree answered (#1442).
   */
  fired: { trigger: CensusTrigger; because: string[]; tests: string[] }[];
  /** The union of the fired rows' tests, deduplicated, in table order. */
  tests: string[];
}

/**
 * Every test a FIXED row can emit. The rule file's block must equal this set.
 *
 * A derived row contributes nothing here on purpose: its membership is a
 * property of the tree, not of the table, so putting it in this set would
 * put a list into the rule file's prose that rots at the next rename —
 * which is the thing #990 built the rendered table to prevent.
 */
export function allCensusTests(): string[] {
  return [...new Set(CENSUS_TRIGGERS.flatMap(t => t.tests))];
}

/**
 * #1547 — what makes a suite a CENSUS, derived from its source.
 *
 * Every row above was added after a CI round paid for its absence, and the
 * table's own agreement test cannot say whether the set of rows is complete:
 * it compares `CENSUS_TRIGGERS` to the rendered prose in
 * `.claude/rules/self-referential-tests.md` in both directions, and a census
 * suite absent from BOTH leaves them in perfect agreement. Two deciders
 * answering the same question, and the question neither is asked is "is this
 * list complete?" — `.claude/rules/checks-must-be-able-to-fail.md`, fourth
 * shape.
 *
 * So the population has to come from the tree. The observable property is the
 * one the issue names: **a suite whose input is the repository tree rather
 * than a fixture**. Concretely, it ENUMERATES a directory resolved from its
 * own repo-root binding — `readdirSync(join(REPO, "test"))` — because that is
 * what makes the set of files an input, and a set of files is the one input
 * no import edge expresses and no diff contains.
 *
 * Reading a single NAMED file from the root is deliberately not enough. Most
 * suites in `test/` do that, the population would be the whole directory, and
 * a router that names everything is a router nobody runs — which is the state
 * #990 is about, arriving from the other side.
 *
 * Returns repo-relative directories, `""` for the repo root itself.
 */
export function censusDirsRead(source: string): string[] {
  // Two views of the same offsets. `code` is where a match COUNTS: literal
  // contents are blanked, so this file's own fixtures — quoted source — are
  // whitespace and cannot match. `src` is where a match is READ: the literals
  // are intact, so `join(REPO, "test")` still names a directory.
  //
  // `stripJsComments` promises the offsets are identical between the two,
  // which is the whole reason one view's index can index the other.
  const src = stripJsComments(source);
  const code = stripJsComments(source, { blankLiterals: true });
  // The code view, not `src`: `import.meta.dir` is a code TOKEN and survives
  // inside a quoted fixture, so reading roots from the literal-bearing view
  // lets a string manufacture one. Measured at `[""]` before this changed.
  const roots = repoRootIdents(code);

  // #1931. The binding is read by BALANCING the call's brackets, exactly as
  // `firstArgument` reads an argument, and for the same reason one function
  // down: the previous capture was `(join\([^;\n]*)`, and `[^;\n]` stops at
  // the first newline. A `join` written across several lines — which is how
  // the formatter writes one the moment it passes the line width — bound
  // nothing, so `readdirSync(X)` resolved to nothing and the suite left the
  // population silently. That spelling is the LAST of the three PR #1930
  // spent a review round each being defeated by, and it was still live here
  // after that PR fixed its sibling.
  const bound = new Map<string, string>();
  for (const m of code.matchAll(/([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(join\s*\()/g)) {
    const open = m.index! + m[0].length - 1;
    const close = callEnd(code, open);
    if (close === -1) continue;
    const at = m.index! + m[0].length - m[2]!.length;
    const dir = joinedDir(src.slice(at, close + 1).trim(), roots);
    if (dir !== null) bound.set(m[1]!, dir);
  }

  const dirs = new Set<string>();
  for (const m of code.matchAll(/\b(?:readdirSync|readdir|opendirSync|globSync)\s*\(/g)) {
    const arg = firstArgument(code, src, m.index! + m[0].length - 1);
    const inline = joinedDir(arg, roots);
    if (inline !== null) dirs.add(inline);
    else if (bound.has(arg)) dirs.add(bound.get(arg)!);
    else if (roots.has(arg)) dirs.add("");
  }
  return [...dirs];
}

/*
 * Why the masking above is `stripJsComments`'s and not this file's.
 *
 * The self-reference trap arrives here in the one spelling a comment stripper
 * alone cannot reach: `test/census-routing.test.ts` carries this detector's
 * own fixtures as single-quoted STRINGS, and read as code they put the test
 * file into the population it derives. Measured — it appeared in its own
 * unrouted list on the first run.
 *
 * The first cut answered that with a local mask, and the local mask was
 * wrong twice, each time in the quiet direction:
 *
 *   - It read `/["']/` as a string opener, so the `"` inside the PATTERN
 *     opened a string that never closed and every enumeration below it in
 *     the file became quoted text. That dropped `scaffold-generators` and
 *     `ai-review-surface-census`; the stale-exclusion guard reported it.
 *   - Repaired with a single-previous-CHARACTER regex heuristic, it then
 *     read `return /["']/` as division — prev is `n` — and reintroduced the
 *     same swallow behind a keyword. Found by the AI review on PR #1556.
 *     The docblock defending that heuristic claimed erring toward division
 *     "can only ADD files to the population". It cannot: a pattern with
 *     unbalanced quotes REMOVES them, and `["']` is exactly that.
 *
 * `lib/strip-js-comments.ts` already holds this decision, keyword-aware,
 * with `REGEX_ALLOWED_AFTER_WORD` put there by #905 for this exact defect.
 * A second heuristic here that agrees with it today is two deciders, so no
 * behavioural case can tell them apart and a mutation of either leaves the
 * other holding the case up. `blankLiterals` is the one binding; there is
 * deliberately nothing local left to widen.
 */

/**
 * The first argument expression of the call whose `(` sits at `open`.
 *
 * Read by balancing brackets rather than by a `[^,)]+` capture, because the
 * argument that matters here is itself a call: `readdirSync(join(REPO,
 * "test"))` truncated at the first comma is `join(REPO`, which resolves to
 * nothing. Measured — that truncation hid BOTH suites this issue is about,
 * and left `test/sc-id-namespace.test.ts` out of its own population.
 *
 * Counted over `scan` — the view with literal contents blanked — and sliced
 * out of `read`. A bracket inside a STRING is text, and counting it as
 * structure desyncs the depth so it never returns to zero at the statement's
 * real end: the scan runs on into later source and the slice is garbage
 * `joinedDir` cannot match, so a genuine enumeration resolves to nothing.
 * Measured — `join(REPO, "weird(dir")` returned `[]`, and `"weird)dir"`
 * happened to return the right answer, which is the asymmetry that says the
 * count was unreliable rather than strict. The third site in this file to
 * read the literal-bearing view when it wanted the masked one.
 */
function firstArgument(scan: string, read: string, open: number): string {
  let depth = 0;
  for (let i = open; i < scan.length; i++) {
    const ch = scan[i]!;
    if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") {
      if (--depth === 0) return read.slice(open + 1, i).trim();
    } else if (ch === "," && depth === 1) return read.slice(open + 1, i).trim();
  }
  return "";
}

/**
 * The index of the `)` closing the call whose `(` sits at `open`, or `-1`.
 *
 * `firstArgument`'s sibling, and deliberately NOT the same function: that one
 * stops at a top-level comma because it wants one argument, and this one runs
 * past every comma because it wants the whole call. `censusDirsRead`'s binding
 * capture needs the second — `join(\n  REPO,\n  "test",\n)` is the subject,
 * and stopping at its first comma yields `REPO`.
 *
 * Counted over the literal-blanked view for the reason `firstArgument` gives
 * above: a bracket inside a string is text, and counting it as structure
 * desyncs the depth so it never returns to zero.
 */
function callEnd(scan: string, open: number): number {
  let depth = 0;
  for (let i = open; i < scan.length; i++) {
    const ch = scan[i]!;
    if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") {
      if (--depth === 0) return i;
    }
  }
  return -1;
}

/**
 * `join(<a repo root>, "a", "b")` -> `"a/b"`; anything else -> `null`.
 *
 * Navigation segments are dropped, so `join(import.meta.dir, "..")` is the
 * repo root (`""`) and not a directory named `..`. The same refusal
 * `lib/scratch-roots.ts` makes, for the same reason: a navigation literal is
 * not a name.
 *
 * #1931: a space before the `(` and a TRAILING COMMA before the `)` are both
 * accepted, because both are what a formatter writes when it breaks the call
 * across lines — and a multi-line call is the only kind the binding capture
 * above used to miss, so accepting one without the other would fix half the
 * spelling and read as fixed.
 */
function joinedDir(expr: string, roots: Set<string>): string | null {
  const m = /^join\s*\(\s*([A-Za-z_][A-Za-z0-9_.]*(?:\(\))?)\s*((?:,\s*"[^"]+"\s*)*),?\s*\)?$/.exec(
    expr,
  );
  if (!m) return null;
  const head = m[1]!;
  if (!roots.has(head) && head !== "import.meta.dir" && head !== "process.cwd()") return null;
  return [...(m[2] ?? "").matchAll(/"([^"]+)"/g)]
    .map(x => x[1]!)
    .filter(l => l !== "." && l !== ".." && !l.startsWith("../"))
    .join("/");
}

/**
 * The suites that take a census over the `test/` population, read from the
 * tree. Repo-relative paths, sorted.
 *
 * Scoped to `test/` because that is the directory with a row declaring itself
 * the router for *adding a file here* — `new-test-file`. Completeness is only
 * well defined against such a row: it names an event, so "every suite whose
 * input is that directory's population" is the set the row must carry. The
 * same question asked of `lib/` has no row to be complete against, and the
 * measurement behind that scoping is in
 * `reference/self-referential-tests-worked-instances.md`.
 *
 * RECURSIVE, and the first cut of this function was not — which is the
 * defect's own shape turned on the check written to catch it. A top-level
 * `readdirSync` leaves every suite under `test/unit/` out of the population,
 * so the completeness case goes GREEN HAVING WITNESSED NOTHING for all of
 * them, exactly as the `[^,)]+` argument capture does one function up.
 * Measured on this tree: 540 `.test.ts` at the top level, 70 below it, and
 * one of those 70 — `test/unit/ambiguous-anchor.test.ts`, which scans `test/`
 * recursively for `structuralCut` call sites — satisfies the predicate and
 * was unseen. Found by the AI review on PR #1556.
 *
 * `new-test-file`'s `fires` was never blind here: `/^test\/.*\.test\.tsx?$/`
 * matches across a slash, so the ROUTER would have run such a suite all
 * along. Only the derivation could not see it, which is why nothing reported
 * the gap.
 *
 * Nothing is skipped. `test/fixtures/` holds whole fixture projects carrying
 * their own `*.test.ts`, and the predicate rather than a path list is what
 * keeps them out. A hand-written skip would make that silent;
 * `test/census-routing.test.ts` asserts the membership instead, so a fixture
 * that ever did satisfy the predicate is a red case somebody has to decide
 * about.
 */

/**
 * #1931 — why this row still RESOLVES the path, and does not match on the
 * mention of one.
 *
 * The issue offered two endings: a predicate with no path spelling to get
 * wrong, or the structural resolution retained with a stated, measured
 * reason. This is the measured reason. The spelling-free predicate was
 * built, measured against the tree, and rejected on its own numbers.
 *
 * **The populations, all measured over the same 677 test files before
 * anything was changed** — the issue's "draw the population before changing
 * the guard", and the draw is why the widest reading is not here:
 *
 * | predicate | count | share |
 * |---|---|---|
 * | enumerates ANY directory | 107 | 15.8% |
 * | names the test directory | 260 | 38.4% |
 * | both, whole file, loose noun | 51 | 7.5% |
 * | both, whole file, strict noun | 38 | 5.6% |
 * | both, scoped to the call site | 11 | 1.6% |
 * | **this resolver** | **9** | **1.3%** |
 *
 * A conjunction over the WHOLE FILE is the only form with no spelling to get
 * wrong, and it is wrong about roughly three files in four. Read at the call
 * site, its 26 additions enumerate `tmpdir()`, `SPECS_DIR`, `GATES_DIR`,
 * `FIXTURES` and `RUNS`; `test/create-sc.test.ts` is the plainest case —
 * `readdirSync(SPECS_DIR, …)`, in a file that says `"test"` somewhere
 * because every file in `test/` does. Routing those is not the safe
 * direction. This row's output is a `bun test …` line an agent is asked to
 * read, and a line naming 36 suites of which a dozen are real is the
 * "warning nobody reads" that `.claude/rules/config-access.md` names.
 *
 * Scoping the conjunction to the enumeration's own argument, plus the
 * binding of a bare identifier argument, reads 11 — and gets there by
 * resolving, so it is the same instrument with a worse reach: it loses
 * `test/verify-title-check.test.ts`, whose argument is `join(ROOT, dir)`
 * with `dir` a loop variable, and `test/sc-fixture-namespace.test.ts`,
 * which enumerates a recursive walk's parameter.
 *
 * **And the one reading that would settle it empirically returns nothing.**
 * A test file was added to `test/` and the whole suite run against it:
 * 21,982 pass, and the only census suite it reddened was the completeness
 * case in `test/census-routing.test.ts` itself. The suites on this row go
 * red on what a new file CONTAINS — an unqualified `SC-N`, a fixed scratch
 * path, a title the scanner cannot nest — not on the count changing. So
 * membership is a claim about capability, no observation can draw it, and a
 * static reading of the source is the only instrument there is.
 *
 * What the resolver was actually losing was ONE spelling, not a class, and
 * it is fixed above rather than traded away: `censusDirsRead`'s binding
 * capture was `(join\([^;\n]*)`, and `[^;\n]` stops at the first newline, so
 * a `join` the formatter had broken across lines bound nothing. It now
 * balances brackets the way `firstArgument` has since #1930, and `joinedDir`
 * accepts the trailing comma that comes with a multi-line call.
 *
 * **That fix moves the live population by nothing: 9 before, 9 after.** No
 * file in `test/` is written that way today, so it is a latent defect
 * closed, not a gap filled, and saying otherwise would credit this change
 * with suites it did not find. What makes it worth closing is that the
 * spelling is one `prettier` run away from arriving in any of the 9 — and
 * when it arrives, the suite leaves the population silently and the
 * completeness case stays green having witnessed nothing. The case that
 * holds it is a fixture in `test/census-routing.test.ts`, not this
 * sentence.
 */

export function testPopulationCensusSuites(root: string): string[] {
  const dir = join(root, "test");
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  const walk = (abs: string, rel: string): void => {
    for (const e of readdirSync(abs, { withFileTypes: true })) {
      const childAbs = join(abs, e.name);
      const childRel = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(childAbs, childRel);
      else if (
        /\.test\.tsx?$/.test(e.name) &&
        censusDirsRead(readFileSync(childAbs, "utf-8")).includes("test")
      ) {
        out.push(`test/${childRel}`);
      }
    }
  };
  walk(dir, "");
  return out.sort();
}

/**
 * A suite names the generated workflows, with no parse in the way.
 *
 * THREE CONSECUTIVE REVIEW ROUNDS on PR #1930 each found a different source
 * shape that defeated a structural resolution of the path \u2014 an assembled
 * literal the first draw searched for, a `join` whose last segment is a
 * variable, a `join` bound to an identifier and read elsewhere \u2014 and the
 * fourth round found a fifth, the same binding written across several lines,
 * while the fix for the third was still being written. Each repair patched
 * the shape in front of it. The reviewer named the real defect: the
 * APPROACH, not the shapes.
 *
 * So there is no longer a path to resolve. A suite is in the population if
 * its source, comments removed, names the workflows directory at all, in any
 * spelling, or calls an emitter. No arrangement of `join`, no intermediate
 * binding, no helper and no line break can hide a mention of the directory
 * from a reader that is only looking for the mention.
 *
 * **Wider on purpose, and the width was measured before it was chosen.**
 * 101 of 674 test files against the 72 the structural parse resolved, and
 * those 72 are a strict SUBSET \u2014 the parse was sound and incomplete, which
 * is the only direction that matters here. Routing 15% of the suite is not
 * the state this row's own history rejected as *routing everything* at 138
 * of 588; it is the price of a predicate with no spelling to get wrong, in a
 * row whose entire purpose is to stop being short.
 *
 * Comments are stripped so a docstring mentioning the directory does not
 * vote. Literals are NOT, because the directory is only ever named inside
 * one \u2014 blanking them removes the signal. A quoted fixture therefore counts,
 * and that is the acknowledged false positive: it costs one test file in a
 * local run, against a miss that costs a CI round.
 *
 * #2966 read an emitter call by the SHAPE of its name, `build…Workflow`,
 * `build…Step` or `build…Job`, plus five names by hand, and the list before it
 * named one emitter: a suite that builds the review job with
 * `buildReviewRunStep` and names nothing else was never routed, and PR #2963
 * broke two of its cases unseen. Each review round on PR #2967 then found one
 * more emitter the names missed. #2995 reads an emitter by what it writes,
 * once, in {@link workflowEmitters}, and a suite is in the population when it
 * names one of those exports.
 */
const WORKFLOWS_DIR = /\.github[\/"'`,\s]+[ \t]*["'`]?workflows/;

/**
 * Workflow text (#2995): what only a GitHub Actions workflow file, or the
 * shell of one of its steps, carries. A job's `runs-on:`, a step's `- name:`,
 * `- run:` or `uses:`, an expression `${{ … }}`, and a `$GITHUB_…` or
 * `$RUNNER_…` variable, the names the runner sets for a step's shell (review
 * round 2 of PR #3017: `$GITHUB_REPOSITORY` was not read). Read in a declaration's string and template literals,
 * never its comments or code, so a docblock that explains a job, or an object
 * key named `uses`, is not workflow text.
 */
const WORKFLOW_TEXT = /runs-on:|(?:^|\s)uses:\s|- (?:name|run):|\$\{\{|\$\{?(?:GITHUB|RUNNER)_[A-Z][A-Z0-9_]*\b/m;

/** Every `.ts` file under `dir`, relative to it with `/` separators. */
function tsFilesUnder(dir: string, rel = ""): string[] {
  return readdirSync(join(dir, rel), { withFileTypes: true }).flatMap(e => {
    const child = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) return tsFilesUnder(dir, child);
    return e.name.endsWith(".ts") ? [child] : [];
  });
}

/**
 * The options of the program the decision reads (#3029). No default library
 * and no ambient types: resolving a name to its declaration needs neither, and
 * loading them would more than double what is parsed. Resolution is the
 * bundler's, and every file is a module, as the repo's tsconfig says, so `./x`,
 * `./x.ts`, `./x.js` and a directory's `index.ts` resolve as Bun resolves them.
 */
const DECISION_OPTIONS: ts.CompilerOptions = {
  noLib: true,
  types: [],
  noEmit: true,
  allowImportingTsExtensions: true,
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  moduleDetection: ts.ModuleDetectionKind.Force,
  target: ts.ScriptTarget.Latest,
};

/** `root` as the compiler spells a path: absolute, with `/` separators. */
const compilerPath = (root: string) => resolve(root).split(sep).join("/");

/**
 * A program over `rootNames` that holds only files under `root`, none in a
 * `node_modules`. A package is outside the decision, so an import of one
 * resolves to nothing, and parsing its declarations would be most of the cost.
 * Paths skip `realpath`, so a root under a symlinked temp directory still
 * holds its own files.
 */
function programUnder(root: string, rootNames: string[]): ts.Program {
  const inside = (p: string) => p.startsWith(`${root}/`) && !p.slice(root.length).split("/").includes("node_modules");
  const host = ts.createCompilerHost(DECISION_OPTIONS, true);
  const read = host.getSourceFile.bind(host);
  host.getSourceFile = (f, ...rest) => (inside(f) ? read(f, ...rest) : undefined);
  host.fileExists = f => inside(f) && ts.sys.fileExists(f);
  host.directoryExists = d => inside(`${d}/`) && ts.sys.directoryExists(d);
  host.realpath = p => p;
  return ts.createProgram({ rootNames, options: DECISION_OPTIONS, host });
}

/** The symbol an alias stands for, after every hop; any other symbol, itself. */
const aliased = (checker: ts.TypeChecker, sym: ts.Symbol) => (sym.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(sym) : sym);

/** The module a symbol is, when it is one: a namespace import, `export * as`, or `import x = require`. */
const moduleOf = (checker: ts.TypeChecker, sym: ts.Symbol | undefined) =>
  sym === undefined ? undefined : aliased(checker, sym).declarations?.find(ts.isSourceFile);

/**
 * The declaration the decision reads that holds `n`: a declarator of a
 * top-level variable statement, or any other top-level statement.
 */
function topLevelOf(n: ts.Node): ts.Node {
  let cur = n;
  while (!ts.isSourceFile(cur.parent)) {
    if (ts.isVariableDeclaration(cur) && ts.isVariableStatement(cur.parent.parent) && ts.isSourceFile(cur.parent.parent.parent)) return cur;
    cur = cur.parent;
  }
  return cur;
}

/**
 * Every reference in `node` as the checker resolves it, and every string and
 * template literal's text (#3029). A name after a dot is a property, not a
 * binding: it is read only where the object is a module namespace, and then it
 * is that export and no other, in an expression, a type (`lane.Opts`) or an
 * index (`lane["x"]`; review round 1 of PR #3052). A dynamic `import()`
 * reaches its module; one whose specifier is not a literal reaches none. A
 * namespace binding's own name reads nothing; what is then read from it
 * decides. `onRef` returning true ends the walk.
 */
function eachReference(
  checker: ts.TypeChecker,
  node: ts.Node,
  onRef: (sym: ts.Symbol | undefined, at: ts.Node) => boolean | void,
  onLiteral: (text: string) => void = () => {},
): void {
  let done = false;
  const isNamespace = (object: ts.Node) => ts.isIdentifier(object) && moduleOf(checker, checker.getSymbolAtLocation(object)) !== undefined;
  const ref = (sym: ts.Symbol | undefined, at: ts.Node) => {
    done = onRef(sym, at) === true;
  };
  const visit = (n: ts.Node): void => {
    if (done) return;
    if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n) || ts.isTemplateHead(n) || ts.isTemplateMiddle(n) || ts.isTemplateTail(n)) {
      onLiteral(n.text);
    } else if (ts.isPropertyAccessExpression(n) || ts.isQualifiedName(n)) {
      const [object, name] = ts.isQualifiedName(n) ? [n.left, n.right] : [n.expression, n.name];
      if (isNamespace(object)) ref(checker.getSymbolAtLocation(name), name);
      else visit(object);
      return;
    } else if (ts.isElementAccessExpression(n) && ts.isStringLiteralLike(n.argumentExpression) && isNamespace(n.expression)) {
      ref(checker.getSymbolAtLocation(n.argumentExpression), n.argumentExpression);
      return;
    } else if (ts.isCallExpression(n) && n.expression.kind === ts.SyntaxKind.ImportKeyword && n.arguments[0] !== undefined) {
      // A specifier named at run time names no module the checker can find.
      const spec = n.arguments[0];
      ref(ts.isStringLiteralLike(spec) ? checker.getSymbolAtLocation(spec) : undefined, spec);
    } else if (ts.isIdentifier(n)) {
      const shorthand = ts.isShorthandPropertyAssignment(n.parent) && n.parent.name === n;
      const sym = shorthand ? checker.getShorthandAssignmentValueSymbol(n.parent) : checker.getSymbolAtLocation(n);
      const binds = (ts.isNamespaceImport(n.parent) || ts.isImportEqualsDeclaration(n.parent)) && n.parent.name === n;
      if (!(binds && moduleOf(checker, sym))) ref(sym, n);
    }
    ts.forEachChild(n, visit);
  };
  visit(node);
}

/** What {@link scaffoldEmitters} decides: the names an emitter is exported under, and the files whose default export is one. */
export interface ScaffoldEmitters {
  readonly names: string[];
  /** Root-relative `lib/scaffold/…` files, for a suite that imports the default under a name of its own. */
  readonly defaults: string[];
  /**
   * Each node the decision could not read, as `<file>:<line> …` (#3029): an
   * import, re-export or namespace member the checker resolves to no
   * declaration under the root (a package re-exported from lib/scaffold, a
   * missing file, a name its module does not export, an `import()` it cannot
   * follow), and a file that does not parse. An import of a package that no
   * export passes on is outside the decision, not unread. UNMEASURED, never
   * dropped; the command prints each one.
   */
  readonly unread: string[];
}

/** {@link scaffoldEmitters}'s reading, and the files outside lib/scaffold an emitter writes through. */
export interface EmitterReading extends ScaffoldEmitters {
  /**
   * Root-relative files outside `lib/scaffold/` holding a declaration an
   * emitting export writes its workflow text through (#3029, review round 1
   * of PR #3052). A change to one is a change to the scaffold source that
   * emits a workflow, and fires the `generated-workflow` row.
   */
  readonly sources: ReadonlySet<string>;
}

/** The decision, with what a suite's references are matched against. */
interface Decision extends EmitterReading {
  /**
   * Each emitting declaration as `<file>:<pos>`, and each module with an
   * emitting export as `<file>`, root-relative. Filled only when some default
   * export is an emitter, the one case {@link suitesReaching} reads it for.
   */
  readonly emitting: ReadonlySet<string>;
}

/**
 * THE decision (#2995): which `<root>/lib/scaffold/` exports emit a workflow.
 * The census walk routes a suite that names one, or reaches a default that is
 * one, and `test/census-emitter-shapes.test.ts` reads the same decision.
 *
 * A declaration emits a workflow when its string or template literals carry
 * {@link WORKFLOW_TEXT}, or when it refers to a declaration that does, in any
 * file under the root that lib/scaffold reaches, to any depth (review round 1
 * of PR #3017: a scaffold builder whose YAML comes from `lib/` is one too).
 * Only `lib/scaffold/` exports are in the decision. A module read as a whole
 * (`const bag = lane`, `const { x } = lane`, `import("./lane")`) reaches every
 * export of it. A type writes nothing at run time and is not read.
 *
 * #3029: every reference, import and export is the TypeScript checker's answer
 * (`ts.createProgram` over lib/scaffold/, then `getSymbolAtLocation`,
 * `getAliasedSymbol` and `getExportsOfModule`), not a resolver of our own.
 * #2995's walk modelled each import and export form by hand, and each review
 * round of PR #3017 found one more it did not: a default in another form, an
 * aliased namespace, `import { default as x }`, a re-exported namespace. A form
 * it had no reading for fell to a bare `continue`. The checker reads every
 * form, so a namespace, `import x = a.b` and `export import` now route; what it
 * still cannot resolve is in `unread`, by file and line.
 *
 * What it does not see: a function that transforms workflow text it is
 * handed and writes none of its own. `mergeManagedWorkflow`,
 * `mergeManagedWorkflowRecording` and `stampWorkflow` were read by name until
 * #2995 and are not emitters by what they write; measured on this tree, no
 * suite leaves the population with them, since each that calls them also
 * names an emitter or the workflows directory.
 *
 * Measured on this tree: 46 emitters, where the names read 19, and 146 suites
 * in the population against 128. Of the 19 suites added, 10 call the builder
 * of a step's shell (`buildDriftScript`, `buildRestoreScript`, …; #2966 left
 * those out by name, and `boardProjectRun`, which review round 3 of PR #2967
 * declined, is one), 8 run the whole scaffold through `runScaffoldWriteSteps`,
 * which writes the workflows, and 1 calls `buildReviewPrompt`, whose prompt
 * carries the review job's `${{ … }}` paths. The one lost,
 * `test/brief-context-parser.test.ts`, was the false positive #2966 measured:
 * `buildReadSteps` builds a brief, not a workflow. Reading every `$GITHUB_…`
 * and `$RUNNER_…` variable (review round 2 of PR #3017) added 6 emitters, each
 * a step's shell or a check it runs (`buildCarryScript`, `buildPersistScript`,
 * `buildWaitScript`, `buildClosingReferencesScript`, `SPECS_CHANGED_CHECK`,
 * `AI_REVIEW_ANCHOR_READER`), and 2 suites, which call the first two: 52
 * emitters and 148 suites. The checker (#3029) reads the same 52 names and
 * routes the same 148 suites, with nothing unread.
 */
function decide(rootIn: string): Decision {
  const root = compilerPath(rootIn);
  const dir = `${root}/lib/scaffold`;
  if (!existsSync(dir)) return { names: [], defaults: [], unread: [], emitting: new Set(), sources: new Set() };
  const scaffold = tsFilesUnder(dir).map(f => `${dir}/${f}`);
  const program = programUnder(root, scaffold);
  const checker = program.getTypeChecker();
  const rel = (f: string) => f.slice(root.length + 1);
  const files = program.getSourceFiles().filter(sf => !sf.isDeclarationFile);

  // One entry per line: a line holding two unreadable nodes is named once.
  const unread = new Map<string, string>();
  const say = (n: ts.Node, what: string) => {
    const sf = n.getSourceFile();
    const at = `${rel(sf.fileName)}:${sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1}`;
    if (!unread.has(at)) unread.set(at, `${at} ${what}, so what it reaches was not read`);
  };
  for (const sf of files) {
    const d = program.getSyntacticDiagnostics(sf)[0];
    if (d !== undefined) {
      const at = `${rel(sf.fileName)}:${sf.getLineAndCharacterOfPosition(d.start ?? 0).line + 1}`;
      unread.set(at, `${at} does not parse (${ts.flattenDiagnosticMessageText(d.messageText, " ")}), so the decision read only what the parser recovered`);
    }
  }

  // A package is outside the decision, so an import of one that resolves to
  // nothing is not unread. Which specifiers name a package is the runtime's
  // list of built-in modules and the compiler's own resolver, never the
  // spelling: `lib/scaffold/lane` is a bare path to a file, not a package
  // (review round 1 of PR #3052).
  const packages = new Map<string, boolean>();
  const isPackage = (spec: string, from: string): boolean => {
    if (spec.startsWith(".") || spec.startsWith("/")) return false;
    if (/^(?:node|bun):/.test(spec) || spec === "bun" || builtinModules.includes(spec)) return true;
    let known = packages.get(spec);
    if (known === undefined) {
      known = ts.resolveModuleName(spec, from, DECISION_OPTIONS, ts.sys).resolvedModule?.isExternalLibraryImport === true;
      packages.set(spec, known);
    }
    return known;
  };

  // Every import and re-export in every file the decision reads, whether or
  // not a declaration uses it (review round 1 of PR #3052): a module the
  // checker cannot find, then a name its module does not export. A type-only
  // one writes nothing at run time.
  const inScaffold = (sf: ts.SourceFile) => sf.fileName.startsWith(`${dir}/`);
  for (const sf of files) {
    for (const st of sf.statements) {
      const typeOnly = ts.isImportDeclaration(st) ? st.importClause?.isTypeOnly === true : (ts.isExportDeclaration(st) || ts.isImportEqualsDeclaration(st)) && st.isTypeOnly;
      const spec =
        ts.isImportDeclaration(st) || ts.isExportDeclaration(st) ? st.moduleSpecifier
        : ts.isImportEqualsDeclaration(st) && ts.isExternalModuleReference(st.moduleReference) ? st.moduleReference.expression
        : undefined;
      const missing = spec !== undefined && ts.isStringLiteralLike(spec) && checker.getSymbolAtLocation(spec) === undefined;
      if (!typeOnly && missing && ts.isExportDeclaration(st) && inScaffold(sf)) {
        say(st, `re-exports from ${JSON.stringify(spec.text)}, which is not a file under the root`);
      } else if (!typeOnly && missing && !isPackage(spec.text, sf.fileName)) {
        say(st, `${ts.isExportDeclaration(st) ? "re-exports from" : "imports"} ${JSON.stringify(spec.text)}, which the checker resolves to no file under the root`);
      } else if (!typeOnly && !missing) {
        const clause = ts.isImportDeclaration(st) ? st.importClause : undefined;
        const listed = clause?.namedBindings !== undefined && ts.isNamedImports(clause.namedBindings) ? clause.namedBindings.elements
          : ts.isExportDeclaration(st) && st.exportClause !== undefined && ts.isNamedExports(st.exportClause) ? st.exportClause.elements
          : [];
        const bindings: [ts.Node, ts.Identifier, string][] = [
          ...(clause?.name === undefined ? [] : [[clause, clause.name, "default"] as [ts.Node, ts.Identifier, string]]),
          ...listed.filter(e => !e.isTypeOnly).map((e): [ts.Node, ts.Identifier, string] => [e, e.name as ts.Identifier, (e.propertyName ?? e.name).text]),
          ...(ts.isImportEqualsDeclaration(st) ? [[st, st.name, st.moduleReference.getText(sf)] as [ts.Node, ts.Identifier, string]] : []),
        ];
        for (const [node, name, exported] of bindings) {
          const sym = checker.getSymbolAtLocation(name);
          if (sym !== undefined && (aliased(checker, sym).declarations ?? []).length === 0) {
            const from = spec !== undefined && ts.isStringLiteralLike(spec) ? ` from ${JSON.stringify(spec.text)}` : "";
            say(node, `${ts.isExportDeclaration(st) ? "re-exports" : "imports"} \`${exported}\`${from}, which the checker resolves to no declaration`);
          }
        }
      }
    }
  }

  // The declarations a reference can resolve to: each declarator of a
  // variable statement, each function, class, enum, namespace and default
  // export. An import or export is an alias the checker resolves where it is
  // used, and a type writes nothing. Any other top-level statement (an
  // assignment, a call, an `if` block) is read too, and what it refers to is
  // what it may store: a declaration it names takes in what the statement
  // reaches (review round 1 of PR #3052: `registry.lane = laneBody`).
  type Decl = { readonly node: ts.Node; readonly refs: Set<Target>; text: boolean };
  type Target = Decl | ts.SourceFile;
  const isModule = (t: Target): t is ts.SourceFile => !("refs" in t);
  const decls = new Map<ts.Node, Decl>();
  const statements: Decl[] = [];
  for (const sf of files) {
    for (const st of sf.statements) {
      const value = ts.isFunctionDeclaration(st) || ts.isClassDeclaration(st) || ts.isEnumDeclaration(st) || ts.isModuleDeclaration(st) || ts.isExportAssignment(st);
      const alias = ts.isImportDeclaration(st) || ts.isExportDeclaration(st) || ts.isImportEqualsDeclaration(st) || ts.isInterfaceDeclaration(st) || ts.isTypeAliasDeclaration(st);
      for (const node of ts.isVariableStatement(st) ? st.declarationList.declarations : value || !alias ? [st] : []) {
        const decl = { node, refs: new Set<Target>(), text: false };
        decls.set(node, decl);
        if (!value && !alias && !ts.isVariableStatement(st)) statements.push(decl);
      }
    }
  }

  // What a symbol names: the declarations it has that the decision reads, or
  // the module it is. Null when the checker resolves it to no declaration.
  const targetsOf = (sym: ts.Symbol): Target[] | null => {
    const ds = aliased(checker, sym).declarations ?? [];
    if (ds.length === 0) return null;
    return ds.flatMap((d): Target[] => {
      if (ts.isSourceFile(d)) return d.isDeclarationFile ? [] : [d];
      const decl = decls.get(topLevelOf(d));
      return decl === undefined ? [] : [decl];
    });
  };

  for (const decl of decls.values()) {
    const literals: string[] = [];
    const body = ts.isExportAssignment(decl.node) ? decl.node.expression : decl.node;
    eachReference(
      checker,
      body,
      (sym, at) => {
        if (sym === undefined) {
          const member =
            (ts.isPropertyAccessExpression(at.parent) && at.parent.name === at) ? at.parent.expression
            : ts.isQualifiedName(at.parent) && at.parent.right === at ? at.parent.left
            : ts.isElementAccessExpression(at.parent) && at.parent.argumentExpression === at ? at.parent.expression
            : undefined;
          const file = at.getSourceFile().fileName;
          if (ts.isCallExpression(at.parent) && at.parent.expression.kind === ts.SyntaxKind.ImportKeyword) {
            if (!ts.isStringLiteralLike(at)) say(at, `imports a module named at run time (\`${at.getText()}\`), which the checker cannot follow`);
            else if (!isPackage(at.text, file)) say(at, `imports ${at.getText()}, which the checker resolves to no file under the root`);
          } else if (ts.isIdentifier(at) && at.text === "require" && ts.isCallExpression(at.parent) && at.parent.expression === at) {
            // The checker binds no module to `require` in a TypeScript file
            // (review round 2 of PR #3052). A literal one reaches the module
            // the compiler's resolver names, when the program holds it.
            const spec = at.parent.arguments[0];
            if (spec === undefined || !ts.isStringLiteralLike(spec)) {
              say(at.parent, `requires a module named at run time (\`${spec?.getText() ?? ""}\`), which the checker cannot follow`);
            } else if (!isPackage(spec.text, file)) {
              const target = ts.resolveModuleName(spec.text, file, DECISION_OPTIONS, { fileExists: f => ts.sys.fileExists(f), readFile: f => ts.sys.readFile(f) }).resolvedModule;
              const module = target === undefined ? undefined : program.getSourceFile(target.resolvedFileName);
              if (module !== undefined && !module.isDeclarationFile) decl.refs.add(module);
              else say(at.parent, `requires ${JSON.stringify(spec.text)}, which is no file the decision reads`);
            }
          } else if (member !== undefined) {
            say(at, `reads \`${ts.isStringLiteralLike(at) ? at.text : at.getText()}\` from the namespace \`${member.getText()}\`, whose module does not export it`);
          }
          // Any other name with no symbol is a global, and no module binding.
          return;
        }
        // An alias that resolves to nothing was said where it was imported.
        for (const t of targetsOf(sym) ?? []) if (t !== decl) decl.refs.add(t);
      },
      text => literals.push(text),
    );
    decl.text = WORKFLOW_TEXT.test(literals.join("\n"));
  }
  for (const st of statements) for (const t of st.refs) if (!isModule(t)) t.refs.add(st);

  // Each module's run-time exports, every form, as the checker lists them.
  const exportsOf = new Map<ts.SourceFile, { name: string; sym: ts.Symbol; targets: Target[] | null }[]>();
  const exportsOfModule = (sf: ts.SourceFile) => {
    let out = exportsOf.get(sf);
    if (out === undefined) {
      const ms = checker.getSymbolAtLocation(sf);
      out = (ms === undefined ? [] : checker.getExportsOfModule(ms))
        .filter(e => {
          const r = aliased(checker, e);
          return (r.declarations ?? []).length === 0 || (r.flags & ts.SymbolFlags.Value) !== 0;
        })
        .map(e => ({ name: e.name, sym: e, targets: targetsOf(e) }));
      exportsOf.set(sf, out);
    }
    return out;
  };

  const emits = new Set([...decls.values()].filter(d => d.text));
  const emitting = (t: Target, seen = new Set<ts.SourceFile>()): boolean => {
    if (!isModule(t)) return emits.has(t);
    if (seen.has(t)) return false;
    seen.add(t);
    return exportsOfModule(t).some(e => (e.targets ?? []).some(x => emitting(x, seen)));
  };
  for (let grew = true; grew; ) {
    grew = false;
    for (const d of decls.values()) {
      if (emits.has(d) || ![...d.refs].some(r => emitting(r))) continue;
      emits.add(d);
      grew = true;
    }
  }

  const names = new Set<string>();
  const defaults = new Set<string>();
  const written: Target[] = [];
  for (const sf of scaffold.flatMap(f => program.getSourceFile(f) ?? [])) {
    // `export * from` a module the checker cannot find lists no name to read.
    for (const st of sf.statements) {
      if (ts.isExportDeclaration(st) && st.exportClause === undefined && !st.isTypeOnly && st.moduleSpecifier !== undefined && checker.getSymbolAtLocation(st.moduleSpecifier) === undefined) {
        say(st, `re-exports everything from ${st.moduleSpecifier.getText(sf)}, which is not a file under the root`);
      }
    }
    for (const e of exportsOfModule(sf)) {
      if (e.targets === null || e.targets.length === 0) {
        say(e.sym.declarations?.[0] ?? sf, `exports \`${e.name}\`, which the checker resolves to no declaration under the root`);
      } else if (e.targets.some(t => emitting(t))) {
        written.push(...e.targets);
        if (e.name !== "default") names.add(e.name);
        else {
          defaults.add(rel(sf.fileName));
          // A default is also read under the name it was declared with, the
          // name a suite most likely imports it by.
          const d = e.sym.declarations?.[0];
          const local =
            d === undefined ? undefined
            : ts.isExportAssignment(d) ? (ts.isIdentifier(d.expression) ? d.expression : undefined)
            : ts.isFunctionDeclaration(d) || ts.isClassDeclaration(d) ? d.name
            : undefined;
          if (local !== undefined) names.add(local.text);
        }
      }
    }
  }

  // The files outside lib/scaffold an emitter writes its workflow text
  // through: every emitting declaration on a path from an emitting export.
  const sources = new Set<string>();
  const through = new Set<Target>();
  const follow = (t: Target): void => {
    if (through.has(t) || !emitting(t)) return;
    through.add(t);
    if (isModule(t)) return exportsOfModule(t).forEach(e => (e.targets ?? []).forEach(follow));
    const file = t.node.getSourceFile().fileName;
    if (!file.startsWith(`${dir}/`)) sources.add(rel(file));
    t.refs.forEach(follow);
  };
  written.forEach(follow);

  const key = (t: Target) => (isModule(t) ? rel(t.fileName) : `${rel(t.node.getSourceFile().fileName)}:${t.node.pos}`);
  const reached = defaults.size === 0 ? [] : [...[...emits].map(key), ...files.filter(sf => emitting(sf)).map(key)];
  return {
    names: [...names].sort(),
    defaults: [...defaults].sort(),
    unread: [...unread.values()].sort((x, y) => x.localeCompare(y, "en", { numeric: true })),
    emitting: new Set(reached),
    sources,
  };
}

/** {@link decide}'s names, defaults and unread nodes. */
export function scaffoldEmitters(root: string): ScaffoldEmitters {
  const { names, defaults, unread } = decide(root);
  return { names, defaults, unread };
}

/** The names `<root>/lib/scaffold/` exports a workflow emitter under: {@link scaffoldEmitters}'s `names`. */
export function workflowEmitters(root: string): string[] {
  return scaffoldEmitters(root).names;
}

/**
 * The suites among `suites` (root-relative) whose references reach an emitter,
 * as the checker resolves them (#3029), replacing #2995's reading of a suite's
 * imports: a default bound under any name (`import x from`,
 * `import { default as x }`), read from a namespace (`lane.default`, or the
 * namespace destructured or rebound as a whole), or reached through a dynamic
 * `import()`. A namespace whose suite reads only another export is not routed
 * for it.
 */
function suitesReaching(rootIn: string, suites: string[], emitting: ReadonlySet<string>): string[] {
  if (suites.length === 0 || emitting.size === 0) return [];
  const root = compilerPath(rootIn);
  const program = programUnder(root, suites.map(s => `${root}/${s}`));
  const checker = program.getTypeChecker();
  const rel = (f: string) => f.slice(root.length + 1);
  const keyOf = (d: ts.Declaration) => (ts.isSourceFile(d) ? rel(d.fileName) : `${rel(d.getSourceFile().fileName)}:${topLevelOf(d).pos}`);
  return suites.filter(s => {
    const sf = program.getSourceFile(`${root}/${s}`);
    let found = false;
    if (sf !== undefined) {
      eachReference(checker, sf, sym => (found = sym !== undefined && (aliased(checker, sym).declarations ?? []).some(d => emitting.has(keyOf(d)))));
    }
    return found;
  });
}

/**
 * #1927 — the suites with an opinion about a generated workflow, read from
 * the tree rather than written down.
 *
 * The row this feeds was a hand list for three releases, and the comment on
 * it records three derivations tried and rejected. One of those was *which
 * suites mention the YAML anywhere* — 138 of 588, dismissed as routing
 * everything. This is that reading, narrowed to the workflows DIRECTORY and
 * measured again: **101 of 674.** The earlier number was right about its own
 * predicate and wrong as a reason to resolve paths structurally, which cost
 * three review rounds on PR #1930 to establish.
 *
 * It exists because the hand list was PROVED short: the review named
 * `test/managed-workflow-key-order.test.ts` and
 * `test/scaffold-on-trigger-authored.test.ts`, both reading the committed
 * workflows through `join(REPO, ".github", "workflows", f)`. Three widenings
 * of a path-literal search returned 63, 96 and 54 — disagreeing in both
 * directions, which is what says the instrument was the problem.
 *
 * `test/fixtures/` is NOT skipped, and nothing here guarantees it stays out.
 * The walk descends into it and the predicate decides, the same way
 * `testPopulationCensusSuites` does. Measured on this tree: three fixture
 * suites exist and none of them names the workflows directory, so the
 * population contains zero. A fixture that ever did name it would join —
 * which is a case somebody has to decide about rather than something a
 * hand-written skip hides.
 */
export function generatedWorkflowCensusSuites(root: string): string[] {
  return suitesFor(root, decide(root));
}

/** {@link generatedWorkflowCensusSuites} over a decision already taken. */
function suitesFor(root: string, decision: Decision): string[] {
  const dir = join(root, "test");
  if (!existsSync(dir)) return [];
  const names = new Set(decision.names);
  const out: string[] = [];
  // A suite whose text names no emitter may still reach a default one under a
  // name of its own; the checker reads those, and only when some default is
  // an emitter and the suite names a scaffold path. On this tree none is.
  const candidates: string[] = [];
  const walk = (abs: string, rel: string): void => {
    for (const e of readdirSync(abs, { withFileTypes: true })) {
      const childAbs = join(abs, e.name);
      const childRel = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        walk(childAbs, childRel);
        continue;
      }
      if (!/\.test\.tsx?$/.test(e.name)) continue;
      // Comments removed, literals kept. The directory is only ever named
      // inside a string, so the literal-blanked view `censusDirsRead` uses
      // would remove the very thing being looked for. Identifiers are read as
      // a set, not one regex of every name, which was eight times slower.
      const source = stripJsComments(readFileSync(childAbs, "utf-8"));
      if (WORKFLOWS_DIR.test(source) || (source.match(/[A-Za-z_$][\w$]*/g) ?? []).some(id => names.has(id))) out.push(`test/${childRel}`);
      else if (decision.defaults.length > 0 && source.includes("scaffold")) candidates.push(`test/${childRel}`);
    }
  };
  walk(dir, "");
  out.push(...suitesReaching(root, candidates, decision.emitting));
  return out.sort();
}

/**
 * The tree a derived row resolves against, and a place to spend ONE walk of
 * it per routing call.
 *
 * The walk reads every `*.test.ts` under `test/` and takes about 650ms, and
 * `derive` runs once per matching change — twenty changed workflow files
 * would pay for it twenty times. The first fix for that was a module-level
 * `Map` keyed by root, and the AI review on PR #1930 was right to refuse it:
 * a process-lifetime memo over LIVE filesystem state, in a function whose
 * entire premise is that membership is a property of the tree. A caller that
 * writes a test file and routes again in the same process would have been
 * handed the old answer with nothing saying so — under-routing reintroduced
 * silently, which is the defect this row exists to remove.
 *
 * So the memo lives exactly as long as one `censusTestsFor` call. Within a
 * call the tree cannot change underneath the answer; between calls there is
 * nothing to go stale. No bound to tune and no invalidation hook to forget.
 */
export interface CensusTree {
  /** Absolute path to the project being routed. */
  root: string;
  /** `generatedWorkflowCensusSuites(root)`, walked at most once per call. */
  generatedWorkflowSuites(): string[];
  /** The emitter decision over `root` (#3029), taken at most once per call and shared with the walk. */
  emitters(): EmitterReading;
}

/** A `CensusTree` whose walk is memoised for this object's lifetime only. */
export function censusTree(root: string): CensusTree {
  let decision: Decision | undefined;
  let walked: string[] | undefined;
  const decided = () => (decision ??= decide(root));
  return {
    root,
    generatedWorkflowSuites: () => (walked ??= suitesFor(root, decided())),
    emitters: decided,
  };
}

/** Resolve a repo-relative path against a project root. */
export const onDisk = (root: string) => (p: string) => existsSync(join(root, p));

const SELF_ROOT = join(import.meta.dir, "..");

/**
 * `exists` decides what a derived row resolves to. It defaults to THIS
 * repository, which is right for a reader asking about the tree it was
 * imported from and wrong for one routing a consumer project — pass
 * `onDisk(root)` whenever the root is not this one.
 */
export function censusTestsFor(
  changes: Change[],
  // #1927. A row whose membership is a property of the TREE needs the tree,
  // not just a per-path `exists`. The ROOT is the parameter and `exists` is
  // DERIVED from it, because the first cut took both and every caller passed
  // only the second — so a derived row silently walked this repository while
  // `exists` answered about the consumer's. Two parameters that must agree
  // are two parameters that will not; found by the AI review on PR #1930.
  root: string = SELF_ROOT,
  exists: (path: string) => boolean = onDisk(root),
  // One tree per call, so a derived row's walk is paid for once however many
  // changes fire it, and cannot outlive the call that asked for it. The
  // command passes its own, to print the decision's unread nodes from it.
  tree: CensusTree = censusTree(root),
): CensusRouting {
  const fired: CensusRouting["fired"] = [];
  for (const trigger of CENSUS_TRIGGERS) {
    const matched = changes.filter(c => trigger.fires(c, tree));
    // A derived row drops the changes whose derivation resolved to nothing,
    // so a row with no surviving change is ABSENT rather than present and
    // empty. The two read identically in the output and are different facts:
    // "no spec in this diff has a suite named after it" against "the row
    // fired and the suite it names is gone".
    const resolved = trigger.derive
      ? matched
          .map(c => ({ path: c.path, tests: trigger.derive!(c, exists, tree) }))
          .filter(r => r.tests.length > 0)
      : matched.map(c => ({ path: c.path, tests: trigger.tests }));
    if (resolved.length === 0) continue;
    fired.push({
      trigger,
      because: resolved.map(r => r.path),
      tests: [...new Set(resolved.flatMap(r => r.tests))],
    });
  }
  return { fired, tests: [...new Set(fired.flatMap(f => f.tests))] };
}

/**
 * Parse `git diff -U0` output into changes.
 *
 * Only the three things a trigger asks about are read: the path, whether the
 * file is new, and the `+`/`-` payloads. `+++`/`---` headers are skipped
 * before the payload test, because `--- a/x` starts with `-` and a header
 * mistaken for a removed line would make every diff of a spec look like an
 * untick.
 */
export function parseUnifiedDiff(text: string): Change[] {
  const changes: Change[] = [];
  let cur: Change | null = null;
  for (const line of text.split("\n")) {
    const header = /^diff --git a\/(.*) b\/(.*)$/.exec(line);
    if (header) {
      cur = { path: header[2], isNew: false, added: [], removed: [], hunks: [] };
      changes.push(cur);
      continue;
    }
    if (!cur) continue;
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (hunk) {
      cur.hunks.push({ start: Number(hunk[1]), lines: hunk[2] === undefined ? 1 : Number(hunk[2]) });
      continue;
    }
    if (line.startsWith("new file mode")) cur.isNew = true;
    else if (line.startsWith("+++") || line.startsWith("---")) continue;
    else if (line.startsWith("+")) cur.added.push(line.slice(1));
    else if (line.startsWith("-")) cur.removed.push(line.slice(1));
  }
  return changes;
}

function git(root: string, args: string[]): string {
  return execFileSync("git", ["-C", root, ...args], {
    encoding: "utf-8",
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

/**
 * Everything this checkout has done to `base`: committed, staged, unstaged,
 * and untracked.
 *
 * An untracked file has no diff, so it is read from disk as all-added. That
 * matters for the only row it can fire alone — a brand new test file that has
 * not been committed yet is still a new test file.
 */
export function changesFor(root: string, base?: string): Change[] {
  const ref = base ?? git(root, ["merge-base", "HEAD", "origin/main"]).trim();
  const byPath = new Map<string, Change>();
  const absorb = (c: Change) => {
    const prev = byPath.get(c.path);
    if (!prev) return void byPath.set(c.path, c);
    prev.isNew ||= c.isNew;
    prev.added.push(...c.added);
    prev.removed.push(...c.removed);
    prev.hunks.push(...c.hunks);
  };

  for (const d of [
    git(root, ["diff", "-U0", "--no-color", `${ref}...HEAD`]),
    git(root, ["diff", "-U0", "--no-color", "HEAD"]),
  ]) {
    for (const c of parseUnifiedDiff(d)) absorb(c);
  }

  for (const p of git(root, ["ls-files", "--others", "--exclude-standard"]).split("\n")) {
    const path = p.trim();
    if (!path) continue;
    let added: string[] = [];
    try {
      added = readFileSync(join(root, path), "utf-8").split("\n");
    } catch {
      // Unreadable or binary: the path still fires the path-only rows, which
      // is the direction that over-runs rather than under-runs.
    }
    // An untracked file has no diff, so every line of it is new: one hunk
    // covering the whole file. Dropping `hunks` here instead would make an
    // untracked file indistinguishable from a diff whose hunks were not read.
    absorb({
      path,
      isNew: true,
      added,
      removed: [],
      hunks: added.length > 0 ? [{ start: 1, lines: added.length }] : [],
    });
  }

  return [...byPath.values()];
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const flag = (n: string) => {
    const i = argv.indexOf(`--${n}`);
    return i >= 0 && i + 1 < argv.length ? argv[i + 1] : undefined;
  };
  const root = flag("root") ?? process.cwd();

  if (argv.includes("--all")) {
    for (const t of CENSUS_TRIGGERS) {
      const target = t.derivedTarget ?? t.tests.join(" ");
      console.log(`${t.id.padEnd(22)}${t.event}\n${" ".repeat(22)}${target}`);
    }
    process.exit(0);
  }

  let routing: CensusRouting;
  let changes: Change[];
  const tree = censusTree(root);
  try {
    changes = changesFor(root, flag("base"));
    routing = censusTestsFor(changes, root, onDisk(root), tree);
  } catch (e) {
    // Loud and non-zero. A router that cannot read the diff and prints an
    // empty line reads exactly like "nothing to run", which is the fail-open
    // shape `.claude/rules/checks-must-be-able-to-fail.md` is about.
    console.error(`census-routing: could not read the diff — ${(e as Error).message.split("\n")[0]}`);
    process.exit(2);
  }

  // #2995: a node the emitter decision could not read is said, whatever the
  // walk then routed, so a short population is never silent. The decision
  // reads every file lib/scaffold reaches (#3029), so any TypeScript change
  // outside test/ can leave one.
  if (changes.some(c => /\.tsx?$/.test(c.path) && !c.path.startsWith("test/"))) {
    for (const u of tree.emitters().unread) console.error(`census-routing: UNMEASURED — ${u}`);
  }

  if (routing.tests.length === 0) {
    console.error("census-routing: no census test is reachable from this change");
    process.exit(0);
  }
  // stderr, so the reasons reach the operator while stdout stays a command.
  for (const f of routing.fired) {
    console.error(`census-routing: ${f.trigger.event} — ${f.because.slice(0, 3).join(", ")}`);
  }
  // #4093: a line run as printed gets the local budget, not bun's 5,000 ms default.
  console.log(`bun test --timeout ${LOCAL_TIMEOUT_MS} ${routing.tests.join(" ")}`);
}
