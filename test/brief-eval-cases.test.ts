/**
 * A pull request that removes a line from `templates/agent-briefs/<name>.md`
 * runs that brief's eval cases (#2605, the CI half of ADR-024's brief-eval row).
 *
 * `scripts/brief-eval-cases.ts` decides which cases a diff owes, and
 * `.github/workflows/brief-evals.yml` runs them under a cost cap. The decision
 * is plain code so it can be run here; the live model run cannot, and nothing
 * in this file claims it can: the workflow is read as text and parsed, never
 * executed.
 *
 * What would make this check pass while checking nothing: a diff that removed
 * lines but was read as removing none (an empty reading is "no brief changed"),
 * and a brief with no case that was read as covered. Both have their own rows.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { briefsThatLostALine, casesFor, resolveRuns } from "../scripts/brief-eval-cases";

const ROOT = join(import.meta.dir, "..");
const SCRIPT = join(ROOT, "scripts", "brief-eval-cases.ts");
const WORKFLOW = join(ROOT, ".github", "workflows", "brief-evals.yml");

const scratch: string[] = [];
afterAll(() => {
  for (const d of scratch) rmSync(d, { recursive: true, force: true });
});
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "brief-evals-"));
  scratch.push(d);
  return d;
}

/** `git diff --numstat -z` text: NUL-terminated entries. */
const z = (lines: string) => lines.replaceAll("\n", "\0");

describe("briefsThatLostALine reads `git diff --numstat -z`", () => {
  test("a brief with a deleted line is named", () => {
    expect(briefsThatLostALine(z("0\t3\ttemplates/agent-briefs/aditi.md\n"))).toEqual(["aditi"]);
  });

  test("a modified line counts: the old wording is removed", () => {
    expect(briefsThatLostALine(z("1\t1\ttemplates/agent-briefs/marcus.md\n"))).toEqual(["marcus"]);
  });

  test("a brief that only gained lines is not named", () => {
    expect(briefsThatLostALine(z("12\t0\ttemplates/agent-briefs/aditi.md\n"))).toEqual([]);
  });

  test("a file outside the briefs directory is not named", () => {
    expect(briefsThatLostALine(z("0\t9\tlib/other.ts\n0\t1\ttemplates/agent-briefs/sub/aditi.md\n"))).toEqual([]);
  });

  test("the shared file is not a brief and has no cases to owe", () => {
    expect(briefsThatLostALine(z("0\t4\ttemplates/agent-briefs/_shared.md\n"))).toEqual([]);
  });

  test("several briefs come back sorted and once each", () => {
    const numstat = "0\t1\ttemplates/agent-briefs/rook.md\n0\t2\ttemplates/agent-briefs/aditi.md\n";
    expect(briefsThatLostALine(z(numstat))).toEqual(["aditi", "rook"]);
  });

  test("a path git would quote (a space, a non-ASCII letter) is still read", () => {
    expect(briefsThatLostALine(z("0\t1\ttemplates/agent-briefs/caf\u00e9 x.md\n"))).toEqual(["caf\u00e9 x"]);
  });

  test("a wholly deleted brief file counts: every line was removed", () => {
    expect(briefsThatLostALine(z("0\t40\ttemplates/agent-briefs/rook.md\n"))).toEqual(["rook"]);
  });

  test("a binary entry is refused, not read as no removal", () => {
    expect(() => briefsThatLostALine(z("-\t-\ttemplates/agent-briefs/aditi.md\n"))).toThrow(/binary|numstat/i);
  });

  test("a line that is not numstat is refused, not skipped", () => {
    expect(() => briefsThatLostALine(z("garbage\n"))).toThrow(/numstat/i);
  });
});

describe("casesFor and resolveRuns", () => {
  function evalsWith(...cases: string[]): string {
    const dir = tmp();
    for (const c of cases) {
      mkdirSync(join(dir, c), { recursive: true });
      writeFileSync(join(dir, c, "case.yaml"), "name: x\n");
    }
    return dir;
  }

  test("a case is a directory named <brief>-* that holds a case.yaml", () => {
    const dir = evalsWith("marcus-surgical", "marcus-tdd-order", "aditi-visual-review");
    mkdirSync(join(dir, "marcus-empty"));
    expect(casesFor("marcus", dir)).toEqual(["marcus-surgical", "marcus-tdd-order"]);
  });

  test("a brief whose name is a prefix of another's does not claim its cases", () => {
    const dir = evalsWith("quinn-qa-only");
    expect(casesFor("qui", dir)).toEqual([]);
  });

  test("a brief with a case yields a run; one without is uncovered, by name", () => {
    const dir = evalsWith("aditi-visual-review");
    const r = resolveRuns(["aditi", "rook"], dir);
    expect(r.runs).toEqual([{ brief: "aditi", glob: "aditi-*", cases: ["aditi-visual-review"] }]);
    expect(r.uncovered).toEqual(["rook"]);
  });

  test("this repository: aditi and discovery each have a case", () => {
    const evals = join(ROOT, "evals");
    expect(casesFor("aditi", evals).length).toBeGreaterThanOrEqual(1);
    expect(casesFor("discovery", evals).length).toBeGreaterThanOrEqual(1);
  });
});

