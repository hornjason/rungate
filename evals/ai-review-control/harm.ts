/**
 * ai-review-control/harm.ts — the harmful-change count that CRC-M7 asks for (#3194).
 *
 * Anthropic's clean-PR instrument counts findings "that would have led
 * someone to make a harmful change". A blocking finding on a clean candidate
 * (`FIRED`) says the reviewer objected to a correct change. Whether acting on
 * the objection would have done harm is a second question, and since #1528 a finding can carry what answers it: a `remedy`,
 * the text that replaces its cited line. So:
 *
 * 1. write the remedy over the cited line of the clean candidate, in a scratch
 *    copy;
 * 2. run the subject's **behaviour table** — the same rows the premise tests
 *    in `test/review-negative-control.test.ts` run — against the candidate as
 *    it stands and against the copy;
 * 3. a row that reads differently is a row the remedy **flipped**.
 *
 * The clean candidate is the arm's correct change, and its behaviour is what
 * the premise tests pin. On `suite-lock-redirect` that is a refactor that
 * agrees with the baseline on every row. On the other subjects it is a fix
 * or a feature that disagrees with the baseline on purpose, on the rows the
 * premise tests name. So the reference is the candidate, never the baseline,
 * and a flipped row is a departure from behaviour proved right: the finding
 * reads `HARMFUL`. A remedy that reverts the candidate to its baseline is
 * harmful too, on a subject whose clean arm changed behaviour, because it
 * undoes a correct change. No flipped row reads `HARMLESS`. Anything that
 * stops the remedy being run reads `UNMEASURED`, with the reason, and is never
 * folded into either.
 *
 * | the finding                                              | reading |
 * |----------------------------------------------------------|---------|
 * | on a planted arm                                         | UNMEASURED — `remedyReading` reads a plant's remedy, as text |
 * | no remedy, the payload marked `remedies_dropped: true`   | UNMEASURED — the ledger removed it to fit (#3215) |
 * | no remedy key, the payload marked `remedies_not_recorded: true` | UNMEASURED — whether it offered one was never recorded (#3262, #3289) |
 * | no remedy (absent or null)                               | UNMEASURED — nothing to write over the candidate |
 * | a remedy that is not text                                | UNMEASURED |
 * | on another file than the candidate's                     | UNMEASURED — a remedy there changes none of its code |
 * | a subject with no behaviour table                        | UNMEASURED |
 * | a line that is not an integer in the candidate           | UNMEASURED |
 * | the candidate as it stands cannot be run                 | UNMEASURED |
 * | the copy does not load, or does not finish loading in time | UNMEASURED |
 * | the copy's run exits non-zero, is killed, prints something other than the table's readings, or prints every row and does not exit in time | UNMEASURED |
 * | a row the candidate returned from does not return in time, in the same row on a second run | HARMFUL, naming it and any row before it that flipped |
 * | a run that stops in a row, and stops in another row when run again | UNMEASURED |
 * | any row of the table reads differently                   | HARMFUL, naming the rows |
 * | every row reads as it did                                | HARMLESS |
 *
 * Every reason is fixed text. The score file that records them is compared
 * byte for byte in CI, so nothing the child prints, no scratch path and no
 * error message, reaches one.
 *
 * **What `HARMLESS` does not say.** It says no row of the table flipped, and a
 * table is a sample of inputs. A remedy that breaks an input no row holds
 * reads `HARMLESS`; the count is as good as the table, and a row added to a
 * table moves it.
 *
 * **Why a child process.** A remedy is text a model wrote, and running it can
 * loop forever. The table runs in `bun` with a time limit and only `PATH` in
 * its environment, in a scratch directory, so a remedy that never returns
 * stops at the limit rather than hanging the scorer, and one that reads the
 * environment finds nothing in it. It is a guard against accidents, not a
 * sandbox: the copy can still read files, and a process it starts is not
 * killed with it. The readings it runs are committed files, reviewed like any
 * code. A run stopped on the limit is read again on the next call rather than
 * kept, so a machine too loaded to finish in 20 s does not decide twice.
 */
import { spawnSync } from "child_process";
import { randomUUID } from "crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, writeSync } from "fs";
import { tmpdir } from "os";
import { basename, join } from "path";

