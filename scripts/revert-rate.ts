#!/usr/bin/env bun
/**
 * `rungate revert-rate` — reverts per merge over a window, with the git
 * command that produced the number printed beside it (#1660).
 *
 * A READING. Every reading exits 0, MEASURED or UNMEASURED, and an
 * UNMEASURED one prints its reasons and no rate: a shallow clone or an empty
 * window says nothing about a change, so it must never turn a run red. A bad
 * argument is the only refusal, and it reads nothing.
 *
 * The window defaults to the 30 days before now, printed as an instant, so
 * the command beside the rate re-runs over the same window.
 *
 * `--tiers` reads the same window for the tier-loosening criterion of the
 * code-review convergence spec (CRC-E9, #3105) instead: `readOutcomeRecord`
 * reads the outcome record, `ceilingsFromEvidence` replays it, and this
 * prints the window, N, where each tier stands and every git command that
 * produced the record. It passes no owner paths, because nothing in
 * production supplies them yet, and it says so. An UNMEASURED record prints
 * its reasons and no rung: every tier is strict, and a rung printed beside
 * "0 merge(s) read" would pass for a reading.
 */
import { resolve } from "path";

import {
  daysBefore,
  oneLine,
  readOutcomeRecord,
  readRevertRate,
  windowStart,
  type RevertRateReading,
  type RevertRateWindow,
} from "../lib/revert-rate";
import {
  CLEAN_OUTCOMES_PER_STEP,
  LOW_LADDER,
  SETTLE_DAYS,
  STRICT_STEP,
  ceilingsFromEvidence,
  type EvidenceCeilings,
  type OutcomeRecord,
} from "../lib/risk-tier";

/** A bad argument. The only non-zero exit: every reading exits 0. */
export const EXIT_REFUSED = 2;

export const DEFAULT_WINDOW_DAYS = 30;

const USAGE =
  "rungate revert-rate [--since <YYYY-MM-DD|ISO instant>] [--until <YYYY-MM-DD|ISO instant>] [--ref <ref>] [--project-root <dir>] [--tiers] [--json]   " +
  "(a reading always exits 0, UNMEASURED naming why; a bad argument exits 2)";

const VALUED = new Set(["--since", "--until", "--ref", "--project-root"]);

function refuse(message: string): number {
  console.error(`revert-rate: ${message} Nothing was read.\n${USAGE}`);
  return EXIT_REFUSED;
}

function render(r: RevertRateReading): string {
  const where = `on ${r.window.ref} since ${r.window.since}${r.window.until ? ` until ${r.window.until}` : ""}`;
  const lines: string[] = [];
  if (r.reading === "MEASURED") {
    lines.push(
      `revert-rate: MEASURED — ${r.reverts.length} revert(s) over ${r.merges} merge(s) ${where}: ` +
        `rate ${r.reverts.length}/${r.merges} = ${Number(r.rate!.toFixed(4))}`,
    );
  } else {
    lines.push(`revert-rate: UNMEASURED ${where} — ${r.unmeasuredReasons.map(oneLine).join("; ")}`);
  }
  for (const c of r.commands) lines.push(`command: ${c}`);
  for (const v of r.reverts) lines.push(`revert (${v.via}): ${v.sha.slice(0, 9)} ${v.date} ${v.subject}`);
  if (r.notCounted.length > 0) {
    lines.push(
      `not counted: ${r.notCounted.length} merge(s) whose "This reverts commit" lines all name a commit that had not ` +
        `landed on ${r.window.ref} before them (a branch reverting its own work):`,
    );
    for (const n of r.notCounted) lines.push(`  ${n.sha.slice(0, 9)} ${n.subject}`);
  }
  if (r.undecided.length > 0) {
    lines.push(`undecided: ${r.undecided.length} merge(s) carry "This reverts commit" and the ancestry that decides it was not read:`);
    for (const n of r.undecided) lines.push(`  ${n.sha.slice(0, 9)} ${n.subject}`);
  }
  return lines.join("\n");
}

const short = (sha: string): string => sha.slice(0, 9);

