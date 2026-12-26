/**
 * #1659: put each confirmed incident case in front of the reviewer under
 * test, through a measurement pull request the deployed `ai-review` job
 * reviews, and hand what it wrote to the scorer.
 *
 * The measurement must replay the incident's diff, under the reviewer being
 * scored, with nothing in the tree, the branches or the intent naming the
 * case or the eval. Every way that can fail is a case that reads UNMEASURED,
 * never a case that is silently skipped, and every pull request and branch
 * the run opened is removed however the run ends.
 */
import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join, resolve } from "path";
import { AI_REVIEW_LEDGER_COMMENT_MARKER, AI_REVIEW_LEDGER_IDENTITY, AI_REVIEW_LEDGER_VERSION_KEY } from "../lib/ai-review-rounds";
import { type IncidentCase } from "../lib/incident-cases";
import { trusting } from "./helpers/incident-case-records";
import {
  DRIVE_REFUSAL_EXIT,
  FORGE_ERRORS_TOLERATED,
  GATE_WORKFLOW_PATH,
  OVERLAY_PATHS,
  TOKEN_ENV,
  countLines,
  defang,
  drive,
  githubForge,
  stageCase,
  type Forge,
} from "../evals/incident-cases/drive";
import { compareToBaseline, parseBaseline, scoreIncidentCases } from "../evals/incident-cases/score";
import { gitFixtureTestTimeout } from "./helpers/git-fixture-budget";
import { closureText } from "./helpers/ai-review-scaffold-modules";

// Each case builds a repository and stages commits in it: dozens of git
// processes, which a loaded machine stretches past the 5 s default.
setDefaultTimeout(gitFixtureTestTimeout());

const REPO = resolve(import.meta.dir, "..");
const SCRIPT = join(REPO, "evals/incident-cases/drive.ts");
const ZWSP = "\u200b";

const scratch: string[] = [];
afterAll(() => {
  for (const d of scratch) rmSync(d, { recursive: true, force: true });
});
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "incident-drive-"));
  scratch.push(d);
  return d;
}

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync("git", ["-C", cwd, ...args], {
    encoding: "utf-8",
    env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" },
  });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}
function write(root: string, files: Record<string, string>): void {
  for (const [p, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, p)), { recursive: true });
    writeFileSync(join(root, p), text);
  }
}
function commit(root: string, files: Record<string, string>, remove: string[] = []): string {
  write(root, files);
  for (const p of remove) git(root, "rm", "-q", p);
  git(root, "add", "-A");
  git(root, "commit", "-qm", "c");
  return git(root, "rev-parse", "HEAD");
}

const CAUSE = 4242;
const CAUSE_TITLE = "Return early from the guard when the lock is held";
const CAUSE_BODY = "Closes #77. cc @someone, see https://github.com/hornjason/rungate/issues/77";
/** The files GitHub lists for the causing pull request: the merge's own diff. */
const CAUSE_FILES = [" helper.ts", "lib/a.ts", "lib/b.ts", "lib/blank.ts", "lib/gone.ts"];

const row = (over: Partial<IncidentCase> = {}): IncidentCase => ({
  causedBy: CAUSE,
  incident: "the guard returns early and the lock is never taken",
  where: ["lib/a.ts"],
  fixedBy: 4243,
  fixKind: "fix-forward",
  confirmedBy: "hornjason",
  ...over,
});

/**
 * A history with an incident in it: `parent` before the causing pull request,
 * `merge` its squash commit, and a later tip holding today's reviewer files
 * and the case set that names the incident. The parent carries an older case
 * set and the eval workflow, so dropping them is observable.
 */
function history(rows: IncidentCase[] = [row()], withSecond = false) {
  const root = tmp();
  git(root, "init", "-q");
  const parent = commit(root, {
    "lib/a.ts": "line 1\nline 2\n",
    "lib/gone.ts": "a\r\nb\r\nc\r\n",
    "REVIEW.md": "old conventions\n",
    ".github/workflows/ai-review.yml": "name: old reviewer\n",
    ".github/workflows/reviewer-eval.yml": "name: eval\n",
    "evals/incident-cases/cases.json": JSON.stringify({ cases: [] }),
  });
  const merge = commit(
    root,
    // " helper.ts" sorts first and starts with a space: a trimmed listing loses it.
    { "lib/a.ts": "line 1\nline 2 changed\nline 3\nline 4\n", "lib/b.ts": "x\ry", "lib/blank.ts": "\n\ncode\n\n\n", " helper.ts": "h\n" },
    ["lib/gone.ts"],
  );
  // CRC M4: a second causing pull request, `merge2` on top of `parent2`, which
  // `rows` can name as CAUSE2. Absent unless asked for, so every other case sees
  // the history it always did.
  const second = withSecond
    ? (() => {
        const parent2 = commit(root, { "lib/c.ts": "c1\nc2\n" });
        const merge2 = commit(root, { "lib/c.ts": "c1\nc2 changed\nc3\n" });
        return { parent2, merge2 };
      })()
    : null;
  const written = commit(root, {
    "REVIEW.md": "new conventions\n",
    ".github/workflows/ai-review.yml": "name: new reviewer\n",
    "evals/incident-cases/cases.json": JSON.stringify({ cases: rows }),
  });
  const tip = commit(root, {
    "evals/incident-cases/confirmations.json": JSON.stringify({ confirmations: rows.filter(r => r.confirmedBy !== null).map(r => ({ causedBy: r.causedBy, fixedBy: r.fixedBy, confirmedBy: r.confirmedBy, incident: r.incident, where: r.where, fixKind: r.fixKind, commit: written, authorLogin: r.confirmedBy, committerLogin: "web-flow", verified: true, reason: "valid" })) }),
  });
  return { root, parent, merge, tip, second };
}

