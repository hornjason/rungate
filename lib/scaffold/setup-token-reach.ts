/**
 * Setup step 9: the board token, checked by what it can reach — ADR-047, SC-2847.
 *
 * GitHub never returns a secret's value, so setup cannot read the stored
 * `RUNGATE_PROJECT_TOKEN`. What it can do is try a token a person hands it,
 * through the `RUNGATE_PROJECT_TOKEN` variable of the run's own environment:
 * never the owner's `gh` login, which can see everything the board token
 * cannot and would answer "reaches" for a token that does not.
 *
 * Given one it asks two things, in this order:
 *
 * 1. `repository{id}` for the consumer's own repository — can it see it;
 * 2. a board write that changes nothing — `updateProjectV2` setting the title
 *    the board already has, after `viewerCanUpdate` says the write is allowed.
 *
 * A refusal GitHub gives about the token itself (HTTP 401, NOT_FOUND,
 * FORBIDDEN, INSUFFICIENT_SCOPES, `viewerCanUpdate` false) is OWED with the
 * command that replaces the secret. Anything else — no network, a 5xx, a
 * timeout, a board id that is not set — is UNMEASURED with its reason: a
 * question that was not answered is never a token that failed it, and never a
 * token that passed. The token is never printed.
 *
 * The stored secret itself stays unread, so a token that reaches is listed
 * ACKNOWLEDGED, not read — the stored secret is taken to be the token tried —
 * and never MET.
 */
import { parseOwnerRepo } from "../github";
import { PROJECT_TOKEN_SECRET, projectTokenCommand, timed } from "./human-steps";
import type { StepState } from "./setup-steps";

/** The environment variable a person supplies the token to setup in. */
export const TOKEN_ENV = PROJECT_TOKEN_SECRET;

export type TokenReach =
  | { kind: "MET"; detail: string }
  /** GitHub refused the token itself; `why` is what it refused. */
  | { kind: "OWED"; why: string }
  | { kind: "UNMEASURED"; why: string };

export interface GraphQLResponse {
  status: number;
  body: unknown;
}
/** One GraphQL call with `token`. Rejects when no answer came. */
export type GraphQLTransport = (token: string, query: string, variables: Record<string, string>) => Promise<GraphQLResponse>;

export const GRAPHQL_URL = "https://api.github.com/graphql";

export const liveTransport: GraphQLTransport = async (token, query, variables) => {
  const res = await timed(
    fetch(GRAPHQL_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", "User-Agent": "rungate-setup" },
      body: JSON.stringify({ query, variables }),
    }),
    "the GraphQL call",
  );
  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    // a body that is not JSON is classified by its status
  }
  return { status: res.status, body };
};

const REPOSITORY_QUERY = "query($owner:String!,$name:String!){repository(owner:$owner,name:$name){id}}";
const BOARD_QUERY = "query($id:ID!){node(id:$id){... on ProjectV2{id title viewerCanUpdate}}}";
// The title it already has: a write that changes nothing.
const BOARD_WRITE = "mutation($id:ID!,$title:String!){updateProjectV2(input:{projectId:$id,title:$title}){projectV2{id}}}";

/** Error types that are GitHub saying this token may not do the thing. */
const REFUSAL_TYPES = new Set(["NOT_FOUND", "FORBIDDEN", "INSUFFICIENT_SCOPES"]);

/** A 403 that is GitHub limiting the caller, not refusing the token. */
const RATE_LIMIT_WORDS = /rate limit|abuse|secondary/i;
/** Messages with no error type that are an organisation refusing this token (SAML enforcement, token policy). */
const POLICY_WORDS = /saml|single sign-on|\bsso\b|personal access token.*(polic|forbidden|not allowed)/i;

type Answer = { data: Record<string, unknown> } | { owed: string } | { unmeasured: string };

interface GqlError {
  type?: string;
  message?: string;
}

/** Turn one response into data, a refusal of the token, or a question left unanswered. Never throws. */
function classify(r: GraphQLResponse, what: string): Answer {
  if (r.status === 401) return { owed: `GitHub rejected the token (HTTP 401) when asked ${what}` };
  const body = r.body as { data?: unknown; errors?: unknown; message?: unknown } | null;
  if (r.status === 403) {
    // A 403 is either GitHub limiting the caller (nothing was learned about the token) or refusing the
    // token itself (an organisation's SAML or token policy): only the first is a question left open.
    const message = typeof body?.message === "string" ? body.message : "";
    if (RATE_LIMIT_WORDS.test(message)) return { unmeasured: `${what}: GitHub limited the caller (HTTP 403${message ? `: ${message}` : ""})` };
    return { owed: `GitHub refused the token (HTTP 403${message ? `: ${message}` : ""}) when asked ${what}` };
  }
  if (r.status !== 200) return { unmeasured: `${what}: GitHub answered HTTP ${r.status}` };
  const errors = Array.isArray(body?.errors) ? (body.errors as GqlError[]) : [];
  const data = body?.data !== null && typeof body?.data === "object" ? (body.data as Record<string, unknown>) : null;
  const refused = errors.find(e => (e.type !== undefined && REFUSAL_TYPES.has(e.type)) || (e.message !== undefined && POLICY_WORDS.test(e.message)));
  if (refused) {
    // NOT_FOUND is also what a wrong slug or board.id answers for a token that is fine.
    const other = refused.type === "NOT_FOUND" ? " (or the slug or board.id is wrong: check the origin remote's slug and board.id before replacing the token)" : "";
    return { owed: `${what}: ${refused.type}${refused.message ? ` — ${refused.message}` : ""}${other}` };
  }
  if (errors.length > 0) return { unmeasured: `${what}: ${errors.map(e => e.message ?? e.type ?? "an error").join("; ")}` };
  if (data === null) return { unmeasured: `${what}: GitHub's answer had no data` };
  return { data };
}

