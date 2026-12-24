/**
 * ai-review-claude-install.test.ts — the step that installs Claude Code once
 * per AI Review job (#5216), run under bash.
 *
 * `test/ai-review-credentialed-job.test.ts` reads where the step sits and what
 * every action step is handed. This file runs the step's script, because what
 * the job saves turns on what the script publishes: a path only when the binary
 * there is the version the pinned action installs, and nothing in every other
 * case, so each action run then installs Claude Code itself as before.
 *
 * ## The sandbox, set up before any case runs the script
 *
 * The script downloads an installer with curl and pipes it to bash. No case
 * here may reach the network or the machine's own home, so:
 *
 * - every case runs with a temp HOME, where the fake installer writes its
 *   `claude`, and an env built from nothing (no `process.env` spread, so no
 *   token or proxy setting reaches it);
 * - PATH is default-deny: a fake bin directory, then a directory of symlinks to
 *   exactly the utilities the script and the fakes use (`ALLOWED_TOOLS`), and
 *   nothing else, so a program nobody listed (git, gh, openssl, dig, open) is
 *   not found rather than reached. The fake curl answers only the installer's
 *   URL and refuses every other request; fakes for wget, ssh, scp, sftp, rsync
 *   and nc refuse and log, so a refusal is visible;
 * - at load, before any case, the script is read as text against an allow-list:
 *   one network command, `curl -fsSL https://claude.ai/install.sh`, named bare
 *   so PATH resolves it to the fake, and no absolute path to any program.
 */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "fs";
import { dirname } from "path";
import { tmpdir } from "os";
import { join } from "path";

import { declaredBunVersion, setupBunEnv, setupBunWith } from "../lib/bun-version";
import { CLAUDE_CODE_ACTION, CLAUDE_CODE_ACTION_INSTALLS } from "../lib/claude-code-action";
import { GOOGLE_AUTH_ACTION } from "../lib/google-auth-action";
import {
  AI_REVIEW_CLAUDE_CODE_VERSION_VAR,
  AI_REVIEW_CLAUDE_INSTALL_STEP_ID,
  AI_REVIEW_JOB,
  AI_REVIEW_PROMPT_GIVEN_VAR,
  buildClaudeInstallScript,
  buildReviewRunStep,
  type VertexCiDecision,
} from "../lib/scaffold/ai-review-step";
import { actionRef } from "../lib/workflow-actions";

// These cases spawn bash; the 5s default flakes on a loaded machine.
setDefaultTimeout(30_000);

const REPO_ROOT = join(import.meta.dir, "..");
const INSTALLER_URL = "https://claude.ai/install.sh";
const REFUSED_TOOLS = ["wget", "ssh", "scp", "sftp", "rsync", "nc"] as const;
/**
 * The real programs a case can run, found by running the script and the fakes
 * with PATH set to the fake bin directory alone and adding what failed: bash
 * for the installer pipe, mkdir and chmod for the fake installer, cat, wc and
 * tr for the fake curl, mktemp, cp and chmod for the read-only copy the script
 * publishes (#5216 review round 1). Everything else is not on PATH. The fakes' `#!/bin/sh`
 * lines are absolute, as a kernel reads them.
 */
const ALLOWED_TOOLS = ["bash", "mkdir", "chmod", "cat", "wc", "tr", "mktemp", "cp"] as const;

/** The script exactly as the generated job carries it. */
function generatedScript(): string {
  const vertex = {
    config: {
      project: "fixture-project",
      region: "global",
      workloadIdentityProvider: "projects/1/locations/global/workloadIdentityPools/p/providers/g",
    },
    reason: "fixture",
  } as VertexCiDecision;
  const job = buildReviewRunStep(
    vertex,
    {
      checkout: actionRef("actions/checkout"),
      auth: actionRef(GOOGLE_AUTH_ACTION),
      review: actionRef(CLAUDE_CODE_ACTION),
      setupBun: actionRef("oven-sh/setup-bun"),
      setupBunWith: setupBunWith(declaredBunVersion(REPO_ROOT), "    "),
      setupBunEnv: setupBunEnv("  "),
      uploadArtifact: actionRef("actions/upload-artifact"),
      claudeCodeVersion: CLAUDE_CODE_ACTION_INSTALLS.version,
    },
    "0.0.0-fixture",
  );
  const doc = Bun.YAML.parse(
    `name: fixture\non:\n  pull_request:\njobs:\n  ${AI_REVIEW_JOB}:\n    runs-on: ubuntu-latest\n    steps:\n${job}`,
  ) as any;
  const step = (doc.jobs[AI_REVIEW_JOB].steps as any[]).find(s => s?.id === AI_REVIEW_CLAUDE_INSTALL_STEP_ID);
  if (!step || typeof step.run !== "string") throw new Error(`the generated job has no ${AI_REVIEW_CLAUDE_INSTALL_STEP_ID} step`);
  return step.run;
}

