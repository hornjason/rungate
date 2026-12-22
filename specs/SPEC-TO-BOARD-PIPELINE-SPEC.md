---
doc-type: spec
testable: true
compliance: strict
evidence: required
serves: 7
governs: THE ENGINE that turns a spec into board state — not the specs it ships. Payload: CODE-REVIEW-CONVERGENCE-SPEC.md
created: 2026-10-29
status: active
board:
  scope: active
  prefix: Engine
updated: 2026-11-17
---

# The spec-to-board pipeline

## Why this spec exists

**The machinery that exists so every issue names a criterion was governed by
no criterion.** Measured 2026-10-29 on `f1f9b1ba`: a grep across `specs/` for
`ADR-003`, `plan-spec`, `plan-deps`, `plan-issues`, `board-mirror` and
`criterion-inventory` returned nothing, and `ADR-003-spec-to-tracker-mapping.md`
— which defines the whole pipeline — states zero criteria.

That is circular in a way that stops the work. An issue filed to improve the
pipeline has nothing to name, so it lands in the same unaligned pile the
pipeline exists to drain; and the pipeline's own gaps are invisible to
`criterion-inventory`, which is the instrument that would otherwise find them.
An ADR records a decision. It is not a source of truth a tool can read, and
`.claude/rules/config-access.md` already says what happens to a rule nothing
executes.

## What must become true

Open the project board and you can see, without opening a single issue, what
to work on and in what order: every issue, its milestone, and **which spec
criteria it serves**. The backlog can then be driven to zero by a reproducible
process rather than by whoever is holding the most context.

Nine steps, each a command. The pattern is the same at every one:

> **a human-authored artefact in git → a deterministic transform → live state.**

Judgement never lives inside a tool. A tool that decided how many issues a
criterion deserves would be a tool nobody could review, and the artefact is
the record of why the shape is what it is.

## What this spec does NOT govern

**There are two boundaries and this is the first of them.** This section names
the *sibling specs* that own neighbouring subjects. The engine/payload
boundary — why no spec shipped *through* the pipeline is governed here — is a
second list, under *What this does not govern* in the Success Criteria. A
reader looking for the full scope boundary needs both.

- **What a good criterion says.** `specs/SPEC-AUTHORING-SPEC.md` owns that.
- **Whether a review finding is real.** `specs/CODE-REVIEW-CONVERGENCE-SPEC.md`
  owns the arbiter, the jury and the noise buckets.
- **The filing cap.** `docs/adr/ADR-007-filing-cap-plan-route.md` owns it. This
  spec only requires that a pipeline step which creates issues is reachable
  under it.

## Success Criteria

### The transform refuses rather than skips

A step that silently drops a row it cannot read produces a shorter list, and a
shorter list is exactly what a plan with less work in it produces. Those are
different facts and only one is actionable — *Silent Default Substitution*,
`.claude/rules/config-access.md`.

- [x] SC-2600: lib/spec-placement.ts contains [NON_PHASE_PLACEMENTS, placementReading] — a placement value outside the closed set is a refusal naming the row, never a row quietly skipped, and an absent table reports UNMEASURED rather than an empty reading that looks like a spec in perfect order
      needs: test
      proved-by: test/plan-spec.test.ts — 40 pass, 0 fail, 2026-11-02; claims the id in a declaring position
      fingerprint: 8758d3ec
      placement: Phase 0
- [x] SC-2601: lib/issue-decomposition.ts contains [DecompositionReading, unmeasuredReasons] — one unreadable row makes the WHOLE reading UNMEASURED, because a plan that is partly unreadable is not a plan that is partly done and creating issues is not an operation to perform from half a table
      needs: test
      proved-by: test/issue-decomposition.test.ts "one bad row makes the WHOLE reading unmeasured, not a partial plan" — 63 pass, 0 fail, 2026-11-02
      fingerprint: 4b5ba37f
      placement: Phase 0
