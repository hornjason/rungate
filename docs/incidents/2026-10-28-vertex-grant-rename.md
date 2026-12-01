---
doc-type: reference
status: active
updated: 2026-12-01
---

# The rename to hornjason/rungate removed the AI review's Vertex access

| | |
|---|---|
| Found | 2026-10-28, by AI Review run 40779361533 failing on #1645's branch (`rg/repo-rename`), created 22:21:39Z |
| Caused by | No pull request. The repository was renamed from `hornjason/pai-harness` to `hornjason/rungate` in GitHub's settings on 2026-10-28 |
| Fixed by | #1646, fix-forward: a grant for the new name was added outside the tree. The pull request itself changed a comment, merged 2026-10-28T23:17:03Z |
| Case row | None. `evals/incident-cases/README.md` admits only a defect a merged pull request introduced, and no pull request carried this change |

## What broke

The AI review authenticates to Vertex through Workload Identity Federation,
and two settings decide whether that works. #1646's commit message records
how each was scoped. The provider's attribute condition was
`assertion.repository_owner == 'hornjason'`. It is keyed on the owner, so
the rename did not touch it, the token exchange kept succeeding, and the
`auth` step stayed green. The IAM grant was
`attribute.repository/hornjason/pai-harness`. It is keyed on the repository,
and GitHub's `repository` claim follows the current name. So after the
rename, the identity the job exchanged for held no `roles/aiplatform.user`.

The cost was a review job that could not review, and a wrong diagnosis. The
failed run's annotation said the action's turn accounting had gone past
`--max-turns 80`. #1646 records that the review step started at 22:21:54
and the reporting step fired at 22:22:12, an upper bound of 18 seconds.
An 80-turn run cannot finish in 18 seconds, so the annotation's cause was
impossible. The duration is what pointed at the grant.

## Which layer should have caught it

**Layer 6/7 — merge, release, detection.** No earlier layer could have seen
it. Layers 1, 2, 3 and 5 each read a pull request's diff, and the rename
made no diff: it was a settings change, and the grant it broke lives in a
cloud project, not in the tree. The first layer able to see it was
detection, meaning the AI review job itself on its next run.

## Why it did not

It half did. Detection fired: #1646 opened at 22:46:49Z, 25 minutes after
the failing run was created. But the failing job named the wrong cause. The workflow that failed was the trial reviewer,
`.github/workflows/claude-review.yml`. Its failure annotation named a turn
overrun, which the run's own 18 seconds rule out. The job had no way to
read the grant, and nothing in it said to check the grant first until
#1646 added that comment.

## What changes at that layer

- #1646 added the new repository's grant beside the old one, and wrote in
  the workflow's comment that a job dying in seconds means checking the
  grant first.
- #2637 deleted the trial reviewer, so the annotation that named the wrong
  cause no longer runs. In the generated `ai-review` job
  (`lib/scaffold/ai-review-step.ts`), the failure text names the
  turn-accounting cause only when the execution file reports a successful
  result. Any other failure says it does not know the cause and says what
  to read.
- This pull request (#1666) names the grant as a risky path outside the
  tree, in `.claude/rules/incident-cases.md`, so the next rename has a list
  that says to look at it.
- Still open: nothing reads the IAM binding and compares it with the
  current repository name. The grant is checked only when a review fails.

## Was it on a risky path

Yes, but not on one the tree can see. The job that failed was under
`.github/workflows/`, the floor `lib/risk-tier.ts` already treats as high
risk. The change that broke it was the rename, and the list had no line
for settings outside the tree keyed on the repository's name. The list in
`.claude/rules/incident-cases.md` now names the Vertex grant for that
reason.
