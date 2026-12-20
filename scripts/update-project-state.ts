#!/usr/bin/env bun
/**
 * Render PROJECT-STATE.md from project-state.json (one-way, never parses markdown).
 *
 * Usage:
 *   bun scripts/update-project-state.ts              # Sync SC status from specs + render
 *   bun scripts/update-project-state.ts --skip-tests # Same but skip test count update
 *   bun scripts/update-project-state.ts --new-session # Append session N+1 (#4092): number, date, merged list and first
 *                                                    # merge from git; its summary, suite and narrative are left to
 *                                                    # the writer, and `--check` refuses until they are written
 */

import { existsSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { execSync, spawnSync } from "child_process";

/** How many sessions the handoff shows. One site, so the count can be mutated. */
const RENDERED_SESSIONS = 3;
import {
  PROJECT_STATE_ZONE,
  SESSION_PLACEHOLDER,
  GENERATED_ITEM_LABELS,
  boundedPriorities,
  hasGeneratedNarrative,
  generatedItemLabel,
  issueNumber,
  missingStateVerdict,
  projectStateDay,
  projectStateViolations,
  readSession,
  selectRecentSessions,
  sessionDatingViolations,
  sessionPlaceholderViolations,
} from "../lib/project-state-shape";
import { localCalendarDay } from "../lib/local-calendar-day";
import { withoutAmbientGitOverrides } from "../lib/git-isolation";
import { openImprovements, stageLadderViolations, type Stage } from "../lib/stage-ladder";

/**
 * The one exit code every refusal here routes through, per
 * `.claude/rules/checks-must-be-able-to-fail.md`. Declared once so a test can
 * build a mutant with it set to 0 and watch the refusals stop refusing.
 */
export const PROJECT_STATE_REFUSE_EXIT = 1;

const ROOT = join(import.meta.dir, "..");
const STATE_JSON = join(ROOT, "project-state.json");
const STATE_MD = join(ROOT, "PROJECT-STATE.md");
/** `--check`: compare the markdown with a render of the record, and write nothing (#2818). */
const CHECK = process.argv.slice(2).includes("--check");
/** `--new-session`: append session N+1, its mechanical parts read from git (#4092). */
const NEW_SESSION = process.argv.slice(2).includes("--new-session");
// #4160: an unknown flag, `--help` included, is no request to run: it prints usage before any state is read or written.
// `--skip-tests` is documented in the header and passed by ProjectStateSync.hook.ts and the generated pre-commit hook; it is accepted and changes nothing here.
const UNKNOWN_FLAGS = process.argv.slice(2).filter(a => a !== "--check" && a !== "--new-session" && a !== "--skip-tests");
if (UNKNOWN_FLAGS.length > 0) {
  console.error(`project-state: unknown argument${UNKNOWN_FLAGS.length === 1 ? "" : "s"}: ${UNKNOWN_FLAGS.join(" ")}`);
  console.error("usage: bun scripts/update-project-state.ts [--check | --new-session] [--skip-tests]");
  console.error("  (no flag)       render PROJECT-STATE.md from project-state.json and stamp today");
  console.error("  --check         compare the markdown with a render of the record, write nothing");
  console.error("  --new-session   append session N+1, its PRs and closed issues read from git and GitHub");
  console.error("project-state: nothing was read or written.");
  process.exit(PROJECT_STATE_REFUSE_EXIT);
}
const SPECS_DIR = join(ROOT, "specs");

interface SC { id: string; what: string; done: boolean }
/** `note` is written for every phase in project-state.json and read by phaseEmoji. */
interface Phase { name: string; scs: SC[]; note?: string }
interface Session { date: string; items: string[] }
interface CurrentSession {
  number: number;
  date: string;
  summary: string;
  suite: string;
  // The DA has always written these as arrays of issue numbers. They were
  // declared `string`, and `render` interpolated them, so the document
  // carried `1675,1676` through Array.prototype.toString where every other
  // issue reference in it reads `#1675`.
  //
  // ARRAY ONLY, and that is the narrower choice on purpose. A `| string`
  // union would oblige this file to split a comma-separated value, and
  // `parseDeclaredCloses` in `scripts/check-state-record-closes.ts` already
  // splits this exact field — two deciders for one question, each invisible
  // to any behavioural test of the other. `projectStateViolations` refuses
  // the string shape by name before the renderer sees it, so there is one
  // shape here and a clear message for every other.
  issues_created?: readonly (number | string)[];
  issues_closed?: readonly (number | string)[];
  /** #3004: the pull requests the session merged, so their count is derived like the issues'. */
  prs_merged?: readonly (number | string)[];
  /**
   * #2801: where `origin/main` stood when this session was first written, and
   * when. Stamped by the writer, never typed: a span is read from one record's
   * `base` to the next's, so a PR that merges while a write PR is open falls
   * in exactly one span.
   */
  base?: string;
  written_at?: string;
}

/** The English numbers from zero to nineteen, by value. */
const SMALL_NUMBERS = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten",
  "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen"];
const TENS = ["twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"];
/**
 * A count as written: digits, or an English number up to ninety-nine
 * ("Nineteen", "twenty-one", and "Twenty one" with a space, review round 2
 * of PR #3026).
 */
const COUNT = `(\\d+|(?:${TENS.join("|")})(?:(?:-|\\s+)(?:${SMALL_NUMBERS.slice(1, 10).join("|")}))?|${SMALL_NUMBERS.join("|")})`;

/** The value of a {@link COUNT} as written. */
function countValue(written: string): number {
  if (/^\d+$/.test(written)) return Number(written);
  const [tens, unit] = written.toLowerCase().split(/-|\s+/);
  const t = TENS.indexOf(tens!);
  return t >= 0 ? 20 + 10 * t + (unit === undefined ? 0 : SMALL_NUMBERS.indexOf(unit)) : SMALL_NUMBERS.indexOf(tens!);
}

/**
 * Up to two words between a count and its noun ("19 GitHub issues", "19 open
 * issues"), never a function word: "3 of the issues" is a part of a count,
 * and "3 out of 9 issues" another count's.
 */
const BETWEEN = `(?:(?!(?:of|the|a|an|out|our|their|these|those|which|from|in|on|to|for|and|or|by|were|was|are|is|been|have|has|had)\\b)[A-Za-z][\\w-]*\\s+){0,2}`;
/** A verb's auxiliaries: "were closed", "have been merged". */
const AUXILIARY = `(?:(?:were|was|are|is|got|get|been|have\\s+been|has\\s+been|had\\s+been)\\s+)?`;

/**
 * How a total of one list is written, as one grammar (review round 1 of PR
 * #3026): count, noun, verb ("19 issues closed", "19 issues were closed",
 * "19 open issues closed"); verb, count, noun ("closed 19 GitHub issues");
 * and count, verb as adjective, noun ("19 closed issues"). The count is digits
 * or an English number. A bare numeral is never read: it is as often a
 * sub-count ("the 15 session 109 listed").
 */
function totalGrammar(noun: string, verbs: string): RegExp[] {
  return [
    new RegExp(`\\b${COUNT}\\s+${BETWEEN}(?:${noun})\\s+${AUXILIARY}(?:${verbs})\\b`, "gi"),
    new RegExp(`\\b(?:${verbs})\\s+${COUNT}\\s+${BETWEEN}(?:${noun})\\b`, "gi"),
    new RegExp(`\\b${COUNT}\\s+(?:${verbs})\\s+(?:${noun})\\b`, "gi"),
  ];
}

/**
 * #3004: each list a session carries, the label its count renders under, and
 * the prose that states that count. The renderer prints the count from the
 * list, so prose need not restate it; when prose does, `countViolations`
 * holds it to the list.
 */
const COUNTED_LISTS = [
  { key: "issues_created", label: "Issues opened", said: totalGrammar("issues?", "opened|created|filed") },
  { key: "issues_closed", label: "Issues closed", said: totalGrammar("issues?", "closed") },
  { key: "prs_merged", label: "PRs merged", said: totalGrammar("PRs?|pull\\s+requests?", "merged") },
] as const;

