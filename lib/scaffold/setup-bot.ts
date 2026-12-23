/**
 * `rungate scaffold --bot <login>` — ADR-047, SC-2843, #3901. The pipeline's
 * bot login becomes a collaborator on the repository with write access and a
 * writer on the project board, and both are read back afterwards. Under
 * `--setup` the login is `board.pipelineAccount`; with that key unset it is UNMEASURED, never a login this package picked.
 *
 * Two halves, each its own outcome:
 * - repository: `collaborators/<login>/permission` is read, the login is added
 *   only when it is below write, and the permission is read again. An
 *   invitation GitHub accepted but the login has not taken reads "none"
 *   afterwards, which is UNMEASURED, not changed.
 * - board: GitHub exposes no read of a board's collaborators outside the
 *   `updateProjectV2Collaborators` response, so that response's list is the
 *   read-back. The write asks for WRITER every time, so a second run repeats
 *   it; GitHub offers no read of the current role, so a login already ADMIN on
 *   the board is asked down to WRITER (a known limit, named in the PR). Nothing is written to a board while the repository half is short
 *   of write access: a board writer the repository cannot reach is not a
 *   working bot.
 *
 * A login whose access cannot be read, a refused write, and a read-back that
 * does not show the login are all UNMEASURED with their reason: never "done".
 * Writes go through the repository's GitHub client (`lib/github.ts`, Octokit —
 * SC-893: no `gh` subprocess here); the one read goes through the injected `Run`.
 */
import {
  addRepoCollaborator,
  createGitHubClient,
  grantBoardWriter,
  type GitHubClient,
} from "../github";
import type { HumanStepReadings, Reading, Run } from "./human-steps";

export interface BotFlag {
  /** The login to make a writer; null when nothing was asked. */
  login: string | null;
  /** Index in argv of `--bot`'s value, which is not the project path; -1 when none. */
  valueAt: number;
  /** True when no `--bot` was given and `--setup` asks for the configured account (`board.pipelineAccount`): the caller reads it, this names none. */
  fromConfig: boolean;
  /** Why `--bot` could not be read, when it was given and is unusable. */
  problem: string | null;
}

/** GitHub's login rule: alphanumerics and single hyphens, at most 39 characters. */
const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/;

/**
 * `--bot <login>` or `--bot=<login>` out of argv; a bare `--setup` sets `fromConfig`.
 * In an `audit` (no `--fix`) a bare `--setup` is a read, as for the repository
 * settings (#3900): only a named `--bot` writes then.
 */
export function parseBotFlag(args: string[], audit: boolean): BotFlag {
  const at = args.indexOf("--bot");
  const eq = args.find(a => a.startsWith("--bot="));
  if (at === -1 && eq === undefined) {
    return { login: null, fromConfig: args.includes("--setup") && !audit, valueAt: -1, problem: null };
  }
  const next = at !== -1 ? args[at + 1] : undefined;
  const value = eq !== undefined ? eq.slice("--bot=".length) : next !== undefined && !next.startsWith("--") ? next : "";
  const valueAt = eq === undefined && value !== "" ? at + 1 : -1;
  if (value === "") return { login: null, fromConfig: false, valueAt, problem: "--bot needs a login: --bot <login>" };
  if (!LOGIN.test(value)) return { login: null, fromConfig: false, valueAt, problem: `--bot ${JSON.stringify(value)} is not a GitHub login` };
  return { login: value, fromConfig: false, valueAt, problem: null };
}

// ── Reading ────────────────────────────────────────────────────

const WRITE_ROLES = ["write", "maintain", "admin"];
const KNOWN_ROLES = ["admin", "maintain", "write", "triage", "read", "none"];
export const hasWriteAccess = (role: string): boolean => WRITE_ROLES.includes(role);

