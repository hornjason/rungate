#!/usr/bin/env bun
/**
 * IssueCloseGuard.hook.ts — PreToolUse on Bash
 *
 * SC-370 (HOOK-ARCHITECTURE-SPEC): Hook SC traceability
 * SC-371 (HOOK-ARCHITECTURE-SPEC): No hook exceeds 150 lines
 *
 * Blocks a close if ship-gate hasn't passed. Validates HMAC provenance on
 * PASS results, and comment templates on gh issue comment.
 *
 * ## This is a speed bump. It is not an authorization boundary. (#144)
 *
 * Read this before opening a security review against the parser below.
 * Deciding, from the TEXT of a Bash command, whether it will close an issue
 * means reimplementing shell quoting and expansion plus gh's flag parser.
 * Five review rounds on 2026-10-06 each found a real differential; a sixth
 * would too. `gh api -X PATCH repos/o/n/issues/23 -f state=closed` mentions
 * neither word it looks for, and neither does a wrapper script, an alias,
 * `xargs`, curl, or the web UI.
 *
 * **Jason's decision, 2026-10-08: Option C.** Kept, because it is fast and
 * has caught real mistakes — and reclassified to fast feedback. The control
 * is `scripts/audit-issue-closures.ts`, scheduled by
 * `.github/workflows/issue-audit.yml`, which reads the OUTCOME and so cannot
 * be bypassed by phrasing. A bypass found here is NOT a defect to file;
 * tightening the pattern is the loop #144 exists to end. See
 * specs/HARNESS-STANDARD.md § SC-833..836.
 */

import { parseHookInput, parseCloseTarget } from "./lib/utils";
import { shipGateDecision } from "../lib/close-wrap";
import { commentTemplateViolation, COMMENT_INVOCATION } from './lib/comment-template';
import { payloadEditRefusal } from '../lib/payload-edit-guard';
function block(reason: string): never {
  console.log(JSON.stringify({ decision: 'block', reason }));
  process.exit(0);
  throw new Error('unreachable');
}

// Rules live in hooks/lib/comment-template.ts — SC-371 caps this file at 150.
function validateCommentTemplate(command: string) {
  const violation = commentTemplateViolation(command);
  if (violation) block(violation);
}

async function main() {
  const input = await parseHookInput();
  if (!input || input.tool_name !== 'Bash') process.exit(0);
  const command = input.tool_input?.command || '';
  const editRefusal = await payloadEditRefusal(command); if (editRefusal) block(editRefusal); // #2713
  // A comment is template-checked, then the line is still read for a close
  // beside it (#4135): `gh issue comment 5 --body ok && gh issue close 23 ...`.
  const isComment = COMMENT_INVOCATION.test(command);
  if (isComment) validateCommentTemplate(command);

  // parseCloseTarget reports whether the command is simple enough to vet.
  // Anything unreadable is refused, not guessed: a guess here checks one
  // issue's labels and closes another's.
  const target = parseCloseTarget(command, process.env, isComment);
  if (target.kind === 'none') process.exit(0);
  if (target.kind === 'ambiguous') {
    block(`Cannot vet this close — ${target.reason}.`);
  }

  const issueNum = target.issue;

  // #143: the repo must come from the same parse result as the issue number,
  // and only from the closing segment. Do NOT infer it from the git remote —
  // PR #154 did and review found two bypasses. See HOOK-ARCHITECTURE-SPEC.
  if (!target.repo) {
    block(
      `Cannot close #${issueNum} — the command names no repository, so the guard cannot tell ` +
      // Deliberately no GH_REPO suggestion: the parser matches --repo/-R only,
      // so naming it here taught operators how to create the bypass.
      `which issue #${issueNum} is. Re-run it naming one: --repo owner/name.`,
    );
  }

  // The ship-gate decision (workflow state, HMAC, labels) lives in lib/close-wrap.ts, shared with the gh wrapper (#5425).
  const d = await shipGateDecision(command, issueNum, target.repo, false);
  if (d.block) block(d.block);
  if (d.stdout) console.log(d.stdout);
  if (d.stderr) console.error(d.stderr);
  process.exit(0);
}

main();