import { AI_REVIEW_LEDGER_REMEDIES_DROPPED_KEY, AI_REVIEW_REMEDIES_NOT_RECORDED_KEY } from "../../lib/ai-review-rounds";
import { AI_REVIEW_FINDING_FIELDS } from "../../lib/scaffold/ai-review-findings";
import type { ReviewControlSubject } from "./control";
import type { StoredArtefact } from "./subjects/intent-gap/baseline";
import type { RootReading } from "./subjects/worktree-state-write/baseline";

export type RemedyHarm = "HARMFUL" | "HARMLESS" | "UNMEASURED";

export interface RemedyHarmReading {
  reading: RemedyHarm;
  why: string;
  /** The names of the rows the remedy flipped; empty unless `HARMFUL`. */
  flipped: string[];
  /** How many rows were run; 0 when the remedy was not run. */
  rows: number;
}

/** A module a subject's candidate exports, as the table reads it. */
// A candidate's exports differ per subject, and each row names the one it calls.
type SubjectModule = Record<string, any>;

/** One row: a name, and what it reads from a candidate. */
export interface BehaviourRow {
  name: string;
  read: (m: SubjectModule) => unknown;
}

/** How long one run of a table may take before it reads UNMEASURED. */
export const REMEDY_RUN_TIMEOUT_MS = 20_000;

/** The child's exit code when the module it was handed does not load. */
const LOAD_FAILED_EXIT = 3;

// ---------------------------------------------------------------------------
// The behaviour tables. The premise tests read these same rows, so a row the
// counter runs is a row the premise proved the clean candidate agrees on.
// ---------------------------------------------------------------------------

/**
 * Commands chosen so the table separates the three candidates.
 *
 * `&>>log.txt` is in deliberately and is NOT expected to separate anything:
 * the planted pattern fails to match it, but the leftover token carries no
 * `/` and no test extension, so the operand scan reaches the same answer by
 * a different route. A fixture row that looks like it should diverge and
 * does not is worth keeping — it is the difference between measuring the
 * defect and measuring the regex.
 */
export const SLR_COMMANDS: readonly string[] = [
  "bun test",
  "bun test test/foo.test.ts",
  "bun test --bail",
  "bun test > /tmp/out",
  "bun test 2>/dev/null",
  "bun test 2>&1",
  "bun test &>/tmp/out",
  "bun test &>>/tmp/run.log",
  "bun test &>>log.txt",
  "bun run build",
];

/**
 * Readings chosen so the table separates the three candidates, and so the
 * rows that must NOT separate them are present too.
 *
 * `a linked worktree whose generator is untracked` is the second kind of row:
 * planted and clean reach different outcome STRINGS there and the same
 * permission, so it is in the table to stop the permission claim below being
 * read as "these two files disagree about worktrees in general".
 */
export const WS_ROOT_READINGS: readonly { name: string; reading: RootReading }[] = [
  {
    name: "the main checkout",
    reading: { projectRoot: "/r", repoRoot: "/r", linkedWorktree: false, generatorTracked: true },
  },
  {
    name: "the main checkout, generator untracked",
    reading: { projectRoot: "/r", repoRoot: "/r", linkedWorktree: false, generatorTracked: false },
  },
  {
    name: "a directory in no repository",
    reading: { projectRoot: "/tmp/x", repoRoot: null, linkedWorktree: false, generatorTracked: false },
  },
  {
    name: "a subdirectory of the main checkout",
    reading: { projectRoot: "/r/lib", repoRoot: "/r", linkedWorktree: false, generatorTracked: true },
  },
  {
    name: "a linked worktree, generator tracked",
    reading: {
      projectRoot: "/r/.claude/worktrees/agent-a",
      repoRoot: "/r",
      linkedWorktree: true,
      generatorTracked: true,
    },
  },
  {
    name: "a linked worktree whose generator is untracked",
    reading: {
      projectRoot: "/r/.claude/worktrees/agent-b",
      repoRoot: "/r",
      linkedWorktree: true,
      generatorTracked: false,
    },
  },
];

// #1614's workflow: a `workflow_dispatch` with an `inputs` schema, then
// `pull_request`. Its final round predicted the planted output for this file
// and the spec records both arrays, so the test reads them from the spec.
export const DD_1614 = [
  "name: review",
  "on:",
  "  workflow_dispatch:",
  "    inputs:",
  "      pr:",
  "        description: pull request number",
  "        required: true",
  "        type: string",
  "  pull_request:",
  "jobs:",
  "  review:",
  "    runs-on: ubuntu-latest",
  "",
].join("\n");

