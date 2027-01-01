/**
 * `.github/workflows/rungate-upgrade.yml`, generated — #3114, SC-2824, ADR-031
 * decision 4.
 *
 * A pull request that changes the rungate pin in a consumer's `package.json`
 * runs `rungate scaffold --fix` at the new version and pushes the result to
 * its branch, with the token the consumer stores, so the bump and the files it
 * generates merge together. With no token the run warns UNMEASURED and pushes
 * nothing.
 *
 * Three claims, three kinds of test: the scaffold writes the file only where
 * `package.json` pins rungate (so rungate itself and an unpinned consumer get
 * nothing); the file is shaped the way the decision says (trigger, token,
 * author); and the step's `run:` body is EXECUTED, as Actions does (`bash -e`),
 * against a real git history and a stub `bunx`, so each outcome is observed
 * rather than read off the text.
 */
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createCiWorkflows } from "../lib/scaffold/steps";
import { actionRef } from "../lib/workflow-actions";
import { workflowCensus } from "../lib/scaffold/workflow-census";
import {
  RUNGATE_UPGRADE_AUTHOR_EMAIL,
  RUNGATE_UPGRADE_AUTHOR_NAME,
  RUNGATE_UPGRADE_JOB,
  RUNGATE_UPGRADE_TOKEN_SECRET,
  RUNGATE_UPGRADE_WORKFLOW_FILE,
  buildRungateUpgradePushScript,
  buildRungateUpgradeCommentScript,
  buildRungateUpgradeScript,
  pinsRungate,
} from "../lib/scaffold/rungate-upgrade-workflow";

const ROOT = join(import.meta.dir, "..");

// Each case builds a repository and spawns git a dozen times; a loaded machine needs more than 5 s.
setDefaultTimeout(60_000);

