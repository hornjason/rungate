---
description: Tests that assert a property about this repository itself — what trips them, and the exact file and line to edit when one goes red
paths:
  - "test/**"
  - "specs/**"
  - "lib/**"
  - "scripts/**"
  - "docs/**"
  - ".claude/rules/**"
  - "gates/**"
  - "hooks/**"
  - "bin/**"
  - "workflows/**"
  - ".github/**"
  - "prompts/**"
  - "config/**"
  - ".claude/*.json"
  - ".claude/rungate/**"
  - "package.json"
  - ".gitignore"
doc-type: reference
status: active
owner: jason
updated: 2026-10-21
---

## The shape

Some tests assert a property of **this repository**: a census of citations, a
list of files, a count of ticked criteria, two documents agreeing. They go red
when your change is correct, in a file you never opened, because the tree
moved. Read this before you add a file, doc or anchor, or rename anything.
Worked records: `reference/self-referential-tests-worked-instances.md`.

**`DRIFT-3` forbids the escape hatch.** An entry added to
`.claude/conformity-allowlists.json` **fails the suite** (`lib/conformity.ts`
diffs it against `origin/main`): for the orphan and untested-spec checks the
only legal fix is to make something genuinely reference the new file. It also
refuses entries main lacks, so another PR's merged *removal* can redden a
branch that is behind: merge `origin/main` before you debug.

## Tier 1 — tripped by adding ANY ordinary file

Each fails with a bare `expect(...).toEqual([])` and no guidance.

| Check | Fires when | Fix |
|---|---|---|
| `HYGIENE-3` orphaned files | a new top-level file in `specs/`, `scripts/` or `prompts/` is referenced nowhere | make something reference it, **not** the allowlist |
| `HYGIENE-4` spec routing, `SC-1891` | a new `specs/*.md` | add a row to `.claude/rules/specs-routing.md` |
| `DRIFT-2` untested specs | a new `testable: true` spec no test names | name the spec in a test |
| `CLOSURE-1` / `CLOSURE-8` / `CLOSURE-14` | a published file imports, **`readFileSync`s** (`join(import.meta.dir, "..")` counts), or **tells the user to run** something outside `files[]` | add it to `package.json` `files[]` |
| `Cannot find module` from a `/tmp/…mutant…` path | a new **`import`** in a file a mutation battery copies into an `mkdtemp` | teach the copier to carry it, or keep the file import-free (a mutant that fails to load is **green while witnessing nothing**) |

## Tier 2 — a hand-maintained list or number you must update

The constant is in the test file itself unless stated otherwise.