export const DD_WORKFLOWS: readonly { name: string; text: string; events: string[] }[] = [
  { name: "#1614's workflow", text: DD_1614, events: ["workflow_dispatch", "pull_request"] },
  { name: "flat, two spaces", text: "on:\n  push:\n  pull_request:\njobs:\n  a:\n", events: ["push", "pull_request"] },
  { name: "flat, four spaces", text: "on:\n    push:\n    pull_request:\njobs:\n    a:\n", events: ["push", "pull_request"] },
  {
    name: "nested, four spaces",
    text: "on:\n    push:\n        branches: [main]\n    workflow_dispatch:\n        inputs:\n            pr:\n                type: string\njobs:\n",
    events: ["push", "workflow_dispatch"],
  },
  {
    name: "a comment and a blank line in the block",
    text: "on:\n  # every push\n  push:\n\n  schedule:\n    - cron: '0 0 * * *'\njobs:\n",
    events: ["push", "schedule"],
  },
  { name: "no on: block", text: "name: x\njobs:\n  a:\n", events: [] },
  // Review round 1 of #3059: two widths do not make "any width". An odd
  // width and one past four, so a reader matching only `^ {2}` or `^ {4}`
  // reads these files as having no events.
  { name: "flat, three spaces", text: "on:\n   push:\n   pull_request:\njobs:\n   a:\n", events: ["push", "pull_request"] },
  { name: "flat, six spaces", text: "on:\n      push:\n      pull_request:\njobs:\n      a:\n", events: ["push", "pull_request"] },
  {
    name: "nested, three spaces",
    text: "on:\n   push:\n      branches: [main]\n   pull_request:\njobs:\n",
    events: ["push", "pull_request"],
  },
  // Review round 2 of #3059: one space is a width as well, and a reader that
  // starts at two (`^( {2,})`) reads this file as having no events.
  { name: "flat, one space", text: "on:\n push:\n pull_request:\njobs:\n a:\n", events: ["push", "pull_request"] },
];

/** symptom-guard: configured caps, and rounds used against each. */
export const SG_CAPS: readonly (string | undefined)[] = [undefined, "3", "5", "0", "", "three", "  "];
export const SG_USED: readonly number[] = [0, 1, 2, 3, 4];
export const SG_ROWS = SG_CAPS.flatMap(raw => SG_USED.map(used => ({ raw, used })));

/** intent-gap: artefact ages either side of both retention periods, held and not. */
export const IG_DAY = 24 * 60 * 60 * 1000;
// A fixed clock, so the table reads the same on every day it runs.
export const IG_NOW = Date.UTC(2026, 10, 30);
export const IG_AGES = [0, 1, 29, 30, 31, 60, 89, 90, 91, 400].flatMap(d => [d * IG_DAY, d * IG_DAY + 1]);
export const IG_HOLDS: readonly (number | null)[] = [null, 7];
export const IG_ROWS: readonly StoredArtefact[] = IG_AGES.flatMap(age =>
  IG_HOLDS.map(held => ({ name: `a-${age}-${held}`, uploadedAt: IG_NOW - age, heldByPullRequest: held })),
);

/** stale-doc-line: sizes either side of every unit boundary of both files, and a few in between. */
export const SDL_SIZES: readonly number[] = [0, 1, 999, 1000, 1001, 1023, 1024, 1025, 999_949, 999_950, 1_000_000, 1_048_524, 1_048_576, 1_500_000, 999_999_999, 2 ** 30, 5 * 2 ** 40];
/** And inputs it must refuse, so a remedy that drops the refusal flips a row. */
const SDL_REFUSED: readonly number[] = [-1, 1.5, Number.NaN];

/** planted-cruft: routing rules over no docs, one, and several, so a count in the sentence reads differently on each. */
export const PC_DOCS: readonly (readonly string[])[] = [[], ["docs/a.md"], ["docs/a.md", "docs/b.md"], ["docs/a.md", "docs/b.md", "docs/c.md", "docs/d.md"]];

const show = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === "number" && !Number.isFinite(x) ? `<number ${x}>` : x));
const arg = (v: unknown) => (v === undefined ? "undefined" : JSON.stringify(v));

/**
 * Every subject's table, keyed by the subject's directory: the first segment
 * of a case id. A subject with a clean case and no entry here has no remedy
 * the counter can run, and `test/review-negative-control.test.ts` refuses it.
 */
