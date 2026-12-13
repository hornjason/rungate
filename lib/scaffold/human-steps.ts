/**
 * The human steps a scaffold cannot take, printed as one command each —
 * #2051, ADR-014 row 6, SC-2749.
 *
 * The scaffold writes files. Three things the process needs are settings on
 * GitHub that only a person with the right access can make, and nothing told
 * a consumer they were owed:
 *
 * 1. the `RUNGATE_PROJECT_TOKEN` secret — every board step refuses without it;
 * 2. the `RUNGATE_REQUIRE_CLOSING_REF` variable set to `true` — without it
 *    `closing-references` warns instead of refusing;
 * 3. every process check that runs on pull requests but is not REQUIRED on
 *    the default branch — a check nobody requires blocks nothing.
 *
 * Each is read where the API allows it. A reading that could not be taken is
 * printed `UNMEASURED` with why, never folded into "nothing owed".
 *
 * #2485, ADR-023, SC-2793: the report ends with one line about the project
 * board — `board.id` not set is an OWED `board-init`, and with a board set it
 * says whether the project token can write it. That row is never "done":
 * GitHub never returns a secret's value, so no scaffold run can try the token,
 * and the line gives the read-only check a person holding the token can run.
 * So the report has no all-clear any more; it ended in "none owed — measured:
 * …", which a board row that is always present would have contradicted.
 */
import { spawnSync } from "child_process";
import { readdirSync, readFileSync, statSync } from "fs";
import { join } from "path";

import { readBoardProjectId } from "../config-readers";
import { createGitHubClient, parseOwnerRepo } from "../github";
import { githubProtectionProbe, jobContextNames, readAnsweredWorkflow, readSecurityPass, type ProtectionFacts, type ProtectionProbe } from "../branch-protection";
import { CODEQL_RESULT_CHECK } from "./security-review-workflow";
import { AI_REVIEW_ANSWERED_CONTEXT } from "./ai-review-findings";
import { parseRemoteSlug } from "../verified-push";

export type Reading<T> = { kind: "READ"; value: T } | { kind: "UNMEASURED"; why: string };

export const PROJECT_TOKEN_SECRET = "RUNGATE_PROJECT_TOKEN";
export const REQUIRE_CLOSING_REF_VARIABLE = "RUNGATE_REQUIRE_CLOSING_REF";

/** The process workflows whose jobs report a status on pull requests (ADR-014 decision 6's scope). */
export const PROCESS_CHECK_WORKFLOWS = ["closing-references.yml"] as const;

/**
 * Generated checks that must pass before a merge, one context each, owed only
 * when the workflow defines that job (#2361). rungate's own `main` requires
 * `test` and `ai-review` beside `closing-references`; GitHub's auto-merge, and
 * any approve-on-green bot, waits only for checks branch protection requires,
 * so a consumer that never required `ai-review` merged a PR mid-review. Named
 * rather than every job of the workflow: `ci.yml`'s `test-shard` is a matrix
 * whose contexts are not one name, and `test` is the job that speaks for them.
 */
export const MERGE_GATE_CHECKS = [
  { workflow: "ci.yml", context: "test" },
  { workflow: "ai-review.yml", context: "ai-review" },
] as const;

/** The Mend-hosted Renovate GitHub App, which the generated `.github/renovate.json` is inert without (ADR-031, "Steps only Jason can take" 2). */
export const RENOVATE_APP_URL = "https://github.com/apps/renovate";

/**
 * The Renovate App's row (#3115, SC-2823), printed by the scaffold ahead of
 * `humanSteps`, whose last line stays the board's. Always exactly one line, never
 * done: GitHub reports an App's installation only to the App itself, so no
 * scaffold run can read whether it is installed, and the config it writes
 * opens nothing until it is.
 */
export function renovateAppStep(origin: Reading<string | null>): string {
  const where = origin.kind === "READ" && origin.value !== null ? origin.value : "the repository";
  return (
    `UNMEASURED: the Renovate GitHub App on ${where} — GitHub does not tell a repository's own token whether an App is installed. ` +
    `.github/renovate.json is inert until the account owner installs it (Community plan, free): ${RENOVATE_APP_URL}`
  );
}

