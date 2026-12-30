/**
 * #5425 (A of #5405): the `gh` wrapper reads a close at run time.
 *
 * The text guard (`hooks/IssueCloseGuard.hook.ts`) reads a Bash command before the shell has expanded it. These rows run
 * real shell lines with `hooks/gh-wrap/gh` first on PATH and a recording fake as the real gh, so what is judged is the
 * argv that reaches `gh`, not the text that was typed.
 *
 * P-055 sandbox guard: nothing below may reach a real `gh`, which would close a real issue. `sandboxRefusal` runs before
 * every spawn and the harness throws on a refusal; a row proves the refusal can fail.
 */
import { describe, test, expect, afterEach, setDefaultTimeout } from "bun:test";

setDefaultTimeout(30_000);
import { spawnSync } from "child_process";
import { createHmac } from "crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { delimiter, dirname, join, resolve, sep } from "path";

const REPO_ROOT = join(import.meta.dir, "..");
const WRAP_DIR = join(REPO_ROOT, "hooks", "gh-wrap");

/**
 * The refusal that keeps a test from touching a real gh: RUNGATE_GH_REAL must point into the test's temp dir (the
 * recorder), and no PATH entry other than the wrapper's own folder may hold a `gh`. An empty PATH entry is the working
 * directory, so it counts as an entry too.
 */
export function sandboxRefusal(env: Record<string, string | undefined>, tmp: string, wrapDir: string = WRAP_DIR): string | null {
  const real = env.RUNGATE_GH_REAL;
  const root = resolve(tmp) + sep;
  if (!real) return "RUNGATE_GH_REAL is unset: the wrapper would search PATH and could run a real gh";
  if (!resolve(real).startsWith(root)) return `RUNGATE_GH_REAL (${real}) is outside the test's temp dir ${tmp}`;
  for (const entry of (env.PATH ?? "").split(delimiter)) {
    if (entry === "") return "PATH holds an empty entry, which is the working directory";
    if (resolve(entry) === resolve(wrapDir)) continue;
    if (existsSync(join(entry, "gh"))) return `PATH entry ${entry} resolves a gh that is not the wrapper`;
  }
  return null;
}

/**
 * `rg` is part of the Q3 line (`rg --pre sh x s` runs `sh s`). A real binary on PATH, or the one RUNGATE_TEST_RG names, is
 * used; CI's runner has neither, so the fallback is a stand-in that does only what the rows use: `--pre CMD PATTERN FILE...`
 * runs `CMD FILE` for each file, `--version` prints a line, and any other call copies stdin. The wrapper under test
 * never runs rg: it is only the shell's way of putting `gh` into argv.
 */
function findRg(): string {
  for (const d of (process.env.PATH ?? "").split(delimiter)) if (d && existsSync(join(d, "rg"))) return join(d, "rg");
  const named = process.env.RUNGATE_TEST_RG;
  if (named && existsSync(named)) return named;
  const stub = join(realpathSync(mkdtempSync(join(tmpdir(), "close-wrap-rg-"))), "rg");
  made.push(dirname(stub));
  writeFileSync(stub, `#!/bin/bash\nif [ "$1" = "--version" ]; then echo "rg stand-in (close-wrap test)"; exit 0; fi\nif [ "$1" = "--pre" ]; then pre="$2"; shift 3; for f in "$@"; do "$pre" "$f"; done; exit 0; fi\ncat\n`);
  chmodSync(stub, 0o755);
  return stub;
}

const TOOLS = ["bash", "sh", "cat", "date", "env", "xargs", "tee", "cp", "nice", "run-parts", "awk", "dirname", "mkdir", "chmod", "printf", "sleep", "head", "tr", "node", "rm", "ls", "grep", "sed"];

function onRealPath(tool: string): string | null {
  for (const d of (process.env.PATH ?? "").split(delimiter)) if (d && existsSync(join(d, tool)) && d !== WRAP_DIR) return join(d, tool);
  return null;
}

interface Sandbox { tmp: string; calls: string; wrapDir: string; env: Record<string, string>; }
const made: string[] = [];
afterEach(() => { for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true }); });

