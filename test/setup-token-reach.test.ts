/**
 * Covers SC-2847 (SPEC-TO-BOARD-PIPELINE-SPEC.md), ADR-047 step 9.
 *
 * Setup checks the board token by what it can reach: it tries the token a
 * person supplies (never the owner's gh login), reads `repository{id}` and
 * makes a board write that changes nothing. The stored secret stays unread, so
 * a token that reaches is listed acknowledged, not read; none supplied is
 * UNMEASURED; a token GitHub refuses is OWED with the replacing command; one
 * that could not be tried is UNMEASURED with its reason.
 */
import { afterEach, describe, expect, test } from "bun:test";

import { PROJECT_TOKEN_SECRET, type HumanStepProbes } from "../lib/scaffold/human-steps";
import { LIVE_SETUP_PROBES, SETUP_STEPS, evaluateSteps, readSetup, setupReport, type SetupContext, type SetupProbes } from "../lib/scaffold/setup-steps";
import { TOKEN_ENV, tokenReachState, tryToken, type GraphQLResponse, type GraphQLTransport } from "../lib/scaffold/setup-token-reach";
import { useNoGhLogin } from "./helpers/no-gh-login";

useNoGhLogin();

const read = <T>(value: T) => ({ kind: "READ", value }) as const;
const TOKEN = "ghp_SECRETVALUE123";
const BOARD = "PVT_kwDOtest";
const SLUG = "o/n";

interface Call {
  token: string;
  query: string;
  variables: Record<string, string>;
}

/** A transport answering each call from `answers` in order; records what it was asked. */
function fake(answers: (GraphQLResponse | Error)[]): { transport: GraphQLTransport; calls: Call[] } {
  const calls: Call[] = [];
  const transport: GraphQLTransport = async (token, query, variables) => {
    calls.push({ token, query, variables });
    const a = answers[calls.length - 1];
    if (a === undefined) throw new Error("the test did not expect another call");
    if (a instanceof Error) throw a;
    return a;
  };
  return { transport, calls };
}
const ok = (data: unknown): GraphQLResponse => ({ status: 200, body: { data } });
const gqlError = (type: string, message: string): GraphQLResponse => ({ status: 200, body: { data: null, errors: [{ type, message }] } });
const repoSeen = ok({ repository: { id: "R_1" } });
const boardSeen = (viewerCanUpdate: boolean) => ok({ node: { id: BOARD, title: "Work board", viewerCanUpdate } });
const written = ok({ updateProjectV2: { projectV2: { id: BOARD } } });

const everything = (r: unknown) => JSON.stringify(r);

describe("SC-2847: with no token supplied the reach is UNMEASURED, and nothing is asked", () => {
  for (const [name, token] of [["undefined", undefined], ["empty", ""], ["blank", "   "]] as const) {
    test(`a ${name} token`, async () => {
      const { transport, calls } = fake([]);
      const r = await tryToken(token, SLUG, BOARD, transport);
      expect(r.kind).toBe("UNMEASURED");
      expect(calls).toEqual([]);
      expect((r as { why: string }).why).toContain(TOKEN_ENV);
      expect(tokenReachState(r, SLUG).kind).toBe("UNMEASURED");
    });
  }
});

describe("SC-2847: a token that reaches the repository and writes the board is acknowledged, not read", () => {
  test("it reads repository id, then writes the board's own title back", async () => {
    const { transport, calls } = fake([repoSeen, boardSeen(true), written]);
    const r = await tryToken(TOKEN, SLUG, BOARD, transport);
    expect(r.kind).toBe("MET");
    expect(calls.map(c => c.token)).toEqual([TOKEN, TOKEN, TOKEN]);
    expect(calls[0].query).toContain("repository(owner:$owner,name:$name){id}");
    expect(calls[0].variables).toEqual({ owner: "o", name: "n" });
    // The write changes nothing: it sets the title the board already read as.
    expect(calls[2].query).toContain("updateProjectV2");
    expect(calls[2].variables).toEqual({ id: BOARD, title: "Work board" });
    const state = tokenReachState(r, SLUG);
    expect(state.kind).toBe("ACKNOWLEDGED");
    expect((state as { note: string }).note).toContain("not read");
  });

  test("the closing line lists the step beside it, and the step is never MET", () => {
    const state = tokenReachState({ kind: "MET", detail: "d" }, SLUG);
    const step = SETUP_STEPS.find(s => s.key === "board-token")!;
    const line = setupReport([{ step, state }]).at(-1)!;
    expect(line).toContain("acknowledged, not read: board-token");
    expect(setupReport([{ step, state }]).join("\n")).toContain("ACKNOWLEDGED, not read:");
  });
});