/** The command that makes a consumer's board and writes `board.id` (SC-2789). It writes nothing without `--write`. */
export const BOARD_INIT_COMMAND = "bunx rungate board-init --write";

export interface HumanStepReadings {
  /** `owner/name`; null when the origin remote names no GitHub repository; UNMEASURED when it could not be read (#2169). */
  slug: Reading<string | null>;
  /** `board.id` from the rungate config; null when none is set (SC-2793). */
  boardId: Reading<string | null>;
  secretPresent: Reading<boolean>;
  /** The variable's value, or null when it is not set. */
  requireClosingRef: Reading<string | null>;
  /**
   * The default branch, its required status checks, which protection state it is in,
   * and whether it requires conversation resolution (`null` or absent: not read — #3933).
   */
  protection: Reading<{ branch: string; contexts: string[]; statusChecks: NonNullable<ProtectionFacts["statusChecks"]>; conversationResolution?: boolean | null }>;
  /** Job names of the process checks this tree's workflows define. */
  processChecks: string[];
  /** Process workflows present but unreadable, each with why (#2161). */
  unreadableWorkflows: string[];
}

/**
 * The project board's row (SC-2793): whether `board.id` is set, and whether
 * the project token can write that board. Always exactly one line, never done.
 */
function boardRow(boardId: Reading<string | null>, secretPresent: Reading<boolean>, noRepository?: string): string {
  if (boardId.kind === "UNMEASURED") {
    return `UNMEASURED: the project board — board.id could not be read (${boardId.why}), so whether ${PROJECT_TOKEN_SECRET} can write it was not asked`;
  }
  // board.id is read from the local config, so it is reported even with no
  // GitHub repository; only the parts that need one say why they are not read
  // (review of #2529). `noRepository` is either a confirmed absence or an
  // origin that could not be read, so these lines never assert there is no
  // repository: they say what was not done, and its reason says why.
  if (noRepository !== undefined) {
    return boardId.value === null
      ? `UNMEASURED: the project board — board.id is not set, and ${noRepository}, so no board-init command is given: it makes the board for the origin's GitHub repository`
      : `UNMEASURED: whether ${PROJECT_TOKEN_SECRET} can write board ${boardId.value} — ${noRepository}, so the secret was not read`;
  }
  if (boardId.value === null) {
    return (
      `OWED: ${BOARD_INIT_COMMAND}   # board.id is not set: this makes the project board and writes board.id, ` +
      `and the next scaffold asks whether ${PROJECT_TOKEN_SECRET} can write it`
    );
  }
  const id = boardId.value;
  const head = `UNMEASURED: whether ${PROJECT_TOKEN_SECRET} can write board ${id}`;
  if (secretPresent.kind === "UNMEASURED") return `${head} — the secret could not be read (${secretPresent.why}), so it is not known that there is a token to ask about`;
  if (!secretPresent.value) return `${head} — no ${PROJECT_TOKEN_SECRET} is set, so there is no token to ask about`;
  return (
    `${head} — GitHub never returns a secret's value, so scaffold cannot try it. With the token in hand: ` +
    `GH_TOKEN=<the token> gh api graphql -f query='query($id: ID!) { node(id: $id) { ... on ProjectV2 { viewerCanUpdate } } }' -f id=${id}` +
    `   # true means it can write the board; a board an organisation owns needs a token with that organisation's project scope. ` +
    `Or run \`bunx rungate scaffold . --setup\` with ${PROJECT_TOKEN_SECRET} set in its environment: setup tries that token (SC-2847)`
  );
}

