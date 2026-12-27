/**
 * #827: the harness is a fixed point of its own generator.
 *
 * The property, stated once: run `scaffold . --fix` on a clean checkout of
 * this repository and NO tracked file changes. Run it a second time and
 * nothing changes either. Those are two different claims and this file
 * asserts them separately — a generator that converges in one application
 * satisfies the second and fails the first, which is exactly the state main
 * was in when #827 was filed, and a single assertion cannot tell them apart.
 *
 * ## Why this is not a per-file assertion
 *
 * #827 named five drifting files. Four of them were main being one
 * application stale and one was a generator that could never converge. A
 * suite with five per-file cases goes green the moment somebody commits the
 * generator's output, and says nothing about the sixth file that drifts next
 * month. The property is `git status --porcelain` being empty, over the whole
 * tree, with no file list anywhere in this file for a fix to be written
 * against.
 *
 * ## Why the fixture has an origin remote
 *
 * #827's own reproduction recipe was `git archive origin/main` into an empty
 * directory followed by `git init`, which produces a repository with NO
 * `origin` remote. `scan.repoUrl` is `git remote get-url origin`, so the
 * export answered `""`, and AGENTS.md's repo line became the TODO comment
 * that the issue reported as its headline defect — "the only destructive
 * one". It was the recipe. Measured both ways one command apart: with a
 * remote the repo URL is preserved and only `updated:` moves.
 *
 * So the remote is read off the real repository and set on the export, and
 * a repository with no remote to copy is UNMEASURED rather than a tree that
 * quietly reproduces the confound. A fixture that manufactures the defect it
 * reports is worse than no fixture.
 *
 * Related: `.claude/rules/checks-must-be-able-to-fail.md`.
 */
import { test, expect, describe, beforeAll, afterAll } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, cpSync, existsSync, readFileSync, writeFileSync, symlinkSync } from "fs";
import { dirname, join } from "path";
import { tmpdir } from "os";
import { generateAgentsMd } from "../lib/generators/agents-md";
import { decideOwnedWrite } from "../lib/scaffold/owned-files";
import { mockProjectScan } from "../lib/generators/types";
import { readScannedFilesLine, scannedFilesLine } from "../lib/generators/code-map";
import { sourceFiles } from "../lib/route-scan";
import { runScaffoldWriteSteps } from "../lib/scaffold/write-steps";
import { injectEnvironmentSection } from "../lib/scaffold/steps";

const ROOT = join(import.meta.dir, "..");

/**
 * AC-5's failure message (#4290). `CODE-MAP.md` is the one step the tree expects
 * deferred. It is NOT deferred when its committed `scanned-files:` line differs
 * from the tree's, because `lib/scaffold/steps.ts` (#3769) regenerates a map that
 * describes another file set. That is a stale map, and its repair is a command,
 * so the message says so; any other deferral keeps the original wording.
 */
export function mapStaleForFileSet(root: string): boolean {
  const mapPath = join(root, "CODE-MAP.md");
  const committed = existsSync(mapPath) ? readScannedFilesLine(readFileSync(mapPath, "utf-8")) : null;
  return committed !== scannedFilesLine(sourceFiles(root));
}

export function deferredStepMessage(deferred: string[], mapStale: boolean): string {
  const newDeferral =
    `the scaffold deferred a step on freshness grounds that this case does not know about. A ` +
    `deferred step is UNMEASURED, not clean: AC-2 cannot see drift in output that was never ` +
    `regenerated. Either make the step run, or record it here with the reason.`;
  const staleMap = !deferred.includes("CODE-MAP.md") && mapStale;
  if (!staleMap) return newDeferral;
  const stale =
    `CODE-MAP.md is stale for this file set: its committed \`scanned-files:\` line differs from ` +
    `the tree's, so the scaffold regenerated it instead of deferring it. The step ran; the ` +
    `committed map is what is out of date (a PR that adds or deletes source files does this). ` +
    `Repair: \`bun bin/rungate.ts generate-code-map .\`, then commit CODE-MAP.md.`;
  const others = deferred.filter(d => d !== "CODE-MAP.md");
  return others.length > 0 ? `${stale}\n\nALSO: ${newDeferral} (deferred: ${others.join(", ")})` : stale;
}

/** `git -C cwd <args>`, as text. `null` means the command failed. */
function git(cwd: string, args: string[]): string | null {
  const r = Bun.spawnSync(["git", "-C", cwd, ...args], { timeout: 60_000 });
  if (r.exitCode !== 0) return null;
  return r.stdout.toString();
}

