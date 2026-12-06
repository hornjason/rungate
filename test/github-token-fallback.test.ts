/**
 * #3817: with GITHUB_TOKEN and GH_TOKEN both unset, a logged-in `gh` is enough.
 *
 * The hand-edits hook (`lib/payload-edit-guard.ts`) reads an issue's milestone
 * through `createGitHubClient()`, which threw when neither variable was set,
 * so a session whose `gh` was logged in could not run `gh issue edit` at all.
 * The fallback is `gh auth token`; when that fails too, the refusal names all
 * three sources.
 *
 * `gh` is a stub on a temp PATH, never the machine's real one: a real
 * logged-in `gh` here would make the "no token anywhere" test depend on who
 * ran it.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGitHubClient, resolveGitHubToken } from "../lib/github";
import { payloadEditRefusal } from "../lib/payload-edit-guard";

const KEYS = ["GITHUB_TOKEN", "GH_TOKEN", "PATH", "GITHUB_API_URL"] as const;
let saved: Record<string, string | undefined>;
let dirs: string[];

beforeEach(() => {
  saved = Object.fromEntries(KEYS.map(k => [k, process.env[k]]));
  dirs = [];
  delete process.env.GITHUB_TOKEN;
  delete process.env.GH_TOKEN;
});

afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

/** A PATH holding only a `gh` stub that runs `body`; `bash` is reached by absolute path. */
function stubGh(body: string): void {
  const dir = mkdtempSync(join(tmpdir(), "gh-stub-"));
  dirs.push(dir);
  const gh = join(dir, "gh");
  writeFileSync(gh, `#!/bin/sh\n${body}\n`);
  chmodSync(gh, 0o755);
  process.env.PATH = dir;
}

describe("createGitHubClient falls back to `gh auth token` (#3817)", () => {
  test("both variables unset and a logged-in gh: the client is built with gh's token", () => {
    stubGh('[ "$1 $2" = "auth token" ] && echo "gh-stored-token" && exit 0; exit 1');
    expect(() => createGitHubClient()).not.toThrow();
  });

  test("the stub gh sees neither variable, so it answers from its own login, not an echo", () => {
    // A `GH_TOKEN` in gh's environment makes `gh auth token` print THAT value
    // and say nothing about the stored login; the fallback must strip both.
    stubGh('[ -n "$GH_TOKEN$GITHUB_TOKEN" ] && exit 1; echo stored; exit 0');
    process.env.GH_TOKEN = "   "; // whitespace counts as absent, but is still set in the env
    process.env.GITHUB_TOKEN = "   "; // likewise: each variable must be stripped on its own
    expect(() => createGitHubClient()).not.toThrow();
  });

  test("no token anywhere: the refusal names all three sources", () => {
    stubGh("echo 'not logged in' >&2; exit 1");
    expect(() => createGitHubClient()).toThrow(/GITHUB_TOKEN[\s\S]*GH_TOKEN[\s\S]*gh auth token/);
  });

  test("gh missing from PATH is the same refusal, not a crash", () => {
    stubGh("exit 1");
    process.env.PATH = join(tmpdir(), "no-such-dir-3817");
    expect(() => createGitHubClient()).toThrow(/gh auth token/);
  });

  test("gh printing an empty line is no token", () => {
    stubGh("echo ''; exit 0");
    expect(() => createGitHubClient()).toThrow(/gh auth token/);
  });

  test("a set variable still wins: gh is never run", () => {
    // The marker is the witness: a stub that merely exits non-zero would leave
    // this green under the reversed order, because the variable still builds a client.
    const marker = join(tmpdir(), `gh-ran-3817-${process.pid}`);
    rmSync(marker, { force: true });
    stubGh(`: > '${marker}'; exit 99`); // a shell builtin: PATH is the stub dir alone, so `touch` would not be found
    process.env.GH_TOKEN = "ambient";
    try {
      expect(() => createGitHubClient()).not.toThrow();
      expect(existsSync(marker)).toBe(false);
    } finally {
      rmSync(marker, { force: true });
    }
  });

  test("gh is asked for github.com only, never GH_HOST's or its only host", () => {
    const argv = join(tmpdir(), `gh-argv-3817-${process.pid}`);
    stubGh(`echo "$@" > '${argv}'; echo stored`);
    try {
      createGitHubClient();
      expect(readFileSync(argv, "utf-8").trim()).toBe("auth token --hostname github.com");
    } finally {
      rmSync(argv, { force: true });
    }
  });
});

describe("resolveGitHubToken itself falls back, so the precondition gates see a gh-only session (#3817)", () => {
  test("both variables unset and a logged-in gh: the process environment resolves to gh's token", () => {
    stubGh("echo gh-stored-token");
    expect(resolveGitHubToken()).toBe("gh-stored-token");
  });

  test("an injected environment never runs gh", () => {
    stubGh("echo gh-stored-token");
    expect(resolveGitHubToken({})).toBeUndefined();
  });

  test("no login anywhere: undefined", () => {
    stubGh("exit 1");
    expect(resolveGitHubToken()).toBeUndefined();
  });
});

describe("the hand-edits hook reads the milestone through the fallback (#3817)", () => {
  test("with a stub gh token and an unreachable API the refusal is not about a missing token", async () => {
    stubGh("echo gh-stored-token");
    process.env.GITHUB_API_URL = "http://127.0.0.1:1";
    try {
      const out = await payloadEditRefusal('gh issue edit 654 -R hornjason/agent-workbench --title "x"');
      // The read itself fails (nothing listens on port 1), but it got as far as
      // a request: it is no longer refused for want of a credential.
      expect(out ?? "").not.toMatch(/environment variable is not set/);
    } finally {
      delete process.env.GITHUB_API_URL;
    }
  });

  test("with no token anywhere the hook's refusal names all three sources", async () => {
    stubGh("exit 1");
    const out = await payloadEditRefusal('gh issue edit 654 -R hornjason/agent-workbench --title "x"');
    expect(out).toMatch(/GITHUB_TOKEN/);
    expect(out).toMatch(/GH_TOKEN/);
    expect(out).toMatch(/gh auth token/);
  });
});
