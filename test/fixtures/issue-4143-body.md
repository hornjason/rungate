Claim 5: The harness works on a repo that is not this one. ADR-050 says it serves Claim 5 first (its Context, :16). Jason answered the ADR's open questions on PR #4042. That PR merged at 685e96e10, and ADR-050 still lists the answered questions under "## Not decided here". SUCCESS.md still checks Claim 5 with a run that rungate's direct ship mode cannot produce.

His answer, as recorded:

Jason, 2026-12-08: "Pin PR auto-merges (Recommended)"

https://github.com/hornjason/rungate/pull/4042#issuecomment-7517397923

The question he answered: accept ADR-050's seven criterion texts as written, accept the ADR's Claim 5 check text, and exempt the rungate pin PR from ADR-031's "never auto-merged", so the pin PR merges itself once the consumer's required checks pass. He also kept SC-2858 and SC-2859.

Cannot be a comment: out-of-pr-diff. PR #4042 is merged, so the revision its shepherd was asked for cannot ride that diff. No open PR touches `docs/adr/ADR-050-engine-phase-12-a-consumer-runs-the-current-rungate.md` or `SUCCESS.md`'s Claim 5.

This is an ADR and criterion text, so Jason approves the PR (CODEOWNERS gives him `/docs/adr/`), and the record names the text as his.

Who writes it: `SUCCESS.md` is DA-owned (`CLAUDE.md` Rules, #296), and an agent running in a worktree never writes it. So this issue is the DA's, not a lane worker's. Decided by default. Reply to reverse.

The exemption is gated by #4080. #4080 (SC-2859) waits on Jason storing `RUNGATE_UPGRADE_TOKEN` in hornjason/asaCommandCenter and hornjason/fleetglass (https://github.com/hornjason/rungate/issues/4080#issuecomment-7535808698). Until he stores it, `rungate-upgrade.yml` pushes nothing (ADR-050 Context, row 3). So a Renovate pin PR that merges itself carries the pin only, with no re-scaffold.

Out of scope: any code, workflow or Renovate change. #4074 (SC-2855) and #4076 (SC-2857) carry those. ADR-031's own text (`docs/adr/ADR-031-dependencies-are-found-bumped-and-read-for-features.md:64` and `:76`, "never auto-merged") is in SC-2857's row files (ADR-050 :70), so #4076 carries it too.

## What happens today

At origin/main, in `docs/adr/ADR-050-engine-phase-12-a-consumer-runs-the-current-rungate.md`:

- Decision 4 (:38) already carries the exemption: "It also gains an exemption from ADR-031's "never auto-merged" — Jason, 2026-12-08 (PR #4042, "Pin PR auto-merges")". Its lead still reads "drafted by the helm, Jason accepts or edits". "## Not decided here" has no pin-PR bullet left, so that part of the answer is already placed.
- "## Not decided here" (:42-50) opens "These are questions for Jason; the ADR states them and does not answer them, except the one marked settled" (:44). It still holds three bullets that his answer settled:
  - :46, "**Claim 5's check needs new text.**", with the candidate sentence he accepted.
  - :47, "**Settled after review, not open — SC-2858 stays**".
  - :48, "**The criterion texts.** Accept, edit or drop each of SC-2855..SC-2859, CRC-B19 and CRC-C5."
- The Decisions list (:33-40) ends at Decision 6.

In `SUCCESS.md`:

- Claim 5 (:60) is checked at :61-62: "Check: a full run with `projectRoot !== harnessRoot`, on the monolith config layout, at a non-LIGHT ceremony tier." :62-63 continue: "Until that has happened, every claim about consumer support is untested."
- ADR-050 :46 says why the old check cannot be met: rungate's `ship.mode` is `direct` (`.claude/rules/ship-workflow.md`), so no consumer run can show it.

## What must become true

1. ADR-050's Decisions gain three entries, numbered after Decision 6. Each is attributed "Jason, 2026-12-08 (PR #4042 comment 7517397923)":
   - 7: SC-2855..SC-2859, CRC-B19 and CRC-C5 stand as written in "## Criteria" (:54-60). This moves from :48.
   - 8: SC-2858 stays. This moves from :47, with its reasoning kept.
   - 9: Claim 5's check is the candidate sentence from :46, and `SUCCESS.md` carries it. This moves from :46.
2. Decision 4's lead (:38) reads "drafted by the helm, accepted by Jason, 2026-12-08 (same comment)" in place of "Jason accepts or edits". Its exemption sentence stays as it is.
3. "## Not decided here" keeps only the "Not measured, and left to the row that needs it" bullet (:49) and the claims-table bullet (:50). Its opening line (:44) no longer calls them questions for Jason. Frontmatter `updated:` (:5) reads 2026-12-08. `status:` stays `accepted`, and Status, Criteria and the Decomposition table do not change.
4. `SUCCESS.md` Claim 5's `Check:` sentence (:61-62) is replaced by this text, quoted exactly from ADR-050 :46 and wrapped at the file's width with its three-space indent: Check: the two most recent rungate releases reached every consumer's pin through `rungate upgrade` with no hand-filed bump, and each consumer's own required checks passed on the resulting pull request.
5. The sentence after it, "Until that has happened, every claim about consumer support is untested.", stays. Frontmatter `updated:` (:5) reads 2026-12-08. Decided by default. Reply to reverse.

## Files this will change

- `docs/adr/ADR-050-engine-phase-12-a-consumer-runs-the-current-rungate.md:5` (`updated:`), `:33-40` (Decisions 7-9 appended after :40, and Decision 4's lead at :38) and `:42-50` ("Not decided here": :44, :46, :47 and :48).
- `SUCCESS.md:5` (`updated:`) and `:61-62` (Claim 5's `Check:` sentence).

## How we will know

- `bun test test/success-doc.test.ts test/adr-plan-agreement.test.ts test/adr-template.test.ts test/codeowners-adr.test.ts` passes. The repo-SUCCESS.md case (test/success-doc.test.ts:372) still finds Claim 5's `Check:` line.
- `git grep -n "projectRoot !== harnessRoot" -- SUCCESS.md docs/adr/ADR-050-engine-phase-12-a-consumer-runs-the-current-rungate.md` prints nothing.
- With its line breaks joined, `SUCCESS.md` Claim 5's `Check:` text matches ADR-050's Decision 9 sentence word for word.
- The PR's `closing-references` check is green, and the PR waits for Jason's CODEOWNERS approval.