/** A session named in prose: this one, one by number, or one before it; and whether it is a possessive. */
const SESSION_MENTION = /\b(?:(this|the\s+current)\s+session|session\s+(\d+)|(?:last|previous|prior|earlier)\s+session)\b(['’]s)?/gi;

/**
 * Whether a count is another session's: the session named nearest before it
 * in its clause is not this one ("Session 109 closed 15 issues", "In the last
 * session, 15 issues were closed"), so the count is that session's (review
 * round 1 of PR #3026). The nearest, never the first; never one inside a
 * parenthetical; and never another session's possessive, which names what it
 * owns, not who counted (review round 2). So "Building on session 109, this
 * session closed 20 issues", "Session 110 (it builds on the previous session)
 * closed 20 issues", "Session 110 extended session 109's work and closed 20
 * issues" and "Building on session 109, this session's agents closed 20
 * issues" are all this session's count. Only the clause up to the count is
 * read, so this session's own total later in the same sentence is still held
 * to its list.
 */
function namesAnotherSession(clause: string, current: number): boolean {
  const named = [...clause.replace(/\([^()]*\)/g, " ").matchAll(SESSION_MENTION)].map(m => ({
    other: m[1] === undefined && (m[2] === undefined || Number(m[2]) !== current),
    possessive: m[3] !== undefined,
  }));
  return named.filter(m => !(m.other && m.possessive)).at(-1)?.other ?? false;
}

/**
 * Every prose total about the current session that disagrees with the list
 * it counts (#3004): in `session.summary`, `session.suite`, and the items of
 * the archived entry for the same session. A list the session does not carry
 * has nothing to disagree with. Session 110's totals were corrected three
 * times in review because nothing here compared them.
 */
function countViolations(state: ProjectState): string[] {
  const s = state.session;
  if (!s) return [];
  const texts: [where: string, text: string][] = [
    ["session.summary", s.summary],
    ["session.suite", s.suite],
  ];
  state.sessions.forEach((entry, i) => {
    if (readSession(entry).number !== s.number) return;
    entry.items.forEach((item, j) => texts.push([`sessions[${i}].items[${j}]`, item]));
  });
  const out: string[] = [];
  for (const { key, said } of COUNTED_LISTS) {
    const list = s[key];
    if (list === undefined) continue;
    for (const [where, text] of texts) {
      for (const re of said) {
        for (const m of text.matchAll(re)) {
          const clause = text.slice(0, m.index).split(/[.;:!?\n]/).pop() ?? "";
          if (namesAnotherSession(clause, s.number)) continue;
          if (countValue(m[1]!) !== list.length) {
            out.push(`${where} says ${JSON.stringify(m[0])} but session.${key} lists ${list.length}`);
          }
        }
      }
    }
  }
  return out;
}

/**
 * #5000: what a hand-written narrative item may not state, because a generated
 * item holds it: a release run's id, a clock time, a CI first-attempt or re-run
 * claim, and a PR count (read from `COUNTED_LISTS`' own grammar). One const
 * each, so a test can mutate the one and watch its refusal stop.
 */
const RUN_ID_CLAIM = /\/actions\/runs\/\d+|\bruns?\s+(?:id\s+)?#?\d{5,}\b|\b\d{9,}\b/i;
const CLOCK_TIME_CLAIM = /(?<![\w.:])\d{1,2}:\d{2}(?![\d:])/;
const CI_WORD = "(?:CI|checks?|tests?|jobs?|workflows?)";
const RERUN_WORD = "re-?(?:ran|runs?)";
const RETRY_WORD = "(?:retr(?:y|ied|ies)|flak(?:y|e|es))";
const FIRST_ATTEMPT_CLAIM = new RegExp(`first[- ](?:attempt|try)|(?:passed|green)\\s+first\\b|first\\s+(?:run|pass)\\b|\\battempt\\s+\\d|\\b${CI_WORD}\\b[^.]*\\b${RERUN_WORD}\\b|\\b${RERUN_WORD}\\b[^.]*\\b${CI_WORD}\\b|\\b${CI_WORD}\\b[^.]*\\b${RETRY_WORD}\\b|\\b${RETRY_WORD}\\b[^.]*\\b${CI_WORD}\\b`, "i");

/** The claims each generated item states itself, so `--check` does not refuse the writer. */
const OWN_CLAIMS: Record<string, ReadonlySet<string>> = {
  [GENERATED_ITEM_LABELS.merged]: new Set(["clock", "prCount"]),
  [GENERATED_ITEM_LABELS.firstMerge]: new Set(["clock", "prCount"]),
  [GENERATED_ITEM_LABELS.prCount]: new Set(["prCount"]),
  [GENERATED_ITEM_LABELS.mergeTimes]: new Set(["clock"]),
  [GENERATED_ITEM_LABELS.releases]: new Set(["runId", "clock"]),
  [GENERATED_ITEM_LABELS.ci]: new Set(["ci", "runId"]),
};

/**
 * #5000: why a hand-written item of the current session is not a theme. Held
 * only for an entry made by a writer that generates those facts
 * (`hasGeneratedNarrative`); an older entry is history. Each reason names the
 * generated item to read the fact from.
 */
function narrativeViolations(state: ProjectState): string[] {
  const s = state.session;
  if (!s) return [];
  const out: string[] = [];
  state.sessions.forEach((entry, i) => {
    if (readSession(entry).number !== s.number || !hasGeneratedNarrative(entry.items)) return;
    entry.items.forEach((item, j) => {
      // A generated item holds its own facts; every other claim in it is still refused, so an item that only opens with a label is no exemption.
      // Only the first item with a label is the writer's; a second one with the same label is hand-written and is checked like any other.
      const label = generatedItemLabel(item);
      const own = label !== null && entry.items.findIndex(x => generatedItemLabel(x) === label) === j ? label : null;
      const where = `sessions[${i}].items[${j}]`;
      const prCount = COUNTED_LISTS.find(l => l.key === "prs_merged")!.said.map(re => item.match(re)).find(m => m !== null);
      const stated: [claim: string, match: string | undefined, from: string][] = [
        ["a run id", own !== null && OWN_CLAIMS[own]?.has("runId") ? undefined : item.match(RUN_ID_CLAIM)?.[0], GENERATED_ITEM_LABELS.releases],
        ["a PR count", own !== null && OWN_CLAIMS[own]?.has("prCount") ? undefined : prCount?.[0], GENERATED_ITEM_LABELS.prCount],
        ["a clock time", own !== null && OWN_CLAIMS[own]?.has("clock") ? undefined : item.match(CLOCK_TIME_CLAIM)?.[0], GENERATED_ITEM_LABELS.mergeTimes],
        ["a CI first-attempt claim", own !== null && OWN_CLAIMS[own]?.has("ci") ? undefined : item.match(FIRST_ATTEMPT_CLAIM)?.[0], GENERATED_ITEM_LABELS.ci],
      ];
      for (const [claim, match, from] of stated) {
        if (match !== undefined) out.push(`${where} states ${claim} (${JSON.stringify(match)}): a narrative item is a theme, and the ${from} item holds that fact, read from git and GitHub`);
      }
    });
  });
  return out;
}

/**
 * An issue list as issue REFERENCES, or nothing at all.
 *
 * Returning `null` for an empty list is the point. `[]` is truthy, so a
 * session that closed nothing used to render the label `Issues closed:`
 * with nothing after it — byte-identical to a session that never recorded
 * the field. Two different facts, one rendering: *Silent Default
 * Substitution* (`.claude/rules/config-access.md`), in the document every
 * session is told to read first.
 */
function referenceList(label: string, v: CurrentSession["issues_created"], counted: boolean): string | null {
  if (v === undefined) return null;
  // The number the shared reading gives (#2817). The shape check has already
  // refused any entry it cannot read, so none is dropped here.
  const items = v.map(issueNumber).filter((n): n is number => n !== null);
  // #3004: in the counted shape a list that is present and empty says so, so
  // "merged none" reads apart from "not recorded" (review round 1 of PR #3026).
  if (items.length === 0) return counted ? `${label} (0): none` : null;
  // #3004: the count is the list's own length, never a number typed beside it.
  return `${label}${counted ? ` (${items.length})` : ""}: ${items.map(n => `#${n}`).join(", ")}`;
}

interface ProjectState {
  updated: string;
  priorities: string[];
  notes?: string;
  phases: Phase[];
  sessions: Session[];
  /** Written every session; was never declared here and never rendered. */
  session?: CurrentSession;
  /**
   * The ladder. Declared here so its retros' OPEN improvements can be
   * rendered (#1745); the shape itself is owned by `lib/stage-ladder.ts` and
   * validated by `test/stage-ladder.test.ts`, not re-described here.
   *
   * Optional, because a project that has not written a ladder yet is a real
   * state and the renderer must not refuse it.
   */
  stages?: Stage[];
}

function scanSpecSCStatus(): Record<string, boolean> {
  const status: Record<string, boolean> = {};
  if (!existsSync(SPECS_DIR)) return status;
  for (const file of new Bun.Glob("**/*.md").scanSync({ cwd: SPECS_DIR, absolute: true })) {
    for (const line of readFileSync(file, "utf-8").split("\n")) {
      const done = line.match(/^- \[x\] (SC-\d+):/i);
      if (done) { status[done[1].toUpperCase()] = true; continue; }
      const open = line.match(/^- \[ \] (SC-\d+):/i);
      if (open) status[open[1].toUpperCase()] = false;
    }
  }
  return status;
}

/**
 * Whether a phase with no SCs declares itself complete, read from the
 * LEADING word of its note and nothing else.
 *
 * It used to be `note.includes("complete")`, and `"incomplete".includes(
 * "complete")` is true — so `Status: incomplete, 9 of 56 criteria bound`
 * rendered as COMPLETE, and once the headline was derived from the same
 * reading it skipped the phase and printed "All phases complete" above a
 * section describing unfinished work.
 *
 * Every note in this repository's state begins with its status word:
 * `COMPLETE — 25 SCs`, `IN PROGRESS 2026-10-23`, `P0 PRIORITY`, `SHIPPED`.
 * So the convention the data already follows is the one that is read.
 * `completed` is NOT credited, and that is the direction this is allowed to
 * be wrong in — an uncredited phase costs one word in a note, while the
 * other direction puts a false headline on the document every session is
 * told to read first.
 */
function noteDeclaresComplete(note: string | undefined): boolean {
  return note?.trim().match(/^[A-Za-z]+/)?.[0]?.toLowerCase() === "complete";
}

/**
 * THREE buckets for a phase with no SCs, because there are three states and
 * only two were spelled.
 *
 * "Does the note say complete" is a yes/no question and the answer was
 * rendered as COMPLETE or NOT STARTED, so the CRC phase — `scs: []`, note
 * `IN PROGRESS 2026-10-23. 9 of 56 criteria bound, 30 engineering items
 * remaining` — rendered NOT STARTED, contradicting its own note one line
 * below. The same contradiction the two commits before this one removed,
 * one level down. Raised by the AI review of #1684.
 *
 * A note is somebody writing about the phase. If they wrote and did not say
 * complete, the phase is under way; only the ABSENCE of a note means
 * nothing is known, and that is the one reading that may say NOT STARTED.
 * Three states, three readings, and no fourth to discover.
 */
function unboundPhaseEmoji(note: string | undefined): string {
  if (note === undefined || note.trim() === "") return "⬜";
  return noteDeclaresComplete(note) ? "✅" : "🔄";
}

function phaseEmoji(phase: Phase): string {
  if (phase.scs.length === 0) {
    return unboundPhaseEmoji(phase.note);
  }
  const done = phase.scs.filter(sc => sc.done).length;
  if (done === phase.scs.length) return "✅";
  if (done > 0) return "🔄";
  return "⬜";
}

function phaseStatus(phase: Phase): string {
  const e = phaseEmoji(phase);
  if (e === "✅") return "COMPLETE";
  if (e === "🔄") return "IN PROGRESS";
  return "NOT STARTED";
}

function render(state: ProjectState): string {
  const lines: string[] = [];

  // The current phase is the first one `phaseEmoji` does not call complete.
  //
  // It used to be the first phase with an OPEN SC, which is a second notion
  // of "complete" answering the same question as `phaseEmoji` — and a phase
  // carrying no SCs at all, the shape every planning phase has before its
  // criteria are bound, is invisible to it. So the document opened with
  // "All phases complete" above a section reading "NOT STARTED" whose own
  // note said 30 engineering items remained. One decider now, and the label
  // falls back to the phase's status word when there are no SCs to count,
  // because "0 SCs open" is exactly as misleading.
  const current = state.phases.find(p => phaseEmoji(p) !== "✅");
  const currentLabel = !current
    ? "All phases complete"
    : current.scs.length > 0
      ? `${current.name} — ${current.scs.filter(sc => !sc.done).length} SCs open`
      : `${current.name} — ${phaseStatus(current)}`;

  lines.push("# Project State");
  lines.push("");
  lines.push(`**Current phase: ${currentLabel}**`);

  // `session` was written into project-state.json every session and rendered
  // nowhere, so the suite number and session count a reader needs first were
  // dead data in the file.
  if (state.session) {
    lines.push("");
    lines.push(`**Session ${state.session.number} (${state.session.date})** — ${state.session.summary}`);
    lines.push("");
    lines.push(`Suite: ${state.session.suite}`);
    // `!== null`, NOT truthiness. A truthy test re-decides "is there
    // anything to show" here, which `issueList` has already decided, and two
    // deciders agreeing means no case can tell them apart: with the empty
    // guard removed, `issueList` returns `""` and the falsy test suppresses
    // the line anyway, so the suppression reads as covered while the only
    // thing holding it up is this line. Measured — a mutant that deleted the
    // guard left the suite green.
    // #3004: a session that carries `prs_merged` is in the counted shape, and
    // each list prints with its count. One written before it renders as it
    // always has, so the record committed before #3004 still renders byte for
    // byte: a code change cannot carry a re-render of the DA's record, which
    // is written only as a state-only pull request.
    const counted = state.session.prs_merged !== undefined;
    for (const { key, label } of COUNTED_LISTS) {
      const line = referenceList(label, state.session[key], counted);
      if (line !== null) lines.push(line);
    }
  }

  if (state.notes) lines.push(`\n${state.notes}`);
  lines.push("");

  // Priorities
  if (state.priorities.length > 0) {
    lines.push("**Next priorities:**");
    // Bounded (#1946): the rest stay in the json, and the document says how many.
    const { shown, omitted } = boundedPriorities(state.priorities);
    shown.forEach((p, i) => lines.push(`${i + 1}. ${p}`));
    if (omitted > 0) lines.push(`…and ${omitted} more in \`project-state.json\` \`priorities\`, not rendered here.`);
    lines.push("");
  }

  // Outstanding improvements (#1745)
  //
  // These were written into project-state.json and rendered NOWHERE. The only
  // thing that read them printed them to a `console.log` inside a passing
  // test, so three improvements nothing can measure were invisible in the
  // document every session is told to read first — while the ladder reported
  // healthy, because `test/stage-ladder.test.ts` scores stage ITEMS and an
  // improvement is not an item. *Could not measure* reading as *nothing
  // wrong* is SUCCESS.md claim 4 exactly.
  //
  // Rendered ABOVE the phases, with the priorities, because that is where a
  // reader looks for what is outstanding. Below the phase tables it would be
  // present and unread, which is most of the way back to where it was.
  //
  // `openImprovements` decides which ones are open. Re-filtering on
  // `status === "open"` here would be a second decider over one input, and a
  // mutation of either would leave the other holding every case up.
  const outstanding = openImprovements(state.stages ?? []);
  if (outstanding.length > 0) {
    lines.push(`**Outstanding improvements (${outstanding.length}):**`);
    lines.push("");
    for (const im of outstanding) {
      // The issue reference, or the absence of one SAID. An improvement with
      // no tracker issue lives only in this file, which is the state rule 10
      // exists to refuse — and a blank where a link belongs is
      // indistinguishable from a link nobody noticed.
      const where = im.issue === undefined ? "**not on the tracker**" : `#${im.issue}`;
      lines.push(`- Stage ${im.stage} — ${im.what} (${where})`);
      lines.push(`  - mechanism: ${im.mechanism}`);
    }
    lines.push("");
  }

  // Phases
  for (const phase of state.phases) {
    const emoji = phaseEmoji(phase);
    lines.push(`## ${emoji} ${phase.name} (${phaseStatus(phase)})`);
    lines.push("");
    if (phase.scs.length > 0) {
      lines.push("| Status | SC | What |");
      lines.push("|---|---|---|");
      for (const sc of phase.scs) {
        lines.push(`| ${sc.done ? "✅" : "⬜"} | ${sc.id} | ${sc.what} |`);
      }
      lines.push("");
    }
  }

  // Sessions
  if (state.sessions.length > 0) {
    lines.push("---");
    lines.push("");
    // By DATE, not by position in the array (#572). Twice now this has been
    // a positional guess: `slice(0, 3)` rendered the three OLDEST entries,
    // and `.reverse().slice(0, 3)` rendered the last three of the array —
    // correct only while the array is in append order, which nothing
    // enforces. Session 48 was written to `sessions[0]` and eight merged
    // issues never reached this file, while the script reported success on
    // every run because it had in fact rewritten it.
    for (const session of selectRecentSessions(state.sessions, RENDERED_SESSIONS).rendered) {
      lines.push(`**Session ${session.date}:**`);
      session.items.forEach(item => lines.push(`- ${item}`));
      lines.push("");
    }
  }

  return lines.join("\n");
}

/** The record is a few hundred KB and grows; a 1 MiB default buffer would truncate it to an unreadable error. */
const git = (...args: string[]) => spawnSync("git", ["-C", ROOT, ...args], { encoding: "utf-8", maxBuffer: 256 * 1024 * 1024, env: withoutAmbientGitOverrides() });

/**
 * The zone a merge's calendar day is read in: the state file's own, which is
 * the zone `projectStateDay()` dates a session in. One site, so a test can
 * read the day in another zone and see the first merge move (#4092).
 */
const MERGE_DAY_ZONE = PROJECT_STATE_ZONE;

/** `HH:MM` of `at` in `zone`. */
function clockIn(at: Date, zone: string): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: zone, calendar: "gregory", numberingSystem: "latn", hourCycle: "h23", hour: "2-digit", minute: "2-digit",
  }).formatToParts(at);
  const of = (type: Intl.DateTimeFormatPartTypes) => parts.find(p => p.type === type)?.value ?? "??";
  return `${of("hour")}:${of("minute")}`;
}

