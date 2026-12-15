#!/usr/bin/env bun
/**
 * Take CRC-M11's convergence reading over a named pull-request RANGE, append
 * it to a store, and print the delta against the previous row.
 *
 * Covers CRC-M11 (specs/CODE-REVIEW-CONVERGENCE-SPEC.md).
 *
 * ```sh
 * bun scripts/crc-reading.ts --lo 1573 --hi 1632            # read and print
 * bun scripts/crc-reading.ts --lo 1573 --hi 1632 --record   # and append the row
 * bun scripts/crc-reading.ts --lo 1573 --hi 1632 --from /tmp/entries.json
 * ```
 *
 * ## What this replaces, and why it is a program
 *
 * It was four shell commands in the spec — a `gh api graphql`, two `jq -e`
 * premise guards, `run.ts rounds`, and a second `jq` for the measured-only
 * column — plus a hand-typed table. Three things made that untenable, and all
 * three were found by running it rather than by reading it:
 *
 * - **jq cannot refuse one element.** A single malformed ledger aborted the
 *   whole pipeline and lost the entire range.
 * - **The recipe cut itself in half.** Its `split("```json")[1]` fence rule
 *   was cut by a ledger whose stored finding quoted a fenced block — on
 *   2026-10-27, by a reviewer quoting the recipe itself.
 * - **The table was retyped each time**, and twice carried figures built by a
 *   rule the prose beside them had already abandoned.
 *
 * ## The range is a filter, not a page size
 *
 * `--page` over-fetches and the range is `select`ed out of it. The second
 * premise guard asserts the page actually reached both ends, because an
 * under-sized page returns a PREFIX of the range whose figures are internally
 * consistent and about a different cohort. "The 45 most recent" is not a
 * cohort — the window rolls, and two readings are only comparable if both
 * name their range.
 */

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  deltaLines,
  premiseViolations,
  renderCrcReading,
  spliceCrcBlock,
  takeCrcReading,
  type CrcEntry,
  type CrcReadingRow,
} from "../lib/crc-reading.ts";
import {
  AI_REVIEW_LEDGER_READ,
  isGraphqlLedgerComment,
  wholeLedgerBody,
  type GraphqlComment,
} from "../lib/ai-review-rounds.ts";
import { tryLoadRungateConfig } from "../lib/config-loader.ts";
import { localCalendarDay } from "../lib/local-calendar-day.ts";
import { writeSpec } from "../lib/write-spec.ts";

/**
 * THE ONE EXIT CODE every refusal routes through.
 *
 * One site, so a mutation of it is a mutation of every refusal this script
 * can make and a test can watch the refusal stop happening
 * (`.claude/rules/checks-must-be-able-to-fail.md`).
 */
export const CRC_READING_REFUSED = 1;

/**
 * The repository this script reads is DECLARED, never spelled here.
 *
 * It was `const DEFAULT_REPO = "hornjason/pai-harness"` until 2026-10-28, when
 * the repository was renamed to `hornjason/rungate`. Nothing failed: GitHub
 * redirects the old name, so the literal kept resolving and the script went on
 * reading the right tracker for the wrong reason. A fallback that survives
 * being wrong is `.claude/rules/config-access.md`'s *Silent Default
 * Substitution* — the next rename, or the first consumer who runs this against
 * their own tree, gets our issue list with no error.
 *
 * So there is no default. `--repo` wins; otherwise the project's declared
 * `repo` is used; and a project that declares neither is UNMEASURED, which
 * refuses and says so rather than guessing.
 */
function declaredRepo(root: string): string | null {
  const repo = tryLoadRungateConfig(root)?.repo;
  return typeof repo === "string" && REPO_FORMAT.test(repo) ? repo : null;
}

