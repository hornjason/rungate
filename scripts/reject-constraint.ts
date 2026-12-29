#!/usr/bin/env bun
/**
 * Reject a promoted rule for good (SC-1940).
 *
 * ```
 * bun scripts/reject-constraint.ts --rule "Never remove the legacy adapter" --source AGENTS.md:12 [--project <dir>]
 * ```
 *
 * A rule promoted by `promote-review-repeats` is keyed by its class hash, not by its text: pass
 * that key as `--hash <8 to 12 hex>` and `--rule` is only the label shown in the table.
 *
 * Writes the rule's hash to `reference/rejected-constraints.md` under the
 * project, the table `extract-constraints` and `promote-review-repeats` read,
 * so the rule is not mined or promoted again. Removing the rule from the file
 * that holds it is a separate edit: this command records the veto only.
 *
 * Exit 0: recorded, or already recorded. Exit 2: a missing or empty argument.
 */
import { KEY_PATTERN, rejectConstraint } from "../lib/rejected-constraints";

const REFUSED = 2;

function fail(message: string): never {
  console.error(message);
  process.exit(REFUSED);
}

const args = process.argv.slice(2);
function flag(name: string): string | null {
  const i = args.indexOf(name);
  if (i === -1) return null;
  const v = args[i + 1];
  if (v === undefined || v.startsWith("--")) fail(`${name} needs a value`);
  return v;
}

const rule = flag("--rule");
const source = flag("--source");
if (rule === null || rule.trim() === "") fail("usage: reject-constraint.ts --rule <text> --source <file:line> [--project <dir>]");
if (source === null || source.trim() === "") fail("--source <file:line> names where the rule was promoted from");

const hash = flag("--hash") ?? undefined;
if (hash !== undefined && !KEY_PATTERN.test(hash)) fail(`--hash "${hash}" is not an 8 to 12 character hex key`);
const result = rejectConstraint(flag("--project") ?? process.cwd(), { rule, source, hash });
console.log(
  result.written
    ? `rejected ${result.hash}: written to ${result.path}`
    : `already rejected ${result.hash}: ${result.path} unchanged`,
);
