#!/usr/bin/env bun
/**
 * Take the upgrade-reach reading over a window and print it (#4157, ADR-050
 * Decision 5). The reading is `lib/upgrade-reach-reading.ts`; this fetches the
 * registry packument and each consumer's merged pull requests, prints, and
 * with `--record` writes the run proof.
 *
 * ```sh
 * bun scripts/upgrade-reach-reading.ts --since 2026-12-03 \
 *   --consumer owner/one --consumer owner/two
 * bun scripts/upgrade-reach-reading.ts --since 2026-12-03 --until 2026-12-20 \
 *   --consumer owner/name@next --limit 200 --record
 * ```
 *
 * `--consumer owner/name[@next]` names a consumer and the channel its pin
 * follows (`latest` by default: finals only; `next`: finals and candidates).
 * `--lane-login` names the account a lane opens pull requests as (default
 * `board.pipelineAccount`), `--registry` replaces the npm registry. `--until` defaults to
 * now, and the recorded command names both ends so a later reader re-takes the
 * same rows. Exits 0 on MET or SHORT (a reading, not a gate) and non-zero when
 * the reading could not be taken (UNMEASURED) or `--record` was refused.
 */

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { windowBound } from "../lib/pre-pr-evidence-reading.ts";
import { localCalendarDay } from "../lib/local-calendar-day.ts";
import { readPipelineAccountStrict } from "../lib/config-readers.ts";
import {
  REACH_CRITERION,
  REACH_SPEC,
  channelReleases,
  namedIssues,
  pinMoveInPatch,
  readUpgradeReach,
  recordReachProof,
  renderUpgradeReach,
  type Channel,
  type ConsumerInput,
  type PinMove,
  type Release,
} from "../lib/upgrade-reach-reading.ts";
import { flipCheckboxes, withProofLine } from "./sync-sc-status.ts";

/** The one exit code every refusal routes through. */
export const UNMEASURED_EXIT = 1;

const DEFAULT_LIMIT = 200;
const DEFAULT_REGISTRY = "https://registry.npmjs.org";
const FILES_PER_PR_LISTED = 100;

function refuse(message: string): never {
  process.stderr.write(`upgrade-reach-reading: UNMEASURED: ${message}\n`);
  process.exit(UNMEASURED_EXIT);
}

interface Args {
  since?: string;
  until?: string;
  consumers: { arg: string; repo: string; channel: Channel }[];
  limit: number;
  lane: string | null;
  registry: string;
  project: string;
  record: boolean;
}

function parseArgs(argv: string[]): Args {
  const a: Args = { consumers: [], limit: DEFAULT_LIMIT, lane: null, registry: DEFAULT_REGISTRY, project: process.cwd(), record: false };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i]!;
    if (k === "--record") {
      a.record = true;
      continue;
    }
    const v = argv[++i];
    if (v === undefined) refuse(`${k} needs a value`);
    if (k === "--since") {
      const t = windowBound(v);
      if (t === null) refuse(`--since "${v}" is not a date, or a date and time with a zone`);
      a.since = t;
    } else if (k === "--until") {
      const t = windowBound(v, "end");
      if (t === null) refuse(`--until "${v}" is not a date, or a date and time with a zone`);
      a.until = t;
    } else if (k === "--consumer") {
      const m = /^([\w.-]+\/[\w.-]+)(?:@(latest|next))?$/.exec(v);
      if (!m) refuse(`--consumer "${v}" is not owner/name or owner/name@next`);
      a.consumers.push({ arg: v, repo: m[1]!, channel: (m[2] as Channel | undefined) ?? "latest" });
    } else if (k === "--limit") {
      const n = Number(v);
      if (!Number.isInteger(n) || n < 1) refuse(`--limit "${v}" is not a positive integer`);
      a.limit = n;
    } else if (k === "--lane-login") a.lane = v;
    else if (k === "--registry") a.registry = v;
    else if (k === "--project") a.project = v;
    else refuse(`unknown argument ${k}`);
  }
  if (a.since === undefined) refuse("--since is required: a window is named by its ends, not by a count");
  if (a.consumers.length === 0) refuse("name at least one --consumer owner/name[@next]");
  return a;
}