/**
 * GitHub's own owner and repository character set, and nothing wider.
 *
 * Deliberately NOT `[^/"]+/[^/"]+` — excluding the two characters that break
 * THIS interpolation leaves every other one that would too (a backslash, a
 * newline, `${`), and a pattern written against one consumer's syntax stops
 * being right the moment the query is rewritten as a REST path.
 */
const REPO_FORMAT = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const DEFAULT_STORE = "specs/crc-readings.json";
const DEFAULT_PAGE = 100;

interface Args {
  lo: number;
  hi: number;
  repo: string;
  page: number;
  from: string | null;
  save: string | null;
  record: boolean;
  store: string;
  date: string;
  writeSpec: string | null;
}

function parseArgs(argv: readonly string[], defaultRepo: string | null): Args | { error: string } {
  let repoGiven = false;
  const out: Args = {
    lo: NaN,
    hi: NaN,
    // Empty rather than a literal. `--repo` overwrites it; if neither it nor
    // the project's config supplied one the refusal below names that state.
    repo: defaultRepo ?? "",
    page: DEFAULT_PAGE,
    from: null,
    save: null,
    record: false,
    store: DEFAULT_STORE,
    // `localCalendarDay`, not `toISOString().slice(0, 10)`: a reading taken
    // in the evening on this machine would otherwise be dated tomorrow, and
    // the store is ordered by that field.
    date: localCalendarDay(),
    writeSpec: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i] ?? "";
    if (a === "--lo") out.lo = Number.parseInt(next(), 10);
    else if (a === "--hi") out.hi = Number.parseInt(next(), 10);
    else if (a === "--repo") {
      // Recorded separately from the value: `--repo ""` is a BAD FLAG and
      // must keep saying so, while no flag at all with nothing declared is
      // UNMEASURED. Both spell `out.repo === ""`, and they are different
      // facts — conflating them is how the refusal below stopped naming the
      // flag the caller actually typed.
      repoGiven = true;
      out.repo = next();
    }
    else if (a === "--page") out.page = Number.parseInt(next(), 10);
    else if (a === "--from") out.from = next();
    else if (a === "--save") out.save = next();
    else if (a === "--store") out.store = next();
    else if (a === "--date") out.date = next();
    else if (a === "--write-spec") out.writeSpec = next();
    else if (a === "--record") out.record = true;
    else return { error: `unknown argument ${a}` };
  }
  if (!Number.isInteger(out.lo) || !Number.isInteger(out.hi)) {
    return { error: "--lo and --hi are required and must be integers" };
  }
  if (out.lo > out.hi) return { error: `--lo ${out.lo} is above --hi ${out.hi}` };
  if (!Number.isInteger(out.page) || out.page < 1 || out.page > 100) {
    return { error: `--page ${out.page} must be between 1 and 100` };
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(out.date)) {
    return { error: `--date ${out.date} is not an ISO day` };
  }
  // `--repo` is the one argument that is INTERPOLATED, not passed — it goes
  // into the GraphQL document as two string literals. Every other argument
  // was validated and this one was not at all, which is two failures and
  // only one of them loud: a value containing `"` closes the literal and the
  // server rejects a document nobody wrote, and a value with no `/` makes
  // `name:"undefined"` — a repository that does not exist, a GraphQL error,
  // and a message about the query rather than about the flag.
  // Only a run that will FETCH needs a tracker. `--from <entries.json>` reads
  // the rounds out of a file and never reaches the network, so requiring a
  // repository there would be a new precondition on a path that has never had
  // one — and it would fire before every later check, turning each of their
  // cases into an assertion about this message instead.
  if (!repoGiven && out.repo === "" && out.from === null) {
    // UNMEASURED, and distinguishable from a malformed flag: nobody said
    // which tracker to read and there is no literal left to fall back on.
    return {
      error:
        "UNMEASURED: no repository. Pass --repo owner/name, or declare `repo` " +
        "in this project's .claude/rungate/config.json. Nothing was read.",
    };
  }
  // An empty `out.repo` here means a `--from` run that needs none. A `--repo`
  // the caller actually typed is always validated, empty string included.
  if ((repoGiven || out.repo !== "") && !REPO_FORMAT.test(out.repo)) {
    return { error: `--repo ${JSON.stringify(out.repo)} is not owner/name` };
  }
  // `--write-spec` renders the row THIS run computed, and `--record` is the
  // only thing that puts that row in the store. Given one without the other
  // the document ends up claiming a reading the store does not hold, which
  // is what `test/crc-reading-spec-parity.test.ts` asserts against — and it
  // reddens on the NEXT pull request, whose diff explains nothing.
  //
  // Scoped deliberately, and the other direction was considered and
  // rejected. `--record` alone also leaves the pair out of step, so
  // both-or-neither looks like the principled rule; it is the wrong one.
  // `--record` alone is the primary operation — take a reading, store it —
  // and refusing it would break the script's main use to fix a different
  // flag's defect. The two harms are not the same kind either: this one
  // writes a value backed by nothing into a tracked document, while
  // `--record` alone writes a true value and leaves the document behind.
  // One fabricates, the other lags, and only the first is silent.
  if (out.writeSpec !== null && !out.record) {
    return {
      error:
        `--write-spec ${out.writeSpec} without --record would splice a reading ` +
        "into the document that no store row backs; pass --record too",
    };
  }
  return out;
}

