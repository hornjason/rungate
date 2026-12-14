/**
 * The run reading for a pre-PR artefact, over merged pull requests (#3201,
 * ADR-033 decision 5 and "Not decided here").
 *
 * `prePrEvidenceViolations` judges one body. This reads a window of merged
 * pull requests through that same function and reports, for one criterion,
 * how many owed the artefact, how many showed it, and how many owing pull
 * requests in a row, most recent merge first, showed it. It picks no
 * threshold: how long a streak an observed run needs is still open.
 *
 * Nothing here claims the criterion. ADR-033 decision 5 says the tick comes
 * from an observed run, so the id sits in a string constant and never in a
 * title, as in `test/pre-pr-evidence.test.ts`.
 */

import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  type MergedPullRequest,
  parseGhPrList,
  readPrePrEvidence,
  renderPrePrEvidenceReading,
  RUN_PROOF_STREAK,
  readRunProofWindowStart,
  recordRunProof,
  runProofRecordConfig,
  runProofRefusal,
  runProofWriteRefusal,
  runProofText,
  windowBound,
  windowStartRefusal,
} from "../lib/pre-pr-evidence-reading";
import { flipCheckboxes, withProofLine } from "../scripts/sync-sc-status";
import { evidenceViolations } from "../lib/spec-evidence";

const A1 = "CRC-A1";
const CMD = "bun test";
const FENCE = "```";
const HUMAN = { login: "a-person", __typename: "User" };

const SHOWN_BODY = `Fixes #9\n\n${FENCE}\n$ bun test test/x.test.ts\n 3 pass\n 0 fail\n${FENCE}\n`;
const MISSING_BODY = "Fixes #9\n\nAll tests pass.\n";

let clock = 0;
/** A pull request merged one minute after the previous one built, unless `mergedAt` says otherwise. */
function pr(number: number, shown: boolean, over: Partial<MergedPullRequest> = {}): MergedPullRequest {
  clock += 1;
  const changedPaths = over.changedPaths ?? ["lib/x.ts"];
  return {
    number,
    mergedAt: new Date(Date.UTC(2026, 11, 1, 0, clock)).toISOString(),
    body: shown ? SHOWN_BODY : MISSING_BODY,
    changedPaths,
    changedFiles: changedPaths.length,
    author: HUMAN,
    ...over,
  };
}

const SESSION_RECORD = { changedPaths: ["project-state.json", "PROJECT-STATE.md"] };
const ADR_ONLY = { changedPaths: ["docs/adr/ADR-099-x.md"] };

describe("what the reading counts", () => {
  test("each owing pull request is read shown or missing by the same function a body is judged by", () => {
    const r = readPrePrEvidence([pr(1, true), pr(2, false), pr(3, true), pr(4, false), pr(5, true)], A1, CMD);
    expect(r.reading).toBe("MEASURED");
    expect(r.owed).toBe(5);
    expect(r.shown).toBe(3);
    expect(r.missing).toEqual([2, 4]);
    expect(r.rows.map(x => x.read)).toEqual(["shown", "missing", "shown", "missing", "shown"]);
  });

  test("#3555: the agent test command passed in options reads as shown, and without it the same body reads missing", () => {
    const AGENT = "bun scripts/agent-test.ts";
    const body = `Fixes #9\n\n${FENCE}\n${AGENT}\nagent-test: 46 suites, 1785 pass, 0 fail\n${FENCE}\n`;
    const window = [pr(1, true), pr(2, false, { body })];
    expect(readPrePrEvidence(window, A1, CMD).missing).toEqual([2]);
    const r = readPrePrEvidence(window, A1, CMD, { agentTestCommand: AGENT });
    expect(r.missing).toEqual([]);
    expect(r.shown).toBe(2);
    expect(renderPrePrEvidenceReading(r)).toContain(AGENT);
  });

  test("the command is the one passed in: output under another command reads missing", () => {
    const window = [pr(1, true), pr(2, true)];
    expect(readPrePrEvidence(window, A1, CMD).shown).toBe(2);
    expect(readPrePrEvidence(window, A1, "npm test").missing).toEqual([1, 2]);
  });

  test("each criterion is read by its own violation: output with no review section is shown for one and missing for the other", () => {
    const A2 = "CRC-A2";
    const window = [pr(1, true)];
    expect(readPrePrEvidence(window, A1, CMD).rows[0]!.read).toBe("shown");
    expect(readPrePrEvidence(window, A2, CMD).rows[0]!.read).toBe("missing");
    const reviewed = [pr(2, false, { body: `${MISSING_BODY}\n## Pre-PR review\n\nNo findings.\n` })];
    expect(readPrePrEvidence(reviewed, A1, CMD).rows[0]!.read).toBe("missing");
    expect(readPrePrEvidence(reviewed, A2, CMD).rows[0]!.read).toBe("shown");
  });

  test("a session record and an ADR-only pull request are exempt, counted apart from the owing ones", () => {
    const r = readPrePrEvidence([pr(1, false, SESSION_RECORD), pr(2, true), pr(3, false, ADR_ONLY)], A1, CMD);
    expect(r.owed).toBe(1);
    expect(r.exempt).toBe(2);
    expect(r.missing).toEqual([]);
    expect(r.rows.map(x => x.read)).toEqual(["exempt", "shown", "exempt"]);
  });

  test("a file list shorter than GitHub's count is unmeasured, never judged on the paths it happened to hold", () => {
    // The first 100 paths all under docs/adr/ would read as exempt; the rest are unknown.
    const first = pr(1, true);
    const cut = pr(2, false, { changedPaths: ["docs/adr/ADR-099-x.md"], changedFiles: 101 });
    const r = readPrePrEvidence([first, cut], A1, CMD);
    expect(r.unmeasured).toEqual([2]);
    expect(r.owed).toBe(1);
    expect(r.exempt).toBe(0);
    expect(r.rows[1]!.read).toBe("unmeasured");
  });
});

