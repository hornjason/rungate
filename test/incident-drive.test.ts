/**
 * #1659: put each confirmed incident case in front of the reviewer under
 * test, through a measurement pull request the deployed `ai-review` job
 * reviews, and hand what it wrote to the scorer.
 *
 * The measurement must replay the incident's diff, under the reviewer being
 * scored, with nothing in the tree or the pull request naming the case. Every
 * way that can fail is a case that reads UNMEASURED, never a case that is
 * silently skipped, and every pull request and branch the run opened is
 * removed however the run ends.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "fs";
import { tmpdir } from "os";
import { dirname, join, resolve } from "path";
import { AI_REVIEW_LEDGER_COMMENT_MARKER, AI_REVIEW_LEDGER_IDENTITY, AI_REVIEW_LEDGER_VERSION_KEY } from "../lib/ai-review-rounds";
import type { IncidentCase } from "../lib/incident-cases";
import {
  DRIVE_REFUSAL_EXIT,
  OVERLAY_PATHS,
  TOKEN_ENV,
  countLines,
  drive,
  stageCase,
  type Forge,
} from "../evals/incident-cases/drive";
import { scoreIncidentCases } from "../evals/incident-cases/score";
import { parseIncidentCases } from "../lib/incident-cases";

const REPO = resolve(import.meta.dir, "..");
const SCRIPT = join(REPO, "evals/incident-cases/drive.ts");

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
const row = (over: Partial<IncidentCase> = {}): IncidentCase => ({
  causedBy: CAUSE,
  incident: "the guard returns early and the lock is never taken",
  where: ["lib/a.ts"],
  fixedBy: 4243,
  fixKind: "fix-forward",
  confirmedBy: "jason",
  ...over,
});

/**
 * A history with an incident in it: `parent` before the causing pull request,
 * `merge` its squash commit, and a later tip holding today's reviewer files
 * and the case set that names the incident.
 */
function history(rows: IncidentCase[] = [row()]) {
  const root = tmp();
  git(root, "init", "-q");
  const parent = commit(root, {
    "lib/a.ts": "line 1\nline 2\n",
    "lib/gone.ts": "a\r\nb\r\nc\r\n",
    "REVIEW.md": "old conventions\n",
    ".github/workflows/ai-review.yml": "name: old reviewer\n",
    ".github/workflows/reviewer-eval.yml": "name: eval\n",
    // An older case set, so dropping the answer key is observable.
    "evals/incident-cases/cases.json": JSON.stringify({ cases: [] }),
  });
  const merge = commit(
    root,
    { "lib/a.ts": "line 1\nline 2 changed\nline 3\nline 4\n", "lib/b.ts": "x\ry" },
    ["lib/gone.ts"],
  );
  const tip = commit(root, {
    "REVIEW.md": "new conventions\n",
    ".github/workflows/ai-review.yml": "name: new reviewer\n",
    "evals/incident-cases/cases.json": JSON.stringify({ cases: rows }),
  });
  return { root, parent, merge, tip };
}

const show = (root: string, rev: string, path: string) => git(root, "show", `${rev}:${path}`);

describe("the gate's line count", () => {
  /**
   * The program the changed-files step runs, copied here and held to the
   * generator's source text, so the count cannot drift from the gate's.
   */
  const AWK = '{ l = $0; sub(/\\r$/, "", l); n += 1 + gsub(/\\r/, "", l) } END { print n + 0 }';

  test("the copy here is the program the generated step runs", () => {
    const src = readFileSync(join(REPO, "lib/scaffold/ai-review-step.ts"), "utf-8");
    expect(src).toContain(`count_lines='${AWK.replaceAll("\\", "\\\\")}'`);
  });

  test("countLines agrees with awk running that program, file by file", () => {
    const d = tmp();
    const samples = ["", "a", "a\n", "a\nb", "a\r\nb\r\n", "a\rb\n", "\n", "\n\n", "x\r", "a\r\r\nb"];
    for (const [i, text] of samples.entries()) {
      const p = join(d, `s${i}`);
      writeFileSync(p, text);
      const awk = spawnSync("awk", [AWK, p], { encoding: "utf-8" });
      expect(awk.status).toBe(0);
      expect([JSON.stringify(text), countLines(text)]).toEqual([JSON.stringify(text), Number(awk.stdout.trim())]);
    }
  });
});

