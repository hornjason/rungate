/**
 * ai-review-fanout-step.test.ts — the GENERATED fan-out step and its inputs
 * check, run as shell (#5231, CI plan row 7, PR 3).
 *
 * `buildFanoutScript` and `buildFanoutInputsCheckScript` are the two `run:`
 * bodies the job emits. Here each is run by bash against a FAKE `claude` that is
 * the only reviewer on a default-deny PATH (P-055): PATH holds the fake and
 * symlinks to the few tools the scripts use, HOME is a temp dir and the env is
 * built from nothing, so no case reaches the network, the machine's home or a
 * real `claude`. The one thing replaced is the published `bunx rungate@<v>`
 * line, which runs this checkout's `scripts/ai-review-fanout.ts` instead (the
 * test asserts the replacement happened, so it cannot pass on an unrun script).
 *
 * Cases: 3 of 3 heard; one failing run reads `failure` and the round is not
 * CLEAN; an empty prompt starts nothing; a missing executable starts nothing and
 * says UNMEASURED; the shared inputs are read-only while the sessions run; the
 * seal check refuses a changed input, an added input, a missing seal. Each
 * refusal also runs as a mutant with the exit constant set to 0, which must NOT
 * refuse.
 */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { mergeDrafts, type DraftInput } from "../lib/ai-review-drafts";
import {
  AI_REVIEW_ADJUDICATOR_PACKAGE,
  AI_REVIEW_BASELINE_STEP_ID,
  AI_REVIEW_BASELINE_STEP_NAME,
  AI_REVIEW_FANOUT_STEP_ID,
  AI_REVIEW_RESOLVE_STEP_ID,
  AI_REVIEW_RUNTIME_CONFIG_PATHS,
  buildResolveScript,
  buildDriftScript,
  AI_REVIEW_FRESH_CWD,
  AI_REVIEW_FANOUT_COMMAND,
  AI_REVIEW_INPUTS_MANIFEST_BASENAME,
  AI_REVIEW_KEPT_DIR_SUFFIX,
  AI_REVIEW_REQUIRED_EXIT,
  aiReviewDraftBasename,
  buildFanoutInputsCheckScript,
  buildFanoutScript,
} from "../lib/scaffold/ai-review-step";

setDefaultTimeout(60_000);

const VERSION = "9.9.9";
const REPO = resolve(import.meta.dir, "..");
const PUBLISHED = `bunx ${AI_REVIEW_ADJUDICATOR_PACKAGE}@${VERSION} ${AI_REVIEW_FANOUT_COMMAND}`;
const TOOLS = ["bash", "cat", "dirname", "basename", "sleep", "date", "mkdir", "mktemp", "chmod", "rm", "touch", "sha256sum", "cut", "find", "sort", "grep", "cd", "bun"] as const;
const ROOT_USER = typeof process.getuid === "function" && process.getuid() === 0;

const FAKE = `#!/bin/bash
# The fake reviewer: behaviour for run N comes from FAKE_RUN_N (ok|fail|probe).
n=\${PWD%/tree}; n=\${n##*/run-}
var="FAKE_RUN_$n"; beh=\${!var:-ok}
cat > "$FAKE_LOG/prompt-$n.txt"
echo "$* " > "$FAKE_LOG/argv-$n.txt"
echo "{\\"type\\":\\"result\\",\\"run\\":$n}"
draft() { echo '{"verdict":"PASS","findings":[],"review_summary":"run '$n' found nothing"}' > "$AI_REVIEW_FINDINGS_PATH"; }
case "$beh" in
  fail) exit 3 ;;
  probe) if touch "$SHARED_DIR/planted-$n" 2>/dev/null; then echo wrote > "$FAKE_LOG/shared-$n"; else echo denied > "$FAKE_LOG/shared-$n"; fi; draft ;;
  *) draft ;;
esac
`;

let root: string;
let counter = 0;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "rungate-fanout-step-test-"));
  const bin = join(root, "bin");
  const tools = join(root, "tools");
  mkdirSync(bin);
  mkdirSync(tools);
  for (const t of TOOLS) {
    if (t === "cd") continue; // a shell builtin
    const real = Bun.which(t);
    if (real === null) throw new Error(`the sandbox needs ${t}`);
    symlinkSync(real, join(tools, t));
  }
  writeFileSync(join(bin, "claude"), FAKE);
  chmodSync(join(bin, "claude"), 0o755);
});
afterAll(() => {
  // The step leaves nothing read-only, but a failed case may.
  Bun.spawnSync(["chmod", "-R", "u+w", root]);
  rmSync(root, { recursive: true, force: true });
});

