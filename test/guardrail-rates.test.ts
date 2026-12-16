/**
 * #3231, a slice of #3143: the guardrail — the revert rate and the incident
 * rate, each read over a window and over the window of the same length
 * before it, and whether either one rose.
 *
 * The code-review convergence spec's measurement section names the two rates
 * as the guardrail: if they rise, human time was moved, not saved. One rate
 * in one window cannot rise, so the reading is a comparison. This suite does
 * not tick that criterion: it is `needs: measurement`, and the case set holds
 * no confirmed row yet, so the incident half reads UNMEASURED on `main`.
 *
 * Every case runs against a real git repository built under `mkdtemp`, as
 * `test/revert-rate.test.ts` does, because the population is git's
 * first-parent line and only git can say what is on it.
 *
 * ## The shapes this suite exists for
 *
 * - A rise in EITHER rate trips the guardrail, including while the other
 *   rate is UNMEASURED (GR-1, GR-3). A measured rise is a rise.
 * - An empty or unconfirmed case set is UNMEASURED, never an incident rate
 *   of zero (GR-4). Zero over N there would read as "no incidents" while
 *   nobody has looked. So is a window holding an unconfirmed row (GR-5b):
 *   confirmation lags, so counting those as zero reads a rise as a fall.
 * - A commit at the exact instant the current window starts is in the
 *   current window only (GR-7): git's `--since` and `--until` are both
 *   inclusive, so adjacent windows sharing an edge count it twice.
 * - Both windows and both rates read one resolved commit (GR-11), so a ref
 *   that moves between reads cannot hand the comparison two histories.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { CLI_COMMANDS } from "../lib/cli-commands";
import {
  CASE_SET_REFUSED,
  NO_CONFIRMED_CASES,
  UNCONFIRMED_IN_WINDOW,
  UNPLACED_BESIDE_UNNUMBERED,
  previousWindow,
  pullRequestOf,
  readGuardrail,
  readIncidentRate,
  trendOf,
} from "../lib/guardrail-rates";
import { readIncidentCases, type IncidentCase } from "../lib/incident-cases";
import { trusting } from "./helpers/incident-case-records";
import { NOT_A_GIT_REPOSITORY, NO_MERGES_IN_WINDOW, REF_UNREAD, SHALLOW_HISTORY } from "../lib/revert-rate";
import { EXIT_REFUSED } from "../scripts/guardrail-rates";

const ROOT = join(import.meta.dir, "..");
const SCRIPT = join(ROOT, "scripts", "guardrail-rates.ts");
const CASE_TIMEOUT = 60_000;

// ── Fixture repositories ─────────────────────────────────────────

const scratch: string[] = [];
afterAll(() => {
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});

function scratchDir(label: string): string {
  const dir = mkdtempSync(join(tmpdir(), `rungate-guardrail-rates-${label}-`));
  scratch.push(dir);
  return dir;
}

const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };

/** Throws on failure: a half-built fixture makes every assertion measure the fixture. */
function git(cwd: string, args: string[], date?: string): string {
  const r = spawnSync(
    "git",
    ["-c", "user.email=fixture@example.invalid", "-c", "user.name=Fixture", "-c", "commit.gpgsign=false", "-C", cwd, ...args],
    {
      encoding: "utf-8",
      env: date ? { ...GIT_ENV, GIT_COMMITTER_DATE: date, GIT_AUTHOR_DATE: date } : GIT_ENV,
    },
  );
  if (r.status !== 0) {
    throw new Error(`fixture git ${args.join(" ")} exited ${r.status}: ${(r.stderr ?? "").trim() || "(no stderr)"}`);
  }
  return (r.stdout ?? "").trim();
}

let fileSeq = 0;
/** One commit that changes a file, at a fixed instant. Returns its sha. */
function commit(dir: string, message: string, date: string): string {
  writeFileSync(join(dir, `f${fileSeq++}.txt`), `${fileSeq}\n`);
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", message], date);
  return git(dir, ["rev-parse", "HEAD"]);
}

function repo(label: string): string {
  const dir = scratchDir(label);
  git(dir, ["init", "-q", "-b", "main"]);
  return dir;
}

