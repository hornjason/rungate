/**
 * #3883: no scaffolded or documented command hands gh's keyring token to a
 * child process through a command substitution.
 *
 * The auto-mode permission classifier refuses
 * `GITHUB_TOKEN="$(gh auth token)" <cmd>`, so a lane that ran the work loop as
 * written was stopped at step 7 (fleetglass #42, rungate #3878). The bun
 * scripts read their own token (`resolveGitHubToken`: GITHUB_TOKEN, then
 * GH_TOKEN, then gh's login, read in-process), so the prefix was never needed.
 *
 * Two halves: the documents (a census over the files the issue names, so a new
 * copy of the prefix fails here), and the reader (one process, three
 * environments, and the refusal when there is none).
 */
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveGitHubToken } from "../lib/github";
import { BOARD_INIT_COMMAND } from "../lib/scaffold/human-steps";
import { processFiles } from "../lib/scaffold/process-files";

const ROOT = join(import.meta.dir, "..");

/** A `$(` substitution whose body mentions `gh auth token` (a backticked mention in prose is only formatting). */
const SUBSTITUTION = /\$\([^)]*gh auth token/;

/** Every line of `text` that carries the substitution. */
export function substitutionLines(text: string): string[] {
  return text.split("\n").filter(l => SUBSTITUTION.test(l));
}

const SCANNED = [
  ...readdirSync(join(ROOT, "templates", "process")).filter(f => f.endsWith(".md")).map(f => `templates/process/${f}`),
  ".claude/commands/work-loop.md",
  ".claude/commands/board.md",
  ".claude/commands/dry-run.md",
  "docs/guides/RELEASING.md",
  "lib/scaffold/human-steps.ts",
  "lib/scaffold/process-files.ts",
  "scripts/freeze-dedupe-corpus.ts",
];

describe("#3883: no command substitution around `gh auth token`", () => {
  test("the census sees the files it is meant to scan", () => {
    // A scan of nothing is green: name the three templates the issue lists.
    for (const f of ["work-loop.md", "board.md", "dry-run.md"]) expect(SCANNED).toContain(`templates/process/${f}`);
    for (const f of SCANNED) expect(existsSync(join(ROOT, f)), f).toBe(true);
  });

  test("the detector can fail: it flags the prefix this issue removed", () => {
    expect(substitutionLines('x `env -u GH_TOKEN GITHUB_TOKEN="$(env -u GH_TOKEN gh auth token)" bun a.ts`')).toHaveLength(1);
    expect(substitutionLines("run `gh auth token` yourself")).toHaveLength(0);
  });

  for (const f of SCANNED) {
    test(`${f} has none`, () => {
      expect(substitutionLines(readFileSync(join(ROOT, f), "utf-8")), f).toEqual([]);
    });
  }

  test("what the scaffold renders, for a consumer and for this repository, has none", () => {
    for (const harness of [true, false]) {
      for (const p of processFiles(harness)) {
        if (p.content === null) continue;
        expect(substitutionLines(p.content), `${p.path} (harness=${harness})`).toEqual([]);
      }
    }
    expect(BOARD_INIT_COMMAND).not.toMatch(SUBSTITUTION);
  });
});

describe("#3883: the token reader answers without a prefix", () => {
  const saved = { GITHUB_TOKEN: process.env.GITHUB_TOKEN, GH_TOKEN: process.env.GH_TOKEN, PATH: process.env.PATH };
  const dirs: string[] = [];
  afterEach(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  /** A PATH of one `gh` stub running `body`; `bun` and `sh` are reached absolutely. */
  function stubGh(body: string): string {
    const dir = mkdtempSync(join(tmpdir(), "gh-stub-3883-"));
    dirs.push(dir);
    writeFileSync(join(dir, "gh"), `#!/bin/sh\n${body}\n`);
    chmodSync(join(dir, "gh"), 0o755);
    return dir;
  }

  test("only GH_TOKEN set: that is the token", () => {
    process.env.PATH = stubGh("exit 1");
    delete process.env.GITHUB_TOKEN;
    process.env.GH_TOKEN = "from-gh-token";
    expect(resolveGitHubToken()).toBe("from-gh-token");
  });

  test("neither set and a logged-in gh: gh's token, read in-process", () => {
    process.env.PATH = stubGh('[ "$1 $2" = "auth token" ] && echo stored-login-token && exit 0; exit 1');
    delete process.env.GITHUB_TOKEN;
    delete process.env.GH_TOKEN;
    expect(resolveGitHubToken()).toBe("stored-login-token");
  });

  test("none of the three: work-status says UNMEASURED, names the login, and shows no substitution", () => {
    const env: Record<string, string> = { ...(process.env as Record<string, string>), PATH: `${stubGh("exit 1")}:${dirname(process.execPath)}:/usr/bin:/bin` };
    delete env.GITHUB_TOKEN;
    delete env.GH_TOKEN;
    const r = Bun.spawnSync([process.execPath, join(ROOT, "scripts", "work-status.ts")], { env, cwd: ROOT });
    const said = `${r.stdout}${r.stderr}`;
    expect(r.exitCode, said).toBe(2);
    expect(said).toContain("UNMEASURED");
    expect(said).toContain("gh auth login");
    expect(substitutionLines(said)).toEqual([]);
  });
});

function dirname(p: string): string {
  return p.slice(0, p.lastIndexOf("/"));
}
