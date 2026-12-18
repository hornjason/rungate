/**
 * The default agent-to-prompt keyword routing (SC-385).
 *
 * Which of a repo's prompt files an agent's brief points at is decided by
 * keywords in the prompt's file name. The defaults live in
 * `config/prompt-keywords.json`, not in the scaffold: both paths that route
 * prompts (`scanPromptRouting` and `generateAgentBriefsStep`) read them here,
 * so the two cannot drift. A consumer's `promptKeywords` is spread over these.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The keyword lists by agent. Reads the packaged file unless `path` is given;
 * throws, naming the file and the agent, when it is not a map of agent to a
 * non-empty list of non-empty strings.
 */
export function defaultPromptKeywords(
  path: string = join(dirname(fileURLToPath(import.meta.url)), "..", "config", "prompt-keywords.json"),
): Record<string, string[]> {
  let doc: unknown;
  try {
    doc = JSON.parse(readFileSync(path, "utf-8"));
  } catch (e) {
    throw new Error(`prompt keywords ${path} cannot be read: ${(e as Error).message}`);
  }
  if (doc === null || typeof doc !== "object" || Array.isArray(doc)) {
    throw new Error(`prompt keywords ${path} must be a map of agent to keyword list`);
  }
  const out: Record<string, string[]> = {};
  for (const [agent, keywords] of Object.entries(doc as Record<string, unknown>)) {
    if (
      !Array.isArray(keywords) ||
      keywords.length === 0 ||
      !keywords.every(k => typeof k === "string" && k.length > 0)
    ) {
      throw new Error(`prompt keywords ${path}: agent "${agent}" must have a non-empty list of keywords`);
    }
    out[agent] = [...(keywords as string[])];
  }
  if (Object.keys(out).length === 0) {
    throw new Error(`prompt keywords ${path} names no agent`);
  }
  return out;
}