/** One line per step owed or unread, ending with the project board's row. Pure. */
export function humanSteps(r: HumanStepReadings): string[] {
  const unreadWorkflows = r.unreadableWorkflows.map(why => `UNMEASURED: process checks — ${why}`);
  if (r.slug.kind === "UNMEASURED" || r.slug.value === null) {
    const why =
      r.slug.kind === "UNMEASURED"
        ? `the origin remote could not be read (${r.slug.why})`
        : "the origin remote names no GitHub repository";
    return [
      `UNMEASURED: human steps — ${why}, so the project token, ` +
        `${REQUIRE_CLOSING_REF_VARIABLE} and the required checks were not read.`,
      // Read from the tree, not from GitHub, so it is owed whatever the remote is.
      ...unreadWorkflows,
      boardRow(r.boardId, r.secretPresent, why),
    ];
  }
  const slug = r.slug.value;
  const out: string[] = [];
  const secret = secretLine(r, slug);
  if (secret !== null) out.push(secret);
  const closingRef = requireClosingRefLine(r, slug);
  if (closingRef !== null) out.push(closingRef);
  out.push(...unreadWorkflows);
  out.push(...requiredChecksLines(r));
  out.push(boardRow(r.boardId, r.secretPresent));
  return out;
}

/** The project token secret's line, or `null` when it is stored. Shared with `setup-steps.ts`, so the two cannot disagree. */
export function secretLine(r: HumanStepReadings, slug: string): string | null {
  if (r.secretPresent.kind === "UNMEASURED") return `UNMEASURED: ${PROJECT_TOKEN_SECRET} — ${r.secretPresent.why}`;
  if (!r.secretPresent.value) {
    return `OWED: ${projectTokenCommand(slug)}   # a token that can write the project board; every board step refuses without it`;
  }
  return null;
}

/** The command that stores (or replaces) the project token. Shared with setup's reach reading (SC-2847), so the two print one command. */
export function projectTokenCommand(slug: string): string {
  return `gh secret set ${PROJECT_TOKEN_SECRET} -R ${slug}`;
}

/** The `RUNGATE_REQUIRE_CLOSING_REF` variable's line, or `null` when it is `true`. */
export function requireClosingRefLine(r: HumanStepReadings, slug: string): string | null {
  if (r.requireClosingRef.kind === "UNMEASURED") return `UNMEASURED: ${REQUIRE_CLOSING_REF_VARIABLE} — ${r.requireClosingRef.why}`;
  if (r.requireClosingRef.value !== "true") {
    return `OWED: gh variable set ${REQUIRE_CLOSING_REF_VARIABLE} -R ${slug} --body true   # closing-references refuses instead of warning`;
  }
  return null;
}

/** The variable the scaffolded ai-review workflow reads for who may apply `ai-review-override` (empty: the repository owner alone). */
export const AI_REVIEW_WAIVER_ACTORS_VARIABLE = "RUNGATE_AI_REVIEW_WAIVER_ACTORS";

/** The command that widens the waiver list; one text for the setup row and the upgrade comment (#4443). */
export function waiverActorsCommand(slug: string | null): string {
  return `gh variable set ${AI_REVIEW_WAIVER_ACTORS_VARIABLE}${slug === null ? "" : ` -R ${slug}`} --body '<login,login>'`;
}

// ── What an upgrade owes (#4443) ───────────────────────────────

/** The heading of the one pull-request comment an upgrade that owes settings posts. */
export const UPGRADE_OWED_HEADING = "rungate upgrade: settings owed";

/** What a tree asks of the repository's settings: the contexts its workflows owe and the variables they read. */
export interface SettingsAsked {
  checks: string[];
  variables: string[];
  /** Readings not taken; never "nothing asked". */
  unreadable: string[];
}

/** Every `vars.NAME` the tree's workflows read, sorted. A folder that cannot be listed is unreadable, never empty. */
export function variablesReadIn(root: string): { variables: string[]; unreadable: string[] } {
  const dir = join(root, ".github", "workflows");
  let files: string[];
  try {
    files = readdirSync(dir).filter(f => /\.ya?ml$/.test(f));
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === "ENOENT" || (e as NodeJS.ErrnoException)?.code === "ENOTDIR") return { variables: [], unreadable: [] };
    return { variables: [], unreadable: [`.github/workflows could not be listed (${(e as Error).message})`] };
  }
  const found = new Set<string>();
  const unreadable: string[] = [];
  for (const f of files) {
    try {
      for (const m of readFileSync(join(dir, f), "utf-8").matchAll(/\bvars\.([A-Za-z_][A-Za-z0-9_]*)/g)) found.add(m[1]!);
    } catch (e) {
      unreadable.push(`.github/workflows/${f} could not be read (${(e as Error).message})`);
    }
  }
  return { variables: [...found].sort(), unreadable };
}

