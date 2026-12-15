/**
 * #4422 — a ledger the writer packed is one the decide step can still write to.
 *
 * Covers CRC-N2 (CODE-REVIEW-CONVERGENCE-SPEC.md): a push that leaves the
 * pull request's diff unchanged is not reviewed again (#3585). It does not
 * complete CRC-N2.
 *
 * The decide step used to give up at a literal 65,000 bytes while the writer
 * kept packing bodies up to 65,536, so a ledger in that band made every
 * unchanged-diff push run in full. Now the decide step's ceiling is the
 * writer's own `AI_REVIEW_LEDGER_MAX_BODY`, and the writer leaves
 * `AI_REVIEW_LEDGER_UNCHANGED_HEADROOM` free.
 *
 *  - LH-1  a record that brings the comment to 65,300 bytes is written, the verdict repeated
 *  - LH-2  a record that brings it to exactly 65,536 is written
 *  - LH-3  (control) one that brings it to 65,537 runs the round in full, with today's notice
 *  - LH-4  the writer splits a window that would fill the band across parts (#4652), and one that fits stays one comment
 *  - LH-5  (control) a lone round that fits the comment is recorded whole
 *  - LH-6  the window LH-4 wrote takes a hundred records and still repeats the verdict
 *
 * Each case drives the generated scripts: the decide step on a real git fixture,
 * the writer on a real work tree, with `curl` stubbed.
 */

import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AI_REVIEW_FINDINGS_PATH_VAR,
  AI_REVIEW_LEDGER_API_VAR,
  AI_REVIEW_LEDGER_MARKER,
  AI_REVIEW_LEDGER_MAX_BODY,
  AI_REVIEW_LEDGER_PART_CHUNK_BYTES,
  AI_REVIEW_LEDGER_PR_VAR,
  AI_REVIEW_LEDGER_REPO_VAR,
  AI_REVIEW_LEDGER_SHA_VAR,
  AI_REVIEW_LEDGER_TOKEN_VAR,
  AI_REVIEW_LEDGER_UNCHANGED_HEADROOM,
  AI_REVIEW_ROUND_PATH_VAR,
  buildPersistScript,
  buildUnchangedScript,
} from "../lib/scaffold/ai-review-step.ts";
import { AI_REVIEW_LEDGER_READ, ledgerPartBodies, readLedger, selectLedgerComment, splitLedgerBodies } from "../lib/ai-review-rounds.ts";
import { commitFixture, configureFixtureIdentity, initFixtureRepo } from "./helpers/git-fixture.ts";

setDefaultTimeout(60_000);

const RUN_ID = "9001";
const PINNED = "0.0.0-test";
const MAX = AI_REVIEW_LEDGER_MAX_BODY;
const TARGET = MAX - AI_REVIEW_LEDGER_UNCHANGED_HEADROOM;
const FAILED_NOTICE = "could not be written onto round";

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, stdio: "pipe", encoding: "utf8" }).trim();
const bytes = (s: string) => Buffer.byteLength(s, "utf8");

// ── the decide step ────────────────────────────────────────────────────────

interface Rig {
  dir: string;
  repo: string;
  bin: string;
  base1: string;
  digest: string;
}

let cached: Rig | undefined;
afterAll(() => {
  if (cached) rmSync(cached.dir, { recursive: true, force: true });
});

function decideEnv(rig: { base1: string }, over: Record<string, string> = {}) {
  return {
    AI_REVIEW_EVENT: "pull_request",
    AI_REVIEW_EVENT_ACTION: "synchronize",
    AI_REVIEW_LEDGER_PR: "12",
    AI_REVIEW_LEDGER_TOKEN: "t",
    AI_REVIEW_LEDGER_REPO: "o/r",
    AI_REVIEW_LEDGER_API: "https://api.example.invalid",
    AI_REVIEW_BUILT_ON: rig.base1,
    GITHUB_RUN_ID: RUN_ID,
    GITHUB_WORKFLOW_REF: "",
    GITHUB_RUN_NUMBER: "",
    ...over,
  };
}

