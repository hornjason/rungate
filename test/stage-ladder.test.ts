/**
 * The plan is executed, not read.
 *
 * `lib/stage-ladder.ts` says why this exists. The short version: Stage A's
 * definition of done lived in three prose documents that nothing compared,
 * and the agent that built the stage scored it wrong twice — 5 of 6 against
 * a real 3 of 7, and then a FAILURE after it had passed.
 *
 * The fix is that no sentence anywhere says a stage is done. Each item
 * carries a shell command, and the cases below RUN them. A stage is complete
 * when its commands exit 0.
 *
 * ## What was broken to prove these can fail
 *
 * Every rule in `ladderViolations` has a negative case below that plants the
 * violation and asserts the message. Beyond that, each of Stage A's seven
 * verify commands was run against an empty scratch tree on 2026-11-01 and
 * all seven refused — so none of them is a command that passes regardless of
 * the repository, which is the failure mode that makes a green ladder
 * worthless. `A1.verify` was then set to `false` in the live file and this
 * suite went red naming it, green again on restore.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { spawnSync } from "child_process";
import { BOARD_SNAPSHOT_DIR_ENV, MEASURED_SHORT_MARKER as SCRIPT_MARKER, PENDING_PLACEMENT_MARKER } from "../scripts/board-conformance";
import { withoutAmbientGitOverrides } from "../lib/git-isolation";
import { generateProjectState } from "../lib/scaffold/steps";
import { AGENT_TEST_RUN_ENV, decideLiveBoard, isLiveBoardItem, mergeBaseReadApplies } from "../lib/live-board-items";
import {
  COMMAND_NOT_FOUND,
  ITEM_SCOPES,
  PROJECT_STATE_KEYS,
  REFUSAL_EXCERPT_CHARS,
  REFUSAL_EXCERPT_LINES,
  refusalExcerpt,
  measuredOf,
  withLoadTolerantTimeout,
  NESTED_TEST_TIMEOUT_MS,
  shortReadDetail,
  snapshotAgeMs,
  timedOutTake,
  timeoutLine,
  LIVE_BOARD_REREADS,
  LIVE_BOARD_REREAD_WAIT_MS,
  readsLiveBoard,
  rereadShort,
  liveBoardDecision,
  mergeBaseReadingOf,
  MEASURED_SHORT_MARKER,
  mergeBaseItemReader,
  splitInherited,
  type MergeBaseReading,
  readLiveBoardDiff,
  type DiffReading,
  type GitRun,
  type LiveBoardDecision,
  claimedImprovements,
  ladderViolations,
  nextStage,
  openImprovements,
  retrosOwed,
  stageIsComplete,
  stageLadderViolations,
  type Retro,
  type Stage,
} from "../lib/stage-ladder.ts";

const ROOT = join(import.meta.dir, "..");
const doc = JSON.parse(readFileSync(join(ROOT, "project-state.json"), "utf-8")) as {
  goal: { statement: string; verify: string };
  goals: { id: number }[];
  stages: Stage[];
};
const stages = doc.stages;

/**
 * How many done items may have their evidence outside this repository.
 *
 * Exactly one: Stage A's A2, whose evidence is `~/.claude/FLEET-STATE.md`.
 * Asserted rather than described, so a second item cannot become
 * unrunnable-in-CI without somebody editing this line and saying why.
 */
const MACHINE_SCOPED_ALLOWED = 1;

/**
 * How many done items may need a credential CI does not hold. **Zero.**
 *
 * It was one for part of 2026-11-02. B4 reads the board's Criteria column,
 * a ProjectV2 custom field on a USER-level project, and
 * `secrets.GITHUB_TOKEN` is repository-scoped — run `41406458500` has B1
 * and B3 passing in the same shard B4 failed in, on the same token, which
 * is the control that named the variable.
 *
 * Jason added a `read:project` secret the same day and
 * `ci.trackerTokenSecret` now names it, so B4 is executed by CI like any
 * other item and the debt is paid. The scope itself stays in
 * {@link ITEM_SCOPES} — the mechanism is still the right answer the next
 * time evidence sits behind a credential, and deleting it would mean
 * rediscovering it under a red build.
 *
 * An equality, like {@link MACHINE_SCOPED_ALLOWED}, and now at the floor:
 * any rise is a stage item becoming unverifiable in CI and needs somebody
 * to edit this line and say why.
 */
const CREDENTIALED_ALLOWED = 0;

/**
 * How long the whole loop below gets. Some of its verify commands read the
 * live GitHub API and they run one after another, so this is a sum.
 *
 * Measured 2026-11-02: the whole loop, 4.9s. Measured again 2026-11-15
 * (#2227): 59s, because most done items now read the live board at about
 * 5s each, so the 60s budget killed the case the moment E4 was recorded
 * done. Raised to three times that sum: room for a slow API, and still a
 * bound a hung command cannot hold CI open past.
 *
 * **No count of API-backed items is stated here, deliberately.** Two
 * revisions of this comment carried one and both were wrong: the first
 * said "four" when B5 runs `--list-readings` and opens no connection, and
 * it stayed wrong when B4 became `credentialed` and stopped being
 * executed at all. A number in a comment is a second decider that nothing
 * runs. What catches a budget that has gone tight is the `failed`
 * assertion's own message: a killed command is reported as `exited null`,
 * and that message says to raise this constant rather than untick a true
 * item.
 */
const LIVE_VERIFY_BUDGET_MS = 180_000;

/**
 * How many stages are finished. An EQUALITY, so it refuses a fall as well
 * as a rise: completing a stage is a deliberate edit here, and a stage
 * going backwards is a regression rather than a number somebody lowers.
 *
 * Finished, in the order they finished, each with the commit that closed
 * it — a date nobody can check is the same second decider the budget
 * above warns about, and this list had already drifted once:
 *
 *   A  2026-10-31  ab075245
 *   B  2026-11-02  f1024585
 *   G  2026-11-06  c6fc43c0
 *   H  2026-11-06  63885fc4   <- the fourth, and the prose never named it
 *   C  2026-11-07  this commit
 *
 * Stages G and H are complete ahead of D through F, which the ladder
 * permits — stages are a dependency order, not a queue, and their items
 * depend on nothing those stages carry.
 *
 * **B went backwards and came back, both on 2026-11-08, and the round trip
 * is the reason this number is an equality rather than a high-water mark.**
 * B2 is the state claim "every engine criterion either names an open issue
 * or is recorded as already true". Closing #1892 removed SC-2620's only
 * open issue, `criterion-coverage` fell to 25 of 26, and B2's own verify
 * began exiting 1 on `main` rather than only on a branch (run 42462454264
 * at `a0201e21`, one failure, this item) — so #1899 set it `done: false`
 * and dropped this number to 4, leaving the command untouched. #1899 then
 * ticked SC-2620, `criterion-coverage` returned to 26 of 26, and the verify
 * exits 0 against the spec as `origin/main` holds it at `f081246d`. Hence
 * 5 again.
 *
 * The re-tick restores the reading. It does not fix either thing the fall
 * exposed, both recorded in B2's own `what` and both Jason's call:
 *
 *   - B2 is a STATE reading rather than a delivered capability, so it flaps
 *     on every spec tick that briefly shortens the board — and "`board-
 *     conformance` exits 0" is F2's done-condition, restated here, which is
 *     what rule 10 forbids.
 *   - Its verify reads the spec from `origin/main` (D3, #1896), so a pull
 *     request that FIXES a short board is measured against the unfixed
 *     `main` and cannot prove itself. With `test` a required check, that is
 *     a deadlock: no spec tick moving `criterion-coverage` can merge. #1899
 *     did not solve it — it unticked the item, which works once.
 *
 * **B went backwards again on 2026-11-09, and this time it is not a flap.**
 * The same shape as above, a different item. B4 is the state claim "the
 * board's Criteria field is populated for every engine issue". Filing
 * #1938, #1939 and #1940 into the `Pipeline Phase 7` milestone put three
 * issues into that reading's population and it fell to 5 of 8. B3
 * (`blocked-by-edges`) fell with it, to 5 of 8, and was repaired
 * mechanically — `rungate plan-deps --repo hornjason/rungate
 * --milestone-prefix Pipeline --write` derived 9 edges across 5 issues and
 * the reading is `MET 8 of 8` again.
 *
 * B4 has no such path, and the measurement is on #1945:
 *
 *   - `board-mirror` is the Criteria column's ONLY writer, and **no
 *     workflow invokes it**. Its one occurrence in `.github/workflows/` is
 *     a comment in `board-ready.yml` naming the problem in Claim 7's own
 *     words — "Ready is reachable today only by somebody running
 *     `board-mirror --ready --write` by hand".
 *   - `board-mirror` reads **no project token**. `BOARD_PROJECT_TOKEN` is
 *     read by `lib/board-ready-fanout.ts` and three workflows and by
 *     nothing in `board-mirror`, so it authenticates as the `gh` CLI user
 *     and GitHub refuses every ProjectV2 field for want of `read:project`.
 *
 * So B4 is a reading that every newly filed engine issue lowers and that
 * nothing automatic can raise. It is `done: false` and this is 4. Unlike
 * #1899's untick, no re-tick restores it: the item needs a writer, not a
 * number. That is the third instance of the defect B2's entry already
 * names — a STATE reading standing in for a delivered capability.
 *
 * **D completed on 2026-11-12, and this is 5** — A, C, D, G and H. D4 was
 * its last item: #2031 (merged `812f7e04`, closing #1983) made its case able
 * to fail, and the tick names that case. B is still the stage not counted:
 * its reading is MET 7 of 7 today, but its writer is still a hand-run
 * `board-mirror`, so ticking it would make the next hand-milestoned issue
 * redden every pull request — the board self-repair recorded on #2020 is
 * what lets it count.
 *
 * **B completed on 2026-11-13, and this is 6** — A, B, C, D, G and H. That
 * self-repair is #2062, shipped by PR #2092: `phase-order.yml` now runs
 * `board-mirror --project … --write` with `RUNGATE_PROJECT_TOKEN` whenever an
 * issue's milestone changes, so a hand-milestoned engine issue gets its
 * Criteria cell (and its queue label) with nobody running anything. Measured
 * the same day rather than assumed: ten engine issues were milestoned by hand
 * and `criteria-field` went from MET 21 of 21 to MET 31 of 31 with no hand
 * step. B4 was then ticked on that reading, and it was the stage's last item.
 *
 * **E completed on 2026-11-15, and this is 7** — A, B, C, D, E, G and H. E4
 * was recorded on its own reading, `criteria-field-all` (#2224, 34 of 34),
 * after review refused a draft that reused B4's; E5 on SC-2623's tests (#2231)
 * once the engine spec was bound to evidence and declared `serves: 7` (#2235).
 *
 * **F completed on 2026-11-17, and this is 8** — every stage. F2 was recorded
 * when `board-conformance` first exited 0 on main (#2314). F1, the convergence
 * family's own five readings, followed the first `specs-placed.yml` run on main
 * after #2322: that run placed the milestones, issues and labels itself, and
 * the five read 47 of 47, 55 of 55 and 38 of 38 (#2325).
 */
const COMPLETE_STAGES = 8;

/**
 * Every verify command in the plan file runs through here.
 *
 * **`bash -o pipefail`, not `sh -c`.** Stage C and Stage G both spell their
 * verify commands as `bun test <file> -t '<name>' | grep -qE '^ [1-9][0-9]* pass'`,
 * because a `-t` matching nothing reports zero failures and exits 0. Under a
 * plain pipeline the exit status is the GREP's, so a run that was half red —
 * `5 pass`, `1 fail`, bun exiting 1 — still matched `pass` and this harness
 * read exit 0. Measured 2026-11-06 against `board-ready-fanout`'s G1 block
 * with one mutation applied:
 *
 *   bun's own exit code                   1
 *   sh -c "... | grep -q '... pass'"      0   <- the item stays ticked
 *   bash -o pipefail -c "same string"     1
 *
 * So a ticked item could hold a live regression and this suite would agree
 * with it — the fail-open shape in `.claude/rules/checks-must-be-able-to-fail.md`,
 * sitting in the one test whose entire job is to refuse that. Fixed at the
 * single site rather than in five command strings, so no future item can
 * re-make it by spelling its own pipe.
 *
 * **`bash`, explicitly, not `sh`.** `sh` on ubuntu-latest is dash, which has
 * no `pipefail` at all; on macOS it is bash in POSIX mode, which does. The
 * same string would have been fail-closed here and fail-open in CI.
 */
