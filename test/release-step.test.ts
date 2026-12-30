/**
 * scripts/release-step.ts: RELEASING.md steps 4b, 5 and 6 as one tested command (#5012).
 *
 * The blocks used to live in the guide, where a worker re-typed them with the
 * version and the issue filled in (the cut of #4992), and a refusal
 * held only while the copy kept it. Here the command runs against a real git
 * worktree with a local bare origin; `gh` is a stub on PATH that reads JSON
 * fixtures, and `git` is a logging wrapper around the real one, so a case can
 * say "no git or gh call happened". The three `bun scripts/*.ts` the steps call
 * are stubs in the fixture worktree that log their arguments.
 *
 * Serves no criterion: it keeps the release guide followable and its stops
 * from depending on transcription.
 */

import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

setDefaultTimeout(30_000);

const ROOT = join(import.meta.dir, "..");
const SCRIPT = join(ROOT, "scripts/release-step.ts");
const SRC = readFileSync(SCRIPT, "utf-8");
const GUIDE = readFileSync(join(ROOT, "docs/guides/RELEASING.md"), "utf-8");
const REAL_GIT = Bun.which("git") as string;
const REAL_BUN = process.execPath;

const scratch: string[] = [];
afterAll(() => {
  for (const d of scratch) rmSync(d, { recursive: true, force: true });
});

function write(path: string, text: string, exec = false): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text);
  if (exec) chmodSync(path, 0o755);
}

