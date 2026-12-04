#!/usr/bin/env bun
/**
 * A nightly review over code that is already merged — #1667.
 *
 * Every other reviewer in this repository is started by a pull request and
 * scoped to its diff. Nothing reads merged code, which is how a defect sits
 * for weeks after the pull request that introduced it was reviewed and
 * passed: #827's stamp fix was reviewed, merged, and never once worked.
 *
 * This script owns `.github/workflows/nightly-review.yml` and the two steps
 * that workflow runs:
 *
 *   write [--check] [--project <root>]
 *       Write the workflow from this repository's `.claude/rungate/config.json`,
 *       or with --check, refuse when the committed file differs.
 *   select --out-dir <dir> [--night <n>] [--project <root>]
 *       Choose tonight's files and write them where the reviewer reads them.
 *       `NIGHTLY_REVIEW_PATHS` (a dispatch's input) replaces the rotation.
 *   report
 *       Read what the reviewer wrote, annotate each finding, write the job
 *       summary. Reads its inputs from the environment the workflow sets.
 *
 * ## Not generated into consumers
 *
 * This repository's own job. A schedule in every scaffolded project would hand
 * each consumer a paid nightly job and a workflow it cannot fix, which is the
 * reason `action-pins.yml` gives for staying here too. Opting consumers in is a
 * follow-up, and the generator below is shaped for it: it reads only the
 * config's `ci` section.
 *
 * ## The PR reviewer's hardening, not a copy of it
 *
 * The reviewer step takes its pin, its `claude_args` (model, tool grant,
 * `--setting-sources user`, the deny list) and its credential relocation from
 * `lib/scaffold/ai-review-step.ts`, so a change to the PR reviewer moves this
 * job with it. `claude_args` names two step ids, `ai-review-prepare` and
 * `ai-review-creds-relocate`, so this job's steps carry those ids.
 *
 * ## A rotation, not the whole tree
 *
 * `NIGHTLY_REVIEW_SLICE_SIZE` files a night, in a fixed order over the tracked
 * source under `NIGHTLY_REVIEW_ROOTS`, so every file comes round in
 * ceil(n / size) nights and a night's slice can be named after the fact.
 *
 * ## Advisory, and never silent
 *
 * Findings are annotations, a job summary and an artifact; no issue is filed,
 * because one a night would push issues opened past issues closed (AGENTS.md
 * rule 7). A finding does not turn the run red. Red is the tool broken: a bad
 * argument, an untracked path, a list with nothing in it. A run that wrote no
 * payload, or one that cannot be read, is UNMEASURED and says so; it is never
 * a clean night.
 */
import { execFileSync } from "child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";

import { CLAUDE_CODE_ACTION } from "../lib/claude-code-action";
import { loadRungateConfig } from "../lib/config-loader";
import { GOOGLE_AUTH_ACTION } from "../lib/google-auth-action";
import {
  AI_REVIEW_CONVENTIONS_FILE,
  AI_REVIEW_CREDS_RELOCATE_STEP_ID,
  AI_REVIEW_CREDS_RELOCATE_STEP_NAME,
  AI_REVIEW_FINDING_FIELDS,
  AI_REVIEW_FINDINGS_DIR_OUTPUT,
  AI_REVIEW_FINDINGS_KEY,
  AI_REVIEW_PREPARE_STEP_ID,
  AI_REVIEW_SEVERITIES,
  AI_REVIEW_SUMMARY_KEY,
  AI_REVIEW_VERTEX_AUTH_STEP_ID,
  AI_REVIEW_VERTEX_AUTH_STEP_NAME,
  aiReviewClaudeArgs,
  buildCredsRelocateScript,
  vertexCiConfig,
  type VertexCiDecision,
} from "../lib/scaffold/ai-review-step";
import { actionRef } from "../lib/workflow-actions";

/** The file `write` owns, under `.github/workflows/`. */
export const NIGHTLY_REVIEW_WORKFLOW_FILE = "nightly-review.yml";

/** The one job in it. */
export const NIGHTLY_REVIEW_JOB = "sweep";

/** Daily, off the hour to avoid the scheduler's peak. */
export const NIGHTLY_REVIEW_CRON = "29 4 * * *";

/** The step that resolves which credential the reviewer runs on. */
export const NIGHTLY_REVIEW_AUTH_STEP_ID = "nightly-review-auth";