/** Day N of January 2026, noon UTC. */
const jan = (day: number): string => `2026-01-${String(day).padStart(2, "0")}T12:00:00Z`;

/**
 * The current window is Jan 16 00:00 to Jan 31 00:00. The previous window is
 * the 15 days before it, ending one second before the current one starts.
 */
const WINDOW = { ref: "main", since: "2026-01-16T00:00:00Z", until: "2026-01-31T00:00:00Z" };
const PREVIOUS = { since: "2026-01-01T00:00:00Z", until: "2026-01-15T23:59:59Z" };

function row(over: Partial<IncidentCase>): IncidentCase {
  return {
    causedBy: 1,
    incident: "the fixture's defect",
    where: ["lib/x.ts"],
    fixedBy: 2,
    fixKind: "fix-forward",
    confirmedBy: "A Person",
    ...over,
  };
}

/** What GitHub says of the commit that wrote `confirmedBy: "hornjason"` on the fixture's case 3 / 4. */
const RECORD = { causedBy: 3, fixedBy: 4, confirmedBy: "hornjason", incident: "the fixture's defect", where: ["lib/x.ts"], fixKind: "fix-forward", commit: "abc", authorLogin: "hornjason", committerLogin: "web-flow", verified: true, reason: "valid" };

/**
 * Commits the case set, then its confirmation records (#4796). A record names
 * the commit that wrote the row's `confirmedBy`, so it can only be written
 * after that commit: a record whose `commit` is the placeholder "abc" is
 * stamped with the case set's commit. Returns that commit and the tip.
 */
function commitCaseSet(dir: string, rows: unknown[], records: Record<string, unknown>[], date = "2026-02-05T12:00:00Z"): { wrote: string; tip: string } {
  mkdirSync(join(dir, "evals", "incident-cases"), { recursive: true });
  writeFileSync(join(dir, "evals", "incident-cases", "cases.json"), JSON.stringify({ cases: rows }));
  const wrote = commit(dir, "Record the case set", date);
  if (records.length === 0) return { wrote, tip: wrote };
  const stamped = records.map(r => (r.commit === "abc" ? { ...r, commit: wrote } : r));
  writeFileSync(join(dir, "evals", "incident-cases", "confirmations.json"), JSON.stringify({ confirmations: stamped }));
  return { wrote, tip: commit(dir, "Record the confirmations", date) };
}

const cases = (rows: IncidentCase[]) => trusting(JSON.stringify({ cases: rows }));
const EMPTY_SET = cases([]);

/** Two merges in the previous window (#1, #2) and two in the current (#3, #4). */
function fourMerges(label: string, current4 = "The fourth change (#4)"): string {
  const dir = repo(label);
  commit(dir, "The first change (#1)", jan(2));
  commit(dir, "The second change (#2)", jan(3));
  commit(dir, "The third change (#3)", jan(17));
  commit(dir, current4, jan(18));
  return dir;
}

// ── Which pull request a merge names ─────────────────────────────

describe("#3231 guardrail: the pull request a merge names", () => {
  test("GR-8: the (#N) that ends a squash subject, or GitHub's merge-commit subject, and nothing else", () => {
    expect(pullRequestOf("The change (#12)")).toBe(12);
    // A revert's own PR is the LAST (#N), not the reverted one inside the quotes.
    expect(pullRequestOf('Revert "The change (#3)" (#4)')).toBe(4);
    expect(pullRequestOf("Merge pull request #7 from owner/branch")).toBe(7);
    expect(pullRequestOf("fix(#3): an issue reference is not a pull request")).toBeNull();
    expect(pullRequestOf("A direct push")).toBeNull();
    expect(pullRequestOf("Mentions (#5) mid-subject and ends elsewhere")).toBeNull();
  });
});

// ── The incident rate ────────────────────────────────────────────

