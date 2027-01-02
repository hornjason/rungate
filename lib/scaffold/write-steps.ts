/**
 * Every step that writes, as one callable body (#398).
 *
 * This used to be the inside of `if (fix) { … }` in
 * `scripts/scaffold-project.ts`, with a four-`existsSync` `else` standing in
 * for it during an audit. Those two branches shared no code, so they could
 * only agree by somebody keeping them in step, and the measured disagreement
 * was 28 paths to 0.
 *
 * Pulling the body out here is what lets audit RUN it against a clone instead
 * of predicting it — see `lib/scaffold/rehearsal.ts`. Nothing about the
 * ordering changed in the move, including the two comments that explain why
 * particular steps sit where they do (#72, #123); they are load-bearing and
 * are carried verbatim.
 */

import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { dirname, isAbsolute, join, relative, sep } from "path";
import { ADR_TEMPLATE_PATH, processFiles, WORK_LOOP_COMMAND_PATH } from "./process-files";
import { acceptGeneratedAdvice, decideRuleWrite } from "../rule-provenance";
import { isHarnessItself } from "../harness-identity";
import { localCalendarDay } from "../local-calendar-day";
import { agentTestCommand, testCommandDecision } from "../test-command";
import { configLocation, resolveConfig } from "../config-loader";

import {
  safeDir,
  safeWrite,
  regenerateOwned,
  generateAgentsMdContent,
  refreshScopedRulesStep,
  refreshAgentsMd,
  injectEnvironmentSection,
  environmentSectionFor,
  insertEnvironmentSection,
  generateConformityTest,
  generateAgentBriefsStep,
  generateOrAuditProjectHarness,
  generateCodeMapStep,
  copySpecTemplateIfEmpty,
  createGitignore,
  createTsconfig,
  generateProjectState,
  createClaudeMdBridge,
  seedSuccessDoc,
  createCiWorkflows,
  createGitHooks,
  deployHooksToConsumers,
  addPaiHarnessDevDep,
  createPackageManifest,
  ensureModuleType,
  ensurePackageTestScript,
  reportExternalAdoptionStep,
  reportInstructionSurfaceStep,
  runAuditSpecsFix,
  postScaffoldCommit,
} from "./steps";
import {
  addFrontmatterToSpecs, addFrontmatterToAdrs, detectOversizedSpecs,
  checkGovernsAlignment, detectMisplacedSpecs, detectUnconvertedSpecs,
} from "../validators/spec-validators";
import { ensureConfigTrackable, reportIgnoredOwnedFiles } from "../config-trackable";
import type { ProjectType } from "../generators/types";
import { DEFAULT_PROFILE, isStepIncluded, PROFILE_RECORD_PATH, profileRecord, type ScaffoldProfile } from "./profiles";
import { deferUndeclaredSpecs } from "./spec-scope";
import { AGENTS_MD_KEPT_PATH, OWNED_FILES, decideAgentsMdKeep } from "./owned-files";

export interface WriteStepOptions {
  force?: boolean;
  commit?: boolean;
  /**
   * True when running against a disposable clone. The two steps that reach
   * outside the tree are skipped — see `STEPS_NOT_REHEARSED` in
   * `./rehearsal.ts`, which carries the reason for each.
   */
  rehearsing?: boolean;
  /**
   * How much of the harness this project opted into. Orthogonal to
   * `projectType`, which selects WHICH generators run; this selects whether
   * the harness-only ones run at all. See `STEPS_NOT_MINIMAL` in
   * `./profiles.ts`, which carries the reason for each exclusion.
   */
  profile?: ScaffoldProfile;
  /**
   * Opt OUT of the mechanical fixes (#42 SC-4). Default on, because a
   * re-scaffold that reports a gap it could have closed is a worse onboarding
   * than one that closes it.
   */
  autoFix?: boolean;
  /**
   * Opt IN to removing consumers the source scan did not find (#42 SC-2).
   *
   * Deliberately NOT covered by `autoFix`'s opt-out default — see
   * `pruneStaleConsumers`. Adding a frontmatter line and deleting a config
   * entry are not in the same risk class, and one flag governing both would
   * make the safe default impossible to express.
   */
  pruneConsumers?: boolean;
  /**
   * The calendar day AGENTS.md is stamped with when its body changes
   * (default `localCalendarDay()`). Injected so a test can cross a day
   * boundary without touching the clock (#5134).
   */
  today?: string;
}