describe("the command, on a real git history", () => {
  function repo(): string {
    const dir = tmp();
    const git = (...a: string[]) => {
      const r = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...a], { cwd: dir, stdout: "pipe", stderr: "pipe" });
      if (r.exitCode !== 0) throw new Error(`git ${a.join(" ")}: ${new TextDecoder().decode(r.stderr)}`);
    };
    git("init", "-q", "-b", "main");
    mkdirSync(join(dir, "templates", "agent-briefs"), { recursive: true });
    mkdirSync(join(dir, "evals", "aditi-visual-review"), { recursive: true });
    writeFileSync(join(dir, "evals", "aditi-visual-review", "case.yaml"), "name: aditi-visual-review\n");
    writeFileSync(join(dir, "templates", "agent-briefs", "aditi.md"), "one\ntwo\nthree\n");
    writeFileSync(join(dir, "templates", "agent-briefs", "rook.md"), "one\ntwo\n");
    git("add", "-A");
    git("commit", "-q", "-m", "base");
    git("branch", "base");
    git("checkout", "-q", "-b", "change");
    return dir;
  }
  const commit = (dir: string) => {
    for (const a of [["add", "-A"], ["commit", "-q", "-m", "change"]]) {
      Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...a], { cwd: dir });
    }
  };
  const run = (dir: string, ...args: string[]) => {
    const r = Bun.spawnSync(["bun", SCRIPT, "--project", dir, ...args], { stdout: "pipe", stderr: "pipe" });
    return { code: r.exitCode, out: new TextDecoder().decode(r.stdout), err: new TextDecoder().decode(r.stderr) };
  };

  test("a removed line in a covered brief prints that brief's case glob", () => {
    const dir = repo();
    writeFileSync(join(dir, "templates", "agent-briefs", "aditi.md"), "one\nthree\n");
    commit(dir);
    const r = run(dir, "--base", "base");
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(r.out).toBe("aditi-*\n");
  });

  test("a removed line in a brief with no case refuses, naming the brief", () => {
    const dir = repo();
    writeFileSync(join(dir, "templates", "agent-briefs", "rook.md"), "one\n");
    commit(dir);
    const r = run(dir, "--base", "base");
    expect(r.code).toBe(1);
    expect(r.err).toContain("rook");
    expect(r.out).toBe("");
  });

  test("a removal that landed on the base after the branch point is not this change's", () => {
    const dir = repo();
    Bun.spawnSync(["git", "checkout", "-q", "base"], { cwd: dir });
    // main ADDS a line the branch never had: a two-dot diff would read that as a removal by the branch.
    writeFileSync(join(dir, "templates", "agent-briefs", "rook.md"), "one\ntwo\nthree\n");
    for (const a of [["add", "-A"], ["commit", "-q", "-m", "main moves"]]) {
      Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...a], { cwd: dir });
    }
    Bun.spawnSync(["git", "checkout", "-q", "change"], { cwd: dir });
    expect(run(dir, "--base", "base")).toEqual({ code: 0, out: "", err: "" });
  });

  test("a change that only adds lines prints nothing and exits 0", () => {
    const dir = repo();
    writeFileSync(join(dir, "templates", "agent-briefs", "aditi.md"), "one\ntwo\nthree\nfour\n");
    commit(dir);
    const r = run(dir, "--base", "base");
    expect(r).toEqual({ code: 0, out: "", err: "" });
  });

  test("a base that does not resolve refuses; it is not 'no brief changed'", () => {
    const dir = repo();
    const r = run(dir, "--base", "no-such-ref");
    expect(r.code).not.toBe(0);
    expect(r.err).toMatch(/no-such-ref|git diff/);
    expect(r.out).toBe("");
  });

  test("no --base refuses", () => {
    const r = run(repo());
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("--base");
  });
});

