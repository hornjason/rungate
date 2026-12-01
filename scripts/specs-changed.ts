#!/usr/bin/env bun
/**
 * `rungate specs-changed --last <sha> --main <sha> [--repo owner/name]`
 * — whether anything under `specs/` changed between the last successful
 * `specs-placed.yml` run and main (#2877, the command half of #2862's gate).
 *
 * The push trigger of `specs-placed.yml` filters on `specs/**`; a
 * `workflow_run` trigger cannot, so a merge-triggered run asks this instead.
 * It prints one line, and the generated gate maps the word to its output:
 *
 *   go: <reason>            run the full placement (specs/ changed)
 *   skip: <reason>          nothing to place: main has not moved, or no file
 *                           under specs/ changed
 *   UNMEASURED: <reason>    the question could not be answered: the full
 *                           placement runs, which is idempotent
 *
 * **A reading always exits 0**, UNMEASURED naming why, so a gate that cannot
 * answer never turns a run red. Only a malformed command line exits non-zero
 * (`EXIT_USAGE`).
 *
 * A rename counts at both ends: a spec moved out of `specs/` changed `specs/`,
 * as the push trigger's path filter reads it (#2872 review). The compare API
 * lists at most 300 files; a listing that reaches 300 may be cut short, so it
 * is UNMEASURED rather than "no spec in it".
 */
import { createGitHubClient, parseOwnerRepo } from "../lib/github";

/** The one non-zero exit: the command line, not the reading. */
export const EXIT_USAGE = 2;

/**
 * The directory the placement reads. The push trigger's path filter and this
 * command's reading are both built from it, so they cannot name different
 * directories (#2877).
 */
export const SPECS_DIR = "specs/";

/** The push trigger's `paths:` entry, built from {@link SPECS_DIR}. */
export const SPECS_PATH_FILTER = `${SPECS_DIR}**`;

/** The compare API's listing ceiling: a listing this long may be a truncated one. */
export const COMPARE_FILE_CEILING = 300;

const PER_PAGE = 100;

const USAGE = "Usage: rungate specs-changed --last <sha> --main <sha> [--repo owner/name]";
const SHA = /^[0-9a-f]{40}$/;

export type Verdict = { verdict: "go" | "skip" | "UNMEASURED"; reason: string };

type Request = (route: string, params: Record<string, unknown>) => Promise<{ data: any }>;

export interface Args { last: string; main: string; repo: string }

export function parseArgs(argv: readonly string[], env: Record<string, string | undefined>): Args | string {
  let last: string | undefined;
  let main: string | undefined;
  let repo = env.GITHUB_REPOSITORY;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    const next = argv[i + 1];
    // An empty value is a value: the gate passes "" when no earlier run succeeded.
    const value = () => (next === undefined || next.startsWith("--") ? undefined : (i++, next));
    if (a === "--last") {
      const v = value();
      if (v === undefined) return `--last needs a sha after it (empty when no run has succeeded). ${USAGE}`;
      last = v;
    } else if (a === "--main") {
      const v = value();
      if (v === undefined) return `--main needs a sha after it (empty when it could not be read). ${USAGE}`;
      main = v;
    } else if (a === "--repo") {
      const v = value();
      if (v === undefined) return `--repo needs owner/name after it. ${USAGE}`;
      repo = v;
    } else {
      return `unknown argument ${JSON.stringify(a)}. ${USAGE}`;
    }
  }
  if (last === undefined) return `--last is required. ${USAGE}`;
  if (main === undefined) return `--main is required. ${USAGE}`;
  for (const [flag, v] of [["--last", last], ["--main", main]] as const) {
    if (v !== "" && !SHA.test(v)) return `${flag} is a full 40-character sha or empty, not ${JSON.stringify(v)}. ${USAGE}`;
  }
  if (!repo) return `--repo is required (or set GITHUB_REPOSITORY). ${USAGE}`;
  try {
    parseOwnerRepo(repo);
  } catch (err) {
    return `--repo: ${(err as Error).message}. ${USAGE}`;
  }
  return { last, main, repo };
}

/** A path the placement reads: under {@link SPECS_DIR}. */
export function touchesSpecs(path: unknown): boolean {
  return typeof path === "string" && path.startsWith(SPECS_DIR);
}

/**
 * The verdict for one listing of changed files. Pure, so a fixture response
 * decides it. Each entry is a compare-API file object.
 */
export function verdictForFiles(files: readonly unknown[]): Verdict {
  if (files.length >= COMPARE_FILE_CEILING) {
    return { verdict: "UNMEASURED", reason: `${COMPARE_FILE_CEILING} or more files changed, and the compare API stops listing there, so whether ${SPECS_DIR} changed is not known` };
  }
  for (const f of files as Array<{ filename?: unknown; previous_filename?: unknown }>) {
    if (touchesSpecs(f?.filename)) return { verdict: "go", reason: `${f.filename} changed` };
    if (touchesSpecs(f?.previous_filename)) return { verdict: "go", reason: `${f.previous_filename} was renamed to ${String(f.filename)}, out of ${SPECS_DIR}` };
  }
  return { verdict: "skip", reason: `nothing under ${SPECS_DIR} changed (${files.length} file(s) listed)` };
}

/** Read the files changed from `last` to `main` and decide. Never throws: a failed read is UNMEASURED. */
export async function specsChanged(request: Request, repoSlug: string, last: string, main: string): Promise<Verdict> {
  if (main === "") return { verdict: "UNMEASURED", reason: "the head of the default branch could not be read" };
  if (last === "") return { verdict: "UNMEASURED", reason: "no earlier successful run, so there is no range to read" };
  if (last === main) return { verdict: "skip", reason: `main has not moved since ${last}` };
  const { owner, repo } = parseOwnerRepo(repoSlug);
  const files: unknown[] = [];
  try {
    // Bounded by the ceiling, not by a page count: a full page every time reaches 300 files at page 3.
    for (let page = 1; ; page++) {
      const { data } = await request("GET /repos/{owner}/{repo}/compare/{basehead}", { owner, repo, basehead: `${last}...${main}`, per_page: PER_PAGE, page });
      const rows = data?.files;
      if (!Array.isArray(rows)) return { verdict: "UNMEASURED", reason: `the compare reply for ${last}...${main} has no files array` };
      files.push(...rows);
      if (files.length >= COMPARE_FILE_CEILING || rows.length < PER_PAGE) return verdictForFiles(files);
    }
  } catch (err) {
    const e = err as { status?: number; message?: string };
    return { verdict: "UNMEASURED", reason: `GET compare/${last}...${main} failed: ${e.status ?? "no HTTP status"} ${e.message ?? String(err)}`.trim() };
  }
}

/** One line, no newline inside the reason: the workflow reads the first word. */
export function render(v: Verdict): string {
  return `${v.verdict}: ${v.reason.replace(/\s*[\r\n]+\s*/g, " ")}`;
}

export async function main(argv: readonly string[]): Promise<number> {
  const args = parseArgs(argv, process.env);
  if (typeof args === "string") {
    console.error(`specs-changed: ${args}`);
    return EXIT_USAGE;
  }
  let v: Verdict;
  try {
    const client = createGitHubClient() as unknown as { request: Request };
    v = await specsChanged(client.request.bind(client), args.repo, args.last, args.main);
  } catch (err) {
    v = { verdict: "UNMEASURED", reason: err instanceof Error ? err.message : String(err) };
  }
  console.log(render(v));
  return 0;
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
