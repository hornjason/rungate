#!/usr/bin/env bun
/**
 * Pre-computes goal data for the ship workflow.
 * Eliminates 2-3 LLM ceremony agents by doing deterministic work upfront.
 *
 * Usage: bun scripts/precompute-goal.ts --issue 48 --repo hornjason/pai-harness [--project-root .]
 * Output: JSON to stdout with { goalData, preflightResults?, preloadedContexts? }
 */

import { readFileSync, existsSync } from "fs";
import { execFileSync } from "child_process";
import { resolve, join } from "path";

import { tryLoadRungateConfig } from "../lib/config-loader.js";
import {
  extractGoal,
  extractSuccessCriteria,
  GOAL_REFUSE_EXIT,
} from "../lib/issue-extraction.js";

const args = process.argv.slice(2);
function getArg(name: string): string | undefined {
  const idx = args.indexOf(`--${name}`);
  return idx >= 0 ? args[idx + 1] : undefined;
}

const issue = getArg("issue");
const repo = getArg("repo");
const projectRoot = resolve(getArg("project-root") || ".");

if (!issue || !repo) {
  console.error("Usage: bun scripts/precompute-goal.ts --issue N --repo owner/repo [--project-root .]");
  process.exit(1);
}

// ── 1. Read issue via gh CLI ──

const issueJson = JSON.parse(
  execFileSync("gh", ["issue", "view", issue, "--repo", repo, "--json", "title,body,labels"], {
    encoding: "utf-8",
    timeout: 15000,
  })
);

const title: string = issueJson.title;
const body: string = issueJson.body || "";
const labels: string[] = (issueJson.labels || []).map((l: any) => l.name);

// Goal and criteria, through lib/issue-extraction.ts (#210, #202).
//
// Both used to be a regex over the raw markdown here, at module top level and
// therefore reachable from no test. The goal regex took the first paragraph,
// which on a rescoped issue is the harness's own skipBanner-able blockquote
// banner; the criteria regex matched any `- [ ]` line anywhere, including
// inside a fenced code block. Each refusal exits GOAL_REFUSE_EXIT and writes
// nothing to stdout, so the caller falls back to agent extraction rather than
// receiving a plausible-looking fabrication.
const goalReading = extractGoal(body, title);
if (goalReading.refusal) {
  console.error(`precompute-goal refused: ${goalReading.refusal}`);
  process.exit(GOAL_REFUSE_EXIT);
}
const issueGoal = goalReading.goal!;

const criteriaReading = extractSuccessCriteria(body);
if (criteriaReading.refusal) {
  console.error(`precompute-goal refused: ${criteriaReading.refusal}`);
  process.exit(GOAL_REFUSE_EXIT);
}
const successCriteria = criteriaReading.criteria;

// successCriteriaEntries carries each criterion's id as a field (#4344), so a
// consumer never reads one out of the text.
const goalData = { issueTitle: title, issueGoal, successCriteria, successCriteriaEntries: criteriaReading.entries, labels };

// ── 2. Pre-flight SSH checks ──

