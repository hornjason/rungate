/**
 * `rungate board-init`: make a consumer's project board, or adopt the one
 * `board.id` names, and hand back the ids to write into config (ADR-023,
 * SC-2789).
 *
 * Every board command assumes a board somebody made: `board-ready` and
 * `board-intake-move` need a Status field with the six lanes, `board-mirror`
 * needs a Criteria text field, and `readBoardConfig` returns null without
 * `board.id` and `board.fields.Criteria`. This makes all of it, so nothing on
 * a consumer's board is made or looked up by hand.
 *
 * ## Read, plan, write, read again
 *
 * The project is read, and `boardPlan` lists only what is missing. With
 * `write`, each step runs in order. Then the project is read again and planned
 * again, and anything still missing is UNMEASURED: a write GitHub accepted
 * that did not stick reads exactly like one that did, from the write's side.
 * Only a clean re-read returns ids, so the caller writes config only for a
 * board that is whole.
 *
 * ## Never a second board
 *
 * `board.id` is written last, so a run that stops part-way leaves none. The
 * next run looks among the OWNER's projects for the title rungate gives its
 * boards (`boardTitle`) and resumes that one, rather than creating another.
 * The owner's, not the repository's linked projects: linking is the first
 * write after the project is made, so a run that stopped there left a project
 * the repository does not list, and every retry made another (review of #2513).
 *
 * ## What it changes on a board it did not make
 *
 * Nothing it did not add, except the built-in automations in AUTOMATIONS_OFF,
 * which it deletes when enabled. An adopted board keeps every field and option, with
 * their ids, and gains only the missing lanes, the Criteria field, a board
 * view, and every open issue of the repository it does not hold yet (#2941),
 * except what the update bot opened (#3248). It never removes an item. GitHub's default Status options are replaced only on rungate's own
 * unfinished board: one this run created, or one found by rungate's title whose
 * Status still holds exactly GitHub's three defaults, left by a run that
 * stopped first (review of #2513). A board found by title whose lanes somebody
 * changed keeps them, like any adopted board.
 */

import { type PullRequestAuthor, updateBotAuthored } from "./closing-reference-audit";
import { UPDATE_BOT_LOGIN } from "./github";

/** The Status options GitHub gives a new project. */
export const GITHUB_DEFAULT_STATUS = ["Todo", "In Progress", "Done"] as const;

/** Whether a project's Status field still holds exactly GitHub's defaults. */
export function hasGitHubDefaultLanes(p: ProjectReading): boolean {
  const status = p.fields.filter(f => f.name === STATUS_FIELD);
  if (status.length !== 1) return false;
  return (status[0].options ?? []).map(o => o.name).join("\n") === GITHUB_DEFAULT_STATUS.join("\n");
}

/** The six lanes, in board order. `lib/board-flow.ts`'s `Lane` names the same six. */
export const BOARD_STATUS_OPTIONS = ["Backlog", "Ready", "In progress", "In review", "Done", "Cancelled"] as const;

export const STATUS_FIELD = "Status";
export const CRITERIA_FIELD = "Criteria";
export const BOARD_VIEW_NAME = "Board";

/** The built-in automation that adds items by a filter, which cannot exclude an author (#3280). */
export const AUTO_ADD_AUTOMATION = "Auto-add to project";

/**
 * The built-in automations that write lanes `board-flow` owns: "Item closed"
 * moves every closed item to Done whatever its close reason, and "Pull request
 * linked to issue" moves an issue to In progress when a pull request links it.
 * Both were switched off by hand on this repository's board on 2026-11-05
 * (`.github/workflows/board-flow.yml`'s header). "Pull request merged" stays:
 * it moves the pull request's own card, which nothing else writes. GitHub's
 * API has no switch for these, only `deleteProjectV2Workflow`.
 *
 * "Auto-add to project" (#3280) is the third, and a different kind: it writes
 * no lane, it adds items. Its filter has no `author:` qualifier, so it cannot
 * exclude the update bot, and it adds an item whenever it is created or
 * updated, which Renovate does to the Dependency Dashboard on every run.
 * `board-intake` already adds what the board should hold and skips the bot's
 * (SC-2828), so Auto-add off leaves it the one producer of items opened from
 * then on. Open pull requests that predate the board are not backfilled (only
 * open issues are, #2941); that gap is a follow-up on #3319. It turns off only
 * when enabled; one that is already off is left as it is. Decided by default
 * on #3280. The turn-off is a deletion (`deleteProjectV2Workflow`), so it is
 * undone by recreating the workflow on the board's Workflows page, and by
 * removing the name here.
 */
