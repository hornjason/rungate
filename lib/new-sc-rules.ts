/**
 * The rules a new success-criterion line must pass (#3973).
 *
 * One list, read by two places: the generator of `.claude/rules/specs-routing.md`
 * renders it as the "New SC lines must" list, and `lib/sc-guard.ts` types each
 * refusal's `rule` field from it. A worker editing a spec used to learn these
 * one refusal at a time (rg-w381-712172d9, on #3913).
 *
 * No imports: the generator and the guard both load this file.
 *
 * `guard: true` means `validateNewSCs` itself refuses on it, so a result
 * carrying that id exists. `guard: false` means a census test or the SC
 * allocator enforces it, named in `enforcedBy`.
 */
export const NEW_SC_RULES = [
  {
    id: "matchable-or-behavioral",
    guard: true,
    onlyWithSpec: "CODE-REVIEW-CONVERGENCE-SPEC.md",
    text:
      "State it so a pattern in `config/matcher-registry.json` matches " +
      "(`bun scripts/create-sc.ts --list` shows them), or end it with `(behavioral)`.",
    enforcedBy: "`validateNewSCs` in `lib/sc-guard.ts`, run by `hooks/SpecSCGuard.hook.ts` on every spec edit",
  },
  {
    id: "reserved-id",
    guard: false,
    onlyWithSpec: "CODE-REVIEW-CONVERGENCE-SPEC.md",
    text:
      "Take its id from a block reserved in `specs/sc-reservations.json`: " +
      "allocate with `bun scripts/create-sc.ts --spec <spec> --pattern <name> --params '<json>'`, never by typing the next number.",
    enforcedBy:
      "the allocator, `scripts/create-sc.ts` (`lib/sc-reservations.ts`), which hands out ids only from a reserved block; nothing refuses a hand-typed id",
  },
  {
    id: "crc-bucket",
    guard: false,
    onlyWithSpec: "CODE-REVIEW-CONVERGENCE-SPEC.md",
    text:
      "A new `CRC-` criterion in `specs/CODE-REVIEW-CONVERGENCE-SPEC.md` needs exactly one bucket: " +
      "an entry under `### Not done — the remainder` (or another bucket's section) in the same edit.",
    enforcedBy:
      "`test/code-review-convergence-spec.test.ts`, \"every criterion is accounted for in exactly one bucket\"",
  },
  {
    id: "dated-number",
    guard: false,
    onlyWithSpec: "CODE-REVIEW-CONVERGENCE-SPEC.md",
    text:
      "A bullet that states a number in `specs/CODE-REVIEW-CONVERGENCE-SPEC.md`'s `## Measured non-obvious facts` " +
      "or `### Not done — the remainder` section (the only two it is checked in) names the date it was read, " +
      "the run, the commit or the command that gives it again.",
    enforcedBy: "`unretakeableBullets` in `test/code-review-convergence-spec.test.ts`",
  },
] as const;

export type NewSCRuleId = (typeof NEW_SC_RULES)[number]["id"];

/** The ids `validateNewSCs` itself can refuse on. */
export type GuardRuleId = Extract<(typeof NEW_SC_RULES)[number], { guard: true }>["id"];

/** The heading the generated rule file puts the list under. */
export const NEW_SC_RULES_HEADING = "New SC lines must";

/** The list as the rule file shows it: one numbered item per rule, each naming its enforcing check. */
export function renderNewSCRules(specFiles: readonly string[]): string {
  // Every rule here names a file only rungate's own tree has (its scripts/,
  // specs/sc-reservations.json, hooks/, or its CRC spec), so each is listed only
  // where rungate's CRC spec exists: this generator also writes a consumer's
  // rule file, and a consumer's agent would read paths it does not have.
  const items = NEW_SC_RULES.filter(
    r => !("onlyWithSpec" in r) || specFiles.includes(r.onlyWithSpec),
  ).map((r, i) => `${i + 1}. **${r.id}** — ${r.text} Enforced by ${r.enforcedBy}.`);
  if (items.length === 0) return "";
  return `## ${NEW_SC_RULES_HEADING}\n\n${items.join("\n")}\n`;
}
