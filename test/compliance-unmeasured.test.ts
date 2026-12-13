/**
 * A tool that was not there has not PASSED the compliance scan — it has not
 * been part of one, and those are different states (#597, #626 AC-10).
 *
 * Covers SC-2077, SC-2078, SC-2079, SC-2080 (INSTRUCTION-COMPLIANCE-SPEC.md).
 *
 * `lib/tool-probe.ts` already knows the difference between absent, errored and
 * clean. `runTemplateCompliance` threw that away at the door — it read
 * `.available` off each probe and kept nothing else, so a report produced with
 * agnix missing was byte-indistinguishable from one produced with agnix
 * installed and silent, and `overallQuality` came back as a tidy average over
 * whichever tool had answered. That is *Silent Default Substitution* in
 * `.claude/rules/config-access.md`: a number is indistinguishable from success,
 * and UNMEASURED is not.
 *
 * Every case here injects its probes through the one exported seam rather than
 * mutating `PATH`, and every injected reading carries a `PLANTED-…` sentinel no
 * real spawn can produce — so a case that passes because the machine happens to
 * have (or lack) agnix is not possible. The surface is deliberately empty: the
 * subject is the reading, not the scan, and an empty surface means no tool is
 * spawned at all, on any machine, with or without a network.
 */

import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import {
  COMPLIANCE_TOOL_PROBE_TIMEOUT_MS,
  COMPLIANCE_TOOLS,
  complianceReading,
  overallQualityOf,
  probeComplianceTools,
  REPORAILS_SWEEP_SH,
  runTemplateCompliance,
  type ComplianceReport,
  type ComplianceTool,
  type FileScore,
} from "../lib/compliance";
import { structuralCut } from "../lib/source-slice";
import { TOOL_PROBE_TIMEOUT_MS, probeExternalTool, toolProbe, type ToolProbe, type ToolProbeOutcome } from "../lib/tool-probe";

/**
 * The one case here that reaches a real spawn needs longer than the probe it
 * is waiting for, or the two race and which message you get is not decided by
 * the code under test.
 *
 * Bun's default test timeout is 5000ms and `TOOL_PROBE_TIMEOUT_MS` is also
 * 5000ms, so a probe that uses its whole budget — `npx @reporails/cli
 * version` does exactly that whenever the package is not already cached —
 * times the TEST out first. That is not a hypothetical: this case failed on
 * the full-suite run of the commit that introduced it, with
 * `this test timed out after 5000ms`, while passing in isolation. Shipping it
 * that way would have replaced the flake #597 is about with a new one.
 *
 * The case waits on RepoRails' probe, whose budget is its own since #2609,
 * so the bound follows that budget rather than the shared one.
 */
const REAL_PROBE_TIMEOUT_MS = COMPLIANCE_TOOL_PROBE_TIMEOUT_MS.reporails + 20_000;

const COMPLIANCE_SOURCE = readFileSync(
  join(import.meta.dir, "..", "lib", "compliance.ts"),
  "utf-8",
);

/** A reading no real spawn could produce, so the seam is observable on any machine. */
function planted(tool: ComplianceTool, outcome: ToolProbeOutcome): ToolProbe {
  return toolProbe({
    outcome,
    tool,
    exitCode: outcome === "absent" ? null : outcome === "available" ? 0 : 3,
    reason: `PLANTED-${tool}-${outcome}`,
  });
}

type ToolStates = Record<ComplianceTool, ToolProbeOutcome>;

async function reportFor(states: ToolStates): Promise<ComplianceReport> {
  const root = mkdtempSync(join(tmpdir(), "compliance-unmeasured-"));
  const probes = {} as Record<ComplianceTool, ToolProbe>;
  for (const tool of COMPLIANCE_TOOLS) probes[tool] = planted(tool, states[tool]);
  return runTemplateCompliance(root, {
    // Nothing to scan. The subject is the reading, not the scan, and an empty
    // surface keeps every case offline and spawn-free.
    surface: [],
    writeReport: false,
    probes,
  });
}

function namesOf(report: ComplianceReport): string[] {
  return report.reading.unmeasured.map(u => u.tool).sort();
}

