#!/usr/bin/env bun
/**
 * Report whether a consumer installing from npm gets this tree, and refuse
 * when they do not (#875).
 *
 * ```
 * bun scripts/check-distribution-currency.ts [--project-root <dir>] [--version <v>] [--registry <url>]
 * ```
 *
 * `--version` compares the tree with THAT published version instead of the
 * registry's `latest`. `release.yml` passes the version it just published
 * (CRC-M15, #3347): the tarball URL names the version, so the reading does not
 * wait on the packument, which lags the publish by minutes. `--registry`
 * points the tarball fetch at another base, so a test can serve one.
 *
 * Reads only: `npm pack --dry-run --json` against the tree, a GET for the
 * registry's `latest` (default mode only; with `--version` it makes no such
 * GET and compares against that version's tarball), a GET for that version's
 * tarball, and `git rev-list`.
 * Nothing here publishes, tags, bumps a version, or writes to the registry —
 * cutting a release is a decision this script reports the need for and never
 * makes.
 *
 * The verdict is `lib/distribution-currency.ts`'s `currencyRefusal`, and the
 * exit code is its `DISTRIBUTION_STALE_EXIT`. Both live there and not here so
 * that `test/distribution-currency.test.ts` has one binding to mutate; this
 * file contains no second opinion about what is acceptable.
 */
import { spawnSync } from "child_process";
import { dirname, resolve } from "path";
import { fileURLToPath } from "url";
import {
  DISTRIBUTION_STALE_EXIT,
  currencyRefusal,
  currencyReportLines,
  distributionCurrency,
} from "../lib/distribution-currency";
import { measureArtifactStanding, type RunCommand } from "../lib/published-artifact";
import { publishedVersion } from "../lib/distribution-standing";

const argv = process.argv.slice(2);
if (argv.some(a => /^--(version|registry|project-root)=/.test(a))) {
  throw new Error("--version, --registry and --project-root take a separate value, not --flag=value");
}
const rootFlag = argv.indexOf("--project-root");
if (rootFlag !== -1 && argv[rootFlag + 1] === undefined) {
  throw new Error("--project-root takes a value");
}
const root =
  rootFlag === -1
    ? resolve(dirname(fileURLToPath(import.meta.url)), "..")
    : resolve(argv[rootFlag + 1]);

const flag = (name: string): string | undefined => {
  const at = argv.indexOf(name);
  return at === -1 ? undefined : argv[at + 1];
};
const pinned = flag("--version");
const registryBase = flag("--registry");
if ((argv.includes("--version") && !pinned) || (argv.includes("--registry") && !registryBase)) {
  // A throw, not a second exit: the refusal below is the script's only
  // `process.exit`, which test/distribution-currency.test.ts asserts.
  throw new Error("--version and --registry each take a value");
}

const run: RunCommand = (cmd, cwd) => {
  const r = spawnSync(cmd[0], cmd.slice(1), { cwd, encoding: "utf8" });
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
};

const standing = await measureArtifactStanding({
  pkg: "rungate",
  root,
  run,
  latestVersion: pinned === undefined ? publishedVersion : async () => pinned,
  base: registryBase,
});
const currency = distributionCurrency(standing);

for (const line of currencyReportLines(currency)) console.log(line);

const refusal = currencyRefusal(currency);
if (refusal !== null) {
  console.error(`\n${refusal}`);
  process.exit(DISTRIBUTION_STALE_EXIT);
}