describe("the streak", () => {
  test("counts owing pull requests that showed it, most recent merge first, up to the first that did not", () => {
    const r = readPrePrEvidence([pr(1, true), pr(2, false), pr(3, true), pr(4, true), pr(5, true)], A1, CMD);
    expect(r.streak).toBe(3);
  });

  test("a missing most-recent pull request ends it at zero, however many came before", () => {
    expect(readPrePrEvidence([pr(1, true), pr(2, true), pr(3, false)], A1, CMD).streak).toBe(0);
  });

  test("an exempt pull request neither extends nor breaks it", () => {
    const r = readPrePrEvidence([pr(1, false), pr(2, true), pr(3, false, SESSION_RECORD), pr(4, true)], A1, CMD);
    expect(r.streak).toBe(2);
  });

  test("an unmeasured pull request ends it: a run nobody read is not a run that showed it", () => {
    const first = pr(1, true);
    const cut = pr(2, true, { changedFiles: 101 });
    expect(readPrePrEvidence([first, cut, pr(3, true)], A1, CMD).streak).toBe(1);
  });

  test("merge time orders it, not the pull request number or the order the window arrived in", () => {
    // #10 merged last but has the lowest number; the window arrives newest first, as gh lists it.
    const window = [
      pr(10, false, { mergedAt: "2026-12-01T09:00:00Z" }),
      pr(30, true, { mergedAt: "2026-12-01T08:00:00Z" }),
      pr(20, true, { mergedAt: "2026-12-01T07:00:00Z" }),
    ];
    const r = readPrePrEvidence(window, A1, CMD);
    expect(r.streak).toBe(0);
    expect(r.rows.map(x => x.number)).toEqual([20, 30, 10]);
  });
});

describe("a reading that could not be taken says so", () => {
  test("an empty window is UNMEASURED, not a rate of nothing out of nothing", () => {
    const r = readPrePrEvidence([], A1, CMD);
    expect(r.reading).toBe("UNMEASURED");
    expect(r.reason).toContain("no merged pull request owed");
  });

  test("a window where every pull request is exempt is UNMEASURED", () => {
    expect(readPrePrEvidence([pr(1, false, SESSION_RECORD), pr(2, false, ADR_ONLY)], A1, CMD).reading).toBe("UNMEASURED");
  });

  test("a criterion the body check has no rule for reads every pull request exempt, so the reading is UNMEASURED and names it", () => {
    const r = readPrePrEvidence([pr(1, false), pr(2, true)], "CRC-Z9", CMD);
    expect(r.rows.map(x => x.read)).toEqual(["exempt", "exempt"]);
    expect(r.reading).toBe("UNMEASURED");
    expect(r.reason).toContain("CRC-Z9");
  });

  test("a page that reached its limit is UNMEASURED: it may not reach back to the start of the window", () => {
    const window = [pr(1, true), pr(2, true), pr(3, true)];
    expect(readPrePrEvidence(window, A1, CMD, { limit: 3 }).reading).toBe("UNMEASURED");
    expect(readPrePrEvidence(window, A1, CMD, { limit: 3 }).reason).toContain("limit");
    expect(readPrePrEvidence(window, A1, CMD, { limit: 4 }).reading).toBe("MEASURED");
  });

  test("a limit above GitHub's 1000-result search cap is read as the cap: a page of 1000 never fills a limit of 5000, and is still cut", () => {
    const page = (n: number) => Array.from({ length: n }, (_, i) => pr(i + 1, true));
    const full = readPrePrEvidence(page(1000), A1, CMD, { limit: 5000 });
    expect(full.reading).toBe("UNMEASURED");
    expect(full.reason).toContain("GitHub's search cap of 1000");
    // The control: one row short of the cap is a page GitHub did not cut, so the refusal above is the cap's.
    expect(readPrePrEvidence(page(999), A1, CMD, { limit: 5000 }).reading).toBe("MEASURED");
    // At the largest limit the script accepts, the cap is what bound the page, so the advice is not one the parser refuses.
    const atCap = readPrePrEvidence(page(1000), A1, CMD, { limit: 1000 }).reason;
    expect(atCap).toContain("GitHub's search cap of 1000");
    expect(atCap).not.toContain("Raise the limit");
  });

  test("a window with a start and no page size is UNMEASURED: whether the page reaches back to its start cannot be told", () => {
    // 30 rows is gh's default page: a library caller that names the start and not the size gets no fill check otherwise.
    const page = Array.from({ length: 30 }, (_, i) => pr(i + 1, true));
    const since = "2026-11-01T00:00:00Z";
    const unsized = readPrePrEvidence(page, A1, CMD, { since });
    expect(unsized.reading).toBe("UNMEASURED");
    expect(unsized.reason).toContain("no page size");
    // The control: the same page with the size it was fetched with, one above its rows, did not fill and reads MEASURED.
    expect(readPrePrEvidence(page, A1, CMD, { since, limit: 31 }).reading).toBe("MEASURED");
    // A window with no start has no start to fall short of, so the rows are the whole cohort the caller passed.
    expect(readPrePrEvidence(page, A1, CMD).reading).toBe("MEASURED");
  });

  test("a filled saved page is told to be saved again, never to raise a limit that would re-read the same rows", () => {
    const window = [pr(1, true), pr(2, true), pr(3, true)];
    const filled = readPrePrEvidence(window, A1, CMD, { limit: 3, saved: true });
    expect(filled.reading).toBe("UNMEASURED");
    expect(filled.reason).toContain("Save it again with a larger limit");
    expect(filled.reason).not.toContain("Raise the limit");
    const capped = readPrePrEvidence(Array.from({ length: 1000 }, (_, i) => pr(i + 1, true)), A1, CMD, { limit: 1000, saved: true });
    expect(capped.reason).toContain("Save it again over a narrower window");
  });

  test("pull requests merged after the window's end are dropped, so a re-take reads the same cohort", () => {
    const window = [pr(1, true, { mergedAt: "2026-12-01T00:00:00Z" }), pr(2, false, { mergedAt: "2026-12-02T00:00:00Z" })];
    const r = readPrePrEvidence(window, A1, CMD, { until: "2026-12-01T00:00:00Z" });
    expect(r.rows.map(x => x.number)).toEqual([1]);
    expect(r.streak).toBe(1);
  });

  test("pull requests merged before the window's start are dropped, whatever the source returned", () => {
    const window = [pr(1, false, { mergedAt: "2026-11-29T00:00:00Z" }), pr(2, true, { mergedAt: "2026-12-01T00:00:00Z" })];
    const r = readPrePrEvidence(window, A1, CMD, { since: "2026-11-30T00:00:00Z", limit: 200 });
    expect(r.rows.map(x => x.number)).toEqual([2]);
    expect(r.missing).toEqual([]);
  });
});

