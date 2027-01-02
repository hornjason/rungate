/**
 * Covers SC-1950..SC-1954 (HARNESS-STANDARD.md), #568.
 *
 * `specs/bootstrap-data-flow/problem-statement.md` promises that the Hard
 * Constraints section of AGENTS.md is the one piece of user-owned content
 * that survives regeneration. Nothing implemented it: the scaffold built
 * AGENTS.md from a template and called `writeFileSync`. Measured on a
 * consumer, one run removed 37 constraint lines — the test-container
 * promotion sequence, a permanently-disabled endpoint, the deploy command —
 * and reported `REGENERATED: AGENTS.md`, exit 0.
 *
 * The fixtures run the REAL scaffold over a real project, twice, because
 * the thing under test is what a re-scaffold does and a unit test of the
 * merge function would have passed on the day the bug shipped: the merge
 * function did not exist, and neither did the call to it.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { execFileSync } from "child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { preserveSections, readHardConstraints } from "../lib/agents-md-sections";
import { NON_GOALS_SECTION } from "../lib/claude-md-contract";
import { readPreservedSection } from "../lib/agents-md-sections";
import { SCAFFOLD_REFUSE } from "../lib/scaffold/owned-files";
import { decideOwnedWrite } from "../lib/scaffold/owned-files";
import { regenerateOwned } from "../lib/scaffold/steps";

const REPO_ROOT = realpathSync(join(import.meta.dir, ".."));
const SCAFFOLD = join(REPO_ROOT, "scripts", "scaffold-project.ts");

const roots: string[] = [];
afterAll(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

/**
 * The section as a consumer actually had it: eight lines between the
 * extractor's markers and hand-written ones after. Both halves matter —
 * preserving only the marked block would rescue what a machine can
 * regenerate and drop what only a human holds.
 */
const CONSTRAINTS = `## Hard Constraints (non-inferrable — agents cannot discover these from code)
<!-- BEGIN AUTO-EXTRACTED -->
- **extracted: the ci suite targets the test port only** — never the live one
- **extracted: destructive cases run on the test port only**
<!-- END AUTO-EXTRACTED -->
- **hand-written: the scraper endpoint is permanently disabled** — use the sidebar
- **hand-written: deploy is one rebuild at the end, then verify the health route**`;

/** A minimal consumer with an AGENTS.md already carrying the section. */
function project(agentsMd: string | null): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rg-568-")));
  roots.push(root);
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({ name: "consumer-568", version: "1.0.0", type: "module", scripts: { test: "bun test" } }, null, 2) + "\n",
  );
  writeFileSync(join(root, "src", "index.ts"), "export const x = 1;\n");
  if (agentsMd !== null) writeFileSync(join(root, "AGENTS.md"), agentsMd);
  return root;
}

