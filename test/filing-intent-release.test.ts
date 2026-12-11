/**
 * #3809: a Bash-door `gh issue create` that fails gives its filing intent back.
 *
 * The gate (hooks/VerifyPhaseLock.hook.ts) reserves an intent for each clause
 * it admits and never learns whether the command filed. `releaseCommandIntents`
 * and hooks/FilingIntentRelease.hook.ts (PostToolUseFailure) close that, by
 * `tool_use_id`. The id reaches the intent through `filingGate`, which
 * test/issue-filing-gate.test.ts pins.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join, resolve } from "path";

import {
  intentsInRun,
  ORPHAN_AFTER_MS,
  releaseAllowance,
  releaseCommandIntents,
  repoIntents,
  reserveAllowance,
  settleCommandIntents,
  recordHeartbeat,
  recordRegistrationProof,
  settingsRegisterPostToolUseBash,
  HEARTBEAT_EVERY_MS,
  type FilingLedgerRow,
} from "../lib/issue-filing-gate";

const AT = "2026-12-05T12:59:10.204Z";
const NOW = Date.parse(AT);
const ORIGIN = "hornjason/rungate";
const HOOK = resolve(import.meta.dir, "../hooks/FilingIntentRelease.hook.ts");
const SETTLE_HOOK = resolve(import.meta.dir, "../hooks/FilingIntentSettle.hook.ts");
const URL_OUT = "https://github.com/hornjason/rungate/issues/3786\n";
const CMD = "gh issue create -R hornjason/rungate --title t --body-file /x/body.md";
const FAIL_OUT = "Exit code 1\nopen /x/body.md: no such file or directory";

const base = (key: string) => ({
  at: AT,
  run: "run",
  key,
  id: "new",
  title: "t",
  symptomHash: "h",
  category: "correctness",
  severity: null,
  disposition: "ISSUE",
  refusal: null,
  emitted: true,
  overridden: false,
});

/** A ledger holding one intent reserved for `toolUseId`, the way the gate writes it. */
function reserved(toolUseId: string | null, key = "s.1/" + AT + "/0", run = "run") {
  const ledger: FilingLedgerRow[] = [];
  // Only the fields the intent logic reads; the rest of the row is the gate's.
  const reading = reserveAllowance({ ...base(key), run, toolUseId } as FilingLedgerRow, run, {
    now: NOW,
    append: r => (ledger.push(r), true),
    readLedger: () => ledger,
    cap: 100,
    budgetKey: ORIGIN,
  });
  expect(reading.outcome).toBe("WON");
  return ledger;
}
const budget = (ledger: FilingLedgerRow[]) => repoIntents(ledger, ORIGIN, NOW).length;
const io = (ledger: FilingLedgerRow[]) => ({
  readLedger: () => ledger,
  append: (r: FilingLedgerRow) => (ledger.push(r), true),
});

