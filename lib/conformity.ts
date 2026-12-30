/**
 * Exportable conformity test functions.
 *
 * Projects import these and pass their root path:
 *   import { runScaffoldConformity, runSpecDiscovery, runSpecDrift } from "rungate/lib/conformity";
 *   runScaffoldConformity(import.meta.dir + "/..");
 */
import { beforeAll, describe, test, expect } from "bun:test";
import { existsSync, lstatSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import type { Dirent } from "fs";
import { collectSpecFiles } from "./spec-files";
import { skipLine } from "./derived-spec";
import { maySpecBeWritten, writeSpec } from "./write-spec";
import {
  ambiguousSpecNames,
  readSpecRequirements,
  requirementViolations,
  specIsReferenced,
  testableViolations,
} from "./spec-requirements";
import { lastCommitDates } from "./git-dates";
import { spawnSync } from "child_process";
import { join, dirname, sep } from "path";
import { fileURLToPath } from "url";
import { deriveDirectoryName } from "../scripts/split-spec";
import {
  type BehavioralCacheState,
  type BehavioralCensus,
  type BehavioralReadingKind,
  behavioralCachePath,
  behavioralCensus,
  behavioralCensusLine,
  behavioralReading,
  readCache,
} from "./behavioral-cache";
import { configuredSessionProfiles, configuredSurfaceBudget, tryLoadRungateConfig } from "./config-loader";
import {
  isSurfaceUnreadable,
  judgeConsumerBudget,
  heaviestPeakBytes,
  measureConcurrentLoad,
  measureSessionProfiles,
  overPeakBudget,
  overPeakReport,
  profileOverBudget,
  profileReport,
  type ProfileReading,
} from "../scripts/check-instruction-surface";
import {
  type ProtectionFacts,
  type ProtectionProbe,
  githubProtectionProbe,
  protectionSubject,
  readFindingDisposition,
  readMergeSerialisation,
  readPushCi,
  readThreadProducer,
  readAnsweredGate,
  readAnsweredWorkflow,
  readSecurityGate,
  readSecurityPass,
  unmeasuredPushCi,
} from "./branch-protection";
import { protectOneMergeBaseDecision, shortContexts } from "./protect-merge-base";
import { stripJsComments } from "./strip-js-comments";
import { remedyMessage } from "./check-remedy";
import { governsOf, isValidGoverns } from "./spec-registry";
import { parseScDeclarations } from "./sc-ids";
import { isHarnessItself } from "./harness-identity";
import {
  FALLOW_BUDGET_MS,
  fallowAvailable,
  runFallowJson,
  warmFallow,
  type FallowReading,
  type FallowUnavailable,
} from "./fallow-availability";
import {
  briefReferenceReading,
  unmeasuredBriefReferenceNotice,
  unresolvableBriefReferenceMessage,
} from "./brief-references";
import { tsconfigVerdict, TS_SOURCE_DIRS } from "./typescript-project";
import { featureFiles } from "./feature-files";
import { treeReading, validateManifestText, type FeatureManifest } from "./feature-manifest";
import { COMPUTED, COMPUTED_SEGMENT, scanRoutesAndPages, sourceFiles } from "./route-scan";
import { readSuccessDoc, readSuccessTemplate, successViolations } from "./success-doc";
import {
  AI_REVIEW_AUTH_PRECEDENCE,
  AI_REVIEW_AUTH_STEP_ID,
  AI_REVIEW_JOB,
  AI_REVIEW_MODES,
  AI_REVIEW_MODE_NONE,
  AI_REVIEW_MODE_VERTEX,
  AI_REVIEW_REQUIRE_VAR,
  AI_REVIEW_VERTEX_AUTH_STEP_ID,
  AI_REVIEW_WORKFLOW_FILE,
} from "./scaffold/ai-review-step";
import { workflowOverrides } from "./scaffold/managed-workflow";
import { workflowDrift } from "./scaffold/workflow-drift";
import { workflowCensus } from "./scaffold/workflow-census";
import { boardInput } from "./scaffold/adr-accepted-workflow";
import { expectedBoardKeys } from "./scaffold/board-keys";

/**
 * The per-test budget for every check the generated conformity suite
 * registers (#2384). The generated `test/scaffold-conformity.test.ts` passes
 * it to `setDefaultTimeout` before it registers anything.
 *
 * Several checks here walk the whole tree. A consumer's runner took longer
 * than bun's 5000ms default on three checks and one hook:
 *  - HYGIENE-3 took 19915.54ms;
 *  - WARN HYGIENE-6 timed out in three runs;
 *  - CONFIG-1 took 30.9s;
 *  - the closing `writeFindingsReport` hook took 7526.04ms.
 * The consumer cannot fix that, because the file is regenerated. A timeout
 * carries no message (#804), so it reads as a failed check when only the
 * clock ran out.
 *
 * It is declared once, for the whole file, rather than on the three checks
 * the issue named. `lib/gate-timeouts.ts` gives the reason: a
 * budget written on named tests covers those tests, and the next scan added
 * gets nothing. A check that sets its own budget keeps it; the fallow checks
 * pass `FALLOW_BUDGET_MS`.
 *
 * Why 60s. The slowest reading was 30.9s, so this gives about twice that. It
 * is half of `GATE_TEST_TIMEOUT_MS`, which covers checks that start a real
 * compiler. These checks start nothing.
 *
 * Measured on bun 1.3.14: a synchronous test cannot be interrupted, and it is
 * marked timed out only after it finishes. So this number decides the
 * verdict. It does not change how long a scan runs.
 * `test/conformity-suite-budget.test.ts` runs the generated line to prove it.
 */
export const CONFORMITY_TEST_BUDGET_MS = 60_000;

// ── Shared utilities ────────────────────────────────────────

/**
 * Whether `text` holds a `[...]` span with something between the brackets: the
 * reading of `/\[[^\]]+\]/`, in one pass. The regex starts a scan at every
 * `[` and runs to the end of the text, so a long run of `[` costs the square of
 * its length (CodeQL js/polynomial-redos, #3643). Each `]` closes the segment
 * since the last `]`, and that segment names a span when its first `[` has at
 * least one character after it.
 */
export function hasBracketedSpan(text: string): boolean {
  let segmentStart = 0;
  let open = text.indexOf("[");
  for (let close = text.indexOf("]"); close !== -1 && open !== -1; close = text.indexOf("]", segmentStart)) {
    // Rescan for "[" only once the cached one lies behind the segment; with
    // none left anywhere, no later segment can name a span.
    if (open < segmentStart) open = text.indexOf("[", segmentStart);
    if (open === -1) return false;
    if (open < close - 1) return true;
    segmentStart = close + 1;
  }
  return false;
}

export function parseFrontmatter(content: string): Record<string, string> | null {
  const match = content.match(/^---\n([\s\S]*?)\n---/);
  if (!match) return null;
  const fields: Record<string, string> = {};
  const lines = match[1].split("\n");
  for (let i = 0; i < lines.length; i++) {
    const kv = lines[i].match(/^(\w[\w-]*):(.+)$/);
    if (kv) {
      fields[kv[1]] = kv[2].trim();
      continue;
    }
    // Block-style key — `tiers:` with its value on the indented lines below.
    // Without this branch the key reads as ABSENT, so a presence check on a
    // field that is plainly there (marcus.md's `tiers`, SC-423) fails against
    // correct input. The value is the flattened block, which is enough for the
    // presence and substring checks the conformity matchers make of it.
    const blockKey = lines[i].match(/^(\w[\w-]*):\s*$/);
    if (!blockKey) continue;
    const block: string[] = [];
    while (i + 1 < lines.length && /^\s+\S/.test(lines[i + 1])) {
      block.push(lines[++i].trim());
    }
    fields[blockKey[1]] = block.join("; ");
  }
  return fields;
}

/**
 * SC-286: Resolve and validate file paths - reject traversal and absolute paths
 * Returns resolved path or null if path is unsafe
 */
export function resolveAndContain(root: string, target: string): string | null {
  // Reject path traversal
  if (target.includes("../")) return null;
  // Reject absolute paths
  if (target.startsWith("/")) return null;
  // Allow normal relative paths (including those with dots in filenames like .rungate)
  return join(root, target);
}

/**
 * Resolve the actual .git directory, handling worktrees where .git is a file
 * containing "gitdir: /path/to/real/gitdir".
 */
function resolveGitDir(root: string): string {
  const dotGit = join(root, ".git");
  if (!existsSync(dotGit)) return dotGit;
  const stat = statSync(dotGit);
  if (stat.isDirectory()) return dotGit;
  // Worktree: .git is a file with "gitdir: <path>"
  const content = readFileSync(dotGit, "utf-8").trim();
  const match = content.match(/^gitdir:\s*(.+)$/);
  if (match) {
    const gitdir = match[1].trim();
    // gitdir may be absolute or relative
    return gitdir.startsWith("/") ? gitdir : join(root, gitdir);
  }
  return dotGit;
}

/**
 * Resolve a file path that starts with .git/ through the worktree-aware git dir.
 * For non-.git paths, returns the normal join(root, file).
 */
function resolveFilePath(root: string, file: string): string {
  if (file.startsWith(".git/")) {
    const gitDir = resolveGitDir(root);
    // For worktrees, hooks live in the main repo's hooks dir, not the worktree gitdir.
    // The worktree gitdir (e.g. .git/worktrees/name/) doesn't have hooks/.
    // Walk up to the main .git dir if we're in a worktree subdir.
    const suffix = file.slice(".git/".length); // e.g. "hooks/pre-commit"
    const resolved = join(gitDir, suffix);
    if (existsSync(resolved)) return resolved;
    // Try the common dir (main repo .git) for shared resources like hooks
    const commonDirFile = join(gitDir, "commondir");
    if (existsSync(commonDirFile)) {
      const commonDir = readFileSync(commonDirFile, "utf-8").trim();
      const commonResolved = commonDir.startsWith("/")
        ? join(commonDir, suffix)
        : join(gitDir, commonDir, suffix);
      if (existsSync(commonResolved)) return commonResolved;
    }
    return resolved;
  }
  return join(root, file);
}

export { SIGNAL_PHRASE_PATTERNS } from "./signal-phrases";

// ── Structured findings (machine-readable for agents) ──────

export interface ConformityFinding {
  ruleId: string;
  severity: "FAIL" | "WARN";
  file: string;
  message: string;
  fixCommand?: string;
}

export interface ConstraintCandidate {
  rule: string;
  source: string;
  hash: string;
  status: "pending" | "applied" | "rejected";
}

export interface StalenessEntry {
  file: string;
  daysSince: number;
  threshold: number;
  type: string;
}

const _findings: ConformityFinding[] = [];
const _candidates: ConstraintCandidate[] = [];
const _staleness: StalenessEntry[] = [];
let _behavioralCount = 0;

export function addFinding(finding: ConformityFinding): void {
  _findings.push(finding);
}

export function addCandidate(candidate: ConstraintCandidate): void {
  _candidates.push(candidate);
}

export function addStaleness(entry: StalenessEntry): void {
  _staleness.push(entry);
}

export function getFindings(): ConformityFinding[] {
  return [..._findings];
}

export function getCandidates(): ConstraintCandidate[] {
  return [..._candidates];
}

export function getStaleness(): StalenessEntry[] {
  return [..._staleness];
}

export function clearFindings(): void {
  _findings.length = 0;
  _candidates.length = 0;
  _staleness.length = 0;
  _behavioralCount = 0;
  for (const k of Object.keys(_behavioralReadings) as BehavioralReadingKind[]) {
    _behavioralReadings[k] = 0;
  }
  _behavioralCacheStates = [];
  _behavioralUnmeasured.length = 0;
}

export function addBehavioralCount(count: number): void {
  _behavioralCount += count;
}

export function getBehavioralCount(): number {
  return _behavioralCount;
}

/**
 * Every ticked `(behavioral)` criterion the run saw, and what the cache said
 * about it (#758).
 *
 * `_behavioralCount` counts the ones that were ROUTED — the ones with no
 * fresh reading — and a criterion that was measured and passed never reaches
 * it. So `behavioralCount: 0` is produced by a run in which everything was
 * measured AND by a run in which there are no behavioral criteria at all,
 * and the number that matters — how many went unread — was never written
 * down anywhere.
 */
const _behavioralReadings: Record<BehavioralReadingKind, number> = {
  "fresh-pass": 0, "fresh-fail": 0, stale: 0, absent: 0,
};
let _behavioralCacheStates: BehavioralCacheState[] = [];
const _behavioralUnmeasured: string[] = [];

export function addBehavioralCensus(c: BehavioralCensus): void {
  for (const k of Object.keys(_behavioralReadings) as BehavioralReadingKind[]) {
    _behavioralReadings[k] += c.counts[k];
  }
  if (!_behavioralCacheStates.includes(c.cacheState)) _behavioralCacheStates.push(c.cacheState);
  _behavioralUnmeasured.push(...c.unmeasured);
}

/**
 * The run's whole behavioral reading, as a figure.
 *
 * `reading` is derived here and nowhere else, from the same lists the counts
 * are projections of — a second boolean beside it would always agree with it.
 * An empty population is UNMEASURED, because zero unread criteria out of zero
 * criteria is the number a scan that collected nothing also produces.
 */
export function getBehavioralReading(): {
  reading: "MEASURED" | "UNMEASURED";
  counts: Record<BehavioralReadingKind, number>;
  unmeasured: string[];
  cacheStates: BehavioralCacheState[];
  total: number;
} {
  const total = Object.values(_behavioralReadings).reduce((a, b) => a + b, 0);
  return {
    reading: total > 0 && _behavioralUnmeasured.length === 0 ? "MEASURED" : "UNMEASURED",
    counts: { ..._behavioralReadings },
    unmeasured: [..._behavioralUnmeasured],
    cacheStates: [..._behavioralCacheStates],
    total,
  };
}

// ── Auto-flip: track passing SCs and flip checkboxes ────────

interface PassingSC {
  id: string;
  specPath: string;
}

const _passingSCs: PassingSC[] = [];

export function recordPassingSC(id: string, specPath: string): void {
  _passingSCs.push({ id, specPath });
}

export function getPassingSCs(): readonly PassingSC[] {
  return _passingSCs;
}

/**
 * Flip `- [ ] SC-N` to `- [x] SC-N` for every SC recorded as passing in this
 * process.
 *
 * DELIBERATELY HAS NO AUTOMATIC CALLER (#86). It used to run from an afterAll
 * inside runScaffoldConformity, which made a test run mutate the spec files
 * that the next run's test collection reads from — the suite alternated
 * between 57 and 99 tests and reported 0 fail either way.
 *
 * Routine syncing is scripts/sync-sc-status.ts, run on purpose; the `posttest`
 * hook only reports what it would flip (--dry-run, #4619), because a hook that
 * wrote ticked criteria nobody had decided. Call this only from an
 * explicitly-invoked command, never from a test lifecycle hook.
 */
export function flipPassingCheckboxes(): number {
  const byFile = new Map<string, Set<string>>();
  for (const { id, specPath } of _passingSCs) {
    if (!byFile.has(specPath)) byFile.set(specPath, new Set());
    byFile.get(specPath)!.add(id);
  }

  let flipped = 0;
  for (const [specPath, ids] of byFile) {
    if (!existsSync(specPath)) continue;
    let content = readFileSync(specPath, "utf-8");

    // #1286: the second checkbox flipper, asked BEFORE any counting. A tick
    // on a spec a generator owns is discarded at the next regeneration,
    // after breaking whatever pins the file — and a criterion counted as
    // flipped in a file nobody wrote is a number that means nothing.
    // #1552: the question is asked twice here and that is deliberate — once
    // early so `flipped` does not count a file nobody wrote, and once inside
    // `writeSpec`. Two consults of ONE decider, both landing on `mayWrite`.
    const early = maySpecBeWritten(content);
    if (!early.allowed) {
      console.warn(skipLine(specPath, early.reading));
      continue;
    }

    let changed = false;
    for (const id of ids) {
      const unchecked = `- [ ] ${id}:`;
      if (content.includes(unchecked)) {
        content = content.replace(unchecked, `- [x] ${id}:`);
        changed = true;
        flipped++;
      }
    }
    if (changed) writeSpec(specPath, content);
  }
  return flipped;
}

export function writeFindingsReport(root: string): string {
  const reportPath = join(root, ".rungate", "conformity-findings.json");
  const dir = join(root, ".rungate");
  if (!existsSync(dir)) {
    require("fs").mkdirSync(dir, { recursive: true });
  }
  require("fs").writeFileSync(reportPath, JSON.stringify({
    timestamp: new Date().toISOString(),
    total: _findings.length + _candidates.length + _staleness.length,
    failures: _findings.filter(f => f.severity === "FAIL").length,
    warnings: _findings.filter(f => f.severity === "WARN").length,
    candidateCount: _candidates.length,
    behavioralCount: _behavioralCount,
    behavioral: getBehavioralReading(),
    staleCount: _staleness.length,
    findings: _findings,
    constraintCandidates: _candidates,
    staleness: _staleness,
  }, null, 2));
  return reportPath;
}

export interface ParsedSC {
  id: string;
  statement: string;
  specFile: string;
  /**
   * Whether the SC's checkbox is ticked — `- [x]` rather than `- [ ]`.
   *
   * This drives the whole binding: a CHECKED SC claims to be done, so it is
   * run as a real assertion and may fail the suite; an UNCHECKED one is work
   * not started, so it is emitted as `test.todo`. Optional only because
   * ParsedSC is constructed by hand in a dozen call sites that predate the
   * field; `extractSCs` always sets it, and the planner treats a missing
   * value as unchecked.
   */
  checked?: boolean;
}

/** A ParsedSC as produced by extractSCs, where the checkbox state is known. */
export interface ExtractedSC extends ParsedSC {
  checked: boolean;
}

// ── Behavioral SC detection ───────────────────────────────

/**
 * Detects whether an SC has the (behavioral) suffix, indicating it requires
 * runtime verification (agent sessions, transcripts, auditing) and cannot
 * be tested by static file checks.
 */
export function isBehavioralSC(sc: ParsedSC): boolean {
  return /\(behavioral\)\s*$/.test(sc.statement);
}

/**
 * Counts behavioral SCs in a list.
 */
export function countBehavioralSCs(scs: ParsedSC[]): number {
  return scs.filter(isBehavioralSC).length;
}

/**
 * Returns the routing annotation for behavioral SCs.
 * Behavioral SCs are verified via SESSION-AUDIT-SPEC's two feedback loops,
 * not via static conformity checks.
 */
export function getBehavioralRouting(sc: ParsedSC): string | null {
  if (!isBehavioralSC(sc)) return null;
  return "Verified via SESSION-AUDIT-SPEC § Two Feedback Loops (runtime behavioral check)";
}

/**
 * Returns an AssertionFn for a behavioral SC when cached results exist.
 * Returns null when no fresh cache entry exists (treated as unmatchable).
 * Stale entries (>= 7 days old) return null so they're treated as unmatchable.
 */
export function behavioralPattern(sc: ParsedSC, cachePath: string): ((root: string) => void) | null {
  const entry = readCache(cachePath)[sc.id];
  // One decider for "is there a fresh reading", shared with the census that
  // reports how many there are (#758). Asking `readFreshCache` here and
  // `behavioralReading` there would be two guards over one question, always
  // agreeing, and the count would be unfalsifiable against the routing.
  if (!behavioralReading(entry).startsWith("fresh")) return null;
  if (!entry) return null;

  return (_root: string) => {
    if (!entry.passed) {
      throw new Error(`Behavioral SC ${sc.id} failed: ${entry.evidence}`);
    }
  };
}

/**
 * Pull every success criterion out of a spec, in BOTH checkbox states.
 *
 * This used to be `/^- \[ \] (SC-\w+)/` — unchecked only. Every SC marked
 * done was therefore invisible to the engine: 261 of them in this repo,
 * none asserted, and the suite reported 0 fail because it never looked.
 * Narrowing this pattern again is caught by the floor test in
 * test/phase-1-5.test.ts.
 *
 * The pattern itself moved to `lib/sc-ids.ts` (#330). It was one of four
 * copies in the tree, each with a different idea of what an id looks like:
 * this one admitted `SC-\w+`, the coverage lookup and the uniqueness guard
 * only `SC-\d+`, so an anti-criterion was a declaration to this reader and
 * invisible to the other two.
 */
export function extractSCs(content: string, specFile: string): ExtractedSC[] {
  return parseScDeclarations(content, specFile);
}

export interface SpecMetadata {
  scs: ExtractedSC[];
  compliance: "strict" | "permissive";
  status: "active" | "draft";
}

export function collectTestableSpecs(root: string, extraSpecDirs?: string[]): Map<string, SpecMetadata> {
  const specMap = new Map<string, SpecMetadata>();

  const localSpecs = join(root, "specs");
  if (existsSync(localSpecs)) {
    for (const f of collectSpecFiles(localSpecs)) {
      const content = readFileSync(join(localSpecs, f), "utf-8");
      const fm = parseFrontmatter(content);
      if (fm?.testable === "true") {
        const compliance = fm?.compliance === "permissive" ? "permissive" : "strict";
        const scs = extractSCs(content, f);
        const hasCheckedSC = /- \[x\] SC-/i.test(content);
        specMap.set(f, {
          scs,
          compliance,
          status: hasCheckedSC ? "active" : "draft",
        });
      }
    }
  }

  for (const dir of extraSpecDirs || []) {
    if (!existsSync(dir)) continue;
    for (const f of readdirSync(dir).filter(f => f.endsWith(".md"))) {
      const content = readFileSync(join(dir, f), "utf-8");
      const fm = parseFrontmatter(content);
      if (fm?.testable !== "true") continue;
      const governs = fm?.governs || "";
      if (!governs.toLowerCase().includes("scaffold") && !governs.toLowerCase().includes("universal")) continue;
      const compliance = fm?.compliance === "permissive" ? "permissive" : "strict";
      const hasCheckedSC = /- \[x\] SC-/i.test(content);
      const specFile = `${dir.split("/").pop()}/${f}`;
      specMap.set(specFile, {
        scs: extractSCs(content, specFile),
        compliance,
        status: hasCheckedSC ? "active" : "draft",
      });
    }
  }

  return specMap;
}

// ── Pattern matchers ────────────────────────────────────────

type AssertionFn = (root: string) => void;
type MatcherHandler = (sc: ParsedSC, match: RegExpMatchArray) => AssertionFn | null;

// Config loading with caching
const _registryCache = new Map<string, Array<{ name: string; regex: string }>>();

/**
 * Project-owned conformity exemptions, read from
 * `<root>/.claude/conformity-allowlists.json`.
 *
 * A file rather than a constant because the callers that need it differ in
 * editability: test/scaffold-conformity.test.ts is harness-managed and
 * regenerated on re-scaffold, so a list written into it would be silently
 * wiped. Keying on `root` is also what keeps a consumer from inheriting
 * rungate's exemptions, which is the defect this replaced.
 *
 * Absent or unreadable means no exemptions adopted, and the checks report
 * advisory rather than failing. That is deliberate: before #80 they could not
 * fail at all, so a missing file must not break an existing consumer.
 */
function loadConformityAllowlists(root: string): {
  untestedSpecs?: string[];
  orphanFiles?: string[];
} {
  try {
    const p = join(root, ".claude", "conformity-allowlists.json");
    if (!existsSync(p)) return {};
    const parsed = JSON.parse(readFileSync(p, "utf-8"));
    return {
      untestedSpecs: Array.isArray(parsed.untestedSpecs) ? parsed.untestedSpecs : undefined,
      orphanFiles: Array.isArray(parsed.orphanFiles) ? parsed.orphanFiles : undefined,
    };
  } catch {
    return {};
  }
}

/**
 * The exemption lists in a conformity-allowlists file, keyed by list name.
 *
 * Every array-valued key is read, not just the two `loadConformityAllowlists`
 * consumes. A list added later must be covered by the growth check the day it
 * appears, not the day someone remembers to add it here — the opposite
 * arrangement is how an exemption mechanism acquires an unwatched corner.
 */
export function allowlistEntries(json: string): Record<string, string[]> {
  const parsed = JSON.parse(json);
  const lists: Record<string, string[]> = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (Array.isArray(value)) lists[key] = value.map(String);
  }
  return lists;
}

/**
 * Entries present in `headJson` and absent from `baseJson` (#302).
 *
 * The existing ratchet enforces STALENESS — an entry that stops being a
 * violation fails the build — and that half is real. It does not enforce
 * GROWTH: a new entry for a genuinely new violation is not stale, so every
 * check passes. An agent could introduce a violation and exempt it in the
 * same commit, which is the one move this harness exists to prevent — an
 * agent must not be able to pass a gate by editing the gate.
 *
 * Direction is the whole point. REMOVALS always pass: an agent that fixes a
 * violation and delists it is the case the ratchet is for, and refusing that
 * would trade one outage for another. Only additions are reported.
 *
 * Comparing against `origin/main` rather than the merge base is deliberate
 * and safe in the direction that matters: entries added on main that a branch
 * does not carry read as REMOVALS and pass, so the base can be stale without
 * producing a false refusal.
 */
export function allowlistAdditions(baseJson: string, headJson: string): string[] {
  const base = allowlistEntries(baseJson);
  const head = allowlistEntries(headJson);
  const added: string[] = [];
  for (const [list, entries] of Object.entries(head)) {
    const before = new Set(base[list] ?? []);
    for (const entry of entries) {
      if (!before.has(entry)) added.push(`${list}: ${entry}`);
    }
  }
  return added;
}

/**
 * Report a check that did not run, rather than returning silently.
 *
 * A bare `return` on a missing directory reads as a pass in every report, which
 * is the same failure as the `expect(true).toBe(true)` bodies removed in #80 —
 * the check contributes a green tick while verifying nothing. Wording matches
 * the fallow skips so skipped checks are greppable as one class.
 */
function checkSkipped(check: string, reason: string): void {
  console.warn(`SKIP ${check}: ${reason} — this check did NOT run.`);
}

function loadBuiltInRegistry(): Array<{ name: string; regex: string }> {
  const key = "__builtin__";
  if (_registryCache.has(key)) return _registryCache.get(key)!;
  const configPath = join(dirname(fileURLToPath(import.meta.url)), "..", "config", "matcher-registry.json");
  const entries: Array<{ name: string; regex: string }> = JSON.parse(readFileSync(configPath, "utf-8"));
  _registryCache.set(key, entries);
  return entries;
}

/**
 * Load the matcher registry, optionally merging consumer-defined custom matchers.
 *
 * When projectRoot is provided, looks for .claude/rungate.json in that directory
 * and merges any `customMatchers` array entries with the built-in registry.
 * Consumer entries with the same `name` as a built-in entry override the built-in.
 */
/**
 * `allowBuiltInOverride` is the difference between the AUTHORING view and the
 * VERIFICATION view of the same config, and the two must not be the same.
 *
 * A consumer may name a custom matcher after a built-in, and `create-spec`
 * honours it — that is a documented feature and extending the vocabulary is
 * the point of custom matchers. But the conformity engine is verifying the
 * very project that wrote that config, and `.claude/rungate.json` shadowing
 * `content-contains` with a regex that matches nothing would switch the
 * check off from inside the subject under test. The run would stay green and
 * report nothing unusual, which is the defect class this repo exists to
 * catch, arriving through its own extension point.
 *
 * So the engine takes `allowBuiltInOverride: false`: a consumer may ADD a
 * matcher, never REPLACE one. A shadowing entry is dropped and named, rather
 * than dropped quietly, because a consumer who meant it needs to know it did
 * not take effect.
 *
 * This only became reachable when the runner started passing its project root
 * (#212). Before that the engine ignored consumer config entirely, which is
 * why the asymmetry had never had to be stated.
 */
function loadRegistry(
  projectRoot?: string,
  opts?: { allowBuiltInOverride?: boolean },
): Array<{ name: string; regex: string }> {
  const allowOverride = opts?.allowBuiltInOverride ?? true;
  const cacheKey = `${projectRoot ?? "__builtin__"}::${allowOverride ? "permissive" : "strict"}`;
  if (_registryCache.has(cacheKey)) return _registryCache.get(cacheKey)!;

  const builtIn = loadBuiltInRegistry();
  if (!projectRoot) {
    return builtIn;
  }

  // Consumer custom matchers, via the loader (ADR-002 D1, #309). Reading the
  // monolith directly saw nothing on a project that had migrated to the
  // directory layout, so a consumer's custom matchers silently stopped
  // existing the moment they ran the scaffold that migrates them.
  // Named without constructing the path — the loader resolves either layout,
  // so there is no single file to point at, and spelling one out here would
  // be the very access CONFIG-1 forbids in the file that hosts CONFIG-1.
  const configDesc = `the rungate config under ${projectRoot}`;
  let customMatchers: Array<{ name: string; regex: string }>;
  try {
    const config = tryLoadRungateConfig(projectRoot);
    if (!config) {
      _registryCache.set(cacheKey, builtIn);
      return builtIn;
    }
    customMatchers = (config as { customMatchers?: Array<{ name: string; regex: string }> })
      .customMatchers ?? [];
  } catch (err) {
    // Falling back to the built-ins is right — one consumer's broken config
    // must not take the engine's own matchers down with it. Doing it in
    // silence was not: every SC written against a custom matcher then reads
    // as unrecognised, with nothing anywhere saying the config failed to
    // parse (#212).
    //
    // The error's TYPE is reported and its message is not. A parse failure's
    // message routinely quotes the bytes around the offending position, and
    // this file is a project's own config — echoing its contents into build
    // logs is how a secret in a misplaced field reaches somewhere it was
    // never meant to go.
    console.warn(
      `WARN: ${configDesc} could not be read as JSON (${err instanceof Error ? err.name : "error"}; ` +
        `message withheld — it can quote file contents). ` +
        `Falling back to the built-in matcher registry — any customMatchers in that file are NOT loaded, ` +
        `so SCs written against them will be reported as having no matcher.`,
    );
    _registryCache.set(cacheKey, builtIn);
    return builtIn;
  }

  if (customMatchers.length === 0) {
    _registryCache.set(cacheKey, builtIn);
    return builtIn;
  }

  const builtInNames = new Set(builtIn.map((e) => e.name));
  const accepted: Array<{ name: string; regex: string }> = [];
  for (const candidate of customMatchers) {
    if (!allowOverride && builtInNames.has(candidate.name)) {
      console.warn(
        `WARN: ${configDesc} defines a custom matcher named "${candidate.name}", which is a built-in. ` +
          `A project cannot replace a built-in matcher while being verified by it — the entry is IGNORED. ` +
          `Rename it to extend the vocabulary instead.`,
      );
      continue;
    }
    // Compiled here rather than at use: a regex that cannot compile would
    // otherwise throw from inside the matcher loop, taking down a run over
    // one bad consumer entry. The entry is refused; the rest still load.
    try {
      new RegExp(candidate.regex, "i");
    } catch {
      console.warn(
        `WARN: ${configDesc} custom matcher "${candidate.name}" has a regex that does not compile — the entry is IGNORED.`,
      );
      continue;
    }
    accepted.push(candidate);
  }

  // Built-ins first. In the permissive view a shadowing entry has already
  // displaced its built-in; in the strict view it was dropped above, so
  // ordering alone cannot let a consumer entry pre-empt a built-in check.
  const merged = allowOverride
    ? [...builtIn.filter((e) => !accepted.some((c) => c.name === e.name)), ...accepted]
    : [...builtIn, ...accepted];

  _registryCache.set(cacheKey, merged);
  return merged;
}