function scaffold(root: string): string {
  return execFileSync("bun", ["run", SCAFFOLD, root, "--fix"], {
    encoding: "utf-8",
    timeout: 180_000,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

const agentsMdOf = (root: string): string => readFileSync(join(root, "AGENTS.md"), "utf-8");

describe("#568: the one section the spec guarantees survives regeneration", () => {
  test("SC-1950: a re-scaffold leaves every Hard Constraints line where it found it", () => {
    const seeded = `# consumer-568\n\n## Project Identity\n\nA consumer.\n\n${CONSTRAINTS}\n\n## Workflow\n\n- **Test:** \`bun test\`\n`;
    const root = project(seeded);
    scaffold(root);

    const after = agentsMdOf(root);

    // The instrument, and the reason this is not a tautology: the run really
    // did rewrite the file. Without this, a scaffold that silently skipped
    // AGENTS.md entirely would satisfy every assertion below.
    expect(after, "the scaffold did not regenerate anything, so nothing was preserved").toContain("## Commands");
    expect(after).not.toBe(seeded);

    // Line by line, not "the heading is still there". A heading over an
    // emptied section is exactly what the consumer was left with, and it is
    // what a `toContain("Hard Constraints")` assertion certifies.
    for (const line of CONSTRAINTS.split("\n")) {
      expect(after, `a constraint line did not survive: ${line}`).toContain(line);
    }
    // Including both markers and the hand-written lines outside them, which
    // is the half a marker-anchored implementation would have dropped.
    expect(after).toContain("<!-- BEGIN AUTO-EXTRACTED -->");
    expect(after).toContain("<!-- END AUTO-EXTRACTED -->");
    expect(readHardConstraints(after)?.text, "the section came back altered").toBe(CONSTRAINTS);

    // A second run over the output of the first is byte-identical — SC-364
    // asks that of every generator here, and a merge that re-inserted at a
    // different place each run would quietly grow the file forever.
    scaffold(root);
    expect(agentsMdOf(root), "the second run moved it").toBe(after);
  }, 240_000);

  test("SC-1951: a project with no such section is regenerated as before", () => {
    // The positive control. Every assertion above is satisfied by a writer
    // that refuses to touch AGENTS.md at all.
    const root = project(null);
    scaffold(root);
    const after = agentsMdOf(root);
    expect(after).toContain("## Project Identity");
    expect(after).toContain("## Commands");
    expect(readHardConstraints(after), "a section was invented out of nothing").toBeNull();

    // And an EMPTY section is not a section: a heading with nothing under it
    // is what somebody's last edit left, and carrying it forward would make
    // "preserved nothing" indistinguishable from "preserved something".
    expect(readHardConstraints("# x\n\n## Hard Constraints\n\n## Rules\n\n- a\n")).toBeNull();
  }, 240_000);

  test("SC-1952: a merge that would drop a line refuses, and names the line", () => {
    // Reached through the one binding every owned file routes through, not
    // through the merge function: a strategy implemented at a call site and
    // missing from `decideOwnedWrite` is how AGENTS.md came to be the only
    // rewritten file in the tree with no declared strategy.
    const existing = `# p\n\n${CONSTRAINTS}\n\n## Rules\n\n- a\n`;

    // A generated template that carries its OWN Hard Constraints section —
    // not a case today, which is exactly why it must not be waved through.
    const generatedWithOwn = `# p\n\n## Hard Constraints\n\n- something else entirely\n\n## Rules\n\n- a\n`;
    const refused = decideOwnedWrite("section-preserving", existing, generatedWithOwn);
    expect(refused.action, "a write that loses user content was allowed").toBe("refuse");
    expect(refused.content, "a refusal still handed bytes to the writer").toBeUndefined();
    for (const line of ["<!-- BEGIN AUTO-EXTRACTED -->", "- **hand-written: the scraper endpoint is permanently disabled** — use the sidebar"]) {
      expect(refused.reason, `the refusal does not name ${line}`).toContain(line);
    }

    // …and the refusal reaches the report rather than being swallowed, with
    // the file left exactly as it was.
    const root = project(existing);
    const actions: string[] = [];
    regenerateOwned(join(root, "AGENTS.md"), generatedWithOwn, "AGENTS.md", actions, "section-preserving");
    expect(agentsMdOf(root), "the file was overwritten despite the refusal").toBe(existing);
    expect(actions.join("\n")).toContain(SCAFFOLD_REFUSE);
    expect(actions.join("\n")).toContain("would be lost");

    // The ordinary case is still written, or the refusal above is satisfied
    // by a strategy that refuses everything.
    const ok: string[] = [];
    regenerateOwned(join(root, "AGENTS.md"), "# p\n\n## Rules\n\n- b\n", "AGENTS.md", ok, "section-preserving");
    const after = agentsMdOf(root);
    expect(ok.join("\n")).toContain("CHANGED: AGENTS.md");
    expect(after).toContain("- b");
    expect(after).toContain(CONSTRAINTS.split("\n")[0]);
  });

  test("SC-1953: AGENTS.md is written through the owned-file writer, so the symlink refusal covers it", () => {
    // #507 gave every owned file a symlink refusal. AGENTS.md was written
    // with a bare `writeFileSync`, which FOLLOWS a link — so the one file
    // every consumer has was the one the refusal could not reach.
    const victimDir = realpathSync(mkdtempSync(join(tmpdir(), "rg-568-outside-")));
    roots.push(victimDir);
    const victim = join(victimDir, "theirs.md");
    writeFileSync(victim, "someone else's file\n");

    const root = project(null);
    rmSync(join(root, "AGENTS.md"), { force: true });
    symlinkSync(victim, join(root, "AGENTS.md"));

    const actions: string[] = [];
    regenerateOwned(join(root, "AGENTS.md"), "# generated\n", "AGENTS.md", actions, "section-preserving");
    expect(readFileSync(victim, "utf-8"), "the generator wrote through a link, outside the project").toBe(
      "someone else's file\n",
    );
    expect(actions.join("\n")).toContain("is a symlink");

    // Asserted on the pipeline too, because the refusal lives in the writer
    // and the defect was the call site not using it.
    const pipeline = readFileSync(join(REPO_ROOT, "lib", "scaffold", "write-steps.ts"), "utf-8");
    expect(pipeline, "AGENTS.md is written with a bare writeFileSync again").not.toMatch(
      /writeFileSync\(join\(projectPath, "AGENTS\.md"\)/,
    );
  });

  test("SC-1954: the section is read as a section, not as a prefix match", () => {
    // Boundaries, because every one of them was a way to lose content:
    // the section runs to the NEXT `##` heading and no further, a `###`
    // inside it belongs to it, and a heading at EOF has no terminator.
    const doc = `# p\n\n## Hard Constraints\n\n- a\n\n### a sub-heading inside it\n\n- b\n\n## Rules\n\n- not mine\n`;
    const read = readHardConstraints(doc);
    expect(read?.lines).toEqual(["## Hard Constraints", "- a", "### a sub-heading inside it", "- b"]);
    expect(read?.text, "the next section was swallowed").not.toContain("not mine");

    expect(readHardConstraints(`# p\n\n## Rules\n\n- a\n\n## Hard Constraints\n\n- last\n`)?.lines).toEqual([
      "## Hard Constraints",
      "- last",
    ]);

    // A generated file with no anchor section at all still carries it —
    // appended rather than dropped, which is the direction this is allowed
    // to be wrong in.
    const appended = preserveSections(`# p\n\n${CONSTRAINTS}\n`, "# p\n\n## Nothing Familiar\n\n- a\n");
    expect(appended.lost).toEqual([]);
    expect(appended.content).toContain("- **hand-written: deploy is one rebuild at the end, then verify the health route**");

    // The anchor is the generated file's `## Rules`, so constraints are read
    // before the harness's own advice rather than after the Commands table.
    const anchored = preserveSections(`# p\n\n${CONSTRAINTS}\n`, "# p\n\n## Rules\n\n- a\n\n## Commands\n\n- b\n");
    expect(anchored.content.indexOf("## Hard Constraints")).toBeLessThan(anchored.content.indexOf("## Rules"));
    expect(anchored.lost).toEqual([]);
  });
});

/**
 * #5489: the first scaffold over a hand-written AGENTS.md (no `## Project
 * Identity`, which every generated one carries) keeps the old bytes in
 * `AGENTS.before-rungate.md`, since regeneration drops every line outside
 * Hard Constraints. Regeneration itself is unchanged (SC-11, SC-1950).
 */
describe("#5489: a hand-written AGENTS.md is kept beside the regenerated one", () => {
  const KEPT_FILE = "AGENTS.before-rungate.md";
  const HAND_WRITTEN =
    "# AGENTS.md\n\nHow this repo is run.\n\n## Deploy\n\n" +
    "- Never run `make deploy` from a laptop; only the release job deploys.\n" +
    "- Port 9443 is the admin socket. Do not bind anything else to it.\n\n" +
    "## Style\n\n- Tabs, not spaces.\n";
  const keptLines = (out: string): string[] => out.split("\n").map(l => l.trim()).filter(l => l.startsWith("KEPT:"));
  const keptOf = (root: string): string => readFileSync(join(root, KEPT_FILE), "utf-8");

  test("a hand-written file is kept byte for byte, AGENTS.md is regenerated as before, and a second run keeps nothing new", () => {
    const seeded = `${HAND_WRITTEN}\n${CONSTRAINTS}\n`;
    const root = project(seeded);
    const out = scaffold(root);

    expect(existsSync(join(root, KEPT_FILE)), "the old AGENTS.md was not kept").toBe(true);
    expect(keptOf(root)).toBe(seeded);
    const after = agentsMdOf(root);
    expect(after, "AGENTS.md was not regenerated").toContain("## Commands");
    for (const line of CONSTRAINTS.split("\n")) expect(after).toContain(line);
    expect(after).not.toContain("Port 9443");
    expect(out).toContain(`CREATED: ${KEPT_FILE}`);
    expect(keptLines(out)).toHaveLength(1);
    expect(keptLines(out)[0]).toContain(KEPT_FILE);

    const second = scaffold(root);
    expect(keptLines(second), "a second run reported a keep").toEqual([]);
    expect(agentsMdOf(root)).toBe(after);
    expect(keptOf(root)).toBe(seeded);
  }, 240_000);

  test("controls: a generated file, no file, and a Hard-Constraints-only file keep nothing", () => {
    for (const seed of [
      `# consumer\n\n## Project Identity\n\nA consumer.\n\n${CONSTRAINTS}\n\n## Workflow\n\n- **Test:** \`bun test\`\n`,
      null,
      `${CONSTRAINTS}\n`,
    ]) {
      const root = project(seed);
      const out = scaffold(root);
      expect(existsSync(join(root, KEPT_FILE)), `a kept file appeared for ${JSON.stringify(seed?.slice(0, 20))}`).toBe(false);
      expect(keptLines(out)).toEqual([]);
      expect(agentsMdOf(root)).toContain("## Commands");
    }
  }, 240_000);

  test("a kept path that holds other bytes, or a link, leaves AGENTS.md as it is and names both files", () => {
    const seeded = `${HAND_WRITTEN}\n${CONSTRAINTS}\n`;

    const taken = project(seeded);
    writeFileSync(join(taken, KEPT_FILE), "someone else's notes\n");
    const out = scaffold(taken);
    expect(agentsMdOf(taken), "AGENTS.md was overwritten with the copy not on disk").toBe(seeded);
    expect(keptOf(taken)).toBe("someone else's notes\n");
    const refusal = out.split("\n").map(l => l.trim()).find(l => l.startsWith("PRESERVED: AGENTS.md"));
    expect(refusal, "no PRESERVED line").toBeDefined();
    expect(refusal).toContain(KEPT_FILE);
    expect(keptLines(out)).toEqual([]);

    const linked = project(seeded);
    const elsewhere = join(linked, "elsewhere.md");
    writeFileSync(elsewhere, "target\n");
    symlinkSync(elsewhere, join(linked, KEPT_FILE));
    const linkedOut = scaffold(linked);
    expect(agentsMdOf(linked)).toBe(seeded);
    expect(readFileSync(elsewhere, "utf-8")).toBe("target\n");
    expect(linkedOut).toMatch(/PRESERVED: AGENTS\.md.*AGENTS\.before-rungate\.md/);

    const dir = project(seeded);
    mkdirSync(join(dir, KEPT_FILE));
    const dirOut = scaffold(dir);
    expect(agentsMdOf(dir)).toBe(seeded);
    expect(dirOut).toMatch(/PRESERVED: AGENTS\.md.*AGENTS\.before-rungate\.md/);
  }, 240_000);

  test("a link at AGENTS.md is never read through, and bytes that are not UTF-8 are withheld rather than mangled", () => {
    const linkRoot = project(null);
    const target = join(linkRoot, "elsewhere.md");
    writeFileSync(target, HAND_WRITTEN);
    symlinkSync(target, join(linkRoot, "AGENTS.md"));
    const out = scaffold(linkRoot);
    expect(existsSync(join(linkRoot, KEPT_FILE)), "a link's target was read into a kept file").toBe(false);
    expect(keptLines(out)).toEqual([]);
    // The target is not asserted unchanged: a later step, injectEnvironmentSection, writes through a link (not this card).
    expect(lstatSync(join(linkRoot, "AGENTS.md")).isSymbolicLink()).toBe(true);

    const latin1 = Buffer.concat([Buffer.from(HAND_WRITTEN.replace("Tabs", "T")), Buffer.from([0xe9, 0x0a])]);
    const bad = project(null);
    writeFileSync(join(bad, "AGENTS.md"), latin1);
    const badOut = scaffold(bad);
    expect(readFileSync(join(bad, "AGENTS.md")).equals(latin1), "AGENTS.md was overwritten").toBe(true);
    expect(existsSync(join(bad, KEPT_FILE))).toBe(false);
    expect(badOut).toMatch(/PRESERVED: AGENTS\.md.*not valid UTF-8/);

    // An invalid byte on a line the regenerate retains (inside Hard Constraints) drops nothing, and is still withheld.
    const inHc = Buffer.concat([Buffer.from("## Hard Constraints\n\n- Caf"), Buffer.from([0xe9]), Buffer.from(" only\n")]);
    const hc = project(null);
    writeFileSync(join(hc, "AGENTS.md"), inHc);
    const hcOut = scaffold(hc);
    expect(readFileSync(join(hc, "AGENTS.md")).equals(inHc), "AGENTS.md was rewritten with U+FFFD").toBe(true);
    expect(hcOut).toMatch(/PRESERVED: AGENTS\.md.*not valid UTF-8/);
  }, 240_000);
});

/**
 * Review of #3141, round 4: a `## ` line inside a fenced block is code, not
 * a heading, so it neither opens nor ends a section. The reader is shared, so
 * this holds for `## Hard Constraints` as well as `## Non-goals`.
 */
describe("#3141: a section is read through readFences", () => {
  const FENCED = "```sh\n## run this\n- Not Y\n```";

  test("#3141 AMS-F1: a `## ` line inside a closed fence does not end the section", () => {
    const doc = `# p\n\n## Non-goals\n\n- Not X\n\n${FENCED}\n\n- Not Z\n\n## Rules\n\n- not mine\n`;
    const read = readPreservedSection(doc, NON_GOALS_SECTION);
    expect(read?.text).toBe(`## Non-goals\n\n- Not X\n\n${FENCED}\n\n- Not Z`);
    const hc = readHardConstraints(doc.replace("## Non-goals", "## Hard Constraints"));
    expect(hc?.lines, "Hard Constraints reads through the same reader").toContain("- Not Z");
  });

  test("#3141 AMS-F2: a heading inside a fence is not the section", () => {
    const doc = `# p\n\n\`\`\`md\n## Non-goals\n- an example\n\`\`\`\n\n## Non-goals\n\n- the real one\n\n## Rules\n`;
    const read = readPreservedSection(doc, NON_GOALS_SECTION);
    expect(read?.text).toBe("## Non-goals\n\n- the real one");
    expect(read?.start).toBe(doc.indexOf("## Non-goals\n\n- the real one"));
  });

  test("#3141 AMS-F3: an unclosed fence does not swallow the rest of the file", () => {
    const doc = `# p\n\n## Non-goals\n\n- Not X\n\n\`\`\`sh\nno close\n\n## Rules\n\n- not mine\n`;
    const read = readPreservedSection(doc, NON_GOALS_SECTION);
    expect(read?.text, "the section ran past the next heading").not.toContain("not mine");
    expect(read?.lines).toEqual(["## Non-goals", "- Not X", "```sh", "no close"]);
  });
});