function git(cwd: string, ...args: string[]): string {
  const r = Bun.spawnSync([REAL_GIT, ...args], { cwd, env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" } });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
  return r.stdout.toString().trim();
}

const STUB = (name: string, exitVar: string, body = "") =>
  `import { appendFileSync } from "fs";\n` +
  `appendFileSync(process.env.LOG!, "${name} " + process.argv.slice(2).join(" ") + "\\n");\n` +
  body +
  `process.exit(Number(process.env.${exitVar} ?? 0));\n`;

interface Fix {
  root: string;
  wt: string;
  log: string;
  fix: string;
  bin: string;
  head: () => string;
  marker: () => string;
  setMarker: (text: string) => void;
  lines: () => string[];
}

/** A worktree on `w/1-x` with a bare origin, stubs for gh and the three scripts, and an empty log. */
function fixture(): Fix {
  const root = mkdtempSync(join(tmpdir(), "release-step-"));
  scratch.push(root);
  const origin = join(root, "origin.git");
  const wt = join(root, "wt");
  const fix = join(root, "fix");
  const bin = join(root, "bin");
  const log = join(root, "calls.log");
  mkdirSync(fix);
  writeFileSync(log, "");
  git(root, "init", "-q", "--bare", "-b", "main", origin);
  mkdirSync(wt);
  git(wt, "init", "-q", "-b", "main");
  git(wt, "-C", wt, "config", "user.email", "t@example.com");
  git(wt, "-C", wt, "config", "user.name", "t");
  write(join(wt, ".github/workflows/release-rehearsal.yml"), "name: Release rehearsal\n");
  write(join(wt, "scripts/release-wait.ts"), STUB("wait", "WAIT_EXIT", `if (process.env.WAIT_STDOUT) console.log(process.env.WAIT_STDOUT);\nif (process.env.WAIT_STDERR) console.error(process.env.WAIT_STDERR);\n`));
  write(join(wt, "scripts/release-rehearsal-read.ts"), STUB("read", "READ_EXIT"));
  write(join(wt, "scripts/release-guard.ts"), STUB("guard", "GUARD_EXIT"));
  write(join(wt, "scripts/verify-merge-ref.ts"), STUB("pin", "PIN_EXIT", `if (process.argv.includes("--by-hand")) console.log(process.env.PIN_SHA ?? "");\n`));
  git(wt, "add", "-A");
  git(wt, "commit", "-q", "-m", "base");
  git(wt, "remote", "add", "origin", origin);
  git(wt, "push", "-q", "-u", "origin", "main");
  git(wt, "switch", "-q", "-c", "w/1-x");
  mkdirSync(bin);
  write(
    join(bin, "git"),
    `#!/bin/bash\necho "git $*" >> "$LOG"\nGIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null exec ${REAL_GIT} "$@"\n`,
    true,
  );
  // `bun install` is logged and answered here; every other bun call is the real one
  write(join(bin, "bun"), `#!/bin/bash\nif [ "$1" = install ]; then echo "bun $* (in $PWD)" >> "$LOG"; exit \${INSTALL_EXIT:-0}; fi\nexec ${REAL_BUN} "$@"\n`, true);
  write(
    join(bin, "gh"),
    `#!/bin/bash
echo "gh $*" >> "$LOG"
case "$1 $2" in
  "workflow run") touch "$FIX/dispatched"; exit 0;;
  "pr view") [ -f "$FIX/pr.json" ] && cat "$FIX/pr.json" || exit 1; exit 0;;
  "pr merge") exit \${MERGE_EXIT:-0};;
  "api user") echo "worker-bot"; exit 0;;
  "api graphql")
    case "$*" in
      *resolveReviewThread*) exit 0;;
      *) [ -f "$FIX/threads.json" ] && cat "$FIX/threads.json" || exit 1; exit 0;;
    esac;;
  "issue comment") exit \${COMMENT_EXIT:-0};;
  "issue view") [ -f "$FIX/issue.json" ] && cat "$FIX/issue.json" || exit 1; exit 0;;
  "pr create")
    prev=""; for a in "$@"; do [ "$prev" = "--body-file" ] && cp "$a" "$FIX/pr-body.md"; prev="$a"; done
    exit \${PR_EXIT:-0};;
  "run list")
    if [ -n "$LIST_BEFORE_EXIT" ] && [ ! -f "$FIX/dispatched" ]; then exit "$LIST_BEFORE_EXIT"; fi
    case "$*" in
      *release-rehearsal.yml*) f="$FIX/runs-before.json"; [ -f "$FIX/dispatched" ] && f="$FIX/runs-after.json";;
      *release.yml*) f="$FIX/release-runs.json";;
    esac
    [ -f "$f" ] && sed "s/__HEAD__/$(${REAL_GIT} rev-parse HEAD)/g" "$f" || echo "[]";;
esac
`,
    true,
  );
  const markerPath = () => join(wt, git(wt, "rev-parse", "--git-path", "release-rehearsal-accepted"));
  return {
    root,
    wt,
    log,
    fix,
    bin,
    head: () => git(wt, "rev-parse", "HEAD"),
    marker: markerPath,
    setMarker: (text) => write(join(wt, ".git", "release-rehearsal-accepted"), text),
    lines: () => readFileSync(log, "utf-8").split("\n").filter(Boolean),
  };
}

function run(f: Fix, args: string[], env: Record<string, string | undefined> = {}, script = SCRIPT, cwd = f.root) {
  const base: Record<string, string | undefined> = {
    ...process.env,
    PATH: `${f.bin}:${process.env.PATH}`,
    LOG: f.log,
    FIX: f.fix,
    BRANCH: "w/1-x",
    WT: f.wt,
    RELEASE_STEP_POLL_MS: "0",
  };
  for (const k of ["WAIT_EXIT", "WAIT_STDOUT", "WAIT_STDERR", "READ_EXIT", "GUARD_EXIT", "COMMENT_EXIT", "PIN_EXIT", "PIN_SHA", "MERGE_EXIT"]) delete base[k];
  const r = Bun.spawnSync([REAL_BUN, script, ...args], { cwd, env: { ...base, ...env } as Record<string, string> });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}

const tags = (f: Fix) => git(f.wt, "tag", "--list");

describe("argument and environment refusals come before any git or gh call", () => {
  const cases: [string, string[], Record<string, string | undefined>][] = [
    ["no step", [], {}],
    ["an unknown step", ["7", "--version", "7.7.7"], {}],
    ["step 4b with no --version", ["4b"], {}],
    ["a malformed --version", ["4b", "--version", "v7.7.7"], {}],
    ["step 5 with no --issue", ["5", "--version", "7.7.7"], {}],
    ["step 6 with a non-numeric --issue", ["6", "--version", "7.7.7", "--issue", "x"], {}],
    ["step 4b with BRANCH unset", ["4b", "--version", "7.7.7"], { BRANCH: "" }],
    ["step 5 with WT unset", ["5", "--version", "7.7.7", "--issue", "9"], { WT: "" }],
    ["step 6 with WT a relative path", ["6", "--version", "7.7.7", "--issue", "9"], { WT: "wt" }],
    ["step 6 with WT a path that is not there", ["6", "--version", "7.7.7", "--issue", "9"], { WT: "/nope/not-here" }],
  ];
  for (const [name, args, env] of cases) {
    test(`${name}: UNMEASURED, exit 1, nothing called`, () => {
      const f = fixture();
      const r = run(f, args, env);
      expect(r.err).toContain("UNMEASURED:");
      expect(r.code).toBe(1);
      expect(f.lines()).toEqual([]);
      expect(tags(f)).toBe("");
    });
  }
});

describe("an unset BRANCH or WT is refused once, naming every unset one and the line that sets them (#5374)", () => {
  const args = ["4b", "--version", "7.7.7-rc.0"];
  const LINE = "BRANCH=<name>; WT=<absolute worktree path>; export BRANCH WT";

  test("both unset: one refusal names both and gives the line, nothing called", () => {
    const f = fixture();
    const r = run(f, args, { BRANCH: "", WT: "" });
    expect(r.code).toBe(1);
    expect(r.err).toContain("UNMEASURED:");
    expect(r.err).toContain("BRANCH is unset and WT is unset");
    expect(r.err).toContain(LINE);
    expect(r.err).toContain("fresh shell");
    expect(f.lines()).toEqual([]);
  });

  test("only WT unset: the refusal names WT and not BRANCH as unset", () => {
    const f = fixture();
    const r = run(f, args, { WT: "" });
    expect(r.code).toBe(1);
    expect(r.err).toContain("WT is unset");
    expect(r.err).not.toContain("BRANCH is unset");
    expect(r.err).toContain("WT=<absolute worktree path>; export WT");
    expect(r.err).not.toContain("BRANCH=");
    expect(f.lines()).toEqual([]);
  });

  test("inside a linked worktree: nothing is read from the current directory", () => {
    const f = fixture();
    const lw = join(f.root, "my lane");
    git(f.wt, "worktree", "add", "-q", "-b", "w/2-y", lw);
    const r = run(f, args, { BRANCH: "", WT: "" }, SCRIPT, lw);
    expect(r.code).toBe(1);
    expect(r.err).toContain(LINE);
    expect(r.err).not.toContain("w/2-y");
    expect(r.err).not.toContain("my lane");
  });

  test("a final suggests rg/release-<XYZ>, never the lane's w/ branch", () => {
    const f = fixture();
    const r = run(f, ["4b", "--version", "7.7.7"], { BRANCH: "", WT: "" });
    expect(r.code).toBe(1);
    expect(r.err).toContain("BRANCH=rg/release-777; WT=<absolute worktree path>; export BRANCH WT");
  });

  test("the line sets only what is unset: a set WT is never restated", () => {
    const f = fixture();
    const r = run(f, args, { BRANCH: "" });
    expect(r.code).toBe(1);
    expect(r.err).toContain("BRANCH=<name>; export BRANCH");
    expect(r.err).not.toContain("WT=");
  });

  test("a set but wrong WT is still refused as it was", () => {
    const f = fixture();
    const r = run(f, args, { WT: "wt" });
    expect(r.code).toBe(1);
    expect(r.err).toContain("WT is not an absolute path to a directory: wt");
  });
});

describe("step 5: tag the accepted SHA, only when HEAD is it", () => {
  const args = ["5", "--version", "7.7.7-rc.0", "--issue", "4992"];

  function accepted(f: Fix, sha = f.head()) {
    f.setMarker(`${sha}\n`);
    return sha;
  }

  test("HEAD is not the accepted SHA: refused, no guard, no tag, no comment", () => {
    const f = fixture();
    const other = f.head(); // the accepted SHA; HEAD then moves off it
    write(join(f.wt, "later.txt"), "x\n");
    git(f.wt, "add", "-A");
    git(f.wt, "commit", "-q", "-m", "later");
    accepted(f, other);
    const r = run(f, args);
    expect(r.err).toContain("HEAD is not the SHA step 4b accepted");
    expect(r.code).toBe(1);
    expect(tags(f)).toBe("");
    expect(f.lines().filter((l) => /^(guard|gh issue)|git (tag|push origin v)/.test(l))).toEqual([]);
  });

  test("the HEAD check is what refuses it: a mutant copy without it tags the wrong commit", () => {
    const f = fixture();
    const other = f.head();
    write(join(f.wt, "later.txt"), "x\n");
    git(f.wt, "add", "-A");
    git(f.wt, "commit", "-q", "-m", "later");
    accepted(f, other);
    const line = /^ {2}if \(must\("git", \["rev-parse", "HEAD"\], wt\) !== sha\) throw new Refused\([^\n]*\);\n/m;
    expect(SRC).toMatch(line);
    const dir = join(f.root, "mutant");
    write(join(dir, "release-step.ts"), SRC.replace(line, ""));
    const mutant = run(f, args, {}, join(dir, "release-step.ts"));
    expect(mutant.code).toBe(0); // dropped check: it tags the stale SHA
    expect(tags(f)).toBe("v7.7.7-rc.0");
    expect(git(f.wt, "rev-parse", "v7.7.7-rc.0^{commit}")).toBe(other);
  });

  test("no marker, or a malformed one: refused, no tag", () => {
    const f = fixture();
    expect(run(f, args).err).toContain("step 4b accepted no commit");
    f.setMarker("not-a-sha\n");
    const r = run(f, args);
    expect(r.err).toContain("step 4b accepted no commit");
    expect(r.code).toBe(1);
    expect(tags(f)).toBe("");
  });

  test("uncommitted edits: refused, no tag", () => {
    const f = fixture();
    accepted(f);
    write(join(f.wt, "scripts/release-wait.ts"), "// edited\n");
    const r = run(f, args);
    expect(r.err).toContain("uncommitted edits");
    expect(r.code).toBe(1);
    expect(tags(f)).toBe("");
  });

  test("a refusing preflight spends no tag", () => {
    const f = fixture();
    accepted(f);
    const r = run(f, args, { GUARD_EXIT: "1" });
    expect(r.code).toBe(1);
    expect(tags(f)).toBe("");
    expect(f.lines().some((l) => l.startsWith("guard --phase preflight --tag v7.7.7-rc.0"))).toBe(true);
  });

  test("the accepted SHA: fetch, then the guard, then the tag at that SHA, pushed, marker consumed, one comment with the run", () => {
    const f = fixture();
    const sha = accepted(f);
    write(join(f.fix, "release-runs.json"), JSON.stringify([{ url: "https://x/other", headSha: "0".repeat(40) }, { url: "https://x/run/7", headSha: "__HEAD__" }]));
    const r = run(f, args);
    expect(r.code).toBe(0);
    expect(git(f.wt, "rev-parse", "v7.7.7-rc.0^{commit}")).toBe(sha);
    expect(git(f.root, "--git-dir", join(f.root, "origin.git"), "tag", "--list")).toBe("v7.7.7-rc.0");
    expect(existsSync(f.marker())).toBe(false);
    const calls = f.lines();
    const at = (re: RegExp) => calls.findIndex((l) => re.test(l));
    expect(at(/^git fetch -q origin main --tags$/)).toBeGreaterThan(-1);
    expect(at(/^guard --phase preflight --tag v7\.7\.7-rc\.0$/)).toBeGreaterThan(at(/^git fetch -q origin main --tags$/));
    expect(at(/^git tag -a v7\.7\.7-rc\.0 /)).toBeGreaterThan(at(/^guard /));
    expect(at(/^git push origin v7\.7\.7-rc\.0$/)).toBeGreaterThan(at(/^git tag -a /));
    expect(calls).toContain(`gh issue comment 4992 -R hornjason/rungate --body Tagged v7.7.7-rc.0 at ${sha}; release run https://x/run/7`);
  });

  test("a comment that fails after the tag is pushed prints WARN and does not fail the step", () => {
    const f = fixture();
    accepted(f);
    const r = run(f, args, { COMMENT_EXIT: "1" });
    expect(r.code).toBe(0);
    expect(r.out).toContain("WARN: the tag is pushed but the comment was not posted");
    expect(tags(f)).toBe("v7.7.7-rc.0");
    // the run was never visible: the line says so
    expect(f.lines().some((l) => l.includes("release run not yet visible: step 6 looks again"))).toBe(true);
  });
});

describe("step 4b: dispatch the rehearsal, read only the run it dispatched", () => {
  const args = ["4b", "--version", "7.7.7-rc.0", "--issue", "4992"];

  test("a run on this head that already existed before the dispatch is ignored (#4313): UNMEASURED, the reader never runs", () => {
    const f = fixture();
    write(join(f.fix, "runs-before.json"), JSON.stringify([{ databaseId: 100, headSha: "__HEAD__" }]));
    write(join(f.fix, "runs-after.json"), JSON.stringify([{ databaseId: 100, headSha: "__HEAD__" }]));
    const r = run(f, args);
    expect(r.err).toContain("no rehearsal run for");
    expect(r.err).toContain("no tag");
    expect(r.code).toBe(1);
    expect(f.lines().some((l) => /^(wait|read) /.test(l))).toBe(false);
  });

  test("a newer run on another commit is ignored too", () => {
    const f = fixture();
    write(join(f.fix, "runs-before.json"), JSON.stringify([{ databaseId: 100, headSha: "__HEAD__" }]));
    write(join(f.fix, "runs-after.json"), JSON.stringify([{ databaseId: 101, headSha: "f".repeat(40) }, { databaseId: 100, headSha: "__HEAD__" }]));
    expect(run(f, args).code).toBe(1);
    expect(f.lines().some((l) => /^read /.test(l))).toBe(false);
  });

  test("the newer run on this head is waited on and handed to the reader with this head's sha", () => {
    const f = fixture();
    write(join(f.fix, "runs-before.json"), JSON.stringify([{ databaseId: 100, headSha: "__HEAD__" }]));
    write(join(f.fix, "runs-after.json"), JSON.stringify([{ databaseId: 101, headSha: "__HEAD__" }, { databaseId: 100, headSha: "__HEAD__" }]));
    const r = run(f, args);
    expect(r.code).toBe(0);
    const calls = f.lines();
    const at = (re: RegExp) => calls.findIndex((l) => re.test(l));
    expect(at(/^gh workflow run release-rehearsal\.yml --ref w\/1-x$/)).toBeGreaterThan(-1);
    expect(at(/^wait --run 101 --wait-only$/)).toBeGreaterThan(at(/^gh workflow run/));
    expect(at(new RegExp(`^read --run 101 --sha ${f.head()}$`))).toBeGreaterThan(at(/^wait /));
    expect(git(f.wt, "ls-remote", "origin", "refs/heads/w/1-x")).toContain(f.head());
  });

  test("a red wait is the reader's to judge, and a refusing reader fails the step", () => {
    const f = fixture();
    write(join(f.fix, "runs-after.json"), JSON.stringify([{ databaseId: 5, headSha: "__HEAD__" }]));
    const r = run(f, args, { WAIT_EXIT: "1", READ_EXIT: "1" });
    expect(f.lines().some((l) => /^read --run 5 /.test(l))).toBe(true);
    expect(r.code).toBe(1);
  });

  test("an earlier accepted-SHA marker is cleared before anything that can stop the step", () => {
    const f = fixture();
    f.setMarker(`${f.head()}\n`);
    const r = run(f, args); // no run ever appears: it stops at the poll
    expect(r.code).toBe(1);
    expect(existsSync(f.marker())).toBe(false);
  });

  test("a failed read of the runs before the dispatch ends the step: nothing is dispatched, so no older run passes for the new one (#4313)", () => {
    const f = fixture();
    write(join(f.fix, "runs-after.json"), JSON.stringify([{ databaseId: 100, headSha: "__HEAD__" }]));
    const r = run(f, args, { LIST_BEFORE_EXIT: "1" });
    expect(r.code).toBe(1);
    expect(r.err).toContain("could not read the rehearsal runs before the dispatch");
    expect(f.lines().some((l) => /^gh workflow run/.test(l))).toBe(false);
    expect(f.lines().some((l) => /^(wait|read) /.test(l))).toBe(false);
  });

  test("the accepted-SHA marker is cleared before the refusal that follows the push, not after it", () => {
    const f = fixture();
    f.setMarker(`${f.head()}\n`);
    write(join(f.wt, ".github/workflows/release-rehearsal.yml"), "name: changed\n");
    git(f.wt, "commit", "-q", "-am", "edit workflow");
    const r = run(f, args);
    expect(r.err).toContain("the branch's rehearsal differs from main's");
    expect(existsSync(f.marker())).toBe(false);
  });

  test("a dirty tree is committed as `release: X.Y.Z` and the run is read for that commit", () => {
    const f = fixture();
    const before = f.head();
    write(join(f.wt, "package.json"), "{}\n");
    write(join(f.fix, "runs-after.json"), JSON.stringify([{ databaseId: 9, headSha: "__HEAD__" }]));
    // `git commit -am` takes tracked edits only: edit a tracked file
    write(join(f.wt, "scripts/release-guard.ts"), readFileSync(join(f.wt, "scripts/release-guard.ts"), "utf-8") + "// bump\n");
    const r = run(f, args);
    expect(r.code).toBe(0);
    expect(f.head()).not.toBe(before);
    expect(git(f.wt, "log", "-1", "--format=%s")).toBe("release: 7.7.7-rc.0");
    expect(f.lines().some((l) => l === `read --run 9 --sha ${f.head()}`)).toBe(true);
  });

  test("a branch whose release-rehearsal.yml differs from main's is refused before the dispatch", () => {
    const f = fixture();
    write(join(f.wt, ".github/workflows/release-rehearsal.yml"), "name: changed\n");
    git(f.wt, "commit", "-q", "-am", "edit workflow");
    const r = run(f, args);
    expect(r.err).toContain("the branch's rehearsal differs from main's");
    expect(r.code).toBe(1);
    expect(f.lines().some((l) => /^gh /.test(l))).toBe(false);
  });
});

describe("step 4: the census accepts only the red the guide expects, and reads currency as the rehearsal does (#5045)", () => {
  const CURRENCY_CASE = "no PR has landed since the last recorded session";
  const DS_A = "the live tree has no distribution violations";
  const DS_B = "the live tree's version is one a consumer can obtain, or is being published now";
  /** Real bun test files in the fixture; the env says which cases go red, so the command reads a real JUnit report. */
  function census(f: Fix): void {
    write(
      join(f.wt, "scripts/census-routing.ts"),
      `if (process.env.NO_LINE) { console.error("census-routing: no census test is reachable"); process.exit(0); }\n` +
        `console.error("census-routing: note on stderr");\n` +
        `if (process.env.CENSUS_UNMEASURED) console.error("census-routing: UNMEASURED — lib/x.ts could not be read");\n` +
        `console.log(process.env.CENSUS_LINE ?? "bun test --timeout 20000 test/distribution-standing.test.ts test/project-state-currency.test.ts");\n`,
    );
    write(
      join(f.wt, "test/distribution-standing.test.ts"),
      `import { describe, expect, test } from "bun:test";\n` +
        `describe("#366 SC-823: the recorded versions are checked, not just present", () => {\n` +
        `  test(${JSON.stringify(DS_A)}, () => { expect("no release run for it in flight").toBe("a run"); });\n` +
        `  test(${JSON.stringify(DS_B)}, () => { expect("no release run for it in flight").toBe("a run"); });\n` +
        `  test("a third case", () => { if (process.env.THIRD) expect(1).toBe(2); });\n` +
        `});\n`,
    );
    write(
      join(f.wt, "test/project-state-currency.test.ts"),
      `import { describe, expect, test } from "bun:test";\n` +
        `const rehearsal = process.env.GITHUB_WORKFLOW === "Release rehearsal";\n` +
        `describe("project-state currency", () => {\n` +
        `  test(process.env.RENAME_CUR ? "a renamed case" : ${JSON.stringify(CURRENCY_CASE)}, () => {\n` +
        `    if (process.env.CUR_READ_RED && rehearsal || (!rehearsal && process.env.CUR_CENSUS_RED)) expect("the session is old").toBe("current");\n` +
        `  });\n` +
        `});\n`,
    );
  }
  const args = (v: string) => ["4", "--version", v];
  /** What the command refused with: the census's own bun output is echoed first, and names cases too. */
  const refusal = (r: { err: string }): string => r.err.slice(Math.max(0, r.err.indexOf("UNMEASURED:")));

  test("census-routing's own UNMEASURED line (exit 0, short routed subset) is a refusal, never a clean census", () => {
    const f = fixture();
    census(f);
    const r = run(f, args("7.7.7-rc.0"), { CENSUS_UNMEASURED: "1" });
    expect(r.code).toBe(1);
    expect(r.err).toContain("census-routing: UNMEASURED — lib/x.ts could not be read");
    expect(r.err).toContain("no tag");
  });

  test("only the 2 expected distribution-standing cases red and the currency read green: exits 0 and says what it accepted", () => {
    const f = fixture();
    census(f);
    for (const v of ["7.7.7-rc.0", "7.7.7"]) {
      const r = run(f, args(v));
      expect(r.err).not.toContain("UNMEASURED");
      expect(r.code).toBe(0);
      expect(r.out).toContain("step 4: accepted 2 expected failing case(s)");
      expect(r.out).toContain(DS_A);
    }
  });

  test("a third failing case is refused and named, with its file", () => {
    const f = fixture();
    census(f);
    const r = run(f, args("7.7.7-rc.0"), { THIRD: "1" });
    expect(r.code).toBe(1);
    expect(r.err).toContain("UNMEASURED:");
    expect(refusal(r)).toContain("test/distribution-standing.test.ts: a third case");
    expect(refusal(r)).not.toContain(DS_A);
  });

  test("an expected case in the wrong file is not expected: the name alone does not excuse it", () => {
    const f = fixture();
    census(f);
    write(join(f.wt, "test/other.test.ts"), `import { expect, test } from "bun:test";\ntest(${JSON.stringify(DS_A)}, () => { expect(1).toBe(2); });\n`);
    const r = run(f, args("7.7.7-rc.0"), { CENSUS_LINE: "bun test test/other.test.ts" });
    expect(r.code).toBe(1);
    expect(refusal(r)).toContain("test/other.test.ts: " + DS_A);
  });

  test("a candidate whose census fails the currency case is refused", () => {
    const f = fixture();
    census(f);
    const r = run(f, args("7.7.7-rc.0"), { CUR_CENSUS_RED: "1" });
    expect(r.code).toBe(1);
    expect(refusal(r)).toContain("test/project-state-currency.test.ts: " + CURRENCY_CASE);
    // the worker cannot fix the DA-owned session date (#4702), so the refusal carries the SHORT instruction too
    expect(refusal(r)).toContain("release-step.ts 2 --version X.Y.Z-rc.N --resume");
    expect(refusal(r)).toContain("Blocked:");
  });

  test("a currency case renamed away exits 0 under bun but is refused: the read must see the case pass", () => {
    const f = fixture();
    census(f);
    for (const v of ["7.7.7-rc.0", "7.7.7"]) {
      const r = run(f, args(v), { RENAME_CUR: "1" });
      expect(r.code).toBe(1);
      expect(refusal(r)).toContain(`"${CURRENCY_CASE}" case did not pass`);
    }
  });

  test("a bare `bun test` line (the whole suite, no file) is no census line: refused", () => {
    const f = fixture();
    census(f);
    const r = run(f, args("7.7.7-rc.0"), { CENSUS_LINE: "bun test" });
    expect(r.code).toBe(1);
    expect(refusal(r)).toContain("no `bun test <files>` line");
  });

  test("a final whose census fails the currency case but whose rehearsal read passes exits 0", () => {
    const f = fixture();
    census(f);
    const r = run(f, args("7.7.7"), { CUR_CENSUS_RED: "1" });
    expect(r.err).not.toContain("UNMEASURED");
    expect(r.code).toBe(0);
    expect(r.out).toContain(CURRENCY_CASE);
  });

  test("a red rehearsal read is refused with the SHORT text: Blocked, the DA entry, stop before 4b, step 2 --resume", () => {
    const f = fixture();
    census(f);
    for (const v of ["7.7.7-rc.0", "7.7.7"]) {
      const r = run(f, args(v), { CUR_READ_RED: "1" });
      expect(r.code).toBe(1);
      const flat = refusal(r).replace(/\s+/g, " ");
      expect(flat).toContain("Post `Blocked:` on the release issue naming the DA session entry");
      expect(flat).toContain("stop before 4b");
      expect(flat).toContain("step 2");
      expect(flat).toContain("project-state.json is DA-owned");
    }
  });

  test("a final's red read keeps its base at the candidate's tag and never names the DA entry's commit as its restart; a candidate's does", () => {
    const f = fixture();
    census(f);
    const fin = refusal(run(f, args("7.7.7"), { CUR_READ_RED: "1" })).replace(/\s+/g, " ");
    expect(fin).toContain("step 2 reads: do not restart it from the DA entry's commit");
    expect(fin).not.toContain("<the entry's merge commit>");
    const cand = refusal(run(f, args("7.7.7-rc.0"), { CUR_READ_RED: "1" })).replace(/\s+/g, " ");
    expect(cand).toContain("release-step.ts 2 --version X.Y.Z-rc.N --resume <the entry's merge commit>");
    expect(cand).not.toContain("do not restart it");
  });

  test("the rehearsal read runs under the rehearsal's workflow name, never the census's", () => {
    const f = fixture();
    census(f);
    // red in the census only: if the read ran without GITHUB_WORKFLOW it would be red too
    expect(run(f, args("7.7.7"), { CUR_CENSUS_RED: "1", GITHUB_WORKFLOW: "CI" }).code).toBe(0);
  });

  test("no `bun test` line from census-routing is refused", () => {
    const f = fixture();
    census(f);
    const none = run(f, args("7.7.7-rc.0"), { NO_LINE: "1" });
    expect(none.code).toBe(1);
    expect(refusal(none)).toContain("census-routing printed no `bun test <files>` line");
    const other = run(f, args("7.7.7-rc.0"), { CENSUS_LINE: "echo hello" });
    expect(other.code).toBe(1);
    expect(refusal(other)).toContain("census-routing printed no `bun test <files>` line");
  });

  test("an unreadable or empty report never reads as clean", () => {
    const f = fixture();
    census(f);
    // bun finds no such file, exits 1, and writes no report
    const r = run(f, args("7.7.7-rc.0"), { CENSUS_LINE: "bun test test/nope.test.ts" });
    expect(r.code).toBe(1);
    expect(r.err).toContain("UNMEASURED:");
    expect(refusal(r)).toMatch(/JUnit report is missing/);
    // a file with no test in it: bun exits 0 and writes no report
    write(join(f.wt, "test/empty.test.ts"), "// no tests\n");
    const none = run(f, args("7.7.7-rc.0"), { CENSUS_LINE: "bun test test/empty.test.ts" });
    expect(none.code).toBe(1);
    expect(refusal(none)).toMatch(/JUnit report is missing/);
  });

  test("a census that errors outside any case is refused, not read as the two expected", () => {
    const f = fixture();
    census(f);
    write(join(f.wt, "test/broken.test.ts"), `import "./nowhere";\n`);
    const r = run(f, args("7.7.7-rc.0"), { CENSUS_LINE: "bun test test/distribution-standing.test.ts test/broken.test.ts" });
    expect(r.code).toBe(1);
    expect(refusal(r)).toContain("outside any test case");
  });

  test("a mutant with the refusal constant 0 stops refusing: the third case is what the exit code witnesses", () => {
    const f = fixture();
    census(f);
    const dir = join(f.root, "mutant4");
    write(join(dir, "release-step.ts"), SRC.replace("export const REFUSE_EXIT = 1;", "export const REFUSE_EXIT = 0;"));
    expect(run(f, args("7.7.7-rc.0"), { THIRD: "1" }).code).toBe(1);
    const m = run(f, args("7.7.7-rc.0"), { THIRD: "1" }, join(dir, "release-step.ts"));
    expect(m.code).toBe(0);
    expect(m.err).toContain("a third case");
  });
});

describe("step 6: the reading is posted whatever it is, and the step ends on its exit code", () => {
  const args = ["6", "--version", "7.7.7-rc.0", "--issue", "4992"];

  test("PUBLISHED on stdout: posted, exit 0", () => {
    const f = fixture();
    const r = run(f, args, { WAIT_STDOUT: "PUBLISHED rungate@7.7.7-rc.0" });
    expect(r.code).toBe(0);
    expect(r.out).toContain("PUBLISHED rungate@7.7.7-rc.0");
    expect(f.lines()).toContain("wait --version 7.7.7-rc.0");
    expect(f.lines()).toContain("gh issue comment 4992 -R hornjason/rungate --body release-wait v7.7.7-rc.0: PUBLISHED rungate@7.7.7-rc.0");
  });

  test("a refusal on stderr is posted too, and its exit code is the step's", () => {
    const f = fixture();
    const r = run(f, args, { WAIT_STDERR: "SPENT the run failed", WAIT_EXIT: "3" });
    expect(r.code).toBe(3);
    expect(f.lines().some((l) => l.endsWith("--body release-wait v7.7.7-rc.0: SPENT the run failed"))).toBe(true);
  });

  test("no reading printed is said so, and a failing comment does not decide the exit code", () => {
    const f = fixture();
    const r = run(f, args, { COMMENT_EXIT: "1" });
    expect(r.code).toBe(0);
    expect(r.out).toContain("WARN: the reading is not posted on the issue");
    expect(f.lines().some((l) => l.endsWith("no reading printed"))).toBe(true);
    const r2 = run(f, args, { COMMENT_EXIT: "1", WAIT_EXIT: "2", WAIT_STDERR: "NO_RUN none" });
    expect(r2.code).toBe(2);
  });
});

describe("step 8: the release PR body is written here and read by the closing-references readers before the PR opens (#5026)", () => {
  const ISSUE = { title: "Release 7.7.7: the review fixes", state: "OPEN", body: "Serves no criterion: a release.\n" };

  /** A fixture with the step-0 issue stubbed, the branch's files changed as `paths` says, and a review file. */
  function pr(paths: string[], issue: Record<string, string> = ISSUE) {
    const f = fixture();
    writeFileSync(join(f.fix, "issue.json"), JSON.stringify(issue));
    for (const p of paths) write(join(f.wt, p), `${p}\n`);
    git(f.wt, "add", "-A");
    git(f.wt, "commit", "-q", "-m", "change");
    const review = join(f.root, "review.md");
    writeFileSync(review, "Read the release run and the pin diff: no findings.\n");
    return { f, review };
  }
  const BUMP = ["package.json", "SUCCESS.md"];
  const created = (f: Fix) => f.lines().filter((l) => l.startsWith("gh pr create"));
  const SPEC = (id: string) => `# Scratch\n\n## Success Criteria\n\n- [ ] ${id}: a scratch criterion\n`;

  test("a candidate: `Refs #N`, the review section as written, one gh pr create with the label and the title", () => {
    const { f, review } = pr(BUMP);
    write(join(f.wt, "specs/SCRATCH-SPEC.md"), SPEC("SC-9001")); // untracked: the readers sweep the tree, the branch diff stays the bump
    const r = run(f, ["8", "--version", "7.7.7-rc.0", "--issue", "9", "--review", review]);
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(created(f)).toHaveLength(1);
    expect(created(f)[0]).toContain("--label ai-review-override");
    expect(created(f)[0]).toContain("--title chore(release): 7.7.7-rc.0 — the review fixes");
    const body = readFileSync(join(f.fix, "pr-body.md"), "utf-8");
    expect(body).toMatch(/^Refs #9$/m);
    expect(body).not.toMatch(/\bFixes #9/);
    expect(body).toContain("## Pre-PR review\n\nRead the release run and the pin diff: no findings.");
  });

  test("a final: `Fixes #N`", () => {
    const { f, review } = pr(BUMP);
    write(join(f.wt, "specs/SCRATCH-SPEC.md"), SPEC("SC-9001")); // untracked: the readers sweep the tree, the branch diff stays the bump
    const r = run(f, ["8", "--version", "7.7.7", "--issue", "9", "--review", review]);
    expect(r.err).toBe("");
    expect(created(f)).toHaveLength(1);
    const body = readFileSync(join(f.fix, "pr-body.md"), "utf-8");
    expect(body).toMatch(/^Fixes #9$/m);
    expect(body).not.toMatch(/\bRefs #9/);
  });

  for (const [name, review] of [
    ["an empty --review file", ""],
    ["a blank --review file", " \n\n"],
  ] as const) {
    test(`${name}: refused before any git or gh call`, () => {
      const f = fixture();
      const file = join(f.root, "review.md");
      writeFileSync(file, review);
      const r = run(f, ["8", "--version", "7.7.7", "--issue", "9", "--review", file]);
      expect(r.err).toContain("UNMEASURED:");
      expect(r.err).toContain("is empty");
      expect(r.code).toBe(1);
      expect(f.lines()).toEqual([]);
    });
  }

  test("no --review, a --review that is no file, and no --issue: refused before any git or gh call", () => {
    const f = fixture();
    for (const [args, why] of [
      [["8", "--version", "7.7.7", "--issue", "9"], "is required for step 8"],
      [["8", "--version", "7.7.7", "--issue", "9", "--review", join(f.root, "nope.md")], "could not be read"],
      [["8", "--version", "7.7.7", "--review", join(f.root, "nope.md")], "--issue N"],
    ] as [string[], string][]) {
      const r = run(f, args);
      expect(r.err).toContain("UNMEASURED:");
      expect(r.err).toContain(why);
      expect(r.code).toBe(1);
    }
    expect(f.lines()).toEqual([]);
  });

  test("a candidate whose branch changes lib/x.ts: closing-references' own NO_ISSUE text, no gh pr create", () => {
    const { f, review } = pr([...BUMP, "lib/x.ts"]);
    write(join(f.wt, "specs/SCRATCH-SPEC.md"), SPEC("SC-9001")); // untracked: the readers sweep the tree, the branch diff stays the bump
    const r = run(f, ["8", "--version", "7.7.7-rc.0", "--issue", "9", "--review", review]);
    expect(r.err).toContain("UNMEASURED:");
    expect(r.err).toContain("closes no issue");
    expect(r.code).toBe(1);
    expect(created(f)).toHaveLength(0);
  });

  test("a final whose issue names an unticked id: refused, naming it, no gh pr create", () => {
    const { f, review } = pr(BUMP, { ...ISSUE, body: "## Criteria this serves\n\n- SC-9001\n" });
    write(join(f.wt, "specs/SCRATCH-SPEC.md"), SPEC("SC-9001")); // untracked: the readers sweep the tree, the branch diff stays the bump
    const r = run(f, ["8", "--version", "7.7.7", "--issue", "9", "--review", review]);
    expect(r.err).toContain("UNMEASURED:");
    expect(r.err).toContain("carry an unticked criterion"); // RELEASE_CLOSES_CARRIER's own text: the id alone is printed either way
    expect(r.err).toContain("SC-9001");
    expect(r.code).toBe(1);
    expect(created(f)).toHaveLength(0);
  });

  test("a --version that is not the release the issue names: refused, no gh pr create (an -rc.N of the same X.Y.Z passes)", () => {
    const { f, review } = pr(BUMP);
    write(join(f.wt, "specs/SCRATCH-SPEC.md"), SPEC("SC-9001")); // untracked: the readers sweep the tree, the branch diff stays the bump
    const r = run(f, ["8", "--version", "7.7.8", "--issue", "9", "--review", review]);
    expect(r.err).toContain("UNMEASURED:");
    expect(r.err).toContain("is not the release issue #9 names");
    expect(r.code).toBe(1);
    expect(created(f)).toHaveLength(0);
    expect(run(f, ["8", "--version", "7.7.8-rc.1", "--issue", "9", "--review", review]).code).toBe(1);
    expect(created(f)).toHaveLength(0);
  });

  test("a --review text holding a closing keyword and #N: refused, no gh pr create (each keyword, a final and a candidate)", () => {
    const { f } = pr(BUMP);
    for (const [version, text] of [
      ["7.7.7", "Fixes #4321 was checked."],
      ["7.7.7-rc.0", "this closes #4972 on the rehearsal"],
      ["7.7.7", "Resolved: hornjason/rungate#12"],
    ] as const) {
      const file = join(f.root, "kw.md");
      writeFileSync(file, text);
      const r = run(f, ["8", "--version", version, "--issue", "9", "--review", file]);
      expect(r.err).toContain("holds a closing reference");
      expect(r.code).toBe(1);
    }
    expect(created(f)).toHaveLength(0);
  });

  test("a step-0 issue that cannot be read refuses, and so does a title that is not `Release X.Y.Z: ...`", () => {
    const { f, review } = pr(BUMP, { ...ISSUE, title: "Cut the thing" });
    expect(run(f, ["8", "--version", "7.7.7", "--issue", "9", "--review", review]).code).toBe(1);
    rmSync(join(f.fix, "issue.json"));
    expect(run(f, ["8", "--version", "7.7.7", "--issue", "9", "--review", review]).code).toBe(1);
    expect(created(f)).toHaveLength(0);
  });

  test("the readers are what refuse: a mutant copy that skips both opens the lib/x.ts pull request", () => {
    const { f, review } = pr([...BUMP, "lib/x.ts"]);
    write(join(f.wt, "specs/SCRATCH-SPEC.md"), SPEC("SC-9001")); // untracked: the readers sweep the tree, the branch diff stays the bump
    const skip = "function readersRefuse(";
    expect(SRC).toContain(skip);
    // the copy sits in a scratch tree whose lib/ is a link to this checkout's, so its readers resolve
    const dir = join(f.root, "mutant8");
    mkdirSync(join(dir, "scripts"), { recursive: true });
    symlinkSync(join(ROOT, "lib"), join(dir, "lib"));
    const mutant = join(dir, "scripts/release-step.ts");
    writeFileSync(mutant, SRC.replace(skip, "function readersRefuse(..._a: any[]): string[] { return []; }\nfunction readersRefuseUnused("));
    const args = ["8", "--version", "7.7.7-rc.0", "--issue", "9", "--review", review];
    expect(run(f, args).code).toBe(1);
    expect(created(f)).toHaveLength(0);
    expect(run(f, args, {}, mutant).code).toBe(0);
    expect(created(f)).toHaveLength(1);
  });
});

describe("step 9: the release PR merges by hand, in the mode its version names, after every stop (#5065)", () => {
  const TITLE = (v: string) => `chore(release): ${v} — the review fixes`;
  const OK = [{ name: "test", conclusion: "SUCCESS", status: "COMPLETED" }, { name: "ai-review", conclusion: "SUCCESS", status: "COMPLETED" }];
  const thread = (id: string, authors: string[], isResolved = false) => ({ id, isResolved, comments: { nodes: authors.map((login) => ({ author: { login } })) } });

  /** A fixture whose pull request reads as `over` says, with threads on it and the tag v<version> on origin when `tagged`. */
  function nine(version: string, over: Record<string, unknown> = {}, threads: unknown[] = [], tagged = true) {
    const f = fixture();
    write(join(f.wt, "bump.txt"), version + "\n");
    git(f.wt, "add", "-A");
    git(f.wt, "commit", "-q", "-m", "release bump");
    const pr = { title: TITLE(version), state: "OPEN", headRefOid: f.head(), mergeStateStatus: "CLEAN", statusCheckRollup: OK, ...over };
    writeFileSync(join(f.fix, "pr.json"), JSON.stringify(pr));
    writeFileSync(join(f.fix, "threads.json"), JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false }, nodes: threads } } } } }));
    if (tagged) {
      git(f.wt, "tag", "-a", `v${version}`, "-m", "t");
      git(f.wt, "push", "-q", "origin", `v${version}`);
    }
    return f;
  }
  const args = (v: string) => ["9", "--version", v, "--pr", "12"];
  const calls = (f: Fix, re: RegExp) => f.lines().filter((l) => re.test(l));
  const merges = (f: Fix) => calls(f, /^gh pr merge /);
  const resolved = (f: Fix) => calls(f, /^gh api graphql .*resolveReviewThread/);
  /** main moves on origin, then the branch is checked out again */
  function moveMain(f: Fix, file: string, text: string) {
    git(f.wt, "switch", "-q", "main");
    write(join(f.wt, file), text);
    git(f.wt, "add", "-A");
    git(f.wt, "commit", "-q", "-m", `main moves ${file}`);
    git(f.wt, "push", "-q", "origin", "main");
    git(f.wt, "switch", "-q", "w/1-x");
  }

  test("a candidate, CLEAN, test SUCCESS, one answered thread: the thread is resolved, --merge on the by-hand head, --after-merge, exit 0", () => {
    const f = nine("7.7.7-rc.0", {}, [thread("T1", ["reviewer-bot", "worker-bot"])]);
    const r = run(f, args("7.7.7-rc.0"), { PIN_SHA: "abc123" });
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(resolved(f)).toHaveLength(1);
    expect(resolved(f)[0]).toContain("id=T1");
    expect(merges(f)).toEqual(["gh pr merge 12 -R hornjason/rungate --merge --match-head-commit abc123"]);
    const all = f.lines();
    expect(all.indexOf("pin --pr 12 --by-hand")).toBeGreaterThan(-1);
    expect(all.indexOf("pin --pr 12 --by-hand")).toBeLessThan(all.indexOf(merges(f)[0]));
    expect(all.indexOf(merges(f)[0])).toBeLessThan(all.indexOf("pin --pr 12 --after-merge"));
    expect(all.indexOf(resolved(f)[0])).toBeLessThan(all.indexOf(merges(f)[0]));
    expect(all.join("\n")).not.toContain("--auto");
  });

  test("a final merges with --squash", () => {
    const f = nine("7.7.7");
    const r = run(f, args("7.7.7"), { PIN_SHA: "def456" });
    expect(r.err).toBe("");
    expect(merges(f)).toEqual(["gh pr merge 12 -R hornjason/rungate --squash --match-head-commit def456"]);
    expect(calls(f, /--after-merge/)).toHaveLength(1);
  });

  test("an open thread with no worker reply is refused and named, the answered one is resolved, and no gh pr merge follows", () => {
    const f = nine("7.7.7-rc.0", {}, [thread("T1", ["reviewer-bot", "worker-bot"]), thread("T2", ["reviewer-bot"]), thread("T3", ["reviewer-bot", "someone-else"]), thread("T4", ["reviewer-bot"], true)]);
    const r = run(f, args("7.7.7-rc.0"), { PIN_SHA: "abc123" });
    expect(r.code).toBe(1);
    expect(r.err).toContain("UNANSWERED");
    expect(r.err).toContain("T2");
    expect(r.err).toContain("T3");
    expect(r.err).not.toContain("T4");
    expect(resolved(f)).toHaveLength(1);
    expect(merges(f)).toEqual([]);
    expect(calls(f, /^pin /)).toEqual([]);
  });

  for (const [name, rollup] of [
    ["pending", [{ name: "test", status: "IN_PROGRESS", conclusion: "" }]],
    ["failed", [{ name: "test", status: "COMPLETED", conclusion: "FAILURE" }]],
    ["absent", [{ name: "ai-review", status: "COMPLETED", conclusion: "SUCCESS" }]],
  ] as const) {
    test(`test ${name}: refused before any thread or merge call`, () => {
      const f = nine("7.7.7-rc.0", { statusCheckRollup: rollup }, [thread("T1", ["a", "worker-bot"])]);
      const r = run(f, args("7.7.7-rc.0"), { PIN_SHA: "abc123" });
      expect(r.code).toBe(1);
      expect(r.err).toContain("UNMEASURED:");
      expect(r.err).toContain("wait for it");
      expect(calls(f, /^gh api /)).toEqual([]);
      expect(merges(f)).toEqual([]);
      expect(calls(f, /^pin /)).toEqual([]);
    });
  }

  test("BEHIND with the tag on origin: main is merged in and pushed, exit 1, no gh pr merge", () => {
    const f = nine("7.7.7", { mergeStateStatus: "BEHIND" });
    moveMain(f, "other.txt", "main moved\n");
    const before = f.head();
    const r = run(f, args("7.7.7"), { PIN_SHA: "abc123" });
    expect(r.code).toBe(1);
    expect(r.err).toContain("origin/main is merged into w/1-x");
    expect(f.head()).not.toBe(before);
    expect(git(f.wt, "ls-remote", "origin", "refs/heads/w/1-x").split(/\s/)[0]).toBe(f.head());
    expect(git(f.wt, "rev-list", "--parents", "-n", "1", "HEAD").split(" ")).toHaveLength(3); // a merge commit, never a rebase
    expect(r.err).toContain(f.head());
    expect(merges(f)).toEqual([]);
    expect(calls(f, /^gh api /)).toEqual([]);
  });

  test("BEHIND with no tag on origin: refused, nothing merged, nothing pushed", () => {
    const f = nine("7.7.7", { mergeStateStatus: "BEHIND" }, [], false);
    moveMain(f, "other.txt", "main moved\n");
    const before = f.head();
    const r = run(f, args("7.7.7"), { PIN_SHA: "abc123" });
    expect(r.code).toBe(1);
    expect(r.err).toContain("v7.7.7 is not on origin");
    expect(f.head()).toBe(before);
    expect(calls(f, /^git merge /)).toEqual([]);
    expect(calls(f, /^git push /)).toEqual([]);
    expect(merges(f)).toEqual([]);
  });

  test("DIRTY with no `test` check at all and the tag on origin: main is merged and pushed, exit 1, not the absent-test refusal (#5429)", () => {
    // GitHub runs no pull_request workflow on a conflicting PR, so a DIRTY final has no `test` check until main is merged in
    const f = nine("7.7.7", { mergeStateStatus: "DIRTY", statusCheckRollup: [] });
    moveMain(f, "other.txt", "main moved\n");
    const before = f.head();
    const r = run(f, args("7.7.7"), { PIN_SHA: "abc123" });
    expect(r.code).toBe(1);
    expect(r.err).toContain("origin/main is merged into w/1-x");
    expect(r.err).not.toContain("reads absent");
    expect(f.head()).not.toBe(before);
    expect(git(f.wt, "ls-remote", "origin", "refs/heads/w/1-x").split(/\s/)[0]).toBe(f.head());
    expect(git(f.wt, "rev-list", "--parents", "-n", "1", "HEAD").split(" ")).toHaveLength(3); // a merge commit, never a rebase
    expect(merges(f)).toEqual([]);
    expect(calls(f, /^gh api /)).toEqual([]);
  });

  test("BEHIND with the tag on origin and a FAILED `test`: main is merged and pushed first, not the test refusal (#5429)", () => {
    const f = nine("7.7.7", { mergeStateStatus: "BEHIND", statusCheckRollup: [{ name: "test", status: "COMPLETED", conclusion: "FAILURE" }] });
    moveMain(f, "other.txt", "main moved\n");
    const before = f.head();
    const r = run(f, args("7.7.7"), { PIN_SHA: "abc123" });
    expect(r.code).toBe(1);
    expect(r.err).toContain("origin/main is merged into w/1-x");
    expect(r.err).not.toContain("UNMEASURED: the `test` check");
    expect(f.head()).not.toBe(before);
    expect(merges(f)).toEqual([]);
  });

  test("DIRTY with no `test` check and no tag on origin: refused for the tag, nothing merged, nothing pushed (#5429)", () => {
    const f = nine("7.7.7", { mergeStateStatus: "DIRTY", statusCheckRollup: [] }, [], false);
    moveMain(f, "other.txt", "main moved\n");
    const before = f.head();
    const r = run(f, args("7.7.7"), { PIN_SHA: "abc123" });
    expect(r.code).toBe(1);
    expect(r.err).toContain("v7.7.7 is not on origin");
    expect(f.head()).toBe(before);
    expect(calls(f, /^git merge /)).toEqual([]);
    expect(calls(f, /^git push /)).toEqual([]);
    expect(merges(f)).toEqual([]);
  });

  test("DIRTY whose merge of main conflicts: aborted, the file named with the SUCCESS.md rule, nothing pushed", () => {
    const f = fixture();
    write(join(f.wt, "SUCCESS.md"), "standing: base\n");
    git(f.wt, "add", "-A");
    git(f.wt, "commit", "-q", "-m", "standing line");
    git(f.wt, "push", "-q", "origin", "HEAD:main");
    git(f.wt, "branch", "-f", "main", "HEAD");
    write(join(f.wt, "SUCCESS.md"), "standing: the final\n");
    git(f.wt, "commit", "-q", "-am", "final standing line");
    writeFileSync(join(f.fix, "pr.json"), JSON.stringify({ title: TITLE("7.7.7"), state: "OPEN", headRefOid: f.head(), mergeStateStatus: "DIRTY", statusCheckRollup: OK }));
    git(f.wt, "tag", "-a", "v7.7.7", "-m", "t");
    git(f.wt, "push", "-q", "origin", "v7.7.7");
    const branchHead = f.head();
    git(f.wt, "push", "-q", "origin", "HEAD:refs/heads/w/1-x");
    git(f.wt, "switch", "-q", "main");
    write(join(f.wt, "SUCCESS.md"), "standing: main\n");
    git(f.wt, "commit", "-q", "-am", "main standing line");
    git(f.wt, "push", "-q", "origin", "main");
    git(f.wt, "switch", "-q", "w/1-x");
    const r = run(f, args("7.7.7"), { PIN_SHA: "abc123" });
    expect(r.code).toBe(1);
    expect(r.err).toContain("conflicts in SUCCESS.md");
    expect(r.err).toContain("keep the final's standing line and main's text everywhere else");
    expect(f.head()).toBe(branchHead);
    expect(git(f.wt, "status", "--porcelain")).toBe("");
    expect(git(f.wt, "ls-remote", "origin", "refs/heads/w/1-x").split(/\s/)[0]).toBe(branchHead);
    expect(calls(f, /^git merge --abort/)).toHaveLength(1);
    expect(merges(f)).toEqual([]);
  });

  test("a title for another version: refused, and only the read of the pull request was called", () => {
    const f = nine("7.7.7-rc.0", { title: TITLE("7.7.8") }, [thread("T1", ["a", "worker-bot"])]);
    const r = run(f, args("7.7.7-rc.0"), { PIN_SHA: "abc123" });
    expect(r.code).toBe(1);
    expect(r.err).toContain("not this release's");
    expect(f.lines().filter((l) => !l.startsWith("gh pr view "))).toEqual([]);
  });

  test("a title for a longer version of the same numbers (7.7.7 against 7.7.7-rc.0) is another release's too", () => {
    const f = nine("7.7.7", { title: TITLE("7.7.7-rc.0") });
    const r = run(f, args("7.7.7"), { PIN_SHA: "abc123" });
    expect(r.code).toBe(1);
    expect(r.err).toContain("not this release's");
    expect(merges(f)).toEqual([]);
  });

  test("a missing or malformed --pr is refused before any git or gh call", () => {
    for (const a of [["9", "--version", "7.7.7"], ["9", "--version", "7.7.7", "--pr", "x"]]) {
      const f = fixture();
      const r = run(f, a);
      expect(r.err).toContain("--pr N");
      expect(r.code).toBe(1);
      expect(f.lines()).toEqual([]);
    }
  });

  test("a pull request that is not OPEN, or whose pin fails, merges nothing", () => {
    const f = nine("7.7.7", { state: "MERGED" });
    const m = run(f, args("7.7.7"), { PIN_SHA: "abc123" });
    expect(m.code).toBe(1);
    expect(m.err).toContain("is MERGED, not OPEN");
    expect(merges(f)).toEqual([]);
    const g = nine("7.7.7");
    const r = run(g, args("7.7.7"), { PIN_EXIT: "1", PIN_SHA: "abc123" });
    expect(r.code).toBe(1);
    expect(r.err).toContain("--by-hand` exited 1");
    expect(calls(g, /^pin /)).toHaveLength(1);
    expect(merges(g)).toEqual([]);
  });

  test("the command never arms auto-merge and takes the mode from the version, never from a flag", () => {
    expect(SRC).not.toMatch(/"--auto"/);
    expect(SRC).toContain('isFinal ? "--squash" : "--merge"');
  });
});