// ── Compound success criteria (#220) ────────────────────────
//
// `content-contains` captures exactly one bracket list and `matchPattern`
// returns on the first registry hit, so "FILE contains [a] and not contains
// [b]" bound, asserted [a], and discarded the rest with no signal. 21 ticked
// SCs were in that state; three of them asserted something false and passed
// anyway. The sweep is in #220.
//
// Two rules the parser follows, both of which a narrower reading gets wrong:
//
//  - An SC's requirement ends where its explanation begins. Everything from
//    the first " — " is rationale, and rationale saying "the reader and the
//    writer agree" must not become a clause.
//  - The defect is NOT about negation. Two of the 21 carry a POSITIVE second
//    clause naming a different file, and a fix written in terms of
//    "not contains" would leave those just as unasserted.

export type SCClause = { file: string; items: string[]; negated: boolean };

const CLAUSE_HEAD = /^(\S+)\s+contains?\s+\[([^\]]+)\]/;
const CLAUSE_TAIL =
  /^\s+and\s+(?:(\S*[./]\S*)\s+)?(not\s+contains?|does\s+not\s+contain|must\s+NOT\s+contain|has\s+no|contains?)\s+\[([^\]]+)\]/i;

/** Rationale is commentary, not requirement. */
const requirementOf = (statement: string) => statement.split(" — ")[0].trimEnd();

const splitItems = (raw: string) => raw.split(",").map(i => i.trim()).filter(Boolean);

const isCodeFile = (file: string) => /\.(?:ts|tsx|js|jsx|mjs|cjs)$/.test(file);

/**
 * Parse a contains-family statement into every clause it states.
 * Returns null when the statement is not compound, so callers fall through to
 * the single-clause matcher rather than this becoming a second way to bind.
 */
export function parseCompoundClauses(statement: string): SCClause[] | null {
  const body = requirementOf(statement);
  const head = CLAUSE_HEAD.exec(body);
  if (!head) return null;

  const headFile = head[1].replace(/`/g, "");
  const clauses: SCClause[] = [{ file: headFile, items: splitItems(head[2]), negated: false }];

  let end = head[0].length;
  for (;;) {
    const tail = CLAUSE_TAIL.exec(body.slice(end));
    if (!tail) break;
    end += tail[0].length;
    const verb = tail[2].toLowerCase();
    clauses.push({
      file: (tail[1] ?? headFile).replace(/`/g, ""),
      items: splitItems(tail[3]),
      negated: /\bnot\b|has\s+no/.test(verb),
    });
  }
  return clauses.length > 1 ? clauses : null;
}

/**
 * The guard's view of its own input: text a contains-family statement states
 * but no clause consumed. A leftover bracket list is a requirement that would
 * be silently dropped, so it is named rather than discarded.
 *
 * Prose residue is deliberately NOT refused here. Around eight SCs carry real
 * requirements as prose ("and is under 3,000 tokens"); refusing those turns 39
 * SCs malformed at once, and rewriting them into testable form is #211's work.
 * Returns null for statements no contains-family matcher owns — other matchers
 * answer for their own spans, and "AGENTS.md is under [200] lines" is not a
 * discarded assertion.
 */
export function unconsumedAssertion(statement: string): string | null {
  const body = requirementOf(statement);
  const head = CLAUSE_HEAD.exec(body);
  if (!head) return null;

  let end = head[0].length;
  for (;;) {
    const tail = CLAUSE_TAIL.exec(body.slice(end));
    if (!tail) break;
    end += tail[0].length;
  }
  const residue = body.slice(end).trim();
  return hasBracketedSpan(residue) ? residue : null;
}

// Handler registry — one function per pattern type
const matcherHandlers: Record<string, MatcherHandler> = {
  "file-exists": (sc, match) => {
    const target = match[1].replace(/`/g, "");
    if (target.startsWith("~/") || target.startsWith("/")) return null;
    const limitMatch = sc.statement.match(/≤\s*(\d+)\s*lines/);
    return (root) => {
      expect(existsSync(join(root, target))).toBe(true);
      if (limitMatch) {
        const content = readFileSync(join(root, target), "utf-8");
        const lineCount = content.trimEnd().split("\n").length;
        expect(lineCount).toBeLessThanOrEqual(parseInt(limitMatch[1]));
      }
    };
  },

  "dir-exists": (sc, match) => {
    const dir = match[1].replace(/`/g, "");
    const minMatch = sc.statement.match(/(?:with\s+)?≥\s*(\d+)\s+(\w+)/);
    const aliases: Record<string, string[]> = {
      "tests": ["tests", "test"],
      "test": ["test", "tests"],
      "reference": ["reference", "ref", "docs/archive"],
    };
    const candidates = aliases[dir] || [dir];
    return (root) => {
      const found = candidates.find(d => existsSync(join(root, d)));
      if (!found) {
        addFinding({
          ruleId: "SCAFFOLD-DIR-EXISTS",
          severity: "FAIL",
          file: dir,
          message: `Required directory "${dir}" not found`,
          fixCommand: `mkdir -p ${dir}`,
        });
      }
      expect(found).toBeDefined();
      if (minMatch && found) {
        const count = readdirSync(join(root, found)).length;
        const required = parseInt(minMatch[1]);
        if (count < required) {
          addFinding({
            ruleId: "SCAFFOLD-DIR-COUNT",
            severity: "FAIL",
            file: found,
            message: `${found}/ has ${count} files (requires ≥${required})`,
            fixCommand: `Add files to ${found}/ — needs at least ${required}`,
          });
        }
        expect(count).toBeGreaterThanOrEqual(required);
      }
    };
  },

  "all-specs-frontmatter": (sc) => {
    return (root) => {
      const specsDir = join(root, "specs");
      if (!existsSync(specsDir)) return;

      // #225 — the hand-rolled one-level descent that used to live here is
      // now the shared collector, so the seven flat callers get the same
      // behaviour instead of this one site being the only correct reader.
      const specFiles = collectSpecFiles(specsDir);

      const missing = specFiles.filter(f => {
        const fm = parseFrontmatter(readFileSync(join(specsDir, f), "utf-8"));
        // Skip redirect files (status: split)
        if (fm?.status === "split") return false;
        return !fm || !("testable" in fm);
      });
      expect(missing).toEqual([]);
    };
  },

  "paths-resolve": (sc, match) => {
    const target = match[1]?.replace(/`/g, "") || "AGENTS.md";
    return (root) => {
      const p = join(root, target);
      if (!existsSync(p)) return;
      const content = readFileSync(p, "utf-8");
      const linkPattern = /\[.*?\]\(([^)]+)\)/g;
      let m;
      const broken: string[] = [];
      while ((m = linkPattern.exec(content)) !== null) {
        if (m[1].startsWith("http") || m[1].startsWith("#")) continue;
        if (!existsSync(join(root, m[1]))) broken.push(m[1]);
      }
      expect(broken).toEqual([]);
    };
  },

  "root-clean": (sc) => {
    const contentLimit = sc.statement.match(/content:\s*≤\s*(\d+)/i);
    const codeLimit = sc.statement.match(/code:\s*≤\s*(\d+)/i);
    return (root) => {
      const items = readdirSync(root).filter(f => !f.startsWith(".") && f !== "node_modules");
      const isCode = existsSync(join(root, "src")) || existsSync(join(root, "lib")) ||
        existsSync(join(root, "gates")) || existsSync(join(root, "Makefile"));
      const limit = isCode
        ? (codeLimit ? parseInt(codeLimit[1]) : 30)
        : (contentLimit ? parseInt(contentLimit[1]) : 10);
      if (items.length > limit) {
        addFinding({
          ruleId: "SCAFFOLD-ROOT-CLEAN",
          severity: "FAIL",
          file: ".",
          message: `Root has ${items.length} items (limit: ${limit}). Move non-essential files to subdirectories.`,
          fixCommand: `Review root items and move docs to docs/, scripts to scripts/, specs to specs/`,
        });
      }
      expect(items.length).toBeLessThanOrEqual(limit);
    };
  },

  "pointer-exists": (sc, match) => {
    const file = match[1].replace(/`/g, "");
    const target = match[2].replace(/`/g, "");
    return (root) => {
      const path = resolveFilePath(root, file);
      expect(existsSync(path)).toBe(true);
      expect(readFileSync(path, "utf-8")).toContain(target);
    };
  },


  "canary": () => {
    return (root) => {
      const testDir = existsSync(join(root, "test")) ? join(root, "test") : join(root, "tests");
      if (!existsSync(testDir)) return;
      const testFiles = readdirSync(testDir).filter(f => f.includes("conformity") || f.includes("canary"));
      expect(testFiles.length).toBeGreaterThanOrEqual(1);
    };
  },

  "content-contains-compound": (sc) => {
    const clauses = parseCompoundClauses(sc.statement);
    // Not actually compound — fall through so `content-contains` handles it.
    if (!clauses) return null;
    return (root) => {
      for (const clause of clauses) {
        const path = resolveFilePath(root, clause.file);
        if (!existsSync(path)) {
          expect(existsSync(path)).toBe(true);
          return;
        }
        const content = readFileSync(path, "utf-8");
        const view = clause.negated && isCodeFile(clause.file)
          ? stripJsComments(content)
          : content;
        for (const item of clause.items) {
          if (clause.negated) {
            expect(view).not.toContain(item);
          } else {
            expect(view).toContain(item);
          }
        }
      }
    };
  },

  "content-contains": (sc, match) => {
    const file = match[1].replace(/`/g, "");
    const items = match[2].split(",").map(i => i.trim());
    return (root) => {
      const path = resolveFilePath(root, file);
      if (!existsSync(path)) {
        expect(existsSync(path)).toBe(true);
        return;
      }
      const content = readFileSync(path, "utf-8");
      for (const item of items) {
        expect(content).toContain(item);
      }
    };
  },

  "content-not-contains": (sc, match) => {
    const file = match[1].replace(/`/g, "");
    const items = match[2].split(",").map(i => i.trim());
    return (root) => {
      const path = resolveFilePath(root, file);
      if (!existsSync(path)) {
        expect(existsSync(path)).toBe(true);
        return;
      }
      const content = readFileSync(path, "utf-8");
      for (const item of items) {
        expect(content).not.toContain(item);
      }
    };
  },

  "count-threshold": (sc, match) => {
    // #225 — the registry's regex is `^(.+?)\s+(?:is under|at most)…`, which
    // is wider than this handler was. "AGENTS.md Rules section at most [200]
    // words" matched, and the whole phrase "AGENTS.md Rules section" was then
    // treated as a path: the file did not exist, so the check failed an SC
    // that the tree satisfies (97 words against a threshold of 200). The
    // registry's own `syntax` field says `{file} is under [N] lines|words`
    // and never promised sections, so the regex admitted a form the handler
    // could not honour — the shape #212 is about, met from the handler side.
    const subject = match[1].replace(/`/g, "").trim();
    const sectionMatch = subject.match(/^(\S+)\s+(.+?)\s+section$/i);
    const file = sectionMatch ? sectionMatch[1] : subject;
    const section = sectionMatch ? sectionMatch[2] : null;
    const threshold = parseInt(match[2]);
    const unit = match[3].toLowerCase();
    // "(excluding tables/headers)" is part of the criterion, not commentary:
    // a Rules section is mostly a table, and counting the table's words
    // measures the opposite of the leanness the SC asks for.
    const excludeTables = /excluding\s+tables/i.test(sc.statement);
    return (root) => {
      const path = join(root, file);
      if (!existsSync(path)) {
        expect(existsSync(path)).toBe(true);
        return;
      }
      let content = readFileSync(path, "utf-8");
      if (section) {
        const lines = content.split("\n");
        const start = lines.findIndex(l => new RegExp(`^#+\\s+${section}\\s*$`, "i").test(l));
        // A named section that is not there is a failure of the criterion,
        // not a reason to measure the whole file and probably pass.
        expect(start, `${file} has no "${section}" section to measure`).toBeGreaterThan(-1);
        const rest = lines.slice(start + 1);
        const end = rest.findIndex(l => /^#+\s/.test(l));
        content = (end === -1 ? rest : rest.slice(0, end)).join("\n");
      }
      if (excludeTables) {
        content = content
          .split("\n")
          .filter(l => !/^\s*\|/.test(l) && !/^#+\s/.test(l))
          .join("\n");
      }
      if (unit.startsWith("line")) {
        const lineCount = content.trimEnd().split("\n").length;
        expect(lineCount).toBeLessThanOrEqual(threshold);
      } else {
        const wordCount = content.split(/\s+/).filter(w => w.length > 0).length;
        expect(wordCount).toBeLessThanOrEqual(threshold);
      }
    };
  },

  "json-field-equals": (sc, match) => {
    const file = match[1].replace(/`/g, "");
    const field = match[2];
    const expectedValue = match[3];
    return (root) => {
      const path = join(root, file);
      if (!existsSync(path)) {
        expect(existsSync(path)).toBe(true);
        return;
      }
      const content = readFileSync(path, "utf-8");
      const json = JSON.parse(content);
      // Support nested fields like "config.name"
      const fieldParts = field.split(".");
      let value = json;
      for (const part of fieldParts) {
        value = value?.[part];
      }
      expect(value).toBe(expectedValue);
    };
  },

  "section-exists": (sc, match) => {
    const file = match[1].replace(/`/g, "");
    const sectionName = match[2];
    return (root) => {
      const path = join(root, file);
      if (!existsSync(path)) {
        expect(existsSync(path)).toBe(true);
        return;
      }
      const content = readFileSync(path, "utf-8");
      // Match both # and ## headings
      const hasSection = new RegExp(`^#+ ${sectionName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, "mi").test(content);
      expect(hasSection).toBe(true);
    };
  },

  "regex-match": (sc, match) => {
    const file = match[1].replace(/`/g, "");
    const pattern = match[2];
    const flags = match[3] || "";
    return (root) => {
      const path = join(root, file);
      if (!existsSync(path)) {
        expect(existsSync(path)).toBe(true);
        return;
      }
      const content = readFileSync(path, "utf-8");
      const regex = new RegExp(pattern, flags);
      expect(regex.test(content)).toBe(true);
    };
  },

  "source-contains": (sc, match) => {
    const file = match[1].replace(/`/g, "");
    // Only match if it's a source file path (lib/, scripts/, hooks/, gates/) or has "harness" prefix
    const isSourceFile = /^(lib|scripts|hooks|gates)\//.test(file) || sc.statement.toLowerCase().includes("harness");
    if (isSourceFile) {
      const items = match[2].split(",").map(i => i.trim());
      return (root) => {
        const path = join(root, file);
        if (!existsSync(path)) {
          expect(existsSync(path)).toBe(true);
          return;
        }
        const content = readFileSync(path, "utf-8");
        for (const item of items) {
          expect(content).toContain(item);
        }
      };
    }
    return null;
  },

  "json-has-field": (sc, match) => {
    const file = match[1].replace(/`/g, "");
    const filePath = file.endsWith(".json") ? file : `${file}.json`;
    const field = match[2];
    return (root) => {
      const path = join(root, filePath);
      if (!existsSync(path)) {
        expect(existsSync(path)).toBe(true);
        return;
      }
      const content = readFileSync(path, "utf-8");
      const json = JSON.parse(content);
      // Support nested fields like "config.name"
      const fieldParts = field.split(".");
      let value = json;
      for (const part of fieldParts) {
        value = value?.[part];
      }
      expect(value).toBeDefined();
    };
  },

  "scaffold-produces": (sc, match) => {
    const file = match[1].replace(/`/g, "");
    return (root) => {
      // For now, this checks if the file exists in the root
      // A more complete implementation would actually run scaffold and check output
      const path = join(root, file);
      expect(existsSync(path)).toBe(true);
    };
  },

  "frontmatter-field": (sc, match) => {
    const file = match[1].replace(/`/g, "");
    const field = match[2];
    const expectedValue = match[3]?.trim();
    return (root) => {
      const path = join(root, file);
      if (!existsSync(path)) {
        expect(existsSync(path)).toBe(true);
        return;
      }
      const content = readFileSync(path, "utf-8");
      const fm = parseFrontmatter(content);
      expect(fm).toBeDefined();
      expect(fm?.[field]).toBeDefined();
      if (expectedValue !== undefined) {
        expect(fm?.[field]).toBe(expectedValue);
      }
    };
  },

  "file-line-range": (sc, match) => {
    const file = match[1].replace(/`/g, "");
    const min = parseInt(match[2]);
    const max = parseInt(match[3]);
    return (root) => {
      const path = join(root, file);
      if (!existsSync(path)) {
        expect(existsSync(path)).toBe(true);
        return;
      }
      const content = readFileSync(path, "utf-8");
      const lineCount = content.trimEnd().split("\n").length;
      expect(lineCount).toBeGreaterThanOrEqual(min);
      expect(lineCount).toBeLessThanOrEqual(max);
    };
  },

  "command-output": (sc, match) => {
    const command = match[1];
    const items = match[2].split(",").map(i => i.trim());
    return (root) => {
      const result = spawnSync("sh", ["-c", command], {
        cwd: root,
        timeout: 10000,
        encoding: "utf-8",
        env: { ...process.env },
      });
      const exitCode = result.status ?? 1;
      expect(exitCode).toBe(0);
      const stdout = result.stdout || "";
      for (const item of items) {
        expect(stdout.includes(item)).toBe(true);
      }
    };
  },
};

/**
 * The names the engine can actually assert. Exported so the registry can be
 * reconciled against it (#212) instead of the two drifting apart unobserved —
 * `matchPattern` iterates the REGISTRY, so a handler missing from it is
 * unreachable however well tested, and an entry missing a handler asserts
 * nothing while still matching the author's syntax.
 */
export function matcherHandlerNames(): string[] {
  return Object.keys(matcherHandlers);
}

/**
 * Why a statement did or did not become an assertion.
 *
 * `matchPattern` answered `null` for two different situations, and collapsing
 * them is the defect in #212: a statement that matched a registry regex whose
 * entry has no handler was reported exactly like a statement that matched
 * nothing at all. The first means "recognised, and nothing implements it";
 * the second means "unrecognised". SUCCESS.md claim 4 — "could not measure"
 * must never read as "nothing wrong" — needs them distinct.
 */
export type MatcherResolution =
  | { kind: "assert"; matcher: string; assertion: AssertionFn }
  | { kind: "unimplemented"; matcher: string }
  | { kind: "unrecognised" };

export function resolveMatcher(sc: ParsedSC, projectRoot?: string): MatcherResolution {
  // Strict view: the project being verified may add matchers, never replace a
  // built-in one. See loadRegistry's docblock — `isMatchablePattern` keeps the
  // permissive view because it answers an authoring question, not a
  // verification one.
  const registry = loadRegistry(projectRoot, { allowBuiltInOverride: false });
  let recognisedBy: string | null = null;

  for (const entry of registry) {
    const regex = new RegExp(entry.regex, "i");
    const match = sc.statement.match(regex);
    if (!match) continue;

    const handler = matcherHandlers[entry.name];
    if (!handler) {
      // Recognised. Remember which matcher claimed it, but keep looking — a
      // later entry may both match and be implemented, and that is a better
      // answer than refusing.
      recognisedBy ??= entry.name;
      continue;
    }
    const result = handler(sc, match);
    if (result) return { kind: "assert", matcher: entry.name, assertion: result };
  }

  return recognisedBy ? { kind: "unimplemented", matcher: recognisedBy } : { kind: "unrecognised" };
}

export function matchPattern(sc: ParsedSC, projectRoot?: string): AssertionFn | null {
  const outcome = resolveMatcher(sc, projectRoot);
  return outcome.kind === "assert" ? outcome.assertion : null;
}

/**
 * Check if an SC statement matches any pattern in the registry (built-in + consumer).
 * Unlike matchPattern, this only checks regex matches — it does not require a handler.
 * Used by create-spec for SC validation: a consumer custom pattern without a handler
 * is still a valid SC pattern for specification purposes.
 */
export function isMatchablePattern(sc: ParsedSC, projectRoot?: string): boolean {
  const registry = loadRegistry(projectRoot);
  for (const entry of registry) {
    const regex = new RegExp(entry.regex, "i");
    if (regex.test(sc.statement)) {
      return true;
    }
  }
  return false;
}

// ── SC → test binding ───────────────────────────────────────

/**
 * How a single SC becomes (or fails to become) a test.
 *
 * Kept as data, separate from `describe`/`test`, so the binding rules can be
 * asserted directly — see test/conformity-sc-binding.test.ts. The important
 * property is that an `assert` entry hands back the RAW assertion: nothing
 * here catches, so a failing checked SC fails the suite.
 */
export type SCPlanEntry =
  | { kind: "behavioral"; sc: ParsedSC; routing: string | null }
  | { kind: "todo"; sc: ParsedSC }
  | { kind: "unmatched"; sc: ParsedSC }
  | { kind: "unimplemented"; sc: ParsedSC; matcher: string }
  | { kind: "assert"; sc: ParsedSC; assertion: AssertionFn };

/**
 * Decide what each SC becomes:
 *   behavioral  — runtime-only, routed to SESSION-AUDIT-SPEC
 *   todo        — unchecked, i.e. work not started; never a silent assertion
 *   assert      — checked and matchable; runs for real and may fail
 *   unmatched   — checked but the statement binds to no matcher: a coverage
 *                 gap, reported and ratcheted rather than silently dropped
 *   unimplemented — checked, and the statement DID match a registry entry
 *                 that has no handler. Reported apart from `unmatched`
 *                 because "recognised and nothing implements it" is a
 *                 different defect from "unrecognised", and the author of
 *                 such an SC was told by create-spec that it was valid (#212)
 */
export function planSCTests(scs: ParsedSC[], projectRoot?: string): SCPlanEntry[] {
  return scs.map((sc): SCPlanEntry => {
    if (isBehavioralSC(sc)) {
      // Ask the cache BEFORE classifying. This line used to classify first,
      // which made `behavioralPattern` — the function that turns a recorded
      // runtime result into an assertion that throws — unreachable from any
      // real run: defined, exported, unit-tested, and called by nothing but
      // its own tests. Meanwhile `scripts/sync-sc-status.ts` DID read the
      // cache and would move a `passed: false` criterion into `failing`, so
      // the decider that TICKS a checkbox looked at the evidence and the
      // suite that decides the build's colour did not (#328).
      //
      // `behavioralPattern` returns null for an absent entry and for a stale
      // one — `behavioralReading` calls both `absent` and `stale` — so a
      // criterion with no current reading falls through to `behavioral` as
      // before: reported, ratcheted, UNMEASURED. A stale PASS must not
      // certify, because a measurement taken a fortnight ago read as one
      // taken now is the silent default this whole subsystem exists to avoid.
      const assertion = projectRoot
        ? behavioralPattern(sc, behavioralCachePath(projectRoot))
        : null;
      if (assertion) return { kind: "assert", sc, assertion };
      return { kind: "behavioral", sc, routing: getBehavioralRouting(sc) };
    }
    if (!sc.checked) return { kind: "todo", sc };
    const outcome = resolveMatcher(sc, projectRoot);
    if (outcome.kind === "assert") return { kind: "assert", sc, assertion: outcome.assertion };
    if (outcome.kind === "unimplemented") return { kind: "unimplemented", sc, matcher: outcome.matcher };
    return { kind: "unmatched", sc };
  });
}

// ── Exported test runners ───────────────────────────────────

export function runScaffoldConformity(root: string, opts?: { extraSpecDirs?: string[] }) {
  const specMap = collectTestableSpecs(root, opts?.extraSpecDirs ?? []);
  const specsDir = join(root, "specs");

  function resolveSpecPath(specFile: string): string {
    if (specFile.includes("/")) {
      const parts = specFile.split("/");
      for (const dir of opts?.extraSpecDirs ?? []) {
        if (dir.endsWith(parts[0])) return join(dir, parts.slice(1).join("/"));
      }
    }
    return join(specsDir, specFile);
  }

  describe("Spec-Driven Conformity Tests", () => {
    if (specMap.size === 0) {
      test.skip("at least one testable spec with SCs exists (no specs found — consumer project)", () => {});
      return;
    }

    // No afterAll checkbox flip here, deliberately (#86).
    //
    // This describe builds its test list at collection time by reading SC
    // checkboxes off disk. Writing those same files back at the end of the run
    // meant run N mutated the input run N+1 collected from, so the generated
    // test list alternated between two shapes — 57 tests, then 99, then 57.
    // Both parities reported 0 fail, so nothing ever surfaced it: the suite was
    // not hiding a failure, it was hiding whether 42 checks ran at all.
    //
    // Checkbox syncing is deliberate and separate: scripts/sync-sc-status.ts, run on
    // purpose (the `posttest` hook in package.json only reports, --dry-run, #4619). That script
    // re-derives pass state from the specs itself rather than riding on a test
    // run's in-memory bookkeeping, so it is not load-bearing for this suite and
    // nothing is lost by removing the hook.

    for (const [specFile, metadata] of specMap) {
      describe(specFile, () => {
        const unmatched: string[] = [];
        const unimplemented: string[] = [];
        const behavioral: string[] = [];
        const specPath = resolveSpecPath(specFile);
        // `root`, not nothing: without it `loadRegistry` never reads the
        // consumer's `.claude/rungate.json`, so every custom matcher is
        // invisible to the engine while `create-spec` — which DOES pass a
        // project root to `isMatchablePattern` — accepts criteria written
        // against them. That is the authoring-tool/engine divergence in #212,
        // and it was not hypothetical: the planted-project test in
        // test/matcher-registry-parity.test.ts reported its criterion as
        // `unmatched` until this argument was supplied.
        // The census over EVERY ticked behavioral criterion in this spec,
        // measured or not (#758).
        //
        // It cannot be read off `behavioral` below: that list is appended to
        // only when the plan routed a criterion, which happens only when the
        // cache had nothing fresh — so it is already the unmeasured half and
        // carries no denominator. A criterion that was measured and passed is
        // an ordinary `assert` entry and is invisible to it.
        //
        // No second decider: `behavioralCensus` classifies through
        // `behavioralReading`, which is the function `planSCTests` routed on
        // one line above.
        const tickedBehavioral = metadata.scs.filter(sc => sc.checked && isBehavioralSC(sc));
        if (tickedBehavioral.length > 0) {
          const census = behavioralCensus(tickedBehavioral.map(sc => sc.id), behavioralCachePath(root));
          addBehavioralCensus(census);
          console.log(`${specFile} — ${behavioralCensusLine(census)}`);
        }

        for (const entry of planSCTests(metadata.scs, root)) {
          const { sc } = entry;
          if (entry.kind === "behavioral") {
            behavioral.push(`${sc.id}: ${sc.statement} → ${entry.routing}`);
          } else if (entry.kind === "todo") {
            // bun-types declares test.todo as requiring a body even though the
            // runtime accepts a bare label. A no-op body satisfies both: todo
            // tests are not executed unless `bun test --todo` is passed.
            test.todo(`${sc.id}: ${sc.statement}`, () => {});
          } else if (entry.kind === "unmatched") {
            unmatched.push(`${sc.id}: ${sc.statement}`);
          } else if (entry.kind === "unimplemented") {
            // Not folded into `unmatched`: this SC's syntax WAS recognised,
            // and create-spec would have told its author it was valid. The
            // gap is a registry entry with no handler, which is a different
            // thing to fix and a different thing to report (#212).
            unimplemented.push(`${sc.id}: matched "${entry.matcher}", which has no handler — ${sc.statement}`);
          } else {
            // A CHECKED SC claims the work is done. Run its assertion for
            // real: no try/catch, so it fails the suite when the claim is
            // false. The old body swallowed the throw, which is why 13 false
            // claims sat green for months (#209).
            test(`${sc.id}: ${sc.statement}`, () => {
              entry.assertion(root);
              recordPassingSC(sc.id, specPath);
            });
          }
        }
        if (behavioral.length > 0) {
          addBehavioralCount(behavioral.length);
          // This is a REPORT, not a test, and that is the fix (#328).
          //
          // It used to be a `test()` whose body was `expect(true).toBe(true)`
          // — shape three in .claude/rules/checks-must-be-able-to-fail.md,
          // written out literally rather than arrived at by accident, and the
          // only executable check on 40 ticked criteria.
          //
          // The first attempt at a repair kept the `test()` and asserted that
          // every listed SC carries the `(behavioral)` marker. The mutation
          // harness measured that at ZERO red, and it was right to: this list
          // is only ever appended to when `entry.kind === "behavioral"`, which
          // happens only when `isBehavioralSC(sc)` is already true. The
          // assertion was a tautology — a second unfalsifiable check wearing
          // the first one's clothes.
          //
          // There is nothing locally falsifiable to put here. Whether a
          // behavioral criterion is SATISFIED is a runtime question this file
          // cannot answer, and whether it is CLASSIFIED correctly is true by
          // construction. So the slot stops pretending: the listing stays,
          // because findability is genuinely useful, and the teeth live in
          // test/behavioral-sc-ratchet.test.ts, which bounds the population
          // and which the same harness measures at 1 red when slackened.
          //
          // A report that admits it is a report is strictly better than a test
          // that cannot fail, because only one of them is counted as evidence.
          console.log(
            `Behavioral SCs in ${specFile} — NOT VERIFIED HERE, bounded by ` +
              `the entries in .claude/behavioral-ratchet/ (#328, #3957):\n  ${behavioral.join("\n  ")}`,
          );
        }
        if (unmatched.length > 0) {
          // SC-287 used to FAIL here in strict mode. That branch had never
          // fired: the only SCs that reached it were unchecked ones, and
          // unchecked SCs now become `todo` before the matcher runs. The
          // population is now CHECKED SCs written in prose no matcher binds
          // to — 54 of them on the day they first became visible (#209).
          //
          // Failing 54 specs at once would get the whole file skipped, so the
          // teeth live in a repo-wide ratchet instead. That ratchet has MOVED:
          // `UNMATCHED_CHECKED_RATCHET` in test/conformity-sc-binding.test.ts
          // is gone (#441, and that file's line 44 says so), replaced by the
          // two-sided bounds named below. Here we name the SCs, per spec, so
          // they are findable.
          //
          // A report, not a test (#211). This slot held
          // `expect(unmatched.length).toBeGreaterThan(0)` INSIDE
          // `if (unmatched.length > 0)` — true by construction, with no input
          // on which it could go red. That is #328's defect verbatim, twenty
          // lines below the branch #328 repaired, and it was minting one
          // passing test per strict spec out of a number nothing asserts.
          //
          // The repair is #328's: the block says what it found and stops
          // claiming to have checked it. The teeth stay where #441 put them —
          // test/sc-binding-split.test.ts bounds UNCLAIMED_RATCHET above and
          // CLAIMED_UNBINDABLE in both directions — deliberately NOT a
          // per-spec ratchet to zero, because that number measures the
          // matcher's vocabulary and the only way to lower it is to make the
          // specs say less.
          const level = metadata.compliance === "permissive" ? "WARN" : "WARN (strict)";
          console.warn(
            `${level}: ${unmatched.length} checked SCs have no pattern matcher in ${specFile}:\n  ${unmatched.join("\n  ")}`,
          );
        }
        // Deliberately BELOW the unmatched branch, not between it and the
        // behavioral report. #328's guard slices the source from the
        // behavioral branch to `if (unmatched.length > 0) {` and asserts that
        // region contains no `test(` — the behavioral slot must stay a report.
        // This block legitimately IS a test, so placing it in that window
        // turns #328's guard red. The guard is right; this belongs here.
        if (unimplemented.length > 0) {
          // Unlike the unmatched aggregate above, this one FAILS, and it can
          // afford to: the population is zero in this repo and the parity
          // test in test/matcher-registry-parity.test.ts keeps it there, so
          // it cannot turn specs red en masse. A registry entry with no
          // handler is a harness defect, not a backlog of prose criteria
          // waiting to be rewritten — the author was told by create-spec that
          // their syntax was valid, and the engine then asserted nothing.
          test(`FAIL: ${unimplemented.length} SCs matched a registry entry that has no handler`, () => {
            expect(unimplemented).toEqual([]);
          });
        }
      });
    }
  });

  describe("Scaffold: structural checks", () => {
    test("AGENTS.md has required standard sections", () => {
      if (!existsSync(join(root, "AGENTS.md"))) {
        addFinding({ ruleId: "SCAFFOLD-AGENTS-MISSING", severity: "FAIL", file: "AGENTS.md", message: "AGENTS.md not found", fixCommand: "Run scaffold to generate AGENTS.md" });
        expect(existsSync(join(root, "AGENTS.md"))).toBe(true);
        return;
      }
      const content = readFileSync(join(root, "AGENTS.md"), "utf-8");
      const required = ["Project Identity", "Rules", "Commands", "Workflow"];
      const missing = required.filter(s => !content.toLowerCase().includes(s.toLowerCase()));
      if (missing.length > 0) {
        addFinding({ ruleId: "SCAFFOLD-AGENTS-SECTIONS", severity: "FAIL", file: "AGENTS.md", message: `Missing sections: ${missing.join(", ")}`, fixCommand: "Re-run scaffold to regenerate AGENTS.md" });
      }
      expect(missing).toEqual([]);
    });

    test("rungate config has required fields (if configured)", () => {
      // Through the loader (ADR-002 D1, #309). Reading the monolith directly
      // meant a project on the directory layout skipped this check entirely —
      // `existsSync` was false, the test returned, and a config missing
      // `project` or `repo` passed by never being looked at. Exactly the
      // shape .claude/rules/checks-must-be-able-to-fail.md opens with, in the
      // check that validates config.
      const config = tryLoadRungateConfig(root);
      if (!config) return;
      expect(config.project).toBeDefined();
      expect(config.repo).toBeDefined();
    });

    test("AGENTS.md/CLAUDE.md no duplication (if both exist)", () => {
      if (!existsSync(join(root, "AGENTS.md")) || !existsSync(join(root, "CLAUDE.md"))) return;
      const agents = readFileSync(join(root, "AGENTS.md"), "utf-8");
      const claude = readFileSync(join(root, "CLAUDE.md"), "utf-8");
      const sentences = agents.split(/[.!?\n]/).map(s => s.trim()).filter(s => s.length > 30);
      expect(sentences.filter(s => claude.includes(s))).toEqual([]);
    });
  });
}

