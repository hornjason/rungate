/**
 * The one reader, in `test/`, of the machine's settings files (#2792).
 *
 * `~/.claude/settings.json` holds the machine's tokens in `env`, and a hook
 * command can carry one inline. A test that reads the file and fails can
 * print what it read: AC-11 printed the whole file until #2787.
 *
 * **One parse, verdicts out.** Every function here runs the census's own
 * readers (`readRegistrationScopes`, `readEnvScopes`, `wrongTreeViolations`,
 * `registeredTreeCensus`, `registrationCurrency`) on the raw documents, inside
 * this module, and returns their verdicts with every command and every
 * detail built from one replaced. Hook names, scopes, trees, spellings and
 * counts cross the boundary, and so does the path a registration resolves
 * to. A command never does, and neither does an error's message.
 *
 * **Field by field** (#2813). Every result is built from named fields, never
 * by spreading a census object, so a field the census adds later reaches no
 * result until it is named here. `test/user-settings-helper.test.ts` lists
 * each field a result may carry and what it may hold, and refuses any other.
 *
 * An `env` value crosses only as part of a resolved path, when a registration
 * reaches its hook through it. That path is what the tree census and the
 * currency reading are about: the census says which copy a registration runs,
 * and the currency reading runs git in its directory and has to name it, so
 * withholding it would blind both (#2810 review). A token kept as a value,
 * which is how a settings file holds one, never crosses.
 *
 * The boundary, stated (#2819 review, round 3): a token someone writes into
 * a variable's NAME or a directory's NAME crosses with the spelling or the
 * resolved path, because names and paths are what the census reports.
 * `test/user-settings-helper.test.ts` pins that, so the limit is a fact a
 * test states rather than a gap a review finds.
 *
 * A first design (#2798, not merged) gave tests a reduced COPY of each file
 * instead. Each of its four review rounds found a census reader the copy
 * starved, because the copy was a second model of the census. Here there is
 * nothing to keep in step: the census reads what it always read.
 */

import { readFileSync } from "fs";
import { homedir, tmpdir } from "os";
import { join, resolve, sep } from "path";
import {
  hookRegistration,
  registrationCensus,
  readRegistrationScopes,
  settingsScopePaths,
  unplacedHooks,
  type HookRegistration,
  type RegistrationScope,
  type ScopeReading,
} from "../../lib/hook-scopes";
import { readEnvScopes, registeredTreeCensus, type TargetReading, type TargetTreeCensus } from "../../lib/hook-target-tree";
import { registrationCurrency, type GitRunner, type RegistrationCurrency } from "../../lib/hook-tree-currency";
import { commandNamesHook, settingsCommands, wrongTreeViolations, type TreeViolation } from "../../lib/hook-trees";

/** What stands where a command was, in every verdict this module returns. */
export const COMMAND_WITHHELD = "<command withheld: machine settings text>";

