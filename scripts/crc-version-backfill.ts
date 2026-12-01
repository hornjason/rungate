/**
 * Give a stored CRC reading the published-version tally it was taken without
 * (#3200, CRC-M14).
 *
 * bun scripts/crc-version-backfill.ts --date 2026-10-27 --as-of 2026-10-28T00:30:46Z
 * bun scripts/crc-version-backfill.ts --date 2026-11-10 --as-of 2026-11-10T14:07:46Z \
 *   --write-spec specs/CODE-REVIEW-CONVERGENCE-SPEC.md
 *
 * #3133 made every new ledger round record `version`, and every new reading
 * tally them. The rows stored before it name no version. Their rounds are
 * still recoverable, because every round's `merge` sha is a commit whose
 * `.github/workflows/ai-review.yml` names the pin the job ran. That holds even
 * for rounds a ledger later evicted, because GitHub keeps each edit of the
 * ledger comment.
 *
 * So this script fetches the row's range BY NUMBER, which reaches ranges
 * `crc-reading`'s newest-first page cannot. It fetches every comment with its
 * edit history and rebuilds each ledger as it stood at `--as-of`. It then
 * hands `backfillVersions` the rebuilt range and the pin at each round's
 * commit. `backfillVersions` refuses unless the rebuilt range reproduces
 * every population field of the stored row. Only then is `versions` written,
 * marked as derived, and nothing else in the row changes.
 *
 * `--as-of` has no default. The instant a row was taken is not stored. The
 * commit that stored it is a good guess, and the population check is what
 * says whether the guess was right.
 *
 * `--from <evidence.json>` reads `{ pullRequests, workflows }` instead of
 * fetching: `pullRequests` holds `HistoricPullRequest`s, and `workflows` maps
 * each merge sha to the workflow's text, or to `null` where the file was absent.
 */

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { tryLoadRungateConfig } from "../lib/config-loader.ts";
import {
  backfillVersions,
  CRC_BLOCK_BEGIN,
  entryAsOf,
  pinInWorkflow,
  spliceCrcBlock,
  type CrcEntry,
  type CrcReadingRow,
  type HistoricPullRequest,
} from "../lib/crc-reading.ts";
import { AI_REVIEW_LEDGER_MERGE_KEY, ledgerRawRounds } from "../lib/ai-review-rounds.ts";
import { writeSpec } from "../lib/write-spec.ts";

/** Every refusal exits with this, so a test can remove all of them at once. */
export const CRC_BACKFILL_REFUSED = 1;

/** GraphQL's login for the Actions bot, as `crc-reading` filters on it. */
const LEDGER_AUTHOR_LOGIN = "github-actions";
const WORKFLOW_PATH = ".github/workflows/ai-review.yml";
const DEFAULT_STORE = "specs/crc-readings.json";
const REPO_FORMAT = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const SHA_FORMAT = /^[0-9a-f]{7,40}$/;
const CHUNK = 10;

interface Args {
  date: string;
  asOf: string;
  repo: string | null;
  store: string;
  from: string | null;
  writeSpec: string | null;
}

interface Evidence {
  readonly pullRequests: readonly HistoricPullRequest[];
  readonly workflows: Readonly<Record<string, string | null>>;
}

const VALUE_FLAGS: readonly string[] = ["--date", "--as-of", "--repo", "--store", "--from", "--write-spec"];

function parseArgs(argv: readonly string[]): Args | { error: string } {
  const out: Args = { date: "", asOf: "", repo: null, store: DEFAULT_STORE, from: null, writeSpec: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!VALUE_FLAGS.includes(a)) return { error: `unexpected argument ${JSON.stringify(a)}` };
    // A flag given last would otherwise read as "", which `--store` and
    // `--write-spec` resolve to the working directory itself.
    const v = argv[++i];
    if (v === undefined || v === "") return { error: `${a} needs a value` };
    if (a === "--date") out.date = v;
    else if (a === "--as-of") out.asOf = v;
    else if (a === "--repo") out.repo = v;
    else if (a === "--store") out.store = v;
    else if (a === "--from") out.from = v;
    else out.writeSpec = v;
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(out.date)) return { error: "--date must be the stored row's ISO day" };
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(out.asOf) || Number.isNaN(Date.parse(out.asOf))) {
    return { error: "--as-of must be a UTC instant, e.g. 2026-10-28T00:30:46Z" };
  }
  if (out.repo !== null && !REPO_FORMAT.test(out.repo)) {
    return { error: `--repo ${JSON.stringify(out.repo)} is not owner/name` };
  }
  return out;
}

function gh(args: readonly string[]): { ok: true; stdout: string } | { ok: false; stderr: string } {
  const res = spawnSync("gh", args, { encoding: "utf8", maxBuffer: 1024 * 1024 * 1024 });
  return res.status === 0 ? { ok: true, stdout: res.stdout } : { ok: false, stderr: (res.stderr || "").trim() };
}

interface RawComment {
  author: { login: string } | null;
  createdAt: string;
  body: string;
  userContentEdits: { totalCount: number; nodes: { editedAt: string; diff: string | null }[] };
}

