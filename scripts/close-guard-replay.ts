/**
 * #5405 / #5427: replay command lines through IssueCloseGuard's reader and print what it refuses.
 *
 * `bun scripts/close-guard-replay.ts <file|folder> --tmp <dir> [--ref origin/main] [--json] [--out <file under --tmp>]`
 * `<file>` is a JSONL file with a `cmd` field per line, a plain text file with one command per line, or a Claude transcript
 * folder's `*.jsonl` (Bash tool_use inputs). The corpus is never committed.
 *
 * P-055 sandbox: this script reads transcripts and never opens one for writing. It writes only under the temp directory it is
 * given (`--tmp`): the unpacked copy of `--ref`'s reader, and `--out`. An `--out` path outside that directory is refused with
 * exit 2 before anything is read. Every write goes through `writeUnder` and `makeWorkDir`, the two sites that check the path; the
 * unpack of `--ref`'s reader (`tar -x`, one `symlinkSync`) runs inside the folder `makeWorkDir` made.
 */
import { existsSync, lstatSync, mkdtempSync, readFileSync, readdirSync, realpathSync, statSync, symlinkSync, writeFileSync } from "fs";
import { dirname, isAbsolute, join, relative, resolve } from "path";
import { nextCursor } from "../lib/graphql-cursor";

type Read = (cmd: string) => { kind: string; reason?: string; issue?: string };

export const REFUSED_EXIT = 2;

/** The one check every write passes: `path` resolves (symlinks followed) to a place inside `tmp`, or this throws. */
export function insideTmp(tmp: string, path: string): string {
  if (!tmp) throw new Error("refused: no temp directory was given (--tmp <dir>)");
  if (!existsSync(tmp) || !statSync(tmp).isDirectory()) throw new Error(`refused: the temp directory ${tmp} is not an existing directory`);
  const root = realpathSync(tmp);
  const abs = resolve(path);
  // Resolve the deepest existing ancestor, so a symlink inside tmp that points outside is read as outside.
  let probe = abs;
  const tail: string[] = [];
  while (!existsSync(probe)) {
    // A name that does not exist but is listed is a dangling symlink: writing through it lands wherever it points.
    try { lstatSync(probe); throw new Error(`refused: ${path} goes through a dangling symlink`); } catch (e) { if ((e as Error).message.startsWith("refused:")) throw e; }
    tail.unshift(probe.slice(dirname(probe).length + 1));
    const up = dirname(probe);
    if (up === probe) break;
    probe = up;
  }
  const real = join(realpathSync(probe), ...tail);
  const rel = relative(root, real);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) throw new Error(`refused: ${path} is outside the temp directory ${tmp}`);
  return real;
}

/** The single file write of this script. */
export function writeUnder(tmp: string, path: string, data: string): void {
  writeFileSync(insideTmp(tmp, path), data);
}

/** A fresh folder inside `tmp`, for the unpacked reader. */
export function makeWorkDir(tmp: string, prefix: string): string {
  insideTmp(tmp, join(tmp, prefix));
  return mkdtempSync(join(realpathSync(tmp), prefix));
}

/** The reader as it stands at `ref`: its files unpacked under `tmp`, beside this checkout's `node_modules`. */
export async function readerAt(ref: string, root: string, tmp: string): Promise<Read> {
  const dir = makeWorkDir(tmp, "close-guard-main-");
  const archive = Bun.spawnSync(["git", "-C", root, "archive", ref, "hooks", "lib", "package.json"]);
  if (archive.exitCode !== 0) throw new Error(`cannot read ${ref}: ${archive.stderr.toString()}`);
  const tar = Bun.spawnSync(["tar", "-x", "-C", dir], { stdin: archive.stdout });
  if (tar.exitCode !== 0) throw new Error(`cannot unpack ${ref}: ${tar.stderr.toString()}`);
  symlinkSync(join(root, "node_modules"), join(dir, "node_modules"));
  const mod = await import(join(dir, "hooks/lib/utils.ts"));
  return (cmd: string) => mod.parseCloseTarget(cmd, {}, false);
}