describe("SC-2847: a token GitHub refuses is OWED with the command that replaces it", () => {
  const owedWith = (r: unknown) => {
    const s = tokenReachState(r as never, SLUG);
    expect(s.kind).toBe("OWED");
    expect((s as { command: string }).command).toStartWith(`gh secret set ${PROJECT_TOKEN_SECRET} -R ${SLUG}`);
    return (s as { command: string }).command;
  };

  test("HTTP 401: the token is rejected", async () => {
    const { transport, calls } = fake([{ status: 401, body: { message: "Bad credentials" } }]);
    const r = await tryToken(TOKEN, SLUG, BOARD, transport);
    expect(owedWith(r)).toContain("401");
    expect(calls.length).toBe(1);
  });

  test("HTTP 403 from an organisation's SAML enforcement is a refusal of the token", async () => {
    const { transport } = fake([{ status: 403, body: { message: "Resource protected by organization SAML enforcement" } }]);
    expect(owedWith(await tryToken(TOKEN, SLUG, BOARD, transport))).toContain("403");
  });

  test("a message-only SAML error inside a 200 is a refusal of the token", async () => {
    const { transport } = fake([{ status: 200, body: { data: null, errors: [{ message: "Resource protected by organization SAML enforcement. You must grant your token access." }] } }]);
    expect(owedWith(await tryToken(TOKEN, SLUG, BOARD, transport))).toContain("SAML");
  });

  test("a NOT_FOUND names the other cause, so a wrong slug or board.id does not read as a bad token", async () => {
    const repo = await tryToken(TOKEN, SLUG, BOARD, fake([ok({ repository: null })]).transport);
    expect(owedWith(repo)).toContain("check the origin remote's slug");
    const board = await tryToken(TOKEN, SLUG, BOARD, fake([repoSeen, ok({ node: null })]).transport);
    expect(owedWith(board)).toContain("check board.id");
  });

  test("the repository does not come back: the token cannot see it, and the board is never asked", async () => {
    const { transport, calls } = fake([gqlError("NOT_FOUND", "Could not resolve to a Repository")]);
    const r = await tryToken(TOKEN, SLUG, BOARD, transport);
    expect(owedWith(r)).toContain("NOT_FOUND");
    expect(owedWith(r)).toContain("check the origin remote's slug");
    expect(calls.length).toBe(1);
  });

  test("a null repository with no error is also not seen", async () => {
    const { transport } = fake([ok({ repository: null })]);
    expect(owedWith(await tryToken(TOKEN, SLUG, BOARD, transport))).toContain("cannot see repository o/n");
  });

  test("viewerCanUpdate false: it cannot write the board, and no write is attempted", async () => {
    const { transport, calls } = fake([repoSeen, boardSeen(false)]);
    const r = await tryToken(TOKEN, SLUG, BOARD, transport);
    expect(owedWith(r)).toContain("cannot write board");
    expect(calls.some(c => c.query.includes("mutation"))).toBe(false);
  });

  test("the board is not visible to the token", async () => {
    const { transport } = fake([repoSeen, ok({ node: null })]);
    expect(owedWith(await tryToken(TOKEN, SLUG, BOARD, transport))).toContain("cannot see board");
  });

  test("the write is refused for its scope", async () => {
    const { transport } = fake([repoSeen, boardSeen(true), gqlError("INSUFFICIENT_SCOPES", "needs project")]);
    expect(owedWith(await tryToken(TOKEN, SLUG, BOARD, transport))).toContain("INSUFFICIENT_SCOPES");
  });
});

