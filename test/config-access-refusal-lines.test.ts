/**
 * #4173 — CONFIG-1 names each line it counted, and the route for code that
 * only names the config path.
 *
 * The refusal gave "1 direct config access site(s)" and nothing else, so
 * finding the counted line took three commits (#3920, PR #3930). The scan
 * already knew each site's offset and kind and dropped them. Every case here
 * is two-sided, like test/config-access-mentions.test.ts: the `use` line must
 * be named AND the `mention` line must not be, read by one scan in one pass.
 */
import { describe, test, expect } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  scanConfigAccess,
  scanPromptConfigAccess,
  configAccessViolations,
} from "../lib/conformity";

/** The path's halves, never adjacent in this file's own source. */
const PATH = ".clau" + "de/run" + "gate/config.json";

function plant(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "rg-4173-"));
  for (const [rel, body] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(join(abs, ".."), { recursive: true });
    writeFileSync(abs, body);
  }
  return root;
}

// Line 1 is a comment; line 3 is the path-shaped constant (a `use`); line 5 is
// the event string (a literal holding a space, a `mention`) — the two
// spellings PR #3930's commit 583d5e6b added.
const TWO_SPELLINGS = [
  `// header`,
  ``,
  `const COMMITTED = "${PATH}";`,
  ``,
  `const EVENT = "changed a key of the committed ${PATH}";`,
  ``,
].join("\n");

describe("CONFIG-1 refusal names the counted lines (#4173)", () => {
  test("names the use line with its text, never the mention line, and names the route", () => {
    const root = plant({ "scripts/x.ts": TWO_SPELLINGS });
    const scan = scanConfigAccess(root);
    expect(scan.counts["scripts/x.ts"]).toBe(1);
    const [msg] = configAccessViolations(scan, {}, "CONFIG-1");
    expect(msg).toContain(`scripts/x.ts:3  const COMMITTED = "${PATH}";`);
    expect(msg).not.toContain("scripts/x.ts:5");
    expect(msg).not.toContain("changed a key");
    expect(msg).toContain("RUNGATE_CONFIG_RELATIVE_PATH");
    expect(msg).toContain("RUNGATE_CONFIG_IGNORE_PATHS");
  });

  test("a file with two use sites lists both lines, in order", () => {
    const root = plant({
      "lib/y.ts": [
        `import { readFileSync } from "fs";`,
        `const a = readFileSync("${PATH}", "utf-8");`,
        `const x = 1;`,
        `const b = readFileSync("${PATH}", "utf-8");`,
        ``,
      ].join("\n"),
    });
    const scan = scanConfigAccess(root);
    expect(scan.counts["lib/y.ts"]).toBe(2);
    const [msg] = configAccessViolations(scan, {}, "CONFIG-1");
    const at2 = msg.indexOf("lib/y.ts:2  ");
    const at4 = msg.indexOf("lib/y.ts:4  ");
    expect(at2).toBeGreaterThan(-1);
    expect(at4).toBeGreaterThan(at2);
    expect(msg).not.toContain("lib/y.ts:1 ");
  });

  test("a line's text is trimmed and cut to about 100 characters", () => {
    const long = `const c = "${PATH}"; // ${"x".repeat(200)}`;
    const root = plant({ "lib/z.ts": `\n    ${long}\n` });
    const scan = scanConfigAccess(root);
    const row = scan.lines!["lib/z.ts"]![0]!;
    expect(row.line).toBe(2);
    expect(row.text.startsWith(`const c = "${PATH}";`)).toBe(true);
    expect(row.text.length).toBeLessThanOrEqual(101);
  });

  test("a file under its banked number gets no line list, and its message is unchanged", () => {
    const root = plant({ "scripts/x.ts": TWO_SPELLINGS });
    const scan = scanConfigAccess(root);
    const [msg] = configAccessViolations(scan, { "scripts/x.ts": 2 }, "CONFIG-1");
    expect(msg).toBe(
      "CONFIG-1: scripts/x.ts is banked at 2 but only 1 remain — lower the " +
        "number in .claude/config-access-ratchet.json in the same commit that earned it.",
    );
    expect(configAccessViolations(scan, { "scripts/x.ts": 1 }, "CONFIG-1")).toEqual([]);
  });

  test("a scan built without lines refuses as before, with no list but the route", () => {
    const [msg] = configAccessViolations(
      { counts: { "a.ts": 1 }, filesScanned: 1, bytesScanned: 1, fallbackFiles: [] },
      {},
      "CONFIG-1",
    );
    expect(msg).toContain("a.ts has 1 direct config access site(s), 0 allowed.");
    expect(msg).not.toContain("Counted:");
    expect(msg).toContain("RUNGATE_CONFIG_RELATIVE_PATH");
  });

  test("a workflow module over its allowance names its line too", () => {
    const root = plant({
      "workflows/w.js": [
        `// header`,
        `const prompt = \`Read \${ROOT}/${PATH} first\`;`,
        ``,
      ].join("\n"),
    });
    const scan = scanPromptConfigAccess(root);
    expect(scan.counts["workflows/w.js"]).toBe(1);
    const [msg] = configAccessViolations(scan, {}, "CONFIG-2");
    expect(msg).toContain("workflows/w.js:2  const prompt = `Read ${ROOT}/");
    expect(msg).toContain("scripts/resolve-config.ts");
    expect(msg).not.toContain("RUNGATE_CONFIG_RELATIVE_PATH");
  });
});
