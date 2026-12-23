/**
 * The `needs: run` reading for the upgrade-reach criterion (#4157, ADR-050
 * Decision 5): did each of the next two rungate releases reach a consumer's
 * pin through `rungate upgrade`, with 0 bump issues filed by hand?
 *
 * Pure. `scripts/upgrade-reach-reading.ts` fetches the registry packument and
 * each consumer's merged pull requests and hands them here; this classifies
 * each release and consumer into one row and decides the verdict. Nothing here
 * reads the network, the clock or a spec file, so a test plants every input.
 *
 * ## The values a row can take
 *
 * - UPGRADE: the pull request that moved the pin to the release carries the
 *   `rungate-upgrade` label and was opened by the lane login (ADR-050 Decision 1).
 * - RENOVATE: opened by renovate[bot]. Reported apart; it is not "through
 *   `rungate upgrade`".
 * - HAND: any other pin move.
 * - SKIPPED: the pin passed over this version. The criterion is about each of
 *   the next two releases, so a release the pin skipped did not come through
 *   `rungate upgrade` (decided by default on #4157).
 * - NOT_REACHED: the pin is still below this version at the window's end.
 *
 * ## The verdict
 *
 * MET when the first two releases of a consumer's channel in the window
 * are UPGRADE on every consumer and the hand-filed issue count is 0; SHORT,
 * naming each failing row, otherwise; UNMEASURED, never MET, when fewer than
 * two releases fall in the window, the registry or a consumer's pull requests
 * could not be read, or a page filled its limit.
 */

import { runProofWriteRefusal } from "./pre-pr-evidence-reading.ts";

/** The label `rungate upgrade` puts on its pull request (lib/rungate-upgrade.ts UPGRADE_LABEL). */
export const UPGRADE_LABEL_NAME = "rungate-upgrade";

/** The criterion this reading is the run proof for, and the spec that holds it. */
export const REACH_CRITERION = "SC-2859";
export const REACH_SPEC = "SPEC-TO-BOARD-PIPELINE-SPEC.md";

/** Releases a window must hold before it can read MET or SHORT. */
export const RELEASES_OWED = 2;

export type Channel = "latest" | "next";
export type RowValue = "UPGRADE" | "RENOVATE" | "HAND" | "SKIPPED" | "NOT_REACHED";

export interface Release {
  readonly version: string;
  readonly publishedAt: string;
}

/** One merged pull request whose `package.json` diff moved the rungate pin. */
export interface PinMove {
  readonly number: number;
  readonly mergedAt: string;
  readonly author: string;
  readonly labels: readonly string[];
  readonly from: string | null;
  readonly to: string;
  /** Issue numbers the pull request closes or names. */
  readonly issues: readonly number[];
}

export interface ConsumerInput {
  readonly name: string;
  readonly channel: Channel;
  /** Null when the consumer's pull requests could not be read. */
  readonly moves: readonly PinMove[] | null;
  /** True when a page the fetch asked for came back full, so the rest was not read. */
  readonly pageFilled: boolean;
  readonly limit: number;
}

export interface ReachInput {
  readonly since: string;
  readonly until: string;
  /** Null when the registry could not be read. */
  readonly releases: readonly Release[] | null;
  readonly consumers: readonly ConsumerInput[];
  readonly laneLogin?: string;
}

export interface ReachRow {
  readonly consumer: string;
  readonly version: string;
  readonly value: RowValue;
  readonly pr: number | null;
  /** True for the first two releases of the consumer's channel in the window (the next two after it opens): the ones the verdict reads. */
  readonly owed: boolean;
}

export interface ReachReading {
  readonly reading: "MET" | "SHORT" | "UNMEASURED";
  readonly reason?: string;
  readonly since: string;
  readonly until: string;
  readonly consumers: readonly string[];
  readonly rows: readonly ReachRow[];
  /** Hand-filed bump issues, per consumer: the issues a HAND pin-moving pull request closes or names. */
  readonly issues: ReadonlyMap<string, readonly number[]>;
  readonly failing: readonly string[];
}

// ---------------------------------------------------------------- versions

interface Parsed {
  readonly core: readonly [number, number, number];
  readonly pre: readonly string[];
}

function parseVersion(v: string): Parsed | null {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+.*)?$/.exec(v.trim());
  if (!m) return null;
  return { core: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4] === undefined ? [] : m[4].split(".") };
}

/** Semver order; null when either side is not a version, so a caller cannot read an order out of garbage. */
export function compareVersions(a: string, b: string): number | null {
  const x = parseVersion(a);
  const y = parseVersion(b);
  if (x === null || y === null) return null;
  for (let i = 0; i < 3; i++) if (x.core[i] !== y.core[i]) return x.core[i]! < y.core[i]! ? -1 : 1;
  if (x.pre.length === 0 || y.pre.length === 0) return x.pre.length === y.pre.length ? 0 : x.pre.length === 0 ? 1 : -1;
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const p = x.pre[i];
    const q = y.pre[i];
    if (p === undefined) return -1;
    if (q === undefined) return 1;
    if (p === q) continue;
    const pn = /^\d+$/.test(p);
    const qn = /^\d+$/.test(q);
    if (pn && qn) return Number(p) < Number(q) ? -1 : 1;
    if (pn !== qn) return pn ? -1 : 1;
    return p < q ? -1 : 1;
  }
  return 0;
}

