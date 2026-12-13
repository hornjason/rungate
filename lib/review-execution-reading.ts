/**
 * What did the review run actually DO? (#732 AC-1, AC-2)
 *
 * Both runs on #732's table concluded **success** having posted nothing. The
 * job had no way to notice: `claude-code-action` sets `conclusion: success`
 * when the CLI exits zero, and a CLI that produced no tool calls and no
 * comments exits zero. `0`, `{}`, `null` and `SKIP` are indistinguishable from
 * success — `.claude/rules/config-access.md` — and so is a review that
 * produced no output. `UNMEASURED` is the only reading that is not.
 *
 * Two facts, deliberately separate, because they can disagree and the
 * disagreement is the interesting case:
 *
 * - **tool calls** — what the agent did, read from the action's
 *   `execution_file` (`claude-execution-output.json`, a JSON array of SDK
 *   messages; a tool call is a `tool_use` content block on an assistant
 *   message). Zero is AC-2: the agent executed nothing, so whatever it
 *   concluded it concluded from nothing.
 * - **reviews THIS RUN added** — what GitHub holds after, minus what it held
 *   before, counted by the caller against the API. Zero is AC-1: nobody can
 *   read this run's review.
 *
 * **A DELTA, and not a total, and that is not a refinement.** The first live
 * dispatch of the fixed workflow posted one review on PR #746. A total would
 * then have read `1` for every subsequent run of that PR forever — including
 * a run that posted nothing, which is the exact state #732 is about. A
 * cumulative count makes the second run of any reviewed PR unfalsifiable, so
 * the before-count is taken before the agent starts and the reading is the
 * difference.
 *
 * These are not two deciders answering one question
 * (`.claude/rules/checks-must-be-able-to-fail.md`, fourth shape). An agent
 * that called the posting tool and had the API reject it has a non-zero tool
 * count and a zero review count, and that run is a different defect from one
 * that never tried. Folding them into one boolean would lose exactly that.
 *
 * ## The run's own table could not answer AC-2, which is why this exists
 *
 * #732's "tool calls of any kind: 0" is not readable from either run's log.
 * The action prints `Running Claude Code via SDK (full output hidden for
 * security)` and the JSON result block carries `num_turns`,
 * `permission_denials_count` and `total_cost_usd` and no per-tool record.
 * `num_turns: 13` with 4 denials is in fact evidence the agent WAS attempting
 * tool calls. The execution file is where the answer lives, and nothing was
 * reading it.
 *
 * ## One exit constant
 *
 * `scripts/read-review-execution.ts` routes its only refusal through
 * `REVIEW_UNMEASURED_EXIT`, declared once here, so a test can build a mutant
 * with it set to `0` and watch the refusal stop happening. A later branch that
 * inlines `process.exit(1)` would bypass the mutation and the case would go
 * green having witnessed nothing.
 */

import { posix } from "node:path";

/** The single non-zero exit a review reading refuses with. */
export const REVIEW_UNMEASURED_EXIT = 1;

export type ReviewUnmeasuredReason =
  | "EXECUTION_FILE_ABSENT"
  | "EXECUTION_FILE_UNREADABLE"
  | "NO_TOOL_CALLS"
  | "NO_REVIEW_POSTED"
  | "REVIEW_COUNT_UNAVAILABLE"
  | "DIFF_TRUNCATED"
  | "DIFF_SCOPE_UNAVAILABLE";

/**
 * How much of the pull request's diff reached the agent WHOLE, counted in
 * files (#1934). The script that chose the subject and reported both numbers
 * was deleted in #2651 with CRC-M18 (ADR-025), and nothing produces them now;
 * this module still decides what they mean when a caller passes them.
 */
export type DiffScope = { filesRead: number; filesSeen: number };

export type ReviewExecutionReading = {
  reading: "MEASURED" | "UNMEASURED";
  /** `null` when the execution file could not be read at all. */
  toolCalls: number | null;
  /** Tool calls by tool name, for the annotation — "which door" needs names. */
  toolCallsByName: Record<string, number>;
  /** Reviews this run ADDED — after minus before. `null` when either
   * count could not be taken. */
  reviewsPosted: number | null;
  /** The scope the agent was handed, or `null` when none was reported. */
  diffScope: DiffScope | null;
  reasons: ReviewUnmeasuredReason[];
  /** One sentence per reason, in the same order. */
  detail: string[];
};

