#!/usr/bin/env bun
/**
 * Take the plan's live-board readings as one reading and record it on one
 * tracker issue (ADR-042 Decisions 2 and 3, #3511). Run by
 * `.github/workflows/board-live-readings.yml`; `lib/board-live-readings.ts`
 * holds every decision, this file only wires the real shell and `gh`.
 *
 * Exit: 0 met · 1 short · 2 unmeasured · 3 the reading could not be written
 * to the tracker (red as well: a reading nobody can see is not a pass).
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveGitHubToken } from "../lib/github";
import {
  CURRENCY_ITEM,
  currencyTake,
  LIVE_READING_LABEL,
  LIVE_READING_TITLE,
  RECORD_FAILED_EXIT,
  exitFor,
  liveItems,
  redact,
  renderIssueBody,
  takeReading,
  upsertReadingIssue,
  verdictOf,
  type Take,
  type Tracker,
} from "../lib/board-live-readings";
import { LIVE_BOARD_REREAD_WAIT_MS } from "../lib/stage-ladder";

/** A hung API call is killed (and reads unmeasured), as the suite's re-read budget did. */
const COMMAND_BUDGET_MS = 120_000;

function exec(verify: string): Take {
  const taken = run(verify);
  // The currency check is a test run, not a refusing command: its output is read into reading lines.
  return verify === CURRENCY_ITEM.verify ? currencyTake(taken) : taken;
}

function run(verify: string): Take {
  const r = spawnSync("bash", ["-c", verify], { encoding: "utf-8", timeout: COMMAND_BUDGET_MS, maxBuffer: 16 * 1024 * 1024 });
  // The output goes onto an issue body, which Actions does not mask: scrub every credential first.
  const secrets = [process.env.RUNGATE_BOARD_TOKEN, resolveGitHubToken(), resolveGitHubToken({ ...process.env, GITHUB_TOKEN: "" })];
  return { status: r.status, stdout: redact(r.stdout ?? "", secrets), stderr: redact(r.stderr ?? "", secrets) };
}

/** The tracker's own credential: the built-in token, given to `gh` only, never to a reading's command. */
const ghEnv = () => ({ ...process.env, GH_TOKEN: resolveGitHubToken() });

function gh(args: string[]): string {
  const r = spawnSync("gh", args, { encoding: "utf-8", env: ghEnv() });
  if (r.status !== 0) throw new Error(`gh ${args.slice(0, 2).join(" ")} exited ${r.status}: ${(r.stderr ?? "").trim()}`);
  return r.stdout ?? "";
}

function ghTracker(repo: string): Tracker {
  const scratch = mkdtempSync(join(tmpdir(), "board-live-readings-"));
  const bodyFile = (b: string) => {
    const f = join(scratch, "body.md");
    writeFileSync(f, b);
    return f;
  };
  return {
    findOpen() {
      // By label, and by title alone: an edit of either must not make the next run file a second issue.
      const list = (extra: string[]) =>
        (JSON.parse(gh(["issue", "list", "--repo", repo, "--state", "open", "--limit", "100", "--json", "number,title", ...extra])) as { number: number; title: string }[])
          .filter(i => i.title === LIVE_READING_TITLE)
          .map(i => i.number);
      return [...new Set([...list(["--label", LIVE_READING_LABEL]), ...list(["--search", `in:title "${LIVE_READING_TITLE}"`])])];
    },
    create(body) {
      // The label may not exist on the first run; an "already exists" refusal is the normal case.
      spawnSync("gh", ["label", "create", LIVE_READING_LABEL, "--repo", repo, "--description", "The one issue board-live-readings.yml edits in place", "--color", "BFD4F2"], { encoding: "utf-8", env: ghEnv() });
      const url = gh(["issue", "create", "--repo", repo, "--title", LIVE_READING_TITLE, "--label", LIVE_READING_LABEL, "--body-file", bodyFile(body)]).trim();
      return Number(url.split("/").pop());
    },
    edit(n, body) {
      gh(["issue", "edit", String(n), "--repo", repo, "--body-file", bodyFile(body)]);
    },
  };
}

function main(): number {
  const repo = process.env.GITHUB_REPOSITORY;
  if (!repo) {
    console.error("GITHUB_REPOSITORY is not set: UNMEASURED, nowhere to record the reading");
    return RECORD_FAILED_EXIT;
  }
  const doc = JSON.parse(readFileSync("project-state.json", "utf-8")) as { stages: Parameters<typeof liveItems>[0] };
  // The live-board items from the plan, then the currency check, which ADR-042 Decision 6 moved here off the pull-request gate (#3695).
  const items = [...liveItems(doc.stages), CURRENCY_ITEM];
  console.log(`taking ${items.length} live-board reading(s): ${items.map(i => i.id).join(", ") || "none"}`);
  const outcomes = takeReading(items, exec, () => Bun.sleepSync(LIVE_BOARD_REREAD_WAIT_MS));
  for (const o of outcomes) console.log(`${o.status.toUpperCase().padEnd(10)} ${o.id}${o.why ? `\n${o.why.split("\n").map(l => `    ${l}`).join("\n")}` : ""}`);
  const verdict = verdictOf(outcomes);
  const server = process.env.GITHUB_SERVER_URL ?? "https://github.com";
  const runUrl = process.env.GITHUB_RUN_ID ? `${server}/${repo}/actions/runs/${process.env.GITHUB_RUN_ID}` : "(not run by Actions)";
  const body = renderIssueBody(outcomes, {
    commit: process.env.GITHUB_SHA ?? "unknown",
    runUrl,
    at: new Date().toISOString(),
    trigger: process.env.GITHUB_EVENT_NAME ?? "manual",
  });
  try {
    const n = upsertReadingIssue(ghTracker(repo), body);
    console.log(`recorded ${verdict.toUpperCase()} on ${server}/${repo}/issues/${n}`);
  } catch (e) {
    console.error(`::error title=Board live readings::could not record the reading on the tracker: ${(e as Error).message}`);
    return verdict === "met" ? RECORD_FAILED_EXIT : exitFor(verdict);
  }
  return exitFor(verdict);
}

process.exit(main());