function gh(args: string[]): unknown | null {
  const r = spawnSync("gh", args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  if (r.status !== 0) return null;
  try {
    return JSON.parse(r.stdout);
  } catch {
    return null;
  }
}

interface RawPr {
  number: number;
  mergedAt: string;
  body: string;
  author: { login: string } | null;
  labels: { name: string }[];
  files: { path: string }[];
  closingIssuesReferences: { number: number }[];
}

function fetchConsumer(repo: string, channel: Channel, since: string, until: string, limit: number): ConsumerInput {
  const base = { name: repo, channel, limit };
  const listed = gh([
    "pr", "list", "-R", repo, "--state", "merged", "--search", `merged:${since}..${until}`, "-L", String(limit),
    "--json", "number,mergedAt,body,author,labels,files,closingIssuesReferences",
  ]);
  if (!Array.isArray(listed)) return { ...base, moves: null, pageFilled: false };
  const prs = listed as RawPr[];
  const moves: PinMove[] = [];
  for (const pr of prs) {
    // `gh pr list` lists at most 100 files per pull request, so a full list may hide package.json: read the files API then too.
    if (pr.files.length < FILES_PER_PR_LISTED && !pr.files.some((f) => f.path === "package.json")) continue;
    const files = gh(["api", `repos/${repo}/pulls/${pr.number}/files`, "--paginate", "--slurp"]);
    if (!Array.isArray(files)) return { ...base, moves: null, pageFilled: false };
    const entry = (files.flat() as { filename: string; patch?: string }[]).find((f) => f.filename === "package.json");
    if (entry === undefined) continue;
    // A package.json with no patch (a diff too large to show) is a pin move nobody could read: UNMEASURED, never "did not move".
    if (entry.patch === undefined) return { ...base, moves: null, pageFilled: false };
    const move = pinMoveInPatch(entry.patch);
    if (move === "unreadable") return { ...base, moves: null, pageFilled: false };
    if (move === null) continue;
    moves.push({
      number: pr.number,
      mergedAt: pr.mergedAt,
      author: pr.author?.login ?? "",
      labels: pr.labels.map((l) => l.name),
      from: move.from,
      to: move.to,
      issues: namedIssues(pr.body ?? "", pr.closingIssuesReferences.map((c) => c.number)),
    });
  }
  return { ...base, moves, pageFilled: prs.length >= limit };
}

async function fetchReleases(registry: string, window: { since: string; until: string }): Promise<Release[] | null> {
  try {
    const res = await fetch(`${registry.replace(/\/+$/, "")}/rungate`, { signal: AbortSignal.timeout(15_000) });
    if (!res.ok) return null;
    return channelReleases(await res.json(), "next", window);
  } catch {
    return null;
  }
}

const args = parseArgs(process.argv.slice(2));
// The lane's login: `--lane-login`, else `board.pipelineAccount` (#5151); neither = the reading says UNMEASURED naming the key. A corrupt key is a refusal, never an unset one.
if (args.lane === null) {
  try {
    args.lane = readPipelineAccountStrict(args.project);
  } catch (e) {
    refuse((e as Error).message);
  }
}
const since = args.since!;
const until = args.until ?? new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
const releases = await fetchReleases(args.registry, { since, until });
// An unreadable registry decides the reading, so no consumer is fetched for it.
if (releases === null) refuse(`the registry at ${args.registry} could not be read`);
const reading = readUpgradeReach({
  since,
  until,
  releases,
  consumers: args.consumers.map((c) => fetchConsumer(c.repo, c.channel, since, until, args.limit)),
  laneLogin: args.lane ?? undefined,
});
process.stdout.write(renderUpgradeReach(reading));
if (reading.reading === "UNMEASURED") refuse(reading.reason ?? "the reading could not be taken");

if (args.record) {
  const specsDir = join(args.project, "specs");
  const done = recordReachProof({
    reading,
    criterion: REACH_CRITERION,
    consumerArgs: args.consumers.map((c) => c.arg),
    // Everything a re-run reads differently under: the page size, the lane login, and a registry that is not the default.
    extraArgs: [
      `--limit ${args.limit}`,
      `--lane-login ${args.lane}`,
      ...(args.registry === DEFAULT_REGISTRY ? [] : [`--registry ${args.registry}`]),
    ],
    date: localCalendarDay(),
    specText: readFileSync(join(specsDir, REACH_SPEC), "utf8"),
    writer: withProofLine,
    flip: (id, proof) => flipCheckboxes(REACH_SPEC, [id], specsDir, false, new Map([[id, proof]])),
  });
  if ("refusal" in done) refuse(`not recorded: ${done.refusal}`);
  process.stdout.write(`recorded ${REACH_CRITERION}: proved-by: ${done.proof}\n`);
}