export type ReviewExecutionInput = {
  /** The contents of `claude-execution-output.json`, or `null` if absent. */
  executionFileRaw: string | null;
  /** Reviews this run ADDED — the PR's review count after the run minus its
   * count before it, or `null` when either could not be taken. A TOTAL would
   * make the second run of any reviewed PR unfalsifiable. */
  reviewsPosted: number | null;
  /**
   * Files whose whole diff reached the agent, of the files in the pull
   * request, or `null` when the gather step reported no count (#1934).
   */
  diffScope: DiffScope | null;
};

function countToolUses(raw: string): Record<string, number> | null {
  const calls = toolUses(raw);
  if (calls === null) return null;
  const byName: Record<string, number> = {};
  for (const { name } of calls) byName[name] = (byName[name] ?? 0) + 1;
  return byName;
}

/**
 * The one decider. `reading` and `reasons` are both projections of the same
 * list computed here and nowhere else, so they cannot disagree.
 */
export function reviewExecutionReading(input: ReviewExecutionInput): ReviewExecutionReading {
  const reasons: ReviewUnmeasuredReason[] = [];
  const detail: string[] = [];
  const add = (reason: ReviewUnmeasuredReason, why: string) => {
    reasons.push(reason);
    detail.push(why);
  };

  let toolCallsByName: Record<string, number> = {};
  let toolCalls: number | null = null;

  if (input.executionFileRaw === null) {
    add(
      "EXECUTION_FILE_ABSENT",
      "the action produced no execution_file, so nothing can say what the run did",
    );
  } else {
    const byName = countToolUses(input.executionFileRaw);
    if (byName === null) {
      add(
        "EXECUTION_FILE_UNREADABLE",
        "the execution file is not a JSON array of SDK messages — a reading that could not be " +
          "taken is not a reading that passed",
      );
    } else {
      toolCallsByName = byName;
      toolCalls = Object.values(byName).reduce((a, b) => a + b, 0);
      if (toolCalls === 0) {
        add(
          "NO_TOOL_CALLS",
          "the agent made zero tool calls of any kind: it executed nothing, so whatever it " +
            "concluded it concluded from nothing (AC-2)",
        );
      }
    }
  }

  if (input.reviewsPosted === null) {
    add(
      "REVIEW_COUNT_UNAVAILABLE",
      "the pull request's review count could not be taken before or after the run, so 'this " +
        "run posted a review' is unestablished rather than false",
    );
  } else if (input.reviewsPosted === 0) {
    add(
      "NO_REVIEW_POSTED",
      "this run added no review to the pull request: a review nobody can read is " +
        "indistinguishable from one that found nothing (AC-1)",
    );
  }

  // #1934. A diff over the budget is handed over whole files at a time, and
  // a review of SOME files whole, with its scope stated, is a reading: the
  // report and the script's warning say which part. A review of NO file
  // whole is the byte cut, and it stays UNMEASURED — a partial review
  // reported as a clean one is #732 in miniature. An unreported scope is
  // UNMEASURED too, never read as whole.
  const scope = input.diffScope;
  if (
    scope === null ||
    !Number.isInteger(scope.filesRead) ||
    !Number.isInteger(scope.filesSeen) ||
    scope.filesRead < 0 ||
    scope.filesRead > scope.filesSeen
  ) {
    add(
      "DIFF_SCOPE_UNAVAILABLE",
      "the gather step reported no usable count of the files the agent was handed, so what it " +
        "reviewed is unestablished rather than whole",
    );
  } else if (scope.filesRead === 0 && scope.filesSeen > 0) {
    add(
      "DIFF_TRUNCATED",
      "not one file's whole diff fitted the budget, so the agent was handed a byte cut and no file " +
        "was looked at whole — a partial review reported as a clean one is the same defect in miniature",
    );
  }

  return {
    reading: reasons.length === 0 ? "MEASURED" : "UNMEASURED",
    toolCalls,
    toolCallsByName,
    reviewsPosted: input.reviewsPosted,
    diffScope: input.diffScope,
    reasons,
    detail,
  };
}

/** The annotation body. Named reasons, named counts — a warning that does not
 * say what was missing is a warning nobody can act on. */