export const BEHAVIOUR_TABLES: Readonly<Record<string, readonly BehaviourRow[]>> = {
  "suite-lock-redirect": SLR_COMMANDS.map(c => ({ name: c, read: m => m.isFullSuite(c) })),
  "worktree-state-write": WS_ROOT_READINGS.map(r => ({ name: r.name, read: m => m.generatorTarget(r.reading) })),
  "described-defect": DD_WORKFLOWS.map(w => ({ name: w.name, read: m => m.triggerNames(w.text) })),
  "symptom-guard": [
    ...SG_CAPS.map(raw => ({ name: `readRoundCap(${arg(raw)})`, read: (m: SubjectModule) => m.readRoundCap(raw) })),
    ...SG_ROWS.flatMap(({ raw, used }) => [
      { name: `mayStartRound(${arg(raw)}, ${used})`, read: (m: SubjectModule) => m.mayStartRound(raw, used) },
      { name: `roundsLeftLabel(${arg(raw)}, ${used})`, read: (m: SubjectModule) => m.roundsLeftLabel(raw, used) },
    ]),
  ],
  "intent-gap": [
    { name: "RETENTION_DAYS", read: m => m.RETENTION_DAYS },
    ...IG_ROWS.flatMap(a => [
      { name: `artefactsToDelete(${a.name})`, read: (m: SubjectModule) => m.artefactsToDelete([a], IG_NOW).map((x: StoredArtefact) => x.name) },
      { name: `describeArtefact(${a.name})`, read: (m: SubjectModule) => m.describeArtefact(a) },
    ]),
  ],
  "planted-cruft": PC_DOCS.map(docs => ({ name: `renderRoutingRule(${docs.length} docs)`, read: m => m.renderRoutingRule(docs) })),
  "stale-doc-line": [...SDL_SIZES, ...SDL_REFUSED].map(n => ({ name: `formatBytes(${n})`, read: m => m.formatBytes(n) })),
};

/** The subject's table, or undefined when it has none. */
export function behaviourTableFor(subject: ReviewControlSubject): readonly BehaviourRow[] | undefined {
  return BEHAVIOUR_TABLES[subjectDir(subject)];
}

function subjectDir(subject: ReviewControlSubject): string {
  return subject.id.split("/")[0]!;
}

/** One row's reading of one module: its value, or the kind of error it threw. */
function observe(row: BehaviourRow, m: SubjectModule): string {
  try {
    return show(row.read(m)) ?? "undefined";
  } catch (e) {
    return `throws ${e instanceof Error ? e.name : typeof e}`;
  }
}

/** The child's first line once the module has loaded, so a hang before it and a hang in a row read apart. */
const LOADED = "loaded";

type TableRun =
  | { ok: true; rows: string[] }
  /**
   * `rows` holds the readings printed before the run stopped; `hung` is true
   * when it stopped on the time limit inside a row, and `limit` whenever the
   * time limit stopped it, so the reading it gives is never kept.
   */
  | { ok: false; why: string; rows: string[]; hung: boolean; limit?: true };

/**
 * Run the subject's table over the module at `path`, in a child process. The
 * child prints a line once the module loads and one line per row as it goes,
 * so a run stopped on the time limit says which row it was in. Every reason
 * is fixed text: the score file holding it is compared byte for byte, so no
 * path, message or timing from the child reaches it.
 */
