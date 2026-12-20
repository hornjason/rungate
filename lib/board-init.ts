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
import setupLabelData from "../config/board-setup-labels.json";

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

// ── Keys and labels (ADR-047, SC-2845, #3902) ──────────────────

/**
 * `board.holdLabels` when none is set: the Ready filler never promotes an issue carrying one.
 * `needs-run` is the label `criterion-successor` files a `needs: run` successor with
 * (SC-2853, ADR-048): no worker can make the run, so it must not enter Ready as startable.
 */
export const DEFAULT_HOLD_LABELS: readonly string[] = ["helm-hold", "ready-for-human", "needs-info", "needs-run"];
/** `board.queueLabel` when none is set: the label board-intake and helm-file put on queued work. */
export const DEFAULT_QUEUE_LABEL = "engine";
/** `board.expediteLabel` when none is set: the label that promotes an issue to the top of Ready. */
export const DEFAULT_EXPEDITE_LABEL: string = setupLabelData.expediteLabel;

export interface SetupLabel {
  name: string;
  color: string;
  description: string;
}

/** The three labels setup always creates (SC-2845); the queue and hold labels are added from config. */
export const FIXED_SETUP_LABELS: readonly SetupLabel[] = setupLabelData.labels;

const KNOWN_LABELS: Readonly<Record<string, Omit<SetupLabel, "name">>> = {
  "ready-for-human": { color: "D93F0B", description: "Waits on a person" },
  "needs-info": { color: "D876E3", description: "Waits on information" },
};

const isSetKey = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";

/**
 * The `board` keys setup writes, and only the ones that change (SC-2845).
 * `holdLabels` is replaced only when the person asked for a list (`--hold-labels
 * a,b`); every other key is written into an UNSET key only, because a value
 * somebody set is a decision (`.claude/rules/config-access.md`), an empty
 * `holdLabels` list included. One that is no list of names is refused by
 * `holdLabelsProblem` before this runs, never rewritten.
 */
/** Why a set `board.holdLabels` cannot be used, or null: absent, or a list of non-blank names (an empty list included), is fine. A corrupt value is never read as a missing one. */
export function holdLabelsProblem(board: Record<string, unknown> | undefined): string | null {
  const v = board?.holdLabels;
  if (v === undefined || v === null) return null;
  if (Array.isArray(v) && v.every(l => typeof l === "string" && l.trim() !== "")) return null;
  return "board.holdLabels is set but is not a list of non-blank names; fix it by hand (or pass --hold-labels=a,b to replace it), then run again";
}

const STRING_BOARD_KEYS = ["expediteLabel", "queueLabel", "engineSpec", "milestonePrefix"] as const;

/** Why a set string board key cannot be used, or null: absent, or a string (a blank one included, which reads unset), is fine. A value of another type is corrupt, never a missing one (round 8). */
export function boardKeyProblem(board: Record<string, unknown> | undefined): string | null {
  for (const k of STRING_BOARD_KEYS) {
    const v = board?.[k];
    if (v !== undefined && v !== null && typeof v !== "string") return `board.${k} is set but is not a string; fix it by hand, then run again`;
  }
  return null;
}

export function boardSetupKeys(
  current: Record<string, unknown> | undefined,
  ask: { holdLabels: readonly string[] | null; engineSpec: string | null; milestonePrefix: string | null },
): Record<string, unknown> {
  const board = current ?? {};
  const out: Record<string, unknown> = {};
  if (ask.holdLabels !== null) {
    if (JSON.stringify(board.holdLabels) !== JSON.stringify(ask.holdLabels)) out.holdLabels = [...ask.holdLabels];
  } else if (board.holdLabels === undefined || board.holdLabels === null) {
    // Only an absent key takes the default. A set one, an empty list included, is a decision; one that is no list of names is refused by `holdLabelsProblem`, never rewritten.
    out.holdLabels = [...DEFAULT_HOLD_LABELS];
  }
  const fill = (key: string, value: string | null) => {
    // Absent, null or a blank string reads as unset. A value of another type is corrupt: `boardKeyProblem` refuses it before this runs, and it is never overwritten here.
    const v = board[key];
    if (value !== null && (v === undefined || v === null || (typeof v === "string" && v.trim() === ""))) out[key] = value;
  };
  fill("expediteLabel", DEFAULT_EXPEDITE_LABEL);
  fill("queueLabel", DEFAULT_QUEUE_LABEL);
  fill("engineSpec", ask.engineSpec);
  fill("milestonePrefix", ask.milestonePrefix);
  return out;
}

