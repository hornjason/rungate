/**
 * `rungate upgrade <version>` — SC-2855, ADR-050.
 *
 * A rungate release reached a consumer's pin only through a bump pull request
 * somebody filed by hand: eight of them in four days. This command is that
 * pull request, opened by the tool. Run in a consumer, it:
 *
 *   1. asks the registry whether it serves `<version>`, and refuses one it
 *      does not (exit 1, nothing touched);
 *   2. checks it holds a credential to push and open a pull request, and
 *      prints UNMEASURED naming the missing one when it does not (exit 2,
 *      nothing touched) — never success;
 *   3. sets the rungate pin in `package.json`, and in `bun.lock` by running
 *      `bun install --lockfile-only`;
 *   4. runs THAT version's `scaffold . --fix`, from a clean directory so no
 *      `bunfig.toml` of the consumer's is read by the published package;
 *   5. commits both on one branch, pushes it, and opens ONE pull request
 *      labelled `rungate-upgrade`.
 *
 * It files no issue: this module never runs a `gh issue` command, and
 * `test/rungate-upgrade.test.ts` holds that by listing every command run.
 *
 * ## The login is the lane's
 *
 * ADR-050 decision 1: the pull request is opened as the fleet's lane login,
 * rungate-bot, so there is no new secret. The credential read here is
 * whatever `gh` already holds (`GH_TOKEN`, `GITHUB_TOKEN`, or a stored login).
 * An unreadable one is the UNMEASURED line, not a guess that the push works.
 *
 * ## Side effects are one branch, and a failure puts the tree back
 *
 * The tree must be clean, so the only changes in it afterwards are this
 * command's. A failure after the branch is cut resets and cleans the tree,
 * returns to the starting branch and deletes the new local branch: it holds
 * nothing but what this run wrote.
 *
 * `--check` (SC-2856) is not this row's.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

/** The package whose pin an upgrade sets. */
export const PINNED_PACKAGE = "rungate";

/** The label the pull request carries, and the branch prefix it is cut on. */
export const UPGRADE_LABEL = "rungate-upgrade";

/** The default registry; `--registry` or `RUNGATE_UPGRADE_REGISTRY` replace it. */
export const DEFAULT_REGISTRY = "https://registry.npmjs.org";

/** Every section a dependency declaration can sit in. */
const DEP_SECTIONS = ["dependencies", "devDependencies", "optionalDependencies"] as const;

/** An exact published version: never a range, a tag or a path. */
const EXACT_VERSION = /^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$/;

/** Exit codes: 0 done (or nothing to do), 1 refused or failed, 2 UNMEASURED, 3 bad arguments. */
export const EXIT_REFUSED = 1;
export const EXIT_UNMEASURED = 2;
export const EXIT_USAGE = 3;

/** What the command tells a person to set when it cannot push. */
export const MISSING_CREDENTIAL =
  "GH_TOKEN (the lane's rungate-bot token, or a `gh auth login` that can push and open pull requests)";

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

export type Exec = (
  cmd: string,
  args: string[],
  opts?: { cwd?: string; env?: Record<string, string | undefined> },
) => ExecResult;

/** The registry's answer for one exact version. */
export type RegistryReading = "served" | "missing" | "unreadable";

export interface UpgradeDeps {
  exec: Exec;
  /** Whether the registry serves the package at that version. */
  readRegistry: (registry: string, version: string) => Promise<RegistryReading>;
  /** Environment the credential is read from. */
  env: Record<string, string | undefined>;
  out: (line: string) => void;
}

export interface UpgradeOptions {
  version: string;
  root: string;
  registry: string;
  /** The branch the pull request targets; the current branch when absent. */
  base?: string;
}

export function realExec(cmd: string, args: string[], opts: { cwd?: string; env?: Record<string, string | undefined> } = {}): ExecResult {
  const proc = Bun.spawnSync([cmd, ...args], {
    cwd: opts.cwd,
    env: { ...process.env, ...(opts.env ?? {}) } as Record<string, string>,
    stdout: "pipe",
    stderr: "pipe",
  });
  return { code: proc.exitCode ?? 1, stdout: proc.stdout.toString(), stderr: proc.stderr.toString() };
}

