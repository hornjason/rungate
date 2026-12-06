/**
 * #3817: `createGitHubClient` asks `gh auth token` when GITHUB_TOKEN and
 * GH_TOKEN are both unset, so a test that means "no credential anywhere" has
 * to say which `gh` it means. This is a `gh` that is never logged in, put
 * ahead of the real PATH, so the result does not depend on whose machine runs
 * the test (green in CI, where gh holds no login; red on a developer box).
 */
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