/**
 * The project's rungate config exists and cannot be read (#2520). Thrown
 * before the scaffold writes anything, so the tree is left as it was.
 *
 * Refuse, never repair: `.claude/rules/config-access.md` holds that a corrupt
 * config is never a missing one and that no default is substituted for it, and
 * a "repair" of a hand-edited config is a default substituted for someone's
 * deliberate setting. Measured before this: both a non-JSON config and one
 * failing the schema escaped as a raw stack trace, naming no file.
 */
export class ScaffoldConfigUnreadable extends Error {
  constructor(
    readonly location: string,
    readonly reason: string,
  ) {
    super(`scaffold: UNMEASURED — ${location} could not be read (${reason}). Nothing was written; fix it and run the scaffold again.`);
    this.name = "ScaffoldConfigUnreadable";
  }

  /**
   * The same refusal, naming the path under `to` that this one names under
   * `from`. For a refusal raised inside a rehearsal clone, which is deleted
   * before the refusal prints (review, PR #2553). A location outside `from`,
   * or one that is not a path, is returned as it was.
   */
  relocated(from: string, to: string): ScaffoldConfigUnreadable {
    if (!isAbsolute(this.location)) return this;
    const rel = relative(from, this.location);
    if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return this;
    return new ScaffoldConfigUnreadable(join(to, rel), this.reason);
  }
}

/** One readable line for why the config did not load: a schema's issues by path, else the error's first line. */
function configFailureReason(err: unknown): string {
  const issues = (err as { issues?: { path?: unknown[]; message?: string }[] })?.issues;
  if (Array.isArray(issues) && issues.length > 0) {
    return issues.map(i => `${(i.path ?? []).join(".") || "(root)"}: ${i.message ?? "invalid"}`).join("; ");
  }
  return String((err as Error)?.message ?? err).split("\n")[0]!;
}

/**
 * Refuse, by name, a project whose rungate config exists and cannot be read.
 * A tree with no config is normal here — scaffolding one is the run's job —
 * and passes.
 *
 * Exported for the CLI, which calls it on the REAL project before an audit
 * clones it: the clone is deleted before the refusal prints, so a refusal
 * raised inside it would name a file that no longer exists (review, PR #2553).
 */
export function assertScaffoldConfigReadable(projectPath: string): void {
  try {
    resolveConfig(projectPath);
  } catch (err) {
    throw new ScaffoldConfigUnreadable(configLocation(projectPath) ?? "the rungate config", configFailureReason(err));
  }
}

/**
 * Keep a hand-written AGENTS.md's bytes before the regenerate drops them (#5489).
 * Returns whether AGENTS.md may be written now: false only when the old bytes
 * needed keeping and are not on disk, which a `PRESERVED:` line then says. A
 * link or a non-file at AGENTS.md is left to `regenerateOwned`'s own refusal,
 * and nothing is read through it.
 */