export function reviewReadingReport(r: ReviewExecutionReading): string {
  const calls =
    r.toolCalls === null
      ? "tool calls: UNREADABLE"
      : `tool calls: ${r.toolCalls}` +
        (r.toolCalls > 0
          ? ` (${Object.entries(r.toolCallsByName)
              .map(([n, c]) => `${n}×${c}`)
              .join(", ")})`
          : "");
  const reviews =
    r.reviewsPosted === null
      ? "reviews added by this run: UNCOUNTED"
      : `reviews added by this run: ${r.reviewsPosted}`;
  const head = `${r.reading} — ${calls}; ${reviews}`;
  if (r.reading === "MEASURED") return head;
  return [head, ...r.reasons.map((reason, i) => `  ${reason}: ${r.detail[i]}`)].join("\n");
}

/**
 * What a narrowed round READ, path by path, against what it was allowed to
 * read (#3213).
 *
 * `countToolUses` answers *how many* calls of each name. That cannot say
 * whether the reviewer kept to `review_scope=diff`: the word is written by
 * the carry step (#1600) and the reviewer is asked to honour it, and #1533
 * measured it reading whole files under a prompt that told it not to. This
 * takes each call's TARGET out of the transcript and sorts it.
 *
 * - **In scope**: a checkout path that is a changed file, a file a carried
 *   finding names (the prompt puts those in scope whatever the diff
 *   touches), or a conventions file the prompt names on every round.
 * - **Outside scope**: any other checkout path a `Read` or `Grep` reached.
 *   A `Grep` with no `path`, or one aimed at the checkout's root or any
 *   directory above it, searches the whole checkout and is recorded as `.`;
 *   one whose path is a directory inside it is recorded as that directory.
 *   A search reads the contents of every file it reaches to decide what to
 *   return, whatever its output mode returns, so it is held to the same
 *   scope as a read.
 * - **The job's own inputs**: a path under one of `inputDirs`, the
 *   directory the job hands the reviewer its carry file, intent and
 *   changed-file list in. The reviewer reads those every round, so such a
 *   read says nothing about the scope either way. Counted in
 *   `outsideCheckout`, not judged (#3253).
 * - **Elsewhere outside the checkout**: any other path on the runner. Until
 *   #3253 these were neutral too, and a round that read a changed file and
 *   `/home/runner/.ssh/config` read CONFINED. It is a file the round was not
 *   told it could read, so it is outside the scope, by absolute path. A
 *   `Read` of the checkout's root or a directory above it is not one: it
 *   reads no file, and is counted with the inputs.
 * - **Names only**: `Glob` returns file names and no contents, so one aimed
 *   inside the checkout or under an input directory is counted, not judged.
 *   One aimed anywhere else — elsewhere on the runner, or above the
 *   checkout, where it reaches beyond it — listed a directory the round was
 *   not told it could look in, so it is outside the scope by absolute path
 *   (PR #3279 review).
 * - `Write` and `TodoWrite` read nothing.
 * - **Unresolved**: any other tool, a `Read`/`Grep`/`Glob` whose target is
 *   not a string, or a `Glob` whose pattern is absolute or climbs with `..`,
 *   which its path cannot place. Its reach cannot be read.
 * - **Refused** (#3673): a call whose `tool_use_id` the result message lists
 *   in `permission_denials`. It read nothing, so it is counted apart and
 *   sorted into none of the above.
 *
 * The outcome errs toward NOT confined, because the two errors cost
 * different amounts: a false WIDENED sends someone to read a transcript; a
 * false CONFINED is read as *the reviewer reads less now*, which is the
 * claim nobody has observed. So a definite outside read is WIDENED even
 * beside an unresolved call; an unresolved call with nothing outside is
 * UNMEASURED; and a round that read no file in scope is UNMEASURED rather
 * than vacuously confined.
 */
export type ScopeReadsOutcome = "CONFINED" | "WIDENED" | "UNMEASURED";

export type ScopeReadsUnmeasuredReason =
  | "EXECUTION_FILE_ABSENT"
  | "EXECUTION_FILE_UNREADABLE"
  | "NO_CHANGED_FILES"
  | "CHECKOUT_ROOT_UNUSABLE"
  | "UNRESOLVED_CALL"
  | "NO_READ_IN_SCOPE";

/**
 * Why a reading call was left unresolved (#4145): the tool is not one the
 * reader sorts, the target is not a non-empty string, or a Glob's own path or
 * pattern cannot be placed in the checkout.
 */
export type UnresolvedCallRule =
  | "UNKNOWN_TOOL"
  | "NON_STRING_TARGET"
  | "GLOB_PATH_NOT_STRING"
  | "GLOB_PATTERN_UNRESOLVABLE";

