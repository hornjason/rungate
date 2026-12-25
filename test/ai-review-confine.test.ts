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
import { existsSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AI_REVIEW_CARRY_PATH_VAR,
  AI_REVIEW_CHANGED_FILES_PATH_VAR,
  AI_REVIEW_CITED_FILES_BASENAME,
  AI_REVIEW_SCOPE_FILES_BASENAME,
  AI_REVIEW_CONFINE_DENY_OUTPUT,
  AI_REVIEW_CONFINE_STEP_ID,
  AI_REVIEW_FANOUT_ARGS_VAR,
  AI_REVIEW_FANOUT_STEP_ID,
  AI_REVIEW_INTENT_BASENAME,
  AI_REVIEW_INTENT_PATH_VAR,
  AI_REVIEW_INTENT_UNMEASURED,
  aiReviewClaudeArgs,
  buildConfineScript,
  confineLines,
  FANOUT_TREE_PLACEHOLDER,
} from "../lib/scaffold/ai-review-step";

const NO_VERTEX = { config: null } as never;

function sh(cwd: string, cmd: string): void {
  const r = Bun.spawnSync(["bash", "-e", "-c", cmd], { cwd });
  if (r.exitCode !== 0) throw new Error(`${cmd}: ${r.stderr.toString()}`);
}

