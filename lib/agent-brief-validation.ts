/**
 * Agent brief validation logic — extracted from AgentBriefGuard.hook.ts
 *
 * Deep module: contains agent definitions, ship-active detection,
 * sizing lookup, brief policy validation, and the full validation pipeline.
 * The hook file is a thin trigger that delegates here.
 *
 * Issue: #544
 */

import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
} from 'fs';
import { isRunDirectory } from './active-workflow';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { shipSkillPath } from './ship-skill-folder';
import { briefPolicyMap, compileBriefPolicy } from './brief-policy-pattern';

// --- Interfaces ---

export interface AgentDef {
  names: string[];
  subagentTypes: string[];
  markers: string[];
  label: string;
}

export interface ShipMarker {
  issue: number;
  ts: string;
}

export interface BriefValidationInput {
  tool_name?: string;
  tool_input?: {
    prompt?: string;
    description?: string;
    mode?: string;
    model?: string;
    subagent_type?: string;
    max_turns?: number;
    run_in_background?: boolean;
    isolation?: string;
    name?: string;
    [k: string]: unknown;
  };
}

export type ValidationAction = 'pass' | 'block' | 'exit';

export interface ValidationResult {
  action: ValidationAction;
  blockReason?: string;
  outputs: string[];
  signalEvents: Record<string, unknown>[];
  agent?: AgentDef;
  sizing?: string | null;
  recommendedMaxTurns?: number;
}

// --- Constants ---

const NAMED_AGENTS: AgentDef[] = [
  {
    names: ['marcus', 'engineer'],
    subagentTypes: ['Engineer'],
    markers: ['## Context', '## Task', '## Verify', '## Report back'],
    label: 'Marcus',
  },
  {
    names: ['quinn', 'qatester', 'qa tester'],
    subagentTypes: ['QATester'],
    markers: ['## Context', '## Environment', '## What to test', '## Report back'],
    label: 'Quinn',
  },
  {
    names: ['rook', 'pentester'],
    subagentTypes: ['Pentester'],
    markers: ['## Context', '## Files changed this session', '## Report back'],
    label: 'Rook',
  },
  {
    names: ['serena', 'architect'],
    subagentTypes: ['Architect'],
    markers: ['## Context', '## Decision needed', '## Report back'],
    label: 'Serena',
  },
  {
    names: ['aditi', 'designer'],
    subagentTypes: ['Designer'],
    markers: ['## Context', '## Task', '## Design direction'],
    label: 'Aditi',
  },
];

const SIZE_MAX_TURNS: Record<string, number> = { XS: 20, S: 30, M: 50, L: 75 };
const DEFAULT_MAX_TURNS = 30;
/** How long a marker or a state file stands for a live ship session (#2918: one window for both). */
export const SHIP_MARKER_TTL_MS = 4 * 60 * 60 * 1000;

/**
 * How far past now a marker's time or a state file's modification time may
 * sit and still be read. A file's time can run a moment ahead of
 * `Date.now()`; one further ahead (a bad clock, an extracted archive) cannot
 * be right, and read as live it would stay live forever (review of #2977).
 */
export const SHIP_CLOCK_SKEW_MS = 60 * 1000;

/** A time a session's evidence can carry: it parses, and it is not later than now allows. */
function plausibleTime(ms: number, now: number): boolean {
  return Number.isFinite(ms) && ms - now <= SHIP_CLOCK_SKEW_MS;
}

// --- Helper Functions ---

function detectAgentDef(input: BriefValidationInput): AgentDef | null {
  const toolInput = input.tool_input || {};
  const subagentType = (toolInput.subagent_type || '').trim();
  const agentName = (toolInput.name || '').toLowerCase();

  for (const agent of NAMED_AGENTS) {
    if (subagentType && agent.subagentTypes.includes(subagentType)) return agent;
    if (agentName) {
      for (const name of agent.names) {
        if (agentName.includes(name.toLowerCase())) return agent;
      }
    }
  }
  return null;
}

/**
 * A marker names an issue and a time that parses and is not in the future;
 * one whose time cannot be read, or cannot be right, is no evidence of a
 * session (#2899 review; review of #2977).
 */
function usableMarker(m: ShipMarker, now: number): boolean {
  return Boolean(m.issue && m.ts) && plausibleTime(new Date(m.ts).getTime(), now);
}