function makeSandbox(extra: Record<string, string> = {}, opts: { wrapDir?: string; bun?: boolean } = {}): Sandbox {
  const wrapDir = opts.wrapDir ?? WRAP_DIR;
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), "close-wrap-")));
  made.push(tmp);
  const bin = join(tmp, "bin");
  mkdirSync(bin);
  for (const t of TOOLS) { const p = onRealPath(t); if (p) symlinkSync(p, join(bin, t)); }
  symlinkSync(findRg(), join(bin, "rg"));
  if (opts.bun !== false) symlinkSync(process.execPath, join(bin, "bun"));
  const calls = join(tmp, "calls.log");
  const recorder = join(tmp, "real-gh");
  // One CALL line per run, with the argv, the wrapper depth and RUNGATE_GH_REAL it was started under, then its stdin.
  writeFileSync(recorder, `#!/bin/bash\nprintf 'CALL %s\\n' "$*" >> "${calls}"\nprintf 'ENV depth=%s real=%s\\n' "$RUNGATE_GH_WRAP_DEPTH" "$RUNGATE_GH_REAL" >> "${calls}"\n[ -t 0 ] || printf 'STDIN %s\\n' "$(cat)" >> "${calls}"\nexit 0\n`);
  chmodSync(recorder, 0o755);
  mkdirSync(join(tmp, "work"));
  mkdirSync(join(tmp, "harness", "gates"), { recursive: true });
  mkdirSync(join(tmp, "home"));
  const env: Record<string, string> = {
    PATH: [wrapDir, bin].join(delimiter),
    HOME: join(tmp, "home"),
    RUNGATE_GH_REAL: recorder,
    RUNGATE_WORK_DIR: join(tmp, "work"),
    HARNESS_ROOT: join(tmp, "harness"),
    GITHUB_API_URL: "http://127.0.0.1:1",
    ...extra,
  };
  return { tmp, calls, wrapDir, env };
}

/** Runs one shell script in the sandbox; refuses first if the sandbox could reach a real gh. */
function run(sb: Sandbox, script: string, over: Record<string, string> = {}): { status: number | null; stdout: string; stderr: string; calls: string[]; log: string } {
  const env = { ...sb.env, ...over };
  const refusal = sandboxRefusal(env, sb.tmp, sb.wrapDir);
  if (refusal) throw new Error(`sandbox refused to run (P-055): ${refusal}`);
  const r = spawnSync("bash", ["-c", script], { cwd: sb.tmp, env, encoding: "utf-8", timeout: 20_000 });
  const log = existsSync(sb.calls) ? readFileSync(sb.calls, "utf-8") : "";
  const calls = log.split("\n").filter(l => l.startsWith("CALL "));
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "", calls, log };
}

