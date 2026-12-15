/**
 * A case set read as if every confirmation in it were proved (#4559).
 *
 * `parseIncidentCases` takes the confirmation records and refuses a confirmed
 * row they do not prove. A test about something else (scoring, a rate) wants
 * the set as written, so this builds a passing record for each confirmed row
 * and names its confirmer. The tests that are ABOUT the check do not use it.
 */
import { parseIncidentCases, type ConfirmationRecord, type IncidentCaseReading } from "../../lib/incident-cases";

/** The content of a row a record confirms (#4688): what a passing record carries beside its commit. */
export function confirmedContent(r: Record<string, unknown>): { incident: string; where: string[]; fixKind: string } {
  return { incident: r.incident as string, where: r.where as string[], fixKind: r.fixKind as string };
}

export function trusting(text: string): IncidentCaseReading {
  let rows: Record<string, unknown>[] = [];
  try {
    const cases = (JSON.parse(text) as { cases?: unknown } | null)?.cases;
    if (Array.isArray(cases)) {
      rows = cases.filter((r): r is Record<string, unknown> => typeof r === "object" && r !== null && typeof (r as { confirmedBy?: unknown }).confirmedBy === "string");
    }
  } catch {
    // The text is not JSON: the reader refuses it before it reads a record.
  }
  const records: ConfirmationRecord[] = rows.map(r => ({
    causedBy: r.causedBy as number,
    fixedBy: r.fixedBy as number,
    confirmedBy: r.confirmedBy as string,
    ...confirmedContent(r),
    commit: "0123456789abcdef0123456789abcdef01234567",
    authorLogin: r.confirmedBy as string,
    committerLogin: "web-flow",
    verified: true,
    reason: "valid",
  }));
  return parseIncidentCases(text, records, rows.map(r => r.confirmedBy as string));
}
