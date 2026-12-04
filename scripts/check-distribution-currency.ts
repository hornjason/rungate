#!/usr/bin/env bun
/**
 * Report whether a consumer installing from npm gets this tree, and refuse
 * when they do not (#875).
 *
 * ```
 * bun scripts/check-distribution-currency.ts [--project-root <dir>] [--version <v>] [--registry <url>]
 * bun scripts/check-distribution-currency.ts --record <file>      # before `npm publish`
 * bun scripts/check-distribution-currency.ts --version <v> --recorded <file>   # after it
 * ```
 *
 * `--record` writes what `npm pack` would publish (name, version, a hash per
 * file) to `<file>` and exits 0: it reads no registry. `--recorded` compares
 * the served tarball with that record instead of with the tree as it is by
 * then (CRC-M15, #3427). An unreadable or empty record is an error, never
 * read as "no record".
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
import { readFileSync, writeFileSync } from "fs";
import { dirname, resolve } from "path";
import { fileURLToPath } from "url";
import {
  DISTRIBUTION_STALE_EXIT,
  currencyRefusal,
  currencyReportLines,
  distributionCurrency,
} from "../lib/distribution-currency";
import {
  localArtifact,
  measureArtifactStanding,
  type PackReading,
  type RunCommand,
} from "../lib/published-artifact";
import { publishedVersion } from "../lib/distribution-standing";

const argv = process.argv.slice(2);
if (argv.some(a => /^--(version|registry|project-root|record|recorded)=/.test(a))) {
  throw new Error("--version, --registry, --project-root, --record and --recorded take a separate value, not --flag=value");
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

const recordPath = flag("--record");
const recordedPath = flag("--recorded");
if (
  (argv.includes("--record") && (!recordPath || recordPath.startsWith("--"))) ||
  (argv.includes("--recorded") && (!recordedPath || recordedPath.startsWith("--")))
) {
  throw new Error("--record and --recorded each take a file path");
}
if (recordPath !== undefined && recordedPath !== undefined) {
  throw new Error("--record writes a record and --recorded reads one; give one of them");
}
if (recordPath !== undefined) {
  // A throw from `localArtifact` (npm failed, no files) is a non-zero exit with
  // the reason on stderr: no record is a failed step, not an empty record.
  const pack = localArtifact(root, run);
  writeFileSync(recordPath, JSON.stringify(pack, null, 2) + "\n");
  console.log(`recorded ${pack.name}@${pack.version}: ${pack.files.length} files -> ${recordPath}`);
}
// `--record` stops here without a second `process.exit`: the refusal below stays the
// script's only one (test/distribution-currency.test.ts asserts it).
if (recordPath === undefined) {
  let recorded: PackReading | undefined;
  if (recordedPath !== undefined) {
    // A malformed record must refuse HERE, once: entries without a hash would read as
    // every file differing, which is STALE, and STALE rolls `latest` back (CRC-M15, #3562).
    const parsed = JSON.parse(readFileSync(recordedPath, "utf8")) as Partial<PackReading>;
    const wellFormed =
      typeof parsed.name === "string" &&
      typeof parsed.version === "string" &&
      Array.isArray(parsed.files) &&
      parsed.files.length > 0 &&
      parsed.files.every(
        f =>
          typeof f?.path === "string" &&
          typeof f?.size === "number" &&
          typeof f?.sha256 === "string" &&
          /^[0-9a-f]{64}$/.test(f.sha256),
      );
    if (!wellFormed) {
      throw new Error(`${recordedPath} is not a pack record: it needs a name, a version and files that each have a path, a size and a 64-hex sha256`);
    }
    if (pinned === undefined) {
      throw new Error(`--recorded needs --version: a record is only meaningful against the version it recorded`);
    }
    if (parsed.version !== pinned) {
      throw new Error(`${recordedPath} records version ${parsed.version}, not the ${pinned} being compared`);
    }
    recorded = parsed as PackReading;
  }

  const standing = await measureArtifactStanding({
    pkg: "rungate",
    root,
    run,
    latestVersion: pinned === undefined ? publishedVersion : async () => pinned,
    base: registryBase,
    recorded,
  });
  const currency = distributionCurrency(standing);

  for (const line of currencyReportLines(currency)) console.log(line);

  const refusal = currencyRefusal(currency);
  if (refusal !== null) {
    console.error(`\n${refusal}`);
    process.exit(DISTRIBUTION_STALE_EXIT);
  }
}
