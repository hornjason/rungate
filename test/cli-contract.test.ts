/**
 * Covers SC-808, SC-809, SC-810, SC-811 (AGENTS-MD-TEMPLATE-SPEC.md).
 *
 * #363 — `AGENTS.md` published `bunx rungate create-spec` to every scaffolded
 * project while `package.json` declared no `bin`. Three things have to agree
 * and only one of them is code:
 *
 *   1. `bin/rungate.ts` can run the command
 *   2. `package.json`'s `files` ships the script it runs
 *   3. the AGENTS.md generator publishes the command to a consumer
 *
 * All three were wrong at once, each hiding behind the next: no `bin`, so
 * nobody got far enough to notice that `scripts/create-spec.ts` was not in
 * `files` either.
 *
 * The issue warned about the vacuous version of this test by name — asserting
 * the table *contains* the text passes over the exact defect. So every
 * command is RUN, and the `files` membership is checked against the real
 * manifest rather than against a list restated here.
 */
import { describe, expect, test } from "bun:test";
import { spawnSync } from "child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { rehearsalNotice, REHEARSAL_SENTENCE, type Rehearsal } from "../lib/scaffold/rehearsal";
import {
  CLI_COMMANDS,
  bunxInvocations,
  helpText,
  publishedCommands,
  runCommandScript,
  UNKNOWN_COMMAND_EXIT,
} from "../lib/cli-commands";
import { INCOMPLETE_INSTALL_EXIT } from "../lib/install-integrity";
import { generateAgentsMd } from "../lib/generators/agents-md";
import { stripJsComments } from "../lib/strip-js-comments";

const ROOT = join(import.meta.dir, "..");
const PKG = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf-8"));

/** `files` entries may be directories; `bin/` covers `bin/rungate.ts`. */
function shippedBy(files: string[], path: string): boolean {
  return files.some(f => (f.endsWith("/") ? path.startsWith(f) : f === path));
}

describe("#363 SC-808: the package declares the bin its docs depend on", () => {
  test("package.json has a bin named rungate", () => {
    expect(PKG.bin, "no bin — `bunx rungate <cmd>` cannot work").toBeDefined();
    expect(PKG.bin.rungate).toBe("bin/rungate.ts");
  });

  test("the bin file exists and is shipped", () => {
    expect(existsSync(join(ROOT, PKG.bin.rungate))).toBe(true);
    expect(
      shippedBy(PKG.files, PKG.bin.rungate),
      `files does not ship ${PKG.bin.rungate} — installing consumers get a broken bin`,
    ).toBe(true);
  });
});

describe("#363 SC-809: every registered command's script is shipped", () => {
  test.each(Object.entries(CLI_COMMANDS))("%s", (name, cmd) => {
    expect(existsSync(join(ROOT, cmd.script)), `${name} -> ${cmd.script} missing`).toBe(true);
    expect(
      shippedBy(PKG.files, cmd.script),
      `${name} dispatches to ${cmd.script}, which package.json's "files" does not ship — ` +
        `the command would exist in the registry and fail on an installed copy. ` +
        `This is the second half of #363: create-spec and create-sc were both in this state.`,
    ).toBe(true);
  });

  test("the registry is not empty", () => {
    // A positive control. Every case above is vacuously true over an empty
    // registry, and `test.each([])` reports zero failures, not zero tests.
    expect(publishedCommands().length).toBeGreaterThanOrEqual(8);
  });
});

