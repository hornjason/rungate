/**
 * Test preload (#4919, goal 4.3; the ruling is https://github.com/hornjason/rungate/issues/4747#issuecomment-7867946743):
 * a test process, and a child it spawns with `env: process.env`, reads no live gh login, keychain or HOME. A child spawned with no `env` option is NOT covered (bun 1.3.14: it sees the env bun started with; successor card).
 *
 * A local run that answers from the operator's login reports on the login, its keychain and its rate
 * limit, not on the committed tree (SUCCESS.md Claim 2), and a suite that can act as the owner's
 * account can also write to live GitHub state. #4476, #4497 and #4747 were each a local run red where
 * CI was green. This file is named in `bunfig.toml`'s `[test] preload`, after the tmpdir preload (it
 * lives under that run's TMPDIR), so a plain `bun test <file>` gets it as well as agent-test.
 *
 * Without the opt-in (`RUNGATE_LIVE_LOGIN=1`, set by `bun run test:live`) it:
 *   1. points `GH_CONFIG_DIR` at an empty folder in the run's TMPDIR, so gh finds no login file;
 *   2. off Actions, gives child processes a fixture HOME (an empty `.claude/settings.json` and the real
 *      `.gitconfig`, which a test that commits in a temp repo needs) with no `Library/Keychains` and no
 *      `.config/gh`;
 *   3. off Actions, removes `GH_TOKEN`, `GITHUB_TOKEN` and `GH_ENTERPRISE_TOKEN` from the run's
 *      environment: every agent session on a fleet laptop runs with rungate-bot's token set, so a token
 *      that passed would reach live GitHub as that account;
 *   4. puts a guard `gh` first on PATH. The guard runs the real `gh` (found on the original PATH) only
 *      on Actions (any call, with or without a token: no operator login exists there, and CI's `pull_request` board items must pass, ADR-042 Decision 4, SC-2839).
  *      Off Actions it records the call (arguments, working directory,
 *      the test file that was running), prints `REFUSED (live login)` and exits 97;
 *   5. fails the run, naming each recorded call, so a test that swallows the refusal is still red.
 * A test that puts its own stub `gh` first on PATH never meets the guard. With the opt-in the preload
 * does nothing at all: the opt-in is the one command that is allowed to read the login.
 *
 * Known limits. bun fixes the in-process `os.homedir()` when it starts (the measurement in fleetglass
 * `plugins/fleetglass/src/p055.ts`'s header), so the fixture HOME reaches child processes and
 * `process.env.HOME` readers only; a test that calls `homedir()` in its own process still sees the real
 * one. The guard sees `gh` started through PATH, not one started by an absolute path, and not one a test
 * starts with a PATH of its own that holds a real gh. The test file is the one `Bun.main` named at the
 * last `beforeEach` or `beforeAll`; a call made while a file loads is charged to the file before it.
 * On Actions the HOME stays as the runner has it: no login lives there, and a fixture would only change
 * what `bun install` and git find. The shape mirrors fleetglass P-055's `refuseUnderTest` and, for the
 * record-then-read pattern, `lib/no-network-preload.ts`.
 */
import { afterAll, beforeAll, beforeEach } from "bun:test";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";

/** The opt-in. `bun run test:live` sets it; agent-test removes it from the suite's environment. */
export const LIVE_LOGIN_ENV = "RUNGATE_LIVE_LOGIN";
/** The PATH the run started with: the guard runs the real `gh` found there. Kept when an outer run already set it. */
export const ORIG_PATH_ENV = "RUNGATE_LIVE_LOGIN_ORIG_PATH";
/** The refusal line: test/preload-live-login.test.ts spells the same prefix. */
export const REFUSED_PREFIX = "REFUSED (live login)";
export const GUARD_EXIT = 97;
const TOKEN_VARS = ["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN"] as const;

export type RefusedCall = { file: string; cwd: string; args: string };

