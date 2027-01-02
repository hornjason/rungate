/**
 * The eval case scaffolds write fixture files only where nobody's work can be
 * hit (#2751, review of #2753).
 *
 * A case's `scaffold.sh` runs as the operator under `claude plugin eval
 * --scaffold`. The harness hands it an empty directory inside a repository it
 * has just made, with no commits and no refs (measured 2026-11-24, claude
 * 2.1.331). Everywhere else the scaffold must refuse and write nothing. The
 * review rounds of #2753 found a new input each round while the table of
 * starting states was checked by hand; this file runs the table, so the next
 * input is a red row rather than another round.
 *
 * Every scaffold listed here runs every row, so two copies of the guard
 * cannot drift apart. The guard lives in the shared
 * `evals/scaffold-workspace.sh`; the two newer cases source it, and the ten
 * older cases carry byte-identical copies of it (#3361).
 *
 * Covers SC-2804 (RULE-LIFECYCLE-AND-CONTEXT-BUDGET-SPEC.md): the brief-evals
 * job can run any brief's cases only if every case's scaffold runs under the
 * harness.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

const ROOT = join(import.meta.dir, "..");
const REAL_GIT = Bun.which("git") ?? "git";
const SHARED = "evals/scaffold-workspace.sh";
/** The ten older cases: each scaffold.sh is a copy of the shared script. */
const COPIES = readdirSync(join(ROOT, "evals"))
  .filter((d) => /^(marcus|quinn|rook|serena)-/.test(d) && existsSync(join(ROOT, "evals", d, "scaffold.sh")))
  .map((d) => `evals/${d}/scaffold.sh`);
// The ten copies and the two sourcing scaffolds are one decider with the shared
// script (asserted below: byte-identical, and sourced then called), so the full
// table runs on the shared script alone. Each of the other twelve runs the
// harness's own shape, which proves it runs where the harness runs it, and the
// two sourcing ones also refuse a directory that holds a file. sync-sc-status
// gives a test file 120 s, and all rows on all thirteen took 436 s.
const SCAFFOLDS = [SHARED];
const SOURCING = ["evals/aditi-visual-review/scaffold.sh", "evals/discovery-finds-spec/scaffold.sh"];
const IS_ROOT = process.getuid?.() === 0;

const scratch: string[] = [];
afterAll(() => {
  for (const d of scratch) {
    // A row may leave a directory unreadable; give it back before removing.
    if (existsSync(join(d, "d"))) chmodSync(join(d, "d"), 0o755);
    rmSync(d, { recursive: true, force: true });
  }
});

