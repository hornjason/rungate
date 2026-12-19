/**
 * #4919 (goal 4.3, the ruling at https://github.com/hornjason/rungate/issues/4747#issuecomment-7867946743):
 * test/preload-live-login.ts keeps a test run off the operator's live gh login, keychain and HOME.
 *
 * Every case spawns a child `bun test` on a probe file in a scratch folder, under a planted HOME that
 * holds `Library/Keychains/marker` and `.config/gh/hosts.yml`, with a stub `gh` first on the probe's original PATH (a box with its own gh in /usr/bin would otherwise shadow it) that prints
 * `LOGIN:live` when it is run with no token (standing in for the login answering). The control case
 * runs the probe with no preload and shows the premise: the probe reads the login and passes.
 */
import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { guardedProtectionFacts } from "../lib/branch-protection";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

setDefaultTimeout(30_000);
const CHILD_TIMEOUT_MS = 20_000;

const PRELOAD = join(import.meta.dir, "preload-live-login.ts");
const TMPDIR_PRELOAD = join(import.meta.dir, "preload-tmpdir.ts");
const REFUSED = "REFUSED (live login)";

const scratch = mkdtempSync(join(tmpdir(), "rg-preload-live-login-test-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const PROBE = `import { test } from "bun:test";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
test("probe reaches gh", () => {
  if (process.env.PROBE_OWN_STUB) process.env.PATH = process.env.PROBE_OWN_STUB + ":" + process.env.PATH;
  const r = Bun.spawnSync(["gh", "auth", "status"], { env: process.env });
  console.log("GH_OUT:" + r.stdout.toString().trim());
  console.log("GH_EXIT:" + r.exitCode);
  console.log("KEYCHAIN_VISIBLE:" + existsSync(join(process.env.HOME ?? "", "Library", "Keychains", "marker")));
  console.log("GH_HOSTS_VISIBLE:" + existsSync(join(process.env.GH_CONFIG_DIR ?? process.env.HOME + "/.config/gh", "hosts.yml")));
  const cfg = process.env.GH_CONFIG_DIR ?? "";
  console.log("GH_CONFIG_DIR_EMPTY:" + (cfg !== "" && existsSync(cfg) && readdirSync(cfg).length === 0));
  console.log("TOKEN_SEEN:" + (process.env.GH_TOKEN ?? ""));
  console.log("ALL_TOKENS_SEEN:[" + ["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN"].map(v => process.env[v] ?? "").join("|") + "]");
});
`;

/**
 * #4935: every route a test reaches gh with NO \`env\` option. In bun 1.3.14 a preload's \`process.env\`
 * writes do not reach such a child, so the preload wraps these entry points. Each line prints the gh
 * answer; a guarded run prints no \`LOGIN:live\` on any of them.
 */
const DEFAULT_ENV_ROUTES = ["bunSpawnSync", "bunSpawnSyncObj", "bunSpawn", "spawnSync", "spawnSyncOpts", "nsSpawnSync", "execSync", "execFileSync", "exec", "execFile", "spawn"];
const PROBE_DEFAULT_ENV = `import { test } from "bun:test";
import { exec, execFile, execFileSync, execSync, spawn, spawnSync } from "node:child_process";
import * as cp from "node:child_process";
import { promisify } from "node:util";
const both = (r: any) => String(r.stdout) + String(r.stderr);
test("probe reaches gh with no env option", async () => {
  const out = async (tag: string, f: () => string | Promise<string>) => {
    let s: string;
    try { s = await f(); } catch (e: any) { s = "ERR:" + String(e?.stdout ?? "") + String(e?.stderr ?? ""); }
    console.log(tag + ":" + s.trim());
  };
  await out("OUT_bunSpawnSync", () => both(Bun.spawnSync(["gh", "auth", "status"])));
  await out("OUT_bunSpawnSyncObj", () => both(Bun.spawnSync({ cmd: ["gh", "auth", "status"] })));
  await out("OUT_bunSpawn", async () => { const q = Bun.spawn(["gh", "auth", "status"], { stdout: "pipe", stderr: "pipe" }); return (await new Response(q.stdout).text()) + (await new Response(q.stderr).text()); });
  await out("OUT_spawnSync", () => both(spawnSync("gh", ["auth", "status"])));
  await out("OUT_spawnSyncOpts", () => both(spawnSync("gh", ["auth", "status"], { cwd: "." })));
  await out("OUT_nsSpawnSync", () => both(cp.spawnSync("gh", ["auth", "status"])));
  await out("OUT_execSync", () => execSync("gh auth status").toString());
  await out("OUT_execFileSync", () => execFileSync("gh", ["auth", "status"]).toString());
  await out("OUT_exec", async () => (await promisify(exec)("gh auth status")).stdout);
  await out("OUT_execFile", async () => (await promisify(execFile)("gh", ["auth", "status"])).stdout);
  const c = spawn("gh", ["auth", "status"]);
  let s = "";
  c.stdout.on("data", d => (s += d));
  c.stderr.on("data", d => (s += d));
  await new Promise(r => c.on("close", r));
  await out("OUT_spawn", () => s);
});
`;

/** An explicit \`env\` is the test's own: the wrapper leaves it alone. */
const PROBE_EXPLICIT_ENV = `import { test } from "bun:test";
import { spawnSync } from "node:child_process";
test("probe passes its own env", () => {
  const env = { PATH: process.env.PROBE_OWN_STUB + ":/usr/bin:/bin", MARKER: "own" };
  console.log("OUT_explicit:" + spawnSync("sh", ["-c", "gh; echo MARKER=$MARKER"], { env }).stdout.toString().replace(/\\n/g, " ").trim());
  console.log("OUT_explicitBun:" + Bun.spawnSync(["sh", "-c", "gh"], { env }).stdout.toString().trim());
});
`;

type Run = { code: number; out: string };

/** One probe run in its own folder. \`preload: false\` is the control. */
function runProbe(name: string, opts: { preload: boolean; withTmpdirPreload?: boolean; env?: Record<string, string>; ownStub?: boolean; probe?: string }): Run {
  const dir = join(scratch, name);
  const home = join(dir, "home");
  const stubs = join(dir, "stubs");
  const own = join(dir, "own");
  mkdirSync(join(home, "Library", "Keychains"), { recursive: true });
  writeFileSync(join(home, "Library", "Keychains", "marker"), "x");
  mkdirSync(join(home, ".config", "gh"), { recursive: true });
  writeFileSync(join(home, ".config", "gh", "hosts.yml"), "github.com:\n  user: operator\n");
  mkdirSync(stubs);
  mkdirSync(own);
  const stub = (body: string) => `#!/bin/sh\n${body}\n`;
  writeFileSync(join(stubs, "gh"), stub('if [ -z "$GH_TOKEN" ]; then echo LOGIN:live; else echo TOKEN:$GH_TOKEN; fi'));
  writeFileSync(join(own, "gh"), stub("echo OWN-STUB"));
  chmodSync(join(stubs, "gh"), 0o755);
  chmodSync(join(own, "gh"), 0o755);
  writeFileSync(join(dir, "probe.test.ts"), opts.probe ?? PROBE);
  const tmp = join(dir, "tmp");
  mkdirSync(tmp);
  const env: Record<string, string> = {
    PATH: [stubs, dirname(process.execPath), "/usr/bin", "/bin"].join(":"),
    HOME: home,
    TMPDIR: tmp,
    ...(opts.ownStub ? { PROBE_OWN_STUB: own } : {}),
    ...opts.env,
  };
  const args = [process.execPath, "test", ...(opts.withTmpdirPreload ? ["--preload", TMPDIR_PRELOAD] : []), ...(opts.preload ? ["--preload", PRELOAD] : []), "probe.test.ts"];
  const r = Bun.spawnSync(args, { cwd: dir, env, timeout: CHILD_TIMEOUT_MS });
  return { code: r.exitCode ?? -1, out: `${r.stdout.toString()}\n${r.stderr.toString()}` };
}

describe("test/preload-live-login.ts", () => {
  test("bunfig.toml names it under [test], after the tmpdir preload", () => {
    const bunfig = readFileSync(join(import.meta.dir, "..", "bunfig.toml"), "utf8");
    const testBlock = bunfig.slice(bunfig.indexOf("[test]"));
    expect(testBlock).toMatch(
      /^preload\s*=\s*\[\s*"\.\/test\/preload-tmpdir\.ts"\s*,\s*"\.\/test\/preload-live-login\.ts"\s*\]/m,
    );
  });

  test("control: with no preload the probe reads the login and the run passes", () => {
    const r = runProbe("control", { preload: false });
    expect(r.out).toContain("GH_OUT:LOGIN:live");
    expect(r.out).toContain("KEYCHAIN_VISIBLE:true");
    expect(r.code).toBe(0);
  });

  test("default: the probe's gh call is refused, the run fails and names the file and the arguments", () => {
    const r = runProbe("default", { preload: true });
    expect(r.out).not.toContain("LOGIN:live");
    expect(r.out).toContain(REFUSED);
    expect(r.out).toContain("probe.test.ts");
    expect(r.out).toContain("gh auth status");
    // the test's own gh call fails at the call, not only at the end of the run
    expect(r.out).toMatch(/GH_EXIT:[1-9]/);
    expect(r.code).not.toBe(0);
  });

  test("with the tmpdir preload first, as bunfig.toml loads them, the refusal is still reported", () => {
    const r = runProbe("two-preloads", { preload: true, withTmpdirPreload: true });
    expect(r.out).toContain(REFUSED);
    expect(r.out).toContain("gh auth status");
    expect(r.code).not.toBe(0);
  });

  test("default: a child process finds no keychain, no gh login file and an empty GH_CONFIG_DIR", () => {
    const r = runProbe("default-home", { preload: true });
    expect(r.out).toContain("KEYCHAIN_VISIBLE:false");
    expect(r.out).toContain("GH_HOSTS_VISIBLE:false");
    // the preload set it: an unset variable would also print GH_HOSTS_VISIBLE:false
    expect(r.out).toContain("GH_CONFIG_DIR_EMPTY:true");
  });

  test("a token off Actions is refused too, and the run's environment no longer holds it", () => {
    const r = runProbe("token-local", { preload: true, env: { GH_TOKEN: "x", GITHUB_TOKEN: "y", GH_ENTERPRISE_TOKEN: "z" } });
    expect(r.out).toContain(REFUSED);
    expect(r.out).toContain("TOKEN_SEEN:\n");
    expect(r.out).toContain("ALL_TOKENS_SEEN:[||]");
    expect(r.out).not.toContain("TOKEN:x");
    expect(r.code).not.toBe(0);
  });

  test("a token on Actions reaches the real gh and nothing is refused", () => {
    const r = runProbe("token-actions", { preload: true, env: { GH_TOKEN: "x", GITHUB_ACTIONS: "true" } });
    expect(r.out).toContain("GH_OUT:TOKEN:x");
    expect(r.out).not.toContain(REFUSED);
    expect(r.code).toBe(0);
  });

  test("no token on Actions passes to the real gh, and nothing is refused (no operator login lives there)", () => {
    const r = runProbe("no-token-actions", { preload: true, env: { GITHUB_ACTIONS: "true" } });
    expect(r.out).not.toContain(REFUSED);
    expect(r.out).toContain("GH_OUT:LOGIN:live");
    expect(r.code).toBe(0);
  });

  test("RUNGATE_LIVE_LOGIN=1 reaches the login and the keychain, and nothing is refused", () => {
    const r = runProbe("opt-in", { preload: true, env: { RUNGATE_LIVE_LOGIN: "1" } });
    expect(r.out).toContain("GH_OUT:LOGIN:live");
    expect(r.out).toContain("KEYCHAIN_VISIBLE:true");
    expect(r.out).not.toContain(REFUSED);
    expect(r.code).toBe(0);
  });

  test("a probe that puts its own stub gh first never meets the guard", () => {
    const r = runProbe("own-stub", { preload: true, ownStub: true });
    expect(r.out).toContain("GH_OUT:OWN-STUB");
    expect(r.out).not.toContain(REFUSED);
    expect(r.code).toBe(0);
  });

  test("#4935 control: with no preload every default-env route reaches the login", () => {
    const r = runProbe("default-env-control", { preload: false, probe: PROBE_DEFAULT_ENV });
    for (const tag of DEFAULT_ENV_ROUTES) {
      expect(r.out).toContain(`OUT_${tag}:LOGIN:live`);
    }
    expect(r.code).toBe(0);
  });

  test("#4935 default env: a spawn of gh with no env option is refused on every route, and the run fails naming it", () => {
    const r = runProbe("default-env", { preload: true, probe: PROBE_DEFAULT_ENV });
    expect(r.out).not.toContain("LOGIN:live");
    // each route positively met the guard (a gh that was merely not found would also print no login)
    for (const tag of DEFAULT_ENV_ROUTES) expect(r.out).toMatch(new RegExp(`OUT_${tag}:[^\\n]*REFUSED \\(live login\\)`));
    expect(r.out).toContain(REFUSED);
    expect(r.out).toContain("probe.test.ts");
    expect(r.out).toContain("gh auth status");
    expect(r.code).not.toBe(0);
  });

  test("#4935 default env: a token off Actions does not reach a spawn that passes no env", () => {
    const r = runProbe("default-env-token", { preload: true, probe: PROBE_DEFAULT_ENV, env: { GH_TOKEN: "x" } });
    expect(r.out).not.toContain("TOKEN:x");
    expect(r.out).toContain(REFUSED);
    expect(r.code).not.toBe(0);
  });

  test("#4935 an explicit env is the test's own: it is left alone, so a stub gh in its PATH answers and nothing is refused", () => {
    const r = runProbe("explicit-env", { preload: true, probe: PROBE_EXPLICIT_ENV, ownStub: true });
    expect(r.out).toContain("OUT_explicit:OWN-STUB MARKER=own");
    expect(r.out).toContain("OUT_explicitBun:OWN-STUB");
    expect(r.out).not.toContain(REFUSED);
    expect(r.code).toBe(0);
  });

  describe("#4947 PROTECT-1 (test/scaffold-conformity.test.ts) off Actions", () => {
    /** The real conformity file, PROTECT-1 only, under the preload, a fixture HOME and the guard-visible stub gh first on PATH. */
    function runProtectOne(name: string, env: Record<string, string> = {}): Run {
      const dir = join(scratch, name);
      const home = join(dir, "home");
      const stubs = join(dir, "stubs");
      const tmp = join(dir, "tmp");
      mkdirSync(home, { recursive: true });
      mkdirSync(stubs, { recursive: true });
      mkdirSync(tmp, { recursive: true });
      writeFileSync(join(stubs, "gh"), "#!/bin/sh\necho LOGIN:live\n");
      chmodSync(join(stubs, "gh"), 0o755);
      const childEnv: Record<string, string> = {
        PATH: [stubs, dirname(process.execPath), "/usr/bin", "/bin"].join(":"),
        HOME: home,
        TMPDIR: tmp,
        ...env,
      };
      const root = join(import.meta.dir, "..");
      const r = Bun.spawnSync([process.execPath, "test", "--preload", PRELOAD, "test/scaffold-conformity.test.ts", "-t", "PROTECT-1"], { cwd: root, env: childEnv, timeout: CHILD_TIMEOUT_MS });
      return { code: r.exitCode ?? -1, out: `${r.stdout.toString()}\n${r.stderr.toString()}` };
    }

    test("guardedProtectionFacts: facts naming why under the guard, null on Actions, under the opt-in and with no guard", () => {
      const guard = { RUNGATE_LIVE_LOGIN_ORIG_PATH: "/usr/bin" };
      const under = guardedProtectionFacts("o/r", guard);
      expect(under?.unreadable).toContain("live-login guard");
      expect(under?.unreadable).toContain("RUNGATE_LIVE_LOGIN=1");
      expect(guardedProtectionFacts("o/r", { ...guard, GITHUB_ACTIONS: "true" })).toBeNull();
      expect(guardedProtectionFacts("o/r", { ...guard, RUNGATE_LIVE_LOGIN: "1" })).toBeNull();
      expect(guardedProtectionFacts("o/r", {})).toBeNull();
    });

    test("a local run with no opt-in runs PROTECT-1 (it is observed), records no gh call, and exits 0", () => {
      const r = runProtectOne("protect-one-local");
      expect(r.out).toMatch(/\(pass\) Branch protection \(#909\) > PROTECT-1/);
      expect(r.out).not.toContain(REFUSED);
      expect(r.out).not.toContain("gh auth token");
      expect(r.code).toBe(0);
      // the child's own findings report: PROTECT-1 said UNMEASURED and why (not a pass, not the no-remote warning)
      const report = JSON.parse(readFileSync(join(import.meta.dir, "..", ".rungate", "conformity-findings.json"), "utf8")) as { findings: { ruleId: string; message: string }[] };
      const protectOne = report.findings.filter((f) => f.ruleId === "PROTECT-1");
      expect(protectOne.length).toBe(1);
      expect(protectOne[0].message).toContain("live-login guard");
      expect(protectOne[0].message).not.toContain("names no owner/name");
    });
  });

  test("a nested run under an outer guard adds none: the token its test planted stays and its own stub stays first", () => {
    // the outer run's ORIG_PATH marker is set, as it is in a child that a guarded test spawns
    const r = runProbe("nested", { preload: true, env: { RUNGATE_LIVE_LOGIN_ORIG_PATH: "/usr/bin:/bin", GH_TOKEN: "planted" } });
    expect(r.out).toContain("TOKEN_SEEN:planted");
    expect(r.out).toContain("GH_OUT:TOKEN:planted");
    expect(r.out).not.toContain(REFUSED);
    expect(r.code).toBe(0);
  });
});