/** The guard `gh`: a POSIX shell script, so a child of a child meets it as well as the test process. */
export function guardScript(dir: string, onActions: boolean): string {
  const q = (p: string) => `'${p.replace(/'/g, `'\\''`)}'`;
  // On Actions no operator login exists (a tokenless gh fails as not logged in), so every call passes to the real gh; refusing there failed CI on calls the successor card's refusal list owns.
  const pass = onActions ? `PATH="$${ORIG_PATH_ENV}" exec gh "$@"\n` : "";
  return `#!/bin/sh
${pass}file=$(cat ${q(join(dir, "current"))} 2>/dev/null)
printf '%s\\t%s\\t%s\\n' "$file" "$PWD" "$(printf %s "$*" | tr '\\n' ' ')" >> ${q(join(dir, "calls.tsv"))}
echo "${REFUSED_PREFIX}: a test ran gh with no token, which answers from the operator's login; put a stub gh first on PATH or run bun run test:live" >&2
exit ${GUARD_EXIT}
`;
}

/** Read the guard's record back, one entry per refused call. */
export function readRefusedCalls(dir: string): RefusedCall[] {
  const f = join(dir, "calls.tsv");
  if (!existsSync(f)) return [];
  return readFileSync(f, "utf8")
    .split("\n")
    .filter(l => l !== "")
    .map(l => {
      const [file = "", cwd = "", ...rest] = l.split("\t");
      return { file, cwd, args: rest.join("\t") };
    });
}

/** The end-of-run message: one line per recorded call, naming the test file and the gh arguments. */
export function refusalReport(calls: RefusedCall[]): string {
  const lines = calls.map(c => `  ${c.file || "(no test file)"}: gh ${c.args} (cwd ${c.cwd})`);
  return `${REFUSED_PREFIX}: ${calls.length} test call(s) ran gh with no token, which answers from the operator's login:\n${lines.join("\n")}\nPut a stub gh first on PATH in each, or run bun run test:live.`;
}

/** The temp root the tmpdir preload cut its per-run dir from: its parent when TMPDIR names that dir, else tmpdir(). */
function realTmpRoot(): string {
  const t = process.env.TMPDIR;
  return t && /\/rungate-test-run-[^\/]+\/?$/.test(t) ? dirname(t.replace(/\/+$/, "")) : tmpdir();
}

const isOptions = (v: unknown): boolean => typeof v === "object" && v !== null && !Array.isArray(v);

/** Node-style arguments (`file, args?, options?, callback?`): options get `env: process.env` when they name no `env`. Never mutates the caller's object. */
export function withDefaultEnvNode(args: unknown[]): unknown[] {
  const out = [...args];
  let i = 1;
  if (Array.isArray(out[i])) i++;
  if (isOptions(out[i])) {
    if ((out[i] as { env?: unknown }).env === undefined) out[i] = { ...(out[i] as object), env: process.env };
  } else {
    out.splice(i, 0, { env: process.env });
  }
  return out;
}

/** Bun-style arguments (`[cmd], options?` or `{ cmd, ...options }`): the same rule. */
export function withDefaultEnvBun(args: unknown[]): unknown[] {
  const out = [...args];
  if (Array.isArray(out[0])) {
    if (isOptions(out[1])) {
      if ((out[1] as { env?: unknown }).env === undefined) out[1] = { ...(out[1] as object), env: process.env };
    } else {
      out[1] = { env: process.env };
    }
  } else if (isOptions(out[0]) && (out[0] as { env?: unknown }).env === undefined) {
    out[0] = { ...(out[0] as object), env: process.env };
  }
  return out;
}

const NODE_SPAWNERS = ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"] as const;

/**
 * bun 1.3.14 hands a child spawned with no `env` option the env bun started with, not `process.env`, so
 * every write above reaches only a child that passes `env: process.env` (measured, #4935). Wrap each
 * spawn entry point so an absent `env` becomes `process.env`; an explicit one is the test's own and is
 * left alone. The node functions are patched on the CJS module object (`require`), because the ESM
 * namespace is read-only; a named import (`import { spawnSync } from "node:child_process"`) reads that object.
 */
