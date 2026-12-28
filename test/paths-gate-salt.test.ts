import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";

setDefaultTimeout(90_000); // above the 30 s inner spawn bound (#550)
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { workStoreRoot } from "../lib/paths.ts";

/**
 * #5269: where an install's gate salt lives. Every case here mints or plants a
 * salt, so the run is pinned to a scratch directory first: `RUNGATE_WORK_DIR`,
 * `HARNESS_ROOT` and `HOME` all point inside one `mkdtemp`, and the sandbox
 * assertion below runs before any case that could write.
 */

const saved: Record<string, string | undefined> = {};
const KEYS = ["RUNGATE_WORK_DIR", "HARNESS_ROOT", "HOME"] as const;
let SANDBOX = "";

beforeAll(() => {
  SANDBOX = realpathSync(mkdtempSync(join(tmpdir(), "paths-gate-salt-")));
  for (const k of KEYS) saved[k] = process.env[k];
  process.env.HOME = join(SANDBOX, "home");
  process.env.RUNGATE_WORK_DIR = join(SANDBOX, "work");
  process.env.HARNESS_ROOT = join(SANDBOX, "harness");
});

afterAll(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  if (SANDBOX) rmSync(SANDBOX, { recursive: true, force: true });
});

const SRC = join(import.meta.dir, "..", "lib", "paths.ts");
const LIVE = "export const GATE_SALT_OFF_PACKAGE = 1;";
const DEAD = "export const GATE_SALT_OFF_PACKAGE = 0;";
const PLANTED = "PLANTED-BY-THE-PACKAGE-FOLDER\n";

const PROBE = `
import { existsSync } from "fs";
import { gateSaltPath, ensureGateSalt } from "./lib/paths";
try {
  const path = gateSaltPath();
  const minted = process.argv[2] === "mint" ? ensureGateSalt() : null;
  console.log(JSON.stringify({ ok: true, path, minted }));
} catch (e: any) {
  console.log(JSON.stringify({ ok: false, message: String(e && e.message) }));
}
`;

/** A copy of lib/paths.ts at `<dir>/lib/paths.ts`, with its probe beside it. */
function installCopy(dir: string, mutant: boolean): void {
  mkdirSync(join(dir, "lib"), { recursive: true });
  let src = readFileSync(SRC, "utf8");
  // the constant appears exactly once, so no branch can inline its own check past the mutation
  expect(src.split(LIVE).length - 1).toBe(1);
  if (mutant) src = src.replace(LIVE, DEAD);
  writeFileSync(join(dir, "lib", "paths.ts"), src);
  writeFileSync(join(dir, "probe.ts"), PROBE);
}

function probe(dir: string, mode: string, env: Record<string, string | undefined>) {
  const childEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries({ ...process.env, ...env })) if (v !== undefined) childEnv[k] = v;
  for (const [k, v] of Object.entries(env)) if (v === undefined) delete childEnv[k];
  const r = spawnSync("bun", ["run", join(dir, "probe.ts"), mode], { cwd: dir, encoding: "utf8", env: childEnv, timeout: 30_000 });
  const line = (r.stdout || "").trim().split("\n").pop() || "";
  try {
    return JSON.parse(line) as { ok: boolean; path?: string; minted?: string | null; message?: string };
  } catch {
    throw new Error(`probe did not report: status=${r.status}\nstdout:${r.stdout}\nstderr:${r.stderr}`);
  }
}

