/**
 * `rungate upgrade <version>` (#4074, ADR-050).
 *
 * Real git against a real bare remote; the registry is a local server; only
 * `gh`, `bun install` and `bunx` are stand-ins, and every command run is
 * recorded so "files no issue" is an assertion over the list, not a comment.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CLI_COMMANDS } from "../lib/cli-commands";
import { prePrEvidenceRefusals } from "../lib/pre-pr-evidence";
import {
  EXIT_REFUSED,
  EXIT_UNMEASURED,
  MISSING_CREDENTIAL,
  UPGRADE_LABEL,
  parseArgs,
  realExec,
  realReadRegistry,
  setLockPin,
  setPin,
  upgrade,
  upgradeBranch,
  type Exec,
  type RegistryReading,
} from "../lib/rungate-upgrade";

const ROOT = join(import.meta.dir, "..");
const dirs: string[] = [];
const servers: { stop: (force?: boolean) => void }[] = [];

afterEach(() => {
  for (const s of servers.splice(0)) s.stop(true);
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function scratch(): string {
  const d = mkdtempSync(join(tmpdir(), "rungate-upgrade-test-"));
  dirs.push(d);
  return d;
}

function sh(cwd: string, ...args: string[]): string {
  const r = realExec("git", args, { cwd });
  if (r.code !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

/** A consumer pinning rungate 0.8.50, with an origin it can push to. */
function consumer(opts: { lock?: string; untrackedLock?: string } = {}): { root: string; remote: string } {
  const top = scratch();
  const remote = join(top, "remote.git");
  const root = join(top, "consumer");
  mkdirSync(root);
  sh(top, "init", "-q", "--bare", "-b", "main", remote);
  sh(root, "init", "-q", "-b", "main");
  sh(root, "-C", root, "config", "user.email", "t@example.com");
  sh(root, "-C", root, "config", "user.name", "T");
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "consumer", devDependencies: { rungate: "0.8.50" } }, null, 2) + "\n");
  writeFileSync(join(root, "bun.lock"), '{ "packages": { "rungate": ["rungate@0.8.50"] } }\n');
  // The optional mirror: tracked, or present and git-ignored (so untracked).
  const extra: [string, string][] = [];
  if (opts.lock !== undefined) extra.push(["package-lock.json", opts.lock]);
  if (opts.untrackedLock !== undefined) extra.push(["package-lock.json", opts.untrackedLock], [".gitignore", "package-lock.json\n"]);
  for (const [name, text] of extra) writeFileSync(join(root, name), text);
  sh(root, "add", "-A");
  sh(root, "commit", "-q", "-m", "init");
  sh(root, "remote", "add", "origin", remote);
  sh(root, "push", "-q", "-u", "origin", "main");
  return { root, remote };
}

/**
 * A mirror `package-lock.json` the way asaCommandCenter keeps one: lockfileVersion 3, the pin in the root's
 * dependency list and in `node_modules/rungate`, and no `resolved` or `integrity` anywhere.
 */
function mirror(over: { entry?: Record<string, unknown>; legacy?: Record<string, unknown>; version?: number; eol?: string } = {}): string {
  const lock: Record<string, unknown> = {
    name: "consumer",
    lockfileVersion: over.version ?? 3,
    requires: true,
    packages: {
      "": { name: "consumer", devDependencies: { rungate: "0.8.50", zod: "^3" } },
      "node_modules/rungate": { version: "0.8.50", dev: true, ...over.entry },
      "node_modules/zod": { version: "3.1.0" },
    },
  };
  // lockfileVersion 2 repeats each entry in the legacy `dependencies` section.
  if (over.legacy) lock.dependencies = { rungate: { version: "0.8.50", dev: true, ...over.legacy } };
  return JSON.stringify(lock, null, 2).replace(/\n/g, over.eol ?? "\n") + (over.eol ?? "\n");
}

interface Run {
  calls: string[];
  /** The `--body` handed to `gh pr create`, or null when none was made. */
  prBody: string | null;
  /** The env and directory of the handed-to `bunx … upgrade` call, or null when none was made. */
  handoff: { env: Record<string, string | undefined>; cwd: string | undefined } | null;
  out: string[];
  code: number;
}

interface Fakes {
  registry?: RegistryReading;
  env?: Record<string, string | undefined>;
  authToken?: boolean;
  pushError?: string;
  openPr?: string;
  scaffoldExit?: number;
  lockWrites?: boolean;
  /** the stub install writes the new version only under a nested key, never the root entry */
  lockNested?: boolean;
  base?: string;
  labelCreateError?: string;
  labelListed?: boolean;
  prCreateError?: string;
  mergeError?: string;
  /** Files the stub scaffold writes besides `.github/workflows/ci.yml`. */
  scaffoldExtra?: string[];
  /** Makes the changed-path read (`git diff-tree`) fail. */
  diffTreeError?: string;
  /** The running package's version: the target when absent, null for one that could not be read (#5044). */
  running?: string | null;
  /** The exit code the handed-to `bunx rungate@<v> upgrade` run returns. */
  handoffExit?: number;
  /** The open `rungate-upgrade`-labelled pull requests the label list answers with (#5084); none when absent. */
  openBumps?: { number: number; headRefName: string; baseRefName?: string; mergeable?: string; autoMergeRequest?: object | null }[];
  /** Makes the label list (`gh pr list --label …`) fail. */
  bumpListError?: string;
  /** The required checks each bump's `gh pr checks <n> --required` reads, by number. */
  checks?: Record<number, { name: string; bucket: string }[]>;
  /** Makes the required-checks read fail. */
  checksError?: string;
  /** The exit code the required-checks read returns with its JSON: gh exits 8 while checks are pending. */
  checksExit?: number;
  /** Makes `gh pr close` refuse. */
  closeError?: string;
}

