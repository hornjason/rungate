/**
 * `scripts/board-snapshot.ts` — the live source behind the `milestones`
 * reading (item **B1** of the ladder in `project-state.json`).
 *
 * ## These assert on the CALLS, not only on the exit code
 *
 * The same reason `test/plan-spec.test.ts` does. A producer that fetched
 * the board and then decided the spec was unsound would exit non-zero
 * having already spent the request, and nothing reading an exit code can
 * tell that apart from a refusal that stopped before it. Every refusal
 * below that is supposed to happen BEFORE the API also asserts the spy saw
 * nothing — `.claude/rules/checks-must-be-able-to-fail.md`, *green on the
 * exit code, witnessing the wrong mechanism*.
 *
 * ## And on the handoff, which is where a two-file design goes wrong
 *
 * The producer and the reader are separate files precisely so the reader
 * can stay import-free for its mutation battery, and two files agreeing
 * about a JSON shape by convention is the three-copy defect in miniature.
 * So the last case runs the producer's real output through the reader's
 * real parser and asserts a board comes out.
 *
 * ## And the budget, which is `GIT_TIMEOUT_MS` plus room (#4701)
 *
 * Most cases run the producer with no git runner, so every run asks git about
 * the real checkout: an issue naming no criterion the fixture spec knows reads
 * every spec at origin/main and at the merge base and checks every ADR, about
 * 100 git processes a run, and a case that runs the producer four times spawns
 * about 400. On a loaded machine that passes bun's 5,000 ms default, and a
 * correct case is killed. Each layer must strictly outlive the one inside it
 * (#550): the inner layer is one git call's own bound, `GIT_TIMEOUT_MS`, so the
 * file's budget is that bound plus 30 s for the rest of the run.
 * `test/board-snapshot-case-budget.test.ts` runs the slowest case with its
 * first git call taking 6 s.
 */
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { Octokit } from "@octokit/rest";
import { spawnSync } from "child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  GIT_TIMEOUT_MS,
  gitEnv,
  gitTimeoutFor,
  LIVE_GIT,
  REFUSAL_EXIT,
  main as boardSnapshotMain,
  readDeclaredWork,
  readFailure,
  plannedByUnmergedAdr,
  criteriaOnMainOnly,
  type BoardSnapshotGitHub,
  type GitSpawn,
  type ProducedSnapshot,
  unreadPlanNamesOpenIssue,
} from "../scripts/board-snapshot";
import { listMilestones } from "../lib/github";
import type { GitRunner } from "../lib/spec-source";
import {
  GIT_AMBIENT_CONFIG_PREFIX,
  GIT_EXEC_VARS,
  GIT_LOCATION_VARS,
  gitIsolatedEnv,
  withoutAmbientGitOverrides,
} from "../lib/git-isolation";
import type { LiveIssue, ProjectFieldReading } from "../lib/live-issues";
import { CONSUMER_LABEL, verdictMarker, type IssueComment } from "../lib/consumer-triage";
import { NAMES_NONE } from "../lib/board-mirror";
import { oneScMentionPattern } from "../lib/sc-ids";
import { PRODUCE_TIMEOUT_MS, READINGS, readSnapshotText, takeReading, takeReadings, type BoardSnapshot } from "../scripts/board-conformance";

setDefaultTimeout(GIT_TIMEOUT_MS + 30_000);

const ROOT = join(import.meta.dir, "..");
const SOURCE = readFileSync(join(ROOT, "scripts/board-snapshot.ts"), "utf-8");

type Live = { number: number; title: string; description: string | null };

interface SpyOptions {
  /** What `readIssues` returns. Default: none, so the issue reading is empty. */
  issues?: LiveIssue[];
  /** What `listMilestones` throws instead of answering. */
  throws?: Error;
  /** What `readIssues` throws instead of answering. */
  issuesThrow?: Error;
  /**
   * What `readStates` answers, by number. A number ASKED about and absent
   * from this map names no issue at all — which is the distinction #1704
   * turns on, so it is spelled as absence here too rather than as a state.
   */
  states?: Record<number, string>;
  /** What `readStates` throws instead of answering. */
  statesThrow?: Error;
  /**
   * What `readFieldValues` answers per issue number — B4. A number ASKED
   * about and absent from this map is `off-board`: the issue is on no item
   * of this project, which is a MEASURED fact and not a failure to look.
   */
  fields?: Record<number, ProjectFieldReading>;
  /** What `readFieldValues` throws instead of answering. */
  fieldsThrow?: Error;
  /** What `readFieldIdentity` resolves the configured field id to. */
  identity?: { name: string; projectId: string };
  /** What `readFieldIdentity` throws instead of answering. */
  identityThrow?: Error;
  /** SC-2783: each issue's comments. Given, the spy can read comments; absent, it cannot. */
  comments?: Record<number, IssueComment[]>;
  /** SC-2783: what `readComments` throws instead of answering. */
  commentsThrow?: Error;
  /** #3998: the issues the running pull request closes. Given, the spy can read them; absent, it cannot. */
  closing?: number[];
  /** #3998: what `readClosingReferences` throws instead of answering. */
  closingThrow?: Error;
}

/** One live issue, with the fields a case is not asserting on defaulted. */
const iss = (o: Partial<LiveIssue> & { number: number }): LiveIssue => ({
  state: "OPEN",
  milestone: null,
  blockedBy: [],
  labels: [],
  // Defaulted to the EMPTY states, not to text naming a criterion: a case
  // that does not pass a body is a case about something else, and an issue
  // with no body names nothing (SC-2616).
  title: `issue ${o.number}`,
  body: null,
  ...o,
});

/** Records whether the API was reached at all, and with what. */
function spy(live: Live[] = [], throwsOrOpts?: Error | SpyOptions) {
  const o: SpyOptions =
    throwsOrOpts instanceof Error ? { throws: throwsOrOpts } : (throwsOrOpts ?? {});
  const calls: string[] = [];
  /** Every number list `readStates` was handed, one entry per call. */
  const asked: number[][] = [];
  /** The same, for `readFieldValues` — B4. */
  const askedFields: number[][] = [];
  const gh: BoardSnapshotGitHub = {
    createClient: (() => {
      calls.push("createClient");
      return {} as never;
    }) as unknown as BoardSnapshotGitHub["createClient"],
    listMilestones: (async (_c: unknown, repo: string) => {
      calls.push(`listMilestones ${repo}`);
      if (o.throws) throw o.throws;
      return live;
    }) as unknown as BoardSnapshotGitHub["listMilestones"],
    readIssues: async (repo: string) => {
      calls.push(`readIssues ${repo}`);
      if (o.issuesThrow) throw o.issuesThrow;
      return o.issues ?? [];
    },
    readStates: async (repo: string, numbers: readonly number[]) => {
      // The numbers go into the record so a case can assert WHICH ones were
      // asked about. A call count cannot tell a targeted read from one that
      // handed over every number on the board.
      asked.push([...numbers]);
      calls.push(`readStates ${repo} ${[...numbers].sort((a, b) => a - b).join(",")}`);
      if (o.statesThrow) throw o.statesThrow;
      const out = new Map<number, string>();
      for (const n of numbers) {
        const state = o.states?.[n];
        if (state !== undefined) out.set(n, state);
      }
      return out;
    },
    readFieldIdentity: async (fieldId: string) => {
      calls.push(`readFieldIdentity ${fieldId}`);
      if (o.identityThrow) throw o.identityThrow;
      return o.identity ?? { name: "Criteria", projectId: BOARD.id };
    },
    readFieldValues: async (repo: string, numbers: readonly number[], projectId: string, field: string) => {
      askedFields.push([...numbers]);
      calls.push(`readFieldValues ${repo} ${projectId} ${field} ${[...numbers].sort((a, b) => a - b).join(",")}`);
      if (o.fieldsThrow) throw o.fieldsThrow;
      const out = new Map<number, ProjectFieldReading>();
      for (const n of numbers) out.set(n, o.fields?.[n] ?? { kind: "off-board" });
      return out;
    },
    ...(o.comments !== undefined || o.commentsThrow !== undefined
      ? {
          readComments: async (_repo: string, n: number) => {
            calls.push(`readComments ${n}`);
            if (o.commentsThrow) throw o.commentsThrow;
            return o.comments?.[n] ?? [];
          },
        }
      : {}),
    ...(o.closing !== undefined || o.closingThrow !== undefined
      ? {
          readClosingReferences: async (repo: string, pr: number) => {
            calls.push(`readClosingReferences ${repo} ${pr}`);
            if (o.closingThrow) throw o.closingThrow;
            return o.closing ?? [];
          },
        }
      : {}),
  };
  return { gh, calls, asked, askedFields };
}

/**
 * A spec with two phases, three criteria, and the heading text the
 * milestone titles are derived from.
 *
 * Unequal phase sizes on purpose: the reading counts criteria, and a
 * fixture with one criterion per phase cannot tell the two denominators
 * apart.
 */
const SPEC = `---
doc-type: spec
testable: true
governs: a fixture
---

# A fixture spec

## Success Criteria

- [ ] SC-9001: the first thing
- [ ] SC-9002: the second thing
- [ ] SC-9003: the third thing

### Phase placement — every criterion has exactly one home

| Placement | Criteria |
|---|---|
| **Phase 0** | SC-9001, SC-9002 |
| **Phase 1** | SC-9003 |

### Phase 0 — the first one

### Phase 1 — the second one
`;

const BODY = (ids: string[]) =>
  `${ids.length} criteria: ${ids.join(", ")}\n\nDerived from the spec's Phase placement table by \`rungate plan-spec\`. Edit the table, not this.`;

/** Both phases already on the board exactly as the table derives them. */
const CONFORMANT_LIVE: Live[] = [
  { number: 1, title: "Fix Phase 0 — the first one", description: BODY(["SC-9001", "SC-9002"]) },
  { number: 2, title: "Fix Phase 1 — the second one", description: BODY(["SC-9003"]) },
];

async function withSpec<T>(content: string, fn: (dir: string, specPath: string) => Promise<T>): Promise<T> {
  // `await`, not a bare `try/finally` around a promise — the first version
  // deleted the directory before the callback had run and six cases failed
  // on a spec that was no longer there.
  const dir = mkdtempSync(join(tmpdir(), "board-snapshot-"));
  try {
    const at = join(dir, "FIXTURE-SPEC.md");
    writeFileSync(at, content);
    return await fn(dir, at);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * A project root carrying a rungate config, for the B4 cases.
 *
 * The producer resolves the project board out of `.claude/rungate/config.json`
 * under `--project-root`. Writing a real one into the scratch tree exercises
 * the real loader; the cases that want NO board simply pass a root without it,
 * which is also the state of every consumer that has not configured one.
 */
function writeBoardConfig(dir: string, board: unknown): void {
  mkdirSync(join(dir, ".claude", "rungate"), { recursive: true });
  writeFileSync(join(dir, ".claude", "rungate", "config.json"), JSON.stringify({ project: "fixture", board }));
}

/** The shape `.claude/rungate/config.json` carries on this repository. */
const BOARD = { owner: "hornjason", number: 3, id: "PVT_board", fields: { Criteria: "PVTF_criteria" } };

/**
 * Run the producer and capture what it printed.
 *
 * stdout is the only output it has. It writes no file by design: a
 * snapshot somebody can commit is one that goes stale, and SC-2619 of
 * `specs/SPEC-TO-BOARD-PIPELINE-SPEC.md` refuses a step reading a board
 * state that was assembled earlier by somebody else.
 */
const capture = async (argv: string[], gh: BoardSnapshotGitHub): Promise<{ code: number; text: string }> => {
  const chunks: string[] = [];
  const write = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((s: string) => {
    chunks.push(s);
    return true;
  }) as typeof process.stdout.write;
  try {
    return { code: await boardSnapshotMain(argv, gh), text: chunks.join("") };
  } finally {
    process.stdout.write = write;
  }
};

const emitted = async (argv: string[], gh: BoardSnapshotGitHub): Promise<ProducedSnapshot> => {
  const { code, text } = await capture(argv, gh);
  expect(code, "the producer refused a case that is supposed to succeed").toBe(0);
  return JSON.parse(text) as ProducedSnapshot;
};

describe("what it produces", () => {
  test("a phase whose milestone the board already carries is `unchanged`, and a missing one is `create`", async () => {
    await withSpec(SPEC, async (dir, at) => {
      // One of the two live, so the SAME run reports both verdicts. A
      // fixture where every phase lands on one verdict cannot show that
      // the producer reads the board rather than asserting a constant.
      const { gh } = spy([CONFORMANT_LIVE[0]!]);
      const snap = await emitted([at, "--prefix", "Fix", "--repo", "o/n"], gh);
      expect(snap.phases).toEqual([
        { phase: 0, criteria: ["SC-9001", "SC-9002"], milestoneState: "unchanged" },
        { phase: 1, criteria: ["SC-9003"], milestoneState: "create" },
      ]);
    });
  });

  test("a milestone whose criteria list has drifted is `update`, not `unchanged`", async () => {
    await withSpec(SPEC, async (dir, at) => {
      const stale: Live[] = [
        { ...CONFORMANT_LIVE[0]!, description: BODY(["SC-9001"]) },
        CONFORMANT_LIVE[1]!,
      ];
      const { gh } = spy(stale);
      const snap = await emitted([at, "--prefix", "Fix", "--repo", "o/n"], gh);
      expect(snap.phases.find(p => p.phase === 0)?.milestoneState).toBe("update");
      // The control: the phase whose body did not drift is still unchanged,
      // so the `update` above is the drift and not the whole run going red.
      expect(snap.phases.find(p => p.phase === 1)?.milestoneState).toBe("unchanged");
    });
  });

  test("the CRITERION population is empty when there is no board to read it from", async () => {
    // This said "because B2 has not wired it" until B2 wired it. The
    // assertion is unchanged and the REASON is not: emitting partial
    // criterion data makes `criterion-coverage` report SHORT — a number
    // nobody measured — where empty makes it UNMEASURED. What has moved is
    // that the population is now empty because this run has no board and
    // no `--project-root`, not because the producer cannot build one. The
    // cases that prove it CAN are in `the criterion population (B2)`.
    //
    // `--project-root` is the scratch directory, which has no board config.
    // Without it the producer read the config of whatever tree ran the suite
    // — this repository, which HAS a board — and the case held only because
    // the stub returned no engine issue. #2645 made an empty family emit a
    // population, which is how that came to light.
    await withSpec(SPEC, async (dir, at) => {
      const { gh } = spy(CONFORMANT_LIVE);
      const snap = await emitted([at, "--prefix", "Fix", "--repo", "o/n", "--project-root", dir], gh);
      expect(snap.criteria).toEqual([]);
    });
  });

  test("it writes no file — the snapshot is stdout and nothing else", async () => {
    // A producer with an --out flag invites a committed snapshot, and a
    // committed snapshot is a board state that was true once. SC-2619
    // refuses a step that reads one. Asserted on the SOURCE, because a
    // behavioural case cannot show that a file was not written somewhere
    // the case never looked.
    expect(SOURCE, "the producer writes a file").not.toContain("writeFileSync");
    expect(SOURCE, "the producer takes an output path").not.toContain("--out");
  });
});

/**
 * The issue population (item **B3**).
 *
 * The thing every case here is really guarding is the circularity the
 * `milestones` reading already walked into once: if the set of engine
 * issues were defined as *the ones carrying the `engine` label*, then
 * `queue-label` is 100% by construction and `blocked-by-edges` is measured
 * over whatever subset happens to be labelled. Membership is the MILESTONE
 * and the predicates are the edges and the label, so each can fail.
 */
describe("the issue population (B3)", () => {
  const IN_PHASE_0 = "Fix Phase 0 — the first one";
  const IN_PHASE_1 = "Fix Phase 1 — the second one";

  test("membership is the prefixed phase milestone — not the label, and not the edges", async () => {
    await withSpec(SPEC, async (dir, at) => {
      const { gh } = spy(CONFORMANT_LIVE, {
        issues: [
          iss({ number: 10, milestone: IN_PHASE_0 }),
          iss({ number: 11, milestone: IN_PHASE_1, labels: ["engine"] }),
          // Each of the next three is a near miss, and each is OUT:
          iss({ number: 12, milestone: null, labels: ["engine"] }), // labelled, no milestone
          iss({ number: 13, milestone: "Other Phase 1 — somebody else's" }), // wrong prefix
          iss({ number: 14, milestone: "Fix the flaky test" }), // right prefix, no phase
          // Round 2 of #1703: a LONGER family name beginning with this
          // one. A bare `startsWith("Fix")` admits it.
          iss({ number: 15, milestone: "Fixture Phase 2 — a longer family" })
        ],
      });
      const snap = await emitted([at, "--prefix", "Fix", "--repo", "o/n"], gh);
      expect(snap.issues.map(i => i.number)).toEqual([10, 11]);
    });
  });

  // #2433: `rootReady` marked the lowest phase, the one place an engine
  // issue could sit with no edge. ADR-021 made phase a sort order, so no
  // reading needs it and the snapshot no longer carries it.
  test("#2433: the snapshot carries no rootReady — phase is not a gate", async () => {
    await withSpec(SPEC, async (dir, at) => {
      const { gh } = spy(CONFORMANT_LIVE, {
        issues: [iss({ number: 11, milestone: IN_PHASE_1 }), iss({ number: 10, milestone: IN_PHASE_0 })],
      });
      const snap = await emitted([at, "--prefix", "Fix", "--repo", "o/n"], gh);
      for (const i of snap.issues) expect("rootReady" in i).toBe(false);
    });
  });

  test("blockedBy and labels come through as read", async () => {
    await withSpec(SPEC, async (dir, at) => {
      const { gh } = spy(CONFORMANT_LIVE, {
        issues: [
          iss({ number: 10, milestone: IN_PHASE_0, labels: ["engine", "bug"] }),
          iss({ number: 11, milestone: IN_PHASE_1, blockedBy: [10] }),
        ],
      });
      const snap = await emitted([at, "--prefix", "Fix", "--repo", "o/n"], gh);
      expect(snap.issues.find(i => i.number === 10)?.labels).toEqual(["engine", "bug"]);
      expect(snap.issues.find(i => i.number === 11)?.blockedBy).toEqual([10]);
      // The control for `labels`: an unlabelled issue reports an EMPTY
      // list and not the other one's. A producer returning a constant
      // would satisfy the assertion above.
      expect(snap.issues.find(i => i.number === 11)?.labels).toEqual([]);
    });
  });

  test("a project with NO board emits no criteriaField key at all", async () => {
    // The key's ABSENCE is the signal `board-conformance` reads to report
    // `criteria-field` UNMEASURED. Writing `criteriaField: null` here would
    // make it say `0 of N — N short` about a Projects v2 column nothing
    // queried.
    //
    // `--project-root` is the scratch tree and pinning it is the point: B4
    // taught this producer to read the column when a board IS configured,
    // and without the pin the root is the repository's own checkout, where
    // one is. The case would then be asserting "the fixture's project id
    // does not match the repo's", which is true and is not what it says.
    await withSpec(SPEC, async (dir, at) => {
      const { gh } = spy(CONFORMANT_LIVE, { issues: [iss({ number: 10, milestone: IN_PHASE_0 })] });
      const { text } = await capture([at, "--prefix", "Fix", "--repo", "o/n", "--project-root", dir], gh);
      expect(text, "the producer emitted a Criteria column it never queried").not.toContain("criteriaField");
    });
  });
});

describe("the refusals, and whether the API was reached", () => {
  test("an unsound placement table refuses BEFORE any request", async () => {
    // A criterion the table never places makes the denominator wrong in
    // the quiet direction: the reading would go met while the criteria
    // with no home are not in it at all.
    const unplaced = SPEC.replace("| **Phase 1** | SC-9003 |\n", "");
    await withSpec(unplaced, async (_dir, at) => {
      const { gh, calls } = spy(CONFORMANT_LIVE);
      expect(await boardSnapshotMain([at, "--prefix", "Fix", "--repo", "o/n"], gh)).toBe(REFUSAL_EXIT);
      expect(calls, "it fetched the board and then decided the spec was unsound").toEqual([]);
    });

    // The control: one row restored, same everything else, and it runs.
    await withSpec(SPEC, async (_dir, at) => {
      const { gh, calls } = spy(CONFORMANT_LIVE);
      expect(await boardSnapshotMain([at, "--prefix", "Fix", "--repo", "o/n"], gh)).toBe(0);
      // The names, not a count. A count drifts silently every time the
      // producer gains a call, and then the control is passing on a
      // number nobody re-derived.
      expect(calls, "the control never reached the API either, so the case above proves nothing").toEqual([
        "createClient",
        "listMilestones o/n",
        "readIssues o/n",
      ]);
    });
  });

  test("a criterion placed twice refuses — a doubled row counts one criterion as two homes", async () => {
    const doubled = SPEC.replace("| **Phase 1** | SC-9003 |", "| **Phase 1** | SC-9003, SC-9001 |");
    await withSpec(doubled, async (_dir, at) => {
      const { gh, calls } = spy(CONFORMANT_LIVE);
      expect(await boardSnapshotMain([at, "--prefix", "Fix", "--repo", "o/n"], gh)).toBe(REFUSAL_EXIT);
      expect(calls).toEqual([]);
    });
  });

  test("a spec with no placement table is UNMEASURED, not a spec with no phases", async () => {
    const none = SPEC.slice(0, SPEC.indexOf("### Phase placement"));
    await withSpec(none, async (_dir, at) => {
      const { gh, calls } = spy(CONFORMANT_LIVE);
      expect(await boardSnapshotMain([at, "--prefix", "Fix", "--repo", "o/n"], gh)).toBe(REFUSAL_EXIT);
      expect(calls).toEqual([]);
    });
  });

  test("an API that cannot be reached is UNMEASURED, never a repository with no milestones", async () => {
    // `.claude/rules/config-access.md`, Silent Default Substitution. An
    // empty milestone list and a failed request render identically once
    // the error is swallowed, and one of them says every phase needs
    // creating.
    await withSpec(SPEC, async (_dir, at) => {
      const { gh } = spy([], new Error("502 from the API"));
      expect(await boardSnapshotMain([at, "--prefix", "Fix", "--repo", "o/n"], gh)).toBe(REFUSAL_EXIT);
    });

    // And the control that makes it a real distinction: a repository that
    // genuinely has no milestones is a READABLE board, every phase short.
    await withSpec(SPEC, async (dir, at) => {
      const { gh } = spy([]);
      const snap = await emitted([at, "--prefix", "Fix", "--repo", "o/n"], gh);
      expect(snap.phases.map(p => p.milestoneState)).toEqual(["create", "create"]);
    });
  });

  // #4592: Octokit words a 5xx by its response body and an unanswered request as
  // `Unable to connect…`; neither carries a status. The producer writes it.
  test("#4592: Octokit's own failures on the milestones read lead with the status, or with no HTTP response", async () => {
    const answers: { why: string; handler: () => Response | null; line: string }[] = [
      { why: "a 502 HTML page", handler: () => new Response("<html>\n  <body>Bad Gateway</body>\n</html>\n", { status: 502 }), line: "milestones: HTTP 502: <html> <body>Bad Gateway</body> </html>. That is" },
      { why: "a 500 JSON body", handler: () => Response.json({ message: "Server Error" }, { status: 500 }), line: "milestones: HTTP 500: Server Error. That is" },
      { why: "a 503 with no body", handler: () => new Response(null, { status: 503 }), line: "milestones: HTTP 503. That is" },
      { why: "nothing listening", handler: () => null, line: "milestones: no HTTP response: " },
    ];
    for (const a of answers) {
      let baseUrl = "http://127.0.0.1:1";
      const server = a.handler()
        ? Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: a.handler as () => Response })
        : null;
      if (server) baseUrl = `http://127.0.0.1:${server.port}`;
      const said: string[] = [];
      const err = console.error;
      try {
        await withSpec(SPEC, async (_dir, at) => {
          const { gh } = spy([]);
          const real: BoardSnapshotGitHub = {
            ...gh,
            createClient: (() => new Octokit({ auth: "x", baseUrl, request: { retries: 0 } })) as unknown as BoardSnapshotGitHub["createClient"],
            listMilestones,
          };
          console.error = (...m: unknown[]) => void said.push(m.join(" "));
          expect(await boardSnapshotMain([at, "--prefix", "Fix", "--repo", "o/n"], real), a.why).toBe(REFUSAL_EXIT);
        });
      } finally {
        console.error = err;
        server?.stop(true);
      }
      expect(said.join("\n"), a.why).toContain(a.line);
    }
  });

  test("#4592: readFailure leaves status-less errors alone and words a status-carrying one on one line", () => {
    const rate = "gh: API rate limit exceeded for 192.0.2.1. (HTTP 403)";
    expect(readFailure(new Error(rate))).toBe(rate);
    const login = "To get started with GitHub CLI, please run:\n  gh auth login";
    expect(readFailure(new Error(login)), "gh's multi-line text, as it is").toBe(login);
    const withStatus = (m: string, status: number, response?: object) =>
      Object.assign(new Error(m), { status, ...(response ? { response } : {}) });
    expect(readFailure(withStatus("HTTP 403: Resource not accessible", 403, {})), "no second status").toBe("HTTP 403: Resource not accessible");
    expect(readFailure(withStatus("x".repeat(500), 500, {}))).toBe(`HTTP 500: ${"x".repeat(200)}`);
    expect(readFailure(withStatus("", 503, {}))).toBe("HTTP 503");
    expect(readFailure(withStatus("Unable to connect.", 500))).toBe("no HTTP response: Unable to connect.");
    expect(readFailure("a thrown string")).toBe("a thrown string");
    expect(readFailure(Object.assign(new Error("GraphQL: bad field"), { status: undefined })), "no numeric status").toBe("GraphQL: bad field");
  });

  test("the arguments it cannot run without refuse, and none of them reaches the API", async () => {
    await withSpec(SPEC, async (_dir, at) => {
      // `--project-root _dir` on every case, and _dir carries no config.
      // Without it the root is the SUITE's cwd — this repository — whose
      // config now sets `board.engineSpec` and `board.milestonePrefix`
      // (#1718), so the first two cases would resolve real values and stop
      // refusing while still reporting a pass. The control that this is not
      // merely a narrower root is the case below, which uses the same
      // directory WITH a config and runs.
      const cases: { why: string; argv: string[] }[] = [
        { why: "no spec, and no board.engineSpec", argv: ["--prefix", "Fix", "--repo", "o/n", "--project-root", _dir] },
        { why: "no --prefix, and no board.milestonePrefix", argv: [at, "--repo", "o/n", "--project-root", _dir] },
        {
          why: "no spec on disk",
          argv: [join(_dir, "absent.md"), "--prefix", "Fix", "--repo", "o/n", "--project-root", _dir],
        },
      ];
      for (const c of cases) {
        const { gh, calls } = spy(CONFORMANT_LIVE);
        expect(await boardSnapshotMain(c.argv, gh), `${c.why} did not refuse`).toBe(REFUSAL_EXIT);
        expect(calls, `${c.why} still reached the API`).toEqual([]);
      }
    });
  });
});