describe("SC-2847: a reach that could not be tried is UNMEASURED with its reason, never OWED and never done", () => {
  const cases: [string, (GraphQLResponse | Error)[], string][] = [
    ["a 502", [{ status: 502, body: null }], "HTTP 502"],
    ["no network", [new Error("connect ECONNREFUSED")], "ECONNREFUSED"],
    ["a rate limit", [gqlError("RATE_LIMITED", "API rate limit exceeded")], "rate limit"],
    ["a 403 that is a secondary rate limit, not a refusal of the token", [{ status: 403, body: { message: "You have exceeded a secondary rate limit" } }], "limited the caller"],
    ["an answer with no data", [{ status: 200, body: "not json" }], "no data"],
    ["the board read failing after the repository passed", [repoSeen, { status: 500, body: null }], "HTTP 500"],
    ["a write that errors for another reason", [repoSeen, boardSeen(true), gqlError("INTERNAL", "boom")], "boom"],
    ["a board id that is no project", [repoSeen, ok({ node: {} })], "not a project board"],
  ];
  for (const [name, answers, fragment] of cases) {
    test(name, async () => {
      const { transport } = fake(answers);
      const r = await tryToken(TOKEN, SLUG, BOARD, transport);
      expect(r.kind).toBe("UNMEASURED");
      expect((r as { why: string }).why).toContain(fragment);
      expect(tokenReachState(r, SLUG).kind).toBe("UNMEASURED");
    });
  }

  test("board.id not set: the repository reach is stated and no board call is made", async () => {
    const { transport, calls } = fake([repoSeen]);
    const r = await tryToken(TOKEN, SLUG, null, transport);
    expect(r.kind).toBe("UNMEASURED");
    expect((r as { why: string }).why).toContain("board.id is not set");
    expect(calls.length).toBe(1);
  });

  test("a slug that is no repository is UNMEASURED, and nothing is asked", async () => {
    const { transport, calls } = fake([]);
    expect((await tryToken(TOKEN, "not-a-slug", BOARD, transport)).kind).toBe("UNMEASURED");
    expect(calls).toEqual([]);
  });
});

describe("SC-2847: the token is never printed", () => {
  test("a transport error that echoes it is scrubbed, in every outcome", async () => {
    const outcomes = [
      await tryToken(TOKEN, SLUG, BOARD, fake([new Error(`request with ${TOKEN} failed`)]).transport),
      await tryToken(TOKEN, SLUG, BOARD, fake([repoSeen, new Error(`${TOKEN}`)]).transport),
      await tryToken(TOKEN, SLUG, BOARD, fake([gqlError("NOT_FOUND", `no repo for ${TOKEN}`)]).transport),
      await tryToken(TOKEN, SLUG, BOARD, fake([{ status: 403, body: { message: `token ${TOKEN} blocked by policy` } }]).transport),
    ];
    for (const r of outcomes) {
      expect(everything(r)).not.toContain(TOKEN);
      expect(everything(tokenReachState(r, SLUG))).not.toContain(TOKEN);
    }
    expect(everything(outcomes[0])).toContain("<token>");
  });
});

