/**
 * config-loader.ts — the one module that knows where rungate config LIVES
 *
 * Reads config from .claude/rungate/ directory (preferred) or
 * .claude/rungate.json (fallback). Merges directory files into
 * the same shape as the monolith for backward compatibility.
 *
 * It owns the WRITE side too (#415). ADR-002 D1 is usually quoted as "only
 * this module may read the config", but the thing being centralised is the
 * knowledge of which file a project's config is in, and a writer that answers
 * that question for itself is a second answer to drift from. `create-brief`
 * was the live instance: it built `.claude/rungate.json`, handed it to a
 * writer, and on a project that had followed the documented migration printed
 * "not found — role not registered", naming a file the project is documented
 * not to have. The brief was written and the role was registered nowhere.
 */
import { spawnSync } from "child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { codeOf, Presence } from "./path-probe";
import { join } from "path";
import { z } from "zod";
import {
  ContainerSchema,
  DevSchema,
  ProdSchema,
  ProjectHarnessSchema,
  TestSchema,
  forbiddenContainerCommands,
} from "./rungate-schema";

export interface ComplianceRule {
  description: string;
  directives: string[];
  reinforcement: string;
  tiers: Record<string, { action: string; hook?: string }>;
  threshold: { consecutive: number; promote: number };
}

export interface OrganizeExternalSource {
  path: string;
  type: string;
  target: string | null;
  method: "symlink" | "copy" | "discover";
  matchBy: string;
}

export interface ComplianceConfig {
  rules: Record<string, ComplianceRule>;
  defaults: { consecutiveFailThreshold: number; tierPromotionThreshold: number };
  organize: {
    fileTypes: string[];
    artifactClassification: Record<string, string>;
    externalSources: OrganizeExternalSource[];
    /**
     * Names a cross-project document may call this project by (#442).
     *
     * Optional: the directory name and the GitHub slug are derived from the
     * tree, so this is only for what a human knows — the abbreviation, the
     * product name, the thing the team says out loud.
     */
    aliases?: string[];
  };
}

/**
 * URLs are validated where a config is AUTHORED (`parseProjectHarness`), not
 * where it is READ. A reader that throws on a cosmetically odd `apiBase` turns
 * a working project into a broken one, which is the opposite of ADR-001 D2's
 * intent: the loader distinguishes present / absent / unreadable, and nothing
 * else. Top-level keys are optional for the same reason — requiring `project`
 * here would add a third outcome the two wrappers have no way to express.
 */
const LooseUrl = z.string().nullish();

/**
 * #5288: one session kind the instruction-surface budget counts beyond the
 * root's rules. The files are repo-relative or `plugin:<name>/<path>`. Strict:
 * a profile naming no file would count as 0 bytes, the reading this exists to
 * remove, so it is a config nothing can read.
 */
const SessionProfileSchema = z
  .object({
    name: z.string().min(1),
    agentFile: z.string().min(1).optional(),
    briefFile: z.string().min(1).optional(),
  })
  .strict()
  .refine(p => p.agentFile !== undefined || p.briefFile !== undefined, {
    message: "a session profile names an agentFile, a briefFile, or both: with neither it counts as 0 bytes",
  });

export type SessionProfile = z.infer<typeof SessionProfileSchema>;

function uniqueProfileNames(profiles: { name: string }[], ctx: z.RefinementCtx): void {
  const seen = new Set<string>();
  for (const [i, p] of profiles.entries()) {
    if (seen.has(p.name)) {
      ctx.addIssue({ code: "custom", path: [i, "name"], message: `session profile "${p.name}" is named twice` });
    }
    seen.add(p.name);
  }
}

/**
 * The resolved shape (ADR-002 D3), derived from the authored schema rather
 * than hand-declared. The interface this replaces claimed `test.command` was
 * required while `TestSchema` did not declare it at all — two hand-written
 * types for one file, disagreeing, which is how a reader could be written
 * against a key the validator deleted.
 *
 * `.passthrough()` is load-bearing: consumers carry keys rungate has never
 * heard of (DDB's `remoteHosts`), and a loader that silently drops them is the
 * same defect as a validator that strips `container`.
 */