/**
 * An instant spelled in UTC and in the state file's zone, each with its own
 * day: `2026-12-08 05:10Z = 2026-12-08 00:10 America/New_York`. A time in
 * one zone beside a day boundary in the other read as later than it was in
 * session 121's review (#4070), so neither is left to be inferred.
 */
function bothZones(at: Date): string {
  const iso = at.toISOString();
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)}Z = ${localCalendarDay(at, PROJECT_STATE_ZONE)} ${clockIn(at, PROJECT_STATE_ZONE)} ${PROJECT_STATE_ZONE}`;
}

/**
 * The issues pull request `pr` closed, as GitHub records them (#4160): its
 * `closingIssuesReferences`, the same link its merge acted on. A squash
 * commit's message is the subject and the PR's commit list, not the PR body,
 * so the `Closes #N` line is usually not in it, and a subject's own
 * `(#issue) (#pr)` shape is no closing keyword. Another repository's issue is
 * not this one's: it is told apart by the PR's own address. Returns why it
 * could not read them, as a string, when `gh` fails or answers in no known
 * shape: a day written from a partial reading would list too few and look right.
 * #4797: it also returns the PR's `mergedAt` (GitHub's merge time, from the same
 * read), null when GitHub gave none or one that is no ISO time.
 */
function prClosedIssues(pr: number): { issues: number[]; mergedAt: Date | null; headSha: string | null } | string {
  const r = spawnSync("gh", ["pr", "view", String(pr), "--json", "url,closingIssuesReferences,mergedAt,headRefOid"], { cwd: ROOT, encoding: "utf-8", maxBuffer: 16 * 1024 * 1024 });
  if (r.status !== 0 || r.error) return `gh could not say which issues PR #${pr} closed: ${(r.stderr ?? "").trim() || r.error?.message || `exit ${r.status}`}`;
  let read: { url?: unknown; closingIssuesReferences?: unknown; mergedAt?: unknown; headRefOid?: unknown };
  try { read = JSON.parse(r.stdout); } catch { return `gh answered for PR #${pr} in no JSON`; }
  if (typeof read.url !== "string" || !Array.isArray(read.closingIssuesReferences)) return `gh's answer for PR #${pr} has no url or closingIssuesReferences`;
  const repoUrl = read.url.replace(/\/pull\/\d+$/, "");
  const issues: number[] = [];
  for (const ref of read.closingIssuesReferences as { number?: unknown; url?: unknown }[]) {
    if (typeof ref?.number !== "number" || typeof ref.url !== "string") return `gh's answer for PR #${pr} holds a closing reference with no number or url`;
    if (ref.url === `${repoUrl}/issues/${ref.number}` && ref.number > 0) issues.push(ref.number);
  }
  // #4797: GitHub's own merge time, from the same read. A missing or unparseable one is null, never the commit's date.
  const at = typeof read.mergedAt === "string" && /^\d{4}-\d\d-\d\dT/.test(read.mergedAt) ? new Date(read.mergedAt) : null;
  // #5000: the PR's final head commit, which CI's first-attempt result is read from.
  const headSha = typeof read.headRefOid === "string" && /^[0-9a-f]{7,64}$/.test(read.headRefOid) ? read.headRefOid : null;
  return { issues, mergedAt: at !== null && !Number.isNaN(at.getTime()) ? at : null, headSha };
}

