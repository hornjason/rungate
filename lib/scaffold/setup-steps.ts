/**
 * `rungate scaffold --setup`: every consumer-setup step as one table, and one
 * closing line — ADR-047, SC-2842.
 *
 * {@link SETUP_STEPS} is the only place a setup step is declared (ADR-047
 * decision 7). The report, the closing line and the test that every step of
 * the numbered setup list, steps 1-12, appears are all derived from it: a step added
 * in prose and not in the table is the failure this exists to end.
 *
 * Three things a reader must not confuse:
 *
 * - MET: the step was READ, and it is done.
 * - ACKNOWLEDGED: a person said so and nothing here can read it (the Renovate
 *   App, the stored project token). Never counted as done, and never blocks
 *   the closing line either: SC-2842 says `SETUP: nothing owed` is earned by
 *   every step that CAN be read, and an attested step is printed beside it as
 *   "acknowledged, not read" (agent-principles: never self-attest evidence, so
 *   the attestation is shown as one, never merged into MET).
 * - UNMEASURED: no reading was taken, with why. Never counted as done, and it
 *   keeps `SETUP: nothing owed` from printing. A step whose reading has not
 *   been built yet is this, not MET: the closing line must not say "nothing
 *   owed" about a step nobody read (#2485 removed an all-clear for exactly that).
 */
import { spawnSync } from "child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "fs";
import { homedir } from "os";
import { join } from "path";

import { readPipelineAccount } from "../config-readers";
import { setupLabelsFor } from "../board-init";
import {
  AI_REVIEW_WAIVER_ACTORS_VARIABLE,
  BOARD_INIT_COMMAND,
  LIVE_PROBES,
  PROJECT_TOKEN_SECRET,
  RENOVATE_APP_URL,
  humanSteps,
  readHumanSteps,
  readRepoVariable,
  waiverActorsCommand,
  renovateAppStep,
  planProtection,
  protectionLines,
  requireClosingRefLine,
  secretLine,
  type HumanStepProbes,
  type HumanStepReadings,
  type Reading,
  type Run,
} from "./human-steps";
import {
  aiReviewCredentialState,
  aiReviewProviderReading,
  aiReviewVertexBlock,
  AI_REVIEW_WORKFLOW_FILE,
  parseAiReviewFlags,
  vertexCiConfig,
  type AiReviewSetupReading,
  type AiReviewSetupState,
} from "./ai-review-step";
import { configLocation, tryLoadRungateConfig } from "../config-loader";
import {
  anyRepoSetting,
  applyRepoSettings,
  liveRepoWriter,
  mergeSettingsState,
  parseRepoSettingFlags,
  readRepoSettings,
  repoSettingsReport,
  type RepoSettings,
  type RepoWriter,
} from "./setup-repo-settings";
import { readUpgradeWorkflowPresent, RUNGATE_UPGRADE_TOKEN_SECRET, upgradeTokenState, type UpgradeTokenReading } from "./rungate-upgrade-workflow";
import { tokenReachState, tryToken, TOKEN_ENV, type TokenReach } from "./setup-token-reach";
import { readTrust, trustState, type TrustReading } from "./setup-trust";
import {
  applyBot,
  BOT_BOARD_UNREAD,
  botBoardState,
  botReport,
  botRepoState,
  liveBotWriter,
  parseBotFlag,
  readRepoAccess,
  type BotSetupReading,
  type Access,
  type BotWriter,
} from "./setup-bot";

/** The login a bot reading carries when none is known; the problem beside it says why (#5150). */
const NO_BOT_LOGIN = "(no login)";
const NO_PIPELINE_ACCOUNT = "UNMEASURED: board.pipelineAccount is not set, so no pipeline bot login is known";

export type StepState =
  /** `unread` names what the reading did not cover; the closing line carries it, so "nothing owed" never hides it (SC-2848). */
  | { kind: "MET"; detail: string; unread?: string }
  | { kind: "OWED"; command: string }
  | { kind: "UNMEASURED"; why: string }
  | { kind: "ACKNOWLEDGED"; note: string };

/** Everything a step's reading may look at; each field is read once per run. */
export interface SetupContext {
  root: string;
  human: HumanStepReadings;
  acknowledgements: Reading<Acknowledgements>;
  logins: LoginReadings;
  publishing: Reading<PublishingReading>;
  /** auto-merge, delete-branch-on-merge and update-branch (#3900). */
  repoSettings: Reading<RepoSettings>;
  /** This machine's Claude Code trust of the folder (step 10, SC-2848). */
  trust: Reading<TrustReading>;
  /** The config's `board` block as committed; `undefined` when there is none (step 5, SC-2845). */
  boardBlock: Reading<Record<string, unknown> | undefined>;
  /** The repository's label names (step 6, SC-2845). */
  labels: Reading<string[]>;
  /** The pipeline bot's repository and board access (step 4, SC-2843, #3901). */
  bot: BotSetupReading;
  /** What the token a person supplied reaches (step 9, SC-2847). Absent: no reading was taken. */
  tokenReach?: TokenReach;
  /** The AI-review provider configuration and the secrets it resolves from (steps 7 and 8, SC-2846). Absent: no reading was taken. */
  aiReview?: AiReviewSetupReading;
  /** Whether `rungate-upgrade.yml` is in the tree and the secret list it pushes by (the upgrade-token row, SC-2858). Absent: no reading was taken. */
  upgrade?: UpgradeTokenReading;
  /** The repository variable `RUNGATE_AI_REVIEW_WAIVER_ACTORS`: `null` when unset (the waiver-actors row, #4443). Absent: no reading was taken. */
  waiverActors?: Reading<string | null>;
  /** The repository the variable was read for. */
  waiverSlug?: string | null;
}

export interface SetupStep {
  /** #622's row number; `null` for a row added to the table after it. */
  n: number | null;
  /** Stable name; also the key of an acknowledgement. */
  key: string;
  who: "agent" | "person";
  /** The flag an agent sets, or the option a person answers, as ADR-047 names it. */
  flag: string;
  title: string;
  read: (c: SetupContext) => StepState;
}

// ── Acknowledgements ───────────────────────────────────────────

/** A person's record that a step nothing can read was done. `.claude/setup-acknowledgements.json`, committed. */
export type Acknowledgements = Record<string, { by: string; at: string }>;

export const ACKNOWLEDGEMENTS_FILE = ".claude/setup-acknowledgements.json";
/** The steps a person may attest to. Anything else is refused, so a step that CAN be read is never attested. */
export const ATTESTABLE_STEPS = ["renovate"] as const;

export function readAcknowledgements(root: string): Reading<Acknowledgements> {
  const path = join(root, ".claude", "setup-acknowledgements.json");
  if (!existsSync(path)) return { kind: "READ", value: {} };
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf-8"));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return { kind: "UNMEASURED", why: `${ACKNOWLEDGEMENTS_FILE} is not an object` };
    }
    const out: Acknowledgements = {};
    for (const [k, v] of Object.entries(parsed)) {
      const rec = v as { by?: unknown; at?: unknown };
      if (typeof rec?.by !== "string" || typeof rec?.at !== "string") {
        return { kind: "UNMEASURED", why: `${ACKNOWLEDGEMENTS_FILE}: the record for ${k} has no by and at` };
      }
      out[k] = { by: rec.by, at: rec.at };
    }
    return { kind: "READ", value: out };
  } catch (e) {
    return { kind: "UNMEASURED", why: `${ACKNOWLEDGEMENTS_FILE} could not be read (${(e as Error).message})` };
  }
}

/**
 * Record, once, that `by` attests to `key`. A second call changes nothing: the
 * first person's record stands. Refuses a step that is not attestable and a
 * file it cannot read, so it never overwrites what it could not see.
 */
