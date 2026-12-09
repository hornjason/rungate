#!/usr/bin/env bun
/**
 * One mechanical comparison over the class of defect this harness keeps
 * shipping: **a producer and a consumer that must agree, with nothing
 * comparing them** (#626).
 *
 * Twelve defects in one session were that shape. Each was detectable in
 * seconds by reading two files; each cost between a ten-minute hand re-measure
 * and a seventy-minute run. The table is on the issue; the six categories
 * below are drawn from it rather than invented:
 *
 * | Category | The producer | The consumer | The row it comes from |
 * |---|---|---|---|
 * | `command-parity` | `.claude/rungate/config.json` | `AGENTS.md`, `ci.yml`, the scaffold | #621 |
 * | `toolchain-parity` | `.bun-version` / `ci.bunVersion` | every workflow's `setup-bun`, the running runtime | #622, #622b, #622c |
 * | `transport-parity` | the evidence-command transport | `workflows/ship.run.js`'s bundled copy and `workflows/ship.js`'s call sites | #614, #600 |
 * | `probe-honesty` | an external tool's absence | a check reading one boolean | #597 |
 * | `field-reachability` | whatever writes the shared state | every gate that reads it | #530, #611 |
 * | `write-accountability` | code that writes a tracked file | git, and the managed-file table | #624 |
 *
 * ## Three properties, and none of them is the verdict
 *
 * **1. A comparison that could not be performed is UNMEASURED, never PASS.**
 * A check that reads N positions and compares what it found is satisfied by
 * finding nothing in all N — zero strings are trivially all equal. That is the
 * third shape in `.claude/rules/checks-must-be-able-to-fail.md` and the way
 * this check is most likely to die, because most of what it reads is
 * generated: a template edit moves a table row, a regex stops matching, and
 * the category goes quiet rather than red. So every unreadable position is
 * recorded, with WHICH of the three ways it was unreadable — an absent file,
 * an unparseable one, and a declared source that cannot be resolved stay three
 * things. `.claude/rules/config-access.md`: a corrupt config is never a
 * missing config.
 *
 * **2. Every verdict carries its own coverage.** `36/426` and `426/426` are
 * the same PASS today and no reader can tell them apart from the output —
 * that is #492, recorded in the rules file as the reporting fix a scan owes
 * its reader. Each category here reports sites examined over sites visible,
 * so a category that quietly stopped reading four of its six positions says so
 * while still passing.
 *
 * **3. The check is against the contract, not against an artefact.** #530 is
 * the worked example: a permissive store answers yes to every question of the
 * form "is this here", because you put it there. `field-reachability` walks
 * the Zod shape rather than the JSON, and `toolchain-parity` reads what the
 * generator would EMIT rather than only the checked-in copies — which is
 * #622c, where a fix that edited only the committed workflows would have left
 * every scaffolded consumer unpinned.
 *
 * ## What this is not
 *
 * Not a preflight. Two unrelated things in this repository already wear that
 * name — `preflightResults` in `workflows/ship.js` is SSH host reachability,
 * and `lib/release-preflight.ts` is npm release verification — and a third
 * meaning would be its own parity defect.
 *
 * ## Usage
 *
 *   bun scripts/contract-parity.ts [--root <dir>] [--category <name>] [--json]
 *
 * Exits `REFUSE_EXIT` when any category reports a violation or could not be
 * measured. UNMEASURED is not a pass: `0`, `{}`, `null` and silence are all
 * indistinguishable from success, which is the whole subject of this file.
 *
 * ## Where the comparisons live
 *
 * `testCommandAgreement` and the state-contract walk were written as part of
 * `test/test-command-agreement.test.ts` (#621) and `test/state-contract.test.ts`
 * (#317). They are HERE now and those two files import them, so there is one
 * binding per comparison rather than one in a test and a second one in this
 * script — which would be this issue's own defect, committed by the thing
 * built to detect it.
 */
import { execFileSync, spawnSync } from "child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "fs";
import { join, resolve } from "path";
import {
  BUN_VERSION_FILE,
  bunVersionDeclarations,
  bunVersionReading,
  bunVersionSourceLabel,
  declaredBunVersion,
  isPinnedBunVersion,
  setupBunDeclarations,
  setupBunWith,
} from "../lib/bun-version";
import { CLAUDE_CODE_ACTION } from "../lib/claude-code-action";
import { GOOGLE_AUTH_ACTION } from "../lib/google-auth-action";
import { acPayloadReadExpression, acPayloadShellArgument } from "../lib/evidence-command-transport";
import { BUNDLE_END, BUNDLE_START } from "./build-workflow-launch";
import { testCommandDecision } from "../lib/test-command";
import {
  AGENTS_MD,
  CI_YML,
  CONFIG_JSON,
  NoTestCommandError,
  commandDisagreement,
  rungateConfigPath,
  testCommandNamedByAgentsWorkflow,
  testCommandsNamedByAgentsMd,
  testCommandsNamedByCiWorkflow,
  testCommandsNamedByConfig,
  type NamedTestCommand,
} from "../lib/test-command-positions";
import { TOOL_PROBE_OUTCOMES, probeExternalTool, type ToolProbeOutcome } from "../lib/tool-probe";

/**
 * The one exit code every refusal travels through, declared exactly once, so a
 * test can build a mutant copy with it set to 0 and watch a refusal stop
 * refusing — `.claude/rules/checks-must-be-able-to-fail.md`, "For a script
 * whose job is to exit non-zero". Do not inline a literal non-zero exit
 * anywhere below. (The mutant battery itself is #637.)
 */
export const REFUSE_EXIT = 1;

export const REPO_ROOT = join(import.meta.dir, "..");

// ── the shape of a reading ──────────────────────────────────────────────────

export type ParityVerdict = "PASS" | "FAIL" | "UNMEASURED";

/**
 * The three ways a comparison fails to happen. They stay three, because a
 * corrupt config is never a missing config and neither of those is a source
 * that exists, is readable, and points somewhere that is not there.
 */
export const UNMEASURED_KINDS = ["absent-file", "unparseable-file", "unresolved-source"] as const;
export type UnmeasuredKind = (typeof UNMEASURED_KINDS)[number];

export interface Unmeasurable {
  kind: UnmeasuredKind;
  /** The position that could not be read, named so a reader can go and look. */
  site: string;
  reason: string;
  /** Whether this absence is what stops the category reaching a verdict. */
  blocking: boolean;
}

/** One position that was read, and what it said. */
export interface ParitySite {
  site: string;
  value: string;
}

export interface Coverage {
  examined: number;
  visible: number;
  /** Rendered, so two readings cannot look identical in the output (#492). */
  reading: string;
}

export interface CategoryReport {
  category: string;
  title: string;
  verdict: ParityVerdict;
  coverage: Coverage;
  sites: ParitySite[];
  violations: string[];
  unmeasured: Unmeasurable[];
  /** Banked known gaps, with their issue. Present only where a ratchet applies. */
  known?: string[];
}

export interface ContractParityReport {
  root: string;
  verdict: ParityVerdict;
  categories: CategoryReport[];
}

export const PARITY_CATEGORIES = [
  "command-parity",
  "toolchain-parity",
  "transport-parity",
  "probe-honesty",
  "field-reachability",
  "write-accountability",
  "action-pin-parity",
] as const;
export type ParityCategory = (typeof PARITY_CATEGORIES)[number];

/**
 * Assemble a category reading.
 *
 * `visible` is passed in rather than derived from `sites.length`, and that is
 * the whole of property 2: a category that read two of its six positions must
 * report six, or the coverage number is the examined count wearing a fraction.
 */
function categoryReport(
  category: ParityCategory,
  title: string,
  parts: {
    visible: number;
    sites: ParitySite[];
    violations: string[];
    unmeasured: Unmeasurable[];
    known?: string[];
  },
): CategoryReport {
  const examined = parts.sites.length;
  const unmeasured = [...parts.unmeasured];
  // "Nothing was examined" is recorded as a blocking absence rather than
  // asked as a second question beside the first. Two deciders answering
  // "may this report PASS" are behaviourally one, and a mutation of either
  // leaves the other holding every case up — the fourth shape in
  // `.claude/rules/checks-must-be-able-to-fail.md`, measured here: zeroing
  // the `blocking` reading left the empty-reading case green on its own.
  if (examined === 0 && !unmeasured.some(u => u.blocking)) {
    unmeasured.push(
      unmeasurable("unresolved-source", category, `${category} examined none of the ${parts.visible} positions it can see`),
    );
  }
  const blocked = unmeasured.some(u => u.blocking);
  const verdict: ParityVerdict = parts.violations.length > 0 ? "FAIL" : blocked ? "UNMEASURED" : "PASS";
  const visible = Math.max(parts.visible, examined);
  return {
    category,
    title,
    verdict,
    coverage: { examined, visible, reading: `${examined}/${visible}` },
    sites: parts.sites,
    violations: parts.violations,
    unmeasured,
    ...(parts.known ? { known: parts.known } : {}),
  };
}

