#!/usr/bin/env bun
/**
 * Which pull requests were repaired past the round-three step-back, and
 * which re-scoped (#1816, CRC-M16).
 * ```
 * bun scripts/step-back-reading.ts               # the 100 newest pull requests
 * bun scripts/step-back-reading.ts --limit 400
 * bun scripts/step-back-reading.ts --pr 1687
 * ```
 * `AGENTS.md` rule 5 says stop repairing at the third review round and
 * re-scope. `AI_REVIEW_ROUND_CAP` bounds the REVIEWER — from round four it is
 * told to assess the approach instead of listing defects — and nothing read
 * what the AUTHOR did next. This does, one pull request at a time: the round
 * comes off the pull request's ai-review ledger (`lastLedgerRound`) and the
 * decision is `repairedPastStepBack` in `lib/ai-review-rounds.ts`, which
 * holds all of it. This file fetches and prints.
 *
 * Every pull request lands in exactly one bucket, and the buckets are printed
 * with their members so a count can be checked against the list beside it:
 *
 *  - REPAIRED — past the cap, no `Re-scoped:` line in the body;
 *  - RESCOPED — past the cap, with one;
 *  - NOT_REACHED — the ledger's last round is within the cap. A run that
 *    stopped before recording its round is not in the ledger, so this bucket
 *    can hold a pull request one round past it (`lastLedgerRound`);
 *  - NO_LEDGER — no ai-review ledger comment, so no review round to read;
 *  - UNMEASURED — two ledgers (#1412), a comment list cut short (a ledger,
 *    or a second one, may sit past the cut), an unreadable ledger, round or
 *    body. Counted apart, never folded into NOT_REACHED.
 *
 * Exit 0 means the reading was taken, whatever it found. A reading that
 * could not be taken at all — no repository, a failed fetch — exits
 * `STEP_BACK_READING_REFUSED` and says UNMEASURED on stderr.
 */

import { spawnSync } from "node:child_process";
import { join } from "node:path";

import {
  AI_REVIEW_LEDGER_ABSENT,
  AI_REVIEW_LEDGER_COMMENT_MARKER,
  AI_REVIEW_LEDGER_UNREADABLE,
  AI_REVIEW_ROUND_CAP,
  RESCOPE_DECLARATION_PREFIX,
  STEP_BACK_NOT_REACHED,
  STEP_BACK_REPAIRED,
  STEP_BACK_RESCOPED,
  STEP_BACK_UNMEASURED,
  lastLedgerRound,
  readLedger,
  repairedPastStepBack,
  type StepBackState,
} from "../lib/ai-review-rounds.ts";
import { tryLoadRungateConfig } from "../lib/config-loader.ts";
import { nextCursor } from "../lib/graphql-cursor.ts";

/** The one exit code a reading that could not be taken routes through. */
export const STEP_BACK_READING_REFUSED = 1;

/** The pull request carries no ai-review ledger, so it has no review round to read. */
export const STEP_BACK_NO_LEDGER = "STEP_BACK_NO_LEDGER";

/**
 * GraphQL's `Actor.login` for the built-in Actions bot, which writes the
 * ledger. REST spells the same account `github-actions[bot]`; this file only
 * reads GraphQL (see `scripts/crc-reading.ts`, which learnt that).
 */
const LEDGER_AUTHOR_LOGIN = "github-actions";

const REPO_FORMAT = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const PAGE = 50;
const DEFAULT_LIMIT = 100;

export interface PullNode {
  number: number;
  state: string;
  body: unknown;
  comments: { totalCount: number; nodes: { author: { login: string } | null; body: string }[] };
}

export interface PullRow {
  number: number;
  prState: string;
  state: StepBackState | typeof STEP_BACK_NO_LEDGER;
  round: number | null;
  /** The declaration on RESCOPED, the reason on REPAIRED and UNMEASURED. */
  detail: string | null;
}

