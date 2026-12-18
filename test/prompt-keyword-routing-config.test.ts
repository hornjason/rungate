/**
 * #4843 — the agent-to-prompt keyword routing is defined in config, not
 * hardcoded in the scaffold. Covers SC-385 (AGENT-BRIEF-TEMPLATE-SPEC.md).
 *
 * Two scaffold paths route a repo's prompt files to agents by keyword
 * (`scanPromptRouting` in lib/scanner.ts, `generateAgentBriefsStep` in
 * lib/scaffold/steps.ts). Both read their defaults from
 * `config/prompt-keywords.json` through `defaultPromptKeywords()`.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { defaultPromptKeywords } from "../lib/prompt-keywords";
import { scanProject } from "../lib/scanner";
import { generateAgentBriefsStep } from "../lib/scaffold/steps";

const REPO_ROOT = join(import.meta.dir, "..");
const AGENTS = ["marcus", "quinn", "rook", "serena", "aditi", "discovery"];

let scratch: string;
beforeAll(() => {
  scratch = mkdtempSync(join(tmpdir(), "rungate-prompt-keyword-routing-"));
});
afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

/** A consumer whose prompts are each named after an agent's first keyword. */
function consumer(name: string): { root: string; promptFor: Record<string, string> } {
  const root = join(scratch, name);
  mkdirSync(join(root, "prompts"), { recursive: true });
  writeFileSync(join(root, "package.json"), JSON.stringify({ name, version: "0.0.0" }));
  const promptFor: Record<string, string> = {};
  for (const [agent, keywords] of Object.entries(defaultPromptKeywords())) {
    const file = `${keywords[0]}.md`;
    writeFileSync(join(root, "prompts", file), `# ${keywords[0]} guide\n\nBody.\n`);
    promptFor[agent] = `prompts/${file}`;
  }
  return { root, promptFor };
}

describe("the packaged keyword config", () => {
  test("control: it reads as the six agents, each with keywords", () => {
    const keywords = defaultPromptKeywords();
    expect(Object.keys(keywords).sort()).toEqual([...AGENTS].sort());
    for (const agent of AGENTS) expect(keywords[agent].length, agent).toBeGreaterThan(0);
  });

  test("control: a malformed copy is refused, naming the file and the agent", () => {
    const bad = (name: string, doc: unknown): string => {
      const p = join(scratch, name);
      writeFileSync(p, JSON.stringify(doc));
      return p;
    };
    const empty = bad("empty-list.json", { marcus: [] });
    expect(() => defaultPromptKeywords(empty)).toThrow(/empty-list\.json.*marcus/);
    const array = bad("array.json", ["marcus"]);
    expect(() => defaultPromptKeywords(array)).toThrow(/array\.json/);
    const notList = bad("not-list.json", { rook: "security" });
    expect(() => defaultPromptKeywords(notList)).toThrow(/not-list\.json.*rook/);
    expect(() => defaultPromptKeywords(join(scratch, "absent.json"))).toThrow(/absent\.json/);
  });
});

describe("SC-385: the routing defaults live in config, not in the scaffold", () => {
  test("SC-385: neither router holds an agent key followed by an inline keyword list, and both read the config", () => {
    for (const file of ["lib/scanner.ts", "lib/scaffold/steps.ts"]) {
      const src = readFileSync(join(REPO_ROOT, file), "utf-8");
      for (const agent of AGENTS) {
        expect(src, `${file} holds an inline keyword list for ${agent}`)
          .not.toMatch(new RegExp(`\\b${agent}["']?\\s*:\\s*\\[\\s*["'\`]`));
      }
      expect(src, `${file} does not call defaultPromptKeywords()`).toContain("defaultPromptKeywords()");
    }
    expect(existsSync(join(REPO_ROOT, "config", "prompt-keywords.json"))).toBe(true);
  });

  test("SC-385: scanProject routes each prompt to the agent whose first configured keyword names it", () => {
    const { root, promptFor } = consumer("scan");
    const routing = scanProject(root).promptRouting;
    expect(Object.keys(routing).sort(), "the agents are not the ones the config names")
      .toEqual(Object.keys(defaultPromptKeywords()).sort());
    for (const [agent, file] of Object.entries(promptFor)) {
      expect(routing[agent].map(r => r.file), `${agent} was not given ${file}`).toContain(file);
    }
  });

  test("SC-385: generateAgentBriefsStep writes each agent a brief that names its prompt", () => {
    const { root, promptFor } = consumer("briefs");
    generateAgentBriefsStep(root, []);
    for (const [agent, file] of Object.entries(promptFor)) {
      const brief = join(root, ".claude", "agents", `${agent}.md`);
      expect(existsSync(brief), `no brief for ${agent}`).toBe(true);
      expect(readFileSync(brief, "utf-8"), `${agent}'s brief does not name ${file}`).toContain(file);
    }
  });
});
