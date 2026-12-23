/**
 * Covers CRC-M1 (CODE-REVIEW-CONVERGENCE-SPEC.md), #3125.
 *
 * #1658: the incident case set, its reader, and the candidate finder.
 *
 * Two halves, one file. `lib/incident-cases.ts` reads
 * `evals/incident-cases/cases.json` and decides what the set may be scored
 * as. `scripts/incident-candidates.ts` searches the tracker and the history
 * for incidents a person could turn into rows.
 *
 * The property both halves are held to is the same: an empty reading is a
 * reading, never a pass. A set with no row a person confirmed is UNMEASURED,
 * and a search that found nothing says what it searched and how many it
 * found. On the day this was written `main` held no commit whose subject
 * starts with `Revert`, so a finder that printed "nothing found" with no
 * population beside it would have looked exactly like a finder that never
 * looked.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "child_process";
import { resolveRepoSlug } from "../lib/branch-cleanup";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  CONFIRMATIONS_PATH,
  INCIDENT_CASES_PATH,
  confirmationProblems,
  gitRowWriters,
  incidentCandidates,
  parseIncidentCases,
  readConfirmationRecord,
  readConfirmationRecords,
  readIncidentCases,
  revertOf,
  type ConfirmationRecord,
  type RowWriter,
  type RowWriters,
  type CandidateInput,
  type CandidateReading,
  type IncidentCase,
  type LabelPopulation,
} from "../lib/incident-cases";
import { confirmedContent, matchingWriters, parseWithMatchingWriters, trusting } from "./helpers/incident-case-records";
import {
  LABELS,
  LIVE_SOURCES,
  REFUSAL_EXIT,
  main,
  readClosedLabel,
  readPullRequestBodies,
  type CandidateSources,
} from "../scripts/incident-candidates";

/** `confirmationProblems` for a test about something other than the last-writer binding (#4796): each confirmed row was last written by its record's commit. */
const problemsOf = (rows: readonly IncidentCase[], records: readonly ConfirmationRecord[], confirmers?: readonly string[]): string[] =>
  confirmationProblems(rows, records, matchingWriters(rows, records), confirmers);

const ROOT = join(import.meta.dir, "..");

const scratch: string[] = [];
afterAll(() => {
  for (const d of scratch.splice(0)) rmSync(d, { recursive: true, force: true });
});
function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), "incident-cases-"));
  scratch.push(d);
  return d;
}

const row = (over: Partial<Record<keyof IncidentCase, unknown>> = {}): Record<string, unknown> => ({
  causedBy: 101,
  incident: "the sweep read an empty list as a clean tree",
  where: ["lib/sweep.ts"],
  fixedBy: 140,
  fixKind: "fix-forward",
  confirmedBy: null,
  ...over,
});
const setOf = (...rows: unknown[]) => JSON.stringify({ cases: rows });

// ── The reader ───────────────────────────────────────────────────────────

describe("#1658: the case set reader refuses what it cannot fully read", () => {
  test("an absent file is refused, naming the path", () => {
    const r = readIncidentCases(tempDir());
    expect(r.reading).toBe("REFUSED");
    if (r.reading === "REFUSED") expect(r.problems.join("\n")).toContain(INCIDENT_CASES_PATH);
  });

  test("a file that is not JSON is refused", () => {
    const r = trusting("{ cases: [");
    expect(r.reading).toBe("REFUSED");
  });

  test("{} is refused: no `cases` array is a different fact from an empty one", () => {
    const r = trusting("{}");
    expect(r.reading).toBe("REFUSED");
    if (r.reading === "REFUSED") expect(r.problems.join("\n")).toContain("cases");
  });

  const fields = ["causedBy", "incident", "where", "fixedBy", "fixKind", "confirmedBy"] as const;
  for (const field of fields) {
    test(`a row with no ${field} refuses the whole set, naming the row and the field`, () => {
      const broken = row();
      delete broken[field];
      const r = trusting(setOf(row({ confirmedBy: "a person" }), broken));
      expect(r.reading, `a set with a row missing ${field} was read`).toBe("REFUSED");
      if (r.reading === "REFUSED") {
        expect(r.problems.join("\n")).toContain("row 2");
        expect(r.problems.join("\n")).toContain(field);
      }
    });
  }

  const bad: [string, Record<string, unknown>][] = [
    ["a causedBy that is not a pull request number", { causedBy: "#101" }],
    ["a fixedBy of zero", { fixedBy: 0 }],
    ["an empty incident", { incident: "  " }],
    ["an empty where", { where: [] }],
    ["a where holding a blank path", { where: [""] }],
    ["a fixKind outside fix-forward and revert", { fixKind: "hotfix" }],
    ["an empty confirmedBy, which names no person", { confirmedBy: "" }],
  ];
  for (const [what, over] of bad) {
    test(`${what} is refused`, () => {
      expect(trusting(setOf(row(over))).reading).toBe("REFUSED");
    });
  }

  // #3237: `issue` is optional, so an absent one keeps every existing row
  // valid, but a PRESENT one that names no issue refuses the set.
  test("a row with no issue field is read, so the rows already in the set keep their meaning", () => {
    expect(trusting(setOf(row())).reading).toBe("UNMEASURED");
  });
  test("a row naming an issue is read", () => {
    expect(trusting(setOf(row({ issue: 7 }))).reading).toBe("UNMEASURED");
  });
  const badIssues: [string, unknown][] = [
    ["zero", 0],
    ["a negative number", -3],
    ["a fraction", 7.5],
    ["a string", "#7"],
    ["null", null],
  ];
  for (const [what, issue] of badIssues) {
    test(`an issue that is ${what} refuses the set, naming the row and the field`, () => {
      const r = trusting(setOf(row({ confirmedBy: "a person" }), row({ issue, fixedBy: 141 })));
      expect(r.reading, `an issue of ${what} was read`).toBe("REFUSED");
      if (r.reading === "REFUSED") {
        expect(r.problems.join("\n")).toContain("row 2");
        expect(r.problems.join("\n")).toContain("issue");
      }
    });
  }
});

describe("#1658: a set with no confirmed row is UNMEASURED, never an empty pass", () => {
  test("an empty set is UNMEASURED", () => {
    const r = trusting(setOf());
    expect(r.reading).toBe("UNMEASURED");
    if (r.reading !== "REFUSED") {
      expect(r.rows.length).toBe(0);
      expect(r.confirmed.length).toBe(0);
    }
  });

  test("rows nobody has confirmed are UNMEASURED, and still counted", () => {
    const r = trusting(setOf(row(), row({ fixedBy: 141 })));
    expect(r.reading).toBe("UNMEASURED");
    if (r.reading !== "REFUSED") {
      expect(r.rows.length).toBe(2);
      expect(r.confirmed.length).toBe(0);
    }
  });

  test("one confirmed row makes the set MEASURED, and only that row is scorable", () => {
    const r = trusting(setOf(row({ confirmedBy: "a person" }), row({ fixedBy: 141 })));
    expect(r.reading).toBe("MEASURED");
    if (r.reading !== "REFUSED") {
      expect(r.rows.length).toBe(2);
      expect(r.confirmed.map(c => c.fixedBy)).toEqual([140]);
    }
  });

  test("CRC-M1: incidents are an eval — the committed set holds case 2991, and a recorded GitHub-verified commit by a named person wrote its confirmedBy (#4087)", () => {
    const r = readIncidentCases(ROOT);
    expect(r.reading, "evals/incident-cases/cases.json").toBe("MEASURED");
    if (r.reading === "REFUSED") return;
    const row = r.rows.find(c => c.causedBy === 2991);
    expect(row?.fixedBy).toBe(3255);
    expect(row?.fixKind).toBe("fix-forward");
    expect(row?.confirmedBy).not.toBeNull();
    const records = readConfirmationRecords(ROOT);
    expect(Array.isArray(records) ? "" : records.problem, CONFIRMATIONS_PATH).toBe("");
    const recs = Array.isArray(records) ? records : [];
    expect(recs.length, "no confirmation record was read").toBeGreaterThan(0);
    expect(problemsOf(r.rows, recs)).toEqual([]);
  });

  test("the committed set is readable", () => {
    // Not asserted UNMEASURED: the day a person confirms a row it is
    // MEASURED, and that day must not be a red suite. A malformed row
    // added by hand is.
    const r = readIncidentCases(ROOT);
    expect(r.reading === "REFUSED" ? r.problems : [], "evals/incident-cases/cases.json").toEqual([]);
  });
});