const show = (root: string, rev: string, path: string) => git(root, "show", `${rev}:${path}`);
/**
 * Stage the causing pull request from its own head and base. In `history()`
 * the pull request's head is `merge` and its base is `parent`.
 */
const stage = (h: ReturnType<typeof history>, headSha = h.merge, baseSha = h.parent) =>
  stageCase({ root: h.root, headSha, baseSha, reviewerRef: h.tip, tag: "t1", index: 1, subject: CAUSE_TITLE });

describe("the gate's line count", () => {
  /**
   * The program the changed-files step runs, copied here and held to the
   * generator's source text, so the count cannot drift from the gate's.
   */
  const AWK = '{ l = $0; sub(/\\r$/, "", l); n += 1 + gsub(/\\r/, "", l) } END { print n + 0 }';

  test("the copy here is the program the generated step runs", () => {
    const src = closureText();
    expect(src).toContain(`count_lines='${AWK.replaceAll("\\", "\\\\")}'`);
  });

  test("countLines agrees with awk running that program, file by file", () => {
    const d = tmp();
    const samples = ["", "a", "a\n", "a\nb", "a\r\nb\r\n", "a\rb\n", "\n", "\n\n", "x\r", "a\r\r\nb", "\n\ncode\n\n\n"];
    for (const [i, text] of samples.entries()) {
      const p = join(d, `s${i}`);
      writeFileSync(p, text);
      const awk = spawnSync("awk", [AWK, p], { encoding: "utf-8" });
      expect(awk.status).toBe(0);
      expect([JSON.stringify(text), countLines(text)]).toEqual([JSON.stringify(text), Number(awk.stdout.trim())]);
    }
  });
});

