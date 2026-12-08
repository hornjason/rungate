/**
 * ADR-048 row 2 (#3942): every case in the required `test` whose verdict reads
 * a source outside the tree is on ONE declared list, and a job with network
 * access refused names the ones the list does not hold.
 *
 * Why a list and a job, not a rule: the shared reds (ADR-048 class 1) were
 * cases whose verdict moved with the live board or the npm registry and not
 * with the pull request's diff. Nothing in the tree said which cases those
 * are, so each new one was found by the next red. The list is the declaration;
 * the job is the check that the declaration is complete for the cases it can
 * see: a case that reads outside the tree, is not listed, and FAILS with the
 * network gone is named there. A case that catches the refusal, skips or passes
 * offline has no failure in the junit report; the job's preload
 * (lib/no-network-preload.ts, #3977) records the attempt itself, and
 * {@link undeclaredAttempts} names the case that made it.
 *
 * What the job reads: the `test-no-network` job of `.github/workflows/ci.yml`
 * runs the suite inside a network namespace that has no route out and writes a
 * junit report. `bun lib/live-sources.ts <junit.xml>` reads it and exits
 * non-zero when
 *  - a case failed and the list does not name it (UNDECLARED), or
 *  - the report holds no case at all (UNMEASURED: a job that read nothing is
 *    not a job that passed).
 * A listed case that failed is the list working, and is not a finding.
 * A case that fails there for a reason that is not the network (a plain bug)
 * is red in the required `test` as well, so it is nothing new here.
 *
 * Where each case runs (the `where` field) is the other half of SC-2851 and is
 * read by the cases themselves: `merge-base` is the live-board items, which a
 * pull request's `test` runs only under SC-2850's merge-base rule
 * (`mergeBaseReadApplies`, lib/live-board-items.ts); `release` is a registry
 * reading, which belongs in `release.yml` ({@link registryCasesRun}, #3943).
 * Every file holding a `release` entry reads it through that function
 * (test/live-sources.test.ts checks that). A `merge-base` entry that is not a
 * live-board item (scaffold-conformity's PROTECT-1, a branch-protection read)
 * is gated by the same rule in lib/protect-merge-base.ts (#4050): a FAIL on a
 * pull request is read again against the merge base's tree and is inherited
 * when main reads FAIL too.
 */
import { readFileSync } from "node:fs";
import { LIVE_BOARD_ITEM_IDS, isReleaseRun } from "./live-board-items";

/** The two sources outside the tree the required `test` reads (ADR-048). */
export type LiveSource = "github-api" | "npm-registry";

/** Where a declared case is allowed to run once SC-2851 holds. */
export type LiveCaseHome = "merge-base" | "release";

export interface LiveSourceCase {
  /** Repo-relative path of the test file. */
  file: string;
  /** The case's own name, exactly as the junit report prints it (`name=`). */
  name: string;
  source: LiveSource;
  where: LiveCaseHome;
  /** One sentence: what outside the tree its verdict reads. */
  why: string;
}

/**
 * The name a file that did not LOAD is given. A top-level `await` that throws
 * (test/distribution-standing.test.ts reads the registry that way) makes bun
 * print "# Unhandled error between tests" under the file's header and write NO
 * `<testcase>` to the junit report, so the report alone cannot see it. A list
 * entry with this name declares that the whole file may fail to load.
 */
export const FILE_LOAD_NAME = "(file did not load)";

/**
 * THE declared list. Adding a case here is a reviewed diff: it says the case's
 * verdict can change with no change in the pull request.
 */