describe("#4087: a person, not an agent, wrote confirmedBy", () => {
  const confirmed = (confirmedBy: string): IncidentCase => ({ ...row(), confirmedBy }) as unknown as IncidentCase;
  const rec = (over: Partial<ConfirmationRecord> = {}): ConfirmationRecord => ({
    causedBy: 101,
    fixedBy: 140,
    confirmedBy: "hornjason",
    ...confirmedContent(row()),
    commit: "619b03ba2db1d781938bcb4523cc235c0a4b08e1",
    authorLogin: "hornjason",
    committerLogin: "web-flow",
    verified: true,
    reason: "valid",
    ...over,
  }) as ConfirmationRecord;

  test("#4688 item 2: the row's incident, where and fixKind are bound to what the record confirmed", () => {
    expect(problemsOf([confirmed("hornjason")], [rec()])).toEqual([]);
    const changes: [string, Record<string, unknown>][] = [
      ["incident", { incident: "the sweep read a different list" }],
      ["where", { where: ["lib/sweep.ts", "lib/other.ts"] }],
      ["fixKind", { fixKind: "revert" }],
    ];
    for (const [field, change] of changes) {
      const p = problemsOf([{ ...confirmed("hornjason"), ...change } as unknown as IncidentCase], [rec()]);
      expect(p.length, `a changed ${field} must be refused`).toBe(1);
      expect(p[0]).toContain(field);
      expect(p[0]).toContain("changed after");
    }
  });

  test("#4688 item 2: a record that carries none of the content it confirmed proves nothing", () => {
    const bare = { ...rec(), incident: undefined, where: undefined, fixKind: undefined } as unknown as ConfirmationRecord;
    const p = problemsOf([confirmed("hornjason")], [bare]).join("\n");
    for (const field of ["incident", "where", "fixKind"]) expect(p).toContain(`names no ${field}`);
  });

  test("#4688 item 2: the reader refuses a confirmed row whose content changed, through parseIncidentCases", () => {
    const text = setOf(row({ confirmedBy: "hornjason", fixKind: "revert" }));
    expect(parseWithMatchingWriters(text, [rec()]).reading).toBe("REFUSED");
    expect(parseWithMatchingWriters(setOf(row({ confirmedBy: "hornjason" })), [rec()]).reading).toBe("MEASURED");
  });

  test("a verified commit by a named confirmer is accepted", () => {
    expect(problemsOf([confirmed("hornjason")], [rec()])).toEqual([]);
  });

  test("a row with no confirmedBy has nothing to prove", () => {
    expect(problemsOf([row() as unknown as IncidentCase], [])).toEqual([]);
  });

  test("an agent-authored commit is refused, even when it writes a confirmer's name", () => {
    const p = problemsOf([confirmed("hornjason")], [rec({ authorLogin: "rungate-bot", committerLogin: "rungate-bot" })]);
    expect(p.join("\n")).toContain("was authored by rungate-bot, not by hornjason");
  });

  test("an agent account is refused even if it were on the list", () => {
    const p = problemsOf([confirmed("rungate-bot")], [rec({ authorLogin: "rungate-bot", confirmedBy: "rungate-bot" })], ["rungate-bot"]);
    expect(p.join("\n")).toContain("an agent account");
  });

  test("a verified field that is the string \"false\" is refused, not read as truthy", () => {
    const p = problemsOf([confirmed("hornjason")], [rec({ verified: "false" as unknown as boolean })]);
    expect(p.join("\n")).toContain("not GitHub-verified");
  });

  test("an unsigned commit is refused: its author field is whatever git config said", () => {
    const p = problemsOf([confirmed("hornjason")], [rec({ verified: false, reason: "unsigned" })]);
    expect(p.join("\n")).toContain("not GitHub-verified (unsigned)");
  });

  test("a name off the confirmers list is refused", () => {
    expect(problemsOf([confirmed("someone")], [rec({ authorLogin: "someone" })]).join("\n")).toContain("not one of the named confirmers");
  });

  test("a confirmed row with no record is refused, and so is a record for another row", () => {
    expect(problemsOf([confirmed("hornjason")], []).join("\n")).toContain("has no record");
    expect(problemsOf([confirmed("hornjason")], [rec({ causedBy: 999 })]).join("\n")).toContain("has no record");
  });

  test("#4669: a record whose commit wrote another confirmedBy proves nothing, even for the same pair and person", () => {
    // An unrelated verified commit by hornjason, or the record of an earlier state of this row.
    const p = problemsOf([confirmed("hornjason")], [rec({ confirmedBy: "someone-else" })]);
    expect(p.join("\n")).toContain("has no record of the commit that wrote it");
    expect(p.join("\n")).toContain('wrote "someone-else"');
    const missing = problemsOf([confirmed("hornjason")], [{ ...rec(), confirmedBy: undefined } as unknown as ConfirmationRecord]);
    expect(missing.join("\n")).toContain("has no record of the commit that wrote it");
  });

  test("#4669: an unrelated record ahead of the right one does not hide it", () => {
    expect(problemsOf([confirmed("hornjason")], [rec({ confirmedBy: "someone-else", commit: "1".repeat(40) }), rec()])).toEqual([]);
  });

  test("#4669: a person-authored commit with an agent committer is refused", () => {
    const p = problemsOf([confirmed("hornjason")], [rec({ authorLogin: "hornjason", committerLogin: "rungate-bot" })]);
    expect(p.join("\n")).toContain("was committed by rungate-bot, an agent account");
    const app = problemsOf([confirmed("hornjason")], [rec({ committerLogin: "claude[bot]" })]);
    expect(app.join("\n")).toContain("an agent account");
  });

  test("#4669: a commit with no committer account is refused, not passed over", () => {
    const p = problemsOf([confirmed("hornjason")], [rec({ committerLogin: null })]);
    expect(p.join("\n")).toContain("committed by no GitHub account");
  });

  test("the record is read from GitHub's reply through an injected runner, and a failed read is null", () => {
    const calls: string[][] = [];
    const reply = JSON.stringify({ commit: "abc", authorLogin: "hornjason", committerLogin: "web-flow", verified: true, reason: "valid" });
    const r = readConfirmationRecord(140, 150, "hornjason", "abc", args => { calls.push(args); return reply; }, "acme/widgets");
    expect(r).toEqual({ causedBy: 140, fixedBy: 150, confirmedBy: "hornjason", commit: "abc", authorLogin: "hornjason", committerLogin: "web-flow", verified: true, reason: "valid" });
    expect(calls[0]?.[1]).toBe("repos/acme/widgets/commits/abc");
    expect(readConfirmationRecord(140, 150, "hornjason", "abc", () => { throw new Error("no network"); }, "acme/widgets")).toBeNull();
    expect(readConfirmationRecord(140, 150, "hornjason", "abc", () => "not json", "acme/widgets")).toBeNull();
  });

  describe("#5151: the repository comes from the project's origin remote, never a literal", () => {
    const originOf = (url: string | null): string => {
      const d = tempDir();
      spawnSync("git", ["-C", d, "init", "-q", "-b", "main"]);
      if (url !== null) spawnSync("git", ["-C", d, "remote", "add", "origin", url]);
      return d;
    };

    test("a project whose origin is acme/widgets reads acme/widgets' commits", () => {
      const repo = resolveRepoSlug({ projectRoot: originOf("git@github.com:acme/widgets.git") }).slug;
      expect(repo).toBe("acme/widgets");
      const calls: string[][] = [];
      readConfirmationRecord(140, 150, "hornjason", "abc", args => { calls.push(args); return "{}"; }, repo);
      expect(calls[0]?.[1]).toBe("repos/acme/widgets/commits/abc");
    });

    test("a project with no readable origin reads nothing, and asks no one else's repository", () => {
      const repo = resolveRepoSlug({ projectRoot: originOf(null) }).slug;
      expect(repo).toBeNull();
      const calls: string[][] = [];
      const r = readConfirmationRecord(140, 150, "hornjason", "abc", args => { calls.push(args); return "{}"; }, repo);
      expect(r).toBeNull();
      expect(calls).toEqual([]);
    });

    test("a repository that is not owner/name is refused before it reaches a path", () => {
      for (const bad of ["", "widgets", "a/b/c", "acme/../x", "../..", "./x", "x/.."]) {
        const calls: string[][] = [];
        expect(readConfirmationRecord(140, 150, "hornjason", "abc", args => { calls.push(args); return "{}"; }, bad)).toBeNull();
        expect(calls).toEqual([]);
      }
    });
  });
});

describe("#3230: two rows for one incident refuse the set, so no case is scored twice", () => {
  // The scorer maps over every confirmed row and compares case lists with
  // their multiplicity, so a row entered twice weights its case double.
  // One incident is one causing pull request undone by one fixing one.
  const problems = (text: string): string => {
    const r = trusting(text);
    expect(r.reading, "a set holding one incident twice was read").toBe("REFUSED");
    return r.reading === "REFUSED" ? r.problems.join("\n") : "";
  };

  test("the same causedBy and fixedBy twice is refused, naming both rows and the incident", () => {
    const said = problems(setOf(row({ confirmedBy: "a person" }), row({ fixedBy: 141 }), row({ confirmedBy: "a person" })));
    expect(said).toContain("rows 1 and 3");
    expect(said).toContain("#101");
    expect(said).toContain("#140");
  });

  test("copies worded differently are still one incident", () => {
    // A fix that compares whole rows would read these as two incidents.
    const said = problems(
      setOf(row(), row({ incident: "the sweep passed an empty tree", where: ["lib/sweep.ts", "lib/tree.ts"], confirmedBy: "a person" })),
    );
    expect(said).toContain("rows 1 and 2");
  });

  test("three copies name all three rows in one problem", () => {
    const said = problems(setOf(row(), row(), row({ causedBy: 102 }), row()));
    expect(said).toContain("rows 1, 2 and 4");
    expect(said.split("\n").length).toBe(1);
  });

  test("two different repeated incidents are each named", () => {
    // A fix that stops at the first repeated pair fails this.
    const said = problems(setOf(row(), row({ causedBy: 102 }), row(), row({ causedBy: 102 })));
    expect(said).toContain("rows 1 and 3 are one incident, #101 fixed by #140");
    expect(said).toContain("rows 2 and 4 are one incident, #102 fixed by #140");
    expect(said.split("\n").length).toBe(2);
  });

  test("a malformed row is named first, because it has no pair to compare", () => {
    const said = problems(setOf(row(), row({ fixKind: "hotfix" }), row()));
    expect(said).toContain("row 2");
    expect(said).not.toContain("one incident");
  });

  test("one cause fixed by two pull requests is two incidents", () => {
    // A fix that refuses on causedBy alone fails this.
    const r = trusting(setOf(row(), row({ fixedBy: 141, where: ["lib/tree.ts"] })));
    expect(r.reading).toBe("UNMEASURED");
    if (r.reading !== "REFUSED") expect(r.rows.length).toBe(2);
  });

  test("one fix for two causes is two incidents", () => {
    // A fix that refuses on fixedBy alone fails this.
    const r = trusting(setOf(row(), row({ causedBy: 102 })));
    expect(r.reading).toBe("UNMEASURED");
    if (r.reading !== "REFUSED") expect(r.rows.length).toBe(2);
  });
});

// ── The candidates ───────────────────────────────────────────────────────

const issue = (
  number: number,
  over: { stateReason?: string | null; prs?: { number: number; mergedAt: string | null }[]; title?: string } = {},
) => ({
  number,
  title: over.title ?? `issue ${number}`,
  stateReason: over.stateReason === undefined ? "COMPLETED" : over.stateReason,
  closingPrs: over.prs ?? [{ number: number + 1000, mergedAt: "2026-11-01T00:00:00Z" }],
});
const pop = (label: string, issues: ReturnType<typeof issue>[], totalCount = issues.length): LabelPopulation => ({
  label,
  totalCount,
  issues,
});
const input = (over: Partial<CandidateInput> = {}): CandidateInput => ({
  ref: "origin/main",
  repo: "hornjason/rungate",
  commits: Array.from({ length: 10 }, (_, i) => ({ sha: `${i}`.repeat(40), subject: `change ${i} (#${i + 1})` })),
  labels: [pop("bug", []), pop("from-consumer", [])],
  set: [],
  revertBodies: new Map(),
  ...over,
});

