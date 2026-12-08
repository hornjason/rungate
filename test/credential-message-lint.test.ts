/**
 * #4053: no test puts the output of a credential command into a message.
 *
 * BS-28 (`test/board-status-sweep.test.ts`) asked `gh auth token` for a login
 * in an empty config dir and, on failure, printed `${token.stdout}` in the
 * assertion message. A failing run is exactly the run that found a token, so
 * the message wrote the live token into the log (2026-12-07, rg-w404, a
 * `gho_` token in a worker transcript). rungate is public: the same failure
 * in CI prints it in a public log.
 *
 * What counts as a leak, in a file that spawns a credential command
 * (`gh auth token`, `gh auth status --show-token`) into a variable `X`:
 *   - `${X.stdout}` / `${X.stderr}` / `${X.output}` / `${X}` inside a template;
 *   - `expect(X.stdout…).toBe(…)` (and `toEqual`, `toContain`, `toMatch`,
 *     `toStrictEqual`): the failure of those prints the received value. Take
 *     `.length` first, as BS-28 now does.
 * A name is a variable the credential call is assigned to; a command that
 * prints nothing secret is not in the list.
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "fs";
import { join, relative } from "path";

const ROOT = join(import.meta.dir, "..");

/** The statement text of an assignment that runs a credential command. */
const CREDENTIAL_COMMAND = /auth["'`,\s]+token\b|--show-token/;
const OUTPUT_FIELD = "(?:stdout|stderr|output)";

/** Variables assigned from a statement that runs a credential command. */
export function credentialVariables(text: string): string[] {
  const lines = text.split("\n");
  const names = new Set<string>();
  for (let i = 0; i < lines.length; i++) {
    const m = /^\s*(?:const|let|var)\s+(\w+)\s*=/.exec(lines[i]);
    if (!m) continue;
    // The statement runs to the first line that ends in `;` (or 6 lines).
    let statement = lines[i];
    for (let j = i; j < Math.min(lines.length, i + 6) && !lines[j].trimEnd().endsWith(";"); j++) {
      statement += `\n${lines[j + 1] ?? ""}`;
    }
    if (CREDENTIAL_COMMAND.test(statement)) names.add(m[1]);
  }
  return [...names];
}

/** One line per place a credential command's output can reach a failure message. */
export function credentialLeaks(text: string): string[] {
  const out: string[] = [];
  const lines = text.split("\n");
  for (const name of credentialVariables(text)) {
    // `${X}`, `${X.stdout}`: the whole output. `${X.status}` and
    // `${X.stdout.trim().length}` name no value and do not match.
    const interpolated = new RegExp(`\\$\\{\\s*${name}(?:\\.${OUTPUT_FIELD})?\\s*\\}`);
    const asserted = new RegExp(
      `expect\\(\\s*(?:\`\\$\\{\\s*)?${name}\\.${OUTPUT_FIELD}\\b([^,]*?)(?:,[^)]*)?\\)+\\s*\\.(?:not\\.)?(?:toBe|toEqual|toStrictEqual|toContain|toMatch)\\(`,
    );
    lines.forEach((line, i) => {
      if (interpolated.test(line)) {
        out.push(`line ${i + 1}: \`${name}\` holds a credential command's output and is interpolated: ${line.trim()}`);
      }
      const a = asserted.exec(line);
      if (a && !/length/.test(a[1])) {
        out.push(`line ${i + 1}: expect(${name}.…) on a credential command's output; a failure prints the value: ${line.trim()}`);
      }
    });
  }
  return out;
}

function testFiles(dir: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules" || entry === "fixtures") continue;
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) found.push(...testFiles(path));
    else if (entry.endsWith(".ts")) found.push(path);
  }
  return found;
}

describe("a credential command's output stays out of every test message (#4053)", () => {
  test("no test file under test/ interpolates or asserts on a credential command's stdout", () => {
    const leaks: string[] = [];
    for (const file of testFiles(join(ROOT, "test"))) {
      // This file's own samples are the failing examples; they are checked below.
      if (file === import.meta.path) continue;
      for (const leak of credentialLeaks(readFileSync(file, "utf-8"))) leaks.push(`${relative(ROOT, file)}: ${leak}`);
    }
    expect(leaks).toEqual([]);
  });

  test("it fails on a scratch file that interpolates token.stdout into an expect message", () => {
    const scratch = [
      'const token = spawnSync("gh", ["auth", "token", "--hostname", "github.com"], { encoding: "utf-8", env });',
      "expect(token.status, `found a login:\\n${token.stdout}${token.stderr}`).not.toBe(0);",
    ].join("\n");
    expect(credentialLeaks(scratch).length).toBeGreaterThan(0);
  });

  test("it fails on an expect that makes the matcher print the token", () => {
    const scratch = [
      'const token = spawnSync("gh", ["auth", "token"], { encoding: "utf-8" });',
      'expect(token.stdout.trim(), "printed a token").toBe("");',
    ].join("\n");
    expect(credentialLeaks(scratch).length).toBeGreaterThan(0);
  });

  test("it fails on `gh auth status --show-token` and on a multi-line call", () => {
    const scratch = [
      "const shown = spawnSync(",
      '  "gh",',
      '  ["auth", "status", "--show-token"],',
      '  { encoding: "utf-8" },',
      ");",
      "throw new Error(`status: ${shown.stdout}`);",
    ].join("\n");
    expect(credentialLeaks(scratch).length).toBeGreaterThan(0);
  });

  test("it passes on a message that holds only a length and the status", () => {
    const scratch = [
      'const token = spawnSync("gh", ["auth", "token"], { encoding: "utf-8" });',
      "expect(token.status, `gh auth token exited ${token.status}; stdout held ${token.stdout.trim().length} characters`).not.toBe(0);",
      'expect(token.stdout.trim().length, "printed a token").toBe(0);',
    ].join("\n");
    expect(credentialLeaks(scratch)).toEqual([]);
  });

  test("it passes on a command that is not a credential command", () => {
    const scratch = [
      'const r = spawnSync("gh", ["issue", "view", "1"], { encoding: "utf-8" });',
      "expect(r.status, `failed:\\n${r.stdout}${r.stderr}`).toBe(0);",
    ].join("\n");
    expect(credentialLeaks(scratch)).toEqual([]);
  });
});
