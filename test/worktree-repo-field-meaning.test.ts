import { describe, expect, test } from "bun:test";
import { worktreeIdentity } from "../lib/worktree-repo";

/**
 * #872 — `worktreeRepo` is a mechanical fact the harness asks an agent to
 * transcribe, and the agent transcribed the wrong one.
 *
 * Run `wf_8dfce214-9f4`, 17 agents, 0 errors. The agent ran the command as
 * its first tool call and printed the right answer:
 *
 *   https://github.com/hornjason/<consumer>.git
 *
 * and then filled the structured output with the PARENT CHECKOUT PATH:
 *
 *   "worktreeRepo": "/Users/jhorn/Projects/DailyBriefDashboard"
 *
 * `repoSlug` cannot read a filesystem path as `owner/name`, so the verdict
 * was `unreadable` and the run ended at IMPLEMENT_FAILED. ~100 minutes and
 * ~1.39M subagent tokens of correct, committed work never reached Quinn or
 * Rook. **The guard was right to refuse** — refusing an unreadable reading
 * is the whole of #218. The defect is upstream of it.
 *
 * ## Why this is a shape and not a slip
 *
 * At the moment the model fills the output it is looking at a bare key named
 * `worktreeRepo` with `{ type: 'string' }` and no description, beside a
 * `worktreePath` that makes a path salient. The prose defining the field
 * sits ~4,500 lines away in the prompt. Two honest readings of the name —
 * "the repo this worktree belongs to" and "what the command printed" — and
 * the schema, which is what the model reads, declares neither.
 *
 * ## What this file does and does NOT fix
 *
 * Stated plainly because the issue prefers a different fix and cannot have
 * it here. "Stop asking, read it with `git -C <path> remote get-url origin`"
 * is right, and `lib/worktree-repo.ts` already has `readWorktreeRemote`
 * doing exactly that. **`workflows/ship.js` cannot call it**: it has no
 * subprocess access in the Workflow sandbox (#69), and the reporting spawn
 * is Marcus itself, so reading it in-harness costs an extra agent per run.
 * That is a cost/architecture decision, not a bug fix.
 *
 * So this is the issue's own stated minimum, and it follows the pattern the
 * sibling field already established: `filesChanged` carries a `description`
 * AND a refusal, because — in that field's own comment — *"a description is
 * a request"*. The description moves the definition to where the model reads
 * it; the refusal is what makes the failure legible when it still goes wrong.
 *
 * #4210 deleted the cases that read `workflows/ship.js` (the schema
 * description, the prompt paragraph, the inlined copy and the absence of a
 * hand copy of the predicate): the ship pipeline is retired (ADR-051). The
 * library cases below stay.
 */

// ── When it still goes wrong, the refusal names the mistake ──────────────

describe("#872: a path-shaped reading is named as such", () => {
  const WT = "/Users/jhorn/Projects/DailyBriefDashboard/.claude/worktrees/wf_8dfce214-9f4-15";
  const PARENT = "/Users/jhorn/Projects/DailyBriefDashboard";

  test("AC-5: the measured reply, verbatim — refused, and the refusal says it is a path", () => {
    const got = worktreeIdentity(WT, "hornjason/asaCommandCenter", PARENT);
    // Still a refusal. This case is NOT "make it pass" — the reading really
    // is unusable, and #218's semantics are unchanged.
    expect(got.verdict, "an unreadable origin stopped being refused — #218 is weakened").toBe(
      "unreadable",
    );
    expect(got.refusal).toContain("owner/name");
    expect(
      got.refusal,
      "the refusal does not tell the reader the value was a filesystem path, which is the whole of #872",
    ).toMatch(/filesystem path/i);
    expect(
      got.refusal,
      "the refusal does not say what the field wanted instead",
    ).toContain("git remote get-url origin");
  });

  test("AC-6: a genuinely unreadable non-path keeps the plain refusal", () => {
    // The control. If every unreadable value were described as a path, the
    // new clause would carry no information — it would be the old message
    // with more words.
    const got = worktreeIdentity(WT, "hornjason/asaCommandCenter", "not a url at all");
    expect(got.verdict).toBe("unreadable");
    expect(
      got.refusal,
      "a value that is not a path was described as one",
    ).not.toMatch(/filesystem path/i);
  });

  test("AC-7: a real remote still matches, and a foreign one still mismatches", () => {
    // "Read it ourselves" must not be able to score as "stop checking", and
    // neither may a better error message. Both directions, one fixture pair.
    expect(
      worktreeIdentity(WT, "hornjason/asaCommandCenter", "https://github.com/hornjason/asaCommandCenter.git").verdict,
    ).toBe("match");
    const foreign = worktreeIdentity(WT, "hornjason/asaCommandCenter", "https://github.com/hornjason/pai-harness.git");
    expect(foreign.verdict).toBe("mismatch");
    expect(foreign.refusal).toContain("hornjason/pai-harness");
  });

  test("AC-8: a Windows-shaped path is a path too", () => {
    const got = worktreeIdentity(WT, "hornjason/pai-harness", "C:\\Users\\j\\Projects\\thing");
    expect(got.verdict).toBe("unreadable");
    expect(got.refusal).toMatch(/filesystem path/i);
  });

  test("AC-9: a relative path is NOT called a filesystem path", () => {
    // `owner/name` is itself two segments with a slash, so a rule that
    // called anything slash-shaped a path would describe a near-miss slug as
    // a directory. Only an absolute path is claimed.
    const got = worktreeIdentity(WT, "hornjason/pai-harness", "some/relative/thing/deeper");
    expect(got.verdict).toBe("unreadable");
    expect(got.refusal).not.toMatch(/filesystem path/i);
  });
});
