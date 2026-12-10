#!/usr/bin/env bun
/**
 * `rungate guardrail-rates` — the revert rate and the incident rate over a
 * window and over the window of the same length before it, and whether
 * either rose (#3231, a slice of #3143). `lib/guardrail-rates.ts` says what
 * each rate counts.
 *
 * A READING. Every reading exits 0, TRIPPED, HELD or UNMEASURED: it reports
 * a rise, it does not refuse a merge on one. A bad argument is the only
 * refusal, and it reads nothing.
 *
 * The current window defaults to the 30 days before now. `--since` alone
 * runs to now, and `--until` alone starts 30 days before it. Both edges are
 * printed as instants, so the commands beside the rates re-run over the
 * same windows.
 */
import { resolve } from "path";

import { readGuardrail, type GuardrailReading, type IncidentRateReading } from "../lib/guardrail-rates";
import { daysBefore, windowStart, type RevertRateReading } from "../lib/revert-rate";

/** A bad argument. The only non-zero exit: every reading exits 0. */
export const EXIT_REFUSED = 2;

export const DEFAULT_WINDOW_DAYS = 30;

const USAGE =
  "rungate guardrail-rates [--since <YYYY-MM-DD|ISO instant>] [--until <YYYY-MM-DD|ISO instant>] --ref <ref> [--project-root <dir>] [--json]   " +
  "(a reading always exits 0, UNMEASURED naming why; a bad argument, a missing --ref included, exits 2)";

const VALUED = new Set(["--since", "--until", "--ref", "--project-root"]);

function refuse(message: string): number {
  console.error(`guardrail-rates: ${message} Nothing was read.\n${USAGE}`);
  return EXIT_REFUSED;
}

function side(r: RevertRateReading | IncidentRateReading, count: number): string {
  if (r.reading === "MEASURED") return `${count}/${r.merges} = ${Number(r.rate!.toFixed(4))}`;
  return `UNMEASURED (${r.unmeasuredReasons.join("; ")})`;
}

function render(g: GuardrailReading): string {
  const at = g.sha ? `on ${g.ref} at ${g.sha.slice(0, 9)}` : `on ${g.ref}`;
  const own = g.unmeasuredReasons.length > 0 ? ` — ${g.unmeasuredReasons.join("; ")}` : "";
  const { revert, incident } = g;
  const lines = [
    `guardrail-rates: ${g.verdict} ${at}: previous ${g.previous.since}..${g.previous.until} against current ` +
      `${g.current.since}..${g.current.until}${own}`,
    `revert rate: ${revert.trend} — previous ${side(revert.previous, revert.previous.reverts.length)}, ` +
      `current ${side(revert.current, revert.current.reverts.length)}`,
    `incident rate: ${incident.trend} — previous ${side(incident.previous, incident.previous.incidents.length)}, ` +
      `current ${side(incident.current, incident.current.incidents.length)}`,
  ];
  for (const v of revert.current.reverts) lines.push(`revert (${v.via}): ${v.sha.slice(0, 9)} ${v.date} ${v.subject}`);
  for (const [name, r] of [["previous", revert.previous], ["current", revert.current]] as const) {
    if (r.notCounted.length + r.undecided.length === 0) continue;
    lines.push(
      `revert lines in the ${name} window: ${r.notCounted.length} merge(s) not counted and ${r.undecided.length} undecided — ` +
        `rungate revert-rate --since ${r.window.since} --until ${r.window.until} --ref ${r.window.ref} lists them`,
    );
  }
  for (const i of incident.current.incidents) lines.push(`incident: #${i.causedBy} fixed by #${i.fixedBy} (${i.fixKind})`);
  if (incident.current.unconfirmed + incident.previous.unconfirmed > 0) {
    lines.push(
      `unconfirmed: ${incident.current.unconfirmed} row(s) fixed in the current window and ` +
        `${incident.previous.unconfirmed} in the previous await a person's confirmation; a window holding one reads UNMEASURED`,
    );
  }
  if (incident.current.unnumbered + incident.previous.unnumbered > 0) {
    lines.push(
      `no pull request: ${incident.current.unnumbered} merge(s) in the current window and ` +
        `${incident.previous.unnumbered} in the previous name none, so no case can be matched to them`,
    );
  }
  const commands = [
    ...g.commands,
    ...revert.previous.commands,
    ...revert.current.commands,
    ...incident.previous.commands,
    ...incident.current.commands,
  ];
  for (const c of commands) lines.push(`command: ${c}`);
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

  // No default: HEAD in a pull request worktree is the PR's own branch, so a bare run would
  // report the branch's rates as main's (#4283).
  const ref = values["--ref"];
  if (ref === undefined) {
    return refuse(
      "--ref <ref> is required (for example --ref origin/main, or the pull request's base): " +
        "HEAD in a pull request worktree is the pull request's own branch, not main.",
    );
  }

  const notADate = (flag: string) =>
    refuse(`${flag} ${JSON.stringify(values[flag])} is not a YYYY-MM-DD date or an ISO instant with Z or an offset.`);
  const until = values["--until"] === undefined ? daysBefore(now, 0) : windowStart(values["--until"]);
  if (until === null) return notADate("--until");
  const since =
    values["--since"] === undefined ? daysBefore(new Date(until), DEFAULT_WINDOW_DAYS) : windowStart(values["--since"]);
  if (since === null) return notADate("--since");
  if (Date.parse(until) <= Date.parse(since)) {
    return refuse(`the window ${since}..${until} ends where it starts or before it.`);
  }

  const root = resolve(values["--project-root"] ?? process.cwd());
  const reading = readGuardrail(root, { ref, since, until });
  console.log(json ? JSON.stringify(reading, null, 2) : render(reading));
  return 0;
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2));
