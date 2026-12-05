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
  releaseAllowance,
  releaseCommandIntents,
  repoIntents,
  reserveAllowance,
  type FilingLedgerRow,
} from "../lib/issue-filing-gate";

const AT = "2026-12-05T12:59:10.204Z";
const NOW = Date.parse(AT);
const ORIGIN = "hornjason/rungate";
const HOOK = resolve(import.meta.dir, "../hooks/FilingIntentRelease.hook.ts");
const URL_OUT = "https://github.com/hornjason/rungate/issues/3786\n";
const CMD = "gh issue create -R hornjason/rungate --title t --body-file /x/body.md";
const FAIL_OUT = "Exit code 1\nopen /x/body.md: no such file or directory";

const base = (key: string) => ({
  at: AT,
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
function reserved(toolUseId: string | null, key = "s.1/" + AT + "/0") {
  const ledger: FilingLedgerRow[] = [];
  // Only the fields the intent logic reads; the rest of the row is the gate's.
  const reading = reserveAllowance({ ...base(key), toolUseId } as FilingLedgerRow, "run", {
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

  test("the same input as a PostToolUse, a URL in the error, or another id writes nothing", () => {
    seed("toolu_i");
    const tool_input = { command: CMD };
    run({ hook_event_name: "PostToolUse", tool_use_id: "toolu_i", tool_input, error: FAIL_OUT });
    run({ hook_event_name: "PostToolUseFailure", tool_use_id: "toolu_i", tool_input, error: URL_OUT + FAIL_OUT });
    run({ hook_event_name: "PostToolUseFailure", tool_use_id: "toolu_zzz", tool_input, error: FAIL_OUT });
    run({ hook_event_name: "PostToolUseFailure", tool_input, error: FAIL_OUT });
    expect(rows().length, "still only the intent").toBe(1);
  });

  test("an interrupted call, and a command that is not one plain create, keep the intent", () => {
    seed("toolu_j");
    const failure = { hook_event_name: "PostToolUseFailure", tool_use_id: "toolu_j", error: FAIL_OUT };
    run({ ...failure, tool_input: { command: CMD }, is_interrupt: true });
    run({ ...failure, tool_input: { command: `${CMD} >/dev/null; false` } });
    run({ ...failure });
    expect(rows().length, "an interrupt, a compound command and a missing command all fail closed").toBe(1);
    run({ ...failure, tool_input: { command: CMD } });
    expect(rows().length, "control: the plain failing create does release").toBe(2);
  });
});