describe("a window bound is one GitHub's search reads as a time", () => {
  test("a date, or a date and time with a zone, is accepted and put in UTC whole seconds", () => {
    expect(windowBound("2026-11-30")).toBe("2026-11-30T00:00:00Z");
    expect(windowBound("2026-11-30T14:03:33Z")).toBe("2026-11-30T14:03:33Z");
    expect(windowBound("2026-11-30T09:03:33-05:00")).toBe("2026-11-30T14:03:33Z");
    expect(windowBound("2026-11-30T14:03Z")).toBe("2026-11-30T14:03:00Z");
  });

  test("what Date.parse takes and GitHub would search as text is refused", () => {
    // A space splits the qualifier: GitHub searches the text `00:00`, and 8 of 69 came back.
    expect(windowBound("2026-11-30 00:00")).toBeNull();
    // No zone is read in local time by JavaScript and in UTC by nobody in particular.
    expect(windowBound("2026-11-30T00:00:00")).toBeNull();
    expect(windowBound("yesterday")).toBeNull();
    expect(windowBound("Nov 30 2026")).toBeNull();
    expect(windowBound("2026-13-45")).toBeNull();
  });

  test("a day the month does not have is refused, not rolled into the next month", () => {
    // Bun's Date.parse reads 2026-02-31 as 2026-03-03: the window would start where nobody typed.
    expect(windowBound("2026-02-31")).toBeNull();
    expect(windowBound("2026-02-29")).toBeNull();
    expect(windowBound("2026-04-31T10:00:00Z")).toBeNull();
    // Hour 24 is ISO for the next day's midnight, the same roll by another name.
    expect(windowBound("2026-11-30T24:00Z")).toBeNull();
    expect(windowBound("2028-02-29")).toBe("2028-02-29T00:00:00Z");
  });

  test("a date-only end bound runs through the day it names, as a date-only start bound begins it", () => {
    expect(windowBound("2026-12-01", "end")).toBe("2026-12-01T23:59:59Z");
    expect(windowBound("2026-12-01", "start")).toBe("2026-12-01T00:00:00Z");
    // A time the caller typed is the time they meant, at either end.
    expect(windowBound("2026-12-01T08:44:36Z", "end")).toBe("2026-12-01T08:44:36Z");
    const window = [pr(1, true, { mergedAt: "2026-12-01T03:00:00Z" }), pr(2, true, { mergedAt: "2026-12-02T00:00:00Z" })];
    const r = readPrePrEvidence(window, A1, CMD, { until: windowBound("2026-12-01", "end")! });
    expect(r.rows.map(x => x.number)).toEqual([1]);
  });
});

describe("a bound the library cannot read is refused, never read as no bound", () => {
  test("an unparseable since or until throws rather than keeping every row", () => {
    const window = [pr(1, true, { mergedAt: "2020-01-01T00:00:00Z" })];
    expect(() => readPrePrEvidence(window, A1, CMD, { since: "yesterday" })).toThrow("since");
    expect(() => readPrePrEvidence(window, A1, CMD, { until: "soon" })).toThrow("until");
  });
});

describe("reading gh's own output", () => {
  const gh = (over: Record<string, unknown> = {}) => ({
    number: 7,
    mergedAt: "2026-12-01T00:00:00Z",
    body: SHOWN_BODY,
    files: [{ path: "lib/x.ts", additions: 1, deletions: 0 }],
    changedFiles: 1,
    author: { id: "U_x", is_bot: false, login: "a-person", name: "" },
    ...over,
  });

  test("a person's pull request keeps its login and reads as a User", () => {
    const { prs, malformed } = parseGhPrList([gh()]);
    expect(malformed).toEqual([]);
    expect(prs[0]!.author).toEqual({ login: "a-person", __typename: "User" });
    expect(prs[0]!.changedPaths).toEqual(["lib/x.ts"]);
  });

  test("a bot reads as a Bot under the login GraphQL gives it, without gh's app/ prefix", () => {
    const { prs } = parseGhPrList([gh({ author: { id: "B_x", is_bot: true, login: "app/renovate", name: "" } })]);
    expect(prs[0]!.author).toEqual({ login: "renovate", __typename: "Bot" });
  });

  test("an element missing a field is kept as malformed and named, and the rest are still read", () => {
    const { prs, malformed } = parseGhPrList([gh({ number: 8, files: undefined }), gh({ number: 9 })]);
    expect(prs.map(p => p.number)).toEqual([9]);
    expect(malformed).toEqual([{ number: 8, mergedAt: "2026-12-01T00:00:00Z", detail: expect.stringContaining("files") }]);
  });

  test("a missing author is malformed, because the update bot's bump would read as owing; a null one is nobody", () => {
    const { prs, malformed } = parseGhPrList([gh({ number: 8, author: undefined }), gh({ number: 9, author: null })]);
    expect(malformed.map(m => m.number)).toEqual([8]);
    expect(malformed[0]!.detail).toContain("author");
    expect(prs.map(p => [p.number, p.author])).toEqual([[9, null]]);
  });

  test("the update bot's bump, as gh lists it, reads exempt end to end; the same change from a person owes it", () => {
    const bump = { body: "Update dependency x", files: [{ path: "package.json" }], changedFiles: 1 };
    const bot = parseGhPrList([gh({ ...bump, author: { id: "B", is_bot: true, login: "app/renovate", name: "" } })]);
    const person = parseGhPrList([gh({ ...bump, author: { id: "U", is_bot: false, login: "renovate", name: "" } })]);
    expect(readPrePrEvidence(bot.prs, A1, CMD).rows[0]!.read).toBe("exempt");
    expect(readPrePrEvidence(person.prs, A1, CMD).rows[0]!.read).toBe("missing");
  });

  test("a malformed element with no merge time sorts newest and ends the streak, whatever its number", () => {
    const shown = [1, 2, 3, 4].map(n => gh({ number: 100 + n, mergedAt: `2026-12-01T0${n}:00:00Z` }));
    for (const number of [1, 999]) {
      const { prs, malformed } = parseGhPrList([gh({ number, mergedAt: undefined }), ...shown]);
      const r = readPrePrEvidence(prs, A1, CMD, { malformed });
      expect(r.rows[r.rows.length - 1]!.number).toBe(number);
      expect(r.streak).toBe(0);
    }
  });

  test("a payload that is not a list is refused, not read as an empty window", () => {
    expect(() => parseGhPrList({ data: [] })).toThrow(/list/);
  });

  test("a malformed element reads unmeasured in the reading and ends the streak", () => {
    const { prs, malformed } = parseGhPrList([gh({ number: 8, mergedAt: "2026-12-01T02:00:00Z", body: 5 }), gh({ number: 9 })]);
    const r = readPrePrEvidence(prs, A1, CMD, { malformed });
    expect(r.unmeasured).toEqual([8]);
    expect(r.streak).toBe(0);
  });
});