/** What `root` asks of the repository's settings: {@link processChecksIn} and {@link variablesReadIn}, taken together. */
export function settingsAsked(root: string): SettingsAsked {
  const c = processChecksIn(root);
  const v = variablesReadIn(root);
  return { checks: c.checks, variables: v.variables, unreadable: [...c.unreadable, ...v.unreadable] };
}

/**
 * The lines an upgrade owes: for each check the tree after asks and the tree
 * before did not, the exact command that requires it on `branch`, and for each
 * variable newly read, the `gh variable set` line with a placeholder value.
 * The two TREES are compared, not branch protection, because the workflow's
 * token cannot read protection (#4443). Empty when the upgrade adds neither.
 */
export function upgradeOwedLines(before: SettingsAsked, after: SettingsAsked, slug: string, branch: string): string[] {
  const lines: string[] = [];
  // The names come from workflow files on the PR head, and an admin pastes these lines into a shell:
  // a name outside this alphabet is never echoed, it is reported as UNMEASURED instead.
  const plainCheck = /^[A-Za-z0-9._ /:@+()-]+$/;
  const plainBranch = /^[A-Za-z0-9._/-]+$/;
  const plainVariable = /^[A-Za-z0-9_]+$/;
  const plainSlug = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
  const unplain = (what: string): string =>
    `# UNMEASURED: ${what} is not a plain name, so no command is printed for it; read the workflow files in the upgrade pull request`;
  if (!plainSlug.test(slug) || !plainBranch.test(branch)) {
    const owed = after.checks.some(c => !before.checks.includes(c)) || after.variables.some(v => !before.variables.includes(v));
    return owed ? [unplain("the repository or branch")] : [];
  }
  for (const check of after.checks.filter(c => !before.checks.includes(c))) {
    if (!plainCheck.test(check)) {
      lines.push(unplain("a required check's name"));
      continue;
    }
    lines.push(
      `gh api -X POST repos/${slug}/branches/${branch}/protection/required_status_checks/contexts -f 'contexts[]=${check}'` +
        `   # require ${check} on ${branch}; a 404 means ${branch} requires no checks yet, so add the rule in Settings → Branches`,
    );
  }
  for (const name of after.variables.filter(v => !before.variables.includes(v))) {
    if (!plainVariable.test(name)) {
      lines.push(unplain("a variable's name"));
      continue;
    }
    lines.push(`gh variable set ${name} -R ${slug} --body '<value>'   # the upgraded workflows read vars.${name}`);
  }
  return lines;
}

/** The comment body for `lines`, or `null` when nothing is owed: an upgrade that adds neither check nor variable posts no comment. */
export function upgradeOwedComment(lines: string[]): string | null {
  if (lines.length === 0) return null;
  return [
    UPGRADE_OWED_HEADING,
    "",
    "This upgrade adds settings the repository does not have yet. Run each line as a repository admin:",
    "",
    "```sh",
    ...lines,
    "```",
    "",
  ].join("\n");
}

// ── The protection plan ────────────────────────────────────────

export type ProtectionPlan =
  | { kind: "MET"; detail: string }
  | { kind: "UNMEASURED"; why: string }
  | {
      kind: "WRITE";
      branch: string;
      /** `create`: no rule yet; `rewrite`: GET the rule and PUT it back with the additions; `add-checks`: POST the missing contexts. */
      shape: "create" | "rewrite" | "add-checks";
      toAdd: string[];
      /** What the write does, in the words the OWED line and the report both print. */
      summary: string;
      /** Set when part of the ask could not be decided: the write still happens, and the outcome is UNMEASURED with this. */
      unknown?: string;
    };

/**
 * What `--protect` must do, from readings already taken. GitHub has no endpoint
 * for conversation resolution alone, nor one that adds a check to a rule with
 * none, so those are a whole-rule PUT; a rule that already requires checks takes
 * the missing ones by POST. The write (`setup-repo-settings.ts`), the setup
 * table's OWED line and the human-steps list all read THIS, so none of them can
 * describe a different write than the one made (#3926 drifted three times, #3936).
 */
