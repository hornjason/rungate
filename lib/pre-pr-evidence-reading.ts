/**
 * The run reading for one pre-PR artefact, over merged pull requests (#3201,
 * ADR-033 decision 5 and "Not decided here").
 *
 * `prePrEvidenceViolations` judges one body. This reads a window of merged
 * pull requests through that same function and returns, for one criterion:
 * how many owed the artefact, how many showed it, which did not, and the
 * streak — how many owing pull requests in a row, most recent merge first,
 * showed it.
 *
 * ## What it decides, and what it leaves open
 *
 * It decides nothing about a tick. ADR-033 leaves open how long a streak an
 * observed run needs and which tool records the reading as `proved-by:`, so
 * this prints the reading and stops. A threshold chosen after looking at the
 * numbers would be a tick chosen, not measured.
 *
 * ## One judge
 *
 * Whether a pull request owes the artefact, and whether its body shows it,
 * are both read off `prePrEvidenceViolations` and nothing else, so this can
 * never disagree with the annotation `closing-references` prints. A pull
 * request is exempt when the check finds nothing missing even from an empty
 * body: every exemption it has (`owesNoClosingReference`, docs/adr only) is
 * decided by the paths, their count and the author, never the body, and no artefact can be
 * shown by an empty body. A criterion the check has no rule for therefore
 * reads every pull request exempt, and the reading says so by name instead of
 * printing a rate of nothing.
 *
 * ## What it cannot tell
 *
 * The same gap as the check: that the command ran, or that the output is what
 * it printed. And the command is the one passed in, today's, not the one each
 * pull request's own checkout named.
 */
import { spawnSync } from "node:child_process";
import type { PullRequestAuthor } from "./closing-reference-audit";
import { PRE_PR_EVIDENCE_PREFIX, prePrEvidenceViolations } from "./pre-pr-evidence";

/** One merged pull request, as the reading needs it. */
export interface MergedPullRequest {
  readonly number: number;
  /** ISO 8601, as GitHub reports it. */
  readonly mergedAt: string;
  readonly body: string;
  readonly changedPaths: readonly string[];
  /** GitHub's own count. More than `changedPaths` holds means the list was cut. */
  readonly changedFiles: number;
  readonly author: PullRequestAuthor | null;
}

/** An element of the source that could not be read as a pull request. */
export interface MalformedPullRequest {
  readonly number: number;
  readonly mergedAt?: string;
  readonly detail: string;
}

export type PullRequestRead = "shown" | "missing" | "exempt" | "unmeasured";

/**
 * GitHub's search returns at most this many results, whatever page size was
 * asked for, so a page that holds this many may be cut even under a larger limit.
 */
export const GITHUB_SEARCH_CAP = 1000;

export interface PullRequestReadRow {
  readonly number: number;
  readonly mergedAt: string;
  readonly read: PullRequestRead;
  readonly detail?: string;
}

export interface PrePrEvidenceReading {
  readonly criterion: string;
  readonly testCommand: string;
  /** `dev.agentTestCmd`, also accepted as the command a block shows (#3555); `null` when none was read. */
  readonly agentTestCommand: string | null;
  readonly reading: "MEASURED" | "UNMEASURED";
  /** Why the reading is UNMEASURED; absent when MEASURED. */
  readonly reason?: string;
  /** Oldest merge first. */
  readonly rows: readonly PullRequestReadRow[];
  /** `shown + missing.length`. Exempt and unmeasured pull requests are counted apart. */
  readonly owed: number;
  readonly shown: number;
  readonly missing: readonly number[];
  readonly exempt: number;
  readonly unmeasured: readonly number[];
  /**
   * Owing pull requests, most recent merge first, that showed the artefact,
   * up to the first that did not. An exempt one neither extends nor ends it;
   * an unmeasured one ends it, because a pull request nobody read is not one
   * that showed it.
   */
  readonly streak: number;
}

