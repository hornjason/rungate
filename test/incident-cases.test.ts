/**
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
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  INCIDENT_CASES_PATH,
  incidentCandidates,
  parseIncidentCases,
  readIncidentCases,
  revertOf,
  type CandidateInput,
  type IncidentCase,
  type LabelPopulation,
} from "../lib/incident-cases";
import {
  LABELS,
  LIVE_SOURCES,
  REFUSAL_EXIT,
  main,
  readClosedLabel,
  type CandidateSources,
} from "../scripts/incident-candidates";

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
    const r = parseIncidentCases("{ cases: [");
    expect(r.reading).toBe("REFUSED");
  });

  test("{} is refused: no `cases` array is a different fact from an empty one", () => {
    const r = parseIncidentCases("{}");
    expect(r.reading).toBe("REFUSED");
    if (r.reading === "REFUSED") expect(r.problems.join("\n")).toContain("cases");
  });

  const fields = ["causedBy", "incident", "where", "fixedBy", "fixKind", "confirmedBy"] as const;
  for (const field of fields) {
    test(`a row with no ${field} refuses the whole set, naming the row and the field`, () => {
      const broken = row();
      delete broken[field];
      const r = parseIncidentCases(setOf(row({ confirmedBy: "a person" }), broken));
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
      expect(parseIncidentCases(setOf(row(over))).reading).toBe("REFUSED");
    });
  }
});

describe("#1658: a set with no confirmed row is UNMEASURED, never an empty pass", () => {
  test("an empty set is UNMEASURED", () => {
    const r = parseIncidentCases(setOf());
    expect(r.reading).toBe("UNMEASURED");
    if (r.reading !== "REFUSED") {
      expect(r.rows.length).toBe(0);
      expect(r.confirmed.length).toBe(0);
    }
  });

  test("rows nobody has confirmed are UNMEASURED, and still counted", () => {
    const r = parseIncidentCases(setOf(row(), row({ fixedBy: 141 })));
    expect(r.reading).toBe("UNMEASURED");
    if (r.reading !== "REFUSED") {
      expect(r.rows.length).toBe(2);
      expect(r.confirmed.length).toBe(0);
    }
  });

  test("one confirmed row makes the set MEASURED, and only that row is scorable", () => {
    const r = parseIncidentCases(setOf(row({ confirmedBy: "a person" }), row({ fixedBy: 141 })));
    expect(r.reading).toBe("MEASURED");
    if (r.reading !== "REFUSED") {
      expect(r.rows.length).toBe(2);
      expect(r.confirmed.map(c => c.fixedBy)).toEqual([140]);
    }
  });

  test("the committed set is readable", () => {
    // Not asserted UNMEASURED: the day a person confirms a row it is
    // MEASURED, and that day must not be a red suite. A malformed row
    // added by hand is.
    const r = readIncidentCases(ROOT);
    expect(r.reading === "REFUSED" ? r.problems : [], "evals/incident-cases/cases.json").toEqual([]);
  });
});

describe("#3230: two rows for one incident refuse the set, so no case is scored twice", () => {
  // The scorer maps over every confirmed row and compares case lists with
  // their multiplicity, so a row entered twice weights its case double.
  // One incident is one causing pull request undone by one fixing one.
  const problems = (text: string): string => {
    const r = parseIncidentCases(text);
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
    const r = parseIncidentCases(setOf(row(), row({ fixedBy: 141, where: ["lib/tree.ts"] })));
    expect(r.reading).toBe("UNMEASURED");
    if (r.reading !== "REFUSED") expect(r.rows.length).toBe(2);
  });

  test("one fix for two causes is two incidents", () => {
    // A fix that refuses on fixedBy alone fails this.
    const r = parseIncidentCases(setOf(row(), row({ causedBy: 102 })));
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
  commits: Array.from({ length: 10 }, (_, i) => ({ sha: `${i}`.repeat(40), subject: `change ${i} (#${i + 1})` })),
  labels: [pop("bug", []), pop("from-consumer", [])],
  set: [],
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
      { source: "#7", title: "issue 7", fixKind: "fix-forward", fixedBy: [1007], causedBy: null, inSet: false },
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
      }),
    );
    if (r.reading === "UNMEASURED") throw new Error(r.why);
    expect(r.searched.join("\n")).toContain('3 commits on origin/main: 1 git revert, subject Revert "<title>"');
    expect(r.candidates).toEqual([
      { source: "abc1234", title: 'Revert "Sweep the tree (#12)" (#15)', fixKind: "revert", fixedBy: [15], causedBy: 12, inSet: false },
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
    expect(r.candidates.map(c => [c.source, c.causedBy])).toEqual([["cde3456", null]]);
  });
});

// ── The script ───────────────────────────────────────────────────────────

const fakeSources = (over: Partial<CandidateSources> = {}): CandidateSources => ({
  closedIssues: async (_repo, label) => pop(label, label === "bug" ? [issue(7)] : []),
  history: async () => [1, 2, 3].map(n => ({ sha: `${n}`.repeat(40), subject: `change ${n}` })),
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
