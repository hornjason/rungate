/**
 * Instruction compliance scoring for agent-read files.
 *
 * Wraps agnix (SC-180) and RepoRails (SC-181) via Bun.spawnSync.
 * Does NOT reimplement scoring with regex (SC-240).
 *
 * Layer 1: runTemplateCompliance() — scores instruction language via external tools
 * Layer 2: runGeneratedCompliance() — verifies scaffold doesn't degrade quality
 * Layer 3: runBehavioralCompliance() — spawns agent + auditor (future)
 */
import { existsSync, readFileSync, readdirSync, mkdirSync, writeFileSync } from "fs";
import { join, relative } from "path";
import { TOOL_PROBE_TIMEOUT_MS, probeExternalTool, type ToolProbe, type ToolProbeOutcome } from "./tool-probe";
import { REPORAILS_CACHE_REL, freshReading, loadReporailsCache, reporailsCacheKey, saveReporailsCache, type ReporailsCache } from "./reporails-cache";

// ── Types ──────────────────────────────────────────────────

export interface InstructionFinding {
  file: string;
  line: number;
  rule: string;
  source: "agnix" | "reporails";
  severity: "HIGH" | "MEDIUM" | "LOW";
  category: string;
  message: string;
  suggestion: string;
}

export interface FileScore {
  file: string;
  agnixFindings: number;
  reporailsFindings: number;
  reporailsQuality: number | null;
  findings: InstructionFinding[];
  /**
   * Which tools READ this file — not which found something in it (#755).
   *
   * A file on the surface gets a `FileScore` whether or not any tool ever
   * looked at it, so `findings.length` is the only per-file evidence the
   * report used to carry, and it cannot tell three states apart: the tool
   * ran and found nothing, the tool ran and returned nothing because it
   * broke, and the file genuinely improved. All three are zero findings.
   * This is the reading the count is not.
   */
  scoredBy: ComplianceTool[];
}

/** The external tools Layer 1 scores with, in the order they are reported. */
export const COMPLIANCE_TOOLS = ["agnix", "reporails"] as const;

export type ComplianceTool = (typeof COMPLIANCE_TOOLS)[number];

/** A tool that did not answer, as the report names it. */
export interface UnmeasuredTool {
  /** The tool's name in this report — not the command line it was probed with. */
  tool: ComplianceTool;
  outcome: ToolProbeOutcome;
  /** The probe's own one-liner, carried through unedited. */
  reason: string;
}

/**
 * Whether this report measured what it claims to have measured.
 *
 * A scan that one of its two tools sat out is not a scan with a slightly
 * smaller finding count — it is a scan of an unknown fraction of the surface,
 * and the number it would print is indistinguishable from the number a clean
 * run prints. `UNMEASURED` is the only value that is not.
 */
export interface ComplianceReading {
  reading: "MEASURED" | "UNMEASURED";
  /** Every tool that did not answer, in probe order. Empty exactly when MEASURED. */
  unmeasured: UnmeasuredTool[];
  /** Names every tool that did not answer and why. Null exactly when MEASURED. */
  reason: string | null;
}

/**
 * The overall RepoRails score with the population it is the mean of (#3002).
 * `read < of` is a mean over part of the surface, not the surface's score.
 * Stored as one value so a reader that takes the score takes its coverage
 * with it, rather than re-deriving coverage from `files` or not at all.
 */
export interface OverallQuality {
  /** The mean RepoRails quality over the `read` files RepoRails scored. */
  mean: number;
  /** How many files RepoRails scored. */
  read: number;
  /** How many files the surface has. */
  of: number;
}

export interface ComplianceReport {
  timestamp: string;
  layer: "template" | "generated" | "behavioral";
  surface: string[];
  files: FileScore[];
  overallQuality: OverallQuality | null;
  totalFindings: number;
  highCount: number;
  toolsAvailable: { agnix: boolean; reporails: boolean };
  /**
   * The whole probe per tool — outcome and reason, not just the boolean.
   * `toolsAvailable` above is a projection of these and stays for the callers
   * that only ever wanted "can I run this".
   */
  toolProbes: Record<ComplianceTool, ToolProbe>;
  reading: ComplianceReading;
  /**
   * What the RepoRails cache did this run (#2595): how many files were read
   * from it and how many were checked. Absent when RepoRails did not run.
   * `path: null` is the cache turned off; `unreadable` names why a cache
   * file could not be used, which costs a full re-check and is said.
   */
  reporailsCache?: { path: string | null; version: string | null; hits: number; checked: number; unreadable: string | null };
}

// ── Tool Runners ───────────────────────────────────────────

export interface AgnixDiagnostic {
  level: string;
  rule: string;
  file: string;
  line: number;
  message: string;
  suggestion?: string;
  rule_severity?: string;
  category?: string;
}

function runAgnixBatch(paths: string[]): AgnixDiagnostic[] | null {
  try {
    const result = Bun.spawnSync(["agnix", ...paths, "--format", "json"], {
      timeout: 15_000,
      env: { ...process.env, NODE_NO_WARNINGS: "1" },
    });
    return agnixReading(result.stdout.toString().trim());
  } catch {
    return null;
  }
}

export interface RepoRailsFinding {
  line: number;
  severity: string;
  rule: string;
  category?: string;
  leverage?: string;
  message: string;
  fix?: string;
}

