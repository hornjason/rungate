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
