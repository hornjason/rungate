---
doc-type: guide
governs: holding the AI review job's rungate commands at a chosen version with ci.reviewPin, rolling them back, and the drill that timed it
created: 2026-11-30
status: active
updated: 2026-11-30
---

# Rolling the AI reviewer back with `ci.reviewPin`

The generated `.github/workflows/ai-review.yml` runs rungate's own commands
with `bunx rungate@<version>`: the `plan-issues` dry run, the draft merge, the
threads poster and the findings adjudicator whose exit code is the check.
Without a pin, that version is the one that generated the workflow, so a
repository moves to a new reviewer the moment it re-scaffolds. `ci.reviewPin`
(#1665) separates the two.

## The one step

Set the key in the `ci` section of `.claude/rungate/config.json`
(`.claude/rungate.json` in the single-file layout), then re-scaffold with `--fix`:

```json
"ci": {
  "reviewPin": "0.8.48"
}
```

```bash
bunx rungate scaffold . --fix          # in this repository: bun bin/rungate.ts scaffold . --fix
```

Without `--fix` the scaffold only rehearses and writes nothing. To move
forward again, delete the key or set it to the newer version, and re-scaffold
the same way.

## Landing it

Commit the config and `ai-review.yml` together and merge them like any other
change. A pull request runs the `ai-review.yml` it carries, so the pull
request that sets the pin is already reviewed at the pinned version, and so is
every pull request after it merges. Moving forward again works the same way.

## What the key accepts

| Value | What the scaffold does |
|---|---|
| an exact version, `0.8.48` or `0.9.0-rc.1` | every `bunx rungate@` in `ai-review.yml` names it, and the header line under *as read from this consumer's config* says the pin and the generating version |
| no key | the generating version, and that header line says it substituted it |
| anything else: a range (`^0.8.48`), a dist-tag (`latest`), a `v` prefix, surrounding spaces, a number, `null` | stops with exit 1 and an error naming `ci.reviewPin`. It writes no workflow, though the scaffold steps that run before the workflows have already written their files |

The scaffold does not ask the registry whether the version exists. A pin no
release carries fails in the job, where `bunx` cannot resolve it, and the
check does not pass. Check it first with `npm view rungate versions`.

## What it does not roll back

- **The workflow text.** The steps, the reviewer's prompt, its model and its
  turn budget are written into `ai-review.yml` by the version that generated
  it, and the pin does not change them. A change to the prompt or the model is
  not undone by the pin. Undoing it means generating with the older version,
  `bunx rungate@<version> scaffold . --fix`, which rewrites every generated
  file, not only this workflow.
- **The other workflows.** Every other generated workflow that runs
  `bunx rungate@` still runs the generating version: `gates.yml`,
  `ai-review-unmeasured.yml`, `adr-accepted.yml`, `closing-references.yml`,
  `criterion-label.yml`, and the board and intake workflows.
- **Commands the older version lacks.** The pinned version runs the commands
  and arguments the newer workflow passes it. For the previous release the
  drill below checked that; before pinning further back, check that
  `bunx rungate@<version> --help` lists `ai-review-findings`,
  `ai-review-merge-drafts`, `ai-review-threads` and `plan-issues`, with the
  arguments the workflow passes.

## The drill

Run 2026-11-30T14:31:34Z in a scratch worktree of the #1665 branch, never
pushed. Its `lib/` tree was `4fa094424` (`git rev-parse <commit>:lib` on the
merged commit compares it). Script: the one step above, then the pinned
version's commands run the way the job runs them, from an empty directory.

| | |
|---|---|
| from | 0.8.49 (the generating version) |
| to | 0.8.48 (the previous release) |
| edit and `scaffold . --fix` | 2.8 s, exit 0 |
| `bunx rungate@` in `ai-review.yml` | 6 at 0.8.49 before, 6 at 0.8.48 after; 9 lines changed in that file and no other workflow. The scaffold also rewrote `CODE-MAP.md`, which differed from the generator's output before the edit |
| commands `rungate@0.8.48 --help` lists | all four above |
| `rungate@0.8.48 ai-review-findings` | clean payload: exit 0, `outcome: CLEAN`; blocking payload: exit 1, `outcome: BLOCKED` |
| edit to exercised | 5.4 s |
| forward again (delete the key, `scaffold . --fix`) | 2.2 s, `ai-review.yml` and the config back to the committed bytes |
| CI run id | none on the laptop; the GitHub run is recorded below |

**What the laptop drill does not show.** It ran on a laptop, and its times stop at
the regenerated file. The review run on GitHub at a pin is recorded below.

### On GitHub

Run 2026-12-01 on pull request #3310, head `e45a269e9`, the commit that added
`ci.reviewPin: "0.8.49"` to a generator at 0.8.51. The `ai-review` job on that
head ran every package command at the pin and none at the generating version.

| | |
|---|---|
| pull request | #3310 |
| from | 0.8.51 (the generating version) |
| to | 0.8.49 (two releases back; `--help` was not checked first, the run is the check: the job completed and posted a verdict) |
| CI run id | https://github.com/hornjason/rungate/actions/runs/46646891802 |
| `bunx rungate@` in the job log | 10 at 0.8.49, 0 at 0.8.51; read with `gh run view 46646891802 --log` |
| edit to verdict | 4.4 min, from the commit at 12:30:39Z to the ledger round at 12:35:03Z; the job itself took 4.2 min |

**What it does not show.** The run reported a verdict, so the pinned commands
accepted the arguments the 0.8.51 workflow passed them. It was one run, one
pair of versions, and the forward step (delete the key, `scaffold . --fix`) was
exercised on the laptop in the drill above, not on GitHub.
