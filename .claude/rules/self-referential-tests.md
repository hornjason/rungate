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

Some tests assert a property of **this repository** and go red when your change is
correct, in a file you never opened. Read this before you add a file, doc or
anchor, or rename anything.

**`DRIFT-3` forbids the escape hatch.** An entry added to
`.claude/conformity-allowlists.json` **fails the suite** (`lib/conformity.ts`
diffs it against `origin/main`): the only legal fix is to make something
genuinely reference the new file. A merged *removal* on main can redden a
branch that is behind: merge `origin/main` before you debug.

## Tier 1 — tripped by adding ANY ordinary file

| Check | Fires when | Fix |
|---|---|---|
| `HYGIENE-3` orphaned files | a new top-level file in `specs/`, `scripts/` or `prompts/` is referenced nowhere | make something reference it, **not** the allowlist |
| `HYGIENE-4` spec routing, `SC-1891` | a new `specs/*.md` | add a row to `.claude/rules/specs-routing.md` |
| `DRIFT-2` untested specs | a new `testable: true` spec no test names | name the spec in a test |
| `CLOSURE-1` / `CLOSURE-8` / `CLOSURE-14` | a published file imports, **`readFileSync`s**, or **tells the user to run** something outside `files[]` | add it to `package.json` `files[]` |
| `Cannot find module` from a `/tmp/…mutant…` path | a new **`import`** in a file a mutation battery copies into an `mkdtemp` | teach the copier to carry it, or keep the file import-free |

## Tier 2 — a hand-maintained list or number you must update

The constant is in the test file itself unless stated otherwise.

| Tripped by | Edit |
|---|---|
| a doc gaining or losing a `path:NNN` citation | `.claude/line-citation-ratchet.json` |
| a new direct `.claude/rungate.json` read | `.claude/config-access-ratchet.json` |
| ticking an SC with no coverage claim | `BANKED`, `test/ticked-sc-cover.test.ts` |
| ticking a `(behavioral)` SC | add `.claude/behavioral-ratchet/<ID>.json` (issue, date, `unmeasured: true`, reason); unticking deletes it |
| ticking or unticking ANY SC | `UNCLAIMED_RATCHET` **and** `CLAIMED_UNBINDABLE`, `test/sc-binding-split.test.ts` (equalities: a fall fails too) |
| an unqualified `SC-N` in a test | `CENSUS`, `test/sc-id-namespace.test.ts` |
| a new file the scaffold owns | `OWNED_FILES` in `lib/scaffold/owned-files.ts`; the table in `harness-managed.md` is generated from it, and a one-sided edit fails `test/scaffold-ownership.test.ts` |
| a new hook | its `SC-` comment, `.claude/rungate/hooks.json`, `specs/HOOK-ARCHITECTURE-SPEC.md`, `.claude/settings.json` |

The rarer Tier 2 rows (e.g. a `ship.js` anchor, a consumer NAME, a day stamp, a scratch dir, a `test/consumer-*.ts`, an undeclared writer) and Tier 3: `reference/self-referential-tests-worked-instances.md`, *Tier 2, the rarer rows*, *Tier 3*.

## What to run before you push

No bare full suite. Run your targeted paths **plus the census tests your change
can trip**, derived, not remembered:

```bash
bun scripts/census-routing.ts          # the `bun test …` line for YOUR diff
bun scripts/census-routing.ts --all    # every row, and what it routes to
```

`bun scripts/agent-test.ts` runs that line for you.

The rows are `CENSUS_TRIGGERS` in `scripts/census-routing.ts`; `--all` prints every one.

## If you are writing one of these

Say what to do in the failure message through **`remedyMessage` from
`lib/check-remedy.ts`**, and add a Tier 1 check's row to
`test/check-remedy.test.ts`.

**Cite a stable symbol, never a line number.**