/** The range, by number, every comment with its edit history. */
function fetchPullRequests(repo: string, lo: number, hi: number): HistoricPullRequest[] | { error: string } {
  const [owner, name] = repo.split("/");
  const out: HistoricPullRequest[] = [];
  for (let n = lo; n <= hi; n += CHUNK) {
    const nums = Array.from({ length: Math.min(CHUNK, hi - n + 1) }, (_, i) => n + i);
    const fields =
      "__typename ... on PullRequest{number mergedAt comments(first:100){totalCount nodes{author{login} " +
      "createdAt body userContentEdits(first:100){totalCount nodes{editedAt diff}}}}}";
    const query = `{repository(owner:"${owner}",name:"${name}"){${nums
      .map(k => `p${k}:issueOrPullRequest(number:${k}){${fields}}`)
      .join(" ")}}}`;
    const res = gh(["api", "graphql", "-f", `query=${query}`]);
    if (!res.ok) return { error: `gh api graphql failed: ${res.stderr}` };
    let repoNode: Record<string, unknown>;
    try {
      repoNode = JSON.parse(res.stdout).data.repository;
    } catch (e) {
      return { error: `gh api graphql returned no repository: ${(e as Error).message}` };
    }
    for (const k of nums) {
      const node = repoNode[`p${k}`] as
        | { __typename: string; number: number; mergedAt: string | null; comments: { totalCount: number; nodes: RawComment[] } }
        | null;
      if (node === null || node === undefined || node.__typename !== "PullRequest") continue;
      out.push({
        number: node.number,
        mergedAt: node.mergedAt,
        commentsComplete: node.comments.totalCount <= node.comments.nodes.length,
        comments: node.comments.nodes.map(c => ({
          author: c.author?.login ?? null,
          createdAt: c.createdAt,
          body: c.body,
          edits: c.userContentEdits.nodes.map(e => ({ editedAt: e.editedAt, body: e.diff })),
          editsComplete: c.userContentEdits.totalCount <= c.userContentEdits.nodes.length,
        })),
      });
    }
  }
  return out;
}

/** The workflow at each sha: its text, or `null` where the file is absent. */
function fetchWorkflows(
  repo: string,
  shas: readonly string[],
): { workflows: Record<string, string | null> } | { error: string } {
  const out: Record<string, string | null> = {};
  for (const sha of shas) {
    if (!SHA_FORMAT.test(sha)) return { error: `a round's merge ${JSON.stringify(sha)} is not a commit sha` };
    const res = gh(["api", "-H", "Accept: application/vnd.github.raw", `repos/${repo}/contents/${WORKFLOW_PATH}?ref=${sha}`]);
    if (res.ok) out[sha] = res.stdout;
    // 404: the file is absent at that commit, or GitHub no longer serves the
    // commit. Either way no pin can be read and the round is not resolved.
    // Any other failure is not an answer, and a network error must not read
    // as "this round names no version".
    else if (/HTTP 404/.test(res.stderr)) out[sha] = null;
    else return { error: `reading ${WORKFLOW_PATH} at ${sha} failed: ${res.stderr}` };
  }
  return { workflows: out };
}

function mergeShas(entries: readonly CrcEntry[]): string[] {
  const shas = new Set<string>();
  for (const e of entries) {
    for (const r of ledgerRawRounds(e.body) ?? []) {
      const sha = r !== null && typeof r === "object" ? (r as Record<string, unknown>)[AI_REVIEW_LEDGER_MERGE_KEY] : null;
      if (typeof sha === "string" && sha !== "") shas.add(sha);
    }
  }
  return [...shas].sort();
}

function refuse(message: string): number {
  process.stderr.write(`crc-version-backfill: ${message}\n`);
  return CRC_BACKFILL_REFUSED;
}