/** The reviewer itself. */
export const NIGHTLY_REVIEW_ACTION_STEP_ID = "nightly-review-action";

/** Tonight's files, one repo-relative path per line, in the prepare step's directory. */
export const NIGHTLY_REVIEW_FILES_BASENAME = "nightly-review-files.txt";

/** Where the reviewer writes its payload, in the same directory. */
export const NIGHTLY_REVIEW_FINDINGS_BASENAME = "nightly-review-findings.json";

/** What `report` concluded, kept beside the payload and uploaded with it. */
export const NIGHTLY_REVIEW_READING_BASENAME = "nightly-review-reading.json";

/** Files reviewed a night. 503 tracked source files on 2026-12-01: a full turn is 51 nights. */
export const NIGHTLY_REVIEW_SLICE_SIZE = 10;

/** The tracked directories the rotation walks. Tests are read as context, not reviewed. */
export const NIGHTLY_REVIEW_ROOTS: readonly string[] = ["lib", "scripts", "gates", "hooks", "bin"];

/** The finding field this job adds to the PR reviewer's contract. */
export const NIGHTLY_REVIEW_WHY_DIFF_MISSED_KEY = "why_diff_missed";

/** The annotation title of a night with no review in it. */
export const NIGHTLY_REVIEW_UNMEASURED_TITLE = "Nightly review UNMEASURED";

/** Every refusal exits through this, and nowhere else. */
export const NIGHTLY_REVIEW_REFUSAL_EXIT = 1;

function refuse(message: string): never {
  console.error(`nightly-review: ${message}`);
  process.exit(NIGHTLY_REVIEW_REFUSAL_EXIT);
}

// ── the rotation ────────────────────────────────────────────────────────────

/**
 * Night `night`'s `size` files out of `files`, in a fixed order.
 *
 * Sorted first, so the slice depends on the set and never on the order a
 * listing came in. Consecutive nights take consecutive windows and wrap, so
 * ceil(n / size) nights reach every file.
 */
export function selectSlice(files: readonly string[], night: number, size: number): string[] {
  const sorted = [...new Set(files)].sort();
  const n = sorted.length;
  if (n === 0) return [];
  const take = Math.min(size, n);
  const start = (((night * take) % n) + n) % n;
  return Array.from({ length: take }, (_, k) => sorted[(start + k) % n]!);
}

function trackedFiles(root: string, paths: readonly string[] = []): string[] {
  const out = execFileSync("git", ["-C", root, "ls-files", "-z", "--", ...paths], { encoding: "utf-8" });
  return out.split("\0").filter(Boolean);
}

/** The tracked source the rotation walks: TypeScript under the roots, tests excluded. */
export function reviewableFiles(root: string): string[] {
  return trackedFiles(root, NIGHTLY_REVIEW_ROOTS).filter(f => f.endsWith(".ts") && !f.endsWith(".test.ts"));
}

// ── the payload ─────────────────────────────────────────────────────────────

export interface SweepFinding {
  severity: string;
  file: string;
  line: number;
  summary: string;
  failure_scenario?: string;
  why_diff_missed?: string;
}

export type SweepReading =
  | { kind: "MEASURED"; summary: string; findings: SweepFinding[] }
  | { kind: "UNMEASURED"; reason: string };

const F = AI_REVIEW_FINDING_FIELDS;

/**
 * What the reviewer wrote, or why it cannot be read.
 *
 * A payload with one malformed finding is refused whole: a reading that kept
 * the findings it understood would report fewer defects than were raised and
 * look complete. The raw file is still uploaded, so nothing is lost.
 */
