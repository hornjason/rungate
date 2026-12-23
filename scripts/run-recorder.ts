#!/usr/bin/env bun
/**
 * The run recorder's entry (ADR-046 Amendment A1, decision 4; #5167): prove a `needs: run`
 * criterion by the one command its own spec block declares.
 *
 *   bun scripts/run-recorder.ts --spec specs/BOARD-FLOW-SPEC.md --criterion SC-2640 [--project <dir>]
 *
 * It reads the `reading: <command>` line from main, runs it here, and writes
 * `proved-by: run <date> <command>` (and the tick) only on exit 0, from main's tip and not
 * before the window that opens at the commit that set the line. It takes no command and no exit code
 * from its caller: a flag that would carry either is refused by name.
 */
import { join } from "node:path";
import { recordReading } from "../lib/run-recorder.ts";
import { flipCheckboxes, withProofLine } from "./sync-sc-status.ts";

/** The one exit code every refusal routes through. */
export const RUN_RECORDER_REFUSAL_EXIT = 1;

function refuse(message: string): never {
  process.stderr.write(`run-recorder: not recorded: ${message}\n`);
  process.exit(RUN_RECORDER_REFUSAL_EXIT);
}

/** Flags that would hand the recorder the command or its result: refused, never read (decision 4c). */
const CALLER_SUPPLIED = new Set(["--command", "--cmd", "--run", "--reading", "--exit", "--exit-code", "--status", "--code", "--result"]);

function parseArgs(argv: readonly string[]): { spec: string; criterion: string; project: string } {
  const out: { spec?: string; criterion?: string; project: string } = { project: process.cwd() };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i]!;
    if (CALLER_SUPPLIED.has(flag)) {
      refuse(`${flag} is refused: the recorder takes no command and no exit code from its caller, it reads the command from main and runs it itself`);
    }
    const value = argv[i + 1];
    if (flag !== "--spec" && flag !== "--criterion" && flag !== "--project") refuse(`unknown argument ${flag}`);
    if (value === undefined || value.startsWith("--")) refuse(`${flag} needs a value`);
    i++;
    if (flag === "--spec") out.spec = value;
    else if (flag === "--criterion") out.criterion = value;
    else out.project = value;
  }
  if (out.spec === undefined) refuse("--spec <path of the spec, relative to the project> is required");
  if (out.criterion === undefined) refuse("--criterion <id> is required");
  return { spec: out.spec, criterion: out.criterion, project: out.project };
}

const args = parseArgs(process.argv.slice(2));
const specPath = args.spec.replace(/^\.\//, "");
const dir = specPath.includes("/") ? specPath.slice(0, specPath.lastIndexOf("/")) : ".";
const file = specPath.slice(specPath.lastIndexOf("/") + 1);

const done = recordReading({
  root: args.project,
  spec: specPath,
  id: args.criterion,
  now: new Date(),
  // UTC-INTENTIONAL: the window opens at an instant and a proof is dated after it, so the day is the UTC one. A reading is a dated observation; the UTC day it was taken, since the window opens at an instant and a proof is dated after it.
  date: new Date().toISOString().slice(0, 10),
  writer: withProofLine,
  flip: (id, proof) => flipCheckboxes(file, [id], join(args.project, dir), false, new Map([[id, proof]])),
});
if ("refusal" in done) refuse(done.refusal);
process.stdout.write(`recorded ${args.criterion}: proved-by: ${done.proof}\n`);
