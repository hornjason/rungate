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
 * A credential command is `gh auth token` or `gh auth status` with
 * `--show-token` / `-t`. The variable its statement is assigned to (`X`, or
 * the names in a destructuring) holds the output, and so does any variable
 * copied from it (`const t = X.stdout.trim()`). From that statement to the
 * next assignment of the same name, these are leaks:
 *   - an interpolation `${…}` naming it, unless the expression only takes
 *     `.length` or reads `X.status` / `X.error` / `X.signal` / `X.pid`;
 *   - `expect(<it>…)` as the value under test, unless it takes `.length` or
 *     asks `.includes(…)`: a failing matcher prints the received value, so
 *     `expect(X.stdout.trim()).toBe("")` leaks too.
 * Calls may wrap across lines. `gh auth status` without a show-token flag
 * masks the token and is not a credential command here.
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "fs";
import { join, relative } from "path";

const ROOT = join(import.meta.dir, "..");

const CREDENTIAL_COMMAND = {
  // `-t` alone is bun's test-name filter; it counts only beside `auth`.
  test: (statement: string) =>
    /auth["'`,\s]+token\b/.test(statement) || (/\bauth\b/.test(statement) && /["'`](?:--show-token|-t)["'`]/.test(statement)),
};
const OUTPUT_FIELD = "(?:stdout|stderr|output)";

interface Tracked {
  name: string;
  /** `object`: the spawn result, whose stdout/stderr/output are the secret. `value`: the secret itself. */
  kind: "object" | "value";
  from: number;
  to: number;
}

const ASSIGNMENT = /(?:const|let|var)\s+(\{[^}]*\}|\w+)\s*(?::[^=]+)?=\s*([^;]*);/g;

function names(pattern: string): { name: string; kind: "object" | "value" }[] {
  if (!pattern.startsWith("{")) return [{ name: pattern, kind: "object" }];
  return pattern
    .slice(1, -1)
    .split(",")
    .map(part => part.trim().split(":").pop()!.split("=")[0].trim())
    .filter(Boolean)
    .map(name => ({ name, kind: "value" as const }));
}

/** Where each credential-holding variable is live: its statement to its next assignment. */
export function credentialVariables(text: string): Tracked[] {
  const assignments = [...text.matchAll(ASSIGNMENT)].map(m => ({
    index: m.index!,
    end: m.index! + m[0].length,
    targets: names(m[1]),
    rhs: m[2],
  }));
  const tracked: Tracked[] = [];
  const liveAt = (name: string, index: number) =>
    tracked.find(t => t.name === name && t.from <= index && index < t.to);
  // Two passes: the second finds a copy of a copy.
  for (let pass = 0; pass < 2; pass++) {
    for (const a of assignments) {
      const holds =
        CREDENTIAL_COMMAND.test(a.rhs) ||
        tracked.some(t => t.from <= a.index && a.index < t.to && copiesSecret(t, a.rhs));
      if (!holds) continue;
      for (const target of a.targets) {
        if (liveAt(target.name, a.end)) continue;
        const next = assignments.find(b => b.index > a.index && b.targets.some(x => x.name === target.name));
        // A copy of the spawn result's field is the secret itself; a copy of a status is not.
        const kind = CREDENTIAL_COMMAND.test(a.rhs) ? target.kind : "value";
        tracked.push({ name: target.name, kind, from: a.end, to: next ? next.index : text.length });
      }
    }
  }
  return tracked;
}

/** Does this right-hand side take the secret itself (not a length or a status) from `t`? */
function copiesSecret(t: Tracked, rhs: string): boolean {
  const copy = t.kind === "object" ? `\\b${t.name}\\.${OUTPUT_FIELD}\\b` : `\\b${t.name}\\b`;
  return new RegExp(copy).test(stripHarmless(rhs, t));
}

/** The expression with every reading that names no secret value removed. */
function stripHarmless(expression: string, t: Tracked): string {
  const ref = t.kind === "object" ? `${t.name}\\.${OUTPUT_FIELD}` : t.name;
  return expression
    .replace(new RegExp(`\\b${t.name}\\.(?:status|error|signal|pid)\\b`, "g"), "")
    // The first 4 characters are the prefix (`gho_`) the issue allows a message to name.
    .replace(new RegExp(`\\b${ref}(?:\\.\\w+\\(\\))*\\.slice\\(\\s*0\\s*,\\s*[1-4]\\s*\\)`, "g"), "")
    .replace(new RegExp(`\\b${ref}(?:\\.\\w+\\([^()]*\\))*\\.length\\b`, "g"), "")
    .replace(new RegExp(`\\b${ref}(?:\\.\\w+\\([^()]*\\))*\\.(?:includes|startsWith|endsWith)\\([^()]*\\)`, "g"), "");
}

/** One line per place a credential command's output can reach a failure message. */
export function credentialLeaks(text: string): string[] {
  const out: string[] = [];
  const lineOf = (index: number) => text.slice(0, index).split("\n").length;
  const seen = new Set<string>();
  const report = (index: number, what: string, t: Tracked) => {
    const line = lineOf(index);
    const key = `${line}:${t.name}:${what}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(`line ${line}: \`${t.name}\` holds a credential command's output; ${what}: ${text.split("\n")[line - 1].trim()}`);
  };
  for (const t of credentialVariables(text)) {
    const name = new RegExp(`\\b${t.name}\\b`);
    for (const m of text.matchAll(/\$\{([^{}]*)\}/g)) {
      if (m.index! < t.from || m.index! >= t.to) continue;
      if (name.test(stripHarmless(m[1], t))) report(m.index!, "it is interpolated", t);
    }
    for (const m of text.matchAll(/expect\(/g)) {
      if (m.index! < t.from || m.index! >= t.to) continue;
      const rest = text.slice(m.index! + m[0].length, m.index! + m[0].length + 300);
      // The value under test: up to the first top-level comma or the close of expect().
      let depth = 0;
      let end = rest.length;
      for (let i = 0; i < rest.length; i++) {
        const c = rest[i];
        if (c === "(" || c === "[" || c === "{") depth++;
        else if (c === ")" || c === "]" || c === "}") {
          if (depth === 0) {
            end = i;
            break;
          }
          depth--;
        } else if (c === "," && depth === 0) {
          end = i;
          break;
        }
      }
      // A template literal's own `${…}` is reported above, once.
      const value = rest.slice(0, end).replace(/\$\{[^{}]*\}/g, "");
      if (name.test(stripHarmless(value, t))) report(m.index!, "the value under test is it, and a failing matcher prints that value", t);
    }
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

  const SPAWN = 'const token = spawnSync("gh", ["auth", "token", "--hostname", "github.com"], { encoding: "utf-8", env });';
  const leaking: [string, string[]][] = [
    ["interpolates token.stdout into an expect message", [SPAWN, "expect(token.status, `found a login:\\n${token.stdout}${token.stderr}`).not.toBe(0);"]],
    ["interpolates a trimmed copy", [SPAWN, "expect(token.status, `found ${token.stdout.trim()}`).not.toBe(0);"]],
    ["interpolates a slice of the output", [SPAWN, "throw new Error(`got ${token.stdout.slice(0, 8)}`);"]],
    ["interpolates the whole result", [SPAWN, "throw new Error(`got ${JSON.stringify(token)}`);"]],
    ["makes the matcher print the token", [SPAWN, 'expect(token.stdout.trim(), "printed (a) token").toBe("");']],
    ["uses a matcher bun prints the value for", [SPAWN, "expect(token.stdout.trim()).toBeFalsy();"]],
    ["wraps the expect over lines", [SPAWN, "expect(", "  token.stdout,", '  "printed a token",', ').toBe("");']],
    ["destructures the output", ['const { stdout } = spawnSync("gh", ["auth", "token"]);', "throw new Error(`got ${stdout}`);"]],
    ["copies the output first", [SPAWN, "const t = token.stdout.trim();", "throw new Error(`got ${t}`);"]],
    ["copies a copy", [SPAWN, "const t = token.stdout;", "const u = t.trim();", "throw new Error(`got ${u}`);"]],
    ["uses --show-token over several lines", ["const shown = spawnSync(", '  "gh",', '  ["auth", "status", "--show-token"],', '  { encoding: "utf-8" },', ");", "throw new Error(`status: ${shown.stdout}`);"]],
    ["uses the short -t flag", ['const s = spawnSync("gh", ["auth", "status", "-t"]);', "throw new Error(`status: ${s.stdout}`);"]],
  ];
  for (const [name, lines] of leaking) {
    test(`it fails on a scratch file that ${name}`, () => {
      expect(credentialLeaks(lines.join("\n")).length).toBeGreaterThan(0);
    });
  }

  const clean: [string, string[]][] = [
    ["a message with only a length and the status", [SPAWN, "expect(token.status, `exited ${token.status}; stdout held ${token.stdout.trim().length} characters`).not.toBe(0);", 'expect(token.stdout.trim().length, "printed a token").toBe(0);']],
    ["a boolean asked of the output", [SPAWN, 'expect(token.stdout.includes("gho_")).toBe(false);']],
    ["a command that is not a credential command", ['const r = spawnSync("gh", ["issue", "view", "1"], { encoding: "utf-8" });', "expect(r.status, `failed:\\n${r.stdout}${r.stderr}`).toBe(0);"]],
    ["gh auth status, which masks the token", ['const s = spawnSync("gh", ["auth", "status"], { encoding: "utf-8" });', "expect(s.status, `reported:\\n${s.stdout}`).not.toBe(0);"]],
    ["a name reused for a command that is not a credential command", [SPAWN, "expect(token.status).not.toBe(0);", 'const token = spawnSync("gh", ["issue", "view", "1"]);', "expect(token.status, `failed ${token.stdout}`).toBe(0);"]],
  ];
  for (const [name, lines] of clean) {
    test(`it passes on ${name}`, () => {
      expect(credentialLeaks(lines.join("\n"))).toEqual([]);
    });
  }
});