/** The pin a range spells: `^0.8.61`, `~0.8.61` and `0.8.61` all read 0.8.61. */
export function pinVersion(spec: string): string | null {
  const bare = spec.trim().replace(/^[\^~=v]+/, "");
  return parseVersion(bare) === null ? null : bare;
}

// ---------------------------------------------------------------- inputs

/** Releases a channel carries inside the window, oldest first, from a registry packument. */
export function channelReleases(
  packument: unknown,
  channel: Channel,
  window: { readonly since: string; readonly until: string },
): Release[] | null {
  if (typeof packument !== "object" || packument === null) return null;
  const p = packument as { time?: unknown; versions?: unknown };
  if (typeof p.time !== "object" || p.time === null || typeof p.versions !== "object" || p.versions === null) return null;
  const since = Date.parse(window.since);
  const until = Date.parse(window.until);
  const out: Release[] = [];
  for (const [version, at] of Object.entries(p.time as Record<string, unknown>)) {
    if (version === "created" || version === "modified") continue;
    if (!(version in (p.versions as Record<string, unknown>))) continue;
    const parsed = parseVersion(version);
    if (parsed === null || typeof at !== "string") continue;
    if (channel === "latest" && parsed.pre.length > 0) continue;
    const t = Date.parse(at);
    if (Number.isNaN(t) || t < since || t > until) continue;
    out.push({ version, publishedAt: at });
  }
  return out.sort((a, b) => Date.parse(a.publishedAt) - Date.parse(b.publishedAt));
}

/** The from and to of a `"rungate": "<range>"` line pair in one `package.json` patch; null when the pin did not move; "unreadable" when the new pin is not a plain version. */
export function pinMoveInPatch(patch: string, pkg = "rungate"): { from: string | null; to: string } | null | "unreadable" {
  const line = new RegExp(`^([+-])\\s*"${pkg}"\\s*:\\s*"([^"]+)"`);
  let from: string | null = null;
  let to: string | null = null;
  let toUnreadable = false;
  for (const l of patch.split("\n")) {
    const m = line.exec(l);
    if (!m) continue;
    const v = pinVersion(m[2]!);
    if (m[1] === "-") from = v;
    else if (v === null) toUnreadable = true;
    else to = v;
  }
  // A new pin that is not a plain version (a tag, a range, a path) is a move nobody could read: never "did not move".
  if (toUnreadable) return "unreadable";
  return to === null || to === from ? null : { from, to };
}