export function planProtection(h: HumanStepReadings): ProtectionPlan {
  if (h.protection.kind === "UNMEASURED") return { kind: "UNMEASURED", why: h.protection.why };
  const { branch, contexts, statusChecks, conversationResolution } = h.protection.value;
  let toAdd = h.processChecks.filter(c => !contexts.includes(c));
  let unknown: string | undefined;
  if (h.unreadableWorkflows.length > 0) {
    unknown = `process workflows could not be read (${h.unreadableWorkflows.join(", ")}), so the checks to require are unknown`;
    toAdd = [];
  }
  const resolutionUnread = conversationResolution === null || conversationResolution === undefined;
  if (resolutionUnread && statusChecks !== "unprotected") {
    unknown = [unknown, `whether ${branch} requires conversation resolution could not be read`].filter(Boolean).join("; ");
  }
  const needsResolution = statusChecks === "unprotected" || conversationResolution === false;
  const list = toAdd.length > 0 ? ` and requires ${toAdd.join(", ")}` : "";
  const nothing = (): ProtectionPlan =>
    unknown !== undefined
      ? { kind: "UNMEASURED", why: unknown }
      : { kind: "MET", detail: `${branch} requires ${h.processChecks.join(", ") || "no process check"} and conversation resolution` };

  if (statusChecks === "unprotected") {
    if (unknown !== undefined) return { kind: "UNMEASURED", why: unknown }; // no guessed check list for a new rule
    return { kind: "WRITE", branch, shape: "create", toAdd, summary: `protect ${branch}: require conversation resolution${list}` };
  }
  if (statusChecks === "no-required-checks" ? needsResolution || toAdd.length > 0 : needsResolution) {
    return { kind: "WRITE", branch, shape: "rewrite", toAdd, unknown, summary: `rewrite the rule on ${branch}: require conversation resolution${list}` };
  }
  if (toAdd.length > 0) {
    return { kind: "WRITE", branch, shape: "add-checks", toAdd, unknown, summary: `require ${toAdd.join(", ")} on ${branch}` };
  }
  return nothing();
}

/**
 * The lines a plan owes, the one place its text is made: the OWED command, and
 * UNMEASURED beside it when part of the ask could not be decided. Empty when met.
 */
export function protectionLines(plan: ProtectionPlan): string[] {
  if (plan.kind === "MET") return [];
  if (plan.kind === "UNMEASURED") return [`UNMEASURED: branch protection — ${plan.why}`];
  const owed = `OWED: bunx rungate scaffold . --protect --fix   # ${plan.summary}`;
  return plan.unknown === undefined ? [owed] : [owed, `UNMEASURED: branch protection — ${plan.unknown}`];
}

/** The protection lines for the readings: one OWED command from the plan, or UNMEASURED. Empty when the rule is as `--protect` would leave it. */
export function requiredChecksLines(r: HumanStepReadings): string[] {
  return protectionLines(planProtection(r));
}

/**
 * Which contexts each workflow owes: `null` is every job in it, a set is only
 * those. Entries for one file MERGE — a second context is added, and an
 * all-jobs entry is never narrowed by a single-context one — so a workflow
 * that gains a second tracked job cannot silently drop the first (review of
 * #2362).
 */
export function wantedChecks(
  allJobs: readonly string[],
  gates: readonly { workflow: string; context: string }[],
): Map<string, Set<string> | null> {
  const wanted = new Map<string, Set<string> | null>();
  for (const f of allJobs) wanted.set(f, null);
  for (const g of gates) {
    const had = wanted.get(g.workflow);
    if (had === null) continue;
    wanted.set(g.workflow, new Set([...(had ?? []), g.context]));
  }
  return wanted;
}

/**
 * The job names of the process checks present in `root`'s workflows, and the
 * workflows that are present but could not be read (#2161). A directory, a
 * permission error or a file removed between the two calls throws on read;
 * that is a reading not taken, never a crash and never "nothing owed".
 */