export const LIVE_SOURCE_CASES: readonly LiveSourceCase[] = [
  // The SC-823 registry cases. `distribution-standing` awaits the registry at
  // the top of the file, so with the registry gone the FILE does not load and
  // writes no case at all: that is the (file did not load) entry (#3942).
  { file: "test/distribution-standing.test.ts", name: FILE_LOAD_NAME, source: "npm-registry", where: "release", why: "awaits the npm registry at the top of the file; with it unreachable the file does not load" },
  { file: "test/distribution-standing.test.ts", name: "the published version in SUCCESS.md is one the registry serves", source: "npm-registry", where: "release", why: "asks the registry whether the version SUCCESS.md names is served" },
  { file: "test/distribution-standing.test.ts", name: "the live tree has no distribution violations", source: "npm-registry", where: "release", why: "measures the live tree against what the registry serves" },
  { file: "test/distribution-standing.test.ts", name: "the live tree's version is one a consumer can obtain, or is being published now", source: "npm-registry", where: "release", why: "asks the registry whether a consumer can obtain the tree's version" },
  { file: "test/distribution-standing.test.ts", name: "the registry read is real — it resolves the package this repo publishes", source: "npm-registry", where: "release", why: "asserts the registry returned a usable version for this package" },
  { file: "test/distribution-currency.test.ts", name: "the live reading was TAKEN — a registry nobody could reach reds here", source: "npm-registry", where: "release", why: "asserts a registry reading happened; UNMEASURED without the registry" },
  // The next describe's beforeAll reads the registry; a hook has no `line=`, so the
  // preload charges its attempts to the case nearest above it (#3977).
  { file: "test/distribution-currency.test.ts", name: "the constant is declared exactly once in the module", source: "npm-registry", where: "release", why: "carries the attempts of the beforeAll right below it, which reads the registry: a hook has no line of its own" },
  { file: "test/published-artifact.test.ts", name: "the live standing is MEASURED — a registry nobody could reach reds here", source: "npm-registry", where: "release", why: "asserts the tarball standing was measured against the registry" },
  { file: "test/published-artifact.test.ts", name: "the live reading is RECORDED, and whether it gates is a release decision", source: "npm-registry", where: "release", why: "records the live registry reading" },
  // The file's top-level `await measureArtifactStanding(...)` reads the registry; a top-level read has no case, so this names the file's hook (#3977).
  { file: "test/published-artifact.test.ts", name: FILE_LOAD_NAME, source: "npm-registry", where: "release", why: "the top-level await measures the tarball standing against the registry; a top-level read has no case, so the file entry names it" },
  // The Contents step's shell runs `npm dist-tag add` on a STALE reading; with no registry npm retries until the case's 60s timeout (#3977).
  { file: "test/distribution-contents-refusal.test.ts", name: "the step's own shell: STALE raises mismatch and the version; UNMEASURED raises only the version", source: "npm-registry", where: "release", why: "runs the release step's shell, whose `npm dist-tag add` writes to the registry" },
  // The beforeAll runs the template-compliance tools, `npx @reporails/cli` among them, which fetches its package from the registry; without it no tool answers (#3977).
  { file: "test/instruction-compliance.test.ts", name: "at least one external tool is available", source: "npm-registry", where: "release", why: "reads the beforeAll's report, whose reporails tool is fetched by npx from the registry" },
  { file: "test/instruction-compliance.test.ts", name: "#755: agent briefs are read by at least one tool", source: "npm-registry", where: "release", why: "reads the beforeAll's report, whose reporails tool is fetched by npx from the registry" },
  { file: "test/instruction-compliance.test.ts", name: "#755: AGENTS.md is read by at least one tool", source: "npm-registry", where: "release", why: "reads the beforeAll's report, whose reporails tool is fetched by npx from the registry" },
  // PROTECT-1 reads the repo's branch protection inside its test, after an await, so no frame of the file is left; the owner key names it.
  { file: "test/scaffold-conformity.test.ts", name: FILE_LOAD_NAME, source: "github-api", where: "merge-base", why: "runBranchProtectionValidation reads the repository's branch protection from the GitHub API inside the PROTECT-1 test, after an await" },
  { file: "test/publish-window.test.ts", name: "it resolves the package this repo publishes", source: "npm-registry", where: "release", why: "resolves this repo's package name against the registry" },
  // Cases that build a package in a temp dir and run `bun install` or the
  // package's own scripts, which reach the registry or GitHub from there.
  { file: "test/package-board.test.ts", name: "(unnamed)", source: "npm-registry", where: "release", why: "the beforeAll runs `bun install` on the built package, which reads the registry" },
  { file: "test/installed-brief.test.ts", name: "(unnamed)", source: "npm-registry", where: "release", why: "the beforeAll runs `bun install` in the unpacked package, which reads the registry" },
  { file: "test/package-review.test.ts", name: "ai-review-findings blocks a blocking payload and names the finding, and passes a clean one", source: "npm-registry", where: "release", why: "runs the packaged script from a temp copy that resolves its dependencies from the registry" },
  { file: "test/package-review.test.ts", name: "ai-review-merge-drafts writes the union of two drafts, keeping the blocking finding once", source: "npm-registry", where: "release", why: "runs the packaged script from a temp copy that resolves its dependencies from the registry" },
  { file: "test/package-review.test.ts", name: "ai-review-threads reaches its own GitHub read, which only its script makes", source: "npm-registry", where: "release", why: "runs the packaged script from a temp copy that resolves its dependencies from the registry" },
  { file: "test/board-live-readings.test.ts", name: "the exit constants are the only exits: a lib with them set to 0 does not refuse", source: "npm-registry", where: "release", why: "runs a lib copy in /tmp that has no node_modules and resolves them from the registry" },
  { file: "test/scaffold-installable.test.ts", name: "bun install succeeds in a temp dir with no sibling harness", source: "npm-registry", where: "release", why: "`bun install` in a temp dir reads the registry" },
  { file: "test/scaffold-installable.test.ts", name: "the version actually installed is the one the range asked for", source: "npm-registry", where: "release", why: "reads the version `bun install` fetched from the registry" },
  { file: "test/scaffold-installable.test.ts", name: "and the lockfile it pins is resolvable again from scratch", source: "npm-registry", where: "release", why: "re-resolves the lockfile from scratch against the registry" },
  // The stage ladder's live plan: the items' verify commands read the board.
  { file: "test/stage-ladder.test.ts", name: "every DONE item's verify command exits 0 — this is what 'done' means", source: "github-api", where: "merge-base", why: "runs the live-board items' verify commands, which read the GitHub API (ADR-042 Decision 1)" },
  { file: "test/stage-ladder.test.ts", name: "the overall goal's command produces a VERDICT about the board, whichever verdict that is", source: "github-api", where: "merge-base", why: "runs the overall goal's command, which reads the GitHub API" },
];

