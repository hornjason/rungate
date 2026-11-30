/**
 * An ADR's three copies of its plan agree (#3149).
 *
 * An ADR with a plan types it three times: the criteria it quotes under
 * `## Criteria`, the spec lines those quotes come from, and the Decomposition
 * table whose rows `plan-issues --decompose` files. Nothing compared them, so
 * ADR-031 (#3056) went through five review rounds, each finding one more copy
 * out of step. This is that comparison, as one pure function the merge audit
 * (`scripts/audit-closing-references.ts`) asks about every accepted ADR a pull
 * request changes.
 *
 * What it refuses:
 *
 * - a Decomposition table the parser refuses, which includes a Blocked by
 *   cell that names no row (the parser's own reasons, so there is one decider);
 * - a plan with no `## Criteria` section;
 * - a quote whose text is not its spec line's text;
 * - a quoted or tabled criterion id no spec under `specs/` states;
 * - a tabled criterion id the Criteria section does not quote.
 *
 * A quote is a list item `- <id>: <text>`, as the ADR template writes it, or
 * `- <id> (<where>): <text>`, as ADR-031 wrote its own. The lines after it
 * that continue it are the ones `parseCriteria` would join to a spec line.
 * Whitespace runs read as one space and both ends are trimmed; nothing else
 * is normalised, so a backtick or a full stop the spec line lacks is a
 * difference.
 */

import { hasPlanTable, parseDecompositionPlan } from "./issue-decomposition";
import { parseCriteria } from "./spec-evidence";

/** One spec file: its path from the repository root, and its text. */
export interface SpecDocument {
  readonly path: string;
  readonly text: string;
}

/** The heading the quotes sit under: `## Criteria`, with or without words after it. */
const QUOTE_SECTION = /^## Criteria\b/;

/** A quote's list item, in the criterion id shape `parseCriteria` reads. */
const QUOTE = /^- ([A-Z]+(?:-[A-Z]?\d+)+)(?:\s*\([^)]*\))?:\s*(.*)$/;

const squash = (s: string): string => s.replace(/\s+/g, " ").trim();

/** Every quote under the ADR's `## Criteria` heading, or `null` when it has no such heading. */
function quotesIn(adr: string): { id: string; text: string; line: number }[] | null {
  const lines = adr.split("\n");
  const start = lines.findIndex(l => QUOTE_SECTION.test(l));
  if (start === -1) return null;
  let end = start + 1;
  while (end < lines.length && !/^#{1,2} /.test(lines[end]!)) end++;
  const quotes: { id: string; text: string; line: number }[] = [];
  for (let i = start + 1; i < end; i++) {
    const m = QUOTE.exec(lines[i]!);
    if (!m) continue;
    // Read with the spec's own reader, as a criterion line, so the lines that
    // continue a quote are exactly the ones that continue the spec line it
    // copies: an indented sub-bullet joins both (review of #3167), and an
    // annotation such as `needs:` joins neither.
    const [read] = parseCriteria([`- [ ] ${m[1]}: ${m[2]}`, ...lines.slice(i + 1, end)].join("\n"));
    quotes.push({ id: m[1]!, text: squash(read!.text), line: i + 1 });
  }
  return quotes;
}

/**
 * Every way this ADR's plan disagrees with itself or with the specs, one
 * sentence each; `[]` when it agrees, or when it carries no plan table.
 * THE one binding the merge audit asks, so a mutation of it is observable.
 */
export function adrPlanAgreementViolations(adr: string, specs: readonly SpecDocument[]): string[] {
  if (!hasPlanTable(adr)) return [];
  const out: string[] = [];

  const plan = parseDecompositionPlan(adr);
  for (const r of plan.rejected) out.push(`Decomposition line ${r.line} cannot be read: ${r.why}`);
  for (const why of plan.unmeasuredReasons) out.push(`the Decomposition table is refused: ${why}`);

  const stated = new Map<string, { where: string; text: string }[]>();
  for (const s of specs) {
    for (const c of parseCriteria(s.text)) {
      stated.set(c.id, [...(stated.get(c.id) ?? []), { where: `${s.path}:${c.line}`, text: squash(c.text) }]);
    }
  }

  const tabled = [...new Set(plan.rows.map(r => r.criterion))];
  for (const id of tabled) {
    if (!stated.has(id)) out.push(`the table names ${id}, which no spec under specs/ states`);
  }

  const quotes = quotesIn(adr);
  if (quotes === null) {
    out.push(
      `the plan has no \`## Criteria\` section; quote each criterion the table names (${tabled.join(", ")}) ` +
        `there as a \`- <id>: <text>\` line, copied from its spec line`,
    );
    return out;
  }
  for (const q of quotes) {
    const lines = stated.get(q.id);
    if (lines === undefined) {
      out.push(`line ${q.line} quotes ${q.id}, which no spec under specs/ states`);
    } else if (!lines.some(l => l.text === q.text)) {
      out.push(
        `line ${q.line} quotes ${q.id} as ${JSON.stringify(q.text)}, and ` +
          lines.map(l => `${l.where} states ${JSON.stringify(l.text)}`).join("; "),
      );
    }
  }
  const quoted = new Set(quotes.map(q => q.id));
  for (const id of tabled) {
    if (!quoted.has(id)) out.push(`the table names ${id}, and the Criteria section does not quote it as a \`- ${id}: …\` line`);
  }
  return out;
}