export interface FixedPointReading {
  /**
   * Whether the comparison happened at all. An instrument that could not run
   * reports UNMEASURED and the caller FAILS on it — `0`, `[]` and silence are
   * indistinguishable from a clean tree, and the whole subject of #827 is a
   * run whose output nothing was reading.
   */
  reading: "MEASURED" | "UNMEASURED";
  unmeasuredReasons: string[];
  /** Tracked files copied into the export. A floor, read before any drift. */
  examined: number;
  /** Paths `git status --porcelain` reported after the FIRST application. */
  run1: string[];
  /** …and after the second, with the first's output committed in between. */
  run2: string[];
  /**
   * Files whose committed frontmatter declares `scanned-at-sha:` — a value
   * derived from the repository's own HEAD, which a copy under a different
   * HEAD cannot reproduce. Excluded from `run1`/`run2` and reported by name
   * with the witness asserted, so the exclusion is a measured property of the
   * file rather than a list somebody maintains.
   */
  incomparable: string[];
  /** Steps the scaffold reported as deferred because its output looked fresh. */
  deferred: string[];
  /** The export's committed CODE-MAP.md describes another file set than the export's tree (#4290). */
  mapStale: boolean;
  /** The scaffold's own action log, for the deferral reading and for failures. */
  log: string;
  /** The bytes that differ, so a reader can classify the drift rather than guess. */
  diff: string;
}

const UNREADABLE: Omit<FixedPointReading, "unmeasuredReasons"> = {
  reading: "UNMEASURED",
  examined: 0,
  run1: [],
  run2: [],
  incomparable: [],
  deferred: [],
  mapStale: false,
  log: "",
  diff: "",
};

/** The frontmatter block of `content`, or `""` when it has none. */
function frontmatterOf(content: string): string {
  return content.match(/^---\n([\s\S]*?)\n---\n/)?.[1] ?? "";
}

/** Paths in `git status --porcelain` output. */
function porcelainPaths(out: string): string[] {
  return out
    .split("\n")
    .filter(l => l.trim().length > 0)
    .map(l => l.slice(3).trim())
    .sort();
}

/**
 * Export this repository's tracked WORKING TREE into `work`, give it the real
 * repository's origin remote, and apply the generator twice.
 *
 * The working tree rather than `HEAD` on purpose: the claim is about the tree
 * you are standing in, so an uncommitted change to a generator is measured by
 * the same run that would catch a stale committed file.
 */