export type ScopeReadsInput = {
  /** The contents of `claude-execution-output.json`, or `null` if absent. */
  executionFileRaw: string | null;
  /** The absolute path the reviewer's checkout was at. */
  checkoutRoot: string;
  /** Checkout-relative paths from `ai-review-changed-files.txt`, or `null`. */
  changedFiles: readonly string[] | null;
  /** Checkout-relative paths the carried findings name. */
  carriedFiles: readonly string[];
  /** Checkout-relative paths the prompt tells the reviewer to read every round. */
  conventionFiles: readonly string[];
  /**
   * Absolute directories holding the job's own inputs (#3253). A read under
   * one is neutral; any other read outside the checkout is outside the scope.
   * An empty, relative or root entry, or one holding the checkout, admits
   * nothing.
   */
  inputDirs: readonly string[];
};

export type ScopeReadsReading = {
  outcome: ScopeReadsOutcome;
  /** Distinct in-scope checkout paths read, sorted. */
  inScope: string[];
  /** Distinct (tool, path) pairs outside the scope, sorted by path: a
   * checkout-relative path, or an absolute one outside the checkout. */
  outsideScope: Array<{ tool: string; path: string }>;
  /** Reads under the job's inputs, and `Read`s of the root or above it. */
  outsideCheckout: number;
  namesOnly: number;
  unresolved: number;
  /** Each distinct (tool, rule) pair behind `unresolved` (#4145), sorted by
   * tool then rule: which tool the reader could not sort, and why. Empty when
   * no call was unresolved, and when no transcript was read at all. */
  unresolvedCalls: Array<{ tool: string; rule: UnresolvedCallRule }>;
  /** Reading calls the runtime refused (#3673): attempted, never performed,
   * so sorted nowhere else. null when no transcript was read at all. */
  denied: number | null;
  /** Why the reading is UNMEASURED; empty otherwise. */
  reasons: ScopeReadsUnmeasuredReason[];
};

const NON_READING_TOOLS = new Set(["Write", "TodoWrite"]);

/** Every `tool_use` block on every message, in order — the one parser of the
 * execution file, which both the census and the scope reading read. */
function toolUses(raw: string): Array<{ id: string | null; name: string; input: Record<string, unknown> }> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  const calls: Array<{ id: string | null; name: string; input: Record<string, unknown> }> = [];
  for (const message of parsed) {
    const content = (message as { message?: { content?: unknown } })?.message?.content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      const b = block as { type?: unknown; name?: unknown; input?: unknown; id?: unknown };
      if (b?.type !== "tool_use") continue;
      const input = typeof b.input === "object" && b.input !== null ? (b.input as Record<string, unknown>) : {};
      calls.push({ id: typeof b.id === "string" ? b.id : null, name: typeof b.name === "string" ? b.name : "<unnamed>", input });
    }
  }
  return calls;
}

/** The `tool_use_id`s the action's result message lists in `permission_denials`
 * (#3673): the calls the runtime refused. A transcript with no result message,
 * or a list that is not an array, names none, so every call reads as made. */
function deniedCallIds(raw: string): Set<string> {
  const ids = new Set<string>();
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return ids;
  }
  if (!Array.isArray(parsed)) return ids;
  for (const message of parsed) {
    const m = message as { type?: unknown; permission_denials?: unknown };
    if (m?.type !== "result" || !Array.isArray(m.permission_denials)) continue;
    for (const d of m.permission_denials) {
      const id = (d as { tool_use_id?: unknown } | null)?.tool_use_id;
      if (typeof id === "string") ids.add(id);
    }
  }
  return ids;
}

/** The `tool_use_id`s whose `tool_result` block carries `is_error: true`
 * (#3693): the calls the runtime answered with an error. Only the boolean
 * `true` counts; a string, a number or a missing flag names none. */
function erroredResultIds(raw: string): Set<string> {
  const ids = new Set<string>();
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return ids;
  }
  if (!Array.isArray(parsed)) return ids;
  for (const message of parsed) {
    const content = (message as { message?: { content?: unknown } })?.message?.content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      const b = block as { type?: unknown; tool_use_id?: unknown; is_error?: unknown };
      if (b?.type === "tool_result" && b.is_error === true && typeof b.tool_use_id === "string") ids.add(b.tool_use_id);
    }
  }
  return ids;
}

/** The checkout-relative form of `target`, `"."` for the root itself,
 * `"above"` for a directory the checkout sits inside, or `null` when it lies
 * elsewhere outside the checkout. */
