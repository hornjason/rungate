---
description: The harness-mode launch-base check, moved verbatim out of `.claude/rules/ship-workflow.md`'s project-owned section to give the instruction surface headroom (#3145)
doc-type: reference
status: active
owner: jason
updated: 2026-11-30
---

# Ship workflow — check the launch base first (harness mode)

Moved verbatim from `.claude/rules/ship-workflow.md` (#3145), which loads on
every turn and keeps a one-line pointer here. Two phrases below still read
from that file: "here" in the first sentence is that file, and "the mode
above" is its mode section at the top (today `## Direct-ship mode`), which is
generated from `ship` in `.claude/rungate/config.json`. Read that section for
whether the harness is in use. Read this before a `Skill("ship-issue")` run.

## Project-owned: when the harness IS in use, check the launch base first

Kept here through the direct-ship period because it is the harness rule that
is hardest to rediscover. It applies to a `Skill("ship-issue")` run, which this
project is not doing right now — see the mode above.

```bash
bun scripts/check-launch-base.ts --project-root "$PROJECT_ROOT"
```

**Why, in one fact: `opts.cwd` does not pin worktree creation.**
`workflows/ship.js:1235` has set `opts.cwd = PROJECT_ROOT` for every
worktree-isolated spawn since 2026-09-23, with no bypass. The agent runtime
resolves `isolation: 'worktree'` against the SESSION's current directory and
applies `opts.cwd` to the spawned agent afterwards, so the pin cannot
prevent the worktree being cut from the wrong place. Rungate passes the
explicit argument and is overridden (#644).

Two things go wrong, and the quiet one is worse:

- cwd is not a git repository — the run dies at the first isolated spawn
  with `WorktreeIsolationError: … not in a git repository`, a message about
  the session's directory that names neither it nor the session, and
  recommends `WorktreeCreate` hooks that are irrelevant.
- cwd IS a git repository, in another project or on another branch —
  **nothing fails.** The run cuts its worktrees from somebody else's tree
  and succeeds onto the wrong base. Run `wf_5e3ed885-98c` landed a
  remediation agent in one consumer's repository while working an issue in
  another (#218), and it was found because the PR behaved oddly.

The second is why "same repository" is not enough: a shared primary parked
on `rungate/run-<issue>` (#640) is the same repository, a different tree.
The check reports `DIFFERENT_CHECKOUT` for exactly that, and
`SAME_CHECKOUT` is the only reading that clears — `UNMEASURED` refuses with
the rest, because a reading that could not be taken is not one that passed.

**This is now executed, and it is the run's first step.** It used to be a
documented step with nothing behind it: `workflows/ship.js` contained zero
references to the script, and an instruction nobody executes is not a rule
(`.claude/rules/config-access.md` says this about ADRs; it was true of this
line too).

`workflows/ship.js` runs it as the first step of the Goal phase, before the
issue is read and before any role agent — so before the first
worktree-isolated spawn, which is the decision being guarded. `SAME_CHECKOUT`
proceeds; every other reading ends the run at `LAUNCH_BASE_FAILED` through
`terminalFailure`, naming the reading. A reply that reported nothing is
`UNMEASURED` and refuses with the rest. ship.js decides none of this itself:
`lib/launch-base.ts` holds the one binding and ship.js restates its reading
(#644).

Running the command yourself before launching is still worth it — it is the
same reading, one agent spawn earlier, and it tells you to `cd` before the
run has spent anything.
