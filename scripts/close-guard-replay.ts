/**
 * #5405 / #5427: replay command lines through IssueCloseGuard's reader and print what it refuses.
 *
 * `bun scripts/close-guard-replay.ts <file|folder> --tmp <dir> [--ref origin/main] [--json] [--out <file under --tmp>]`
 * `<file>` is a JSONL file with a `cmd` field per line, a plain text file with one command per line, or a Claude transcript
 * folder's `*.jsonl` (Bash tool_use inputs). The corpus is never committed.
 *
 * P-055 sandbox: this script reads transcripts and never opens one for writing. It writes only under the temp directory it is
 * given (`--tmp`): the unpacked copy of `--ref`'s reader, and `--out`. An `--out` path outside that directory is refused with
 * exit 2 before anything is read. Every write goes through `writeUnder` and `makeWorkDir`, the two sites that check the path.
 */
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, statSync, symlinkSync, writeFileSync } from "fs";
import { dirname, isAbsolute, join, relative, resolve } from "path";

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
  const tar = Bun.spawnSync(["sh", "-c", `git -C "${root}" archive ${ref} hooks lib package.json | tar -x -C "${dir}"`]);
  if (tar.exitCode !== 0) throw new Error(`cannot read ${ref}: ${tar.stderr.toString()}`);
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
  ts?: string;
}

/** Every tool_use of one transcript, in order. Sidechain (subagent) lines are another session's calls and are left out. */
export function callsOfTranscript(file: string, text: string): Call[] {
  const out: Call[] = [];
  for (const raw of text.split("\n")) {
    if (!raw.trim()) continue;
    let j: any;
    try { j = JSON.parse(raw); } catch { continue; }
    if (j?.isSidechain === true) continue;
    if (typeof j.cmd === "string") { out.push({ file, tool: "Bash", cmd: j.cmd }); continue; }
    for (const c of j.message?.content ?? []) {
      if (c?.type !== "tool_use" || typeof c.name !== "string") continue;
      out.push({
        file,
        tool: c.name,
        cmd: c.name === "Bash" && typeof c.input?.command === "string" ? c.input.command : "",
        path: typeof c.input?.file_path === "string" ? c.input.file_path : undefined,
        ts: typeof j.timestamp === "string" ? j.timestamp : undefined,
      });
    }
  }
  return out;
}

/** Calls of every source, one array per file. A plain text file gives one Bash call per line; it has no next call to label. */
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

export function usage(): never {
  console.error("usage: bun scripts/close-guard-replay.ts <file|folder> --tmp <dir> [--ref origin/main] [--json] [--out <file under --tmp>]");
  process.exit(REFUSED_EXIT);
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const flagValues = new Set<string>();
  for (const f of ["--ref", "--tmp", "--out"]) if (args.includes(f)) flagValues.add(args[args.indexOf(f) + 1]);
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
  const rows = linesOf(readSources(file)).map(cmd => ({ cmd, b: before(cmd), a: after(cmd) }));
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
  console.log(lines.join("\n"));
  if (out) writeUnder(tmp, out, lines.join("\n") + "\n");
}
