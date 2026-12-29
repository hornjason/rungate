/**
 * File a successor for each criterion a closed issue leaves owed by nobody
 * (#2490, serving SC-2625).
 *
 * Usage:
 *   rungate criterion-successor --issue <N> [--repo owner/name] [--project-root <dir>] [--write]
 *   rungate criterion-successor --sweep [--repo owner/name] [--project-root <dir>] [--write]
 *
 * `--sweep` (#2541) asks about every owed criterion instead of one close's:
 * for the closes whose `closed` event the workflow missed. Each owed
 * criterion cites the most recent closed issue that names it, by the same
 * `criterionAnswer` the per-issue path reads. One that no such issue names is
 * left: there is nothing to succeed.
 *
 * The closed issues are read ONCE, through the core API, and matched locally
 * (#2546). A search per criterion tripped GitHub's ~30-a-minute search limit
 * at the scale a consumer's first spec reaches, and refused every run.
 *
 * Only a trusted author's issue is a citation (#2546): OWNER, MEMBER or
 * COLLABORATOR, or a bot account. An issue's author can close it as completed
 * themselves, so on a public repository the closed state alone would let an
 * outsider choose where a successor sends its reader. Bots count because the
 * workflow's own successors are filed by `github-actions[bot]`, and an app
 * installation is an admin's grant.
 *
 * Reads issue <N>, which must be closed, and the criteria it names. For each
 * one that `declared-work` now reads as owed by nobody — unticked in an
 * opted-in spec, placed in a phase, and named by no open issue — it files one
 * successor issue naming the criterion, in the criterion's phase milestone.
 * `lib/criterion-successor.ts` decides; this script only reads and writes.
 *
 * **Nothing is written without `--write`.** A run without it prints what it
 * would file and what it leaves, and why.
 *
 * **A stale tree files nothing it should not** (#3350). Before anything is
 * filed, or printed as "would file", each successor's spec is read again from
 * the default branch through the API; a criterion ticked there is left.
 *
 * **A partial reading files nothing.** Specs, open issues and milestones are
 * all read before anything is filed. A spec sweep, a declared-work reading or
 * a placement that cannot be taken is UNMEASURED and the run exits before
 * writing. A second run files nothing: the first run's successor now names
 * the criterion, so it is no longer owed.
 *
 * The repository is `--repo`, then `GITHUB_REPOSITORY`, then the origin
 * remote (`rungate board`'s resolver). The specs are read from
 * `--project-root`, which defaults to the working directory.
 */
import { readFileSync } from "fs";
import { join, resolve } from "path";

import { boardProjectFor, liveBoardMembership, putOnBoard, reportMembership, type BoardMembershipApi } from "../lib/board-membership";
import { answerableIds, criterionAnswer, specCriteriaIn, specPathSweep } from "../lib/board-mirror";
import { confirmOnDefaultBranch, decideCloses, outOfFormCarriers, planSuccessors, sweepSuccessors, unfiledReasons, type ClosingPr, type SuccessorMilestone, type SuccessorPlan } from "../lib/criterion-successor";
import { parseOwnerRepo, resolveGitHubToken } from "../lib/github";
import { readLiveIssues } from "../lib/live-issues";
import { placementCoverage } from "../lib/spec-placement";
import { declaredWorkUnaccounted, type BoardSnapshot } from "./board-conformance";
import { LIVE_GIT, placementRow, plannedByUnmergedAdr, readDeclaredWork } from "./board-snapshot";
import { resolveRepo } from "./status-view";

/** The author associations whose closed issue a sweep may cite (#2546). */
export const TRUSTED_ASSOCIATIONS: readonly string[] = ["OWNER", "MEMBER", "COLLABORATOR"];

/** One closed issue, as the sweep reads it. */
export interface ClosedRecord {
  number: number;
  title: string;
  body: string | null;
  closedAt: string;
  /** GitHub's `state_reason`; null for an issue closed before GitHub recorded one. */
  stateReason: string | null;
  authorAssociation: string;
  authorIsBot: boolean;
}

/** A reading that could not be taken, or a run that was asked for wrongly. Nothing was filed. */
export const REFUSAL_EXIT = 2;
/** Everything was read and planned, and at least one successor could not be filed. */
export const WRITE_FAILED_EXIT = 1;