export interface RepoRailsOutput {
  /** `null` is a file read for its findings only: no score (#2990). */
  quality: number | null;
  level?: string;
  files: Record<string, { findings: RepoRailsFinding[] }>;
}

/**
 * One RepoRails reply as a reading, or null when it is not one (#2401).
 *
 * A reply that parses is not therefore a reading. On 2026-11-18 the server
 * refused every anonymous check with `{"error":"server_refused",...}`, which
 * parses, and the caller crashed reading its `files`. This checks every field
 * `runTemplateCompliance` reads, in one place, so a reply is a reading only
 * when all of them have their declared type (review of #2402). `level` and
 * `leverage` are read nowhere, so they decide nothing. Anything else gives the
 * file no RepoRails reading, which `scoredBy` reports as not read.
 *
 * `quality: null`, written out, is a reading (#2990): the pinned reporails checks a
 * file no agent loads "as a referenced file ... with the same findings ... and
 * no score". Its findings are the reading and it has no score. A MISSING
 * `quality` is not that: a refusal or an error has none either, and only the
 * explicit null says the tool looked.
 *
 * An empty `files` map is a reading with no findings, with or without a score.
 * Measured offline on the pinned reporails (#2988): a clean file replies `"files": {}`
 * (`prompts/marcus.md`) and one with a finding names it (`prompts/testing-strategy.md`).
 * Requiring an entry would make every clean file unread, the wrong direction
 * #755 was built against. Online is unmeasured (the 2026-11-28 attempt hit the
 * quota, `server_refused`): recheck it, and if clean files are named there,
 * decide again whether an unnamed one is a reading.
 */
export function repoRailsReading(stdout: string): RepoRailsOutput | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return null;
  }
  return isRepoRailsOutput(parsed) ? parsed : null;
}

const isObject = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);
const optionalString = (x: unknown) => x === undefined || typeof x === "string";

/** A finite score, or the explicit null of a file read without one (#2990). Not `undefined`. */
const isRepoRailsQuality = (q: unknown): q is number | null => q === null || (typeof q === "number" && Number.isFinite(q));

/** Every field the consumer reads: `quality` is summed, each finding's fields are copied into the report. */
function isRepoRailsOutput(x: unknown): x is RepoRailsOutput {
  if (!isObject(x) || !isRepoRailsQuality(x.quality) || !isObject(x.files)) return false;
  // A null quality and no entries is also what an error reply could look like:
  // one that names an error says the tool did not look (#2990 review).
  if (x.error !== undefined) return false;
  return Object.values(x.files).every(
    entry => isObject(entry) && Array.isArray(entry.findings) && entry.findings.every(isRepoRailsFinding),
  );
}

/**
 * One agnix reply as a reading, or null when it is not one (#2987): the agnix
 * twin of `repoRailsReading` (#2401).
 *
 * `runAgnixBatch` used to return `parsed.diagnostics || []`, so a reply that
 * parsed with no diagnostics, `{}` or `{"error":"x"}` at exit 0, became an
 * empty list. `runTemplateCompliance` took that as a batch that answered, and
 * `scoredBy` reported every file in it as read by agnix and clean, though
 * agnix had looked at none of them. A reply is a reading only when
 * `diagnostics` is an array and every entry has the declared type of each
 * field `runTemplateCompliance` reads. `column`, `version`, `files_checked`
 * and `summary` are read nowhere, so they decide nothing. An empty array is a
 * reading: agnix read the batch and found nothing.
 */
export function agnixReading(stdout: string): AgnixDiagnostic[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (!isObject(parsed) || !Array.isArray(parsed.diagnostics)) return null;
  return parsed.diagnostics.every(isAgnixDiagnostic) ? parsed.diagnostics : null;
}

/** Every field `runTemplateCompliance` reads off a diagnostic: the map key, the line, and the finding's text. */
function isAgnixDiagnostic(x: unknown): x is AgnixDiagnostic {
  return (
    isObject(x) &&
    typeof x.level === "string" &&
    typeof x.rule === "string" &&
    typeof x.file === "string" &&
    typeof x.line === "number" &&
    Number.isFinite(x.line) &&
    typeof x.message === "string" &&
    optionalString(x.suggestion) &&
    optionalString(x.rule_severity) &&
    optionalString(x.category)
  );
}

/**
 * The one decider for "this is a file's RepoRails reading" (#2996): a finite
 * number quality, or the explicit null of a file read without a score (#2990),
 * and well-formed findings; or `null`. The cache hit and the
 * fresh reply both pass through it before a reading is recorded, and
 * `scoredBy` reads only what was recorded, so the three sites that each
 * decided this for themselves (a null-quality cache hit was one, review of
 * #2986) now agree by construction.
 */
function repoRailsFileReading(x: { quality: unknown; findings: unknown }): { quality: number | null; findings: RepoRailsFinding[] } | null {
  if (!isRepoRailsQuality(x.quality)) return null;
  if (!Array.isArray(x.findings) || !x.findings.every(isRepoRailsFinding)) return null;
  return { quality: x.quality, findings: x.findings };
}

function isRepoRailsFinding(x: unknown): x is RepoRailsFinding {
  return (
    isObject(x) &&
    typeof x.line === "number" &&
    Number.isFinite(x.line) &&
    typeof x.severity === "string" &&
    typeof x.rule === "string" &&
    typeof x.message === "string" &&
    optionalString(x.category) &&
    optionalString(x.fix)
  );
}

/** The budget for one RepoRails check, in ms. */
export const REPORAILS_TIMEOUT_MS = 60_000;