export function main(argv: readonly string[]): number {
  const args = parseArgs(argv);
  if ("error" in args) {
    process.stderr.write(
      "usage: bun scripts/crc-version-backfill.ts --date <row day> --as-of <UTC instant> " +
        "[--repo owner/name] [--store <path>] [--from <evidence.json>] [--write-spec <path>]\n",
    );
    return refuse(args.error);
  }
  const storePath = join(process.cwd(), args.store);
  if (!existsSync(storePath)) return refuse(`${args.store} does not exist`);
  const storeText = readFileSync(storePath, "utf-8");
  let store: CrcReadingRow[];
  try {
    const parsed: unknown = JSON.parse(storeText);
    if (!Array.isArray(parsed)) return refuse(`${args.store} is not a JSON array of readings`);
    store = parsed as CrcReadingRow[];
  } catch (e) {
    return refuse(`${args.store} is not JSON: ${(e as Error).message}`);
  }
  const at = store.flatMap((r, i) => (r.date === args.date ? [i] : []));
  if (at.length !== 1) return refuse(`${args.store} holds ${at.length} rows dated ${args.date}; exactly one is needed`);
  const index = at[0];
  const stored = store[index];
  const asOf = Date.parse(args.asOf);

  let evidence: Evidence;
  let repo: string | null = null;
  if (args.from !== null) {
    try {
      evidence = JSON.parse(readFileSync(args.from, "utf-8")) as Evidence;
    } catch (e) {
      return refuse(`could not read ${args.from}: ${(e as Error).message}`);
    }
    if (!Array.isArray(evidence?.pullRequests) || evidence.workflows === null || typeof evidence.workflows !== "object") {
      return refuse(`${args.from} holds no pullRequests array and workflows map`);
    }
  } else {
    const declared = args.repo ?? tryLoadRungateConfig(process.cwd())?.repo ?? null;
    if (typeof declared !== "string" || !REPO_FORMAT.test(declared)) {
      return refuse("UNMEASURED: no repository. Pass --repo owner/name, or declare `repo` in the rungate config");
    }
    repo = declared;
    const prs = fetchPullRequests(repo, stored.lo, stored.hi);
    if ("error" in prs) return refuse(prs.error);
    evidence = { pullRequests: prs, workflows: {} };
  }

  const entries: CrcEntry[] = [];
  for (const pr of evidence.pullRequests) {
    if (pr.number < stored.lo || pr.number > stored.hi) continue;
    const e = entryAsOf(pr, asOf, LEDGER_AUTHOR_LOGIN);
    if ("unrebuildable" in e) return refuse(`UNMEASURED ${e.unrebuildable}: ${e.detail}`);
    entries.push(e);
  }

  let workflows = evidence.workflows;
  if (repo !== null) {
    const fetched = fetchWorkflows(repo, mergeShas(entries));
    if ("error" in fetched) return refuse(fetched.error);
    workflows = fetched.workflows;
  }
  const pinAt = (sha: string): string | null => {
    const text = workflows[sha];
    return typeof text === "string" ? pinInWorkflow(text) : null;
  };

  const result = backfillVersions(stored, entries, pinAt, args.asOf);
  if ("refusal" in result) return refuse(`${result.refusal}: ${result.detail}`);
  const row = result.row;
  const v = row.versions;
  process.stdout.write(
    `row ${args.date} (#${row.lo}–#${row.hi}): ${JSON.stringify(v?.recorded)}, ` +
      `${v?.unrecorded} not resolved, ${v?.derived?.rounds ?? 0} derived, of ${row.split.total} rounds\n`,
  );

  // The block renders the LAST row only.
  let doc: PlannedWrite | null = null;
  if (args.writeSpec !== null) {
    if (index !== store.length - 1) {
      process.stdout.write(`${args.writeSpec} renders the last row, not this one; left as it is\n`);
    } else {
      const docPath = join(process.cwd(), args.writeSpec);
      if (!existsSync(docPath)) return refuse(`${args.writeSpec} does not exist`);
      const document = readFileSync(docPath, "utf-8");
      const spliced = spliceCrcBlock(document, row);
      if (spliced === null) return refuse(`${args.writeSpec} carries no ${CRC_BLOCK_BEGIN.slice(0, 28)}… markers`);
      doc = { path: docPath, label: args.writeSpec, before: document, after: spliced };
    }
  }
  const next = store.map((r, i) => (i === index ? row : r));
  const failed = writeDocumentThenStore(doc, {
    path: storePath,
    label: args.store,
    before: storeText,
    after: `${JSON.stringify(next, null, 2)}\n`,
  });
  if (failed !== null) return refuse(failed);
  if (doc !== null) process.stdout.write(`rendered the block into ${doc.label}\n`);
  process.stdout.write(`wrote the tally into row ${index + 1} of ${args.store}\n`);
  return 0;
}

/** One file to write, and the text it must still hold when written. */
export interface PlannedWrite {
  readonly path: string;
  readonly label: string;
  readonly before: string;
  readonly after: string;
}

type Writer = (path: string, content: string, opts: { label: string; expected: string }) => {
  readonly written: boolean;
  readonly refusal?: string | null;
};

/**
 * The document, then the store, as `crc-reading` orders them. A refusal at
 * the document leaves the store untouched. A refusal at the store, which
 * happens when something changed it during the minutes of fetching, puts the
 * document back, so the spec never renders a tally the store does not hold
 * (#3200). Returns `null` when both were written, or why not.
 */
export function writeDocumentThenStore(
  doc: PlannedWrite | null,
  store: PlannedWrite,
  write: Writer = writeSpec,
): string | null {
  if (doc !== null) {
    const d = write(doc.path, doc.after, { label: doc.label, expected: doc.before });
    if (!d.written) return d.refusal ?? `${doc.label} was not written`;
  }
  const s = write(store.path, store.after, { label: store.label, expected: store.before });
  if (s.written) return null;
  const why = s.refusal ?? `${store.label} was not written`;
  if (doc === null) return why;
  const undo = write(doc.path, doc.before, { label: doc.label, expected: doc.after });
  return undo.written
    ? `${why}; ${doc.label} was put back as it was`
    : `${why}; ${doc.label} could NOT be put back (${undo.refusal ?? "no reason given"}) and renders a tally ${store.label} does not hold`;
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