export async function realReadRegistry(registry: string, version: string): Promise<RegistryReading> {
  try {
    const res = await fetch(`${registry.replace(/\/+$/, "")}/${PINNED_PACKAGE}/${version}`, { signal: AbortSignal.timeout(15_000) });
    if (res.status === 200) return "served";
    if (res.status === 404) return "missing";
    return "unreadable";
  } catch {
    return "unreadable";
  }
}

/** The branch an upgrade to a version is cut on. */
export function upgradeBranch(version: string): string {
  return `${UPGRADE_LABEL}/${version}`;
}

/** The indent a JSON document uses, so a rewrite changes the pin and nothing else. */
function detectIndent(text: string): string | number {
  const m = text.match(/^\{\s*\n([ \t]+)"/);
  return m ? m[1] : 2;
}

/**
 * Set the rungate pin in every dependency section that declares it. Returns
 * the old pins, or null when `package.json` declares none (nothing to upgrade)
 * or cannot be read.
 */
export function setPin(root: string, version: string): { old: string[]; changed: boolean } | null {
  const path = join(root, "package.json");
  if (!existsSync(path)) return null;
  const text = readFileSync(path, "utf-8");
  let pkg: Record<string, Record<string, unknown> | undefined>;
  try {
    pkg = JSON.parse(text);
  } catch {
    return null;
  }
  const old: string[] = [];
  for (const section of DEP_SECTIONS) {
    const deps = pkg?.[section];
    if (deps && typeof deps[PINNED_PACKAGE] === "string") {
      old.push(deps[PINNED_PACKAGE] as string);
      deps[PINNED_PACKAGE] = version;
    }
  }
  if (old.length === 0) return null;
  const changed = old.some(v => v !== version);
  if (changed) writeFileSync(path, JSON.stringify(pkg, null, detectIndent(text)) + (text.endsWith("\n") ? "\n" : ""));
  return { old, changed };
}

const AUTH_FAILURE = /authentication failed|could not read username|permission denied|403|denied to|terminal prompts disabled|bad credentials|requires authentication|not logged in|HTTP 401/i;

export function parseArgs(argv: string[]): { version?: string; root?: string; registry?: string; base?: string; error?: string } {
  const out: { version?: string; root?: string; registry?: string; base?: string; error?: string } = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--project-root" || a === "--registry" || a === "--base") {
      const v = argv[++i];
      if (v === undefined || v.startsWith("--")) return { error: `${a} needs a value` };
      if (a === "--project-root") out.root = v;
      else if (a === "--registry") out.registry = v;
      else out.base = v;
    } else if (a.startsWith("--")) {
      return { error: `unknown flag ${a}` };
    } else if (out.version === undefined) {
      out.version = a;
    } else {
      return { error: `unexpected argument ${a}` };
    }
  }
  return out;
}

export const USAGE = "rungate upgrade <version> [--project-root <dir>] [--registry <url>] [--base <branch>]";

