/**
 * #3408 item 2: `claim-files --resolve` merges a conflicted specs/file-claims.json by owner.
 * 32 of 63 rungate shepherds hit this conflict and merged the JSON by hand.
 */
import { describe, expect, test } from "bun:test";
import { spawnSync } from "child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { FILE_CLAIMS_PATH } from "../lib/file-claims";
import { mergeClaims } from "../lib/file-claims-resolve";

const REPO = join(import.meta.dir, "..");
const c = (owner: string, ...paths: string[]) => ({ owner, paths, issue: 1 });

describe("#3408: mergeClaims is a three-way merge by owner", () => {
  test("an owner listed twice on one side is a refusal, never a silent drop of the earlier entry", () => {
    const base = [c("a", "x")];
    const out = mergeClaims(base, [c("a", "x"), c("a", "y")], base);
    expect(out.conflicts).toEqual(["a"]);
    expect(out.claims).toEqual([]);
  });
  test("an owner released on one side and modified on the other is a named conflict, not a silent win", () => {
    const base = [c("a", "x")];
    expect(mergeClaims(base, [], [c("a", "y")]).conflicts).toEqual(["a"]);
    expect(mergeClaims(base, [c("a", "y")], []).conflicts).toEqual(["a"]);
  });
  test("two branches that each appended an entry keep both", () => {
    const base = [c("a", "x")];
    expect(mergeClaims(base, [...base, c("me", "m")], [...base, c("you", "y")]).claims.map(e => e.owner)).toEqual(["a", "me", "you"]);
  });
  test("an owner one side released stays released; an entry only the other side changed survives", () => {
    const base = [c("a", "x"), c("b", "y")];
    const out = mergeClaims(base, [c("b", "y")], [c("a", "x"), c("b", "y2")]);
    expect(out.claims).toEqual([c("b", "y2")]);
    expect(out.conflicts).toEqual([]);
  });
  test("an owner changed on both sides to different entries is a conflict, named, never chosen silently", () => {
    const base = [c("a", "x")];
    const out = mergeClaims(base, [c("a", "ours")], [c("a", "theirs")]);
    expect(out.conflicts).toEqual(["a"]);
  });
  test("the same entry with its keys in another order is the same entry", () => {
    const base = [c("a", "x")];
    const reordered = [{ issue: 1, paths: ["x2"], owner: "a" }];
    expect(mergeClaims(base, [c("a", "x2")], reordered)).toEqual({ claims: [c("a", "x2")], conflicts: [] });
  });
  test("an owner both sides released is gone; both sides adding the same owner identically keeps one", () => {
    expect(mergeClaims([c("a", "x")], [], []).claims).toEqual([]);
    expect(mergeClaims([], [c("n", "p")], [c("n", "p")])).toEqual({ claims: [c("n", "p")], conflicts: [] });
  });
});

describe("#3408: claim-files --resolve on a real conflicted merge", () => {
  const script = join(REPO, "scripts", "claim-files.ts");

  test("both entries survive, the file parses, and no conflict markers remain", () => {
    const dir = mkdtempSync(join(tmpdir(), "claims-resolve-"));
    const g = (...a: string[]) => spawnSync("git", ["-C", dir, ...a], { encoding: "utf-8" });
    const write = (claims: unknown[]) => writeFileSync(join(dir, FILE_CLAIMS_PATH), `${JSON.stringify({ claims }, null, 2)}\n`);
    try {
      g("init", "-q", "-b", "trunk", ".");
      g("config", "user.email", "t@t");
      g("config", "user.name", "t");
      mkdirSync(join(dir, "specs"));
      write([c("a", "x")]);
      g("add", "-A");
      g("commit", "-q", "-m", "base");
      g("checkout", "-q", "-b", "other");
      write([c("a", "x"), c("you", "y")]);
      g("commit", "-qam", "you");
      g("checkout", "-q", "trunk");
      write([c("a", "x"), c("me", "m")]);
      g("commit", "-qam", "me");
      expect(g("merge", "other").status, "the fixture must conflict").not.toBe(0);
      expect(readFileSync(join(dir, FILE_CLAIMS_PATH), "utf-8")).toContain("<<<<<<<");

      const r = spawnSync("bun", [script, "--project", dir, "--resolve"], { encoding: "utf-8" });
      expect(r.stdout).toContain("resolved");
      expect(r.status).toBe(0);
      const text = readFileSync(join(dir, FILE_CLAIMS_PATH), "utf-8");
      expect(text).not.toContain("<<<<<<<");
      expect(JSON.parse(text).claims.map((e: { owner: string }) => e.owner)).toEqual(["a", "me", "you"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("a conflict on one owner's own entry refuses and leaves the markers for a person", () => {
    const dir = mkdtempSync(join(tmpdir(), "claims-resolve-both-"));
    const g = (...a: string[]) => spawnSync("git", ["-C", dir, ...a], { encoding: "utf-8" });
    const write = (claims: unknown[]) => writeFileSync(join(dir, FILE_CLAIMS_PATH), `${JSON.stringify({ claims }, null, 2)}\n`);
    try {
      g("init", "-q", "-b", "trunk", ".");
      g("config", "user.email", "t@t");
      g("config", "user.name", "t");
      mkdirSync(join(dir, "specs"));
      write([c("a", "x")]);
      g("add", "-A");
      g("commit", "-q", "-m", "base");
      g("checkout", "-q", "-b", "other");
      write([c("a", "theirs")]);
      g("commit", "-qam", "t");
      g("checkout", "-q", "trunk");
      write([c("a", "ours")]);
      g("commit", "-qam", "o");
      g("merge", "other");
      const r = spawnSync("bun", [script, "--project", dir, "--resolve"], { encoding: "utf-8" });
      expect(r.stdout).toContain("lists an owner more than once, or both sides changed its entry differently; nothing written");
      expect(r.status).not.toBe(0);
      expect(readFileSync(join(dir, FILE_CLAIMS_PATH), "utf-8")).toContain("<<<<<<<");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("--resolve beside another mode is refused", () => {
    const r = spawnSync("bun", [script, "--resolve", "--list"], { encoding: "utf-8" });
    expect(r.stdout).toContain("runs alone");
    expect(r.status).not.toBe(0);
  }, 30_000);

  test("with no conflict in the index it refuses, naming why", () => {
    const clean = mkdtempSync(join(tmpdir(), "claims-resolve-clean-"));
    try {
      spawnSync("git", ["-C", clean, "init", "-q", "."]);
      const r = spawnSync("bun", [script, "--project", clean, "--resolve"], { encoding: "utf-8" });
      expect(r.stdout).toContain("not a both-sides content conflict");
      expect(r.status).not.toBe(0);
    } finally {
      rmSync(clean, { recursive: true, force: true });
    }
  }, 30_000);
});