export function runSpecDiscovery(root: string) {
  const specsDir = join(root, "specs");

  describe("Spec Discovery: frontmatter enforcement", () => {
    test("specs/ directory exists", () => {
      expect(existsSync(specsDir)).toBe(true);
    });

    test("every .md in specs/ has testable field", () => {
      if (!existsSync(specsDir)) return;
      const missing = collectSpecFiles(specsDir).filter(f => {
        const fm = parseFrontmatter(readFileSync(join(specsDir, f), "utf-8"));
        return !fm || !("testable" in fm);
      });
      for (const f of missing) {
        addFinding({ ruleId: "SPEC-FRONTMATTER", severity: "FAIL", file: `specs/${f}`, message: `Spec "${f}" missing testable field in frontmatter`, fixCommand: `Add "testable: true" or "testable: false" to frontmatter of specs/${f}` });
      }
      expect(missing).toEqual([]);
    });

    const countTestable = () => collectSpecFiles(specsDir).filter(f => {
      const fm = parseFrontmatter(readFileSync(join(specsDir, f), "utf-8"));
      return fm?.testable === "true";
    }).length;

    // #211. This test had three paths and no failing input:
    //
    //   specs/ absent           -> `if (!existsSync(specsDir)) return;`  -> PASS
    //   specs/ with 0 testable  -> addFinding(WARN) + console.warn       -> PASS
    //   specs/ with N testable  -> expect(N).toBeGreaterThan(0)          -> PASS
    //
    // The third is #328's tautology — the assertion sat in the `else` of
    // `testable.length === 0`, so the only branch that reached it already knew
    // the answer. The first two are worse than vacuous: a test NAMED "at least
    // one testable spec exists" reported green on the two trees where no
    // testable spec exists. A tree that could not be measured had not passed,
    // and a gap that was tolerated had not been checked; both were being read
    // as evidence.
    //
    // The zero-testable grace is kept, because it is load-bearing: a scaffolded
    // consumer gets `testable: no` (lib/scaffold/write-steps.ts), so failing
    // here would turn every fresh consumer red on day one. It is kept as
    // `test.todo` — the honest report of a known-false property — rather than
    // as a pass.
    //
    // The probe is TOTAL, and #1027 left it partial. `countTestable` does a
    // `readFileSync` per spec file and ran bare in the `describe` body, so a
    // file that vanished between `collectSpecFiles` and the read — or a
    // dangling symlink, or an unreadable mode — threw at REGISTRATION time.
    // A throw there does not fail this check: it aborts registration of
    // everything after it in the file, and a check that never registered
    // reports as not existing rather than as failing.
    //
    // Second order, and the worse half: `writeFindingsReport` runs from an
    // `afterAll` that an aborted registration never reaches, so the previous
    // run's `.rungate/conformity-findings.json` stays on disk and
    // `readConformityFindings` (gates/gate-executor.ts) consumes it as
    // current — byte-indistinguishable from a fresh clean one.
    //
    // That is the same sentence as the comment above, reached by exception
    // instead of by reading: a tree that could not be measured has not
    // passed. So the read is caught here and reported as UNMEASURED.
    let measured: number | null = null;
    let probeError: unknown = null;
    try {
      measured = existsSync(specsDir) ? countTestable() : null;
    } catch (e) {
      probeError = e;
    }

    if (probeError !== null) {
      const why = probeError instanceof Error ? probeError.message : String(probeError);
      addFinding({
        ruleId: "SPEC-DISCOVERY-UNMEASURED",
        severity: "FAIL",
        file: "specs/",
        message: `UNMEASURED: a spec under specs/ could not be read, so testability was never measured — ${why}`,
        fixCommand: "Repair or remove the unreadable file named in the message, then re-run",
      });
      // A FAILING test, deliberately not the `test.todo` below. That todo is
      // the grace for a tree with nothing marked testable — a fact this run
      // READ. A tree it could not read is a different fact and must not
      // borrow that grace, which is exactly what a per-file
      // `catch { return false }` inside the filter would have let it do.
      test("at least one testable spec exists (specs/ could not be read)", () => {
        expect(
          probeError,
          `specs/ could not be read, so testability was never measured: ${why}`,
        ).toBeNull();
      });
    } else if (measured === 0) {
      addFinding({
        ruleId: "SPEC-DISCOVERY-TESTABLE",
        severity: "WARN",
        file: "specs/",
        message: "No spec has testable: true. Add testable: true to a spec when ready for conformity testing.",
        fixCommand: `Add "testable: true" to frontmatter of a spec in specs/`,
      });
      test.todo("at least one testable spec exists (none marked testable: true yet)");
    } else {
      test("at least one testable spec exists", () => {
        // Deliberately duplicates the "specs/ directory exists" check above.
        // That one answers "is the directory there"; this one refuses to
        // answer its OWN question over a tree it could not read, which is the
        // early `return` this replaces. Unmeasured is a failure, not a pass.
        expect(existsSync(specsDir), "specs/ is absent, so testability was never measured").toBe(true);
        expect(countTestable()).toBeGreaterThan(0);
      });
    }
  });
}

/**
 * @param options.untestedAllowlist Specs permitted to have no referencing test,
 *   owned by the CALLING project. Omitted means the caller has not adopted the
 *   ratchet, and DRIFT-2 reports advisory instead of failing — see the comment
 *   on DRIFT-2 for why a consumer must not inherit rungate's backlog.
 *
 * The allowlist is deliberately in `options`, not position 2: the consumer test
 * that lib/scaffold/steps.ts generates calls `runSpecDrift(ROOT, findings)`, so
 * a positional second parameter would receive a findings array and exempt
 * nothing, failing every consumer build.
 */
export function runSpecDrift(
  root: string,
  _findings?: unknown[],
  options?: { untestedAllowlist?: string[] },
) {
  const untestedAllowlist =
    options?.untestedAllowlist ?? loadConformityAllowlists(root).untestedSpecs;
  const specsDir = join(root, "specs");
  const testDirs = [join(root, "test"), join(root, "tests")].filter(d => existsSync(d));

  interface SpecRef { specFile: string; section: string; testFile: string; line: number; }

  function extractRefs(testFile: string, dir: string): SpecRef[] {
    const content = readFileSync(join(dir, testFile), "utf-8");
    const refs: SpecRef[] = [];
    const lines = content.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const structured = lines[i].match(/\/\/\s*SPEC-REF:\s*(\S+\.md)\s*§\s*(.+)/);
      if (structured && !structured[1].match(/^(filename|FILENAME|example)\./i)) {
        refs.push({ specFile: structured[1], section: structured[2].trim(), testFile, line: i + 1 });
      }
    }
    return refs;
  }

  describe("Spec-Test Drift Detector", () => {
    test("DRIFT-1: Every SPEC-REF points to an existing spec file", () => {
      const allRefs: SpecRef[] = [];
      for (const dir of testDirs) {
        for (const tf of readdirSync(dir).filter(f => f.endsWith(".test.ts"))) {
          allRefs.push(...extractRefs(tf, dir));
        }
      }
      const broken = allRefs.filter(r => !existsSync(join(specsDir, r.specFile)))
        .map(r => `${r.testFile}:${r.line} → ${r.specFile}`);
      expect(broken).toEqual([]);
    });

    test("DRIFT-2: Every testable spec is referenced by at least one test", () => {
      if (!existsSync(specsDir)) return checkSkipped("DRIFT-2", "no specs/ directory");
      const testable = collectSpecFiles(specsDir).filter(f => {
        const fm = parseFrontmatter(readFileSync(join(specsDir, f), "utf-8"));
        return fm?.testable === "true";
      });

      let allContent = "";
      for (const dir of testDirs) {
        for (const tf of readdirSync(dir).filter(f => f.endsWith(".test.ts"))) {
          allContent += readFileSync(join(dir, tf), "utf-8");
        }
      }

      // Not `allContent.includes(s)`. A bare basename credits a spec for a
      // test that names a DIFFERENT file — see `lib/spec-requirements.ts`,
      // where the collision and its one instance on this tree are measured.
      const ambiguous = ambiguousSpecNames(root, collectSpecFiles(specsDir));
      const orphaned = testable.filter(s => !specIsReferenced(allContent, s, ambiguous));

      // Was `expect(true).toBe(true)` after a console.warn, so the mechanical
      // enforcement of CLAUDE.md's "SCs without tests are wishes" could never
      // fail (#80). Turning it on revealed 10 testable specs in rungate with no
      // test referencing them at all — over half the testable surface.
      //
      // That backlog cannot be asserted to zero without writing ten tests, so
      // adopters pass a RATCHET list: anything on it may stay untested, an
      // addition fails the build, and a listed spec that GAINS a test must be
      // delisted or the build fails — otherwise the allowlist rots into another
      // artifact that certifies nothing.
      //
      // The list belongs to the CALLING PROJECT, never to this file. An earlier
      // version hardcoded rungate's ten spec filenames here, and
      // lib/scaffold/steps.ts generates a consumer conformity test that calls
      // this function — so every consumer inherited rungate's backlog. A
      // consumer with an untested spec of a matching name was silently
      // exempted, and a consumer that HAD such a spec with a test failed its
      // own build demanding it delist an entry from a file inside rungate that
      // it cannot edit.
      if (!untestedAllowlist) {
        // No ratchet adopted. Report, but do not fail: before #80 this check
        // could not fail at all, so failing here would break every existing
        // consumer on upgrade for a backlog they never opted into.
        if (orphaned.length > 0) {
          console.warn(
            `WARN DRIFT-2: ${orphaned.length} testable spec(s) have no referencing test — ` +
              `${orphaned.join(", ")}. This check is ADVISORY because no untestedAllowlist ` +
              `was supplied. Pass one to runSpecDrift to enforce it as a ratchet.`,
          );
        }
        return;
      }

      const newlyOrphaned = orphaned.filter(s => !untestedAllowlist.includes(s));
      expect(
        newlyOrphaned,
        remedyMessage({
          root,
          check: "DRIFT-2",
          violations: newlyOrphaned,
          fix:
            "name the spec in a test — a `test(\"SC-N: ...\")` title counts as a declaration. " +
            "Do NOT add it to .claude/conformity-allowlists.json: DRIFT-3 diffs that file " +
            "against origin/main and fails any array that grew, so the obvious escape hatch " +
            "turns one red check into two.",
        }),
      ).toEqual([]);

      const staleAllowlist = untestedAllowlist.filter(
        s => testable.includes(s) && !orphaned.includes(s),
      );
      expect(
        staleAllowlist,
        remedyMessage({
          root,
          check: "DRIFT-2 (stale exemption)",
          violations: staleAllowlist,
          fix:
            "these specs now HAVE a referencing test, so delete their entries from " +
            "untestedSpecs in .claude/conformity-allowlists.json. Shrinking the list is " +
            "always allowed; only growth is refused.",
        }),
      ).toEqual([]);
    });

    test("DRIFT-3: the exemption lists did not GROW", () => {
      // #302. The staleness checks above enforce one direction: an entry that
      // stops being a violation fails. A NEW entry for a genuinely new
      // violation is not stale, so until now an agent could introduce a
      // conformity violation and exempt it in the same commit — passing a
      // gate by editing the gate, which is the one move this harness exists
      // to refuse.
      //
      // It sits here rather than in the collection guard deliberately. The
      // collection guard sees paths, not contents, and would catch only
      // growth arriving via agent collection — not a human commit, a heal
      // round, or a single-worktree run that bypasses collection entirely.
      const allowlistPath = join(root, ".claude", "conformity-allowlists.json");
      if (!existsSync(allowlistPath)) return;

      const show = spawnSync("git", ["-C", root, "show", `origin/main:.claude/conformity-allowlists.json`], {
        encoding: "utf-8",
        timeout: 20_000,
      });

      if (show.error || show.status !== 0) {
        // ADVISORY, not a refusal, and only here. A consumer may legitimately
        // have no `origin/main` — a fresh scaffold, a local-only repo — and
        // refusing for want of a comparison base would break every one of
        // them on upgrade for a rule they never opted into. That is the same
        // judgement loadConformityAllowlists already makes about a missing
        // allowlist file. rungate's own suite asserts the base IS readable,
        // because in this repo an unreadable one is a fault, not a setup.
        console.warn(
          `WARN DRIFT-3: could not read origin/main's copy of the conformity allowlist, so ` +
            `growth was NOT checked. This is UNMEASURED, not clean.`,
        );
        return;
      }

      const added = allowlistAdditions(show.stdout, readFileSync(allowlistPath, "utf-8"));
      expect(
        added,
        `an exemption was ADDED relative to origin/main. Fix the violation, or make the ` +
          `exemption a deliberate recorded decision rather than a diff.`,
      ).toEqual([]);
    });

    test("DRIFT-4: Every spec states criteria, or declares that it states none", () => {
      if (!existsSync(specsDir)) return checkSkipped("DRIFT-4", "no specs/ directory");
      const specs = collectSpecFiles(specsDir);
      if (specs.length === 0) return checkSkipped("DRIFT-4", "no spec files");

      // Unlike DRIFT-2 this has no ratchet and does not need one. The
      // exemption is a line in the document's own frontmatter, so a consumer
      // on upgrade can clear a violation by declaring it where the reader it
      // affects will see it — no list to adopt, nothing inherited from
      // rungate's backlog, and nothing DRIFT-3 has to police.
      const violations = requirementViolations(specs.map(s => readSpecRequirements(specsDir, s)));
      expect(violations, violations.join("\n")).toEqual([]);

      const badFlags = testableViolations(specsDir, specs);
      expect(badFlags, badFlags.join("\n")).toEqual([]);
    });
  });
}

/**
 * @param options.orphanAllowlist Files permitted to have zero references, owned
 *   by the CALLING project. Same contract and same positional constraint as
 *   runSpecDrift's untestedAllowlist — the generated consumer test calls
 *   `runDocHygiene(ROOT, findings)`.
 */
/**
 * Re-exported from `lib/git-dates.ts` (#508). The body moved to a leaf so a
 * CLI outside the test runner can call it; this stays the name SC-842 and
 * every existing caller use.
 */
export { lastCommitDates };

export function runDocHygiene(
  root: string,
  _findings?: unknown[],
  options?: { orphanAllowlist?: string[] },
) {
  const orphanAllowlist =
    options?.orphanAllowlist ?? loadConformityAllowlists(root).orphanFiles;
  const specsDir = join(root, "specs");
  const refDir = join(root, "reference");
  // .claude/agents/ excluded — Claude Code reads those by name convention, not import
  const scanPaths = ["specs", "scripts", "prompts"];
  const scanDirs = scanPaths.map(d => join(root, d)).filter(d => existsSync(d));
  const testDirs = [join(root, "test"), join(root, "tests")].filter(d => existsSync(d));

  // Build reference index once — scan code/config/docs directories only (skip data/cache)
  function buildReferenceIndex(): string {
    const exts = [".ts", ".js", ".md", ".json"];
    const skipDirs = new Set(["node_modules", "reference", ".git", "dist", "build", ".next",
      "cache", "logs", "reports", "ctrf", "eval", "MEMORY"]);
    const skipPrefixes = ["data-", "data/"];

    const searchDirs: string[] = [root];
    for (const entry of readdirSync(root)) {
      if (entry.startsWith(".") || skipDirs.has(entry) || skipPrefixes.some(p => entry.startsWith(p))) continue;
      const full = join(root, entry);
      try { if (require("fs").statSync(full).isDirectory()) searchDirs.push(full); } catch {}
    }
    const dotClaude = join(root, ".claude");
    if (existsSync(dotClaude)) searchDirs.push(dotClaude);

    const chunks: string[] = [];
    for (const dir of searchDirs) {
      try {
        const files = dir === root
          ? readdirSync(dir).filter(f => exts.some(e => f.endsWith(e)))
          : readdirSync(dir, { recursive: true }).map(f => String(f)).filter(f => exts.some(e => f.endsWith(e)));
        for (const f of files) {
          const rel = String(f);

          // skipDirs above only filters TOP-LEVEL entries of root, so the
          // recursive walk still descended into .claude/worktrees/ — which
          // holds full copies of the repo, 39 of them on the machine where
          // this was found. Every file in every worktree counted as a
          // reference, so nothing was ever an orphan locally while a clean CI
          // checkout saw three. That divergence is what made HYGIENE-3 look
          // intermittent and got a real failure dismissed as flake.
          if (rel.includes("worktrees/") || skipDirs.has(rel.split("/")[0])) continue;

          // The allowlist names the very files it exempts, so counting it as a
          // reference makes every listed orphan stop being an orphan — the
          // ratchet then fails demanding they be delisted, and delisting makes
          // them orphans again. A list that invalidates itself by existing.
          if (rel.endsWith("conformity-allowlists.json")) continue;

          try { chunks.push(readFileSync(join(dir, rel), "utf-8")); } catch {}
        }
      } catch {}
    }
    return chunks.join("\n");
  }

  let _refIndex: string | null = null;
  function getRefIndex(): string {
    if (_refIndex === null) _refIndex = buildReferenceIndex();
    return _refIndex;
  }

  describe("Doc Hygiene", () => {
    test("HYGIENE-1: All specs have non-empty governs field", () => {
      if (!existsSync(specsDir)) return checkSkipped("HYGIENE-1", "no specs/ directory");
      const missing: string[] = [];
      for (const f of collectSpecFiles(specsDir)) { // #225 — subdirectories too
        const content = readFileSync(join(specsDir, f), "utf-8");
        if (!parseFrontmatter(content)) continue;
        // #1692 — the criteria used to be spelled out again here, identically
        // to `isValidGoverns`. Two deciders answering the same question about
        // the same input are behaviourally one, so neither could see that both
        // read `governs: >-` as the governs text itself.
        //
        // #1906 — and the value must come from the same EXTRACTOR as the
        // registry's, not from this file's general-purpose parser. That one
        // flattens a bare `governs:` block into `"a; b"` where the registry's
        // saw nothing at all, so the two readers disagreed one shape along
        // from the one the predicate had just been taught.
        if (!isValidGoverns(governsOf(content))) missing.push(f);
      }
      // Was unconditionally passing after a console.warn (#80).
      expect(
        missing,
        remedyMessage({
          root,
          check: "HYGIENE-1",
          violations: missing,
          fix:
            "give each spec a `governs:` saying what it governs, on ONE line. " +
            "A folded or literal block (`governs: >-` with the text indented " +
            "below) is refused: every reader in this tree captures the two " +
            "characters `>-` and never sees the prose (#1692).",
        }),
      ).toEqual([]);
    });

    test("HYGIENE-2: All specs have updated field in frontmatter", () => {
      if (!existsSync(specsDir)) return;
      const missing: string[] = [];

      // #225 — the hand-rolled one-level descent that used to live here is
      // now the shared collector, so the seven flat callers get the same
      // behaviour instead of this one site being the only correct reader.
      const specFiles = collectSpecFiles(specsDir);

      for (const f of specFiles) {
        const content = readFileSync(join(specsDir, f), "utf-8");
        const fm = parseFrontmatter(content);
        // Skip redirect files (status: split)
        if (fm?.status === "split") continue;
        if (!fm || !fm.updated) missing.push(f);
      }
      expect(missing).toEqual([]);
    });

    test("HYGIENE-3: No orphaned files (zero references outside reference/)", () => {
      const index = getRefIndex();
      const orphans: string[] = [];
      for (const dir of scanDirs) {
        const relPath = dir.startsWith(root) ? dir.slice(root.length + 1) : dir.split("/").pop()!;
        for (const f of readdirSync(dir).filter(f => !f.startsWith("."))) {
          if (!index.includes(f)) orphans.push(`${relPath}/${f}`);
        }
      }
      // Was unconditionally passing after a console.warn (#80). Two orphans it
      // had been quietly reporting — specs/bootstrap-data-flow.png and
      // scripts/self-containment-check.sh — were archived to reference/, the
      // remedy this check recommends in its own message.
      //
      // Converting it to a bare `expect(orphans).toEqual([])` then turned Gates
      // red on main, because sizing from the warn output was taken as the
      // post-merge state without re-running the check against a clean tree. The
      // warn output listed two; a clean checkout has three more that local runs
      // did not surface. Same instrument as DRIFT-2 applies here and was not
      // used: list what cannot be fixed now, fail on an addition, fail if a
      // listed file gains a reference and is not delisted.
      //
      // Caller-owned for the same reason as DRIFT-2 — consumers must not
      // inherit rungate's exemptions.
      if (!orphanAllowlist) {
        if (orphans.length > 0) {
          console.warn(
            `WARN HYGIENE-3: ${orphans.length} file(s) with zero references — ` +
              `${orphans.join(", ")}. ADVISORY because no orphanAllowlist was supplied. ` +
              `Pass one to runDocHygiene to enforce it as a ratchet.`,
          );
        }
        return;
      }

      const newOrphans = orphans.filter(o => !orphanAllowlist.includes(o));
      expect(
        newOrphans,
        remedyMessage({
          root,
          check: "HYGIENE-3",
          violations: newOrphans,
          fix:
            "make something genuinely reference the file — a routing row, a spec, an import. " +
            "Do NOT add it to .claude/conformity-allowlists.json: DRIFT-3 diffs that file " +
            "against origin/main and fails any array that grew, so the obvious escape hatch " +
            "turns one red check into two. If the file is history rather than guidance, " +
            "move it under reference/ instead.",
        }),
      ).toEqual([]);

      const staleAllowlist = orphanAllowlist.filter(o => !orphans.includes(o));
      expect(
        staleAllowlist,
        remedyMessage({
          root,
          check: "HYGIENE-3 (stale exemption)",
          violations: staleAllowlist,
          fix:
            "these files are now referenced, so delete their entries from orphanFiles in " +
            ".claude/conformity-allowlists.json. Shrinking the list is always allowed; " +
            "only growth is refused.",
        }),
      ).toEqual([]);
    });

    test("HYGIENE-4: Every spec appears in the specs routing table", () => {
      // The table lives in .claude/rules/specs-routing.md, NOT AGENTS.md. This
      // check read AGENTS.md, which contains no spec references at all, so it
      // "found" 22 violations — every spec in the repo — and reported none of
      // them because it ended in expect(true).toBe(true) (#80). The premise was
      // stale, which is how a check this wrong stayed invisible.
      const routingPath = join(root, ".claude", "rules", "specs-routing.md");
      if (!existsSync(specsDir)) return checkSkipped("HYGIENE-4", "no specs/ directory");
      if (!existsSync(routingPath)) return checkSkipped("HYGIENE-4", "no .claude/rules/specs-routing.md");
      const routing = readFileSync(routingPath, "utf-8");
      const specFiles = readdirSync(specsDir)
        .filter(f => f.endsWith(".md"))
        // SPEC-TEMPLATE.md documents how to write a spec; it governs nothing.
        .filter(f => f !== "SPEC-TEMPLATE.md");
      const unlisted = specFiles.filter(f => !routing.includes(f));
      expect(
        unlisted,
        remedyMessage({
          root,
          check: "HYGIENE-4",
          violations: unlisted,
          fix:
            "add a row naming each file to .claude/rules/specs-routing.md — the table this " +
            "check reads. A spec with no `- [ ]` criteria needs its row to say so explicitly. " +
            "There is no exemption list for this one.",
        }),
      ).toEqual([]);
    });

    test("HYGIENE-5: reference/ contents not in active routing", () => {
      if (!existsSync(refDir)) return checkSkipped("HYGIENE-5", "no reference/ directory");
      if (!existsSync(join(root, "AGENTS.md"))) return checkSkipped("HYGIENE-5", "no AGENTS.md");
      const agentsContent = readFileSync(join(root, "AGENTS.md"), "utf-8");
      const leaked: string[] = [];
      for (const sub of readdirSync(refDir)) {
        const subPath = join(refDir, sub);
        try {
          if (require("fs").statSync(subPath).isDirectory()) {
            for (const f of readdirSync(subPath)) {
              if (agentsContent.includes(f) && !agentsContent.includes("reference/")) leaked.push(`reference/${sub}/${f}`);
            }
          } else {
            if (agentsContent.includes(sub) && !agentsContent.includes("reference/")) leaked.push(`reference/${sub}`);
          }
        } catch {}
      }
      // Was unconditionally passing after a console.warn (#80).
      expect(leaked).toEqual([]);
    });

    test("HYGIENE-10: All ADRs have doc-type: adr in frontmatter", () => {
      const adrDir = join(root, "docs", "adr");
      if (!existsSync(adrDir)) return;
      const missing: string[] = [];
      for (const f of readdirSync(adrDir).filter(f => f.endsWith(".md"))) {
        const content = readFileSync(join(adrDir, f), "utf-8");
        const fm = parseFrontmatter(content);
        if (!fm || fm["doc-type"] !== "adr") {
          missing.push(f);
          addFinding({
            ruleId: "HYGIENE-10",
            severity: "WARN",
            file: `docs/adr/${f}`,
            message: `ADR "${f}" missing doc-type: adr in frontmatter`,
            fixCommand: `Add "doc-type: adr" to frontmatter of docs/adr/${f}`,
          });
        }
      }
      if (missing.length > 0) {
        console.warn(`HYGIENE-10 WARN: ADRs missing doc-type: ${missing.join(", ")}. Fix: add "doc-type: adr" to frontmatter.`);
      }
    });

    test("HYGIENE-7: No spec files at root (must be in specs/)", () => {
      const allowlist = new Set([
        "AGENTS.md", "CLAUDE.md", "CLAUDE.local.md", "CODE-MAP.md",
        "README.md", "CHANGELOG.md", "CONTRIBUTING.md", "LICENSE.md",
        "ARCHITECTURE.md", "PRINCIPLES.md", "MODEL.md", "PROJECT-STATE.md",
      ]);
      const misplaced: string[] = [];
      for (const f of readdirSync(root).filter(f => f.endsWith(".md"))) {
        if (allowlist.has(f)) continue;
        const content = readFileSync(join(root, f), "utf-8");
        const fm = parseFrontmatter(content);
        if (fm?.["doc-type"] === "spec") {
          misplaced.push(f);
          addFinding({
            ruleId: "HYGIENE-7",
            severity: "FAIL",
            file: f,
            message: `Spec "${f}" is at root — must be in specs/`,
            fixCommand: `mv ${f} specs/${f}`,
          });
        }
      }
      if (misplaced.length > 0) {
        console.error(`HYGIENE-7 FAIL: Specs at root: ${misplaced.join(", ")}. Move to specs/.`);
      }
      expect(misplaced).toEqual([]);
    });

    test("HYGIENE-8: No ADR files outside docs/adr/", () => {
      const misplaced: string[] = [];
      const checkDirs = [root, join(root, "docs"), join(root, "specs")];
      for (const dir of checkDirs) {
        if (!existsSync(dir)) continue;
        for (const f of readdirSync(dir).filter(f => f.endsWith(".md"))) {
          const content = readFileSync(join(dir, f), "utf-8");
          const fm = parseFrontmatter(content);
          if (fm?.["doc-type"] === "adr") {
            const relPath = dir === root ? f : `${dir.replace(root + "/", "")}/${f}`;
            misplaced.push(relPath);
            addFinding({
              ruleId: "HYGIENE-8",
              severity: "FAIL",
              file: relPath,
              message: `ADR "${relPath}" is outside docs/adr/ — must be in docs/adr/`,
              fixCommand: `mv ${relPath} docs/adr/${f}`,
            });
          }
        }
      }
      if (misplaced.length > 0) {
        console.error(`HYGIENE-8 FAIL: ADRs outside docs/adr/: ${misplaced.join(", ")}. Move to docs/adr/.`);
      }
      expect(misplaced).toEqual([]);
    });

    test("HYGIENE-9: No doc files at root (except allowlisted)", () => {
      const allowlist = new Set([
        "AGENTS.md", "CLAUDE.md", "CLAUDE.local.md", "CODE-MAP.md",
        "README.md", "CHANGELOG.md", "CONTRIBUTING.md", "LICENSE.md",
        "ARCHITECTURE.md", "PRINCIPLES.md", "MODEL.md", "PROJECT-STATE.md",
      ]);
      const misplaced: string[] = [];
      for (const f of readdirSync(root).filter(f => f.endsWith(".md"))) {
        if (allowlist.has(f)) continue;
        const content = readFileSync(join(root, f), "utf-8");
        const fm = parseFrontmatter(content);
        if (fm?.["doc-type"] === "guide" || fm?.["doc-type"] === "doc") {
          misplaced.push(f);
          addFinding({
            ruleId: "HYGIENE-9",
            severity: "FAIL",
            file: f,
            message: `Doc "${f}" is at root — must be in docs/`,
            fixCommand: `mv ${f} docs/${f}`,
          });
        }
      }
      if (misplaced.length > 0) {
        console.error(`HYGIENE-9 FAIL: Docs at root: ${misplaced.join(", ")}. Move to docs/.`);
      }
      expect(misplaced).toEqual([]);
    });

    // WARN, not a gate, and the name now says so. This reports a review
    // BACKLOG — 119 pending candidates on rungate as of #80 — so asserting it
    // to zero would block every push until someone triages all of them. It
    // previously claimed "No unreviewed constraint candidates" while ending in
    // expect(true).toBe(true), which is the dishonest combination: a gate-
    // sounding name over an unconditional pass. Advisory is the honest shape
    // here; the lie was the name, not the leniency.
    test("WARN HYGIENE-6: Unreviewed constraint candidates in changed docs", async () => {
      const { extractConstraints } = await import("../scripts/extract-constraints");
      const result = await extractConstraints(root, { apply: false });

      for (const s of result.staleness) {
        addStaleness({ file: s.file, daysSince: s.daysSince, threshold: s.threshold, type: s.type });
      }

      // #5378 / SC-1945: only what the project wrote is a review backlog. A line in text the scaffold
      // generates (the AGENTS.md baseline, the ADR and spec templates) is rungate's, read by the one
      // decider the scaffold's DOC-RULES line uses. Only the backlog is filtered: coverage, intake and
      // promotion below read the extractor's whole result.
      const { textOwner } = await import("./scaffold/text-owner");
      const { GENERATED_AGENTS_MD_LINES } = await import("./scaffold/baseline-rules");
      const generatedLines = new Map([["AGENTS.md", GENERATED_AGENTS_MD_LINES]]);
      const projectCandidates = result.candidates.filter((c: any) => textOwner(root, c.source, { generatedLines }) === "project");
      const rungateCandidates = result.candidates.length - projectCandidates.length;

      for (const c of projectCandidates) {
        addCandidate({ rule: c.rule, source: c.source, hash: c.hash, status: "pending" });
      }

      if (result.staleness.length > 0) {
        console.warn(
          `Stale docs (past threshold): ${result.staleness.map((s: any) => `${s.file} (${s.daysSince}d, ${s.type} threshold=${s.threshold}d)`).join(", ")}`
        );
      }

      if (projectCandidates.length > 0) {
        console.warn(
          `${projectCandidates.length} unreviewed constraint candidates found. Run \`bunx rungate extract-constraints ${root}\` to review.`
        );
      }
      if (rungateCandidates > 0) {
        console.log(
          `HYGIENE-6 left out ${rungateCandidates} constraint candidates as rungate's text (the scaffold generates them); none is for review.`
        );
      }

      // The leniency above is about the BACKLOG. It was never meant to be
      // leniency about whether the scan happened, and `expect(true).toBe(true)`
      // made it both: with no assertion on the reading, the only red this
      // check could produce was a timeout — which is exactly the red it
      // produced, four times, until #508 made the staleness scan one git
      // call instead of ninety-two.
      //
      // So the reading is asserted and the backlog still is not. `0
      // candidates` over 91 documents and `0 candidates` over 4 are the same
      // line of output, and nothing here could previously tell them apart.
      console.log(
        `HYGIENE-6 coverage: read ${result.coverage.read} of ${result.coverage.planned} planned documents ` +
          `from ${result.scan.roots.length} directories (${result.scan.source})`,
      );

      // #545/#544. The failure intake and the promotion decision are reported
      // here and asserted nowhere: HYGIENE-6 is advisory by declaration, and a
      // new refusal in it would turn a backlog report into a gate.
      //
      // What it is NOT allowed to be is silent. The intake reads `git log`,
      // and `actions/checkout@v4` with no `fetch-depth` clones to depth 1, so
      // on a runner this line says UNMEASURED/SHALLOW_HISTORY — which is the
      // state, printed, rather than a zero that reads as "no failures found".
      const { promotionSummary } = await import("./rule-promotion");
      console.log(
        `HYGIENE-6 intake: ${result.evidence.reading}, ` +
          `${result.evidence.candidates.length} evidence-backed candidates ` +
          `over ${result.evidence.commitsScanned} commits` +
          (result.evidence.unmeasuredReasons.length > 0
            ? ` — ${result.evidence.unmeasuredReasons.join("; ")}`
            : ""),
      );
      console.log(`HYGIENE-6 ${promotionSummary(result.promotion)}`);
      expect(
        result.coverage.planned,
        "the documentation scan planned no files, so this check measured nothing",
      ).toBeGreaterThan(0);
      expect(
        result.coverage.unread,
        "planned documents could not be read, so the candidate list above is partial",
      ).toEqual([]);
    });

    test("HYGIENE-11: Stale unreferenced files warn with archival suggestion", () => {
      const index = getRefIndex();
      // stalenessThreshold through the loader (ADR-002 D1, #309), default 90
      // days. The bare `catch {}` is kept deliberately narrow in meaning: a
      // config that cannot be read must not take HYGIENE-11 down, but it also
      // must not silently become 90 — which, with nothing logged, is what it
      // used to do.
      let threshold = 90;
      try {
        const config = tryLoadRungateConfig(root);
        if (typeof config?.stalenessThreshold === "number") {
          threshold = config.stalenessThreshold;
        }
      } catch (err) {
        console.warn(
          `WARN: HYGIENE-11 could not read the rungate config (${(err as Error).name}); ` +
            `using the ${threshold}-day default. A configured threshold is NOT in effect.`,
        );
      }

      // Scan docs directories for markdown files — skip reference/ entirely (AC-2)
      const scanTargets: string[] = [];
      const docDirs = ["specs", "docs", "docs/adr", "docs/research", "docs/council", "docs/guides"];
      for (const rel of docDirs) {
        const dir = join(root, rel);
        if (!existsSync(dir)) continue;
        for (const f of readdirSync(dir).filter(f => f.endsWith(".md"))) {
          const fullPath = join(dir, f);
          try {
            if (statSync(fullPath).isFile()) {
              scanTargets.push(`${rel}/${f}`);
            }
          } catch {}
        }
      }

      // Also scan root-level markdown (excluding reference/)
      for (const f of readdirSync(root).filter(f => f.endsWith(".md"))) {
        scanTargets.push(f);
      }

      // Filter out reference/ paths (AC-2)
      const filtered = scanTargets.filter(f => !f.startsWith("reference/") && !f.includes("/reference/"));

      // One git call for every file, not one per file (#323).
      //
      // This was `spawnSync("git", ["log", "-1", ..., "--", rel])` inside the
      // loop: 60 serial subprocesses against the same repository, each with
      // its own 5-second timeout. Nothing was wrong with any single call — the
      // test was load-sensitive by construction, and if any one spawn was slow
      // (another suite holding the index, a busy machine, a cold cache) it hit
      // the timeout and the test went red. Measured at 1 failure in 3
      // identical runs, always at ~5007 ms. It also got worse on its own as
      // the repo grew, because more docs means more dice rolls.
      //
      // `--name-only` over the whole history, walked newest-first, gives every
      // path's most recent commit date from a single subprocess. The first
      // time a path is seen is its latest commit, so later entries are
      // ignored.
      //
      // `filtered` is passed, NOT `docDirs`. The first cut of this fix passed
      // the six doc directories, and `git log -- specs docs` has nothing to
      // say about the six root-level markdown files this scan also walks —
      // AGENTS.md, CLAUDE.md, SUCCESS.md and friends dropped out of the map,
      // and the `if (!dateStr) continue` below read that as "newly added, so
      // not stale". Handing it the exact lookup set keeps the pathspec and the
      // keys the same list by construction.
      const lastCommit = lastCommitDates(root, filtered);

      const staleUnreferenced: { file: string; daysSince: number }[] = [];
      for (const rel of filtered) {
        const dateStr = lastCommit.get(rel);
        // No commit for this path means it is untracked or newly added, which
        // is the opposite of stale.
        if (!dateStr) continue;
        const daysSince = (Date.now() - new Date(dateStr).getTime()) / (1000 * 60 * 60 * 24);
        if (daysSince <= threshold) continue;

        // Check cross-references: filename must appear somewhere in the codebase index
        const basename = rel.split("/").pop()!;
        if (index.includes(basename)) continue;

        staleUnreferenced.push({ file: rel, daysSince: Math.floor(daysSince) });
      }

      // AC-3: Each warning includes git mv archival command
      if (staleUnreferenced.length > 0) {
        for (const entry of staleUnreferenced) {
          const archiveDest = `reference/${entry.file.split("/").pop()}`;
          addFinding({
            ruleId: "HYGIENE-11",
            severity: "WARN",
            file: entry.file,
            message: `Stale unreferenced file (${entry.daysSince}d, threshold=${threshold}d)`,
            fixCommand: `git mv ${entry.file} ${archiveDest}`,
          });
          console.warn(`HYGIENE-11: ${entry.file} — stale (${entry.daysSince}d) and unreferenced. Fix: git mv ${entry.file} ${archiveDest}`);
        }
      }

      // AC-1: At least 2 assertions
      // 1. reference/ files were filtered out
      const referenceFiles = scanTargets.filter(f => f.startsWith("reference/") || f.includes("/reference/"));
      expect(filtered.every(f => !f.startsWith("reference/") && !f.includes("/reference/"))).toBe(true);

      // 2. All stale unreferenced entries have git mv fix commands
      const hygieneFindings = getFindings().filter(f => f.ruleId === "HYGIENE-11");
      expect(hygieneFindings.every(f => f.fixCommand?.startsWith("git mv "))).toBe(true);
    });

    test("HYGIENE-REPORT: Write unified findings report", () => {
      const findings = getFindings();
      const candidates = getCandidates();
      const staleness = getStaleness();
      const totalItems = findings.length + candidates.length + staleness.length;

      if (totalItems > 0) {
        const reportPath = writeFindingsReport(root);
        console.log(`\n📋 Findings written to ${reportPath}`);
        if (findings.length > 0) {
          console.log(`   Issues: ${findings.filter(f => f.severity === "FAIL").length} FAIL, ${findings.filter(f => f.severity === "WARN").length} WARN`);
          for (const f of findings) {
            console.log(`   ${f.severity}: ${f.file} — ${f.message}`);
            if (f.fixCommand) console.log(`     Fix: ${f.fixCommand}`);
          }
        }
        if (candidates.length > 0) {
          console.log(`   Constraint candidates: ${candidates.length} pending review`);
          for (const c of candidates) {
            console.log(`     "${c.rule}" (${c.source})`);
          }
          console.log(`   → Run \`bunx rungate extract-constraints ${root}\` to apply or reject`);
        }
        if (staleness.length > 0) {
          console.log(`   Stale docs: ${staleness.length}`);
          for (const s of staleness) {
            console.log(`     ${s.file} — ${s.daysSince}d old (${s.type} threshold: ${s.threshold}d)`);
          }
        }
      }
      expect(true).toBe(true);
    });
  });
}