export const AUTOMATIONS_OFF = ["Item closed", "Pull request linked to issue", AUTO_ADD_AUTOMATION] as const;

/** The title rungate gives a board it makes, and the one it resumes by. */
export function boardTitle(repo: string): string {
  return `${repo.split("/")[1]} (rungate)`;
}

export interface FieldOption {
  id: string;
  name: string;
  color: string;
  description: string;
}

export interface ProjectField {
  id: string;
  name: string;
  dataType: string;
  options?: FieldOption[];
}

export interface ProjectReading {
  id: string;
  number: number;
  title: string;
  /** `owner/name` of every linked repository. */
  linkedRepositories: string[];
  fields: ProjectField[];
  views: Array<{ id: string; name: string; layout: string }>;
  workflows: Array<{ id: string; name: string; enabled: boolean }>;
}

/** What board-init needs from GitHub. Injected so a test never reaches the network. */
export interface BoardApi {
  ownerId(login: string): Promise<string>;
  repositoryId(repo: string): Promise<string>;
  /** Null when no project the token can read has that id. */
  project(id: string): Promise<ProjectReading | null>;
  /** The owner's projects whose title is `title`, linked to a repository or not. */
  ownerProjects(owner: string, title: string): Promise<Array<{ id: string; title: string }>>;
  createProject(ownerId: string, title: string): Promise<string>;
  linkRepository(projectId: string, repositoryId: string): Promise<void>;
  createField(projectId: string, name: string, dataType: "TEXT" | "SINGLE_SELECT", options?: Array<Omit<FieldOption, "id">>): Promise<void>;
  /** Replace a single-select field's options; an option given with its id keeps its values on every item. */
  setOptions(fieldId: string, options: Array<Omit<FieldOption, "id"> & { id?: string }>): Promise<void>;
  createView(projectId: string, name: string): Promise<void>;
  deleteWorkflow(workflowId: string): Promise<void>;
  /** Every open issue in the repository, read whole (#2941). */
  openIssues(repo: string): Promise<OpenIssue[]>;
  /** The node id of every issue already on the project, read whole. */
  issueItems(projectId: string): Promise<string[]>;
  /** Put an issue on the project. */
  addItem(projectId: string, contentId: string): Promise<void>;
}

/** An open issue, by its number and its node id, and who opened it: `null` for a deleted account. */
export interface OpenIssue {
  number: number;
  id: string;
  author: PullRequestAuthor | null;
}

/**
 * The membership line, one spelling for the preview and the report (#2941).
 * Every number is named: a list that stops at twenty is a list nobody can
 * check against the board.
 */
export function describeAdds(issues: readonly OpenIssue[]): string {
  const noun = issues.length === 1 ? "open issue" : "open issues";
  return `add the ${issues.length} ${noun} the board lacks: ${issues.map(i => `#${i.number}`).join(", ")}`;
}

/**
 * The line for what the update bot opened, which board-init never adds
 * (#3248). Not a step: the Dependency Dashboard never closes, so counting it
 * as one would leave a whole board reading as work owed. The preview and the
 * write both print it, as board-intake's notice does.
 */
export function describeLeftOff(issues: readonly OpenIssue[]): string {
  const one = issues.length === 1;
  return `the ${issues.length} ${one ? "open issue" : "open issues"} the update bot (${UPDATE_BOT_LOGIN}) opened ${one ? "stays" : "stay"} off the board: ${issues.map(i => `#${i.number}`).join(", ")}`;
}

/**
 * The waits before each re-read of a write, while what was written is still
 * not shown (#3202). GitHub lists a project's items a moment behind the adds
 * it accepted: on 2026-11-30 the read straight after missed 1 of 243 adds,
 * then 2 of 4, and a dry run moments later read the board whole. Refusing on
 * that first read skipped the config write on a board that was whole. The
 * same wait covers the project read after the board writes and after the
 * project is made (review of #3255). A write still absent after the last
 * wait is UNMEASURED, as before. Fifteen seconds at most, spent only while
 * something is absent.
 */
