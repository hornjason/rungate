#!/usr/bin/env bun
/**
 * promote-review-repeats — write the classes the reviewer keeps raising across
 * pull requests into an instruction file (#3318, toward CRC-A8).
 *
 *   bun scripts/promote-review-repeats.ts --into AGENTS.md --date <ISO> pr-101.md pr-102.md ...
 *
 * Each positional argument is one pull request's ledger COMMENT body, saved
 * whole (marker and ```json fence included; `gh api` on the comment's `.body`
 * gives it). The file's base name, minus a `pr-` or `ledger-` prefix and an
 * extension, is the pull request's number; two files naming one are refused.
 * Without `--write` it prints what would be written and changes nothing.
 * Refuses (exit 2) when any ledger is unreadable (a window with an unread
 * ledger has not shown there is no repeat), and refuses `--write` when no class
 * qualifies, because the block is the whole window's reading and an empty one
 * would erase what an earlier, wider window promoted. A write that would drop an
 * earlier window's rule is refused unless --replace is given.
 *
 * Thin CLI over `lib/review-repeat-sink.ts`; all decisions live there.
 */
import { existsSync, readFileSync, writeFileSync } from "fs";
import { basename, dirname, join, resolve } from "path";

import {
  applyReviewRepeatBlock,
  crossPrRepeats,
  droppedBlockLines,
  readLedgerComment,
  renderReviewRepeatBlock,
} from "../lib/review-repeat-sink";
import { promoteCandidates, PROMOTION_BUDGET_RULES } from "../lib/rule-promotion";

const REFUSED = 2;

function fail(message: string): never {
  console.error(message);
  process.exit(REFUSED);
}

const args = process.argv.slice(2);
const flagValue = (name: string): string | null => {
  const at = args.indexOf(name);
  if (at === -1) return null;
  const value = args[at + 1];
  if (value === undefined || value.startsWith("--")) fail(`${name} needs a value`);
  return value;
};
const into = flagValue("--into");
const date = flagValue("--date");
const write = args.includes("--write");
const replace = args.includes("--replace");
const valueSlots = new Set(args.flatMap((a, i) => (a === "--into" || a === "--date" ? [i + 1] : [])));
const ledgers = args.filter((a, i) => {
  if (valueSlots.has(i)) return false;
  if (a === "--write" || a === "--replace" || a === "--into" || a === "--date") return false;
  if (a.startsWith("--")) fail(`unknown option ${a}`);
  return true;
});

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
  return readLedgerComment(basename(path).replace(/\.[^.]+$/, "").replace(/^(pr|ledger)-/, ""), text);
});

const names = new Set<string>();
for (const r of readings) {
  if (names.has(r.pr)) fail(`two ledger files name pull request ${r.pr}; one would be counted as two pull requests`);
  names.add(r.pr);
}

const unmeasured = readings.filter(r => r.status === "UNMEASURED");
if (unmeasured.length > 0) {
  fail(
    `UNMEASURED: ${unmeasured.length} of ${readings.length} ledger(s) could not be read, so nothing is written: ` +
      unmeasured.map(r => `${r.pr} (${(r as { reason: string }).reason})`).join("; "),
  );
}

const repeats = crossPrRepeats(readings, { date: stamp });
// A class a maintainer vetoed in reference/rejected-constraints.md (SC-137) is not promoted again.
const rejectedHashes = new Set<string>();
// The veto belongs to the project whose file is written: next to --into first, then the cwd.
const rejectedCandidates = [
  ...(into === null ? [] : [join(dirname(resolve(into)), "reference", "rejected-constraints.md")]),
  join(process.cwd(), "reference", "rejected-constraints.md"),
];
const rejectedPath = rejectedCandidates.find(p => existsSync(p)) ?? rejectedCandidates[0]!;
if (!existsSync(rejectedPath)) console.error(`note: no reference/rejected-constraints.md beside --into or in the cwd, so no class is withheld as vetoed`);
if (existsSync(rejectedPath)) {
  for (const line of readFileSync(rejectedPath, "utf-8").split("\n")) {
    const m = line.match(/^\|\s*([a-f0-9]+)\s*\|/);
    if (m) rejectedHashes.add(m[1]!);
  }
}
const promotion = promoteCandidates(repeats.map(r => r.candidate), { budget: PROMOTION_BUDGET_RULES, rejectedHashes });
const caveats = readings.flatMap(r => (r.status === "MEASURED" ? r.notes.map(n => `pull request ${r.pr}: ${n}`) : []));
for (const r of readings) {
  if (r.status === "MEASURED") for (const n of r.notes) console.error(`note: pull request ${r.pr}: ${n}`);
}
console.log(renderReviewRepeatBlock(promotion.promoted, caveats));

if (write) {
  if (promotion.promoted.length === 0) {
    fail("no class reached the threshold in this window, so nothing is written: an empty block would erase earlier promotions");
  }
  const target: string = into ?? fail("--write needs --into <file>");
  let before: string;
  try {
    before = readFileSync(target, "utf-8");
  } catch (err) {
    fail(`cannot read --into ${target}: ${(err as Error).message}`);
  }
  const dropped = droppedBlockLines(before, promotion.promoted);
  if (dropped.length > 0 && !replace) {
    fail(`this write would erase ${dropped.length} rule(s) an earlier window promoted, so nothing is written (pass --replace to drop them):\n${dropped.join("\n")}`);
  }
  let after: string;
  try {
    after = applyReviewRepeatBlock(before, renderReviewRepeatBlock(promotion.promoted, caveats));
  } catch (err) {
    fail((err as Error).message);
  }
  if (after !== before) writeFileSync(target, after);
}