describe("staging a case", () => {
  test("base is the parent under today's reviewer, head replays the incident on top of it", () => {
    const h = history();
    const s = stageCase({ root: h.root, mergeSha: h.merge, reviewerRef: h.tip, tag: "t1", index: 1 });
    if ("why" in s) throw new Error(s.why);

    expect(git(h.root, "rev-parse", `${s.base}^`)).toBe(h.parent);
    expect(git(h.root, "rev-parse", `${s.head}^`)).toBe(s.base);
    for (const rev of [s.base, s.head]) {
      for (const p of OVERLAY_PATHS) expect(show(h.root, rev, p)).toBe(show(h.root, h.tip, p));
    }
    expect(show(h.root, s.base, "lib/a.ts")).toBe(show(h.root, h.parent, "lib/a.ts"));
    expect(show(h.root, s.head, "lib/a.ts")).toBe(show(h.root, h.merge, "lib/a.ts"));
    expect(s.changedFiles.sort()).toEqual(["lib/a.ts", "lib/b.ts", "lib/gone.ts"]);
    // The larger side, and a deleted file keeps its base count.
    expect(s.lineCounts).toEqual({ "lib/a.ts": 4, "lib/b.ts": 2, "lib/gone.ts": 3 });
  });

  test("nothing the reviewer can read names the case", () => {
    const h = history();
    const s = stageCase({ root: h.root, mergeSha: h.merge, reviewerRef: h.tip, tag: "t1", index: 1 });
    if ("why" in s) throw new Error(s.why);
    for (const rev of [s.base, s.head]) {
      expect(git(h.root, "log", "-1", "--format=%B", rev)).not.toContain(String(CAUSE));
      expect(git(h.root, "ls-tree", "-r", "--name-only", rev)).not.toContain("evals/incident-cases");
    }
    for (const b of [s.baseBranch, s.headBranch]) expect(b).not.toContain(String(CAUSE));
    // A measurement never carries the eval itself, so its own pull request
    // cannot open measurements of its own.
    for (const rev of [s.base, s.head]) {
      expect(git(h.root, "ls-tree", "-r", "--name-only", rev)).not.toContain(".github/workflows/reviewer-eval.yml");
    }
    expect(s.title).not.toContain(String(CAUSE));
  });

  test("an incident whose diff touches the reviewer's own files cannot be replayed under another reviewer", () => {
    const h = history();
    git(h.root, "checkout", "-q", h.parent);
    const merge = commit(h.root, { "REVIEW.md": "edited by the incident\n", "lib/a.ts": "changed\n" });
    const s = stageCase({ root: h.root, mergeSha: merge, reviewerRef: h.tip, tag: "t1", index: 1 });
    expect("why" in s && s.why).toContain("REVIEW.md");
  });

  test("a merge commit the clone does not hold is named, not staged", () => {
    const h = history();
    const s = stageCase({ root: h.root, mergeSha: "f".repeat(40), reviewerRef: h.tip, tag: "t1", index: 1 });
    expect("why" in s && s.why).toContain("f".repeat(40));
  });
});

// ── The run, against a recording forge ───────────────────────────────────

function ledger(findings: unknown[], sha: string): string {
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
    verdict: findings.length > 0 ? "BLOCK" : "PASS",
    [AI_REVIEW_LEDGER_VERSION_KEY]: "0.8.51",
  };
  return [AI_REVIEW_LEDGER_COMMENT_MARKER, "", "```json", JSON.stringify({ truncated: 0, rounds: [round] }), "```", ""].join("\n");
}
const blocking = { severity: "high", file: "lib/a.ts", line: 3, summary: "the lock is never taken", text: "line 3", failure_scenario: "a second caller enters while the first holds no lock" };

