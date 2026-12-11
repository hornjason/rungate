/**
 * scripts/release-wait.ts — step 6 of docs/guides/RELEASING.md as a tested
 * command (#2201).
 *
 * Two halves. `releaseReading` is pure and is driven through every reading.
 * The script is spawned for real against a fake `gh` and `npm` on PATH, which
 * answer ONLY when asked about the exact tag, workflow and `package@version`
 * the case planted — so a script that asked about the wrong release would
 * read NO_RUN or NOT_SERVED, not agree with itself.
 *
 * Every negative case runs twice — the real script and a mutant whose
 * `REFUSE_EXIT` is 0. The second assertion is the point: the refusal is what
 * the case observed, not some other non-zero exit.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";
import { REFUSE_EXIT, releaseReading } from "../scripts/release-wait";

const SCRIPT = join(import.meta.dir, "..", "scripts", "release-wait.ts");
const SOURCE = readFileSync(SCRIPT, "utf-8");

describe("releaseReading: only a recorded failure spends the version", () => {
  test("no run is NO_RUN, and says nothing is spent", () => {
    const r = releaseReading({});
    expect(r.reading).toBe("NO_RUN");
    expect(r.detail).toContain("Nothing is spent");
  });

  for (const c of ["failure", "cancelled", "timed_out", "startup_failure", "skipped"]) {
    test(`a run that concluded '${c}' is SPENT`, () => {
      const r = releaseReading({ runId: "42", conclusion: c });
      expect(r.reading).toBe("SPENT");
      expect(r.detail).toContain("cut the next version");
    });
  }

  // The expensive mistake is reading "could not tell" as "failed". Each of
  // these is a run whose outcome nobody read, and none of them may spend.
  for (const c of [null, undefined, "", "  ", "in_progress", "queued", "neutral", "action_required"]) {
    test(`a conclusion of ${JSON.stringify(c)} is NO_OUTCOME, never SPENT`, () => {
      const r = releaseReading({ runId: "42", conclusion: c });
      expect(r.reading).toBe("NO_OUTCOME");
      expect(r.detail).toContain("Nothing is known to be spent");
    });
  }

  test("a success the registry does not serve is NOT_SERVED", () => {
    expect(releaseReading({ runId: "42", conclusion: "success", served: false }).reading).toBe("NOT_SERVED");
    expect(releaseReading({ runId: "42", conclusion: "success" }).reading).toBe("NOT_SERVED");
  });

  test("a success the registry serves is PUBLISHED", () => {
    expect(releaseReading({ runId: "42", conclusion: "success", served: true }).reading).toBe("PUBLISHED");
  });

  // The control: served is only consulted after a success, so a registry
  // answer cannot rescue a failed run.
  test("a failed run is SPENT even if the registry somehow serves the version", () => {
    expect(releaseReading({ runId: "42", conclusion: "failure", served: true }).reading).toBe("SPENT");
  });

  // #4375: npm writes the transparency-log entry before it uploads, so a
  // TLOG_CREATE_ENTRY_ERROR for a version the registry does not serve means
  // nothing was uploaded.
  test("a TLOG failure for a version the registry does not serve is NOT_PUBLISHED, and spends nothing", () => {
    const r = releaseReading({ runId: "42", conclusion: "failure", logState: "tlog", registry: "absent" });
    expect(r.reading).toBe("NOT_PUBLISHED");
    expect(r.detail).toContain("gh run rerun 42");
    expect(r.detail).toContain("never --failed");
    expect(r.detail).toContain("status.sigstore.dev");
    expect(r.detail).toContain("nothing is spent");
  });

  test("a TLOG failure for a version the registry serves is SPENT", () => {
    expect(releaseReading({ runId: "42", conclusion: "failure", logState: "tlog", registry: "serves" }).reading).toBe("SPENT");
  });

  test("a TLOG failure whose registry answer could not be read is SPENT", () => {
    expect(releaseReading({ runId: "42", conclusion: "failure", logState: "tlog", registry: "unread" }).reading).toBe("SPENT");
  });

  test("a failure whose log is not a TLOG one is SPENT, even for an unserved version", () => {
    expect(releaseReading({ runId: "42", conclusion: "failure", logState: "other", registry: "absent" }).reading).toBe("SPENT");
  });

  test("an unread log is SPENT, and the detail says the log was unread", () => {
    const r = releaseReading({ runId: "42", conclusion: "failure", logState: "unread", registry: "absent" });
    expect(r.reading).toBe("SPENT");
    expect(r.detail).toContain("log was unread");
    expect(releaseReading({ runId: "42", conclusion: "failure" }).detail).toContain("log was unread");
  });
});

// ── the script, spawned for real ────────────────────────────

let dir = "";
let bin = "";
let work = "";
let mutant = "";

const VERSION = "1.2.3";
const FAST = [
  "--run-attempts", "2", "--run-interval-ms", "0", "--registry-attempts", "2", "--registry-interval-ms", "0",
  "--wait-interval-ms", "0", "--wait-deadline-ms", "0",
];
/** Flags that let the wait read several times: every 20 ms for up to `deadline` ms. */
const waitFor = (deadline: number) => [
  "--run-attempts", "2", "--run-interval-ms", "0", "--registry-attempts", "2", "--registry-interval-ms", "0",
  "--wait-interval-ms", "20", "--wait-deadline-ms", String(deadline),
];