const run = (cmd: string, timeoutMs?: number, boardDir: string = BOARD_KEPT_FOR_THIS_RUN, cwd: string = ROOT) =>
  spawnSync("bash", ["-o", "pipefail", "-c", withLoadTolerantTimeout(cmd)], {
    cwd,
    encoding: "utf-8",
    timeout: timeoutMs,
    env: { ...process.env, [BOARD_SNAPSHOT_DIR_ENV]: boardDir },
  });

/** What running a verify command gave back. */
type Exec = (cmd: string, timeoutMs?: number, boardDir?: string, cwd?: string) => Pick<ReturnType<typeof run>, "status" | "stdout" | "stderr">;

/** A DONE item's refusal, as the report shows it. */
const refusal = (item: { id: string; verify: string; what: string }, r: ReturnType<Exec>): string =>
  `${item.id} exited ${r.status}: ${item.verify}\n` +
  `     ${item.what}\n` +
  `     ${refusalExcerpt(r.stdout, r.stderr).split("\n").join("\n     ")}`;

interface LiveShort {
  id: string;
  verify: string;
  what: string;
  /** From the LAST take, so a first take that was an API blip does not stand in for the board's own reading. */
  report: string;
  /** The last take's whole stdout, normalized: what the merge base's take is compared with. */
  measured?: string;
  /** #4061: set when the LAST take was killed rather than read: the item is then UNMEASURED, never a red. */
  timedOut?: string;
  /** #4061: how old the last take's board snapshot was when it was read; null when that take wrote none. */
  ageMs?: number | null;
}

/** The newest mtime in a board snapshot directory, as an age (#4061). */
function snapshotAgeOf(dir: string): number | null {
  try {
    return snapshotAgeMs(readdirSync(dir).map((f) => statSync(join(dir, f)).mtimeMs), Date.now());
  } catch {
    return null;
  }
}

/**
 * #3246: re-take the live-board items that read short, each round on a board
 * produced afresh. The run's kept board (#2612) is the very reading that came
 * back short, so re-reading it would see the same lag forever. Returns the
 * items still short after {@link LIVE_BOARD_REREADS} rounds, each carrying the
 * last take's output.
 */
function retakeLiveItems(
  short: readonly LiveShort[],
  exec: Exec,
  wait: (round: number) => void,
  onUnmeasured: (i: LiveShort) => void = () => {},
): LiveShort[] {
  return rereadShort(
    short,
    (items) => {
      const fresh = mkdtempSync(join(tmpdir(), "rg-3246-reread-"));
      try {
        const still: LiveShort[] = [];
        for (const i of items) {
          const r = exec(i.verify, REREAD_COMMAND_BUDGET_MS, fresh);
          // A missing tool (127) never read the board: UNMEASURED, as on the
          // first take. A kill (null) is UNMEASURED too, but stays pending: a
          // slow read may finish on the next round, which is not a cleared lag
          // and not a red either (#4061).
          if (r.status === COMMAND_NOT_FOUND) onUnmeasured(i);
          else if (timedOutTake(r)) still.push({ ...i, report: "", measured: undefined, ageMs: null, timedOut: timeoutLine(i, REREAD_COMMAND_BUDGET_MS) });
          else if (r.status !== 0) {
            still.push({ ...i, report: refusal(i, r), measured: measuredOf(r.stdout), ageMs: snapshotAgeOf(fresh), timedOut: undefined });
          }
        }
        return still;
      } finally {
        rmSync(fresh, { recursive: true, force: true });
      }
    },
    wait,
    LIVE_BOARD_REREADS,
  );
}

/**
 * Run every DONE item's verify command and tally the outcomes. The whole of
 * what decides red or green for the live plan, taking `exec` and `wait` so a
 * planted board can drive it (#3246): a live-board item that reads short is
 * held back, re-read, and reported in `failed` only if it is still short, and not
 * even then when the merge base reads the same item short too (`inherited`, ADR-048).
 */
function verifyDoneItems(
  stageList: readonly Stage[],
  exec: Exec,
  wait: (ms: number) => void,
  // #3664: the default runs them, so a caller that does not decide
  // never skips. Only the live plan's case passes the diff's decision.
  liveBoard: LiveBoardDecision = { run: true, why: "live-board done items: RUN — no decision was passed" },
  // ADR-048, the merge-base reading: given on a pull request, an item still short after the re-reads is read
  // once more against the merge base's tree. Absent, a short item fails as it always did.
  mergeBase?: { base: string; read: (item: LiveShort) => MergeBaseReading },
) {
  const checked: string[] = [];
  const failed: string[] = [];
  const deferred: string[] = [];
  const credentialed: string[] = [];
  const unmeasured: string[] = [];
  // #4061: takes that were killed, counted apart from the reds in `failed`.
  const timedOut: string[] = [];
  // #4061: each first take's wall time, so a run says which cases are slow rather than only which were killed.
  const elapsed: { id: string; ms: number }[] = [];
  const skippedLive: string[] = [];
  const liveShort: LiveShort[] = [];
  const inherited: string[] = [];
  // #4159: a pass whose reading named a phase that only the merge will write (pending-placement).
  const pendingPlacement: string[] = [];

  for (const stage of stageList) {
    for (const item of stage.items) {
      if (!item.done) continue;
      if (item.scope === "machine") {
        deferred.push(item.id);
        continue;
      }
      // Not run, for the same reason `machine` is not: the runner cannot
      // reach the evidence. Counted on the DECLARATION rather than on a
      // failure, so this case reads identically on a laptop holding a
      // `read:project` PAT and on a CI runner holding none — a tally that
      // differs by environment measures the environment.
      if (item.scope === "credentialed") {
        credentialed.push(item.id);
        continue;
      }
      // Decided by the diff, inside this run (ADR-042 Decision 4). Counted
      // apart from `checked` and from `deferred`: it was not executed here, by
      // a reading the output names, not by the item's declaration.
      if (!liveBoard.run && isLiveBoardItem(item.id)) {
        skippedLive.push(item.id);
        continue;
      }
      checked.push(item.id);
      // A live-board read gets the same budget a re-read has, so a hung API
      // call is killed (null, short, re-read) rather than blocking the case.
      const live = isLiveBoardItem(item.id);
      const t0 = performance.now();
      const r = live ? exec(item.verify!, REREAD_COMMAND_BUDGET_MS) : exec(item.verify!);
      elapsed.push({ id: item.id, ms: Math.round(performance.now() - t0) });
      // 127 is "the tool is not here", which is not evidence the item
      // regressed. Counted apart so it can never read as a pass either.
      if (r.status === COMMAND_NOT_FOUND) {
        unmeasured.push(`${item.id}: ${item.verify}`);
      } else if (timedOutTake(r)) {
        // #4061: a killed take read nothing. A live-board item is re-read (a slow
        // read may finish); any other is UNMEASURED at once. Neither is a red.
        const line = timeoutLine({ id: item.id, verify: item.verify! }, live ? REREAD_COMMAND_BUDGET_MS : undefined);
        if (live) liveShort.push({ id: item.id, verify: item.verify!, what: item.what, report: "", ageMs: null, timedOut: line });
        else timedOut.push(line);
      } else if (r.status === 0) {
        for (const line of (r.stdout ?? "").split("\n")) {
          if (line.includes(PENDING_PLACEMENT_MARKER)) pendingPlacement.push(`${item.id}: ${line.trim()}`);
        }
      } else if (r.status !== 0) {
        const entry = { id: item.id, verify: item.verify!, what: item.what, report: "" };
        entry.report = refusal(entry, r);
        // #3246: a reading of the live board that is short may be the
        // tracker lagging its own automation. Held back and re-read below;
        // every other item's refusal is final on the first take.
        if (isLiveBoardItem(item.id)) liveShort.push(entry);
        else failed.push(entry.report);
      }
    }
  }

  // A board that stays short through every re-read is reported with the last
  // take's output, and how long it was given.
  const stillShort = retakeLiveItems(
    liveShort,
    exec,
    () => wait(LIVE_BOARD_REREAD_WAIT_MS),
    i => unmeasured.push(`${i.id}: ${i.verify} (could not run on a re-read)`),
  );
  // #4061: an item whose last take was killed read nothing: UNMEASURED with its name and limit,
  // counted apart from the reds, and never read at the merge base as if the head had measured it short.
  for (const i of stillShort) if (i.timedOut !== undefined) timedOut.push(`${i.timedOut} (still killed after ${LIVE_BOARD_REREADS} re-reads)`);
  const measuredShort = stillShort.filter((i) => i.timedOut === undefined);
  // ADR-048: only what is still short is read at the merge base, and only the merge base's
  // own `short` excuses it. Without a merge base to read, every item fails as before.
  const split = mergeBase
    ? splitInherited(measuredShort, mergeBase.read, mergeBase.base)
    : { own: measuredShort.map((item) => ({ item, note: "" })), inherited: [] };
  for (const { item: still, note } of split.own) {
    failed.push(
      `${still.report}\n     (still short after ${LIVE_BOARD_REREADS} re-reads, ${LIVE_BOARD_REREAD_WAIT_MS / 1000}s apart, ` +
        `each on a board produced afresh; the output above says whether the last take read a short board or was refused — #3246)\n` +
        `     ${shortReadDetail({ ageMs: still.ageMs, measured: still.measured, keptAgeMs: snapshotAgeOf(BOARD_KEPT_FOR_THIS_RUN) })}` +
        (note ? `\n     ${note}` : ""),
    );
  }
  for (const { line } of split.inherited) inherited.push(line);
  return { checked, failed, deferred, credentialed, unmeasured, timedOut, elapsed, skippedLive, inherited, pendingPlacement };
}

/** The pull request's diff, read the way ADR-042 Decision 4 names: `git diff --name-only origin/main...HEAD`. */
const gitInRoot: GitRun = (args) => {
  // Without the ambient GIT_* overrides a hook sets: the diff must be this tree's, not another repository's.
  const r = spawnSync("git", args, { cwd: ROOT, encoding: "utf-8", env: withoutAmbientGitOverrides(process.env) });
  return { status: r.status, stdout: r.stdout ?? "" };
};
/** #4497: an agent-test run (the marker, no CI event) reads the checkout, so an uncommitted change counts. */
const checkoutReader = (p: string): string | null => {
  try {
    return readFileSync(join(ROOT, p), "utf-8");
  } catch {
    return null;
  }
};
const diffReading = (): DiffReading =>
  readLiveBoardDiff(gitInRoot, undefined, process.env.GITHUB_EVENT_NAME, process.env[AGENT_TEST_RUN_ENV] === "1" ? checkoutReader : undefined);

/**
 * ADR-048: on a pull request, the reader of one live item against the merge base's
 * tree. The tree is checked out once, on the first item that needs it, in this same job; `cleanup`
 * removes it. `undefined` off a pull request, where there is no merge base to read.
 */
function mergeBaseReader(): { base: string; read: (item: LiveShort) => MergeBaseReading; cleanup: () => void } | undefined {
  if (!mergeBaseReadApplies(process.env)) return undefined;
  const reading = diffReading();
  if (!reading.read) {
    return { base: "", read: () => ({ read: "unread", why: `the diff was not read: ${reading.why}` }), cleanup: () => {} };
  }
  const parent = mkdtempSync(join(tmpdir(), "rg-2850-base-"));
  const reader = mergeBaseItemReader({
    git: gitInRoot,
    base: reading.base,
    dir: join(parent, "tree"),
    // A board of its own per take: the run's kept board is the head's reading.
    exec: (cmd, dir) => {
      const fresh = mkdtempSync(join(tmpdir(), "rg-2850-reread-"));
      try {
        return run(cmd, REREAD_COMMAND_BUDGET_MS, fresh, dir);
      } finally {
        rmSync(fresh, { recursive: true, force: true });
      }
    },
    describe: (item, r) => refusal({ what: "", ...item }, r as ReturnType<Exec>),
    // The merge base's tree has no installed packages of its own: its commands run on this one's.
    prepare: (dir) => {
      if (existsSync(join(ROOT, "node_modules"))) symlinkSync(join(ROOT, "node_modules"), join(dir, "node_modules"));
    },
  });
  return {
    base: reading.base,
    read: (item) => reader.read(item),
    cleanup: () => {
      reader.cleanup();
      rmSync(parent, { recursive: true, force: true });
    },
  };
}

