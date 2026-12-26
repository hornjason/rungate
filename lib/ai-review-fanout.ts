/**
 * ai-review-fanout — run an AI review round's N reviewer sessions at once
 * (#5231, CI plan row 7, PR 1: the library only; nothing calls it yet).
 *
 * Today the generated job runs the reviewer N times in sequence, and the model
 * steps are 79-90% of the job's time. This runs them side by side, each in its
 * own copy of the sealed tree, and writes each run's draft and execution file
 * where `scripts/ai-review-merge-drafts.ts` reads them, under the names the
 * sequential steps use (`aiReviewDraftBasename`, `aiReviewExecutionCopyBasename`),
 * so `runs_heard` and `runs_planned` read as they do now.
 *
 * **Per-run isolation, kept** (ADR-025: the runs stay independent by construction):
 * - its own copy of the tree, its own draft path (`AI_REVIEW_FINDINGS_PATH`,
 *   outside the copy), its own execution file, its own process group;
 * - a digest listing of the copy is sealed before the run and read again after
 *   it; a run whose listing differs is refused, with the paths named, and its
 *   draft is never published. (The sequential steps do the same with a
 *   `git status` listing; a digest listing also sees a rewritten tracked file.)
 * - a run that outlives `timeoutMs` has its process group killed, is named
 *   `timeout`, and publishes nothing.
 *
 * **A run publishes only when it was heard**: exit 0, copy untouched, not
 * killed, and a draft was written. Any other run leaves its draft and
 * execution paths ABSENT, so the merge reads it `absent`, the round reads
 * partial, and a partial round with nothing blocking is never CLEAN (Claim 4).
 * Run failures are data in the summary, never an exit code.
 *
 * What the caller (PR 3) still owns, as the sequential steps do: restoring
 * untrusted paths in the tree before it is sealed, and building `claude_args`
 * (the Edit deny, the confine suffix): `reviewer.args` is taken as given.
 */

