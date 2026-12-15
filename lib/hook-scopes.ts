/**
 * Every settings scope, read before anything is concluded about one hook
 * (#713, #910).
 *
 * A LEAF module whose only relative dependency is `hook-trees`, so there is
 * one thing to mutate and one extractor deciding what a command is.
 *
 * ## The defect this exists to make unavailable
 *
 * Twice in three weeks, a census counted the hooks in ONE settings scope,
 * found zero, and reported that as absence.
 *
 * - #713 read `~/.claude/settings.json` and reported `AgentBriefGuard` "dead
 *   in both trees — wired nowhere". It is registered in the repo's PROJECT
 *   settings as `bun ${CLAUDE_PROJECT_DIR}/hooks/AgentBriefGuard.hook.ts`.
 * - #910 read this repository's own registries and reported
 *   `TestSuiteRelease.hook.ts` and `ProjectStateSync.hook.ts` "in NO registry"
 *   and never able to fire. Both are registered in `~/.claude/settings.json`
 *   and have been throughout — measured 2026-10-21, parsed rather than
 *   grepped.
 *
 * Same error, opposite scope. `lib/hook-trees.ts` records the first one in its
 * own header and says *"Read EVERY settings scope before concluding anything
 * about one hook"*, and a census that read one shipped anyway. A sentence in a
 * docblock is not a rule (`.claude/rules/config-access.md`).
 *
 * ## Why this is a refusal and not a wider reader
 *
 * The repair that suggests itself is to read more scopes. That is
 * `.claude/rules/checks-must-be-able-to-fail.md`'s fifth shape waiting to
 * happen: it fixes the two instances and leaves the next narrow reading free
 * to report confident absence again, because nothing says a reading has to be
 * complete before a verdict comes out of it.
 *
 * So `hookRegistration` THROWS unless it is handed a reading for every scope
 * in `REGISTRATION_SCOPES`, and an unreadable scope must carry a reason. A
 * caller that opened one file gets a refusal, not an answer.
 *
 * ## The asymmetry, which is the correctness argument
 *
 * A POSITIVE is conclusive from a single scope: a command naming the hook is
 * a registration, whatever the other four say. A NEGATIVE is conclusive from
 * no number of scopes short of all of them. So:
 *
 * | reading | verdict |
 * |---|---|
 * | named by at least one scope | `registered` |
 * | named by none, every scope read | `unregistered` |
 * | named by none, some scope unreadable | `unmeasured` |
 *
 * `unmeasured` is the state CI is in — `~/.claude/settings.json` is machine
 * state and no runner has one — and it is reported rather than skipped,
 * because `0`, `{}`, `null`, `SKIP` and a skipped test are indistinguishable
 * from success and a reading is not.
 */

import { join } from "path";

import { commandNamesHook, settingsCommands } from "./hook-trees";

/**
 * Every position that can register a hook, in one declaring position.
 *
 * `repo-registry` is `.claude/rungate/hooks.json` through
 * `lib/config-loader.ts`, not a settings document, so it has no path here —
 * see `settingsScopePaths`, and the case asserting the two cover this list
 * between them.
 *
 * Adding a scope is one edit, and it makes every existing reading incomplete
 * until its callers supply the new one. That is the intended cost: a scope
 * nobody reads must not be a scope a verdict silently ignores.
 */
export const REGISTRATION_SCOPES = [
  "repo-registry",
  "project-settings",
  "project-local-settings",
  "user-settings",
  "user-local-settings",
] as const;

export type RegistrationScope = (typeof REGISTRATION_SCOPES)[number];

export interface ScopeReading {
  scope: RegistrationScope;
  /** Commands read from this scope. `null` means the scope could not be read. */
  commands: string[] | null;
  /** Why it could not be read. REQUIRED when `commands` is null. */
  unreadable?: string;
}

/** A reading that cannot support a verdict. Never a verdict of its own. */
export class IncompleteScopeReadingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "IncompleteScopeReadingError";
  }
}

export type RegistrationVerdict = "registered" | "unregistered" | "unmeasured";

export interface HookRegistration {
  hook: string;
  verdict: RegistrationVerdict;
  /** The scopes whose commands name this hook. */
  registeredIn: RegistrationScope[];
  /** The scopes this run could not read. */
  unreadable: RegistrationScope[];
  detail: string;
}