/** How long the check's processes get between TERM and KILL on a timeout. */
const REPORAILS_KILL_GRACE_MS = 5_000;

/** How often the watcher looks for a caller that is gone, in seconds (a `sleep` operand). */
const REPORAILS_WATCH_INTERVAL_S = "0.5";

/** The environment variable that tags every process of one check; children and grandchildren inherit it. */
const REPORAILS_TAG_ENV = "RUNGATE_REPORAILS_CHECK";

/**
 * Sends `$RG_SWEEP_SIG` to two lists of processes, except this shell, and
 * joins them on every platform:
 *
 * - every process whose environment holds the needle `$RG_SWEEP_NEEDLE`. That
 *   is read through `ps eww`, which prints each process's environment after its
 *   command on Linux and nothing of it on macOS, so there it finds nothing. An
 *   environment is inherited across `setsid`, a double fork and a re-parenting
 *   to init: the things that take a process out of a group or a parent's tree.
 * - the process tree under `$RG_SWEEP_ROOT` (the `npx` pid), read through
 *   `ps ax -o pid=,ppid=`, root included. It is walked only while that pid
 *   still runs `npx`, so a pid reused after the check ended is never walked. A
 *   descendant re-parented to init after its parent exited is missed on macOS:
 *   only Linux's tag reading reaches it (#4501).
 *
 * Both lists are read first and the kills come after, so the pipelines' own
 * `ps` and `awk` are already gone when they are signalled.
 */
export const REPORAILS_SWEEP_SH =
  `tagged=$(ps eww ax -o pid=,command= 2>/dev/null | ` +
  `awk -v me="$$" 'index($0, ENVIRON["RG_SWEEP_NEEDLE"]) && $1 != me { print $1 }'); ` +
  `tree=; if [ -n "$RG_SWEEP_ROOT" ] && ps -o command= -p "$RG_SWEEP_ROOT" 2>/dev/null | grep -q npx; then ` +
  `tree=$(ps ax -o pid=,ppid= 2>/dev/null | awk -v root="$RG_SWEEP_ROOT" -v me="$$" ` +
  `'{ parent[$1] = $2 } END { for (p in parent) { q = p; n = 0; ` +
  `while (q > 1 && n < 1000) { if (q == root) { if (p != me) print p; break } q = (q in parent) ? parent[q] : 0; n++ } } }'); fi; ` +
  `pids="$tagged $tree"; ` +
  `[ -n "$(echo $pids)" ] && kill -s "$RG_SWEEP_SIG" $pids 2>/dev/null; true`;

function sweepEnv(tag: string, sig: "TERM" | "KILL", root: number): Record<string, string | undefined> {
  return {
    ...process.env,
    RG_SWEEP_NEEDLE: `${REPORAILS_TAG_ENV}=${tag}`,
    RG_SWEEP_SIG: sig,
    RG_SWEEP_ROOT: String(root),
  };
}

/** Signals every process of the check tagged `tag`, and the tree under its `npx` pid `root`. */
function sweepCheck(tag: string, sig: "TERM" | "KILL", root: number): void {
  try {
    Bun.spawnSync(["sh", "-c", REPORAILS_SWEEP_SH], {
      env: sweepEnv(tag, sig, root),
      stdout: "ignore",
      stderr: "ignore",
    });
  } catch {
    // no sh or no ps: the caller still signals the child it spawned
  }
}

/** Ends of the checks in flight, so one set of listeners covers all of them. */
const liveChecks = new Map<string, () => void>();
const CALLER_SIGNALS = ["SIGTERM", "SIGINT", "SIGHUP"] as const;
const callerSignalHandlers = new Map<(typeof CALLER_SIGNALS)[number], () => void>();

function endLiveChecks(): void {
  for (const end of liveChecks.values()) end();
}

function removeCallerGuards(): void {
  process.removeListener("exit", endLiveChecks);
  for (const [sig, handler] of callerSignalHandlers) process.removeListener(sig, handler);
  callerSignalHandlers.clear();
}

function installCallerGuards(): void {
  if (callerSignalHandlers.size > 0) return;
  process.on("exit", endLiveChecks);
  for (const sig of CALLER_SIGNALS) {
    const handler = (): void => {
      endLiveChecks();
      removeCallerGuards();
      // Our listener was the only thing keeping the default (die) from running: put it back.
      if (process.listenerCount(sig) === 0) process.kill(process.pid, sig);
    };
    callerSignalHandlers.set(sig, handler);
    process.on(sig, handler);
  }
}

/**
 * RepoRails ships only as an npx package here, so every invocation pays a cold
 * `npx` resolve (~8s). Running the surface one file at a time serially put the
 * whole scan at ~257s. These run concurrently instead.
 *
 * #4467, #4487: the check is `npx` → uv → `ails`, and something below `npx`
 * starts its own session, so neither a signal to the child nor one to its
 * process group reaches it. Every process of the check is tagged through its
 * environment instead (`REPORAILS_TAG_ENV`), and, because macOS's `ps` prints no
 * environment, the tree under the `npx` pid is walked too (#4501; `npx` leads its
 * own group so a signal to the caller's group leaves that tree whole). The sweep
 * runs: on the timeout (TERM, then KILL after a grace); when the caller exits or is ended
 * by SIGTERM, SIGINT or SIGHUP; and, for SIGKILL, which no handler sees, by a
 * watcher shell that outlives the caller and sweeps when its pid is gone. A
 * timed-out check is `null` (unmeasured), never a partial reading. Windows has
 * no `ps`: there the child alone is signalled, as before #4467.
 */