import { type ChildProcess, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  copyFileSync,
  cpSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { delimiter, dirname, join, resolve, sep } from "node:path";
import {
  AI_REVIEW_FINDINGS_PATH_VAR,
  FANOUT_FINDINGS_DIR_PLACEHOLDER,
  FANOUT_FINDINGS_PATH_PLACEHOLDER,
  FANOUT_TREE_PLACEHOLDER,
  aiReviewDraftBasename,
  aiReviewExecutionCopyBasename,
} from "./scaffold/ai-review-step";

// The placeholders are declared in scaffold/ai-review-step.ts, the one declaring position. The generated ai-review.yml emits them (the fan-out step's args and prompt); this module fills them in per run.
export { FANOUT_FINDINGS_DIR_PLACEHOLDER, FANOUT_FINDINGS_PATH_PLACEHOLDER, FANOUT_TREE_PLACEHOLDER };

export type RunOutcome = "heard" | "failed" | "modified" | "timeout" | "no-draft";

export interface RunResult {
  /** 1-based, as the draft basenames number them. */
  run: number;
  outcome: RunOutcome;
  seconds: number;
  /** The exit code, when the run exited by itself. */
  exitCode: number | null;
  /** Paths the run changed in its copy. Present only for `modified`. */
  modified?: string[];
  /** Why the run did not start or finish, for the log. */
  why?: string;
  /** sha256 of the draft as taken, present only when heard. */
  draftSha?: string;
  /** sha256 of the execution file as kept, present only when heard. */
  executionSha?: string;
  draftPath: string;
  executionPath: string;
}

export interface FanoutSummary {
  planned: number;
  heard: number;
  /** Wall time from the first spawn to the last run's end. */
  wallSeconds: number;
  runs: RunResult[];
}

export interface FanoutOptions {
  /** The sealed tree: copied once per run, never run in. */
  tree: string;
  /** The review prompt, with `FANOUT_FINDINGS_PATH_PLACEHOLDER` where the draft path goes. */
  prompt: string;
  runs: number;
  /** The reviewer command and its arguments, as given. The prompt is written to its stdin. */
  reviewer: { command: string; args: readonly string[] };
  /** Where the heard runs' drafts and execution files are published. */
  outDir: string;
  /** Per-run time limit. */
  timeoutMs: number;
  /** Per-run working space: `run-k/tree`, `run-k/findings`, `run-k/stdout`. Must not sit inside `tree`. */
  scratchDir: string;
  /** The environment each run gets, nothing else is passed. */
  env: Record<string, string | undefined>;
}

/** The digest listing of a copy: every path (never `.git` internals) with its content hash. */
export function digestListing(root: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (rel: string): void => {
    for (const e of readdirSync(join(root, rel), { withFileTypes: true })) {
      if (rel === "" && e.name === ".git") continue;
      const p = rel === "" ? e.name : `${rel}/${e.name}`;
      if (e.isDirectory()) {
        out.set(`${p}/`, "dir");
        walk(p);
      } else if (e.isSymbolicLink()) {
        out.set(p, `link:${readlinkSync(join(root, p))}`);
      } else if (e.isFile()) {
        out.set(p, `${createHash("sha256").update(readFileSync(join(root, p))).digest("hex")}:${statSync(join(root, p)).mode & 0o111}`);
      }
    }
  };
  walk("");
  return out;
}

/** The paths on which two listings differ, sorted: added, removed or changed. */
export function listingDiff(before: Map<string, string>, after: Map<string, string>): string[] {
  const names = new Set([...before.keys(), ...after.keys()]);
  return [...names].filter(n => before.get(n) !== after.get(n)).sort();
}

/**
 * The execution file the readers expect: a JSON array of the CLI's messages
 * (`lib/review-execution-reading.ts` parses nothing else). `claude -p
 * --output-format stream-json` prints one message per line, so lines that all
 * parse are joined into an array;  * that has a line which does not parse, is kept as it was, so the readers see
 * the bytes the reviewer wrote and read them as unmeasured, never as a pass.
 */
export function executionAsArray(text: string): string {
  try {
    if (Array.isArray(JSON.parse(text))) return text;
  } catch {
    // not one JSON value: try one per line
  }
  const lines = text.split("\n").filter(l => l.trim() !== "");
  if (lines.length === 0) return text;
  try {
    return JSON.stringify(lines.map(l => JSON.parse(l) as unknown));
  } catch {
    return text;
  }
}

const sha256 = (path: string): string => createHash("sha256").update(readFileSync(path)).digest("hex");

/**
 * The program a bare command name means, looked up in `env.PATH` and nowhere
 * else, so a caller's PATH (a test's fake first) decides it, never the parent's.
 */
function resolveCommand(command: string, env: Record<string, string | undefined>): string {
  if (command.includes("/")) return command;
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    if (dir === "") continue;
    const candidate = resolve(dir, command); // against the caller cwd, never the tree copy the run starts in
    try {
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      // not in this directory
    }
  }
  return command;
}

export interface Prepared {
  run: number;
  tree: string;
  findingsDir: string;
  stdoutPath: string;
  draftPath: string;
  executionPath: string;
  scratchDraft: string;
  before: Map<string, string>;
}

/** The deny rules that keep run `p` off every other run's folder (tree, findings, stdout): `//` anchors a rule at the filesystem root. */
export function siblingDenyRules(p: Prepared, all: Prepared[]): string {
  return all
    .filter(q => q.run !== p.run)
    .flatMap(q => { const d = dirname(q.tree); return [`Read(/${d}/**)`, `Edit(/${d}/**)`]; })
    .join(",");
}

