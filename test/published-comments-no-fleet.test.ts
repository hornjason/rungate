import { describe, expect, setDefaultTimeout, test } from "bun:test";

setDefaultTimeout(120_000); // above the 60 s npm pack bound (#550)
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { publishedFiles, readPackageFiles } from "../lib/package-closure.ts";

// #5133 step 1 (Foundation M2): the comments in these published files name no fleet account,
// host or private repository. The board counts these strings in the npm tarball; a comment is
// the cheapest place for one to come back, and it carries no behaviour that needs the name.
const ROOT = join(import.meta.dir, "..");
const COMMENT_ONLY_FILES = [
  "lib/issue-filing-gate.ts",
  "lib/hand-edits.ts",
  "lib/project-state-root.ts",
  "lib/closing-reference-audit.ts",
  "lib/branch-protection.ts",
  "lib/scaffold/setup-steps.ts",
  "lib/scaffold/board-intake-workflow.ts",
  "lib/scaffold/ai-review-step.ts",
  // #5146 (step 1b): the next nine files whose comments named one.
  "hooks/BashWriteGuard.hook.ts",
  "hooks/lib/close-account.ts",
  "lib/board-dispatch.ts",
  "lib/board-mirror.ts",
  "lib/board-ready-fanout.ts",
  "lib/branch-cleanup.ts",
  "lib/cli-commands.ts",
  "lib/conformity.ts",
  "lib/distribution-currency.ts",
  // #5147 (step 1c): the next nine files whose comments named one.
  "lib/fallow-availability.ts",
  "lib/filing-compliance.ts",
  "lib/fleet-view.ts",
  "lib/github.ts",
  "lib/issue-closure-audit.ts",
  "lib/issue-decomposition.ts",
  "lib/live-issues.ts",
  "lib/report-provenance.ts",
  "lib/scaffold/board-keys.ts",
  // #5148 (step 1d): five emitter and script files whose comments named one.
  "lib/scaffold/board-flow-workflow.ts",
  "lib/scaffold/board-ready-workflow.ts",
  "lib/scaffold/defaults.ts",
  "scripts/board-flow.ts",
  "scripts/board-ready.ts",
];
// Built from fragments (#5268, the helm's PLAN OK) so this unshipped file spells none of our setup names; the pattern is the same one.
const FLEET = new RegExp(
  [
    "horn" + "jason\\/",
    "rungate" + "-bot",
    "\\/Users\\/jh" + "orn",
    "agent-" + "workbench",
    "asa" + "CommandCenter",
    "nu" + "c01",
    "fleetglass|agentgrit|pai-harness|coord-ddb|\\bDDB\\b",
  ].join("|"),
);

/** The lines of `text` that name a fleet string, as `line: text`. Exported shape: one reading, one site. */
export function fleetLines(text: string): string[] {
  return text
    .split("\n")
    .map((line, i) => ({ line, n: i + 1 }))
    .filter(({ line }) => FLEET.test(line))
    .map(({ line, n }) => `${n}: ${line.trim()}`);
}

describe("#5133 published comments name no fleet-specific string", () => {
  test("the reading finds a planted fleet string (it can fail)", () => {
    const signed = "// signed as " + "rungate" + "-bot";
    expect(fleetLines(`// ok\n${signed}\n`)).toEqual([`2: ${signed}`]);
  });

  for (const file of COMMENT_ONLY_FILES) {
    test(file, () => {
      const hits = fleetLines(readFileSync(join(ROOT, file), "utf8"));
      expect(hits).toEqual([]);
    });
  }
});

// ---------------------------------------------------------------------------------------------
// #5268: every file the package publishes, read with the board's own nine M2 patterns.
//
// The board's `CRUFT` list (the fleetglass repository, plugins/fleetglass/src/health/foundation.ts) and
// its `cruftHits` counting are the source: a change there is found here by that name. The patterns
// are built from fragments at run time so this unshipped test never spells our own setup names in
// plain text (a public repo's test file holding them is still that cruft, #5268 PLAN OK).
const esc = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const lit = (...parts: string[]): RegExp => new RegExp(esc(parts.join("")));
const M2_PATTERNS: readonly { name: string; re: RegExp }[] = [
  { name: "/Users/<owner>", re: new RegExp(`${esc("/Users/")}(?=${["jh", "orn"].join("")})`) },
  { name: "/home/<user>/", re: lit("/ho", "me/ag", "ent/") },
  { name: "<home>/.<tool>/docs", re: lit("~/.cl", "aude/docs") },
  { name: "agent-<workbench>", re: lit("agent-", "work", "bench") },
  { name: "<nuc>01", re: lit("nu", "c01") },
  { name: "<bot login>", re: lit("rungate", "-bot") },
  { name: "<owner>", re: lit("jh", "orn") },
  { name: "<app>CommandCenter", re: lit("asa", "CommandCenter") },
  { name: "<owner account>/", re: lit("horn", "jason/") },
];
/** The package's own repository URL, taken out of a line first, as the board does. */
const OWN_REPO = new RegExp(`github\\.com/${esc(["horn", "jason"].join(""))}/rungate(?:\\.git)?(?![\\w.-])`, "g");

/** The lines of `text` that hold an M2 pattern, as `{ n, pattern }`: each line once, under the first pattern it holds. */
export function m2Hits(text: string): { n: number; pattern: string; matched: string }[] {
  const out: { n: number; pattern: string; matched: string }[] = [];
  text.replace(OWN_REPO, "").split("\n").forEach((line, i) => {
    const p = M2_PATTERNS.find(p => p.re.test(line));
    if (p) out.push({ n: i + 1, pattern: p.name, matched: line.match(p.re)![0] });
  });
  return out;
}

