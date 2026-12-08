import { describe, expect, test } from "bun:test";
import { spawnSync } from "child_process";
import { mkdtempSync, readdirSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { AUDIT_WRITE_FLAGS, auditWriteFlagRefusal } from "../lib/scaffold/setup-steps";

// #4066: an audit run (no --fix) must not apply the flags that write to GitHub or the config.
const SCRIPT = join(import.meta.dir, "..", "scripts", "scaffold-project.ts");

describe("#4066: an audit refuses the write flags", () => {
  test("each write flag, without --fix, is refused with its name", () => {
    for (const flag of AUDIT_WRITE_FLAGS) {
      const refusal = auditWriteFlagRefusal(["/p", flag], false);
      expect(refusal).not.toBeNull();
      expect(refusal).toContain(flag);
    }
  });

  test("the = spelling is refused too, and several flags are all named", () => {
    expect(auditWriteFlagRefusal(["/p", "--hold-labels=a,b"], false)).toContain("--hold-labels");
    const both = auditWriteFlagRefusal(["/p", "--board", "new", "--merge-settings"], false) ?? "";
    expect(both).toContain("--board");
    expect(both).toContain("--merge-settings");
  });

  test("with --fix the same flags are not refused", () => {
    for (const flag of AUDIT_WRITE_FLAGS) expect(auditWriteFlagRefusal(["/p", flag], true)).toBeNull();
  });

  test("an audit with no write flag, or a bare --setup (a read in an audit), is not refused", () => {
    expect(auditWriteFlagRefusal(["/p"], false)).toBeNull();
    expect(auditWriteFlagRefusal(["/p", "--setup"], false)).toBeNull();
  });

  test("the script exits 1 before running anything, and writes nothing to the project", () => {
    for (const flag of ["--merge-settings", "--board", "--bot"]) {
      const d = mkdtempSync(join(tmpdir(), "audit-write-flags-"));
      try {
        const extra = flag === "--bot" ? [flag, "some-bot"] : [flag];
        const r = spawnSync("bun", [SCRIPT, d, ...extra], { encoding: "utf8" });
        expect(r.status).toBe(1);
        expect(r.stderr).toContain("an audit (no --fix) writes nothing outside its clone");
        expect(r.stderr).toContain(flag);
        expect(r.stdout).not.toContain("Detected project type"); // refused before the run began
        expect(readdirSync(d)).toEqual([]);
      } finally {
        rmSync(d, { recursive: true, force: true });
      }
    }
  }, 30_000);

  test("the writers refuse inside, and a plain audit is not a refusal (round 4)", async () => {
    const { applySetupFlags } = await import("../lib/scaffold/setup-steps");
    const { scaffoldBoardStep } = await import("../lib/scaffold/board-step");
    const d = mkdtempSync(join(tmpdir(), "audit-writers-"));
    try {
      const plain = await applySetupFlags(d, [d, "--setup"], true);
      expect(plain.unmeasured).toBe(0);
      expect(plain.lines.join("\n")).not.toContain("an audit (no --fix)");
      expect(await scaffoldBoardStep(d, { kind: "on", board: "new", holdLabels: undefined } as never, true)).toBe(1);
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  }, 30_000);
});
