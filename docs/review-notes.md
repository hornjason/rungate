---
doc-type: reference
governs: the notes list an AI-review reply of Noted appends to — edge cases answered and not acted on
status: active
updated: 2026-12-16
---

# Review notes

The edge cases and low findings an AI review raised that a person answered
**Noted** (#4815, CRC-M6). Each line is one answered thread: the pull request,
the file and line (written `path (line N)`, never `path.ts` and a colon, which the line-citation ratchet counts), and one sentence. A `Noted` reply files no issue, adds no
`## Follow-ups` line, costs no push of its own and writes nothing into the worktree (#4922). The
reply on the PR is the record and this list is rebuilt from it once the PR has merged: `ai-review-reply --repo <owner/name> --sync-notes --since <date>`
adds every missing line from the PRs whose review comments changed since that date (#4832). A merged PR's Noted reply is on
this list only once a sweep that reached it has been committed: until then the list is short of it.

The weekly review is meant to read this list; that reader is not built yet (#4815 follow-up). A line that recurs, or that turns out to
matter, becomes a card there by a person's choice, never automatically.