/** The login's role on the repository: `write`, `maintain`, `admin`, `triage`, `read` or `none`. */
export function readRepoAccess(slug: string, login: string, run: Run): Reading<string> {
  const path = `repos/${slug}/collaborators/${login}/permission`;
  const r = run("gh", ["api", path]);
  if (r.error) return { kind: "UNMEASURED", why: `gh could not run (${r.error.message})` };
  if (r.status !== 0) {
    const said = (r.stderr ?? "").trim().split("\n")[0] ?? "";
    return { kind: "UNMEASURED", why: `gh api ${path} ${r.status === null ? "was stopped" : `exited ${r.status}`}${said ? ` — ${said}` : ""}` };
  }
  try {
    const d = JSON.parse(r.stdout) as { permission?: unknown; role_name?: unknown };
    // An org custom role's `role_name` is its own name; GitHub's `permission` is then the legacy level it maps to.
    const named = typeof d.role_name === "string" && KNOWN_ROLES.includes(d.role_name) ? d.role_name : undefined;
    const role = named ?? d.permission;
    if (typeof role !== "string") return { kind: "UNMEASURED", why: `gh api ${path} did not say a permission` };
    return { kind: "READ", value: role };
  } catch {
    return { kind: "UNMEASURED", why: `gh api ${path} printed no JSON` };
  }
}

// ── Writing ────────────────────────────────────────────────────

export interface BotWriter {
  addCollaborator(slug: string, login: string): Promise<void>;
  grantBoardWriter(projectId: string, login: string): Promise<{ logins: string[]; total: number }>;
}

/** The live writer. A client is built on first use of each kind, so a run that writes nothing needs no credential; the board write takes the board-purpose token (RUNGATE_BOARD_TOKEN), the repository write the repository one. */
export function liveBotWriter(make: (purpose: "repo" | "board") => GitHubClient = createGitHubClient): BotWriter {
  const clients: { repo?: GitHubClient; board?: GitHubClient } = {};
  const get = (purpose: "repo" | "board") => (clients[purpose] ??= make(purpose));
  return {
    addCollaborator: (slug, login) => addRepoCollaborator(get("repo"), slug, login),
    grantBoardWriter: (projectId, login) => grantBoardWriter(get("board"), projectId, login),
  };
}

export interface BotOutcome {
  key: "bot-repo" | "bot-board";
  status: "changed" | "unchanged" | "granted" | "UNMEASURED";
  detail: string;
}

/** What went wrong in a write, in words: an HTTP status means GitHub answered; none is a missing credential or a network failure. */
function refusal(what: string, err: unknown): string {
  const status = (err as { status?: number }).status;
  const said = String((err as Error)?.message ?? err).trim().split("\n")[0] ?? "";
  return `${what}: ${status ? `GitHub refused (HTTP ${status})` : "could not write"}${said ? ` — ${said}` : ""}`;
}

export type Access = (slug: string, login: string) => Reading<string>;

async function repoHalf(slug: string, login: string, access: Access, writer: BotWriter): Promise<BotOutcome> {
  const unmeasured = (detail: string): BotOutcome => ({ key: "bot-repo", status: "UNMEASURED", detail });
  const before = access(slug, login);
  if (before.kind === "UNMEASURED") return unmeasured(`${login}'s access to ${slug} could not be read, so nothing was written: ${before.why}`);
  if (hasWriteAccess(before.value)) return { key: "bot-repo", status: "unchanged", detail: `${login} already has ${before.value} access to ${slug}` };
  try {
    await writer.addCollaborator(slug, login);
  } catch (err) {
    return unmeasured(refusal(`adding ${login} to ${slug}`, err));
  }
  const after = access(slug, login);
  if (after.kind === "UNMEASURED") return unmeasured(`added ${login} to ${slug} (was ${before.value}), but the read-back failed: ${after.why}`);
  if (!hasWriteAccess(after.value)) {
    return unmeasured(`added ${login} to ${slug} (was ${before.value}), but ${login} reads ${after.value} afterwards: an invitation waits for ${login} to accept it`);
  }
  return { key: "bot-repo", status: "changed", detail: `added ${login} to ${slug} (was ${before.value}), reads ${after.value} afterwards` };
}