export function processChecksIn(root: string): { checks: string[]; unreadable: string[] } {
  const checks: string[] = [];
  const unreadable: string[] = [];
  for (const [file, only] of wantedChecks(PROCESS_CHECK_WORKFLOWS, MERGE_GATE_CHECKS)) {
    const rel = `.github/workflows/${file}`;
    const p = join(root, ".github", "workflows", file);
    // The stat decides absence, and only its ENOENT counts: existsSync also
    // answers false for an untraversable directory (round 2 of PR #2162).
    // The read gets its own try, so a file removed after the stat is a reading
    // not taken rather than an absent workflow (round 3).
    try {
      statSync(p);
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code === "ENOENT") continue;
      unreadable.push(`${rel} could not be read (${(e as Error).message})`);
      continue;
    }
    try {
      const jobs = jobContextNames(readFileSync(p, "utf-8"));
      checks.push(...(only === null ? jobs : jobs.filter(j => only.has(j))));
    } catch (e) {
      unreadable.push(`${rel} could not be read (${(e as Error).message})`);
    }
  }
  // CRC-C2, ADR-032 decision 3: the security pass's job is `analyze`, which
  // passes whatever it finds, so the context owed is the result check code
  // scanning creates from it, not a job name this loop could match.
  const security = readSecurityPass(root);
  if (security.unmeasured) unreadable.push(security.unmeasured);
  else if (security.present) checks.push(CODEQL_RESULT_CHECK);
  // CRC-B8, ADR-045 decision 8: the answered status is written by the workflow
  // through the commit-status API, so it is a context with no job of that name.
  const answered = readAnsweredWorkflow(root);
  if (answered.unmeasured) unreadable.push(answered.unmeasured);
  else if (answered.present) checks.push(AI_REVIEW_ANSWERED_CONTEXT);
  return { checks, unreadable };
}

/**
 * `owner/name` when `url` is a github.com remote, else `null` (#2161).
 *
 * The GitHub client only ever talks to github.com (`lib/github.ts` refuses
 * any other API host), so a remote on another forge has no settings this
 * module can read. `parseRemoteSlug` deliberately ignores the host, because
 * repo identity is its question; which forge to ask is this one's.
 */
export function githubSlugOf(
  url: string,
  resolveSshHost: (host: string) => Reading<string | null> = sshHostName,
): Reading<string | null> {
  const none = { kind: "READ", value: null } as const;
  const trimmed = url.trim();
  if (!trimmed) return none;
  let host: string | null = null;
  let viaSsh = false;
  // A URL's slug comes from its path, so a port (`ssh.github.com:443`) cannot
  // be read as the owner; an scp-style remote has no port to confuse.
  let slug: () => string | null = () => parseRemoteSlug(trimmed);
  if (/^[a-z+]+:\/\//i.test(trimmed)) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      return none; // not a URL at all, so it names no GitHub repository
    }
    host = parsed.hostname;
    viaSsh = /^(?:ssh|git\+ssh|ssh\+git):$/i.test(parsed.protocol);
    const parts = parsed.pathname.replace(/^\/+|\/+$/g, "").replace(/\.git$/i, "").split("/").filter(Boolean);
    slug = () => (parts.length === 2 ? `${parts[0]}/${parts[1]}`.toLowerCase() : null);
  } else {
    host = trimmed.match(/^(?:[^@/]+@)?([^:/]+):/)?.[1] ?? null;
    viaSsh = host !== null;
  }
  if (host === null) return none;
  const literal = host.toLowerCase();
  // A GitHub host spelled literally is accepted before asking ssh, so a
  // `Host` block rewriting its HostName cannot refuse it, and a machine with
  // no ssh can still read it. Over ssh that is both of GitHub's SSH hosts
  // (review round 2 of PR #2187); over https it is github.com alone.
  if (viaSsh ? GITHUB_SSH_HOSTS.has(literal) : literal === "github.com") return { kind: "READ", value: slug() };
  // An scp-style or ssh:// host may be an alias in ~/.ssh/config
  // (`Host github.com-work` / `HostName github.com`), so ssh decides what it
  // names (#2169). An https host is a DNS name, so it stays a literal compare
  // and a lookalike is still refused.
  if (!viaSsh) return none;
  // The host as written: OpenSSH matches `Host` patterns case-sensitively, so a
  // lowercased `GitHub-Perso` misses its own stanza (review round 3 of PR #2187).
  const resolved = resolveSshHost(host);
  // ssh missing or timed out says nothing about whether the host is GitHub
  // (review of PR #2187), so it is UNMEASURED, never "no GitHub repository".
  if (resolved.kind === "UNMEASURED") return { kind: "UNMEASURED", why: `its host ${host} could not be resolved: ${resolved.why}` };
  const named = resolved.value?.toLowerCase();
  return { kind: "READ", value: named !== undefined && GITHUB_SSH_HOSTS.has(named) ? slug() : null };
}

