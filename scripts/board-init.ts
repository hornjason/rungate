/**
 * Make a consumer's project board and write its ids into config (ADR-023, SC-2789).
 *
 * Usage:
 *   rungate board-init [--repo owner/name] [--owner <login>] [--project-root <dir>] [--write]
 *
 * Without `--write` it prints what it would do and changes nothing. With it,
 * it creates the project (or adopts the one `board.id` names), links it to
 * the repository, gives it the six lanes, a Criteria text field and a board
 * view, turns off the two built-in automations that write lanes `board-flow`
 * owns, puts every open issue the board lacks on it (#2941) except what the
 * update bot opened, which it names as left off (#3248), and writes
 * `board.id` and `board.fields` into `.claude/rungate/`. A second run changes
 * nothing unless an issue opened, or left the board, since the first: then it
 * adds that issue. `lib/board-init.ts` decides; this reads, writes and reports.
 *
 * `--keys-and-labels` (what `rungate scaffold --board` runs, ADR-047, SC-2845)
 * also writes the board keys `holdLabels` (`--hold-labels=a,b` sets the list;
 * the default is `helm-hold, ready-for-human, needs-info, needs-run`, SC-2853), `expediteLabel`,
 * `queueLabel`, `engineSpec` and `milestonePrefix` into an UNSET key, and creates
 * the labels `work-this-next`, `helm-hold`, `needs-criterion`, the queue label and
 * the hold labels on the repository. `--board <id>` adopts that project.
 *
 * The repository is `--repo`, then `GITHUB_REPOSITORY`, then the origin
 * remote (`rungate board`'s resolver). The board is owned by the repository's
 * owner unless `--owner` says otherwise (Jason, 2026-11-19, ADR-023). The token
 * needs the `project` scope; one without it is refused by GitHub, and that
 * refusal is printed as UNMEASURED.
 */
import { resolve } from "path";

import {
  boardInit, boardKeyProblem, boardSetupKeys, holdLabelsProblem, describeLeftOff, ensureLabels, ensuredLabelsFor, parseBoardFlags, setupLabelsFor,
  type BoardApi, type LabelApi, type ProjectReading,
} from "../lib/board-init";
import { readBoardIdReading, readPipelineAccount } from "../lib/config-readers";
import { resolveConfig, tryLoadRungateConfig, writeBoardConfig } from "../lib/config-loader";
import { createGitHubClient, createLabel, hasLabel, parseOwnerRepo, resolveGitHubToken, type GitHubClient } from "../lib/github";
import { expectedBoardKeys } from "../lib/scaffold/board-keys";
import { nextCursor } from "../lib/graphql-cursor";
import { resolveRepo } from "./status-view";

/** A reading not taken, or a run asked for wrongly. Nothing was written to config. */
export const REFUSAL_EXIT = 2;

/** How many of each list one read takes. A project with more is refused, not read in part. */
const PAGE = 100;

function flag(argv: string[], name: string): string | null {
  const i = argv.indexOf(name);
  return i === -1 ? null : (argv[i + 1] ?? "");
}

/** Every list must have been read whole: a field or workflow past the page would read as absent. */
function whole<T>(conn: { totalCount?: unknown; nodes?: unknown } | undefined, what: string): T[] {
  if (!conn || !Array.isArray(conn.nodes) || typeof conn.totalCount !== "number") throw new Error(`the project's ${what} could not be read`);
  if (conn.totalCount !== conn.nodes.length) throw new Error(`the project has ${conn.totalCount} ${what} and ${conn.nodes.length} were read`);
  return conn.nodes as T[];
}

/** The repository's labels, read and made through Octokit (#3902). */
export function liveLabelApi(client: GitHubClient): LabelApi {
  return {
    hasLabel: (repo, name) => hasLabel(client, repo, name),
    createLabel: (repo, label) => createLabel(client, repo, label),
  };
}