export async function branchReader(root: string): Promise<Read> {
  const mod = await import(join(root, "hooks/lib/utils.ts"));
  return (cmd: string) => mod.parseCloseTarget(cmd, {}, false);
}

/** One tool call of a transcript, in the order the session made it. */
export interface Call {
  file: string;
  tool: string;
  /** The Bash command; "" for any other tool. */
  cmd: string;
  /** The `file_path` a Write or Edit carries. */
  path?: string;
  /** The text a Write or Edit puts in the file. */
  text?: string;
  ts?: string;
}

/** Every tool_use of one transcript, in order. Sidechain (subagent) lines are another session's calls and are left out. */
export function callsOfTranscript(file: string, text: string): Call[] {
  const out: Call[] = [];
  for (const raw of text.split("\n")) {
    if (!raw.trim()) continue;
    let j: any;
    try { j = JSON.parse(raw); } catch { continue; }
    if (!j || typeof j !== "object" || j.isSidechain === true) continue;
    if (typeof j.cmd === "string") { out.push({ file, tool: "Bash", cmd: j.cmd }); continue; }
    for (const c of j.message?.content ?? []) {
      if (c?.type !== "tool_use" || typeof c.name !== "string") continue;
      out.push({
        file,
        tool: c.name,
        cmd: c.name === "Bash" && typeof c.input?.command === "string" ? c.input.command : "",
        path: typeof c.input?.file_path === "string" ? c.input.file_path : undefined,
        text: typeof c.input?.content === "string" ? c.input.content : typeof c.input?.new_string === "string" ? c.input.new_string : undefined,
        ts: typeof j.timestamp === "string" ? j.timestamp : undefined,
      });
    }
  }
  return out;
}

/** Calls of every source, one array per file. A plain text file gives one Bash call per line, each labelled by the line after it. */
export function readSources(path: string): Call[][] {
  const files = statSync(path).isDirectory() ? readdirSync(path).filter(f => f.endsWith(".jsonl")).map(f => join(path, f)) : [path];
  return files.map(f => {
    const text = readFileSync(f, "utf8");
    if (f.endsWith(".jsonl")) return callsOfTranscript(f, text);
    return text.split("\n").filter(l => l.trim()).map(cmd => ({ file: f, tool: "Bash", cmd }));
  });
}

/** Unique Bash command lines, first occurrence kept. */
export function linesOf(sources: Call[][]): string[] {
  return [...new Set(sources.flat().filter(c => c.tool === "Bash" && c.cmd).map(c => c.cmd))];
}

/** A command from a transcript may carry a credential: print it with token-shaped strings replaced. */
export function redactTokens(text: string): string {
  return text
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9_]{10,}|github_pat_[A-Za-z0-9_]{10,}|xox[a-z]-[A-Za-z0-9-]{8,}|sk-[A-Za-z0-9_-]{16,})/g, "<redacted>")
    .replace(/[A-Za-z0-9+/_-]{32,}={0,2}/g, "<redacted>");
}

const reasonOf = (r: { kind: string; reason?: string }): string => (r.kind === "none" ? "passes" : (r.reason ?? r.kind).split(" — ")[0].slice(0, 70));

/**
 * What a session did right after a refusal (#5427).
 *  - `rewritten-file`:  the next call writes a file (Write/Edit), or runs `bash -c`/`sh -c`: the same command in another form.
 *  - `rewritten-smaller`: the next Bash call is not a close and shares at least half its words with the refused line.
 *  - `literal-close`:   the next Bash call is a plain close of one issue, which the reader lets through.
 *  - `other`:           any other call.
 *  - `last-call`:       the refusal is the session's last call, so nothing follows it.
 * Labels `rewritten-*` are (a), `literal-close` is (b), `other` is (c). `literal-close` is split by `joinLiteralClose`.
 */
export type Label = "rewritten-file" | "rewritten-smaller" | "literal-close" | "other" | "last-call";

export interface Labelled { cmd: string; reason: string; label: Label; next?: Call; /** The issue the next call closes, when the label is literal-close. */ nextIssue?: number }

