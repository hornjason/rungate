/**
 * ai-review-fanout.test.ts — the fan-out runner (#5231, CI plan row 7, PR 1).
 *
 * Runs `lib/ai-review-fanout.ts` against a FAKE reviewer CLI placed first on a
 * default-deny PATH (P-055): the fake is a bash script, PATH holds it and
 * symlinks to the few utilities it uses, HOME is a temp dir and the env is
 * built from nothing, so no case reaches the network, the machine's home or a
 * real `claude`. Cases: 3 of 3 heard; one run failing; one run writing to its
 * copy; one hung run killed at the limit; the runs overlap; each run has its
 * own draft path; the merge reads a partial round as `partial`, never CLEAN.
 */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync, chmodSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { mergeDrafts, type DraftInput } from "../lib/ai-review-drafts";
import { executionAsArray, fanoutReport, fanoutStepOutputs, FANOUT_FINDINGS_DIR_PLACEHOLDER, FANOUT_FINDINGS_PATH_PLACEHOLDER, FANOUT_TREE_PLACEHOLDER, reviewerArgsFor, runFanout, type FanoutSummary } from "../lib/ai-review-fanout";
import { aiReviewDraftBasename, aiReviewExecutionCopyBasename } from "../lib/scaffold/ai-review-step";
import { FANOUT_REFUSED_EXIT, main } from "../scripts/ai-review-fanout";

setDefaultTimeout(30_000);

const TOOLS = ["bash", "cat", "dirname", "basename", "sleep", "date", "mkdir"] as const;

const FAKE = `#!/bin/bash
# The fake reviewer: behaviour for run N comes from FAKE_RUN_N (ok|fail|modify|hang|nodraft).
n=\${PWD%/tree}; n=\${n##*/run-}
var="FAKE_RUN_$n"; beh=\${!var:-ok}
echo "$(date +%s%N) start" > "$FAKE_LOG/run-$n.times"
cat > "$FAKE_LOG/prompt-$n.txt"
echo "$* " > "$FAKE_LOG/argv-$n.txt"
echo "{\\"type\\":\\"assistant\\",\\"cwd\\":\\"$PWD\\"}"
echo "{\\"type\\":\\"result\\",\\"run\\":$n}"
echo "$AI_REVIEW_FINDINGS_PATH" > "$FAKE_LOG/path-$n.txt"
draft() { echo '{"verdict":"PASS","findings":[],"review_summary":"run '$n' found nothing"}' > "$AI_REVIEW_FINDINGS_PATH"; }
case "$beh" in
  fail) exit 3 ;;
  modify) echo "planted" >> README.md; draft ;;
  hang) sleep 60 & echo $! > "$FAKE_LOG/sleeper-$n.pid"; wait ;;
  drafthang) draft; sleep 60 & wait ;;
  nodraft) ;;
  *) sleep "\${FAKE_SLEEP:-0}"; draft ;;
esac
echo "$(date +%s%N) end" >> "$FAKE_LOG/run-$n.times"
`;

let root: string;
let counter = 0;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "rungate-fanout-test-"));
  const bin = join(root, "bin");
  const tools = join(root, "tools");
  mkdirSync(bin);
  mkdirSync(tools);
  for (const t of TOOLS) {
    const real = Bun.which(t);
    if (real === null) throw new Error(`the sandbox needs ${t}`);
    symlinkSync(real, join(tools, t));
  }
  writeFileSync(join(bin, "claude"), FAKE);
  chmodSync(join(bin, "claude"), 0o755);
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

interface Case {
  dir: string;
  tree: string;
  out: string;
  log: string;
}

/** A fresh sealed tree, out dir and log dir for one case. */
function fresh(): Case {
  const dir = join(root, `case-${++counter}`);
  const tree = join(dir, "tree");
  mkdirSync(join(tree, "src"), { recursive: true });
  mkdirSync(join(tree, ".git"));
  writeFileSync(join(tree, "README.md"), "hello\n");
  writeFileSync(join(tree, "src", "a.txt"), "a\n");
  writeFileSync(join(tree, ".git", "HEAD"), "ref: refs/heads/main\n");
  const log = join(dir, "log");
  mkdirSync(log);
  return { dir, tree, out: join(dir, "out"), log };
}