/**
 * #4683: issue `n`'s state on GitHub now ("OPEN" or "CLOSED"), or why it could
 * not be read, as a string. A PR's `closingIssuesReferences` is what its merge
 * closed; an issue reopened since then is open at write time, and
 * `check-state-record-closes --issue-states github` refuses a declared id that is.
 */
function issueState(n: number): "OPEN" | "CLOSED" | string {
  const r = spawnSync("gh", ["issue", "view", String(n), "--json", "state"], { cwd: ROOT, encoding: "utf-8" });
  if (r.status !== 0 || r.error) return `gh could not say whether issue #${n} is still closed: ${(r.stderr ?? "").trim() || r.error?.message || `exit ${r.status}`}`;
  try {
    const state = (JSON.parse(r.stdout) as { state?: unknown }).state;
    if (state === "OPEN" || state === "CLOSED") return state;
  } catch { /* fall through */ }
  return `gh could not say whether issue #${n} is still closed: its answer has no OPEN or CLOSED state`;
}

/** The PR's own title, for a merge commit whose body is empty (#4276); "(title unread)" when `gh` cannot say. */
function prTitle(pr: number): string {
  const r = spawnSync("gh", ["pr", "view", String(pr), "--json", "title"], { cwd: ROOT, encoding: "utf-8" });
  try {
    const title = (JSON.parse(r.stdout) as { title?: unknown }).title;
    if (r.status === 0 && typeof title === "string" && title.trim() !== "") return title.trim();
  } catch { /* fall through */ }
  return "(title unread)";
}

