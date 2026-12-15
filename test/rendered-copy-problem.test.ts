/**
 * #4721: a hand edit of a generated command copy fails with an error that names
 * its template and the command that renders it again. PR #4713 edited
 * `.claude/commands/work-loop.md` and not `templates/process/work-loop.md`; the
 * check that caught it printed a bare diff, and the fix took two red CI rounds.
 * This serves no criterion.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "fs";
import { join } from "path";

import { CLI_COMMANDS } from "../lib/cli-commands";
import { COMMAND_TEMPLATES, processFiles, RERENDER_COMMAND, renderedCopyProblem } from "../lib/scaffold/process-files";

const ROOT = join(import.meta.dir, "..");
const COPIES = Object.keys(COMMAND_TEMPLATES);
const read = (path: string) => readFileSync(join(ROOT, path), "utf-8");

describe("renderedCopyProblem (#4721)", () => {
  test("the premise: the generator renders exactly the three command copies", () => {
    const commands = processFiles(true)
      .map(f => f.path)
      .filter(p => p.startsWith(".claude/commands/"))
      .sort();
    expect(commands).toEqual([...COPIES].sort());
    expect(COPIES.length).toBe(3);
  });

  test("a line typed into a copy names the copy's template, the typed line, the delete step and the command", () => {
    for (const path of COPIES) {
      const typed = "a line typed by hand into the copy";
      const lines = read(path).split("\n");
      const at = lines.indexOf("---", 1) + 2; // the line after the blank one that follows the frontmatter
      lines.splice(at, 0, typed);
      const problem = renderedCopyProblem(path, lines.join("\n"), ROOT);
      expect(problem, `${path}: a typed line was not caught`).not.toBeNull();
      expect(problem).toContain(`generated from ${COMMAND_TEMPLATES[path]}`);
      expect(problem).toContain(typed);
      expect(problem).toContain(`line ${at + 1}`);
      expect(problem).toContain(`delete ${path}`);
      expect(problem).toContain(`\`${RERENDER_COMMAND}\``);
    }
  });

  test("a stale generated-sha is a problem that names the stale line and the command", () => {
    for (const path of COPIES) {
      const copy = read(path);
      const stale = copy.replace(/^generated-sha: ([0-9a-f]{16})$/m, (_, sha: string) => `generated-sha: ${sha.replace(/^./, c => (c === "0" ? "1" : "0"))}`);
      expect(stale, `${path} carries no generated-sha line`).not.toBe(copy);
      const problem = renderedCopyProblem(path, stale, ROOT);
      expect(problem, `${path}: a stale sha was not caught`).not.toBeNull();
      expect(problem).toContain(stale.split("\n").find(l => l.startsWith("generated-sha:"))!);
      expect(problem).toContain(COMMAND_TEMPLATES[path]);
      expect(problem).toContain(`\`${RERENDER_COMMAND}\``);
    }
  });

  test("the control: each committed copy reports no problem", () => {
    for (const path of COPIES) expect(renderedCopyProblem(path, read(path), ROOT), path).toBeNull();
  });

  test("each named template exists, and the named command is scaffold with --fix", () => {
    for (const path of COPIES) expect(existsSync(join(ROOT, COMMAND_TEMPLATES[path])), COMMAND_TEMPLATES[path]).toBe(true);
    const [bin, file, name, ...flags] = RERENDER_COMMAND.split(" ");
    expect([bin, file]).toEqual(["bun", "bin/rungate.ts"]);
    expect(Object.keys(CLI_COMMANDS)).toContain(name);
    expect(name).toBe("scaffold");
    expect(flags).toContain("--fix");
    expect(CLI_COMMANDS.scaffold.usage).toContain("[--fix]");
  });
});