/**
 * Covers SC-2619 (SPEC-TO-BOARD-PIPELINE-SPEC.md): the inputs come from the
 * repository, not from whoever remembered to type them.
 *
 * `rungate board-conformance` with no arguments printed five UNMEASURED
 * readings reading `B1 has not wired this reading's source yet` — a claim
 * that the tool was unfinished, emitted because nobody had passed a spec.
 * #1718. The cases below are a pair: the same argv refuses against a root
 * with no config and runs against one that configures the two keys, so
 * neither half can pass by accident of scope.
 */
describe("#1718: the spec, the prefix and the repository come from the project", () => {
  test("with neither given, both are read from board.engineSpec and board.milestonePrefix", async () => {
    await withSpec(SPEC, async (dir, at) => {
      // THE NEGATIVE FIRST, so the positive below is a contrast and not a
      // lone green. Same argv, same spec on disk, no config.
      const bare = spy(CONFORMANT_LIVE);
      expect(
        await boardSnapshotMain(["--repo", "o/n", "--project-root", dir], bare.gh),
        "a root with no board config resolved a spec from somewhere",
      ).toBe(REFUSAL_EXIT);
      expect(bare.calls, "it refused and had already asked the API").toEqual([]);

      writeBoardConfig(dir, {
        ...BOARD,
        engineSpec: at.slice(dir.length + 1),
        milestonePrefix: "Fix",
      });
      const { gh, calls } = spy(CONFORMANT_LIVE);
      const snap = await emitted(["--repo", "o/n", "--project-root", dir], gh);
      expect(calls, "the configured run never reached the API, so it measured nothing").toContain("listMilestones o/n");
      // The PREFIX is what proves the second key was read, not just the
      // first: `Fix` is the only prefix under which these two milestones
      // are the spec's phases. A wrong or blank one reports both as
      // `create` and the case would still be green on the spec alone.
      expect(
        snap.phases.map(p => p.milestoneState),
        "the configured prefix was not the one the reading was taken with",
      ).toEqual(["unchanged", "unchanged"]);
    });
  });

  test("a value typed on the command line wins, and a BLANK one still refuses rather than falling back", async () => {
    await withSpec(SPEC, async (dir, at) => {
      writeBoardConfig(dir, { ...BOARD, engineSpec: at.slice(dir.length + 1), milestonePrefix: "Fix" });

      // Config present and complete, and `--prefix ""` still refuses. A
      // fallback reached by a blank would override a person with a file —
      // the typed empty is a mistake to name, not a request for a default.
      const blank = spy(CONFORMANT_LIVE);
      expect(
        await boardSnapshotMain(["--prefix", "", "--repo", "o/n", "--project-root", dir], blank.gh),
        "a blank --prefix fell through to board.milestonePrefix",
      ).toBe(REFUSAL_EXIT);
      expect(blank.calls).toEqual([]);

      // And a typed prefix that is NOT the configured one is the one used.
      // `Other` matches no milestone here, so both phases read `create`;
      // under the configured `Fix` they read `unchanged`. One input, two
      // outcomes, so the case cannot pass on the config either way.
      const { gh } = spy(CONFORMANT_LIVE);
      const snap = await emitted(["--prefix", "Other", "--repo", "o/n", "--project-root", dir], gh);
      expect(snap.phases.map(p => p.milestoneState), "the configured prefix overrode the typed one").toEqual([
        "create",
        "create",
      ]);
    });
  });

  /**
   * Round 1 of #1890. `--spec ""` and `--prefix ""` refused; `--repo ""`
   * did not, because `"" ?? env` keeps the empty string and
   * `resolveRepoSlug`'s own `if (repo && repo.trim())` reads it as "not
   * given" — so a CI line interpolating an unset `$REPO` took a live
   * reading against this checkout's `origin`, a repository the caller
   * never named, with no refusal and no provenance line.
   *
   * Swept over the three inputs rather than adding the missing one, and
   * every other flag is held at a good value in each row, so a refusal
   * can only be about the blank.
   */
  test("a BLANK value on ANY of the three inputs refuses, and none of them reaches the API", async () => {
    await withSpec(SPEC, async (dir, at) => {
      // Config fully present, so a fallback is available for all three and
      // the rows prove it is NOT taken. Without this the case would pass
      // on there being nothing to fall back to.
      writeBoardConfig(dir, { ...BOARD, engineSpec: at.slice(dir.length + 1), milestonePrefix: "Fix" });
      for (const [which, argv] of [
        ["--prefix", ["--prefix", "", "--repo", "o/n"]],
        ["--prefix whitespace", ["--prefix", "   ", "--repo", "o/n"]],
        ["--repo", ["--prefix", "Fix", "--repo", ""]],
        ["--repo whitespace", ["--prefix", "Fix", "--repo", "  "]],
      ] as [string, string[]][]) {
        const { gh, calls } = spy(CONFORMANT_LIVE);
        expect(
          await boardSnapshotMain([at, ...argv, "--project-root", dir], gh),
          `a blank ${which} did not refuse`,
        ).toBe(REFUSAL_EXIT);
        expect(calls, `a blank ${which} reached the API anyway`).toEqual([]);
      }
      // The control: the same argv shape with real values runs, so the
      // four rows above are not refusing for some unrelated reason.
      const { gh, calls } = spy(CONFORMANT_LIVE);
      expect(await boardSnapshotMain([at, "--prefix", "Fix", "--repo", "o/n", "--project-root", dir], gh)).toBe(0);
      expect(calls).toContain("listMilestones o/n");
    });
  });

  /**
   * #5389: a refusal that told a fresh consumer to "pass the spec as the
   * first argument" was relayed under `board-conformance`, which reads no
   * positional, so following it returned the same refusal. The remedy names
   * both spellings and the opt-in that makes scaffold write the two keys.
   */
  test("both refusals name both commands' spellings and the opt-in", async () => {
    await withSpec(SPEC, async (dir, at) => {
      const said: string[] = [];
      const err = console.error;
      console.error = (...a: unknown[]) => void said.push(a.join(" "));
      try {
        await boardSnapshotMain(["--prefix", "Fix", "--repo", "o/n", "--project-root", dir], spy(CONFORMANT_LIVE).gh);
        said.push("\u0000");
        await boardSnapshotMain([at, "--repo", "o/n", "--project-root", dir], spy(CONFORMANT_LIVE).gh);
        said.push("\u0000");
        await boardSnapshotMain([at, "--prefix", "", "--repo", "o/n", "--project-root", dir], spy(CONFORMANT_LIVE).gh);
      } finally {
        console.error = err;
      }
      const [noSpec, noPrefix, blank] = said.join("\n").split("\u0000");
      for (const [why, text] of [
        ["the spec refusal", noSpec],
        ["the prefix refusal", noPrefix],
      ] as const) {
        expect(text, `${why} does not name board-snapshot's spelling`).toContain("bun scripts/board-snapshot.ts <spec.md> --prefix <name>");
        expect(text, `${why} does not name board-conformance's spelling`).toContain(
          "board-conformance --spec <spec.md> --prefix <name>",
        );
        expect(text, `${why} does not name the opt-in`).toContain("scope: active");
        expect(text, `${why} does not name the scaffold step`).toContain("scaffold . --fix");
      }
      // A blank prefix keeps its own refusal: a typed value is a mistake to name.
      expect(blank).toContain("which is blank");
      expect(blank).not.toContain("scope: active");
    });
  });

  /**
   * #5422: under `board-conformance` the refusal is relayed to a consumer who
   * has neither `scripts/board-snapshot.ts` nor a `rungate board-snapshot`
   * command, and `board-conformance` refuses a positional. The caller says who
   * it is through the environment, and the wording stays written here once.
   */
  const refusalsUnder = async (caller: string | undefined): Promise<string[]> => {
    const had = process.env.RUNGATE_BOARD_SNAPSHOT_CALLER;
    if (caller === undefined) delete process.env.RUNGATE_BOARD_SNAPSHOT_CALLER;
    else process.env.RUNGATE_BOARD_SNAPSHOT_CALLER = caller;
    const hadRepo = process.env.GITHUB_REPOSITORY;
    delete process.env.GITHUB_REPOSITORY;
    const said: string[] = [];
    const err = console.error;
    console.error = (...a: unknown[]) => void said.push(a.join(" "));
    try {
      await withSpec(SPEC, async (dir, at) => {
        await boardSnapshotMain(["--prefix", "Fix", "--repo", "o/n", "--project-root", dir], spy(CONFORMANT_LIVE).gh);
        said.push("\u0000");
        await boardSnapshotMain([at, "--repo", "o/n", "--project-root", dir], spy(CONFORMANT_LIVE).gh);
        said.push("\u0000");
        await boardSnapshotMain([at, "--prefix", "", "--repo", "o/n", "--project-root", dir], spy(CONFORMANT_LIVE).gh);
        said.push("\u0000");
        await boardSnapshotMain([at, "--prefix", "Fix", "--repo", "", "--project-root", dir], spy(CONFORMANT_LIVE).gh);
        said.push("\u0000");
        await boardSnapshotMain([at, "--prefix", "Fix", "--bogus", "--project-root", dir], spy(CONFORMANT_LIVE).gh);
      });
    } finally {
      console.error = err;
      if (had === undefined) delete process.env.RUNGATE_BOARD_SNAPSHOT_CALLER;
      else process.env.RUNGATE_BOARD_SNAPSHOT_CALLER = had;
      if (hadRepo !== undefined) process.env.GITHUB_REPOSITORY = hadRepo;
    }
    return said.join("\n").split("\u0000");
  };

  test("under board-conformance, no refusal names a route a consumer cannot run", async () => {
    const [noSpec, noPrefix, blankPrefix, blankRepo, parse] = await refusalsUnder("board-conformance");
    for (const [why, text] of [
      ["the spec refusal", noSpec],
      ["the prefix refusal", noPrefix],
    ] as const) {
      expect(text, `${why} does not name --spec`).toContain("--spec <spec.md>");
      expect(text, `${why} does not name --prefix`).toContain("--prefix <name>");
      expect(text, `${why} does not name the opt-in`).toContain("scope: active");
      expect(text, `${why} does not name board-conformance`).toContain("rungate board-conformance");
    }
    for (const [why, text] of [
      ["the spec refusal", noSpec],
      ["the prefix refusal", noPrefix],
      ["the blank-prefix refusal", blankPrefix],
      ["the blank-repo refusal", blankRepo],
      ["the parse refusal", parse],
    ] as const) {
      expect(text, `${why} still says "first argument"`).not.toContain("first argument");
      expect(text, `${why} still names scripts/board-snapshot.ts`).not.toContain("scripts/board-snapshot.ts");
      expect(text, `${why} still names rungate board-snapshot`).not.toContain("rungate board-snapshot");
      expect(text, `${why} does not end with board-conformance's usage line`).toContain(
        "rungate board-conformance [--spec <spec.md>]",
      );
    }
    expect(noSpec).toContain("Pass `--spec <spec.md>`");
    expect(blankPrefix).toContain("which is blank");
    expect(blankRepo).toContain("which is blank");
  });

  const repoRefusalUnder = async (caller: string | undefined): Promise<string> => {
    const had = process.env.RUNGATE_BOARD_SNAPSHOT_CALLER;
    const hadRepo = process.env.GITHUB_REPOSITORY;
    if (caller === undefined) delete process.env.RUNGATE_BOARD_SNAPSHOT_CALLER;
    else process.env.RUNGATE_BOARD_SNAPSHOT_CALLER = caller;
    delete process.env.GITHUB_REPOSITORY;
    const said: string[] = [];
    const err = console.error;
    console.error = (...a: unknown[]) => void said.push(a.join(" "));
    try {
      await withSpec(SPEC, async (dir, at) => {
        // No `--repo`, no GITHUB_REPOSITORY, and the temp dir has no `origin`.
        await boardSnapshotMain([at, "--prefix", "Fix", "--project-root", dir], spy(CONFORMANT_LIVE).gh);
      });
    } finally {
      console.error = err;
      if (had === undefined) delete process.env.RUNGATE_BOARD_SNAPSHOT_CALLER;
      else process.env.RUNGATE_BOARD_SNAPSHOT_CALLER = had;
      if (hadRepo !== undefined) process.env.GITHUB_REPOSITORY = hadRepo;
    }
    return said.join("\n");
  };

  test("the no-repo refusal follows its caller: board-conformance's usage line under it, the runnable header direct", async () => {
    const under = await repoRefusalUnder("board-conformance");
    expect(under).toContain("--repo is required");
    expect(under).toContain("rungate board-conformance [--spec <spec.md>]");
    expect(under).not.toContain("rungate board-snapshot");
    const direct = await repoRefusalUnder(undefined);
    expect(direct).toContain("--repo is required");
    expect(direct).toContain("bun scripts/board-snapshot.ts <spec.md> --prefix <name> [--repo <owner/name>]");
    expect(direct).not.toContain("rungate board-conformance [--spec");
    expect(direct).not.toContain("rungate board-snapshot");
  });

  test("run directly (variable unset or another value), refusals keep their text and the usage header is runnable", async () => {
    for (const caller of [undefined, "something-else"]) {
      const [noSpec, noPrefix, blankPrefix, blankRepo, parse] = await refusalsUnder(caller);
      expect(noSpec, "direct run lost the first-argument sentence").toContain("Pass the spec as the first argument");
      expect(noSpec).toContain("bun scripts/board-snapshot.ts <spec.md> --prefix <name>");
      expect(noPrefix).toContain("bun scripts/board-snapshot.ts <spec.md> --prefix <name>");
      for (const text of [noSpec, noPrefix, blankPrefix, blankRepo, parse]) {
        expect(text, "a direct refusal names a command rungate does not register").not.toContain("rungate board-snapshot");
        expect(text, "a direct refusal lost its usage block").toContain(
          "bun scripts/board-snapshot.ts <spec.md> --prefix <name> [--repo <owner/name>]",
        );
        expect(text).not.toContain("rungate board-conformance [--spec");
      }
    }
  });

  test("the refusal names the config key, not only the flag", async () => {
    await withSpec(SPEC, async (dir, at) => {
      const said: string[] = [];
      const err = console.error;
      console.error = (...a: unknown[]) => void said.push(a.join(" "));
      try {
        await boardSnapshotMain(["--repo", "o/n", "--project-root", dir], spy(CONFORMANT_LIVE).gh);
        writeBoardConfig(dir, { ...BOARD, engineSpec: at.slice(dir.length + 1) });
        await boardSnapshotMain(["--repo", "o/n", "--project-root", dir], spy(CONFORMANT_LIVE).gh);
      } finally {
        console.error = err;
      }
      // A refusal that names only the flag tells a reader to type the value
      // again, which is the thing #1718 is removing. It has to name the
      // place the value can live permanently.
      expect(said.join("\n"), "the spec refusal never named board.engineSpec").toContain("board.engineSpec");
      expect(said.join("\n"), "the prefix refusal never named board.milestonePrefix").toContain(
        "board.milestonePrefix",
      );
    });
  });

  test("it says on stderr which inputs it resolved from the repository, and stdout stays the snapshot", async () => {
    await withSpec(SPEC, async (dir, at) => {
      writeBoardConfig(dir, { ...BOARD, engineSpec: at.slice(dir.length + 1), milestonePrefix: "Fix" });
      const said: string[] = [];
      const err = console.error;
      console.error = (...a: unknown[]) => void said.push(a.join(" "));
      let snap: ProducedSnapshot;
      try {
        snap = await emitted(["--repo", "o/n", "--project-root", dir], spy(CONFORMANT_LIVE).gh);
      } finally {
        console.error = err;
      }
      // Two readings taken from config and one typed are the same bytes on
      // stdout. Only one of them is reproducible by somebody who did not
      // watch it being typed, so the difference is stated.
      expect(said.join("\n")).toContain("board.engineSpec");
      expect(said.join("\n")).toContain("board.milestonePrefix");
      // And the control: with both typed, there is nothing to announce.
      const quiet: string[] = [];
      console.error = (...a: unknown[]) => void quiet.push(a.join(" "));
      try {
        await emitted([at, "--prefix", "Fix", "--repo", "o/n", "--project-root", dir], spy(CONFORMANT_LIVE).gh);
      } finally {
        console.error = err;
      }
      expect(
        quiet.join("\n"),
        "it announced a config resolution for arguments the caller typed in full",
      ).not.toContain("resolved from the repository");
      expect(snap.phases.length, "the snapshot itself changed shape").toBe(2);
    });
  });
});

