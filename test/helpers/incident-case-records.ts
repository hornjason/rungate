/**
 * A case set read as if every confirmation in it were proved (#4559).
 *
 * `parseIncidentCases` takes the confirmation records and refuses a confirmed
 * row they do not prove. A test about something else (scoring, a rate) wants
 * the set as written, so this builds a passing record for each confirmed row
 * and names its confirmer. The tests that are ABOUT the check do not use it.
 */
import { parseIncidentCases, type ConfirmationRecord, type ConfirmationRecords, type IncidentCaseReading, type RowWriter } from "../../lib/incident-cases";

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
  return parseIncidentCases(text, records, matchingWriters(rows as { causedBy: number; fixedBy: number; confirmedBy: string }[], records), rows.map(r => r.confirmedBy as string));
}

/**
 * The last writers a clean history would show (#4796): each confirmed row last
 * written by the commit of the record for its value. For a test about something
 * other than the last-writer binding; the tests that are ABOUT it build their own.
 */
export function matchingWriters(rows: readonly { causedBy: number; fixedBy: number; confirmedBy: unknown }[], records: readonly ConfirmationRecord[]): RowWriter[] {
  return rows
    .filter(r => typeof r.confirmedBy === "string")
    .map(r => {
      const rec = records.find(x => x.causedBy === r.causedBy && x.fixedBy === r.fixedBy && x.confirmedBy === r.confirmedBy);
      return { causedBy: r.causedBy, fixedBy: r.fixedBy, commit: rec?.commit ?? null, confirmedBy: r.confirmedBy as string, onlyThisRow: true };
    });
}

/** `parseIncidentCases` over a set whose confirmed rows were last written by their records' commits. */
export function parseWithMatchingWriters(text: string, records: ConfirmationRecords, confirmers?: readonly string[]): IncidentCaseReading {
  let rows: { causedBy: number; fixedBy: number; confirmedBy: unknown }[] = [];
  try {
    const cases = (JSON.parse(text) as { cases?: unknown } | null)?.cases;
    if (Array.isArray(cases)) rows = cases.filter((r): r is { causedBy: number; fixedBy: number; confirmedBy: unknown } => typeof r === "object" && r !== null);
  } catch {
    // Not JSON: the reader refuses it before it reads a writer.
  }
  return parseIncidentCases(text, records, Array.isArray(records) ? matchingWriters(rows, records) : [], confirmers);
}