export function readSweepFindings(path: string): SweepReading {
  if (!existsSync(path)) return { kind: "UNMEASURED", reason: `the reviewer wrote no payload at ${path}` };
  let payload: unknown;
  try {
    payload = JSON.parse(readFileSync(path, "utf-8"));
  } catch (e) {
    return { kind: "UNMEASURED", reason: `the payload at ${path} is not JSON: ${(e as Error).message}` };
  }
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
    return { kind: "UNMEASURED", reason: `the payload at ${path} is not a JSON object` };
  }
  const body = payload as Record<string, unknown>;
  const list = body[AI_REVIEW_FINDINGS_KEY];
  if (!Array.isArray(list)) {
    return { kind: "UNMEASURED", reason: `the payload has no "${AI_REVIEW_FINDINGS_KEY}" array` };
  }
  const severities = Object.keys(AI_REVIEW_SEVERITIES);
  for (const [i, raw] of list.entries()) {
    const bad = (why: string): SweepReading => ({ kind: "UNMEASURED", reason: `finding ${i}: ${why}` });
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return bad("is not an object");
    const f = raw as Record<string, unknown>;
    if (!severities.includes(f[F.severity] as string)) {
      return bad(`"${F.severity}" is ${JSON.stringify(f[F.severity])}, not one of ${severities.join(", ")}`);
    }
    if (typeof f[F.file] !== "string" || (f[F.file] as string).trim() === "") return bad(`has no "${F.file}"`);
    if (!Number.isInteger(f[F.line]) || (f[F.line] as number) < 1) return bad(`"${F.line}" is not a line number`);
    if (typeof f[F.summary] !== "string" || (f[F.summary] as string).trim() === "") {
      return bad(`has no "${F.summary}"`);
    }
  }
  const summary = typeof body[AI_REVIEW_SUMMARY_KEY] === "string" ? (body[AI_REVIEW_SUMMARY_KEY] as string) : "";
  return { kind: "MEASURED", summary, findings: list as SweepFinding[] };
}

/** Whether a finding states why the review of its diff could not have raised it. */
export function explainsDiffMiss(f: SweepFinding): boolean {
  const why = (f as unknown as Record<string, unknown>)[NIGHTLY_REVIEW_WHY_DIFF_MISSED_KEY];
  return typeof why === "string" && why.trim() !== "";
}

// ── the report ──────────────────────────────────────────────────────────────

const escapeData = (v: string) => v.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
const escapeProperty = (v: string) => escapeData(v).replace(/:/g, "%3A").replace(/,/g, "%2C");
const cell = (v: unknown) => String(v ?? "").replace(/\\/g, "\\\\").replace(/\|/g, "\\|").replace(/\s*\n\s*/g, " ");

export interface ReportInput {
  dir: string;
  mode: string;
  actionOutcome: string;
  vertexAuthOutcome: string;
  commit: string;
}

