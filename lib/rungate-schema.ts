import { z } from "zod";

export const DevSchema = z.object({
  /** Optional (#5415): the scaffold leaves it out when it cannot name a start command rather than guess one. */
  start: z.string().optional(),
  apiBase: z.string().url(),
  uiBase: z.string().url(),
  preStart: z.string().optional(),
  testCmd: z.string().optional(),
  /**
   * What an agent runs before it commits, when that is not the full suite
   * (#2707). Set, the generated AGENTS.md tells agents to run the tests their
   * change touches with this command and says CI's `test` job runs the full
   * suite, `testCmd`. CI keeps running `testCmd` either way. Unset or blank,
   * the Rules line says to run the full suite, as it always has.
   */
  agentTestCmd: z.string().optional(),
  /**
   * The project's type check, or `null` when it has nothing to type-check.
   *
   * **Nullable as well as optional (#87)**, for `healthPath`'s reason below.
   * The scaffold used to write `bunx tsc --noEmit` here unconditionally, and
   * `gates/gate-executor.ts` RUNS what it finds; without a tsconfig that
   * command prints its help text and exits 1, so the verify gate reported
   * `Type check FAIL` at every consumer the rest of the scaffold had already
   * decided was not a TypeScript project. Absent and null are different facts
   * — "nobody configured this" versus "the scaffold looked and there is
   * nothing to run" — and the gate skips on either.
   */
  typeCheck: z.string().nullable().optional(),
  note: z.string().optional(),
  /**
   * The path the dev-server liveness probe requests, relative to `apiBase`.
   *
   * #304. `checkDevServerLiveness` used to curl a literal
   * `${apiBase}/api/admin/health` — one consumer's route written into
   * the harness. It worked for exactly one consumer by coincidence, and the
   * first consumer with a different health route would be told its running
   * server was DOWN and to start it. `container.healthPath` was already a
   * declared concept; `dev` had no equivalent, so this is it.
   *
   * No default. A probe that guesses a path reports DOWN for a server that is
   * up, and "could not check" must never become "it is down".
   *
   * **Nullable as well as optional (#346.)** The scaffold detects a health
   * route rather than defaulting one, and writes `null` when it looked and
   * found nothing. Absent and null are different facts — "nobody configured
   * this" versus "we scanned the conventional entry points and there is no
   * health endpoint there" — and collapsing them loses exactly the
   * distinction the liveness record exists to carry. `probeTarget` treats
   * both as UNMEASURED, which is correct for both.
   */
  healthPath: z.string().nullable().optional(),
});

/**
 * `command`/`timeout` were read by gate-executor.ts, ship.js and prove.js and
 * declared by none of them in zod, so validation deleted the two keys the
 * readers depend on. ship.js's own inline JSON schema (`:1651`) has always
 * declared both — this brings zod up to what the harness already assumed.
 */
export const TestSchema = z.object({
  start: z.string().optional(),
  apiBase: z.string().url().optional(),
  command: z.string().optional(),
  timeout: z.number().optional(),
  note: z.string().optional(),
});

/**
 * The test container. Shape taken verbatim from ship.js's setup-agent schema
 * (`:1651`) and read by its container-verify block (`:3754`). Undeclared here
 * until now, so a validated config lost it and the container path rested on a
 * key the validator removed.
 *
 * NOTE: `ProdSchema.rebuild` and `container.rebuildCommand` now coexist. They
 * are different things — `prod.rebuild` is the production rebuild a human
 * runs, `container.rebuildCommand` is interpolated into an AGENT PROMPT at
 * ship.js:3766. Declaring the key does not constrain its value: a consumer
 * must never put a command its own CLAUDE.md forbids (DDB: `make rebuild`)
 * behind this key.
 */
export const ContainerSchema = z.object({
  port: z.number().optional(),
  rebuildCommand: z.string().optional(),
  /** The command prove.js runs to start the prove container (#4298). */
  proveUpCommand: z.string().optional(),
  proveDownCommand: z.string().optional(),
  healthPath: z.string().optional(),
  hosts: z.array(z.string()).optional(),
});

export type ContainerConfig = z.infer<typeof ContainerSchema>;

/** The container keys whose value is handed to an agent as a command to run. */
export const AGENT_RUN_CONTAINER_KEYS = ["rebuildCommand", "proveUpCommand", "proveDownCommand"] as const;

