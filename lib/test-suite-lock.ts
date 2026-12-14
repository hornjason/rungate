/**
 * Cross-session concurrency guard for full `bun test` runs (issue #67).
 *
 * CLAUDE.md mandates a full suite before implementation work and
 * hooks/TestSuiteGuard.hook.ts caps that per session. Nothing capped it across
 * sessions, so N open sessions meant N simultaneous suites. On 2026-10-05 that
 * exhausted the VM compressor and rebooted the machine.
 *
 * Capacity is measured, not guessed. One rungate full suite peaks at 5,360 MB
 * across 33 processes on this hardware; one is comfortably safe, two is fine,
 * four-plus is the cliff once an editor and containers are also resident.
 *
 * Slots are explicit files rather than a process count, for two reasons found
 * on this machine: the agentgrit suite leaks ~31 dangling bun processes per run
 * so a count cannot distinguish live work from residue, and BSD `pgrep` has no
 * `-c` flag, so the obvious `pgrep -c bun` exits 2 and silently counts nothing.
 *
 * The guard fails OPEN: if the lock directory is unusable, work proceeds. A
 * broken guard must never be able to block the suite. It does not, however,
 * fail SILENT — a refusal is always reported to the caller.
 */

import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "fs";
import { execFileSync } from "child_process";
import { createHash } from "crypto";
import { tmpdir } from "os";
import { join } from "path";
import { readProcessTable, type ProcessRow } from "./process-table";

/**
 * Suites allowed to run AT ONCE. Measured, not chosen: one full suite peaks at
 * 5,360 MB and 33 processes on this machine, and three at once rebooted it on
 * 2026-10-05. Exported so the rate tests can assert it did not move when the
 * rate did — the two are routinely confused, and the 2026-10-13 raise was
 * approved on exactly that distinction.
 */
export const DEFAULT_CAPACITY = 2;
const DEFAULT_TTL_SECONDS = 420;

/**
 * How far back the DIR-L29 budget looks. Issue #73: this used to be "forever",
 * which turned a rate limit into a one-way lockout — and because subagents
 * carry the parent session's id, the whole pipeline shared one lifetime budget
 * and ran out partway through.
 *
 * 30 minutes is a little longer than two full suites back to back (~190s each
 * plus the agent work between them), so it still stops thrashing while letting
 * a long session come back for a legitimate later run.
 */
const DEFAULT_BUDGET_WINDOW_MS = 30 * 60_000;

/**
 * Full suites one worker may spend inside the window.
 *
 * Raised from 2 to 4 on 2026-10-10. Two was measured against a session that
 * ran the suite as a gate and then got on with it; what actually happens in a
 * long autonomous run is gate, fix, re-measure, fix again — four readings of a
 * tree that is still moving. At 2 the third refusal landed mid-run and the
 * work either stalled or proceeded on an unmeasured tree, which is the
 * failure this budget exists to prevent, arrived at from the other side.
 *
 * This is a RATE, not a concurrency limit. `DEFAULT_CAPACITY` still holds the
 * machine to 2 suites at once, and that is the number the 2026-10-05 reboot
 * was about — 5,360 MB and 33 processes per suite. Raising the rate lets one
 * worker come back sooner; it does not let two more start together.
 *
 * Must stay <= MAX_TRACKED_RUNS, which bounds what the counter file retains.
 * A budget larger than what is remembered is a budget that silently resets.
 *
 * Raised again from 4 to 8 on 2026-10-13, at Jason's direction, on the
 * argument the paragraph above already makes: the rate and the concurrency
 * cap are different things, and in a single-session run with nothing
 * overlapping, `DEFAULT_CAPACITY` is the one doing the protecting. Four was
 * reached three times in one afternoon of backlog work — once mid-
 * reconciliation, which is the stall this budget exists to prevent arriving
 * from the other side, exactly as the 2026-10-10 note describes.
 *
 * 8 is the ceiling, not a step toward a larger one. Going higher means raising
 * retention first and saying why — a budget above what the counter file
 * remembers resets silently.
 *
 * Raising the rate to 8 forced `MAX_TRACKED_RUNS` up to 12 in the same change,
 * and NOT for capacity. At 8 the rate would have equalled retention, and then
 * `Math.min(parsed, DEFAULT_MAX_RUNS_PER_WORKER)` below and
 * `Math.min(option, MAX_TRACKED_RUNS)` above become the same function: no input
 * distinguishes them, so the one-way environment clamp — the whole finding of
 * the d6cc5acf security review — stops being observable by any test. The
 * property would still have been coded and would no longer have been checkable.
 * Retention is a slice length bounded by `MAX_COUNTER_BYTES`; headroom there
 * costs nothing and keeps the clamp measurable.
 *
 * What did NOT change, and must not: `DEFAULT_CAPACITY` stays at 2. The
 * 2026-10-05 reboot was 5,360 MB and 33 processes per suite running at once,
 * and nothing here touches that.
 */
export const DEFAULT_MAX_RUNS_PER_WORKER = 8;

/**
 * Full suites ONE SHIP RUN may spend in total, across every agent in it.
 *
 * A second bound rather than a different one (#194). The per-worker rate above
 * is correct and must stay: #239 keyed it on the worker because three disjoint
 * sub-agents sharing a session id serialised on the window, one of them
 * sleeping in 580-second increments for twenty minutes while its siblings were
 * already done. Reverting that recreates #239 exactly.
 *
 * But per-worker is the wrong unit for "how much did shipping this issue
 * cost". A run is Marcus, plus heal iterations, plus Quinn, each with its own
 * worker identity — so "at most four" became "at most four, several times
 * over". Measured across four runs: 7, 11, 13 and 12+ full suites for one
 * issue each, against a cap that was never once reached by any single worker.
 *
 * Eight covers what a run legitimately needs — the entry gate, a re-measure
 * after fixes, the verify pass, a final reconciliation, with slack — and bites
 * well before thirteen. It must stay <= MAX_TRACKED_RUNS, which bounds what
 * the counter file retains; a budget larger than what is remembered is a
 * budget that silently resets.
 */
export const DEFAULT_MAX_RUNS_PER_PIPELINE = 8;

/**
 * How long an abandoned run counter is kept.
 *
 * NOT a rate window — the run ceiling deliberately has none, because a
 * 30-minute window cannot constrain a 41-minute run and all four measured runs
 * were longer than the window meant to bound them. This is garbage collection:
 * a run id is unique and its counter would otherwise sit in the lock directory
 * forever, and a corrupt one would wedge that id permanently. Twelve hours is
 * far longer than any run observed (30 to 41 minutes).
 */
const RUN_COUNTER_MAX_AGE_MS = 12 * 3_600_000;

/**
 * The ship run a working directory belongs to, or null outside one.
 *
 * Derived from the path because that is what a hook can see. Hooks inherit the
 * Claude Code process environment, not the workflow's, so a run id exported by
 * `workflows/ship.js` never reaches the guard — the same reason
 * `RUNGATE_MAX_FULL_SUITE_RUNS` is documented as hard to reach from one
 * direction and trusted from none.
 *
 * Agent worktrees are `.claude/worktrees/<runId>-<n>`, so the trailing index
 * comes off and everything from one run agrees. Null for the repo root: the DA
 * is not part of a fan-out, and inventing an id for it would put every session
 * that never ships anything into one shared ceiling.
 */
export function deriveRunId(cwd?: string): string | null {
  if (!cwd) return null;
  const m = /[\\/]\.claude[\\/]worktrees[\\/]([^\\/]+)/.exec(cwd);
  if (!m) return null;
  const name = m[1].replace(/-\d+$/, "");
  return name.length > 0 ? filenameSegment(name) : null;
}

/**
 * Lowers the rate for a session that wants to be stricter. It cannot raise it.
 *
 * The first version of this let the environment set any value up to
 * MAX_TRACKED_RUNS, and security review of d6cc5acf called that correctly: a
 * guard that exists to stop a machine-killing suite must not read its own
 * limit from a place the guarded work can influence. Reaching the hook's
 * environment is not trivial — hooks inherit the Claude Code process's env, so
 * an inline `VAR=8 bun test` sets it for the suite and not for the guard — but
 * "hard to reach from one direction" is not the property a control needs, and
 * a shell profile, a launch script or an exported parent all reach it.
 *
 * One-way is the whole fix: tightening is always safe and never needs
 * permission, so there is no reason for the loosening direction to exist.
 */