/** The reading, the annotations to print, and the summary to append. */
export function buildReport(input: ReportInput): { reading: SweepReading; annotations: string[]; summary: string } {
  const files =
    input.dir && existsSync(join(input.dir, NIGHTLY_REVIEW_FILES_BASENAME))
      ? readFileSync(join(input.dir, NIGHTLY_REVIEW_FILES_BASENAME), "utf-8").split("\n").filter(Boolean)
      : [];

  let reading: SweepReading;
  if (!input.dir) {
    reading = { kind: "UNMEASURED", reason: "no slice was chosen, so there was nothing to review (the select step failed)" };
  } else if (input.mode === "") {
    reading = {
      kind: "UNMEASURED",
      reason:
        `the credential step never ran, because a step before it failed, so no review ran ` +
        `(the reviewer step's outcome was ${input.actionOutcome || "unknown"})`,
    };
  } else if (input.mode === "none") {
    const vertexFailed = input.vertexAuthOutcome !== "" && input.vertexAuthOutcome !== "success";
    reading = {
      kind: "UNMEASURED",
      reason: vertexFailed
        ? `Vertex federation did not authenticate (its outcome was ${input.vertexAuthOutcome}) and neither ` +
          `CLAUDE_CODE_OAUTH_TOKEN nor ANTHROPIC_API_KEY is set, so no review ran`
        : "no Claude credential is configured for this job (CLAUDE_CODE_OAUTH_TOKEN, ANTHROPIC_API_KEY, " +
          "a ci.vertex federation provider), so no review ran",
    };
  } else {
    const read = readSweepFindings(join(input.dir, NIGHTLY_REVIEW_FINDINGS_BASENAME));
    // A reviewer can write its payload and then fail (--max-turns, a timeout)
    // before it has read every file. That payload is real but partial, and
    // reporting it as a full night is the clean-night reading this refuses.
    // The file still goes up in the artifact.
    reading =
      read.kind === "MEASURED" && input.actionOutcome !== "success"
        ? {
            kind: "UNMEASURED",
            reason:
              `the reviewer wrote a payload of ${read.findings.length} finding(s) but its step's outcome was ` +
              `${input.actionOutcome || "unknown"}, so it may cover only part of tonight's files (the payload is in the artifact)`,
          }
        : read.kind === "MEASURED"
        ? read
        : {
            kind: "UNMEASURED",
            reason:
              `${read.reason}. The reviewer step's outcome was ${input.actionOutcome || "unknown"}` +
              (input.vertexAuthOutcome ? `, and Vertex authentication's was ${input.vertexAuthOutcome}` : ""),
          };
  }

  const annotations: string[] = [];
  const head = `## Nightly review of ${input.commit ? input.commit.slice(0, 12) : "an unnamed commit"}\n\n`;
  let summary: string;
  if (reading.kind === "UNMEASURED") {
    annotations.push(
      `::warning title=${NIGHTLY_REVIEW_UNMEASURED_TITLE}::${escapeData(
        `${reading.reason}. This night is UNMEASURED, not clean.`,
      )}`,
    );
    summary = `${head}**UNMEASURED**: ${cell(reading.reason)}. This is not a clean night.\n`;
  } else {
    for (const f of reading.findings) {
      const level = AI_REVIEW_SEVERITIES[f.severity] ? "warning" : "notice";
      annotations.push(
        `::${level} file=${escapeProperty(f.file)},line=${f.line},title=${escapeProperty(
          `Nightly review (${f.severity})`,
        )}::${escapeData(f.summary)}`,
      );
    }
    // The issue's own test is a finding no diff review could have raised, and
    // only the reviewer's stated reason can speak to that. Counted, so a night
    // whose findings all leave it blank says so rather than passing for one
    // that answered it.
    const explained = reading.findings.filter(f => explainsDiffMiss(f)).length;
    const counts =
      `${reading.findings.length} finding(s) over ${files.length} file(s); ` +
      `${explained} say why a diff review missed it`;
    annotations.push(`::notice title=Nightly review MEASURED::${counts}`);
    const rows = reading.findings.map(
      f =>
        `| ${cell(f.severity)} | \`${cell(f.file)}:${f.line}\` | ${cell(f.summary)} | ${cell(
          f[F.failureScenario as "failure_scenario"],
        )} | ${cell(f[NIGHTLY_REVIEW_WHY_DIFF_MISSED_KEY as "why_diff_missed"])} |`,
    );
    summary =
      `${head}**MEASURED**: ${counts}. Credential mode ${cell(input.mode)}.\n\n` +
      (reading.summary ? `${cell(reading.summary)}\n\n` : "") +
      (rows.length
        ? `| severity | where | defect | failure scenario | why a diff review missed it |\n|---|---|---|---|---|\n${rows.join("\n")}\n`
        : "");
  }
  summary += files.length
    ? `\n<details><summary>Files reviewed (${files.length})</summary>\n\n${files.map(f => `- \`${f}\``).join("\n")}\n\n</details>\n`
    : "";
  return { reading, annotations, summary };
}

// ── the workflow ────────────────────────────────────────────────────────────

const indent = (text: string, pad: string) =>
  text
    .trimEnd()
    .split("\n")
    .map(line => (line === "" ? "" : `${pad}${line}`))
    .join("\n");

/** The reviewer's instructions. The `${{ }}` expressions are resolved by the runner. */
export function buildSweepPrompt(): string {
  const dir = `\${{ steps.${AI_REVIEW_PREPARE_STEP_ID}.outputs.${AI_REVIEW_FINDINGS_DIR_OUTPUT} }}`;
  const severities = Object.keys(AI_REVIEW_SEVERITIES).join("|");
  const shape =
    `{"${AI_REVIEW_SUMMARY_KEY}": "<one paragraph>", "${AI_REVIEW_FINDINGS_KEY}": [{` +
    `"${F.severity}": "${severities}", "${F.file}": "<repo-relative path>", "${F.line}": <number>, ` +
    `"${F.summary}": "<the defect>", "${F.failureScenario}": "<a concrete input and the wrong result it produces>", ` +
    `"${NIGHTLY_REVIEW_WHY_DIFF_MISSED_KEY}": "<why the review of the diff that introduced it could not raise it>"}]}`;
  return `Review existing code on this repository's default branch for correctness
defects: bugs that produce a wrong result, a crash, or data loss on some
input you can name. There is NO diff and no pull request. This code is
already merged, and every line of it passed a review scoped to the diff
that introduced it. Your job is what those reviews could not see.

TONIGHT'S FILES are listed one per line in this file, written by this job
outside the checkout:

  ${dir}/${NIGHTLY_REVIEW_FILES_BASENAME}