describe("#363 SC-810: every documented bunx command actually runs", () => {
  /**
   * Run the real bin, in a SCRATCH cwd.
   *
   * Not `cwd: ROOT`, and the reason is a mutation result rather than
   * caution. Breaking the argv rewrite — mutation 3 — makes `create-spec`
   * receive its own subcommand name as a title, and it writes
   * `specs/CREATE-SPEC-SPEC.md` into whatever directory it is run from. The
   * first version of this file ran from the repo root and left exactly that
   * file behind, which then failed four unrelated doc-hygiene checks. A test
   * for a dispatcher must not be able to edit the repository it is testing.
   */
  function runCli(args: string[]) {
    const scratch = mkdtempSync(join(tmpdir(), "rungate-cli-"));
    try {
      return spawnSync("bun", [join(ROOT, "bin", "rungate.ts"), ...args], {
        encoding: "utf-8",
        cwd: scratch,
        timeout: 60_000,
      });
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }

  test("--help lists every registered command", () => {
    const r = runCli(["--help"]);
    expect(r.status).toBe(0);
    for (const name of publishedCommands()) expect(r.stdout).toContain(name);
  });

  test("an unknown command fails loudly rather than doing nothing", () => {
    const r = runCli(["no-such-command"]);
    // #2676: with a status of its own, so a workflow can tell a command the
    // pinned package lacks from a refusal or a broken install without reading
    // the sentence. The sentence is unchanged; the threads step still matches it.
    expect(r.status).toBe(UNKNOWN_COMMAND_EXIT);
    expect(r.stderr).toContain(`rungate: unknown command "no-such-command"`);
  });

  test("#2676: an unknown command's status is its own, not a refusal's or a broken install's", () => {
    expect(UNKNOWN_COMMAND_EXIT).not.toBe(0);
    expect(UNKNOWN_COMMAND_EXIT, "1 is what every refusal exits").not.toBe(1);
    expect(UNKNOWN_COMMAND_EXIT, "a broken install exits this").not.toBe(INCOMPLETE_INSTALL_EXIT);
    // Not 2 either: commands exit 2 for their OWN bad arguments (ci-reading,
    // intake, ai-review-merge-drafts). An older version that has a command but
    // not a flag would then read the same as one that has no such command,
    // which is the distinction this status exists to draw (#2677 round 1).
    expect(UNKNOWN_COMMAND_EXIT, "commands exit 2 for their own bad arguments").not.toBe(2);
  });

  // #2677 round 1. The registry is an object literal, so a bare lookup finds
  // what every object inherits: `rungate constructor` read the Object
  // function, skipped the unknown-command branch and crashed with exit 1.
  test("#2676: a name an object inherits is an unknown command too, with its own status", () => {
    for (const name of ["constructor", "__proto__", "toString", "hasOwnProperty", "valueOf"]) {
      const r = runCli([name]);
      expect(r.status, `rungate ${name} did not exit as an unknown command:\n${r.stderr}`).toBe(UNKNOWN_COMMAND_EXIT);
      expect(r.stderr).toContain(`rungate: unknown command "${name}"`);
    }
  });

  test("a registered command dispatches — the script RUNS, not merely resolves", () => {
    // `create-sc --list` prints the pattern registry and exits 0. Chosen
    // because it has an observable, side-effect-free output: a dispatcher
    // that imported the module and never reached its top-level code would
    // also exit 0, and this is what tells the two apart.
    const r = runCli(["create-sc", "--list"]);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("file-exists");
  });

  test("a command that writes files writes into the CALLER's project", () => {
    // The #363 defect one layer in. create-spec's root defaults to
    // `join(import.meta.dir, "..")` — its own package — so without the
    // dispatcher supplying --project-root, `bunx rungate create-spec` writes
    // `node_modules/rungate/specs/TITLE-SPEC.md`, prints "Created
    // specs/TITLE-SPEC.md", and exits 0. Success reported, consumer's
    // project untouched, installed package quietly modified.
    const scratch = mkdtempSync(join(tmpdir(), "rungate-consumer-"));
    try {
      const r = spawnSync("bun", [join(ROOT, "bin", "rungate.ts"), "create-spec", "Widget Sync"], {
        encoding: "utf-8",
        cwd: scratch,
        timeout: 60_000,
      });
      const here = existsSync(join(scratch, "specs", "WIDGET-SYNC-SPEC.md"));
      const leaked = existsSync(join(ROOT, "specs", "WIDGET-SYNC-SPEC.md"));
      // Read both, then clean up, THEN assert. A mutation that breaks the
      // flag writes into this repo's specs/, and a leaked spec file fails
      // four unrelated doc-hygiene checks on every later run — so the
      // mutation would leave the suite red after being reverted, which is
      // indistinguishable from the revert not working.
      rmSync(join(ROOT, "specs", "WIDGET-SYNC-SPEC.md"), { force: true });
      expect(r.status, r.stderr).toBe(0);
      expect(here, "the spec was not written into the caller's project").toBe(true);
      expect(
        leaked,
        "the command wrote into the rungate package instead of the caller's project",
      ).toBe(false);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  test("every invocation announces the version it is actually running", () => {
    // The reading a CI log cannot otherwise take. `bunx rungate@<v>` is
    // authored text wherever it appears, so the only thing that can say
    // which version EXECUTED is the executing process.
    //
    // On stderr, not stdout, for two reasons that are both load-bearing.
    // `ai-review.yml` captures the adjudicator with `2>&1`, so stderr
    // reaches the log either way — nothing is lost. And `--version` exists
    // to be read by a machine: a banner on stdout would make its output two
    // lines, and every command's stdout becomes something a caller has to
    // strip before parsing.
    const r = runCli(["create-sc", "--list"]);
    expect(r.status).toBe(0);
    expect(r.stderr, "the CLI ran without saying which version it was").toContain(
      `rungate-version: ${PKG.version}`,
    );
    expect(r.stdout, "the announcement contaminated machine-readable stdout").not.toContain(
      "rungate-version:",
    );
  });

  test("--version stays exactly one line on stdout", () => {
    // The regression the banner is most likely to cause, asserted rather
    // than reasoned about.
    const r = runCli(["--version"]);
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe(PKG.version);
  });

  test("the subcommand name is stripped before the script sees argv", () => {
    // The script reads process.argv.slice(2) at the top level. Forget the
    // rewrite and `create-sc` receives `["create-sc", "--list"]`, where
    // `--list` is still found and the bug hides until a positional argument
    // matters. Asserted against a command that takes one.
    const r = runCli(["create-spec"]);
    expect(r.status).not.toBe(0);
    expect(
      (r.stdout + r.stderr).toLowerCase(),
      "create-spec saw a stray argv entry and treated the subcommand name as its title",
    ).toContain("usage");
  });
});

describe("#363 SC-811: the generator publishes only commands that exist", () => {
  const scanFor = (root: string) =>
    ({
      root,
      name: "consumer-project",
      identity: "A consumer",
      techStack: [],
      specs: [],
      testFiles: [],
      keyFiles: [],
      docRouting: [],
      consumers: [],
      sourceDirs: [],
      makeTargets: [],
      testCommand: "bun test",
    }) as never;

  test("a consumer's AGENTS.md names no bunx command the CLI cannot run", () => {
    // The check #363 asked for, in the direction that catches the defect:
    // generated text -> registry, not registry -> text.
    const md = generateAgentsMd(scanFor("/tmp/some-consumer-project-9f3a"));
    const named = bunxInvocations(md, "rungate");
    expect(named.length, "the generator published no bunx command at all").toBeGreaterThan(0);
    for (const cmd of named) {
      expect(
        CLI_COMMANDS[cmd],
        `AGENTS.md publishes "bunx rungate ${cmd}" and lib/cli-commands.ts has no such command`,
      ).toBeDefined();
    }
  });

  test("a consumer is told how to install, since nothing else says rungate is published", () => {
    const md = generateAgentsMd(scanFor("/tmp/some-consumer-project-9f3a"));
    expect(md).toContain("## Install / Consume");
    expect(md).toContain("bun add -d rungate");
  });

  test("the harness documents the source form, not bunx", () => {
    // Inside this repo `bunx rungate` resolves to the PUBLISHED package, so
    // the harness documenting it would have every command in its own
    // AGENTS.md silently run a different version of itself.
    const md = generateAgentsMd(scanFor(ROOT));
    expect(md).toContain("bun bin/rungate.ts create-spec");
    expect(bunxInvocations(md, "rungate")).toEqual([]);
    expect(md).not.toContain("## Install / Consume");
  });

  test("no generated command hardcodes a path from one machine", () => {
    // The third broken row: `bun ~/Projects/rungate/scripts/scaffold-project.ts .`
    // went into every consumer's AGENTS.md.
    for (const root of ["/tmp/some-consumer-project-9f3a", ROOT]) {
      const md = generateAgentsMd(scanFor(root));
      expect(md, `${root} got a machine-specific path`).not.toMatch(/~\/Projects\//);
      expect(md).not.toMatch(/\/(?:Users|home)\/[A-Za-z0-9_.-]+\//);
    }
  });

  test("help text and the registry cannot drift", () => {
    const help = helpText();
    for (const [name, cmd] of Object.entries(CLI_COMMANDS)) {
      expect(help).toContain(name);
      expect(help).toContain(cmd.summary);
    }
  });
});

/**
 * A dispatched script is an ENTRY MODULE.
 *
 * `bin/rungate.ts` used to rewrite `process.argv` and `await import(script)`.
 * `import.meta.main` is false for a dynamic import, so the three command
 * scripts that guard their CLI body on it loaded, ran nothing and exited 0.
 * Measured on `3da782dc`, dispatcher vs the same script run directly:
 * `audit-specs` 0B vs 2092B, `sync-spec-tests` 0B vs 1254B,
 * `extract-constraints` 0B vs 57B. Three of ten commands reported success
 * having done nothing.
 *
 * ## Why this does not enumerate the ten commands
 *
 * Because enumerating is what failed. "a registered command dispatches — the
 * script RUNS, not merely resolves" above is correct, says so in its own
 * comment, and runs `create-sc --list` — one member of a population of ten,
 * and one of the six that never had the guard. It varied the dispatcher and
 * held the COMMAND fixed while the defect sat on the command axis
 * (`.claude/rules/checks-must-be-able-to-fail.md`, seventh shape).
 *
 * Adding nine more rows would be the same mistake with a longer list: two of
 * the ten WRITE when run bare, so the enumeration would either dirty the tree
 * or carry exclusions, and an excluded row is an unmeasured one.
 *
 * So the axis is removed rather than covered. `runCommandScript` is the one
 * binding that decides how any subcommand is invoked; once it runs the script
 * as an entry module, every command is reached by construction and there is
 * no per-command question left to ask. These cases pin that one fact, and the
 * last one pins that `bin/rungate.ts` actually routes through it — because
 * the mechanism being right proves nothing if the dispatcher stops calling it.
 */
describe("the dispatcher runs a command script as an entry module", () => {
  /** A stand-in for a real command script: guarded exactly as the three are. */
  const PROBE = [
    "if (import.meta.main) {",
    '  console.log("MAIN=true ARGV=" + JSON.stringify(process.argv.slice(2)));',
    "  process.exit(3);",
    "}",
  ].join("\n");

  function withProbe<T>(fn: (path: string) => T): T {
    const dir = mkdtempSync(join(tmpdir(), "rungate-probe-"));
    try {
      const p = join(dir, "probe.ts");
      writeFileSync(p, PROBE);
      return fn(p);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  test("import.meta.main is true inside the script", () => {
    // THE case. Under `await import(script)` the probe prints nothing at all,
    // which is the whole defect: no output, no exit code, no complaint.
    withProbe(p => {
      const r = runCommandScript(p, [], { capture: true });
      expect(r.stdout, "the script's top-level code never ran").toContain("MAIN=true");
    });
  });

  test("the script sees its own arguments, not the subcommand name", () => {
    withProbe(p => {
      const r = runCommandScript(p, ["alpha", "--beta"], { capture: true });
      expect(r.stdout).toContain('ARGV=["alpha","--beta"]');
    });
  });

  test("the script's exit code is the one the dispatcher exits with", () => {
    withProbe(p => {
      expect(runCommandScript(p, [], { capture: true }).code).toBe(3);
    });
  });

  test("a script that does not exist is a failure, never a silent success", () => {
    const r = runCommandScript(join(tmpdir(), "rungate-absent-9f3a", "nope.ts"), [], {
      capture: true,
    });
    expect(r.code).not.toBe(0);
    // Named so nobody re-reads this as covering the `?? 1`: a missing script
    // makes BUN exit non-zero, so `status` is a real number here and the
    // nullish branch is never reached. The case below is the one that
    // reaches it.
  });

  test("a child that never returns an exit code is a failure", () => {
    // `status: null`, which is the only input that reaches the `?? 1` in
    // `runCommandScript`. Mutating it to `?? 0` turns this red and nothing
    // else — a command that did not run, reporting success.
    const dir = mkdtempSync(join(tmpdir(), "rungate-probe-"));
    try {
      const p = join(dir, "suicide.ts");
      writeFileSync(p, 'process.kill(process.pid, "SIGKILL");\n');
      const r = runCommandScript(p, [], { capture: true });
      expect(r.code, "a SIGKILLed child reported success").not.toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a real guarded command produces its report through the dispatcher", () => {
    // End-to-end, and asserted on CONTENT. Exit 0 is exactly what the broken
    // dispatcher returned, so an exit-code assertion here would be green on
    // the defect — the sixth shape. `audit-specs` is the one guarded command
    // that is read-only, so running it cannot dirty the tree.
    // Run from a scratch cwd for the same reason the block above does: a
    // test for a dispatcher must not be able to edit the repo it tests.
    const scratch = mkdtempSync(join(tmpdir(), "rungate-cli-"));
    try {
      const r = spawnSync("bun", [join(ROOT, "bin", "rungate.ts"), "audit-specs", ROOT], {
        encoding: "utf-8",
        cwd: scratch,
        timeout: 60_000,
      });
      expect(r.stdout, "the dispatcher reached no top-level code").toContain("audit-specs report");
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  test("bin/rungate.ts invokes commands through that one binding and no other", () => {
    // The mechanism can be correct while the dispatcher stops calling it, and
    // nothing above would notice. `await import(script)` is the regression.
    //
    // Read with comments stripped, or this asserts against prose: the comment
    // at the call site quotes the old line verbatim to say what changed, and
    // the first version of this case went red on that sentence. A guard that
    // cannot tell code from a comment about code is reading authored text,
    // not the program.
    const bin = stripJsComments(readFileSync(join(ROOT, "bin", "rungate.ts"), "utf-8"));
    expect(bin).toContain("runCommandScript(script");
    expect(bin, "a dynamic import of the script is the defect, by name").not.toMatch(
      /await import\(script\)/,
    );
  });
});

/**
 * #1938, #1939 — a script with a test and no registry entry is unreachable.
 *
 * `HYGIENE-3` fails a file in `scripts/` with ZERO references, and a test
 * counts as a reference. So `scripts/finding-promotion.ts` and
 * `scripts/claim-files.ts` each had a test file, each passed every orphan
 * check, and neither could be run by anybody who was not reading the source:
 * on 2026-11-09 a sweep of `bin/`, `hooks/`, `workflows/` and `.github/`
 * found no caller for either, and neither appeared in `CLI_COMMANDS`.
 *
 * `finding-promotion` is the router that decides whether a gap belongs to a
 * criterion or to the side door, so while it was unreachable every gap was
 * classified by whoever found it — and a self-classification takes the
 * cheaper door every time.
 *
 * **What was broken to prove this can fail:** the registry entries were
 * added after this block, and the block was run against the tree without
 * them. Both cases went red naming the missing command. Deleting either
 * entry reddens the matching case and nothing else.
 */
describe("#1938 / #1939: the doors are reachable from the CLI", () => {
  const DOORS: ReadonlyArray<readonly [string, string, string]> = [
    [
      "finding-promotion",
      "scripts/finding-promotion.ts",
      "the router between the front door and the side door — unreachable, every gap is self-classified",
    ],
    [
      "claim-files",
      "scripts/claim-files.ts",
      "file-overlap claiming — unreachable, parallel agents collide on the same file with nothing saying so",
    ],
  ];

  test.each(DOORS)("%s is registered", (name, script, why) => {
    expect(
      Object.keys(CLI_COMMANDS),
      `${name} dispatches to ${script}, which exists and is tested, but is absent from ` +
        `CLI_COMMANDS — so nobody can invoke it. ${why}. Add it to lib/cli-commands.ts ` +
        `and regenerate .claude/rules/commands-routing.md.`,
    ).toContain(name);
    expect(CLI_COMMANDS[name]!.script).toBe(script);
  });

  test("the pair is not vacuous — both scripts are on disk", () => {
    // A positive control. If either script were deleted the cases above
    // would still be satisfiable by registering a name that dispatches
    // nowhere, and SC-809 would be the only thing left to catch it.
    for (const [, script] of DOORS) {
      expect(existsSync(join(ROOT, script)), `${script} is gone`).toBe(true);
    }
  });
});

/**
 * #1955 review: a usage string that omits a required flag is a documented
 * invocation that always fails.
 *
 * The registry's `usage` is what `rungate --help` prints AND what the
 * scaffold publishes into `.claude/rules/commands-routing.md`, so it is the
 * whole discovery surface for a command. `finding-promotion` shipped
 * omitting `--outcome`, which its script refuses without: anyone typing the
 * documented line got `ERROR: --outcome is required` and exit 1.
 *
 * Derived from the SCRIPTS, not from a list typed here, so this is a sweep
 * rather than the one instance review happened to name. The population is
 * small today — `required("…")` is an idiom one script uses — and the
 * assertion below states that, so a second adopter joins the sweep instead
 * of silently widening a check nobody re-measured.
 */
describe("#1955: every flag a command's script requires appears in its usage", () => {
  /** `required("x")` / `requiredPositiveInt("x")` — the one refusal binding. */
  const REQUIRED_CALL = /required(?:PositiveInt)?\("([a-z-]+)"\)/g;

  const withRequired = Object.entries(CLI_COMMANDS)
    .map(([name, c]) => ({ name, cmd: c, path: join(ROOT, c.script) }))
    .filter(e => existsSync(e.path))
    .map(e => ({
      ...e,
      flags: [...new Set([...readFileSync(e.path, "utf8").matchAll(REQUIRED_CALL)].map(m => m[1]!))],
    }))
    .filter(e => e.flags.length > 0);

  test("the sweep found a population — an empty one asserts nothing", () => {
    // A regex that stopped matching, or a rename of the idiom, makes every
    // case below vacuous. State the size rather than trusting the loop.
    expect(withRequired.map(e => e.name)).toEqual(["finding-promotion"]);
  });

  test("no required flag is missing from the usage a consumer is shown", () => {
    const missing: string[] = [];
    for (const { name, cmd, flags } of withRequired) {
      for (const flag of flags) {
        if (!cmd.usage.includes(`--${flag}`)) missing.push(`${name}: --${flag}`);
      }
    }
    expect(
      missing,
      "a usage string omitting a required flag documents an invocation that exits 1 — " +
        "add the flag to `usage` in lib/cli-commands.ts",
    ).toEqual([]);
  });

  /**
   * #1955 round 2: `--project-root` read its value through the bare argv
   * reader, three lines under the docblock warning about exactly that.
   *
   * So: no raw `readFlag` may reach a consumer. Every read goes through
   * `required`, `requiredPositiveInt` or `optional`, all of which switch
   * over the reader's full union and route the refusal through one
   * `refuseNoValue`.
   */
  test("no flag is read through the bare argv reader — every read is guarded", () => {
    const raw: string[] = [];
    for (const { name, path } of withRequired) {
      const src = readFileSync(path, "utf8");
      // Inside the guards themselves is the ONE legal call site each.
      const body = src.replace(/function (?:readFlag|optional|required)\([\s\S]*?\n}\n/g, "");
      for (const m of body.matchAll(/readFlag\("([a-z-]+)"\)/g)) raw.push(`${name}: --${m[1]}`);
    }
    expect(
      raw,
      "the bare reader hands back a FlagReading the caller then has to narrow, which is how " +
        "`absent` and `novalue` got conflated — read it through optional() or required() instead",
    ).toEqual([]);
  });

  /**
   * #1955 round 4: `optional()` returned `undefined` for a flag that was
   * present as argv's LAST token, so a typo'd `--project-root` with no path
   * took the silent default. Absent and present-with-no-value are different
   * facts; the reader must be able to say which, by TYPE, not by comment.
   */
  test("the argv reader enumerates absent and present-with-no-value apart", () => {
    const { path } = withRequired[0]!;
    const src = readFileSync(path, "utf8");
    const union = src.match(/type FlagReading =[\s\S]*?;\n/)?.[0] ?? "";
    expect(union, "scripts/finding-promotion.ts must declare a FlagReading union").not.toBe("");
    for (const kind of ["absent", "novalue", "nextflag", "value"]) {
      expect(union, `FlagReading must name the '${kind}' state`).toContain(`"${kind}"`);
    }
    // And the two valueless states must reach the refusal, not a default.
    expect(src).toContain("refuseNoValue");
  });

  test("the guard is real — the stripper did not eat the whole file", () => {
    // The case above subtracts the guard definitions before scanning. If
    // that regex ate too much, it would scan an empty string and pass
    // having looked at nothing.
    const { path } = withRequired[0]!;
    const src = readFileSync(path, "utf8");
    const body = src.replace(/function (?:readFlag|optional|required)\([\s\S]*?\n}\n/g, "");
    expect(body.length).toBeGreaterThan(src.length / 2);
    expect(body, "the body still contains the call sites the scan is for").toContain("required(");

    // Round 5: the alternation had no boundary, so `required` prefix-matched
    // `requiredPositiveInt` and the lazy span ate ITS whole body — the guard
    // above silently never scanned that function. A detector narrower than
    // what it detects. `\(` after the alternation is what fixes it, and this
    // is what proves the fix: the stripper must leave the sibling standing.
    expect(
      body,
      "the stripper must not swallow requiredPositiveInt — only the three guards themselves",
    ).toContain("function requiredPositiveInt(");
  });

  test("the check can fail — a usage with a flag removed is caught", () => {
    // The guard above is a loop over a filtered list; both can be empty for
    // reasons that have nothing to do with the property. This performs the
    // regression and observes it, rather than asserting the loop ran.
    const { cmd, flags } = withRequired[0]!;
    // replaceAll, not replace. A usage string with two modes names the flags
    // they share more than once — `--issue` is in both halves of
    // finding-promotion's — so removing the first occurrence leaves the
    // second standing and the control asserts nothing.
    const broken = cmd.usage.replaceAll(`--${flags[0]} `, "");
    expect(broken, `removing --${flags[0]} did not change the usage string`).not.toBe(cmd.usage);
    expect(broken.includes(`--${flags[0]}`)).toBe(false);
  });
});

/**
 * #2834: `rungate <command> --help` prints that command's registry entry and
 * runs nothing. Each script used to decide for itself what `--help` meant:
 * `create-spec` took it as a spec title and wrote `specs/HELP-SPEC.md` into
 * a consumer's repository, and `sync-sc-status` once ticked every criterion
 * on it (#2078). Swept over the registry, so a command added later is covered
 * without anyone remembering to add it here.
 */
describe("#2834: <command> --help runs nothing, for every registered command", () => {
  const names = Object.keys(CLI_COMMANDS);
  test("the sweep has a population", () => {
    expect(names.length).toBeGreaterThan(10);
  });
  test.each(names.flatMap(name => [[name, "--help"], [name, "-h"]]))("%s %s prints its usage, exits 0 and writes nothing", (name, flag) => {
    const scratch = mkdtempSync(join(tmpdir(), "rungate-cli-help-"));
    try {
      const r = spawnSync("bun", [join(ROOT, "bin", "rungate.ts"), name, flag], { encoding: "utf-8", cwd: scratch, timeout: 60_000 });
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout).toContain(CLI_COMMANDS[name]!.usage);
      expect(readdirSync(scratch), `${name} ${flag} wrote into the directory it was run from`).toEqual([]);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});

/**
 * #3997: `rungate scaffold --help` says the default writes nothing. Without
 * `--fix`, scaffold rehearses against a discarded copy; two workers learned it
 * at run time (rg-w402, rg-w407) because the help never said so.
 */
describe("#3997: scaffold's help and its rehearsal notice say that only --fix writes", () => {
  const WRITES_NOTHING = /without --fix[^.]*rehears[^.]*writes nothing/i;

  test("`rungate scaffold --help` stdout says the default writes nothing and --fix writes", () => {
    const scratch = mkdtempSync(join(tmpdir(), "rungate-scaffold-help-"));
    try {
      const r = spawnSync("bun", [join(ROOT, "bin", "rungate.ts"), "scaffold", "--help"], { encoding: "utf-8", cwd: scratch, timeout: 60_000 });
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout).toContain("--fix");
      expect(r.stdout).toMatch(WRITES_NOTHING);
      expect(r.stdout).toMatch(/--fix writes/);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  test("the check can fail — the old registry summary does not satisfy it", () => {
    const old = "Generate or refresh a project's agent files, rules and conformity suite";
    expect(`rungate scaffold — ${old}\n\nUsage: ${CLI_COMMANDS.scaffold!.usage}`).not.toMatch(WRITES_NOTHING);
  });

  test("the direct script's usage line and header say the same", () => {
    const src = readFileSync(join(ROOT, "scripts", "scaffold-project.ts"), "utf-8");
    const header = src.slice(0, src.indexOf("*/"));
    expect(header).toMatch(WRITES_NOTHING);
    const usage = src.split("\n").find(l => l.includes('console.error("Usage: scaffold-project.ts'))!;
    expect(usage).toBeDefined();
    expect(usage).toMatch(WRITES_NOTHING);
  });

  test("rehearsalNotice leads with the rehearsal and --fix", () => {
    const notice = rehearsalNotice({ dir: "/tmp/x-clone", parent: "/tmp/x", method: "clone", source: "/proj" } as Rehearsal);
    const first = notice.split(/(?<=\.)\s/)[0]!;
    expect(first).toBe("Rehearsal: the scaffold wrote no file; re-run with --fix to apply.");
    // #3997 review: the write flags are not rehearsed, so the sentence must not claim they are
    expect(REHEARSAL_SENTENCE).toMatch(/--board.*write to GitHub and the config only with --fix, and an audit refuses them/);
    expect(notice.startsWith("Rehearsal: the scaffold wrote no file; re-run with --fix to apply")).toBe(true);
  });

  test("a real audit run ends on the rehearsal sentence, so a `| tail` shows it, and writes nothing", () => {
    const proj = mkdtempSync(join(tmpdir(), "rungate-scaffold-tail-"));
    try {
      writeFileSync(join(proj, "package.json"), '{"name":"x"}\n');
      const git = (...a: string[]) => spawnSync("git", ["-c", "user.email=a@b", "-c", "user.name=n", ...a], { cwd: proj, encoding: "utf-8" });
      git("init", "-q"); git("add", "-A"); git("commit", "-qm", "i");
      const r = spawnSync("bun", [join(ROOT, "scripts", "scaffold-project.ts"), proj], { encoding: "utf-8", timeout: 120_000 });
      const lines = r.stdout.split("\n").filter(l => l.trim() !== "");
      expect(lines[lines.length - 1], r.stderr).toBe(REHEARSAL_SENTENCE);
      expect(readdirSync(proj).filter(e => e !== ".git")).toEqual(["package.json"]);
    } finally {
      rmSync(proj, { recursive: true, force: true });
    }
  });
});