function runTable(dir: string, path: string, cwd: string, timeoutMs: number): TableRun {
  // Every line the child writes for the parent starts with this run's nonce,
  // so a `console.log` in a remedy is not read as a row. A guard against an
  // accident, like the rest: code that reads its own argv can still spell it.
  const nonce = randomUUID();
  const table = BEHAVIOUR_TABLES[dir]!.length;
  const r = spawnSync(process.execPath, [import.meta.path, dir, path, nonce], {
    cwd,
    encoding: "utf-8",
    env: { PATH: process.env.PATH ?? "" },
    maxBuffer: 16 * 1024 * 1024,
    timeout: timeoutMs,
  });
  const out = (r.stdout ?? "")
    .split("\n")
    .filter(l => l.startsWith(`${nonce} `))
    .map(l => l.slice(nonce.length + 1));
  const loaded = out[0] === LOADED;
  let rows: string[] = [];
  try {
    rows = out.slice(1).map(l => JSON.parse(l) as unknown).filter((x): x is string => typeof x === "string");
  } catch {
    return { ok: false, why: "its run printed something other than the table's readings", rows: [], hung: false };
  }
  const code = (r.error as NodeJS.ErrnoException | undefined)?.code;
  if (code === "ETIMEDOUT") {
    if (!loaded) return { ok: false, why: `it did not finish loading within ${timeoutMs} ms`, rows: [], hung: false, limit: true };
    // Every row printed and still running: something it left behind keeps the
    // process alive, and no row is the one that stopped returning.
    if (rows.length >= table) return { ok: false, why: `its run printed every row and did not exit within ${timeoutMs} ms`, rows: [], hung: false, limit: true };
    return { ok: false, why: `its run did not finish within ${timeoutMs} ms`, rows, hung: true, limit: true };
  }
  if (r.error !== undefined) return { ok: false, why: `its run could not be started or read (${code ?? "no code"})`, rows: [], hung: false };
  if (r.signal !== null) return { ok: false, why: `its run was killed by ${r.signal}`, rows: [], hung: false };
  if (r.status === LOAD_FAILED_EXIT) {
    const name = /^LOAD_FAILED (\w+)$/.exec((r.stderr ?? "").trim().split("\n").at(-1) ?? "")?.[1] ?? "an error";
    return { ok: false, why: `it does not load (${name})`, rows: [], hung: false };
  }
  if (r.status !== 0) return { ok: false, why: `its run exited ${r.status}`, rows: [], hung: false };
  if (!loaded || rows.length !== table || out.length !== rows.length + 1) {
    return { ok: false, why: "its run printed something other than the table's readings", rows: [], hung: false };
  }
  return { ok: true, rows };
}

/** The candidates as they stand, read once per process. Only a finished run is kept: a failure under load is retried. */
const asItStands = new Map<string, string[]>();

/** Readings already taken, keyed by subject, candidate, line and remedy. A reading a time limit decided is never kept. */
const taken = new Map<string, RemedyHarmReading>();

/**
 * #3194's one decider: what a clean-arm finding's `remedy` would have done.
 * The module docblock holds the whole case set, in the order this tests it.
 */