Review those files as they stand now. Read ${AI_REVIEW_CONVENTIONS_FILE} at the repository
root first if it exists, and read whatever else you need (callers, callees,
the tests that claim to cover them) before you conclude anything. If the
list is absent or empty, write a payload with no findings and say so in
${AI_REVIEW_SUMMARY_KEY}.

WHAT A DIFF REVIEW CANNOT SEE, and what to look for first:
- a caller relying on behaviour its callee no longer has;
- two modules that disagree about one contract: a field name, a unit, an
  exit code, a path;
- a guard, check or test that cannot fail: a catch that returns "no
  problems", an assertion over an empty set, a condition always true;
- a value written under one name or shape and read under another;
- a branch no input reaches, or a fallback that hides a failure.
Report only a defect you can tie to a concrete input. Style, naming and
missing comments are not findings.

WRITE YOUR FINDINGS as one JSON object to:

  ${dir}/${NIGHTLY_REVIEW_FINDINGS_BASENAME}

shaped exactly like this:

  ${shape}

Write the file even when you found nothing, with an empty
${AI_REVIEW_FINDINGS_KEY} list. An absent file is read as a review that did not
happen, never as a clean one. Do not modify any file in the checkout.
`;
}

/**
 * The credential mode, resolved in `run:` so no step is skipped on it.
 *
 * After the federation rather than before it, unlike the PR reviewer: a
 * declared `ci.vertex` that failed to authenticate falls through to the
 * other two credentials instead of running the reviewer on none, and when
 * there is none the report can say which of the two happened.
 */
function buildModeScript(vertex: VertexCiDecision): string {
  return `set -uo pipefail
mode=none
${vertex.config === null ? "" : 'if [ "\${VERTEX_AUTH_OUTCOME:-}" = success ]; then\n  mode=vertex\nfi\n'}if [ "\${mode}" = none ]; then
  if [ -n "\${CLAUDE_CODE_OAUTH_TOKEN:-}" ]; then
    mode=oauth
  elif [ -n "\${ANTHROPIC_API_KEY:-}" ]; then
    mode=api-key
  fi
fi
echo "nightly review auth mode: \${mode}"
echo "mode=\${mode}" >> "\${GITHUB_OUTPUT}"
`;
}

/** The whole `nightly-review.yml`, from the config's `ci` section. */
export function buildNightlyReviewWorkflow(ci: unknown): string {
  const vertex = vertexCiConfig(ci);
  // A ci.vertex that is declared and refused would otherwise be written as no
  // Vertex at all: the federation stops, write --check stays green, and the
  // report blames a credential the config does declare. Undeclared is fine.
  const declared = (ci as { vertex?: unknown } | undefined)?.vertex;
  if (vertex.config === null && declared !== undefined && declared !== null) throw new Error(vertex.reason);
  const runner = (ci as { runner?: unknown } | undefined)?.runner;
  const runsOn = JSON.stringify(typeof runner === "string" && runner.trim() ? runner : "ubuntu-latest");
  const mode = `steps.${NIGHTLY_REVIEW_AUTH_STEP_ID}.outputs.mode`;

  const vertexSteps =
    vertex.config === null
      ? ""
      : `      # The PR reviewer's two steps, by the same ids: claude_args below reads
      # the relocation's deny rule. continue-on-error, so a failed federation
      # reaches the report as an outcome rather than ending the job.
      - name: ${AI_REVIEW_VERTEX_AUTH_STEP_NAME}
        id: ${AI_REVIEW_VERTEX_AUTH_STEP_ID}
        continue-on-error: true
        uses: ${actionRef(GOOGLE_AUTH_ACTION)}
        with:
          project_id: ${vertex.config.project}
          workload_identity_provider: ${vertex.config.workloadIdentityProvider}
      - name: ${AI_REVIEW_CREDS_RELOCATE_STEP_NAME}
        id: ${AI_REVIEW_CREDS_RELOCATE_STEP_ID}
        run: |
${indent(buildCredsRelocateScript(), "          ")}
`;

  const vertexEnv =
    vertex.config === null
      ? ""
      : `        env:
          ANTHROPIC_VERTEX_PROJECT_ID: ${vertex.config.project}
          CLOUD_ML_REGION: ${vertex.config.region}