describe("#3231 guardrail: the incident rate", () => {
  test("GR-4: an empty case set is UNMEASURED, never an incident rate of zero", () => {
    const dir = fourMerges("empty-set");
    const r = readIncidentRate(dir, WINDOW, EMPTY_SET);
    expect(r.reading).toBe("UNMEASURED");
    expect(r.unmeasuredReasons.join(" ")).toContain(NO_CONFIRMED_CASES);
    expect(r.rate).toBeNull();
    // The population was still read, so the reading says what it would have been over.
    expect(r.merges).toBe(2);
  }, CASE_TIMEOUT);

  test("GR-5: a window holding an unconfirmed row is UNMEASURED, not a window with no incident", () => {
    const dir = fourMerges("unconfirmed");
    const set = cases([
      row({ causedBy: 3, fixedBy: 4, confirmedBy: null }),
      // A confirmed row elsewhere makes the set as a whole readable.
      row({ causedBy: 1, fixedBy: 2 }),
    ]);
    const r = readIncidentRate(dir, WINDOW, set);
    expect(r.reading).toBe("UNMEASURED");
    expect(r.unmeasuredReasons.join(" ")).toContain(UNCONFIRMED_IN_WINDOW);
    expect(r.unmeasuredReasons.join(" ")).toContain("#4");
    expect(r.incidents).toEqual([]);
    expect(r.unconfirmed).toBe(1);
    expect(r.merges).toBe(2);
    expect(r.rate).toBeNull();
  }, CASE_TIMEOUT);

  test("GR-5b: confirmation lag cannot read a doubling of incidents as a fall", () => {
    // Previous: one confirmed incident in two merges. Current: two incidents
    // in two merges, neither confirmed yet. Counting them as none reads FELL.
    const dir = repo("lag");
    commit(dir, "The first change (#1)", jan(2));
    commit(dir, "The second change (#2)", jan(3));
    commit(dir, "The third change (#3)", jan(17));
    commit(dir, "The fourth change (#4)", jan(18));
    const g = readGuardrail(dir, WINDOW, {
      cases: cases([
        row({ causedBy: 1, fixedBy: 2 }),
        row({ causedBy: 1, fixedBy: 3, confirmedBy: null }),
        row({ causedBy: 2, fixedBy: 4, confirmedBy: null }),
      ]),
    });
    expect(g.incident.previous.rate).toBe(0.5);
    expect(g.incident.current.reading).toBe("UNMEASURED");
    expect(g.incident.trend).toBe("UNMEASURED");
    expect(g.verdict).toBe("UNMEASURED");
  }, CASE_TIMEOUT);

  test("GR-10: a case set that is refused makes the incident rate UNMEASURED, naming the problem", () => {
    const dir = fourMerges("refused");
    const refused = trusting(JSON.stringify({ cases: [{ causedBy: "one" }] }));
    expect(refused.reading).toBe("REFUSED");
    const r = readIncidentRate(dir, WINDOW, refused);
    expect(r.reading).toBe("UNMEASURED");
    expect(r.unmeasuredReasons.join(" ")).toContain(CASE_SET_REFUSED);
    expect(r.unmeasuredReasons.join(" ")).toContain("causedBy");
    expect(r.rate).toBeNull();
  }, CASE_TIMEOUT);

  test("GR-6: a window with no merges is UNMEASURED, not a rate of zero", () => {
    const dir = fourMerges("no-merges");
    const r = readIncidentRate(dir, { ref: "main", since: "2026-03-01T00:00:00Z", until: "2026-03-31T00:00:00Z" }, cases([row({})]));
    expect(r.reading).toBe("UNMEASURED");
    expect(r.unmeasuredReasons.join(" ")).toContain(NO_MERGES_IN_WINDOW);
    expect(r.merges).toBe(0);
    expect(r.rate).toBeNull();
  }, CASE_TIMEOUT);

  test("GR-13: a merge naming no pull request is counted in the population and printed apart", () => {
    const dir = repo("unnumbered");
    commit(dir, "The first change (#1)", jan(17));
    commit(dir, "A direct push", jan(18));
    const r = readIncidentRate(dir, WINDOW, cases([row({ causedBy: 9, fixedBy: 1 })]));
    expect(r.reading).toBe("MEASURED");
    expect(r.merges).toBe(2);
    expect(r.unnumbered).toBe(1);
    expect(r.incidents.map(i => i.fixedBy)).toEqual([1]);
    expect(r.rate).toBe(0.5);
  }, CASE_TIMEOUT);

  test("GR-21: a row no numbered merge places, beside a merge naming no pull request, is UNMEASURED — the fix may be that merge", () => {
    // Previous: one confirmed incident in two numbered merges. Current: #4
    // fixed a confirmed case but was rebase-merged, so its subject names no
    // pull request. Matching only numbered merges reads 0 incidents, FELL, HELD.
    const dir = fourMerges("rebase-merged", "The fourth change, rebase-merged");
    const g = readGuardrail(dir, WINDOW, {
      cases: cases([row({ causedBy: 1, fixedBy: 2 }), row({ causedBy: 3, fixedBy: 4 })]),
    });
    expect(g.incident.previous.reading).toBe("MEASURED");
    expect(g.incident.previous.rate).toBe(0.5);
    expect(g.incident.current.reading).toBe("UNMEASURED");
    expect(g.incident.current.unmeasuredReasons.join(" ")).toContain(UNPLACED_BESIDE_UNNUMBERED);
    expect(g.incident.current.unmeasuredReasons.join(" ")).toContain("#4");
    expect(g.incident.current.unnumbered).toBe(1);
    expect(g.incident.current.rate).toBeNull();
    expect(g.incident.trend).toBe("UNMEASURED");
    expect(g.verdict).toBe("UNMEASURED");
  }, CASE_TIMEOUT);

  test("GR-14: a shallow clone and a directory that is not a repository are UNMEASURED by name", () => {
    const src = fourMerges("shallow-src");
    const dir = scratchDir("shallow");
    git(dir, ["clone", "-q", "--depth", "1", `file://${src}`, "clone"]);
    const shallow = readIncidentRate(join(dir, "clone"), WINDOW, cases([row({})]));
    expect(shallow.reading).toBe("UNMEASURED");
    expect(shallow.unmeasuredReasons.join(" ")).toContain(SHALLOW_HISTORY);
    expect(shallow.merges).toBeNull();

    const none = readIncidentRate(scratchDir("not-a-repo"), WINDOW, cases([row({})]));
    expect(none.reading).toBe("UNMEASURED");
    expect(none.unmeasuredReasons.join(" ")).toContain(NOT_A_GIT_REPOSITORY);
  }, CASE_TIMEOUT);
});