/**
 * Every run directory in the work dir, at the two layouts a run is written
 * at: `<work dir>/<slug>` and `<work dir>/<group>/<issue>`, as
 * `hooks/lib/findWorkflow.ts` reads them. The work dir's hidden bookkeeping
 * (`.archive`) is not a run at either level (`isRunDirectory`, #1648).
 */
function runDirectories(workDir: string): string[] {
  const out: string[] = [];
  let entries;
  try {
    entries = readdirSync(workDir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || !isRunDirectory(entry.name)) continue;
    const dir = join(workDir, entry.name);
    out.push(dir);
    try {
      for (const sub of readdirSync(dir, { withFileTypes: true })) {
        if (sub.isDirectory() && isRunDirectory(sub.name)) out.push(join(dir, sub.name));
      }
    } catch {}
  }
  return out;
}

/** The newest usable `.ship-active` marker in any run directory, however old. */
export function checkShipActive(workDir: string, now: number = Date.now()): ShipMarker | null {
  let newest: ShipMarker | null = null;
  for (const dir of runDirectories(workDir)) {
    const markerPath = join(dir, '.ship-active');
    if (!existsSync(markerPath)) continue;
    try {
      const raw = readFileSync(markerPath, 'utf-8').trim();
      if (!raw.startsWith('{')) continue;
      const parsed = JSON.parse(raw) as ShipMarker;
      if (usableMarker(parsed, now) && (!newest || new Date(parsed.ts).getTime() > new Date(newest.ts).getTime())) newest = parsed;
    } catch {}
  }
  return newest;
}

/**
 * The newest `workflow-state.json` in a live phase, dated by the file's own
 * modification time, whatever its age. Every live-phase file is read and the
 * newest decides: returning the first one readdir lists let a days-old DONE
 * file hide a live BUILD run (#2899 review round 3).
 */
function checkWorkflowState(workDir: string, now: number = Date.now()): ShipMarker | null {
  const BUILD_PHASES = ['BUILD', 'VERIFY', 'SHIP', 'DONE'];
  let newest: { issue: number; mtimeMs: number } | null = null;
  for (const dir of runDirectories(workDir)) {
    const wfPath = join(dir, 'workflow-state.json');
    if (!existsSync(wfPath)) continue;
    try {
      const raw = readFileSync(wfPath, 'utf-8').trim();
      if (!raw.startsWith('{')) continue;
      const wf = JSON.parse(raw);
      if (wf.issue && wf.phase && BUILD_PHASES.includes(wf.phase)) {
        // Its age is the file's, not "now": a run that finished or crashed
        // days ago is no session (#2899 review round 2).
        const mtimeMs = statSync(wfPath).mtimeMs;
        if (plausibleTime(mtimeMs, now) && (!newest || mtimeMs > newest.mtimeMs)) newest = { issue: wf.issue, mtimeMs };
      }
    } catch {}
  }
  return newest ? { issue: newest.issue, ts: new Date(newest.mtimeMs).toISOString() } : null;
}

/**
 * Whether a ship session is live, and which: the newest of the marker and the
 * state-file evidence that is at most `SHIP_MARKER_TTL_MS` old, or null.
 *
 * The one decider (#2918). The early bypass read only markers while the
 * Engineer's check read both, so a Quinn or Rook spawn whose only evidence
 * was a live `workflow-state.json` took the bypass that an Engineer in the
 * same state did not get the advisory for. Each source is judged by its own
 * age, so a stale marker cannot hide a live state file, nor the reverse.
 */
export function liveShipSession(workDir: string, now: number = Date.now()): ShipMarker | null {
  let newest: ShipMarker | null = null;
  for (const m of [checkShipActive(workDir, now), checkWorkflowState(workDir, now)]) {
    if (m === null || now - new Date(m.ts).getTime() > SHIP_MARKER_TTL_MS) continue;
    if (!newest || new Date(m.ts).getTime() > new Date(newest.ts).getTime()) newest = m;
  }
  return newest;
}

