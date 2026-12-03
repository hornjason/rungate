---
description: Classes of finding the AI reviewer keeps raising across pull requests, written here by the promote-review-repeats sink so the fix is at the source
paths:
  - "test/**"
  - "specs/**"
  - "docs/**"
doc-type: reference
status: active
owner: jason
updated: 2026-12-02
---

## Fix these at the source

The reviewer raised each class below in three or more different pull requests.
Before you push, look for the class in your own diff: a fix here means the next
review has nothing to say about it. The block between the markers is written by
`bun scripts/promote-review-repeats.ts --into .claude/rules/review-repeats.md --write <ledger>...`
(ledgers from `bun scripts/collect-review-ledgers.ts --out <dir>`); never edit it
by hand. A later window replaces it.


<!-- BEGIN REVIEW-REPEATS -->
- Fix at the source: "approach" kept recurring in review across 6 pull requests (#3310, #3332, #3333, #3336, #3357, #3382). (review:approach)
- Fix at the source: "doc-contradicts-code" kept recurring in review across 3 pull requests (#3312, #3339, #3382). (review:doc-contradicts-code)
- Fix at the source: "stale-doc-claim" kept recurring in review across 3 pull requests (#3332, #3383, #3397). (review:stale-doc-claim)
- Fix at the source: "stale-comment" kept recurring in review across 4 pull requests (#3313, #3332, #3364, #3383). (review:stale-comment)
- Fix at the source: "unfalsifiable-test" kept recurring in review across 8 pull requests (#3313, #3336, #3342, #3348, #3359, #3362, #3364, #3397). (review:unfalsifiable-test)
- Fix at the source: "claim-scope-gap" kept recurring in review across 3 pull requests (#3281, #3319, #3336). (review:claim-scope-gap)
- Fix at the source: "test-cannot-fail" kept recurring in review across 3 pull requests (#3336, #3348, #3359). (review:test-cannot-fail)
- Fix at the source: "approach-assessment" kept recurring in review across 7 pull requests (#3288, #3310, #3319, #3335, #3336, #3339, #3344). (review:approach-assessment)
- Fix at the source: "claim-code-gap" kept recurring in review across 9 pull requests (#3270, #3310, #3319, #3332, #3336, #3344, #3346, #3382, #3391). (review:claim-code-gap)
<!-- not counted: pull request 3310: the ledger may have dropped earlier rounds, which are not counted -->
<!-- not counted: pull request 3333: the ledger may have dropped earlier rounds, which are not counted -->
<!-- not counted: pull request 3346: the ledger may have dropped earlier rounds, which are not counted -->
<!-- not counted: pull request 3348: the ledger may have dropped earlier rounds, which are not counted -->
<!-- not counted: pull request 3382: the ledger may have dropped earlier rounds, which are not counted -->
<!-- END REVIEW-REPEATS -->
