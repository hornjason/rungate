#!/usr/bin/env bun
/**
 * RELEASING.md steps 4b, 5 and 6 as one tested command (#5012).
 *
 *   bun scripts/release-step.ts 4b|5|6 --version X.Y.Z[-rc.N] [--issue N]
 *
 * `BRANCH` and `WT` are read from the environment, as step 1b sets them. Until
 * now each step was a `( set -euo pipefail ... )` block in the guide with
 * `X.Y.Z` and `<step-0 issue>` typed over by hand, and the 0.8.71-rc.0 cut
 * (#4992) re-typed all three into script files. A refusal in a block holds only
 * while the worker copies it, so the blocks live here, where a test runs them
 * with `gh` and `git` stubbed (`test/release-step.test.ts`).
 *
 * Every refusal reads `UNMEASURED` on stderr and exits 1, and means no tag:
 *
 *  - a missing or malformed `--version`, a missing `--issue` (steps 5 and 6),
 *    an unset `BRANCH` or `WT`, or a `WT` that is not a directory: refused
 *    before any `git` or `gh` call;
 *  - 4b: the branch's release-rehearsal.yml differs from main's, or no run on
 *    the head sha newer than the one recorded before the dispatch appears
 *    (#4313: an older run on the same sha must never be read as this one);
 *  - 5: no accepted-SHA marker, HEAD is not that SHA, uncommitted edits, or the
 *    release-guard preflight refuses.
 *
 * Step 6 ends on the exit code of `release-wait`, never on its comment's.
 * `RELEASE_STEP_POLL_MS` (default 10000) is the pause between polls for a run
 * that has not registered yet; tests set it to 0.
 */

import { spawnSync } from "child_process";
import { existsSync, readFileSync, rmSync, statSync } from "fs";
import { isAbsolute, resolve } from "path";

export const REFUSE_EXIT = 1;
export const REPO = "hornjason/rungate";
export const STEPS = ["4b", "5", "6"] as const;
export type Step = (typeof STEPS)[number];
const POLLS = 12;
const READINGS = /^(PUBLISHED|SPENT|NOT_PUBLISHED|NO_RUN|NO_OUTCOME|NOT_SERVED|UNMEASURED)/;

/** A refusal: printed as `UNMEASURED: <why>`, exit 1. */
export class Refused extends Error {
  constructor(why: string) {
    super(why);
  }
}

interface Out {
  status: number;
  stdout: string;
  stderr: string;
}

