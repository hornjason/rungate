import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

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
const FLEET = /hornjason\/|rungate-bot|\/Users\/jhorn|agent-workbench|asaCommandCenter|nuc01|fleetglass|agentgrit|pai-harness|coord-ddb|\bDDB\b/;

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
    expect(fleetLines("// ok\n// signed as rungate-bot\n")).toEqual(["2: // signed as rungate-bot"]);
  });

  for (const file of COMMENT_ONLY_FILES) {
    test(file, () => {
      const hits = fleetLines(readFileSync(join(ROOT, file), "utf8"))
        // Step 4 of #5133 moves this default into config; it is code, not a comment.
        .filter(h => !h.includes("AI_REVIEW_LAND_OPS_ACCOUNT"));
      expect(hits).toEqual([]);
    });
  }
});