function keepHandWrittenAgentsMd(projectPath: string, generated: string, actions: string[]): boolean {
  const source = join(projectPath, "AGENTS.md");
  let existing: string | null = null;
  try {
    if (lstatSync(source).isFile()) {
      const raw = readFileSync(source);
      existing = raw.toString("utf-8");
      // A file that is not valid UTF-8 cannot be kept byte for byte through a string write, so it is
      // withheld, not mangled: the decoded copy would replace bytes the regenerate then overwrites.
      if (!Buffer.from(existing, "utf-8").equals(raw)) {
        // Gated on the file being hand-written (no generated heading), never on what it would drop:
        // an invalid byte on a retained line (inside Hard Constraints) is also rewritten as U+FFFD.
        if (!/^## Project Identity\s*$/m.test(existing)) {
          actions.push(
            `PRESERVED: AGENTS.md left as it is — it is not valid UTF-8, so it cannot be kept byte for byte in ` +
              `${AGENTS_MD_KEPT_PATH}. Re-save it as UTF-8 and re-run.`,
          );
          return false;
        }
        return true;
      }
    }
  } catch {
    existing = null;
  }
  const keep = decideAgentsMdKeep(existing, generated);
  if (!keep.keep || existing === null) return true;

  const target = join(projectPath, AGENTS_MD_KEPT_PATH);
  let onDisk: "absent" | "same" | "other" = "absent";
  try {
    const st = lstatSync(target);
    onDisk = st.isFile() && readFileSync(target, "utf-8") === existing ? "same" : "other";
  } catch {
    onDisk = "absent";
  }
  if (onDisk === "other") {
    actions.push(
      `PRESERVED: AGENTS.md left as it is — ${AGENTS_MD_KEPT_PATH} already holds other bytes or is not a plain file, ` +
        `so the old AGENTS.md has nowhere to be kept. Move or delete ${AGENTS_MD_KEPT_PATH} and re-run.`,
    );
    return false;
  }
  if (onDisk === "absent") {
    safeWrite(target, existing, AGENTS_MD_KEPT_PATH, actions);
    try {
      if (readFileSync(target, "utf-8") !== existing) throw new Error("not written");
    } catch {
      actions.push(`PRESERVED: AGENTS.md left as it is — ${AGENTS_MD_KEPT_PATH} could not be written, so the old AGENTS.md has nowhere to be kept.`);
      return false;
    }
  }
  actions.push(
    `KEPT: AGENTS.md as it was, in ${AGENTS_MD_KEPT_PATH} — ${keep.dropped} line(s) of it are not in the generated file; ` +
      `move the rules you want agents to follow under ## Hard Constraints (every scaffold keeps that section), ` +
      `or run \`rungate extract-constraints .\` to list the ones it can read`,
  );
  return true;
}