function runDecide(rig: Rig, script = buildUnchangedScript(PINNED), builtOn?: string) {
  const out = join(rig.dir, `out-${Math.random().toString(36).slice(2)}.txt`);
  writeFileSync(out, "");
  const sh = join(rig.dir, `s-${Math.random().toString(36).slice(2)}.sh`);
  writeFileSync(sh, script);
  rmSync(join(rig.dir, "patch.json"), { force: true });
  const r = spawnSync("bash", ["-e", sh], {
    cwd: rig.repo,
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${rig.bin}:${process.env.PATH}`,
      GITHUB_OUTPUT: out,
      ...decideEnv(rig, builtOn === undefined ? {} : { AI_REVIEW_BUILT_ON: builtOn }),
    },
  });
  const outputs: Record<string, string> = {};
  for (const l of readFileSync(out, "utf8").split("\n")) {
    const i = l.indexOf("=");
    if (i > 0) outputs[l.slice(0, i)] = l.slice(i + 1);
  }
  const patchPath = join(rig.dir, "patch.json");
  const patched = existsSync(patchPath) ? (JSON.parse(readFileSync(patchPath, "utf8")) as { body: string }).body : null;
  return { code: r.status, outputs, text: `${r.stdout}${r.stderr}`, patched };
}

function makeRig(): Rig {
  if (cached) return cached;
  const dir = mkdtempSync(join(tmpdir(), "ai-review-headroom-"));
  const repo = join(dir, "repo");
  mkdirSync(repo);
  initFixtureRepo(repo);
  configureFixtureIdentity(repo);
  writeFileSync(join(repo, "a.txt"), "one\ntwo\nthree\n");
  writeFileSync(join(repo, "other.txt"), "x\n");
  commitFixture(repo, "base0");
  const base0 = git(repo, "rev-parse", "HEAD");
  git(repo, "checkout", "-q", "-b", "feature");
  writeFileSync(join(repo, "a.txt"), "one\ntwo\nthree\nfour\n");
  commitFixture(repo, "the pull request's change");
  git(repo, "checkout", "-q", "main");
  const mergeOn = (base: string, name: string) => {
    git(repo, "checkout", "-q", "-B", name, base);
    git(repo, "merge", "-q", "--no-ff", "-m", name, "feature");
    return git(repo, "rev-parse", "HEAD");
  };
  const merge0 = mergeOn(base0, "merge0");
  git(repo, "checkout", "-q", "-B", "main", base0);
  writeFileSync(join(repo, "other.txt"), "y\n");
  commitFixture(repo, "base moves");
  const base1 = git(repo, "rev-parse", "HEAD");
  const merge1 = mergeOn(base1, "merge1");
  const bin = join(dir, "bin");
  mkdirSync(bin);
  writeFileSync(
    join(bin, "curl"),
    `#!/usr/bin/env bash
dir=${JSON.stringify(dir)}
printf '%s\\n' "$*" >> "$dir/curl-argv.txt"
case "$*" in
  *"-X PATCH"*) cat > "$dir/patch.json"; printf '{}' ;;
  *"/actions/runs/"*) printf '{"conclusion":"success"}' ;;
  *"/comments"*) [ -f "$dir/comments.json" ] || exit 22; cat "$dir/comments.json" ;;
  *) exit 22 ;;
esac
`,
  );
  chmodSync(join(bin, "curl"), 0o755);
  cached = { dir, repo, bin, base1, digest: "" };
  // The digest the step computes at the first merge, read the way the step reads it.
  git(repo, "checkout", "-q", merge0);
  const d = runDecide(cached, buildUnchangedScript(PINNED), base0);
  cached.digest = d.outputs.digest ?? "";
  git(repo, "checkout", "-q", merge1);
  return cached;
}

const roundEntry = (digest: string, over: Record<string, unknown> = {}) => ({
  at: "2026-12-03T00:00:00Z",
  sha: "abc",
  run: "111",
  round: 1,
  verdict: "BLOCK",
  digest,
  findings: [],
  ...over,
});

/** The wrapper the writer puts round-trips around the fenced document. */
const wrap = (doc: unknown) =>
  `${AI_REVIEW_LEDGER_MARKER}\n<details>\n\n\`\`\`json\n${JSON.stringify(doc)}\n\`\`\`\n</details>`;

function plant(rig: Rig, body: string | string[]) {
  // A split ledger is several comments: the first (id 77) is the ledger, the rest its parts.
  const bodies = typeof body === "string" ? [body] : body;
  writeFileSync(
    join(rig.dir, "comments.json"),
    JSON.stringify(bodies.map((b, i) => ({ id: 77 + i, user: { type: "Bot", login: "github-actions[bot]" }, body: b }))),
  );
}

/** A one-round ledger body of exactly `n` bytes, padded in a field the step passes through. */
function bodyOfSize(rig: Rig, n: number): string {
  const make = (pad: number) => wrap({ rounds: [roundEntry(rig.digest, { note: "x".repeat(pad) })], truncated: 0 });
  return make(n - bytes(make(0)));
}

