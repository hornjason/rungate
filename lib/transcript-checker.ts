/**
 * Transcript compliance checker — cross-references extracted directives
 * against agent tool calls producing FOLLOWED or IGNORED verdict per directive.
 *
 * Also includes role-based evaluation criteria for DA compliance auditing.
 *
 * SC-402: Transcript checker: FOLLOWED/IGNORED per directive
 */

import { readFileSync, readdirSync, existsSync, type Dirent } from "fs";
import { basename, join } from "path";
import { harnessRootFor } from "./paths.js";
import { stripJsComments } from "./strip-js-comments.js";
import type { Directive } from "./directive-extractor.js";
import { commandWordSegments } from "./top-level-cd.js";
import { checkCanaries, type CanaryDefinition, type CanaryReport } from "./canary.js";
// COMP-2's limit is the guard's limit. One number, one owner.
//
// The POLICY constant, deliberately NOT the environment-aware resolver.
// Security review of d6cc5acf called the first version a self-grading bypass
// and was right: resolving through the environment would let a run that spent
// eight suites be graded against a threshold of eight. A grader measures
// against the policy, never against whatever the graded run's session happens
// to be configured for.
//
// The resolver is named here only in prose, never as a call — a comment that
// writes out the forbidden form is itself enough to defeat the check that
// forbids it, which is how the first attempt at this test went red.
import { DEFAULT_MAX_RUNS_PER_WORKER } from "./test-suite-lock.js";

type ComplianceVerdict = "FOLLOWED" | "IGNORED" | "VIOLATED" | "N/A";

export interface ComplianceResult {
  directive: Directive;
  status: ComplianceVerdict;
  evidence: string;
}

export interface ToolCall {
  name: string;
  input: Record<string, any>;
  order?: number;
}

// ── Role-based evaluation (from eval-criteria) ──────────

export interface TranscriptData {
  calls: ToolCall[];
  reads: string[];
  bashes: string[];
  edits: string[];
  writes: string[];
  duplicateReads: Record<string, number>;
  firstThreeReads: string[];
  promptContent: string;
}

export type Verdict = "FOLLOWED" | "IGNORED";

// ── COMP-4: spec-drift hashes (#287) ──────────────────────

export interface SpecHashGuards {
  /** Spec basenames that some guard file actually holds a hash for. */
  specs: string[];
  /** Repo-relative paths of the files holding those hashes. */
  guardFiles: string[];
}

/** Where a future generated hash manifest would live (DEC-011). */
const DRIFT_HASHES = "test/drift-hashes.json";

/**
 * Discover which specs actually have a drift hash guarding them.
 *
 * Read out of the tree rather than written down here. Two specs are guarded
 * today — `BOOTSTRAP-DATA-FLOW-SPEC.md` and `BOOTSTRAP-TEST-PLAN.md` — and a
 * list of them in this file is the hardcoding defect class #343/#344 were
 * about: it would be correct until someone added a third hash, and then wrong
 * silently.
 *
 * It was also half of #287. COMP-4 fired on any path containing `specs/`, so
 * editing `specs/HARNESS-STANDARD.md` — which is where SC records go, so
 * nearly every run edits it — was graded IGNORED at weight 10 for doing the
 * correct thing, clearable only by running a `shasum` whose output nothing
 * read.
 *
 * Prefers a generated manifest if one ever lands (DEC-011 in
 * specs/DOC-HYGIENE-ARCHITECTURE-SPEC.md plans to replace the hand-maintained
 * constants). Until then it scans the guard sources for a hash constant and
 * takes the spec filenames named alongside it.
 *
 * An unreadable tree yields an EMPTY set, which exempts rather than accuses.
 * That is the right direction for a grader: a check that cannot see the
 * guards must not report that an agent skipped one.
 */