/**
 * Who owns a scope, which decides what an ABSENT file means there.
 *
 * This distinction is the whole of #199 and #479 and it is easy to lose. For
 * a scope the repo owns, a file that is not there is a complete reading: it
 * registers nothing, and that is a fact CI can assert. For a scope on the
 * machine, a file that is not there is **no reading at all** — every runner
 * lacks `~/.claude/settings.json`, and treating that as "registers nothing"
 * is how a check comes to report hooks unregistered that are registered.
 *
 * Collapsing the two was measured, not reasoned about: with every absent file
 * read as unreadable, this repo has no `.claude/settings.local.json`, so
 * every verdict on every machine carried an unreadable scope and `AC-4` could
 * never conclude `unregistered` — a check that cannot fail
 * (`.claude/rules/checks-must-be-able-to-fail.md`). Found by battery row M6
 * coming back 4 against a predicted 1.
 */
export type ScopeOwnership = "repo" | "machine";

/**
 * Where each settings scope lives, given a repo root and a home directory.
 *
 * Takes both rather than reading `process.env` or `homedir()`, for the reason
 * `reconcile` takes documents: a function that reads ambient state can only be
 * tested against ambient state.
 */
export function settingsScopePaths(
  repoRoot: string,
  home: string,
): { scope: RegistrationScope; path: string; ownership: ScopeOwnership }[] {
  return [
    {
      scope: "project-settings",
      path: join(repoRoot, ".claude", "settings.json"),
      ownership: "repo",
    },
    {
      scope: "project-local-settings",
      path: join(repoRoot, ".claude", "settings.local.json"),
      ownership: "repo",
    },
    { scope: "user-settings", path: join(home, ".claude", "settings.json"), ownership: "machine" },
    {
      scope: "user-local-settings",
      path: join(home, ".claude", "settings.local.json"),
      ownership: "machine",
    },
  ];
}

/**
 * Assemble a complete reading from a filesystem.
 *
 * ONE binding for "which scopes exist and how are they read", so a caller
 * cannot have its own idea of the scope list — three files in this tree did,
 * and two of them were wrong in opposite directions.
 *
 * `readFile` is injected and returns `null` for a file that is not there, so
 * this module keeps no `fs` import and a case can drive an absent scope
 * without touching the machine. A file that EXISTS and cannot be read or
 * parsed must throw out of `readFile` or out of `settingsCommands` — a
 * corrupt settings file is not a settings file with no hooks in it
 * (`.claude/rules/config-access.md`).
 *
 * `repoRegistryCommands` comes from the caller because the registry is
 * resolved by `lib/config-loader.ts`, which supports two layouts and is not a
 * settings document.
 *
 * What an absent file means depends on who owns the scope — see
 * `ScopeOwnership`. The result is validated before it is returned: a reader
 * that assembled an incomplete reading must fail where it read, not where
 * somebody later drew a conclusion from it.
 */
export function readRegistrationScopes(
  repoRoot: string,
  home: string,
  readFile: (path: string) => string | null,
  repoRegistryCommands: string[],
): ScopeReading[] {
  const readings: ScopeReading[] = settingsScopePaths(repoRoot, home).map(
    ({ scope, path, ownership }) => {
      const doc = readFile(path);
      if (doc !== null) return { scope, commands: settingsCommands([doc]) };
      if (ownership === "repo") {
        // A committed scope that is not in the tree registers nothing, and
        // that is a reading rather than the absence of one.
        return { scope, commands: [] };
      }
      return {
        scope,
        commands: null,
        unreadable: `${path} is not on this machine, and it is machine state the repo does not own`,
      };
    },
  );
  readings.push({ scope: "repo-registry", commands: repoRegistryCommands });
  assertEveryScopeRead(readings);
  return readings;
}

/**
 * Refuse a reading that cannot support a verdict.
 *
 * Exported so a caller can establish completeness once before a loop, and so
 * there is exactly one binding deciding what "complete" means. Every entry
 * point below goes through it; none re-derives the question.
 */
export function assertEveryScopeRead(readings: ScopeReading[]): void {
  const seen = readings.map(r => r.scope);
  const missing = REGISTRATION_SCOPES.filter(s => !seen.includes(s));
  if (missing.length > 0) {
    throw new IncompleteScopeReadingError(
      `a registration verdict needs a reading for every scope and ${missing.join(", ")} ` +
        `${missing.length === 1 ? "was" : "were"} not supplied. Reading one scope and taking zero ` +
        `hits as absence is #713 and #910; supply the scope with commands, or with ` +
        `commands: null and a reason saying why it could not be read.`,
    );
  }
  const duplicated = [...new Set(seen.filter((s, i) => seen.indexOf(s) !== i))];
  if (duplicated.length > 0) {
    throw new IncompleteScopeReadingError(
      `${duplicated.join(", ")} was supplied more than once, so the reading covers fewer scopes ` +
        `than it has entries. Completeness is over the SET of scopes, never the count.`,
    );
  }
  for (const r of readings) {
    const reason = (r.unreadable ?? "").trim();
    if (r.commands === null && reason === "") {
      throw new IncompleteScopeReadingError(
        `${r.scope} reports no commands and does not say why. An unreadable scope and a scope ` +
          `nobody opened produce the same empty reading, and which of those happened is the ` +
          `whole question.`,
      );
    }
    if (r.commands !== null && reason !== "") {
      throw new IncompleteScopeReadingError(
        `${r.scope} carries both commands and a reason it could not be read, so no caller can ` +
          `tell which of the two is the reading.`,
      );
    }
  }
}

