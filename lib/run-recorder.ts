/**
 * The run recorder (ADR-046 Amendment A1, decision 4; #5167).
 *
 * A `needs: run` criterion whose spec block carries one `reading: <command>` line is
 * proved by that command: the recorder runs it, from main's tip, and writes
 * `proved-by: run <date> <command>` only when it exits 0. Three rules, each its own
 * function so a test can break it:
 *
 * (a) `parseReadingLine` reads the declared command from the criterion's own block.
 * (b) `readSettingCommit` reads from git the first-parent commit that added or changed
 *     that line, text and whitespace included; a move of the spec file counts. The
 *     recorder refuses before a window that has not opened.
 * (c) `recordReading` takes no command and no exit code from its caller: its input has
 *     neither. It runs the line it read from main, and any exit but 0 writes nothing.
 *
 * Out of scope here, each for its own ADR: a human or over-time criterion, and how the
 * recorder reaches a spec in another repository.
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runProofWriteRefusal } from "./pre-pr-evidence-reading.ts";

export type Refusal = { readonly refusal: string };

/** `git` run in `cwd`; `null` when it exits non-zero, so a caller refuses instead of guessing. */
function gitOut(cwd: string, args: readonly string[]): string | null {
  const r = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return r.status === 0 && typeof r.stdout === "string" ? r.stdout : null;
}

/**
 * The ignored paths a reading may depend on (#5174): a directory ends in `/` and covers everything
 * under it, at the checkout root or nested. Every other ignored entry refuses `recordReading`.
 */
export const RECORDER_IGNORED_ALLOWLIST: readonly string[] = ["node_modules/"];

/** `git status --ignored --untracked-files=all` names every ignored file by its own path. */
function ignoredPathAllowed(path: string): boolean {
  return RECORDER_IGNORED_ALLOWLIST.some((allowed) => path === allowed || path.startsWith(allowed) || path.includes(`/${allowed}`));
}

const CRITERION_LINE = /^- \[( |x|X)\] (\S+?):/;
const NEEDS_LINE = /^\s{2,}needs:(.*)$/; // the value is trimmed by the caller: a lazy group between two \s* repeats backtracks
const READING_LINE = /^\s{2,}reading:(.*)$/;
// A blank `proved-by:` is the template's blank (the recorder fills it); a waiver line refuses even blank, because withProofLine writes nothing beside one.
const PROOF_OR_WAIVER_LINE = /^\s{2,}(?:proved-by:\s*\S|waived-(?:reason|by|until):)/;

/** The lines of criterion `id`'s block: the indented lines (and review markers) under its bullet. */
function blockOf(text: string, id: string): { ticked: boolean; lines: string[]; rawLines: string[] } | null {
  const lines = text.split("\n");
  const at = lines.findIndex(l => {
    const m = CRITERION_LINE.exec(l);
    return m !== null && m[2] === id;
  });
  if (at === -1) return null;
  const block: string[] = [];
  const rawLines: string[] = [];
  for (let i = at + 1; i < lines.length && (/^\s{2,}\S/.test(lines[i]!) || /^\s*<!--/.test(lines[i]!)); i++) {
    block.push(lines[i]!.replace(/\r$/, ""));
    rawLines.push(lines[i]!);
  }
  return { ticked: CRITERION_LINE.exec(lines[at]!)![1] !== " ", lines: block, rawLines };
}

export type ReadingLine = { readonly command: string; readonly raw: string };

/**
 * The declared reading of criterion `id` in `specText`: the rest of the one `reading:` line in
 * its block, and that line verbatim (`raw`, whitespace included, for the git comparison).
 * Refuses a criterion that is absent, ticked, already proved or waived, not `needs: run`, or whose
 * block holds no `reading:` line, more than one, or one that names no command.
 */
export function parseReadingLine(specText: string, id: string): ReadingLine | Refusal {
  const block = blockOf(specText, id);
  if (block === null) return { refusal: `${id} is not an unticked criterion of the spec` };
  if (block.ticked) return { refusal: `${id} is not an unticked criterion of the spec: it is ticked already` };
  const needs = block.lines.map(l => NEEDS_LINE.exec(l)?.[1]?.trim()).find(v => v !== undefined);
  if (needs !== "run") return { refusal: `${id} declares \`needs: ${needs ?? ""}\`: the run recorder proves only a \`needs: run\` criterion` };
  if (block.lines.some(l => PROOF_OR_WAIVER_LINE.test(l))) {
    return { refusal: `${id}'s block already carries a proved-by or waiver line, so a run proof would not be written` };
  }
  const readings = block.lines.filter(l => READING_LINE.test(l));
  if (readings.length === 0) return { refusal: `${id}'s block has no \`reading:\` line, so no command is declared for it` };
  if (readings.length > 1) return { refusal: `${id}'s block has ${readings.length} \`reading:\` lines; it declares exactly one` };
  const command = READING_LINE.exec(readings[0]!)![1]!.trim();
  if (command === "") return { refusal: `${id}'s \`reading:\` line names no command` };
  return { command, raw: readings[0]! };
}