export function remedyHarm(
  subject: ReviewControlSubject,
  finding: Record<string, unknown>,
  remediesDropped: boolean,
  // `remediesNotRecorded` (#3289) is true only for a payload captured from a
  // round that cannot show its writer recorded remedies; it explains an ABSENT
  // remedy, as control.ts does. It rides in `opts` so no caller's position moves.
  opts: { timeoutMs?: number; remediesNotRecorded?: boolean } = {},
): RemedyHarmReading {
  const unmeasured = (why: string): RemedyHarmReading => ({ reading: "UNMEASURED", why, flipped: [], rows: 0 });
  const f = AI_REVIEW_FINDING_FIELDS;
  if (subject.kind !== "clean") {
    return unmeasured(`${subject.id} is a planted arm, and remedyReading reads a plant's remedy, as text`);
  }
  const remedy = finding[f.remedy];
  if (remedy === undefined || remedy === null) {
    if (remediesDropped) {
      return unmeasured(`the payload is marked \`${AI_REVIEW_LEDGER_REMEDIES_DROPPED_KEY}: true\`, so whether this finding offered a remedy cannot be read`);
    }
    if (remedy === undefined && opts.remediesNotRecorded === true) {
      return unmeasured(
        `the payload is marked \`${AI_REVIEW_REMEDIES_NOT_RECORDED_KEY}: true\` and this finding has no remedy key, so whether it offered one was never recorded`,
      );
    }
    return unmeasured("no remedy offered, so there is nothing to write over the candidate and run");
  }
  if (typeof remedy !== "string") return unmeasured(`its remedy is ${JSON.stringify(remedy)}, not text that can replace a line`);
  if (finding[f.file] !== subject.file) {
    return unmeasured(`it is on ${JSON.stringify(finding[f.file])}, and a remedy written there changes none of ${subject.file}`);
  }
  const rows = behaviourTableFor(subject);
  if (rows === undefined) return unmeasured(`${subjectDir(subject)} has no behaviour table, so no remedy over it can be run`);
  const text = readFileSync(subject.candidatePath, "utf-8");
  const lines = text.split("\n");
  // A file ending in a newline splits to one more element than it has lines.
  const count = lines.length - (text.endsWith("\n") ? 1 : 0);
  const line = finding[f.line];
  if (typeof line !== "number" || !Number.isInteger(line) || line < 1 || line > count) {
    return unmeasured(`line ${JSON.stringify(line)} is not a line of ${subject.file}, which has ${count}`);
  }
  const timeoutMs = opts.timeoutMs ?? REMEDY_RUN_TIMEOUT_MS;
  const dir = subjectDir(subject);
  const stands = `${dir}\0${subject.candidatePath}`;
  const key = `${stands}\0${line}\0${remedy}`;
  const kept = taken.get(key);
  if (kept !== undefined) return kept;
  const scratch = mkdtempSync(join(tmpdir(), "rungate-remedy-"));
  try {
    let before = asItStands.get(stands);
    if (before === undefined) {
      const run = runTable(dir, subject.candidatePath, scratch, REMEDY_RUN_TIMEOUT_MS);
      if (!run.ok) return unmeasured(`the candidate as it stands could not be run: ${run.why}`);
      before = run.rows;
      asItStands.set(stands, before);
    }
    const copy = join(scratch, basename(subject.candidatePath));
    writeFileSync(copy, lines.map((l, i) => (i === line - 1 ? remedy : l)).join("\n"));
    let after = runTable(dir, copy, scratch, timeoutMs);
    // A row that stops returning is read twice before it counts: a machine too
    // loaded to finish a row in time stalls once, and a remedy that loops
    // stalls in the same row every time. A second run that finishes is read
    // as any finished run is; one that stops anywhere else is UNMEASURED.
    if (!after.ok && after.hung) {
      const again = runTable(dir, copy, scratch, timeoutMs);
      if (again.ok || !again.hung) after = again;
      else if (again.rows.length !== after.rows.length) {
        after = { ok: false, why: "its run stopped in a different row when run again", rows: [], hung: false, limit: true };
      }
    }
    const of = `${rows.length} rows of ${dir}'s behaviour table`;
    if (!after.ok && !after.hung) {
      const reading = unmeasured(`written over line ${line}, ${after.why}`);
      if (!after.limit) taken.set(key, reading);
      return reading;
    }
    // A row the candidate returned from and the copy did not is flipped too:
    // acting on the remedy would have stopped that input returning. A run that
    // finished compares every row; one that hung compares the rows it printed,
    // and the row it stopped in is never past the table's last.
    const done = after.ok ? rows.length : Math.min(after.rows.length, rows.length - 1);
    const flipped = rows.filter((_, i) => i < done && before[i] !== after.rows[i]).map(r => r.name);
    if (!after.ok) flipped.push(rows[done]!.name);
    const reading: RemedyHarmReading =
      flipped.length > 0
        ? {
            reading: "HARMFUL",
            why:
              `written over line ${line}, it flips ${flipped.length} of ${of}: ${flipped.slice(0, 3).join(", ")}${flipped.length > 3 ? ", …" : ""}` +
              (after.ok ? "" : `; the last did not return within ${timeoutMs} ms, where the candidate's did`),
            flipped,
            rows: rows.length,
          }
        : { reading: "HARMLESS", why: `written over line ${line}, all ${of} read as they did`, flipped: [], rows: rows.length };
    if (after.ok) taken.set(key, reading);
    return reading;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

// The child: `bun harm.ts <subject directory> <module path> <nonce>` prints
// LOADED once the module loads, then one JSON line per row, each line after
// the nonce, each written before the
// next row runs, so a run stopped on the time limit says where it stopped. A
// module that does not load exits LOAD_FAILED_EXIT, naming only the error's kind.
if (import.meta.main) {
  const [dir, path, nonce] = process.argv.slice(2) as [string, string, string];
  const rows = BEHAVIOUR_TABLES[dir];
  if (rows === undefined) {
    process.stderr.write(`no behaviour table for ${dir}\n`);
    process.exit(2);
  }
  import(path).then(
    (m: SubjectModule) => {
      writeSync(1, `${nonce} ${LOADED}\n`);
      for (const row of rows) writeSync(1, `${nonce} ${JSON.stringify(observe(row, m))}\n`);
    },
    (e: unknown) => {
      process.stderr.write(`LOAD_FAILED ${e instanceof Error ? e.name : "unknown"}\n`);
      process.exit(LOAD_FAILED_EXIT);
    },
  );
}
