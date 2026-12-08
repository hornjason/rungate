/**
 * Covers SC-2851 (SPEC-TO-BOARD-PIPELINE-SPEC.md): PROTECT-1, the one declared
 * `merge-base` case that is not a live-board item, runs under SC-2850's
 * merge-base rule. It reads the GitHub API; on a pull request a FAIL is read
 * again against the merge base's tree and fails the pull request only when the
 * merge base does not read FAIL as well.
 *
 * The other halves of the criterion are proved beside it: the declared list and
 * the no-network job (test/live-sources.test.ts), the registry cases leaving
 * pull request and push runs (the same file, `registryCasesRun`), and the
 * no-network job being green on main (ci.yml's `test-no-network`).
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { decideProtectOne, readProtectOneAtMergeBase } from "../lib/protect-merge-base";
import { LIVE_SOURCE_CASES } from "../lib/live-sources";
import type { ProtectionFacts } from "../lib/branch-protection";

const REPO = resolve(import.meta.dir, "..");
const CONFORMITY = join(REPO, "lib", "conformity.ts");

const scratch: string[] = [];
afterAll(() => {
  for (const d of scratch) rmSync(d, { recursive: true, force: true });
});

const CI = `name: CI
on:
  push:
    branches: [main]
  pull_request:
    branches: [main]
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - run: bun test
`;

const FACTS: ProtectionFacts = {
  slug: "someone/consumer",
  branch: "main",
  strict: true,
  ownerType: "User",
  contexts: ["test"],
  mergeQueueEnabled: null,
  conversationResolution: null,
  unreadable: null,
};

const git = (cwd: string, ...args: string[]) => {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};

/** A real repository with one commit on main, and (when asked) a `refs/remotes/origin/main` at it. */
function repo(withOrigin: boolean): string {
  const root = mkdtempSync(join(tmpdir(), "rungate-4050-"));
  scratch.push(root);
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.email", "t@example.invalid");
  git(root, "config", "user.name", "t");
  mkdirSync(join(root, ".github", "workflows"), { recursive: true });
  writeFileSync(join(root, ".github", "workflows", "ci.yml"), CI);
  git(root, "add", ".");
  git(root, "commit", "-q", "-m", "base");
  if (withOrigin) git(root, "update-ref", "refs/remotes/origin/main", "HEAD");
  writeFileSync(join(root, "change.txt"), "the pull request's own change\n");
  git(root, "add", ".");
  git(root, "commit", "-q", "-m", "head");
  return root;
}

/** Run the real PROTECT-1 in a spawned suite, with the given env, and read what it recorded. */
function protect1(root: string, env: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), "rungate-4050-run-"));
  scratch.push(dir);
  const file = join(dir, "probe.test.ts");
  writeFileSync(
    file,
    `import { test } from "bun:test";\n` +
      `import { runBranchProtectionValidation, getFindings, clearFindings } from ${JSON.stringify(CONFORMITY)};\n` +
      `clearFindings();\n` +
      `runBranchProtectionValidation(${JSON.stringify(root)}, {\n` +
      `  probe: async () => (${JSON.stringify(FACTS)}),\n` +
      `  subject: () => ${JSON.stringify(FACTS.slug)},\n` +
      `});\n` +
      `test("zz-report", () => {\n` +
      `  console.log("F:" + JSON.stringify(getFindings().filter(f => f.ruleId === "PROTECT-1")));\n` +
      `});\n`,
  );
  const baseEnv = { ...process.env };
  for (const k of ["GITHUB_EVENT_NAME", "GITHUB_WORKFLOW", "GITHUB_REF", "GITHUB_REF_TYPE"]) delete baseEnv[k];
  const r = spawnSync("bun", ["test", file], { cwd: REPO, encoding: "utf8", env: { ...baseEnv, ...env } });
  const out = `${r.stdout ?? ""}${r.stderr ?? ""}`;
  const m = out.match(/F:(\[.*\])/);
  if (!m) throw new Error(`the probe suite never reported findings:\n${out}`);
  const found = JSON.parse(m[1]) as Array<{ severity: string; message: string }>;
  return { red: /\b[1-9]\d* fail/.test(out), found };
}