function unmeasurable(kind: UnmeasuredKind, site: string, reason: string, blocking = true): Unmeasurable {
  return { kind, site, reason, blocking };
}

/** The first line of whatever an unknown throw turns out to be. */
function firstLine(e: unknown): string {
  return (e instanceof Error ? e.message : String(e)).split("\n")[0];
}

// ── category 1: command parity ──────────────────────────────────────────────
//
// The extractors and `testCommandAgreement` are #621's. They were written in
// test/test-command-agreement.test.ts, moved here by #626, and moved to
// lib/test-command-positions.ts by #637 (AC-9) so that this script, the three
// test files and any later consumer all compare through ONE binding. A script
// cannot be imported by a script; a library can.

/**
 * Category 1, which is `testCommandAgreement` plus the two positions a
 * three-file comparison cannot see: AGENTS.md's Workflow line, and the command
 * the SCAFFOLD would generate.
 *
 * The generator is in here because of #622c: the declaration this repository
 * ships to consumers is emitted by code, so a parity check reading only the
 * checked-in copies passes while every scaffolded project disagrees with it.
 */
export function commandParity(root: string): CategoryReport {
  const sites: ParitySite[] = [];
  const unmeasured: Unmeasurable[] = [];
  const commands: NamedTestCommand[] = [];
  const record = (found: NamedTestCommand[]) => {
    for (const c of found) {
      commands.push(c);
      sites.push({ site: `${c.file} — ${c.where}`, value: c.command });
    }
  };

  // AGENTS.md: the Commands row (required) and the Workflow line (optional).
  const agentsPath = join(root, AGENTS_MD);
  if (!existsSync(agentsPath)) {
    unmeasured.push(unmeasurable("absent-file", AGENTS_MD, `${AGENTS_MD} does not exist under ${root}`));
  } else {
    const text = readFileSync(agentsPath, "utf-8");
    try {
      record(testCommandsNamedByAgentsMd(text));
    } catch (e) {
      unmeasured.push(unmeasurable("unresolved-source", `${AGENTS_MD} — Commands table`, firstLine(e)));
    }
    const workflow = testCommandNamedByAgentsWorkflow(text);
    if (workflow.length > 0) record(workflow);
  }

  // The rungate config: both declared fields, and the two ways it can fail to
  // be read, which must not collapse into each other. The location comes from
  // the loader; the BYTES are then read directly, because the loader
  // normalises `dev.testCmd` over `test.command` and the question here is
  // which positions declare what, not which one wins.
  let configPath: string | null = null;
  let configAbsent = false;
  let configReadable = false;
  try {
    configPath = rungateConfigPath(root);
    configAbsent = configPath === null;
  } catch (e) {
    unmeasured.push(unmeasurable("unparseable-file", CONFIG_JSON, firstLine(e)));
  }
  if (configAbsent) {
    unmeasured.push(unmeasurable("absent-file", CONFIG_JSON, `${CONFIG_JSON} does not exist under ${root}`));
  } else if (configPath !== null) {
    try {
      record(testCommandsNamedByConfig(readFileSync(configPath, "utf-8")));
      configReadable = true;
    } catch (e) {
      const kind: UnmeasuredKind = e instanceof NoTestCommandError ? "unresolved-source" : "unparseable-file";
      unmeasured.push(unmeasurable(kind, CONFIG_JSON, firstLine(e)));
    }
  }

  // CI, which is the only position in the list a machine obeys.
  const ciPath = join(root, CI_YML);
  if (!existsSync(ciPath)) {
    unmeasured.push(unmeasurable("absent-file", CI_YML, `${CI_YML} does not exist under ${root}`));
  } else {
    try {
      record(testCommandsNamedByCiWorkflow(readFileSync(ciPath, "utf-8")));
    } catch (e) {
      unmeasured.push(unmeasurable("unresolved-source", `${CI_YML} — the test job`, firstLine(e)));
    }
  }

  // The generator. A built-in default is not a declaration — substituting one
  // silently is the anti-pattern `.claude/rules/config-access.md` names — so
  // it is reported as a position that said nothing rather than as agreement.
  if (configReadable || configAbsent) {
    try {
      const decision = testCommandDecision(root);
      if (decision.source === "default") {
        unmeasured.push(
          unmeasurable(
            "unresolved-source",
            "lib/test-command.ts — the command the scaffold would generate",
            `the generator falls back to the built-in default (${decision.reason}), which is not a declaration`,
            false,
          ),
        );
      } else {
        commands.push({ file: "lib/test-command.ts", where: `the generated command (${decision.source})`, command: decision.command });
        sites.push({ site: "lib/test-command.ts — the command the scaffold would generate", value: decision.command });
      }
    } catch (e) {
      unmeasured.push(
        unmeasurable("unparseable-file", "lib/test-command.ts", `the generator could not resolve a command: ${firstLine(e)}`),
      );
    }
  }

  return categoryReport("command-parity", "every position naming the project's test command names one string", {
    // Six: two in AGENTS.md, two in the config, the CI step, and the generator.
    visible: 6,
    sites,
    violations: commandDisagreement(commands),
    unmeasured,
  });
}

// ── category 2: toolchain parity ────────────────────────────────────────────

/** Every `.github/workflows/*.yml`, sorted, or an empty list when there are none. */
function workflowFiles(root: string): string[] {
  const dir = join(root, ".github", "workflows");
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter(f => f.endsWith(".yml") || f.endsWith(".yaml"))
    .sort()
    .map(f => join(".github", "workflows", f));
}


/**
 * Category 2. The runtime a job installs, everywhere it is named — including
 * the position a reviewer cannot see, which is what the SCAFFOLD emits.
 *
 * #622 is the whole table: `ci.yml` and `gates.yml` said `latest`, `release.yml`
 * said `1.3.14`, the development machine ran `1.3.14`, and CI's `latest`
 * resolved to `1.4.3`. The published artifact was built on a runtime CI never
 * tested, and nothing compared any of the four.
 */
