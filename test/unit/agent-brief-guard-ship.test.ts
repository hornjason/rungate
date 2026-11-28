/**
 * Regression tests for AgentBriefGuard.hook.ts — the ship-active check
 * Covers:
 *   1. Engineer ALLOWED with an advisory when no .ship-active marker exists (#2881)
 *   2. Engineer ALLOWED, with no advisory, when a valid marker exists (< 4 hours old)
 *   3. Engineer ALLOWED with the advisory when the marker is > 4 hours old (#2881)
 *   4. Quinn/Rook NOT affected by ship-active check (they pass without marker)
 *   5. The permission-mode refusal still blocks an Engineer with no ship session
 *   6. #2918: one reader decides whether a session is live, for every agent,
 *      across markers and state files at both layouts. Every row calls the
 *      real export; the file once held its own copy of the reader, which no
 *      change to the guard could turn red.
 */

import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  rmSync,
  utimesSync,
} from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import {
  validateAgentBrief,
  checkShipActive as readShipMarker,
  liveShipSession,
  SHIP_MARKER_TTL_MS,
  SHIP_CLOCK_SKEW_MS,
} from '../../lib/agent-brief-validation';

let tempDir: string;
let workDir: string;
let signalsDir: string;

const origPaiDir = process.env.PAI_DIR;

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'ship-guard-test-'));
  workDir = join(tempDir, 'MEMORY', 'WORK');
  signalsDir = join(tempDir, 'MEMORY', 'LEARNING', 'SIGNALS');
  mkdirSync(workDir, { recursive: true });
  mkdirSync(signalsDir, { recursive: true });
  // Create signals.jsonl so logSignal doesn't skip
  writeFileSync(join(signalsDir, 'signals.jsonl'), '');
  process.env.PAI_DIR = tempDir;
});

afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true });
  if (origPaiDir !== undefined) {
    process.env.PAI_DIR = origPaiDir;
  } else {
    delete process.env.PAI_DIR;
  }
});

const HOUR = 60 * 60 * 1000;
const hoursAgo = (h: number) => new Date(Date.now() - h * HOUR).toISOString();

// Helper: create a .ship-active marker
function createShipMarker(dirName: string, issue: number, ts: string) {
  const dir = join(workDir, dirName);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, '.ship-active'), JSON.stringify({ issue, ts }));
}

// Helper: create a workflow-state.json, modified `ageHours` ago
function createWorkflowState(dirName: string, issue: number, phase: string, ageHours = 0) {
  const dir = join(workDir, dirName);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'workflow-state.json');
  writeFileSync(file, JSON.stringify({ issue, phase }));
  const at = new Date(Date.now() - ageHours * HOUR);
  utimesSync(file, at, at);
}

// Helper: create a CHECKPOINT.md with sizing (needed for existing checks)
function createCheckpointWithSizing(dirName: string, size: string) {
  const dir = join(workDir, dirName);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'CHECKPOINT.md'), `# Checkpoint\n**Size:** ${size}\n`);
}