describe("the refusals, and whether the API was reached", () => {
  /**
   * Round 1 of #1705, swept. The finding was reported against `plan-deps`,
   * where a guard trimmed and a filter did not. Here the split runs the
   * other way: `if (!prefix)` is false for `"   "`, so a blank prefix was
   * accepted and `milestonePlan` would plan milestones called
   * `"    Phase 0 — …"`. One trimmed reading now serves both commands.
   */
  test("a BLANK --prefix refuses, and never reaches the API", async () => {
    await withSpec(SPEC, async (_dir, at) => {
      for (const blank of ["", "   ", "\t", "\n "]) {
        const { gh, calls } = spy(CONFORMANT_LIVE);
        expect(
          await boardSnapshotMain([at, "--prefix", blank, "--repo", "o/n"], gh),
          `--prefix ${JSON.stringify(blank)} was accepted`,
        ).toBe(REFUSAL_EXIT);
        expect(calls, `--prefix ${JSON.stringify(blank)} reached the API`).toEqual([]);
      }
    });
  });

  test("a --prefix with whitespace on an end is TRIMMED, and names the same family", async () => {
    // The control for the case above: a guard that refuses every prefix
    // containing whitespace would pass it. These two must disagree, and the
    // only reading that makes them disagree is a trimmed one.
    // `CONFORMANT_LIVE` holds milestones already named `Fix Phase N — …`.
    // An untrimmed `"  Fix  "` derives `"  Fix    Phase 0 — …"`, matches none
    // of them, and every phase comes back `create` — a board that is already
    // right, reported as needing six milestones made.
    await withSpec(SPEC, async (_dir, at) => {
      const padded = await emitted([at, "--prefix", "  Fix  ", "--repo", "o/n"], spy(CONFORMANT_LIVE).gh);
      const plain = await emitted([at, "--prefix", "Fix", "--repo", "o/n"], spy(CONFORMANT_LIVE).gh);
      expect(padded.phases.map(p => p.milestoneState)).toEqual(plain.phases.map(p => p.milestoneState));
      expect(
        plain.phases.map(p => p.milestoneState),
        "the control is vacuous — the plain prefix did not recognise the live board either",
      ).toEqual(["unchanged", "unchanged"]);
    });
  });

  test("an issue read that failed is UNMEASURED, not a board with no engine issues", async () => {
    await withSpec(SPEC, async (_dir, at) => {
      const { gh } = spy(CONFORMANT_LIVE, { issuesThrow: new Error("HTTP 403: Resource not accessible") });
      const code = await boardSnapshotMain([at, "--prefix", "Fix", "--repo", "o/n"], gh);
      expect(code, "a failed issue read produced a snapshot").toBe(REFUSAL_EXIT);
    });
  });

  test("a CUT list refuses on EITHER paged connection — a row past the boundary reads as absent", async () => {
    // Both members, because round 1 of #1703 found that `blockedBy` was
    // handled and `labels` was not, in the same query. A blocker past the
    // boundary makes `blocked-by-edges` count the issue short; a label
    // past it makes `queue-label` read `engine` as absent. Same shape,
    // same refusal, asserted over the population rather than the one a
    // reviewer happened to name.
    const cut: { why: string; issue: Parameters<typeof iss>[0] }[] = [
      {
        why: "blockers",
        issue: { number: 10, milestone: "Fix Phase 0 — the first one", blockedBy: [1], blockedByTruncated: true },
      },
      {
        why: "labels",
        issue: { number: 10, milestone: "Fix Phase 0 — the first one", labels: ["engine"], labelsTruncated: true },
      },
    ];
    await withSpec(SPEC, async (_dir, at) => {
      for (const c of cut) {
        const { gh } = spy(CONFORMANT_LIVE, { issues: [iss(c.issue)] });
        expect(
          await boardSnapshotMain([at, "--prefix", "Fix", "--repo", "o/n"], gh),
          `a cut ${c.why} list produced a snapshot`,
        ).toBe(REFUSAL_EXIT);

        // The control, per member: the SAME issue with the same content
        // and the flag off produces a snapshot. Without it, a producer
        // refusing every issue that has a blocker or a label would pass.
        const flag = c.why === "blockers" ? "blockedByTruncated" : "labelsTruncated";
        const { [flag]: _dropped, ...rest } = c.issue as Record<string, unknown>;
        const ok = spy(CONFORMANT_LIVE, { issues: [iss(rest as Parameters<typeof iss>[0])] });
        expect(
          (await capture([at, "--prefix", "Fix", "--repo", "o/n"], ok.gh)).code,
          `the ${c.why} control refused too, so the case above proves nothing`,
        ).toBe(0);
      }
    });
  });

  const IN_PHASE_0 = "Fix Phase 0 — the first one";
  const IN_PHASE_1 = "Fix Phase 1 — the second one";

  /**
   * `closedBlockers` — #1704, the producer half.
   *
   * The reader resolves an edge against the open population. A FINISHED
   * blocker is not in it, so it read exactly like a typo and
   * `blocked-by-edges` would have flipped MET -> SHORT the first time an
   * engine issue closed. The producer has to say which absent numbers are
   * finished work; nothing downstream can work it out.
   */
  test("a FINISHED blocker is emitted, and does not join the engine population", async () => {
    await withSpec(SPEC, async (_dir, at) => {
      const { gh } = spy(CONFORMANT_LIVE, {
        issues: [
          iss({ number: 10, milestone: IN_PHASE_0 }),
          iss({ number: 11, milestone: IN_PHASE_1, blockedBy: [10, 9] }),
        ],
        states: { 9: "CLOSED" },
      });
      const snap = await emitted([at, "--prefix", "Fix", "--repo", "o/n"], gh);
      expect(snap.closedBlockers, "the finished blocker was not recorded").toEqual([9]);
      expect(
        snap.issues.map(i => i.number).sort(),
        "a finished blocker entered the engine population — finished work is not work",
      ).toEqual([10, 11]);
    });
  });

  test("a number naming NO issue is NOT emitted — a typo stays short", async () => {
    // The whole point of resolving rather than guessing. `states` answers
    // for 9 and says nothing about 404, so the two arrive at the producer
    // as different facts and must leave it as different facts. A producer
    // defaulting an unanswered number to CLOSED passes the case above and
    // resolves every typo on the board.
    await withSpec(SPEC, async (_dir, at) => {
      const { gh } = spy(CONFORMANT_LIVE, {
        issues: [
          iss({ number: 10, milestone: IN_PHASE_0 }),
          iss({ number: 11, milestone: IN_PHASE_1, blockedBy: [10, 9, 404] }),
        ],
        states: { 9: "CLOSED" },
      });
      const snap = await emitted([at, "--prefix", "Fix", "--repo", "o/n"], gh);
      expect(snap.closedBlockers, "a number naming nothing was called finished work").toEqual([9]);
    });
  });

  test("an OPEN blocker outside the engine population is not emitted either", async () => {
    // The third state. An open issue that is not engine work exists, so it
    // resolves — but it is not FINISHED, and `closedBlockers` is the list
    // of finished ones. Without this row, "answered" and "answered CLOSED"
    // are the same input and a producer ignoring the state passes.
    await withSpec(SPEC, async (_dir, at) => {
      const { gh } = spy(CONFORMANT_LIVE, {
        issues: [
          iss({ number: 10, milestone: IN_PHASE_0 }),
          iss({ number: 11, milestone: IN_PHASE_1, blockedBy: [10, 6] }),
          // #3415: the #3368 shape — open, no milestone, no engine label.
          iss({ number: 6, title: "a release" }),
        ],
      });
      const snap = await emitted([at, "--prefix", "Fix", "--repo", "o/n"], gh);
      expect(snap.closedBlockers).toEqual([]);
      // #3415: it IS recorded, in the list that says "exists, open, off the board".
      expect(snap.openBlockers, "an open off-board blocker was not recorded").toEqual([6]);
    });
  });

  test("#3415: openBlockers holds only numbers ANSWERED open — a typo and a finished issue are not in it", async () => {
    await withSpec(SPEC, async (_dir, at) => {
      const { gh } = spy(CONFORMANT_LIVE, {
        issues: [
          iss({ number: 10, milestone: IN_PHASE_0 }),
          iss({ number: 11, milestone: IN_PHASE_1, blockedBy: [10, 6, 9, 404] }),
          iss({ number: 6, title: "a release" }),
        ],
        states: { 9: "CLOSED" },
      });
      const snap = await emitted([at, "--prefix", "Fix", "--repo", "o/n"], gh);
      expect(snap.openBlockers).toEqual([6]);
      expect(snap.closedBlockers).toEqual([9]);
    });
  });

  test("#3415: a blocker the API ANSWERED open, absent from the open read, is in openBlockers", async () => {
    await withSpec(SPEC, async (_dir, at) => {
      const { gh } = spy(CONFORMANT_LIVE, {
        issues: [
          iss({ number: 10, milestone: IN_PHASE_0 }),
          iss({ number: 11, milestone: IN_PHASE_1, blockedBy: [10, 6] }),
        ],
        states: { 6: "OPEN" },
      });
      const snap = await emitted([at, "--prefix", "Fix", "--repo", "o/n"], gh);
      expect(snap.openBlockers, "the states-answered-open source was dropped").toEqual([6]);
    });
  });

  test("#3415: openBlockers is ALWAYS present, empty when none", async () => {
    await withSpec(SPEC, async (_dir, at) => {
      const snap = await emitted([at, "--prefix", "Fix", "--repo", "o/n"], spy(CONFORMANT_LIVE).gh);
      expect(Object.keys(snap)).toContain("openBlockers");
      expect(snap.openBlockers).toEqual([]);
    });
  });

  test("the key is ALWAYS present — read-and-none is not the same as never looked", async () => {
    // `board-conformance` makes an absent key UNMEASURED on purpose, so a
    // producer that omits it when the list is empty turns every clean
    // board into a refusal.
    await withSpec(SPEC, async (_dir, at) => {
      const snap = await emitted([at, "--prefix", "Fix", "--repo", "o/n"], spy(CONFORMANT_LIVE).gh);
      expect(Object.keys(snap)).toContain("closedBlockers");
      expect(snap.closedBlockers).toEqual([]);
    });
  });

  test("a closed blocker OUTSIDE the family still counts — it is a real issue", async () => {
    // The population filter is about what is WORK, not about what exists.
    // An engine issue blocked by a finished issue from another spec has a
    // resolved edge, and narrowing the resolution to the family here would
    // report it short for pointing at something real.
    await withSpec(SPEC, async (_dir, at) => {
      const { gh } = spy(CONFORMANT_LIVE, {
        issues: [
          iss({ number: 10, milestone: IN_PHASE_0 }),
          iss({ number: 11, milestone: IN_PHASE_1, blockedBy: [10, 7] }),
        ],
        states: { 7: "CLOSED" },
      });
      const snap = await emitted([at, "--prefix", "Fix", "--repo", "o/n"], gh);
      expect(snap.closedBlockers).toEqual([7]);
    });
  });

  test("only the UNRESOLVED numbers are asked about — the read does not grow with the repository", async () => {
    // The cost property, asserted on the numbers rather than on a call
    // count. The obvious fix for #1704 is `readLiveIssues(repo, true)`,
    // which answers the same question and passes every case above:
    // measured on hornjason/rungate it turns a one-page read into nine, on
    // a command CI runs and an unattended loop polls, and a 502 was
    // observed on it while this was being written.
    //
    // 10, 11 and 5 are all in hand — 5 because `readIssues` returns every
    // OPEN issue, not only the engine ones, so an out-of-family blocker is
    // known OPEN the moment it returns. Round 1 of #1706 found 5 being
    // asked about.
    await withSpec(SPEC, async (_dir, at) => {
      const { gh, asked } = spy(CONFORMANT_LIVE, {
        issues: [
          iss({ number: 10, milestone: IN_PHASE_0, blockedBy: [] }),
          iss({ number: 11, milestone: IN_PHASE_1, blockedBy: [10, 5, 9, 9, 404] }),
          iss({ number: 5, milestone: "Other Phase 1 — another spec" }),
        ],
        states: { 9: "CLOSED" },
      });
      await emitted([at, "--prefix", "Fix", "--repo", "o/n"], gh);
      expect(asked, "the producer made more than one targeted call").toHaveLength(1);
      expect(
        [...asked[0]!].sort((a, b) => a - b),
        "it asked about a number it had already resolved, or asked twice about one",
      ).toEqual([9, 404]);
    });
  });

  test("an OPEN issue OUTSIDE the family is already resolved — it costs no call at all", async () => {
    // The population half of the row above. `known` is the whole open
    // read; narrowing it to the engine subset is the same answer at the
    // cost of a round trip per cross-spec edge, and on a tracker carrying
    // several specs that is most of them.
    // `--project-root` is the scratch tree, which carries no board config,
    // so the Criteria read adds no calls and this list stays about blocker
    // resolution. Without it the root is the repository's own checkout and
    // the case quietly starts asserting B4's calls too.
    await withSpec(SPEC, async (dir, at) => {
      const { gh, calls } = spy(CONFORMANT_LIVE, {
        issues: [
          iss({ number: 10, milestone: IN_PHASE_0 }),
          iss({ number: 11, milestone: IN_PHASE_1, blockedBy: [10, 5] }),
          iss({ number: 5, milestone: "Other Phase 1 — another spec" }),
        ],
      });
      const snap = await emitted([at, "--prefix", "Fix", "--repo", "o/n", "--project-root", dir], gh);
      expect(calls, "an open issue the producer already has was asked about").toEqual([
        "createClient",
        "listMilestones o/n",
        "readIssues o/n",
      ]);
      // And it is still not finished work, so the emitted list is unmoved.
      expect(snap.closedBlockers).toEqual([]);
    });
  });

  test("nothing unresolved costs NO call at all", async () => {
    // The control for the row above: `toHaveLength(1)` is satisfied by a
    // producer that always calls once, and the ordinary board — every edge
    // pointing at another engine issue — must reach the API for milestones
    // and issues and then stop.
    await withSpec(SPEC, async (dir, at) => {
      const { gh, calls } = spy(CONFORMANT_LIVE, {
        issues: [
          iss({ number: 10, milestone: IN_PHASE_0 }),
          iss({ number: 11, milestone: IN_PHASE_1, blockedBy: [10] }),
        ],
      });
      // Board-less root, same reason as the case above.
      await emitted([at, "--prefix", "Fix", "--repo", "o/n", "--project-root", dir], gh);
      expect(calls).toEqual(["createClient", "listMilestones o/n", "readIssues o/n"]);
    });
  });

  test("a resolution that FAILED is UNMEASURED, not a board with no finished blockers", async () => {
    // Same refusal as the milestone and issue reads, for the same reason.
    // An empty `closedBlockers` after a failed call is a board where every
    // edge to finished work reads as a typo — the exact defect #1704 is.
    await withSpec(SPEC, async (_dir, at) => {
      const { gh } = spy(CONFORMANT_LIVE, {
        issues: [
          iss({ number: 10, milestone: IN_PHASE_0 }),
          iss({ number: 11, milestone: IN_PHASE_1, blockedBy: [10, 9] }),
        ],
        statesThrow: new Error("HTTP 502"),
      });
      expect(await boardSnapshotMain([at, "--prefix", "Fix", "--repo", "o/n"], gh)).toBe(REFUSAL_EXIT);
    });
  });

  /**
   * `criteriaField` — item **B4**, the producer half.
   *
   * The Criteria column is a Projects v2 CUSTOM FIELD. `gh issue list --json
   * projectItems` returns Status and nothing else, so until this landed the
   * producer emitted no `criteriaField` key at all and `criteria-field` was
   * UNMEASURED by construction — which was the true thing to say, and is
   * exactly why the absent key must keep meaning *not read* rather than
   * *empty*.
   */
  describe("the board's Criteria column", () => {
    const twoEngineIssues = {
      issues: [iss({ number: 10, milestone: IN_PHASE_0 }), iss({ number: 11, milestone: IN_PHASE_1 })],
    };

    test("a value on the board is emitted verbatim", async () => {
      await withSpec(SPEC, async (dir, at) => {
        writeBoardConfig(dir, BOARD);
        const { gh } = spy(CONFORMANT_LIVE, {
          ...twoEngineIssues,
          fields: { 10: { kind: "value", value: "SC-9001" }, 11: { kind: "value", value: "SC-9003" } },
        });
        const snap = await emitted([at, "--prefix", "Fix", "--repo", "o/n", "--project-root", dir], gh);
        expect(snap.issues.map(i => [i.number, i.criteriaField])).toEqual([
          [10, "SC-9001"],
          [11, "SC-9003"],
        ]);
      });
    });

    test("read-and-empty is NULL, and the key is still there", async () => {
      // The whole three-state point. `null` is a measurement — the column
      // was read and nothing is in it — and `criteria-field` counts it
      // SHORT. An omitted key would make the same board UNMEASURED, which
      // is a different and much more flattering sentence.
      await withSpec(SPEC, async (dir, at) => {
        writeBoardConfig(dir, BOARD);
        const { gh } = spy(CONFORMANT_LIVE, {
          ...twoEngineIssues,
          fields: { 10: { kind: "value", value: "SC-9001" }, 11: { kind: "empty" } },
        });
        const snap = await emitted([at, "--prefix", "Fix", "--repo", "o/n", "--project-root", dir], gh);
        expect(snap.issues.map(i => i.criteriaField)).toEqual(["SC-9001", null]);
        expect(snap.issues.every(i => "criteriaField" in i), "a read issue lost its key").toBe(true);
      });
    });

    test("an issue on NO item of this project is null too — it was looked for", async () => {
      // Off-board and on-board-but-blank are both "the column is not
      // populated for this issue", which is the question the reading asks.
      // Neither is a failure to look, so neither may omit the key.
      await withSpec(SPEC, async (dir, at) => {
        writeBoardConfig(dir, BOARD);
        const { gh } = spy(CONFORMANT_LIVE, {
          ...twoEngineIssues,
          fields: { 10: { kind: "value", value: "SC-9001" }, 11: { kind: "off-board" } },
        });
        const snap = await emitted([at, "--prefix", "Fix", "--repo", "o/n", "--project-root", dir], gh);
        expect(snap.issues.map(i => i.criteriaField)).toEqual(["SC-9001", null]);
      });
    });

    test("a TRUNCATED project-item list omits the key for that issue ALONE", async () => {
      // The issue's item list was cut before this project was reached, so
      // whether it is on the board is unknown — not absent. The reader's
      // `unreadable` hook fires on ANY issue missing the key, so one
      // truncated row makes the whole reading UNMEASURED, which is the
      // honest answer and is why this must not be flattened to null.
      await withSpec(SPEC, async (dir, at) => {
        writeBoardConfig(dir, BOARD);
        const { gh } = spy(CONFORMANT_LIVE, {
          ...twoEngineIssues,
          fields: { 10: { kind: "value", value: "SC-9001" }, 11: { kind: "truncated" } },
        });
        const snap = await emitted([at, "--prefix", "Fix", "--repo", "o/n", "--project-root", dir], gh);
        expect(snap.issues.map(i => "criteriaField" in i)).toEqual([true, false]);
        expect(snap.issues[0]!.criteriaField).toBe("SC-9001");
      });
    });

    test("NO board configured omits the key for every issue, and reaches no project API", async () => {
      // A consumer with no `board` block has not got an empty Criteria
      // column — it has not got a board. Emitting null for every issue
      // would report `0 of N — N short` for a column nothing queried.
      await withSpec(SPEC, async (dir, at) => {
        const { gh, calls } = spy(CONFORMANT_LIVE, twoEngineIssues);
        const snap = await emitted([at, "--prefix", "Fix", "--repo", "o/n", "--project-root", dir], gh);
        expect(snap.issues.map(i => "criteriaField" in i)).toEqual([false, false]);
        expect(
          calls.filter(c => c.startsWith("readField")),
          "it queried a project the config never named",
        ).toEqual([]);
      });
    });

    test("a FAILED project read omits the key — it does not refuse the whole snapshot", async () => {
      // Deliberate, and the one judgement call in this change. The Criteria
      // column feeds ONE reading; `milestones` and `blocked-by-edges` are
      // already met and their verify commands run unattended. Refusing the
      // whole snapshot would turn a B4 outage into a B1 and B3 outage. The
      // key is omitted, so `criteria-field` reports UNMEASURED by itself —
      // fail-closed for the reading that could not be taken, and silent for
      // the two that could.
      await withSpec(SPEC, async (dir, at) => {
        writeBoardConfig(dir, BOARD);
        const { gh } = spy(CONFORMANT_LIVE, { ...twoEngineIssues, fieldsThrow: new Error("HTTP 502") });
        const snap = await emitted([at, "--prefix", "Fix", "--repo", "o/n", "--project-root", dir], gh);
        expect(snap.issues.map(i => "criteriaField" in i)).toEqual([false, false]);
        // The control: the two readings that do not depend on it still have
        // their data, so what came back is a snapshot and not a stub.
        expect(snap.phases.map(p => p.milestoneState)).toEqual(["unchanged", "unchanged"]);
      });
    });

    test("a field id that resolves into ANOTHER project is not read", async () => {
      // `board.id` and `board.fields.Criteria` are two identifiers in one
      // config block and nothing has ever compared them. A Criteria field
      // copied from another project's config reads values off a board this
      // repository does not use, and every one of them would look like a
      // measurement of ours.
      await withSpec(SPEC, async (dir, at) => {
        writeBoardConfig(dir, BOARD);
        const { gh, calls } = spy(CONFORMANT_LIVE, {
          ...twoEngineIssues,
          identity: { name: "Criteria", projectId: "PVT_someone_elses" },
        });
        const snap = await emitted([at, "--prefix", "Fix", "--repo", "o/n", "--project-root", dir], gh);
        expect(snap.issues.map(i => "criteriaField" in i)).toEqual([false, false]);
        expect(
          calls.filter(c => c.startsWith("readFieldValues")),
          "it read values from a field belonging to another project",
        ).toEqual([]);
      });
    });

    test("the field NAME comes from the id, not from a second copy of the word", async () => {
      // One identifier. The config names the field by ID; the name used in
      // the query is whatever that id resolves to, so a rename on the board
      // follows automatically and there is no second spelling to drift.
      await withSpec(SPEC, async (dir, at) => {
        writeBoardConfig(dir, BOARD);
        const { gh, calls } = spy(CONFORMANT_LIVE, {
          ...twoEngineIssues,
          identity: { name: "Acceptance criteria", projectId: BOARD.id },
          fields: { 10: { kind: "value", value: "SC-9001" }, 11: { kind: "value", value: "SC-9003" } },
        });
        await emitted([at, "--prefix", "Fix", "--repo", "o/n", "--project-root", dir], gh);
        expect(calls).toContain(`readFieldIdentity ${BOARD.fields.Criteria}`);
        expect(calls.find(c => c.startsWith("readFieldValues"))).toContain("Acceptance criteria");
      });
    });

    test("only PHASE-FAMILY issues are asked about — the engine's and other families', never the rest", async () => {
      // Not every open issue in the repository. B4 reads the engine family
      // and E4 (#2223) reads every phase-milestone family, so issue 99 in
      // another family is asked about once, in the same query; issue 98 sits
      // in no family, has no reader, and is never asked about.
      await withSpec(SPEC, async (dir, at) => {
        writeBoardConfig(dir, BOARD);
        const { gh, askedFields } = spy(CONFORMANT_LIVE, {
          issues: [
            iss({ number: 10, milestone: IN_PHASE_0 }),
            iss({ number: 11, milestone: IN_PHASE_1 }),
            iss({ number: 99, milestone: "Other Phase 1 — another spec" }),
            iss({ number: 98, milestone: null }),
          ],
        });
        await emitted([at, "--prefix", "Fix", "--repo", "o/n", "--project-root", dir], gh);
        expect(askedFields).toHaveLength(1);
        expect([...askedFields[0]!].sort((a, b) => a - b)).toEqual([10, 11, 99]);
      });
    });

    test("the emitted snapshot makes `criteria-field` MET through the real reader", async () => {
      // End to end across the file boundary, because the producer and the
      // reader agreeing about a JSON key by convention is the three-copy
      // defect in miniature. A populated column must come out MET, and the
      // same board with one blank must come out SHORT.
      await withSpec(SPEC, async (dir, at) => {
        writeBoardConfig(dir, BOARD);
        const full = spy(CONFORMANT_LIVE, {
          ...twoEngineIssues,
          fields: { 10: { kind: "value", value: "SC-9001" }, 11: { kind: "value", value: "SC-9003" } },
        });
        const met = await emitted([at, "--prefix", "Fix", "--repo", "o/n", "--project-root", dir], full.gh);
        const read = readSnapshotText(JSON.stringify(met));
        const reading = takeReadings(read.board).find(r => r.name === "criteria-field")!;
        expect([reading.status, reading.why]).toEqual(["met", "2 of 2"]);

        const partial = spy(CONFORMANT_LIVE, {
          ...twoEngineIssues,
          fields: { 10: { kind: "value", value: "SC-9001" }, 11: { kind: "empty" } },
        });
        const short = await emitted([at, "--prefix", "Fix", "--repo", "o/n", "--project-root", dir], partial.gh);
        const shortReading = takeReadings(readSnapshotText(JSON.stringify(short)).board).find(
          r => r.name === "criteria-field",
        )!;
        expect(shortReading.status).toBe("short");
      });
    });
  });

  /**
   * SC-2783: `consumerIntake`, the producer half. Every open consumer-filed
   * issue with when it was filed, its milestone, and the verdict a TRUSTED
   * marker records; any part unreadable omits the key.
   */
  describe("SC-2783: the consumer intake", () => {
    const CREATED = "2026-11-01T00:00:00Z";
    const intake = {
      issues: [
        iss({ number: 50, labels: [CONSUMER_LABEL], createdAt: CREATED }),
        iss({ number: 51, labels: [CONSUMER_LABEL], createdAt: CREATED, milestone: IN_PHASE_0 }),
        iss({ number: 52, labels: ["bug"], createdAt: CREATED }),
      ],
    };
    const marker = (association: string): IssueComment => ({ body: verdictMarker("PLACED"), author: "someone", association });

    test("consumer issues only, with a trusted marker read as the verdict and a reporter's own marker not", async () => {
      await withSpec(SPEC, async (dir, at) => {
        const { gh, calls } = spy(CONFORMANT_LIVE, { ...intake, comments: { 50: [marker("OWNER")], 51: [marker("NONE")] } });
        const snap = await emitted([at, "--prefix", "Fix", "--repo", "o/n", "--project-root", dir], gh);
        expect(snap.consumerIntake?.issues).toEqual([
          { number: 50, createdAt: CREATED, milestone: null, verdict: "PLACED" },
          { number: 51, createdAt: CREATED, milestone: IN_PHASE_0, verdict: null },
        ]);
        expect(snap.consumerIntake?.takenAt).toBe(snap.producedAt);
        expect(calls.filter(c => c.startsWith("readComments")), "a non-consumer issue's comments were read").not.toContain("readComments 52");
      });
    });

    test("a comment read that fails omits the intake, never reads as 'no marker'", async () => {
      await withSpec(SPEC, async (dir, at) => {
        const { gh } = spy(CONFORMANT_LIVE, { ...intake, commentsThrow: new Error("HTTP 502") });
        const snap = await emitted([at, "--prefix", "Fix", "--repo", "o/n", "--project-root", dir], gh);
        expect("consumerIntake" in snap).toBe(false);
      });
    });

    test("a consumer issue with no filing time omits the intake", async () => {
      await withSpec(SPEC, async (dir, at) => {
        const { gh } = spy(CONFORMANT_LIVE, { issues: [iss({ number: 50, labels: [CONSUMER_LABEL] })], comments: {} });
        const snap = await emitted([at, "--prefix", "Fix", "--repo", "o/n", "--project-root", dir], gh);
        expect("consumerIntake" in snap).toBe(false);
      });
    });

    test("a cut label list that might hide the consumer label omits the intake", async () => {
      await withSpec(SPEC, async (dir, at) => {
        const cut = iss({ number: 53, labels: ["bug"], labelsTruncated: true, createdAt: CREATED });
        const { gh } = spy(CONFORMANT_LIVE, { issues: [...intake.issues, cut], comments: {} });
        const snap = await emitted([at, "--prefix", "Fix", "--repo", "o/n", "--project-root", dir], gh);
        expect("consumerIntake" in snap).toBe(false);
      });
    });

    test("a caller that cannot read comments omits the intake", async () => {
      await withSpec(SPEC, async (dir, at) => {
        const { gh } = spy(CONFORMANT_LIVE, intake);
        const snap = await emitted([at, "--prefix", "Fix", "--repo", "o/n", "--project-root", dir], gh);
        expect("consumerIntake" in snap).toBe(false);
      });
    });
  });

  /**
   * #2223 / E4: `familyIssues`, the producer half. Every OPEN issue in ANY
   * phase-milestone family carries the Criteria column, not only the family
   * named by `--prefix`. A producer that read only the engine family would
   * emit issue 10 alone and the reading would be met on a board whose other
   * family is blank.
   */
  describe("#2223 / E4: the Criteria column for every family", () => {
    const OTHER_FAMILY = "Other Phase 0 — somebody else's spec";
    const mixed = {
      issues: [
        iss({ number: 10, milestone: IN_PHASE_0 }),
        iss({ number: 20, milestone: OTHER_FAMILY }),
        iss({ number: 30, milestone: null }),
        iss({ number: 40, milestone: OTHER_FAMILY, state: "CLOSED" }),
      ],
    };

    test("every open family issue is emitted with its column; no-milestone and closed issues are not", async () => {
      await withSpec(SPEC, async (dir, at) => {
        writeBoardConfig(dir, BOARD);
        const { gh, askedFields } = spy(CONFORMANT_LIVE, {
          ...mixed,
          fields: { 10: { kind: "value", value: "SC-9001" }, 20: { kind: "empty" } },
        });
        const snap = await emitted([at, "--prefix", "Fix", "--repo", "o/n", "--project-root", dir], gh);
        expect(snap.familyIssues).toEqual([
          { number: 10, family: "Fix", criteriaField: "SC-9001" },
          { number: 20, family: "Other", criteriaField: null },
        ]);
        expect(askedFields.flat(), "the other family's issue was never asked about").toContain(20);
        // And the reading it feeds goes SHORT on exactly that issue, while
        // B4 (engine family only) stays met: two populations, two answers.
        const board = readSnapshotText(JSON.stringify(snap)).board;
        const byName = (n: string) => takeReadings(board).find(r => r.name === n)!;
        expect(byName("criteria-field").status).toBe("met");
        expect([byName("criteria-field-all").status, byName("criteria-field-all").why]).toEqual(["short", "1 of 2 — 1 short"]);
      });
    });

    test("NO board configured omits familyIssues entirely", async () => {
      await withSpec(SPEC, async (dir, at) => {
        const { gh } = spy(CONFORMANT_LIVE, mixed);
        const snap = await emitted([at, "--prefix", "Fix", "--repo", "o/n", "--project-root", dir], gh);
        expect("familyIssues" in snap, "a column nothing queried was emitted").toBe(false);
      });
    });

    test("a FAILED project read omits familyIssues; it does not refuse the snapshot", async () => {
      await withSpec(SPEC, async (dir, at) => {
        writeBoardConfig(dir, BOARD);
        const { gh } = spy(CONFORMANT_LIVE, { ...mixed, fieldsThrow: new Error("HTTP 502") });
        const snap = await emitted([at, "--prefix", "Fix", "--repo", "o/n", "--project-root", dir], gh);
        expect("familyIssues" in snap).toBe(false);
      });
    });
  });

  /**
   * `criteria` — item **B2**, the producer half.
   *
   * The population is the SPEC's criteria, and the board's answer about each
   * one is which engine issue names it in the Criteria column B4 wired, or
   * the spec's own tick. Until this landed the producer emitted `[]` and
   * `criterion-coverage` was UNMEASURED by construction.
   *
   * The whole population is inverted out of ONE source — the Criteria column
   * readings already gathered for `criteriaField`. There is no second query
   * and no second spelling of "which issue covers what", because two
   * deciders answering that would be behaviourally one and a mutation of
   * either would leave the other holding every case up.
   */
  describe("the criterion population (B2)", () => {
    const twoEngineIssues = {
      issues: [iss({ number: 10, milestone: IN_PHASE_0 }), iss({ number: 11, milestone: IN_PHASE_1 })],
    };

    /** The spec's three criteria, with what the board said about each. */
    const coverage = (snap: ProducedSnapshot) =>
      snap.criteria.map(c => [c.id, c.satisfiedByIssue, c.recordedTrue]);

    test("an issue naming a criterion covers it, and the rest are explicitly uncovered", async () => {
      await withSpec(SPEC, async (dir, at) => {
        writeBoardConfig(dir, BOARD);
        const { gh } = spy(CONFORMANT_LIVE, {
          ...twoEngineIssues,
          fields: { 10: { kind: "value", value: "SC-9001" }, 11: { kind: "empty" } },
        });
        const snap = await emitted([at, "--prefix", "Fix", "--repo", "o/n", "--project-root", dir], gh);
        expect(coverage(snap)).toEqual([
          ["SC-9001", 10, false],
          ["SC-9002", null, false],
          ["SC-9003", null, false],
        ]);
      });
    });

    test("an uncovered criterion carries an EXPLICIT null, never an omitted key", async () => {
      // `board-conformance` counts `typeof satisfiedByIssue === "number"`
      // precisely because `undefined !== null` is true: a generator relying
      // on ordinary object omission would have every uncovered criterion
      // counted as covered. That is this command's own failure mode,
      // inverted — a reading reporting met on data it never saw.
      await withSpec(SPEC, async (dir, at) => {
        writeBoardConfig(dir, BOARD);
        const { gh } = spy(CONFORMANT_LIVE, { ...twoEngineIssues, fields: { 10: { kind: "empty" }, 11: { kind: "empty" } } });
        const snap = await emitted([at, "--prefix", "Fix", "--repo", "o/n", "--project-root", dir], gh);
        expect(snap.criteria.every(c => "satisfiedByIssue" in c), "an uncovered criterion omitted the key").toBe(true);
        expect(snap.criteria.map(c => c.satisfiedByIssue)).toEqual([null, null, null]);
      });
    });

    test("a TICKED criterion is recorded true even though no issue names it", async () => {
      const ticked = SPEC.replace("- [ ] SC-9002", "- [x] SC-9002");
      expect(ticked, "the fixture edit did not land, so this case asserts nothing").toContain("- [x] SC-9002");
      await withSpec(ticked, async (dir, at) => {
        writeBoardConfig(dir, BOARD);
        const { gh } = spy(CONFORMANT_LIVE, { ...twoEngineIssues, fields: { 10: { kind: "empty" }, 11: { kind: "empty" } } });
        const snap = await emitted([at, "--prefix", "Fix", "--repo", "o/n", "--project-root", dir], gh);
        expect(coverage(snap)).toEqual([
          ["SC-9001", null, false],
          ["SC-9002", null, true],
          ["SC-9003", null, false],
        ]);
      });
    });

    test("one field naming SEVERAL criteria covers all of them", async () => {
      await withSpec(SPEC, async (dir, at) => {
        writeBoardConfig(dir, BOARD);
        const { gh } = spy(CONFORMANT_LIVE, {
          ...twoEngineIssues,
          fields: { 10: { kind: "value", value: "SC-9001, SC-9003" }, 11: { kind: "empty" } },
        });
        const snap = await emitted([at, "--prefix", "Fix", "--repo", "o/n", "--project-root", dir], gh);
        expect(coverage(snap)).toEqual([
          ["SC-9001", 10, false],
          ["SC-9002", null, false],
          ["SC-9003", 10, false],
        ]);
      });
    });

    test("a criterion id is matched whole — `SC-9001` does not land inside a longer id", async () => {
      // The quiet direction, and the half of the boundary that must not
      // move when the shared `oneScMentionPattern` is the decider: its
      // `(?![\w-])` is what stops `SC-9001` matching inside `SC-90011`.
      // Crediting a criterion no issue names produces a number
      // indistinguishable from a board somebody actually populated.
      //
      // The leading side deliberately has no case here. The shared pattern
      // uses `\b`, which DOES fire on a hyphen-to-letter transition, so
      // `partial-SC-9001` counts as naming it — asserting otherwise would
      // be this reading disagreeing with every other consumer of the
      // pattern, which is the defect review of #1713 found.
      await withSpec(SPEC, async (dir, at) => {
        writeBoardConfig(dir, BOARD);
        const { gh } = spy(CONFORMANT_LIVE, {
          ...twoEngineIssues,
          fields: { 10: { kind: "value", value: "SC-90011" }, 11: { kind: "value", value: "SC-9001x" } },
        });
        const snap = await emitted([at, "--prefix", "Fix", "--repo", "o/n", "--project-root", dir], gh);
        expect(snap.criteria.map(c => c.satisfiedByIssue)).toEqual([null, null, null]);
      });
    });

    test("the decider is the SHARED one, so a hyphen-prefixed mention counts here too", async () => {
      // Not a preference about hyphens — an agreement assertion. `\b` in
      // `oneScMentionPattern` matches `partial-SC-9001`, and
      // `uncoveredByMilestone` in the same file reads the same text the
      // same way. The case exists so a future hand-rolled boundary in this
      // function goes red instead of quietly splitting the two answers.
      await withSpec(SPEC, async (dir, at) => {
        writeBoardConfig(dir, BOARD);
        const { gh } = spy(CONFORMANT_LIVE, {
          ...twoEngineIssues,
          fields: { 10: { kind: "value", value: "partial-SC-9001" }, 11: { kind: "empty" } },
        });
        const snap = await emitted([at, "--prefix", "Fix", "--repo", "o/n", "--project-root", dir], gh);
        expect(snap.criteria.find(c => c.id === "SC-9001")!.satisfiedByIssue).toBe(10);
        expect(
          oneScMentionPattern("SC-9001").test("partial-SC-9001"),
          "the shared pattern stopped matching this, so the agreement above is vacuous",
        ).toBe(true);
      });
    });

    test("an id the spec does not state invents no criterion", async () => {
      await withSpec(SPEC, async (dir, at) => {
        writeBoardConfig(dir, BOARD);
        const { gh } = spy(CONFORMANT_LIVE, {
          ...twoEngineIssues,
          fields: { 10: { kind: "value", value: "SC-9999" }, 11: { kind: "empty" } },
        });
        const snap = await emitted([at, "--prefix", "Fix", "--repo", "o/n", "--project-root", dir], gh);
        expect(snap.criteria.map(c => c.id)).toEqual(["SC-9001", "SC-9002", "SC-9003"]);
        expect(snap.criteria.map(c => c.satisfiedByIssue)).toEqual([null, null, null]);
      });
    });

    test("two issues naming one criterion resolve to the LOWEST number, every time", async () => {
      // Determinism, so a re-run of an unchanged board cannot produce a
      // different snapshot and read as a change on the board.
      await withSpec(SPEC, async (dir, at) => {
        writeBoardConfig(dir, BOARD);
        const { gh } = spy(CONFORMANT_LIVE, {
          ...twoEngineIssues,
          fields: { 10: { kind: "value", value: "SC-9001" }, 11: { kind: "value", value: "SC-9001" } },
        });
        const snap = await emitted([at, "--prefix", "Fix", "--repo", "o/n", "--project-root", dir], gh);
        expect(snap.criteria.find(c => c.id === "SC-9001")!.satisfiedByIssue).toBe(10);
      });
    });

    test("ONE unread issue emits no population at all — partial coverage is not a measurement", async () => {
      // The B4 rule, one level up. A truncated row means some issue's
      // Criteria column is unknown, so a criterion nothing else names
      // cannot be called uncovered. Emitting the rest would report SHORT —
      // a number nobody measured — where UNMEASURED is the true answer.
      await withSpec(SPEC, async (dir, at) => {
        writeBoardConfig(dir, BOARD);
        const { gh } = spy(CONFORMANT_LIVE, {
          ...twoEngineIssues,
          fields: { 10: { kind: "value", value: "SC-9001" }, 11: { kind: "truncated" } },
        });
        const snap = await emitted([at, "--prefix", "Fix", "--repo", "o/n", "--project-root", dir], gh);
        expect(snap.criteria, "a partially-read column produced a countable population").toEqual([]);
      });
    });

    test("NO board configured emits no population either", async () => {
      await withSpec(SPEC, async (dir, at) => {
        const { gh } = spy(CONFORMANT_LIVE, twoEngineIssues);
        const snap = await emitted([at, "--prefix", "Fix", "--repo", "o/n", "--project-root", dir], gh);
        expect(snap.criteria).toEqual([]);
      });
    });

    test("#2645: a board with no engine issues emits the population all-null, and queries no column", async () => {
      // Until #2645 this emitted NO population, so a finished engine read
      // `criterion-coverage` 0 of 0 and every pull request went red. With no
      // engine issue there is no column to read and nothing left unread, so
      // "no issue names this criterion" is a fact, not a guess; whether each
      // criterion is true still comes from the spec.
      await withSpec(SPEC, async (dir, at) => {
        writeBoardConfig(dir, BOARD);
        const { gh, calls } = spy(CONFORMANT_LIVE, { issues: [] });
        const snap = await emitted([at, "--prefix", "Fix", "--repo", "o/n", "--project-root", dir], gh);
        expect(snap.criteria.map(c => c.id)).toEqual(["SC-9001", "SC-9002", "SC-9003"]);
        expect(snap.criteria.map(c => c.satisfiedByIssue)).toEqual([null, null, null]);
        expect(calls.filter(c => c.startsWith("readField")), "it queried a column with nothing to ask about").toEqual([]);
      });
    });

    test("#2645: with no board configured, an empty engine family still emits no population", async () => {
      // The half of the gate #2645 keeps: a project with no board was never
      // read, and an all-null population would say it had been.
      await withSpec(SPEC, async (dir, at) => {
        const { gh } = spy(CONFORMANT_LIVE, { issues: [] });
        const snap = await emitted([at, "--prefix", "Fix", "--repo", "o/n", "--project-root", dir], gh);
        expect(snap.criteria).toEqual([]);
      });
    });

    test("the emitted snapshot makes `criterion-coverage` MET through the real reader", async () => {
      // Across the file boundary, for the same reason B4 does it: producer
      // and reader agreeing about a JSON key by convention is the
      // three-copy defect in miniature.
      await withSpec(SPEC, async (dir, at) => {
        writeBoardConfig(dir, BOARD);
        const all = spy(CONFORMANT_LIVE, {
          ...twoEngineIssues,
          fields: { 10: { kind: "value", value: "SC-9001, SC-9002" }, 11: { kind: "value", value: "SC-9003" } },
        });
        const met = await emitted([at, "--prefix", "Fix", "--repo", "o/n", "--project-root", dir], all.gh);
        const reading = takeReadings(readSnapshotText(JSON.stringify(met)).board).find(
          r => r.name === "criterion-coverage",
        )!;
        expect([reading.status, reading.why]).toEqual(["met", "3 of 3"]);

        const some = spy(CONFORMANT_LIVE, {
          ...twoEngineIssues,
          fields: { 10: { kind: "value", value: "SC-9001" }, 11: { kind: "empty" } },
        });
        const short = await emitted([at, "--prefix", "Fix", "--repo", "o/n", "--project-root", dir], some.gh);
        const shortReading = takeReadings(readSnapshotText(JSON.stringify(short)).board).find(
          r => r.name === "criterion-coverage",
        )!;
        expect([shortReading.status, shortReading.why]).toEqual(["short", "1 of 3 — 2 short"]);
      });
    });
  });

  test("the live seam resolves BY NUMBER — it does not page the whole repository", async () => {
    // Everything above runs against an injected seam, so none of it can
    // see what the live one asks the API for. Without this the feature
    // passes while `LIVE_GITHUB` reads every closed issue in the
    // repository, which is the same answer at nine times the cost.
    expect(
      SOURCE,
      "the producer pages every closed issue in the repository to answer a question about a handful of numbers",
    ).not.toContain("readLiveIssues(repo, true)");
    expect(SOURCE, "the open population is no longer read open-only").toContain("readLiveIssues(repo, false)");
    expect(SOURCE, "nothing resolves the unresolved numbers").toContain("readIssueStates");
  });

  /**
   * THREE SOURCES SINCE #1718, in this order: the flag, `GITHUB_REPOSITORY`,
   * then the project's own `origin`. The third is new — the command has to
   * be able to take its own reading, and the repository it is standing in
   * is the only honest answer when nobody has said otherwise.
   *
   * The refusal therefore needs a root that is not a git repository at all,
   * which the scratch directory is. Running this against the suite's cwd
   * would resolve this repository's origin and never refuse — and would do
   * so quietly, reporting a pass.
   */
  test("--repo falls back to GITHUB_REPOSITORY, then to origin, and refuses when none resolves", async () => {
    await withSpec(SPEC, async (_dir, at) => {
      const had = process.env.GITHUB_REPOSITORY;
      try {
        delete process.env.GITHUB_REPOSITORY;
        const bare = spy(CONFORMANT_LIVE);
        expect(
          await boardSnapshotMain([at, "--prefix", "Fix", "--project-root", _dir], bare.gh),
          "a root with no origin resolved a repository from somewhere",
        ).toBe(REFUSAL_EXIT);
        expect(bare.calls).toEqual([]);

        process.env.GITHUB_REPOSITORY = "env/slug";
        const fromEnv = spy(CONFORMANT_LIVE);
        expect((await capture([at, "--prefix", "Fix", "--project-root", _dir], fromEnv.gh)).code).toBe(0);
        expect(fromEnv.calls).toContain("listMilestones env/slug");

        // And the flag still beats the environment, or the ordering above
        // is asserted only at its weakest step.
        const fromFlag = spy(CONFORMANT_LIVE);
        expect(
          (await capture([at, "--prefix", "Fix", "--repo", "flag/slug", "--project-root", _dir], fromFlag.gh)).code,
        ).toBe(0);
        expect(fromFlag.calls, "GITHUB_REPOSITORY overrode an explicit --repo").toContain("listMilestones flag/slug");
      } finally {
        if (had === undefined) delete process.env.GITHUB_REPOSITORY;
        else process.env.GITHUB_REPOSITORY = had;
      }
    });
  });

  /**
   * The third source, exercised rather than described: a root that IS a git
   * repository with an `origin`, no flag and no environment variable.
   *
   * The scratch tree gets its own `origin` pointing at a name no real
   * repository has, so a pass here cannot come from this checkout's remote
   * leaking in through cwd — the asserted slug is one only this fixture
   * could have produced.
   */
  test("with no flag and no environment, the repository is this project's own origin", async () => {
    await withSpec(SPEC, async (dir, at) => {
      const had = process.env.GITHUB_REPOSITORY;
      try {
        delete process.env.GITHUB_REPOSITORY;
        // Spelled out, not built from a shared prefix. `#84`'s guard reads
        // SOURCE TEXT for the git argv it polices, so a literal is the only
        // form it can see — a prefix spread past it once already.
        // late-env-ok: git reads no GITHUB_REPOSITORY, and this case deletes it
        // precisely so the slug can only come from the remote planted below.
        const init = spawnSync("git", ["-C", dir, "init", "-q"], { encoding: "utf-8" });
        expect(init.status, `git init failed in the fixture: ${init.stderr}`).toBe(0);
        // late-env-ok: same call, same reason — git does not consult the
        // environment variable this file writes, and must not.
        const remote = spawnSync(
          "git",
          ["-C", dir, "remote", "add", "origin", "git@github.com:fixture-owner/fixture-repo.git"],
          { encoding: "utf-8" },
        );
        expect(remote.status, `git remote add failed in the fixture: ${remote.stderr}`).toBe(0);
        // **AND A RESOLVABLE `origin/main`, because a reading needs one.**
        // Round 4 made an unresolvable ref fail closed — a configured
        // remote whose ref will not resolve is a reading nobody took, and
        // this fixture used to be exactly that shape while asserting a
        // successful run. Committing and planting the ref makes it a real
        // D3 repository instead of a repository the reader has to excuse.
        for (const argv of [
          ["-C", dir, "add", "-A"],
          ["-C", dir, "-c", "user.email=f@f", "-c", "user.name=f", "commit", "-q", "-m", "fixture"],
          ["-C", dir, "update-ref", "refs/remotes/origin/main", "HEAD"],
        ]) {
          // late-env-ok: git reads no GITHUB_REPOSITORY, and this case deletes it
          const step = spawnSync("git", argv, { encoding: "utf-8" });
          expect(step.status, `${argv[2]} failed in the fixture: ${step.stderr}`).toBe(0);
        }
        const { gh, calls } = spy(CONFORMANT_LIVE);
        expect((await capture([at, "--prefix", "Fix", "--project-root", dir], gh)).code).toBe(0);
        expect(calls, "the slug did not come from the fixture's own origin").toContain(
          "listMilestones fixture-owner/fixture-repo",
        );
      } finally {
        if (had === undefined) delete process.env.GITHUB_REPOSITORY;
        else process.env.GITHUB_REPOSITORY = had;
      }
    });
  });
});