export async function runRepoRailsOne(
  path: string,
  timeoutMs: number = REPORAILS_TIMEOUT_MS,
): Promise<RepoRailsOutput | null> {
  try {
    const swept = process.platform !== "win32";
    const tag = crypto.randomUUID();
    const proc = Bun.spawn(["npx", "@reporails/cli", "check", path, "--format", "json"], {
      stdout: "pipe",
      stderr: "ignore",
      env: { ...process.env, NODE_NO_WARNINGS: "1", [REPORAILS_TAG_ENV]: tag },
      // Its own group: a signal to the caller's group leaves the tree whole for
      // the caller's handler or the watcher to sweep (#4501).
      detached: swept,
    });
    const signal = (sig: "TERM" | "KILL"): void => {
      if (swept) sweepCheck(tag, sig, proc.pid);
      try {
        proc.kill(sig === "TERM" ? "SIGTERM" : "SIGKILL");
      } catch {
        // already gone
      }
    };
    let watcher: ReturnType<typeof Bun.spawn> | undefined;
    if (swept) {
      liveChecks.set(tag, () => signal("KILL"));
      installCallerGuards();
      try {
        watcher = Bun.spawn(
          ["sh", "-c", `while kill -0 "$1" 2>/dev/null; do sleep ${REPORAILS_WATCH_INTERVAL_S}; done; ${REPORAILS_SWEEP_SH}`, "sh", String(process.pid)],
          { env: { ...sweepEnv(tag, "KILL", proc.pid), [REPORAILS_TAG_ENV]: tag }, stdin: "ignore", stdout: "ignore", stderr: "ignore", detached: true },
        );
        watcher.unref();
      } catch {
        // no watcher: the handlers above still cover every ending but SIGKILL
      }
    }
    let timedOut = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const timer = setTimeout(() => {
      timedOut = true;
      signal("TERM");
      killTimer = setTimeout(() => signal("KILL"), REPORAILS_KILL_GRACE_MS);
    }, timeoutMs);
    try {
      const stdout = (await new Response(proc.stdout).text()).trim();
      await proc.exited;
      return timedOut ? null : repoRailsReading(stdout);
    } finally {
      clearTimeout(timer);
      clearTimeout(killTimer);
      try {
        watcher?.kill("SIGKILL");
      } catch {
        // already gone
      }
      if (swept) {
        liveChecks.delete(tag);
        if (liveChecks.size === 0) removeCallerGuards();
      }
      // Anything that ignored TERM does not outlive the call.
      if (timedOut) signal("KILL");
    }
  } catch {
    return null;
  }
}

/** How many RepoRails processes to keep in flight at once. */
export const REPORAILS_CONCURRENCY = 8;

/** Runs `fn` over `items` with at most `limit` in flight. Results keep input order. */
export async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;

  const workers = Array.from(
    { length: Math.max(1, Math.min(limit, items.length)) },
    async () => {
      while (true) {
        const i = next++;
        if (i >= items.length) return;
        results[i] = await fn(items[i]);
      }
    },
  );

  await Promise.all(workers);
  return results;
}

// ── Severity Mapping ───────────────────────────────────────

function mapAgnixSeverity(level: string, ruleSeverity?: string): "HIGH" | "MEDIUM" | "LOW" {
  if (ruleSeverity === "HIGH" || level === "error") return "HIGH";
  if (ruleSeverity === "MEDIUM" || level === "warning") return "MEDIUM";
  return "LOW";
}

function mapRepoRailsSeverity(severity: string): "HIGH" | "MEDIUM" | "LOW" {
  if (severity === "error") return "HIGH";
  if (severity === "warning") return "MEDIUM";
  return "LOW";
}

// ── Compliance Surface ─────────────────────────────────────

const DEFAULT_SURFACE = [
  "prompts",
  "AGENTS.md",
  ".claude/agents",
  "CLAUDE.md",
];

export function collectComplianceSurface(root: string, surface?: string[]): string[] {
  const patterns = surface || DEFAULT_SURFACE;
  const files: string[] = [];

  for (const pattern of patterns) {
    const full = join(root, pattern);
    if (!existsSync(full)) continue;

    try {
      const stat = require("fs").statSync(full);
      if (stat.isDirectory()) {
        for (const f of readdirSync(full).filter(f => f.endsWith(".md"))) {
          files.push(join(full, f));
        }
      } else {
        files.push(full);
      }
    } catch {}
  }

  return files;
}

// ── Tool Availability ──────────────────────────────────────
//
// The probe lives in `lib/tool-probe.ts` and has THREE outcomes (#626 AC-10).
// What was here returned `false` for "agnix is not installed", "npx ran and
// failed" and "the registry timed out" alike, which is why #597's CI failures
// could be re-run red to green on an identical SHA with nothing to read that
// said why. `available` below is the same boolean these two call sites always
// wanted — the difference is that it is now a projection of a reading that
// still knows which of the three happened.

/** How each tool is asked whether it is there. */
const COMPLIANCE_TOOL_PROBE_ARGV: Record<ComplianceTool, string[]> = {
  agnix: ["agnix", "--version"],
  reporails: ["npx", "@reporails/cli", "version"],
};