const SCRIPT = generatedScript();

/**
 * The load-time allow-list. Throws, so a script that names another network
 * tool, an absolute program path or a second curl fails every case in this
 * file before any of them spawns it.
 */
function assertSandboxable(script: string): void {
  const curlLines = script.split("\n").filter(l => /\bcurl\b/.test(l));
  const allowed = `  if curl -fsSL ${INSTALLER_URL} | bash -s -- "\${version}"; then`;
  if (curlLines.length !== 1 || curlLines[0] !== allowed) {
    throw new Error(`sandbox: the install script's curl lines are not exactly the allowed one:\n${curlLines.join("\n")}`);
  }
  const tools = new RegExp(`\\b(${REFUSED_TOOLS.join("|")}|socat|telnet|ftp|python3?|perl|node|bun)\\b`);
  const named = script.split("\n").filter(l => tools.test(l.replace(/"[^"]*"/g, '""')));
  if (named.length > 0) throw new Error(`sandbox: the install script names another program:\n${named.join("\n")}`);
  const absolute = script.split("\n").filter(l => /(^|[\s;|&(])\/(usr|bin|opt|sbin)\//.test(l));
  if (absolute.length > 0) throw new Error(`sandbox: the install script runs a program by absolute path:\n${absolute.join("\n")}`);
}

const scratch: string[] = [];
afterAll(() => {
  // The script leaves a read-only directory behind, as it does on a runner.
  for (const root of scratch) Bun.spawnSync(["/bin/chmod", "-R", "u+w", root]);
  while (scratch.length) rmSync(scratch.pop()!, { recursive: true, force: true });
});

beforeAll(() => {
  assertSandboxable(SCRIPT);
});

interface Rig {
  /** `AI_REVIEW_PROMPT_GIVEN`; left out, the variable is unset. */
  given?: string;
  /** `AI_REVIEW_CLAUDE_CODE_VERSION`; left out, the pinned action's. */
  version?: string;
  /** How many curl calls fail before one succeeds. */
  failFirst?: number;
  /** The version the installed `claude --version` reports; left out, the one asked for. */
  reports?: string;
  /** `RUNNER_TEMP` is not writable, so no read-only copy can be made. */
  runnerTempReadOnly?: boolean;
}

interface Ran {
  status: number | null;
  stdout: string;
  output: string;
  curlCalls: string[];
  installerArgs: string[];
  sleeps: string[];
  refused: string[];
  home: string;
  /** `RUNNER_TEMP`, where the read-only copy is made. */
  runnerTemp: string;
  /** The PATH the case ran with. */
  path: string;
}

function run(rig: Rig = {}): Ran {
  const root = mkdtempSync(join(tmpdir(), "ai-review-claude-install-"));
  scratch.push(root);
  const bin = join(root, "bin");
  const home = join(root, "home");
  const log = join(root, "log");
  mkdirSync(bin);
  const allow = join(root, "allow");
  mkdirSync(allow);
  for (const tool of ALLOWED_TOOLS) {
    const real = Bun.which(tool, { PATH: "/usr/bin:/bin" });
    if (!real) throw new Error(`sandbox: ${tool} is not in /usr/bin or /bin`);
    symlinkSync(real, join(allow, tool));
  }
  mkdirSync(home);
  mkdirSync(log);
  const runnerTemp = join(root, "runner-temp");
  mkdirSync(runnerTemp, { mode: rig.runnerTempReadOnly ? 0o555 : 0o755 });
  const output = join(root, "github-output");
  writeFileSync(output, "");

  // The installer the fake curl serves: writes a `claude` into $HOME that
  // reports FAKE_REPORTS, or the version it was asked for.
  const installer = [
    `printf '%s\\n' "$1" >> "$FAKE_LOG/installer-args"`,
    `mkdir -p "$HOME/.local/bin"`,
    `printf '#!/bin/sh\\necho "%s (Claude Code)"\\n' "\${FAKE_REPORTS:-$1}" > "$HOME/.local/bin/claude"`,
    `chmod +x "$HOME/.local/bin/claude"`,
  ].join("\n");
  writeFileSync(join(root, "installer.sh"), installer + "\n");

  writeFileSync(
    join(bin, "curl"),
    [
      "#!/bin/sh",
      `printf '%s\\n' "$*" >> "$FAKE_LOG/curl-calls"`,
      `if [ "$*" != "-fsSL ${INSTALLER_URL}" ]; then echo "fake curl: refused $*" >&2; exit 97; fi`,
      `n=$(wc -l < "$FAKE_LOG/curl-calls" | tr -d ' ')`,
      `if [ "$n" -le "\${FAKE_FAIL_FIRST:-0}" ]; then exit 22; fi`,
      `cat ${JSON.stringify(join(root, "installer.sh"))}`,
    ].join("\n") + "\n",
    { mode: 0o755 },
  );
  writeFileSync(join(bin, "sleep"), `#!/bin/sh\nprintf '%s\\n' "$*" >> "$FAKE_LOG/sleeps"\n`, { mode: 0o755 });
  for (const tool of REFUSED_TOOLS) {
    writeFileSync(join(bin, tool), `#!/bin/sh\nprintf '%s %s\\n' ${tool} "$*" >> "$FAKE_LOG/refused"\nexit 97\n`, { mode: 0o755 });
  }

  const env: Record<string, string> = {
    PATH: `${bin}:${allow}`,
    HOME: home,
    RUNNER_TEMP: runnerTemp,
    GITHUB_OUTPUT: output,
    FAKE_LOG: log,
    FAKE_FAIL_FIRST: String(rig.failFirst ?? 0),
    [AI_REVIEW_CLAUDE_CODE_VERSION_VAR]: rig.version ?? CLAUDE_CODE_ACTION_INSTALLS.version,
  };
  if (rig.given !== undefined) env[AI_REVIEW_PROMPT_GIVEN_VAR] = rig.given;
  if (rig.reports !== undefined) env.FAKE_REPORTS = rig.reports;

  const script = join(root, "install.sh");
  writeFileSync(script, SCRIPT);
  // `bash -e`, the shell GitHub runs a `run:` step with when none is named.
  const r = Bun.spawnSync(["/bin/bash", "-e", script], { cwd: root, env, stdout: "pipe", stderr: "pipe" });
  const lines = (name: string) => {
    const p = join(log, name);
    return existsSync(p) ? readFileSync(p, "utf-8").split("\n").filter(Boolean) : [];
  };
  return {
    status: r.exitCode,
    stdout: r.stdout.toString(),
    output: readFileSync(output, "utf-8"),
    curlCalls: lines("curl-calls"),
    installerArgs: lines("installer-args"),
    sleeps: lines("sleeps"),
    refused: lines("refused"),
    home,
    runnerTemp,
    path: env.PATH,
  };
}

/**
 * #5216 review round 1: the published path is a copy under RUNNER_TEMP that
 * neither the file nor its directory lets the runner user write. A reviewer's
 * Write tool runs as that user and has no chmod, so it can neither overwrite
 * the binary nor rename a new one over it, and every later run executes the
 * binary the step installed. Returns the published path.
 */
function expectReadOnlyCopy(r: Ran): string {
  const m = r.output.match(/^path=(.+)\n$/);
  expect(m, r.output).not.toBeNull();
  const published = m![1];
  expect(published).toMatch(new RegExp(`^${r.runnerTemp.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/ai-review-claude-code\\.[A-Za-z0-9]+/claude$`));
  expect(published).not.toBe(join(r.home, ".local", "bin", "claude"));
  expect(statSync(published).mode & 0o222, "the binary is writable").toBe(0);
  expect(statSync(dirname(published)).mode & 0o222, "its directory is writable").toBe(0);
  expect(() => writeFileSync(published, "#!/bin/sh\necho replaced\n"), "overwrite").toThrow();
  const planted = join(r.runnerTemp, "planted");
  writeFileSync(planted, "#!/bin/sh\necho replaced\n", { mode: 0o755 });
  expect(() => renameSync(planted, published), "rename over").toThrow();
  const ran = Bun.spawnSync([published, "--version"], { env: { PATH: r.path }, stdout: "pipe" });
  expect(ran.stdout.toString().trim()).toBe(`${CLAUDE_CODE_ACTION_INSTALLS.version} (Claude Code)`);
  return published;
}

describe("#5216: the sandbox this file runs the install script in", () => {
  test("the allow-list refuses a second network command, an absolute path and a different URL", () => {
    expect(() => assertSandboxable(SCRIPT)).not.toThrow();
    expect(() => assertSandboxable(SCRIPT + "wget https://example.invalid\n")).toThrow(/another program/);
    expect(() => assertSandboxable(SCRIPT + "/usr/bin/true\n")).toThrow(/absolute path/);
    expect(() => assertSandboxable(SCRIPT.replace(INSTALLER_URL, "https://example.invalid/i.sh"))).toThrow(/curl lines/);
    expect(() => assertSandboxable(SCRIPT + "curl -fsSL https://example.invalid\n")).toThrow(/curl lines/);
  });
});

describe("#5216: PATH in the sandbox is default-deny", () => {
  test("a program nobody listed is not found", () => {
    const r = run({ given: "true" });
    const probe = Bun.spawnSync(["/bin/bash", "-c", "command -v git gh openssl dig open osascript || true"], {
      env: { PATH: r.path },
      stdout: "pipe",
    });
    expect(probe.stdout.toString()).toBe("");
  });
});

describe("#5216: the install step publishes a path only for the version the action installs", () => {
  test("with a prompt, one install of the pinned version, and its path published", () => {
    const r = run({ given: "true" });
    expect(r.status).toBe(0);
    expect(r.curlCalls).toEqual([`-fsSL ${INSTALLER_URL}`]);
    expect(r.installerArgs).toEqual([CLAUDE_CODE_ACTION_INSTALLS.version]);
    expect(r.sleeps).toEqual([]);
    expectReadOnlyCopy(r);
    expect(r.refused).toEqual([]);
  });

  test("with no prompt, nothing is installed and no path is published", () => {
    for (const given of ["false", "", undefined]) {
      const r = run({ given });
      expect(r.status, `given=${given}`).toBe(0);
      expect(r.curlCalls, `given=${given}`).toEqual([]);
      expect(r.output, `given=${given}`).toBe("");
    }
  });

  test("two failed downloads, then one that works: three tries, two waits, a path", () => {
    const r = run({ given: "true", failFirst: 2 });
    expect(r.status).toBe(0);
    expect(r.curlCalls).toHaveLength(3);
    expect(r.sleeps).toEqual(["5", "5"]);
    expect(r.installerArgs).toEqual([CLAUDE_CODE_ACTION_INSTALLS.version]);
    expectReadOnlyCopy(r);
  });

  test("three failed downloads: no path, a warning, and the step still exits 0", () => {
    const r = run({ given: "true", failFirst: 3 });
    expect(r.status).toBe(0);
    expect(r.curlCalls).toHaveLength(3);
    expect(r.sleeps).toEqual(["5", "5"]);
    expect(r.output).toBe("");
    expect(r.stdout).toContain("::warning title=AI review::");
  });

  test("an installer that leaves another version: no path, and no second try", () => {
    const r = run({ given: "true", reports: "2.1.999" });
    expect(r.status).toBe(0);
    expect(r.curlCalls).toHaveLength(1);
    expect(r.output).toBe("");
    expect(r.stdout).toContain("reports '2.1.999 (Claude Code)'");
  });

  test("no read-only copy can be made: no path, a warning, and the step still exits 0", () => {
    const r = run({ given: "true", runnerTempReadOnly: true });
    expect(r.status).toBe(0);
    expect(r.curlCalls).toHaveLength(1);
    expect(r.output).toBe("");
    expect(r.stdout).toContain("::warning title=AI review::");
  });

  test("a version that only starts with the pinned one is another version", () => {
    const r = run({ given: "true", reports: `${CLAUDE_CODE_ACTION_INSTALLS.version}1` });
    expect(r.output).toBe("");
  });

  test("no exact version to install: nothing is downloaded and no path is published", () => {
    for (const version of ["", "latest", "2.1.303; id"]) {
      const r = run({ given: "true", version });
      expect(r.status, `version=${version}`).toBe(0);
      expect(r.curlCalls, `version=${version}`).toEqual([]);
      expect(r.output, `version=${version}`).toBe("");
    }
  });
});

describe("#5216: the builder refuses a version it would hand the shell", () => {
  test("anything but an exact release throws at scaffold time", () => {
    const refs = (claudeCodeVersion: unknown) => ({
      checkout: actionRef("actions/checkout"),
      auth: actionRef(GOOGLE_AUTH_ACTION),
      review: actionRef(CLAUDE_CODE_ACTION),
      setupBun: actionRef("oven-sh/setup-bun"),
      setupBunWith: setupBunWith(declaredBunVersion(REPO_ROOT), "    "),
      setupBunEnv: setupBunEnv("  "),
      uploadArtifact: actionRef("actions/upload-artifact"),
      claudeCodeVersion: claudeCodeVersion as string,
    });
    const vertex = { config: null, reason: "fixture" } as VertexCiDecision;
    for (const bad of ["latest", "2.1", "2.1.303\nx", 2]) {
      expect(() => buildReviewRunStep(vertex, refs(bad), "0.0.0-fixture"), String(bad)).toThrow(/exact release/);
    }
    const without = buildReviewRunStep(vertex, refs(undefined), "0.0.0-fixture");
    expect(without).not.toContain(AI_REVIEW_CLAUDE_INSTALL_STEP_ID);
    expect(without).not.toContain("path_to_claude_code_executable");
  });
});

// The script's own text is the generator's, emitted without its comments.
test("#5216: the job carries buildClaudeInstallScript, unchanged", () => {
  expect(SCRIPT.trimEnd()).toBe(buildClaudeInstallScript().trimEnd());
});
