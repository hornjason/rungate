/**
 * #5405: the grammar reader (`lib/close-flow.ts`) may only CLEAR a line main refuses when the line closes nothing. This test
 * generates a corpus of lines spliced from pieces (a close word split across a print, a writer, a runner) and runs each through
 * main's reader (`origin/main`, unpacked by `readerAt`) and this branch's. It fails on any line main refuses that the branch
 * passes, which is the widening P-149 forbids. A runner alone on its own line must read exactly as main reads it. When
 * `origin/main` is not fetched the test fails loudly: a skip would read green with nothing compared.
 */
import { describe, expect, test } from "bun:test";
import { branchReader, readerAt } from "../scripts/close-guard-replay";

const ROOT = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const G = "g" + "h";
const C = "clo" + "se";

const PIECES = [
  `printf '%s%s issue %s%s 5' g h cl ose`,
  `for f in g "h issue cl" "ose 5"; do printf "$f"; done`,
  `echo -n ${G} issue ${C} 5`,
];
const HEREDOC_PAIRS: Array<[string, string[]]> = [
  ["cat > /tmp/s <<'EOF'", ["bash /tmp/./s", "bash /tmp//s", "cd /tmp && bash s", ". /tmp/./s", "chmod +x /tmp/s && /tmp/./s", "cd /tmp/x && bash ./s", "rg --pre /tmp/s x ."]],
  ["cat > ~/s.sh <<EOF", ["bash '/Users/me/s.sh'", "bash ~/s.sh", "cd ~ && bash s.sh"]],
];
const WRITERS = ["> r.sh", ">> r.sh", ">&2r.sh", "&> r.sh", "1<>r.sh", "| tee r.sh", "| tee -a r.sh", "| sponge r.sh", "| /usr/bin/tee r.sh", '| "tee" r.sh', "| \\tee r.sh", "| cp /dev/stdin r.sh", "| dd of=r.sh"];
const RUNNERS = ["bash r.sh", "sh r.sh", ". r.sh", "source r.sh", "command sh r.sh", "nice sh r.sh", "env bash r.sh", 'eval "$(cat r.sh)"', "xargs sh -c < r.sh"];
const PIPED = ["| sh", "| bash", "|& sh", "| (sh)", "| mksh", "| command sh", "| nice sh", "| xargs sh -c"];
const PERL = [`perl -e 'print 1%system("${G} issue ${C} 5")'; bash run.sh`, `perl -ne 'print' -e system+g.h,issue,cl.ose,5 f; bash run.sh`];

function corpus(): string[] {
  const out: string[] = [];
  for (const p of PIECES) {
    for (const w of WRITERS) for (const r of RUNNERS) out.push(`${p} ${w}; ${r}`);
    for (const r of PIPED) out.push(`${p} ${r}`);
  }
  for (const p of PIECES) for (const [w, runs] of HEREDOC_PAIRS) for (const r of runs) out.push(`${w}\n${p}\nEOF\n${r}`);
  out.push(...PERL, ...RUNNERS.map(r => r));
  return out;
}

describe("#5405 the grammar reader against main's, on a spliced corpus", async () => {
  const have = Bun.spawnSync(["git", "-C", ROOT, "rev-parse", "--verify", "-q", "origin/main"]).exitCode === 0;
  test("origin/main is fetched (never skipped silently)", () => {
    expect(have).toBe(true);
  });
  if (!have) return;
  const main = await readerAt("origin/main", ROOT);
  const branch = await branchReader(ROOT);
  const lines = corpus();

  test("the corpus is not empty", () => {
    expect(lines.length).toBeGreaterThan(300);
  });

  test("no line main refuses reads none on the branch", () => {
    const widened = lines.filter(l => main(l).kind !== "none" && branch(l).kind === "none");
    expect(widened).toEqual([]);
  });

  test("a runner alone on its line reads as main reads it", () => {
    const diff = RUNNERS.filter(r => (main(r).kind === "none") !== (branch(r).kind === "none") && main(r).kind !== "none");
    expect(diff).toEqual([]);
  });
});