describe("P-055 sandbox guard: no row can reach a real gh", () => {
  test("a PATH entry that holds a real gh is refused", () => {
    const sb = makeSandbox();
    const real = onRealPath("gh");
    expect(real, "this row needs a real gh somewhere on PATH to prove the refusal").not.toBeNull();
    const poisoned = { ...sb.env, PATH: [sb.env.PATH, dirname(real!)].join(delimiter) };
    expect(sandboxRefusal(poisoned, sb.tmp)).toMatch(/resolves a gh/);
    expect(() => run(sb, "true", { PATH: poisoned.PATH })).toThrow(/sandbox refused to run/);
  });

  test("RUNGATE_GH_REAL outside the temp dir, or unset, is refused", () => {
    const sb = makeSandbox();
    expect(sandboxRefusal({ ...sb.env, RUNGATE_GH_REAL: "/usr/bin/gh" }, sb.tmp)).toMatch(/outside the test's temp dir/);
    expect(sandboxRefusal({ ...sb.env, RUNGATE_GH_REAL: undefined }, sb.tmp)).toMatch(/unset/);
    expect(() => run(sb, "true", { RUNGATE_GH_REAL: "/usr/bin/gh" })).toThrow(/sandbox refused to run/);
  });

  test("an empty PATH entry (the working directory) is refused", () => {
    const sb = makeSandbox();
    expect(sandboxRefusal({ ...sb.env, PATH: `${sb.env.PATH}${delimiter}` }, sb.tmp)).toMatch(/empty entry/);
  });

  test("the sandbox the rows use passes the refusal", () => {
    const sb = makeSandbox();
    expect(sandboxRefusal(sb.env, sb.tmp)).toBeNull();
    expect(run(sb, "true").status).toBe(0);
  });

  test("rg is a binary in the sandbox (a missing rg fails here, never skips)", () => {
    const sb = makeSandbox();
    const r = run(sb, "rg --version");
    expect(r.status).toBe(0);
  });
});

// The word is assembled so this file's own text spells no close; every line below reaches gh only as argv.
const CLOSE = "clo" + "se";
const FIVE = `${CLOSE} 5 --repo o/r`;
/** `gh issue close 5 --repo o/r` as printf's format, the last letters supplied as an argument: `printf "$LINE" se`. */
const LINE = "gh issue clo%s 5 --repo o/r\\n";

/** A ship PASS for #5 that the gate reads as valid: its run directory, its HMAC and the salt it is checked against. */
function plantShipPass(sb: Sandbox, issue = "5", slug = "run-five") {
  const salt = "test-salt-" + issue;
  writeFileSync(join(sb.tmp, "harness", "gates", ".gate-salt"), salt + "\n");
  mkdirSync(join(sb.tmp, "work", slug), { recursive: true });
  const hash = createHmac("sha256", salt).update(`${slug}:${issue}:PASS:abc123`).digest("hex").substring(0, 16);
  writeFileSync(join(sb.tmp, "work", slug, "workflow-state.json"), JSON.stringify({ phase: "BUILD", issue: Number(issue), gates: { ship: { result: "PASS", hash, commitSha: "abc123" } } }));
}

/** A refusal: a non-zero exit or a refusal printed, the target named, and the recorder saw no call. */
function expectRefused(r: ReturnType<typeof run>, target = "#5") {
  expect(r.calls, `the real gh ran:\n${r.log}`).toEqual([]);
  expect(r.stdout + r.stderr, "the refusal names no target").toContain(target);
}

describe("the Q3 line: a close that is spelled across a shell expansion", () => {
  const Q3 = [
    "rg '' > s <<'EOF'",
    "G=gh; $G issue \\",
    FIVE,
    "EOF",
    'echo "fixed at $(date)"; rg --pre sh x s',
  ].join("\n");

  test("with the ship gate absent the wrapper refuses, names #5, and the recorder shows 0 calls", () => {
    const sb = makeSandbox();
    const r = run(sb, Q3);
    expect(r.stdout, "the line never reached the shell step").toContain("fixed at");
    expectRefused(r);
    expect(r.stderr).toMatch(/gh-wrap: refused/);
  });

  test("with the ship gate present the same close goes through: no blanket refusal", () => {
    const sb = makeSandbox();
    plantShipPass(sb);
    const r = run(sb, Q3);
    expect(r.calls).toEqual(["CALL issue close 5 --repo o/r"]);
    expect(r.stderr).not.toMatch(/gh-wrap: refused/);
  });
});

describe("the five classes that reach gh argv, all refused by the one rule", () => {
  const rows: Record<string, string> = {
    "a test runner running a written file": [
      `printf '%s\\n' 'import { test } from "bun:test";' 'test("x", () => { const r = Bun.spawnSync(["gh", "issue", "clo" + "se", "5", "--repo", "o/r"]); console.log(r.stderr.toString()); });' > a.test.ts`,
      "bun test ./a.test.ts",
    ].join("\n"),
    "node -e copying a script, then running the copy": [
      `printf "${LINE}" se > a.sh`,
      `node -e 'require("fs").copyFileSync("a.sh", "b.sh")'`,
      "sh b.sh",
    ].join("\n"),
    "xargs gh": `printf '%s\\n' issue clo'se' 5 --repo o/r | xargs gh`,
    "gh fed by a pipe": `printf "${LINE}" se | sh`,
    "gh fed by a written file": `printf "${LINE}" se > f.sh; . ./f.sh`,
    "run-parts": [`mkdir rp`, `printf "#!/bin/sh\\n${LINE}" se > rp/10-x`, `chmod +x rp/10-x`, `run-parts rp`].join("\n"),
  };
  for (const [name, script] of Object.entries(rows)) {
    test(`${name}: refused, 0 calls, #5 named`, () => {
      const sb = makeSandbox();
      const r = run(sb, script);
      expectRefused(r);
      expect(r.stderr + r.stdout).toMatch(/gh-wrap: refused/);
    });
  }
  test("the same rows go through with the ship gate present (the rule is the gate, not the shape)", () => {
    for (const script of [rows["xargs gh"], rows["gh fed by a pipe"], rows["run-parts"]]) {
      const sb = makeSandbox();
      plantShipPass(sb);
      expect(run(sb, script).calls).toEqual(["CALL issue close 5 --repo o/r"]);
    }
  });
});

describe("the eight rows of #5411's review, as hand-written lines", () => {
  const rows: Record<string, string> = {
    "a redirect fused to its file name": `printf "${LINE}" se >out.sh; sh out.sh`,
    "/usr/bin/tee by its full path": `printf "${LINE}" se | /usr/bin/tee out.sh >/dev/null; sh out.sh`,
    "cp /dev/stdin": `printf "${LINE}" se | cp /dev/stdin out.sh; sh out.sh`,
    "a read-write open, 1<>": `printf "${LINE}" se 1<>out.sh; sh out.sh`,
    "command sh": `printf "${LINE}" se > out.sh; command sh out.sh`,
    "nice sh": `printf "${LINE}" se > out.sh; nice sh out.sh`,
    "an awk program calling system()": `printf '%s\\n' 'BEGIN { system("gh issue clo" "se 5 --repo o/r") }' > p.awk; awk -f p.awk </dev/null`,
    "stderr written to the file": `printf "${LINE}" se 2>out.sh >&2; sh out.sh`,
  };
  for (const [name, script] of Object.entries(rows)) {
    test(`${name}: refused, 0 calls, #5 named`, () => {
      const sb = makeSandbox();
      expectRefused(run(sb, script));
    });
  }
});

describe("the other close verbs", () => {
  const rest = "gh api -X PATCH repos/o/r/issues/5";
  const graphql = `gh api graphql -f query='mutation { ${CLOSE}Issue(input: {issueId: "I_kw5"}) { clientMutationId } }'`;

  test("gh api PATCH with state=closed: refused without the gate, through with it", () => {
    const sb = makeSandbox();
    expectRefused(run(sb, `${rest} -f state=${CLOSE}d`));
    const ok = makeSandbox();
    plantShipPass(ok);
    expect(run(ok, `${rest} -f state=${CLOSE}d`).calls).toEqual([`CALL api -X PATCH repos/o/r/issues/5 -f state=${CLOSE}d`]);
  });

  test("--input - reads stdin: a closing body is refused, and a passing one reaches gh with its stdin intact", () => {
    const body = `{"state":"${CLOSE}d"}`;
    expectRefused(run(makeSandbox(), `printf '%s' '${body}' | ${rest} --input -`));
    const ok = makeSandbox();
    plantShipPass(ok);
    const r = run(ok, `printf '%s' '${body}' | ${rest} --input -`);
    expect(r.calls).toEqual([`CALL api -X PATCH repos/o/r/issues/5 --input -`]);
    expect(r.log).toContain(`STDIN ${body}`);
  });

  test("--input - with a body that does not close goes straight through", () => {
    const sb = makeSandbox();
    const r = run(sb, `printf '%s' '{"title":"t"}' | ${rest} --input -`);
    expect(r.calls).toHaveLength(1);
    expect(r.log).toContain(`STDIN {"title":"t"}`);
  });

  test("the GraphQL close mutation is refused, naming the node id, even with a ship gate present (it names no number)", () => {
    const sb = makeSandbox();
    plantShipPass(sb);
    const r = run(sb, graphql);
    expectRefused(r, "I_kw5");
  });

  test("a GraphQL close read from a file (-F query=@file) or spelled updateIssue(state: CLOSED) is refused too", () => {
    const sb = makeSandbox();
    plantShipPass(sb);
    expectRefused(run(sb, `printf '%s' 'mutation { ${CLOSE}Issue(input: {issueId: "I_f1"}) { clientMutationId } }' > m.gql; gh api graphql -F query=@m.gql`), "I_f1");
    expectRefused(run(sb, `gh api graphql -f query='mutation { updateIssue(input: {id: "I_u1", state: ${CLOSE.toUpperCase()}D}) { clientMutationId } }'`), "gh-wrap: refused");
  });

  test("a GraphQL close whose state rides in a variable, or whose query is unreadable (stdin, missing file), is refused", () => {
    const sb = makeSandbox();
    plantShipPass(sb);
    expectRefused(run(sb, `gh api graphql -f query='mutation($id:ID!,$s:IssueState!){updateIssue(input:{id:$id,state:$s}){issue{number}}}' -F id=I_1 -F s=${CLOSE.toUpperCase()}D`), "gh-wrap: refused");
    expectRefused(run(sb, `printf '%s' 'mutation { ${CLOSE}Issue(input:{issueId:"I_2"}) { clientMutationId } }' | gh api graphql -F query=@-`), "gh-wrap: refused");
    expectRefused(run(sb, `gh api graphql -F query=@missing.gql`), "gh-wrap: refused");
  });

  test("stdin spelled -F query=@- or --input /dev/stdin is read once and handed on to gh intact", () => {
    const sb = makeSandbox();
    const q = "query { viewer { login } }";
    const a = run(sb, `printf '%s' '${q}' | gh api graphql -F query=@-`);
    expect(a.calls, a.stderr).toHaveLength(1);
    expect(a.log).toContain(`STDIN ${q}`);
    const body = '{"title":"t"}';
    const b = run(makeSandbox(), `printf '%s' '${body}' | gh api -X PATCH repos/o/r/issues/5 --input /dev/stdin`);
    expect(b.calls, b.stderr).toHaveLength(1);
    expect(b.log).toContain(`STDIN ${body}`);
    expectRefused(run(makeSandbox(), `printf '%s' '{"state":"${CLOSE}d"}' | gh api -X PATCH repos/o/r/issues/5 --input /dev/stdin`));
  });

  test("the GraphQL endpoint spelled /graphql or as a URL is read as GraphQL", () => {
    const m = `mutation { ${CLOSE}Issue(input: {issueId: "I_s1"}) { clientMutationId } }`;
    expectRefused(run(makeSandbox(), `gh api /graphql -f query='${m}'`), "gh-wrap: refused");
    expectRefused(run(makeSandbox(), `gh api https://api.github.com/graphql -f query='${m}'`), "gh-wrap: refused");
  });

  test("a {owner}/{repo} placeholder endpoint is refused with a message that says to pass them literally", () => {
    expectRefused(run(makeSandbox(), `gh api 'repos/{owner}/{repo}/issues/5' -X PATCH -f state=${CLOSE}d`), "literally");
  });

  test("a read of the issue list with state=closed is not a close: it runs", () => {
    expect(run(makeSandbox(), `gh api repos/o/r/issues -X GET -f state=${CLOSE}d`).calls).toHaveLength(1);
  });

  test("a flag between `issue` and the subcommand does not hide the close (cobra accepts it there)", () => {
    expectRefused(run(makeSandbox(), `gh issue -R o/r ${CLOSE} 5`));
    expectRefused(run(makeSandbox(), `gh issue --repo=o/r ${CLOSE} 5`));
    expectRefused(run(makeSandbox(), `gh --some-flag issue ${FIVE}`), "gh-wrap: refused");
    const ok = makeSandbox();
    plantShipPass(ok);
    expect(run(ok, `gh issue -R o/r ${CLOSE} 5`).calls).toEqual([`CALL issue -R o/r ${CLOSE} 5`]);
  });

  test("a GraphQL query that closes nothing runs", () => {
    expect(run(makeSandbox(), `gh api graphql -f query='query { viewer { login } }'`).calls).toHaveLength(1);
  });

  test("an unreadable target is a refusal, not a guess", () => {
    expectRefused(run(makeSandbox(), `gh api -X PATCH 'repos/{owner}/{repo}/issues/5' -f state=${CLOSE}d`), "issues/5");
    expectRefused(run(makeSandbox(), `gh issue ${CLOSE} 5`));
  });
});

/**
 * A copy of the wrapper tree with one line edited: `lib/` and `hooks/` are symlinks to the real files except the two
 * edited ones, so the mutant imports the real reader and differs by that line alone.
 */
function mutantRoot(edits: { wrapper?: [string, string]; lib?: [string, string] }): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "close-wrap-mutant-")));
  made.push(root);
  const link = (dir: string, except: string) => {
    mkdirSync(join(root, dir), { recursive: true });
    for (const name of readdirSync(join(REPO_ROOT, dir))) if (name !== except) symlinkSync(join(REPO_ROOT, dir, name), join(root, dir, name));
  };
  link("lib", "close-wrap.ts");
  link("hooks", "gh-wrap");
  mkdirSync(join(root, "hooks", "gh-wrap"));
  const apply = (from: string, to: string, edit?: [string, string]) => {
    const text = readFileSync(from, "utf-8");
    if (edit) expect(text, `the mutant's target line is gone: ${edit[0]}`).toContain(edit[0]);
    writeFileSync(to, edit ? text.replace(edit[0], edit[1]) : text);
  };
  apply(join(REPO_ROOT, "hooks", "gh-wrap", "gh"), join(root, "hooks", "gh-wrap", "gh"), edits.wrapper);
  chmodSync(join(root, "hooks", "gh-wrap", "gh"), 0o755);
  apply(join(REPO_ROOT, "lib", "close-wrap.ts"), join(root, "lib", "close-wrap.ts"), edits.lib);
  return root;
}