/** The `reading:` line of `id` in `path` at `rev`, verbatim; `null` when the file, the criterion or the line is absent there. */
function readingAt(root: string, rev: string, path: string, id: string): string | null {
  const text = gitOut(root, ["show", `${rev}:${path}`]);
  if (text === null) return null;
  const block = blockOf(text, id);
  // The raw line, a trailing CR included: a CRLF-to-LF change of the line moves the window (ADR-046 4(b)).
  const at = block === null ? -1 : block.lines.findIndex(l => READING_LINE.test(l));
  return block === null || at === -1 ? null : block.rawLines[at]!;
}

export type SettingCommit = { readonly sha: string; readonly time: Date };

/**
 * When the window opens (decision 4b): the newest first-parent commit of `rev` whose diff added or
 * changed criterion `id`'s `reading:` line in `path`. It walks the commits that touch the file, newest
 * first, for the one whose version holds the line as it is now and whose first parent's version does
 * not. Any change to the text counts, whitespace included, and so does a move of the file (the parent
 * has no such file), so a doubt resolves to a later window. A line changed and changed back is set by
 * the change back.
 *
 * Refuses on a shallow clone (the commit may be past the cut), on a failing git, and when no commit sets it.
 */
export function readSettingCommit(root: string, path: string, id: string, rev: string): SettingCommit | Refusal {
  const shallow = gitOut(root, ["rev-parse", "--is-shallow-repository"]);
  if (shallow === null) return { refusal: `${root} is not a git checkout git can read` };
  if (shallow.trim() !== "false") {
    return { refusal: `the clone is shallow, so the commit that set the reading line may be past the cut: fetch the full history (git fetch --unshallow)` };
  }
  const current = readingAt(root, rev, path, id);
  if (current === null) return { refusal: `${rev} holds no \`reading:\` line for ${id} in ${path}` };
  const log = gitOut(root, ["log", "--first-parent", "--diff-merges=first-parent", "--no-patch", "--format=%H %ct", rev, "--", path]);
  if (log === null) return { refusal: `git log over ${path} failed` };
  for (const line of log.split("\n")) {
    const m = /^([0-9a-f]{40}) (\d+)$/.exec(line.trim());
    if (m === null) continue;
    if (readingAt(root, m[1]!, path, id) !== current) continue;
    if (readingAt(root, `${m[1]}^`, path, id) === current) continue;
    return { sha: m[1]!, time: new Date(Number(m[2]) * 1000) };
  }
  return { refusal: `no first-parent commit of ${rev} added or changed ${id}'s \`reading:\` line in ${path}` };
}

/** Main's tip on the remote, read live; `null` when it cannot be read. */
function remoteTip(root: string, remote: string, branch: string): string | null {
  const out = gitOut(root, ["ls-remote", remote, `refs/heads/${branch}`]);
  const m = out === null ? null : /^([0-9a-f]{40})\s/.exec(out);
  return m === null ? null : m[1]!;
}

/** What the command did: its exit status, or `null` when a signal or the timeout ended it. */
export type CommandRun = { readonly status: number | null };

/** The 30 minutes a declared reading may take before the recorder treats it as not having passed. */
export const READING_TIMEOUT_MS = 30 * 60 * 1000;

function runCommand(command: string, cwd: string): CommandRun {
  const r = spawnSync("sh", ["-c", command], { cwd, stdio: ["ignore", "inherit", "inherit"], timeout: READING_TIMEOUT_MS });
  return { status: r.status };
}

/**
 * Everything the recorder is given. There is no command and no exit code in it, on purpose:
 * the command comes from the spec on main, and the exit code from running it here.
 * `writer` and `flip` are sync-sc-status's, passed in so lib/ imports nothing from scripts/.
 */
function readSpec(root: string, spec: string): string | null {
  try {
    return readFileSync(join(root, spec), "utf8");
  } catch {
    return null;
  }
}