const MAX_RUNS_ENV = "RUNGATE_MAX_FULL_SUITE_RUNS";

/**
 * The rate in force, in precedence order: explicit option, environment, default.
 *
 * An unreadable or out-of-range environment value falls back to the default
 * rather than to "no limit" — this reads a world-writable environment to
 * decide whether a guard applies, so every path that is not a clearly valid
 * number has to land somewhere bounded.
 */
export function resolveMaxRuns(
  option?: number,
  env: string | undefined = process.env[MAX_RUNS_ENV],
): number {
  // An explicit option is a caller in this repo passing a number, not the
  // graded run talking, so it is trusted to raise as well as lower — bounded
  // only by what the counter file can remember.
  if (typeof option === "number" && Number.isInteger(option) && option >= 0) {
    return Math.min(option, MAX_TRACKED_RUNS);
  }
  if (typeof env === "string" && /^\d+$/.test(env.trim())) {
    const parsed = parseInt(env.trim(), 10);
    if (Number.isInteger(parsed) && parsed >= 0) {
      // Clamped DOWN to the policy, never up to MAX_TRACKED_RUNS.
      return Math.min(parsed, DEFAULT_MAX_RUNS_PER_WORKER);
    }
  }
  return DEFAULT_MAX_RUNS_PER_WORKER;
}

export interface SlotHolder {
  sessionId: string;
  /** The worker that took the slot (#239). Absent on slots written before it. */
  workerId?: string;
  startedAt: number;
  ageSeconds: number;
}

export interface AcquireResult {
  ok: boolean;
  /** Present when refused — who is holding the slots and for how long. */
  holders?: SlotHolder[];
  /** True when the guard could not function and allowed the run anyway. */
  degraded?: boolean;
}

export interface LockOptions {
  lockDir?: string;
  capacity?: number;
  ttlSeconds?: number;
  now?: number;
  /**
   * Whether any full suite is running on this machine. Injected so tests do
   * not depend on the real process table. Defaults to `anySuiteRunning`.
   */
  suitesRunning?: () => boolean;
  /**
   * The unit of work asking for the suite (#239). Sibling sub-agents carry
   * their PARENT's session id, so the session cannot distinguish them; the
   * worker can. Defaults to the session id, which is exactly the pre-#239
   * behaviour for every caller that does not know about workers.
   *
   * Derive it with `deriveWorkerId` — this is reduced to one filename-safe
   * segment before it is used, because the budget counter is a file.
   */
  workerId?: string;
}

interface SlotEntry {
  sessionId: string;
  /** Optional: slots written before #239 carry only a session id. */
  workerId?: string;
  startedAt: number;
}

/**
 * Where slot files live. TMPDIR is shared across sessions on this machine,
 * which is exactly what makes the cap work between them.
 *
 * RUNGATE_LOCK_DIR overrides it. Tests that drive the hook as a subprocess
 * cannot pass `options`, so without an override they compete for the real
 * slots — including the slot held by the very suite running them — and leak a
 * live slot per case, wedging the next run for a full TTL.
 */
function defaultLockDir(): string {
  return process.env.RUNGATE_LOCK_DIR || process.env.TMPDIR || tmpdir() || "/tmp";
}

function slotPath(lockDir: string, index: number): string {
  return join(lockDir, `full-suite.slot-${index}.lock`);
}

// ── worker identity (#239) ───────────────────────────────────
//
// A SLOT has meant one running suite since #67-B, because sub-agent Bash calls
// reach PreToolUse carrying the PARENT session's id. The RATE budget never got
// the same treatment: it stayed keyed on the session, so a ship run that fans
// out to three implementers handed three agents two runs per 30 minutes
// between them. Run wf_18abb197-f03 spent both on sub-agents 235001 and
// 235003, and 235002 slept ~22 minutes waiting for a window to age out while
// its siblings had been finished for twenty.
//
// The budget itself is not the problem — concurrent full suites jetsam-killed
// this machine on 2026-10-05, and raising maxRuns would re-open that. The key
// is the problem.

/**
 * How long a derived key may be. Comfortably inside every filesystem's
 * component limit once the `rungate-test-suite-count-` prefix is added.
 */
const WORKER_KEY_MAX = 72;

/** Exactly what may appear in a key: one path component, no dots, no escape. */
const SAFE_SEGMENT = new RegExp(`^[A-Za-z0-9_-]{1,${WORKER_KEY_MAX}}$`);

/**
 * Reduce anything to ONE filename-safe segment.
 *
 * The identity is derived from a working directory and then concatenated into
 * `join(lockDir, ...)`. A key carrying `/` or `..` would steer the counter
 * file out of the lock directory — writing wherever the traversal points and,
 * worse, letting two workers pick the same escaped path and share a budget
 * again. Sanitising alone is not enough either: collapsing separators makes
 * `/a/b` and `-a-b` the same key, so the digest is what keeps distinct
 * directories distinct after the collapse.
 *
 * Already-safe input is returned unchanged, which makes this idempotent — the
 * hook derives a key and the lock derives it again, and both must agree.
 */