const QUERY = (repo: string, page: number): string => {
  const [owner, name] = repo.split("/");
  return `{repository(owner:"${owner}",name:"${name}"){pullRequests(first:${page},orderBy:{field:CREATED_AT,direction:DESC}){nodes{number merged comments(first:100){totalCount nodes{author{login} body}}}}}}`;
};

interface RawNode {
  number: number;
  merged: boolean;
  comments: { totalCount: number; nodes: { author: { login: string } | null; body: string }[] };
}

/**
 * The entry's body: the LAST bot ledger comment, joined with its parts when it
 * is part 1 of a split ledger (#4568), so the reading, `--save` and a later
 * `--from` all see the whole ledger. A ledger that does not join (a part
 * missing, repeated or of another total) stays its part 1, which `readLedger`
 * refuses as LEDGER_UNREADABLE: it never reads as a shorter ledger. Still the
 * LAST ledger comment rather than `selectLedgerComment`'s refusal of two, so
 * which pull requests the O1 reading scores does not change.
 */
function ledgerBodyOf(nodes: readonly GraphqlComment[]): string | null {
  const last = nodes.filter(isGraphqlLedgerComment).pop();
  if (last === undefined) return null;
  const whole = wholeLedgerBody(last.body, nodes);
  return whole.status === AI_REVIEW_LEDGER_READ ? whole.body : last.body;
}

/**
 * The fetch, and it is part of the chain.
 *
 * A fetch whose failure is caught only because three downstream guards happen
 * to cover its three failure shapes is working by luck. Here it refuses in
 * its own right: a non-zero `gh`, a body that is not JSON, and a payload with
 * no `nodes` array are three different messages and none of them reaches the
 * scorer.
 */