interface Run {
  deny: string;
  /** The list as written: a top-level rule is `Read(//<checkout>/…)`, never `Read(./…)` (#4647). `deny` reads it back as `./` so the rows below stay about WHICH paths are refused. */
  rawDeny: string;
  /** The list exactly as the step prints it, with the tree placeholder unreplaced. */
  written: string;
  repo: string;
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
  /** The intent file's text; null or absent writes no file. */
  intent?: string | null;
  /** A cited-file list an earlier attempt left in the prepare directory. */
  staleCited?: string | null;
  /** GITHUB_WORKSPACE as the runner sets it; absent, the step reads its own directory. */
  workspace?: string;
}): Run & { cited: string | null; scopeFiles: string | null } {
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
    // The runner sets it; defaulting to the checkout keeps the `//<repo>/` remap below
    // exact where tmpdir() is a symlink (macOS), which `pwd -P` would otherwise resolve.
    env.GITHUB_WORKSPACE = opts.workspace ?? repo;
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
    if (opts.intent != null) {
      const it = join(root, AI_REVIEW_INTENT_BASENAME);
      writeFileSync(it, opts.intent);
      env[AI_REVIEW_INTENT_PATH_VAR] = it;
    }
    const citedPath = join(root, AI_REVIEW_CITED_FILES_BASENAME);
    const scopePath = join(root, AI_REVIEW_SCOPE_FILES_BASENAME);
    if (opts.staleCited != null) writeFileSync(citedPath, opts.staleCited);
    // GitHub runs every step as `bash -e {0}`: drive the same shell, so a pipeline
    // that exits 1 on an empty match (grep) aborts here as it would there.
    const r = Bun.spawnSync(["bash", "-e", "-c", opts.script ?? buildConfineScript()], { cwd: repo, env });
    const o = readFileSync(out, "utf8");
    const m = o.match(new RegExp(`^${AI_REVIEW_CONFINE_DENY_OUTPUT}=(.*)$`, "m"));
    const written = m ? m[1] : "<<no output>>";
    // The fan-out replaces the placeholder with each run's own copy of the tree; here the copy is the repo itself.
    const rawDeny = written.split(FANOUT_TREE_PLACEHOLDER).join(repo);
    return {
      deny: rawDeny.split(`Read(//${repo.slice(1)}/`).join("Read(./"),
      rawDeny,
      written,
      repo,
      stderr: r.stderr.toString(),
      stdout: r.stdout.toString(),
      code: r.exitCode,
      cited: existsSync(citedPath) ? readFileSync(citedPath, "utf8") : null,
      scopeFiles: existsSync(scopePath) ? readFileSync(scopePath, "utf8") : null,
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

  // #4138: the description's cited files are in scope.
  const intentOf = (body: string): string =>
    `The lines between the two markers are written by the pull request author.\nBEGIN AI_REVIEW_INTENT_BODY-1-1\ntitle: t\nbody:\n${body}\nEND AI_REVIEW_INTENT_BODY-1-1\n`;

  test("a file the description cites with a :N suffix is readable, and its neighbours are still refused", () => {
    const r = runConfine({
      scope: "diff",
      changed: ["a.ts"],
      intent: intentOf("The premise is at `dir/c.ts:4278`, and (other/e.ts:3-9) agrees."),
    });
    const d = rules(r.deny);
    expect(d).not.toContain("Read(./dir/c.ts)");
    expect(d).not.toContain("Read(./dir/**)");
    expect(d).not.toContain("Read(./other/**)");
    expect(d).toContain("Read(./dir/d.ts)");
    expect(d).toContain("Read(./b.ts)");
    expect(r.cited?.split("\n").filter(Boolean).sort()).toEqual(["dir/c.ts", "other/e.ts"]);
    // #4647: the whole kept scope is written for the persist step: changed, cited and conventions files
    const kept = r.scopeFiles?.split("\n").filter(Boolean) ?? [];
    expect(kept).toEqual(expect.arrayContaining(["a.ts", "dir/c.ts", "other/e.ts"]));
    expect(kept).not.toContain("b.ts");
  });

  test("a cited path that is not tracked adds nothing", () => {
    const r = runConfine({ scope: "diff", changed: ["a.ts"], intent: intentOf("see nowhere/missing.ts:1 and ../escape.ts") });
    expect(r.cited).toBeNull();
    expect(rules(r.deny)).toContain("Read(./dir/**)");
    expect(r.deny).toBe(runConfine({ scope: "diff", changed: ["a.ts"] }).deny);
  });

  test("an absent intent, an unmeasured intent and a full round cite nothing", () => {
    const base = runConfine({ scope: "diff", changed: ["a.ts"] });
    const unmeasured = runConfine({ scope: "diff", changed: ["a.ts"], intent: `${AI_REVIEW_INTENT_UNMEASURED}\n` });
    expect(unmeasured.deny).toBe(base.deny);
    expect(unmeasured.cited).toBeNull();
    // even an unmeasured file that happens to spell a tracked path is not read as a citation
    const spelled = runConfine({ scope: "diff", changed: ["a.ts"], intent: `${AI_REVIEW_INTENT_UNMEASURED}\ndir/c.ts\n` });
    expect(spelled.cited).toBeNull();
    const full = runConfine({ scope: "full", changed: ["a.ts"], intent: intentOf("dir/c.ts:1") });
    expect(full.deny).toBe("");
    expect(full.cited).toBeNull();
  });

  test("a sentence-final period, a ./ prefix, a repeat and a leading dash are each handled", () => {
    const r = runConfine({
      scope: "diff",
      changed: ["a.ts"],
      files: ["a.ts", "dir/c.ts", "dir/d.ts", "-flag.ts"],
      intent: intentOf("See ./dir/c.ts. Again dir/c.ts:9, and -flag.ts too."),
    });
    expect(r.cited).toBe("dir/c.ts\n");
    expect(rules(r.deny)).not.toContain("Read(./dir/c.ts)");
    expect(rules(r.deny)).toContain("Read(./dir/d.ts)");
  });

  test("a stale cited-file list from an earlier attempt does not survive a diff round that cites nothing", () => {
    const stale = "lib/stale.ts\n";
    const r = runConfine({ scope: "diff", changed: ["a.ts"], intent: intentOf("nothing named"), staleCited: stale });
    expect(r.cited).toBeNull();
  });

  test("a mutant that ignores the intent leaves the cited file refused", () => {
    const real = buildConfineScript();
    const mutant = real.replace(/\[ -n "\$AI_REVIEW_INTENT_PATH" \]/, "false");
    expect(mutant).not.toBe(real);
    const opts = { scope: "diff", changed: ["a.ts"], intent: intentOf("dir/c.ts:7") };
    expect(rules(runConfine(opts).deny)).not.toContain("Read(./dir/c.ts)");
    const m = runConfine({ ...opts, script: mutant });
    expect(rules(m.deny)).toContain("Read(./dir/**)");
    expect(m.cited).toBeNull();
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
    const fanout = ids.indexOf(AI_REVIEW_FANOUT_STEP_ID);
    expect(fanout, "the committed workflow has no fan-out step").toBeGreaterThan(-1);
    expect(at).toBeLessThan(fanout);
    // The deny list reaches the sessions through the fan-out step's own args, not an action input.
    const step = (doc.jobs["ai-review"].steps as any[])[fanout];
    expect(String(step.env[AI_REVIEW_FANOUT_ARGS_VAR])).toContain(
      `steps.${AI_REVIEW_CONFINE_STEP_ID}.outputs.${AI_REVIEW_CONFINE_DENY_OUTPUT}`,
    );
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

/**
 * #4647: the rule list must leave every scope file readable.
 *
 * Read on 2026-12-15 with Claude Code 2.1.337 (the reproduction is on the
 * issue): a `./`-relative `Read` rule of ONE path segment, `./lib/**` or
 * `./README.md`, matches at ANY depth, so it also refused `hooks/lib/utils.ts`
 * and `sub/README.md`. A rule of two or more segments is anchored, and the
 * `//<checkout>/…` form anchors a one-segment rule. PR #4643's round 3 carried
 * `Read(./lib/**)` and could not read `hooks/lib/utils.ts`, the file it was
 * there to review. `cliRefuses` is that matcher, written down from the
 * reproduction: the CLI itself needs a model call, so it is not run here.
 */
function cliRefuses(rule: string, repo: string, rel: string): boolean {
  const m = rule.match(/^Read\((.*)\)$/);
  if (!m) return false;
  let body = m[1];
  const dir = body.endsWith("/**");
  if (dir) body = body.slice(0, -3);
  if (body.startsWith("//")) {
    const abs = join(repo, rel);
    return dir ? abs.startsWith(body.slice(1) + "/") : abs === body.slice(1);
  }
  if (!body.startsWith("./")) return false;
  body = body.slice(2);
  const parts = rel.split("/");
  if (!body.includes("/")) return dir ? parts.slice(0, -1).includes(body) : parts[parts.length - 1] === body;
  return dir ? rel.startsWith(body + "/") : rel === body;
}

describe("#4647: a scope file is never refused by a rule that matches at any depth", () => {
  const files = [
    "lib/x.ts",
    "README.md",
    "hooks/lib/utils.ts",
    "hooks/lib/paths.ts",
    "hooks/lib/comment-template.ts",
    "docs/README.md",
    "other/y.ts",
  ];
  const changed = ["hooks/lib/utils.ts", "docs/README.md"];

  test("no generated rule refuses a scope file, and the rules still refuse what is out of scope", () => {
    const r = runConfine({ scope: "diff", changed, files });
    expect(r.code).toBe(0);
    const d = rules(r.rawDeny);
    for (const f of changed) {
      expect(d.filter(x => cliRefuses(x, r.repo, f)), `rules refusing ${f}`).toEqual([]);
    }
    // not vacuous: the siblings and the top-level twins are refused
    for (const f of ["lib/x.ts", "README.md", "hooks/lib/paths.ts", "hooks/lib/comment-template.ts", "other/y.ts"]) {
      expect(d.some(x => cliRefuses(x, r.repo, f)), `a rule refusing ${f}`).toBe(true);
    }
  });

  test("every rule is written as an absolute path and none is `./`-relative", () => {
    const r = runConfine({ scope: "diff", changed, files });
    const d = rules(r.rawDeny);
    const abs = `Read(/${r.repo}`;
    expect(d).toContain(`${abs}/lib/**)`);
    expect(d).toContain(`${abs}/README.md)`);
    expect(d).toContain("Read(./other/**)".replace("./", `/${r.repo}/`));
    expect(d, "a two-segment rule is absolute for the checkout too (Ops CHANGES a668f955c6)").toContain(`${abs}/hooks/lib/paths.ts)`);
    expect(d.filter(x => x.startsWith("Read(./"))).toEqual(["Read(./.git/**)"]);
    const oneSegment = d.filter(x => x.startsWith("Read(./") && !x.slice(7, -1).replace(/\/\*\*$/, "").includes("/"));
    // `.git/**` is the one `./` one-segment rule: no tracked file sits under a nested .git
    expect(oneSegment).toEqual(["Read(./.git/**)"]);
  });

  test("the step writes the tree as a placeholder the fan-out replaces per run, and ALSO the checkout path, so the real tree an absolute Read reaches is refused too", () => {
    const r = runConfine({ scope: "diff", changed, files });
    expect(r.written).toContain(`Read(/${FANOUT_TREE_PLACEHOLDER}/lib/**)`);
    expect(r.written, "an absolute Read of the real checkout is refused as well as the copy").toContain(`Read(/${r.repo}/lib/**)`);
  });

  test("a checkout path a rule cannot spell leaves the round unconfined, said aloud", () => {
    const r = runConfine({ scope: "diff", changed, files, workspace: "/tmp/has space" });
    expect(r.code).toBe(0);
    expect(r.deny).toBe("");
    expect(r.stderr).toContain("NOT confined");
  });
});
