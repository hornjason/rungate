/**
 * The step that CONFINES a `diff` round's reads (CRC-N2, #3642).
 *
 * Covers CRC-N2 (CODE-REVIEW-CONVERGENCE-SPEC.md).
 *
 * #1600 wrote the scope as a word; #3311 and #3636 read 31 of 36 scope runs
 * WIDENED. This drives the generated bash for real, in a scratch git
 * repository, and asserts on the refusal list it writes — the only artefact
 * that decides what the reviewer may read. Scope-word cases are the negative
 * controls: a `full` round, an absent list and a missing carry file must each
 * write NO refusal, so the step cannot pass by denying everything.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AI_REVIEW_CARRY_PATH_VAR,
  AI_REVIEW_CHANGED_FILES_PATH_VAR,
  AI_REVIEW_CONFINE_DENY_OUTPUT,
  AI_REVIEW_CONFINE_STEP_ID,
  aiReviewClaudeArgs,
  buildConfineScript,
  confineLines,
} from "../lib/scaffold/ai-review-step";

const NO_VERTEX = { config: null } as never;

function sh(cwd: string, cmd: string): void {
  const r = Bun.spawnSync(["bash", "-e", "-c", cmd], { cwd });
  if (r.exitCode !== 0) throw new Error(`${cmd}: ${r.stderr.toString()}`);
}

interface Run {
  deny: string;
  stderr: string;
  stdout: string;
  code: number;
}

function runConfine(opts: {
  scope: string | null;
  changed: string[] | null;
  carried?: string[];
  files?: string[];
  script?: string;
}): Run {
  const root = mkdtempSync(join(tmpdir(), "confine-"));
  try {
    const repo = join(root, "repo");
    mkdirSync(repo);
    sh(repo, `git init -q && git -C "${repo}" config user.email a@b.c && git -C "${repo}" config user.name t`);
    const files = opts.files ?? ["a.ts", "b.ts", "REVIEW.md", "dir/c.ts", "dir/d.ts", "other/e.ts", "my file.ts"];
    for (const f of files) {
      mkdirSync(join(repo, f.includes("/") ? f.slice(0, f.lastIndexOf("/")) : "."), { recursive: true });
      writeFileSync(join(repo, f), "x\n");
    }
    sh(repo, "git add -A && git commit -qm init");
    const out = join(root, "output");
    writeFileSync(out, "");
    const env: Record<string, string> = { PATH: process.env.PATH ?? "", GITHUB_OUTPUT: out, RUNNER_TEMP: root };
    if (opts.scope !== null) {
      const carry = join(root, "carry.txt");
      const lines = [`review_scope=${opts.scope}`, ...(opts.carried ?? [])];
      writeFileSync(carry, lines.join("\n") + "\n");
      env[AI_REVIEW_CARRY_PATH_VAR] = carry;
    }
    if (opts.changed !== null) {
      const cf = join(root, "changed.txt");
      writeFileSync(cf, opts.changed.join("\n") + (opts.changed.length ? "\n" : ""));
      env[AI_REVIEW_CHANGED_FILES_PATH_VAR] = cf;
    }
    // GitHub runs every step as `bash -e {0}`: drive the same shell, so a pipeline
    // that exits 1 on an empty match (grep) aborts here as it would there.
    const r = Bun.spawnSync(["bash", "-e", "-c", opts.script ?? buildConfineScript()], { cwd: repo, env });
    const o = readFileSync(out, "utf8");
    const m = o.match(new RegExp(`^${AI_REVIEW_CONFINE_DENY_OUTPUT}=(.*)$`, "m"));
    return {
      deny: m ? m[1] : "<<no output>>",
      stderr: r.stderr.toString(),
      stdout: r.stdout.toString(),
      code: r.exitCode,
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const rules = (deny: string): string[] => deny.split(",").filter(Boolean);

describe("CRC-N2 confine step: a diff round's reads", () => {
  test("a diff round withdraws Grep and Glob and denies every tracked file outside the scope", () => {
    const r = runConfine({
      scope: "diff",
      changed: ["a.ts"],
      carried: ["  - [round 2] dir/c.ts:7 [high] — a prior finding in a file the diff did not touch"],
    });
    expect(r.code).toBe(0);
    const d = rules(r.deny);
    expect(r.deny.startsWith(",")).toBe(true);
    expect(d).toContain("Grep");
    expect(d).toContain("Glob");
    expect(d).toContain("Read(./b.ts)");
    expect(d).toContain("Read(./other/**)");
    expect(d).toContain("Read(./dir/d.ts)");
    // in scope: changed file, the carried finding's file, and REVIEW.md
    expect(d).not.toContain("Read(./a.ts)");
    expect(d).not.toContain("Read(./dir/c.ts)");
    expect(d).not.toContain("Read(./dir/**)");
    expect(d).not.toContain("Read(./REVIEW.md)");
    // a path a rule cannot spell is left unrefused and counted, never quoted
    expect(d.some(x => x.includes("my file"))).toBe(false);
    expect(r.stdout).toContain("1 path(s) with a character a rule cannot spell");
  });

  test("the convention files REVIEW.md tells the reviewer to hold code against stay readable", () => {
    const r = runConfine({
      scope: "diff",
      changed: ["a.ts"],
      files: ["a.ts", "CLAUDE.md", "AGENTS.md", ".claude/rules/x.md", ".claude/rules/sub/y.md", ".claude/settings.json", "b.ts"],
    });
    const d = rules(r.deny);
    expect(d).toContain("Read(./b.ts)");
    expect(d.filter(x => /CLAUDE\.md|AGENTS\.md|rules\/x\.md/.test(x))).toEqual([]);
    expect(d).not.toContain("Read(./.claude/**)");
    expect(d).toContain("Read(./.claude/rules/sub/**)");
    expect(d).toContain("Read(./.claude/settings.json)");
  });

  test("a directory holding no in-scope file is denied once, as dir/**", () => {
    const r = runConfine({ scope: "diff", changed: ["a.ts"] });
    const d = rules(r.deny);
    expect(d).toContain("Read(./dir/**)");
    expect(d).not.toContain("Read(./dir/c.ts)");
  });

  test("a carried finding's file is in scope however the reviewer spelled it", () => {
    const spellings = ["dir/c.ts:12", "/dir/c.ts", "dir//c.ts", "dir\\c.ts", "./dir/c.ts"];
    for (const file of spellings) {
      const r = runConfine({
        scope: "diff",
        changed: ["a.ts"],
        carried: [`  - [round 2] ${file}:7 [high] — prior`],
      });
      const d = rules(r.deny);
      expect(d, `spelling ${file}`).not.toContain("Read(./dir/c.ts)");
      expect(d, `spelling ${file}`).not.toContain("Read(./dir/**)");
      expect(d, `spelling ${file}`).toContain("Read(./dir/d.ts)");
    }
  });

  test("a carried finding with no file ((no file)) names nothing and breaks nothing", () => {
    const r = runConfine({ scope: "diff", changed: ["a.ts"], carried: ["  - [round 2] (no file):? [low] — x"] });
    expect(r.code).toBe(0);
    expect(rules(r.deny)).toContain("Grep");
  });

  test("every tracked file in scope: only Grep, Glob and .git are refused, and the step does not abort under bash -e", () => {
    const r = runConfine({ scope: "diff", changed: ["a.ts", "b.ts"], files: ["a.ts", "b.ts"] });
    expect(r.code).toBe(0);
    expect(r.deny).toBe(",Grep,Glob,Read(./.git/**)");
  });

  test("a full round writes no refusal (negative control)", () => {
    const r = runConfine({ scope: "full", changed: ["a.ts"] });
    expect(r.code).toBe(0);
    expect(r.deny).toBe("");
  });

  test("a missing carry file writes no refusal", () => {
    expect(runConfine({ scope: null, changed: ["a.ts"] }).deny).toBe("");
  });

  test("a diff round with no changed-file list is UNMEASURED aloud, and unconfined", () => {
    for (const changed of [null, []] as const) {
      const r = runConfine({ scope: "diff", changed: changed as string[] | null });
      expect(r.code).toBe(0);
      expect(r.deny).toBe("");
      expect(r.stderr).toContain("NOT confined");
    }
  });

  test("a refusal list too long for one argument is unconfined aloud, not truncated", () => {
    const many = Array.from({ length: 40 }, (_, i) => `d${i}/f.ts`);
    const script = buildConfineScript().replace(/-gt 100000/, "-gt 200");
    expect(script).toContain("-gt 200");
    const r = runConfine({ scope: "diff", changed: ["a.ts"], files: ["a.ts", ...many], script });
    expect(r.deny).toBe("");
    expect(r.stderr).toContain("NOT confined");
  });

  test("the script writes its output exactly once on every path", () => {
    for (const run of [
      runConfine({ scope: "diff", changed: ["a.ts"] }),
      runConfine({ scope: "full", changed: ["a.ts"] }),
      runConfine({ scope: "diff", changed: null }),
    ]) {
      expect(run.deny).not.toBe("<<no output>>");
    }
  });
});

describe("CRC-N2 confine step: wiring", () => {
  test("the reviewer's --disallowedTools carries the step's output, after the workspace deny", () => {
    const args = aiReviewClaudeArgs(NO_VERTEX);
    const expr = `\${{ steps.${AI_REVIEW_CONFINE_STEP_ID}.outputs.${AI_REVIEW_CONFINE_DENY_OUTPUT} }}`;
    expect(args.split(expr).length - 1).toBe(1);
    expect(args.indexOf(expr)).toBeGreaterThan(args.indexOf("--disallowedTools"));
  });

  test("in the committed workflow the step runs after the carry and changed-file steps and before the reviewer", () => {
    const doc = Bun.YAML.parse(
      readFileSync(join(import.meta.dir, "..", ".github", "workflows", "ai-review.yml"), "utf-8"),
    ) as any;
    const ids = (doc.jobs["ai-review"].steps as any[]).map(s => s?.id);
    const at = ids.indexOf(AI_REVIEW_CONFINE_STEP_ID);
    expect(at, "the committed workflow has no confine step").toBeGreaterThan(-1);
    expect(at).toBeGreaterThan(ids.indexOf("ai-review-carry"));
    expect(at).toBeGreaterThan(ids.indexOf("ai-review-changed-files"));
    expect(at).toBeLessThan(ids.indexOf("ai-review-action"));
  });

  test("the step reads the carry file and the changed-file list, and runs through bash with the script body", () => {
    const text = confineLines().join("\n");
    expect(text).toContain(`id: ${AI_REVIEW_CONFINE_STEP_ID}`);
    expect(text).toContain(`${AI_REVIEW_CARRY_PATH_VAR}:`);
    expect(text).toContain(`${AI_REVIEW_CHANGED_FILES_PATH_VAR}:`);
    // shell expansions survived the template literal
    expect(buildConfineScript()).toContain('deny="${deny%,}"');
    expect(buildConfineScript()).toContain('"${#deny}"');
    expect(buildConfineScript()).not.toContain("\\${");
    // String.raw keeps a non-ASCII character as a literal `\uXXXX` under Bun, so
    // an em dash in the script would be matched as six ASCII characters.
    expect(/^[\x00-\x7f]*$/.test(buildConfineScript())).toBe(true);
    expect(buildConfineScript()).not.toContain("\\u");
  });
});