describe("the refusal is what the cases observe", () => {
  const src = readFileSync(SCRIPT, "utf-8");

  test("REFUSE_EXIT is written once, and the script has no relative imports", () => {
    expect(src.match(/REFUSE_EXIT = 1;/g)?.length).toBe(1);
    expect(src).not.toMatch(/from "\.\.?\//);
    expect(src).not.toMatch(/process\.exit\(1\)/);
  });

  test("with the refusal's exit code set to 0, the no-case row exits 0: the exit code is the observation", () => {
    const dir = tmp();
    const mutant = join(dir, "mutant.ts");
    writeFileSync(mutant, src.replace("REFUSE_EXIT = 1;", "REFUSE_EXIT = 0;"));
    const proj = tmp();
    const git = (...a: string[]) =>
      Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...a], { cwd: proj });
    git("init", "-q", "-b", "main");
    mkdirSync(join(proj, "templates", "agent-briefs"), { recursive: true });
    writeFileSync(join(proj, "templates", "agent-briefs", "rook.md"), "one\ntwo\n");
    git("add", "-A");
    git("commit", "-q", "-m", "base");
    git("branch", "base");
    git("checkout", "-q", "-b", "change");
    writeFileSync(join(proj, "templates", "agent-briefs", "rook.md"), "one\n");
    git("add", "-A");
    git("commit", "-q", "-m", "change");
    const run = (script: string) => Bun.spawnSync(["bun", script, "--project", proj, "--base", "base"], { stdout: "pipe", stderr: "pipe" });
    const real = run(SCRIPT);
    const mut = run(mutant);
    expect(real.exitCode).toBe(1);
    expect(new TextDecoder().decode(mut.stderr)).toContain("rook");
    expect(mut.exitCode).toBe(0);
  });
});

describe(".github/workflows/brief-evals.yml", () => {
  const text = existsSync(WORKFLOW) ? readFileSync(WORKFLOW, "utf-8") : "";
  const wf = text ? (Bun.YAML.parse(text) as any) : null;
  const steps: any[] = wf ? Object.values<any>(wf.jobs).flatMap(j => j.steps ?? []) : [];

  test("it exists and parses", () => {
    expect(wf, "the workflow file is missing or empty").not.toBeNull();
    expect(Object.keys(wf.jobs).length).toBeGreaterThan(0);
  });

  test("it runs on pull requests that touch the briefs, and only those", () => {
    const paths: string[] = wf.on.pull_request.paths;
    expect(paths).toEqual(["templates/agent-briefs/**"]);
  });

  test("every eval run carries the cost cap", () => {
    const evalRuns = steps.map(s => String(s.run ?? "")).filter(r => r.includes("plugin eval"));
    expect(evalRuns.length, "no step runs `claude plugin eval`").toBeGreaterThan(0);
    for (const r of evalRuns) expect(r).toMatch(/--max-cost-usd 5(\s|$)/);
  });

  test("the cases come from the script, so a brief with no case fails the job", () => {
    const selecting = steps.map(s => String(s.run ?? "")).filter(r => r.includes("scripts/brief-eval-cases.ts"));
    expect(selecting.length).toBeGreaterThan(0);
    for (const r of selecting) expect(r).toContain("--base");
  });

  test("the loop fails the job when an eval fails, and does not hand the CLI the glob list", () => {
    const run = steps.map(s => String(s.run ?? "")).find(r => r.includes("plugin eval")) ?? "";
    expect(run).toContain("--case");
    expect(run).toContain("|| status=1");
    expect(run).toContain('exit "${status}"');
    expect(run, "claude would inherit the glob file as stdin and could swallow the rest").toMatch(/--max-cost-usd 5[^\n]*< \/dev\/null/);
  });

  test("a fork's pull request is skipped, and the job says so in its condition", () => {
    const job = Object.values<any>(wf.jobs)[0];
    expect(String(job.if)).toContain("github.event.pull_request.head.repo.full_name == github.repository");
  });

  test("every `uses:` is pinned to a commit SHA", () => {
    const uses = steps.map(s => s.uses).filter(Boolean) as string[];
    expect(uses.length).toBeGreaterThan(0);
    for (const u of uses) expect(u, `${u} is not pinned to a SHA`).toMatch(/@[0-9a-f]{40}$/);
  });

  test("no expression from the pull request is interpolated into a script", () => {
    for (const s of steps) {
      const run = String(s.run ?? "");
      expect(run, "a `${{ }}` expression inside run: is #696's shape; pass it through env:").not.toContain("${{");
    }
  });

  test("it mints the Vertex credential the AI review uses, and writes nothing", () => {
    expect(wf.permissions).toEqual({ contents: "read", "id-token": "write" });
    expect(text).toContain("google-github-actions/auth@");
    expect(text).toContain("workload_identity_provider: projects/939083080179/");
  });
});