/** The hosts GitHub serves git over SSH on: the usual one, and the port-443 one its docs give for blocked networks. */
const GITHUB_SSH_HOSTS = new Set(["github.com", "ssh.github.com"]);

/** What `spawnSync` reports, narrowed to what the reads below look at, so a failed read can be tested. */
export type RunResult = { status: number | null; stdout: string; stderr?: string; error?: Error; signal?: NodeJS.Signals | null };
export type Run = (cmd: string, args: string[], cwd?: string) => RunResult;
const runLive: Run = (cmd, args, cwd) => spawnSync(cmd, args, { cwd, encoding: "utf-8", timeout: 5000 });

/**
 * The host `ssh -G` resolves `host` to (its `hostname` line). A host that could
 * be read as an option never reaches ssh and names nothing. ssh missing, the
 * timeout, a non-zero exit or no hostname line is a reading not taken.
 */
export function sshHostName(host: string, run: Run = runLive): Reading<string | null> {
  if (!/^[a-z0-9][a-z0-9._-]*$/i.test(host)) return { kind: "READ", value: null };
  const r = run("ssh", ["-G", host]);
  if (r.error) return { kind: "UNMEASURED", why: `ssh -G ${host} could not run (${r.error.message})` };
  if (r.status !== 0) {
    const how = r.status === null ? `was stopped${r.signal ? ` by ${r.signal}` : ""}` : `exited ${r.status}`;
    return { kind: "UNMEASURED", why: `ssh -G ${host} ${how}` };
  }
  const name = r.stdout.match(/^hostname (\S+)$/m)?.[1];
  return name ? { kind: "READ", value: name } : { kind: "UNMEASURED", why: `ssh -G ${host} printed no hostname line` };
}

/**
 * The configured `origin` url of `root` (#2169). `""` only when git ran and
 * said none is configured: `git config --get` exits 1 for an absent key. Git
 * missing, a root that does not exist, the timeout, or any other exit is a
 * reading not taken, never "no repository".
 */
export function readOrigin(root: string, run: Run = runLive): Reading<string> {
  const r = run("git", ["config", "--get", "remote.origin.url"], root);
  if (r.error) return { kind: "UNMEASURED", why: `git could not read it (${r.error.message})` };
  if (r.status === 0) return { kind: "READ", value: r.stdout };
  if (r.status === 1) return { kind: "READ", value: "" };
  const why = r.status === null ? `git was stopped${r.signal ? ` by ${r.signal}` : ""} before it answered` : `git exited ${r.status}`;
  return { kind: "UNMEASURED", why };
}

/**
 * `board.id` for `root`, decided by `readBoardProjectId` (the reader
 * work-status and board-ready use). A config that cannot be read is
 * UNMEASURED with why, never "no board". An id that is not a node id's shape
 * is refused rather than printed into a command a person will paste.
 */
export function readBoardId(root: string): Reading<string | null> {
  let id: string | null;
  try {
    id = readBoardProjectId(root);
  } catch (e) {
    return { kind: "UNMEASURED", why: `the rungate config could not be read (${(e as Error).message})` };
  }
  if (id !== null && !/^[A-Za-z0-9_-]+$/.test(id)) return { kind: "UNMEASURED", why: `board.id ${JSON.stringify(id)} is not a project node id` };
  return { kind: "READ", value: id };
}