/** The labels to create for a board block: the fixed three, then the queue, expedite and hold labels it names. Compared case-insensitively, as GitHub does. */
export function setupLabelsFor(board: Record<string, unknown>): SetupLabel[] {
  const named = [board.queueLabel, board.expediteLabel, ...(Array.isArray(board.holdLabels) ? board.holdLabels : [])].filter(isSetKey).map(n => n.trim());
  const all: SetupLabel[] = [...FIXED_SETUP_LABELS];
  for (const name of named) {
    if (all.some(l => l.name.toLowerCase() === name.toLowerCase())) continue;
    all.push({ name, ...(KNOWN_LABELS[name] ?? { color: "EDEDED", description: "" }) });
  }
  return all;
}

/** The labels the managed workflows read: a consumer that lacks one has a waiver or an intake that fails by hand (#4970). */
export const WORKFLOW_LABELS: readonly SetupLabel[] = setupLabelData.workflowLabels;

/**
 * The labels `ensureLabels` is given: the setup labels, then each label a
 * managed workflow reads that the setup labels do not already name (#4970).
 */
export function ensuredLabelsFor(board: Record<string, unknown>): SetupLabel[] {
  const all = setupLabelsFor(board);
  for (const l of WORKFLOW_LABELS) if (!all.some(a => a.name.toLowerCase() === l.name.toLowerCase())) all.push({ ...l });
  return all;
}

/** What setup needs of a repository's labels. Injected so a test never reaches the network. */
export interface LabelApi {
  hasLabel(repo: string, name: string): Promise<boolean>;
  createLabel(repo: string, label: SetupLabel): Promise<void>;
}

/**
 * Make each label that is missing. A label that exists is never touched, so a
 * second run creates nothing. Without `write` it only reads and names what it
 * would create. A refusal throws: the caller says UNMEASURED, never "created".
 */
export async function ensureLabels(api: LabelApi, repo: string, wanted: readonly SetupLabel[], write: boolean): Promise<{ created: string[]; present: string[] }> {
  const created: string[] = [];
  const present: string[] = [];
  for (const label of wanted) {
    if (await api.hasLabel(repo, label.name)) {
      present.push(label.name);
      continue;
    }
    if (write) await api.createLabel(repo, label);
    created.push(label.name);
  }
  return { created, present };
}

/** `--board new|<id>` and `--hold-labels [a,b,c]` out of argv; the indices of the values the project path must skip. */
export type BoardFlags =
  | { kind: "off" }
  | { kind: "refused"; why: string }
  | { kind: "on"; board: "new" | string; holdLabels: string[] | null; valueAts: number[] };

/**
 * Whether scaffold is asked to make the board. `--setup` turns it on as `new`
 * (an adopted board when `board.id` is set), except in an audit, where a bare
 * `--setup` only reads (#3900). `--hold-labels` alone also turns it on. The
 * list of `--hold-labels` is `=`-attached (`--hold-labels=a,b`); a bare flag is refused. Without the flag, the default list is written into an absent key.
 */
export function parseBoardFlags(args: string[], opts: { audit: boolean }): BoardFlags {
  const valueAts: number[] = [];
  let board: string | null = null;
  let holdLabels: string[] | null = null;
  let asked = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--board" || a.startsWith("--board=")) {
      asked = true;
      const v = a === "--board" ? args[i + 1] : a.slice("--board=".length);
      if (v === undefined || v.trim() === "" || v.startsWith("--")) return { kind: "refused", why: "--board needs `new` or a project id after it" };
      if (a === "--board") valueAts.push(i + 1);
      board = v.trim();
    } else if (a === "--hold-labels" || a.startsWith("--hold-labels=")) {
      asked = true;
      const raw = a === "--hold-labels" ? undefined : a.slice("--hold-labels=".length);
      if (raw !== undefined) {
        holdLabels = raw.split(",").map(s => s.trim()).filter(s => s !== "");
        if (holdLabels.length === 0) return { kind: "refused", why: "--hold-labels= needs at least one label" };
      }
      // No token is guessed at: the list is `=`-attached or there is none.
      else return { kind: "refused", why: "--hold-labels needs its list after an =, as --hold-labels=a,b" };
    }
  }
  if (!asked) return opts.audit || !args.includes("--setup") ? { kind: "off" } : { kind: "on", board: "new", holdLabels: null, valueAts };
  return { kind: "on", board: board ?? "new", holdLabels, valueAts };
}