export function runScaffoldWriteSteps(
  projectPath: string,
  projectType: ProjectType,
  actions: string[],
  opts: WriteStepOptions = {},
): void {
  const { force = false, commit = false, rehearsing = false, profile = DEFAULT_PROFILE, autoFix = true, pruneConsumers = false, today = localCalendarDay() } = opts;

  // #2520: read the config once, before anything is written.
  assertScaffoldConfigReadable(projectPath);

  // Phase 0: Security and directory setup
  createGitignore(projectPath, actions);
  // AFTER `createGitignore` and not before: the negation only works as the
  // LAST matching rule, and `createGitignore` appends (#505).
  ensureConfigTrackable(projectPath, actions);
  safeDir(join(projectPath, "specs"), "specs", actions);
  safeDir(join(projectPath, "reference"), "reference", actions);
  safeDir(join(projectPath, ".github"), ".github", actions);
  safeDir(join(projectPath, ".github", "workflows"), ".github/workflows", actions);
  safeDir(join(projectPath, "scripts"), "scripts", actions);
  safeDir(join(projectPath, "docs"), "docs", actions);
  safeDir(join(projectPath, "docs", "adr"), "docs/adr", actions);
  writeProcessFiles(projectPath, actions, undefined, profile);

  // Always `test`, never `tests` (#3807): the generated `gates.yml`, the pre-push hook (`PRE_PUSH_SUITE`) and the owned-files entry all name `test/scaffold-conformity.test.ts`, so a suite written anywhere else is a file none of them runs.
  const testDirName = "test";
  safeDir(join(projectPath, testDirName), testDirName, actions);

  // First of the four, #5271 (SC-73): a tree with no manifest gets one before the type field, the
  // AGENTS.md write and the workflows look at `package.json` (`writeProcessFiles` above reads it too,
  // and gets the same "bun test" this writes).
  // #5414 (SC-97): every type gets one. The generated pre-push hook and conformity suite need `bun install` and `rungate` in node_modules, which a tree with no manifest cannot have; the type is read as the run leaves the tree (`willWriteManifest` in scripts/scaffold-project.ts), so run 2 reads what run 1 did.
  createPackageManifest(projectPath, actions);

  // Before Phase 0.5 and before createCiWorkflows on purpose (#72): both decide
  // whether to emit a type check by looking for tsconfig.json on disk.
  createTsconfig(projectPath, actions);

  // Before Phase 0.5 too: AGENTS.md names ESM from the manifest's `type`, so a field written after it makes the second run differ from the first (SC-364).
  // #5105 workflow: always. #5188 code: only when git lists no .js file (an OWED line otherwise).
  // A manifest this run wrote has no type yet, so a workflow tree gets the same `.js` guard (#5271 review).
  // #5414: infra and content trees get a manifest now too, and PKG-2 fails on one with no type field, so every type that gets one reads the same guard.
  ensureModuleType(projectPath, actions, { guardJs: true });

  // Same reason, #5470 (SC-73): AGENTS.md names Bun from `scripts.test`, and a manifest `bun init` wrote has no `scripts`, so `addPaiHarnessDevDep` (Phase 3) added the field after AGENTS.md and run 2 rewrote the Tech line. One rule (#3816): a set `scripts.test` is never touched.
  ensurePackageTestScript(projectPath, actions, { early: true });

  // Phase 0.5: Generate AGENTS.md
  const generatedAgentsMd = generateAgentsMdContent(projectPath, projectType, actions, profile, today);
  // The Environment section is part of the document the write decides on, not
  // something added to the file afterwards (#5134): decided from a body without
  // it, the next run compared unlike documents, declined the stamp carry, and
  // moved `updated:` with nothing else different.
  const environment = environmentSectionFor(projectPath);
  const agentsMd = environment === null ? generatedAgentsMd : insertEnvironmentSection(generatedAgentsMd, environment);
  // Through the owned-file writer, not a bare `writeFileSync` (#568). Two
  // things were missing here and both were invisible: the Hard Constraints
  // section the spec guarantees survives regeneration, and the symlink
  // refusal every other owned file has had since #507 — a raw write FOLLOWS
  // a link, so an `AGENTS.md ->` anywhere was a write outside the project.
  // #5489: a hand-written AGENTS.md (no `## Project Identity`) loses every line outside Hard Constraints
  // here, so its bytes go to AGENTS_MD_KEPT_PATH first, and AGENTS.md is written only once they are on disk.
  const agentsMdWritable = keepHandWrittenAgentsMd(projectPath, agentsMd, actions);
  if (agentsMdWritable) {
    regenerateOwned(join(projectPath, "AGENTS.md"), agentsMd, "AGENTS.md", actions, "section-preserving");
  }
  refreshAgentsMd(projectPath, projectType, actions);

  // Phase 0.6: Create copilot instructions
  const copilotInstructions = `# Copilot Instructions\n\nRead [AGENTS.md](../AGENTS.md) for project context, key files, specs, and workflow.\n\nAll project knowledge lives in AGENTS.md. Start there.\n`;
  safeWrite(join(projectPath, ".github", "copilot-instructions.md"), copilotInstructions, ".github/copilot-instructions.md", actions);

  // Phase 0.7: regenerate the conformity test. Strategy passed, not looked up — the label names the directory, and a project scaffolded before #3807 holds its suite in `tests/` (#208).
  const conformityBody = generateConformityTest(projectPath);
  regenerateOwned(join(projectPath, testDirName, "scaffold-conformity.test.ts"), conformityBody, `${testDirName}/scaffold-conformity.test.ts`, actions, "regenerate");
  // A suite an earlier scaffold put in `tests/` is kept current rather than left to go stale beside the new one (#3807).
  if (existsSync(join(projectPath, "tests", "scaffold-conformity.test.ts"))) {
    regenerateOwned(join(projectPath, "tests", "scaffold-conformity.test.ts"), conformityBody, "tests/scaffold-conformity.test.ts", actions, "regenerate");
  }

  // Validators. These used to run outside the `if (fix)` block with a `{ fix }`
  // flag, which is why `addFrontmatterToSpecs` is the one step audit ever
  // reported anything from.
  if (autoFix) {
    addFrontmatterToSpecs(join(projectPath, "specs"), actions);
    addFrontmatterToAdrs(join(projectPath, "docs", "adr"), actions);
  } else {
    // Named, not silent. A run that declined to fix and said nothing is
    // indistinguishable from one that had nothing to fix (#208, SC-819).
    actions.push("SKIP: auto-fix of spec and ADR frontmatter (--no-auto-fix)");
  }
  detectOversizedSpecs(join(projectPath, "specs"), actions);
  checkGovernsAlignment(join(projectPath, "specs"), actions);
  detectMisplacedSpecs(projectPath, actions);
  detectUnconvertedSpecs(join(projectPath, "specs"), actions);

  // Phase 0.8: Workflow project setup
  if (projectType === "workflow") {
    const workflowDef = `---
doc-type: spec
testable: false
updated: ${today}
governs: workflow-definition
criteria: none
criteria-reason: a stub for the workflow's author to fill in; it states no requirements until then
---

# Workflow Definition

## Trigger

When should this workflow run?

## Inputs

What inputs does this workflow require?

## Process

What steps does this workflow perform?

## Output

What does this workflow produce?
`;
    safeWrite(join(projectPath, "specs", "WORKFLOW-DEFINITION.md"), workflowDef, "specs/WORKFLOW-DEFINITION.md", actions);
  }

  // Phase 1.5: Harness config + briefs. Harness-only under `minimal` — see
  // STEPS_NOT_MINIMAL for why each is excluded.
  if (isStepIncluded("generateOrAuditProjectHarness", profile)) {
    generateOrAuditProjectHarness(projectPath, actions, { pruneConsumers });
  }
  // A withheld AGENTS.md (#5489) stays byte-identical: this step appends to one that lacks the section.
  if (agentsMdWritable) injectEnvironmentSection(projectPath, actions);
  if (isStepIncluded("generateAgentBriefsStep", profile)) {
    generateAgentBriefsStep(projectPath, actions);
  }

  // Phase 3: Final setup
  copySpecTemplateIfEmpty(join(projectPath, "specs"), actions);
  // #2307: a spec with no board scope is out of every measurement, silently.
  // Both profiles: the measurement is wrong either way.
  deferUndeclaredSpecs(projectPath, actions);
  generateProjectState(projectPath, actions);
  // Both profiles. #485 is about the file existing at all, and `minimal` is
  // the profile the consumer that found the gap was scaffolded with.
  seedSuccessDoc(projectPath, actions);
  runAuditSpecsFix(projectPath, actions);
  addPaiHarnessDevDep(projectPath, actions);
  createClaudeMdBridge(projectPath, actions);
  // See STEPS_NOT_MINIMAL.
  if (isStepIncluded("createCiWorkflows", profile)) {
    createCiWorkflows(projectPath, actions, { force });
  }
  createGitHooks(projectPath, actions);

  // Leaves the tree. See STEPS_NOT_REHEARSED.
  if (!rehearsing) deployHooksToConsumers(projectPath, actions);

  // Phase 3.5: steps that DESCRIBE the project run last, so they describe the tree this run left (#123).
  reportExternalAdoptionStep(projectPath, actions);
  refreshScopedRulesStep(projectPath, projectType, actions, profile);
  // #2860: both profiles, beside the step whose rule set the profile decides,
  // so a later reader (prompt-audit) knows which rules the next run writes.
  regenerateOwned(join(projectPath, PROFILE_RECORD_PATH), profileRecord(profile), PROFILE_RECORD_PATH, actions, "regenerate");
  // #2597 / SC-2796: AFTER the scoped rules are refreshed, so it measures the
  // rules this run left, not the ones it found.
  reportInstructionSurfaceStep(projectPath, actions);
  if (projectType === "code") {
    generateCodeMapStep(projectPath, actions);
  }

  // Last before the commit, so it reads every file this run wrote (#2347).
  reportIgnoredOwnedFiles(projectPath, actions, OWNED_FILES.map(f => f.path));

  // Leaves the tree. See STEPS_NOT_REHEARSED.
  if (!rehearsing) postScaffoldCommit(projectPath, actions, { commit });
}