function run(c: Case, behaviours: Record<string, string>, extra: { timeoutMs?: number; sleep?: string } = {}): Promise<FanoutSummary> {
  return runFanout({
    tree: c.tree,
    prompt: `review it, write your draft to ${FANOUT_FINDINGS_PATH_PLACEHOLDER}`,
    runs: 3,
    reviewer: { command: "claude", args: ["-p"] },
    outDir: c.out,
    timeoutMs: extra.timeoutMs ?? 20_000,
    scratchDir: join(c.dir, "scratch"),
    env: { PATH: `${join(root, "bin")}:${join(root, "tools")}`, HOME: join(c.dir, "home"), FAKE_LOG: c.log, FAKE_SLEEP: extra.sleep ?? "0", ...behaviours },
  });
}

const draftPath = (c: Case, k: number): string => join(c.out, aiReviewDraftBasename(k));
const execPath = (c: Case, k: number): string => join(c.out, aiReviewExecutionCopyBasename(k));
const mergeOf = (c: Case) =>
  mergeDrafts(
    [1, 2, 3].map((k): DraftInput => (existsSync(draftPath(c, k)) ? { path: draftPath(c, k), text: readFileSync(draftPath(c, k), "utf-8") } : { path: draftPath(c, k), text: null })),
  );

describe("ai-review-fanout", () => {
  test("3 of 3 heard: every run publishes its draft and execution file under the sequential names", async () => {
    const c = fresh();
    const s = await run(c, {});
    expect(s.planned).toBe(3);
    expect(s.heard).toBe(3);
    expect(s.runs.map(r => r.outcome)).toEqual(["heard", "heard", "heard"]);
    for (const k of [1, 2, 3]) {
      expect(JSON.parse(readFileSync(draftPath(c, k), "utf-8")).review_summary).toBe(`run ${k} found nothing`);
      expect(readFileSync(execPath(c, k), "utf-8")).toContain(`"run":${k}`);
      expect(s.runs[k - 1].draftSha).toMatch(/^[0-9a-f]{64}$/);
    }
    const m = mergeOf(c);
    expect(m.drafts.map(d => d.status)).toEqual(["parsed", "parsed", "parsed"]);
    expect(m.payload).not.toBeNull();
  });

  test("each run gets the prompt on stdin with its own draft path, and its own copy of the tree", async () => {
    const c = fresh();
    await run(c, {});
    const paths = [1, 2, 3].map(k => readFileSync(join(c.log, `path-${k}.txt`), "utf-8").trim());
    expect(new Set(paths).size).toBe(3);
    for (const k of [1, 2, 3]) {
      expect(paths[k - 1]).toContain(`run-${k}`);
      expect(readFileSync(join(c.log, `prompt-${k}.txt`), "utf-8")).toBe(`review it, write your draft to ${paths[k - 1]}`);
    }
    // the sealed tree itself was never run in
    expect(readFileSync(join(c.tree, "README.md"), "utf-8")).toBe("hello\n");
  });

  test("relative tree, out dir and scratch dir mean the caller's cwd, not each run's copy", async () => {
    const c = fresh();
    const rel = (p: string): string => relative(process.cwd(), p);
    const s = await runFanout({
      tree: rel(c.tree),
      prompt: `review it, write your draft to ${FANOUT_FINDINGS_PATH_PLACEHOLDER}`,
      runs: 3,
      reviewer: { command: "claude", args: ["-p"] },
      outDir: rel(c.out),
      timeoutMs: 20_000,
      scratchDir: rel(join(c.dir, "scratch")),
      env: { PATH: `${join(root, "bin")}:${join(root, "tools")}`, HOME: join(c.dir, "home"), FAKE_LOG: c.log, FAKE_SLEEP: "0" },
    });
    expect(s.heard).toBe(3);
    for (const k of [1, 2, 3]) expect(existsSync(draftPath(c, k))).toBe(true);
  });

  test("a scratch dir inside the tree is refused before anything is written", async () => {
    const c = fresh();
    const inside = join(c.tree, "scratch");
    await expect(
      runFanout({
        tree: c.tree,
        prompt: "x",
        runs: 1,
        reviewer: { command: "claude", args: [] },
        outDir: c.out,
        timeoutMs: 1000,
        scratchDir: inside,
        env: { PATH: `${join(root, "bin")}:${join(root, "tools")}` },
      }),
    ).rejects.toThrow(/sits inside the tree/);
    expect(existsSync(inside)).toBe(false);
    expect(existsSync(c.out)).toBe(false);
  });

  test("the runs overlap: every run starts before any run ends", async () => {
    const c = fresh();
    const s = await run(c, {}, { sleep: "1" });
    expect(s.heard).toBe(3);
    const stamp = (k: number, what: string): number => {
      const line = readFileSync(join(c.log, `run-${k}.times`), "utf-8").split("\n").find(l => l.endsWith(what));
      return Number((line as string).split(" ")[0]);
    };
    const latestStart = Math.max(...[1, 2, 3].map(k => stamp(k, "start")));
    const earliestEnd = Math.min(...[1, 2, 3].map(k => stamp(k, "end")));
    expect(latestStart).toBeLessThan(earliestEnd);
  });

  test("one run failing: 2 of 3 heard, its paths stay absent and the round is not CLEAN", async () => {
    const c = fresh();
    const s = await run(c, { FAKE_RUN_2: "fail" });
    expect(s.heard).toBe(2);
    expect(s.runs[1].outcome).toBe("failed");
    expect(s.runs[1].exitCode).toBe(3);
    expect(existsSync(draftPath(c, 2))).toBe(false);
    expect(existsSync(execPath(c, 2))).toBe(false);
    expect(existsSync(draftPath(c, 1)) && existsSync(draftPath(c, 3))).toBe(true);
    const m = mergeOf(c);
    expect(m.drafts.map(d => d.status)).toEqual(["parsed", "absent", "parsed"]);
    expect(m.payload).toBeNull(); // a partial round with nothing blocking is withheld: UNMEASURED, never a pass
  });

  test("a run that writes to its copy is refused, named, and publishes nothing", async () => {
    const c = fresh();
    const s = await run(c, { FAKE_RUN_3: "modify" });
    expect(s.heard).toBe(2);
    expect(s.runs[2].outcome).toBe("modified");
    expect(s.runs[2].modified).toEqual(["README.md"]);
    expect(fanoutReport(s).join("\n")).toContain("run 3: modified");
    expect(fanoutReport(s).join("\n")).toContain("README.md");
    expect(existsSync(draftPath(c, 3))).toBe(false);
    expect(existsSync(execPath(c, 3))).toBe(false);
    expect(readFileSync(join(c.tree, "README.md"), "utf-8")).toBe("hello\n");
    expect(mergeOf(c).payload).toBeNull();
  });

  test("a hung run is killed at the limit with its children, named; the others are still heard", async () => {
    const c = fresh();
    const s = await run(c, { FAKE_RUN_1: "hang" }, { timeoutMs: 1500 });
    expect(s.runs[0].outcome).toBe("timeout");
    expect(s.runs[0].why).toContain("1500 ms");
    expect(s.runs[0].seconds).toBeLessThan(10);
    expect(s.heard).toBe(2);
    expect(existsSync(draftPath(c, 1))).toBe(false);
    const sleeper = Number(readFileSync(join(c.log, "sleeper-1.pid"), "utf-8"));
    // the group was killed, not just the shell: the sleeper is gone, or a zombie nobody reaped yet
    // (a killed process is still tearing down for a moment, so read its state until it settles).
    // `process.kill(pid, 0)` asks whether the pid exists on any OS; /proc, where there is one, tells a zombie from a live process.
    const stateOf = (): string => {
      try {
        process.kill(sleeper, 0);
      } catch {
        return "gone"; // no such process
      }
      try {
        return readFileSync(`/proc/${sleeper}/stat`, "utf-8").replace(/^.*\) /, "")[0];
      } catch {
        return "alive"; // it exists and this OS has no /proc to say more
      }
    };
    let state = stateOf();
    for (let i = 0; i < 50 && !["gone", "Z"].includes(state); i++) {
      await Bun.sleep(100);
      state = stateOf();
    }
    expect(["gone", "Z"]).toContain(state);
  });

  test("a run that wrote its draft and then hung is timeout: its draft and execution file are never published", async () => {
    const c = fresh();
    const s = await run(c, { FAKE_RUN_1: "drafthang" }, { timeoutMs: 1500 });
    expect(s.runs[0].outcome).toBe("timeout");
    expect(existsSync(join(c.dir, "scratch", "run-1", "findings", "ai-review-findings.json"))).toBe(true); // the draft was written
    expect(existsSync(draftPath(c, 1))).toBe(false);
    expect(existsSync(execPath(c, 1))).toBe(false);
    expect(s.heard).toBe(2);
    expect(mergeOf(c).drafts[0].status).toBe("absent");
  });

  test("exit 0 with no draft is named no-draft and publishes nothing", async () => {
    const c = fresh();
    const s = await run(c, { FAKE_RUN_2: "nodraft" });
    expect(s.runs[1].outcome).toBe("no-draft");
    expect(existsSync(execPath(c, 2))).toBe(false);
    expect(s.heard).toBe(2);
  });

  test("a file an earlier call left in the out dir is not read as a run's draft", async () => {
    const c = fresh();
    mkdirSync(c.out, { recursive: true });
    writeFileSync(draftPath(c, 2), '{"verdict":"PASS","findings":[],"review_summary":"stale"}');
    const s = await run(c, { FAKE_RUN_2: "fail" });
    expect(s.heard).toBe(2);
    expect(existsSync(draftPath(c, 2))).toBe(false);
  });

  test("a draft or tree file an earlier call left in the scratch dir never stands in for this run's", async () => {
    const c = fresh();
    const stale = join(c.dir, "scratch", "run-2", "findings");
    mkdirSync(stale, { recursive: true });
    writeFileSync(join(stale, "ai-review-findings.json"), '{"verdict":"PASS","findings":[],"review_summary":"stale"}');
    mkdirSync(join(c.dir, "scratch", "run-2", "tree"), { recursive: true });
    writeFileSync(join(c.dir, "scratch", "run-2", "tree", "leftover.txt"), "x");
    const s = await run(c, { FAKE_RUN_2: "nodraft" });
    expect(s.runs[1].outcome).toBe("no-draft");
    expect(existsSync(draftPath(c, 2))).toBe(false);
    expect(existsSync(join(c.dir, "scratch", "run-2", "tree", "leftover.txt"))).toBe(false);
  });

  test("a reviewer that cannot start is a failed run, not a thrown call; the others are still heard", async () => {
    const c = fresh();
    const s = await runFanout({
      tree: c.tree,
      prompt: "p",
      runs: 3,
      reviewer: { command: join(c.dir, "no-such-reviewer"), args: [] },
      outDir: c.out,
      timeoutMs: 5_000,
      scratchDir: join(c.dir, "scratch"),
      env: { PATH: join(root, "tools") },
    });
    expect(s.heard).toBe(0);
    expect(s.runs.map(r => r.outcome)).toEqual(["failed", "failed", "failed"]);
    expect(existsSync(draftPath(c, 1))).toBe(false);
  });

  test("the script refuses a call it cannot read with the one exit constant, and runs a good call", async () => {
    expect(FANOUT_REFUSED_EXIT).toBe(2);
    const quiet = console.log;
    const err = console.error;
    console.log = () => {};
    console.error = () => {};
    try {
      expect(await main(["--runs", "3"])).toBe(FANOUT_REFUSED_EXIT);
      const c = fresh();
      const promptFile = join(c.dir, "prompt.txt");
      writeFileSync(promptFile, `go ${FANOUT_FINDINGS_PATH_PLACEHOLDER}`);
      const env = { PATH: `${join(root, "bin")}:${join(root, "tools")}`, HOME: join(c.dir, "home"), FAKE_LOG: c.log };
      const argv = ["--tree", c.tree, "--prompt-file", promptFile, "--runs", "3", "--out-dir", c.out, "--scratch", join(c.dir, "scratch"), "--timeout-seconds", "20"];
      expect(await main([...argv, "--runs", "0", "--", "claude", "-p"], env)).toBe(FANOUT_REFUSED_EXIT);
      expect(await main([...argv, "--", "claude", "-p"], env)).toBe(0);
      expect(existsSync(draftPath(c, 3))).toBe(true);
    } finally {
      console.log = quiet;
      console.error = err;
    }
  });

  test("the tree placeholder in an argument is each run's own copy, and the kept transcript names the checkout, not the copy", async () => {
    const c = fresh();
    const s = await runFanout({
      tree: c.tree,
      prompt: `go ${FANOUT_FINDINGS_PATH_PLACEHOLDER}`,
      runs: 3,
      reviewer: { command: "claude", args: ["-p", `--disallowedTools=Read(/${FANOUT_TREE_PLACEHOLDER}/README.md)`] },
      outDir: c.out,
      timeoutMs: 20_000,
      scratchDir: join(c.dir, "scratch"),
      env: { PATH: `${join(root, "bin")}:${join(root, "tools")}`, HOME: join(c.dir, "home"), FAKE_LOG: c.log },
    });
    expect(s.heard).toBe(3);
    for (const k of [1, 2, 3]) {
      const argv = readFileSync(join(c.log, `argv-${k}.txt`), "utf-8").trim();
      expect(argv, "the placeholder reached the session unreplaced").not.toContain(FANOUT_TREE_PLACEHOLDER);
      const copy = argv.slice(argv.indexOf("Read(/") + 5, argv.indexOf("/README.md"));
      expect(copy.startsWith("/")).toBe(true);
      expect(copy, `run ${k}'s rule names a tree that is not its own copy`).toContain(`run-${k}`);
      expect(copy.endsWith("/tree")).toBe(true);
      const exec = readFileSync(execPath(c, k), "utf-8");
      expect(exec, "the transcript still names the run's copy, so the readers' --checkout-root cannot match it").not.toContain(`/run-${k}/`);
      expect(exec).toContain(`"cwd":"${c.tree}"`);
    }
  });

  test("a tree and scratch dir reached through a symlink: the kept transcript still names the checkout, not the run's copy", async () => {
    const c = fresh();
    const link = join(root, `link-${++counter}`);
    symlinkSync(c.dir, link);
    const s = await runFanout({
      tree: join(link, "tree"),
      prompt: `go ${FANOUT_FINDINGS_PATH_PLACEHOLDER}`,
      runs: 3,
      reviewer: { command: "claude", args: ["-p"] },
      outDir: c.out,
      timeoutMs: 20_000,
      scratchDir: join(link, "scratch"),
      env: { PATH: `${join(root, "bin")}:${join(root, "tools")}`, HOME: join(c.dir, "home"), FAKE_LOG: c.log },
    });
    expect(s.heard).toBe(3);
    for (const k of [1, 2, 3]) {
      const exec = readFileSync(execPath(c, k), "utf-8");
      expect(exec, "the session's real-path copy was not rewritten").not.toContain(`/run-${k}/`);
      expect(exec).toContain(`"cwd":"${join(link, "tree")}"`);
    }
  });

  /**
   * One run whose reviewer prints both spellings of its tree (its cwd, which bash reads by the real path, and the tree placeholder it was handed,
   * which is the spelled path), with the scratch dir given as `scratchDir`. Returns the first turn of the kept transcript.
   */
  async function tailSpellingTurn(c: Case, scratchDir: string): Promise<{ cwd: string; arg: string }> {
    const bin = join(c.dir, "echo-bin");
    mkdirSync(bin);
    writeFileSync(
      join(bin, "claude"),
      `#!/bin/bash\necho "{\\"type\\":\\"assistant\\",\\"cwd\\":\\"$PWD\\",\\"arg\\":\\"$1\\"}"\necho '{"verdict":"PASS","findings":[],"review_summary":"x"}' > "$AI_REVIEW_FINDINGS_PATH"\n`,
    );
    chmodSync(join(bin, "claude"), 0o755);
    const s = await runFanout({
      tree: c.tree,
      prompt: `go ${FANOUT_FINDINGS_PATH_PLACEHOLDER}`,
      runs: 1,
      reviewer: { command: "claude", args: [FANOUT_TREE_PLACEHOLDER] },
      outDir: c.out,
      timeoutMs: 20_000,
      scratchDir,
      env: { PATH: `${bin}:${join(root, "tools")}`, HOME: join(c.dir, "home"), FAKE_LOG: c.log },
    });
    expect(s.heard).toBe(1);
    return JSON.parse(readFileSync(execPath(c, 1), "utf-8"))[0] as { cwd: string; arg: string };
  }

  test("a scratch dir whose real path is the tail of its spelled path: the kept transcript names the checkout everywhere, never half a path (#5245)", async () => {
    // `link` points at the filesystem root, so `${link}${real}` is a spelling whose tail is the real path: replacing the real path first
    // rewrites the tail of every spelled path, and the spelled one is then never found.
    const c = fresh();
    const link = join(root, `rootlink-${++counter}`);
    symlinkSync("/", link);
    const turn = await tailSpellingTurn(c, join(`${link}${realpathSync(c.dir)}`, "scratch"));
    expect(turn.arg, "the spelled copy the session was handed was not rewritten to the checkout").toBe(c.tree);
    expect(turn.cwd, "the real-path copy the session reported was not rewritten to the checkout").toBe(c.tree);
  });

  test("a scratch dir whose spelled path is the tail of its real path (the macOS /tmp case): the kept transcript still names the checkout everywhere (#5245)", async () => {
    // The mirror of the case above, so that only the longer-first rule passes both: swapping the order to spelled-first rewrites the tail of the real path.
    const c = fresh();
    const n = ++counter;
    const target = join(realpathSync(root), `q-${n}`, root, `a-${n}`);
    mkdirSync(target, { recursive: true });
    const link = join(root, `a-${n}`);
    symlinkSync(target, link);
    const turn = await tailSpellingTurn(c, join(link, "scratch"));
    expect(turn.arg, "the spelled copy the session was handed was not rewritten to the checkout").toBe(c.tree);
    expect(turn.cwd, "the real-path copy the session reported was not rewritten to the checkout").toBe(c.tree);
  });

  test("a relative PATH entry is read against the caller's cwd, not the run's tree copy", async () => {
    const c = fresh();
    const relbin = join(c.dir, "relbin");
    mkdirSync(relbin);
    writeFileSync(join(relbin, "claude"), FAKE);
    chmodSync(join(relbin, "claude"), 0o755);
    const s = await runFanout({
      tree: c.tree,
      prompt: `x ${FANOUT_FINDINGS_PATH_PLACEHOLDER}`,
      runs: 1,
      reviewer: { command: "claude", args: ["-p"] },
      outDir: c.out,
      timeoutMs: 20_000,
      scratchDir: join(c.dir, "scratch"),
      env: { PATH: `${relative(process.cwd(), relbin)}:${join(root, "tools")}`, HOME: join(c.dir, "home"), FAKE_LOG: c.log },
    });
    expect(s.runs[0].why).toBeUndefined();
    expect(s.heard).toBe(1);
  });

  test("a tree inside the scratch dir is refused before anything is written, as the scratch dir inside the tree is", async () => {
    const c = fresh();
    const scratch = join(c.dir, "scratch");
    const nested = join(scratch, "run-1", "tree");
    mkdirSync(nested, { recursive: true });
    writeFileSync(join(nested, "keep.txt"), "mine\n");
    await expect(
      runFanout({
        tree: nested,
        prompt: "x",
        runs: 1,
        reviewer: { command: "claude", args: [] },
        outDir: c.out,
        timeoutMs: 1000,
        scratchDir: scratch,
        env: { PATH: `${join(root, "bin")}:${join(root, "tools")}` },
      }),
    ).rejects.toThrow(/sits inside the scratch dir/);
    expect(readFileSync(join(nested, "keep.txt"), "utf-8")).toBe("mine\n");
    expect(existsSync(c.out)).toBe(false);
  });

  test("the findings-dir placeholder in a reviewer argument becomes that run's own findings dir", async () => {
    const c = fresh();
    await runFanout({
      tree: c.tree,
      prompt: "x",
      runs: 3,
      reviewer: { command: "claude", args: ["--add-dir", FANOUT_FINDINGS_DIR_PLACEHOLDER] },
      outDir: c.out,
      timeoutMs: 20_000,
      scratchDir: join(c.dir, "scratch"),
      env: { PATH: `${join(root, "bin")}:${join(root, "tools")}`, HOME: join(c.dir, "home"), FAKE_LOG: c.log },
    });
    for (const k of [1, 2, 3]) {
      // the fake reports the dir it was given as its draft path's parent: each run's own, distinct from the others
      expect(readFileSync(join(c.log, `path-${k}.txt`), "utf-8").trim()).toBe(join(c.dir, "scratch", `run-${k}`, "findings", "ai-review-findings.json"));
    }
  });

  test("the execution file is a JSON array of the CLI's messages, whether it printed one JSON value or one per line", () => {
    expect(JSON.parse(executionAsArray('{"type":"system"}\n{"type":"result"}\n'))).toEqual([{ type: "system" }, { type: "result" }]);
    expect(executionAsArray('[{"type":"result"}]\n')).toBe('[{"type":"result"}]\n');
    // a text with a line that does not parse is kept as written: the readers then read it as unmeasured, never as a pass
    expect(executionAsArray('{"type":"system"}\nnot json\n')).toBe('{"type":"system"}\nnot json\n');
    expect(executionAsArray("")).toBe("");
  });

  test("a heard run's published execution file parses as an array", async () => {
    const c = fresh();
    const s = await run(c, {});
    expect(s.heard).toBe(3);
    expect(JSON.parse(readFileSync(execPath(c, 1), "utf-8"))).toEqual([{ type: "assistant", cwd: c.tree }, { type: "result", run: 1 }]);
  });

  test("step outputs: heard runs read success with their digests, any other run reads failure with none, failed_first is true", async () => {
    const c = fresh();
    const s = await run(c, { FAKE_RUN_2: "fail", FAKE_RUN_3: "modify" });
    const lines = fanoutStepOutputs(s);
    expect(lines).toContain("heard=1");
    expect(lines).toContain("failed_first=true");
    expect(lines).toContain("run_1_outcome=success");
    expect(lines.find(l => l.startsWith("run_1_draft_sha="))).toMatch(/^run_1_draft_sha=[0-9a-f]{64}$/);
    expect(lines.find(l => l.startsWith("run_1_execution_sha="))).toMatch(/^run_1_execution_sha=[0-9a-f]{64}$/);
    for (const k of [2, 3]) {
      expect(lines).toContain(`run_${k}_outcome=failure`);
      expect(lines).toContain(`run_${k}_draft_sha=`);
      expect(lines).toContain(`run_${k}_execution_sha=`);
    }
  });

  test("failed_first is false when every run was heard", async () => {
    const c = fresh();
    const s = await run(c, {});
    expect(fanoutStepOutputs(s)).toContain("failed_first=false");
  });

  test("--github-output appends those outputs", async () => {
    const quiet = console.log;
    console.log = () => {};
    try {
      const c = fresh();
      const promptFile = join(c.dir, "prompt.txt");
      writeFileSync(promptFile, `go ${FANOUT_FINDINGS_PATH_PLACEHOLDER}`);
      const outputs = join(c.dir, "github-output");
      writeFileSync(outputs, "earlier=1\n");
      const env = { PATH: `${join(root, "bin")}:${join(root, "tools")}`, HOME: join(c.dir, "home"), FAKE_LOG: c.log };
      const argv = ["--tree", c.tree, "--prompt-file", promptFile, "--runs", "3", "--out-dir", c.out, "--scratch", join(c.dir, "scratch"), "--timeout-seconds", "20", "--github-output", outputs];
      expect(await main([...argv, "--", "claude", "-p"], env)).toBe(0);
      const text = readFileSync(outputs, "utf-8");
      expect(text.startsWith("earlier=1\n")).toBe(true);
      expect(text).toContain("heard=3\n");
      expect(text).toContain("run_3_outcome=success\n");
    } finally {
      console.log = quiet;
    }
  });
});

describe("ai-review-fanout sibling confinement (Ops CHANGES a668f955c6)", () => {
  const mk = (k: number) => ({ run: k, tree: `/s/run-${k}/tree`, findingsDir: `/s/run-${k}/findings` }) as never;
  const all = [mk(1), mk(2), mk(3)];
  test("run 1's disallow list leads with a Read and an Edit deny for runs 2 and 3, never for itself", () => {
    const args = reviewerArgsFor(["--disallowedTools", "Grep,Glob"], all[0], all);
    expect(args[1]).toBe("Read(//s/run-2/**),Edit(//s/run-2/**),Read(//s/run-3/**),Edit(//s/run-3/**),Grep,Glob");
    expect(args[1]).not.toContain("run-1");
  });
  test("an argument not after --disallowedTools is left alone", () => {
    expect(reviewerArgsFor(["--add-dir", FANOUT_FINDINGS_DIR_PLACEHOLDER], all[1], all)).toEqual(["--add-dir", "/s/run-2/findings"]);
  });
});