export interface ForbiddenContainerCommand {
  /** The `container.<key>` that holds the command. */
  key: (typeof AGENT_RUN_CONTAINER_KEYS)[number];
  command: string;
  /** The `forbiddenCommands` entry the command runs. */
  forbidden: string;
}

/**
 * Container commands that run something the consumer's own `forbiddenCommands`
 * forbids (#4314). Declaring a key does not constrain its value, and the
 * prove container's start command is interpolated into an agent prompt
 * (`workflows/prove.js`, "Run this EXACT command"): a consumer whose CLAUDE.md
 * forbids `make rebuild` would, with `proveUpCommand: "make rebuild"`, hand it
 * to an agent. The config loader refuses such a config, so the command
 * never reaches a prompt.
 *
 * It matches the command STRING only. A wrapper (`./scripts/prove-up.sh`, or a
 * make target that calls the forbidden one) is not seen: the guard closes the
 * direct path, and a consumer's wrappers stay the consumer's to vet.
 *
 * A command runs an entry when, within one shell segment (split at `&&`, `||`,
 * `;`, `|`, newline), the entry's words appear in order as whole tokens, with
 * anything between them and quotes dropped: `cd x && make rebuild`,
 * `make -C ~/app rebuild` and `make "rebuild"` all run `make rebuild`;
 * `make rebuild-docs` does not. `echo make rebuild` is refused too, on
 * purpose: a guard that misreads quoting fails open, and a false refusal costs
 * one config edit.
 */
