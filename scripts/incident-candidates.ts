/**
 * List the past incidents a person could turn into rows of the incident case
 * set (#1658).
 *
 * Usage:
 *   bun scripts/incident-candidates.ts [--repo owner/name] [--ref origin/main] [--project-root <dir>]
 *
 * Searches two places and says how much of each it read:
 *
 *   - the history of `--ref`: every commit whose subject is git's revert
 *     form, `Revert "<title>"`. When it was squash-merged as `(#M)`, the
 *     body of pull request M is read, and a `Reverts owner/name#N` line
 *     there names the cause. Otherwise a quoted title ending ` (#N)` gives N
 *     as a hint from the subject, and with neither a person names it. A body
 *     that was not read lists the cause as UNMEASURED (#3229).
 *   - the tracker: every closed issue labelled `bug` or `from-consumer`, and
 *     the merged pull requests that closed it. These are fix-forwards, and
 *     which pull request caused each one is for a person to name.
 *
 * Each candidate is marked when its fixing pull request is already a row of
 * `evals/incident-cases/cases.json`, so a run after an incident shows the
 * rows the set is missing.
 *
 * **An empty result is a reading, not a pass.** It prints `EMPTY` beside
 * every population searched and its count. A source that cannot be read, a
 * shallow clone, a tracker read shorter than the total it reported (issues,
 * or one issue's closing pull requests), or a case set that does not parse is
 * `UNMEASURED`: nothing is listed and it exits
 * {@link REFUSAL_EXIT}. Writes nothing.
 *
 * The repository is `--repo`, then `GITHUB_REPOSITORY`, then the origin
 * remote. GitHub is read with `gh`, with `GH_TOKEN` removed.
 */
import { resolve } from "path";

import { nextCursor } from "../lib/graphql-cursor";
import {
  incidentCandidates,
  incidentGap,
  readIncidentCases,
  revertOf,
  type CauseReading,
  type Commit,
  type LabelPopulation,
  type TrackerIssue,
} from "../lib/incident-cases";
import { ghWithoutGhToken, type GraphQlExec } from "../lib/live-issues";
import { resolveRepo } from "./status-view";

/** The labels whose closed issues are candidates. */
export const LABELS = ["bug", "from-consumer"] as const;

/** A reading that could not be taken, or a run asked for wrongly. */
export const REFUSAL_EXIT = 2;

/** What the script reads. Injected so a test never shells out to GitHub. */
export interface CandidateSources {
  closedIssues: (repo: string, label: string) => Promise<LabelPopulation>;
  /** Every commit on `ref`. Throws on a history it cannot read whole. */
  history: (root: string, ref: string) => Promise<Commit[]>;
  /** Each pull request's body by number, null for a number that is an issue. Throws on a read it cannot finish. */
  pullRequestBodies: (repo: string, numbers: number[]) => Promise<Map<number, string | null>>;
}

const CLOSED_BY_LABEL_QUERY = `query($owner: String!, $name: String!, $label: String!, $after: String) {
  repository(owner: $owner, name: $name) {
    issues(labels: [$label], states: CLOSED, first: 100, after: $after) {
      totalCount
      pageInfo { hasNextPage endCursor }
      nodes {
        number title stateReason
        closedByPullRequestsReferences(first: 10, includeClosedPrs: false) { totalCount nodes { number mergedAt } }
      }
    }
  }
}`;

interface ClosedPage {
  totalCount: number;
  pageInfo: unknown;
  nodes: {
    number: number;
    title: string;
    stateReason: string | null;
    closedByPullRequestsReferences: { totalCount: number; nodes: { number: number; mergedAt: string | null }[] } | null;
  }[];
}

/**
 * Every closed issue with `label`, paged to the end. Throws on a page it
 * cannot follow, and on an issue whose closing pull requests did not come
 * back whole: a merged fix cut from that list reads as an issue nothing fixed
 * (round 1 of #3120).
 *
 * `includeClosedPrs: false` still returns MERGED pull requests: GitHub's
 * "closed" there means closed unmerged. Measured on #2576, whose merged fix
 * #2578 comes back with `false`, `true` and the argument omitted alike.
 */