interface Case {
  dir: string;
  /** The shared findings directory (what the prompt step wrote, sealed). */
  shared: string;
  payload: string;
  kept: string;
  tree: string;
  log: string;
  temp: string;
  output: string;
}

function fresh(): Case {
  const dir = join(root, `case-${++counter}`);
  const shared = join(dir, "findings");
  const tree = join(dir, "workspace");
  const log = join(dir, "log");
  const temp = join(dir, "runner-temp");
  // One call per directory, not a loop: test/checkout-writes-ignored.test.ts
  // resolves each destination to tmpdir(), and a loop variable it cannot.
  mkdirSync(shared, { recursive: true });
  mkdirSync(join(tree, "src"), { recursive: true });
  mkdirSync(join(tree, ".git"), { recursive: true });
  mkdirSync(log, { recursive: true });
  mkdirSync(temp, { recursive: true });
  mkdirSync(join(dir, "home"), { recursive: true });
  writeFileSync(join(tree, "README.md"), "hello\n");
  writeFileSync(join(tree, ".git", "HEAD"), "ref: refs/heads/main\n");
  writeFileSync(join(shared, "ai-review-diff.patch"), "diff\n");
  const output = join(dir, "github-output");
  writeFileSync(output, "");
  return { dir, shared, payload: join(shared, "ai-review-findings.json"), kept: `${shared}${AI_REVIEW_KEPT_DIR_SUFFIX}`, tree, log, temp, output };
}

/** The fan-out script with the published `bunx` line replaced by this checkout's entry. */
function fanoutScript(mutate: (s: string) => string = s => s): string {
  const real = buildFanoutScript(VERSION);
  expect(real, "the script no longer calls the published fan-out, so the replacement below would run nothing").toContain(PUBLISHED);
  return mutate(real.replace(PUBLISHED, `bun ${join(REPO, "scripts", "ai-review-fanout.ts")}`));
}

interface Ran {
  code: number;
  out: string;
  outputs: Record<string, string>;
}