describe("#5269 the gate salt is the install's own, never the package folder's", () => {
  test("a root with no salt mints its own: 0600, 64 hex, in that root", () => {
    const root = join(SANDBOX, "checkout");
    const dir = join(SANDBOX, "probe-checkout");
    installCopy(dir, false);
    const r = probe(dir, "mint", { HARNESS_ROOT: root });
    expect(r.ok).toBe(true);
    expect(r.path).toBe(join(root, "gates", ".gate-salt"));
    expect(r.minted).toBe(r.path!);
    expect(statSync(r.path!).mode & 0o777).toBe(0o600);
    expect(readFileSync(r.path!, "utf8").trim()).toMatch(/^[0-9a-f]{64}$/);
  });

  for (const via of ["HARNESS_ROOT", "the module's own folder"] as const) {
    test(`a package folder under node_modules holding a salt is never read (${via})`, () => {
      const work = join(SANDBOX, `work-${via.length}`);
      const pkg = join(SANDBOX, `via-${via.length}`, "node_modules", "rungate");
      mkdirSync(join(pkg, "gates"), { recursive: true });
      writeFileSync(join(pkg, "gates", ".gate-salt"), PLANTED);
      installCopy(pkg, false);
      const env = { RUNGATE_WORK_DIR: work, HARNESS_ROOT: via === "HARNESS_ROOT" ? pkg : undefined };
      const r = probe(pkg, "mint", env);
      expect(r.ok).toBe(true);
      expect(r.path).toBe(join(work, "gates", ".gate-salt"));
      expect(r.minted).toBe(r.path!);
      const minted = readFileSync(r.path!, "utf8");
      expect(minted.trim()).toMatch(/^[0-9a-f]{64}$/);
      expect(minted).not.toBe(PLANTED);
      expect(readFileSync(join(pkg, "gates", ".gate-salt"), "utf8")).toBe(PLANTED);
      // the minted salt outlives the package folder: it is not inside it
      expect(r.path!.includes(`${sep}node_modules${sep}`)).toBe(false);
    });

    test(`mutant: with the package-folder exclusion off the planted salt is the one in use (${via})`, () => {
      const work = join(SANDBOX, `mwork-${via.length}`);
      const pkg = join(SANDBOX, `mvia-${via.length}`, "node_modules", "rungate");
      mkdirSync(join(pkg, "gates"), { recursive: true });
      writeFileSync(join(pkg, "gates", ".gate-salt"), PLANTED);
      writeFileSync(join(pkg, "HARNESS.md"), "# marker\n"); // so the unguarded copy resolves its own folder instead of refusing
      installCopy(pkg, true);
      const env = { RUNGATE_WORK_DIR: work, HARNESS_ROOT: via === "HARNESS_ROOT" ? pkg : undefined };
      const r = probe(pkg, "default", env);
      // the run reached the mechanism: the live copy answers the work store, this one answers the package folder
      expect(r.ok).toBe(true);
      expect(r.path).toBe(join(pkg, "gates", ".gate-salt"));
    });
  }
});

describe("#5269 sandbox", () => {
  test("the work store resolves inside the scratch directory, never the real home", () => {
    expect(SANDBOX.length).toBeGreaterThan(5);
    expect(workStoreRoot().startsWith(SANDBOX + sep)).toBe(true);
    expect(process.env.HARNESS_ROOT!.startsWith(SANDBOX + sep)).toBe(true);
    expect(process.env.HOME!.startsWith(SANDBOX + sep)).toBe(true);
  });
});

describe("#5269 the close guard reads the salt the gates sign with", () => {
  const HOOK = readFileSync(join(import.meta.dir, "..", "hooks", "IssueCloseGuard.hook.ts"), "utf8");
  test("IssueCloseGuard resolves its salt through gateSaltPath() and names no salt path of its own", () => {
    expect(HOOK).toContain("gateSaltPath(process.env.HARNESS_ROOT || resolve(import.meta.dir, \"..\"))");
    expect(HOOK.includes("gateSaltPath(HARNESS_ROOT)")).toBe(false); // the utils default is ~/Projects/rungate, not the root the gates use
    expect(HOOK).toContain("import { gateSaltPath } from '../lib/paths';");
    expect(HOOK.includes("'.gate-salt'")).toBe(false);
  });
});

describe("#5269 an installed package with no work-store variable set", () => {
  test("HOME and RUNGATE_WORK_DIR both unset: the salt path is absolute, never cwd-relative", () => {
    const pkg = join(SANDBOX, "nohome", "node_modules", "rungate");
    installCopy(pkg, false);
    const r = probe(pkg, "path", { HOME: undefined, RUNGATE_WORK_DIR: undefined, HARNESS_ROOT: pkg });
    expect(r.ok).toBe(true);
    expect(r.path!.startsWith("/")).toBe(true);
    expect(r.path!.endsWith(join(".rungate", "gates", ".gate-salt"))).toBe(true);
    expect(r.path!.includes(`${sep}node_modules${sep}`)).toBe(false);
  });
});

describe("#5269 a caller that names its root", () => {
  test("gateSaltPath(root) answers under that root and never reaches harnessRoot()'s refusal", () => {
    const dir = join(SANDBOX, "named-root");
    installCopy(dir, false); // a copy with no HARNESS.md beside it
    writeFileSync(join(dir, "named.ts"), `import { gateSaltPath } from "./lib/paths";\nconsole.log(JSON.stringify({ ok: true, path: gateSaltPath(${JSON.stringify(join(SANDBOX, "elsewhere"))}) }));\n`);
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined && k !== "HARNESS_ROOT") env[k] = v;
    const r = spawnSync("bun", ["run", join(dir, "named.ts")], { cwd: dir, encoding: "utf8", env, timeout: 30_000 });
    const out = JSON.parse((r.stdout || "").trim().split("\n").pop() || "{}");
    expect(out.path).toBe(join(SANDBOX, "elsewhere", "gates", ".gate-salt"));
  });
});