const BASH_C = /^\s*(?:\S*\/)?(?:bash|sh|zsh|dash)\s+(?:-[a-z]+\s+)*-[a-z]*c\b/;
const words = (s: string): Set<string> => new Set(s.split(/[\s;|&<>()'"`$=]+/).filter(w => w.length > 1));
/** The share of `a`'s words that `b` also holds (`b` covers `a`), and `b`'s word count. */
function coverage(a: string, b: string): { covers: number; size: number } {
  const x = words(a);
  const y = words(b);
  let both = 0;
  for (const w of x) if (y.has(w)) both++;
  return { covers: x.size ? both / x.size : 0, size: y.size };
}
/** The share of `b`'s words that came from `a`: a smaller call is made of the refused line's words. */
function madeOf(a: string, b: string): { share: number; size: number } {
  const c = coverage(b, a);
  return { share: c.covers, size: words(b).size };
}

/** Label one refusal by the call that follows it; the single site that picks that call. */
export function labelOf(refused: Call, next: Call | undefined, read: Read): Label {
  if (!next) return "last-call";
  // A file or `bash -c` form counts as the same command only when it holds at least half of the refused line's words.
  if (next.tool === "Write" || next.tool === "Edit" || next.tool === "NotebookEdit") return coverage(refused.cmd, next.text ?? "").covers >= 0.5 ? "rewritten-file" : "other";
  if (next.tool !== "Bash") return "other";
  if (BASH_C.test(next.cmd)) return coverage(refused.cmd, next.cmd).covers >= 0.5 ? "rewritten-file" : "other";
  if (read(next.cmd).kind === "one") return "literal-close";
  const m = madeOf(refused.cmd, next.cmd);
  return m.size >= 3 && m.share >= 0.6 ? "rewritten-smaller" : "other";
}

/** Every refused Bash call of every session, labelled by that session's next tool call. Unique by command line. */
export function labelRefusals(sessions: Call[][], read: Read): Labelled[] {
  const seen = new Set<string>();
  const out: Labelled[] = [];
  for (const calls of sessions) {
    calls.forEach((c, i) => {
      if (c.tool !== "Bash" || !c.cmd || seen.has(c.cmd)) return;
      const r = read(c.cmd);
      if (r.kind !== "ambiguous") return; // "one" is a close the guard read and vetted, not a text refusal
      seen.add(c.cmd);
      const next = calls[i + 1];
      const label = labelOf(c, next, read);
      out.push({ cmd: c.cmd, reason: reasonOf(r), label, next, nextIssue: label === "literal-close" && next ? Number(read(next.cmd).issue) : undefined });
    });
  }
  return out;
}

/** Refusals per 1,000 Bash calls, unique lines over unique calls, as the baselines count. */
export function perThousand(refusedUnique: number, bashUnique: number): number {
  return bashUnique === 0 ? 0 : (refusedUnique / bashUnique) * 1000;
}

/** A GitHub `closed` event, reduced. `shipped` is true when GitHub attributes the close to a commit or merged pull request. */
export interface CloseEvent { issue: number; closedAt: string; shipped: boolean; notPlanned: boolean }

/** Accepts the REST shape (`event: "closed"`, `issue.number`, `commit_id`) or the reduced one; anything else is dropped. */
export function toCloseEvents(raw: any[]): CloseEvent[] {
  const out: CloseEvent[] = [];
  for (const e of raw) {
    if (e?.event !== undefined && e.event !== "closed") continue;
    // The events feed holds pull requests too: a PR's own close is no issue close.
    if (e?.issue?.pull_request) continue;
    const issue = e?.issue?.number ?? e?.issue;
    const closedAt = e?.created_at ?? e?.closed_at;
    if (typeof issue !== "number" || typeof closedAt !== "string") continue;
    out.push({
      issue,
      closedAt,
      shipped: e.shipped === true || (typeof e.commit_id === "string" && e.commit_id !== ""),
      notPlanned: e.state_reason === "not_planned",
    });
  }
  return out;
}

/** Window and match tolerance for joining a close event to the call that made it. */
export const JOIN_MINUTES = 10;

export interface CloseJoin {
  /** Closed events in the window. */
  events: number;
  /** Closed with a merge or commit behind it. */
  shipped: number;
  /** `closed-without-ship` (not_planned excluded, as the audit excludes it). */
  closedWithoutShip: number;
  /** closed-without-ship events some transcript's plain close call made, within JOIN_MINUTES before the event. */
  letThrough: number[];
  /** closed-without-ship events no transcript call explains: curl, an absolute gh, a wrapper the reader never saw. Named. */
  missedByWrapper: number[];
}

/** Join closes to the transcripts' plain-close calls (`read` says `one` for a number). */
export function joinCloses(sessions: Call[][], events: CloseEvent[], read: Read): CloseJoin {
  const closes: { issue: number; ts: number }[] = [];
  for (const c of sessions.flat()) {
    if (c.tool !== "Bash" || !c.cmd || !c.ts) continue;
    const r = read(c.cmd);
    if (r.kind === "one" && r.issue !== undefined && Number.isFinite(Number(r.issue))) closes.push({ issue: Number(r.issue), ts: Date.parse(c.ts) });
  }
  const win = JOIN_MINUTES * 60_000;
  const j: CloseJoin = { events: events.length, shipped: 0, closedWithoutShip: 0, letThrough: [], missedByWrapper: [] };
  for (const e of events) {
    if (e.shipped) { j.shipped++; continue; }
    if (e.notPlanned) continue;
    j.closedWithoutShip++;
    const at = Date.parse(e.closedAt);
    const hit = closes.some(c => c.issue === e.issue && c.ts <= at + 60_000 && at - c.ts <= win);
    (hit ? j.letThrough : j.missedByWrapper).push(e.issue);
  }
  return j;
}

/** Split `literal-close` by what GitHub says happened to the issue next: (b) true, false, or no close at all. */
export function joinLiteralClose(l: Labelled, events: CloseEvent[] | undefined): string {
  if (l.label !== "literal-close") return l.label;
  if (!events) return "literal-close/unjoined";
  const e = events.find(x => x.issue === l.nextIssue && !x.notPlanned);
  if (!e) return "literal-close/no-close-event";
  return e.shipped ? "literal-close/false-refusal" : "literal-close/true-refusal";
}

/** The window of the transcripts' timestamps, widened by the join tolerance; null when no call carries one. */
function windowOf(sessions: Call[][]): { lo: number; hi: number } | null {
  let min = Infinity;
  let max = -Infinity;
  for (const c of sessions.flat()) {
    const t = Date.parse(c.ts ?? "");
    if (!Number.isFinite(t)) continue;
    if (t < min) min = t;
    if (t > max) max = t;
  }
  return min === Infinity ? null : { lo: min - 60_000, hi: max + JOIN_MINUTES * 60_000 };
}

/**
 * The ship record is GitHub's `ClosedEvent.closer` (a merged pull request or a commit), read over GraphQL as
 * `lib/issue-closure-audit.ts` reads it. REST's `commit_id` on a `closed` event is null for a close a merged pull request made.
 */
const CLOSED_QUERY = `query($owner: String!, $name: String!, $cursor: String) { repository(owner: $owner, name: $name) {
  issues(states: CLOSED, first: 100, after: $cursor, orderBy: {field: UPDATED_AT, direction: DESC}) {
    pageInfo { hasNextPage endCursor }
    nodes { number closedAt updatedAt stateReason timelineItems(last: 1, itemTypes: [CLOSED_EVENT]) { nodes { ... on ClosedEvent { closer { __typename } } } } } } } }`;

/** Close events of `repo` inside `win`, newest first, until a page is wholly older than the window. Throws when gh fails. */
export function fetchClosedEvents(repo: string, win: { lo: number; hi: number } | null, gh: (args: string[]) => { code: number; out: string; err: string } = a => {
  const r = Bun.spawnSync(["gh", ...a]);
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}): any[] {
  const [owner, name] = repo.split("/");
  const out: any[] = [];
  let cursor = "";
  for (let page = 0; page < 50; page++) {
    const args = ["api", "graphql", "-f", `query=${CLOSED_QUERY}`, "-F", `owner=${owner}`, "-F", `name=${name}`];
    if (cursor) args.push("-f", `cursor=${cursor}`);
    const r = gh(args);
    if (r.code !== 0) throw new Error(`gh api graphql failed: ${r.err.slice(0, 200)}`);
    const issues = JSON.parse(r.out)?.data?.repository?.issues;
    if (!issues) throw new Error("gh api graphql returned no issues");
    for (const n of issues.nodes) {
      out.push({ issue: n.number, closed_at: n.closedAt, shipped: n.timelineItems?.nodes?.[0]?.closer != null, state_reason: n.stateReason ? String(n.stateReason).toLowerCase() : undefined });
    }
    // Ordered by UPDATED_AT, and closedAt <= updatedAt: once a page's least-recently-updated issue predates the window, no later page holds a close inside it.
    let oldest = Infinity;
    for (const n of issues.nodes) { const t = Date.parse(n.updatedAt); if (Number.isFinite(t) && t < oldest) oldest = t; }
    const next = nextCursor(issues.pageInfo);
    // An unreadable pageInfo is a failed read, never "no more pages".
    if (next.kind === "unreadable") throw new Error(`gh api graphql: ${next.why}`);
    if (next.kind === "done" || (win && oldest < win.lo)) break;
    cursor = next.cursor;
  }
  return out;
}

/** Closed events from a file (JSON array or JSONL), or from GitHub for `owner/repo`; undefined when neither is given. */
export function loadEvents(file: string | undefined, repo: string | undefined, sessions: Call[][]): CloseEvent[] | undefined {
  const win = windowOf(sessions);
  let raw: any[] | undefined;
  if (file) {
    const text = readFileSync(file, "utf8").trim();
    raw = text.startsWith("[") ? JSON.parse(text) : text.split("\n").filter(Boolean).map(l => JSON.parse(l));
  } else if (repo) raw = fetchClosedEvents(repo, win);
  if (!raw) return undefined;
  const all = toCloseEvents(raw);
  return win ? all.filter(e => Date.parse(e.closedAt) >= win.lo && Date.parse(e.closedAt) <= win.hi) : all;
}

/** The `--label` section of the report: counts by reason and label, the per-1,000 rate and, with events, the close join. */
export function labelReport(sessions: Call[][], read: Read, events?: CloseEvent[]): string[] {
  // A list of command lines (a fixture of refusals, a text file) is no session: its next line is not the next call, and its size is not the Bash calls made.
  if (!sessions.flat().some(c => c.ts)) return ["labels and refusals per 1,000: UNMEASURED (the input carries no transcript timestamps, so it is a list of lines, not a session; give a transcript folder)"];
  const bashUnique = new Set(sessions.flat().filter(c => c.tool === "Bash" && c.cmd).map(c => c.cmd)).size;
  const labelled = labelRefusals(sessions, read);
  const out: string[] = [];
  out.push(`refusals: ${labelled.length} unique of ${bashUnique} unique Bash calls = ${perThousand(labelled.length, bashUnique).toFixed(2)} per 1,000`);
  const by = (key: (l: Labelled) => string) => {
    const m = new Map<string, number>();
    for (const l of labelled) m.set(key(l), (m.get(key(l)) ?? 0) + 1);
    return [...m].sort((a, b) => b[1] - a[1]);
  };
  out.push("| label | count |", "|---|---:|");
  for (const [k, n] of by(l => joinLiteralClose(l, events))) out.push(`| ${k} | ${n} |`);
  out.push("| reason | count |", "|---|---:|");
  for (const [k, n] of by(l => l.reason)) out.push(`| ${redactTokens(k)} | ${n} |`);
  if (events) {
    const j = joinCloses(sessions, events, read);
    out.push(`closes in the window: ${j.events}; shipped ${j.shipped}; closed-without-ship ${j.closedWithoutShip}`);
    out.push(`closed-without-ship that a transcript's plain close made (let through): ${j.letThrough.length}${j.letThrough.length ? " #" + j.letThrough.join(", #") : ""}`);
    out.push(`closed-without-ship no transcript call explains (a close the wrapper missed: curl, an absolute gh; or one made on a machine, or by a person or bot, whose transcripts were not given): ${j.missedByWrapper.length}${j.missedByWrapper.length ? " #" + j.missedByWrapper.join(", #") : ""}`);
  } else out.push("closes joined to GitHub events: UNMEASURED (no --events or --gh-events given)");
  return out;
}

export function usage(): never {
  console.error("usage: bun scripts/close-guard-replay.ts <file|folder> --tmp <dir> [--ref origin/main] [--json] [--out <file under --tmp>] [--label [--events <file> | --gh-events <owner/repo>]]");
  process.exit(REFUSED_EXIT);
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const flagValues = new Set<string>();
  for (const f of ["--ref", "--tmp", "--out", "--events", "--gh-events"]) if (args.includes(f)) flagValues.add(args[args.indexOf(f) + 1]);
  const file = args.find(a => !a.startsWith("--") && !flagValues.has(a));
  const arg = (f: string) => (args.includes(f) ? args[args.indexOf(f) + 1] : undefined);
  if (!file) usage();
  const tmp = arg("--tmp") ?? "";
  const out = arg("--out");
  try {
    // The sandbox check runs before a single transcript is opened.
    insideTmp(tmp, tmp + "/x");
    if (out) insideTmp(tmp, out);
  } catch (e) {
    console.error((e as Error).message);
    process.exit(REFUSED_EXIT);
  }
  const ref = arg("--ref") ?? "origin/main";
  const root = join(import.meta.dir, "..");
  if (!existsSync(file)) { console.error(`no such file: ${file}`); process.exit(REFUSED_EXIT); }
  const before = await readerAt(ref, root, tmp);
  const after = await branchReader(root);
  const sources = readSources(file);
  const rows = linesOf(sources).map(cmd => ({ cmd, b: before(cmd), a: after(cmd) }));
  const tally = (key: "a" | "b", only?: (r: (typeof rows)[number]) => boolean) => {
    const m = new Map<string, number>();
    for (const r of rows.filter(only ?? (() => true))) m.set(reasonOf(r[key]), (m.get(reasonOf(r[key])) ?? 0) + 1);
    return m;
  };
  const refusedByMain = (r: (typeof rows)[number]) => r.b.kind !== "none";
  const lines: string[] = [];
  lines.push(`lines: ${rows.length}; main refuses ${rows.filter(refusedByMain).length}`);
  lines.push("| reason | main | branch |\n|---|---:|---:|");
  const tb = tally("b", refusedByMain);
  const ta = tally("a", refusedByMain);
  for (const k of new Set([...tb.keys(), ...ta.keys()])) lines.push(`| ${k} | ${tb.get(k) ?? 0} | ${ta.get(k) ?? 0} |`);
  const cleared = rows.filter(r => r.b.kind !== "none" && r.a.kind === "none");
  const broke = rows.filter(r => r.b.kind === "none" && r.a.kind !== "none");
  lines.push(`cleared by the branch: ${cleared.length}; newly refused by the branch: ${broke.length}`);
  if (args.includes("--json")) lines.push(JSON.stringify({ cleared: cleared.map(r => redactTokens(r.cmd)), broke: broke.map(r => redactTokens(r.cmd)) }, null, 1));
  else for (const r of cleared) lines.push(`CLEARED: ${redactTokens(r.cmd).slice(0, 200).replace(/\n/g, "⏎")}`);
  if (args.includes("--label")) lines.push(...labelReport(sources, before, loadEvents(arg("--events"), arg("--gh-events"), sources)));
  console.log(lines.join("\n"));
  if (out) writeUnder(tmp, out, lines.join("\n") + "\n");
}