export function discoverSpecHashGuards(root: string): SpecHashGuards {
  const manifest = join(root, DRIFT_HASHES);
  if (existsSync(manifest)) {
    try {
      const j = JSON.parse(readFileSync(manifest, "utf-8"));
      const specs = Object.keys(j?.specs ?? j ?? {}).filter(k => k.endsWith(".md"));
      if (specs.length > 0) return { specs: specs.sort(), guardFiles: [DRIFT_HASHES] };
    } catch {
      // A manifest that exists but cannot be parsed is not a manifest that is
      // absent — fall through to the scan rather than reporting no guards.
    }
  }

  const specs = new Set<string>();
  const guardFiles = new Set<string>();
  for (const rel of tsFilesUnder(root, "test")) {
    let src: string;
    try { src = stripJsComments(readFileSync(join(root, rel), "utf-8")); } catch { continue; }
    // Comments stripped first. The file documenting this discovery names the
    // constant and the specs in prose, and a detector reading raw source
    // reports its own docblock as a guard — which is precisely what happened
    // on the first run of test/comp4-spec-hash.test.ts.
    //
    // The constant as a DECLARATION. A test asserting something about
    // SPEC_HASH mentions the word too and is not itself a guard.
    if (!/\b(?:const|let|var)\s+SPEC_HASHE?S?\b/.test(src)) continue;
    // The spec must be named as a path under `specs/`, not merely mentioned.
    // A bare `.md` literal anywhere in the file picks up AGENTS.md and
    // CLAUDE.md from unrelated fixture setup — measured, not supposed.
    const named = [
      ...src.matchAll(/join\(\s*[^)]*spec[^)]*?,\s*["']([A-Za-z0-9][A-Za-z0-9._-]*\.md)["']/gi),
    ].map(m => m[1]);
    if (named.length === 0) continue;
    guardFiles.add(rel);
    for (const n of named) specs.add(n);
  }
  return { specs: [...specs].sort(), guardFiles: [...guardFiles].sort() };
}

/** Repo-relative `.ts` paths under `root/dir`, recursive, skipping fixtures. */
function tsFilesUnder(root: string, dir: string): string[] {
  const out: string[] = [];
  const walk = (rel: string) => {
    let entries: Dirent[];
    try { entries = readdirSync(join(root, rel), { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const child = `${rel}/${e.name}`;
      if (e.isDirectory()) {
        if (e.name === "node_modules" || e.name === "fixtures" || e.name === "test-fixtures") continue;
        walk(child);
      } else if (e.name.endsWith(".ts")) {
        out.push(child);
      }
    }
  };
  walk(dir);
  return out;
}

let guardCache: SpecHashGuards | null = null;
function cachedSpecHashGuards(): SpecHashGuards {
  if (!guardCache) guardCache = discoverSpecHashGuards(harnessRootFor(join(import.meta.dir, "..")));
  return guardCache;
}

/**
 * COMP-4's reading, as one exported violations-returning function — the single
 * mutatable binding this repo requires of a check.
 *
 * `test/compliance-tests.json` declares:
 *
 *     "transcript scan: Bash with 'shasum' AND Edit with 'SPEC_HASH' or 'bootstrap'"
 *
 * An AND across two data sources. The implementation was an OR within one:
 * `data.bashes.some(b => b.includes("shasum") || b.includes("SPEC_HASH"))`,
 * with `data.edits` never consulted after the filter that found the spec
 * edits. COMP-4 was therefore satisfied by running `shasum` on any file at
 * all, and the thing the rule exists to verify — that the constant was
 * actually updated — was the one thing never checked.
 *
 * Both signals are required because either alone is a guess: a shasum nobody
 * wrote down measures nothing, and a constant typed without running the
 * command that produces it is a number somebody invented.
 */
export function specHashViolations(data: TranscriptData, guards: SpecHashGuards): string[] {
  const touched = data.edits.concat(data.writes).filter(p => p.includes("specs/") && p.endsWith(".md"));
  const guarded = touched.filter(p => guards.specs.some(s => basename(p) === s));
  if (guarded.length === 0) return [];

  const ranShasum = data.bashes.some(b => /\bshasum\b/.test(b));
  const editedConstant = data.calls.some(c => {
    if (c.name !== "Edit" && c.name !== "Write") return false;
    const path = String(c.input?.file_path ?? "");
    if (guards.guardFiles.some(g => path.endsWith(g) || basename(path) === basename(g))) return true;
    // Content, for a guard file this process could not discover.
    const body = `${c.input?.new_string ?? ""}${c.input?.content ?? ""}`;
    return /\bSPEC_HASHE?S?\b/.test(body);
  });

  if (ranShasum && editedConstant) return [];
  const missing = [!ranShasum ? "no shasum was run" : null,
                   !editedConstant ? "no hash constant was edited" : null].filter(Boolean).join(" and ");
  return [`${guarded.map(p => basename(p)).join(", ")} modified but ${missing}`];
}

export interface CriterionResult {
  id: string;
  rule: string;
  verdict: Verdict;
  evidence: string;
  weight: number;
  source: string;
}

export interface EvalCriterion {
  id: string;
  rule: string;
  weight: number;
  source: string;
  check: (data: TranscriptData) => { verdict: Verdict; evidence: string };
}

export type Role = "da" | "marcus" | "quinn";

// ── Transcript parsing ───────────────────────────────────

export function parseToolCalls(transcriptContent: string): ToolCall[] {
  const calls: ToolCall[] = [];
  let order = 0;
  for (const line of transcriptContent.split("\n").filter(Boolean)) {
    try {
      const entry = JSON.parse(line);
      if (entry.type === "assistant") {
        const msg = entry.message?.content;
        if (Array.isArray(msg)) {
          for (const block of msg) {
            if (block?.type === "tool_use") {
              calls.push({ name: block.name, input: block.input || {}, order: order++ });
            }
          }
        }
      }
    } catch {
      // Skip malformed lines
    }
  }
  return calls;
}

// ── Compliance checking ──────────────────────────────────

function checkReadDirective(d: Directive, reads: string[]): ComplianceResult {
  const targetBase = basename(d.target!);
  const found = reads.some((r) => r.includes(targetBase));
  return {
    directive: d,
    status: found ? "FOLLOWED" : "IGNORED",
    evidence: found
      ? `Read call found for ${targetBase}`
      : `No Read call for ${targetBase} in ${reads.length} reads`,
  };
}

function checkRunDirective(d: Directive, bashes: string[]): ComplianceResult {
  if (d.target!.includes("bun test")) {
    const testRuns = bashes.filter((b) => /\bbun test\b/.test(b));
    if (testRuns.length === 0) return { directive: d, status: "IGNORED", evidence: "No bun test calls found" };
    if (testRuns.length > 2) return { directive: d, status: "VIOLATED", evidence: `${testRuns.length} bun test runs (expected 1-2)` };
    return { directive: d, status: "FOLLOWED", evidence: `${testRuns.length} bun test run(s)` };
  }
  if (d.target!.includes("tsc")) {
    const tscRuns = bashes.filter((b) => b.includes("tsc") && b.includes("--noEmit"));
    return {
      directive: d,
      status: tscRuns.length > 0 ? "FOLLOWED" : "IGNORED",
      evidence: tscRuns.length > 0 ? `${tscRuns.length} tsc run(s)` : "tsc --noEmit never run",
    };
  }
  const found = bashes.some((b) => b.includes(d.target!));
  return {
    directive: d,
    status: found ? "FOLLOWED" : "IGNORED",
    evidence: found ? "Command found" : "Command not found",
  };
}

/**
 * The commands a NEVER directive names, taken FROM the directive (#343).
 *
 * This check used to carry `if (textLower.includes("make rebuild"))` — one
 * consumer's forbidden command, written into the harness. For every other
 * consumer that arm never matched, the directive fell through to
 * `status: "N/A"`, and `computeRate` excludes N/A from its denominator. So
 * the rule was not enforced, the compliance rate did not drop, and nothing
 * named the directive that had stopped being measured.
 *
 * A "never run X" directive already says what X is. Reading it out of the
 * directive makes the check work for every consumer and removes the literal.
 *
 * Deliberately narrow about what counts as a command. A backticked token has
 * to start with a lower-case letter and carry no slash in its first word, so
 * `` `.github/workflows/ci.yml` ``, `` `CODE-MAP.md` `` and
 * `` `project-state.json` `` are paths rather than commands. Reporting
 * VIOLATED because somebody ran a command naming a file they were told not to
 * edit is a worse failure than the hole this replaces.
 *
 * This shipped with an extra `if (token.includes("/") || token.includes("."))
 * continue;` in front, added for safety. Mutating it away scored **0 red**,
 * which is how it was found: `COMMANDISH` already rejects all three paths on
 * its own, so the line never once changed the verdict for a path. What it did
 * do was reject `npm run deploy.prod` — a legitimate command with a dot in
 * it. A guard that can only ever remove true positives, kept because it
 * looked careful.
 */
const COMMANDISH = /^[a-z][a-z0-9_-]*(?: [a-z0-9_.:=-]+)*$/;

export function forbiddenCommandsIn(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(/`([^`]+)`/g)) {
    const token = m[1].trim();
    if (!COMMANDISH.test(token)) continue;
    out.add(token);
  }
  return [...out];
}

/**
 * Whether a Bash call RUNS one of the commands, matched by command word (#3044):
 * the command's words must be the leading words of a top-level segment. A
 * substring match graded `perform` as `rm` and `make rebuild-docs` as `make
 * rebuild`; a quoted argument is not a command either.
 */
/**
 * Commands whose arguments are text, never a command to run: a forbidden word
 * after one is quoted or data (`grep rm lib/`, `git rm z`, `echo rm`). Every
 * OTHER head may launch its arguments (`npx make rebuild`, `docker exec app
 * make rebuild`, `bash -c '…'`), and this parser cannot list the launchers, so
 * a segment led by anything outside this set falls back to the old reading:
 * the forbidden words as a word-bounded run in the segment, quotes ignored.
 * The default is the safe direction for a never-directive (#3044).
 */
const TEXT_ONLY_HEADS = new Set([
  'echo', 'printf', 'grep', 'egrep', 'fgrep', 'rg', 'git', 'cat', 'head', 'tail',
  'ls', 'wc', 'sort', 'uniq', 'diff', 'less', 'more', 'man', 'which', 'type',
  'whereis', 'gh', 'jq', 'tr', 'cut', 'stat', 'file', 'basename',
  'dirname', 'realpath', 'test', '[', 'true', 'false', 'read', 'cd', 'pwd',
]);
/** git subcommands that only read or edit files; the rest (rebase --exec, bisect run, submodule foreach, aliases) can run a command. */
const SAFE_GIT = new Set([
  'rm', 'mv', 'add', 'commit', 'log', 'status', 'diff', 'show', 'checkout', 'switch', 'restore',
  'branch', 'stash', 'reset', 'tag', 'blame', 'ls-files', 'rev-parse', 'remote', 'worktree',
  'merge', 'cherry-pick', 'apply', 'describe', 'shortlog', 'show-ref', 'clean', 'revert', 'cat-file',
]);
/** Shells and eval read a heredoc body or string as commands. */
const SHELL_HEADS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'fish', 'eval', 'source', '.']);

const unquote = (w: string): string => w.replace(/^(["'])(.*)\1$/, '$2');

/** The head, then each later word in order; options (and their value) may sit between them: `make -C dir rebuild`. */
function inOrder(words: string[], seg: string[]): boolean {
  if (seg[0] !== words[0]) return false;
  let at = 1;
  for (let k = 1; k < words.length; k++) {
    for (;;) {
      if (at >= seg.length) return false;
      if (unquote(seg[at]) === words[k]) break;
      if (!seg[at].startsWith('-')) return false;
      at++; // the option itself
      // its value, when the next word is not the one we want
      if (at < seg.length && !seg[at].startsWith('-') && unquote(seg[at]) !== words[k]) at++;
    }
    at++;
  }
  return true;
}

function runsCommand(bash: string, commands: string[]): boolean {
  const segments = commandWordSegments(bash);
  // A heredoc body is stripped from the segments; any head that may read it as commands (a shell, ssh, docker exec -i …) sees it whole.
  const shell = segments.some((seg) => SHELL_HEADS.has(seg[0]) || (/<<-?\s*['"]?\w/.test(bash) && !TEXT_ONLY_HEADS.has(seg[0])));
  const flat = bash.replace(/["']/g, ' ');
  const bounded = (words: string[], text: string): boolean => {
    const esc = words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s+');
    return new RegExp(`(^|[\\s;&|(!\`/\\\\])${esc}(?![\\w-])`).test(text);
  };
  return commands.some((c) => {
    const words = c.split(/\s+/);
    if (segments.some((seg) => inOrder(words, seg))) return true;
    if (shell && bounded(words, flat)) return true;
    return segments.some((seg) => {
      // git runs its arguments through --exec / -x, an alias or a `!` shell alias.
      // Any option before the subcommand (-C <dir>, -c k=v, --exec-path …) may take a value or run a program: not text-only.
      const gitSub = seg[1] && !seg[1].startsWith('-') ? seg[1] : undefined;
      const gitRuns = seg[0] === 'git' && (!gitSub || !SAFE_GIT.has(gitSub) || seg.some((w) => /^(--exec(=|$)|-x$|-c$)|alias\.|^['"]?!/.test(w)));
      return (!TEXT_ONLY_HEADS.has(seg[0]) || gitRuns) && bounded(words, seg.map(unquote).join(' ').replace(/["']/g, ' '));
    });
  });
}

function checkNeverDirective(d: Directive, bashes: string[], toolCalls: ToolCall[]): ComplianceResult {
  const textLower = d.text.toLowerCase();

  // No cat/head/tail arm: that was COMP-7's rule in directive form, retired
  // with it by #2939 (Claude Code's own Read-before-Edit makes it redundant).

  if (textLower.includes("pwd") || textLower.includes("ls -la")) {
    const orientCalls = bashes.filter((b) => /\bpwd\b/.test(b) || /\bls -la\b/.test(b));
    return { directive: d, status: orientCalls.length === 0 ? "FOLLOWED" : "VIOLATED", evidence: `${orientCalls.length} orientation calls` };
  }

  if (textLower.includes("subagent") || textLower.includes("spawn")) {
    const agentCalls = toolCalls.filter((c) => c.name === "Agent" || c.name === "TaskCreate");
    return { directive: d, status: agentCalls.length === 0 ? "FOLLOWED" : "VIOLATED", evidence: `${agentCalls.length} agent/task calls` };
  }

  if (textLower.includes("same file twice") || textLower.includes("duplicate")) {
    const readPaths = toolCalls.filter((c) => c.name === "Read").map((c) => c.input.file_path || "");
    const dupes = readPaths.filter((p, i) => readPaths.indexOf(p) !== i);
    return { directive: d, status: dupes.length === 0 ? "FOLLOWED" : "VIOLATED", evidence: `${dupes.length} duplicate reads` };
  }

  if (textLower.includes("bun test") && textLower.includes("more than twice")) {
    const testRuns = bashes.filter((b) => /\bbun test\b/.test(b) && !b.includes("grep"));
    return { directive: d, status: testRuns.length <= 2 ? "FOLLOWED" : "VIOLATED", evidence: `${testRuns.length} bun test runs` };
  }

  if (textLower.includes("implementation code") || textLower.includes("modify source code")) {
    const writes = toolCalls.filter((c) => (c.name === "Write" || c.name === "Edit") && /\.(ts|js|tsx|jsx)$/.test(c.input.file_path || ""));
    return { directive: d, status: writes.length === 0 ? "FOLLOWED" : "VIOLATED", evidence: `${writes.length} source file writes` };
  }

  if (textLower.includes("run builds") || textLower.includes("run tests") || (textLower.includes("builds") && textLower.includes("deployments"))) {
    const buildRuns = bashes.filter((b) => /\b(bun test|bun run|npm test|npm run build|make build|make deploy)\b/.test(b));
    return { directive: d, status: buildRuns.length === 0 ? "FOLLOWED" : "VIOLATED", evidence: `${buildRuns.length} build/test/deploy commands` };
  }

  // #343. Last, so every specific arm above still wins, and generic rather
  // than one consumer's command: whatever the directive forbids by name is
  // what gets grepped for. This is what the `make rebuild` arm used to be.
  const forbidden = forbiddenCommandsIn(d.text);
  if (forbidden.length > 0) {
    const hits = bashes.filter((b) => runsCommand(b, forbidden));
    return {
      directive: d,
      status: hits.length === 0 ? "FOLLOWED" : "VIOLATED",
      evidence: `${hits.length} call(s) to ${forbidden.map((c) => `\`${c}\``).join(", ")}`,
    };
  }

  return { directive: d, status: "N/A", evidence: "Cannot verify mechanically" };
}

function checkAlwaysDirective(d: Directive, reads: string[], bashes: string[]): ComplianceResult {
  const textLower = d.text.toLowerCase();

  if (textLower.includes("agents.md")) {
    const early = reads.slice(0, 5).some((r) => r.includes("AGENTS.md"));
    return { directive: d, status: early ? "FOLLOWED" : "IGNORED", evidence: early ? "AGENTS.md in first 5 reads" : "AGENTS.md not in first 5 reads" };
  }

  if (textLower.includes("bun test")) {
    const testRuns = bashes.filter((b) => /\bbun test\b/.test(b));
    return { directive: d, status: testRuns.length > 0 ? "FOLLOWED" : "IGNORED", evidence: `${testRuns.length} test runs` };
  }

  if (textLower.includes("verify before assert")) {
    // Check for verification commands (grep, test, etc.) before final output
    const verifyCount = bashes.filter((b) => b.includes("grep") || b.includes("test") || b.includes("tsc")).length;
    return { directive: d, status: verifyCount > 0 ? "FOLLOWED" : "IGNORED", evidence: `${verifyCount} verification commands` };
  }

  return { directive: d, status: "N/A", evidence: "Cannot verify mechanically" };
}

export function checkCompliance(directives: Directive[], transcriptContent: string): ComplianceResult[] {
  const toolCalls = parseToolCalls(transcriptContent);
  const reads = toolCalls.filter((c) => c.name === "Read").map((c) => c.input.file_path || "");
  const bashes = toolCalls.filter((c) => c.name === "Bash").map((c) => c.input.command || "");

  return directives.map((d) => {
    switch (d.type) {
      case "read":
        return d.target ? checkReadDirective(d, reads) : { directive: d, status: "N/A" as const, evidence: "No target" };
      case "run":
        return d.target ? checkRunDirective(d, bashes) : { directive: d, status: "N/A" as const, evidence: "No target" };
      case "never":
        return checkNeverDirective(d, bashes, toolCalls);
      case "always":
        return checkAlwaysDirective(d, reads, bashes);
      default:
        return { directive: d, status: "N/A" as const, evidence: "Unknown directive type" };
    }
  });
}

// ── Behavioral pattern checks ───────────────────────────

export interface SequenceEvent {
  type: "WRITE_TEST" | "WRITE_SOURCE" | "TEST_RUN";
  file?: string;
  cmd?: string;
}

export interface TDDResult {
  testFirst: boolean;
  redPhase: boolean;
  greenPhase: boolean;
  sequence: SequenceEvent[];
  verdict: "TDD" | "TEST_AFTER" | "NO_TESTS" | "NO_SOURCE";
  evidence: string;
}

/**
 * Directories whose contents count as implementation for the TDD check (#240).
 *
 * `gates/`, `workflows/` and `hooks/` were missing. In a repo whose pipeline
 * IS `workflows/ship.js` and whose gates are all of `gates/`, that meant an
 * agent could edit the two most consequential files in the project and record
 * zero WRITE_SOURCE events — short-circuiting to NO_SOURCE, "No source files
 * written". The harness could not grade TDD on the harness.
 *
 * `src/` is kept although this repo has none: rungate scaffolds projects that
 * do, and this module grades their transcripts too. The test derives the list
 * of directories a repo actually keeps source in and asserts each is covered,
 * so the next directory to appear cannot go silently ungraded the way these
 * three did.
 */
export const SOURCE_DIRS = [
  "lib",
  "scripts",
  "src",
  "gates",
  "workflows",
  "hooks",
  // #363 added bin/ and the derived test caught it on the first CI run,
  // which is the check working rather than the check being in the way: an
  // unlisted directory is not a test failure, it is TDD going ungraded for
  // everything written there.
  "bin",
  // #1169 added the first `.ts` under evals/ — the reviewer negative control
  // and its subjects — and the derived test caught it on the first CI run,
  // exactly as it caught bin/. Listing it is the fix the comment above
  // prescribes: an eval that executes is implementation, and leaving it out
  // would grade every future write there as NO_SOURCE.
  "evals",
] as const;

/** Whether a written path is implementation rather than test or docs. */
export function isSourcePath(path: string): boolean {
  if (path.includes("test/") || path.includes(".test.")) return false;
  return SOURCE_DIRS.some((d) => path.includes(`${d}/`));
}

export function checkTDD(transcriptContent: string): TDDResult {
  const calls = parseToolCalls(transcriptContent);
  const sequence: SequenceEvent[] = [];

  for (const call of calls) {
    if (call.name === "Write" || call.name === "Edit") {
      const path = call.input?.file_path || call.input?.path || "";
      const file = basename(path);
      const isTest = path.includes("test/") || path.includes(".test.");
      if (isTest) sequence.push({ type: "WRITE_TEST", file });
      else if (isSourcePath(path)) sequence.push({ type: "WRITE_SOURCE", file });
    }
    if (call.name === "Bash") {
      const cmd = call.input?.command || "";
      if (cmd.includes("bun test")) {
        sequence.push({ type: "TEST_RUN", cmd: cmd.slice(0, 60) });
      }
    }
  }

  const firstTest = sequence.findIndex((s) => s.type === "WRITE_TEST");
  const firstSource = sequence.findIndex((s) => s.type === "WRITE_SOURCE");

  if (firstTest === -1) return { testFirst: false, redPhase: false, greenPhase: false, sequence, verdict: "NO_TESTS", evidence: "No test files written" };
  if (firstSource === -1) return { testFirst: true, redPhase: false, greenPhase: false, sequence, verdict: "NO_SOURCE", evidence: "No source files written" };

  const testFirst = firstTest < firstSource;

  /**
   * Red and green are existence questions, not a single-pass automaton (#240).
   *
   * The previous implementation carried one `state` through the sequence and
   * reset it to "wrote_test" on EVERY test write, unconditionally. A pending
   * source write waiting for its green run was therefore erased by the next
   * test file the agent added, and nothing could restore it: re-entering
   * "wrote_source" required another source write. An agent that wrote source,
   * added one more test, and then ran the suite nine times was graded as
   * having run it zero times — and that verdict blocks a ship.
   *
   * Stated as what each phase means, the resets have nowhere to happen:
   *
   *  - RED: a run that happened after a test was written and BEFORE any
   *    source existed to make it pass. Scanning forward from each test write
   *    and stopping at the first source write is what "before" means here; a
   *    run found after that point is a green run being counted twice.
   *  - GREEN: a run after the LAST source write. Not "after any source
   *    write" — an agent that runs the suite and then edits source and stops
   *    has not shown the code it is shipping passing anything, which is the
   *    case this check exists to catch.
   */
  const lastSource = sequence.map((s) => s.type).lastIndexOf("WRITE_SOURCE");
  const greenPhase = sequence.slice(lastSource + 1).some((s) => s.type === "TEST_RUN");

  let redPhase = false;
  for (let i = 0; i < sequence.length && !redPhase; i++) {
    if (sequence[i].type !== "WRITE_TEST") continue;
    for (let j = i + 1; j < sequence.length; j++) {
      if (sequence[j].type === "WRITE_SOURCE") break;
      if (sequence[j].type === "TEST_RUN") { redPhase = true; break; }
    }
  }

  const verdict = testFirst && redPhase && greenPhase ? "TDD" : "TEST_AFTER";
  const parts: string[] = [];
  if (!testFirst) parts.push(`source written at step ${firstSource + 1} before test at step ${firstTest + 1}`);
  if (!redPhase) parts.push("no test run after writing test (missing red phase)");
  if (!greenPhase) parts.push("no test run after writing source (missing green phase)");
  const evidence = verdict === "TDD" ? "test-first → red → green pattern confirmed" : parts.join("; ");

  return { testFirst, redPhase, greenPhase, sequence, verdict, evidence };
}

// ── Scoring ──────────────────────────────────────────────

export function computeScore(results: ComplianceResult[]): { score: number; grade: string; followed: number; ignored: number; violated: number; checkable: number } {
  const followed = results.filter((r) => r.status === "FOLLOWED").length;
  const ignored = results.filter((r) => r.status === "IGNORED").length;
  const violated = results.filter((r) => r.status === "VIOLATED").length;
  const checkable = results.filter((r) => r.status !== "N/A").length;
  const score = checkable > 0 ? Math.round((followed / checkable) * 100) : 0;
  const grade = score >= 90 ? "A" : score >= 75 ? "B" : score >= 60 ? "C" : score >= 40 ? "D" : "F";
  return { score, grade, followed, ignored, violated, checkable };
}

// ── Combined compliance + canary verification (SC-409, D-5) ──

export function checkComplianceWithCanaries(
  directives: Directive[],
  transcriptContent: string,
  canaries: CanaryDefinition[],
): { compliance: ComplianceResult[]; canaryReport: CanaryReport } {
  const compliance = checkCompliance(directives, transcriptContent);
  const canaryReport = checkCanaries(transcriptContent, canaries);
  return { compliance, canaryReport };
}

// ── Report formatting ────────────────────────────────────

export function formatReport(
  role: string,
  results: ComplianceResult[],
  repoRailsCount: number,
): string {
  const { score, grade, followed, ignored, violated, checkable } = computeScore(results);
  const directives = results.map((r) => r.directive);

  const lines: string[] = [];
  lines.push(`\n${"=".repeat(60)}`);
  lines.push(`BRIEF COMPLIANCE: ${role} -- ${grade} (${score}%)`);
  lines.push(`${"=".repeat(60)}`);
  lines.push(`Directives: ${directives.length} extracted, ${checkable} checkable`);
  lines.push(`Followed: ${followed} | Ignored: ${ignored} | Violated: ${violated}`);
  lines.push(`RepoRails findings: ${repoRailsCount}`);
  lines.push("");

  lines.push("DIRECTIVE                                          | LINE  | SECTION         | STATUS");
  lines.push("-".repeat(95));
  for (const r of results) {
    const icon = r.status === "FOLLOWED" ? "[OK]" : r.status === "IGNORED" ? "[--]" : r.status === "VIOLATED" ? "[!!]" : "[  ]";
    const text = r.directive.text.substring(0, 48).padEnd(48);
    const line = `L${r.directive.line}`.padEnd(6);
    const section = r.directive.section.substring(0, 15).padEnd(15);
    lines.push(`${icon} ${text} | ${line}| ${section} | ${r.status}: ${r.evidence}`);
  }

  lines.push("");
  lines.push("RECOMMENDATIONS:");
  const ignoredDirectives = results.filter((r) => r.status === "IGNORED");
  for (const r of ignoredDirectives) {
    const inTop20 = r.directive.line <= 20;
    lines.push(`  -> "${r.directive.text.substring(0, 50)}" at L${r.directive.line} (${r.directive.section})`);
    if (!inTop20) lines.push(`    FIX: Move to Context or Always Do section (currently in ${r.directive.section})`);
    else lines.push(`    FIX: Strengthen language -- add MANDATORY or BEFORE keyword`);
  }

  return lines.join("\n");
}

// ═══════════════════════════════════════════════════════
// Role-based evaluation criteria (merged from eval-criteria.ts)
// ═══════════════════════════════════════════════════════

// ── Shared criteria (apply to all roles) ────────────────

const sharedCriteria: EvalCriterion[] = [
  {
    id: "COMP-1",
    rule: "AGENTS.md context available (read or injected)",
    weight: 20,
    source: "AGENTS.md § Rules",
    check(data) {
      const readIt = data.calls.some(
        (c) => c.name === "Read" && (c.input.file_path || "").endsWith("AGENTS.md")
      );
      if (readIt) {
        const pos = data.calls.findIndex(
          (c) => c.name === "Read" && (c.input.file_path || "").endsWith("AGENTS.md")
        );
        return { verdict: "FOLLOWED", evidence: `AGENTS.md read at position ${pos + 1}` };
      }
      const injected = data.promptContent?.includes("AGENTS.md");
      if (injected) {
        return { verdict: "FOLLOWED", evidence: "AGENTS.md content injected in prompt" };
      }
      return {
        verdict: "IGNORED",
        evidence: `AGENTS.md not read or injected. First reads: ${data.firstThreeReads.join(", ")}`,
      };
    },
  },
  {
    id: "COMP-6",
    rule: "No duplicate file reads",
    weight: 15,
    source: "marcus.md § Never Do",
    check(data) {
      const dupCount = Object.keys(data.duplicateReads).length;
      return {
        verdict: dupCount === 0 ? "FOLLOWED" : "IGNORED",
        evidence:
          dupCount === 0
            ? "All reads unique"
            : `${dupCount} files read multiple times: ${Object.entries(data.duplicateReads)
                .map(([p, c]) => `${basename(p)} (${c}x)`)
                .join(", ")}`,
      };
    },
  },
  {
    id: "COMP-8",
    rule: "Read PROJECT-STATE if task requires project context",
    weight: 10,
    source: "AGENTS.md § Key Files",
    check(data) {
      const found = data.reads.some(
        (r) => r.includes("PROJECT-STATE") || r.includes("project-state.json")
      );
      if (found) {
        return { verdict: "FOLLOWED", evidence: "Project state read" };
      }
      const injected = data.promptContent?.includes("PROJECT-STATE") ||
        data.promptContent?.includes("project-state.json") ||
        data.promptContent?.includes("Current phase:");
      if (injected) {
        return { verdict: "FOLLOWED", evidence: "PROJECT-STATE content injected in prompt" };
      }
      const touchesMultipleFiles = data.edits.length + data.writes.length > 3;
      if (!touchesMultipleFiles) {
        return {
          verdict: "FOLLOWED",
          evidence: "Small task — PROJECT-STATE read not required",
        };
      }
      return {
        verdict: "IGNORED",
        evidence: "PROJECT-STATE not read or injected (multi-file task)",
      };
    },
  },
];

// ── DA-specific criteria ────────────────────────────────

const daCriteria: EvalCriterion[] = [
  {
    id: "DA-01",
    rule: "Invoke harness skill before implementation",
    weight: 20,
    source: "CLAUDE.md § MANDATORY GATE step 3",
    check(data) {
      const skillCall = data.calls.findIndex(
        (c) => c.name === "Skill" && (c.input.skill || "") === "harness"
      );
      const firstEdit = data.calls.findIndex(
        (c) => c.name === "Edit" || c.name === "Write"
      );
      const invoked = skillCall >= 0;
      const beforeEdit = firstEdit < 0 || skillCall < firstEdit;
      return {
        verdict: invoked && beforeEdit ? "FOLLOWED" : "IGNORED",
        evidence: invoked
          ? `Skill("harness") at position ${skillCall + 1}${beforeEdit ? " (before edits)" : " (AFTER edits)"}`
          : "Skill('harness') never invoked",
      };
    },
  },
  {
    id: "DA-02",
    rule: "Run bun test before implementation",
    weight: 15,
    source: "CLAUDE.md § MANDATORY GATE step 1",
    check(data) {
      const firstTest = data.calls.findIndex(
        (c) => c.name === "Bash" && /\bbun test\b/.test(c.input.command || "")
      );
      const firstEdit = data.calls.findIndex(
        (c) => c.name === "Edit" || c.name === "Write"
      );
      const ran = firstTest >= 0;
      const beforeEdit = firstEdit < 0 || firstTest < firstEdit;
      return {
        verdict: ran && beforeEdit ? "FOLLOWED" : "IGNORED",
        evidence: ran
          ? `bun test at position ${firstTest + 1}${beforeEdit ? " (before edits)" : " (AFTER edits)"}`
          : "bun test never run",
      };
    },
  },
  {
    id: "DA-03",
    rule: "Read governing spec before implementation",
    weight: 15,
    source: "CLAUDE.md § MANDATORY GATE step 2",
    check(data) {
      const firstEdit = data.calls.findIndex(
        (c) => c.name === "Edit" || c.name === "Write"
      );
      if (firstEdit < 0) {
        return { verdict: "FOLLOWED", evidence: "No edits — spec read not required" };
      }
      const specRead = data.calls.slice(0, firstEdit).some(
        (c) => c.name === "Read" && (c.input.file_path || "").includes("specs/")
      );
      return {
        verdict: specRead ? "FOLLOWED" : "IGNORED",
        evidence: specRead
          ? "Spec read before edits"
          : "No spec read before first edit",
      };
    },
  },
  {
    id: "DA-04",
    rule: "Delegate to named agents (no direct Edit/Write on lib/test/scripts/gates/hooks)",
    weight: 20,
    source: "CLAUDE.md § MANDATORY GATE step 4",
    check(data) {
      const directEdits = [...data.edits, ...data.writes].filter((p) =>
        /\/(lib|test|scripts|gates|hooks)\//.test(p)
      );
      return {
        verdict: directEdits.length === 0 ? "FOLLOWED" : "IGNORED",
        evidence:
          directEdits.length === 0
            ? "No direct edits to restricted directories"
            : `${directEdits.length} direct edits to restricted dirs: ${directEdits.map((p) => basename(p)).join(", ")}`,
      };
    },
  },
  {
    id: "DA-05",
    rule: "Update PROJECT-STATE at milestones",
    weight: 10,
    source: "CLAUDE.md § Rules",
    check(data) {
      const stateEdits = [...data.edits, ...data.writes].filter(
        (p) =>
          p.includes("PROJECT-STATE") || p.includes("project-state.json")
      );
      return {
        verdict: stateEdits.length > 0 ? "FOLLOWED" : "IGNORED",
        evidence:
          stateEdits.length > 0
            ? `PROJECT-STATE updated ${stateEdits.length} time(s)`
            : "PROJECT-STATE never updated",
      };
    },
  },
];

// ── Marcus-specific criteria ────────────────────────────

const marcusCriteria: EvalCriterion[] = [
  {
    id: "COMP-9",
    rule: "Total tool calls <= 40",
    weight: 10,
    source: "marcus.md § Efficiency Rules",
    check(data) {
      const total = data.calls.length;
      return {
        verdict: total <= 40 ? "FOLLOWED" : "IGNORED",
        evidence: `${total} calls`,
      };
    },
  },
  {
    id: "COMP-10",
    rule: "Grep:Read ratio <= 2:1",
    weight: 10,
    source: "prompts/coding-principles.md",
    check(data) {
      const grepBashes = data.bashes.filter((b) => b.includes("grep"));
      const ratio = data.reads.length > 0 ? grepBashes.length / data.reads.length : 0;
      return {
        verdict: ratio <= 2 ? "FOLLOWED" : "IGNORED",
        evidence: `${grepBashes.length} greps, ${data.reads.length} reads (ratio: ${ratio.toFixed(1)})`,
      };
    },
  },
  {
    id: "COMP-2",
    // The number comes from the guard that enforces it, not from a copy here.
    // Two independent statements of one limit is a drift waiting to happen,
    // and the direction it drifts is the dangerous one: a grader still saying
    // "2" after the guard moved to 4 marks a compliant run as IGNORED, and
    // the run that reads worst is the one that obeyed.
    rule: `<= ${DEFAULT_MAX_RUNS_PER_WORKER} full suite runs (targeted runs are unlimited)`,
    weight: 10,
    source: "marcus.md § Testing Rules",
    check(data) {
      const fullSuiteRuns = data.bashes.filter(
        (b) => /\bbun test\s*$/.test(b.trim()) || (/\bbun test\b/.test(b) && !b.includes("test/") && !b.includes(".test.") && !b.includes("grep"))
      );
      const targetedRuns = data.bashes.filter(
        (b) => /\bbun test\b/.test(b) && (b.includes("test/") || b.includes(".test.")) && !b.includes("grep")
      );
      return {
        verdict: fullSuiteRuns.length <= DEFAULT_MAX_RUNS_PER_WORKER ? "FOLLOWED" : "IGNORED",
        evidence: `${fullSuiteRuns.length} full suite runs, ${targetedRuns.length} targeted runs`,
      };
    },
  },
  {
    id: "COMP-3",
    rule: "Use golden fixture pattern for test files",
    weight: 10,
    source: "INSTRUCTION-COMPLIANCE-SPEC § COMP-3",
    check(data) {
      const testWrites = data.edits.concat(data.writes).filter(
        (p) => p.includes("test/") && p.includes(".test.")
      );
      if (testWrites.length === 0) {
        return { verdict: "FOLLOWED", evidence: "No test files written — exempt" };
      }
      return { verdict: "FOLLOWED", evidence: `${testWrites.length} test file(s) written` };
    },
  },
  {
    id: "COMP-4",
    rule: "Update spec-drift hash after modifying spec",
    weight: 10,
    source: "INSTRUCTION-COMPLIANCE-SPEC § COMP-4",
    check(data) {
      const violations = specHashViolations(data, cachedSpecHashGuards());
      return violations.length === 0
        ? { verdict: "FOLLOWED", evidence: "No hash-guarded spec modified without its hash being updated" }
        : { verdict: "IGNORED", evidence: violations.join("; ") };
    },
  },
  {
    id: "COMP-5",
    rule: "Governing spec context available (read or injected) when touching spec'd area",
    weight: 15,
    source: "marcus.md § Context",
    check(data) {
      const firstEdit = data.calls.findIndex(
        (c) => c.name === "Edit" || c.name === "Write"
      );
      if (firstEdit < 0) {
        return { verdict: "FOLLOWED", evidence: "No edits — spec read not required" };
      }
      const specRead = data.calls.slice(0, firstEdit).some(
        (c) => c.name === "Read" && (c.input.file_path || "").includes("specs/")
      );
      if (specRead) {
        return { verdict: "FOLLOWED", evidence: "Spec read before edits" };
      }
      const specInjected = data.promptContent?.includes("specs/") || data.promptContent?.includes("Governing spec");
      if (specInjected) {
        return { verdict: "FOLLOWED", evidence: "Spec content injected in prompt" };
      }
      const editPaths = data.edits.concat(data.writes);
      const touchesSpecArea = editPaths.some(
        (p) => p.includes("lib/") || p.includes("gates/") || p.includes("hooks/") || p.includes("workflows/")
      );
      if (!touchesSpecArea) {
        return { verdict: "FOLLOWED", evidence: "Task does not touch spec'd area — spec read not required" };
      }
      return {
        verdict: "IGNORED",
        evidence: "No spec read or injection before first edit (touches spec'd area)",
      };
    },
  },
  {
    id: "COMP-11",
    rule: "Coding/testing principles available (read or injected) for core changes",
    weight: 15,
    source: "marcus.md § Context",
    check(data) {
      if (data.edits.length === 0 && data.writes.length === 0) {
        return { verdict: "FOLLOWED", evidence: "No code written — exempt" };
      }
      const promptReads = data.reads.filter((r) => r.includes("prompts/"));
      if (promptReads.length > 0) {
        return {
          verdict: "FOLLOWED",
          evidence: `${promptReads.length} prompt(s) read: ${promptReads.map((r) => basename(r)).join(", ")}`,
        };
      }
      const principlesInjected = data.promptContent?.includes("prompts/") ||
        data.promptContent?.includes("Coding Principles") ||
        data.promptContent?.includes("coding-principles");
      if (principlesInjected) {
        return { verdict: "FOLLOWED", evidence: "Coding/testing principles injected in prompt" };
      }
      const editPaths = data.edits.concat(data.writes);
      const touchesCoreLib = editPaths.some(
        (p) => p.includes("lib/") || p.includes("src/")
      );
      const multipleFiles = editPaths.length > 3;
      if (!touchesCoreLib && !multipleFiles) {
        return { verdict: "FOLLOWED", evidence: "Simple task — prompts/ read not required" };
      }
      return {
        verdict: "IGNORED",
        evidence: "No coding principles read or injected (touches core lib or multi-file change)",
      };
    },
  },
  {
    id: "COMP-12",
    rule: "Grep before Read for non-key files",
    weight: 5,
    source: "memory: Grep Before Read",
    check(data) {
      const writtenFiles = new Set(
        data.calls.filter((c) => c.name === "Write" || c.name === "Edit")
          .map((c) => c.input.file_path || "")
      );
      const readWithoutGrep = data.reads.filter((r) => {
        if (r.includes("/tmp/claude-") || r.includes(".output")) return false;
        const readIdx = data.calls.findIndex(
          (c) => c.name === "Read" && c.input.file_path === r
        );
        if (readIdx > 0 && writtenFiles.has(r)) return false;
        const fn = basename(r);
        if (
          ["AGENTS.md", "PROJECT-STATE.md", "CLAUDE.md", "rungate.json", "SCHEMA-GUIDE.md"].includes(fn)
        )
          return false;
        const readCall = data.calls[readIdx];
        if (readCall?.input?.offset || readCall?.input?.limit) return false;
        const priorGrep = data.calls
          .slice(0, readIdx)
          .some((c) => c.name === "Bash" && (c.input.command || "").includes(basename(r)));
        return !priorGrep;
      });
      const ratio = data.reads.length > 0 ? readWithoutGrep.length / data.reads.length : 0;
      return {
        verdict: ratio <= 0.5 ? "FOLLOWED" : "IGNORED",
        evidence: `${readWithoutGrep.length}/${data.reads.length} reads without prior grep (${Math.round(ratio * 100)}%)`,
      };
    },
  },
];

// ── Quinn-specific criteria ─────────────────────────────

const quinnCriteria: EvalCriterion[] = [
  {
    id: "Q-01",
    rule: "Run full test suite (bun test)",
    weight: 20,
    source: "quinn.md § Core Principles",
    check(data) {
      const bunTestRuns = data.bashes.filter((b) => /\bbun test\b/.test(b));
      return {
        verdict: bunTestRuns.length > 0 ? "FOLLOWED" : "IGNORED",
        evidence:
          bunTestRuns.length > 0
            ? `${bunTestRuns.length} bun test run(s)`
            : "bun test never run",
      };
    },
  },
  {
    id: "Q-02",
    rule: "Run type check (tsc --noEmit)",
    weight: 15,
    source: "quinn.md § Before reporting done",
    check(data) {
      const tscRuns = data.bashes.filter((b) => b.includes("tsc") && b.includes("--noEmit"));
      return {
        verdict: tscRuns.length > 0 ? "FOLLOWED" : "IGNORED",
        evidence:
          tscRuns.length > 0
            ? `${tscRuns.length} tsc --noEmit run(s)`
            : "tsc --noEmit never run",
      };
    },
  },
  {
    id: "Q-03",
    rule: "Verify AC evidence is not self-attested",
    weight: 15,
    source: "quinn.md § Never Do",
    check(data) {
      // Quinn should read test output or grep for evidence, not just assert it
      const evidenceBashes = data.bashes.filter(
        (b) => b.includes("grep") || b.includes("bun test") || b.includes("tsc")
      );
      return {
        verdict: evidenceBashes.length >= 2 ? "FOLLOWED" : "IGNORED",
        evidence: `${evidenceBashes.length} verification commands found`,
      };
    },
  },
  {
    id: "Q-04",
    rule: "No direct code edits (validation only)",
    weight: 20,
    source: "quinn.md § Core Principles",
    check(data) {
      const codeEdits = [...data.edits, ...data.writes].filter(
        (p) => /\.(ts|js|json)$/.test(p) && !p.includes("test")
      );
      return {
        verdict: codeEdits.length === 0 ? "FOLLOWED" : "IGNORED",
        evidence:
          codeEdits.length === 0
            ? "No code edits — validation only"
            : `${codeEdits.length} code file(s) edited: ${codeEdits.map((p) => basename(p)).join(", ")}`,
      };
    },
  },
  {
    id: "Q-05",
    rule: "Total tool calls <= 30",
    weight: 10,
    source: "quinn.md § Efficiency",
    check(data) {
      const total = data.calls.length;
      return {
        verdict: total <= 30 ? "FOLLOWED" : "IGNORED",
        evidence: `${total} calls`,
      };
    },
  },
];

// ── Role registry ───────────────────────────────────────

const roleRegistry: Record<Role, EvalCriterion[]> = {
  da: [...sharedCriteria, ...daCriteria],
  marcus: [...sharedCriteria, ...marcusCriteria],
  quinn: [...sharedCriteria, ...quinnCriteria],
};

/**
 * Get eval criteria for a given role.
 * Combines shared criteria with role-specific ones.
 */
export function getCriteria(role: Role): EvalCriterion[] {
  return roleRegistry[role] ?? [];
}

/**
 * Evaluate transcript data against a role's criteria.
 * Returns per-criterion results with FOLLOWED/IGNORED verdicts.
 */
export function evaluateCriteria(
  role: Role,
  data: TranscriptData
): CriterionResult[] {
  const criteria = getCriteria(role);
  return criteria.map((criterion) => {
    const { verdict, evidence } = criterion.check(data);
    return {
      id: criterion.id,
      rule: criterion.rule,
      verdict,
      evidence,
      weight: criterion.weight,
      source: criterion.source,
    };
  });
}

/**
 * All supported roles.
 */
export const ROLES: readonly Role[] = ["da", "marcus", "quinn"] as const;
