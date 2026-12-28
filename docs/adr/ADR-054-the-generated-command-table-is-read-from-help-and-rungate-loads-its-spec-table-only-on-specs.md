---
doc-type: adr
status: accepted
created: 2026-12-28
updated: 2026-12-28
---

# ADR-054 — The generated command table is read from `--help`, and rungate loads its spec table only on specs

## Status

**Accepted, 2026-12-28.** Jason, 2026-12-28: "A" (https://github.com/hornjason/rungate/pull/5311#issuecomment-8167108012), on the helm's decision post; his merge of this pull request places the plan. The Decisions agent drafted this for the helm's outcome 2 on https://github.com/hornjason/fleetglass/issues/1979 ("Every session starts within its context budget, and each rule sits in the file it binds"). Decisions 1 to 3 stand as written, and everything under "Not decided here" stays open. ADR-054 was the next free number at rungate origin/main 044751170, and whoever opens the pull request re-checks it. The pull request opens as a draft. Jason worded both criteria on 2026-12-28 ("D2 A"); their ids are SC-2860 and SC-2861.

## Context

Everything below was measured on a scratch copy of rungate origin/main 044751170 with `bun scripts/check-instruction-surface.ts`, plus a per-file walk over the same globs and the same body bytes.

**1. Both rules are already path-scoped. What costs bytes is the files their globs match.** Neither loads at launch, which is 11,101 bytes. Both load on rungate's worst file, `lib/cli-commands.ts`, where path-scoped rules add 28,022 bytes:

| Rule | Body bytes | Globs | Files matched (of 2,263) |
|---|---|---|---|
| command routing rule | 6,077 | `bin/**`, the CLI registry file, `package.json`, `specs/**` | 41 |
| spec routing rule | 5,746 | `specs/**`, `lib/**`, `gates/**`, `hooks/**`, `scripts/**` | 671 |

A rungate shepherd starts with a 41,481-byte brief (fleetglass main a03f1ef1) and a 4,508-byte user CLAUDE.md. On the worst file it sits at 85,112 bytes against a 64,000 budget.

**2. The command table repeats a command.** Every consumer's AGENTS.md names every registered command at launch (`commandNamesLine`, #3676). `bun bin/rungate.ts --help` prints each command's summary and arguments on demand (16,986 bytes). The rule's table is the same `CLI_COMMANDS` summaries, and it loads whenever an agent touches the CLI, the package pin or any spec.

**3. In rungate, the spec table's load on code files repeats a launch step.** Step 2 of rungate's CLAUDE.md sends every session to "the Specs table in `.claude/rules/specs-routing.md`" before it writes code. A consumer has no such step. The golden-project fixture's AGENTS.md names no governing-spec step, and no lib or script file reads the universal-rules file's "Read docs before writing code" line any more.

**4. What governs these two rules today:**
- `lib/generators/agents-md.ts` writes both into every consumer. The spec rule's five globs are literal in its template. The command rule's globs are `COMMANDS_RULE_PATHS` (#3676).
- `specs/AGENTS-MD-TEMPLATE-SPEC.md`'s "Scoped Rules" table states the spec rule's tier and its five paths.
- SC-272 (ticked) requires the spec rule to contain the Spec, Governs and Testable table.
- SC-2817 (ticked, from ADR-028) is proved by `test/scaffold-feature-map.test.ts`, which reads a consumer's command rule for its `feature-map` row.
- No accepted ADR decision states either rule's scope or body. ADR-014 and ADR-031 name the command rule only in their decomposition file lists.
- Precedent: #3150 and #3676 changed scaffold-emitted scopes as plain issues, and #4266 added harness-only scopes (`HARNESS_RULE_SCOPES`).

This change needs an ADR because decision 1 changes what every consumer's agents read and moves a ticked criterion's proof, and decision 2 departs from a spec's table (AGENTS.md rule 9, step 2).

**5. Prototype.** The generator was changed: the command rule's body became a two-line pointer, and the spec rule's globs became `specs/**` only. In the prototype that second change applied to every consumer, not to the harness alone. Then `scaffold . --fix` ran. Among generated outputs, only the two rules and AGENTS.md changed, and `test/harness-fixed-point.test.ts` stayed green. Stacked on the companion card, #5307 (the census-table pointer and the config-access cut):

| | After the card | After the card and this ADR |
|---|---|---|
| Launch | 11,101 | 11,000 (AGENTS.md 6,684 to 6,583) |
| Path rules on the worst file | 23,889 (CLI registry file) | 17,694 (the scaffold conformity suite) |
| Peak | 34,990 | 28,694 |
| Path rules a session loads touching lib, scripts and test | 40,322 | 28,701 |
| Shepherd (brief + user CLAUDE.md + peak) | 80,979 | 74,683 |

Each lever alone barely moves the worst file. The command pointer alone gives 21,578 (`scripts/claim-files.ts`). Narrowing the spec rule alone gives 23,133 (`specs/sc-reservations.json`). Two cases went red on the prototype: SC-2817's "a consumer's scaffold routes the feature-map command", and #1309's "the shipped rule carries the generator's table verbatim" in `test/commands-routed.test.ts`.

**6. This ADR does not reach 64,000.** After both stages the shepherd is still 10,683 over.

## Decision

The command routing rule stops carrying the command table, in every consumer. It points to `--help`, and AGENTS.md's Commands line says that `--help` prints each command's summary. In rungate itself, the spec routing rule loads only on `specs/**`, and its table stays in the file, where CLAUDE.md's step 2 already sends every session. A consumer's spec routing rule keeps its five globs.

## Decisions

1. **The command table is read from `--help`, in every consumer. Proposed by the Decisions agent. Recommended.** The names stay at launch, so #1309's defect stays closed, and the summaries are one command away. The rule drops from 6,077 bytes to about 202 on its 41 files. SC-2817's proof moves from the rule's row to the help output or the AGENTS.md line, and the criterion text does not change.
2. **Rungate's own spec routing rule is scoped to `specs/**`, and a consumer's keeps its five globs. Proposed by the Decisions agent. Recommended.** This is a harness-only scope, the same shape as #4266. Rungate's CLAUDE.md step 2 is the launch trigger the consumer lacks. The table stays in the file, so SC-272 holds, and 5,746 bytes stop loading on 633 files (671 to 38). The alternative is to narrow every consumer and move the rule's first sentence into the generated AGENTS.md. It is not recommended now, because it adds a launch line to every consumer, which the D10 A freeze holds back.
3. **AGENTS-MD-TEMPLATE-SPEC's "Scoped Rules" table records the spec rule's harness scope beside its consumer scope. Proposed by the Decisions agent. Recommended.** The table describes the consumer template, and a harness-only scope it does not mention is a stale row.

## Not decided here

- The remaining 10,683 bytes. Two options: cut the shepherd brief to 30,798 bytes or under at this load, or narrow the rules on test files. Those are the check-failure rule (4,290), the self-referential-tests rule's remaining body (3,483), the claim-coverage rule (2,659) and the review-repeats block (2,434), which together load 12,866 bytes on 1,048 test files. A what-if with the check-failure and self-referential-tests bodies at 0 still leaves `specs/sc-reservations.json` at 13,775. This is the helm's call, on separate cards.
- Whether the size check should bill a session's union (28,701 after both stages) rather than the worst single file.
- Narrowing a consumer's spec routing rule (the alternative under decision 2).
- How #5301 (every mined rule scoped to the code it governs) applies to generated baseline rules.
- The criterion text, which is the owner's to word, and its placement in RULE-LIFECYCLE-AND-CONTEXT-BUDGET-SPEC once #5291 makes that spec active.

## Criteria

Jason worded both criteria on 2026-12-28 ("D2 A", https://github.com/hornjason/rungate/issues/5309#issuecomment-8165324582). Their ids are reserved with `bun scripts/create-sc.ts` and each line is in RULE-LIFECYCLE-AND-CONTEXT-BUDGET-SPEC. This section quotes those lines exactly, which closing-references checks.

- SC-2860: The generated command routing rule names `--help` and carries no command table, and every registered command stays named in the always-loaded surface. (behavioral)
- SC-2861: In this repository the spec routing rule loads only on `specs/**` and keeps its Spec, Governs and Testable table, while a consumer's copy keeps its five globs. (behavioral)

## Decomposition

There are two rows. Row 1 waits for the companion card, #5307. Both the card and row 1 lower `instructionSurface.budgetBytes`, which SC-2447 holds within 35% of the peak (47,237 or below after the card, 43,980 or below after row 1). Row 2 waits on row 1, because both change the generator and the budget again (38,737 or below after row 2).

| Criterion | Outcome | Files | Milestone | Blocked by |
|---|---|---|---|---|
| SC-2860 | The command routing rule points to the help output instead of carrying the command table | lib/generators/agents-md.ts, lib/cli-commands.ts, .claude/rules/commands-routing.md, AGENTS.md, test/commands-routed.test.ts, test/scaffold-feature-map.test.ts, .claude/rungate/config.json, test/instruction-surface-budget.test.ts | — | #5307 |
| SC-2861 | Rungate loads its own spec routing table only when a spec is touched | lib/generators/agents-md.ts, .claude/rules/specs-routing.md, specs/AGENTS-MD-TEMPLATE-SPEC.md, test/gen-agents-md.test.ts, .claude/rungate/config.json, test/instruction-surface-budget.test.ts | — | SC-2860 |