describe("#1658: the candidate finder reports the population it searched", () => {
  test("nothing found is EMPTY, with every searched population and its count beside it", () => {
    const r = incidentCandidates(input());
    expect(r.reading).toBe("EMPTY");
    if (r.reading === "UNMEASURED") return;
    const searched = r.searched.join("\n");
    expect(searched).toContain("10 commits on origin/main");
    expect(searched).toContain('0 git revert, subject Revert "<title>"');
    expect(searched).toContain("0 closed issues labelled bug");
    expect(searched).toContain("0 closed issues labelled from-consumer");
    expect(r.candidates).toEqual([]);
  });

  test("a closed bug fixed by a merged pull request is a fix-forward candidate whose cause is unknown", () => {
    const r = incidentCandidates(input({ labels: [pop("bug", [issue(7)]), pop("from-consumer", [])] }));
    expect(r.reading).toBe("FOUND");
    if (r.reading === "UNMEASURED") return;
    expect(r.candidates).toEqual([
      { source: "#7", title: "issue 7", fixKind: "fix-forward", fixedBy: [1007], cause: { from: "none" }, inSet: false },
    ]);
  });

  test("an issue closed as not planned or duplicate is counted out, not listed", () => {
    const r = incidentCandidates(
      input({ labels: [pop("bug", [issue(7, { stateReason: "NOT_PLANNED" }), issue(8, { stateReason: "DUPLICATE" })]), pop("from-consumer", [])] }),
    );
    expect(r.reading).toBe("EMPTY");
    if (r.reading === "UNMEASURED") return;
    expect(r.searched.join("\n")).toContain("2 closed issues labelled bug: 0 completed by a merged pull request, 2 closed as not done");
  });

  test("an issue no merged pull request closed is counted, not listed", () => {
    const r = incidentCandidates(
      input({ labels: [pop("bug", [issue(7, { prs: [] }), issue(8, { prs: [{ number: 9, mergedAt: null }] })]), pop("from-consumer", [])] }),
    );
    expect(r.reading).toBe("EMPTY");
    if (r.reading === "UNMEASURED") return;
    expect(r.searched.join("\n")).toContain("2 completed with no merged closing pull request");
  });

  test("an issue carrying both labels is counted in both populations and listed once", () => {
    const r = incidentCandidates(input({ labels: [pop("bug", [issue(7)]), pop("from-consumer", [issue(7)])] }));
    if (r.reading === "UNMEASURED") throw new Error(r.why);
    expect(r.candidates.map(c => c.source)).toEqual(["#7"]);
    expect(r.searched.join("\n")).toContain("1 closed issues labelled from-consumer");
  });

  test("a revert commit is a candidate whose cause is the pull request it reverted", () => {
    const r = incidentCandidates(
      input({
        commits: [
          { sha: "abc1234def", subject: 'Revert "Sweep the tree (#12)" (#15)' },
          { sha: "fff0000aaa", subject: 'Fix how Revert "Sweep the tree (#12)" is read (#20)' },
          { sha: "eee1111bbb", subject: "Revert the sweep timeout to 30s (#40)" },
        ],
        revertBodies: new Map([[15, ""]]),
      }),
    );
    if (r.reading === "UNMEASURED") throw new Error(r.why);
    expect(r.searched.join("\n")).toContain('3 commits on origin/main: 1 git revert, subject Revert "<title>"');
    expect(r.candidates).toEqual([
      { source: "abc1234", title: 'Revert "Sweep the tree (#12)" (#15)', fixKind: "revert", fixedBy: [15], cause: { from: "subject", cause: 12 }, inSet: false },
    ]);
  });

  test("a read shorter than the population it reported is UNMEASURED, naming the label", () => {
    const r = incidentCandidates(input({ labels: [pop("bug", [issue(7)], 129), pop("from-consumer", [])] }));
    expect(r.reading).toBe("UNMEASURED");
    if (r.reading === "UNMEASURED") expect(r.why).toContain("bug");
  });

  test("a candidate whose fix is already a row is marked in the set", () => {
    const inSet = { ...(row({ fixedBy: 1007 }) as unknown as IncidentCase) };
    const r = incidentCandidates(input({ labels: [pop("bug", [issue(7), issue(8)]), pop("from-consumer", [])], set: [inSet] }));
    if (r.reading === "UNMEASURED") throw new Error(r.why);
    expect(r.candidates.map(c => [c.source, c.inSet])).toEqual([
      ["#7", true],
      ["#8", false],
    ]);
    expect(r.searched.join("\n")).toContain("1 already in the case set, 1 not");
  });

  describe("#3237: a fix-forward candidate is held by a row for its own issue", () => {
    // Issues #7 and #8 are both closed by pull request 1007.
    const shared = { prs: [{ number: 1007, mergedAt: "2026-11-01T00:00:00Z" }] };
    const asRow = (over: Record<string, unknown>) => row({ causedBy: 101, fixedBy: 1007, ...over }) as unknown as IncidentCase;
    const held = (set: IncidentCase[]) => {
      const r = incidentCandidates(input({ labels: [pop("bug", [issue(7, shared), issue(8, shared)]), pop("from-consumer", [])], set }));
      if (r.reading === "UNMEASURED") throw new Error(r.why);
      return r.candidates.map(c => [c.source, c.inSet]);
    };

    test("two issues closed by one pull request, with a row for only one: the other is missing", () => {
      expect(held([asRow({ issue: 7 })])).toEqual([
        ["#7", true],
        ["#8", false],
      ]);
    });

    test("the row holds the issue it names, whichever issue comes first", () => {
      expect(held([asRow({ issue: 8 })])).toEqual([
        ["#7", false],
        ["#8", true],
      ]);
    });

    test("a row naming no issue still holds a candidate by its fixing pull request", () => {
      expect(held([asRow({})])).toEqual([
        ["#7", true],
        ["#8", true],
      ]);
    });

    test("a row for each issue holds both", () => {
      expect(held([asRow({ issue: 7 }), asRow({ issue: 8, causedBy: 102 })])).toEqual([
        ["#7", true],
        ["#8", true],
      ]);
    });

    test("a row naming another issue does not hold one that shares its fixing pull request", () => {
      expect(held([asRow({ issue: 99 })])).toEqual([
        ["#7", false],
        ["#8", false],
      ]);
    });

    test("the summary counts the missing one", () => {
      const r = incidentCandidates(
        input({ labels: [pop("bug", [issue(7, shared), issue(8, shared)]), pop("from-consumer", [])], set: [asRow({ issue: 7 })] }),
      );
      if (r.reading === "UNMEASURED") throw new Error(r.why);
      expect(r.searched.join("\n")).toContain("1 already in the case set, 1 not");
    });
  });

  test("a revert with no pull request of its own is in the set when a revert row names what it reverted", () => {
    // Round 2 of #3120: `git revert` pushed with no squash suffix has no
    // fixing number to match, so the row it matches is the one whose cause
    // is the commit it undid.
    const r = incidentCandidates(
      input({
        commits: [
          { sha: "abc1234def", subject: 'Revert "Sweep the tree (#12)"' },
          { sha: "bcd2345efa", subject: 'Revert "Read the board (#13)"' },
        ],
        set: [row({ causedBy: 12, fixedBy: 99, fixKind: "revert" }) as unknown as IncidentCase, row({ causedBy: 13, fixedBy: 98 }) as unknown as IncidentCase],
      }),
    );
    if (r.reading === "UNMEASURED") throw new Error(r.why);
    // 13's row is a fix-forward, so it does not hold the revert of 13.
    expect(r.candidates.map(c => [c.source, c.inSet])).toEqual([
      ["abc1234", true],
      ["bcd2345", false],
    ]);
  });

  test("a revert with no body cause is not held by a fix-forward row that names an issue and shares its pull request (#3237)", () => {
    const r = incidentCandidates(
      input({
        commits: [{ sha: "abc1234def", subject: 'Revert "Sweep the tree (#12)" (#15)' }],
        revertBodies: new Map([[15, ""]]),
        set: [row({ causedBy: 101, fixedBy: 15, issue: 7 }) as unknown as IncidentCase],
      }),
    );
    if (r.reading === "UNMEASURED") throw new Error(r.why);
    expect(r.candidates.map(c => [c.source, c.inSet])).toEqual([["abc1234", false]]);
  });
});

describe("#1658: a revert subject names what it reverted", () => {
  test("a git revert of squash commit 12, itself squash-merged as 15", () => {
    expect(revertOf('Revert "Sweep the tree (#12)" (#15)')).toEqual({ reverted: 12, revertPr: 15 });
  });
  test("a local git revert, before any pull request", () => {
    expect(revertOf('Revert "Sweep the tree (#12)"')).toEqual({ reverted: 12, revertPr: null });
  });
  test("an imperative subject that starts with the word Revert is not a revert", () => {
    // Round 1 of #3120: "Revert the sweep timeout to 30s" changes a setting.
    // Only git's own form, a quoted title, undoes a commit.
    expect(revertOf("Revert the sweep timeout to 30s (#40)")).toBeNull();
  });
  test("a subject that only mentions a revert is not one", () => {
    expect(revertOf("Do not revert the sweep (#20)")).toBeNull();
    expect(revertOf('Fix how Revert "Sweep the tree (#12)" is read (#20)')).toBeNull();
  });
  test("text after the quoted title, other than a squash suffix, is not git's form", () => {
    // Round 2 of #3120: the closing quote was not anchored to the end.
    expect(revertOf('Revert "sweep" default to 30s (#40)')).toBeNull();
    expect(revertOf('Revert "feature" flag removal (#30)')).toBeNull();
  });
  test("a revert of a revert keeps its outer suffix", () => {
    expect(revertOf('Revert "Revert "Sweep the tree (#12)" (#15)" (#16)')).toEqual({ reverted: 15, revertPr: 16 });
  });
});

describe("#3125: only a number that ends the quoted title names the cause", () => {
  // A squash merge appends ` (#N)` to the title, so that suffix is the cause.
  // A `(#N)` anywhere else in the title is part of the title. On main,
  // `fix(#N): …` subjects name an issue at the start, and a local revert of
  // one with no squash suffix used to read that issue as the cause.
  test("a conventional-commit issue prefix is not the cause", () => {
    expect(revertOf('Revert "fix(#1103): read the board"')).toEqual({ reverted: null, revertPr: null });
    expect(revertOf('Revert "fix(#1103): read the board" (#1120)')).toEqual({ reverted: null, revertPr: 1120 });
  });
  test("with a squash suffix as well, the suffix is the cause and the prefix is not", () => {
    expect(revertOf('Revert "fix(#1103): read the board (#1110)" (#1120)')).toEqual({ reverted: 1110, revertPr: 1120 });
  });
  test("a number in the middle of the title is not the cause", () => {
    expect(revertOf('Revert "Read (#12) twice"')).toEqual({ reverted: null, revertPr: null });
    expect(revertOf('Revert "Read (#12) twice" (#15)')).toEqual({ reverted: null, revertPr: 15 });
  });
  test("a number joined to the word before it is not a squash suffix", () => {
    // GitHub writes the suffix after a space: `title (#N)`.
    expect(revertOf('Revert "fix(#12)"')).toEqual({ reverted: null, revertPr: null });
  });
  test("of two suffixes, the last ends the title", () => {
    expect(revertOf('Revert "Sweep the tree (#10) (#12)" (#15)')).toEqual({ reverted: 12, revertPr: 15 });
  });
  test("a local revert of a local revert names no cause", () => {
    // The commit it undoes, `Revert "Sweep the tree (#12)"`, has no pull
    // request of its own, so 12 is what that one reverted, not this one.
    expect(revertOf('Revert "Revert "Sweep the tree (#12)""')).toEqual({ reverted: null, revertPr: null });
  });
  test("the candidate list carries the same reading", () => {
    const r = incidentCandidates(input({ commits: [{ sha: "cde3456fab", subject: 'Revert "fix(#1103): read the board"' }] }));
    if (r.reading === "UNMEASURED") throw new Error(r.why);
    expect(r.candidates.map(c => [c.source, c.cause])).toEqual([["cde3456", { from: "none" }]]);
  });
});