/**
 * How long each tool's probe may take (#2609).
 *
 * agnix's `--version` is a local binary answering, and keeps the shared
 * five seconds. RepoRails' `version` is not local on a fresh machine: the npm
 * wrapper installs uv when it is missing, then uvx fetches the pinned Python
 * CLI from PyPI before it prints a line — 13s cold on a laptop that already had
 * uv, and a CI runner pays the uv install as well. Under five seconds the probe
 * was killed mid-install, a cold runner read RepoRails as broken, and the
 * RepoRails cache was never written. Killing `npx` does not stop the uvx it
 * started, so whether a LATER probe found the install finished depended on
 * what ran earlier in the shard: the same SHA, two verdicts (#597).
 */
export const COMPLIANCE_TOOL_PROBE_TIMEOUT_MS: Record<ComplianceTool, number> = {
  agnix: TOOL_PROBE_TIMEOUT_MS,
  reporails: 60_000,
};

/**
 * The single seam between this module and the outside world (#597).
 *
 * Every availability question Layer 1 asks is asked here, once per tool, and
 * `probeExternalTool` is called from nowhere else in this file — two deciders
 * that agree are behaviourally one, and a second probe would survive any
 * mutation of this one.
 *
 * A caller may supply a reading per tool. That is how a test forces a tool
 * absent or errored without mutating `PATH`, which is both unavailable to a
 * test running in-process and a global mutation that leaks into whatever else
 * the suite is doing. An injected tool overrides; an omitted one still spawns,
 * so the seam cannot silently drop a tool it was not told about.
 */
export function probeComplianceTools(
  injected?: Partial<Record<ComplianceTool, ToolProbe>>,
): Record<ComplianceTool, ToolProbe> {
  const probes = {} as Record<ComplianceTool, ToolProbe>;
  for (const tool of COMPLIANCE_TOOLS) {
    const given = injected?.[tool];
    if (given) {
      probes[tool] = given;
      continue;
    }
    const [command, ...args] = COMPLIANCE_TOOL_PROBE_ARGV[tool];
    probes[tool] = probeExternalTool(command, args, {
      timeoutMs: COMPLIANCE_TOOL_PROBE_TIMEOUT_MS[tool],
      killGroup: tool === "reporails",
    });
  }
  return probes;
}

/**
 * Turns the probes into the report's own verdict about itself.
 *
 * One binding, so there is one thing to mutate, and so no branch can decide
 * separately that a report is clean enough to print a number.
 */
export function complianceReading(
  probes: Record<ComplianceTool, ToolProbe>,
): ComplianceReading {
  const unmeasured: UnmeasuredTool[] = [];
  for (const tool of COMPLIANCE_TOOLS) {
    const probe = probes[tool];
    if (probe.available) continue;
    unmeasured.push({ tool, outcome: probe.outcome, reason: probe.reason });
  }

  if (unmeasured.length === 0) {
    return { reading: "MEASURED", unmeasured: [], reason: null };
  }

  // Name every one of them. A warning that does not say what was missing is a
  // warning nobody can act on, and "a tool was unavailable" does not tell an
  // operator whether to install something or to look at a stderr line.
  const named = unmeasured.map(u => `${u.tool} (${u.outcome}): ${u.reason}`).join("; ");
  return {
    reading: "UNMEASURED",
    unmeasured,
    reason:
      `UNMEASURED: ${unmeasured.length} of ${COMPLIANCE_TOOLS.length} compliance tools did not ` +
      `answer — ${named}. The quality score is withheld rather than averaged over the tools ` +
      `that did, because a surface nobody scored has not passed and a number would say it had.`,
  };
}

/**
 * The mean RepoRails quality over the files RepoRails scored, with how many
 * files that is out of how many (#3002), or nothing when the reading says
 * nothing was measured or no file was scored. It is the surface's score only
 * when `read === of`; every reader takes the coverage from here, so none can
 * take the mean without it (#2996 labelled it where the summary printed it,
 * and the persisted report still carried a bare number).
 *
 * Averaging whatever came back is the shape this exists to refuse: with one
 * tool silent the mean is taken over the files the other tool happened to
 * reach, and it prints as an ordinary number beside an ordinary PASS.
 */
export function overallQualityOf(
  fileScores: FileScore[],
  reading: ComplianceReading,
): OverallQuality | null {
  if (reading.reading === "UNMEASURED") return null;
  const scored = fileScores.filter(hasRepoRailsScore);
  if (scored.length === 0) return null;
  return { mean: scored.reduce((sum, f) => sum + f.reporailsQuality, 0) / scored.length, ...overallQualityCoverage(fileScores) };
}

/**
 * Did RepoRails give this file a score? The one predicate the overall score,
 * its coverage and the Layer 2 file set all read (#2996), so they cannot
 * disagree about which files the mean is over.
 */
function hasRepoRailsScore(f: FileScore): f is FileScore & { reporailsQuality: number } {
  return f.reporailsQuality !== null;
}

/**
 * How many of the surface's files the overall score is the mean of (#2996).
 * Called only by `overallQualityOf`, which stores it with the mean (#3002).
 */
function overallQualityCoverage(fileScores: FileScore[]): { read: number; of: number } {
  return { read: fileScores.filter(hasRepoRailsScore).length, of: fileScores.length };
}