export function liveBoardApi(client: GitHubClient): BoardApi {
  const q = async <T>(query: string, vars: Record<string, unknown>) => (await client.graphql(query, vars)) as T;
  return {
    ownerId: async login => {
      const r = await q<{ repositoryOwner?: { id?: string } | null }>(`query($l: String!) { repositoryOwner(login: $l) { id } }`, { l: login });
      if (!r.repositoryOwner?.id) throw new Error(`no user or organisation named ${login}`);
      return r.repositoryOwner.id;
    },
    repositoryId: async repo => {
      const { owner, repo: name } = parseOwnerRepo(repo);
      const r = await q<{ repository?: { id?: string } | null }>(`query($o: String!, $n: String!) { repository(owner: $o, name: $n) { id } }`, { o: owner, n: name });
      if (!r.repository?.id) throw new Error(`${repo} was not found, or the token cannot read it`);
      return r.repository.id;
    },
    project: async id => {
      const r = await q<{ node?: Record<string, any> | null }>(
        `query($id: ID!) { node(id: $id) { ... on ProjectV2 {
          id number title
          repositories(first: ${PAGE}) { totalCount nodes { nameWithOwner } }
          fields(first: ${PAGE}) { totalCount nodes {
            ... on ProjectV2FieldCommon { id name dataType }
            ... on ProjectV2SingleSelectField { options { id name color description } }
          } }
          views(first: ${PAGE}) { totalCount nodes { id name layout } }
          workflows(first: ${PAGE}) { totalCount nodes { id name enabled } }
        } } }`,
        { id },
      );
      const p = r.node;
      if (!p || typeof p.id !== "string") return null;
      const reading: ProjectReading = {
        id: p.id,
        number: p.number,
        title: p.title,
        linkedRepositories: whole<{ nameWithOwner: string }>(p.repositories, "linked repositories").map(x => x.nameWithOwner),
        fields: whole<ProjectReading["fields"][number]>(p.fields, "fields"),
        views: whole<ProjectReading["views"][number]>(p.views, "views"),
        workflows: whole<ProjectReading["workflows"][number]>(p.workflows, "workflows"),
      };
      return reading;
    },
    // A user and an organisation each own projects; `query` narrows the list
    // to titles matching the words, and board-init keeps the exact title.
    ownerProjects: async (login, title) => {
      const r = await q<{ repositoryOwner?: { projectsV2?: { totalCount?: number; nodes?: unknown } } | null }>(
        `query($l: String!, $t: String!) { repositoryOwner(login: $l) {
          ... on User { projectsV2(first: ${PAGE}, query: $t) { totalCount nodes { id title } } }
          ... on Organization { projectsV2(first: ${PAGE}, query: $t) { totalCount nodes { id title } } }
        } }`,
        { l: login, t: title },
      );
      if (!r.repositoryOwner) throw new Error(`no user or organisation named ${login}`);
      return whole<{ id: string; title: string }>(r.repositoryOwner.projectsV2, `projects owned by ${login}`);
    },
    createProject: async (ownerId, title) => {
      const r = await q<{ createProjectV2?: { projectV2?: { id?: string } } }>(
        `mutation($o: ID!, $t: String!) { createProjectV2(input: { ownerId: $o, title: $t }) { projectV2 { id } } }`,
        { o: ownerId, t: title },
      );
      if (!r.createProjectV2?.projectV2?.id) throw new Error("createProjectV2 returned no project");
      return r.createProjectV2.projectV2.id;
    },
    linkRepository: async (projectId, repositoryId) => {
      await q(`mutation($p: ID!, $r: ID!) { linkProjectV2ToRepository(input: { projectId: $p, repositoryId: $r }) { repository { id } } }`, { p: projectId, r: repositoryId });
    },
    createField: async (projectId, name, dataType, options) => {
      await q(
        `mutation($p: ID!, $n: String!, $d: ProjectV2CustomFieldType!, $o: [ProjectV2SingleSelectFieldOptionInput!]) {
          createProjectV2Field(input: { projectId: $p, name: $n, dataType: $d, singleSelectOptions: $o }) { projectV2Field { ... on ProjectV2FieldCommon { id } } } }`,
        { p: projectId, n: name, d: dataType, o: options ?? null },
      );
    },
    setOptions: async (fieldId, options) => {
      await q(
        `mutation($f: ID!, $o: [ProjectV2SingleSelectFieldOptionInput!]) {
          updateProjectV2Field(input: { fieldId: $f, singleSelectOptions: $o }) { projectV2Field { ... on ProjectV2FieldCommon { id } } } }`,
        { f: fieldId, o: options },
      );
    },
    createView: async (projectId, name) => {
      await q(`mutation($p: ID!, $n: String!) { createProjectV2View(input: { projectId: $p, name: $n, layout: BOARD_LAYOUT }) { projectV2View { id } } }`, { p: projectId, n: name });
    },
    deleteWorkflow: async workflowId => {
      await q(`mutation($w: ID!) { deleteProjectV2Workflow(input: { workflowId: $w }) { deletedWorkflowId } }`, { w: workflowId });
    },
    // #2941. Both readers follow every page and refuse a short read: a board
    // over 248 issues is three pages, and stopping at one would add 100 and
    // report the rest as already there. The author is read so the update
    // bot's issues are left off (#3248); a deleted account reads as null.
    openIssues: async repo => {
      const { owner, repo: name } = parseOwnerRepo(repo);
      const issues = await pagedWhole(`open issues in ${repo}`, async cursor => {
        const r = await q<{ repository?: { issues?: Paged<{ number: number; id: string; author?: { login: string; __typename: string } | null }> } | null }>(
          `query($o: String!, $n: String!, $c: String) { repository(owner: $o, name: $n) {
            issues(states: OPEN, first: ${PAGE}, after: $c) { totalCount pageInfo { hasNextPage endCursor } nodes { number id author { login __typename } } }
          } }`,
          { o: owner, n: name, c: cursor },
        );
        if (!r.repository) throw new Error(`${repo} was not found, or the token cannot read it`);
        return r.repository.issues;
      });
      return issues.map(i => ({ number: i.number, id: i.id, author: i.author ?? null }));
    },
    issueItems: async projectId => {
      const items = await pagedWhole("items on the project", async cursor => {
        const r = await q<{ node?: { items?: Paged<{ content?: { id?: string } | null }> } | null }>(
          `query($id: ID!, $c: String) { node(id: $id) { ... on ProjectV2 {
            items(first: ${PAGE}, after: $c) { totalCount pageInfo { hasNextPage endCursor } nodes { content { ... on Issue { id } } } }
          } } }`,
          { id: projectId, c: cursor },
        );
        return r.node?.items;
      });
      // Pull requests and draft items carry no Issue id; only issues are compared.
      return items.map(i => i.content?.id).filter((id): id is string => typeof id === "string");
    },
    addItem: async (projectId, contentId) => {
      await q(`mutation($p: ID!, $c: ID!) { addProjectV2ItemById(input: { projectId: $p, contentId: $c }) { item { id } } }`, { p: projectId, c: contentId });
    },
  };
}