`;

  const vertexOutcomeFor = (name: string) =>
    vertex.config === null ? "" : `          ${name}: \${{ steps.${AI_REVIEW_VERTEX_AUTH_STEP_ID}.outcome }}\n`;

  return `# Not managed by rungate's scaffold and not generated into consumers: this
# repository's own nightly review over merged code (#1667). Written by
# \`bun scripts/nightly-review.ts write\` from .claude/rungate/config.json; do
# not edit it by hand. test/nightly-review.test.ts fails when the two differ.
#
# Every other reviewer here is started by a pull request and scoped to its
# diff, so nothing reads code once it has merged. This job does: each night it
# reviews a fixed rotation of ${NIGHTLY_REVIEW_SLICE_SIZE} tracked source files on the default branch,
# with the PR reviewer's own pin, model, tool grant and credential handling,
# and asks for the defects a diff review cannot see.
#
# Findings are annotations, the job summary and an artifact. No issue is filed
# (AGENTS.md rule 7), and a finding does not turn the run red. A night with no
# credential, no payload, an unreadable one, or a reviewer step that did not
# succeed is annotated UNMEASURED: it is not a clean night.
name: Nightly review

on:
  schedule:
    - cron: "${NIGHTLY_REVIEW_CRON}"
  workflow_dispatch:
    inputs:
      paths:
        description: "Space-separated tracked paths to review instead of tonight's rotation"
        required: false
        default: ""

permissions:
  contents: read
  id-token: write

concurrency:
  group: nightly-review
  cancel-in-progress: false

jobs:
  ${NIGHTLY_REVIEW_JOB}:
    runs-on: ${runsOn}
    timeout-minutes: 60
    steps:
      - name: Check out the default branch
        uses: ${actionRef("actions/checkout")}
        with:
          ref: \${{ github.event.repository.default_branch }}
          fetch-depth: 1
          persist-credentials: false
      - uses: ${actionRef("oven-sh/setup-bun")}
        with:
          bun-version-file: ".bun-version"
      - run: bun install --frozen-lockfile --ignore-scripts
      # The input reaches the script through env:, never through the shell.
      - name: Choose tonight's files, and a findings path outside the checkout
        id: ${AI_REVIEW_PREPARE_STEP_ID}
        env:
          NIGHTLY_REVIEW_PATHS: \${{ inputs.paths }}
        run: bun scripts/nightly-review.ts select --out-dir "$RUNNER_TEMP/nightly-review-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT"
${vertexSteps}      - name: Detect review credentials
        id: ${NIGHTLY_REVIEW_AUTH_STEP_ID}
        env:
          CLAUDE_CODE_OAUTH_TOKEN: \${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}
          ANTHROPIC_API_KEY: \${{ secrets.ANTHROPIC_API_KEY }}
${vertexOutcomeFor("VERTEX_AUTH_OUTCOME")}        run: |
${indent(buildModeScript(vertex), "          ")}
      - name: Review tonight's files
        id: ${NIGHTLY_REVIEW_ACTION_STEP_ID}
        continue-on-error: true
        uses: ${actionRef(CLAUDE_CODE_ACTION)}
${vertexEnv}        with:
          use_vertex: \${{ ${mode} == 'vertex' }}
          claude_code_oauth_token: \${{ ${mode} == 'oauth' && secrets.CLAUDE_CODE_OAUTH_TOKEN || '' }}
          anthropic_api_key: \${{ ${mode} == 'api-key' && secrets.ANTHROPIC_API_KEY || '' }}
          github_token: \${{ secrets.GITHUB_TOKEN }}
          claude_args: ${aiReviewClaudeArgs(vertex)}
          prompt: |
${indent(buildSweepPrompt(), "            ")}
      - name: Report what the review found
        if: always()
        env:
          NIGHTLY_REVIEW_DIR: \${{ steps.${AI_REVIEW_PREPARE_STEP_ID}.outputs.${AI_REVIEW_FINDINGS_DIR_OUTPUT} }}
          NIGHTLY_REVIEW_MODE: \${{ ${mode} }}
          NIGHTLY_REVIEW_ACTION_OUTCOME: \${{ steps.${NIGHTLY_REVIEW_ACTION_STEP_ID}.outcome }}