/** One pull request's reading. Pure, so the test reads it without the network. */
export function readPull(node: PullNode): PullRow {
  const row = (state: PullRow["state"], round: number | null, detail: string | null): PullRow => ({
    number: node.number,
    prState: node.state,
    state,
    round,
    detail,
  });
  const ledgers = node.comments.nodes.filter(
    c =>
      c.author?.login === LEDGER_AUTHOR_LOGIN &&
      typeof c.body === "string" &&
      c.body.includes(AI_REVIEW_LEDGER_COMMENT_MARKER),
  );
  if (ledgers.length > 1) {
    return row(
      STEP_BACK_UNMEASURED,
      null,
      `${ledgers.length} comments carry the ledger marker, so which one holds the rounds is not knowable (#1412)`,
    );
  }
  if (node.comments.totalCount > node.comments.nodes.length) {
    const read = `only ${node.comments.nodes.length} of ${node.comments.totalCount} comments were read`;
    return row(
      STEP_BACK_UNMEASURED,
      null,
      ledgers.length === 0
        ? `${read} and none was the ledger, so it may sit past the ones read`
        : `${read}, so a second ledger may sit past them, and two make the rounds unknowable (#1412)`,
    );
  }
  if (ledgers.length === 0) return row(STEP_BACK_NO_LEDGER, null, null);
  const ledger = readLedger(ledgers[0].body);
  if (ledger.status === AI_REVIEW_LEDGER_UNREADABLE) {
    return row(STEP_BACK_UNMEASURED, null, ledger.reason);
  }
  if (ledger.status === AI_REVIEW_LEDGER_ABSENT) {
    return row(STEP_BACK_UNMEASURED, null, "the ledger comment carries the marker but reads as no ledger");
  }
  const round = lastLedgerRound(ledger);
  if (round === null) {
    return row(
      STEP_BACK_UNMEASURED,
      null,
      "the ledger records no rounds, or an entry with no readable round number, so the last round is unknown",
    );
  }
  const reading = repairedPastStepBack(round, node.body);
  return row(reading.state, reading.round, reading.declaration ?? reading.reason);
}

const BUCKETS: { state: PullRow["state"]; title: string }[] = [
  { state: STEP_BACK_REPAIRED, title: `repaired past the step-back (round > ${AI_REVIEW_ROUND_CAP}, no \`${RESCOPE_DECLARATION_PREFIX}\` line)` },
  { state: STEP_BACK_RESCOPED, title: `re-scoped at the step-back (round > ${AI_REVIEW_ROUND_CAP}, with one)` },
  { state: STEP_BACK_NOT_REACHED, title: `not past the step-back (round <= ${AI_REVIEW_ROUND_CAP})` },
  { state: STEP_BACK_NO_LEDGER, title: "no ai-review ledger" },
  { state: STEP_BACK_UNMEASURED, title: "UNMEASURED" },
];

/**
 * A value safe to print to a terminal. A `Re-scoped:` statement is text an
 * author typed into a pull request body, so it can carry an escape sequence
 * that rewrites what the reader's terminal shows. Every C0 and C1 control
 * character becomes U+FFFD.
 */
export function printable(text: string): string {
  return text.replace(/[\u0000-\u001f\u007f-\u009f]/g, "\ufffd");
}

/** The report. Members are listed for every bucket a reader acts on; the two quiet ones print a count. */
export function renderReading(repo: string, rows: readonly PullRow[]): string[] {
  const out = [`step-back reading — ${repo}, ${rows.length} pull request(s), newest first`];
  for (const { state, title } of BUCKETS) {
    const members = rows.filter(r => r.state === state);
    out.push(`  ${title}: ${members.length}`);
    if (state === STEP_BACK_NOT_REACHED || state === STEP_BACK_NO_LEDGER) continue;
    for (const r of members) {
      const at = r.round === null ? "" : `round ${r.round}, `;
      out.push(printable(`    #${r.number} (${at}${r.prState})${r.detail ? ` — ${r.detail}` : ""}`));
    }
  }
  return out;
}

interface Args {
  repo: string;
  limit: number;
  pr: number | null;
}

function parseArgs(argv: readonly string[], declared: string | null): Args | { error: string } {
  const out: Args = { repo: declared ?? "", limit: DEFAULT_LIMIT, pr: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const v = argv[i + 1];
    if (a === "--repo" && v !== undefined) (out.repo = v), i++;
    else if (a === "--limit" && v !== undefined) (out.limit = Number(v)), i++;
    else if (a === "--pr" && v !== undefined) (out.pr = Number(v)), i++;
    else return { error: `unknown or incomplete argument ${a}` };
  }
  if (!REPO_FORMAT.test(out.repo)) {
    return {
      error:
        out.repo === ""
          ? "UNMEASURED: no repository. Pass --repo owner/name, or declare `repo` in .claude/rungate/config.json"
          : `--repo ${JSON.stringify(out.repo)} is not owner/name`,
    };
  }
  if (!Number.isInteger(out.limit) || out.limit < 1) return { error: `--limit must be a positive integer` };
  if (out.pr !== null && argv.includes("--limit")) return { error: "--limit and --pr read different things; pass one" };
  if (out.pr !== null && (!Number.isInteger(out.pr) || out.pr < 1)) return { error: `--pr must be a positive integer` };
  return out;
}

