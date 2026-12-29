/**
 * #1309 — the scaffold routes specs, docs and key files, and not commands.
 *
 * `.claude/rules/docs-routing.md` and `.claude/rules/specs-routing.md` are
 * generated and route DOCUMENTS. `.claude/rules/key-files.md` routes FILES.
 * `.claude/rules/harness-managed.md` routes OWNERSHIP. Nothing routed the
 * project's own CLI, so a command reached an agent only if somebody had
 * hand-written a row for it in `AGENTS.md`'s Commands table.
 *
 * Measured on `11a60f67` with the matcher below, over the always-loaded
 * surface and nothing else: three of ten commands were named — `scaffold`,
 * `create-spec`, `create-sc` — and seven were not, `audit-specs` among them.
 * An agent spent a day hand-building the thing `audit-specs` does.
 *
 * ## Why these counts differ from the issue's
 *
 * #1309 reports five of ten absent. Two commands it counted as present are
 * absent here, and both differences are the instrument being narrower on
 * purpose:
 *
 *   - `create-success` is named in `.claude/rules/harness-managed.md`, which
 *     declares `paths:` and therefore loads ON DEMAND. The issue counted
 *     every `.claude/rules/*.md`; this counts what `measureSurface` says is
 *     loaded at launch, which is the question "can an agent find it" is
 *     actually about.
 *   - `convert-spec` appears only as `scripts/convert-spec.ts`, the script
 *     path. That is not a command a consumer can type, and reading it as one
 *     is how the row stayed absent from the CLI's own documentation.
 *
 * Both corrections move in the same direction — more commands unrouted — and
 * that is the direction `commandNamed` is allowed to be wrong in.
 *
 * ## What was broken to prove this can fail
 *
 * Recorded in the PR with its counts. The short version: the population case
 * below is RED on the tree this file was added to, naming those seven, and it
 * is red again if a command is added to `CLI_COMMANDS` without regenerating.
 * #3676 scoped the rule with `paths:` and moved the names to AGENTS.md; the
 * population case is the one that goes red if that line is dropped. ADR-054
 * (SC-2860) then removed the rule's table, so the rule carries no names.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "fs";
import { join } from "path";
import {
  CLI_COMMANDS,
  codeSpans,
  commandNamed,
  commandNamesLine,
  commandRoutingReading,
  publishedCommands,
  type SurfaceDoc,
} from "../lib/cli-commands";
import { generateScopedRules } from "../lib/generators/agents-md";
import { mockProjectScan } from "../lib/generators/types";
import { isPathScoped, measureSurface } from "../scripts/check-instruction-surface";

const ROOT = join(import.meta.dir, "..");
const RULE = join(ROOT, ".claude", "rules", "commands-routing.md");

/**
 * The always-loaded surface, read through the one binding that decides what
 * "always loaded" means.
 *
 * `measureSurface` reports every launch document plus every rule, marking a
 * path-scoped rule `excluded`. Filtering on `excluded` here is what makes a
 * `paths:` key added to the commands rule visible as the removal it is.
 */
function surface(): SurfaceDoc[] {
  return measureSurface(ROOT)
    .entries.filter(e => e.excluded === null)
    .map(e => ({ file: e.file, text: readFileSync(join(ROOT, e.file), "utf-8") }));
}

describe("#1309: every command the CLI exposes is named where an agent loads it", () => {
  test("the surface this is measured over is a real population", () => {
    // The control, before any count below is believed. An empty surface, or
    // one with no code spans in it, returns an empty unrouted list for an
    // instrument reason and reads exactly like a fully routed tree
    // (`.claude/rules/checks-must-be-able-to-fail.md`, "before you believe an
    // empty search"). `CLAUDE.md` and `AGENTS.md` are loaded unconditionally,
    // so a population without both is not this repository.
    const docs = surface();
    const files = docs.map(d => d.file);
    expect(files).toContain("CLAUDE.md");
    expect(files).toContain("AGENTS.md");
    // Three launch files since #4266 scoped the rest behind `paths:`:
    // CLAUDE.md, AGENTS.md and agent-principles.md.
    expect(docs.length).toBeGreaterThanOrEqual(3);
    expect(Buffer.byteLength(docs.map(d => codeSpans(d.text)).join("\n"))).toBeGreaterThan(0);
  });

  test("no registered command is absent from the always-loaded surface", () => {
    const reading = commandRoutingReading(surface());
    expect(reading.reading, reading.unmeasuredReasons.join(" | ")).toBe("MEASURED");
    expect(
      reading.unrouted,
      `${reading.unrouted.length} of ${publishedCommands().length} registered commands are ` +
        `named in none of the ${reading.filesSearched} documents an agent loads before it ` +
        `reads its issue. A command an agent cannot find is a command it rebuilds by hand ` +
        `(#1309). Do not hand-write a row: add the command to CLI_COMMANDS in ` +
        `lib/cli-commands.ts and re-run \`bun bin/rungate.ts scaffold .\`, which regenerates ` +
        `AGENTS.md's names line (\`commandNamesLine()\`) from the registry.`,
    ).toEqual([]);
  });

  test("#3676: the rule is scoped, and AGENTS.md alone carries every command name at launch", () => {
    // The 4.9 KB table was in every session's launch surface (#3676). Scoping it
    // is only safe because the names moved to AGENTS.md: the case above is the
    // one that goes red if they did not. This pair pins both halves: the rule
    // is OFF the launch surface, and AGENTS.md is where each name is found.
    const rule = readFileSync(RULE, "utf-8");
    expect(isPathScoped(rule), "commands-routing.md is back in the launch surface (#3676)").toBe(true);
    const launchFiles = surface().map(d => d.file);
    expect(launchFiles).not.toContain(".claude/rules/commands-routing.md");
    const agents = readFileSync(join(ROOT, "AGENTS.md"), "utf-8");
    expect(agents).toContain(commandNamesLine());
    for (const name of publishedCommands()) {
      expect(commandNamed(agents, name), `AGENTS.md does not name \`${name}\``).toBe(true);
    }
  });
});