/**
 * One re-read's command budget. A live read took about 5s in 2026-11 (see
 * LIVE_VERIFY_BUDGET_MS), so 60s bounds a HUNG command, not a normal one.
 */
const REREAD_COMMAND_BUDGET_MS = 60_000;
/** The merge base's readings (ADR-048): the checkout, then up to 11 items taken twice at about 5s each; 300s bounds that, not a hung command. */
const MERGE_BASE_READS_MS = 300_000;

/**
 * The live case's ceiling with every re-round spent on a board that stays
 * short: the first pass, then per round a wait and a re-read of the live
 * items (about eleven, at about 5s each when the API answers, so 120s a
 * round leaves room). A hung command is bounded one by one by
 * REREAD_COMMAND_BUDGET_MS, and this is a ceiling for the realistic case,
 * not a sum over that pathological one.
 */
const LIVE_PLAN_WORST_CASE_MS = LIVE_VERIFY_BUDGET_MS + LIVE_BOARD_REREADS * (LIVE_BOARD_REREAD_WAIT_MS + 120_000) + MERGE_BASE_READS_MS;

/**
 * #2612: one board per set of inputs for the whole run. Nine done items
 * verify with `board-conformance --produce` over the same spec and
 * repository, and each used to produce the board again — 96 of the suite's
 * 144 external calls a CI run, and nine readings taken at nine moments
 * inside one verdict. Named here, every `--produce` after the first for the
 * same inputs reads the board the first one kept. Made per run and removed
 * after it, so no board is carried into another run.
 */
const BOARD_KEPT_FOR_THIS_RUN = mkdtempSync(join(tmpdir(), "rg-2612-ladder-boards-"));
afterAll(() => rmSync(BOARD_KEPT_FOR_THIS_RUN, { recursive: true, force: true }));

/**
 * #1975: the overall goal's command makes live GitHub calls. It ran under
 * bun's default 5000 ms, and on PR #1974 it was killed at 5007.57 ms and
 * reported `Exit null` with the same sentence as a command that ran and said
 * nothing. A kill is not a verdict, and a reader had to go to the duration to
 * tell the two apart. The spawn and the UNMEASURED message both read this one
 * value, so they cannot disagree about what the budget was.
 */
const GOAL_VERDICT_BUDGET_MS = 30_000;

type GoalRun =
  | { kind: "MET" | "SHORT"; said: string }
  | { kind: "UNMEASURED"; why: string; said: string }
  | { kind: "NO_CREDENTIAL"; status: number | null; said: string }
  | { kind: "TRACKER_REFUSED"; line: string; said: string }
  | { kind: "NO_VERDICT"; why: string; said: string };

/**
 * #4520: the producer's own line for a tracker read GitHub or gh refused
 * (`board-snapshot: UNMEASURED — could not read <repo>'s milestones|issues:
 * <why>`), with the refusal's wording on it. The wording matched is GitHub's
 * and gh's only (a missing login, a spent limit, a 401, 403, 429 or 5xx, an
 * unreachable host), never rungate's own text, so a regression in the read's
 * own code (a GraphQL field error, `has not wired this reading`) cannot pass
 * as a refusal. One exception, #4592: `no HTTP response` is rungate's own text,
 * which `readFailure` in scripts/board-snapshot.ts writes only for an error
 * carrying a numeric status and no response (Octokit's shape for a request
 * nothing answered); a read's own fault carries no status and stays out. A
 * refusal is a reading not taken, as a missing credential is.
 */
const TRACKER_REFUSAL =
  /^board-snapshot: UNMEASURED — could not read \S+'s (?:milestones|issues): .*(?:gh auth login|API rate limit exceeded|secondary rate limit|Bad credentials|\(?HTTP (?:401|403|429|5\d\d)\b\)?|error connecting to api\.github\.com|no HTTP response)[^\n]*/m;