export function recordAcknowledgement(
  root: string,
  key: string,
  by: string,
  now: () => Date,
): { status: "recorded" | "already-recorded"; path: string } {
  if (!(ATTESTABLE_STEPS as readonly string[]).includes(key)) {
    throw new Error(`${key} is not a step a person attests to (${ATTESTABLE_STEPS.join(", ")}); every other step is read`);
  }
  const existing = readAcknowledgements(root);
  if (existing.kind === "UNMEASURED") throw new Error(existing.why);
  const path = join(root, ".claude", "setup-acknowledgements.json");
  if (existing.value[key]) return { status: "already-recorded", path };
  mkdirSync(join(root, ".claude"), { recursive: true });
  writeFileSync(path, JSON.stringify({ ...existing.value, [key]: { by, at: now().toISOString() } }, null, 2) + "\n");
  return { status: "recorded", path };
}

/**
 * `--setup` and `--acknowledge <step>` out of argv. `acknowledge` is undefined when the flag is
 * absent, null when it has no value; `valueAt` is the value's index, which is not the project path.
 */
export function parseSetupFlags(args: string[]): { setup: boolean; acknowledge: string | null | undefined; valueAt: number } {
  const at = args.indexOf("--acknowledge");
  const eq = args.find(a => a.startsWith("--acknowledge="));
  const value = eq !== undefined ? eq.slice("--acknowledge=".length) : at !== -1 ? args[at + 1] : undefined;
  const present = eq !== undefined || at !== -1;
  return {
    setup: args.includes("--setup"),
    acknowledge: !present ? undefined : value === undefined || value === "" || value.startsWith("--") ? null : value,
    valueAt: eq === undefined && at !== -1 ? at + 1 : -1,
  };
}

/** The flags that write to GitHub or to the config, however the run is dispatched. `--setup` alone is not here: in an audit it is a read. */
export const AUDIT_WRITE_FLAGS: readonly string[] = ["--board", "--hold-labels", "--bot", "--protect", "--merge-settings", "--require-closing-ref", "--acknowledge"];

/**
 * #4066: an audit (no `--fix`) rehearses against a clone, and none of these flags can be
 * rehearsed — each writes to GitHub or the real config. So an audit that is handed one is
 * refused with the reason, rather than quietly applying it. Returns the refusal, or null.
 */
export function auditWriteFlagRefusal(args: string[], fix: boolean): string | null {
  if (fix) return null;
  const named = AUDIT_WRITE_FLAGS.filter(f => args.some(a => a === f || a.startsWith(`${f}=`)));
  if (named.length === 0) return null;
  return `an audit (no --fix) writes nothing outside its clone, and ${named.join(", ")} write${named.length === 1 ? "s" : ""} to GitHub or the config, so nothing was applied. Add --fix to apply, or drop the flag to audit.`;
}

/** Record one acknowledgement under the active gh login. Never throws: the message says what happened. */
export function acknowledgeCommand(projectPath: string, step: string | null, run: Run): { ok: boolean; message: string } {
  try {
    if (step === null) throw new Error(`--acknowledge needs a step: ${ATTESTABLE_STEPS.join(", ")}`);
    if (!(ATTESTABLE_STEPS as readonly string[]).includes(step)) {
      throw new Error(`${step} is not a step a person attests to (${ATTESTABLE_STEPS.join(", ")}); every other step is read`);
    }
    if (!existsSync(projectPath)) throw new Error(`Path does not exist: ${projectPath}`);
    const who = readGhLogins(run);
    // Who attests is the active gh login: with none readable there is no one to name, and a record that names no one is not one.
    if (who.kind === "UNMEASURED" || who.value.active === null) {
      throw new Error(`cannot record who acknowledged ${step}: no active gh login was read${who.kind === "UNMEASURED" ? ` (${who.why})` : ""}`);
    }
    const r = recordAcknowledgement(projectPath, step, who.value.active, () => new Date());
    return { ok: true, message: `${r.status === "recorded" ? "Recorded" : "Already recorded"}: ${step} acknowledged in ${r.path} (acknowledged, not read — commit it).` };
  } catch (err) {
    return { ok: false, message: `ERROR: ${(err as Error).message}` };
  }
}

// ── Logins (step 12) ───────────────────────────────────────────

export interface LoginReadings {
  /** gh accounts logged in on this machine, from `gh auth status`. */
  gh: Reading<{ accounts: string[]; active: string | null }>;
  /** `board.pipelineAccount`, the login the bot signs as; null when none is configured. */
  bot: Reading<string | null>;
  /** `claude auth status`. */
  claude: Reading<{ loggedIn: boolean; provider: string | null }>;
}

/** The accounts `gh auth status` lists, and which is active. No accounts and a non-zero exit is a reading not taken. */
export function readGhLogins(run: Run): LoginReadings["gh"] {
  const r = run("gh", ["auth", "status"]);
  if (r.error) return { kind: "UNMEASURED", why: `gh could not run (${r.error.message})` };
  const accounts: string[] = [];
  let active: string | null = null;
  let last: string | null = null;
  for (const line of r.stdout.split("\n")) {
    const account = line.match(/Logged in to \S+ account (\S+)/)?.[1];
    if (account) {
      last = account;
      if (!accounts.includes(account)) accounts.push(account);
    } else if (/Active account:\s*true/.test(line) && last !== null) {
      active = last;
    }
  }
  if (accounts.length === 0) {
    const how = r.status === null ? "was stopped" : `exited ${r.status}`;
    return { kind: "UNMEASURED", why: `gh auth status ${how} and listed no account` };
  }
  return { kind: "READ", value: { accounts, active } };
}

export function readClaudeLogin(run: Run): LoginReadings["claude"] {
  const r = run("claude", ["auth", "status"]);
  if (r.error) return { kind: "UNMEASURED", why: `claude could not run (${r.error.message})` };
  try {
    const parsed = JSON.parse(r.stdout) as { loggedIn?: unknown; apiProvider?: unknown };
    if (typeof parsed.loggedIn !== "boolean") return { kind: "UNMEASURED", why: "claude auth status printed no loggedIn" };
    return { kind: "READ", value: { loggedIn: parsed.loggedIn, provider: typeof parsed.apiProvider === "string" ? parsed.apiProvider : null } };
  } catch {
    const how = r.status === null ? "was stopped" : `exited ${r.status}`;
    return { kind: "UNMEASURED", why: `claude auth status ${how} and printed no JSON` };
  }
}

/** The bot reading when no `--bot` ran: `board.pipelineAccount`, else a problem naming that key (#5150). */
function botFromConfig(root: string): { login: string; problem?: string } {
  const r = readBotLogin(root);
  if (r.kind === "UNMEASURED") return { login: NO_BOT_LOGIN, problem: r.why };
  return r.value === null ? { login: NO_BOT_LOGIN, problem: NO_PIPELINE_ACCOUNT } : { login: r.value };
}

export function readBotLogin(root: string): LoginReadings["bot"] {
  try {
    return { kind: "READ", value: readPipelineAccount(root) };
  } catch (e) {
    return { kind: "UNMEASURED", why: `the rungate config could not be read (${(e as Error).message})` };
  }
}