export const READ_BACK_WAITS_MS = [1000, 2000, 4000, 8000] as const;

const pause = (ms: number) => new Promise<void>(done => setTimeout(done, ms));

/** Reads, and re-reads after each wait while the reading is not yet settled; returns the last reading. */
async function readBack<T>(read: () => Promise<T>, settled: (r: T) => boolean, sleep: (ms: number) => Promise<void>): Promise<T> {
  let r = await read();
  for (const ms of READ_BACK_WAITS_MS) {
    if (settled(r)) break;
    await sleep(ms);
    r = await read();
  }
  return r;
}

const numbers = (issues: readonly OpenIssue[]) => issues.map(i => `#${i.number}`).join(", ");
const issueNoun = (n: number) => (n === 1 ? "open issue" : "open issues");

export type BoardStep =
  | { kind: "link-repository" }
  | { kind: "create-status-field" }
  | { kind: "set-status-options"; fieldId: string; options: Array<Omit<FieldOption, "id"> & { id?: string }>; added: string[]; replace: boolean }
  | { kind: "create-criteria-field" }
  | { kind: "create-view" }
  | { kind: "turn-off-automation"; id: string; name: string };

const newOption = (name: string) => ({ name, color: "GRAY", description: "" });

/** One line per step, as the run prints it. */
export /** GitHub's API can only delete a workflow, so the line says so: its filter goes with it. */
function turnOffText(name: string): string {
  return `turn off the built-in automation "${name}" (deleted: GitHub's API has no switch, and its filter goes with it)`;
}

function describeStep(s: BoardStep, repo: string): string {
  switch (s.kind) {
    case "link-repository":
      return `link the project to ${repo}`;
    case "create-status-field":
      return `create the ${STATUS_FIELD} field with ${BOARD_STATUS_OPTIONS.join(", ")}`;
    case "set-status-options":
      return s.replace
        ? `replace ${STATUS_FIELD}'s options with ${s.added.join(", ")}`
        : `give ${STATUS_FIELD} the lanes it lacks: ${s.added.join(", ")}`;
    case "create-criteria-field":
      return `create the ${CRITERIA_FIELD} text field`;
    case "create-view":
      return `create a board view, "${BOARD_VIEW_NAME}", by ${STATUS_FIELD}`;
    case "turn-off-automation":
      return turnOffText(s.name);
  }
}

/**
 * What the project still needs, or why it cannot be planned. `fresh`: this run
 * created the project, so GitHub's default Status options are replaced rather
 * than kept.
 */
export function boardPlan(p: ProjectReading, repo: string, fresh: boolean): { steps: BoardStep[] } | { why: string } {
  const steps: BoardStep[] = [];
  if (!p.linkedRepositories.some(r => r.toLowerCase() === repo.toLowerCase())) steps.push({ kind: "link-repository" });

  const status = p.fields.filter(f => f.name === STATUS_FIELD);
  if (status.length > 1) return { why: `the project has ${status.length} fields named ${STATUS_FIELD}, so which one the lanes live in cannot be read` };
  if (status.length === 0) {
    steps.push({ kind: "create-status-field" });
  } else if (status[0].dataType !== "SINGLE_SELECT") {
    return { why: `the project's ${STATUS_FIELD} field is ${status[0].dataType}, not a single select, and board-init never replaces a field` };
  } else {
    const have = status[0].options ?? [];
    const added = BOARD_STATUS_OPTIONS.filter(name => !have.some(o => o.name === name));
    if (fresh && have.map(o => o.name).join("\n") !== BOARD_STATUS_OPTIONS.join("\n")) {
      steps.push({ kind: "set-status-options", fieldId: status[0].id, options: BOARD_STATUS_OPTIONS.map(newOption), added: [...BOARD_STATUS_OPTIONS], replace: true });
    } else if (!fresh && added.length > 0) {
      steps.push({ kind: "set-status-options", fieldId: status[0].id, options: [...have, ...added.map(newOption)], added, replace: false });
    }
  }

  const criteria = p.fields.filter(f => f.name === CRITERIA_FIELD);
  if (criteria.length > 1) return { why: `the project has ${criteria.length} fields named ${CRITERIA_FIELD}` };
  if (criteria.length === 0) steps.push({ kind: "create-criteria-field" });
  else if (criteria[0].dataType !== "TEXT") {
    return { why: `the project's ${CRITERIA_FIELD} field is ${criteria[0].dataType}, not text, and board-init never replaces a field` };
  }

  if (!p.views.some(v => v.layout === "BOARD_LAYOUT")) steps.push({ kind: "create-view" });

  for (const name of AUTOMATIONS_OFF) {
    // board-intake covers this repository only, so Auto-add on a board that
    // also links other repositories is left on: it may be their only producer.
    if (name === AUTO_ADD_AUTOMATION && p.linkedRepositories.some(r => r.toLowerCase() !== repo.toLowerCase())) continue;
    for (const w of p.workflows.filter(x => x.name === name && x.enabled)) steps.push({ kind: "turn-off-automation", id: w.id, name });
  }
  return { steps };
}