interface Plant {
  /** The tag the fake `gh run list` answers for; any other --branch gets nothing. */
  tag?: string;
  runId?: string;
  conclusion?: string;
  viewFails?: boolean;
  watchExit?: number;
  /** The `package@version` the fake `npm view` answers for. */
  npmSpec?: string;
  npmServes?: string;
  /** What `gh run view --log-failed` prints; undefined makes it fail (an unreadable log). */
  failedLog?: string;
  /** The fake `npm view` answers E404 on stderr for an unserved version, not a bare exit 1. */
  npm404?: boolean;
  /**
   * What successive `gh run view <id> --json status,conclusion` reads answer, one
   * token per read, the last repeating: `in_progress`, `403` (the read fails with
   * a rate-limit error), or `completed:<conclusion>`. Wins over `conclusion`.
   */
  viewSeq?: string[];
  /** A call log of this case's own, so a case can assert on exactly its calls. */
  log?: string;
}

let planted = 0;

function runScript(path: string, plant: Plant, args: string[]) {
  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    PATH: `${bin}:${process.env.PATH}`,
    FAKE_TAG: plant.tag ?? `v${VERSION}`,
    FAKE_RUN_ID: plant.runId ?? "",
    FAKE_CONCLUSION: plant.conclusion ?? "",
    FAKE_VIEW_FAIL: plant.viewFails ? "1" : "",
    FAKE_WATCH_EXIT: String(plant.watchExit ?? 0),
    FAKE_NPM_SPEC: plant.npmSpec ?? `fakepkg@${VERSION}`,
    FAKE_NPM_SERVES: plant.npmServes ?? "",
    FAKE_LOG_TEXT: plant.failedLog ?? "",
    FAKE_LOG_FAIL: plant.failedLog === undefined ? "1" : "",
    FAKE_NPM_404: plant.npm404 ? "1" : "",
    FAKE_LOG: plant.log ?? join(dir, "calls.log"),
    FAKE_VIEW_SEQ: (plant.viewSeq ?? []).join(" "),
    FAKE_VIEW_COUNT: join(dir, `view-count-${planted++}`),
  };
  const r = Bun.spawnSync(["bun", path, ...args], { cwd: work, env, stdout: "pipe", stderr: "pipe" });
  return {
    code: r.exitCode,
    out: new TextDecoder().decode(r.stdout).trim(),
    err: new TextDecoder().decode(r.stderr).trim(),
  };
}