export function forbiddenContainerCommands(config: {
  container?: Partial<Record<string, unknown>> | null;
  forbiddenCommands?: readonly string[] | null;
}): ForbiddenContainerCommand[] {
  const forbiddenList = (config.forbiddenCommands ?? []).map((f) => f.trim()).filter(Boolean);
  const found: ForbiddenContainerCommand[] = [];
  for (const key of AGENT_RUN_CONTAINER_KEYS) {
    const command = config.container?.[key];
    if (typeof command !== "string") continue;
    // Line continuations and quote/backslash characters are dropped (the shell
    // joins `ma''ke` into `make`); `&`, `<`, `>` end a word like whitespace.
    const segments = command
      .replace(/\\\n/g, "")
      .split(/[;|&\n]/)
      .map((segment) =>
        segment.replace(/["'`\\]/g, "").split(/[\s()<>]+/).filter(Boolean),
      );
    // A path-prefixed program (`/usr/bin/make`) is the same program.
    const base = (token: string) => token.replace(/^.*\//, "");
    for (const forbidden of forbiddenList) {
      const words = forbidden.split(/\s+/);
      const runs = segments.some((tokens) => {
        let at = 0;
        for (const word of words) {
          const found = tokens.findIndex(
            (token, i) => i >= at && (token === word || (!word.includes("/") && base(token) === word)),
          );
          if (found === -1) return false;
          at = found + 1;
        }
        return true;
      });
      if (runs) {
        found.push({ key, command, forbidden });
        break;
      }
    }
  }
  return found;
}

export const ProdSchema = z.object({
  rebuild: z.string().optional(),
  apiBase: z.string().url().optional(),
  uiBase: z.string().url().optional(),
  smokeTest: z.string().optional(),
  /** See `DevSchema.healthPath` — the prove gate probes this tier too (#304). */
  healthPath: z.string().nullable().optional(),
  /**
   * The promoted container `container-has-fix` inspects, and which runtime to
   * ask (#341).
   *
   * All three were read by `gates/workflow.test.ts` and declared by none of
   * them. That check loads `rungate.json` with a bare `JSON.parse`, so they
   * reached it — but a key no schema mentions is a key nothing validates, and
   * `ProdSchema` is not `passthrough()`, so any caller that *does* go through
   * zod silently drops them.
   *
   * `containerRuntime` is new. The old code chose by probe —
   * `podman` if present, otherwise `docker` whether docker existed or not —
   * and with neither installed the inspect failed and the check passed. Config
   * first, probe as a fallback, and "neither" is now its own outcome.
   */
  containerName: z.string().optional(),
  imageName: z.string().optional(),
  containerRuntime: z.string().optional(),
});

const McpServerSchema = z.object({
  name: z.string(),
  tools: z.array(z.string()).optional(),
});

const ResearchToolSchema = z.object({
  name: z.string(),
  type: z.enum(["mcp", "cli", "api"]).optional(),
});

const RoleSchema = z.object({
  brief: z.string(),
  isolation: z.string().optional(),
  standardTask: z.string(),
  description: z.string().optional(),
  tools: z.string().optional(),
  model: z.string().optional(),
  tiers: z.record(z.string(), z.array(z.string())).optional(),
});

export type RoleConfig = z.infer<typeof RoleSchema>;

const CeremonyTierOverrideSchema = z.object({
  maxIterations: z.number().optional(),
  checks: z.record(z.string(), z.array(z.string())).optional(),
  skipScopeGate: z.boolean().optional(),
  githubComments: z.number().optional(),
  stopMarkers: z.number().optional(),
  agents: z.record(z.string(), z.union([z.boolean(), z.string()])).optional(),
}).passthrough();

/** See `ship:` below and `lib/ship-mode.ts` for why `mode` is not an enum. */
const ShipSchema = z.object({
  mode: z.string(),
  since: z.string().optional(),
  reason: z.string().optional(),
}).passthrough();

export const ProjectHarnessSchema = z.object({
  project: z.string(),
  repo: z.string(),
  issueRepo: z.string(),
  dev: DevSchema.optional(),
  test: TestSchema.optional(),
  prod: ProdSchema.optional(),
  container: ContainerSchema.optional(),
  pages: z.record(z.string(), z.string()).optional(),
  codeCommittedPaths: z.array(z.string()).optional(),
  /**
   * Commands an agent must never run in this project (#343).
   *
   * `lib/transcript-checker.ts` used to hardcode `make rebuild` — one
   * consumer's rule — so for every other consumer the forbidden-command
   * directive fell through to N/A, which `computeScore` drops from its
   * denominator. The rule went unenforced and the score did not move.
   *
   * No default. A guessed prohibition is worse than none: agent briefs quote
   * it, agents obey it, and nobody finds out it was invented.
   */
  forbiddenCommands: z.array(z.string()).optional(),
  consumers: z.array(z.string()).optional(),
  promptKeywords: z.record(z.string(), z.array(z.string())).optional(),
  /**
   * Both authored shapes, because both have always been consumed (#439).
   *
   * This was `z.record(...)` — object only — while `gates/brief-assembler.ts`
   * read `Array.isArray(docs) ? docs : Object.values(docs)` and
   * `gates/brief-assembler.test.ts` tested the array form explicitly. The
   * contradiction was invisible because the assembler parsed the file itself
   * with `JSON.parse` and never reached the validator. Routing it through
   * the loader is what made the schema and the consumer meet.
   *
   * The ENTRIES are `unknown` on purpose, which is the only place in this
   * schema that is true. `lib/context-docs.ts` is the single decider for what
   * a declared doc becomes, and it reports per entry — "docs/x.md: not a
   * string" names the offender, where a schema throw would refuse the whole
   * brief and name the key. Validating the entries here as well would be a
   * second decider agreeing with the first, and the first would then be
   * unreachable in production: its "not a string" arm could never fire, and
   * no test could tell. See `.claude/rules/checks-must-be-able-to-fail.md`.
   */
  contextDocs: z.union([
    z.record(z.string(), z.unknown()),
    z.array(z.unknown()),
  ]).optional(),
  mcp: z.array(McpServerSchema).optional(),
  research: z.array(ResearchToolSchema).optional(),
  roles: z.record(z.string(), RoleSchema).optional(),
  /**
   * How this project ships (#911). The only mode is `"direct"`; the
   * `"harness"` mode was retired by ADR-051.
   *
   * `mode` is a plain string here, NOT `z.literal("direct")`, and that is
   * deliberate: `lib/scanner.ts`'s config read is wrapped in `catch {}`, so
   * a zod throw on a typo'd or retired mode (`"harness"`) would be swallowed
   * and read as an absent config, which resolves to the implied direct
   * policy. A bad value passing unnoticed is the defect #911 exists to stop,
   * so the refusal lives in `resolveShipPolicy` (`lib/ship-mode.ts`), which
   * is reached on the generator path and names the offending value.
   */
  ship: ShipSchema.optional(),
  stalenessThreshold: z.number().optional(),
  ceremonyOverrides: z.record(z.string(), CeremonyTierOverrideSchema).optional(),
  schemaVersion: z.number().default(1),
});

export type ProjectHarness = z.infer<typeof ProjectHarnessSchema>;

export function parseProjectHarness(raw: unknown): ProjectHarness {
  return ProjectHarnessSchema.parse(raw);
}

export function safeParseProjectHarness(raw: unknown) {
  return ProjectHarnessSchema.safeParse(raw);
}
