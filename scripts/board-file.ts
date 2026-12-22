#!/usr/bin/env bun
/**
 * `bun scripts/board-file.ts` — place a filing: write its queue label and its
 * phase milestone, and leave the run marker that accounts for both (#4852).
 *
 * `board-file.yml` runs it on `issues: opened`. A filing used to write both
 * itself, signed by whichever account filed, so SC-2625's hand-edit reading
 * counted every filing as two hand edits. Here the run makes the writes, with
 * the board credential, and then posts the marker `board-hold.yml` posts
 * (`holdRunMarker`), under the workflow's own `GITHUB_TOKEN` so GitHub names
 * its author the Bot `github-actions`. `lib/hand-edits.ts` trusts that and
 * nothing a person or the pipeline account can sign.
 *
 * What it writes, and only when the issue lacks it:
 *  - the queue label (`board.queueLabel`), so the issue is in the work queue;
 *  - the milestone of the phase the issue's criterion is placed in (#5128), read
 *    from the engine spec (`board.engineSpec`) as `board-conformance` reads it.
 *    An issue that names no criterion, declares that it serves none, or names
 *    one the engine spec does not place in a phase is left unplaced: it used to
 *    go to the lowest open phase (`activeMilestone`), so the phase said nothing
 *    about the plan. When it names criteria in several phases, the lowest wins.
 * An issue that already carries one is left alone and the marker does not
 * claim it: a marker lists what THIS run wrote.
 *
 * Input is in the environment, never in argv: REPO (owner/name), ISSUE,
 * ISSUE_AUTHOR, RUN_ID, MARKER_TOKEN (the workflow's token) and GH_TOKEN (the
 * board credential). Only a filing by the repository owner or
 * `board.pipelineAccount` is placed; anyone else's is ignored and says so.
 *
 * Exit 0 for placed and ignored; {@link EXIT_REFUSED} when a write failed or
 * was made and its marker could not be left, naming the write the hand-edit
 * reading will count.
 *
 * Relative imports are `../lib/` only, so a test can run a copy from a temp dir.
 */
import { readFileSync } from "fs";
import { isAbsolute, join } from "path";
import { criteriaNamedBy } from "../lib/board-mirror";
import { holdAuthorised } from "../lib/board-hold";
import { enginePrefixReading, readBoardInputs, readPipelineAccount, readQueueLabel } from "../lib/config-readers";
import { PHASE_VALUE, phaseInFamily, placementReading, placementsById } from "../lib/spec-placement";
import { parseCriteria } from "../lib/spec-evidence";
import { createGitHubClient } from "../lib/github";
import { holdRunMarker } from "../lib/hand-edits";

/** The one non-zero exit. Assigned once. */
export const EXIT_REFUSED = 1;

/** The issue as the run needs it. */
export interface FilingIssue {
  isPullRequest: boolean;
  open: boolean;
  author: string;
  /** The label connection as GitHub returned it: `pageInfo` says whether the list was cut short (#1853). */
  labels: { nodes: string[]; pageInfo: { hasNextPage: boolean } };
  milestone: string | null;
  /** What the criterion reading needs (#5128). */
  title: string;
  body: string;
}

export interface FileDeps {
  read(issue: number): Promise<FilingIssue>;
  /** The repository's OPEN milestones, or `null` when the list could not be read to the end. */
  openMilestones(): Promise<{ id: string; title: string }[] | null>;
  addLabel(issue: number, label: string): Promise<void>;
  setMilestone(issue: number, milestoneId: string): Promise<void>;
}

/** Post `body` on an issue under `token`. Rejects on any non-2xx so the caller can say the marker is missing. */
export type MarkerPoster = (repo: string, issue: number, body: string) => Promise<void>;

/** Signs with the workflow's `GITHUB_TOKEN`, so GitHub names the author the Bot `github-actions`. Never the board credential. */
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

type Graphql = (query: string, variables: Record<string, unknown>) => Promise<unknown>;

const ISSUE_QUERY = `query($owner:String!,$name:String!,$number:Int!){
  repository(owner:$owner,name:$name){
    issueOrPullRequest(number:$number){
      __typename
      ... on Issue{ id state title body author{ login } milestone{ title } labels(first:100){ pageInfo{ hasNextPage } nodes{ name } } }
    }
  }
}`;
const LABEL_QUERY = `query($owner:String!,$name:String!,$label:String!){ repository(owner:$owner,name:$name){ label(name:$label){ id } } }`;
const MILESTONES_QUERY = `query($owner:String!,$name:String!){ repository(owner:$owner,name:$name){ milestones(first:100,states:[OPEN]){ pageInfo{ hasNextPage } nodes{ id title } } } }`;