/** #5000: generated facts GitHub could not give, named in the command's output; each is written into its item as unread. */
const newSessionUnreadFacts: string[] = [];

/**
 * #5000: the `gh run list` answer as a list of objects, or why it could not be
 * read, as a string. An answer in no known shape is unread, never an empty list.
 */
function ghRunList(args: string[]): Record<string, unknown>[] | string {
  const r = spawnSync("gh", ["run", "list", ...args], { cwd: ROOT, encoding: "utf-8", maxBuffer: 16 * 1024 * 1024 });
  if (r.status !== 0 || r.error) return `gh run list failed: ${(r.stderr ?? "").trim() || r.error?.message || `exit ${r.status}`}`;
  try {
    const list = JSON.parse(r.stdout);
    if (Array.isArray(list) && list.every(x => x !== null && typeof x === "object")) return list as Record<string, unknown>[];
  } catch { /* fall through */ }
  return "gh run list answered in no list of runs";
}

/**
 * #5000: the `release.yml` runs created since the previous session's base
 * commit, oldest first, each with the tag it ran for (the version it
 * published), its run id and its conclusion; or why they could not be read.
 * An empty list that GitHub gave is "no release.yml run", a failed read is
 * unread: the two are never the same sentence.
 */
function releaseRunsItem(baseSha: string): string {
  const label = GENERATED_ITEM_LABELS.releases;
  const unread = (why: string): string => {
    newSessionUnreadFacts.push("release runs");
    return `${label} the release.yml runs in this session's span could not be read from GitHub, so they are unread (${why.replace(/\s+/g, " ")}).`;
  };
  const since = git("log", "-1", "--format=%cI", baseSha);
  const start = new Date(since.stdout.trim());
  if (since.status !== 0 || Number.isNaN(start.getTime())) return unread(`the date of the base commit ${baseSha.slice(0, 8)} is unread`);
  const list = ghRunList(["--workflow", "release.yml", "--limit", "100", "--json", "databaseId,headBranch,conclusion,createdAt"]);
  if (typeof list === "string") return unread(list);
  const runs: { id: number; ref: string; conclusion: string; at: Date }[] = [];
  for (const x of list) {
    const at = typeof x.createdAt === "string" ? new Date(x.createdAt) : new Date(NaN);
    if (typeof x.databaseId !== "number" || typeof x.headBranch !== "string" || Number.isNaN(at.getTime())) return unread("a run in the answer has no id, ref or time");
    if (at >= start) runs.push({ id: x.databaseId, ref: x.headBranch, conclusion: typeof x.conclusion === "string" && x.conclusion !== "" ? x.conclusion : "not finished", at });
  }
  if (runs.length === 0) return `${label} no release.yml run was created since the base commit ${baseSha.slice(0, 8)} (${start.toISOString().slice(0, 16)}Z).`;
  runs.sort((a, b) => a.at.getTime() - b.at.getTime());
  return `${label} release.yml runs created since the base commit ${baseSha.slice(0, 8)}, oldest first: ` +
    `${runs.map(r => `tag ${r.ref} run ${r.id} ${r.conclusion} at ${bothZones(r.at)}`).join("; ")}.`;
}

/**
 * #5000: PR `pr`'s CI result on its final head commit: passed first time, or
 * re-run N times (the runs' attempts beyond the first, summed), or not green.
 * A head commit or a run list GitHub did not give is unread.
 */
function ciFirstAttempt(pr: number, sha: string | null): string {
  const unread = (why: string): string => {
    newSessionUnreadFacts.push(`CI first attempt of #${pr}`);
    return `#${pr} unread (${why.replace(/\s+/g, " ")})`;
  };
  if (sha === null) return unread("GitHub gave no head commit");
  const list = ghRunList(["--commit", sha, "--limit", "100", "--json", "attempt,conclusion,workflowName"]);
  if (typeof list === "string") return unread(list);
  if (list.length === 0) return unread(`no workflow run on its head commit ${sha.slice(0, 8)}`);
  let reruns = 0;
  const rerunNames: string[] = [];
  const notGreen: string[] = [];
  for (const x of list) {
    if (typeof x.attempt !== "number" || x.attempt < 1 || typeof x.workflowName !== "string") return unread("a run in the answer has no attempt or workflow name");
    if (x.attempt > 1) { reruns += x.attempt - 1; rerunNames.push(`${x.workflowName} ran ${x.attempt} times`); }
    const c = typeof x.conclusion === "string" ? x.conclusion : "";
    if (!["success", "skipped", "neutral"].includes(c)) notGreen.push(`${x.workflowName} ${c === "" ? "not finished" : c}`);
  }
  const reran = reruns === 0 ? "" : `re-run ${reruns} time${reruns === 1 ? "" : "s"} (${rerunNames.join(", ")})`;
  if (notGreen.length > 0) return `#${pr} not green on its head commit ${sha.slice(0, 8)}: ${notGreen.join(", ")}${reran === "" ? "" : `; ${reran}`}`;
  return reruns === 0 ? `#${pr} passed first time on its final head commit` : `#${pr} ${reran}, then passed`;
}

/** #4276: what `startNewSession` reports to the command's output: merge-commit PRs with their titles, and commits it could not count. */
let newSessionLeftOut: string[] = [];
const newSessionMergeCommits: string[] = [];
/** #4683: issues a PR's merge closed that are OPEN again, left out of `issues_closed` and named in the output. */
const newSessionReopened: string[] = [];
/** #4797: PRs whose GitHub mergedAt could not be read; their MERGED entry says so and no time is guessed. */
const newSessionUnread: string[] = [];

/**
 * `--new-session` (#4092): append session N+1 to `state`, or return why it
 * cannot, with `state` untouched.
 *
 * Written from git: the number, the date, `prs_merged` (the `(#N)` in each
 * first-parent subject on origin/main after the previous session's `base`,
 * oldest first), `issues_closed` (what GitHub records those PRs closed) and two
 * items, MERGED and FIRST MERGE. Left to the writer, as
 * {@link SESSION_PLACEHOLDER}: the heading's summary clause, `summary` and
 * `suite`, and every narrative item. `--check` refuses while any remains.
 * `base` and `written_at` are not set here: {@link stampNewSession} stamps
 * the new number the same way it stamps one typed by hand.
 */
