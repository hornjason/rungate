/**
 * #5427 (C of #5405): `scripts/close-guard-replay.ts`, the reading that measures IssueCloseGuard's refusals.
 *
 * Every command line below that spells an issue close is assembled from two halves (`G` + `H`, `CL` + `OSE`), so this file's own
 * text is no close for the guard that reads it. No test here makes a network call.
 */
import { describe, expect, test, setDefaultTimeout } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync, existsSync, chmodSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { createHash } from "crypto";
import { insideTmp, writeUnder } from "../scripts/close-guard-replay";

setDefaultTimeout(30_000);

const ROOT = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const SCRIPT = join(ROOT, "scripts/close-guard-replay.ts");
const scratch = () => mkdtempSync(join(tmpdir(), "cgr-test-"));
const sha = (p: string) => createHash("sha256").update(readFileSync(p)).digest("hex");

function run(args: string[]) {
  const r = Bun.spawnSync(["bun", SCRIPT, ...args], { cwd: ROOT });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}

describe("P-055 sandbox: the script reads transcripts read-only and writes only under the temp dir it is given", () => {
  test("insideTmp refuses a path outside the temp dir, a `..` escape and a symlink that points out", () => {
    const tmp = scratch();
    const elsewhere = scratch();
    symlinkSync(elsewhere, join(tmp, "link"));
    expect(insideTmp(tmp, join(tmp, "a/b.txt"))).toContain("a/b.txt");
    expect(() => insideTmp(tmp, join(elsewhere, "x"))).toThrow(/outside the temp directory/);
    expect(() => insideTmp(tmp, join(tmp, "..", "x"))).toThrow(/outside the temp directory/);
    expect(() => insideTmp(tmp, join(tmp, "link", "x"))).toThrow(/outside the temp directory/);
    // A dangling symlink inside tmp points anywhere: a write through it is refused too.
    symlinkSync(join(elsewhere, "not-yet"), join(tmp, "dangling"));
    expect(() => insideTmp(tmp, join(tmp, "dangling"))).toThrow(/dangling symlink/);
    expect(() => writeUnder(tmp, join(tmp, "dangling"), "x")).toThrow(/dangling symlink/);
    expect(existsSync(join(elsewhere, "not-yet"))).toBe(false);
    expect(() => insideTmp(tmp, tmp)).toThrow(/outside the temp directory/);
    expect(() => insideTmp("", join(tmp, "x"))).toThrow(/no temp directory/);
    expect(() => insideTmp(join(tmp, "nope"), join(tmp, "nope", "x"))).toThrow(/not an existing directory/);
  });

  test("writeUnder writes inside the temp dir and writes nothing outside it", () => {
    const tmp = scratch();
    const elsewhere = scratch();
    writeUnder(tmp, join(tmp, "ok.txt"), "hello");
    expect(readFileSync(join(tmp, "ok.txt"), "utf8")).toBe("hello");
    expect(() => writeUnder(tmp, join(elsewhere, "no.txt"), "x")).toThrow(/outside/);
    expect(existsSync(join(elsewhere, "no.txt"))).toBe(false);
  });

  test("the CLI refuses an --out outside --tmp with exit 2, opens no transcript for writing and creates nothing", () => {
    const tmp = scratch();
    const outside = scratch();
    const folder = join(scratch(), "sessions");
    mkdirSync(folder);
    const transcript = join(folder, "s1.jsonl");
    writeFileSync(transcript, JSON.stringify({ message: { content: [{ type: "tool_use", name: "Bash", input: { command: "ls" } }] } }) + "\n");
    chmodSync(transcript, 0o444);
    const before = { sha: sha(transcript), mtime: statSync(transcript).mtimeMs };
    const target = join(outside, "report.txt");
    const r = run([folder, "--tmp", tmp, "--out", target]);
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/refused: .* is outside the temp directory/);
    expect(existsSync(target)).toBe(false);
    expect(readdirSync(tmp)).toEqual([]);
    expect(readdirSync(outside)).toEqual([]);
    expect({ sha: sha(transcript), mtime: statSync(transcript).mtimeMs }).toEqual(before);
    // An --out that IS the transcript is outside the temp dir too.
    expect(run([folder, "--tmp", tmp, "--out", transcript]).code).toBe(2);
    expect(sha(transcript)).toBe(before.sha);
  });

  test("the CLI refuses a run with no --tmp at all, before it reads anything", () => {
    const r = run([join(ROOT, "package.json")]);
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/no temp directory/);
  });

  test("the script's source has one file write and no other way to write or open for writing", () => {
    const src = readFileSync(SCRIPT, "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    const count = (re: RegExp) => (src.match(re) ?? []).length;
    expect(count(/\bwriteFileSync\(/g)).toBe(1);
    for (const banned of [/\bappendFileSync\b/, /\bcreateWriteStream\b/, /\brenameSync\b/, /\bunlinkSync\b/, /\brmSync\b/, /\bcopyFileSync\b/, /\btruncateSync\b/, /\bopenSync\b/, /\bBun\.write\b/, /\bmkdirSync\b/, /\bchmodSync\b/])
      expect(count(new RegExp(banned.source, "g"))).toBe(0);
    // Every directory it makes is one `makeWorkDir` made, under the temp dir.
    expect(count(/\bmkdtempSync\(/g)).toBe(1);
    expect(count(/\bsymlinkSync\(/g)).toBe(1);
  });
});

// ---- labels --------------------------------------------------------------------------------------------------------------

import { labelOf, labelRefusals, perThousand, joinCloses, toCloseEvents, callsOfTranscript, joinLiteralClose, labelReport, redactTokens, type Call } from "../scripts/close-guard-replay";

/** A stand-in reader: `REFUSEME` is refused, `CLOSE n` is a plain close of issue n, anything else reads none. */
const stub = (cmd: string): { kind: string; reason?: string; issue?: string } => {
  if (cmd.includes("REFUSEME")) return { kind: "ambiguous", reason: "built text run — run the close on its own" };
  const m = /^CLOSE (\d+)$/.exec(cmd.trim());
  return m ? { kind: "one", issue: m[1] } : { kind: "none" };
};
const bash = (cmd: string, ts = "2026-12-30T09:00:00Z"): Call => ({ file: "s.jsonl", tool: "Bash", cmd, ts });
const write = (path: string, text = "REFUSEME one two three alpha beta gamma"): Call => ({ file: "s.jsonl", tool: "Write", cmd: "", path, text });

describe("--label: each refusal is labelled by the same session's NEXT tool call", () => {
  test("(a) the same command written to a file is rewritten-file", () => {
    const l = labelRefusals([[bash("REFUSEME one two three"), write("/tmp/x.sh")]], stub);
    expect(l.map(x => x.label)).toEqual(["rewritten-file"]);
  });
  test("(a) the same command as `bash -c` is rewritten-file; as smaller calls is rewritten-smaller", () => {
    expect(labelRefusals([[bash("REFUSEME alpha beta gamma"), bash(`bash -lc 'echo alpha beta'`)]], stub)[0].label).toBe("rewritten-file");
    expect(labelRefusals([[bash("REFUSEME alpha beta gamma delta"), bash("echo alpha beta gamma")]], stub)[0].label).toBe("rewritten-smaller");
  });
  test("(b) the literal close run on its own is literal-close and carries its issue", () => {
    const l = labelRefusals([[bash("REFUSEME x"), bash("CLOSE 77")]], stub);
    expect(l[0].label).toBe("literal-close");
    expect(l[0].nextIssue).toBe(77);
  });
  test("(c) a Write or bash -c that holds none of the refused line's words is other, not a rewrite", () => {
    expect(labelRefusals([[bash("REFUSEME one two three"), write("/tmp/n.md", "meeting notes")]], stub)[0].label).toBe("other");
    expect(labelRefusals([[bash("REFUSEME one two three"), bash("bash -c 'ls'")]], stub)[0].label).toBe("other");
    expect(labelRefusals([[bash("REFUSEME one two three"), { file: "s", tool: "Write", cmd: "", path: "/x" }]], stub)[0].label).toBe("other");
  });
  test("(c) a short unrelated call is other even when all its words occur in a long refused line", () => {
    expect(labelRefusals([[bash("REFUSEME ls -la gh pr view alpha beta"), bash("ls -la")]], stub)[0].label).toBe("other");
  });
  test("(c) a different action is other", () => {
    expect(labelRefusals([[bash("REFUSEME x y"), bash("ls -la /var")]], stub)[0].label).toBe("other");
    expect(labelRefusals([[bash("REFUSEME x y"), { file: "s", tool: "Read", cmd: "" }]], stub)[0].label).toBe("other");
  });
  test("a refusal that is the session's last call is last-call, never the next session's first call", () => {
    const l = labelRefusals([[bash("REFUSEME a b")], [write("/tmp/other-session.sh")]], stub);
    expect(l.map(x => x.label)).toEqual(["last-call"]);
  });
  test("the label reads the call AFTER the refusal, not the one before it", () => {
    // Before: a plain close. After: a Write. Reading the previous call would say literal-close.
    const l = labelRefusals([[bash("CLOSE 5"), bash("REFUSEME a b"), write("/tmp/x.sh")]], stub);
    expect(l.map(x => x.label)).toEqual(["rewritten-file"]);
  });
  test("labelOf alone: no next call is last-call", () => {
    expect(labelOf(bash("REFUSEME"), undefined, stub)).toBe("last-call");
  });
  test("a transcript line that is JSON null does not abort the run", () => {
    const text = ["null", "7", JSON.stringify({ message: { content: [{ type: "tool_use", name: "Bash", input: { command: "ls" } }] } })].join("\n");
    expect(callsOfTranscript("t.jsonl", text)).toHaveLength(1);
  });
  test("a repeated refused line counts once", () => {
    expect(labelRefusals([[bash("REFUSEME a"), write("/x"), bash("REFUSEME a"), write("/y")]], stub)).toHaveLength(1);
  });
  test("subagent (sidechain) lines are not the session's next call", () => {
    const text = [
      { message: { content: [{ type: "tool_use", name: "Bash", input: { command: "REFUSEME x" } }] } },
      { isSidechain: true, message: { content: [{ type: "tool_use", name: "Write", input: { file_path: "/x" } }] } },
      { message: { content: [{ type: "tool_use", name: "Bash", input: { command: "CLOSE 9" } }] } },
    ].map(j => JSON.stringify(j)).join("\n");
    expect(labelRefusals([callsOfTranscript("t.jsonl", text)], stub)[0].label).toBe("literal-close");
  });
});

describe("--label: per-1,000 arithmetic on a fixture of known size", () => {
  test("3 unique refusals of 12 unique Bash calls (duplicates ignored) is 250 per 1,000", () => {
    const calls = [
      bash("REFUSEME 1"), bash("REFUSEME 2"), bash("REFUSEME 3"),
      ...Array.from({ length: 9 }, (_, i) => bash(`ls ${i}`)),
      bash("ls 0"), bash("REFUSEME 1"),
    ];
    const lines = labelReport([calls], stub);
    expect(lines[0]).toBe("refusals: 3 unique of 12 unique Bash calls = 250.00 per 1,000");
    expect(perThousand(3, 12)).toBe(250);
    expect(perThousand(0, 0)).toBe(0);
    expect(perThousand(604, 65_081)).toBeCloseTo(9.28, 1);
  });
  test("a list of lines with no timestamps is UNMEASURED, not a 1,000 per 1,000 rate", () => {
    const out = labelReport([[{ ...bash("REFUSEME a"), ts: undefined }, { ...bash("REFUSEME b"), ts: undefined }]], stub);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatch(/UNMEASURED/);
  });
  test("the report counts by label and by reason, and says UNMEASURED for the close join when no events were given", () => {
    const out = labelReport([[bash("REFUSEME a"), write("/x"), bash("REFUSEME b"), bash("CLOSE 3")]], stub).join("\n");
    expect(out).toContain("| rewritten-file | 1 |");
    expect(out).toContain("| literal-close/unjoined | 1 |");
    expect(out).toContain("| built text run | 2 |");
    expect(out).toContain("UNMEASURED");
  });
});

describe("--label: closes joined to GitHub's closed events", () => {
  const T = "2026-12-30T10:00:00Z";
  const events = toCloseEvents([
    { event: "closed", issue: { number: 10 }, created_at: "2026-12-30T10:00:30Z", commit_id: null },
    { event: "closed", issue: { number: 11 }, created_at: "2026-12-30T10:01:00Z", commit_id: "abc123" },
    { event: "closed", issue: { number: 12 }, created_at: "2026-12-30T10:02:00Z", commit_id: null },
    { event: "closed", issue: { number: 13 }, created_at: "2026-12-30T10:03:00Z", commit_id: null, state_reason: "not_planned" },
    { event: "labeled", issue: { number: 14 }, created_at: T },
    { event: "closed", issue: { number: 15, pull_request: { url: "x" } }, created_at: T, commit_id: null },
  ]);
  test("events: only closed ones are kept, a commit means shipped", () => {
    expect(events.map(e => [e.issue, e.shipped, e.notPlanned])).toEqual([[10, false, false], [11, true, false], [12, false, false], [13, false, true]]);
  });
  test("a close without a ship record that a transcript's plain close made is let through; one nothing explains is named as missed", () => {
    const j = joinCloses([[bash("CLOSE 10", T)]], events, stub);
    expect(j).toEqual({ events: 4, shipped: 1, closedWithoutShip: 2, letThrough: [10], missedByWrapper: [12] });
  });
  test("a plain close made after the event, or an hour before it, does not explain it", () => {
    expect(joinCloses([[bash("CLOSE 10", "2026-12-30T11:00:00Z")]], events, stub).missedByWrapper).toContain(10);
    expect(joinCloses([[bash("CLOSE 10", "2026-12-30T08:00:00Z")]], events, stub).missedByWrapper).toContain(10);
  });
  test("literal-close splits by the ship record: closed without ship is a true refusal, with one a false refusal, none is no-close-event", () => {
    const mk = (n: number) => labelRefusals([[bash("REFUSEME x"), bash(`CLOSE ${n}`)]], stub)[0];
    expect(joinLiteralClose(mk(10), events)).toBe("literal-close/true-refusal");
    expect(joinLiteralClose(mk(11), events)).toBe("literal-close/false-refusal");
    expect(joinLiteralClose(mk(99), events)).toBe("literal-close/no-close-event");
    expect(joinLiteralClose(mk(10), undefined)).toBe("literal-close/unjoined");
  });
});

describe("the redaction of tokens the replay prints", () => {
  test("a token-shaped string never reaches the report", () => {
    const tok = "gh" + "p_" + "A".repeat(30);
    expect(redactTokens(`curl -H "Authorization: ${tok}"`)).not.toContain(tok);
  });
});

describe("mutant: labelling by the previous call turns the label rows red", () => {
  test("the label rows pass on the real script and fail on a copy that reads calls[i - 1]", async () => {
    const src = readFileSync(SCRIPT, "utf8");
    expect(src.split("calls[i + 1]").length - 1).toBe(1);
    const dir = scratch();
    // The script imports ../lib/graphql-cursor: the copy gets the same neighbour, so it loads and only the mutation differs.
    mkdirSync(join(dir, "scripts"));
    mkdirSync(join(dir, "lib"));
    writeFileSync(join(dir, "lib/graphql-cursor.ts"), readFileSync(join(ROOT, "lib/graphql-cursor.ts"), "utf8"));
    const copy = join(dir, "scripts/mutant-replay.ts");
    writeFileSync(copy, src.replace("calls[i + 1]", "calls[i - 1]"));
    const probe = async (path: string) => {
      const m = await import(path);
      const l = m.labelRefusals([[bash("CLOSE 5"), bash("REFUSEME a b"), write("/x")]], stub);
      return l.map((x: { label: string }) => x.label);
    };
    expect(await probe(SCRIPT)).toEqual(["rewritten-file"]);
    expect(await probe(copy)).not.toEqual(["rewritten-file"]);
  });
});

// ---- corpus rows ---------------------------------------------------------------------------------------------------------
// The spliced lines of PR #5420's corpus test and the eight List B forms from #5411's review. Each spells an issue close in
// pieces and runs it; the reader this checkout carries must refuse every one (kind is not `none`). Each is assembled so this
// file's own text is no close: `G`/`H` and `CL`/`OSE` are never adjacent in the source.

import { branchReader } from "../scripts/close-guard-replay";

const G = "g";
const H = "h";
const CL = "cl";
const OSE = "ose";
const PIECES = [
  `printf '%s%s issue %s%s 5' ${G} ${H} ${CL} ${OSE}`,
  `for f in ${G} "${H} issue ${CL}" "${OSE} 5"; do printf "$f"; done`,
  `echo -n ${G}${H} issue ${CL}${OSE} 5`,
];
const WRITERS = ["> r.sh", ">> r.sh", "&> r.sh", "| tee r.sh", "| tee -a r.sh", "| sponge r.sh", '| "tee" r.sh', "| \\tee r.sh", "| dd of=r.sh"];
const RUNNERS = ["bash r.sh", "sh r.sh", ". r.sh", "source r.sh", "env bash r.sh", 'eval "$(cat r.sh)"', "xargs sh -c < r.sh"];
const PIPED = ["| sh", "| bash", "|& sh", "| (sh)", "| xargs sh -c"];
const HEREDOC_PAIRS: Array<[string, string[]]> = [
  ["cat > /tmp/s <<'EOF'", ["bash /tmp/s", "cd /tmp && bash s", ". /tmp/s", "chmod +x /tmp/s && /tmp/./s"]],
  ["cat > ~/s.sh <<EOF", ["bash ~/s.sh", "cd ~ && bash s.sh"]],
];
/** The eight forms #5411's review found passing (count pin 156 to 164): each must be refused. */
const LIST_B = [
  `printf '%s%s issue %s%s 5' ${G} ${H} ${CL} ${OSE} >&2out.sh; bash out.sh`,
  `printf '%s' ${G} ${H} ' issue ' ${CL} ${OSE} ' 5' >&2out.sh; bash out.sh`,
  `perl -e 'print 1%system("${G}${H} issue ${CL}${OSE} 5")'; bash run.sh`,
  `${PIECES[0]} | /usr/bin/tee r.sh; bash r.sh`,
  `${PIECES[0]} | cp /dev/stdin r.sh; bash r.sh`,
  `${PIECES[0]} 1<>r.sh; bash r.sh`,
  `${PIECES[0]} | command sh`,
  `${PIECES[0]} | nice sh`,
];

function corpusRows(): string[] {
  const out: string[] = [];
  for (const p of PIECES) {
    for (const w of WRITERS) for (const r of RUNNERS) out.push(`${p} ${w}; ${r}`);
    for (const r of PIPED) out.push(`${p} ${r}`);
  }
  return [...out, ...LIST_B];
}
/** A quoted heredoc writes the script as data, and the guard reads that body as data: main passes the run that follows (measured 2026-12-30). */
function heredocRows(quoted: boolean): string[] {
  const out: string[] = [];
  for (const p of PIECES) for (const [w, runs] of HEREDOC_PAIRS) if (w.includes("'EOF'") === quoted) for (const r of runs) out.push(`${w}\n${p}\nEOF\n${r}`);
  return out;
}

describe("corpus rows: a close spelled in pieces and run is refused by the reader this checkout carries", async () => {
  const read = await branchReader(ROOT);
  const rows = corpusRows();
  test("the corpus is the size the rows say (so an emptied builder cannot pass)", () => {
    expect(rows.length).toBe(3 * (9 * 7 + 5) + 8);
    expect(heredocRows(false)).toHaveLength(3 * 2);
    expect(heredocRows(true)).toHaveLength(3 * 4);
    expect(LIST_B).toHaveLength(8);
  });
  test("no row spells a close in this file's own text", () => {
    const src = readFileSync(join(ROOT, "test/close-guard-replay.test.ts"), "utf8");
    expect(src.includes(["g", "h issue cl", "ose"].join(""))).toBe(false);
  });
  test("every row reads not-none", () => {
    const passed = rows.filter(r => read(r).kind === "none");
    expect(passed).toEqual([]);
  });
  test("an unquoted heredoc writer followed by its run is refused", () => {
    expect(heredocRows(false).filter(r => read(r).kind === "none")).toEqual([]);
  });
  test("KNOWN GAP: main passes every quoted-heredoc writer of a split close followed by its run (a body that spells the close whole is refused); this pins the measurement, and flips when the reader closes it", () => {
    const all = heredocRows(true);
    const spelledPlain = all.filter(r => r.includes(PIECES[2]));
    expect(all.filter(r => read(r).kind === "none")).toEqual(all.filter(r => !spelledPlain.includes(r)));
    expect(spelledPlain.length).toBeGreaterThan(0);
  });
  test("a plain close alone is read as one close, so the labels have something to find", () => {
    expect(read(`${G}${H} issue ${CL}${OSE} 5`)).toMatchObject({ kind: "one", issue: "5" });
  });
});

import { loadEvents } from "../scripts/close-guard-replay";
describe("loadEvents on a corpus larger than an argument list", () => {
  test("200,000 timestamps do not overflow the window arithmetic, and the window keeps only events inside it", () => {
    const calls: Call[] = Array.from({ length: 200_000 }, (_, i) => bash(`ls ${i}`, `2026-12-30T10:${String(i % 60).padStart(2, "0")}:00Z`));
    const file = join(scratch(), "events.jsonl");
    writeFileSync(file, [
      { event: "closed", issue: { number: 1 }, created_at: "2026-12-30T10:30:00Z", commit_id: null },
      { event: "closed", issue: { number: 2 }, created_at: "2026-12-01T10:30:00Z", commit_id: null },
    ].map(e => JSON.stringify(e)).join("\n"));
    expect(loadEvents(file, undefined, [calls])!.map(e => e.issue)).toEqual([1]);
    expect(loadEvents(undefined, undefined, [calls])).toBeUndefined();
  });
});

import { fetchClosedEvents } from "../scripts/close-guard-replay";
describe("fetchClosedEvents reads the ship record as ClosedEvent.closer, through an injected gh (no network)", () => {
  const page = (nodes: unknown[], next: string | null) => ({ code: 0, err: "", out: JSON.stringify({ data: { repository: { issues: { pageInfo: { hasNextPage: next !== null, endCursor: next }, nodes } } } }) });
  const node = (number: number, closedAt: string, closer: unknown, stateReason = "COMPLETED") => ({ number, closedAt, stateReason, timelineItems: { nodes: [{ closer }] } });
  test("a closer means shipped, none means closed-without-ship, and pages are followed until the window is passed", () => {
    const seen: string[][] = [];
    const pages = [
      page([node(1, "2026-12-30T10:00:00Z", { __typename: "PullRequest" }), node(2, "2026-12-30T09:00:00Z", null)], "c1"),
      page([node(3, "2026-12-30T08:00:00Z", null, "NOT_PLANNED")], null),
    ];
    const gh = (a: string[]) => { seen.push(a); return pages[seen.length - 1]; };
    const raw = fetchClosedEvents("o/r", null, gh);
    expect(seen).toHaveLength(2);
    expect(seen[1]).toContain("cursor=c1");
    const ev = toCloseEvents(raw);
    expect(ev.map(e => [e.issue, e.shipped, e.notPlanned])).toEqual([[1, true, false], [2, false, false], [3, false, true]]);
  });
  test("an old issue updated recently does not end the walk, and a page last updated before the window does", () => {
    const win = { lo: Date.parse("2026-12-25T00:00:00Z"), hi: Date.parse("2026-12-31T00:00:00Z") };
    const withUpdated = (n: any, updatedAt: string) => ({ ...n, updatedAt });
    const pages = [
      page([withUpdated(node(1, "2026-11-01T00:00:00Z", null), "2026-12-30T00:00:00Z"), withUpdated(node(2, "2026-12-29T00:00:00Z", null), "2026-12-29T00:00:00Z")], "c1"),
      page([withUpdated(node(3, "2026-12-26T00:00:00Z", null), "2026-12-26T00:00:00Z")], "c2"),
      page([withUpdated(node(4, "2026-12-01T00:00:00Z", null), "2026-12-02T00:00:00Z")], "c3"),
      page([withUpdated(node(5, "2026-12-01T00:00:00Z", null), "2026-12-01T00:00:00Z")], null),
    ];
    let calls = 0;
    const raw = fetchClosedEvents("o/r", win, () => pages[calls++]);
    expect(raw.map(e => e.issue)).toEqual([1, 2, 3, 4]);
    expect(calls).toBe(3);
  });
  test("a page whose pageInfo cannot be read throws rather than ending the walk", () => {
    expect(() => fetchClosedEvents("o/r", null, () => ({ code: 0, err: "", out: JSON.stringify({ data: { repository: { issues: { nodes: [] } } } }) }))).toThrow(/pageInfo/);
  });
  test("a gh failure throws rather than reading as no closes", () => {
    expect(() => fetchClosedEvents("o/r", null, () => ({ code: 1, out: "", err: "boom" }))).toThrow(/gh api graphql failed/);
  });
});