/**
 * The env value `release.yml` sets on its `bun test` step, so the registry
 * cases run there by declaration and not only because the ref is a tag. Any
 * other value does not turn them on.
 */
export const REGISTRY_READING_ENV = "RUNGATE_REGISTRY_READING";
export const REGISTRY_READING_VALUE = "reading";

/**
 * Whether the declared `release` cases run in this process (ADR-048, SC-2851,
 * #3943). A pull request's, a push's and a merge group's required `test` does
 * not run them: their verdict moves with the npm registry and not with the
 * diff, which is how a publish reddened `main` with no change to blame. They
 * run in `release.yml` (its step sets {@link REGISTRY_READING_ENV}; a tag ref or
 * the release rehearsal does the same) and, outside those three CI events (a
 * local run, a schedule, a dispatch), as they did before: a gate that cannot
 * tell does not skip.
 */
export function registryCasesRun(env: Record<string, string | undefined>): { run: boolean; why: string } {
  if (env[REGISTRY_READING_ENV] === REGISTRY_READING_VALUE) {
    return { run: true, why: "release.yml's reading of the registry (ADR-048, SC-2851)" };
  }
  if (isReleaseRun(env)) {
    return { run: true, why: "a release tag or the release rehearsal reads the registry: release.yml publishes on it" };
  }
  const event = env.GITHUB_EVENT_NAME ?? "";
  if (event === "pull_request" || event === "push" || event === "merge_group") {
    return { run: false, why: `a ${event} run does not read the npm registry: the registry cases run in release.yml (ADR-048, SC-2851)` };
  }
  return { run: true, why: `event "${event || "none"}" is not one the split names, so the registry cases run` };
}

/** One case of one junit report. */
export interface SuiteCase {
  file: string;
  name: string;
  classname: string;
  failed: boolean;
  /** `line=` of the `<testcase>`: where the case starts in its file; 0 when the report gives none. */
  line?: number;
}

/**
 * One attempt to reach a host outside the machine, recorded by
 * lib/no-network-preload.ts. `file` is repo-relative, "" when no test frame was
 * on the stack and no file claimed the read through `__noNetworkOwnerRun`
 * (then `file` is the claiming file and `line` is 0); `line` is otherwise the
 * line of the innermost test-file frame.
 */