/** What the command reads and writes on GitHub. Injected so a test never shells out. */
export interface SuccessorGitHub {
  /** A spec as the default branch holds it now, or null when it cannot be read there (#3350). */
  specOnDefaultBranch: (repo: string, path: string) => Promise<string | null>;
  issue: (repo: string, n: number) => Promise<{ number: number; state: string; title: string; body: string | null; stateReason?: string | null; closedAt?: string | null; authorAssociation?: string; authorIsBot?: boolean }>;
  openIssues: (repo: string) => Promise<{ number: number; title: string; body: string | null }[]>;
  /** The open milestones. */
  milestones: (repo: string) => Promise<SuccessorMilestone[]>;
  /** Every closed issue in the repository, pull requests excluded: one paginated read (#2546). */
  closedIssues: (repo: string) => Promise<ClosedRecord[]>;
  /**
   * The merged pull request that closed the issue and its changed files, or null when there is none or any read fails (#5341).
   * Optional: a stand-in that omits it gets today's "Not named yet" cell.
   */
  closingPr?: (repo: string, n: number) => Promise<ClosingPr | null>;
  /** Files the issue and returns its number. */
  createIssue: (repo: string, issue: { title: string; body: string; milestone: number; labels?: readonly string[] }) => Promise<number>;
}

function gh(args: readonly string[]): string {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
  delete env.GH_TOKEN;
  const proc = Bun.spawnSync(["gh", ...args], { env });
  if (proc.exitCode !== 0) throw new Error(new TextDecoder().decode(proc.stderr).trim().slice(0, 300));
  return new TextDecoder().decode(proc.stdout);
}

export const LIVE_GITHUB: SuccessorGitHub = {
  specOnDefaultBranch: async (repo, path) => {
    try {
      // No ref: the contents API reads the default branch's current tip.
      return gh(["api", "-H", "Accept: application/vnd.github.raw+json", `repos/${repo}/contents/${path.split("/").map(encodeURIComponent).join("/")}`]);
    } catch {
      return null;
    }
  },
  issue: async (repo, n) => {
    const r = JSON.parse(gh(["api", `repos/${repo}/issues/${n}`, "--jq", "{number, state, title, body, stateReason: .state_reason, closedAt: .closed_at, authorAssociation: .author_association, authorIsBot: (.user.type == \"Bot\")}"])) as {
      number: number;
      state: string;
      title: string;
      body: string | null;
      stateReason: string | null;
      closedAt: string | null;
      authorAssociation: string;
      authorIsBot: boolean;
    };
    return { ...r, state: String(r.state).toUpperCase() };
  },
  openIssues: async repo => (await readLiveIssues(repo, false)).map(i => ({ number: i.number, title: i.title, body: i.body })),
  milestones: async repo =>
    gh(["api", "--paginate", `repos/${repo}/milestones?state=open&per_page=100`, "--jq", ".[] | {number, title} | @json"])
      .split("\n")
      .filter(l => l.trim() !== "")
      .map(l => JSON.parse(l) as SuccessorMilestone),
  closedIssues: async repo =>
    gh([
      "api",
      "--paginate",
      `repos/${repo}/issues?state=closed&per_page=100`,
      "--jq",
      '.[] | select(.pull_request == null) | {number, title, body, closedAt: .closed_at, stateReason: .state_reason, authorAssociation: .author_association, authorIsBot: (.user.type == "Bot")} | @json',
    ])
      .split("\n")
      .filter(l => l.trim() !== "")
      .map(l => JSON.parse(l) as ClosedRecord),
  closingPr: async (repo, n) => {
    try {
      // The issue's own `closed` event carries the commit that closed it; a squash merge is that PR's merge commit.
      const sha = gh(["api", "--paginate", `repos/${repo}/issues/${n}/timeline?per_page=100`, "--jq", '.[] | select(.event == "closed" and .commit_id != null) | .commit_id'])
        .split("\n")
        .map(l => l.trim())
        .filter(l => l !== "")
        .pop();
      if (sha === undefined) return null;
      const prs = gh(["api", `repos/${repo}/commits/${sha}/pulls`, "--jq", ".[] | select(.merged_at != null and .merge_commit_sha == \"" + sha + "\") | .number"])
        .split("\n")
        .map(l => l.trim())
        .filter(l => l !== "");
      if (prs.length !== 1) return null;
      const pr = Number(prs[0]);
      const files = gh(["api", "--paginate", `repos/${repo}/pulls/${pr}/files?per_page=100`, "--jq", ".[].filename"])
        .split("\n")
        .filter(l => l.trim() !== "");
      return files.length === 0 ? null : { pr, files };
    } catch {
      return null;
    }
  },
  createIssue: async (repo, i) =>
    Number(
      gh([
        "api",
        "-X",
        "POST",
        `repos/${repo}/issues`,
        "-f",
        `title=${i.title}`,
        "-f",
        `body=${i.body}`,
        "-F",
        `milestone=${i.milestone}`,
        ...(i.labels ?? []).flatMap(l => ["-f", `labels[]=${l}`]),
        "--jq",
        ".number",
      ]).trim(),
    ),
};