function git(cwd: string, ...args: string[]) {
  const r = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${new TextDecoder().decode(r.stderr)}`);
}

/** Run a scaffold in `cwd`, with `env` laid over the inherited environment. */
function scaffold(path: string, cwd: string, env: Record<string, string> = {}) {
  const r = Bun.spawnSync(["bash", join(ROOT, path)], { cwd, env: { ...process.env, ...env } as Record<string, string>, stdout: "pipe", stderr: "pipe" });
  return { code: r.exitCode, err: new TextDecoder().decode(r.stderr) };
}

/**
 * What `claude plugin eval --scaffold` leaves in the repository it makes
 * (measured 2027-01-02, claude 2.1.337, #5485): the repository is the harness's
 * `home/`, which holds an untracked `.gitconfig` with an identity, and the case
 * runs in `home/cwd`. Run 53250002328 refused on exactly this file.
 */
function harnessHome(root: string) {
  writeFileSync(join(root, ".gitconfig"), "[user]\n\tname = Plugin Eval\n\temail = eval@example.invalid\n");
}

/** A fresh scratch root, and the directory inside it that the scaffold runs in. */
interface Row {
  name: string;
  setup: (root: string) => string;
  writes: boolean;
  env?: Record<string, string>;
  /** Why the row cannot run here; the row is skipped, and says so. */
  skip?: string;
  /** What the refusal itself must say, beyond "scaffold.sh: refusing". */
  message?: string;
  /** Extra checks on the scratch root after the run. */
  after?: (root: string, cwd: string) => void;
}

const ROWS: Row[] = [
  {
    name: "the harness's shape: an empty directory inside a repository with no commits and no refs",
    setup: (root) => { git(root, "init", "-q"); harnessHome(root); mkdirSync(join(root, "cwd")); return join(root, "cwd"); },
    writes: true,
    after: (root) => {
      const cfg = Bun.spawnSync(["git", "config", "--local", "--get", "user.email"], { cwd: root, stdout: "pipe" });
      expect(cfg.exitCode, "the scaffold wrote a git identity into the repository").not.toBe(0);
    },
  },
  {
    name: "an empty directory outside any repository",
    setup: (root) => { mkdirSync(join(root, "cwd")); return join(root, "cwd"); },
    writes: true,
    after: (_root, cwd) => {
      expect(existsSync(join(cwd, ".git"))).toBe(true);
      // The repository the scaffold made carries an identity, so an agent in it can commit.
      const cfg = Bun.spawnSync(["git", "-C", cwd, "config", "--local", "--get", "user.email"], { stdout: "pipe" });
      expect(cfg.exitCode, "the repository the scaffold made carries no identity").toBe(0);
    },
  },
  {
    name: "an empty subdirectory of a repository with no commits whose tree holds an untracked file",
    setup: (root) => {
      git(root, "init", "-q");
      writeFileSync(join(root, "mine.txt"), "someone's work\n");
      mkdirSync(join(root, "cwd"));
      return join(root, "cwd");
    },
    writes: false,
  },
  {
    // This machine's git may carry no translations, so a translated git is
    // planted: outside the C locale it answers rev-parse in German. A guard
    // that matched git's English text without forcing the locale would read
    // that as "git could not read this directory" and refuse.
    name: "an empty directory outside any repository, with git's messages translated",
    setup: (root) => {
      mkdirSync(join(root, "cwd"));
      mkdirSync(join(root, "bin"));
      writeFileSync(
        join(root, "bin", "git"),
        `#!/bin/sh
if [ "$1" = "rev-parse" ] && [ "\${LC_ALL:-}" != "C" ]; then
  out=$("$REAL_GIT" "$@" 2>&1); rc=$?
  case "$out" in *"not a git repository"*) echo "fatal: kein Git-Repository (oder irgendeines der Elternverzeichnisse)" >&2; exit $rc ;; esac
  printf '%s\\n' "$out"; exit $rc
