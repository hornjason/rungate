/**
 * SC-1942 (RULE-LIFECYCLE-AND-CONTEXT-BUDGET-SPEC.md), #4763: eval-gated
 * retention stays disabled until the eval's delta measurement has a mutation
 * test proving it goes red.
 *
 * Main has no flag to read, so "disabled" is proved two ways, because each can
 * break alone:
 *
 *   1. no module that decides or acts on retention reaches an eval module at
 *      runtime, by static or dynamic import, read by PARSING imports and
 *      never by a text search (`test/helpers/import-specifiers.ts`);
 *   2. an eval reading planted on disk, failing every candidate by hash, by
 *      source and by SC id, moves nothing the real `extractConstraints` keeps or promotes.
 *      This catches a module that reads the cache by path without importing it.
 *
 * Both are preceded by controls, since a walk that stops short and an
 * extraction that promotes nothing are what a broken reading looks like.
 *
 * When an eval module gains the mutation test the criterion asks for, the
 * change that wires it into retention edits this file together with the
 * criterion.
 */
import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join, resolve } from "path";

import { extractConstraints } from "../scripts/extract-constraints";
import { behavioralCachePath, type BehavioralCache } from "../lib/behavioral-cache";
import { parseImports } from "./helpers/import-specifiers";
import { readImports } from "../lib/package-build";

setDefaultTimeout(30_000);

const REPO = resolve(import.meta.dir, "..");

/** The four modules the spec's section names as the eval. */
const EVAL_MODULES = [
  "lib/canary",
  "lib/instruction-effectiveness",
  "lib/hill-climb",
  "lib/behavioral-cache",
] as const;

/** The modules that decide or act on what a rule keeps or promotes. */
const RETENTION_MODULES = [
  "lib/rule-retirement",
  "lib/rule-promotion",
  "scripts/extract-constraints",
  "scripts/promote-review-repeats",
] as const;

function fileOf(modulePath: string): string | null {
  for (const ext of [".ts", ".tsx", ".js", ".mjs", ".cjs", "/index.ts", "/index.js"]) {
    const p = join(REPO, modulePath + ext);
    if (existsSync(p)) return modulePath + ext;
  }
  return null;
}

/**
 * Every repo module reachable from `entry` by a runtime import (static,
 * dynamic or require), each with the first importer that reached it. Type-only
 * imports are erased at runtime and do not count. A module that cannot be
 * found or parsed THROWS: an unreadable edge is UNMEASURED, never "no import".
 */
function runtimeClosure(entry: string): Map<string, string> {
  const reached = new Map<string, string>([[entry, "(entry)"]]);
  const queue = [entry];
  while (queue.length) {
    const mod = queue.shift()!;
    const file = fileOf(mod);
    if (!file) throw new Error(`UNMEASURED: no source file for ${mod}`);
    const source = readFileSync(join(REPO, file), "utf-8");
    // An import( or require( whose specifier is not a plain literal cannot be walked: UNMEASURED, never "no import".
    const unread = readImports(source).unread;
    if (unread > 0) throw new Error(`UNMEASURED: ${file} has ${unread} import or require call(s) with a non-literal specifier`);
    const imports = parseImports(source, file);
    for (const imp of imports) {
      if (imp.typeOnly || imp.resolved === null || reached.has(imp.resolved)) continue;
      if (!fileOf(imp.resolved)) {
        if (/\.(json|txt|md)$/.test(imp.specifier)) continue; // a data file, not a module
        throw new Error(`UNMEASURED: ${file} imports ${imp.specifier}, which resolves to no source file`);
      }
      reached.set(imp.resolved, mod);
      queue.push(imp.resolved);
    }
  }
  return reached;
}

function chain(closure: Map<string, string>, target: string): string {
  const path = [target];
  let at = closure.get(target);
  while (at && at !== "(entry)") {
    path.unshift(at);
    at = closure.get(at);
  }
  return path.join(" -> ");
}