function runOne(o: FanoutOptions, p: Prepared, all: Prepared[] = [p]): Promise<RunResult> {
  const started = performance.now();
  const base = { run: p.run, draftPath: p.draftPath, executionPath: p.executionPath };
  const seconds = (): number => Math.round(((performance.now() - started) / 1000) * 10) / 10;
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(o.env)) if (v !== undefined) env[k] = v;
  env[AI_REVIEW_FINDINGS_PATH_VAR] = p.scratchDraft;
  const prompt = o.prompt.split(FANOUT_FINDINGS_PATH_PLACEHOLDER).join(p.scratchDraft);

  return new Promise<RunResult>(resolve => {
    let out: number;
    try {
      out = openSync(p.stdoutPath, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC, 0o600);
    } catch (e) {
      resolve({ ...base, outcome: "failed", seconds: seconds(), exitCode: null, why: `could not open the execution file: ${(e as Error).message}` });
      return;
    }
    let killed = false;
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (r: RunResult): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      try {
        closeSync(out);
      } catch {
        // already closed
      }
      resolve(r);
    };
    let child: ChildProcess;
    try {
      child = spawn(resolveCommand(o.reviewer.command, env), reviewerArgsFor(o.reviewer.args, p, all), {
        cwd: p.tree,
        env,
        detached: true, // its own process group, so a kill takes the reviewer's children too
        stdio: ["pipe", out, out],
      });
    } catch (e) {
      finish({ ...base, outcome: "failed", seconds: seconds(), exitCode: null, why: `could not start: ${(e as Error).message}` });
      return;
    }
    const killGroup = (): void => {
      try {
        if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
      } catch {
        // the group is already gone
      }
    };
    child.on("error", e => finish({ ...base, outcome: "failed", seconds: seconds(), exitCode: null, why: `could not start: ${e.message}` }));
    child.stdin?.on("error", () => {
      // a reviewer that never reads stdin is judged by its exit, not by the pipe
    });
    child.stdin?.end(prompt);
    timer = setTimeout(() => {
      killed = true;
      killGroup();
      child.kill("SIGKILL");
    }, o.timeoutMs);
    child.on("close", code => {
      const elapsed = seconds();
      killGroup(); // a background grandchild must not outlive the run and rewrite the copy or the draft after the checks
      if (killed) return finish({ ...base, outcome: "timeout", seconds: elapsed, exitCode: null, why: `killed at the ${o.timeoutMs} ms limit` });
      if (code !== 0) return finish({ ...base, outcome: "failed", seconds: elapsed, exitCode: code, why: `exited ${code}` });
      let modified: string[];
      try {
        modified = listingDiff(p.before, digestListing(p.tree));
      } catch (e) {
        return finish({ ...base, outcome: "modified", seconds: elapsed, exitCode: code, modified: [], why: `could not re-read its copy: ${(e as Error).message}` });
      }
      if (modified.length > 0) {
        return finish({ ...base, outcome: "modified", seconds: elapsed, exitCode: code, modified, why: `modified its copy: ${modified.join(", ")}` });
      }
      let draftSha: string;
      let executionSha: string;
      try {
        if (statSync(p.scratchDraft).size === 0) throw new Error("empty");
        copyFileSync(p.scratchDraft, p.draftPath);
        draftSha = sha256(p.draftPath);
        // The session read its own copy; the readers (`--checkout-root`) know the checkout, so its paths are the checkout's.
        // A session reports its cwd by the real path, so a tree under a symlink (macOS /tmp is /private/tmp) is rewritten by both spellings.
        // The longer spelling goes first: when the real path is the tail of the spelled one, replacing it first rewrites the tail of every spelled path.
        const [longer, shorter] = [realpathSync(p.tree), p.tree].sort((a, b) => b.length - a.length);
        const transcript = readFileSync(p.stdoutPath, "utf-8").split(longer).join(o.tree).split(shorter).join(o.tree);
        writeFileSync(p.executionPath, executionAsArray(transcript), { mode: 0o600 });
        executionSha = sha256(p.executionPath);
      } catch {
        // a run publishes both paths or neither: a half-published run would read as heard
        rmSync(p.draftPath, { force: true });
        rmSync(p.executionPath, { force: true });
        return finish({ ...base, outcome: "no-draft", seconds: elapsed, exitCode: code, why: "exited 0 and wrote no draft" });
      }
      finish({ ...base, outcome: "heard", seconds: elapsed, exitCode: code, draftSha, executionSha });
    });
  });
}