/**
 * The live deps: GraphQL reads and writes, as `board-hold.ts` does, because the
 * project token writes labels that way and a REST issue PATCH was refused 403
 * with it (project-state, 2026-11-06).
 */
export function liveDeps(repo: string, graphql: Graphql): FileDeps {
  const [owner, name] = repo.split("/") as [string, string];
  const issueIds = new Map<number, string>();
  return {
    async read(issue) {
      const r = (await graphql(ISSUE_QUERY, { owner, name, number: issue })) as {
        repository?: {
          issueOrPullRequest?: {
            __typename?: string;
            id?: string;
            state?: string;
            title?: string;
            body?: string | null;
            author?: { login?: string } | null;
            milestone?: { title?: string } | null;
            labels?: { pageInfo?: { hasNextPage?: boolean }; nodes?: { name?: string }[] };
          } | null;
        };
      };
      const i = r.repository?.issueOrPullRequest;
      if (!i) throw new Error(`#${issue} was not found in ${repo}`);
      if (i.__typename !== "Issue") return { isPullRequest: true, open: false, author: "", labels: { nodes: [], pageInfo: { hasNextPage: false } }, milestone: null, title: "", body: "" };
      if (typeof i.id !== "string") throw new Error(`#${issue} carried no node id`);
      issueIds.set(issue, i.id);
      const page = i.labels?.pageInfo;
      return {
        isPullRequest: false,
        open: String(i.state).toUpperCase() === "OPEN",
        author: String(i.author?.login ?? ""),
        labels: {
          nodes: (i.labels?.nodes ?? []).map(l => String(l?.name ?? "")),
          // Carried to `main`, which refuses a cut-short list; anything but a read `false` counts as cut short.
          pageInfo: { hasNextPage: page?.hasNextPage !== false },
        },
        milestone: typeof i.milestone?.title === "string" ? i.milestone.title : null,
        title: String(i.title ?? ""),
        body: String(i.body ?? ""),
      };
    },
    async openMilestones() {
      const r = (await graphql(MILESTONES_QUERY, { owner, name })) as {
        repository?: { milestones?: { pageInfo?: { hasNextPage?: boolean }; nodes?: { id?: string; title?: string }[] } };
      };
      const ms = r.repository?.milestones;
      // A list cut short is not read: a phase whose milestone sat on page two would read as absent.
      if (ms?.pageInfo?.hasNextPage !== false) return null;
      return (ms.nodes ?? []).filter(m => typeof m.id === "string" && typeof m.title === "string").map(m => ({ id: m.id!, title: m.title! }));
    },
    async addLabel(issue, label) {
      const r = (await graphql(LABEL_QUERY, { owner, name, label })) as { repository?: { label?: { id?: string } | null } };
      const labelId = r.repository?.label?.id;
      if (typeof labelId !== "string") throw new Error(`the repository has no label ${JSON.stringify(label)}`);
      await graphql(`mutation($id:ID!,$labels:[ID!]!){ addLabelsToLabelable(input:{labelableId:$id,labelIds:$labels}){ clientMutationId } }`, {
        id: issueIds.get(issue),
        labels: [labelId],
      });
    },
    async setMilestone(issue, milestoneId) {
      await graphql(`mutation($id:ID!,$m:ID!){ updateIssue(input:{id:$id,milestoneId:$m}){ clientMutationId } }`, { id: issueIds.get(issue), m: milestoneId });
    },
  };
}

export type FileOutcome =
  | { status: "placed"; message: string; wrote: string[] }
  | { status: "ignored"; why: string }
  | { status: "refused"; why: string; wrote: string[] };

/**
 * The engine spec's criteria and the phase each is placed in. `null` means no
 * engine spec is configured (nothing to place by); `unmeasured` means it is
 * configured and could not be read, which refuses rather than guesses.
 */
export type SpecPhases = { ids: string[]; phases: ReadonlyMap<string, number> } | { unmeasured: string } | null;

type PlaceInput = {
  issue: number;
  owner: string;
  pipelineAccount: string | null;
  queueLabel: string | null;
  enginePrefix: string | null;
  enginePrefixUnmeasured?: string | null;
  specPhases?: SpecPhases;
};

/** The engine spec's criteria and phases, from its text. Pure: `readSpecPhases` reads the file. Throws when the spec's placement reads UNMEASURED (`readSpecPhases` turns that into a refusal). */
export function specPhasesOf(content: string): { ids: string[]; phases: Map<string, number> } {
  const reading = placementReading(content);
  if (reading.reading === "UNMEASURED") throw new Error(`the spec's placement reads UNMEASURED: ${reading.unmeasuredReasons.join("; ")}`);
  if (reading.unrecognised.length > 0) throw new Error(`the spec places criteria in a value that is neither a phase nor a known non-phase placement: ${reading.unrecognised.join(', ')}`);
  if (reading.doubled.length > 0) throw new Error(`the spec places a criterion more than once: ${reading.doubled.map(d => d.id).join(', ')}`);
  const phases = new Map<string, number>();
  for (const [id, placement] of placementsById(content)) {
    const m = placement.match(PHASE_VALUE);
    if (m) phases.set(id, Number(m[1]));
  }
  return { ids: parseCriteria(content).map(c => c.id), phases };
}