let preflightResults: Record<string, any> | undefined;
// Through the loader: this read named the monolith only, so a consumer on the
// directory layout got no pre-flight checks and no preloaded brief contexts,
// and the workflow fell back to ceremony agents without reporting why. The
// `|| echo "{}"` shape ADR-002 D1 names is the same defect one file over.
const config = tryLoadRungateConfig(projectRoot) as Record<string, any> | null;
if (config) {
  const remoteHosts = config.remoteHosts || {};
  if (Object.keys(remoteHosts).length > 0) {
    preflightResults = {};
    for (const [name, hostConfig] of Object.entries(remoteHosts) as [string, any][]) {
      if (!hostConfig.host) continue;
      const sshArgs = [
        "-o", "ConnectTimeout=5",
        "-o", "StrictHostKeyChecking=accept-new",
        hostConfig.host,
        hostConfig.preFlightCmd || "hostname",
      ];
      try {
        const output = execFileSync("ssh", sshArgs, { encoding: "utf-8", timeout: 10000 }).trim();
        preflightResults[name] = { reachable: true, output, host: hostConfig.host, purpose: hostConfig.purpose };
      } catch (e: any) {
        preflightResults[name] = { reachable: false, output: e.stderr || e.message, host: hostConfig.host, purpose: hostConfig.purpose };
      }
    }
  }

  // ── 3. Preload brief contexts ──

  const roles = config.roles || {};
  const preloadedContexts: Record<string, { paths: string[]; rules: string[] }> = {};

  for (const [role, roleConfig] of Object.entries(roles) as [string, any][]) {
    const briefPath = roleConfig.brief
      ? join(projectRoot, roleConfig.brief)
      : join(projectRoot, `.claude/agents/${role}.md`);

    if (!existsSync(briefPath)) {
      preloadedContexts[role] = { paths: [], rules: [] };
      continue;
    }

    const briefContent = readFileSync(briefPath, "utf-8");

    // Extract context paths from ## Context section
    const paths: string[] = [];
    const contextMatch = briefContent.match(/^## Context\s*\n([\s\S]*?)(?=^## |\Z)/m);
    if (contextMatch) {
      const contextLines = contextMatch[1].split("\n");
      for (const line of contextLines) {
        const pathMatch = line.match(/[`"]?([/~][\w./-]+\.\w+)[`"]?/);
        if (pathMatch) paths.push(pathMatch[1]);
      }
    }

    // Extract reinforcement rules from YAML frontmatter tiers
    const rules: string[] = [];
    const fmMatch = briefContent.match(/^---\s*\n([\s\S]*?)\n---/);
    if (fmMatch) {
      try {
        const reinforcementSections: string[] = [];
        // Try inline array format: reinforcement: ['Testing Rules', 'Other']
        const inlineMatch = fmMatch[1].match(/reinforcement:\s*\[([^\]]+)\]/);
        if (inlineMatch) {
          const items = inlineMatch[1].matchAll(/['"]([^'"]+)['"]/g);
          for (const item of items) reinforcementSections.push(item[1]);
        } else {
          // Try multi-line format: reinforcement:\n  - Testing Rules
          const multiMatch = fmMatch[1].match(/reinforcement:\s*\n((?:\s+-\s+.+\n)*)/);
          if (multiMatch) {
            const items = multiMatch[1].matchAll(/^\s+-\s+['"]?(.+?)['"]?\s*$/gm);
            for (const item of items) reinforcementSections.push(item[1]);
          }
        }
        for (const sectionName of reinforcementSections) {
          const sectionRegex = new RegExp(
            `^## ${sectionName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*\\n([\\s\\S]*?)(?=\\n## |\\Z)`,
            "m"
          );
          const sectionMatch = briefContent.match(sectionRegex);
          if (sectionMatch) {
            const lines = sectionMatch[1].split("\n");
            let seenBlank = false;
            for (const line of lines) {
              if (line.trim() === "") { seenBlank = true; continue; }
              if (seenBlank) break;
              const ruleMatch = line.match(/^\s*[-*\d.]+\s+(.+)/);
              if (ruleMatch) rules.push(ruleMatch[1].trim());
            }
          }
        }
      } catch {
        // Parse failure — skip reinforcement
      }
    }

    preloadedContexts[role] = { paths, rules };
  }

  // ── 4. Prior branch detection ──
  // refName is the git-resolvable ref; branch is the bare push target (#164).
  // commitCount is null when git could not count — not 0, which would claim
  // the prior branch holds nothing.
  //
  // behindCount/isBehind/isMerged travel with it (#185): ship.js refuses to
  // push onto a branch that is behind the base or already merged into it, and
  // a transport that drops those fields hands the refusal an unknown, which it
  // also refuses. Same null rule — an absent measurement stays null.
  let priorBranch:
    | {
        branch: string;
        refName: string;
        commitCount: number | null;
        behindCount: number | null;
        isBehind: boolean | null;
        isMerged: boolean | null;
      }
    | undefined;
  try {
    // Prior branch detection requires harness lib — try direct import.
    // No shell, and the values travel in the environment, never in the code
    // text (#3990, js/shell-command-injection-from-environment). A failure
    // throws into the catch below, which leaves priorBranch unset.
    const harnessRoot = getArg("harness-root") || resolve(projectRoot);
    const detectResult = execFileSync(
      "bun",
      [
        "-e",
        "const { detectPriorBranch } = await import(process.env.PG_HARNESS_ROOT + '/lib/prior-branch.ts'); " +
          "const r = await detectPriorBranch({ issueNumber: Number(process.env.PG_ISSUE), projectRoot: process.env.PG_PROJECT_ROOT, runTests: false }); " +
          "console.log(JSON.stringify(r))",
      ],
      {
        encoding: "utf-8",
        timeout: 15000,
        cwd: projectRoot,
        stdio: ["ignore", "pipe", "ignore"],
        env: {
          ...process.env,
          PG_HARNESS_ROOT: harnessRoot,
          PG_ISSUE: String(issue),
          PG_PROJECT_ROOT: resolve(projectRoot),
        },
      }
    ).trim();
    const parsed = JSON.parse(detectResult);
    if (parsed.branch) {
      priorBranch = {
        branch: parsed.branch,
        refName: parsed.refName || parsed.branch,
        commitCount: parsed.commitCount ?? null,
        behindCount: parsed.behindCount ?? null,
        isBehind: parsed.isBehind ?? null,
        isMerged: parsed.isMerged ?? null,
      };
    }
  } catch {
    // Prior branch detection failed — workflow will fall back to agent
  }

  console.log(JSON.stringify({ goalData, preflightResults, preloadedContexts, priorBranch }, null, 2));
} else {
  console.log(JSON.stringify({ goalData }, null, 2));
}
