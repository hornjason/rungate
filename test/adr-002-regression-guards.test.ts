/**
 * adr-002-regression-guards.test.ts
 *
 * Three guards that existed on this branch at commit `76265ebe` and were
 * deleted by the heal loop across `6eb1cc40` and `04e68032` — 34 tests down to
 * 23, with no `skip` and no `todo` recorded. Most of that rewrite was a fair
 * consolidation; these three had nothing replacing them. See #314.
 *
 * They are source-level on purpose, and that needs defending, because this
 * repo's standing advice is the opposite: assert on resolved values, never on
 * source text (SC-478 is the cautionary case).
 *
 * The distinction is that the other tests assert a behaviour EXISTS, and a
 * source-text version of such a test passes as soon as the string appears
 * anywhere — including in a comment describing it. These three assert that a
 * construct is ABSENT, or that one construct ENCLOSES another. Neither has a
 * runtime value to observe: a deleted duplicate type and a deleted `catch` are
 * invisible at runtime precisely because the code now behaves correctly, and
 * they become visible again only when someone puts them back.
 *
 * The prose failure mode is still real, so every match below runs against
 * `stripJsComments` output. The planted control for that is asserted directly:
 * each guard's own explanatory comment contains the token it searches for, and
 * the guard must not match it.
 */
import { describe, test, expect } from "bun:test";
import { readFileSync } from "fs";
import { join } from "path";
import { stripJsComments } from "../lib/strip-js-comments";
import { resolveConfig } from "../lib/config-loader";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";

const ROOT = join(import.meta.dir, "..");
const code = (rel: string) => stripJsComments(readFileSync(join(ROOT, rel), "utf-8"));

// ── Guard 1 — SC-A3's deletion stays deleted ──────────────────────────────

describe("no hand-written config interface survives in lib/config-loader.ts", () => {
  /**
   * `lib/config-loader.ts` used to declare `interface RungateConfig` by hand
   * while `TestSchema` omitted `command`, so one file carried two disagreeing
   * types for the same JSON — the interface said `test.command` was required,
   * the schema stripped it. ADR-002 Step 1 replaced it with a `z.infer`.
   *
   * Nothing at runtime can tell you the duplicate came back: a hand-written
   * interface that agrees with the schema today behaves identically and drifts
   * later, which is exactly how this one arrived.
   */
  const SRC = code("lib/config-loader.ts");

  test("declares no interface for the config shape", () => {
    const handWritten = SRC.match(/\binterface\s+(RungateConfig|ResolvedConfig|ProjectHarness)\b/g);
    expect(handWritten, `hand-written config interface reintroduced: ${handWritten?.join(", ")}`).toBeNull();
  });

  test("the resolved type is derived from the schema, not restated", () => {
    expect(SRC).toMatch(/type\s+ResolvedConfig\s*=\s*z\.infer</);
  });

  test("the guard does not match its own prose — planted control", () => {
    // The phrase `interface RungateConfig` appears in this test file's own
    // comments above. Stripping comments must remove it.
    const self = code("test/adr-002-regression-guards.test.ts");
    expect(self).not.toMatch(/\bthe duplicate came back\b/);
  });
});

// ── Guard 2 — SC-A5's deletion stays deleted ──────────────────────────────

describe("no bare catch remains around scanner.ts's config read", () => {
  /**
   * `lib/scanner.ts` wrapped `loadRungateConfig` in `try { … } catch { return
   * null }`, which caught two throws — the deliberate malformed/orphan throw
   * ADR-001 D2 exists to raise, and ordinary absence — and answered `null` to
   * both. A project whose config could not be read scanned identically to one
   * that had none.
   *
   * `test/gate-config-readers.test.ts` proves the two outcomes are now
   * distinguishable from the outside. This proves the catch itself is gone, so
   * a later well-meaning `catch` cannot quietly restore the old behaviour while
   * those behavioural tests still pass on the happy paths.
   */
  const SRC = code("lib/scanner.ts");

  test("loadHarnessConfig branches on resolution status", () => {
    const fn = SRC.slice(SRC.indexOf("function loadHarnessConfig"));
    const body = fn.slice(0, fn.indexOf("\n}") + 2);
    expect(body, "loadHarnessConfig no longer present under that name").toContain("resolveConfig");
    expect(body).toContain("resolution.status");
  });

  test("loadHarnessConfig contains no catch at all", () => {
    const fn = SRC.slice(SRC.indexOf("function loadHarnessConfig"));
    const body = fn.slice(0, fn.indexOf("\n}") + 2);
    expect(body, `a catch was reintroduced around the config read:\n${body}`).not.toMatch(/\bcatch\b/);
  });
});

// ── Guard 3 — safety-critical, and the reason #314 is filed ───────────────

