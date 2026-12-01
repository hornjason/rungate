---
doc-type: reference
status: active
updated: 2026-12-01
---

# The rename to hornjason/rungate removed the AI review's Vertex access

| | |
|---|---|
| Found | 2026-10-28, by AI Review run 40779361533 (`.github/workflows/ai-review.yml`) failing on #1645's branch `rg/repo-rename`, created 22:21:39Z |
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
run's annotations read `Claude result reported subtype success with
is_error:true`, and the job's own warning blamed the action's turn
accounting and said to raise `--max-turns 80`. #1646 records that the review
step started at 22:21:54 and the reporting step fired at 22:22:12, an upper
bound of 18 seconds. An 80-turn run cannot finish in 18 seconds, so the
warning's cause was impossible. The duration is what pointed at the grant.

#1645 merged at 22:42:09Z under the `ai-review-override` label, which waives
the check. #1646 opened at 22:46:49Z and named the real cause.

## Which layer should have caught it

**Layer 6/7 — merge, release, detection.** No earlier layer could have seen
the cause. Layers 1, 2, 3 and 5 each read a pull request's diff, and the
rename made no diff: it was a settings change, and the grant it broke lives
in a cloud project, not in the tree. What broke was the AI review job
itself, so the layer that could catch it was detection: the job reporting
its own failure on the next pull request it ran on. The first signal did
arrive on a pull request, #1645, before that pull request merged, but as a
failure of the review job rather than a finding about #1645's diff.

## Why it did not

It half did. Detection fired: run 40779361533 failed, and #1646 opened 25
minutes after that run was created. But the job named the wrong cause. The
generated `ai-review` job picks its failure text by grepping the execution
file for `"subtype": "success"`, and on a match it says the action rejected
a completed run for its turn count. The action's
turn check also requires `is_error` to be false, and the grep does not read
`is_error`. A denied Vertex call reported `subtype success` with
`is_error: true`, so it got the turn-budget text. The job had no way to read
the grant, and its text sent the reader to the wrong lever.

## What changes at that layer

- #1646 added the new repository's grant beside the old one. It also wrote,
  in a comment, that a job dying in seconds means checking the grant first.
  That comment went into `.github/workflows/claude-review.yml`, the trial
  reviewer, not the `ai-review` job that failed. #2637 later deleted that workflow and the
  comment with it.
- This pull request (#1666) names the grant as a risky path outside the
  tree, in `.claude/rules/incident-cases.md`, so the next rename has a list
  that says to look at it.
- Still open: the route that blamed the turn budget is unchanged. The grep in
  `lib/scaffold/ai-review-step.ts` still reads `subtype` without `is_error`,
  and `.github/workflows/ai-review.yml` carries it. #3240 is the fix.
- Still open: nothing reads the IAM binding and compares it with the current
  repository name. The grant is checked only when a review fails.

## Was it on a risky path

Yes, but not on one the tree can see. The job that failed is under
`.github/workflows/`, the floor `lib/risk-tier.ts` already treats as high
risk, and the text that misnamed the cause is written by `lib/scaffold/`.
The change that broke it was the rename, and the list had no line for
settings outside the tree keyed on the repository's name. The list in
`.claude/rules/incident-cases.md` now names the Vertex grant for that
reason.
