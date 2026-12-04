#!/usr/bin/env bun
/**
 * `rungate board-intake-move --project <id> --item <id> --column <name>` —
 * move a board item to a column and verify it in both the item's field value
 * and the project's search index (#2193, part 1 of #2183). The logic, and
 * why each refusal exists, is in `lib/board-intake-move.ts`.
 *
 * Prints a `::notice` on success and a `::error` naming the cause on every
 * refusal (INDEX_TRUNCATED is a `::warning` and exit 0 unless
 * RUNGATE_REQUIRE_BOARD_INDEX is `true`, see `report`), so a workflow step that runs it shows the reason as an annotation.
 * An empty `--item` is accepted here and refused by the library as NO_ITEM,
 * which says which half of the intake failed.
 *
 * Relative imports are `../lib/` only, so a test can run a copy of it from a
 * temp directory.
 */
import { createGitHubClient } from "../lib/github";
import { moveToColumn } from "../lib/board-intake-move";

/** The one non-zero exit. Assigned once. */
export const EXIT_REFUSED = 1;

const USAGE = "rungate board-intake-move --project <node-id> --item <item-id> --column <name>";

export async function main(argv: readonly string[]): Promise<number> {
  const values: Record<string, string | undefined> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    const key = a.replace(/^--/, "");
    if (!["--project", "--item", "--column"].includes(a)) {
      console.error(`::error title=Board intake::unknown argument ${JSON.stringify(a)}. Usage: ${USAGE}. Nothing was read.`);
      return EXIT_REFUSED;
    }
    const next = argv[i + 1];
    if (next === undefined || next.startsWith("--")) {
      console.error(`::error title=Board intake::${a} needs a value after it. Usage: ${USAGE}. Nothing was read.`);
      return EXIT_REFUSED;
    }
    values[key] = next;
    i++;
  }
  for (const required of ["project", "column"]) {
    if (!values[required]) {
      console.error(`::error title=Board intake::--${required} is required. Usage: ${USAGE}. Nothing was read.`);
      return EXIT_REFUSED;
    }
  }
  // A missing or refused credential is a refusal with its own message, not a
  // stack trace (review of PR #2194).
  let client: ReturnType<typeof createGitHubClient>;
  try {
    client = createGitHubClient();
  } catch (e) {
    console.error(`::error title=Board intake::no GitHub client, so nothing was read or written: ${(e as Error).message}`);
    return EXIT_REFUSED;
  }
  // The library names every fault it can; this is the last line, so nothing
  // reaches the workflow log as a stack trace (review of PR #2194).
  let result: Awaited<ReturnType<typeof moveToColumn>>;
  try {
    result = await moveToColumn(
      { projectId: values.project!, itemId: values.item ?? "", column: values.column! },
      {
        graphql: (query, variables) => client.graphql(query, variables),
        sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
        log: line => console.log(line),
      },
    );
  } catch (e) {
    console.error(`::error title=Board intake::the move stopped on an unexpected fault, so the item's Status is UNKNOWN: ${(e as Error)?.message ?? String(e)}`);
    return EXIT_REFUSED;
  }
  return report(result, { out: line => console.log(line), err: line => console.error(line) });
}

/** The consumer switch: exactly the string `true` makes an UNMEASURED index reading fatal. */
export const REQUIRE_BOARD_INDEX_VARIABLE = "RUNGATE_REQUIRE_BOARD_INDEX";

/**
 * Print a result as its annotation and return the exit code. Every refusal is
 * an `::error` and a non-zero exit, except INDEX_TRUNCATED (the item's index
 * membership is UNMEASURED, not absent): it is a `::warning` naming UNMEASURED
 * and exit 0, unless `RUNGATE_REQUIRE_BOARD_INDEX` is exactly `true`, which
 * turns it back into an `::error` and exit 1 (#3684, config-access.md: the
 * consumer decides whether UNMEASURED is fatal). INDEX_LAGGING and OVERWRITTEN
 * always fail.
 */
export function report(
  result: Awaited<ReturnType<typeof moveToColumn>>,
  io: { out: (line: string) => void; err: (line: string) => void },
  env: Record<string, string | undefined> = process.env,
): number {
  if (result.ok) {
    io.out(`::notice title=Board intake::${result.message}`);
    return 0;
  }
  if (result.reason === "INDEX_TRUNCATED" && env[REQUIRE_BOARD_INDEX_VARIABLE] !== "true") {
    io.out(`::warning title=Board intake (UNMEASURED)::${result.message} Set the variable ${REQUIRE_BOARD_INDEX_VARIABLE} to true to make this fatal.`);
    return 0;
  }
  io.err(`::error title=Board intake::${result.message}`);
  return EXIT_REFUSED;
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