// ── The guardrail ────────────────────────────────────────────────

describe("#3231 guardrail: whether either rate rose", () => {
  test("GR-12: a trend is ROSE, HELD or FELL, and UNMEASURED when either side was not read", () => {
    expect(trendOf(0, 0.5)).toBe("ROSE");
    expect(trendOf(0.5, 0.5)).toBe("HELD");
    expect(trendOf(0.5, 0)).toBe("FELL");
    expect(trendOf(null, 0.5)).toBe("UNMEASURED");
    expect(trendOf(0.5, null)).toBe("UNMEASURED");
  });

  test("GR-1: a rise in the revert rate trips the guardrail while the incident rate is UNMEASURED", () => {
    const dir = fourMerges("revert-rose", 'Revert "The first change (#1)" (#4)');
    const g = readGuardrail(dir, WINDOW, { cases: EMPTY_SET });
    expect(g.revert.previous.rate).toBe(0);
    expect(g.revert.current.rate).toBe(0.5);
    expect(g.revert.trend).toBe("ROSE");
    expect(g.incident.trend).toBe("UNMEASURED");
    expect(g.verdict).toBe("TRIPPED");
  }, CASE_TIMEOUT);

  test("GR-3: a rise in the incident rate trips the guardrail while the revert rate held", () => {
    const dir = fourMerges("incident-rose");
    const g = readGuardrail(dir, WINDOW, { cases: cases([row({ causedBy: 3, fixedBy: 4 })]) });
    expect(g.revert.trend).toBe("HELD");
    expect(g.incident.previous.rate).toBe(0);
    expect(g.incident.current.rate).toBe(0.5);
    expect(g.incident.current.incidents.map(i => [i.causedBy, i.fixedBy])).toEqual([[3, 4]]);
    expect(g.incident.trend).toBe("ROSE");
    expect(g.verdict).toBe("TRIPPED");
  }, CASE_TIMEOUT);

  test("GR-2: both rates measured and level is HELD; a fall is not a trip", () => {
    const level = fourMerges("held");
    const held = readGuardrail(level, WINDOW, {
      cases: cases([row({ causedBy: 1, fixedBy: 2 }), row({ causedBy: 3, fixedBy: 4 })]),
    });
    expect(held.revert.trend).toBe("HELD");
    expect(held.incident.trend).toBe("HELD");
    expect(held.verdict).toBe("HELD");

    const fell = readGuardrail(fourMerges("fell"), WINDOW, { cases: cases([row({ causedBy: 1, fixedBy: 2 })]) });
    expect(fell.incident.trend).toBe("FELL");
    expect(fell.verdict).toBe("HELD");
  }, CASE_TIMEOUT);

  test("GR-4b: no rise and one rate UNMEASURED is UNMEASURED, not HELD", () => {
    const g = readGuardrail(fourMerges("unmeasured"), WINDOW, { cases: EMPTY_SET });
    expect(g.revert.trend).toBe("HELD");
    expect(g.incident.trend).toBe("UNMEASURED");
    expect(g.verdict).toBe("UNMEASURED");
  }, CASE_TIMEOUT);

  test("GR-7: the previous window ends one second before the current one starts, so an edge commit counts once", () => {
    expect(previousWindow(WINDOW)).toEqual(PREVIOUS);
    const dir = repo("edge");
    commit(dir, "The first change (#1)", jan(2));
    commit(dir, "At the edge (#2)", WINDOW.since);
    const g = readGuardrail(dir, WINDOW, { cases: EMPTY_SET });
    expect(g.revert.previous.merges).toBe(1);
    expect(g.revert.current.merges).toBe(1);
    expect(g.incident.previous.merges).toBe(1);
    expect(g.incident.current.merges).toBe(1);
  }, CASE_TIMEOUT);

  test("GR-9: a ref that does not resolve is UNMEASURED, and nothing else is read", () => {
    const dir = fourMerges("bad-ref");
    const g = readGuardrail(dir, { ...WINDOW, ref: "no-such-ref" }, { cases: EMPTY_SET });
    expect(g.verdict).toBe("UNMEASURED");
    expect(g.unmeasuredReasons.join(" ")).toContain(REF_UNREAD);
    expect(g.revert.current.reading).toBe("UNMEASURED");
    expect(g.incident.current.reading).toBe("UNMEASURED");
  }, CASE_TIMEOUT);

  test("GR-11: all four readings name one resolved commit, never the ref", () => {
    const dir = fourMerges("pinned");
    const tip = git(dir, ["rev-parse", "HEAD"]);
    const g = readGuardrail(dir, WINDOW, { cases: EMPTY_SET });
    expect(g.sha).toBe(tip);
    const logs = [g.revert.previous, g.revert.current, g.incident.previous, g.incident.current].map(
      r => r.commands.find(c => c.includes(" log --first-parent ")) ?? "",
    );
    expect(logs).toHaveLength(4);
    for (const c of logs) {
      expect(c).toContain(` ${tip} --`);
      expect(c).not.toContain(" main --");
    }
    // Printed so it re-runs as printed: a shell that globs braces gets it quoted.
    expect(g.commands[0]).toBe(`git -C ${dir} rev-parse --verify --quiet 'main^{commit}'`);
  }, CASE_TIMEOUT);

  test("GR-20: the case set is read at the pinned commit, so an uncommitted edit does not move the reading", () => {
    const dir = fourMerges("cases-at-sha");
    const casesFile = join(dir, "evals", "incident-cases", "cases.json");
    // Committed after the current window closes, so it is not one of its merges.
    const { tip } = commitCaseSet(dir, [row({ causedBy: 3, fixedBy: 4, confirmedBy: "hornjason" })], [RECORD]);
    writeFileSync(casesFile, JSON.stringify({ cases: [] }));

    const g = readGuardrail(dir, WINDOW);
    expect(g.commands).toContain(`git -C ${dir} show ${tip}:evals/incident-cases/cases.json`);
    expect(g.incident.current.reading).toBe("MEASURED");
    expect(g.incident.current.incidents.map(i => i.fixedBy)).toEqual([4]);
    expect(g.incident.current.merges).toBe(2);
  }, CASE_TIMEOUT);

  // #4559 (CRC-M1): the guardrail reads the set through the confirmation check,
  // against the records file at the SAME commit.
  function pinned(label: string, confirmations: Record<string, unknown>[] | null): { dir: string; tip: string } {
    const dir = fourMerges(label);
    const { tip } = commitCaseSet(dir, [row({ causedBy: 3, fixedBy: 4, confirmedBy: "hornjason" })], confirmations ?? []);
    return { dir, tip };
  }

  // #4796 (CRC-M1): the pinned reading binds a confirmed row to the commit that
  // last wrote its confirmedBy AT the pinned sha, as readIncidentCases does.
  const CONFIRMED = row({ causedBy: 3, fixedBy: 4, confirmedBy: "hornjason" });
  const OTHER = row({ causedBy: 1, fixedBy: 2, confirmedBy: null });
  /** Clears the row's confirmedBy, then sets it again in a second commit that also writes `alongside`. Returns the tip. */
  function reapplied(dir: string, alongside: IncidentCase): string {
    const write = (rows: IncidentCase[], message: string): void => {
      writeFileSync(join(dir, "evals", "incident-cases", "cases.json"), JSON.stringify({ cases: rows }));
      git(dir, ["add", "-A"]);
      git(dir, ["commit", "-q", "-m", message], "2026-02-06T12:00:00Z");
    };
    write([{ ...CONFIRMED, confirmedBy: null }, OTHER], "Clear the confirmation");
    write([CONFIRMED, alongside], "Set it again");
    return git(dir, ["rev-parse", "HEAD"]);
  }

  test("GR-24: a confirmed row last written by a commit that also edits another row reads REFUSED at the pinned commit, as readIncidentCases refuses it", () => {
    const dir = fourMerges("cases-at-sha-wide-writer");
    commitCaseSet(dir, [CONFIRMED, OTHER], [RECORD]);
    reapplied(dir, { ...OTHER, incident: "slipped in beside the confirmation" });
    const g = readGuardrail(dir, WINDOW);
    expect(g.incident.current.reading).toBe("UNMEASURED");
    expect(g.incident.current.unmeasuredReasons.join(" ")).toContain(CASE_SET_REFUSED);
    expect(g.incident.current.unmeasuredReasons.join(" ")).toContain("changes more than that row's confirmedBy");
    expect(g.incident.current.rate).toBeNull();
    // The history read that produced the refusal is printed with the other commands, so the reading re-runs as printed.
    expect(g.commands.some(c => c.includes(" log ") && c.includes("--format=%H%x09%P") && c.includes("evals/incident-cases/cases.json"))).toBe(true);
    // The live reader on the same tree agrees.
    const live = readIncidentCases(dir);
    expect(live.reading).toBe("REFUSED");
  }, CASE_TIMEOUT);

  test("GR-24b: the same re-application that edits nothing else reads MEASURED, so GR-24's refusal is the binding and not the fixture", () => {
    const dir = fourMerges("cases-at-sha-narrow-writer");
    commitCaseSet(dir, [CONFIRMED, OTHER], [RECORD]);
    reapplied(dir, OTHER);
    const g = readGuardrail(dir, WINDOW);
    expect(g.incident.current.reading).toBe("MEASURED");
    expect(readIncidentCases(dir).reading).toBe("MEASURED");
  }, CASE_TIMEOUT);

  test("GR-24c: the writer is read at the pinned sha, so a later commit that clears the row does not move an earlier pin", () => {
    const dir = fourMerges("cases-at-sha-pin-before-wide");
    commitCaseSet(dir, [CONFIRMED, OTHER], [RECORD]);
    const pin = reapplied(dir, OTHER);
    writeFileSync(join(dir, "evals", "incident-cases", "cases.json"), JSON.stringify({ cases: [{ ...CONFIRMED, confirmedBy: null }, OTHER] }));
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-q", "-m", "Clear it later"], "2026-02-07T12:00:00Z");
    const g = readGuardrail(dir, { ...WINDOW, ref: pin });
    expect(g.incident.current.reading).toBe("MEASURED");
  }, CASE_TIMEOUT);

  test("GR-24d: history that cannot be read (a shallow clone) is UNMEASURED naming who last wrote the row, never a clean set", () => {
    const origin = fourMerges("cases-at-sha-shallow-origin");
    commitCaseSet(origin, [CONFIRMED, OTHER], [RECORD]);
    const clone = scratchDir("cases-at-sha-shallow");
    rmSync(clone, { recursive: true, force: true });
    git(origin, ["clone", "-q", "--depth", "1", `file://${origin}`, clone]);
    const g = readGuardrail(clone, WINDOW);
    expect(g.incident.current.reading).toBe("UNMEASURED");
    expect(g.incident.current.unmeasuredReasons.join(" ")).toContain("who last wrote a confirmed row could not be read");
    expect(g.incident.current.rate).toBeNull();
  }, CASE_TIMEOUT);

  test("GR-21: a confirmed row whose record does not prove it reads REFUSED at the pinned commit, so the rate is UNMEASURED", () => {
    const { dir, tip } = pinned("cases-at-sha-unproved", [{ ...RECORD, authorLogin: "rungate-bot" }]);
    const g = readGuardrail(dir, WINDOW);
    expect(g.commands).toContain(`git -C ${dir} show ${tip}:evals/incident-cases/confirmations.json`);
    expect(g.incident.current.reading).toBe("UNMEASURED");
    expect(g.incident.current.unmeasuredReasons.join(" ")).toContain(CASE_SET_REFUSED);
    expect(g.incident.current.unmeasuredReasons.join(" ")).toContain("was authored by rungate-bot");
    expect(g.incident.current.rate).toBeNull();
  }, CASE_TIMEOUT);

  test("GR-22: with no records file at the pinned commit the incident rate is UNMEASURED, naming the missing file, never MEASURED", () => {
    const { dir } = pinned("cases-at-sha-no-records", null);
    const g = readGuardrail(dir, WINDOW);
    expect(g.incident.current.reading).toBe("UNMEASURED");
    expect(g.incident.current.unmeasuredReasons.join(" ")).toContain("confirmations were not read");
    expect(g.incident.current.unmeasuredReasons.join(" ")).toContain("could not be read at");
    expect(g.incident.current.rate).toBeNull();
    expect(g.incident.current.incidents).toEqual([]);
  }, CASE_TIMEOUT);

  test("GR-23: records written after the pinned commit prove nothing about the set as it stood", () => {
    const { dir } = pinned("cases-at-sha-late-records", null);
    writeFileSync(join(dir, "evals", "incident-cases", "confirmations.json"), JSON.stringify({ confirmations: [RECORD] }));
    const g = readGuardrail(dir, WINDOW);
    expect(g.incident.current.reading).toBe("UNMEASURED");
  }, CASE_TIMEOUT);
});