// ── Agent file validation ──────────────────────────────────

export function runAgentFileValidation(root: string) {
  const agentsDir = join(root, ".claude", "agents");

  describe("Agent File Validation", () => {
    test("AGENT-1: .claude/agents/ directory exists (code projects)", () => {
      const isCode = existsSync(join(root, "src")) || existsSync(join(root, "lib")) ||
        existsSync(join(root, "gates")) || existsSync(join(root, "Makefile"));
      if (!isCode) return;
      expect(existsSync(agentsDir)).toBe(true);
    });

    test("AGENT-2: All agent files have required frontmatter (name + description)", () => {
      if (!existsSync(agentsDir)) return;
      const invalid: string[] = [];
      for (const f of readdirSync(agentsDir).filter(f => f.endsWith(".md"))) {
        const content = readFileSync(join(agentsDir, f), "utf-8");
        const fm = parseFrontmatter(content);
        if (!fm || !fm.name) invalid.push(`${f}: missing 'name' field`);
        else if (!fm.description) invalid.push(`${f}: missing 'description' field`);
      }
      if (invalid.length > 0) {
        console.warn(`Invalid agent files (Claude Code will SKIP these silently):\n  ${invalid.join("\n  ")}`);
      }
      expect(invalid).toEqual([]);
    });

    test("AGENT-3: Agent file names are lowercase (Claude Code matching requirement)", () => {
      if (!existsSync(agentsDir)) return;
      const bad: string[] = [];
      for (const f of readdirSync(agentsDir).filter(f => f.endsWith(".md"))) {
        const basename = f.replace(/\.md$/, "");
        if (basename !== basename.toLowerCase() || basename.includes(" ")) {
          bad.push(f);
        }
      }
      expect(bad).toEqual([]);
    });

    test("AGENT-4: Agent name field matches filename", () => {
      if (!existsSync(agentsDir)) return;
      const mismatched: string[] = [];
      for (const f of readdirSync(agentsDir).filter(f => f.endsWith(".md"))) {
        const content = readFileSync(join(agentsDir, f), "utf-8");
        const fm = parseFrontmatter(content);
        if (!fm?.name) continue;
        const basename = f.replace(/\.md$/, "");
        if (fm.name !== basename) {
          mismatched.push(`${f}: name="${fm.name}" but filename="${basename}"`);
        }
      }
      if (mismatched.length > 0) {
        console.warn(`Agent name/filename mismatch (subagent_type won't match):\n  ${mismatched.join("\n  ")}`);
      }
      expect(mismatched).toEqual([]);
    });

    test("AGENT-5: Shared agent principles exist as unconditional rule", () => {
      const rulesDir = join(root, ".claude", "rules");
      if (!existsSync(rulesDir)) {
        addFinding({ ruleId: "AGENT-5", severity: "FAIL", file: ".claude/rules/", message: "No rules directory found", fixCommand: "Re-scaffold to generate rules" });
        expect(existsSync(rulesDir)).toBe(true);
        return;
      }
      const principlesFile = join(rulesDir, "agent-principles.md");
      expect(existsSync(principlesFile)).toBe(true);
      const content = readFileSync(principlesFile, "utf-8");
      expect(content).toContain("Core Principles");
    });

    test("AGENT-7: All agent briefs have required sections", () => {
      if (!existsSync(agentsDir)) return;
      const sectionChecks: Array<{ name: string; pattern: RegExp }> = [
        { name: "frontmatter", pattern: /^---\n[\s\S]*?\n---/ },
        { name: "identity", pattern: /You are\s+\w+/i },
        { name: "agent-specific-section", pattern: /^##\s+(Workflow|Rules|Testing|Discovery|What you|TDD|CLI|UI|Project Type|Efficiency|Design|Architecture|Context|Report)/im },
      ];
      const missing: string[] = [];
      for (const f of readdirSync(agentsDir).filter(f => f.endsWith(".md"))) {
        const content = readFileSync(join(agentsDir, f), "utf-8");
        for (const check of sectionChecks) {
          if (!check.pattern.test(content)) {
            missing.push(`${f}: missing required section '${check.name}'`);
            addFinding({
              ruleId: "AGENT-REQUIRED-SECTION",
              severity: "FAIL",
              file: `.claude/agents/${f}`,
              message: `Brief missing required section: ${check.name}`,
            });
          }
        }
      }
      if (missing.length > 0) {
        console.error(`Agent briefs missing required sections:\n  ${missing.join("\n  ")}`);
      }
      expect(missing).toEqual([]);
    });

    test("AGENT-8: Agent brief models match the roles config", () => {
      if (!existsSync(agentsDir)) return;
      // Was hardcoded to "sonnet". Roles are now routed per-role, so the
      // meaningful check is that each brief matches its configured model —
      // briefs are generated from that config, and a mismatch means someone
      // hand-edited generated output.
      //
      // #90: this read `.claude/rungate.json` directly, which is the LEGACY
      // monolith. Scaffold migrated projects to `.claude/rungate/` and
      // generates briefs from `roles.json` there, so on any migrated project
      // the generator and this validator read different files. They disagreed
      // in this very repo — roles.json said sonnet, the stale monolith said
      // opus — and AGENT-8 reported a violation against output that exactly
      // matched its real source.
      //
      // The failure mode was worse than a false alarm: the message told the
      // reader to "re-scaffold instead of editing the brief", and
      // re-scaffolding reproduced the same briefs, so following the advice
      // could not clear it.
      //
      // Go through the canonical loader, which understands both layouts and
      // prefers the directory. tryLoadRungateConfig is the non-throwing
      // variant: absent config is "nothing to check", while a MALFORMED
      // config still throws, per ADR-001 D2 — a broken config must not read
      // as an unconfigured one.
      const VALID_MODELS = ["sonnet", "opus", "haiku", "fable"];
      const roles: Record<string, { model?: string }> =
        (tryLoadRungateConfig(root)?.roles as Record<string, { model?: string }>) ?? {};

      const wrong: string[] = [];
      for (const f of readdirSync(agentsDir).filter(f => f.endsWith(".md"))) {
        const content = readFileSync(join(agentsDir, f), "utf-8");
        const fm = parseFrontmatter(content);
        const role = f.replace(/\.md$/, "");
        const expected = roles[role]?.model;
        if (!fm?.model) {
          wrong.push(`${f}: missing model field`);
        } else if (!VALID_MODELS.includes(fm.model)) {
          wrong.push(`${f}: model is "${fm.model}", expected one of ${VALID_MODELS.join("|")}`);
        } else if (expected && fm.model !== expected) {
          wrong.push(`${f}: model is "${fm.model}", but the roles config says "${expected}" — re-scaffold instead of editing the brief`);
        }
      }
      if (wrong.length > 0) {
        wrong.forEach(w => addFinding({
          ruleId: "AGENT-MODEL",
          severity: "FAIL",
          file: `.claude/agents/${w.split(":")[0]}`,
          message: w,
        }));
        console.error(`Agent briefs with wrong model:\n  ${wrong.join("\n  ")}`);
      }
      expect(wrong).toEqual([]);
    });

    test("AGENT-9: All agent briefs are under 120 lines", () => {
      if (!existsSync(agentsDir)) return;
      const over: string[] = [];
      for (const f of readdirSync(agentsDir).filter(f => f.endsWith(".md"))) {
        const content = readFileSync(join(agentsDir, f), "utf-8");
        const lineCount = content.trimEnd().split("\n").length;
        if (lineCount > 120) {
          over.push(`${f}: ${lineCount} lines (max 120)`);
          addFinding({
            ruleId: "AGENT-LINECOUNT",
            severity: "FAIL",
            file: `.claude/agents/${f}`,
            message: `Brief is ${lineCount} lines, exceeds 120-line cap`,
          });
        }
      }
      if (over.length > 0) {
        console.error(`Agent briefs over 120 lines:\n  ${over.join("\n  ")}`);
      }
      expect(over).toEqual([]);
    });

    test("AGENT-11: AGENTS.md is under line cap (sigmoid collapse prevention)", () => {
      const agentsMdPath = join(root, "AGENTS.md");
      if (!existsSync(agentsMdPath)) return;
      const content = readFileSync(agentsMdPath, "utf-8");
      const lineCount = content.trimEnd().split("\n").length;
      const consumerLines = (content.match(/^- \w/gm) || []).length;
      // 100 until #3676, which added the one Commands-table row that names every
      // CLI command so `commands-routing.md` could be scoped (4.9 KB off launch).
      const cap = 101 + Math.max(0, consumerLines - 10);
      if (lineCount > cap) {
        addFinding({
          ruleId: "AGENTS-MD-LINECOUNT",
          severity: "FAIL",
          file: "AGENTS.md",
          message: `AGENTS.md is ${lineCount} lines, exceeds ${cap}-line cap (base 101 + ${Math.max(0, consumerLines - 10)} consumer lines). Move reference tables to .claude/rules/`,
        });
      }
      expect(lineCount).toBeLessThanOrEqual(cap);
    });

    test("AGENT-10: No unfilled template variables in agent briefs", () => {
      if (!existsSync(agentsDir)) return;
      const unfilled: string[] = [];
      for (const f of readdirSync(agentsDir).filter(f => f.endsWith(".md"))) {
        const content = readFileSync(join(agentsDir, f), "utf-8");
        const vars = content.match(/\$\{[A-Z_]+\}/g);
        if (vars && vars.length > 0) {
          unfilled.push(`${f}: unfilled template variables: ${vars.join(", ")}`);
          addFinding({
            ruleId: "AGENT-TEMPLATE-VAR",
            severity: "FAIL",
            file: `.claude/agents/${f}`,
            message: `Brief has unfilled template variables: ${vars.join(", ")}`,
          });
        }
      }
      if (unfilled.length > 0) {
        console.error(`Agent briefs with unfilled template variables:\n  ${unfilled.join("\n  ")}`);
      }
      expect(unfilled).toEqual([]);
    });

    test("AGENT-6: All file paths referenced in briefs exist", () => {
      if (!existsSync(agentsDir)) return;
      // #884: a reference into a package that is not installed here is
      // UNMEASURED, not broken. A ship worktree has no install, and reporting
      // its missing corpus as the project's test health failed `tests-pass` on
      // every run. The three outcomes live in `lib/brief-references.ts`.
      const reading = briefReferenceReading(root, agentsDir);

      for (const u of reading.unresolvable) {
        addFinding({
          ruleId: "AGENT-REF-UNMEASURED",
          severity: "WARN",
          file: `.claude/agents/${u.brief}`,
          message: unresolvableBriefReferenceMessage(u),
          fixCommand: `Install dependencies in this checkout and re-run — "${u.packageRoot}" is absent, so AGENT-6 could not check this reference`,
        });
      }
      for (const b of reading.broken) {
        addFinding({
          ruleId: "AGENT-BROKEN-REF",
          severity: "FAIL",
          file: `.claude/agents/${b.brief}`,
          message: `Brief references "${b.ref}" but file does not exist`,
          fixCommand: `Check prompts/ directory for correct filename — may be a typo or renamed file`,
        });
      }

      const notice = unmeasuredBriefReferenceNotice(reading);
      if (notice !== null) console.error(notice);

      const broken = reading.broken.map(b => `${b.brief} → ${b.ref}`);
      if (broken.length > 0) {
        console.error(`Broken references in agent briefs:\n  ${broken.join("\n  ")}`);
      }
      expect(broken).toEqual([]);
    });
  });
}

// ── SC-294: Directory validation ───────────────────────────

export function runDirectoryValidation(root: string) {
  const specsDir = join(root, "specs");

  describe("Directory Validation (SC-294)", () => {
    test("SC-294: Every specs/ subdirectory has a parent spec file", () => {
      if (!existsSync(specsDir)) return;

      const invalid: string[] = [];

      // Find all subdirectories in specs/
      const entries = readdirSync(specsDir);
      const subdirs = entries.filter(entry => {
        const fullPath = join(specsDir, entry);
        try {
          return statSync(fullPath).isDirectory();
        } catch {
          return false;
        }
      });

      // For each subdirectory, check if there's a corresponding parent spec
      for (const subdir of subdirs) {
        // Find all .md files in specs/
        const specFiles = entries.filter(f => f.endsWith(".md"));

        // Check if any spec file derives to this directory name
        let found = false;
        for (const specFile of specFiles) {
          const derived = deriveDirectoryName(specFile);
          if (derived === subdir) {
            found = true;
            break;
          }
        }

        if (!found) {
          invalid.push(`${subdir}/: no parent spec derives to this directory name`);
        }
      }

      if (invalid.length > 0) {
        console.error(`Hand-created directories (SC-294 violation):\n  ${invalid.join("\n  ")}\n\nDirectories MUST be created by split-spec.ts, not manually.`);
      }
      expect(invalid).toEqual([]);
    });
  });
}

// ── Fallow integration ─────────────────────────────────────

interface FallowResult {
  total_issues: number;
  elapsed_ms: number;
  summary: Record<string, number>;
  unused_files: Array<{ path: string }>;
  unused_exports: Array<{ path: string; export_name: string; line?: number }>;
  unused_dependencies: Array<{ name: string }>;
  circular_dependencies: Array<{ path: string; chain?: string[] }>;
  workspace_diagnostics: Array<{ kind: string; message: string }>;
}

// `fallow` is an optional external tool and is NOT a declared dependency. When
// it is absent, `npx fallow` does a registry fetch on every invocation — four
// tests x one fetch each, each outliving bun's per-test timeout. The tests then
// fail as timeouts instead of skipping, which blocks the pre-push conformity
// gate on a tool nobody installed.
//
// Resolve it locally instead, with no network path. The predicate moved to
// `lib/fallow-availability.ts` in #581 and is re-exported here rather than
// copied: this module imports `bun:test` at module scope, so a CLI cannot
// import it, and `scripts/generate-code-map.ts` is a CLI that needed the
// same answer. It had a second answer — a bare `npx fallow` — for four
// months, which is the defect #581 is about.
export { fallowAvailable };

/**
 * Shared skip notice — a skipped check must say so, not read as a pass, and
 * must say WHICH silence it is (#935).
 *
 * It used to take only the check name and print one sentence: *"fallow is not
 * installed (not a declared dependency)"*. That sentence was printed for a
 * run the clock killed, on trees where fallow is an exactly-pinned declared
 * dependency, because `runFallowCommand` returned `null` for both. The
 * reading is passed in now, so the notice is the reading's own sentence
 * rather than a guess about which of three things happened.
 */
function fallowSkipped(check: string, why: FallowUnavailable): void {
  console.warn(`SKIP ${check}: ${why.reason}. This check did NOT run.`);
}

/**
 * The reading, or the refusal that says why there isn't one.
 *
 * Delegates to `lib/fallow-availability.ts` — one spawn in the tree, one
 * budget, and the timeout classified before the empty-stdout branch. This
 * function used to hold its own copy of all three (#935).
 */
function runFallowCommand(root: string, args: string[]): FallowReading<FallowResult> {
  return runFallowJson<FallowResult>(root, args);
}

export function runFallowCheck(root: string, opts?: { skipUnusedExports?: boolean; warnOnly?: boolean }) {
  const fail = !opts?.warnOnly;
  describe("Fallow: static analysis", () => {
    // Before the four checks, not inside the first of them. fallow builds its
    // index on first use — ~1.5s cold against ~455ms warm — and whichever
    // check ran first paid for it alone. That made FALLOW-1 look slow and the
    // other three look fast, which sent two investigations after FALLOW-1's
    // own query instead of after the cold start (#935).
    beforeAll(() => warmFallow(root), FALLOW_BUDGET_MS);

    test("FALLOW-1: No unused files", () => {
      const reading = runFallowCommand(root, ["dead-code", "--unused-files"]);
      if ("unavailable" in reading) { fallowSkipped("FALLOW-1 (unused files)", reading.unavailable); return; }
      const result = reading.data;
      const unused = result.unused_files.map(f => f.path).filter(p => !p.includes("test/fixtures/") && !p.includes("reference/"));
      if (unused.length > 0) {
        console.warn(`Unused files (${unused.length}):\n  ${unused.slice(0, 10).join("\n  ")}${unused.length > 10 ? `\n  ... and ${unused.length - 10} more` : ""}`);
      }
      if (fail) expect(unused).toEqual([]);
    }, FALLOW_BUDGET_MS);

    if (!opts?.skipUnusedExports) {
      test("FALLOW-2: No unused exports", () => {
        const reading = runFallowCommand(root, ["dead-code", "--unused-exports"]);
        if ("unavailable" in reading) { fallowSkipped("FALLOW-2 (unused exports)", reading.unavailable); return; }
        const unused = (reading.data.unused_exports || [])
          .filter(e => !e.path.includes("test/fixtures/") && !e.path.includes("reference/"))
          .map(e => `${e.path}:${e.line ?? "?"} ${e.export_name}`);
        if (unused.length > 0) {
          console.warn(`Unused exports (${unused.length}):\n  ${unused.slice(0, 10).join("\n  ")}${unused.length > 10 ? `\n  ... and ${unused.length - 10} more` : ""}`);
        }
        if (fail) expect(unused).toEqual([]);
      }, FALLOW_BUDGET_MS);
    }

    test("FALLOW-3: No unused dependencies", () => {
      const reading = runFallowCommand(root, ["dead-code", "--unused-deps"]);
      if ("unavailable" in reading) { fallowSkipped("FALLOW-3 (unused dependencies)", reading.unavailable); return; }
      const unused = reading.data.unused_dependencies?.map(d => d.name) || [];
      if (unused.length > 0) {
        console.warn(`Unused dependencies (${unused.length}):\n  ${unused.join("\n  ")}`);
      }
      if (fail) expect(unused).toEqual([]);
    }, FALLOW_BUDGET_MS);

    test("FALLOW-4: No circular dependencies", () => {
      const reading = runFallowCommand(root, ["dead-code"]);
      if ("unavailable" in reading) { fallowSkipped("FALLOW-4 (circular dependencies)", reading.unavailable); return; }
      const circles = reading.data.circular_dependencies || [];
      if (circles.length > 0) {
        console.warn(`Circular dependencies (${circles.length}):\n  ${circles.slice(0, 5).map(c => c.path || JSON.stringify(c.chain ?? c)).join("\n  ")}${circles.length > 5 ? `\n  ... and ${circles.length - 5} more` : ""}`);
      }
      if (fail) expect(circles).toEqual([]);
    }, FALLOW_BUDGET_MS);
  });
}

export function runPackageValidation(root: string) {
  describe("Package validation", () => {
    test("PKG-1: package.json exists", () => {
      expect(existsSync(join(root, "package.json"))).toBe(true);
    });

    test("PKG-2: required fields present", () => {
      const pkgPath = join(root, "package.json");
      if (!existsSync(pkgPath)) return;
      const pkg = JSON.parse(readFileSync(pkgPath, "utf-8"));
      expect(pkg.name).toBeDefined();
      expect(pkg.type).toBe("module");
      expect(pkg.scripts?.test).toBeDefined();
    });

    test("PKG-3: devDependencies.rungate present", () => {
      const pkgPath = join(root, "package.json");
      if (!existsSync(pkgPath)) return;
      const pkg = JSON.parse(readFileSync(pkgPath, "utf-8"));
      // The harness is not a consumer of itself. npm has no way to express
      // a self-dependency and would be wrong to: `rungate` IS the thing
      // this check asks every other project to depend on. Surfaced by #208
      // — once rungate's own conformity test stopped being frozen by
      // `safeWrite`, this check ran here for the first time and failed on a
      // requirement it is not possible to satisfy.
      if (isHarnessItself(root)) return;
      expect(pkg.devDependencies?.rungate).toBeDefined();
    });
  });
}

/**
 * #87 — TSC-1 demanded a tsconfig.json that the generator had deliberately
 * decided not to write.
 *
 * `createTsconfig` skips a project with no hand-written TypeScript, because a
 * tsconfig whose `include` matches nothing is tsc error TS18003 — a type check
 * that reads as broken rather than as "nothing to check". `createCiWorkflows`
 * and the AGENTS.md generator both agreed and emitted no step and no row. Then
 * this hard assert ran in that same consumer's generated conformity suite and
 * failed over the absent file. Both halves of the question were asserted at
 * once, which is the contradiction #87 was filed to settle.
 *
 * Settled in favour of "consumers may be non-TypeScript projects", so TSC-1
 * asks `tsconfigVerdict` — the one predicate `createTsconfig` uses — whether
 * it has anything to assert. The skip is RECORDED as a finding rather than
 * taken quietly: an unmeasured check and a satisfied check look identical from
 * the outside, and `.claude/rules/config-access.md` names the silent form as
 * the anti-pattern it is.
 */
export function runTsconfigValidation(root: string) {
  describe("TSConfig validation", () => {
    test("TSC-1: tsconfig.json exists where TypeScript source does", () => {
      const verdict = tsconfigVerdict(root);
      if (!verdict.applicable) {
        addFinding({
          ruleId: "TSC-1",
          severity: "WARN",
          file: "tsconfig.json",
          message: `UNMEASURED: ${verdict.reason}`,
        });
        return;
      }
      expect(verdict.present, verdict.reason).toBe(true);
    });

    test("TSC-2: strict mode enabled", () => {
      const tscPath = join(root, "tsconfig.json");
      if (!existsSync(tscPath)) return;
      // TypeScript reads tsconfig.json as JSONC: `bun init` and `tsc --init`
      // both write comments into it, so `JSON.parse` would fail a file tsc
      // accepts. `Bun.JSONC` is the reader lib/feature-files.ts already uses.
      let tsconfig: { compilerOptions?: { strict?: unknown } };
      try {
        tsconfig = Bun.JSONC.parse(readFileSync(tscPath, "utf-8")) as typeof tsconfig;
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        expect.unreachable(`tsconfig.json is not valid JSONC: ${reason}`);
      }
      if (!tsconfig.compilerOptions?.strict) {
        console.warn("WARN: tsconfig.json strict mode not enabled");
      }
    });
  });
}

export function runModuleDepthCheck(root: string) {
  describe("Module depth analysis", () => {
    test("DEPTH-1: no shallow modules (more exports than internal functions)", () => {
      const srcDir = join(root, "src");
      if (!existsSync(srcDir)) return;
      const shallow: string[] = [];
      for (const f of readdirSync(srcDir).filter(f => f.endsWith(".ts"))) {
        const content = readFileSync(join(srcDir, f), "utf-8");
        const exportCount = (content.match(/export\s+(function|const|class|type|interface)\s/g) || []).length;
        const internalCount = (content.match(/(?<!export\s)(function|const)\s+[a-z]/g) || []).length;
        if (exportCount > 0 && internalCount > 0 && exportCount > internalCount) {
          shallow.push(`${f}: ${exportCount} exports, ${internalCount} internal`);
        }
      }
      if (shallow.length > 0) {
        console.warn(`WARN: Shallow modules:\n  ${shallow.join("\n  ")}`);
      }
    });

    test("DEPTH-2: modules with >3 importers have contract tests", () => {
      const srcDir = join(root, "src");
      const testDir = join(root, "test");
      if (!existsSync(srcDir)) return;
      const importCounts: Record<string, number> = {};
      for (const f of readdirSync(srcDir).filter(f => f.endsWith(".ts"))) {
        const content = readFileSync(join(srcDir, f), "utf-8");
        const imports = content.match(/from\s+["']\.\/([^"']+)["']/g) || [];
        for (const imp of imports) {
          const target = imp.match(/["']\.\/([^"']+)["']/)?.[1] || "";
          importCounts[target] = (importCounts[target] || 0) + 1;
        }
      }
      const highImport = Object.entries(importCounts).filter(([, c]) => c > 3);
      if (highImport.length > 0 && existsSync(testDir)) {
        const testFiles = readdirSync(testDir).filter(f => f.endsWith(".test.ts"));
        for (const [mod, count] of highImport) {
          const hasTest = testFiles.some(t => t.includes(mod.replace(/\.ts$/, "")));
          if (!hasTest) {
            console.warn(`WARN: ${mod} has ${count} importers but no contract test`);
          }
        }
      }
    });
  });
}

// ── Config access conformity (ADR-002 D4, #309) ────────────────
//
// ADR-001 decided the single-loader policy on 2026-10-05 and specified this
// check as the enforcement. It was never built. Six days later the thing it
// was written to stop had gone from ~24 sites to ~89 — the policy was
// written down the whole time, which is the measurement that makes
// "a rule nothing executes is not a rule" a number rather than a slogan.
//
// TWO checks, not one, because there are two bypass routes and ADR-001's
// single check would have missed eleven of them: `workflows/*.js` reaches
// config from inside agent PROMPT TEXT, which a TypeScript-source scan does
// not look at.
//
// ## The self-reference trap
//
// This file is inside the scanned set and is about to contain the literals
// it searches for. An allowlist naming the exempt files becomes evidence
// those files are referenced — this repo has hit that three times. So the
// pattern is ASSEMBLED from fragments that never appear adjacent in this
// source, and the test asserts the check reports zero against its own file.
// The three real violations this file used to carry are migrated to the
// loader in the same change, so that zero is a fact and not an exemption.
const CFG_DOT = ".";
const CFG_DIR = "claude";
const CFG_NAME = "rungate";

/**
 * A path being built to the config, in CODE.
 *
 * Comments are blanked by `stripJsComments` before this runs — offset
 * preserving, already proven on `ship.js` by its own suite — rather than by a
 * line rule of my own. Prose that DISCUSSES the config is not an access, and
 * counting it would bury the real sites in noise until the ratchet became a
 * number nobody reads.
 *
 * STATED LIMIT, carried over from ADR-001 and not an oversight: this is
 * string matching, so `join(root, CFG_DOT + CFG_DIR, dynamicName)` is not
 * caught. It catches every one of the present sites; a variable-constructed
 * path is not the realistic failure mode and an AST check is not worth the
 * dependency.
 */
function configAccessPattern(): RegExp {
  return new RegExp(
    "\\" + CFG_DOT + CFG_DIR + "[\"'`/\\\\,\\s)]+\\s*[\"'`]?" + CFG_NAME,
    "g",
  );
}

/**
 * Calls whose arguments are FILESYSTEM PATHS (#415).
 *
 * The positive list IS the definition, not a heuristic: a config path that
 * reaches the disk is either built by a path API or handed straight to an fs
 * one. Everything a `node:path` call touches is a path by construction.
 */
const FS_PATH_CALLS = new Set([
  "existsSync", "readFileSync", "writeFileSync", "appendFileSync", "readdirSync",
  "mkdirSync", "rmSync", "rmdirSync", "unlinkSync", "statSync", "lstatSync",
  "copyFileSync", "cpSync", "renameSync", "realpathSync", "readlinkSync", "openSync",
]);

/**
 * `node:path` builders. Receiver-checked, unlike the fs names above, because
 * `Array.prototype.join` shares one of them and `["a", "b"].join(", ")` is
 * text. A bare `join` is the named import this repo uses; `path.join` is the
 * namespace form.
 */
const PATH_BUILDERS = new Set(["join", "resolve", "relative", "normalize"]);

/**
 * Handing a shell a command that names the config is a read, and the literal
 * carrying it has spaces in it by construction — `cat <root>/…json` would
 * otherwise read as prose and go uncounted, which is the one fail-open the
 * prose rule could have opened on its own.
 */
const SHELL_CALLS = new Set(["execSync", "exec", "execFileSync", "spawnSync", "spawn"]);

function isPathCall(callee: string | null): boolean {
  if (!callee) return false;
  const bare = callee.slice(callee.lastIndexOf(".") + 1);
  if (FS_PATH_CALLS.has(bare) || SHELL_CALLS.has(bare)) return true;
  return PATH_BUILDERS.has(bare) && (callee === bare || callee === `path.${bare}`);
}

/**
 * Calls that take TEXT. Both are universal JS idioms rather than names out of
 * this repo — `x.push(…)` into a list of messages, and `console.*` — and both
 * are needed because a documentation entry can carry a path-SHAPED literal:
 * `keyFiles.push({ file: "…/" })` is a row in a generated table, not a read.
 */
function isTextCall(callee: string | null): boolean {
  if (!callee) return false;
  return callee.endsWith(".push") || callee.startsWith("console.");
}

/** The dotted name immediately left of an open paren, or `""` for a group. */
function calleeBefore(text: string, parenIndex: number): string {
  let j = parenIndex - 1;
  while (j >= 0 && /\s/.test(text[j]!)) j--;
  const end = j + 1;
  while (j >= 0 && /[A-Za-z0-9_$.]/.test(text[j]!)) j--;
  return text.slice(j + 1, end);
}

/** What a config-path match turned out to be. */
export type ConfigSiteKind = "use" | "mention";

export interface ConfigSite {
  /** Offset in the comment-stripped source. */
  index: number;
  kind: ConfigSiteKind;
  /** Innermost enclosing call, or null at statement level. */
  callee: string | null;
  /** The literal run the match sits in, or null if it is not in one. */
  literal: string | null;
}

/**
 * Is this path being BUILT, or merely NAMED? (#415)
 *
 * The one place that decides, so the mutation harness has one site to
 * collapse (`.claude/rules/checks-must-be-able-to-fail.md`). Collapsing it
 * either way moves a banked number and the both-ways ratchet refuses, which
 * is the property `test/config-access-mentions.test.ts` SC-1553 pins down.
 *
 * ## How the two views are read
 *
 * There is NO second lexer here. `stripJsComments` already scans code,
 * strings, templates (with `${}` to any depth) and regex literals, offset
 * preserving, and `blankLiterals` gives a view in which every literal's
 * CONTENTS are spaces and its delimiters are not. Over that view a naive
 * paren counter is exact — no quote, paren or brace inside a string or a
 * regex can reach it — and the literal a match sits in is simply the maximal
 * run of blanked offsets around it. A second scanner answering the same
 * question is a second scanner to drift.
 *
 * ## The decision, and which way each branch is allowed to be wrong
 *
 * 1. an fs, shell or `node:path` call
 *    around it                                → USE, whatever the text says
 * 2. otherwise, prose around the path         → MENTION
 * 3. otherwise, a path-shaped literal into a
 *    message list or the console              → MENTION
 * 4. otherwise                                → USE
 *
 * Rule 4 is the fail-closed default and it is the reason an unrecognised
 * helper, a bare `const p = "…"` or a path built by concatenation still
 * counts: a path-shaped literal is a path until something shows otherwise.
 *
 * STATED LIMIT, in the tradition of ADR-001's: a literal containing
 * whitespace, passed to a call this cannot recognise, reads as prose. Both
 * halves have to be true at once, which is why the remaining blind spot is a
 * sentence that is also a path.
 */
export function classifyConfigSites(source: string): ConfigSite[] {
  const code = stripJsComments(source);
  const bare = stripJsComments(source, { blankLiterals: true });

  const sites: ConfigSite[] = [];
  const pattern = configAccessPattern();
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(code)) !== null) {
    const at = match.index;

    let depthCallee: string | null = null;
    const stack: string[] = [];
    for (let i = 0; i < at; i++) {
      const c = bare[i];
      if (c === "(") stack.push(calleeBefore(bare, i));
      else if (c === ")") stack.pop();
    }
    depthCallee = stack.length > 0 ? stack[stack.length - 1]! : null;

    let literal: string | null = null;
    if (bare[at] === " " && code[at] !== " ") {
      let lo = at;
      let hi = at;
      while (lo > 0 && bare[lo - 1] === " ") lo--;
      while (hi + 1 < bare.length && bare[hi + 1] === " ") hi++;
      literal = code.slice(lo, hi + 1);
    }

    const kind: ConfigSiteKind = isPathCall(depthCallee)
      ? "use"
      : literal !== null && /\s/.test(literal)
        ? "mention"
        : isTextCall(depthCallee)
          ? "mention"
          : "use";

    sites.push({ index: at, kind, callee: depthCallee, literal });
  }
  return sites;
}