export const ResolvedConfigSchema = ProjectHarnessSchema.partial()
  .extend({
    // `null` is what a greenfield scaffold writes for a base URL it could not
    // detect. It is an authored absence, not a broken config.
    schemaVersion: z.number().optional(),
    dev: DevSchema.partial().extend({ apiBase: LooseUrl, uiBase: LooseUrl }).optional(),
    test: TestSchema.extend({ apiBase: LooseUrl }).optional(),
    prod: ProdSchema.extend({ apiBase: LooseUrl, uiBase: LooseUrl }).optional(),
    container: ContainerSchema.optional(),
    pages: z.record(z.string(), z.unknown()).optional(),
    // #2598 / SC-2797: the consumer's own instruction-surface budget. Strict
    // on the value, so a budget that is not a positive whole number of bytes
    // is a config nothing can read, never a silent default.
    // #5288: the session kinds the budget counts beyond the root's rules.
    instructionSurface: z
      .object({
        budgetBytes: z.number().int().positive().optional(),
        sessionProfiles: z.array(SessionProfileSchema).superRefine(uniqueProfileNames).optional(),
        // #5331: what a consumer chooses so `scaffold --fix` keeps its launch
        // budget. Strict on the value: a word that is not `short` or `full`
        // is a config nothing can read, never read as `full`.
        agentsMdSections: z.enum(["short", "full"]).optional(),
        alignmentProcessPaths: z.array(z.string().min(1)).optional(),
      })
      .passthrough()
      .optional(),
    // Merged from side files by the directory loader, so always present in the
    // resolved shape — callers index them without a null check.
    roles: z.record(z.string(), z.unknown()).default({}),
    hooks: z.array(z.unknown()).default([]),
    compliance: z
      .custom<ComplianceConfig>((value) => typeof value === "object" && value !== null)
      .optional(),
    // Normalised, not authored — see normaliseConfig.
    apiUrl: z.string().optional(),
    uiUrl: z.string().optional(),
  })
  .passthrough()
  // #4314: a container command the consumer's own `forbiddenCommands` forbids
  // would reach an agent prompt (workflows/prove.js). Refuse the config.
  .superRefine((config, ctx) => {
    for (const hit of forbiddenContainerCommands(config)) {
      ctx.addIssue({
        code: "custom",
        path: ["container", hit.key],
        message: `\`${hit.command}\` runs \`${hit.forbidden}\`, which forbiddenCommands forbids an agent to run`,
      });
    }
  });

export type ResolvedConfig = z.infer<typeof ResolvedConfigSchema>;

/**
 * #2598 / SC-2797: the instruction-surface budget the consumer's rungate
 * config sets, or null when there is no config or it sets none. Null is not a
 * budget: the caller substitutes `SURFACE_BUDGET_BYTES` and reports that it
 * did. A value that is not a positive whole number throws, with the rest of a
 * malformed config.
 */
export function configuredSurfaceBudget(projectRoot: string): number | null {
  const resolved = resolveConfig(projectRoot);
  if (resolved.status === "absent") return null;
  return resolved.config.instructionSurface?.budgetBytes ?? null;
}

/**
 * #5331: `"short"` when the consumer's config chooses short generated AGENTS.md
 * sections (`instructionSurface.agentsMdSections`), `"full"` otherwise, which
 * includes no config at all: nothing changes for a consumer that chose nothing.
 */
export function configuredAgentsMdSections(projectRoot: string): "short" | "full" {
  const resolved = resolveConfig(projectRoot);
  if (resolved.status === "absent") return "full";
  return resolved.config.instructionSurface?.agentsMdSections ?? "full";
}

/**
 * #5331: the `paths:` the consumer's config puts on `alignment-process.md`
 * (`instructionSurface.alignmentProcessPaths`), or `[]` for none: an empty list
 * is today's unscoped rule, which every agent reads at launch.
 */
export function configuredAlignmentProcessPaths(projectRoot: string): readonly string[] {
  const resolved = resolveConfig(projectRoot);
  if (resolved.status === "absent") return [];
  return resolved.config.instructionSurface?.alignmentProcessPaths ?? [];
}

/**
 * #5288: the session kinds the consumer's config names under
 * `instructionSurface.sessionProfiles`, or `[]` when it names none. `[]` means
 * today's reading (the root's rules alone), not a measured empty fleet. A
 * malformed list throws, with the rest of a malformed config.
 */
export function configuredSessionProfiles(projectRoot: string): SessionProfile[] {
  const resolved = resolveConfig(projectRoot);
  if (resolved.status === "absent") return [];
  return resolved.config.instructionSurface?.sessionProfiles ?? [];
}

/**
 * #3761: the ignored paths a consumer says a run or an install rebuilds
 * (`worktrees.rebuiltIgnored`, an array of path prefixes), which the worktree
 * census does not count as someone's unsaved work. `[]` is the default, and it
 * is a statement: nothing beyond the built-in rules passes. Only a relative,
 * non-empty string with no `..` segment is kept; anything else names nothing,
 * so a malformed entry errs toward keeping the tree. A malformed config throws,
 * with the rest of one.
 */
export function configuredRebuiltIgnored(projectRoot: string): string[] {
  const resolved = resolveConfig(projectRoot);
  if (resolved.status === "absent") return [];
  const raw = (resolved.config as { worktrees?: { rebuiltIgnored?: unknown } }).worktrees?.rebuiltIgnored;
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (p): p is string =>
      typeof p === "string" && p.trim() !== "" && !p.startsWith("/") && !p.split("/").includes(".."),
  );
}

