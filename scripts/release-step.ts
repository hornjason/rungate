#!/usr/bin/env bun
/**
 * RELEASING.md steps 2, 4, 4b, 5, 6, 8 and 9 as one tested command (#5012, #5026, #5045, #5065, #5076).
 *
 *   bun scripts/release-step.ts 2|4|4b|5|6|8|9 --version X.Y.Z[-rc.N] [--issue N] [--review FILE] [--pr N] [--resume COMMIT]
 *
 * `BRANCH` and `WT` are read from the environment, as step 1b sets them. Until
 * now each step was a `( set -euo pipefail ... )` block in the guide with
 * `X.Y.Z` and `<step-0 issue>` typed over by hand, and the 0.8.71-rc.0 cut
 * (#4992) re-typed all three into script files. A refusal in a block holds only
 * while the worker copies it, so the blocks live here, where a test runs them
 * with `gh` and `git` stubbed (`test/release-step.test.ts`).
 *
 * Every refusal reads `UNMEASURED` on stderr and exits 1, and means nothing was done (no tag, no merge):
 *
 *  - 2 (needs no `--issue`): cuts BRANCH at the base `cutBase` names (a candidate: origin/main, or `--resume <commit>` when that is an
 *    ancestor of origin/main; a final: its newest `vX.Y.Z-rc.N` tag, never `--resume`) and installs. It ignores any base variable
 *    in the environment. WT absent: a lone cutter, `worktree add` from the checkout it runs in. WT a linked worktree: a lane worker's;
 *    a candidate with no `--resume` cuts no branch and wants WT clean, on BRANCH and level with origin/main. Refused: WT dirty, on
 *    main or the shared checkout, BRANCH already exists, `--resume` off main or on a final, a final with no candidate tag;
 *  - 4: the census (census-routing's one `bun test` line, run with a JUnit report) fails a case the guide does not
 *    expect (only the 2 distribution-standing cases, and a final's currency case), census-routing prints no
 *    line, the report is missing or empty, a file did not load, or the rehearsal's own read of
 *    project-state-currency is red (the refusal carries the SHORT instruction: `Blocked:`, the DA entry, and step 2 with `--resume`);
 *  - a missing or malformed `--version`, a missing `--issue` (steps 5, 6 and 8) or `--pr` (step 9),
 *    an unset `BRANCH` or `WT`, or a `WT` that is not a directory: refused
 *    before any `git` or `gh` call;
 *  - 4b: the branch's release-rehearsal.yml differs from main's, or no run on
 *    the head sha newer than the one recorded before the dispatch appears
 *    (#4313: an older run on the same sha must never be read as this one);
 *  - 5: no accepted-SHA marker, HEAD is not that SHA, uncommitted edits, or the
 *    release-guard preflight refuses;
 *  - 8: closing-references would refuse the body this step wrote (the same two readers, run before
 *    the PR opens), or the step-0 issue is unreadable or not titled `Release X.Y.Z: ...`. Refused
 *    before any git or gh call: a missing or empty `--review` file.
 *  - 9 (needs `--pr N`, not `--issue`): the pull request is not titled `chore(release): <version> — ...`, is not OPEN, or its `test`
 *    check on the head is not SUCCESS; on DIRTY or BEHIND the tag `v<version>` is not on origin (nothing merged), or main merges in and is pushed
 *    (exit 1: run 9 again once `test` passes there), or the merge conflicts (aborted, the files named, nothing pushed); an open thread the
 *    worker account did not reply on (each named; the answered ones are resolved first). The merge is `--merge` for a candidate and
 *    `--squash` for a final, pinned with `verify-merge-ref --by-hand`; the command never passes `--auto`.
 *
 * Step 6 ends on the exit code of `release-wait`, never on its comment's.
 * `RELEASE_STEP_POLL_MS` (default 10000) is the pause between polls for a run
 * that has not registered yet; tests set it to 0.
 */

import { spawnSync } from "child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { isAbsolute, join, resolve } from "path";

export const REFUSE_EXIT = 1;
export const REPO = "hornjason/rungate";
export const STEPS = ["2", "4", "4b", "5", "6", "8", "9"] as const;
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
  review: string;
  pr: string;
  resume: string;
}

const isCandidate = (version: string): boolean => version.includes("-rc.");