/**
 * One hook's registration, over a complete reading of every scope.
 *
 * Reports nothing about which TREE a registration points into — that is
 * `wrongTreeViolations`' question in `lib/hook-trees.ts`, and answering it
 * here as well would be two deciders for one question
 * (`.claude/rules/checks-must-be-able-to-fail.md`, the fourth shape).
 */
export function hookRegistration(hook: string, readings: ScopeReading[]): HookRegistration {
  assertEveryScopeRead(readings);

  const needle = `${hook}.hook.ts`;
  // `commandNamesHook`, never `c.includes(needle)`: a substring match reports
  // `other-TestSuiteRelease.hook.ts` and `TestSuiteRelease.hook.ts.bak` as
  // registrations of `TestSuiteRelease`, so a hook that is NOT registered
  // reads as registered. That is #910's defect mirrored, and it would make
  // the `registered` verdict — the one branch that is conclusive from a
  // single scope — the easiest of the three to forge.
  const registeredIn = readings
    .filter(r => (r.commands ?? []).some(c => commandNamesHook(c, hook)))
    .map(r => r.scope);
  const unreadable = readings.filter(r => r.commands === null).map(r => r.scope);

  // A positive is conclusive from one scope; a negative is conclusive from
  // none short of all of them. The order of these two branches IS the
  // asymmetry — swapping them would make a hook that is demonstrably
  // registered report `unmeasured` because some unrelated scope was absent.
  if (registeredIn.length > 0) {
    return {
      hook,
      verdict: "registered",
      registeredIn,
      unreadable,
      detail: `registered in ${registeredIn.join(", ")}`,
    };
  }

  if (unreadable.length > 0) {
    const reasons = readings
      .filter(r => r.commands === null)
      .map(r => `${r.scope}: ${r.unreadable}`)
      .join("; ");
    return {
      hook,
      verdict: "unmeasured",
      registeredIn: [],
      unreadable,
      detail:
        `no scope this run could read names ${needle}, and ${unreadable.join(", ")} could not be ` +
        `read (${reasons}). This is not "not registered" — it is a reading nobody was able to ` +
        `take, which is exactly what #910 reported as absence.`,
    };
  }

  return {
    hook,
    verdict: "unregistered",
    registeredIn: [],
    unreadable: [],
    detail: `all ${REGISTRATION_SCOPES.length} scopes were read and none names ${needle}`,
  };
}

/**
 * Hook files that nothing the repo owns has placed — the CI-enforceable half.
 *
 * `hookRegistration` answers "is it registered", and on a runner that answer
 * is `unmeasured` for every machine-scoped hook, so a guard built on it is
 * fail-open there. Measured on the first draft of #910 with one input — a
 * hook file registered in no scope at all — run twice, differing only in
 * `HOME`: red where every scope is readable, **green in the CI
 * configuration**. Absence must never read as clean.
 *
 * So this asks a question a runner CAN answer. Not "is it registered", which
 * is machine state, but **"does anything the repo owns say where this hook
 * lives?"** Two ways to say so, and a hook may take either:
 *
 *   1. a repo-owned scope NAMES it — `.claude/settings.json`, its `.local`
 *      sibling, or `.claude/rungate/hooks.json`, whose entry carries both the
 *      command and the `scope` the repo claims for it; or
 *   2. its own header declares why it is registered nowhere.
 *
 * A hook taking neither is one about which the repository has no opinion at
 * all, and that is the state `ProjectStateSync` and `TestSuiteRelease` were
 * in when a census declared them unregistered.
 *
 * **There is deliberately no third way through a registry `scope: "user"`
 * declaration.** A draft had one, and it was a second decider: an entry
 * declaring the scope also carries the command that names the hook, so
 * clause 1 catches every input the extra clause did. Measured — removing it
 * was 1 red, and the one red was its own fixture, with nothing in the live
 * tree able to tell the two versions apart (battery row N7).
 *
 * **Every reading handed here must be readable.** A repo-owned scope is
 * committed, so an unreadable one is a broken checkout rather than an
 * absence, and returning an empty list for it would reinstate the fail-open
 * this function exists to close.
 */