/** Step 12: the owner's gh login, the bot's, and the Claude billing login, each from its own CLI. */
export function loginsState(l: LoginReadings): StepState {
  const owed: string[] = [];
  const unread: string[] = [];
  const met: string[] = [];
  if (l.gh.kind === "UNMEASURED") {
    unread.push(`owner and bot gh logins: ${l.gh.why}`);
  } else {
    const { accounts } = l.gh.value;
    if (l.bot.kind === "UNMEASURED") unread.push(`bot login: ${l.bot.why}`);
    else if (l.bot.value === null) unread.push("bot login: board.pipelineAccount is not set, so no login is known to be the bot's");
    else if (!accounts.includes(l.bot.value)) owed.push(`gh auth login   # as ${l.bot.value}, the bot (board.pipelineAccount); gh lists ${accounts.join(", ")}`);
    else met.push(`bot ${l.bot.value}`);
    const bot = l.bot.kind === "READ" ? l.bot.value : null;
    const owners = accounts.filter(a => a !== bot);
    if (owners.length === 0) owed.push("gh auth login   # as the repository owner: the only gh login on this machine is the bot's");
    else met.push(`owner ${owners.join("/")}`);
  }
  if (l.claude.kind === "UNMEASURED") unread.push(`Claude billing login: ${l.claude.why}`);
  else if (!l.claude.value.loggedIn) owed.push("claude auth login   # no Claude login on this machine");
  else met.push(`Claude ${l.claude.value.provider ?? "login"}`);
  if (owed.length > 0) return { kind: "OWED", command: owed.join("; ") };
  if (unread.length > 0) return { kind: "UNMEASURED", why: unread.join("; ") };
  return { kind: "MET", detail: `logins read from each CLI's status on this machine: ${met.join(", ")}` };
}

// ── Publishing (the row added at #3899's request) ──────────────

export interface PublishingReading {
  /** Workflows that run `npm publish`. */
  publishers: { file: string; oidc: boolean }[];
  /** Repository secret names, or why they could not be listed. */
  secrets: Reading<string[]>;
  /** The text of every workflow, to find a secret none of them reads. */
  workflowText: string;
  slug: string | null;
}

/** A secret named like the token a publish step used to need. */
const PUBLISH_SECRET_NAME = /npm.*token|token.*npm/i;

export function publishingState(p: PublishingReading): StepState {
  if (p.publishers.length === 0) return { kind: "MET", detail: "no workflow runs npm publish, so there is no publishing credential to check" };
  const token = p.publishers.filter(w => !w.oidc);
  if (token.length > 0) {
    return { kind: "MET", detail: `publishes with a token (${token.map(w => w.file).join(", ")} reads NODE_AUTH_TOKEN or lacks id-token: write)` };
  }
  if (p.secrets.kind === "UNMEASURED") return { kind: "UNMEASURED", why: `publishes by OIDC, but the repository secrets could not be listed (${p.secrets.why})` };
  // `secrets: inherit` and `toJSON(secrets)` hand every secret on: no name search can say none is read.
  if (/secrets:\s*inherit\b|toJSON\(\s*secrets\s*\)/i.test(p.workflowText)) {
    return { kind: "UNMEASURED", why: "a workflow passes every secret on (secrets: inherit or toJSON(secrets)), so which secret no workflow reads cannot be told" };
  }
  // GitHub matches a secret's name without regard to case, and `secrets['NAME']` reads it as `secrets.NAME` does.
  const reads = (n: string) => new RegExp(`secrets(?:\\.${n}\\b|\\[\\s*['"]${n}['"]\\s*\\])`, "i").test(p.workflowText);
  const unused = p.secrets.value.filter(n => PUBLISH_SECRET_NAME.test(n) && !reads(n));
  if (unused.length === 0) return { kind: "MET", detail: "publishes by OIDC (id-token: write, no NODE_AUTH_TOKEN) and no unused publish secret is stored" };
  const slug = p.slug === null ? "" : ` -R ${p.slug}`;
  return {
    kind: "OWED",
    command: unused.map(n => `unused publish secret ${n}: delete it — gh secret delete ${n}${slug}   # no workflow reads it and publishing is by OIDC`).join("; "),
  };
}

/** Read the workflows under `root` that run `npm publish`, and whether each is OIDC (no NODE_AUTH_TOKEN, `id-token: write`). */
export function readPublishingWorkflows(root: string): Reading<Pick<PublishingReading, "publishers" | "workflowText">> {
  const dir = join(root, ".github", "workflows");
  let files: string[];
  try {
    files = readdirSync(dir).filter(f => /\.ya?ml$/.test(f)).sort();
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === "ENOENT") return { kind: "READ", value: { publishers: [], workflowText: "" } };
    return { kind: "UNMEASURED", why: `.github/workflows could not be listed (${(e as Error).message})` };
  }
  const publishers: { file: string; oidc: boolean }[] = [];
  let workflowText = "";
  for (const f of files) {
    let text: string;
    try {
      text = readFileSync(join(dir, f), "utf-8");
    } catch (e) {
      return { kind: "UNMEASURED", why: `.github/workflows/${f} could not be read (${(e as Error).message})` };
    }
    // A comment that says "no NODE_AUTH_TOKEN is read here" is not a read of it: a whole-line
    // comment goes, and a trailing one goes when no quote comes before its `#`.
    const code = text.split("\n").filter(l => !/^\s*#/.test(l)).map(l => l.replace(/^([^"'#]*?)\s+#.*$/, "$1")).join("\n");
    workflowText += `\n${code}`;
    if (/\bnpm publish\b/.test(code)) {
      publishers.push({ file: f, oidc: /id-token:\s*write/.test(code) && !/NODE_AUTH_TOKEN/.test(code) });
    }
  }
  return { kind: "READ", value: { publishers, workflowText } };
}

// ── The table ──────────────────────────────────────────────────

/** Lines `humanSteps` shares with this table, turned into a state. `whenNone` is the state when no line is owed. */
function fromLines(lines: string[], whenNone: StepState): StepState {
  const owed = lines.filter(l => l.startsWith("OWED: ")).map(l => l.slice("OWED: ".length));
  const unread = lines.filter(l => l.startsWith("UNMEASURED: ")).map(l => l.slice("UNMEASURED: ".length));
  // An OWED line carries the UNMEASURED beside it: a write that is owed AND partly undecided says both (#3936).
  if (owed.length > 0) return { kind: "OWED", command: unread.length > 0 ? `${owed.join("; ")}   # UNMEASURED: ${unread.join("; ")}` : owed.join("; ") };
  if (unread.length > 0) return { kind: "UNMEASURED", why: unread.join("; ") };
  return whenNone;
}

/** The slug the GitHub-side readings were taken for, or why none was. */
function repoOf(h: HumanStepReadings): { slug: string } | { why: string } {
  if (h.slug.kind === "UNMEASURED") return { why: `the origin remote could not be read (${h.slug.why})` };
  if (h.slug.value === null) return { why: "the origin remote names no GitHub repository" };
  return { slug: h.slug.value };
}

const pending = (sc: string, what: string): StepState => ({
  kind: "UNMEASURED",
  why: `${what} is not read yet — setup has no reading for it until ${sc} lands`,
});

