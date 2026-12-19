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

- PR #4912 lib/closing-reference-audit.ts:817 — Noted under #4815 (edge-case finding, not high-impact): the behaviour is unchanged from main and the point is a comment/edge that blocks nothing on a real path today; it is listed for the notes list, not fixed in this PR. Part of: #N reading is main's behaviour under the Decisions option B ruling (issuecomment-7866394716); only the comment wording is off.
- PR #4912 lib/closing-reference-audit.ts:1 — Noted under #4815 (edge-case finding, not high-impact): the behaviour is unchanged from main and the point is a comment/edge that blocks nothing on a real path today; it is listed for the notes list, not fixed in this PR. Same point as the thread on :817: refsLinkedConflicts keeps reading Part of: #N per option B; wording of the comment only.
- PR #4912 lib/board-mirror.ts:448 — Noted under #4815 (edge-case finding, not high-impact): the behaviour is unchanged from main and the point is a comment/edge that blocks nothing on a real path today; it is listed for the notes list, not fixed in this PR. CRLF bodies are not written by any filer in lib; GitHub returns the issue body as the filer typed it.
- PR #4912 lib/board-mirror.ts:593 — Noted under #4815 (edge-case finding, not high-impact): the behaviour is unchanged from main and the point is a comment/edge that blocks nothing on a real path today; it is listed for the notes list, not fixed in this PR. The Serves-no-criterion declaration carries no ids, so a misread cannot name a wrong criterion (pre-PR review item 3).
- PR #4912 lib/board-mirror.ts:1 — Noted under #4815 (edge-case finding, not high-impact): the behaviour is unchanged from main and the point is a comment/edge that blocks nothing on a real path today; it is listed for the notes list, not fixed in this PR. Docblock placement only; no behaviour.
- PR #4912 lib/closing-reference-audit.ts:852 — Noted under #4815 (edge-case finding, not high-impact): the behaviour is unchanged from main and the point is a comment/edge that blocks nothing on a real path today; it is listed for the notes list, not fixed in this PR. The notice quotes a line of a PR body into a log line; it decides nothing and nothing reads it back. Escaping is listed for the notes list.