/**
 * The Layer 2 verdict on a generated run against its baseline (#2996): a
 * degradation, a refusal to compare, or nothing to say.
 *
 * The two scores are means, each over the files its run scored. Compared
 * across different file sets they measure different populations: a baseline
 * that scored 33 files at 7.0 against a run that scored 5 at 4.1 read as
 * "degraded from 7.0 to 4.1" though no instruction changed. So the comparison
 * is over the files both runs scored, and says so when that is not all of
 * them; with no file in common it is UNMEASURED.
 */
export function layer2Verdict(
  baseline: ComplianceReport,
  report: ComplianceReport,
): { level: "error" | "warn"; line: string } | null {
  const b = baseline.overallQuality;
  const r = report.overallQuality;
  if (b === null || r === null) {
    // A comparison that could not be made is not a comparison that passed.
    // Both sides are reported, because "which one had no number" is the first
    // thing anyone reading this will want to know. A side with a number says
    // what it covers (#3002): a bare mean over 24 of 33 files reads as the
    // surface's score.
    const scoreOf = (q: OverallQuality | null) =>
      q === null ? "no score" : `${q.mean.toFixed(1)} over ${q.read} of ${q.of} files`;
    return {
      level: "warn",
      line:
        `WARN COMPLIANCE-UNMEASURED: the Layer 2 degradation check did not run — ` +
        `baseline ${baseline.reading.reading}/${scoreOf(b)}, ` +
        `generated ${report.reading.reading}/${scoreOf(r)}` +
        (report.reading.reason ? ` — ${report.reading.reason}` : ""),
    };
  }
  // Review of #3001: compared over the files BOTH runs scored. Refusing
  // whenever the sets differed let one file RepoRails could not read on the
  // generated run turn a real drop on every other file into a warning.
  const was = new Map(baseline.files.filter(hasRepoRailsScore).map(f => [f.file, f.reporailsQuality]));
  const now = new Map(report.files.filter(hasRepoRailsScore).map(f => [f.file, f.reporailsQuality]));
  const shared = [...was.keys()].filter(f => now.has(f));
  if (shared.length === 0) {
    return {
      level: "warn",
      line:
        `WARN COMPLIANCE-UNMEASURED: the Layer 2 degradation check did not run — no file was scored by ` +
        `both runs (the baseline scored ${b.read} of ${b.of} files, the generated run ${r.read} of ${r.of}), so there is nothing to compare`,
    };
  }
  const mean = (m: Map<string, number>) => shared.reduce((sum, f) => sum + m.get(f)!, 0) / shared.length;
  const before = mean(was);
  const after = mean(now);
  const whole = shared.length === was.size && shared.length === now.size;
  const over = whole ? "" : ` over the ${shared.length} file(s) both runs scored`;
  if (after < before - 0.5) {
    return { level: "error", line: `FAIL: Scaffold degraded instruction quality from ${before.toFixed(1)} to ${after.toFixed(1)}${over}` };
  }
  if (!whole) {
    return {
      level: "warn",
      line:
        `WARN COMPLIANCE-PARTIAL: the Layer 2 degradation check compared only the ${shared.length} file(s) both runs ` +
        `scored; ${was.size - shared.length} scored only by the baseline and ${now.size - shared.length} only by the ` +
        `generated run were not compared`,
    };
  }
  return null;
}

/**
 * The tools that read one file, from a per-tool reading of whether they did.
 *
 * One binding, so a case can mutate the thing that decides coverage rather
 * than a boolean each caller re-derives. The two tools report their having
 * read a file by different routes and neither is a finding count:
 *
 * - agnix is run ONCE over the whole surface, and `runAgnixBatch` returns
 *   `null` when its reply is not a reading (`agnixReading`, #2987). A batch
 *   whose reply is a reading read every file in it, including the clean ones
 *   it says nothing about.
 * - RepoRails is run per file and returns a quality score for each, so its
 *   receipt is per file: an entry exists or it does not.
 */
export function scoredByOf(read: Record<ComplianceTool, boolean>): ComplianceTool[] {
  return COMPLIANCE_TOOLS.filter(tool => read[tool]);
}

// ── Layer 1: Template Compliance ───────────────────────────

/**
 * The compliance summary CI prints, as lines (#2983).
 *
 * It used to list only files with findings and count only those, so a file
 * RepoRails gave no reading — refused, timed out, or answered offline with no
 * quality — had no RepoRails findings and vanished from both, with nothing
 * said. On PR #2982 that hid 24 of 33 files. So the header counts files with
 * findings out of ALL the files, and one line says how many RepoRails read
 * and names every file it did not: unread is not clean.
 */