describe("SC-1942: eval-gated retention is disabled, by import", () => {
  test("control: the walk sees what it must, so a walk that stops short fails here", () => {
    const fromExtract = runtimeClosure("scripts/extract-constraints");
    for (const must of ["lib/rule-retirement", "lib/rule-promotion", "lib/line-citation"]) {
      expect(fromExtract.has(must), `the walk from scripts/extract-constraints never reached ${must}`).toBe(true);
    }
    // And it can see an eval module when one is imported: conformity reads the cache.
    const fromConformity = runtimeClosure("lib/conformity");
    expect(fromConformity.has("lib/behavioral-cache"), "the walk from lib/conformity cannot see lib/behavioral-cache").toBe(true);
  });

  test("no retention module reaches an eval module at runtime", () => {
    const reached: string[] = [];
    for (const entry of RETENTION_MODULES) {
      const closure = runtimeClosure(entry);
      for (const ev of EVAL_MODULES) {
        if (closure.has(ev)) reached.push(chain(closure, ev));
      }
    }
    expect(reached, "a retention module reaches an eval module").toEqual([]);
  });
});

describe("SC-1942: eval-gated retention is disabled, by reading", () => {
  const scratch: string[] = [];
  afterAll(() => {
    for (const d of scratch) rmSync(d, { recursive: true, force: true });
  });

  function git(cwd: string, args: string[], env: Record<string, string> = {}): void {
    const r = spawnSync(
      "git",
      ["-c", "user.email=fixture@example.invalid", "-c", "user.name=Fixture", "-c", "commit.gpgsign=false", "-C", cwd, ...args],
      { encoding: "utf-8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", ...env } },
    );
    if (r.status !== 0) throw new Error(`fixture git ${args.join(" ")} exited ${r.status}: ${r.stderr}`);
  }

  function fixture(): string {
    const dir = mkdtempSync(join(tmpdir(), "rungate-retention-eval-"));
    scratch.push(dir);
    git(dir, ["init", "-q", "-b", "main"]);
    mkdirSync(join(dir, "specs"), { recursive: true });
    writeFileSync(join(dir, "AGENTS.md"), "# fixture\n\n## Hard Constraints\n\n- nothing yet\n");
    writeFileSync(join(dir, "specs", "fixture.md"), "# fixture spec\n\n- The container must always be rebuilt before promotion\n");
    const subjects = [
      "fix(#921): take the containment reading off $HOME (#936)",
      "fix(#960): the drift reading stops consulting a config the reviewer can write (#965)",
      "fix(#926, #962): give the bookkeeping list a reachability witness, and drop a dead import (#964)",
    ];
    subjects.forEach((subject, i) => {
      writeFileSync(join(dir, `f${i}.txt`), `${i}\n`);
      git(dir, ["add", "-A"]);
      const stamp = new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString();
      git(dir, ["commit", "-q", "-m", subject], { GIT_COMMITTER_DATE: stamp, GIT_AUTHOR_DATE: stamp });
    });
    return dir;
  }

  test("a fresh failing behavioural cache moves no promotion or retirement reading", async () => {
    const dir = fixture();
    const before = await extractConstraints(dir, { apply: false });

    // Control: there is something to move. An empty promotion is also what an
    // extraction that read nothing produces.
    expect(before.candidates.length, "no doc candidate was extracted").toBeGreaterThan(0);
    expect(before.evidence.candidates.length, "no fix commit was mined").toBeGreaterThan(0);
    expect(before.promotion.promoted.length, "nothing was promoted, so nothing can be moved").toBeGreaterThan(0);

    // Plant a fresh reading failing every candidate, by hash and by source.
    const failing = { passed: false, evidence: "planted eval reading", timestamp: new Date().toISOString() };
    const cache: BehavioralCache = {};
    for (const c of [...before.candidates, ...before.evidence.candidates]) {
      cache[c.hash] = failing;
      cache[c.source] = failing;
    }
    // The cache is documented as keyed by SC id: fail every id a reader could ask for.
    for (let n = 1; n <= 4000; n++) cache[`SC-${n}`] = failing;
    mkdirSync(join(dir, ".rungate"), { recursive: true });
    writeFileSync(behavioralCachePath(dir), JSON.stringify(cache));

    const after = await extractConstraints(dir, { apply: false });
    expect(JSON.stringify(after.promotion), "an eval reading moved what is promoted").toBe(JSON.stringify(before.promotion));
    expect(JSON.stringify(after.retirement), "an eval reading moved what is retired").toBe(JSON.stringify(before.retirement));
  });
});