/** Run an upgrade. Returns the exit code; prints through `deps.out`. */
export async function upgrade(opts: UpgradeOptions, deps: UpgradeDeps): Promise<number> {
  const { exec, out } = deps;
  const { version, root } = opts;
  const git = (...args: string[]) => exec("git", args, { cwd: root });
  const branch = upgradeBranch(version);

  if (!EXACT_VERSION.test(version)) {
    out(`REFUSED — "${version}" is not an exact version (for example 0.8.54); a range or a tag has no one re-scaffold to run.`);
    return EXIT_REFUSED;
  }

  // 1. The registry must serve it.
  const reading = await deps.readRegistry(opts.registry, version);
  if (reading === "missing") {
    out(`REFUSED — ${opts.registry} does not serve ${PINNED_PACKAGE}@${version}; nothing was changed.`);
    return EXIT_REFUSED;
  }
  if (reading === "unreadable") {
    out(`UNMEASURED — ${opts.registry} could not be read, so whether it serves ${PINNED_PACKAGE}@${version} is unknown; nothing was changed.`);
    return EXIT_UNMEASURED;
  }

  // 2. A credential to push and open the pull request.
  const hasEnvToken = Boolean(deps.env.GH_TOKEN || deps.env.GITHUB_TOKEN);
  if (!hasEnvToken && exec("gh", ["auth", "token"], { cwd: root }).code !== 0) {
    out(`UNMEASURED — no credential to push and open a pull request: ${MISSING_CREDENTIAL}. Nothing was changed.`);
    return EXIT_UNMEASURED;
  }

  // 3. A tree this command can own.
  const inside = git("rev-parse", "--is-inside-work-tree");
  if (inside.code !== 0) {
    out(`REFUSED — ${root} is not a git working tree.`);
    return EXIT_REFUSED;
  }
  if (git("status", "--porcelain").stdout.trim() !== "") {
    out("REFUSED — the working tree has uncommitted changes; the upgrade commit must carry the pin and the re-scaffold and nothing else.");
    return EXIT_REFUSED;
  }
  const head = git("rev-parse", "--abbrev-ref", "HEAD").stdout.trim();
  const base = opts.base ?? head;
  if (!base || base === "HEAD") {
    out("REFUSED — HEAD is detached; pass --base <branch>.");
    return EXIT_REFUSED;
  }

  // One pull request per version: an open one is the answer.
  const existing = exec("gh", ["pr", "list", "--head", branch, "--state", "open", "--json", "url", "-q", ".[0].url"], { cwd: root });
  if (existing.code === 0 && existing.stdout.trim() !== "") {
    out(`${PINNED_PACKAGE} ${version}: a pull request is already open: ${existing.stdout.trim()}`);
    return 0;
  }

  const cut = git("checkout", "-q", "-B", branch);
  if (cut.code !== 0) {
    out(`REFUSED — could not cut ${branch}: ${cut.stderr.trim()}`);
    return EXIT_REFUSED;
  }
  const restore = () => {
    git("reset", "-q", "--hard");
    git("clean", "-qfd");
    git("checkout", "-q", head);
    git("branch", "-q", "-D", branch);
  };
  const fail = (msg: string, code = EXIT_REFUSED) => {
    restore();
    out(msg);
    return code;
  };

  // 4. The pin, then the lock.
  const pin = setPin(root, version);
  if (pin === null) return fail(`REFUSED — ${join(root, "package.json")} declares no ${PINNED_PACKAGE} pin (or cannot be read); there is nothing to upgrade.`);
  const install = exec("bun", ["install", "--lockfile-only"], { cwd: root });
  if (install.code !== 0) return fail(`FAILED — bun install --lockfile-only exited ${install.code}: ${install.stderr.trim().slice(0, 400)}`);
  const lockPath = join(root, "bun.lock");
  if (!existsSync(lockPath) || !readFileSync(lockPath, "utf-8").includes(`${PINNED_PACKAGE}@${version}`)) {
    return fail(`FAILED — bun.lock does not record ${PINNED_PACKAGE}@${version} after the install, so the pin would not be in both files.`);
  }

  // 5. That version's re-scaffold, from a clean directory (no bunfig.toml of the consumer's is read).
  const clean = mkdtempSync(join(tmpdir(), "rungate-upgrade-"));
  mkdirSync(clean, { recursive: true });
  const scaffold = exec("bunx", [`${PINNED_PACKAGE}@${version}`, "scaffold", root, "--fix"], {
    cwd: clean,
    env: { BUN_CONFIG_REGISTRY: opts.registry },
  });
  if (scaffold.code !== 0) return fail(`FAILED — ${PINNED_PACKAGE}@${version} scaffold --fix exited ${scaffold.code}: ${(scaffold.stderr || scaffold.stdout).trim().slice(0, 400)}`);

  // 6. One commit carrying both.
  git("add", "-A");
  if (git("status", "--porcelain").stdout.trim() === "") {
    restore();
    out(`${PINNED_PACKAGE} ${version}: already pinned in package.json and bun.lock and the re-scaffold changes nothing; no pull request to open.`);
    return 0;
  }
  const commit = git(
    "commit", "-q",
    "-m", `Upgrade ${PINNED_PACKAGE} to ${version}`,
    "-m", `Sets the ${PINNED_PACKAGE} pin in package.json and bun.lock and runs ${PINNED_PACKAGE}@${version} scaffold --fix (rungate upgrade, SC-2855).`,
  );
  if (commit.code !== 0) return fail(`FAILED — git commit exited ${commit.code}: ${commit.stderr.trim()}`);

  // 7. Push and open the pull request.
  const push = git("push", "-u", "origin", branch);
  if (push.code !== 0) {
    const why = push.stderr.trim();
    if (AUTH_FAILURE.test(why)) return fail(`UNMEASURED — the push was refused for want of a credential: ${MISSING_CREDENTIAL}. git said: ${why.slice(0, 300)}`, EXIT_UNMEASURED);
    return fail(`FAILED — git push exited ${push.code}: ${why.slice(0, 400)}`);
  }
  exec("gh", ["label", "create", UPGRADE_LABEL, "--description", "A rungate pin upgrade with its re-scaffold", "--color", "0e8a16", "--force"], { cwd: root });
  const body = [
    `Upgrades the ${PINNED_PACKAGE} pin from ${pin.old.join(", ")} to ${version}.`,
    "",
    `- \`package.json\` and \`bun.lock\` carry the new pin.`,
    `- \`${PINNED_PACKAGE}@${version} scaffold . --fix\` was run, and its output is in the same commit.`,
    "",
    "Opened by `rungate upgrade` (SC-2855). It files no issue.",
  ].join("\n");
  const pr = exec(
    "gh",
    ["pr", "create", "--base", base, "--head", branch, "--title", `Upgrade ${PINNED_PACKAGE} to ${version}`, "--body", body, "--label", UPGRADE_LABEL],
    { cwd: root },
  );
  if (pr.code !== 0) {
    const why = (pr.stderr || pr.stdout).trim();
    // The branch is pushed: leave it so a rerun finds it, and do not restore over a pushed commit.
    git("checkout", "-q", head);
    if (AUTH_FAILURE.test(why)) {
      out(`UNMEASURED — the branch ${branch} is pushed but the pull request was not opened, for want of a credential: ${MISSING_CREDENTIAL}. gh said: ${why.slice(0, 300)}`);
      return EXIT_UNMEASURED;
    }
    out(`FAILED — the branch ${branch} is pushed but gh pr create exited ${pr.code}: ${why.slice(0, 400)}`);
    return EXIT_REFUSED;
  }
  const url = exec("gh", ["pr", "view", branch, "--json", "url", "-q", ".url"], { cwd: root }).stdout.trim();
  git("checkout", "-q", head);
  out(`${PINNED_PACKAGE} ${version}: opened ${url || "a pull request"} (label ${UPGRADE_LABEL}).`);
  return 0;
}

export async function main(argv: string[], env: Record<string, string | undefined> = process.env): Promise<number> {
  const args = parseArgs(argv);
  if (args.error || !args.version) {
    console.error(`${args.error ?? "a version is required"}\nusage: ${USAGE}`);
    return EXIT_USAGE;
  }
  return upgrade(
    {
      version: args.version,
      root: resolve(args.root ?? process.cwd()),
      registry: args.registry ?? env.RUNGATE_UPGRADE_REGISTRY ?? DEFAULT_REGISTRY,
      base: args.base,
    },
    { exec: realExec, readRegistry: realReadRegistry, env, out: line => console.log(line) },
  );
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
