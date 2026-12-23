/**
 * ADR-046 Amendment A1, decision 4: the run recorder (#5167).
 *
 * A `needs: run` criterion whose spec block carries one `reading: <command>` line
 * is proved by that command, run by the recorder from main's tip, written as
 * `proved-by: run <date> <command>` only on exit 0. The window opens at the first-parent
 * commit that set the line. Every fixture here is a real git repository with a bare
 * `origin`, so the window start and the main-tip refusal are read from git, not faked.
 */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseReadingLine, readSettingCommit, recordReading, RECORDER_IGNORED_ALLOWLIST, type RecordInput } from "../lib/run-recorder";
import { decomposedBody } from "../lib/issue-decomposition";
import { flipCheckboxes, withProofLine } from "../scripts/sync-sc-status";

setDefaultTimeout(60_000);

const SCRIPT = join(import.meta.dir, "..", "scripts", "run-recorder.ts");
const SPEC = "specs/FIXTURE-SPEC.md";

function specWith(readingLines: readonly string[], needs = "run", extra: readonly string[] = []): string {
  return [
    "---",
    "doc-type: spec",
    "---",
    "",
    "## Success Criteria",
    "",
    "- [ ] RR-1: the walk-through drives a real issue through every lane",
    `      needs: ${needs}`,
    ...readingLines.map(l => `      ${l}`),
    ...extra,
    "      proved-by:",
    "- [ ] RR-2: an unrelated criterion",
    "      needs: test",
    "      proved-by:",
    "",
  ].join("\n");
}

let root: string;
let n = 0;

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout.trim();
}

function commit(cwd: string, message: string, when?: string): string {
  git(cwd, "add", "-A");
  const env = when ? { ...process.env, GIT_AUTHOR_DATE: when, GIT_COMMITTER_DATE: when } : process.env;
  const r = spawnSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "commit", "-q", "-m", message], { encoding: "utf8", env });
  if (r.status !== 0) throw new Error(`commit failed: ${r.stderr}`);
  return git(cwd, "rev-parse", "HEAD");
}

/** A work clone of a fresh bare origin whose main holds `spec`; returns the clone's path. */
function fixture(spec: string): { work: string; origin: string; first: string } {
  const dir = join(root, `fx-${n++}`);
  const origin = join(dir, "origin.git");
  const work = join(dir, "work");
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "--bare", "-b", "main", origin);
  git(dir, "init", "-q", "-b", "main", work);
  git(work, "remote", "add", "origin", origin);
  mkdirSync(join(work, "specs"), { recursive: true });
  writeFileSync(join(work, SPEC), spec);
  const first = commit(work, "add spec", "2026-12-01T10:00:00Z");
  git(work, "push", "-q", "origin", "main");
  return { work, origin, first };
}

/** Changes the spec and pushes; returns the commit. */
function edit(work: string, spec: string, message: string, when: string): string {
  writeFileSync(join(work, SPEC), spec);
  const sha = commit(work, message, when);
  git(work, "push", "-q", "origin", "main");
  return sha;
}

function input(work: string, over: Partial<RecordInput> = {}): RecordInput {
  const specsDir = join(work, "specs");
  return {
    root: work,
    spec: SPEC,
    id: "RR-1",
    now: new Date("2026-12-22T12:00:00Z"),
    date: "2026-12-22",
    writer: withProofLine,
    flip: (id, proof) => flipCheckboxes("FIXTURE-SPEC.md", [id], specsDir, false, new Map([[id, proof]])),
    ...over,
  };
}