export const SETUP_STEPS: readonly SetupStep[] = [
  {
    n: 1, key: "protect", who: "agent", flag: "--protect", title: "branch protection: required checks, conversation resolution",
    read: c => {
      const repo = repoOf(c.human);
      if ("why" in repo) return { kind: "UNMEASURED", why: repo.why };
      const plan = planProtection(c.human);
      if (plan.kind === "MET") return { kind: "MET", detail: plan.detail };
      if (plan.kind === "UNMEASURED") return { kind: "UNMEASURED", why: plan.why };
      return fromLines(protectionLines(plan), { kind: "UNMEASURED", why: "unreachable" }); // OWED, with its UNMEASURED beside it
    },
  },
  {
    n: 2, key: "merge-settings", who: "agent", flag: "--merge-settings", title: "merge settings: auto-merge, delete branch on merge, update branch",
    read: c => {
      const repo = repoOf(c.human);
      if ("why" in repo) return { kind: "UNMEASURED", why: repo.why };
      if (c.repoSettings.kind === "UNMEASURED") return { kind: "UNMEASURED", why: c.repoSettings.why };
      return mergeSettingsState(repo.slug, c.repoSettings.value);
    },
  },
  {
    n: 3, key: "require-closing-ref", who: "agent", flag: "--require-closing-ref", title: "RUNGATE_REQUIRE_CLOSING_REF is true",
    read: c => {
      const repo = repoOf(c.human);
      if ("why" in repo) return { kind: "UNMEASURED", why: repo.why };
      return fromLines([requireClosingRefLine(c.human, repo.slug)].filter((l): l is string => l !== null), { kind: "MET", detail: "the variable is true" });
    },
  },
  {
    n: 4, key: "bot", who: "agent", flag: "--bot <login>", title: "pipeline bot: repository writer and board writer",
    read: c => {
      const repo = repoOf(c.human);
      if ("why" in repo) return { kind: "UNMEASURED", why: repo.why };
      const r = botRepoState(repo.slug, c.bot.login, c.bot.repo);
      const b = botBoardState(c.bot.board, c.bot.login);
      // OWED beats UNMEASURED, and MET needs both halves.
      if (r.kind === "OWED") return r;
      if (r.kind === "UNMEASURED") return r;
      if (b.kind === "UNMEASURED") return b;
      return { kind: "MET", detail: `${r.detail}; ${b.detail}` };
    },
  },
  {
    n: 5, key: "board", who: "agent", flag: "--board new|<id>", title: "project board: created, fields and keys in config, hold labels",
    read: c => {
      const b = c.human.boardId;
      if (b.kind === "UNMEASURED") return { kind: "UNMEASURED", why: `board.id could not be read (${b.why})` };
      if (b.value === null) return { kind: "OWED", command: `${BOARD_INIT_COMMAND}   # board.id is not set` };
      if (c.boardBlock.kind === "UNMEASURED") return { kind: "UNMEASURED", why: `the board block could not be read (${c.boardBlock.why})` };
      const missing = missingBoardKeys(c.boardBlock.value);
      if (missing.length > 0) return { kind: "OWED", command: `${SCAFFOLD_BOARD_COMMAND}   # board.${missing.join(", board.")} not set` };
      return { kind: "MET", detail: `board ${b.value} has holdLabels, engineSpec, milestonePrefix, expediteLabel and queueLabel set` };
    },
  },
  {
    n: 6, key: "labels", who: "agent", flag: "--board", title: "labels work-this-next, helm-hold, needs-criterion",
    read: c => {
      if (c.boardBlock.kind === "UNMEASURED") return { kind: "UNMEASURED", why: `which labels to expect could not be read (${c.boardBlock.why})` };
      if (c.labels.kind === "UNMEASURED") return { kind: "UNMEASURED", why: c.labels.why };
      const have = new Set(c.labels.value.map(n => n.toLowerCase()));
      const absent = setupLabelsFor(c.boardBlock.value ?? {}).map(l => l.name).filter(n => !have.has(n.toLowerCase()));
      if (absent.length > 0) return { kind: "OWED", command: `${SCAFFOLD_BOARD_COMMAND}   # ${absent.join(", ")} not on the repository` };
      return { kind: "MET", detail: "the fixed, hold, expedite and queue labels are on the repository" };
    },
  },
  {
    n: 7, key: "ai-review", who: "person", flag: "--ai-review vertex|oauth|api-key|none", title: "AI review: on or off, and the provider",
    read: c => (c.aiReview ? aiReviewProviderReading(c.aiReview).state : pending("SC-2846", "the AI-review provider")),
  },
  {
    n: 8, key: "ai-review-credential", who: "person", flag: "printed command, then checked", title: "AI-review credential",
    read: c => {
      if (!c.aiReview) return pending("SC-2846", "the AI-review credential");
      const { mode, state } = aiReviewProviderReading(c.aiReview);
      // A provider that could not be read has no credential to read: say that, never "none needed".
      if (state.kind === "UNMEASURED") return state;
      return aiReviewCredentialState(mode, c.aiReview.secrets, c.aiReview.slug);
    },
  },
  {
    n: 9, key: "board-token", who: "person", flag: "printed command, then checked by reach", title: `board token ${PROJECT_TOKEN_SECRET} reaches the repository and writes the board`,
    read: c => {
      const repo = repoOf(c.human);
      if ("why" in repo) return { kind: "UNMEASURED", why: repo.why };
      const line = secretLine(c.human, repo.slug);
      if (line !== null) return fromLines([line], { kind: "UNMEASURED", why: "unreachable" });
      // The stored secret stays unread; the reach is that of the token a person supplied (SC-2847).
      return tokenReachState(c.tokenReach, repo.slug);
    },
  },
  { n: 10, key: "trust", who: "person", flag: "printed command per machine, then checked", title: "Claude Code trust for the repository folder, per machine that runs a lane", read: c => trustState(c.trust, c.root, process.env.CLAUDE_CONFIG_DIR || null) },
  {
    n: 11, key: "renovate", who: "person", flag: "--acknowledge renovate", title: "Renovate App installed",
    read: c => {
      if (c.acknowledgements.kind === "UNMEASURED") return { kind: "UNMEASURED", why: c.acknowledgements.why };
      const a = c.acknowledgements.value.renovate;
      if (a) return { kind: "ACKNOWLEDGED", note: `the Renovate App, recorded by ${a.by} on ${a.at}` };
      return {
        kind: "OWED",
        command: `install ${RENOVATE_APP_URL} (GitHub does not tell a repository's token whether it is installed), then: bunx rungate scaffold . --acknowledge renovate --fix`,
      };
    },
  },
  { n: 12, key: "logins", who: "person", flag: "read from each CLI's status", title: "logins: owner gh, bot gh, Claude billing", read: c => loginsState(c.logins) },
  {
    n: null, key: "publish", who: "person", flag: "read from the workflows and the secret list", title: "publishing credential: OIDC or token, and no unused publish secret",
    read: c => (c.publishing.kind === "UNMEASURED" ? { kind: "UNMEASURED", why: c.publishing.why } : publishingState(c.publishing.value)),
  },
  {
    n: null, key: "upgrade-token", who: "person", flag: "printed command, then checked by name in the secret list", title: `upgrade token ${RUNGATE_UPGRADE_TOKEN_SECRET} is stored when rungate-upgrade.yml is in the tree`,
    read: c => upgradeTokenState(c.upgrade),
  },
  {
    n: null, key: "waiver-actors", who: "person", flag: "printed command, then read from the repository variable", title: `ai-review-override applicants: ${AI_REVIEW_WAIVER_ACTORS_VARIABLE}`,
    read: c => waiverActorsState(c.waiverActors, c.waiverSlug ?? null),
  },
];

/**
 * The waiver-actors row's state (#4443). Never OWED: the repository owner alone
 * is a valid choice, so an unset variable is MET and says who can waive and the
 * command that widens it. A variable that could not be read is UNMEASURED.
 */
export function waiverActorsState(r: Reading<string | null> | undefined, slug: string | null): StepState {
  if (r === undefined) return { kind: "UNMEASURED", why: `${AI_REVIEW_WAIVER_ACTORS_VARIABLE} is not read: no reading was taken` };
  if (r.kind === "UNMEASURED") return { kind: "UNMEASURED", why: `${AI_REVIEW_WAIVER_ACTORS_VARIABLE} could not be read (${r.why})` };
  if (r.value === null || r.value.trim() === "") {
    return { kind: "MET", detail: `only the repository owner can apply ai-review-override; to widen it: ${waiverActorsCommand(slug)}` };
  }
  return { kind: "MET", detail: `${AI_REVIEW_WAIVER_ACTORS_VARIABLE} is ${r.value}` };
}

// ── Reading and reporting ──────────────────────────────────────