describe("step 2: the cut's base is decided in one function, never typed (#5076)", () => {
  /**
   * main is A (tagged v1.2.3-rc.9) -> B (tagged v1.2.3-rc.10) -> C (tip), all on origin.
   * A lane worker's worktree `lane` is a linked worktree on w/2-y at C. A lone cutter runs from `f.wt`, the checkout.
   */
  interface Cut extends Fix {
    A: string;
    B: string;
    C: string;
    lane: string;
    newWt: string;
  }
  function onMain(f: Fix, name: string): string {
    git(f.wt, "switch", "-q", "main");
    write(join(f.wt, name), name);
    git(f.wt, "add", "-A");
    git(f.wt, "commit", "-q", "-m", name);
    git(f.wt, "push", "-q", "origin", "main");
    const sha = git(f.wt, "rev-parse", "HEAD");
    git(f.wt, "switch", "-q", "w/1-x");
    return sha;
  }
  function cut(): Cut {
    const f = fixture();
    const A = git(f.wt, "rev-parse", "main");
    git(f.wt, "tag", "v1.2.3-rc.9", A);
    const B = onMain(f, "b.txt");
    git(f.wt, "tag", "v1.2.3-rc.10", B);
    const C = onMain(f, "c.txt");
    git(f.wt, "push", "-q", "origin", "--tags");
    const lane = join(f.root, "lane");
    git(f.wt, "worktree", "add", "-q", "-b", "w/2-y", lane, "origin/main");
    return { ...f, A, B, C, lane, newWt: join(f.root, "rel-wt") };
  }
  const loneRun = (c: Cut, args: string[], env: Record<string, string | undefined> = {}) => run(c, ["2", ...args], { BRANCH: "rg/release-x", WT: c.newWt, ...env }, SCRIPT, c.wt);
  const laneRun = (c: Cut, args: string[], env: Record<string, string | undefined> = {}) => run(c, ["2", ...args], { BRANCH: "rg/release-x", WT: c.lane, ...env });
  const branches = (c: Cut) => git(c.wt, "branch", "--list", "--format=%(refname:short)").split("\n").sort().join(" ");
  const installed = (c: Cut) => c.lines().filter((l) => l.startsWith("bun install --frozen-lockfile"));

  describe("a lone cutter: WT is made, off the base the version names", () => {
    test("a candidate with no --resume is cut at origin/main's tip and installed in WT", () => {
      const c = cut();
      const r = loneRun(c, ["--version", "1.2.4-rc.0"]);
      expect(r.err).toBe("");
      expect(r.code).toBe(0);
      expect(git(c.wt, "rev-parse", "rg/release-x")).toBe(c.C);
      expect(git(c.newWt, "branch", "--show-current")).toBe("rg/release-x");
      expect(installed(c)).toHaveLength(1);
      expect(installed(c)[0]).toContain(c.newWt);
    });
    test("a candidate with --resume <commit> is cut at that commit, when it is on origin/main", () => {
      const c = cut();
      const r = loneRun(c, ["--version", "1.2.4-rc.0", "--resume", c.B]);
      expect(r.err).toBe("");
      expect(git(c.wt, "rev-parse", "rg/release-x")).toBe(c.B);
    });
    test("a final is cut at the newest candidate tag by N as a number: rc.10, not rc.9", () => {
      const c = cut();
      const r = loneRun(c, ["--version", "1.2.3"]);
      expect(r.err).toBe("");
      expect(git(c.wt, "rev-parse", "rg/release-x")).toBe(c.B);
      expect(git(c.wt, "rev-parse", "rg/release-x")).not.toBe(c.A);
    });
    test("a CUT_BASE and a BASE left in the environment change nothing", () => {
      const c = cut();
      const r = loneRun(c, ["--version", "1.2.4-rc.0"], { CUT_BASE: c.A, BASE: c.A });
      expect(r.err).toBe("");
      expect(git(c.wt, "rev-parse", "rg/release-x")).toBe(c.C);
      const d = cut();
      loneRun(d, ["--version", "1.2.3"], { CUT_BASE: d.A, BASE: "origin/main" });
      expect(git(d.wt, "rev-parse", "rg/release-x")).toBe(d.B);
    });
  });

  describe("a lane worker: WT is its own linked worktree", () => {
    test("a candidate with no --resume cuts no branch, and installs when WT is clean, on BRANCH and level with origin/main", () => {
      const c = cut();
      git(c.lane, "branch", "-m", "rg/release-x");
      const before = branches(c);
      const r = laneRun(c, ["--version", "1.2.4-rc.0"]);
      expect(r.err).toBe("");
      expect(r.code).toBe(0);
      expect(branches(c)).toBe(before);
      expect(git(c.lane, "rev-parse", "HEAD")).toBe(c.C);
      expect(c.lines().filter((l) => /^git (switch|checkout)/.test(l))).toEqual([]);
      expect(installed(c)).toHaveLength(1);
      expect(installed(c)[0]).toContain(c.lane);
    });
    test("a candidate with --resume <commit> switches to a new BRANCH at that commit", () => {
      const c = cut();
      const r = laneRun(c, ["--version", "1.2.4-rc.0", "--resume", c.B]);
      expect(r.err).toBe("");
      expect(git(c.lane, "branch", "--show-current")).toBe("rg/release-x");
      expect(git(c.lane, "rev-parse", "HEAD")).toBe(c.B);
      expect(installed(c)).toHaveLength(1);
    });
    test("a final switches to a new BRANCH at the newest candidate tag", () => {
      const c = cut();
      const r = laneRun(c, ["--version", "1.2.3"], { CUT_BASE: c.A });
      expect(r.err).toBe("");
      expect(git(c.lane, "branch", "--show-current")).toBe("rg/release-x");
      expect(git(c.lane, "rev-parse", "HEAD")).toBe(c.B);
      expect(git(c.wt, "rev-parse", "w/2-y")).toBe(c.C);
      expect(installed(c)).toHaveLength(1);
    });
  });

  describe("every refusal reads UNMEASURED, exits 1 and leaves no branch", () => {
    const refused = (c: Cut, r: { code: number | null; err: string }, why: RegExp) => {
      expect(r.err).toContain("UNMEASURED:");
      expect(r.err).toMatch(why);
      expect(r.code).toBe(1);
      expect(branches(c)).not.toContain("rg/release-x");
      expect(installed(c)).toEqual([]);
    };
    test("a --resume commit that is not on origin/main", () => {
      const c = cut();
      git(c.wt, "switch", "-q", "-c", "side", "origin/main");
      write(join(c.wt, "side.txt"), "s");
      git(c.wt, "add", "-A");
      git(c.wt, "commit", "-q", "-m", "side");
      const side = git(c.wt, "rev-parse", "HEAD");
      git(c.wt, "switch", "-q", "w/1-x");
      refused(c, loneRun(c, ["--version", "1.2.4-rc.0", "--resume", side]), /ancestor of origin\/main/);
      expect(existsSync(c.newWt)).toBe(false);
      refused(c, laneRun(c, ["--version", "1.2.4-rc.0", "--resume", side]), /ancestor of origin\/main/);
    });
    test("--resume on a final", () => {
      const c = cut();
      refused(c, loneRun(c, ["--version", "1.2.3", "--resume", c.B]), /--resume/);
      expect(existsSync(c.newWt)).toBe(false);
      refused(c, laneRun(c, ["--version", "1.2.3", "--resume", c.B]), /--resume/);
    });
    test("a final with no candidate tag", () => {
      const c = cut();
      refused(c, loneRun(c, ["--version", "4.5.6"]), /no .*rc.* tag/);
      expect(existsSync(c.newWt)).toBe(false);
      refused(c, laneRun(c, ["--version", "4.5.6"]), /no .*rc.* tag/);
    });
    test("a malformed --resume", () => {
      const c = cut();
      refused(c, loneRun(c, ["--version", "1.2.4-rc.0", "--resume", "--detach"]), /--resume/);
      refused(c, loneRun(c, ["--version", "1.2.4-rc.0", "--resume", "deadbeefdeadbeef"]), /--resume/);
    });
    test("a lane worker's candidate whose branch is behind origin/main", () => {
      const c = cut();
      git(c.lane, "branch", "-m", "rg/release-x");
      onMain(c, "d.txt");
      const r = laneRun(c, ["--version", "1.2.4-rc.0"]);
      expect(r.err).toContain("UNMEASURED:");
      expect(r.err).toMatch(/behind origin\/main|level with origin\/main/);
      expect(r.code).toBe(1);
      expect(installed(c)).toEqual([]);
    });
    test("a lane worker's candidate that is not on BRANCH", () => {
      const c = cut(); // the lane is on w/2-y, BRANCH is rg/release-x
      const r = laneRun(c, ["--version", "1.2.4-rc.0"]);
      expect(r.err).toMatch(/UNMEASURED:.*BRANCH/);
      expect(r.code).toBe(1);
    });
    test("a dirty worktree, for a candidate, a resumed candidate and a final", () => {
      const c = cut();
      git(c.lane, "branch", "-m", "rg/release-x");
      write(join(c.lane, "scratch.txt"), "edits");
      const r = laneRun(c, ["--version", "1.2.4-rc.0"]); // on BRANCH itself, so `refused`'s no-new-branch read would see it
      expect(r.err).toMatch(/UNMEASURED:.*(clean|uncommitted)/);
      expect(r.code).toBe(1);
      expect(installed(c)).toEqual([]);
      git(c.lane, "branch", "-m", "w/2-y");
      refused(c, laneRun(c, ["--version", "1.2.4-rc.0", "--resume", c.B]), /clean|uncommitted/);
      refused(c, laneRun(c, ["--version", "1.2.3"]), /clean|uncommitted/);
    });
    test("a WT that is the shared checkout, not a linked worktree", () => {
      const c = cut();
      refused(c, run(c, ["2", "--version", "1.2.3"], { BRANCH: "rg/release-x", WT: c.wt }), /linked worktree/);
    });
    test("a BRANCH that already exists", () => {
      const c = cut();
      refused(c, loneRun(c, ["--version", "1.2.4-rc.0"], { BRANCH: "w/1-x" }), /already exists/);
      expect(existsSync(c.newWt)).toBe(false);
      expect(branches(c)).toContain("w/1-x");
    });
    test("a failed install ends the step with its own words", () => {
      const c = cut();
      const r = loneRun(c, ["--version", "1.2.4-rc.0"], { INSTALL_EXIT: "1" });
      expect(r.err).toContain("UNMEASURED:");
      expect(r.err).toContain("bun install");
      expect(r.code).toBe(1);
    });
  });

  test("the base rule is one exported function the other steps do not restate", () => {
    expect(SRC).toMatch(/export function cutBase\(/);
    expect(SRC).not.toMatch(/process\.env\.(CUT_BASE|BASE)|env\.(CUT_BASE|BASE)\b/);
  });
});

describe("the script's refusals are one constant", () => {
  test("REFUSE_EXIT is declared once, nothing imports a sibling, and a mutant with it 0 stops refusing", () => {
    expect(SRC.match(/export const REFUSE_EXIT = /g)).toHaveLength(1);
    expect(SRC).not.toMatch(/from "\.\.?\//);
    const f = fixture();
    const dir = join(f.root, "mutant0");
    write(join(dir, "release-step.ts"), SRC.replace("export const REFUSE_EXIT = 1;", "export const REFUSE_EXIT = 0;"));
    const bad = ["5", "--version", "7.7.7"]; // no --issue
    expect(run(f, bad).code).toBe(1);
    expect(run(f, bad, {}, join(dir, "release-step.ts")).code).toBe(0);
  });
});

describe("RELEASING.md steps 4, 4b, 5, 6, 8 and 9 name the command, not an inline block (#5012, #5045)", () => {
  const seq = [...GUIDE.matchAll(/```bash\n([\s\S]*?)\n```/g)].map((m) => m[1]).find((b) => b.startsWith("# 0. File the release issue")) as string;
  const step = (id: string): string => {
    const lines = seq.split("\n");
    const start = lines.findIndex((l) => l.startsWith(`# ${id}.`));
    let end = lines.findIndex((l, i) => i > start && /^# \d+[a-z]?\./.test(l));
    if (end === -1) end = lines.length;
    return lines.slice(start, end).join("\n");
  };
  const code = (s: string) => s.split("\n").filter((l) => l.trim() && !l.trimStart().startsWith("#"));

  test("each step's one command line is the script, with the version, and the issue where the step posts", () => {
    expect(code(step("4"))).toEqual(["bun scripts/release-step.ts 4 --version X.Y.Z"]);
    expect(code(step("4b"))).toEqual(["bun scripts/release-step.ts 4b --version X.Y.Z"]);
    expect(code(step("5"))).toEqual(["bun scripts/release-step.ts 5 --version X.Y.Z --issue <step-0 issue>"]);
    expect(code(step("6"))).toEqual(["bun scripts/release-step.ts 6 --version X.Y.Z --issue <step-0 issue>"]);
    expect(code(step("9"))).toEqual(["bun scripts/release-step.ts 9 --version X.Y.Z --pr <release PR>"]);
  });

  test("no step keeps a subshell of its own", () => {
    for (const id of ["4", "4b", "5", "6", "9"]) expect(step(id)).not.toContain("set -euo pipefail");
  });

  test("the guide never calls gh run watch, and the script waits through release-wait --wait-only", () => {
    expect(GUIDE).not.toMatch(/gh run watch "\$RUN"/);
    expect(SRC).toContain('"scripts/release-wait.ts", "--run", run, "--wait-only"');
  });
});