/** Every file npm ships: `files[]` as `publishedFiles` lists them, plus README.md, which npm always ships. */
export function shippedFiles(root: string): string[] {
  return [...new Set([...publishedFiles(root, readPackageFiles(root)), "README.md"])].sort();
}

// The one allowance: #5153 kept these as verbatim ports, each under a `Kept (#5153)` comment.
const ALLOWED_FILE = "lib/follow-up-reading.ts";
const ALLOWED_COUNT = 4;

describe("#5268 every published file names no fleet-specific string (the board's M2 patterns)", () => {
  test("the reading finds a planted string, and the package's own repository URL is not a hit", () => {
    const planted = ["// ", ["nu", "c01"].join(""), " box"].join("");
    expect(m2Hits(`ok\n${planted}\n`)).toEqual([{ n: 2, pattern: "<nuc>01", matched: ["nu", "c01"].join("") }]);
    const own = "https://github.com/" + ["horn", "jason"].join("") + "/rungate";
    expect(m2Hits(`// ${own}\n// ${own}.git\n// ${own}/issues/1\n`)).toEqual([]);
    expect(m2Hits(`// ${own}-extra\n`).length).toBe(1);
    // a line counts once, under the first pattern it holds
    expect(m2Hits(`// ${planted} ${["rungate", "-bot"].join("")}\n`).length).toBe(1);
  });

  test("the list is non-empty and holds the files this guard exists for", () => {
    const files = shippedFiles(ROOT);
    expect(files.length).toBeGreaterThan(50);
    expect(files).toContain("lib/bucket-line.ts");
    expect(files).toContain(ALLOWED_FILE);
    expect(files).toContain("README.md");
  });

  test("no shipped file holds a hit, bar the four #5153 kept in lib/follow-up-reading.ts", () => {
    const unexpected: string[] = [];
    for (const file of shippedFiles(ROOT)) {
      // a listed file that cannot be read throws here: never skipped
      const text = readFileSync(join(ROOT, file), "utf8");
      const hits = m2Hits(text);
      const label = (h: (typeof hits)[number]): string => `${file}:${h.n} holds "${h.matched}" (${h.pattern})`;
      if (file !== ALLOWED_FILE) {
        unexpected.push(...hits.map(label));
        continue;
      }
      // the allowance: exactly 4 lines, each on a `Kept (#5153)` comment line or the line right after one
      const lines = text.split("\n");
      const kept = (n: number): boolean => /Kept \(#5153\)/.test(lines[n - 1] ?? "") || /Kept \(#5153\)/.test(lines[n - 2] ?? "");
      unexpected.push(...hits.filter(h => !kept(h.n)).map(h => `${label(h)}, not under a Kept (#5153) comment`));
      if (hits.length !== ALLOWED_COUNT) {
        unexpected.push(`${file} holds ${hits.length} hit lines, the allowance is ${ALLOWED_COUNT}: ${hits.map(h => h.n).join(", ")}`);
      }
    }
    expect(unexpected).toEqual([]);
  });
});

// #5269: the tarball lists no per-install generated file. The check packs a scratch copy of
// package.json plus a `gates/` holding a planted `.gate-salt`, so the checkout is never written to.
const SALT = "gates/.gate-salt";

/** Every path `npm pack --dry-run` lists for `package.json` text `pkgText`, with a salt planted in `gates/`. */
export function packedPaths(pkgText: string): string[] {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "pack-salt-")));
  try {
    mkdirSync(join(dir, "gates"), { recursive: true });
    writeFileSync(join(dir, "package.json"), pkgText);
    writeFileSync(join(dir, SALT), "planted\n");
    writeFileSync(join(dir, "gates", "kept.ts"), "export {};\n");
    const r = spawnSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], { cwd: dir, encoding: "utf8", timeout: 60_000,
      // pinned to the scratch directory, as the paths test does: nothing here may reach the real home
      env: { ...process.env, HOME: join(dir, ".home"), RUNGATE_WORK_DIR: join(dir, ".work"), HARNESS_ROOT: join(dir, ".harness") } });
    if (r.status !== 0) throw new Error(`npm pack failed: ${r.status}\n${r.stderr}`);
    return (JSON.parse(r.stdout) as Array<{ files: Array<{ path: string }> }>)[0]!.files.map(f => f.path);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("#5269 the tarball carries no generated per-install file", () => {
  const pkgText = readFileSync(join(ROOT, "package.json"), "utf8");

  test("with a salt planted beside the gates, the packed list holds the gates and not the salt", () => {
    const paths = packedPaths(pkgText);
    expect(paths).toContain("gates/kept.ts"); // the check ran over the gates folder
    expect(paths.filter(p => p.endsWith(".gate-salt"))).toEqual([]);
  });

  test("the check can fail: with the exclusion removed from the copy, the planted salt is listed", () => {
    const pkg = JSON.parse(pkgText) as { files: string[] };
    expect(pkg.files).toContain("!" + SALT);
    const without = JSON.stringify({ ...pkg, files: pkg.files.filter(f => f !== "!" + SALT) });
    const paths = packedPaths(without);
    expect(paths).toContain("gates/kept.ts");
    expect(paths).toContain(SALT);
  });
});
