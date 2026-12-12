/**
 * `rungate adoption-issues` — ADR-031 decision 7, #3117.
 *
 * Covers SC-2829 (SCAFFOLD-DECOMPOSITION-SPEC.md): at most three issues a run,
 * none whose title an open issue already has, each naming the release note,
 * the files the adoption would change and the criterion question.
 *
 * `gh` is injected, so the writes are read from the calls it received.
 */
import { describe, expect, test } from "bun:test";
import { spawnSync } from "child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { CLI_COMMANDS } from "../lib/cli-commands";
import { criterionAnswer } from "../lib/board-mirror";
import {
  FILING_CAP,
  CRITERION_QUESTION,
  defuseCriterion,
  titleKey,
  issueBody,
  parseCandidates,
  planFilings,
  run,
  type Candidate,
} from "../lib/adoption-issues";

const ROOT = join(import.meta.dir, "..");
const cand = (n: number, extra: Partial<Candidate> = {}): Candidate => ({
  title: `Adopt zod 4 feature ${n}`,
  releaseNote: `zod 4.${n}: prefault replaces default for object defaults`,
  files: [`lib/f${n}.ts`],
  ...extra,
});

describe("SC-2829: the cap", () => {
  test("five candidates file three, in the reader's order", () => {
    const plan = planFilings([1, 2, 3, 4, 5].map(n => cand(n)), []);
    expect(FILING_CAP).toBe(3);
    expect(plan.file.map(c => c.title)).toEqual([1, 2, 3].map(n => `Adopt zod 4 feature ${n}`));
    expect(plan.deferred.length).toBe(2);
  });
  test("a duplicate skipped does not spend the cap", () => {
    const open = ["Adopt zod 4 feature 1"];
    const plan = planFilings([1, 2, 3, 4].map(n => cand(n)), open);
    expect(plan.file.map(c => c.title)).toEqual([2, 3, 4].map(n => `Adopt zod 4 feature ${n}`));
    expect(plan.duplicates.map(c => c.title)).toEqual(["Adopt zod 4 feature 1"]);
  });
});

describe("SC-2829: no title an open issue already has", () => {
  test("case and spacing do not make a title new", () => {
    const plan = planFilings([cand(1)], ["  adopt ZOD 4   feature 1 "]);
    expect(plan.file).toEqual([]);
    expect(plan.duplicates.length).toBe(1);
  });
  test("two candidates with one title file once", () => {
    const plan = planFilings([cand(1), cand(1, { files: ["lib/other.ts"] })], []);
    expect(plan.file.length).toBe(1);
    expect(plan.duplicates.length).toBe(1);
  });
});

describe("SC-2829: each filed issue names the release note, the files and the criterion question", () => {
  const body = issueBody(cand(7, { files: ["lib/a.ts", "lib/b.ts"] }));
  test("the body carries all three", () => {
    expect(body).toContain("prefault replaces default");
    expect(body).toContain("- `lib/a.ts`");
    expect(body).toContain("- `lib/b.ts`");
    expect(body).toContain(CRITERION_QUESTION);
  });
  test("the question is not itself an answer: the filing gate still asks for a criterion", () => {
    expect(criterionAnswer({ title: "t", body }, ["SC-1", "SC-2829"]).answered).toBe(false);
  });
  test("reader text naming a criterion, or 'serves no criterion', does not answer the question", () => {
    const b = issueBody(cand(8, { title: "Adopt thing, serves no criterion", releaseNote: "Fixes SC-2829 in the parser" }));
    expect(criterionAnswer({ title: "t", body: b }, ["SC-1", "SC-2829"]).answered).toBe(false);
    expect(b).toContain("Fixes SC\u20112829 in the parser");
  });
  test("a filed (defused) title still matches its candidate on the next run; a path naming a criterion does not answer", () => {
    const c = cand(9, { title: "Adopt SC-2829 and TypeScript-5 follow-up", files: ["lib/SC-2829-shim.ts"] });
    expect(titleKey(defuseCriterion(c.title))).toBe(titleKey(c.title));
    expect(planFilings([c], [defuseCriterion(c.title)]).file.length).toBe(0);
    expect(criterionAnswer({ title: "t", body: issueBody(c) }, ["SC-2829"]).answered).toBe(false);
  });
  test("defusing touches criterion-shaped ids only: a real path like Node-18 keeps its hyphen", () => {
    const b = issueBody(cand(10, { files: ["src/Node-18-shim.ts"] }));
    expect(b).toContain("`src/Node-18-shim.ts`");
  });
  test("a candidate with no release note, or no files, is refused, never filed", () => {
    const parsed = parseCandidates(
      JSON.stringify([cand(1), { title: "x", releaseNote: "", files: ["a.ts"] }, { title: "y", releaseNote: "n", files: [] }, { title: "", releaseNote: "n", files: ["a"] }]),
    );
    expect(parsed.candidates.length).toBe(1);
    expect(parsed.rejected.length).toBe(3);
  });
  test("an unreadable candidates file is UNMEASURED, not an empty list", () => {
    expect(parseCandidates("not json").unmeasured).toMatch(/not JSON/);
    expect(parseCandidates('{"x":1}').unmeasured).toMatch(/array/);
    expect(parseCandidates('{"candidates":[]}').unmeasured).toBeUndefined();
  });
});