/** Bytes the decide step's record adds to a comment, measured on the real script. */
function growth(rig: Rig): number {
  const body = bodyOfSize(rig, 2000);
  plant(rig, body);
  const r = runDecide(rig);
  expect(r.outputs.unchanged, r.text).toBe("yes");
  return bytes(r.patched!) - bytes(body);
}

describe("LH: the decide step's ceiling is the writer's limit", () => {
  // The comment the step PATCHes is `next`, and the step measures `next`.
  function reachTo(rig: Rig, patchedSize: number) {
    const body = bodyOfSize(rig, patchedSize - growth(rig));
    plant(rig, body);
    return runDecide(rig);
  }

  test("LH-1: a record that brings the comment to 65,300 bytes is written and the verdict is repeated", () => {
    const rig = makeRig();
    const r = reachTo(rig, 65_300);
    expect(r.outputs, r.text).toMatchObject({ unchanged: "yes", of_round: "1", conclusion: "success" });
    expect(bytes(r.patched!)).toBe(65_300);
    expect(r.text).not.toContain(FAILED_NOTICE);
  });

  test("LH-2: a record that brings it to exactly the writer's limit is written", () => {
    const rig = makeRig();
    const r = reachTo(rig, MAX);
    expect(r.outputs, r.text).toMatchObject({ unchanged: "yes" });
    expect(bytes(r.patched!)).toBe(MAX);
  });

  test("LH-3 (control): a record that brings it one byte past the limit runs the round in full, with today's notice", () => {
    const rig = makeRig();
    const r = reachTo(rig, MAX + 1);
    expect(r.outputs.unchanged).toBe("no");
    expect(r.patched).toBeNull();
    expect(r.text).toContain(FAILED_NOTICE);
  });

  test("LH-1 mutant: the ceiling put back to `-ge 65000` refuses what LH-1 and LH-2 write", () => {
    const rig = makeRig();
    const real = buildUnchangedScript(PINNED);
    const ceiling = `-gt ${MAX} `;
    expect(real.split(ceiling).length - 1, "the ceiling moved: this row mutates a string that is not there").toBe(1);
    const mutant = real.replace(ceiling, "-ge 65000 ");
    for (const size of [65_300, MAX]) {
      plant(rig, bodyOfSize(rig, size - growth(rig)));
      const m = runDecide(rig, mutant);
      expect({ size, unchanged: m.outputs.unchanged }).toEqual({ size, unchanged: "no" });
    }
  });
});

// ── the writer ─────────────────────────────────────────────────────────────

