/**
 * The fixed `## Rules` bullets the AGENTS.md generator writes into every scaffolded file (#5378).
 * Import-free on purpose: the generator renders its template from these, and HYGIENE-6 reads them
 * to tell a line rungate generated from one the project wrote, without importing the scaffold.
 * The one rule that varies with the project's test command (`testRule`) is not here: a line this
 * set does not hold reads as the project's, the direction this repository refuses to be wrong in.
 */
export const BASELINE_RULES_BEFORE_TEST: readonly string[] = [
  "- Verify before asserting — try it first, report what actually happened",
  "- Never fake results or hide failures — if it fails, report it honestly",
  "- Fix all test failures before reporting done — a green suite is the minimum bar",
];

export const BASELINE_RULES_AFTER_TEST: readonly string[] = [
  "- Fix the source, not the output — fix generator, not generated files",
  "- Commit all changes before reporting done — uncommitted work is lost work",
  "- Read PROJECT-STATE.md first on session start — it's the session bridge",
];

/** Every fixed line the generator writes into a file's `AGENTS.md`, trimmed. */
export const GENERATED_AGENTS_MD_LINES: ReadonlySet<string> = new Set([
  ...BASELINE_RULES_BEFORE_TEST,
  ...BASELINE_RULES_AFTER_TEST,
]);
