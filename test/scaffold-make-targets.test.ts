/**
 * #343 — the scaffold inferred one consumer's Makefile targets from the mere
 * existence of a Makefile.
 *
 *     start:   existsSync(makefile) ? "make dev-all" : "bun run dev"
 *     rebuild: existsSync(makefile) ? "make rebuild" : undefined
 *
 * `dev-all` and `rebuild` are target names, not a property of having a
 * Makefile. A project with a Makefile and neither target got both commands
 * written into its `rungate.json`, and the failure surfaces much later as
 * `make: *** No rule to make target 'rebuild'` — read as a broken build
 * rather than as a scaffold that guessed.
 *
 * `scripts/scaffold-rungate-config.ts:66` already tested for the target
 * (`/^rebuild/m`). This brings the two into line rather than inventing a
 * third behaviour; the parity is asserted below, because two inference sites
 * drifting is how one of them came to be wrong.
 *
 * #5415 applies the same reason to the third inference: `dev.start` falls back
 * to `bun run dev` only when `package.json` declares a `dev` script, and is
 * left out otherwise. An existing config's `bun run <name>` with no such script
 * is named in an `AUDIT:` line and never rewritten.
 *
 * Covers SC-750 of GATE-CONTRACTS-SPEC.md.
 */
import { describe, test, expect, afterAll, beforeAll } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync } from "fs";
import { join } from "path";
import { generateOrAuditProjectHarness } from "../lib/scaffold/steps";

const REPO_ROOT = join(import.meta.dir, "..");
/** Created in `beforeAll`, not at module scope — see #437. */
let SCRATCH = "";
beforeAll(() => { SCRATCH = mkdtempSync(join(REPO_ROOT, ".scaffold-make-targets-")); });
afterAll(() => rmSync(SCRATCH, { recursive: true, force: true }));