export interface ReadingOptions {
  /** Pull requests merged before this ISO time are dropped, whatever the source returned. */
  readonly since?: string;
  /** Pull requests merged after this ISO time are dropped, so a reading names both ends of its cohort. */
  readonly until?: string;
  /**
   * The page size the source was fetched with. A page that filled it, or
   * filled `GITHUB_SEARCH_CAP` when the limit is larger, may not reach back to `since`.
   * With `since` set and this absent, the reading is UNMEASURED: no page size, no fill check.
   */
  readonly limit?: number;
  /**
   * The page was read from a saved file, not fetched. Only the advice a filled
   * page prints changes: the same file always reads the same rows, so it must
   * be saved again.
   */
  readonly saved?: boolean;
  /** The project's `dev.agentTestCmd`: a block holding it and its output shows the artefact too (#3555). */
  readonly agentTestCommand?: string | null;
  /** Elements the parser could not read; each is an unmeasured row. */
  readonly malformed?: readonly MalformedPullRequest[];
}

/** Does the check name `criterion` as missing from this body? */
function names(violations: readonly string[], criterion: string): boolean {
  return violations.some(v => v.startsWith(`${PRE_PR_EVIDENCE_PREFIX} ${criterion} not shown:`));
}

function readOne(
  pr: MergedPullRequest,
  criterion: string,
  testCommand: string,
  agentTestCommand: string | null,
): PullRequestReadRow {
  const at = { number: pr.number, mergedAt: pr.mergedAt };
  if (pr.changedFiles > pr.changedPaths.length) {
    return {
      ...at,
      read: "unmeasured",
      detail: `GitHub counts ${pr.changedFiles} changed files and the list held ${pr.changedPaths.length}, so whether it is exempt was never read`,
    };
  }
  const input = {
    body: pr.body,
    changedPaths: pr.changedPaths,
    author: pr.author,
    testCommand,
    agentTestCommand,
    filesTotal: pr.changedFiles,
  };
  if (!names(prePrEvidenceViolations({ ...input, body: "" }), criterion)) return { ...at, read: "exempt" };
  return { ...at, read: names(prePrEvidenceViolations(input), criterion) ? "missing" : "shown" };
}

/**
 * Oldest merge first. A row with no readable merge time sorts newest, so it
 * ends the streak rather than landing wherever its number would put it.
 */
function byMergeTime(a: PullRequestReadRow, b: PullRequestReadRow): number {
  const ta = Date.parse(a.mergedAt);
  const tb = Date.parse(b.mergedAt);
  const ka = Number.isNaN(ta) ? Infinity : ta;
  const kb = Number.isNaN(tb) ? Infinity : tb;
  return ka === kb ? a.number - b.number : ka < kb ? -1 : 1;
}

/**
 * A window bound as GitHub's search reads it, or `null`. Only a date, or a
 * date and time with an explicit zone: `Date.parse` takes far more, and
 * `2026-11-30 00:00` pasted into `merged:>=` makes GitHub search the text
 * `00:00` instead, which returned 8 of 69 pull requests and read MEASURED.
 * The result is UTC and whole seconds.
 *
 * A day the month does not have is refused: `Date.parse` rolls 2026-02-31
 * into 3 March, a window nobody typed. So is hour 24, the same roll. A
 * date-only `end` bound runs through the day it names, so `--since D --until
 * D` reads all of day D, as GitHub's own `merged:D..D` does.
 */
export function windowBound(value: string, edge: "start" | "end" = "start"): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})(T([01]\d|2[0-3]):\d{2}(:\d{2})?(Z|[+-]\d{2}:\d{2}))?$/.exec(value);
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const day = new Date(Date.UTC(y, mo - 1, d));
  if (day.getUTCFullYear() !== y || day.getUTCMonth() !== mo - 1 || day.getUTCDate() !== d) return null;
  const t = Date.parse(m[4] === undefined && edge === "end" ? `${value}T23:59:59Z` : value);
  return Number.isNaN(t) ? null : new Date(t).toISOString().replace(/\.\d{3}Z$/, "Z");
}

