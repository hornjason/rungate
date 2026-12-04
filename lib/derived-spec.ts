/**
 * Whether a spec file's bytes are authored by a person or produced by a
 * generator — and therefore whether any rungate write path may touch them
 * (#1286).
 *
 * On 2026-10-22 `bunx rungate audit-specs --fix` injected 39 lines of
 * `<!-- REVIEW: unmatched (...) -->` into a consumer's `specs/POV-SPEC.md`.
 * That file is produced by the consumer's own `scripts/sync-spec.ts` and
 * hash-pinned by its `test/spec-drift.test.ts`, so the edit broke the
 * recorded `body-sha256` and reddened their suite — and the next
 * `sync-spec.ts` run would have discarded it regardless. The write was
 * simultaneously destructive and futile.
 *
 * The file said so, in English, on line 12: `<!-- DERIVED FILE — do not edit
 * here.` `--fix` edited it on line 355. **A consumer who does the right thing
 * and labels a derived file got nothing for it**, because the label had no
 * reader. That is the gap this module closes.
 *
 * ## Why a frontmatter key and not the English sentence
 *
 * Matching the prose is the cheapest wrong fix, and it is wrong in the
 * direction nobody sees. The sentence has no spelling: `DERIVED FILE`,
 * `Managed by X — do not edit`, `DO NOT EDIT`, the same words reflowed across
 * a line break, the same words in another language. You cannot enumerate it,
 * and every widening of the pattern buys a false positive — at which point
 * `--fix` silently stops working on a spec somebody wrote by hand, which is
 * the same class of silent failure in the other direction.
 *
 * rungate's own tree already holds both traps:
 *
 *   - `specs/bootstrap-data-flow/consumer-requirements.md` carries
 *     `# Managed by rungate — do not edit.` **twice, inside fenced code
 *     blocks**, quoting generated CI as an illustration.
 *   - `specs/SPEC-TEMPLATE.md` carries `<!-- BEGIN GENERATED PATTERNS -->`,
 *     which delimits a *region* and says nothing about the file.
 *
 * A loose `do not edit` grep stops fixing both of those and reports nothing.
 *
 * ## Why not `generated-sha`, which already exists
 *
 * Because it means the opposite thing. `generated-sha` is **rungate's own**
 * provenance stamp, and `decideRuleWrite` (`lib/rule-provenance.ts`) reads a
 * stamp matching the body as permission to **overwrite** — `action: "update"`,
 * *"harness-written and untouched since"*. Reusing that key here would make
 * one key authorise a write in the rules path and forbid one in the spec
 * path.
 *
 * The fact being declared is different: **a generator that is not rungate
 * owns these bytes.** Foreign ownership, not harness provenance. So it gets
 * its own key, and the key's value names the generator, because a refusal
 * that cannot say where to make the edit instead is a refusal nobody can act
 * on.
 *
 * ## The three readings
 *
 * | reading | `mayWrite` | because |
 * |---|---|---|
 * | `derived` | no | `generated-by:` is declared; permanent and unambiguous |
 * | `unprotected` | no | only a prose marker; caught, but by a detector that is deliberately too narrow to rely on |
 * | `authored` | yes | nothing claims a generator owns it |
 *
 * `unprotected` is the honest middle. The prose detector below is scoped hard
 * — an HTML comment, in the document head, outside code fences — precisely so
 * it cannot eat the two authored specs named above. A detector that narrow
 * **will** miss some real derived file, so a file it does catch is reported
 * as UNPROTECTED and told to declare the key: we held the write this time,
 * and that is not a guarantee you should build on.
 *
 * Refusing is the safe direction either way. A derived file wrongly preserved
 * costs a line in a report. A derived file wrongly written costs the
 * consumer's suite, and the edit is thrown away at the next regeneration.
 *
 * ## One relative import, and the mutant trees carry it
 *
 * `test/derived-spec-guard.test.ts` and `test/spec-write-chokepoint.test.ts`
 * build a mutant copy of this file in an `mkdtemp` directory and run the real
 * write path against it. A relative import the copier did not carry would
 * make that mutant die on module resolution, and a mutant that failed to load
 * is indistinguishable from a guard that held —
 * `.claude/rules/checks-must-be-able-to-fail.md`. So the one import here,
 * `./markdown-fence` (#2135), is copied into both trees, and the guard test
 * asserts it is the only one.
 */

import { readFences } from "./markdown-fence";

/** The frontmatter key by which a file declares which generator produces it. */
export const DERIVED_KEY = "generated-by";

export type DerivedStatus = "authored" | "derived" | "unprotected";

export interface DerivedReading {
  status: DerivedStatus;
  /** What regenerates the file. Present exactly when `status` is `derived`. */
  generator?: string;
  /** The prose that was read. Present exactly when `status` is `unprotected`. */
  evidence?: string;
}

const FRONTMATTER = /^---\n([\s\S]*?)\n---\n/;

/**
 * Phrases that declare a whole FILE produced, as opposed to a region of one.
 *
 * `generated file` and `generated by` are in; a bare `generated` is not —
 * `<!-- BEGIN GENERATED PATTERNS -->` is a section delimiter and must not read
 * as a declaration about the document.
 */