describe("#3809 releaseCommandIntents", () => {
  test("a failure with no issue URL releases the intent and the repository count drops by one", () => {
    const ledger = reserved("toolu_a");
    expect(budget(ledger)).toBe(1);
    const reading = releaseCommandIntents({ command: CMD, toolUseId: "toolu_a", failed: true, output: FAIL_OUT }, io(ledger));
    expect(reading).toEqual({ outcome: "RELEASED", released: 1 });
    expect(budget(ledger)).toBe(0);
    const last = ledger[ledger.length - 1];
    expect(last.releases, "the release names the intent by its key").toBe(ledger[0].key);
  });

  test("a command that created its issue keeps the intent (URL in a failure's output, or a success)", () => {
    for (const call of [
      { failed: true, output: `${URL_OUT}Exit code 1\nlabel add failed` },
      { failed: false, output: URL_OUT },
    ]) {
      const ledger = reserved("toolu_b");
      expect(releaseCommandIntents({ command: CMD, toolUseId: "toolu_b", ...call }, io(ledger)).outcome).toBe("KEPT_FILED");
      expect(budget(ledger)).toBe(1);
      expect(ledger.length, "nothing written").toBe(1);
    }
  });

  test("an outcome that cannot be read keeps the intent: success with no URL, interrupt, no output", () => {
    const cases: Array<{ failed: boolean; interrupted?: boolean; output: string | null }> = [
      { failed: false, output: "" },
      { failed: true, interrupted: true, output: FAIL_OUT },
      { failed: true, output: null },
    ];
    for (const call of cases) {
      const ledger = reserved("toolu_c");
      expect(releaseCommandIntents({ command: CMD, toolUseId: "toolu_c", ...call }, io(ledger)).outcome).toBe("KEPT_UNREADABLE");
      expect(budget(ledger)).toBe(1);
    }
  });

  test("only an error that proves nothing was sent releases; network, timeout, kill and unknown text keep the intent", () => {
    const unsent = [
      "open /x/body.md: no such file or directory",
      "open /x/body.md: permission denied",
      "To get started with GitHub CLI, please run:  gh auth login",
      "unknown flag: --bogus",
      "required flag(s) \"title\" not set",
      "must provide `--title` and `--body` (or `--fill`) when not running interactively",
      "accepts 0 arg(s), received 1",
      'unknown command "creat" for "gh issue"',
    ];
    for (const out of unsent) {
      const ledger = reserved("toolu_u");
      expect(
        releaseCommandIntents({ command: CMD, toolUseId: "toolu_u", failed: true, output: `Exit code 1\n${out}` }, io(ledger)).outcome,
        out,
      ).toBe("RELEASED");
      expect(budget(ledger)).toBe(0);
    }
    const maybeSent = [
      "error connecting to api.github.com",
      "Post \"https://api.github.com/graphql\": context deadline exceeded (Client.Timeout exceeded while awaiting headers)",
      "HTTP 502: Bad Gateway",
      "Killed",
      "something nobody has seen before",
      "",
    ];
    for (const out of maybeSent) {
      const ledger = reserved("toolu_v");
      expect(
        releaseCommandIntents({ command: CMD, toolUseId: "toolu_v", failed: true, output: `Exit code 1\n${out}` }, io(ledger)).outcome,
        out,
      ).toBe("KEPT_UNREADABLE");
      expect(budget(ledger)).toBe(1);
    }
  });

  test("no matching intent writes nothing: other id, no id, unnamed intent, already released", () => {
    const ledger = reserved("toolu_d");
    for (const id of ["toolu_other", null, undefined, ""]) {
      expect(releaseCommandIntents({ command: CMD, toolUseId: id, failed: true, output: FAIL_OUT }, io(ledger)).outcome).toBe("NO_INTENT");
    }
    expect(ledger.length).toBe(1);
    const unnamed = reserved(null);
    expect(releaseCommandIntents({ command: CMD, toolUseId: "toolu_d", failed: true, output: FAIL_OUT }, io(unnamed)).outcome).toBe("NO_INTENT");
    releaseAllowance(ledger[0] as never, r => (ledger.push(r), true));
    const before = ledger.length;
    expect(releaseCommandIntents({ command: CMD, toolUseId: "toolu_d", failed: true, output: FAIL_OUT }, io(ledger)).outcome).toBe("NO_INTENT");
    expect(ledger.length, "a second release is not written").toBe(before);
  });

  test("a failure of a command that is not one plain create keeps the intent: the issue may exist with its URL captured", () => {
    for (const command of [
      `URL=$(${CMD}) && gh issue comment 1 --body x`,
      `${CMD} >/dev/null; false`,
      `${CMD} | tee out.txt`,
      `${CMD}\nfalse`,
      "",
      null,
      undefined,
    ]) {
      const ledger = reserved("toolu_k");
      const call = { toolUseId: "toolu_k", failed: true, output: FAIL_OUT, command };
      expect(releaseCommandIntents(call, io(ledger)).outcome, String(command)).toBe("KEPT_UNREADABLE");
      expect(budget(ledger)).toBe(1);
    }
  });

  // #4384: gh resolves labels before it creates the issue, so its missing-label
  // error proves nothing was sent; and the kit's `(cd D && gh issue create …)` form is one create.
  const MISSING_LABEL = "Exit code 1\ncould not add label: 'engine' not found";
  const CD_CMD = "(cd /tmp/x && gh issue create --title t --body-file f)";

  test("#4384 gh's missing-label error releases a plain create", () => {
    const ledger = reserved("toolu_m");
    expect(releaseCommandIntents({ command: CMD, toolUseId: "toolu_m", failed: true, output: MISSING_LABEL }, io(ledger))).toEqual({
      outcome: "RELEASED",
      released: 1,
    });
    expect(budget(ledger)).toBe(0);
  });

  test("#4384 the same error from `(cd <dir> && gh issue create …)` releases too", () => {
    const ledger = reserved("toolu_n");
    expect(releaseCommandIntents({ command: CD_CMD, toolUseId: "toolu_n", failed: true, output: MISSING_LABEL }, io(ledger))).toEqual({
      outcome: "RELEASED",
      released: 1,
    });
    expect(budget(ledger)).toBe(0);
  });

  test("#4384 a quoted directory in the subshell releases too", () => {
    for (const command of [`(cd "/a b" && gh issue create --title t)`, `(cd '/a b' && gh issue create --title t)`]) {
      const ledger = reserved("toolu_q");
      expect(releaseCommandIntents({ command, toolUseId: "toolu_q", failed: true, output: MISSING_LABEL }, io(ledger)).outcome, command).toBe("RELEASED");
    }
  });

  test("#4384 any other chaining around the subshell still fails closed", () => {
    for (const command of [
      `${CD_CMD} ; echo`,
      `${CD_CMD} && echo`,
      "(cd /tmp/x && gh issue create --title t) | tee o",
      "(cd /tmp/x && gh issue create --title t && gh issue comment 1 --body x)",
      "(cd /tmp/x && rm -rf y && gh issue create --title t)",
      "(cd /tmp/x; gh issue create --title t)",
      "(cd $(pwd) && gh issue create --title t)",
      "(cd /tmp/x && gh issue create --title t) > o",
      "(gh issue create --title t && cd /tmp/x)",
    ]) {
      const ledger = reserved("toolu_o");
      expect(releaseCommandIntents({ command, toolUseId: "toolu_o", failed: true, output: MISSING_LABEL }, io(ledger)).outcome, command).toBe(
        "KEPT_UNREADABLE",
      );
      expect(budget(ledger)).toBe(1);
    }
  });

  test("#4384 the subshell form with an unrecognised failure keeps its intent", () => {
    const ledger = reserved("toolu_p");
    expect(
      releaseCommandIntents({ command: CD_CMD, toolUseId: "toolu_p", failed: true, output: "Exit code 1\nHTTP 502: Bad Gateway" }, io(ledger)).outcome,
    ).toBe("KEPT_UNREADABLE");
    expect(budget(ledger)).toBe(1);
  });

  test("an unreadable ledger, or a release that cannot land, is UNMEASURED and the intent stands", () => {
    const ledger = reserved("toolu_e");
    expect(
      releaseCommandIntents({ command: CMD, toolUseId: "toolu_e", failed: true, output: FAIL_OUT }, { readLedger: () => null, append: () => true }).outcome,
    ).toBe("UNMEASURED");
    expect(
      releaseCommandIntents({ command: CMD, toolUseId: "toolu_e", failed: true, output: FAIL_OUT }, { readLedger: () => ledger, append: () => false }).outcome,
    ).toBe("UNMEASURED");
    expect(budget(ledger)).toBe(1);
  });

  test("every intent one command reserved is released together, and a sibling command's is not", () => {
    const ledger = reserved("toolu_f", "s.1/" + AT + "/0");
    const more = reserved("toolu_f", "s.1/" + AT + "/1");
    const other = reserved("toolu_g", "s.2/" + AT + "/0");
    const all = [...ledger, ...more, ...other];
    expect(budget(all)).toBe(3);
    expect(releaseCommandIntents({ command: CMD, toolUseId: "toolu_f", failed: true, output: FAIL_OUT }, io(all))).toEqual({ outcome: "RELEASED", released: 2 });
    expect(budget(all), "the other command's intent still counts").toBe(1);
  });
});