/** Read a window of merged pull requests for one criterion's artefact. */
export function readPrePrEvidence(
  prs: readonly MergedPullRequest[],
  criterion: string,
  testCommand: string,
  options: ReadingOptions = {},
): PrePrEvidenceReading {
  const bound = (name: "since" | "until", value: string | undefined, open: number) => {
    if (value === undefined) return open;
    const t = Date.parse(value);
    // NaN fails every comparison, so an unread bound would keep every row and still read MEASURED.
    if (Number.isNaN(t)) throw new Error(`${name} "${value}" is not a time; pass it through windowBound first`);
    return t;
  };
  const since = bound("since", options.since, -Infinity);
  const until = bound("until", options.until, Infinity);
  // A row with no merge time is kept: dropping it would hide a pull request nobody could read.
  const inWindow = (mergedAt: string | undefined) => {
    if (mergedAt === undefined) return true;
    const t = Date.parse(mergedAt);
    return !(t < since) && !(t > until);
  };

  const rows: PullRequestReadRow[] = [
    ...prs.filter(pr => inWindow(pr.mergedAt)).map(pr => readOne(pr, criterion, testCommand, options.agentTestCommand ?? null)),
    ...(options.malformed ?? [])
      .filter(m => inWindow(m.mergedAt))
      .map(m => ({ number: m.number, mergedAt: m.mergedAt ?? "", read: "unmeasured" as const, detail: m.detail })),
  ].sort(byMergeTime);

  const of = (read: PullRequestRead) => rows.filter(r => r.read === read);
  const shown = of("shown").length;
  const missing = of("missing").map(r => r.number);
  const exempt = of("exempt").length;
  const unmeasured = of("unmeasured").map(r => r.number);
  const owed = shown + missing.length;

  let streak = 0;
  for (let i = rows.length - 1; i >= 0; i--) {
    const read = rows[i]!.read;
    if (read === "exempt") continue;
    if (read !== "shown") break;
    streak++;
  }

  const counted = { criterion, testCommand, agentTestCommand: options.agentTestCommand ?? null, rows, owed, shown, missing, exempt, unmeasured, streak };
  const total = prs.length + (options.malformed?.length ?? 0);
  // Without the page size nothing can tell a page cut at gh's default 30 from a whole window that starts at `since`.
  if (options.since !== undefined && options.limit === undefined) {
    return {
      ...counted,
      reading: "UNMEASURED",
      reason:
        `the window starts at ${options.since} but the page of ${total} pull requests came with no page size, so ` +
        `whether it reaches back to that start cannot be told. Pass the limit it was fetched or saved with.`,
    };
  }
  // A caller's limit above the cap would never fill, so a page GitHub cut would read as the whole window.
  const capped = options.limit !== undefined && options.limit >= GITHUB_SEARCH_CAP;
  const fill = options.limit === undefined ? undefined : Math.min(options.limit, GITHUB_SEARCH_CAP);
  if (fill !== undefined && total >= fill) {
    // Every row the page holds counts, whatever the window keeps, so a saved page is fixed only by saving it again.
    const advice = capped
      ? options.saved
        ? "Save it again over a narrower window: the same file always reads the same rows."
        : "Narrow the window with its start and end."
      : options.saved
        ? "Save it again with a larger limit: the same file always reads the same rows."
        : "Raise the limit.";
    const held = capped
      ? `GitHub's search cap of ${GITHUB_SEARCH_CAP} (the limit was ${options.limit})`
      : `its limit of ${options.limit}`;
    return {
      ...counted,
      reading: "UNMEASURED",
      reason: `the page held ${total} pull requests, ${held}, so it may not reach back to the start of the window. ${advice}`,
    };
  }
  if (owed === 0) {
    return {
      ...counted,
      reading: "UNMEASURED",
      reason:
        `no merged pull request owed ${criterion}'s artefact in this window (${rows.length} read, ${exempt} exempt, ` +
        `${unmeasured.length} unmeasured). If every one was exempt, check that ${criterion} is a rule of ` +
        `prePrEvidenceViolations.`,
    };
  }
  return { ...counted, reading: "MEASURED" };
}

/** Print a reading: the counts, the streak, the command, then every pull request's read, oldest first. */
export function renderPrePrEvidenceReading(r: PrePrEvidenceReading): string {
  const span = r.rows.length > 0 ? ` (${r.rows[0]!.mergedAt} .. ${r.rows[r.rows.length - 1]!.mergedAt})` : "";
  const head = `${r.criterion}: ${r.reading} over ${r.rows.length} merged pull requests${span}, command \`${r.testCommand}\`${r.agentTestCommand === null ? "" : ` or \`${r.agentTestCommand}\``}`;
  const lines = [head];
  if (r.reading === "UNMEASURED") {
    lines.push(`  ${r.reason}`);
  } else {
    lines.push(
      `  shown by ${r.shown} of ${r.owed} that owed it; missing from ${r.missing.length}` +
        `${r.missing.length > 0 ? `: ${r.missing.map(n => `#${n}`).join(" ")}` : ""}`,
      `  exempt ${r.exempt}; unmeasured ${r.unmeasured.length}${r.unmeasured.length > 0 ? `: ${r.unmeasured.map(n => `#${n}`).join(" ")}` : ""}`,
      `  streak ${r.streak}: owing pull requests in a row, most recent merge first, that showed it`,
    );
  }
  for (const row of r.rows) {
    lines.push(`  #${row.number} ${row.mergedAt || "(no merge time)"} ${row.read}${row.detail ? ` — ${row.detail}` : ""}`);
  }
  return `${lines.join("\n")}\n`;
}