const PROSE_DECLARATIONS = [
  /\bdo\s+not\s+edit\b/i,
  /\bdon'?t\s+edit\b/i,
  /\bderived\s+file\b/i,
  /\bgenerated\s+file\b/i,
  /\bgenerated\s+by\b/i,
];

/**
 * Fenced blocks hold examples OF markers, never markers. Each fenced line is
 * blanked, so the head's line structure is kept. The grammar is
 * `lib/markdown-fence.ts`'s (#2135): the regex this replaced ended a ````
 * block at its first ``` content line.
 */
function stripFences(text: string): string {
  const lines = text.split("\n");
  const { roles } = readFences(lines);
  return lines.map((line, i) => (roles[i] === "prose" ? line : "")).join("\n");
}

/**
 * The part of the document a whole-file declaration can live in.
 *
 * Everything after the frontmatter, up to the first ATX heading or the first
 * criterion line — whichever comes first. A marker below the first heading is
 * talking about a section, which is the `SPEC-TEMPLATE.md` case.
 *
 * **Fences come out BEFORE the boundary is looked for, not after.** A fenced
 * block quoting YAML, shell or Python holds lines beginning `# `, which is
 * also an ATX heading — so searching the raw body ends the head inside the
 * fence and a real marker below it is never read. That is a miss in the
 * unsafe direction: the file reads as authored and `--fix` writes it.
 *
 * It also made the fenced-example case below pass for the wrong reason, which
 * is the shape `.claude/rules/checks-must-be-able-to-fail.md` calls *green on
 * the exit code, witnessing the wrong mechanism*: the fence was never
 * stripped, the head simply stopped before it. Both cases in
 * `test/derived-spec-guard.test.ts` now turn on this ordering.
 */
function documentHead(content: string): string {
  const body = stripFences(content.replace(FRONTMATTER, ""));
  const lines = body.split("\n");
  const end = lines.findIndex((l) => /^#{1,6}\s/.test(l) || /^\s*- \[[ xX]\]/.test(l));
  return (end === -1 ? lines : lines.slice(0, end)).join("\n");
}

/** The first head HTML comment that declares the file produced, or null. */
function proseDerivedMarker(content: string): string | null {
  const head = documentHead(content);
  // indexOf, not `/<!--[\s\S]*?-->/g`: that pattern rescans to the end of the
  // head from every `<!--` that never closes (CodeQL js/polynomial-redos, #3643).
  for (let open = head.indexOf("<!--"); open !== -1; ) {
    const close = head.indexOf("-->", open + 4);
    if (close === -1) break; // no later opener can close either
    const comment = head.slice(open, close + 3);
    if (PROSE_DECLARATIONS.some((re) => re.test(comment))) {
      return comment.split("\n")[0].trim();
    }
    open = head.indexOf("<!--", close + 3);
  }
  return null;
}

/** What the file claims about who produces it. */
export function readDerivedDeclaration(content: string): DerivedReading {
  const fm = FRONTMATTER.exec(content);
  if (fm) {
    const declared = new RegExp(`^${DERIVED_KEY}:[ \\t]*(.*?)[ \\t]*$`, "m").exec(fm[1]);
    if (declared) {
      // A key present with no value still declares the file produced. It just
      // cannot say by what, and the refusal says so rather than guessing.
      const generator = declared[1].replace(/^["']|["']$/g, "").trim();
      return { status: "derived", generator: generator || "(declared, unnamed)" };
    }
  }

  const prose = proseDerivedMarker(content);
  if (prose) return { status: "unprotected", evidence: prose };

  return { status: "authored" };
}

/**
 * THE decision. One site, one line, consulted by every rungate write path
 * that edits a spec in place.
 *
 * Deliberately the only place the three readings turn into a yes or a no. A
 * caller comparing `status` itself would be a second decider, which no
 * mutation of this one could disable — the fourth shape in
 * `.claude/rules/checks-must-be-able-to-fail.md`. `test/derived-spec-guard.test.ts`
 * asserts the comparison below appears exactly once in this file, so the
 * mutant it builds cannot be held up by a surviving copy.
 */
export function mayWrite(reading: DerivedReading): boolean {
  return reading.status === "authored";
}

/**
 * Why a file was not written, in one line naming the file and the reason.
 *
 * A `--fix` that silently skips a file is the same defect as one that
 * silently writes it, so there is no code path that refuses quietly.
 */
export function skipLine(specFile: string, reading: DerivedReading): string {
  if (reading.status === "derived") {
    return (
      `DERIVED: ${specFile} not written — frontmatter declares ` +
      `\`${DERIVED_KEY}: ${reading.generator}\`. Edit the source and regenerate.`
    );
  }
  return (
    `UNPROTECTED: ${specFile} not written — read as derived from prose only ` +
    `(${reading.evidence}). Prose is not a reliable declaration: add ` +
    `\`${DERIVED_KEY}: <generator>\` to its frontmatter.`
  );
}
