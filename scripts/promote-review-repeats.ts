#!/usr/bin/env bun
/**
 * promote-review-repeats — write the classes the reviewer keeps raising across
 * pull requests into an instruction file (#3318, toward CRC-A8).
 *
 *   bun scripts/promote-review-repeats.ts --into AGENTS.md --date <ISO> ledger-101.json ledger-102.json ...
 *
 * Each positional argument is one pull request's findings ledger (the JSON in
 * its ledger comment); the file's base name, minus a `.json` extension and a
 * `pr-` prefix, is the pull request's name. Without `--write` it prints what
 * would be written and changes nothing. Refuses (exit 2) when any ledger is
 * unreadable: a window with an unread ledger has not shown there is no repeat.
 *
 * Thin CLI over `lib/review-repeat-sink.ts`; all decisions live there.
 */
import { readFileSync, writeFileSync } from "fs";
import { basename } from "path";

import {
  applyReviewRepeatBlock,
  crossPrRepeats,
  readLedger,
  renderReviewRepeatBlock,
} from "../lib/review-repeat-sink";
import { promoteCandidates, PROMOTION_BUDGET_RULES } from "../lib/rule-promotion";

const REFUSED = 2;

function fail(message: string): never {
  console.error(message);
  process.exit(REFUSED);
}

const args = process.argv.slice(2);
let into: string | null = null;
let date: string | null = null;
let write = false;
const ledgers: string[] = [];
for (let i = 0; i < args.length; i++) {
  const a = args[i]!;
  if (a === "--write") write = true;
  else if (a === "--into") into = args[++i] ?? null;
  else if (a === "--date") date = args[++i] ?? null;
  else if (a.startsWith("--")) fail(`unknown option ${a}`);
  else ledgers.push(a);
}

if (write && into === null) fail("--write needs --into <file>: nothing is written to a default file");
if (write && ledgers.length === 0) fail("--write with no ledger would write an empty block");
const stamp = date ?? new Date().toISOString();

const readings = ledgers.map(path => {
  let text: string;
  try {
    text = readFileSync(path, "utf-8");
  } catch (err) {
    return { status: "UNMEASURED" as const, pr: basename(path), reason: `unreadable: ${(err as Error).message}` };
  }
  return readLedger(basename(path).replace(/\.json$/, "").replace(/^pr-/, ""), text);
});

const unmeasured = readings.filter(r => r.status === "UNMEASURED");
if (unmeasured.length > 0) {
  fail(
    `UNMEASURED: ${unmeasured.length} of ${readings.length} ledger(s) could not be read, so nothing is written: ` +
      unmeasured.map(r => `${r.pr} (${(r as { reason: string }).reason})`).join("; "),
  );
}

const repeats = crossPrRepeats(readings, { date: stamp });
const promotion = promoteCandidates(repeats.map(r => r.candidate), { budget: PROMOTION_BUDGET_RULES });
const block = renderReviewRepeatBlock(promotion.promoted);
console.log(block);

if (write) {
  const before = readFileSync(into!, "utf-8");
  let after: string;
  try {
    after = applyReviewRepeatBlock(before, block);
  } catch (err) {
    fail((err as Error).message);
  }
  if (after !== before) writeFileSync(into!, after);
}
