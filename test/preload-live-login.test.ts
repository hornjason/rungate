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

type Run = { code: number; out: string };

/** One probe run in its own folder. \`preload: false\` is the control. */
function runProbe(name: string, opts: { preload: boolean; withTmpdirPreload?: boolean; env?: Record<string, string>; ownStub?: boolean }): Run {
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
  writeFileSync(join(dir, "probe.test.ts"), PROBE);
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

  test("a nested run under an outer guard adds none: the token its test planted stays and its own stub stays first", () => {
    // the outer run's ORIG_PATH marker is set, as it is in a child that a guarded test spawns
    const r = runProbe("nested", { preload: true, env: { RUNGATE_LIVE_LOGIN_ORIG_PATH: "/usr/bin:/bin", GH_TOKEN: "planted" } });
    expect(r.out).toContain("TOKEN_SEEN:planted");
    expect(r.out).toContain("GH_OUT:TOKEN:planted");
    expect(r.out).not.toContain(REFUSED);
    expect(r.code).toBe(0);
  });
});