describe("#3229: a revert's cause comes from its pull request's body, and the subject is only a hint", () => {
  // A squash suffix ` (#12)` and a parenthesised issue number a person wrote
  // are the same characters, so no subject parse can tell them apart. GitHub's
  // Revert button writes the cause as structured text in the pull request
  // body, `Reverts owner/repo#12`, and that is read first.
  const one = (subject: string, bodies: [number, string | null][] = []) => {
    const r: CandidateReading = incidentCandidates(input({ commits: [{ sha: "abc1234def", subject }], revertBodies: new Map(bodies) }));
    if (r.reading === "UNMEASURED") throw new Error(r.why);
    expect(r.candidates.length).toBe(1);
    return r.candidates[0]!;
  };

  test("a title with no suffix, whose pull request body says Reverts hornjason/rungate#12, reads 12 from the body", () => {
    expect(one('Revert "Sweep the tree" (#15)', [[15, "Reverts hornjason/rungate#12"]]).cause).toEqual({ from: "body", cause: 12, subject: null });
  });
  test("with no Reverts line, the subject's suffix is kept and labelled a hint", () => {
    expect(one('Revert "Sweep the tree (#12)" (#15)', [[15, "The sweep deleted a live worktree."]]).cause).toEqual({ from: "subject", cause: 12 });
  });
  test("a body naming #11 beside a suffix naming #12 reads 11, and keeps 12 beside it", () => {
    expect(one('Revert "Sweep the tree (#12)" (#15)', [[15, "Reverts hornjason/rungate#11"]]).cause).toEqual({ from: "body", cause: 11, subject: 12 });
  });
  test("a body that was not read is UNMEASURED: not no cause, and not the subject's hint", () => {
    const c = one('Revert "Sweep the tree (#12)" (#15)');
    expect(c.cause).toMatchObject({ from: "unmeasured", subject: 12 });
    if (c.cause.from === "unmeasured") expect(c.cause.why).toContain("#15");
  });
  test("a number that is an issue, not a pull request, has no body: UNMEASURED", () => {
    const c = one('Revert "Sweep the tree" (#15)', [[15, null]]);
    expect(c.cause).toMatchObject({ from: "unmeasured", subject: null });
    if (c.cause.from === "unmeasured") expect(c.cause.why).toContain("#15");
  });
  test("a local revert has no pull request and so no body: its subject is a hint", () => {
    expect(one('Revert "Sweep the tree (#12)"').cause).toEqual({ from: "subject", cause: 12 });
  });
  test("no suffix and no Reverts line names nothing: a person names it", () => {
    expect(one('Revert "Sweep the tree" (#15)', [[15, ""]]).cause).toEqual({ from: "none" });
  });
  test("a Reverts line naming another repository is UNMEASURED, naming it, and not this one's cause", () => {
    // No row of this set can hold a pull request in another repository, and
    // falling back to the subject would hide what the body said.
    const c = one('Revert "Sweep the tree (#12)" (#15)', [[15, "Reverts someone/else#11"]]);
    expect(c.cause).toMatchObject({ from: "unmeasured", subject: 12 });
    if (c.cause.from === "unmeasured") expect(c.cause.why).toContain("someone/else#11, in another repository");
  });
  test("the short form a person writes, Reverts #12, names this repository's 12", () => {
    expect(one('Revert "Sweep the tree" (#15)', [[15, "Reverts #12"]]).cause).toEqual({ from: "body", cause: 12, subject: null });
  });
  test("the short and the long form naming the same number are one cause", () => {
    expect(one('Revert "Sweep the tree" (#15)', [[15, "Reverts hornjason/rungate#12\nReverts #12"]]).cause).toEqual({
      from: "body",
      cause: 12,
      subject: null,
    });
  });
  test("the repository is matched as GitHub matches it, without regard to case", () => {
    expect(one('Revert "Sweep the tree" (#15)', [[15, "Reverts HornJason/RunGate#12"]]).cause).toEqual({ from: "body", cause: 12, subject: null });
  });
  test("the line is read under GitHub's CRLF line endings", () => {
    expect(one('Revert "Sweep the tree" (#15)', [[15, "Reverts hornjason/rungate#12\r\n\r\nIt deleted a live worktree.\r\n"]]).cause).toEqual({
      from: "body",
      cause: 12,
      subject: null,
    });
  });
  test("only a line that is the Reverts line counts, not the words inside a sentence", () => {
    // One sentence ends on the reference and one starts with it, so each end
    // of the line is held by its own case.
    expect(one('Revert "Sweep the tree" (#15)', [[15, "This partly Reverts hornjason/rungate#12"]]).cause).toEqual({ from: "none" });
    expect(one('Revert "Sweep the tree" (#15)', [[15, "Reverts hornjason/rungate#12 and keeps the rest."]]).cause).toEqual({ from: "none" });
  });
  test("a body naming two causes is UNMEASURED, naming both", () => {
    const c = one('Revert "Sweep the tree" (#15)', [[15, "Reverts hornjason/rungate#11\nReverts hornjason/rungate#12"]]);
    expect(c.cause.from).toBe("unmeasured");
    if (c.cause.from === "unmeasured") expect(c.cause.why).toMatch(/#11.*#12/);
  });
  test("the same cause written twice is one cause", () => {
    expect(one('Revert "Sweep the tree" (#15)', [[15, "Reverts hornjason/rungate#12\nReverts hornjason/rungate#12"]]).cause).toEqual({
      from: "body",
      cause: 12,
      subject: null,
    });
  });
  test("the population line counts how many causes came from a body and how many are UNMEASURED", () => {
    const r = incidentCandidates(
      input({
        commits: [
          { sha: "a".repeat(40), subject: 'Revert "One" (#15)' },
          { sha: "b".repeat(40), subject: 'Revert "Two (#13)" (#16)' },
          { sha: "c".repeat(40), subject: 'Revert "Three (#14)"' },
        ],
        revertBodies: new Map([[15, "Reverts hornjason/rungate#12"]]),
      }),
    );
    if (r.reading === "UNMEASURED") throw new Error(r.why);
    expect(r.searched.join("\n")).toContain("2 with a pull request of their own: 1 named its cause in the body, 1 UNMEASURED");
  });
});

describe("#3229: a revert whose cause came from its body is in the set only beside a row for that pair", () => {
  const held = (subject: string, body: string | undefined, rowAt: Partial<Record<keyof IncidentCase, unknown>>) => {
    const r = incidentCandidates(
      input({
        commits: [{ sha: "abc1234def", subject }],
        revertBodies: new Map(body === undefined ? [] : [[15, body]]),
        set: [row({ fixKind: "revert", ...rowAt }) as unknown as IncidentCase],
      }),
    );
    if (r.reading === "UNMEASURED") throw new Error(r.why);
    return r.candidates[0]!.inSet;
  };

  test("a row with the same fix and another cause does not hold it", () => {
    // Carried onto #3229 from PR #3233's review: a revert of #12 squash-merged
    // as #15 read held when the only row was {causedBy: 13, fixedBy: 15}.
    expect(held('Revert "Sweep the tree" (#15)', "Reverts hornjason/rungate#12", { causedBy: 13, fixedBy: 15 })).toBe(false);
  });
  test("a row with the same cause and another fix does not hold it", () => {
    expect(held('Revert "Sweep the tree" (#15)', "Reverts hornjason/rungate#12", { causedBy: 12, fixedBy: 99 })).toBe(false);
  });
  test("a row with the same cause and fix holds it", () => {
    expect(held('Revert "Sweep the tree" (#15)', "Reverts hornjason/rungate#12", { causedBy: 12, fixedBy: 15 })).toBe(true);
  });
  test("with only a subject's hint, a row a person wrote for the same fix still holds it", () => {
    // The hint does not overrule the cause a person named in the row.
    expect(held('Revert "Sweep the tree (#12)" (#15)', "", { causedBy: 13, fixedBy: 15 })).toBe(true);
  });
  // PR #3242's review: an UNMEASURED cause names no incident a row could
  // hold, so a row for the same fix holds nothing. Each case keeps the
  // subject's #12 and a row for one cause with fix #15, the shape that read
  // held through the fix-only fallback.
  test("a body naming two causes is not held by a row for one of them", () => {
    const body = "Reverts hornjason/rungate#11\nReverts hornjason/rungate#13";
    expect(held('Revert "Sweep the tree (#12)" (#15)', body, { causedBy: 11, fixedBy: 15 })).toBe(false);
  });
  test("a body naming another repository is not held by a row for the subject's number", () => {
    expect(held('Revert "Sweep the tree (#12)" (#15)', "Reverts other/repo#12", { causedBy: 12, fixedBy: 15 })).toBe(false);
  });
  test("a body that was not read is not held by a row for the same fix", () => {
    expect(held('Revert "Sweep the tree (#12)" (#15)', undefined, { causedBy: 12, fixedBy: 15 })).toBe(false);
  });
});

// ── The script ───────────────────────────────────────────────────────────

const fakeSources = (over: Partial<CandidateSources> = {}): CandidateSources => ({
  closedIssues: async (_repo, label) => pop(label, label === "bug" ? [issue(7)] : []),
  history: async () => [1, 2, 3].map(n => ({ sha: `${n}`.repeat(40), subject: `change ${n}` })),
  pullRequestBodies: async (_repo, numbers) => new Map(numbers.map(n => [n, ""])),
  ...over,
});

function capture(fn: () => Promise<number>): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const log = console.log;
  const error = console.error;
  console.log = (...a: unknown[]) => void out.push(a.join(" "));
  console.error = (...a: unknown[]) => void err.push(a.join(" "));
  return fn().then(
    code => {
      console.log = log;
      console.error = error;
      return { code, out: out.join("\n"), err: err.join("\n") };
    },
    e => {
      console.log = log;
      console.error = error;
      throw e;
    },
  );
}

function rootWithSet(text: string): string {
  const d = tempDir();
  mkdirSync(join(d, "evals", "incident-cases"), { recursive: true });
  writeFileSync(join(d, INCIDENT_CASES_PATH), text);
  return d;
}

describe("#1658: scripts/incident-candidates.ts", () => {
  test("searches both labels, prints the population, then each candidate", async () => {
    const asked: string[] = [];
    const r = await capture(() =>
      main(["--repo", "o/r"], rootWithSet(setOf()), fakeSources({
        closedIssues: async (_repo, label) => {
          asked.push(label);
          return pop(label, label === "bug" ? [issue(7)] : []);
        },
      })),
    );
    expect(r.code).toBe(0);
    expect(asked).toEqual([...LABELS]);
    expect(r.out).toContain("3 commits on origin/main");
    expect(r.out).toContain("1 closed issues labelled bug");
    expect(r.out).toContain("#7");
    expect(r.out).toContain("FOUND");
  });

  test("an empty search prints EMPTY beside what it searched, not a pass", async () => {
    const r = await capture(() =>
      main(["--repo", "o/r"], rootWithSet(setOf()), fakeSources({ closedIssues: async (_r, label) => pop(label, []) })),
    );
    expect(r.code).toBe(0);
    expect(r.out).toContain("EMPTY");
    expect(r.out).toContain("0 closed issues labelled bug");
    expect(r.out).not.toMatch(/\b(OK|PASS|clean)\b/);
  });

  test("a tracker that cannot be read is UNMEASURED, and nothing is listed", async () => {
    const r = await capture(() =>
      main(["--repo", "o/r"], rootWithSet(setOf()), fakeSources({
        closedIssues: async () => {
          throw new Error("HTTP 502");
        },
      })),
    );
    expect(r.code).toBe(REFUSAL_EXIT);
    expect(r.err).toContain("UNMEASURED");
    expect(r.err).toContain("HTTP 502");
    expect(r.out).not.toContain("#7");
  });

  test("a case set that cannot be read is UNMEASURED: which candidates it holds is unknown", async () => {
    const r = await capture(() => main(["--repo", "o/r"], rootWithSet("{}"), fakeSources()));
    expect(r.code).toBe(REFUSAL_EXIT);
    expect(r.err).toContain("UNMEASURED");
  });

  test("a repository that is not owner/name is refused", async () => {
    const r = await capture(() => main(["--repo", "nope"], rootWithSet(setOf()), fakeSources()));
    expect(r.code).toBe(REFUSAL_EXIT);
  });
});

describe("#3229: the script reads each revert's pull request body and says where every cause came from", () => {
  const history = async () => [
    { sha: "a".repeat(40), subject: "Sweep the tree (#12)" },
    { sha: "b".repeat(40), subject: 'Revert "Sweep the tree (#12)" (#15)' },
    { sha: "c".repeat(40), subject: 'Revert "Read the board (#13)" (#16)' },
    { sha: "d".repeat(40), subject: 'Revert "Read the tracker (#14)"' },
  ];
  const run = (pullRequestBodies: CandidateSources["pullRequestBodies"]) =>
    capture(() => main(["--repo", "hornjason/rungate"], rootWithSet(setOf()), fakeSources({ history, pullRequestBodies })));

  test("it asks for the bodies of the reverts' own pull requests, and no others", async () => {
    const asked: number[][] = [];
    const r = await run(async (repo, numbers) => {
      expect(repo).toBe("hornjason/rungate");
      asked.push([...numbers]);
      return new Map(numbers.map(n => [n, ""]));
    });
    expect(r.code).toBe(0);
    expect(asked).toEqual([[15, 16]]);
  });

  test("a body's cause, a subject's hint and an unread body are each labelled so", async () => {
    const r = await run(async () => new Map([[15, "Reverts hornjason/rungate#11"]]));
    expect(r.code).toBe(0);
    const line = (sha: string) => r.out.split("\n").find(l => l.includes(`  ${sha}  `)) ?? "";
    // The body wins over the suffix, and the listing shows both.
    expect(line("bbbbbbb")).toContain("cause: #11, from #15's body");
    expect(line("bbbbbbb")).toContain("its subject names #12");
    // #16 was asked for and not returned: its cause is unknown, not absent.
    expect(line("ccccccc")).toContain("cause: UNMEASURED");
    expect(line("ccccccc")).toContain("subject names #13");
    expect(line("ccccccc")).not.toContain("a person names it");
    // A local revert has no pull request, so its subject is all there is.
    expect(line("ddddddd")).toContain("cause: #14, a hint from the subject");
  });

  test("a body source that cannot be read is UNMEASURED, and nothing is listed", async () => {
    const r = await run(async () => {
      throw new Error("HTTP 502");
    });
    expect(r.code).toBe(REFUSAL_EXIT);
    expect(r.err).toContain("UNMEASURED");
    expect(r.err).toContain("HTTP 502");
    expect(r.out).not.toContain("bbbbbbb");
  });
});