let n = 0;
/** A project directory carrying exactly the Makefile given (or none). */
function project(makefile: string | null, scripts?: Record<string, string>): string {
  const dir = join(SCRATCH, `p${n++}`);
  mkdirSync(join(dir, ".claude"), { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify(scripts ? { name: "fixture", scripts } : { name: "fixture" }));
  if (makefile !== null) writeFileSync(join(dir, "Makefile"), makefile);
  return dir;
}

function harnessOf(dir: string): any {
  const actions: string[] = [];
  generateOrAuditProjectHarness(dir, actions);
  for (const p of [join(dir, ".claude", "rungate.json"), join(dir, ".claude", "rungate", "config.json")]) {
    try {
      return JSON.parse(readFileSync(p, "utf-8"));
    } catch {}
  }
  throw new Error(`no generated config found under ${dir}`);
}

/** An existing directory-layout config holding `dev.start`, plus a manifest. */
function configured(start: unknown, scripts?: Record<string, string>): { dir: string; cfg: string } {
  const dir = project(null, scripts);
  const rungateDir = join(dir, ".claude", "rungate");
  mkdirSync(rungateDir, { recursive: true });
  const cfg = join(rungateDir, "config.json");
  writeFileSync(cfg, JSON.stringify({ $schema: "rungate", project: "fixture", dev: { start } }, null, 2) + "\n");
  return { dir, cfg };
}

function auditLines(dir: string): string[] {
  const actions: string[] = [];
  generateOrAuditProjectHarness(dir, actions);
  return actions.filter((a) => a.startsWith("AUDIT:") && a.includes("dev.start"));
}

describe("#5415: an existing dev.start that names a missing script is reported, never rewritten", () => {
  test("`bun run dev` with no dev script prints one AUDIT line naming the key, the script and both fixes", () => {
    const { dir, cfg } = configured("bun run dev");
    // One run first lets the unrelated key repairs (board labels) settle, so the
    // byte comparison isolates what THIS audit does to the file.
    generateOrAuditProjectHarness(dir, []);
    const before = readFileSync(cfg, "utf-8");
    expect(before, "the fixture lost its dev.start").toContain("bun run dev");
    const lines = auditLines(dir);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("dev.start");
    expect(lines[0]).toContain('"dev"');
    expect(lines[0], "names the fix: set the key").toMatch(/set/i);
    expect(lines[0], "names the fix: delete the key").toMatch(/delete/i);
    expect(readFileSync(cfg, "utf-8"), "the audit rewrote the config").toBe(before);
  });

  test("the script exists: no line", () => {
    const { dir } = configured("bun run dev", { dev: "bun --watch index.ts" });
    expect(auditLines(dir)).toEqual([]);
  });

  test("a start that is not a `bun run` form: no line", () => {
    expect(auditLines(configured("make dev-all").dir)).toEqual([]);
    expect(auditLines(configured("npm run dev").dir)).toEqual([]);
  });

  test("`bun run <name>` that resolves to an installed bin, or a listed dependency, is not a gap", () => {
    const installed = configured("bun run vite", { dev: "x" });
    mkdirSync(join(installed.dir, "node_modules", ".bin"), { recursive: true });
    writeFileSync(join(installed.dir, "node_modules", ".bin", "vite"), "");
    expect(auditLines(installed.dir), "an installed bin is a working command").toEqual([]);

    const listed = configured("bun run vite", { dev: "x" });
    writeFileSync(join(listed.dir, "package.json"), JSON.stringify({ name: "fixture", scripts: { dev: "x" }, devDependencies: { vite: "^5" } }));
    expect(auditLines(listed.dir), "a listed dependency is not installed yet, not a gap").toEqual([]);

    const neither = configured("bun run vite", { dev: "x" });
    expect(auditLines(neither.dir), "no script, no bin, no dependency still fires").toHaveLength(1);
  });

  test("a `bun run <other>` names that script", () => {
    const { dir } = configured("bun run serve", { dev: "x" });
    const lines = auditLines(dir);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('"serve"');
  });

  test("an inherited Object.prototype key is not a declared script", () => {
    const { dir } = configured("bun run constructor", { dev: "x" });
    const lines = auditLines(dir);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('"constructor"');
  });

  test("a manifest that cannot be parsed is not reported as declaring no script", () => {
    const { dir } = configured("bun run dev");
    writeFileSync(join(dir, "package.json"), "{ not json");
    let lines: string[] = [];
    try {
      lines = auditLines(dir);
    } catch {
      // A refusal elsewhere in the scaffold is acceptable; a false "declares
      // no script" claim about a file that was never read is not.
    }
    expect(lines).toEqual([]);
  });

  test("the monolith layout is audited the same way", () => {
    const dir = project(null);
    writeFileSync(join(dir, ".claude", "rungate.json"), JSON.stringify({ project: "fixture", dev: { start: "bun run dev" } }, null, 2) + "\n");
    const lines = auditLines(dir);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('"dev"');
  });

  test("an absent dev.start: no line", () => {
    expect(auditLines(configured(undefined).dir)).toEqual([]);
  });
});

describe("#343: a make target is inferred from the target, not from the file", () => {
  test("a Makefile WITH both targets gets both commands", () => {
    // The positive control, and it has to come first: a change that simply
    // stopped emitting these would satisfy every negative case below.
    const h = harnessOf(project("dev-all:\n\techo dev\n\nrebuild:\n\techo rebuild\n"));
    expect(h.dev?.start).toBe("make dev-all");
    expect(h.prod?.rebuild).toBe("make rebuild");
  });

  test("a Makefile with NEITHER target gets neither command", () => {
    // The bug. Before #343 this project was handed `make dev-all` and
    // `make rebuild`, both of which fail with "No rule to make target".
    const h = harnessOf(project("build:\n\techo build\n\ntest:\n\techo test\n"));
    expect(h.dev?.start, "a target that does not exist was written into the config").not.toBe("make dev-all");
    expect(h.prod?.rebuild, "a rebuild target that does not exist was written into the config").toBeUndefined();
  });

  test("a Makefile with only ONE of them gets only that one", () => {
    // Each target is decided on its own. A single `hasMakefile` flag deciding
    // both is the shape of the original defect.
    const h = harnessOf(project("rebuild:\n\techo rebuild\n"));
    expect(h.prod?.rebuild).toBe("make rebuild");
    expect(h.dev?.start).not.toBe("make dev-all");
  });

  test("no Makefile and no dev script writes no dev.start (#5415)", () => {
    // `bun run dev` was written for a manifest that declares no `dev` script:
    // the command exits 1 with `Script not found "dev"`.
    const h = harnessOf(project(null));
    expect(h.dev, "the dev block is still written").toBeDefined();
    expect(h.dev.start).toBeUndefined();
    expect(h.prod?.rebuild).toBeUndefined();
  });

  test("a manifest declaring scripts.dev gets `bun run dev` (#5415)", () => {
    // The positive control: dropping the fallback altogether would satisfy the
    // case above.
    const h = harnessOf(project(null, { dev: "bun --watch index.ts" }));
    expect(h.dev?.start).toBe("bun run dev");
  });

  test("a Makefile's dev-all wins over a dev script (#5415)", () => {
    const h = harnessOf(project("dev-all:\n\techo dev\n", { dev: "bun --watch index.ts" }));
    expect(h.dev?.start).toBe("make dev-all");
  });

  test("a manifest with scripts but no dev script writes no dev.start (#5415)", () => {
    const h = harnessOf(project(null, { test: "bun test", start: "node server.js" }));
    expect(h.dev.start, "a `start` script is not inferred to be the dev server").toBeUndefined();
  });

  test("a target named as a SUBSTRING of another does not count", () => {
    // `rebuild-all:` is a different target. Matching it would reinstate the
    // guess with an extra step.
    const h = harnessOf(project("rebuild-all:\n\techo nope\n"));
    expect(h.prod?.rebuild).toBeUndefined();
  });

  test("the two inference sites agree — they drifted once already", () => {
    // `scripts/scaffold-rungate-config.ts` tested the target; `steps.ts`
    // tested the file. Nothing compared them, so one could be fixed and the
    // other left, which is how the harness ends up with two answers to the
    // same question.
    const other = readFileSync(join(REPO_ROOT, "scripts", "scaffold-rungate-config.ts"), "utf-8");
    expect(other, "the sibling no longer checks for the target").toMatch(/\^rebuild/);
    const steps = readFileSync(join(REPO_ROOT, "lib", "scaffold", "steps.ts"), "utf-8");
    expect(steps, "steps.ts is back to inferring from the file's existence").not.toMatch(
      /existsSync\(makefile\) \? "make /,
    );
  });
});

describe("#5415: a dev block with no start key is a valid config", () => {
  test("DevSchema accepts a block without `start`, and still refuses a non-string one", async () => {
    const { DevSchema } = await import("../lib/rungate-schema");
    const base = { apiBase: "http://localhost:3000", uiBase: "http://localhost:3000" };
    expect(DevSchema.safeParse(base).success, "a dev block with no start must validate").toBe(true);
    expect(DevSchema.safeParse({ ...base, start: 5 }).success, "a non-string start is still refused").toBe(false);
  });
});
