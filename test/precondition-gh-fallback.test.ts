/**
 * #3825: the three precondition gates that asked `resolveGitHubToken` alone
 * accept a session whose only credential is `gh auth login` (the fallback
 * #3817 gave `createGitHubClient`), and still refuse one with no credential
 * anywhere.
 *
 * Each script runs as a subprocess with GITHUB_TOKEN and GH_TOKEN unset and a
 * `gh` stub ahead of the real one on PATH, never the machine's own `gh`: a
 * real login here would make the refusal case depend on who ran it. The
 * accepted case points GITHUB_API_URL at a closed loopback port, so whatever
 * the script does after its gate fails fast and offline; what is asserted is
 * only whether the credential refusal is the thing it printed.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { noGhLogin } from "./helpers/no-gh-login";

const ROOT = join(import.meta.dir, "..");
const made: string[] = [];
afterAll(() => {
  for (const d of made) rmSync(d, { recursive: true, force: true });
});
const noGh = noGhLogin();
afterAll(noGh.cleanup);

/** A `gh` that is logged in: `gh auth token` prints a token, every other call fails. */
function loggedInPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "gh-logged-in-"));
  made.push(dir);
  const gh = join(dir, "gh");
  writeFileSync(gh, '#!/bin/sh\n[ "$1 $2" = "auth token" ] && echo gh-stored-token && exit 0\nexit 1\n');
  chmodSync(gh, 0o755);
  return `${dir}:${process.env.PATH ?? ""}`;
}

function run(script: string, args: string[], path: string): string {
  const cwd = mkdtempSync(join(tmpdir(), "precondition-cwd-"));
  made.push(cwd);
  // board-init refuses a tree with no rungate config before it reads a credential.
  mkdirSync(join(cwd, ".claude", "rungate"), { recursive: true });
  copyFileSync(join(ROOT, ".claude", "rungate", "config.json"), join(cwd, ".claude", "rungate", "config.json"));
  const env: Record<string, string | undefined> = { ...process.env, PATH: path, GITHUB_API_URL: "http://127.0.0.1:1" };
  delete env.GITHUB_TOKEN;
  delete env.GH_TOKEN;
  const r = spawnSync(process.execPath, [join(ROOT, script), ...args], { encoding: "utf8", env, cwd, timeout: 60_000 });
  return `${r.stdout ?? ""}${r.stderr ?? ""}`;
}

const GATES: ReadonlyArray<{ name: string; script: string; args: string[] }> = [
  { name: "board-init", script: "scripts/board-init.ts", args: ["--repo", "o/n"] },
  { name: "close-merged-references", script: "scripts/close-merged-references.ts", args: ["--since", "HEAD~1", "--repo", "o/n"] },
  { name: "criterion-successor", script: "scripts/criterion-successor.ts", args: ["--issue", "5", "--repo", "o/n"] },
];

describe("#3825 precondition gates honour the gh auth login fallback", () => {
  for (const g of GATES) {
    test(`${g.name}: a logged-in gh is a credential, so the gate does not refuse for one`, () => {
      const out = run(g.script, g.args, loggedInPath());
      expect(out).not.toMatch(/no GitHub credential/);
    });

    test(`${g.name}: no GITHUB_TOKEN, no GH_TOKEN and no gh login is still refused, naming all three sources`, () => {
      const out = run(g.script, g.args, noGh.PATH);
      expect(out).toMatch(/no GitHub credential/);
      expect(out).toContain("gh auth login");
    });
  }
});