function runWriter(opts: { prior: unknown[]; scenario: number; script?: string }) {
  const dir = mkdtempSync(join(tmpdir(), "ai-review-headroom-writer-"));
  try {
    const bin = join(dir, "bin");
    mkdirSync(bin);
    const bodyPath = join(dir, "curl-body.txt");
    const writesDir = join(dir, "writes");
    mkdirSync(writesDir);
    const listPath = join(dir, "list.json");
    writeFileSync(
      listPath,
      JSON.stringify(
        opts.prior.length === 0
          ? []
          : [
              {
                id: 5,
                user: { type: "Bot", login: "github-actions[bot]" },
                body: wrap({ rounds: opts.prior, truncated: 0 }),
              },
            ],
      ),
    );
    writeFileSync(
      join(bin, "curl"),
      [
        "#!/usr/bin/env bash",
        "mode=read",
        'prev=""',
        'for a in "$@"; do',
        '  if [ "$prev" = "-X" ]; then mode="$a"; fi',
        // #4652: every write is kept, in order, as `<n>.head` (method, url) and `<n>.body`; a window over one comment is several.
        `  if [ "$prev" = "--data-binary" ]; then n=$(ls ${JSON.stringify(writesDir)} | grep -c head); printf "%s\\n%s\\n" "$mode" "\${@: -1}" > ${JSON.stringify(writesDir)}/$n.head; printf "%s" "$a" > ${JSON.stringify(writesDir)}/$n.body; printf "%s" "$a" > ${JSON.stringify(bodyPath)}; fi`,
        '  prev="$a"',
        "done",
        'if [ "$mode" != "read" ]; then printf "%s" "${STUB_WRITE_RESPONSE}"; exit 0; fi',
        `cat ${JSON.stringify(listPath)}`,
      ].join("\n") + "\n",
      { mode: 0o755 },
    );
    const findings = join(dir, "findings.json");
    writeFileSync(
      findings,
      JSON.stringify({
        verdict: "BLOCK",
        findings: [
          { severity: "high", file: "lib/a.ts", line: 2, summary: "this round's finding", failure_scenario: "n".padEnd(opts.scenario, "y") },
        ],
      }),
    );
    const round = join(dir, "round.txt");
    writeFileSync(round, `review_round=${opts.prior.length + 1}\nround_budget=3\nround_budget_spent=no\n`);
    const work = join(dir, "work");
    mkdirSync(join(work, "lib"), { recursive: true });
    writeFileSync(join(work, "lib", "a.ts"), "one\ntwo\nthree\n");
    spawnSync("git", ["init", "-q", "-b", "main", "."], { cwd: work });
    spawnSync("git", ["add", "-A"], { cwd: work });
    writeFileSync(join(dir, "persist.sh"), opts.script ?? buildPersistScript());
    const r = spawnSync("bash", ["-e", join(dir, "persist.sh")], {
      cwd: work,
      env: {
        PATH: `${bin}:${process.env.PATH ?? ""}`,
        STUB_WRITE_RESPONSE: JSON.stringify({ id: 5, body: "run-9 ok" }),
        GITHUB_RUN_ID: "run-9",
        GITHUB_RUN_ATTEMPT: "1",
        GITHUB_SHA: "mergecommit0",
        [AI_REVIEW_FINDINGS_PATH_VAR]: findings,
        [AI_REVIEW_ROUND_PATH_VAR]: round,
        [AI_REVIEW_LEDGER_PR_VAR]: "77",
        [AI_REVIEW_LEDGER_SHA_VAR]: "deadbeef",
        [AI_REVIEW_LEDGER_REPO_VAR]: "o/r",
        [AI_REVIEW_LEDGER_API_VAR]: "https://api.github.test",
        [AI_REVIEW_LEDGER_TOKEN_VAR]: "t",
      },
      encoding: "utf8",
    });
    expect(r.status, r.stderr).toBe(0);
    expect(existsSync(bodyPath), `nothing was written: ${r.stdout}${r.stderr}`).toBe(true);
    const writes = readdirSync(writesDir)
      .filter((f) => f.endsWith(".head"))
      .map((f) => Number(f.slice(0, -5)))
      .sort((a, b) => a - b)
      .map((n) => {
        const [method, url] = readFileSync(join(writesDir, `${n}.head`), "utf8").split("\n");
        const raw = readFileSync(join(writesDir, `${n}.body`), "utf8");
        return { method: method as string, url: url as string, body: (JSON.parse(raw) as { body: string }).body };
      });
    // The comments after the writes, as the API would hold them, read as one ledger.
    const held = new Map<number, string>(opts.prior.length === 0 ? [] : [[5, wrap({ rounds: opts.prior, truncated: 0 })]]);
    let next = 1001;
    for (const w of writes) {
      if (w.method === "POST") held.set(next++, w.body);
      else held.set(Number(w.url.split("/").pop()), w.body);
    }
    const comments = [...held].map(([id, body]) => ({ id, body, login: "github-actions[bot]", type: "Bot" }));
    const sel = selectLedgerComment(comments as never) as { status: string; comment: { body: string } };
    expect(sel.status, "the written comments did not select as one ledger").toBe(AI_REVIEW_LEDGER_READ);
    const joined = sel.comment.body;
    const reading = readLedger(joined) as any;
    expect(reading.status, "the written ledger did not read back").toBe(AI_REVIEW_LEDGER_READ);
    // The raw document of the joined comment: `readLedger`'s rounds are a projection that drops `run`.
    const doc = JSON.parse(joined.split("```json\n")[1]!.split("\n```")[0]!) as { rounds: any[]; truncated?: number };
    // `body` is what the ledger comment holds after the writes (the whole ledger when it is one comment); `size` is
    // the largest comment sent; `sizes` is every one.
    const sizes = writes.map((w) => bytes(w.body));
    return { body: joined, doc, size: Math.max(...sizes), sizes, writes, comments };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const priorRounds = (n: number, scenario: number) =>
  Array.from({ length: n }, (_, i) => ({
    at: "2026-10-24T00:00:00Z",
    sha: "cafe",
    run: `old-${i}`,
    attempt: "1",
    round: i + 1,
    verdict: "BLOCK",
    findings: [
      { severity: "high", file: "lib/a.ts", line: 2, summary: `old finding ${i}`, failure_scenario: `${i}`.padEnd(scenario, "x") },
    ],
  }));

/** The scenario length that makes the unevicted body come out at `size`, found by two probes. */
function scenarioFor(size: number, n: number): number {
  const at = (s: number) => runWriter({ prior: priorRounds(n, s), scenario: 50 }).size;
  const lo = at(100);
  const slope = (at(200) - lo) / 100;
  return Math.round(100 + (size - lo) / slope);
}

const HEADROOM_GUARD = `-le ${TARGET} `;

describe("LH: the writer leaves the decide step room", () => {
  const PRIOR = 10;

  test("LH-4: a window that would fill the band is written across parts, none evicted, and a one-comment body leaves the headroom free", () => {
    const s = scenarioFor(65_300, PRIOR);
    const real = runWriter({ prior: priorRounds(PRIOR, s), scenario: 50 });
    expect(real.writes.length, "a band-sized window was written as one comment").toBeGreaterThan(1);
    for (const size of real.sizes) expect(size, "a part is over the comment limit").toBeLessThanOrEqual(MAX);
    expect(real.doc.rounds, "a round was evicted").toHaveLength(PRIOR + 1);
    expect(real.doc.rounds.at(-1).run, "the round just written is the one kept").toBe("run-9");

    // The other half of the pair: a window that fits is still ONE comment, and leaves the headroom free.
    const small = runWriter({ prior: priorRounds(PRIOR, scenarioFor(60_000, PRIOR)), scenario: 50 });
    expect(small.writes, "a window that fits was split").toHaveLength(1);
    expect(small.size, "the writer left less than the headroom free").toBeLessThanOrEqual(TARGET);
    expect(small.doc.rounds).toHaveLength(PRIOR + 1);

    // The mutant: headroom 0. Same ledger, and now it fills the band the decide step cannot write to.
    const script = buildPersistScript();
    expect(script.split(HEADROOM_GUARD).length - 1, "the headroom comparison moved").toBe(1);
    const m = runWriter({ prior: priorRounds(PRIOR, s), scenario: 50, script: script.replace(HEADROOM_GUARD, `-le ${MAX} `) });
    expect(m.size).toBeGreaterThan(TARGET);
    expect(m.size).toBeLessThanOrEqual(MAX);
    expect(m.doc.rounds).toHaveLength(PRIOR + 1);
  });

  test("LH-5 (control): a lone round that fits the comment is recorded whole", () => {
    const lo = runWriter({ prior: [], scenario: 100 }).size;
    const r = runWriter({ prior: [], scenario: 100 + (64_800 - lo) });
    expect(r.size, "this fixture must sit in the band the headroom covers").toBeGreaterThan(TARGET);
    expect(r.size).toBeLessThanOrEqual(MAX);
    expect(r.doc.rounds).toHaveLength(1);
  });

  test("LH-6: the window LH-4 wrote takes a hundred records and still repeats the verdict", () => {
    const rig = makeRig();
    const s = scenarioFor(65_300, PRIOR);
    const script = buildPersistScript();
    const mutantScript = script.replace(HEADROOM_GUARD, `-le ${MAX} `);
    const ids = Array.from({ length: 99 }, (_, i) => String(10_000_000_000 + i));
    const decideOn = (written: ReturnType<typeof runWriter>) => {
      // The writer's own document, its last round standing for the one the push repeats.
      const rounds = written.doc.rounds.map((x: any) => ({ ...x }));
      Object.assign(rounds.at(-1), { digest: rig.digest, verdict: "BLOCK", run: "111", unchanged: ids });
      const head = written.body.split("```json\n")[0]!;
      const after = written.body.split("```json\n")[1]!;
      const tail = after.slice(after.indexOf("\n```") + 4);
      const document = JSON.stringify({ rounds, truncated: 1 });
      const whole = `${head}\`\`\`json\n${document}\n\`\`\`${tail}`;
      if (written.writes.length === 1) plant(rig, whole);
      else {
        // A split window is planted as the parts the writer wrote it in: cut the edited document the
        // way the writer cuts it (#4651's decide step reads parts and records into the last one).
        const chunks = splitLedgerBodies(document, AI_REVIEW_LEDGER_PART_CHUNK_BYTES, null)!;
        plant(rig, ledgerPartBodies(whole.replace(/^(.*\n)<!-- rungate:ai-review-ledger-parts:v1 [^\n]*\n/, "$1"), chunks)!);
      }
      return runDecide(rig);
    };
    const real = decideOn(runWriter({ prior: priorRounds(PRIOR, s), scenario: 50 }));
    expect(real.outputs, real.text).toMatchObject({ unchanged: "yes" });
    expect(bytes(real.patched!)).toBeLessThanOrEqual(MAX);

    // The mutant writer (headroom 0) leaves a ledger the hundredth record does not fit.
    const m = decideOn(runWriter({ prior: priorRounds(PRIOR, s), scenario: 50, script: mutantScript }));
    expect(m.outputs.unchanged).toBe("no");
    expect(m.text).toContain(FAILED_NOTICE);
  });
});
