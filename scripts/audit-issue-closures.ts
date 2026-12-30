/**
 * The outcome check that replaces IssueCloseGuard as the control (#144).
 *
 * Usage:
 *   bun scripts/audit-issue-closures.ts --repo owner/name [--limit 100]
 *   bun scripts/audit-issue-closures.ts --repo owner/name --apply
 *   bun scripts/audit-issue-closures.ts --repo owner/name --apply --reopen
 *   bun scripts/audit-issue-closures.ts --repo owner/name --issue N --apply --reopen   # one issue (issues: closed)
 *   bun scripts/audit-issue-closures.ts --fixture <file.json>   # offline
 *
 * The hook predicts, from a command string, whether a close will happen.
 * Five security-review rounds proved that is an unwinnable differential. This
 * reads what actually happened, which does not care how it was phrased —
 * including the form the issue names, `gh api -X PATCH repos/o/n/issues/N -f
 * state=closed`, which mentions neither of the words the hook looks for.
 *
 * The decision lives in `lib/issue-closure-audit.ts` so there is one binding
 * to mutate and so both fixtures run without a network. This file fetches,
 * calls it, and acts.
 *
 * DEFAULT IS READ-ONLY. `--apply` is required to label anything and
 * `--reopen` to reopen anything, because a scheduled job that writes by
 * default is one bad predicate away from editing the whole tracker.
 *
 * ONE PROPERTY THIS FILE MUST KEEP, asserted by
 * test/audit-issue-closures.test.ts: every refusal exits through
 * REFUSE_EXIT, declared exactly once. The test builds a mutant copy with it
 * zeroed and runs each negative case twice.
 */

import { readFileSync } from "fs";
import {
  AUDIT_EPOCH,
  closedWithoutRecord,
  report,
  shouldReopen,
  sandboxRefusal,
  toClosedIssue,
  toMergedCloser,
  openWithMergedCloser,
  openCloserReport,
  mergedPullNodes,
  CROSS_REFERENCE_FIELD,
  EXEMPT_LABEL,
  FINDING_LABEL,
  LABEL_FOR_KIND,
  LINK_LOST_LABEL,
  type ClosedIssue,
  type MergedCloser,
  type OpenCloserReading,
} from "../lib/issue-closure-audit";
import { nextCursor } from "../lib/graphql-cursor";
import { addLabels, createGitHubClient, parseOwnerRepo, updateIssue } from "../lib/github";

/** The one exit code every refusal travels through. */
export const REFUSE_EXIT = 1;

function arg(name: string): string | null {
  const i = process.argv.indexOf(`--${name}`);
  return i !== -1 && i + 1 < process.argv.length ? process.argv[i + 1] : null;
}
const flag = (name: string) => process.argv.includes(`--${name}`);

function refuse(message: string): never {
  console.error(`AUDIT REFUSED: ${message}`);
  process.exit(REFUSE_EXIT);
}

/**
 * The one place a client is made, so the P-055 sandbox guard sits before every
 * call that can reach GitHub (`sandboxRefusal`, #5426).
 */
function auditClient(): ReturnType<typeof createGitHubClient> {
  const why = sandboxRefusal(process.env, flag("apply"));
  if (why !== null) refuse(why);
  return createGitHubClient();
}

/** The two windows `ISSUE_FIELDS` opens on every issue; a longer list is paged (#5433). */
const FIRST_LABELS = 30;
const REF_WINDOW = 100;
/** Pages followed per window before the issue reads UNMEASURED: a bound, never a silent stop. */
const MAX_PAGES = 50;

const LABELS_PAGE = `
query($owner: String!, $name: String!, $number: Int!, $labelsAfter: String!) {
  repository(owner: $owner, name: $name) {
    issue(number: $number) {
      labels(first: 100, after: $labelsAfter) { pageInfo { hasNextPage endCursor } nodes { name } }
    }
  }
}`;

const REFS_PAGE = `
query($owner: String!, $name: String!, $number: Int!, $refsBefore: String!) {
  repository(owner: $owner, name: $name) {
    issue(number: $number) {
      ${CROSS_REFERENCE_FIELD}: timelineItems(last: ${REF_WINDOW}, before: $refsBefore, itemTypes: [CROSS_REFERENCED_EVENT]) {
        pageInfo { hasNextPage: hasPreviousPage endCursor: startCursor }
        nodes {
          ... on CrossReferencedEvent {
            source { ... on PullRequest { number merged repository { nameWithOwner } } }
          }
        }
      }
    }
  }
}`;

