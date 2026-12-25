#!/usr/bin/env bun
/**
 * Run an AI review round's reviewer sessions at once — #5231 (CI plan row 7).
 *
 *   rungate ai-review-fanout --tree <dir> --prompt-file <file> --runs <n> \
 *     --out-dir <dir> --scratch <dir> --timeout-seconds <s> -- <reviewer> [args...]
 *
 * Each run gets its own copy of `--tree`, the prompt on its stdin (with
 * `@@AI_REVIEW_FINDINGS_PATH@@` replaced by that run's own draft path) and
 * `AI_REVIEW_FINDINGS_PATH` in its environment. Every decision is
 * `runFanout`'s in `lib/ai-review-fanout.ts`; this reads the call and prints
 * the summary, one JSON line last. A run that failed, hung or touched its copy
 * is data, not an exit: it leaves its draft path absent and the merge reads
 * the round partial. The one non-zero exit is a call this script cannot read.
 */

import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { fanoutReport, runFanout } from "../lib/ai-review-fanout";

/** The one non-zero exit: a call this script cannot read. */
export const FANOUT_REFUSED_EXIT = 2;

const USAGE =
  "usage: --tree <dir> --prompt-file <file> --runs <n> --out-dir <dir> --scratch <dir> --timeout-seconds <s> -- <reviewer> [args...]";

export async function main(argv: readonly string[], env: Record<string, string | undefined> = process.env): Promise<number> {
  let values: Record<string, string | undefined>;
  let positionals: string[];
  try {
    ({ values, positionals } = parseArgs({
      args: [...argv],
      options: {
        tree: { type: "string" },
        "prompt-file": { type: "string" },
        runs: { type: "string" },
        "out-dir": { type: "string" },
        scratch: { type: "string" },
        "timeout-seconds": { type: "string" },
      },
      allowPositionals: true,
    }) as { values: Record<string, string | undefined>; positionals: string[] });
  } catch (e) {
    console.error(`ai-review-fanout: ${(e as Error).message}`);
    return FANOUT_REFUSED_EXIT;
  }
  const runs = Number(values.runs);
  const seconds = Number(values["timeout-seconds"]);
  const missing = ["tree", "prompt-file", "out-dir", "scratch"].filter(k => (values[k] ?? "") === "");
  if (missing.length > 0 || positionals.length === 0 || !Number.isInteger(runs) || runs < 1 || !(seconds > 0 && seconds * 1000 <= 2147483647)) {
    console.error(`ai-review-fanout: ${USAGE}${missing.length > 0 ? ` (missing: ${missing.join(", ")})` : ""}`);
    return FANOUT_REFUSED_EXIT;
  }
  let prompt: string;
  try {
    prompt = readFileSync(values["prompt-file"] as string, "utf-8");
  } catch (e) {
    console.error(`ai-review-fanout: could not read the prompt — ${(e as Error).message}`);
    return FANOUT_REFUSED_EXIT;
  }
  const [command, ...args] = positionals;
  try {
    const summary = await runFanout({
      tree: values.tree as string,
      prompt,
      runs,
      reviewer: { command, args },
      outDir: values["out-dir"] as string,
      scratchDir: values.scratch as string,
      timeoutMs: seconds * 1000,
      env,
    });
    for (const line of fanoutReport(summary)) console.log(line);
    console.log(JSON.stringify(summary));
    return 0;
  } catch (e) {
    console.error(`ai-review-fanout: could not set the runs up — ${(e as Error).message}`);
    return FANOUT_REFUSED_EXIT;
  }
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
