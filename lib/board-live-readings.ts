/**
 * The live-board readings as one reading (ADR-042 Decisions 2 and 3, #3511).
 *
 * The plan's done items whose command reads the live GitHub Project board are
 * taken together, off the pull-request gate: on a push to main, on a schedule
 * and by dispatch. The reading reports and gates nothing, and it is never
 * silent: a short or unmeasured reading is written onto ONE open tracker
 * issue, edited in place, and the run exits non-zero.
 *
 * The commands are the plan's own (`project-state.json`'s `verify`), so the
 * plan stays the one place a done-condition lives (AGENTS.md rule 10). Which
 * items read the board is `LIVE_BOARD_ITEM_IDS` in lib/live-board-items.ts
 * (ADR-042 row 1, #3666); this file asks that and restates nothing.
 */

import { LIVE_BOARD_REREADS, COMMAND_NOT_FOUND, refusalExcerpt, rereadShort } from "./stage-ladder";
import { isLiveBoardItem, CURRENCY_READING_ENV, CURRENCY_READING_VALUE } from "./live-board-items";

/** The one issue's title: how the reading finds it again. */
export const LIVE_READING_TITLE = "Board live readings: latest reading (edited in place by board-live-readings.yml)";
/** The one issue's label. */
export const LIVE_READING_LABEL = "board-reading";

export interface LiveItem {
  id: string;
  what: string;
  verify: string;
}

export interface Take {
  status: number | null;
  stdout: string;
  stderr: string;
}

export type Status = "met" | "short" | "unmeasured";

export interface Outcome {
  id: string;
  status: Status;
  why: string;
}

/** Done, non-machine items whose command reads the live board, in plan order. */
export function liveItems(
  stages: readonly { items: readonly { id: string; what: string; done: boolean; verify: string | null; scope?: string }[] }[],
): LiveItem[] {
  const out: LiveItem[] = [];
  for (const stage of stages) {
    for (const item of stage.items) {
      if (!item.done || item.scope === "machine" || !item.verify) continue;
      if (isLiveBoardItem(item.id)) out.push({ id: item.id, what: item.what, verify: item.verify });
    }
  }
  return out;
}

/**
 * The project-state currency check, taken in this reading instead of on the
 * pull-request gate (ADR-042 Decision 6, #3695). It is not a plan item (the
 * plan file is the DA's, #296), so the reading adds it here and nothing
 * else restates it. Two cases run, not one: the readability case is what
 * stops an unreadable git log from reading as a pass in the comparison.
 */
export const CURRENCY_ID = "CURRENCY";
export const CURRENCY_WHAT = "project-state.json's newest session is not behind main's newest day of merges";
const CURRENCY_CASES = ["git is readable", "no PR has landed since the last recorded session"] as const;
export const CURRENCY_VERIFY = `${CURRENCY_READING_ENV}=${CURRENCY_READING_VALUE} bun test test/project-state-currency.test.ts -t "(${CURRENCY_CASES.join("|")})"`;
export const CURRENCY_ITEM: LiveItem = { id: CURRENCY_ID, what: CURRENCY_WHAT, verify: CURRENCY_VERIFY };

/**
 * Turn the currency test run's output into the reading lines {@link classifyTake}
 * reads: a failure of the comparison is SHORT; a run that did not run both
 * cases, or warned it could not read history, is UNMEASURED, because a pass
 * count of zero is the silent pass this reading exists to refuse.
 */
