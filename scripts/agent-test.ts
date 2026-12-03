/**
 * #3486 (Claim 6) — the one command an agent runs before it commits: the test
 * files its diff changes, plus the `bun test` line `scripts/census-routing.ts`
 * prints. AGENTS.md points here through `dev.agentTestCmd`.
 *
 *   bun scripts/agent-test.ts [--root <dir>] [--base <ref>] [--print]
 *
 * `--print` prints the `bun test …` line instead of running it.
 *
 * Exits non-zero in the two cases a quiet exit would read as "nothing to run":
 *   - the census cannot read the diff (its own exit code is passed through
 *     as a refusal that names the diff), and
 *   - the diff changed no test file and the census routed none either.
 *
 * The diff is read by `changesFor`, the function the census reads it through,
 * so the two halves of the command cannot disagree about what changed.
 */
import { existsSync } from "fs";
import { join } from "path";
import { changesFor } from "./census-routing";

/** The single refusal code: one site, so a mutant of it is one edit. */
export const REFUSED = 2;

const argv = process.argv.slice(2);
const flag = (n: string) => {
  const i = argv.indexOf(`--${n}`);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : undefined;
};
const root = flag("root") ?? process.cwd();
const base = flag("base");

let testFiles: string[];
try {
  testFiles = changesFor(root, base)
    .map(c => c.path)
    .filter(p => /\.test\.tsx?$/.test(p) && !p.startsWith("node_modules/") && existsSync(join(root, p)));
} catch (e) {
  console.error(`agent-test: could not read the diff — ${(e as Error).message.split("\n")[0]}`);
  process.exit(REFUSED);
}

// The census's own reading, so its stderr (UNMEASURED nodes, the reasons a row
// fired) reaches the operator unchanged.
const censusArgs = ["bun", join(import.meta.dir, "census-routing.ts"), "--root", root];
if (base) censusArgs.push("--base", base);
const census = Bun.spawnSync(censusArgs, { stdout: "pipe", stderr: "inherit" });
if (census.exitCode !== 0) {
  console.error(`agent-test: could not read the diff — census-routing exited ${census.exitCode}`);
  process.exit(REFUSED);
}
const censusTests = census.stdout
  .toString()
  .trim()
  .replace(/^bun test\s*/, "")
  .split(/\s+/)
  .filter(Boolean);

const tests = [...new Set([...testFiles, ...censusTests])];
if (tests.length === 0) {
  console.error("agent-test: ran nothing — the diff changes no test file and the census routes none");
  process.exit(REFUSED);
}

if (argv.includes("--print")) {
  console.log(`bun test ${tests.join(" ")}`);
  process.exit(0);
}
const run = Bun.spawnSync(["bun", "test", ...tests], { cwd: root, stdout: "inherit", stderr: "inherit" });
process.exit(run.exitCode ?? REFUSED);