export interface SetupProbes {
  human: HumanStepProbes;
  run: Run;
  secretNames: (slug: string) => Promise<Reading<string[]>>;
  /** Claude Code's record of accepted folders on this machine. */
  trust: (root: string) => Reading<TrustReading>;
  /** Try the token a person supplied (SC-2847). Absent: the reach is not tried. */
  tokenReach?: (slug: string, boardId: string | null) => Promise<TokenReach>;
  /** One repository variable by name (the waiver-actors row, #4443). Absent: the row is UNMEASURED. */
  variable?: (slug: string, name: string) => Promise<Reading<string | null>>;
}

const LIVE_RUN: Run = (cmd, args, cwd) => spawnSync(cmd, args, { cwd, encoding: "utf-8", timeout: 15_000 });

export const LIVE_SETUP_PROBES: SetupProbes = {
  human: LIVE_PROBES,
  run: LIVE_RUN,
  secretNames: async slug => readSecretNames(slug, LIVE_RUN),
  trust: root => readTrust(root, homedir(), process.env),
  tokenReach: (slug, boardId) => tryToken(process.env[TOKEN_ENV], slug, boardId),
  variable: readRepoVariable,
};

const SECRET_LIST_LIMIT = 100;

/** `gh secret list` as JSON names. A full page may be a truncated one, so it is not a reading. */
export function readSecretNames(slug: string, run: Run): Reading<string[]> {
  const r = run("gh", ["secret", "list", "-R", slug, "--json", "name", "--limit", String(SECRET_LIST_LIMIT)]);
  if (r.error) return { kind: "UNMEASURED", why: `gh could not run (${r.error.message})` };
  if (r.status !== 0) return { kind: "UNMEASURED", why: `gh secret list ${r.status === null ? "was stopped" : `exited ${r.status}`}` };
  try {
    const names = (JSON.parse(r.stdout) as { name: string }[]).map(s => s.name);
    if (names.length >= SECRET_LIST_LIMIT) return { kind: "UNMEASURED", why: `${names.length} secrets listed, which may be a truncated page` };
    return { kind: "READ", value: names };
  } catch {
    return { kind: "UNMEASURED", why: "gh secret list printed no JSON list of names" };
  }
}

/**
 * Which of `names` the repository holds, asked for one by one (`gh api repos/<slug>/labels/<name>`):
 * a listing grows with every lane's `worker:` label and a full page is no reading, but a lookup
 * costs the same however many other labels the repository has. The value is the names GitHub
 * answered, in the case it answered them (it compares without regard to case, as row 6 does).
 * A 404 is absent only once the repository itself answers: an account that cannot see it gets
 * 404 for every label. Any other refusal, a stopped call or an answer naming another label is UNMEASURED.
 */
export function readLabelNames(slug: string, names: readonly string[], run: Run): Reading<string[]> {
  const present: string[] = [];
  let notFound = false;
  for (const name of names) {
    const path = `repos/${slug}/labels/${encodeURIComponent(name)}`;
    const r = run("gh", ["api", path, "--jq", ".name"]);
    if (r.error) return { kind: "UNMEASURED", why: `gh could not run (${r.error.message})` };
    if (r.status === null) return { kind: "UNMEASURED", why: `gh api ${path} was stopped` };
    if (r.status !== 0) {
      const first = (r.stderr ?? "").split("\n")[0]?.trim() ?? "";
      if (/\bHTTP 404\b/.test(first)) {
        notFound = true;
        continue;
      }
      return { kind: "UNMEASURED", why: `gh api ${path} exited ${r.status}${first ? `: ${first}` : ""}` };
    }
    const answered = r.stdout.trim();
    if (answered.toLowerCase() !== name.toLowerCase()) return { kind: "UNMEASURED", why: `gh api ${path} answered ${JSON.stringify(answered)}, not the label asked for` };
    present.push(answered);
  }
  if (notFound) {
    const repo = run("gh", ["api", `repos/${slug}`, "--jq", ".full_name"]);
    if (repo.error || repo.status !== 0) {
      return { kind: "UNMEASURED", why: `repos/${slug} could not be read, so a label it answered 404 for may still be there` };
    }
  }
  return { kind: "READ", value: present };
}

/** The committed config's `board` block. A corrupt config or a block that is not an object is UNMEASURED, never absent. */
export function readBoardBlock(root: string): Reading<Record<string, unknown> | undefined> {
  let config: unknown;
  try {
    config = tryLoadRungateConfig(root);
  } catch (e) {
    return { kind: "UNMEASURED", why: `the rungate config could not be read (${(e as Error).message})` };
  }
  const board = config !== null && typeof config === "object" ? (config as Record<string, unknown>).board : undefined;
  if (board === undefined || board === null) return { kind: "READ", value: undefined };
  if (typeof board !== "object" || Array.isArray(board)) return { kind: "UNMEASURED", why: "board in the config is not a block" };
  return { kind: "READ", value: board as Record<string, unknown> };
}

/** The board keys step 5 owes beyond `board.id`: those `--board` writes (SC-2845). */
export function missingBoardKeys(board: Record<string, unknown> | undefined): string[] {
  const b = board ?? {};
  const set = (v: unknown) => typeof v === "string" && v.trim() !== "";
  const out: string[] = [];
  if (!Array.isArray(b.holdLabels) || !b.holdLabels.every(set)) out.push("holdLabels");
  for (const k of ["engineSpec", "milestonePrefix", "expediteLabel", "queueLabel"]) if (!set(b[k])) out.push(k);
  return out;
}

const SCAFFOLD_BOARD_COMMAND = "bunx rungate scaffold . --board new --fix";

/**
 * What scaffold prints last: what it cannot do. Read, never written, so it is the
 * last thing a reader sees (#2051, SC-2749). `setup` prints the one table of setup
 * steps (ADR-047, SC-2842); without it the older list of human steps, the Renovate
 * App first (#3115, SC-2823) and only where this run wrote the config (`renovate`).
 * Moved out of scripts/scaffold-project.ts to keep it under SC-363's 200 lines.
 */
export async function printOwedSteps(root: string, setup: boolean, renovate: boolean, bot?: { login: string; board?: BotSetupReading["board"]; problem?: string }): Promise<void> {
  if (setup) {
    console.log("\nSetup:");
    for (const line of setupReport(evaluateSteps(await readSetup(root, LIVE_SETUP_PROBES, {}, bot)))) console.log(`  ${line}`);
    return;
  }
  console.log("\nHuman steps owed on GitHub:");
  const readings = await readHumanSteps(root);
  if (renovate) console.log(`  ${renovateAppStep(readings.slug)}`);
  for (const line of humanSteps(readings)) console.log(`  ${line}`);
}

// ── AI review: the provider and its credential (step 7 and 8, SC-2846) ─────

/** A `ci` that is present and not an object is corrupt, never a section that declares nothing. */
const ciCorrupt = (ci: unknown) => ci !== undefined && (ci === null || typeof ci !== "object" || Array.isArray(ci));

const workflowsIn = (root: string) => join(root, ".github", "workflows");

/** The tree's AI-review configuration, read; a config that cannot be read is `unreadable`, never "no provider". */
export function readAiReviewSetup(root: string, slug: string | null, secrets: AiReviewSetupReading["secrets"]): AiReviewSetupReading {
  const base = {
    ciPresent: existsSync(join(workflowsIn(root), "ci.yml")),
    reviewJobPresent: existsSync(join(workflowsIn(root), AI_REVIEW_WORKFLOW_FILE)),
    secrets,
    slug,
  };
  try {
    const ci = tryLoadRungateConfig(root)?.ci as { vertex?: unknown } | undefined;
    if (ciCorrupt(ci)) throw new Error("ci is not an object");
    const vertex = vertexCiConfig(ci);
    const vertexDeclared = ci !== undefined && ci.vertex !== undefined && ci.vertex !== null;
    return { ...base, unreadable: null, vertex, vertexDeclared };
  } catch (e) {
    return { ...base, unreadable: `the rungate config could not be read (${(e as Error).message})`, vertex: { config: null, reason: "unread" }, vertexDeclared: false };
  }
}