export interface Attempt {
  host: string;
  file: string;
  line: number;
  /** Only when `file` is empty: the innermost repo frame that made the call, `lib/x.ts:12`. */
  via?: string;
}

/** What the attempts log of one run says: the attempts, or why there are none to read. */
export type AttemptsLog = { ok: true; attempts: Attempt[] } | { ok: false; why: string };

/** Parse the preload's JSONL. A line that is not an attempt makes the whole log unreadable, never skipped. */
export function parseAttempts(text: string): AttemptsLog {
  const attempts: Attempt[] = [];
  for (const raw of text.split(/\r?\n/)) {
    if (raw.trim() === "") continue;
    let v: unknown;
    try {
      v = JSON.parse(raw);
    } catch {
      return { ok: false, why: `a line of the attempts log is not JSON: ${raw.slice(0, 80)}` };
    }
    const a = v as Partial<Attempt> | null;
    if (!a || typeof a.host !== "string" || typeof a.file !== "string" || typeof a.line !== "number") {
      return { ok: false, why: `a line of the attempts log is not an attempt: ${raw.slice(0, 80)}` };
    }
    attempts.push({ host: a.host, file: a.file, line: a.line, ...(typeof a.via === "string" && a.via !== "" ? { via: a.via } : {}) });
  }
  return { ok: true, attempts };
}

const ENTITIES: Record<string, string> = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&apos;": "'" };

function decode(text: string): string {
  // One pass, so `&amp;#39;` decodes to the text `&#39;` and not on to `'`.
  return text.replace(/&(?:amp|lt|gt|quot|apos|#(\d+)|#x([0-9a-fA-F]+));/g, (m, dec, hex) =>
    dec ? String.fromCodePoint(Number(dec)) : hex ? String.fromCodePoint(parseInt(hex, 16)) : (ENTITIES[m] ?? m));
}

function attributes(tag: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of tag.matchAll(/([A-Za-z_:][\w:.-]*)="([^"]*)"/g)) out[m[1]] = decode(m[2]);
  return out;
}

/**
 * Every `<testcase>` of a bun junit report, with whether it failed. A case is
 * failed when it holds a `<failure>` or an `<error>` child; `<skipped>` is not
 * a failure and not a pass, and is read as neither.
 */
export function parseJunitCases(xml: string): SuiteCase[] {
  const cases: SuiteCase[] = [];
  const re = /<testcase\b([^>]*?)(\/>|>([\s\S]*?)<\/testcase>)/g;
  for (const m of xml.matchAll(re)) {
    const attrs = attributes(m[1]);
    const body = m[3] ?? "";
    cases.push({
      file: attrs.file ?? "",
      name: attrs.name ?? "",
      classname: attrs.classname ?? "",
      failed: /<(failure|error)\b/.test(body),
      line: Number(attrs.line) || 0,
    });
  }
  return cases;
}


/** Files bun's console log says failed between tests, as failed cases of {@link FILE_LOAD_NAME}. */
export function parseUnhandledFiles(log: string): SuiteCase[] {
  const files = new Set<string>();
  // The marker belongs to the LAST file header above it, however many cases
  // printed in between: an error after a file's first case is still that file's.
  let current = "";
  for (const line of log.split(/\r?\n/)) {
    const header = /^(\S+\.test\.[cm]?[jt]sx?):$/.exec(line);
    if (header) current = header[1];
    else if (line.startsWith("# Unhandled error between tests") && current) files.add(current);
  }
  return [...files].map((file) => ({ file, name: FILE_LOAD_NAME, classname: "", failed: true }));
}

/**
 * Is this text bun's console log of a finished run? Bun ends every run with
 * "Ran N tests across M files." An empty log, or one in a format the reader
 * does not know, would let a file that failed to load read GREEN, so the CLI
 * calls it UNMEASURED instead.
 */
export function isBunRunLog(log: string): boolean {
  return /^Ran \d+ tests? across \d+ files?\./m.test(log);
}

export function isDeclared(c: SuiteCase, declared: readonly LiveSourceCase[] = LIVE_SOURCE_CASES): boolean {
  return declared.some((d) => d.file === c.file && d.name === c.name);
}

