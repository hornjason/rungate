/**
 * #3548: IssueCloseGuard reads labels as the account the close runs as.
 *
 * The guard read labels with the session's GH_TOKEN (rungate-bot in the
 * fleet). A close that unsets GH_TOKEN runs as the keyring account, which can
 * see repositories the bot cannot, so the label read 404'd and the guard
 * refused a close the helm was entitled to make.
 *
 * A real loopback server stands in for the API and records which token each
 * label read carried; a fake `gh` on PATH stands in for the keyring. The hook
 * is spawned asynchronously (Bun.spawn): spawnSync would block the event loop
 * this server runs on.
 */
import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, chmodSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

const HOOK = join(import.meta.dir, "..", "hooks", "IssueCloseGuard.hook.ts");
const SESSION = "session-token-bot";
const KEYRING = "keyring-token-human";

let base: string;
let server: ReturnType<typeof Bun.serve>;
let seen: string[];
let labels: string[];

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "close-account-"));
  seen = [];
  labels = [];
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      const tok = (req.headers.get("authorization") || "").replace(/^(token|bearer)\s+/i, "");
      seen.push(tok);
      // The session's account cannot see the repo; the keyring account can.
      if (tok !== KEYRING) return Response.json({ message: "Not Found" }, { status: 404 });
      return Response.json({ number: 23, labels: labels.map(name => ({ name })) });
    },
  });
});
afterEach(() => {
  server.stop(true);
  rmSync(base, { recursive: true, force: true });
});

/** A `gh` on PATH: `gh auth token` prints `keyringToken`, or fails when null. */
function fakeGh(keyringToken: string | null) {
  const bin = join(base, "bin");
  mkdirSync(bin, { recursive: true });
  const body = keyringToken === null ? "exit 1" : `echo ${keyringToken}; exit 0`;
  writeFileSync(join(bin, "gh"), `#!/bin/sh\nif [ "$1" = auth ] && [ "$2" = token ]; then ${body}; fi\nexit 1\n`);
  chmodSync(join(bin, "gh"), 0o755);
  return bin;
}

async function runGuard(command: string, keyring: string | null = KEYRING, extra: Record<string, string> = {}) {
  const env: Record<string, string> = { ...process.env } as any;
  delete env.GITHUB_TOKEN;
  delete env.GH_REPO;
  env.GH_TOKEN = SESSION;
  Object.assign(env, extra);
  env.RUNGATE_WORK_DIR = join(base, "work");
  env.GITHUB_API_URL = `http://127.0.0.1:${server.port}`;
  env.PATH = `${fakeGh(keyring)}:${process.env.PATH}`;
  const p = Bun.spawn(["bun", HOOK], {
    stdin: new Blob([JSON.stringify({ tool_name: "Bash", tool_input: { command } })]),
    stdout: "pipe",
    stderr: "pipe",
    env,
  });
  const stdout = await new Response(p.stdout).text();
  await p.exited;
  let decision: string | null = null;
  for (const line of stdout.split("\n")) {
    if (!line.trim().startsWith("{")) continue;
    try {
      decision = JSON.parse(line.trim()).decision ?? null;
    } catch {}
  }
  return { decision, stdout };
}

const CLOSE = "gh issue close 23 --repo hornjason/agent-workbench";

describe("#3548: labels are read as the account the close runs as", () => {
  test("`env -u GH_TOKEN` close: the keyring account reads the labels and an unprotected close is allowed", async () => {
    const r = await runGuard(`env -u GH_TOKEN ${CLOSE}`);
    expect(r.decision, r.stdout).not.toBe("block");
    expect(seen, "the label read never used the keyring account").toEqual([KEYRING]);
  });

  test("the same close, protected by label, is still refused", async () => {
    labels = ["p1-ship-next"];
    const r = await runGuard(`env -u GH_TOKEN ${CLOSE}`);
    expect(r.decision).toBe("block");
    expect(r.stdout).toContain("p1-ship-next");
  });

  test("no readable account: the close still refuses, and says it could not read the labels", async () => {
    const r = await runGuard(`env -u GH_TOKEN ${CLOSE}`, null);
    expect(r.decision).toBe("block");
    expect(r.stdout).toMatch(/could\s+not be read/);
    // Pins the mechanism: the refusal came from the keyring lookup, not from
    // an unrelated early block (which would also leave `seen` empty).
    expect(r.stdout).toContain("gh auth token");
    // Never falls back to the session token the command said it would not use.
    expect(seen).not.toContain(SESSION);
  });

  test("an assignment prefixing another command does not change the close's account", async () => {
    const r = await runGuard(`GH_TOKEN=${KEYRING} true && ${CLOSE}`);
    expect(r.decision).toBe("block");
    expect(seen).toEqual([SESSION]);
  });

  test("`env -u` on an earlier command does not change the close's account", async () => {
    const r = await runGuard(`env -u GH_TOKEN true; ${CLOSE}`);
    expect(r.decision).toBe("block");
    expect(seen).toEqual([SESSION]);
  });

  test("`env -i` and `env -C dir -u` reach the keyring too", async () => {
    for (const prefix of ["env -i", "env -C /tmp -u GH_TOKEN"]) {
      seen.length = 0;
      const r = await runGuard(`${prefix} ${CLOSE}`);
      expect(r.decision, `${prefix}: ${r.stdout}`).not.toBe("block");
      expect(seen, prefix).toEqual([KEYRING]);
    }
  });

  test("`unset GH_TOKEN && close` resolves the keyring account too", async () => {
    const r = await runGuard(`unset GH_TOKEN && ${CLOSE}`);
    expect(r.decision, r.stdout).not.toBe("block");
    expect(seen).toEqual([KEYRING]);
  });

  test("an inline GH_TOKEN names its own account", async () => {
    const r = await runGuard(`GH_TOKEN=${KEYRING} ${CLOSE}`);
    expect(r.decision, r.stdout).not.toBe("block");
    expect(seen).toEqual([KEYRING]);
  });

  test("`env -uGH_TOKEN` (attached short form) is the same unset as `-u GH_TOKEN`", async () => {
    const r = await runGuard(`env -uGH_TOKEN ${CLOSE}`);
    expect(r.decision, r.stdout).not.toBe("block");
    expect(seen).toEqual([KEYRING]);
  });

  test("a command naming no account reads with GH_TOKEN, as gh does, when GITHUB_TOKEN is also set", async () => {
    const r = await runGuard(CLOSE, KEYRING, { GH_TOKEN: KEYRING, GITHUB_TOKEN: "token-without-access" });
    expect(r.decision, r.stdout).not.toBe("block");
    expect(seen).toEqual([KEYRING]);
  });

  test("a command that names no account keeps reading as the session", async () => {
    const r = await runGuard(CLOSE);
    expect(r.decision).toBe("block");
    expect(seen).toEqual([SESSION]);
  });
});