describe("what it prints", () => {
  test("the counts, the streak, the command and every pull request's read", () => {
    const out = renderPrePrEvidenceReading(readPrePrEvidence([pr(41, false), pr(42, true), pr(43, true)], A1, CMD));
    expect(out).toContain(`${A1}: MEASURED`);
    expect(out).toContain("2 of 3");
    expect(out).toContain("streak 2");
    expect(out).toContain("`bun test`");
    expect(out).toMatch(/#41 \S+ missing/);
    expect(out).toMatch(/#43 \S+ shown/);
  });

  test("an UNMEASURED reading prints its reason and no rate", () => {
    const out = renderPrePrEvidenceReading(readPrePrEvidence([], A1, CMD));
    expect(out).toContain(`${A1}: UNMEASURED`);
    expect(out).not.toMatch(/\d+ of \d+/);
  });
});

describe("the script", () => {
  const SCRIPT = join(import.meta.dir, "..", "scripts", "pre-pr-evidence-reading.ts");
  const ROOT = join(import.meta.dir, "..");
  const run = (...args: string[]) => Bun.spawnSync(["bun", SCRIPT, ...args], { cwd: ROOT, env: { ...process.env, NO_COLOR: "1" } });

  const scratch = () => mkdtempSync(join(tmpdir(), "pre-pr-reading-"));
  /** A page as `--save` writes it: gh's items with the limit and window they were fetched with. */
  const saved = (items: unknown[], over: Record<string, unknown> = {}) => {
    const path = join(scratch(), "prs.json");
    writeFileSync(path, JSON.stringify({ limit: 30, since: "2026-11-01T00:00:00Z", until: null, prs: items, ...over }));
    return path;
  };
  const ghItem = (number: number, body: string, mergedAt: string, paths = ["lib/x.ts"]) => ({
    number,
    mergedAt,
    body,
    files: paths.map(path => ({ path })),
    changedFiles: paths.length,
    author: { id: "U_x", is_bot: false, login: "a-person", name: "" },
  });

  test("a saved window prints a MEASURED reading under this checkout's test command and exits 0", () => {
    const file = saved([ghItem(2, SHOWN_BODY, "2026-12-01T02:00:00Z"), ghItem(1, MISSING_BODY, "2026-12-01T01:00:00Z")]);
    const r = run("--from", file, "--project", ROOT);
    expect(r.stdout.toString()).toContain(`${A1}: MEASURED`);
    expect(r.stdout.toString()).toContain("1 of 2");
    expect(r.stdout.toString()).toContain("streak 1");
    expect(r.exitCode).toBe(0);
  });

  test("a saved window with nothing owed prints UNMEASURED and exits non-zero", () => {
    const file = saved([ghItem(1, MISSING_BODY, "2026-12-01T01:00:00Z", ["project-state.json"])]);
    const r = run("--from", file, "--project", ROOT);
    expect(r.stderr.toString()).toContain("UNMEASURED: no merged pull request owed CRC-A1");
    expect(r.exitCode).not.toBe(0);
  });

  test("a saved page's own since drops what merged before it", () => {
    const items = [ghItem(2, SHOWN_BODY, "2026-12-01T02:00:00Z"), ghItem(1, MISSING_BODY, "2026-11-01T01:00:00Z")];
    const r = run("--from", saved(items, { since: "2026-11-30T00:00:00Z" }), "--project", ROOT);
    expect(r.stdout.toString()).toContain("1 of 1");
    expect(r.exitCode).toBe(0);
  });

  /** `n` owing pull requests that show the artefact, one an hour, the newest at 2026-11-30T23:00Z. */
  const items = (n: number) => Array.from({ length: n }, (_, i) => ghItem(n - i, SHOWN_BODY, new Date(Date.UTC(2026, 10, 30, 23 - i)).toISOString()));
  const savedPage = (n: number, limit = 30) => saved(items(n), { limit, since: "2026-11-23T00:00:00Z" });

  test("a bare gh array is refused: it records no page size, and gh's default page is 30", () => {
    // gh pr list --state merged --json ... with no -L: 30 rows, saved as gh printed them.
    const path = join(scratch(), "prs.json");
    writeFileSync(path, JSON.stringify(items(30)));
    const r = run("--from", path, "--project", ROOT);
    expect(r.stderr.toString()).toContain("is a bare gh array, which records no page size");
    expect(r.stdout.toString()).not.toContain("MEASURED");
    expect(r.exitCode).not.toBe(0);
  });

  test("--limit, --since or --until beside --from is refused: a size or window typed beside the file is only the operator's word", () => {
    // The page was fetched with -L 30 and holds 30 rows; a typed --limit 100 used to read it MEASURED over 30.
    for (const flag of [["--limit", "100"], ["--since", "2026-11-01"], ["--until", "2026-12-31"], ["--save", "x.json"]]) {
      const r = run("--from", savedPage(30), ...flag, "--project", ROOT);
      expect(r.stderr.toString()).toContain(`UNMEASURED: ${flag[0]} cannot be passed with --from`);
      expect(r.stdout.toString()).not.toContain("MEASURED");
      expect(r.exitCode).not.toBe(0);
    }
  });

  test("a saved page that filled the limit it was fetched with is refused, as a fetched page is", () => {
    const filled = run("--from", savedPage(30), "--project", ROOT);
    expect(filled.stderr.toString()).toContain("UNMEASURED: the page held 30 pull requests, its limit of 30");
    // A larger limit over the same file would read the same 30 rows, so the advice is to save it again.
    expect(filled.stderr.toString()).toContain("Save it again with a larger limit");
    expect(filled.stderr.toString()).not.toContain("Raise the limit");
    expect(filled.exitCode).not.toBe(0);
    // The control: one row short of the limit is a page gh did not cut, so the refusal above is the fill check's.
    const short = run("--from", savedPage(29), "--project", ROOT);
    expect(short.stdout.toString()).toContain(`${A1}: MEASURED over 29`);
    expect(short.exitCode).toBe(0);
  });

  test("a saved file is refused field by field when it is not a page --save wrote", () => {
    const cases: [Record<string, unknown>, string][] = [
      [{ limit: undefined }, "its limit is undefined"],
      [{ limit: 0 }, "its limit is 0"],
      [{ limit: 1001 }, "its limit is 1001"],
      [{ since: "2026-11-23" }, "its since is \"2026-11-23\""],
      [{ until: "soon" }, "its until is \"soon\""],
    ];
    for (const [over, says] of cases) {
      const r = run("--from", saved(items(2), over), "--project", ROOT);
      expect(r.stderr.toString()).toContain("is not a page --save wrote");
      expect(r.stderr.toString()).toContain(says);
      expect(r.exitCode).not.toBe(0);
    }
  });

  test("--save writes the page with the limit and window it was fetched with, and --from reads the same reading back", () => {
    // A stand-in gh on PATH: it records the arguments it was given and prints a page of 29.
    const bin = scratch();
    writeFileSync(join(bin, "page.json"), JSON.stringify(items(29)));
    writeFileSync(join(bin, "gh"), `#!/bin/sh\nprintf '%s\\n' "$@" > "${bin}/args"\ncat "${bin}/page.json"\n`, { mode: 0o755 });
    const env = { ...process.env, NO_COLOR: "1", PATH: `${bin}:${process.env.PATH}` };
    const out = join(scratch(), "saved.json");
    const fetched = Bun.spawnSync(["bun", SCRIPT, "--since", "2026-11-23", "--limit", "30", "--save", out, "--project", ROOT], { cwd: ROOT, env });
    expect(fetched.stdout.toString()).toContain(`${A1}: MEASURED over 29`);
    expect(fetched.exitCode).toBe(0);
    expect(readFileSync(join(bin, "args"), "utf8")).toContain("-L\n30\n");
    const page = JSON.parse(readFileSync(out, "utf8"));
    expect([page.limit, page.since, page.until, page.prs.length]).toEqual([30, "2026-11-23T00:00:00Z", null, 29]);
    const reread = run("--from", out, "--project", ROOT);
    expect(reread.stdout.toString()).toBe(fetched.stdout.toString());
    expect(reread.exitCode).toBe(0);
  });

  test("without --from it needs --since: a window with no start names no cohort", () => {
    const r = run("--project", ROOT);
    expect(r.stderr.toString()).toContain("--since");
    expect(r.exitCode).not.toBe(0);
  });

  test("a --limit above GitHub's 1000-result search cap is refused: such a page could never fill, so truncation would read MEASURED", () => {
    const r = run("--since", "2026-11-30", "--limit", "1001", "--project", ROOT);
    expect(r.stderr.toString()).toContain("--limit must be 1000 or less");
    expect(r.exitCode).not.toBe(0);
  });

  test("a --since or --until GitHub would not read as a time is refused before anything is fetched", () => {
    for (const args of [["--since", "yesterday"], ["--since", "2026-11-30 00:00"], ["--since", "2026-11-30", "--until", "soon"]]) {
      const r = run(...args, "--project", ROOT);
      expect(r.stderr.toString()).toContain(`${args[args.length - 2]} must be a date`);
      expect(r.exitCode).not.toBe(0);
    }
  });
});

describe("the run proof recorder (ADR-046)", () => {
  const START = "2026-12-01T00:00:00Z";
  /** n owing pull requests in a row that showed it, merged a minute apart from START on. */
  const run = (n: number, criterion = A1) => {
    clock = 0;
    const prs = Array.from({ length: n }, (_, i) => pr(i + 1, true));
    return readPrePrEvidence(prs, criterion, CMD, { since: START, limit: 200 });
  };
  const window = (over: Partial<{ since: string | undefined; start: string | null; streak: number }> = {}) => ({
    since: START,
    start: START as string | null,
    streak: 20,
    ...over,
  });

  test("N is the 20 ADR-046's decision 2 names, so changing it is an edit to both", () => {
    const adr = readFileSync(join(import.meta.dir, "..", "docs", "adr", "ADR-046-a-run-proof-is-a-streak-of-pull-requests-that-showed-the-artefact.md"), "utf8");
    expect(adr).toContain(`N is ${RUN_PROOF_STREAK} — proposed`);
  });

  test("a streak of exactly N since the check was live is recordable; one short is not", () => {
    expect(runProofRefusal(run(20), window())).toBeNull();
    expect(runProofRefusal(run(19), window())).toContain("streak is 19");
  });

  test("a miss in the window ends the streak, so a long run before it does not record", () => {
    clock = 0;
    const prs = [...Array.from({ length: 25 }, (_, i) => pr(i + 1, true)), pr(26, false), ...Array.from({ length: 5 }, (_, i) => pr(27 + i, true))];
    const r = readPrePrEvidence(prs, A1, CMD, { since: START, limit: 200 });
    expect(r.streak).toBe(5);
    expect(runProofRefusal(r, window())).toContain("streak is 5");
  });

  test("with the check not in CI (no window start) nothing records, however long the streak", () => {
    expect(runProofRefusal(run(30), window({ start: null }))).toContain("the window start is UNMEASURED");
    expect(windowStartRefusal(null, "the clone is shallow")).toContain("UNMEASURED (the clone is shallow)");
    expect(windowStartRefusal(START)).toBeNull();
  });

  test("a window that starts before the check reached CI does not record", () => {
    expect(runProofRefusal(run(30), window({ since: "2026-11-30T00:00:00Z" }))).toContain("before the check reached CI");
    expect(runProofRefusal(run(30), window({ since: undefined }))).toContain("before the check reached CI");
  });

  test("an UNMEASURED reading does not record", () => {
    clock = 0;
    const r = readPrePrEvidence([pr(1, true)], A1, CMD, { since: START });
    expect(r.reading).toBe("UNMEASURED");
    expect(runProofRefusal(r, window({ streak: 1 }))).toContain("UNMEASURED");
  });

  test("the second criterion reads its own streak through the same recorder", () => {
    clock = 0;
    const body = "Fixes #9\n\n## Pre-PR review\n\nNo findings.\n";
    const prs = Array.from({ length: 3 }, (_, i) => pr(i + 1, false, { body }));
    const r = readPrePrEvidence(prs, "CRC-A2", CMD, { since: START, limit: 200 });
    expect(r.streak).toBe(3);
    expect(runProofRefusal(r, window({ streak: 3 }))).toBeNull();
  });

  test("a criterion whose block already holds a proof or a waiver is refused, not ticked with the proof unwritten", () => {
    const bare = "- [ ] CRC-A1: text\n";
    expect(runProofWriteRefusal(bare, "CRC-A1", "run 2026-12-10 x", withProofLine)).toBeNull();
    for (const held of ["proved-by: run 2026-12-01 old", "waived-by: jason"]) {
      const spec = `- [ ] CRC-A1: text\n      ${held}\n`;
      expect(runProofWriteRefusal(spec, "CRC-A1", "run 2026-12-10 x", withProofLine)).toContain("already carries");
    }
    expect(runProofWriteRefusal("- [x] CRC-A1: text\n", "CRC-A1", "p", withProofLine)).toContain("not an unticked criterion");
  });

  describe("recordRunProof: the whole --record step, with a live window start", () => {
    const SPEC = "X-SPEC.md";
    const setup = (block: string) => {
      const dir = mkdtempSync(join(tmpdir(), "record-run-proof-"));
      writeFileSync(join(dir, SPEC), block);
      return dir;
    };
    const call = (dir: string, r: ReturnType<typeof run>, over: Partial<{ start: string | null; page: { since: string; limit: number } }> = {}) =>
      recordRunProof({
        reading: r,
        page: over.page ?? { since: START, limit: 200 },
        start: over.start === undefined ? START : over.start,
        streak: 20,
        date: "2026-12-10",
        specText: readFileSync(join(dir, SPEC), "utf8"),
        writer: withProofLine,
        flip: (id, proof) => flipCheckboxes(SPEC, [id], dir, false, new Map([[id, proof]])),
      });

    test("a streak of 20 ticks the criterion and writes the proof naming the last row's merge time and the page limit", () => {
      const dir = setup("- [ ] CRC-A1: text\n");
      const r = run(20);
      const done = call(dir, r);
      const until = r.rows[r.rows.length - 1]!.mergedAt;
      expect(done).toEqual({
        proof: `run 2026-12-10 bun scripts/pre-pr-evidence-reading.ts --criterion CRC-A1 --since ${START} --until ${until} --limit 200`,
      });
      const after = readFileSync(join(dir, SPEC), "utf8");
      expect(after).toContain("- [x] CRC-A1: text");
      expect(after).toContain(`proved-by: ${(done as { proof: string }).proof}`);
    });

    test("each refusal leaves the spec byte for byte as it was", () => {
      const held = "- [ ] CRC-A1: text\n      waived-by: jason\n";
      const cases: Array<[string, string, ReturnType<typeof call>]> = [];
      for (const [name, block, r, over] of [
        ["short streak", "- [ ] CRC-A1: text\n", run(19), {}],
        ["no window start", "- [ ] CRC-A1: text\n", run(20), { start: null }],
        ["held waiver", held, run(20), {}],
        ["ticked already", "- [x] CRC-A1: text\n", run(20), {}],
      ] as const) {
        const dir = setup(block);
        const done = call(dir, r, over);
        expect("refusal" in done, name).toBe(true);
        expect(readFileSync(join(dir, SPEC), "utf8"), name).toBe(block);
        cases.push([name, block, done]);
      }
      expect(cases).toHaveLength(4);
    });
  });

  test("the proof text is `run <date> <command>` and its command names both ends and the page size", () => {
    const r = run(3);
    const text = runProofText(r, { date: "2026-12-10", since: START, until: "2026-12-01T00:03:00Z", limit: 200 });
    expect(text).toBe(
      `run 2026-12-10 bun scripts/pre-pr-evidence-reading.ts --criterion ${A1} --since ${START} --until 2026-12-01T00:03:00Z --limit 200`,
    );
  });

  test("written by the tick's own writer, the proof passes the evidence audit and a hand-written blank does not", () => {
    const spec = readFileSync(join(import.meta.dir, "..", "specs", "CODE-REVIEW-CONVERGENCE-SPEC.md"), "utf8");
    const dir = mkdtempSync(join(tmpdir(), "run-proof-"));
    const specsDir = join(dir, "specs");
    Bun.spawnSync(["mkdir", "-p", specsDir]);
    writeFileSync(join(specsDir, "S.md"), spec);
    const proof = runProofText(run(3), { date: "2026-12-10", since: START, until: "2026-12-01T00:03:00Z", limit: 200 });
    expect(flipCheckboxes("S.md", [A1], specsDir, false, new Map([[A1, proof]]))).toBe(1);
    const after = readFileSync(join(specsDir, "S.md"), "utf8");
    expect(after).toContain(`proved-by: ${proof}`);
    expect(evidenceViolations(after, "2026-12-10").filter(v => v.id === A1)).toEqual([]);
    // The control: the same tick with no proof is refused by the same audit, so the line above is what satisfied it.
    writeFileSync(join(specsDir, "S.md"), spec);
    flipCheckboxes("S.md", [A1], specsDir, false);
    const bare = readFileSync(join(specsDir, "S.md"), "utf8");
    expect(evidenceViolations(bare, "2026-12-10").filter(v => v.id === A1).map(v => v.code)).toEqual(["TICKED_WITHOUT_EVIDENCE"]);
  });

  /** A scratch repository whose commits carry the dates the test hands them, so the derived start is a known instant. */
  const PIN_FILE = ".github/workflows/closing-references.yml";
  function repo(): { dir: string; git: (...a: string[]) => string; commit: (pin: string | null, at: string, msg?: string) => void } {
    const dir = mkdtempSync(join(tmpdir(), "window-start-"));
    const git = (...a: string[]): string => {
      const r = Bun.spawnSync(["git", "-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...a], {
        env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" },
      });
      if (r.exitCode !== 0) throw new Error(`git ${a.join(" ")}: ${r.stderr.toString()}`);
      return r.stdout.toString();
    };
    git("init", "-q", "-b", "main");
    let n = 0;
    const commit = (pin: string | null, at: string, msg = "c"): void => {
      mkdirSync(join(dir, ".github", "workflows"), { recursive: true });
      if (pin !== null) writeFileSync(join(dir, PIN_FILE), `run: bunx rungate@${pin} audit\n`);
      writeFileSync(join(dir, `other-${++n}.txt`), `${n}\n`);
      git("add", "-A");
      const r = Bun.spawnSync(
        ["git", "-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "commit", "-q", "-m", msg],
        { env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_AUTHOR_DATE: at, GIT_COMMITTER_DATE: at } },
      );
      if (r.exitCode !== 0) throw new Error(r.stderr.toString());
    };
    return { dir, git, commit };
  }

  test("the window start is the time of the commit that moved the pin to its current version", () => {
    const { dir, commit } = repo();
    commit("0.0.1", "2026-12-01T10:00:00Z");
    commit("0.0.2", "2026-12-02T11:22:33Z");
    commit("0.0.2", "2026-12-03T00:00:00Z", "an unrelated change that leaves the pin alone");
    expect(readRunProofWindowStart(dir)).toEqual({ start: "2026-12-02T11:22:33Z" });
  });

  test("a pin that moved away and came back starts at the commit that brought it back", () => {
    const { dir, commit } = repo();
    commit("0.0.1", "2026-12-01T10:00:00Z");
    commit("0.0.2", "2026-12-02T10:00:00Z");
    commit("0.0.1", "2026-12-03T10:00:00Z");
    expect(readRunProofWindowStart(dir).start).toBe("2026-12-03T10:00:00Z");
  });

  test("a candidate-to-final pin of the same X.Y.Z does not move the start", () => {
    const { dir, commit } = repo();
    commit("0.0.1", "2026-12-01T10:00:00Z");
    commit("0.0.2-rc.1", "2026-12-02T10:00:00Z");
    commit("0.0.2", "2026-12-03T10:00:00Z");
    expect(readRunProofWindowStart(dir).start).toBe("2026-12-02T10:00:00Z");
  });

  test("a merge commit on the first-parent line gives the merge's time, not the branch commit's", () => {
    const { dir, git, commit } = repo();
    commit("0.0.1", "2026-12-01T10:00:00Z");
    git("checkout", "-q", "-b", "feature");
    commit("0.0.3", "2026-12-02T10:00:00Z", "the branch commit that moves the pin");
    git("checkout", "-q", "main");
    commit("0.0.1", "2026-12-03T10:00:00Z", "main moves on meanwhile");
    const at = "2026-12-04T09:08:07Z";
    const merged = Bun.spawnSync(["git", "-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "merge", "--no-ff", "-q", "-m", "merge", "feature"], {
      env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_AUTHOR_DATE: at, GIT_COMMITTER_DATE: at },
    });
    expect(merged.exitCode, merged.stderr.toString()).toBe(0);
    expect(readRunProofWindowStart(dir)).toEqual({ start: at });
  });

  test("with no pin in the file, or no file, the start is UNMEASURED with the reason, and --record refuses before any fetch", () => {
    const { dir, commit } = repo();
    commit(null, "2026-12-01T10:00:00Z");
    const none = readRunProofWindowStart(dir);
    expect(none.start).toBeNull();
    expect(none.reason).toContain("holds no `rungate@X.Y.Z` pin");
    expect(readRunProofWindowStart(mkdtempSync(join(tmpdir(), "window-start-nogit-"))).start).toBeNull();
    // The script, in that checkout, with a PATH that holds git and no gh: a refusal after the fetch would read "gh pr list".
    const bin = mkdtempSync(join(tmpdir(), "window-start-bin-"));
    symlinkSync(Bun.which("git")!, join(bin, "git"));
    const r = Bun.spawnSync([process.execPath, join(import.meta.dir, "..", "scripts", "pre-pr-evidence-reading.ts"), "--since", START, "--project", dir, "--record"], {
      env: { ...process.env, NO_COLOR: "1", PATH: bin },
    });
    expect(r.exitCode).toBe(1);
    expect(r.stderr.toString()).toContain("not recorded: the window start is UNMEASURED");
    expect(r.stderr.toString()).toContain("holds no `rungate@X.Y.Z` pin");
    expect(r.stderr.toString()).not.toContain("gh pr list");
  });

  test("a pin file that exists but holds no pin reads UNMEASURED too", () => {
    const { dir, git, commit } = repo();
    mkdirSync(join(dir, ".github", "workflows"), { recursive: true });
    writeFileSync(join(dir, PIN_FILE), "run: echo no pin here\n");
    commit(null, "2026-12-01T10:00:00Z");
    expect(git("ls-files", PIN_FILE).trim()).toBe(PIN_FILE);
    const got = readRunProofWindowStart(dir);
    expect(got.start).toBeNull();
    expect(got.reason).toContain("holds no `rungate@X.Y.Z` pin");
  });

  test("a pin file renamed into place reads UNMEASURED: the rename is not when the pin was set", () => {
    const { dir, git, commit } = repo();
    mkdirSync(join(dir, ".github", "workflows"), { recursive: true });
    writeFileSync(join(dir, ".github", "workflows", "old-name.yml"), "run: bunx rungate@0.0.1 audit\n");
    commit(null, "2026-12-01T10:00:00Z");
    git("mv", ".github/workflows/old-name.yml", PIN_FILE);
    commit(null, "2026-12-02T10:00:00Z", "rename the workflow");
    const got = readRunProofWindowStart(dir);
    expect(got.start).toBeNull();
    expect(got.reason).toContain("was renamed");
  });

  test("the first-parent log is read without diff bodies, so no diff line is taken for a commit", () => {
    const src = readFileSync(join(import.meta.dir, "..", "lib", "pre-pr-evidence-reading.ts"), "utf8");
    expect(src.match(/"--no-patch"/g)?.length).toBe(1);
  });

  test("a shallow clone reads UNMEASURED and says so, never a start from the part of the history it holds", () => {
    const { dir, commit } = repo();
    commit("0.0.1", "2026-12-01T10:00:00Z");
    commit("0.0.2", "2026-12-02T10:00:00Z");
    const shallow = join(mkdtempSync(join(tmpdir(), "window-start-shallow-")), "c");
    const cloned = Bun.spawnSync(["git", "clone", "-q", "--depth", "1", `file://${dir}`, shallow], { env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" } });
    expect(cloned.exitCode, cloned.stderr.toString()).toBe(0);
    const got = readRunProofWindowStart(shallow);
    expect(got.start).toBeNull();
    expect(got.reason).toContain("shallow");
  });

  // A shallow clone cannot measure this: the case is skipped by name there (the reporter lists it as skipped), never passed.
  const shallowHere = Bun.spawnSync(["git", "-C", join(import.meta.dir, ".."), "rev-parse", "--is-shallow-repository"]).stdout.toString().trim() !== "false";
  test.skipIf(shallowHere)("this repository's history derives the 0.8.54 row the hand-kept table held: 2026-12-03T21:38:15Z", () => {
    // 88849337 is the 0.8.55 release commit, whose parent still pins 0.8.54 (#3605 had set the start from the same release).
    expect(readRunProofWindowStart(join(import.meta.dir, ".."), "88849337^")).toEqual({ start: "2026-12-03T21:38:15Z" });
  });

  test("the config the script spreads into recordRunProof is the derived start and the pinned streak, and the script spreads it", () => {
    const { dir, commit } = repo();
    commit("0.0.1", "2026-12-01T10:00:00Z");
    expect(runProofRecordConfig(dir)).toEqual({ start: "2026-12-01T10:00:00Z", startReason: undefined, streak: RUN_PROOF_STREAK });
    const src = readFileSync(join(import.meta.dir, "..", "scripts", "pre-pr-evidence-reading.ts"), "utf8");
    expect(src.match(/\.\.\.runProofRecordConfig\(args\.project\),/g)?.length).toBe(1);
    expect(src).not.toMatch(/\bstreak:\s/);
  });

  test("the script refuses --record for a window that starts before the derived start, before it fetches anything", () => {
    const { dir, commit } = repo();
    commit("0.0.1", "2026-12-05T10:00:00Z");
    const bin = mkdtempSync(join(tmpdir(), "window-start-bin-"));
    symlinkSync(Bun.which("git")!, join(bin, "git"));
    const r = Bun.spawnSync([process.execPath, join(import.meta.dir, "..", "scripts", "pre-pr-evidence-reading.ts"), "--since", START, "--project", dir, "--record"], {
      env: { ...process.env, NO_COLOR: "1", PATH: bin },
    });
    expect(r.exitCode).toBe(1);
    expect(r.stderr.toString()).toContain("not recorded: the window starts 2026-12-01T00:00:00Z, before the check reached CI at 2026-12-05T10:00:00Z");
    expect(r.stderr.toString()).not.toContain("gh pr list");
  });

  test("--record beside --from is refused: a saved page is not a reading that can be taken again", () => {
    const file = join(mkdtempSync(join(tmpdir(), "run-proof-")), "p.json");
    writeFileSync(file, JSON.stringify({ limit: 30, since: START, until: null, prs: [] }));
    const r = Bun.spawnSync(["bun", join(import.meta.dir, "..", "scripts", "pre-pr-evidence-reading.ts"), "--from", file, "--record"], {
      cwd: join(import.meta.dir, ".."),
      env: { ...process.env, NO_COLOR: "1" },
    });
    expect(r.exitCode).toBe(1);
    expect(r.stderr.toString()).toContain("--record cannot be passed with --from");
  });

  test("--record beside --repo is refused: the recorded command could not re-take another repository's cohort", () => {
    const r = Bun.spawnSync(["bun", join(import.meta.dir, "..", "scripts", "pre-pr-evidence-reading.ts"), "--since", START, "--repo", "o/n", "--record"], {
      cwd: join(import.meta.dir, ".."),
      env: { ...process.env, NO_COLOR: "1" },
    });
    expect(r.exitCode).toBe(1);
    expect(r.stderr.toString()).toContain("--record cannot be passed with --repo");
  });

  test("a window start that is not a time refuses everything instead of passing every window", () => {
    expect(runProofRefusal(run(30), window({ start: "not-a-time" }))).toContain("is not a time");
  });
});