/**
 * Page a cut-short label list and cross-reference window to the end, in place,
 * so the decision never reads a window as the whole list (#5433). A window that
 * says it is cut but cannot be followed (no cursor, or past `MAX_PAGES`) throws
 * UNMEASURED; so does a failed read. The caller refuses through `REFUSE_EXIT`.
 */
async function completeWindows(
  client: ReturnType<typeof createGitHubClient>,
  owner: string,
  name: string,
  node: any,
): Promise<void> {
  const number = node.number;
  // A declaration, not a const arrow: only a declared `never` narrows the caller.
  function unmeasured(what: string, why: string): never {
    throw new Error(`#${number} ${what} UNMEASURED: its list was cut short and could not be paged to the end (${why})`);
  }
  // One decider for "is there another page" (lib/graphql-cursor.ts, SC-2721):
  // a page that cannot say is UNMEASURED, never the last one.
  for (let page = 0; ; page++) {
    const more = nextCursor(node.labels?.pageInfo);
    if (more.kind === "done") break;
    if (more.kind === "unreadable") unmeasured("labels", more.why);
    if (page >= MAX_PAGES) unmeasured("labels", `more than ${MAX_PAGES} pages`);
    const next = (await client.graphql(LABELS_PAGE, { owner, name, number, labelsAfter: more.cursor }))
      ?.repository?.issue?.labels;
    if (!next || !Array.isArray(next.nodes)) throw new Error(`#${number} labels page returned no list`);
    node.labels = { pageInfo: next.pageInfo, nodes: [...node.labels.nodes, ...next.nodes] };
  }
  // The cross-reference window is read backwards from the newest, and its
  // `pageInfo` is aliased in the query (hasNextPage: hasPreviousPage,
  // endCursor: startCursor) so the same decider reads it: its "next" page is
  // the older one.
  for (let page = 0; ; page++) {
    const more = nextCursor(node[CROSS_REFERENCE_FIELD]?.pageInfo);
    if (more.kind === "done") break;
    if (more.kind === "unreadable") unmeasured("cross-references", more.why);
    if (page >= MAX_PAGES) unmeasured("cross-references", `more than ${MAX_PAGES} pages`);
    const next = (await client.graphql(REFS_PAGE, { owner, name, number, refsBefore: more.cursor }))
      ?.repository?.issue?.[CROSS_REFERENCE_FIELD];
    if (!next || !Array.isArray(next.nodes)) throw new Error(`#${number} cross-reference page returned no list`);
    node[CROSS_REFERENCE_FIELD] = { pageInfo: next.pageInfo, nodes: [...next.nodes, ...node[CROSS_REFERENCE_FIELD].nodes] };
  }
}

/**
 * `ClosedEvent.closer` is the whole reason this is GraphQL and not REST.
 *
 * It resolves to the Commit or the PullRequest responsible, and to `null`
 * when GitHub has nothing to attribute the close to — which is every
 * hand-typed close, whatever tool typed it. REST's `state_reason` cannot
 * distinguish those, and one timeline call per issue is a request per issue.
 *
 * The cross-reference list is a SECOND aliased selection on the same
 * connection, not a widened `itemTypes` on the first (#1279). Widening would
 * put the `ClosedEvent` behind `last: N` on a mixed timeline, so a chatty
 * issue would lose its closer and read as a hand-typed close — the reading
 * that classifies findings would have started manufacturing them.
 *
 * The alias is `CROSS_REFERENCE_FIELD` rather than a literal, because
 * `toClosedIssue` reads that same constant. A producer and a consumer naming
 * different fields is #530's shape: no error anywhere, because an absent key
 * and an empty list are the same reading.
 */
const ISSUE_FIELDS = `
        number
        title
        state
        stateReason
        closedAt
        labels(first: ${FIRST_LABELS}) { pageInfo { hasNextPage endCursor } nodes { name } }
        ${CROSS_REFERENCE_FIELD}: timelineItems(last: ${REF_WINDOW}, itemTypes: [CROSS_REFERENCED_EVENT]) {
          pageInfo { hasNextPage: hasPreviousPage endCursor: startCursor }
          nodes {
            ... on CrossReferencedEvent {
              source { ... on PullRequest { number merged repository { nameWithOwner } } }
            }
          }
        }
        timelineItems(last: 1, itemTypes: [CLOSED_EVENT]) {
          nodes {
            ... on ClosedEvent {
              closer {
                __typename
                ... on Commit { oid }
                ... on PullRequest { number }
              }
            }
          }
        }`;