function cli(work: string, ...args: string[]): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync("bun", [SCRIPT, ...args], { cwd: work, encoding: "utf8" });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "rungate-run-recorder-"));
});
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("the spec-line parser", () => {
  test("reads the command as the rest of the one reading: line", () => {
    const r = parseReadingLine(specWith(["reading: bun scripts/walk.ts --real: yes  "]), "RR-1");
    expect(r).toEqual({ command: "bun scripts/walk.ts --real: yes", raw: "      reading: bun scripts/walk.ts --real: yes  " });
  });

  test("refuses a criterion that is not in the spec", () => {
    const r = parseReadingLine(specWith(["reading: true"]), "RR-9");
    expect("refusal" in r && r.refusal).toContain("RR-9 is not an unticked criterion");
  });

  test("refuses a criterion that is not needs: run", () => {
    const r = parseReadingLine(specWith(["reading: true"], "test"), "RR-1");
    expect("refusal" in r && r.refusal).toContain("needs: test");
  });

  test("refuses a block with no reading: line, and one with two", () => {
    const none = parseReadingLine(specWith([]), "RR-1");
    expect("refusal" in none && none.refusal).toContain("no `reading:` line");
    const two = parseReadingLine(specWith(["reading: true", "reading: false"]), "RR-1");
    expect("refusal" in two && two.refusal).toContain("2 `reading:` lines");
  });

  test("refuses an empty command", () => {
    const r = parseReadingLine(specWith(["reading:   "]), "RR-1");
    expect("refusal" in r && r.refusal).toContain("names no command");
  });

  test("a reading: line below the blank line that ends the block is not the criterion's", () => {
    const text = specWith([]).replace("- [ ] RR-2", "\n      reading: true\n- [ ] RR-2");
    const r = parseReadingLine(text, "RR-1");
    expect("refusal" in r && r.refusal).toContain("no `reading:` line");
  });

  test("refuses a criterion already ticked, or already carrying a proof", () => {
    const ticked = parseReadingLine(specWith(["reading: true"]).replace("- [ ] RR-1", "- [x] RR-1"), "RR-1");
    expect("refusal" in ticked).toBe(true);
    const proved = parseReadingLine(specWith(["reading: true", "proved-by: run 2026-12-01 true"]), "RR-1");
    expect("refusal" in proved && proved.refusal).toContain("already carries");
  });

  test("a blank waiver line refuses, because withProofLine writes nothing beside one; a blank proved-by does not", () => {
    for (const key of ["waived-reason", "waived-by", "waived-until"]) {
      const r = parseReadingLine(specWith(["reading: true", `${key}:`]), "RR-1");
      expect("refusal" in r && r.refusal, key).toContain("already carries");
    }
    expect("refusal" in parseReadingLine(specWith(["reading: true", "proved-by:"]), "RR-1")).toBe(false);
  });
});