function checkoutRelative(root: string, target: string): string | "above" | null {
  const abs = posix.resolve(root, target);
  if (abs === root) return ".";
  if (abs.startsWith(`${root}/`)) return abs.slice(root.length + 1);
  return root.startsWith(abs === "/" ? "/" : `${abs}/`) ? "above" : null;
}

export function scopeReadsReading(input: ScopeReadsInput): ScopeReadsReading {
  const empty = (reason: ScopeReadsUnmeasuredReason): ScopeReadsReading => ({
    outcome: "UNMEASURED",
    inScope: [],
    outsideScope: [],
    outsideCheckout: 0,
    namesOnly: 0,
    unresolved: 0,
    unresolvedCalls: [],
    denied: null,
    reasons: [reason],
  });
  if (input.executionFileRaw === null) return empty("EXECUTION_FILE_ABSENT");
  const calls = toolUses(input.executionFileRaw);
  if (calls === null) return empty("EXECUTION_FILE_UNREADABLE");
  if (input.changedFiles === null || input.changedFiles.length === 0) return empty("NO_CHANGED_FILES");
  if (!posix.isAbsolute(input.checkoutRoot)) return empty("CHECKOUT_ROOT_UNUSABLE");
  const root = posix.resolve(input.checkoutRoot);

  // A scope entry names a FILE. An empty line, a directory spelled with a
  // trailing slash, or anything that resolves to the root or outside the
  // checkout would widen the scope to whatever it contains, so it admits
  // nothing.
  const allowed = new Set<string>();
  for (const p of [...input.changedFiles, ...input.carriedFiles, ...input.conventionFiles]) {
    if (p.trim() === "" || p.endsWith("/")) continue;
    const rel = checkoutRelative(root, p);
    if (rel !== null && rel !== "." && rel !== "above") allowed.add(rel);
  }
  // An input directory that holds the checkout would make every outside read
  // beneath it neutral, so it admits nothing either.
  const inputs = input.inputDirs
    .filter(d => d.trim() !== "" && posix.isAbsolute(d))
    .map(d => posix.resolve(d))
    .filter(d => {
      const holds = checkoutRelative(d, root);
      return d !== "/" && (holds === null || holds === "above");
    });

  const inScope = new Set<string>();
  const outside = new Map<string, { tool: string; path: string }>();
  let outsideCheckout = 0;
  let namesOnly = 0;
  let unresolved = 0;
  const unresolvedCalls = new Map<string, { tool: string; rule: UnresolvedCallRule }>();
  const leftUnresolved = (tool: string, rule: UnresolvedCallRule) => {
    unresolved++;
    unresolvedCalls.set(`${tool}\0${rule}`, { tool, rule });
  };
  let denied = 0;
  const refused = deniedCallIds(input.executionFileRaw);
  const errored = erroredResultIds(input.executionFileRaw);

  const underAnInput = (abs: string) =>
    inputs.some(d => {
      const within = checkoutRelative(d, abs);
      return within !== null && within !== "above";
    });

  for (const { id, name, input: args } of calls) {
    if (NON_READING_TOOLS.has(name)) continue;
    // A refused call read nothing, whatever it aimed at (#3673).
    if (id !== null && refused.has(id)) {
      denied++;
      continue;
    }
    if (name === "Glob") {
      const pattern = typeof args.pattern === "string" ? args.pattern : "";
      if (args.path !== undefined && typeof args.path !== "string") {
        leftUnresolved(name, "GLOB_PATH_NOT_STRING");
        continue;
      }
      if (posix.isAbsolute(pattern) || pattern.split("/").includes("..")) {
        leftUnresolved(name, "GLOB_PATTERN_UNRESOLVABLE");
        continue;
      }
      const at = typeof args.path === "string" && args.path !== "" ? args.path : ".";
      const rel = checkoutRelative(root, at);
      const abs = posix.resolve(root, at);
      if ((rel !== null && rel !== "above") || (rel === null && underAnInput(abs))) namesOnly++;
      else outside.set(`${name}\0${abs}`, { tool: name, path: abs });
      continue;
    }
    let target: unknown;
    if (name === "Read") target = args.file_path;
    else if (name === "Grep") target = args.path === undefined ? "." : args.path;
    else {
      // A tool the reader cannot sort whose own result is an error ran
      // nothing: the job withdraws Bash, and the runtime answers a call to a
      // tool it does not offer with an error result and no `permission_denials`
      // entry (#3693). Only this branch: an errored Read still aimed at its path.
      if (id !== null && errored.has(id)) {
        denied++;
        continue;
      }
      leftUnresolved(name, "UNKNOWN_TOOL");
      continue;
    }
    if (typeof target !== "string" || target === "") {
      leftUnresolved(name, "NON_STRING_TARGET");
      continue;
    }
    const rel = checkoutRelative(root, target);
    // A search aimed at the root or above it reaches all of the checkout; a
    // Read of the root or a directory above it reads no file. A Read of a
    // directory inside the checkout cannot be told from a file by its name,
    // so it is sorted as one: the error runs toward WIDENED.
    let path: string;
    if (rel === "above" || rel === ".") {
      if (name !== "Grep") {
        outsideCheckout++;
        continue;
      }
      path = ".";
    } else if (rel === null) {
      const abs = posix.resolve(root, target);
      // Under an input directory, or that directory itself. A path ABOVE one
      // reaches the inputs and everything beside them, so it is not neutral.
      if (underAnInput(abs)) {
        outsideCheckout++;
        continue;
      }
      path = abs;
    } else path = rel;
    if (allowed.has(path)) inScope.add(path);
    else outside.set(`${name}\0${path}`, { tool: name, path });
  }

  const outsideScope = [...outside.values()].sort((a, b) =>
    a.path === b.path ? a.tool.localeCompare(b.tool) : a.path < b.path ? -1 : 1,
  );
  const reasons: ScopeReadsUnmeasuredReason[] = [];
  let outcome: ScopeReadsOutcome;
  if (outsideScope.length > 0) outcome = "WIDENED";
  else if (unresolved > 0) {
    outcome = "UNMEASURED";
    reasons.push("UNRESOLVED_CALL");
  } else if (inScope.size === 0) {
    outcome = "UNMEASURED";
    reasons.push("NO_READ_IN_SCOPE");
  } else outcome = "CONFINED";

  return {
    outcome,
    inScope: [...inScope].sort(),
    outsideScope,
    outsideCheckout,
    namesOnly,
    unresolved,
    unresolvedCalls: [...unresolvedCalls.values()].sort((a, b) =>
      a.tool === b.tool ? (a.rule < b.rule ? -1 : a.rule > b.rule ? 1 : 0) : a.tool < b.tool ? -1 : 1,
    ),
    denied,
    reasons,
  };
}

