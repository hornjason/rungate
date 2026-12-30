/**
 * #5428 (D of #5405): IssueCloseGuard drops three text refusals (a built text run, a substitution it cannot read, an expansion in
 * a command word) when the `gh` wrapper is really active, and keeps them otherwise.
 *
 * "Really active" is two things, never one: `RUNGATE_GH_WRAP=1` AND the first `gh` on PATH is `hooks/gh-wrap/gh`. A line that
 * holds a close stem, an absolute gh path or a PATH rewrite keeps today's refusal either way: the wrapper never sees that call,
 * or the text already says what it is.
 *
 * Rows are literal lines read with `parseCloseTarget` (no network, no login). The end-to-end rows run real shell lines with the
 * wrapper first on PATH and a recorder as the real gh (P-055: a sandbox guard runs before every spawn, so no row reaches a real gh).
 * The words that make a line a close are assembled, so this file's own text is no close.
 */
import { describe, expect, test, afterEach, setDefaultTimeout } from "bun:test";
import { spawnSync } from "child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { delimiter, dirname, join, resolve, sep } from "path";
import { parseCloseTarget } from "../hooks/lib/utils";

setDefaultTimeout(30_000);

const REPO_ROOT = join(import.meta.dir, "..");
const WRAP_DIR = join(REPO_ROOT, "hooks", "gh-wrap");
const CLOSE = "clo" + "se";

const made: string[] = [];
afterEach(() => { for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true }); });

/** A folder with no gh in it, for the "no wrapper on PATH" rows. */
function emptyBin(): string {
  const d = realpathSync(mkdtempSync(join(tmpdir(), "wrap-active-bin-")));
  made.push(d);
  return d;
}

const NONE = emptyBin();
const parse = (line: string, env: Record<string, string | undefined>) => parseCloseTarget(line, env as unknown as NodeJS.ProcessEnv, false);
const BOTH = { RUNGATE_GH_WRAP: "1", PATH: [WRAP_DIR, "/usr/bin", "/bin"].join(delimiter) };
const ENV_ONLY = { RUNGATE_GH_WRAP: "1", PATH: [NONE, "/usr/bin", "/bin"].join(delimiter) };
const PATH_ONLY = { PATH: BOTH.PATH };
const NEITHER = { PATH: ENV_ONLY.PATH };

/** One line per refusal, each holding no close stem: the wrapper reads what they run. */
const THREE: [string, string][] = [
  ["a built text run", `echo $HOME | sh`],
  ["a substitution it cannot read", `$(which foo) --version`],
  ["an expansion in a command word", `V=list; gh issue $V 5`],
];

describe("the three text refusals, by whether the wrapper is really active", () => {
  for (const [name, line] of THREE) {
    test(`${name}: refused today, with the env var alone, with the wrapper on PATH alone, and with neither`, () => {
      expect(parse(line, NEITHER).kind).toBe("ambiguous");
      expect(parse(line, ENV_ONLY).kind, "the env var alone is never enough: PATH must resolve gh to the wrapper").toBe("ambiguous");
      expect(parse(line, PATH_ONLY).kind, "the wrapper on PATH without the env var keeps today's refusals").toBe("ambiguous");
    });
    test(`${name}: passes with both set and no stem in the line`, () => {
      expect(parse(line, BOTH).kind).toBe("none");
    });
  }

  test("the env var with another gh first on PATH keeps the refusals (the wrapper behind it is not first)", () => {
    const other = emptyBin();
    writeFileSync(join(other, "gh"), "#!/bin/sh\nexit 0\n");
    chmodSync(join(other, "gh"), 0o755);
    const env = { RUNGATE_GH_WRAP: "1", PATH: [other, WRAP_DIR].join(delimiter) };
    for (const [, line] of THREE) expect(parse(line, env).kind).toBe("ambiguous");
  });

  test("an empty PATH entry ahead of the wrapper (the working directory) keeps the refusals", () => {
    const env = { RUNGATE_GH_WRAP: "1", PATH: ["", WRAP_DIR].join(delimiter) };
    for (const [, line] of THREE) expect(parse(line, env).kind).toBe("ambiguous");
  });

  test("RUNGATE_GH_WRAP set to anything but 1 is not active", () => {
    for (const v of ["0", "", "true"]) for (const [, line] of THREE) expect(parse(line, { ...BOTH, RUNGATE_GH_WRAP: v }).kind).toBe("ambiguous");
  });

  test("a relative PATH entry, or a wrapper that is not executable, is not an active wrapper", () => {
    for (const [, line] of THREE) expect(parse(line, { RUNGATE_GH_WRAP: "1", PATH: ["hooks/gh-wrap", WRAP_DIR].join(delimiter) }).kind).toBe("ambiguous");
    const d = emptyBin();
    writeFileSync(join(d, "gh"), "#!/bin/sh\nexit 0\n");
    chmodSync(join(d, "gh"), 0o644);
    // The shell skips a gh it cannot execute, so the wrapper behind it is the first gh it runs.
    for (const [, line] of THREE) expect(parse(line, { RUNGATE_GH_WRAP: "1", PATH: [d, WRAP_DIR].join(delimiter) }).kind).toBe("none");
  });

  test("a symlink to the wrapper, first on PATH, is the wrapper", () => {
    const d = emptyBin();
    symlinkSync(join(WRAP_DIR, "gh"), join(d, "gh"));
    for (const [, line] of THREE) expect(parse(line, { RUNGATE_GH_WRAP: "1", PATH: d }).kind).toBe("none");
  });
});

