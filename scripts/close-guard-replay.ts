/**
 * #5405: replay command lines through IssueCloseGuard's reader as main reads them and as this branch reads them, and print what
 * changed. `bun scripts/close-guard-replay.ts <file> [--ref origin/main] [--json]`: `<file>` is a JSONL file with a `cmd` field per
 * line, or a plain text file with one command per line, or a Claude transcript folder's `*.jsonl` (Bash tool_use inputs).
 * Output: before and after counts by reason, and every line main refuses that the branch passes (each is a clear to be named in
 * `EXPECTED_CLEARS` of `test/issue-close-guard-corpus-diff.test.ts`) and every line main PASSES that the branch refuses (none is
 * allowed: the branch only ever clears). The corpus is never committed.
 */
import { mkdtempSync, readFileSync, readdirSync, statSync, symlinkSync, existsSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

type Read = (cmd: string) => { kind: string; reason?: string };

/** Main's reader: the files at `ref`, unpacked beside this checkout's `node_modules`, so it stays main's after the branch changes. */
export async function readerAt(ref: string, root: string): Promise<Read> {
  const dir = mkdtempSync(join(tmpdir(), "close-guard-main-"));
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

function linesOf(path: string): string[] {
  const out: string[] = [];
  const files = statSync(path).isDirectory() ? readdirSync(path).filter(f => f.endsWith(".jsonl")).map(f => join(path, f)) : [path];
  for (const f of files) {
    for (const raw of readFileSync(f, "utf8").split("\n")) {
      if (!raw.trim()) continue;
      try {
        const j = JSON.parse(raw);
        if (typeof j.cmd === "string") out.push(j.cmd);
        else for (const c of j.message?.content ?? []) if (c?.type === "tool_use" && c.name === "Bash" && typeof c.input?.command === "string") out.push(c.input.command);
      } catch {
        if (!f.endsWith(".jsonl")) out.push(raw);
      }
    }
  }
  return [...new Set(out)];
}

/** A command from a transcript may carry a credential: print it with token-shaped strings replaced. */
export function redactTokens(text: string): string {
  return text
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9_]{10,}|github_pat_[A-Za-z0-9_]{10,}|xox[a-z]-[A-Za-z0-9-]{8,}|sk-[A-Za-z0-9_-]{16,})/g, "<redacted>")
    .replace(/[A-Za-z0-9+/_-]{32,}={0,2}/g, "<redacted>");
}

const reasonOf =(r: { kind: string; reason?: string }): string => (r.kind === "none" ? "passes" : (r.reason ?? r.kind).split(" — ")[0].slice(0, 70));

if (import.meta.main) {
  const args = process.argv.slice(2);
  const file = args.find(a => !a.startsWith("--"));
  if (!file) {
    console.error("usage: bun scripts/close-guard-replay.ts <file|folder> [--ref origin/main] [--json]");
    process.exit(2);
  }
  const ref = args.includes("--ref") ? args[args.indexOf("--ref") + 1] : "origin/main";
  const root = join(import.meta.dir, "..");
  if (!existsSync(file)) { console.error(`no such file: ${file}`); process.exit(2); }
  const before = await readerAt(ref, root);
  const after = await branchReader(root);
  const rows = linesOf(file).map(cmd => ({ cmd, b: before(cmd), a: after(cmd) }));
  const tally = (key: "a" | "b", only?: (r: (typeof rows)[number]) => boolean) => {
    const m = new Map<string, number>();
    for (const r of rows.filter(only ?? (() => true))) m.set(reasonOf(r[key]), (m.get(reasonOf(r[key])) ?? 0) + 1);
    return m;
  };
  const refusedByMain = (r: (typeof rows)[number]) => r.b.kind !== "none";
  console.log(`lines: ${rows.length}; main refuses ${rows.filter(refusedByMain).length}`);
  console.log("| reason | main | branch |\n|---|---:|---:|");
  const tb = tally("b", refusedByMain);
  const ta = tally("a", refusedByMain);
  for (const k of new Set([...tb.keys(), ...ta.keys()])) console.log(`| ${k} | ${tb.get(k) ?? 0} | ${ta.get(k) ?? 0} |`);
  const cleared = rows.filter(r => r.b.kind !== "none" && r.a.kind === "none");
  const broke = rows.filter(r => r.b.kind === "none" && r.a.kind !== "none");
  console.log(`cleared by the branch: ${cleared.length}; newly refused by the branch: ${broke.length}`);
  if (args.includes("--json")) console.log(JSON.stringify({ cleared: cleared.map(r => redactTokens(r.cmd)), broke: broke.map(r => redactTokens(r.cmd)) }, null, 1));
  else for (const r of cleared) console.log(`CLEARED: ${redactTokens(r.cmd).slice(0, 200).replace(/\n/g, "⏎")}`);
}