/** Issue numbers a pull request closes (from GitHub's own reading) or names in its body. */
export function namedIssues(body: string, closing: readonly number[]): number[] {
  const set = new Set<number>(closing);
  for (const m of body.matchAll(/(?<![\w/#])#(\d+)\b/g)) set.add(Number(m[1]));
  return [...set].sort((a, b) => a - b);
}

// ---------------------------------------------------------------- reading

function classify(move: PinMove, lane: string): RowValue {
  if (move.author === "renovate[bot]" || move.author === "app/renovate") return "RENOVATE";
  if (move.labels.includes(UPGRADE_LABEL_NAME) && move.author === lane) return "UPGRADE";
  return "HAND";
}

function unmeasured(input: ReachInput, reason: string, rows: readonly ReachRow[] = []): ReachReading {
  return {
    reading: "UNMEASURED",
    reason,
    since: input.since,
    until: input.until,
    consumers: input.consumers.map((c) => c.name),
    rows,
    issues: new Map(),
    failing: [],
  };
}

export function readUpgradeReach(input: ReachInput): ReachReading {
  const lane = input.laneLogin?.trim() ?? "";
  // The login a lane opens its pull requests as is `board.pipelineAccount` (or `--lane-login`); none is built in (#5151).
  if (lane === "") return unmeasured(input, "board.pipelineAccount is not set and no --lane-login was given, so no account is known to be the lane's");
  if (input.releases === null) return unmeasured(input, "the registry could not be read");
  if (input.consumers.length === 0) return unmeasured(input, "no consumer was named");
  const garbled = input.releases.find((r) => parseVersion(r.version) === null || Number.isNaN(Date.parse(r.publishedAt)));
  if (garbled !== undefined) return unmeasured(input, `the registry's release "${garbled.version}" is not a version with a publish time`);
  for (const c of input.consumers) {
    if (c.moves === null) return unmeasured(input, `${c.name}'s pull requests could not be read`);
    if (c.pageFilled) {
      return unmeasured(input, `${c.name}'s page filled its limit of ${c.limit}, so the window may hold more pull requests than were read`);
    }
  }
  const rows: ReachRow[] = [];
  const issues = new Map<string, number[]>();
  for (const c of input.consumers) {
    // Oldest first, so a lookup that takes the first match reads the earliest pull request, never an arbitrary one.
    const moves = [...c.moves!].sort((a, b) => Date.parse(a.mergedAt) - Date.parse(b.mergedAt));
    const releases = input.releases.filter((r) => c.channel === "next" || parseVersion(r.version)!.pre.length === 0);
    if (releases.length < RELEASES_OWED) {
      return unmeasured(
        input,
        `${releases.length} ${c.channel} release(s) fall in the window for ${c.name}, and the criterion owes ${RELEASES_OWED}`,
      );
    }
    const named = new Set<number>();
    // Only a hand move counts: an UPGRADE or RENOVATE pull request quoting an issue number is not a bump filed by hand.
    for (const m of moves) if (classify(m, lane) === "HAND") for (const n of m.issues) named.add(n);
    issues.set(c.name, [...named].sort((a, b) => a - b));
    releases.forEach((r, i) => {
      const owed = i < RELEASES_OWED; // the NEXT two releases after the window opens, not the latest two
      const hit = moves.find((m) => compareVersions(m.to, r.version) === 0);
      if (hit !== undefined) {
        rows.push({ consumer: c.name, version: r.version, value: classify(hit, lane), pr: hit.number, owed });
        return;
      }
      const passed = moves.find((m) => (compareVersions(m.to, r.version) ?? -1) > 0);
      rows.push({
        consumer: c.name,
        version: r.version,
        value: passed === undefined ? "NOT_REACHED" : "SKIPPED",
        pr: passed?.number ?? null,
        owed,
      });
    });
  }
  const failing: string[] = [];
  for (const r of rows) {
    if (r.owed && r.value !== "UPGRADE") failing.push(`${r.consumer} ${r.version}: ${r.value}${r.pr === null ? "" : ` (#${r.pr})`}`);
  }
  for (const [name, list] of issues) {
    if (list.length > 0) failing.push(`${name}: ${list.length} bump issue(s) named by a hand-filed pin-moving pull request (${list.map((n) => `#${n}`).join(", ")})`);
  }
  return {
    reading: failing.length === 0 ? "MET" : "SHORT",
    since: input.since,
    until: input.until,
    consumers: input.consumers.map((c) => c.name),
    rows,
    issues,
    failing,
  };
}

export function renderUpgradeReach(r: ReachReading): string {
  const out = [`UPGRADE REACH ${r.reading}: ${r.since} .. ${r.until}`];
  if (r.reason !== undefined) out.push(`  ${r.reason}`);
  for (const row of r.rows) {
    out.push(`  ${row.consumer}  ${row.version}  ${row.value}${row.pr === null ? "" : `  #${row.pr}`}${row.owed ? "" : "  (not read by the verdict)"}`);
  }
  for (const [name, list] of r.issues) out.push(`  ${name} hand-filed bump issues: ${list.length === 0 ? "none" : list.map((n) => `#${n}`).join(", ")}`);
  for (const f of r.failing) out.push(`  FAILS: ${f}`);
  return `${out.join("\n")}\n`;
}

// ---------------------------------------------------------------- record

/** The `proved-by:` value: `run <date> <command>`, naming both window ends and every consumer. */
export function reachProofText(
  r: ReachReading,
  date: string,
  consumerArgs: readonly string[],
  /** Flags that change what a re-run reads (`--limit`, `--lane-login`, a non-default `--registry`), already spelled. */
  extraArgs: readonly string[] = [],
): string {
  return (
    `run ${date} bun scripts/upgrade-reach-reading.ts --since ${r.since} --until ${r.until} ` +
    [...consumerArgs.map((c) => `--consumer ${c}`), ...extraArgs].join(" ")
  );
}

export type ReachRecording = { readonly proof: string } | { readonly refusal: string };

/**
 * The whole --record step. Writes only on MET; every refusal comes back as
 * `{ refusal }` before anything is written. The spec writers are
 * sync-sc-status's, passed in so lib/ imports nothing from scripts/.
 */
export function recordReachProof(input: {
  readonly reading: ReachReading;
  readonly criterion: string;
  readonly consumerArgs: readonly string[];
  readonly extraArgs?: readonly string[];
  readonly date: string;
  readonly specText: string;
  readonly writer: (content: string, id: string, proof: string) => { wrote: boolean };
  readonly flip: (id: string, proof: string) => number;
}): ReachRecording {
  const { reading } = input;
  if (reading.reading !== "MET") {
    return { refusal: `the reading is ${reading.reading}${reading.reason ? `: ${reading.reason}` : ""}; only MET is recorded` };
  }
  const proof = reachProofText(reading, input.date, input.consumerArgs, input.extraArgs);
  const unwritable = runProofWriteRefusal(input.specText, input.criterion, proof, input.writer);
  if (unwritable !== null) return { refusal: unwritable };
  if (input.flip(input.criterion, proof) === 0) return { refusal: `${input.criterion} is not an unticked criterion` };
  return { proof };
}
