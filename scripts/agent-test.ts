/**
 * #3486 (Claim 6) — the one command an agent runs before it commits: the test
 * files its diff changes, plus the `bun test` line `scripts/census-routing.ts`
 * prints. AGENTS.md points here through `dev.agentTestCmd`.
 *
 *   bun scripts/agent-test.ts [--root <dir>] [--base <ref>] [--print]
 *
 * `--print` prints the `bun test …` line instead of running it. `--census <path>`
 * names the census script (a mutant copy of this file runs from a temp dir).
 *
 * Exits non-zero in the two cases a quiet exit would read as "nothing to run":
 *   - the census cannot read the diff (its own exit code is passed through
 *     as a refusal that names the diff), and
 *   - the diff changed no test file and the census routed none either.
 *
 * The changed paths are read with `git ... -z` (the same three sources the
 * census reads: branch diff, working-tree diff, untracked files), so a path git
 * would quote is read whole. This file imports nothing relative, so a mutant
 * copy of it loads from a temp directory (checks-must-be-able-to-fail.md).
 */
import { existsSync } from "fs";
import { join } from "path";

/** The single refusal code: one site, so a mutant of it is one edit. */
export const REFUSED = 2;

const argv = process.argv.slice(2);
const flag = (n: string) => {
  const i = argv.indexOf(`--${n}`);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : undefined;
};
const root = flag("root") ?? process.cwd();
const base = flag("base");

function git(args: string[], cwd = root): string {
  const r = Bun.spawnSync(["git", "-C", cwd, ...args], { stdout: "pipe", stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(`git ${args[0]}: ${r.stderr.toString().trim()}`);
  return r.stdout.toString();
}
const nul = (out: string) => out.split("\0").filter(Boolean);

let testFiles: string[];
let top = root;
try {
  // Diff paths are relative to the repository top, so read and check them there.
  top = git(["rev-parse", "--show-toplevel"]).trim();
  const ref = base ?? git(["merge-base", "HEAD", "origin/main"], top).trim();
  testFiles = [
    ...nul(git(["diff", "--name-only", "-z", `${ref}...HEAD`], top)),
    ...nul(git(["diff", "--name-only", "-z", "HEAD"], top)),
    ...nul(git(["ls-files", "-z", "--others", "--exclude-standard"], top)),
  ]
    .filter(p => /\.test\.tsx?$/.test(p) && !p.startsWith("node_modules/") && existsSync(join(top, p)));
} catch (e) {
  console.error(`agent-test: could not read the diff — ${(e as Error).message.split("\n")[0]}`);
  process.exit(REFUSED);
}

// The census's own reading, so its stderr (UNMEASURED nodes, the reasons a row
// fired) reaches the operator unchanged.
const censusArgs = ["bun", flag("census") ?? join(import.meta.dir, "census-routing.ts"), "--root", root];
if (base) censusArgs.push("--base", base);
const census = Bun.spawnSync(censusArgs, { stdout: "pipe", stderr: "pipe" });
const censusErr = census.stderr.toString();
process.stderr.write(censusErr);
if (census.exitCode !== 0 || /UNMEASURED/.test(censusErr)) {
  console.error(`agent-test: could not read the diff — census-routing exited ${census.exitCode}${/UNMEASURED/.test(censusErr) ? " with UNMEASURED nodes" : ""}`);
  process.exit(REFUSED);
}
const censusTests = census.stdout
  .toString()
  .trim()
  .replace(/^bun test\s*/, "")
  .split(/\s+/)
  .filter(Boolean);

const tests = [...new Set([...testFiles, ...censusTests])];
const arg = (p: string) => (p.startsWith("-") ? `./${p}` : p); // a leading - would parse as a bun option
const quote = (p: string) => (/^[\w@%+=:,./-]+$/.test(p) ? p : `'${p.replace(/'/g, `'\\''`)}'`);
if (tests.length === 0) {
  console.error("agent-test: ran nothing — the diff changes no test file and the census routes none");
  process.exit(REFUSED);
}

if (argv.includes("--print")) {
  console.log(`bun test ${tests.map(arg).map(quote).join(" ")}`);
  process.exit(0);
}
const run = Bun.spawnSync(["bun", "test", ...tests.map(arg)], { cwd: top, stdout: "inherit", stderr: "inherit" });
process.exit(run.exitCode ?? REFUSED);
