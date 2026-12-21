#!/usr/bin/env bun
/**
 * `bun scripts/board-hold.ts` — carry out a `Hold:` or `Unhold:` comment (#3789).
 *
 * `board-hold.yml` runs it on `issue_comment`, with the pipeline's token, so
 * the label and the move are signed by the pipeline account. What it decides,
 * and why only
 * the repository owner and the pipeline account may hold, is in
 * `lib/board-hold.ts`.
 *
 * Input is in the environment, never in argv, because a comment body is
 * untrusted text: REPO (owner/name), ISSUE, COMMENT_AUTHOR, COMMENT_BODY.
 * Exit 0 for applied and ignored; {@link EXIT_REFUSED} when a comment that
 * should have held something could not, so the run shows red and says why.
 *
 * Relative imports are `../lib/` only, so a test can run a copy from a temp dir.
 */
import { applyHold, type HoldDeps, type HoldOutcome, type HoldTarget } from "../lib/board-hold";
import { applyDispatch, parseDispatchComment } from "../lib/board-dispatch";
import { applyEdge, parseEdgeComment, type EdgeDeps, type EdgeIssue, type EdgeOutcome } from "../lib/board-edge";
import { moveToColumn } from "../lib/board-intake-move";
import { tryLoadRungateConfig } from "../lib/config-loader";
import { readBoardIdReading, readHoldLabels, readPipelineAccount } from "../lib/config-readers";
import { createGitHubClient } from "../lib/github";
import { holdRunMarker } from "../lib/hand-edits";

/** The one non-zero exit. Assigned once. */
export const EXIT_REFUSED = 1;

const TARGET_QUERY = `query($owner:String!,$name:String!,$number:Int!,$label:String!){
  repository(owner:$owner,name:$name){
    label(name:$label){ id }
    issue(number:$number){
      id state
      labels(first:100){ pageInfo{ hasNextPage } nodes{ name id } }
      timelineItems(last:100, itemTypes:[LABELED_EVENT]){ pageInfo{ hasPreviousPage } nodes{ ... on LabeledEvent { createdAt label{ name } actor{ login } } } }
      projectItems(first:50){ pageInfo{ hasNextPage } nodes{ id project{ id } fieldValueByName(name:"Status"){ ... on ProjectV2ItemFieldSingleSelectValue{ name } } } }
    }
  }
}`;

type Graphql = (query: string, variables: Record<string, unknown>) => Promise<unknown>;