describe("#3809 FilingIntentRelease hook", () => {
  let dir: string;
  let ledgerFile: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "rg-intent-release-"));
    ledgerFile = join(dir, "finding-ledger.jsonl");
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const run = (input: Record<string, unknown>) =>
    spawnSync("bun", [HOOK], {
      input: JSON.stringify({ tool_name: "Bash", session_id: "s", ...input }),
      env: { ...process.env, RUNGATE_FINDING_LEDGER: ledgerFile, RUNGATE_WORK_DIR: dir, PAI_WORK_DIR: dir },
      encoding: "utf-8",
      timeout: 30_000,
    });
  const seed = (id: string) =>
    writeFileSync(ledgerFile, reserved(id).map(r => JSON.stringify(r)).join("\n") + "\n");
  const rows = () => readFileSync(ledgerFile, "utf-8").trim().split("\n").map(l => JSON.parse(l) as FilingLedgerRow);

  test("a PostToolUseFailure for the reserved tool_use_id appends the release", () => {
    seed("toolu_h");
    const res = run({ hook_event_name: "PostToolUseFailure", tool_use_id: "toolu_h", tool_input: { command: CMD }, error: FAIL_OUT });
    expect(res.status).toBe(0);
    const out = rows();
    expect(out.length).toBe(2);
    expect(out[1].releases).toBe(out[0].key);
    expect(budget(out)).toBe(0);
  });

  test("the same input as a PostToolUse, a URL in the error, or another id releases nothing", () => {
    seed("toolu_i");
    const tool_input = { command: CMD };
    run({ hook_event_name: "PostToolUse", tool_use_id: "toolu_i", tool_input, error: FAIL_OUT });
    run({ hook_event_name: "PostToolUseFailure", tool_use_id: "toolu_i", tool_input, error: URL_OUT + FAIL_OUT });
    run({ hook_event_name: "PostToolUseFailure", tool_use_id: "toolu_zzz", tool_input, error: FAIL_OUT });
    run({ hook_event_name: "PostToolUseFailure", tool_input, error: FAIL_OUT });
    // The URL-in-error call ran and kept its intent, so it is settled (#3821); nothing else is written.
    expect(rows().filter(r => r.releases != null).length, "no release").toBe(0);
    expect(rows().map(r => (r.settles ? "settle" : "intent"))).toEqual(["intent", "settle"]);
    expect(budget(rows())).toBe(1);
  });

  test("an interrupted call, and a command that is not one plain create, keep the intent", () => {
    seed("toolu_j");
    const failure = { hook_event_name: "PostToolUseFailure", tool_use_id: "toolu_j", error: FAIL_OUT };
    run({ ...failure, tool_input: { command: CMD }, is_interrupt: true });
    run({ ...failure, tool_input: { command: `${CMD} >/dev/null; false` } });
    run({ ...failure });
    expect(rows().filter(r => r.releases != null).length, "an interrupt, a compound command and a missing command all fail closed").toBe(0);
    expect(budget(rows())).toBe(1);
    run({ ...failure, tool_input: { command: CMD } });
    expect(rows().filter(r => r.releases != null).length, "control: the plain failing create does release").toBe(1);
    expect(budget(rows())).toBe(0);
  });
});