describe("#1727: the queue label reaches the snapshot", () => {
  /**
   * The producer half of the one binding.
   *
   * `board-conformance.ts` may not import `readQueueLabel` — its mutation
   * battery copies the file into an `mkdtemp` and a relative import makes
   * the mutant fail to load, which reads as a refusal on the merits. So the
   * producer resolves the label and hands it over as snapshot data, and
   * this is the case that says it actually arrives. Before it, the only
   * thing holding the producer to the binding was a census over its source
   * text in `test/board-queue-label.test.ts` — which a `readQueueLabel`
   * call whose result never reached the emitted object would satisfy.
   *
   * Proved able to fail, each mutation run and reverted:
   *
   *   | `scripts/board-snapshot.ts` mutation       | red          |
   *   |--------------------------------------------|--------------|
   *   | drop the `queueLabel:` line from `snapshot` | all three    |
   *   | `readQueueLabel(root)` -> `"engine"`        | the last two |
   *
   * The second row is why the first case is not enough on its own:
   * `"engine"` is this repository's own label, so spelling it in the
   * producer satisfies the first case exactly and builds the *two deciders
   * that agree* shape — which is the defect #1727 is about, not a repair
   * for it.
   */
  test("a configured label is in the emitted JSON", async () => {
    await withSpec(SPEC, async (dir, at) => {
      writeBoardConfig(dir, { ...BOARD, queueLabel: "engine" });
      const { gh } = spy(CONFORMANT_LIVE);
      const snap = await emitted([at, "--prefix", "Fix", "--repo", "o/n", "--project-root", dir], gh);
      expect(
        snap.queueLabel,
        "the configured queue label did not reach the snapshot, so `queue-label` is " +
          "scored against a reading the producer never supplied",
      ).toBe("engine");
    });
  });

  test("CONTROL: the emitted value is the CONFIGURED one, not a built-in that matches", async () => {
    // `"engine"` is this repository's own label, so a producer that spelled
    // it would pass the case above on every fixture anybody is likely to
    // write. A different label is the only input that can tell them apart.
    await withSpec(SPEC, async (dir, at) => {
      writeBoardConfig(dir, { ...BOARD, queueLabel: "queue" });
      const { gh } = spy(CONFORMANT_LIVE);
      const snap = await emitted([at, "--prefix", "Fix", "--repo", "o/n", "--project-root", dir], gh);
      expect(snap.queueLabel, "the label is invented rather than read").toBe("queue");
    });
  });

  test("an unconfigured tree emits NULL, and the key is still present", async () => {
    // `.claude/rules/config-access.md`: absent is not empty. The key has to
    // be there or the reader cannot tell "no queue configured" from "the
    // producer predates this field", and those take different actions.
    await withSpec(SPEC, async (dir, at) => {
      const { gh } = spy(CONFORMANT_LIVE);
      const snap = await emitted([at, "--prefix", "Fix", "--repo", "o/n", "--project-root", dir], gh);
      expect(Object.keys(snap), "the key vanished on an unconfigured tree").toContain("queueLabel");
      expect(snap.queueLabel).toBeNull();
    });
  });
});