async function run(root: string, version: string, f: Fakes = {}): Promise<Run> {
  const calls: string[] = [];
  const out: string[] = [];
  let prBody: string | null = null;
  let handoff: Run["handoff"] = null;
  const exec: Exec = (cmd, args, opts) => {
    calls.push(`${cmd} ${args.join(" ")}`);
    if (cmd === "git") {
      if (args[0] === "push" && f.pushError) return { code: 1, stdout: "", stderr: f.pushError };
      if (args[0] === "diff-tree" && f.diffTreeError) return { code: 128, stdout: "", stderr: f.diffTreeError };
      return realExec(cmd, args, opts);
    }
    if (cmd === "bun" && args[0] === "install") {
      if (f.lockWrites !== false) {
        const v = JSON.parse(readFileSync(join(root, "package.json"), "utf-8")).devDependencies.rungate;
        writeFileSync(join(root, "bun.lock"), f.lockNested ? `{ "packages": { "pkg/rungate": ["rungate@${v}"] } }\n` : `{ "packages": { "rungate": ["rungate@${v}"] } }\n`);
      }
      return { code: 0, stdout: "", stderr: "" };
    }
    if (cmd === "bunx" && args[1] === "upgrade") {
      // The version's own upgrade (#5044): it runs from a clean directory, never the consumer's.
      handoff = { env: opts?.env ?? {}, cwd: opts?.cwd };
      return { code: f.handoffExit ?? 0, stdout: `handed-to run output for ${args[0]}\n`, stderr: "" };
    }
    if (cmd === "bunx") {
      // The published package runs from a clean directory, pointed at the checkout by path.
      if (opts?.cwd === root || args[1] !== "scaffold" || args[2] !== root || args[3] !== "--fix") throw new Error(`bunx called wrong: ${args.join(" ")} in ${opts?.cwd}`);
      if (f.scaffoldExit) return { code: f.scaffoldExit, stdout: "", stderr: "scaffold broke" };
      mkdirSync(join(root, ".github", "workflows"), { recursive: true });
      writeFileSync(join(root, ".github", "workflows", "ci.yml"), `# generated by ${args[0]}\n`);
      for (const extra of f.scaffoldExtra ?? []) {
        mkdirSync(join(root, extra, ".."), { recursive: true });
        writeFileSync(join(root, extra), "extra\n");
      }
      return { code: 0, stdout: "", stderr: "" };
    }
    if (cmd === "gh") {
      if (args[0] === "auth") return { code: f.authToken ? 0 : 1, stdout: "", stderr: "" };
      if (args[0] === "pr" && args[1] === "list" && args.includes("--label")) {
        if (f.bumpListError) return { code: 1, stdout: "", stderr: f.bumpListError };
        const bumps = (f.openBumps ?? []).map(b => ({ baseRefName: f.base ?? "main", ...b, url: `https://github.com/o/r/pull/${b.number}`, autoMergeRequest: b.autoMergeRequest ?? null }));
        return { code: 0, stdout: JSON.stringify(bumps), stderr: "" };
      }
      if (args[0] === "pr" && args[1] === "checks") {
        if (f.checksError) return { code: 1, stdout: "", stderr: f.checksError };
        return { code: f.checksExit ?? 0, stdout: JSON.stringify(f.checks?.[Number(args[2])] ?? []), stderr: "" };
      }
      if (args[0] === "pr" && args[1] === "close" && f.closeError) return { code: 1, stdout: "", stderr: f.closeError };
      if (args[0] === "pr" && args[1] === "list") {
        // gh prints jq's null as the text "null" unless the query says `// empty`.
        const empty = args[args.indexOf("-q") + 1]?.includes("// empty");
        return { code: 0, stdout: f.openPr ?? (empty ? "" : "null\n"), stderr: "" };
      }
      if (args[0] === "label" && args[1] === "create" && f.labelCreateError) return { code: 1, stdout: "", stderr: f.labelCreateError };
      if (args[0] === "label" && args[1] === "list") return { code: 0, stdout: f.labelListed ? `bug\n${UPGRADE_LABEL}\n` : "bug\n", stderr: "" };
      if (args[0] === "pr" && args[1] === "create") prBody = args[args.indexOf("--body") + 1] ?? null;
      if (args[0] === "pr" && args[1] === "create" && f.prCreateError) return { code: 1, stdout: "", stderr: f.prCreateError };
      if (args[0] === "pr" && args[1] === "view") return { code: 0, stdout: "https://github.com/o/r/pull/7\n", stderr: "" };
      if (args[0] === "pr" && args[1] === "merge" && f.mergeError) return { code: 1, stdout: "", stderr: f.mergeError };
      return { code: 0, stdout: "", stderr: "" };
    }
    throw new Error(`unexpected command ${cmd}`);
  };
  const code = await upgrade(
    { version, root, registry: "http://registry.invalid", base: f.base },
    {
      exec,
      readRegistry: async () => f.registry ?? "served",
      env: f.env ?? { GH_TOKEN: "x" },
      out: l => out.push(l),
      // Every existing case runs in place: the running version is the target unless a case says otherwise.
      runningVersion: f.running === undefined ? version : f.running,
    },
  );
  return { calls, out, code, prBody, handoff };
}