const reviewLine = (what: string, s: AiReviewSetupState): string => {
  switch (s.kind) {
    case "MET": return `${what}: ${s.detail}`;
    case "OWED": return `${what}: OWED: ${s.command}`;
    case "UNMEASURED": return `${what}: UNMEASURED: ${s.why}`;
  }
};

/**
 * `--ai-review vertex|oauth|api-key|none` (ADR-047 decision 5, SC-2846):
 *
 * - `vertex` writes the `ci.vertex` block from `--vertex-project` and
 *   `--vertex-provider` (and optionally `--vertex-region`, `--vertex-model`),
 *   refusing one the generated job would refuse;
 * - `oauth` and `api-key` write nothing: the job reads their secret by name, so
 *   the step is the credential's printed command and its check;
 * - `none` removes `.github/workflows/ai-review.yml`.
 *
 * Writes only under `--fix` (`audit` is false); an audit says what it would do.
 * `unmeasured` counts refusals and unreadable settings, and the caller exits
 * non-zero on any. Nothing happens when `--ai-review` is not passed.
 */
export async function applyAiReviewFlag(
  root: string,
  args: string[],
  opts: { audit: boolean; probes?: SetupProbes },
): Promise<{ lines: string[]; unmeasured: number; after: () => void }> {
  const flags = parseAiReviewFlags(args);
  if (flags.refusal !== null) return { lines: ["", "AI review:", `  REFUSED: ${flags.refusal}`], unmeasured: 1, after: () => {} };
  if (flags.mode === null) return { lines: [], unmeasured: 0, after: () => {} };
  const probes = opts.probes ?? LIVE_SETUP_PROBES;
  const lines: string[] = ["", "AI review:"];
  let unmeasured = 0;
  const say = (l: string) => lines.push(`  ${l}`);
  const would = opts.audit ? " (audit: not written; re-run with --fix)" : "";

  if (flags.mode === "vertex") {
    const made = aiReviewVertexBlock(flags.vertex);
    // `configLocation` names the directory for the directory layout; the file is its config.json.
    const located = configLocation(root);
    const where = located !== null && existsSync(located) && statSync(located).isDirectory() ? join(located, "config.json") : located;
    if ("refusal" in made) {
      say(`REFUSED: ${made.refusal}`);
      unmeasured++;
    } else if (where === null) {
      say("UNMEASURED: this tree has no rungate config to write ci.vertex into; run `rungate scaffold --fix` without --ai-review first, then this command again");
      unmeasured++;
    } else {
      try {
        const config = JSON.parse(readFileSync(where, "utf-8")) as Record<string, unknown>;
        if (ciCorrupt(config.ci)) throw new Error("ci is not an object; fix it by hand, it is not rewritten");
        const ci = (config.ci ?? {}) as Record<string, unknown>;
        // A region or model already in the block stays unless a flag replaces it; key order is not a difference.
        const kept = ci.vertex !== null && typeof ci.vertex === "object" ? ci.vertex as Record<string, unknown> : {};
        const block: Record<string, unknown> = { ...made.block };
        for (const k of ["region", "model"]) if (block[k] === undefined && typeof kept[k] === "string") block[k] = kept[k];
        const canon = (o: unknown) => JSON.stringify(o, Object.keys(o as object).sort());
        const refused = vertexCiConfig({ vertex: block });
        if (refused.config === null) {
          say(`REFUSED: ${refused.reason}`);
          unmeasured++;
        } else if (ci.vertex !== undefined && ci.vertex !== null && canon(ci.vertex) === canon(block)) {
          say("ci.vertex: unchanged");
        } else {
          if (!opts.audit) writeFileSync(where, JSON.stringify({ ...config, ci: { ...ci, vertex: block } }, null, 2) + "\n");
          say(`ci.vertex: ${opts.audit ? "would write" : "written"} ${JSON.stringify(block)}${would}`);
        }
      } catch (e) {
        say(`UNMEASURED: ${where} could not be read or written (${(e as Error).message})`);
        unmeasured++;
      }
    }
  }

  const jobFile = join(workflowsIn(root), AI_REVIEW_WORKFLOW_FILE);
  // The write steps `--fix` runs after this write ai-review.yml back unconditionally, so the caller runs `after` once they are done.
  let after = () => {};
  if (flags.mode === "none") {
    // Registered whether or not the file exists now: the write steps create it on a tree that has none.
    if (!opts.audit) { rmSync(jobFile, { force: true }); after = () => rmSync(jobFile, { force: true }); }
    if (!existsSync(jobFile) && opts.audit) say(`${AI_REVIEW_WORKFLOW_FILE}: already absent`);
    else {
      say(`${AI_REVIEW_WORKFLOW_FILE}: ${opts.audit ? "would remove" : "removed, and again after this run's write steps"}${would}`);
    }
    say("note: a later `scaffold --fix` writes the job back and conformity names its absence; drop `ai-review` from the required checks too");
  }

  if (flags.mode === "oauth" || flags.mode === "api-key") {
    const ci = tryLoadRungateConfig(root)?.ci;
    if (ciCorrupt(ci)) {
      say("UNMEASURED: ci in the rungate config is not an object, so whether ci.vertex wins over the secret cannot be read; fix it by hand");
      unmeasured++;
    } else if (vertexCiConfig(ci).config) say("OWED: ci.vertex is set and wins over the secret; remove it from the rungate config for this provider to be used");
    if (!existsSync(jobFile)) say(`OWED: ${AI_REVIEW_WORKFLOW_FILE} is not in the tree, so no job reads this credential; \`rungate scaffold --fix\` writes it`);
  }

  const human = await readHumanSteps(root, probes.human);
  const slug = human.slug.kind === "READ" ? human.slug.value : null;
  const secrets: AiReviewSetupReading["secrets"] =
    human.slug.kind === "UNMEASURED" ? { kind: "UNMEASURED", why: human.slug.why }
    : slug === null ? { kind: "UNMEASURED", why: "the origin remote names no GitHub repository" }
    : await probes.secretNames(slug);
  const credential = aiReviewCredentialState(flags.mode, secrets, slug);
  say(reviewLine("credential", credential));
  if (credential.kind === "UNMEASURED" && flags.mode !== "vertex") unmeasured++;
  // The job resolves oauth before api-key, so a key set beside an oauth token is never used.
  if (flags.mode === "api-key" && secrets.kind === "READ" && secrets.value.includes("CLAUDE_CODE_OAUTH_TOKEN")) {
    say("OWED: CLAUDE_CODE_OAUTH_TOKEN is also set and the job uses it before the API key; delete that secret for this provider to be used");
  }
  return { lines, unmeasured, after };
}

/**
 * Take every reading the table needs for `root`. Writes nothing to the
 * repository; the one write is step 9's board write that changes nothing,
 * tried only with a token a person supplied, only once the stored secret is
 * known present, and only when `tryToken` is not turned off.
 */