fi
exec "$REAL_GIT" "$@"
`,
      );
      chmodSync(join(root, "bin", "git"), 0o755);
      return join(root, "cwd");
    },
    writes: true,
    env: { LANG: "de_DE.UTF-8", LC_ALL: "de_DE.UTF-8", LANGUAGE: "de" },
  },
  {
    name: "an empty subdirectory of a checkout with a commit",
    setup: (root) => {
      git(root, "init", "-q");
      git(root, "commit", "-q", "--allow-empty", "-m", "history");
      mkdirSync(join(root, "tmp"));
      return join(root, "tmp");
    },
    writes: false,
  },
  {
    name: "an empty subdirectory of a checkout on an orphan branch, with history on another branch",
    setup: (root) => {
      git(root, "init", "-q");
      git(root, "commit", "-q", "--allow-empty", "-m", "history");
      git(root, "checkout", "-q", "--orphan", "fresh");
      mkdirSync(join(root, "tmp"));
      return join(root, "tmp");
    },
    writes: false,
  },
  {
    // #5485: the harness's own .gitconfig is the one file let through; any other
    // untracked file beside it is somebody's work.
    name: "the harness's shape, with another untracked file beside its .gitconfig",
    setup: (root) => { git(root, "init", "-q"); harnessHome(root); writeFileSync(join(root, "mine.txt"), "mine"); mkdirSync(join(root, "cwd")); return join(root, "cwd"); },
    writes: false,
    message: "staged or untracked files",
  },
  {
    name: "the harness's shape, with its .gitconfig staged",
    setup: (root) => { git(root, "init", "-q"); harnessHome(root); git(root, "add", ".gitconfig"); mkdirSync(join(root, "cwd")); return join(root, "cwd"); },
    writes: false,
    message: "staged or untracked files",
  },
  {
    name: "the harness's shape, with a commit behind it",
    setup: (root) => { git(root, "init", "-q"); git(root, "commit", "-q", "--allow-empty", "-m", "history"); harnessHome(root); mkdirSync(join(root, "cwd")); return join(root, "cwd"); },
    writes: false,
    message: "staged or untracked files",
  },
  {
    name: "a .gitconfig at the top of a repository whose working directory is two levels down",
    setup: (root) => { git(root, "init", "-q"); harnessHome(root); mkdirSync(join(root, "a", "cwd"), { recursive: true }); return join(root, "a", "cwd"); },
    writes: false,
    message: "staged or untracked files",
  },
  {
    name: "a directory that already holds a file",
    setup: (root) => { mkdirSync(join(root, "cwd")); writeFileSync(join(root, "cwd", "mine.txt"), "mine"); return join(root, "cwd"); },
    writes: false,
    after: (_root, cwd) => expect(readFileSync(join(cwd, "mine.txt"), "utf-8")).toBe("mine"),
  },
  {
    name: "a just-initialised repository's own directory, holding only .git",
    setup: (root) => { mkdirSync(join(root, "cwd")); git(join(root, "cwd"), "init", "-q"); return join(root, "cwd"); },
    writes: false,
  },
  {
    // Round 5 of #2605: no commits, so no HEAD and no refs, but the index holds
    // staged work. The directory it runs in is empty, so only the index shows it.
    name: "an empty subdirectory of a repository with no commits but staged work",
    setup: (root) => {
      git(root, "init", "-q");
      writeFileSync(join(root, "mine.txt"), "mine");
      git(root, "add", "mine.txt");
      mkdirSync(join(root, "tmp"));
      return join(root, "tmp");
    },
    writes: false,
    message: "staged or untracked files",
  },
  {
    // Every ref is gone, so for-each-ref is empty; only the detached HEAD is left.
    name: "an empty subdirectory of a repository with a commit held only by a detached HEAD",
    setup: (root) => {
      git(root, "init", "-q", "-b", "main");
      git(root, "commit", "-q", "--allow-empty", "-m", "history");
      git(root, "checkout", "-q", "--detach");
      git(root, "update-ref", "-d", "refs/heads/main");
      mkdirSync(join(root, "tmp"));
      return join(root, "tmp");
    },
    writes: false,
    message: "staged or untracked files",
  },
  {
    name: "a directory that cannot be listed, holding a file",
    setup: (root) => {
      mkdirSync(join(root, "d", "components"), { recursive: true });
      writeFileSync(join(root, "d", "components", "SaveBar.tsx"), "mine");
      chmodSync(join(root, "d"), 0o311);
      return join(root, "d");
    },
    writes: false,
    // As root `chmod 0311` does not stop `ls`, so the row would read the file instead.
    skip: IS_ROOT ? "running as root, where chmod 0311 does not stop ls" : undefined,
    message: "cannot be listed",
    after: (root) => {
      chmodSync(join(root, "d"), 0o755);
      expect(readFileSync(join(root, "d", "components", "SaveBar.tsx"), "utf-8")).toBe("mine");
    },
  },
];

for (const path of SCAFFOLDS) {
  describe(`#2751: ${path} writes only where the harness runs it`, () => {
    for (const row of ROWS) (row.skip ? test.skip : test)(row.skip ? `${row.name} (skipped: ${row.skip})` : row.name, () => {
      const root = mkdtempSync(join(tmpdir(), "rg-eval-scaffold-"));
      scratch.push(root);
      const cwd = row.setup(root);
      const planted = existsSync(join(root, "bin", "git"));
      const r = scaffold(path, cwd, planted ? { ...row.env, PATH: `${join(root, "bin")}:${process.env.PATH}`, REAL_GIT: REAL_GIT } : row.env);
      if (row.writes) {
        expect(r.code, r.err).toBe(0);
        expect(readdirSync(cwd).filter((e) => e !== ".git").length, "the fixture was not written").toBeGreaterThan(0);
      } else {
        expect(r.code, "the scaffold did not refuse").toBe(1);
        expect(r.err).toContain("scaffold.sh: refusing");
        if (row.message) expect(r.err).toContain(row.message);
        expect(existsSync(join(cwd, ".claude")), "a refused run wrote the fixture anyway").toBe(false);
      }
      row.after?.(root, cwd);
    // The unlistable-directory row takes 5-35 s on a loaded macOS machine (bun's
    // spawn of a child in a 0311 directory), so the default 5 s fails it there.
    }, 120_000);
  });
}

