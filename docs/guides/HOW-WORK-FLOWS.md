---
doc-type: guide
governs: the order in which work reaches the board, for both spec work and everyday work
created: 2026-11-03
status: active
updated: 2026-11-03
---

# How work flows

Nineteen commands exist. `.claude/rules/commands-routing.md` lists them
**alphabetically**, which is the right shape for a reference and the wrong
shape for a person trying to get work onto the board. This file states the
**order**, and nothing else — no done-conditions, no plan. The plan is
`project-state.json`'s `goal`, `goals` and `stages` (AGENTS.md rule 10).

There are two paths. Most work is Path B.

---

## Path A — work that comes from a spec

Two artefacts are written by a **person** and reviewed in a diff. Four
commands are deterministic transforms over them. This split is the decision
in ADR-009: *a human-authored artefact in git → a deterministic transform →
live state*. An agent is never the transform.

```
  YOU write                           COMMAND transforms         GITHUB holds
  ─────────                           ──────────────────         ────────────
1 a spec, with a
  placement line per criterion
                                 2 →  plan-spec            →     milestones

3 an ADR with a
  decompose table
                                 4 →  plan-issues          →     issues
                                 5 →  plan-deps            →     blocked-by edges
                                 6 →  board-conformance    →     a verdict
```

### 1. Write the spec

```bash
bun bin/rungate.ts create-spec "title"
```

Creates the file with the required frontmatter. You then write the criteria
and — this is the part the later steps depend on — a **`placement:` line**
beneath each one saying which phase it belongs to, such as
`      placement: Phase 2` (ADR-026). A spec written before that keeps its
phases in an older *Phase placement* table, which is still read;
`plan-spec <spec.md> --convert-placement --write` moves it into lines.

### 2. Placements → milestones

```bash
bun bin/rungate.ts plan-spec <spec.md> \
  --repo <owner/name> --prefix <name> --write
```

Reads the placements and creates the milestones. `--prefix Pipeline` gives
`Pipeline Phase 0`, `Pipeline Phase 1`, and so on. **It writes no file.**
Without `--write` it reports and mutates nothing.

The prefix matters beyond naming: `phaseOf()` in `lib/board-mirror.ts`
extracts the phase number with `/\bPhase (\d+)\b/`, and everything
downstream that orders work reads that number.

### 3. Write the issue plan

A reviewed table in an ADR under `docs/adr/`, one row per issue. **This is
not generated.** It is the second place a person makes a judgement, and the
review of that diff is where the judgement is checked.

Three parser facts that are easy to get wrong:

- a `--decompose` row takes exactly **one** criterion
- `Files` and `Blocked by` cells split on **commas**
- an em dash (`—`) means none

### 4. Plan → issues

```bash
bun bin/rungate.ts plan-issues --decompose <plan.md> \
  --repo <owner/name> --write
```

Creates the issues. `--repair <plan.md>` is the other mode: it links and
demotes issues that already exist. A demotion removes **that issue's** edges
and only that issue's.