export function toolchainParity(root: string, running: string = Bun.version): CategoryReport {
  const sites: ParitySite[] = [];
  const unmeasured: Unmeasurable[] = [];
  const violations: string[] = [];
  const pinned: Array<{ site: string; version: string }> = [];
  const add = (site: string, version: string) => {
    sites.push({ site, value: version });
    pinned.push({ site, version });
  };

  // The two declarations. `declaredBunVersion` is the decider (#622's model
  // answer: it reports the disagreement rather than silently taking a winner),
  // and the file is also read directly so both positions appear as positions.
  let decision;
  try {
    decision = declaredBunVersion(root);
  } catch (e) {
    return categoryReport("toolchain-parity", "every position naming the Bun runtime names one version", {
      visible: 4,
      sites,
      violations,
      unmeasured: [unmeasurable("unparseable-file", CONFIG_JSON, `the config could not be read: ${firstLine(e)}`)],
    });
  }
  if (decision.conflict) violations.push(decision.conflict);

  // Both declaration positions, whichever of them won. Asking the decision
  // alone would report one of two disagreeing sources as "the" version, which
  // is the silent-winner reading #622 shipped the conflict field to replace.
  const declarations = bunVersionDeclarations(root);
  for (const declared of declarations) add(bunVersionSourceLabel(declared.source), declared.version);
  if (existsSync(join(root, BUN_VERSION_FILE)) && !declarations.some(d => d.source === "bun-version-file")) {
    unmeasured.push(
      unmeasurable("unresolved-source", BUN_VERSION_FILE, `${BUN_VERSION_FILE} exists and is empty, so it declares nothing`),
    );
  }

  // Every workflow that installs bun, and the file each one points at.
  const ymls = workflowFiles(root);
  let setupSteps = 0;
  for (const yml of ymls) {
    const text = readFileSync(join(root, yml), "utf-8");
    for (const declared of setupBunDeclarations(text)) {
      setupSteps++;
      if (declared.key === "bun-version") {
        if (!isPinnedBunVersion(declared.value)) {
          violations.push(
            `${yml} installs \`${declared.value}\`, which is not a pin: the runtime executing a given commit ` +
              `can change between two runs of it, with nothing in the diff to explain a new failure (#622)`,
          );
          sites.push({ site: `${yml} — setup-bun`, value: declared.value });
        } else {
          add(`${yml} — setup-bun`, declared.value);
        }
        continue;
      }
      const pointed = join(root, declared.value);
      if (!existsSync(pointed)) {
        unmeasured.push(
          unmeasurable(
            "unresolved-source",
            `${yml} — setup-bun`,
            `it installs the version in \`${declared.value}\`, and ${declared.value} is not in this tree — ` +
              `so what CI installs cannot be read from here`,
          ),
        );
        continue;
      }
      const resolved = readFileSync(pointed, "utf-8").trim();
      if (resolved === "") {
        unmeasured.push(
          unmeasurable("unresolved-source", `${yml} — setup-bun`, `${declared.value} is empty, so it resolves to nothing`),
        );
        continue;
      }
      add(`${yml} — setup-bun via ${declared.value}`, resolved);
    }
  }

  // What the scaffold would EMIT, which is the position #622c is about: a fix
  // editing only the checked-in copies leaves every consumer unpinned.
  const EMITTED_SITE = "lib/bun-version.ts — the step the scaffold would emit";
  // The same question this category already asks of every checked-in workflow,
  // asked of the generator that writes them (#932). Without it the category
  // refused `bun-version: latest` in `ci.yml` and BANKED the identical value as
  // a pinned position one reading later, because `add` is reached by source
  // rather than by whether what was declared names a runtime tomorrow — so the
  // producer of the defect counted toward the coverage of its own detector.
  const addEmitted = (version: string) => {
    if (isPinnedBunVersion(version)) {
      add(EMITTED_SITE, version);
      return;
    }
    violations.push(
      `${EMITTED_SITE} would install \`${version}\`, which is not a pin: the runtime executing a ` +
        `given commit can change between two runs of it, with nothing in the diff to explain a ` +
        `new failure (#622). The generator writes what the declaration says, so the fix is the ` +
        `declaration: ${bunVersionSourceLabel(decision.source)} (#932)`,
    );
    sites.push({ site: EMITTED_SITE, value: version });
  };
  const emitted = setupBunWith(decision, "");
  const emittedDeclarations = setupBunDeclarations(emitted);
  if (decision.source === "undeclared") {
    unmeasured.push(
      unmeasurable(
        "unresolved-source",
        EMITTED_SITE,
        `${decision.reason}, so the emitted step is an UNPINNED \`latest\` rather than a declaration`,
      ),
    );
  } else {
    for (const declared of emittedDeclarations) {
      if (declared.key === "bun-version") addEmitted(declared.value);
      else {
        const pointed = join(root, declared.value);
        if (!existsSync(pointed)) {
          unmeasured.push(
            unmeasurable(
              "unresolved-source",
              EMITTED_SITE,
              `it would point CI at \`${declared.value}\`, which is not in this tree`,
            ),
          );
        } else {
          addEmitted(readFileSync(pointed, "utf-8").trim());
        }
      }
    }
  }

  // The runtime actually running this, which is the comparison no static read
  // can make and the one #622 was lost in.
  const reading = bunVersionReading(decision, running);
  if (reading.state === "undeclared") {
    unmeasured.push(unmeasurable("unresolved-source", "the running runtime", reading.line));
  } else {
    sites.push({ site: "the running runtime", value: running });
    if (reading.state === "mismatch") violations.push(reading.line);
  }

  const distinct = [...new Set(pinned.map(p => p.version))];
  if (distinct.length > 1) {
    violations.push(
      `the Bun version is spelled ${distinct.length} different ways: ` +
        pinned.map(p => `${p.site} says ${p.version}`).join("; "),
    );
  }

  return categoryReport("toolchain-parity", "every position naming the Bun runtime names one version", {
    // Two declarations, one setup step per workflow that has one, the emitted
    // step, and the runtime this process is.
    visible: 2 + setupSteps + 1 + 1,
    sites,
    violations,
    unmeasured,
  });
}

// ── category 3: transport parity ────────────────────────────────────────────
//
// ENFORCED LIMIT, because this is the one category in this file that EXECUTES
// rather than reads: proving two transports agree means RUNNING both, so it
// evaluates the bundled lib region of the inspected tree's `workflows/ship.run.js`
// through `new Function` and spawns one `bun -e`. `--root` chooses that tree,
// so on a foreign root this category would compile code the caller named.
//
// The first draft of this file wrote that limit down as prose — "first-party
// by assumption, do not point it at a tree you would not run `bun test` in" —
// and a security review was right to flag it. A stated assumption nothing
// executes is this repository's own named defect, and writing it two lines
// above the `new Function` that ignores it is that defect at its purest.
//
// So it is a refusal now. `transportIsFirstParty` is the single binding that
// decides, and a foreign root reports UNMEASURED — never PASS, which is the
// distinction AC-4 exists for. Nothing is lost by this: AC-5 drives its
// `git archive` export through `commandParity`, which only reads.
//
// `test/evidence-command-roundtrip.test.ts` has extracted and executed the
// same block since #614, and still does. The difference is that a test has no
// `--root`: it can only ever mean this tree.

/**
 * A payload built to be destroyed by a shell.
 *
 * `$1` expands to the empty string inside double quotes, `${VAR}` to the
 * environment, `$(cmd)` by RUNNING it, and a backtick the same. Run
 * `wf_c92dd0a7-fe6` persisted `awk '{s+=} END {print s+0}'` for a command the
 * agent wrote as `awk '{s+=$1} END {print s+0}'`, and the AC could never
 * produce evidence (#614). The apostrophes are here too: single quoting is the
 * only shell construct with no expansion inside it, and an apostrophe is the
 * one character it cannot carry verbatim.
 */
export const HOSTILE_EVIDENCE_COMMAND =
  "grep -rhcE '^export function x' lib | awk '{s+=$1} END {print s+0}' ${HOME} $(echo no) `echo no`";

/**
 * One binding decides whether this category may execute, so a test can mutate
 * it to `true` and watch the refusal stop refusing. A second copy of this
 * comparison would survive that mutation and hold every case up green —
 * `.claude/rules/checks-must-be-able-to-fail.md`, the fourth shape.
 */
export function transportIsFirstParty(root: string): boolean {
  return resolve(root) === resolve(REPO_ROOT);
}

/** Declared once: two return paths naming one category must not disagree. */
const TRANSPORT_TITLE = "an evidence command survives the path it is actually executed through";

/**
 * Category 3. The dry-run and the real execution must be the same transport.
 *
 * The harness already dry-ran every AC's evidence command before Marcus ran,
 * and #600 and #614 both passed that check and died anyway: the pre-validator
 * executed the command directly, and the pipeline additionally pushed it
 * through a double-quoted `bun -e "…"` hop that ate the `$`. The preflight was
 * itself an instance of the defect it was built to prevent.
 */