export type BoardInitResult =
  | { kind: "PLANNED"; steps: string[]; leftOff: OpenIssue[] }
  | { kind: "DONE"; projectId: string; fields: { Status: string; Criteria: string }; changed: string[]; leftOff: OpenIssue[] }
  | { kind: "UNMEASURED"; why: string; changed: string[] };

async function apply(api: BoardApi, projectId: string, repo: string, s: BoardStep): Promise<void> {
  switch (s.kind) {
    case "link-repository":
      return api.linkRepository(projectId, await api.repositoryId(repo));
    case "create-status-field":
      return api.createField(projectId, STATUS_FIELD, "SINGLE_SELECT", BOARD_STATUS_OPTIONS.map(newOption));
    case "set-status-options":
      return api.setOptions(s.fieldId, s.options);
    case "create-criteria-field":
      return api.createField(projectId, CRITERIA_FIELD, "TEXT");
    case "create-view":
      return api.createView(projectId, BOARD_VIEW_NAME);
    case "turn-off-automation":
      return api.deleteWorkflow(s.id);
  }
}

const fieldId = (p: ProjectReading, name: string) => p.fields.find(f => f.name === name)?.id ?? "";

/**
 * The repository's open issues whose ids `held` lacks, in number order: the one
 * list the preview and the write both name their adds from (#2998). What the
 * update bot opened is set apart in `leftOff` and never added (#3248):
 * `board-intake` skips it (SC-2828), and a backfill that added it would put
 * the Dependency Dashboard on the board by another route.
 */
async function missingIssues(api: BoardApi, repo: string, held: ReadonlySet<string>): Promise<{ lacking: OpenIssue[]; leftOff: OpenIssue[] }> {
  const off = (await api.openIssues(repo)).filter(i => !held.has(i.id)).sort((a, b) => a.number - b.number);
  return { lacking: off.filter(i => !updateBotAuthored(i.author)), leftOff: off.filter(i => updateBotAuthored(i.author)) };
}

/** The preview's add step, when there is anything to add. */
const addSteps = (lacking: readonly OpenIssue[]): string[] => (lacking.length > 0 ? [describeAdds(lacking)] : []);