An issue opened after the board exists reaches it on its own. One that was
open before the board was made does not: none of DDB's 248 did (#2941).
`rungate board-init --write` adds every open issue the board lacks, except
what the update bot opened (#3248; see "Making the board" below).

### 5. Phase order → blocked-by edges

```bash
bun bin/rungate.ts plan-deps \
  --repo <owner/name> --milestone-prefix <name> --write
```

Writes GitHub's real issue dependencies, so that *what is next* is computed
rather than remembered.

`--milestone-prefix` is **required, and an absent one is a refusal** — the
command stops with *"`--milestone-prefix` is required"* and writes nothing.
The dry run is refused too, because the dry run is what you consult before
writing and an unscoped count is the misleading half. It used to derive across
every issue carrying any `Phase N` title, which sequences one spec's issues
against another's; #1730 turned that into the refusal, closing #1728.

`plan-deps` never removes an edge. Hand-authored dependencies that no
derivation can reproduce survive it.

### 6. Check it landed

```bash
bun bin/rungate.ts board-conformance
bun bin/rungate.ts board-conformance --list-readings
```

One command, one verdict. It exits non-zero while any reading is short.

---

## Path B — everyday work

Housekeeping, a reviewer's follow-up, something an agent noticed in a
consumer repository. **It has no spec, no criteria and no milestone, and
that is correct** — it is not a degraded Path A.

### File it

```bash
gh issue create --title "..." --label follow-up
```

Say what must become true, and **name the files it will change**. The files
are not decoration: they are what lets anything detect that two issues
cannot be worked in parallel.

### Say what blocks it, if anything

```bash
gh issue edit <N> --add-blocked-by <M>
```

Most everyday work is blocked by nothing, and leaving it empty is the
correct answer — an empty `blocked by` is what puts an issue in the pickable
set. Do not invent an ordering to make the board look tidier.

### Pick it up

```bash
gh issue list --search "is:open -is:blocked no:assignee"
gh issue edit <N> --add-assignee @me
```

`-is:blocked` is computed by GitHub at query time, from live data. **It
cannot go stale**, it needs nothing running, and it does not care whether an
issue has a milestone. This is the one question an agent should ask before
starting anything.

Assigning yourself is the claim. The issue tracker is the only registry
every session can see; a claim anywhere else is not a claim.

---

## Making the board

`rungate board-init --write` makes the project board every command above
reads, so nobody builds one by hand (ADR-023). It creates a project linked to
the repository, or adopts the one `board.id` names. It gives the project the
six lanes (Backlog, Ready, In progress, In review, Done, Cancelled), a Criteria
text field and a board view. It deletes GitHub's "Item closed" and "Pull
request linked to issue" automations, because `board-flow` owns those
moves, and its "Auto-add to project" automation when that is on and the board links only this repository (a shared board keeps it: `board-intake` covers one repository), because its
filter cannot exclude the update bot and `board-intake` is the one producer
of items opened from then on (#3280). GitHub's API can only delete a
workflow, so undoing it means recreating the automation, filter included, on
the board's Workflows page. An open pull request that predates the board is
not backfilled by anything; add it by hand. It puts every open issue the board lacks on it, so a board made after
its issues is not empty (#2941). What the update bot (`renovate[bot]`) opened
stays off, and the run names it on a line of its own (#3248). Then it writes
`board.id` and `board.fields` into the config.

Run it without `--write` first to see what it would do, issue numbers
included. A second run changes nothing unless an issue opened, or left the
board, since the first; then it adds that issue, which makes a re-run the
remedy for an issue missing from the board. Anything it cannot create or read is UNMEASURED, and then no config is
written. The token needs the `project` scope.

---

## What updates itself, and what you run

The commands above run when you **change the plan** — the way a compiler runs
when you change source, not on a timer. Everything else is event-driven.

| Self-updating, nothing to run | Run once, when you decide something |
|---|---|
| issue opened → on the board | you write a spec → `plan-spec` |
| PR linked to issue → In progress | you write an issue plan → `plan-issues` |
| issue closed → Done | phases change → `plan-deps` |
| PR merged → Done | criteria change → `board-mirror` |
| `is:blocked` / `-is:blocked` | |

### Two things GitHub does not do

Neither has a built-in workflow, an official action, or a roadmap item;
GitHub's documented answer for both is a self-written Action driving
`updateProjectV2ItemFieldValue`, with a PAT or GitHub App because
`GITHUB_TOKEN` cannot write ProjectsV2.

- a blocker closing does **not** move the issues it unblocked to Ready
- assigning an issue does **not** set it to In progress

Until those exist, the Ready **column** reflects spec work only, and
`-is:blocked` is the answer for everything else.

---

## Why the Ready column and the pickable query are different

`isReady()` requires an issue to be unblocked and unassigned. Since ADR-021 a
phase orders the work and never gates it, and since ADR-035 an issue no phase
places is drawn too, after every placed one, so an issue nothing open blocks
may enter Ready up to the lane's depth.

**How Ready ranks** (SC-2741, ADR-021): `work-this-next` first. Then the
milestone's **due date**, earliest first and undated last. Then the engine
before the payload, then the lowest phase, then how many open issues each
unblocks, then the oldest. **To change focus, set or change a milestone's due
date on GitHub's milestone page**; that is the whole mechanism, and to focus a
whole spec you date its phases. Creating, editing or deleting a milestone
refills the lane, as an issue being labelled, milestoned or closed does.
`work-status` (which `/board` reads) prints the same order.

**Ready never holds two issues naming the same file** (SC-2786). A file is
taken when a claimed issue or a card already in Ready names it, an open pull
request changes it, or an issue picked earlier in the same fill names it. An
issue passed over keeps its place and is picked first once the file is free.

**An issue no phase milestone places is drawn after every placed one** (ADR-035,
SC-2831): no milestone, or a milestone with no `Phase <n>` in its title. It
enters Ready when nothing open blocks it, nobody is assigned, and it carries
neither `needs-criterion` nor `status-view`; those two hold an unplaced card
out, and `work-status` and `board-mirror --ready` name each one with its label.
Among unplaced cards the order is the milestone's due date, then how many open
issues each unblocks, then the lowest number, and `work-this-next` still ranks
first. To rank a set of unplaced work first, put it in a dated milestone whose title
has no phase, such as "Focus: hooks"; clearing that date drops the ranking (it never becomes the Focus line, which names a phase milestone only).
`work-status` lists the unplaced issues eligible for Ready, in the writer's order (a run moves only as many as the lane has free slots, skips file collisions, and leaves an issue not yet on the board until `board-init --write` adds it), and
`board-mirror --ready` prints the milestone of each card it moves, or holds, as "unplaced" when
none places it.

**Do not give a triage milestone a `Phase <n>` name to make it score.** It
would match `phaseOf`, enter the frontier calculation, and redden every
board-conformance reading.

Two lanes, and they answer different questions:

| | answers | mechanism |
|---|---|---|
| the board's **Ready** column | what is the next spec work | `isReady`, ranked by due date, then phase (SC-2741) |
| `-is:blocked no:assignee` | what can anyone pick up | GitHub search, live |

---

## Related

- `.claude/rules/commands-routing.md` — every command, alphabetically
- `.claude/rules/parallel-sessions.md` — claiming, worktrees, merging
- `docs/adr/ADR-009-engine-goal-and-build-order.md` — why the transform is deterministic
- `docs/adr/ADR-003-spec-to-tracker-mapping.md` — which phase a criterion belongs to
- `docs/guides/AI-REVIEW.md` — the AI review on every pull request: what it needs, who pays, what it costs