const isString = (v: unknown): v is string => typeof v === "string";

/**
 * Read `gh pr list --json number,mergedAt,body,files,changedFiles,author`.
 *
 * An element missing a field is returned in `malformed`, named by its number,
 * and the rest are still read. A missing `author` is one of those: without it
 * the update bot's bump would read as owing. A `null` author, a deleted
 * account, is read as nobody. One without a number cannot be named, and a
 * payload that is not a list is not an empty window: both throw.
 *
 * gh writes a bot's login as `app/<name>` with `is_bot`; GraphQL, which the
 * closing-references workflow reads, writes `<name>` with `__typename: Bot`.
 * The author is put in GraphQL's form, so the update-bot exemption reads it.
 */
export function parseGhPrList(raw: unknown): { prs: MergedPullRequest[]; malformed: MalformedPullRequest[] } {
  if (!Array.isArray(raw)) throw new Error("gh pr list output is not a list of pull requests");
  const prs: MergedPullRequest[] = [];
  const malformed: MalformedPullRequest[] = [];
  for (const item of raw as Record<string, unknown>[]) {
    const number = item?.number;
    if (typeof number !== "number") throw new Error(`a pull request in the list carries no number: ${JSON.stringify(item)}`);
    const mergedAt = isString(item.mergedAt) && !Number.isNaN(Date.parse(item.mergedAt)) ? item.mergedAt : undefined;
    const files = item.files;
    const a = item.author as { login?: unknown; is_bot?: unknown } | null | undefined;
    const problems = [
      mergedAt === undefined ? "mergedAt" : null,
      isString(item.body) ? null : "body",
      Array.isArray(files) && files.every(f => isString((f as { path?: unknown })?.path)) ? null : "files",
      typeof item.changedFiles === "number" ? null : "changedFiles",
      // Absent is a payload that never asked for it; null is a deleted account. Only null is read.
      a === null || (a !== undefined && isString(a.login)) ? null : "author",
    ].filter(isString);
    if (problems.length > 0) {
      malformed.push({ number, mergedAt, detail: `the list gave no readable ${problems.join(", ")}` });
      continue;
    }
    const author: PullRequestAuthor | null =
      a && isString(a.login)
        ? a.is_bot === true
          ? { login: a.login.replace(/^app\//, ""), __typename: "Bot" }
          : { login: a.login, __typename: "User" }
        : null;
    prs.push({
      number,
      mergedAt: mergedAt!,
      body: item.body as string,
      changedPaths: (files as { path: string }[]).map(f => f.path),
      changedFiles: item.changedFiles as number,
      author,
    });
  }
  return { prs, malformed };
}

/**
 * N, the run proof's streak (ADR-046 decision 2, proposed; Jason sets the
 * number): how many owing pull requests in a row, merged after the check
 * reached CI, must have shown the artefact before `--record` writes
 * `proved-by:`. ADR-046 names this number on its decision-2 line and
 * the recorder's test pins the two together, so a change is an edit to both.
 */
export const RUN_PROOF_STREAK = 20;

/** The pin `closing-references.yml` carries, and where: the one file whose history says when the check reached CI. */
export const RUN_PROOF_PIN_FILE = ".github/workflows/closing-references.yml";

/** `rungate@X.Y.Z` as the workflow spells it; a `-rc.N` suffix is the same release's candidate, so it is not read. */
const PIN_PATTERN = /rungate@(\d+\.\d+\.\d+)/;

export type RunProofWindowStart =
  | { readonly start: string; readonly reason?: undefined }
  | { readonly start: null; readonly reason: string };

/** `git` run in `cwd`; `null` when it exits non-zero, so a caller says UNMEASURED instead of guessing. */
function gitOut(cwd: string, args: readonly string[]): string | null {
  const r = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return r.status === 0 && typeof r.stdout === "string" ? r.stdout : null;
}

function pinAt(cwd: string, rev: string): string | null {
  const blob = gitOut(cwd, ["show", `${rev}:${RUN_PROOF_PIN_FILE}`]);
  return blob === null ? null : (PIN_PATTERN.exec(blob)?.[1] ?? null);
}

/**
 * When the check reached CI, read from git (ADR-046 decision 1): the commit time of the
 * first-parent commit, on the checked-out branch, that set `closing-references.yml`'s pin to the
 * version it holds now, whether a squash or a merge commit. It follows each release's pin move
 * with no hand step. Only pull requests merged at or after it count towards a run proof, because
 * before it a shown body measures an agent following step 4, not the check.
 *
 * UNMEASURED, with the reason, when the clone is shallow (the commit may be past the cut), when
 * the file or its pin cannot be read, or when no commit on the first-parent line set that pin:
 * `--record` refuses on that before any fetch. Never a default time.
 */
export function readRunProofWindowStart(projectRoot: string, rev = "HEAD"): RunProofWindowStart {
  const unmeasured = (reason: string): RunProofWindowStart => ({ start: null, reason });
  const shallow = gitOut(projectRoot, ["rev-parse", "--is-shallow-repository"]);
  if (shallow === null) return unmeasured(`${projectRoot} is not a git checkout git can read`);
  if (shallow.trim() !== "false") {
    return unmeasured(`the clone is shallow, so the commit that set the pin may be past the cut: fetch the full history (git fetch --unshallow)`);
  }
  const pinned = pinAt(projectRoot, rev);
  if (pinned === null) return unmeasured(`${rev} holds no \`rungate@X.Y.Z\` pin in ${RUN_PROOF_PIN_FILE}`);
  // -G finds every first-parent commit whose diff (against its first parent, for a merge) adds or
  // removes a pin line of this version; the setter is the newest whose own file holds the pin
  // and whose first parent did not. --no-patch keeps diff bodies out of the output being parsed.
  const log = gitOut(projectRoot, [
    "log", "--first-parent", "--diff-merges=first-parent", "--no-patch", "--format=%H %ct", `-G${pinned.replace(/[\\.]/g, "\\$&")}`, rev, "--", RUN_PROOF_PIN_FILE,
  ]);
  if (log === null) return unmeasured(`git log over ${RUN_PROOF_PIN_FILE} failed`);
  for (const line of log.split("\n")) {
    const m = /^([0-9a-f]{40}) (\d+)$/.exec(line.trim());
    if (m === null || pinAt(projectRoot, m[1]!) !== pinned || pinAt(projectRoot, `${m[1]}^`) === pinned) continue;
    // A rename makes the file's history start at the rename: that commit is not the one that set the pin.
    const status = gitOut(projectRoot, ["show", "--diff-merges=first-parent", "-M", "--name-status", "--format=", m[1]!]);
    if (status === null) return unmeasured(`git show ${m[1]} failed`);
    if (status.split("\n").some(l => /^R\d*\t/.test(l) && l.endsWith(`\t${RUN_PROOF_PIN_FILE}`))) {
      return unmeasured(`${RUN_PROOF_PIN_FILE} was renamed in ${m[1]}, so its history does not say when the pin was set`);
    }
    return { start: new Date(Number(m[2]) * 1000).toISOString().replace(".000Z", "Z") };
  }
  return unmeasured(`no first-parent commit on the checked-out branch set ${RUN_PROOF_PIN_FILE}'s pin to ${pinned}`);
}

/** Why nothing can be recorded while the window start is UNMEASURED, or `null` once it is read. */
export function windowStartRefusal(start: string | null, reason?: string): string | null {
  return start === null
    ? `the window start is UNMEASURED (${reason ?? "not read"}): before the check is in CI, a shown body measures an agent ` +
        `following the instruction, not the check. It is read from the commit that set closing-references.yml's pin.`
    : null;
}

/**
 * Why a reading cannot be recorded as a run proof, or `null` when it can.
 * Pure so a test can hand it any window start and N; the script passes the two
 * constants above.
 */
export function runProofRefusal(
  reading: PrePrEvidenceReading,
  window: {
    readonly since: string | undefined;
    readonly start: string | null;
    readonly startReason?: string | undefined;
    readonly streak: number;
  },
): string | null {
  const notLive = windowStartRefusal(window.start, window.startReason);
  if (notLive !== null) return notLive;
  if (reading.reading !== "MEASURED") return `the reading is UNMEASURED: ${reading.reason ?? "no reason given"}`;
  if (Number.isNaN(Date.parse(window.start!))) return `the window start "${window.start}" is not a time`;
  if (window.since === undefined || !(Date.parse(window.since) >= Date.parse(window.start!))) {
    return `the window starts ${window.since ?? "nowhere"}, before the check reached CI at ${window.start}`;
  }
  if (reading.streak < window.streak) {
    return `the streak is ${reading.streak}, and a run proof needs ${window.streak} owing pull requests in a row that showed it`;
  }
  return null;
}

/**
 * The `proved-by:` value for a recorded run: `run <date> <command>`, where the
 * command re-takes the same cohort. It names both ends of the window and the
 * page size, so a later reader gets the same rows, not today's.
 */
export function runProofText(
  reading: PrePrEvidenceReading,
  taken: { readonly date: string; readonly since: string; readonly until: string; readonly limit: number },
): string {
  return (
    `run ${taken.date} bun scripts/pre-pr-evidence-reading.ts --criterion ${reading.criterion} ` +
    `--since ${taken.since} --until ${taken.until} --limit ${taken.limit}`
  );
}

/**
 * Whether ticking `id` would also write the run proof. flipCheckboxes counts a
 * tick, not a proof line: a block that already carries a proved-by or a waiver
 * is ticked and keeps its old line, so the recorder would report a proof the
 * spec does not hold. `writer` is sync-sc-status's `withProofLine`, passed in
 * so lib/ imports nothing from scripts/. Null when the proof would be written.
 */
export function runProofWriteRefusal(
  spec: string,
  id: string,
  proof: string,
  writer: (content: string, id: string, proof: string) => { wrote: boolean },
): string | null {
  const unticked = `- [ ] ${id}:`;
  if (!spec.includes(unticked)) return `${id} is not an unticked criterion of the spec`;
  const ticked = spec.replace(unticked, `- [x] ${id}:`);
  return writer(ticked, id, proof).wrote
    ? null
    : `${id}'s block already carries a proved-by or waiver line, so a run proof would not be written; remove it first, or tick it by hand`;
}

/**
 * What the script hands recordRunProof for the window and the streak, for the
 * checkout at `projectRoot`. One function in lib/, so the script spreads its
 * result rather than naming the start and the streak, and a test reads what
 * the script uses.
 */
export function runProofRecordConfig(projectRoot: string): {
  readonly start: string | null;
  readonly startReason: string | undefined;
  readonly streak: number;
} {
  const window = readRunProofWindowStart(projectRoot);
  return { start: window.start, startReason: window.reason, streak: RUN_PROOF_STREAK };
}

export type RunProofRecording = { readonly proof: string } | { readonly refusal: string };

/**
 * The whole --record step, so the wiring is a function a test can call with a
 * live window start (the script's own constant is null until the check is in
 * CI). Every refusal comes back as `{ refusal }`; nothing is written before
 * the last one has passed. The two spec writers are sync-sc-status's, passed in
 * so lib/ imports nothing from scripts/.
 */
export function recordRunProof(input: {
  readonly reading: PrePrEvidenceReading;
  readonly page: { readonly since: string; readonly limit: number };
  readonly start: string | null;
  readonly startReason?: string | undefined;
  readonly streak: number;
  readonly date: string;
  readonly specText: string;
  readonly writer: (content: string, id: string, proof: string) => { wrote: boolean };
  readonly flip: (id: string, proof: string) => number;
}): RunProofRecording {
  const { reading, page } = input;
  const refusal = runProofRefusal(reading, {
    since: page.since,
    start: input.start,
    startReason: input.startReason,
    streak: input.streak,
  });
  if (refusal !== null) return { refusal };
  const proof = runProofText(reading, {
    date: input.date,
    since: page.since,
    until: reading.rows[reading.rows.length - 1]!.mergedAt,
    limit: page.limit,
  });
  const unwritable = runProofWriteRefusal(input.specText, reading.criterion, proof, input.writer);
  if (unwritable !== null) return { refusal: unwritable };
  if (input.flip(reading.criterion, proof) === 0) return { refusal: `${reading.criterion} is not an unticked criterion` };
  return { proof };
}