function flag(argv: string[], name: string): string | null {
  const i = argv.indexOf(name);
  return i === -1 ? null : (argv[i + 1] ?? "");
}

function refuse(why: string): number {
  console.error(`criterion-successor: UNMEASURED — ${why}. Nothing was filed.`);
  return REFUSAL_EXIT;
}

export async function main(
  argv: string[],
  root = process.cwd(),
  api: SuccessorGitHub = LIVE_GITHUB,
  env: Record<string, string | undefined> = process.env,
  // The criteria an ADR this tree accepts already plans (#2323): owed, but
  // filed by that ADR's merge. The same argument board-snapshot passes, so the
  // two readings of "owed" cannot disagree (review of #2534).
  planned: (root: string) => ReadonlyMap<string, string> = r => plannedByUnmergedAdr(r, LIVE_GIT(r)),
  // #3485: what files a successor puts it on the board, so no workflow step can forget.
  board: BoardMembershipApi = liveBoardMembership(env),
): Promise<number> {
  const issueArg = flag(argv, "--issue");
  const sweep = argv.includes("--sweep");
  const write = argv.includes("--write");
  const rootFlag = flag(argv, "--project-root");
  if (sweep && issueArg !== null) return refuse("--sweep reads every owed criterion and takes no --issue");
  if (!sweep && (issueArg === null || !/^[1-9]\d*$/.test(issueArg))) {
    return refuse(`--issue needs the number of the closed issue, not ${JSON.stringify(issueArg ?? "nothing")}, or pass --sweep`);
  }
  if (rootFlag === "") return refuse("--project-root needs a directory after it");
  const projectRoot = rootFlag === null ? root : resolve(rootFlag);

  const named = resolveRepo(argv, env, projectRoot);
  let repo: string;
  try {
    if (named === null) throw new Error("no --repo, no GITHUB_REPOSITORY, and no GitHub origin remote");
    const { owner, repo: name } = parseOwnerRepo(named);
    repo = `${owner}/${name}`;
  } catch (e) {
    return refuse(`no repository to read (${(e as Error).message})`);
  }
  if (!resolveGitHubToken(env)) return refuse("no GitHub credential; set GITHUB_TOKEN or GH_TOKEN, or run `gh auth login`");

  // The specs first: a tree whose criteria cannot be read has nothing to ask GitHub about.
  const criteria = specCriteriaIn(projectRoot);
  if (criteria.reading === "UNMEASURED") return refuse(`the specs' criteria could not be read (${criteria.unmeasuredReasons.join("; ")})`);
  const ids = answerableIds(criteria);
  const coverage = placementCoverage(projectRoot, specPathSweep, (base, path) => readFileSync(join(base, path), "utf-8"));
  if (coverage.specs.length === 0 && coverage.reading === "UNMEASURED") {
    return refuse(`the specs' placement could not be read (${coverage.unmeasuredReasons.join("; ")})`);
  }
  const declared = readDeclaredWork(projectRoot, coverage.specs.map(placementRow), planned(projectRoot));
  if (declared.declaredWork === undefined) return refuse("the declared work could not be read: an in-scope spec or project-state.json is unreadable");

  const specText = (path: string): string | null => {
    try {
      return readFileSync(join(projectRoot, path), "utf-8");
    } catch {
      return null;
    }
  };
  // The open issues' citations of the last read, kept so a run that files nothing can name who still carries a criterion (#3888).
  let openNamers = new Map<string, number[]>();
  // The owed criteria held back because an open issue names them outside the fixed forms, with the line (#4915).
  let heldOutOfForm = new Map<string, string>();
  // `except` is the issue whose close this run answers: the listing can still show it open, and it must not count as its own carrier (#3888).
  const owedNow = async (except?: number) => {
    const open = (await api.openIssues(repo)).filter(i => i.number !== except);
    const repoIssues = open.map(i => {
      const { names: n, servesNone } = criterionAnswer({ title: i.title, body: i.body, number: i.number }, ids);
      return { number: i.number, names: n, servesNone };
    });
    openNamers = new Map<string, number[]>();
    for (const i of repoIssues) for (const id of i.names) openNamers.set(id, [...(openNamers.get(id) ?? []), i.number]);
    const owed = declaredWorkUnaccounted({ declaredWork: declared.declaredWork, repoIssues } as BoardSnapshot)
      .filter(w => w.kind === "criterion")
      .map(w => ({ id: w.id, source: w.source }));
    // #4915: an open issue that names an owed criterion only outside the fixed forms is not a carrier by
    // `criterionAnswer`, and is not read as service either: hold the criterion and say which line, never file over it.
    const outside = outOfFormCarriers(open, owed.map(o => o.id));
    heldOutOfForm = new Map([...outside].filter(([id]) => owed.some(o => o.id === id)).map(([id, lines]) => [id, lines.join("; ")]));
    return owed.filter(o => !heldOutOfForm.has(o.id));
  };

  // #5341: the merged pull request behind each closed issue a successor will cite, read once per issue.
  // A read that fails leaves the issue out, so its successor says "Not named yet" as before.
  const closingPrs = async (owed: readonly { id: string }[], lastNamer: ReadonlyMap<string, number>): Promise<Map<number, ClosingPr>> => {
    const out = new Map<number, ClosingPr>();
    if (api.closingPr === undefined) return out;
    for (const n of new Set(owed.map(o => lastNamer.get(o.id)).filter((x): x is number => x !== undefined))) {
      const c = await api.closingPr(repo, n);
      if (c !== null) out.set(n, c);
    }
    return out;
  };

  try {
    // One decision for both modes (#3351): the newest trusted close that names
    // a criterion is its latest word. "Not planned" leaves it, a completed
    // close is the one to succeed, and "duplicate" is neither. The close event
    // adds its own issue to the listing, which lags behind the event.
    const isTrusted = (x: { authorIsBot?: boolean; authorAssociation?: string }) => x.authorIsBot === true || TRUSTED_ASSOCIATIONS.includes(x.authorAssociation ?? "");
    const decide = (
      closes: readonly { number: number; closedAt: string; stateReason: string | null; title: string; body: string | null; authorIsBot?: boolean; authorAssociation?: string }[],
      wanted: readonly string[],
    ) => {
      return decideCloses(
        closes.filter(isTrusted).map(i => ({ number: i.number, closedAt: i.closedAt, stateReason: i.stateReason, names: criterionAnswer({ title: i.title, body: i.body, number: i.number }, ids).names })),
        wanted,
      );
    };
    let plan: SuccessorPlan;
    let eventNames: string[] = [];
    if (sweep) {
      const owed = await owedNow();
      // The closed issues are read in full before anything is planned, in one
      // read, and not at all when nothing is owed (#2546). A read that fails
      // files nothing.
      const { lastNamer, deferred } = decide(owed.length === 0 ? [] : await api.closedIssues(repo), owed.map(o => o.id));
      plan = sweepSuccessors(owed, lastNamer, specText, await api.milestones(repo), deferred, undefined, await closingPrs(owed, lastNamer));
    } else {
      const closed = await api.issue(repo, Number(issueArg));
      if (closed.state !== "CLOSED") return refuse(`#${closed.number} is ${closed.state.toLowerCase()}, not closed`);
      // Only a trusted author's issue is a citation, as in the sweep.
      const names = isTrusted(closed) ? criterionAnswer({ title: closed.title, body: closed.body, number: closed.number }, ids).names : [];
      if (names.length === 0) {
        console.log(`criterion-successor: #${closed.number} names no criterion a trusted author cited, so it left none owed. Nothing to file.`);
        return 0;
      }
      eventNames = names;
      const listed = await api.closedIssues(repo);
      const self = { number: closed.number, closedAt: closed.closedAt ?? "9999", stateReason: closed.stateReason ?? null, title: closed.title, body: closed.body, authorIsBot: closed.authorIsBot, authorAssociation: closed.authorAssociation };
      const { lastNamer, deferred } = decide([...listed.filter(i => i.number !== closed.number), self], names);
      // Only what the event's issue names is in play; the rest is the sweep's.
      const owed = (await owedNow(closed.number)).filter(o => names.includes(o.id));
      plan = sweepSuccessors(owed, lastNamer, specText, await api.milestones(repo), deferred, closed.number, await closingPrs(owed, lastNamer));
    }
    if ("why" in plan) return refuse(plan.why);

    // The tree this run read may be older than the default branch (#3350): ask
    // the branch itself, once per spec, before anything is filed or promised.
    const mainSpecs = new Map<string, string | null>();
    // The API path is relative to the repository root; the spec path is relative
    // to --project-root, which may sit below it.
    const below = Bun.spawnSync(["git", "rev-parse", "--show-prefix"], { cwd: projectRoot });
    // Outside a work tree there is no subdirectory to account for; any OTHER
    // git failure (a safe.directory refusal) is unknown, and refuses.
    let prefixPath = "";
    if (below.exitCode !== 0) {
      const err = new TextDecoder().decode(below.stderr);
      if (!/not a git repository/i.test(err)) return refuse(`git could not place --project-root ${projectRoot} in its repository (${err.trim().slice(0, 200)}), so its specs cannot be matched to the default branch`);
    } else prefixPath = new TextDecoder().decode(below.stdout).trim();
    for (const path of new Set(plan.file.map(s => s.source))) mainSpecs.set(path, await api.specOnDefaultBranch(repo, prefixPath + path));
    const confirmed = confirmOnDefaultBranch(plan, path => mainSpecs.get(path) ?? null);
    if ("why" in confirmed) return refuse(confirmed.why);
    plan = confirmed;

    // #4915: a held criterion is a line in the run's report, in both modes; an event run reports only those its issue names.
    const heldLeaves = [...heldOutOfForm].filter(([id]) => sweep || eventNames.includes(id)).map(([id, why]) => ({ id, why }));
    plan = { file: plan.file, leave: [...plan.leave, ...heldLeaves] };

    // A close event owes a reading for every criterion its issue names (#3888): one that is ticked,
    // or that another open issue still names, is not in the plan at all, and said nothing.
    if (!sweep) {
      const tickedIds = new Set(criteria.specs.flatMap(sp => sp.ids).filter(id => !criteria.specs.some(sp => sp.unticked.includes(id))));
      const accounted = new Set([...plan.file.map(f => f.id), ...plan.leave.map(l => l.id)]);
      plan = { file: plan.file, leave: [...plan.leave, ...unfiledReasons(eventNames, accounted, tickedIds, openNamers)] };
    }
    for (const l of plan.leave) console.log(`leave ${l.id}: ${l.why}`);
    if (!write) {
      for (const s of plan.file) console.log(`would file: ${s.title} (in ${s.milestone.title})`);
      console.log(`criterion-successor: ${plan.file.length} to file, ${plan.leave.length} left. Nothing was written; --write files them.`);
      return 0;
    }
    const failed: string[] = [];
    const filed: number[] = [];
    for (const s of plan.file) {
      try {
        const n = await api.createIssue(repo, { title: s.title, body: s.body, milestone: s.milestone.number, labels: s.labels });
        filed.push(n);
        console.log(`filed #${n}: ${s.title} (in ${s.milestone.title})`);
      } catch (e) {
        failed.push(`${s.id}: ${(e as Error).message}`);
      }
    }
    // Every filed successor goes on the board, including when another one failed to file.
    const onBoard = reportMembership(
      "criterion-successor",
      await putOnBoard({ repo, numbers: filed, projectId: () => boardProjectFor(projectRoot, env), api: board }),
    );
    if (failed.length > 0) {
      console.error(`criterion-successor: ${failed.length} successor(s) could not be filed: ${failed.join("; ")}`);
      return WRITE_FAILED_EXIT;
    }
    return onBoard ? 0 : WRITE_FAILED_EXIT;
  } catch (e) {
    return refuse(`GitHub could not be read (${(e as Error).message})`);
  }
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