export interface HumanStepProbes {
  slug: (root: string) => Reading<string | null>;
  boardId: (root: string) => Reading<string | null>;
  secret: (slug: string) => Promise<Reading<boolean>>;
  variable: (slug: string) => Promise<Reading<string | null>>;
  protection: ProtectionProbe;
}

/** The same bound the protection probe puts on each GET: a hung socket is UNMEASURED, never a hung scaffold. */
export const PROBE_TIMEOUT_MS = 15_000;

/** `p`, or a rejection naming `what` after `ms`. The rejection carries no status, so it reads UNMEASURED. */
export function timed<T>(p: Promise<T>, what: string, ms: number = PROBE_TIMEOUT_MS): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} did not answer within ${ms}ms`)), ms);
    timer.unref?.();
  });
  return Promise.race([p, deadline]).finally(() => clearTimeout(timer));
}

const status = (e: unknown) => (e as { status?: unknown })?.status;
const why = (e: unknown) => `${typeof status(e) === "number" ? `HTTP ${status(e)}: ` : ""}${(e as Error)?.message ?? e}`;

/** The live reads: two GETs here, three in the protection probe. No writes. */
export const LIVE_PROBES: HumanStepProbes = {
  boardId: readBoardId,
  slug: root => {
    const origin = readOrigin(root);
    return origin.kind === "READ" ? githubSlugOf(origin.value) : origin;
  },
  secret: async slug => {
    try {
      const { owner, repo } = parseOwnerRepo(slug);
      await timed(
        createGitHubClient().rest.actions.getRepoSecret({ owner, repo, secret_name: PROJECT_TOKEN_SECRET }),
        `GET the ${PROJECT_TOKEN_SECRET} secret`,
      );
      return { kind: "READ", value: true };
    } catch (e) {
      // 404 is the documented answer for an absent secret; anything else —
      // no credential, 403 for a token without admin — is not a reading.
      return status(e) === 404 ? { kind: "READ", value: false } : { kind: "UNMEASURED", why: why(e) };
    }
  },
  variable: slug => readRepoVariable(slug, REQUIRE_CLOSING_REF_VARIABLE),
  protection: githubProtectionProbe,
};

/** One repository variable's value; `null` when the repository has none of that name (404), UNMEASURED for any other answer. */
export async function readRepoVariable(slug: string, name: string): Promise<Reading<string | null>> {
  try {
    const { owner, repo } = parseOwnerRepo(slug);
    const r = await timed(createGitHubClient().rest.actions.getRepoVariable({ owner, repo, name }), `GET the ${name} variable`);
    return { kind: "READ", value: String(r.data?.value ?? "") };
  } catch (e) {
    return status(e) === 404 ? { kind: "READ", value: null } : { kind: "UNMEASURED", why: why(e) };
  }
}

/** Read everything {@link humanSteps} needs for `root`. */
export async function readHumanSteps(root: string, probes: HumanStepProbes = LIVE_PROBES): Promise<HumanStepReadings> {
  const origin = probes.slug(root);
  const boardId = probes.boardId(root);
  const { checks: processChecks, unreadable: unreadableWorkflows } = processChecksIn(root);
  const slug = origin.kind === "READ" ? origin.value : null;
  if (slug === null) {
    const none = { kind: "UNMEASURED", why: "no repository" } as const;
    return { slug: origin, boardId, secretPresent: none, requireClosingRef: none, protection: none, processChecks, unreadableWorkflows };
  }
  const [secretPresent, requireClosingRef, facts] = await Promise.all([
    probes.secret(slug),
    probes.variable(slug),
    probes.protection(slug),
  ]);
  const protection: HumanStepReadings["protection"] =
    facts.unreadable || facts.branch === null
      ? { kind: "UNMEASURED", why: facts.unreadable ?? "the default branch could not be read" }
      : facts.statusChecks === undefined
        ? { kind: "UNMEASURED", why: "the protection probe did not say whether the branch is protected" }
        : { kind: "READ", value: { branch: facts.branch, contexts: facts.contexts, statusChecks: facts.statusChecks, conversationResolution: facts.conversationResolution } };
  return { slug: origin, boardId, secretPresent, requireClosingRef, protection, processChecks, unreadableWorkflows };
}