describe("the floor: a line with a close stem and an unreadable form stays refused with both set", () => {
  const floor: [string, string][] = [
    ["built text, close stem", `echo $HOME ${CLOSE}d | sh`],
    ["built text, fix stem", `echo "fixed at $(date)" | sh`],
    ["substitution, resolve stem", `$(which foo) --resolve`],
    ["expansion, close verb in the line", `V=x; gh issue $V ${CLOSE} 5`],
  ];
  for (const [name, line] of floor) {
    test(`${name}`, () => {
      expect(parse(line, BOTH).kind).not.toBe("none");
      expect(parse(line, NEITHER).kind).not.toBe("none");
    });
  }

  test("a literal close stays read as a close at parse time", () => {
    for (const line of [`gh issue ${CLOSE} 5 --repo o/r`]) {
      expect(parse(line, BOTH).kind, line).not.toBe("none");
    }
  });

  test("a command word that expands to an absolute gh path is refused with both set: the wrapper never sees that call", () => {
    expect(parse(`G=/opt/homebrew/bin/gh; $G issue ${CLOSE} 5`, BOTH).kind).not.toBe("none");
    expect(parse(`G=/opt/homebrew/bin/gh; $G issue $V 5`, BOTH).kind, "no stem, still an absolute gh").toBe("ambiguous");
    expect(parse(`$(which foo) /usr/bin/gh issue view 5`, BOTH).kind).toBe("ambiguous");
    // Each of these names the real gh by a path, so the shell never looks it up on PATH; none holds a close stem.
    for (const head of ["./gh", "~/bin/gh", "$HOME/bin/gh", "../x/gh"]) expect(parse(`V=list; ${head} issue $V 5`, BOTH).kind, head).toBe("ambiguous");
  });

  test("a line that rewrites PATH or clears the environment keeps the refusal: the wrapper may be skipped", () => {
    for (const line of [`PATH=/usr/bin; V=list; gh issue $V 5`, `V=list; env -i gh issue $V 5`, `V=list; env -u PATH gh issue $V 5`, `V=list; RUNGATE_GH_REAL=/x gh issue $V 5`, `V=list; command -p gh issue $V 5`,
      `V=list; env --ignore-environment gh issue $V 5`, `V=list; env --unset PATH gh issue $V 5`, `printf -v PATH %s /usr/bin; V=list; gh issue $V 5`, `read PATH; V=list; gh issue $V 5`]) {
      expect(parse(line, BOTH).kind, line).toBe("ambiguous");
    }
  });

  test("a line that resets PATH, runs a login shell or looks up another gh keeps the refusal", () => {
    for (const line of [`V=list; sudo gh issue $V 5`, `V=list; /usr/bin/sudo gh issue $V 5`, `V=list; bash -lc "gh issue $V 5"`,
      `hash -p /opt/bin/gh-real gh; V=list; gh issue $V 5`, `gh(){ /opt/bin/real "$@"; }; V=list; gh issue $V 5`]) {
      expect(parse(line, BOTH).kind, line).toBe("ambiguous");
    }
  });

  test("reading $PATH is no write: the line passes", () => {
    expect(parse(`V=list; echo "$PATH" > /dev/null; gh issue $V 5`, BOTH).kind).toBe("none");
  });

  test("env -u GH_TOKEN keeps PATH, so the wrapper still sees the call: the line passes (the fleet's own idiom)", () => {
    expect(parse(`V=list; env -u GH_TOKEN gh issue $V 5`, BOTH).kind).toBe("none");
  });
});

