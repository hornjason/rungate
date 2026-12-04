/**
 * #3595: CI hands the suite the built-in token for repository reads, and the
 * PAT only for board reads, under its own name.
 *
 * Before: `ci.yml` and `release.yml` set `GITHUB_TOKEN` to rungate-bot's PAT,
 * so every live reading in the suite spent that account's 5000/h core quota —
 * the bucket the lanes' own calls draw on (agent-workbench #630, #634).
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "fs";
import { join } from "path";
import { resolveGitHubToken } from "../lib/github";
import { boardGhEnv, readProjectFieldIdentity, readProjectFieldValues } from "../lib/live-issues";

const root = join(import.meta.dir, "..");
const read = (p: string) => readFileSync(join(root, p), "utf-8");

describe("#3595 resolveGitHubToken by purpose", () => {
  test("a repository reading never sees the board token", () => {
    expect(resolveGitHubToken({ RUNGATE_BOARD_TOKEN: "pat" })).toBeUndefined();
    expect(resolveGitHubToken({ RUNGATE_BOARD_TOKEN: "pat", GITHUB_TOKEN: "built-in" })).toBe("built-in");
    expect(resolveGitHubToken({ RUNGATE_BOARD_TOKEN: "pat", GITHUB_TOKEN: "built-in" }, "repo")).toBe("built-in");
  });

  test("a board reading gets the board token, trimmed", () => {
    expect(resolveGitHubToken({ RUNGATE_BOARD_TOKEN: "pat\n", GITHUB_TOKEN: "built-in" }, "board")).toBe("pat");
  });

  test("in Actions, a board reading with the board token unset gets NOTHING — never the built-in token", () => {
    const env = { GITHUB_ACTIONS: "true", GITHUB_TOKEN: "built-in", GH_TOKEN: "also" };
    expect(resolveGitHubToken(env, "board")).toBeUndefined();
    expect(resolveGitHubToken({ ...env, RUNGATE_BOARD_TOKEN: "  " }, "board")).toBeUndefined();
  });

  test("off Actions, an operator's own credential still answers a board reading", () => {
    expect(resolveGitHubToken({ GITHUB_TOKEN: "mine" }, "board")).toBe("mine");
  });
});

describe("#3595 boardGhEnv — what the board reader's `gh` is run with", () => {
  test("the board token replaces GITHUB_TOKEN, and GH_TOKEN is dropped", () => {
    const r = boardGhEnv({ GITHUB_ACTIONS: "true", GITHUB_TOKEN: "built-in", GH_TOKEN: "x", RUNGATE_BOARD_TOKEN: "pat" });
    if ("refused" in r) throw new Error(r.refused);
    expect(r.env.GITHUB_TOKEN).toBe("pat");
    expect("GH_TOKEN" in r.env).toBe(false);
  });

  test("in Actions with the board token unset it refuses BY NAME", () => {
    const r = boardGhEnv({ GITHUB_ACTIONS: "true", GITHUB_TOKEN: "built-in" });
    expect("refused" in r && r.refused).toContain("RUNGATE_BOARD_TOKEN");
    expect("refused" in r && r.refused).toContain("UNMEASURED");
  });

  test("off Actions with no board token it keeps today's behaviour: ambient env, GH_TOKEN dropped", () => {
    const r = boardGhEnv({ GITHUB_TOKEN: "mine", GH_TOKEN: "x" });
    if ("refused" in r) throw new Error(r.refused);
    expect(r.env.GITHUB_TOKEN).toBe("mine");
    expect("GH_TOKEN" in r.env).toBe(false);
  });
});

describe("#3595 the workflows hand over both tokens, each under its own name", () => {
  const PAT = "${{ secrets.RUNGATE_PROJECT_TOKEN }}";
  // release.yml left this list with ADR-042 Decision 1 (#3666, SC-2841): its
  // suite no longer executes the live-board items, and
  // test/live-board-items.test.ts asserts it hands no board PAT.
  for (const file of [".github/workflows/ci.yml", ".github/workflows/board-conformance.yml", ".github/workflows/status-issue.yml"]) {
    test(`${file}: RUNGATE_BOARD_TOKEN is the PAT and GITHUB_TOKEN is not`, () => {
      const yml = read(file);
      expect(yml).toContain(`RUNGATE_BOARD_TOKEN: ${PAT}`);
      expect(yml, "the PAT still reaches the suite as GITHUB_TOKEN").not.toMatch(
        /^\s*GITHUB_TOKEN: \$\{\{ secrets\.RUNGATE_PROJECT_TOKEN \}\}/m,
      );
    });
  }

  for (const file of [".github/workflows/ci.yml", ".github/workflows/release.yml"]) {
    test(`${file}: the suite's GITHUB_TOKEN is the job's own`, () => {
      expect(read(file)).toMatch(/^\s*GITHUB_TOKEN: \$\{\{ (github\.token|secrets\.GITHUB_TOKEN) \}\}/m);
    });
  }
});

describe("#3595 the board readers use the board credential by default", () => {
  test("readProjectFieldIdentity and readProjectFieldValues default to ghForBoard, not ghWithoutGhToken", () => {
    for (const fn of [readProjectFieldIdentity, readProjectFieldValues]) {
      const src = fn.toString();
      expect(src, `${fn.name} lost its ghForBoard default, so CI board reads spend the repository token again`).toContain("ghForBoard");
      expect(src).not.toContain("ghWithoutGhToken");
    }
  });

  test("board-conformance.yml's hand-edits command, which reads board events, gets the board token", () => {
    expect(read(".github/workflows/board-conformance.yml")).toContain(
      'GITHUB_TOKEN="${RUNGATE_BOARD_TOKEN:-}" bun scripts/hand-edits.ts',
    );
  });
});

describe("#3595 status-view's two ProjectV2 reads take the board token", () => {
  const src = read("scripts/status-view.ts");
  test("the Ready lane and the board link go through boardOf, which swaps in the board-token gh", () => {
    expect(src).toContain("const boardOf = (gh: Gh): Gh => (gh === liveGh ? liveBoardGh : gh);");
    expect(src).toContain("gh = boardOf(gh);");
    expect(src).toContain("ghJson<{ data?: { node?: { url?: string } } }>(boardOf(gh), [");
    expect(src, "the board gh takes its env from boardGhEnv, not the ambient one").toContain("env: e.env");
  });
});