export async function boardInit(opts: {
  repo: string;
  owner: string;
  boardId: string | null;
  write: boolean;
  api: BoardApi;
  /** How the read-back waits; a test passes one that records instead (#3202). */
  sleep?: (ms: number) => Promise<void>;
}): Promise<BoardInitResult> {
  const { repo, owner, boardId, write, api } = opts;
  const sleep = opts.sleep ?? pause;
  const changed: string[] = [];
  const no = (why: string): BoardInitResult => ({ kind: "UNMEASURED", why, changed: [...changed] });

  try {
    let reading: ProjectReading | null;
    let fresh = false;
    if (boardId !== null) {
      reading = await api.project(boardId);
      if (reading === null) return no(`board.id is ${boardId}, and no project the token can read has that id`);
    } else {
      const title = boardTitle(repo);
      const ours = (await api.ownerProjects(owner, title)).filter(p => p.title === title);
      if (ours.length > 1) return no(`${ours.length} projects owned by ${owner} carry the title "${title}", so which one to resume cannot be read`);
      if (ours.length === 1) {
        reading = await api.project(ours[0].id);
        if (reading === null) return no(`the project "${title}" owned by ${owner} could not be read`);
        fresh = hasGitHubDefaultLanes(reading);
      } else {
        if (!write) {
          // A board not made yet holds nothing, so it lacks whatever
          // missingIssues names against an empty held set: the write's own
          // list, never a copy of it (review of #2991, #2998).
          const { lacking, leftOff } = await missingIssues(api, repo, new Set());
          return {
            kind: "PLANNED",
            steps: [
              `create a project "${title}" owned by ${owner}`,
              // GitHub gives a new project a Status field holding its three
              // defaults, so the write replaces those options; it never creates
              // the field (review of #2513).
              describeStep({ kind: "link-repository" }, repo),
              describeStep({ kind: "set-status-options", fieldId: "", options: [], added: [...BOARD_STATUS_OPTIONS], replace: true }, repo),
              ...(["create-criteria-field", "create-view"] as const).map(kind => describeStep({ kind }, repo)),
              // Whether GitHub lists Auto-add enabled on a new project is
              // unverified (#3280), so the preview names every automation the
              // write may turn off, and says Auto-add only goes when it is on.
              ...AUTOMATIONS_OFF.map(name => name === AUTO_ADD_AUTOMATION
                ? `${turnOffText(name)} if it is on and the board links only this repository`
                : turnOffText(name)),
              ...addSteps(lacking),
            ],
            leftOff,
          };
        }
        const id = await api.createProject(await api.ownerId(owner), title);
        changed.push(`created the project "${title}" owned by ${owner}`);
        reading = await readBack(() => api.project(id), r => r !== null, sleep);
        if (reading === null) return no(`the project just created (${id}) could not be read back`);
        fresh = true;
      }
    }

    const plan = boardPlan(reading, repo, fresh);
    if ("why" in plan) return no(plan.why);
    if (!write) {
      const { lacking, leftOff } = await missingIssues(api, repo, new Set(await api.issueItems(reading.id)));
      return { kind: "PLANNED", steps: [...plan.steps.map(s => describeStep(s, repo)), ...addSteps(lacking)], leftOff };
    }

    for (const s of plan.steps) {
      try {
        await apply(api, reading.id, repo, s);
      } catch (e) {
        return no(`GitHub refused to ${describeStep(s, repo)} (${(e as Error).message})`);
      }
      changed.push(describeStep(s, repo));
    }

    // A plan that refuses is settled: no lag makes two Status fields (#3202).
    const projectId = reading.id;
    const after = await readBack(() => api.project(projectId), a => {
      if (a === null) return false;
      const p = boardPlan(a, repo, false);
      return "why" in p || p.steps.length === 0;
    }, sleep);
    if (after === null) return no(`the project ${reading.id} could not be read back after the writes`);
    const left = boardPlan(after, repo, false);
    if ("why" in left) return no(left.why);
    if (left.steps.length > 0) {
      return no(`after the writes the board still needs: ${left.steps.map(s => describeStep(s, repo)).join("; ")}`);
    }

    // #2941: membership, once the board is whole. Every open issue the board
    // lacks is added; one GitHub refuses is named, and the read-back catches
    // an add that was accepted and did not stick — after waiting out the lag
    // in GitHub's item listing (#3202), so a slow read is not a lost add.
    const { lacking, leftOff } = await missingIssues(api, repo, new Set(await api.issueItems(after.id)));
    const added: OpenIssue[] = [];
    const refused: string[] = [];
    for (const issue of lacking) {
      try {
        await api.addItem(after.id, issue.id);
        added.push(issue);
      } catch (e) {
        refused.push(`#${issue.number} (${(e as Error).message})`);
      }
    }
    if (added.length > 0) changed.push(describeAdds(added));
    if (refused.length > 0) return no(`GitHub refused to add ${refused.length} ${issueNoun(refused.length)} to the board: ${refused.join(", ")}`);
    if (lacking.length > 0) {
      const absentFrom = (items: readonly string[]) => lacking.filter(i => !items.includes(i.id));
      const absent = absentFrom(await readBack(() => api.issueItems(after.id), items => absentFrom(items).length === 0, sleep));
      if (absent.length > 0) return no(`after the writes ${absent.length} ${issueNoun(absent.length)} are still not on the board: ${numbers(absent)}`);
    }
    return { kind: "DONE", projectId: after.id, fields: { Status: fieldId(after, STATUS_FIELD), Criteria: fieldId(after, CRITERIA_FIELD) }, changed, leftOff };
  } catch (e) {
    return no(`GitHub could not be read (${(e as Error).message})`);
  }
}