export function transportParity(root: string): CategoryReport {
  const sites: ParitySite[] = [];
  const violations: string[] = [];
  const unmeasured: Unmeasurable[] = [];

  // The refusal, before anything is compiled or spawned. See the ENFORCED
  // LIMIT above: a foreign root is a tree whose code this category would run.
  if (!transportIsFirstParty(root)) {
    return categoryReport("transport-parity", TRANSPORT_TITLE, {
      visible: 3,
      sites: [],
      violations: [],
      unmeasured: [
        unmeasurable(
          "unresolved-source",
          "workflows/ship.run.js — the launch bundle's transport",
          `transport parity executes the inspected tree's own code, so it is measured only against ${REPO_ROOT}; ` +
            `${root} is a different tree and nothing in it was compiled or run`,
        ),
      ],
    });
  }
  const acs = [{ id: "AC-1", evidenceMethod: { command: HOSTILE_EVIDENCE_COMMAND } }];
  const argument = acPayloadShellArgument(acs);

  // 1. The library transport, through a real shell. Not a model of the hop —
  //    the hop, with a shell in it, because a stand-in for the execution path
  //    is exactly what #614 was.
  const program = `console.log(JSON.stringify(${acPayloadReadExpression()}))`;
  const probe = spawnSync("sh", ["-c", `bun -e "${program}" ${argument}`], { encoding: "utf-8", timeout: 30_000 });
  if (probe.status !== 0) {
    unmeasured.push(
      unmeasurable(
        "unresolved-source",
        "lib/evidence-command-transport.ts — the round trip",
        `the payload could not be round-tripped through a shell: ${(probe.stderr || "").split("\n")[0]}`,
      ),
    );
  } else {
    let delivered = "";
    try {
      delivered = (JSON.parse(probe.stdout) as Array<{ evidenceMethod?: { command?: string } }>)[0]?.evidenceMethod
        ?.command ?? "";
    } catch (e) {
      unmeasured.push(
        unmeasurable("unparseable-file", "lib/evidence-command-transport.ts — the round trip", firstLine(e)),
      );
    }
    if (delivered !== "") {
      sites.push({ site: "lib/evidence-command-transport.ts — the round trip", value: delivered === HOSTILE_EVIDENCE_COMMAND ? "byte-identical" : delivered });
      if (delivered !== HOSTILE_EVIDENCE_COMMAND) {
        violations.push(
          `the evidence command does not survive the transport: the agent wrote \`${HOSTILE_EVIDENCE_COMMAND}\` ` +
            `and \`${delivered}\` arrived (#614)`,
        );
      }
    }
  }

  // 2. The transport the launch file runs, driven over the same payload: the
  //    bundled lib region of the committed workflows/ship.run.js, read from
  //    the file rather than rebuilt from lib/, so an edit to the launch file
  //    is what this measures (#2730 review). ship.js held a hand copy until
  //    SC-2775 wave 6b.
  const shipPath = join(root, "workflows", "ship.js");
  const launchPath = join(root, "workflows", "ship.run.js");
  if (!existsSync(shipPath)) {
    unmeasured.push(unmeasurable("absent-file", "workflows/ship.js", `workflows/ship.js does not exist under ${root}`));
  } else {
    const shipSource = readFileSync(shipPath, "utf-8");
    try {
      const launchSource = readFileSync(launchPath, "utf-8");
      const start = launchSource.indexOf(BUNDLE_START);
      const end = launchSource.indexOf(BUNDLE_END);
      if (start === -1 || end < start) throw new Error("workflows/ship.run.js carries no bundled lib region");
      const launched = new Function(
        `${launchSource.slice(start + BUNDLE_START.length, end)}\nreturn { acPayloadShellArgument, acPayloadReadExpression }`,
      )() as {
        acPayloadShellArgument: (acs: unknown) => string;
        acPayloadReadExpression: () => string;
      };
      const launchedArgument = launched.acPayloadShellArgument(acs);
      sites.push({
        site: "workflows/ship.run.js — the launch bundle's transport",
        value: launchedArgument === argument ? "byte-identical to the library" : launchedArgument,
      });
      if (launchedArgument !== argument || launched.acPayloadReadExpression() !== acPayloadReadExpression()) {
        violations.push(
          `the launch bundle's transport disagrees with lib/evidence-command-transport.ts on the same payload`,
        );
      }
    } catch (e) {
      unmeasured.push(
        unmeasurable("unresolved-source", "workflows/ship.run.js — the launch bundle's transport", firstLine(e)),
      );
    }

    // 3. The call sites. The payload must sit AFTER the closing quote of the
    //    `bun -e "…"` program as a single-quoted argument; interpolating it
    //    into the program is the #614 defect itself.
    const writeAcCalls = [...shipSource.matchAll(/writeACs\(/g)].length;
    const argumentUses = [...shipSource.matchAll(/\$\{acPayloadShellArgument\(/g)].length;
    const readUses = [...shipSource.matchAll(/\$\{acPayloadReadExpression\(\)\}/g)].length;
    const interpolated = [...shipSource.matchAll(/JSON\.stringify\(\s*discovery\.acs/g)].length;
    if (writeAcCalls === 0) {
      unmeasured.push(
        unmeasurable("unresolved-source", "workflows/ship.js — the writeACs call sites", "no writeACs call was found"),
      );
    } else {
      sites.push({
        site: "workflows/ship.js — the writeACs call sites",
        value: `${writeAcCalls} call(s), ${argumentUses} single-quoted payload argument(s), ${readUses} argv read(s)`,
      });
      if (argumentUses < writeAcCalls || readUses < writeAcCalls) {
        violations.push(
          `workflows/ship.js has ${writeAcCalls} writeACs call(s) but ${argumentUses} single-quoted payload ` +
            `argument(s) and ${readUses} argv read(s) — a call that does not use both is carrying agent-authored ` +
            `text where a shell looks (#614)`,
        );
      }
      if (interpolated > 0) {
        violations.push(
          `workflows/ship.js interpolates discovery.acs into a prompt ${interpolated} time(s); inside a double-quoted ` +
            `shell string a \`$\` is expanded, which is #614 verbatim`,
        );
      }
    }
  }

  return categoryReport("transport-parity", TRANSPORT_TITLE, {
    visible: 3,
    sites,
    violations,
    unmeasured,
  });
}

// ── category 4: probe honesty ───────────────────────────────────────────────

/** The outcomes the probe produces when it is actually run over the three conditions. */
export function probeExternalToolOutcomes(): ToolProbeOutcome[] {
  return [
    probeExternalTool("rungate-no-such-tool-contract-parity", ["--version"]).outcome,
    probeExternalTool("sh", ["-c", "exit 3"]).outcome,
    probeExternalTool("sh", ["-c", "echo ok"]).outcome,
  ];
}

/** A spawn whose argument list is an availability question rather than a job. */
const AVAILABILITY_QUERY = /(?:Bun\.spawnSync|spawnSync|execFileSync|execSync|Bun\.spawn)\s*\([^;]{0,200}?["'`](?:--version|-v|version|--help)["'`]/g;

/**
 * Category 4. An external tool's absence, its failure and its silence are
 * three facts, and a boolean carries one.
 *
 * #597: CI installs neither `agnix` nor `@reporails/cli`, so whether
 * `npx @reporails/cli version` reaches the registry decided three compliance
 * tests' verdicts — proven by re-running an identical SHA red to green with no
 * code change. The probe is EXERCISED here rather than read, because a probe
 * with three outcome strings in its source and one reachable branch reads
 * exactly like a probe with three.
 */
export function probeHonesty(root: string): CategoryReport {
  const sites: ParitySite[] = [];
  const violations: string[] = [];
  const unmeasured: Unmeasurable[] = [];

  const outcomes = probeExternalToolOutcomes();
  const distinct = new Set(outcomes);
  sites.push({ site: "lib/tool-probe.ts — the probe, run over the three conditions", value: outcomes.join(", ") });
  if (distinct.size !== TOOL_PROBE_OUTCOMES.length) {
    violations.push(
      `the external-tool probe collapses its outcomes: an absent tool, an errored probe and a clean result ` +
        `reported ${[...distinct].join(", ")} — ${distinct.size} distinct value(s) for ${TOOL_PROBE_OUTCOMES.length} conditions (#597)`,
    );
  }

  // Every other position that asks the same question must ask it here. A
  // second probe would answer identically today and survive any mutation of
  // this one — two deciders that agree are behaviourally one.
  let scanned = 0;
  for (const file of harnessSources(root)) {
    const text = readFileSync(join(root, file), "utf-8");
    if (file === join("lib", "tool-probe.ts")) continue;
    scanned++;
    const routed = [...text.matchAll(/probeExternalTool\s*\(/g)].length;
    if (routed > 0) sites.push({ site: `${file} — availability probe`, value: `${routed} routed through lib/tool-probe.ts` });
    const raw = [...text.matchAll(AVAILABILITY_QUERY)];
    for (const m of raw) {
      violations.push(
        `${file}:${text.slice(0, m.index).split("\n").length} asks whether a tool is available with its own spawn ` +
          `rather than through lib/tool-probe.ts, so absent, errored and clean come back as one value (#597)`,
      );
    }
  }
  if (scanned === 0) {
    unmeasured.push(unmeasurable("absent-file", "the harness sources", `no harness source was found under ${root}`));
  }

  return categoryReport("probe-honesty", "an external-tool probe reports absent, errored and clean as three things", {
    visible: sites.length + violations.length,
    sites,
    violations,
    unmeasured,
  });
}

// ── category 5: field reachability ──────────────────────────────────────────
//
// #317's reconciliation, moved here from test/state-contract.test.ts so the
// gate's walk and the test's walk are one walk. The sets are extracted from
// source on every run rather than listed, because a hand-maintained inventory
// goes stale in exactly the hands of the person whose change it exists to
// catch.

/** The directories the state reconciliation reads. Exported so a planted tree can be built from the same list. */
export const SOURCE_DIRS = ["gates", "lib", "scripts", "workflows"];

function walk(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir)) {
    // Dotted entries are caches and scratch trees, never harness source.
    if (entry === "node_modules" || entry.startsWith(".")) continue;
    const p = join(dir, entry);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.(ts|js)$/.test(p)) out.push(p);
  }
  return out;
}

/** Thrown when a reading this script depends on cannot be taken at all. */
export class UnreadableSource extends Error {}

/**
 * The files that touch the shared state, DERIVED rather than enumerated.
 *
 * A list would have to be edited by whoever adds the next writer, which is
 * precisely the person whose change this exists to catch.
 */
export function stateTouchingFiles(root = REPO_ROOT): string[] {
  return SOURCE_DIRS.flatMap(d => walk(join(root, d))).filter(f => {
    const src = readFileSync(f, "utf-8");
    return src.includes("workflow-state.json") || src.includes("writeWorkflowState");
  });
}

/** Top-level field names of `WorkflowStateSchema`. */
export function declaredFields(root = REPO_ROOT): Set<string> {
  const schemaPath = join(root, "gates", "schema.ts");
  if (!existsSync(schemaPath)) throw new UnreadableSource(`gates/schema.ts does not exist under ${root}`);
  const schema = readFileSync(schemaPath, "utf-8");
  const start = schema.indexOf("export const WorkflowStateSchema");
  if (start === -1) throw new UnreadableSource("WorkflowStateSchema is not where this reading expects it");
  const body = schema.slice(start);
  const end = body.indexOf("\n})");
  if (end === -1) throw new UnreadableSource("could not find the end of WorkflowStateSchema");
  const names = (body.slice(0, end).match(/^ {2}([a-zA-Z][a-zA-Z0-9]*):/gm) || []).map(m => m.trim().replace(":", ""));
  // A zero-length reading is the vacuous case: every comparison below is a
  // filter over this set, and an empty one makes all of them pass over
  // anything.
  if (names.length <= 10) throw new UnreadableSource("no fields parsed out of WorkflowStateSchema");
  return new Set(names);
}

/** Every `sf("<field>")` the gate suites read, root segment only. */
export function readFields(root = REPO_ROOT): Map<string, string[]> {
  const found = new Map<string, string[]>();
  for (const f of stateTouchingFiles(root)) {
    for (const m of readFileSync(f, "utf-8").matchAll(/sf\("([a-zA-Z][a-zA-Z0-9]*)/g)) {
      if (!found.has(m[1])) found.set(m[1], []);
      found.get(m[1])!.push(f.replace(`${root}/`, ""));
    }
  }
  return found;
}

/**
 * Every `<ident>.<field> =` assignment onto a state object.
 *
 * Test files are excluded, and deliberately: a fixture planting a field is not
 * a producer. Counting one would let a dead schema term stay alive on the
 * strength of the fixture that mentions it.
 */
export function writtenFields(root = REPO_ROOT): Map<string, string[]> {
  const found = new Map<string, string[]>();
  for (const f of stateTouchingFiles(root)) {
    if (/\.test\.(ts|js)$/.test(f)) continue;
    const src = readFileSync(f, "utf-8");
    for (const m of src.matchAll(/\b(?:state|s|ws|st)\.([a-zA-Z][a-zA-Z0-9]*)\s*(?:=[^=]|\?\?=)/g)) {
      if (!found.has(m[1])) found.set(m[1], []);
      found.get(m[1])!.push(f.replace(`${root}/`, ""));
    }
  }
  return found;
}

/**
 * Whether a field name appears at all in non-test harness source, outside the
 * schema that declares it.
 *
 * Deliberately the weakest of the three readings. Most of the state is built
 * as an object literal at bootstrap, which the assignment regex cannot see, so
 * a stricter reading here would report a dozen live fields as dead. What it
 * still catches admits no innocent reading: a field the contract declares
 * whose NAME occurs nowhere in the harness at all.
 */
export function mentionedInSource(field: string, root = REPO_ROOT): string[] {
  const word = new RegExp(`\\b${field}\\b`);
  return SOURCE_DIRS.flatMap(d => walk(join(root, d)))
    .filter(f => !/\.test\.(ts|js)$/.test(f))
    .filter(f => f !== join(root, "gates", "schema.ts"))
    .filter(f => word.test(readFileSync(f, "utf-8")))
    .map(f => f.replace(`${root}/`, ""));
}

/** A check reading a field the contract does not describe. */
export function undeclaredReadViolations(root = REPO_ROOT): string[] {
  const declared = declaredFields(root);
  return [...readFields(root).entries()]
    .filter(([field]) => !declared.has(field))
    .map(([field, files]) => `${field} — read by ${[...new Set(files)].join(", ")}`);
}

/** A producer writing a field nothing promises to keep. */
export function undeclaredWriteViolations(root = REPO_ROOT): string[] {
  const declared = declaredFields(root);
  return [...writtenFields(root).entries()]
    .filter(([field]) => !declared.has(field))
    .map(([field, files]) => `${field} — written by ${[...new Set(files)].join(", ")}`);
}

/** A contract term nothing in the harness honours. */
export function orphanDeclarationViolations(root = REPO_ROOT): string[] {
  const read = readFields(root);
  const written = writtenFields(root);
  return [...declaredFields(root)].filter(
    f => !read.has(f) && !written.has(f) && mentionedInSource(f, root).length === 0,
  );
}

/**
 * Category 5. Every path a gate or a prompt reads is declared by the schema
 * that governs it.
 *
 * #530 is why this reads the SCHEMA and not the state file: `writeWorkflowState`
 * validates with `.passthrough()` and then writes the original object, so an
 * undeclared key validates, persists and reads back exactly like a declared
 * one. The artefact confirms any field you ask it about; the schema is the
 * statement about what has a producer.
 */
export function fieldReachability(root: string): CategoryReport {
  const sites: ParitySite[] = [];
  const violations: string[] = [];
  const unmeasured: Unmeasurable[] = [];

  let files: string[] = [];
  try {
    files = stateTouchingFiles(root);
  } catch (e) {
    return categoryReport("field-reachability", "every state path a consumer reads is declared by the schema", {
      visible: 1,
      sites,
      violations,
      unmeasured: [unmeasurable("absent-file", "the harness sources", firstLine(e))],
    });
  }
  if (files.length === 0) {
    return categoryReport("field-reachability", "every state path a consumer reads is declared by the schema", {
      visible: 1,
      sites,
      violations,
      unmeasured: [unmeasurable("absent-file", "the state-touching sources", `nothing under ${root} touches workflow-state.json`)],
    });
  }

  try {
    const read = readFields(root);
    const written = writtenFields(root);
    for (const f of files) {
      const relative = f.replace(`${root}/`, "");
      const reads = [...read.entries()].filter(([, where]) => where.includes(relative)).length;
      const writes = [...written.entries()].filter(([, where]) => where.includes(relative)).length;
      sites.push({ site: relative, value: `${reads} field(s) read, ${writes} written` });
    }
    violations.push(
      ...undeclaredReadViolations(root).map(v => `a consumer reads a field the schema does not declare: ${v}`),
      ...undeclaredWriteViolations(root).map(v => `a producer writes a field the schema does not declare: ${v}`),
      ...orphanDeclarationViolations(root).map(
        v => `the schema declares \`${v}\` and nothing in the harness produces or consumes it — every reader of it reads undefined forever (#530)`,
      ),
    );
  } catch (e) {
    unmeasured.push(unmeasurable("unparseable-file", "gates/schema.ts", firstLine(e)));
  }

  return categoryReport("field-reachability", "every state path a consumer reads is declared by the schema", {
    visible: files.length,
    sites,
    violations,
    unmeasured,
  });
}

// ── category 6: write accountability ────────────────────────────────────────

/**
 * `writeSpec` is here because #1552 routed nineteen spec writes through
 * `lib/write-spec.ts`. The write still happens and is still undeclared; only
 * the spelling moved. A detector that tracks `writeFileSync` alone goes blind
 * to every migrated writer and reports the gap as closed — the cheapest wrong
 * fix here was deleting the stale `KNOWN_UNDECLARED_WRITES` entry instead.
 */
const WRITE_CALL = /\b(writeFileSync|appendFileSync|writeSpec)\(\s*(join\([^)]*\)|resolve\([^)]*\)|[A-Za-z0-9_.]+|`[^`]*`|"[^"]*")/g;

/** Identifiers a path is anchored to when it is inside the project being written. */
const PROJECT_ROOTS = new Set([
  "root",
  "ROOT",
  "projectRoot",
  "PROJECT_ROOT",
  "projectPath",
  "consumerRoot",
  "harnessRoot",
  "HARNESS_ROOT",
  "targetRoot",
]);

/** Non-test harness source, repo-relative. */
function harnessSources(root: string): string[] {
  return ["lib", "gates", "scripts", "hooks", "workflows", "bin"]
    .flatMap(d => walk(join(root, d)))
    .filter(f => !/\.test\.(ts|js)$/.test(f))
    .map(f => f.replace(`${root}/`, ""));
}

/** The files `.claude/rules/harness-managed.md` says the harness owns. */
export function declaredManagedFiles(root: string): string[] {
  const path = join(root, ".claude", "rules", "harness-managed.md");
  if (!existsSync(path)) throw new UnreadableSource(`.claude/rules/harness-managed.md does not exist under ${root}`);
  const text = readFileSync(path, "utf-8");
  const rows = [...text.matchAll(/^\|\s*`([^`]+)`\s*\|/gm)].map(m => m[1].trim());
  if (rows.length === 0) throw new UnreadableSource("the harness-managed table has no rows");
  return rows;
}

function matchesManaged(destination: string, patterns: string[]): boolean {
  return patterns.some(p => new RegExp(`^${p.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*")}$`).test(destination));
}

export interface TrackedWrite {
  /** Repo-relative source file. */
  file: string;
  line: number;
  /** The tracked path it writes, or null when the destination is not static. */
  destination: string | null;
  /** The expression the destination was read from, for a reader to go and look at. */
  expression: string;
}

/**
 * Every position in harness source that writes a file the repository tracks.
 *
 * Two kinds, and the second is the one #624 needs: a direct write whose path
 * is built from literals, and a CALL to a function that writes a path it was
 * handed. The hill-climb write is the second — the write is in
 * `lib/compliance-report.ts`, the path comes from a config lookup three frames
 * up, and a literal scan sees nothing at either end.
 *
 * Nothing below may be written here as a call with a bare identifier argument,
 * prose included: this scanner reads raw source on purpose (#89 — a detector
 * that strips comments is a detector whose view of the input can shrink), so a
 * docstring naming a sink the way a caller does would plant a site that does
 * not exist. It did, on the first run of this scanner, in this very comment.
 */
export function trackedWriteSites(root: string, tracked: Set<string>): TrackedWrite[] {
  const trackedDirs = new Set<string>();
  for (const t of tracked) {
    const parts = t.split("/");
    for (let i = 1; i < parts.length; i++) trackedDirs.add(parts.slice(0, i).join("/"));
  }
  const sources = harnessSources(root);
  const out: TrackedWrite[] = [];

  // Functions that write a path they were given — the sinks.
  const sinks = new Map<string, string>();
  for (const file of sources) {
    const text = readFileSync(join(root, file), "utf-8");
    for (const m of text.matchAll(/export function ([A-Za-z0-9_]+)\(\s*([A-Za-z0-9_]+)\s*:\s*string/g)) {
      const body = text.slice(m.index!, text.indexOf("\nexport ", m.index! + 1) === -1 ? undefined : text.indexOf("\nexport ", m.index! + 1));
      if (new RegExp(`(writeFileSync|appendFileSync)\\(\\s*${m[2]}\\b`).test(body)) sinks.set(m[1], file);
    }
  }

  for (const file of sources) {
    const text = readFileSync(join(root, file), "utf-8");
    const lineOf = (index: number) => text.slice(0, index).split("\n").length;

    for (const m of text.matchAll(WRITE_CALL)) {
      let expression = m[2];
      if (/^[A-Za-z0-9_]+$/.test(expression)) {
        const assigned = new RegExp(`(?:const|let)\\s+${expression}\\s*=\\s*([^;\\n]+)`).exec(text);
        if (assigned) expression = assigned[1].trim();
      }
      // Only paths anchored to the project being written. A write under $HOME
      // or a work directory is not a tracked file and must not be counted as
      // one — a site that is not a site is a coverage number nobody can read.
      const anchor = /^(?:join|resolve)\(\s*([A-Za-z0-9_.]+)/.exec(expression)?.[1];
      if (!anchor || !PROJECT_ROOTS.has(anchor)) continue;
      const literals = [...expression.matchAll(/["'`]([^"'`]+)["'`]/g)].map(x => x[1]).filter(x => !x.includes("${"));
      const candidates: string[] = [];
      for (let a = 0; a < literals.length; a++)
        for (let b = a; b < literals.length; b++) candidates.push(literals.slice(a, b + 1).join("/").replace(/^\/+|\/+$/g, ""));
      const hit = candidates.find(c => c !== "" && (tracked.has(c) || trackedDirs.has(c)));
      if (hit) out.push({ file, line: lineOf(m.index!), destination: hit, expression: expression.replace(/\s+/g, " ").slice(0, 120) });
    }

    for (const [sink, owner] of sinks) {
      if (owner === file) continue;
      for (const m of text.matchAll(new RegExp(`\\b${sink}\\s*\\(\\s*([A-Za-z0-9_.]+)`, "g"))) {
        out.push({ file, line: lineOf(m.index!), destination: null, expression: `${sink}(${m[1]}) → ${owner}` });
      }
    }
  }
  return out;
}

/**
 * Writers of tracked content that `.claude/rules/harness-managed.md` does not
 * list, as measured on 2026-10-18.
 *
 * A known-violations ratchet, refusing in BOTH directions: a writer that is
 * not on this list fails, and a list entry nothing writes any more fails. So a
 * new unaccounted writer is red while the total is above zero, and clearing one
 * means deleting its line in the same commit.
 *
 * What the number means: the harness writes these paths into a project, and
 * the document that tells a consumer which files the harness owns does not
 * mention them. That is the #622c shape — the behaviour and the declaration
 * are produced by different hands and nothing compared them — not a claim that
 * any individual write is wrong.
 */
export const KNOWN_UNDECLARED_WRITES: Record<string, string> = {
  "lib/scaffold/steps.ts → .claude": "the scaffolder writes .claude/rungate.json and settings.local.json",
  "lib/scaffold/setup-steps.ts → .claude":
    "`scaffold --acknowledge <step>` writes .claude/setup-acknowledgements.json (ADR-047, SC-2842): a person's " +
    "record that a step nothing can read was done. It is that person's act and that person commits it; a harness " +
    "that committed it would be attesting for them",
  "lib/scaffold/steps.ts → tsconfig.json": "scaffold seeds a tsconfig for a project that has none",
  "lib/scaffold/steps.ts → .gitignore": "scaffold appends ignore rules",
  "lib/config-trackable.ts → .gitignore":
    "the same scaffold write, one module over: the negation that stops the harness config " +
    "being an ignored file a branch switch deletes (#505). It is not committed on the " +
    "project's behalf by design, and it reverts its own write when the edit did not hold",
  "lib/scaffold/steps.ts → CLAUDE.md": "scaffold seeds CLAUDE.md",
  "lib/scaffold/steps.ts → package.json": "scaffold adds scripts",
  "lib/rungate-upgrade.ts → package.json":
    "`rungate upgrade` sets the rungate pin on a branch it cut and commits it with bun.lock and the re-scaffold in " +
    "the same run (`git commit`, SC-2855, #4074); the commit runs through an injected exec, which the reader here cannot follow",
  "scripts/sync-spec-tests.ts → test/spec-compliance-auto.test.ts": "generated test file, regenerated on demand",
  "scripts/generate-spec-template-patterns.ts → specs/SPEC-TEMPLATE.md": "generated spec template",
  "scripts/build-workflow-launch.ts → workflows":
    "the generated ship launch file (#2287, ADR-017): whoever edits workflows/ship.js rebuilds and commits " +
    "workflows/ship.run.js in the same pull request, and test/workflow-launch-build.test.ts refuses a stale one",
  "scripts/nightly-review.ts → .github":
    "the repository-owned nightly review workflow (#1667): whoever changes its generator or the PR reviewer it " +
    "borrows from re-runs `write` and commits .github/workflows/nightly-review.yml in the same pull request, and " +
    "test/nightly-review.test.ts refuses a stale one",
  "scripts/typecheck.ts → .claude": "the typecheck baseline ratchet",
  "lib/finding-promotion.ts → .claude/spec-deferral-ratchet.json":
    "the deferral bank's one write path, `writeDeferralBank` (#2300). finding-promotion (#2066) and create-sc " +
    "(#2297) move it with the criterion they add, and each caller commits both files in one pull request; scaffold " +
    "(#2307) banks each spec it marks deferred, naming both files in an UPDATED line so `scaffold --commit` stages " +
    "them together. A writer through the function needs no entry; one around it is a new site and fails",
};

/**
 * Category 6. A code path that modifies a tracked file either commits it,
 * reverts it, or is declared as a file the harness owns.
 *
 * #624: `lib/compliance-report.ts` writes reinforcement lines into an agent
 * brief and nothing commits them, so every reinforcement the learning loop has
 * ever made was discarded with the worktree. The comparison that would have
 * caught it is `git status --porcelain`, and nobody ran it.
 *
 * The sink-caller half of the reading cannot resolve its destination — it is a
 * config lookup, not a literal — and says so rather than counting it as clean.
 * A site whose destination is unknown is an UNMEASURED site, which is the
 * reading this category can honestly take today, and the coverage number is
 * what stops that passing for a full one.
 */
export function writeAccountability(root: string): CategoryReport {
  const sites: ParitySite[] = [];
  const violations: string[] = [];
  const unmeasured: Unmeasurable[] = [];

  let tracked: Set<string>;
  try {
    tracked = new Set(
      execFileSync("git", ["-C", root, "ls-files"], { encoding: "utf-8", timeout: 30_000 })
        .split("\n")
        .filter(Boolean),
    );
  } catch (e) {
    return categoryReport("write-accountability", "a writer of tracked content commits it, reverts it, or is declared", {
      visible: 1,
      sites,
      violations,
      unmeasured: [unmeasurable("unresolved-source", "git", `the tracked file set could not be read: ${firstLine(e)}`)],
    });
  }
  if (tracked.size === 0) {
    return categoryReport("write-accountability", "a writer of tracked content commits it, reverts it, or is declared", {
      visible: 1,
      sites,
      violations,
      unmeasured: [unmeasurable("unresolved-source", "git", `${root} tracks no files, so no write can be checked against it`)],
    });
  }

  let managed: string[];
  try {
    managed = declaredManagedFiles(root);
  } catch (e) {
    return categoryReport("write-accountability", "a writer of tracked content commits it, reverts it, or is declared", {
      visible: 1,
      sites,
      violations,
      unmeasured: [unmeasurable("absent-file", ".claude/rules/harness-managed.md", firstLine(e))],
    });
  }

  const found = trackedWriteSites(root, tracked);
  const unaccounted = new Set<string>();
  for (const write of found) {
    if (write.destination === null) {
      unmeasured.push(
        unmeasurable(
          "unresolved-source",
          `${write.file}:${write.line}`,
          `${write.expression} hands a path resolved at runtime to a writer, so whether it lands on tracked content ` +
            `cannot be read from here — which is how #624 went unseen`,
          false,
        ),
      );
      continue;
    }
    const key = `${write.file} → ${write.destination}`;
    // Accountability is the DECLARATION, and nothing else. An earlier draft
    // also accepted "this file mentions `git add` somewhere", which read as
    // accountable for five scaffold writes that nothing commits: a file-level
    // grep is a proxy, and a proxy is a thing a comment can satisfy directly
    // (`.claude/rules/checks-must-be-able-to-fail.md`, on wording a refusal
    // after the property rather than after the cheapest reading of it).
    if (matchesManaged(write.destination, managed)) {
      sites.push({ site: key, value: "declared in harness-managed.md" });
      continue;
    }
    unaccounted.add(key);
    sites.push({ site: key, value: "UNDECLARED — no commit, no revert, not in harness-managed.md" });
  }

  for (const key of unaccounted) {
    if (!(key in KNOWN_UNDECLARED_WRITES)) {
      violations.push(
        `${key} writes content this repository tracks, and nothing commits it, reverts it, or declares it in ` +
          `.claude/rules/harness-managed.md (#624)`,
      );
    }
  }
  for (const key of Object.keys(KNOWN_UNDECLARED_WRITES)) {
    if (!unaccounted.has(key)) {
      violations.push(
        `the known-undeclared list still carries \`${key}\`, and the scan no longer finds it — either it was fixed ` +
          `and the entry must go in the same commit, or the scan stopped seeing it`,
      );
    }
  }

  return categoryReport("write-accountability", "a writer of tracked content commits it, reverts it, or is declared", {
    visible: found.length,
    sites,
    violations,
    unmeasured,
    known: [...unaccounted].sort().map(k => `${k} — ${KNOWN_UNDECLARED_WRITES[k] ?? "unaccounted"}`),
  });
}

// ── category 7: action pin parity ───────────────────────────────────────────
//
// #689. Two workflows pinned `anthropics/claude-code-action` to two different
// commits and annotated both `# v1`. The comment is the only thing a reader
// checks; it agreed with itself in both files while naming neither commit.
//
// This is #621's shape with the consumer in YAML, and it has #621's
// characteristic way to die: finding nothing in every file is perfect
// agreement. Zero strings are trivially all equal, and this tree has exactly
// ONE consumer, so one renamed step converts the check into a ceremony
// without changing a line of it. `actionPinAgreement` therefore THROWS when
// the tree names the action nowhere, and the throw escapes the function
// rather than folding into an empty violation list.

/** The one position that says which commit of the action this tree means. */
export const ACTION_PIN_DECLARATION = join("lib", "claude-code-action.ts");

/** Where a second literal can hide. YAML cannot import, so a generator can. */
export const ACTION_PIN_SOURCE_DIRS = ["lib", "scripts"];

export { CLAUDE_CODE_ACTION, GOOGLE_AUTH_ACTION };

/**
 * An action this tree pins, and the module that declares its pin.
 *
 * ## Why this is a list and not one action (#631)
 *
 * #689 found the defect in `anthropics/claude-code-action` and fixed it for
 * that action. The same defect was then found in `google-github-actions/auth`
 * — `c200f369 # v2` in this repo's trial reviewer (deleted, #2627), `7c6bc770 # v3` in
 * agentgrit's generated `ai-review.yml` — and a check scoped to one action
 * reports that tree clean.
 *
 * Worth naming because it is NOT the same failure in one respect: both of
 * those comments were accurate. Neither lied. They are two different major
 * versions, chosen independently by two sessions that could not see each
 * other, so a check that only catches a wrong comment would find nothing. The
 * property being enforced is that every position follows ONE declaration, and
 * that property is per action rather than global.
 *
 * Adding a third action is a row here. Nothing else.
 */
export interface PinnedAction {
  /** The action, by the name a `uses:` line spells. */
  action: string;
  /** Repo-relative path of the module declaring its pin. */
  declaration: string;
  /** The three string constants that module exports. */
  constants: { action: string; sha: string; version: string };
}

export const PINNED_ACTIONS: readonly PinnedAction[] = [
  {
    action: CLAUDE_CODE_ACTION,
    declaration: ACTION_PIN_DECLARATION,
    constants: {
      action: "CLAUDE_CODE_ACTION",
      sha: "CLAUDE_CODE_ACTION_SHA",
      version: "CLAUDE_CODE_ACTION_VERSION",
    },
  },
  {
    action: GOOGLE_AUTH_ACTION,
    declaration: join("lib", "google-auth-action.ts"),
    constants: {
      action: "GOOGLE_AUTH_ACTION",
      sha: "GOOGLE_AUTH_ACTION_SHA",
      version: "GOOGLE_AUTH_ACTION_VERSION",
    },
  },
];

/** The row for one action, by its `uses:` name. */
export function pinnedAction(action: string): PinnedAction {
  const row = PINNED_ACTIONS.find(a => a.action === action);
  if (!row) throw new UnreadableSource(`no declaration is registered for ${action}`);
  return row;
}

/** Thrown when no position in a tree names the action at all. */
export class NoActionPinError extends Error {}

/** What the declaration module declares. */
export interface DeclaredActionPin {
  action: string;
  sha: string;
  version: string;
}

/** One reference to the action, and the position that carries it. */
export interface NamedActionPin {
  /** Repo-relative path. */
  file: string;
  /** 1-based. */
  line: number;
  /** Whatever follows the `@` — a SHA if the position is pinned, else not. */
  sha: string;
  /** The trailing `# …` annotation, or null when the position carries none. */
  comment: string | null;
  raw: string;
}

/**
 * The declared pin, read from the file rather than imported.
 *
 * Text, because `--root` chooses a different tree and a different tree cannot
 * be imported. The live module's exports and this parser are therefore two
 * readings of one fact, which is the fourth shape if nothing compares them —
 * so `test/action-pin-parity.test.ts` compares them in a case of its own.
 */
export function declaredActionPin(root: string, of: PinnedAction = PINNED_ACTIONS[0]): DeclaredActionPin {
  const path = join(root, of.declaration);
  if (!existsSync(path)) {
    throw new UnreadableSource(`${of.declaration} does not exist under ${root}`);
  }
  const text = readFileSync(path, "utf-8");
  const read = (name: string): string => {
    const m = new RegExp(`export const ${name}\\s*=\\s*"([^"]+)"`).exec(text);
    if (!m) throw new UnreadableSource(`${of.declaration} declares no string \`${name}\``);
    return m[1];
  };
  return {
    action: read(of.constants.action),
    sha: read(of.constants.sha),
    version: read(of.constants.version),
  };
}

/** The `# …` trailing annotation of a line, or null when it carries none. */
function trailingComment(line: string): string | null {
  const m = /#\s*(\S.*?)\s*$/.exec(line);
  return m ? m[1] : null;
}

/**
 * Every `uses:` step in one workflow that references the action.
 *
 * Anchored on `uses:` rather than on the action's name alone: a sentence in a
 * header comment and a commented-out step are prose, and reading prose as a
 * position is the defect in the other direction (#235).
 */
export function actionPinsNamedByWorkflow(
  text: string,
  file: string,
  action: string = CLAUDE_CODE_ACTION,
): NamedActionPin[] {
  const out: NamedActionPin[] = [];
  const pattern = new RegExp(`^\\s*(?:-\\s+)?uses:\\s*${action.replace("/", "\\/")}@(\\S+)`);
  text.split("\n").forEach((line, i) => {
    const m = pattern.exec(line);
    if (!m) return;
    out.push({ file, line: i + 1, sha: m[1], comment: trailingComment(line), raw: line.trim() });
  });
  return out;
}

/**
 * Every literal reference to the action in a TypeScript source file.
 *
 * This is the #622c position: the workflows in this tree are not what a
 * scaffolded consumer gets, the generator is, and a fix that edited only the
 * checked-in YAML would leave every consumer on whatever a template literal
 * says. The declaration module is excluded — it is the thing being agreed
 * with, not a position that has to agree.
 */
export function actionPinsNamedBySource(
  text: string,
  file: string,
  action: string = CLAUDE_CODE_ACTION,
): NamedActionPin[] {
  const out: NamedActionPin[] = [];
  const pattern = new RegExp(`${action.replace("/", "\\/")}@([A-Za-z0-9._-]+)`);
  text.split("\n").forEach((line, i) => {
    const m = pattern.exec(line);
    if (!m) return;
    out.push({ file, line: i + 1, sha: m[1], comment: trailingComment(line), raw: line.trim() });
  });
  return out;
}

/**
 * Every position in a tree that names the action, workflows and source alike.
 *
 * EVERY declaration module is skipped, not just this action's. Each one is
 * the thing being agreed with for its own action and prose about a sibling
 * for the others — `lib/google-auth-action.ts`'s header quotes
 * `claude-code-action`'s resolution trap, and reading a sentence as a
 * position is the defect in the other direction (#235).
 */
export function actionPinsInTree(root: string, of: PinnedAction = PINNED_ACTIONS[0]): NamedActionPin[] {
  const found: NamedActionPin[] = [];
  const declarations = new Set(PINNED_ACTIONS.map(a => a.declaration));
  for (const yml of workflowFiles(root)) {
    found.push(...actionPinsNamedByWorkflow(readFileSync(join(root, yml), "utf-8"), yml, of.action));
  }
  for (const dir of ACTION_PIN_SOURCE_DIRS) {
    for (const path of walk(join(root, dir))) {
      const relative = path.slice(root.length + 1);
      if (declarations.has(relative)) continue;
      found.push(...actionPinsNamedBySource(readFileSync(path, "utf-8"), relative, of.action));
    }
  }
  return found;
}

export interface ActionPinAgreement {
  declared: DeclaredActionPin;
  pins: NamedActionPin[];
  violations: string[];
}

/**
 * The binding. Every position that names the action is compared to the one
 * declaration — never to the other positions, which is the whole of AC-4: two
 * workflows matched by hand agree perfectly and agree with nothing.
 *
 * A tree that declares nothing and a tree that names the action nowhere both
 * THROW. Neither is a clean reading, and both would otherwise arrive as "no
 * disagreement".
 */
export function actionPinAgreement(root: string, of: PinnedAction = PINNED_ACTIONS[0]): ActionPinAgreement {
  const declared = declaredActionPin(root, of);
  const pins = actionPinsInTree(root, of);
  if (pins.length === 0) {
    throw new NoActionPinError(
      `no position under ${root} names ${of.action}, so there is nothing to compare the declaration to. ` +
        `Zero pins are trivially all equal — see .claude/rules/checks-must-be-able-to-fail.md.`,
    );
  }
  return { declared, pins, violations: actionPinViolations(declared, pins, of) };
}

/** The violation text, shared by the binding above and the category below. */
function actionPinViolations(
  declared: DeclaredActionPin,
  pins: NamedActionPin[],
  of: PinnedAction = PINNED_ACTIONS[0],
): string[] {
  const violations: string[] = [];
  for (const pin of pins) {
    if (!/^[0-9a-f]{40}$/.test(pin.sha)) {
      violations.push(
        `${pin.file}:${pin.line} references ${of.action} at \`${pin.sha}\`, which is not a commit SHA: ` +
          `a tag is the action publisher's to repoint at any time, so it names a different thing on two runs of ` +
          `one commit (#689)`,
      );
      continue;
    }
    if (pin.sha !== declared.sha) {
      violations.push(
        `${pin.file}:${pin.line} pins ${of.action} at ${pin.sha}, and ${of.declaration} declares ` +
          `${declared.sha}. Two positions naming one action and nothing comparing them is how this tree ended up ` +
          `running two versions of it (#689)`,
      );
      continue;
    }
    if (pin.comment !== null && pin.comment !== declared.version) {
      violations.push(
        `${pin.file}:${pin.line} annotates the pin \`# ${pin.comment}\` while ${of.declaration} declares ` +
          `\`${declared.version}\`. The comment is the only thing a reader checks, and a comment that can disagree ` +
          `with the pin it annotates is worse than no comment (#689)`,
      );
    }
  }
  return violations;
}

/**
 * Category 7. The declaration, every workflow that uses the action, and every
 * generator literal that could emit one.
 */
export function actionPinParity(root: string): CategoryReport {
  const title =
    `every position pinning ${PINNED_ACTIONS.map(a => a.action).join(" or ")} ` +
    `resolves to one declared commit`;
  const sites: ParitySite[] = [];
  const unmeasured: Unmeasurable[] = [];
  const violations: string[] = [];
  let visible = 0;

  const workflowDir = join(".github", "workflows");
  const haveWorkflows = existsSync(join(root, workflowDir));
  if (!haveWorkflows) {
    unmeasured.push(unmeasurable("absent-file", workflowDir, `${workflowDir} does not exist under ${root}`));
  }

  // One pass per registered action. An action whose declaration is missing or
  // whose positions are absent is UNMEASURED for ITSELF — it does not take
  // the other actions' readings down with it, because "nobody pins the auth
  // action here" is a true and separate fact from "the review action's pins
  // disagree", and folding them would report one state as the other.
  for (const of of PINNED_ACTIONS) {
    let declared: DeclaredActionPin | null = null;
    const declarationPath = join(root, of.declaration);
    if (!existsSync(declarationPath)) {
      unmeasured.push(
        unmeasurable(
          "absent-file",
          of.declaration,
          `${of.declaration} does not exist under ${root}, so nothing in this tree says which commit of ` +
            `${of.action} it means. Workflows that agree with each other are not workflows that agree with ` +
            `anything (#689)`,
        ),
      );
    } else {
      try {
        declared = declaredActionPin(root, of);
        sites.push({
          site: `${of.declaration} — the declared pin`,
          value: `${declared.sha} # ${declared.version}`,
        });
      } catch (e) {
        // A declaration that cannot be parsed is never an absent declaration
        // (`.claude/rules/config-access.md`).
        unmeasured.push(unmeasurable("unparseable-file", of.declaration, firstLine(e)));
      }
    }

    const pins = actionPinsInTree(root, of);
    for (const pin of pins) {
      sites.push({
        site: `${pin.file}:${pin.line}`,
        value: `${pin.sha}${pin.comment === null ? "" : ` # ${pin.comment}`}`,
      });
    }

    if (haveWorkflows && pins.length === 0) {
      unmeasured.push(
        unmeasurable(
          "unresolved-source",
          workflowDir,
          `no position in this tree names ${of.action}, so the comparison could not be performed. ` +
            `Finding nothing in every file is perfect agreement, which is the way this check dies rather than a ` +
            `reading it can report (#689)`,
        ),
      );
    }

    if (declared !== null) violations.push(...actionPinViolations(declared, pins, of));

    // The declaration, plus every position that names this action.
    visible += 1 + pins.length;
  }

  return categoryReport("action-pin-parity", title, { visible, sites, violations, unmeasured });
}

// ── the run ─────────────────────────────────────────────────────────────────

const RUNNERS: Record<ParityCategory, (root: string) => CategoryReport> = {
  "command-parity": commandParity,
  "toolchain-parity": root => toolchainParity(root),
  "transport-parity": transportParity,
  "probe-honesty": probeHonesty,
  "field-reachability": fieldReachability,
  "write-accountability": writeAccountability,
  "action-pin-parity": actionPinParity,
};

export function contractParity(root: string, only?: ParityCategory[]): ContractParityReport {
  const wanted = only && only.length > 0 ? only : [...PARITY_CATEGORIES];
  const categories = wanted.map(c => RUNNERS[c](root));
  const verdict: ParityVerdict = categories.some(c => c.verdict === "FAIL")
    ? "FAIL"
    : categories.some(c => c.verdict === "UNMEASURED")
      ? "UNMEASURED"
      : "PASS";
  return { root, verdict, categories };
}

/**
 * The exit code. UNMEASURED refuses as hard as FAIL: a comparison nobody could
 * perform is not a comparison that passed, and letting it exit zero is the
 * silent default this whole file exists to remove.
 */
export function parityExitCode(report: ContractParityReport): number {
  return report.categories.every(c => c.verdict === "PASS") ? 0 : REFUSE_EXIT;
}

export function renderParity(report: ContractParityReport): string {
  const lines = [`contract parity over ${report.root}`, ""];
  for (const c of report.categories) {
    lines.push(`${c.verdict.padEnd(10)} ${c.category}  (${c.coverage.reading} sites)  — ${c.title}`);
    for (const v of c.violations) lines.push(`             VIOLATION: ${v}`);
    for (const u of c.unmeasured) lines.push(`             UNMEASURED (${u.kind}) ${u.site}: ${u.reason}`);
    for (const k of c.known ?? []) lines.push(`             known: ${k}`);
  }
  lines.push("", `verdict: ${report.verdict}`);
  return lines.join("\n");
}

export function parseArgs(argv: string[]): { root: string; json: boolean; categories: ParityCategory[] } {
  const out = { root: REPO_ROOT, json: false, categories: [] as ParityCategory[] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--json") {
      out.json = true;
      continue;
    }
    if (arg === "--root") {
      const value = argv[++i];
      if (!value || value.startsWith("--")) throw new Error("--root needs a value");
      out.root = value;
      continue;
    }
    if (arg === "--category") {
      const value = argv[++i];
      if (!value || value.startsWith("--")) throw new Error("--category needs a value");
      if (!(PARITY_CATEGORIES as readonly string[]).includes(value)) {
        throw new Error(`unknown category "${value}" — one of ${PARITY_CATEGORIES.join(", ")}`);
      }
      out.categories.push(value as ParityCategory);
      continue;
    }
    throw new Error(`unexpected argument "${arg.slice(0, 80)}" — every input is a --flag`);
  }
  return out;
}

// Guarded so the module can be imported without running the comparison and
// calling process.exit.
if (import.meta.main) {
  try {
    const args = parseArgs(process.argv.slice(2));
    const report = contractParity(args.root, args.categories);
    console.log(args.json ? JSON.stringify(report, null, 2) : renderParity(report));
    process.exit(parityExitCode(report));
  } catch (e) {
    console.error(`contract parity could not run: ${firstLine(e)}`);
    process.exit(REFUSE_EXIT);
  }
}