describe("#3229: the pull request body reader", () => {
  const reply = (nodes: Record<string, unknown>) => JSON.stringify({ data: { repository: nodes } });

  test("asks for every number in one query and maps a pull request to its body and an issue to null", async () => {
    const queries: string[] = [];
    const bodies = await readPullRequestBodies("o/r", [15, 16], args => {
      queries.push(args.join(" "));
      return reply({
        n15: { __typename: "PullRequest", number: 15, body: "Reverts o/r#12" },
        n16: { __typename: "Issue" },
      });
    });
    expect(queries.length).toBe(1);
    expect(queries[0]).toContain("owner=o");
    expect(queries[0]).toContain("name=r");
    expect([...bodies]).toEqual([
      [15, "Reverts o/r#12"],
      [16, null],
    ]);
  });

  test("no numbers makes no call", async () => {
    const bodies = await readPullRequestBodies("o/r", [], () => {
      throw new Error("called");
    });
    expect(bodies.size).toBe(0);
  });

  test("a number the reply leaves out throws, rather than reading as a pull request with no body", async () => {
    await expect(readPullRequestBodies("o/r", [15, 16], () => reply({ n15: { __typename: "PullRequest", number: 15, body: "" } }))).rejects.toThrow(
      "#16",
    );
  });

  test("a pull request whose body did not come back as text throws", async () => {
    await expect(readPullRequestBodies("o/r", [15], () => reply({ n15: { __typename: "PullRequest", number: 15 } }))).rejects.toThrow("#15");
  });

  test("one number naming nothing fails its query, so each is asked alone and only that one reads as no pull request", async () => {
    const asked: number[][] = [];
    const bodies = await readPullRequestBodies("o/r", [15, 99999, 16], args => {
      const query = args.find(a => a.startsWith("query="))!;
      const nums = [...query.matchAll(/issueOrPullRequest\(number: (\d+)\)/g)].map(m => Number(m[1]));
      asked.push(nums);
      if (nums.includes(99999)) throw new Error("gh: Could not resolve to an issue or pull request with the number of 99999.");
      return reply(Object.fromEntries(nums.map(n => [`n${n}`, { __typename: "PullRequest", number: n, body: `b${n}` }])));
    });
    expect(asked).toEqual([[15, 99999, 16], [15], [99999], [16]]);
    expect([...bodies]).toEqual([
      [15, "b15"],
      [99999, null],
      [16, "b16"],
    ]);
  });

  test("any other failure throws, even asked alone, rather than reading as no pull request", async () => {
    await expect(
      readPullRequestBodies("o/r", [15, 16], () => {
        throw new Error("HTTP 502");
      }),
    ).rejects.toThrow("HTTP 502");
  });

  test("more numbers than one query holds are read in several, and every one is kept", async () => {
    let calls = 0;
    const numbers = Array.from({ length: 120 }, (_, i) => i + 1);
    const bodies = await readPullRequestBodies("o/r", numbers, args => {
      calls++;
      const query = args.find(a => a.startsWith("query="))!;
      const asked = [...query.matchAll(/n(\d+): issueOrPullRequest\(number: (\d+)\)/g)].map(m => Number(m[2]));
      return reply(Object.fromEntries(asked.map(n => [`n${n}`, { __typename: "PullRequest", number: n, body: `b${n}` }])));
    });
    expect(calls).toBeGreaterThan(1);
    expect(bodies.size).toBe(120);
    expect(bodies.get(120)).toBe("b120");
  });
});