async function boardHalf(boardId: Reading<string | null>, login: string, writer: BotWriter): Promise<{ outcome: BotOutcome; board: Reading<true> }> {
  const fail = (why: string) => ({ outcome: { key: "bot-board", status: "UNMEASURED", detail: why } as BotOutcome, board: { kind: "UNMEASURED", why } as Reading<true> });
  if (boardId.kind === "UNMEASURED") return fail(`board.id could not be read (${boardId.why})`);
  if (boardId.value === null) return fail("board.id is not set, so there is no board to make a writer on (bun bin/rungate.ts board-init makes one)");
  try {
    const { logins, total } = await writer.grantBoardWriter(boardId.value, login);
    if (!logins.some(l => l.toLowerCase() === login.toLowerCase())) {
      return fail(`asked for ${login} as a writer on board ${boardId.value}, but GitHub's response lists ${logins.length === 0 ? "no user" : logins.join(", ")} (${total} collaborator(s)), not ${login}`);
    }
    return {
      outcome: { key: "bot-board", status: "granted", detail: `${login} is among the board's collaborators after asking for the WRITER role (GitHub's response names no role)` },
      board: { kind: "READ", value: true },
    };
  } catch (err) {
    return fail(refusal(`making ${login} a writer on board ${boardId.value}`, err));
  }
}

/**
 * Both halves for `login`, from the readings already taken. `board` is what the
 * setup table shows for the board half: READ only from this run's own write.
 */
export async function applyBot(
  login: string,
  human: HumanStepReadings,
  access: Access,
  writer: BotWriter,
): Promise<{ outcomes: BotOutcome[]; board: Reading<true> }> {
  if (human.slug.kind === "UNMEASURED" || human.slug.value === null) {
    const why = human.slug.kind === "UNMEASURED" ? `the origin remote could not be read (${human.slug.why})` : "the origin remote names no GitHub repository";
    return {
      outcomes: [
        { key: "bot-repo", status: "UNMEASURED", detail: why },
        { key: "bot-board", status: "UNMEASURED", detail: why },
      ],
      board: { kind: "UNMEASURED", why },
    };
  }
  const repo = await repoHalf(human.slug.value, login, access, writer);
  if (repo.status === "UNMEASURED") {
    const why = "the repository half is not at write access, so no board write was tried";
    return { outcomes: [repo, { key: "bot-board", status: "UNMEASURED", detail: why }], board: { kind: "UNMEASURED", why } };
  }
  const { outcome, board } = await boardHalf(human.boardId, login, writer);
  return { outcomes: [repo, outcome], board };
}

export function botReport(outcomes: BotOutcome[]): string[] {
  return outcomes.map(o => `--bot: ${o.key === "bot-repo" ? "repository" : "board"} — ${o.status}: ${o.detail}`);
}

// ── The setup table's step 4 ───────────────────────────────────

export interface BotSetupReading {
  login: string;
  repo: Reading<string>;
  /** READ only from a write this run made: nothing reads a board's writers. */
  board: Reading<true>;
}

export const BOT_BOARD_UNREAD = "GitHub returns a board's collaborators only in the response of a write, so a read-only table cannot say; --bot (on under --setup) asks and reads it back";

export function botRepoState(
  slug: string,
  login: string,
  repo: Reading<string>,
): { kind: "MET"; detail: string } | { kind: "OWED"; command: string } | { kind: "UNMEASURED"; why: string } {
  if (repo.kind === "UNMEASURED") return { kind: "UNMEASURED", why: `${login}'s access to ${slug} could not be read (${repo.why})` };
  if (hasWriteAccess(repo.value)) return { kind: "MET", detail: `${login} has ${repo.value} access to ${slug}` };
  return { kind: "OWED", command: `gh api -X PUT repos/${slug}/collaborators/${login} -f permission=push` };
}

export function botBoardState(board: Reading<true>, login: string): { kind: "MET"; detail: string } | { kind: "UNMEASURED"; why: string } {
  if (board.kind === "READ") return { kind: "MET", detail: `${login} was made a board writer and listed back by this run` };
  return { kind: "UNMEASURED", why: `${login}'s writer access on the board: ${board.why}` };
}
