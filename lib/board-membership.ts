/**
 * Board membership belongs to the code that files an issue (#3485).
 *
 * An issue created with a workflow's own GITHUB_TOKEN fires no
 * `board-intake.yml` run, so it is on no board until something adds it. That
 * used to be a separate workflow step after each filer, and a filer without
 * the step (a script, a flag in a variable, a `gh api` POST) filed issues the
 * board never saw. The producers (`plan-issues --decompose`,
 * `criterion-successor`) now add what they file, through {@link putOnBoard},
 * so there is no step to forget.
 *
 * Two credentials, on purpose. The issue is READ with GITHUB_TOKEN (GH_TOKEN is dropped, as the producers' own reads do); the
 * board is WRITTEN with `RUNGATE_PROJECT_TOKEN` when it is set (the job's own
 * token has no project scope), else with the ambient token, which is what a
 * person at a terminal has.
 *
 * Three readings, none of them silent:
 *   - no `board.id` and no `RUNGATE_PROJECT_ID`  → UNMEASURED, said aloud, not a failure
 *     (a repository with no board has nothing to add to);
 *   - a card added                               → counted;
 *   - any issue the board did not take           → named, and the caller's exit is non-zero.
 */
import { readBoardIdReading } from "./config-readers";

export interface BoardMembershipApi {
  /** The GraphQL node id of an issue, or `null` when it cannot be read. May throw; the message becomes the reported cause. */
  nodeId: (repo: string, number: number) => Promise<string | null>;
  /** The id of the card the board made for it, or `null` when it made none. */
  addItem: (projectId: string, contentId: string) => Promise<string | null>;
  /** The wait between a refused add and its retry; a test passes a no-op. */
  sleep?: (ms: number) => Promise<void>;
}

/**
 * `token` replaces the ambient credential. `undefined` leaves the environment
 * as it is, so whatever `gh` already authenticates with is what runs; the
 * issue read passes `dropGhToken` to match the producers, which read with
 * GITHUB_TOKEN and never GH_TOKEN.
 */
function run(args: readonly string[], token: string | undefined, dropGhToken = false): string {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
  if (dropGhToken) delete env.GH_TOKEN;
  if (token !== undefined && token !== "") Object.assign(env, { GH_TOKEN: token });
  const proc = Bun.spawnSync(["gh", ...args], { env });
  if (proc.exitCode !== 0) throw new Error(new TextDecoder().decode(proc.stderr).trim().slice(0, 300));
  return new TextDecoder().decode(proc.stdout);
}

export function liveBoardMembership(env: Record<string, string | undefined> = process.env): BoardMembershipApi {
  const boardToken = env.RUNGATE_PROJECT_TOKEN;
  return {
    nodeId: async (repo, number) => {
      const id = run(["api", `repos/${repo}/issues/${number}`, "--jq", ".node_id"], undefined, true).trim();
      return id === "" ? null : id;
    },
    addItem: async (projectId, contentId) => {
      const id = run(
          [
            "api",
            "graphql",
            "-f",
            `project=${projectId}`,
            "-f",
            `content=${contentId}`,
            "-f",
            "query=mutation($project: ID!, $content: ID!) { addProjectV2ItemById(input: { projectId: $project, contentId: $content }) { item { id } } }",
            "--jq",
            ".data.addProjectV2ItemById.item.id",
          ],
        boardToken,
      ).trim();
      return id === "" || id === "null" ? null : id;
    },
  };
}

/** The board to add to: the variable the workflows already set, else `board.id` from the config. */
export function boardProjectFor(root: string, env: Record<string, string | undefined> = process.env): string | null {
  const fromEnv = (env.RUNGATE_PROJECT_ID ?? "").trim();
  if (fromEnv !== "") return fromEnv;
  const reading = readBoardIdReading(root);
  // An unreadable config is not a missing one: throw, so putOnBoard reports every issue as failed (#3515).
  if (reading.status === "unreadable") throw new Error(reading.why);
  return reading.status === "present" ? reading.id : null;
}

export interface MembershipReading {
  added: number[];
  failed: { number: number; why: string }[];
  /** Set when there was no board to add to; `added` and `failed` are then empty. */
  unmeasured: string | null;
}

/**
 * Add each issue to the board, retrying a refused add. Never throws: a failure
 * is a row in `failed`, so the caller reports every issue that is NOT on the
 * board instead of stopping at the first.
 */
export async function putOnBoard(opts: {
  repo: string;
  numbers: readonly number[];
  /** A thunk is resolved here, so a config that throws is a failure row, never a throw out of the producer. */
  projectId: string | null | (() => string | null);
  api: BoardMembershipApi;
  sleep?: (ms: number) => Promise<void>;
}): Promise<MembershipReading> {
  const { repo, numbers, api } = opts;
  let projectId: string | null;
  try {
    projectId = typeof opts.projectId === "function" ? opts.projectId() : opts.projectId;
  } catch (e) {
    const why = `the board id could not be read (${(e as Error).message})`;
    return { added: [], failed: numbers.map(number => ({ number, why })), unmeasured: null };
  }
  const sleep = opts.sleep ?? api.sleep ?? (ms => new Promise<void>(r => setTimeout(r, ms)));
  if (numbers.length === 0) return { added: [], failed: [], unmeasured: null };
  if (projectId === null) {
    return {
      added: [],
      failed: [],
      unmeasured: `no board.id in the rungate config and no RUNGATE_PROJECT_ID, so ${numbers.map(n => `#${n}`).join(", ")} ${numbers.length === 1 ? "was" : "were"} put on no board`,
    };
  }
  const added: number[] = [];
  const failed: { number: number; why: string }[] = [];
  for (const n of numbers) {
    let content: string | null = null;
    let cause = "";
    try {
      content = await api.nodeId(repo, n);
    } catch (e) {
      cause = ` (${(e as Error).message})`;
    }
    if (content === null) {
      failed.push({ number: n, why: `could not read the node id of #${n}${cause}` });
      continue;
    }
    let item: string | null = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        item = await api.addItem(projectId, content);
      } catch (e) {
        item = null;
        cause = ` (${(e as Error).message})`;
      }
      if (item !== null) break;
      if (attempt < 3) await sleep(attempt * 2000);
    }
    if (item === null) failed.push({ number: n, why: `addProjectV2ItemById gave no item for #${n} after 3 attempts${cause}` });
    else added.push(n);
  }
  return { added, failed, unmeasured: null };
}

/** Print a reading the way both producers do; returns true when no issue was left off the board. */
export function reportMembership(who: string, r: MembershipReading): boolean {
  if (r.unmeasured !== null) console.warn(`${who}: board membership UNMEASURED — ${r.unmeasured}`);
  for (const n of r.added) console.log(`${who}: added #${n} to the board`);
  for (const f of r.failed) console.error(`${who}: #${f.number} is NOT on the board — ${f.why}`);
  return r.failed.length === 0;
}