function wrapSpawners(): void {
  const cp = require("node:child_process") as Record<string, (...a: unknown[]) => unknown>;
  for (const name of NODE_SPAWNERS) {
    const orig = cp[name];
    if (typeof orig !== "function") continue;
    const wrapped = function (this: unknown, ...a: unknown[]) {
      return orig.apply(this, withDefaultEnvNode(a));
    };
    // `util.promisify(exec)` finds its custom promisifier by symbol: carry every own property over.
    for (const key of Reflect.ownKeys(orig)) {
      if (key === "length" || key === "name" || key === "prototype") continue;
      const d = Object.getOwnPropertyDescriptor(orig, key);
      if (d) Object.defineProperty(wrapped, key, d);
    }
    // the custom promisifier calls the original `exec`/`execFile` by closure: wrap it too
    const custom = (orig as unknown as Record<symbol, unknown>)[Symbol.for("nodejs.util.promisify.custom")];
    if (typeof custom === "function") {
      Object.defineProperty(wrapped, Symbol.for("nodejs.util.promisify.custom"), {
        value: (...a: unknown[]) => (custom as (...x: unknown[]) => unknown)(...withDefaultEnvNode(a)),
        enumerable: false,
        configurable: true,
      });
    }
    cp[name] = wrapped;
  }
  for (const name of ["spawn", "spawnSync"] as const) {
    const orig = Bun[name] as (...a: unknown[]) => unknown;
    (Bun as unknown as Record<string, unknown>)[name] = (...a: unknown[]) => orig.apply(Bun, withDefaultEnvBun(a));
  }
}

function install(): void {
  const optedIn = process.env[LIVE_LOGIN_ENV] === "1";
  if (optedIn) return;
  // A nested `bun test` (a test spawning one) meets an outer guard already first on PATH: it adds none, so the nested test's own stub gh and a token it plants on purpose stay as it set them.
  if (process.env[ORIG_PATH_ENV] !== undefined) return;
  const onActions = process.env.GITHUB_ACTIONS === "true";
  // The guard's record must outlive the tmpdir preload's removal of the run dir (it runs first, in registration order, and would delete calls.tsv before report() reads it): keep the root beside that run dir, in the real temp root, and remove it in report().
  const root = mkdtempSync(join(realTmpRoot(), "rg-live-login-"));

  const ghDir = join(root, "gh-config");
  mkdirSync(ghDir);
  process.env.GH_CONFIG_DIR = ghDir;

  if (!onActions) {
    const real = process.env.HOME ?? homedir();
    const home = join(root, "home");
    mkdirSync(join(home, ".claude"), { recursive: true });
    writeFileSync(join(home, ".claude", "settings.json"), "{}\n");
    if (existsSync(join(real, ".gitconfig"))) copyFileSync(join(real, ".gitconfig"), join(home, ".gitconfig"));
    process.env.HOME = home;
    for (const v of TOKEN_VARS) delete process.env[v];
  }

  const guardDir = join(root, "guard");
  mkdirSync(guardDir);
  const gh = join(guardDir, "gh");
  writeFileSync(gh, guardScript(guardDir, onActions));
  chmodSync(gh, 0o755);
  writeFileSync(join(guardDir, "current"), "");
  // A scrubbed nested env can keep an outer guard on PATH and lose the marker: never record a guard folder as the real PATH, or the guard would exec itself.
  const original = process.env[ORIG_PATH_ENV] ?? (process.env.PATH ?? "").split(":").filter(p => !/\/rg-live-login-[^\/]+\/guard$/.test(p)).join(":");
  process.env[ORIG_PATH_ENV] = original;
  process.env.PATH = `${guardDir}:${process.env.PATH ?? ""}`;
  wrapSpawners();

  const mark = () => writeFileSync(join(guardDir, "current"), Bun.main);
  beforeAll(mark);
  beforeEach(mark);

  let reported = false;
  const report = () => {
    if (reported) return;
    reported = true;
    const calls = readRefusedCalls(guardDir);
    try {
      if (calls.length > 0) {
        console.error(refusalReport(calls));
        process.exitCode = 1;
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };
  afterAll(report);
  process.on("exit", report);
}

install();