describe('AgentBriefGuard — ship-active enforcement', () => {

  describe('the marker reader (checkShipActive)', () => {
    it('returns null when no .ship-active markers exist', () => {
      mkdirSync(join(workDir, '65-some-work'), { recursive: true });
      expect(readShipMarker(workDir)).toBeNull();
    });

    it('returns marker when valid .ship-active exists', () => {
      const now = new Date().toISOString();
      createShipMarker('65-engineer-guard', 65, now);
      expect(readShipMarker(workDir)).toEqual({ issue: 65, ts: now });
    });

    it('returns most recent marker when multiple exist', () => {
      createShipMarker('60-old-work', 60, '2026-06-29T10:00:00Z');
      createShipMarker('65-new-work', 65, '2026-06-29T14:00:00Z');
      expect(readShipMarker(workDir)).toEqual({ issue: 65, ts: '2026-06-29T14:00:00Z' });
    });

    it('returns null when WORK_DIR does not exist', () => {
      rmSync(workDir, { recursive: true, force: true });
      expect(readShipMarker(workDir)).toBeNull();
    });

    it('skips malformed marker files', () => {
      const dir = join(workDir, '65-bad-marker');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, '.ship-active'), 'not json');
      expect(readShipMarker(workDir)).toBeNull();
    });
  });

  // #2918: one age rule and one window, for markers and state files alike.
  describe('liveShipSession: the one reader of whether a ship session is live', () => {
    it('the window is four hours', () => {
      expect(SHIP_MARKER_TTL_MS).toBe(4 * HOUR);
    });

    it('a marker two hours old is live', () => {
      createShipMarker('65-run', 65, hoursAgo(2));
      expect(liveShipSession(workDir)?.issue).toBe(65);
    });

    it('a marker five hours old is not', () => {
      createShipMarker('65-run', 65, hoursAgo(5));
      expect(liveShipSession(workDir)).toBeNull();
    });

    it('a marker just over four hours old is not', () => {
      createShipMarker('65-run', 65, new Date(Date.now() - 4 * HOUR - 1000).toISOString());
      expect(liveShipSession(workDir)).toBeNull();
    });

    it('a state file modified two hours ago is live, and five hours ago is not', () => {
      createWorkflowState('66-run', 66, 'BUILD', 2);
      expect(liveShipSession(workDir)?.issue).toBe(66);
      createWorkflowState('66-run', 66, 'BUILD', 5);
      expect(liveShipSession(workDir)).toBeNull();
    });

    it('a state file at the two-level layout is read', () => {
      createWorkflowState('rungate/66', 66, 'BUILD');
      expect(liveShipSession(workDir)?.issue).toBe(66);
    });

    it('a marker at the two-level layout is read', () => {
      createShipMarker('rungate/65', 65, hoursAgo(1));
      expect(liveShipSession(workDir)?.issue).toBe(65);
    });

    it('the newest live evidence decides, whichever source holds it', () => {
      createShipMarker('60-run', 60, hoursAgo(3));
      createWorkflowState('66-run', 66, 'BUILD', 1);
      expect(liveShipSession(workDir)?.issue).toBe(66);
      createWorkflowState('66-run', 66, 'BUILD', 3.5);
      createShipMarker('60-run', 60, hoursAgo(0.5));
      expect(liveShipSession(workDir)?.issue).toBe(60);
    });

    it("the work dir's hidden bookkeeping is not a run, at either level", () => {
      createWorkflowState('.archive/66', 66, 'BUILD');
      createShipMarker('.archive/65', 65, hoursAgo(1));
      createWorkflowState('rungate/.archive', 67, 'BUILD');
      expect(liveShipSession(workDir)).toBeNull();
    });

    // Review of #2977: a time that cannot be right is no evidence, and does not
    // hide evidence that can.
    it('a marker dated in the future is no session, and does not hide a fresh one', () => {
      createShipMarker('70-future', 70, '2099-01-01T00:00:00Z');
      expect(liveShipSession(workDir)).toBeNull();
      createShipMarker('65-run', 65, hoursAgo(1));
      expect(liveShipSession(workDir)?.issue).toBe(65);
    });

    it('a state file modified in the future is no session', () => {
      createWorkflowState('66-run', 66, 'BUILD', -24);
      expect(liveShipSession(workDir)).toBeNull();
    });

    it('a time just ahead of now, within the clock skew, is still read', () => {
      createShipMarker('65-run', 65, new Date(Date.now() + SHIP_CLOCK_SKEW_MS / 2).toISOString());
      expect(liveShipSession(workDir)?.issue).toBe(65);
    });

    it('a state file in a phase before BUILD is no session', () => {
      createWorkflowState('66-run', 66, 'SCOPE');
      expect(liveShipSession(workDir)).toBeNull();
    });
  });

  describe('Integration: hook blocks/allows Engineer spawns', () => {
    const hookPath = join(import.meta.dir, '..', '..', 'hooks', 'AgentBriefGuard.hook.ts');

    // Build a valid agent payload with correct template markers
    function makePayload(agentType: string, extras: Record<string, unknown> = {}) {
      const markers: Record<string, string[]> = {
        Engineer: ['## Context', '## Task', '## Verify', '## Report back'],
        QATester: ['## Context', '## Environment', '## Test scenarios'],
        Pentester: ['## Context', '## Scan scope', '## Report'],
      };

      const prompt = (markers[agentType] || []).join('\n\nContent here.\n\n');
      return JSON.stringify({
        tool_name: 'Agent',
        tool_input: {
          prompt,
          subagent_type: agentType,
          mode: 'bypassPermissions',
          ...extras,
        },
      });
    }

    // #2881: an agent working an issue outside a ship run may use the
    // Engineer; it is told what a ship run would have added instead.
    it('ALLOWS Engineer with an advisory when no .ship-active marker exists (#2881)', async () => {
      const proc = Bun.spawn(['bun', 'run', hookPath], {
        stdin: Buffer.from(makePayload('Engineer')),
        stdout: 'pipe',
        stderr: 'pipe',
        env: { ...process.env, PAI_DIR: tempDir, RUNGATE_WORK_DIR: workDir, HOOK_EVENT: 'PreToolUse' },
      });

      const stdout = await new Response(proc.stdout).text();
      const stderr = await new Response(proc.stderr).text();
      await proc.exited;

      expect(stdout).not.toContain('"decision":"block"');
      expect(stdout).toContain('ADVISORY: no ship session');
      expect(stderr).toContain('spawn validated');
      expect(stderr).not.toContain('BLOCKED');
    });

    it('ALLOWS Engineer when valid .ship-active marker exists', async () => {
      const now = new Date().toISOString();
      createShipMarker('65-engineer-guard', 65, now);
      createCheckpointWithSizing('65-engineer-guard', 'S');

      const proc = Bun.spawn(['bun', 'run', hookPath], {
        stdin: Buffer.from(makePayload('Engineer')),
        stdout: 'pipe',
        stderr: 'pipe',
        env: { ...process.env, PAI_DIR: tempDir, RUNGATE_WORK_DIR: workDir, HOOK_EVENT: 'PreToolUse' },
      });

      const stdout = await new Response(proc.stdout).text();
      const stderr = await new Response(proc.stderr).text();
      await proc.exited;

      expect(stdout).not.toContain('"decision":"block"');
      expect(stdout).toContain('system-reminder');
      expect(stderr).toContain('spawn validated');
    });

    it('ALLOWS Engineer with the advisory when the marker is stale (> 4 hours old) (#2881)', async () => {
      const staleTs = new Date(Date.now() - 5 * 60 * 60 * 1000).toISOString();
      createShipMarker('65-engineer-guard', 65, staleTs);

      const proc = Bun.spawn(['bun', 'run', hookPath], {
        stdin: Buffer.from(makePayload('Engineer')),
        stdout: 'pipe',
        stderr: 'pipe',
        env: { ...process.env, PAI_DIR: tempDir, RUNGATE_WORK_DIR: workDir, HOOK_EVENT: 'PreToolUse' },
      });

      const stdout = await new Response(proc.stdout).text();
      const stderr = await new Response(proc.stderr).text();
      await proc.exited;

      expect(stdout).not.toContain('"decision":"block"');
      expect(stdout).toContain('ADVISORY: no ship session');
      expect(stderr).toContain('spawn validated');
    });

    it('ALLOWS Engineer with no advisory when a valid marker exists (#2881)', async () => {
      createShipMarker('65-engineer-guard', 65, new Date().toISOString());
      const proc = Bun.spawn(['bun', 'run', hookPath], {
        stdin: Buffer.from(makePayload('Engineer')),
        stdout: 'pipe',
        stderr: 'pipe',
        env: { ...process.env, PAI_DIR: tempDir, RUNGATE_WORK_DIR: workDir, HOOK_EVENT: 'PreToolUse' },
      });
      const stdout = await new Response(proc.stdout).text();
      await proc.exited;
      expect(stdout).not.toContain('"decision":"block"');
      expect(stdout).not.toContain('ADVISORY: no ship session');
    });

    it('Quinn NOT affected — passes with active ship session', async () => {
      const now = new Date().toISOString();
      createShipMarker('65-engineer-guard', 65, now);

      const proc = Bun.spawn(['bun', 'run', hookPath], {
        stdin: Buffer.from(makePayload('QATester')),
        stdout: 'pipe',
        stderr: 'pipe',
        env: { ...process.env, PAI_DIR: tempDir, RUNGATE_WORK_DIR: workDir, HOOK_EVENT: 'PreToolUse' },
      });

      const stdout = await new Response(proc.stdout).text();
      const stderr = await new Response(proc.stderr).text();
      await proc.exited;

      expect(stdout).not.toContain('"decision":"block"');
      expect(stdout).toContain('system-reminder');
      expect(stderr).toContain('spawn validated');
    });

    it('Rook NOT affected — passes with active ship session', async () => {
      const now = new Date().toISOString();
      createShipMarker('65-engineer-guard', 65, now);

      const proc = Bun.spawn(['bun', 'run', hookPath], {
        stdin: Buffer.from(makePayload('Pentester')),
        stdout: 'pipe',
        stderr: 'pipe',
        env: { ...process.env, PAI_DIR: tempDir, RUNGATE_WORK_DIR: workDir, HOOK_EVENT: 'PreToolUse' },
      });

      const stdout = await new Response(proc.stdout).text();
      const stderr = await new Response(proc.stderr).text();
      await proc.exited;

      expect(stdout).not.toContain('"decision":"block"');
      expect(stdout).toContain('system-reminder');
      expect(stderr).toContain('spawn validated');
    });
  });

  // #2881: what the decision itself returns, read without the hook process.
  describe('validateAgentBrief: no ship session is an advisory, not a refusal (#2881)', () => {
    const brief = (mode: string | undefined) => ({
      tool_name: 'Agent',
      tool_input: {
        prompt: ['## Context', '## Task', '## Verify', '## Report back'].join('\n\nContent here.\n\n'),
        subagent_type: 'Engineer',
        ...(mode ? { mode } : {}),
      },
    });

    it('passes, names what a ship run adds, and logs an unblocked no_ship_session signal', () => {
      const r = validateAgentBrief(brief('bypassPermissions') as never, workDir, tempDir);
      expect(r.action).toBe('pass');
      const advisory = r.outputs.find(o => o.startsWith('ADVISORY: no ship session'));
      expect(advisory).toBeDefined();
      for (const word of ['scope', 'criteria', 'discovery', 'sizing']) expect(advisory!.toLowerCase()).toContain(word);
      expect(r.signalEvents).toContainEqual(expect.objectContaining({
        type: 'agent_spawn_advisory', agent: 'marcus', blocked: false, advisory_reason: 'no_ship_session',
      }));
      expect(r.signalEvents.some(e => e.blocked === true)).toBe(false);
    });

    it('a fresh marker gives no advisory and no no_ship_session signal', () => {
      createShipMarker('65-engineer-guard', 65, new Date().toISOString());
      const r = validateAgentBrief(brief('bypassPermissions') as never, workDir, tempDir);
      expect(r.action).toBe('pass');
      expect(r.outputs.some(o => o.startsWith('ADVISORY: no ship session'))).toBe(false);
      expect(r.signalEvents.some(e => e.advisory_reason === 'no_ship_session')).toBe(false);
    });

    // #2899 review round 1: a marker whose date cannot be read is no evidence
    // of a session, at either reader; and a stale marker must not hide a live
    // ship run's workflow-state.json.
    it('a marker with an unreadable date is no session: the advisory is printed', () => {
      createShipMarker('65-bad-date', 65, 'not-a-date');
      const r = validateAgentBrief(brief('bypassPermissions') as never, workDir, tempDir);
      expect(r.outputs.some(o => o.startsWith('ADVISORY: no ship session'))).toBe(true);
    });

    it('an unreadable date beside a fresh marker does not hide the fresh one', () => {
      createShipMarker('65-bad-date', 65, 'yesterday');
      createShipMarker('66-fresh', 66, new Date().toISOString());
      const r = validateAgentBrief(brief('bypassPermissions') as never, workDir, tempDir);
      expect(r.outputs.some(o => o.startsWith('ADVISORY: no ship session'))).toBe(false);
    });

    it('a stale marker does not hide a live ship run in workflow-state.json', () => {
      createShipMarker('60-old', 60, new Date(Date.now() - 5 * 60 * 60 * 1000).toISOString());
      mkdirSync(join(workDir, '66-live'), { recursive: true });
      writeFileSync(join(workDir, '66-live', 'workflow-state.json'), JSON.stringify({ issue: 66, phase: 'BUILD' }));
      const r = validateAgentBrief(brief('bypassPermissions') as never, workDir, tempDir);
      expect(r.outputs.some(o => o.startsWith('ADVISORY: no ship session'))).toBe(false);
      expect(r.signalEvents.some(e => e.advisory_reason === 'no_ship_session')).toBe(false);
    });

    // #2899 review round 2: the reader itself drops an unreadable date, so the
    // row does not depend on which marker readdir returns first; and a
    // workflow-state.json is live only while it is fresh.
    it('the marker reader drops a marker whose date does not parse', () => {
      createShipMarker('65-bad-date', 65, 'not-a-date');
      expect(readShipMarker(workDir)).toBeNull();
    });

    it('a workflow-state.json left by a finished run days ago is no session', () => {
      const dir = join(workDir, '66-done');
      mkdirSync(dir, { recursive: true });
      const wf = join(dir, 'workflow-state.json');
      writeFileSync(wf, JSON.stringify({ issue: 66, phase: 'DONE' }));
      const old = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);
      utimesSync(wf, old, old);
      const r = validateAgentBrief(brief('bypassPermissions') as never, workDir, tempDir);
      expect(r.outputs.some(o => o.startsWith('ADVISORY: no ship session'))).toBe(true);
      expect(r.signalEvents).toContainEqual(expect.objectContaining({ advisory_reason: 'no_ship_session' }));
    });

    // #2899 review round 3, Jason's option 1: every live-phase file is read and
    // the newest decides, so the order readdir lists them in cannot matter. The
    // same two directories swap contents between the cases, so whatever order
    // readdir uses (APFS lists by name hash), one case lists the old file first.
    for (const [doneName, liveName] of [['run-x', 'run-y'], ['run-y', 'run-x']]) {
      it(`a three-day-old DONE file does not hide a live BUILD run (${doneName} beside ${liveName})`, () => {
        const old = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);
        mkdirSync(join(workDir, doneName), { recursive: true });
        const done = join(workDir, doneName, 'workflow-state.json');
        writeFileSync(done, JSON.stringify({ issue: 66, phase: 'DONE' }));
        utimesSync(done, old, old);
        mkdirSync(join(workDir, liveName), { recursive: true });
        writeFileSync(join(workDir, liveName, 'workflow-state.json'), JSON.stringify({ issue: 67, phase: 'BUILD' }));
        const r = validateAgentBrief(brief('bypassPermissions') as never, workDir, tempDir);
        expect(r.outputs.some(o => o.startsWith('ADVISORY: no ship session'))).toBe(false);
        expect(r.signalEvents.some(e => e.advisory_reason === 'no_ship_session')).toBe(false);
      });
    }

    it('the real marker reader returns the newest of two valid markers, in either order', () => {
      createShipMarker('run-x', 60, '2026-06-29T10:00:00Z');
      createShipMarker('run-y', 65, '2026-06-29T14:00:00Z');
      expect(readShipMarker(workDir)).toEqual({ issue: 65, ts: '2026-06-29T14:00:00Z' });
      createShipMarker('run-x', 65, '2026-06-29T14:00:00Z');
      createShipMarker('run-y', 60, '2026-06-29T10:00:00Z');
      expect(readShipMarker(workDir)).toEqual({ issue: 65, ts: '2026-06-29T14:00:00Z' });
    });

    // #2918: the bypass and check 3 read the same evidence.
    it('a nested live workflow-state.json and no marker: the Engineer gets no advisory', () => {
      createWorkflowState('rungate/66', 66, 'BUILD');
      const r = validateAgentBrief(brief('bypassPermissions') as never, workDir, tempDir);
      expect(r.action).toBe('pass');
      expect(r.outputs.some(o => o.startsWith('ADVISORY: no ship session'))).toBe(false);
    });

    const quinn = {
      tool_name: 'Agent',
      tool_input: {
        prompt: ['## Context', '## Environment', '## Test scenarios'].join('\n\nContent here.\n\n'),
        subagent_type: 'QATester',
        mode: 'bypassPermissions',
      },
    };

    it('a Quinn spawn with only a live workflow-state.json is checked, as with a marker', () => {
      createWorkflowState('66-run', 66, 'BUILD');
      const byState = validateAgentBrief(quinn as never, workDir, tempDir);
      expect(byState.action).toBe('pass');
      rmSync(join(workDir, '66-run'), { recursive: true, force: true });
      createShipMarker('66-run', 66, new Date().toISOString());
      const byMarker = validateAgentBrief(quinn as never, workDir, tempDir);
      expect(byMarker.action).toBe('pass');
      expect(byState.outputs).toEqual(byMarker.outputs);
    });

    // Review of #2977: so a Quinn spawn with no mode is refused under a state
    // file exactly as under a marker, which is the path #2918 asks for.
    it('a Quinn spawn with no mode is refused alike under a live state file and a marker', () => {
      const noMode = { ...quinn, tool_input: { ...quinn.tool_input, mode: undefined } };
      createWorkflowState('66-run', 66, 'BUILD', 1);
      const byState = validateAgentBrief(noMode as never, workDir, tempDir);
      rmSync(join(workDir, '66-run'), { recursive: true, force: true });
      createShipMarker('66-run', 66, hoursAgo(1));
      const byMarker = validateAgentBrief(noMode as never, workDir, tempDir);
      expect(byState.action).toBe('block');
      expect(byState.blockReason).toContain('bypassPermissions');
      expect(byState.blockReason).toBe(byMarker.blockReason);
    });

    it('a Quinn spawn with no live session takes the bypass', () => {
      createWorkflowState('66-run', 66, 'BUILD', 5);
      expect(validateAgentBrief(quinn as never, workDir, tempDir).action).toBe('exit');
    });

    it('the permission-mode refusal is unchanged with no ship session', () => {
      const r = validateAgentBrief(brief(undefined) as never, workDir, tempDir);
      expect(r.action).toBe('block');
      expect(r.blockReason).toContain('bypassPermissions');
      expect(r.signalEvents).toContainEqual(expect.objectContaining({ blocked: true, block_reason: 'missing_bypass_permissions' }));
    });
  });
});