describe("#1658: the live readers", () => {
  const page = (nodes: unknown[], pageInfo: unknown, totalCount: number) =>
    JSON.stringify({ data: { repository: { issues: { totalCount, pageInfo, nodes } } } });
  const node = (number: number) => ({
    number,
    title: `issue ${number}`,
    stateReason: "COMPLETED",
    closedByPullRequestsReferences: { totalCount: 1, nodes: [{ number: number + 1000, mergedAt: "2026-11-01T00:00:00Z" }] },
  });

  test("the closed-issue reader walks every page and keeps the reported total", async () => {
    const calls: string[][] = [];
    const pages = [page([node(1)], { hasNextPage: true, endCursor: "c1" }, 2), page([node(2)], { hasNextPage: false, endCursor: null }, 2)];
    const p = await readClosedLabel("o/r", "bug", args => {
      calls.push([...args]);
      return pages[calls.length - 1]!;
    });
    expect(p.totalCount).toBe(2);
    expect(p.issues.map(i => i.number)).toEqual([1, 2]);
    expect(p.issues[0]!.closingPrs).toEqual([{ number: 1001, mergedAt: "2026-11-01T00:00:00Z" }]);
    expect(calls[1]!.join(" ")).toContain("after=c1");
    expect(calls[0]!.join(" ")).toContain("label=bug");
  });

  // Round 1 of #3120: the closing pull requests are a second connection, and
  // a list cut short there hides the merged fix as surely as a dropped page.
  test("an issue whose closing pull requests were cut short throws, naming the issue", async () => {
    const cut = { ...node(5), closedByPullRequestsReferences: { totalCount: 11, nodes: node(5).closedByPullRequestsReferences.nodes } };
    await expect(readClosedLabel("o/r", "bug", () => page([cut], { hasNextPage: false, endCursor: null }, 1))).rejects.toThrow(/#5/);
  });

  test("an issue whose closing pull requests came back null throws, rather than reading as none", async () => {
    const unread = { ...node(6), closedByPullRequestsReferences: null };
    await expect(readClosedLabel("o/r", "bug", () => page([unread], { hasNextPage: false, endCursor: null }, 1))).rejects.toThrow(/#6/);
  });

  test("a page that cannot say whether more exist throws rather than ending the read", async () => {
    await expect(readClosedLabel("o/r", "bug", () => page([node(1)], { hasNextPage: true, endCursor: "" }, 2))).rejects.toThrow();
  });

  function git(cwd: string, ...args: string[]) {
    const r = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf-8" });
    if (r.status !== 0) throw new Error(r.stderr);
    return r.stdout;
  }
  function repoWithHistory(): string {
    const d = tempDir();
    git(d, "init", "-q", "-b", "main");
    git(d, "config", "user.email", "t@example.invalid");
    git(d, "config", "user.name", "t");
    git(d, "commit", "-q", "--allow-empty", "-m", "Sweep the tree (#12)");
    git(d, "commit", "-q", "--allow-empty", "-m", 'Revert "Sweep the tree (#12)" (#15)');
    git(d, "commit", "-q", "--allow-empty", "-m", "Do not revert the sweep (#20)");
    return d;
  }

  test("the history reader returns every commit on the ref, with its full sha and subject", async () => {
    const d = repoWithHistory();
    const h = await LIVE_SOURCES.history(d, "main");
    expect(h.map(c => c.subject)).toEqual([
      "Do not revert the sweep (#20)",
      'Revert "Sweep the tree (#12)" (#15)',
      "Sweep the tree (#12)",
    ]);
    expect(h.every(c => /^[0-9a-f]{40}$/.test(c.sha))).toBe(true);
  });

  test("a shallow clone is refused: its history is not the population", async () => {
    const d = repoWithHistory();
    const shallow = tempDir();
    rmSync(shallow, { recursive: true, force: true });
    const r = spawnSync("git", ["clone", "-q", "--depth", "1", `file://${d}`, shallow], { encoding: "utf-8" });
    expect(r.status, r.stderr).toBe(0);
    await expect(LIVE_SOURCES.history(shallow, "HEAD")).rejects.toThrow(/shallow/);
  });

  test("a ref that does not exist throws rather than reading as no history", async () => {
    await expect(LIVE_SOURCES.history(repoWithHistory(), "no-such-ref")).rejects.toThrow();
  });
});

describe("#4087: the production reader refuses a confirmed row its record does not prove", () => {
  const write = (dir: string, rows: unknown[], recs?: unknown[]) => {
    mkdirSync(join(dir, "evals/incident-cases"), { recursive: true });
    writeFileSync(join(dir, "evals/incident-cases/cases.json"), JSON.stringify({ cases: rows }));
    if (recs) writeFileSync(join(dir, "evals/incident-cases/confirmations.json"), JSON.stringify({ confirmations: recs }));
  };
  const good = { causedBy: 101, fixedBy: 140, confirmedBy: "hornjason", ...confirmedContent(row()), commit: "abc", authorLogin: "hornjason", committerLogin: "web-flow", verified: true, reason: "valid" };

  test("a confirmed row with no records file is REFUSED", () => {
    const d = tempDir();
    write(d, [row({ confirmedBy: "hornjason" })]);
    expect(readIncidentCases(d).reading).toBe("REFUSED");
  });

  test("a confirmed row with a passing record is MEASURED", () => {
    const d = tempDir();
    write(d, [row({ confirmedBy: "hornjason" })], [good]);
    expect(readIncidentCases(d, () => [{ causedBy: 101, fixedBy: 140, commit: "abc", confirmedBy: "hornjason", onlyThisRow: true }]).reading).toBe("MEASURED");
  });

  test("a second confirmed row for the same cause is not proved by the first row's record", () => {
    const d = tempDir();
    write(d, [row({ confirmedBy: "hornjason" }), row({ confirmedBy: "hornjason", fixedBy: 141 })], [good]);
    const r = readIncidentCases(d, (_root, confirmed) => confirmed.map(c => ({ causedBy: c.causedBy, fixedBy: c.fixedBy, commit: "abc", confirmedBy: "hornjason", onlyThisRow: true })));
    expect(r.reading).toBe("REFUSED");
    if (r.reading === "REFUSED") expect(r.problems.join("\n")).toContain("has no record");
  });
});

describe("#4559: every reader of the set runs the confirmation check", () => {
  const confirmedSet = setOf(row({ confirmedBy: "hornjason" }));
  const good = { causedBy: 101, fixedBy: 140, confirmedBy: "hornjason", ...confirmedContent(row()), commit: "abc", authorLogin: "hornjason", committerLogin: "web-flow", verified: true, reason: "valid" };

  test("CRC-M1: parseIncidentCases refuses a confirmed row with no matching record, and takes a proved one", () => {
    const refused = parseWithMatchingWriters(confirmedSet, []);
    expect(refused.reading).toBe("REFUSED");
    if (refused.reading === "REFUSED") expect(refused.problems.join("\n")).toContain("has no record");
    expect(parseWithMatchingWriters(confirmedSet, [good]).reading).toBe("MEASURED");
  });

  test("an agent-authored record is refused through parseIncidentCases, not only through readIncidentCases", () => {
    const r = parseWithMatchingWriters(confirmedSet, [{ ...good, authorLogin: "rungate-bot" }]);
    expect(r.reading).toBe("REFUSED");
  });

  test("records that could not be read: REFUSED when the file is wrong, UNMEASURED when it is not there, never MEASURED", () => {
    const wrong = parseWithMatchingWriters(confirmedSet, { problem: "records file is not JSON" });
    expect(wrong.reading).toBe("REFUSED");
    const absent = parseWithMatchingWriters(confirmedSet, { problem: "records file is absent at that commit", unmeasured: true });
    expect(absent.reading).toBe("UNMEASURED");
    if (absent.reading === "UNMEASURED") {
      expect(absent.why).toContain("absent at that commit");
      expect(absent.confirmed).toEqual([]);
    }
  });

  test("a set with no confirmed row has nothing to prove, so unreadable records change nothing", () => {
    expect(parseWithMatchingWriters(setOf(row()), { problem: "gone" }).reading).toBe("UNMEASURED");
  });

  test("a set that is itself refused stays refused whatever the records say", () => {
    expect(parseWithMatchingWriters("{}", [good]).reading).toBe("REFUSED");
  });
});

describe("#4087: a malformed confirmations file refuses, it does not throw", () => {
  test("a null record is a REFUSED reading", () => {
    const d = tempDir();
    mkdirSync(join(d, "evals/incident-cases"), { recursive: true });
    writeFileSync(join(d, "evals/incident-cases/cases.json"), JSON.stringify({ cases: [row({ confirmedBy: "hornjason" })] }));
    writeFileSync(join(d, "evals/incident-cases/confirmations.json"), JSON.stringify({ confirmations: [null] }));
    expect(readIncidentCases(d).reading).toBe("REFUSED");
  });
});

// ── #4558: CI re-reads each confirmation commit live (CRC-M1) ─────────────
import { DRIFT_EXIT, UNMEASURED_EXIT, confirmationDrift, readLive, main as confirmationsMain } from "../scripts/incident-confirmations-check";

describe("#4558: a CI step re-reads each confirmation commit and compares every field", () => {
  const REC = "619b03ba2db1d781938bcb4523cc235c0a4b08e1";
  // The live row's content, as cases.json holds it (the committed record carries the same).
  const ROWC = { incident: "board-init --write refused on the first read of the board's items after its adds; GitHub lists them a moment late, so a whole board read UNMEASURED and its ids were not written into the config", where: ["lib/board-init.ts"], fixKind: "fix-forward" };
  const caseRow = (who: string | null, over: Record<string, unknown> = {}) => ({ causedBy: 2991, fixedBy: 3255, ...ROWC, confirmedBy: who, ...over });
  const OTHER_ROW = { causedBy: 1, fixedBy: 2, incident: "another defect", where: ["lib/a.ts"], fixKind: "revert", confirmedBy: null };
  const recorded = (over: Partial<ConfirmationRecord> = {}): ConfirmationRecord => ({
    causedBy: 2991,
    fixedBy: 3255,
    confirmedBy: "hornjason",
    ...ROWC,
    commit: REC,
    authorLogin: "hornjason",
    committerLogin: "web-flow",
    verified: true,
    reason: "valid",
    ...over,
  }) as ConfirmationRecord;
  // GitHub's reply as the jq filter shapes it.
  const live = (over: Record<string, unknown> = {}): string =>
    JSON.stringify({ commit: REC, authorLogin: "hornjason", committerLogin: "web-flow", verified: true, reason: "valid", ...over });
  // The tree's own cases.json is what a pull request would merge; `treeRows` defaults to the row as the live set holds it.
  const projectWith = (records: unknown, treeRows: unknown[] = [caseRow("hornjason")], topLevel: Record<string, unknown> = {}): string => {
    const d = tempDir();
    mkdirSync(join(d, "evals/incident-cases"), { recursive: true });
    writeFileSync(join(d, "evals/incident-cases/confirmations.json"), JSON.stringify({ confirmations: records }));
    writeFileSync(join(d, "evals/incident-cases/cases.json"), JSON.stringify({ ...topLevel, cases: treeRows }));
    return d;
  };
  const PARENT = "c".repeat(40);
  // #4779: the sha the compare reading answers as the PR's merge base with main, and the head the check is run at.
  const MERGE_BASE = "b".repeat(40);
  const HEAD = "d".repeat(40);
  // A history of cases.json on main, newest first. `states` is the file at each ref the check may read: a case list, or a
  // whole document when a top-level key matters. `main` is the tip; MERGE_BASE falls back to it, so a world that sets
  // only `main` has a tip and a merge base that read the same.
  type State = unknown[] | { cases: unknown[]; [k: string]: unknown };
  interface World { list: { sha: string; parent: string | null }[]; states: Record<string, State> }
  const worldRun = (w: World) => (args: string[]): string | null => {
    if (args.some(a => a.includes(".parents"))) return PARENT;
    const url = args[1] ?? "";
    if (url.includes("/compare/")) return MERGE_BASE;
    if (url.includes("/commits?")) return JSON.stringify(w.list);
    if (!url.includes("/contents/")) return null;
    const ref = url.split("ref=")[1] ?? "";
    const s = w.states[ref] ?? (ref === MERGE_BASE ? w.states.main : undefined);
    if (s === undefined) throw new Error("HTTP 404");
    return JSON.stringify(Array.isArray(s) ? { cases: s } : s);
  };
  // `gh api` as the live check asks it: the commit reading goes to `reply`; the parent sha, the case set at a ref and main's history are answered here.
  const casesAt = (atCommit: string | null, atParent: string | null) =>
    worldRun({ list: [{ sha: REC, parent: PARENT }], states: { [REC]: [caseRow(atCommit)], [PARENT]: [caseRow(atParent)], main: [caseRow(atCommit)] } });
  const gh = (reply: () => string, cases = casesAt("hornjason", null)) => (args: string[]): string => cases(args) ?? reply();
  const run = (root: string, reply: () => string, cases?: ReturnType<typeof casesAt>): { code: number; err: string } => {
    const err: string[] = [];
    const orig = console.error;
    console.error = (...a: unknown[]) => { err.push(a.join(" ")); };
    try {
      return { code: confirmationsMain(["--head", HEAD], root, gh(reply, cases)), err: err.join("\n") };
    } finally {
      console.error = orig;
    }
  };

  test("an unchanged record matches GitHub's reading and passes", () => {
    expect(confirmationDrift([recorded()], sha => readLive(sha, () => live()))).toEqual([]);
    expect(run(projectWith([recorded()]), () => live()).code).toBe(0);
  });

  const changes: [string, Record<string, unknown>][] = [
    ["authorLogin", { authorLogin: "rungate-bot" }],
    ["committerLogin", { committerLogin: "rungate-bot" }],
    ["verified", { verified: false }],
    ["reason", { reason: "unsigned" }],
  ];
  for (const [field, change] of changes) {
    test(`a live ${field} that differs from the record exits non-zero and names ${field}`, () => {
      const r = run(projectWith([recorded()]), () => live(change));
      expect(r.code).toBe(DRIFT_EXIT);
      expect(r.code).not.toBe(0);
      expect(r.err).toContain(field);
      // and only that field
      for (const other of changes.map(c => c[0]).filter(f => f !== field)) expect(r.err).not.toContain(other);
    });
  }

  test("a record an agent edited by hand (author rewritten to a person) fails against the live reading", () => {
    // The tree says hornjason; GitHub says the commit was an agent's.
    const r = run(projectWith([recorded({ authorLogin: "hornjason" })]), () => live({ authorLogin: "rungate-bot" }));
    expect(r.code).toBe(DRIFT_EXIT);
  });

  test("#4669: a commit that did not write the row's confirmedBy exits non-zero", () => {
    // The row already read "hornjason" at the commit's parent: the commit touched other lines.
    const already = run(projectWith([recorded()]), () => live(), casesAt("hornjason", "hornjason"));
    expect(already.code).toBe(DRIFT_EXIT);
    expect(already.err).toContain("did not write it");
    // The row reads another value at the commit than the record names.
    const other = run(projectWith([recorded()]), () => live(), casesAt(null, null));
    expect(other.code).toBe(DRIFT_EXIT);
    expect(other.err).toContain("not \"hornjason\"");
    // The row is not in the set at the commit at all.
    expect(run(projectWith([recorded()]), () => live(), (args: string[]) => (args.some(a => a.includes(".parents")) ? PARENT : (args[1] ?? "").includes("/contents/") ? JSON.stringify({ cases: [] }) : null)).code).toBe(DRIFT_EXIT);
  });

  test("#4669: a record that names no confirmedBy cannot be compared, and a failed contents read is UNMEASURED", () => {
    const bare = { ...recorded(), confirmedBy: undefined } as unknown as ConfirmationRecord;
    expect(run(projectWith([bare]), () => live()).err).toContain("names no causedBy, fixedBy and confirmedBy");
    const noRead = (args: string[]): string | null => { if (args.some(a => a.includes(".parents"))) return PARENT; if ((args[1] ?? "").includes("/contents/")) throw new Error("HTTP 502"); return null; };
    const r = run(projectWith([recorded()]), () => live(), noRead);
    expect(r.code).toBe(UNMEASURED_EXIT);
    expect(r.err).toContain("UNMEASURED");
  });

  test("a failed, empty or unparseable read is UNMEASURED, never a pass", () => {
    const root = projectWith([recorded()]);
    for (const reply of [() => { throw new Error("HTTP 502"); }, () => "", () => "not json", () => "{}"]) {
      const r = run(root, reply);
      expect(r.code).toBe(UNMEASURED_EXIT);
      expect(r.err).toContain("UNMEASURED");
    }
  });

  test("a record file with no records, or one that cannot be read, is UNMEASURED: nothing was compared", () => {
    expect(run(projectWith([]), () => live()).code).toBe(UNMEASURED_EXIT);
    expect(run(tempDir(), () => live()).code).toBe(UNMEASURED_EXIT);
  });

  test("a recorded sha that is not a full 40-character one is UNMEASURED, not a misleading drift", () => {
    expect(run(projectWith([recorded({ commit: "619b03b" })]), () => live({ commit: "619b03b" })).code).toBe(UNMEASURED_EXIT);
  });

  test("a live commit sha that is not the recorded one is drift", () => {
    const r = run(projectWith([recorded()]), () => live({ commit: "0".repeat(40) }));
    expect(r.code).toBe(DRIFT_EXIT);
    expect(r.err).toContain("619b03ba: commit is");
  });

  describe("#4688 item 1: the row's current confirmedBy is bound to its last writer on main", () => {
    const L1 = "1".repeat(40);
    const L0 = "0".repeat(40);
    const A = "a".repeat(40);
    const go = (w: World, tree: unknown[] = [caseRow("hornjason")], rec: ConfirmationRecord = recorded()) => run(projectWith([rec], tree), () => live(), worldRun(w));
    const base = { [REC]: [caseRow("hornjason"), OTHER_ROW], [PARENT]: [caseRow(null), OTHER_ROW] };
    // REC wrote the value, L0 took it away, L1 put it back.
    const reapplied = (l1Rows: unknown[]): World => ({
      list: [{ sha: L1, parent: L0 }, { sha: L0, parent: REC }, { sha: REC, parent: PARENT }],
      states: { ...base, [L0]: [caseRow(null), OTHER_ROW], [L1]: l1Rows, main: l1Rows },
    });

    test("the record's own commit as the last writer passes", () => {
      expect(go({ list: [{ sha: REC, parent: PARENT }], states: { ...base, main: base[REC] } }, [caseRow("hornjason"), OTHER_ROW]).code).toBe(0);
    });

    test("the record's own commit as the last writer, but a tree that edits incident, where or fixKind, is refused (#4779)", () => {
      const w: World = { list: [{ sha: REC, parent: PARENT }], states: { ...base, main: base[REC] } };
      for (const edit of [{ incident: "edited" }, { where: "edited" }, { fixKind: "revert" }]) {
        const r = go(w, [caseRow("hornjason", edit), OTHER_ROW]);
        expect(r.code, JSON.stringify(edit)).toBe(DRIFT_EXIT);
        expect(r.err).toContain(`this tree's row reads`);
      }
    });

    test("a later commit that rewrites confirmedBy to another value is refused, and named", () => {
      const rows = [caseRow("someone"), OTHER_ROW];
      const r = go({ list: [{ sha: L1, parent: REC }, { sha: REC, parent: PARENT }], states: { ...base, [L1]: rows, main: rows } }, rows);
      expect(r.code).toBe(DRIFT_EXIT);
      expect(r.err).toContain("last written by commit 11111111");
      expect(r.err).toContain('"someone"');
    });

    test("a later re-application of the recorded value that changes only that row is accepted (Jason, 2026-12-15, option 1)", () => {
      expect(go(reapplied([caseRow("hornjason"), OTHER_ROW]), [caseRow("hornjason"), OTHER_ROW]).code).toBe(0);
    });

    test("a later re-application that also changes another row, or another field of this row, is refused", () => {
      const other = go(reapplied([caseRow("hornjason"), { ...OTHER_ROW, incident: "edited" }]), [caseRow("hornjason"), { ...OTHER_ROW, incident: "edited" }]);
      expect(other.code).toBe(DRIFT_EXIT);
      expect(other.err).toContain("changes more than");
      const field = go(reapplied([caseRow("hornjason", { fixKind: "revert" }), OTHER_ROW]), [caseRow("hornjason", { fixKind: "revert" }), OTHER_ROW]);
      expect(field.code).toBe(DRIFT_EXIT);
      expect(field.err).toContain("changes more than");
      const added = go(reapplied([caseRow("hornjason"), OTHER_ROW, { ...OTHER_ROW, causedBy: 9 }]), [caseRow("hornjason"), OTHER_ROW, { ...OTHER_ROW, causedBy: 9 }]);
      expect(added.code).toBe(DRIFT_EXIT);
    });

    test("a newer commit that changes only another row is walked past to the writer behind it", () => {
      const X = "2".repeat(40);
      const xRows = [caseRow("hornjason"), { ...OTHER_ROW, incident: "reworded later" }];
      const viaReapply = reapplied([caseRow("hornjason"), OTHER_ROW]);
      const w: World = { list: [{ sha: X, parent: L1 }, ...viaReapply.list], states: { ...viaReapply.states, [X]: xRows, main: xRows } };
      expect(go(w, xRows).code).toBe(0);
      const direct: World = { list: [{ sha: X, parent: REC }, { sha: REC, parent: PARENT }], states: { ...base, [X]: xRows, main: xRows } };
      expect(go(direct, xRows).code).toBe(0);
      // and it is the writer behind X that is judged: a re-write to another value there is still refused
      const wrong = [caseRow("someone"), OTHER_ROW];
      const bad: World = { list: [{ sha: X, parent: L1 }, { sha: L1, parent: REC }, { sha: REC, parent: PARENT }], states: { ...base, [L1]: wrong, [X]: [caseRow("someone"), { ...OTHER_ROW, incident: "reworded later" }], main: [caseRow("someone"), { ...OTHER_ROW, incident: "reworded later" }] } };
      expect(go(bad, bad.states.main as unknown[]).code).toBe(DRIFT_EXIT);
    });

    test("a tree that rewrites the row is the last writer, judged the same way", () => {
      // main has the row unconfirmed; the tree confirms it. The record's commit is on the branch, so the tree is the writer.
      const main: World = { list: [{ sha: A, parent: L0 }], states: { ...base, [A]: [caseRow(null), OTHER_ROW], main: [caseRow(null), OTHER_ROW] } };
      expect(go(main, [caseRow("hornjason"), OTHER_ROW]).code).toBe(0);
      const more = go(main, [caseRow("hornjason"), { ...OTHER_ROW, where: ["lib/b.ts"] }]);
      expect(more.code).toBe(DRIFT_EXIT);
      expect(more.err).toContain("this tree");
      expect(go(main, [caseRow("someone"), OTHER_ROW]).code).toBe(DRIFT_EXIT);
    });

    describe("#4779: the tree is judged against the PR's merge base with main, and the whole file is compared", () => {
      const TIP_OTHER = { ...OTHER_ROW, incident: "reworded on main after this branch was cut" };
      // main's tip moved on with a change to another row; the merge base (where the branch was cut) did not.
      const moved = (mergeBase: State = [caseRow(null), OTHER_ROW]): World => ({
        list: [{ sha: A, parent: L0 }],
        states: { ...base, [A]: [caseRow(null), TIP_OTHER], [MERGE_BASE]: mergeBase, main: [caseRow(null), TIP_OTHER] },
      });

      test("an unrelated cases.json change on main's tip after the merge base reads clean", () => {
        const r = go(moved(), [caseRow("hornjason"), OTHER_ROW]);
        expect(r.err).toBe("");
        expect(r.code).toBe(0);
      });

      test("the merge base is read from GitHub for the head it is run at, and an unreadable one is UNMEASURED", () => {
        const urls: string[] = [];
        const w = moved();
        const spy = (args: string[]): string | null => { urls.push(args.join(" ")); return worldRun(w)(args); };
        expect(run(projectWith([recorded()], [caseRow("hornjason"), OTHER_ROW]), () => live(), spy).code).toBe(0);
        expect(urls.some(u => u.includes(`/compare/main...${HEAD}`))).toBe(true);
        for (const bad of ["", "not a sha", "main"]) {
          const noBase = (args: string[]): string | null => ((args[1] ?? "").includes("/compare/") ? bad : worldRun(w)(args));
          const r = run(projectWith([recorded()], [caseRow("hornjason"), OTHER_ROW]), () => live(), noBase);
          expect(r.code, bad).toBe(UNMEASURED_EXIT);
          expect(r.err).toContain("could not be found (no merge base");
        }
        // a `--head` with no value, or a head that is not a full sha, is UNMEASURED too, never a fall-through to another commit
        for (const argv of [["--head"], ["--head", "main"]]) {
          const err: string[] = [];
          const orig = console.error;
          console.error = (...a: unknown[]) => { err.push(a.join(" ")); };
          try {
            expect(confirmationsMain(argv, projectWith([recorded()], [caseRow("hornjason"), OTHER_ROW]), worldRun(w) as never), argv.join(" ")).toBe(UNMEASURED_EXIT);
          } finally {
            console.error = orig;
          }
          expect(err.join("\n")).toContain("no commit to judge the tree at");
        }
        const down = (args: string[]): string | null => { if ((args[1] ?? "").includes("/compare/")) throw new Error("HTTP 502"); return worldRun(w)(args); };
        expect(run(projectWith([recorded()], [caseRow("hornjason"), OTHER_ROW]), () => live(), down).code).toBe(UNMEASURED_EXIT);
      });

      test("the tree's own change to another row, or to this row's other fields, is still refused against the merge base", () => {
        const r = go(moved(), [caseRow("hornjason"), { ...OTHER_ROW, where: ["lib/b.ts"] }]);
        expect(r.code).toBe(DRIFT_EXIT);
        expect(r.err).toContain("this tree");
        expect(r.err).toContain("changes more than");
      });

      test("a dropped entry, or a changed or added top-level key, counts as a change to the whole file", () => {
        const tree = [caseRow("hornjason"), OTHER_ROW];
        const doc = (extra: Record<string, unknown>, cases: unknown[] = [caseRow(null), OTHER_ROW]): World => ({ ...moved(), states: { ...moved().states, [MERGE_BASE]: { cases, ...extra } } });
        const at = (w: World, rows: unknown[], top: Record<string, unknown>) => run(projectWith([recorded()], rows, top), () => live(), worldRun(w));
        // same top-level key on both sides: clean
        expect(at(doc({ version: 1 }), tree, { version: 1 }).code).toBe(0);
        // a top-level key the merge base does not hold, changed, or dropped
        for (const [label, w, top] of [["added", doc({}), { version: 2 }], ["changed", doc({ version: 1 }), { version: 2 }], ["dropped", doc({ version: 1 }), {}]] as const) {
          const r = at(w, tree, top);
          expect(r.code, label).toBe(DRIFT_EXIT);
          expect(r.err, label).toContain("changes more than");
        }
        // an entry dropped from the list, whether a row or not an object at all
        const dropRow = at(doc({}), [caseRow("hornjason")], {});
        expect(dropRow.code).toBe(DRIFT_EXIT);
        expect(dropRow.err).toContain("changes more than");
        const dropOther = at(doc({}, [caseRow(null), OTHER_ROW, "a note"]), tree, {});
        expect(dropOther.code).toBe(DRIFT_EXIT);
        expect(dropOther.err).toContain("changes more than");
      });

      test("a later re-application on main that also changes a top-level key is refused", () => {
        const l1: State = { cases: [caseRow("hornjason"), OTHER_ROW], version: 2 };
        const w = reapplied([]);
        const world: World = { ...w, states: { ...w.states, [L1]: l1, main: l1 } };
        const r = run(projectWith([recorded()], [caseRow("hornjason"), OTHER_ROW], { version: 2 }), () => live(), worldRun(world));
        expect(r.code).toBe(DRIFT_EXIT);
        expect(r.err).toContain("changes more than");
      });
    });

    test("a history with no commit that wrote the row, or one that cannot be read, is UNMEASURED", () => {
      const rows = [caseRow("hornjason"), OTHER_ROW];
      const none: World = { list: [{ sha: L1, parent: A }], states: { ...base, [L1]: rows, [A]: rows, main: rows } };
      expect(go(none, rows).code).toBe(UNMEASURED_EXIT);
      const merge: World = { list: [{ sha: L1, parent: null }], states: { ...base, [L1]: rows, main: rows } };
      expect(go(merge, rows).code).toBe(UNMEASURED_EXIT);
      const noList = (args: string[]): string | null => ((args[1] ?? "").includes("/commits?") ? (() => { throw new Error("HTTP 502"); })() : worldRun({ list: [], states: { ...base, main: rows } })(args));
      const r = run(projectWith([recorded()], rows), () => live(), noList);
      expect(r.code).toBe(UNMEASURED_EXIT);
      expect(r.err).toContain("UNMEASURED");
    });

    test("a tree whose cases.json cannot be read is UNMEASURED", () => {
      const d = projectWith([recorded()]);
      rmSync(join(d, "evals/incident-cases/cases.json"));
      expect(run(d, () => live(), casesAt("hornjason", null)).code).toBe(UNMEASURED_EXIT);
    });
  });

  describe("#4688 item 2: the record's content is what GitHub reads at its commit", () => {
    test("a record whose incident, where or fixKind is not the row's at that commit is refused", () => {
      for (const [field, change] of [["incident", { incident: "reworded" }], ["where", { where: ["lib/elsewhere.ts"] }], ["fixKind", { fixKind: "revert" }]] as const) {
        const r = run(projectWith([recorded(change as Partial<ConfirmationRecord>)]), () => live(), casesAt("hornjason", null));
        expect(r.code, field).toBe(DRIFT_EXIT);
        expect(r.err).toContain(field);
        expect(r.err).toContain("confirmed");
      }
    });

    test("a record that names no content cannot be compared", () => {
      const bare = { ...recorded(), incident: undefined } as unknown as ConfirmationRecord;
      const r = run(projectWith([bare]), () => live(), casesAt("hornjason", null));
      expect(r.code).toBe(DRIFT_EXIT);
      expect(r.err).toContain("names no incident, where and fixKind");
    });
  });

  test("the committed record for 619b03ba is the one the check reads", () => {
    const calls: string[][] = [];
    const code = confirmationsMain(["--head", HEAD], ROOT, args => { calls.push(args); return gh(live)(args); });
    expect(code).toBe(0);
    expect(calls.length).toBeGreaterThan(0);
    expect(calls[0]?.join(" ")).toContain("repos/hornjason/rungate/commits/619b03ba2db1d781938bcb4523cc235c0a4b08e1");
  });

  test("the workflow runs the check on a pull request that changes evals/incident-cases/", () => {
    const doc = Bun.YAML.parse(readFileSync(join(ROOT, ".github/workflows/incident-gap.yml"), "utf-8")) as any;
    expect(doc.on.pull_request?.paths).toContain("evals/incident-cases/**");
    // #4688: the row's last writer on main is only known once a change has landed, so the check runs on main's own pushes too.
    expect(doc.on.push?.branches).toContain("main");
    expect(doc.on.push?.paths).toContain("evals/incident-cases/**");
    const steps: any[] = Object.values<any>(doc.jobs).flatMap(j => j.steps);
    const job = Object.values<any>(doc.jobs).find(j => (j.steps as any[]).some(s => typeof s.run === "string" && s.run.includes("scripts/incident-confirmations-check.ts")));
    expect(job, "no job runs the confirmations check").toBeDefined();
    // The job must run on a pull request: an `if:` that excludes it, or names only the schedule, would leave the check dark.
    expect([undefined, "github.event_name != 'schedule'"]).toContain(job.if);
    const step = steps.find(s => typeof s.run === "string" && s.run.includes("scripts/incident-confirmations-check.ts"));
    expect(step, "no step runs the confirmations check").toBeDefined();
    expect(String(step.run)).not.toContain("continue-on-error");
    expect(step["continue-on-error"]).toBeUndefined();
  });
});

// ── #4776: a confirmed row is bound to the commit that last wrote it ──────

describe("#4776 (CRC-M1): confirmationProblems binds a confirmed row to its last writer", () => {
  const RECORD_COMMIT = "619b03ba2db1d781938bcb4523cc235c0a4b08e1";
  const LATER_COMMIT = "030368fba2709bf2c4b71153f985ecd31f474478";
  const confirmed = (): IncidentCase => ({ ...row(), confirmedBy: "hornjason" }) as unknown as IncidentCase;
  const rec = (): ConfirmationRecord => ({
    causedBy: 101,
    fixedBy: 140,
    confirmedBy: "hornjason",
    ...confirmedContent(row()),
    commit: RECORD_COMMIT,
    authorLogin: "hornjason",
    committerLogin: "web-flow",
    verified: true,
    reason: "valid",
  }) as ConfirmationRecord;
  const writer = (over: Partial<RowWriter> = {}): RowWriter => ({ causedBy: 101, fixedBy: 140, commit: RECORD_COMMIT, confirmedBy: "hornjason", onlyThisRow: true, ...over });
  const problems = (writers: RowWriter[]): string => confirmationProblems([confirmed()], [rec()], writers, ["hornjason"]).join("\n");

  test("#4796: writers are required, so none read is a refusal of each confirmed row, never a silent skip", () => {
    expect(problems([])).toContain("there is no reading of the commit that last wrote confirmedBy");
    // The omitted argument is a type error, not a skipped check.
    // @ts-expect-error writers is a required parameter
    expect(() => confirmationProblems([confirmed()], [rec()])).toThrow();
  });

  test("the record's own commit as the row's last writer reads clean", () => {
    expect(problems([writer()])).toBe("");
  });

  test("a later writer of the same value whose diff touches only that row reads clean (Jason's widened rule)", () => {
    expect(problems([writer({ commit: LATER_COMMIT })])).toBe("");
    expect(problems([writer({ commit: null })]), "an uncommitted re-application is judged the same way").toBe("");
  });

  test("two records of the same value: the one whose commit is the last writer is the record, even when it is not first", () => {
    const first = { ...rec(), commit: RECORD_COMMIT };
    const second = { ...rec(), commit: LATER_COMMIT };
    const p = confirmationProblems([confirmed()], [first, second], [writer({ commit: LATER_COMMIT, onlyThisRow: false })], ["hornjason"]).join("\n");
    expect(p).toBe("");
  });

  test("a later writer of the same value that touches more than the row is refused", () => {
    const p = problems([writer({ commit: LATER_COMMIT, onlyThisRow: false })]);
    expect(p).toContain("last written by");
    expect(p).toContain("030368fb");
    expect(p).toContain("more than that row");
  });

  test("a later writer of a different value is refused, even when it touched only the row", () => {
    const p = problems([writer({ commit: LATER_COMMIT, confirmedBy: "someone-else" })]);
    expect(p).toContain("last written by");
    expect(p).toContain("someone-else");
  });

  test("a confirmed row with no last writer read is refused, never taken as unwritten", () => {
    expect(problems([])).toContain("no reading of the commit that last wrote");
    expect(problems([writer({ causedBy: 999 })])).toContain("no reading of the commit that last wrote");
  });

  test("the binding is carried through parseIncidentCases: refused, and UNMEASURED when the history could not be read", () => {
    const text = setOf(row({ confirmedBy: "hornjason" }));
    expect(parseIncidentCases(text, [rec()], [writer()], ["hornjason"]).reading).toBe("MEASURED");
    const bad = parseIncidentCases(text, [rec()], [writer({ commit: LATER_COMMIT, onlyThisRow: false })], ["hornjason"]);
    expect(bad.reading).toBe("REFUSED");
    const unread = parseIncidentCases(text, [rec()], { problem: "history unreadable", unmeasured: true }, ["hornjason"]);
    expect(unread.reading).toBe("UNMEASURED");
    if (unread.reading === "UNMEASURED") expect(unread.why).toContain("history unreadable");
    expect(parseIncidentCases(setOf(row()), [], { problem: "history unreadable", unmeasured: true }, ["hornjason"]).reading, "a set with no confirmed row stays UNMEASURED whatever the writers say").toBe("UNMEASURED");
  });

  test("readIncidentCases reads the writers through the reader it is given, and refuses what that reader shows", () => {
    const d = tempDir();
    mkdirSync(join(d, "evals/incident-cases"), { recursive: true });
    writeFileSync(join(d, "evals/incident-cases/cases.json"), setOf(row({ confirmedBy: "hornjason" })));
    writeFileSync(join(d, "evals/incident-cases/confirmations.json"), JSON.stringify({ confirmations: [rec()] }));
    expect(readIncidentCases(d, () => [writer()]).reading).toBe("MEASURED");
    expect(readIncidentCases(d, () => [writer({ commit: LATER_COMMIT, onlyThisRow: false })]).reading).toBe("REFUSED");
    expect(readIncidentCases(d).reading, "a directory that is no git repository cannot show who wrote the row").toBe("UNMEASURED");
  });

  describe("gitRowWriters reads the history of a real repository", () => {
    const gitIn = (d: string, ...args: string[]): string => {
      const r = spawnSync("git", ["-C", d, ...args], { encoding: "utf-8" });
      expect(r.status, `${args.join(" ")}: ${r.stderr}`).toBe(0);
      return r.stdout.trim();
    };
    const other = (extra: unknown = {}) => row({ causedBy: 202, fixedBy: 240, incident: "another", ...(extra as object) });
    const save = (d: string, rows: unknown[], message: string): string => {
      mkdirSync(join(d, "evals/incident-cases"), { recursive: true });
      writeFileSync(join(d, "evals/incident-cases/cases.json"), JSON.stringify({ cases: rows }, null, 2));
      gitIn(d, "add", "-A");
      gitIn(d, "commit", "-q", "-m", message);
      return gitIn(d, "rev-parse", "HEAD");
    };
    const repo = (): string => {
      const d = tempDir();
      gitIn(d, "init", "-q", "-b", "main");
      gitIn(d, "config", "user.email", "t@example.invalid");
      gitIn(d, "config", "user.name", "t");
      return d;
    };
    const rows = (): IncidentCase[] => [{ ...row(), confirmedBy: "hornjason" } as unknown as IncidentCase];
    const mine = (w: RowWriters): RowWriter | undefined => (Array.isArray(w) ? w.find(x => x.causedBy === 101 && x.fixedBy === 140) : undefined);

    test("the last writer is the newest commit that changed the row's confirmedBy; a commit touching another row does not displace it", () => {
      const d = repo();
      save(d, [row(), other()], "add rows");
      const wrote = save(d, [row({ confirmedBy: "hornjason" }), other()], "confirm");
      save(d, [row({ confirmedBy: "hornjason" }), other({ incident: "reworded" })], "touch another row");
      const w = mine(gitRowWriters(d, rows()));
      expect(w?.commit).toBe(wrote);
      expect(w?.confirmedBy).toBe("hornjason");
    });

    test("a later commit that sets the same value changing only that row is onlyThisRow; one that also edits another row is not", () => {
      const d = repo();
      save(d, [row({ confirmedBy: "hornjason" }), other()], "confirm");
      save(d, [row({ confirmedBy: null }), other()], "clear");
      const clean = save(d, [row({ confirmedBy: "hornjason" }), other()], "re-apply");
      let w = mine(gitRowWriters(d, rows()));
      expect(w).toMatchObject({ commit: clean, onlyThisRow: true });
      save(d, [row({ confirmedBy: null }), other()], "clear again");
      const wide = save(d, [row({ confirmedBy: "hornjason" }), other({ incident: "slipped in" })], "re-apply and more");
      w = mine(gitRowWriters(d, rows()));
      expect(w).toMatchObject({ commit: wide, onlyThisRow: false });
    });

    test("an uncommitted edit of the row is the writer, with no commit", () => {
      const d = repo();
      save(d, [row(), other()], "unconfirmed");
      mkdirSync(join(d, "evals/incident-cases"), { recursive: true });
      writeFileSync(join(d, "evals/incident-cases/cases.json"), JSON.stringify({ cases: [row({ confirmedBy: "hornjason" }), other()] }));
      expect(mine(gitRowWriters(d, rows()))).toMatchObject({ commit: null, confirmedBy: "hornjason", onlyThisRow: true });
    });

    test("a directory with no history, or a shallow clone, is a problem marked unmeasured, never an empty list", () => {
      const none = gitRowWriters(tempDir(), rows());
      expect(Array.isArray(none)).toBe(false);
      if (!Array.isArray(none)) expect(none.unmeasured).toBe(true);
      const d = repo();
      save(d, [row({ confirmedBy: "hornjason" })], "confirm");
      save(d, [row({ confirmedBy: "hornjason" }), other()], "later");
      const shallow = tempDir();
      rmSync(shallow, { recursive: true, force: true });
      expect(spawnSync("git", ["clone", "-q", "--depth", "1", `file://${d}`, shallow], { encoding: "utf-8" }).status).toBe(0);
      const cut = gitRowWriters(shallow, rows());
      expect(Array.isArray(cut)).toBe(false);
    });

    test("the committed row's last writer on this branch is a value-identical one-row write, so the live row reads clean", () => {
      const r = readIncidentCases(ROOT);
      expect(r.reading, "evals/incident-cases/cases.json").toBe("MEASURED");
      const recs = readConfirmationRecords(ROOT);
      const writers = gitRowWriters(ROOT, r.reading === "REFUSED" ? [] : r.rows.filter(c => c.confirmedBy !== null));
      expect(Array.isArray(writers) ? "" : writers.problem).toBe("");
      expect(Array.isArray(recs) && Array.isArray(writers) && r.reading !== "REFUSED" ? confirmationProblems(r.rows, recs, writers, ["hornjason"]) : ["not read"]).toEqual([]);
    });
  });
});
