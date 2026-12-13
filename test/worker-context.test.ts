import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

setDefaultTimeout(30_000);

const SCRIPT = join(import.meta.dir, "..", "scripts", "worker-context.ts");
const SECRET = "PLANTED-CONTENT-MARKER-4266";

let root: string;
let transcript: string;

function usage(id: string, input: number, create: number, read: number, extra: object = {}) {
  return JSON.stringify({
    type: "assistant",
    uuid: `u-${id}-${input}`,
    message: {
      id,
      content: [{ type: "text", text: SECRET }],
      usage: { input_tokens: input, cache_creation_input_tokens: create, cache_read_input_tokens: read },
    },
    ...extra,
  });
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "rungate-worker-context-"));
  mkdirSync(join(root, ".claude", "rules"), { recursive: true });
  writeFileSync(join(root, "CLAUDE.md"), `# c\n${SECRET}\n`);
  writeFileSync(join(root, "AGENTS.md"), `# a\n${SECRET}\n`);
  writeFileSync(join(root, ".claude", "rules", "always.md"), `---\ndescription: x\n---\n${SECRET}\n`);
  writeFileSync(
    join(root, ".claude", "rules", "scoped.md"),
    `---\ndescription: y\npaths:\n  - "lib/**"\n  - "test/**"\ngenerated-sha: abc\n---\n${SECRET}\n`,
  );

  // 40 turns, ids repeat on a split message, one sidechain line that must not count.
  const lines: string[] = [];
  for (let i = 1; i <= 40; i++) {
    lines.push(usage(`m${i}`, 2, 1000 * i, 10));
    if (i === 3) lines.push(usage("m3", 2, 3000, 10)); // same message id, one turn
    if (i === 5) lines.push(usage("side", 1, 900_000, 0, { isSidechain: true }));
  }
  lines.push(JSON.stringify({ type: "user", message: { content: SECRET } }));
  lines.push("not json");
  transcript = join(root, "t.jsonl");
  writeFileSync(transcript, lines.join("\n"));
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

function run(args: string[]) {
  const p = Bun.spawnSync(["bun", SCRIPT, ...args], { stdout: "pipe", stderr: "pipe" });
  return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
}

describe("worker-context rules reading", () => {
  test("a rule with no paths: is always loaded, a path-scoped one is not", () => {
    const r = run(["--root", root]);
    expect(r.code).toBe(0);
    const line = (name: string) => r.out.split("\n").find(l => l.startsWith(name)) ?? "";
    expect(line(".claude/rules/always.md")).toMatch(/\balways\s*$/);
    expect(line(".claude/rules/scoped.md")).toContain("paths: lib/**, test/**");
    expect(line(".claude/rules/scoped.md")).not.toContain("always");
    expect(line("CLAUDE.md")).toMatch(/\balways\s*$/);
    expect(line("AGENTS.md")).toMatch(/\balways\s*$/);
  });

  test("the always-loaded total counts the always files and not the scoped one", () => {
    const sizes = ["CLAUDE.md", "AGENTS.md", ".claude/rules/always.md"].map(
      f => readFileSync(join(root, f)).length,
    );
    const total = sizes.reduce((a, b) => a + b, 0);
    expect(run(["--root", root]).out).toContain(`always-loaded: ${total} bytes`);
  });

  test("no content is printed", () => {
    const r = run(["--root", root, "--transcript", transcript]);
    expect(r.out).not.toContain(SECRET);
    expect(r.err).not.toContain(SECRET);
  });
});

describe("worker-context transcript reading", () => {
  test("prints the 1st, 10th and 30th turn context and the peak", () => {
    const r = run(["--root", root, "--transcript", transcript]);
    // context = input + cache creation + cache read; the split message and the sidechain count once / never
    expect(r.out).toContain("turn 1: 1012");
    expect(r.out).toContain("turn 10: 10012");
    expect(r.out).toContain("turn 30: 30012");
    expect(r.out).toContain("peak: 40012");
    expect(r.out).toContain("(40 turns");
  });

  test("a transcript shorter than a reported turn says n/a, not zero", () => {
    const short = join(root, "short.jsonl");
    writeFileSync(short, [usage("a", 1, 100, 0), usage("b", 1, 200, 0)].join("\n"));
    const r = run(["--root", root, "--transcript", short]);
    expect(r.out).toContain("turn 1: 101");
    expect(r.out).toContain("turn 10: n/a");
    expect(r.out).toContain("turn 30: n/a");
    expect(r.out).toContain("peak: 201");
  });

  test("a missing transcript exits 2", () => {
    expect(run(["--root", root, "--transcript", join(root, "nope.jsonl")]).code).toBe(2);
  });
});