/** A settings file read raw, inside this module only. Absent is `null`; any other error is thrown. */
function rawRead(path: string): string | null {
  try {
    return readFileSync(path, "utf-8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
}

/**
 * Runs one reading and lets no error message out of this module (#2810
 * review). The census's own parse of a malformed settings document throws a
 * SyntaxError naming the text where it failed, which can be a token; so can
 * any reader's. What crosses is the error's kind and code, never its message.
 */
function guarded<T>(name: string, read: () => T): T {
  try {
    return read();
  } catch (e) {
    const kind = e instanceof Error ? e.name : typeof e;
    const code = (e as NodeJS.ErrnoException | null)?.code;
    throw new Error(
      `${name}: reading the machine's settings threw ${kind}${typeof code === "string" ? ` (${code})` : ""}; its message is withheld, since it can quote settings text`,
    );
  }
}

function readings(repoRoot: string, home: string, registry: string[]): ScopeReading[] {
  return readRegistrationScopes(repoRoot, home, rawRead, registry);
}

/** Which scopes could be read, and why not, with no command in it. */
export interface ScopeReadability {
  scope: RegistrationScope;
  readable: boolean;
  /** Why a scope could not be read: a path and an ownership, never file text. */
  unreadable?: string;
}

const readability = (r: ScopeReading): ScopeReadability => {
  const out: ScopeReadability = { scope: r.scope, readable: r.commands !== null };
  if (r.unreadable !== undefined) out.unreadable = r.unreadable;
  return out;
};

/** A registration verdict, field by field. It names scopes, never a command. */
const verdict = (r: HookRegistration): HookRegistration => ({
  hook: r.hook,
  verdict: r.verdict,
  registeredIn: [...r.registeredIn],
  unreadable: [...r.unreadable],
  detail: r.detail,
});

/** Each scope, and whether it could be read. */
export function scopeReadability(repoRoot: string, home: string, registry: string[]): ScopeReadability[] {
  return guarded("scopeReadability", () => readings(repoRoot, home, registry).map(readability));
}

/** `hookRegistration` over the raw scopes: a verdict naming scopes, never a command. */
export function hookRegistrationAt(repoRoot: string, home: string, registry: string[], hook: string): HookRegistration {
  return guarded("hookRegistrationAt", () => verdict(hookRegistration(hook, readings(repoRoot, home, registry))));
}

/**
 * How many commands in one scope execute `<hook>.hook.ts`, or null when the
 * scope could not be read. A count, so a test can hold a registration to
 * exactly one without ever holding the commands. Read with
 * `commandNamesHook`, the census's own predicate, so the count and the
 * registration verdict beside it cannot disagree (#2810 review).
 */
export function commandsExecutingAt(
  repoRoot: string,
  home: string,
  registry: string[],
  scope: RegistrationScope,
  hook: string,
): number | null {
  const r = guarded("commandsExecutingAt", () => readings(repoRoot, home, registry)).find(x => x.scope === scope);
  if (r === undefined) throw new Error(`${scope} is not a scope the census reads`);
  return r.commands === null ? null : r.commands.filter(c => commandNamesHook(c, hook)).length;
}

/** `registrationCensus` over the raw scopes: one verdict per hook, naming scopes, never a command. */
export function registrationCensusAt(repoRoot: string, home: string, registry: string[], hooks: string[]): HookRegistration[] {
  return guarded("registrationCensusAt", () => registrationCensus(hooks, readings(repoRoot, home, registry)).map(verdict));
}

/**
 * `unplacedHooks` over the repo-owned scopes only, as hook names. The scopes
 * are the ones `settingsScopePaths` marks `repo`, and the registry.
 */
export function unplacedHooksAt(
  repoRoot: string,
  home: string,
  registry: string[],
  hooks: string[],
  declaredUnregistered: string[],
): { repoScopes: ScopeReadability[]; unplaced: string[] } {
  return guarded("unplacedHooksAt", () => {
    const owned = new Set<RegistrationScope>([
      ...settingsScopePaths(repoRoot, home).filter(s => s.ownership === "repo").map(s => s.scope),
      "repo-registry",
    ]);
    const repoReadings = readings(repoRoot, home, registry).filter(r => owned.has(r.scope));
    return {
      repoScopes: repoReadings.map(readability),
      unplaced: unplacedHooks({ hooks, repoReadings, declaredUnregistered }),
    };
  });
}

/** A tree violation with its command withheld and a detail that names none. */
function safeViolation(v: TreeViolation): TreeViolation {
  const detail =
    v.tree === "unparsed"
      ? "a registration names this hook without executing it, so its tree cannot be read"
      : v.tree === "pai"
        ? "a registration executes this hook from the .pai tree, which holds the superseded copy"
        : "a registration executes this hook through a path naming neither tree's variable, so which copy runs cannot be read";
  return { hook: v.hook, tree: v.tree, command: COMMAND_WITHHELD, detail };
}

/**
 * `wrongTreeViolations` over every settings scope that exists, read raw, with
 * which scopes were read and how many commands they hold.
 */
export function wrongTreeAt(
  repoRoot: string,
  home: string,
  owned: string[],
): { read: RegistrationScope[]; missing: RegistrationScope[]; commands: number; violations: TreeViolation[] } {
  return guarded("wrongTreeAt", () => {
    const read: RegistrationScope[] = [];
    const missing: RegistrationScope[] = [];
    const docs: string[] = [];
    for (const { scope, path } of settingsScopePaths(repoRoot, home)) {
      const doc = rawRead(path);
      if (doc === null) {
        missing.push(scope);
        continue;
      }
      docs.push(doc);
      read.push(scope);
    }
    const commands = settingsCommands(docs);
    return { read, missing, commands: commands.length, violations: wrongTreeViolations(owned, commands).map(safeViolation) };
  });
}

/** A target reading with its command withheld and a detail that names none. */
function safeTarget(r: TargetReading): TargetReading {
  const where = r.resolved === null ? "which did not resolve" : `which resolves to ${r.resolved}`;
  return {
    hook: r.hook,
    scope: r.scope,
    command: COMMAND_WITHHELD,
    spelling: r.spelling,
    target: r.target,
    resolved: r.resolved,
    detail: `through ${r.spelling}, ${where}`,
  };
}

/**
 * `registeredTreeCensus` over the raw scopes, every reading's command
 * withheld. An unmeasured reason the census took from an unresolved
 * reading's detail, which quotes the command, is replaced by that reading's
 * safe detail.
 */
export function treeCensusAt(repoRoot: string, home: string, registry: string[], owned: string[]): TargetTreeCensus {
  const census = guarded("treeCensusAt", () =>
    registeredTreeCensus(owned, readings(repoRoot, home, registry), readEnvScopes(repoRoot, home, rawRead), repoRoot),
  );
  const replaced = new Map(census.unresolved.map(r => [r.detail, safeTarget(r).detail]));
  return {
    reading: census.reading,
    examined: census.examined,
    unmeasuredReasons: census.unmeasuredReasons.map(reason => replaced.get(reason) ?? reason),
    inRepo: census.inRepo.map(safeTarget),
    foreign: census.foreign.map(safeTarget),
    unresolved: census.unresolved.map(safeTarget),
  };
}

/** `registrationCurrency` over {@link treeCensusAt}, so it sees no command either. */
export function registrationCurrencyAt(input: {
  repoRoot: string;
  home: string;
  base: string;
  ownedHooks: string[];
  registryCommands: string[];
  git: GitRunner;
}): RegistrationCurrency {
  const census = treeCensusAt(input.repoRoot, input.home, input.registryCommands, input.ownedHooks);
  const c = guarded("registrationCurrencyAt", () => registrationCurrency(census, input.base, input.git));
  return {
    reading: c.reading,
    unmeasuredReasons: [...c.unmeasuredReasons],
    directories: c.directories.map(d => ({
      dir: d.dir,
      state: d.state,
      behind: d.behind,
      base: d.base,
      baseSha: d.baseSha,
      headSha: d.headSha,
      registrations: d.registrations,
      detail: d.detail,
    })),
    unresolved: c.unresolved,
    examined: c.examined,
  };
}

/**
 * How many string values and keys in a settings document contain `needle`.
 * A count, and nothing else: each earlier AC-11 printed something read from
 * the file (the whole file, then a value, then a key). Read as JSON, so an
 * escaped quote is part of its value; a document that is not JSON counts 1
 * when its text contains `needle` anywhere.
 */
export function countMentions(src: string, needle: string): number {
  let doc: unknown;
  try {
    doc = JSON.parse(src);
  } catch {
    return src.includes(needle) ? 1 : 0;
  }
  let n = 0;
  const walk = (v: unknown): void => {
    if (typeof v === "string") {
      if (v.includes(needle)) n++;
    } else if (Array.isArray(v)) {
      v.forEach(walk);
    } else if (v !== null && typeof v === "object") {
      for (const [k, x] of Object.entries(v)) {
        if (k.includes(needle)) n++;
        walk(x);
      }
    }
  };
  walk(doc);
  return n;
}

/** {@link countMentions} over the file at `path`, or null when it is absent. */
export function settingsMentions(path: string, needle: string): number | null {
  return guarded("settingsMentions", () => {
    const src = rawRead(path);
    return src === null ? null : countMentions(src, needle);
  });
}

// ── This machine ─────────────────────────────────────────────────────────

export const liveScopeReadability = (repoRoot: string, registry: string[]) => scopeReadability(repoRoot, homedir(), registry);
export const liveHookRegistration = (repoRoot: string, registry: string[], hook: string) =>
  hookRegistrationAt(repoRoot, homedir(), registry, hook);
export const liveCommandsExecuting = (repoRoot: string, registry: string[], scope: RegistrationScope, hook: string) =>
  commandsExecutingAt(repoRoot, homedir(), registry, scope, hook);
export const liveRegistrationCensus = (repoRoot: string, registry: string[], hooks: string[]) =>
  registrationCensusAt(repoRoot, homedir(), registry, hooks);
export const liveUnplacedHooks = (repoRoot: string, registry: string[], hooks: string[], declaredUnregistered: string[]) =>
  unplacedHooksAt(repoRoot, homedir(), registry, hooks, declaredUnregistered);
export const liveWrongTree = (repoRoot: string, owned: string[]) => wrongTreeAt(repoRoot, homedir(), owned);
export const liveTreeCensus = (repoRoot: string, registry: string[], owned: string[]) =>
  treeCensusAt(repoRoot, homedir(), registry, owned);
export const liveRegistrationCurrency = (input: Omit<Parameters<typeof registrationCurrencyAt>[0], "home">) =>
  registrationCurrencyAt({
    repoRoot: input.repoRoot,
    home: homedir(),
    base: input.base,
    ownedHooks: input.ownedHooks,
    registryCommands: input.registryCommands,
    git: input.git,
  });
/** Where a home's settings scopes live, built field by field. Paths only; nothing is read. */
export const scopePathsAt = (repoRoot: string, home: string) =>
  settingsScopePaths(repoRoot, home).map(s => ({ scope: s.scope, path: s.path, ownership: s.ownership }));
/** Where this machine's settings scopes live. Paths only; nothing is read. */
export const liveScopePaths = (repoRoot: string) => scopePathsAt(repoRoot, homedir());
/** This machine's user settings file, for naming in a message. */
export const liveUserSettingsPath = () => join(homedir(), ".claude", "settings.json");
/** {@link settingsMentions} over this machine's user settings file. */
export const liveUserSettingsMentions = (needle: string) => settingsMentions(liveUserSettingsPath(), needle);

// ── What a test may ASSERT about this machine (#4163) ─────────────────────

/**
 * The one switch that lets a test assert on what the machine's own user
 * settings hold. Unset, every `asserted*` reader below sees a machine with no
 * user settings, so a laptop and a runner give the same verdict whatever
 * `~/.claude/settings.json` registers; a test that asserted it was red on any
 * machine that registers a hook, whatever the branch. Set to `1`, the reading
 * is the live one and the assertion is real.
 */
export const ASSERT_LIVE_USER_SETTINGS_ENV = "RUNGATE_ASSERT_LIVE_USER_SETTINGS";

/** True only when `env` opts in with exactly `1`: a blank or `0` is not an opt-in. */
export const liveUserSettingsOptedIn = (env: Record<string, string | undefined> = process.env): boolean =>
  env[ASSERT_LIVE_USER_SETTINGS_ENV] === "1";

/**
 * The home a test may assert against: the machine's own on opt-in, otherwise
 * a directory that does not exist (never created), whose settings read as absent.
 */
export function assertedHome(env: Record<string, string | undefined> = process.env, home: string = homedir()): string {
  return liveUserSettingsOptedIn(env) ? home : join(tmpdir(), `no-user-settings-${process.pid}`);
}

/** {@link liveUserSettingsMentions}, but `null` (absent) unless opted in. */
export const assertedUserSettingsMentions = (
  needle: string,
  env: Record<string, string | undefined> = process.env,
  home: string = homedir(),
) => settingsMentions(join(assertedHome(env, home), ".claude", "settings.json"), needle);
/** {@link liveWrongTree}, with the user scopes read only on opt-in. */
export const assertedWrongTree = (
  repoRoot: string,
  owned: string[],
  env: Record<string, string | undefined> = process.env,
  home: string = homedir(),
) => wrongTreeAt(repoRoot, assertedHome(env, home), owned);
/** {@link liveTreeCensus}, with the user scopes read only on opt-in. */
export const assertedTreeCensus = (
  repoRoot: string,
  registry: string[],
  owned: string[],
  env: Record<string, string | undefined> = process.env,
  home: string = homedir(),
) => treeCensusAt(repoRoot, assertedHome(env, home), registry, owned);

/**
 * A path under `home` that is not a settings file, such as `~/.pai/hooks`.
 *
 * Judged on the path itself, not on how it was spelled (#2810 review): the
 * segments are resolved against `home`, so `..`, `.`, doubled and trailing
 * slashes are gone; a path that leaves `home` is refused; and the result is
 * compared with each settings file case-folded, since the volume this runs on
 * may not tell `.Claude` from `.claude`.
 *
 * What a symlink under home means is #2806's to decide, moved there at #2810's
 * round 4. Following one has to resolve where it points, and a dangling link
 * points nowhere until its file is made. Refusing every link breaks a machine
 * whose `~/.pai` is itself a link. This judges the path as it is spelled.
 */
export function homePathAt(home: string, ...segments: string[]): string {
  if (segments.length === 0) throw new Error("homePath names a path under the home directory, never the directory itself");
  const root = resolve(home);
  const p = resolve(root, ...segments);
  if (!p.startsWith(root + sep)) throw new Error("homePath names a path under the home directory, never one outside it");
  const fold = (x: string) => x.toLowerCase();
  const settings = [join(root, ".claude", "settings.json"), join(root, ".claude", "settings.local.json")];
  if (settings.some(f => fold(p) === fold(f))) {
    throw new Error("a settings file under ~/.claude is read through the functions above");
  }
  return p;
}

/** {@link homePathAt} under this machine's home directory. */
export const homePath = (...segments: string[]): string => homePathAt(homedir(), ...segments);