describe("SC-2860: the routing rule points to --help and carries no table", () => {
  test("SC-2860: the shipped rule names --help and carries no command table, and every command is still named at launch", () => {
    // ADR-054 decision 1: the summaries a table repeated are one `--help` away
    // and cost every session that edits the CLI ~5.7 KB. What the rule must
    // NOT lose is the other half — each name in the launch surface, which the
    // population case above reads — so both halves are asserted here.
    const rule = readFileSync(RULE, "utf-8");
    expect(rule).toContain("--help");
    // No row for any registered command, and no table header or separator:
    // a table that came back under another name would carry at least one.
    for (const name of Object.keys(CLI_COMMANDS)) {
      expect(rule, `the rule has a table row for \`${name}\``).not.toContain(`| \`${name}\` |`);
    }
    expect(rule).not.toContain("| Command |");
    expect(rule).not.toContain("|---------|");
    // A consumer gets the generator's output, not this repository's copy.
    const consumer = generateScopedRules(mockProjectScan({ name: "consumer" })).find(r => r.filename === "commands-routing.md");
    expect(consumer, "the generator emits no commands-routing.md").toBeDefined();
    expect(consumer!.content).toContain("bunx rungate --help");
    expect(consumer!.content).not.toContain("| Command |");
    for (const name of Object.keys(CLI_COMMANDS)) {
      expect(consumer!.content, `the generated rule has a row for \`${name}\``).not.toContain(`| \`${name}\` |`);
    }
    // The always-loaded surface still names every command (SC-2860's second
    // half), and the line that does so says where the summaries went.
    const reading = commandRoutingReading(surface());
    expect(reading.reading, reading.unmeasuredReasons.join(" | ")).toBe("MEASURED");
    expect(reading.unrouted).toEqual([]);
    expect(commandNamesLine()).toContain("`--help` prints each command's summary and arguments");
    expect(Object.keys(CLI_COMMANDS).length).toBeGreaterThan(0);
  });
});

describe("#1309: the matcher reports absence, and says when it could not look", () => {
  test("a name typed in a code span counts; the same name in prose does not", () => {
    // The pair varies one thing: whether the name is inside backticks. If
    // prose counted, `re-scaffold rewrites them` would route `scaffold` and
    // the check would be green over a tree that routes nothing.
    expect(commandNamed("Run `audit-specs` to see the report.", "audit-specs")).toBe(true);
    expect(commandNamed("Run audit-specs to see the report.", "audit-specs")).toBe(false);
  });

  test("a script path is not a routing, and a longer name is not a match", () => {
    expect(commandNamed("`bun scripts/convert-spec.ts <file>`", "convert-spec")).toBe(false);
    expect(commandNamed("`a re-scaffold rewrites it`", "scaffold")).toBe(false);
    expect(commandNamed("`bunx rungate create-success`", "create-sc")).toBe(false);
    expect(commandNamed("`bunx rungate scaffold .`", "scaffold")).toBe(true);
  });

  test("a command named nowhere is reported, not silently dropped", () => {
    // The positive control for the whole mechanism: the real registry against
    // a surface that routes none of it.
    const reading = commandRoutingReading([{ file: "x.md", text: "`nothing to see`" }]);
    expect(reading.reading).toBe("MEASURED");
    expect(reading.unrouted).toEqual(publishedCommands());
  });

  test("an empty surface is UNMEASURED, never a clean reading", () => {
    const none = commandRoutingReading([]);
    expect(none.reading).toBe("UNMEASURED");
    expect(none.unmeasuredReasons.join(" ")).toContain("empty");

    // Documents present, no code spans in any of them. Every command reads as
    // unrouted for an instrument reason, which is the inverse failure and
    // just as silent.
    const noSpans = commandRoutingReading([{ file: "a.md", text: "prose with no backticks" }]);
    expect(noSpans.reading).toBe("UNMEASURED");
    expect(noSpans.spanBytes).toBe(0);
  });
});