/** The live deps: GraphQL reads and writes against one repository and one project. */
export function liveDeps(repo: string, projectId: string, graphql: Graphql): HoldDeps {
  const [owner, name] = repo.split("/");
  return {
    async read(issue, label, others = []): Promise<HoldTarget> {
      const r = (await graphql(TARGET_QUERY, { owner, name, number: issue, label })) as {
        repository?: {
          label?: { id?: string } | null;
          issue?: {
            id?: string;
            state?: string;
            labels?: { pageInfo?: { hasNextPage?: boolean }; nodes?: { name?: string; id?: string }[] };
            timelineItems?: { nodes?: { createdAt?: string; label?: { name?: string } | null; actor?: { login?: string } | null }[] };
            projectItems?: { pageInfo?: { hasNextPage?: boolean }; nodes?: { id?: string; project?: { id?: string }; fieldValueByName?: { name?: string } | null }[] };
          } | null;
        };
      };
      const i = r.repository?.issue;
      if (!i || typeof i.id !== "string") throw new Error(`issue #${issue} was not found in ${repo}`);
      if (i.labels?.pageInfo?.hasNextPage !== false || i.projectItems?.pageInfo?.hasNextPage !== false) {
        throw new Error(`#${issue}'s labels or cards run past one page, so its state was not read to the end`);
      }
      if (typeof i.state !== "string") throw new Error(`#${issue} carried no state, so whether it is closed was not read`);
      const item = (i.projectItems.nodes ?? []).find(n => n.project?.id === projectId);
      // The latest `labeled` event per label decides who placed it; nodes arrive oldest first, so on a tie the later one wins. A label whose events fell off
      // the last 100 reads as `null`, which `applyHold` leaves alone: wrong only toward keeping it.
      const latest = new Map<string, { at: string; login: string | null }>();
      for (const ev of i.timelineItems?.nodes ?? []) {
        const n = ev.label?.name?.toLowerCase();
        if (n === undefined || typeof ev.createdAt !== "string") continue;
        const seen = latest.get(n);
        if (seen === undefined || ev.createdAt >= seen.at) latest.set(n, { at: ev.createdAt, login: ev.actor?.login ?? null });
      }
      const extras = (i.labels.nodes ?? []).flatMap(l => {
        const n = l.name ?? "";
        if (typeof l.id !== "string" || n.toLowerCase() === label.toLowerCase()) return [];
        if (!others.some(o => o.toLowerCase() === n.toLowerCase())) return [];
        return [{ name: n, labelId: l.id, placedBy: latest.get(n.toLowerCase())?.login ?? null }];
      });
      return {
        extras,
        issueId: i.id,
        labelId: r.repository?.label?.id ?? null,
        labeled: (i.labels.nodes ?? []).some(l => l.name?.toLowerCase() === label.toLowerCase()),
        itemId: item?.id ?? null,
        column: item?.fieldValueByName?.name ?? null,
        closed: i.state.toUpperCase() !== "OPEN",
      };
    },
    async setLabel(target, on) {
      const mutation = on ? "addLabelsToLabelable" : "removeLabelsFromLabelable";
      await graphql(
        `mutation($id:ID!,$labels:[ID!]!){ ${mutation}(input:{labelableId:$id,labelIds:$labels}){ clientMutationId } }`,
        { id: target.issueId, labels: [target.labelId] },
      );
    },
    async clear(target, extra) {
      await graphql(
        `mutation($id:ID!,$labels:[ID!]!){ removeLabelsFromLabelable(input:{labelableId:$id,labelIds:$labels}){ clientMutationId } }`,
        { id: target.issueId, labels: [extra.labelId] },
      );
    },
    async move(itemId, column) {
      const result = await moveToColumn(
        { projectId, itemId, column },
        {
          graphql: (q, v) => graphql(q, v),
          sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
          log: line => console.log(line),
        },
      );
      return result.ok ? null : result.message;
    },
  };
}

/** The outcome as workflow annotations, and the exit code it earns. */
export function report(outcome: HoldOutcome): { lines: string[]; code: number } {
  if (outcome.status === "applied") return { lines: [`::notice title=Board hold::${outcome.message}`], code: 0 };
  if (outcome.status === "ignored") return { lines: [`::notice title=Board hold::ignored: ${outcome.why}`], code: 0 };
  return { lines: [`::error title=Board hold::${outcome.why}`], code: EXIT_REFUSED };
}

/** Post `body` on an issue under `token`. Rejects on any non-2xx so the caller can say the marker is missing. */
export type MarkerPoster = (repo: string, issue: number, body: string) => Promise<void>;

/**
 * The live poster. It signs with the workflow's `GITHUB_TOKEN`, so GitHub
 * names the author the Bot `github-actions`, which the hand-edit reading
 * trusts and a person cannot sign as (#3794). Never the project token.
 */