export function unplacedHooks(input: {
  hooks: string[];
  repoReadings: ScopeReading[];
  declaredUnregistered: string[];
}): string[] {
  const unreadable = input.repoReadings.filter(r => r.commands === null).map(r => r.scope);
  if (unreadable.length > 0) {
    // ONE site, named so a battery row can anchor on it.
    throw new IncompleteScopeReadingError(
      `${unreadable.join(", ")} is repo-owned and read as unreadable. A committed scope that is ` +
        `not in the tree registers nothing, which is a reading; a scope that cannot be read is ` +
        `a broken checkout, and answering from it would make this guard fail open.`,
    );
  }
  if (input.repoReadings.length === 0) {
    throw new IncompleteScopeReadingError(
      "no repo-owned scope was supplied, so every hook would read as unplaced for no reason",
    );
  }
  return input.hooks.filter(hook => {
    if (input.repoReadings.some(r => (r.commands ?? []).some(c => commandNamesHook(c, hook)))) {
      return false;
    }
    return !input.declaredUnregistered.includes(hook);
  });
}

/**
 * A registry description that says its hook is not live (#1986).
 *
 * Prose, and that is the honest limit of this check: the registry carries no
 * structured liveness field, so the claim it can compare is the one a person
 * wrote. `TopLevelCdGuard`'s entry said "this hook is NOT LIVE" for weeks
 * while `~/.claude/settings.json` registered it and it refused commands.
 */
export const NOT_LIVE_CLAIM = /\bnot live\b/i;

/**
 * The reverse claim: a registry description saying its hook is registered in
 * user settings (#2229). Checked against `user-settings` specifically, because
 * that is the file the sentence names; a registration somewhere else does not
 * make the sentence true.
 */
export const LIVE_CLAIM = /\bregistered live in ~\/\.claude\/settings\.json/i;

/**
 * Registry entries whose NOT LIVE claim the machine's registration contradicts,
 * as lines a person reads at session start (#1986).
 *
 * The verdict is `hookRegistration`'s, not a second one. The registry scope is
 * emptied first, because every registry entry carries its own command and a
 * session does not load hooks from the registry: counted, it would make every
 * NOT LIVE claim disagree with itself. With that scope empty, `registered`
 * means a settings file a session loads names the hook — a disagreement;
 * `unmeasured` means a machine scope could not be read — said as UNMEASURED,
 * which is a machine with no user settings file (most CI runners);
 * `unregistered` agrees with the claim, and is silent. Entries claiming the
 * opposite, "registered live", are read by `liveRegistrationLine` (#2229).
 */
export function liveClaimLines(
  entries: readonly { name?: unknown; description?: unknown }[],
  readings: ScopeReading[],
): string[] {
  assertEveryScopeRead(readings);
  const loaded = readings.map(r =>
    r.scope === "repo-registry" ? { scope: r.scope, commands: [] as string[] } : r,
  );
  const lines: string[] = [];
  for (const e of entries) {
    if (typeof e.name !== "string" || typeof e.description !== "string") continue;
    if (!NOT_LIVE_CLAIM.test(e.description)) {
      if (LIVE_CLAIM.test(e.description)) lines.push(...liveRegistrationLine(e.name, loaded));
      continue;
    }
    const r = hookRegistration(e.name, loaded);
    if (r.verdict === "registered") {
      lines.push(
        `Hook registry DISAGREES: ${e.name} is described as not live in .claude/rungate/hooks.json, ` +
          `but ${r.registeredIn.join(", ")} registers it — correct the entry (#1986)`,
      );
    } else if (r.verdict === "unmeasured") {
      lines.push(
        `Hook registry UNMEASURED: ${e.name} is described as not live, and ${r.unreadable.join(", ")} ` +
          `could not be read to check that claim (#1986)`,
      );
    }
  }
  return lines;
}

/**
 * #2229: an entry that claims user settings registers it. Silent when the
 * `user-settings` scope names the hook. UNMEASURED when that scope could not
 * be read, which is a machine with no `~/.claude/settings.json` (most CI
 * runners). Otherwise a disagreement, naming where the hook IS registered, if
 * anywhere.
 *
 * The claim is about the machine the registration was measured on, and the
 * registry is shared. So on a machine whose user settings exist but never
 * registered the hook (another contributor's laptop, a review sandbox), the
 * reading is DISAGREES, and it is true FOR THAT MACHINE: the hook does not run
 * there. The message says "on this machine" so it reads as that, and not as a
 * claim that the entry is wrong everywhere (review of #2232).
 */