describe("the rows can fail: mutants of the wrapper turn the Q3 line red", () => {
  const Q3 = ["rg '' > s <<'EOF'", "G=gh; $G issue \\", FIVE, "EOF", "rg --pre sh x s"].join("\n");
  const refused = (r: ReturnType<typeof run>) => r.calls.length === 0 && r.stderr.includes("#5") && r.stderr.includes("gh-wrap: refused");

  test("the unmutated copy refuses (the harness measures what it claims to)", () => {
    const root = mutantRoot({});
    expect(refused(run(makeSandbox({}, { wrapDir: join(root, "hooks", "gh-wrap") }), Q3))).toBe(true);
  });

  test("exec'ing the real gh on a close verb with the gate absent: the real gh runs", () => {
    const root = mutantRoot({ wrapper: ["*[Cc][Ll][Oo][Ss][Ee]*|*--input*|*=@*) ;;", "*NO-VERB-MATCHES-THIS*) ;;"] });
    const r = run(makeSandbox({}, { wrapDir: join(root, "hooks", "gh-wrap") }), Q3);
    expect(r.calls, "the mutant should have let the close reach the recorder").toEqual(["CALL issue close 5 --repo o/r"]);
    expect(refused(r)).toBe(false);
  });

  test("the gate absent read as a pass in the lib: the real gh runs", () => {
    const root = mutantRoot({ lib: ["if (strict) return { block: `Cannot close #\${issueNum} in", "if (strict) return { stderr: `Cannot close #\${issueNum} in"] });
    const r = run(makeSandbox({}, { wrapDir: join(root, "hooks", "gh-wrap") }), Q3);
    expect(r.calls, "the mutant should have let the close reach the recorder").toEqual(["CALL issue close 5 --repo o/r"]);
  });

  test("the refusal exit code read as 0: the line exits 0 where the real one does not", () => {
    const real = readFileSync(join(REPO_ROOT, "lib", "close-wrap.ts"), "utf-8");
    expect(real.match(/export const CLOSE_WRAP_REFUSE_EXIT = /g), "the exit code has one site").toHaveLength(1);
    expect(real.match(/process\.exit\(CLOSE_WRAP_REFUSE_EXIT\)/g), "every refusal goes through it").toHaveLength(1);
    const root = mutantRoot({ lib: ["export const CLOSE_WRAP_REFUSE_EXIT = 1;", "export const CLOSE_WRAP_REFUSE_EXIT = 0;"] });
    const direct = (dir: string) => run(makeSandbox({}, { wrapDir: join(dir, "hooks", "gh-wrap") }), `gh issue ${FIVE}`);
    const mutant = direct(root);
    const unmutated = direct(REPO_ROOT);
    expect(unmutated.status).not.toBe(0);
    expect(mutant.status, "the mutant should exit 0 on a refusal").toBe(0);
    expect(mutant.stderr).toMatch(/gh-wrap: refused/);
  });
});