export function currencyTake(t: Take): Take {
  if (t.status === null || t.status === COMMAND_NOT_FOUND) return t;
  const text = `${t.stdout}\n${t.stderr}`;
  const lines = text.split("\n");
  const short = (msg: string): Take => ({ status: 1, stdout: `SHORT project-state currency: ${msg}\n`, stderr: "" });
  const unmeasured = (msg: string): Take => ({ status: 1, stdout: `UNMEASURED project-state currency: ${msg}\n`, stderr: "" });
  if (lines.some(l => /^\(fail\).*no PR has landed since the last recorded session/.test(l.trim()))) {
    const said = lines.map(l => l.trim()).find(l => /^error: .*newest session is dated/.test(l));
    // SHORT only when the comparison itself said the date is behind; any other failure of the case never read the date.
    if (said) return short(said.replace(/^error: /, ""));
    return unmeasured(`the comparison case failed without reporting a stale date, so it was not measured\n${refusalExcerpt(t.stdout, t.stderr)}`);
  }
  if (t.status !== 0) return unmeasured(`the currency test exited ${t.status} without failing the comparison\n${refusalExcerpt(t.stdout, t.stderr)}`);
  if (lines.some(l => /project-state currency: UNMEASURED/.test(l))) return unmeasured("the clone has no origin/main history to read");
  // bun prints no per-test line for a pass when its output is not a terminal; its summary count is what is there.
  const passed = Number(/^\s*(\d+) pass\s*$/m.exec(text)?.[1] ?? 0);
  if (passed < CURRENCY_CASES.length) return unmeasured(`only ${passed} of ${CURRENCY_CASES.length} currency cases ran and passed`);
  return { status: 0, stdout: "", stderr: "" };
}

/**
 * One take of one item. Exit 0 is met. A refusal that printed a `SHORT`
 * reading is short. Everything else that is not a pass (a refusal that read
 * nothing, a killed command, a missing program) is UNMEASURED: it never reads
 * as short and never as met (SUCCESS.md claim 4).
 */
export function classifyTake(id: string, r: Take): Outcome {
  const text = `${r.stdout}\n${r.stderr}`;
  const lines = (re: RegExp) => text.split("\n").filter(l => re.test(l)).map(l => l.trim());
  // Exit 0 is met, but board-conformance exits 0 over a report-only reading that is
  // short or unmeasured (#2951: uncounted by design). Met stays met; the lines are
  // kept in `why` and printed on the issue, so no non-met reading hides behind MET.
  if (r.status === 0) return { id, status: "met", why: lines(/^\s*(SHORT|UNMEASURED)\b/).join("\n") };
  const shorts = lines(/^\s*SHORT\b/);
  const unmeasured = lines(/^\s*UNMEASURED\b/);
  if (r.status === null) return { id, status: "unmeasured", why: "the command was killed before it exited (budget exceeded)" };
  if (r.status === COMMAND_NOT_FOUND) return { id, status: "unmeasured", why: `the program does not exist here (exit ${COMMAND_NOT_FOUND})` };
  if (shorts.length > 0) return { id, status: "short", why: [...shorts, ...unmeasured].join("\n") };
  if (unmeasured.length > 0) return { id, status: "unmeasured", why: unmeasured.join("\n") };
  return { id, status: "unmeasured", why: `exited ${r.status} and printed no reading line\n${refusalExcerpt(r.stdout, r.stderr)}` };
}

/**
 * Take every item, then re-take the ones still short, as the suite did for
 * the pull request gate (#3246): the tracker lags its own automation. An
 * unmeasured item is not re-read here, and a reading with no items is
 * UNMEASURED by {@link verdictOf}, never met.
 */
export function takeReading(
  items: readonly { id: string; verify: string }[],
  exec: (verify: string) => Take,
  wait: () => void,
  rounds: number = LIVE_BOARD_REREADS,
): Outcome[] {
  const byId = new Map<string, Outcome>();
  const shorts: { id: string; verify: string }[] = [];
  for (const it of items) {
    const o = classifyTake(it.id, exec(it.verify));
    byId.set(it.id, o);
    // The currency check is not re-read: a tracker lags its automation, a state file does not catch up in 30 seconds.
    if (o.status === "short" && it.id !== CURRENCY_ID) shorts.push(it);
  }
  rereadShort(
    shorts,
    (pending) => {
      const still: { id: string; verify: string }[] = [];
      for (const it of pending) {
        const o = classifyTake(it.id, exec(it.verify));
        byId.set(it.id, o);
        if (o.status === "short") still.push(it);
      }
      return still;
    },
    wait,
    rounds,
  );
  return items.map(it => byId.get(it.id)!);
}