export async function readSetup(
  root: string,
  probes: SetupProbes = LIVE_SETUP_PROBES,
  opts: { tryToken?: boolean } = {},
  bot: { login: string; board?: BotSetupReading["board"]; problem?: string } = botFromConfig(root),
): Promise<SetupContext> {
  const human = await readHumanSteps(root, probes.human);
  const boardBlock = readBoardBlock(root);
  // One `gh secret list` per run, shared by the publishing reading and the AI-review reading.
  let listing: Promise<Reading<string[]>> | undefined;
  const listSecrets = (slug: string) => (listing ??= probes.secretNames(slug));
  const tokenSlug = human.slug.kind === "READ" ? human.slug.value : null;
  const tokenReach =
    (opts.tryToken ?? true) && probes.tokenReach && tokenSlug !== null && human.secretPresent.kind === "READ" && human.secretPresent.value
      ? await probes.tokenReach(tokenSlug, human.boardId.kind === "READ" ? human.boardId.value : null)
      : undefined;
  const wf = readPublishingWorkflows(root);
  let publishing: SetupContext["publishing"];
  if (wf.kind === "UNMEASURED") {
    publishing = wf;
  } else {
    const slug = human.slug.kind === "READ" ? human.slug.value : null;
    const oidcOnly = wf.value.publishers.length > 0 && wf.value.publishers.every(w => w.oidc);
    // The secret list is asked for only when it can matter.
    const secrets: Reading<string[]> = !oidcOnly
      ? { kind: "READ", value: [] }
      : slug === null
        ? { kind: "UNMEASURED", why: "no GitHub repository to list secrets for" }
        : await listSecrets(slug);
    publishing = { kind: "READ", value: { ...wf.value, secrets, slug } };
  }
  const reviewSlug = human.slug.kind === "READ" ? human.slug.value : null;
  // The secret list is asked for only when the workflow that pushes with the token is in the tree.
  const upgradeWorkflow = readUpgradeWorkflowPresent(root);
  const upgradeSecrets: Reading<string[]> =
    upgradeWorkflow.kind === "READ" && upgradeWorkflow.value
      ? reviewSlug === null
        ? { kind: "UNMEASURED", why: "no GitHub repository to list secrets for" }
        : await listSecrets(reviewSlug)
      : { kind: "READ", value: [] };
  const reviewSecrets: AiReviewSetupReading["secrets"] =
    human.slug.kind === "UNMEASURED"
      ? { kind: "UNMEASURED", why: `the origin remote could not be read (${human.slug.why})` }
      : reviewSlug === null
        ? { kind: "UNMEASURED", why: "the origin remote names no GitHub repository" }
        : await listSecrets(reviewSlug);
  return {
    root,
    human,
    aiReview: readAiReviewSetup(root, reviewSlug, reviewSecrets),
    upgrade: { workflow: upgradeWorkflow, secrets: upgradeSecrets, slug: reviewSlug },
    waiverActors:
      reviewSlug === null
        ? { kind: "UNMEASURED", why: "no GitHub repository to read a variable of" }
        : probes.variable === undefined
          ? undefined
          : await probes.variable(reviewSlug, AI_REVIEW_WAIVER_ACTORS_VARIABLE),
    waiverSlug: reviewSlug,
    acknowledgements: readAcknowledgements(root),
    logins: { gh: readGhLogins(probes.run), bot: readBotLogin(root), claude: readClaudeLogin(probes.run) },
    publishing,
    repoSettings: readRepoSettingsFor(human, probes.run),
    trust: probes.trust(root),
    boardBlock,
    labels: human.slug.kind === "UNMEASURED"
      ? { kind: "UNMEASURED", why: `the origin remote could not be read (${human.slug.why})` }
      : human.slug.value === null
        ? { kind: "UNMEASURED", why: "the origin remote names no GitHub repository" }
        : boardBlock.kind === "UNMEASURED"
          ? { kind: "UNMEASURED", why: `which labels to expect could not be read (${boardBlock.why})` }
          : readLabelNames(human.slug.value, setupLabelsFor(boardBlock.value ?? {}).map(l => l.name), probes.run),
    tokenReach,
    bot: {
      login: bot.login,
      repo: bot.problem !== undefined ? { kind: "UNMEASURED", why: bot.problem } : readBotRepoAccess(human, bot.login, probes.run),
      board: bot.problem !== undefined ? { kind: "UNMEASURED", why: bot.problem } : bot.board ?? { kind: "UNMEASURED", why: BOT_BOARD_UNREAD },
    },
  };
}

function readBotRepoAccess(human: HumanStepReadings, login: string, run: Run): Reading<string> {
  if (human.slug.kind === "UNMEASURED") return { kind: "UNMEASURED", why: `the origin remote could not be read (${human.slug.why})` };
  if (human.slug.value === null) return { kind: "UNMEASURED", why: "the origin remote names no GitHub repository" };
  return readRepoAccess(human.slug.value, login, run);
}

/* The CLI no longer calls this: it runs `applySetupAndBoard`, whose order puts the board step before the grant (#5129). Kept for callers that want the flags without a board step. */
/**
 * Both repository-setting flags and `--bot` (on under `--setup`): the printed lines,
 * the count of UNMEASURED outcomes (the caller exits non-zero on any), and the
 * board reading the setup table may show for step 4.
 */
export async function applySetupFlags(
  root: string,
  args: string[],
  audit: boolean,
  writer: RepoWriter = liveRepoWriter(),
  botWriter: BotWriter = liveBotWriter(),
): Promise<{ lines: string[]; unmeasured: number; bot: { login: string; board?: BotSetupReading["board"]; problem?: string } }> {
  const repo = await applyRepoSettingFlags(root, args, writer, audit);
  const bot = await applyBotFlag(root, args, audit, botWriter);
  return { lines: [...repo.lines, ...bot.lines], unmeasured: repo.unmeasured + bot.unmeasured, bot: bot.bot };
}

/**
 * The setup flags and the board, in the order the board needs (#5129): the repository
 * settings, then the board step (which writes `board.id`), then `--bot`, whose board half
 * asks GitHub for a writer on the board `board.id` names. The grant read `board.id` before
 * the board step ran, so on a fresh consumer it stopped UNMEASURED and the board it then
 * made had no lane writer. `boardStep` is the board command (its exit code is returned);
 * `emit` prints the lines that belong before the board's own output.
 */
export async function applySetupAndBoard(
  root: string,
  args: string[],
  audit: boolean,
  deps: {
    boardStep: () => Promise<number>;
    /** Lines printed after the repository settings and before the board step (the AI-review lines). */
    before?: string[];
    /** Where lines go; the console unless a test says otherwise. */
    emit?: (lines: string[]) => void;
    writer?: RepoWriter;
    botWriter?: BotWriter;
    access?: Access;
    human?: HumanStepProbes;
    probes?: SetupProbes;
  },
): Promise<{ unmeasured: number; boardExit: number; bot: { login: string; board?: BotSetupReading["board"]; problem?: string } }> {
  const emit = deps.emit ?? (lines => { for (const l of lines) console.log(l); });
  const repo = await applyRepoSettingFlags(root, args, deps.writer ?? liveRepoWriter(), audit, deps.probes);
  emit([...repo.lines, ...(deps.before ?? [])]);
  const boardExit = await deps.boardStep();
  const bot = await applyBotFlag(root, args, audit, deps.botWriter ?? liveBotWriter(), deps.access, deps.human);
  emit(bot.lines);
  return { unmeasured: repo.unmeasured + bot.unmeasured, boardExit, bot: bot.bot };
}