interface Paged<T> {
  totalCount?: unknown;
  pageInfo?: { hasNextPage?: unknown; endCursor?: unknown };
  nodes?: unknown;
}

/**
 * Every page of a connection, refused unless what was read is its whole
 * `totalCount`. Whether another page exists is `nextCursor`'s to say
 * (SC-2721), so a page that cannot say is refused, never read as the last.
 */
async function pagedWhole<T>(what: string, page: (cursor: string | null) => Promise<Paged<T> | undefined>): Promise<T[]> {
  const all: T[] = [];
  let cursor: string | null = null;
  let total: number | null = null;
  for (;;) {
    const conn = await page(cursor);
    if (!conn || !Array.isArray(conn.nodes) || typeof conn.totalCount !== "number") throw new Error(`the ${what} could not be read`);
    total = conn.totalCount;
    all.push(...(conn.nodes as T[]));
    const next = nextCursor(conn.pageInfo);
    if (next.kind === "done") break;
    if (next.kind === "unreadable") throw new Error(`the ${what} could not be read whole: ${next.why}`);
    cursor = next.cursor;
  }
  if (all.length !== total) throw new Error(`there are ${total} ${what} and ${all.length} were read`);
  return all;
}

export async function main(argv: string[], root = process.cwd(), api?: BoardApi, sleep?: (ms: number) => Promise<void>, labelApi?: LabelApi): Promise<number> {
  const refuse = (why: string) => {
    console.error(`board-init: UNMEASURED — ${why}. Nothing was written to config.`);
    return REFUSAL_EXIT;
  };
  const rootFlag = flag(argv, "--project-root");
  if (rootFlag === "") return refuse("--project-root needs a directory after it");
  const projectRoot = rootFlag === null ? root : resolve(rootFlag);
  const write = argv.includes("--write");

  if (resolveConfig(projectRoot).status === "absent") return refuse(`${projectRoot} has no rungate config; run rungate scaffold first`);

  const named = resolveRepo(argv, process.env, projectRoot);
  let repo: string;
  try {
    if (named === null) throw new Error("no --repo, no GITHUB_REPOSITORY, and no GitHub origin remote");
    const { owner, repo: name } = parseOwnerRepo(named);
    repo = `${owner}/${name}`;
  } catch (e) {
    return refuse(`no repository to make a board for (${(e as Error).message})`);
  }
  const ownerFlag = flag(argv, "--owner");
  if (ownerFlag === "") return refuse("--owner needs a login after it");
  const owner = ownerFlag ?? repo.split("/")[0];

  // SC-2845: `--board <id>` adopts that project, and `--keys-and-labels` adds the keys and the labels.
  const setupKeys = argv.includes("--keys-and-labels");
  const asked = parseBoardFlags(argv, { audit: false });
  if (asked.kind === "refused") return refuse(asked.why);
  const holdLabels = asked.kind === "on" ? asked.holdLabels : null;
  if (holdLabels !== null && !setupKeys) return refuse("--hold-labels is written only with --keys-and-labels; add it, or the list is dropped");
  const idReading = readBoardIdReading(projectRoot);
  // A bad `board.id` (blank, non-string) is refused here; a `board` that is no block keeps the refusal below.
  if (idReading.status === "unreadable" && idReading.why.startsWith("board.id")) return refuse(`board.id cannot be read (${idReading.why}); board-init will not make a second board over it`);
  const configured = idReading.status === "present" ? idReading.id : null;
  let boardId = configured;
  if (asked.kind === "on" && asked.board !== "new") {
    if (configured !== null && configured !== asked.board) return refuse(`board.id is ${configured} and --board names ${asked.board}; board-init will not replace a board that is set`);
    boardId = asked.board;
  }

  let board = api;
  let labels = labelApi;
  if (!board || (setupKeys && !labels)) {
    if (!resolveGitHubToken()) return refuse("no GitHub credential; set GITHUB_TOKEN or GH_TOKEN to a token with the project scope, or run `gh auth login`");
    const client = createGitHubClient();
    board ??= liveBoardApi(client);
    labels ??= liveLabelApi(client);
  }

  // The keys and labels this run settles, from the config as it stands.
  let keys: Record<string, unknown> | undefined;
  let wantedLabels: ReturnType<typeof setupLabelsFor> = [];
  if (setupKeys) {
    const resolved = resolveConfig(projectRoot);
    const raw = resolved.status === "resolved" ? (resolved.config as Record<string, unknown>).board : undefined;
    if (raw !== undefined && (raw === null || typeof raw !== "object" || Array.isArray(raw))) return refuse("board in the config is not a block, so its keys cannot be written");
    const current = raw as Record<string, unknown> | undefined;
    const problem = holdLabelsProblem(current);
    if (problem !== null && holdLabels === null) return refuse(problem);
    const keyProblem = boardKeyProblem(current);
    if (keyProblem !== null) return refuse(keyProblem);
    const spec = expectedBoardKeys(projectRoot);
    keys = boardSetupKeys(current, { holdLabels, engineSpec: spec.engineSpec, milestonePrefix: spec.milestonePrefix });
    wantedLabels = ensuredLabelsFor({ ...(current ?? {}), ...keys });
  }
  const setupLines = async (): Promise<string[]> => {
    if (!setupKeys || !labels) return [];
    const out = Object.keys(keys ?? {}).map(k => `${write ? "set" : "would set"} board.${k}`);
    const l = await ensureLabels(labels, repo, wantedLabels, write);
    return [...out, ...l.created.map(n => `${write ? "created" : "would create"} the label ${n}`), ...(l.created.length === 0 ? [`the labels ${l.present.join(", ")} are on ${repo}`] : [])];
  };

  const r = await boardInit({ repo, owner, boardId, write, api: board, sleep });
  for (const c of r.kind === "PLANNED" ? [] : r.changed) console.log(`board-init: ${c}`);
  if (r.kind === "UNMEASURED") return refuse(r.why);
  // #3248: named in the preview and the write alike, and never a step, so a
  // board whose only gap is the Dependency Dashboard still reads as whole.
  if (r.leftOff.length > 0) console.log(`board-init: ${describeLeftOff(r.leftOff)}`);
  if (r.kind === "PLANNED") {
    if (r.steps.length === 0) console.log("board-init: the board is whole; nothing to do.");
    for (const s of r.steps) console.log(`board-init: would ${s}`);
    try {
      for (const l of await setupLines()) console.log(`board-init: ${l}`);
    } catch (e) {
      return refuse(`the labels could not be read (${(e as Error).message})`);
    }
    if (r.steps.length > 0 || Object.keys(keys ?? {}).length > 0) console.log("board-init: nothing was changed; --write makes these changes and writes board.id and board.fields.");
    return 0;
  }
  // #2514: the board is whole by now, so a refused config write is reported
  // like every other refusal. The next run finds the board by its title.
  let written: { path: string; changed: boolean };
  try {
    written = writeBoardConfig(projectRoot, { id: r.projectId, fields: r.fields, ...(keys ? { keys } : {}) });
  } catch (e) {
    return refuse(`the board ${r.projectId} is whole on GitHub, but its ids could not be written into the config (${(e as Error).message})`);
  }
  console.log(
    written.changed
      ? `board-init: wrote board.id and board.fields into ${written.path}.`
      : `board-init: ${written.path} already names this board; nothing changed.`,
  );
  try {
    for (const l of await setupLines()) console.log(`board-init: ${l}`);
  } catch (e) {
    console.error(`board-init: UNMEASURED — the board and its config are whole, but a label could not be made (${(e as Error).message}). Run it again to make the labels.`);
    return REFUSAL_EXIT;
  }
  // #5129: a private board made as the owner is unreadable to the lane account until it is a writer. The grant lives in `scaffold --bot` (one writer, lib/scaffold/setup-bot.ts); this names it, and says why it cannot check it.
  // `--keys-and-labels` is how `scaffold --fix` runs this command, and it makes the grant right after, so the line would be wrong there.
  if (!setupKeys && r.changed.some(c => c.startsWith("created the project"))) {
    let lane: string | null = null;
    try {
      // A corrupt `board.pipelineAccount` is not a missing one (config-access.md): readPipelineAccount reads both as null.
      const rawBoard = (tryLoadRungateConfig(projectRoot) as { board?: Record<string, unknown> } | null | undefined)?.board;
      const raw = rawBoard && typeof rawBoard === "object" ? rawBoard.pipelineAccount : undefined;
      if (raw !== undefined && (typeof raw !== "string" || raw.trim() === "")) {
        console.log(`board-init: UNMEASURED — board.pipelineAccount is ${JSON.stringify(raw)}, which must be a non-blank string, so no lane account is named. Fix it, then run \`bunx rungate scaffold . --bot <login> --fix\` to make the lane account a writer on this new board.`);
        return 0;
      }
      lane = readPipelineAccount(projectRoot);
    } catch (e) {
      console.log(`board-init: UNMEASURED — board.pipelineAccount could not be read (${(e as Error).message}), so no lane account is named. Fix the config, then run \`bunx rungate scaffold . --bot <login> --fix\`.`);
      return 0;
    }
    if (lane === null) {
      console.log("board-init: UNMEASURED — board.pipelineAccount is not set, so no lane account is named. Set it, or run `bunx rungate scaffold . --bot <login> --fix` to make a lane account a writer on this new board.");
      return 0;
    }
    console.log(`board-init: ${lane} is the lane account and is not yet a writer on this new board. Make it one with \`bunx rungate scaffold . --bot ${lane} --fix\`. GitHub offers no read of a board's writers, so board-init cannot check it.`);
  }
  return 0;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