// ── #3821: a gh issue create a sibling PreToolUse hook denied never ran, fires
// no PostToolUse and no PostToolUseFailure, and its intent used to hold a
// repository slot for the whole 24 h window. A call that ran is SETTLED by one
// of those two events; an intent that is still unsettled after longer than a
// Bash call can run is one that never ran.
const LATER = NOW + ORPHAN_AFTER_MS + 60_000;
const SOON = NOW + ORPHAN_AFTER_MS - 60_000;
const budgetAt = (ledger: FilingLedgerRow[], at: number) => repoIntents(ledger, ORIGIN, at).length;
const settle = (ledger: FilingLedgerRow[], id: string, event: "PostToolUse" | "PostToolUseFailure" = "PostToolUse") =>
  settleCommandIntents({ toolUseId: id, event, at: new Date(NOW + 5 * 60_000).toISOString() }, io(ledger));

describe("#3821 an intent no Post event settled lapses after a Bash call's longest run", () => {
  test("a denied call's intent stops counting once the settle hook is proven installed, a settled one keeps counting", () => {
    const denied = reserved("toolu_denied", "s.1/" + AT + "/0");
    const ran = reserved("toolu_ran", "s.2/" + AT + "/0");
    const ledger = [...denied, ...ran];
    expect(settle(ledger, "toolu_ran")).toEqual({ outcome: "SETTLED", settled: 1 });
    expect(budgetAt(ledger, SOON), "inside the window both still count").toBe(2);
    expect(budgetAt(ledger, LATER), "only the call that ran still counts").toBe(1);
    expect(repoIntents(ledger, ORIGIN, LATER)).toEqual([ran[0].key]);
  });

  test("with no settle row anywhere the hook is not proven installed, so nothing lapses (fail closed)", () => {
    const ledger = reserved("toolu_k");
    expect(budgetAt(ledger, LATER)).toBe(1);
  });

  test("an intent that names no tool_use_id can only age out with the day", () => {
    const unnamed = reserved(null, "s.3/" + AT + "/0");
    const ran = reserved("toolu_l", "s.4/" + AT + "/0");
    const ledger = [...unnamed, ...ran];
    settle(ledger, "toolu_l");
    expect(budgetAt(ledger, LATER)).toBe(2);
  });

  test("a failure's settle row does not prove the success-path hook: with only FilingIntentRelease installed nothing lapses", () => {
    const denied = reserved("toolu_t", "s.7/" + AT + "/0");
    const failed = reserved("toolu_u", "s.8/" + AT + "/0");
    const ledger = [...denied, ...failed];
    expect(settle(ledger, "toolu_u", "PostToolUseFailure")).toEqual({ outcome: "SETTLED", settled: 1 });
    expect(budgetAt(ledger, LATER)).toBe(2);
  });

  test("the proof is the checkout's: another run's settle row does not lapse this run's denied intent", () => {
    const mine = reserved("toolu_v", "s.9/" + AT + "/0", "run-a");
    const theirs = reserved("toolu_w", "s.10/" + AT + "/0", "run-b");
    const ledger = [...mine, ...theirs];
    settle(ledger, "toolu_w");
    expect(repoIntents(ledger, ORIGIN, LATER), "run-b's proof is not run-a's: both count").toEqual([mine[0].key, theirs[0].key]);
    const third = reserved("toolu_x", "s.11/" + AT + "/0", "run-a");
    expect(recordHeartbeat(io(third), "run-b", NOW + 10 * 60_000), "run-b's heartbeat does not prove run-a").toBe("WRITTEN");
    expect(repoIntents(third, ORIGIN, LATER)).toEqual([third[0].key]);
    expect(recordHeartbeat(io(third), "run-a", NOW + 10 * 60_000)).toBe("WRITTEN");
    expect(repoIntents(third, ORIGIN, LATER), "run-a's own heartbeat lapses run-a's denied intent").toEqual([]);
    expect(repoIntents(ledger, ORIGIN, SOON), "inside the bound both count").toEqual([mine[0].key, theirs[0].key]);
  });

  test("a heartbeat is the proof in a fresh ledger: the first denied create lapses, and without it nothing does", () => {
    const denied = reserved("toolu_hb", "s.30/" + AT + "/0");
    expect(budgetAt(denied, LATER), "no proof yet: fails closed").toBe(1);
    expect(recordHeartbeat(io(denied), "run", NOW + 10 * 60_000)).toBe("WRITTEN");
    expect(budgetAt(denied, LATER), "the heartbeat proves the hook; the denied intent lapses").toBe(0);
    expect(budgetAt(denied, SOON), "inside the bound it still counts").toBe(1);
  });

  test("a registered settle hook is the proof in a fresh ledger: a denied first create lapses; unregistered, or unmeasured, it holds", () => {
    const denied = reserved("toolu_rg", "s.40/" + AT + "/0");
    expect(budgetAt(denied, LATER), "no proof yet: fails closed").toBe(1);
    const unreg = reserved("toolu_rg2", "s.41/" + AT + "/0");
    expect(recordRegistrationProof(io(unreg), () => false, "run", NOW + 1000)).toBe("NOT_REGISTERED");
    expect(recordRegistrationProof(io(unreg), () => { throw new Error("unreadable scope"); }, "run", NOW + 1000)).toBe("UNMEASURED");
    expect(budgetAt(unreg, LATER), "hook not registered: the create may have run, the 24 h hold stays").toBe(1);
    expect(recordRegistrationProof(io(denied), () => true, "run", NOW + 1000)).toBe("WRITTEN");
    expect(budgetAt(denied, LATER), "hook registered: the denied intent lapses after the bound").toBe(0);
    expect(budgetAt(denied, SOON), "inside the bound it still counts").toBe(1);
    const n = denied.length;
    expect(recordRegistrationProof(io(denied), () => true, "run", NOW + 2000)).toBe("FRESH");
    expect(denied.length).toBe(n);
    expect(recordRegistrationProof({ readLedger: () => null, append: () => true }, () => true, "run")).toBe("UNMEASURED");
  });

  test("a registration proof is the checkout's: another run's does not lapse this run's intent", () => {
    const denied = reserved("toolu_rc", "s.42/" + AT + "/0", "run-a");
    expect(recordRegistrationProof(io(denied), () => true, "run-b", NOW + 1000)).toBe("WRITTEN");
    expect(budgetAt(denied, LATER), "run-b's registration is not run-a's").toBe(1);
    expect(recordRegistrationProof(io(denied), () => true, null, NOW + 1000), "no nameable checkout, no proof").toBe("UNMEASURED");
    expect(recordRegistrationProof(io(denied), () => true, "run-a", NOW + 1000)).toBe("WRITTEN");
    expect(budgetAt(denied, LATER)).toBe(0);
  });

  test("registration means PostToolUse on a matcher that covers Bash: a Stop or Write registration does not count", () => {
    const doc = (event: string, matcher: string | undefined, cmd = "bun /h/FilingIntentSettle.hook.ts") =>
      JSON.stringify({ hooks: { [event]: [{ ...(matcher === undefined ? {} : { matcher }), hooks: [{ type: "command", command: cmd }] }] } });
    const reg = (d: string) => settingsRegisterPostToolUseBash([d], "FilingIntentSettle");
    expect(reg(doc("PostToolUse", "Bash"))).toBe(true);
    expect(reg(doc("PostToolUse", "Edit|Bash"))).toBe(true);
    expect(reg(doc("PostToolUse", undefined))).toBe(true);
    expect(reg(doc("PostToolUse", "*"))).toBe(true);
    expect(reg(doc("Stop", "Bash"))).toBe(false);
    expect(reg(doc("PreToolUse", "Bash"))).toBe(false);
    expect(reg(doc("PostToolUse", "Write"))).toBe(false);
    expect(reg(doc("PostToolUse", "Bash", "bun /h/Other.hook.ts"))).toBe(false);
    expect(() => reg("{not json")).toThrow();
  });

  test("a heartbeat is written at most once an hour, and a stale proof is refreshed", () => {
    const ledger = reserved("toolu_hb2", "s.31/" + AT + "/0");
    expect(recordHeartbeat(io(ledger), "run", NOW)).toBe("WRITTEN");
    const n = ledger.length;
    expect(recordHeartbeat(io(ledger), "run", NOW + HEARTBEAT_EVERY_MS - 1000)).toBe("FRESH");
    expect(ledger.length).toBe(n);
    expect(recordHeartbeat(io(ledger), "run", NOW + HEARTBEAT_EVERY_MS + 1000)).toBe("WRITTEN");
    expect(recordHeartbeat({ readLedger: () => null, append: () => true }, "run")).toBe("UNMEASURED");
  });

  test("a heartbeat row is no intent and no release: the budget and the run count read the same without it", () => {
    const ledger = reserved("toolu_hb3", "s.32/" + AT + "/0");
    recordHeartbeat(io(ledger), "run", NOW + 1000);
    expect(budgetAt(ledger, SOON)).toBe(1);
    expect(intentsInRun(ledger, "run", SOON)).toBe(1);
    expect(ledger.some(r => r.emitted === true && r.key?.startsWith("heartbeat/"))).toBe(false);
  });

  test("a settle row older than the window proves nothing", () => {
    const denied = reserved("toolu_y", "s.12/" + AT + "/0");
    const old = reserved("toolu_z", "s.13/" + AT + "/0");
    const ledger = [...denied, ...old];
    settle(ledger, "toolu_z");
    const day = 24 * 60 * 60 * 1000;
    // Everything is a day old: the intents age out on their own, so use a fresh
    // intent against an ancient settle row.
    const ancient = ledger.map(r => (r.settles != null ? { ...r, at: new Date(NOW - day - 1000).toISOString() } : r));
    const fresh = reserved("toolu_fresh", "s.14/" + AT + "/0");
    expect(repoIntents([...ancient, ...fresh], ORIGIN, LATER).length, "no settle row in the window, so the unsettled ones still count").toBe(3);
  });

  test("the run's own cap reads the same lapse as the repository's", () => {
    const denied = reserved("toolu_m", "s.5/" + AT + "/0");
    const ran = reserved("toolu_n", "s.6/" + AT + "/0");
    const ledger = [...denied, ...ran];
    settle(ledger, "toolu_n");
    expect(intentsInRun(ledger, "run", LATER)).toBe(1);
  });

  test("the settle row carries the write time, not the intent's reservation time", () => {
    const ledger = reserved("toolu_t", "s.20/" + AT + "/0");
    const wrote = new Date(NOW + 7 * 60_000).toISOString();
    expect(settleCommandIntents({ toolUseId: "toolu_t", event: "PostToolUse", at: wrote }, io(ledger)).outcome).toBe("SETTLED");
    const row = ledger.find(r => r.settles != null);
    expect(row?.at, "the intent was reserved at AT; the settle was written later").toBe(wrote);
    expect(row?.at).not.toBe(AT);
  });

  test("settling writes only for a live intent that names the call", () => {
    const ledger = reserved("toolu_o");
    const before = ledger.length;
    expect(settle(ledger, "toolu_zzz").outcome).toBe("NO_INTENT");
    expect(settleCommandIntents({ toolUseId: null, event: "PostToolUse" }, io(ledger)).outcome).toBe("NO_INTENT");
    expect(ledger.length).toBe(before);
    expect(settle(ledger, "toolu_o")).toEqual({ outcome: "SETTLED", settled: 1 });
    expect(settle(ledger, "toolu_o").outcome, "already settled").toBe("NO_INTENT");
    expect(settleCommandIntents({ toolUseId: "toolu_o", event: "PostToolUse" }, { readLedger: () => null, append: () => true }).outcome).toBe("UNMEASURED");
  });
});