export function verdictOf(outcomes: readonly Outcome[]): Status {
  if (outcomes.length === 0) return "unmeasured";
  if (outcomes.some(o => o.status === "short")) return "short";
  if (outcomes.some(o => o.status === "unmeasured")) return "unmeasured";
  return "met";
}

/** The refusal exits: one constant each, so a mutant can set it to 0. */
export const SHORT_EXIT = 1;
export const UNMEASURED_EXIT = 2;
export const RECORD_FAILED_EXIT = 3;
export function exitFor(v: Status): number {
  return v === "met" ? 0 : v === "short" ? SHORT_EXIT : UNMEASURED_EXIT;
}

/**
 * A code fence longer than any backtick run in `text`, so command output
 * (which carries board and issue titles anyone can edit) cannot close it and
 * render as markdown on an issue this workflow writes.
 */
export function fenceFor(text: string): string {
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map(r => r.length));
  return "`".repeat(Math.max(3, longest + 1));
}

/** Replace every occurrence of each secret value with `***`: an issue body is not masked the way a job log is. */
export function redact(text: string, secrets: readonly (string | undefined)[]): string {
  let out = text;
  for (const s of secrets) if (s && s.length >= 4) out = out.split(s).join("***");
  return out;
}

export interface Context {
  commit: string;
  runUrl: string;
  at: string;
  trigger: string;
}

/**
 * The issue body. Names no criterion id on purpose: the issue is a status
 * record, and one that named a criterion would stand in for the work that
 * carries it on the board's coverage reading.
 */
export function renderIssueBody(outcomes: readonly Outcome[], ctx: Context): string {
  const v = verdictOf(outcomes);
  const head =
    v === "met"
      ? "**MET**: every live-board reading was met."
      : v === "short"
        ? "**SHORT**: at least one live-board reading was short of its target."
        : "**UNMEASURED**: at least one live-board reading could not be taken, or none was. This is not a pass.";
  const section = (title: string, rows: readonly Outcome[]): string =>
    rows.length === 0
      ? ""
      : `\n### ${title} (${rows.length})\n\n` +
        rows
          .map(o => {
            const fence = fenceFor(o.why);
            return `- **${o.id}**\n\n${[fence, ...o.why.split("\n"), fence].map(l => `  ${l}`).join("\n")}\n`;
          })
          .join("\n");
  const count = (s: Status) => outcomes.filter(o => o.status === s).length;
  return [
    head,
    "",
    `- Commit read: \`${ctx.commit}\``,
    `- Run: ${ctx.runUrl}`,
    `- Read at: ${ctx.at} (${ctx.trigger})`,
    `- Items: ${outcomes.length} taken, ${count("met")} met, ${count("short")} short, ${count("unmeasured")} unmeasured`,
    section("Short", outcomes.filter(o => o.status === "short")),
    section("Unmeasured", outcomes.filter(o => o.status === "unmeasured")),
    section("Met, with readings the item does not count (report-only)", outcomes.filter(o => o.status === "met" && o.why !== "")),
    "",
    "---",
    "",
    "This issue is edited in place by `.github/workflows/board-live-readings.yml` (ADR-042 Decisions 2 and 3): do not close it, and do not file another. It reports and gates nothing; a short or unmeasured reading also turns that workflow's run red. It serves no criterion: it is a status record.",
  ].join("\n");
}

export interface Tracker {
  /** Numbers of every open issue carrying the fixed title and label. Throws when the tracker cannot be read. */
  findOpen(): number[];
  create(body: string): number;
  edit(n: number, body: string): void;
}

/** Edit the one open reading issue in place, or file it when there is none. Never files a second. */
export function upsertReadingIssue(t: Tracker, body: string): number {
  const open = [...t.findOpen()].sort((a, b) => a - b);
  if (open.length === 0) return t.create(body);
  t.edit(open[0]!, body);
  return open[0]!;
}