${vertexOutcomeFor("NIGHTLY_REVIEW_VERTEX_AUTH_OUTCOME")}        run: bun scripts/nightly-review.ts report
      - name: Keep the reading
        if: always()
        uses: ${actionRef("actions/upload-artifact")}
        with:
          name: nightly-review-\${{ github.run_id }}-\${{ github.run_attempt }}
          path: \${{ steps.${AI_REVIEW_PREPARE_STEP_ID}.outputs.${AI_REVIEW_FINDINGS_DIR_OUTPUT} }}
          if-no-files-found: warn
`;
}

// ── the CLI ─────────────────────────────────────────────────────────────────

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  if (i === -1) return undefined;
  const v = args[i + 1];
  if (v === undefined || v.startsWith("--")) refuse(`${name} needs a value`);
  return v;
}

function write(args: string[]): void {
  const root = flag(args, "--project") ?? process.cwd();
  const want = buildNightlyReviewWorkflow(loadRungateConfig(root).ci);
  const path = join(root, ".github", "workflows", NIGHTLY_REVIEW_WORKFLOW_FILE);
  if (args.includes("--check")) {
    const have = existsSync(path) ? readFileSync(path, "utf-8") : null;
    if (have !== want) {
      refuse(
        `${path} ${have === null ? "is absent" : "differs from what the generator writes"}; ` +
          `run \`bun scripts/nightly-review.ts write\` and commit it`,
      );
    }
    console.log(`${NIGHTLY_REVIEW_WORKFLOW_FILE} is current`);
    return;
  }
  mkdirSync(join(root, ".github", "workflows"), { recursive: true });
  writeFileSync(path, want);
  console.log(`wrote ${path}`);
}

function select(args: string[]): void {
  const root = flag(args, "--project") ?? process.cwd();
  const outDir = flag(args, "--out-dir") ?? refuse("select needs --out-dir");
  const nightArg = flag(args, "--night");
  const night = nightArg === undefined ? Math.floor(Date.now() / 86_400_000) : Number(nightArg);
  if (!Number.isInteger(night)) refuse(`--night must be a whole number, not ${nightArg}`);
  const output = process.env.GITHUB_OUTPUT ?? refuse("GITHUB_OUTPUT is not set, so the reviewer could not be told where to read");

  const asked = (process.env.NIGHTLY_REVIEW_PATHS ?? "").split(/\s+/).filter(Boolean);
  let files: string[];
  if (asked.length > 0) {
    const tracked = new Set(trackedFiles(root));
    const untracked = asked.filter(p => !tracked.has(p));
    if (untracked.length > 0) refuse(`not tracked by git, so not reviewable: ${untracked.join(", ")}`);
    files = asked;
  } else {
    files = selectSlice(reviewableFiles(root), night, NIGHTLY_REVIEW_SLICE_SIZE);
  }
  if (files.length === 0) refuse(`nothing to review under ${NIGHTLY_REVIEW_ROOTS.join(", ")}`);

  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, NIGHTLY_REVIEW_FILES_BASENAME), files.map(f => `${f}\n`).join(""));
  appendFileSync(output, `dir=${outDir}\npath=${join(outDir, NIGHTLY_REVIEW_FINDINGS_BASENAME)}\n`);
  console.log(`${asked.length > 0 ? "requested" : `night ${night}`}: ${files.length} file(s)`);
  for (const f of files) console.log(`  ${f}`);
}

function report(): void {
  const env = process.env;
  const input: ReportInput = {
    dir: env.NIGHTLY_REVIEW_DIR ?? "",
    mode: env.NIGHTLY_REVIEW_MODE ?? "",
    actionOutcome: env.NIGHTLY_REVIEW_ACTION_OUTCOME ?? "",
    vertexAuthOutcome: env.NIGHTLY_REVIEW_VERTEX_AUTH_OUTCOME ?? "",
    commit: env.GITHUB_SHA ?? "",
  };
  const { reading, annotations, summary } = buildReport(input);
  for (const a of annotations) console.log(a);
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, summary);
  if (input.dir && existsSync(input.dir)) {
    writeFileSync(
      join(input.dir, NIGHTLY_REVIEW_READING_BASENAME),
      JSON.stringify({ ...input, reading }, null, 2) + "\n",
    );
  }
}

if (import.meta.main) {
  const [command, ...rest] = process.argv.slice(2);
  if (command === "write") write(rest);
  else if (command === "select") select(rest);
  else if (command === "report") report();
  else refuse(`usage: nightly-review.ts write [--check] [--project <root>] | select --out-dir <dir> [--night <n>] | report`);
}