/** ship.js:1705's fallback, kept identical so normalisation changes no run. */
export const DEFAULT_TEST_TIMEOUT = 120000;

/**
 * The config's path relative to a project root, in the directory layout.
 *
 * Exported because a reader sometimes has to NAME the file without reading
 * it — `scripts/contract-parity.ts` compares what each position in a tree
 * DECLARES, so it labels and plants the config by path. Writing that literal
 * anywhere else is a CONFIG-1 violation and rightly so, and the fix for a
 * label is the same as the fix for a read: get it from here, so there is one
 * module that knows where the config lives.
 */
export const RUNGATE_CONFIG_RELATIVE_PATH = join(".claude", "rungate", "config.json");

/**
 * Every path a project's rungate config can occupy, in POSIX form, newest
 * layout first (#505).
 *
 * Slash-separated and not `join`ed, because the one consumer outside this
 * module compares them against `.gitignore` patterns and `git check-ignore`
 * output, both of which are POSIX whatever the platform. A `path.join` here
 * would produce backslashes on Windows and silently stop matching.
 *
 * It exists because a question about the config's LOCATION is the same
 * question `resolveConfig` answers, and ADR-002 D1 centralises that for a
 * reason — a second list is a second answer to drift from, and this one is
 * consulted by a step that EDITS the project's ignore rules. A stale entry
 * there does not produce a wrong reading; it produces a config file the
 * project cannot commit.
 */
export const RUNGATE_CONFIG_IGNORE_PATHS = [
  ".claude/rungate/config.json",
  ".claude/rungate.json",
] as const;

/** The directory both of the above sit in. */
export const RUNGATE_CONFIG_PARENT_DIR = ".claude";

/** The directory layout's own directory, POSIX form, for the same consumer. */
export const RUNGATE_CONFIG_DIR = ".claude/rungate";

/**
 * The resolution (ADR-002 D2(a)). `absent` is TRUTHY and carries no `.test`,
 * so the four sites that wrote `config?.test?.command || fallback` cannot
 * silently absorb it — `null`, `0`, `{}` and `""` all could.
 *
 * Malformed JSON and orphaned fragments THROW, per ADR-001 D2. Unchanged.
 */
export type ConfigResolution =
  | {
      status: "resolved";
      config: ResolvedConfig;
      source: "directory" | "monolith";
      /** The directory or file the config was read from (#415). */
      path: string;
    }
  | { status: "absent" };

/**
 * The files the directory layout is made of.
 *
 * Exported because the scaffold's `.gitignore` negation has to name each one
 * (#505): the negation re-includes `.claude/rungate/` and then re-excludes
 * its contents, so a config file this list does not carry is a config file
 * the project cannot commit — and losing `roles.json` to a branch switch is
 * the same defect as losing `config.json`. One list, in the module that
 * knows where the config lives, or the two drift and the symptom is a file
 * that silently stops being version-controlled.
 */
export const DIRECTORY_CONFIG_FILES = ["config.json", "roles.json", "hooks.json", "compliance.json"];

/**
 * ADR-002 D3. `dev.*` is the authored canonical shape; `test.command` keeps
 * being read and is NOT deprecated here — it is rungate's own live config, and
 * moving the dogfood and the consumer path in one change would leave neither
 * as a control for the other.
 */
function normaliseConfig(raw: unknown): ResolvedConfig {
  const parsed = ResolvedConfigSchema.parse(raw);

  // The trailing `?? undefined` collapses an authored `null` — a base URL the
  // scaffold could not detect — into the same absence an omitted key gives.
  // Two spellings of "not set" reaching readers is how this class of bug
  // started.
  return {
    ...parsed,
    apiUrl: parsed.apiUrl ?? parsed.dev?.apiBase ?? undefined,
    uiUrl: parsed.uiUrl ?? parsed.dev?.uiBase ?? undefined,
    test: {
      ...parsed.test,
      // dev.* wins. No `|| "bun test"` fallback: an absent command must stay
      // absent so a reader can report it unmeasured rather than run the wrong
      // suite and report 0 failures.
      command: parsed.dev?.testCmd ?? parsed.test?.command,
      timeout: parsed.test?.timeout ?? DEFAULT_TEST_TIMEOUT,
    },
  };
}

/**
 * How the layout rules reach the config files: the working tree, or one
 * commit (#1964). The rules themselves — directory form wins, the monolith is
 * the fallback, fragments with no config.json refuse — live once, in
 * {@link resolveWith}, so the working-tree read and the committed read cannot
 * disagree about which layout a project is on. Two copies of those rules
 * would be two deciders, and a consumer on the layout one of them dropped
 * would silently get no config from it.
 */
interface ConfigFileAccess {
  exists(rel: string): boolean;
  read(rel: string): string;
  /** What a resolution's `path` reports, and what an error names. */
  locate(rel: string): string;
}

