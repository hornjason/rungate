#!/usr/bin/env bun
/**
 * FilingIntentRelease.hook.ts — PostToolUseFailure on Bash (#3809)
 *
 * SC-370 (HOOK-ARCHITECTURE-SPEC): Hook SC traceability
 * SC-371 (HOOK-ARCHITECTURE-SPEC): No hook exceeds 150 lines
 *
 * Thin trigger. VerifyPhaseLock reserves a filing allowance (an intent row)
 * for each `gh issue create` it admits, and never learns whether the command
 * then filed anything. When the command fails — a missing `--body-file`, no
 * network, no auth — that intent would otherwise hold one of the repository's
 * daily filing slots for 24 h for an issue that does not exist. This hook
 * hands it back, by `tool_use_id`, through `releaseCommandIntents`, which owns
 * the decision (an issue URL in the output keeps it; an unreadable outcome
 * keeps it too — the cap fails closed).
 *
 * Only a command that matches a live intent is in population, and only those
 * leave a record in `hook-firings.jsonl`: this hook attaches to every failed
 * Bash call, and a record per call is a file nobody can read.
 */

import { parseHookInput } from './lib/utils';
import { readLedgerRows, recordAdjudication, releaseCommandIntents, settleCommandIntents } from '../lib/issue-filing-gate';
import { errorFacts, recordHookFiring } from '../lib/hook-evidence';

const HOOK = 'FilingIntentRelease';

async function main() {
  const input = await parseHookInput();
  if (!input) process.exit(0);
  if (input.tool_name !== 'Bash') process.exit(0);

  const toolUseId = typeof input.tool_use_id === 'string' ? input.tool_use_id : null;
  try {
    const reading = releaseCommandIntents(
      {
        toolUseId,
        // This hook is registered for PostToolUseFailure only; the event name
        // is read rather than assumed so a registration on PostToolUse too
        // cannot release a command that succeeded.
        failed: input.hook_event_name === 'PostToolUseFailure',
        interrupted: input.is_interrupt === true,
        output: typeof input.error === 'string' ? input.error : null,
        command: typeof input.tool_input?.command === 'string' ? input.tool_input.command : null,
      },
      { readLedger: () => readLedgerRows(), append: row => recordAdjudication(row) },
    );
    if (reading.outcome === 'NO_INTENT') process.exit(0);
    // #3821: a failure that ran and kept its intent still ran. Settle it, or it
    // would lapse as one that never did.
    if (reading.outcome === 'KEPT_FILED' || reading.outcome === 'KEPT_UNREADABLE') {
      settleCommandIntents({ toolUseId, event: 'PostToolUseFailure' }, { readLedger: () => readLedgerRows(), append: row => recordAdjudication(row) });
    }
    recordHookFiring(HOOK, reading.outcome.toLowerCase().replace(/_/g, '-'), {
      sessionId: input.session_id,
      toolUseId,
      ...(reading.outcome === 'RELEASED' ? { released: reading.released } : {}),
    });
  } catch (e) {
    // A failed release leaves the intent standing, which costs a slot until
    // the window ends — the direction a cap must fail. Recorded, never raised
    // as a tool error.
    recordHookFiring(HOOK, 'release-failed', { sessionId: input.session_id, toolUseId, ...errorFacts(e) });
  }
  process.exit(0);
}

main();