/** Both halves of a negative case: the real script refuses, the mutant does not. */
function bothHalves(plant: Plant, args: string[]) {
  const real = runScript(SCRIPT, plant, args);
  const mut = runScript(mutant, plant, args);
  expect(real.code, `the real script did not refuse:\n${real.err}`).toBe(REFUSE_EXIT);
  expect(mut.code, "the mutant refused too — the case did not observe the exit constant").toBe(0);
  return real;
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "rg-release-wait-"));
  bin = join(dir, "bin");
  work = join(dir, "work");
  mkdirSync(bin, { recursive: true });
  mkdirSync(work, { recursive: true });
  writeFileSync(join(work, "package.json"), JSON.stringify({ name: "fakepkg", version: VERSION }));

  // A `gh` that answers `run list` only for the planted tag AND release.yml,
  // and logs every call so a case can assert what was asked.
  writeFileSync(
    join(bin, "gh"),
    `#!/bin/sh
echo "$*" >> "$FAKE_LOG"
case "$1 $2" in
  "run list")
    branch=""; wf=""; prev=""
    for a in "$@"; do
      [ "$prev" = "--branch" ] && branch="$a"
      [ "$prev" = "--workflow" ] && wf="$a"
      prev="$a"
    done
    [ "$branch" = "$FAKE_TAG" ] && [ "$wf" = "release.yml" ] && printf '%s' "$FAKE_RUN_ID"
    exit 0 ;;
  "run watch") exit "$FAKE_WATCH_EXIT" ;;
  "run view")
    case "$*" in *--log-failed*) [ -n "$FAKE_LOG_FAIL" ] && exit 1; printf '%s' "$FAKE_LOG_TEXT"; exit 0 ;; esac
    [ -n "$FAKE_VIEW_FAIL" ] && exit 1
    if [ -n "$FAKE_VIEW_SEQ" ]; then
      n=$(cat "$FAKE_VIEW_COUNT" 2>/dev/null || echo 0); n=$((n+1)); echo "$n" > "$FAKE_VIEW_COUNT"
      tok=$(printf '%s\\n' $FAKE_VIEW_SEQ | sed -n "\${n}p")
      [ -z "$tok" ] && tok=$(printf '%s\\n' $FAKE_VIEW_SEQ | tail -n 1)
      case "$tok" in
        403) echo "HTTP 403: API rate limit exceeded" >&2; exit 1 ;;
        completed:*) printf '{"status":"completed","conclusion":"%s"}' "\${tok#completed:}" ;;
        *) printf '{"status":"%s","conclusion":""}' "$tok" ;;
      esac
      exit 0
    fi
    if [ -n "$FAKE_CONCLUSION" ]; then printf '{"status":"completed","conclusion":"%s"}' "$FAKE_CONCLUSION"
    else printf '{"status":"in_progress","conclusion":""}'; fi
    exit 0 ;;
esac
exit 2
`,
  );
  // An `npm` that serves the planted version only for the planted spec.
  writeFileSync(
    join(bin, "npm"),
    `#!/bin/sh
echo "npm $*" >> "$FAKE_LOG"
[ "$1" = "view" ] && [ "$2" = "$FAKE_NPM_SPEC" ] && [ -n "$FAKE_NPM_SERVES" ] && { printf '%s' "$FAKE_NPM_SERVES"; exit 0; }
[ -n "$FAKE_NPM_404" ] && echo "npm error code E404" >&2
exit 1
`,
  );
  chmodSync(join(bin, "gh"), 0o755);
  chmodSync(join(bin, "npm"), 0o755);

  // The mutant, guarded: one that fails to build or load reports zero
  // failures and reads exactly like a case that passed.
  const decl = "export const REFUSE_EXIT = 1;";
  const hits = SOURCE.split(decl).length - 1;
  if (hits !== 1) throw new Error(`could not build the mutant: the exit constant appears ${hits} times, not once`);
  if ([...SOURCE.matchAll(/process\.exit\(\s*[1-9]/g)].length > 0) {
    throw new Error("could not build the mutant: a refusal exits with a literal code");
  }
  if ([...SOURCE.matchAll(/from\s+["']\.{1,2}\//g)].length > 0) {
    throw new Error("could not build the mutant: a relative import would die on module resolution from a temp directory");
  }
  mutant = join(dir, "mutant", "release-wait.ts");
  mkdirSync(dirname(mutant), { recursive: true });
  writeFileSync(mutant, SOURCE.replace(decl, "export const REFUSE_EXIT = 0;"));
});

afterAll(() => {
  try { rmSync(dir, { recursive: true, force: true }); } catch {}
});

describe("the script: each reading end to end", () => {
  test("PUBLISHED: the run succeeded and the registry serves the version", () => {
    const r = runScript(SCRIPT, { runId: "42", conclusion: "success", npmServes: VERSION }, ["--version", VERSION, ...FAST]);
    expect(r.code, r.err).toBe(0);
    expect(r.out).toBe(`PUBLISHED: fakepkg@${VERSION} (run 42)`);
  });

  // The watch's exit code is not the outcome. A dropped connection makes it
  // fail on a run that succeeded, and that must not read as anything but the
  // recorded conclusion.
  test("a failed WATCH on a successful run is still PUBLISHED", () => {
    const r = runScript(SCRIPT, { runId: "42", conclusion: "success", watchExit: 1, npmServes: VERSION }, ["--version", VERSION, ...FAST]);
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain("PUBLISHED");
  });

  // #4428: the wait reads `gh run view` itself, so a rate-limit 403 mid-wait is
  // waited past instead of ending the wait on a run that is still going.
  test("PUBLISHED: in_progress twice, then a 403, then completed/success; `gh run watch` is never called", () => {
    const log = join(dir, "seq-published.log");
    const r = runScript(
      SCRIPT,
      { runId: "42", viewSeq: ["in_progress", "in_progress", "403", "completed:success"], npmServes: VERSION, log },
      ["--version", VERSION, ...waitFor(30_000)],
    );
    expect(r.code, r.err).toBe(0);
    expect(r.out).toBe(`PUBLISHED: fakepkg@${VERSION} (run 42)`);
    const calls = readFileSync(log, "utf-8");
    expect(calls).not.toContain("run watch");
    // four reads: the two in-progress ones, the 403, and the completed one
    expect(calls.split("\n").filter(l => l.startsWith("run view 42") && l.includes("--json status,conclusion")).length).toBe(4);
  });

  test("NO_OUTCOME: a run still in_progress at the deadline names in_progress, and is never SPENT", () => {
    const r = bothHalves({ runId: "42", viewSeq: ["in_progress"] }, ["--version", VERSION, ...waitFor(150)]);
    expect(r.err).toStartWith(`NO_OUTCOME: v${VERSION}:`);
    expect(r.err).toContain("in_progress");
    expect(r.err).not.toContain("SPENT");
  });

  test("NO_OUTCOME: every read a 403 is NO_OUTCOME, never SPENT, and says the reads failed", () => {
    const r = bothHalves({ runId: "42", viewSeq: ["403"] }, ["--version", VERSION, ...waitFor(150)]);
    expect(r.err).toStartWith(`NO_OUTCOME: v${VERSION}:`);
    expect(r.err).not.toContain("SPENT");
    expect(r.err).toContain("unread");
  });

  test("a run that fails after a 403 is still SPENT: the recorded conclusion decides", () => {
    const r = bothHalves({ runId: "42", viewSeq: ["403", "completed:failure"], failedLog: "" }, ["--version", VERSION, ...waitFor(30_000)]);
    expect(r.err).toStartWith(`SPENT: v${VERSION}:`);
  });

  test("the script never shells out to `gh run watch`", () => {
    expect(SOURCE).not.toMatch(/"watch"/);
  });

  describe("--run <id> --wait-only: the wait step 4b's guide calls", () => {
    test("completed (even red): prints the conclusion, exits 0, reads no package.json", () => {
      const log = join(dir, "wait-only-done.log");
      const r = runScript(SCRIPT, { viewSeq: ["in_progress", "403", "completed:failure"], log }, ["--run", "77", "--wait-only", ...waitFor(30_000)]);
      expect(r.code, r.err).toBe(0);
      expect(r.out).toBe("COMPLETED: run 77 concluded 'failure'");
      expect(readFileSync(log, "utf-8")).not.toContain("run watch");
    });

    test("an unfinished run at the deadline refuses and names the last status", () => {
      const r = bothHalves({ viewSeq: ["in_progress"] }, ["--run", "77", "--wait-only", ...waitFor(150)]);
      expect(r.err).toStartWith("NO_OUTCOME: run 77");
      expect(r.err).toContain("in_progress");
    });

    test("refuses a run id that is not a number, before asking GitHub", () => {
      const log = join(dir, "wait-only-bad.log");
      const r = bothHalves({ log }, ["--run", "abc", "--wait-only"]);
      expect(r.err).toContain("usage");
      let asked = "";
      try { asked = readFileSync(log, "utf-8"); } catch {}
      expect(asked).toBe("");
    });
  });

  test("SPENT: the run's recorded conclusion is a failure", () => {
    const r = bothHalves({ runId: "42", conclusion: "failure" }, ["--version", VERSION, ...FAST]);
    expect(r.err).toStartWith(`SPENT: v${VERSION}:`);
  });

  // #4375: the lines are those of a failed rc publish (run 48744279783), in `gh run
  // view --log-failed`'s `job<TAB>step<TAB>timestamp text` form.
  const TLOG_LOG = [
    "release\tPublish\t2026-12-10T10:00:01Z npm notice Publishing to https://registry.npmjs.org/ with tag next and public access",
    "release\tPublish\t2026-12-10T10:00:02Z npm error code TLOG_CREATE_ENTRY_ERROR",
    "release\tPublish\t2026-12-10T10:00:02Z npm error error creating tlog entry - (500) unexpected result from transparency log",
  ].join("\n");
  const failedArgs = ["--version", VERSION, ...FAST];

  test("NOT_PUBLISHED: the rc.1 TLOG failure for a version the registry does not serve", () => {
    const r = bothHalves({ runId: "42", conclusion: "failure", failedLog: TLOG_LOG, npm404: true }, failedArgs);
    expect(r.err).toStartWith(`NOT_PUBLISHED: v${VERSION}:`);
    expect(r.err).toContain("gh run rerun 42");
    expect(r.err).not.toContain("SPENT");
  });

  test("SPENT: the same TLOG lines, but the registry serves the version", () => {
    const r = bothHalves({ runId: "42", conclusion: "failure", failedLog: TLOG_LOG, npmServes: VERSION }, failedArgs);
    expect(r.err).toStartWith(`SPENT: v${VERSION}:`);
  });

  test("SPENT: the same TLOG lines, but the registry could not be reached (no E404)", () => {
    const r = bothHalves({ runId: "42", conclusion: "failure", failedLog: TLOG_LOG }, failedArgs);
    expect(r.err).toStartWith(`SPENT: v${VERSION}:`);
  });

  test("SPENT: a test failure log, even for an unserved version", () => {
    const log = "release\tTest\t2026-12-10T10:00:01Z error: expect(received).toBe(expected)\nrelease\tTest\t2026-12-10T10:00:02Z 3 fail";
    const r = bothHalves({ runId: "42", conclusion: "failure", failedLog: log, npm404: true }, failedArgs);
    expect(r.err).toStartWith(`SPENT: v${VERSION}:`);
    expect(r.err).not.toContain("log was unread");
  });

  test("SPENT: the TLOG text sits in a step other than Publish", () => {
    const r = bothHalves({ runId: "42", conclusion: "failure", failedLog: TLOG_LOG.replaceAll("\tPublish\t", "\tTest\t"), npm404: true }, failedArgs);
    expect(r.err).toStartWith(`SPENT: v${VERSION}:`);
  });

  test("SPENT: the log cannot be read, and the detail says so", () => {
    const r = bothHalves({ runId: "42", conclusion: "failure", npm404: true }, failedArgs);
    expect(r.err).toStartWith(`SPENT: v${VERSION}:`);
    expect(r.err).toContain("log was unread");
  });

  // The mutant for the log read itself: `--log-failed` swapped for a call the
  // fake answers with the conclusion, so the log carries no TLOG line.
  test("mutant: with the log read taken out the rc.1 case reads SPENT", () => {
    const hits = SOURCE.split('"--log-failed"').length - 1;
    expect(hits, "the log read must name --log-failed exactly once").toBe(1);
    const noLog = join(dir, "nolog", "release-wait.ts");
    mkdirSync(dirname(noLog), { recursive: true });
    writeFileSync(noLog, SOURCE.replace('"--log-failed"', '"--json", "conclusion"'));
    const plant = { runId: "42", conclusion: "failure", failedLog: TLOG_LOG, npm404: true };
    expect(runScript(SCRIPT, plant, failedArgs).err).toStartWith(`NOT_PUBLISHED: v${VERSION}:`);
    expect(runScript(noLog, plant, failedArgs).err).toStartWith(`SPENT: v${VERSION}:`);
  });

  test("NO_RUN: nothing registered for the tag", () => {
    const r = bothHalves({ runId: "" }, ["--version", VERSION, ...FAST]);
    expect(r.err).toStartWith(`NO_RUN: v${VERSION}:`);
    expect(r.err).toContain("Nothing is spent");
  });

  // The wiring of the tag: the fake has a run, but only for another tag. A
  // script that ignored --version, or spelled the tag differently, would find
  // the run and go on to read its conclusion.
  test("NO_RUN: a run exists only for another tag, so it is not this release's", () => {
    const r = bothHalves({ tag: "v9.9.9", runId: "42", conclusion: "failure" }, ["--version", VERSION, ...FAST]);
    expect(r.err).toStartWith("NO_RUN:");
    const calls = readFileSync(join(dir, "calls.log"), "utf-8");
    expect(calls).toContain(`--branch v${VERSION}`);
    expect(calls).toContain("--workflow release.yml");
  });

  test("NO_OUTCOME: the run exists and its conclusion cannot be read", () => {
    const r = bothHalves({ runId: "42", viewFails: true }, ["--version", VERSION, ...FAST]);
    expect(r.err).toStartWith(`NO_OUTCOME: v${VERSION}:`);
    expect(r.err).not.toContain("SPENT");
  });

  test("NO_OUTCOME: the run has not concluded", () => {
    const r = bothHalves({ runId: "42", conclusion: "" }, ["--version", VERSION, ...FAST]);
    expect(r.err).toStartWith("NO_OUTCOME:");
  });

  test("NOT_SERVED: the run succeeded and the registry does not serve the version", () => {
    const r = bothHalves({ runId: "42", conclusion: "success", npmServes: "" }, ["--version", VERSION, ...FAST]);
    expect(r.err).toStartWith(`NOT_SERVED: v${VERSION}:`);
  });

  // The wiring of the package name: the registry serves the version, but for
  // another package. A script that looked up the wrong name would read it as
  // published.
  test("NOT_SERVED: the registry serves this version only under another package name", () => {
    const r = bothHalves(
      { runId: "42", conclusion: "success", npmSpec: `otherpkg@${VERSION}`, npmServes: VERSION },
      ["--version", VERSION, ...FAST],
    );
    expect(r.err).toStartWith("NOT_SERVED:");
  });

  test("refuses a missing or malformed --version before asking anything", () => {
    for (const args of [[], ["--version"], ["--version", "1.2"], ["--version", "v1.2.3"]]) {
      const r = bothHalves({}, [...args, ...FAST]);
      expect(r.err).toContain("usage:");
    }
  });

  // A tool that cannot be started is not a refusal by that tool, and not a
  // crash either (review of #2202). bun is spawned by its absolute path, and
  // PATH holds only a directory with the fake npm in it, so `gh` is genuinely
  // absent rather than stubbed to fail.
  test("UNMEASURED: gh cannot be started, and the refusal says so instead of crashing", () => {
    const npmOnly = join(dir, "npm-only");
    mkdirSync(npmOnly, { recursive: true });
    writeFileSync(join(npmOnly, "npm"), "#!/bin/sh\nexit 1\n");
    chmodSync(join(npmOnly, "npm"), 0o755);
    const spawn = (path: string) => {
      const r = Bun.spawnSync([process.execPath, path, "--version", VERSION, ...FAST], {
        cwd: work, env: { HOME: process.env.HOME ?? "", PATH: npmOnly }, stdout: "pipe", stderr: "pipe",
      });
      return { code: r.exitCode, err: new TextDecoder().decode(r.stderr) };
    };
    const real = spawn(SCRIPT);
    expect(real.code, real.err).toBe(REFUSE_EXIT);
    expect(real.err).toContain("UNMEASURED");
    expect(real.err).toContain("could not run `gh`");
    expect(real.err, "an uncaught throw, not a refusal").not.toContain("    at ");
    expect(spawn(mutant).code, "the mutant refused too — the case did not observe the exit constant").toBe(0);
  });

  // #4375 review: a TLOG failure now asks npm, and npm not starting there is
  // an unread registry, so the reading stays SPENT; it is not UNMEASURED.
  test("SPENT: a TLOG failure with npm absent leaves the registry unread, not UNMEASURED", () => {
    const ghOnly = join(dir, "gh-only");
    mkdirSync(ghOnly, { recursive: true });
    writeFileSync(join(ghOnly, "gh"), readFileSync(join(bin, "gh"), "utf-8"));
    chmodSync(join(ghOnly, "gh"), 0o755);
    const r = Bun.spawnSync([process.execPath, SCRIPT, "--version", VERSION, ...FAST], {
      cwd: work, stdout: "pipe", stderr: "pipe",
      env: {
        HOME: process.env.HOME ?? "", PATH: ghOnly, FAKE_TAG: `v${VERSION}`, FAKE_RUN_ID: "42", FAKE_CONCLUSION: "failure",
        FAKE_WATCH_EXIT: "0", FAKE_LOG_TEXT: TLOG_LOG, FAKE_LOG: join(dir, "calls.log"),
      },
    });
    const err = new TextDecoder().decode(r.stderr);
    expect(r.exitCode, err).toBe(REFUSE_EXIT);
    expect(err).toStartWith(`SPENT: v${VERSION}:`);
  });

  // A typo naming an OLDER published release would otherwise read PUBLISHED
  // off that release's run and confirm a version nobody checked (review of
  // #2202). The planted run and registry answer for 1.3.0, so only the
  // package.json comparison can refuse it.
  test("refuses a --version that is not package.json's version, before asking GitHub", () => {
    const r = bothHalves(
      { tag: "v1.3.0", runId: "7", conclusion: "success", npmSpec: "fakepkg@1.3.0", npmServes: "1.3.0" },
      ["--version", "1.3.0", ...FAST],
    );
    expect(r.err).toContain("is not package.json's version (1.2.3)");
    expect(r.err).not.toContain("PUBLISHED");
  });

  test("refuses a malformed attempts or interval flag", () => {
    const r = bothHalves({}, ["--version", VERSION, "--run-attempts", "-1"]);
    expect(r.err).toContain("take a whole number");
  });
});