/**
 * #2048, ADR-014 row 5: the dry-run command and the ADR template, step 2 of
 * the four-step process. The template is regenerated (no marker: every ADR is
 * copied from it, and a provenance line would travel into each copy). The
 * command is a provenance file like a rule — a consumer may tailor it, and a
 * hand edit is preserved and reported rather than overwritten.
 */
export function writeProcessFiles(projectPath: string, actions: string[], templatesDir?: string, profile: ScaffoldProfile = DEFAULT_PROFILE): void {
  // #3512: step 4 names the command AGENTS.md's Rules line names. A config that
  // cannot be read refuses the work loop BY NAME, the reason in its REFUSED line,
  // and the other process files are written (review of #2518): corruption is
  // reported, never read as absence.
  let testCmd: string | undefined;
  let agentTestCmd: string | null = null;
  let unread: string | undefined;
  try {
    testCmd = testCommandDecision(projectPath).command;
    agentTestCmd = agentTestCommand(projectPath);
  } catch (e) {
    unread = `the rungate config could not be read (${(e as Error).message}), so the work loop's test command is unknown`;
  }
  for (const file of processFiles(isHarnessItself(projectPath), templatesDir, testCmd, agentTestCmd, profile)) {
    if (file.path === WORK_LOOP_COMMAND_PATH && unread !== undefined && file.content !== null) {
      actions.push(`REFUSED: ${file.path} (${unread}) — nothing was written`);
      continue;
    }
    if (file.content === null) {
      actions.push(`REFUSED: ${file.path} (${file.why}) — nothing was written`);
      continue;
    }
    const target = join(projectPath, file.path);
    if (file.path === ADR_TEMPLATE_PATH) {
      regenerateOwned(target, file.content, file.path, actions, "regenerate");
      continue;
    }
    // `lstatSync`, not `existsSync`: a write would FOLLOW a link out of the
    // project, and a read of a directory throws EISDIR out of the whole run —
    // the same two refusals `regenerateOwned` makes for every owned file.
    const entry = (() => {
      try {
        return lstatSync(target);
      } catch {
        return null;
      }
    })();
    if (entry !== null && (entry.isSymbolicLink() || !entry.isFile())) {
      actions.push(
        `REFUSED: ${file.path} (${entry.isSymbolicLink() ? "a symbolic link" : "not a regular file"}; the scaffold writes only regular files)`,
      );
      continue;
    }
    mkdirSync(dirname(target), { recursive: true });
    const existing = existsSync(target) ? readFileSync(target, "utf-8") : null;
    const decision = decideRuleWrite(existing, file.content);
    if (decision.action === "preserve") {
      actions.push(`PRESERVED: ${file.path} (${decision.reason}) — generator output withheld; ${acceptGeneratedAdvice(existing)}`);
      continue;
    }
    writeFileSync(target, decision.content!);
    actions.push(`${decision.action === "create" ? "GENERATED" : "UPDATED"}: ${file.path}`);
  }
}