const scrub = (text: string, token: string) => (token === "" ? text : text.split(token).join("<token>"));

/**
 * Try `token` against `slug` and the board `boardId`. Never throws, and no
 * returned text holds the token.
 */
export async function tryToken(
  token: string | undefined,
  slug: string,
  boardId: string | null,
  transport: GraphQLTransport = liveTransport,
): Promise<TokenReach> {
  if (token === undefined || token.trim() === "") {
    return {
      kind: "UNMEASURED",
      why:
        `no token was supplied, so what ${PROJECT_TOKEN_SECRET} reaches was not tried (GitHub returns no secret's value, ` +
        `and setup never uses the owner's gh login for it): set ${TOKEN_ENV} in this run's environment to try one`,
    };
  }
  const t = token.trim();
  try {
    let owner: string;
    let name: string;
    try {
      ({ owner, repo: name } = parseOwnerRepo(slug));
    } catch (e) {
      return { kind: "UNMEASURED", why: (e as Error).message };
    }
    const call = async (query: string, variables: Record<string, string>, what: string): Promise<Answer> => {
      try {
        return classify(await transport(t, query, variables), what);
      } catch (e) {
        return { unmeasured: scrub(`${what}: ${(e as Error)?.message ?? e}`, t) };
      }
    };
    const unwrap = (a: Answer): TokenReach | { data: Record<string, unknown> } =>
      "owed" in a ? { kind: "OWED", why: scrub(a.owed, t) } : "unmeasured" in a ? { kind: "UNMEASURED", why: scrub(a.unmeasured, t) } : a;

    const repoAnswer = unwrap(await call(REPOSITORY_QUERY, { owner, name }, `for repository ${slug}`));
    if ("kind" in repoAnswer) return repoAnswer;
    const repository = repoAnswer.data.repository as { id?: unknown } | null | undefined;
    if (typeof repository?.id !== "string") return { kind: "OWED", why: `the token cannot see repository ${slug} (or it does not exist: check the origin remote's slug before replacing the token)` };

    if (boardId === null) {
      return { kind: "UNMEASURED", why: `the token reaches ${slug}, but board.id is not set, so no board write was tried` };
    }
    const boardAnswer = unwrap(await call(BOARD_QUERY, { id: boardId }, `for board ${boardId}`));
    if ("kind" in boardAnswer) return boardAnswer;
    const board = boardAnswer.data.node as { id?: unknown; title?: unknown; viewerCanUpdate?: unknown } | null | undefined;
    if (board === null || board === undefined) return { kind: "OWED", why: `the token cannot see board ${boardId} (or no such board exists: check board.id in the config before replacing the token)` };
    if (typeof board.title !== "string" || board.viewerCanUpdate === undefined) {
      return { kind: "UNMEASURED", why: `${boardId} is not a project board GitHub would describe (no title or viewerCanUpdate came back)` };
    }
    if (board.viewerCanUpdate !== true) return { kind: "OWED", why: `the token cannot write board ${boardId} (viewerCanUpdate is false)` };

    const writeAnswer = unwrap(await call(BOARD_WRITE, { id: boardId, title: board.title }, `writing board ${boardId}`));
    if ("kind" in writeAnswer) return writeAnswer;
    return { kind: "MET", detail: `the token supplied reaches repository ${slug} and wrote board ${boardId} with its own title, unchanged` };
  } catch (e) {
    return { kind: "UNMEASURED", why: scrub(`the reach could not be tried: ${(e as Error)?.message ?? e}`, t) };
  }
}

/**
 * The state of step 9 once the stored secret is known to be present. `reach`
 * `undefined` means no reading was taken at all.
 */
export function tokenReachState(reach: TokenReach | undefined, slug: string): StepState {
  if (reach === undefined) return { kind: "UNMEASURED", why: `what ${PROJECT_TOKEN_SECRET} reaches was not tried: no reading was taken` };
  switch (reach.kind) {
    case "UNMEASURED":
      return { kind: "UNMEASURED", why: reach.why };
    case "OWED":
      return {
        kind: "OWED",
        command: `${projectTokenCommand(slug)}   # ${reach.why}; a token that can see ${slug} and write the project board`,
      };
    case "MET":
      return {
        kind: "ACKNOWLEDGED",
        note: `${reach.detail}; the stored ${PROJECT_TOKEN_SECRET} itself is not read (GitHub returns no secret's value), so it is taken to be this token`,
      };
  }
}
