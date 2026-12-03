/**
 * `rungate <command>` for a command a split-out package owns (#3476, SC-2834,
 * ADR-039 decision 3).
 *
 * Workflows already generated into consumers call `bunx rungate@<pinned>
 * <command>` from a fresh empty directory. Once a command's script lives in
 * another package that call has nothing to run, so `rungate` forwards it:
 * `bunx <package>@<the version rungate is> <command> <args>`. Same version, so
 * a pinned workflow keeps running the code it was pinned to; and when the
 * package cannot be fetched the answer is a non-zero exit that names the
 * package, never a silent fallback to a script that is no longer shipped.
 *
 * ## Nothing forwards until a package is published
 *
 * The npm scope and names are Jason's to give (ADR-039 decision 7), and the
 * boundary table already assigns `claim-files` to `worktrees`. A forwarder
 * that read the table alone would send every `claim-files` call to a package
 * that does not exist. So a command forwards only when its package is in
 * `SPLIT_OUT_PACKAGES`, which maps a table name to its npm name and is empty
 * until one is published. Publishing a package is adding its row here.
 */
import { spawnSync } from "child_process";
import { copyFileSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { CLI_COMMANDS, type CliCommand } from "./cli-commands";
import { CORE_PACKAGE, type BoundaryTable } from "./package-boundaries";

/** Table package name → the name it is published under. Empty: none is. */
export const SPLIT_OUT_PACKAGES: Record<string, string> = {};

/** Runs `argv[0]` with the rest, stdio inherited, in `cwd` when given; returns the exit code. */
export type Runner = (argv: string[], cwd?: string, stdoutToStderr?: boolean) => number;

const commandOfScript = (script: string): string => script.replace(/^.*\//, "").replace(/\.ts$/, "");

export const spawnRunner: Runner = (argv, cwd, stdoutToStderr) => {
  // The fetch step prints the version it found; on stdout that would sit ahead
  // of the command's own output, which a caller parses (bin/rungate.ts).
  const stdio: ["inherit", "inherit" | 2, "inherit"] = ["inherit", stdoutToStderr ? 2 : "inherit", "inherit"];
  const r = spawnSync(argv[0], argv.slice(1), { stdio, cwd, env: process.env });
  if (r.error) {
    console.error(`rungate: could not run ${argv.join(" ")}: ${r.error.message}`);
    return 1;
  }
  return r.status ?? 1;
};

/**
 * The published package that owns this command, or null when `rungate` runs it
 * itself: the command is core's, is in no row, or its package is not published.
 */
export function forwardTarget(
  name: string,
  table: BoundaryTable,
  splitOut: Record<string, string> = SPLIT_OUT_PACKAGES,
  commands: Record<string, CliCommand> = CLI_COMMANDS,
): string | null {
  if (!Object.hasOwn(commands, name)) return null;
  const owned = commandOfScript(commands[name].script);
  for (const [pkg, owns] of Object.entries(table.packages)) {
    if (pkg !== CORE_PACKAGE && owns.includes(owned) && Object.hasOwn(splitOut, pkg)) return splitOut[pkg];
  }
  return null;
}

export interface ForwardOptions {
  /** The version `rungate` is: the package is fetched at exactly this one. */
  version: string;
  table: BoundaryTable;
  splitOut?: Record<string, string>;
  run?: Runner;
}

/**
 * Forward `name` to its package. Returns null when `rungate` runs it itself,
 * else the exit code to exit with.
 *
 * The fetch is its own step (`bun info`) because the two failures read the
 * same from `bunx`: a package that cannot be fetched and a command that
 * refused both exit non-zero. Asked first, "could not fetch" is a separate
 * message from the command's own refusal.
 *
 * `bun info` refuses to run where there is no package.json ("Bun could not
 * find a package.json file to install from"), and the empty directory a
 * generated workflow calls from is exactly that. So it runs in a scratch
 * directory holding `{}`; the command itself runs where the consumer is, with
 * every argument untouched, because the package's own bin defaults its project
 * root to that directory. The consumer's `.npmrc` and `bunfig.toml` are copied
 * into the scratch directory so a private registry resolves in both steps.
 */
export function forwardCommand(name: string, args: string[], opts: ForwardOptions): number | null {
  const pkg = forwardTarget(name, opts.table, opts.splitOut);
  if (pkg === null) return null;
  const run = opts.run ?? spawnRunner;
  const spec = `${pkg}@${opts.version}`;
  // `scratch` is const inside this closure so the write-site sweep can resolve it.
  const fetchStep = (): number => {
    const scratch = mkdtempSync(join(tmpdir(), "rungate-fetch-"));
    try {
      writeFileSync(join(scratch, "package.json"), "{}\n");
      // The registry and its credentials come from the consumer's own config; a
      // scratch directory without it would fail a package `bun x` can fetch.
      if (existsSync(".npmrc")) copyFileSync(".npmrc", join(scratch, ".npmrc"));
      if (existsSync("bunfig.toml")) copyFileSync("bunfig.toml", join(scratch, "bunfig.toml"));
      return run([process.execPath, "info", spec, "version"], scratch, true);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  };
  let fetched: number;
  try {
    fetched = fetchStep();
  } catch (e) {
    // A scratch directory or registry config that cannot be set up is a fetch that failed: same answer.
    console.error(`rungate: could not prepare the fetch of ${spec}: ${(e as Error).message}`);
    fetched = 1;
  }
  if (fetched !== 0) {
    console.error(
      `rungate: "${name}" is owned by the ${pkg} package and ${spec} could not be fetched, ` +
        `so the command did not run. Check the registry and that ${opts.version} of ${pkg} is published.`,
    );
    return 1;
  }
  return run([process.execPath, "x", spec, commandOfScript(CLI_COMMANDS[name].script), ...args]);
}