describe("SC-2851: PROTECT-1 is read under the merge-base rule", () => {
  test("SC-2851: the declared merge-base case that is not a live-board item is PROTECT-1's file", () => {
    const own = LIVE_SOURCE_CASES.filter((c) => c.where === "merge-base" && c.file === "test/scaffold-conformity.test.ts");
    expect(own).toHaveLength(1);
    expect(own[0].source).toBe("github-api");
  });

  test("SC-2851: a FAIL at the merge base too is inherited, and names both readings; any other base reading stays the pull request's", () => {
    const inh = decideProtectOne("abcdef0123456789", { read: "FAIL", reason: "main serialises every PR", short: ["gates (no push trigger)"] }, ["gates (no push trigger)"]);
    expect(inh.kind).toBe("inherited");
    if (inh.kind === "inherited") {
      expect(inh.line).toContain("INHERITED: short on main too");
      expect(inh.line).toContain("abcdef01");
      expect(inh.line).toContain("main serialises every PR");
    }
    expect(decideProtectOne("abcdef0123456789", { read: "FAIL", reason: "r", short: ["test (trigger cannot run)"] }, ["test (no push trigger)"]).kind).toBe("own");
    const worse = decideProtectOne("abcdef0123456789", { read: "FAIL", reason: "r", short: ["gates (no push trigger)"] }, ["gates (no push trigger)", "test (no push trigger)"]);
    expect(worse.kind).toBe("own");
    if (worse.kind === "own") expect(worse.note).toContain("test");
    expect(decideProtectOne("abcdef0123456789", { read: "PASS", reason: "ok" }).kind).toBe("own");
    expect(decideProtectOne("abcdef0123456789", { read: "unread", why: "no tree" }).kind).toBe("own");
  });

  test("SC-2851: the merge base's tree is read with the head's facts; with no merge base nothing was read", () => {
    const withBase = readProtectOneAtMergeBase(repo(true), FACTS);
    expect(withBase.atBase.read).toBe("FAIL");
    const noBase = readProtectOneAtMergeBase(repo(false), FACTS);
    expect(noBase.atBase.read).toBe("unread");
    const unreadable = readProtectOneAtMergeBase(repo(true), { ...FACTS, branch: null });
    expect(unreadable.atBase.read).toBe("unread");
    expect(readProtectOneAtMergeBase(repo(true), { ...FACTS, strict: false }).atBase.read).toBe("PASS");
  });

  test("SC-2851: on a pull_request a FAIL that main shows too is a WARN naming INHERITED, and every other run still fails", () => {
    const root = repo(true);
    const pr = protect1(root, { GITHUB_EVENT_NAME: "pull_request" });
    expect(pr.red).toBe(false);
    expect(pr.found).toHaveLength(1);
    expect(pr.found[0].severity).toBe("WARN");
    expect(pr.found[0].message).toContain("INHERITED: short on main too");

    // A push to main has no merge base: the reading on main is the first verdict.
    const push = protect1(root, { GITHUB_EVENT_NAME: "push" });
    expect(push.red).toBe(true);
    expect(push.found.map((f) => f.severity)).toEqual(["FAIL"]);

    // A merge base that cannot be taken fails the pull request as before.
    const unread = protect1(repo(false), { GITHUB_EVENT_NAME: "pull_request" });
    expect(unread.red).toBe(true);
    expect(unread.found[0].severity).toBe("FAIL");
    expect(unread.found[0].message).toContain("merge base could not be read");

    // No CI event at all (a local run) keeps the first verdict.
    expect(protect1(root, {}).red).toBe(true);
  }, 120_000);
});