/** `board.engineSpec` read from `root`: `null` when none is configured, `unmeasured` when it cannot be read. */
export function readSpecPhases(root: string): SpecPhases {
  const spec = readBoardInputs(root).engineSpec;
  if (spec === null) return null;
  try {
    return specPhasesOf(readFileSync(isAbsolute(spec) ? spec : join(root, spec), "utf-8"));
  } catch (e) {
    return { unmeasured: `UNMEASURED: board.engineSpec ${spec} could not be read (${(e as Error).message})` };
  }
}

/** The phase a filing belongs in: the lowest phase of the criteria it names, or why it has none. */
export function phaseOfFiling(i: { title: string; body: string }, spec: { ids: string[]; phases: ReadonlyMap<string, number> }): { phase: number; note?: string } | { none: string } {
  const named = criteriaNamedBy(i, spec.ids);
  if (named.length === 0) return { none: "it names no criterion of the engine spec" };
  const phases = named.flatMap(id => (spec.phases.has(id) ? [{ id, phase: spec.phases.get(id)! }] : []));
  if (phases.length === 0) return { none: `${named.join(", ")} is placed in no phase` };
  const lowest = Math.min(...phases.map(p => p.phase));
  const distinct = new Set(phases.map(p => p.phase));
  return distinct.size > 1 ? { phase: lowest, note: `it names criteria in phases ${[...distinct].sort((a, b) => a - b).join(", ")}, so the lowest was chosen` } : { phase: lowest };
}

/** Read the issue, then decide and write. Pure over its deps; no marker here. */
export async function placeFiling(input: PlaceInput, deps: FileDeps): Promise<FileOutcome> {
  return placeRead(input, await deps.read(input.issue), deps);
}

/** A title the marker format cannot carry: the reader would miss it or split it, and the write would read as a hand edit with nobody told. */
const UNMARKABLE = /[|>\r\n]/;

/** The decision and the writes for an issue already read. */
export async function placeRead(input: PlaceInput, i: FilingIssue, deps: FileDeps): Promise<FileOutcome> {
  if (i.isPullRequest) return { status: "ignored", why: `#${input.issue} is a pull request` };
  if (!i.open) return { status: "ignored", why: `#${input.issue} is closed` };
  if (!holdAuthorised(i.author, input.owner, input.pipelineAccount)) {
    return { status: "ignored", why: `#${input.issue} was filed by ${JSON.stringify(i.author)}, who is neither the owner nor the pipeline account` };
  }
  const wrote: string[] = [];
  const failed: string[] = [];
  const notes: string[] = [];

  // Every read comes before the first write: the marker is accepted only within
  // HOLD_RUN_WINDOW_MS of the writes it lists, and a slow read between a write and
  // its marker would push the first write outside that window.
  let milestone: { title: string; id: string } | null = null;
  if (i.milestone !== null) {
    notes.push(`already in milestone ${i.milestone}`);
  } else {
    try {
      if (input.enginePrefixUnmeasured) throw new Error(input.enginePrefixUnmeasured);
      const spec = input.specPhases ?? null;
      if (spec !== null && "unmeasured" in spec) throw new Error(spec.unmeasured);
      if (spec === null || input.enginePrefix === null) {
        notes.push("no engine spec and milestone family are configured, so no phase was written");
      } else {
        const want = phaseOfFiling(i, spec);
        if ("none" in want) {
          notes.push(`${want.none}, so no phase milestone was written`);
        } else {
          if (want.note) notes.push(want.note);
          const open = await deps.openMilestones();
          if (open === null) {
            failed.push("the repository's open milestones were not read to the end, so no phase was chosen");
          } else {
            const hit = open.find(m => phaseInFamily(m.title, input.enginePrefix!) === want.phase);
            if (hit === undefined) failed.push(`phase ${want.phase} of ${input.enginePrefix} has no open milestone in the repository`);
            else if (UNMARKABLE.test(hit.title)) {
              failed.push(`milestone ${JSON.stringify(hit.title)} holds a character the run marker cannot carry (| > or a line break), so it was not written`);
            } else milestone = { title: hit.title, id: hit.id };
          }
        }
      }
    } catch (e) {
      failed.push(`the milestone was not read (${(e as Error).message})`);
    }
  }

  let label: string | null = null;
  if (input.queueLabel === null) {
    notes.push("no `board.queueLabel` is configured, so no queue label was written (UNMEASURED, not clean)");
  } else if (i.labels.nodes.some(l => l.toLowerCase() === input.queueLabel!.toLowerCase())) {
    notes.push(`already labeled ${input.queueLabel}`);
  } else if (UNMARKABLE.test(input.queueLabel)) {
    failed.push(`label ${JSON.stringify(input.queueLabel)} holds a character the run marker cannot carry (| > or a line break), so it was not written`);
  } else {
    label = input.queueLabel;
  }

  // A read or a check that failed means no write at all: a half-placed filing is a hand edit nobody explained.
  if (failed.length > 0) return { status: "refused", why: `#${input.issue}: ${failed.join("; ")}`, wrote };

  if (label !== null) {
    try {
      await deps.addLabel(input.issue, label);
      wrote.push(`labeled ${label}`);
    } catch (e) {
      failed.push(`label ${label} was not written (${(e as Error).message})`);
    }
  }

  if (milestone !== null) {
    try {
      await deps.setMilestone(input.issue, milestone.id);
      wrote.push(`milestoned ${milestone.title}`);
    } catch (e) {
      failed.push(`the milestone was not written (${(e as Error).message})`);
    }
  }

  if (failed.length > 0) return { status: "refused", why: `#${input.issue}: ${failed.join("; ")}`, wrote };
  const said = wrote.length === 0 ? "nothing to write" : `wrote ${wrote.join(" and ")}`;
  return { status: "placed", message: `#${input.issue}: ${said}${notes.length ? ` (${notes.join("; ")})` : ""}`, wrote };
}

