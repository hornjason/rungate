/**
 * #5059 (split from #5051): the GraphQL fetch in `board-flow`, `work-status` and
 * `board-walkthrough` retries a transient 502, 503 or 504 before it throws, as
 * `board-ready` already does (#5057), and retries nothing else.
 *
 * Each script runs as a subprocess with `fetch` replaced by a preload
 * (`fixtures/scripted-graphql-fetch.preload.ts`), so no test reaches the
 * network. What is asserted is the number of `/graphql` requests the script
 * made, read from the preload's log: an exit code cannot tell a retried 502
 * from a clean run, nor a retried 403 from one that was not.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { retryTransient } from "../lib/retry-transient";

const ROOT = join(import.meta.dir, "..");
const PRELOAD = join(import.meta.dir, "fixtures", "scripted-graphql-fetch.preload.ts");

const SCRIPTS: Array<{ name: string; args: string[] }> = [
  {
    name: "board-flow",
    args: ["--event", "issue_closed", "--repo", "o/n", "--actor", "a", "--issue", "5", "--state-reason", "completed"],
  },
  { name: "work-status", args: ["--repo", "o/n"] },
  // No bounded wait: with the default 90 s the run polls a lane the stub never moves.
  {
    name: "board-walkthrough",
    args: ["--repo", "o/n", "--project", "P", "--wait-seconds", "0", "--merge-wait-seconds", "0"],
  },
];

async function run(script: (typeof SCRIPTS)[number], scripted: readonly number[]) {
  const dir = mkdtempSync(join(tmpdir(), "rungate-gql-retry-"));
  const log = join(dir, "fetch.log");
  writeFileSync(log, "");
  try {
    const p = Bun.spawn(["bun", "--preload", PRELOAD, join(ROOT, "scripts", `${script.name}.ts`), ...script.args], {
      cwd: ROOT,
      stdout: "pipe",
      stderr: "pipe",
      env: {
        ...process.env,
        SCRIPTED_GQL: JSON.stringify(scripted),
        FETCH_LOG: log,
        BOARD_PROJECT_TOKEN: "fixture-token",
        GH_TOKEN: "fixture-token",
        REPO_TOKEN: "fixture-token",
      },
    });
    const [stdout, stderr] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
    await p.exited;
    const graphql = readFileSync(log, "utf-8")
      .split("\n")
      .filter(l => l === "POST /graphql").length;
    return { out: stdout + stderr, graphql };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("#5059: gql retries a transient 5xx and nothing else, in each script", () => {
  for (const script of SCRIPTS) {
    describe(script.name, () => {
      test("a 502 then a 200: one more request than a clean run, and the 502 is not the error", async () => {
        const clean = await run(script, []);
        const r = await run(script, [502]);
        expect(r.graphql, r.out).toBe(clean.graphql + 1);
        expect(r.out).not.toContain("502 from the GraphQL endpoint");
      }, 60_000);

      test("503 and 504 are retried as well", async () => {
        const clean = await run(script, []);
        for (const status of [503, 504]) {
          const r = await run(script, [status]);
          expect(r.graphql, `${status}: ${r.out}`).toBe(clean.graphql + 1);
          expect(r.out).not.toContain(`${status} from the GraphQL endpoint`);
        }
      }, 60_000);

      test("a persistent 502 throws the same error after four requests", async () => {
        const r = await run(script, [502, 502, 502, 502, 502, 502]);
        expect(r.out).toContain("502 from the GraphQL endpoint");
        expect(r.graphql, r.out).toBe(4);
      }, 60_000);

      test("a 403 and a 401 throw on the first response: one request", async () => {
        for (const status of [403, 401]) {
          const r = await run(script, [status]);
          expect(r.out, `${status}`).toContain(`${status} from the GraphQL endpoint`);
          expect(r.graphql, `${status}: ${r.out}`).toBe(1);
        }
      }, 60_000);
    });
  }
});

describe("#5059: retryTransient", () => {
  const sequence = (statuses: number[]) => {
    let calls = 0;
    return {
      send: async () => new Response("", { status: statuses[calls++] ?? 200 }),
      calls: () => calls,
    };
  };

  test("returns the first non-transient response and stops", async () => {
    const s = sequence([502, 200]);
    expect((await retryTransient(s.send)).status).toBe(200);
    expect(s.calls()).toBe(2);
  });

  test("returns a 5xx that outlasts the retries, after four sends", async () => {
    const s = sequence([504, 504, 504, 504, 504]);
    expect((await retryTransient(s.send)).status).toBe(504);
    expect(s.calls()).toBe(4);
  });

  test("500 and 429 are not transient: one send", async () => {
    for (const status of [500, 429, 403]) {
      const s = sequence([status]);
      expect((await retryTransient(s.send)).status).toBe(status);
      expect(s.calls()).toBe(1);
    }
  });
});
