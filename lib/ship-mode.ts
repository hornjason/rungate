/**
 * Whether this project ships through the harness, and the rule that says so (#911).
 *
 * `.claude/rules/ship-workflow.md` is generated, and until this module existed
 * its text was a constant: *"All implementation work must go through the ship
 * workflow — never spawn agents directly."* Jason decided on 2026-10-19,
 * reconfirmed on 2026-10-21, to bypass the harness until RunGate is stable —
 * so every agent working under that decision read a repo rule contradicting
 * its instructions, and had no way to tell a live policy from a stale one.
 * One did exactly the right thing: it shipped as instructed and closed its
 * report flagging the conflict, because nothing in the tree could resolve it.
 *
 * Editing the consumer's copy is not a fix. The file carries a
 * `generated-sha` and `decideRuleWrite` rewrites it on the next re-scaffold,
 * so the decision has to be declared where the generator reads it.
 *
 * ## Why the refusal lives here and not in the zod schema
 *
 * The obvious place to reject `"mode": "dierct"` is `ProjectHarnessSchema`,
 * as `z.enum(["direct"])`. That is the wrong place, and the reason
 * is the one `.claude/rules/config-access.md` names: `lib/scanner.ts`'s
 * `loadHarnessConfig` wraps its read in `catch {}` and returns `null`. A zod
 * throw from a typo'd mode would be swallowed there and read as *no config*,
 * which resolves to the default — **a typo that silently reads as no
 * declaration is precisely the failure #911 exists to stop.** So `ShipSchema`
 * takes `mode` as a plain string and this module is the single decider, with
 * a message that names the offending value and the modes that exist.
 */

import { RUNGATE_CONFIG_RELATIVE_PATH } from "./config-loader";

/**
 * The declared ship modes. One, and no silent fallback.
 *
 * ADR-051 (2026-12-08) retired the ship pipeline and with it the `"harness"`
 * mode. A config that still says `"harness"` is refused by name (see
 * `resolveShipPolicy`), never read as `"direct"`.
 */
export const SHIP_MODES = ["direct"] as const;

export type ShipMode = (typeof SHIP_MODES)[number];

/** What a project with no `ship` block gets: the only mode there is (ADR-051). */
export const DEFAULT_SHIP_MODE: ShipMode = "direct";

/** The day the pipeline was retired, and so the `since` an absent `ship` block reads. */
export const PIPELINE_RETIRED_ON = "2026-12-08";

/** The `reason` an absent `ship` block reads. */
export const PIPELINE_RETIRED_REASON = "the ship pipeline was retired by ADR-051";

export interface ShipPolicy {
  mode: ShipMode;
  /** The day the project went direct, `YYYY-MM-DD`. */
  since: string;
  /** Why, in the project's own words. */
  reason: string;
  /**
   * True when the project wrote no `ship` block, so `since` and `reason` are
   * ours and not a declaration it made. Anything that is earned by declaring
   * `direct` (the filing allowance) must not be earned by this.
   */
  implied?: boolean;
}

/** Thrown rather than defaulted. A config that says something unreadable is not a config that says nothing. */
export class ShipModeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ShipModeError";
  }
}

/**
 * The config file NAMED, never read — every refusal and the generated rule
 * tell the reader where to go and fix it. Taken from `lib/config-loader.ts`
 * rather than written as a literal, per `.claude/rules/config-access.md`:
 * that constant is exported for exactly this, and a literal here is a
 * CONFIG-1 violation whether or not anything opens the file.
 */
const CONFIG_PATH = RUNGATE_CONFIG_RELATIVE_PATH;
const SINCE_FORMAT = /^\d{4}-\d{2}-\d{2}$/;

/**
 * A real calendar date, not only the shape of one (#2944): `2026-02-31` has
 * the shape and names no day. Read back through UTC, a day that does not
 * exist rolls over into another month and no longer matches what was written.
 * `setUTCFullYear` rather than `Date.UTC`, which reads years 0 to 99 as 1900
 * to 1999 and so refused a real day there (review of #2956).
 */
function isCalendarDate(value: string): boolean {
  if (!SINCE_FORMAT.test(value)) return false;
  const [y, m, d] = value.split("-").map(Number) as [number, number, number];
  const t = new Date(0);
  t.setUTCFullYear(y, m - 1, d);
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
}