/** The outcome as workflow annotations, and the exit code it earns. */
export function report(outcome: FileOutcome): { lines: string[]; code: number } {
  if (outcome.status === "placed") return { lines: [`::notice title=Board file::${outcome.message}`], code: 0 };
  if (outcome.status === "ignored") return { lines: [`::notice title=Board file::ignored: ${outcome.why}`], code: 0 };
  return { lines: [`::error title=Board file::${outcome.why}`], code: EXIT_REFUSED };
}

export async function main(
  env: Record<string, string | undefined>,
  root: string,
  inject: { deps?: FileDeps; poster?: MarkerPoster } = {},
): Promise<number> {
  const out = (o: FileOutcome) => {
    const r = report(o);
    for (const l of r.lines) (r.code === 0 ? console.log : console.error)(l);
    return r.code;
  };
  const repo = (env.REPO ?? "").trim();
  const issue = Number(env.ISSUE ?? "");
  if (!/^[^/\s]+\/[^/\s]+$/.test(repo) || !Number.isInteger(issue) || issue <= 0) {
    return out({ status: "refused", why: `REPO ${JSON.stringify(repo)} and ISSUE ${JSON.stringify(env.ISSUE)} must be owner/name and an issue number. Nothing was read.`, wrote: [] });
  }
  let deps = inject.deps;
  if (deps === undefined) {
    try {
      const client = createGitHubClient();
      deps = liveDeps(repo, (q, v) => client.graphql(q, v));
    } catch (e) {
      return out({ status: "refused", why: `no GitHub client, so nothing was read or written: ${(e as Error).message}`, wrote: [] });
    }
  }
  let outcome: FileOutcome;
  try {
    const read = await deps.read(issue);
    if (read.labels?.pageInfo?.hasNextPage !== false) {
      // A label on page two would read as absent and be written again, and the marker would claim it (#1853).
      out({ status: "refused", why: `#${issue}'s labels run past one page, so they were not read to the end and nothing was written`, wrote: [] });
      return EXIT_REFUSED;
    }
    outcome = await placeRead(
      {
        issue,
        owner: repo.split("/")[0]!,
        pipelineAccount: readPipelineAccount(root),
        queueLabel: readQueueLabel(root),
        specPhases: readSpecPhases(root),
        ...(() => { const r = enginePrefixReading(root); return { enginePrefix: r.prefix, enginePrefixUnmeasured: r.unmeasured }; })(),
      },
      read,
      deps,
    );
  } catch (e) {
    return out({ status: "refused", why: `#${issue} was not read: ${(e as Error).message}`, wrote: [] });
  }
  const wrote = outcome.status === "ignored" ? [] : outcome.wrote;
  if (wrote.length === 0) return out(outcome);
  // The writes are made. The marker is what lets the hand-edit reading tell them
  // from a person's, so a run that cannot leave it is red and names what will be counted.
  const run = (env.RUN_ID ?? "").trim();
  const token = (env.MARKER_TOKEN ?? "").trim();
  const what = outcome.status === "placed" ? outcome.message : outcome.why;
  const unmarked = (why: string): number =>
    out({ status: "refused", why: `${what}, but ${why}, so the hand-edit reading will count ${wrote.join(" and ")} as a hand edit`, wrote });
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
