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
 */
import { resolve } from "path";

import { daysBefore, readRevertRate, windowStart, type RevertRateReading } from "../lib/revert-rate";

/** A bad argument. The only non-zero exit: every reading exits 0. */
export const EXIT_REFUSED = 2;

export const DEFAULT_WINDOW_DAYS = 30;

const USAGE =
  "rungate revert-rate [--since <YYYY-MM-DD|ISO instant>] [--until <YYYY-MM-DD|ISO instant>] [--ref <ref>] [--project-root <dir>] [--json]   " +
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
    lines.push(`revert-rate: UNMEASURED ${where} — ${r.unmeasuredReasons.join("; ")}`);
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

export function main(argv: readonly string[], now: Date = new Date()): number {
  const values: Record<string, string> = {};
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--json") {
      json = true;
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
  const reading = readRevertRate(root, { ref: values["--ref"] ?? "HEAD", since, ...(until ? { until } : {}) });
  console.log(json ? JSON.stringify(reading, null, 2) : render(reading));
  return 0;
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2));
