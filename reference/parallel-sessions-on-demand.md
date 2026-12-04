---
doc-type: reference
status: active
updated: 2026-12-04
---

# Parallel sessions: the rules read on demand

These sections were part of `.claude/rules/parallel-sessions.md` until #3676 moved them out: that rule loads at launch in every session, and each section below applies only when a session reserves a criterion id, tidies a worktree, or sends a report. The rule keeps the command and the one-line instruction for each and points here. "The reference file" below means `reference/parallel-sessions-worked-instances.md`.

## Reserve an SC block in the repository before you consume any id

```bash
# 1. add your entry to specs/sc-reservations.json in the PR that consumes the ids
# 2. then allocate out of it — the owner is your branch by default
bun scripts/create-sc.ts --spec specs/MY-SPEC.md --pattern file-exists --params '{...}'
```

Not "on main first": `enforce_admins` makes that unfollowable (#1506, ADR-015).
After merge the ids are in the taken set every allocator reads.

`specs/sc-reservations.json` is the registry. `lib/create-sc.ts` reads it and
treats every declared block as occupied: an owner with a block is handed the
lowest free id **inside** it, and an owner with no block is handed an id
**above** every block in the store. A store that is present and unreadable is a
**refusal**, not an empty reading — `{}` and `{"reservations": []}` are
different facts, and the `reservations` key is the control string that tells
them apart.

**Every path that consumes an id is an allocation, including the ones that do
not feel like one.** A renumber during a repair. A hand-written fixture id. A
block chosen by eyeballing headroom above the highest number you can see. If
you are going to write `SC-<N>` anywhere, reserve it first. On 2026-10-19 four
collisions landed in one day and in three of them the allocator was never run.

### The store holds three namespaces, and an entry must say which

| Namespace | Ids | Allocated by |
|---|---|---|
| `SC` | `SC-<N>` success criteria in `specs/` | `bun scripts/create-sc.ts` |
| `FG` | `FG-<N>` blocks in `test/issue-filing-gate.test.ts` | by hand |
| `AR` | `AR-<N>` blocks in `test/finding-arbiter.test.ts` | by hand |

`"namespace"` is optional and **absent means `SC`**, so every entry written
before #1363 keeps its exact meaning. Anything else must say so:

```json
{ "owner": "rg/my-branch", "from": 45, "to": 60, "namespace": "FG" }
```

**One owner may declare several blocks** — one per namespace, or two disjoint
blocks in the same namespace. The allocator walks them in declaration order
and refuses only when every one is spent (#1541). Do not suffix the owner to
keep them apart; the suffix is not a convention anything reads, and it hides
the second block from `reservationsFor`.

`FG` and `AR` have no allocator — every agent picks ids by eyeballing
headroom above the highest in the file, the third method above, so they
collide exactly the way SC ids do. The 2026-10-22 instance, in full:
`reference/parallel-sessions-worked-instances.md`.

Two rules follow from the field, both enforced by `lib/sc-reservations.ts`:

- **An unknown namespace refuses the whole store**, by name. The set is
  closed; adding a namespace is an edit to `RESERVATION_NAMESPACES` and a row
  in the table above. A store the allocator cannot fully understand is
  unreadable, not partially read.
- **Overlap is judged within a namespace, never across one.** `FG-45..60` and
  `SC-45..60` share their integers and claim nothing in common.

Re-reading `origin/main` at push time and renumbering is still worth doing,
but it is not a substitute: it makes a collision **cheap**, not impossible,
and it does nothing for two branches that push inside the same window.

**Delete your entry when your branch merges.** A block nobody prunes is
headroom nobody can use.

**Do not relax this because your branch looks clean.** The collision is only
visible in the union: each branch reads a floor that does not contain the
other's claim and is internally consistent, neither diff contains the other's
id, and the first observation is a red `main`. No reviewer and no CI run on
either PR can see it.

## Take the census before you tidy a worktree, and never run `git worktree prune`

```bash
bun scripts/worktree-census.ts --older-than 7d   # add --json for the full evidence
```

Four readings per worktree — a merged PR *at the commit it holds*, a `git
status` that was read and was empty, no process holding a file under it, and
nothing modified inside a declared age — and a worktree failing to produce any
one of them is **UNMEASURED, counted apart from ABANDONED**. It deletes
nothing. `scripts/worktree-sweep.ts`, started at SessionStart, removes the
ABANDONED rows only, never forced (#2022); everything else stays yours. What
the census of this machine's 173 worktrees found is in the reference file.

`git worktree prune` is not the safe half: it drops the registration of
**any** worktree whose directory is gone, not only yours (reference file).

## State the tree you measured, and re-read the tip before you send

```bash
bun scripts/report-provenance.ts                        # paste the block it prints
bun scripts/report-provenance.ts --expect-branch rg/N   # when the work is in a worktree
```

It exits non-zero when the branch has moved past the tree you measured.
That is the moment to re-measure, not to send.

### You are not necessarily in the tree you are working on

**Your working directory is where you were launched, not where your
worktree is.** If you reached your branch with `git -C /path/to/worktree`,
then every command that reads a directory instead of taking one — this
script with no `--project`, and `/security-review`, whose four git commands
run in your cwd — measures your *launch* directory. It will do so
correctly, silently, and with a confident verdict.

Pass `--expect-branch <your branch>` whenever the work is not in your cwd.
It refuses with `UNMEASURED: wrong tree`, naming both the directory it read
and the branch you meant.

**And do not build the obvious detector** — a populated `COMMITS` beside an
empty `DIFF CONTENT` is the normal case, not a contradiction. Why, and why
the skill is not where this gets fixed:
`reference/parallel-sessions-worked-instances.md` (#1348).

A report whose currency could not be established says so. "I could not
resolve the branch" is a thing worth writing down; silence reads as current.

## Read your baseline row before you read any mutation row

`.claude/rules/checks-must-be-able-to-fail.md` says this about a battery you
run yourself. It is worth repeating where cross-session reports live, because
a peer's battery is a battery you did not watch: a row of zeros with a
believable baseline is a finding, and a row of zeros with an empty or missing
baseline is an instrument that stopped reporting. Ask for the baseline when a
report does not carry one.