export function livePoster(token: string): MarkerPoster {
  return async (repo, issue, body) => {
    const res = await fetch(`https://api.github.com/repos/${repo}/issues/${issue}/comments`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "content-type": "application/json" },
      body: JSON.stringify({ body }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
  };
}

const EDGE_QUERY = `query($owner:String!,$name:String!,$number:Int!){
  repository(owner:$owner,name:$name){
    issue(number:$number){ id blockedBy(first:100){ pageInfo{ hasNextPage } nodes{ number } } }
  }
}`;

/** The live edge deps: one repository's issues and their blocked-by edges, over GraphQL (#4228). */
export function liveEdgeDeps(repo: string, graphql: Graphql): EdgeDeps {
  const [owner, name] = repo.split("/");
  return {
    async read(issue): Promise<EdgeIssue | null> {
      let r: {
        repository?: { issue?: { id?: string; blockedBy?: { pageInfo?: { hasNextPage?: boolean }; nodes?: { number?: number }[] } } | null };
      };
      try {
        r = (await graphql(EDGE_QUERY, { owner, name, number: issue })) as typeof r;
      } catch (e) {
        // A number that names no issue (or is a pull request) comes back as a GraphQL NOT_FOUND error, not a null.
        if (/Could not resolve to an Issue with the number of/i.test(String((e as Error).message))) return null;
        throw e;
      }
      const i = r.repository?.issue;
      if (i === null || i === undefined) return null;
      if (typeof i.id !== "string") throw new Error(`#${issue} carried no node id`);
      if (i.blockedBy?.pageInfo?.hasNextPage !== false) throw new Error(`#${issue}'s blocked-by edges run past one page, so they were not read to the end`);
      return { id: i.id, blockedBy: (i.blockedBy.nodes ?? []).flatMap(n => (typeof n.number === "number" ? [n.number] : [])) };
    },
    async add(blockedId, blockerId) {
      await graphql(
        `mutation($id:ID!,$by:ID!){ addBlockedBy(input:{issueId:$id,blockingIssueId:$by}){ clientMutationId } }`,
        { id: blockedId, by: blockerId },
      );
    },
    async remove(blockedId, blockerId) {
      await graphql(
        `mutation($id:ID!,$by:ID!){ removeBlockedBy(input:{issueId:$id,blockingIssueId:$by}){ clientMutationId } }`,
        { id: blockedId, by: blockerId },
      );
    },
  };
}

/** The report for an edge outcome: the same annotations as a hold, under its own title. */
function edgeReport(outcome: EdgeOutcome): { lines: string[]; code: number } {
  if (outcome.status === "applied") return { lines: [`::notice title=Board edge::${outcome.message}`], code: 0 };
  if (outcome.status === "ignored") return { lines: [`::notice title=Board edge::ignored: ${outcome.why}`], code: 0 };
  return { lines: [`::error title=Board edge::${outcome.why}`], code: EXIT_REFUSED };
}

/** A `Blocked-by:` or `Unblocked-by:` comment: write the edge, then leave a marker on each issue whose timeline records it. */
async function runEdge(
  env: Record<string, string | undefined>,
  root: string,
  repo: string,
  issue: number,
  inject: { edgeDeps?: EdgeDeps; poster?: MarkerPoster },
): Promise<number> {
  const emit = (o: EdgeOutcome): number => {
    const r = edgeReport(o);
    for (const l of r.lines) (r.code === 0 ? console.log : console.error)(l);
    return r.code;
  };
  const rawBoard = (tryLoadRungateConfig(root) as { board?: Record<string, unknown> } | null | undefined)?.board;
  const rawAccount = rawBoard && typeof rawBoard === "object" ? rawBoard.pipelineAccount : undefined;
  if (rawAccount !== undefined && (typeof rawAccount !== "string" || rawAccount.trim() === "")) {
    return emit({
      status: "refused",
      why: `the rungate config's \`board.pipelineAccount\` is ${JSON.stringify(rawAccount)}: it must be a non-blank string, or be absent`,
    });
  }
  let deps = inject.edgeDeps;
  if (deps === undefined) {
    try {
      const client = createGitHubClient();
      deps = liveEdgeDeps(repo, (q, v) => client.graphql(q, v));
    } catch (e) {
      return emit({ status: "refused", why: `no GitHub client, so nothing was read or written: ${(e as Error).message}` });
    }
  }
  const outcome = await applyEdge(
    {
      issue,
      body: env.COMMENT_BODY ?? "",
      author: (env.COMMENT_AUTHOR ?? "").trim(),
      owner: repo.split("/")[0]!,
      pipelineAccount: readPipelineAccount(root),
    },
    deps,
  );
  if (outcome.status !== "applied" || outcome.writes.length === 0) return emit(outcome);
  const run = (env.RUN_ID ?? "").trim();
  const token = (env.MARKER_TOKEN ?? "").trim();
  const unmarked = (why: string): number =>
    emit({
      status: "refused",
      why: `${outcome.message}, but ${why}, so the hand-edit reading will count ${outcome.writes.map(w => `#${w.issue} ${w.wrote}`).join(" and ")} as a hand edit`,
    });
  if (!/^\d+$/.test(run)) return unmarked(`RUN_ID ${JSON.stringify(env.RUN_ID)} is not a run number`);
  const poster = inject.poster ?? (token === "" ? null : livePoster(token));
  if (poster === null) return unmarked("MARKER_TOKEN (the workflow's GITHUB_TOKEN) is not set");
  for (const w of outcome.writes) {
    try {
      await poster(repo, w.issue, holdRunMarker(run, [w.wrote]));
    } catch (e) {
      return unmarked(`the marker comment on #${w.issue} was not posted (${(e as Error).message})`);
    }
  }
  return emit(outcome);
}

export async function main(
  env: Record<string, string | undefined>,
  root: string,
  inject: { deps?: HoldDeps; edgeDeps?: EdgeDeps; poster?: MarkerPoster } = {},
): Promise<number> {
  const out = (o: HoldOutcome) => {
    const r = report(o);
    for (const l of r.lines) (r.code === 0 ? console.log : console.error)(l);
    return r.code;
  };
  const repo = (env.REPO ?? "").trim();
  const issue = Number(env.ISSUE ?? "");
  if (!/^[^/\s]+\/[^/\s]+$/.test(repo) || !Number.isInteger(issue) || issue <= 0) {
    return out({ status: "refused", why: `REPO ${JSON.stringify(repo)} and ISSUE ${JSON.stringify(env.ISSUE)} must be owner/name and an issue number. Nothing was read.` });
  }
  if (parseEdgeComment(env.COMMENT_BODY ?? "") !== null) return runEdge(env, root, repo, issue, inject);
  const board = readBoardIdReading(root);
  if (board.status !== "present") {
    return out({
      status: "refused",
      why: board.status === "absent" ? "no `board.id` is configured, so there is no board to move a card on" : `the board id is unreadable: ${board.why}`,
    });
  }
  // A corrupt `board.pipelineAccount` is not a missing one: readPipelineAccount
  // reads both as null, which would drop the pipeline's own Hold: under a green run.
  const rawBoard = (tryLoadRungateConfig(root) as { board?: Record<string, unknown> } | null | undefined)?.board;
  const rawAccount = rawBoard && typeof rawBoard === "object" ? rawBoard.pipelineAccount : undefined;
  if (rawAccount !== undefined && (typeof rawAccount !== "string" || rawAccount.trim() === "")) {
    return out({
      status: "refused",
      why: `the rungate config's \`board.pipelineAccount\` is ${JSON.stringify(rawAccount)}: it must be a non-blank string, or be absent`,
    });
  }
  let deps = inject.deps;
  if (deps === undefined) {
    try {
      const client = createGitHubClient();
      deps = liveDeps(repo, board.id, (q, v) => client.graphql(q, v));
    } catch (e) {
      return out({ status: "refused", why: `no GitHub client, so nothing was read or written: ${(e as Error).message}` });
    }
  }
  const who = {
    issue,
    body: env.COMMENT_BODY ?? "",
    author: (env.COMMENT_AUTHOR ?? "").trim(),
    owner: repo.split("/")[0]!,
    pipelineAccount: readPipelineAccount(root),
  };
  let outcome: HoldOutcome;
  if (parseDispatchComment(who.body) !== null) {
    // A worker's start or end (#4670): the same label-and-move run, with its own label and column.
    outcome = await applyDispatch(who, deps);
  } else {
    let holdLabels: string[];
    try {
      holdLabels = readHoldLabels(root);
    } catch (e) {
      return out({ status: "refused", why: `\`board.holdLabels\` could not be read: ${(e as Error).message}` });
    }
    outcome = await applyHold({ ...who, holdLabels }, deps);
  }
  const wrote = outcome.status === "ignored" ? [] : (outcome.wrote ?? []);
  if (outcome.status === "ignored" || wrote.length === 0) return out(outcome);
  // The writes are made. The marker is what lets the hand-edit reading tell them
  // from a person's under the owner's token, so a run that cannot leave it is red.
  const run = (env.RUN_ID ?? "").trim();
  const token = (env.MARKER_TOKEN ?? "").trim();
  const unmarked = (why: string): number =>
    out({
      status: "refused",
      why: `${outcome.status === "applied" ? outcome.message : outcome.why}, but ${why}, so the hand-edit reading will count ${wrote.join(" and ")} as a hand edit`,
    });
  if (!/^\d+$/.test(run)) return unmarked(`RUN_ID ${JSON.stringify(env.RUN_ID)} is not a run number`);
  const poster = inject.poster ?? (token === "" ? null : livePoster(token));
  if (poster === null) return unmarked("MARKER_TOKEN (the workflow's GITHUB_TOKEN) is not set");
  try {
    await poster(repo, issue, holdRunMarker(run, wrote));
  } catch (e) {
    return unmarked(`its marker comment was not posted (${(e as Error).message})`);
  }
  return out(outcome);
}

if (import.meta.main) process.exitCode = await main(process.env, process.cwd());
