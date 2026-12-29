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
 *      `bun install --lockfile-only`, and in a tracked `package-lock.json`
 *      by editing its pin fields (SC-2859);
 *   4. runs THAT version's `scaffold . --fix`, from a clean directory so no
 *      `bunfig.toml` of the consumer's is read by the published package;
 *   5. commits both on one branch, pushes it, and opens ONE pull request
 *      labelled `rungate-upgrade`. Its body carries a `## Pre-PR review`
 *      section only when every path of the commit passes the update-bot file
 *      rule (#5025); otherwise it carries `## Unowned files` and
 *      closing-references' CRC-A2 refuses it, as on main;
 *   6. arms squash auto-merge on it, pinned to the pushed commit, so it merges
 *      once the consumer's required checks pass (ADR-050 decision 4). A refused
 *      arm is UNMEASURED (exit 2): the pull request stays open and a merge by
 *      hand is still owed.
 *
 * An older `rungate-upgrade/<version>` pull request still open is read first (#5084):
 * one armed with no required check failed is waited on (WAITS, exit 0, nothing touched),
 * one unarmed or with a failed required check is closed with a comment line and its branch
 * kept, and one for a newer version refuses the run. An unreadable list is UNMEASURED.
 *
 * It files no issue: this module never runs a `gh issue` command, and
 * `test/rungate-upgrade.test.ts` holds that by listing every command run.
 *
 * The run is handed to the version it installs (#5044): once the registry serves
 * it, a different running version runs `bunx rungate@<version> upgrade`, so a fix
 * to this command reaches the pull request that brings it in, not the one after.
 *
 * ## The login is the lane's
 *
 * ADR-050 decision 1: the pull request is opened as the fleet's lane login,
 * the lane's bot, so there is no new secret. The credential read here is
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
 * `--check` (SC-2856) is `checkUpgrade`, below: it reads, and changes nothing.
 * When package.json holds a range rather than one version (what `scaffold --fix`
 * writes), the pin it compares is the version the root `bun.lock` resolves.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isDependencyManifest } from "./closing-reference-audit";
import { readUpgradeChannel } from "./config-readers";
import { resolveGitHubToken } from "./github";
import { join, resolve } from "node:path";
import { ownedFileFor } from "./scaffold/owned-files";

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
  "GH_TOKEN (the lane's bot token, or a `gh auth login` that can push and open pull requests)";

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
  /** The running package's own version, or null when it could not be read (#5044). */
  runningVersion: string | null;
}

/** Set on the handed-to run to the version it was handed, so that run never hands off again. */
export const HANDED_TO_ENV = "RUNGATE_UPGRADE_HANDED_TO";

/** The version of the rungate that is running this command, read from its own `package.json`; null when unreadable. */
export function readRunningVersion(): string | null {
  try {
    const v = JSON.parse(readFileSync(join(import.meta.dir, "..", "package.json"), "utf-8"))?.version;
    return typeof v === "string" && v.length > 0 ? v : null;
  } catch {
    return null;
  }
}

export interface UpgradeOptions {
  version: string;
  root: string;
  registry: string;
  /** The branch the pull request targets; the current branch when absent. */
  base?: string;
}

export function realExec(cmd: string, args: string[], opts: { cwd?: string; env?: Record<string, string | undefined> } = {}): ExecResult {
  try {
    const proc = Bun.spawnSync([cmd, ...args], {
      cwd: opts.cwd,
      env: { ...process.env, ...(opts.env ?? {}) } as Record<string, string>,
      stdout: "pipe",
      stderr: "pipe",
    });
    return { code: proc.exitCode ?? 1, stdout: proc.stdout.toString(), stderr: proc.stderr.toString() };
  } catch (e) {
    // A binary that is not on PATH throws instead of exiting: report it as a non-zero exit so the caller's failure path restores the tree.
    return { code: 127, stdout: "", stderr: `could not run ${cmd}: ${e instanceof Error ? e.message : String(e)}` };
  }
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
  if (changed) {
    let next = JSON.stringify(pkg, null, detectIndent(text)) + (text.endsWith("\n") ? "\n" : "");
    // A CRLF file keeps its line endings, so the diff is the pin and nothing else.
    if (text.includes("\r\n")) next = next.replace(/\r?\n/g, "\r\n");
    writeFileSync(path, next);
  }
  return { old, changed };
}

/**
 * Set the pin in a `package-lock.json` the consumer tracks as a mirror (SC-2859): the rungate entry in each
 * dependency section of `packages[""]`, and `packages["node_modules/rungate"].version`. It edits those fields
 * only and runs no `npm install`, which would add `resolved` and `integrity` to a mirror that has none. Indent,
 * line endings and the final newline are kept, so the diff is the pin lines and nothing else.
 *
 * Returns null when there is no such file, `{ error }` when the file cannot be set exactly (it does not parse,
 * is not lockfileVersion 2 or 3, carries a `resolved` or `integrity` that would go stale, or names rungate
 * nowhere), and `{ changed }` otherwise. An error writes nothing.
 */
export function setLockPin(root: string, version: string): { changed: boolean } | { error: string } | null {
  const path = join(root, "package-lock.json");
  if (!existsSync(path)) return null;
  const text = readFileSync(path, "utf-8");
  let lock: any;
  try {
    lock = JSON.parse(text);
  } catch (e) {
    return { error: `package-lock.json does not parse (${e instanceof Error ? e.message : String(e)})` };
  }
  if (lock === null || typeof lock !== "object" || ![2, 3].includes(lock.lockfileVersion)) {
    return { error: `package-lock.json is lockfileVersion ${JSON.stringify(lock?.lockfileVersion)}, and only 2 and 3 can be set exactly` };
  }
  // The file is rewritten from the parsed value, so one laid out any other way would change more than the pin lines.
  const render = (value: unknown): string => {
    let s = JSON.stringify(value, null, detectIndent(text)) + (text.endsWith("\n") ? "\n" : "");
    if (text.includes("\r\n")) s = s.replace(/\r?\n/g, "\r\n");
    return s;
  };
  if (render(lock) !== text) return { error: "package-lock.json is not laid out the way JSON.stringify writes it, so a rewrite would change more than the pin lines" };
  const entryKey = `node_modules/${PINNED_PACKAGE}`;
  const entry = lock.packages?.[entryKey];
  // A lockfileVersion 2 file repeats the entry in its legacy `dependencies` section.
  const legacy = lock.lockfileVersion === 2 ? lock.dependencies?.[PINNED_PACKAGE] : undefined;
  for (const [where, holder] of [[`${entryKey} entry`, entry], ["dependencies.rungate entry", legacy]] as const) {
    if (!holder || typeof holder !== "object") continue;
    for (const field of ["resolved", "integrity"]) {
      if (field in holder) return { error: `package-lock.json's ${where} carries ${field}, which would be stale after the pin moves` };
    }
  }
  let found = false;
  let changed = false;
  const set = (holder: Record<string, unknown>, key: string) => {
    found = true;
    if (holder[key] !== version) changed = true;
    holder[key] = version;
  };
  const root0 = lock.packages?.[""];
  if (root0 && typeof root0 === "object") {
    for (const section of DEP_SECTIONS) {
      const deps = root0[section];
      if (deps && typeof deps[PINNED_PACKAGE] === "string") set(deps, PINNED_PACKAGE);
    }
  }
  if (entry && typeof entry === "object") set(entry, "version");
  if (legacy && typeof legacy === "object") set(legacy, "version");
  if (!found) return { error: `package-lock.json names ${PINNED_PACKAGE} nowhere (no dependency entry in packages[""] and no ${entryKey})` };
  if (changed) writeFileSync(path, render(lock));
  return { changed };
}

const AUTH_FAILURE = /authentication failed|could not read username|permission denied|\b403\b|denied to|terminal prompts disabled|bad credentials|requires authentication|not logged in|HTTP 401/i;

export function parseArgs(argv: string[]): { version?: string; root?: string; registry?: string; base?: string; check?: boolean; error?: string } {
  const out: { version?: string; root?: string; registry?: string; base?: string; check?: boolean; error?: string } = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--check") {
      out.check = true;
    } else if (a === "--project-root" || a === "--registry" || a === "--base") {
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

export const USAGE = "rungate upgrade <version> [--project-root <dir>] [--registry <url>] [--base <branch>] | rungate upgrade --check [--project-root <dir>] [--registry <url>]";

/** What the registry says about the package: its dist-tags and every version it serves. */
export interface Packument {
  distTags: Record<string, string>;
  versions: string[];
}

export interface CheckDeps {
  /** `null` when the registry could not be read or answered something that is not a packument. */
  readPackument: (registry: string) => Promise<Packument | null>;
  out: (line: string) => void;
}

export async function realReadPackument(registry: string): Promise<Packument | null> {
  try {
    const res = await fetch(`${registry.replace(/\/+$/, "")}/${PINNED_PACKAGE}`, { signal: AbortSignal.timeout(15_000) });
    if (res.status !== 200) return null;
    const body = (await res.json()) as { "dist-tags"?: unknown; versions?: unknown };
    const tags = body["dist-tags"];
    if (!tags || typeof tags !== "object" || !body.versions || typeof body.versions !== "object") return null;
    const distTags: Record<string, string> = {};
    for (const [k, v] of Object.entries(tags)) if (typeof v === "string") distTags[k] = v;
    return { distTags, versions: Object.keys(body.versions) };
  } catch {
    return null;
  }
}

/** The rungate pin in a consumer's package.json: the first section naming it, a range's `^`/`~` dropped; `null` when absent or not an exact version. */
export function readPin(root: string): string | null {
  const path = join(root, "package.json");
  if (!existsSync(path)) return null;
  let pkg: Record<string, Record<string, unknown> | undefined>;
  try {
    pkg = JSON.parse(readFileSync(path, "utf-8"));
  } catch {
    return null;
  }
  const raw = readPinSpec(pkg);
  if (raw === null) return null;
  // `^X.Y.0-0` is the range `harnessDevDepRange` writes (it admits every X.Y release), never a pin to the `-0` prerelease: the lock reads it.
  if (/^[\^~]\d+\.\d+\.\d+-0$/.test(raw)) return null;
  const bare = raw.replace(/^[\^~]/, "");
  return EXACT_VERSION.test(bare) ? bare : null;
}

/** The raw rungate spec in a parsed package.json: the first section naming it; `null` when none does. */
function readPinSpec(pkg: Record<string, Record<string, unknown> | undefined> | null | undefined): string | null {
  for (const section of DEP_SECTIONS) {
    const raw = pkg?.[section]?.[PINNED_PACKAGE];
    if (typeof raw === "string") return raw;
  }
  return null;
}

/** The raw rungate spec in a consumer's package.json, or `null` when the file or the entry is absent or unparseable. */
function readSpec(root: string): string | null {
  try {
    return readPinSpec(JSON.parse(readFileSync(join(root, "package.json"), "utf-8")));
  } catch {
    return null;
  }
}

/** The version a consumer's `bun.lock` resolves rungate to, read by text (the file is not strict JSON); `null` when absent, unreadable or without a rungate entry. */
export function readLockedPin(root: string): string | null {
  let text: string;
  try {
    text = readFileSync(join(root, "bun.lock"), "utf-8");
  } catch {
    return null;
  }
  const m = /"rungate":\s*\[\s*"rungate@([^"]+)"/.exec(text);
  return m && EXACT_VERSION.test(m[1]) ? m[1] : null;
}

/**
 * `rungate upgrade --check` (SC-2856, ADR-050): the consumer's pin beside its
 * channel's dist-tag, and CURRENT, BEHIND with the releases between, or
 * UNMEASURED. The channel comes from the one `upgrade.channel` reader (#4148);
 * a registry that cannot be read is UNMEASURED, never CURRENT.
 *
 * "Releases between" counts the versions the registry serves that are newer
 * than the pin and no newer than the tag; on `latest` a prerelease is not a
 * release a consumer would take, so it is not counted.
 */
export async function checkUpgrade(opts: { root: string; registry: string }, deps: CheckDeps): Promise<number> {
  const { out } = deps;
  const unmeasured = (why: string) => {
    out(`UNMEASURED — ${why}`);
    return EXIT_UNMEASURED;
  };
  let pin = readPin(opts.root);
  if (pin === null) {
    const spec = readSpec(opts.root);
    if (spec === null) return unmeasured(`no exact ${PINNED_PACKAGE} pin could be read from ${join(opts.root, "package.json")}, so there is nothing to compare.`);
    // A range (the scaffold writes one): the pin is the version the lockfile installs, never the range itself.
    pin = readLockedPin(opts.root);
    if (pin === null) {
      return unmeasured(`${join(opts.root, "package.json")} names ${PINNED_PACKAGE} as \`${spec}\`, not one version, and no ${PINNED_PACKAGE} version could be read from ${join(opts.root, "bun.lock")}, so there is nothing to compare.`);
    }
    out(`${PINNED_PACKAGE} is \`${spec}\` in package.json, not one version; bun.lock installs ${PINNED_PACKAGE}@${pin}, so that is the pin.`);
  }

  let reading;
  try {
    reading = readUpgradeChannel(opts.root);
  } catch (e) {
    return unmeasured(`the channel could not be read: ${e instanceof Error ? e.message : String(e)}`);
  }
  const channel = reading.channel;
  if (reading.unsetLine) out(reading.unsetLine);

  const packument = await deps.readPackument(opts.registry);
  if (packument === null) return unmeasured(`${opts.registry} could not be read, so whether ${PINNED_PACKAGE}@${pin} is current for \`${channel}\` is unknown.`);
  const tag = packument.distTags[channel];
  if (!tag || !EXACT_VERSION.test(tag)) return unmeasured(`${opts.registry} carries no \`${channel}\` dist-tag for ${PINNED_PACKAGE}, so whether ${PINNED_PACKAGE}@${pin} is current is unknown.`);

  const head = `${PINNED_PACKAGE} pin ${pin}, ${channel} ${tag}`;
  const order = Bun.semver.order(pin, tag);
  if (order >= 0) {
    out(`CURRENT — ${head}${order > 0 ? " (the pin is ahead of the tag; nothing newer is on this channel)" : ""}`);
    return 0;
  }
  // The tag always counts, even when the registry's version list omits it or it is itself a prerelease, so a BEHIND line never reads 0 releases between.
  const between = new Set(
    [...packument.versions, tag].filter(
      v =>
        EXACT_VERSION.test(v) &&
        (channel === "next" || v === tag || !v.includes("-")) &&
        Bun.semver.order(v, pin) > 0 &&
        Bun.semver.order(v, tag) <= 0,
    ),
  ).size;
  out(`BEHIND — ${head}: ${between} release${between === 1 ? "" : "s"} between`);
  return 0;
}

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

  // The version being installed writes the pull request, so a fix it carries holds for the pull request that brings it in (#5044). Before this, nothing is touched.
  if (deps.env[HANDED_TO_ENV] !== version) {
    if (deps.runningVersion === null) {
      out(`UNMEASURED — the running rungate's version could not be read, so this run is not handed to ${PINNED_PACKAGE}@${version}`);
    } else if (deps.runningVersion !== version) {
      const clean = mkdtempSync(join(tmpdir(), "rungate-upgrade-"));
      const handed = exec(
        "bunx",
        [`${PINNED_PACKAGE}@${version}`, "upgrade", version, "--project-root", root, "--registry", opts.registry, ...(opts.base !== undefined ? ["--base", opts.base] : [])],
        { cwd: clean, env: { ...deps.env, BUN_CONFIG_REGISTRY: opts.registry, [HANDED_TO_ENV]: version } },
      );
      rmSync(clean, { recursive: true, force: true });
      for (const text of [handed.stdout, handed.stderr]) if (text.trim() !== "") out(text.trimEnd());
      return handed.code;
    }
  }

  // 2. A credential to push and open the pull request.
  const hasEnvToken = Boolean(resolveGitHubToken(deps.env));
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
  const headRef = git("rev-parse", "--abbrev-ref", "HEAD").stdout.trim();
  const headSha = git("rev-parse", "HEAD").stdout.trim();
  const detached = !headRef || headRef === "HEAD";
  const base = opts.base ?? (detached ? "" : headRef);
  if (!base) {
    out("REFUSED — HEAD is detached; pass --base <branch>.");
    return EXIT_REFUSED;
  }
  /** Back to where the run started: the branch, or the commit when HEAD was detached. */
  const goHome = () => (detached ? git("checkout", "-q", "--detach", headSha) : git("checkout", "-q", headRef));

  // One pull request per version: an open one is the answer.
  const existing = exec("gh", ["pr", "list", "--head", branch, "--state", "open", "--json", "url,autoMergeRequest", "-q", ".[0] // empty | (.url + (if .autoMergeRequest then \"\" else \" unarmed\" end))"], { cwd: root });
  if (existing.code === 0 && existing.stdout.trim() !== "") {
    const unarmed = existing.stdout.trim().endsWith(" unarmed");
    const openUrl = existing.stdout.trim().replace(/ unarmed$/, "");
    if (unarmed) {
      out(`UNMEASURED — ${PINNED_PACKAGE} ${version}: a pull request is already open: ${openUrl}, but auto-merge is not armed on it; arm it, or close it and run again.`);
      return EXIT_UNMEASURED;
    }
    out(`${PINNED_PACKAGE} ${version}: a pull request is already open: ${openUrl}`);
    return 0;
  }

  // Another version's bump that is still open (#5084): one about to merge is waited on, one that cannot is closed, a newer one refuses the run.
  const others = exec("gh", ["pr", "list", "--label", UPGRADE_LABEL, "--state", "open", "--json", "number,headRefName,baseRefName,url,autoMergeRequest,mergeable"], { cwd: root });
  let listed: { number: number; headRefName: string; baseRefName?: string; mergeable?: string; url: string; autoMergeRequest: unknown }[] | null = null;
  if (others.code === 0) {
    try {
      const parsed: unknown = JSON.parse(others.stdout);
      if (Array.isArray(parsed)) listed = parsed;
    } catch {
      listed = null;
    }
  }
  if (listed === null) {
    out(`UNMEASURED — the open ${UPGRADE_LABEL} pull requests could not be read (${others.stderr.trim().slice(0, 300) || "unparseable list"}), so whether an older bump is in the way is unknown; nothing was changed.`);
    return EXIT_UNMEASURED;
  }
  const bumps = listed
    .map(p => ({ ...p, bumpVersion: p.headRefName.startsWith(`${UPGRADE_LABEL}/`) ? p.headRefName.slice(UPGRADE_LABEL.length + 1) : "" }))
    .filter(p => p.baseRefName === base && EXACT_VERSION.test(p.bumpVersion) && p.bumpVersion !== version);
  const newer = bumps.find(p => Bun.semver.order(p.bumpVersion, version) > 0);
  if (newer) {
    out(`REFUSED — ${newer.headRefName} (#${newer.number}) is open and is for a newer version than ${version}; nothing was changed.`);
    return EXIT_REFUSED;
  }
  const toClose: typeof bumps = [];
  for (const old of bumps) {
    let failing = false;
    if (old.autoMergeRequest) {
      const checks = exec("gh", ["pr", "checks", String(old.number), "--required", "--json", "name,bucket"], { cwd: root });
      let read: { bucket?: string }[] | null = null;
      // gh exits 8 while checks are pending: the JSON is still the reading.
      if (checks.code === 0 || checks.code === 8) {
        try {
          const parsed: unknown = JSON.parse(checks.stdout);
          if (Array.isArray(parsed)) read = parsed;
        } catch {
          read = null;
        }
      }
      if (read === null) {
        out(`UNMEASURED — the required checks of ${old.headRefName} (#${old.number}) could not be read (${checks.stderr.trim().slice(0, 300) || "unparseable"}), so whether it can still merge is unknown; nothing was changed.`);
        return EXIT_UNMEASURED;
      }
      failing = read.some(ch => ch.bucket === "fail" || ch.bucket === "cancel") || old.mergeable === "CONFLICTING";
      if (!failing) {
        out(`WAITS — ${old.headRefName} (#${old.number}) is armed and no required check failed, so ${PINNED_PACKAGE} ${version} waits for it to merge`);
        return 0;
      }
    }
    toClose.push(old);
  }

  // The branch is this run's alone: one that exists, here or on origin, is somebody's earlier work, and is never reset, deleted or pushed over.
  const onRemote = git("ls-remote", "--exit-code", "--heads", "origin", branch);
  if (git("rev-parse", "--verify", "-q", `refs/heads/${branch}`).code === 0 || onRemote.code === 0) {
    out(`REFUSED — the branch ${branch} already exists (here or on origin) and no pull request from it is open; open one from it, or delete the branch and run again.`);
    return EXIT_REFUSED;
  }
  if (onRemote.code !== 2) {
    const why = onRemote.stderr.trim();
    if (AUTH_FAILURE.test(why)) {
      out(`UNMEASURED — origin could not be read for want of a credential: ${MISSING_CREDENTIAL}. git said: ${why.slice(0, 300)}`);
      return EXIT_UNMEASURED;
    }
    out(`FAILED — git ls-remote origin exited ${onRemote.code}: ${why.slice(0, 400)}`);
    return EXIT_REFUSED;
  }

  // An older bump is closed only after the new pull request is open (below): a failure in any step before that must not leave a consumer with no open bump.
  const closeOlder = (opened: string): number | null => {
    for (const old of toClose) {
      const closed = exec("gh", ["pr", "close", String(old.number), "--comment", `\`rungate upgrade\` closed it as superseded: ${PINNED_PACKAGE} ${version} replaces ${old.headRefName}, which was ${old.autoMergeRequest ? "armed but a required check failed or it conflicts with its base" : "not armed"}. The branch is kept, so reopening this pull request undoes the close.`], { cwd: root });
      if (closed.code !== 0) {
        out(`FAILED — opened ${opened}, but could not close ${old.headRefName} (#${old.number}): ${closed.stderr.trim().slice(0, 400)}; close it by hand.`);
        return EXIT_REFUSED;
      }
      out(`closed ${old.url} as superseded by ${PINNED_PACKAGE} ${version}`);
    }
    return null;
  };

  // Cut from origin's base, never from whatever HEAD carries, so the pull request holds this change and no other.
  const fetched = git("fetch", "-q", "origin", base);
  if (fetched.code !== 0) {
    out(`FAILED — git fetch origin ${base} exited ${fetched.code}: ${fetched.stderr.trim().slice(0, 400)}`);
    return EXIT_REFUSED;
  }
  const cut = git("checkout", "-q", "-b", branch, "FETCH_HEAD");
  if (cut.code !== 0) {
    out(`REFUSED — could not cut ${branch} from origin/${base}: ${cut.stderr.trim()}`);
    return EXIT_REFUSED;
  }
  const restore = () => {
    git("reset", "-q", "--hard");
    git("clean", "-qfd");
    goHome();
    git("branch", "-q", "-D", branch);
  };
  const fail = (msg: string, code = EXIT_REFUSED) => {
    restore();
    out(msg);
    return code;
  };

  // Everything after the cut runs inside one guard: a throw (a full disk, a TMPDIR that is gone) must reach fail(), never leave the branch checked out with edited files.
  try {
    return afterCut();
  } catch (e) {
    return fail(`FAILED — ${e instanceof Error ? e.message : String(e)}`);
  }

  function afterCut(): number {
  // 4. The pin, then the lock.
  const pin = setPin(root, version);
  if (pin === null) return fail(`REFUSED — ${join(root, "package.json")} declares no ${PINNED_PACKAGE} pin (or cannot be read); there is nothing to upgrade.`);
  // A tracked package-lock.json is a mirror a consumer's own check reads (SC-2859): the pin is set there in the same step, or the run fails.
  let lockChanged = false;
  if (existsSync(join(root, "package-lock.json")) && git("ls-files", "--error-unmatch", "package-lock.json").code === 0) {
    const mirrored = setLockPin(root, version);
    if (mirrored === null) return fail(`FAILED — package-lock.json is tracked but cannot be read, so the pin would not be in every file.`);
    if ("error" in mirrored) return fail(`FAILED — ${mirrored.error}, so the pin would not be in every file.`);
    lockChanged = mirrored.changed;
  }
  const install = exec("bun", ["install", "--lockfile-only"], { cwd: root });
  if (install.code !== 0) return fail(`FAILED — bun install --lockfile-only exited ${install.code}: ${install.stderr.trim().slice(0, 400)}`);
  const lockPath = join(root, "bun.lock");
  if (!existsSync(lockPath) || !readFileSync(lockPath, "utf-8").includes(`"${PINNED_PACKAGE}@${version}"`)) {
    return fail(`FAILED — bun.lock does not record "${PINNED_PACKAGE}@${version}" after the install, so the pin would not be in both files.`);
  }

  // 5. That version's re-scaffold, from a clean directory (no bunfig.toml of the consumer's is read).
  const clean = mkdtempSync(join(tmpdir(), "rungate-upgrade-"));
  const scaffold = exec("bunx", [`${PINNED_PACKAGE}@${version}`, "scaffold", root, "--fix"], {
    cwd: clean,
    env: { BUN_CONFIG_REGISTRY: opts.registry },
  });
  rmSync(clean, { recursive: true, force: true });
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
    "-m", `Sets the ${PINNED_PACKAGE} pin in ${lockChanged ? "package.json, bun.lock and package-lock.json" : "package.json and bun.lock"} and runs ${PINNED_PACKAGE}@${version} scaffold --fix (rungate upgrade, SC-2855).`,
  );
  if (commit.code !== 0) return fail(`FAILED — git commit exited ${commit.code}: ${commit.stderr.trim()}`);
  // The commit's own paths, read by the file rule closing-references applies to an update bot's bump: the body below says what that reading found (#5025).
  const changedRead = git("diff-tree", "--no-commit-id", "--name-only", "-r", "-z", "HEAD");
  if (changedRead.code !== 0) return fail(`FAILED — git diff-tree exited ${changedRead.code}: ${changedRead.stderr.trim().slice(0, 400)}; nothing was pushed.`);
  const changedPaths = changedRead.stdout.split("\0").filter(p => p !== "");
  // The package-lock.json mirror this run set the pin in is a dependency manifest (lib/risk-tier.ts lists it), though the update-bot rule's own list omits it: never tell a reviewer to read the pin the command wrote (#5025 review).
  const unowned = changedPaths.filter(p => !isDependencyManifest(p) && !(lockChanged && p === "package-lock.json") && ownedFileFor(p) === null);

  // 7. The label must exist before anything is pushed: a push followed by a pull request that cannot carry its label is a branch nobody opened.
  const labelled = exec("gh", ["label", "create", UPGRADE_LABEL, "--description", "A rungate pin upgrade with its re-scaffold", "--color", "0e8a16", "--force"], { cwd: root });
  if (labelled.code !== 0) {
    const listed = exec("gh", ["label", "list", "--limit", "1000", "--json", "name", "-q", ".[].name"], { cwd: root });
    if (!listed.stdout.split("\n").map(l => l.trim()).includes(UPGRADE_LABEL)) {
      const why = (labelled.stderr || labelled.stdout).trim();
      if (AUTH_FAILURE.test(why)) return fail(`UNMEASURED — the label ${UPGRADE_LABEL} does not exist and could not be created for want of a credential: ${MISSING_CREDENTIAL}. gh said: ${why.slice(0, 300)}`, EXIT_UNMEASURED);
      return fail(`FAILED — the label ${UPGRADE_LABEL} does not exist and gh label create exited ${labelled.code}: ${why.slice(0, 400)}; nothing was pushed.`);
    }
  }

  // 8. Push and open the pull request.
  const push = git("push", "-u", "origin", branch);
  if (push.code !== 0) {
    const why = push.stderr.trim();
    if (AUTH_FAILURE.test(why)) return fail(`UNMEASURED — the push was refused for want of a credential: ${MISSING_CREDENTIAL}. git said: ${why.slice(0, 300)}`, EXIT_UNMEASURED);
    return fail(`FAILED — git push exited ${push.code}: ${why.slice(0, 400)}`);
  }
  const body = [
    `Upgrades the ${PINNED_PACKAGE} pin from ${pin.old.join(", ")} to ${version}.`,
    "",
    lockChanged ? `- \`package.json\`, \`bun.lock\` and \`package-lock.json\` carry the new pin.` : `- \`package.json\` and \`bun.lock\` carry the new pin.`,
    `- \`${PINNED_PACKAGE}@${version} scaffold . --fix\` was run, and its output is in the same commit.`,
    "",
    "Opened by `rungate upgrade` (SC-2855). It files no issue.",
    "",
    ...(unowned.length === 0
      ? [
        // Last in the body: text after the section's own lines would count as review text to `showsReview`, and an empty section would then pass CRC-A2.
        "## Pre-PR review",
        "",
        `No agent wrote this diff, so no fresh-context subagent read it. It is the pin and \`${PINNED_PACKAGE}@${version} scaffold . --fix\` output; its changed paths are checked here against the file rule closing-references applies to an update bot's bump (SC-2827).`,
        "",
        `Found none: each of the ${changedPaths.length} changed files is a dependency manifest or a file the scaffold owns.`,
      ]
      : [
        // A file the update-bot rule does not cover is owed a human read: write no Pre-PR review section, so CRC-A2 refuses as it does on main (#5025 round 3 ruling).
        "## Unowned files",
        "",
        "These files are neither a dependency manifest nor a file this rungate's scaffold owns, so no review section is written. Whoever reads them adds a `## Pre-PR review` section saying what the read found.",
        "",
        ...unowned.map(p => `- \`${p}\`: neither a dependency manifest nor a file this ${PINNED_PACKAGE}'s scaffold owns.`),
      ]),
  ].join("\n");
  const pr = exec(
    "gh",
    ["pr", "create", "--base", base, "--head", branch, "--title", `Upgrade ${PINNED_PACKAGE} to ${version}`, "--body", body, "--label", UPGRADE_LABEL],
    { cwd: root },
  );
  if (pr.code !== 0) {
    const why = (pr.stderr || pr.stdout).trim();
    // The branch is pushed: keep it (a rerun refuses on it and names it) and do not restore over a pushed commit.
    goHome();
    if (AUTH_FAILURE.test(why)) {
      out(`UNMEASURED — the branch ${branch} is pushed but the pull request was not opened, for want of a credential: ${MISSING_CREDENTIAL}. gh said: ${why.slice(0, 300)}`);
      return EXIT_UNMEASURED;
    }
    out(`FAILED — the branch ${branch} is pushed but gh pr create exited ${pr.code}: ${why.slice(0, 400)}`);
    return EXIT_REFUSED;
  }
  const url = exec("gh", ["pr", "view", branch, "--json", "url", "-q", ".url"], { cwd: root }).stdout.trim();
  // 9. Arm squash auto-merge on the commit this run pushed (ADR-050 decision 4), so a head someone else replaced is never merged.
  const tipRead = git("rev-parse", "HEAD");
  const tip = tipRead.stdout.trim();
  // No readable tip means no pin to hold the merge to: never arm without one.
  const armed = tipRead.code === 0 && /^[0-9a-f]{40,64}$/.test(tip)
    ? exec("gh", ["pr", "merge", branch, "--auto", "--squash", "--match-head-commit", tip], { cwd: root })
    : { code: 1, stdout: "", stderr: `git rev-parse HEAD gave no commit (${tipRead.stderr.trim().slice(0, 200) || "empty"})` };
  goHome();
  // The new pull request is open: the older bump it replaces may be closed now, armed or not.
  const closeFailed = closeOlder(url || "a pull request");
  if (closeFailed !== null) return closeFailed;
  if (armed.code !== 0) {
    // The pull request and the pushed branch stay: a merge by hand is still owed, and this never reads as done.
    const why = (armed.stderr || armed.stdout).trim();
    out(`UNMEASURED — opened ${url || "a pull request"}, but auto-merge was not armed: ${why.slice(0, 400)}`);
    return EXIT_UNMEASURED;
  }
  out(`${PINNED_PACKAGE} ${version}: opened ${url || "a pull request"} (label ${UPGRADE_LABEL}); auto-merge armed (squash).`);
  return 0;
  }
}

export async function main(argv: string[], env: Record<string, string | undefined> = process.env): Promise<number> {
  const args = parseArgs(argv);
  if (args.check && !args.error && !args.version && args.base === undefined) {
    return checkUpgrade(
      { root: resolve(args.root ?? process.cwd()), registry: args.registry ?? env.RUNGATE_UPGRADE_REGISTRY ?? DEFAULT_REGISTRY },
      { readPackument: realReadPackument, out: line => console.log(line) },
    );
  }
  if (args.check && !args.error) {
    console.error(`--check takes no version and no --base\nusage: ${USAGE}`);
    return EXIT_USAGE;
  }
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
    { exec: realExec, readRegistry: realReadRegistry, env, out: line => console.log(line), runningVersion: readRunningVersion() },
  );
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