/** `--bot` alone (on under `--setup`): its lines, its UNMEASURED count and the board reading step 4 shows. */
async function applyBotFlag(
  root: string,
  args: string[],
  audit: boolean,
  botWriter: BotWriter,
  access: Access = (slug, l) => readRepoAccess(slug, l, LIVE_SETUP_PROBES.run),
  humanProbes: HumanStepProbes = LIVE_SETUP_PROBES.human,
): Promise<{ lines: string[]; unmeasured: number; bot: { login: string; board?: BotSetupReading["board"]; problem?: string } }> {
  const flag = parseBotFlag(args, audit);
  // One resolution of the login (every round of review found another place that chose it): the value --bot names,
  // else the account the pipeline signs as (board.pipelineAccount), else nothing: UNMEASURED naming that key (#5150).
  const named = args.includes("--bot") || args.some(a => a.startsWith("--bot="));
  let configured: string | null = null;
  let configProblem: string | undefined;
  try {
    // A corrupt `board.pipelineAccount` is not a missing one (config-access.md): readPipelineAccount reads both as null.
    const rawBoard = (tryLoadRungateConfig(root) as { board?: Record<string, unknown> } | null | undefined)?.board;
    const raw = rawBoard && typeof rawBoard === "object" ? rawBoard.pipelineAccount : undefined;
    if (raw !== undefined && (typeof raw !== "string" || raw.trim() === "")) throw new Error(`board.pipelineAccount is ${JSON.stringify(raw)}, not a non-blank string`);
    configured = readPipelineAccount(root);
  } catch (e) {
    configProblem = `the rungate config could not be read (${(e as Error).message})`;
  }
  const defaulted = flag.fromConfig;
  const resolved = defaulted ? configured : flag.login;
  const login = resolved ?? configured ?? NO_BOT_LOGIN;
  if (flag.problem !== null) {
    const asked = args.find(a => a.startsWith("--bot="))?.slice("--bot=".length) ?? args[args.indexOf("--bot") + 1] ?? "";
    return { lines: ["", `--bot: ${flag.problem}`], unmeasured: 1, bot: { login: asked || "(no login)", problem: `the --bot value was refused, so no login was read (${flag.problem})` } };
  }
  if (defaulted && configProblem !== undefined) return { lines: ["", `--bot: UNMEASURED — ${configProblem}; name one with --bot <login>`], unmeasured: 1, bot: { login, problem: `the default login comes from board.pipelineAccount, and ${configProblem}` } };
  if (defaulted && resolved === null) return { lines: ["", `--bot: UNMEASURED — ${NO_PIPELINE_ACCOUNT}; name one with --bot <login>`], unmeasured: 1, bot: { login, problem: NO_PIPELINE_ACCOUNT } };
  if (resolved === null) return { lines: [], unmeasured: 0, bot: { login, ...(configProblem !== undefined ? { problem: `board.pipelineAccount: ${configProblem}` } : configured === null ? { problem: NO_PIPELINE_ACCOUNT } : {}) } };
  // #4066: an audit never writes, even to a direct caller; the CLI refuses first, this keeps the writer itself from applying.
  if (audit && named) return { lines: ["", `--bot: ${auditWriteFlagRefusal(args, false) ?? "an audit writes nothing"}`], unmeasured: 1, bot: { login, problem: "an audit (no --fix) does not apply --bot" } };
  const note: string[] = [];
  const human = await readHumanSteps(root, humanProbes);
  const { outcomes, board } = await applyBot(resolved, human, access, botWriter);
  return {
    lines: [...note, "", ...botReport(outcomes)],
    unmeasured: outcomes.filter(o => o.status === "UNMEASURED").length,
    bot: { login, board },
  };
}

/**
 * The printed lines of `--merge-settings` and `--require-closing-ref` (both
 * under `--setup`) for `args`: no lines, and nothing read or written, when none is set.
 * `unmeasured` counts the settings GitHub refused or that could not be read: the
 * caller exits non-zero on any, so a CI step that passes a flag sees the refusal.
 */
export async function applyRepoSettingFlags(root: string, args: string[], writer: RepoWriter = liveRepoWriter(), audit = false, probes: SetupProbes = LIVE_SETUP_PROBES): Promise<{ lines: string[]; unmeasured: number }> {
  // Decided by default (#3900): a bare --setup in an audit (no --fix) is a read, so it writes nothing; --setup with --fix, or a named flag, is the ask.
  const flags = parseRepoSettingFlags(audit ? args.filter(a => a !== "--setup") : args);
  if (!anyRepoSetting(flags)) return { lines: [], unmeasured: 0 };
  // #4066: an audit never writes, even to a direct caller; the CLI refuses first, this keeps the writer itself from applying.
  if (audit) return { lines: ["", `Repository settings: ${auditWriteFlagRefusal(args, false) ?? "an audit writes nothing"}`], unmeasured: 1 };
  const outcomes = await applyRepoSettings(await readSetup(root, probes, { tryToken: false }), flags, writer);
  return {
    lines: ["", "Repository settings:", ...repoSettingsReport(outcomes).map(l => `  ${l}`)],
    unmeasured: outcomes.filter(o => o.status === "UNMEASURED").length,
  };
}

function readRepoSettingsFor(human: HumanStepReadings, run: Run): Reading<RepoSettings> {
  if (human.slug.kind === "UNMEASURED") return { kind: "UNMEASURED", why: `the origin remote could not be read (${human.slug.why})` };
  if (human.slug.value === null) return { kind: "UNMEASURED", why: "the origin remote names no GitHub repository" };
  return readRepoSettings(human.slug.value, run);
}

/** Each step's state. A step whose reading throws is UNMEASURED with the error, never skipped and never done. */
export function evaluateSteps(c: SetupContext, steps: readonly SetupStep[] = SETUP_STEPS): { step: SetupStep; state: StepState }[] {
  return steps.map(step => {
    try {
      return { step, state: step.read(c) };
    } catch (e) {
      return { step, state: { kind: "UNMEASURED", why: `its reading threw: ${(e as Error).message}` } };
    }
  });
}

export const NOTHING_OWED = "SETUP: nothing owed";

/**
 * The boundary with the fleet (ADR-047 decision 6, SC-2849): steps 13-14 of
 * the #622 list belong to the fleet manager. One line says so; it is not a
 * step, takes no reading and never changes the closing line.
 */
export const FLEET_BOUNDARY_LINE =
  "FLEET: lanes, machines, parity, workers, Ready depth and reference checkouts are the fleet manager's — setup reads none of them";

const label = (s: SetupStep) => (s.n === null ? "+" : String(s.n));

/**
 * One line per step, the one FLEET boundary line (SC-2849), then one closing
 * line (SC-2842). `SETUP: nothing owed`
 * only when no step is OWED or UNMEASURED; acknowledged steps ride beside it
 * and are never counted. Otherwise the closing line names each owed step with
 * its exact command and each step it could not read.
 */
export function setupReport(rows: { step: SetupStep; state: StepState }[]): string[] {
  const lines = rows.map(({ step, state }) => {
    const head = `[${label(step)}] ${step.title}`;
    switch (state.kind) {
      case "MET": return `${head} — MET: ${state.detail}`;
      case "OWED": return `${head} — OWED: ${state.command}`;
      case "UNMEASURED": return `${head} — UNMEASURED: ${state.why}`;
      case "ACKNOWLEDGED": return `${head} — ACKNOWLEDGED, not read: ${state.note}`;
    }
  });
  const owed = rows.filter(r => r.state.kind === "OWED");
  const unread = rows.filter(r => r.state.kind === "UNMEASURED");
  const attested = rows.filter(r => r.state.kind === "ACKNOWLEDGED");
  const partial = rows.flatMap(r => (r.state.kind === "MET" && r.state.unread ? [`${r.step.key}: ${r.state.unread}`] : []));
  const besideParts = [
    ...(attested.length > 0 ? [`acknowledged, not read: ${attested.map(r => r.step.key).join(", ")}`] : []),
    ...(partial.length > 0 ? [`not read: ${partial.join("; ")}`] : []),
  ];
  const beside = besideParts.length > 0 ? ` (${besideParts.join("; ")})` : "";
  if (rows.length === 0 || owed.length > 0 || unread.length > 0) {
    const parts = [
      ...owed.map(r => `step ${label(r.step)} owed — ${(r.state as { command: string }).command}`),
      ...unread.map(r => `step ${label(r.step)} UNMEASURED — ${(r.state as { why: string }).why}`),
    ];
    return [...lines, FLEET_BOUNDARY_LINE, `SETUP: not done — ${parts.length > 0 ? parts.join("; ") : "no step was read"}${beside}`];
  }
  return [...lines, FLEET_BOUNDARY_LINE, `${NOTHING_OWED}${beside}`];
}