/**
 * Step 2's one rule: the commit a cut branches from, written once (#5076).
 *  - a candidate: origin/main, or `--resume <commit>` when that commit is an ancestor of origin/main (step 4's DA entry, #4999);
 *  - a final: the newest `vX.Y.Z-rc.N` tag by N as a number, and never `--resume`.
 * `tags` are the tag names on origin; `onMain` says whether a commit is an ancestor of origin/main. Nothing reads the environment.
 */
export function cutBase(version: string, resume: string, tags: string[], onMain: (commit: string) => boolean): string {
  if (isCandidate(version)) {
    if (!resume) return "origin/main";
    if (!onMain(resume)) throw new Refused(`--resume ${resume} is not an ancestor of origin/main: a candidate resumes from a commit that has merged`);
    return resume;
  }
  if (resume) throw new Refused("--resume is for a candidate: a final's base is its last candidate's tag, never a DA entry's commit");
  const re = new RegExp(`^v${version.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}-rc\\.(\\d+)$`);
  const newest = tags.map((t) => ({ t, n: Number(re.exec(t)?.[1]) })).filter((x) => Number.isInteger(x.n)).sort((a, b) => b.n - a.n)[0];
  if (!newest) throw new Refused(`no v${version}-rc.N tag on origin: a final is cut at its soaked candidate's tag, so cut and soak a candidate first`);
  return `refs/tags/${newest.t}`;
}