function liveRegistrationLine(hook: string, loaded: ScopeReading[]): string[] {
  const user = loaded.find(r => r.scope === "user-settings");
  if (user === undefined || user.commands === null) {
    return [
      `Hook registry UNMEASURED: ${hook} is described as registered live in ~/.claude/settings.json, and ` +
        `user-settings could not be read to check that claim (#2229)`,
    ];
  }
  if (user.commands.some(c => commandNamesHook(c, hook))) return [];
  const elsewhere = loaded.filter(r => (r.commands ?? []).some(c => commandNamesHook(c, hook))).map(r => r.scope);
  // Registered in another scope a session loads (user-local-settings, say):
  // the hook runs, and only the file the entry names is wrong. Saying "does
  // not run here" then would be false (review of #2232, round 2).
  if (elsewhere.length > 0) {
    return [
      `Hook registry DISAGREES: ${hook} is described as registered live in ~/.claude/settings.json, but ` +
        `this machine registers it in ${elsewhere.join(", ")} instead — the entry names the wrong file (#2229)`,
    ];
  }
  return [
    `Hook registry DISAGREES: ${hook} is described as registered live in ~/.claude/settings.json, but ` +
      `this machine's user settings do not register it, so it does not run here — ` +
      `register it on this machine, or correct the entry if it is no longer meant to run (#2229)`,
  ];
}

/**
 * `liveClaimLines` over a fresh reading, as its own reading (#1986).
 *
 * It catches its own failure and says UNMEASURED, so a caller that runs it
 * beside another reading cannot have one throw silence the other — review of
 * #2026 found it first sharing `HookCurrency`'s tree-currency `catch`, where a
 * git failure there would have dropped this comparison and been reported as
 * the other reading's error.
 */
export function liveClaimReport(input: {
  repoRoot: string;
  home: string;
  readFile: (path: string) => string | null;
  registry: readonly unknown[];
  registryCommands: string[];
}): string[] {
  try {
    const scopes = readRegistrationScopes(input.repoRoot, input.home, input.readFile, input.registryCommands);
    return liveClaimLines(input.registry as { name?: unknown; description?: unknown }[], scopes);
  } catch (e) {
    return [
      `Hook registry UNMEASURED: NOT LIVE claims could not be compared — ` +
        `${e instanceof Error ? e.message : String(e)} (#1986)`,
    ];
  }
}

/** The same verdict for a list of hooks, over one reading. */
export function registrationCensus(
  hooks: string[],
  readings: ScopeReading[],
): HookRegistration[] {
  assertEveryScopeRead(readings);
  return hooks.map(h => hookRegistration(h, readings));
}

/**
 * A hook that reserves something, and the hooks that give it back (#4673).
 *
 * `VerifyPhaseLock` reserves a repository's filing allowance when it admits a
 * `gh issue create`. `FilingIntentRelease` (a failed create gives it back) and
 * `FilingIntentSettle` (a create that never ran stops holding it) are the only
 * things that do. A machine that registered the first without the second kept a
 * failed create's slot for 24 h (#4673). Keyed by the hook that must not be
 * installed alone; the value is what must come with it, and on which event.
 */
export const REQUIRED_PARTNERS: Readonly<Record<string, readonly { hook: string; hookFor: string }[]>> = {
  VerifyPhaseLock: [
    { hook: "FilingIntentRelease", hookFor: "PostToolUseFailure" },
    { hook: "FilingIntentSettle", hookFor: "PostToolUse" },
  ],
};

/**
 * Of the registry entries a deployer is about to install, those whose required
 * partners are not installed with them, and which partners are missing. The one
 * decider `deployHooksToConsumers` asks, twice: over the registry, then over
 * what each consumer can run. A partner on another matcher does not pair.
 * It reads no settings file: `registrationCensus` is unchanged.
 */
export function unpairedHooks(
  installing: readonly { name: string; hookFor: string; matcher?: string }[],
): { hook: string; missing: string[] }[] {
  const out: { hook: string; missing: string[] }[] = [];
  for (const h of installing) {
    const needs = REQUIRED_PARTNERS[h.name];
    if (!needs) continue;
    const missing = needs
      .filter(p => !installing.some(i => i.name === p.hook && i.hookFor === p.hookFor && i.matcher === "Bash"))
      .map(p => `${p.hook} (${p.hookFor})`);
    if (missing.length > 0) out.push({ hook: h.name, missing });
  }
  return out;
}
