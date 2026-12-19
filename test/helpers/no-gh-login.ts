/**
 * #3817: `createGitHubClient` asks `gh auth token` when GITHUB_TOKEN and
 * GH_TOKEN are both unset, so a test that means "no credential anywhere" has
 * to say which `gh` it means. This is a `gh` that is never logged in, put
 * ahead of the real PATH, so the result does not depend on whose machine runs
 * the test (green in CI, where gh holds no login; red on a developer box).
 */
import { afterAll, beforeAll } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

export function noGhLogin(): { PATH: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "no-gh-login-"));
  const gh = join(dir, "gh");
  writeFileSync(gh, "#!/bin/sh\nexit 1\n");
  chmodSync(gh, 0o755);
  return { PATH: `${dir}:${process.env.PATH ?? ""}`, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

/**
 * #4935: the live-login guard (test/preload-live-login.ts) refuses a test that runs `gh` with no
 * token, as the token fallback in lib/github.ts does. A file that never means to reach gh calls this
 * once at its top level: PATH leads to a `gh` that is never logged in for the file's tests, and is
 * put back after them (every file shares one bun process, so a PATH left changed would reach the next).
 * On Actions (no operator login exists there) and under `bun run test:live` (RUNGATE_LIVE_LOGIN=1, the
 * run that means the real login) it changes nothing, so a case that asks the real gh keeps asking it there.
 */
const realGh = (): boolean => process.env.GITHUB_ACTIONS === "true" || process.env.RUNGATE_LIVE_LOGIN === "1";

export function useNoGhLogin(): void {
  let saved: string | undefined;
  let stub: { cleanup: () => void } | undefined;
  beforeAll(() => {
    if (realGh()) return;
    saved = process.env.PATH;
    const s = noGhLogin();
    stub = s;
    process.env.PATH = s.PATH;
  });
  afterAll(() => {
    if (stub === undefined) return;
    if (saved === undefined) delete process.env.PATH;
    else process.env.PATH = saved;
    stub?.cleanup();
  });
}