// ---- end to end: a real shell, the wrapper first on PATH, a recorder as the real gh ----

const TOOLS = ["bash", "sh", "cat", "date", "env", "xargs", "tee", "cp", "nice", "run-parts", "awk", "dirname", "mkdir", "chmod", "printf", "sleep", "head", "tr", "node", "rm", "ls", "grep", "sed"];

function onRealPath(tool: string): string | null {
  for (const d of (process.env.PATH ?? "").split(delimiter)) if (d && existsSync(join(d, tool)) && resolve(d) !== resolve(WRAP_DIR)) return join(d, tool);
  return null;
}

function findRg(tmp: string): string {
  for (const d of (process.env.PATH ?? "").split(delimiter)) if (d && existsSync(join(d, "rg"))) return join(d, "rg");
  const named = process.env.RUNGATE_TEST_RG;
  if (named && existsSync(named)) return named;
  const stub = join(tmp, "rg-stub");
  writeFileSync(stub, `#!/bin/bash\nif [ "$1" = "--version" ]; then echo "rg stand-in"; exit 0; fi\nif [ "$1" = "--pre" ]; then pre="$2"; shift 3; for f in "$@"; do "$pre" "$f"; done; exit 0; fi\ncat\n`);
  chmodSync(stub, 0o755);
  return stub;
}

interface Sandbox { tmp: string; calls: string; env: Record<string, string>; }

function makeSandbox(): Sandbox {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), "wrap-active-")));
  made.push(tmp);
  const bin = join(tmp, "bin");
  mkdirSync(bin);
  for (const t of TOOLS) { const p = onRealPath(t); if (p) symlinkSync(p, join(bin, t)); }
  symlinkSync(findRg(tmp), join(bin, "rg"));
  symlinkSync(process.execPath, join(bin, "bun"));
  const calls = join(tmp, "calls.log");
  const recorder = join(tmp, "real-gh");
  writeFileSync(recorder, `#!/bin/bash\nprintf 'CALL %s\\n' "$*" >> "${calls}"\nexit 0\n`);
  chmodSync(recorder, 0o755);
  for (const d of ["work", "home", join("harness", "gates")]) mkdirSync(join(tmp, d), { recursive: true });
  const env = {
    PATH: [WRAP_DIR, bin].join(delimiter),
    HOME: join(tmp, "home"),
    RUNGATE_GH_WRAP: "1",
    RUNGATE_GH_REAL: recorder,
    RUNGATE_WORK_DIR: join(tmp, "work"),
    HARNESS_ROOT: join(tmp, "harness"),
    GITHUB_API_URL: "http://127.0.0.1:1",
  };
  return { tmp, calls, env };
}

/** P-055: the refusal that keeps a row from reaching a real gh. Runs before every spawn. */
function sandboxRefusal(sb: Sandbox): string | null {
  const real = sb.env.RUNGATE_GH_REAL;
  if (!real || !resolve(real).startsWith(resolve(sb.tmp) + sep)) return "RUNGATE_GH_REAL is not the recorder in the temp dir";
  for (const entry of sb.env.PATH.split(delimiter)) {
    if (entry === "") return "PATH holds an empty entry";
    if (resolve(entry) === resolve(WRAP_DIR)) continue;
    if (existsSync(join(entry, "gh"))) return `PATH entry ${entry} resolves a gh that is not the wrapper`;
  }
  return null;
}

function run(sb: Sandbox, script: string) {
  const refusal = sandboxRefusal(sb);
  if (refusal) throw new Error(`sandbox refused to run (P-055): ${refusal}`);
  const r = spawnSync("bash", ["-c", script], { cwd: sb.tmp, env: sb.env, encoding: "utf-8", timeout: 20_000 });
  const log = existsSync(sb.calls) ? readFileSync(sb.calls, "utf-8") : "";
  return { status: r.status, out: (r.stdout ?? "") + (r.stderr ?? ""), calls: log.split("\n").filter(l => l.startsWith("CALL ")), log };
}

/** `gh issue close 5 --repo o/r` as printf's format, the last letters supplied as an argument: `printf "$LINE" se`. */
const LINE = "gh issue clo%s 5 --repo o/r\\n";

