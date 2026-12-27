import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "fs";
import { tmpdir } from "os";
import { dirname, isAbsolute, join, normalize, relative } from "path";

import { resolveConfig } from "./config-loader";
import { managedBlockAt, managedBlocks, managedPreamble } from "./scaffold/managed-workflow";
import { createCiWorkflows } from "./scaffold/steps";
import type { SplitDemotionDecision } from "./scaffold/ai-review-findings";

/**
 * #5253: a blocking finding on a consumer file that rungate wrote and stamped
 * "Managed by rungate — do not edit", at lines equal to what the running
 * rungate generates for that consumer, is rungate's to fix and not the pull
 * request's. The consumer cannot change those lines: a hand edit fails the
 * scaffold check its approvals require (a consumer pin bump, round 2, #5253).
 *
 * The decision is made on the BLOCK the cited line sits in (one job, or one
 * top-level section; `managedBlockAt`), compared byte for byte with the same
 * block of the file this rungate generates from the consumer's own config. The
 * rungate that runs is the one the consumer pinned (the review step is
 * `bunx rungate@<pin>`), so "generated" means what the pin generates. A block
 * that differs (a hand edit, a stale scaffold) is the consumer's and blocks as
 * it does today.
 *
 * What it will not say: anything it could not measure. A managed file whose
 * generated twin could not be produced or compared keeps blocking and says
 * UNMEASURED, never a quiet pass.
 */

export type ManagedOutputGate = (finding: unknown) => SplitDemotionDecision | null;

type Generated = { files: Map<string, string> } | { unmeasured: string };

/** The workflow files this rungate generates from `root`'s own config, keyed by repository path, or why not. */
export function generatedWorkflows(root: string): Generated {
  let resolution: ReturnType<typeof resolveConfig>;
  try {
    resolution = resolveConfig(root);
  } catch (e) {
    return { unmeasured: `the rungate config under the checkout could not be read: ${(e as Error).message}` };
  }
  if (resolution.status === "absent") return { unmeasured: "the checkout has no rungate config to generate its workflows from" };

  const made = (() => {
    try {
      return mkdtempSync(join(tmpdir(), "rungate-managed-output-"));
    } catch (e) {
      return e as Error;
    }
  })();
  if (made instanceof Error) return { unmeasured: `a scratch directory to generate in could not be made: ${made.message}` };
  const scratch: string = made;
  try {
    try {
      const target = join(scratch, relative(root, resolution.path));
      mkdirSync(dirname(target), { recursive: true });
      cpSync(resolution.path, target, { recursive: true });
      // Every file at the checkout's top level is an input the generators may read
      // (package.json, .bun-version, tsconfig.json, a Makefile, a lockfile): a twin
      // generated without one would differ and keep a finding blocking, unsaid.
      cpSync(root, scratch, { recursive: true, filter: src => src === root || statSync(src).isFile() });
    } catch (e) {
      return { unmeasured: `the config could not be copied to generate from: ${(e as Error).message}` };
    }
    const actions: string[] = [];
    try {
      // No file exists in the scratch directory, so what lands is the generator's own output, never a merge.
      createCiWorkflows(scratch, actions);
    } catch (e) {
      return { unmeasured: `the workflow generators refused this config: ${(e as Error).message}` };
    }
    const refused = actions.filter(a => a.startsWith("REFUSED:"));
    if (refused.length > 0) return { unmeasured: `the workflow generators refused: ${refused.join("; ")}` };
    const dir = join(scratch, ".github", "workflows");
    const files = new Map<string, string>();
    try {
      if (existsSync(dir)) {
        for (const f of readdirSync(dir).filter(n => n.endsWith(".yml")).sort()) {
          files.set(`.github/workflows/${f}`, readFileSync(join(dir, f), "utf-8"));
        }
      }
    } catch (e) {
      return { unmeasured: `the generated workflows could not be read back: ${(e as Error).message}` };
    }
    if (files.size === 0) return { unmeasured: "the workflow generators wrote no workflow file" };
    return { files };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** A block's lines with the blank lines that only separate it from the next one removed. */
function trimmed(lines: readonly string[]): string[] {
  let end = lines.length;
  while (end > 0 && lines[end - 1].trim() === "") end--;
  return lines.slice(0, end);
}

/**
 * The gate for one checkout. `linesOf` is the bounded reader the other
 * suppression gates share (a cited file's lines at the PR head, or `null`).
 * Returns `null` for a finding it has nothing to say about: no citable file or
 * line, a file it cannot read, a file with no managed banner, or a managed block
 * that differs from the generated one. Generation runs once, on the first managed finding.
 */
export function managedOutputGate(
  root: string,
  linesOf: (file: string) => readonly string[] | null,
  generate: (root: string) => Generated = generatedWorkflows,
): ManagedOutputGate {
  let generated: Generated | null = null;
  return (finding: unknown): SplitDemotionDecision | null => {
    if (typeof finding !== "object" || finding === null) return null;
    const { file, line } = finding as { file?: unknown; line?: unknown };
    if (typeof file !== "string" || typeof line !== "number" || !Number.isInteger(line) || line < 1) return null;
    const rel = normalize(file).replace(/^(\.\/)+/, "");
    if (isAbsolute(rel) || rel.startsWith("..")) return null;
    const lines = linesOf(rel);
    if (lines === null) return null;
    const text = lines.join("\n");
    if (managedPreamble(text).length === 0) return null;

    const unmeasured = (why: string): SplitDemotionDecision => ({
      demote: false,
      unmeasured: true,
      reason: `UNMEASURED: ${rel} is managed by rungate, but ${why}, so whether its cited lines are unchanged generated output was not read; the finding keeps blocking (#5253)`,
    });
    generated ??= generate(root);
    if ("unmeasured" in generated) return unmeasured(generated.unmeasured);
    const twin = generated.files.get(rel);
    if (twin === undefined) return unmeasured(`this rungate generates no ${rel}`);
    const mine = managedBlockAt(text, line);
    const theirs = managedBlocks(twin);
    if (mine === null || theirs === null) return unmeasured("the file could not be split into the blocks it is compared by");
    const same = theirs.find(b => b.id === mine.id);
    if (same === undefined) return null;
    const a = trimmed(mine.lines);
    const b = trimmed(same.lines);
    if (a.length !== b.length || a.some((l, i) => l !== b[i])) return null;
    return {
      demote: true,
      managedOutput: true,
      reason:
        `${rel} (${mine.id}) is unchanged from what rungate generates for this repository: managed output ` +
        `the consumer cannot edit, owned by rungate (hornjason/rungate), so the fix is there and not in this pull request`,
    };
  };
}

/**
 * The split gate and the managed-output gate as one `SplitDemotionGate`: the
 * replay (#4062) keeps no other gate, so its question is answered by the same
 * function the adjudicator asks (#5253, requirement 4). The split gate decides
 * first; its own refusal reason stands when a split reply names the thread.
 */
export function withManagedOutput(
  split: ((finding: unknown) => SplitDemotionDecision) | null,
  managed: ManagedOutputGate | null,
): ((finding: unknown) => SplitDemotionDecision) | null {
  if (managed === null) return split;
  return (finding: unknown): SplitDemotionDecision => {
    const s = split === null ? null : split(finding);
    if (s?.demote) return s;
    const m = managed(finding);
    if (m !== null && (m.demote || (m.unmeasured === true && s?.splitReplied !== true))) return m;
    return s ?? { demote: false, reason: "" };
  };
}