const DIR_REL = ".claude/rungate";
const MONOLITH_REL = ".claude/rungate.json";

/**
 * A rungate config that is there and cannot be read (#2875): a file at mode
 * 000, a dangling link, a directory the read cannot search, a directory or
 * FIFO at a config file's name. It is never `absent`. Like malformed JSON
 * (ADR-001 D2) it throws, naming the path and the code, so no caller can take
 * it for an unconfigured project. A caller that reports instead of failing
 * catches this class by name; malformed JSON is a different error and still
 * propagates.
 */
export class ConfigUnreadable extends Error {
  constructor(
    readonly path: string,
    readonly code: string,
  ) {
    super(`rungate config ${path} is there and cannot be read (${code})`);
    this.name = "ConfigUnreadable";
  }
}

/**
 * The working tree, read through {@link Presence.decide} (#2875, #2896). `exists` is
 * false only when nothing is at the name; something there that cannot be
 * followed or searched throws {@link ConfigUnreadable}. `read` opens only a
 * regular file, so a FIFO at a config file's name cannot hang the read, and a
 * read that fails is named the same way. JSON is parsed by the caller, so a
 * malformed file still throws its own error.
 */
function treeAccess(projectRoot: string): ConfigFileAccess {
  return {
    exists: rel => {
      const abs = join(projectRoot, rel);
      let why = "";
      return Presence.decide(abs, "either", (_, w) => (why = w)).on({
        present: () => true,
        absent: () => false,
        unread: () => {
          throw new ConfigUnreadable(abs, why);
        },
      });
    },
    read: rel => {
      const abs = join(projectRoot, rel);
      // Absent with nothing named is nothing at the name; anything else the
      // decider named (a directory, a FIFO, an unreadable path) says why.
      let why = "ENOENT";
      const refuse = () => {
        throw new ConfigUnreadable(abs, why);
      };
      Presence.decide(abs, "file", (_, w) => (why = w)).on({ present: () => undefined, absent: refuse, unread: refuse });
      try {
        return readFileSync(abs, "utf-8");
      } catch (e) {
        throw new ConfigUnreadable(abs, codeOf(e));
      }
    },
    locate: rel => join(projectRoot, rel),
  };
}

/**
 * Which layout a tree is on, read from what exists and nothing parsed. The
 * one decision both {@link resolveWith} and {@link configLocation} read, so
 * the location an error names is the location the read used (#2520).
 */
type ConfigLayout =
  | { kind: "directory" | "monolith"; rel: string }
  | { kind: "orphans"; rel: string; orphans: string[] }
  | { kind: "absent" };

function layoutOf(files: ConfigFileAccess): ConfigLayout {
  // config.json is the sole marker for the directory form. Treating any
  // fragment as the marker let a stray roles.json shadow a complete monolith
  // and silently drop issueRepo/ci/test — ADR-001 Step E keeps the monolith
  // in place during migration, so that state is on the normal upgrade path.
  if (files.exists(`${DIR_REL}/config.json`)) return { kind: "directory", rel: DIR_REL };
  if (files.exists(MONOLITH_REL)) return { kind: "monolith", rel: MONOLITH_REL };
  const orphans = DIRECTORY_CONFIG_FILES.filter(file => files.exists(`${DIR_REL}/${file}`));
  if (orphans.length > 0) return { kind: "orphans", rel: DIR_REL, orphans };
  return { kind: "absent" };
}

function resolveWith(files: ConfigFileAccess): ConfigResolution {
  const layout = layoutOf(files);
  if (layout.kind === "directory") {
    return { status: "resolved", config: loadFromDirectory(files), source: "directory", path: files.locate(layout.rel) };
  }
  if (layout.kind === "monolith") {
    return { status: "resolved", config: loadFromMonolith(files), source: "monolith", path: files.locate(layout.rel) };
  }
  // Fragments with no config.json and no monolith is a broken directory
  // config, not an unconfigured project. Fail loudly rather than reporting
  // absent, which the caller would read as "no rungate here".
  if (layout.kind === "orphans") {
    throw new Error(
      `Incomplete rungate config at ${files.locate(layout.rel)}: found ${layout.orphans.join(", ")} but no config.json`
    );
  }
  return { status: "absent" };
}

/**
 * Where this tree's rungate config lives, or null when it has none — for an
 * error that has to name the file it could not read (#2520). Parses nothing,
 * so it answers for a config that does not parse.
 */
export function configLocation(projectRoot: string): string | null {
  const files = treeAccess(projectRoot);
  let layout: ConfigLayout;
  try {
    layout = layoutOf(files);
  } catch (e) {
    // The path that could not be read is the one to cite (#2875).
    if (e instanceof ConfigUnreadable) return e.path;
    throw e;
  }
  return layout.kind === "absent" ? null : files.locate(layout.rel);
}