/** The cases that failed with the network refused and that the list does not name. */
export function undeclaredFailures(cases: readonly SuiteCase[], declared: readonly LiveSourceCase[] = LIVE_SOURCE_CASES): SuiteCase[] {
  return cases.filter((c) => c.failed && !isDeclared(c, declared));
}

export interface NoNetworkReading {
  /** RED names undeclared cases; UNMEASURED read no case; GREEN is neither. */
  verdict: "GREEN" | "RED" | "UNMEASURED";
  lines: string[];
}

/** The job's whole decision, from the junit text: pure, so a test plants the report. */
export function noNetworkReading(
  xml: string,
  declared: readonly LiveSourceCase[] = LIVE_SOURCE_CASES,
  log = "",
  attemptsLog?: AttemptsLog,
): NoNetworkReading {
  const cases = [...parseJunitCases(xml), ...parseUnhandledFiles(log)];
  if (cases.length === 0) {
    return { verdict: "UNMEASURED", lines: ["UNMEASURED: the junit report holds no case, so nothing was read with the network refused."] };
  }
  const undeclared = undeclaredFailures(cases, declared);
  const attempts = attemptsLog?.ok ? attemptsLog.attempts : [];
  const undeclaredTries = undeclaredAttempts(attempts, cases, declared);
  const declaredFailed = cases.filter((c) => c.failed && isDeclared(c, declared)).length;
  if (undeclared.length === 0 && undeclaredTries.length === 0) {
    if (attemptsLog && !attemptsLog.ok) {
      return { verdict: "UNMEASURED", lines: [`UNMEASURED: the attempts log could not be read (${attemptsLog.why}), so a case that caught the refusal, skipped or passed is invisible.`] };
    }
    const seen = attemptsLog ? `${attempts.length} attempt(s) to reach outside the machine, every one by a declared case` : "attempts not read";
    return { verdict: "GREEN", lines: [`${cases.length} cases read with the network refused; ${declaredFailed} failed and every one is on the declared list (lib/live-sources.ts); ${seen}.`] };
  }
  const lines: string[] = [];
  if (undeclared.length > 0) {
    lines.push(
      `${undeclared.length} case(s) fail with the network refused and are not on the declared list, so their verdict reads a source outside the tree:`,
      ...undeclared.map((c) => `UNDECLARED: ${c.file} :: ${c.classname ? `${c.classname} > ` : ""}${c.name}`),
    );
  }
  if (undeclaredTries.length > 0) {
    lines.push(
      `${undeclaredTries.length} case(s) tried to reach a host outside the machine and are not on the declared list, whether they failed, passed or skipped afterwards:`,
      ...undeclaredTries.map((t) => `UNDECLARED ATTEMPT: ${t.label} -> ${t.hosts.join(", ")}`),
    );
  }
  lines.push("Add each to LIVE_SOURCE_CASES in lib/live-sources.ts, or make the case read nothing outside the tree (ADR-048, row 2).");
  return { verdict: "RED", lines };
}

/**
 * The case an attempt belongs to: the case of its file that starts at or above
 * the attempt's line, nearest first. null when the line is above every case
 * (a hook or the top level of the file) or the attempt has no file.
 */
export function caseOfAttempt(a: Attempt, cases: readonly SuiteCase[]): SuiteCase | null {
  return casesOfAttempt(a, cases)[0] ?? null;
}

/**
 * Every case that starts on the nearest line at or above the attempt: cases
 * built by `test.each` or a loop share one `line=`, and the log cannot tell
 * which of them made the attempt, so all of them are charged.
 */
export function casesOfAttempt(a: Attempt, cases: readonly SuiteCase[]): SuiteCase[] {
  let bestLine = 0;
  for (const c of cases) {
    if (c.file === a.file && c.line && c.line <= a.line && c.line > bestLine) bestLine = c.line;
  }
  return bestLine === 0 ? [] : cases.filter((c) => c.file === a.file && c.line === bestLine);
}

/** The live source a host belongs to, or null for a host the list has no source for. */
export function sourceOfHost(host: string): LiveSource | null {
  const h = host.toLowerCase().replace(/:\d+$/, "");
  if (h === "github.com" || h.endsWith(".github.com") || h.endsWith(".githubusercontent.com")) return "github-api";
  if (h === "npmjs.org" || h.endsWith(".npmjs.org") || h === "npmjs.com" || h.endsWith(".npmjs.com")) return "npm-registry";
  return null;
}