export async function readClosedLabel(repo: string, label: string, exec: GraphQlExec = ghWithoutGhToken): Promise<LabelPopulation> {
  const [owner, name] = repo.split("/");
  const issues: TrackerIssue[] = [];
  let totalCount = 0;
  let after: string | null = null;
  for (;;) {
    const raw = exec([
      "api",
      "graphql",
      "-f",
      `query=${CLOSED_BY_LABEL_QUERY}`,
      "-f",
      `owner=${owner}`,
      "-f",
      `name=${name}`,
      "-f",
      `label=${label}`,
      ...(after === null ? [] : ["-f", `after=${after}`]),
    ]);
    const page = (JSON.parse(raw) as { data: { repository: { issues: ClosedPage } } }).data.repository.issues;
    totalCount = page.totalCount;
    for (const n of page.nodes) {
      const prs = n.closedByPullRequestsReferences;
      if (prs === null || prs.nodes.length !== prs.totalCount) {
        throw new Error(`#${n.number}: its closing pull requests were ${prs === null ? "not returned" : `cut to ${prs.nodes.length} of ${prs.totalCount}`}`);
      }
      issues.push({
        number: n.number,
        title: n.title,
        stateReason: n.stateReason,
        closingPrs: prs.nodes.map(p => ({ number: p.number, mergedAt: p.mergedAt })),
      });
    }
    const next = nextCursor(page.pageInfo);
    if (next.kind === "done") return { label, totalCount, issues };
    if (next.kind === "unreadable") throw new Error(`closed issues labelled ${label}: ${next.why}`);
    after = next.cursor;
  }
}

/** How many numbers one body query asks for. A body can run to 65,536 characters. */
const BODIES_PER_QUERY = 50;

/** What `gh` says when a number names no issue or pull request in the repository. */
const NOT_FOUND = /Could not resolve to an issue or pull request with the number of/;

/**
 * The body of each numbered pull request, `BODIES_PER_QUERY` to a query.
 * A number that is an issue maps to null: the subject's `(#N)` was not a
 * squash suffix, so there is no body to read.
 *
 * One number naming nothing at all fails its whole query, so a query that
 * fails is asked again a number at a time. A number that fails alone with
 * `gh`'s not-found message maps to null like an issue: one bad subject
 * makes one cause UNMEASURED and leaves the rest of the run listed. Any
 * other failure throws, and so does a reply missing a number or a body, so
 * an unread body never reads as one with no `Reverts` line.
 */
export async function readPullRequestBodies(
  repo: string,
  numbers: number[],
  exec: GraphQlExec = ghWithoutGhToken,
): Promise<Map<number, string | null>> {
  const [owner, name] = repo.split("/");
  const out = new Map<number, string | null>();
  const ask = (chunk: number[]) => {
    // Each number is an integer the subject parse produced, so it is safe
    // inside the query text; GraphQL has no variable for an alias.
    const fields = chunk.map(n => `n${n}: issueOrPullRequest(number: ${n}) { __typename ... on PullRequest { number body } }`);
    const query = `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${fields.join(" ")} } }`;
    return exec(["api", "graphql", "-f", `query=${query}`, "-f", `owner=${owner}`, "-f", `name=${name}`]);
  };
  for (let at = 0; at < numbers.length; at += BODIES_PER_QUERY) {
    const chunk = numbers.slice(at, at + BODIES_PER_QUERY);
    let raw: string;
    try {
      raw = ask(chunk);
    } catch (e) {
      if (chunk.length > 1) {
        for (const n of chunk) for (const [k, body] of await readPullRequestBodies(repo, [n], exec)) out.set(k, body);
        continue;
      }
      if (!NOT_FOUND.test((e as Error).message)) throw e;
      out.set(chunk[0]!, null);
      continue;
    }
    const nodes = (JSON.parse(raw) as { data?: { repository?: Record<string, { __typename?: string; body?: unknown } | null> | null } }).data
      ?.repository;
    for (const n of chunk) {
      const node = nodes?.[`n${n}`];
      if (node === undefined || node === null) throw new Error(`#${n}: the reply did not include it`);
      if (node.__typename === "Issue") {
        out.set(n, null);
        continue;
      }
      if (node.__typename !== "PullRequest" || typeof node.body !== "string") {
        throw new Error(`#${n}: its body did not come back as text`);
      }
      out.set(n, node.body);
    }
  }
  return out;
}