/**
 * `workflows/` is CONFIG-2's, and it is the ONLY directory CONFIG-1 declines
 * from the set of places this project believes TypeScript lives (#492).
 *
 * `readConfigAccessRatchet` scopes the two ratchets separately precisely so
 * the checks do not demand the removal of each other's entries, so CONFIG-1
 * walking `workflows/` would make each one's green require the other's red.
 */
export const CONFIG_1_DECLINES = new Set(["workflows"]);

/**
 * Directories CHECK-1 walks. Tests and `test/` are excluded by ADR-002 D4.
 *
 * DERIVED from `TS_SOURCE_DIRS` rather than written out again, because the
 * two lists silently diverged and that is #492. The hand-written version was
 * `["lib", "gates", "scripts", "hooks", "generators"]` while
 * `TS_SOURCE_DIRS` was `["src", "lib", "scripts", "gates", "hooks",
 * "workflows"]`. **`src/` was in the second and not the first**, so a
 * consumer on the single most common layout outside this repo got a CONFIG-1
 * that walked zero files over a project that might be full of direct config
 * reads. Measured on one real consumer: PASS, having scanned 36 of 426
 * TypeScript files, 390 of them in `src/` (#492).
 *
 * Deriving it means a directory added to one list cannot fail to reach the
 * other without someone writing it into `CONFIG_1_DECLINES` and saying why.
 * `test/config-access-conformity.test.ts` asserts that relationship, because
 * a derivation nothing checks is a convention.
 *
 * **This is not the whole of #492, and on its own it would be the wrong
 * fix.** A hardcoded list being wrong is the defect; `src/` was only the
 * instance. The coverage shortfall reported further down is what survives
 * the next directory nobody thought of, and its fixture deliberately uses a
 * name no list will ever contain.
 */
export const CONFIG_SCAN_DIRS = [
  ...new Set([...TS_SOURCE_DIRS, "generators"]),
].filter(d => !CONFIG_1_DECLINES.has(d));

/**
 * Source CONFIG-1 does not walk and that is NOT a coverage shortfall,
 * because somebody else measures it or policy excludes it.
 *
 * Without this the shortfall warning is wrong on rungate's own tree, and on
 * every tree the scaffolder produces. Measured through the real validator
 * before it existed: **19 files named, 1 of them a true gap.**
 *
 * | Named | Count | Why it is not a shortfall |
 * |---|---|---|
 * | `workflows/` | 6 | `CONFIG_1_DECLINES` holds it *because CONFIG-2 owns it*. `scanPromptConfigAccess` reads exactly those 6, and the ratchet banks 11 violations across three of them. The warning's sentence — "a direct config read there is invisible to it" — is not imprecise about these, it is false: they are enumerated and ratcheted |
 * | `test/` | 12 | excluded by ADR-002 D4, as `CONFIG_SCAN_DIRS`'s own docstring says. Nine of the twelve are planted fixture projects, which are not project source in any sense |
 * | `bin/` | 1 | **a real gap, and the one the warning should keep naming** |
 *
 * A warning that is wrong on the repo that ships it is how a project learns
 * to ignore warnings, and then the true one — `bin/rungate.ts` here, the
 * shape of #476's `bin/cli.ts` — is invisible too. The test asserting that
 * silence said so in its own comment before this was measured.
 *
 * Found by sec-492. It is #492's own rubric entry recurring inside #492's
 * fix: every shortfall fixture in the battery used a directory that was
 * genuinely unmeasured, so the precondition "no declined-but-measured
 * directory exists" held across every case, and the branch where it does
 * not hold was outside the battery's reach entirely.
 */
function measuredElsewhere(top: string): boolean {
  // TOP-LEVEL ONLY, deliberately. An earlier cut also excluded anything
  // under a `fixtures/` path at any depth, which was dead on this tree —
  // every fixture here is under `test/`, already covered by the clause
  // below — and opened a hole in a consumer's: `domain/fixtures/config.ts`
  // is real source in a directory nothing walks, and the broader rule
  // dropped it from the count silently. An exclusion that is not needed to
  // make the warning true is an exclusion that only subtracts coverage.
  return CONFIG_1_DECLINES.has(top) || top === "test" || top === "tests";
}

/** The one module allowed to read the config. ADR-002 D1. */
const CONFIG_LOADER = "lib/config-loader.ts";

function walkSources(dir: string, rel: string, out: Array<{ path: string; text: string }>) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    const abs = join(dir, e.name);
    const relPath = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) {
      // NOT a test-directory skip, and not `isTestSourceFile` below. The first draft of
      // the #500 fix widened both here to match the evidence walk, and that
      // silently REDUCED enforcement: `lib/tests/sneaky.ts`, `lib/spec/y.ts`,
      // `lib/__mocks__/x.ts`, `lib/sneaky.test.js` and `lib/sneaky.spec.ts`
      // each carried a real direct config read, were counted as violations
      // before, and became silent green after — no WARN, no UNMEASURED, no
      // record, because a non-empty scan never engages the waiver.
      //
      // The invariant the waiver needs is ONE-DIRECTIONAL: the evidence walk
      // must not claim source the scan would never read. The scan reading
      // MORE than the walk is harmless — a file the scan reads makes
      // `filesScanned > 0`, and the waiver is never reached. So the walk is
      // the side that narrows, and this stays where ADR-002 D4 left it.
      if (e.name === "test" || e.name === "node_modules") continue;
      walkSources(abs, relPath, out);
      continue;
    }
    // `SOURCE_EXTENSIONS`, not `/\.(ts|js)$/`. The evidence walk counts
    // `.tsx .jsx .mjs .cjs .mts .cts` as source and this scan could not read
    // any of them, so the invariant stated above — the walk must not claim
    // source the scan would never read — was violated for six extensions
    // (#506).
    //
    // Measured: a project whose only code is `lib/app.tsx` holding a live
    // direct config read scans ZERO files, and CONFIG-1 refuses with *"This
    // project DOES contain source — lib/app.tsx — none of it in the
    // directories this check reads"*. `lib/` is the first directory this
    // check reads. The sentence is false, the refusal is unclearable, and
    // the read goes uncaught — three failures from one missing extension.
    if (!SOURCE_EXTENSIONS.test(e.name) || /\.test\.ts$/.test(e.name)) continue;
    out.push({ path: relPath, text: readFileSync(abs, "utf-8") });
  }
}

/** What a scan saw: per-file counts, and how much it actually read. */
export interface ConfigAccessScan {
  /** Repo-relative path -> site count. Allowlisted files are excluded. */
  counts: Record<string, number>;
  /** Files walked. ZERO means the scan found nothing to look at. */
  filesScanned: number;
  /** Bytes read. Zero with a non-zero file count means empty sources. */
  bytesScanned: number;
  /**
   * Files read by the out-of-reach fallback rather than by walking
   * `CONFIG_SCAN_DIRS` (#506). Empty on every ordinary scan.
   *
   * Recorded rather than merged invisibly because `coverageShortfall` is
   * about to be asked how many source files went unread, and these are
   * precisely the ones that would otherwise be counted as unread a line
   * after being read.
   */
  fallbackFiles: string[];
  /**
   * Repo-relative path -> the lines of the sites `counts` counted (#4173),
   * in file order. Only `use` sites are here, never a `mention`, so the list
   * has as many entries as the count. Optional: a scan built by hand without
   * lines refuses exactly as before, with no list.
   */
  lines?: Record<string, ConfigSiteLine[]>;
}

/** One counted site: 1-based line in the original file, and that line's text. */
export interface ConfigSiteLine {
  line: number;
  text: string;
}

/** Longest line text a refusal quotes before cutting it (#4173). */
const CONFIG_LINE_TEXT_MAX = 100;

/**
 * The lines of the given offsets. `stripJsComments` preserves offsets and
 * newlines, so an offset found in the stripped text is the same offset in
 * the original, and the line is read from the original.
 */
function siteLines(source: string, offsets: number[]): ConfigSiteLine[] {
  const rows = source.split("\n");
  return offsets.map(at => {
    let line = 1;
    for (let i = source.indexOf("\n"); i !== -1 && i < at; i = source.indexOf("\n", i + 1)) line++;
    const text = (rows[line - 1] ?? "").trim();
    return {
      line,
      text: text.length > CONFIG_LINE_TEXT_MAX ? `${text.slice(0, CONFIG_LINE_TEXT_MAX)}…` : text,
    };
  });
}

/** The `use` sites of a TypeScript source: count and lines, from one classification. */
function useSites(source: string): ConfigSiteLine[] {
  return siteLines(
    source,
    classifyConfigSites(source).filter(site => site.kind === "use").map(site => site.index),
  );
}

/**
 * CHECK-1's reading: direct config access in TypeScript sources.
 *
 * A separate function from the refusal so there is ONE site for the mutation
 * harness to short-circuit (`.claude/rules/checks-must-be-able-to-fail.md`,
 * and ADR-002 D4's third mutation).
 */
export function scanConfigAccess(root: string): ConfigAccessScan {
  const files: Array<{ path: string; text: string }> = [];
  for (const d of CONFIG_SCAN_DIRS) walkSources(join(root, d), d, files);

  const counts: Record<string, number> = {};
  const lines: Record<string, ConfigSiteLine[]> = {};
  let bytesScanned = 0;
  for (const f of files) {
    bytesScanned += f.text.length;
    if (f.path === CONFIG_LOADER) continue;
    const sites = useSites(f.text);
    if (sites.length > 0) {
      counts[f.path] = sites.length;
      lines[f.path] = sites;
    }
  }
  return { counts, filesScanned: files.length, bytesScanned, fallbackFiles: [], lines };
}

/**
 * CONFIG-1's reading, with the files it could not reach added when — and
 * only when — it reached nothing at all (#506).
 *
 * ## The refusal this replaces could not be cleared
 *
 * A documentation site whose only code-extension file is `docs/assets/
 * search.js` got a CONFIG-1 FAIL with no action available but deleting the
 * asset. `docs/` is not in `CONFIG_SCAN_DIRS`, and that list is fixed in the
 * harness, so no change inside the project could make the check read it.
 *
 * ## Why not a `docs/` exclusion, an allowlist, or a lower severity
 *
 * A bundled `search.js` and a runnable `docs/examples/client.ts` are the
 * same bytes to any heuristic available here, so excluding the directory is
 * the narrowing #506's body warns is most likely to buy green with
 * blindness. An allowlist in the consumer's config makes the file's name
 * evidence that somebody considered it. And dropping the severity to
 * UNMEASURED was the first thing I built and the wrong thing: it leaves a
 * live `join(process.cwd(), ".claude", "rungate.json")` in `bin/cli.ts`
 * unreported, which is one of the five layouts #476's security review
 * specifically fixed.
 *
 * Reading the files has none of those costs. The walk has ALREADY located
 * them and already applied every exclusion it applies — tests, type
 * declarations, root tool configs, dot-directories, build output, symlinks
 * leaving the project — so this re-reads that decision rather than making a
 * new one. A clean `search.js` becomes a PASS that MEASURED something; a
 * `docs/examples/client.ts` with a real direct read becomes a FAIL that
 * names the file.
 *
 * ## Why it is not "widen `CONFIG_SCAN_DIRS`" (#492/#501's option 3)
 *
 * It engages only when `filesScanned === 0` — the state where the check's
 * output today is an unsatisfiable refusal and therefore worth nothing. No
 * project that passes today can start failing, no ratchet moves, and
 * `coverageShortfall`'s domain (`filesScanned > 0`) is untouched, so the
 * guard #492 measured yesterday keeps the meaning it was measured with.
 * This closes neither #492 nor #501.
 *
 * ## Fail-closed on an unreadable file
 *
 * If ANY of them cannot be read, the fallback does not engage at all and
 * the original refusal stands, naming the source. Reading three of four and
 * reporting a PASS would be a scan that shrank silently — the second shape
 * in `.claude/rules/checks-must-be-able-to-fail.md` — and the window is
 * real: these paths come from a walk that finished before this call.
 */
export function scanConfigAccessWithReach(
  root: string,
  evidence: SourceEvidence,
): ConfigAccessScan {
  const scan = scanConfigAccess(root);
  // Asked FIRST and separately. A fallback that merged into a non-empty
  // scan would change what every project is measured on, which is the
  // behavioural change this one is scoped not to be.
  if (scan.filesScanned > 0) return scan;
  if (evidence.unscannedFiles.length === 0) return scan;

  const read: Array<{ path: string; text: string }> = [];
  for (const rel of evidence.unscannedFiles) {
    try {
      read.push({ path: rel, text: readFileSync(join(root, rel), "utf-8") });
    } catch {
      // Fail closed — see the docstring. The caller's refusal is the
      // correct outcome for a project this check could not finish reading.
      return scan;
    }
  }

  const counts = { ...scan.counts };
  const lines = { ...scan.lines };
  let bytesScanned = scan.bytesScanned;
  for (const f of read) {
    bytesScanned += f.text.length;
    if (f.path === CONFIG_LOADER) continue;
    const sites = useSites(f.text);
    if (sites.length > 0) {
      counts[f.path] = sites.length;
      lines[f.path] = sites;
    }
  }
  return {
    counts,
    filesScanned: scan.filesScanned + read.length,
    bytesScanned,
    fallbackFiles: read.map(f => f.path),
    lines,
  };
}

/**
 * CHECK-2's reading: config access inside `workflows/*.js`, prompts included.
 *
 * Comments are stripped and literals are NOT, which is the whole point —
 * `ship.js` is mostly prompt text, and the eleven sites ADR-001's check could
 * not see all live inside template literals handed to agents.
 *
 * **It does NOT use `classifyConfigSites`, and must not** (#415). CHECK-1's
 * subject is a path being built in code, so a sentence naming the file is
 * noise. CHECK-2's subject is the sentence: "Read ${PROJECT_ROOT}/…" IS the
 * violation, and it is prose by construction. Pointing the classifier at this
 * scan would silently empty the check — every one of its sites would reclassify
 * as a mention. `test/config-access-mentions.test.ts` SC-1552 runs one sentence
 * through both scans and asserts they disagree, so the collapse cannot be made
 * quietly in the name of consistency.
 */
/**
 * Every module in `workflows/`, in any language this project writes them in.
 *
 * It was `.js` only, non-recursively, because rungate's own workflows are
 * flat `.js` — they cannot import (#69). A consumer keeping TypeScript
 * workflows got CONFIG-2 reading zero files over a directory full of code,
 * which the empty-scan refusal then reported as `the scan read NO files`,
 * unsatisfiable without converting the workflows to `.js` (#501).
 *
 * `.d.ts` is excluded for the same reason the CONFIG-1 walk excludes it:
 * declarations contain no calls.
 */
const WORKFLOW_MODULE = /\.(js|mjs|cjs|ts|mts|cts)$/;

function workflowModules(dir: string, rel: string, out: string[]): void {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    const childRel = rel ? `${rel}/${e.name}` : e.name;
    // RECURSIVE, and that is load-bearing rather than tidy. CONFIG-1
    // declines `workflows/` entirely on the grounds that CONFIG-2 owns it,
    // so a depth CONFIG-2 does not reach is a depth NEITHER check reads —
    // a blind spot the hand-off would create rather than one it inherits.
    if (e.isDirectory()) {
      if (e.name === "node_modules") continue;
      workflowModules(join(dir, e.name), childRel, out);
      continue;
    }
    if (!e.isFile()) continue;
    if (!WORKFLOW_MODULE.test(e.name) || e.name.endsWith(".d.ts")) continue;
    out.push(childRel);
  }
}

export function scanPromptConfigAccess(root: string): ConfigAccessScan {
  const dir = join(root, "workflows");
  const counts: Record<string, number> = {};
  const lines: Record<string, ConfigSiteLine[]> = {};
  let filesScanned = 0;
  let bytesScanned = 0;
  const entries: string[] = [];
  workflowModules(dir, "", entries);
  for (const f of entries.sort()) {
    let text: string;
    try {
      text = readFileSync(join(dir, f), "utf-8");
    } catch {
      continue;
    }
    filesScanned++;
    bytesScanned += text.length;
    const offsets = [...stripJsComments(text).matchAll(configAccessPattern())].map(m => m.index!);
    if (offsets.length > 0) {
      counts[`workflows/${f}`] = offsets.length;
      lines[`workflows/${f}`] = siteLines(text, offsets);
    }
  }
  return { counts, filesScanned, bytesScanned, fallbackFiles: [], lines };
}

/**
 * The banked violations, read from `.claude/config-access-ratchet.json`.
 *
 * Data rather than a constant, because `lib/conformity.ts` travels into every
 * scaffolded project and rungate's own numbers have no business there. A
 * consumer with no ratchet file gets `{}` — zero tolerance, which is the
 * right default for a tree that has never had the defect.
 *
 * NOT `.claude/rungate*`, deliberately: this is harness metadata about a
 * migration, not project config, and routing it through the loader would make
 * the check depend on the thing it is enforcing access to.
 */
export function readConfigAccessRatchet(
  root: string,
  scope: "sources" | "workflows" | "all" = "all",
): Record<string, number> {
  const p = join(root, ".claude", "config-access-ratchet.json");
  if (!existsSync(p)) return {};
  const raw = JSON.parse(readFileSync(p, "utf-8"));
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v !== "number") continue;
    // One file, two checks. Scoping matters because the both-ways ratchet
    // complains about a banked entry with no violations left, and CHECK-1
    // never scans `workflows/` — without this it would demand the removal of
    // every entry CHECK-2 owns, and vice versa.
    const isWorkflow = k.startsWith("workflows/");
    if (scope === "sources" && isWorkflow) continue;
    if (scope === "workflows" && !isWorkflow) continue;
    out[k] = v;
  }
  return out;
}

/**
 * Turn a scan into refusals. Empty allows. BOTH DIRECTIONS.
 *
 * Over its number refuses, and so does UNDER — an entry that has stopped
 * being a violation is an entry nobody will ever remove, and the list rots
 * into one more artefact that certifies nothing. A file absent from the
 * ratchet is allowed nothing, which is ADR-002 D4's requirement that the
 * ratchet "refuses on any new file entering the violation set even while the
 * count is above zero": the migration window is exactly when the next reader
 * is most likely to be written.
 *
 * An EMPTY SCAN REFUSES. A conformity check that silently scans zero files
 * reports zero violations and is indistinguishable from compliance, which is
 * this repo's defining defect and would be the most embarrassing possible
 * place to reproduce it (ADR-002 D4, mutation 5).
 */
/**
 * A violation and the file it is about, produced together (#517).
 *
 * `file` is `""` when the violation is not about one file — the two
 * empty-scan refusals below are about the SCAN. That is the same value
 * `runConfigAccessValidation` already records for its UNMEASURED finding,
 * so there is one spelling of "no file here" rather than two.
 *
 * It used to be recovered from the message by
 * `v.split(": ")[1]?.split(" ")[0] || ""`, which reads a path out of
 * `CONFIG-1: lib/scanner.ts has 3 direct reads` correctly and reads the
 * word **`the`** out of `CONFIG-1: the scan read NO files…`. A findings
 * report renders that under a column headed `file`: it looks like a path,
 * it is a stopword, and nothing downstream could tell it from a real one.
 *
 * The defect is not the parser. It is that the violation string is the
 * HUMAN rendering and `file` is the MACHINE one, and the second was being
 * recovered from the first — by the producer, which had the fact all
 * along and threw it away by formatting it into prose. The `|| ""`
 * fallback then made "this is not about a file" and "my parse failed"
 * the same value. Producing both together removes the second case
 * entirely rather than handling it.
 */
export interface ConfigAccessViolation {
  /**
   * The file in violation, or `""` when the violation is not about one.
   *
   * **`""` is not a one-meaning sentinel, and saying it was would be the
   * silent-default shape.** `scan.counts` keys can never be empty —
   * `walkSources` seeds every one from a scan directory and
   * `scanPromptConfigAccess` prefixes `workflows/`, so all of them contain
   * a `/`. `banked` keys CAN be: `readConfigAccessRatchet` validates only
   * that the VALUE is a number, so a ratchet carrying `{"": 2}` produces a
   * banked-but-absent violation whose `file` is `""` — a violation that IS
   * about a ratchet entry, indistinguishable here from one about the scan.
   *
   * Measured by sec-517, and not a regression: the parse this replaced
   * produced `""` there too. Recorded because the sentence it replaces
   * claimed a guarantee the code does not make.
   */
  file: string;
  message: string;
}

/**
 * The string rendering, derived from the records rather than beside them.
 *
 * A pure projection, so it cannot disagree with `file`. Keeping it means
 * the fifteen existing call sites that assert on message text do not have
 * to be rewritten to prove a path field, and there is still only one
 * binding that DECIDES what a violation is.
 */