export function complianceSummaryLines(report: ComplianceReport): string[] {
  const all = report.files;
  // Review of #2986: a surface that resolved to nothing is a fact to print,
  // not a reason to print nothing.
  if (all.length === 0) return ["📋 Template Compliance: the surface resolved to no files, so nothing was checked"];
  const withFindings = all.filter(f => f.findings.length > 0);
  const lines = [
    `📋 Template Compliance (${withFindings.length} of ${all.length} files with findings, ${report.totalFindings} findings, ${report.highCount} HIGH)`,
  ];
  const q = report.overallQuality;
  if (q !== null) {
    // #2996: a mean over part of the surface says so; it is not the
    // surface's score. #3002: the coverage is the one stored with the score,
    // so the label cannot disagree with the number.
    lines.push(
      `   Overall RepoRails quality: ${q.mean.toFixed(1)}/10` +
        (q.read === q.of ? "" : ` over the ${q.read} of ${q.of} files RepoRails scored, not the surface's score`),
    );
  }
  lines.push(`   Tools: agnix=${report.toolsAvailable.agnix}, reporails=${report.toolsAvailable.reporails}`);
  // #2595: how many RepoRails readings came from the cache, so a CI log shows
  // the call count falling rather than asserting that it did.
  const c = report.reporailsCache;
  if (c) lines.push(`   RepoRails cache: ${c.hits} from cache, ${c.checked} checked (${c.path ?? "off"}; ${c.version ?? "no CLI version"})`);
  if (report.toolsAvailable.reporails) {
    const unread = all.filter(f => !f.scoredBy.includes("reporails")).map(f => f.file);
    // #2990: read for findings only (a file no agent loads, under reporails
    // the pinned version). Its findings are in the report; it has no score, so it is not in
    // the overall quality. That is not "not read", and not "scored".
    const unscored = all.filter(f => f.scoredBy.includes("reporails") && !hasRepoRailsScore(f)).map(f => f.file);
    lines.push(
      `   RepoRails read ${all.length - unread.length} of ${all.length} files` +
        (unscored.length === 0 ? "" : `; read without a score (findings kept, not in the overall quality): ${unscored.join(", ")}`) +
        (unread.length === 0 ? "" : `; no reading, so no score and not clean: ${unread.join(", ")}`),
    );
  } else {
    // The probe's outcome, not "not available": an errored probe is installed
    // and failing, a different fix from a missing one (SC-183; review of #2986).
    const p = report.toolProbes.reporails;
    lines.push(`   RepoRails did not run (${p.outcome}: ${p.reason}), so none of the ${all.length} files has a RepoRails score`);
  }
  for (const f of [...withFindings].sort((a, b) => (a.reporailsQuality ?? Infinity) - (b.reporailsQuality ?? Infinity))) {
    const q = f.reporailsQuality !== null ? `${f.reporailsQuality.toFixed(1)}/10` : "n/a";
    const high = f.findings.filter(fi => fi.severity === "HIGH").length;
    lines.push(`   ${q.padStart(6)} ${f.file} (agnix:${f.agnixFindings} rr:${f.reporailsFindings} high:${high})`);
  }
  return lines;
}

export interface TemplateComplianceOpts {
  surface?: string[];
  writeReport?: boolean;
  /**
   * Readings to use instead of spawning. Per tool — an omitted tool is still
   * probed for real.
   */
  probes?: Partial<Record<ComplianceTool, ToolProbe>>;
  /**
   * Where RepoRails readings are cached (#2595). Defaults to
   * `<root>/.rungate/reporails-cache.json`, which git ignores; `null` turns
   * the cache off.
   */
  reporailsCachePath?: string | null;
  /** The CLI version the cache key carries. Read from the RepoRails probe's answer when omitted. */
  reporailsVersion?: string;
  /** The per-file RepoRails call. A seam for tests, which count the calls. */
  reporailsRunner?: (path: string) => Promise<RepoRailsOutput | null>;
}