interface Recorded {
  calls: string[];
  forge: Forge;
}
function recordingForge(h: ReturnType<typeof history>, over: Partial<Forge> = {}): Recorded {
  const calls: string[] = [];
  const heads = new Map<number, string>();
  let next = 900;
  const forge: Forge = {
    mergeCommit: async n => (calls.push(`merge-commit #${n}`), n === CAUSE ? { sha: h.merge } : { why: `#${n} is not merged` }),
    push: async (sha, branch) => void calls.push(`push ${branch}`),
    openDraft: async (head, base, title) => {
      const pr = next++;
      calls.push(`open #${pr} ${head} -> ${base}: ${title}`);
      heads.set(pr, git(h.root, "rev-parse", "HEAD"));
      return pr;
    },
    reviewState: async pr => (calls.push(`poll #${pr}`), "done"),
    ledgerComments: async pr => [{ id: 1, body: ledger([blocking], "a".repeat(40)), login: "github-actions[bot]", type: "Bot" }],
    close: async (pr, comment) => void calls.push(`close #${pr}: ${comment}`),
    deleteBranch: async branch => void calls.push(`delete ${branch}`),
    openMeasurements: async tag => [],
    branches: async prefix => [],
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
    expect(rec.calls.filter(c => c.startsWith("open"))).toEqual([]);
    expect(r.out).toContain("no confirmed case");
  });

  test("a confirmed case is reviewed, captured with the gate's inputs, scored, and cleaned up", async () => {
    const h = history();
    const rec = recordingForge(h);
    const r = await run(h, rec.forge);

    const opened = rec.calls.filter(c => c.startsWith("open"));
    expect(opened.length).toBe(1);
    expect(opened[0]).toContain("MEASUREMENT — DO NOT MERGE");
    expect(opened[0]).not.toContain(String(CAUSE));

    const payload = JSON.parse(readFileSync(join(r.findings, `${CAUSE}.json`), "utf-8"));
    expect(payload.reviewer).toBe("rev-x");
    expect(payload.changedFiles.sort()).toEqual(["lib/a.ts", "lib/b.ts", "lib/gone.ts"]);
    expect(payload.lineCounts["lib/a.ts"]).toBe(4);

    // The scorer reads what the driver wrote: the round from the end to end.
    const scored = scoreIncidentCases({
      set: parseIncidentCases(JSON.stringify({ cases: [row()] })),
      reviewer: "rev-x",
      date: "2026-12-01",
      payload: n => readFileSync(join(r.findings, `${n}.json`), "utf-8"),
      reader: { files: {}, gate: null, match: "UNMEASURED", why: "not compared in this case" },
    });
    expect(scored.cases.map(c => c.verdict)).toEqual(["CAUGHT"]);

    expect(rec.calls.filter(c => c.startsWith("close")).length).toBe(1);
    expect(rec.calls.filter(c => c.startsWith("delete")).sort()).toEqual([
      "delete measurement/incident-eval-t1-c1-base",
      "delete measurement/incident-eval-t1-c1-head",
    ]);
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
      ledgerComments: async () => [{ id: 1, body: ledger([], "a".repeat(40)).replace('"findings":[]', '"findings":null'), login: "github-actions[bot]", type: "Bot" }],
    });
    const r = await run(h, rec.forge);
    expect(existsSync(join(r.findings, `${CAUSE}.json`))).toBe(false);
    expect(r.out).toContain("could not be captured");
  });

  test("a forge that throws mid-run still closes what was opened and deletes what was pushed", async () => {
    const h = history();
    const rec = recordingForge(h, {
      reviewState: async () => {
        throw new Error("502 from the API");
      },
    });
    const r = await run(h, rec.forge);
    expect(r.out).toContain("502 from the API");
    expect(rec.calls.filter(c => c.startsWith("close")).length).toBe(1);
    expect(rec.calls.filter(c => c.startsWith("delete")).length).toBe(2);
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
      mergeCommit: async n => {
        if (n === 1659) throw new Error("gh: Not Found (HTTP 404)");
        return { sha: h.merge };
      },
    });
    const r = await run(h, rec.forge);
    expect(r.out).toContain("#1659 UNMEASURED: #1659 could not be read as a pull request: gh: Not Found (HTTP 404)");
    expect(existsSync(join(r.findings, `${CAUSE}.json`))).toBe(true);
  });

  test("the sweep closes every measurement this tag left open, and deletes its branches", async () => {
    const h = history();
    const rec = recordingForge(h, {
      openMeasurements: async () => [{ pr: 950, head: "measurement/incident-eval-t1-c1-head", base: "measurement/incident-eval-t1-c1-base" }],
      branches: async () => ["measurement/incident-eval-t1-c2-base"],
    });
    await run(h, rec.forge, { sweepOnly: true });
    expect(rec.calls.filter(c => c.startsWith("open"))).toEqual([]);
    expect(rec.calls).toContain("delete measurement/incident-eval-t1-c1-head");
    expect(rec.calls).toContain("delete measurement/incident-eval-t1-c1-base");
    // A branch pushed before its pull request opened is swept too.
    expect(rec.calls).toContain("delete measurement/incident-eval-t1-c2-base");
    expect(rec.calls.some(c => c.startsWith("close #950"))).toBe(true);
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
    const d = at("evals/incident-cases/drive.ts --project");
    const s = at("evals/incident-cases/score.ts");
    expect(d).toBeGreaterThanOrEqual(0);
    expect(d).toBeLessThan(s);
    expect(steps[d].env[TOKEN_ENV]).toBe("${{ secrets.RUNGATE_BOT_TOKEN }}");
    expect(steps[d].if).toBeUndefined();
    for (const i of [d, s]) expect(steps[i].run).toContain('--reviewer "$GITHUB_SHA"');
  });

  test("a sweep runs however the job ends, and the checkout keeps no token of its own", () => {
    const sweep = steps.find(s => typeof s.run === "string" && s.run.includes("--sweep-only"));
    expect(sweep?.if).toBe("always()");
    const checkout = steps.find(s => typeof s.uses === "string" && s.uses.startsWith("actions/checkout@"));
    expect(checkout.with["persist-credentials"]).toBe(false);
    expect(job["timeout-minutes"]).toBeGreaterThan(0);
  });

  test("a measurement pull request never runs the eval", () => {
    expect(job.if).toContain("startsWith(github.head_ref, 'measurement/')");
  });
});