describe("the window start, read from git", () => {
  test("it is the first-parent commit that added the line, not a later unrelated commit", () => {
    const fx = fixture(specWith(["reading: true"]));
    writeFileSync(join(fx.work, "other.txt"), "x");
    commit(fx.work, "unrelated", "2026-12-05T10:00:00Z");
    const at = readSettingCommit(fx.work, SPEC, "RR-1", "HEAD");
    expect(at).toEqual({ sha: fx.first, time: new Date("2026-12-01T10:00:00Z") });
  });

  test("a later edit of the same spec that leaves the line alone does not move the window", () => {
    const fx = fixture(specWith(["reading: true"]));
    edit(fx.work, specWith(["reading: true"]).replace("an unrelated criterion", "an unrelated criterion, reworded"), "reword RR-2", "2026-12-06T10:00:00Z");
    const at = readSettingCommit(fx.work, SPEC, "RR-1", "HEAD");
    expect("sha" in at && at.sha).toBe(fx.first);
  });

  test("any change to the line's text moves it to the commit that changed it", () => {
    const fx = fixture(specWith(["reading: true"]));
    const changed = edit(fx.work, specWith(["reading: true --quiet"]), "edit the command", "2026-12-10T10:00:00Z");
    const at = readSettingCommit(fx.work, SPEC, "RR-1", "HEAD");
    expect("sha" in at && at.sha).toBe(changed);
  });

  test("whitespace alone counts as a change", () => {
    const fx = fixture(specWith(["reading: true"]));
    const changed = edit(fx.work, specWith(["reading: true "]), "trailing space", "2026-12-11T10:00:00Z");
    const at = readSettingCommit(fx.work, SPEC, "RR-1", "HEAD");
    expect("sha" in at && at.sha).toBe(changed);
  });

  test("a CRLF-to-LF change of the line alone moves the window", () => {
    const crlf = specWith(["reading: true"]).replace(/\n/g, "\r\n");
    const fx = fixture(crlf);
    const changed = edit(fx.work, specWith(["reading: true"]), "CRLF to LF", "2026-12-14T10:00:00Z");
    const at = readSettingCommit(fx.work, SPEC, "RR-1", "HEAD");
    expect("sha" in at && at.sha).toBe(changed);
  });

  test("a line changed and changed back is set by the newest commit that set it", () => {
    const fx = fixture(specWith(["reading: true"]));
    edit(fx.work, specWith(["reading: false"]), "break", "2026-12-10T10:00:00Z");
    const back = edit(fx.work, specWith(["reading: true"]), "restore", "2026-12-12T10:00:00Z");
    const at = readSettingCommit(fx.work, SPEC, "RR-1", "HEAD");
    expect("sha" in at && at.sha).toBe(back);
  });

  test("a move of the spec file moves the window", () => {
    const fx = fixture(specWith(["reading: true"]));
    mkdirSync(join(fx.work, "specs", "sub"), { recursive: true });
    renameSync(join(fx.work, SPEC), join(fx.work, "specs", "sub", "FIXTURE-SPEC.md"));
    const moved = commit(fx.work, "move the spec", "2026-12-13T10:00:00Z");
    const at = readSettingCommit(fx.work, "specs/sub/FIXTURE-SPEC.md", "RR-1", "HEAD");
    expect("sha" in at && at.sha).toBe(moved);
  });

  test("a change merged with --no-ff is set by the merge commit on the first-parent line", () => {
    const fx = fixture(specWith(["reading: true"]));
    git(fx.work, "checkout", "-q", "-b", "side");
    writeFileSync(join(fx.work, SPEC), specWith(["reading: true --side"]));
    commit(fx.work, "side edit", "2026-12-14T10:00:00Z");
    git(fx.work, "checkout", "-q", "main");
    git(fx.work, "-c", "user.name=t", "-c", "user.email=t@t", "merge", "--no-ff", "-q", "-m", "merge side", "side");
    const merge = git(fx.work, "rev-parse", "HEAD");
    const at = readSettingCommit(fx.work, SPEC, "RR-1", "HEAD");
    expect("sha" in at && at.sha).toBe(merge);
  });

  test("refuses on a shallow clone, where the setting commit may be past the cut", () => {
    const fx = fixture(specWith(["reading: true"]));
    edit(fx.work, specWith(["reading: true "]), "second", "2026-12-02T10:00:00Z");
    const shallow = join(root, `shallow-${n++}`);
    spawnSync("git", ["clone", "-q", "--depth", "1", `file://${fx.origin}`, shallow], { encoding: "utf8" });
    const at = readSettingCommit(shallow, SPEC, "RR-1", "HEAD");
    expect("refusal" in at && at.refusal).toContain("shallow");
  });
});

