import { spawnSync } from "child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, isAbsolute, join, normalize, relative } from "path";

import { resolveConfig, RUNGATE_CONFIG_IGNORE_PATHS } from "./config-loader";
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
 * top-level section; `managedBlockAt`), compared with the same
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

/**
 * What the gate reads of the pull request itself: the head commit's files and
 * the two commits. The checkout holds the BASE's config (the restore step puts
 * it there), so the head's one honoured key, `ci.reviewPin`, is read from here.
 */
export type ManagedOutputHead = {
  headLinesOf: (file: string) => readonly string[] | null;
  revisions: { head: string | null; base: string | null };
};

/** The workflow files this rungate generates from `root`'s own config, keyed by repository path, or why not. */
export function generatedWorkflows(root: string, head: ManagedOutputHead): Generated {
  const read = (() => {
    try {
      return resolveConfig(root);
    } catch (e) {
      return e as Error;
    }
  })();
  if (read instanceof Error) return { unmeasured: `the rungate config under the checkout could not be read: ${read.message}` };
  const resolution = read;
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
      // Every file at the BASE's top level is an input the generators may read (package.json,
      // .bun-version, tsconfig.json, a Makefile, a lockfile): a twin generated without one would
      // differ and keep a finding blocking, unsaid. They come from the base commit, never the
      // checkout, whose top level is the PR head's: a head-side input must not make its own twin.
      const inputs = baseTopLevel(root, head.revisions.base, scratch);
      if (inputs !== null) return { unmeasured: inputs };
      if (head !== undefined) {
        // The base's config, with the HEAD's ci.reviewPin and no other head key: a pin bump
        // is the one config change a consumer's pull request makes that moves the generated text.
        const file = resolution.source === "directory" ? RUNGATE_CONFIG_IGNORE_PATHS[0] : RUNGATE_CONFIG_IGNORE_PATHS[1];
        const headText = head.headLinesOf(file);
        let pin: unknown;
        if (headText === null) {
          return { unmeasured: `the PR head's ${file} could not be read, so its ci.reviewPin was not read` };
        } else {
          let parsed: unknown;
          try {
            parsed = JSON.parse(headText.join("\n"));
          } catch (e) {
            return { unmeasured: `the PR head's ${file} could not be parsed to read its ci.reviewPin: ${(e as Error).message}` };
          }
          if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
            return { unmeasured: `the PR head's ${file} is not a JSON object, so its ci.reviewPin was not read` };
          }
          const ci = (parsed as { ci?: unknown }).ci;
          if (ci !== null && typeof ci === "object" && !Array.isArray(ci)) pin = (ci as { reviewPin?: unknown }).reviewPin;
        }
        const baseFile = join(scratch, file);
        const config = JSON.parse(readFileSync(baseFile, "utf-8")) as { ci?: Record<string, unknown> };
        const ci = config.ci !== null && typeof config.ci === "object" && !Array.isArray(config.ci) ? { ...config.ci } : {};
        if (pin === undefined) delete ci.reviewPin;
        else ci.reviewPin = pin;
        config.ci = ci;
        const staged = join(scratch, "pinned-config.json");
        writeFileSync(staged, `${JSON.stringify(config, null, 2)}\n`);
        cpSync(staged, baseFile);
        rmSync(staged);
      }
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

/**
 * Is the checkout itself the generator? In rungate's own repository the code that writes the managed
 * workflows is the checkout's own (`lib/scaffold/steps.ts`), so a pull request can edit what "generated"
 * means and no twin built here is independent of it. In a consumer the generator is the pinned package,
 * which the pull request cannot edit. Read from the BASE commit, so a head cannot hide it or fake it.
 * Cannot tell is UNMEASURED, never "no".
 */
function checkoutIsGenerator(root: string, base: string | null): { generator: boolean } | { unmeasured: string } {
  if (base === null) return { unmeasured: "the PR base commit was not readable, so whether this checkout is the generator was not read" };
  const r = spawnSync("git", ["-C", root, "ls-tree", "--name-only", base, "--", GENERATOR_MARKER], { encoding: "utf-8" });
  if (r.status !== 0 || typeof r.stdout !== "string") return { unmeasured: "git could not list the base commit to tell whether this checkout is the generator" };
  return { generator: r.stdout.trim() !== "" };
}

/** A file only rungate's own repository has: the scaffold step that writes every managed workflow. */
const GENERATOR_MARKER = "lib/scaffold/steps.ts";

/** Extract the base commit's top-level files into `dest`; `null` when it worked, else why not. */
function baseTopLevel(root: string, base: string | null, dest: string): string | null {
  if (base === null) return "the PR base commit was not readable, so its top-level inputs were not read";
  const tree = spawnSync("git", ["-C", root, "ls-tree", "-z", base], { encoding: "utf-8" });
  if (tree.status !== 0 || typeof tree.stdout !== "string") return "git could not list the base commit's top level";
  const names = tree.stdout.split("\0").filter(e => e.startsWith("100")).map(e => e.slice(e.indexOf("\t") + 1));
  if (names.length === 0) return null;
  const tar = spawnSync("git", ["-C", root, "archive", "--format=tar", base, "--", ...names], { maxBuffer: 256 * 1024 * 1024 });
  if (tar.status !== 0) return "git could not archive the base commit's top-level files";
  const out = spawnSync("tar", ["-x", "-C", dest], { input: tar.stdout });
  return out.status === 0 ? null : "the base commit's top-level files could not be extracted";
}

/** A file's lines with trailing blank lines removed: the one difference ignored in the comparison (every other line must equal the twin's, character for character). */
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
  head: ManagedOutputHead,
  generate: (root: string, head: ManagedOutputHead) => Generated = generatedWorkflows,
): ManagedOutputGate {
  let generated: Generated | null = null;
  let isGenerator: { generator: boolean } | { unmeasured: string } | null = null;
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
    // In rungate's own repository the generator is the checkout's own code: nothing is demoted there.
    isGenerator ??= checkoutIsGenerator(root, head.revisions.base);
    if ("unmeasured" in isGenerator) return unmeasured(isGenerator.unmeasured);
    if (isGenerator.generator) return null;
    generated ??= generate(root, head);
    if ("unmeasured" in generated) return unmeasured(generated.unmeasured);
    const twin = generated.files.get(rel);
    if (twin === undefined) return unmeasured(`this rungate generates no ${rel}`);
    // The WHOLE file is compared, not the cited block: a hand edit anywhere makes the
    // file the consumer's, and the scaffold check it fails is theirs to clear.
    const mine = managedBlockAt(text, line);
    if (mine === null) return unmeasured("the file could not be split into the blocks it is named by");
    const a = trimmed(lines);
    const b = trimmed(twin.split("\n"));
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
    if (m !== null && m.demote) return m;
    if (m !== null && m.unmeasured === true) {
      // A split reply keeps its own refusal reason, and the managed-output check's UNMEASURED rides on it:
      // the flag is never dropped (#5253).
      return s?.splitReplied === true ? { ...s, unmeasured: true, reason: `${s.reason}; ${m.reason}` } : m;
    }
    return s ?? { demote: false, reason: "" };
  };
}