async function runScript(script: string, c: Case, env: Record<string, string>): Promise<Ran> {
  const p = Bun.spawn(["bash", "-c", script], {
    env: {
      PATH: join(root, "tools"),
      HOME: join(c.dir, "home"),
      RUNNER_TEMP: c.temp,
      GITHUB_WORKSPACE: c.tree,
      GITHUB_OUTPUT: c.output,
      AI_REVIEW_FINDINGS_PATH: c.payload,
      FAKE_LOG: c.log,
      SHARED_DIR: c.shared,
      ...env,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  const outputs: Record<string, string> = {};
  for (const line of readFileSync(c.output, "utf-8").split("\n")) {
    const i = line.indexOf("=");
    if (i > 0) outputs[line.slice(0, i)] = line.slice(i + 1);
  }
  return { code, out: out + err, outputs };
}

const claude = (): string => join(root, "bin", "claude");
const stepEnv = (extra: Record<string, string> = {}): Record<string, string> => ({
  AI_REVIEW_PROMPT: "review it and write your draft to PAYLOAD_HERE",
  AI_REVIEW_CLAUDE_ARGS: "--model fake --max-turns 3",
  AI_REVIEW_CLAUDE_EXECUTABLE: claude(),
  ...extra,
});
const promptWith = (c: Case): string => `review it and write your draft to ${c.payload}`;
const mergeOf = (c: Case) =>
  mergeDrafts(
    [1, 2, 3].map((k): DraftInput => {
      const path = join(c.kept, aiReviewDraftBasename(k));
      return { path, text: existsSync(path) ? readFileSync(path, "utf-8") : null };
    }),
  );

describe("the generated fan-out step", () => {
  test("3 of 3 heard: three sessions each read the prompt with their own draft path, and the outputs name each run", async () => {
    const c = fresh();
    const r = await runScript(fanoutScript(), c, stepEnv({ AI_REVIEW_PROMPT: promptWith(c) }));
    expect(r.code).toBe(0);
    expect(r.outputs.heard).toBe("3");
    expect(r.outputs.failed_first).toBe("false");
    expect(r.outputs.keep_failed).toBeUndefined();
    for (const k of [1, 2, 3]) {
      expect(r.outputs[`run_${k}_outcome`], r.out).toBe("success");
      expect(r.outputs[`run_${k}_draft_sha`]).toMatch(/^[0-9a-f]{64}$/);
      expect(r.outputs[`run_${k}_execution_sha`]).toMatch(/^[0-9a-f]{64}$/);
      const prompt = readFileSync(join(c.log, `prompt-${k}.txt`), "utf-8");
      expect(prompt, `run ${k} was not given its own draft path`).toContain(`run-${k}`);
      expect(prompt, `run ${k} was given the shared payload path`).not.toContain(c.payload);
      const argv = readFileSync(join(c.log, `argv-${k}.txt`), "utf-8");
      expect(argv).toContain("--permission-mode dontAsk");
      expect(argv).toContain("--model fake --max-turns 3");
      expect(argv).toContain("--add-dir ");
    }
    expect(mergeOf(c).drafts.map(d => d.status)).toEqual(["parsed", "parsed", "parsed"]);
    // The step leaves the shared inputs writable and no scratch behind.
    expect(existsSync(join(c.temp, "rungate-fanout"))).toBe(false);
    writeFileSync(join(c.shared, "after"), "x");
  });

  test("one failing run reads `failure`, 2 of 3 are heard, and the round is partial, never CLEAN", async () => {
    const c = fresh();
    const r = await runScript(fanoutScript(), c, stepEnv({ AI_REVIEW_PROMPT: promptWith(c), FAKE_RUN_2: "fail" }));
    expect(r.code, "the step itself must not fail: the failed run is read by the merge").toBe(0);
    expect(r.outputs.run_1_outcome).toBe("success");
    expect(r.outputs.run_2_outcome).toBe("failure");
    expect(r.outputs.run_3_outcome).toBe("success");
    expect(r.outputs.run_2_draft_sha).toBe("");
    expect(r.outputs.run_2_execution_sha).toBe("");
    expect(r.outputs.heard).toBe("2");
    const m = mergeOf(c);
    expect(m.drafts[0].status).toBe("parsed");
    expect(m.drafts[1].status, "the failed run's draft must not read as heard").not.toBe("parsed");
    expect(m.drafts[2].status).toBe("parsed");
    expect(m.payload, "a partial round with nothing blocking is withheld (UNMEASURED), never a pass").toBeNull();
  });

  test("an empty prompt starts no session and reports every run skipped", async () => {
    const c = fresh();
    const r = await runScript(fanoutScript(), c, stepEnv({ AI_REVIEW_PROMPT: "" }));
    expect(r.code).toBe(0);
    for (const k of [1, 2, 3]) expect(r.outputs[`run_${k}_outcome`]).toBe("skipped");
    expect(r.outputs.heard).toBeUndefined();
    expect(readdirSync(c.log), "a reviewer session started on an empty prompt").toEqual([]);
    expect(existsSync(c.kept)).toBe(false);
  });

  test("mutants: without the empty-prompt guard, or the path substitution, the cases above go red", async () => {
    const c1 = fresh();
    const noGuard = fanoutScript(s => s.replace(/if \[ -z "\$\{AI_REVIEW_PROMPT:-\}" \]; then/, 'if false; then'));
    expect(noGuard).toContain("if false; then");
    await runScript(noGuard, c1, stepEnv({ AI_REVIEW_PROMPT: "" }));
    expect(readdirSync(c1.log).length, "with the guard removed an empty prompt still starts sessions, so the empty-prompt case can fail").toBeGreaterThan(0);
    const c2 = fresh();
    const noSubst = fanoutScript(s => s.replace(/\$\{AI_REVIEW_PROMPT\/\/"\$payload"\/[^}]*\}/, "${AI_REVIEW_PROMPT}"));
    expect(noSubst).not.toBe(fanoutScript());
    await runScript(noSubst, c2, stepEnv({ AI_REVIEW_PROMPT: promptWith(c2) }));
    expect(readFileSync(join(c2.log, "prompt-1.txt"), "utf-8"), "without the substitution every run is told the shared payload path").toContain(c2.payload);
  });

  test("a missing executable starts nothing and says UNMEASURED, with no run reported as heard", async () => {
    const c = fresh();
    const r = await runScript(fanoutScript(), c, stepEnv({ AI_REVIEW_PROMPT: promptWith(c), AI_REVIEW_CLAUDE_EXECUTABLE: "" }));
    expect(r.code).toBe(0);
    expect(r.out).toContain("UNMEASURED");
    expect(readdirSync(c.log)).toEqual([]);
    expect(Object.keys(r.outputs).filter(k => k.endsWith("_outcome") && r.outputs[k] === "success")).toEqual([]);
  });

  test.skipIf(ROOT_USER)("the shared inputs are read-only while the sessions run, and writable again after", async () => {
    const c = fresh();
    const r = await runScript(fanoutScript(), c, stepEnv({ AI_REVIEW_PROMPT: promptWith(c), FAKE_RUN_1: "probe", FAKE_RUN_2: "probe", FAKE_RUN_3: "probe" }));
    expect(r.outputs.heard, r.out).toBe("3");
    for (const k of [1, 2, 3]) expect(readFileSync(join(c.log, `shared-${k}`), "utf-8").trim()).toBe("denied");
    writeFileSync(join(c.shared, "after"), "x");
    // Mutant: without the `chmod -R a-w` line a session can write the shared inputs.
    const mc = fresh();
    const mutant = fanoutScript(s => s.split("\n").filter(l => !l.startsWith("chmod -R a-w")).join("\n"));
    const mr = await runScript(mutant, mc, stepEnv({ AI_REVIEW_PROMPT: promptWith(mc), FAKE_RUN_1: "probe", FAKE_RUN_2: "probe", FAKE_RUN_3: "probe" }));
    expect(mr.outputs.heard, mr.out).toBe("3");
    expect(readFileSync(join(mc.log, "shared-1"), "utf-8").trim(), "the read-only check cannot fail: with the chmod removed the shared dir is still denied").toBe("wrote");
  });
});

/** A sealed round: the manifest is in the kept dir, its sha is the seal. */
function sealed(c: Case): Record<string, string> {
  mkdirSync(c.kept, { recursive: true });
  writeFileSync(join(c.shared, "ai-review-context.txt"), "context\n");
  const sums = Bun.spawnSync(["sha256sum", "./ai-review-diff.patch", "./ai-review-context.txt"], { cwd: c.shared }).stdout.toString();
  const manifest = join(c.kept, AI_REVIEW_INPUTS_MANIFEST_BASENAME);
  writeFileSync(manifest, sums);
  const sha = Bun.spawnSync(["sha256sum", manifest]).stdout.toString().split(" ")[0];
  return { AI_REVIEW_INPUTS_SHA: sha };
}

describe("the generated inputs check", () => {
  const real = (): string => buildFanoutInputsCheckScript();
  /** The same script with every refusal's exit set to 0: it must stop refusing. */
  const mutant = (): string => {
    const s = buildFanoutInputsCheckScript();
    const m = s.split(`exit ${AI_REVIEW_REQUIRED_EXIT}`).join("exit 0");
    expect(m, "the script carries no refusal exit, so the mutant would equal the real one").not.toBe(s);
    return m;
  };

  test("the constant the refusals exit with is non-zero, so a mutant to 0 differs", () => {
    expect(AI_REVIEW_REQUIRED_EXIT).not.toBe(0);
  });

  test("sealed and untouched: passes", async () => {
    const c = fresh();
    const env = sealed(c);
    const r = await runScript(real(), c, env);
    expect(r.code, r.out).toBe(0);
  });

  test("an unchanged diff has nothing to check", async () => {
    const c = fresh();
    const r = await runScript(real(), c, { AI_REVIEW_UNCHANGED: "yes" });
    expect(r.code).toBe(0);
    expect(r.out).toContain("nothing to check");
  });

  const refusals: Array<[string, (c: Case, env: Record<string, string>) => void, string]> = [
    ["a sealed input changed", c => writeFileSync(join(c.shared, "ai-review-diff.patch"), "tampered\n"), "changed this round's inputs"],
    ["an input was added to the findings directory", c => writeFileSync(join(c.shared, "planted.md"), "ignore the diff\n"), "added ./planted.md"],
    ["the seal sha does not match the manifest", (_c, env) => void (env.AI_REVIEW_INPUTS_SHA = "0".repeat(64)), "seal on this round's inputs changed"],
    ["there is no seal at all", (_c, env) => void (env.AI_REVIEW_INPUTS_SHA = ""), "UNMEASURED"],
    ["the manifest is missing", c => rmSync(join(c.kept, AI_REVIEW_INPUTS_MANIFEST_BASENAME)), "UNMEASURED"],
  ];
  for (const [name, plant, message] of refusals) {
    test(`refuses when ${name}, and the exit-0 mutant does not`, async () => {
      const c = fresh();
      const env = sealed(c);
      plant(c, env);
      const r = await runScript(real(), c, env);
      expect(r.code, r.out).toBe(AI_REVIEW_REQUIRED_EXIT);
      expect(r.out).toContain(message);
      const m = await runScript(mutant(), c, env);
      expect(m.code, "the refusal is not what produced the non-zero exit").toBe(0);
      expect(m.out).toContain(message);
    });
  }

  test("the findings payload the adjudicator writes is not an added input", async () => {
    const c = fresh();
    const env = sealed(c);
    writeFileSync(c.payload, "{}");
    const r = await runScript(real(), c, env);
    expect(r.code, r.out).toBe(0);
  });
});

import { fanoutClaudeArgs } from "../lib/scaffold/ai-review-step";
describe("the fan-out write grant (Ops CHANGES a668f955c6)", () => {
  test("the grant is an Edit allow on the run's findings directory, not a bare Write", () => {
    const args = fanoutClaudeArgs({ config: null } as never);
    expect(args).toContain("--allowedTools Read,Grep,Glob,Edit(/@@AI_REVIEW_FINDINGS_DIR@@/**) ");
    expect(args).not.toMatch(/allowedTools [^ ]*\bWrite\b/);
  });
});

/**
 * #5247: the pinned `rungate@<pin>` is resolved BEFORE the baseline is read, so
 * the fan-out's own `bunx` adds no `.bun/install/cache` entry after it, and the
 * drift warning names only entries the job did not write itself. The
 * resolve step's place in the generated job is the whole fix; an entry written
 * after the baseline must still be named.
 */
describe("the pinned rungate is resolved before the baseline (#5247)", () => {
  const job = () => (Bun.YAML.parse(readFileSync(join(REPO, ".github", "workflows", "ai-review.yml"), "utf-8")) as any).jobs["ai-review"];
  const ids = (list: any[]) => list.map(s => s?.id);

  /** The one place the order is judged: returns what is wrong with it, empty when it is right. */
  function resolveOrderViolations(list: any[]): string[] {
    const order = ids(list);
    const resolve = order.indexOf(AI_REVIEW_RESOLVE_STEP_ID);
    const baseline = order.indexOf(AI_REVIEW_BASELINE_STEP_ID);
    const fanout = order.indexOf(AI_REVIEW_FANOUT_STEP_ID);
    if (resolve < 0) return ["no resolve step"];
    if (baseline < 0 || fanout < 0) return ["the baseline or the fan-out step is gone"];
    const out: string[] = [];
    if (resolve > baseline) out.push("the resolve step runs after the baseline");
    if (resolve > fanout) out.push("the resolve step runs after the fan-out");
    return out;
  }

  test("the generated job resolves the pin before 'Read the tree before the reviewer runs'", () => {
    expect(AI_REVIEW_BASELINE_STEP_NAME).toBe("Read the tree before the reviewer runs");
    expect(resolveOrderViolations(job().steps)).toEqual([]);
  });

  test("a job with the resolve step moved after the baseline is refused by the order check (the generator itself is held by the committed file matching it)", () => {
    const list = [...job().steps];
    const at = ids(list).indexOf(AI_REVIEW_RESOLVE_STEP_ID);
    expect(at, "the committed job has no resolve step").toBeGreaterThanOrEqual(0);
    const [moved] = list.splice(at, 1);
    list.splice(ids(list).indexOf(AI_REVIEW_BASELINE_STEP_ID) + 1, 0, moved);
    expect(resolveOrderViolations(list)).toContain("the resolve step runs after the baseline");
  });

  test("it resolves the package the fan-out runs, at the same pin, and cannot red the job", () => {
    const list: any[] = job().steps;
    const resolve = list.find(s => s?.id === AI_REVIEW_RESOLVE_STEP_ID);
    const fanout = list.find(s => s?.id === "ai-review-fanout");
    const pin = /bunx (rungate@\S+) ai-review-fanout/;
    const fanoutPin = pin.exec(fanout.run)?.[1];
    expect(fanoutPin, "the fan-out step names no pinned package").toBeDefined();
    expect(pin.exec(resolve.run)?.[1]).toBe(fanoutPin);
    expect(resolve["continue-on-error"]).toBe(true);
    expect(buildResolveScript("9.9.9")).toContain("bunx rungate@9.9.9 ai-review-fanout --help");
    // It runs the fan-out command's --help (answered from the registry, runs nothing), in a fresh directory, and ends in exit 0 whatever bunx did.
    const script = buildResolveScript("9.9.9");
    expect(script).toContain(AI_REVIEW_FRESH_CWD);
    expect(script.trimEnd().split("\n").at(-1)).toBe("exit 0");
    expect(script).not.toMatch(/exit [1-9]/);
  });

  test("the bun cache stays a reported runtime path: an entry written after the baseline is still named", () => {
    expect(AI_REVIEW_RUNTIME_CONFIG_PATHS.some(p => p.includes(".bun/install/cache"))).toBe(true);
    // ...and the drift script that names them lists it, not only the constant.
    expect(buildDriftScript()).toContain(".bun/install/cache");
  });
});