describe("recording", () => {
  test("a command that exits 0 ticks the criterion and writes proved-by: run <date> <command>", () => {
    const fx = fixture(specWith(["reading: true"]));
    const done = recordReading(input(fx.work));
    expect(done).toEqual({ proof: "run 2026-12-22 true", setBy: fx.first });
    const text = readFileSync(join(fx.work, SPEC), "utf8");
    expect(text).toContain("- [x] RR-1:");
    expect(text).toContain("      proved-by: run 2026-12-22 true");
    expect(text.match(/proved-by:/g)).toHaveLength(2); // RR-1 carries one proof (the template blank is filled, not duplicated); RR-2 keeps its blank
    expect(text).toContain("      reading: true");
    expect(text).toContain("- [ ] RR-2:");
  });

  test("a command that exits non-zero writes nothing", () => {
    const fx = fixture(specWith(["reading: exit 3"]));
    const before = readFileSync(join(fx.work, SPEC), "utf8");
    const done = recordReading(input(fx.work));
    expect("refusal" in done && done.refusal).toContain("exited 3");
    expect(readFileSync(join(fx.work, SPEC), "utf8")).toBe(before);
  });

  test("the recorder runs the command itself, from the checkout root", () => {
    const fx = fixture(specWith(["reading: touch ran.marker"]));
    expect(existsSync(join(fx.work, "ran.marker"))).toBe(false);
    const done = recordReading(input(fx.work));
    expect("proof" in done).toBe(true);
    expect(existsSync(join(fx.work, "ran.marker"))).toBe(true);
  });

  test("a refusal before the run never runs the command", () => {
    const fx = fixture(specWith(["reading: touch ran.marker"]));
    const done = recordReading(input(fx.work, { now: new Date("2026-11-01T00:00:00Z") }));
    expect("refusal" in done && done.refusal).toContain("before the window opened");
    expect(existsSync(join(fx.work, "ran.marker"))).toBe(false);
  });

  test("refuses a checkout that is behind main's tip, and never runs the command", () => {
    const fx = fixture(specWith(["reading: touch ran.marker"]));
    const other = join(root, `other-${n++}`);
    spawnSync("git", ["clone", "-q", fx.origin, other], { encoding: "utf8" });
    writeFileSync(join(other, "later.txt"), "x");
    commit(other, "later work", "2026-12-15T10:00:00Z");
    git(other, "push", "-q", "origin", "main");
    const done = recordReading(input(fx.work));
    expect("refusal" in done && done.refusal).toContain("is not main's tip");
    expect(existsSync(join(fx.work, "ran.marker"))).toBe(false);
  });

  test("refuses when the working copy of the spec differs from main's, so an uncommitted edit of the command is never run", () => {
    const fx = fixture(specWith(["reading: true"]));
    writeFileSync(join(fx.work, SPEC), specWith(["reading: touch ran.marker"]));
    const done = recordReading(input(fx.work));
    expect("refusal" in done && done.refusal).toContain("differs from main's");
    expect(existsSync(join(fx.work, "ran.marker"))).toBe(false);
  });

  test("refuses a checkout whose other files differ from main's, tracked or untracked, so the command never reads a doctored tree", () => {
    const fx = fixture(specWith(["reading: touch ran.marker"]));
    writeFileSync(join(fx.work, "walk.test.ts"), "tracked");
    commit(fx.work, "tracked file", "2026-12-02T10:00:00Z");
    git(fx.work, "push", "-q", "origin", "main");
    writeFileSync(join(fx.work, "walk.test.ts"), "doctored to pass");
    const tracked = recordReading(input(fx.work));
    expect("refusal" in tracked && tracked.refusal).toContain("the checkout differs from main's tip");
    git(fx.work, "checkout", "--", "walk.test.ts");
    writeFileSync(join(fx.work, "extra.ts"), "untracked");
    const untracked = recordReading(input(fx.work));
    expect("refusal" in untracked && untracked.refusal).toContain("the checkout differs from main's tip");
    expect(existsSync(join(fx.work, "ran.marker"))).toBe(false);
  });

  function ignoring(spec: string, rules: string): ReturnType<typeof fixture> {
    const fx = fixture(spec);
    writeFileSync(join(fx.work, ".gitignore"), rules);
    commit(fx.work, "ignore rules", "2026-12-02T10:00:00Z");
    git(fx.work, "push", "-q", "origin", "main");
    return fx;
  }

  test("an ignored entry the allowlist does not name refuses, and the command never runs", () => {
    const fx = ignoring(specWith(["reading: touch ran.marker"]), "secret.cfg\nnode_modules/\n");
    writeFileSync(join(fx.work, "secret.cfg"), "edited so the reading passes");
    const done = recordReading(input(fx.work));
    expect("refusal" in done && done.refusal).toContain("ignored file secret.cfg");
    expect(existsSync(join(fx.work, "ran.marker"))).toBe(false);
  });

  test("an ignored directory outside the allowlist refuses, and so does a node_modules lookalike", () => {
    const fx = ignoring(specWith(["reading: touch ran.marker"]), "build/\nnode_modules_old/\nnode_modules/\n");
    mkdirSync(join(fx.work, "build"), { recursive: true });
    writeFileSync(join(fx.work, "build", "x.js"), "out");
    const dir = recordReading(input(fx.work));
    expect("refusal" in dir && dir.refusal).toContain("ignored file build/x.js");
    rmSync(join(fx.work, "build"), { recursive: true });
    mkdirSync(join(fx.work, "node_modules_old"), { recursive: true });
    writeFileSync(join(fx.work, "node_modules_old", "x.js"), "out");
    const look = recordReading(input(fx.work));
    expect("refusal" in look && look.refusal).toContain("ignored file node_modules_old/x.js");
    expect(existsSync(join(fx.work, "ran.marker"))).toBe(false);
  });

  test("ignored entries that are all on the allowlist, node_modules/ among them, do not refuse", () => {
    const fx = ignoring(specWith(["reading: touch ran.marker"]), "node_modules/\n");
    mkdirSync(join(fx.work, "node_modules", "dep"), { recursive: true });
    writeFileSync(join(fx.work, "node_modules", "dep", "x.js"), "dep");
    const done = recordReading(input(fx.work));
    expect("refusal" in done).toBe(false);
    expect(existsSync(join(fx.work, "ran.marker"))).toBe(true);
  });

  test("a node_modules/ nested in a workspace package is on the allowlist too", () => {
    const fx = ignoring(specWith(["reading: touch ran.marker"]), "node_modules/\n");
    mkdirSync(join(fx.work, "packages", "a", "node_modules"), { recursive: true });
    writeFileSync(join(fx.work, "packages", "a", "node_modules", "x.js"), "dep");
    const done = recordReading(input(fx.work));
    expect("refusal" in done).toBe(false);
  });

  test("an allowlisted entry beside one that is not still refuses, and the allowlist is a declared list", () => {
    expect(RECORDER_IGNORED_ALLOWLIST).toContain("node_modules/");
    const fx = ignoring(specWith(["reading: touch ran.marker"]), "secret.cfg\nnode_modules/\n");
    mkdirSync(join(fx.work, "node_modules"), { recursive: true });
    writeFileSync(join(fx.work, "node_modules", "x.js"), "dep");
    writeFileSync(join(fx.work, "secret.cfg"), "ignored");
    const done = recordReading(input(fx.work));
    expect("refusal" in done && done.refusal).toContain("ignored file secret.cfg");
  });

  test("a reading that rewrites another tracked file writes no proof", () => {
    const fx = fixture(specWith(["reading: echo doctored > walk.test.ts"]));
    writeFileSync(join(fx.work, "walk.test.ts"), "original");
    commit(fx.work, "tracked file", "2026-12-02T10:00:00Z");
    git(fx.work, "push", "-q", "origin", "main");
    const done = recordReading(input(fx.work));
    expect("refusal" in done && done.refusal).toContain("changed a tracked file");
    expect("refusal" in done && done.refusal).toContain("walk.test.ts");
  });

  test("a reading that rewrites the spec writes no proof", () => {
    const fx = fixture(specWith(["reading: sed -i s/an.unrelated/a.changed/ specs/FIXTURE-SPEC.md"]));
    const done = recordReading(input(fx.work));
    expect("refusal" in done && done.refusal).toContain("changed specs/FIXTURE-SPEC.md");
    expect(readFileSync(join(fx.work, SPEC), "utf8")).not.toContain("proved-by: run");
  });

  test("a spec deleted from the working tree is a refusal, not a crash", () => {
    const fx = fixture(specWith(["reading: true"]));
    rmSync(join(fx.work, SPEC));
    const done = recordReading(input(fx.work));
    expect("refusal" in done && done.refusal).toContain("differs from");
  });

  test("refuses when main's tip cannot be read", () => {
    const fx = fixture(specWith(["reading: true"]));
    git(fx.work, "remote", "set-url", "origin", join(root, "no-such-origin.git"));
    const done = recordReading(input(fx.work));
    expect("refusal" in done && done.refusal).toContain("UNMEASURED");
  });

  test("the window is the edit: a command edited after the last tip read starts a new window the clock must clear", () => {
    const fx = fixture(specWith(["reading: true"]));
    edit(fx.work, specWith(["reading: true --edited"]), "edit", "2026-12-20T10:00:00Z");
    const early = recordReading(input(fx.work, { now: new Date("2026-12-19T00:00:00Z") }));
    expect("refusal" in early && early.refusal).toContain("before the window opened");
    const later = recordReading(input(fx.work, { now: new Date("2026-12-22T00:00:00Z") }));
    expect("proof" in later && later.proof).toBe("run 2026-12-22 true --edited");
  });

  test("a criterion that already carries a proof is refused, not overwritten", () => {
    const fx = fixture(specWith(["reading: true", "proved-by: run 2026-12-01 true"]));
    const done = recordReading(input(fx.work));
    expect("refusal" in done && done.refusal).toContain("already carries");
  });
});