describe("the container rebuild command never reaches an agent unguarded", () => {
  /**
   * `workflows/ship.js` (retired, #4219) interpolated `container.rebuildCommand` into an agent
   * prompt verbatim, as that agent's sole instruction:
   *
   *   You have ONE task: rebuild the test container. Run this EXACT command
   *   cd ${PROJECT_ROOT} && ${rebuildCmd} 2>&1 | tail -20
   *
   * DailyBriefDashboard's CLAUDE.md forbids agents running `make rebuild`
   * absolutely — worktree rebuilds use stale config and silently destroy
   * in-flight changes, and its Makefile exits 1 from a worktree path.
   *
   * `lib/rungate-schema.ts` carries that warning as a comment. A comment is not
   * a guard, which is the entire subject of
   * `.claude/rules/checks-must-be-able-to-fail.md`. Two things are asserted:
   * the spawn is gated on the key being present, and a consumer that omits the
   * key resolves to `undefined` rather than to any default.
   */
  // The two tests that read `workflows/ship.js` for the `if (rebuildCmd)` gate
  // and for the absence of a `${rebuildCmd}` interpolation went with that file
  // (#4219, ADR-051): the pipeline that held the rebuild step is retired.
  // `workflows/prove.js` hands a container command to an agent the same way, so
  // the guard reads it (#4298).

  test("prove.js starts its container from proveUpCommand only, never rebuildCommand", () => {
    // The config-resolution schema declares the key (main's #4325 keeps the
    // property so the resolver does not drop it); any other mention is a use.
    const src = code("workflows/prove.js").replace(/^\s*rebuildCommand:\s*\{\s*type:\s*'string'\s*\},?\s*$/m, "").replace("proveUpCmd === containerConfig.rebuildCommand", "");
    expect(
      src,
      "prove.js uses rebuildCommand: a consumer without proveUpCommand would get its rebuild command run by an agent",
    ).not.toMatch(/rebuildCommand/);
  });

  test("prove.js spawns the container agent only behind a gate on the declared proveUpCommand", () => {
    const src = code("workflows/prove.js");
    const decl = src.match(/const\s+(\w+)\s*=\s*containerConfig\.proveUpCommand\s*;?\s*\n/);
    expect(decl, "proveUpCommand is no longer read into a const").not.toBeNull();
    const name = decl![1];

    // The agent whose prompt interpolates the command.
    const interp = "${" + name + "}";
    const at = src.indexOf(interp);
    expect(at, `the prompt no longer interpolates ${interp}`).toBeGreaterThan(-1);
    expect(src.indexOf(interp, at + 1), "the command is interpolated more than once").toBe(-1);

    // The nearest `if (` before the interpolation must test that const.
    const before = src.slice(0, at);
    const gate = before.slice(before.lastIndexOf("if ("));
    // The condition is a plain conjunction led by the command: no `||`, negation or comparison
    // can make the gate pass when the command is absent.
    const cond = gate.match(/^if \(([^{]*)\)\s*\{/);
    expect(cond, "the gate is not a plain `if (...) {` block").not.toBeNull();
    const terms = cond![1].split("&&").map((t) => t.trim());
    expect(terms[0], "the gate's first term is not the command itself").toBe(name);
    for (const t of terms) {
      expect(t, `gate term ${t} is not a plain identifier`).toMatch(/^\w+$/);
    }

    // The spawn is the first statement in that block: no closing brace or statement end
    // between the gate's `{` and the `agent(` call, so the call is inside the gate.
    const body = gate.slice(gate.indexOf("{") + 1);
    const spawn = body.indexOf("agent(");
    expect(spawn, "no agent( call between the gate and the interpolation").toBeGreaterThan(-1);
    expect(body.slice(0, spawn), "something closes or precedes the spawn inside the gate").toMatch(
      /^\s*(proveStartIssued\s*=\s*true\s*)?(const\s+upResult\s*=\s*)?(await\s+)?$/,
    );
  });

  test("a container block without rebuildCommand resolves to undefined, not a default", () => {
    const TMP = mkdtempSync(join(tmpdir(), "rungate-adr002-guard3-"));
    mkdirSync(join(TMP, ".claude"), { recursive: true });
    writeFileSync(
      join(TMP, ".claude", "rungate.json"),
      JSON.stringify({
        project: "ddb-shaped",
        repo: "x/y",
        issueRepo: "x/y",
        dev: { testCmd: "bun test", apiBase: "http://localhost:7778" },
        pages: { dashboard: "/" },
        // The block DDB is specified to adopt: port and healthPath, no rebuild.
        container: { port: 7776, healthPath: "/api/admin/health" },
      }),
    );

    const r = resolveConfig(TMP);
    expect(r.status).toBe("resolved");
    if (r.status !== "resolved") throw new Error("unreachable");

    expect(r.config.container?.port).toBe(7776);
    expect(
      r.config.container?.rebuildCommand,
      "a default rebuild command was invented for a consumer that authored none",
    ).toBeUndefined();

    rmSync(TMP, { recursive: true, force: true });
  });

  test("a declared proveUpCommand survives resolveConfig; a rebuildCommand-only block yields none", () => {
    const resolveWith = (container: Record<string, unknown>) => {
      const dir = mkdtempSync(join(tmpdir(), "rungate-adr002-guard4-"));
      mkdirSync(join(dir, ".claude"), { recursive: true });
      writeFileSync(
        join(dir, ".claude", "rungate.json"),
        JSON.stringify({
          project: "p",
          repo: "x/y",
          issueRepo: "x/y",
          dev: { testCmd: "bun test", apiBase: "http://localhost:7778" },
          pages: { dashboard: "/" },
          container,
        }),
      );
      const r = resolveConfig(dir);
      rmSync(dir, { recursive: true, force: true });
      if (r.status !== "resolved") throw new Error("unreachable");
      return r.config.container;
    };
    expect(resolveWith({ port: 7776, proveUpCommand: "make prove-up" })?.proveUpCommand).toBe(
      "make prove-up",
    );
    expect(resolveWith({ port: 7776, rebuildCommand: "make rebuild" })?.proveUpCommand).toBeUndefined();
  });

  describe("#4298: the container counts as started only from a separate health read", () => {
    const src = readFileSync(join(ROOT, "workflows/prove.js"), "utf-8");
    const slice = (from: string, to: string) => {
      const a = src.indexOf(from);
      const b = src.indexOf(to, a);
      if (a < 0 || b < 0) throw new Error(`prove.js lost its anchor ${from}`);
      return src.slice(a, b);
    };
    const containerReadsHealthy = new Function(
      `${slice("function containerReadsHealthy", "const QUINN_SCHEMA")}\nreturn containerReadsHealthy;`,
    )() as (r: unknown) => boolean;

    test("a start that is issued but never reads healthy is not started", () => {
      expect(containerReadsHealthy({ httpCode: "000" })).toBe(false);
      expect(containerReadsHealthy({ httpCode: "502" })).toBe(false);
      expect(containerReadsHealthy(undefined)).toBe(false);
      expect(containerReadsHealthy({ httpCode: "200" })).toBe(true);
    });

    test("the start agent reports no httpCode; a second agent reads health, and a failed start skips that read", () => {
      const up = slice("const CONTAINER_UP_SCHEMA", "// The container's own state");
      expect(up).not.toContain("httpCode");
      expect(src).toMatch(/const healthResult = upResult \? await agent\(/);
      expect(src).toContain("label: 'prove-container-health'");
    });

    test("no started container records a SKIP row inside the needsQuinn block, so the verdict reads UI criteria as unmeasured", () => {
      const block = slice("if (needsQuinn) {\n  log('UI ACs detected", "// Upload Quinn screenshots");
      expect(block).toMatch(/if \(!proveContainerStarted\) \{\n\s+allCriteriaResults = \[\.\.\.allCriteriaResults, \{ scId: 'UI-UNMEASURED', verdict: 'SKIP'/);
    });

    test("a responder already answering before the start is not counted as started, and the start is gated on a free address", () => {
      expect(src).toContain("label: 'prove-container-preflight'");
      expect(src).toMatch(/if \(proveUpCmd && proveAddressFree && proveHost && provePort\) \{\n\s+proveStartIssued = true\n\s+const upResult = await agent/);
      expect(src).toMatch(/proveAddressFree = \/\^\\d\{3\}\$\/\.test\(preCode\) && !containerReadsHealthy\(preHealth\)/);
      expect(src).toContain("const preCode = String(preHealth?.httpCode ?? '').trim()");
      expect(src).not.toMatch(/typeof preHealth\?\.httpCode === 'number'/);
      expect(src).not.toMatch(/proveAddressFree = preHealth !== null/);
    });

    test("proveAddressFree starts false, so a proveUpCommand equal to the rebuild command is never started", () => {
      expect(src).toContain("let proveAddressFree = false");
      expect(src).not.toMatch(/let proveAddressFree = true/);
    });

    test("the free-address read: httpCode is a string, no code is not free, '000' is free, a healthy '200' is not", () => {
      const m = src.match(/const preCode = [^\n]*\n\s+(proveAddressFree = [^\n]*)\n/);
      expect(m).not.toBeNull();
      const free = (httpCode: unknown) => {
                const preHealth = httpCode === undefined ? null : { httpCode };
        const preCode = String((preHealth as any)?.httpCode ?? "").trim();
        let proveAddressFree = false;
        eval(m![1]);
        return proveAddressFree;
      };
      expect(free(undefined)).toBe(false);
      expect(free("000")).toBe(true);
      expect(free("200")).toBe(false);
    });

    test("prove-down runs only when this run issued a start, not for a responder the preflight refused", () => {
      expect(src).toMatch(/if \(containerConfig && proveStartIssued\) \{\n\s+const proveDownCmd/);
    });

    test("proveContainerStarted is assigned from the health read only, and gates Quinn", () => {
      const assigns = src.match(/proveContainerStarted = [^\n]+/g) ?? [];
      expect(assigns.filter((a) => !a.startsWith("proveContainerStarted = false") && !a.includes("containerReadsHealthy(healthResult)"))).toEqual([]);
      expect(src).toMatch(/quinnResults = !proveContainerStarted \? null : await agent\(/);
    });
  });
});