export interface RecordInput {
  readonly root: string;
  /** Repo-relative, `/`-separated path of the spec that holds the criterion. */
  readonly spec: string;
  readonly id: string;
  readonly now: Date;
  /** The calendar day the proof is dated, `YYYY-MM-DD`. */
  readonly date: string;
  readonly writer: (content: string, id: string, proof: string) => { wrote: boolean };
  readonly flip: (id: string, proof: string) => number;
}

export type Recorded = { readonly proof: string; readonly setBy: string };

/**
 * The whole recording step. Every refusal comes back as `{ refusal }` and nothing is written before
 * the last has passed; the command runs only after every check that does not need it.
 */
export function recordReading(input: RecordInput): Recorded | Refusal {
  const { root, spec, id } = input;
  const remote = "origin";
  const branch = "main";

  const tip = remoteTip(root, remote, branch);
  if (tip === null) return { refusal: `UNMEASURED: ${remote}'s ${branch} tip could not be read, so the checkout cannot be shown to be main's tip` };
  const head = gitOut(root, ["rev-parse", "HEAD"])?.trim();
  if (head !== tip) {
    return { refusal: `HEAD (${head ?? "unreadable"}) is not main's tip (${tip}): fetch and check out ${remote}/${branch}, so an older run is not recorded again` };
  }
  const onMain = gitOut(root, ["show", `HEAD:${spec}`]);
  if (onMain === null) return { refusal: `${spec} is not in main's tip` };
  // -z: one NUL-separated record per entry, so a path with a space or a quote is read as it is; -uall: one record per file, since git folds a directory holding only ignored files into its parent (`!! packages/`) and the allowlist could not see the `node_modules/` inside.
  const status = gitOut(root, ["status", "--porcelain", "-z", "--ignored", "--untracked-files=all"]);
  if (status === null) return { refusal: "UNMEASURED: `git status` could not be read, so the checkout cannot be shown to be main's tip alone" };
  const entries = status.split("\0").filter((e) => e !== "");
  const dirty = entries.find((e) => !e.startsWith("!! "));
  if (dirty !== undefined) {
    return { refusal: `the checkout differs from main's tip (${dirty}): the command runs against main's tree, so commit or discard every edit first` };
  }
  // An ignored file is not main's tree, and a reading can read it: only the declared allowlist may be there.
  const stray = entries.map((e) => e.slice(3)).find((p) => !ignoredPathAllowed(p));
  if (stray !== undefined) {
    return { refusal: `the checkout holds an ignored file ${stray} that a reading may not depend on (allowed: ${RECORDER_IGNORED_ALLOWLIST.join(", ")}): delete it, so the exit 0 speaks for main's tree` };
  }
  const working = readSpec(root, spec);
  if (working === null || working !== onMain) return { refusal: `${spec} differs from main's: the command is read from main, so commit or discard the edit first` };

  const line = parseReadingLine(onMain, id);
  if ("refusal" in line) return line;

  const setBy = readSettingCommit(root, spec, id, "HEAD");
  if ("refusal" in setBy) return setBy;
  if (input.now.getTime() < setBy.time.getTime()) {
    return { refusal: `the clock (${input.now.toISOString()}) is before the window opened at ${setBy.time.toISOString()} (${setBy.sha}), so a proof would not be dated after it` };
  }

  const proof = `run ${input.date} ${line.command}`;
  const unwritable = runProofWriteRefusal(onMain, id, proof, input.writer);
  if (unwritable !== null) return { refusal: unwritable };

  const ran = runCommand(line.command, root);
  if (ran.status !== 0) {
    return { refusal: `the reading \`${line.command}\` ${ran.status === null ? "did not finish" : `exited ${ran.status}`}; nothing is written` };
  }
  if (readSpec(root, spec) !== onMain) return { refusal: `the reading \`${line.command}\` changed ${spec}; nothing is written` };
  // The tree was clean before the run, so a tracked file that differs now was rewritten by the
  // reading: its exit 0 no longer speaks for main's tree. New untracked files are run artifacts.
  const after = gitOut(root, ["status", "--porcelain", "--untracked-files=no"]);
  if (after === null) return { refusal: "UNMEASURED: `git status` could not be read after the reading, so it cannot be shown to have left main's tree alone" };
  if (after.trim() !== "") {
    return { refusal: `the reading \`${line.command}\` changed a tracked file (${after.trim().split("\n")[0]}); nothing is written` };
  }
  if (input.flip(id, proof) === 0) return { refusal: `${id} is not an unticked criterion` };
  return { proof, setBy: setBy.sha };
}