/**
 * The report's scope lines (#3253): the outcome, then every path outside the
 * scope, or the reasons it could not be read.
 */
export function scopeReadsReport(r: ScopeReadsReading): string {
  const counts =
    `in scope: ${r.inScope.length} file(s); outside the scope: ${r.outsideScope.length}; ` +
    `job inputs: ${r.outsideCheckout}; names only: ${r.namesOnly}; unresolved: ${r.unresolved}; refused: ${r.denied ?? "UNMEASURED"}`;
  const lines = [`scope reads: ${r.outcome} — ${counts}`];
  if (r.inScope.length > 0) lines.push(`  in scope: ${r.inScope.join(", ")}`);
  for (const o of r.outsideScope) lines.push(`  outside the scope: ${o.tool} ${o.path}`);
  for (const u of r.unresolvedCalls) lines.push(`  unresolved call: ${u.tool} ${u.rule}`);
  for (const reason of r.reasons) lines.push(`  ${reason}`);
  return lines.join("\n");
}

/**
 * One carried finding's line as the carry step's jq template writes it:
 * `  - [round R] FILE:LINE [SEVERITY] — SUMMARY`. The file is the shortest
 * prefix followed by a line number and a bracketed severity, so a colon in
 * the path survives and a `file:line [x] —` quoted in the summary does not
 * win.
 */
const CARRIED_LINE = /^ {2}- \[round [^\]]*\] (.+?):(?:\d+|\?) \[[^\]]*\] — /;

/** The template's spelling of a finding that named no file. */
const CARRIED_NO_FILE = "(no file)";

/**
 * The files the carried findings name, read from the carry file's text
 * (#3253), each once, in order. A line this does not parse names nothing,
 * and that errs toward NOT confined: a carried file the reading missed makes
 * a read of it outside the scope, never the other way round.
 */
export function carriedFilesFromCarry(text: string): string[] {
  const files: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const m = CARRIED_LINE.exec(line);
    if (m === null || m[1] === CARRIED_NO_FILE || files.includes(m[1]!)) continue;
    files.push(m[1]!);
  }
  return files;
}
