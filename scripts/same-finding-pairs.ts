#!/usr/bin/env bun
/**
 * The same-finding vote's two ends (#4196, slice 2 of #4106).
 *
 *   rungate same-finding-pairs queries --findings <findings.json> --threads <threads.json> --root <checkout> --out <queries.json>
 *   rungate same-finding-pairs list <ballot-dir>
 *
 * `queries` writes the questions the verifier group is asked: for each blocking
 * finding, each open-`split to #N` thread it could be a reworded re-raise of
 * (`sameFindingQueries`). It exits 0 whatever it finds, and when it
 * cannot read its inputs it writes an empty list and says why (an unreadable config or an unwritable --out can still exit non-zero; the step treats that as a warning), because a vote
 * nobody asked for demotes nothing, and a failure here must never block a review.
 *
 * `list` prints each (file, summary, threadKey) pair each ballot voted on, one
 * line per vote, and is the evidence for a round: which pairs the group
 * answered, and how. It exits 0 with the listing; an unreadable ballot is named
 * on its own line, never skipped.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";

import { checkoutLineReader } from "../lib/ai-review-suppression";
import { listSameFindingPairs, sameFindingQueries } from "../lib/ai-review-split";
import { readPipelineAccount } from "../lib/config-readers";

function flag(argv: string[], name: string): string | undefined {
  const at = argv.indexOf(name);
  return at === -1 ? undefined : argv[at + 1];
}

function readText(path: string | undefined): string | null {
  if (path === undefined || !existsSync(path)) return null;
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

function main(argv: string[]): number {
  const [command, ...rest] = argv;
  if (command === "queries") {
    const out = flag(rest, "--out");
    if (out === undefined) {
      console.error("same-finding-pairs queries: --out <path> is required");
      return 2;
    }
    const root = flag(rest, "--root") ?? process.cwd();
    let findings: unknown[] = [];
    try {
      const parsed: unknown = JSON.parse(readText(flag(rest, "--findings")) ?? "[]");
      if (Array.isArray(parsed)) findings = parsed;
    } catch {
      console.error("same-finding-pairs: the findings file could not be parsed; no question is asked");
    }
    const reader = checkoutLineReader(root);
    const queries = sameFindingQueries(readText(flag(rest, "--threads")), readPipelineAccount(root), findings, reader.lineTextFor);
    writeFileSync(out, JSON.stringify(queries));
    console.log(`same-finding-pairs: ${queries.length} question(s) for ${findings.length} blocking finding(s)`);
    return 0;
  }
  if (command === "list") {
    const dir = rest[0];
    if (dir === undefined) {
      console.error("same-finding-pairs list: a ballot directory is required");
      return 2;
    }
    const { votes, unreadable } = listSameFindingPairs(dir);
    for (const v of votes) {
      console.log(`${v.ballot}\tsame=${JSON.stringify(v.same)}\t${JSON.stringify(v.file)}\t${JSON.stringify(v.summary)}\t${JSON.stringify(v.threadKey)}`);
    }
    for (const n of unreadable) console.log(`${n}\tUNREADABLE`);
    console.log(`same-finding-pairs: ${votes.length} vote(s) across the ballots, ${unreadable.length} unreadable`);
    return 0;
  }
  console.error("usage: same-finding-pairs queries --findings <f> --threads <t> --root <dir> --out <o> | list <ballot-dir>");
  return 2;
}

process.exit(main(process.argv.slice(2)));