function startNewSession(state: ProjectState, today: string): string | null {
  const prev = state.session;
  if (prev === undefined || prev === null) return "the record has no session to follow";
  const prevDay = readSession(prev).day;
  if (prevDay === null) return `session ${prev.number}'s date ${JSON.stringify(prev.date)} starts with no calendar day`;
  const number = prev.number + 1;
  if (prevDay >= today) return `a session dated ${prevDay} is already recorded, and today in ${PROJECT_STATE_ZONE} is ${today}: session ${number} would not be newer`;
  const recorded = state.sessions.find(s => {
    const r = readSession(s);
    return r.day === today || r.number === number;
  });
  if (recorded !== undefined) return `${JSON.stringify(recorded.date)} is already recorded for today or as session ${number}`;
  if (typeof prev.base !== "string" || !/^[0-9a-f]{40}$/.test(prev.base)) {
    return `session ${prev.number} carries no base commit to start the merged list from`;
  }
  const origin = git("rev-parse", "--verify", "--quiet", "refs/remotes/origin/main^{commit}");
  if (origin.status !== 0 || origin.error) return "origin/main does not resolve, so there is nothing to list merges from";
  // %x1f between fields and %x1e after each commit: a message may hold any other character.
  const log = git("log", "--first-parent", "--reverse", "--format=%H%x1f%B%x1e", `${prev.base}..refs/remotes/origin/main`);
  if (log.status !== 0 || log.error) return `git could not list the commits after ${prev.base.slice(0, 8)}: ${(log.stderr ?? "").trim() || log.error?.message}`;
  const commits = log.stdout
    .split("\x1e")
    .map(r => r.replace(/^\n/, ""))
    .filter(r => r.trim() !== "")
    .map(r => {
      const [sha, message] = r.split("\x1f");
      const lines = (message ?? "").split("\n");
      const subject = lines[0]!;
      const squash = /\(#(\d+)\)\s*$/.exec(subject);
      // #4276: a PR merged with a merge commit: "Merge pull request #N from <ref>", the PR title as the body's first line.
      const mergeForm = /^Merge pull request #(\d+) from \S+/.exec(subject);
      const pr = squash ?? mergeForm;
      return {
        sha: sha!,
        message: message ?? "",
        pr: pr && Number(pr[1]) > 0 ? Number(pr[1]) : null, // "(#0)" is no pull request number
        subject: squash ? subject.replace(/\s*\(#\d+\)\s*$/, "") : mergeForm ? (lines.slice(1).find(l => l.trim() !== "") ?? "").trim() : subject,
        merge: !squash && mergeForm !== null,
      };
    });
  // #4276: a first-parent commit that is neither form is named in the output, never dropped silently.
  newSessionLeftOut = commits.filter(c => c.pr === null).map(c => `${c.sha.slice(0, 8)} ${c.subject}`);
  // One entry per PR number: two first-parent commits ending "(#N)" must not write N twice into prs_merged.
  const seenPrs = new Set<number>();
  const merges = (commits.filter(c => c.pr !== null) as ((typeof commits)[number] & { pr: number; at: Date | null; headSha: string | null })[]).filter(c => !seenPrs.has(c.pr) && !!seenPrs.add(c.pr));
  if (merges.length === 0) return `no pull request merged on origin/main after ${prev.base.slice(0, 8)}, session ${prev.number}'s base`;
  // #4160: what GitHub records each PR closed, never a keyword read from a squash subject or commit list.
  const closed: number[] = [];
  const seenIssues = new Set<number>();
  for (const m of merges) {
    const r = prClosedIssues(m.pr);
    if (typeof r === "string") return r;
    m.at = r.mergedAt;
    m.headSha = r.headSha;
    if (r.mergedAt === null) newSessionUnread.push(`#${m.pr}`);
    for (const n of r.issues) {
      if (closed.includes(n) || seenIssues.has(n)) continue;
      seenIssues.add(n);
      // #4683: closed by this PR's merge, but what is it now? Left out, never silently, when it was reopened.
      const state = issueState(n);
      if (state !== "OPEN" && state !== "CLOSED") return state;
      if (state === "OPEN") newSessionReopened.push(`#${n} closed by PR #${m.pr} was reopened and is left out of issues_closed`);
      else closed.push(n);
    }
    if (m.merge) {
      const title = m.subject !== "" ? m.subject : prTitle(m.pr);
      newSessionMergeCommits.push(`#${m.pr} ${title}`);
    }
  }

  // #4797: a merge whose time is unread has no day; it is named, not placed.
  const timed = merges.filter(c => c.at !== null) as (typeof merges[number] & { at: Date })[];
  const day = (c: { at: Date }) => localCalendarDay(c.at, MERGE_DAY_ZONE);
  const time = (c: { at: Date | null }) => (c.at === null ? "(merge time unread)" : bothZones(c.at));
  const first = timed.find(c => day(c) === today);
  const earlier = timed.filter(c => day(c) < today);
  const unreadClause = newSessionUnread.length > 0 ? `; the merge time of ${newSessionUnread.join(", ")} could not be read from GitHub, so a merge listed here may not be the first or the last` : "";
  const last = earlier[earlier.length - 1];
  const lastClause = last
    ? `the last merge of ${day(last)} is PR #${last.pr} at ${bothZones(last.at)}`
    : `no merge before ${today} is in this session's span`;
  const firstClause = first
    ? `the first merge of ${today} is PR #${first.pr} at ${bothZones(first.at)}`
    : `no merge on ${today} yet`;
  const items = [
    `MERGED: every pull request in prs_merged, the first-parent commits on main after session ${prev.number}'s base (${prev.base.slice(0, 8)}), oldest first: ` +
      `${merges.map(c => `#${c.pr} ${time(c)}`).join("; ")}; ${merges.length} PR${merges.length === 1 ? "" : "s"}.`,
    `FIRST MERGE: ${firstClause}; ${lastClause}${unreadClause}.`,
    // #5000: what a hand-written narrative restated, now read, so a reviewer has no typed count, time, run id or CI claim to re-check.
    `${GENERATED_ITEM_LABELS.prCount} ${merges.length} PR${merges.length === 1 ? "" : "s"} merged: ${merges.map(c => `#${c.pr}`).join(", ")}.`,
    `${GENERATED_ITEM_LABELS.mergeTimes} ${PROJECT_STATE_ZONE}, from GitHub's mergedAt: ` +
      `${merges.map(c => `#${c.pr} ${c.at === null ? "(merge time unread)" : `${day({ at: c.at })} ${clockIn(c.at, MERGE_DAY_ZONE)}`}`).join("; ")}.`,
    releaseRunsItem(prev.base),
    `${GENERATED_ITEM_LABELS.ci} ${merges.map(c => ciFirstAttempt(c.pr, c.headSha)).join("; ")}.`,
  ];
  state.session = { number, date: today, summary: SESSION_PLACEHOLDER, suite: SESSION_PLACEHOLDER, issues_closed: closed, prs_merged: merges.map(c => c.pr) };
  state.sessions.unshift({ date: `${today} session ${number} (${SESSION_PLACEHOLDER})`, items });
  return null;
}

// --- Main ---
const missing = missingStateVerdict({
  jsonExists: existsSync(STATE_JSON),
  markdownExists: existsSync(STATE_MD),
});
if (missing.verdict === "SKIP") {
  // A check that compared nothing does not pass (#2827 review).
  if (CHECK) {
    console.error(`project-state: ${missing.detail}. --check had nothing to compare, so it does not pass.`);
    process.exit(PROJECT_STATE_REFUSE_EXIT);
  }
  console.log(`project-state: ${missing.detail}`);
  process.exit(0);
}
if (missing.verdict === "REFUSE") {
  console.error(`project-state: ${missing.detail}`);
  process.exit(PROJECT_STATE_REFUSE_EXIT);
}

/**
 * The interfaces above are erased at runtime, so the parse below believes
 * whatever is in the file. An archived session carrying `summary` instead of
 * `items` used to reach the renderer and die with
 * `TypeError: undefined is not an object (evaluating 'session.items.forEach')`
 * and a line number into this script — from a pre-commit hook, to a committer
 * who did not open it. Checked here instead, with every problem named at
 * once and the path into the document said out loud.
 */
let parsed: unknown;
try {
  parsed = JSON.parse(readFileSync(STATE_JSON, "utf-8"));
} catch (e) {
  console.error(`project-state: ${STATE_JSON} is not valid JSON — ${(e as Error).message}`);
  process.exit(PROJECT_STATE_REFUSE_EXIT);
}

const shapeProblems = projectStateViolations(parsed);
if (shapeProblems.length > 0) {
  console.error(`project-state: ${STATE_JSON} does not have the shape the renderer reads:`);
  for (const p of shapeProblems) console.error(`  - ${p}`);
  console.error(`project-state: nothing was written. Fix the entries above and re-run.`);
  process.exit(PROJECT_STATE_REFUSE_EXIT);
}

/**
 * The ladder is validated by the module that OWNS it, before it is rendered.
 *
 * `projectStateViolations` has no `stages` branch, so when #1745 taught this
 * renderer to read `state.stages` it began consuming a structure nothing on
 * this path had checked — found by the security review of that commit. The
 * consequence was not hypothetical: `Improvement.issue` is documented as
 * *refused unless it is a positive integer*, and that refusal lives in
 * `stageLadderViolations`, which this script never called. So `issue: 0` and
 * `issue: "1745"` would both have rendered as a link, and both would have
 * dropped the improvement out of `OPEN_WITHOUT_ISSUE` in
 * `test/stage-ladder.test.ts` — a ratchet quietly satisfied by malformed
 * data.
 *
 * **Delegated, not re-implemented.** A `typeof im.issue === "number" &&
 * Number.isInteger(...)` guard in the renderer would answer a question
 * `stageLadderViolations` already answers, and a mutation of either would
 * leave the other holding every case up — `.claude/rules/
 * checks-must-be-able-to-fail.md`'s *two deciders that agree*.
 *
 * Only when the key is PRESENT. A project that has written no ladder is a
 * real state, and `stageLadderViolations(undefined)` refuses it as "not an
 * array" — which would make this renderer unusable in any tree that has not
 * adopted the ladder.
 */
if (parsed !== null && typeof parsed === "object" && "stages" in parsed) {
  const ladderProblems = stageLadderViolations((parsed as { stages: unknown }).stages);
  if (ladderProblems.length > 0) {
    console.error(`project-state: ${STATE_JSON} has a stage ladder the renderer cannot trust:`);
    for (const p of ladderProblems) console.error(`  - ${p}`);
    console.error(`project-state: nothing was written. Fix the entries above and re-run.`);
    process.exit(PROJECT_STATE_REFUSE_EXIT);
  }
}

/**
 * #3004: a prose total beside a list it disagrees with refuses the render,
 * before `--check` and before any write, so neither the check nor the writer
 * passes it. The lists' shape, `prs_merged` included, was refused above by
 * `projectStateViolations`, so every list read here is one it accepted.
 */
const countProblems = countViolations(parsed as ProjectState);
if (countProblems.length > 0) {
  console.error(`project-state: ${STATE_JSON} states a session count its own list does not support:`);
  for (const p of countProblems) console.error(`  - ${p}`);
  console.error(`project-state: the renderer prints each count from its list; drop the number from the prose, or fix the list.`);
  console.error(`project-state: nothing was written.`);
  process.exit(PROJECT_STATE_REFUSE_EXIT);
}

/**
 * `--check` (#2818): is PROJECT-STATE.md a render of project-state.json AS
 * RECORDED? The writer renders the markdown from the same state it saves, so
 * a committed pair it wrote renders back byte for byte. A record edited by
 * hand, or a markdown rendered from an older record, does not. It renders
 * before the steps below stamp today's day and promote SC ticks, so the check
 * answers whether the two files agree, not whether the record is due a new
 * run, and it writes nothing. A difference names its first line.
 */
if (CHECK) {
  // The writer creates a missing markdown; a check has nothing to compare (#2827 review).
  if (!existsSync(STATE_MD)) {
    console.error(`project-state: ${STATE_MD} does not exist, so there is no markdown to compare with project-state.json.`);
    console.error(`project-state: render it with \`bun scripts/update-project-state.ts\` from the primary checkout. Nothing was written.`);
    process.exit(PROJECT_STATE_REFUSE_EXIT);
  }
  // #4092: an entry `--new-session` made and nobody wrote is not the day's session.
  const placeholderProblems = sessionPlaceholderViolations(parsed as ProjectState);
  if (placeholderProblems.length > 0) {
    for (const p of placeholderProblems) console.error(`project-state: ${p}`);
    console.error(`project-state: a session entry still holds the placeholder \`--new-session\` wrote. Nothing was written.`);
    process.exit(PROJECT_STATE_REFUSE_EXIT);
  }
  // #5000: a hand-written item that states what a generated item carries is one more claim for a reviewer to re-check.
  const narrativeProblems = narrativeViolations(parsed as ProjectState);
  if (narrativeProblems.length > 0) {
    for (const p of narrativeProblems) console.error(`project-state: ${p}`);
    console.error(`project-state: a hand-written narrative item states a fact \`--new-session\` generates. Nothing was written.`);
    process.exit(PROJECT_STATE_REFUSE_EXIT);
  }
  const committed = readFileSync(STATE_MD, "utf-8");
  const rendered = render(parsed as ProjectState) + "\n";
  if (committed === rendered) {
    console.log("project-state: PROJECT-STATE.md is a render of project-state.json as recorded");
    process.exit(0);
  }
  const a = committed.split("\n");
  const b = rendered.split("\n");
  let line = 0;
  while (line < a.length && line < b.length && a[line] === b[line]) line++;
  console.error(`project-state: PROJECT-STATE.md differs from a render of project-state.json at line ${line + 1}:`);
  console.error(`  in the markdown: ${line < a.length ? JSON.stringify(a[line]) : "(the file ends)"}`);
  console.error(`  rendered:        ${line < b.length ? JSON.stringify(b[line]) : "(the render ends)"}`);
  console.error(`project-state: re-render with \`bun scripts/update-project-state.ts\` from the primary checkout. Nothing was written.`);
  process.exit(PROJECT_STATE_REFUSE_EXIT);
}

const state: ProjectState = parsed as ProjectState;
// #600. This was the UTC calendar day, so an evening EDT session stamped
// tomorrow — and the hook that reads this field back only staged a diff on
// the hours when the two disagreed, which is what made #599 intermittent.
// #2785: then the process zone, which is the currency test's zone only on a
// machine set to it. Now the zone itself, whatever machine runs this.
state.updated = projectStateDay();

// #4092: before the dating check, which holds the session to today and would refuse the one this replaces.
let newSessionNote: string | null = null;
if (NEW_SESSION) {
  const refusal = startNewSession(state, state.updated);
  if (refusal !== null) {
    console.error(`project-state: --new-session refused: ${refusal}.`);
    console.error(`project-state: nothing was written.`);
    process.exit(PROJECT_STATE_REFUSE_EXIT);
  }
  newSessionNote =
    `project-state: --new-session wrote session ${state.session?.number} (${state.session?.prs_merged?.length ?? 0} PRs, ${state.session?.issues_closed?.length ?? 0} issues closed). ` +
    `Write its heading's summary clause, summary, suite and narrative items: \`--check\` refuses while "${SESSION_PLACEHOLDER}" remains.` +
    (newSessionMergeCommits.length > 0 ? `\nproject-state: merged with a merge commit, read from the commit body or the PR title: ${newSessionMergeCommits.join("; ")}.` : "") +
    (newSessionUnreadFacts.length > 0 ? `\nproject-state: GitHub could not give ${newSessionUnreadFacts.join(", ")}: written as unread in its generated item.` : "") +
    (newSessionUnread.length > 0 ? `\nproject-state: GitHub gave no mergedAt for ${newSessionUnread.join(", ")}: their merge time is written as unread.` : "") +
    (newSessionReopened.length > 0 ? `\nproject-state: reopened since the merge, so left out of issues_closed: ${newSessionReopened.join("; ")}.` : "") +
    (newSessionLeftOut.length > 0 ? `\nproject-state: ${newSessionLeftOut.length} first-parent commit(s) are neither "(#N)" nor "Merge pull request #N" and are left out of prs_merged: ${newSessionLeftOut.join("; ")}.` : "");
}

// #2809: a session's date is typed by hand, so the writer holds the session it
// writes to the day it runs, and refuses an archived entry dated ahead, before
// anything is written. The pre-commit hook then stages nothing; it does not
// stop the commit, so the currency test still holds a record staged by hand.
const misdated = sessionDatingViolations(state, state.updated);
if (misdated.length > 0) {
  for (const reason of misdated) console.error(`project-state: ${reason}`);
  console.error(`project-state: nothing was written.`);
  process.exit(PROJECT_STATE_REFUSE_EXIT);
}

/**
 * #2801: stamp a session the first time it is written, from git and the clock.
 *
 * "New" is read, not typed: the record committed at HEAD carries a different
 * `session.number`. A session already stamped keeps its stamp (unless it is the stamp HEAD carries on another number, which is the previous session's span and is restamped, or dropped when origin/main does not resolve), and a session
 * HEAD already carries is left alone, so a later run never moves a span. Both
 * fields are written together or not at all: `written_at` without `base` would
 * read as a measured span with no start.
 *
 * What git cannot answer (no repository, no committed record, no `origin/main`)
 * is UNMEASURED, said once on stderr, and never a refusal: the stamp is an
 * input to a later check, so its absence is that check's UNMEASURED to report.
 */
function stampNewSession(s: CurrentSession | undefined): string | null {
  // The shape check accepts a null session as absent, as render does (round 5).
  if (s === undefined || s === null) return null;
  // Half a stamp is never completed (a span read from it would be a guess), and never silent.
  const half = (s.base === undefined) !== (s.written_at === undefined);
  let stamped = s.base !== undefined && !half;
  const validStamp = (b: unknown, at: unknown) => typeof b === "string" && /^[0-9a-f]{40}$/.test(b) && typeof at === "string" && !Number.isNaN(Date.parse(at));
  // A null or non-sha stamp is a non-measurement, not a span to keep: it is cleared, and the session is stamped afresh if it is new (round 4).
  if (stamped && !validStamp(s.base, s.written_at)) {
    s.base = undefined;
    s.written_at = undefined;
    stamped = false;
    console.warn("project-state: session stamp UNMEASURED — the session's base and written_at are not a commit and an instant, so they were not kept (HEAD's stamp is put back where HEAD has one, else the session is stamped afresh if new).");
  }
  // The record is a few hundred KB and grows; a 1 MiB default buffer would truncate it to an unreadable error.
  // `./` resolves against ROOT, not the repository's top level, so a root inside a larger repository reads its own record.
  const committed = git("show", "HEAD:./project-state.json");
  // Bun reports ENOBUFS with status 0 and the output intact, Node with status null: `error` is the signal in both.
  if (committed.status !== 0 || committed.error) {
    return committed.error ? `git could not read the record at HEAD (${committed.error.message})` : "no record is committed at HEAD to compare the session with";
  }
  let previous: { number?: unknown; base?: unknown; written_at?: unknown } | undefined;
  try {
    previous = (JSON.parse(committed.stdout) as { session?: { number?: unknown; base?: unknown; written_at?: unknown } }).session;
  } catch {
    return "the record committed at HEAD is not JSON";
  }
  if (previous?.number === s.number) {
    // The session HEAD already carries keeps HEAD's span: a malformed edit is put back, not erased (round 6).
    if (!validStamp(s.base, s.written_at) && validStamp(previous?.base, previous?.written_at)) {
      s.base = previous?.base as string;
      s.written_at = previous?.written_at as string;
    }
    if (!validStamp(s.base, s.written_at) && half) {
      s.base = undefined;
      s.written_at = undefined;
      return "the session carries only one of base and written_at, which were dropped";
    }
    return null;
  }
  if (half) {
    // A half span is a guess, so it is not written (round 9).
    s.base = undefined;
    s.written_at = undefined;
    return "the session carries only one of base and written_at, which were dropped";
  }
  // A stamp this session wrote on an earlier uncommitted run is kept; one that is HEAD's own, carried onto a new
  // number, is the previous session's span and is restamped (round 2).
  if (stamped && (previous?.base !== s.base || previous?.written_at !== s.written_at)) return null;
  const origin = git("rev-parse", "--verify", "--quiet", "refs/remotes/origin/main^{commit}");
  const sha = origin.stdout.trim();
  if (origin.status !== 0 || !/^[0-9a-f]{40}$/.test(sha)) {
    if (!stamped) return "origin/main does not resolve";
    // The stamp is the previous session's span: leave none rather than a span that is not this session's.
    s.base = undefined;
    s.written_at = undefined;
    return "origin/main does not resolve, so the previous session's carried stamp was dropped";
  }
  s.base = sha;
  s.written_at = new Date().toISOString();
  return null;
}
const unstamped = stampNewSession(state.session);
if (unstamped !== null) {
  console.warn(`project-state: session stamp UNMEASURED — ${unstamped}, so the session is ${state.session?.base === undefined ? "not stamped" : "left as it is"}.`);
}

// Sync SC status from spec files (promote-only: specs can mark done, never undo)
const specStatus = scanSpecSCStatus();
for (const phase of state.phases) {
  for (const sc of phase.scs) {
    const key = sc.id.toUpperCase();
    if (specStatus[key] === true) sc.done = true;
  }
}

// Update SC count in notes field
const done = state.phases.reduce((n, p) => n + p.scs.filter(s => s.done).length, 0);
const total = state.phases.reduce((n, p) => n + p.scs.length, 0);
const scCountPattern = /\d+\/\d+ SCs done/;
if (state.notes && scCountPattern.test(state.notes)) {
  state.notes = state.notes.replace(scCountPattern, `${done}/${total} SCs done`);
} else {
  const suffix = `Suite: ${done}/${total} SCs done.`;
  state.notes = state.notes ? `${state.notes}\n${suffix}` : suffix;
}

/**
 * Report what actually changed, not that the script ran.
 *
 * This printed `✅ Updated PROJECT-STATE.md (25/25 SCs done)` on every commit
 * unconditionally — the pre-commit hook calls it every time. It only ever
 * RE-RENDERS the markdown from `project-state.json`; nothing here writes new
 * session content, which is the DA's job. So across eight commits on
 * 2026-10-12 it reported success eight times while the latest recorded
 * session stayed at 38, dated the previous day. A green line for work that
 * was never done, in the file whose entire purpose is telling a human where
 * the project is.
 *
 * The SC count was the same shape: `25/25` comes from Phase 0+1, which has
 * been complete for weeks, and has nothing to do with the work being
 * committed. A number that cannot move is not a status.
 */
const jsonBefore = existsSync(STATE_JSON) ? readFileSync(STATE_JSON, "utf-8") : "";
const mdBefore = existsSync(STATE_MD) ? readFileSync(STATE_MD, "utf-8") : "";
const jsonAfter = JSON.stringify(state, null, 2) + "\n";
const mdAfter = render(state) + "\n";

writeFileSync(STATE_JSON, jsonAfter);
writeFileSync(STATE_MD, mdAfter);

const changed = [
  jsonBefore !== jsonAfter ? "project-state.json" : null,
  mdBefore !== mdAfter ? "PROJECT-STATE.md" : null,
].filter(Boolean);

/**
 * What the run RENDERED, not that it ran.
 *
 * "rewrote PROJECT-STATE.md" was true on every one of the runs that
 * dropped session 48, so the summary has to name the sessions that reached
 * the file. A reader who sees yesterday's date at the top of this line
 * knows immediately; a reader who sees "rewrote" learns nothing.
 */
const selection = selectRecentSessions(state.sessions, RENDERED_SESSIONS);
const latest = state.session?.date ?? "(none recorded)";
if (changed.length === 0) {
  console.log(`project-state: unchanged — latest recorded session is ${latest}. ` +
    `This script re-renders; it does not write session content.`);
} else {
  console.log(`✅ project-state: rewrote ${changed.join(" + ")} — latest recorded session ${latest} (${done}/${total} Phase 0+1 SCs)`);
}
if (newSessionNote !== null) console.log(newSessionNote);
console.log(
  `project-state: rendered ${selection.rendered.length} of ${state.sessions.length} session(s) — ` +
    `${selection.rendered.map(s => readSession(s).day ?? s.date).join(", ") || "none"}`,
);
if (selection.undated.length > 0) {
  // UNMEASURED, by name. An entry with no readable date ranks below every
  // dated one however old, which is surprising if you cannot see it — and
  // silence here is indistinguishable from an entry that is merely old.
  console.warn(
    `project-state: ${selection.undated.length} session entr(ies) have no ISO date, so they rank below every dated one:`,
  );
  for (const u of selection.undated) console.warn(`  - ${JSON.stringify(u.date)}`);
}