describe("#3821 FilingIntentSettle hook", () => {
  let dir: string;
  let ledgerFile: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "rg-intent-settle-"));
    ledgerFile = join(dir, "finding-ledger.jsonl");
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const run = (hook: string, input: Record<string, unknown>) =>
    spawnSync("bun", [hook], {
      input: JSON.stringify({ tool_name: "Bash", session_id: "s", ...input }),
      env: { ...process.env, RUNGATE_FINDING_LEDGER: ledgerFile, RUNGATE_WORK_DIR: dir, PAI_WORK_DIR: dir },
      encoding: "utf-8",
      timeout: 30_000,
    });
  const seed = (id: string) =>
    writeFileSync(ledgerFile, reserved(id).map(r => JSON.stringify(r)).join("\n") + "\n");
  const rows = () => readFileSync(ledgerFile, "utf-8").trim().split("\n").map(l => JSON.parse(l) as FilingLedgerRow);

  test("a PostToolUse for the reserved tool_use_id appends a settle row naming the intent", () => {
    seed("toolu_p");
    expect(run(SETTLE_HOOK, { hook_event_name: "PostToolUse", tool_use_id: "toolu_p" }).status).toBe(0);
    const out = rows();
    expect(out.length, "the intent, its settle, and the hook's own checkout's heartbeat (the seeded intent is another run's)").toBe(3);
    expect(out[1].settles).toBe(out[0].key);
    expect(out[2].key?.startsWith("heartbeat/")).toBe(true);
  });

  test("another id or no id settles nothing (one heartbeat only), and a non-Bash tool writes nothing", () => {
    seed("toolu_q");
    run(SETTLE_HOOK, { hook_event_name: "PostToolUse", tool_use_id: "toolu_zzz" });
    run(SETTLE_HOOK, { hook_event_name: "PostToolUse" });
    const out = rows();
    expect(out.length, "the intent and one heartbeat; the second call finds it fresh").toBe(2);
    expect(out[1].key?.startsWith("heartbeat/")).toBe(true);
    expect(out[1].settles).toBe(out[1].key);
    expect(out.filter(r => r.settles === out[0].key).length, "the reserved intent is not settled").toBe(0);
    run(SETTLE_HOOK, { hook_event_name: "PostToolUse", tool_use_id: "toolu_q", tool_name: "Read" });
    expect(rows().length).toBe(2);
  });

  test("the release hook settles an intent it keeps (a failure that may have filed), and not one it releases", () => {
    seed("toolu_r");
    run(HOOK, { hook_event_name: "PostToolUseFailure", tool_use_id: "toolu_r", tool_input: { command: CMD }, error: "Exit code 1\nconnection reset by peer" });
    const kept = rows();
    expect(kept.length).toBe(2);
    expect(kept[1].settles).toBe(kept[0].key);
    seed("toolu_s");
    run(HOOK, { hook_event_name: "PostToolUseFailure", tool_use_id: "toolu_s", tool_input: { command: CMD }, error: FAIL_OUT });
    const released = rows();
    expect(released.length).toBe(2);
    expect(released[1].releases).toBe(released[0].key);
    expect(released[1].settles ?? null).toBeNull();
  });
});