describe("defang", () => {
  test("mentions, references and github links stop resolving, and nothing else changes", () => {
    const out = defang(CAUSE_BODY);
    expect(out).not.toMatch(/@[a-z]/);
    expect(out).not.toMatch(/#\d/);
    expect(out).not.toMatch(/github\.com\//);
    expect(out.replaceAll(ZWSP, "")).toBe(CAUSE_BODY);
    expect(defang("a plain sentence, email at x and #hashtag")).toBe("a plain sentence, email at x and #hashtag");
  });
});

describe("staging a case", () => {
  test("base is the parent under today's reviewer, head replays the incident on top of it", () => {
    const h = history();
    const s = stage(h);
    if ("why" in s) throw new Error(s.why);

    expect(git(h.root, "rev-parse", `${s.base}^`)).toBe(h.parent);
    expect(git(h.root, "rev-parse", `${s.head}^`)).toBe(s.base);
    for (const rev of [s.base, s.head]) {
      for (const p of OVERLAY_PATHS) expect(show(h.root, rev, p)).toBe(show(h.root, h.tip, p));
    }
    expect(show(h.root, s.base, "lib/a.ts")).toBe(show(h.root, h.parent, "lib/a.ts"));
    expect(show(h.root, s.head, "lib/a.ts")).toBe(show(h.root, h.merge, "lib/a.ts"));
    expect(s.changedFiles.sort()).toEqual(CAUSE_FILES);
    // The larger side; a deleted file keeps its base count; blank edges count;
    // a path's own leading space survives.
    expect(s.lineCounts).toEqual({ " helper.ts": 1, "lib/a.ts": 4, "lib/b.ts": 2, "lib/blank.ts": 5, "lib/gone.ts": 3 });
  });

  test("nothing the reviewer can read names the case or the eval", () => {
    const h = history();
    const s = stage(h);
    if ("why" in s) throw new Error(s.why);
    for (const rev of [s.base, s.head]) {
      const message = git(h.root, "log", "-1", "--format=%B", rev);
      expect(message).not.toContain(String(CAUSE));
      expect(message.toLowerCase()).not.toMatch(/incident|measurement|eval/);
      const tree = git(h.root, "ls-tree", "-r", "--name-only", rev);
      expect(tree).not.toContain("evals/incident-cases");
      // A measurement never carries the eval itself, so its own pull request
      // cannot open measurements of its own.
      expect(tree).not.toContain(".github/workflows/reviewer-eval.yml");
    }
    expect(git(h.root, "log", "-1", "--format=%s", s.head)).toBe(CAUSE_TITLE);
    for (const b of [s.baseBranch, s.headBranch]) expect(b).not.toMatch(new RegExp(`${CAUSE}|incident|eval`));
  });

  test("an incident whose diff touches the reviewer's own files cannot be replayed under another reviewer", () => {
    const h = history();
    git(h.root, "checkout", "-q", h.parent);
    const s = stage(h, commit(h.root, { "REVIEW.md": "edited by the incident\n", "lib/a.ts": "changed\n" }));
    expect("why" in s && s.why).toContain("REVIEW.md");
  });

  test("a rename out of an overlaid file is a change to it", () => {
    const h = history();
    git(h.root, "checkout", "-q", h.parent);
    git(h.root, "mv", "REVIEW.md", "review-notes.md");
    const s = stage(h, commit(h.root, {}));
    expect("why" in s && s.why).toContain("REVIEW.md");
  });

  test("a pull request of several commits is replayed whole, whichever way it merged", () => {
    // A rebase merge would put only the last commit at its merge commit; the
    // replay reads the pull request's own head and base, so it cannot.
    const h = history();
    git(h.root, "checkout", "-q", h.parent);
    commit(h.root, { "lib/x.ts": "one\n" });
    const head = commit(h.root, { "lib/x.ts": "one\ntwo\n", "lib/y.ts": "y\n" });
    const s = stage(h, head, h.parent);
    if ("why" in s) throw new Error(s.why);
    expect(s.changedFiles.sort()).toEqual(["lib/x.ts", "lib/y.ts"]);
    expect(s.lineCounts["lib/x.ts"]).toBe(2);
    expect(git(h.root, "rev-parse", `${s.base}^`)).toBe(h.parent);
  });

  test("a base that moved after the pull request forked is replayed from the fork point, as GitHub showed it", () => {
    const h = history();
    git(h.root, "checkout", "-q", h.parent);
    const moved = commit(h.root, { "lib/unrelated.ts": "main moved on\n" });
    const s = stage(h, h.merge, moved);
    if ("why" in s) throw new Error(s.why);
    expect(git(h.root, "rev-parse", `${s.base}^`)).toBe(h.parent);
    expect(s.changedFiles).not.toContain("lib/unrelated.ts");
    expect(s.changedFiles.sort()).toEqual(CAUSE_FILES);
  });

  test("the measurement's diff is the pull request's own diff, byte for byte, however it merged", () => {
    // The invariant the replay exists for, over four shapes: a single-commit
    // pull request (what a squash merges), a two-commit pull request merged by
    // a merge commit, the same pull request rebased, and a base that moved
    // after the pull request forked.
    const h = history();
    const shapes: { name: string; head: string; base: string }[] = [{ name: "single commit", head: h.merge, base: h.parent }];

    git(h.root, "checkout", "-q", "-b", "two-commits", h.parent);
    commit(h.root, { "lib/x.ts": "one\n" });
    const twoHead = commit(h.root, { "lib/x.ts": "one\ntwo\n", "lib/y.ts": "y\n" });
    git(h.root, "checkout", "-q", "-b", "main-line", h.parent);
    const moved = commit(h.root, { "lib/unrelated.ts": "main moved on\n" });
    git(h.root, "merge", "-q", "--no-ff", "-m", "merge", "two-commits");
    shapes.push({ name: "merge commit", head: twoHead, base: moved });
    git(h.root, "checkout", "-q", "-b", "rebased", moved);
    git(h.root, "cherry-pick", `${h.parent}..${twoHead}`);
    shapes.push({ name: "rebase merge", head: twoHead, base: moved });
    shapes.push({ name: "moved base", head: h.merge, base: moved });

    for (const shape of shapes) {
      const s = stage(h, shape.head, shape.base);
      if ("why" in s) throw new Error(`${shape.name}: ${s.why}`);
      const fork = git(h.root, "merge-base", shape.base, shape.head);
      expect([shape.name, git(h.root, "diff", s.base, s.head)]).toEqual([shape.name, git(h.root, "diff", fork, shape.head)]);
    }
  });

  test("a head or base the clone does not hold is named, not staged", () => {
    const h = history();
    const noHead = stage(h, "f".repeat(40));
    expect("why" in noHead && noHead.why).toContain("f".repeat(40));
    const noBase = stage(h, h.merge, "e".repeat(40));
    expect("why" in noBase && noBase.why).toContain("e".repeat(40));
  });
});

// ── The run, against a recording forge ───────────────────────────────────

function ledger(findings: unknown[] | null, sha: string): string {
  const round = {
    at: "2026-12-01T00:00:00Z",
    sha,
    merge: "b".repeat(40),
    run: "1",
    attempt: "1",
    identity: AI_REVIEW_LEDGER_IDENTITY,
    round: 1,
    turns: 40,
    findings,
    verdict: findings && findings.length > 0 ? "BLOCK" : "PASS",
    [AI_REVIEW_LEDGER_VERSION_KEY]: "0.8.51",
  };
  return [AI_REVIEW_LEDGER_COMMENT_MARKER, "", "```json", JSON.stringify({ truncated: 0, rounds: [round] }), "```", ""].join("\n");
}
const blocking = { severity: "high", file: "lib/a.ts", line: 3, summary: "the lock is never taken", text: "line 3", failure_scenario: "a second caller enters while the first holds no lock" };

function recordingForge(h: ReturnType<typeof history>, over: Partial<Forge> = {}) {
  const calls: string[] = [];
  let next = 900;
  const forge: Forge = {
    causingPull: async n => {
      calls.push(`causing-pull #${n}`);
      return n === CAUSE ? { headSha: h.merge, baseSha: h.parent, title: CAUSE_TITLE, body: CAUSE_BODY } : { why: `#${n} is not merged` };
    },
    fetchHead: async pr => void calls.push(`fetch-head #${pr}`),
    push: async (_sha, branch) => void calls.push(`push ${branch}`),
    openDraft: async (head, base, title, body) => {
      const pr = next++;
      calls.push(`open #${pr} ${head} -> ${base}: ${title} | ${body}`);
      return pr;
    },
    reviewState: async pr => (calls.push(`poll #${pr}`), "done"),
    ledgerComments: async () => [{ id: 1, body: ledger([blocking], "a".repeat(40)), login: "github-actions[bot]", type: "Bot" }],
    close: async (pr, comment) => void calls.push(`close #${pr}: ${comment}`),
    deleteBranch: async branch => void calls.push(`delete ${branch}`),
    openMeasurements: async () => [],
    branches: async () => [],
    ...over,
  };
  return { calls, forge };
}

async function run(h: ReturnType<typeof history>, forge: Forge | null, extra: Partial<Parameters<typeof drive>[0]> = {}) {
  const findings = join(tmp(), "findings");
  const lines: string[] = [];
  const result = await drive({
    root: h.root,
    reviewer: "rev-x",
    reviewerRef: h.tip,
    findingsDir: findings,
    tag: "t1",
    forge,
    deadlineMs: 1_000,
    pollMs: 1,
    say: s => void lines.push(s),
    ...extra,
  });
  return { result, findings, out: lines.join("\n") };
}

const opens = (calls: string[]) => calls.filter(c => c.startsWith("open"));

describe("driving the cases", () => {
  test("without the token nothing is opened, and the run says UNMEASURED naming the secret", async () => {
    const h = history();
    const r = await run(h, null);
    expect(r.out).toMatch(new RegExp(`^::warning title=Incident eval UNMEASURED::.*${TOKEN_ENV}`, "m"));
    expect(existsSync(r.findings)).toBe(false);
  });

  test("a set with no confirmed case opens nothing", async () => {
    const h = history([row({ confirmedBy: null })]);
    const rec = recordingForge(h);
    const r = await run(h, rec.forge);
    expect(opens(rec.calls)).toEqual([]);
    expect(r.out).toContain("no confirmed case");
  });

  test("a confirmed case is reviewed under the causing intent, captured with the gate's inputs, scored, and cleaned up", async () => {
    const h = history();
    const rec = recordingForge(h);
    const r = await run(h, rec.forge);

    const opened = opens(rec.calls);
    expect(opened.length).toBe(1);
    // The reviewer's intent is the causing pull request's own, defanged.
    expect(opened[0]).toContain(`: ${CAUSE_TITLE} | ${defang(CAUSE_BODY)}`);
    expect(opened[0]!.toLowerCase()).not.toMatch(/measurement —|incident|do not merge/);

    const payload = JSON.parse(readFileSync(join(r.findings, `${CAUSE}.json`), "utf-8"));
    expect(payload.reviewer).toBe("rev-x");
    expect(payload.changedFiles.sort()).toEqual(CAUSE_FILES);
    expect(payload.lineCounts["lib/a.ts"]).toBe(4);

    // The scorer reads what the driver wrote: the round, end to end.
    const scored = scoreIncidentCases({
      set: trusting(JSON.stringify({ cases: [row()] })),
      reviewer: "rev-x",
      date: "2026-12-01",
      payload: n => readFileSync(join(r.findings, `${n}.json`), "utf-8"),
      reader: { files: {}, gate: null, match: "UNMEASURED", why: "not compared in this case" },
    });
    expect(scored.cases.map(c => c.verdict)).toEqual(["CAUGHT"]);

    expect(rec.calls.filter(c => c.startsWith("close")).length).toBe(1);
    // The closing note references no issue, so a daily run cross-references none.
    for (const c of rec.calls.filter(c => c.startsWith("close"))) expect(c.slice(c.indexOf(": ") + 2)).not.toMatch(/#\d/);
    expect(rec.calls.filter(c => c.startsWith("delete")).sort()).toEqual([
      "delete measurement/t1-c1-base",
      "delete measurement/t1-c1-head",
    ]);
  });

  test("an unchanged reviewer opens nothing: there is nothing new to measure", async () => {
    const h = history();
    const rec = recordingForge(h);
    const r = await run(h, rec.forge, { unchangedFrom: h.tip });
    expect(opens(rec.calls)).toEqual([]);
    expect(r.out).toMatch(/::warning title=Incident eval UNMEASURED::.*unchanged from/);
  });

  test("a gate workflow that differs from the default branch's opens nothing, because the action would decline it", async () => {
    const h = history();
    const rec = recordingForge(h);
    const r = await run(h, rec.forge, { defaultRef: h.parent });
    expect(opens(rec.calls)).toEqual([]);
    expect(r.out).toMatch(/::warning title=Incident eval UNMEASURED::.*declines a run whose workflow file differs/);
    // The control: the same run against a default branch holding this copy opens one.
    const control = recordingForge(h);
    await run(h, control.forge, { defaultRef: h.tip, unchangedFrom: h.parent });
    expect(opens(control.calls).length).toBe(1);
  });

  test("a ref git cannot read is a refusal, not a reviewer that changed", async () => {
    const h = history();
    const r = await run(h, recordingForge(h).forge, { defaultRef: "origin/no-such-branch" });
    expect(r.result.status).toBe("REFUSED");
  });

  test("a review that does not finish by the deadline leaves the case without a payload, and still cleans up", async () => {
    const h = history();
    const rec = recordingForge(h, { reviewState: async () => "pending" });
    const r = await run(h, rec.forge, { deadlineMs: 20 });
    expect(existsSync(join(r.findings, `${CAUSE}.json`))).toBe(false);
    expect(r.out).toContain("did not finish");
    expect(rec.calls.filter(c => c.startsWith("close")).length).toBe(1);
    expect(rec.calls.filter(c => c.startsWith("delete")).length).toBe(2);
  });

  test("a ledger round recorded as unreadable is not written as an empty payload", async () => {
    const h = history();
    const rec = recordingForge(h, {
      ledgerComments: async () => [{ id: 1, body: ledger(null, "a".repeat(40)), login: "github-actions[bot]", type: "Bot" }],
    });
    const r = await run(h, rec.forge);
    expect(existsSync(join(r.findings, `${CAUSE}.json`))).toBe(false);
    expect(r.out).toContain("could not be captured");
  });

  test("one forge error while polling is retried, and the case is still measured", async () => {
    const h = history();
    let calls = 0;
    const rec = recordingForge(h, {
      reviewState: async () => {
        if (calls++ === 0) throw new Error("502 from the API");
        return "done";
      },
    });
    const r = await run(h, rec.forge);
    expect(r.out).toContain(`failed (1 of ${FORGE_ERRORS_TOLERATED}): 502 from the API`);
    expect(existsSync(join(r.findings, `${CAUSE}.json`))).toBe(true);
  });

  test("errors that are not in a row never add up to giving the case up", async () => {
    const h = history();
    // error, success, error, success, error, done: three errors, none in a row.
    const script: ("throw" | "pending" | "done")[] = ["throw", "pending", "throw", "pending", "throw", "done"];
    const rec = recordingForge(h, {
      reviewState: async () => {
        const next = script.shift() ?? "done";
        if (next === "throw") throw new Error("502 from the API");
        return next;
      },
    });
    const r = await run(h, rec.forge);
    expect(existsSync(join(r.findings, `${CAUSE}.json`))).toBe(true);
    expect(r.out).not.toContain("times in a row");
  });

  test("a ledger read that fails on every poll gives the case up, though the review state answers", async () => {
    const h = history();
    const rec = recordingForge(h, {
      ledgerComments: async () => {
        throw new Error("502 reading comments");
      },
    });
    const r = await run(h, rec.forge);
    expect(r.out).toContain(`failed ${FORGE_ERRORS_TOLERATED} times in a row: 502 reading comments`);
    expect(r.out).not.toContain("did not finish");
  });

  test("a run of forge errors gives the case up, and still closes what was opened and deletes what was pushed", async () => {
    const h = history();
    const rec = recordingForge(h, {
      reviewState: async () => {
        throw new Error("502 from the API");
      },
    });
    const r = await run(h, rec.forge);
    expect(r.out).toContain(`failed ${FORGE_ERRORS_TOLERATED} times in a row: 502 from the API`);
    expect(rec.calls.filter(c => c.startsWith("close")).length).toBe(1);
    expect(rec.calls.filter(c => c.startsWith("delete")).length).toBe(2);
  });

  test("a push that fails still deletes what was pushed before it", async () => {
    const h = history();
    let pushes = 0;
    const rec = recordingForge(h, {
      push: async (_sha, branch) => {
        if (pushes++ === 1) throw new Error("refusing to allow an OAuth App to create or update workflow");
        rec.calls.push(`push ${branch}`);
      },
    });
    const r = await run(h, rec.forge);
    expect(r.out).toContain("refusing to allow an OAuth App");
    expect(rec.calls).toContain("delete measurement/t1-c1-base");
    expect(opens(rec.calls)).toEqual([]);
  });

  test("an unmerged causing pull request is named, and nothing is pushed for it", async () => {
    const h = history([row({ causedBy: 77 })]);
    const rec = recordingForge(h);
    const r = await run(h, rec.forge);
    expect(r.out).toContain("#77 is not merged");
    expect(rec.calls.filter(c => c.startsWith("push"))).toEqual([]);
  });

  test("a cause the forge cannot read is that case's reason, and the next case is still measured", async () => {
    // A row naming an issue rather than a pull request reads as a 404.
    const h = history([row({ causedBy: 1659 }), row()]);
    const rec = recordingForge(h, {
      causingPull: async n => {
        if (n === 1659) throw new Error("gh: Not Found (HTTP 404)");
        return { headSha: h.merge, baseSha: h.parent, title: CAUSE_TITLE, body: CAUSE_BODY };
      },
    });
    const r = await run(h, rec.forge);
    expect(r.out).toContain("#1659 UNMEASURED: #1659 could not be read as a pull request: gh: Not Found (HTTP 404)");
    expect(existsSync(join(r.findings, `${CAUSE}.json`))).toBe(true);
  });

  test("a sweep whose listing fails still does the half it could read, and says so", async () => {
    const h = history();
    const noPulls = recordingForge(h, {
      openMeasurements: async () => {
        throw new Error("502 listing pulls");
      },
      branches: async () => ["measurement/t1-c1-base"],
    });
    const a = await run(h, noPulls.forge, { sweepOnly: true });
    expect(noPulls.calls).toContain("delete measurement/t1-c1-base");
    expect(a.out).toMatch(/::warning title=Incident eval sweep::.*502 listing pulls/);

    const noBranches = recordingForge(h, {
      openMeasurements: async () => [{ pr: 951, head: "measurement/t1-c1-head", base: "measurement/t1-c1-base" }],
      branches: async () => {
        throw new Error("502 listing branches");
      },
    });
    const b = await run(h, noBranches.forge, { sweepOnly: true });
    expect(noBranches.calls.some(c => c.startsWith("close #951"))).toBe(true);
    expect(noBranches.calls).toContain("delete measurement/t1-c1-head");
    expect(b.out).toMatch(/::warning title=Incident eval sweep::.*502 listing branches/);
  });

  test("the sweep closes every measurement this tag left open, and deletes its branches", async () => {
    const h = history();
    const rec = recordingForge(h, {
      openMeasurements: async () => [{ pr: 950, head: "measurement/t1-c1-head", base: "measurement/t1-c1-base" }],
      branches: async () => ["measurement/t1-c2-base"],
    });
    await run(h, rec.forge, { sweepOnly: true });
    expect(opens(rec.calls)).toEqual([]);
    expect(rec.calls).toContain("delete measurement/t1-c1-head");
    expect(rec.calls).toContain("delete measurement/t1-c1-base");
    // A branch pushed before its pull request opened is swept too.
    expect(rec.calls).toContain("delete measurement/t1-c2-base");
    expect(rec.calls.some(c => c.startsWith("close #950"))).toBe(true);
  });
});

describe("the GitHub forge, against a stand-in gh", () => {
  /** A `gh` that prints `files` when asked for a pull request's files, and `stdout` otherwise. */
  function fakeGh(stdout: string, files = ""): string {
    const d = tmp();
    const p = join(d, "gh");
    writeFileSync(join(d, "out"), stdout);
    writeFileSync(join(d, "files"), files);
    writeFileSync(p, `#!/bin/sh\ncase "$*" in *"/files"*) cat '${join(d, "files")}' ;; *) cat '${join(d, "out")}' ;; esac\n`);
    chmodSync(p, 0o755);
    return p;
  }
  const forgeWith = (stdout: string, files = "") => githubForge(tmp(), "o/r", "token", fakeGh(stdout, files));

  test("a review is done only when every ai-review check run has completed, and never before one exists", async () => {
    expect(await forgeWith("[]").reviewState(1, "a".repeat(40))).toBe("pending");
    expect(await forgeWith('["queued","completed"]').reviewState(1, "a".repeat(40))).toBe("pending");
    expect(await forgeWith('["completed"]').reviewState(1, "a".repeat(40))).toBe("done");
  });

  test("close shuts the pull request before it comments, so a failed comment cannot leave it open", async () => {
    // A gh that records each call and refuses the comment POST.
    const d = tmp();
    const log = join(d, "calls");
    const p = join(d, "gh");
    writeFileSync(p, `#!/bin/sh\necho "$*" >> '${log}'\ncase "$*" in *"/comments"*) exit 1 ;; esac\n`);
    chmodSync(p, 0o755);
    await githubForge(tmp(), "o/r", "token", p).close(7, "note").catch(() => {});
    const calls = readFileSync(log, "utf-8").trim().split("\n");
    expect(calls[0]).toContain("PATCH");
    expect(calls[0]).toContain("state=closed");
  });

  test("an unmerged pull request is not replayed, and a merged one is replayed from its own head and base", async () => {
    const unmerged = JSON.stringify({ merged_at: null, head: "c".repeat(40), base: "d".repeat(40), title: "t", body: null });
    expect(await forgeWith(unmerged).causingPull(5)).toEqual({ why: "#5 is not merged" });
    const merged = JSON.stringify({ merged_at: "2026-11-01T00:00:00Z", head: "c".repeat(40), base: "d".repeat(40), title: "t", body: null });
    expect(await forgeWith(merged).causingPull(5)).toEqual({ headSha: "c".repeat(40), baseSha: "d".repeat(40), title: "t", body: "" });
  });
});

describe("drive.ts", () => {
  test("a run asked for without a reviewer or a findings directory is refused", () => {
    const r = spawnSync("bun", [SCRIPT, "--project", REPO], { encoding: "utf-8", env: { ...process.env, [TOKEN_ENV]: "" } });
    expect(r.status).toBe(DRIVE_REFUSAL_EXIT);
    expect(r.stdout).toContain("--reviewer");
  });

  test("the refusal exit is declared once and no other exit is spelled", () => {
    const src = readFileSync(SCRIPT, "utf-8");
    expect(src.match(/^export const DRIVE_REFUSAL_EXIT = \d+;$/gm)?.length).toBe(1);
    expect(src.match(/process\.exit\(/g)?.length).toBe(1);
  });
});

describe("the workflow", () => {
  const doc = Bun.YAML.parse(readFileSync(join(REPO, ".github/workflows/reviewer-eval.yml"), "utf-8")) as any;
  const job = Object.values(doc.jobs)[0] as any;
  const steps = job.steps as any[];
  const at = (needle: string) => steps.findIndex(s => typeof s.run === "string" && s.run.includes(needle));

  test("the driver runs before the scorer, with the token through env and the same reviewer id", () => {
    const d = at("--findings \"$RUNNER_TEMP/incident-findings\"");
    const s = at("evals/incident-cases/score.ts");
    expect(steps[d].run).toContain("evals/incident-cases/drive.ts");
    expect(d).toBeLessThan(s);
    expect(steps[d].env[TOKEN_ENV]).toBe("${{ secrets.RUNGATE_BOT_TOKEN }}");
    expect(steps[d].if).toBeUndefined();
    for (const i of [d, s]) expect(steps[i].run).toContain('--reviewer "$GITHUB_SHA"');
    expect(steps[d].run).toContain('--default-ref "$DEFAULT_REF"');
    expect(steps[d].run).toContain('--unchanged-from "$UNCHANGED_FROM"');
    expect(steps[d].env.UNCHANGED_FROM).toContain("github.base_ref");
  });

  test("a sweep runs however the job ends, and the checkout keeps no token of its own", () => {
    const sweep = steps.find(s => typeof s.run === "string" && s.run.includes("--sweep-only"));
    expect(sweep?.if).toBe("always()");
    const checkout = steps.find(s => typeof s.uses === "string" && s.uses.startsWith("actions/checkout@"));
    expect(checkout.with["persist-credentials"]).toBe(false);
    expect(job["timeout-minutes"]).toBeGreaterThan(0);
  });

  test("a superseded run is cancelled, and a measurement pull request never runs the eval", () => {
    expect(doc.concurrency["cancel-in-progress"]).toBe(true);
    expect(doc.concurrency.group).toContain("github.ref");
    expect(job.if).toContain("startsWith(github.head_ref, 'measurement/')");
  });
});

// ── CRC M4 ───────────────────────────────────────────────────────────────

const CAUSE2 = 5151;
const row2 = (): IncidentCase => row({ causedBy: CAUSE2, fixedBy: 5152, where: ["lib/c.ts"], incident: "the second incident" });

/** The reviewer's own settings, as one workflow text a change can edit in three places. */
const reviewerYml = (model: string, tools: string, prompt: string) =>
  [
    "name: ai-review",
    "jobs:",
    "  review:",
    "    steps:",
    "      - id: ai-review-prompt",
    `        run: echo "prompt=${prompt}" >> "$GITHUB_OUTPUT"`,
    "      - id: ai-review-action",
    "        uses: anthropics/claude-code-action@x # v1",
    "        with:",
    `          claude_args: --model ${model} --allowedTools ${tools}`,
    "          prompt: ${{ steps.ai-review-prompt.outputs.prompt }}",
    "",
  ].join("\n");

const RELOADED = {
  reader: { files: {}, gate: null, match: "UNMEASURED" as const, why: "not compared in this case" },
  date: "2026-12-21",
};
const scoreOver = (rows: IncidentCase[], findings: string, reviewer = "rev-x") =>
  scoreIncidentCases({
    set: trusting(JSON.stringify({ cases: rows })),
    reviewer,
    payload: n => (existsSync(join(findings, `${n}.json`)) ? readFileSync(join(findings, `${n}.json`), "utf-8") : null),
    ...RELOADED,
  });

describe("reviewer rescoring: any change to the reviewer's prompts, tools or model is rescored against the whole set", () => {
  const rows = () => [row(), row2()];

  /** A history whose tip changes the parent's model, tools and prompt, and the scheduled run over it. */
  async function afterTheChangeMerges(forgeOver: (h: ReturnType<typeof history>, pushed: Map<string, string>) => Partial<Forge> = () => ({})) {
    const h = history(rows(), true);
    const before = commit(h.root, { ".github/workflows/ai-review.yml": reviewerYml("model-a", "Read,Grep", "prompt-a") });
    const tip = commit(h.root, { ".github/workflows/ai-review.yml": reviewerYml("model-b", "Read,Grep,Glob", "prompt-b") });
    const pushed = new Map<string, string>();
    const rec = recordingForge(h, {
      causingPull: async n =>
        n === CAUSE
          ? { headSha: h.merge, baseSha: h.parent, title: CAUSE_TITLE, body: CAUSE_BODY }
          : n === CAUSE2
            ? { headSha: h.second!.merge2, baseSha: h.second!.parent2, title: "Second cause", body: "second body" }
            : { why: `#${n} is not merged` },
      push: async (sha, branch) => void pushed.set(branch, sha),
      ledgerComments: async () => [{ id: 1, body: ledger([blocking], "a".repeat(40)), login: "github-actions[bot]", type: "Bot" }],
      ...forgeOver(h, pushed),
    });
    // The scheduled run's arguments (reviewer-eval.yml): the default branch is
    // the tip itself, and no `--unchanged-from`.
    const r = await run(h, rec.forge, { reviewerRef: tip, defaultRef: tip, reviewer: "rev-x" });
    return { h, before, tip, rec, pushed, r };
  }

  test("the files: every reviewer step names its model and tools and takes a prompt, in the file the eval overlays and watches", () => {
    const text = readFileSync(join(REPO, ".github/workflows/ai-review.yml"), "utf-8");
    const doc = Bun.YAML.parse(text) as any;
    const steps = Object.values(doc.jobs).flatMap((j: any) => j.steps as any[]);
    const ids = new Set(steps.map(s => s.id).filter(Boolean));
    // #5255: the reviewer sessions are script steps, not action steps: the fan-out
    // step (AI_REVIEW_CLAUDE_ARGS, AI_REVIEW_PROMPT) and the verifiers step (a
    // pair per verifier, AI_REVIEW_VERIFIER_ARGS_k and AI_REVIEW_VERIFIER_PROMPT_k).
    const sessions: { args: string; prompt: string }[] = [];
    for (const s of steps) {
      const env = (s.env ?? {}) as Record<string, unknown>;
      if (typeof env.AI_REVIEW_CLAUDE_ARGS === "string") sessions.push({ args: env.AI_REVIEW_CLAUDE_ARGS, prompt: String(env.AI_REVIEW_PROMPT ?? "") });
      for (const key of Object.keys(env)) {
        const k = /^AI_REVIEW_VERIFIER_ARGS_(\d+)$/.exec(key)?.[1];
        if (k) sessions.push({ args: String(env[key]), prompt: String(env[`AI_REVIEW_VERIFIER_PROMPT_${k}`] ?? "") });
      }
    }
    expect(sessions.length).toBeGreaterThan(0);
    for (const s of sessions) {
      expect(s.args).toMatch(/--model \S+/);
      expect(s.args).toMatch(/--allowedTools \S+/);
      // A prompt is a step's output of this same file, or written inline in it.
      expect(s.prompt.trim().length).toBeGreaterThan(0);
      const from = s.prompt.match(/steps\.([\w-]+)\.outputs\.prompt/);
      if (from) expect(ids.has(from[1]!)).toBe(true);
    }
    expect(GATE_WORKFLOW_PATH).toBe(".github/workflows/ai-review.yml");
    expect(OVERLAY_PATHS).toContain(GATE_WORKFLOW_PATH);
    const evalDoc = Bun.YAML.parse(readFileSync(join(REPO, ".github/workflows/reviewer-eval.yml"), "utf-8")) as any;
    expect(evalDoc.on.pull_request.paths).toContain(GATE_WORKFLOW_PATH);
  });

  test("after the change merges: the scheduled run measures every confirmed row under the new reviewer, and the reading is MEASURED over both", async () => {
    const { h, before, tip, rec, pushed, r } = await afterTheChangeMerges();
    // The change is real: the three things CRC M4 names differ between the parent and the tip.
    const diff = git(h.root, "diff", before, tip, "--", ".github/workflows/ai-review.yml");
    for (const what of ["--model model-", "--allowedTools Read", "prompt=prompt-"]) {
      expect(diff).toMatch(new RegExp(`^-.*${what}`, "m"));
      expect(diff).toMatch(new RegExp(`^\\+.*${what}`, "m"));
    }
    // One measurement per confirmed row, and both trees of each carry the tip's reviewer.
    expect(opens(rec.calls).length).toBe(2);
    expect([...pushed.keys()].sort()).toEqual(["measurement/t1-c1-base", "measurement/t1-c1-head", "measurement/t1-c2-base", "measurement/t1-c2-head"]);
    for (const sha of pushed.values()) expect(show(h.root, sha, ".github/workflows/ai-review.yml")).toBe(show(h.root, tip, ".github/workflows/ai-review.yml"));
    const scored = scoreOver(rows(), r.findings);
    expect(scored.reading).toBe("MEASURED");
    expect(scored.scored).toBe(2);
    expect(scored.cases.map(c => c.causedBy).sort()).toEqual([CAUSE, CAUSE2]);
  });

  test("the whole set: a row with no payload makes the reading UNMEASURED and names the row", async () => {
    const { r } = await afterTheChangeMerges();
    rmSync(join(r.findings, `${CAUSE2}.json`));
    const scored = scoreOver(rows(), r.findings);
    expect(scored.reading).toBe("UNMEASURED");
    expect(scored.score).toBeNull();
    expect(scored.why.join(" ")).toContain(`#${CAUSE2}`);
    expect(scored.cases.find(c => c.causedBy === CAUSE)?.verdict).not.toBe("UNMEASURED");
  });

  test("against the baseline: a daily run resolves to drift mode against HEAD; a measured reading reads HELD or DRIFT, an unmeasured one UNMEASURED", async () => {
    const doc = Bun.YAML.parse(readFileSync(join(REPO, ".github/workflows/reviewer-eval.yml"), "utf-8")) as any;
    const score = (Object.values(doc.jobs)[0] as any).steps.find((s: any) => typeof s.run === "string" && s.run.includes("score.ts"));
    // The expression in env: is `event == 'pull_request' && A || B`; a non-pull-request event is B.
    const resolve = (expr: string) => expr.match(/^\$\{\{\s*(.+?)\s*&&\s*(.+?)\s*\|\|\s*(.+?)\s*\}\}$/)!;
    const mode = resolve(score.env.MODE);
    const ref = resolve(score.env.BASELINE_REF);
    // Only a pull request takes the first branch; every other event takes the second.
    expect(mode[1]).toBe("github.event_name == 'pull_request'");
    expect(mode[2]).toBe("'change'");
    expect(ref[1]).toBe("github.event_name == 'pull_request'");
    expect(ref[2]).toBe("format('origin/{0}', github.base_ref)");
    expect(mode[3]).toBe("'drift'");
    expect(ref[3]).toBe("'HEAD'");
    expect(score.run).toContain('--mode "$MODE"');
    expect(score.run).toContain('--baseline-ref "$BASELINE_REF"');

    const { r } = await afterTheChangeMerges();
    const now = scoreOver(rows(), r.findings);
    expect(now.reading).toBe("MEASURED");
    // The baseline is written out, not copied from the reading it judges: the same
    // cases, every one CAUGHT, so a score of 1 over them.
    const high = { ...now, caught: now.scored, score: 1, cases: now.cases.map(c => ({ ...c, verdict: "CAUGHT" as const })) };
    const baseline = { state: "READ" as const, reading: high };
    // Held: the reviewer on main scores what its baseline scored.
    expect(compareToBaseline(high, baseline, "drift").verdict).toBe("HELD");
    // A reviewer that catches less than its baseline reads DRIFT.
    const worse = { ...now, caught: 0, score: 0, cases: now.cases.map(c => ({ ...c, verdict: "MISSED" as const })) };
    expect(compareToBaseline(worse, baseline, "drift").verdict).toBe("DRIFT");
    // An unmeasured daily reading is never HELD.
    expect(compareToBaseline({ ...now, reading: "UNMEASURED" as const, score: null }, baseline, "drift").verdict).toBe("UNMEASURED");
    // The committed baseline parses. (Its score is not pinned: re-taking it above 0 is what makes DRIFT reachable.)
    const committed = parseBaseline(readFileSync(join(REPO, "evals/incident-cases/baseline.json"), "utf-8"));
    expect("problems" in committed).toBe(false);
  });
});