export function configAccessViolations(
  scan: ConfigAccessScan,
  banked: Record<string, number>,
  label: string,
  requireNonEmpty = true,
  evidence?: SourceEvidence,
): string[] {
  return configAccessViolationRecords(scan, banked, label, requireNonEmpty, evidence)
    .map(v => v.message);
}

/**
 * Turn a scan into refusals, as RECORDS. The one binding that decides what
 * a config-access violation is.
 *
 * Empty allows. The ratchet refuses in BOTH directions: over its number
 * fails, under its number fails, and a file absent from the ratchet is
 * allowed nothing — so a new reader fails the suite even while the total is
 * above zero, and clearing a file means deleting its entry in the same
 * commit.
 *
 * **This is the mutation target, not `configAccessViolations`.** That one
 * is now a pure projection used only by tests; short-circuiting it to
 * `return []` still scores red, but not one of those reds is a production
 * path, so the score would be unchanged and the meaning would not.
 */
export function configAccessViolationRecords(
  scan: ConfigAccessScan,
  banked: Record<string, number>,
  label: string,
  requireNonEmpty = true,
  evidence?: SourceEvidence,
): ConfigAccessViolation[] {
  const out: ConfigAccessViolation[] = [];
  if (requireNonEmpty && scan.filesScanned === 0) {
    // Name the source that made this refusal happen. Without it the consumer
    // reads "the scan read NO files" on a project they believe has no code,
    // with nothing pointing at the file responsible — which is the difference
    // between a two-minute fix and an undiagnosable red. `SourceEvidence`
    // already collects up to three paths and its docstring has always
    // promised this; nothing read the field until now.
    const why = evidence?.found && evidence.examples.length > 0
      ? ` This project DOES contain source — ${evidence.examples.join(", ")}` +
        `${evidence.examples.length === 3 ? " (first 3)" : ""} — none of it in the ` +
        `directories this check reads, so the check is blind rather than satisfied.`
      : evidence && evidence.unreadable.length > 0
        ? ` The source walk could not read ${evidence.unreadable.join(", ")}, so ` +
          `"no code here" could not be established.`
        : "";
    // About the SCAN, not about a file. This is the violation whose
    // message begins "the scan read NO files" and whose derived path was
    // therefore the word `the`.
    return [
      {
        file: "",
        message:
          `${label}: the scan read NO files. A check that scans nothing reports ` +
          `zero violations and cannot be told from compliance — refusing rather ` +
          `than reporting clean (ADR-002 D4).${why}`,
      },
    ];
  }
  if (requireNonEmpty && scan.filesScanned > 0 && scan.bytesScanned === 0) {
    // About the scan too — `${scan.filesScanned}` is a COUNT, and the old
    // parse reported it as a path.
    return [
      { file: "", message: `${label}: ${scan.filesScanned} files were walked and none had any content.` },
    ];
  }

  for (const [file, n] of Object.entries(scan.counts).sort()) {
    const allowed = banked[file] ?? 0;
    if (n > allowed) {
      const counted = scan.lines?.[file] ?? [];
      const listed = counted.length > 0
        ? ` Counted: ${counted.map(l => `${file}:${l.line}  ${l.text}`).join(" | ")}.`
        : "";
      out.push({
        file,
        message:
          `${label}: ${file} has ${n} direct config access site(s), ${allowed} allowed. ` +
          `Only ${CONFIG_LOADER} may read the config (ADR-002 D1). Use ` +
          `loadRungateConfig / tryLoadRungateConfig / resolveConfig.${listed}` +
          (file.startsWith("workflows/")
            ? ` A workflow cannot import (#69): have the prompt read the file ` +
              `scripts/resolve-config.ts writes into the run's work directory.`
            : ` To only NAME the config file, without reading it (a label, or a diff path ` +
              `to compare), import RUNGATE_CONFIG_RELATIVE_PATH or ` +
              `RUNGATE_CONFIG_IGNORE_PATHS from ${CONFIG_LOADER}.`),
      });
    } else if (n < allowed) {
      out.push({
        file,
        message:
          `${label}: ${file} is banked at ${allowed} but only ${n} remain — lower the ` +
          `number in .claude/config-access-ratchet.json in the same commit that earned it.`,
      });
    }
  }
  for (const [file, allowed] of Object.entries(banked).sort()) {
    if (allowed > 0 && !(file in scan.counts)) {
      out.push({
        file,
        message:
          `${label}: ${file} is banked at ${allowed} but has no violations left — ` +
          `remove its entry from .claude/config-access-ratchet.json.`,
      });
    }
  }
  return out;
}

/**
 * Why an empty scan is UNMEASURED rather than a refusal — or `null` when it is
 * a refusal after all (#476).
 *
 * `configAccessViolations`'s empty-scan refusal is correct and stays. What it
 * cannot do on its own is tell two situations apart, because both reach it as
 * `filesScanned === 0`:
 *
 * | Situation | Verdict |
 * |---|---|
 * | a code project whose file walk broke | **refuse** — this is what the refusal is for |
 * | a content project that has no sources of that kind | UNMEASURED, and say so |
 *
 * `--profile=minimal` (#449) exists so a project can take rungate's structure
 * without the ship harness, and the first consumer to use it — a Claude Code
 * plugin shipping a skill, a spec and two reference files, with deliberately
 * no executable surface — got a conformity suite with one permanently-red
 * check it could only satisfy by adding TypeScript it does not want.
 *
 * **Two questions, not one decider asked twice.** `scan.filesScanned` answers
 * "did I read anything"; `sourcesPresent` answers "was there anything to
 * read", over a different directory list and a different traversal
 * (`lib/typescript-project.ts`, #87's one decider for that fact). A project
 * with TypeScript the walk failed to reach still refuses, which is case 3.
 *
 * It returns a REASON, never a bare boolean: `0`, `{}`, `null` and `SKIP` are
 * all indistinguishable from success and `UNMEASURED` is not
 * (`.claude/rules/config-access.md`). A check that skips has to be able to say
 * what it skipped over.
 *
 * The waiver this replaces was `requireNonEmpty = scan.filesScanned > 0`,
 * which required a non-empty scan only when the scan was already non-empty —
 * a blanket disable wearing a conditional's clothes, so CONFIG-2's empty-scan
 * refusal had never been reachable.
 */
/** Anything that can carry code. Deliberately WIDER than any scanner's filter. */
export const SOURCE_EXTENSIONS = /\.(ts|tsx|js|jsx|mjs|cjs|mts|cts)$/;

/** Directories that hold code nobody wrote, or output nobody edits. */
const SOURCE_SKIP_DIRS = new Set([
  "node_modules", ".git", "dist", "build", "coverage", ".next", ".output", "vendor",
]);

/**
 * Test directories and test files — excluded from BOTH readings, by ADR-002 D4.
 *
 * One declaration, consulted by `walkSources` (which produces the scan) and
 * by `projectSourceEvidence` (which decides whether an empty scan is
 * believable). **They have to agree.** The evidence walk asks "should the
 * scan have found something?", so a file the scan would never read is not an
 * answer to that question.
 *
 * The first draft of this fix had them disagree, and the cost was precise:
 * the scaffold writes `tests/scaffold-conformity.test.ts`, which on a
 * `--profile=minimal` content project is the ONLY code-extension file in the
 * tree. The evidence walk saw it, reported source present, and CONFIG-1
 * refused with "the scan read NO files" — on every scaffolded content
 * project, unsatisfiably, since the only ways out were adding config-reading
 * source the project does not want or deleting the suite. **The file that
 * made the evidence true was the generated suite running the check.** That is
 * #476's original complaint — a permanently-red check — arriving through the
 * fix for the fix, measured end-to-end by running the real CLI rather than
 * reasoned about.
 */
// There is deliberately no TEST_DIRECTORY exclusion. `isTestSourceFile`
// below is the only test-related skip, and sec-500 established that the
// directory form was never needed: the scaffold writes exactly one file
// into a test directory (`test/scaffold-conformity.test.ts`, the whole of
// sec-476's B1), and the filename predicate already matches it.
//
// The case the directory skip was defending — `tests/helpers/setup.ts`, a
// non-test file in a test directory — described a project that cannot
// exist in the state where it would matter. The waiver is only reached
// when a project has NO production source, and a project with test
// helpers has production source, so `filesScanned > 0` and the waiver is
// never consulted. Meanwhile the skip cost a real hole: a non-test file
// in `tests/` carrying a live `join(process.cwd(), ".claude", ...)` was
// waived.
export function isTestSourceFile(name: string): boolean {
  return /\.(test|spec)\.[cm]?[jt]sx?$/.test(name);
}

/**
 * Tool configuration at the project root is not the project's source.
 *
 * `prettier.config.js`, `vite.config.ts`, `jest.config.js`. A policy call,
 * and it is the one place this walk is deliberately narrower than "any file
 * with a code extension", so the reasoning is written down rather than
 * implied:
 *
 * The question is "should the scan have read something?" — and the cost of
 * the two wrong answers is wildly asymmetric. Answering yes wrongly gives
 * every content project with a prettier config a permanently red, literally
 * unsatisfiable CONFIG-1, which is the defect #476 was filed about. Answering
 * no wrongly waives a project whose only direct rungate-config read is inside
 * a build tool's config file, which is not a thing that happens — these files
 * configure the tool that loads them and nothing else reads them.
 *
 * Root level only. A `src/app.config.ts` is ordinary source and is counted.
 */
function isRootToolConfig(rel: string, name: string): boolean {
  return !rel.includes("/") && /\.config\.[cm]?[jt]s$/.test(name);
}

/**
 * Whether this project contains code at all, and whether the answer is
 * trustworthy (#476 follow-up).
 *
 * `found` is deliberately BROADER than what any individual check scans —
 * every code extension, every directory, the whole tree. That direction is
 * the whole point. The question it answers is "is this a project with code
 * in it", and a narrower answer turns a blind check into a clean one.
 *
 * `unreadable` exists because "there is no code" and "I could not look" are
 * different facts that a swallowed `readdirSync` makes identical. Before the
 * waiver existed, swallowing was harmless: a failed walk left `filesScanned`
 * at zero and the refusal fired. With a waiver reading the same silence, two
 * fail-opens point the same way and a chmod turns a FAIL into a green run.
 */
export interface SourceEvidence {
  /** The project contains at least one source file somewhere. */
  found: boolean;
  /** Up to three paths, so a refusal can name what went unscanned. */
  examples: string[];
  /** Directories the walk could not read. Non-empty means `found` is unreliable. */
  unreadable: string[];
  /**
   * Entries the walk DECLINED to look at, and why.
   *
   * The third state, and #500's own complaint turned on itself. With only
   * `found` and `unreadable`, a declined entry is indistinguishable from an
   * absent one, and the waiver went on to assert "no source files of any
   * kind were found anywhere in the tree" — a sentence the walk never
   * established and which is FALSE for every skip class below. "True
   * sentence, wrong inference" was this issue's headline; this was the
   * sentence becoming untrue.
   *
   * Recorded rather than fixed by widening, because most of the skips are
   * correct: a content project with a `.github/` release script really does
   * have no project source. What is not correct is saying nothing is there.
   */
  skipped: string[];
  /**
   * Every file the walk counted as project source, not just the first three
   * (#492).
   *
   * `examples` is capped at 3 because a refusal that names four hundred
   * files is not a message. A COUNT is a different thing and the check
   * needs both: "CONFIG-1 read 36 files" is uninterpretable on its own.
   *
   * It counts ONLY source outside `CONFIG_SCAN_DIRS`, and deliberately does
   * not try to be a denominator for `filesScanned`. The two walks do not
   * agree about what source is inside a scanned directory and are not
   * supposed to: `walkSources` reads `lib/x.test.ts`, `lib/types.d.ts` and
   * `lib/tests/sneaky.ts`, all of which this walk declines, because the
   * comment on `walkSources` explains that narrowing the SCAN to match the
   * walk silently reduced enforcement. So `sourceCount - filesScanned`
   * would be a subtraction across two definitions, and could go negative.
   * One number, one walk, no arithmetic between them.
   */
  unscannedSourceCount: number;
  /**
   * The PATHS behind that count — every source file the walk counted that
   * lives outside `CONFIG_SCAN_DIRS` (#506).
   *
   * `unscannedSourceCount` is now `unscannedFiles.length` rather than a
   * second tally incremented beside it. Two expressions answering one
   * question are one decider wearing two hats, and a mutation of either
   * leaves the other holding every case up — the fourth shape in
   * `.claude/rules/checks-must-be-able-to-fail.md`.
   *
   * It exists because naming these files was never the end of the job.
   * CONFIG-1 refused over `docs/assets/search.js` while the file sat right
   * there, already located by this walk and already filtered by every rule
   * the walk applies. Reading it is strictly more than refusing to.
   */
  unscannedFiles: string[];
  /**
   * Top-level directories holding source that `CONFIG_SCAN_DIRS` does not
   * walk — `"."` for a source file at the root (#492).
   *
   * This is the half of #492 that survives the fix. Adding `src/` to the
   * scan list closes the instance; this closes the CLASS, because the defect
   * is that a hardcoded list can be wrong and nothing notices. A consumer
   * who keeps their code in `domain/`, `packages/`, `app/` or `internal/`
   * gets told which directory went unread instead of a PASS that means
   * "clean in the five places I happened to look".
   */
  unscannedDirs: string[];
}

/**
 * Directories that can never hold the project's own source, so a decline is
 * not worth recording. `.git` and `node_modules` are the whole list, and
 * both were cluttering the waiver message with facts true of every repo.
 */
const NEVER_PROJECT_SOURCE = new Set([".git", "node_modules"]);

/**
 * Whether a DECLINED entry is a directory — for the label, and only for the
 * label (#518).
 *
 * The three decline-by-name branches below matched a name and then wrote
 * `${rel}/` with a directory-shaped label without asking. Measured before
 * the fix: 8 of this repo's 369 declines and **5 of a consumer's 13** named
 * a directory that does not exist, including four `.DS_Store/`. `.git` is
 * the one worth naming — in a worktree it is a gitfile, so that branch was
 * wrong in every worktree this project develops in.
 *
 * It is a `statSync` and not `e.isDirectory()` because `Dirent.isDirectory()`
 * is false for a symlink, and a symlinked `node_modules` is the ordinary
 * pnpm / npm-workspace shape — the cheap predicate gets the commonest real
 * instance backwards.
 *
 * **A failed stat answers "not a directory" rather than reaching the
 * verdict, and that is deliberate.** These entries are declined BY NAME and
 * were declined before this function existed; nothing here may change
 * WHETHER they are declined. If a throw pushed `unreadable`, a
 * `.hidden -> /locked/dir` would refuse CONFIG-1 for a whole project over an
 * entry the walk discards as tooling either way — the over-refusal the
 * dangling-symlink note further down already rules out for the same reason.
 * A link that resolves to nothing is not somewhere a reader can go looking,
 * which is the only thing the trailing slash claims.
 *
 * ## The dirent is authoritative for everything that is not a symlink (#543)
 *
 * `if (!e.isSymbolicLink()) return false` is a COST guard, not a correctness
 * one — `statSync` on a regular file answers the same thing the dirent
 * already did, so removing it changes no label on any real tree and was
 * **0 red of 92**. What it changes is syscalls. Before #518 an entry named
 * `.git`, `node_modules`, `dist`, `build`, `coverage`, `.next`, `.output`,
 * `vendor` or any dot-name cost zero; this function made it cost one, and
 * those are exactly the names people symlink onto network paths — a shared
 * `node_modules`, a pnpm store, `dist` on a build mount. `statSync` on a
 * stale NFS or autofs target blocks uninterruptibly and there is no timeout
 * to give it.
 *
 * A cost is not observable from a test, so the guard is pinned by the one
 * thing that is: a dirent that DISAGREES with the filesystem. Hand this
 * function "not a directory, not a symlink" together with a path that is a
 * directory, and today it answers `false`; without the guard the stat runs
 * and it answers `true`. That is the syscall, made visible.
 *
 * **Two residuals, stated rather than silently carried:**
 *
 *  - A declined SYMLINK still costs one `statSync`, and that is the stale-
 *    mount exposure. It is kept deliberately: dropping it writes a symlinked
 *    `node_modules` down as a file, which is the commonest real instance of
 *    the thing #518 fixed. `readlinkSync` would resolve the name without
 *    touching the target, but a monorepo's `node_modules -> ../../node_modules`
 *    is outside the project and still a directory, so the cheap answer is
 *    wrong for the case that motivates the stat.
 *  - That stat crosses the project boundary without consulting
 *    `insideProject`. The walk does not follow the link — all three branches
 *    `continue` — so containment holds, verified over a 64-shape matrix; the
 *    residual is that the waiver message asserts one bit about a path
 *    outside the project, reachable only by someone who could already plant
 *    a symlink inside it.
 */