export function fixedPointReading(root: string, work: string): FixedPointReading {
  const reasons: string[] = [];

  const listed = git(root, ["ls-files", "-z"]);
  if (listed === null) return { ...UNREADABLE, unmeasuredReasons: ["`git ls-files` failed — the export has no file list"] };
  const tracked = listed.split("\0").filter(p => p.length > 0);
  if (tracked.length === 0) return { ...UNREADABLE, unmeasuredReasons: ["`git ls-files` returned nothing — there is no tree to compare"] };

  const tree = join(work, "tree");
  mkdirSync(tree, { recursive: true });
  let examined = 0;
  for (const rel of tracked) {
    const from = join(root, rel);
    // A tracked file deleted in the working tree is not a copy failure; the
    // export is the working tree, and `git status` will not report it either.
    if (!existsSync(from)) continue;
    mkdirSync(dirname(join(tree, rel)), { recursive: true });
    cpSync(from, join(tree, rel));
    examined++;
  }

  // The generator imports from node_modules; a run that cannot resolve its
  // imports exits non-zero, which the refusal below reports rather than
  // letting an aborted run read as a tree with no drift.
  symlinkSync(join(root, "node_modules"), join(tree, "node_modules"));

  const remote = git(root, ["remote", "get-url", "origin"])?.trim();
  if (!remote) {
    return {
      ...UNREADABLE,
      examined,
      unmeasuredReasons: [
        "the repository under test has no `origin` remote, so the export cannot be given one — " +
        "and an export with no remote reproduces #827's recipe confound instead of measuring the generator",
      ],
    };
  }

  if (
    git(tree, ["init", "-q"]) === null ||
    git(tree, ["add", "-A"]) === null ||
    git(tree, ["-c", "user.email=fixed-point@test", "-c", "user.name=fixed-point", "-c", "core.hooksPath=/dev/null", "commit", "-qm", "export"]) === null ||
    git(tree, ["remote", "add", "origin", remote]) === null
  ) {
    return { ...UNREADABLE, examined, unmeasuredReasons: ["the export could not be made into a git repository with a remote"] };
  }

  const incomparable = tracked
    .filter(rel => existsSync(join(root, rel)))
    .filter(rel => /^scanned-at-sha:/m.test(frontmatterOf(readFileSync(join(root, rel), "utf-8"))))
    .sort();

  // The scaffold reaches `gh auth token` (`ghAuthToken()`, lib/github.ts). A stub gh first on the run's
  // PATH answers "not logged in", as the live-login preload's refusal text asks, so the run reads no
  // operator login and the preload records no call. The stub lives beside the export, not in it.
  const stubDir = join(work, "stub-bin");
  mkdirSync(stubDir, { recursive: true });
  writeFileSync(join(stubDir, "gh"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const env = { ...process.env, PATH: `${stubDir}:${process.env.PATH ?? ""}` };

  const apply = (): { drift: string[] | null; diff: string; log: string } => {
    const r = Bun.spawnSync(["bun", join(tree, "bin", "rungate.ts"), "scaffold", ".", "--fix"], {
      cwd: tree,
      env,
      timeout: 300_000,
    });
    const log = r.stdout.toString() + r.stderr.toString();
    if (r.exitCode !== 0) return { drift: null, diff: "", log };
    const status = git(tree, ["status", "--porcelain"]);
    if (status === null) return { drift: null, diff: "", log };
    const drift = porcelainPaths(status).filter(p => !incomparable.includes(p));
    // The paths alone cannot tell a stale file from a non-deterministic one,
    // and those have different fixes. Carry the bytes that differ.
    const diff = drift.length === 0 ? "" : (git(tree, ["diff", "--", ...drift]) ?? "(the diff could not be read)");
    return { drift, diff, log };
  };

  // Read from the export, before the scaffold touches it: the working tree can hold untracked
  // files the export does not.
  const mapStale = mapStaleForFileSet(tree);
  const first = apply();
  if (first.drift === null) {
    return { ...UNREADABLE, examined, incomparable, unmeasuredReasons: ["the first `scaffold . --fix` did not complete"], log: first.log };
  }

  // Commit whatever the first run produced, so the second run measures
  // convergence rather than re-reporting the first run's own output.
  if (
    git(tree, ["add", "-A"]) === null ||
    (first.drift.length + porcelainPaths(git(tree, ["status", "--porcelain"]) ?? "").length > 0 &&
      git(tree, ["-c", "user.email=fixed-point@test", "-c", "user.name=fixed-point", "-c", "core.hooksPath=/dev/null", "commit", "-qm", "run1"]) === null)
  ) {
    return { ...UNREADABLE, examined, incomparable, unmeasuredReasons: ["the first run's output could not be committed"], log: first.log };
  }

  const second = apply();
  if (second.drift === null) {
    return { ...UNREADABLE, examined, incomparable, unmeasuredReasons: ["the second `scaffold . --fix` did not complete"], log: first.log + second.log };
  }

  const deferred = [...first.log.matchAll(/^\s*SKIP: (\S+) \(.*still fresh\)/gm)].map(m => m[1]).sort();

  return {
    reading: "MEASURED",
    unmeasuredReasons: [],
    examined,
    run1: first.drift,
    run2: second.drift,
    incomparable,
    deferred,
    mapStale,
    log: first.log + second.log,
    diff: first.diff + second.diff,
  };
}

describe("#827: the harness is a fixed point of its own generator", () => {
  const work = mkdtempSync(join(tmpdir(), "harness-fixed-point-"));
  let r: FixedPointReading;
  // Taken in a beforeAll, not while bun collects the file: the preload charges a call made at load to
  // the file bun ran before this one (#5016), and a call made here is charged to this file.
  beforeAll(() => {
    try {
      r = fixedPointReading(ROOT, work);
    } finally {
      // Nothing below reads the export again; the reading carries everything.
      rmSync(work, { recursive: true, force: true });
    }
  }, 600_000);

  test("#827 / AC-0: the comparison ran — an instrument that stopped reporting is not a clean tree", () => {
    expect(
      r.unmeasuredReasons,
      `the fixed-point comparison could not be taken. This FAILS rather than skipping: an ` +
      `unmeasured run and a clean tree produce the same empty list, and #827 is an issue about ` +
      `a run nobody was reading.\n${r.log.slice(-4000)}`,
    ).toEqual([]);
    expect(r.reading).toBe("MEASURED");
  });

  test("#827 / AC-1: the export carried the tree — zero files compared is not agreement", () => {
    // A floor, not an equality: the count is a property of the repository and
    // not of this case, and an equality would red on somebody else's merge.
    expect(r.examined).toBeGreaterThan(500);
  });

  test("#827 / AC-2: a clean tree stays clean — `scaffold . --fix` rewrites no tracked file", () => {
    expect(
      r.run1,
      `\`bun bin/rungate.ts scaffold . --fix\` rewrote tracked files on a clean export of this ` +
      `tree, so the repository is not a fixed point of its own generator (#827).\n\n` +
      `For each file, say WHICH of these it is before fixing it — they have different fixes and ` +
      `conflating them empties the diff without making the harness a fixed point:\n` +
      `  1. the generator's output is genuinely newer — the committed file is stale, regenerate ` +
      `and commit it;\n` +
      `  2. the committed file is right and the generator is wrong — fix the generator;\n` +
      `  3. the file is not supposed to be generated here — narrow \`--fix\`;\n` +
      `  4. the difference is a date, a sha or an ordering — that is a determinism defect, and ` +
      `deriving the field from the content (as #827 did for AGENTS.md's \`updated:\`) is the fix, ` +
      `not exempting the file.\n\n${r.diff.slice(0, 20000)}`,
    ).toEqual([]);
  });

  test("#827 / AC-3: the second application is a no-op — the generator converges", () => {
    expect(
      r.run2,
      `a second \`scaffold . --fix\`, with the first run's output committed, rewrote tracked ` +
      `files again. This is a different defect from AC-2: the generator does not converge at ` +
      `all, so committing its output never clears the drift.`,
    ).toEqual([]);
  });

  test("#827 / AC-4: every file held outside the comparison carries its own witness", () => {
    // Not a list anybody maintains. A file is incomparable because its own
    // committed frontmatter declares `scanned-at-sha:` — a value derived from
    // this repository's HEAD, which a copy under a different HEAD cannot
    // reproduce. Delete the field and the file re-enters the comparison.
    for (const rel of r.incomparable) {
      const fm = frontmatterOf(readFileSync(join(ROOT, rel), "utf-8"));
      expect(fm, `${rel} is held outside the fixed-point comparison but declares no \`scanned-at-sha:\``)
        .toMatch(/^scanned-at-sha:/m);
    }
    // The witness has to be reachable, or this loop runs zero times and
    // asserts nothing while reading as a clean result.
    expect(
      r.incomparable,
      "no file in this tree declares `scanned-at-sha:` in its frontmatter any more. That is not " +
      "a failure — it means the exclusion has no subject and this case plus the filter in " +
      "`fixedPointReading` should be deleted rather than left asserting nothing.",
    ).not.toEqual([]);
  });

  test("#827 / AC-5b: nothing in the scan reads a directory in filesystem order", () => {
    // The class CI found and this machine could not: three generated files
    // were a different PERMUTATION on ext4 and on APFS, with byte-identical
    // rows, because the scan renders tables straight from `readdirSync`.
    //
    // BOTH copies of the scan are asserted. `lib/scanner.ts` and
    // `lib/scaffold/steps.ts` carry parallel enumerations — the duplication
    // #829 removed for the spec scan and which is still there for the rest
    // — and fixing one of them is what put this PR's second CI run red with
    // the briefs still unsorted while `specs-routing.md` was clean.
    const helperSrc = readFileSync(join(ROOT, "lib", "readdir-sorted.ts"), "utf-8");
    expect(
      helperSrc,
      "`readdirSorted` no longer sorts, so it is `readdirSync` with extra steps.",
    ).toContain(".sort()");

    for (const rel of ["lib/scanner.ts", "lib/scaffold/steps.ts"]) {
      const src = readFileSync(join(ROOT, rel), "utf-8");
      // Non-empty, and really the scan: a file that failed to load, or that
      // stopped enumerating anything at all, would satisfy the refusal below
      // while reading nothing.
      expect(src, `${rel} no longer enumerates any directory`).toContain("readdirSorted(");
      expect(
        src,
        `${rel} calls \`readdirSync\` directly. Directory enumeration order is the ` +
        `filesystem's, not an order, and this module renders generated tables straight from ` +
        `it — so the output is a different permutation on Linux and on macOS, and the ` +
        `repository stops being a fixed point of its own generator on every machine but one. ` +
        `Use \`readdirSorted\` from \`lib/readdir-sorted.ts\`.`,
      ).not.toContain("readdirSync(");
    }
  });

  test("#827 / AC-5c: the generated spec table is in a stated order, not the filesystem's", () => {
    // The artifact half of AC-5b, and the half that is platform-independent:
    // whatever order a machine enumerates `specs/` in, the committed table
    // is sorted, so two machines produce the same bytes. Rows are read from
    // the generated file rather than from `scanSpecs`, because a reading
    // taken from the same call the generator makes would agree with it
    // however wrong both were.
    const table = readFileSync(join(ROOT, ".claude", "rules", "specs-routing.md"), "utf-8");
    const rows = table
      .split("\n")
      .filter(l => l.startsWith("| ") && !l.startsWith("| Spec ") && !l.startsWith("|---"))
      .map(l => l.split("|")[1].trim());
    // The grouped `dir/ (N specs)` rows are appended after the file rows by
    // `generateScopedRules`; only the file rows come from the directory read.
    const fileRows = rows.filter(r => !r.includes("/"));
    expect(fileRows.length).toBeGreaterThan(10);
    expect(fileRows).toEqual([...fileRows].sort());
  });

  test("#827 / AC-5: a step the run deferred is named, and a NEW deferral is a failure", () => {
    // A staleness heuristic that defers regeneration is a step that did not
    // run. It must not read as a step that ran and found nothing. CODE-MAP.md
    // is the one the tree has (14 days / 50 commits, `lib/scaffold/steps.ts`),
    // and it is also the file AC-4 holds outside the comparison, so a change
    // to the heuristic cannot quietly widen what AC-2 never looked at.
    expect(r.deferred, deferredStepMessage(r.deferred, r.mapStale)).toEqual(["CODE-MAP.md"]);
  });

  test("#4290 / AC-5: a stale CODE-MAP.md names `generate-code-map .`; a new deferral keeps its own message", () => {
    const dir = mkdtempSync(join(tmpdir(), "ac5-message-"));
    try {
      writeFileSync(join(dir, "a.ts"), "export const a = 1;\n");
      const mapFor = (line: string) => `---\ndoc-type: code-map\n${line}\n---\n`;

      // Map describes another file set, CODE-MAP.md not deferred: stale map.
      writeFileSync(join(dir, "CODE-MAP.md"), mapFor("scanned-files: 99 deadbeef"));
      const stale = deferredStepMessage([], mapStaleForFileSet(dir));
      expect(stale).toContain("generate-code-map .");
      expect(stale).not.toContain("does not know about");

      // Map matches the file set, but a step this case does not know was deferred.
      writeFileSync(join(dir, "CODE-MAP.md"), mapFor(scannedFilesLine(sourceFiles(dir))));
      const fresh = deferredStepMessage(["CODE-MAP.md", "OTHER.md"], mapStaleForFileSet(dir));
      expect(fresh).toContain("does not know about");
      expect(fresh).not.toContain("generate-code-map");

      // A new deferral beside a stale map is still a new deferral when CODE-MAP.md itself deferred.
      writeFileSync(join(dir, "CODE-MAP.md"), mapFor("scanned-files: 99 deadbeef"));
      expect(deferredStepMessage(["CODE-MAP.md", "OTHER.md"], mapStaleForFileSet(dir))).toContain("does not know about");

      // Stale map AND a new deferral: both are named.
      const both = deferredStepMessage(["OTHER.md"], mapStaleForFileSet(dir));
      expect(both).toContain("generate-code-map .");
      expect(both).toContain("does not know about");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("#827: AGENTS.md's `updated:` dates the content, not the run", () => {
  /**
   * The one field in the tree that could never converge. `buildFrontmatter`
   * forced `updated: localCalendarDay()` AFTER the spread that carries the
   * existing block forward, so the stamp could not survive a run: main's
   * committed value was `2026-10-17` and a run on 2026-10-20 produced
   * `2026-10-20` with nothing else in the file different. AGENTS.md was a
   * fixed point on the day it was written and stopped being one the next
   * morning, with no code or spec change in between.
   *
   * The pair below varies exactly ONE thing — whether the body changed — and
   * holds the clock fixed at a day neither file was written on. A pair that
   * also moved the date would be measuring the date.
   */
  const FUTURE = "2099-06-01";

  function fixture(frontmatter: string, bodyFrom: (root: string) => string): { root: string; cleanup: () => void } {
    const root = mkdtempSync(join(tmpdir(), "agents-md-updated-"));
    const scan = { ...mockProjectScan(), root };
    // The body is the generator's own output for this scan, obtained by
    // generating into an EMPTY directory first. It is not copied out of the
    // template or rebuilt from the same array the generator reads, because a
    // witness planted from the thing under test moves when the thing moves.
    const body = bodyFrom(root);
    writeFileSync(join(root, "AGENTS.md"), frontmatter + body);
    return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
  }

  /** The generator's body for a scan rooted at `root`, with no file present. */
  function generatedBody(root: string): string {
    const out = generateAgentsMd({ ...mockProjectScan(), root }, FUTURE);
    return out.slice(out.match(/^---\n[\s\S]*?\n---\n\n/)![0].length);
  }

  // AC-6 and AC-9 read the stamp off `decideOwnedWrite` rather than off
  // `generateAgentsMd`, because that is where the decision moved on
  // 2026-10-29 (#1647) and asserting it at the old site is what let the
  // defect live.
  //
  // The old binding was `body === existingBody(root)` inside the generator,
  // and in this repository it is NEVER true: AGENTS.md is written
  // `section-preserving`, so the file carries `## Hard Constraints` and the
  // generated body does not — 3,357 bytes against 1,352. These two cases
  // passed throughout, because their fixture has no preserved section and so
  // never built the document the production path builds. A fixture that
  // cannot exhibit the difference cannot witness it
  // (`.claude/rules/checks-must-be-able-to-fail.md`, seventh shape: every row
  // held the same thing fixed). AC-6b below is the row that does not.
  const settled = (root: string): string => {
    const generated = generateAgentsMd({ ...mockProjectScan(), root }, FUTURE);
    const existing = existsSync(join(root, "AGENTS.md"))
      ? readFileSync(join(root, "AGENTS.md"), "utf-8")
      : null;
    const d = decideOwnedWrite("section-preserving", existing, generated);
    return d.content ?? existing ?? generated;
  };

  test("#827 / AC-6: an unchanged body keeps its stamp, on a later day", () => {
    const { root, cleanup } = fixture(
      `---\ndoc-type: reference\nstatus: active\nowner: jason\nupdated: 2026-10-17\n---\n\n`,
      generatedBody,
    );
    try {
      const out = settled(root);
      expect(out).toContain("updated: 2026-10-17");
      expect(out).not.toContain(`updated: ${FUTURE}`);
      // And the whole file round-trips, which is the property AC-2 needs and
      // which `toContain` on one line does not establish.
      expect(out).toBe(readFileSync(join(root, "AGENTS.md"), "utf-8"));
    } finally {
      cleanup();
    }
  });

  test("#827 / AC-6b: and it still keeps it when a preserved section is present", () => {
    // The production shape, and the one the old binding could not survive.
    // Without this row the suite is green under a generator that compares
    // its own body to a document containing a section it never emits.
    // Placed where `preserveSections` puts it — before `## Rules` — and not
    // appended. A section in the wrong position IS a content change, and a
    // fixture that appends it tests the carry declining rather than the
    // carry holding. That mistake cost a round here.
    const SECTION = "## Hard Constraints\n\nSeven rules, Jason's call.\n\n";
    const withSection = (root: string) =>
      generatedBody(root).replace("## Rules\n", `${SECTION}## Rules\n`);
    const { root, cleanup } = fixture(
      `---\ndoc-type: reference\nstatus: active\nowner: jason\nupdated: 2026-10-17\n---\n\n`,
      withSection,
    );
    try {
      const out = settled(root);
      expect(out, "a preserved section must not be read as a content change").toContain(
        "updated: 2026-10-17",
      );
      expect(out).toContain("Seven rules, Jason's call.");
      expect(out).toBe(readFileSync(join(root, "AGENTS.md"), "utf-8"));
    } finally {
      cleanup();
    }
  });

  test("#827 / AC-7: a CHANGED body does move the stamp to today", () => {
    // The control, and the case that does not survive the cheapest wrong fix.
    // "Stop writing `updated:` at all" makes AGENTS.md a fixed point in one
    // line and makes this case red, which is the point of writing it: the
    // freshness signal doc-hygiene reads is not expendable, so the fix has to
    // be the one that gives both properties rather than the one that drops a
    // field.
    const { root, cleanup } = fixture(
      `---\ndoc-type: reference\nstatus: active\nowner: jason\nupdated: 2026-10-17\n---\n\n`,
      root => generatedBody(root) + "\n<!-- a hand edit the generator will not reproduce -->\n",
    );
    try {
      // Through `settled`, not `generateAgentsMd`. The reviewer on #1649 was
      // right that this case had gone vacuous: after the fix,
      // `buildFrontmatter` stamps `updated: today` unconditionally, because
      // the conditional carry moved to `carryUpdatedStamp`. Called directly,
      // the generator returns `FUTURE` for EVERY input — so a regression that
      // carried the old stamp forward on a genuinely changed body would have
      // left this green, in the one case written to catch it.
      const out = settled(root);
      expect(out).toContain(`updated: ${FUTURE}`);
      expect(out).not.toContain("updated: 2026-10-17");
    } finally {
      cleanup();
    }
  });

  test("#827 / AC-8: a file that was never there gets today's stamp, not a carried one", () => {
    // An absent file has no stamp to carry, and a missing `updated:` must not
    // read as freshness. Without this the carry-forward could be written as
    // "never write the field", which AC-7 catches, or as "write whatever was
    // there", which only this catches.
    //
    // Also through `settled`, for AC-7's reason — and this is the case that
    // exercises `carryUpdatedStamp`'s `existing === null` branch, which no
    // other case here reaches.
    const root = mkdtempSync(join(tmpdir(), "agents-md-absent-"));
    try {
      expect(settled(root)).toContain(`updated: ${FUTURE}`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("#827 / AC-9: the carried stamp survives a hand-set owner and custom keys", () => {
    const { root, cleanup } = fixture(
      `---\ndoc-type: reference\nstatus: active\nowner: someone-else\nupdated: 2026-01-02\nteam: platform\n---\n\n`,
      generatedBody,
    );
    try {
      const out = settled(root);
      expect(out).toContain("owner: someone-else");
      expect(out).toContain("updated: 2026-01-02");
    } finally {
      cleanup();
    }
  });
});

describe("#5016: the fixed-point scaffold run reaches no live login", () => {
  test(
    "#5016: a nested run of the fixed-point comparison records no REFUSED (live login) call",
    () => {
      // The scaffold reaches `gh auth token`; with no stub gh first on its PATH the preload's guard
      // refuses it, which the report charges to whatever file bun ran before this one. The run below
      // is a child with no outer guard (no marker, no guard on PATH), so it installs its own and
      // reports on its own, and the report is on its stderr. `-t` keeps it to the case that takes the
      // reading, and that case's name does not match this one, so the child never recurses.
      const env: Record<string, string | undefined> = { ...process.env };
      delete env.RUNGATE_LIVE_LOGIN;
      delete env.RUNGATE_LIVE_LOGIN_ORIG_PATH;
      env.GITHUB_ACTIONS = "false";
      env.PATH = (process.env.PATH ?? "").split(":").filter(p => !/\/rg-live-login-[^/]+\/guard$/.test(p)).join(":");
      const r = Bun.spawnSync(["bun", "test", "test/harness-fixed-point.test.ts", "-t", "AC-0: the comparison ran"], {
        cwd: ROOT,
        env: env as Record<string, string>,
        timeout: 540_000,
      });
      const out = r.stdout.toString() + r.stderr.toString();
      // The child must have run the reading, or a clean report proves nothing.
      expect(out, out.slice(-3000)).toMatch(/\b1 pass\b/);
      expect(out, out.slice(-3000)).not.toContain("REFUSED (live login)");
      expect(r.exitCode, out.slice(-3000)).toBe(0);
    },
    600_000,
  );
});

describe("#5134: a consumer's AGENTS.md is byte-identical on a later day when its body is unchanged", () => {
  // A consumer repository: a hand `## Hard Constraints` section and a config
  // with `dev`/`prod` blocks, so the scaffold injects `## Environment`. That
  // section reached disk at Phase 1.5, AFTER the Phase 0.5 write had decided
  // from a body without it, so the next run's carry compared unlike documents,
  // declined, and stamped today (aCC #3239). This repository's own config has
  // no `dev.start`, injects nothing, and never exercised it.
  const DIR_CONFIG = join(".claude", "rungate", "config.json");
  const roots: string[] = [];

  function consumer(dev: Record<string, string>): string {
    const root = mkdtempSync(join(tmpdir(), "agents-md-consumer-"));
    roots.push(root);
    mkdirSync(join(root, ".claude", "rungate"), { recursive: true });
    writeFileSync(join(root, "README.md"), "# consumer\n\nA consumer repository that is not rungate itself, for a fixed-point case.\n");
    writeFileSync(join(root, "package.json"), JSON.stringify({ name: "consumer", type: "module" }, null, 2) + "\n");
    writeConfig(root, dev);
    return root;
  }

  function writeConfig(root: string, dev: Record<string, string>): void {
    const config = { project: "consumer", pages: { a: "/a" }, dev, prod: { rebuild: "make deploy", apiBase: "https://api.example.test" } };
    writeFileSync(join(root, DIR_CONFIG), JSON.stringify(config, null, 2) + "\n");
  }

  function scaffold(root: string, today: string): string[] {
    const actions: string[] = [];
    runScaffoldWriteSteps(root, "code", actions, { profile: "minimal", today });
    return actions;
  }

  const agents = (root: string): string => readFileSync(join(root, "AGENTS.md"), "utf-8");
  const HAND = "## Hard Constraints\n\nA rule this consumer wrote by hand.\n\n";
  const addHandSection = (root: string): void => {
    writeFileSync(join(root, "AGENTS.md"), agents(root).replace("## Rules\n", `${HAND}## Rules\n`));
  };

  afterAll(() => {
    for (const r of roots) rmSync(r, { recursive: true, force: true });
  });

  test("#5134: the second run, a day later, changes nothing", () => {
    const root = consumer({ start: "bun dev", apiBase: "http://localhost:1" });
    scaffold(root, "2026-12-21");
    addHandSection(root);
    scaffold(root, "2026-12-21");
    const before = agents(root);
    expect(before, "the fixture must carry the injected section, or it witnesses nothing").toContain("## Environment");
    expect(before).toContain("A rule this consumer wrote by hand.");
    expect(before).toContain("updated: 2026-12-21");
    const actions = scaffold(root, "2026-12-22");
    expect(actions.filter(a => /AGENTS\.md/.test(a) && /^(UPDATED|CHANGED|GENERATED)/.test(a)), actions.join("\n")).toEqual([]);
    expect(agents(root)).toBe(before);
  });

  test("#5134: the Environment section still follows a config change, once", () => {
    const root = consumer({ start: "bun dev", apiBase: "http://localhost:1" });
    scaffold(root, "2026-12-21");
    writeConfig(root, { start: "bun run serve:v2", apiBase: "http://localhost:1" });
    scaffold(root, "2026-12-22");
    const after = agents(root);
    expect(after).toContain("- Start: `bun run serve:v2`");
    expect(after).not.toContain("- Start: `bun dev`");
    expect(after.match(/^## Environment$/gm)?.length, "the section must appear exactly once").toBe(1);
    // It changed, so the stamp moves; a further run the same day is a fixed point.
    expect(after).toContain("updated: 2026-12-22");
    scaffold(root, "2026-12-22");
    expect(agents(root)).toBe(after);
  });

  test("#5134: Phase 1.5's inject step still gives an AGENTS.md with no section its section, once", () => {
    // The first-run shape: AGENTS.md was written before the config existed (the
    // full profile's harness step creates it at Phase 1.5). The step is called
    // directly, because the minimal profile never creates a config.
    const root = consumer({ start: "bun dev" });
    scaffold(root, "2026-12-21");
    writeFileSync(join(root, "AGENTS.md"), agents(root).replace(/^## Environment\n[\s\S]*?(?=^## Workflow)/m, ""));
    expect(agents(root)).not.toContain("## Environment");
    const actions: string[] = [];
    injectEnvironmentSection(root, actions);
    expect(actions).toEqual(["UPDATED: AGENTS.md environment section from rungate.json"]);
    expect(agents(root).match(/^## Environment$/gm)?.length).toBe(1);
    expect(agents(root)).toContain("- Start: `bun dev`");
    const again: string[] = [];
    injectEnvironmentSection(root, again);
    expect(again, "a second call must not add a second section").toEqual([]);
    expect(agents(root).match(/^## Environment$/gm)?.length).toBe(1);
  });
});