/** How the listing says where a cause came from. */
function describeCause(cause: CauseReading, fixedBy: number[]): string {
  const subject = (n: number | null) => (n === null ? "" : `; its subject names #${n}`);
  switch (cause.from) {
    case "body":
      return `cause: #${cause.cause}, from #${fixedBy[0]}'s body${cause.subject === cause.cause ? "" : subject(cause.subject)}`;
    case "subject":
      return `cause: #${cause.cause}, a hint from the subject that a person confirms`;
    case "unmeasured":
      return `cause: UNMEASURED, ${cause.why}${subject(cause.subject)}`;
    case "none":
      return "cause: a person names it";
  }
}

function git(root: string, args: string[]): string {
  const p = Bun.spawnSync(["git", "-C", root, ...args]);
  if (p.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${new TextDecoder().decode(p.stderr).trim().slice(0, 300)}`);
  return new TextDecoder().decode(p.stdout);
}

export const LIVE_SOURCES: CandidateSources = {
  closedIssues: async (repo, label) => readClosedLabel(repo, label),
  pullRequestBodies: async (repo, numbers) => readPullRequestBodies(repo, numbers),
  history: async (root, ref) => {
    // A shallow clone holds a slice of the history, and a slice with no
    // revert in it reads exactly like a history with none.
    if (git(root, ["rev-parse", "--is-shallow-repository"]).trim() === "true") {
      throw new Error(`${root} is a shallow clone, so the history of ${ref} is incomplete`);
    }
    return git(root, ["log", "--format=%H%x09%s", "--end-of-options", ref, "--"])
      .split("\n")
      .filter(l => l !== "")
      .map(l => ({ sha: l.slice(0, l.indexOf("\t")), subject: l.slice(l.indexOf("\t") + 1) }));
  },
};

function flag(argv: string[], name: string): string | null {
  const i = argv.indexOf(name);
  return i === -1 ? null : (argv[i + 1] ?? "");
}

function refuse(why: string): number {
  console.error(`incident-candidates: UNMEASURED — ${why}. Nothing is listed.`);
  return REFUSAL_EXIT;
}

export async function main(
  argv: string[],
  root = process.cwd(),
  sources: CandidateSources = LIVE_SOURCES,
  env: Record<string, string | undefined> = process.env,
): Promise<number> {
  const rootFlag = flag(argv, "--project-root");
  if (rootFlag === "") return refuse("--project-root needs a directory after it");
  const projectRoot = rootFlag === null ? root : resolve(rootFlag);
  const ref = flag(argv, "--ref") ?? "origin/main";
  if (ref === "") return refuse("--ref needs a ref after it");
  const repo = resolveRepo(argv, env, projectRoot);
  if (repo === null || !/^[^/\s]+\/[^/\s]+$/.test(repo)) {
    return refuse(`no repository to read: name it with --repo owner/name, not ${JSON.stringify(repo ?? "nothing")}`);
  }

  const set = readIncidentCases(projectRoot);
  if (set.reading === "REFUSED") return refuse(`the case set could not be read (${set.problems.join("; ")})`);

  let commits: Commit[];
  let revertBodies: Map<number, string | null>;
  const labels: LabelPopulation[] = [];
  try {
    commits = await sources.history(projectRoot, ref);
    const revertPrs = new Set(commits.flatMap(c => revertOf(c.subject)?.revertPr ?? []));
    revertBodies = await sources.pullRequestBodies(repo, [...revertPrs]);
    for (const label of LABELS) labels.push(await sources.closedIssues(repo, label));
  } catch (e) {
    return refuse(`a source could not be read (${(e as Error).message})`);
  }

  const r = incidentCandidates({ ref, repo, commits, labels, set: set.rows, revertBodies });
  if (r.reading === "UNMEASURED") return refuse(r.why);

  console.log(`incident-candidates: ${r.reading} — searched ${repo}:`);
  for (const s of r.searched) console.log(`  ${s}`);
  for (const c of r.candidates) {
    const fix = c.fixedBy.length === 0 ? "no pull request" : c.fixedBy.map(n => `#${n}`).join(", ");
    console.log(`${c.inSet ? "in set " : "missing"}  ${c.source}  ${c.fixKind} by ${fix}; ${describeCause(c.cause, c.fixedBy)} — ${c.title}`);
  }
  if (r.reading === "EMPTY") {
    console.log("incident-candidates: EMPTY is a reading of the populations above, not a pass. A person can still add a case by hand.");
  }
  // The last line, so a job summary that keeps only the tail keeps the count
  // (#3127). A count of zero is a reading of the populations above.
  console.log(incidentGap(r.candidates).line);
  return 0;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