/** Run the goal's command within `budgetMs` and say which of six things came back. */
function runGoal(cmd: string, budgetMs: number = GOAL_VERDICT_BUDGET_MS): GoalRun {
  const started = performance.now();
  const r = run(cmd, budgetMs);
  const elapsed = Math.round(performance.now() - started);
  const said = `${r.stdout ?? ""}${r.stderr ?? ""}`;
  if (r.status === null && (r.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT") {
    return {
      kind: "UNMEASURED",
      why:
        `UNMEASURED: the goal's command did not finish within its ${budgetMs}ms budget and was killed ` +
        `(${r.signal ?? "no signal"}) after ${elapsed}ms. A slow call is not a verdict; nothing about the board was read.`,
      said,
    };
  }
  // A tree with no credential has not FAILED this goal — it has not
  // MEASURED it (`.claude/rules/config-access.md`).
  if (said.includes("GITHUB_TOKEN environment variable is not set")) return { kind: "NO_CREDENTIAL", status: r.status, said };
  // Exactly two outcomes count as a verdict, and the command spells both.
  if (r.status === 0 && said.includes("every reading is met")) return { kind: "MET", said };
  if (r.status !== 0 && /\d+ of \d+ reading\(s\) are not met/.test(said)) return { kind: "SHORT", said };
  // A non-zero exit whose could-not-read line carries GitHub's or gh's refusal.
  // On exit 0 it is no refusal: a command that exits 0 on a refused read is wrong.
  const refused = r.status !== 0 ? TRACKER_REFUSAL.exec(said) : null;
  if (refused) return { kind: "TRACKER_REFUSED", line: refused[0], said };
  return {
    kind: "NO_VERDICT",
    why:
      `the goal's command produced neither verdict. It must either exit 0 saying every reading is met, ` +
      `or exit non-zero naming how many are short. Exit ${r.status}:\n${said}`,
    said,
  };
}

// Each retro's improvement gets a command of its own (#2236): the ladder
// refuses two proofs sharing one command, so a fixture whose stages all
// carried `verify: "true"` would be refused for that before reaching the
// field a case means to break. Unique per call, and never A1's `"true"`.
let fixtureMechanism = 0;
const retro = (over: Partial<Retro> = {}): Retro => ({
  wentWell: ["a thing"],
  wentPoorly: ["another thing"],
  improvements: [
    { what: "do better", mechanism: "a test that refuses it", status: "in-place", verify: `test -n mechanism-${++fixtureMechanism}` },
  ],
  ...over,
});

/** A minimal valid stage, for the negative cases to break one field at a time. */
const ok = (over: Partial<Stage> = {}): Stage => ({
  id: "A",
  name: "Write it down",
  goal: "the documents exist and say what they must",
  serves: 1,
  agreed: "2026-10-30 Jason",
  items: [{ id: "A1", what: "a thing", done: true, verify: "true" }],
  retro: retro(),
  ...over,
});

describe("#2612: the verify commands share one board per run", () => {
  test("every verify command is handed this run's board directory, and it exists", () => {
    const r = run(`printf %s "$${BOARD_SNAPSHOT_DIR_ENV}"`);
    expect(r.stdout, "a verify command produced the board again instead of reading the run's").toBe(BOARD_KEPT_FOR_THIS_RUN);
    expect(BOARD_KEPT_FOR_THIS_RUN.startsWith(tmpdir()), "the boards must live in a scratch directory made for this run").toBe(true);
  });
});

describe("#3246: a board-automation lag is re-read before it is a verdict", () => {
  const F2 = "bun bin/rungate.ts board-conformance --repo hornjason/rungate";
  const B4 =
    "bun bin/rungate.ts board-conformance --produce --spec specs/SPEC-TO-BOARD-PIPELINE-SPEC.md --repo hornjason/rungate --reading criteria-field";

  test("readsLiveBoard names the commands that read the tracker, and only those", () => {
    expect(readsLiveBoard(F2)).toBe(true);
    expect(readsLiveBoard(B4)).toBe(true);
    // The anti-vacuity half: none of these opens a board connection.
    expect(readsLiveBoard("bun bin/rungate.ts board-conformance --list-readings")).toBe(false);
    expect(readsLiveBoard('bun test test/board-conformance.test.ts -t "x" 2>&1 | grep -q pass')).toBe(false);
    expect(readsLiveBoard("grep -q 'rungate board-conformance' SUCCESS.md")).toBe(false);
    expect(readsLiveBoard("true")).toBe(false);
  });

  test("every live-board DONE item in the plan is recognised, so none escapes the re-read", () => {
    const named = stages
      .flatMap(s => s.items)
      .filter(i => i.done && i.verify && /board-conformance/.test(i.verify) && /--produce/.test(i.verify));
    expect(named.length, "the plan names no live-board item, so this case witnessed nothing").toBeGreaterThan(0);
    for (const i of named) expect(readsLiveBoard(i.verify!), `${i.id} reads the board and is not re-read`).toBe(true);
  });

  test("a reading short on the first take and met on a later one is not reported", () => {
    const takes: string[][] = [];
    let waits = 0;
    const still = rereadShort(
      ["F2", "B4"],
      (items, round) => {
        takes.push([...items]);
        return round >= 2 ? [] : [...items];
      },
      () => void waits++,
      LIVE_BOARD_REREADS,
    );
    expect(still, "a lag that cleared by the second re-read was still reported red").toEqual([]);
    expect(takes.length, "the re-read did not stop once nothing was short").toBe(2);
    expect(waits, "each re-read waits first, so the automation has time to act").toBe(2);
  });

  test("a board that stays short is still reported, after every re-read", () => {
    let waits = 0;
    let takes = 0;
    const still = rereadShort(
      ["F2"],
      items => {
        takes++;
        return [...items];
      },
      () => void waits++,
      LIVE_BOARD_REREADS,
    );
    expect(still, "a genuinely short board passed because it was re-read").toEqual(["F2"]);
    expect(takes).toBe(LIVE_BOARD_REREADS);
    expect(waits).toBe(LIVE_BOARD_REREADS);
  });

  test("only the readings still short are re-read, and nothing short means no wait", () => {
    const seen: string[][] = [];
    const still = rereadShort(
      ["a", "b", "c"],
      items => {
        seen.push([...items]);
        return items.filter(i => i === "c");
      },
      () => {},
      3,
    );
    expect(still).toEqual(["c"]);
    expect(seen[0]).toEqual(["a", "b", "c"]);
    expect(seen[1]).toEqual(["c"]);
    let waited = false;
    expect(rereadShort([], () => [], () => void (waited = true), 3)).toEqual([]);
    expect(waited, "an empty set waited for nothing").toBe(false);
  });

  // The wiring the live case uses, end to end through the real runner: a
  // planted stage whose live-board verify is a script carrying an id the set
  // names (B1..B4): the id, not the command text, makes it a live-board item.
  // The `: bin/rungate.ts board-conformance` prefix is only a label.
  const planted = (id: string, body: string): Stage[] => [
    ok({ items: [{ id, what: "a planted live reading", done: true, verify: `: bin/rungate.ts board-conformance; ${body}` }] }),
  ];
  const noWait = () => {};
  const withScratch = (fn: (scratch: string) => void) => {
    const scratch = mkdtempSync(join(tmpdir(), "rg-3246-"));
    try {
      fn(scratch);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  };
  test("verifyDoneItems: short on the first take, met on the second, each take on a fresh board — not reported", () => {
    withScratch((scratch) => {
      const body = `echo "$${BOARD_SNAPSHOT_DIR_ENV}" >> ${scratch}/dirs; [ "$(wc -l < ${scratch}/dirs)" -ge 2 ]`;
      const r = verifyDoneItems(planted("B1", body), run, noWait);
      expect(r.failed, "a lag that cleared was reported red").toEqual([]);
      const dirs = readFileSync(join(scratch, "dirs"), "utf-8").trim().split("\n");
      expect(dirs.length, "the command should have been taken twice: once short, once met").toBe(2);
      expect(dirs[0], "the first take should have used the run's kept board").toBe(BOARD_KEPT_FOR_THIS_RUN);
      expect(dirs[1], "the re-read reused the kept board and could not see a change").not.toBe(BOARD_KEPT_FOR_THIS_RUN);
    });
  });

  test("verifyDoneItems: a board that stays short is reported red, with the last take's output", () => {
    withScratch((scratch) => {
      // Says which take it was, and never succeeds.
      const body = `echo take >> ${scratch}/n; echo "take $(wc -l < ${scratch}/n)"; exit 1`;
      const waits: number[] = [];
      const r = verifyDoneItems(planted("B2", body), run, (ms) => void waits.push(ms));
      expect(r.failed.length, "a genuinely short board passed because it was re-read").toBe(1);
      expect(r.failed[0]).toContain("B2 exited 1");
      expect(r.failed[0], "the report must carry the last re-read's output, not the first take's").toMatch(new RegExp(`take\\s+${1 + LIVE_BOARD_REREADS}\\b`));
      expect(r.failed[0]).toContain("still short");
      expect(waits.length, "every round waits first").toBe(LIVE_BOARD_REREADS);
      expect(waits.every((ms) => ms === LIVE_BOARD_REREAD_WAIT_MS)).toBe(true);
    });
  });

  test("verifyDoneItems: an item that does not read the board is refused on its first take, never re-read", () => {
    withScratch((scratch) => {
      const one: Stage[] = [ok({ items: [{ id: "X3", what: "not a board reading", done: true, verify: `echo take >> ${scratch}/n; exit 1` }] })];
      let waited = false;
      const r = verifyDoneItems(one, run, () => void (waited = true));
      expect(r.failed.length).toBe(1);
      expect(readFileSync(join(scratch, "n"), "utf-8").trim().split("\n").length, "a non-board refusal was re-read").toBe(1);
      expect(waited).toBe(false);
    });
  });

  // ADR-048, the merge-base reading: a planted merge base answers for each item, so each way it can
  // answer is observed. The head's item is short in every case (exit 1).
  const baseReads = (read: MergeBaseReading | ((i: LiveShort) => MergeBaseReading)) => {
    const asked: string[] = [];
    return { asked, mb: { base: "0123456789abcdef", read: (i: LiveShort) => (asked.push(i.id), typeof read === "function" ? read(i) : read) } };
  };
  test("merge base: an item short at the head and short at the merge base is inherited — named with both readings, not failed", () => {
    const { asked, mb } = baseReads((i) => ({ read: "short", report: i.report, measured: i.measured }));
    // #4339: the two takes are compared on a SHORT reading naming an issue, so the planted take prints one.
    const r = verifyDoneItems(planted("B1", "printf 'SHORT       criteria-field-all   1 of 2\\n             what  [B1]\\n               #7 head says short\\n'; exit 1"), run, noWait, undefined, mb);
    expect(r.failed, "main is short too and the pull request was failed for it").toEqual([]);
    expect(asked).toEqual(["B1"]);
    expect(r.inherited.length).toBe(1);
    expect(r.inherited[0]).toContain("INHERITED: short on main too");
    expect(r.inherited[0], "the head's reading is missing").toContain("head says short");
    expect(r.inherited[0], "the merge base's reading is missing").toContain("merge base reading:");
    expect(r.inherited[0], "the reading issue is not named").toContain("#3668");
  });

  test("pending-placement (#4159): a passing item whose reading names a pending phase is tallied apart from failed and inherited", () => {
    const r = verifyDoneItems(planted("F1", `echo "${PENDING_PLACEMENT_MARKER} phase 5: milestone description 16 to 18 criteria"; exit 0`), run, noWait);
    expect(r.failed).toEqual([]);
    expect(r.inherited).toEqual([]);
    expect(r.pendingPlacement).toEqual([expect.stringContaining("F1: PENDING-PLACEMENT phase 5: milestone description 16 to 18")]);
    expect(verifyDoneItems(planted("F1", "echo plain; exit 0"), run, noWait).pendingPlacement, "a plain pass was tallied").toEqual([]);
    expect(verifyDoneItems(planted("F1", `echo "${PENDING_PLACEMENT_MARKER} x"; exit 1`), run, noWait).pendingPlacement, "a refusal was tallied as pending").toEqual([]);
  });

  test("merge base: an item the merge base reads met is the pull request's own, and fails with that said", () => {
    const { mb } = baseReads({ read: "met", report: "" });
    const r = verifyDoneItems(planted("B2", "exit 1"), run, noWait, undefined, mb);
    expect(r.inherited).toEqual([]);
    expect(r.failed.length, "a short this diff caused was excused").toBe(1);
    expect(r.failed[0]).toContain("reads B2 met");
  });

  test("merge base: a merge base that cannot be read fails the item as before, and says why", () => {
    const { mb } = baseReads({ read: "unread", why: "worktree add exited 128" });
    const r = verifyDoneItems(planted("B3", "exit 1"), run, noWait, undefined, mb);
    expect(r.inherited).toEqual([]);
    expect(r.failed.length, "an unreadable merge base excused the item").toBe(1);
    expect(r.failed[0]).toContain("worktree add exited 128");
  });

  test("merge base: only an item still short after the re-reads is read there; no merge base leaves the failure as it was", () => {
    withScratch((scratch) => {
      const { asked, mb } = baseReads((i) => ({ read: "short", report: i.report, measured: i.measured }));
      // B1 clears on its second take; B2 is never short; B4 stays short.
      const stages: Stage[] = [
        ok({
          items: [
            { id: "B1", what: "lag that clears", done: true, verify: `echo x >> ${scratch}/n; [ "$(wc -l < ${scratch}/n)" -ge 2 ]` },
            { id: "B2", what: "met", done: true, verify: "true" },
            { id: "B4", what: "stays short", done: true, verify: "exit 1" },
          ],
        }),
      ];
      verifyDoneItems(stages, run, noWait, undefined, mb);
      expect(asked, "the merge base was read for an item that was not short").toEqual(["B4"]);
      expect(verifyDoneItems(planted("B4", "exit 1"), run, noWait).failed.length, "without a merge base the item must fail").toBe(1);
    });
  });

  test("merge base: mergeBaseReadingOf calls only a clean exit met, a refusal carrying the marker short, and a crash, a kill or a missing tool unread", () => {
    expect(mergeBaseReadingOf({ status: 0 }, COMMAND_NOT_FOUND, "r").read).toBe("met");
    expect(mergeBaseReadingOf({ status: 1, stderr: MEASURED_SHORT_MARKER }, COMMAND_NOT_FOUND, "r").read).toBe("short");
    expect(mergeBaseReadingOf({ status: 1, stderr: "GraphQL: API rate limit exceeded" }, COMMAND_NOT_FOUND, "r").read, "a crash read as short main").toBe("unread");
    expect(mergeBaseReadingOf({ status: 1, stdout: MEASURED_SHORT_MARKER }, COMMAND_NOT_FOUND, "r").read, "the marker on stdout is not the script's measured short").toBe("unread");
    expect(MEASURED_SHORT_MARKER, "the lib copy drifted from the script").toBe(SCRIPT_MARKER);
    expect(mergeBaseReadingOf({ status: null }, COMMAND_NOT_FOUND, "r").read, "a kill read as short main").toBe("unread");
    expect(mergeBaseReadingOf({ status: COMMAND_NOT_FOUND }, COMMAND_NOT_FOUND, "r").read).toBe("unread");
  });

  // ADR-042 Decision 1: each side of the split can fail. A planted plan holds one item the
  // set names (B1, a script that leaves a marker) and one it does not (A9).
  test("split: with the skip on, the named live item is not executed and every other done item still is; with it off, both run", () => {
    withScratch((scratch) => {
      const stagesFor = (): Stage[] => [
        ok({
          items: [
            { id: "B1", what: "a planted live reading", done: true, verify: `: bin/rungate.ts board-conformance; echo x >> ${scratch}/live` },
            { id: "A9", what: "a tree-only item", done: true, verify: `echo x >> ${scratch}/tree` },
          ],
        }),
      ];
      const lines = (f: string) => (existsSync(join(scratch, f)) ? readFileSync(join(scratch, f), "utf-8").trim().split("\n").length : 0);

      const skipped = verifyDoneItems(stagesFor(), run, noWait, { run: false, why: "planted skip" });
      expect(skipped.skippedLive, "the skip must name what it did not run").toEqual(["B1"]);
      expect(lines("live"), "a live-board item executed under the skip").toBe(0);
      expect(lines("tree"), "the skip also stopped a tree-only item").toBe(1);
      expect(skipped.checked, "a skipped item is not counted as checked").toEqual(["A9"]);

      const ran = verifyDoneItems(stagesFor(), run, noWait, { run: true, why: "planted run" });
      expect(ran.skippedLive).toEqual([]);
      expect(lines("live"), "without the skip the live item must execute").toBe(1);
      expect(lines("tree")).toBe(2);
      expect(ran.checked).toEqual(["B1", "A9"]);
    });
  });

  test("split: a failing tree-only item is still refused under the skip — the skip hides no other refusal", () => {
    const stagesFor = (): Stage[] => [
      ok({ items: [{ id: "A9", what: "a tree-only item", done: true, verify: "exit 1" }] }),
    ];
    expect(verifyDoneItems(stagesFor(), run, noWait, { run: false, why: "planted skip" }).failed.length).toBe(1);
  });

  test("verifyDoneItems: a missing tool on the first take is UNMEASURED, and a re-read that cannot run is UNMEASURED, not red", () => {
    expect(verifyDoneItems(planted("B3", "exit 127"), run, noWait).unmeasured.length).toBe(1);
    // First take exits 1 (short); every re-read finds no tool (127).
    let takes = 0;
    const noTool: Exec = (cmd, t, d) => (takes++ === 0 ? run(cmd, t, d) : run("exit 127", t, d));
    const r5 = verifyDoneItems(planted("B4", "exit 1"), noTool, noWait);
    expect(r5.failed, "a re-read that never read the board was reported as the board being short").toEqual([]);
    expect(r5.unmeasured.length, "a re-read that could not run vanished instead of reading UNMEASURED").toBe(1);
  });

  // #4061: a killed take is a timeout, never a board red. `hang` is what spawnSync hands back
  // when its budget runs out: status null, nothing printed.
  const hang: Exec = () => ({ status: null, stdout: "", stderr: "" });

  test("#4061: a live-board take that times out reads UNMEASURED with its name and limit, apart from the reds", () => {
    let limit: number | undefined;
    const seen: Exec = (...a) => ((limit = a[1]), hang(...a));
    const r = verifyDoneItems(planted("B1", "exit 1"), seen, noWait);
    expect(r.failed, "a kill read as a board red").toEqual([]);
    expect(r.timedOut.length, "the timeout was not counted").toBe(1);
    expect(r.timedOut[0]).toContain("B1");
    expect(r.timedOut[0]).toContain("UNMEASURED");
    expect(r.timedOut[0], "the limit it ran under is not named").toContain(`${limit}ms limit`);
    expect(limit, "a live-board take must run under a budget, or there is nothing to name").toBeGreaterThan(0);
    // The anti-vacuity half: a real refusal of the same item is still a red, and no timeout.
    const red = verifyDoneItems(planted("B1", "exit 1"), run, noWait);
    expect(red.failed.length).toBe(1);
    expect(red.timedOut).toEqual([]);
  });

  test("#4061: a timeout that clears on a re-read is not reported; one that never clears is, after every re-read", () => {
    let takes = 0;
    const slowOnce: Exec = (cmd, t, d) => (takes++ === 0 ? hang(cmd, t, d) : run("true", t, d));
    const cleared = verifyDoneItems(planted("B2", "exit 1"), slowOnce, noWait);
    expect(cleared.timedOut, "a slow first take that the re-read measured was still reported").toEqual([]);
    expect(cleared.failed).toEqual([]);
    takes = 0;
    const counting: Exec = (...a) => (takes++, hang(...a));
    const stuck = verifyDoneItems(planted("B3", "exit 1"), counting, noWait);
    expect(takes, "a timeout was not re-read").toBe(1 + LIVE_BOARD_REREADS);
    expect(stuck.timedOut.length).toBe(1);
    expect(stuck.failed).toEqual([]);
  });

  test("#4061: a take killed after short reads is not the last short read's red", () => {
    let takes = 0;
    const shortThenHang: Exec = (cmd, t, d) => (takes++ === 0 ? run("exit 1", t, d) : hang(cmd, t, d));
    const r = verifyDoneItems(planted("B4", "exit 1"), shortThenHang, noWait);
    expect(r.failed, "a re-read that was killed was reported as the board being short").toEqual([]);
    expect(r.timedOut.length).toBe(1);
  });

  test("#4061: a killed tree-only item is a timeout too, and names that it had no budget of its own", () => {
    const tree: Stage[] = [ok({ items: [{ id: "A9", what: "tree only", done: true, verify: "true" }] })];
    const r = verifyDoneItems(tree, hang, noWait);
    expect(r.failed).toEqual([]);
    expect(r.timedOut[0]).toContain("A9");
    expect(r.timedOut[0]).toContain("no budget of its own");
  });

  test("#4061: a live-board item still short prints its snapshot's age and its measured line", () => {
    // Plants a board file in the directory each take is handed, ten minutes old, then reads short.
    const old = new Date(Date.now() - 600_000);
    const withBoard: Exec = (cmd, t, d) => {
      // Never into the run's own kept board: the live plan in this process reads it, and an
      // empty board there reads every live item as "0 of 0" (the first take is handed that dir).
      if (d !== undefined && d !== BOARD_KEPT_FOR_THIS_RUN) {
        const f = join(d, "board.json");
        writeFileSync(f, "{}");
        utimesSync(f, old, old);
      }
      return run(`echo "SHORT        criteria-field       3 of 5 — 2 short"; exit 1`, t, d);
    };
    const r = verifyDoneItems(planted("B4", "exit 1"), withBoard, noWait);
    expect(r.failed.length).toBe(1);
    expect(r.failed[0], "the snapshot's age is missing").toMatch(/board snapshot: 6\d\ds old when the last take read it/);
    expect(r.failed[0], "the measured line is missing").toContain("measured: SHORT");
    expect(r.failed[0]).toContain("criteria-field");
    // No board written: says so, rather than printing an age of zero.
    const none = verifyDoneItems(planted("B6", `echo "UNMEASURED  queue-label  the board carries nothing"; exit 1`), run, noWait);
    expect(none.failed[0]).toContain("board snapshot: none written");
    expect(none.failed[0]).toContain("measured: UNMEASURED");
  });

  test("#4061: a verify command's nested `bun test` gets a load-tolerant --timeout, once, and only where it is a command", () => {
    const T = `--timeout ${NESTED_TEST_TIMEOUT_MS}`;
    expect(withLoadTolerantTimeout("bun test test/x.test.ts -t 'a' 2>&1 | grep -q pass")).toBe(`bun test ${T} test/x.test.ts -t 'a' 2>&1 | grep -q pass`);
    expect(withLoadTolerantTimeout(`out=$(bun test test/x.test.ts 2>&1) && echo "$out"`)).toBe(`out=$(bun test ${T} test/x.test.ts 2>&1) && echo "$out"`);
    expect(withLoadTolerantTimeout("bun test --timeout 90000 test/x.test.ts"), "a command that names its own budget was overridden").toBe("bun test --timeout 90000 test/x.test.ts");
    expect(withLoadTolerantTimeout("grep -q 'bun test ' SUCCESS.md"), "a quoted bun test is not a command").toBe("grep -q 'bun test ' SUCCESS.md");
    expect(withLoadTolerantTimeout("true")).toBe("true");
    expect(withLoadTolerantTimeout(withLoadTolerantTimeout("bun test a"))).toBe(withLoadTolerantTimeout("bun test a"));
    // Every `bun test` item the plan carries is rewritten, so none keeps bun's 5s default under load.
    // Selected by the plain words, not by the rewriter's own pattern, so a shape it misses is caught here.
    expect(withLoadTolerantTimeout("cd x && bun test a"), "&& shape").toBe(`cd x && bun test ${T} a`);
    expect(withLoadTolerantTimeout("false || bun test a; bun test b"), "|| and ; shapes").toBe(`false || bun test ${T} a; bun test ${T} b`);
    expect(withLoadTolerantTimeout("echo hi\nbun test a"), "a later line").toBe(`echo hi\nbun test ${T} a`);
    const bunItems = stages.flatMap((s) => s.items).filter((i) => i.done && i.verify && i.verify.includes("bun test "));
    expect(bunItems.length, "the plan has no bun test item, so this witnessed nothing").toBeGreaterThan(0);
    for (const i of bunItems) expect(withLoadTolerantTimeout(i.verify!), `${i.id} keeps bun's default timeout`).toContain(T);
  });

  test(
    "#4061: a nested test slower than bun's 5s default passes through run(); the same command unwrapped is killed at 5s",
    () => {
      withScratch((scratch) => {
        const file = join(scratch, "slow.test.ts");
        writeFileSync(file, `import { test } from "bun:test";\ntest("slow under load", async () => { await Bun.sleep(6000); });\n`);
        const cmd = `bun test ${file} 2>&1 | /usr/bin/grep -qE '^ 1 pass'`;
        expect(run(cmd).status, "a test only slow under load read as a red").toBe(0);
        const raw = spawnSync("bash", ["-o", "pipefail", "-c", cmd], { cwd: ROOT, encoding: "utf-8" });
        expect(raw.status, "the control passed too, so the 6s test proves nothing about the timeout").not.toBe(0);
      });
    },
    60_000,
  );

  test("#4061: the age and the measured-line helpers, on their own", () => {
    expect(snapshotAgeMs([], 1000), "no file has no age").toBeNull();
    expect(snapshotAgeMs([100, 400], 1000), "the NEWEST file is the snapshot's age").toBe(600);
    expect(snapshotAgeMs([2000], 1000), "a clock skew must not print a negative age").toBe(0);
    expect(shortReadDetail({ ageMs: 90_000, measured: "x\nSHORT a 1 of 2\ny" })).toBe("board snapshot: 90s old when the last take read it; measured: SHORT a 1 of 2");
    expect(shortReadDetail({ ageMs: null })).toContain("(the last take printed no reading line)");
    expect(timedOutTake({ status: null })).toBe(true);
    expect(timedOutTake({ status: 1 }), "a refusal is not a timeout").toBe(false);
    expect(timedOutTake({ status: 0 })).toBe(false);
  });
});

describe("the live plan", () => {
  test("is internally consistent — goal, goals and stages together", () => {
    expect(ladderViolations(doc), "project-state.json's plan is malformed").toEqual([]);
  });

  /**
   * THE RUNNER ITSELF, before anything it runs.
   *
   * Found by security review of #1847, and the finding was right: the verify
   * commands Stage C and Stage G use are pipelines, and a pipeline's exit
   * status is its LAST command's. `bun test` exiting 1 on a real failure was
   * invisible to this suite the moment a `| grep` was added — a half-red run
   * printed `5 pass` AND `1 fail`, the grep matched `pass`, and the item
   * stayed ticked.
   *
   * This is the shape `run()` exists to catch, in `run()`. Asserted here
   * rather than described in its docblock, because a comment saying a
   * property holds is the reason nobody checks it (#1322).
   */
  test("a verify command's failure survives a pipe — the runner is fail-closed", () => {
    // Left side fails, right side succeeds, exactly like a half-red `bun test`
    // whose summary still contains the word the grep is looking for.
    const piped = run("{ echo ' 5 pass'; exit 1; } | /usr/bin/grep -qE '^ [1-9][0-9]* pass'");
    expect(
      piped.status,
      "a verify command whose TEST RUNNER failed still exited 0, because the " +
        "pipeline reported the grep's status. Every piped `-t` command in the " +
        "plan would stay ticked through a live regression. Run commands with " +
        "`bash -o pipefail -c`, not `sh -c`.",
    ).not.toBe(0);
    // ANTI-VACUITY, both directions. Without these the row above passes for a
    // runner that refuses everything, or one that cannot find `bash`.
    expect(run("{ echo ' 5 pass'; exit 0; } | /usr/bin/grep -qE '^ [1-9][0-9]* pass'").status).toBe(0);
    expect(run("true").status, "the runner cannot execute a trivial command").toBe(0);
    // And the zero-match case the grep is there for in the first place: a
    // `-t` matching nothing prints ` 0 pass`, which must not satisfy it.
    expect(run("echo ' 0 pass' | /usr/bin/grep -qE '^ [1-9][0-9]* pass'").status).not.toBe(0);
  });

  // #2457: the report of a refusing item names what refused. The shape seen
  // twice on 2026-11-19: `board-conformance` writes a long preamble to stderr
  // and its verdict to stdout, and the first 300 characters of stderr cut off
  // mid-line before any reading.
  test("#2457: a refusing item's report carries the verdict, not the stderr preamble", () => {
    const stderr =
      "rungate-version: 0.8.35 (resolved at runtime, not the pin)\n" +
      `board-snapshot: resolved from the repository, not the command line — spec=specs/X.md (board.engineSpec), prefix=Engine (board.milestonePrefix)\n` +
      `board-snapshot: spec read from origin/main at 8bfb0e1e (${"specs/SPEC-TO-BOARD-PIPELINE-SPEC.md ".repeat(6)})\n`;
    const stdout =
      "MET         criteria-named       52 of 52\n" +
      "SHORT       declared-work        44 of 46 — 2 short\n" +
      "               SC-9787 (specs/X.md) names no open issue\n" +
      "board-conformance: 1 of 11 reading(s) are not met — declared-work (short).\n";
    const excerpt = refusalExcerpt(stdout, stderr);
    expect(excerpt).toContain("board-conformance: 1 of 11 reading(s) are not met — declared-work (short).");
    expect(excerpt).toContain("SC-9787 (specs/X.md) names no open issue");
    // The old spelling, as the control: it shows only the preamble.
    expect((stderr || stdout).trim().slice(0, 300)).not.toContain("declared-work");
    // Bounded: a flood keeps its last lines only, and nothing is "(no output)"
    // unless both streams were empty.
    const flood = Array.from({ length: 500 }, (_, i) => `line ${i}`).join("\n");
    expect(refusalExcerpt(flood, "").split("\n").filter(l => l.startsWith("line ")).length).toBe(REFUSAL_EXCERPT_LINES);
    expect(refusalExcerpt(flood, "")).toContain("line 499");
    expect(refusalExcerpt("", "")).toBe("(no output)");
    // Review of #2458: the character bound, exercised. Last lines far over
    // REFUSAL_EXCERPT_CHARS, with the verdict at the very end: the excerpt
    // keeps the END (a start-anchored cut would drop the verdict) and stays
    // bounded (no cut at all would carry every character).
    const longLines = Array.from({ length: 9 }, (_, i) => `noise ${i} ${"x".repeat(400)}`).join("\n") + "\nVERDICT: refused";
    const capped = refusalExcerpt(longLines, "");
    expect(capped).toContain("VERDICT: refused");
    expect(capped).toContain("…");
    expect(capped.length).toBeLessThanOrEqual("stdout, last lines:\n".length + 1 + REFUSAL_EXCERPT_CHARS);
    expect(refusalExcerpt(null, "only stderr")).toContain("only stderr");
  });

  test("every DONE item's verify command exits 0 — this is what 'done' means", () => {
    // Timeout is EXPLICIT below, and it has to be. Items here read the live
    // GitHub API and run in sequence, and Bun's 5s default killed this the
    // moment B4 was ticked and added one more: `spawnSync` was cut mid-call
    // and the item was reported as `exited null`, which reads exactly like
    // the work regressing. A ladder item that is slow is not a ladder item
    // that failed, so the budget is stated rather than inherited — see
    // LIVE_VERIFY_BUDGET_MS for which items it covers and the measurement.
    // ADR-042 Decision 1 and Decision 4 (#3666, #3664): a push, a merge_group
    // run and the release rehearsal skip the live-board items by event; a
    // pull_request run is decided by the diff it carries. Either way the
    // output says which, and why.
    const liveBoard = decideLiveBoard(process.env, () => liveBoardDecision(diffReading()));
    console.log(liveBoard.why);
    const mergeBase = mergeBaseReader();
    let verdict: ReturnType<typeof verifyDoneItems>;
    try {
      verdict = verifyDoneItems(stages, run, ms => Bun.sleepSync(ms), liveBoard, mergeBase);
    } finally {
      mergeBase?.cleanup();
    }
    const { checked, failed, deferred, credentialed, unmeasured, timedOut, elapsed, skippedLive, inherited, pendingPlacement } = verdict;
    for (const line of inherited) console.log(line);
    for (const line of pendingPlacement) console.log(`PENDING-PLACEMENT (passes; the merge writes the board): ${line}`);
    console.log(
      `live plan, slowest first takes: ${[...elapsed].sort((a, b) => b.ms - a.ms).slice(0, 6).map((e) => `${e.id} ${e.ms}ms`).join(", ")}`,
    );
    // #4061: the summary counts what was killed apart from what was refused.
    console.log(`live plan: ${checked.length} item(s) run — ${failed.length} red, ${timedOut.length} timed out (UNMEASURED), ${unmeasured.length} tool missing`);
    expect(skippedLive.length > 0, "the output said the live-board items ran, and some did not").toBe(!liveBoard.run);

    // A run that checked nothing is not a run that passed.
    expect(checked.length, "no repo-scoped done items were executed, so this case witnessed nothing").toBeGreaterThan(0);

    expect(
      unmeasured,
      `a verify command's program does not exist on this machine (exit ${COMMAND_NOT_FOUND}). That is not a ` +
        `regression and it is not a pass — the item is UNMEASURED. Install the tool or write the check with ` +
        `something the runner has.`,
    ).toEqual([]);

    expect(
      timedOut,
      `a verify command was KILLED before it answered (the limit is in each line). That is a slow read, not a ` +
        `board red and not a pass: the item is UNMEASURED. Re-run when the machine is quieter; raise ` +
        `REREAD_COMMAND_BUDGET_MS only if it is slow quiet too.`,
    ).toEqual([]);

    expect(
      deferred.length,
      `${deferred.length} done item(s) have evidence outside this repository (${deferred.join(", ") || "none"}) ` +
        `and were NOT executed. The allowance is ${MACHINE_SCOPED_ALLOWED}. A new one means a stage item CI can ` +
        `never check — decide that deliberately and raise this constant with a reason, or move the evidence in.`,
    ).toBe(MACHINE_SCOPED_ALLOWED);

    expect(
      credentialed.length,
      `${credentialed.length} done item(s) need a credential CI does not hold ` +
        `(${credentialed.join(", ") || "none"}) and were NOT executed. The allowance is ` +
        `${CREDENTIALED_ALLOWED}. If this ROSE, a stage item just became unverifiable in CI — decide that ` +
        `deliberately and raise the constant with a reason. If it FELL because CI gained a read:project ` +
        `token, drop the item's scope back to the default and lower the constant in the same commit; that ` +
        `is the direction this debt is meant to move.`,
    ).toBe(CREDENTIALED_ALLOWED);

    expect(
      failed,
      `a stage item is marked done and its own verify command refuses. Either the work regressed or the item ` +
        `was ticked without the command being run. Do not weaken the command to make this pass. A killed ` +
        `command is no red: it is listed apart as UNMEASURED (#4061). Each live-board refusal prints its ` +
        `board snapshot's age and measured line, so a stale or empty read can be told from a real red.`,
    ).toEqual([]);
  }, LIVE_PLAN_WORST_CASE_MS);

  test("the overall goal's command produces a VERDICT about the board, whichever verdict that is", () => {
    // **THIS CASE ASSERTED THE BOARD WAS CONFORMANT FOR ABOUT AN HOUR, AND
    // THAT WAS WRONG.** The history is worth keeping because the mistake
    // is the one the whole stage exists to stop.
    //
    // It originally asserted the goal was NOT met, so that the day it
    // started passing was a day somebody noticed. #1718 made the command
    // work, so it was flipped to `toBe(0)` — and merging #1718 CLOSED
    // #1718, which was the only open issue naming SC-2618, SC-2619 and
    // SC-2620, so `criterion-coverage` went 26 of 26 → 23 of 26 and this
    // case reddened `main` for a correct merge, within minutes.
    //
    // `SC-2613`'s own `proved-by` in SPEC-TO-BOARD-PIPELINE-SPEC.md
    // records the identical sequence against #1873 and merge `849ad16c`.
    // Twice now: a merge closes the last issue for a criterion and the
    // board is legitimately short for the gap between the merge and the
    // tick.
    //
    // **So a unit suite must not gate on live board state.** Board
    // conformance is a property of the TRACKER, which a merge moves and
    // this file cannot; it belongs to the job SC-2620 asks for, where a
    // short board is a report rather than a red `main`. What this case
    // owns is the CODE: that the command can still take a reading at all.
    // That is the regression #1718 fixed and the one worth guarding here.
    expect(doc.goal.verify.length, "the overall goal has no verify command").toBeGreaterThan(0);
    const g = runGoal(doc.goal.verify);

    // #1975: killed at the budget is a reading not taken, said with the
    // duration, and never the "produced neither verdict" failure below.
    if (g.kind === "UNMEASURED") {
      console.warn(g.why);
      return;
    }

    // The command names the missing credential, so this branch asserts the
    // refusal is the credential one and not a crash wearing the same exit code.
    if (g.kind === "NO_CREDENTIAL") {
      expect(g.status, "no credential, and the command still exited 0 — unmeasured read as a pass").not.toBe(0);
      expect(g.said, "it reported a reading SHORT in a tree it could not reach the API from").not.toContain(
        "reading(s) are not met",
      );
      return;
    }

    // #4520: the tracker refused the read (no stored login, a spent limit, a
    // 401/403/429/5xx). Nothing about the board was measured, which is not a
    // board that fails the goal. Said, and the output must still name no short
    // reading.
    if (g.kind === "TRACKER_REFUSED") {
      console.warn(`UNMEASURED: the tracker refused the goal's read, so nothing about the board was measured: ${g.line}`);
      expect(g.said, "it reported a reading SHORT from a read the tracker refused").not.toContain("reading(s) are not met");
      return;
    }

    // Anything else — a crash, an unresolvable spec, a producer that could
    // not be started, the `UNMEASURED` the five readings used to print —
    // means it did not measure the board, which is the failure this owns.
    expect(g.kind === "MET" || g.kind === "SHORT", g.kind === "NO_VERDICT" ? g.why : g.kind).toBe(true);
    expect(g.said, "it took no reading at all — this is the state #1718 removed").not.toContain(
      "has not wired this reading",
    );
  }, GOAL_VERDICT_BUDGET_MS + 10_000);

  // #1975: the fixtures the goal case cannot supply on demand.
  describe("#1975: a goal command killed at its budget is UNMEASURED; one that ran and said nothing still fails", () => {
    test("a command that sleeps past the budget is UNMEASURED naming the budget and the elapsed time", () => {
      const g = runGoal("sleep 5", 300);
      expect(g.kind, "a kill was read as something other than a reading not taken").toBe("UNMEASURED");
      const why = g.kind === "UNMEASURED" ? g.why : "";
      expect(why).toContain("within its 300ms budget");
      expect(why).toMatch(/after \d{3,}ms/);
      expect(why).not.toContain("produced neither verdict");
    });

    test("a command that exits 0 printing nothing is still the no-verdict failure, with its message", () => {
      const g = runGoal("true", 5_000);
      expect(g.kind).toBe("NO_VERDICT");
      expect(g.kind === "NO_VERDICT" ? g.why : "").toStartWith("the goal's command produced neither verdict.");
    });

    test("both verdicts are still read as verdicts", () => {
      expect(runGoal("echo 'every reading is met'", 5_000).kind).toBe("MET");
      expect(runGoal("echo '2 of 5 reading(s) are not met'; exit 1", 5_000).kind).toBe("SHORT");
      expect(runGoal("echo 'every reading is met'; exit 1", 5_000).kind, "met words on a non-zero exit").toBe("NO_VERDICT");
    });

    test("#4520: a tracker refusal on the producer's could-not-read line is TRACKER_REFUSED; a broken read is still NO_VERDICT", () => {
      const prefix = "board-snapshot: UNMEASURED — could not read hornjason/rungate's";
      const refused = (said: string) => runGoal(`echo "${said}" >&2; exit 1`, 5_000);
      // The producer's real ending (scripts/board-snapshot.ts), so "names its line" catches a cut-off line.
      const four03 = `${prefix} issues: gh: API rate limit exceeded for 192.0.2.1. (HTTP 403). That is not a repository with no engine issues.`;
      const g = refused(four03);
      expect(g.kind, "the four worker runs' 403 read as a missing verdict").toBe("TRACKER_REFUSED");
      expect(g.kind === "TRACKER_REFUSED" ? g.line : "", "the refusal names its line").toBe(four03);
      for (const said of [
        `${prefix} issues: To get started with GitHub CLI, please run:  gh auth login`,
        `${prefix} milestones: gh: API rate limit exceeded for user ID 7. (HTTP 403)`,
        `${prefix} issues: gh: Bad gateway (HTTP 502)`,
        `${prefix} issues: gh: HTTP 502`,
        `${prefix} milestones: Bad credentials - https://docs.github.com/rest`,
      ]) {
        expect(refused(said).kind, said).toBe("TRACKER_REFUSED");
      }
      // The pattern's `m` flag: the producer's line need not be the first line of output.
      expect(runGoal(`echo "a stdout line first"; echo "${four03}" >&2; exit 1`, 5_000).kind, "not the first line").toBe("TRACKER_REFUSED");
      // rungate's own no-credential text also names `gh auth login`; it is NO_CREDENTIAL, which is read first.
      expect(
        refused(`${prefix} milestones: GITHUB_TOKEN environment variable is not set, or run gh auth login`).kind,
        "the missing-credential message stays NO_CREDENTIAL",
      ).toBe("NO_CREDENTIAL");
      // A reading the code could not take is not a refusal.
      expect(refused(`${prefix} issues: GraphQL: Field 'nope' doesn't exist on type 'Issue'`).kind, "a query the code broke").toBe("NO_VERDICT");
      expect(refused("gh: API rate limit exceeded for 192.0.2.1. (HTTP 403)").kind, "a 403 outside the producer's line").toBe("NO_VERDICT");
      expect(refused(`${prefix} issues: rungate has not wired this reading`).kind, "rungate's own text").toBe("NO_VERDICT");
      expect(runGoal(`echo "${four03}" >&2`, 5_000).kind, "a refusal on exit 0").toBe("NO_VERDICT");
    });

    test("#4592: the producer's status-led endings are TRACKER_REFUSED; Octokit's bare words and a line with no status are not", () => {
      const prefix = "board-snapshot: UNMEASURED — could not read hornjason/rungate's";
      const refused = (said: string) => runGoal(`echo "${said}" >&2; exit 1`, 5_000);
      // The endings `readFailure` writes (scripts/board-snapshot.ts), with the producer's own tail.
      const tail = ". That is not a repository with no milestones.";
      for (const said of [
        `${prefix} milestones: HTTP 502: <html> <body>Bad Gateway</body> </html>${tail}`,
        `${prefix} milestones: HTTP 500: Server Error${tail}`,
        `${prefix} milestones: HTTP 503${tail}`,
        `${prefix} milestones: no HTTP response: Unable to connect. Is the computer able to access the url?${tail}`,
        `${prefix} issues: no HTTP response: ${tail}`,
      ]) {
        expect(refused(said).kind, said).toBe("TRACKER_REFUSED");
      }
      // Without the producer's status the same errors say nothing a classifier can read.
      expect(refused(`${prefix} milestones: Server Error${tail}`).kind, "Octokit's bare 500 text").toBe("NO_VERDICT");
      expect(refused(`${prefix} milestones: Unable to connect. Is the computer able to access the url?${tail}`).kind, "no status written").toBe("NO_VERDICT");
      expect(refused(`${prefix} milestones: GraphQL: Field 'nope' doesn't exist${tail}`).kind, "a read's own fault").toBe("NO_VERDICT");
    });

    test("the budget is one constant, and the goal case's own timeout leaves room for it", () => {
      const src = readFileSync(join(ROOT, "test", "stage-ladder.test.ts"), "utf-8");
      expect(src.match(/GOAL_VERDICT_BUDGET_MS\s*=/g)?.length, "assigned once").toBe(1);
      expect(src, "the goal case runs under a timeout above the spawn's budget").toContain("}, GOAL_VERDICT_BUDGET_MS + 10_000);");
    });
  });

  test("every complete stage carries a retro, and the next one is agreed and unblocked", () => {
    // This case used to name Stage A and Stage B as literals, and it went
    // red the moment Stage B completed — correct work, red suite, in a file
    // the work never opened. That is the stale-copy class Stage B's own
    // retro names twice, reproduced inside the ladder that records it. So
    // the letters are derived now and only the COUNT is written down.
    const complete = stages.filter(stageIsComplete);
    expect(
      complete.length,
      `COMPLETE_STAGES says ${COMPLETE_STAGES} stage(s) are finished and ${complete.length} are. ` +
        "This is an EQUALITY: a stage completing is a deliberate edit here, and a stage going " +
        "backwards is a regression, not a number to lower quietly.",
    ).toBe(COMPLETE_STAGES);

    for (const s of complete) {
      expect(s.retro, `Stage ${s.id} is complete and has no retro — it would teach nothing`).not.toBeNull();
      expect(s.retro!.improvements.length, `Stage ${s.id}'s retro lists no improvements`).toBeGreaterThan(0);
    }

    const next = nextStage(stages);
    // Every stage complete is a reading of its own, said here rather than
    // reached by deleting the assertion below (#2325, stage F, 2026-11-17).
    // `nextStage`'s bare null IS that reading, so it is asserted; a null while
    // any stage is still open falls to the branch below and fails there.
    if (complete.length === stages.length) {
      expect(stages.length, "no stages at all would read as every stage complete").toBeGreaterThan(0);
      expect(next, "every stage is complete, so nextStage must say so with a bare null").toBeNull();
      return;
    }
    // Assert on `next`, NOT on `next?.stage`. `nextStage` returns a BARE
    // `null` once every stage is done and no retro is owed — not
    // `{stage: null}` — so `next?.stage` is `undefined` there, and
    // `expect(undefined).not.toBeNull()` passes. That spelling shipped for
    // one round and the review caught it: the row meant to announce "every
    // stage is complete" was vacuous in exactly that case, and the test
    // only failed two lines later with `Stage undefined has no agreed`.
    // The second line is not redundant — a reading WITH a null stage is a
    // different fact from no reading at all, and only this spelling can
    // tell them apart.
    expect(next, "every stage is complete — say so rather than deleting this assertion").not.toBeNull();
    expect(next!.stage, "nextStage returned a reading whose stage is null").not.toBeNull();
    // Jason agreed A and C..F on 2026-10-30 and B on 2026-11-01. Before
    // that this read `toContain("agreed: null")` for B — the gate did its
    // job for the whole time that stage was a proposal.
    expect(
      next?.stage?.agreed,
      `Stage ${next?.stage?.id} has no \`agreed\` — it may not be worked until its wording is signed off`,
    ).toBeTruthy();
    expect(
      next?.blocked,
      `Stage ${next?.stage?.id} is reported blocked. Either a prior stage lost its retro, or something ` +
        "else came up — read the message rather than deleting this assertion.",
    ).toBeNull();
  });

  test("every in-place improvement's command exits 0 — a learning only described is not carried forward", () => {
    // The retro's own mechanisms, executed. `mechanism` is a sentence and a
    // sentence can name something that does not exist: the first version of
    // Stage A's retro named six and proved none. This is the case that
    // stops a stage's learnings from being a list of good intentions, and
    // it went red on its first run against an improvement claiming the very
    // mechanism this case is.
    const claimed = claimedImprovements(stages);
    expect(claimed.length, "no improvement claims to be in place, so this case witnessed nothing").toBeGreaterThan(0);

    const broken = claimed
      .map(c => ({ c, r: run(c.verify) }))
      .filter(({ r }) => r.status !== 0)
      .map(({ c, r }) => `${c.stage}: ${c.what}\n     ${c.verify}\n     exit ${r.status}`);

    expect(
      broken,
      "a retro says a mechanism is in place and its own command refuses. The learning from that stage is " +
        "NOT carried forward — either the mechanism regressed, or it was described and never built. " +
        "Fix the mechanism or set the improvement's status to \"open\" and say so.",
    ).toEqual([]);

    // Open ones are declared, not hidden. Printed so a reader of a green
    // run still sees what is outstanding — and COUNTED by the case below,
    // because a `console.log` in a passing run is not a reader.
    for (const o of openImprovements(stages)) console.log(`  OPEN improvement (stage ${o.stage}): ${o.what}`);
    // LIVE_VERIFY_BUDGET_MS, for the reason the item case carries it: these
    // commands SPAWN suites. The default 5 s was enough while every claimed
    // improvement was a grep; the first one whose proof is a test file put
    // the case at 5040 ms and it reported a killed spawn as a refused one —
    // which reads as a mechanism that regressed.
  }, LIVE_VERIFY_BUDGET_MS);

  /**
   * #1745 — an open improvement that is on nothing but this file.
   *
   * `openImprovements` was printed into a passing run and counted nowhere,
   * so three improvements that nothing can measure were invisible: this
   * suite scores stage ITEMS, an improvement is not an item, and Stage B
   * therefore read complete while two of its improvements were outstanding.
   * That is how *is Stage B done?* got two different answers in one session,
   * and it is SUCCESS.md claim 4 — *could not measure* reading as *nothing
   * wrong*.
   *
   * **The rule being ratcheted toward: an `open` improvement carries an
   * `issue`.** Not a `verify` — `Improvement.verify` is REFUSED on `open`
   * ("an open improvement with a command would be claiming the thing it says
   * is missing"), so demanding one would make `open` unrepresentable and the
   * only way to satisfy both rules would be to delete the record. #1745's
   * acceptance text asked for the verify version; that contradiction is
   * recorded on the issue.
   */
  // Emptied 2026-11-06. All three were filed through ADR-012's plan route:
  // #1816 (A), #1817 (B) and #1818 (B). #1817 is no longer open at all — it
  // shipped in #1819/#1820 and is now `in-place` with a verify command — so
  // the two that remain open both carry an `issue` and neither is unfiled.
  //
  // This list only ever shrinks, and it is now empty. A new entry here is not
  // the way to record a new outstanding improvement: file it (#1745).
  const OPEN_WITHOUT_ISSUE: string[] = [];

  test("every open improvement is on the tracker, or declared here as not yet", () => {
    const unfiled = openImprovements(stages)
      .filter(im => im.issue === undefined)
      .map(im => `${im.stage}: ${im.what}`);

    // An EQUALITY, both directions, which is the whole point of a ratchet.
    // Over it: a fourth improvement became outstanding with no issue and
    // nobody declared it. Under it: one was filed and this constant was not
    // edited in the same commit, so the number drifts downward on its own
    // and stops meaning anything — the shape `.claude/rules/
    // checks-must-be-able-to-fail.md` calls a ratchet nobody can interpret.
    expect(
      unfiled,
      `${OPEN_WITHOUT_ISSUE.length} open improvement(s) are declared as not yet filed and ${unfiled.length} are.\n` +
        "If you filed one, set `issue` on it in project-state.json AND delete its line from " +
        "OPEN_WITHOUT_ISSUE in this file, in the same commit. If a NEW one is outstanding, file it " +
        "(#1745) rather than adding a line here — this list only shrinks.",
    ).toEqual(OPEN_WITHOUT_ISSUE);
  });

  test("CONTROL: an open improvement carrying an issue is NOT in the unfiled set", () => {
    // Without this row the case above is satisfied by a reading that calls
    // every open improvement unfiled, which is also what a broken `issue`
    // field produces. Stage B has two improvements that DO carry issues —
    // #1727 and #1728 — and they are in-place, so the live ladder cannot
    // supply this contrast. It is constructed.
    const filed = openImprovements([
      {
        id: "Z",
        retro: {
          wentWell: [],
          wentPoorly: [],
          improvements: [
            { what: "filed", mechanism: "none yet", status: "open", verify: null, issue: 4242 },
            { what: "unfiled", mechanism: "none yet", status: "open", verify: null },
          ],
        },
      } as never,
    ]);

    expect(filed.filter(im => im.issue === undefined).map(im => im.what)).toEqual(["unfiled"]);
  });

  test("an improvement cannot name its own stage — the computed field wins", () => {
    // Security review of #1812. `{ stage: s.id, ...im }` lets data in
    // project-state.json overwrite the stage computed from the stage the
    // improvement is actually IN — and OPEN_WITHOUT_ISSUE above matches on
    // `${stage}: ${what}`, so a forged `stage` key could tick a ratchet line
    // reserved for a different improvement. The computed field is the
    // identity, so it goes last.
    const out = openImprovements([
      {
        id: "Z",
        retro: {
          wentWell: [],
          wentPoorly: [],
          improvements: [{ what: "x", mechanism: "none yet", status: "open", verify: null, stage: "A" }],
        },
      } as never,
    ]);

    expect(out[0].stage, "data overrode the stage this improvement is in").toBe("Z");
  });

  test("the goal names a SUCCESS.md claim, and that claim is really there", () => {
    // SUCCESS.md stays the charter and keeps the claim; project-state keeps
    // the living plan and REFERENCES it. That is a checked cross-reference
    // rather than a fourth copy, and this is the check.
    const n = (doc.goal as { successClaim?: unknown }).successClaim;
    expect(typeof n, "the goal names no SUCCESS.md claim").toBe("number");
    const success = readFileSync(join(ROOT, "SUCCESS.md"), "utf-8");
    expect(
      new RegExp(`^${n}\\. \\*\\*`, "m").test(success),
      `project-state.json's goal says it serves SUCCESS.md claim ${n}, and SUCCESS.md has no claim ${n}. ` +
        `One of the two moved. SUCCESS.md is the charter; renumbering a claim there means updating the ` +
        `reference here in the same commit.`,
    ).toBe(true);
  });

  test("every stage serves one of the three agreed goals", () => {
    const ids = new Set(doc.goals.map(g => g.id));
    expect(ids.size, "no goals are recorded").toBeGreaterThan(0);
    expect(stages.filter(s => !ids.has(s.serves)).map(s => s.id)).toEqual([]);
  });
});

describe("the ladder refuses the things that went wrong in Stage A", () => {
  test("a done item with no verify command is refused", () => {
    const v = stageLadderViolations([ok({ items: [{ id: "A1", what: "a thing", done: true, verify: null }] })]);
    expect(v.join("\n")).toContain("is done with no verify command");
  });

  test("a done item whose own text denies it is refused — the A4 shape", () => {
    // Verbatim from the live file on 2026-11-01, where A4 shipped `[x]`
    // carrying this clause and nothing objected.
    const v = stageLadderViolations([
      ok({ items: [{ id: "A1", what: "criteria for the no-hand rule — 0 of them ticked, and 'done when each has a failing test' is not met", done: true, verify: "true" }] }),
    ]);
    expect(v.join("\n")).toContain("One of the two is wrong");
  });

  test("a done item in a stage nobody agreed is refused — AGENTS.md rule 9", () => {
    const v = stageLadderViolations([ok({ agreed: null })]);
    expect(v.join("\n")).toContain("nobody has signed off");
  });

  test("a stage whose letter does not match its position is refused — the re-lettering trap", () => {
    const v = stageLadderViolations([ok(), ok({ id: "C", items: [] })]);
    expect(v.join("\n")).toContain("but it sits at position 1");
  });

  test("a stage with a label but no goal is refused", () => {
    const v = stageLadderViolations([ok({ goal: "" })]);
    expect(v.join("\n")).toContain("is a label, not a goal");
  });

  test("a stage serving a goal that does not exist is refused", () => {
    const v = ladderViolations({
      goal: { statement: "x", verify: "true" },
      goals: [{ id: 1, goal: "g", doneWhen: "d" }],
      stages: [ok({ serves: 9 })],
    });
    expect(v.join("\n")).toContain("which is not the id of any goal");
  });

  test("an improvement naming no mechanism is refused — a resolution is not a fix", () => {
    const v = stageLadderViolations([
      ok({ retro: retro({ improvements: [{ what: "stop at round three", mechanism: "  ", status: "open", verify: null }] }) }),
    ]);
    expect(v.join("\n")).toContain("name what ENFORCES this improvement");
  });

  test("an improvement claiming to be in place with no command is refused — the prose trap", () => {
    // Jason's question on 2026-11-01: does the retro carry commands? It did
    // not. A named mechanism read as enforcement and proved nothing.
    const v = stageLadderViolations([
      ok({ retro: retro({ improvements: [{ what: "x", mechanism: "a test somewhere", status: "in-place", verify: null }] }) }),
    ]);
    expect(v.join("\n")).toContain("A named mechanism is");
  });

  test("an open improvement carrying a command is refused — it cannot prove what it says is missing", () => {
    const v = stageLadderViolations([
      ok({ retro: retro({ improvements: [{ what: "x", mechanism: "none yet", status: "open", verify: "true" }] }) }),
    ]);
    expect(v.join("\n")).toContain("cannot prove itself");
  });

  test("an improvement's issue link must be a real issue number, and a valid one is allowed", () => {
    // Review of #1729: Stage B's retro gained `issue` on two improvements and
    // nothing declared or checked the field, so `"1727"`, `0` and a typo all
    // read as a link. An open improvement that is only a note is the shape
    // rule 10 exists to refuse, so the link has to be the kind a tracker can
    // resolve.
    const bad = (issue: unknown) =>
      stageLadderViolations([
        ok({ retro: retro({ improvements: [{ what: "x", mechanism: "y", status: "open", verify: null, issue } as never] }) }),
      ]).join("\n");
    expect(bad("1727")).toContain("expected a positive integer issue number");
    expect(bad(0)).toContain("expected a positive integer issue number");
    expect(bad(17.5)).toContain("expected a positive integer issue number");
    // The control: the field is OPTIONAL and a real number passes, or the
    // check above would be satisfied by a validator that refuses every issue.
    expect(bad(1727)).not.toContain("issue");
    expect(
      stageLadderViolations([
        ok({ retro: retro({ improvements: [{ what: "x", mechanism: "y", status: "open", verify: null }] }) }),
      ]).join("\n"),
    ).not.toContain("issue");
  });

  test("an improvement with no status is refused", () => {
    const v = stageLadderViolations([
      ok({ retro: retro({ improvements: [{ what: "x", mechanism: "y" } as never] }) }),
    ]);
    expect(v.join("\n")).toContain('expected "in-place" or "open"');
  });

  test("the overall goal with no verify command is refused", () => {
    const v = ladderViolations({ goal: { statement: "x", verify: "" }, goals: [], stages: [] });
    expect(v.join("\n")).toContain("the overall goal needs a command");
  });

  test("an item whose number is not its position is refused, so a count can be checked", () => {
    const v = stageLadderViolations([ok({ items: [{ id: "A3", what: "x", done: false, verify: null }] })]);
    expect(v.join("\n")).toContain("item numbers are their position");
  });

  test("an item carrying another stage's letter is refused", () => {
    const v = stageLadderViolations([ok({ items: [{ id: "B1", what: "x", done: false, verify: null }] })]);
    expect(v.join("\n")).toContain("an item's letter must be its stage's");
  });

  test("a bad scope is refused, so a typo cannot silently exempt an item from execution", () => {
    const v = stageLadderViolations([
      ok({ items: [{ id: "A1", what: "x", done: true, verify: "true", scope: "local" as never }] }),
    ]);
    expect(v.join("\n")).toContain('expected "repo", "machine", "credentialed" or absent');
  });

  // The refusal message is GENERATED from `ITEM_SCOPES`, so a scope added to
  // the type and forgotten in a hand-written sentence cannot happen. Without
  // this the case above passes against a message that omits a legal value —
  // and the agent reading it deletes a correct scope.
  test("every legal scope is accepted, and the refusal names all of them", () => {
    for (const scope of ITEM_SCOPES) {
      expect(
        stageLadderViolations([ok({ items: [{ id: "A1", what: "x", done: true, verify: "true", scope }] })]),
        `scope ${JSON.stringify(scope)} is in ITEM_SCOPES and was refused`,
      ).toEqual([]);
    }
    const v = stageLadderViolations([
      ok({ items: [{ id: "A1", what: "x", done: true, verify: "true", scope: "nope" as never }] }),
    ]).join("\n");
    for (const scope of ITEM_SCOPES) expect(v).toContain(`"${scope}"`);
  });

  // #2236: two items proved by one command can never disagree, so the second
  // is never checked as its own claim. E4's first draft on #2221 was B4's
  // `criteria-field` reading byte for byte; only review caught it. Planted
  // across two STAGES, because that is where it happened.
  test("#2236: two items carrying the same verify command are refused, naming both", () => {
    const cmd = "bun bin/rungate.ts board-conformance --repo o/r --reading criteria-field";
    const v = stageLadderViolations([
      ok({ items: [{ id: "A1", what: "the column is filled", done: true, verify: cmd }] }),
      ok({ id: "B", items: [{ id: "B1", what: "the column is filled everywhere", done: false, verify: cmd }] }),
    ]).join("\n");
    expect(v).toContain('"A1"');
    expect(v).toContain('"B1"');
    expect(v).toContain("same verify command");
  });

  test("#2236: surrounding whitespace does not make a copied command a different one", () => {
    const v = stageLadderViolations([
      ok({ items: [
        { id: "A1", what: "one thing", done: true, verify: "test -f a" },
        { id: "A2", what: "another thing", done: true, verify: "  test -f a\n" },
      ] }),
    ]).join("\n");
    expect(v).toContain("same verify command");
  });

  // Review of #2243: a retro improvement's verify is the same kind of proof,
  // and the live plan carried one twice — #1849's improvement, byte for byte
  // in stage C's retro and stage G's (removed by #2245).
  test("#2236: two retro improvements carrying the same verify command are refused, naming both", () => {
    const imp = { what: "a check exists", mechanism: "a test", status: "in-place" as const, verify: "test -f mech" };
    const v = stageLadderViolations([
      ok({ retro: retro({ improvements: [imp] }) }),
      ok({ id: "B", items: [{ id: "B1", what: "another", done: true, verify: "test -f b" }], retro: retro({ improvements: [imp] }) }),
    ]).join("\n");
    expect(v).toContain('"A retro improvement 1"');
    expect(v).toContain('"B retro improvement 1"');
    expect(v).toContain("same verify command");
  });

  test("#2236: an item and an improvement carrying the same verify command are refused too", () => {
    const v = stageLadderViolations([
      ok({ retro: retro({ improvements: [{ what: "a check exists", mechanism: "a test", status: "in-place", verify: "true" }] }) }),
    ]).join("\n");
    expect(v).toContain('"A1"');
    expect(v).toContain('"A retro improvement 1"');
  });

  test("#2236 CONTROL: distinct commands, and items with no command yet, are not refused", () => {
    // Without this the two cases above pass against a rule that refuses any
    // second item, or treats every pair of nulls as a duplicate.
    expect(stageLadderViolations([
      ok({ items: [
        { id: "A1", what: "one thing", done: true, verify: "test -f a" },
        { id: "A2", what: "another thing", done: true, verify: "test -f b" },
        { id: "A3", what: "a third", done: false, verify: null },
        { id: "A4", what: "a fourth", done: false, verify: null },
      ] }),
    ])).toEqual([]);
  });

  test("a clean ladder produces no violations — the control", () => {
    // Without this, every case above is satisfied by a function that
    // returns a violation for everything.
    expect(stageLadderViolations([ok()])).toEqual([]);
  });

  test("stages must be an array", () => {
    expect(stageLadderViolations(undefined).join("")).toContain("not an array");
  });
});

describe("the retro is a gate, not a habit", () => {
  test("a complete stage with no retro blocks the next stage", () => {
    const blocked = nextStage([
      ok({ retro: null }),
      ok({ id: "B", items: [{ id: "B1", what: "x", done: false, verify: null }] }),
    ]);
    expect(blocked?.stage?.id).toBe("B");
    expect(blocked?.blocked).toContain("is complete and has no retro");
  });

  test("the same pair with the retro written is not blocked — the control", () => {
    const free = nextStage([
      ok(),
      ok({ id: "B", items: [{ id: "B1", what: "x", done: false, verify: null }] }),
    ]);
    expect(free?.stage?.id).toBe("B");
    expect(free?.blocked).toBeNull();
  });

  test("a retro that is not an object is refused", () => {
    expect(stageLadderViolations([ok({ retro: "we did fine" as never })]).join("")).toContain("expected an object or null");
  });
});

describe("completion is derived, never asserted", () => {
  test("a stage with an open item is not complete", () => {
    const s = ok({ items: [{ id: "A1", what: "x", done: true, verify: "true" }, { id: "A2", what: "y", done: false, verify: null }] });
    expect(stageIsComplete(s)).toBe(false);
  });

  test("a stage with no items is not complete — an empty stage is not a finished one", () => {
    expect(stageIsComplete(ok({ items: [] }))).toBe(false);
  });

  test("nextStage returns null when everything is done AND every retro is written", () => {
    expect(nextStage([ok()])).toBeNull();
  });

  test("the LAST stage completing with no retro is reported, not read as finished", () => {
    // Found by review on #1696. The retro gate ran only when a later,
    // incomplete stage existed to carry the message, so the final stage —
    // the one no future stage can ever remind anybody about — could
    // complete with retro: null and the plan read as done.
    const end = nextStage([ok(), ok({ id: "B", retro: null })]);
    expect(end, "a complete ladder owing a retro reported nothing to do").not.toBeNull();
    expect(end!.stage, "there is no stage left to work, so `stage` must be null").toBeNull();
    expect(end!.blocked).toContain("is complete and has no retro");
    expect(end!.blocked).toContain("B");
  });

  test("retrosOwed names every complete stage missing one, and nothing else", () => {
    expect(retrosOwed([ok(), ok({ id: "B", retro: null }), ok({ id: "C", items: [{ id: "C1", what: "x", done: false, verify: null }], retro: null })]))
      .toEqual(["B"]);
  });
});

describe("#2957: PROJECT_STATE_KEYS admits every key rungate and the scaffold write", () => {
  // The set is closed, so a key written in either place and not added here
  // turns the plan views UNMEASURED. These two cases make that edit red first.
  const outside = (keys: string[]) => keys.filter(k => !PROJECT_STATE_KEYS.includes(k));

  test("every top-level key of rungate's own project-state.json is in the set", () => {
    const keys = Object.keys(doc);
    expect(keys.length, "the live file has almost no keys, so this case measured nothing").toBeGreaterThan(3);
    expect(outside(keys)).toEqual([]);
  });

  test("every top-level key of the scaffold's seed is in the set", () => {
    const root = mkdtempSync(join(tmpdir(), "rg-2957-seed-"));
    try {
      mkdirSync(join(root, "specs"));
      writeFileSync(join(root, "specs", "SEED-SPEC.md"), "# Seed\n\n- [ ] SC-9957: a planted criterion\n");
      const actions: string[] = [];
      generateProjectState(root, actions);
      const keys = Object.keys(JSON.parse(readFileSync(join(root, "project-state.json"), "utf-8")));
      expect(keys.length, actions.join("\n")).toBeGreaterThan(3);
      expect(outside(keys)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
