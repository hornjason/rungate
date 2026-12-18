---
doc-type: reference
governs: the notes list an AI-review reply of Noted appends to — edge cases answered and not acted on
status: active
updated: 2026-12-16
---

# Review notes

The edge cases and low findings an AI review raised that a person answered
**Noted** (#4815, CRC-M6). Each line is one answered thread: the pull request,
the file and line, and one sentence. A `Noted` reply files no issue, adds no
`## Follow-ups` line and costs no push of its own; `bun bin/rungate.ts ai-review-reply`
appends the line here. A line written after a PR's last push is lost when it merges, so the
reply on the merged PR is the record and this list is rebuilt from it: `ai-review-reply --repo <owner/name> --sync-notes --since <date>`
adds every missing line from the PRs whose review comments changed since that date (#4832). A merged PR's Noted reply is on
this list only once a sweep that reached it has been committed: until then the list is short of it.

The weekly review is meant to read this list; that reader is not built yet (#4815 follow-up). A line that recurs, or that turns out to
matter, becomes a card there by a person's choice, never automatically.

- PR #4854 lib/closing-reference-audit.ts:324 — Advisory edge case: 'Part of issue #N' is not the phrase the issue (#4846) names; the reader matches 'Part of #N' like 'Refs #N' does. Widening the wording is a later change.
- PR #4854 lib/closing-reference-audit.ts:849 — Advisory wording: the message quotes each body phrase the closing-keyword pattern reads for the number, so the author sees which sentence to reword. No push for an advisory finding.