/**
 * The single resolution point. Directory form wins over the monolith.
 */
export function resolveConfig(projectRoot: string): ConfigResolution {
  return resolveWith(treeAccess(projectRoot));
}

/**
 * One commit's files, as {@link readCommittedConfig} needs them (#1964).
 * Injected so a test can hand it a fixture; {@link gitCommittedFiles} is the
 * live one.
 */
export interface CommittedFiles {
  /** The revision read, named in every message. */
  ref: string;
  /** Whether the revision resolves at all — false for no git, no remote, a ref never fetched. */
  readable: boolean;
  /** A path's content at the revision, relative to the tree's root, or `null` when it is not there. */
  show: (rel: string) => string | null;
  /** Why the revision could not be read, when the reader knows better than "does not resolve". */
  unreadableWhy?: string;
}

/** Bounds each `git` call, so a wedged repository cannot hang the filing hook. */
export const COMMITTED_READ_TIMEOUT_MS = 10_000;

/** The remote's `main` as a commit this checkout holds, or why it could not be read. */
export type RemoteMain = { readonly sha: string } | { readonly unread: string };

/**
 * The one trust anchor for "committed" — #2095.
 *
 * Both readers of committed state, the filing cap's config here and the plan
 * exemption's `gitSource` in `lib/filing-plan.ts`, used to read the local
 * `refs/remotes/origin/main`. That ref is local state: an agent can commit
 * `ship.mode: "direct"` and run `git update-ref refs/remotes/origin/main
 * HEAD`, with no push, no network and no review, and the gate read the
 * forgery as committed. `lib/verified-push.ts` already says the same of a
 * remote-tracking ref: it cannot say whether a commit ever left the machine.
 *
 * So the anchor is what the REMOTE says its `main` is (`git ls-remote`), read
 * at that object — which a local forgery cannot produce. The object must be
 * in this checkout, or nothing can be read from it.
 *
 * **Every failure is `unread`, and the callers take the strict reading**: no
 * remote, an unreachable one, a remote with no `main`, or an object never
 * fetched. Never the local ref as a fallback, which would reopen the hole.
 *
 * **Residual risk, stated:** `git remote set-url origin <a repository the
 * agent controls>`, or an `insteadOf` rewrite, moves the anchor itself. Run
 * identity reads the CONFIGURED URL (`readWorktreeRemote`), so a rewrite
 * cannot also change which allowance is spent, but the content read here
 * follows wherever the remote points.
 */
