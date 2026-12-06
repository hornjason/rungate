#!/usr/bin/env bun
/**
 * FilingIntentSettle.hook.ts — PostToolUse on Bash (#3821)
 *
 * SC-370 (HOOK-ARCHITECTURE-SPEC): Hook SC traceability
 * SC-371 (HOOK-ARCHITECTURE-SPEC): No hook exceeds 150 lines
 *
 * Thin trigger. VerifyPhaseLock reserves a filing allowance (an intent row)
 * in PreToolUse, before any sibling hook has decided. A `gh issue create` a
 * sibling denies never runs and fires no Post event, so its intent used to
 * hold a repository slot for 24 h. This hook records that a call RAN, by
 * `tool_use_id`, through `settleCommandIntents`; an intent that stays
 * unsettled past `ORPHAN_AFTER_MS` is one that never ran and stops counting
 * (see that constant for how it fails closed). FilingIntentRelease settles
 * the failures it keeps.
 *
 * Every Bash call also runs `recordHeartbeat`, which writes a proof-of-life row
 * at most once an hour so a ledger with no successful filing yet can still lapse
 * a denied intent. Only a settle or a written heartbeat leaves a record in
 * `hook-firings.jsonl`.
 */

import { parseHookInput } from './lib/utils';
import { readLedgerRows, recordAdjudication, recordHeartbeat, runIdFor, settleCommandIntents } from '../lib/issue-filing-gate';
import { errorFacts, recordHookFiring } from '../lib/hook-evidence';

const HOOK = 'FilingIntentSettle';

async function main() {
  const input = await parseHookInput();
  if (!input) process.exit(0);
  if (input.tool_name !== 'Bash') process.exit(0);

  const toolUseId = typeof input.tool_use_id === 'string' ? input.tool_use_id : null;
  try {
    const reading = settleCommandIntents(
      { toolUseId, event: 'PostToolUse' },
      { readLedger: () => readLedgerRows(), append: row => recordAdjudication(row) },
    );
    // Every Bash call keeps the proof fresh, so a fresh ledger's first denied create lapses too.
    const beat = recordHeartbeat({ readLedger: () => readLedgerRows(), append: row => recordAdjudication(row) }, runIdFor(process.cwd()).run);
    if (beat === 'WRITTEN') recordHookFiring(HOOK, 'heartbeat', { sessionId: input.session_id });
    if (reading.outcome === 'NO_INTENT') process.exit(0);
    recordHookFiring(HOOK, reading.outcome.toLowerCase(), {
      sessionId: input.session_id,
      toolUseId,
      ...(reading.outcome === 'SETTLED' ? { settled: reading.settled } : {}),
    });
  } catch (e) {
    // An unsettled intent stays counted until ORPHAN_AFTER_MS, then lapses only
    // if a settle row elsewhere proves this hook installed. Recorded, never raised.
    recordHookFiring(HOOK, 'settle-failed', { sessionId: input.session_id, toolUseId, ...errorFacts(e) });
  }
  process.exit(0);
}

main();