function findSizingFromCheckpoint(workDir: string): string | null {
  try {
    if (!existsSync(workDir)) return null;
    const entries = readdirSync(workDir)
      .map(name => {
        const full = join(workDir, name);
        try {
          const stat = statSync(full);
          return { name, mtime: stat.mtimeMs, isDir: stat.isDirectory() };
        } catch { return null; }
      })
      .filter((e): e is NonNullable<typeof e> => e !== null && e.isDir)
      .sort((a, b) => b.mtime - a.mtime);

    for (const entry of entries.slice(0, 5)) {
      const cp = join(workDir, entry.name, 'CHECKPOINT.md');
      if (!existsSync(cp)) continue;
      try {
        const content = readFileSync(cp, 'utf-8');
        const match = content.match(/\*\*Size:\*\*\s*(XS|S|M|L)\b/i)
          || content.match(/##\s*Sizing[\s\S]*?\b(XS|S|M|L)\b/i);
        if (match) return match[1].toUpperCase();
      } catch { continue; }
    }
    return null;
  } catch { return null; }
}

/**
 * The brief policies as the package ships them.
 *
 * #1174: the gates read `$HOME/.claude/skills/ship/brief-policies.json` and
 * nothing else, a path that exists on exactly one machine, while the
 * `config/brief-policies.json` the tarball carries was never read.
 *
 * Resolved from this module's own location, so it follows the package to
 * wherever it is installed. `lib/package-closure.ts` reads this expression
 * statically and fails the suite if `config/` ever leaves `files[]`.
 */
export const PACKAGED_BRIEF_POLICIES = join(dirname(fileURLToPath(import.meta.url)), '..', 'config', 'brief-policies.json');

/** The effective brief policies, by agent type, or why they could not be read. */
export type BriefPolicySet = { readonly policies: Readonly<Record<string, unknown>> } | { readonly unreadable: string };

/**
 * The agent every ship brief is checked for: the gates validate its brief and
 * nothing else, so a policy set without it cannot validate a brief (review of
 * #3007). One binding, read by the loader and the gates.
 */
export const GATED_BRIEF_AGENT = 'marcus';

/** One policy file's `policies` map, or why it cannot be read. */
function readPolicyFile(path: string, what: string): BriefPolicySet {
  let doc: unknown;
  try {
    doc = JSON.parse(readFileSync(path, 'utf-8'));
  } catch (e) {
    return { unreadable: `${what} ${path} is not JSON (${(e as Error).message})` };
  }
  // Review of #2960: a `policies` that is not an object is unreadable, never a
  // file that names no policy (a string spread its characters, null nothing).
  const map = briefPolicyMap(doc);
  return map.ok ? { policies: map.policies } : { unreadable: `${what} ${path} ${map.why}` };
}

/**
 * #2993: the one loader of brief policies. The brief guard and the gates both
 * call it, so an absent, empty or malformed file reads one way in both. Before
 * this the guard read only the skill-folder copy and the gates read the
 * packaged file with that copy merged over it, each with its own handling, and
 * a shape fixed in one stayed open in the other.
 *
 * The packaged file is required: an installation without it cannot validate a
 * brief. The copy in the ship skill's folder under `baseDir` (a `.claude`
 * directory, `ship-issue` before `ship`, #2932) is a local edit layered over
 * it per agent type, so an override naming only `marcus` keeps the shipped
 * `quinn` and `rook`. Absent is the normal case. Nothing here is caught into
 * "no policies": a corrupt config is never a missing one
 * (`.claude/rules/config-access.md`).
 */
export function loadBriefPolicySet(baseDir: string, packaged: string = PACKAGED_BRIEF_POLICIES): BriefPolicySet {
  if (!existsSync(packaged)) {
    return { unreadable: `brief policies not found at ${packaged}; the package ships config/brief-policies.json, and an installation without it cannot validate a brief` };
  }
  const shipped = readPolicyFile(packaged, 'brief policies');
  if ('unreadable' in shipped) return shipped;
  let policies = shipped.policies;
  const overridePath = shipSkillPath(baseDir, 'brief-policies.json');
  if (existsSync(overridePath)) {
    const override = readPolicyFile(overridePath, 'brief policies override');
    if ('unreadable' in override) return override;
    policies = { ...policies, ...override.policies };
  }
  // Review of #3007: without this the guard read a set naming no marcus as no
  // policy for Marcus and passed the brief, while the gates refused the set.
  if (!Object.hasOwn(policies, GATED_BRIEF_AGENT)) {
    return { unreadable: `brief policies declare no "${GATED_BRIEF_AGENT}" policy (${packaged}, then ${overridePath}); every ship brief is checked against it, so a set without one cannot validate a brief` };
  }
  return { policies };
}

/**
 * The required content this brief lacks, or why the policies could not be
 * read: `loadBriefPolicySet`'s reading, the one the gates validate against
 * (#2993). An unreadable set is reported, never read as "no policies": that
 * silenced the guard, and the resolver prefers the ship-issue copy, so a
 * corrupt one shadowed a valid ship copy without a word (review round 2 of
 * #2936).
 */
function validateBriefPolicies(
  baseDir: string,
  agent: AgentDef,
  prompt: string,
): { missing: string[] } | { unreadable: string } {
  const set = loadBriefPolicySet(baseDir);
  if ('unreadable' in set) return set;
  const key = agent.label.toLowerCase();
  const policy = set.policies[key];
  // No entry for this agent is no policy for it: the policies name the agents
  // they police. An entry that is there is read whole (review of #2960).
  if (policy === undefined) return { missing: [] };
  // #2946: the gates' compiler, so the shipped `(?i)` form reads here too. An
  // entry with no pattern or name, or an empty list, is unreadable here as it
  // is in the gates, never an empty regex or a clean brief.
  const compiled = compileBriefPolicy((policy as { requiredPatterns?: unknown } | null)?.requiredPatterns);
  if (!compiled.ok) return { unreadable: `brief policies for "${key}": ${compiled.why}` };
  return { missing: compiled.patterns.filter(p => !p.re.test(prompt)).map(p => p.name) };
}

// --- Signal Logging ---

export function logBriefSignal(baseDir: string, event: Record<string, unknown>): void {
  try {
    const signalsDir = join(baseDir, 'MEMORY', 'LEARNING', 'SIGNALS');
    const signalsFile = join(signalsDir, 'signals.jsonl');
    if (!existsSync(signalsDir)) mkdirSync(signalsDir, { recursive: true });
    if (existsSync(signalsFile)) {
      appendFileSync(signalsFile, JSON.stringify(event) + '\n', 'utf-8');
    }
  } catch {}
}

// --- Validation Pipeline ---

export function validateAgentBrief(
  input: BriefValidationInput,
  workDir: string,
  baseDir: string,
): ValidationResult {
  const toolInput = input.tool_input || {};
  const rawPrompt = toolInput.prompt || '';
  const outputs: string[] = [];
  const signalEvents: Record<string, unknown>[] = [];

  // Bypass 1: Council
  if (/\bcouncil\b/i.test(rawPrompt)) return { action: 'exit', outputs, signalEvents };

  // Bypass 2: Research without implementation markers
  if (/\b(research|investigate|audit)\b/i.test(rawPrompt) &&
      !(rawPrompt.includes('## Task') && rawPrompt.includes('## Verify'))) {
    return { action: 'exit', outputs, signalEvents };
  }

  const agent = detectAgentDef(input);
  const shipIsActive = liveShipSession(workDir) !== null;

  // Bypass 3: No active ship (except Engineer)
  if (!shipIsActive && agent?.label !== 'Marcus') return { action: 'exit', outputs, signalEvents };
  if (!agent) return { action: 'exit', outputs, signalEvents };

  // Check 1: bypassPermissions
  if (toolInput.mode !== 'bypassPermissions') {
    signalEvents.push({
      ts: new Date().toISOString(), type: 'agent_spawn',
      agent: agent.label.toLowerCase(), blocked: true, block_reason: 'missing_bypass_permissions',
    });
    return {
      action: 'block', agent,
      blockReason: `${agent.label} agent must use mode: "bypassPermissions". Current mode: "${toolInput.mode || 'not set'}". Without bypassPermissions, the agent hangs on permission prompts nobody sees. Add mode: "bypassPermissions" to the Agent call.`,
      outputs, signalEvents,
    };
  }

  // Check 2: Template markers
  const isEngineer = agent.label === 'Marcus';
  const missingMarkers = agent.markers.filter(m => !rawPrompt.includes(m));
  if (missingMarkers.length > 0) {
    if (isEngineer) {
      signalEvents.push({
        ts: new Date().toISOString(), type: 'agent_spawn',
        agent: agent.label.toLowerCase(), blocked: true,
        block_reason: 'missing_template_markers', missing_markers: missingMarkers,
      });
      return {
        action: 'block', agent,
        blockReason: `${agent.label} brief doesn't use template from BRIEF-TEMPLATES.md. Missing required markers: ${missingMarkers.join(', ')}. Read BRIEF-TEMPLATES.md (in harness repo) and use the ${agent.label} template.`,
        outputs, signalEvents,
      };
    }
    outputs.push(
      `ADVISORY: ${agent.label} brief is missing recommended template markers from BRIEF-TEMPLATES.md: ${missingMarkers.join(', ')}. Using the template improves agent output quality. Read BRIEF-TEMPLATES.md (in harness repo) for the ${agent.label} template.`
    );
    signalEvents.push({
      ts: new Date().toISOString(), type: 'agent_spawn_advisory',
      agent: agent.label.toLowerCase(), blocked: false,
      advisory_reason: 'missing_template_markers', missing_markers: missingMarkers,
    });
  }

  // Check 3: Ship-active (Engineer only). An advisory, not a refusal (#2881):
  // only a user can start a ship run, so a block stopped every agent working
  // an issue outside one, and a project in direct-ship mode never starts one.
  if (isEngineer) {
    // The bypass's reading, so the two cannot disagree (#2918).
    if (!shipIsActive) {
      outputs.push(
        `ADVISORY: no ship session — no .ship-active marker and no live-phase workflow-state.json from the last four hours in the work directory. This Engineer spawn runs without what a ship run's SCOPE adds: the issue's scope, its acceptance criteria, DISCOVERY, and sizing. Put them in the brief yourself, or start a ship run if this work needs its gates.`
      );
      signalEvents.push({
        ts: new Date().toISOString(), type: 'agent_spawn_advisory',
        agent: agent.label.toLowerCase(), blocked: false, advisory_reason: 'no_ship_session',
      });
    }
  }

  // Check 6: Brief content policies
  const policyReading = validateBriefPolicies(baseDir, agent, rawPrompt);
  if ('unreadable' in policyReading) {
    outputs.push(`BRIEF CONTENT UNMEASURED: ${agent.label} brief's content policies were not checked: ${policyReading.unreadable}. A corrupt policy file is not an absent one.`);
  }
  const policyMissing = 'missing' in policyReading ? policyReading.missing : [];
  if (policyMissing.length > 0) {
    outputs.push(`BRIEF CONTENT WARN: ${agent.label} brief missing: ${policyMissing.join(', ')}. See BRIEF-TEMPLATES/${agent.label.toLowerCase()}.md for required content.`);
    signalEvents.push({
      ts: new Date().toISOString(), type: 'agent_spawn_content_warn',
      agent: agent.label.toLowerCase(), missing_content: policyMissing, blocked: false,
    });
  }

  // Check 4: max_turns advisory
  const sizing = findSizingFromCheckpoint(workDir);
  const recommendedMaxTurns = sizing ? SIZE_MAX_TURNS[sizing] || DEFAULT_MAX_TURNS : DEFAULT_MAX_TURNS;
  if (!toolInput.max_turns) {
    outputs.push(`NOTE: No max_turns set for ${agent.label}. Recommended: ${recommendedMaxTurns} (sizing: ${sizing || 'unknown'}).`);
  }

  // Check 5: Single-attempt constraint
  outputs.push(
    `SCOPE CONSTRAINT: Try to resolve errors within a few attempts. If you encounter a persistent error you cannot fix:`,
    `1. STOP — do not attempt 10+ different approaches`,
    `2. Report back: what you tried, the exact error, your hypothesis`,
    `3. Do NOT work around errors silently — surface them`,
  );

  signalEvents.push({
    ts: new Date().toISOString(), type: 'agent_spawn',
    agent: agent.label.toLowerCase(), has_template: true, has_bypass: true,
    max_turns: toolInput.max_turns || null, recommended_max_turns: recommendedMaxTurns,
    sizing: sizing || 'unknown', blocked: false,
  });

  return { action: 'pass', agent, outputs, signalEvents, sizing, recommendedMaxTurns };
}