export async function runTemplateCompliance(
  root: string,
  opts?: TemplateComplianceOpts,
): Promise<ComplianceReport> {
  const files = collectComplianceSurface(root, opts?.surface);

  const toolProbes = probeComplianceTools(opts?.probes);
  const reading = complianceReading(toolProbes);
  const agnixAvailable = toolProbes.agnix.available;
  const reporailsAvailable = toolProbes.reporails.available;

  // agnix: batch mode works fine for file attribution
  const agnixByFile = new Map<string, AgnixDiagnostic[]>();
  // RepoRails: per-file mode — batch drops findings for small files
  const rrByFile = new Map<string, { quality: number | null; findings: RepoRailsFinding[] }>();

  // Whether the batch answered at all. `agnixAvailable` says the probe found
  // the binary; this says the run over this surface produced a reading.
  let agnixRead = false;

  if (agnixAvailable && files.length > 0) {
    const results = runAgnixBatch(files);
    if (results) {
      agnixRead = true;
      for (const d of results) {
        const key = d.file;
        if (!agnixByFile.has(key)) agnixByFile.set(key, []);
        agnixByFile.get(key)!.push(d);
      }
    }
  }

  // #2595: a file whose content and CLI version are in the cache is not
  // checked again. A refused reading (null) is never stored, so the next run
  // asks again rather than carrying a refusal forward as a reading.
  let reporailsCache: ComplianceReport["reporailsCache"];
  if (reporailsAvailable && files.length > 0) {
    const cachePath = opts?.reporailsCachePath === undefined
      ? join(root, REPORAILS_CACHE_REL)
      : opts.reporailsCachePath;
    // The version is what the probe's `npx @reporails/cli version` printed:
    // one spawn, one decider (#597). None means no cache this run, because a
    // key without a version would carry a reading across a CLI upgrade.
    const version = cachePath === null ? null : (opts?.reporailsVersion ?? toolProbes.reporails.answer ?? null);
    const cache: ReporailsCache | null =
      cachePath !== null && version !== null ? loadReporailsCache(cachePath, isRepoRailsFinding) : null;
    const now = Date.now();
    // A file that cannot be read here gets no key: it is a miss and is
    // checked, never a crash that loses every other file's reading (#2608).
    const keyOf = (f: string): string | null => {
      if (!cache || version === null) return null;
      try {
        return reporailsCacheKey(readFileSync(f, "utf-8"), version);
      } catch {
        return null;
      }
    };
    const keys = files.map(keyOf);
    const toCheck: number[] = [];
    let hits = 0;
    files.forEach((filePath, i) => {
      const key = keys[i];
      const hit = cache && key ? freshReading(cache, key, now) : null;
      // A cached entry that is not a reading is a miss. One with a null
      // quality is a reading of findings with no score (#2990, which reverses
      // review of #2986: the pinned reporails yields such a reading fresh).
      const cached = hit ? repoRailsFileReading(hit) : null;
      if (cached) {
        hits++;
        rrByFile.set(relative(root, filePath), cached);
      } else {
        toCheck.push(i);
      }
    });
    const runner = opts?.reporailsRunner ?? runRepoRailsOne;
    const results = await mapWithConcurrency(toCheck.map(i => files[i]!), REPORAILS_CONCURRENCY, runner);
    toCheck.forEach((i, j) => {
      const result = results[j];
      const fileReading = result
        ? repoRailsFileReading({ quality: result.quality, findings: Object.values(result.files).flatMap(d => d.findings) })
        : null;
      if (!fileReading) return;
      rrByFile.set(relative(root, files[i]!), fileReading);
      const key = keys[i];
      if (cache && key) cache.entries[key] = { ...fileReading, at: new Date(now).toISOString() };
    });
    if (cache && cachePath !== null && toCheck.length > 0) saveReporailsCache(cachePath, cache.entries, now);
    reporailsCache = { path: cachePath, version, hits, checked: toCheck.length, unreadable: cache?.unreadable ?? null };
    if (cache?.unreadable) console.warn(`WARN REPORAILS-CACHE-UNREADABLE: ${cache.unreadable} — every file was checked again`);
  }

  const fileScores: FileScore[] = [];

  for (const filePath of files) {
    const relPath = relative(root, filePath);
    const findings: InstructionFinding[] = [];
    let reporailsQuality: number | null = null;

    const agnixResults = agnixByFile.get(relPath) || agnixByFile.get(filePath) || [];
    for (const d of agnixResults) {
      findings.push({
        file: relPath,
        line: d.line,
        rule: `AGNIX-${d.rule}`,
        source: "agnix",
        severity: mapAgnixSeverity(d.level, d.rule_severity),
        category: d.category || "general",
        message: d.message,
        suggestion: d.suggestion || "",
      });
    }

    const rrData = rrByFile.get(relPath) || rrByFile.get(filePath);
    if (rrData) {
      reporailsQuality = rrData.quality;
      for (const f of rrData.findings) {
        findings.push({
          file: relPath,
          line: f.line,
          rule: `REPORAILS-${f.rule}`,
          source: "reporails",
          severity: mapRepoRailsSeverity(f.severity),
          category: f.category || "general",
          message: f.message,
          suggestion: f.fix || "",
        });
      }
    }

    fileScores.push({
      file: relPath,
      agnixFindings: findings.filter(f => f.source === "agnix").length,
      reporailsFindings: findings.filter(f => f.source === "reporails").length,
      reporailsQuality,
      findings,
      scoredBy: scoredByOf({ agnix: agnixRead, reporails: rrData !== undefined }),
    });
  }

  const totalFindings = fileScores.reduce((sum, f) => sum + f.findings.length, 0);
  const highCount = fileScores.reduce(
    (sum, f) => sum + f.findings.filter(fi => fi.severity === "HIGH").length,
    0,
  );

  const report: ComplianceReport = {
    timestamp: new Date().toISOString(),
    layer: "template",
    surface: files.map(f => relative(root, f)),
    files: fileScores,
    overallQuality: overallQualityOf(fileScores, reading),
    totalFindings,
    highCount,
    toolsAvailable: { agnix: agnixAvailable, reporails: reporailsAvailable },
    toolProbes,
    reading,
    ...(reporailsCache === undefined ? {} : { reporailsCache }),
  };

  if (opts?.writeReport !== false) {
    const outDir = join(root, ".rungate");
    if (!existsSync(outDir)) mkdirSync(outDir, { recursive: true });
    writeFileSync(
      join(outDir, "compliance-report.json"),
      JSON.stringify(report, null, 2),
    );
  }

  // SC-183 keeps its marker, but only for the state it describes: a tool that
  // ran and failed is not one that is missing, and telling an operator to
  // install something already installed is the advice the collapsed boolean
  // used to give.
  for (const u of reading.unmeasured) {
    if (u.outcome !== "absent") continue;
    console.warn(`WARN TOOL-NOT-INSTALLED-${u.tool}: ${u.reason} — install it, then re-run`);
  }
  if (reading.reason) console.warn(`WARN COMPLIANCE-${reading.reason}`);

  return report;
}

// ── Layer 2: Generated Compliance ──────────────────────────

export async function runGeneratedCompliance(
  root: string,
  baselineReport?: ComplianceReport,
): Promise<ComplianceReport> {
  const report = await runTemplateCompliance(root, { writeReport: false });
  report.layer = "generated";

  const verdict = baselineReport ? layer2Verdict(baselineReport, report) : null;
  if (verdict?.level === "error") console.error(verdict.line);
  else if (verdict) console.warn(verdict.line);

  const outDir = join(root, ".rungate");
  if (!existsSync(outDir)) mkdirSync(outDir, { recursive: true });
  writeFileSync(
    join(outDir, "compliance-generated.json"),
    JSON.stringify(report, null, 2),
  );

  return report;
}