/** Run `runs` reviewer sessions at once, each in its own copy of the tree. */
export async function runFanout(given: FanoutOptions): Promise<FanoutSummary> {
  // Each run starts with cwd set to its tree copy, so a relative path or a slash-bearing command would be read there: pin all to the caller's cwd first.
  const o: FanoutOptions = {
    ...given,
    tree: resolve(given.tree),
    outDir: resolve(given.outDir),
    scratchDir: resolve(given.scratchDir),
    reviewer: { ...given.reviewer, command: given.reviewer.command.includes("/") ? resolve(given.reviewer.command) : given.reviewer.command },
  };
  if (!Number.isInteger(o.runs) || o.runs < 1) throw new Error(`runs must be a positive integer, got ${o.runs}`);
  if (o.scratchDir === o.tree || o.scratchDir.startsWith(o.tree + sep)) throw new Error(`the scratch dir ${o.scratchDir} sits inside the tree ${o.tree}; refused before any write`);
  // The other way round: a run's setup removes its own folder under the scratch dir, which would take a tree that lives there with it.
  if (o.tree.startsWith(o.scratchDir + sep)) throw new Error(`the tree ${o.tree} sits inside the scratch dir ${o.scratchDir}; refused before any write`);
  mkdirSync(o.outDir, { recursive: true });
  const prepared: Prepared[] = [];
  for (let k = 1; k <= o.runs; k++) {
    const dir = join(o.scratchDir, `run-${k}`);
    const tree = join(dir, "tree");
    const findingsDir = join(dir, "findings");
    // Nothing a earlier call left may stand in for this run: a stale draft would read as heard, a stale tree file as untouched.
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(findingsDir, { recursive: true });
    // A file left by an earlier call would read as this run's draft: a run publishes or leaves its paths absent.
    rmSync(join(o.outDir, aiReviewDraftBasename(k)), { force: true });
    rmSync(join(o.outDir, aiReviewExecutionCopyBasename(k)), { force: true });
    cpSync(o.tree, tree, { recursive: true, verbatimSymlinks: true });
    prepared.push({
      run: k,
      tree,
      findingsDir,
      stdoutPath: join(dir, "stdout"),
      draftPath: join(o.outDir, aiReviewDraftBasename(k)),
      executionPath: join(o.outDir, aiReviewExecutionCopyBasename(k)),
      scratchDraft: join(findingsDir, "ai-review-findings.json"),
      before: digestListing(tree),
    });
  }
  const started = performance.now();
  const runs = await Promise.all(prepared.map(p => runOne(o, p, prepared)));
  return {
    planned: o.runs,
    heard: runs.filter(r => r.outcome === "heard").length,
    wallSeconds: Math.round(((performance.now() - started) / 1000) * 10) / 10,
    runs,
  };
}

/** One line per run for the job log. */
export function fanoutReport(s: FanoutSummary): string[] {
  return [
    `ai-review-fanout: ${s.heard} of ${s.planned} run(s) heard in ${s.wallSeconds}s`,
    ...s.runs.map(r => `ai-review-fanout: run ${r.run}: ${r.outcome} in ${r.seconds}s${r.why ? ` — ${r.why}` : ""}`),
  ];
}

/**
 * The step outputs the generated job's merge reads (#5231 PR 3), one `name=value`
 * line each. A run's outcome is `success` only when it was heard and `failure`
 * otherwise (the two words the merge and the report already key on); its digests
 * are empty unless it was heard, so the merge reads a run nothing vouches for as
 * not written. `failed_first` is `true` when any run was not heard, because that
 * run published no execution file (the keep step reads the same pair: a failed
 * run and no execution file). It says nothing about the checkout: a run that
 * writes there is not seen by this module, and the drift step that reads the
 * checkout itself detects that.
 */
export function fanoutStepOutputs(s: FanoutSummary): string[] {
  return [
    `heard=${s.heard}`,
    `failed_first=${s.runs.some(r => r.outcome !== "heard")}`,
    ...s.runs.flatMap(r => [
      `run_${r.run}_outcome=${r.outcome === "heard" ? "success" : "failure"}`,
      `run_${r.run}_draft_sha=${r.outcome === "heard" ? (r.draftSha ?? "") : ""}`,
      `run_${r.run}_execution_sha=${r.outcome === "heard" ? (r.executionSha ?? "") : ""}`,
    ]),
  ];
}

/**
 * One run's reviewer arguments: the placeholders filled with this run's own
 * paths, and the value after `--disallowedTools` led by the deny rules that name
 * every other run's folder (Ops CHANGES a668f955c6: a session could read a
 * sibling's tree and write a sibling's draft).
 */
export function reviewerArgsFor(args: readonly string[], p: Prepared, all: Prepared[]): string[] {
  const siblings = siblingDenyRules(p, all);
  const filled = args.map(a => a.split(FANOUT_FINDINGS_DIR_PLACEHOLDER).join(p.findingsDir).split(FANOUT_TREE_PLACEHOLDER).join(p.tree));
  if (siblings === "") return filled;
  return filled.map((a, i) => (i > 0 && filled[i - 1] === "--disallowedTools" ? `${siblings},${a}` : a));
}