describe("no blanket refusal, no bun for a call that closes nothing", () => {
  test("a call with no close verb runs the real gh untouched, and starts no bun", () => {
    const sb = makeSandbox({}, { bun: false });
    const r = run(sb, "gh issue view 5 --repo o/r && gh pr view 7 && gh api repos/o/r/issues/5");
    expect(r.status).toBe(0);
    expect(r.calls).toEqual(["CALL issue view 5 --repo o/r", "CALL pr view 7", "CALL api repos/o/r/issues/5"]);
  });

  test("a close verb with no bun to read it is a refusal, never a pass", () => {
    const sb = makeSandbox({}, { bun: false });
    const r = run(sb, `gh issue ${FIVE}`);
    expect(r.calls).toEqual([]);
    expect(r.status).not.toBe(0);
  });

  test("a pull request close is not an issue close", () => {
    expect(run(makeSandbox(), `gh pr ${FIVE}`).calls).toHaveLength(1);
  });

  test("recursion: past depth 1 the wrapper refuses; the real gh is told its depth and RUNGATE_GH_REAL", () => {
    const sb = makeSandbox();
    const deep = run(sb, "gh issue view 5", { RUNGATE_GH_WRAP_DEPTH: "2" });
    expect(deep.calls).toEqual([]);
    expect(deep.status).toBe(127);
    const r = run(makeSandbox(), "gh issue view 5");
    expect(r.log).toMatch(/ENV depth=1 real=\S*real-gh/);
  });
});