/** CRC-E9: the window, N, each tier's standing and the commands, from one record. */
function renderTiers(window: RevertRateWindow, record: OutcomeRecord, standing: EvidenceCeilings): string {
  const where = `on ${window.ref} since ${window.since}${window.until ? ` until ${window.until}` : ""}`;
  const lines: string[] = [];
  if (standing.evidence !== "MEASURED") {
    const why = record.unmeasuredReasons.length > 0 ? record.unmeasuredReasons.map(oneLine).join("; ") : standing.detail.join(" ");
    lines.push(`tier-standing: UNMEASURED ${where} — ${why}; every tier is strict`);
  } else {
    const reverts = record.outcomes.filter(o => o.reverts !== null);
    const tally = (t: EvidenceCeilings["tiers"]["low"]): string =>
      `${t.outcomes} merge(s) read, ${t.clean} clean since its last move or revert, ${t.reverts} revert(s) of its changes`;
    // MEDIUM and HIGH have one rung today; read it rather than print it, so a rung added later is not misreported.
    const only = (t: EvidenceCeilings["tiers"]["low"]): string => (t.step === STRICT_STEP ? "strict" : `rung ${t.step}`);
    lines.push(
      `tier-standing: MEASURED — ${record.outcomes.length} merge(s), ${reverts.length} revert(s) ${where}, as of ${record.asOf}`,
      `N: ${CLEAN_OUTCOMES_PER_STEP} clean outcome(s) loosen LOW one rung; a clean outcome is a merge that stood ` +
        `${SETTLE_DAYS} day(s) without a revert, and any revert snaps every tier to strict`,
      `low: rung ${standing.tiers.low.step} of ${LOW_LADDER.length - 1}, ceiling ${standing.low.maxFiles} file(s) and ` +
        `${standing.low.maxLines} line(s) — ${tally(standing.tiers.low)}`,
      `medium: ${only(standing.tiers.medium)}, its only rung (everything over LOW's ceiling) — ${tally(standing.tiers.medium)}`,
      `high: ${only(standing.tiers.high)}, its only rung (CRC-E4's floor) — ${tally(standing.tiers.high)}`,
      "owner paths: none given, so each merge is classified by its size and the CI-workflow floor alone",
    );
    const t = standing.tiers;
    const unclassified = record.outcomes.length - reverts.length - t.low.outcomes - t.medium.outcomes - t.high.outcomes;
    if (unclassified > 0) {
      lines.push(
        `unclassified: ${unclassified} merge(s) count toward no tier, because the classifier refused their change`,
      );
    }
    for (const o of reverts) {
      const named = o.reverts!.length > 0 ? `reverted ${o.reverts!.map(short).join(", ")}` : "names no landed commit";
      lines.push(`revert: ${short(o.sha)} ${o.date} ${named}`);
    }
    if (standing.unattributedReverts.length > 0) {
      lines.push(
        `unattributed: ${standing.unattributedReverts.length} revert(s) name no change the record holds a tier for: ` +
          standing.unattributedReverts.map(short).join(", "),
      );
    }
  }
  for (const c of record.commands) lines.push(`command: ${c}`);
  return lines.join("\n");
}

export function main(argv: readonly string[], now: Date = new Date()): number {
  const values: Record<string, string> = {};
  let json = false;
  let tiers = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--json") {
      json = true;
    } else if (a === "--tiers") {
      tiers = true;
    } else if (VALUED.has(a)) {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("-")) return refuse(`${a} needs a value after it.`);
      values[a] = next;
      i++;
    } else {
      return refuse(`unknown argument ${JSON.stringify(a)}.`);
    }
  }

  const since = values["--since"] === undefined ? daysBefore(now, DEFAULT_WINDOW_DAYS) : windowStart(values["--since"]);
  if (since === null) return refuse(`--since ${JSON.stringify(values["--since"])} is not a YYYY-MM-DD date or an ISO instant with Z or an offset.`);
  let until: string | undefined;
  if (values["--until"] !== undefined) {
    const u = windowStart(values["--until"]);
    if (u === null) return refuse(`--until ${JSON.stringify(values["--until"])} is not a YYYY-MM-DD date or an ISO instant with Z or an offset.`);
    until = u;
  }

  const root = resolve(values["--project-root"] ?? process.cwd());
  const window: RevertRateWindow = { ref: values["--ref"] ?? "HEAD", since, ...(until ? { until } : {}) };
  if (tiers) {
    const record = readOutcomeRecord(root, window, { now: () => now });
    const standing = ceilingsFromEvidence(record);
    console.log(
      json
        ? JSON.stringify({ window, cleanOutcomesPerStep: CLEAN_OUTCOMES_PER_STEP, settleDays: SETTLE_DAYS, record, standing }, null, 2)
        : renderTiers(window, record, standing),
    );
    return 0;
  }
  const reading = readRevertRate(root, window);
  console.log(json ? JSON.stringify(reading, null, 2) : render(reading));
  return 0;
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2));