const NODE_FIELDS = "number state body comments(first:100){totalCount nodes{author{login} body}}";

function graphql(query: string, vars: Record<string, string | number>): unknown | { error: string } {
  const args = ["api", "graphql", "-f", `query=${query}`];
  for (const [k, v] of Object.entries(vars)) args.push(typeof v === "number" ? "-F" : "-f", `${k}=${v}`);
  const res = spawnSync("gh", args, { encoding: "utf8", maxBuffer: 512 * 1024 * 1024 });
  if (res.status !== 0) return { error: `gh api graphql exited ${res.status}: ${(res.stderr || "").trim()}` };
  try {
    return JSON.parse(res.stdout);
  } catch (e) {
    return { error: `gh api graphql returned no JSON: ${(e as Error).message}` };
  }
}

const isError = (v: unknown): v is { error: string } =>
  typeof v === "object" && v !== null && typeof (v as { error?: unknown }).error === "string";

function fetchPulls(args: Args): PullNode[] | { error: string } {
  const [owner, name] = args.repo.split("/");
  if (args.pr !== null) {
    const q = `query($owner:String!,$name:String!,$n:Int!){repository(owner:$owner,name:$name){pullRequest(number:$n){${NODE_FIELDS}}}}`;
    const res = graphql(q, { owner, name, n: args.pr });
    if (isError(res)) return res;
    const pr = (res as { data?: { repository?: { pullRequest?: PullNode | null } } })?.data?.repository?.pullRequest;
    return pr ? [pr] : { error: `pull request #${args.pr} was not returned` };
  }
  const nodes: PullNode[] = [];
  let after: string | null = null;
  while (nodes.length < args.limit) {
    const first = Math.min(PAGE, args.limit - nodes.length);
    const q =
      `query($owner:String!,$name:String!,$first:Int!${after ? ",$after:String!" : ""}){repository(owner:$owner,name:$name)` +
      `{pullRequests(first:$first${after ? ",after:$after" : ""},orderBy:{field:CREATED_AT,direction:DESC})` +
      `{pageInfo{hasNextPage endCursor} nodes{${NODE_FIELDS}}}}}`;
    const res = graphql(q, after ? { owner, name, first, after } : { owner, name, first });
    if (isError(res)) return res;
    const page = (res as { data?: { repository?: { pullRequests?: { nodes?: unknown; pageInfo?: unknown } } } })
      ?.data?.repository?.pullRequests;
    if (!page || !Array.isArray(page.nodes)) return { error: "the GraphQL payload carries no pullRequests.nodes array" };
    nodes.push(...(page.nodes as PullNode[]));
    const next = nextCursor(page.pageInfo);
    if (next.kind === "unreadable") {
      // Not the last page: a page that cannot say is a truncation, and the
      // reading would otherwise report fewer pull requests than --limit asked for.
      if (nodes.length < args.limit) return { error: next.why };
      break;
    }
    if (next.kind === "done") break;
    after = next.cursor;
  }
  return nodes;
}

export function main(argv: readonly string[]): number {
  const declared = tryLoadRungateConfig(join(import.meta.dir, ".."))?.repo;
  const args = parseArgs(argv, typeof declared === "string" ? declared : null);
  if ("error" in args) {
    process.stderr.write(`step-back-reading: ${args.error}\nusage: bun scripts/step-back-reading.ts [--repo owner/name] [--limit N | --pr N]\n`);
    return STEP_BACK_READING_REFUSED;
  }
  const pulls = fetchPulls(args);
  if (isError(pulls)) {
    process.stderr.write(`step-back-reading: UNMEASURED — ${pulls.error}. Nothing was read.\n`);
    return STEP_BACK_READING_REFUSED;
  }
  process.stdout.write(`${renderReading(args.repo, pulls.map(readPull)).join("\n")}\n`);
  return 0;
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