- [x] SC-2602: test/issue-decomposition.test.ts contains [a bad row skipped instead of rejected] — the refusals are proved able to fail by a mutant that converts every rejection into a skip, and the membership is DECLARED rather than counted. This line used to predict seven, "the six refusal cases plus the whole-reading case"; measured 2026-11-06 the mutant reddens eleven, because the prediction counted `reject(` CALL SITES and what a mutant can redden is CASES — the cells check is one site with two cases, and two further cases assert a refusal through a site they share
      needs: test
      proved-by: test/issue-decomposition.test.ts "SC-2602: the skip mutant reddens exactly the declared cases" — 66 pass, 0 fail, 2026-11-06; the mutant it builds reddens the eleven DECLARED names and no others, and a 1 ms spawn budget reddens the case itself, so a killed run cannot read as a measurement (PR #1831)
      fingerprint: 5a5a9880
      placement: Phase 0

### One criterion becomes the right number of issues

- [x] SC-2603: lib/issue-decomposition.ts contains [parseDecompositionPlan, planDecomposition] — the plan file decides how many issues a criterion deserves and the tool only reads it, so the judgement sits in a reviewed diff rather than in a heuristic nobody can argue with
      needs: test
      proved-by: test/issue-decomposition.test.ts — 63 pass, 0 fail, 2026-11-02; drives the real parseDecompositionPlan
      fingerprint: 6d84ee95
      placement: Phase 1
- [x] SC-2604: lib/issue-decomposition.ts contains [MAX_FILES, MIN_OUTCOME] — AGENTS.md rules 2 and 3 are enforced when the plan is READ, not found at review time, because the point of a plan file is that the shape is settled before anything is created
      needs: test
      proved-by: test/issue-decomposition.test.ts — 63 pass, 0 fail, 2026-11-02; MAX_FILES and MIN_OUTCOME refuse at READ time
      fingerprint: dafa8e35
      placement: Phase 1
- [x] SC-2605: test/issue-decomposition.test.ts contains [RE-RUN: an open issue with the same title is not created again] — the title is the identity and the match is exact, so a plan whose first run died halfway does not duplicate on the second; the exact-match control is a separate case because a substring match would silently skip a row whose title merely contains another
      needs: test
      proved-by: test/issue-decomposition.test.ts "RE-RUN: an open issue with the same title is not created again" — 63 pass, 0 fail, 2026-11-02
      fingerprint: 131d537c
      placement: Phase 1

### Ordering is data, not prose

- [x] SC-2606: lib/spec-deps.ts contains [declaredDependencies] — plan-deps writes a `blocked by` link only for a dependency planning declared: a `Blocked by` or `Blocks` cell in an accepted ADR's Decomposition table. It adds any that are missing, never writes phase order, and never removes a link it did not write. Phase order is how Ready sorts (Jason, 2026-11-18, ADR-021; reworded from the phase-order rule of #1647, which wrote 182 links on Convergence)
      needs: test
      proved-by: test/plan-deps.test.ts "SC-2606: declaredDependencies is where a dependency comes from" and the other `-t "SC-2606"` cases there and in test/board-snapshot.test.ts — 83 + 120 pass, 0 fail, 2026-11-18, on the PR that closes #2432. Seventeen mutants, each observed red: reversing a `Blocked by` cell reddens 20 cases; resolving a closed `#n`, resolving a shared title, and dropping the self-link guard redden 1 each; dropping the family narrowing reddens 5; reading proposed ADRs reddens 1; board-snapshot passing no declared edges reddens 2. Review round 1 added the unparseable-plan rule (`unreadPlansThatMatter`): ten more mutants of it and its two callers, each red
      fingerprint: f454ee31
      placement: Phase 2
- [x] SC-2607: test/issue-decomposition.test.ts contains [an edge to a row created in the same run is wired, not dropped] — creation and wiring are two passes, because a row blocked by another row in the same plan has no number until that row exists and a one-pass implementation loses every forward reference silently
      needs: test
      proved-by: test/issue-decomposition.test.ts "an edge to a row created in the same run is wired, not dropped" — 63 pass, 0 fail, 2026-11-02
      fingerprint: 731faa1d
      placement: Phase 2

### Every criterion is traceable, in both directions

- [x] SC-2608: lib/issue-repair.ts contains [CRITERIA_HEADING] — a created issue and a repaired one name their criterion under ONE heading, or an inventory reading sees half the population and reports the other half as uncovered
      needs: test
      proved-by: test/plan-issues.test.ts — 33 pass, 0 fail, 2026-11-02; CRITERIA_HEADING is the one heading both paths write
      fingerprint: cad5567a
      placement: Phase 3
- [x] SC-2609: lib/board-mirror.ts contains [NAMES_NONE] — "this issue serves no criterion" is spelled, never left as an empty cell: a blank reads as *not yet filled in*, *the tool could not tell* and *deliberately none* at once, and 28 cells on the live board were blank for this reason on 2026-10-29
      needs: test
      proved-by: test/board-mirror.test.ts "SC-2609: no criteria is SPELLED, and a cell nobody wrote stays blank" — 64 pass, 0 fail, 2026-11-06; the constant was `""` and a shipped case asserted it, so this criterion and the suite disagreed (#1716). Two mutants: blanking the constant reddens 2 cases, predicted and observed the same 2; making `mirrorText` return it for every input reddens 5, predicted and observed the same 5. Two assertions are anchored on the empty-string LITERAL, because `toBe(NAMES_NONE)` moves with any mutation of it
      fingerprint: 1fb41933
      placement: Phase 3
- [x] SC-2610: lib/board-mirror.ts contains [specCriteriaIn] — the mirror reads every spec in `specs/`, not one named on the command line, because a board built from one spec reports every criterion of the other 25 as having no issue
      needs: test
      proved-by: test/board-mirror.test.ts "SC-2610: every spec contributes, not the one on the command line" — 64 pass, 0 fail, 2026-11-06; the token was [every spec] and it matched a header comment, so the criterion named nothing a mutation could move. `specCriteriaIn` is the sweep the default path calls, and `mirrorText` returning a constant for every input reddens one of this describe's cases (#1716)
      fingerprint: 22031b21
      placement: Phase 3

### The gaps the board has to make visible

These are unticked because they are not true yet. They are here so that
`criterion-inventory` can see them and so an issue filed against them has
something to name — which is the whole argument of this spec.

- [x] SC-2611: lib/spec-placement.ts contains [placementCoverage] — a spec with no Phase placement table is REPORTED as unplanned rather than contributing nothing; 1 of 26 specs had one on 2026-10-29, and the other 25 were indistinguishable from specs with no work left
      needs: test
      proved-by: test/plan-spec.test.ts "SC-2611: a spec with no placement table is UNPLANNED, not absent" — 49 pass, 0 fail, 2026-11-06; `placementReading` answered this for ONE spec and both callers are handed a spec on the command line, so `placementCoverage` plus `plan-spec --coverage` is the whole-tree reading that did not exist. Live on this repository: 34 specs, 2 PLANNED, 22 UNPLANNED, 10 NO_CRITERIA — and NO_CRITERIA is separate from UNPLANNED deliberately, because folding them reproduces the defect one level up. Three mutants: folding the two states reddens 1 case and an unreadable spec read as MEASURED reddens 1, both predicted exactly; blanking `unplanned` was predicted at 3 and observed 2, and the missing third was a real second decider in the printer, fixed in the same PR (#1681)
      fingerprint: 60a8ba6c
      placement: Phase 4
- [x] SC-2612: lib/finding-promotion.ts contains [promote] — a review finding that names real work becomes a criterion in a spec, so the backlog stops accumulating issues that serve none; 22 open issues carried no criterion on 2026-10-29 and 20 of them were labelled follow-up or external-audit
      needs: test
      proved-by: test/finding-promotion.test.ts — 26 pass, 0 fail, 2026-11-07. `promote` does NOT judge whether a finding is real work: that judgement is the caller's input, because `lib/criterion-issue-census.ts` already refused to make the sibling judgement a column and a second refusal here would rebuild the tick-is-proof defect inside the instrument built to measure it. "Does this issue already serve a criterion" is `criteriaNamedBy` from `lib/board-mirror.ts`, imported rather than reimplemented, and AC-3 asserts the reimplementation spellings are absent — two deciders over one question are behaviourally one decider with a dead half (`.claude/rules/checks-must-be-able-to-fail.md`). What was broken: `promotionViolations` short-circuited to `return []`, predicted 4 of 4 refusing inputs would promote, observed 4, and the forged one came back carrying `- [x] SC-9999` — membership, not just the count. The first mutant died on module resolution (`Cannot find module './board-mirror'`) and read as a refusal — green while witnessing nothing — so the copy rewrites its relative imports and asserts the rewrite fired. Three defects found by the security review of the first commit and fixed before the PR opened: `outcome`/`symbol`/`module` were interpolated into markdown with no single-line guard, so a newline appended a ticked criterion nobody wrote to the file that records what is proved (MALFORMED_STATEMENT); `ALREADY_SERVES` read only the TARGET spec's ids, so an issue serving spec A promoted into spec B unopposed, producing the exact two-criteria outcome the refusal prevents (now the whole-tree `specCriteriaIn` sweep, with an UNMEASURED sweep refusing rather than reading as "none found"); and the lib honoured an absolute `--spec` while the CLI did `join(ROOT, spec)`, so the file validated and the file written were different files (one exported `specPath`, contained to `specs/`). The AI review of `4d48c7a3` then found a fourth, and it was worse than reported: `specCriteriaIn` answers UNMEASURED with `specs: []`, so the UNMEASURED branch added for the second defect above was unreachable AND this suite's own SPEC_STATES_NO_CRITERIA case was passing through it — a criterion green for the wrong reason. Probed directly before changing anything (`reading UNMEASURED, specs 0, ids 0`), and UNMEASURED is now its own refusal, taken first and returning; the two states are separated by a case where another spec states criteria so the sweep is MEASURED and the target still contributes none. Round 4 found the same shape twice more and is the reason the guards are now POPULATIONS rather than lists: `outcome` and `symbol` each had an empty-guard and `module` did not, and two of three reads of the target spec were wrapped while the CLI's was bare — in both cases the instances a reviewer named were repaired and their siblings left, which no behavioural case can see because each case only knows the member it was written for. `STATEMENT_FIELDS` is now the one list the guards and the test cases are both derived from, and a single assertion requires every `readFileSync` across both files to sit inside a `try` with a count of 3 as its vacuity guard. That detector was run against `50a75080` and reports `guarded: 0, bare: 1` — it would have caught the defect review found, which is the evidence it is a check rather than a line in a report. Round 5 found a FIFTH instance of the same class and proved the round-4 sweep too narrow: it covered the library's interpolated fields and stopped at the CLI's flags, so `--issue` had no named refusal while `outcome`, `symbol` and `module` all did — `Number("abc")` became `"NaN"` and surfaced as a tracker error about issue #NaN, and `getFlag` handed back the NEXT FLAG as a value, so `--issue --spec x` ran on a value nobody passed. The CLI's required-flag set is now read out of the script's own `required(...)` calls and swept the same way, with the derived list asserted against the five names so a regex matching nothing cannot make the cases vacuous. The first version of that sweep corrupted one flag and omitted the rest, so `--issue is required` answered four of five cases — a contrast is only a control if ONE variable differs, and every other flag is now supplied validly. Round 7 found the subtlest member of the class: `ALREADY_SERVES` read `sweep.ids`, which keeps only criteria stated by exactly ONE spec because the board's cell has to attribute an issue to a single one — a set built to answer "which criterion" reused to answer "any criterion", so an issue naming a collided id such as `SC-A1`, stated by three specs here, promoted unopposed. `allIds` is now the union of `ids` and `collisions`. Controlled by reverting only `lib/finding-promotion.ts` to the prior commit and running the new case against it: 0 pass / 1 fail against the old reading, 1 pass / 0 fail against the new, and the fixture carries a third unambiguous spec because with only the two twins every id collides and the sweep is UNMEASURED, which would have passed the case on the wrong refusal
      fingerprint: 7eb5e184
      placement: Phase 5
- [x] SC-2613: lib/github.ts contains [filingGate] — `createIssue` is adjudicated by the filing cap, so a tool that creates issues is metered the way a `gh issue create` in a Bash command already is
      needs: test
      proved-by: test/github-create-gated.test.ts + test/github-op.test.ts — 44 pass, 0 fail, 2026-11-07. Shipped as #1873 (merge `849ad16c`), and that merge left this criterion UNTICKED while closing #1677, which turned `main` red: B2 of the stage ladder reads "every engine criterion names an open issue, or is recorded as already true", and a criterion whose only issue has just closed is neither. The snapshot named it — `{"id":"SC-2613","satisfiedByIssue":null,"recordedTrue":false}`, 25 of 26. `filingGate` did not exist at that point either: #1873 built the mechanism as an anonymous try/catch inside `createIssue`, so the criterion named a symbol the tree did not contain and ticking it would have been false. It is now the named binding that turns a gate's answer into a decision — a decision returned unchanged, anything else refusing, a throw refusing with its message — because the thing that adjudicates a filing has to be something a mutation can move rather than a position in a function. What was broken: the guard `if (!decision.allowed)` replaced by `if (false)` in a copy of `lib/github.ts`, against a control copy differing only in the stubbed `@octokit/rest` import; control refused and filed 0, mutant filed 1
      fingerprint: 4dc58cc5
      placement: Phase 5
- [x] SC-2614: lib/finding-arbiter.ts contains [STALE_CITATION] — a finding whose quoted source does not appear in the tree the review ran on is reported STALE rather than adjudicated as live, because a finding and its own staleness are indistinguishable to the person answering it; on PR #1672 round 4, two findings from ONE run at ONE head SHA disagreed about whether the milestone read was paginated, the one that said it was not quoted source the reviewed commit had deleted, and the sibling that said it was cited a file containing zero matches for either fetcher
      needs: test
      proved-by: test/finding-arbiter.test.ts — 108 pass, 0 fail, 2026-11-02; STALE_CITATION is reported, not adjudicated live
      fingerprint: cfefc7fa
      placement: Phase 5

### The board's own state is a reading, not an impression

Every criterion above names a symbol in `lib/`, and a symbol being present is
not the same as the board being right. Measured 2026-10-30: **15 of 15** of
them are that form, and SC-2609 is satisfiable — `NAMES_NONE` exists — while
being false, because its value is `""`. The criteria below state the OUTCOME,
so the thing this spec exists for is checkable rather than inferred from
fifteen symbols. ADR-009 records the decision and the baselines.

**None of them carries the `(behavioral)` marker, and that is deliberate.**
They were written with it and `test/behavioral-cache.test.ts` AC-8 went red:
in this repository `(behavioral)` means *verified through the behavioural
eval system and mapped in `config/behavioral-sc-map.json`*, and the unmapped
population is banded at 10-20 precisely to stop behavioural criteria
accumulating with nothing able to verify them. Adding ten unmapped ones took
it to 29. "States a behaviour" and "is eval-verified" are different
properties and the marker already owns the second. Do not re-add it to buy
the first; SC-2622 is what forbids symbol-satisfaction here.

- [x] SC-2615: every criterion in every opted-in spec (a `board:` block with `scope: active`, SC-2776) resolves to exactly one phase; a spec held back says so in its own frontmatter and is banked by path (SC-2734)
<!-- REVIEW: unmatched (no registry pattern was close enough) -->
      needs: test
      proved-by: test/board-conformance.test.ts, `-t "spec-placement names the UNPLANNED spec"` (1 pass) and the `SC-2734` describe (11 pass), and test/board-snapshot.test.ts, the `repository-wide populations (SC-2615, SC-2616)` describe (4 pass) — 0 fail, 2026-11-12, on the PR that closes #1717. Live: `board-conformance` reads `spec-placement` MET 95 of 95. Wording narrowed to the in-scope population by Jason on 2026-11-12, as ADR-013 decision 1 required of row 1 and row 1's PR (#2013) did not do. Reworded to the opted-in population by Jason on 2026-11-17 (ADR-018 Decision 8) and re-run on the PR that closes #2301: the same three (1, 11 and 6 pass), the `SC-2776` describe (11 pass), 0 fail; live `spec-placement` MET 120 of 120 over the two opted-in specs.
      fingerprint: 025c3007
      placement: Phase 6
- [x] SC-2616: an open issue naming no criterion is reported as a refusal naming the issue, never counted as covered, and a blank cell is distinguishable from a deliberate "serves none" — 25 of 71 open issues named nothing on 2026-10-30 and the two states rendered identically
<!-- REVIEW: unmatched (no registry pattern was close enough) -->
      needs: test
      proved-by: test/board-conformance.test.ts, `-t "criteria-named names the ISSUE"` (1 pass), and test/board-snapshot.test.ts, the `repository-wide populations (SC-2615, SC-2616)` describe (4 pass) — 0 fail, 2026-11-12, on the PR that closes #1717. Live: `criteria-named` names each of its 41 offenders by number and does not count a declared `serves no criterion`. The 41 are repair work (#1954, stage item E2), not this criterion.
      fingerprint: 009abcd4
      placement: Phase 6
- [x] SC-2617: every issue whose work depends on another carries a `blocked by` edge on the tracker, so *what is next* is computed from the graph — 0 of 71 open issues carried one on 2026-10-30, which makes every ordering claim prose
<!-- REVIEW: unmatched (no registry pattern was close enough) -->
      needs: measurement
      proved-by: the `dependency-edges` reading (board-conformance, item E3) reads MET 182 of 182 on the live tracker, 2026-11-13, after #2024 made the plan family-aware and `plan-deps --milestone-prefix Convergence --write` added the 11 missing edges. Its tests: test/plan-deps.test.ts, `-t "#2024"` (7 pass); test/board-snapshot.test.ts, the repository-wide populations describe (4 pass); test/board-conformance.test.ts, `-t dependency-edges` (1 pass). 0 fail. Ticked by `sync-sc-status --only SC-2617` (#2056).
      fingerprint: f2eb63de
      placement: Phase 6

### Alignment before code, and a board that moves by itself

ADR-013 records the decisions; its Decomposition table files one issue per
criterion below. Measured 2026-11-11: Ready topped up from 49 candidates of
which 46 carried only a label, no workflow placed a plan on the board, and 14
of the last 40 merged PRs closed no issue.

- [x] SC-2734: `spec-placement` measures only the opted-in specs (SC-2776) — a spec held back declares `scope: deferred` (or the legacy `board-scope: deferred`) in its own frontmatter, and the deferred specs are banked by path with their criteria counts in a ratchet that refuses both a rise and a fall, so the reading cannot go green on a population shrunk by swapping members
<!-- REVIEW: unmatched (no registry pattern was close enough) -->
      needs: test
      proved-by: test/board-conformance.test.ts, the `SC-2734` describe (`-t SC-2734`) — 11 pass, 0 fail, 2026-11-12, on the PR that closes #1995. A spec is held back by `board-scope: deferred` in its frontmatter (a body line does not count); `.claude/spec-deferral-ratchet.json` banks the 22 deferred specs by path and criteria count; a swap, a rise, a fall, a moved count, a path banked twice, or no bank read each turns `spec-placement` UNMEASURED; the live tree equals its bank and leaves exactly the engine and payload specs in scope. Reworded by Jason on 2026-11-17 (ADR-018 Decision 8) and re-run on the PR that closes #2301: the `SC-2734` describe 11 pass, 0 fail, with `scope: deferred` read the same as the legacy line (test/board-families.test.ts, `-t SC-2776`, 15 pass).
      fingerprint: 05090b11
      placement: Phase 6
- [x] SC-2735: the expedite label and the filing-override label are read from project config, and no label that decides Ready or filing is a constant in library code
<!-- REVIEW: unmatched (no registry pattern was close enough) -->
      needs: test
      proved-by: test/board-ready-rule.test.ts and test/issue-filing-gate.test.ts, the two `SC-2735` describes — 8 pass, 0 fail, 2026-11-11, on the PR that closes #1996. Restoring either hardcoded label string turns 4 of the 8 red; the library-wide scan finds no quoted spelling of either configured label in lib, scripts, hooks or bin.
      fingerprint: 4c72c53e
      placement: Phase 6
- [x] SC-2736: AGENTS.md rule 9 states the four-step process — agree and file the same turn, an ADR for work bigger than one issue, the plan placed on merge, each PR closing its issue — and names the exempt work with the rule that decides it
<!-- REVIEW: unmatched (no registry pattern was close enough) -->
      needs: test
      proved-by: test/rule-provenance.test.ts, the `SC-2736` describe — 12 pass, 0 fail, 2026-11-12, on the PR that closes #1997. Each step's anchor, the exempt work and the diff-not-branch decider are read between rule 9's number and rule 10's, so a phrase moved out of the rule reads as missing; no rule 11 exists, and the exempt files are stated DA-owned. Removing `Fixes #N`, the decider, or two of the four exempt kinds each turns one case red.
      fingerprint: 597a725e
      placement: Phase 6
- [x] SC-2737: a pull request that closes no issue, or whose issue names neither a criterion nor "serves no criterion", is refused when `RUNGATE_REQUIRE_CLOSING_REF` is `true`; only a PR whose changed files are all session-record files (`project-state.json`, `PROJECT-STATE.md`, `SUCCESS.md`) owes none, decided from the diff and never from the branch name; the check re-runs when the description is edited, and its refusal prints the one command that re-runs it
<!-- REVIEW: unmatched (no registry pattern was close enough) -->
      needs: test
      proved-by: test/audit-closing-references.test.ts — 29 pass, 0 fail, 2026-11-11, merged in #2003 (closing #1998). Live: `RUNGATE_REQUIRE_CLOSING_REF` is `true` and `closing-references` is a required check on main, so the refusal is enforced rather than annotated.
      fingerprint: 80507bcd
      placement: Phase 6
- [x] SC-2738: merging an ADR whose status changes to accepted places its plan on the board with no command typed by hand — milestones, issues, blocked-by edges, board fields and a Ready top-up — and the filing refuses both a duplicate of a closed issue and a criterion id that exists in no spec
<!-- REVIEW: unmatched (no registry pattern was close enough) -->
      needs: test
      proved-by: test/adr-accepted-workflow.test.ts (16 pass) and the `SC-2738` describe in test/issue-decomposition.test.ts (7 pass), 0 fail, 2026-11-12, on the PR that closes #1999. `.github/workflows/adr-accepted.yml` is parsed: it fires on a push to main touching docs/adr, runs plan-spec, plan-issues --decompose, plan-deps, board-mirror and board-ready --top-up in that order, each gated on the acceptance read, with the board token in the two board steps only. `plan-issues --accepted-since` lists exactly the ADR a real git history accepted and refuses a commit the clone lacks; `--decompose` files nothing for a title closed as completed by a trusted author, and refuses an id no spec states. Ten mutants, each caught. The first live run is the first ADR accepted after merge.
      fingerprint: ed91b4aa
      placement: Phase 6
- [x] SC-2739: an ADR written from the repository's ADR template carries a Decomposition table that `plan-issues --decompose` reads with no refusal
<!-- REVIEW: unmatched (no registry pattern was close enough) -->
      needs: test
      proved-by: test/adr-template.test.ts, the `SC-2739` describe — 6 pass, 0 fail, 2026-11-11, on the PR that closes #2000. `docs/adr/TEMPLATE.md` filled the way an author fills it parses MEASURED through `parseDecompositionPlan`; unfilled it is refused. Renaming the Outcome header, adding a column, dropping the file limit or pre-filling the criterion each turns 1 to 4 of the cases red; `plannedTitles` reads the real template and yields no title.
      fingerprint: 43e595ed
      placement: Phase 6
- [x] SC-2740: one command shows a proposal as a dry run — the real planning tools without `--write`, what reaches Ready, the gaps found — and writes its visual next to the document
<!-- REVIEW: unmatched (no registry pattern was close enough) -->
      needs: test
      proved-by: test/dry-run-command.test.ts, the `SC-2740` describe — 13 pass, 0 fail, 2026-11-12, on the PR that closes #2001. `.claude/commands/dry-run.md` is read from the repository: it names the three planning tools and work-status, What reaches Ready, Gaps found, Needs you and the `-flow.html` visual opened on macOS or Linux, forbids `--write`, and no command line in it passes one. Dropping `Gaps found`, or adding `--write` to the plan-deps line, each turns one case red.
      fingerprint: 39d73cf9
      placement: Phase 6
- [x] SC-2741: Ready holds work from every placed phase that nothing open blocks, up to its depth cap, plus `work-this-next`, which always ranks first. The rest rank by their milestone's due date, earliest first and undated last, then engine before payload, then lowest phase, then how many open issues each unblocks, then number. A phase never holds back an issue nothing blocks, and adding or removing a milestone, changing a milestone's due date, or adding a label triggers the refill (Jason, 2026-11-18, ADR-021; reworded from the one-milestone rule of 2026-11-12, #1752)
<!-- REVIEW: unmatched (no registry pattern was close enough) -->
      needs: test
      proved-by: test/board-ready-rule.test.ts, the `SC-2741` describe — 5 pass, 0 fail, 2026-11-19, on the PR that closes #2434: the earliest-due milestone ranks ahead of family and phase, undated ranks last, more issues unblocked ranks first within one milestone and an unread count after a read one, and `work-this-next` still ranks first; and the `#2037 / #2430` describe — 13 pass — every placed phase is eligible and nothing open blocking is the only hold. test/board-ready-fanout.test.ts, the four `SC-2741` cases — 4 pass — hold the due date and unblock count from both candidate queries to the ranked rows, the `milestone: [created, edited, deleted]` trigger, and the fill body executed against a stub CLI with each milestone action topping up with `--write` and no closed issue, while an unprefixed action refuses; each is red against main's script and workflow. test/work-status.test.ts, the three `SC-2741` cases — 3 pass — the report lists only what Ready would pull, and `rankableFromRestIssue` run on #2434's entry as the REST issue list returned it on 2026-11-19 reads the open unblock count (3, not the lifetime 4) and the due date, and ranks it above an issue that unblocks nothing; a mutant reading `total_blocking`, and one reading no count, each turn two cases red.
      fingerprint: bdce054a
      placement: Phase 6
- [x] SC-2786: `board-ready` never puts an issue in Ready that names a file an in-progress issue names, an open pull request changes, or an issue it picked earlier in the same fill names; the skipped issue stays first in line for the next fill (Jason, 2026-11-18, ADR-021)
<!-- REVIEW: unmatched (no registry pattern was close enough) -->
      needs: test
      proved-by: test/board-ready-rule.test.ts, the `SC-2786` describe — 8 pass, 0 fail, 2026-11-18, on the PR that closes #2431: an issue naming a file an in-progress issue, an open pull request or an earlier pick of the same fill names is passed over, keeps its rank and is picked first once the file is free; a mutant whose `fileCollision` answers nothing picks both. test/board-ready-fanout.test.ts, the four `SC-2786` cases — 4 pass, 0 fail — run scripts/board-ready.ts against the loopback GitHub and observe one write where two cards share a file, none where a pull request or a claimed issue holds it, and two in the control.
      fingerprint: 29ba452b
      placement: Phase 6

### The process reaches consumers through scaffold

ADR-014 records the decisions; its Decomposition table files one issue per
criterion below. Measured 2026-11-12 at `812f7e04`: the scaffold owns four
workflows and none of ADR-013's four, two of the scripts they run ship in
neither `files[]` nor the CLI, and nothing prints the steps only a person can
take.

- [x] SC-2742: every script a process workflow runs ships in `package.json` `files[]` and runs as a `rungate` CLI command, so a consumer's workflow calls the CLI and never `bun scripts/…`
<!-- REVIEW: unmatched (no registry pattern was close enough) -->
      needs: test
      proved-by: test/package-closure.test.ts "SC-2742: none runs bun scripts/, and every command it calls is registered" and "SC-2742: each of the four is the generated copy", 2026-11-14; a planted `bun scripts/` run line and an unregistered command each turn it red
      fingerprint: 46932693
      placement: Phase 7
- [x] SC-2743: `rungate scaffold` emits `.github/workflows/closing-references.yml` as an owned, regenerated workflow, and this repository's copy is the generated one
<!-- REVIEW: unmatched (no registry pattern was close enough) -->
      needs: test
      proved-by: test/closing-references-workflow.test.ts, the `SC-2743` describe, 0 fail; 2026-11-14, on the PR for #2045. The scaffold emits the workflow from `buildClosingReferencesWorkflow`, calling `bunx rungate@<pinned> audit-closing-references` on pull requests and the merge queue, recovering the pull request number from the queue ref and refusing UNMEASURED when none can be named, and this repository's copy is byte-identical to the scaffold's output.
      fingerprint: 39ec8d7d
      placement: Phase 7
- [x] SC-2744: `rungate scaffold` emits `.github/workflows/adr-accepted.yml` as an owned, regenerated workflow, and this repository's copy is the generated one
<!-- REVIEW: unmatched (no registry pattern was close enough) -->
      needs: test
      proved-by: test/adr-accepted-workflow.test.ts, the `SC-2744` describe, 0 fail; 2026-11-14, on the PR for #2046. The scaffold emits the workflow from `buildAdrAcceptedWorkflow` with the engine spec and milestone prefix read from config at scaffold time, calls `bunx rungate@<pinned>` for every step, refuses UNMEASURED naming any input it could not read, and this repository's copy is byte-identical to the scaffold's output.
      fingerprint: 8ed52968
      placement: Phase 7
- [x] SC-2745: `rungate scaffold` emits `board-ready.yml` and `board-intake.yml` as owned workflows that read the board's identity from project config, and no generated workflow contains a literal project id or URL
<!-- REVIEW: unmatched (no registry pattern was close enough) -->
      needs: test
      proved-by: test/board-intake.test.ts "SC-2745: no generated workflow contains a project id or a project URL" and "SC-2745: both board workflows are owned by the scaffold, and generated", 2026-11-14; a planted PVT_ id in a generated workflow turns it red
      fingerprint: 2f202756
      placement: Phase 7
- [x] SC-2746: `rungate scaffold` installs `.claude/commands/dry-run.md` and `docs/adr/TEMPLATE.md` as owned files
<!-- REVIEW: unmatched (no registry pattern was close enough) -->
      needs: test
      proved-by: test/dry-run-command.test.ts, the `SC-2746` describe, 0 fail; 2026-11-14, on the PR for #2048. A consumer's scaffold writes both from `templates/process/`: the command calls `bunx rungate`, passes no `--write` and carries a provenance marker, so a hand edit is preserved and reported; the template is regenerated with no marker, because every ADR is copied from it. This repository's copies equal the rendered output, a directory where the command belongs is refused by name, and an installation missing a source refuses by name.
      fingerprint: 52f809d3
      placement: Phase 7
- [x] SC-2747: `rungate scaffold` installs the four-step process as an owned rules file, generated from the same single source that this repository's own rule 9 is checked against, so the consumer's copy and ours cannot drift
<!-- REVIEW: unmatched (no registry pattern was close enough) -->
      needs: test
      proved-by: test/process-rules.test.ts — 7 pass, 0 fail; 2026-11-14, on the PR for #2049. `generateScopedRules` emits `.claude/rules/alignment-process.md` from `PROCESS_STEPS` in `lib/scaffold/process-rules.ts`, loaded at launch for a consumer; this repository's copy is byte-equal to the generator's output; and `ruleNineViolations` checks AGENTS.md's rule 9 against the same source, failing on a lost mechanism, a phrase under the wrong step, a dropped exemption, and an absent rule 9.
      fingerprint: 2782ff20
      placement: Phase 7
- [x] SC-2748: `rungate scaffold` writes `board.expediteLabel` and `board.filingOverrideLabel` when the config lacks them, or names each one that stays unset
<!-- REVIEW: unmatched (no registry pattern was close enough) -->
      needs: test
      proved-by: test/scaffold-label-keys.test.ts — 10 pass, 0 fail (the `SC-2748` describe and the `#2050 review` describe); 2026-11-14, on the PR for #2050. Scaffold writes `board.expediteLabel` from `templates/board-defaults.json` on the new-config, existing-config and monolith-split paths, and names it UNSET on the monolith path and when the template is missing. It never writes `board.filingOverrideLabel` and names it UNSET with the line that sets it — Jason's call of 2026-11-14, because a defaulted waiver name would hand every consumer's agents the escape hatch from the FindingArbiter.
      fingerprint: 8339d73e
      placement: Phase 7
- [x] SC-2749: `rungate scaffold` ends by printing each human step still owed as one command — the project token secret, `RUNGATE_REQUIRE_CLOSING_REF`, and every process check that runs but is not required on the default branch — and prints `UNMEASURED` for any it could not read, never "done"
<!-- REVIEW: unmatched (no registry pattern was close enough) -->
      needs: test
      proved-by: test/human-steps.test.ts — 8 pass, 0 fail; 2026-11-14, on the PR for #2051. `humanSteps` prints one OWED command each for an absent `RUNGATE_PROJECT_TOKEN`, a `RUNGATE_REQUIRE_CLOSING_REF` that is not the string `true`, and a process check this tree defines that the default branch does not require; an unreadable reading is `UNMEASURED` with its reason; nothing reads as done. The all-clear it had then, naming what it measured, was removed by #2485: SC-2793's board row is present on every run and is never done, so no run can be all clear. `scripts/scaffold-project.ts` prints the section on every run, executed in the last case.
      fingerprint: 29c768f6
      placement: Phase 7
- [x] SC-2789: `rungate board-init` makes a consumer's project board: it creates a project linked to the repository, or adopts the one `board.id` names, gives it the Status options Backlog, Ready, In progress, In review, Done and Cancelled, a Criteria text field and a board view by Status, turns off the built-in automations that move cards on close and on a linked pull request, and writes `board.id` and `board.fields` into `.claude/rungate/config.json`; a second run changes nothing, and anything it cannot create or read is named UNMEASURED with no partial config written (Jason, 2026-11-19, ADR-023)
<!-- REVIEW: unmatched (no registry pattern was close enough) -->
      needs: test
      proved-by: test/board-init.test.ts "SC-2789: board-init makes a board and wires it"
      fingerprint: d22238ff
      placement: Phase 7
- [x] SC-2790: `rungate scaffold` emits `.github/workflows/board-flow.yml` as an owned workflow that calls the published CLI and reads the board from `board.id`, so a consumer's card moves to In progress when its issue is assigned, to In review when a pull request for it opens, and to Done or Cancelled when it closes; this repository's copy is the generated one (Jason, 2026-11-19, ADR-023)
<!-- REVIEW: unmatched (no registry pattern was close enough) -->
      needs: test
      proved-by: test/board-flow-workflow.test.ts "SC-2790: board-flow.yml is generated, calls the published CLI, and reads the board from board.id"
      fingerprint: 60c77527
      placement: Phase 7
- [x] SC-2791: `rungate scaffold` installs `.claude/commands/board.md`, a `/board` command that runs the published CLI against the repository it sits in and names no other repository (Jason, 2026-11-19, ADR-023)
<!-- REVIEW: unmatched (no registry pattern was close enough) -->
      needs: test
      proved-by: test/board-command.test.ts "SC-2791: rungate scaffold installs /board, which reads the repository it sits in"
      fingerprint: c6347cc7
      placement: Phase 7
- [x] SC-2792: `work-status` and `verify-merge-ref` run as `rungate` CLI commands that ship in `files[]` and read the repository from `--repo`, then `GITHUB_REPOSITORY`, then the origin remote, never from a constant (Jason, 2026-11-19, ADR-023)
<!-- REVIEW: unmatched (no registry pattern was close enough) -->
      needs: test
      proved-by: test/verify-merge-ref.test.ts "SC-2792: verify-merge-ref reads the repository it is in, and runs as rungate verify-merge-ref"
      fingerprint: 71bb8945
      placement: Phase 7
- [x] SC-2793: `rungate scaffold`'s report of human steps owed says whether `board.id` is set and whether the project token can write that board, each as one OWED command or UNMEASURED with its reason, never "done" (Jason, 2026-11-19, ADR-023)
<!-- REVIEW: unmatched (no registry pattern was close enough) -->
      needs: test
      proved-by: test/human-steps.test.ts "SC-2793: the human-steps report says whether board.id is set and whether the token can write that board"
      fingerprint: ecebbf14
      placement: Phase 7
- [x] SC-2794: `rungate scaffold` installs the work loop as `.claude/commands/work-loop.md` (pick from Ready with `rungate work-status`, claim, work in a worktree off the default branch, test first with the project's own test command, open a pull request with `Fixes #N`, merge pinned with `rungate verify-merge-ref`), naming only commands a consumer has (Jason, 2026-11-19, ADR-023)
<!-- REVIEW: unmatched (no registry pattern was close enough) -->
      needs: test
      proved-by: test/work-loop-command.test.ts "SC-2794: rungate scaffold installs the work loop, naming only commands a consumer has"
      fingerprint: c430e31a
      placement: Phase 7

### Nothing in the engine is hand-run

The engine is the tooling that turns a spec into board state. The payload is a
spec shipped through it. Judgement belongs on the payload and in
human-authored artefacts in git; it does not belong in an agent's hands at
run time. ADR-009 draws the boundary.

- [x] SC-2618: one command reports the board's conformance and exits non-zero while any reading is short of its target, so a loop has a terminal condition that is not an agent's opinion
<!-- REVIEW: unmatched (no registry pattern was close enough) -->
      needs: test
      proved-by: test/board-conformance.test.ts — 75 pass, 0 fail, 2026-11-07 (PR #1890). The terminal condition was already right before #1718 and the DIAGNOSIS was not: a bare run exited 1 while printing five UNMEASURED rows saying the reading's source was not wired yet — a claim that the tool was unfinished, emitted because nobody had passed a spec. A reader acts on the reason, not the exit code. The command now produces exactly two verdicts, exit 0 with `every reading is met` or non-zero naming how many are short, and it produced the SHORT one within minutes of this tick: merging #1718 closed the only issue naming SC-2618, SC-2619 and SC-2620 and took `criterion-coverage` to 23 of 26. That is the criterion working, not failing — the identical sequence is recorded in SC-2613's own proved-by against #1873 and merge `849ad16c`. What was broken: the two no-source cases run a staged copy of the command AND a staged copy with `REFUSE_EXIT = 0`, against ONE shared refusing producer, so the contrast is the exit constant rather than two different ways of failing; a bare `run(SCRIPT, [])` would reach the live API from inside the suite and report a pass.
      fingerprint: fd60ae07
      placement: Phase 7
- [x] SC-2619: every input that command reads comes from the repository or the live API, and a step that reads a file an agent assembled by hand is a refusal naming it — `criterion-inventory` needed a hand-built snapshot handed to it on 2026-10-30, so its numbers were reproducible by nobody else
<!-- REVIEW: unmatched (no registry pattern was close enough) -->
      needs: test
      proved-by: test/board-snapshot.test.ts — 63 pass, 0 fail, 2026-11-07 (PR #1890), plus test/criterion-inventory.test.ts for the half this criterion names by hand. `criterion-inventory` already refused a hand-built snapshot, measured directly: a directory holding only issues.json and prs.json exits 1 saying there is no taken.json, so nothing says which tracker it came from. The half that was missing was the conformance command's own three inputs, which arrived only as command-line arguments. Spec now falls back to `board.engineSpec`, prefix to `board.milestonePrefix`, repository to GITHUB_REPOSITORY and then this project's origin through the existing `resolveRepoSlug` rather than a second reader. A GIVEN-AND-BLANK value still refuses and never spawns; only ABSENCE falls through, because a typed empty is a mistake to name and reaching past it to config would override a person with a file. Review round 1 of #1890 found that rule applied to two of the three inputs — an empty string survives `??` and `resolveRepoSlug` reads it as not-given, so a blank --repo took a live reading against whatever origin pointed at — and both the gate and its test now ENUMERATE the forwarded flags and derive their rows, so a fourth added without one is a visible omission rather than three hand-written conditions short by one. What was broken: each blank row runs against a project whose config COULD satisfy the blanked flag, so a pass cannot come from there being nothing to fall back to, and the control with real values runs.
      fingerprint: dd7b4c1d
      placement: Phase 7
- [x] SC-2620: the conformance command runs as a test on main, so a board that drifts reddens CI rather than waiting for somebody to look at it
<!-- REVIEW: unmatched (no registry pattern was close enough) -->
      needs: test
      proved-by: Actions run 42462454243 on `a0201e21`, the push that merged #1898, plus test/board-conformance-job.test.ts — 15 pass, 0 fail, 2026-11-08. The criterion says "as a test" and this is a job rather than a case in the suite, deliberately: the `test` job is a required check, so a short board would have reddened every pull request, and a merge that legitimately closes the last issue for a criterion takes the board short for the minutes between the merge and the tick. #1892 settled that as report-only, which is what `.github/workflows/board-conformance.yml` does — no `pull_request` trigger, so nothing can make it required. **The first real run is the evidence, not the suite.** It fired on the push to `main`, resolved `secrets.RUNGATE_PROJECT_TOKEN` inside `run:`, read the live board, printed `SHORT criterion-coverage 25 of 26 — 1 short` and exited 1, with the failure annotation titled `Board conformance` and no `Board conformance UNMEASURED` warning anywhere in the run's annotations — so the reading was taken rather than skipped. The one short criterion it caught was this one: closing #1892 removed SC-2620's only open issue, which is the exact sequence SC-2613's `proved-by` records against #1873 and the exact failure #1892 was filed about. What was broken to prove the check can fail: `test/board-conformance-job.test.ts` executes the step's own `run:` body under `bash -e` and re-runs the short-board input against a mutant body whose `exit $status` is `exit 0` — real exits 1, mutant exits 0; separately, adding `continue-on-error: true` to the step turned exactly one case red.
      fingerprint: bd90b7bd
      placement: Phase 7
- [x] SC-2621: the project board's identifiers are read from project config, so a session told nothing can address the board, and an absent board config is UNMEASURED rather than an empty reading — the node id appeared in 0 repository locations on 2026-10-30 and lived only in agent prompts
<!-- REVIEW: unmatched (no registry pattern was close enough) -->
      needs: test
      proved-by: test/board-status-sweep.test.ts, the `#1719 / SC-2621` describe — 3 pass, 0 fail — and test/work-status.test.ts, its `#1719 / SC-2621` case, 1 pass, 0 fail; 2026-11-14, on the PR for #1719. No board identifier is spelled in `lib/`, `scripts/`, `bin/`, `hooks/` or `gates/` code; both scripts that had one read `board.id` through `readBoardProjectId`, and run where no board is configured each refuses UNMEASURED naming `board.id`, before the credential. Scope, per ADR-014 decision 3: the scripts' own reads. `board-intake.yml`'s literal is #2047's.
      fingerprint: e091575d
      placement: Phase 7
- [x] SC-2806: a criterion's placement is read from a `placement:` line indented beneath it, holding `Phase N` or one of `NON_PHASE_PLACEMENTS`; every reader gets it through `parsePlacementRows` in `lib/spec-placement.ts`, a spec with no placement lines is read from its Phase placement table exactly as before, a spec whose Phase placement table lists any criterion id and that also has a placement line is UNMEASURED naming itself, a criterion with two placement lines is UNMEASURED naming it, and adding a placement line leaves the criterion's fingerprint unchanged (ADR-026, #2488)
<!-- REVIEW: unmatched (no registry pattern was close enough) -->
      needs: test
      proved-by: test/spec-evidence.test.ts "SC-2806: a placement line leaves the criterion's text and fingerprint unchanged"
      fingerprint: f5c413a8
      placement: Phase 7
- [x] SC-2807: `finding-promotion --phase N` places the criterion it adds, in a spec that uses placement lines, by writing `placement: Phase N` beneath it and changing no other line of the spec; in a spec that still has a Phase placement table it appends to the table as before (ADR-026, #2488)
<!-- REVIEW: unmatched (no registry pattern was close enough) -->
      needs: test
      proved-by: test/finding-promotion.test.ts "SC-2807: --phase writes a placement line in a spec that uses them, and the table row otherwise"
      fingerprint: 1e4d07fc
      placement: Phase 7
- [x] SC-2808: `plan-spec <spec> --placement` prints each placement value with its criteria, read from the placement lines, in phase order, and writes nothing; `plan-spec <spec> --convert-placement --write` writes every table id beneath its criterion and removes the table's criteria column, and refuses without writing if `placementReading` would read any criterion's placement differently afterwards or any criterion's fingerprint would change (ADR-026, #2488)
<!-- REVIEW: unmatched (no registry pattern was close enough) -->
      needs: test
      proved-by: test/plan-spec.test.ts "SC-2808: plan-spec prints the placement view and converts a table"
      fingerprint: 79d204e9
      placement: Phase 7
- [x] SC-2809: neither `specs/SPEC-TO-BOARD-PIPELINE-SPEC.md` nor `specs/CODE-REVIEW-CONVERGENCE-SPEC.md` lists criteria in a placement table, and a test applies two branches that each add one criterion placed in the same phase, in different sections of one spec, with `git merge-file` and finds no conflict, where the same two additions in the one-line table form conflict (ADR-026, #2488)
<!-- REVIEW: unmatched (no registry pattern was close enough) -->
      needs: test
      placement: Phase 7
      proved-by: test/spec-placement-merge.test.ts "SC-2809: both engine specs place criteria beneath them, and two same-phase additions merge cleanly"
      fingerprint: 74666d66

### The chain traces back to a goal

- [x] SC-2622: no criterion in this section is satisfied by a symbol being present — each names a behaviour, and a mutant removing that behaviour turns its test red; 1131 of 1485 ticked criteria repo-wide were symbol-presence on 2026-10-30
<!-- REVIEW: unmatched (no registry pattern was close enough) -->
      needs: test
      proved-by: test/spec-requirements.test.ts (SC-2622: a mutant without SC-2623's refusal answers empty where the real module refuses; the section has no symbol-presence line) — 19 pass, 0 fail, 2026-11-15
      fingerprint: 6372fd8e
      placement: Phase 8
- [x] SC-2623: a spec declares which of the project's standing success claims it serves, so *which goal does this spec serve* is answerable without reading the spec — the same traceability this document demands of issues, one level up
<!-- REVIEW: unmatched (no registry pattern was close enough) -->
      needs: test
      proved-by: test/spec-requirements.test.ts (SC-2623: six cases, the live tree included; this spec declares serves: 7) — 19 pass, 0 fail, 2026-11-15
      fingerprint: e8cfb34b
      placement: Phase 8
- [x] SC-2624: SUPERSEDED — withdrawn, not replaced (Jason, 2026-11-15, #1721). `/goal` and the fleet goal file it reads live in PAI, outside this repository, so nothing here can build or test the behaviour; the engine's own goal is `project-state.json`'s `goal`, read by `stage-ladder`. Was: "`/goal` establishes a goal from measured evidence when none exists or the recorded one is past its own staleness bound, instead of reporting against it — the fleet goal file carried one five days stale and about another subject throughout the session that wrote this"
<!-- REVIEW: unmatched (no registry pattern was close enough) -->
      placement: Phase 8

### What this does not govern

**The second of two boundaries.** The first, *What this spec does NOT govern*
near the top, names the sibling specs that own neighbouring subjects. This one
is the engine/payload split. Grepping this document for "does not govern"
finds both; stopping at either gives half the scope.

**This spec is the ENGINE. It governs no payload, and a payload's own
criteria are never repaired by editing this file.**

| | What it is | Who reviews it | Where its criteria live |
|---|---|---|---|
| **Engine** | the tooling that turns a spec into milestones, issues, blocked-by edges and board state | nobody by hand — a command | here |
| **Payload** | a spec shipped *through* the engine | Jason | in that spec |

`specs/CODE-REVIEW-CONVERGENCE-SPEC.md` is the first real payload and is
named here so the boundary has an instance rather than a definition. Its 44
phase criteria are its own; none of them is in scope for this document, and
a finding against the convergence spec is not a finding against the engine.

The two were conflated once already and it cost a build order. ADR-008 ran
the pipeline against the pipeline's own spec, which is legitimate — the
engine's work is also work — but it made *engine* and *payload* look like one
population, and a criterion that belongs to neither is how 25 of 71 open
issues came to name nothing at all.

- [x] SC-2625: the engine is finished when `specs/CODE-REVIEW-CONVERGENCE-SPEC.md` reaches the board through the pipeline with no agent editing any issue, milestone, edge or field by hand — the acceptance test is a payload shipping untouched, not a count of criteria ticked here, because every criterion in this document can be green on a tool nobody else can run; a run in which any hand edit occurs fails it and names the edit
<!-- REVIEW: unmatched (no registry pattern was close enough) -->
      needs: measurement
      proved-by: `bun scripts/hand-edits.ts --prefix Convergence --repo hornjason/rungate` at `aa6016ef` on main, 2026-11-22: `MET — no board write by a person since 2026-11-20T12:36:43Z (1698 writes read on 70 issues in the Convergence family)`, and in the same run `board-conformance` read every reading MET. Plus test/board-conformance-job.test.ts — 21 pass, 0 fail, six of them in the `SC-2625` describe. This is the second run. The first opened at 2026-11-19T12:11:50Z and failed on one edit, the milestone put on #2463 by hand at 13:24:43Z, because nothing then filed a criterion's successor; it stays on record on #1722. #2540 and #2550 closed that gap, and #2640 (#2639) opened the second run at the moment #2550 merged, by Jason's decision on #1722. From this change `.github/workflows/board-conformance.yml` takes the reading on every push to main, after the board reading, so a hand edit turns that job red and the log names the edit. It gates nothing: the stage ladder runs `board-conformance` inside the required `test` check, so the reading is in the job and not among the command's readings. What was broken to prove it: deleting the line that hands the hand-edit status to the job ships a hand edit green (the suite's mutant case). What the reading cannot see, because GitHub records no issue event for it: a project field other than Status (the Criteria column), and an edit to a milestone object itself.
      fingerprint: 355d86a6
      placement: Phase 10

### What each placement means

A criterion in no phase is unreadable as anything: *nobody has reached it*,
*it cannot start* and *it is finished* all render as absence, and the backlog
is built from this document.

### Phase 0 — the transform refuses

Every step reports UNMEASURED rather than an empty reading. Mostly true
already; SC-2602 is the proof that the refusals can fail.

### Phase 1 — a criterion becomes issues

Step 4 of ADR-003, the step nothing performed. Measured 2026-10-29: 42 of the
47 covered criteria sat at exactly one issue, a 1:1 shape nobody chose.

### Phase 2 — the order is data

AGENTS.md rule 4. Edges exist for the phases a spec places; the gap is specs
that place nothing, which is Phase 4.

### Phase 3 — the board tells the truth

What the board must show: open it and see every issue, its milestone, and the
criteria it serves, without opening anything. This is the *readable board* half
of the goal, and it is measured on the engine's own issues.

It is not the acceptance test — that is Phase 9, and the two are different
questions. This one can be satisfied by a board an agent populated by hand;
Phase 9 cannot, because its subject is a spec the engine did not write.

### Phase 4 — every spec is planned

Until a spec places its criteria — a `placement:` line beneath each, or an
older spec's placement table — `plan-spec` makes it no milestones and the board cannot
place its criteria. This is the widest gap by count.

### Phase 5 — the loop closes

A finding becomes a criterion, and every path that creates an issue is
metered. Without these the backlog grows faster than the pipeline drains it —
AGENTS.md rule 7, opened against closed.

### Phase 6 — the board's state is a reading

Phases 0-5 are about the machinery. This one is about its output: placed,
attributed and ordered are three readings anybody can take, and each is
currently taken by an agent looking at four tools and forming a view.

### Phase 7 — nothing is hand-run

One command, runnable by a person and by CI, reading only the repository and
the live API. This is what takes the agent out of the trust chain, and it is
also what makes `/loop` able to terminate on something other than an opinion.

### Phase 8 — the chain traces back to a goal

The defect this document fixes for issues, applied to specs. An issue that
names no criterion and a spec that names no goal are the same failure at two
heights, and only the first one has a tool.

### Phase 9 — every opted-in spec runs through the engine

A spec opts itself in from its own frontmatter, and a push that changes
`specs/` runs every opted-in family through the engine: milestones, issues
placed in the phase their criteria hold, the phase order, one queue, and the
board (ADR-018). This is the building work the acceptance test below waits
on, so it is a phase of its own and the test sits after it (ADR-019).

### Phase 10 — the payload ships

The last of the phases that build the engine, and the only one whose subject
is not this document. Every phase above can be green on an engine nobody but
its author can run; this one cannot, because it is measured on a spec the
engine did not write. It is the acceptance test, so it is also the honest
answer to *when is the engine done* — and that answer is deliberately not
"every box above is ticked". Phase 11 follows it, but builds no part of the
engine: it repairs repeats measured after the engine ran (ADR-048), and the
acceptance test does not wait on it.

### Phase 11 — a repeat is fixed once, at its source

Each failure class the fleet keeps hitting is fixed once, in the code that
produces it, so no lane has to fix it by hand again. The five classes and
their measured sizes are in ADR-048: a pull request's `test` red on a reading
its diff did not cause (SC-2850, SC-2851), a near-miss "serves no criterion"
(SC-2852), and Ready placed by hand (SC-2853, SC-2854). Two more classes, a
finding re-posted every round and a thread that holds the merge after its code
was fixed, are review behaviour and are CRC-N8 and CRC-B18 in
`specs/CODE-REVIEW-CONVERGENCE-SPEC.md`. It serves Claim 7 (no person or
agent placed it) first. It carries a due date, so Ready ranks it ahead of
Phase 7's setup rows (ADR-021 Decision 7; ADR-048 Decision 4).

### Phase 12 — a consumer runs the current rungate with no hand step

Every rungate release reaches a consumer's pin today only through a bump pull
request somebody files by hand: 8 of them in 4 days across fleetglass and
asaCommandCenter (ADR-050, measured at the time of writing), while Renovate
has opened none and `rungate-upgrade.yml` pushes nothing for want of a token.
This phase removes that hand step: `rungate upgrade` opens the pin pull
request (SC-2855), `rungate upgrade --check` reads the pin against its
channel (SC-2856), the generated Renovate rule follows the channel
(SC-2857), setup lists the token the upgrade workflow needs (SC-2858), and
the exit is observed on two releases (SC-2859). CRC-B19 and CRC-C5 ride
alongside as rows in `specs/CODE-REVIEW-CONVERGENCE-SPEC.md`. It serves
Claim 5 (the harness works on a repo that is not this one) first. Its
criteria are proposed in ADR-050 and are the repository owner's to accept,
edit or drop on that pull request.

### Exit conditions

- Every open issue names at least one criterion, or carries a recorded reason
  it serves none.
- `specs/CODE-REVIEW-CONVERGENCE-SPEC.md` has reached the board through the
  engine with no hand edits (SC-2625). This is the one that ends the work.
- Every criterion in every spec is reachable from the board: a milestone, an
  issue, or an explicit "not started".
- `rungate plan-deps` with no `--write` reports no missing edge.
- [x] SC-2750: lib/bash-write-guard.ts contains [heredocReach] — a gh issue create reached through a heredoc — inside a subshell, a brace group, a continued line or eval — is metered by the filing cap as a filing attempt, never passed unmetered
      needs: test
      proved-by: test/heredoc-filing-reach.test.ts (#1355) — each of the four spellings is written to a file, run by `/bin/bash` against a stub `gh` (one call, empty stderr), and the same bytes yield exactly one `filingAttempts` entry; the `cat <<'EOF' > /tmp/notes.md` control stays at 0 and the pipe, `bash -c "$(…)"` and `bash <(…)` controls stay at 1 (16 pass). Rebound from `lib/issue-filing-gate.ts [heredocFilingReach]` in the same PR: the reach is decided in `lib/bash-write-guard.ts`, the one binding the filing parser and BashWriteGuard share (#1302), and a symbol in the gate could only have been a decoy, an import cycle or a second decider.
      fingerprint: 26e1e231
      placement: Phase 5
- [x] SC-2751: lib/issue-closure-audit.ts contains [openWithMergedCloser] — a merged pull request whose closing reference names an issue that is still open is reported naming both, so shipped work never reads as outstanding
      needs: test
      proved-by: test/audit-issue-closures.test.ts "SC-2751: the open issue and the merged pull request are both named", 2026-11-14; the script case runs the real audit and a REFUSE_EXIT=0 mutant on one planted #1937 -> #1948 reading
      fingerprint: 1c07697b
      placement: Phase 7
- [x] SC-2752: scripts/board-conformance.ts contains [declaredWorkUnaccounted] — every unticked criterion in an in-scope spec and every open stage item in project-state.json names an open issue, or board-conformance reports it as unaccounted, by name
      needs: test
      proved-by: test/board-conformance.test.ts and test/board-snapshot.test.ts, the SC-2752 cases (`-t "SC-2752"`) — 5 and 6 pass, 0 fail, 2026-11-13, on the PR that closes #1953. An unticked criterion no open issue names, and a stage item with no issue or a closed one, are named as unaccounted; declared work or open issues never read, 0 of 0, one malformed snapshot row, and a plan whose root, stage or item is not an object all read UNMEASURED. Seven mutations of the decider, the gates and the producer each turn a case red. Live on 2026-11-13: 61 of 78.
      fingerprint: 68786b79
      placement: Phase 6
- [x] SC-2753: lib/issue-filing-gate.ts contains [committedFilingCap] — the filing cap's size and ceiling are read from committed config only, so a working-tree edit cannot raise an agent's own cap
      needs: test
      proved-by: test/issue-filing-gate.test.ts, the #1964 / SC-2753 describe (`-t "SC-2753"`) — 9 pass, 0 fail, 2026-11-13, on the second PR for #1964. `ship.mode`, `board.filingsPerRun` and `board.queueLabel` written only to the working tree leave the cap at its committed value (FG-279, FG-281, FG-283), and the same settings committed raise it (FG-280, FG-282). No `origin/main` is the strict cap plus an UNMEASURED note (FG-284). FG-287 asserts `committedFilingCap` is the only caller of `filingsPerRunFor` in lib/ and scripts/, and that the gate, `scripts/github-op.ts` and `scripts/work-status.ts` all call it. A door computing its own cap turns FG-287 red; the binding reading the working tree turns 11 cases red. The local-ref limit (`git update-ref`) is #2095.
      fingerprint: c25255a2
      placement: Phase 6
- [x] SC-2762: lib/board-ready-rule.ts contains [needsCriterionRefusal] — an issue labelled needs-criterion is never promoted into Ready (work-this-next refuses it by name), and work-status prints how many open issues carry the label and the oldest of them
      needs: test
      proved-by: test/board-ready-rule.test.ts, the #2063 describe (`-t "SC-2762|#2063"`) — 9 pass, 0 fail, 2026-11-14, on the PR that closes #2063. A work-this-next carrier also labelled needs-criterion is refused by name while the others are honoured; every carrier refused is REFUSED with nothing promoted; a refused carrier does not count against the bound; `needsCriterionLine` names the count and the oldest by creation date, and says so when there are none. Four hand mutations, each caught: nothing refused (3 fail), the bound counting refused carriers (1), the all-refused branch falling through (1), newest named as oldest (1). Four more cases from the PR review, each red against the earlier lib: a label every candidate carries ranks nothing even with one carrier refused; a slice, or an unread depth, with every carrier refused is UNMEASURED rather than REFUSED; an issue with no creation date makes the oldest UNMEASURED. Live: "No open issue carries needs-criterion."
      fingerprint: 15a07054
      placement: Phase 6
- [x] SC-2763: lib/issue-filing-gate.ts contains [netGrowthCeiling] — while the repository has closed at least as many issues as it opened over the trailing 24 hours, every run's filing cap is the ceiling of 36; when opening outruns closing, or the count cannot be read, the cap is the ship-mode cap it is today — superseded in direct mode by SC-2785 (ADR-020)
      needs: test
      proved-by: test/issue-filing-gate.test.ts, the FG-266..FG-278 describe (`-t "net backlog growth"`) — 13 pass, 0 fail, 2026-11-13, on the PR that closes #2086. With the count injected: closed ≥ opened admits a 36th filing and refuses a 37th naming 36; opened > closed refuses at 12, and at 24 for an engine-queued clause; an unread or throwing count refuses at 12 and says UNMEASURED; harness mode and an explicit `board.filingsPerRun` are not lifted and read no count. The default reader excludes pull requests and counts closes through `closedIssueCounts`, and an unfinished page walk is UNMEASURED. Eight hand mutations, each caught. Re-run 2026-11-17 on the PR that closes #2343, after the reword that hands direct mode to SC-2785: the same describe, 13 pass, 0 fail — and it no longer proves this criterion's second clause. In direct mode a growing backlog, an engine-queued clause and an unread or throwing count now get the ceiling of 36 (SC-2785's cases), and harness mode reads no count, so no test asserts the fall back to the ship-mode cap. What the re-run still asserts for this criterion: closed ≥ opened admits a 36th filing and refuses a 37th naming 36; harness mode and an explicit `board.filingsPerRun` are not lifted and read no count; the default reader's tests are unchanged.
      fingerprint: 0adb546a
      placement: Phase 6
- [x] SC-2764: scripts/work-status.ts contains [netGrowthLine] — work-status prints the trailing day's opened and closed issue counts and the filing cap they set
      needs: test
      proved-by: test/work-status.test.ts, the SC-2764 describe (`-t "SC-2764"`) — 7 pass, 0 fail, 2026-11-13, on the PR that closes #2087. The line formats `netGrowthCeiling`'s own decision: the ceiling case names both counts, the growing case names the net and what lifts it, an UNMEASURED count never claims the ceiling, an unreadable cap config reads as UNMEASURED rather than as a setting, and the script is asserted to call the gate's decider rather than its own. Live: "Filing cap: 12 … opened 34 and closed 25 … (net +9)".
      fingerprint: 0c2047b9
      placement: Phase 6
- [x] SC-2776: a spec is consumed by the engine only when its own frontmatter opts it in — a `board:` block with `scope: active` and the `prefix` its milestones use — and it carries a phase placement table; a spec with no `board:` block, or with `scope: deferred` (the legacy `board-scope: deferred` reads the same), is never planned, labelled or placed and is not asked for a placement table; an active spec with no placement table or no prefix, an unknown `scope` value, or a key the engine does not know is reported by name, never guessed; and the engine spec's block agrees with `board.engineSpec` and `board.milestonePrefix` or the disagreement is reported by name
<!-- REVIEW: unmatched (no registry pattern was close enough) -->
      needs: test
      proved-by: test/board-families.test.ts, `-t SC-2776` (15 pass) — the frontmatter reading `boardDeclaration` in lib/spec-placement.ts, and this tree opting in exactly the engine and payload specs with the engine's block equal to config — and test/board-conformance.test.ts, the `SC-2776` describe (11 pass): `spec-placement` measures only opted-in specs and refuses, by name, a declaration it cannot read or an engine block that disagrees with `board.engineSpec` / `board.milestonePrefix` — 0 fail, 2026-11-17, on the PR that closes #2301. The consumers that plan, label and place by this reading are SC-2777 to SC-2780
      fingerprint: 72a1d777
      placement: Phase 9
- [x] SC-2777: every open issue in any opted-in family's phase milestone carries `board.queueLabel`, written by `board-mirror --queue-label` with no hand edit, so payload work and engine work sit in one queue
<!-- REVIEW: unmatched (no registry pattern was close enough) -->
      needs: test
      proved-by: test/board-mirror.test.ts, the `SC-2777` describe (6 pass): `board-mirror --queue-label` repairs every family the queue holds and only those, the families are the opted-in specs' prefixes (SC-2776) plus `board.milestonePrefix`, a held-back spec naming a prefix stays out, a sweep that cannot be read or no family at all refuses, one run labels a payload issue and an engine issue alike, and this tree's queue is Convergence and Engine. test/phase-order-workflow.test.ts, `-t SC-2777` (1 pass): the workflow's label step names no family, so no narrowing can hide there. 0 fail, 2026-11-17, on the PR that closes #2302
      fingerprint: e911e362
      placement: Phase 9
- [x] SC-2778: a criterion its spec places outside every phase — Blocked, Not adopted — deliberate, or Not observable here — is named by `criterion-coverage` and `declared-work` as declared outside phases and leaves both readings' targets, one predicate deciding it for both; it is never counted as covered by an issue, and a placement value the engine does not know leaves both readings UNMEASURED
<!-- REVIEW: unmatched (no registry pattern was close enough) -->
      needs: test
      proved-by: test/board-conformance.test.ts, the `SC-2778` describe (10 pass): criterion-coverage and declared-work leave a criterion declared outside every phase out of both sides and name it apart, also on a MET reading, never count it covered by an issue, and go UNMEASURED by name on a placement value the engine does not know or a spec whose board: declaration cannot be read; the `BoardCriterion.outside` and `.unknownPlacement` perturbations each move a reading. test/board-snapshot.test.ts, the `SC-2778` describe (4 pass): the one predicate `outsidePhases` in lib/spec-placement.ts, and `criterionCoverage` and `readDeclaredWork` annotating their rows through it. 0 fail, 2026-11-17, on the PR that closes #2303. Live: `board-conformance` reads declared-work MET 50 of 50, with the 11 convergence criteria the spec marks Blocked, Not adopted or Not observable named apart, and all ten readings MET
      fingerprint: 48fcbde2
      placement: Phase 9
- [x] SC-2779: an open issue whose named criteria are all placed in ONE phase by ONE opted-in family's spec is moved by the run SC-2780 describes into that family's milestone for that phase, whether it has no milestone or a different one of that family; an issue with no milestone whose criteria span phases of one family goes to the lowest of them; an issue whose criteria are placed by two families' specs is reported by name and left where it is, because phase numbers do not compare across specs; and an issue with a milestone whose criteria span two phases is never moved
<!-- REVIEW: unmatched (no registry pattern was close enough) -->
      needs: test
      proved-by: test/plan-issues.test.ts, the two `SC-2779` describes (`-t SC-2779`, 22 pass, 0 fail, 2026-11-17, on the PR that closes #2304). `issuePlacement` in lib/issue-repair.ts is the one decider, one case per clause: one phase moves from no milestone or from another phase of the family, several phases go to the lowest only without a milestone, two families and a milestone outside the family are left and named, and a missing milestone refuses. `plan-issues --place` reads the families from every opted-in spec, leaves a held-back spec out, writes only the moves, and refuses before reading any issue when a family's table or board: block cannot be read, or by name when a tracker read fails. It is the command SC-2780's run calls, and `plan-issues --families` prints the same family list for that run to loop over. Live dry run on main: 6 moves (#1495, #1764, #1816, #1818, #1883, #1885), 32 already placed, 6 left and named
      fingerprint: ddcf57d2
      placement: Phase 9
- [x] SC-2780: a push to main that changes `specs/` runs `plan-spec` and then `plan-deps` for each opted-in family (SC-2776), and `board-mirror` once after the families, with no command typed by hand; an opted-in spec whose `board:` block or placement table cannot be read turns the run red by name rather than being skipped
<!-- REVIEW: unmatched (no registry pattern was close enough) -->
      needs: test
      proved-by: test/specs-placed-workflow.test.ts (16 pass, 0 fail, 2026-11-17, on the PR that closes #2305). `rungate scaffold` writes `.github/workflows/specs-placed.yml` into a throwaway consumer, and its `run:` scripts are executed with `gh` and `bunx` stubbed: it fires on a push to main touching `specs/**`; it reads the opted-in families at run time with `plan-issues --families`, and a refusal there fails the step naming the spec; `plan-spec` and `plan-deps` run once per family, one family's refusal does not stop the next, and the step exits red naming it; `plan-issues --place` runs between them; `board-mirror` writes the queue label and then the board once, after the families; every command is registered and called through the published CLI, pinned at 0.8.26. The first step waits for any earlier unfinished `adr-accepted.yml` run, its run filter executed through jq, and the workflow keeps a concurrency group of its own. This repository's committed copy is the generated one
      fingerprint: 463ef7d8
      placement: Phase 9
- [x] SC-2782: an open issue labelled `from-consumer` that carries no triage verdict is given exactly one by `rungate consumer-triage --write`, from one decider and with no hand edit: DUPLICATE of an open issue the FindingArbiter's duplicate test matches, PLACED by SC-2779's decider, OVERLAPS an open issue or pull request whose declared or changed files or named criteria it shares (joining that issue's milestone), or ACTIVE in the lowest engine phase with an open issue; each verdict is recorded as a marker comment
<!-- REVIEW: unmatched (no registry pattern was close enough) -->
      needs: test
      proved-by: test/triage-consumer-issues.test.ts, the three `SC-2782` describes (`-t SC-2782`, 29 pass, 0 fail, 2026-11-17, on the PR that closes #2340). `triageVerdict` in lib/consumer-triage.ts is the one decider, one case per verdict and per ordering: DUPLICATE through `duplicateCollisions`, and only of an older issue; PLACED through `issuePlacement`; OVERLAPS on a declared file, a pull request's changed file or a shared criterion, joining that item's milestone and skipping work with none; ACTIVE through `activeMilestone`. A milestone a person set is LEFT, while an unmarked issue already in the milestone triage would pick is finished rather than left (a run that stopped before its marker), and a phase with no milestone or no phase at all is REFUSED; neither writes a marker. `verdictIn` reads back every marker `verdictComment` writes, and only a marker by someone with push access or by `github-actions[bot]` counts (`trustedBodies`), so a reporter cannot mark their own issue triaged. `consumer-triage --write` writes the milestone, then `board.queueLabel` (never on a DUPLICATE), then the marker comment last, so a failed move leaves no marker; it skips an issue already marked and one without the label, and refuses with nothing written when a tracker read or the families cannot be read; a pull request's file list shorter than its `changedFiles` is read again page by page, and one still short is UNMEASURED. Fourteen hand mutations, each caught: duplicates of newer issues (1 fail), LEFT dropped (1), milestone-less work joined (1), criterion overlap dropped (1), a refused placement read as none (1), the comment written first (4), the marker not read (1), the label on a DUPLICATE (1), the trust filter bypassed in the CLI (5), every author trusted (6), the workflow's bot not trusted (2), the finish-a-stopped-run branch dropped (1), a cut file list kept (2), a short page accepted (1). Live dry run on main: 10 open `from-consumer` issues, 9 ACTIVE in Engine Phase 9, #2347 OVERLAPS #2342 on lib/scaffold/owned-files.ts
      fingerprint: e2fc89e8
      placement: Phase 9
- [x] SC-2783: `board-conformance` reads `consumer-intake`: every open `from-consumer` issue older than two days carries a verdict marker or a milestone, and one with neither makes the reading SHORT, naming the issue; a tracker it cannot read leaves the reading UNMEASURED
<!-- REVIEW: unmatched (no registry pattern was close enough) -->
      needs: test
      proved-by: test/board-conformance.test.ts, the `SC-2783` describe (`-t SC-2783`, 7 pass, 0 fail, 2026-11-18, on the PR that closes #2341), plus the `consumer-intake` row of the planted-short battery; test/board-snapshot.test.ts, the `SC-2783` producer describe (5 pass). `consumerIntakeOverdue` in scripts/board-conformance.ts is the one decider: older than two days (`CONSUMER_INTAKE_GRACE_MS`, boundary asserted to the millisecond) with neither a verdict nor a milestone is SHORT, named; intake never read, a consumer row outside the open issues, or one malformed row is UNMEASURED. The producer (`readConsumerIntake`, scripts/board-snapshot.ts) reads only a TRUSTED marker via `trustedBodies`/`verdictIn`, and omits the key on a failed comment read, a missing filing time, or a cut label list; mutating out the trust filter or the filing-time guard reds a case
      fingerprint: 7a2bb6ad
      placement: Phase 9
- [x] SC-2784: a generated `consumer-intake.yml` runs `consumer-triage --write` through the published CLI when an issue is opened or labelled `from-consumer`, and on a daily schedule, so an issue whose event was missed is triaged within a day; a newly opened issue whose author is not an owner, member or collaborator is given `from-consumer` first, because GitHub drops the labels such an author sets
<!-- REVIEW: unmatched (no registry pattern was close enough) -->
      needs: test
      proved-by: test/intake-triage-workflow.test.ts, the `SC-2784` describe (`-t SC-2784`, 7 pass, 0 fail, 2026-11-18, on the PR that closes #2342): the generated workflow's triggers, the trusted-author label step, the pinned published `consumer-triage --write` call, and the committed `.github/workflows/consumer-intake.yml` equal to what scaffold emits.
      fingerprint: 6fef055a
      placement: Phase 9
- [x] SC-2785: in `ship.mode: direct` every run's filing cap is `NET_GROWTH_CEILING` whatever the trailing day's net growth, harness mode keeps its ship-mode cap, and a refusal still prints the day's opened and closed counts
<!-- REVIEW: unmatched (no registry pattern was close enough) -->
      needs: test
      proved-by: test/issue-filing-gate.test.ts, the FG-266..FG-278 describe (`-t "FG-2(6[6-9]|7[0-8])"`) — 13 pass, 0 fail, 2026-11-17, on the PR that closes #2343. With the count injected, in `ship.mode: direct`: a shrinking, level or growing backlog admits a 36th filing and refuses a 37th naming 36; an unread or throwing count does the same and the refusal says UNMEASURED with the reason; an engine-queued clause gets the ceiling, not its raise of 24; every refusal prints the day's opened and closed counts; harness mode keeps its cap of 1 and reads no count; an explicit `board.filingsPerRun` is not lifted. Three hand mutations (a growing backlog falling back, an unread count falling back, harness lifted), each caught.
      fingerprint: b980e1d9
      placement: Phase 9
- [x] SC-2795: `board-conformance`'s `criteria-named` does not count an open `from-consumer` issue that names no criterion as short for its first two days, the window `consumer-intake` reads (SC-2783) from the same constant, and names it apart, over a denominator that stays every open issue; from then on it is counted as any other issue is, an issue no consumer filed gets no grace at any age, and a consumer intake that could not be read graces nobody (Jason, 2026-11-21, #2589)
<!-- REVIEW: unmatched (no registry pattern was close enough) -->
      needs: test
      proved-by: test/board-conformance.test.ts "SC-2795: criteria-named does not count a consumer issue short for its first two days" (`-t SC-2795`, 8 pass, 0 fail, 2026-11-21, on the PR that closes #2589). `consumerGrace` in scripts/board-conformance.ts is the one decider, reading `CONSUMER_INTAKE_GRACE_MS`. A consumer issue naming nothing at one day is not counted short and is printed as "not yet counted", over a denominator that stays every open issue, so a board whose only open issue is that one is met 1 of 1, never 0 of 0. At three days it is SHORT and named. At exactly two days both `criteria-named` and `consumer-intake` hold, and a millisecond later both count. An issue no consumer filed is SHORT at any age. A young issue that names a criterion or declares none is counted as covered. An intake never read, read at no time, or a row with no filing time graces nobody. Eight hand mutations, each caught: the age check dropped (3 fail), `<` at the edge (1), every nameless issue graced (4), covered issues graced (5), an unread intake gracing all (1), the denominator shrunk to the ungraced issues (2), the line not printed (1), the list emptied (2). Ticked by `sync-sc-status --only SC-2795`
      fingerprint: 4953ed1f
      placement: Phase 9
- [x] SC-2787: when `board.mergeWorkflow` names a consumer's merge workflow, the generated `adr-accepted.yml` also runs on that workflow's `workflow_run` completion and places every ADR accepted since the head of its own last successful run on main; with no such run it refuses UNMEASURED rather than guess a range (Jason, 2026-11-19, ADR-022)
<!-- REVIEW: unmatched (no registry pattern was close enough) -->
      needs: test
      proved-by: test/board-merge-workflow.test.ts "SC-2787: board.mergeWorkflow is read from config"
      fingerprint: eb99bdc8
      placement: Phase 7
- [x] SC-2788: a pull request merged into main by automation closes the issues it declares: each issue in its `closingIssuesReferences` that is still open, in this repository, and was not reopened after the merge is closed with a comment naming the pull request, and an issue the body only mentions is never closed (Jason, 2026-11-19, ADR-022)
<!-- REVIEW: unmatched (no registry pattern was close enough) -->
      needs: test
      proved-by: test/adr-accepted-workflow.test.ts "SC-2788: a merge-triggered run closes the issues the merged pull requests declare"
      fingerprint: 3e729c9d
      placement: Phase 7
- [x] SC-2820: a pull request that changes an ADR carrying a Decomposition table is refused by `closing-references` while that ADR still says `status: proposed`, so the owner's merge is never the step that accepts a plan; an ADR with no Decomposition table, or with any other status, is not refused (Jason, 2026-11-27, ADR-030)
<!-- REVIEW: unmatched (no registry pattern was close enough) -->
      needs: test
      placement: Phase 7
      proved-by: test/audit-closing-references.test.ts "SC-2820: a pull request carrying a proposed ADR with a plan is refused"
      fingerprint: 15234959
- [x] SC-2822: when `project-state.json` has no `goal`, `work-status` and the status view show the goal from SUCCESS.md's `## The thing` and say that is where it came from, and a project with no stages reads "no stages written" instead of UNMEASURED for the whole plan; rungate's own ladder is read as before (ADR-030)
<!-- REVIEW: unmatched (no registry pattern was close enough) -->
      needs: test
      placement: Phase 8
      proved-by: test/status-view.test.ts "SC-2822: the status view shows SUCCESS.md's goal and no stages written for a scaffolded plan"
      fingerprint: b7625539
- [x] SC-2827: `closing-references` passes a pull request the update bot authored when every file it changes is a dependency manifest or a file the scaffold owns, so a dependency bump needs no issue; any other changed file makes it an ordinary pull request again (ADR-031)
<!-- REVIEW: unmatched (no registry pattern was close enough) -->
      needs: test
      placement: Phase 7
      proved-by: test/audit-closing-references.test.ts "SC-2827: closing-references passes a dependency bump the update bot opened"
      fingerprint: fbaddba2
- [x] SC-2828: `board-intake` adds no issue or pull request the update bot authored to the board, so the Dependency Dashboard never becomes a card or a piece of work (ADR-031)
<!-- REVIEW: unmatched (no registry pattern was close enough) -->
      needs: test
      placement: Phase 7
      proved-by: test/board-intake.test.ts "SC-2828: board-intake adds nothing the update bot authored"
      fingerprint: c294e21c
- [x] SC-2831: Ready draws an issue no phase milestone places, whether it has no milestone or one with no phase in its title, when nothing open blocks it, nobody is assigned, and it carries neither `needs-criterion` nor the status-view label `scripts/status-view.ts` puts on its own issue; such an issue ranks after every eligible issue in a placed phase, and among themselves by SC-2741's own keys: its milestone's due date first, earliest first and undated last, so a dated milestone with no phase focuses the work in it, then more open issues unblocked, then lowest number; `work-this-next` still ranks first, no other label ranks one, and `board-ready`, `board-mirror` and `work-status` name each such card as unplaced, all reading the one scope predicate in `lib/board-ready-rule.ts` (ADR-035)
<!-- REVIEW: unmatched (no registry pattern was close enough) -->
      needs: test
      placement: Phase 7
      proved-by: test/board-mirror.test.ts "SC-2831 (#3409): board-mirror --ready names an unplaced card already in Ready"
      fingerprint: 7e1d1734
- [x] SC-2832: When an issue is opened or edited, `plan-issues --place` places that issue alone: if its body names criteria an opted-in spec places in one phase, it moves into that phase's milestone by the same decider the push to `specs/` runs, and a closed milestone is never a target, so the issue is left where it is and named rather than moved or refused (ADR-035)
<!-- REVIEW: unmatched (no registry pattern was close enough) -->
      needs: test
      placement: Phase 7
      proved-by: test/criterion-label-workflow.test.ts "SC-2832: an issue is placed from its criterion when it is opened or edited (ADR-035)"
      fingerprint: 632ff679
- [x] SC-2839: A pull request whose diff touches none of the board-pipeline paths ADR-042 Decision 4 names runs none of the live-board done items in the required test check, and prints which diff it read; a pull request whose diff cannot be read runs them. (behavioral)
<!-- REVIEW: unmatched (no registry pattern was close enough) -->
      needs: test
      placement: Phase 7
      proved-by: test/live-board-diff-decision.test.ts "SC-2839: a diff touching no board-pipeline path skips the live items, and the output names the diff it read"
      fingerprint: 2eb93ffe
- [x] SC-2840: On a push to main, on a schedule and by workflow_dispatch, the live-board readings run as one reading that is red when any counted reading is short or unmeasured, and that updates one open tracker issue in place with which items were short, which unmeasured and why, the commit and run read, and the time (ADR-042 Decisions 2 and 3). (behavioral)
<!-- REVIEW: unmatched (no registry pattern was close enough) -->
      needs: test
      placement: Phase 7
      proved-by: test/board-live-readings.test.ts
      fingerprint: 7efbc9d3
- [x] SC-2841: Once Decomposition row 1 of ADR-042 has merged, the required test check of a pull request whose diff touches none of ADR-042 Decision 4's board-pipeline paths, of a push to main and of release.yml does not execute the done items whose command reads the live board, a test pins that the set of such items equals the named IDs (B1, B2, B3, B4, B6, E1, E2, E3, E4, F1, F2) so a change to it needs a reviewed diff, and while every other non-machine-scoped done item still runs and a test proves each side can fail (ADR-042 Decision 1). (behavioral)
<!-- REVIEW: unmatched (no registry pattern was close enough) -->
      needs: test
      placement: Phase 7
      proved-by: test/live-board-items.test.ts "SC-2841: the classification is data, pinned to the IDs the ADR names"
      fingerprint: f2f6bdad
- [x] SC-2842: `rungate scaffold --setup` runs every consumer-setup step as one table of steps (ADR-047) and ends, after one line per step, on one closing line: `SETUP: nothing owed` only when every step that can be read was read, none is owed and none is `UNMEASURED`, with each attested step (the stored secret, Renovate) printed beside it as acknowledged, not read, otherwise each owed step named with its exact command; a step it could not read is printed `UNMEASURED` with its reason and is never counted as done, and a step a person attested to is listed as acknowledged, not read: the Renovate App is recorded once as acknowledged by the person who installed it, and the owner, bot and Claude billing logins are read from each CLI's own status (behavioral)
      needs: test
      placement: Phase 7
      proved-by: test/setup-steps.test.ts "SC-2842: the table is the one source of the steps"
      fingerprint: a02a88da
- [x] SC-2843: `rungate scaffold --bot <login>` makes that login a collaborator on the repository with write access and a writer on the project board, defaulting to `rungate-bot` under `--setup`, and reads both back afterwards; a login it cannot read access for is printed `UNMEASURED`, never done (ADR-047) (behavioral)
      needs: test
      placement: Phase 7
      proved-by: test/setup-bot.test.ts "SC-2843: the flag and its default"
      fingerprint: 6e1d4d59
- [x] SC-2844: `rungate scaffold` takes `--protect`, `--merge-settings` and `--require-closing-ref`, each a flag an agent sets with no person (ADR-047): `--protect` makes the default branch require the process checks and conversation resolution, `--merge-settings` turns on auto-merge, delete-branch-on-merge and update-branch, and `--require-closing-ref` sets `RUNGATE_REQUIRE_CLOSING_REF` to `true`; each is on under `--setup`, writes to GitHub only when asked so a plain scaffold changes no repository setting, a second run changes nothing, and a setting it cannot read or write is printed `UNMEASURED` with its reason (behavioral)
      needs: test
      placement: Phase 7
      proved-by: test/setup-repo-settings.test.ts "SC-2844: the three flags, each on under --setup"
      fingerprint: f4d717c8
- [x] SC-2845: `rungate scaffold --board new|<id>` and `--hold-labels` make or adopt the project board through `board-init`, write `board.holdLabels` (default `helm-hold, ready-for-human, needs-info`) and `board.engineSpec`, `board.milestonePrefix` and `board.expediteLabel` into the config, and create the labels `work-this-next`, `helm-hold` and `needs-criterion` on the repository, each on under `--setup` and a second run changing nothing (ADR-047) (behavioral)
      needs: test
      placement: Phase 7
      proved-by: test/board-init.test.ts "SC-2845: scaffold --board and --hold-labels make the board, the keys and the labels through board-init"
      fingerprint: a528d7bc
- [x] SC-2846: `rungate scaffold --ai-review vertex|oauth|api-key|none` asks which AI-review provider the consumer uses, writes the `ci.vertex` block or the API-key secret reference that choice needs, or removes the AI-review job for `none`, and the options it offers are the providers the providers spike reported, so no provider appears there that the spike did not measure; the credential is a person step printed as one command and then checked, and an unreadable credential is printed `UNMEASURED` (ADR-047) (behavioral)
      needs: test
      placement: Phase 7
      proved-by: test/setup-ai-review.test.ts "SC-2846: --ai-review offers the providers the spike measured"
      fingerprint: 3cfc7ad6
- [x] SC-2847: Setup checks the board token `RUNGATE_PROJECT_TOKEN` by what it can reach, not by its name: GitHub never returns a secret's value, so setup tries the token the person supplies to it, never the owner's gh login, and the stored secret itself stays unread, so its step is listed acknowledged, not read, beside the closing line; with no token supplied the reach is printed `UNMEASURED`, never done; given one, it reads `repository{id}` for the consumer's own repository and makes a board write that changes nothing, and a token that cannot see the repository or cannot write the board is printed OWED with the command that replaces it, one that could not be tried is printed `UNMEASURED` with its reason (ADR-047) (behavioral)
      needs: test
      placement: Phase 7
      proved-by: test/setup-token-reach.test.ts "SC-2847: with no token supplied the reach is UNMEASURED, and nothing is asked"
      fingerprint: 0c4f26f5
- [x] SC-2848: Setup prints, for each machine that runs a lane, the one command that gives Claude Code trust for the repository folder, and reads trust on the machine it runs on from Claude Code's own record of accepted folders; a machine it cannot read is printed `UNMEASURED` with its reason, and trust on any other machine is never reported as done (ADR-047) (behavioral)
      needs: test
      placement: Phase 7
      proved-by: test/setup-trust.test.ts "SC-2848: this machine's trust is read from Claude Code's record of accepted folders"
      fingerprint: a0d1ebb3
- [x] SC-2849: Setup names the fleet half of the consumer list (lanes, machines, parity, workers, Ready depth and reference checkouts) as owned by the fleet manager, prints one line saying so, and reads none of it, so that no rungate setup line claims a fleet step done or owed (ADR-047) (behavioral)
      needs: test
      placement: Phase 7
      proved-by: test/setup-steps.test.ts "SC-2849: the fleet half is named as the fleet manager's and read by nothing here"
      fingerprint: cd7d8555
- [x] SC-2850: When a live-board done item reads short in a pull request's required `test`, the run reads the same item again against the merge base's tree in the same job, and the pull request fails only when the merge base reads met; an item short at both is printed `INHERITED: short on main too` with both readings and the board-live-readings issue named, and does not fail the case; a merge-base reading that cannot be taken fails the case as today (ADR-048) (behavioral)
      needs: test
      placement: Phase 11
      proved-by: test/live-board-diff-decision.test.ts "SC-2850: an item short at the merge base too is inherited, and one the merge base reads met stays the pull request's"
      fingerprint: 7a385dbf
- [x] SC-2851: Every case in the required `test` whose verdict reads a source outside the tree (the GitHub API, the npm registry) is named in one declared list; a pull request's or push's required `test` runs a declared case only under SC-2850's merge-base rule, and otherwise it runs in `release.yml` or as a reading on main; the SC-823 registry cases are on the list; and a non-required CI job runs the suite with network access refused and goes red naming every case whose verdict changes that the list does not name (ADR-048) (behavioral)
      needs: test
      placement: Phase 11
      proved-by: test/protect-merge-base.test.ts "SC-2851: PROTECT-1 is read under the merge-base rule"
      fingerprint: 280bf053
- [x] SC-2852: An issue declares it serves no criterion when its title or body contains the words `serves no criterion`, in any letter case; the words with any other spelling still answer nothing and are named by `nearMissDeclaration`, and the label, `criteria-named` and `closing-references` read that one decider (ADR-048; amends SC-2609's exact-literal rule) (behavioral)
      needs: test
      placement: Phase 11
      proved-by: test/board-mirror.test.ts "SC-2852: criterionAnswer reads `serves no criterion` in any letter case"
      fingerprint: f3d9481f
- [x] SC-2853: A criterion successor whose criterion is `needs: run` is filed with the `needs-run` label, and rungate's config and scaffold's default `board.holdLabels` both name `needs-run` (this amends SC-2845's default to `helm-hold, ready-for-human, needs-info, needs-run`), so it never enters Ready as startable; a successor of any other `needs` kind carries no label (#3911, ADR-048) (behavioral)
      needs: test
      placement: Phase 11
      proved-by: test/criterion-successor.test.ts "SC-2853: the successor's label is in rungate's config and in scaffold's default hold labels"
      fingerprint: 7dab9b6a
- [x] SC-2854: Ready's depth is the larger of `readyCap`'s throughput cap and `board.readyFloor` when that key is set; with the key unset, depth is today's and board-ready prints one `UNSET: board.readyFloor` line, as the other unset board keys print (#3912, ADR-048) (behavioral)
      needs: test
      placement: Phase 11
      proved-by: test/board-ready-rule.test.ts "SC-2854 (#3912): Ready's depth has a floor at the lanes' total workers (board.readyFloor)"
      fingerprint: be1dd49e
- [x] SC-2855: `rungate upgrade <version>`, run in a consumer, sets the rungate pin in `package.json` and `bun.lock`, runs that version's `scaffold . --fix`, opens one pull request labelled `rungate-upgrade` that carries both changes, and files no issue; a version the registry does not serve is refused, and a run that cannot push prints UNMEASURED and names the missing credential (ADR-050) (behavioral)
      needs: test
      placement: Phase 12
      proved-by: test/rungate-upgrade.test.ts "SC-2855: opens one labelled pull request carrying the pin, the lock and the re-scaffold, and files no issue"
      fingerprint: da73d5ca
- [x] SC-2856: `rungate upgrade --check` prints the consumer's pin beside its channel's dist-tag; the channel is `latest`, or `next` when the consumer's committed config opts in; the line reads CURRENT, or BEHIND with the number of releases between, and an unreadable registry reads UNMEASURED (ADR-050) (behavioral)
      needs: test
      placement: Phase 12
      proved-by: test/rungate-upgrade-check.test.ts "SC-2856: upgrade --check reads the pin against its channel"
      fingerprint: 2abdc167
- [x] SC-2857: The generated Renovate rule for the rungate pin follows the consumer's channel, with no weekly schedule and no `minimumReleaseAge` for rungate, because a candidate's soak is its age gate; every other package keeps ADR-031's weekly policy (ADR-050; amends ADR-031 Decision 2) (behavioral)
      needs: test
      placement: Phase 12
      proved-by: test/scaffold-renovate-config.test.ts "SC-2857: the rungate pin's Renovate rule follows the consumer's channel and has no weekly window"
      fingerprint: 3bde5488
- [x] SC-2858: `scaffold --setup` lists `RUNGATE_UPGRADE_TOKEN` as a person step, read by name from the repository's secret list, and a consumer whose `rungate-upgrade.yml` would push nothing reads OWED, never `SETUP: nothing owed` (ADR-050) (behavioral)
      needs: test
      placement: Phase 12
      proved-by: test/setup-steps.test.ts "SC-2858: the upgrade token row — OWED while rungate-upgrade.yml would push nothing"
      fingerprint: 5ef7c229
- [ ] SC-2859: The next two rungate releases after 2026-12-21T10:25Z reach fleetglass's and asaCommandCenter's pins through `rungate upgrade` (SC-2855), with 0 bump issues filed by hand in that stretch; a stretch with no release reads UNMEASURED, never a pass (ADR-050; ADR-046) (behavioral)
      needs: run
      placement: Phase 12