const QUERY = `
query($owner: String!, $name: String!, $limit: Int!) {
  repository(owner: $owner, name: $name) {
    issues(states: CLOSED, first: $limit, orderBy: {field: UPDATED_AT, direction: DESC}) {
      nodes {${ISSUE_FIELDS}
      }
    }
  }
}`;

/**
 * #5426: the same reading for ONE issue, for the `issues: closed` trigger. The
 * fields are the list query's own (`ISSUE_FIELDS`), plus `state`: a reopened
 * issue must read as not closed, not as a close with no record.
 */
const ISSUE_QUERY = `
query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    issue(number: $number) {${ISSUE_FIELDS}
    }
  }
}`;

/**
 * #1952 / SC-2751: the recently merged pull requests, each with the issues
 * GitHub says it closes and their state. `totalCount` travels with the list so
 * a cut-short one reads UNMEASURED, not clean.
 */
const PULLS_QUERY = `
query($owner: String!, $name: String!, $limit: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequests(states: MERGED, first: $limit, orderBy: {field: UPDATED_AT, direction: DESC}) {
      nodes {
        number
        mergedAt
        closingIssuesReferences(first: 50) {
          totalCount
          nodes {
            number state repository { name owner { login } }
            timelineItems(itemTypes: [REOPENED_EVENT], last: 1) { nodes { ... on ReopenedEvent { createdAt } } }
          }
        }
      }
    }
  }
}`;