describe("SC-2847: readSetup tries only a supplied token, only with the secret stored, never the owner's gh login", () => {
  const human = (secret: boolean): HumanStepProbes => ({
    slug: () => read(SLUG),
    boardId: () => read(BOARD),
    secret: async () => read(secret),
    variable: async () => read(null),
    protection: async () => ({ branch: "main", contexts: [], unreadable: undefined }) as never,
  });
  const probes = (secret: boolean, asked: [string, string | null][]): SetupProbes => ({
    human: human(secret),
    run: () => ({ status: 1, stdout: "" }),
    secretNames: async () => read([]),
    trust: () => ({ kind: "UNMEASURED", why: "no record in this test" }),
    tokenReach: async (slug, board) => (asked.push([slug, board]), { kind: "MET", detail: "tried" }),
  });
  const root = process.cwd();
  const stepState = (c: SetupContext) => evaluateSteps(c).find(r => r.step.key === "board-token")!.state;

  test("secret stored: the reach is asked for the repository and board, and is acknowledged", async () => {
    const asked: [string, string | null][] = [];
    const c = await readSetup(root, probes(true, asked));
    expect(asked).toEqual([[SLUG, BOARD]]);
    expect(stepState(c).kind).toBe("ACKNOWLEDGED");
  });

  test("secret absent: nothing is written and the step is OWED the secret", async () => {
    const asked: [string, string | null][] = [];
    const c = await readSetup(root, probes(false, asked));
    expect(asked).toEqual([]);
    expect(stepState(c).kind).toBe("OWED");
  });

  test("tryToken: false asks nothing, so a repository-setting flag never writes the board", async () => {
    const asked: [string, string | null][] = [];
    const c = await readSetup(root, probes(true, asked), { tryToken: false });
    expect(asked).toEqual([]);
    expect(stepState(c).kind).toBe("UNMEASURED");
  });

  test("a SetupContext with no reach reading is UNMEASURED, not done", () => {
    const state = tokenReachState(undefined, SLUG);
    expect(state.kind).toBe("UNMEASURED");
  });

  describe("the live probe", () => {
    const saved = { fetch: globalThis.fetch, own: process.env[TOKEN_ENV], gh: process.env.GH_TOKEN, github: process.env.GITHUB_TOKEN };
    afterEach(() => {
      globalThis.fetch = saved.fetch;
      for (const [k, v] of [[TOKEN_ENV, saved.own], ["GH_TOKEN", saved.gh], ["GITHUB_TOKEN", saved.github]] as const) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    });
    const stubFetch = (auth: string[]) => {
      globalThis.fetch = (async (_url: unknown, init?: { headers?: Record<string, string>; body?: string }) => {
        auth.push(init?.headers?.Authorization ?? "");
        const q = JSON.parse(init?.body ?? "{}").query as string;
        const data = q.includes("mutation") ? { updateProjectV2: { projectV2: { id: BOARD } } } : q.includes("repository") ? { repository: { id: "R" } } : { node: { id: BOARD, title: "T", viewerCanUpdate: true } };
        return new Response(JSON.stringify({ data }), { status: 200 });
      }) as unknown as typeof fetch;
    };

    test("it sends the supplied token and never the owner's gh login", async () => {
      process.env.GH_TOKEN = "owner-gh-login";
      process.env.GITHUB_TOKEN = "owner-github-token";
      process.env[TOKEN_ENV] = TOKEN;
      const auth: string[] = [];
      stubFetch(auth);
      const r = await LIVE_SETUP_PROBES.tokenReach!(SLUG, BOARD);
      expect(r.kind).toBe("MET");
      expect(auth).toEqual([`Bearer ${TOKEN}`, `Bearer ${TOKEN}`, `Bearer ${TOKEN}`]);
    });

    test("with none supplied it makes no call, whatever gh login is present", async () => {
      process.env.GH_TOKEN = "owner-gh-login";
      process.env.GITHUB_TOKEN = "owner-github-token";
      delete process.env[TOKEN_ENV];
      const auth: string[] = [];
      stubFetch(auth);
      const r = await LIVE_SETUP_PROBES.tokenReach!(SLUG, BOARD);
      expect(r.kind).toBe("UNMEASURED");
      expect(auth).toEqual([]);
    });
  });

  test("the whole report ends not-done when the reach is UNMEASURED, and says so beside step 9", () => {
    const step = SETUP_STEPS.find(s => s.key === "board-token")!;
    const lines = setupReport([{ step, state: tokenReachState({ kind: "UNMEASURED", why: "no token was supplied" }, SLUG) }]);
    expect(lines.at(-1)).toStartWith("SETUP: not done");
  });
});
