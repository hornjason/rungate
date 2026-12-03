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
  test("two branches that each appended an entry keep both", () => {
    const base = [c("a", "x")];
    expect(mergeClaims(base, [...base, c("me", "m")], [...base, c("you", "y")]).map(e => e.owner)).toEqual(["a", "me", "you"]);
  });
  test("an owner one side released stays released; an entry only the other side changed survives", () => {
    const base = [c("a", "x"), c("b", "y")];
    const out = mergeClaims(base, [c("b", "y")], [c("a", "x"), c("b", "y2")]);
    expect(out).toEqual([c("b", "y2")]);
  });
  test("an owner changed on both sides takes ours, and never appears twice", () => {
    const base = [c("a", "x")];
    const out = mergeClaims(base, [c("a", "ours")], [c("a", "theirs")]);
    expect(out).toEqual([c("a", "ours")]);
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
  });

  test("with no conflict in the index it refuses, naming why", () => {
    const clean = mkdtempSync(join(tmpdir(), "claims-resolve-clean-"));
    try {
      spawnSync("git", ["-C", clean, "init", "-q", "."]);
      const r = spawnSync("bun", [script, "--project", clean, "--resolve"], { encoding: "utf-8" });
      expect(r.stdout).toContain("not in conflict");
      expect(r.status).not.toBe(0);
    } finally {
      rmSync(clean, { recursive: true, force: true });
    }
  });
});