function sh(cmd: string, args: string[], cwd: string, passthrough = false): Out {
  const r = spawnSync(cmd, args, { cwd, encoding: "utf-8", stdio: passthrough ? ["ignore", "inherit", "inherit"] : "pipe" });
  return { status: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

/** `set -e`: a failing command ends the step with its own words. */
function must(cmd: string, args: string[], cwd: string, passthrough = false): string {
  const r = sh(cmd, args, cwd, passthrough);
  if (r.status !== 0) {
    throw new Refused(`\`${[cmd, ...args].join(" ")}\` exited ${r.status}${r.stderr ? `: ${r.stderr.trim()}` : ""}`);
  }
  return r.stdout.trim();
}

function pause(): void {
  const ms = Number(process.env.RELEASE_STEP_POLL_MS ?? 10000);
  if (ms > 0) Bun.sleepSync(ms);
}

function markerPath(wt: string): string {
  const p = must("git", ["rev-parse", "--git-path", "release-rehearsal-accepted"], wt);
  return isAbsolute(p) ? p : resolve(wt, p);
}

interface Ctx {
  branch: string;
  wt: string;
  version: string;
  issue: string;
}

/** Step 4b: dispatch the rehearsal on this commit, wait, and let the reader accept or refuse. */
export function step4b(c: Ctx): void {
  const { wt, branch, version } = c;
  rmSync(markerPath(wt), { force: true }); // first, so a 4b that stops before the reader leaves no earlier accepted SHA for step 5 (#4313)
  if (sh("git", ["diff", "--quiet"], wt).status !== 0) must("git", ["commit", "-am", `release: ${version}`], wt);
  must("git", ["push", "-u", "origin", branch], wt, true);
  must("git", ["fetch", "-q", "origin", "main"], wt);
  if (sh("git", ["diff", "--quiet", "origin/main", "--", ".github/workflows/release-rehearsal.yml"], wt).status !== 0) {
    throw new Refused("the branch's rehearsal differs from main's, which the guard checked: no tag");
  }
  /** `strict` is `set -e`: a failed or unreadable list ends the step. The poll passes false, as the old `|| RUN=""` did. */
  const runs = (limit: number, strict: boolean): { databaseId: number; headSha?: string }[] => {
    const r = sh("gh", ["run", "list", "--workflow", "release-rehearsal.yml", "--branch", branch, "--limit", String(limit), "--json", "databaseId,headSha"], wt);
    let v: unknown = null;
    if (r.status === 0) {
      try {
        v = JSON.parse(r.stdout);
      } catch {
        v = null;
      }
    }
    if (Array.isArray(v)) return v;
    if (strict) throw new Refused(`could not read the rehearsal runs before the dispatch (gh exited ${r.status}): no dispatch, no tag`);
    return [];
  };
  // the newest run before the dispatch (#4313): a run on this head sha that already exists is not the one dispatched.
  // Read strictly: a failed read taken as 0 would let the older run pass for the dispatched one.
  const before = Number(runs(1, true)[0]?.databaseId ?? 0) || 0;
  must("gh", ["workflow", "run", "release-rehearsal.yml", "--ref", branch], wt);
  const headSha = must("git", ["rev-parse", "HEAD"], wt);
  let run = "";
  for (let i = 0; i < POLLS && !run; i++) {
    const hit = runs(5, false).find((r) => r.headSha === headSha && Number(r.databaseId) > before);
    if (hit) run = String(hit.databaseId);
    else pause();
  }
  if (!run) throw new Refused(`no rehearsal run for ${headSha}: no tag`);
  // a red run exits 0 and the reader judges it; an unfinished one exits 1 and the reader refuses it
  sh("bun", ["scripts/release-wait.ts", "--run", run, "--wait-only"], wt, true);
  must("bun", ["scripts/release-rehearsal-read.ts", "--run", run, "--sha", headSha], wt, true); // non-zero unless it ACCEPTED
}

/** Step 5: tag the SHA step 4b accepted, only when HEAD is it, and push the tag. */
export function step5(c: Ctx): void {
  const { wt, version, issue } = c;
  const marker = markerPath(wt);
  const sha = existsSync(marker) ? readFileSync(marker, "utf-8").trim() : "";
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new Refused("step 4b accepted no commit: no tag");
  if (must("git", ["rev-parse", "HEAD"], wt) !== sha) throw new Refused("HEAD is not the SHA step 4b accepted: run 4b again, no tag");
  if (sh("git", ["diff", "--quiet", "HEAD"], wt).status !== 0) {
    throw new Refused("the worktree has uncommitted edits the guard would read: run 4b again, no tag");
  }
  must("git", ["fetch", "-q", "origin", "main", "--tags"], wt);
  // the guard release.yml runs after the push, read before it: a refusal exits here, no tag, no version spent
  must("bun", ["scripts/release-guard.ts", "--phase", "preflight", "--tag", `v${version}`], wt, true);
  must("git", ["tag", "-a", `v${version}`, "-m", `rungate ${version}`, sha], wt);
  must("git", ["push", "origin", `v${version}`], wt, true);
  rmSync(marker, { force: true }); // consumed: the next release must run 4b
  let url = "";
  for (let i = 0; i < POLLS && !url; i++) {
    // the tag's run takes a moment to exist, as 4b's does: find it by head sha
    const r = sh("gh", ["run", "list", "--workflow", "release.yml", "--branch", `v${version}`, "--limit", "5", "--json", "url,headSha"], wt);
    try {
      const hit = (JSON.parse(r.status === 0 ? r.stdout : "[]") as { url?: string; headSha?: string }[]).find((x) => x.headSha === sha);
      if (hit?.url) url = hit.url;
    } catch {
      /* unreadable: look again */
    }
    if (!url) pause();
  }
  const body = `Tagged v${version} at ${sha}; release run ${url || "not yet visible: step 6 looks again"}`;
  if (sh("gh", ["issue", "comment", issue, "-R", REPO, "--body", body], wt).status !== 0) {
    console.log("WARN: the tag is pushed but the comment was not posted: post it by hand, and do not re-run step 5");
  }
}

/** Step 6: wait for the release run and the registry; post the reading; end on the reading's exit code. */
export function step6(c: Ctx): number {
  const { wt, version, issue } = c;
  const r = sh("bun", ["scripts/release-wait.ts", "--version", version], wt);
  const out = (r.stdout + r.stderr).replace(/\n$/, "");
  console.log(out);
  const reading = out.split("\n").find((l) => READINGS.test(l)) ?? "no reading printed";
  if (sh("gh", ["issue", "comment", issue, "-R", REPO, "--body", `release-wait v${version}: ${reading}`], wt).status !== 0) {
    console.log("WARN: the reading is not posted on the issue: post it by hand");
  }
  return r.status; // the reading's own exit code, never the comment's
}

/** Everything that can be refused is refused here, before any git or gh call. */
export function parse(argv: string[], env: Record<string, string | undefined>): { step: Step; ctx: Ctx } {
  const step = argv[0];
  if (!STEPS.includes(step as Step)) throw new Refused(`usage: release-step.ts 4b|5|6 --version X.Y.Z --issue N (got ${JSON.stringify(step ?? "")})`);
  const flag = (n: string): string => {
    const i = argv.indexOf(`--${n}`);
    return i === -1 ? "" : (argv[i + 1] ?? "");
  };
  const version = flag("version");
  if (!/^\d+\.\d+\.\d+(-rc\.\d+)?$/.test(version)) throw new Refused(`--version X.Y.Z (or X.Y.Z-rc.N) is required, got ${JSON.stringify(version)}`);
  const issue = flag("issue");
  if (step !== "4b" && !/^\d+$/.test(issue)) throw new Refused(`--issue N (the step-0 release issue) is required for step ${step}, got ${JSON.stringify(issue)}`);
  const branch = env.BRANCH ?? "";
  const wt = env.WT ?? "";
  if (!branch) throw new Refused("BRANCH is unset: set it as step 1b says");
  if (!wt) throw new Refused("WT is unset: set it as step 1b says");
  if (!isAbsolute(wt) || !existsSync(wt) || !statSync(wt).isDirectory()) throw new Refused(`WT is not an absolute path to a directory: ${wt}`);
  return { step: step as Step, ctx: { branch, wt, version, issue } };
}

export function main(argv: string[], env: Record<string, string | undefined> = process.env): number {
  try {
    const { step, ctx } = parse(argv, env);
    if (step === "4b") step4b(ctx);
    else if (step === "5") step5(ctx);
    else return step6(ctx);
    return 0;
  } catch (e) {
    if (e instanceof Refused) {
      console.error(`UNMEASURED: ${e.message}`);
      return REFUSE_EXIT;
    }
    throw e;
  }
}

if (import.meta.main) process.exit(main(Bun.argv.slice(2)));