describe("SC-2080: the probe seam is injected, not discovered through PATH", () => {
  test("lib/compliance.ts asks the availability question in exactly one place", () => {
    // Two deciders that agree are behaviourally one, and a second probe would
    // survive any mutation of this one.
    const calls = [...COMPLIANCE_SOURCE.matchAll(/probeExternalTool\s*\(/g)].length;
    expect(calls, "the probe call must live only inside probeComplianceTools").toBe(1);
    expect(COMPLIANCE_SOURCE).toContain("export function probeComplianceTools");
  });

  test("an injected reading reaches the report verbatim", async () => {
    const report = await reportFor({ agnix: "errored", reporails: "absent" });
    expect(report.toolProbes.agnix.reason).toBe("PLANTED-agnix-errored");
    expect(report.toolProbes.reporails.reason).toBe("PLANTED-reporails-absent");
    expect(report.toolProbes.agnix.outcome).toBe("errored");
    expect(report.toolProbes.reporails.outcome).toBe("absent");
  });

  test("an un-injected tool still falls through to the real probe", () => {
    // Only `agnix` is supplied. `reporails` must come back from a spawn — so
    // the seam is an override, not a replacement that silently drops the tool.
    const probes = probeComplianceTools({ agnix: planted("agnix", "absent") });
    expect(probes.agnix.reason).toBe("PLANTED-agnix-absent");
    expect(probes.reporails.reason).not.toContain("PLANTED");
    expect(probes.reporails.tool.length).toBeGreaterThan(0);
  }, REAL_PROBE_TIMEOUT_MS);

  test("the real-probe case is allowed strictly more time than the probe it waits for", () => {
    // The guard on the line above, asserted rather than left as a comment:
    // a later edit lowering either number back into a tie reintroduces the
    // race, and a timeout failure reads like a broken probe rather than a
    // budget that was always too small.
    expect(REAL_PROBE_TIMEOUT_MS).toBeGreaterThan(Math.max(...Object.values(COMPLIANCE_TOOL_PROBE_TIMEOUT_MS)));
  });

  test("available is derived from the outcome and cannot be set against it", () => {
    // The projection has one owner, so an injected probe cannot claim to be
    // available while reporting that it was absent.
    for (const outcome of ["available", "absent", "errored"] as ToolProbeOutcome[]) {
      const probe = toolProbe({ outcome, tool: "x", reason: "r" });
      expect(probe.available).toBe(outcome === "available");
    }
  });
});

describe("SC-2077: the report keeps the whole probe, and toolsAvailable is its projection", () => {
  test("every tool has a full probe on the report", async () => {
    const report = await reportFor({ agnix: "available", reporails: "errored" });
    for (const tool of COMPLIANCE_TOOLS) {
      const probe = report.toolProbes[tool];
      expect(probe, `no probe recorded for ${tool}`).toBeDefined();
      expect(probe.outcome).toMatch(/^(available|absent|errored)$/);
      expect(probe.reason.length, `${tool} recorded an empty reason`).toBeGreaterThan(0);
    }
  });

  test("toolsAvailable agrees with the probes it is derived from, in all four states", async () => {
    const states: ToolStates[] = [
      { agnix: "available", reporails: "available" },
      { agnix: "absent", reporails: "available" },
      { agnix: "available", reporails: "errored" },
      { agnix: "absent", reporails: "absent" },
    ];
    for (const s of states) {
      const report = await reportFor(s);
      for (const tool of COMPLIANCE_TOOLS) {
        expect(report.toolsAvailable[tool]).toBe(report.toolProbes[tool].available);
        expect(report.toolsAvailable[tool]).toBe(s[tool] === "available");
      }
    }
  });
});

describe("SC-2078: an unavailable tool makes the reading UNMEASURED and is named in it", () => {
  test("both available — the reading is MEASURED and names nothing", async () => {
    const report = await reportFor({ agnix: "available", reporails: "available" });
    expect(report.reading.reading).toBe("MEASURED");
    expect(report.reading.unmeasured).toEqual([]);
    expect(report.reading.reason).toBeNull();
  });

  test("one absent — the reading names exactly that tool, and the score is withheld", async () => {
    const report = await reportFor({ agnix: "absent", reporails: "available" });
    expect(report.reading.reading).toBe("UNMEASURED");
    expect(namesOf(report)).toEqual(["agnix"]);
    expect(report.reading.unmeasured[0].outcome).toBe("absent");
    expect(report.reading.reason).toContain("agnix");
    expect(report.reading.reason).toContain("PLANTED-agnix-absent");
    expect(report.reading.reason).not.toContain("reporails");
    expect(report.overallQuality).toBeNull();
  });

  test("one errored — the reading names exactly that tool, and the score is withheld", async () => {
    const report = await reportFor({ agnix: "available", reporails: "errored" });
    expect(report.reading.reading).toBe("UNMEASURED");
    expect(namesOf(report)).toEqual(["reporails"]);
    expect(report.reading.unmeasured[0].outcome).toBe("errored");
    expect(report.reading.reason).toContain("reporails");
    expect(report.reading.reason).toContain("PLANTED-reporails-errored");
    expect(report.overallQuality).toBeNull();
  });

  test("both absent — the reading names both, and the score is withheld", async () => {
    const report = await reportFor({ agnix: "absent", reporails: "absent" });
    expect(report.reading.reading).toBe("UNMEASURED");
    expect(namesOf(report)).toEqual(["agnix", "reporails"]);
    expect(report.reading.reason).toContain("PLANTED-agnix-absent");
    expect(report.reading.reason).toContain("PLANTED-reporails-absent");
    expect(report.overallQuality).toBeNull();
  });

  test("the reason says UNMEASURED in so many words", async () => {
    // `0`, `{}`, `null` and silence are indistinguishable from success. The
    // word is the only part of the reading a log reader sees.
    const report = await reportFor({ agnix: "absent", reporails: "errored" });
    expect(report.reading.reason).toContain("UNMEASURED");
  });

  test("an errored tool is not reported as an absent one", async () => {
    // The whole point of #626's three outcomes: a tool that ran and failed is
    // a different fact from a tool that was never there, and a remediation
    // that installs the tool fixes only one of them.
    const absent = await reportFor({ agnix: "absent", reporails: "available" });
    const errored = await reportFor({ agnix: "errored", reporails: "available" });
    expect(absent.reading.unmeasured[0].outcome).toBe("absent");
    expect(errored.reading.unmeasured[0].outcome).toBe("errored");
    expect(absent.reading.reason).not.toEqual(errored.reading.reason);
  });
});

describe("SC-2079: the quality score is withheld, not averaged over whoever answered", () => {
  const scored: FileScore[] = [
    // A quality score is RepoRails', so a file carrying one was read by it (#755).
    { file: "a.md", agnixFindings: 0, reporailsFindings: 0, reporailsQuality: 8, findings: [], scoredBy: ["reporails"] },
    { file: "b.md", agnixFindings: 0, reporailsFindings: 0, reporailsQuality: 6, findings: [], scoredBy: ["reporails"] },
  ];

  test("a MEASURED reading averages the files that carry a score", () => {
    // Without this case, "withheld" is satisfied by returning null always —
    // the cheapest wrong fix, and the one an empty surface cannot distinguish.
    const reading = complianceReading({
      agnix: toolProbe({ outcome: "available", tool: "agnix", exitCode: 0, reason: "ok" }),
      reporails: toolProbe({ outcome: "available", tool: "reporails", exitCode: 0, reason: "ok" }),
    });
    expect(reading.reading).toBe("MEASURED");
    // #3002: the mean travels with its population, so no reader re-derives it.
    expect(overallQualityOf(scored, reading)).toEqual({ mean: 7, read: 2, of: 2 });
  });

  test("#3002: a mean over part of the surface says so — read is less than of", () => {
    const reading = complianceReading({
      agnix: toolProbe({ outcome: "available", tool: "agnix", exitCode: 0, reason: "ok" }),
      reporails: toolProbe({ outcome: "available", tool: "reporails", exitCode: 0, reason: "ok" }),
    });
    const partial: FileScore[] = [
      ...scored,
      { file: "c.md", agnixFindings: 0, reporailsFindings: 0, reporailsQuality: null, findings: [], scoredBy: ["agnix"] },
    ];
    const q = overallQualityOf(partial, reading);
    expect(q, "the unscored file is in the population, not in the mean").toEqual({ mean: 7, read: 2, of: 3 });
    expect(q!.read).toBeLessThan(q!.of);
  });

  test("an UNMEASURED reading withholds the same number", () => {
    const reading = complianceReading({
      agnix: toolProbe({ outcome: "absent", tool: "agnix", reason: "not here" }),
      reporails: toolProbe({ outcome: "available", tool: "reporails", exitCode: 0, reason: "ok" }),
    });
    expect(reading.reading).toBe("UNMEASURED");
    expect(
      overallQualityOf(scored, reading),
      "a score averaged over the tool that did answer reports a number for a surface nobody measured",
    ).toBeNull();
  });

  test("the report's score comes from that one binding", () => {
    // The two cases above are only load-bearing for the report if the report
    // routes through them. One call site, so there is one thing to mutate.
    const mentions = [...COMPLIANCE_SOURCE.matchAll(/overallQualityOf\s*\(/g)].length;
    const declarations = [...COMPLIANCE_SOURCE.matchAll(/function\s+overallQualityOf\s*\(/g)].length;
    expect(declarations, "one declaration, so there is one thing to mutate").toBe(1);
    expect(mentions - declarations, "overallQualityOf must be called exactly once").toBe(1);
    expect(COMPLIANCE_SOURCE).toContain("overallQuality: overallQualityOf(");
  });

  // #3002: coverage used to be re-derived by each reader, so one that took the
  // stored mean without recomputing read part of the surface as all of it.
  // It is now computed once, where the mean is, and stored with it.
  test("#3002: no reader recomputes coverage — overallQualityCoverage is called only inside overallQualityOf", () => {
    const calls = (src: string) => [...src.matchAll(/overallQualityCoverage\s*\(/g)].length;
    const declarations = [...COMPLIANCE_SOURCE.matchAll(/function\s+overallQualityCoverage\s*\(/g)].length;
    const inside = calls(structuralCut(COMPLIANCE_SOURCE, "export function overallQualityOf(", { endAnchor: "\n}" }));
    expect(declarations, "one declaration, so there is one thing to mutate").toBe(1);
    expect(inside, "the census is about a call that exists: overallQualityOf takes its population from it").toBe(1);
    expect(calls(COMPLIANCE_SOURCE) - declarations - inside, "a call outside overallQualityOf recomputes coverage").toBe(0);
    expect(COMPLIANCE_SOURCE, "exported, another module could recompute it").not.toMatch(/export\s+function\s+overallQualityCoverage/);
  });
});

/**
 * #2609: on a fresh machine `npx @reporails/cli version` installs uv and
 * fetches the Python CLI before it prints a line — 13s cold on a laptop that
 * already had uv. Under the shared 5-second budget the probe was killed
 * mid-install, so a cold CI runner read RepoRails as broken and never wrote
 * its cache.
 *
 * The fake CLI goes on a SUBPROCESS's PATH, never this process's, which is
 * the reason the file's other cases inject their probes: nothing here leaks
 * into the rest of the suite. It answers after 6 seconds, the least that a
 * 5-second budget cannot wait for.
 */
describe("#2609: a RepoRails CLI that is still installing is not read as broken", () => {
  const SLOW_CLI_SECONDS = 6;

  test("RepoRails has a budget of its own, longer than the slow CLI; agnix keeps the shared one", () => {
    expect(COMPLIANCE_TOOL_PROBE_TIMEOUT_MS.reporails).toBeGreaterThan(SLOW_CLI_SECONDS * 1000);
    expect(COMPLIANCE_TOOL_PROBE_TIMEOUT_MS.agnix).toBe(TOOL_PROBE_TIMEOUT_MS);
    expect(Object.keys(COMPLIANCE_TOOL_PROBE_TIMEOUT_MS).sort()).toEqual([...COMPLIANCE_TOOLS].sort());
  });

  test("a CLI that answers after six seconds reads as available, with its version", () => {
    const dir = mkdtempSync(join(tmpdir(), "rg-2609-slow-cli-"));
    try {
      const bin = join(dir, "bin");
      mkdirSync(bin);
      writeFileSync(
        join(bin, "npx"),
        `#!/bin/sh\necho 'uv not found — installing...' >&2\nsleep ${SLOW_CLI_SECONDS}\necho 'CLI:     9.9.1'\n`,
      );
      chmodSync(join(bin, "npx"), 0o755);
      const script = join(dir, "probe.ts");
      writeFileSync(
        script,
        `import { probeComplianceTools } from ${JSON.stringify(join(import.meta.dir, "..", "lib", "compliance.ts"))};\n` +
          `console.log(JSON.stringify(probeComplianceTools().reporails));\n`,
      );
      const run = Bun.spawnSync([process.execPath, script], {
        env: { ...process.env, PATH: `${bin}:/bin:/usr/bin` },
        stdout: "pipe",
        stderr: "pipe",
      });
      const out = run.stdout.toString().trim();
      expect(run.exitCode, run.stderr.toString()).toBe(0);
      const probe = JSON.parse(out.split("\n").pop() ?? "null") as ToolProbe;
      // The fake's own sentinel, so a real RepoRails on this machine cannot
      // pass the case: only the slow stand-in prints 9.9.1.
      expect(probe.outcome, probe.reason).toBe("available");
      expect(probe.answer).toBe("CLI:     9.9.1");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});

/**
 * #4467: RepoRails' timeout ends the whole check it started, not only `npx`.
 *
 * On nuc01 the 60 s timeout signalled only `npx`; the `ails` python process
 * further down (npx → uv → ails) outlived it, re-parented to init, held a
 * finished worktree open for half an hour. The fake `npx` here starts a
 * sleeping grandchild and never exits, the same shape. It goes on a
 * SUBPROCESS's PATH, never this process's, as in the #2609 case above.
 */
describe("#4467: the RepoRails timeout leaves no process of the check behind", () => {
  function processAlive(pid: number): boolean {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }

  test("a check that hangs is read as null and its grandchild is gone", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rg-4467-hung-check-"));
    let grandchild = 0;
    let run: ReturnType<typeof Bun.spawn> | undefined;
    try {
      const bin = join(dir, "bin");
      mkdirSync(bin);
      const pidFile = join(dir, "grandchild.pid");
      writeFileSync(
        join(bin, "npx"),
        `#!/bin/sh\nsleep 300 &\necho $! > ${JSON.stringify(pidFile)}\nwait\n`,
      );
      chmodSync(join(bin, "npx"), 0o755);
      const script = join(dir, "run.ts");
      writeFileSync(
        script,
        `import { runRepoRailsOne } from ${JSON.stringify(join(import.meta.dir, "..", "lib", "compliance.ts"))};\n` +
          `console.log(JSON.stringify(await runRepoRailsOne("x.md", 1000)));\n`,
      );
      run = Bun.spawn([process.execPath, script], {
        env: { ...process.env, PATH: `${bin}:/bin:/usr/bin` },
        stdout: "pipe",
        stderr: "pipe",
      });
      const out = (await new Response(run.stdout as ReadableStream).text()).trim();
      await run.exited;
      grandchild = Number(readFileSync(pidFile, "utf-8").trim());
      expect(grandchild, "the fake npx never recorded its grandchild").toBeGreaterThan(1);
      expect(out.split("\n").pop()).toBe("null");
      // Give the kernel a moment to reap; the group kill is synchronous, the exit is not.
      for (let i = 0; i < 20 && processAlive(grandchild); i++) await Bun.sleep(50);
      expect(processAlive(grandchild), `grandchild ${grandchild} outlived the timeout`).toBe(false);
    } finally {
      run?.kill();
      if (grandchild > 1 && processAlive(grandchild)) process.kill(grandchild, "SIGKILL");
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});

/**
 * #4487: a caller that ends BEFORE the timer fires leaves no process of the
 * check behind. The fake `npx` starts its grandchild in a NEW SESSION
 * (`setsid`, as the orphan seen on nuc01 had), so neither a kill of npx's
 * process group nor a kill of the caller's group reaches it: only a sweep of
 * everything that carries the check's tag does.
 */
describe("#4487: a caller ended by a signal leaves no process of the RepoRails check behind", () => {
  const alive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  /** Runs a caller around `runRepoRailsOne`, ends it as `end` says, returns whether the grandchild outlived 2 s. */
  async function outlives(
    end: (caller: ReturnType<typeof Bun.spawn>) => void,
    timeoutMs: number,
    expectOut?: string,
  ): Promise<{ grandchild: number; out: string; survived: boolean }> {
    const dir = mkdtempSync(join(tmpdir(), "rg-4487-caller-"));
    let grandchild = 0;
    let caller: ReturnType<typeof Bun.spawn> | undefined;
    try {
      const bin = join(dir, "bin");
      mkdirSync(bin);
      const pidFile = join(dir, "grandchild.pid");
      const detach =
        "if command -v setsid >/dev/null 2>&1; then setsid sleep 300 &\n" +
        "else perl -e 'use POSIX; setsid; exec @ARGV' sleep 300 &\nfi\n";
      writeFileSync(
        join(bin, "npx"),
        `#!/bin/sh\n${detach}echo $! > ${JSON.stringify(pidFile)}\nwait\n`,
      );
      chmodSync(join(bin, "npx"), 0o755);
      const script = join(dir, "run.ts");
      writeFileSync(
        script,
        `import { runRepoRailsOne } from ${JSON.stringify(join(import.meta.dir, "..", "lib", "compliance.ts"))};\n` +
          `console.log(JSON.stringify(await runRepoRailsOne("x.md", ${timeoutMs})));\n`,
      );
      caller = Bun.spawn([process.execPath, script], {
        env: { ...process.env, PATH: `${bin}:/bin:/usr/bin` },
        stdout: "pipe",
        stderr: "ignore",
        detached: true, // leads its own group, so case (c) can aim at the group
      });
      const outP = new Response(caller.stdout as ReadableStream).text();
      for (let i = 0; i < 100; i++) {
        try {
          grandchild = Number(readFileSync(pidFile, "utf-8").trim());
        } catch {
          // not written yet
        }
        if (grandchild > 1) break;
        await Bun.sleep(50);
      }
      expect(grandchild, "the fake npx never recorded its grandchild").toBeGreaterThan(1);
      expect(alive(grandchild), "the grandchild was not running when the caller was ended").toBe(true);
      end(caller);
      await caller.exited;
      const out = (await outP).trim();
      for (let i = 0; i < 40 && alive(grandchild); i++) await Bun.sleep(50);
      const survived = alive(grandchild);
      if (expectOut !== undefined) expect(out.split("\n").pop()).toBe(expectOut);
      return { grandchild, out, survived };
    } finally {
      if (grandchild > 1 && alive(grandchild)) process.kill(grandchild, "SIGKILL");
      try {
        if (caller) process.kill(-caller.pid, "SIGKILL");
      } catch {
        // gone
      }
      rmSync(dir, { recursive: true, force: true });
    }
  }

  for (const sig of ["SIGTERM", "SIGINT", "SIGHUP", "SIGKILL"] as const) {
    test(`(a/b) the caller is sent ${sig}: the grandchild is gone within 2 s`, async () => {
      const r = await outlives((c) => c.kill(sig), 30_000);
      expect(r.survived, `grandchild ${r.grandchild} outlived a caller ended by ${sig}`).toBe(false);
    }, 30_000);
  }

  test("(c) SIGTERM to the caller's process group: the grandchild is gone within 2 s", async () => {
    const r = await outlives((c) => process.kill(-c.pid, "SIGTERM"), 30_000);
    expect(r.survived, `grandchild ${r.grandchild} outlived a group SIGTERM`).toBe(false);
  }, 30_000);

  test("(c2) SIGKILL to the caller's whole process group: the grandchild is gone within 2 s", async () => {
    // Nothing in the group survives to react, so only a watcher outside it can sweep.
    const r = await outlives((c) => process.kill(-c.pid, "SIGKILL"), 30_000);
    expect(r.survived, `grandchild ${r.grandchild} outlived a group SIGKILL`).toBe(false);
  }, 30_000);

  test("(d) control: the timeout still reads null with the setsid grandchild gone", async () => {
    // The caller is left alone; the 1 s timer ends the check and the caller exits.
    const r = await outlives(() => {}, 1_000, "null");
    expect(r.survived, `grandchild ${r.grandchild} outlived the timeout`).toBe(false);
  }, 30_000);
});

/**
 * #4501: macOS's `ps` prints no environment, so the tag reading finds nothing
 * there. The sweep also walks the process tree under the `npx` pid it is given.
 * These cases run the sweep script directly with a needle that matches nothing,
 * so only the tree walk can be what ends a process.
 */
describe("#4501: the RepoRails sweep walks the process tree under npx", () => {
  const alive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  /** Runs the sweep script as `RG_SWEEP_ROOT=root`, with a needle no process carries. */
  function sweep(root: number): void {
    const r = Bun.spawnSync(["sh", "-c", REPORAILS_SWEEP_SH], {
      env: {
        ...process.env,
        RG_SWEEP_NEEDLE: `RUNGATE_NEVER_SET_${crypto.randomUUID()}=1`,
        RG_SWEEP_SIG: "KILL",
        RG_SWEEP_ROOT: String(root),
      },
      stdout: "ignore",
      stderr: "ignore",
    });
    expect(r.exitCode).toBe(0);
  }

  async function waitForPid(file: string): Promise<number> {
    for (let i = 0; i < 100; i++) {
      try {
        const n = Number(readFileSync(file, "utf-8").trim());
        if (n > 1) return n;
      } catch {
        // not written yet
      }
      await Bun.sleep(50);
    }
    throw new Error(`${file} was never written`);
  }

  test("(a) a root running npx is swept with its setsid grandchild, with no tag to find", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rg-4501-tree-"));
    let root: ReturnType<typeof Bun.spawn> | undefined;
    let grandchild = 0;
    try {
      const pidFile = join(dir, "grandchild.pid");
      const detach =
        "if command -v setsid >/dev/null 2>&1; then setsid sleep 300 &\n" +
        "else perl -e 'use POSIX; setsid; exec @ARGV' sleep 300 &\nfi\n";
      writeFileSync(join(dir, "npx"), `#!/bin/sh\n${detach}echo $! > ${JSON.stringify(pidFile)}\nwait\n`);
      chmodSync(join(dir, "npx"), 0o755);
      root = Bun.spawn([join(dir, "npx")], { stdout: "ignore", stderr: "ignore" });
      grandchild = await waitForPid(pidFile);
      expect(alive(grandchild), "the grandchild was not running before the sweep").toBe(true);
      sweep(root.pid);
      for (let i = 0; i < 40 && alive(grandchild); i++) await Bun.sleep(50);
      expect(alive(grandchild), `grandchild ${grandchild} outlived the tree sweep`).toBe(false);
    } finally {
      if (grandchild > 1 && alive(grandchild)) process.kill(grandchild, "SIGKILL");
      root?.kill("SIGKILL");
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("(b) a root that is not running npx is not walked: it and its child stay alive", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rg-4501-reused-"));
    let root: ReturnType<typeof Bun.spawn> | undefined;
    let child = 0;
    try {
      const pidFile = join(dir, "child.pid");
      root = Bun.spawn(["sh", "-c", `sleep 300 & echo $! > ${pidFile}; wait`], {
        stdout: "ignore",
        stderr: "ignore",
      });
      child = await waitForPid(pidFile);
      sweep(root.pid);
      await Bun.sleep(300);
      expect(alive(child), `child ${child} of a pid that does not run npx was killed`).toBe(true);
      expect(alive(root.pid), "a pid that does not run npx was killed").toBe(true);
    } finally {
      if (child > 1 && alive(child)) process.kill(child, "SIGKILL");
      root?.kill("SIGKILL");
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});

describe("#4467: the RepoRails probe's timeout leaves no process of the probe behind", () => {
  test("killGroup ends the grandchild of a probe that hangs; without it the grandchild lives", () => {
    const dir = mkdtempSync(join(tmpdir(), "rg-4467-hung-probe-"));
    const pids: number[] = [];
    try {
      const alive = (pid: number): boolean => {
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      };
      for (const killGroup of [false, true]) {
        const pidFile = join(dir, `gc-${killGroup}.pid`);
        const sh = join(dir, `probe-${killGroup}.sh`);
        writeFileSync(sh, `#!/bin/sh\nsleep 300 &\necho $! > ${JSON.stringify(pidFile)}\nwait\n`);
        chmodSync(sh, 0o755);
        probeExternalTool(sh, [], { timeoutMs: 500, killGroup });
        const gc = Number(readFileSync(pidFile, "utf-8").trim());
        pids.push(gc);
        const deadline = Date.now() + 2_000;
        while (Date.now() < deadline && alive(gc)) Bun.sleepSync(50);
        expect(alive(gc), `killGroup=${killGroup}: grandchild ${gc}`).toBe(!killGroup);
      }
    } finally {
      for (const p of pids) {
        try {
          process.kill(p, "SIGKILL");
        } catch {
          // gone
        }
      }
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