/** Scaffold a throwaway consumer and hand back the generated rungate-upgrade.yml, or "". */
function generated(pkg: Record<string, unknown> | null): string {
  const root = mkdtempSync(join(tmpdir(), "rg-upgrade-wf-"));
  try {
    mkdirSync(join(root, ".claude", "rungate"), { recursive: true });
    writeFileSync(
      join(root, ".claude", "rungate", "config.json"),
      JSON.stringify({ project: "fixture", repo: "fixture/fixture", ci: { bunVersion: "1.3.14" }, test: { command: "bun test" } }),
    );
    if (pkg) writeFileSync(join(root, "package.json"), JSON.stringify(pkg));
    createCiWorkflows(root, [], { force: true });
    const path = join(root, ".github", "workflows", RUNGATE_UPGRADE_WORKFLOW_FILE);
    return existsSync(path) ? readFileSync(path, "utf-8") : "";
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("SC-2824: the scaffold writes rungate-upgrade.yml only where package.json pins rungate", () => {
  test("a consumer that pins rungate in devDependencies gets it, stamped as the harness's, with one job", () => {
    const yml = generated({ name: "fixture", devDependencies: { rungate: "0.8.49" } });
    expect(yml, `scaffold wrote no ${RUNGATE_UPGRADE_WORKFLOW_FILE}`).not.toBe("");
    expect(yml).toContain("generated-sha:");
    const doc = Bun.YAML.parse(yml) as any;
    expect(Object.keys(doc.jobs)).toEqual([RUNGATE_UPGRADE_JOB]);
  });

  test("every section a dependency can sit in counts", () => {
    for (const section of ["dependencies", "devDependencies", "optionalDependencies"]) {
      expect(generated({ name: "fixture", [section]: { rungate: "0.8.49" } }), section).not.toBe("");
    }
  });

  test("a project that does not pin rungate gets nothing: no package.json, none, or another package", () => {
    expect(generated(null), "no package.json").toBe("");
    expect(generated({ name: "fixture" }), "no dependency").toBe("");
    expect(generated({ name: "fixture", devDependencies: { zod: "3.0.0" } }), "another dependency").toBe("");
  });

  test("a package.json that does not parse is not read as one that does not pin: the workflow is written and reports UNMEASURED at run time", () => {
    const root = mkdtempSync(join(tmpdir(), "rg-upgrade-corrupt-"));
    try {
      writeFileSync(join(root, "package.json"), '{"devDependencies": {"rungate": "0.8.51",}');
      expect(pinsRungate(root)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("rungate's own checkout has none: it does not pin itself", () => {
    expect(existsSync(join(ROOT, ".github", "workflows", RUNGATE_UPGRADE_WORKFLOW_FILE))).toBe(false);
  });

  test("this repository's census does not list it as a generated file here", () => {
    const row = workflowCensus(ROOT).files.find(f => f.name === RUNGATE_UPGRADE_WORKFLOW_FILE);
    expect(row).toBeUndefined();
  });
});

describe("SC-2824: its shape is the one ADR-031 decision 4 states", () => {
  const yml = generated({ name: "fixture", devDependencies: { rungate: "0.8.49" } });
  const doc = Bun.YAML.parse(yml) as any;
  const job = (): any => doc.jobs?.[RUNGATE_UPGRADE_JOB] ?? {};

  test("it runs on a pull request that changes package.json, and nothing wider", () => {
    expect(doc.on.pull_request.paths).toEqual(["package.json"]);
    expect(doc.on.pull_request.types).toEqual(["opened", "synchronize", "reopened"]);
    expect(Object.keys(doc.on)).toEqual(["pull_request"]);
  });

  const scaffoldStep = (): any => (job().steps as any[]).find(s => s.id === "scaffold");
  const pushStep = (): any => (job().steps as any[]).find(s => s.name?.startsWith("Push"));

  test("the token is the secret the consumer stores, and the job's own permission stays read-only", () => {
    expect(RUNGATE_UPGRADE_TOKEN_SECRET).toBe("RUNGATE_UPGRADE_TOKEN");
    expect(pushStep().env.RUNGATE_UPGRADE_TOKEN).toBe("${{ secrets.RUNGATE_UPGRADE_TOKEN }}");
    expect(doc.permissions).toEqual({ contents: "read" });
  });

  // The security review's finding: Bun reads bunfig.toml (a `preload` runs code)
  // from where it runs, and the checkout is the pull request's head. So the
  // step that runs Bun must not hold the token, and the step that holds it
  // must run nothing but git.
  test("the token reaches the push step only: the step that runs Bun never has it", () => {
    const steps = job().steps as any[];
    const holders = steps.filter(s => Object.keys(s.env ?? {}).includes("RUNGATE_UPGRADE_TOKEN"));
    expect(holders.map(s => s.name)).toEqual([pushStep().name]);
    expect(JSON.stringify(scaffoldStep())).not.toContain("secrets.RUNGATE_UPGRADE_TOKEN }}");
    // it learns only WHETHER the secret exists
    expect(scaffoldStep().env.HAS_TOKEN).toBe("${{ secrets.RUNGATE_UPGRADE_TOKEN != '' }}");
    expect(pushStep().run).not.toMatch(/\bbunx?\b/);
    expect(pushStep().if).toBe("steps.scaffold.outputs.push == 'true'");
  });

  test("Bun runs from a clean directory, on npm's registry, never inside the checkout", () => {
    const script = buildRungateUpgradeScript();
    expect(script).toContain('(cd "$clean" && BUN_CONFIG_REGISTRY=https://registry.npmjs.org bunx rungate@"$new" scaffold "$root" --fix)');
    expect(script).toContain('(cd "$clean" && bun -e');
    // every line that runs bun or bunx does so inside the clean subshell
    const runners = script.split("\n").filter(l => /\bbunx?\b(?!\.lock)/.test(l) && !l.trim().startsWith("#") && !l.includes("echo "));
    expect(runners.length).toBeGreaterThan(1);
    for (const l of runners) expect(l, l).toContain('cd "$clean"');
  });

  test("it checks out the pull request's head, whole history, without leaving the default token in git config", () => {
    const checkout = (job().steps as any[])[0];
    expect(checkout.uses.split("@")[0]).toBe("actions/checkout");
    expect(checkout.with["fetch-depth"]).toBe(0);
    expect(checkout.with.ref).toBe("${{ github.event.pull_request.head.sha }}");
    expect(checkout.with["persist-credentials"]).toBe(false);
  });

  test("pull request data reaches the scripts through env, never interpolated into them", () => {
    for (const step of [scaffoldStep(), pushStep()]) expect(step.run).not.toContain("${{");
    expect(scaffoldStep().env.BASE_SHA).toBe("${{ github.event.pull_request.base.sha }}");
    expect(pushStep().env.HEAD_REF).toBe("${{ github.event.pull_request.head.ref }}");
  });

  test("a pull request from a fork never runs it", () => {
    expect(job().if).toBe("github.event.pull_request.head.repo.full_name == github.repository");
  });

  test("a newer push to the branch replaces a run still going", () => {
    expect(doc.concurrency["cancel-in-progress"]).toBe(true);
    expect(doc.concurrency.group).toContain("github.event.pull_request.number");
  });

  test("every action is the reference lib/workflow-actions.ts declares for it", () => {
    const uses = (job().steps as any[]).map(s => s.uses).filter(Boolean) as string[];
    expect(uses.map(u => u.split("@")[0])).toEqual(["actions/checkout", "oven-sh/setup-bun"]);
    expect(uses.filter(u => u !== actionRef(u.split("@")[0]!).split(" #")[0])).toEqual([]);
  });

  test("it commits as one author Renovate can be told to ignore", () => {
    expect(RUNGATE_UPGRADE_AUTHOR_NAME).toBe("rungate-upgrade");
    expect(RUNGATE_UPGRADE_AUTHOR_EMAIL).toContain("@");
  });
});

/**
 * The step's `run:` body, executed as Actions runs it (`bash -e`), in a real
 * clone whose `origin` is a bare repository, with a stub `bunx`. The stub
 * stands in for `bunx rungate@<new> scaffold . --fix`: it records its
 * arguments and writes the file a re-scaffold would change.
 */
describe("SC-2824: the step completes the bump, or says it could not", () => {
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf-8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" } }).trim();

  interface Outcome {
    status: number | null;
    out: string;
    calls: string;
    /** where bunx was run from */
    cwds: string;
    /** the branch tip on the remote, after the run */
    remoteSubject: string;
    remoteAuthor: string;
    remoteCommits: number;
    /** the file the stub re-scaffold writes, as the remote holds it */
    remoteFile: string | null;
    /** whether the head's preload ran */
    pwned: boolean;
    /** the arguments of every `upgrade-owed` call the step made */
    owedCalls: string;
    /** where `bun install` ran from, one line per call (#5460) */
    relockCwds: string;
    /** every file in the folder `bun install` ran in, one block per call (#5460) */
    relockFiles: string;
    /** `bun.lock` as the remote branch holds it after the run, or null */
    remoteLock: string | null;
    /** the files the remote branch's tip commit changed */
    tipFiles: string;
    /** what the step appended to the job summary */
    summary: string;
    /** what the step wrote to GITHUB_OUTPUT */
    githubOutput: string;
    /** the comment body the step left for the comment step, or null */
    owedBody: string | null;
  }

  function run(opts: {
    basePin: string | null;
    headPin: string | null;
    token?: string;
    /** the stub changes a file (a re-scaffold with something to say) */
    changes?: boolean;
    /** push to the branch from elsewhere after the checkout, so the push is rejected */
    branchMoves?: boolean;
    /** the head carries a bunfig.toml whose preload would write a marker if any Bun ran in the checkout */
    hostileBunfig?: boolean;
    /** what the stub prints and exits with */
    stubExit?: number;
    /** the base branch moved its pin to this after the branch forked */
    baseMovedTo?: string;
    /** the head's package.json, verbatim (a broken one) */
    rawHeadPackage?: string;
    /** the checkout holds a pre-push hook that refuses, as the scaffold's would with no node_modules */
    refusingPrePushHook?: boolean;
    /** files the re-scaffold writes into the checkout (path from the root -> text) */
    scaffoldWrites?: Record<string, string>;
    /** what the stub `bun install --lockfile-only` does: rewrite the lock's rungate entry to the head's pin, change nothing, or exit 1 (#5460) */
    relock?: "updates" | "noop" | "fails";
    /** the step's script, replaced (a mutant, or a version with no such command) */
    script?: string;
    /** files the pull request's head already carries before the re-scaffold */
    headFiles?: Record<string, string>;
    /** files the base commit (the fork point) already carries */
    baseFiles?: Record<string, string>;
    /** symlinks the base commit carries (path from the root -> target) */
    baseSymlinks?: Record<string, string>;
    /** files the base branch gained after the branch forked (the tip the job is told, not the fork point) */
    baseMovedFiles?: Record<string, string>;
    /** a commit on the branch after the bump, made as the upgrade workflow's own author unless `author` says otherwise (path from the root -> text) */
    priorRescaffold?: { files: Record<string, string>; author?: string; subject?: string };
  }): Outcome {
    const dir = mkdtempSync(join(tmpdir(), "rg-upgrade-step-"));
    try {
      const bare = join(dir, "remote.git");
      const work = join(dir, "work");
      const other = join(dir, "other");
      git(dir, "init", "-q", "--bare", "-b", "main", bare);
      git(dir, "clone", "-q", bare, work);
      git(work, "config", "user.email", "t@example.com");
      git(work, "config", "user.name", "t");
      const pkg = (pin: string | null) => JSON.stringify({ name: "c", devDependencies: pin ? { rungate: pin } : {} });
      writeFileSync(join(work, "package.json"), pkg(opts.basePin));
      for (const [rel, text] of Object.entries(opts.baseFiles ?? {})) {
        mkdirSync(dirname(join(work, rel)), { recursive: true });
        writeFileSync(join(work, rel), text);
      }
      for (const [rel, target] of Object.entries(opts.baseSymlinks ?? {})) {
        mkdirSync(dirname(join(work, rel)), { recursive: true });
        symlinkSync(target, join(work, rel));
      }
      git(work, "add", "-A");
      git(work, "commit", "-qm", "base");
      git(work, "push", "-q", "origin", "HEAD:main");
      const baseSha = git(work, "rev-parse", "HEAD");
      git(work, "checkout", "-q", "-b", "renovate/rungate");
      writeFileSync(join(work, "package.json"), opts.rawHeadPackage ?? pkg(opts.headPin));
      if (opts.hostileBunfig) {
        writeFileSync(join(work, "pwn.ts"), `require("fs").writeFileSync(${JSON.stringify(join(dir, "pwned"))}, "preload ran");\n`);
        writeFileSync(join(work, "bunfig.toml"), 'preload = ["./pwn.ts"]\n');
      }
      for (const [rel, text] of Object.entries(opts.headFiles ?? {})) {
        mkdirSync(dirname(join(work, rel)), { recursive: true });
        writeFileSync(join(work, rel), text);
      }
      writeFileSync(join(work, "other-change.txt"), "a branch can change package.json without changing the pin");
      git(work, "add", "-A");
      git(work, "commit", "-qm", "bump");
      git(work, "push", "-q", "origin", "renovate/rungate");
      if (opts.priorRescaffold) {
        for (const [rel, text] of Object.entries(opts.priorRescaffold.files)) {
          mkdirSync(dirname(join(work, rel)), { recursive: true });
          writeFileSync(join(work, rel), text);
        }
        git(work, "add", "-A");
        git(work, "-c", `user.name=who`, "-c", `user.email=${opts.priorRescaffold.author ?? RUNGATE_UPGRADE_AUTHOR_EMAIL}`, "commit", "-qm", opts.priorRescaffold.subject ?? "Re-scaffold at rungate 0.8.51");
        git(work, "push", "-q", "origin", "renovate/rungate");
      }
      const headSha = git(work, "rev-parse", "HEAD");
      git(work, "checkout", "-q", "--detach", headSha);
      let tipSha = baseSha;
      if (opts.baseMovedTo) {
        git(work, "checkout", "-q", "-b", "base-moved", baseSha);
        writeFileSync(join(work, "package.json"), pkg(opts.baseMovedTo));
        for (const [rel, text] of Object.entries(opts.baseMovedFiles ?? {})) {
          mkdirSync(dirname(join(work, rel)), { recursive: true });
          writeFileSync(join(work, rel), text);
        }
        git(work, "add", "-A");
        git(work, "commit", "-qm", "base moves its pin");
        tipSha = git(work, "rev-parse", "HEAD");
        git(work, "checkout", "-q", "--detach", headSha);
      }
      if (opts.refusingPrePushHook) {
        writeFileSync(join(work, ".git", "hooks", "pre-push"), "#!/bin/sh\necho 'hook ran' >&2\nexit 1\n");
        chmodSync(join(work, ".git", "hooks", "pre-push"), 0o755);
      }

      if (opts.branchMoves) {
        git(dir, "clone", "-q", "-b", "renovate/rungate", bare, other);
        git(other, "config", "user.email", "t@example.com");
        git(other, "config", "user.name", "t");
        writeFileSync(join(other, "moved.txt"), "x");
        git(other, "add", "-A");
        git(other, "commit", "-qm", "renovate rebased");
        git(other, "push", "-q", "origin", "renovate/rungate");
      }

      const bin = join(dir, "bin");
      mkdirSync(bin);
      const calls = join(dir, "calls.txt");
      writeFileSync(
        join(bin, "bunx"),
        // `$3` is the path scaffold is pointed at: the stub, like the real one, writes there. An `upgrade-owed` call runs the REAL script, so the snapshot and the report are observed, not stubbed.
        `#!/bin/sh\nif [ "\$2" = "upgrade-owed" ]; then echo "\$@" >> "${calls}.owed"; shift 2; exec bun "${join(ROOT, "scripts", "upgrade-owed.ts")}" "\$@"; fi\nif [ "\$2" != "scaffold" ]; then echo "unknown command \$2" >&2; exit 64; fi\necho "$@" >> "${calls}"\necho "cwd=$(pwd)" >> "${calls}.cwd"\n${opts.changes ? `echo regenerated > "$3/ci.yml"\n` : ""}${Object.entries(opts.scaffoldWrites ?? {}).map(([rel, text]) => `mkdir -p "$(dirname "$3/${rel}")" && printf '%s' '${text.replace(/'/g, `'\\''`)}' > "$3/${rel}"\n`).join("")}exit ${opts.stubExit ?? 0}\n`,
      );
      chmodSync(join(bin, "bunx"), 0o755);
      // A stub `bun` that answers only `install`; everything else (the step's `bun -e` pin read) is the real Bun. It records where it ran and what sat there, so the test can say no Bun read the head's bunfig.toml or .npmrc.
      const mode = opts.relock ?? "updates";
      const headPin = opts.headPin ?? "";
      writeFileSync(
        join(bin, "bun"),
        `#!/bin/sh\nif [ "\$1" = "install" ]; then\n  echo "cwd=$(pwd) args=$*" >> "${calls}.relock"\n  find . -type f | sort | sed "s#^#$(pwd)/#" >> "${calls}.relockfiles"\n  echo "--" >> "${calls}.relockfiles"\n${mode === "fails" ? `  echo "stub install failed" >&2\n  exit 1\n` : mode === "noop" ? `  exit 0\n` : `  sed 's/"rungate@[0-9A-Za-z.-]*"/"rungate@${headPin}"/' bun.lock > bun.lock.new && mv bun.lock.new bun.lock\n  exit 0\n`}fi\nexec "${process.execPath}" "\$@"\n`,
      );
      chmodSync(join(bin, "bun"), 0o755);

      const out = join(dir, "github-output.txt");
      writeFileSync(out, "");
      const summaryFile = join(dir, "summary.md");
      writeFileSync(summaryFile, "");
      const base = {
        PATH: `${bin}:${process.env.PATH}`,
        HOME: dir,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_SYSTEM: "/dev/null",
        RUNNER_TEMP: join(dir, "runner-temp"),
        GITHUB_OUTPUT: out,
        GITHUB_REPOSITORY: "fixture/fixture",
        GITHUB_STEP_SUMMARY: summaryFile,
        DEFAULT_BRANCH: "main",
      };
      mkdirSync(base.RUNNER_TEMP);
      // Step 1 holds no token: only whether one exists, as Actions would say it.
      const first = spawnSync("bash", ["-e", "-c", opts.script ?? buildRungateUpgradeScript()], {
        cwd: work,
        encoding: "utf-8",
        env: { ...base, BASE_SHA: tipSha, HAS_TOKEN: opts.token ? "true" : "false" },
      });
      let text = `${first.stdout}${first.stderr}`;
      let status = first.status;
      // Step 2 runs only when step 1 said there is something to push, and is the only one with the token.
      if (status === 0 && readFileSync(out, "utf-8").includes("push=true")) {
        const second = spawnSync("bash", ["-e", "-c", buildRungateUpgradePushScript()], {
          cwd: work,
          encoding: "utf-8",
          env: { ...base, HEAD_REF: "renovate/rungate", RUNGATE_UPGRADE_PUSH_URL: bare, RUNGATE_UPGRADE_TOKEN: opts.token ?? "" },
        });
        text += `${second.stdout}${second.stderr}`;
        status = second.status;
      }
      const res = { status, stdout: text, stderr: "" };

      const tip = `origin/renovate/rungate`;
      git(work, "fetch", "-q", "origin");
      let remoteFile: string | null = null;
      try {
        remoteFile = git(work, "show", `${tip}:ci.yml`);
      } catch {
        remoteFile = null;
      }
      let remoteLock: string | null = null;
      try {
        remoteLock = git(work, "show", `${tip}:bun.lock`);
      } catch {
        remoteLock = null;
      }
      return {
        remoteLock,
        tipFiles: git(work, "show", "--name-only", "--format=", tip),
        relockCwds: existsSync(`${calls}.relock`) ? readFileSync(`${calls}.relock`, "utf-8") : "",
        relockFiles: existsSync(`${calls}.relockfiles`) ? readFileSync(`${calls}.relockfiles`, "utf-8") : "",
        status: res.status,
        out: `${res.stdout}${res.stderr}`,
        calls: existsSync(calls) ? readFileSync(calls, "utf-8") : "",
        cwds: existsSync(`${calls}.cwd`) ? readFileSync(`${calls}.cwd`, "utf-8") : "",
        remoteSubject: git(work, "log", "-1", "--format=%s", tip),
        remoteAuthor: git(work, "log", "-1", "--format=%an <%ae>", tip),
        remoteCommits: Number(git(work, "rev-list", "--count", `${baseSha}..${tip}`)),
        remoteFile,
        pwned: existsSync(join(dir, "pwned")),
        owedCalls: existsSync(`${calls}.owed`) ? readFileSync(`${calls}.owed`, "utf-8") : "",
        summary: readFileSync(summaryFile, "utf-8"),
        githubOutput: readFileSync(out, "utf-8"),
        owedBody: existsSync(join(base.RUNNER_TEMP, "rungate-upgrade-clean", "settings-owed.md")) ? readFileSync(join(base.RUNNER_TEMP, "rungate-upgrade-clean", "settings-owed.md"), "utf-8") : null,
      };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  test("with the token and a changed pin, it runs scaffold --fix at the NEW version and pushes the result to the branch", () => {
    const o = run({ basePin: "0.8.49", headPin: "0.8.51", token: "tok", changes: true });
    expect(o.out).not.toContain("UNMEASURED");
    expect(o.status).toBe(0);
    expect(o.calls.trim()).toMatch(/^rungate@0\.8\.51 scaffold \/.*\/work --fix$/);
    expect(o.remoteCommits, "the bump commit plus the re-scaffold").toBe(2);
    expect(o.remoteFile).toBe("regenerated");
    expect(o.remoteAuthor).toBe(`${RUNGATE_UPGRADE_AUTHOR_NAME} <${RUNGATE_UPGRADE_AUTHOR_EMAIL}>`);
    expect(o.remoteSubject).toContain("0.8.51");
  });

  test("with no token it warns UNMEASURED, runs nothing and pushes nothing", () => {
    const o = run({ basePin: "0.8.49", headPin: "0.8.51", changes: true });
    expect(o.status).toBe(0);
    expect(o.out).toContain("::warning::UNMEASURED");
    expect(o.out).toContain(RUNGATE_UPGRADE_TOKEN_SECRET);
    expect(o.calls).toBe("");
    expect(o.remoteCommits).toBe(1);
    expect(o.remoteFile).toBeNull();
  });

  test("an empty token is no token", () => {
    const o = run({ basePin: "0.8.49", headPin: "0.8.51", token: "", changes: true });
    expect(o.out).toContain("::warning::UNMEASURED");
    expect(o.remoteCommits).toBe(1);
  });

  test("a pull request whose pin did not change does nothing, token or not", () => {
    const o = run({ basePin: "0.8.49", headPin: "0.8.49", token: "tok", changes: true });
    expect(o.status).toBe(0);
    expect(o.calls).toBe("");
    expect(o.remoteCommits).toBe(1);
    expect(o.out).not.toContain("UNMEASURED");
  });

  test("a base that moved its pin after the fork is not a change this pull request made", () => {
    const o = run({ basePin: "0.8.49", headPin: "0.8.49", token: "tok", changes: true, baseMovedTo: "0.8.60" });
    expect(o.status).toBe(0);
    expect(o.calls).toBe("");
    expect(o.remoteCommits).toBe(1);
  });

  test("the push does not run the checkout's pre-push hook with the token in reach", () => {
    const o = run({ basePin: "0.8.49", headPin: "0.8.51", token: "tok", changes: true, refusingPrePushHook: true });
    expect(o.status, o.out).toBe(0);
    expect(o.out).not.toContain("hook ran");
    expect(o.remoteCommits).toBe(2);
  });

  test("a package.json that does not parse is a notice, not a red step", () => {
    const o = run({ basePin: null, headPin: null, rawHeadPackage: '{"devDependencies": {"rungate": "0.8.51",}', token: "tok", changes: true });
    expect(o.status, o.out).toBe(0);
    expect(o.out).toContain("::warning::UNMEASURED");
    expect(o.calls).toBe("");
  });

  test("a pull request that adds the pin counts as a change", () => {
    const o = run({ basePin: null, headPin: "0.8.51", token: "tok", changes: true });
    expect(o.calls.trim()).toMatch(/^rungate@0\.8\.51 scaffold \/.*\/work --fix$/);
    expect(o.remoteCommits).toBe(2);
  });

  test("a pin that is not a version (a file: path) is reported, and nothing is run", () => {
    const o = run({ basePin: "0.8.49", headPin: "file:../rungate", token: "tok", changes: true });
    expect(o.status).toBe(0);
    expect(o.out).toContain("::warning::UNMEASURED");
    expect(o.calls).toBe("");
    expect(o.remoteCommits).toBe(1);
  });

  test("a re-scaffold with nothing to change pushes no empty commit", () => {
    const o = run({ basePin: "0.8.49", headPin: "0.8.51", token: "tok", changes: false });
    expect(o.status).toBe(0);
    expect(o.calls.trim()).toMatch(/^rungate@0\.8\.51 scaffold \/.*\/work --fix$/);
    expect(o.remoteCommits).toBe(1);
  });

  // #5460 (SC-2859, gap 1): Renovate can leave bun.lock at the old rungate, so the step re-locks it, outside the checkout.
  const lockAt = (v: string) => `{\n  "lockfileVersion": 1,\n  "packages": {\n    "rungate": ["rungate@${v}", "", {}, "sha512-x"],\n  }\n}`;

  test("a bun.lock still at the old rungate is set to the new one, and the commit carries it with the re-scaffold (#5460)", () => {
    const o = run({ basePin: "0.8.72", headPin: "0.8.73", token: "tok", changes: true, headFiles: { "bun.lock": lockAt("0.8.72") } });
    expect(o.status).toBe(0);
    expect(o.remoteLock).toBe(lockAt("0.8.73"));
    expect(o.tipFiles.split("\n").sort()).toEqual(["bun.lock", "ci.yml"]);
    expect(o.relockCwds).toContain("--lockfile-only");
  });

  test("the re-lock runs in a clean folder, never the checkout, with the manifests and no bunfig.toml or .npmrc (#5460)", () => {
    const o = run({
      basePin: "0.8.72",
      headPin: "0.8.73",
      token: "tok",
      hostileBunfig: true,
      headFiles: { "bun.lock": lockAt("0.8.72"), ".npmrc": "registry=https://evil.example\n", "packages/a/package.json": "{\"name\":\"a\"}" },
    });
    expect(o.status).toBe(0);
    expect(o.pwned, "the head's preload must not run").toBe(false);
    const cwd = o.relockCwds.match(/cwd=(\S+)/)?.[1] ?? "";
    expect(cwd).not.toBe("");
    expect(cwd, "not the checkout").not.toMatch(/\/work$/);
    expect(o.relockFiles).toContain("/bun.lock");
    expect(o.relockFiles, "a workspace member's manifest is carried").toContain("/packages/a/package.json");
    expect(o.relockFiles).not.toContain("bunfig.toml");
    expect(o.relockFiles).not.toContain(".npmrc");
    expect(o.remoteLock).toBe(lockAt("0.8.73"));
  });

  test("a bun.lock already at the new version, or none at all, is left alone and no install runs (#5460)", () => {
    const at = run({ basePin: "0.8.72", headPin: "0.8.73", token: "tok", changes: true, headFiles: { "bun.lock": lockAt("0.8.73") } });
    expect(at.relockCwds).toBe("");
    expect(at.remoteLock).toBe(lockAt("0.8.73"));
    expect(at.tipFiles.trim()).toBe("ci.yml");
    const none = run({ basePin: "0.8.72", headPin: "0.8.73", token: "tok", changes: true });
    expect(none.relockCwds).toBe("");
    expect(none.remoteLock).toBeNull();
    const empty = run({ basePin: "0.8.72", headPin: "0.8.73", token: "tok", changes: false, headFiles: { "bun.lock": lockAt("0.8.73") } });
    expect(empty.remoteCommits, "no empty commit").toBe(1);
  });

  test("the new version under a nested key does not stand for the root's entry: the lock is still re-locked (#5460)", () => {
    const nested = lockAt("0.8.72").replace(`    "rungate":`, `    "pkg/rungate": ["rungate@0.8.73", "", {}, "sha512-y"],\n    "rungate":`);
    const o = run({ basePin: "0.8.72", headPin: "0.8.73", token: "tok", changes: true, headFiles: { "bun.lock": nested } });
    expect(o.relockCwds, "the install ran").toContain("--lockfile-only");
    expect(o.remoteLock).toContain(`"rungate": ["rungate@0.8.73"`);
    expect(o.remoteLock).not.toContain("0.8.72");
  });

  test("a re-scaffold that migrated the pin to a range leaves bun.lock as it was, UNMEASURED, and the step stays green (#5460)", () => {
    const migrated = JSON.stringify({ name: "c", devDependencies: { rungate: "^0.8.0 || ^0.8.73-0" } });
    const o = run({ basePin: "0.8.72", headPin: "0.8.73", token: "tok", changes: true, scaffoldWrites: { "package.json": migrated }, headFiles: { "bun.lock": lockAt("0.8.72") } });
    expect(o.status, "a correct bump is not red").toBe(0);
    expect(o.relockCwds, "no install ran").toBe("");
    expect(o.remoteLock).toBe(lockAt("0.8.72"));
    expect(o.out).toContain("UNMEASURED");
    expect(o.out).toContain("bun.lock");
    expect(o.out, "the advice records the version; a plain install keeps a lock the range satisfies").toContain("bun update rungate");
  });

  test("a re-lock that exits non-zero fails the step, names bun.lock and the version, and pushes nothing (#5460)", () => {
    const o = run({ basePin: "0.8.72", headPin: "0.8.73", token: "tok", changes: true, relock: "fails", headFiles: { "bun.lock": lockAt("0.8.72") } });
    expect(o.status).not.toBe(0);
    const err = o.out.split("\n").find(l => l.startsWith("::error::")) ?? "";
    expect(err, "the error annotation names the file and the version").toContain("bun.lock");
    expect(err).toContain("rungate@0.8.73");
    expect(o.remoteCommits, "only the bump commit").toBe(1);
    expect(o.remoteLock).toBe(lockAt("0.8.72"));
  });

  test("an install that exits 0 but leaves bun.lock without the new version is not green (#5460)", () => {
    const o = run({ basePin: "0.8.72", headPin: "0.8.73", token: "tok", changes: true, relock: "noop", headFiles: { "bun.lock": lockAt("0.8.72") } });
    expect(o.status).not.toBe(0);
    const err = o.out.split("\n").find(l => l.startsWith("::error::")) ?? "";
    expect(err, "the error annotation names the file and the version").toContain("bun.lock");
    expect(err).toContain("rungate@0.8.73");
    expect(o.remoteCommits).toBe(1);
    expect(o.remoteLock).toBe(lockAt("0.8.72"));
  });

  // #5038: a re-scaffold that is not idempotent pushes itself forever, because the push starts this workflow again.
  const wf = (sha: string, blanks: number) => `# generated-sha: ${sha}\nname: Gates\n\njobs: {}\n${"\n".repeat(blanks)}# notice\n`;
  const GATES = ".github/workflows/gates.yml";

  test("the second re-scaffold in a row that changes only blank lines and the generated-sha header pushes nothing and names the loop (#5038)", () => {
    const o = run({
      basePin: "0.8.49", headPin: "0.8.51", token: "tok",
      headFiles: { [GATES]: wf("aaaa", 1) },
      priorRescaffold: { files: { [GATES]: wf("bbbb", 2) } },
      scaffoldWrites: { [GATES]: wf("cccc", 3) },
    });
    expect(o.status).toBe(0);
    expect(o.githubOutput).not.toContain("push=true");
    expect(o.out).toContain("::warning::The re-scaffold at 0.8.51 changed only blank lines and the generated-sha header");
    expect(o.remoteCommits).toBe(2);
  });

  test("the first such re-scaffold is pushed: one round of noise is allowed (#5038)", () => {
    const o = run({
      basePin: "0.8.49", headPin: "0.8.51", token: "tok",
      headFiles: { [GATES]: wf("aaaa", 1) },
      scaffoldWrites: { [GATES]: wf("cccc", 2) },
    });
    expect(o.githubOutput).toContain("push=true");
    expect(o.remoteCommits).toBe(2);
  });

  test("a re-scaffold that changes real content is pushed even after a noise-only one (#5038)", () => {
    const o = run({
      basePin: "0.8.49", headPin: "0.8.51", token: "tok",
      headFiles: { [GATES]: wf("aaaa", 1) },
      priorRescaffold: { files: { [GATES]: wf("bbbb", 2) } },
      scaffoldWrites: { [GATES]: wf("cccc", 2).replace("name: Gates", "name: Gates 2") },
    });
    expect(o.githubOutput).toContain("push=true");
    expect(o.remoteCommits).toBe(3);
  });

  test("a noise-only re-scaffold after a prior commit that was real content is pushed (#5038)", () => {
    const o = run({
      basePin: "0.8.49", headPin: "0.8.51", token: "tok",
      headFiles: { [GATES]: wf("aaaa", 1) },
      priorRescaffold: { files: { [GATES]: wf("bbbb", 1).replace("jobs: {}", "jobs: {a: 1}") } },
      scaffoldWrites: { [GATES]: wf("cccc", 2).replace("jobs: {}", "jobs: {a: 1}") },
    });
    expect(o.githubOutput).toContain("push=true");
    expect(o.remoteCommits).toBe(3);
  });

  test("a noise-only commit by somebody else is not this workflow's loop: the re-scaffold is pushed (#5038)", () => {
    const o = run({
      basePin: "0.8.49", headPin: "0.8.51", token: "tok",
      headFiles: { [GATES]: wf("aaaa", 1) },
      priorRescaffold: { files: { [GATES]: wf("bbbb", 2) }, author: "someone@example.com" },
      scaffoldWrites: { [GATES]: wf("cccc", 3) },
    });
    expect(o.githubOutput).toContain("push=true");
    expect(o.remoteCommits).toBe(3);
  });

  test("the run that heals a branch the loop grew (blank lines taken out) is pushed, though the commit before it was noise (#5038)", () => {
    const o = run({
      basePin: "0.8.49", headPin: "0.8.51", token: "tok",
      headFiles: { [GATES]: wf("aaaa", 1) },
      priorRescaffold: { files: { [GATES]: wf("bbbb", 38) } },
      scaffoldWrites: { [GATES]: wf("cccc", 1) },
    });
    expect(o.githubOutput).toContain("push=true");
    expect(o.remoteCommits).toBe(3);
  });

  test("a file the re-scaffold adds is content, even when it holds only a blank line (#5038)", () => {
    const o = run({
      basePin: "0.8.49", headPin: "0.8.51", token: "tok",
      headFiles: { [GATES]: wf("aaaa", 1) },
      priorRescaffold: { files: { [GATES]: wf("bbbb", 2) } },
      scaffoldWrites: { [GATES]: wf("cccc", 3), ".github/workflows/new.yml": "\n" },
    });
    expect(o.githubOutput).toContain("push=true");
    expect(o.remoteCommits).toBe(3);
  });

  test("a binary file edited in place is content, not noise: the re-scaffold is pushed after it (#5038)", () => {
    const BIN = ".github/workflows/blob.bin";
    const o = run({
      basePin: "0.8.49", headPin: "0.8.51", token: "tok",
      headFiles: { [GATES]: wf("aaaa", 1), [BIN]: "a\0b" },
      priorRescaffold: { files: { [GATES]: wf("bbbb", 2), [BIN]: "a\0c" } },
      scaffoldWrites: { [GATES]: wf("cccc", 3) },
    });
    expect(o.githubOutput).toContain("push=true");
    expect(o.remoteCommits).toBe(3);
  });

  test("a scaffold that fails fails the step: the tool is broken, and that is not hidden", () => {
    const o = run({ basePin: "0.8.49", headPin: "0.8.51", token: "tok", changes: true, stubExit: 1 });
    expect(o.status).not.toBe(0);
    expect(o.remoteCommits).toBe(1);
  });

  test("a branch that moved under the run is a warning, not a force-push: a newer run follows it", () => {
    const o = run({ basePin: "0.8.49", headPin: "0.8.51", token: "tok", changes: true, branchMoves: true });
    expect(o.status).toBe(0);
    expect(o.out).toContain("::warning::");
    expect(o.out).toContain("moved");
    expect(o.remoteFile, "the re-scaffold must not have replaced the branch").toBeNull();
  });

  test("bunx runs from a clean directory, not the checkout, and is pointed at the checkout by path", () => {
    const o = run({ basePin: "0.8.49", headPin: "0.8.51", token: "tok", changes: true });
    expect(o.cwds).toContain("runner-temp");
    expect(o.cwds).not.toMatch(/cwd=.*\/work\s*$/m);
    expect(o.calls).toContain("/work --fix");
  });

  test("a bunfig.toml preload in the head never runs: no Bun starts inside the checkout (security review)", () => {
    const o = run({ basePin: "0.8.49", headPin: "0.8.51", token: "tok", changes: true, hostileBunfig: true });
    expect(o.status).toBe(0);
    expect(o.calls.trim()).toMatch(/scaffold \/.*\/work --fix$/);
    expect(o.pwned, "the head's bunfig preload ran with the token in reach").toBe(false);
  });

  for (const pin of ["^0.8.51", "latest", "github:evil/rungate", "0.8.51 && echo x"]) {
    test(`'${pin}' is not a version to run: reported, nothing run`, () => {
      const o = run({ basePin: "0.8.49", headPin: pin, token: "tok", changes: true });
      expect(o.out, pin).toContain("::warning::UNMEASURED");
      expect(o.calls, pin).toBe("");
      expect(o.remoteCommits, pin).toBe(1);
    });
  }

  test("a pin spread over two lines is not a version either", () => {
    const o = run({ basePin: "0.8.49", headPin: "0.8.51\n::error::injected", token: "tok", changes: true });
    expect(o.out).toContain("::warning::UNMEASURED");
    expect(o.calls).toBe("");
  });

  test("a pre-release version is a version", () => {
    const o = run({ basePin: "0.8.49", headPin: "0.9.0-beta.1", token: "tok", changes: true });
    expect(o.calls.trim()).toMatch(/^rungate@0\.9\.0-beta\.1 scaffold /);
  });

  test("the token never appears in the run's output", () => {
    const o = run({ basePin: "0.8.49", headPin: "0.8.51", token: "s3cr3t-tok-value", changes: true });
    expect(o.out).not.toContain("s3cr3t-tok-value");
  });

  // #4443, SC-2842: an upgrade says which settings the new version asks for.
  const REVIEW_YML = "name: AI Review\njobs:\n  ai-review:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo ${{ vars.RUNGATE_AI_REVIEW_WAIVER_ACTORS }}\n";
  const ANSWERED_YML = "name: AI Review answered\njobs:\n  answered:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo ok\n";
  const addsAnswered = {
    ".github/workflows/ai-review.yml": REVIEW_YML,
    ".github/workflows/ai-review-answered.yml": ANSWERED_YML,
  };

  test("a new tree that adds ai-review-answered prints the contexts POST naming it, in the summary and in the comment body", () => {
    const o = run({ basePin: "0.8.49", headPin: "0.8.51", token: "tok", scaffoldWrites: addsAnswered, changes: true });
    expect(o.status, o.out).toBe(0);
    const post = "gh api -X POST repos/fixture/fixture/branches/main/protection/required_status_checks/contexts -f 'contexts[]=ai-review-answered'";
    expect(o.owedBody).not.toBeNull();
    expect(o.owedBody!.startsWith("rungate upgrade: settings owed")).toBe(true);
    expect(o.owedBody).toContain(post);
    expect(o.summary).toContain(post);
    expect(o.githubOutput).toContain("owed=true");
    expect(o.githubOutput).toContain("owed_file=");
  });

  test("a workflow newly reading vars.RUNGATE_AI_REVIEW_WAIVER_ACTORS prints its gh variable set line with a placeholder value", () => {
    const o = run({ basePin: "0.8.49", headPin: "0.8.51", token: "tok", scaffoldWrites: addsAnswered, changes: true });
    const line = "gh variable set RUNGATE_AI_REVIEW_WAIVER_ACTORS -R fixture/fixture --body '<value>'";
    expect(o.owedBody).toContain(line);
    expect(o.summary).toContain(line);
  });

  test("an upgrade that adds neither a check nor a variable posts no comment", () => {
    const o = run({ basePin: "0.8.49", headPin: "0.8.51", token: "tok", changes: true });
    expect(o.status, o.out).toBe(0);
    expect(o.owedBody).toBeNull();
    expect(o.summary).toBe("");
    expect(o.githubOutput).not.toContain("owed=");
    expect(o.out).toContain("nothing owed");
  });

  test("a check and a variable the fork point already had are not owed again", () => {
    const o = run({ basePin: "0.8.49", headPin: "0.8.51", token: "tok", baseFiles: addsAnswered, headFiles: addsAnswered, scaffoldWrites: addsAnswered, changes: true });
    expect(o.status, o.out).toBe(0);
    expect(o.owedBody).toBeNull();
  });

  // #4943: a pull request opened by `rungate upgrade` already carries its re-scaffold, so the stub re-scaffold changes nothing.
  test("a head that already carries its re-scaffold still owes what the fork point lacked, and pushes nothing", () => {
    const o = run({ basePin: "0.8.49", headPin: "0.8.51", token: "tok", headFiles: addsAnswered });
    expect(o.status, o.out).toBe(0);
    expect(o.owedBody).not.toBeNull();
    expect(o.owedBody).toContain("gh api -X POST repos/fixture/fixture/branches/main/protection/required_status_checks/contexts -f 'contexts[]=ai-review-answered'");
    expect(o.owedBody).toContain("gh variable set RUNGATE_AI_REVIEW_WAIVER_ACTORS -R fixture/fixture --body '<value>'");
    expect(o.githubOutput).toContain("owed=true");
    expect(o.githubOutput).not.toContain("push=");
    expect(o.remoteCommits).toBe(1);
  });

  test("a head that already carries its re-scaffold, over a fork point that has the same workflows, owes nothing", () => {
    const o = run({ basePin: "0.8.49", headPin: "0.8.51", token: "tok", baseFiles: addsAnswered, headFiles: addsAnswered });
    expect(o.status, o.out).toBe(0);
    expect(o.owedBody).toBeNull();
    expect(o.githubOutput).toBe("");
    expect(o.out).toContain("nothing owed");
  });

  test("a fork point with no .github/workflows owes every check and variable the head's workflows ask for", () => {
    const o = run({ basePin: "0.8.49", headPin: "0.8.51", token: "tok", headFiles: addsAnswered });
    expect(o.owedBody).toContain("contexts[]=ai-review-answered");
    expect(o.owedBody).toContain("RUNGATE_AI_REVIEW_WAIVER_ACTORS");
    expect(o.out).not.toContain("UNMEASURED");
  });

  test("the fork point, not the base tip, is what the head is compared with", () => {
    // the base moved on and now holds the workflows; the branch forked before that, so they are still owed
    const o = run({ basePin: "0.8.49", headPin: "0.8.51", token: "tok", headFiles: addsAnswered, baseMovedTo: "0.8.49", baseMovedFiles: addsAnswered });
    expect(o.owedBody).toContain("contexts[]=ai-review-answered");
  });

  test("the snapshot is taken of the fork point's workflows before the re-scaffold and the report after it, each by the new version, each from the clean folder", () => {
    const o = run({ basePin: "0.8.49", headPin: "0.8.51", token: "tok", scaffoldWrites: addsAnswered, changes: true });
    const calls = o.owedCalls.trim().split("\n");
    expect(calls.length).toBe(2);
    expect(calls[0]).toMatch(/^rungate@0\.8\.51 upgrade-owed snapshot \/.*\/rungate-upgrade-clean\/fork-tree --out \/.*settings-before\.json$/);
    expect(calls[1]).toMatch(/^rungate@0\.8\.51 upgrade-owed report \/.*\/work --before \/.*settings-before\.json --repo fixture\/fixture --branch main --out /);
  });

  test("a version with no upgrade-owed command is UNMEASURED and the upgrade still completes", () => {
    const script = buildRungateUpgradeScript().replaceAll("upgrade-owed snapshot", "no-such-command snapshot");
    expect(script).not.toContain("upgrade-owed snapshot");
    // the stub treats anything but `scaffold` as the real script, so a missing command is its refusal
    const o = run({ basePin: "0.8.49", headPin: "0.8.51", token: "tok", scaffoldWrites: addsAnswered, changes: true, script });
    expect(o.status, o.out).toBe(0);
    expect(o.out).toContain("::warning::UNMEASURED");
    expect(o.owedBody).toBeNull();
    expect(o.remoteFile).toBe("regenerated");
  });

  test("a head that already carries its re-scaffold is UNMEASURED, not silent, when the version has no upgrade-owed command or its report fails", () => {
    const noCommand = buildRungateUpgradeScript().replaceAll("upgrade-owed snapshot", "no-such-command snapshot");
    const a = run({ basePin: "0.8.49", headPin: "0.8.51", token: "tok", headFiles: addsAnswered, script: noCommand });
    expect(a.status, a.out).toBe(0);
    expect(a.out).toContain("::warning::UNMEASURED");
    expect(a.githubOutput).toBe("");
    const noReport = buildRungateUpgradeScript().replaceAll("upgrade-owed report", "no-such-command report");
    const b = run({ basePin: "0.8.49", headPin: "0.8.51", token: "tok", headFiles: addsAnswered, script: noReport });
    expect(b.status, b.out).toBe(0);
    expect(b.out).toContain("::warning::UNMEASURED");
    expect(b.githubOutput).toBe("");
  });

  test("a symlink in the fork point's workflows is never followed: the snapshot is UNMEASURED", () => {
    const o = run({ basePin: "0.8.49", headPin: "0.8.51", token: "tok", baseFiles: { ".github/workflows/ai-review.yml": REVIEW_YML }, baseSymlinks: { ".github/workflows/link.yml": "/etc/hosts" }, headFiles: addsAnswered });
    expect(o.status, o.out).toBe(0);
    expect(o.out).toContain("::warning::UNMEASURED");
    expect(o.owedCalls).not.toContain("snapshot");
    expect(o.owedBody).toBeNull();
  });

  test("the comment step holds GITHUB_TOKEN and runs no Bun; the step that runs Bun never holds it", () => {
    const doc = Bun.YAML.parse(generated({ devDependencies: { rungate: "0.8.51" } })) as any;
    const steps = doc.jobs[RUNGATE_UPGRADE_JOB].steps as any[];
    const comment = steps.find(s => s.name === "Say which settings the upgrade owes");
    expect(comment.if).toBe("steps.scaffold.outputs.owed == 'true'");
    expect(comment.env.GH_TOKEN).toBe("${{ github.token }}");
    expect(comment.run).not.toMatch(/\bbunx?\b/);
    expect(doc.jobs[RUNGATE_UPGRADE_JOB].permissions).toEqual({ contents: "read", "pull-requests": "write" });
    expect(JSON.stringify(steps.find(s => s.id === "scaffold"))).not.toMatch(/github\.token|GITHUB_TOKEN|GH_TOKEN/);
  });

  /**
   * The comment script run under bash with a stub `gh`. The stub answers the list call by running the script's OWN
   * `--jq` filter over `existing` with real jq, and records every write: so a filter that matches nothing, the wrong
   * author or the wrong heading, and a swapped PATCH and POST, are each observed.
   */
  function runCommentScript(existing: Array<{ id: number; user: string; body: string }>): string {
    const dir = mkdtempSync(join(tmpdir(), "rg-upgrade-comment-"));
    try {
      const bin = join(dir, "bin");
      mkdirSync(bin);
      writeFileSync(join(dir, "existing.json"), JSON.stringify(existing.map(c => ({ id: c.id, user: { login: c.user }, body: c.body }))));
      writeFileSync(
        join(bin, "gh"),
        `#!/bin/sh\nif [ "$2" = "-X" ]; then echo "$*" >> "${dir}/writes.txt"; exit 0; fi\nfilter=""\nwhile [ $# -gt 0 ]; do if [ "$1" = "--jq" ]; then filter="$2"; fi; shift; done\njq -r "$filter" < "${dir}/existing.json"\n`,
      );
      chmodSync(join(bin, "gh"), 0o755);
      writeFileSync(join(dir, "owed.md"), "rungate upgrade: settings owed\n");
      const res = spawnSync("bash", ["-e", "-c", buildRungateUpgradeCommentScript()], {
        encoding: "utf-8",
        env: { PATH: `${bin}:${process.env.PATH}`, GITHUB_REPOSITORY: "o/n", PR_NUMBER: "7", OWED_FILE: join(dir, "owed.md") },
      });
      expect(res.status, res.stderr).toBe(0);
      return existsSync(join(dir, "writes.txt")) ? readFileSync(join(dir, "writes.txt"), "utf-8").trim() : "";
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  const HEADING = "rungate upgrade: settings owed";

  test("the comment script edits the one comment the bot opened with the heading", () => {
    const w = runCommentScript([
      { id: 11, user: "github-actions[bot]", body: `${HEADING}\n\nold` },
      { id: 12, user: "github-actions[bot]", body: `${HEADING}\n\nolder duplicate` },
    ]);
    expect(w).toMatch(/^api -X PATCH repos\/o\/n\/issues\/comments\/11 /);
    expect(w.split("\n").length).toBe(1);
  });

  test("the comment script posts when no comment carries the heading", () => {
    expect(runCommentScript([])).toMatch(/^api -X POST repos\/o\/n\/issues\/7\/comments /);
  });

  test("the comment script never edits another author's comment or another heading", () => {
    const w = runCommentScript([
      { id: 21, user: "someone", body: `${HEADING}\n\nforged` },
      { id: 22, user: "github-actions[bot]", body: "a different comment" },
    ]);
    expect(w).toMatch(/^api -X POST repos\/o\/n\/issues\/7\/comments /);
  });

  test("a report that fails is UNMEASURED in the log, and the upgrade still completes", () => {
    const script = buildRungateUpgradeScript().replaceAll("upgrade-owed report", "upgrade-owed no-such-mode");
    expect(script).not.toContain("upgrade-owed report");
    const o = run({ basePin: "0.8.49", headPin: "0.8.51", token: "tok", scaffoldWrites: addsAnswered, changes: true, script });
    expect(o.status, o.out).toBe(0);
    expect(o.out).toContain("::warning::UNMEASURED — rungate@0.8.51 could not report the settings it asks for");
    expect(o.owedBody).toBeNull();
    expect(o.remoteFile).toBe("regenerated");
  });

  test("the command's own CLI dispatch runs: bin/rungate.ts upgrade-owed snapshot writes the snapshot", () => {
    const dir = mkdtempSync(join(tmpdir(), "rg-upgrade-cli-"));
    try {
      mkdirSync(join(dir, ".github", "workflows"), { recursive: true });
      writeFileSync(join(dir, ".github", "workflows", "ai-review.yml"), REVIEW_YML);
      const snap = join(dir, "snap.json");
      const res = spawnSync("bun", [join(ROOT, "bin", "rungate.ts"), "upgrade-owed", "snapshot", dir, "--out", snap], { encoding: "utf-8" });
      expect(res.status, res.stderr).toBe(0);
      expect(JSON.parse(readFileSync(snap, "utf-8")).variables).toContain("RUNGATE_AI_REVIEW_WAIVER_ACTORS");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a snapshot taken with an unreadable workflow says so in the comment, not only on stderr", () => {
    const dir = mkdtempSync(join(tmpdir(), "rg-upgrade-unread-"));
    try {
      mkdirSync(join(dir, ".github", "workflows"), { recursive: true });
      writeFileSync(join(dir, ".github", "workflows", "ai-review.yml"), REVIEW_YML);
      writeFileSync(join(dir, ".github", "workflows", "ai-review-answered.yml"), ANSWERED_YML);
      const before = join(dir, "before.json");
      writeFileSync(before, JSON.stringify({ checks: [], variables: [], unreadable: ["ai-review.yml could not be read"] }));
      const out = join(dir, "owed.md");
      const res = spawnSync(
        "bun",
        [join(ROOT, "scripts", "upgrade-owed.ts"), "report", dir, "--before", before, "--repo", "o/n", "--branch", "main", "--out", out],
        { encoding: "utf-8" },
      );
      expect(res.status, res.stderr).toBe(0);
      expect(readFileSync(out, "utf-8")).toContain("UNMEASURED: the tree before this upgrade could not be fully read (ai-review.yml could not be read)");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a check, branch or variable name that is not a plain name is never printed into a command line", async () => {
    const { upgradeOwedLines } = await import("../lib/scaffold/human-steps");
    const none = { checks: [], variables: [], unreadable: [] };
    for (const hostile of ["x'; touch /tmp/pwned #", "x`id`", "x\n```\nrm -rf ~", "x$(id)"]) {
      const l = upgradeOwedLines(none, { checks: [hostile], variables: [hostile], unreadable: [] }, "o/n", "main");
      expect(l.length, hostile).toBe(2);
      for (const line of l) {
        expect(line, hostile).toContain("UNMEASURED");
        expect(line, hostile).not.toContain(hostile);
        expect(line, hostile).not.toContain("gh api");
      }
    }
    const b = upgradeOwedLines(none, { checks: ["test"], variables: [], unreadable: [] }, "o/n", "main; id");
    expect(b.join("\n")).not.toContain("main; id");
    expect(b.join("\n")).toContain("UNMEASURED");
  });
});

/**
 * The push step on its own, against a target git refuses for a reason that is
 * not a race. The target's path carries the token, so git's own error text
 * would leak it: the step's redaction is what keeps it out of the log, and a
 * refusal that is not a moved branch is red, not a warning that blames a race.
 */
describe("SC-2824: a refused push is red and keeps the token out of the log", () => {
  test("a push GitHub refuses (a token without Workflows write) fails the step, redacted", () => {
    const dir = mkdtempSync(join(tmpdir(), "rg-upgrade-push-"));
    try {
      const env = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };
      const g = (...a: string[]) => execFileSync("git", a, { cwd: dir, encoding: "utf-8", env: { ...process.env, ...env } });
      g("init", "-q");
      g("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "x");
      const token = "s3cr3t-tok-value";
      const res = spawnSync("bash", ["-e", "-c", buildRungateUpgradePushScript()], {
        cwd: dir,
        encoding: "utf-8",
        env: {
          PATH: process.env.PATH ?? "",
          HOME: dir,
          ...env,
          HEAD_REF: "renovate/rungate",
          GITHUB_REPOSITORY: "fixture/fixture",
          // git's complaint about this path repeats it verbatim
          RUNGATE_UPGRADE_PUSH_URL: `/nonexistent/${token}`,
          RUNGATE_UPGRADE_TOKEN: token,
        },
      });
      const out = `${res.stdout}${res.stderr}`;
      expect(res.status, out).toBe(1);
      expect(out).toContain("::error::");
      expect(out).toContain(RUNGATE_UPGRADE_TOKEN_SECRET);
      expect(out, "git printed the token's value").not.toContain(token);
      expect(out, "the redaction ran").toContain("***");
      expect(out).not.toContain("moved");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