| Tripped by | Edit |
|---|---|
| a doc gaining or losing a `path:NNN` citation | `.claude/line-citation-ratchet.json` |
| a computed anchor cutting `ship.js`; a fixed `.slice(at, at + N)` in `test/` | a string literal; `structuralCut`, `lib/source-slice.ts`: no exemption list |
| a new direct `.claude/rungate.json` read | `.claude/config-access-ratchet.json` |
| ticking an SC with no coverage claim | `BANKED`, `test/ticked-sc-cover.test.ts` |
| ticking a `(behavioral)` SC | add `.claude/behavioral-ratchet/<ID>.json` (issue, date, `unmeasured: true`, reason); unticking deletes it (#3957) |
| ticking or unticking ANY SC | `UNCLAIMED_RATCHET` **and** `CLAIMED_UNBINDABLE`, `test/sc-binding-split.test.ts` (equalities: a fall fails too) |
| an unqualified `SC-N` in a test | `CENSUS`, `test/sc-id-namespace.test.ts` |
| a consumer's NAME in `lib/`,`gates/`,`scripts/` | remove the name; `CONSUMERS`, `test/anti.test.ts`, only shrinks |
| a gate check test with no assertion / a new one / a new matcher handler | `WARN_TIER_CHECKS` (`lib/gate-check-audit.ts`, reason over 80 chars) / `config/check-registry.json` / `config/matcher-registry.json` |
| a new file in `gates/` | `GATE_FILES`, `test/gate-contracts.test.ts` + per-gate SCs |
| a new file the scaffold owns | `OWNED_FILES` in `lib/scaffold/owned-files.ts`; the table in `harness-managed.md` is generated from it, and a one-sided edit fails `test/scaffold-ownership.test.ts` |
| a new hook | its `SC-` comment, `.claude/rungate/hooks.json`, `specs/HOOK-ARCHITECTURE-SPEC.md`, `.claude/settings.json` |

Rarer Tier 2 rows (a `test.todo`, a doc with no criteria, a prompt that reads a doc, a new MCP tool, a day stamp, a scratch dir, an opaque write site, a `test/consumer-*.ts`, an undeclared writer) and Tier 3, agreements that trip on housekeeping: `reference/self-referential-tests-worked-instances.md`, *Tier 2, the rarer rows* (#4598) and *Tier 3* (#3041).

## What to run before you push

No bare full suite: concurrent runs have killed this machine. Run your targeted
paths **plus the census tests your change can trip**, derived, not remembered:

```bash
bun scripts/census-routing.ts          # the `bun test …` line for YOUR diff
bun scripts/census-routing.ts --all    # every row, and what it routes to
```

It reads the diff, not the file list (#990), and its line already carries
`--timeout` (#4093); `bun scripts/agent-test.ts` reads it.

| what you did | what to run |
|---|---|
| added or renamed a file | `test/scaffold-conformity.test.ts` `test/package-closure.test.ts` `test/harness-fixed-point.test.ts` |
| added a doc, or edited one containing file:line citations | `test/line-citation-ratchet.test.ts` `test/agents-md-refs.test.ts` |
| edited any markdown outside test/fixtures/ | `test/prose-self-distance.test.ts` |
| added or edited CLAUDE.md, AGENTS.md or a .claude/rules/ doc | `test/rule-provenance.test.ts` `test/instruction-surface-budget.test.ts` `test/harness-fixed-point.test.ts` `test/commands-routed.test.ts` |
| added a test file | `test/sc-id-namespace.test.ts` `test/sc-fixture-namespace.test.ts` `test/scratch-paths-unique.test.ts` `test/scratch-cleanup.test.ts` `test/consumer-no-rebuild-delegation.test.ts` `test/ai-review-runner-shell-parity.test.ts` `test/unit/ambiguous-anchor.test.ts` `test/source-census.test.ts` `test/verify-title-check.test.ts` `test/census-routing.test.ts` `test/phase-0-collection-stability.test.ts` |
| added a /tmp/rungate- or rungate- scratch name in a test file | `test/phase-0-collection-stability.test.ts` |
| added a criterion id in test/, lib/, scripts/, gates/ | `test/sc-id-namespace.test.ts` `test/sc-fixture-namespace.test.ts` |
| added a criterion id in a test file | `test/ticked-sc-cover.test.ts` |
| added a file write where the write-site sweep looks | `test/spec-write-chokepoint.test.ts` |
| touched a test file that writes process.env | `test/late-env-spawn.test.ts` |
| changed a non-test .ts file in gates/, lib/ or scripts/ | `test/anti.test.ts` |
| touched specs/ | `test/agents-md-spec-listing.test.ts` `test/spec-requirements.test.ts` |
| added a specs/ file | `test/audit-specs.test.ts` `test/scanner.test.ts` |
| ticked or unticked an SC (ran sync-sc-status) | `test/sc-binding-split.test.ts` `test/ticked-sc-cover.test.ts` `test/behavioral-sc-ratchet.test.ts` `test/ticked-sc-absent-symbol.test.ts` `test/spec-evidence.test.ts` `test/conformity-sc-binding.test.ts` |
| touched a specs/ file that has a suite named after it | the suite named after it: `test/` + its basename lowercased + `.test.ts` |
| touched gates/, hooks/ or the scaffold | `test/gate-contracts.test.ts` `test/scaffold-ownership.test.ts` `test/hook-traceability.test.ts` |
| changed a generated workflow, or the scaffold source that emits one | every suite that calls a workflow emitter or reads the committed `.github/workflows` — `bun scripts/census-routing.ts` names them |
| touched config/ | `test/check-registry.test.ts` `test/matcher-registry-parity.test.ts` |
| wrote the DA-owned session state (project-state.json, PROJECT-STATE.md, SUCCESS.md) | `test/closing-keywords.test.ts` `test/project-state-currency.test.ts` `test/project-state-shape.test.ts` `test/update-project-state.test.ts` `test/success-doc.test.ts` `test/distribution-standing.test.ts` `test/rule-lifecycle-spec.test.ts` `test/check-state-claims.test.ts` |
| changed a key of the committed rungate config | every suite that reads the committed config and spells a key the diff changes — `bun scripts/census-routing.ts` names them |

Rendered from `CENSUS_TRIGGERS` (`scripts/census-routing.ts`), whose test
compares the two both ways. It enforces nothing (#1004).

## If you are writing one of these

Say what to do in the failure message through **`remedyMessage` from
`lib/check-remedy.ts`** (#813), and add a Tier 1 check's row to
`test/check-remedy.test.ts`. Related: `checks-must-be-able-to-fail.md`,
`claiming-sc-coverage.md`, `harness-managed.md`.

**Cite a stable symbol, never a line number.**