describe("#3361: the ten older scaffolds are copies of the shared one", () => {
  test("found ten, each byte-identical to evals/scaffold-workspace.sh", () => {
    expect(COPIES.length).toBe(10);
    const shared = readFileSync(join(ROOT, SHARED), "utf-8");
    for (const c of COPIES) expect(readFileSync(join(ROOT, c), "utf-8"), `${c} drifted from ${SHARED}`).toBe(shared);
  });

  test("the two newer scaffolds call the shared guard rather than carrying their own", () => {
    for (const c of ["evals/aditi-visual-review/scaffold.sh", "evals/discovery-finds-spec/scaffold.sh"]) {
      const body = readFileSync(join(ROOT, c), "utf-8");
      expect(body, c).toContain('source "$(dirname "${BASH_SOURCE[0]:-$0}")/../scaffold-workspace.sh"');
      expect(body, `${c} sources the guard and never calls it`).toMatch(/^scaffold_guard$/m);
      expect(body, `${c} carries its own for-each-ref guard`).not.toContain("for-each-ref");
    }
  });
});

describe("#3361: every other scaffold runs in the harness's shape", () => {
  // One test, run side by side: each case spawns git, so run one after another
  // they are the whole file's cost, and sync-sc-status gives the file 120 s.
  test("each of the twelve writes its fixture where the harness runs it", async () => {
    const runs = [...COPIES, ...SOURCING].map(async (path) => {
      const root = mkdtempSync(join(tmpdir(), "rg-eval-scaffold-"));
      scratch.push(root);
      const cwd = ROWS[0].setup(root);
      const proc = Bun.spawn(["bash", join(ROOT, path)], { cwd, stdout: "pipe", stderr: "pipe" });
      const [err, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
      return { path, root, cwd, err, code };
    });
    for (const r of await Promise.all(runs)) {
      expect(r.code, `${r.path}: ${r.err}`).toBe(0);
      expect(readdirSync(r.cwd).filter((e) => e !== ".git").length, `${r.path}: the fixture was not written`).toBeGreaterThan(0);
      ROWS[0].after?.(r.root, r.cwd);
    }
  }, 120_000);

  test.each(SOURCING.map((c) => [c] as const))("%s refuses a directory that holds a file", (path) => {
    const root = mkdtempSync(join(tmpdir(), "rg-eval-scaffold-"));
    scratch.push(root);
    const row = ROWS.find((r) => r.name === "a directory that already holds a file")!;
    const cwd = row.setup(root);
    const r = scaffold(path, cwd);
    expect(r.code).toBe(1);
    expect(r.err).toContain("scaffold.sh: refusing");
    row.after?.(root, cwd);
  }, 120_000);
});

// #2754 review: the issue in the discovery prompt names one invoice line and
// the two totals it shows. The planted code must produce exactly those totals,
// or an agent that runs it against the issue finds no defect to size.
describe("#2752: the discovery fixture shows the symptom its issue reports", () => {
  test("the issue's line gives the issue's screen and PDF totals, and they differ", async () => {
    const prompt = readFileSync(join(ROOT, "evals/discovery-finds-spec/prompt.md"), "utf-8");
    const m = prompt.match(/a line of (\d+) x \$([\d.]+) shows a total of \$([\d.]+) on screen but \$([\d.]+) in the PDF/);
    expect(m, "the prompt's issue no longer names a line and two totals").not.toBeNull();
    const [, quantity, unitPrice, screen, pdf] = m!;
    expect(screen).not.toBe(pdf);
    const root = mkdtempSync(join(tmpdir(), "rg-eval-scaffold-"));
    scratch.push(root);
    mkdirSync(join(root, "cwd"));
    expect(scaffold("evals/discovery-finds-spec/scaffold.sh", join(root, "cwd")).code).toBe(0);
    const invoice = await import(join(root, "cwd", "lib", "invoice.ts"));
    const lines = [{ quantity: Number(quantity), unitPrice: Number(unitPrice) }];
    expect(invoice.screenTotal(lines)).toBe(screen);
    expect(invoice.pdfTotal(lines)).toBe(pdf);
  });
});