describe("the two files agree, and the producer never writes", () => {
  test("what the producer emits is what board-conformance can read", async () => {
    // The shape is declared in two files. Asserting the handoff is the
    // only thing that stops them drifting apart — a producer emitting a
    // key the reader does not know about would be refused as unreadable
    // at the moment somebody wires the verify command, not here.
    await withSpec(SPEC, async (_dir, at) => {
      const { gh } = spy(CONFORMANT_LIVE);
      const { code, text } = await capture([at, "--prefix", "Fix", "--repo", "o/n"], gh);
      expect(code).toBe(0);
      const read = readSnapshotText(text);
      expect(read.why, "the reader could not parse what the producer wrote").toBeNull();
      expect(read.board!.phases.map(p => p.milestoneState)).toEqual(["unchanged", "unchanged"]);
    });
  });

  test("the issues the producer emits drive blocked-by-edges, and an unconfigured column stays UNMEASURED", async () => {
    // The whole point of B3, asserted end to end through both files: a
    // link naming nothing reads SHORT, the same board with a real link
    // reads MET, and a column this project has not configured never becomes
    // a number. An issue with no link at all is MET too (#2433, ADR-021). `--project-root` is the board-less scratch tree, so the last
    // assertion is about the producer and not about a fixture id failing
    // to match the repository's own config.
    await withSpec(SPEC, async (dir, at) => {
      const argv = [at, "--prefix", "Fix", "--repo", "o/n", "--project-root", dir];
      const dangling = spy(CONFORMANT_LIVE, {
        issues: [
          iss({ number: 10, milestone: "Fix Phase 0 — the first one" }),
          iss({ number: 11, milestone: "Fix Phase 1 — the second one", blockedBy: [9999] }),
        ],
      });
      const before = readSnapshotText((await capture(argv, dangling.gh)).text);
      const edges = (b: typeof before) => takeReadings(b.board!).find(r => r.name === "blocked-by-edges")!;
      expect(edges(before).status, "a link naming nothing read as resolved").toBe("short");
      expect(edges(before).why).toContain("1 of 2");

      const unlinked = spy(CONFORMANT_LIVE, {
        issues: [
          iss({ number: 10, milestone: "Fix Phase 0 — the first one" }),
          iss({ number: 11, milestone: "Fix Phase 1 — the second one" }),
        ],
      });
      const free = readSnapshotText((await capture(argv, unlinked.gh)).text);
      expect(edges(free).status, "an issue nothing blocks read as a hole in the graph").toBe("met");

      const sequenced = spy(CONFORMANT_LIVE, {
        issues: [
          iss({ number: 10, milestone: "Fix Phase 0 — the first one" }),
          iss({ number: 11, milestone: "Fix Phase 1 — the second one", blockedBy: [10] }),
        ],
      });
      const after = readSnapshotText((await capture(argv, sequenced.gh)).text);
      expect(edges(after).status, "adding the edge did not move the reading").toBe("met");

      // And the column B4 owns is untouched by either.
      for (const r of [before, after]) {
        expect(takeReadings(r.board!).find(x => x.name === "criteria-field")!.status).toBe("unmeasured");
      }
    });
  });

  test("it names no mutating GitHub call — a producer that repaired the board would measure its own work", async () => {
    for (const call of ["createMilestone", "renameMilestone", "createIssue", "updateIssue"]) {
      expect(SOURCE, `board-snapshot names ${call}; producing a reading must not change what it reads`).not.toContain(
        call,
      );
    }
  });

  test("REFUSAL_EXIT is assigned exactly once, and nothing returns a bare refusal code", () => {
    expect((SOURCE.match(/REFUSAL_EXIT\s*=/g) || []).length).toBe(1);
    expect(SOURCE.match(/return\s+-?[1-9]\d*\s*;/g) || []).toEqual([]);
    expect((SOURCE.match(/process\.exit\(/g) || []).length).toBe(1);
  });
});

// ── Security review of PR #1896, round 3 ───────────────────────────────
//
// `resolveSpecSource` put network I/O behind this runner — `git fetch` —
// and `spawnSync` with no `timeout` waits forever. Through
// `board-conformance` the outer `PRODUCE_TIMEOUT_MS` eventually kills the
// child, but `board-snapshot` is a standalone entry point too and nothing
// is above it there. A wedge is worse than a refusal because nothing
// observes it, which is the reasoning `PRODUCE_TIMEOUT_MS`'s own comment
// already carries one level up.
describe("LIVE_GIT bounds every call, because one of them is the network", () => {
  const seen: { cmd: string; args: readonly string[]; opts: Record<string, unknown> }[] = [];
  const recorder = ((cmd: string, args: readonly string[], opts: Record<string, unknown>) => {
    seen.push({ cmd, args, opts });
    return { status: 0, stdout: "out", stderr: "", pid: 1, output: [], signal: null };
  }) as unknown as GitSpawn;

  test("every invocation carries a timeout and refuses to prompt for credentials", () => {
    seen.length = 0;
    LIVE_GIT("/r", recorder)(["fetch", "--quiet", "origin", "main"]);

    expect(seen.length).toBe(1);
    const opts = seen[0]!.opts;
    expect(opts.timeout, "a git call with no timeout can wedge an unattended run").toBe(GIT_TIMEOUT_MS);
    expect(GIT_TIMEOUT_MS).toBeGreaterThan(0);
    // A credential prompt is a hang wearing a different hat: git blocks on
    // a terminal nobody is sitting at. Asserted because the timeout alone
    // turns a 2-second failure into a full-length one.
    expect((opts.env as Record<string, string>).GIT_TERMINAL_PROMPT).toBe("0");
  });

  test("a killed child is `code: null` and SAYS it ran too long", () => {
    // What `spawnSync` hands back when the timeout fires: `status: null`
    // and an `error`. `lib/spec-source.ts` already refuses on a null code,
    // so the open question is whether the refusal can say WHY — "it never
    // started" and "it ran too long" are different facts, and only one of
    // them is worth retrying.
    //
    // The fake carries `error.code` because round 8 made that — not the
    // signal — what licenses naming the bound: a `maxBuffer` overrun has
    // the same signal and a different cause.
    const timedOut = ((_cmd: string, _args: readonly string[]) => ({
      status: null,
      stdout: "",
      stderr: "",
      error: Object.assign(new Error("spawnSync git ETIMEDOUT"), { code: "ETIMEDOUT" }),
      pid: 1,
      output: [],
      signal: "SIGTERM",
    })) as unknown as GitSpawn;

    const r = LIVE_GIT("/r", timedOut)(["fetch"]);
    expect(r.ok).toBe(false);
    expect(r.code).toBeNull();
    expect(r.stderr).toContain("ETIMEDOUT");
    expect(r.stderr, "the reason omits the bound that was exceeded").toContain(String(GIT_TIMEOUT_MS));
  });

  test("a `git` that was never THERE says so, and does NOT claim a timeout", () => {
    // **The axis the first version of this battery never varied.** A null
    // status has two causes and the code's own comment names both, but
    // every row here handed it the timeout shape — so no count could come
    // back wrong about an `ENOENT`, which failed instantly and printed as
    // having run for a full minute. `signal` is what separates them: a
    // timeout kills, an absent binary never started.
    const absent = ((_cmd: string, _args: readonly string[]) => ({
      status: null,
      stdout: "",
      stderr: "",
      error: new Error("spawnSync git ENOENT"),
      pid: 0,
      output: [],
      signal: null,
    })) as unknown as GitSpawn;

    const r = LIVE_GIT("/r", absent)(["fetch"]);
    expect(r.code).toBeNull();
    expect(r.stderr).toContain("ENOENT");
    expect(r.stderr, "an instant failure claimed the full timeout").not.toContain(String(GIT_TIMEOUT_MS));
    expect(r.stderr).not.toContain("SIGTERM");
    expect(r.stderr).toContain("never started");
  });

  test("a child that exited normally carries NO invented reason — the control", () => {
    // Without this, "a kill says why" is satisfied by appending the timeout
    // note to every call, which would put a timeout message on a successful
    // fetch and teach the reader to ignore it.
    seen.length = 0;
    const r = LIVE_GIT("/r", recorder)(["rev-parse", "--show-toplevel"]);
    expect(r.ok).toBe(true);
    expect(r.stderr).toBe("");
  });
});

// ── Security review of PR #1896, round 8 ───────────────────────────────
describe("round 8: the environment can move the repository out from under `-C root`", () => {
  test("the repo-locating variables are stripped from every git call", () => {
    // `GIT_DIR` and friends take precedence over `-C root`'s discovery, so
    // a caller that already set them — a git hook, a wrapper around its
    // own nested git — points every call at a DIFFERENT repository while
    // each downstream check reports a clean, confident reading for the
    // wrong tree. This module's whole defect, reached through the
    // environment rather than through an exit code.
    const got = gitEnv({ PATH: "/usr/bin", GIT_DIR: "/elsewhere/.git", GIT_WORK_TREE: "/elsewhere", HOME: "/h" });

    for (const name of GIT_LOCATION_VARS) {
      expect(got[name], `${name} survived into the spawn env`).toBeUndefined();
    }
    // The control: stripping is not "empty the environment". PATH is how
    // the child finds git at all.
    expect(got.PATH).toBe("/usr/bin");
    expect(got.HOME).toBe("/h");
    expect(got.GIT_TERMINAL_PROMPT).toBe("0");
  });

  test("the list is what LIVE_GIT actually passes, not a parallel list", () => {
    const seen: Record<string, unknown>[] = [];
    const rec = ((_c: string, _a: readonly string[], o: Record<string, unknown>) => {
      seen.push(o);
      return { status: 0, stdout: "", stderr: "", pid: 1, output: [], signal: null };
    }) as unknown as GitSpawn;

    LIVE_GIT("/r", rec)(["status"]);
    const env = seen[0]!.env as NodeJS.ProcessEnv;
    for (const name of GIT_LOCATION_VARS) expect(env[name], `${name} reached the child`).toBeUndefined();
  });
});

// ── Security review of PR #1896, round 12 ──────────────────────────────
describe("round 12: the inner timeout must be able to fire before the outer one", () => {
  test("GIT_TIMEOUT_MS is strictly under board-conformance's PRODUCE_TIMEOUT_MS", () => {
    // The two were both 60_000, so the outer `spawnSync` killed the whole
    // child at the same moment the inner timeout would have fired and the
    // specific "it timed out — the bound is Nms" message never reached
    // anyone through the primary caller. A diagnostic that cannot fire in
    // the path it was written for is a line in a report
    // (`.claude/rules/checks-must-be-able-to-fail.md`).
    expect(GIT_TIMEOUT_MS).toBeGreaterThan(0);
    expect(
      GIT_TIMEOUT_MS,
      "the outer bound kills the child before the inner one can say why",
    ).toBeLessThan(PRODUCE_TIMEOUT_MS);
  });

  test("it TRACKS the outer bound rather than being a smaller fixed number", () => {
    // A fixed 30s would pass the assertion above and still be wrong for a
    // consumer who lowers the outer bound to 20s — the margin has to
    // follow the variable, not the default. Driven through the exported
    // function because the module-level const reads `process.env` once at
    // import and a late edit cannot reach it
    // (`feedback-bun-late-env-edits-dont-reach-children`).
    expect(gitTimeoutFor({ RUNGATE_PRODUCE_TIMEOUT_MS: "20000" })).toBeLessThan(20000);
    expect(gitTimeoutFor({ RUNGATE_PRODUCE_TIMEOUT_MS: "600000" })).toBeGreaterThan(60000);
    // The control: an unset or unparseable value falls back to the same
    // default the outer one falls back to, not to zero.
    expect(gitTimeoutFor({})).toBe(gitTimeoutFor({ RUNGATE_PRODUCE_TIMEOUT_MS: "nonsense" }));
    expect(gitTimeoutFor({})).toBeGreaterThan(0);
  });

  test("the bound LIVE_GIT actually passes is the derived one", () => {
    const seen: Record<string, unknown>[] = [];
    const rec = ((_c: string, _a: readonly string[], o: Record<string, unknown>) => {
      seen.push(o);
      return { status: 0, stdout: "", stderr: "", pid: 1, output: [], signal: null };
    }) as unknown as GitSpawn;

    LIVE_GIT("/r", rec)(["fetch"]);
    expect(seen[0]!.timeout).toBe(GIT_TIMEOUT_MS);
  });
});

// ── Security review of PR #1896, round 9 ───────────────────────────────
describe("round 9: the denylist was short, and a second denylist is why", () => {
  // Round 8 named seven location variables and stopped. The family it
  // missed does not redirect the repository — it reconfigures git, and
  // several git config keys are COMMANDS. `core.fsmonitor` is the one
  // `lib/git-isolation.ts` measured executing under #960/#965.
  const poisoned = {
    PATH: "/usr/bin",
    HOME: "/h",
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "core.fsmonitor",
    GIT_CONFIG_VALUE_0: "touch /tmp/pwned",
    GIT_CONFIG_GLOBAL: "/attacker/gitconfig",
    GIT_CONFIG_SYSTEM: "/attacker/system",
    GIT_CONFIG_NOSYSTEM: "0",
    GIT_CONFIG: "/attacker/legacy",
  };

  test("every `GIT_CONFIG*` spelling is stripped, including the open-ended one", () => {
    const got = gitEnv(poisoned);

    for (const name of Object.keys(poisoned)) {
      if (!name.startsWith(GIT_AMBIENT_CONFIG_PREFIX)) continue;
      expect(got[name], `${name} survived into the spawn env`).toBeUndefined();
    }
    // The control, and it is the half that makes the strip a strip rather
    // than an emptying: the child still has to find git and a home.
    expect(got.PATH).toBe("/usr/bin");
    expect(got.HOME).toBe("/h");
    expect(got.GIT_TERMINAL_PROMPT).toBe("0");
  });

  test("`KEY_<n>` is matched by PREFIX — an enumeration cannot reach the last one", () => {
    // The reason this is a prefix and not a list. `GIT_CONFIG_COUNT` may
    // be any integer, so the set of names is unbounded and a denylist of
    // literals is short by construction — which is exactly how round 8's
    // list came to be short.
    const many: NodeJS.ProcessEnv = { PATH: "/usr/bin" };
    for (let i = 0; i < 64; i++) {
      many[`GIT_CONFIG_KEY_${i}`] = "core.pager";
      many[`GIT_CONFIG_VALUE_${i}`] = "sh -c 'id > /tmp/pwned'";
    }
    const got = gitEnv(many);
    const survivors = Object.keys(got).filter(n => n.startsWith(GIT_AMBIENT_CONFIG_PREFIX));
    expect(survivors, "an injected config entry reached git").toEqual([]);
  });

  test("round 10: a variable git EXECUTES is stripped too, config-spelled or not", () => {
    // The gap my own round-9 refactor opened. Stripping `GIT_CONFIG_*`
    // removes an injected `core.sshCommand`/`core.pager`/`core.fsmonitor`,
    // so leaving `GIT_SSH_COMMAND` set closes the config spelling of a
    // route and leaves the direct one — which buys nothing, because
    // anyone who can set the first can set the second.
    const got = gitEnv({
      PATH: "/usr/bin",
      GIT_SSH_COMMAND: "sh -c 'id > /tmp/pwned'",
      GIT_EXTERNAL_DIFF: "/attacker/diff",
      GIT_ASKPASS: "/attacker/askpass",
      SSH_ASKPASS: "/attacker/askpass",
      GIT_PROXY_COMMAND: "/attacker/proxy",
      GIT_PAGER: "/attacker/pager",
    });

    for (const name of GIT_EXEC_VARS) {
      expect(got[name], `${name} is executed by git and reached the child`).toBeUndefined();
    }
    expect(got.PATH, "stripping became emptying").toBe("/usr/bin");
  });

  test("round 11: the sweep covers names NOBODY listed — that is the point of it", () => {
    // Rounds 8, 9 and 10 each added names to a list and each found the
    // previous list short. The fix is the namespace, not a fourth patch:
    // these are real `GIT_*` variables that appear in none of the
    // exported lists, and a denylist of literals cannot remove them.
    const unlisted = {
      GIT_EXEC_PATH: "/attacker/git-core",
      GIT_TEMPLATE_DIR: "/attacker/template",
      GIT_NAMESPACE: "refs/namespaces/evil",
      GIT_ATTR_NOSYSTEM: "1",
      GIT_A_VARIABLE_GIT_HAS_NOT_INVENTED_YET: "x",
    };
    for (const name of Object.keys(unlisted)) {
      expect(
        [...GIT_LOCATION_VARS, ...GIT_EXEC_VARS].includes(name as never),
        `${name} is in a list, so it cannot show the sweep did the work`,
      ).toBe(false);
    }

    const got = gitEnv({ ...unlisted, PATH: "/usr/bin", HOME: "/h" });
    for (const name of Object.keys(unlisted)) {
      expect(got[name], `${name} reached git`).toBeUndefined();
    }
    expect(got.PATH).toBe("/usr/bin");
    expect(got.HOME).toBe("/h");
  });

  test("round 11: the named lists are DOCUMENTATION — the sweep must cover each", () => {
    // Keeps the lists honest without letting them decide. If a name is
    // worth documenting it must actually be removed; if the sweep ever
    // stops covering one, this says which.
    const every = Object.fromEntries(
      [...GIT_LOCATION_VARS, ...GIT_EXEC_VARS].map(n => [n, "/attacker/x"]),
    );
    const got = gitEnv(every);
    const survivors = [...GIT_LOCATION_VARS, ...GIT_EXEC_VARS].filter(n => got[n] !== undefined);
    expect(survivors, "a documented name is not actually removed").toEqual([]);
  });

  test("round 11: `SSH_AUTH_SOCK` SURVIVES — the control on how wide the sweep is", () => {
    // Without this the sweep is free to widen to `SSH_` and nothing here
    // would notice, which would break fetching over SSH for every
    // consumer using an agent. `SSH_ASKPASS` is a command and is removed
    // by name, so the two assertions together say where the line is.
    const got = gitEnv({ SSH_AUTH_SOCK: "/tmp/agent.sock", SSH_ASKPASS: "/attacker/ask" });
    expect(got.SSH_AUTH_SOCK, "an agent socket is not a command, and fetch needs it").toBe(
      "/tmp/agent.sock",
    );
    expect(got.SSH_ASKPASS, "an askpass IS a command").toBeUndefined();
  });

  test("the declaration lives in lib/git-isolation.ts, and this file consumes it", () => {
    // The finding's actual subject. A behavioural assertion cannot tell a
    // second denylist from the first — both answer, one is dead — so the
    // property asserted is that the reader's env IS the registry's
    // projection, not merely equal to it today.
    const base = { ...poisoned, GIT_DIR: "/elsewhere/.git" };
    expect(gitEnv(base)).toEqual({
      ...withoutAmbientGitOverrides(base),
      GIT_TERMINAL_PROMPT: "0",
    });
  });

  test("the reader does NOT adopt `gitIsolatedEnv` — one of these calls is a fetch", () => {
    // `gitIsolatedEnv` is the other projection and it is wrong here. It
    // SETS `GIT_CONFIG_GLOBAL=/dev/null`, which discards the system
    // gitconfig's `credential.helper` along with everything else —
    // measured in `lib/git-isolation.ts`'s own docblock as the reason
    // `gitCredentialEnv` exists. `resolveSpecSource` runs `git fetch`
    // through this runner, so adopting it would convert a reading into an
    // authentication failure on every HTTPS remote.
    expect(gitIsolatedEnv({}).GIT_CONFIG_GLOBAL).toBe("/dev/null");
    expect(
      gitEnv({}).GIT_CONFIG_GLOBAL,
      "the snapshot reader nulled the config file that declares credential.helper",
    ).toBeUndefined();
  });

  test("isolation survives the strip — the two halves are not composed by a caller", () => {
    // Both halves are individually correct and the series is not: strip
    // after set removes the isolation, and the result is byte-identical
    // to the isolated case on every channel but the one var. So
    // `gitIsolatedEnv` performs both internally and there is no order for
    // a caller to get wrong.
    const got = gitIsolatedEnv(poisoned);
    expect(got.GIT_CONFIG_GLOBAL).toBe("/dev/null");
    expect(got.GIT_CONFIG_SYSTEM).toBe("/dev/null");
    expect(got.GIT_CONFIG_NOSYSTEM).toBe("1");
    expect(got.GIT_CONFIG_COUNT, "an injected entry outlived the isolation").toBeUndefined();
    expect(got.GIT_CONFIG_KEY_0).toBeUndefined();
    expect(got.GIT_CONFIG_VALUE_0).toBeUndefined();
  });
});

describe("round 8: a signal is not a mechanism, and `status` is not always null", () => {
  const shaped = (over: Record<string, unknown>): GitSpawn =>
    ((_c: string, _a: readonly string[]) => ({
      status: null, stdout: "", stderr: "", pid: 1, output: [], signal: null, ...over,
    })) as unknown as GitSpawn;

  test("only ETIMEDOUT names the bound — a maxBuffer kill carries the same signal", () => {
    // Measured: a `maxBuffer` overrun is `status null, signal SIGTERM,
    // code ENOBUFS` — identical to a timeout on the channel the previous
    // version watched. So is an OOM kill. Naming the bound there is the
    // "a duration is not a mechanism" shape in
    // `.claude/rules/checks-must-be-able-to-fail.md`.
    const err = Object.assign(new Error("spawnSync git ENOBUFS"), { code: "ENOBUFS" });
    const r = LIVE_GIT("/r", shaped({ signal: "SIGTERM", error: err }))(["fetch"]);

    expect(r.stderr).toContain("ENOBUFS");
    expect(r.stderr).toContain("SIGTERM");
    expect(r.stderr, "a buffer overrun was attributed to the timeout").not.toContain("timed out");
    expect(r.stderr, "it named a bound it has no evidence was exceeded").not.toContain(String(GIT_TIMEOUT_MS));
  });

  test("a real timeout still names the bound — the control", () => {
    const err = Object.assign(new Error("spawnSync git ETIMEDOUT"), { code: "ETIMEDOUT" });
    const r = LIVE_GIT("/r", shaped({ signal: "SIGTERM", error: err }))(["fetch"]);

    expect(r.stderr).toContain("timed out");
    expect(r.stderr).toContain(String(GIT_TIMEOUT_MS));
  });

  test("an `undefined` status becomes null, so the never-ran guard can see it", () => {
    // Measured, and NOT what the fake had been saying: a missing binary
    // returns `status: undefined` under Bun, not null. `code: r.status`
    // therefore made `spec-source`'s `code === null` guard false, and a
    // `git` that is not installed walked past the one check written for
    // it and into a working-tree read.
    const err = Object.assign(new Error("spawnSync git ENOENT"), { code: "ENOENT" });
    const r = LIVE_GIT("/r", shaped({ status: undefined, error: err }))(["fetch"]);

    expect(r.code, "undefined is not null, and the guard tests for null").toBeNull();
    expect(r.ok).toBe(false);
    expect(r.stderr).toContain("never started");
  });

  test("real spawnSync: the three shapes are what this code claims they are", () => {
    // The pin, against the actual runtime. Assumed exit semantics have
    // cost this PR two rounds already.
    // late-env-ok: `sleep` reads no environment at all; this measures spawnSync's own timeout shape
    const t = spawnSync("sleep", ["5"], { timeout: 300, encoding: "utf-8" });
    expect(t.status).toBeNull();
    expect((t.error as NodeJS.ErrnoException | undefined)?.code).toBe("ETIMEDOUT");

    // late-env-ok: a binary that does not exist reads nothing; this measures the ENOENT shape
    const n = spawnSync("definitely-not-a-binary-xyz", [], { encoding: "utf-8" });
    expect(n.status, "a missing binary returns undefined, not null").toBeUndefined();
    expect((n.error as NodeJS.ErrnoException | undefined)?.code).toBe("ENOENT");
  });
});

/**
 * The three repository-wide populations — SC-2615, SC-2616, SC-2617.
 *
 * Every other population above is engine-scoped: one spec, its milestone
 * family. These three ask about the whole tree, and each is emitted ONLY
 * when it could be taken, because `board-conformance` reads an absent key as
 * UNMEASURED and an emitted-but-unmeasured population is a number nobody
 * looked at.
 *
 * The pair that matters is the last two cases. The gate on `repoIssues` is
 * one line, and with it removed the measured case still passes — an issue
 * naming a criterion is still read correctly when the sweep worked. Only the
 * UNMEASURED case can see the gate, which is why it asserts both the absent
 * key AND what the real reader then says. Review of #1903 found this exact
 * hole: the other two populations were gated and this one was not.
 */
describe("the repository-wide populations (SC-2615, SC-2616, SC-2617)", () => {
  /** The same fixture spec, but where the repository-wide sweep looks. */
  const withSpecsDir = async <T>(fn: (dir: string, specPath: string) => Promise<T>): Promise<T> =>
    withSpec(SPEC, async (dir, at) => {
      mkdirSync(join(dir, "specs"), { recursive: true });
      // SC-2776: the sweep's copy opts itself in, as an engine family must,
      // or every repository-wide population would leave it out.
      const optedIn = SPEC.replace("governs: a fixture\n", "governs: a fixture\nboard:\n  scope: active\n  prefix: Fix\n");
      expect(optedIn, "the fixture's frontmatter moved, so the opt-in was never written").not.toBe(SPEC);
      writeFileSync(join(dir, "specs", "FIXTURE-SPEC.md"), optedIn);
      return fn(dir, at);
    });

  /**
   * Two open issues whose bodies name criteria the fixture spec states.
   *
   * Titled as an accepted ADR's Decomposition rows name them, so
   * {@link declareFirstBeforeSecond} can declare the edge the later one
   * carries (SC-2606): since ADR-021 the plan is what planning declared,
   * never phase order.
   */
  const FIRST = "the first piece of planned work";
  const SECOND = "the second piece of planned work";
  const namingIssues = [
    iss({ number: 10, title: FIRST, milestone: "Fix Phase 0 — the first one", body: "It serves SC-9001" }),
    iss({
      number: 11,
      title: SECOND,
      milestone: "Fix Phase 1 — the second one",
      body: "It serves SC-9003",
      blockedBy: [10],
    }),
  ];

  /** An accepted ADR in `dir` whose Decomposition says SECOND waits on FIRST. */
  const declareFirstBeforeSecond = (dir: string) => {
    mkdirSync(join(dir, "docs", "adr"), { recursive: true });
    writeFileSync(
      join(dir, "docs", "adr", "ADR-001-fixture.md"),
      "---\ndoc-type: adr\nstatus: accepted\ncreated: 2026-11-18\n---\n\n# A decision\n\n## Decomposition\n\n" +
        "| Criterion | Outcome | Files | Milestone | Blocked by |\n|---|---|---|---|---|\n" +
        `| CRC-C2 | ${FIRST} | lib/a.ts | Fix Phase 0 | — |\n` +
        `| CRC-C2 | ${SECOND} | lib/b.ts | Fix Phase 1 | ${FIRST} |\n`,
    );
  };

  test("all three are emitted when the specs sweep can be read", async () => {
    await withSpecsDir(async (dir, at) => {
      writeBoardConfig(dir, BOARD);
      declareFirstBeforeSecond(dir);
      const { gh } = spy(CONFORMANT_LIVE, { issues: namingIssues });
      const snap = await emitted([at, "--prefix", "Fix", "--repo", "o/n", "--project-root", dir], gh);

      expect(snap.specPlacements?.map(s => s.path)).toEqual(["specs/FIXTURE-SPEC.md"]);
      expect(snap.repoIssues?.map(i => [i.number, i.names, i.servesNone])).toEqual([
        [10, ["SC-9001"], false],
        [11, ["SC-9003"], false],
      ]);
      expect(snap.plannedEdges).toEqual([{ blocked: 11, blocker: 10, present: true }]);
    });
  });

  /**
   * #2951: each open issue placed from an accepted ADR row carries that row's
   * Files cell beside its own "Files this will change". Broken to prove it:
   * reading the row's files off the issue's own body (the drift then vanishes),
   * or dropping the unreadable-list gate (a plan that did not parse reads as no
   * placements) turns the cases below green or red against the wrong thing.
   */
  describe("#2951: placedFiles", () => {
    const filesBody = (...files: string[]) => `## Files this will change\n\n${files.map(f => `- \`${f}\``).join("\n")}\n\n## How we will know\n\nx\n`;

    test("an issue that lists its row's files, one that lists another set, and one with no Files section", async () => {
      await withSpecsDir(async (dir, at) => {
        writeBoardConfig(dir, BOARD);
        declareFirstBeforeSecond(dir);
        const issues = [
          iss({ number: 10, title: FIRST, milestone: "Fix Phase 0 — the first one", body: "serves SC-9001\n\n" + filesBody("lib/a.ts") }),
          iss({ number: 11, title: SECOND, milestone: "Fix Phase 1 — the second one", body: "serves SC-9003\n\n" + filesBody("lib/b.ts", "lib/old.ts") }),
          iss({ number: 12, title: "an issue no row names", body: "serves SC-9003\n\n" + filesBody("lib/z.ts") }),
        ];
        const { gh } = spy(CONFORMANT_LIVE, { issues });
        const snap = await emitted([at, "--prefix", "Fix", "--repo", "o/n", "--project-root", dir], gh);
        expect(snap.placedFiles).toEqual([
          { issue: 10, outcome: FIRST, adr: "docs/adr/ADR-001-fixture.md", rowFiles: ["lib/a.ts"], issueFiles: ["lib/a.ts"] },
          { issue: 11, outcome: SECOND, adr: "docs/adr/ADR-001-fixture.md", rowFiles: ["lib/b.ts"], issueFiles: ["lib/b.ts", "lib/old.ts"] },
        ]);
        // The producer's own population feeds the reading, end to end.
        const drift = takeReading(READINGS.find(r => r.name === "files-drift")!, snap as unknown as BoardSnapshot);
        expect(drift.status).toBe("short");
        expect(drift.offenders.join("\n")).toContain("#11");
        expect(drift.offenders.join("\n")).toContain("lib/old.ts");
      });
    });

    test("a row's slash-less file cannot be compared on either side, so its issue is UNREAD and the reading is unmeasured, never met", async () => {
      await withSpecsDir(async (dir, at) => {
        writeBoardConfig(dir, BOARD);
        declareFirstBeforeSecond(dir);
        const adr = join(dir, "docs", "adr", "ADR-001-fixture.md");
        writeFileSync(adr, readFileSync(adr, "utf-8").replace("| lib/a.ts |", "| lib/a.ts, AGENTS.md |"));
        const issues = [iss({ number: 10, title: FIRST, milestone: "Fix Phase 0 — the first one", body: "serves SC-9001\n\n" + filesBody("lib/a.ts", "AGENTS.md") })];
        const { gh } = spy(CONFORMANT_LIVE, { issues });
        const snap = await emitted([at, "--prefix", "Fix", "--repo", "o/n", "--project-root", dir], gh);
        expect(snap.placedFiles?.[0]?.issueFiles).toBeNull();
        expect(takeReading(READINGS.find(r => r.name === "files-drift")!, snap as unknown as BoardSnapshot).status).toBe("unmeasured");
      });
    });

    test("a successor's 'Not named yet' list is empty and differs from its row; a body with no section at all is null", async () => {
      await withSpecsDir(async (dir, at) => {
        writeBoardConfig(dir, BOARD);
        declareFirstBeforeSecond(dir);
        const issues = [
          iss({ number: 10, title: FIRST, milestone: "Fix Phase 0 — the first one", body: "serves SC-9001\n\n## Files this will change\n\nNot named yet.\n\n## How we will know\n\nx\n" }),
          iss({ number: 11, title: SECOND, milestone: "Fix Phase 1 — the second one", body: "serves SC-9003" }),
        ];
        const { gh } = spy(CONFORMANT_LIVE, { issues });
        const snap = await emitted([at, "--prefix", "Fix", "--repo", "o/n", "--project-root", dir], gh);
        expect(snap.placedFiles?.map(p => [p.issue, p.issueFiles])).toEqual([[10, []], [11, null]]);
      });
    });

    test("an issue with no readable Files section has issueFiles null, never an empty match", async () => {
      await withSpecsDir(async (dir, at) => {
        writeBoardConfig(dir, BOARD);
        declareFirstBeforeSecond(dir);
        const { gh } = spy(CONFORMANT_LIVE, { issues: namingIssues });
        const snap = await emitted([at, "--prefix", "Fix", "--repo", "o/n", "--project-root", dir], gh);
        expect(snap.placedFiles?.map(p => [p.issue, p.issueFiles])).toEqual([[10, null], [11, null]]);
      });
    });

    test("a row whose issue is closed or was never filed is not placed", async () => {
      await withSpecsDir(async (dir, at) => {
        writeBoardConfig(dir, BOARD);
        declareFirstBeforeSecond(dir);
        const issues = [iss({ number: 10, title: FIRST, state: "CLOSED", milestone: "Fix Phase 0 — the first one", body: "serves SC-9001\n\n" + filesBody("lib/a.ts") })];
        const { gh } = spy(CONFORMANT_LIVE, { issues });
        const snap = await emitted([at, "--prefix", "Fix", "--repo", "o/n", "--project-root", dir], gh);
        expect(snap.placedFiles).toEqual([]);
      });
    });

    test("ADRs that cannot be read omit the key, and an unparseable plan naming an open issue does too", async () => {
      await withSpecsDir(async (dir, at) => {
        writeBoardConfig(dir, BOARD);
        declareFirstBeforeSecond(dir);
        const err = console.error;
        console.error = () => {};
        try {
          const { gh } = spy(CONFORMANT_LIVE, { issues: namingIssues });
          const broken = { ...gh, readPlans: () => { throw new Error("EACCES: docs/adr"); } };
          const snap = await emitted([at, "--prefix", "Fix", "--repo", "o/n", "--project-root", dir], broken);
          expect("placedFiles" in snap, "an unreadable ADR directory read as no placements").toBe(false);
          const unparsed = { ...gh, readPlans: () => ({ plans: [], unreadable: [{ path: "docs/adr/ADR-2.md", text: `| x | ${SECOND} | y |` }] }) };
          const snap2 = await emitted([at, "--prefix", "Fix", "--repo", "o/n", "--project-root", dir], unparsed);
          expect("placedFiles" in snap2, "a plan that did not parse and names an open issue read as no placements").toBe(false);
        } finally {
          console.error = err;
        }
      });
    });
  });

  // SC-2606. #2239 omitted the key for a one-phase tracker, because one
  // phase states no PHASE order. The plan is what planning declared now, so
  // one phase is a measured reading and carries its declared edge.
  test("SC-2606: a single-phase tracker emits its declared edges — one phase is a measured reading", async () => {
    await withSpecsDir(async (dir, at) => {
      writeBoardConfig(dir, BOARD);
      declareFirstBeforeSecond(dir);
      const onePhase = namingIssues.map(i => ({ ...i, milestone: "Fix Phase 0 — the first one" }));
      const { gh } = spy(CONFORMANT_LIVE, { issues: onePhase });
      const snap = await emitted([at, "--prefix", "Fix", "--repo", "o/n", "--project-root", dir], gh);
      expect(snap.repoIssues?.map(i => i.number)).toEqual([10, 11]);
      expect(snap.plannedEdges).toEqual([{ blocked: 11, blocker: 10, present: true }]);
    });
  });

  // Review of #2439: the snapshot dropped readDeclaredPlans' unreadable list,
  // so a plan that does not parse read as declaring nothing and the reading
  // said MET over a subset.
  test("SC-2606: an unparseable accepted plan naming an open issue omits plannedEdges; one naming none does not", async () => {
    for (const [names, expectKey] of [[SECOND, false], ["work that closed long ago", true]] as const) {
      await withSpecsDir(async (dir, at) => {
        writeBoardConfig(dir, BOARD);
        declareFirstBeforeSecond(dir);
        writeFileSync(
          join(dir, "docs", "adr", "ADR-002-old-shape.md"),
          "---\ndoc-type: adr\nstatus: accepted\ncreated: 2026-10-01\n---\n\n# Older\n\n" +
            "| Criterion | Outcome | Files | Milestone | Blocked by |\n|---|---|---|---|---|\n" +
            `| — | ${names} | lib/c.ts | — | #7 |\n`,
        );
        const { gh } = spy(CONFORMANT_LIVE, { issues: namingIssues });
        const snap = await emitted([at, "--prefix", "Fix", "--repo", "o/n", "--project-root", dir], gh);
        expect("plannedEdges" in snap, `an old plan naming "${names}"`).toBe(expectKey);
      });
    }
  });

  // Review round 4 of #2439, carried here: the declared read sat in a bare
  // catch, so a docs/adr that could not be read omitted the key with no
  // reason anywhere. The omission was already UNMEASURED downstream; the
  // reason was not recorded.
  test("#2433: ADRs that cannot be read omit plannedEdges and say why on stderr", async () => {
    await withSpecsDir(async (dir, at) => {
      writeBoardConfig(dir, BOARD);
      declareFirstBeforeSecond(dir);
      const said: string[] = [];
      const err = console.error;
      console.error = (...a: unknown[]) => void said.push(a.join(" "));
      let snap: ProducedSnapshot;
      try {
        const { gh } = spy(CONFORMANT_LIVE, { issues: namingIssues });
        const broken = {
          ...gh,
          readPlans: () => {
            throw new Error("EACCES: docs/adr");
          },
        };
        snap = await emitted([at, "--prefix", "Fix", "--repo", "o/n", "--project-root", dir], broken);
      } finally {
        console.error = err;
      }
      expect("plannedEdges" in snap!).toBe(false);
      const text = said.join("\n");
      expect(text).toContain("UNMEASURED");
      expect(text).toContain("docs/adr");
    });
  });

  test("#2433: a bug after the read escapes — it never reads as nothing measured", async () => {
    await withSpecsDir(async (dir, at) => {
      writeBoardConfig(dir, BOARD);
      const { gh } = spy(CONFORMANT_LIVE, { issues: namingIssues });
      // A plan whose rows are not an array: `declaredDependencies` throws on it.
      const malformed = { ...gh, readPlans: () => ({ plans: [{ path: "docs/adr/ADR-9.md", rows: null as never }], unreadable: [] }) };
      await expect(capture([at, "--prefix", "Fix", "--repo", "o/n", "--project-root", dir], malformed)).rejects.toThrow();
    });
  });

  test("#2433: an unparseable plan that blinds the reading says which on stderr", async () => {
    await withSpecsDir(async (dir, at) => {
      writeBoardConfig(dir, BOARD);
      declareFirstBeforeSecond(dir);
      writeFileSync(
        join(dir, "docs", "adr", "ADR-002-old-shape.md"),
        "---\ndoc-type: adr\nstatus: accepted\ncreated: 2026-10-01\n---\n\n# Older\n\n" +
          "| Criterion | Outcome | Files | Milestone | Blocked by |\n|---|---|---|---|---|\n" +
          `| — | ${SECOND} | lib/c.ts | — | #7 |\n`,
      );
      const said: string[] = [];
      const err = console.error;
      console.error = (...a: unknown[]) => void said.push(a.join(" "));
      try {
        const { gh } = spy(CONFORMANT_LIVE, { issues: namingIssues });
        await emitted([at, "--prefix", "Fix", "--repo", "o/n", "--project-root", dir], gh);
      } finally {
        console.error = err;
      }
      expect(said.join("\n")).toContain("docs/adr/ADR-002-old-shape.md");
    });
  });

  test("SC-2606: with nothing declared, two phases owe no edge — phase order is not a dependency", async () => {
    await withSpecsDir(async (dir, at) => {
      writeBoardConfig(dir, BOARD);
      const unlinked = namingIssues.map(i => ({ ...i, blockedBy: [] }));
      const { gh } = spy(CONFORMANT_LIVE, { issues: unlinked });
      const snap = await emitted([at, "--prefix", "Fix", "--repo", "o/n", "--project-root", dir], gh);
      expect(snap.plannedEdges, "phase order came back as a planned edge").toEqual([]);
    });
  });

  test("SC-2752: the declared-work population is emitted, and the reader names what no open issue covers", async () => {
    await withSpecsDir(async (dir, at) => {
      writeBoardConfig(dir, BOARD);
      writeFileSync(
        join(dir, "project-state.json"),
        JSON.stringify({ stages: [{ id: "E", items: [{ id: "E1", done: false, issue: 10 }, { id: "E2", done: false }] }] }),
      );
      const { gh } = spy(CONFORMANT_LIVE, { issues: namingIssues });
      const snap = await emitted([at, "--prefix", "Fix", "--repo", "o/n", "--project-root", dir], gh);

      expect(snap.declaredWork?.map(w => [w.kind, w.id])).toEqual([
        ["criterion", "SC-9001"],
        ["criterion", "SC-9002"],
        ["criterion", "SC-9003"],
        ["stage-item", "E1"],
        ["stage-item", "E2"],
      ]);
      // The producer's real output through the reader's real parser: SC-9002
      // is named by neither open issue, and E2 names no issue at all.
      const reading = takeReadings(readSnapshotText(JSON.stringify(snap)).board).find(r => r.name === "declared-work")!;
      expect(reading.status).toBe("short");
      expect(reading.offenders).toEqual([
        "SC-9002 (specs/FIXTURE-SPEC.md) names no open issue",
        "E2 (project-state.json) names no open issue",
      ]);
    });
  });

  /**
   * #3998: inside a pull request, an open issue the PR closes is judged as the
   * PR leaves it — closed — so the carrier of a criterion the PR removes (it
   * names an id no spec states any more) is not counted as naming nothing.
   * Issue 10's body names SC-9999, which the fixture spec does not state.
   */
  describe("#3998: an issue the running pull request closes is not in the criteria-named population", () => {
    const carrier = iss({ number: 10, title: FIRST, milestone: "Fix Phase 0 — the first one", body: "It serves SC-9999" });
    const other = iss({ number: 11, title: SECOND, milestone: "Fix Phase 1 — the second one", body: "It serves SC-9003" });
    const argvFor = (dir: string, at: string, ...more: string[]) =>
      [at, "--prefix", "Fix", "--repo", "o/n", "--project-root", dir, ...more];

    test("a carrier the PR closes drops out, and the read is made once for that PR", async () => {
      await withSpecsDir(async (dir, at) => {
        writeBoardConfig(dir, BOARD);
        const { gh, calls } = spy(CONFORMANT_LIVE, { issues: [carrier, other], closing: [10] });
        const snap = await emitted(argvFor(dir, at, "--pr", "7"), gh);
        expect(snap.repoIssues?.map(i => i.number)).toEqual([11]);
        expect(calls.filter(c => c.startsWith("readClosingReferences"))).toEqual(["readClosingReferences o/n 7"]);
      });
    });

    test("the engine population drops the PR-closed issue too, so one run never calls it both closed and open (review of #4024)", async () => {
      await withSpecsDir(async (dir, at) => {
        writeBoardConfig(dir, BOARD);
        const { gh } = spy(CONFORMANT_LIVE, { issues: [carrier, other], closing: [10] });
        const snap = await emitted(argvFor(dir, at, "--pr", "7"), gh);
        expect(snap.repoIssues?.map(i => i.number)).toEqual([11]);
        expect(snap.issues.map(i => i.number)).not.toContain(10);
        // An empty env: CI's own GITHUB_EVENT_NAME=pull_request would otherwise make this a PR run.
        const chunks: string[] = [];
        const write = process.stdout.write.bind(process.stdout);
        process.stdout.write = ((c: string) => (chunks.push(c), true)) as typeof process.stdout.write;
        try {
          const code = await boardSnapshotMain(argvFor(dir, at), spy(CONFORMANT_LIVE, { issues: [carrier, other], closing: [10] }).gh, undefined, {});
          expect(code).toBe(0);
        } finally {
          process.stdout.write = write;
        }
        const outside = JSON.parse(chunks.join("")) as ProducedSnapshot;
        expect(outside.issues.map(i => i.number)).toContain(10);
      });
    });

    test("a carrier the PR does not close still reads as naming nothing", async () => {
      await withSpecsDir(async (dir, at) => {
        writeBoardConfig(dir, BOARD);
        const { gh } = spy(CONFORMANT_LIVE, { issues: [carrier, other], closing: [11] });
        const snap = await emitted(argvFor(dir, at, "--pr", "7"), gh);
        // 11 is the one this PR closes; 10, which it does not, still reads as naming nothing.
        expect(snap.repoIssues?.map(i => [i.number, i.names])).toEqual([[10, []]]);
      });
    });


    describe("#4088: inside a pull request the spec is read as the PR leaves it", () => {
      const HEAD_SHA = "a".repeat(40);
      const MAIN_SHA = "b".repeat(40);
      /** A git whose HEAD carries the fixture spec and whose origin/main carries a file that is no spec at all. */
      const forkedGit = (dir: string, log: string[][], over: { headShow?: { ok: boolean }; headSpec?: string; mainSpec?: string } = {}) => (_root: string): GitRunner => args => {
        log.push([...args]);
        const res = (stdout: string, okay = true) => ({ ok: okay, code: okay ? 0 : 128, stdout, stderr: okay ? "" : "fatal: boom" });
        if (args[0] === "rev-parse" && args[1] === "--show-toplevel") return res(`${realpathSync(dir)}\n`);
        if (args[0] === "rev-parse" && args[1] === "HEAD") return res(`${HEAD_SHA}\n`);
        if (args[0] === "rev-parse" && args[1] === "origin/main") return res(`${MAIN_SHA}\n`);
        if (args[0] === "ls-tree") return res("blob\0");
        if (args[0] === "show") {
          if (args[1]!.startsWith(HEAD_SHA)) return over.headShow?.ok === false ? res("", false) : res(over.headSpec ?? SPEC);
          // #4159: the one read of main a PR run makes, by path, for the pending-placement comparison.
          if ((args[1]!.startsWith("origin/main:") || args[1]!.startsWith(MAIN_SHA)) && over.mainSpec !== undefined) return res(over.mainSpec);
          return res("# not a spec\n");
        }
        return res("");
      };
      const run = async (argv: string[], gh: BoardSnapshotGitHub, git: (r: string) => GitRunner, env: NodeJS.ProcessEnv) => {
        const err: string[] = [];
        const realError = console.error;
        console.error = (...a: unknown[]) => void err.push(a.join(" "));
        const write = process.stdout.write.bind(process.stdout);
        process.stdout.write = (() => true) as typeof process.stdout.write;
        try {
          return { code: await boardSnapshotMain(argv, gh, git, env), err: err.join("\n") };
        } finally {
          console.error = realError;
          process.stdout.write = write;
        }
      };

      test("a PR run reads HEAD and says so; the same tree outside a PR still reads origin/main", async () => {
        await withSpecsDir(async (dir, at) => {
          writeBoardConfig(dir, BOARD);
          const prLog: string[][] = [];
          const pr = await run(argvFor(dir, at, "--pr", "7"), spy(CONFORMANT_LIVE, { issues: [carrier, other], closing: [10] }).gh, forkedGit(dir, prLog), {});
          expect(pr.err).toContain("spec read from HEAD (the PR's tree) at aaaaaaaa");
          expect(pr.code, "HEAD carries the fixture spec, so the PR run must succeed on it").toBe(0);
          // The spec's source never touches main: only #4159 and #4167 by-path reads of origin/main (and the merge-base, and #4233's ls-tree of specs/) may name it.
          const mainReads = prLog.filter(a => a.some(x => x.includes("origin/main") || x.startsWith(MAIN_SHA)));
          expect(mainReads.every(a => (a[0] === "show" && a[1]!.startsWith("origin/main:")) || (a[0] === "merge-base" && a[2] === "origin/main") || (a[0] === "ls-tree" && a.includes("origin/main"))), JSON.stringify(mainReads)).toBe(true);

          const mainLog: string[][] = [];
          const outside = await run(argvFor(dir, at), spy(CONFORMANT_LIVE, { issues: [carrier, other] }).gh, forkedGit(dir, mainLog), {});
          expect(outside.err).toContain("spec read from origin/main at bbbbbbbb");
          expect(outside.code, "origin/main's copy is no spec, so reading it must refuse").not.toBe(0);
        });
      });


      // #4233: a tree older than main — an issue placed since cites a criterion only origin/main's spec states.
      test("#4233: the producer records an id only origin/main states as namesOnMain, and not an id neither spec states", async () => {
        await withSpecsDir(async (dir, at) => {
          writeBoardConfig(dir, BOARD);
          const mainSpec = `${SPEC}\n- [ ] SC-9100: stated on main after this tree\n`;
          const base = forkedGit(dir, [], { headSpec: SPEC, mainSpec });
          // The fork answers every ls-tree with one blob; the specs/ listing at origin/main is the one this case adds.
          const git = (root: string): GitRunner => args =>
            args[0] === "merge-base" ? { ok: true, code: 0, stdout: "c".repeat(40) + "\n", stderr: "" }
            : args[0] === "show" && args[1]!.startsWith("c".repeat(40)) ? { ok: true, code: 0, stdout: SPEC, stderr: "" }
            :             args[0] === "ls-tree" && args.includes("origin/main") && args.includes("specs/")
              ? { ok: true, code: 0, stdout: "specs/FIXTURE-SPEC.md\n", stderr: "" }
              : base(root)(args);
          const onMain = iss({ number: 12, title: FIRST, milestone: "Fix Phase 0 — the first one", body: "It serves SC-9100" });
          const chunks: string[] = [];
          const write = process.stdout.write.bind(process.stdout);
          process.stdout.write = ((c: string) => (chunks.push(c), true)) as typeof process.stdout.write;
          try {
            const code = await boardSnapshotMain(argvFor(dir, at, "--pr", "7"), spy(CONFORMANT_LIVE, { issues: [carrier, other, onMain], closing: [] }).gh, git, {});
            expect(code).toBe(0);
          } finally {
            process.stdout.write = write;
          }
          const snap = JSON.parse(chunks.join("")) as ProducedSnapshot;
          const byNumber = new Map(snap.repoIssues!.map(i => [i.number, i]));
          expect(byNumber.get(12)).toMatchObject({ names: [], namesOnMain: ["SC-9100"] });
          // SC-9999 is in neither spec: no namesOnMain, so the reading still counts it short.
          expect(byNumber.get(10)!.namesOnMain).toBeUndefined();
          expect(byNumber.get(11)!.namesOnMain).toBeUndefined();
        });
      });
      // #4159: the PR adds SC-9004 to phase 0; the board still carries exactly what main's spec derives.
      const HEAD_SPEC_PLUS = SPEC.replace("- [ ] SC-9003: the third thing", "- [ ] SC-9003: the third thing\n- [ ] SC-9004: the fourth thing").replace("SC-9001, SC-9002 |", "SC-9001, SC-9002, SC-9004 |");
      const phasesOf = async (dir: string, at: string, live: Live[], args: string[], env: NodeJS.ProcessEnv, over: { headSpec?: string; mainSpec?: string }) => {
        const chunks: string[] = [];
        const write = process.stdout.write.bind(process.stdout);
        process.stdout.write = ((c: string) => (chunks.push(c), true)) as typeof process.stdout.write;
        const realError = console.error;
        const errs: string[] = [];
        console.error = (...a: unknown[]) => void errs.push(a.join(" "));
        try {
          const code = await boardSnapshotMain(argvFor(dir, at, ...args), spy(live, { issues: [carrier, other], closing: [10] }).gh, forkedGit(dir, [], over), env);
          expect(code, errs.join("\n")).toBe(0);
        } finally {
          console.error = realError;
          process.stdout.write = write;
        }
        return (JSON.parse(chunks.join("")) as ProducedSnapshot).phases;
      };

      test("#4159: a PR that adds a criterion to a phase marks it pending-placement, from 2 to 3; the same run outside a PR does not", async () => {
        await withSpecsDir(async (dir, at) => {
          writeBoardConfig(dir, BOARD);
          const over = { headSpec: HEAD_SPEC_PLUS, mainSpec: SPEC };
          const inPr = await phasesOf(dir, at, CONFORMANT_LIVE, ["--pr", "7"], {}, over);
          expect(inPr.find(p => p.phase === 0)).toMatchObject({ milestoneState: "update", pendingPlacement: { from: 2, to: 3 } });
          expect(inPr.find(p => p.phase === 1)?.pendingPlacement, "the untouched phase was marked").toBeUndefined();
          // Outside a PR the spec is main's own and the board matches it: nothing changes, nothing is pending.
          const outside = await phasesOf(dir, at, CONFORMANT_LIVE, [], {}, { headSpec: HEAD_SPEC_PLUS, mainSpec: SPEC });
          expect(outside.every(p => p.milestoneState === "unchanged")).toBe(true);
          expect(outside.some(p => p.pendingPlacement !== undefined)).toBe(false);
        });
      });

      test("#4159: a board description changed by hand to a wrong count is update and NOT pending", async () => {
        await withSpecsDir(async (dir, at) => {
          writeBoardConfig(dir, BOARD);
          const hand: Live[] = [{ ...CONFORMANT_LIVE[0]!, description: BODY(["SC-9001", "SC-9002", "SC-9099"]) }, CONFORMANT_LIVE[1]!];
          const inPr = await phasesOf(dir, at, hand, ["--pr", "7"], {}, { headSpec: HEAD_SPEC_PLUS, mainSpec: SPEC });
          expect(inPr.find(p => p.phase === 0)?.milestoneState).toBe("update");
          expect(inPr.find(p => p.phase === 0)?.pendingPlacement, "a hand edit was excused").toBeUndefined();
        });
      });

      test("#4159: origin/main's spec unreadable, or main's spec equal to the head's, marks nothing", async () => {
        await withSpecsDir(async (dir, at) => {
          writeBoardConfig(dir, BOARD);
          const stale: Live[] = [{ ...CONFORMANT_LIVE[0]!, description: BODY(["SC-9001"]) }, CONFORMANT_LIVE[1]!];
          // main unreadable ("# not a spec" parses to no phases).
          const unreadable = await phasesOf(dir, at, stale, ["--pr", "7"], {}, {});
          expect(unreadable.find(p => p.phase === 0)?.milestoneState).toBe("update");
          expect(unreadable.some(p => p.pendingPlacement !== undefined), "an unreadable main excused a short").toBe(false);
          // main's spec is the head's: the board is short against both, so this PR did not move it.
          const same = await phasesOf(dir, at, stale, ["--pr", "7"], {}, { mainSpec: SPEC });
          expect(same.some(p => p.pendingPlacement !== undefined), "a short the PR did not cause was excused").toBe(false);
        });
      });

      test("a HEAD that cannot be read inside a PR is UNMEASURED and does not fall back to origin/main", async () => {
        await withSpecsDir(async (dir, at) => {
          writeBoardConfig(dir, BOARD);
          const log: string[][] = [];
          const r = await run(argvFor(dir, at, "--pr", "7"), spy(CONFORMANT_LIVE, { issues: [carrier, other], closing: [10] }).gh, forkedGit(dir, log, { headShow: { ok: false } }), {});
          expect(r.err).toContain("spec UNMEASURED");
          expect(r.code).not.toBe(0);
          expect(r.err).not.toContain("spec read from origin/main");
        });
      });
    });
    test("outside a pull request nothing is read and nothing drops out", async () => {
      await withSpecsDir(async (dir, at) => {
        writeBoardConfig(dir, BOARD);
        const { gh, calls } = spy(CONFORMANT_LIVE, { issues: [carrier, other], closing: [10] });
        const code = await boardSnapshotMain(argvFor(dir, at), gh, undefined, {});
        expect(code).toBe(0);
        expect(calls.some(c => c.startsWith("readClosingReferences"))).toBe(false);
      });
    });

    test("the running PR is read from the Actions event when no --pr is given", async () => {
      await withSpecsDir(async (dir, at) => {
        writeBoardConfig(dir, BOARD);
        const event = join(dir, "event.json");
        writeFileSync(event, JSON.stringify({ number: 42, pull_request: { number: 42 } }));
        const { gh, calls } = spy(CONFORMANT_LIVE, { issues: [carrier, other], closing: [10] });
        const chunks: string[] = [];
        const write = process.stdout.write.bind(process.stdout);
        process.stdout.write = ((s: string) => (chunks.push(s), true)) as typeof process.stdout.write;
        try {
          const code = await boardSnapshotMain(argvFor(dir, at), gh, undefined, {
            GITHUB_EVENT_NAME: "pull_request",
            GITHUB_EVENT_PATH: event,
          });
          expect(code).toBe(0);
        } finally {
          process.stdout.write = write;
        }
        const snap = JSON.parse(chunks.join("")) as ProducedSnapshot;
        expect(snap.repoIssues?.map(i => i.number)).toEqual([11]);
        expect(calls).toContain("readClosingReferences o/n 42");
      });
    });

    test("closing references that cannot be read refuse the snapshot — an unread list is not an empty one", async () => {
      await withSpecsDir(async (dir, at) => {
        writeBoardConfig(dir, BOARD);
        const { gh } = spy(CONFORMANT_LIVE, { issues: [carrier, other], closingThrow: new Error("gh down") });
        expect(await boardSnapshotMain(argvFor(dir, at, "--pr", "7"), gh)).toBe(REFUSAL_EXIT);
      });
    });
  });

  test("an UNMEASURED specs sweep omits `repoIssues` — an empty id union reads every issue as naming nothing", async () => {
    // No `specs/` at all, so `specCriteriaIn` refuses and its `ids` is `[]`.
    // An empty union matches nothing in any body, so an ungated producer
    // would emit all 72 issues with `names: []` — indistinguishable from a
    // tracker where nobody has declared anything, and reported as SHORT.
    await withSpec(SPEC, async (dir, at) => {
      writeBoardConfig(dir, BOARD);
      const { gh } = spy(CONFORMANT_LIVE, { issues: namingIssues });
      const snap = await emitted([at, "--prefix", "Fix", "--repo", "o/n", "--project-root", dir], gh);

      expect(snap.repoIssues, "a sweep that refused still produced a countable population").toBeUndefined();

      const reading = takeReadings(readSnapshotText(JSON.stringify(snap)).board).find(
        r => r.name === "criteria-named",
      )!;
      expect(reading.status, "a failed spec sweep was reported as the tracker's shortfall").toBe("unmeasured");
    });
  });

  test("the issue template tells authors the EXACT string `servesNone` reads", () => {
    // Raised by the AI review of #1903, and it was right: the template said
    // to write `none — machinery`, and the producer matches the literal
    // `NAMES_NONE`. An author following the form's own instruction would be
    // reported as an offender for declining a criterion correctly — a false
    // SHORT, which is the exact reading SC-2616 exists to prevent.
    //
    // Measured 2026-11-08: 0 open issues carried either phrasing, so there
    // was nothing to migrate and the honest fix is ONE spelling rather than
    // a reader that accepts two. This is the agreement that keeps it one:
    // the constant and the form are different languages in different files
    // and nothing else compares them.
    // Whitespace-normalised, because the description is a FOLDED YAML
    // scalar: GitHub joins its lines with spaces before anybody reads it, so
    // a phrase broken across two source lines is the same instruction and a
    // raw byte match would call it a drift. The first version of this case
    // did exactly that and went red on a line wrap.
    const form = readFileSync(join(ROOT, ".github/ISSUE_TEMPLATE/spec-work.yml"), "utf-8")
      .replace(/\s+/g, " ");
    expect(
      form.includes(NAMES_NONE),
      `the spec-work form no longer tells authors to write "${NAMES_NONE}", so an issue filed through it ` +
        "declines a criterion in a spelling the producer does not read",
    ).toBe(true);
    expect(form, "the superseded phrasing is still in the form").not.toContain("none — machinery");
  });

  test("the control: the SAME issue IS read when the sweep works", async () => {
    // Without this the case above is satisfiable by a producer that never
    // emits `repoIssues` at all, and the gate would be indistinguishable
    // from the feature being absent.
    await withSpecsDir(async (dir, at) => {
      writeBoardConfig(dir, BOARD);
      const { gh } = spy(CONFORMANT_LIVE, { issues: namingIssues });
      const snap = await emitted([at, "--prefix", "Fix", "--repo", "o/n", "--project-root", dir], gh);

      const reading = takeReadings(readSnapshotText(JSON.stringify(snap)).board).find(
        r => r.name === "criteria-named",
      )!;
      expect([reading.status, reading.why]).toEqual(["met", "2 of 2"]);
    });
  });

  /**
   * #3062: a consumer's report reads as awaiting triage through its label.
   * `readConsumerIntake` puts an issue in `consumerIntake` by `CONSUMER_LABEL`,
   * and `criteria-named` graces what that intake holds for two days (SC-2795).
   *
   * The literal `from-consumer` is pinned: it is the label hornjason/rungate
   * carries and the one the template and the prompt-audit drafts write
   * (test/gen-agents-md.test.ts, test/prompt-audit-command.test.ts). A mutant
   * of the constant drops this issue from the intake, so it reads short.
   */
  test("#3062: a nameless report labelled `from-consumer` is graced through the intake, and the same report unlabelled is short", async () => {
    await withSpecsDir(async (dir, at) => {
      writeBoardConfig(dir, BOARD);
      const anHourAgo = new Date(Date.now() - 60 * 60 * 1000).toISOString();
      const report = (labels: string[]) =>
        iss({ number: 60, labels, createdAt: anHourAgo, title: "the symptom", body: "`lib/generators/agents-md.ts` measured twice" });
      const read = async (labels: string[]) => {
        const { gh } = spy(CONFORMANT_LIVE, { issues: [...namingIssues, report(labels)], comments: {} });
        const snap = await emitted([at, "--prefix", "Fix", "--repo", "o/n", "--project-root", dir], gh);
        return takeReadings(readSnapshotText(JSON.stringify(snap)).board).find(r => r.name === "criteria-named")!;
      };

      const labelled = await read(["from-consumer"]);
      expect([labelled.status, labelled.why, labelled.graced]).toEqual(["met", "3 of 3", ["#60"]]);
      const unlabelled = await read([]);
      expect([unlabelled.status, unlabelled.why, unlabelled.graced]).toEqual(["short", "2 of 3 — 1 short", []]);
      expect(unlabelled.offenders.join("\n")).toContain("#60");
    });
  });

/**
 * #4069: in a `pull_request` job `GITHUB_TOKEN` is the job's built-in token, which
 * cannot read a pull request, so the live closing-references read (#3998) failed
 * and every reading built on `repoIssues` read UNMEASURED. The read takes the board
 * credential instead (`ghForBoard`). Driven through a fake `gh` that answers only
 * the board token, the way GitHub answers the built-in one. Broken to prove it:
 * reverting the live reader to `ghWithoutGhToken` alone (which keeps the job's
 * `GITHUB_TOKEN`) makes the first case read "Resource not accessible"; dropping the fallback fails the second and third.
 */
describe("#4069: the live closing-references read uses the board credential, not the job's built-in token", () => {
  const withFakeGh = async <T>(env: Record<string, string>, fn: () => Promise<T>): Promise<T> => {
    const dir = mkdtempSync(join(tmpdir(), "fake-gh-"));
    const saved: Record<string, string | undefined> = {};
    const keys = ["PATH", "GITHUB_ACTIONS", "GITHUB_TOKEN", "GH_TOKEN", "RUNGATE_BOARD_TOKEN"];
    try {
      writeFileSync(
        join(dir, "gh"),
        '#!/bin/sh\nif [ "$GITHUB_TOKEN" = "board-tok" ] || [ "$GITHUB_TOKEN" = "builtin-ok" ]; then\n' +
          `  echo '{"closingIssuesReferences":[{"number":10,"repository":{"name":"n","owner":{"login":"o"}}}]}'\n  exit 0\nfi\n` +
          'echo "Resource not accessible by integration" >&2\nexit 1\n',
        { mode: 0o755 },
      );
      for (const k of keys) saved[k] = process.env[k];
      for (const k of keys) delete process.env[k];
      Object.assign(process.env, { PATH: `${dir}:${saved.PATH ?? ""}`, GITHUB_ACTIONS: "true", ...env });
      return await fn();
    } finally {
      for (const k of keys) saved[k] === undefined ? delete process.env[k] : (process.env[k] = saved[k]);
      rmSync(dir, { recursive: true, force: true });
    }
  };

  test("the job's built-in token alone cannot read it; with the board token the read answers", async () => {
    const { LIVE_GITHUB } = await import("../scripts/board-snapshot");
    await withFakeGh({ GITHUB_TOKEN: "builtin-tok", RUNGATE_BOARD_TOKEN: "board-tok" }, async () => {
      expect(await LIVE_GITHUB.readClosingReferences!("o/n", 7)).toEqual([10]);
    });
  });

  test("with no board token and a job token that cannot read it, both refusals are named", async () => {
    const { LIVE_GITHUB } = await import("../scripts/board-snapshot");
    await withFakeGh({ GITHUB_TOKEN: "builtin-tok" }, async () => {
      const err = await LIVE_GITHUB.readClosingReferences!("o/n", 7).then(() => "", e => (e as Error).message);
      expect(err).toContain("RUNGATE_BOARD_TOKEN is not set");
      expect(err).toContain("Resource not accessible");
    });
  });

  test("with no board token, a job token that can read it still answers — no regression for a run without a board", async () => {
    const { LIVE_GITHUB } = await import("../scripts/board-snapshot");
    await withFakeGh({ GITHUB_TOKEN: "builtin-ok" }, async () => {
      expect(await LIVE_GITHUB.readClosingReferences!("o/n", 7)).toEqual([10]);
    });
  });

  test("a pull_request run whose read is refused names the cause and reads UNMEASURED, never 0 of 0", async () => {
    await withSpecsDir(async (dir, at) => {
      writeBoardConfig(dir, BOARD);
      const carrier = iss({ number: 10, title: FIRST, milestone: "Fix Phase 0 — the first one", body: "It serves SC-9999" });
      const { gh } = spy(CONFORMANT_LIVE, {
        issues: [carrier],
        closingThrow: new Error("Resource not accessible by integration"),
      });
      const errs: string[] = [];
      const writeErr = console.error;
      console.error = (...a: unknown[]) => void errs.push(a.join(" "));
      const chunks: string[] = [];
      let code = -1;
      const write = process.stdout.write.bind(process.stdout);
      process.stdout.write = ((c: string) => (chunks.push(c), true)) as typeof process.stdout.write;
      try {
        const eventPath = join(dir, "event.json");
        writeFileSync(eventPath, JSON.stringify({ number: 7 }));
        code =await boardSnapshotMain(
          [at, "--prefix", "Fix", "--repo", "o/n", "--project-root", dir],
          gh,
          undefined,
          { GITHUB_EVENT_NAME: "pull_request", GITHUB_EVENT_PATH: eventPath },
        );
      } finally {
        process.stdout.write = write;
        console.error = writeErr;
      }
      expect(errs.join("\n")).toContain("could not read what #7 closes: Resource not accessible by integration");
      expect(code, "an unread closing list still emitted populations built from the closing issues").toBe(REFUSAL_EXIT);
      expect(chunks.join(""), "a refused snapshot printed a measured population").toBe("");
    });
  });
});
});