/**
 * The attempts no declared case accounts for, grouped by what they name. An
 * attempt with no test frame is undeclared by definition. One above every case
 * of its file (a hook, the top level) is declared when the list names that
 * file at all: the list is by case and a hook is not one.
 */
export function undeclaredAttempts(
  attempts: readonly Attempt[],
  cases: readonly SuiteCase[],
  declared: readonly LiveSourceCase[] = LIVE_SOURCE_CASES,
): Array<{ label: string; hosts: string[] }> {
  const byLabel = new Map<string, Set<string>>();
  for (const a of attempts) {
    let label: string | null;
    if (a.file === "") {
      label = a.via ? `(no test frame on the stack; called from ${a.via})` : "(no test frame on the stack)";
    } else {
      const owners = casesOfAttempt(a, cases);
      if (owners.length > 0) {
        const bad = owners.filter((c) => !isDeclared(c, declared));
        for (const c of bad) {
          const l = `${a.file} :: ${c.classname ? `${c.classname} > ` : ""}${c.name}`;
          byLabel.set(l, (byLabel.get(l) ?? new Set()).add(a.host));
        }
        continue;
      }
      // Excused only by an entry that names a hook or the load itself: a file that
      // declares one reading case does not thereby declare every hook in it.
      // And only for the source its host belongs to: a file declared for the GitHub API
      // does not thereby declare a read of the npm registry (an unknown host is declared by none).
      const source = sourceOfHost(a.host);
      label = declared.some((d) => d.file === a.file && d.source === source && (d.name === "(unnamed)" || d.name === FILE_LOAD_NAME)) ? null : `${a.file} (outside any case: a hook or the top level)`;
    }
    if (label === null) continue;
    byLabel.set(label, (byLabel.get(label) ?? new Set()).add(a.host));
  }
  return [...byLabel].map(([label, hosts]) => ({ label, hosts: [...hosts].sort() }));
}

/** The live-board plan items, which the stage ladder's own case reads (ADR-042 Decision 1). */
export function liveBoardItemIds(): readonly string[] {
  return LIVE_BOARD_ITEM_IDS;
}

if (import.meta.main) {
  const path = process.argv[2];
  if (!path) {
    console.error("usage: bun lib/live-sources.ts <junit.xml> [bun-console.log [attempts.jsonl]]");
    process.exit(2);
  }
  const logPath = process.argv[3];
  let xml = "";
  try {
    xml = readFileSync(path, "utf8");
  } catch (e) {
    console.error(`UNMEASURED: ${path} could not be read: ${(e as Error).message}`);
    process.exit(1);
  }
  let log = "";
  if (logPath) {
    try {
      log = readFileSync(logPath, "utf8");
    } catch (e) {
      // Without the log a file that failed to load is invisible: not GREEN.
      console.error(`UNMEASURED: ${logPath} could not be read: ${(e as Error).message}`);
      process.exit(1);
    }
    if (!isBunRunLog(log)) {
      console.error(`UNMEASURED: ${logPath} is not bun's console log of a finished run (no "Ran N tests across M files." line), so a file that failed to load would be invisible.`);
      process.exit(1);
    }
  }
  const attemptsPath = process.argv[4];
  // No path is a refusal, not a skip: dropping the argument must not drop the check.
  let attemptsLog: AttemptsLog | undefined = attemptsPath ? undefined : { ok: false, why: "no attempts log path was given (argv[4])" };
  if (attemptsPath) {
    try {
      attemptsLog = parseAttempts(readFileSync(attemptsPath, "utf8"));
    } catch (e) {
      // The preload creates the file when it loads, so a missing one means it never ran.
      attemptsLog = { ok: false, why: `${attemptsPath} could not be read: ${(e as Error).message}` };
    }
  }
  const reading = noNetworkReading(xml, LIVE_SOURCE_CASES, log, attemptsLog);
  for (const line of reading.lines) console.log(line);
  process.exit(reading.verdict === "GREEN" ? 0 : 1);
}