export function declinedIsDir(e: Dirent, abs: string): boolean {
  if (e.isDirectory()) return true;
  // Not a correctness branch — see the note above. A dirent that says
  // "regular file" is the answer; going to the filesystem to ask again is a
  // syscall on a path that may be a stale mount.
  if (!e.isSymbolicLink()) return false;
  try {
    return statSync(abs).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Scripts the config scan cannot read but a project can absolutely be built
 * from. A `lib/loader.py` or a `hooks/run.sh` doing a direct config read is
 * invisible to `SOURCE_EXTENSIONS` and therefore to CONFIG-1 — which is a
 * defensible limit for a TypeScript check, and an indefensible silence.
 */
const SCRIPT_LIKE = /\.(py|rb|sh|bash|zsh|fish|pl|php|lua|r|go|rs|java|kt|swift|ex|exs)$/i;

export function projectSourceEvidence(root: string): SourceEvidence {
  const examples: string[] = [];
  // #492: the COUNT and the WHERE, alongside the capped sample. #506 made
  // the count a projection of the paths — one list, so a file cannot be
  // counted as unread and then left out of the list of what to read.
  const unscannedFiles: string[] = [];
  const unscannedDirs = new Set<string>();
  const unreadable: string[] = [];
  const skipped: string[] = [];
  // Symlinked source directories ARE followed — `packages/core` behind
  // `lib/impl` is an ordinary monorepo shape, and a predicate that cannot see
  // it waives a project full of code. `realpathSync` keys the visited set so
  // a cycle terminates instead of hanging.
  const seen = new Set<string>();
  const stack: Array<[string, string]> = [[root, ""]];
  // The walk may not leave the project. A symlink to `$HOME` or `/` would
  // otherwise make `found` true because of code that is not in this project,
  // and walk the whole of it to decide that.
  let rootReal: string;
  try {
    rootReal = realpathSync(root);
  } catch {
    return {
      found: false, examples: [], unreadable: ["."], skipped: [],
      unscannedSourceCount: 0, unscannedFiles: [], unscannedDirs: [],
    };
  }
  const insideProject = (p: string) => p === rootReal || p.startsWith(rootReal + sep);

  while (stack.length > 0) {
    const [dir, rel] = stack.pop()!;
    let real: string;
    try {
      real = realpathSync(dir);
    } catch {
      unreadable.push(rel || ".");
      continue;
    }
    if (!insideProject(real)) {
      if (rel) skipped.push(`${rel}/ (directory resolving outside the project)`);
      continue;
    }
    if (seen.has(real)) continue;
    seen.add(real);

    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      unreadable.push(rel || ".");
      continue;
    }
    for (const e of entries) {
      const childRelEarly = rel ? `${rel}/${e.name}` : e.name;
      // RECORDED, not dropped. An earlier cut skipped `.git` and
      // `node_modules` entirely on the grounds that they can never hold the
      // project's own source — true, and still the wrong move, because
      // "I declined 400 entries under node_modules/" is honest and short
      // while silence is neither (sec-485). They collapse to one counted
      // line in the message, which gets the brevity without the silence.
      // The trailing slash is a claim about the entry, so it is asked
      // rather than assumed (#518). `.git` in a worktree is a gitfile.
      const dirSlash = () => (declinedIsDir(e, join(dir, e.name)) ? "/" : "");
      if (NEVER_PROJECT_SOURCE.has(e.name)) {
        skipped.push(`${childRelEarly}${dirSlash()} (dependency or VCS metadata)`);
        continue;
      }
      // Recorded whether or not it holds anything, and that is deliberate.
      // An earlier cut ran a bounded recursive walk here and recorded the
      // decline only for directories that turned out to contain source,
      // on the grounds that an empty `dist/` is not a fact about this
      // project. sec-485 took it apart and was right: this field is a log
      // of DECISIONS, and the walk declined either way. Measured against
      // the implementation — one tree, one set of decisions, `dist/` empty
      // and then holding a build artifact — the predicate made the evidence
      // record differ between the two, so a reader auditing a waiver saw a
      // different list depending on whether CI had run. A tracked-but-empty
      // `dist/` on a clean checkout is the live shape of that, not a
      // contrived one.
      //
      // What it cost to keep: a recursive walk inside the directories this
      // function exists specifically not to walk, build-state-dependent
      // evidence, and a second predicate to keep correct forever. What it
      // bought, once the message collapses by class: one name inside a
      // capped sample and one off a count. `test/config-access-conformity
      // .test.ts`'s "function of the DECISIONS" case holds this line.
      if (SOURCE_SKIP_DIRS.has(e.name)) {
        skipped.push(`${childRelEarly}${dirSlash()} (build output or dependency)`);
        continue;
      }
      // Tooling lives in dot-directories — `.github/scripts/release.js`,
      // `.husky/`, `.claude/`. `containsTypeScript` skipped every entry
      // starting with "." and this walk replaced it, so dropping that was a
      // silent widening: a release script is not the project's source, and a
      // content project that has one is not a project CONFIG-1 can measure.
      if (e.name.startsWith(".")) {
        // The only one of the three that needed a second LABEL and not just
        // a conditional slash, because this label names the kind out loud.
        // A `.DS_Store` reported as `.DS_Store/ (dot-directory, tooling)`
        // sends an auditor looking for a directory that is not there, and
        // auditing the waiver is the entire reason this list exists.
        skipped.push(
          declinedIsDir(e, join(dir, e.name))
            ? `${childRelEarly}/ (dot-directory, tooling)`
            : `${childRelEarly} (dot-file, tooling)`,
        );
        continue;
      }
      const childRel = childRelEarly;
      const abs = join(dir, e.name);
      // `isDirectory()` is false for a symlink, so the stat is what makes a
      // symlinked directory visible at all.
      let isDir = e.isDirectory();
      if (!isDir && e.isSymbolicLink()) {
        try {
          isDir = statSync(abs).isDirectory();
        } catch (err) {
          // A DANGLING symlink is not unmeasured — it is empty. It resolves
          // to nothing, so it cannot be hiding source, and counting it would
          // mean one broken link anywhere in a content project refuses
          // CONFIG-1 for the rest of the project's life. `unreadable` exists
          // for the case where source might be behind something we could not
          // open; that is a permission error, not a link to a file that does
          // not exist.
          //
          // The distinction is the ERRNO, not `existsSync`. The first draft
          // asked `existsSync(abs)`, which returns false for BOTH — so
          // `vendored -> /locked/inner`, with `/locked` at mode 000 and a
          // real config read inside, gave found=false, unreadable=[] and a
          // clean UNMEASURED. The code was invisible AND the walk did not
          // record that it could not look, which is the exact failure the
          // `unreadable` guard exists to prevent, reintroduced inside the
          // guard itself.
          if ((err as NodeJS.ErrnoException).code !== "ENOENT") unreadable.push(childRel);
          continue;
        }
      }
      if (isDir) {
        stack.push([abs, childRel]);
      } else if (!SOURCE_EXTENSIONS.test(e.name) && SCRIPT_LIKE.test(e.name)) {
        // Code in a language this check cannot read. sec-500's point, and
        // the reason keying on "extension-less" would have been too narrow:
        // a project whose only config-reading code is `lib/loader.py` or
        // `bin/run.sh` got `skipped: []` and the fallback sentence "the walk
        // found no files of any kind that it counts as source" — which is
        // LITERALLY TRUE, and that is exactly what would have let it outlive
        // the fix. Anywhere in the tree, not just the scan dirs, because
        // `bin/` is not a scan dir and `bin/run.sh` was the example.
        skipped.push(`${childRel} (${e.name.slice(e.name.lastIndexOf("."))} — not a language this check reads)`);
      } else if (
        !SOURCE_EXTENSIONS.test(e.name)
        && !e.name.includes(".")
        && CONFIG_SCAN_DIRS.some(d => childRel === d || childRel.startsWith(`${d}/`))
      ) {
        // An extension-less executable INSIDE a directory this check scans.
        // sec-500's sharpest case, and not hypothetical: this repo ships two
        // of them (`scripts/git-hooks/pre-commit`, `scripts/git-hooks/pre-push`).
        // A node or shell script with no extension reading the config is
        // invisible to `SOURCE_EXTENSIONS`, so the project reads as having no
        // code while carrying a live direct read in a scanned directory.
        //
        // Recorded, not counted: deciding these are source would make every
        // git hook, `Makefile` and CI shim project source, which is a much
        // larger change than this issue. Naming it is what stops the next
        // reader having to rediscover it.
        skipped.push(`${childRel} (extension-less file in a scanned directory)`);
      } else if (SOURCE_EXTENSIONS.test(e.name) && e.name.endsWith(".d.ts")) {
        skipped.push(`${childRel} (type declarations)`);
      } else if (SOURCE_EXTENSIONS.test(e.name) && isTestSourceFile(e.name)) {
        skipped.push(`${childRel} (test file)`);
      } else if (SOURCE_EXTENSIONS.test(e.name) && isRootToolConfig(childRel, e.name)) {
        skipped.push(`${childRel} (root tool config)`);
      } else if (SOURCE_EXTENSIONS.test(e.name)) {
        // The three exclusions that used to be repeated here —
        // `!endsWith(".d.ts")`, `!isTestSourceFile`, `!isRootToolConfig` —
        // are GONE, and their absence is the point. The `else if` chain
        // above already consumes each of those files to record the decline,
        // so re-asking here could never change the outcome: mutating any of
        // the three was 0 red against a prediction of 3, and the three
        // branches above were holding all of it up.
        //
        // Three collapsed pairs, introduced by the commit that added the
        // recording and caught by the battery rather than by reading. The
        // rubric offers two fixes and this is the first one — delete a
        // decider, do not feed it — because the recording branch has to
        // exist anyway and a second copy of its question cannot ever
        // disagree with it.
        // A symlinked FILE is containment-checked too. The directory check
        // above cannot see this case, so `linked.ts -> /outside/x.ts` made
        // `found` true on the strength of code outside the project — which
        // contradicts the invariant the directory check exists to state.
        // Checked here rather than assumed, because "the walk cannot leave
        // the project" is either true of both kinds of entry or it is not a
        // property at all.
        if (e.isSymbolicLink()) {
          try {
            if (!insideProject(realpathSync(abs))) {
              // Recorded. "I chose not to look" was rendering identically to
              // "there was nothing there", which is the distinction
              // `unreadable` exists to preserve — and a pnpm/npm-workspace
              // monorepo with `lib/impl -> ../../packages/core` is an
              // ordinary shape, not an attack. The containment decision is
              // right; the silence was not.
              skipped.push(`${childRel} (symlink pointing outside the project)`);
              continue;
            }
          } catch {
            continue;
          }
        }
        // The top-level segment, because CONFIG_SCAN_DIRS is matched at
        // the top level. `.` is a source file sitting at the root, which
        // the scan does not walk either — `index.ts` is an ordinary shape
        // and leaving it out would be the same blind spot one level up.
        const top = childRel.includes("/") ? childRel.slice(0, childRel.indexOf("/")) : ".";
        // Source another CHECK measures is not evidence that this one is
        // blind (#501). `workflows/w.ts` set `found`, so a project whose
        // only code is a workflow was told CONFIG-1 "DOES contain source …
        // none of it in the directories this check reads" — true, and
        // unsatisfiable, because CONFIG-1 declines that directory precisely
        // so CONFIG-2 can own it. Two red checks, neither fixable without
        // rewriting the project in another language.
        //
        // `CONFIG_1_DECLINES` and NOT `measuredElsewhere`, and the gap
        // between the two is deliberate: `test/` is excluded by ADR-002 D4
        // with nobody measuring it, so a project whose only source is a test
        // directory must still refuse — that is #500's own case, and
        // collapsing the two predicates would waive it.
        //
        // Recorded rather than skipped silently, so the UNMEASURED sentence
        // names the hand-off instead of implying the tree is empty.
        if (CONFIG_1_DECLINES.has(top)) {
          skipped.push(`${childRel} (measured by CONFIG-2, which reads ${top}/)`);
          continue;
        }
        if (!CONFIG_SCAN_DIRS.includes(top) && !measuredElsewhere(top)) {
          unscannedDirs.add(top);
          unscannedFiles.push(childRel);
        }
        if (examples.length < 3) examples.push(childRel);
      }
    }
  }
  // Ranked, then alphabetical. `readdir` order is neither, so WHICH entries
  // survived the message's truncation differed per machine and per tree —
  // sec-500's point that a consumer and CI could be shown different lists,
  // which makes the message unciteable in a bug report. Ranking also puts
  // the classes that can plausibly hold first-party code above the ones
  // that cannot, so the truncation cuts the least useful entries first
  // rather than arbitrary ones.
  const rank = (entry: string) =>
    /\((?:symlink|directory resolving)/.test(entry) ? 0     // escaped the project
      : /\(extension-less|not a language this check reads/.test(entry) ? 1  // code, unparseable
      // `(?:\/|\s)` and not `\/`, because this fix removes the trailing
      // slash from a declined FILE and the slash was load-bearing here —
      // sec-518's F3. A file named `build` or `vendor` silently dropped
      // from rank 2 to rank 5, which is a second behavioural change riding
      // inside the first. Measured on one tree carrying both as files:
      // before `["build/", "vendor/", ".alpha/", "dist/"]`, after
      // `[".alpha/", "build", "dist/", "vendor"]`. Rank 2 is the right
      // answer for both spellings — the class is "generated from source",
      // and a build manifest is as generated as a build directory.
      : /^(?:build|vendor)(?:\/|\s)/.test(entry) ? 2          // generated-from-source
      : /\(dot-directory/.test(entry) ? 3                      // tooling, can hold scripts
      : /\(test (?:file|directory)/.test(entry) ? 4
      : 5;                   // dist, coverage, .d.ts, and dot-FILES (#518):
                             // `.github/` can hide a release script, which is
                             // why it ranks 3. `.gitignore` cannot hide
                             // anything, so the new class falls to the
                             // default on purpose and the truncation cuts it
                             // before anything that could hold code.
  skipped.sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
  return {
    found: examples.length > 0,
    examples,
    unreadable,
    skipped,
    // A projection of the list, not a tally kept beside it (#506).
    unscannedSourceCount: unscannedFiles.length,
    unscannedFiles,
    unscannedDirs: [...unscannedDirs].sort(),
  };
}

/**
 * Why an empty scan is UNMEASURED rather than a refusal — or `null` when it is
 * a refusal after all (#476).
 *
 * THREE conditions, not two, and the second and third were both missing from
 * the first version of this. A security review found five project layouts
 * carrying a real direct config read that flipped from FAIL to green:
 * `lib/loader.mjs`, `lib/loader.cjs`, `src/app.js`, `bin/cli.ts` and a
 * root-level `index.ts`. The waiver asked `isTypeScriptProject`, which
 * matches `.tsx?` under `TS_SOURCE_DIRS`, while the scan reads `.ts` AND
 * `.js` under a different list — so wherever the scan's reach exceeded the
 * predicate's, a blind check reported clean. `lib/loader.mjs` is the
 * sharpest: the file sits in the FIRST directory CONFIG-1 walks, and the
 * waiver told the consumer the project had no TypeScript. True sentence,
 * wrong inference.
 *
 * The replacement cannot have that defect by construction: `found` is
 * answered over every code extension in the whole tree, so it can never be
 * narrower than a scanner's filter. Widening a scanner later cannot open a
 * hole in it.
 */
/**
 * Collapse the decline list by class, with a count and a capped sample.
 *
 * The first cut printed the first eight entries and ", and N more". On
 * rungate itself the list is 320 entries of which 310 are test files, so
 * the cap showed ten test files and hid everything else — including the two
 * extension-less scripts in scanned directories, which are the entries most
 * likely to explain a waiver and the ones sec-500 filed the issue about.
 *
 * Collapsing rather than dropping is sec-485's correction to my first
 * remedy, and it is the better shape for the reason that applies to this
 * whole field: **every decline stays distinguishable from an absence**, and
 * the reader still gets a message they can read. Dropping entries to shorten
 * the list reintroduces exactly the silence `skipped` exists to remove.
 *
 * The class is the parenthetical each decline already carries, and ordering
 * follows the ranked array, so the classes that can plausibly hold
 * first-party code come first.
 */
function summariseDeclines(skipped: string[], sample = 3): string {
  const order: string[] = [];
  const byClass = new Map<string, string[]>();
  for (const entry of skipped) {
    const m = /^(.*) \(([^()]*)\)$/.exec(entry);
    const kind = m ? m[2] : "other";
    const path = m ? m[1] : entry;
    if (!byClass.has(kind)) {
      byClass.set(kind, []);
      order.push(kind);
    }
    byClass.get(kind)!.push(path);
  }
  return order
    .map(kind => {
      const paths = byClass.get(kind)!;
      const shown = paths.slice(0, sample).join(", ");
      // `kind: N (samples)` rather than `N kinds (samples)`. Pluralising
      // the class prose correctly means handling "test file" -> "test
      // files" but "dot-directory, tooling" -> "dot-directories, tooling"
      // and "type declarations" -> unchanged, and a regex that gets that
      // wrong prints "40 tests file" — which it did. Putting the count
      // after the label sidesteps the whole problem and reads better in a
      // list.
      return `${kind}: ${paths.length}` + (paths.length > sample ? ` (${shown}, …)` : ` (${shown})`);
    })
    .join("; ");
}

/**
 * What CONFIG-1 did not read, when it read something (#492).
 *
 * `null` when the scan covered every source file the walk found — the
 * normal case, which must stay silent or the message becomes one more line
 * nobody reads.
 *
 * ## Why this exists on top of adding `src/` to the scan list
 *
 * Adding `src/` fixes the INSTANCE. This fixes the class, and the class is
 * what #492 is actually about: a hardcoded list of directories can be
 * wrong, and until now nothing noticed. A consumer who keeps their code in
 * `domain/`, `packages/`, `app/` or `internal/` would have hit the
 * identical defect the week after `src/` was added, and the only signal
 * would have been a PASS.
 *
 * The regression fixture uses a directory named `domain` for exactly that
 * reason — a name no list will ever contain, so the case cannot be
 * satisfied by extending the list. That is the fifth failure shape (#519)
 * applied in advance: the wrong fix here is "add src and move on", and it
 * is the cheap one.
 *
 * ## Why it reports both numbers
 *
 * "CONFIG-1 read 36 files" is uninterpretable. 36 of 426 is the finding.
 * The directory names are what make it actionable — without them a consumer
 * knows the check is partial and has nowhere to go.
 */
export function coverageShortfall(scan: ConfigAccessScan, evidence: SourceEvidence): string | null {
  // Both guards are `=== 0`, and both are load-bearing at exactly that
  // point. ONE unread file is a shortfall and ONE scanned file is a scan,
  // and `test/config-access-conformity.test.ts` pins both boundaries —
  // because a threshold is the cheapest way to make this quiet.
  //
  // `unread < 20` is not hypothetical: before `measuredElsewhere` existed
  // this warning named 19 files on rungate's own tree, so 20 is precisely
  // the number someone reaches for to silence it. And `bytesScanned < 10`
  // in place of the file guard re-opens the one-byte hole recorded in
  // `.claude/rules/checks-must-be-able-to-fail.md`, one guard over from
  // where that entry already closed it. Both measured at 0 red before the
  // boundary cases were added (sec-492).
  if (scan.filesScanned === 0) return null; // the empty-scan refusal owns this case
  // Subtracted, not zeroed, and the difference is a statement: these are
  // the SAME files. `fallbackFiles` is sourced from `unscannedFiles`, which
  // is also what this count projects, so the subtraction is inside one walk
  // and cannot go negative (#506). Naming a file as unread one line after
  // reading it is the kind of false sentence #500 was filed about.
  //
  // It cannot silence the ordinary path: `fallbackFiles` is non-empty only
  // when the first scan read NOTHING, which the guard above already owns.
  const unread = evidence.unscannedSourceCount - scan.fallbackFiles.length;
  if (unread <= 0) return null;
  const where = evidence.unscannedDirs.map(d => (d === "." ? "the project root" : `${d}/`)).join(", ");
  return (
    `UNMEASURED: CONFIG-1 read ${scan.filesScanned} file(s), and ${unread} more source ` +
    `file(s) live in directories it does not walk — ${where} — so a direct config read ` +
    `there is invisible to it. A PASS here means "clean in ` +
    `${CONFIG_SCAN_DIRS.map(d => `${d}/`).join(", ")}", not "clean". ` +
    `Nothing is necessarily wrong with this project; the check is partial, and a partial ` +
    `check reporting a clean result is indistinguishable from a complete one (ADR-002 D4).`
  );
}

export function unmeasuredScanReason(
  scan: ConfigAccessScan,
  evidence: SourceEvidence,
  label: string,
  sourceKind: string,
): string | null {
  // Something was read, so the check measured. Asked first: a non-empty scan
  // is never waived no matter what else is true.
  if (scan.filesScanned > 0) return null;
  // The walk could not complete. "No code here" and "I could not look" are
  // the same silence, and only one of them is a reason to waive.
  if (evidence.unreadable.length > 0) return null;
  // There IS code and this check read none of it. That is a blind check, the
  // first row of the table above, and it must refuse.
  if (evidence.found) return null;
  // What the walk ACTUALLY established, which is narrower than "nothing is
  // there". It looked outside the scan dirs, found no source it counts, and
  // declined to look at these. Naming the declines is the whole fix: the
  // previous sentence asserted "no source files of any kind were found
  // anywhere in the tree", which is false for every skip class and is this
  // issue's own headline complaint — a true-sounding sentence the walk never
  // established — reintroduced in the waiver that #500 added.
  const declined =
    evidence.skipped.length > 0
      ? ` It declined ${evidence.skipped.length} entr${evidence.skipped.length === 1 ? "y" : "ies"}: ` +
        summariseDeclines(evidence.skipped) +
        `. So this is "no source this check counts", not "no files here".`
      : ` The walk found no files of any kind that it counts as source.`;
  return (
    `UNMEASURED: ${label} read no files because this project has no ${sourceKind}.` +
    `${declined} ` +
    `Nothing was checked, which is NOT the same as nothing being wrong — if this ` +
    `project grows ${sourceKind}, this check starts measuring again on the next run.`
  );
}

/**
 * SUCCESS-1 — the project states what it is for, falsifiably (#485).
 *
 * `CLAUDE.md` calls `SUCCESS.md` the measure and the scaffold never wrote
 * one, so `specs/HARNESS-STANDARD.md` carried SC-822..824 asserting
 * properties of a file that did not exist in any consumer.
 *
 * Absent is UNMEASURED and present-but-unfilled is a REFUSAL, and the
 * asymmetry is the point: a project that never opted in has not failed at
 * anything, while a project that ran the generator and stopped has a
 * document that every "does it exist" check waves through. The second is
 * the case this check is for.
 */
/**
 * SURFACE-1 — the consumer's instruction surface is within its budget
 * (#2599, ADR-024 decision 4, SC-2798).
 *
 * A REFUSAL, from the first release: #1069 measured a 95% warning firing on
 * every run while the headroom fell to 37 bytes, so a warning here would be
 * read by nobody. The budget is the consumer's own when its rungate config
 * sets one and the 35% rule accepts it (#2598), and `SURFACE_BUDGET_BYTES`
 * otherwise; a configured budget the rule refuses is a violation of its own.
 * The comparison is `overPeakBudget`, the one this repository's own
 * surface check makes.
 *
 * A tree the measurement cannot read is `unmeasured`, and the check refuses
 * that too: a scaffolded consumer always has rules, so no rules or an
 * unreadable rule means something is broken, never a surface of zero.
 */
export function instructionSurfaceViolations(root: string): { unmeasured: string | null; violations: string[] } {
  let reading: ReturnType<typeof measureConcurrentLoad>;
  let profiles: ProfileReading[];
  try {
    reading = measureConcurrentLoad(root);
    // #5288: each session kind the config names adds its agent file and brief.
    profiles = measureSessionProfiles(root, configuredSessionProfiles(root), reading);
  } catch (e) {
    if (!isSurfaceUnreadable(e)) throw e;
    return { unmeasured: `UNMEASURED: the instruction surface could not be read — ${e.message}`, violations: [] };
  }
  // The consumer's budget is held to 35% above what the heaviest session
  // really loads, so a profile that raises the peak raises what it may set.
  const heaviest = heaviestPeakBytes(reading.peakBytes, profiles);
  const budget = judgeConsumerBudget(configuredSurfaceBudget(root), heaviest);
  const held = { ...reading, budgetBytes: budget.budgetBytes };
  const violations: string[] = [];
  if (budget.refused !== null) violations.push(budget.refused);
  if (overPeakBudget(held)) violations.push(overPeakReport(held));
  for (const p of profiles) {
    const heldProfile = { ...p, budgetBytes: budget.budgetBytes };
    if (profileOverBudget(heldProfile)) {
      violations.push(
        `OVER BUDGET: ${profileReport(heldProfile)}. The session's agent file and brief load on top of the ` +
          `repository's surface; cut either, or move records out of the rules (#5288).`,
      );
    }
  }
  return { unmeasured: null, violations };
}

export function runInstructionSurfaceValidation(root: string) {
  describe("Instruction surface (ADR-024)", () => {
    test("SURFACE-1: the instruction surface is within its budget, and was read", () => {
      const verdict = instructionSurfaceViolations(root);
      const refusals = verdict.unmeasured !== null ? [verdict.unmeasured] : verdict.violations;
      for (const message of refusals) {
        addFinding({
          ruleId: "SURFACE-1",
          severity: "FAIL",
          file: ".claude/rules/",
          message,
          fixCommand: "Move worked records out of always-loaded rules into reference/ and route to them; narrow path-scoped globs",
        });
      }
      expect(refusals, refusals.join("\n\n")).toEqual([]);
    });
  });
}

export function runSuccessDocValidation(root: string) {
  describe("SUCCESS.md (#485)", () => {
    test("SUCCESS-1: the project states what it is for, and how each claim fails", () => {
      const verdict = successViolations(readSuccessDoc(root), readSuccessTemplate());
      if (verdict.unmeasured) {
        addFinding({
          ruleId: "SUCCESS-1",
          severity: "WARN",
          file: "SUCCESS.md",
          message: verdict.unmeasured,
        });
        return;
      }
      for (const v of verdict.violations) {
        addFinding({
          ruleId: "SUCCESS-1",
          severity: "FAIL",
          file: "SUCCESS.md",
          message: v,
          fixCommand: "Fill in SUCCESS.md — see bunx rungate create-success",
        });
      }
      expect(verdict.violations, verdict.violations.join("\n")).toEqual([]);
    });
  });
}

/**
 * CHECK-1 — direct config access in TypeScript sources (ADR-002 D4).
 *
 * FAILS; does not warn. `DEPTH-1` and `ABSENCE-1` only `console.warn`, and
 * warnings are how 89 sites accumulated with the policy written down.
 */
export function runConfigAccessValidation(root: string) {
  describe("Config access (ADR-002 D1)", () => {
    test("CONFIG-1: only the loader reads the rungate config", () => {
      const evidence = projectSourceEvidence(root);
      // #506: when the scan dirs hold nothing, read the source the walk
      // found anyway rather than refusing over a file nobody can move.
      const scan = scanConfigAccessWithReach(root, evidence);
      const unmeasured = unmeasuredScanReason(
        scan,
        evidence,
        "CONFIG-1",
        `TypeScript or JavaScript in ${CONFIG_SCAN_DIRS.map(d => `${d}/`).join(", ")}`,
      );
      if (unmeasured) {
        addFinding({
          ruleId: "CONFIG-1",
          severity: "WARN",
          file: "",
          message: unmeasured,
        });
        return;
      }
      // #492: the scan read SOME files, and that is where nothing was
      // looking. Every guard above — the waiver, the source walk, the
      // decline list — is reached only when `filesScanned === 0`, so ONE
      // clean file in a scanned directory makes the whole apparatus
      // unreachable. Measured on one consumer: PASS, having read 36 of 426
      // TypeScript files, because `scripts/` is non-empty and the 390 files
      // in `src/` were never walked.
      //
      // Recorded rather than failed. The consumer has done nothing wrong —
      // their layout is ordinary and it is this check that cannot see it —
      // and a FAIL they cannot act on is a FAIL they will switch off. But
      // `0`, `{}`, `null` and `SKIP` are indistinguishable from success and
      // so is a PASS over 8% of a tree, which is why it is not silence.
      const shortfall = coverageShortfall(scan, evidence);
      if (shortfall) {
        addFinding({ ruleId: "CONFIG-1", severity: "WARN", file: "", message: shortfall });
      }
      const violations = configAccessViolationRecords(
        scan,
        readConfigAccessRatchet(root, "sources"),
        "CONFIG-1",
        true,
        evidence,
      );
      for (const v of violations) {
        addFinding({
          ruleId: "CONFIG-1",
          severity: "FAIL",
          file: v.file,
          message: v.message,
          fixCommand: "Route the read through lib/config-loader.ts",
        });
      }
      const messages = violations.map(v => v.message);
      expect(messages, messages.join("\n")).toEqual([]);
    });
  });
}

// ── AIREVIEW-1: the generated ai-review job (#630) ──────────────────────
//
// `test/ai-review-scaffold.test.ts` proves the BUILDER produces a script that
// annotates UNMEASURED. This proves the FILE ON DISK does — which is a
// different claim, and the one a consumer's pipeline depends on. A generator
// that is correct and a workflow file that drifted from it look identical
// from the generator's side.

export { AI_REVIEW_JOB, AI_REVIEW_WORKFLOW_FILE } from "./scaffold/ai-review-step";

/** What `aiReviewAuthScript` could establish about a project's ai-review job. */
export interface AiReviewReading {
  /** The bash the generated auth-detect step runs, or null when none was read. */
  script: string | null;
  /**
   * Non-null when this project is not one the check can reach a verdict on —
   * it has no scaffolded CI at all. UNMEASURED, said out loud, because `0`,
   * `{}`, `null` and `SKIP` are indistinguishable from success.
   */
  unmeasured: string | null;
  /**
   * Non-null when the project IS scaffolded and the job is absent, renamed,
   * conditional, or unreadable.
   *
   * Absence is a FAILURE and not UNMEASURED on purpose. The cheapest repair
   * for a red AIREVIEW-1 is to delete `.github/workflows/ai-review.yml`, and a
   * check that goes green under its own cheapest wrong fix certifies the
   * regression it exists to block (.claude/rules/checks-must-be-able-to-fail.md,
   * the fifth shape).
   */
  failure: string | null;
  /**
   * What the same parse found about Workload Identity Federation (#631).
   *
   * Read HERE rather than by a second parse, because the question
   * `aiReviewUnmeasuredViolations` has to answer about a federated consumer
   * is "does the job that resolved `mode=vertex` also carry the step that
   * mints the credential" — two readings of one file, and two parses would be
   * two deciders with nothing comparing them.
   */
  federation: AiReviewFederation;
}

/** The federation evidence in a generated ai-review job. */
export interface AiReviewFederation {
  /** Whether the job may mint an OIDC token at all. */
  idTokenWrite: boolean;
  /** The `google-github-actions/auth` step, or null when the job has none. */
  authStep: Record<string, any> | null;
}

/** No evidence read. The direction this has to be wrong in: it refuses. */
const NO_FEDERATION: AiReviewFederation = { idTokenWrite: false, authStep: null };

/**
 * Read the auth-detect script out of a project's generated ai-review workflow.
 *
 * Parses rather than greps: the property is "GitHub will run this script in a
 * job that cannot report skipped", and only a parse can say that. A `# if:` in
 * a comment is not a condition and a condition reformatted across lines still
 * is one, so a text match is wrong in both directions.
 */
export function aiReviewAuthScript(root: string): AiReviewReading {
  const dir = join(root, ".github", "workflows");
  const path = join(dir, AI_REVIEW_WORKFLOW_FILE);
  const none = { script: null, unmeasured: null, failure: null, federation: NO_FEDERATION };

  if (!existsSync(path)) {
    if (!existsSync(join(dir, "ci.yml"))) {
      return {
        ...none,
        unmeasured: `UNMEASURED: this project has no .github/workflows/ci.yml, so it has ` +
          `no scaffolded CI and no ${AI_REVIEW_WORKFLOW_FILE} to execute. Run the scaffold ` +
          `to get one; until then nothing here says an AI review passed.`,
      };
    }
    return {
      ...none,
      failure: `.github/workflows/${AI_REVIEW_WORKFLOW_FILE} is absent while ci.yml is present, ` +
        `so this project took a scaffold that writes it and no longer has it. ` +
        `A deleted review job is not a passing review — re-run the scaffold.`,
    };
  }

  let doc: unknown;
  try {
    doc = Bun.YAML.parse(readFileSync(path, "utf-8"));
  } catch (e) {
    return { ...none, failure: `${AI_REVIEW_WORKFLOW_FILE} does not parse as YAML: ${(e as Error).message}` };
  }
  const jobs = (doc as any)?.jobs;
  if (!jobs || typeof jobs !== "object") {
    return { ...none, failure: `${AI_REVIEW_WORKFLOW_FILE} declares no jobs: mapping` };
  }
  const job = jobs[AI_REVIEW_JOB];
  if (!job || typeof job !== "object") {
    return {
      ...none,
      failure: `${AI_REVIEW_WORKFLOW_FILE} has no job named ${AI_REVIEW_JOB} ` +
        `(found: ${Object.keys(jobs).join(", ") || "none"})`,
    };
  }
  if ("if" in job) {
    return {
      ...none,
      failure: `the ${AI_REVIEW_JOB} job carries a job-level \`if:\` — a job skipped by a ` +
        `condition reports \`skipped\`, and a skipped required check can be treated as ` +
        `satisfied. Resolve the condition inside \`run:\` instead.`,
    };
  }
  const steps = Array.isArray(job.steps) ? job.steps : [];
  const conditional = steps.filter((s: any) => s && typeof s === "object" && "if" in s);
  if (conditional.length > 0) {
    return {
      ...none,
      failure: `${conditional.length} step(s) in the ${AI_REVIEW_JOB} job carry an \`if:\`, ` +
        `which reports \`skipped\` rather than a verdict`,
    };
  }
  const auth = steps.find((s: any) => s && s.id === AI_REVIEW_AUTH_STEP_ID);
  if (!auth || typeof auth.run !== "string") {
    return {
      ...none,
      failure: `${AI_REVIEW_WORKFLOW_FILE}'s ${AI_REVIEW_JOB} job has no \`run:\` step with ` +
        `id ${AI_REVIEW_AUTH_STEP_ID}, so nothing resolves a credential mode`,
    };
  }
  // The federation evidence, off the SAME parse (#631). `permissions:` is
  // legal at workflow level and at job level and the job's wins, so both are
  // read — a check that looked at only one would report a correctly granted
  // job as ungranted, or the reverse.
  const permissions = (job as any).permissions ?? (doc as any)?.permissions;
  const idTokenWrite =
    permissions === "write-all" ||
    (!!permissions && typeof permissions === "object" && (permissions as any)["id-token"] === "write");
  const authStep =
    steps.find((s: any) => s && typeof s === "object" && s.id === AI_REVIEW_VERTEX_AUTH_STEP_ID) ?? null;

  return {
    script: auth.run,
    unmeasured: null,
    failure: null,
    federation: { idTokenWrite, authStep },
  };
}

/** One execution of a generated script, under an environment built from scratch. */
function runAiReviewScript(script: string, env: Record<string, string>): { code: number; stdout: string } {
  const dir = mkdtempSync(join(tmpdir(), "rungate-ai-review-"));
  try {
    const sh = join(dir, "auth-detect.sh");
    writeFileSync(sh, script);
    const out = join(dir, "github_output");
    writeFileSync(out, "");
    // Built from scratch, NOT inherited. A developer or a runner with
    // ANTHROPIC_API_KEY exported would make the credential-free case resolve a
    // mode, and the whole check would go green for a reason unrelated to the
    // code — test/ai-review-scaffold.test.ts makes the same argument.
    const r = spawnSync("bash", [sh], {
      encoding: "utf-8",
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: dir, GITHUB_OUTPUT: out, ...env },
    });
    return { code: r.status ?? -1, stdout: `${r.stdout ?? ""}${r.stderr ?? ""}` };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Warning annotations naming UNMEASURED, which is the state AC-4 counts. */
function unmeasuredWarnings(stdout: string): string[] {
  return stdout.split("\n").filter(l => l.startsWith("::warning") && l.includes("UNMEASURED"));
}

/**
 * The claims that apply when the generated script resolves a credential with
 * no environment at all (#631).
 *
 * The credential-free claim is unreachable for this consumer, so this is the
 * claim that replaces it rather than the absence of one. `mode=vertex` is a
 * statement that a review WILL run, and a job that makes it while carrying no
 * step that could mint the credential is a green check for a review that
 * cannot authenticate — AIREVIEW-1's own subject, reached through the new
 * mode. **It is also the cheapest wrong fix: accept any resolved mode and
 * return early.** These are the assertions that repair would skip.
 */
function aiReviewGeneratedCredentialViolations(
  mode: string,
  bare: { code: number; stdout: string },
  federation: AiReviewFederation,
): string[] {
  const out: string[] = [];

  if (!(AI_REVIEW_MODES as readonly string[]).includes(mode)) {
    out.push(
      `the ai-review step resolved \`${mode}\`, which is not one of the ${AI_REVIEW_MODES.length} ` +
        `modes it declares (${AI_REVIEW_MODES.join(", ")})`,
    );
  }

  const stillWarned = unmeasuredWarnings(bare.stdout);
  if (stillWarned.length !== 0) {
    out.push(
      `the ai-review step resolved \`${mode}\` from the generated file and still emitted ` +
        `${stillWarned.length} UNMEASURED annotation(s) — a configured review that reports ` +
        `itself unmeasured makes the word mean nothing\n${bare.stdout.trim()}`,
    );
  }
  if (bare.code !== 0) {
    out.push(`the ai-review step exited ${bare.code} with \`${mode}\` resolved from the generated file`);
  }

  if (mode !== AI_REVIEW_MODE_VERTEX) {
    // `oauth` and `api-key` come from secrets, and this run had none. A
    // script that resolved one anyway is reading a credential from somewhere
    // nobody declared.
    out.push(
      `the ai-review step resolved \`${mode}\` with an EMPTY environment. That mode is ` +
        `supposed to come from a repository secret, so a run with no secrets set must not ` +
        `reach it — something in the generated file is standing in for a credential`,
    );
    return out;
  }

  const step = federation.authStep;
  if (step === null) {
    out.push(
      `the ai-review step resolved \`${AI_REVIEW_MODE_VERTEX}\` and the ${AI_REVIEW_JOB} job has no ` +
        `\`${AI_REVIEW_VERTEX_AUTH_STEP_ID}\` step, so nothing in it mints the credential the mode ` +
        `claims. A review that cannot authenticate is UNMEASURED, and this one reports a mode`,
    );
    return out;
  }
  if (!federation.idTokenWrite) {
    out.push(
      `the ${AI_REVIEW_JOB} job federates to Vertex without \`id-token: write\`, so the runner ` +
        `cannot mint the OIDC token the exchange consumes and the job resolves a mode it will ` +
        `never hold`,
    );
  }
  const inputs = (step.with ?? {}) as Record<string, unknown>;
  if ("credentials_json" in inputs) {
    out.push(
      `the ${AI_REVIEW_VERTEX_AUTH_STEP_ID} step passes \`credentials_json\`, which writes a ` +
        `permanent service-account key into the workspace the review agent then reads (#677 ` +
        `AC-15). Federation exists so that key does not have to be anywhere`,
    );
  }
  for (const required of ["workload_identity_provider", "project_id"]) {
    if (!(required in inputs)) {
      out.push(
        `the ${AI_REVIEW_VERTEX_AUTH_STEP_ID} step declares no \`${required}\`, so the exchange ` +
          `has nothing to present and the resolved mode is a claim about a credential that ` +
          `cannot be obtained`,
      );
    }
  }

  return out;
}

/**
 * Execute a generated auth-detect script and report what it got wrong.
 *
 * Two runs, and the second one is what makes the first mean anything: a script
 * that annotated UNMEASURED unconditionally would satisfy the credential-free
 * case while telling a consumer nothing, so the word has to be absent when a
 * credential IS configured.
 */
export function aiReviewUnmeasuredViolations(
  script: string,
  federation: AiReviewFederation = NO_FEDERATION,
): string[] {
  const out: string[] = [];

  const bare = runAiReviewScript(script, {});

  // Which claim applies is a READING, not an assumption (#631). Every fixture
  // this check ever had took its credential from a secret, so emptying the
  // environment really did produce the credential-free state. A consumer who
  // declares `ci.vertex` gets `mode=vertex` written into the file, no
  // environment can move it, and demanding an UNMEASURED annotation of that
  // tree is demanding a state it cannot enter.
  const resolved = /^ai-review auth mode: (.*)$/m.exec(bare.stdout);
  if (!resolved) {
    out.push(
      `the ai-review step printed no \`ai-review auth mode:\` line, so which credential it ` +
        `resolved cannot be read at all. A mode nobody can read is UNMEASURED, and the ` +
        `credential-free claims below are being applied to it unverified`,
    );
  }
  const mode = resolved ? resolved[1].trim() : AI_REVIEW_MODE_NONE;

  if (mode !== AI_REVIEW_MODE_NONE) {
    return [...out, ...aiReviewGeneratedCredentialViolations(mode, bare, federation)];
  }

  const warnings = unmeasuredWarnings(bare.stdout);
  if (warnings.length !== 1) {
    out.push(
      `with no credential configured the ai-review step emitted ${warnings.length} UNMEASURED ` +
        `warning annotation(s), expected exactly 1 — a tree with no credential has not PASSED ` +
        `an AI review, it has not HAD one\n${bare.stdout.trim()}`,
    );
  }
  for (const { secret } of AI_REVIEW_AUTH_PRECEDENCE) {
    if (warnings.length === 1 && !warnings[0].includes(secret)) {
      out.push(`the UNMEASURED annotation does not name ${secret}, so nobody can act on it`);
    }
  }
  if (bare.code !== 0) {
    out.push(
      `the ai-review step exited ${bare.code} with no credential and no ` +
        `${AI_REVIEW_REQUIRE_VAR} set — the honest default for a tree that has never ` +
        `configured one is an annotation, not a red pipeline on the first scaffold`,
    );
  }

  const credentialed = runAiReviewScript(script, { [AI_REVIEW_AUTH_PRECEDENCE[0].secret]: "x" });
  const stillWarned = credentialed.stdout.split("\n").filter(l => l.includes("UNMEASURED"));
  if (stillWarned.length !== 0) {
    out.push(
      `with ${AI_REVIEW_AUTH_PRECEDENCE[0].secret} configured the step still emitted ` +
        `${stillWarned.length} UNMEASURED line(s) — an unconditional annotation makes the ` +
        `word mean nothing\n${credentialed.stdout.trim()}`,
    );
  }
  if (credentialed.code !== 0) {
    out.push(`the ai-review step exited ${credentialed.code} with a credential configured`);
  }

  return out;
}

/**
 * AIREVIEW-1 (#630) — a scaffolded project reports UNMEASURED rather than a
 * passing review when no credential is configured.
 *
 * FAILS; does not warn, for every state except "this project has no CI at
 * all". See `.claude/rules/config-access.md` — an absent credential is
 * UNMEASURED, and UNMEASURED is not a pass.
 */
export function runAiReviewValidation(root: string) {
  describe("AI review workflow (#630)", () => {
    test("AIREVIEW-1: no credential is UNMEASURED, and a credential is not", () => {
      const reading = aiReviewAuthScript(root);
      if (reading.unmeasured) {
        addFinding({
          ruleId: "AIREVIEW-1",
          severity: "WARN",
          file: `.github/workflows/${AI_REVIEW_WORKFLOW_FILE}`,
          message: reading.unmeasured,
        });
        return;
      }
      const violations = reading.failure
        ? [reading.failure]
        : aiReviewUnmeasuredViolations(reading.script!, reading.federation);
      for (const v of violations) {
        addFinding({
          ruleId: "AIREVIEW-1",
          severity: "FAIL",
          file: `.github/workflows/${AI_REVIEW_WORKFLOW_FILE}`,
          message: v,
          fixCommand: "bunx rungate scaffold .",
        });
      }
      expect(violations, violations.join("\n")).toEqual([]);
    });
  });
}

/**
 * PROTECT-1 (#909) — the repo's protection does not serialise every PR.
 *
 * `required_status_checks.strict = true` makes merging one PR invalidate all
 * the others. On a swarm that is the whole throughput limit, and it is
 * invisible: every PR is individually green and `BEHIND`. See
 * `lib/branch-protection.ts` for the measurement and for why the remedy
 * differs by `owner.type`.
 *
 * FAILS; does not warn, when the serialisation is established — the reason
 * this is in RunGate rather than a doc is that three consumers hit it
 * independently and nobody wrote it down, and a rule that is documented but
 * not enforced is the failure mode
 * `.claude/rules/checks-must-be-able-to-fail.md` is about.
 *
 * WARNS, and says UNMEASURED out loud, for everything it could not read. The
 * protection endpoint needs admin and the default Actions token has none, so
 * UNMEASURED is the ordinary outcome in a consumer's CI; it must still never
 * be mistaken for clean.
 *
 * `probe` and `subject` are seams and not conveniences. The probe is the same
 * binding production calls through, so a test replacing it exercises this
 * function rather than a parallel path, and nothing here reaches the network
 * when it is replaced.
 */
export function runBranchProtectionValidation(
  root: string,
  opts: { probe?: ProtectionProbe; subject?: (root: string) => string | null } = {},
) {
  const probe = opts.probe ?? githubProtectionProbe;
  const subject = opts.subject ?? protectionSubject;

  /**
   * ONE protection reading per run, shared by both checks (#1858 round 4).
   *
   * PROTECT-2 called `probe` a second time for the same slug. That is three
   * more admin-scoped GETs per run, and worse than the cost: **two readings
   * of one branch inside one run can disagree.** The protection endpoint
   * 403s as its ORDINARY outcome on a consumer's default token, and a
   * secondary rate limit trips on the second round-trip rather than the
   * first — so a run could report PROTECT-1 clean and PROTECT-2 UNMEASURED
   * about the identical branch, with nothing in the output saying which
   * reading to believe.
   *
   * That is the same defect #1852 closed one lane over, reintroduced here by
   * the check that was written to catch a different instance of it.
   */
  let protectionOnce: Promise<ProtectionFacts> | null = null;
  const factsFor = (slug: string): Promise<ProtectionFacts> => (protectionOnce ??= probe(slug));

  describe("Branch protection (#909)", () => {
    test("PROTECT-1: merging one PR does not invalidate every other open PR", async () => {
      const slug = subject(root);
      if (!slug) {
        addFinding({
          ruleId: "PROTECT-1",
          severity: "WARN",
          file: "",
          message:
            "UNMEASURED: this tree's origin remote names no owner/name, so there is no repo to " +
            "read protection for. Nothing was checked, which is not the same as nothing being wrong.",
        });
        return;
      }

      const facts = await factsFor(slug);
      // Read against the branch the FACTS are about. Defaulting to "main"
      // here would answer a question about a branch the repo may not protect.
      const pushCi = facts.branch
        ? readPushCi(root, facts.contexts, facts.branch)
        : unmeasuredPushCi("the default branch is unknown, so no trigger could be matched against it");
      const reading = readMergeSerialisation(facts, pushCi);

      if (reading.verdict === "UNMEASURED") {
        addFinding({ ruleId: "PROTECT-1", severity: "WARN", file: "", message: reading.reason });
        return;
      }
      if (reading.verdict === "PASS") return;

      // ADR-048, SC-2851: PROTECT-1 reads the GitHub API, so on a pull request it
      // fails only when the merge base's tree reads PASS with the same facts.
      // A FAIL at both is main's own, printed INHERITED and not failed here.
      const atBase = pushCi.unmeasured
        ? null
        : protectOneMergeBaseDecision(root, facts, process.env, undefined, shortContexts(pushCi));
      if (atBase?.kind === "inherited") {
        addFinding({ ruleId: "PROTECT-1", severity: "WARN", file: "", message: atBase.line });
        return;
      }

      const message = `${reading.reason}\n\nREMEDY: ${reading.remedy}${atBase ? `\n\n${atBase.note}` : ""}`;
      addFinding({
        ruleId: "PROTECT-1",
        severity: "FAIL",
        file: "",
        message,
        // Not a command that fixes it. This check reads and refuses; a
        // fixCommand that mutated protection would be the scaffold silently
        // rewriting a repo's security settings, which #909 puts out of scope.
        fixCommand: `gh api repos/${facts.slug}/branches/${facts.branch ?? "main"}/protection -q .required_status_checks`,
      });
      // Widened deliberately: control flow has already narrowed `verdict` to
      // "FAIL" here, so the comparison typechecks as a contradiction and the
      // assertion reads as dead. It is not dead — it is what turns the
      // recorded finding into a red suite — and the cast keeps the assertion
      // written against the value rather than against the narrowing.
      expect(reading.verdict as string, message).toBe("PASS");
    });

    /**
     * PROTECT-2 (#1650, CRC-C3) — a finding nobody answered blocks the merge.
     *
     * The same probe and the same facts object as PROTECT-1, one question
     * further on: `required_conversation_resolution`. It is the only
     * protection setting that can read a review thread, so it is the only one
     * that can tell *this finding was answered* from *nobody looked*.
     *
     * **It exists because the setting regressed in silence.** On this repo it
     * was applied 2026-10-23, read `true` 2026-10-25, and observably gating
     * three pull requests through 2026-10-27. On 2026-11-07 it read `false`
     * and #1857 merged with five unresolved threads. The field had no reader
     * anywhere in the tree, so the spec went on recording it as applied for
     * thirteen days. `lib/branch-protection.ts` carries the readings.
     *
     * FAILS, like PROTECT-1, and for the same reason: the thing that did not
     * work was writing it down.
     */
    test("PROTECT-2: a pull request cannot merge with a finding nobody answered", async () => {
      const slug = subject(root);
      if (!slug) {
        addFinding({
          ruleId: "PROTECT-2",
          severity: "WARN",
          file: "",
          message:
            "UNMEASURED: this tree's origin remote names no owner/name, so there is no repo to " +
            "read protection for. Nothing was checked, which is not the same as nothing being wrong.",
        });
        return;
      }

      // **No short-circuit here, and the battery is why.** The first draft of
      // this returned early when `readThreadProducer` found no producer, on
      // the reasoning that round 1 applied inside `readFindingDisposition`:
      // do not consult a fact that cannot change the answer. Mutating that
      // branch away reddened NOTHING — predicted 1, observed 0.
      //
      // It was dead, and `factsFor` is why: PROTECT-1 has already taken the
      // reading on every path that reaches here, so the memo returns it and
      // no request is saved. Keeping the branch would have shipped a line
      // whose removal no case can observe, which is the shape this session
      // spent four rounds finding elsewhere
      // (`.claude/rules/checks-must-be-able-to-fail.md`).
      const producer = readThreadProducer(root);
      const facts = await factsFor(slug);
      const disposition = readFindingDisposition(facts, producer);

      if (disposition.verdict === "UNMEASURED") {
        addFinding({ ruleId: "PROTECT-2", severity: "WARN", file: "", message: disposition.reason });
        return;
      }
      if (disposition.verdict === "PASS") return;

      addFinding({
        ruleId: "PROTECT-2",
        severity: "FAIL",
        file: "",
        message: `${disposition.reason}\n\nREMEDY: ${disposition.remedy}`,
        // Reads. Never writes — the same line PROTECT-1 holds. A fixCommand
        // that PUT a protection payload would be the harness silently
        // rewriting a repository's security settings, and the operator's next
        // read of their own config would be a reading of what a tool decided.
        fixCommand: `gh api repos/${facts.slug}/branches/${facts.branch ?? "main"}/protection -q .required_conversation_resolution`,
      });
      // Widened for the same reason as PROTECT-1: control flow has narrowed
      // `verdict` to "FAIL", so the comparison typechecks as a contradiction
      // and reads as dead. It is what turns the finding into a red suite.
      expect(disposition.verdict as string, `${disposition.reason}\n\nREMEDY: ${disposition.remedy}`).toBe("PASS");
    });

    /**
     * PROTECT-3 (CRC-C2, ADR-032 decision 3) — a security finding blocks the merge.
     *
     * The same probe and facts as PROTECT-1 and PROTECT-2. A tree that
     * generates `security-review.yml` runs CodeQL on every pull request, but
     * its `analyze` job passes whatever it finds: only the `CodeQL` check that
     * code scanning creates from the results can go red, so only requiring
     * that context holds an open security finding. FAILS, like its siblings.
     */
    test("PROTECT-3: a pull request cannot merge while a security finding is open", async () => {
      const slug = subject(root);
      if (!slug) {
        addFinding({
          ruleId: "PROTECT-3",
          severity: "WARN",
          file: "",
          message:
            "UNMEASURED: this tree's origin remote names no owner/name, so there is no repo to " +
            "read protection for. Nothing was checked, which is not the same as nothing being wrong.",
        });
        return;
      }

      const facts = await factsFor(slug);
      const gate = readSecurityGate(facts, readSecurityPass(root));

      if (gate.verdict === "UNMEASURED") {
        addFinding({ ruleId: "PROTECT-3", severity: "WARN", file: "", message: gate.reason });
        return;
      }
      if (gate.verdict === "PASS") {
        // No ci.codeql and no generated file: a PASS the operator must be told the limit of,
        // since a hand-written CodeQL workflow is outside this reading (#3563).
        const pass = readSecurityPass(root);
        if (!pass.present) addFinding({ ruleId: "PROTECT-3", severity: "WARN", file: "", message: `${gate.reason} See #3563.` });
        return;
      }

      addFinding({
        ruleId: "PROTECT-3",
        severity: "FAIL",
        file: "",
        message: `${gate.reason}\n\nREMEDY: ${gate.remedy}`,
        // Reads. Never writes — the line PROTECT-1 and PROTECT-2 hold.
        fixCommand: `gh api repos/${facts.slug}/branches/${facts.branch ?? "main"}/protection -q .required_status_checks.contexts`,
      });
      // Widened for the same reason as PROTECT-1: the narrowing makes the
      // comparison read as dead, and it is what turns the finding red.
      expect(gate.verdict as string, `${gate.reason}\n\nREMEDY: ${gate.remedy}`).toBe("PASS");
    });

    /**
     * PROTECT-4 (CRC-B8, ADR-045 decision 8) — a finding nobody replied to blocks the merge.
     *
     * The same probe and facts as PROTECT-3. A tree that generates
     * `ai-review-answered.yml` has a status that goes red on a thread with no
     * person's reply, and only requiring that context makes red mean blocked.
     * FAILS, like its siblings.
     */
    test("PROTECT-4: a pull request cannot merge with a finding thread nobody replied to", async () => {
      const slug = subject(root);
      if (!slug) {
        addFinding({
          ruleId: "PROTECT-4",
          severity: "WARN",
          file: "",
          message:
            "UNMEASURED: this tree's origin remote names no owner/name, so there is no repo to " +
            "read protection for. Nothing was checked, which is not the same as nothing being wrong.",
        });
        return;
      }

      const facts = await factsFor(slug);
      const gate = readAnsweredGate(facts, readAnsweredWorkflow(root));

      if (gate.verdict === "UNMEASURED") {
        addFinding({ ruleId: "PROTECT-4", severity: "WARN", file: "", message: gate.reason });
        return;
      }
      if (gate.verdict === "PASS") {
        return;
      }

      addFinding({
        ruleId: "PROTECT-4",
        severity: "FAIL",
        file: "",
        message: `${gate.reason}\n\nREMEDY: ${gate.remedy}`,
        // Reads. Never writes — the line PROTECT-1 to PROTECT-3 hold.
        fixCommand: `gh api repos/${facts.slug}/branches/${facts.branch ?? "main"}/protection -q .required_status_checks.contexts`,
      });
      expect(gate.verdict as string, `${gate.reason}\n\nREMEDY: ${gate.remedy}`).toBe("PASS");
    });
  });
}

/**
 * WORKFLOW-DRIFT-1 (#915) — a generated workflow still holds the bytes the
 * generator wrote.
 *
 * The consumer-facing end of #722's census, which has been able to tell a
 * hand-edited generated workflow from an untouched one since the day it
 * shipped and which nothing a consumer runs has ever asked. `lib/conformity.ts`
 * exported fifteen `run*` functions and none of them was a workflow drift
 * check, so a hand-edit to a stamped `ci.yml`, `gates.yml` or `ai-review.yml`
 * was detectable and undetected.
 *
 * FAILS; does not warn, for a file whose every byte is the generator's —
 * `bunx rungate scaffold .` reverts that edit and nothing says so first.
 * WARNs, naming the reason, for the two states that are not a pass and not a
 * verdict either: a scan with nothing stamped to compare, and a file in which
 * `ci.workflowOverrides` has made part of the content the consumer's. See
 * `lib/scaffold/workflow-drift.ts` for why the second of those cannot be
 * resolved from a whole-body digest.
 *
 * NOT-OWNED workflows pass and are named. A consumer's own CI is theirs; a
 * check that refused it would be deleted within a day.
 */
export function runWorkflowDriftValidation(root: string) {
  describe("Generated workflow drift (#915)", () => {
    test("WORKFLOW-DRIFT-1: a generated workflow holds the bytes the generator wrote", () => {
      const overrides = workflowOverrides(tryLoadRungateConfig(root)?.ci);
      const reading = workflowDrift(root, overrides);

      // Every cause, named. "UNMEASURED" with no reason beside it is the
      // silence this check exists to replace.
      //
      // Reported, and then execution CONTINUES (#958). UNMEASURED and DRIFTED
      // are not alternatives: `workflowDrift` pushes `UNREADABLE_WORKFLOW` and
      // moves on per file, so one unreadable workflow raises the whole reading
      // while a DIFFERENT file in the same directory lands in `drifted`. This
      // used to `return` here, which threw that drift away and rendered "I
      // could not fully look" as "I looked and it was fine" — #921's shape,
      // and a green suite over drift the check had already found.
      //
      // Drift found is a failure whatever happened to the rest of the scan.
      // The partiality is reported ALONGSIDE it, naming what could not be
      // read, rather than instead of it. The two readings are independent and
      // are no longer sequenced.
      for (const reason of reading.unmeasuredReasons) {
        addFinding({ ruleId: "WORKFLOW-DRIFT-1", severity: "WARN", file: "", message: reason });
      }

      for (const f of reading.consumerOwned) {
        addFinding({
          ruleId: "WORKFLOW-DRIFT-1",
          severity: "WARN",
          file: `.github/workflows/${f.name}`,
          message: f.detail,
        });
      }
      for (const name of reading.notOwned) {
        addFinding({
          ruleId: "WORKFLOW-DRIFT-1",
          severity: "WARN",
          file: `.github/workflows/${name}`,
          message:
            "NOT-OWNED — rungate did not write this workflow and does not manage it. " +
            "Reported, not touched: what happens to it is yours",
        });
      }

      const violations = reading.drifted.map(f => `${f.name}: ${f.detail}`);
      for (const f of reading.drifted) {
        addFinding({
          ruleId: "WORKFLOW-DRIFT-1",
          severity: "FAIL",
          file: `.github/workflows/${f.name}`,
          message: f.detail,
          fixCommand: "bunx rungate scaffold .",
        });
      }
      expect(violations, violations.join("\n")).toEqual([]);
    });
  });
}

/**
 * BOARD-KEYS-1 (#3842) — the generated `adr-accepted.yml` embeds the board keys
 * the scaffold would embed now.
 *
 * The workflow carries `board.engineSpec` and `board.milestonePrefix` as `SPEC:`
 * and `PREFIX:` from scaffold time, so a key changed in the config afterwards
 * does nothing until the next scaffold, and nothing said so (two instances on
 * a consumer repository, 2026-12-05). WORKFLOW-DRIFT-1 cannot see it: the file is
 * byte-for-byte what the generator wrote, for the OLD config.
 *
 * What it compares against is {@link expectedBoardKeys}, the board-keys repair
 * run as scaffold runs it, not a second reading of the config: a first attempt
 * that derived the expectation here treated unset keys, several active specs and
 * a configured spec that is not the active one differently from scaffold, four
 * review rounds running (#3815). Every refusal below is a difference that
 * `scaffold .` removes. One function turns the reading into violations, so the
 * mutation test can short-circuit it. An absent workflow, or one rungate did not
 * stamp, is not this check's business: scaffold will not change it.
 */
export function boardKeyDrift(root: string): string[] {
  const path = join(root, ".github", "workflows", "adr-accepted.yml");
  if (!existsSync(path)) return [];
  if (workflowCensus(root).notOwned.includes("adr-accepted.yml")) return [];
  const text = readFileSync(path, "utf-8");
  let expectedKeys: ReturnType<typeof expectedBoardKeys>;
  try {
    expectedKeys = expectedBoardKeys(root);
  } catch (err) {
    // A config that will not parse is named, never read as an agreement: the
    // expected embed is UNMEASURED, and scaffold refuses the same config.
    return [`UNMEASURED: what adr-accepted.yml should embed could not be read — ${(err as Error).message}`];
  }
  const violations: string[] = [];
  for (const [name, key, raw] of [
    ["SPEC", "engineSpec", expectedKeys.engineSpec],
    ["PREFIX", "milestonePrefix", expectedKeys.milestonePrefix],
  ] as const) {
    const line = new RegExp(`^\\s+${name}:[ \\t]*(.*?)[ \\t]*$`, "m").exec(text);
    if (line === null) {
      violations.push(`adr-accepted.yml has no ${name}: line, so it cannot say which board.${key} it was generated with`);
      continue;
    }
    let embedded: unknown = line[1];
    try {
      embedded = JSON.parse(line[1]);
    } catch {
      // Not a JSON string: compared as written, which will differ from any expected value.
    }
    // `boardInput` is the generator's own decider for a value it cannot embed.
    const expected = boardInput(key, raw).value ?? "";
    if (embedded !== expected) {
      violations.push(
        `adr-accepted.yml embeds ${name}: ${line[1]}, but scaffold would embed ${JSON.stringify(expected)} for board.${key} ` +
          `(from the config and the one spec declaring board scope active)`,
      );
    }
  }
  return violations;
}

export function runBoardKeysValidation(root: string) {
  describe("Generated workflow board keys (#3842)", () => {
    test("BOARD-KEYS-1: adr-accepted.yml embeds the board.engineSpec and board.milestonePrefix scaffold would embed", () => {
      const violations = boardKeyDrift(root);
      for (const v of violations) {
        addFinding({ ruleId: "BOARD-KEYS-1", severity: "FAIL", file: ".github/workflows/adr-accepted.yml", message: v, fixCommand: "bunx rungate scaffold ." });
      }
      expect(violations, `${violations.join("\n")}\nREMEDY: bunx rungate scaffold . regenerates the workflow from the config`).toEqual([]);
    });
  });
}

/**
 * CHECK-2 — config access inside workflow prompt text (ADR-002 D4).
 *
 * The check ADR-001 did not have, and the reason its single check would have
 * been insufficient: `ship.js:1637` reaches the config from inside a prompt.
 * Allowlist is empty — no workflow has any business reading it directly.
 */
export function runPromptConfigAccessValidation(root: string) {
  describe("Config access in workflows (ADR-002 D4)", () => {
    test("CONFIG-2: no workflow reaches the rungate config, prompts included", () => {
      const scan = scanPromptConfigAccess(root);
      // A project with no workflows/ directory is not in violation. A project
      // that HAS one and read nothing out of it still refuses — the previous
      // waiver here was `scan.filesScanned > 0`, which could never be false
      // at the point it was read (#476).
      const unmeasured = unmeasuredScanReason(
        scan,
        { found: existsSync(join(root, "workflows")), examples: [], unreadable: [], skipped: [], unscannedSourceCount: 0, unscannedFiles: [], unscannedDirs: [] },
        "CONFIG-2",
        "workflows/ directory",
      );
      if (unmeasured) {
        addFinding({
          ruleId: "CONFIG-2",
          severity: "WARN",
          file: "",
          message: unmeasured,
        });
        return;
      }
      const violations = configAccessViolationRecords(
        scan,
        readConfigAccessRatchet(root, "workflows"),
        "CONFIG-2",
      );
      for (const v of violations) {
        addFinding({
          ruleId: "CONFIG-2",
          severity: "FAIL",
          file: v.file,
          message: v.message,
          fixCommand: "Point the prompt at the resolved-config artefact instead",
        });
      }
      const messages = violations.map(v => v.message);
      expect(messages, messages.join("\n")).toEqual([]);
    });
  });
}

export function runAbsenceValidation(root: string) {
  describe("Absence validation", () => {
    test("ABSENCE-1: anti-criteria use absence verification", () => {
      const specsDir = join(root, "specs");
      if (!existsSync(specsDir)) return;
      for (const f of collectSpecFiles(specsDir)) { // #225 — subdirectories too
        const content = readFileSync(join(specsDir, f), "utf-8");
        const antiCriteria = content.match(/^- \[ \] SC-A\d+:.+$/gm) || [];
        for (const ac of antiCriteria) {
          if (!ac.match(/not|never|no |absence|must not/i)) {
            console.warn(`WARN: Anti-criterion may not verify absence: ${ac.substring(0, 80)}`);
          }
        }
      }
    });
  });
}

// ── Feature manifest (ADR-028, SC-2816, #2893) ───────────────

/**
 * Where a consumer keeps its feature manifest, from the repository root. A
 * repository with no file here has not adopted the feature map, and nothing
 * is asked of it. Decided by default (#2893): the issue named no path.
 */
export const FEATURE_MANIFEST_PATH = "feature-manifest.json";

/** What the adapter may take to run, in milliseconds: well inside the conformity budget. */
export const FEATURE_ADAPTER_TIMEOUT_MS = 30_000;

/** What no feature declares and no `shared` block holds. Routes are spelled `METHOD /path`. */
export interface UndeclaredReading {
  pages: string[];
  routes: string[];
  files: string[];
}

export type FeatureManifestReading =
  | { state: "none" }
  | { state: "refused"; refusals: string[]; unmeasured: string[] }
  | { state: "stale"; why: string; undeclared: UndeclaredReading; notes: string[] }
  | { state: "unmeasured"; unmeasured: string[]; undeclared: UndeclaredReading; notes: string[] }
  | { state: "current"; undeclared: UndeclaredReading; notes: string[] };

/** The same value with every object's keys in order, so two spellings of one manifest compare equal. */
function canonicalJson(value: unknown): string {
  const order = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(order)
      : v !== null && typeof v === "object"
        ? Object.fromEntries(Object.keys(v).sort().map(k => [k, order((v as Record<string, unknown>)[k])]))
        : v;
  return JSON.stringify(order(value));
}

/**
 * Run the manifest's own `generatedBy` command from the repository root and
 * compare what it prints with the manifest on disk. The command prints the
 * manifest on stdout (decided by default, #2893). A command that cannot run,
 * fails, or prints something that is not JSON leaves the manifest unproven
 * fresh, which is UNMEASURED and never current.
 */
function adapterReading(root: string, manifest: FeatureManifest, onDisk: string): { kind: "same" } | { kind: "stale"; why: string } | { kind: "unmeasured"; why: string } {
  const link = join(root, FEATURE_MANIFEST_PATH);
  // A manifest that is a link is restored where the adapter's write lands: at what it points to.
  const target = ((): string => { try { return realpathSync(link); } catch { return link; } })();
  const run = spawnSync("sh", ["-c", manifest.generatedBy], { cwd: root, encoding: "utf-8", timeout: FEATURE_ADAPTER_TIMEOUT_MS });
  const command = `'${manifest.generatedBy}'`;
  // The contract is that the adapter prints the manifest and writes nothing
  // (decided by default, #2893). One that changes or deletes the file anyway is
  // reported this run and the committed bytes are put back, so the next run
  // reads the same manifest against the same adapter and fails again. If they
  // cannot be put back the verdict says so, and is never left to read current.
  const putBack = (): string => {
    try {
      writeFileSync(target, onDisk);
      return "";
    } catch (e) {
      return `; it could not be put back (${(e as Error).message}), so restore it from git`;
    }
  };
  let after: string | null;
  try {
    after = readFileSync(link, "utf-8");
  } catch {
    after = null;
  }
  if (after === null) {
    const note = putBack();
    return { kind: "stale", why: `${FEATURE_MANIFEST_PATH} is stale: the adapter ${command} deleted it (an adapter prints the manifest and writes nothing)${note}` };
  }
  // A rewrite that changes only spelling (whitespace, key order) is not a change of content.
  let rewritten = after !== onDisk;
  if (rewritten) {
    try {
      rewritten = canonicalJson(JSON.parse(after.replace(/^\uFEFF/, ""))) !== canonicalJson(JSON.parse(onDisk.replace(/^\uFEFF/, "")));
    } catch { /* not JSON: the rewrite is a change */ }
  }
  if (after !== onDisk) {
    const note = putBack();
    // A spelling-only rewrite is not stale, but one that could not be put back is not shown current either.
    if (!rewritten && note) return { kind: "unmeasured", why: `the adapter ${command} rewrote ${FEATURE_MANIFEST_PATH}${note}, so the manifest was not shown to be current` };
    if (rewritten) return { kind: "stale", why: `${FEATURE_MANIFEST_PATH} is stale: the adapter ${command} rewrote it (an adapter prints the manifest and writes nothing). Run it, commit its output, and change it to print${note}` };
  }
  if (run.error) return { kind: "unmeasured", why: `the adapter ${command} could not run (${run.error.message}), so the manifest was not shown to be current` };
  if (run.status !== 0) {
    const tail = (run.stderr ?? "").trim().split("\n").slice(-1)[0] ?? "";
    return { kind: "unmeasured", why: `the adapter ${command} exited ${run.status ?? run.signal}${tail ? `: ${tail}` : ""}, so the manifest was not shown to be current` };
  }
  let printed: unknown;
  try {
    printed = JSON.parse(run.stdout.replace(/^\uFEFF/, ""));
  } catch {
    return { kind: "unmeasured", why: `the adapter ${command} did not print a JSON manifest on stdout, so the manifest was not shown to be current` };
  }
  if (canonicalJson(printed) === canonicalJson(JSON.parse(onDisk.replace(/^\uFEFF/, "")))) return { kind: "same" };
  return { kind: "stale", why: `${FEATURE_MANIFEST_PATH} is stale: the adapter ${command} now prints a different manifest. Run it and commit its output` };
}

/**
 * Hold the repository's feature manifest to its adapter and to the tree
 * (SC-2816): refuse one that names what the tree does not hold, refuse a
 * stale one, and list every page, route and source file that no feature
 * declares or marks shared. The listing is a report (ADR-028, decision 5).
 */
/** Components a feature can reach that no route is declared in: listed as undeclared files too. */
const COMPONENT_EXT: ReadonlySet<string> = new Set([".vue", ".svelte"]);

export function featureManifestReading(root: string): FeatureManifestReading {
  const path = join(root, FEATURE_MANIFEST_PATH);
  // lstat, not exists: a dangling symlink is a manifest that cannot be read, not an absent one.
  try {
    lstatSync(path);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { state: "none" };
    return { state: "refused", refusals: [`${FEATURE_MANIFEST_PATH} could not be examined: ${(e as Error).message}`], unmeasured: [] };
  }
  let text: string;
  try {
    text = readFileSync(path, "utf-8");
  } catch (e) {
    return { state: "refused", refusals: [`${FEATURE_MANIFEST_PATH} could not be read: ${(e as Error).message}`], unmeasured: [] };
  }

  const scan = scanRoutesAndPages(root);
  const notes: string[] = [];
  if (scan.unparsed.length) notes.push(`${scan.unparsed.length} file(s) could not be parsed for routes and pages: ${scan.unparsed.join(", ")}`);
  if (scan.pageRoutersUnread.length) notes.push(`${scan.pageRoutersUnread.length} page router(s) could not be read, so their pages are not listed`);
  // `app.all(...)` reads as `ALL /x`, a method the manifest schema has no spelling for, so it could never be declared.
  const isComputed = (p: string) => p === COMPUTED || p.includes(COMPUTED_SEGMENT);
  const declarable = (r: { method: string; path: string }) => r.method !== "ALL" && r.path.startsWith("/") && !isComputed(r.path);
  const routeName = (r: { method: string; path: string }) => `${r.method} ${r.path}`;
  // An all-methods route holds every method the manifest can name.
  const heldRoutes = scan.routes.flatMap(r => (r.method === "ALL" ? ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"].map(m => `${m} ${r.path}`) : [routeName(r)]));
  // A reading with gaps cannot show a name absent: a page its unread router
  // holds would be refused for a reason that is the scan's, so no reading of
  // that kind is supplied and the validator reports it UNMEASURED instead.
  const pagesComplete = scan.unparsed.length === 0 && scan.pageRoutersUnread.length === 0;
  const routesComplete = scan.unparsed.length === 0;
  const tree = treeReading(root, {
    pages: pagesComplete ? scan.pages.map(p => p.path) : undefined,
    routes: routesComplete ? heldRoutes : undefined,
  });

  const verdict = validateManifestText(text, tree);
  if (verdict.verdict === "refused") return { state: "refused", refusals: [...verdict.refusals], unmeasured: [...verdict.unmeasured, ...notes] };
  const manifest = verdict.manifest;

  const declaredFiles = new Set<string>(manifest.shared.files);
  for (const f of featureFiles(root, manifest.features)) {
    for (const file of f.files) declaredFiles.add(file.path);
    for (const u of f.unmeasured) notes.push(`${f.feature}: ${u.from}${u.specifier === null ? "" : ` imports '${u.specifier}'`}: ${u.why}`);
  }
  const declaredPages = new Set<string>([...manifest.shared.pages, ...manifest.features.flatMap(f => f.pages)]);
  const declaredRoutes = new Set<string>([...manifest.shared.routes, ...manifest.features.flatMap(f => f.routes)]);
  const skipped = scan.pages.filter(p => isComputed(p.path)).length + scan.routes.filter(r => !declarable(r)).length;
  if (skipped) notes.push(`${skipped} page or route(s) cannot be declared (a path not written literally, or an all-methods route), so they are not listed`);
  const unreadable: string[] = [];
  const undeclared: UndeclaredReading = {
    pages: [...new Set(scan.pages.map(p => p.path))].filter(p => !isComputed(p) && !declaredPages.has(p)).sort(),
    routes: [...new Set(scan.routes.filter(declarable).map(routeName))].filter(r => !declaredRoutes.has(r)).sort(),
    files: sourceFiles(root, root, [], { extraExt: COMPONENT_EXT, unreadable }).filter(f => !declaredFiles.has(f)).sort(),
  };

  if (unreadable.length) notes.push(`${unreadable.length} director(ies) could not be read, so their source files are not listed: ${unreadable.join(", ")}`);
  const adapter = adapterReading(root, manifest, text);
  if (adapter.kind === "stale") return { state: "stale", why: adapter.why, undeclared, notes };
  const unmeasured = [...(adapter.kind === "unmeasured" ? [adapter.why] : []), ...(verdict.verdict === "unmeasured" ? verdict.unmeasured : [])];
  if (unmeasured.length) return { state: "unmeasured", unmeasured, undeclared, notes };
  return { state: "current", undeclared, notes };
}

/**
 * FEATURE-MANIFEST-1 fails on a manifest that is refused, stale, or not shown
 * to be current; FEATURE-MANIFEST-2 reports what no feature declares. A
 * repository with no manifest has nothing to refuse.
 */
export function runFeatureManifestValidation(root: string) {
  describe("Feature manifest (ADR-028, SC-2816)", () => {
    const read = (): FeatureManifestReading => featureManifestReading(root);
    let cached: FeatureManifestReading | undefined;
    const reading = () => (cached ??= read());

    test("FEATURE-MANIFEST-1: the manifest is current and names only what the tree holds", () => {
      const r = reading();
      const problems =
        r.state === "refused" ? [...r.refusals, ...r.unmeasured]
        : r.state === "stale" ? [r.why]
        : r.state === "unmeasured" ? r.unmeasured
        : [];
      for (const message of problems) {
        addFinding({ ruleId: "FEATURE-MANIFEST-1", severity: "FAIL", file: FEATURE_MANIFEST_PATH, message });
      }
      expect(problems, problems.join("\n")).toEqual([]);
    });

    test("FEATURE-MANIFEST-2: every page, route and source file no feature declares is reported", () => {
      const r = reading();
      if (r.state === "none" || r.state === "refused") return;
      const lines = [
        ...r.undeclared.pages.map(p => `page ${p}`),
        ...r.undeclared.routes.map(p => `route ${p}`),
        ...r.undeclared.files.map(p => `file ${p}`),
      ];
      for (const n of r.notes) addFinding({ ruleId: "FEATURE-MANIFEST-2", severity: "WARN", file: FEATURE_MANIFEST_PATH, message: `UNMEASURED: ${n}` });
      for (const l of lines) {
        addFinding({
          ruleId: "FEATURE-MANIFEST-2",
          severity: "WARN",
          file: FEATURE_MANIFEST_PATH,
          message: `${l} is declared by no feature and is not marked shared`,
        });
      }
      if (lines.length) console.warn(`FEATURE-MANIFEST-2: ${lines.length} undeclared:\n  ${lines.join("\n  ")}`);
    });
  });
}
