/**
 * #4672: a "How to customize" row that names a runner key must name the key
 * the scaffold actually places that workflow with.
 *
 * #4620 put ai-review-answered.yml on `ci.boardRunner` (falling back to
 * `ci.runner`) but its row kept saying "Set `ci.runner`", so an agent in a
 * consumer that sets both keys was told to move the workflow with the wrong
 * one. The table is generated from `OWNED_FILES`, so the rows are read here
 * from the generator and held against the bytes `createCiWorkflows` writes.
 *
 * The fixture sets the two keys to different values, so a workflow's
 * `runs-on:` says which key placed it. With one value, both keys would read
 * alike and no row could be wrong.
 */
import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { OWNED_FILES } from "../lib/scaffold/owned-files";
import { createCiWorkflows } from "../lib/scaffold/steps";

setDefaultTimeout(30_000);

const RUNNER = "mini-linux";
const BOARD_RUNNER = "fg-board";
const REVIEW_RUNNER = "fg-review";

const root = mkdtempSync(join(tmpdir(), "rungate-4672-"));
mkdirSync(join(root, ".github", "workflows"), { recursive: true });
mkdirSync(join(root, ".claude", "rungate"), { recursive: true });
writeFileSync(
  join(root, ".claude", "rungate", "config.json"),
  JSON.stringify(
    { project: "runner-key-fixture", ci: { runner: RUNNER, boardRunner: BOARD_RUNNER, reviewRunner: REVIEW_RUNNER } },
    null,
    2,
  ) + "\n",
);
createCiWorkflows(root, [], { force: true });
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** Every distinct `runs-on:` value a generated workflow carries. */
function runsOn(path: string): string[] {
  const file = join(root, path);
  if (!existsSync(file)) return [];
  const values = new Set<string>();
  for (const line of readFileSync(file, "utf-8").split("\n")) {
    const t = line.trim();
    if (!t.startsWith("runs-on:")) continue;
    values.add(t.slice("runs-on:".length).trim().replaceAll('"', ""));
  }
  return [...values];
}

const workflowRows = OWNED_FILES.filter(
  (r) => r.path.startsWith(".github/workflows/") && runsOn(r.path).length > 0,
);
const namesBoard = (c: string) => c.includes("`ci.boardRunner`");
const namesRunner = (c: string) => c.includes("`ci.runner`");

describe("#4672 owned-files rows name the runner key that places the workflow", () => {
  test("premise: at least four workflows run on the board runner, and some on ci.runner", () => {
    const onBoard = workflowRows.filter((r) => runsOn(r.path).every((v) => v === BOARD_RUNNER));
    const onRunner = workflowRows.filter((r) => runsOn(r.path).includes(RUNNER));
    expect(onBoard.length).toBeGreaterThanOrEqual(4);
    expect(onRunner.length).toBeGreaterThan(0);
  });

  test("a row that names ci.runner and not ci.boardRunner is for a workflow on ci.runner", () => {
    const named = workflowRows.filter((r) => namesRunner(r.customize) && !namesBoard(r.customize));
    // #5120 moved ai-review-unmeasured.yml, the last such row, to ci.boardRunner,
    // so no row names ci.runner alone today and this set is empty. The loop
    // still fails the day a row names ci.runner for a workflow on the board
    // runner (or the reverse), so it is not a count guard like the test below.
    for (const r of named) {
      expect(
        runsOn(r.path).includes(RUNNER),
        `${r.path} runs on ${runsOn(r.path).join(",")}: "${r.customize}"`,
      ).toBe(true);
    }
  });

  test("a row that names ci.boardRunner is for a workflow on ci.boardRunner", () => {
    const named = workflowRows.filter((r) => namesBoard(r.customize));
    expect(named.length).toBeGreaterThan(0);
    for (const r of named) {
      expect(
        runsOn(r.path).every((v) => v === BOARD_RUNNER),
        `${r.path} runs on ${runsOn(r.path).join(",")}: "${r.customize}"`,
      ).toBe(true);
    }
  });
});

describe("#5231 the ai-review row names ci.reviewRunner, the key that places its job", () => {
  test("the row names ci.reviewRunner and the review job runs on it", () => {
    const row = OWNED_FILES.find((r) => r.path === ".github/workflows/ai-review.yml");
    expect(row?.customize).toContain("`ci.reviewRunner`");
    const parsed = Bun.YAML.parse(readFileSync(join(root, ".github/workflows/ai-review.yml"), "utf-8")) as any;
    expect(parsed.jobs["ai-review"]["runs-on"]).toBe(REVIEW_RUNNER);
  });
});