/** Step 2: cut BRANCH at `cutBase`, in WT, and install. WT absent: a lone cutter, made from the checkout this runs in; WT a linked worktree: a lane worker's own. */
export function step2(c: Ctx): void {
  const { wt, branch, version, resume } = c;
  const lane = existsSync(wt);
  let repo: string;
  if (lane) {
    repo = wt;
    if (realpathSync(must("git", ["rev-parse", "--show-toplevel"], wt)) !== realpathSync(wt)) throw new Refused(`WT is not a worktree root: ${wt}`);
    if (must("git", ["rev-parse", "--absolute-git-dir"], wt) === must("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], wt)) {
      throw new Refused(`WT ${wt} is the shared checkout, not a linked worktree: a lane worker cuts in the worktree it was dispatched in`);
    }
    if (must("git", ["branch", "--show-current"], wt) === "main") throw new Refused("WT is on main: a cut never starts there");
    if (must("git", ["status", "--porcelain"], wt)) throw new Refused("WT has uncommitted edits: commit or discard them first (a switch carries them onto the release branch)");
  } else {
    repo = must("git", ["rev-parse", "--show-toplevel"], process.cwd());
  }
  const level = lane && isCandidate(version) && !resume; // a lane worker's candidate stays on its own branch
  if (level) {
    if (must("git", ["branch", "--show-current"], wt) !== branch) throw new Refused(`WT is not on BRANCH ${branch}: a lane worker's candidate stays on the branch it was dispatched on`);
  } else if (sh("git", ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], repo).status === 0) {
    throw new Refused(`BRANCH ${branch} already exists: set a new BRANCH name (never delete or force-push the old one)`);
  }
  must("git", ["fetch", "-q", "origin", "--tags"], repo);
  const listed = must("git", ["ls-remote", "--tags", "--refs", "origin"], repo)
    .split("\n")
    .map((l) => l.split("\t")[1]?.replace(/^refs\/tags\//, "") ?? "")
    .filter(Boolean);
  let commit = "";
  if (resume) {
    const r = sh("git", ["rev-parse", "--verify", "--quiet", `${resume}^{commit}`], repo);
    if (r.status !== 0) throw new Refused(`--resume ${resume} is not a commit in this repository (after fetching origin)`);
    commit = r.stdout.trim();
  }
  const base = cutBase(version, commit, listed, (sha) => sh("git", ["merge-base", "--is-ancestor", sha, "origin/main"], repo).status === 0);
  console.log(`cutting at ${base} (${must("git", ["rev-parse", "--short", `${base}^{commit}`], repo)})`);
  if (level) {
    if (must("git", ["merge-base", "HEAD", "origin/main"], wt) !== must("git", ["rev-parse", "origin/main"], wt)) {
      throw new Refused("WT's branch is behind origin/main (something merged since dispatch): `git merge origin/main`, then run step 2 again");
    }
  } else if (lane) {
    must("git", ["switch", "--no-track", "-c", branch, base], wt);
  } else {
    must("git", ["worktree", "add", "-b", branch, wt, base], repo);
  }
  must("bun", ["install", "--frozen-lockfile"], wt, true);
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

/** The cases step 4 expects red (file, test name): the guide's "no release run for it in flight" pair, which clear once the tag's release.yml run starts (#1266). */
const EXPECTED_RED: readonly { file: string; name: string }[] = [
  { file: "test/distribution-standing.test.ts", name: "the live tree has no distribution violations" },
  { file: "test/distribution-standing.test.ts", name: "the live tree's version is one a consumer can obtain, or is being published now" },
];
/** A final's laptop census can fail this third case: it reads origin/main, where the soak's merges post-date the tree's newest session. A candidate gets no such pass. */
const CURRENCY_FILE = "test/project-state-currency.test.ts";
const CURRENCY_RED = { file: CURRENCY_FILE, name: "no PR has landed since the last recorded session" };
const RELEASE_REHEARSAL_WORKFLOW = "Release rehearsal";

const SHORT_HEAD =
  `the rehearsal's own reading of ${CURRENCY_FILE} is red, so step 4b's reader would refuse the run. ` +
  "It reads SHORT when project-state.json's newest session predates PRs merged since; project-state.json is DA-owned (CLAUDE.md, #296), so a release worker cannot clear it. " +
  "Post `Blocked:` on the release issue naming the DA session entry it needs, and stop before 4b. ";
const SHORT_DISCARD =
  "The stopped cut pushed nothing: discard it first (cutting alone, `git worktree remove --force \"$WT\"` and `git branch -D \"$BRANCH\"`; a lane worker reads `git diff`, runs `git restore .` to drop step 3's uncommitted edits, and sets a new BRANCH name, since the old one exists and step 2 refuses an existing BRANCH)";

const SHORT_CANDIDATE =
  "Once that entry merges, the cut's base is the entry's merge commit, not main's tip, so a later merge cannot turn the rehearsal red: restart at step 2 with `release-step.ts 2 --version X.Y.Z-rc.N --resume <the entry's merge commit>`. ";
/** A final's base is its candidate's tag (step 2 reads it), never a DA entry's commit, so it is not told to move it. */
const SHORT_FINAL =
  "A final's base stays the soaked candidate's tag, which step 2 reads: do not restart it from the DA entry's commit (`--resume` refuses a final). Wait for the entry, then ask the helm how the final proceeds. ";
function shortText(isFinal: boolean): string {
  return SHORT_HEAD + (isFinal ? SHORT_FINAL : SHORT_CANDIDATE) + SHORT_DISCARD;
}

function xmlText(s: string): string {
  return s.replace(/&quot;/g, '"').replace(/&apos;|&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
}

/** bun's summary line ` N fail` or ` N error(s)`, read line by line (a character walk, no backtracking), or null when there is none. */
function summaryCount(text: string, word: "fail" | "error"): number | null {
  let found: number | null = null;
  // the LAST match: bun prints its summary after everything a test logged, so a test's own ` 0 errors` line cannot stand in for it
  for (const raw of text.split("\n")) {
    const l = raw.trim();
    const sp = l.indexOf(" ");
    if (sp < 1 || !/^\d+$/.test(l.slice(0, sp))) continue;
    const rest = l.slice(sp + 1);
    if (rest === word || rest === `${word}s`) found = Number(l.slice(0, sp));
  }
  return found;
}

/** Every failing case in a bun JUnit report, or null when the report holds no case at all (empty, truncated or not a report). */
function junitFailures(xml: string): { file: string; name: string }[] | null {
  if (!/<testsuites\b/.test(xml)) return null;
  const failed: { file: string; name: string }[] = [];
  let cases = 0;
  for (const m of xml.matchAll(/<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g)) {
    cases++;
    if (!/<(failure|error)\b/.test(m[2] ?? "")) continue;
    failed.push({ file: xmlText(/\bfile="([^"]*)"/.exec(m[1])?.[1] ?? ""), name: xmlText(/\bname="([^"]*)"/.exec(m[1])?.[1] ?? "") });
  }
  return cases === 0 ? null : failed;
}

/**
 * Step 4: the census, run as the guide means it. Takes the one `bun test` line census-routing prints, runs it with a JUnit
 * report, and accepts only the red the guide names; then reads project-state currency as the rehearsal reads it (#5045).
 */
export function step4(c: Ctx): void {
  const { wt, version } = c;
  const isFinal = !version.includes("-rc.");
  const census = sh("bun", ["scripts/census-routing.ts"], wt);
  if (census.status !== 0) throw new Refused(`\`bun scripts/census-routing.ts\` exited ${census.status}${census.stderr ? `: ${census.stderr.trim()}` : ""}: no census, no tag`);
  // census-routing exits 0 with `census-routing: UNMEASURED — ...` on stderr when its emitter decision left a node unread: the routed subset is then short, never a clean census
  const unmeasured = (census.stderr ?? "").split("\n").filter((l) => l.includes("census-routing: UNMEASURED"));
  if (unmeasured.length > 0) throw new Refused(`census-routing could not read part of the diff, so its test line may be short:\n${unmeasured.join("\n")}\nnot a clean census, no tag`);
  const line = census.stdout.split("\n").map((l) => l.trim()).filter((l) => /^bun test\s+\S/.test(l)).pop();
  if (!line) throw new Refused("census-routing printed no `bun test <files>` line, so nothing was run: no census, no tag");
  const dir = mkdtempSync(join(tmpdir(), "release-census-"));
  try {
    const report = join(dir, "census.xml");
    const env = { ...process.env };
    delete env.GITHUB_WORKFLOW; // the laptop census: the rehearsal's workflow name is only for the read below
    const argv = line.split(/\s+/).slice(2);
    const ran = spawnSync("bun", ["test", ...argv, "--reporter=junit", `--reporter-outfile=${report}`], { cwd: wt, encoding: "utf-8", maxBuffer: 1 << 28, env });
    process.stdout.write(ran.stdout ?? "");
    process.stderr.write(ran.stderr ?? "");
    const said = `${ran.stdout ?? ""}\n${ran.stderr ?? ""}`;
    let xml = "";
    try {
      xml = readFileSync(report, "utf-8");
    } catch {
      /* refused below */
    }
    const failed = junitFailures(xml);
    if (failed === null) throw new Refused(`the census's JUnit report is missing, empty or unreadable (\`${line}\` exited ${ran.status ?? "by signal"}): it never reads as clean, no tag`);
    const expected = [...EXPECTED_RED, ...(isFinal ? [CURRENCY_RED] : [])];
    const same = (a: { file: string; name: string }, b: { file: string; name: string }) => a.name === b.name && (a.file === b.file || a.file.endsWith(`/${b.file}`));
    const others = failed.filter((f) => !expected.some((e) => same(f, e)));
    if (others.length > 0) {
      // a candidate failing only the currency case is the stale DA-owned session date (#4702): a worker cannot fix that file, so it reads the SHORT instruction
      const onlyCurrency = !isFinal && others.every((f) => same(f, CURRENCY_RED));
      throw new Refused(`the census fails ${others.length} case(s) the guide does not expect: stop and fix them before tagging:\n${others.map((f) => `  ${f.file}: ${f.name}`).join("\n")}${isFinal ? "" : `\n(only a final's census may fail ${CURRENCY_FILE}'s "${CURRENCY_RED.name}")`}${onlyCurrency ? `\n${shortText(false)}` : ""}`);
    }
    // a file that fails to load is an error outside any case: bun counts it in its summary, never in the report
    const errors = summaryCount(said, "error") ?? 0;
    if (errors > 0) throw new Refused(`\`${line}\` reports ${errors} error(s) outside any test case (a file that did not load): not a clean census, no tag`);
    const count = summaryCount(said, "fail") ?? failed.length;
    if (count !== failed.length) throw new Refused(`bun counted ${count} failing case(s) and the report names ${failed.length}: the report is not the run, no tag`);
    if ((ran.status ?? 1) !== 0 && failed.length === 0) throw new Refused(`\`${line}\` exited ${ran.status ?? "by signal"} with no failing case in its report: not a clean census, no tag`);
    const accepted = failed.map((f) => `${f.file}: ${f.name}`);
    const readReport = join(dir, "currency.xml");
    const read = spawnSync("bun", ["test", CURRENCY_FILE, "--reporter=junit", `--reporter-outfile=${readReport}`], { cwd: wt, encoding: "utf-8", env: { ...process.env, GITHUB_WORKFLOW: RELEASE_REHEARSAL_WORKFLOW } });
    const readOut = `${read.stdout ?? ""}\n${read.stderr ?? ""}`;
    if (read.status !== 0) {
      const tail = readOut.trim().split("\n").slice(-12).join("\n");
      throw new Refused(`${shortText(isFinal)}\n${tail}`);
    }
    // an exit 0 is not the case having run: a renamed or removed case exits 0 too, so the case itself must be in the report, passing
    let readXml = "";
    try {
      readXml = readFileSync(readReport, "utf-8");
    } catch {
      /* refused below */
    }
    const readCases = [...readXml.matchAll(/<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g)].filter((m) => xmlText(/\bname="([^"]*)"/.exec(m[1])?.[1] ?? "") === CURRENCY_RED.name && !/<(failure|error|skipped)\b/.test(m[2] ?? ""));
    if (readCases.length === 0) {
      throw new Refused(`${CURRENCY_FILE} exited 0 but its "${CURRENCY_RED.name}" case did not pass in the output (renamed, removed or skipped): the currency was not read, no tag`);
    }
    console.log(`step 4: accepted ${accepted.length} expected failing case(s)${accepted.length ? `: ${accepted.join("; ")}` : ""}; ${CURRENCY_FILE} reads green as the rehearsal reads it`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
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

/**
 * What the closing-references check would refuse this release PR for, read before it is open (#5026):
 * the same two readers `scripts/audit-closing-references.ts` calls, on the body and title written here.
 * Each refusal is the reader's own text. Loaded with `require`, so the script's one static-import rule
 * (none from a sibling, see the test) holds for the steps that need no reader.
 */
function readersRefuse(wt: string, isFinal: boolean, issueNo: number, issue: { title: string; state: string; body: string }, title: string, body: string, paths: string[]): string[] {
  const evidence = require("../lib/pre-pr-evidence.ts") as typeof import("../lib/pre-pr-evidence");
  const audit = require("../lib/closing-reference-audit.ts") as typeof import("../lib/closing-reference-audit");
  const closedIssues = isFinal ? [{ number: issueNo, body: issue.body }] : [];
  const evidenceRefusals = evidence.prePrEvidenceRefusals({ body, changedPaths: paths, author: null, testCommand: null, filesTotal: paths.length, closedIssues });
  if (evidenceRefusals.length > 0) return evidenceRefusals;
  const criteria = audit.closingCriteria(wt);
  if (criteria === null) return [`the spec sweep of ${wt}/specs could not be taken, so no closed issue's criteria can be read`];
  const linked = new Map(isFinal ? [[issueNo, { title: issue.title, body: issue.body }]] : []);
  const refs = isFinal ? [] : [{ issue: issueNo, state: issue.state.toLowerCase(), title: issue.title }];
  const failure = audit.closingRequirement(paths, null, linked, criteria, body, isFinal ? 1 : 0, REPO, "re-run this step", title, refs);
  return failure === null ? [] : [audit.closingRequirementMessage(failure, 0).replace("PR #0", "this release PR")];
}

/**
 * Step 8: write the release PR's body, read it as closing-references will, and only then open the PR.
 * A candidate says `Refs #N` and a final `Fixes #N`; the `## Pre-PR review` section is the `--review` file as written.
 */
export function step8(c: Ctx): void {
  const { wt, branch, version, issue, review } = c;
  const raw = must("gh", ["issue", "view", issue, "-R", REPO, "--json", "title,state,body"], wt);
  let read: { title?: unknown; state?: unknown; body?: unknown } = {};
  try {
    read = JSON.parse(raw);
  } catch {
    /* refused below */
  }
  if (typeof read.title !== "string" || typeof read.state !== "string" || typeof read.body !== "string") {
    throw new Refused(`could not read issue #${issue} (title, state, body): no pull request`);
  }
  const what = /^Release\s+v?(\d+\.\d+\.\d+)(?:-rc\.\d+)?:\s*(\S.*)$/.exec(read.title.trim());
  if (!what) throw new Refused(`issue #${issue} is titled ${JSON.stringify(read.title)}, not "Release X.Y.Z: <what it ships>": no pull request`);
  const base = (v: string) => v.replace(/-rc\.\d+$/, "");
  if (base(version) !== what[1]) throw new Refused(`--version ${version} is not the release issue #${issue} names (${JSON.stringify(read.title)}): no pull request`);
  const title = `chore(release): ${version} — ${what[2]}`;
  const isFinal = !version.includes("-rc.");
  // A closing keyword in the review text is linked by GitHub and read by closing-references, but the readers below are given only the step-0 issue (#5026 review round 2).
  const keyword = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\b:?[ \t]+(?:[\w.-]+\/[\w.-]+)?#\d+/i.exec(review);
  if (keyword) throw new Refused(`the --review text holds a closing reference (${JSON.stringify(keyword[0])}), which GitHub would link and closing-references would judge: reword it without the keyword (say "addressed", or write the number without "#"): no pull request`);
  const body = `${isFinal ? "Fixes" : "Refs"} #${issue}\n\n## Pre-PR review\n\n${review.trimEnd()}\n`;
  must("git", ["fetch", "-q", "origin", "main"], wt);
  const paths = must("git", ["diff", "--name-only", "origin/main...HEAD"], wt).split("\n").filter(Boolean);
  const refusals = readersRefuse(wt, isFinal, Number(issue), { title: read.title, state: read.state, body: read.body }, title, body, paths);
  if (refusals.length > 0) throw new Refused(`closing-references would refuse this body, so no pull request is open:\n${refusals.join("\n")}`);
  const dir = mkdtempSync(join(tmpdir(), "release-pr-"));
  try {
    const file = join(dir, "body.md");
    writeFileSync(file, body);
    must("gh", ["pr", "create", "-R", REPO, "--head", branch, "--label", "ai-review-override", "--title", title, "--body-file", file], wt, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

interface Thread {
  id: string;
  isResolved: boolean;
  comments: { nodes: { author?: { login?: string } | null }[] };
}

const THREADS_QUERY =
  "query($n:Int!,$o:String!,$r:String!){repository(owner:$o,name:$r){pullRequest(number:$n){reviewThreads(first:100){pageInfo{hasNextPage} nodes{id isResolved comments(first:100){nodes{author{login}}}}}}}}";

/** Parse a gh JSON reading, or null when it is not JSON. */
function json(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * Step 9: merge the release PR by hand, as the guide's block did (#2393, #4319, #4614), but with each stop a refusal:
 * the title names this release, `test` reads SUCCESS on the head, a DIRTY or BEHIND branch takes main (a merge, once
 * the tag is on origin) and waits for `test` again, every thread the worker replied on is resolved and any other open
 * thread stops the merge, and the pin is `--by-hand`. The mode comes from `--version`; `--auto` is never passed.
 */
export function step9(c: Ctx): void {
  const { wt, branch, version, pr } = c;
  const isFinal = !version.includes("-rc.");
  const [owner, name] = REPO.split("/");
  const raw = must("gh", ["pr", "view", pr, "-R", REPO, "--json", "title,state,headRefOid,mergeStateStatus,statusCheckRollup"], wt);
  const read = (json(raw) ?? {}) as { title?: unknown; state?: unknown; headRefOid?: unknown; mergeStateStatus?: unknown; statusCheckRollup?: unknown };
  if (typeof read.title !== "string" || typeof read.state !== "string" || typeof read.headRefOid !== "string" || !Array.isArray(read.statusCheckRollup)) {
    throw new Refused(`could not read pull request #${pr} (title, state, head, checks): nothing merged`);
  }
  const head = read.headRefOid;
  const prefix = `chore(release): ${version} — `;
  if (!read.title.startsWith(prefix) || !read.title.slice(prefix.length).trim()) {
    throw new Refused(`pull request #${pr} is titled ${JSON.stringify(read.title)}, not "chore(release): ${version} — <what it ships>": it is not this release's, nothing merged`);
  }
  if (read.state !== "OPEN") throw new Refused(`pull request #${pr} is ${read.state}, not OPEN: nothing merged`);
  const tests = (read.statusCheckRollup as { name?: string; context?: string; conclusion?: string; state?: string }[]).filter((x) => (x.name ?? x.context) === "test");
  const verdicts = tests.map((x) => x.conclusion || x.state || "PENDING");
  if (verdicts.length === 0 || verdicts.some((v) => v !== "SUCCESS")) {
    throw new Refused(`the \`test\` check on ${head} reads ${verdicts.length === 0 ? "absent" : verdicts.join(", ")}, not SUCCESS: wait for it (or fix it), then run step 9 again; nothing merged`);
  }
  if (read.mergeStateStatus === "DIRTY" || read.mergeStateStatus === "BEHIND") {
    // "a final must never merge main" holds before the tag; after it, a merge changes nothing released (#4614)
    const tag = must("git", ["ls-remote", "--tags", "origin", `refs/tags/v${version}`], wt);
    if (!tag) throw new Refused(`pull request #${pr} reads ${read.mergeStateStatus} but v${version} is not on origin: a release never merges main before its tag, nothing merged`);
    if (must("git", ["rev-parse", "--abbrev-ref", "HEAD"], wt) !== branch) throw new Refused(`WT is not on ${branch}: nothing merged`);
    if (must("git", ["rev-parse", "HEAD"], wt) !== head) throw new Refused(`WT's HEAD is not the pull request's head ${head}: pull or push first, nothing merged`);
    must("git", ["fetch", "-q", "origin", "main"], wt);
    const merged = sh("git", ["merge", "--no-edit", "origin/main"], wt);
    if (merged.status !== 0) {
      const files = sh("git", ["diff", "--name-only", "--diff-filter=U"], wt).stdout.split("\n").filter(Boolean);
      sh("git", ["merge", "--abort"], wt);
      throw new Refused(
        `merging origin/main into ${branch} conflicts in ${files.length ? files.join(", ") : "(files not read)"}; the merge is aborted and nothing is pushed. Resolve it by hand: on SUCCESS.md keep the final's standing line and main's text everywhere else, then \`git commit\`, \`git push\`, and run step 9 again once \`test\` passes`,
      );
    }
    must("git", ["push", "origin", branch], wt, true);
    throw new Refused(`origin/main is merged into ${branch} at ${must("git", ["rev-parse", "HEAD"], wt)} (the pull request read ${read.mergeStateStatus}): wait for \`test\` to pass on that head, then run step 9 again; nothing merged`);
  }
  // Threads (#4319): `required_conversation_resolution` is on, so an answered thread left open keeps the PR BLOCKED with every check green
  const me = must("gh", ["api", "user", "-q", ".login"], wt);
  const g = json(must("gh", ["api", "graphql", "-F", `n=${pr}`, "-f", `o=${owner}`, "-f", `r=${name}`, "-f", `query=${THREADS_QUERY}`], wt)) as {
    data?: { repository?: { pullRequest?: { reviewThreads?: { pageInfo?: { hasNextPage?: boolean }; nodes?: Thread[] } } } };
  } | null;
  const threads = g?.data?.repository?.pullRequest?.reviewThreads;
  if (!threads || !Array.isArray(threads.nodes)) throw new Refused(`could not read the review threads of #${pr}: nothing merged`);
  if (threads.pageInfo?.hasNextPage) throw new Refused(`#${pr} has more than 100 review threads, more than this step reads: resolve them by hand, nothing merged`);
  const open = threads.nodes.filter((t) => !t.isResolved);
  const answered = (t: Thread) => t.comments.nodes.slice(1).some((cm) => cm.author?.login === me);
  for (const t of open.filter(answered)) {
    must("gh", ["api", "graphql", "-f", `id=${t.id}`, "-f", "query=mutation($id:ID!){resolveReviewThread(input:{threadId:$id}){thread{isResolved}}}"], wt);
  }
  const left = open.filter((t) => !answered(t));
  if (left.length > 0) throw new Refused(`UNANSWERED thread(s), not merging: ${left.map((t) => t.id).join(" ")}. Answer each on the pull request first; an unanswered thread is never resolved here`);
  const sha = must("bun", ["scripts/verify-merge-ref.ts", "--pr", pr, "--by-hand"], wt);
  if (!sha) throw new Refused("verify-merge-ref --by-hand printed no head to pin: nothing merged");
  must("gh", ["pr", "merge", pr, "-R", REPO, isFinal ? "--squash" : "--merge", "--match-head-commit", sha], wt, true);
  must("bun", ["scripts/verify-merge-ref.ts", "--pr", pr, "--after-merge"], wt, true);
}

/** The branch and root of the linked worktree `cwd` sits in, read from the files git keeps (no git call); null for the shared checkout, a main branch, a detached HEAD or no repository. */
function linkedWorktree(cwd: string): { branch: string; root: string } | null {
  try {
    let dir = realpathSync(cwd);
    for (;;) {
      const dotGit = join(dir, ".git");
      if (existsSync(dotGit)) {
        if (!statSync(dotGit).isFile()) return null;
        const gitdir = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, "utf-8"))?.[1]?.trim();
        if (!gitdir || !/[\\/]worktrees[\\/]/.test(gitdir)) return null; // a submodule's .git file points under modules/
        const head = /^ref: refs\/heads\/(.+)$/m.exec(readFileSync(join(resolve(dir, gitdir), "HEAD"), "utf-8"))?.[1]?.trim();
        return head && head !== "main" ? { branch: head, root: dir } : null;
      }
      const up = resolve(dir, "..");
      if (up === dir) return null;
      dir = up;
    }
  } catch {
    return null;
  }
}

/** One refusal for every unset variable, with the line that sets them: a fresh shell per command drops both after step 1b. */
function unsetRefusal(unset: string[], cwd: string, version: string): string {
  const here = linkedWorktree(cwd);
  const quote = (s: string): string => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);
  // a final keeps rg/release-<XYZ>, never the lane's w/ branch (RELEASING.md step 1b); a candidate takes the worktree's own branch
  const finalBranch = `rg/release-${version.replace(/[^0-9a-z]/gi, "")}`;
  const branch = /-rc\.\d+$/.test(version) ? (here ? quote(here.branch) : "<name>") : finalBranch;
  const sets: Record<string, string> = { BRANCH: `BRANCH=${branch}`, WT: `WT=${here ? quote(here.root) : "<absolute worktree path>"}` };
  // only the unset ones: pasting the line must never overwrite a variable that is already set
  const line = `${unset.map((n) => sets[n]).join("; ")}; export ${unset.join(" ")}`;
  return `${unset.map((n) => `${n} is unset`).join(" and ")}: set ${unset.length > 1 ? "them" : "it"} as step 1b says. A fresh shell per command drops both, so set both at the top of every step: ${line}`;
}

/** Everything that can be refused is refused here, before any git or gh call. */
export function parse(argv: string[], env: Record<string, string | undefined>): { step: Step; ctx: Ctx } {
  const step = argv[0];
  if (!STEPS.includes(step as Step)) throw new Refused(`usage: release-step.ts 2|4|4b|5|6|8|9 --version X.Y.Z --issue N [--review FILE] [--pr N] [--resume COMMIT] (got ${JSON.stringify(step ?? "")})`);
  const flag = (n: string): string => {
    const i = argv.indexOf(`--${n}`);
    return i === -1 ? "" : (argv[i + 1] ?? "");
  };
  const version = flag("version");
  if (!/^\d+\.\d+\.\d+(-rc\.\d+)?$/.test(version)) throw new Refused(`--version X.Y.Z (or X.Y.Z-rc.N) is required, got ${JSON.stringify(version)}`);
  const issue = flag("issue");
  if (step !== "2" && step !== "4" && step !== "4b" && step !== "9" && !/^\d+$/.test(issue)) throw new Refused(`--issue N (the step-0 release issue) is required for step ${step}, got ${JSON.stringify(issue)}`);
  const pr = flag("pr");
  if (step === "9" && !/^\d+$/.test(pr)) throw new Refused(`--pr N (the release pull request) is required for step 9, got ${JSON.stringify(pr)}`);
  let review = "";
  if (step === "8") {
    const file = flag("review");
    if (!file) throw new Refused("--review FILE (the text of the `## Pre-PR review` section) is required for step 8");
    try {
      review = readFileSync(file, "utf-8");
    } catch (e) {
      throw new Refused(`--review ${JSON.stringify(file)} could not be read: ${(e as Error).message}`);
    }
    if (!review.trim()) throw new Refused(`--review ${JSON.stringify(file)} is empty: the section holds what the fresh-context review read and found`);
  }
  const resume = flag("resume");
  if (argv.includes("--resume") && step !== "2") throw new Refused(`--resume is for step 2 only, got it for step ${step}`);
  if (step === "2" && argv.includes("--resume") && !/^[0-9a-f]{7,40}$/i.test(resume)) throw new Refused(`--resume COMMIT (7 to 40 hex digits) is the DA entry's merge commit, got ${JSON.stringify(resume)}`);
  const branch = env.BRANCH ?? "";
  const wt = env.WT ?? "";
  const unset = [!branch && "BRANCH", !wt && "WT"].filter(Boolean) as string[];
  if (unset.length) throw new Refused(unsetRefusal(unset, process.cwd(), version));
  // step 2 makes WT when it is not there (a lone cutter); every other step needs it
  if (!isAbsolute(wt) || (existsSync(wt) ? !statSync(wt).isDirectory() : step !== "2")) throw new Refused(`WT is not an absolute path to a directory: ${wt}`);
  return { step: step as Step, ctx: { branch, wt, version, issue, review, pr, resume } };
}

export function main(argv: string[], env: Record<string, string | undefined> = process.env): number {
  try {
    const { step, ctx } = parse(argv, env);
    if (step === "2") step2(ctx);
    else if (step === "4") step4(ctx);
    else if (step === "4b") step4b(ctx);
    else if (step === "5") step5(ctx);
    else if (step === "8") step8(ctx);
    else if (step === "9") step9(ctx);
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