describe("the command line", () => {
  test("a clean run records the proof and says so", () => {
    const fx = fixture(specWith(["reading: true"]));
    const r = cli(fx.work, "--spec", SPEC, "--criterion", "RR-1");
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("recorded RR-1: proved-by: run ");
    expect(readFileSync(join(fx.work, SPEC), "utf8")).toMatch(/proved-by: run \d{4}-\d{2}-\d{2} true/);
    // UTC-INTENTIONAL: the recorder dates a proof in UTC, the clock its window is compared on.
    expect(readFileSync(join(fx.work, SPEC), "utf8")).toContain(`proved-by: run ${new Date().toISOString().slice(0, 10)} true`);
  });

  test("a failing reading exits non-zero and leaves the spec as it was", () => {
    const fx = fixture(specWith(["reading: false"]));
    const before = readFileSync(join(fx.work, SPEC), "utf8");
    const r = cli(fx.work, "--spec", SPEC, "--criterion", "RR-1");
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("not recorded");
    expect(readFileSync(join(fx.work, SPEC), "utf8")).toBe(before);
  });

  test("a command from the caller is refused, and so is an exit code, and nothing runs or is written", () => {
    const fx = fixture(specWith(["reading: false"]));
    const before = readFileSync(join(fx.work, SPEC), "utf8");
    for (const extra of [["--command", "touch ran.marker"], ["--cmd", "true"], ["--exit-code", "0"], ["--exit", "0"], ["--status", "0"]]) {
      const r = cli(fx.work, "--spec", SPEC, "--criterion", "RR-1", ...extra);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("takes no command and no exit code from its caller");
    }
    expect(existsSync(join(fx.work, "ran.marker"))).toBe(false);
    expect(readFileSync(join(fx.work, SPEC), "utf8")).toBe(before);
  });

  test("an unknown flag and a missing --spec or --criterion are refused", () => {
    const fx = fixture(specWith(["reading: true"]));
    expect(cli(fx.work, "--spec", SPEC, "--criterion", "RR-1", "--bogus", "1").status).toBe(1);
    expect(cli(fx.work, "--criterion", "RR-1").stderr).toContain("--spec");
    expect(cli(fx.work, "--spec", SPEC).stderr).toContain("--criterion");
  });
});

describe("the issue message names the recorder", () => {
  test("a needs: run criterion the pre-PR check does not read is sent to run-recorder, not told no tool exists", () => {
    const row = { criterion: "RR-1", outcome: "o", files: ["lib/a.ts"], milestone: null, blockedBy: [], line: 3 };
    const body = decomposedBody(row, "## Criteria this serves", "docs/adr/ADR-046.md", "run");
    expect(body).toContain("bun scripts/run-recorder.ts --spec <the spec file> --criterion RR-1");
    expect(body).toContain("`reading: <command>`");
    expect(body).toContain("never hand-write that line");
    expect(body).not.toContain("pre-pr-evidence-reading");
  });
});