function fetchEntries(args: Args): CrcEntry[] | { error: string } {
  const res = spawnSync(
    "gh",
    ["api", "graphql", "-f", `query=${QUERY(args.repo, args.page)}`],
    { encoding: "utf8", maxBuffer: 512 * 1024 * 1024 },
  );
  if (res.status !== 0) {
    return { error: `gh api graphql exited ${res.status}: ${(res.stderr || "").trim()}` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(res.stdout);
  } catch (e) {
    return { error: `gh api graphql returned no JSON: ${(e as Error).message}` };
  }
  const nodes = (parsed as { data?: { repository?: { pullRequests?: { nodes?: unknown } } } })
    ?.data?.repository?.pullRequests?.nodes;
  if (!Array.isArray(nodes)) {
    return { error: "the GraphQL payload carries no pullRequests.nodes array" };
  }
  return (nodes as RawNode[])
    .filter(n => n.number >= args.lo && n.number <= args.hi)
    .map(n => ({
      number: n.number,
      passed: n.merged === true,
      truncated: n.comments.totalCount > n.comments.nodes.length,
      // LAST, not first: the ledger is one upserted comment, but a pull
      // request can also carry a human comment QUOTING the marker, and the
      // bot-login clause is what separates them.
      body: ledgerBodyOf(n.comments.nodes),
    }));
}

function readStore(path: string): CrcReadingRow[] {
  if (!existsSync(path)) return [];
  const parsed: unknown = JSON.parse(readFileSync(path, "utf-8"));
  if (!Array.isArray(parsed)) {
    throw new Error(`${path} is not a JSON array of readings`);
  }
  return parsed as CrcReadingRow[];
}

export function main(argv: readonly string[]): number {
  const args = parseArgs(argv, declaredRepo(join(import.meta.dir, "..")));
  if ("error" in args) {
    process.stderr.write(
      `crc-reading: ${args.error}\n` +
        "usage: bun scripts/crc-reading.ts --lo <N> --hi <N> [--repo owner/name] " +
        "[--page 1..100] [--from <entries.json>] [--save <entries.json>] " +
        "[--record] [--store <path>] [--date YYYY-MM-DD]\n",
    );
    return CRC_READING_REFUSED;
  }

  let entries: CrcEntry[];
  if (args.from !== null) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(args.from, "utf-8"));
      if (!Array.isArray(parsed)) throw new Error("not a JSON array");
      entries = parsed as CrcEntry[];
    } catch (e) {
      process.stderr.write(`crc-reading: could not read ${args.from}: ${(e as Error).message}\n`);
      return CRC_READING_REFUSED;
    }
  } else {
    const fetched = fetchEntries(args);
    if ("error" in fetched) {
      process.stderr.write(`crc-reading: ${fetched.error}\n`);
      return CRC_READING_REFUSED;
    }
    entries = fetched;
  }
  if (args.save !== null) writeFileSync(args.save, `${JSON.stringify(entries, null, 2)}\n`);

  const violations = premiseViolations(entries, args.lo, args.hi);
  if (violations.length > 0) {
    for (const v of violations) {
      process.stderr.write(`crc-reading: PREMISE ${v.kind} — ${v.detail}\n`);
    }
    return CRC_READING_REFUSED;
  }

  const row = takeCrcReading(entries, args.lo, args.hi, args.date);
  for (const line of renderCrcReading(row)) process.stdout.write(`${line}\n`);
  process.stdout.write("\n");

  const storePath = join(process.cwd(), args.store);
  let store: CrcReadingRow[];
  try {
    store = readStore(storePath);
  } catch (e) {
    process.stderr.write(`crc-reading: ${(e as Error).message}\n`);
    return CRC_READING_REFUSED;
  }
  const previous = store.length === 0 ? null : store[store.length - 1];
  for (const line of deltaLines(previous, row)) process.stdout.write(`${line}\n`);

  for (const column of [row.allRounds, row.measuredOnly] as const) {
    for (const r of column.refusals) {
      process.stdout.write(`  #${r.number} UNMEASURED ${r.refusal}: ${r.detail}\n`);
    }
  }

  // THE INVARIANT, STATED ONCE, AND EVERY REFUSAL IN `main` CHECKED AGAINST
  // IT — round 11's recommendation, taken instead of patching the one gap:
  //
  //   No refusal that can be decided from data already in hand may be
  //   ordered after a write whose repetition COMPOUNDS, or after a write
  //   that must stay in step with another.
  //
  // The six refusals, audited in one pass:
  //
  //   1. a bad argument            — before everything
  //   2. an unreadable `--from`    — before everything
  //   3. a premise violation       — before both compounding writes
  //   4. an unreadable store       — before both
  //   5. an unreadable or marker-less `--write-spec` — before both
  //   6. `writeSpec` refusing a derived document — before both, since
  //      round 9; the only way to decide it is to call it, so it is called
  //      first (asking `mayWrite` here would be a second decider of the
  //      question `lib/write-spec.ts` exists to answer once)
  //
  // `--save` is the ONE write ordered before a refusal, and it is declared
  // rather than overlooked: it dumps the fetched entries so a premise
  // failure can be re-run with `--from` instead of re-fetching, which is
  // the case it exists for. It is idempotent — the same page writes the
  // same bytes — so repeating it compounds nothing and it is in step with
  // nothing. Both properties are asserted in `test/crc-reading.test.ts`.
  //
  //
  // `--record --write-spec` is the documented recipe, so the two run
  // together; splicing after recording meant a missing marker exited 1 with
  // the store ALREADY carrying the row. Exit 1 reads as "nothing happened",
  // and the honest retry — the same command again — appended a SECOND row
  // for the same range. The parity suite would catch the divergence
  // eventually; this script's own exit code did not.
  //
  // It is not atomic and does not claim to be: two writes can still part
  // company on a disk error. What it buys is that no refusal this program
  // can *decide* leaves the store ahead of the document.
  //
  // THE DOCUMENT IS WRITTEN FIRST, and that ordering is the invariant, not
  // a preference. Round 8 routed the spec write through `writeSpec`, which
  // asks `mayWrite` and can refuse — a refusal path this block's own
  // comment had just finished claiming did not exist, added two steps
  // below the claim. Round 9 caught it. Asking `mayWrite` here instead
  // would be a second decider of the question `lib/write-spec.ts` exists
  // to answer once, so the fix is order: the only way to know whether
  // `writeSpec` refuses is to call it, so it is called before the store is
  // touched. A disk error between the two now leaves the DOCUMENT ahead of
  // the store, which is the harmless direction — a retry writes the row
  // once rather than twice.
  let specWrite: { readonly at: string; readonly text: string; readonly label: string } | null = null;
  if (args.writeSpec !== null) {
    const at = join(process.cwd(), args.writeSpec);
    let document: string;
    try {
      document = readFileSync(at, "utf-8");
    } catch (e) {
      process.stderr.write(
        `crc-reading: could not read ${args.writeSpec}: ${(e as Error).message}\n`,
      );
      return CRC_READING_REFUSED;
    }
    const spliced = spliceCrcBlock(document, row);
    if (spliced === null) {
      // A document that cannot say where its generated block goes is refused
      // rather than having one appended somewhere plausible.
      process.stderr.write(
        `crc-reading: ${args.writeSpec} carries no crc-reading begin/end markers\n`,
      );
      return CRC_READING_REFUSED;
    }
    specWrite = { at, text: spliced, label: args.writeSpec };
  }

  if (specWrite !== null) {
    // `writeSpec`, not `writeFileSync`. This puts bytes on a path under
    // `specs/`, so it goes through the chokepoint that asks whether the
    // document is derived (#1552) — and the sweep names any raw primitive
    // aimed at a spec path, which is how this one was found. A destructured
    // binding here previously hid it behind an opaque-target ratchet entry:
    // the target was unresolvable, so the stricter check never ran.
    const result = writeSpec(specWrite.at, specWrite.text, { label: specWrite.label });
    if (!result.written) {
      process.stdout.write(`${result.refusal}\n`);
      return CRC_READING_REFUSED;
    }
    process.stdout.write(`rendered the block into ${args.writeSpec}\n`);
  }

  if (args.record) {
    writeFileSync(storePath, `${JSON.stringify([...store, row], null, 2)}\n`);
    process.stdout.write(`\nrecorded row ${store.length + 1} in ${args.store}\n`);
  } else {
    process.stdout.write("\nnot recorded — rerun with --record to append this row\n");
  }
  return 0;
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
