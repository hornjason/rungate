/**
 * #5192: the bucket line. One line per board-token step naming the token's
 * GraphQL used and remaining before and after it, so a window's spend sums per
 * workflow from the job logs.
 *
 * Serves no criterion (a spent GraphQL bucket stops every lane's PR and issue
 * commands; this is the measurement). It guards SUCCESS.md claim 4 in the small:
 * a read that failed prints `unmeasured`, never a spend of 0.
 */
import { describe, expect, test, setDefaultTimeout } from "bun:test";
import { spawnSync } from "child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  BUCKET_LINE_PREFIX,
  buildBucketLineShell,
  formatBucketLine,
  readGraphqlBucket,
  spentBetween,
  withBucketLine,
  type BucketRead,
  type GhRun,
} from "../lib/bucket-line";
import { buildBoardFlowScript } from "../lib/scaffold/board-flow-workflow";
import { buildBoardReadyScript } from "../lib/scaffold/board-ready-workflow";

setDefaultTimeout(30_000);

const ROOT = join(import.meta.dir, "..");
/** The board-ready workflow's pinned version: a plain `7.7.72` or a candidate's `7.7.73-rc.0`. */
const BOARD_READY_PIN = /bunx rungate@(\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?) board-ready/;

const rateLimit = (used: number, remaining: number) =>
  JSON.stringify({ resources: { core: { used: 1, remaining: 4999 }, graphql: { used, remaining, limit: used + remaining } } });
const ok = (out: string) => ({ ok: true as const, out });
const READ = (used: number, remaining: number): BucketRead => ({ ok: true, bucket: { used, remaining } });
const FAILED: BucketRead = { ok: false, why: "gh exited 1" };

describe("#5192: reading the graphql bucket", () => {
  test("the graphql entry of rate_limit is read, not the core one", () => {
    const calls: string[][] = [];
    const gh: GhRun = args => {
      calls.push(args);
      return ok(rateLimit(151, 4849));
    };
    expect(readGraphqlBucket(gh)).toEqual(READ(151, 4849));
    expect(calls).toEqual([["api", "rate_limit"]]);
  });

  test("a refused, empty, non-JSON or shapeless answer is a failed read, never zero", () => {
    expect(readGraphqlBucket(() => ({ ok: false, why: "HTTP 401" })).ok).toBe(false);
    expect(readGraphqlBucket(() => ok("")).ok).toBe(false);
    expect(readGraphqlBucket(() => ok("not json")).ok).toBe(false);
    expect(readGraphqlBucket(() => ok("{}")).ok).toBe(false);
    expect(readGraphqlBucket(() => ok(JSON.stringify({ resources: { graphql: { used: "5" } } }))).ok).toBe(false);
  });
});

describe("#5192: the line", () => {
  test("names the workflow, the step, both readings and the difference", () => {
    expect(formatBucketLine("status-issue", "render-view", READ(100, 4900), READ(126, 4874))).toBe(
      `${BUCKET_LINE_PREFIX} workflow=status-issue step=render-view graphql_used_before=100 graphql_remaining_before=4900 graphql_used_after=126 graphql_remaining_after=4874 graphql_spent=26`,
    );
  });

  test("a failed read prints unmeasured in its place, and the spend is unmeasured, not 0", () => {
    const line = formatBucketLine("w", "s", FAILED, READ(5, 4995));
    expect(line).toContain("graphql_used_before=unmeasured graphql_remaining_before=unmeasured");
    expect(line).toContain("graphql_used_after=5");
    expect(line).toContain("graphql_spent=unmeasured");
    expect(spentBetween(READ(5, 4995), FAILED)).toBe("unmeasured");
  });

  test("an hour that reset between the reads is not a negative spend", () => {
    expect(spentBetween(READ(4900, 100), READ(20, 4980))).toBe("unmeasured");
    expect(spentBetween(READ(7, 4993), READ(7, 4993))).toBe("0");
  });

  test("withBucketLine returns fn's value, reads twice, and still prints when fn throws", () => {
    const answers = [rateLimit(10, 4990), rateLimit(52, 4948)];
    const gh: GhRun = () => ok(answers.shift() as string);
    const lines: string[] = [];
    expect(withBucketLine("w", "s", gh, () => "result", l => lines.push(l))).toBe("result");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("graphql_spent=42");

    const more = [rateLimit(1, 4999), rateLimit(2, 4998)];
    const lines2: string[] = [];
    expect(() =>
      withBucketLine("w", "s", () => ok(more.shift() as string), () => {
        throw new Error("boom");
      }, l => lines2.push(l)),
    ).toThrow("boom");
    expect(lines2).toHaveLength(1);
    expect(lines2[0]).toContain("graphql_spent=1");
  });
});

