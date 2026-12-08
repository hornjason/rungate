import { existsSync } from "fs";
import { join } from "path";
import type { BoardFlags } from "../board-init";

/**
 * `scaffold --board` / `--hold-labels` (SC-2845): run the `board-init` command in its own
 * process. The command belongs to the board package (config/package-boundaries.json), so
 * the scaffold never imports it: SC-2837 refuses a core command that reaches a script the
 * table gave away. Absent script is a refusal with its reason, never a silent skip.
 */
export function boardInitArgs(projectPath: string, flags: Extract<BoardFlags, { kind: "on" }>): string[] {
  return [
    "--project-root", projectPath, "--write", "--keys-and-labels",
    ...(flags.board !== "new" ? ["--board", flags.board] : []),
    ...(flags.holdLabels ? [`--hold-labels=${flags.holdLabels.join(",")}`] : []),
  ];
}

export async function scaffoldBoardStep(projectPath: string, flags: Extract<BoardFlags, { kind: "on" }>, audit = false): Promise<number> {
  // #4066: scaffold-project refuses --board / --hold-labels in an audit before this runs; `audit` stays so a caller that reaches it anyway says so.
  if (audit) {
    console.error("board: refused — an audit (no --fix) writes nothing, and --board and --hold-labels write to GitHub and the config (ADR-047). Add --fix to apply.");
    return 1;
  }
  console.log("\nBoard:");
  const script = join(import.meta.dir, "..", "..", "bin", "rungate.ts");
  if (!existsSync(script)) {
    console.error("board: UNMEASURED — bin/rungate.ts is not in this install, so no board was made or adopted.");
    return 1;
  }
  const r = Bun.spawnSync(["bun", script, "board-init", ...boardInitArgs(projectPath, flags)], { stdout: "inherit", stderr: "inherit" });
  return r.exitCode ?? 1;
}