export function remoteMainCommit(root: string): RemoteMain {
  const listed = spawnSync("git", ["-C", root, "ls-remote", "origin", "refs/heads/main"], {
    encoding: "utf-8",
    timeout: COMMITTED_READ_TIMEOUT_MS,
    // A hook has no one to answer a credential prompt; fail instead of waiting.
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
  if (listed.error !== undefined || listed.status !== 0) {
    return { unread: "the remote's main could not be read (`git ls-remote origin refs/heads/main` failed)" };
  }
  const sha = /^([0-9a-f]{40,64})\trefs\/heads\/main$/m.exec(String(listed.stdout ?? ""))?.[1];
  if (sha === undefined) return { unread: "the remote names no refs/heads/main" };
  const held = spawnSync("git", ["-C", root, "cat-file", "-e", `${sha}^{commit}`], {
    timeout: COMMITTED_READ_TIMEOUT_MS,
  });
  if (held.error !== undefined || held.status !== 0) {
    return { unread: `the remote's main is ${sha.slice(0, 12)}, which this checkout does not have — fetch it` };
  }
  return { sha };
}

/**
 * `git`, reading the commit the remote's `main` names ({@link remoteMainCommit})
 * and never the working tree or the local `origin/main` ref — the same anchor
 * `gitSource` in `lib/filing-plan.ts` gives the plan route. A caller that
 * reads both passes ONE `anchor` to each, so they cannot straddle a merge
 * (review of #2140). Paths in `<sha>:path` are taken from the tree's root, so
 * a `root` below the top level reads the same files.
 */
export function gitCommittedFiles(root: string, anchor: RemoteMain = remoteMainCommit(root)): CommittedFiles {
  if ("unread" in anchor) {
    return { ref: "origin/main", readable: false, show: () => null, unreadableWhy: anchor.unread };
  }
  return committedFilesAt(root, anchor.sha, `origin/main@${anchor.sha.slice(0, 12)}`);
}

/** Every config file a layout can be made of, read at one commit. */
function committedFilesAt(root: string, sha: string, ref: string): CommittedFiles {
  // ONE `git cat-file --batch` resolves the revision and reads every file a
  // layout can be made of. The filing gate runs as a PreToolUse hook on every
  // `gh issue create`, and a spawn per file cost five processes a filing.
  // A name the commit does not have comes back `<name> missing`; a revision
  // that does not resolve makes its `^{commit}` line missing too.
  const paths = [...DIRECTORY_CONFIG_FILES.map(file => `${DIR_REL}/${file}`), MONOLITH_REL];
  // Named by the SHA, never by `ref`: `ref` is the label for messages, and
  // resolving a ref name here would read local state again.
  const names = [`${sha}^{commit}`, ...paths.map(p => `${sha}:${p}`)];
  const r = spawnSync("git", ["-C", root, "cat-file", "--batch"], {
    input: names.join("\n") + "\n",
    timeout: COMMITTED_READ_TIMEOUT_MS,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (r.error !== undefined || r.status !== 0 || !Buffer.isBuffer(r.stdout)) {
    return { ref, readable: false, show: () => null };
  }
  const out = r.stdout;
  const results: (string | null)[] = [];
  let at = 0;
  for (let i = 0; i < names.length; i++) {
    const eol = out.indexOf(0x0a, at);
    if (eol === -1) return { ref, readable: false, show: () => null };
    const header = out.subarray(at, eol).toString("utf-8");
    at = eol + 1;
    // `<name> missing` / `<name> ambiguous` carry no body. Anything else is
    // `<oid> <type> <size>`, then exactly `size` bytes, then a newline.
    if (header.endsWith(" missing") || header.endsWith(" ambiguous")) {
      results.push(null);
      continue;
    }
    const size = Number(header.split(" ")[2]);
    if (!Number.isInteger(size) || size < 0) return { ref, readable: false, show: () => null };
    results.push(out.subarray(at, at + size).toString("utf-8"));
    at += size + 1;
  }
  const readable = results[0] !== null;
  const content = new Map(paths.map((p, i) => [p, results[i + 1] ?? null]));
  return { ref, readable, show: rel => (readable ? (content.get(rel) ?? null) : null) };
}

/**
 * The config as COMMITTED, never as the working tree has it (#1964, SC-2753).
 *
 * Three states, and `unreadable` is not `absent`. A revision that does not
 * resolve, a malformed file and orphaned fragments are all `unreadable`,
 * carrying why — a caller that folded them into `absent` would hand an
 * unscaffolded tree's defaults to a project whose config simply could not be
 * read, which is *Silent Default Substitution*. The error is caught here only
 * to be NAMED, never dropped (`.claude/rules/config-access.md`).
 */
export type CommittedConfigReading =
  | { status: "resolved"; config: ResolvedConfig; source: "directory" | "monolith"; ref: string }
  | { status: "absent"; ref: string }
  /**
   * `kind` says WHICH failure: `ref` — the revision itself does not resolve,
   * so nothing was read; `content` — the commit carries a config that will
   * not resolve (malformed JSON, a failed schema, orphaned fragments). They
   * need different repairs, so a caller's message must be able to tell them
   * apart.
   */
  | { status: "unreadable"; kind: "ref" | "content"; ref: string; why: string };

export function readCommittedConfig(files: CommittedFiles): CommittedConfigReading {
  if (!files.readable) {
    return {
      status: "unreadable",
      kind: "ref",
      ref: files.ref,
      why: files.unreadableWhy ?? `${files.ref} does not resolve here — no git, no remote, or never fetched`,
    };
  }
  const cache = new Map<string, string | null>();
  const get = (rel: string): string | null => {
    if (!cache.has(rel)) cache.set(rel, files.show(rel));
    return cache.get(rel) ?? null;
  };
  const access: ConfigFileAccess = {
    exists: rel => get(rel) !== null,
    read: rel => {
      const content = get(rel);
      if (content === null) throw new Error(`${files.ref}:${rel} is not in the commit`);
      return content;
    },
    locate: rel => `${files.ref}:${rel}`,
  };
  try {
    const r = resolveWith(access);
    return r.status === "resolved"
      ? { status: "resolved", config: r.config, source: r.source, ref: files.ref }
      : { status: "absent", ref: files.ref };
  } catch (e) {
    return { status: "unreadable", kind: "content", ref: files.ref, why: (e as Error).message };
  }
}

/** Thrown by {@link committedConfig} for an unreadable reading, so a thunk-taking reader can name it. */
export class CommittedConfigUnreadable extends Error {
  constructor(
    readonly kind: "ref" | "content",
    readonly ref: string,
    readonly why: string,
  ) {
    super(`the committed config at ${ref} could not be read: ${why}`);
    this.name = "CommittedConfigUnreadable";
  }
}

/**
 * The config a committed reading resolved, `null` for a commit that carries
 * none, and a THROW for one that could not be read — the same three-way
 * contract as {@link tryLoadRungateConfig}, so the readers that take a
 * loading thunk (`filingsPerRunFor`, `queueLabelFor`) treat it exactly as
 * they treat a malformed working-tree config: strict.
 */
export function committedConfig(reading: CommittedConfigReading): ResolvedConfig | null {
  if (reading.status === "unreadable") throw new CommittedConfigUnreadable(reading.kind, reading.ref, reading.why);
  return reading.status === "resolved" ? reading.config : null;
}

export function loadRungateConfig(projectRoot: string): ResolvedConfig {
  const dirPath = join(projectRoot, ".claude", "rungate");
  const monolithPath = join(projectRoot, ".claude", "rungate.json");

  const resolution = resolveConfig(projectRoot);
  if (resolution.status === "resolved") return resolution.config;

  throw new Error(`No rungate config found at ${dirPath} or ${monolithPath}`);
}

/**
 * Non-throwing variant of loadRungateConfig.
 *
 * Returns null ONLY when no config is present. A config that exists but
 * cannot be parsed still throws — per ADR-001 D2, a malformed config is
 * never a missing config. Conflating the two is what let #70 stay silent:
 * the caller could not tell "not configured" from "configured wrong".
 */
export function tryLoadRungateConfig(projectRoot: string): ResolvedConfig | null {
  const resolution = resolveConfig(projectRoot);
  return resolution.status === "resolved" ? resolution.config : null;
}

function loadFromDirectory(files: ConfigFileAccess): ResolvedConfig {
  const json = (file: string) => JSON.parse(files.read(`${DIR_REL}/${file}`));
  const config = json("config.json");
  // Spread below, and spreading a number, null, an array or a string yields
  // `{}`, which the schema accepts — so a corrupt config.json read as an
  // empty one. The monolith passes the value to the schema whole, which
  // refuses it; this makes the directory layout refuse it too (review round 3,
  // PR #2553).
  if (config === null || typeof config !== "object" || Array.isArray(config)) {
    const kind = config === null ? "null" : Array.isArray(config) ? "an array" : `a ${typeof config}`;
    throw new Error(`${files.locate(`${DIR_REL}/config.json`)} is valid JSON but not an object (it is ${kind})`);
  }
  const roles = files.exists(`${DIR_REL}/roles.json`) ? json("roles.json") : {};
  const hooks = files.exists(`${DIR_REL}/hooks.json`) ? json("hooks.json") : [];
  const compliance = files.exists(`${DIR_REL}/compliance.json`) ? json("compliance.json") : undefined;

  return normaliseConfig({ ...config, roles, hooks, compliance });
}

function loadFromMonolith(files: ConfigFileAccess): ResolvedConfig {
  return normaliseConfig(JSON.parse(files.read(MONOLITH_REL)));
}

function readJson(path: string): any {
  return JSON.parse(readFileSync(path, "utf-8"));
}

/**
 * Register a role in whichever layout the project is actually on (#415).
 *
 * The counterpart to `loadRoleConfig`, and deliberately in the same module:
 * the writer has to make the same choice between the two layouts that the
 * reader makes, and a second place making it is how `create-brief` came to
 * write a monolith a migrated consumer does not have.
 *
 * Throws on an unscaffolded project. There is no third branch that invents a
 * layout — a tool that creates `.claude/rungate.json` beside an existing
 * `.claude/rungate/` gives the project two role sets and lets whichever the
 * reader prefers decide what the project is, which is #70 one layer up.
 *
 * Returns the file written, so a caller can say where the role went rather
 * than naming a path it guessed.
 */
export function writeRoleConfig(
  projectRoot: string,
  roleName: string,
  role: unknown,
): string {
  const resolution = resolveConfig(projectRoot);
  if (resolution.status === "absent") {
    throw new Error(
      `No rungate config found under ${join(projectRoot, ".claude")} — ` +
        `scaffold the project before registering a role`,
    );
  }

  const target =
    resolution.source === "directory"
      ? join(resolution.path, "roles.json")
      : resolution.path;

  const existing = existsSync(target) ? readJson(target) : {};
  const roles = resolution.source === "directory" ? existing : (existing.roles ??= {});

  if (roles[roleName]) {
    throw new Error(`Role '${roleName}' already exists in ${target}`);
  }
  roles[roleName] = role;

  writeFileSync(target, JSON.stringify(existing, null, 2) + "\n");
  return target;
}

/**
 * Write a board's id and field ids under `board` (ADR-023, SC-2789), into
 * whichever layout the project's config is in.
 *
 * Every other key under `board`, and every other field id, stays as it was.
 * Writing the same ids again leaves the file byte-identical and reports
 * `changed: false`, so a second `board-init` changes nothing. A project
 * with no config, or a `board` that is not a block, is refused: board-init
 * writes into a scaffolded project and never invents one.
 */
export function writeBoardConfig(
  projectRoot: string,
  board: { id: string; fields: Record<string, string>; keys?: Record<string, unknown> },
): { path: string; changed: boolean } {
  const resolution = resolveConfig(projectRoot);
  if (resolution.status === "absent") {
    throw new Error(`No rungate config found under ${join(projectRoot, ".claude")} — scaffold the project before board-init writes its board`);
  }
  const configPath = resolution.source === "directory" ? join(resolution.path, "config.json") : resolution.path;
  const before = readFileSync(configPath, "utf-8");
  const existing = JSON.parse(before) as Record<string, unknown>;
  const current = existing.board ?? {};
  if (typeof current !== "object" || current === null || Array.isArray(current)) {
    throw new Error(`${configPath}: board is not a block, so board-init will not write into it`);
  }
  const block = current as Record<string, unknown>;
  const fields = block.fields ?? {};
  if (typeof fields !== "object" || fields === null || Array.isArray(fields)) {
    throw new Error(`${configPath}: board.fields is not a block, so board-init will not write into it`);
  }
  // `keys` (SC-2845): the other `board` keys setup decided, already limited to the ones that change.
  existing.board = { ...block, ...(board.keys ?? {}), id: board.id, fields: { ...(fields as Record<string, unknown>), ...board.fields } };
  const after = JSON.stringify(existing, null, 2) + "\n";
  if (JSON.stringify(JSON.parse(before)) === JSON.stringify(existing)) return { path: configPath, changed: false };
  writeFileSync(configPath, after);
  return { path: configPath, changed: true };
}

/** Whether a scaffold wrote, or stepped aside because something was there. */
export type ScaffoldWriteResult =
  | { status: "created"; path: string }
  | { status: "exists"; path: string };

/**
 * Create a project's config in the DIRECTORY layout (#415).
 *
 * `scripts/scaffold-rungate-config.ts` built these four paths itself, which
 * put two modules in the business of knowing the layout — and left the
 * scaffolder banked in the config-access ratchet at a number no migration
 * could ever lower, because there was no read to migrate.
 *
 * **The "already there" decision lives here and only here.** The script used
 * to make it as well, which made this one unreachable: a mutation that
 * deleted it left the caller's copy still refusing, so the guard measured as
 * load-bearing while nothing depended on it. Two deciders that agree are
 * behaviourally one.
 *
 * Returns rather than throwing, so the caller reports the outcome without
 * having to sniff an exception message for a prefix.
 */
export function writeScaffoldedConfig(
  projectRoot: string,
  parts: { config: unknown; roles: unknown; hooks: unknown; compliance: unknown },
): ScaffoldWriteResult {
  const resolution = resolveConfig(projectRoot);
  if (resolution.status === "resolved") {
    return { status: "exists", path: resolution.path };
  }

  const dirPath = join(projectRoot, ".claude", "rungate");
  mkdirSync(dirPath, { recursive: true });
  const files: Array<[string, unknown]> = [
    ["config.json", parts.config],
    ["roles.json", parts.roles],
    ["hooks.json", parts.hooks],
    ["compliance.json", parts.compliance],
  ];
  for (const [name, body] of files) {
    writeFileSync(join(dirPath, name), JSON.stringify(body, null, 2) + "\n");
  }
  return { status: "created", path: dirPath };
}

/**
 * The project's compliance rules, or null when it has none. Read through
 * {@link treeAccess}, as every other config file is (#2875 review round 1):
 * `existsSync` read a dangling `compliance.json` as no compliance config,
 * while `resolveConfig` on the same tree named it unreadable.
 */
export function loadComplianceConfig(projectRoot: string): ComplianceConfig | null {
  const files = treeAccess(projectRoot);
  const rel = `${DIR_REL}/compliance.json`;
  return files.exists(rel) ? JSON.parse(files.read(rel)) : null;
}

export function buildDirToCompMap(compliance: ComplianceConfig): Record<string, string> {
  const map: Record<string, string> = {};
  for (const [compId, rule] of Object.entries(compliance.rules)) {
    for (const dir of rule.directives) {
      map[dir] = compId;
    }
  }
  return map;
}

export function buildReinforcementMap(compliance: ComplianceConfig): Record<string, string> {
  const map: Record<string, string> = {};
  for (const [compId, rule] of Object.entries(compliance.rules)) {
    map[compId] = rule.reinforcement;
  }
  return map;
}

export function buildTierPromotionMap(
  compliance: ComplianceConfig
): Record<string, { tier: 2 | 3; promotion: string }> {
  const map: Record<string, { tier: 2 | 3; promotion: string }> = {};
  for (const [compId, rule] of Object.entries(compliance.rules)) {
    const maxTier = Math.max(...Object.keys(rule.tiers).map(Number));
    if (maxTier >= 2) {
      const tierAction = rule.tiers[String(maxTier)];
      map[compId] = {
        tier: maxTier as 2 | 3,
        promotion: tierAction.hook
          ? `Deploy ${tierAction.hook} hook (${tierAction.action})`
          : tierAction.action,
      };
    }
  }
  return map;
}
