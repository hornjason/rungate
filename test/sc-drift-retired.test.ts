/**
 * #4306 (CRC-M21): a path a ticked criterion says does not exist, and that is
 * absent, reads RETIRED in an unticked criterion that names it, not DRIFTED.
 * The reading is a structural fact (a ticked retirement criterion plus an
 * absent file), never a reading of the naming criterion's sentences.
 */
import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from "fs";
import { join } from "path";
import { detectDrift, retiredLine, retiredPathsOf } from "../scripts/detect-sc-drift";

const ROOT = join(import.meta.dir, "..");
let dir = "";
let specs = "";

beforeEach(() => {
  dir = mkdtempSync(join(ROOT, ".tmp-sc-drift-retired-"));
  specs = join(dir, "specs");
  mkdirSync(specs, { recursive: true });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const spec = (name: string, lines: string[]) =>
  writeFileSync(join(specs, name), `---\ndoc-type: spec\n---\n\n# S\n\n${lines.join("\n")}\n`);

const GONE_TICKED = "- [x] SC-9501: The old pipeline is retired: `workflows/old.js` and `lib/old.ts` do not exist.";
const M21 = "- [ ] SC-9502: Each criterion that says `workflows/old.js contains [...]` is retired the way SC-1 was.";

const ids = (m: Map<string, { scId: string }[]>) => [...m.values()].flat().map(d => d.scId);

describe("a path a ticked criterion retires reads retired (#4306)", () => {
  test("CRC-M21's quoted form: the named file is absent and a ticked criterion says it is gone", () => {
    spec("a.md", [GONE_TICKED, M21]);
    const r = detectDrift(specs, dir);
    expect(ids(r.drifted)).toEqual([]);
    expect(ids(r.retired)).toEqual(["SC-9502"]);
    expect([...r.retired.values()][0]![0]).toMatchObject({ path: "workflows/old.js", by: "SC-9501" });
  });

  test("the retiring criterion may sit in another spec file", () => {
    spec("a.md", [GONE_TICKED]);
    spec("b.md", [M21]);
    const r = detectDrift(specs, dir);
    expect(ids(r.drifted)).toEqual([]);
    expect(ids(r.retired)).toEqual(["SC-9502"]);
  });

  test("a missing path no ticked criterion retires still reads DRIFT, line unchanged", () => {
    spec("a.md", [GONE_TICKED, "- [ ] SC-9503: lib/gone.ts exports x"]);
    const r = detectDrift(specs, dir);
    expect(ids(r.drifted)).toEqual(["SC-9503"]);
    expect(ids(r.retired)).toEqual([]);
  });

  test("an UNTICKED retiring criterion retires nothing", () => {
    spec("a.md", [GONE_TICKED.replace("[x]", "[ ]"), M21]);
    const r = detectDrift(specs, dir);
    expect(ids(r.drifted)).toEqual(["SC-9502"]);
    expect(ids(r.retired)).toEqual([]);
  });

  test("a retiring criterion whose file is present retires nothing: the file is there, the drift is the retiring criterion's own", () => {
    spec("a.md", [GONE_TICKED, M21]);
    mkdirSync(join(dir, "workflows"), { recursive: true });
    writeFileSync(join(dir, "workflows/old.js"), "x\n");
    const r = detectDrift(specs, dir);
    expect(ids(r.retired)).toEqual([]);
    expect(ids(r.drifted)).toContain("SC-9501"); // says it does not exist, and it does
  });

  test("a TICKED criterion over a retired file stays DRIFT: ticked over nothing is the case to see", () => {
    spec("a.md", [GONE_TICKED, M21.replace("[ ]", "[x]")]);
    const r = detectDrift(specs, dir);
    expect(ids(r.drifted)).toEqual(["SC-9502"]);
    expect(ids(r.retired)).toEqual([]);
  });

  test("only the retired path moves: a second, unretired missing path in the same criterion still drifts", () => {
    spec("a.md", [GONE_TICKED, "- [ ] SC-9504: `workflows/old.js contains [x]` and lib/other-gone.ts exists"]);
    const r = detectDrift(specs, dir);
    expect(ids(r.drifted)).toEqual(["SC-9504"]);
    expect([...r.drifted.values()][0]![0]!.path).toBe("lib/other-gone.ts");
    expect(ids(r.retired)).toEqual(["SC-9504"]);
  });

  test("the retirement is printed on its own line, naming the criterion that retired it", () => {
    spec("a.md", [GONE_TICKED, M21]);
    const r = detectDrift(specs, dir);
    const d = [...r.retired.values()][0]![0]!;
    expect(retiredLine("a.md", d)).toBe("  SC-9502 in a.md: names workflows/old.js, which SC-9501 says does not exist and is gone");
  });

  test("retiredPathsOf: ticked lines only, one entry per path", () => {
    const m = retiredPathsOf([GONE_TICKED, "- [ ] SC-9505: `lib/never.ts` does not exist."].join("\n"));
    expect([...m.keys()].sort()).toEqual(["lib/old.ts", "workflows/old.js"]);
    expect(m.get("lib/old.ts")).toBe("SC-9501");
  });
});