// ── The command ──────────────────────────────────────────────────

describe("#3231 guardrail: the command", () => {
  function run(args: string[], cwd: string) {
    return spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf-8", cwd, env: GIT_ENV, timeout: CASE_TIMEOUT });
  }

  /** Commits the set after the current window closes: it is read at the commit, not the working tree. */
  function withCaseSet(dir: string, rows: IncidentCase[], records: unknown[] = []): void {
    commitCaseSet(dir, rows, records as Record<string, unknown>[]);
  }

  test("GR-15: it is registered, and its script ships", () => {
    expect(CLI_COMMANDS["guardrail-rates"]?.script).toBe("scripts/guardrail-rates.ts");
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf-8"));
    expect(pkg.files).toContain("scripts/guardrail-rates.ts");
  });

  test("GR-16: the text reading leads with the verdict, then one line per rate, then the commands", () => {
    const dir = fourMerges("cli-text", 'Revert "The first change (#1)" (#4)');
    withCaseSet(dir, [row({ causedBy: 3, fixedBy: 4, confirmedBy: null })]);
    const r = run(["--since", "2026-01-16", "--until", "2026-01-31", "--ref", "main"], dir);
    expect(r.status, r.stderr).toBe(0);
    const lines = r.stdout.split("\n");
    expect(lines[0]).toStartWith("guardrail-rates: TRIPPED");
    expect(lines[0]).toContain("2026-01-01T00:00:00Z..2026-01-15T23:59:59Z");
    expect(lines[0]).toContain("2026-01-16T00:00:00Z..2026-01-31T00:00:00Z");
    expect(lines[1]).toBe("revert rate: ROSE — previous 0/2 = 0, current 1/2 = 0.5");
    expect(lines[2]).toStartWith("incident rate: UNMEASURED");
    expect(lines[2]).toContain(NO_CONFIRMED_CASES);
    expect(lines[2]).toContain(UNCONFIRMED_IN_WINDOW);
    expect(r.stdout).toContain("unconfirmed: 1 row(s) fixed in the current window");
    expect(r.stdout).toContain("command: git ");
  }, CASE_TIMEOUT);

  test("GR-17: an UNMEASURED reading exits 0, and a missing case set is named rather than read as empty", () => {
    const dir = fourMerges("cli-no-set");
    const r = run(["--since", "2026-01-16", "--until", "2026-01-31", "--ref", "main"], dir);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout.split("\n")[0]).toStartWith("guardrail-rates: UNMEASURED");
    expect(r.stdout).toContain(CASE_SET_REFUSED);
  }, CASE_TIMEOUT);

  test("GR-18: --json prints the reading itself", () => {
    const dir = fourMerges("cli-json");
    withCaseSet(dir, [row({ causedBy: 3, fixedBy: 4, confirmedBy: "hornjason" })], [RECORD]);
    const r = run(["--since", "2026-01-16", "--until", "2026-01-31", "--ref", "main", "--json"], dir);
    expect(r.status, r.stderr).toBe(0);
    const g = JSON.parse(r.stdout);
    expect(g.verdict).toBe("TRIPPED");
    expect(g.incident.trend).toBe("ROSE");
  }, CASE_TIMEOUT);

  test("GR-19: a bad argument is refused with EXIT_REFUSED and reads nothing", () => {
    const dir = fourMerges("cli-bad");
    expect(EXIT_REFUSED).toBe(2);
    // Each case names a --ref (bar the one that gives it no value), so the refusal is the
    // case's own and not the missing-ref one (#4283).
    for (const args of [
      ["--ref", "main", "--since", "not-a-date"],
      ["--ref", "main", "--until", "2026-02-30"],
      ["--ref", "main", "--since", "2026-01-31", "--until", "2026-01-16"],
      ["--ref", "main", "--bogus"],
      ["--ref"],
    ]) {
      const r = run(args, dir);
      expect(r.status, `${args.join(" ")}: ${r.stdout}`).toBe(EXIT_REFUSED);
      expect(r.stdout).toBe("");
      expect(r.stderr).toContain("Nothing was read.");
      expect(r.stderr).not.toContain("--ref <ref> is required");
    }
  }, CASE_TIMEOUT);

  // #4283: a pull request worktree's HEAD is the PR's own branch, so a bare run
  // would report the branch's rates as main's. It refuses instead of defaulting.
  test("GR-20: a run with no --ref is refused, names --ref and why, and reads nothing", () => {
    // `pr` carries a revert main lacks: a HEAD default would read it and print a reading.
    const dir = fourMerges("cli-bare", 'Revert "The first change (#1)" (#4)');
    const r = run(["--since", "2026-01-16", "--until", "2026-01-31"], dir);
    expect(r.status, r.stdout).toBe(EXIT_REFUSED);
    expect(r.stdout).toBe("");
    expect(r.stderr).toContain("--ref <ref>");
    expect(r.stderr).toContain("origin/main");
    expect(r.stderr).toContain("pull request's own branch");
    expect(r.stderr).toContain("Nothing was read.");
    expect(r.stderr).not.toContain("guardrail-rates: TRIPPED");
  }, CASE_TIMEOUT);

  test("GR-21: the usage line shows --ref as required, in the script and in the CLI table", () => {
    const required = "--ref <ref>";
    const optional = "[--ref <ref>]";
    // The usage line follows the message in stderr; its window flags are what only it carries.
    const bare = run(["--since", "2026-01-16"], fourMerges("cli-usage"));
    expect(bare.stderr).toContain("[--until <YYYY-MM-DD|ISO instant>] --ref <ref> [--project-root");
    expect(bare.stderr).not.toContain(optional);
    expect(CLI_COMMANDS["guardrail-rates"]?.usage).toContain(required);
    expect(CLI_COMMANDS["guardrail-rates"]?.usage).not.toContain(optional);
  }, CASE_TIMEOUT);
});
