#!/usr/bin/env bun
/**
 * adoption-issues — #3117, SC-2829 (ADR-031 decision 7).
 *
 *   bun scripts/adoption-issues.ts --repo owner/name --candidates <file> [--write]
 *
 * Files at most three issues from the dependency reader's candidates, none
 * whose title an open issue already has. Without `--write` it prints the plan
 * and changes nothing. The decisions are in `lib/adoption-issues.ts`.
 *
 * Candidates the reader wrote malformed are named on stderr and never filed;
 * a candidates file that cannot be read at all is UNMEASURED and exit 1.
 */
import { readFileSync } from "fs";
import { ghWithoutGhToken } from "../lib/live-issues";
import { REFUSE_EXIT, parseCandidates, run } from "../lib/adoption-issues";

const USAGE = "rungate adoption-issues --repo <owner/name> --candidates <file> [--write]";

function argValue(name: string): string | null {
  const i = process.argv.indexOf(`--${name}`);
  return i !== -1 && i + 1 < process.argv.length ? process.argv[i + 1] : null;
}

if (import.meta.main) {
  if (process.argv.includes("--help") || process.argv.includes("-h")) {
    console.log(USAGE);
    process.exit(0);
  }
  const repo = argValue("repo");
  const file = argValue("candidates");
  let usage: string | null = null;
  if (repo === null || !/^[\w.-]+\/[\w.-]+$/.test(repo)) usage = "--repo owner/name is required";
  else if (file === null) usage = "--candidates <file> is required";
  if (usage !== null) {
    console.error(`adoption-issues: ${usage}\nUsage: ${USAGE}`);
    process.exit(REFUSE_EXIT);
  }
  let text: string;
  try {
    text = readFileSync(file!, "utf8");
  } catch (e) {
    console.error(`UNMEASURED: ${file} could not be read (${(e as Error).message}). Nothing was filed.`);
    process.exit(REFUSE_EXIT);
  }
  const parsed = parseCandidates(text);
  if (parsed.unmeasured !== undefined) {
    console.error(`UNMEASURED: ${parsed.unmeasured}. Nothing was filed.`);
    process.exit(REFUSE_EXIT);
  }
  for (const r of parsed.rejected) console.error(`rejected ${r}`);
  const result = await run({ repo: repo!, write: process.argv.includes("--write") }, parsed.candidates, ghWithoutGhToken);
  for (const l of result.lines) console.log(l);
  // A malformed candidate is not filed and is not silence: exit non-zero even when the rest filed.
  process.exitCode = result.exit !== 0 || parsed.rejected.length > 0 ? REFUSE_EXIT : 0;
}