async function main(): Promise<void> {
  const fixture = arg("fixture");
  const repo = arg("repo");
  if (!fixture && !repo) refuse("--repo owner/name is required (or --fixture for an offline run)");
  // #5426: one issue, for the `issues: closed` trigger.
  const issueArg = arg("issue");
  const only = issueArg === null ? null : Number(issueArg);
  if (only !== null && (!Number.isInteger(only) || only < 1)) refuse("--issue must be a positive integer");

  let issues: ClosedIssue[];
  if (fixture) {
    try {
      issues = JSON.parse(readFileSync(fixture, "utf-8")).map((n: unknown) => toClosedIssue(n, repo ?? undefined));
    } catch (e) {
      refuse(`could not read the fixture: ${(e as Error).message}`);
    }
    if (only !== null) issues = issues.filter(i => i.number === only);
  } else if (only !== null) {
    // A failure to READ is not a clean reading (see below), and neither is an
    // issue the API does not return.
    let node: any;
    try {
      const { owner, repo: name } = parseOwnerRepo(repo!);
      const client = auditClient();
      const data = await client.graphql(ISSUE_QUERY, { owner, name, number: only });
      node = data?.repository?.issue;
      // A cut-short window can hide the PR that shipped it or the label that
      // exempts it: page it to the end, or refuse UNMEASURED (#5433). A closed
      // issue only: an open one is not read.
      if (node?.state === "CLOSED") await completeWindows(client, owner, name, node);
    } catch (e) {
      refuse(`could not read issue #${only}: ${(e as Error).message}`);
    }
    if (!node) refuse(`issue #${only} was not returned by the API`);
    if (node.state !== "CLOSED") {
      console.log(`#${only} is not closed (${node.state}); nothing to audit`);
      return;
    }
    issues = [toClosedIssue(node, repo!)];
  } else {
    const limit = Number(arg("limit") ?? 100);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      refuse("--limit must be an integer between 1 and 100");
    }
    // A failure to READ is not a clean reading. #140 is in this repo's
    // history precisely because a swallowed API error read as permission.
    try {
      const { owner, repo: name } = parseOwnerRepo(repo!);
      const client = auditClient();
      const data = await client.graphql(QUERY, { owner, name, limit });
      const nodes: any[] = data?.repository?.issues?.nodes ?? [];
      for (const node of nodes) await completeWindows(client, owner, name, node);
      issues = nodes.map(n => toClosedIssue(n, repo!));
    } catch (e) {
      refuse(`could not read closed issues: ${(e as Error).message}`);
    }
  }

  // `--epoch` lets someone deliberately audit history. It has no default of
  // its own: omitting it uses the constant, so there is no way to raise the
  // bar by forgetting a flag.
  const epoch = arg("epoch") ?? AUDIT_EPOCH;
  if (Number.isNaN(Date.parse(epoch))) refuse(`--epoch ${epoch} is not a date`);

  const findings = closedWithoutRecord(issues!, epoch, only !== null);
  console.log(report(findings, issues!.length));

  // #1952 / SC-2751: the other direction — an issue still OPEN although the
  // pull request that closes it merged. Read live, or from `--pulls-fixture`
  // offline; an offline `--fixture` run without one does not take it.
  let pulls: MergedCloser[] | null = null;
  const pullsFixture = arg("pulls-fixture");
  if (pullsFixture) {
    try {
      pulls = JSON.parse(readFileSync(pullsFixture, "utf-8")).map((n: unknown) => toMergedCloser(n, repo ?? undefined));
    } catch (e) {
      refuse(`could not read the pulls fixture: ${(e as Error).message}`);
    }
  } else if (!fixture && only === null) {
    try {
      const { owner, repo: name } = parseOwnerRepo(repo!);
      const data = await auditClient().graphql(PULLS_QUERY, { owner, name, limit: Number(arg("limit") ?? 100) });
      // A response with no list is no reading, not an empty one (review of #2181).
      const nodes = mergedPullNodes(data);
      if (nodes === null) throw new Error("the response carried no pullRequests list");
      pulls = nodes.map((n: unknown) => toMergedCloser(n, repo!));
    } catch (e) {
      refuse(`could not read merged pull requests: ${(e as Error).message}`);
    }
  }
  let closer: OpenCloserReading | null = null;
  if (pulls !== null) {
    closer = openWithMergedCloser(pulls);
    console.log(`\n${openCloserReport(closer, pulls.length)}`);
  }
  const closerFindings = closer === null ? 0 : closer.open.length + closer.unmeasured.length;

  if (findings.length === 0 && closerFindings === 0) return;
  if (findings.length === 0) {
    refuse(
      `${closer!.open.length} open issue(s) whose closing pull request merged, ` +
        `${closer!.unmeasured.length} merged pull request(s) UNMEASURED`,
    );
  }

  // `--apply` governs whether anything is WRITTEN. It does not govern
  // whether the run is red: the scheduled job runs read-only, so letting a
  // read-only run exit 0 would leave it green in exactly the case it exists
  // for. That was the first version of this file, and the test caught it.
  if (flag("apply")) {
    const client = auditClient();
    const reopenEnabled = flag("reopen");
    for (const finding of findings) {
      const n = finding.issue.number;
      // The label is looked up from the kind the decision already made. It is
      // never re-derived from `mergedReferences` here — see `classifyClosure`.
      const label = LABEL_FOR_KIND[finding.kind];
      // A write that fails is a red job through the one exit, never a
      // swallowed error: a close nothing acted on is the defect (#5426).
      try {
        await addLabels(client, repo!, n, [label]);
      } catch (e) {
        refuse(`could not label #${n} ${label}: ${(e as Error).message}`);
      }
      if (shouldReopen(finding, reopenEnabled)) {
        try {
          await updateIssue(client, repo!, n, { state: "open" });
        } catch (e) {
          refuse(`could not reopen #${n}: ${(e as Error).message}`);
        }
        console.log(`#${n}: labelled ${label} and REOPENED (carries a ship-priority label)`);
      } else {
        console.log(`#${n}: labelled ${label}`);
      }
    }
    // #5426: a one-issue run that labelled (and, where protected, reopened)
    // its finding has done what the audit is for; a red job on every hand
    // close would be a rule nobody reads. The daily sweep stays red.
    if (only !== null && closerFindings === 0) return;
  } else {
    console.log(
      `\n(read-only: re-run with --apply to label them ${FINDING_LABEL} / ` +
        `${LINK_LOST_LABEL}; add ${EXEMPT_LABEL} to any that were closed deliberately)`,
    );
  }

  // Non-zero so the scheduled job is visibly red rather than a green run
  // nobody opens. A control whose findings are only in the log is a control
  // that reports itself to nobody.
  // The refusal carries the split too. A single total is the reading #1279
  // is about: it cannot tell a lost attribution from work nobody can find.
  const noTrace = findings.filter(f => f.kind === "NO_TRACE").length;
  refuse(
    `${findings.length} issue(s) closed without a ship record ` +
      `(${noTrace} with no merged pull request referencing them at all)` +
      (closerFindings > 0 ? `; ${closerFindings} merged-closer finding(s) above` : ""),
  );
}

await main();
