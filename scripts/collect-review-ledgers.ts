#!/usr/bin/env bun
/**
 * collect-review-ledgers — fetch the AI-review ledger comment of each of the
 * last N merged pull requests into a directory (#3365, toward CRC-A8).
 *
 *   bun scripts/collect-review-ledgers.ts --out <dir> [--limit 50] [--repo owner/name]
 *   bun scripts/promote-review-repeats.ts --into <file> --date <ISO> <dir>/pr-*.md
 *
 * Writes nothing and exits 2 when any pull request's comments could not be
 * fetched, or when no pull request in the window carried a ledger. Pull requests
 * without one are listed and left out. The repository defaults to the one the
 * `gh` CLI resolves from the working directory's origin remote.
 *
 * Thin CLI over `lib/review-ledger-collect.ts`; all decisions live there.
 */
import { spawnSync } from "child_process";

import type { LedgerCandidate } from "../lib/ai-review-rounds";
import { collectLedgers, pickLedgerComment, writeLedgerFiles, type LedgerFetchResult } from "../lib/review-ledger-collect";

const REFUSED = 2;

function fail(message: string): never {
  console.error(message);
  process.exit(REFUSED);
}

const args = process.argv.slice(2);
const KNOWN_FLAGS = ["--out", "--limit", "--repo"];
// Every argument is a known flag or the value just after one: a typo is refused, not read as absent.
args.forEach((a, i) => {
  if (i > 0 && KNOWN_FLAGS.includes(args[i - 1]!)) return;
  const name = a.split("=")[0]!;
  if (KNOWN_FLAGS.includes(name) && a.includes("=")) fail(`${name} takes its value as the next argument, not with =`);
  if (!KNOWN_FLAGS.includes(a)) fail(`unknown argument ${a}; known options: ${KNOWN_FLAGS.join(", ")}`);
});
const flagValue = (name: string): string | null => {
  const at = args.indexOf(name);
  if (at === -1) return null;
  const value = args[at + 1];
  if (value === undefined || value.startsWith("--")) fail(`${name} needs a value`);
  return value;
};

const out = flagValue("--out") ?? fail("--out <dir> is required: nothing is written to a default directory");
const limit = Number(flagValue("--limit") ?? "50");
if (!Number.isInteger(limit) || limit < 1) fail("--limit must be a positive integer");
const repo = flagValue("--repo");

function gh(ghArgs: string[]): { ok: true; stdout: string } | { ok: false; reason: string } {
  const run = spawnSync("gh", ghArgs, { encoding: "utf-8", maxBuffer: 64 * 1024 * 1024 });
  if (run.error) return { ok: false, reason: run.error.message };
  if (run.status !== 0) return { ok: false, reason: `gh exited ${run.status}: ${run.stderr.trim().slice(0, 200)}` };
  return { ok: true, stdout: run.stdout };
}

// Resolve the repository once: `pr list` and `gh api` must read the same one.
const slug = repo ?? (() => {
  const r = gh(["repo", "view", "--json", "nameWithOwner", "-q", ".nameWithOwner"]);
  return r.ok ? r.stdout.trim() : fail(`UNMEASURED: could not resolve the repository: ${r.reason}`);
})();

const listed = gh(["pr", "list", "-R", slug, "--state", "merged", "--limit", String(limit), "--json", "number", "-q", ".[].number"]);
if (!listed.ok) fail(`UNMEASURED: could not list merged pull requests: ${listed.reason}`);
const prs = listed.stdout.split("\n").filter(Boolean).map(Number);

const window = await collectLedgers(prs, async (pr): Promise<LedgerFetchResult> => {
  const r = gh(["api", `repos/${slug}/issues/${pr}/comments`, "--paginate", "--slurp"]);
  if (!r.ok) return { status: "UNMEASURED", reason: r.reason };
  let pages: unknown;
  try {
    pages = JSON.parse(r.stdout);
  } catch (err) {
    return { status: "UNMEASURED", reason: `comments were not JSON: ${(err as Error).message}` };
  }
  if (!Array.isArray(pages)) return { status: "UNMEASURED", reason: "comments were not a list of pages" };
  const comments: LedgerCandidate[] = [];
  for (const page of pages) {
    if (!Array.isArray(page)) return { status: "UNMEASURED", reason: "a page of comments was not a list" };
    for (const c of page) comments.push({ id: c?.id, body: c?.body, login: c?.user?.login, type: c?.user?.type });
  }
  return pickLedgerComment(comments);
});

if (window.status === "UNMEASURED") {
  fail(`UNMEASURED: nothing is written: ${window.unmeasured.map(u => `${u.pr} (${u.reason})`).join("; ")}`);
}
let paths: string[];
try {
  paths = writeLedgerFiles(out, window.ledgers);
} catch (err) {
  fail(`could not write the window: ${(err as Error).message}`);
}
console.log(`wrote ${paths.length} ledger(s) of ${prs.length} merged pull request(s) to ${out}`);
if (window.noLedger.length > 0) console.log(`no ledger comment: ${window.noLedger.map(p => `#${p}`).join(", ")}`);