/** Runs the shell snippet with a fake `gh` that answers `api rate_limit --jq F` from a queue of fixtures through real jq. */
function runShell(reads: Array<string | "FAIL">, driver: string): string {
  const dir = mkdtempSync(join(tmpdir(), "bucket-line-sh-"));
  try {
    const bin = join(dir, "bin");
    spawnSync("mkdir", ["-p", bin]);
    reads.forEach((r, i) => writeFileSync(join(dir, `read-${i}`), r));
    writeFileSync(join(dir, "n"), "0");
    writeFileSync(
      join(bin, "gh"),
      [
        "#!/bin/bash",
        `d=${JSON.stringify(dir)}`,
        'n=$(cat "$d/n"); echo $((n + 1)) > "$d/n"',
        '[ "$1" = api ] && [ "$2" = rate_limit ] || exit 9',
        'echo "$GH_TOKEN" > "$d/token-$n"',
        'body=$(cat "$d/read-$n")',
        '[ "$body" = FAIL ] && exit 1',
        'if [ "$3" = --jq ]; then echo "$body" | jq -r "$4"; else echo "$body"; fi',
        "",
      ].join("\n"),
    );
    chmodSync(join(bin, "gh"), 0o755);
    const script = `${buildBucketLineShell()}\n${driver}\n`;
    const r = spawnSync("bash", ["-e", "-c", script], {
      encoding: "utf-8",
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, BOARD_PROJECT_TOKEN: "board-token", GH_TOKEN: "job-token" },
    });
    expect(r.status, r.stderr).toBe(0);
    expect(readFileSync(join(dir, "token-0"), "utf-8").trim(), "the bucket read must use the board token").toBe("board-token");
    return r.stdout.trim();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("#5192: the shell snippet the generated workflows carry prints the same line", () => {
  const DRIVE = 'b=$(bucket_read); a=$(bucket_read); bucket_line wf step "$b" "$a"';

  test("both reads made: the line is formatBucketLine's", () => {
    const out = runShell([rateLimit(100, 4900), rateLimit(126, 4874)], DRIVE);
    expect(out).toBe(formatBucketLine("wf", "step", READ(100, 4900), READ(126, 4874)));
  });

  test("a failed first read: unmeasured, and the line still matches", () => {
    const out = runShell(["FAIL", rateLimit(5, 4995)], DRIVE);
    expect(out).toBe(formatBucketLine("wf", "step", FAILED, READ(5, 4995)));
    expect(out).toContain("graphql_spent=unmeasured");
  });

  test("a failed second read, and a reset between the reads: both unmeasured", () => {
    expect(runShell([rateLimit(5, 4995), "FAIL"], DRIVE)).toBe(formatBucketLine("wf", "step", READ(5, 4995), FAILED));
    expect(runShell([rateLimit(4900, 100), rateLimit(20, 4980)], DRIVE)).toContain("graphql_spent=unmeasured");
  });

  test("no board token: unmeasured, and gh is never called (it would answer from another identity)", () => {
    // A fake gh that would answer is on PATH and BOARD_PROJECT_TOKEN is unset: only the guard keeps it from being called.
    const dir = mkdtempSync(join(tmpdir(), "bucket-line-notoken-"));
    try {
      const bin = join(dir, "bin");
      spawnSync("mkdir", ["-p", bin]);
      const called = join(dir, "gh-was-called");
      writeFileSync(
        join(bin, "gh"),
        ["#!/bin/bash", `: > ${JSON.stringify(called)}`, `echo '{"resources":{"graphql":{"used":1,"remaining":4999}}}'`, ""].join("\n"),
      );
      chmodSync(join(bin, "gh"), 0o755);
      const r = spawnSync("/bin/bash", ["-eo", "pipefail", "-c", `${buildBucketLineShell()}\nb=$(bucket_read); bucket_line wf step "$b" "$b"`], {
        encoding: "utf-8",
        env: { PATH: `${bin}:/usr/bin:/bin`, GH_TOKEN: "job-token" },
      });
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout.trim()).toBe(formatBucketLine("wf", "step", FAILED, FAILED));
      expect(existsSync(called), "gh must not be called without the board token").toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("an answer that is not two numbers is unmeasured, not a spend", () => {
    const out = runShell([JSON.stringify({ resources: {} }), rateLimit(5, 4995)], DRIVE);
    expect(out).toContain("graphql_used_before=unmeasured");
    expect(out).toContain("graphql_spent=unmeasured");
  });
});

describe("#5192: every board-token workflow step prints the line around its command", () => {
  const cases: Array<[string, string, string, string]> = [
    ["board-ready", "fill-ready", buildBoardReadyScript("0.0.0"), "bunx rungate@0.0.0 board-ready"],
    ["board-flow", "write-lane", buildBoardFlowScript("0.0.0"), "bunx rungate@0.0.0 board-flow"],
  ];
  for (const [workflow, step, script, command] of cases) {
    test(`${workflow}: the step reads the bucket, runs ${command}, then prints ${workflow} ${step}`, () => {
      const read1 = script.indexOf("bucket_before=$(bucket_read)");
      const run = script.indexOf(command);
      const line = script.indexOf(`bucket_line ${workflow} ${step} "$bucket_before" "$(bucket_read)"`);
      expect(read1, "no read before the command").toBeGreaterThan(-1);
      expect(run).toBeGreaterThan(read1);
      expect(line, "no line after the command").toBeGreaterThan(run);
      expect(script).toContain(buildBucketLineShell());
    });
  }

  test("the committed workflows carry the generator's step, bucket line included", () => {
    const indent = (s: string) => s.replace(/\n$/, "").split("\n").map(l => (l === "" ? "" : "          " + l)).join("\n");
    const ready = readFileSync(join(ROOT, ".github/workflows/board-ready.yml"), "utf-8");
    const flow = readFileSync(join(ROOT, ".github/workflows/board-flow.yml"), "utf-8");
    const v = BOARD_READY_PIN.exec(ready)?.[1];
    expect(v).toBeDefined();
    expect(ready).toContain(indent(buildBoardReadyScript(v as string)));
    expect(flow).toContain(indent(buildBoardFlowScript(v as string)));
  });

  // #5211: a release candidate's branch pins `7.7.73-rc.0`, and the capture once matched no pin at all there (the prerelease suffix broke the match).
  test("the pin capture reads a plain version and a prerelease one, whole", () => {
    const pinOf = (v: string) => BOARD_READY_PIN.exec(`run: bunx rungate@${v} board-ready`)?.[1];
    expect(pinOf("7.7.73")).toBe("7.7.73");
    expect(pinOf("7.7.73-rc.0")).toBe("7.7.73-rc.0");
    // The generator's own script for an rc carries that pin, so the capture and the generator agree on it.
    expect(BOARD_READY_PIN.exec(buildBoardReadyScript("7.7.73-rc.0"))?.[1]).toBe("7.7.73-rc.0");
  });
});