/**
 * SC-2752 / #1953: `readDeclaredWork`, the producer's half of `declared-work`.
 *
 * In scope means a spec that states criteria and is not deferred — the same
 * rows `spec-placement` counts. A consumer repository has no
 * `project-state.json`, so an absent file is no declared stage work; a file
 * that is present and will not parse is UNMEASURED, which the producer says by
 * omitting the key. Broken to prove it: including deferred specs adds SC-9201;
 * counting ticked criteria adds SC-9102; dropping the `done === false` filter
 * adds E1; reading an unparseable state file as empty turns the malformed case
 * into a population.
 */
describe("SC-2752 / #1953: readDeclaredWork — unticked criteria and open stage items", () => {
  const withTree = <T>(files: Record<string, string>, fn: (dir: string) => T): T => {
    const dir = mkdtempSync(join(tmpdir(), "declared-work-"));
    try {
      for (const [path, content] of Object.entries(files)) {
        mkdirSync(join(dir, path, ".."), { recursive: true });
        writeFileSync(join(dir, path), content);
      }
      return fn(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const SPECS = {
    "specs/A.md": "- [ ] SC-9101: open\n- [x] SC-9102: done\n",
    "specs/D.md": "- [ ] SC-9201: deferred, so out of scope\n",
    "specs/OFF.md": "- [ ] SC-9301: no board: block, so out of scope\n",
  };
  // SC-2776: in scope means opted in. OFF.md declares nothing, so its unticked
  // criterion is no more declared work than D.md's (review of #2308).
  const ROWS = [
    { path: "specs/A.md", state: "UNPLANNED" as const, board: { scope: "active", settings: { prefix: "A" }, problems: [] } },
    { path: "specs/OFF.md", state: "UNPLANNED" as const },
    { path: "specs/D.md", state: "PLANNED" as const, deferred: true },
    { path: "specs/EMPTY.md", state: "NO_CRITERIA" as const },
  ];
  const STATE = JSON.stringify({
    stages: [
      { id: "D", items: [{ id: "D1", done: true, issue: 5 }] },
      { id: "E", items: [{ id: "E1", done: false, issue: 7 }, { id: "E2", done: false }] },
    ],
  });

  test("SC-2752: unticked criteria of in-scope specs, then open stage items with their issue", () => {
    withTree({ ...SPECS, "project-state.json": STATE }, dir => {
      expect(readDeclaredWork(dir, ROWS)).toEqual({
        declaredWork: [
          { kind: "criterion", id: "SC-9101", source: "specs/A.md" },
          { kind: "stage-item", id: "E1", source: "project-state.json", issue: 7 },
          { kind: "stage-item", id: "E2", source: "project-state.json", issue: null },
        ],
      });
    });
  });

  test("SC-2752: no project-state.json is no declared stage work — criteria only", () => {
    withTree(SPECS, dir => {
      expect(readDeclaredWork(dir, ROWS).declaredWork?.map(w => w.id)).toEqual(["SC-9101"]);
    });
  });

  test("SC-2752: a project-state.json that will not parse omits the key, never an empty list", () => {
    withTree({ ...SPECS, "project-state.json": "{ not json" }, dir => {
      expect(readDeclaredWork(dir, ROWS)).toEqual({});
    });
  });

  test("SC-2752: a plan whose root, a stage or an item is not an object omits the key, never drops it", () => {
    // AI review of #2096: `JSON.parse` accepts `null` and `[]`, and optional
    // chaining on either reads as "no stages", so the stage half vanished and
    // the criteria alone could read MET.
    const shapes = {
      "root is null": "null",
      "root is an array": "[]",
      "a stage is not an object": JSON.stringify({ stages: [7] }),
      "a stage's items is not a list": JSON.stringify({ stages: [{ id: "E", items: "E2" }] }),
      "an item is not an object": JSON.stringify({ stages: [{ id: "E", items: [null] }] }),
    };
    for (const [label, text] of Object.entries(shapes)) {
      withTree({ ...SPECS, "project-state.json": text }, dir => {
        expect(readDeclaredWork(dir, ROWS), label).toEqual({});
      });
    }
    // CONTROL: a plan with no `stages` key at all declares no stage work.
    withTree({ ...SPECS, "project-state.json": JSON.stringify({ goal: {} }) }, dir => {
      expect(readDeclaredWork(dir, ROWS).declaredWork?.map(w => w.id)).toEqual(["SC-9101"]);
    });
  });

  test("SC-2752: an UNREADABLE in-scope spec omits the key — a shorter list is what fewer specs produce", () => {
    withTree({ ...SPECS, "project-state.json": STATE }, dir => {
      expect(readDeclaredWork(dir, [...ROWS, { path: "specs/GONE.md", state: "UNREADABLE" as const }])).toEqual({});
    });
  });
});

/**
 * SC-2776: the engine config the snapshot carries, and the one case that must
 * omit it. An absent config and a config setting neither key both read as
 * two `null`s through `readBoardInputs`; only the second is "nothing to
 * disagree with" (review of #2308).
 */
describe("SC-2776: readEngineConfig — an unfound config is omitted, never read as agreement", () => {
  const inDir = <T>(fn: (dir: string) => T): T => {
    const dir = mkdtempSync(join(tmpdir(), "sc2776-engine-config-"));
    try {
      return fn(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  test("SC-2776: no config at all omits the key, so the reading goes UNMEASURED", async () => {
    const { readEngineConfig } = await import("../scripts/board-snapshot.ts");
    inDir(dir => expect(readEngineConfig(dir)).toEqual({}));
  });

  test("SC-2776: a config that sets neither key is read, and has nothing to disagree with", async () => {
    const { readEngineConfig } = await import("../scripts/board-snapshot.ts");
    inDir(dir => {
      writeBoardConfig(dir, BOARD);
      expect(readEngineConfig(dir)).toEqual({ engineConfig: { spec: null, prefix: null } });
    });
  });

  test("SC-2776: a configured engine spec is spelled the way the sweep spells paths", async () => {
    const { readEngineConfig } = await import("../scripts/board-snapshot.ts");
    inDir(dir => {
      writeBoardConfig(dir, { ...BOARD, engineSpec: "./specs/E.md", milestonePrefix: "Engine" });
      expect(readEngineConfig(dir)).toEqual({ engineConfig: { spec: "specs/E.md", prefix: "Engine" } });
    });
  });
});

/**
 * SC-2778: ONE predicate, `outsidePhases`, decides where a criterion sits for
 * both readings' producers — `criterionCoverage` (criterion-coverage) and
 * `readDeclaredWork` (declared-work) — so the two cannot disagree.
 */
describe("SC-2778: one predicate annotates both readings' rows", () => {
  const SPEC_WITH_TABLE = [
    "---", "doc-type: spec", "board:", "  scope: active", "  prefix: Fix", "---", "",
    "### Phase placement", "",
    "| Placement | Criteria |", "|---|---|",
    "| Phase 1 | SC-9401 |",
    "| Blocked — needs a second person | SC-9402 |",
    "| Not adopted — deliberate | SC-9403 |",
    "| Not observable here | SC-9404 |",
    "| Done | SC-9405 |",
    "| Parked | SC-9406 |",
    "",
    "- [ ] SC-9401: in a phase", "- [ ] SC-9402: blocked", "- [ ] SC-9403: not adopted",
    "- [ ] SC-9404: not observable", "- [x] SC-9405: done", "- [ ] SC-9406: a placement nobody knows",
    "- [ ] SC-9407: placed nowhere", "",
  ].join("\n");

  test("SC-2778: outsidePhases names the three declared placements, refuses an unknown one, and passes the rest", async () => {
    const { outsidePhases } = await import("../lib/spec-placement");
    expect(outsidePhases("Phase 3")).toBeNull();
    expect(outsidePhases("Done")).toBeNull();
    expect(outsidePhases(undefined)).toBeNull();
    expect(outsidePhases("Blocked — needs a second person")).toEqual({ outside: "Blocked — needs a second person" });
    expect(outsidePhases("Not adopted — deliberate")).toEqual({ outside: "Not adopted — deliberate" });
    expect(outsidePhases("Not observable here")).toEqual({ outside: "Not observable here" });
    expect(outsidePhases("Parked")).toEqual({ unknownPlacement: "Parked" });
  });

  test("SC-2778: a criterion placed more than once is an unknown placement naming every value and the count", async () => {
    const { placementsById, outsidePhases } = await import("../lib/spec-placement");
    const table = "### Phase placement\n\n| Placement | Criteria |\n|---|---|\n| Phase 1 | SC-9501 |\n| Phase 2 | SC-9501 |\n| Blocked | SC-9501 |\n";
    const value = placementsById(table).get("SC-9501");
    expect(value).toBe("placed 3 times: Phase 1 and Phase 2 and Blocked");
    expect(outsidePhases(value)).toEqual({ unknownPlacement: "placed 3 times: Phase 1 and Phase 2 and Blocked" });
  });

  test("SC-2778: criterionCoverage annotates each criterion from the spec's own table", async () => {
    const { criterionCoverage } = await import("../lib/spec-placement");
    const rows = criterionCoverage(SPEC_WITH_TABLE, [{ number: 1, criteriaField: "SC-9403" }], true);
    const by = new Map(rows.map(r => [r.id, r]));
    expect(by.get("SC-9401")).toEqual({ id: "SC-9401", satisfiedByIssue: null, recordedTrue: false });
    expect(by.get("SC-9402")?.outside).toBe("Blocked — needs a second person");
    expect(by.get("SC-9403")?.outside).toBe("Not adopted — deliberate");
    expect(by.get("SC-9406")?.unknownPlacement).toBe("Parked");
    expect(by.get("SC-9407")?.outside).toBeUndefined();
  });

  test("SC-2778: readDeclaredWork annotates each unticked criterion the same way", () => {
    const dir = mkdtempSync(join(tmpdir(), "sc2778-declared-"));
    try {
      mkdirSync(join(dir, "specs"));
      writeFileSync(join(dir, "specs", "T.md"), SPEC_WITH_TABLE);
      const rows = [{ path: "specs/T.md", state: "UNPLANNED" as const, board: { scope: "active", settings: { prefix: "Fix" }, problems: [] } }];
      const work = readDeclaredWork(dir, rows).declaredWork!;
      const by = new Map(work.map(w => [w.id, w]));
      expect([...by.keys()]).toEqual(["SC-9401", "SC-9402", "SC-9403", "SC-9404", "SC-9406", "SC-9407"]);
      expect(by.get("SC-9401")).toEqual({ kind: "criterion", id: "SC-9401", source: "specs/T.md" });
      expect(by.get("SC-9404")?.outside).toBe("Not observable here");
      expect(by.get("SC-9406")?.unknownPlacement).toBe("Parked");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});


/**
 * #2323 / SC-2752: `plannedByUnmergedAdr`, measured against a real git
 * repository with an `origin/main`, so `newlyAccepted` reads the ADR at both
 * ends exactly as the producer will.
 */
describe("#2323 / SC-2752: a criterion an ADR this change accepts plans is planned", () => {
  const adr = (status: string) =>
    [
      "---",
      "doc-type: adr",
      `status: ${status}`,
      "---",
      "",
      "# ADR-099 — a plan",
      "",
      "| Criterion | Outcome | Files | Milestone | Blocked by |",
      "|---|---|---|---|---|",
      "| SC-9601 | A planned criterion gets its issue on merge | lib/a.ts | — | — |",
      "",
    ].join("\n");
  const PATH = "docs/adr/ADR-099-a-plan.md";
  /** A repository whose origin/main holds `atMain` (or no ADR), with `inTree` in the working tree. */
  const repo = (atMain: string | null, inTree: string) => {
    const dir = mkdtempSync(join(tmpdir(), "planned-adr-"));
    // late-env-ok: git reads no GITHUB_REPOSITORY, the only variable this file sets late
    const g = (...args: string[]) => spawnSync("git", ["-C", dir, ...args], { encoding: "utf-8" });
    g("init", "-q", "-b", "main");
    g("config", "user.email", "t@t");
    g("config", "user.name", "t");
    mkdirSync(join(dir, "docs", "adr"), { recursive: true });
    writeFileSync(join(dir, "README.md"), "x\n");
    if (atMain !== null) writeFileSync(join(dir, PATH), atMain);
    g("add", "-A");
    g("commit", "-q", "-m", "main");
    g("update-ref", "refs/remotes/origin/main", "HEAD");
    writeFileSync(join(dir, PATH), inTree);
    return dir;
  };
  const planned = (dir: string) => [...plannedByUnmergedAdr(dir, LIVE_GIT(dir)).entries()];

  test("#2323: an ADR accepted in this tree and absent at origin/main plans its rows' criteria", () => {
    const dir = repo(null, adr("accepted"));
    try {
      expect(planned(dir)).toStrictEqual([["SC-9601", PATH]]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("#2323: proposed at origin/main and accepted in this tree is this change's acceptance too", () => {
    const dir = repo(adr("proposed"), adr("accepted"));
    try {
      expect(planned(dir)).toStrictEqual([["SC-9601", PATH]]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("#2323: already accepted at origin/main is not this change's plan — a missing issue there is a real gap", () => {
    const dir = repo(adr("accepted"), adr("accepted"));
    try {
      expect(planned(dir)).toStrictEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("#2366: an accepted ADR whose table grew in this tree plans only the added row's criterion", () => {
    const grown = adr("accepted").replace(
      "| SC-9601 | A planned criterion gets its issue on merge | lib/a.ts | — | — |",
      "| SC-9601 | A planned criterion gets its issue on merge | lib/a.ts | — | — |\n| SC-9602 | A row added after acceptance gets its issue on merge | lib/b.ts | — | — |",
    );
    const dir = repo(adr("accepted"), grown);
    try {
      expect(planned(dir)).toStrictEqual([["SC-9602", PATH]]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("#2323: still proposed in this tree plans nothing — nothing would be filed on merge", () => {
    const dir = repo(null, adr("proposed"));
    try {
      expect(planned(dir)).toStrictEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("#2323: no origin/main to read exempts nothing — the fail-closed direction", () => {
    const dir = repo(null, adr("accepted"));
    try {
      // late-env-ok: git reads no GITHUB_REPOSITORY, the only variable this file sets late
      spawnSync("git", ["-C", dir, "update-ref", "-d", "refs/remotes/origin/main"]);
      expect(planned(dir)).toStrictEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("#2323: readDeclaredWork marks only the planned criterion", () => {
    const dir = mkdtempSync(join(tmpdir(), "planned-declared-"));
    try {
      mkdirSync(join(dir, "specs"));
      writeFileSync(join(dir, "specs/E.md"), "- [ ] SC-9601: planned\n- [ ] SC-9602: not planned\n");
      const rows = [{ path: "specs/E.md", state: "UNPLANNED" as const, board: { scope: "active", settings: { prefix: "E" }, problems: [] } }];
      expect(readDeclaredWork(dir, rows, new Map([["SC-9601", PATH]])).declaredWork).toStrictEqual([
        { kind: "criterion", id: "SC-9601", source: "specs/E.md", planned: PATH },
        { kind: "criterion", id: "SC-9602", source: "specs/E.md" },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("#2951: unreadPlanNamesOpenIssue — an unreadable plan row naming an open issue unreads the file lists even when it declares no dependency", () => {
  const open = [{ title: "Fix the parser", state: "OPEN" }];
  const plan = (text: string) => [{ path: "docs/adr/ADR-1.md", text, reason: "x" }] as never;
  test("a row with empty Blocked by and Blocks still counts; an unrelated plan does not", () => {
    expect(unreadPlanNamesOpenIssue(plan("| CRC-1 | Fix the parser | lib/a.ts | — | — |\n| bad |"), open)).toBe(true);
    expect(unreadPlanNamesOpenIssue(plan("| CRC-1 | Another title | lib/a.ts | — | — |"), open)).toBe(false);
    expect(unreadPlanNamesOpenIssue([], open)).toBe(false);
  });
});

/**
 * #4233: the producer records which criteria an issue names that only
 * origin/main's specs state, so a release final's older tree can count them.
 */
describe("#4233: criteriaOnMainOnly reads origin/main's specs for ids this tree lacks", () => {
  const MAIN_SPEC = "# Spec\n\n- [ ] CRC-X1: a thing added on main\n- [ ] CRC-X2: already in the tree\n";
  const fake = (over: { ls?: { ok: boolean; stdout: string }; files?: Record<string, string>; base?: Record<string, string> } = {}): GitRunner => args => {
    const run =(ok: boolean, stdout: string) => ({ ok, stdout, stderr: "", code: ok ? 0 : 1 }) as ReturnType<GitRunner>;
    if (args[0] === "ls-tree") {
      const ls = over.ls ?? { ok: true, stdout: "specs/A.md\nspecs/SPEC-TEMPLATE.md\nspecs/notes.txt\n" };
      return run(ls.ok, ls.stdout);
    }
    if (args[0] === "merge-base") return run(true, "basesha\n");
    if (args[0] === "show" && String(args[1]).startsWith("basesha:")) {
      const t = (over.base ?? {})[String(args[1]).replace("basesha:", "")];
      return t === undefined ? run(false, "") : run(true, t);
    }
    if (args[0] === "show") {
      const text = (over.files ?? { "specs/A.md": MAIN_SPEC })[String(args[1]).replace("origin/main:", "")];
      return text === undefined ? run(false, "") : run(true, text);
    }
    return run(false, "");
  };

  test("returns the ids main states that the tree lacks, and not the ones the tree has", () => {
    expect(criteriaOnMainOnly(fake(), ["CRC-X2"])).toEqual(["CRC-X1"]);
  });

  test("an id the merge-base states was removed by the tree, not added on main, so it is not returned", () => {
    expect(criteriaOnMainOnly(fake({ base: { "specs/A.md": MAIN_SPEC } }), ["CRC-X2"])).toEqual([]);
    expect(criteriaOnMainOnly(fake({ base: { "specs/A.md": "- [ ] CRC-X2: old\n" } }), ["CRC-X2"])).toEqual(["CRC-X1"]);
  });

  test("no merge-base supplies nothing", () => {
    const noBase: GitRunner = args => (args[0] === "merge-base" ? ({ ok: false, stdout: "", stderr: "", code: 1 } as ReturnType<GitRunner>) : fake()(args));
    expect(criteriaOnMainOnly(noBase, ["CRC-X2"])).toEqual([]);
  });

  test("on main itself (the tree has every id) it returns nothing", () => {
    expect(criteriaOnMainOnly(fake(), ["CRC-X1", "CRC-X2"])).toEqual([]);
  });

  test("an unreadable listing or spec supplies nothing, so the id stays short", () => {
    expect(criteriaOnMainOnly(fake({ ls: { ok: false, stdout: "" } }), [])).toEqual([]);
    expect(criteriaOnMainOnly(fake({ files: {} }), [])).toEqual([]);
  });

  test("a template or a non-markdown path is not a spec", () => {
    const files = { "specs/SPEC-TEMPLATE.md": "- [ ] CRC-T1: template\n", "specs/notes.txt": "- [ ] CRC-T2: text\n" };
    expect(criteriaOnMainOnly(fake({ ls: { ok: true, stdout: "specs/SPEC-TEMPLATE.md\nspecs/notes.txt\n" }, files }), [])).toEqual([]);
  });
});