describe("rungate upgrade", () => {
  let c: { root: string; remote: string };
  beforeEach(() => {
    c = consumer();
  });

  // SC-2855: the pin in package.json and bun.lock, that version's scaffold --fix, one labelled pull request carrying both, no issue.
  test("SC-2855: opens one labelled pull request carrying the pin, the lock and the re-scaffold, and files no issue", async () => {
    const r = await run(c.root, "0.8.54");
    expect(r.code).toBe(0);
    const branch = upgradeBranch("0.8.54");

    // One commit on the branch, and it carries all three changes.
    expect(sh(c.root, "rev-list", "--count", `main..${branch}`)).toBe("1");
    const files = sh(c.root, "diff", "--name-only", `main..${branch}`).split("\n").sort();
    expect(files).toEqual([".github/workflows/ci.yml", "bun.lock", "package.json"]);
    expect(sh(c.root, "show", `${branch}:package.json`)).toContain('"rungate": "0.8.54"');
    expect(sh(c.root, "show", `${branch}:bun.lock`)).toContain("rungate@0.8.54");
    expect(sh(c.root, "show", `${branch}:.github/workflows/ci.yml`)).toContain("rungate@0.8.54");

    // It was pushed, and the tree is back where it started.
    expect(sh(c.remote, "rev-parse", "--verify", branch)).toBe(sh(c.root, "rev-parse", branch));
    expect(sh(c.root, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
    expect(sh(c.root, "status", "--porcelain")).toBe("");

    // One pull request, labelled, against main.
    const creates = r.calls.filter(x => x.startsWith("gh pr create"));
    expect(creates).toHaveLength(1);
    expect(creates[0]).toContain(`--label ${UPGRADE_LABEL}`);
    expect(creates[0]).toContain("--base main");
    expect(r.out.join("\n")).toContain("https://github.com/o/r/pull/7");

    // Auto-merge is armed once, after the pull request exists, on the pushed commit (#4942).
    const merges = r.calls.filter(x => x.startsWith("gh pr merge"));
    expect(merges).toEqual([`gh pr merge ${branch} --auto --squash --match-head-commit ${sh(c.remote, "rev-parse", branch)}`]);
    expect(r.calls.indexOf(merges[0]!)).toBeGreaterThan(r.calls.findIndex(x => x.startsWith("gh pr create")));
    expect(r.out[r.out.length - 1]).toContain("auto-merge armed (squash)");

    // That version's scaffold, and no issue.
    expect(r.calls).toContain(`bunx rungate@0.8.54 scaffold ${c.root} --fix`);
    expect(r.calls.filter(x => /^gh issue/.test(x))).toEqual([]);
  });

  // #5084, which serves but does not tick SC-2859 (held with #4080): an older bump that cannot merge is closed by the run; one about to merge is waited on.
  describe("an older open bump (#5084)", () => {
    const touched = (calls: string[]) => calls.filter(x => /^git (checkout|push|commit)|^gh pr (create|merge|close)/.test(x));

    test("an unarmed 0.8.53 is closed with this command's line after the new pull request opens, and the branch is kept", async () => {
      const r = await run(c.root, "0.8.54", { openBumps: [{ number: 41, headRefName: "rungate-upgrade/0.8.53" }] });
      expect(r.code).toBe(0);
      const closes = r.calls.filter(x => x.startsWith("gh pr close"));
      expect(closes).toHaveLength(1);
      expect(closes[0]).toStartWith("gh pr close 41 --comment ");
      expect(closes[0]).toContain("0.8.54");
      expect(closes[0]).toContain("`rungate upgrade` closed it as superseded");
      expect(closes[0]).not.toContain("--delete-branch");
      expect(r.calls.indexOf(closes[0]!)).toBeGreaterThan(r.calls.findIndex(x => x.startsWith("gh pr create")));
      // An unarmed bump is closed without reading its checks.
      expect(r.calls.filter(x => x.startsWith("gh pr checks"))).toEqual([]);
      expect(r.calls.filter(x => /^gh issue/.test(x))).toEqual([]);
    });

    test("an armed 0.8.53 with a failed required check is closed", async () => {
      for (const bucket of ["fail", "cancel"]) {
        const r = await run(c.root, "0.8.54", {
          openBumps: [{ number: 41, headRefName: "rungate-upgrade/0.8.53", autoMergeRequest: { enabledAt: "x" } }],
          checks: { 41: [{ name: "lint", bucket: "pass" }, { name: "test", bucket }] },
        });
        expect(r.calls).toContain("gh pr checks 41 --required --json name,bucket");
        expect(r.calls.filter(x => x.startsWith("gh pr close 41 "))).toHaveLength(1);
        expect(r.calls.some(x => x.startsWith("gh pr create"))).toBe(true);
        sh(c.root, "branch", "-q", "-D", upgradeBranch("0.8.54")); // the next round cuts it again
        sh(c.root, "push", "-q", "origin", "--delete", upgradeBranch("0.8.54"));
      }
    });

    test("an armed 0.8.53 whose required checks are pass or pending prints WAITS, exits 0 and touches nothing", async () => {
      const r = await run(c.root, "0.8.54", {
        openBumps: [{ number: 41, headRefName: "rungate-upgrade/0.8.53", autoMergeRequest: { enabledAt: "x" } }],
        checks: { 41: [{ name: "lint", bucket: "pass" }, { name: "test", bucket: "pending" }] },
      });
      expect(r.code).toBe(0);
      expect(r.out.join("\n")).toContain("WAITS — rungate-upgrade/0.8.53 (#41) is armed and no required check failed, so rungate 0.8.54 waits for it to merge");
      expect(touched(r.calls)).toEqual([]);
      expect(sh(c.root, "branch", "--list", upgradeBranch("0.8.54"))).toBe("");
      expect(sh(c.root, "status", "--porcelain")).toBe("");
    });

    test("an open 0.8.55 with target 0.8.54 is REFUSED, exit 1, with no call after the list", async () => {
      const r = await run(c.root, "0.8.54", { openBumps: [{ number: 43, headRefName: "rungate-upgrade/0.8.55" }, { number: 41, headRefName: "rungate-upgrade/0.8.53" }] });
      expect(r.code).toBe(EXIT_REFUSED);
      expect(r.out.join("\n")).toContain("REFUSED");
      expect(r.out.join("\n")).toContain("rungate-upgrade/0.8.55");
      expect(r.calls[r.calls.length - 1]).toContain("--label rungate-upgrade");
      expect(touched(r.calls)).toEqual([]);
    });

    test("an unreadable list, and an unreadable checks read, are UNMEASURED, exit 2, with nothing touched", async () => {
      const list = await run(c.root, "0.8.54", { bumpListError: "HTTP 502" });
      expect(list.code).toBe(EXIT_UNMEASURED);
      expect(list.out.join("\n")).toContain("UNMEASURED");
      expect(touched(list.calls)).toEqual([]);

      const checks = await run(c.root, "0.8.54", {
        openBumps: [{ number: 41, headRefName: "rungate-upgrade/0.8.53", autoMergeRequest: { enabledAt: "x" } }],
        checksError: "HTTP 502",
      });
      expect(checks.code).toBe(EXIT_UNMEASURED);
      expect(checks.out.join("\n")).toContain("UNMEASURED");
      expect(touched(checks.calls)).toEqual([]);
    });

    test("a refused close is FAILED, exit 1, after the new pull request opened, and says so", async () => {
      const r = await run(c.root, "0.8.54", { openBumps: [{ number: 41, headRefName: "rungate-upgrade/0.8.53" }], closeError: "forbidden" });
      expect(r.code).toBe(EXIT_REFUSED);
      expect(r.out.join("\n")).toContain("FAILED");
      expect(r.out.join("\n")).toContain("#41");
      expect(r.calls.some(x => x.startsWith("gh pr create"))).toBe(true);
      expect(r.out.join("\n")).toContain("close it by hand");
    });

    test("gh's exit 8 (checks pending) still carries the reading: a pending armed bump WAITS", async () => {
      const r = await run(c.root, "0.8.54", {
        openBumps: [{ number: 41, headRefName: "rungate-upgrade/0.8.53", autoMergeRequest: { enabledAt: "x" } }],
        checks: { 41: [{ name: "test", bucket: "pending" }] },
        checksExit: 8,
      });
      expect(r.code).toBe(0);
      expect(r.out.join("\n")).toContain("WAITS");
      expect(touched(r.calls)).toEqual([]);
    });

    test("with several older bumps, one that waits holds the closes of the others back", async () => {
      const r = await run(c.root, "0.8.54", {
        openBumps: [
          { number: 40, headRefName: "rungate-upgrade/0.8.52" },
          { number: 41, headRefName: "rungate-upgrade/0.8.53", autoMergeRequest: { enabledAt: "x" } },
        ],
        checks: { 41: [{ name: "test", bucket: "pass" }] },
      });
      expect(r.code).toBe(0);
      expect(r.out.join("\n")).toContain("WAITS — rungate-upgrade/0.8.53 (#41)");
      expect(touched(r.calls)).toEqual([]);

      // An unreadable checks read of the second holds back the close of the first too.
      const unread = await run(c.root, "0.8.54", {
        openBumps: [
          { number: 40, headRefName: "rungate-upgrade/0.8.52" },
          { number: 41, headRefName: "rungate-upgrade/0.8.53", autoMergeRequest: { enabledAt: "x" } },
        ],
        checksError: "HTTP 502",
      });
      expect(unread.code).toBe(EXIT_UNMEASURED);
      expect(touched(unread.calls)).toEqual([]);
    });

    test("several closable older bumps are all closed, and a failed armed one says so in its line", async () => {
      const r = await run(c.root, "0.8.54", {
        openBumps: [
          { number: 40, headRefName: "rungate-upgrade/0.8.52" },
          { number: 41, headRefName: "rungate-upgrade/0.8.53", autoMergeRequest: { enabledAt: "x" } },
        ],
        checks: { 41: [{ name: "test", bucket: "fail" }] },
      });
      expect(r.code).toBe(0);
      const closes = r.calls.filter(x => x.startsWith("gh pr close"));
      expect(closes.map(x => x.split(" ")[3])).toEqual(["40", "41"]);
      expect(closes[1]).toContain("armed but a required check failed");
      for (const close of closes) expect(r.calls.indexOf(close)).toBeGreaterThan(r.calls.findIndex(x => x.startsWith("gh pr create")));
    });

    test("a branch of ours already on origin refuses the run before any older bump is closed", async () => {
      sh(c.root, "push", "-q", "origin", `HEAD:refs/heads/${upgradeBranch("0.8.54")}`);
      const r = await run(c.root, "0.8.54", { openBumps: [{ number: 41, headRefName: "rungate-upgrade/0.8.53" }] });
      expect(r.code).toBe(EXIT_REFUSED);
      expect(r.out.join("\n")).toContain("already exists");
      expect(r.calls.filter(x => x.startsWith("gh pr close"))).toEqual([]);
    });

    test("an armed 0.8.53 whose checks pass but which conflicts with its base is closed, not waited on", async () => {
      const r = await run(c.root, "0.8.54", {
        openBumps: [{ number: 41, headRefName: "rungate-upgrade/0.8.53", mergeable: "CONFLICTING", autoMergeRequest: { enabledAt: "x" } }],
        checks: { 41: [{ name: "test", bucket: "pass" }] },
      });
      expect(r.code).toBe(0);
      expect(r.out.join("\n")).not.toContain("WAITS");
      expect(r.calls.filter(x => x.startsWith("gh pr close 41 "))).toHaveLength(1);
      expect(r.calls.some(x => x.startsWith("gh pr create"))).toBe(true);
    });

    test("a bump aimed at another base branch is neither closed, waited on, nor a newer refusal", async () => {
      const r = await run(c.root, "0.8.54", {
        openBumps: [
          { number: 41, headRefName: "rungate-upgrade/0.8.53", baseRefName: "release-1" },
          { number: 43, headRefName: "rungate-upgrade/0.8.55", baseRefName: "release-1", autoMergeRequest: { enabledAt: "x" } },
        ],
      });
      expect(r.code).toBe(0);
      expect(r.calls.filter(x => x.startsWith("gh pr close"))).toEqual([]);
      expect(r.calls.some(x => x.startsWith("gh pr create"))).toBe(true);
    });

    test("a failure after the cut (push) leaves the older bump open", async () => {
      const r = await run(c.root, "0.8.54", { openBumps: [{ number: 41, headRefName: "rungate-upgrade/0.8.53" }], pushError: "network down" });
      expect(r.code).toBe(EXIT_REFUSED);
      expect(r.calls.filter(x => x.startsWith("gh pr close"))).toEqual([]);
    });

    test("a head that is not rungate-upgrade/<exact version> is ignored", async () => {
      const r = await run(c.root, "0.8.54", {
        openBumps: [
          { number: 50, headRefName: "renovate/rungate" },
          { number: 51, headRefName: "rungate-upgrade/latest" },
        ],
      });
      expect(r.code).toBe(0);
      expect(r.calls.filter(x => x.startsWith("gh pr close"))).toEqual([]);
      expect(r.calls.some(x => x.startsWith("gh pr create"))).toBe(true);
    });
  });

  // #5044: a fix to `upgrade` reaches the next pin pull request, because the version being installed writes it.
  describe("hand-off to the version it installs (#5044)", () => {
    test("a running 0.8.50 with target 0.8.54 runs only bunx rungate@0.8.54 upgrade, touches nothing, and returns that run's exit code", async () => {
      for (const exit of [0, 1, 2]) {
        const r = await run(c.root, "0.8.54", { running: "0.8.50", handoffExit: exit });
        expect(r.code).toBe(exit);
        expect(r.calls).toEqual([`bunx rungate@0.8.54 upgrade 0.8.54 --project-root ${c.root} --registry http://registry.invalid`]);
        expect(r.calls.filter(x => /^git (checkout|commit|push)|^gh pr/.test(x))).toEqual([]);
        expect(r.handoff?.env.RUNGATE_UPGRADE_HANDED_TO).toBe("0.8.54");
        expect(r.handoff?.env.BUN_CONFIG_REGISTRY).toBe("http://registry.invalid");
        expect(r.handoff?.env.GH_TOKEN).toBe("x");
        // A clean directory, so no bunfig.toml of the consumer's is read.
        expect(r.handoff?.cwd).toBeDefined();
        expect(r.handoff?.cwd).not.toBe(c.root);
        expect(existsSync(r.handoff!.cwd!)).toBe(false);
        expect(r.out.join("\n")).toContain("handed-to run output for rungate@0.8.54");
        expect(sh(c.root, "branch", "--list", upgradeBranch("0.8.54"))).toBe("");
        expect(sh(c.root, "status", "--porcelain")).toBe("");
      }
    });

    test("--base main reaches the handed-to command", async () => {
      const r = await run(c.root, "0.8.54", { running: "0.8.50", base: "main" });
      expect(r.calls).toEqual([`bunx rungate@0.8.54 upgrade 0.8.54 --project-root ${c.root} --registry http://registry.invalid --base main`]);
    });

    test("RUNGATE_UPGRADE_HANDED_TO naming the target runs in place, so the handed-to run cannot hand off again", async () => {
      const r = await run(c.root, "0.8.54", { running: "0.8.50", env: { GH_TOKEN: "x", RUNGATE_UPGRADE_HANDED_TO: "0.8.54" } });
      expect(r.code).toBe(0);
      expect(r.calls.filter(x => /^bunx rungate@\S+ upgrade/.test(x))).toEqual([]);
      expect(r.calls).toContain(`bunx rungate@0.8.54 scaffold ${c.root} --fix`);
      expect(r.handoff).toBeNull();
    });

    test("a stale RUNGATE_UPGRADE_HANDED_TO naming another version still hands off, and the handed-to run gets the target's", async () => {
      const r = await run(c.root, "0.8.54", { running: "0.8.50", env: { GH_TOKEN: "x", RUNGATE_UPGRADE_HANDED_TO: "0.8.40" } });
      expect(r.calls).toEqual([`bunx rungate@0.8.54 upgrade 0.8.54 --project-root ${c.root} --registry http://registry.invalid`]);
      expect(r.handoff?.env.RUNGATE_UPGRADE_HANDED_TO).toBe("0.8.54");
    });

    test("a running version that could not be read prints UNMEASURED and runs in place", async () => {
      const r = await run(c.root, "0.8.54", { running: null });
      expect(r.code).toBe(0);
      expect(r.out.join("\n")).toContain("UNMEASURED — the running rungate's version could not be read, so this run is not handed to rungate@0.8.54");
      expect(r.calls.filter(x => /^bunx rungate@\S+ upgrade/.test(x))).toEqual([]);
      expect(r.calls).toContain(`bunx rungate@0.8.54 scaffold ${c.root} --fix`);
    });

    test("a version the registry does not serve is refused before any hand-off", async () => {
      const r = await run(c.root, "9.9.9", { registry: "missing", running: "0.8.50" });
      expect(r.code).toBe(EXIT_REFUSED);
      expect(r.calls).toEqual([]);
      expect(r.handoff).toBeNull();
    });
  });

  test("SC-2855: a version the registry does not serve is refused and nothing is touched", async () => {
    const r = await run(c.root, "9.9.9", { registry: "missing" });
    expect(r.code).toBe(EXIT_REFUSED);
    expect(r.out.join("\n")).toMatch(/REFUSED.*does not serve rungate@9\.9\.9/);
    expect(r.calls).toEqual([]);
    expect(sh(c.root, "branch", "--list", upgradeBranch("9.9.9"))).toBe("");
  });

  test("SC-2855: a registry that cannot be read is UNMEASURED, never served", async () => {
    const r = await run(c.root, "0.8.54", { registry: "unreadable" });
    expect(r.code).toBe(EXIT_UNMEASURED);
    expect(r.out.join("\n")).toContain("UNMEASURED");
    expect(r.calls).toEqual([]);
  });

  test("SC-2855: a run with no credential prints UNMEASURED, names it, and changes nothing", async () => {
    const r = await run(c.root, "0.8.54", { env: {}, authToken: false });
    expect(r.code).toBe(EXIT_UNMEASURED);
    const text = r.out.join("\n");
    expect(text).toContain("UNMEASURED");
    expect(text).toContain("GH_TOKEN");
    expect(text).toContain(MISSING_CREDENTIAL);
    // #5151: the message names the lane's bot token, never one fleet's account.
    expect(MISSING_CREDENTIAL).toContain("the lane's bot token");
    expect(text).not.toContain("rungate-bot");
    expect(r.calls.filter(x => x.startsWith("gh pr create") || x.startsWith("git push"))).toEqual([]);
    expect(sh(c.root, "branch", "--list", upgradeBranch("0.8.54"))).toBe("");
    expect(readFileSync(join(c.root, "package.json"), "utf-8")).toContain("0.8.50");
  });

  test("SC-2855: a stored gh login counts as the credential", async () => {
    const r = await run(c.root, "0.8.54", { env: {}, authToken: true });
    expect(r.code).toBe(0);
  });

  test("SC-2855: a push refused for want of a credential is UNMEASURED and puts the tree back", async () => {
    const r = await run(c.root, "0.8.54", { pushError: "fatal: Authentication failed for 'https://github.com/o/r.git/'" });
    expect(r.code).toBe(EXIT_UNMEASURED);
    expect(r.out.join("\n")).toContain("GH_TOKEN");
    expect(r.calls.filter(x => x.startsWith("gh pr create"))).toEqual([]);
    expect(sh(c.root, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
    expect(sh(c.root, "branch", "--list", upgradeBranch("0.8.54"))).toBe("");
    expect(sh(c.root, "status", "--porcelain")).toBe("");
    expect(readFileSync(join(c.root, "package.json"), "utf-8")).toContain("0.8.50");
  });

  test("SC-2855: a push refused for another reason is a failure, not UNMEASURED", async () => {
    const r = await run(c.root, "0.8.54", { pushError: "! [rejected] non-fast-forward" });
    expect(r.code).toBe(EXIT_REFUSED);
    expect(r.out.join("\n")).toContain("FAILED");
  });

  test("SC-2855: a scaffold that fails restores the tree and opens nothing", async () => {
    const r = await run(c.root, "0.8.54", { scaffoldExit: 1 });
    expect(r.code).toBe(EXIT_REFUSED);
    expect(r.out.join("\n")).toContain("scaffold --fix exited 1");
    expect(sh(c.root, "status", "--porcelain")).toBe("");
    expect(existsSync(join(c.root, ".github"))).toBe(false);
    expect(sh(c.root, "branch", "--list", upgradeBranch("0.8.54"))).toBe("");
    expect(r.calls.filter(x => x.startsWith("git push") || x.startsWith("gh pr create"))).toEqual([]);
  });

  test("SC-2855: a throw after the cut (TMPDIR gone) restores the tree instead of leaving the branch checked out", async () => {
    const saved = process.env.TMPDIR;
    process.env.TMPDIR = join(c.root, "no-such-tmp-dir");
    try {
      const r = await run(c.root, "0.8.54");
      expect(r.code).toBe(EXIT_REFUSED);
      expect(r.out.join("\n")).toContain("FAILED");
    } finally {
      if (saved === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = saved;
    }
    expect(sh(c.root, "status", "--porcelain")).toBe("");
    expect(sh(c.root, "branch", "--show-current")).toBe("main");
    expect(sh(c.root, "branch", "--list", upgradeBranch("0.8.54"))).toBe("");
  });

  test("SC-2855: a lock that does not record the version is a failure, so the pin is never in one file only", async () => {
    const r = await run(c.root, "0.8.54", { lockWrites: false });
    expect(r.code).toBe(EXIT_REFUSED);
    expect(r.out.join("\n")).toContain(`bun.lock does not record "rungate@0.8.54"`);
    expect(sh(c.root, "status", "--porcelain")).toBe("");
  });

  test("#5460: a bun.lock that carries the version only under a nested key is a failure, not a recorded pin", async () => {
    const r = await run(c.root, "0.8.54", { lockNested: true });
    expect(r.code).toBe(EXIT_REFUSED);
    expect(r.out.join("\n")).toContain(`bun.lock does not record "rungate@0.8.54"`);
  });

  // #4942: asaCommandCenter's required `test` job reads package-lock.json's pin, so the upgrade sets it too. The criterion this serves, SC-2859, is proved live on two releases, not here.
  test("#4942: a tracked package-lock.json mirror gets the pin in the same commit, two lines changed", async () => {
    const m = consumer({ lock: mirror() });
    const r = await run(m.root, "0.8.54");
    expect(r.code).toBe(0);
    const branch = upgradeBranch("0.8.54");
    expect(sh(m.root, "diff", "--name-only", `main..${branch}`).split("\n").sort()).toEqual([".github/workflows/ci.yml", "bun.lock", "package-lock.json", "package.json"]);
    expect(sh(m.root, "diff", "--numstat", `main..${branch}`, "--", "package-lock.json")).toMatch(/^2\t2\tpackage-lock\.json$/);
    const lock = JSON.parse(sh(m.root, "show", `${branch}:package-lock.json`));
    expect(lock.packages[""].devDependencies.rungate).toBe("0.8.54");
    expect(lock.packages["node_modules/rungate"].version).toBe("0.8.54");
    expect(lock.packages["node_modules/zod"].version).toBe("3.1.0");
    // The commit and the pull request name the file.
    expect(sh(m.root, "log", "-1", "--format=%B", branch)).toContain("package-lock.json");
    expect(r.calls.find(x => x.startsWith("gh pr create"))).toContain("package-lock.json");
    expect(sh(m.root, "status", "--porcelain")).toBe("");
  });

  test.each([
    ["an entry carrying integrity", mirror({ entry: { integrity: "sha512-x" } }), "integrity"],
    ["an entry carrying resolved", mirror({ entry: { resolved: "https://r/rungate.tgz" } }), "resolved"],
    ["a lockfileVersion 1 file", mirror({ version: 1 }), "lockfileVersion"],
    ["a file that does not parse", "{ not json", "parse"],
    ["a file that names rungate nowhere", JSON.stringify({ lockfileVersion: 3, packages: { "": { name: "c" } } }, null, 2) + "\n", "nowhere"],
    ["a lockfileVersion 2 legacy entry carrying integrity", mirror({ version: 2, legacy: { integrity: "sha512-x" } }), "dependencies.rungate"],
    ["a file not laid out the way JSON.stringify writes it", '{\n  "lockfileVersion": 3,\n  "packages": {\n    "": { "devDependencies": { "rungate": "0.8.50" } }\n  }\n}\n', "laid out"],
  ])("#4942: %s is a failure that names package-lock.json, leaves the tree clean and pushes nothing", async (_name, lock, reason) => {
    const m = consumer({ lock });
    const r = await run(m.root, "0.8.54");
    expect(r.code).toBe(EXIT_REFUSED);
    const said = r.out.join("\n");
    expect(said).toContain("package-lock.json");
    expect(said).toContain(reason);
    expect(sh(m.root, "status", "--porcelain")).toBe("");
    expect(sh(m.root, "branch", "--show-current")).toBe("main");
    expect(sh(m.root, "branch", "--list", upgradeBranch("0.8.54"))).toBe("");
    expect(r.calls.filter(x => x.startsWith("git push") || x.startsWith("gh pr create"))).toEqual([]);
    expect(readFileSync(join(m.root, "package.json"), "utf-8")).toContain('"rungate": "0.8.50"');
  });

  test("#4942: an untracked package-lock.json changes nothing: the files and the commands are today's", async () => {
    const p = consumer();
    const plain = await run(p.root, "0.8.54");
    const m = consumer({ untrackedLock: mirror() });
    const r = await run(m.root, "0.8.54");
    expect(r.code).toBe(0);
    const branch = upgradeBranch("0.8.54");
    expect(sh(m.root, "diff", "--name-only", `main..${branch}`).split("\n").sort()).toEqual([".github/workflows/ci.yml", "bun.lock", "package.json"]);
    expect(readFileSync(join(m.root, "package-lock.json"), "utf-8")).toBe(mirror());
    const strip = (calls: string[]) => calls.map(c => c.replaceAll(/\S*\/consumer/g, "<root>").replaceAll(/[0-9a-f]{40}/g, "<sha>"));
    // A consumer with no package-lock.json runs no probe at all, and one with an untracked file runs that one read-only git call and nothing more.
    expect(plain.calls.filter(x => x.includes("ls-files"))).toEqual([]);
    expect(r.calls.filter(x => x.includes("ls-files"))).toHaveLength(1);
    expect(strip(r.calls.filter(x => !x.includes("ls-files")))).toEqual(strip(plain.calls));
    expect(sh(m.root, "log", "-1", "--format=%B", branch)).not.toContain("package-lock.json");
  });

  test("#4942: a mirror already at the version is not named by the commit", async () => {
    const m = consumer({ lock: mirror().replaceAll("0.8.50", "0.8.54") });
    const r = await run(m.root, "0.8.54");
    expect(r.code).toBe(0);
    expect(sh(m.root, "diff", "--name-only", `main..${upgradeBranch("0.8.54")}`).split("\n")).not.toContain("package-lock.json");
    expect(sh(m.root, "log", "-1", "--format=%B", upgradeBranch("0.8.54"))).not.toContain("package-lock.json");
  });

  test("SC-2855: a dirty tree is refused before anything is cut", async () => {
    writeFileSync(join(c.root, "stray.txt"), "x");
    const r = await run(c.root, "0.8.54");
    expect(r.code).toBe(EXIT_REFUSED);
    expect(r.out.join("\n")).toContain("uncommitted changes");
    expect(sh(c.root, "branch", "--list", upgradeBranch("0.8.54"))).toBe("");
    expect(existsSync(join(c.root, "stray.txt"))).toBe(true);
  });

  test("SC-2855: an open pull request for that version is the answer; no second one", async () => {
    const r = await run(c.root, "0.8.54", { openPr: "https://github.com/o/r/pull/3\n" });
    expect(r.code).toBe(0);
    expect(r.out.join("\n")).toContain("pull/3");
    expect(r.calls.filter(x => x.startsWith("gh pr create"))).toEqual([]);
  });

  test("SC-2855: a branch of that name that already exists is refused and never reset, deleted or pushed over", async () => {
    sh(c.root, "branch", upgradeBranch("0.8.54"));
    const before = sh(c.root, "rev-parse", upgradeBranch("0.8.54"));
    const local = await run(c.root, "0.8.54");
    expect(local.code).toBe(EXIT_REFUSED);
    expect(local.out.join("\n")).toContain("already exists");
    expect(sh(c.root, "rev-parse", upgradeBranch("0.8.54"))).toBe(before);
    expect(local.calls.filter(x => x.startsWith("git push") || x.startsWith("bunx"))).toEqual([]);

    // On origin only (a pushed branch whose pull request was closed).
    sh(c.root, "branch", "-D", upgradeBranch("0.8.54"));
    sh(c.root, "push", "-q", "origin", `main:refs/heads/${upgradeBranch("0.8.54")}`);
    const remote = await run(c.root, "0.8.54");
    expect(remote.code).toBe(EXIT_REFUSED);
    expect(remote.out.join("\n")).toContain("already exists");
    expect(sh(c.root, "branch", "--list", upgradeBranch("0.8.54"))).toBe("");
  });

  test("SC-2855: the branch is cut from origin's base, so commits on a feature HEAD are not carried", async () => {
    sh(c.root, "checkout", "-q", "-b", "feature");
    writeFileSync(join(c.root, "feature.txt"), "x");
    sh(c.root, "add", "-A");
    sh(c.root, "commit", "-q", "-m", "feature work");
    const r = await run(c.root, "0.8.54", { base: "main" });
    expect(r.code).toBe(0);
    const files = sh(c.root, "diff", "--name-only", `origin/main..${upgradeBranch("0.8.54")}`).split("\n").sort();
    expect(files).toEqual([".github/workflows/ci.yml", "bun.lock", "package.json"]);
    expect(sh(c.root, "rev-parse", "--abbrev-ref", "HEAD")).toBe("feature");
  });

  test("SC-2855: a detached HEAD needs --base, and the run ends back on the detached commit", async () => {
    sh(c.root, "checkout", "-q", "--detach");
    const sha = sh(c.root, "rev-parse", "HEAD");
    const refused = await run(c.root, "0.8.54");
    expect(refused.code).toBe(EXIT_REFUSED);
    expect(refused.out.join("\n")).toContain("HEAD is detached");

    const ok = await run(c.root, "0.8.54", { base: "main" });
    expect(ok.code).toBe(0);
    expect(sh(c.root, "rev-parse", "HEAD")).toBe(sha);
    expect(sh(c.root, "rev-parse", "--abbrev-ref", "HEAD")).toBe("HEAD");

    // And a failure after the cut lands there too, with the new branch gone.
    sh(c.root, "branch", "-D", upgradeBranch("0.8.54"));
    sh(c.root, "push", "-q", "origin", `:refs/heads/${upgradeBranch("0.8.54")}`);
    const failed = await run(c.root, "0.8.54", { base: "main", scaffoldExit: 1 });
    expect(failed.code).toBe(EXIT_REFUSED);
    expect(sh(c.root, "rev-parse", "HEAD")).toBe(sha);
    expect(sh(c.root, "branch", "--list", upgradeBranch("0.8.54"))).toBe("");
  });

  test("SC-2855: a label that cannot be created and is absent stops the run before anything is pushed", async () => {
    const r = await run(c.root, "0.8.54", { labelCreateError: "HTTP 403: Resource not accessible" });
    expect(r.code).toBe(EXIT_UNMEASURED);
    expect(r.out.join("\n")).toContain("GH_TOKEN");
    expect(r.calls.filter(x => x.startsWith("git push") || x.startsWith("gh pr create"))).toEqual([]);
    expect(sh(c.root, "branch", "--list", upgradeBranch("0.8.54"))).toBe("");

    // Already there: a refused create is not a refusal of the run.
    const there = await run(c.root, "0.8.54", { labelCreateError: "HTTP 403: Resource not accessible", labelListed: true });
    expect(there.code).toBe(0);
  });

  test("SC-2855: a pull request that cannot be created leaves the pushed branch and says so", async () => {
    const r = await run(c.root, "0.8.54", { prCreateError: "GraphQL: something broke" });
    expect(r.code).toBe(EXIT_REFUSED);
    expect(r.out.join("\n")).toContain("is pushed but gh pr create exited 1");
    expect(sh(c.remote, "rev-parse", "--verify", upgradeBranch("0.8.54"))).toBeTruthy();
    expect(sh(c.root, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
  });

  // #5025: the body closing-references reads. The branch's changed paths and the bot author are what it would be given.
  function refusals(r: Run, root: string): string[] {
    const paths = sh(root, "diff", "--name-only", `main..${upgradeBranch("0.8.54")}`).split("\n");
    return prePrEvidenceRefusals({
      body: r.prBody ?? "",
      changedPaths: paths,
      author: { login: "rungate-bot", __typename: "User" },
      testCommand: null,
      filesTotal: paths.length,
    });
  }

  test("#5025: the body the pin pull request opens with shows a Pre-PR review, so closing-references' CRC-A2 does not refuse it", async () => {
    const r = await run(c.root, "0.8.54");
    expect(r.code).toBe(0);
    expect(r.prBody).not.toBeNull();
    expect(refusals(r, c.root)).toEqual([]);
    // The reading is the one that refuses: the body with no section, and with the heading and nothing under it, are each refused on CRC-A2.
    const at = r.prBody!.indexOf("## Pre-PR review");
    expect(at).toBeGreaterThan(0);
    for (const bare of [r.prBody!.slice(0, at), r.prBody!.slice(0, at) + "## Pre-PR review\n"]) {
      const refused = prePrEvidenceRefusals({
        body: bare,
        changedPaths: [".github/workflows/ci.yml", "bun.lock", "package.json"],
        author: { login: "rungate-bot", __typename: "User" },
        testCommand: null,
        filesTotal: 3,
      });
      expect(refused.join("\n")).toContain("CRC-A2");
    }
  });

  test("#5025: nothing follows the review section's lines, so an emptied section cannot pass on a footer", async () => {
    const r = await run(c.root, "0.8.54");
    const lines = r.prBody!.split("\n");
    const at = lines.indexOf("## Pre-PR review");
    expect(lines.slice(at + 1).some(l => l.startsWith("#"))).toBe(false);
    expect(lines.slice(at + 1).join("\n")).not.toContain("Opened by");
  });

  test("#5025: the package-lock.json mirror the run set the pin in is not named as unowned", async () => {
    const m = consumer({ lock: mirror() });
    const r = await run(m.root, "0.8.54");
    expect(r.code).toBe(0);
    expect(r.prBody).toContain("Found none: each of the 4 changed files");
    expect(r.prBody).not.toContain("neither a dependency manifest");
  });

  test("#5025: a path with a space or a non-ASCII letter is read whole (NUL-separated), not as a quoted git path", async () => {
    const r = await run(c.root, "0.8.54", { scaffoldExtra: ["notes/ä b.md"] });
    expect(r.code).toBe(0);
    expect(r.prBody).toContain("- `notes/ä b.md`: neither a dependency manifest");
    expect(r.prBody).not.toContain("\\303");
  });

  test("#5025: every changed path being a manifest or a scaffold-owned file reads \"Found none\" over its count, and claims no fresh-context review", async () => {
    const r = await run(c.root, "0.8.54");
    const body = r.prBody!;
    expect(body).toContain("## Pre-PR review");
    expect(body).toContain("Found none: each of the 3 changed files is a dependency manifest or a file the scaffold owns.");
    expect(body).toContain("No agent wrote this diff, so no fresh-context subagent read it.");
    expect(body).toContain("rungate@0.8.54 scaffold . --fix");
    expect(body).not.toContain("neither a dependency manifest");
  });

  test("#5025: a path that is neither a manifest nor scaffold-owned is listed under Unowned files with no Pre-PR review section, so CRC-A2 refuses it, and the pull request still opens and is still armed", async () => {
    const r = await run(c.root, "0.8.54", { scaffoldExtra: ["notes/extra.md"] });
    expect(r.code).toBe(0);
    const body = r.prBody!;
    expect(body).toContain("## Unowned files");
    expect(body).toContain("- `notes/extra.md`: neither a dependency manifest nor a file this rungate's scaffold owns.");
    expect(body.match(/neither a dependency manifest/g)).toHaveLength(2);
    expect(body).not.toContain("Found none");
    expect(body).not.toContain("No agent wrote this diff");
    expect(r.calls.filter(x => x.startsWith("gh pr merge"))).toHaveLength(1);
    expect(refusals(r, c.root).join("\n")).toContain("CRC-A2");
  });

  test("#5025: a changed-path read that fails restores the tree and runs no push and no pull request", async () => {
    const r = await run(c.root, "0.8.54", { diffTreeError: "fatal: bad object" });
    expect(r.code).toBe(EXIT_REFUSED);
    expect(r.out.join("\n")).toMatch(/FAILED.*diff-tree.*bad object/);
    expect(r.calls.filter(x => x.startsWith("git push") || x.startsWith("gh pr create"))).toEqual([]);
    expect(sh(c.root, "branch", "--list", upgradeBranch("0.8.54"))).toBe("");
    expect(sh(c.root, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
    expect(sh(c.root, "status", "--porcelain")).toBe("");
  });

  // #4942: a refused arm is UNMEASURED, never done; the pull request and the pushed branch stay.
  test("#4942: a refused auto-merge arm exits UNMEASURED, names the pull request and leaves the pushed branch", async () => {
    for (const mergeError of ["Pull request is in clean status", "HTTP 403: Resource not accessible by personal access token"]) {
      const k = consumer();
      const r = await run(k.root, "0.8.54", { mergeError });
      expect(r.code).toBe(EXIT_UNMEASURED);
      const last = r.out[r.out.length - 1]!;
      expect(last).toContain("UNMEASURED — opened https://github.com/o/r/pull/7, but auto-merge was not armed");
      expect(last).toContain(mergeError);
      expect(r.out.join("\n")).not.toContain("auto-merge armed");
      expect(r.calls.filter(x => x.startsWith("gh pr merge"))).toHaveLength(1);
      expect(sh(k.remote, "rev-parse", "--verify", upgradeBranch("0.8.54"))).toBeTruthy();
      expect(sh(k.root, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
    }
  });

  test("#4942: an open pull request, a refused version, a refused push and an already-pinned tree arm nothing, each by its own path", async () => {
    const armCalls = (r: Run) => r.calls.filter(x => x.startsWith("gh pr merge"));
    const open = await run(c.root, "0.8.54", { openPr: "https://github.com/o/r/pull/3\n" });
    expect(open.out.join("\n")).toContain("pull/3");
    expect(armCalls(open)).toEqual([]);

    const unarmedOpen = await run(c.root, "0.8.54", { openPr: "https://github.com/o/r/pull/3 unarmed\n" });
    expect(unarmedOpen.code).toBe(EXIT_UNMEASURED);
    expect(unarmedOpen.out.join("\n")).toContain("auto-merge is not armed");

    const refused = await run(c.root, "9.9.9", { registry: "missing" });
    expect(refused.code).toBe(EXIT_REFUSED);
    expect(armCalls(refused)).toEqual([]);

    const p = consumer();
    const pushRefused = await run(p.root, "0.8.54", { pushError: "fatal: could not read Username" });
    expect(pushRefused.code).toBe(EXIT_UNMEASURED);
    expect(pushRefused.out.join("\n")).toContain("push was refused");
    expect(armCalls(pushRefused)).toEqual([]);

    // Pinned already: the first run's branch is merged into origin main and deleted here and on origin, so the second run reaches the no-op, not the branch refusal.
    const k = consumer();
    expect((await run(k.root, "0.8.54")).code).toBe(0);
    sh(k.root, "merge", "-q", "--ff-only", upgradeBranch("0.8.54"));
    sh(k.root, "push", "-q", "origin", "main");
    sh(k.root, "branch", "-q", "-d", upgradeBranch("0.8.54"));
    sh(k.root, "push", "-q", "origin", "--delete", upgradeBranch("0.8.54"));
    const noop = await run(k.root, "0.8.54");
    expect(noop.code).toBe(0);
    expect(noop.out.join("\n")).toContain("already pinned");
    expect(noop.calls.filter(x => x.startsWith("git push") || x.startsWith("gh pr create"))).toEqual([]);
    expect(armCalls(noop)).toEqual([]);
  });

  test("SC-2855: a range or tag is refused before the registry is asked", async () => {
    for (const v of ["^0.8.54", "latest", "0.8", "../x"]) {
      const r = await run(c.root, v, { registry: "served" });
      expect(r.code).toBe(EXIT_REFUSED);
      expect(r.out.join("\n")).toContain("not an exact version");
      expect(r.calls).toEqual([]);
    }
  });
});

describe("realExec", () => {
  test("SC-2855: a binary that is not on PATH is a non-zero exit, not a thrown error", () => {
    const r = realExec("rungate-no-such-binary-4074", []);
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain("rungate-no-such-binary-4074");
  });
});

describe("setPin", () => {
  test("a CRLF package.json stays CRLF", () => {
    const d = scratch();
    writeFileSync(join(d, "package.json"), '{\r\n  "dependencies": {\r\n    "rungate": "0.8.50"\r\n  }\r\n}\r\n');
    setPin(d, "0.8.54");
    expect(readFileSync(join(d, "package.json"), "utf-8")).toBe('{\r\n  "dependencies": {\r\n    "rungate": "0.8.54"\r\n  }\r\n}\r\n');
  });

  test("changes the pin and nothing else, keeping the file's indent", () => {
    const d = scratch();
    writeFileSync(join(d, "package.json"), '{\n\t"name": "x",\n\t"dependencies": {\n\t\t"rungate": "0.8.50",\n\t\t"zod": "^3"\n\t}\n}\n');
    expect(setPin(d, "0.8.54")).toEqual({ old: ["0.8.50"], changed: true });
    expect(readFileSync(join(d, "package.json"), "utf-8")).toBe('{\n\t"name": "x",\n\t"dependencies": {\n\t\t"rungate": "0.8.54",\n\t\t"zod": "^3"\n\t}\n}\n');
  });

  test("a package.json with no rungate pin, or none at all, is null", () => {
    const d = scratch();
    expect(setPin(d, "1.0.0")).toBeNull();
    writeFileSync(join(d, "package.json"), '{"dependencies":{"zod":"^3"}}');
    expect(setPin(d, "1.0.0")).toBeNull();
  });

  test("a pin already at the version reports changed: false and writes nothing", () => {
    const d = scratch();
    const text = '{"devDependencies":{"rungate":"0.8.54"}}';
    writeFileSync(join(d, "package.json"), text);
    expect(setPin(d, "0.8.54")).toEqual({ old: ["0.8.54"], changed: false });
    expect(readFileSync(join(d, "package.json"), "utf-8")).toBe(text);
  });
});

describe("setLockPin", () => {
  function lockAt(text: string): string {
    const d = scratch();
    writeFileSync(join(d, "package-lock.json"), text);
    return d;
  }

  test("sets the pin in the root's dependency list and node_modules/rungate, and nothing else", () => {
    const d = lockAt(mirror());
    expect(setLockPin(d, "0.8.54")).toEqual({ changed: true });
    expect(readFileSync(join(d, "package-lock.json"), "utf-8")).toBe(mirror().replaceAll("0.8.50", "0.8.54"));
  });

  test("a CRLF file stays CRLF and a file with no final newline gets none", () => {
    const crlf = lockAt(mirror({ eol: "\r\n" }));
    setLockPin(crlf, "0.8.54");
    expect(readFileSync(join(crlf, "package-lock.json"), "utf-8")).toBe(mirror({ eol: "\r\n" }).replaceAll("0.8.50", "0.8.54"));
    const bare = lockAt(mirror().trimEnd());
    setLockPin(bare, "0.8.54");
    expect(readFileSync(join(bare, "package-lock.json"), "utf-8")).toBe(mirror().trimEnd().replaceAll("0.8.50", "0.8.54"));
  });

  test("a file already at the version reports changed: false and writes nothing", () => {
    const text = mirror().replaceAll("0.8.50", "0.8.54");
    const d = lockAt(text);
    expect(setLockPin(d, "0.8.54")).toEqual({ changed: false });
    expect(readFileSync(join(d, "package-lock.json"), "utf-8")).toBe(text);
  });

  test("a file that cannot be set exactly is an error naming the reason, and is left as it was", () => {
    for (const [text, reason] of [
      [mirror({ entry: { integrity: "sha512-x" } }), /integrity/],
      [mirror({ version: 1 }), /lockfileVersion/],
      ["[1,2", /parse/],
    ] as const) {
      const d = lockAt(text);
      const r = setLockPin(d, "0.8.54");
      expect(r && "error" in r ? r.error : "").toMatch(reason);
      expect(readFileSync(join(d, "package-lock.json"), "utf-8")).toBe(text);
    }
  });

  test("a lockfileVersion 2 file gets the pin in its legacy dependencies entry too", () => {
    const d = lockAt(mirror({ version: 2, legacy: {} }));
    expect(setLockPin(d, "0.8.54")).toEqual({ changed: true });
    const lock = JSON.parse(readFileSync(join(d, "package-lock.json"), "utf-8"));
    expect(lock.dependencies.rungate.version).toBe("0.8.54");
    expect(lock.packages["node_modules/rungate"].version).toBe("0.8.54");
  });

  test("an absent file is null", () => {
    expect(setLockPin(scratch(), "0.8.54")).toBeNull();
  });
});

describe("the registry reading and the command", () => {
  function registry(status: number): string {
    const s = Bun.serve({ port: 0, fetch: () => new Response("{}", { status }) });
    servers.push(s);
    return `http://127.0.0.1:${s.port}`;
  }

  test("200 is served, 404 is missing, anything else or no server is unreadable", async () => {
    expect(await realReadRegistry(registry(200), "0.8.54")).toBe("served");
    expect(await realReadRegistry(registry(404), "9.9.9")).toBe("missing");
    expect(await realReadRegistry(registry(500), "0.8.54")).toBe("unreadable");
    expect(await realReadRegistry("http://127.0.0.1:1", "0.8.54")).toBe("unreadable");
  });

  test("SC-2855: the real command, run as a process against a registry that 404s, refuses and exits 1", async () => {
    const c = consumer();
    // Async spawn: the registry is served from this process, which a sync spawn would block.
    const proc = Bun.spawn([process.execPath, join(ROOT, "lib", "rungate-upgrade.ts"), "9.9.9", "--registry", registry(404)], {
      cwd: c.root,
      env: { ...process.env, GH_TOKEN: "x" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const stdout = await new Response(proc.stdout).text();
    expect(await proc.exited).toBe(EXIT_REFUSED);
    expect(stdout).toMatch(/REFUSED.*does not serve rungate@9\.9\.9/);
    expect(sh(c.root, "status", "--porcelain")).toBe("");
  });

  test("the command is registered, runs lib/rungate-upgrade.ts, and its usage names the version", () => {
    expect(CLI_COMMANDS.upgrade?.script).toBe("lib/rungate-upgrade.ts");
    expect(CLI_COMMANDS.upgrade?.usage).toContain("rungate upgrade <version>");
  });

  test("arguments: a version, flags with values, and refusals for the rest", () => {
    expect(parseArgs(["0.8.54", "--registry", "http://r", "--base", "dev"])).toEqual({ version: "0.8.54", registry: "http://r", base: "dev" });
    expect(parseArgs(["--checks"]).error).toContain("unknown flag --checks");
    expect(parseArgs(["1.0.0", "2.0.0"]).error).toContain("unexpected argument");
    expect(parseArgs(["--registry"]).error).toContain("needs a value");
  });
});