describe("SC-2829: run", () => {
  const openReading = (titles: string[]) =>
    JSON.stringify({
      data: { repository: { issues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: titles.map((title, i) => ({ number: i + 1, title, body: "", labels: { nodes: [], pageInfo: { hasNextPage: false } }, blockedBy: { nodes: [], pageInfo: { hasNextPage: false } } })) } } },
    });
  const fake = (titles: string[]) => {
    const calls: string[][] = [];
    const exec = (args: readonly string[]) => {
      calls.push([...args]);
      return args[0] === "api" ? openReading(titles) : "https://github.com/o/r/issues/99\n";
    };
    return { calls, exec };
  };
  const creates = (calls: string[][]) => calls.filter(c => c[0] === "issue" && c[1] === "create");

  test("--write files exactly the planned three through gh issue create", async () => {
    const f = fake(["Adopt zod 4 feature 2"]);
    const r = await run({ repo: "o/r", write: true }, [1, 2, 3, 4, 5].map(n => cand(n)), f.exec);
    const made = creates(f.calls);
    expect(made.length).toBe(3);
    expect(made.map(c => c[c.indexOf("--title") + 1])).toEqual(["Adopt zod 4 feature 1", "Adopt zod 4 feature 3", "Adopt zod 4 feature 4"]);
    expect(made[0]).toContain("--repo");
    // What is filed, not only what is titled: the body is the three promised things.
    expect(made.map(c => c[c.indexOf("--body") + 1])).toEqual([1, 3, 4].map(n => issueBody(cand(n))));
    expect(r.exit).toBe(0);
  });
  test("without --write nothing is created", async () => {
    const f = fake([]);
    const r = await run({ repo: "o/r", write: false }, [cand(1)], f.exec);
    expect(creates(f.calls).length).toBe(0);
    expect(r.lines.join("\n")).toMatch(/Dry run/);
  });
  test("a failed create is reported and exits non-zero, and the next is still tried", async () => {
    let n = 0;
    const exec = (args: readonly string[]) => {
      if (args[0] === "api") return openReading([]);
      if (n++ === 0) throw new Error("boom");
      return "ok";
    };
    const r = await run({ repo: "o/r", write: true }, [cand(1), cand(2)], exec);
    expect(r.exit).toBe(1);
    expect(r.lines.join("\n")).toMatch(/FAILED .*boom/);
    expect(n).toBe(2);
  });
  test("an unreadable open-issue list files nothing", async () => {
    const calls: string[][] = [];
    const exec = (args: readonly string[]) => {
      calls.push([...args]);
      throw new Error("gh down");
    };
    const r = await run({ repo: "o/r", write: true }, [cand(1)], exec);
    expect(creates(calls).length).toBe(0);
    expect(r.exit).toBe(1);
    expect(r.lines.join("\n")).toMatch(/UNMEASURED/);
  });
});

describe("SC-2829: the command is registered", () => {
  test("the registry names it and --help runs", () => {
    expect(CLI_COMMANDS["adoption-issues"]?.script).toBe("scripts/adoption-issues.ts");
    const r = spawnSync("bun", ["scripts/adoption-issues.ts", "--help"], { cwd: ROOT, encoding: "utf8" });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("adoption-issues");
  });
  test("a malformed candidate is named on stderr, never silently dropped", () => {
    const dir = mkdtempSync(join(tmpdir(), "adoption-issues-"));
    const file = join(dir, "c.json");
    writeFileSync(file, JSON.stringify([{ title: "x", releaseNote: "", files: [] }]));
    // A stub `gh` first on the child's PATH exits 1 at once, so the script never
    // waits on GitHub (#4446). It logs its arguments: a spawn that reached the
    // real `gh` leaves no log and fails the case.
    const log = join(dir, "gh.log");
    const bin = join(dir, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "gh"), `#!/bin/sh\necho "$@" >> "${log}"\nexit 1\n`);
    chmodSync(join(bin, "gh"), 0o755);
    const r = spawnSync("bun", ["scripts/adoption-issues.ts", "--repo", "o/r", "--candidates", file], { cwd: ROOT, encoding: "utf8", env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
    expect(r.stderr).toMatch(/rejected candidate 1/);
    expect(r.status).toBe(1);
    expect(existsSync(log) ? readFileSync(log, "utf8") : "").toContain("api graphql");
  });
  test("a missing --candidates is a refusal, not a no-op", () => {
    const r = spawnSync("bun", ["scripts/adoption-issues.ts", "--repo", "o/r"], { cwd: ROOT, encoding: "utf8" });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/--candidates/);
  });
});