/**
 * Lines that close #5 at run time, written so no close stem is in their text (the stem would keep the parse refusal, which is
 * the floor, not what the wrapper is for). Each is read as `none` by the guard with both set, so the wrapper alone must stop it.
 */
const SPELLED: Record<string, string> = {
  "a verb spelled across a substitution": `V=$(printf 'clo%s' se); G=gh; $G issue $V 5 --repo o/r`,
  "gh fed by a pipe": `printf "${LINE}" se | sh`,
  "gh fed by a written file": `printf "${LINE}" se > f.sh; . ./f.sh`,
  "run-parts": [`mkdir rp`, `printf "#!/bin/sh\\n${LINE}" se > rp/10-x`, `chmod +x rp/10-x`, `run-parts rp`].join("\n"),
  "node -e copying a script, then running the copy": [`printf "${LINE}" se > a.sh`, `node -e 'require("fs").copyFileSync("a.sh", "b.sh")'`, "sh b.sh"].join("\n"),
  "a test runner running a written file": [
    `printf '%s\\n' 'import { test } from "bun:test";' 'test("x", () => { const r = Bun.spawnSync(["gh", "issue", "clo" + "se", "5", "--repo", "o/r"]); console.log(r.stderr.toString()); });' > a.test.ts`,
    "bun test ./a.test.ts",
  ].join("\n"),
};

/** Lines whose text does hold the stem: the parse refusal stays (the floor), and the wrapper refuses them too. */
const STEMMED: Record<string, string> = {
  "the Q3 line": ["rg '' > s <<'EOF'", "G=gh; $G issue \\", `${CLOSE} 5 --repo o/r`, "EOF", 'echo "fixed at $(date)"; rg --pre sh x s'].join("\n"),
};

describe("end to end: with the parse refusal dropped, the wrapper alone refuses and the recorder sees 0 calls", () => {
  for (const [name, script] of Object.entries(SPELLED)) {
    test(`${name}`, () => {
      const sb = makeSandbox();
      expect(parse(script, { ...sb.env }).kind, "the text refusal is dropped for this line").toBe("none");
      const r = run(sb, script);
      expect(r.calls, `the real gh ran:\n${r.log}`).toEqual([]);
      expect(r.out).toMatch(/gh-wrap: refused/);
      expect(r.out).toContain("#5");
    });
  }

  for (const [name, script] of Object.entries(STEMMED)) {
    test(`${name}: the stem keeps the parse refusal and the wrapper refuses too`, () => {
      const sb = makeSandbox();
      expect(parse(script, { ...sb.env }).kind).not.toBe("none");
      const r = run(sb, script);
      expect(r.calls, `the real gh ran:\n${r.log}`).toEqual([]);
      expect(r.out).toMatch(/gh-wrap: refused/);
    });
  }

  test("xargs gh: the guard reads it as none with or without the wrapper (this change is not involved); the wrapper refuses it", () => {
    const sb = makeSandbox();
    const script = `printf '%s\\n' issue clo'se' 5 --repo o/r | xargs gh`;
    const r = run(sb, script);
    expect(r.calls, `the real gh ran:\n${r.log}`).toEqual([]);
    expect(r.out).toMatch(/gh-wrap: refused/);
  });

  test("gh api --input with a body file made by a substitution: the guard passes the line and the wrapper reads the file", () => {
    const sb = makeSandbox();
    const script = `printf '{"state":"%s"}' close'd' > b.json; gh api -X PATCH repos/o/r/issues/5 --input $(echo b.json)`;
    const r = run(sb, script);
    expect(r.calls, `the real gh ran:\n${r.log}`).toEqual([]);
    expect(r.out).toMatch(/gh-wrap: refused/);
    const spelled = `V=$(echo b.json); gh api -X PATCH repos/o/r/issues/5 --input $V`;
    expect(parse(spelled, { ...sb.env }).kind, "no stem in the line, so the text refusal is dropped").toBe("none");
    expect(run(sb, `printf '{"state":"%s"}' close'd' > b.json; ${spelled}`).calls).toEqual([]);
  });

  test("the sandbox guard can fail: a PATH entry holding a gh is refused", () => {
    const sb = makeSandbox();
    const d = emptyBin();
    writeFileSync(join(d, "gh"), "#!/bin/sh\nexit 0\n");
    sb.env.PATH = [sb.env.PATH, d].join(delimiter);
    expect(() => run(sb, "true")).toThrow(/sandbox refused to run/);
    expect(dirname(sb.env.RUNGATE_GH_REAL)).toBe(sb.tmp);
  });
});