export function filenameSegment(raw: string): string {
  if (SAFE_SEGMENT.test(raw)) return raw;
  const digest = createHash("sha256").update(raw).digest("hex").slice(0, 12);
  const readable = raw
    .replace(/[^A-Za-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(-(WORKER_KEY_MAX - digest.length - 1));
  return readable ? `${readable}-${digest}` : digest;
}

/**
 * The identity of one unit of work asking for the full suite.
 *
 * `workDir` is the distinguishing fact: sibling sub-agents share a session id
 * but each runs in its own worktree. When it is absent — a plain session, or a
 * hook input without a cwd — this degrades to the session id, which is exactly
 * the pre-#239 key, so existing counter files keep counting.
 */
export function deriveWorkerId(sessionId: string, workDir?: string): string {
  return filenameSegment(workDir ? `${sessionId}@${workDir}` : sessionId);
}

/**
 * THE key the rate budget is filed under — the single site #239 changes.
 *
 * Reverting this to `return sessionId` restores the defect exactly, which is
 * what test/test-suite-lock-key-mutation.test.ts mutates to prove the sibling
 * case can fail. Keep it one line, one site: a second place that computes the
 * budget key would survive the mutation and the proof would be decorative.
 */
export function counterKey(sessionId: string, options: LockOptions = {}): string {
  return filenameSegment(options.workerId ?? sessionId);
}

/**
 * Who owns a slot, for the purposes of releasing it.
 *
 * Acquire and release must agree or a slot leaks for a full TTL. Defaulting to
 * the session id keeps every pre-#239 caller — and every slot file already on
 * disk, which has no workerId — behaving as it did.
 */
function slotOwner(sessionId: string, options: LockOptions): string {
  return options.workerId ?? sessionId;
}

function ownerOf(entry: SlotEntry): string {
  return entry.workerId ?? entry.sessionId;
}

function readSlot(path: string): SlotEntry | null {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf-8"));
    if (
      parsed &&
      typeof parsed.sessionId === "string" &&
      typeof parsed.startedAt === "number"
    ) {
      // Rebuilt field by field rather than cast: a slot file is world-writable
      // and `workerId` decides who may release the slot, so a non-string one
      // must read as absent rather than as an object that compares oddly.
      return {
        sessionId: parsed.sessionId,
        startedAt: parsed.startedAt,
        ...(typeof parsed.workerId === "string" ? { workerId: parsed.workerId } : {}),
      };
    }
    return null;
  } catch {
    // Missing or corrupt — either way there is no live holder here.
    return null;
  }
}

/** Leading `FOO=bar` assignments, which precede the real command word. */
const ENV_PREFIX = /^[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S*)\s+/;

/** Wrappers that delegate to the command word after them. */
const WRAPPER_PREFIX = /^(?:time|nice|exec|command|env|npx|stdbuf|nohup|sudo|xargs)\s+/;

/** Wrappers that take one argument of their own before the real command. */
const WRAPPER_WITH_ARG = /^(?:timeout|nice\s+-n)\s+\S+\s+/;

/** `bash -c "<inner>"` and friends — the suite hides inside the quotes. */
const SHELL_DASH_C = /^(?:ba|z|k|)sh\s+-[a-z]*c\s+(['"])([\s\S]*)\1\s*$/;

/**
 * Every spelling that runs the whole suite. `package.json` defines
 * `test` = `bun test`, so `bun run test` and `npm test` are the same 5.4 GB run
 * under different names — omitting them left the most obvious spelling unguarded.
 *
 * The negative lookahead is what keeps `bun test:structure` out: that script is
 * `bun test test/structure.test.ts`, a targeted run that must not be blocked.
 */
const SUITE_INVOCATION =
  /^(?:bun|npm|pnpm|yarn)\s+(?:run\s+)?test(?![:\w-])/;

/**
 * A redirection operator, attached target or not: `>`, `2>`, `&>>`, `2>&1`,
 * `2>/dev/null`.
 *
 * Group 1 is a duplicate-fd suffix (`&1`), group 2 the attached target. Both
 * are captured because only a redirect with NEITHER consumes the following
 * token: `>` takes the next word as its target, while `2>&1` is complete in
 * itself. Group 1 used to be non-capturing, so `2>&1` presented as a redirect
 * with an empty target and swallowed the argument after it — a test path in
 * that position was dropped from the extraction and never checked. Found by
 * the AI review on PR #1562 (#1544).
 */
const REDIRECT = /^(?:\d*|&)>>?(&\d+)?(.*)$/;

/**
 * Split on command separators that are NOT inside quotes.
 *
 * Quote-blindness cut both ways: `git commit -m "lint && bun test"` was blocked
 * because the `&&` inside the message split the command, and
 * `bash -c "bun test; echo done"` went unguarded because the `;` inside the body
 * split it before the shell-wrapper pattern could match a balanced quoted string.
 *
 * ## TWO GUARDS READ THIS. Loosening it for one breaks the other silently.
 *
 * 1. `isFullSuiteCommand` — the cross-session concurrency cap (DIR-L29, #67,
 *    SC-516). It fails CLOSED: a missed full suite is unlimited concurrency,
 *    which rebooted this machine on 2026-10-05.
 * 2. `suitePathArguments` / `suitePathArgumentsBySegment` — the path-existence
 *    guard behind `lib/bun-test-paths.ts` and `hooks/BunTestPathGuard.hook.ts`
 *    (#1544). It fails OPEN, because a false refusal blocks the agent in
 *    front of it.
 *
 * The two want opposite error directions from the same reading, so a change
 * here needs a case on both sides. `test/bun-test-path-guard.test.ts` AC-8e
 * is the control that `&&` and a backgrounding `&` still end a segment —
 * added when #1544 taught this splitter that an `&` adjacent to a `>` is part
 * of a redirect, which is exactly the kind of loosening that could have
 * quietly changed what the concurrency cap sees.
 *
 * ## This is NOT the same question `lib/top-level-cd.ts` answers
 *
 * `topLevelSegments` there splits only at parenthesis depth 0, returning a
 * subshell as ONE opaque segment — correct for "did a `cd` move the SESSION",
 * since a `cd` inside a subshell cannot. Adopting it here would hide every
 * `bun test` inside a subshell from the anchored invocation pattern. One
 * parser must treat a subshell as opaque and the other must see inside it, so
 * they are not two deciders that agree (#1544, SC-2547).
 */
function splitTopLevel(command: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quote: string | null = null;

  for (let i = 0; i < command.length; i++) {
    const c = command[i];

    if (quote) {
      cur += c;
      if (c === quote && command[i - 1] !== "\\") quote = null;
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      cur += c;
      continue;
    }
    // Backslash-newline is a line continuation, not a separator (#82). Splitting
    // on it stranded the paths of `bun test \` on the next segment, leaving a
    // zero-argument `bun test` that fails closed — so routine multi-line Bash
    // charged targeted runs to the full-suite budget. Collapse to a space rather
    // than nothing, or the tokens either side would glue into one.
    if (c === "\\" && command[i + 1] === "\n") {
      cur += " ";
      i++;
      continue;
    }
    // An `&` that belongs to a REDIRECT is not a separator: `2>&1` duplicates
    // a descriptor and `&>log` redirects both streams. Splitting there ended
    // the segment mid-operator and stranded everything after it in a segment
    // with no suite invocation — so `bun test a.test.ts 2>&1 b.test.ts` lost
    // `b.test.ts` from the extraction entirely and never checked it. Found by
    // the AI review on PR #1562; the REDIRECT capture fix alone did not reach
    // it, because the token never survived this splitter to be matched (#1544).
    if (c === "&" && (command[i - 1] === ">" || command[i + 1] === ">")) {
      cur += c;
      continue;
    }
    if (c === "\n" || c === ";" || c === "&" || c === "|") {
      if ((c === "&" && command[i + 1] === "&") || (c === "|" && command[i + 1] === "|")) i++;
      out.push(cur);
      cur = "";
      continue;
    }
    cur += c;
  }
  out.push(cur);
  return out;
}

/**
 * True for a full-suite invocation, false for targeted paths.
 *
 * Fails CLOSED. A missed full suite is unlimited concurrency — the condition that
 * rebooted this machine — whereas a false positive is a loud, recoverable block.
 * So anything that reaches `bun test` at a command position is guarded unless a
 * surviving argument is demonstrably a path.
 *
 * Targeted runs are cheap (415 MB / 7 processes for test/unit) and must never be
 * guarded, which is the only reason this does argument analysis at all.
 */
export function isFullSuiteCommand(command: string): boolean {
  // Newlines matter: multi-line Bash bodies are routine, and omitting them hid
  // `bun test` on any line but the first.
  for (const segment of splitTopLevel(command)) {
    if (segmentIsFullSuite(segment)) return true;
  }
  return false;
}

/**
 * Is this argument demonstrably a PATH rather than a name filter? (#1544)
 *
 * Exported because two questions now read it and they are opposites: a
 * path-shaped argument means a run is targeted rather than full
 * (`isFullSuiteCommand`), and it means a path `lib/bun-test-paths.ts` must
 * stat before bun turns it into a silent filter. A second copy of this
 * predicate would survive any mutation of this one and both would read as
 * covered (`.claude/rules/checks-must-be-able-to-fail.md`, fourth shape).
 *
 * Deliberately NOT every positional argument. Bun treats a bare word as a
 * substring name filter and that is a legitimate thing to type, so refusing
 * one because no file is named after it would fire on correct commands.
 * The population this leaves uncovered is stated in `lib/bun-test-paths.ts`.
 */
export function looksLikeTestPath(arg: string): boolean {
  return arg.includes("/") || /\.(test\.)?(ts|tsx|js|jsx)$/.test(arg);
}

/**
 * The positional arguments of every suite invocation in this segment — one
 * array per invocation, empty for the outer list when the segment is not one.
 *
 * Per-invocation rather than flattened, because the two consumers need
 * different granularity and flattening would change `isFullSuiteCommand`:
 * `bash -c "bun test a/b.ts; bun test"` contains a full suite, and a single
 * concatenated argument list would report a path and hide it.
 */
function suiteInvocationArguments(segment: string, depth = 0): string[][] {
  if (depth > 3) return [];

  let s = segment.trim();

  // Peel env assignments and pass-through wrappers off the front.
  for (let i = 0; i < 8; i++) {
    const next = s
      .replace(ENV_PREFIX, "")
      .replace(WRAPPER_WITH_ARG, "")
      .replace(WRAPPER_PREFIX, "");
    if (next === s) break;
    s = next.trim();
  }

  // `bash -c "bun test; echo done"` — recurse into the quoted body.
  const shellC = s.match(SHELL_DASH_C);
  if (shellC) {
    return splitTopLevel(shellC[2]).flatMap((inner) =>
      suiteInvocationArguments(inner, depth + 1),
    );
  }

  const invocation = s.match(SUITE_INVOCATION);
  if (!invocation) return [];

  const rest = s.slice(invocation[0].length).trim();
  // `npm test -- test/foo.ts` passes args through the runner.
  const tokens = rest.replace(/^--\s+/, "").split(/\s+/).filter(Boolean);

  const args: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];

    // Flags never make a run targeted.
    if (t.startsWith("-")) continue;

    const redirect = t.match(REDIRECT);
    if (redirect) {
      // `2>/dev/null` carries its target and `2>&1` duplicates a descriptor;
      // only a bare `>` consumes the next token. Either way the target is a
      // sink, not a test path.
      const [, duplicateFd, attachedTarget] = redirect;
      if (!duplicateFd && !attachedTarget) i++;
      continue;
    }

    args.push(t);
  }

  return [args];
}

/** One top-level segment and the path-shaped arguments its suite invocations carry. */
export interface SegmentPathArguments {
  /** The segment text, so a caller can judge whether it is resolvable at all. */
  segment: string;
  paths: string[];
}

/**
 * Every path-shaped `bun test` argument, grouped by the segment it came from.
 *
 * Grouped rather than flat because a caller that resolves these against the
 * filesystem has to be able to skip a segment it cannot read — a command
 * substitution spans several whitespace tokens, so `$(bun scripts/x.ts)`
 * arrives as `$(bun` and `scripts/x.ts)` and a per-ARGUMENT check sees a
 * perfectly ordinary-looking path in the second. That was a live false
 * refusal, caught by this repo's own control case (#1544).
 */
export function suitePathArgumentsBySegment(command: string): SegmentPathArguments[] {
  return splitTopLevel(command).map((segment) => ({
    segment,
    paths: suiteInvocationArguments(segment).flat().filter(looksLikeTestPath),
  }));
}

/**
 * Every path-shaped argument handed to a `bun test` anywhere in this command.
 *
 * The flat reading, for a caller that does not need to resolve anything.
 */
export function suitePathArguments(command: string): string[] {
  return suitePathArgumentsBySegment(command).flatMap((s) => s.paths);
}

/**
 * The arguments that made a run unreadable to the guard: for each suite
 * invocation charged as full, the arguments holding a shell expansion
 * (`$NAME`, `${NAME}`, `$(…)`, a backtick). `bun test $T` is charged as a
 * full suite because `$T` is not demonstrably a path; the worker who wrote
 * it meant a targeted run, and learns otherwise only when the budget is spent
 * (#4637). Empty for a run that is not full, and for a bare `bun test`.
 *
 * Reads the same `suiteInvocationArguments` and `looksLikeTestPath` as
 * `isFullSuiteCommand`, so what it names is what that charged and nothing else.
 */
export function unreadableExpansionArguments(command: string): string[] {
  const named: string[] = [];
  for (const segment of splitTopLevel(command)) {
    for (const args of suiteInvocationArguments(segment)) {
      if (args.some(looksLikeTestPath)) continue;
      for (const a of args) {
        if (/[$`]/.test(a) && !named.includes(a)) named.push(a);
      }
    }
  }
  return named;
}

function segmentIsFullSuite(segment: string, depth = 0): boolean {
  return suiteInvocationArguments(segment, depth).some(
    (args) => !args.some(looksLikeTestPath),
  );
}

/**
 * Seconds a slot is protected from liveness-based reclamation.
 *
 * The slot is taken at PreToolUse, before the suite is spawned, so there is a
 * window where the slot is legitimately held and no `bun test` is in the
 * process table yet. Reclaiming inside that window would break the exact case
 * the lock exists for.
 */
const LIVENESS_GRACE_SECONDS = 25;

/** The spelling of a suite that the command line itself carries. */
const SPELLED_BUN = /(^|\/|\s)bun\s+(run\s+)?test(\s|$)/;

/** `test` or `run test` as the first arguments after argv[0]. */
const SUITE_ARGUMENTS = /^\s+(run\s+)?test(\s|$)/;

/** What one `ps` command line is. `unknown` is a reading, not a default. */
export type PsLineReading = "suite" | "not-suite" | "unknown";

/** How argv[0] is resolved to the file it actually names. Injected for tests. */
export type ExecutableResolver = (path: string) => string;

/**
 * The one place a `ps` line is judged to be a running suite (#707).
 *
 * Exported so there is exactly one binding to mutate and one thing for a
 * case to drive over a table of real command lines. `suiteLiveness` reads
 * the process table; this decides what a line means, and the two questions
 * are separable only because they are separate functions. **The orphan
 * reaper in `lib/orphan-reaper.ts` asks this same binding**, so the thing
 * that decides what keeps a slot and the thing that decides what may be
 * killed cannot drift apart — which is the whole of the #690/#707 pairing.
 *
 * ## Widening the leading boundary buys nothing, and that is still true
 *
 * `/tmp/brun test` is the documented workaround for #690, and `brun` is
 * b-r-u-n: it **does not contain `bun` at all**, so no loosening of a
 * pattern written over the string `bun` can ever match it. Measured:
 * `"brun".includes("bun")` is `false`. #727 established this and reverted
 * the widening, and nothing below re-litigates it — `SPELLED_BUN` is
 * unchanged.
 *
 * ## What is new: ask the filesystem what the executable IS
 *
 * The workaround is a SYMLINK — measured on this machine, 2026-10-21:
 * `/tmp/brun -> /opt/homebrew/bin/bun`, which `realpath`s to
 * `/opt/homebrew/Cellar/bun/<version>/bin/bun`. So the name is an evasion
 * and the identity is not. When a line's ARGUMENTS are a suite invocation
 * (`<exe> test …` or `<exe> run test …`) but argv[0] is not spelled `bun`,
 * this resolves argv[0] on disk and reads the basename of what it points
 * at. A renamed or symlinked launcher is a `suite`; a resolution that
 * cannot be taken is `unknown`.
 *
 * This is the liveness signal "that is not the process name at all" which
 * the previous revision of this comment asked for, arriving as the
 * executable's identity rather than as a heartbeat. A heartbeat was the
 * other candidate and it is not available at this layer: the slot is taken
 * by a PreToolUse hook that exits immediately, and a session running a
 * foreground suite makes no tool calls while it waits, so nothing exists
 * that could refresh the file.
 *
 * ## The two directions, and why they are not symmetric
 *
 * A resolution that fails, or an argv[0] that is not an absolute path, is
 * `unknown` — and so is a binary whose resolved basename is something else,
 * because a *copy* of bun under another name resolves to itself and no
 * cheap reading can tell it from an unrelated program called with a `test`
 * argument. The two consumers read that third state in OPPOSITE directions,
 * deliberately:
 *
 * - **Keeping a slot** needs "not positively idle", so `unknown` keeps it.
 *   Over-detection costs at most one wedged slot for a TTL. Missing a suite
 *   that IS there reclaims a live slot and lets two real suites run against
 *   a cap of one, which is the OOM condition this whole mechanism prevents.
 * - **Killing a process** needs "positively a suite", so `unknown` is never
 *   reaped. Over-detection there costs somebody else's work.
 *
 * The cost of the conservative reading is bounded and worth naming: one
 * long-lived unrelated `/usr/bin/foo test` process makes the machine read
 * `unknown`, which switches the early liveness reclaim off and leaves the
 * 420-second TTL as the only staleness rule. That is the pre-#74 behaviour,
 * not a new failure mode.
 */
export function classifyPsLine(
  line: string,
  options: { resolveExecutable?: ExecutableResolver } = {},
): PsLineReading {
  if (SPELLED_BUN.test(line)) return "suite";

  const space = line.indexOf(" ");
  if (space <= 0) return "not-suite";
  const argv0 = line.slice(0, space);
  if (!SUITE_ARGUMENTS.test(line.slice(space))) return "not-suite";

  // The arguments say "suite" and the name does not. Everything from here is
  // a question about the file on disk, which is the thing a rename cannot
  // change.
  if (!argv0.startsWith("/")) return "unknown";
  let resolved: string;
  try {
    resolved = (options.resolveExecutable ?? realpathSync)(argv0);
  } catch {
    return "unknown";
  }
  return resolved.slice(resolved.lastIndexOf("/") + 1) === "bun" ? "suite" : "unknown";
}

/**
 * `psLineIsSuite` as it has always behaved: a projection of the reading
 * above, kept because callers and cases already name it.
 *
 * It is a PROJECTION and not a second decider — there is one `classifyPsLine`
 * and this restates its answer — so a mutation of the classifier moves this
 * too, which is the property that makes the battery able to see either.
 */
export function psLineIsSuite(
  line: string,
  options: { resolveExecutable?: ExecutableResolver } = {},
): boolean {
  return classifyPsLine(line, options) === "suite";
}

/** What the machine as a whole is doing. `unknown` is a reading. */
export type SuiteLiveness = "running" | "idle" | "unknown";

export interface LivenessOptions {
  rows?: ProcessRow[];
  readRows?: () => ProcessRow[];
  resolveExecutable?: ExecutableResolver;
}

/**
 * Whether any full suite is running anywhere on this machine.
 *
 * ONLY THE `idle` CASE IS ACTED ON, deliberately. #67 established that
 * attributing bun processes to sessions is unreliable — the agentgrit suite
 * leaks ~31 dangling bun processes per run, which is why slots are files
 * rather than a process count. This does not attribute anything: a slot
 * means a running suite, so if NO suite is running at all, every slot is
 * provably false.
 *
 * `idle` is therefore a POSITIVE claim and it is made only when the whole
 * table was read and every row was classified. One unclassifiable row makes
 * the reading `unknown`, because `idle` is the only reading that lets a live
 * slot be taken away from somebody.
 */
export function suiteLiveness(options: LivenessOptions = {}): SuiteLiveness {
  let rows: ProcessRow[];
  try {
    rows = options.rows ?? (options.readRows ?? readProcessTable)();
  } catch {
    return "unknown";
  }
  let sawUnknown = false;
  for (const row of rows) {
    const reading = classifyPsLine(row.command, options);
    if (reading === "suite") return "running";
    if (reading === "unknown") sawUnknown = true;
  }
  return sawUnknown ? "unknown" : "idle";
}

/**
 * True when the machine is NOT positively idle.
 *
 * The collapse is one-sided on purpose: `unknown` reads as `true` here, so a
 * caller that only wants "may I take this slot away" gets the safe answer
 * without having to remember which way round the third state goes. A caller
 * that needs to tell `unknown` from `running` asks `suiteLiveness` — and the
 * reaper does, because the opposite collapse would kill on a guess.
 */
export function anySuiteRunning(options: LivenessOptions = {}): boolean {
  return suiteLiveness(options) !== "idle";
}

/**
 * True when no full suite is running anywhere, so every slot is provably false.
 *
 * A detector that throws means "cannot determine", which must read as "keep the
 * slots": reclaiming on an unreadable process table would let two real suites
 * run against a cap of one.
 */
function noSuiteRunningNow(options: LockOptions): boolean {
  try {
    return (options.suitesRunning ?? anySuiteRunning)() === false;
  } catch {
    return false;
  }
}

/**
 * The one staleness rule, so the acquirer and the read-only predicate cannot
 * drift apart. A prediction that disagrees with the gate is worse than no
 * prediction — it reports a deadlock the gate does not actually have.
 */
function slotIsStale(
  ageSeconds: number,
  ttlSeconds: number,
  noSuiteRunning: boolean,
): boolean {
  return (
    ageSeconds >= ttlSeconds ||
    (noSuiteRunning && ageSeconds >= LIVENESS_GRACE_SECONDS)
  );
}

/** Non-stale slot holders, newest timestamp wins. */
export function heldSlots(
  lockDir: string,
  now: number = Date.now(),
  capacity: number = DEFAULT_CAPACITY,
  ttlSeconds: number = DEFAULT_TTL_SECONDS,
): SlotHolder[] {
  const holders: SlotHolder[] = [];
  for (let i = 0; i < capacity; i++) {
    const entry = readSlot(slotPath(lockDir, i));
    if (!entry) continue;
    const ageSeconds = Math.floor((now - entry.startedAt) / 1000);
    if (ageSeconds >= ttlSeconds) continue;
    holders.push({ ...entry, ageSeconds });
  }
  return holders;
}

/**
 * Take one of the concurrency slots, or report who is holding them.
 *
 * Slots are created with O_EXCL so two sessions racing for the last slot cannot
 * both win — the loser falls through and is refused rather than silently
 * doubling the concurrency.
 */
export function acquireFullSuiteSlot(
  sessionId: string,
  options: LockOptions = {},
): AcquireResult {
  const lockDir = options.lockDir ?? defaultLockDir();
  const capacity = options.capacity ?? DEFAULT_CAPACITY;
  const ttlSeconds = options.ttlSeconds ?? DEFAULT_TTL_SECONDS;
  const now = options.now ?? Date.now();

  try {
    mkdirSync(lockDir, { recursive: true });

    // ONE SLOT IS ONE RUNNING SUITE, NOT ONE SESSION. A single session can
    // legitimately have two suites in flight: a backgrounded run plus a
    // foreground one, or two pipeline agents, which share their parent's
    // session id. Each takes its own slot, so the cap keeps counting suites.
    //
    // Both earlier attempts had the unit wrong. The original re-entrant branch
    // returned ok WITHOUT taking a slot, so A's two suites occupied one slot
    // while B took the other — three suites against a cap of two, the OOM
    // condition this exists to prevent. Replacing it with a flat refusal then
    // over-corrected: Marcus holds the slot, Quinn is refused, and the pipeline
    // reports a test failure that is really a lock collision.
    // #74: a slot leaks for a full TTL when a LATER PreToolUse hook blocks the
    // command — the tool never runs, so PostToolUse never releases. Nothing
    // tells the acquiring hook it was denied, so reconcile here instead.
    //
    // Only the zero case is used, and only after a grace period. If no suite
    // is running anywhere, every slot is provably false; within the grace
    // period the slot may simply be waiting for its own `bun` to appear. If
    // liveness cannot be determined the slots are KEPT: reclaiming on an
    // unreadable process table would let two real suites run against a cap of
    // one, which is the OOM condition this whole mechanism prevents.
    const noSuiteRunning = noSuiteRunningNow(options);

    for (let i = 0; i < capacity; i++) {
      const path = slotPath(lockDir, i);
      const entry = readSlot(path);
      const ageSeconds = entry ? Math.floor((now - entry.startedAt) / 1000) : Infinity;
      const stale = !entry || slotIsStale(ageSeconds, ttlSeconds, noSuiteRunning);

      // The worker is recorded alongside the session so the release can free
      // the suite that actually finished rather than a sibling's (#239).
      const owner = slotOwner(sessionId, options);
      const claim = JSON.stringify({ sessionId, workerId: owner, startedAt: now });

      // A corrupt file reads as `entry === null` but still occupies the name, so
      // O_EXCL would fail. Decide on the file's existence, not on parseability.
      if (stale && existsSync(path)) {
        // Reclaiming a stale slot via unlink-then-create was racy: two sessions
        // could each unlink the other's fresh claim and both believe they held
        // slot i. rename(2) is atomic, so exactly one writer survives, and the
        // read-back below tells the loser to move on.
        const tmp = `${path}.${process.pid}.${Math.random().toString(36).slice(2)}`;
        try {
          writeFileSync(tmp, claim);
          renameSync(tmp, path);
          // Compared on the OWNER, not the session: two sibling workers
          // racing for the same stale slot share a session id, so a session
          // comparison would tell both of them they had won it (#239).
          const after = readSlot(path);
          if (after && ownerOf(after) === owner) return { ok: true };
          continue;
        } catch {
          try {
            unlinkSync(tmp);
          } catch {
            // Temp file already gone.
          }
          continue;
        }
      }

      try {
        const fd = openSync(path, "wx");
        writeSync(fd, claim);
        closeSync(fd);
        return { ok: true };
      } catch {
        // Slot taken between the staleness check and the create — try the next.
      }
    }

    return { ok: false, holders: heldSlots(lockDir, now, capacity, ttlSeconds) };
  } catch {
    // The guard itself is broken. Allow the run rather than wedge the repo.
    return { ok: true, degraded: true };
  }
}

export interface GateDecision {
  allow: boolean;
  /**
   * Present when the run was allowed because it is not a run of THIS
   * repository (#510). Allowed-and-quiet would make an exemption
   * indistinguishable from a budget that was never spent, so it is named
   * here and recorded on disk.
   */
  exempt?: string;
  /** Present when refused — shown verbatim to the caller. Never silent. */
  reason?: string;
  /**
   * Present when the run was allowed only because the guard could not function.
   * Fail-open is deliberate; fail-open-and-quiet is not — an unreadable lock
   * directory would otherwise restore unlimited concurrency invisibly.
   */
  warning?: string;
}

/**
 * `key` is always a `counterKey` result — one filename-safe segment (#239).
 * Taking the key rather than the session id is what keeps the sanitising on
 * one path: a caller that passed a raw cwd here would escape the lock dir.
 */
function counterPath(lockDir: string, key: string): string {
  return join(lockDir, `rungate-test-suite-count-${key}`);
}

/**
 * Where one ship run's total is kept. A separate file from the per-worker
 * counter because they answer different questions and have different
 * lifetimes — merging them would make the run ceiling age out on the worker's
 * window, which is the defect.
 *
 * `filenameSegment` again rather than trusting the caller: `deriveRunId`
 * already sanitises, and a second caller passing a raw path here would escape
 * the lock directory.
 */
export function runCounterPath(lockDir: string, runId: string): string {
  return join(lockDir, `rungate-test-suite-runcount-${filenameSegment(runId)}`);
}

/**
 * Timestamps of the runs this session has spent, newest last.
 *
 * Three file shapes have to be read, and the difference between them matters:
 *
 *   missing          -> no runs. Genuinely nothing spent.
 *   `{"runs":[...]}` -> the current format.
 *   `2`              -> written before #73. Dated from the file's mtime, which
 *                       is when that run actually happened, so an existing
 *                       lockout ages out instead of being reset to a free
 *                       budget the moment this ships.
 *
 * Anything else is corrupt, and corrupt returns a FULL budget rather than an
 * empty one. An unreadable counter that parses as "zero runs spent" is the
 * check-that-reports-success-without-checking shape (#65, #71): a one-character
 * edit would silently disable the cap while every message still looked normal.
 *
 * Every bound below exists because the counter lives in a world-writable
 * TMPDIR and TestSuiteGuard ends in `catch { process.exit(0) }`. That catch is
 * a deliberate fail-open so a broken guard can never wedge the repo — which
 * means ANY throw in here silently removes the cap, with nothing printed.
 * Crashing is therefore the most dangerous thing this function can do, worse
 * than reading a wrong number, so it allocates nothing it has not bounded.
 * Found by the security review of b95438cf.
 */

/** Generous for the real format (~20 bytes/run); far below a memory problem. */
const MAX_COUNTER_BYTES = 64 * 1024;

/**
 * Entries kept per session. Only `maxRuns` can ever be spent; the rest is slack.
 *
 * Exported so tests derive the retention invariant rather than re-pinning the
 * number beside it — two literals that must agree are one of them going stale.
 *
 * Raised 8 → 12 on 2026-10-13 alongside the rate. The slack is now load-bearing
 * and not merely generous: at zero slack the environment clamp in
 * `resolveMaxRuns` becomes indistinguishable from the option clamp, and a
 * security property no input can observe is not a property. See
 * `DEFAULT_MAX_RUNS_PER_WORKER`.
 */
export const MAX_TRACKED_RUNS = 12;

function readRuns(path: string, maxRuns: number): number[] {
  const budget = Math.max(0, Math.min(maxRuns, MAX_TRACKED_RUNS));
  let raw: string;
  let mtimeMs: number;
  try {
    const stat = statSync(path);
    // Checked before the read, not after: the point is to not load it.
    if (stat.size > MAX_COUNTER_BYTES) {
      return Array.from({ length: budget }, () => stat.mtimeMs);
    }
    mtimeMs = stat.mtimeMs;
    raw = readFileSync(path, "utf-8").trim();
  } catch {
    return [];
  }
  if (!raw) return [];

  // Legacy: a bare integer, with no record of when those runs happened.
  // Clamped — `99999999999` is a RangeError at the allocation, not a big array.
  if (/^\d+$/.test(raw)) {
    const count = Math.min(parseInt(raw, 10) || 0, budget);
    return Array.from({ length: count }, () => mtimeMs);
  }

  try {
    const parsed = JSON.parse(raw) as { runs?: unknown };
    const runs = parsed?.runs;
    if (
      Array.isArray(runs) &&
      runs.length <= MAX_COUNTER_BYTES &&
      runs.every((t) => typeof t === "number" && Number.isFinite(t))
    ) {
      // Newest first, then trimmed: the oldest entries are the ones about to
      // expire anyway, and this keeps every later read cheap.
      return (runs as number[]).slice().sort((a, b) => a - b).slice(-MAX_TRACKED_RUNS);
    }
  } catch {
    // fall through to the fail-closed path
  }

  // Fail closed: spend the whole budget so a corrupt file blocks rather than
  // waves everything through. Dated from mtime, so it clears after one window
  // instead of wedging the session permanently.
  return Array.from({ length: budget }, () => mtimeMs);
}

/**
 * When each charged run in the counter was charged only because its path was
 * a shell expansion (#4637). A record for the refusal's wording and never an
 * input to whether a run is allowed, so an unreadable or absent field reads
 * as none and cannot open the gate.
 */
function readExpansionRuns(path: string): number[] {
  try {
    // Never load what `readRuns` refuses to: a poisoned counter stays cheap.
    if (statSync(path).size > MAX_COUNTER_BYTES) return [];
    const parsed = JSON.parse(readFileSync(path, "utf-8")) as { expansionRuns?: unknown };
    const runs = parsed?.expansionRuns;
    if (
      Array.isArray(runs) &&
      runs.length <= MAX_TRACKED_RUNS &&
      runs.every((t) => typeof t === "number" && Number.isFinite(t))
    ) {
      return runs as number[];
    }
  } catch {
    // Absent, unreadable or not JSON: no record, no extra line.
  }
  return [];
}

/** `Math.min(...xs)` throws on a large array — every element is an argument. */
function earliest(values: number[]): number | null {
  let min: number | null = null;
  for (const v of values) if (min === null || v < min) min = v;
  return min;
}

/** Plain-English wait, for a refusal that would otherwise offer no way out. */
function describeWait(ms: number): string {
  const minutes = Math.max(1, Math.ceil(ms / 60_000));
  return minutes === 1 ? "1 minute" : `${minutes} minutes`;
}

export interface GateOptions extends LockOptions {
  /** Overrides the rate. Omitted, `resolveMaxRuns` decides (env, then default). */
  maxRunsPerSession?: number;
  /** Rolling window the budget is measured over (#73). */
  budgetWindowMs?: number;
  /** Injected clock, so the window is testable without sleeping. */
  now?: number;
  /**
   * The ship run this request belongs to (#194). Absent outside a run
   * worktree, and then only the per-worker rate applies — which is exactly
   * the pre-#194 behaviour for every caller that does not know about runs.
   *
   * Derive it with `deriveRunId`.
   */
  runId?: string;
  /** Overrides the per-run ceiling. Tests only; there is no environment path. */
  maxRunsPerPipeline?: number;
  /**
   * The working directory the command will run in (#510). Used to decide
   * whether this is a run of the guarded repository or of a scratch tree
   * somewhere else. Absent means UNKNOWN, which is charged — the budget
   * fails closed, as the rest of this module does.
   */
  cwd?: string;
  /** Injected scope, so a test need not build a git repository to drive it. */
  scope?: RunScope;
}

/**
 * Whose suite this is.
 *
 * - `project` — a tree of the repository this guard belongs to, including
 *   every one of its worktrees. Charged.
 * - `scratch` — a directory that EXISTS and is not part of it: a `git
 *   archive` export under /tmp, a fixture repo a test just created, another
 *   checkout entirely. Not charged.
 * - `unknown` — the question could not be answered: no cwd, a path that is
 *   not there, a git that would not run. Charged, because a guard that opens
 *   on an error is the shape this repo keeps finding.
 *
 * The line between the last two is "I looked and it is not this repository"
 * against "I could not look". A `git archive` export has no `.git` and is
 * the case that filed #510, so a git-less directory must be scratch — but
 * only once something has confirmed the directory is really there.
 */
export type RunScope = "project" | "scratch" | "unknown";

/** The guarded repository's shared git directory, resolved once. */
function projectCommonDir(): string | null {
  try {
    const out = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
      cwd: join(import.meta.dir, ".."),
      encoding: "utf-8",
      timeout: 10_000,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return realpathSync(out.trim());
  } catch {
    return null;
  }
}

/**
 * Is this working directory part of the repository the guard is installed in?
 *
 * The comparison is the **shared git directory**, not the path: all 110
 * worktrees of this repository answer with one `.git`, and they are all real
 * runs that must be charged. A `git archive` export has no `.git` at all, and
 * a fixture built by `git init` has its own — both scratch.
 *
 * ## Why this is not a /tmp denylist
 *
 * A path prefix is a detector narrower than what it detects: a reviewer's
 * probe under `~/scratch` would be charged, and a real checkout under /tmp
 * would be exempt. The question is "whose suite is this", and git already
 * answers it exactly.
 */
export function runScope(cwd: string | undefined, projectDir?: string | null): RunScope {
  if (!cwd) return "unknown";
  try {
    if (!statSync(cwd).isDirectory()) return "unknown";
  } catch {
    return "unknown";
  }
  const project = projectDir === undefined ? projectCommonDir() : projectDir;
  if (project === null) return "unknown";
  try {
    const out = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
      cwd,
      encoding: "utf-8",
      timeout: 10_000,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return realpathSync(out.trim()) === project ? "project" : "scratch";
  } catch {
    // The directory is there and git will not claim it: not a repository at
    // all, which is what a `git archive` export is. Not a run of the guarded
    // project, and charging it is the thing #510 is about.
    return "scratch";
  }
}

/** Where exempted runs are recorded, so the exemption is auditable. */
export function scratchRunsPath(lockDir: string): string {
  return join(lockDir, "full-suite.scratch-runs.json");
}

/**
 * Record an exempted run. Best-effort, like the budget counter — but it is
 * the only trace an exemption leaves, so losing it costs visibility rather
 * than enforcement.
 */
function recordScratchRun(lockDir: string, now: number, cwd: string | undefined): void {
  try {
    const path = scratchRunsPath(lockDir);
    let runs: Array<{ at: number; cwd: string }> = [];
    try {
      const parsed = JSON.parse(readFileSync(path, "utf-8"));
      if (Array.isArray(parsed?.runs)) runs = parsed.runs;
    } catch {
      // An unreadable or absent log starts a new one. This file is a record,
      // never an input to a decision, so a lost entry cannot open a gate.
    }
    runs.push({ at: now, cwd: cwd ?? "" });
    writeFileSync(path, JSON.stringify({ runs: runs.slice(-200) }));
  } catch {
    // Recording must never be able to block a run it is not guarding.
  }
}

interface BudgetView {
  /** In-window runs, oldest first — what a new run is appended to. */
  recent: number[];
  /** The DIR-L29 refusal, present only when the budget is spent. */
  refusal?: GateDecision;
}

/** The per-worker view: the budget plus what the warning and the refusal say about shell expansions (#4637). */
interface WorkerBudgetView extends BudgetView {
  /** The in-window runs charged only for an unreadable shell-expansion path. */
  expansionRecent: number[];
  /** The cap this view was read against, for a warning that says `n/cap`. */
  maxRuns: number;
}

/**
 * What this session has spent inside the rolling window, and whether that is
 * already too much.
 *
 * The window arithmetic lives here and nowhere else. Two copies of it — one
 * that decides and one that reports — is how a predicate starts telling people
 * something the gate does not do.
 */
function budgetView(sessionId: string, options: GateOptions): WorkerBudgetView {
  const lockDir = options.lockDir ?? defaultLockDir();
  const maxRuns = resolveMaxRuns(options.maxRunsPerSession);
  const windowMs = options.budgetWindowMs ?? DEFAULT_BUDGET_WINDOW_MS;
  const now = options.now ?? Date.now();

  // Runs older than the window are forgotten, which is the whole of #73: the
  // budget is a rate limit again rather than a lifetime total.
  const path = counterPath(lockDir, counterKey(sessionId, options));
  const recent = readRuns(path, maxRuns).filter((t) => t > now - windowMs);
  const expansionRecent = readExpansionRuns(path).filter((t) => t > now - windowMs);
  if (recent.length < maxRuns) return { recent, expansionRecent, maxRuns };

  const oldest = earliest(recent);
  // `recent` is empty only when maxRuns is 0 — a configured stop, with no run
  // to wait for. Saying "frees up in Infinity minutes" taught people to stop
  // reading the refusal.
  const when =
    oldest === null
      ? "Full suite runs are disabled for this session (budget 0)."
      : `One run frees up in ${describeWait(oldest + windowMs - now)}.`;
  const expansionLine =
    expansionRecent.length > 0
      ? `\n${expansionRecent.length} of those ${recent.length} runs were charged only because ` +
        `the test path was in a shell variable or expansion (\`bun test $T\`), which the guard ` +
        `cannot read: spell the path literally and it is not charged.`
      : "";
  return {
    recent,
    expansionRecent,
    maxRuns,
    refusal: {
      allow: false,
      reason:
        `DIR-L29: Full test suite limit reached (${recent.length}/${maxRuns}) in the last ` +
        `${describeWait(windowMs)}. ${when}` +
        expansionLine +
        `\nUse targeted tests until then:\n  bun test test/specific-file.test.ts\n` +
        `Full suite runs cost ~190s and ~5.4 GB each.`,
    },
  };
}

/**
 * What this SHIP RUN has spent in total, and whether that is already too much.
 *
 * No window on purpose (#194). All four measured runs outlasted the 30-minute
 * per-worker window — 30, 32, 34 and 41 minutes — so that window reset
 * mid-run every time and could not bound a run by construction. The run id
 * bounds this one instead: a new run is a new id and a fresh ceiling.
 *
 * `RUN_COUNTER_MAX_AGE_MS` is garbage collection, not a rate window. Without
 * it an abandoned id's counter would sit in the lock directory forever, and a
 * corrupt one would wedge that id permanently rather than for one day.
 */
function pipelineBudgetView(options: GateOptions): BudgetView {
  const runId = options.runId;
  if (!runId) return { recent: [] };

  const lockDir = options.lockDir ?? defaultLockDir();
  const maxRuns = Math.max(
    0,
    Math.min(options.maxRunsPerPipeline ?? DEFAULT_MAX_RUNS_PER_PIPELINE, MAX_TRACKED_RUNS),
  );
  const now = options.now ?? Date.now();

  const recent = readRuns(runCounterPath(lockDir, runId), maxRuns)
    .filter((t) => t > now - RUN_COUNTER_MAX_AGE_MS);
  if (recent.length < maxRuns) return { recent };

  return {
    recent,
    refusal: {
      allow: false,
      reason:
        `DIR-L29: ship run ${runId} has spent its full-suite budget ` +
        `(${recent.length}/${maxRuns} for the whole run, across every agent in it).\n` +
        `This is a per-RUN ceiling with no window — it does not age out, because ` +
        `the per-worker window is shorter than a run and could not bound one (#194).\n` +
        `Use targeted tests:\n  bun test test/specific-file.test.ts\n` +
        `If the run genuinely needs another full reading of the tree, say so to the ` +
        `caller rather than waiting — nothing will free up.`,
    },
  };
}

/** The "no slot for you" refusal, worded for whoever is holding them. */
function concurrencyRefusal(
  sessionId: string,
  holders: SlotHolder[],
): GateDecision {
  const self = holders.find((h) => h.sessionId === sessionId);
  if (self) {
    return {
      allow: false,
      reason:
        `Every full-suite slot is in use and one of them is yours ` +
        `(started ${self.ageSeconds}s ago).\n` +
        `A slot is one running suite, not one session — a backgrounded suite keeps its ` +
        `slot until it finishes or the ${DEFAULT_TTL_SECONDS}s TTL expires.\n` +
        `Wait for it, or run targeted tests now:\n  bun test test/specific-file.test.ts`,
    };
  }
  const who = holders.map((h) => `${h.sessionId} (${h.ageSeconds}s)`).join(", ");
  return {
    allow: false,
    reason:
      `Another full test suite is already running: ${who}.\n` +
      `Concurrent full suites exhausted the VM compressor and rebooted this machine on 2026-10-05 ` +
      `(one suite peaks at ~5.4 GB across 33 processes).\n` +
      `Wait for it to finish, or run targeted tests now:\n  bun test test/specific-file.test.ts`,
  };
}

/**
 * Would this command be allowed right now? Answers without changing the answer.
 *
 * `evaluateFullSuiteRequest` reads as a predicate and behaves as a transaction:
 * it takes one of two machine-wide slots and spends a unit of the DIR-L29
 * budget. On 2026-10-05 a three-call diagnostic that only wanted the verdict
 * took both slots, and every other session was refused by a message naming two
 * holders that were running nothing (#103).
 *
 * This reads the same slot files and the same counter — it must, or it would be
 * answering about a different world — but it writes nothing and creates
 * nothing. Both verdicts come from the same `budgetView`, `slotIsStale` and
 * refusal builders the gate uses, so the prediction cannot drift from the act.
 *
 * It is a prediction, not a reservation: between asking and running, another
 * session may take the last slot. Callers that intend to RUN must still call
 * `evaluateFullSuiteRequest`, which re-checks atomically.
 */
export function wouldAllowFullSuite(
  sessionId: string,
  command: string,
  options: GateOptions = {},
): GateDecision {
  if (!isFullSuiteCommand(command)) return { allow: true };

  const budget = budgetView(sessionId, options);
  if (budget.refusal) return budget.refusal;

  // After the per-worker rate, so that check's behaviour is unchanged and a
  // run refused by it does not also spend the run ceiling (#194).
  const pipeline = pipelineBudgetView(options);
  if (pipeline.refusal) return pipeline.refusal;

  const lockDir = options.lockDir ?? defaultLockDir();
  const capacity = options.capacity ?? DEFAULT_CAPACITY;
  const ttlSeconds = options.ttlSeconds ?? DEFAULT_TTL_SECONDS;
  const now = options.now ?? Date.now();

  // The slots the acquirer would refuse to overwrite: present, parseable, and
  // neither past the TTL nor provably dead.
  const noSuiteRunning = noSuiteRunningNow(options);
  const holders = heldSlots(lockDir, now, capacity, ttlSeconds).filter(
    (h) => !slotIsStale(h.ageSeconds, ttlSeconds, noSuiteRunning),
  );
  if (holders.length >= capacity) return concurrencyRefusal(sessionId, holders);

  return { allow: true };
}

/**
 * The whole gate: per-session budget (DIR-L29) then cross-session concurrency.
 *
 * Order is deliberate. The per-session cap is checked first so its behaviour is
 * unchanged, and a run refused by either check does not consume the other's
 * budget. Both checks are `wouldAllowFullSuite`; what this adds is the
 * side effects — claiming a slot and spending a unit of budget.
 */
export function evaluateFullSuiteRequest(
  sessionId: string,
  command: string,
  options: GateOptions = {},
): GateDecision {
  // Targeted runs are neither capped nor counted, so there is nothing to
  // spend. Asked FIRST, because the scope question below costs a subprocess
  // and the overwhelming majority of Bash commands are not suites at all.
  if (!isFullSuiteCommand(command)) return { allow: true };

  const lockDir = options.lockDir ?? defaultLockDir();
  const now = options.now ?? Date.now();

  // A full suite of somebody else's tree is not this repository's suite
  // (#510). A reviewer's mutation probe on a `git archive` export is twenty
  // tests and under a second, and charging it against a budget sized for a
  // 400-second 12,000-test run made careful review the thing the guard
  // rationed. Scope is decided here and only here: `wouldAllowFullSuite`
  // below must not answer the same question, or there would be two deciders
  // and no behavioural test could tell them apart.
  //
  // It exempts the BUDGET and not the concurrency slot, and the distinction
  // is the whole of the design. The budget is a rate — the wrong unit for a
  // one-second probe. The slot is simultaneity, which is what rebooted the
  // machine in #67, and a scratch tree can be a full clone. Two further
  // reasons it must not skip the slot: `TestSuiteRelease` releases on the
  // same `isFullSuiteCommand` predicate with no notion of scope, so an
  // acquire this side skipped would free a slot somebody else is holding;
  // and "cd into /tmp to escape the cap" would be a bypass anyone could
  // reach for.
  const scope = options.scope ?? runScope(options.cwd);

  const predicted = scope === "scratch" ? { allow: true } : wouldAllowFullSuite(sessionId, command, options);
  if (!predicted.allow) return predicted;

  // The prediction above is advisory; this is the atomic claim. Another session
  // can take the last slot in between, and then the acquirer's answer wins.
  const slot = acquireFullSuiteSlot(sessionId, options);
  if (!slot.ok) return concurrencyRefusal(sessionId, slot.holders ?? []);

  if (scope === "scratch") {
    recordScratchRun(lockDir, now, options.cwd);
    return {
      allow: true,
      exempt:
        `not a run of this repository (${options.cwd ?? "unknown cwd"}), so it is not charged ` +
        `against DIR-L29 — recorded in ${scratchRunsPath(lockDir)}. It still holds a ` +
        `concurrency slot, which is what the cap is actually for.`,
      ...(slot.degraded ? { warning: degradedWarning(lockDir) } : {}),
    };
  }

  // A run charged as full only because its path is a shell expansion (#4637).
  const expansionArgs = unreadableExpansionArguments(command);
  let expansionWarning: string | undefined;

  try {
    // Only the in-window runs are carried forward, and never more than the
    // tracked maximum, so neither a long session nor a poisoned file can leave
    // an expensive read behind.
    const view = budgetView(sessionId, options);
    const runs = [...view.recent, now].slice(-MAX_TRACKED_RUNS);
    const expansionRuns = (
      expansionArgs.length > 0 ? [...view.expansionRecent, now] : view.expansionRecent
    ).slice(-MAX_TRACKED_RUNS);
    writeFileSync(
      counterPath(lockDir, counterKey(sessionId, options)),
      JSON.stringify(expansionRuns.length > 0 ? { runs, expansionRuns } : { runs }),
    );
    // After the write, so the warning never claims a charge the counter lost.
    if (expansionArgs.length > 0) {
      expansionWarning =
        `This test run was charged as a full suite (${runs.length}/${view.maxRuns} of DIR-L29) ` +
        `because the guard cannot read a path from ${expansionArgs.join(", ")}: a shell ` +
        `expansion is not demonstrably a path. Spell the test path literally ` +
        `(\`bun test test/unit/x.test.ts\`) and the run is not charged.`;
    }
    if (options.runId) {
      const runRuns = [...pipelineBudgetView(options).recent, now].slice(-MAX_TRACKED_RUNS);
      writeFileSync(runCounterPath(lockDir, options.runId), JSON.stringify({ runs: runRuns }));
    }
  } catch {
    // Budget tracking is best-effort; the concurrency slot is the real guard.
  }

  const warnings = [
    ...(slot.degraded ? [degradedWarning(lockDir)] : []),
    ...(expansionWarning ? [expansionWarning] : []),
  ];
  if (warnings.length > 0) return { allow: true, warning: warnings.join("\n") };
  return { allow: true };
}

/** One wording for the degraded case, so the two exits cannot drift apart. */
function degradedWarning(lockDir: string): string {
  return (
    `Concurrency guard DEGRADED — lock directory ${lockDir} is unusable, so this run ` +
    `was allowed without taking a slot. The cap is not being enforced right now. ` +
    `Check with other sessions before starting a full suite.`
  );
}

/**
 * Give up ONE slot for a finished suite. Releasing one you do not hold is a no-op.
 *
 * Exactly one, not all of them: a session may hold several slots, one per
 * running suite, and only the suite that just finished is done. Freeing every
 * slot the session owns would hand back capacity that is still in use — which
 * is the same over-count that caused the original three-concurrent-suite bug.
 *
 * The newest slot is the one released, since the run that just finished is the
 * most recent acquisition. When that guess is wrong the identity of the freed
 * slot differs but the count does not, and the count is what the cap enforces.
 */
export function releaseFullSuiteSlot(
  sessionId: string,
  options: LockOptions = {},
): void {
  const lockDir = options.lockDir ?? defaultLockDir();
  const capacity = options.capacity ?? DEFAULT_CAPACITY;

  // Ownership is the WORKER's when one is given (#239): two sibling agents
  // share a session id, so a session match would let the first to finish free
  // the slot its sibling's suite is still using. Falls back to the session id
  // for callers and slot files that predate workers.
  const owner = slotOwner(sessionId, options);

  let newestPath: string | null = null;
  let newestStartedAt = -Infinity;

  for (let i = 0; i < capacity; i++) {
    const path = slotPath(lockDir, i);
    const entry = readSlot(path);
    if (!entry || ownerOf(entry) !== owner) continue;
    if (entry.startedAt > newestStartedAt) {
      newestStartedAt = entry.startedAt;
      newestPath = path;
    }
  }

  if (!newestPath) return;
  try {
    unlinkSync(newestPath);
  } catch {
    // Already gone, or reclaimed by the TTL — either way nothing is held.
  }
}