function refuse(detail: string): never {
  throw new ShipModeError(`REFUSED: ${CONFIG_PATH} declares an unusable \`ship\` block — ${detail}`);
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/**
 * Resolve the project's ship policy from its loaded harness config.
 *
 * Takes the already-loaded config rather than a project root, because
 * `.claude/rules/config-access.md` puts every read of the config file behind
 * `lib/config-loader.ts` and the scan has already done it.
 *
 * A `ship` block that is present and unreadable REFUSES. Absent is the only
 * thing that defaults, and it defaults to the behaviour that existed before
 * this module.
 */
export function resolveShipPolicy(harnessConfig: Record<string, unknown> | null | undefined): ShipPolicy {
  const raw = harnessConfig?.ship;
  if (raw === undefined || raw === null) {
    return { mode: DEFAULT_SHIP_MODE, since: PIPELINE_RETIRED_ON, reason: PIPELINE_RETIRED_REASON, implied: true };
  }

  if (typeof raw !== "object" || Array.isArray(raw)) {
    refuse(`\`ship\` must be an object, got ${Array.isArray(raw) ? "an array" : typeof raw}`);
  }

  const block = raw as Record<string, unknown>;
  const mode = block.mode;

  if (mode === undefined) {
    refuse(
      `it declares no \`mode\`. Write one of ${SHIP_MODES.map(m => `"${m}"`).join(", ")}, ` +
        `or delete the block to get "${DEFAULT_SHIP_MODE}"`,
    );
  }

  if (mode === "harness") {
    refuse(
      `\`ship.mode\` is "harness", a mode ADR-051 retired on ${PIPELINE_RETIRED_ON} along with the ship pipeline it ran. ` +
        `This is NOT read as "direct" on purpose: set \`ship.mode\` to "direct" with a \`since\` and a \`reason\`, ` +
        `or delete the \`ship\` block to get "${DEFAULT_SHIP_MODE}"`,
    );
  }

  if (!(SHIP_MODES as readonly unknown[]).includes(mode)) {
    refuse(
      `\`ship.mode\` is ${JSON.stringify(mode)}, which is not a ship mode. ` +
        `Valid modes: ${SHIP_MODES.map(m => `"${m}"`).join(", ")}. ` +
        `This is NOT defaulted to "${DEFAULT_SHIP_MODE}" on purpose — a typo that silently ` +
        `reads as no declaration is the defect #911 exists to stop`,
    );
  }

  // "direct" without a date and a reason is the bare permission #911 says the
  // next agent re-litigates. The whole defect being fixed is an agent unable
  // to tell a current decision from a stale one, so the two facts that make
  // it current are required rather than optional.
  const { since, reason } = block;
  if (!nonEmptyString(since)) {
    refuse(
      `\`ship.mode\` is "direct" but \`ship.since\` is ${JSON.stringify(since ?? null)}. ` +
        `A direct-ship declaration must say when it was taken, as "YYYY-MM-DD" — ` +
        `a rule with no date reads as sloppiness and gets re-litigated`,
    );
  }
  if (!SINCE_FORMAT.test(since)) {
    refuse(`\`ship.since\` is ${JSON.stringify(since)}, which is not a "YYYY-MM-DD" date`);
  }
  if (!isCalendarDate(since)) {
    refuse(`\`ship.since\` is ${JSON.stringify(since)}, which has the "YYYY-MM-DD" shape but is not a calendar date`);
  }
  if (!nonEmptyString(reason)) {
    refuse(
      `\`ship.mode\` is "direct" but \`ship.reason\` is ${JSON.stringify(reason ?? null)}. ` +
        `A direct-ship declaration must say why, so the next agent can tell a current ` +
        `decision from a stale one`,
    );
  }

  return { mode: "direct", since, reason };
}

/**
 * The generated body of `.claude/rules/ship-workflow.md`.
 *
 * One binding, so there is one thing to mutate. The `"harness"` arm that
 * once sat beside this one (#911) went with the ship pipeline it described
 * (ADR-051, 2026-12-08).
 */
export function shipWorkflowRule(policy: ShipPolicy): string {
  // An implied policy is the default a project gets with no `ship` block. Its date and
  // reason are the harness's own retirement, not this project's, so the baseline
  // body states the mode and leaves them out (SC-1931).
  const sinceClause = policy.implied ? "" : ` as of ${policy.since}`;
  const sinceHeading = policy.implied ? "" : `, since ${policy.since}`;
  const statement = policy.implied
    ? "**This project is in direct-ship mode: the ship pipeline is retired.**"
    : `**This project is in direct-ship mode as of ${policy.since}: ${policy.reason}.**`;
  const answer = policy.implied
    ? "The mode above is the answer."
    : "The date\nand the reason above are the answer.";
  return `---
description: This project ships DIRECTLY${sinceClause} — do not route work through the ship workflow
---

## Direct-ship mode${sinceHeading}

${statement}

Shipping an issue without the ship workflow is the policy of this project, and
the only one there is: the ship workflow, its launch script and its skill are
retired, so there is nothing to call. If another document tells you to run
them, that document is out of date and this one is not: the mode is declared in
\`${CONFIG_PATH}\` under \`ship\` (or left to default), and this file is
generated from it, so a re-scaffold restates it rather than reverting it.

You do not need to escalate to ask whether the bypass is legitimate. ${answer}

## What to do instead

"Do not use the harness" is not an instruction you can follow. This is:

1. **Claim the issue on the tracker first** — \`gh issue edit <N> --add-assignee @me\`.
   An unclaimed issue is indistinguishable from an unstarted one.
2. **Work from a worktree cut off \`origin/main\`**, never from the project's
   primary checkout — another session is usually in it.
3. **Write the regression test first, and prove it can fail** before writing
   the fix. See \`.claude/rules/checks-must-be-able-to-fail.md\`.
4. **Run targeted tests**, not the whole suite — name the files your change
   touches. Paste the command and its verbatim output into the PR body in one fenced
   block, the command on its first line: \`closing-references\` looks for that block, and "tests
   pass" in prose is not evidence.
5. **Before the PR opens, commit, then have a fresh-context subagent review
   \`git diff origin/main...\`**, given only the diff and the issue. Write that
   command's output and the issue body to two files outside your checkout,
   under \`$TMPDIR\` (\`git diff origin/main... > "\${TMPDIR:-/tmp}/pre-pr-<N>.diff"\`,
   \`gh issue view <N> --json title,body > "\${TMPDIR:-/tmp}/pre-pr-<N>-issue.json"\`),
   and give the reviewer their two absolute paths to read, expanded
   (\`echo "\${TMPDIR:-/tmp}/pre-pr-<N>.diff"\`), not the variable. Paste neither into its
   prompt, so a large diff never fills both contexts, and write no \`$(cat …)\`
   in it: a prompt is not a shell, and the reviewer receives that text
   literally; and never ask it to run git in your checkout: an isolated reviewer
   is refused there and reviews blind. One that must run tests does so in its own worktree,
   after you push the branch and it fetches it. Put
   its findings in the PR body under the heading \`## Pre-PR review\` (what
   \`closing-references\` reads), or a line under that heading saying it
   found none; if you fix any, re-run step 4. Look for the regular expression
   that backtracks super-linearly (\`bun scripts/agent-test.ts\` reports it): nested or
   adjacent quantifiers over overlapping classes (\`\\s*,\\s*\`, \`(a|a)*\`, \`\\s+$\`) on input the
   code does not control; the fix is a character walk. Then open the
   PR and enable auto-merge. Review continues there, where it is durable and
   where CI already runs.
6. **Let the PR close the issue. Do not run \`gh issue close\` yourself.** Put
   \`Fixes #<N>\` in the PR BODY, naming the issue you claimed in step 1, and
   the merge closes it. A hand-typed close is attributed to nobody, so
   \`issue-audit.yml\` records the issue as closed with no ship record — the
   lane's own output becomes the audit's finding.

## There is no harness mode

The harness mode has been removed. A \`ship.mode\` of \`"harness"\` in
\`${CONFIG_PATH}\` is refused by name, and a project with no \`ship\` block
reads as this one.
`;
}
