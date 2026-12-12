/**
 * The files one open pull request changes, every page of them (#4439).
 *
 * Covers SC-2786 (specs/SPEC-TO-BOARD-PIPELINE-SPEC.md) for pull requests of
 * more than one page of files, and feeds SC-2741's fill.
 *
 * `board-ready` and `board-mirror --ready` list the open pull requests with
 * `files(first:100)`. A pull request changing more files than that came back
 * with `hasNextPage: true`, and both scripts refused the whole run — so one
 * large pull request stopped every fill. This reads the rest by cursor, one
 * query per further page, so the pull request's files are all held.
 *
 * A page that cannot be read is still UNMEASURED: a pull request whose later
 * files were not read is not one that changes nothing more, and seating an
 * issue onto one of them is the failure SC-2786 exists to prevent. Paging
 * goes through `nextCursor`, the one decider of "is there another page".
 */

import { nextCursor } from "./graphql-cursor";

/** One further page of one pull request's files. */
export const PR_FILES_PAGE_QUERY = `query($o:String!,$n:String!,$p:Int!,$c:String){repository(owner:$o,name:$n){
  pullRequest(number:$p){files(first:100,after:$c){pageInfo{hasNextPage endCursor} nodes{path}}}}}`;

/** GitHub lists at most 3,000 files per pull request: 30 pages. Past this, something is looping. */
const MAX_FURTHER_PAGES = 40;

export type OpenPrFiles = { paths: string[] } | { unmeasured: string };

export async function readOpenPrFiles(
  graphql: (query: string, vars: Record<string, unknown>) => Promise<any>,
  repo: { owner: string; name: string },
  pr: unknown,
): Promise<OpenPrFiles> {
  const first = pr as { number?: unknown; files?: { nodes?: unknown; pageInfo?: unknown } } | null;
  const label = `PR #${first?.number}`;
  const files = first?.files;
  if (!Array.isArray(files?.nodes) || typeof (files?.pageInfo as any)?.hasNextPage !== "boolean") {
    return { unmeasured: `${label} came back with no readable files connection, so its files cannot be held` };
  }
  const paths: string[] = [];
  const take = (nodes: unknown[]) => {
    for (const f of nodes) {
      const path = (f as { path?: unknown } | null)?.path;
      if (typeof path === "string") paths.push(path);
    }
  };
  take(files.nodes as unknown[]);
  let step = nextCursor(files.pageInfo);
  for (let n = 0; ; n++) {
    if (step.kind === "unreadable") {
      return { unmeasured: `${label}: its files read could not tell whether more pages exist: ${step.why}` };
    }
    if (step.kind === "done") return { paths };
    if (n >= MAX_FURTHER_PAGES) {
      return { unmeasured: `${label} has more than ${MAX_FURTHER_PAGES + 1} pages of files, so the rest were not read` };
    }
    let page: any;
    try {
      const d = await graphql(PR_FILES_PAGE_QUERY, {
        o: repo.owner,
        n: repo.name,
        p: first?.number,
        c: step.cursor,
      });
      page = d?.repository?.pullRequest?.files;
    } catch (e) {
      return {
        unmeasured: `${label} changes more than ${100 * (n + 1)} files and a later page of them could not be read (${
          e instanceof Error ? e.message : String(e)
        }), so the files past it could be seated onto`,
      };
    }
    if (!Array.isArray(page?.nodes)) {
      return {
        unmeasured: `${label} changes more than ${100 * (n + 1)} files and a later page of them came back with no nodes list, so the files past it could be seated onto`,
      };
    }
    take(page.nodes);
    step = nextCursor(page.pageInfo);
  }
}
