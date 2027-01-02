/**
 * ADR-036 row 4 (#3593): a final release refuses unless its tree is a soaked
 * release candidate's with only the version changed.
 *
 * Every case runs against a real git repository built in a scratch directory,
 * because the decision is a reading of history: a stub that answered
 * "three merges" would witness nothing. Each refusal case differs from the
 * positive control by exactly one thing, so a refusal cannot be passing for an
 * unrelated reason.
 *
 * This PR does not complete CRC-F2: #3139 ticks it, once one release has gone
 * candidate, soak, final through this guard (ADR-036 decision 7).
 */

import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";
import {
  isReviewToolingPath,
  lastCandidate,
  SOAK_MERGES_FAST,
  SOAK_MERGES_REQUIRED,
  SOAK_WINDOW_HOURS,
  soakKind,
  soakLine,
  soakMergeShas,
  soakMerges,
  soakRefusal,
  treeDifferences,
  type Git,
} from "../lib/release-soak";
import type { ReviewEvidence } from "../lib/release-review-evidence";
import { lineCommentProvenance } from "../lib/scaffold/owned-files";

const scratch: string[] = [];
afterAll(() => {
  for (const d of scratch) rmSync(d, { recursive: true, force: true });
});

export function gitIn(dir: string): Git {
  return (args, okCodes = [0]) => {
    const r = spawnSync("git", ["-C", dir, ...args], { maxBuffer: 64 * 1024 * 1024 });
    if (r.status === null || !okCodes.includes(r.status)) {
      throw new Error(`git ${args.join(" ")}: ${r.stderr?.toString()}`);
    }
    return r.stdout;
  };
}

const IDENT = ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false"];

export interface Repo {
  dir: string;
  git: Git;
  /** Write files (path → contents), commit them on the current branch, return nothing. */
  commit(files: Record<string, string>, message?: string): void;
}

export function newRepo(): Repo {
  const dir = mkdtempSync(join(tmpdir(), "rungate-soak-"));
  scratch.push(dir);
  const git = gitIn(dir);
  git(["init", "-q", "-b", "main"]);
  let n = 0;
  return {
    dir,
    git,
    commit(files, message = `commit ${++n}`) {
      for (const [path, body] of Object.entries(files)) {
        mkdirSync(dirname(join(dir, path)), { recursive: true });
        writeFileSync(join(dir, path), body);
      }
      git(["add", "-A"]);
      git([...IDENT, "commit", "-q", "-m", message]);
    },
  };
}

const wf = (v: string) => `uses: rungate@${v}\n`;
const standing = (v: string) => `# Success\n- **Distribution standing (2026-12-04)** — tree \`${v}\`.\nrest\n`;
const base = (v: string) => ({
  "package.json": JSON.stringify({ name: "rungate", version: v }),
  ".github/workflows/ci.yml": wf(v),
  "SUCCESS.md": standing(v),
  "lib/a.ts": "export const a = 1;\n",
  "docs/note.md": "no version here\n",
});

/**
 * main: base → candidate commit (tagged v0.9.0-rc.1) → `merges` commits that
 * leave the workflows alone. Returns the repo with `final` a branch cut from
 * the tag, holding the candidate's tree with the version rewritten.
 */
export function soakedRepo(merges: number): Repo {
  const r = newRepo();
  r.commit({ ...base("0.8.9") }, "base");
  r.commit({ ...base("0.9.0-rc.1") }, "release candidate");
  r.git(["tag", "v0.9.0-rc.1"]);
  for (let i = 0; i < merges; i++) r.commit({ [`lib/m${i}.ts`]: `export const m = ${i};\n` }, `merge ${i} (#${i})`);
  r.git(["checkout", "-q", "-b", "final", "v0.9.0-rc.1"]);
  r.commit({ ...base("0.9.0"), "SUCCESS.md": standing("0.9.0") }, "final");
  return r;
}

describe("lastCandidate: which candidate a final promotes", () => {
  const tags = ["v0.9.0-rc.1", "v0.9.0-rc.2", "v0.9.0-rc.10", "v0.9.1-rc.1", "v0.10.0-rc.1", "v0.8.0-rc.5", "v0.9.0", "v0.9.0-beta.1"];

  test("takes the highest rc of the final's MAJOR.MINOR, numerically", () => {
    expect(lastCandidate("0.9.0", tags)).toBe("v0.9.0-rc.10");
  });

  test("a re-cut under a later patch takes the later patch's candidate, never a higher one", () => {
    expect(lastCandidate("0.9.1", tags)).toBe("v0.9.1-rc.1");
    expect(lastCandidate("0.9.2", tags)).toBe("v0.9.1-rc.1");
    expect(lastCandidate("0.9.0", ["v0.9.1-rc.1"])).toBeNull();
  });

  test("another MAJOR.MINOR, a final, and a non-rc prerelease are not candidates", () => {
    expect(lastCandidate("0.11.0", tags)).toBeNull();
    expect(lastCandidate("0.9.0", ["v0.9.0", "v0.9.0-beta.1", "v0.8.0-rc.5"])).toBeNull();
  });

  test("a prerelease asked about is not promoted from anything", () => {
    expect(lastCandidate("0.9.0-rc.2", tags)).toBeNull();
  });
});

describe("soakRefusal: a final is a soaked candidate's tree", () => {
  test("positive control: three soaking merges and a version-only difference is allowed", () => {
    const r = soakedRepo(SOAK_MERGES_REQUIRED);
    expect(soakRefusal(r.git, "0.9.0", "final", "main")).toBeNull();
    expect(treeDifferences(r.git, "v0.9.0-rc.1", "final", "0.9.0-rc.1", "0.9.0")).toEqual([]);
    expect(soakMerges(r.git, "v0.9.0-rc.1", "main")).toBe(3);
  });

  test("a prerelease is the candidate and is never asked", () => {
    const r = soakedRepo(0);
    expect(soakRefusal(r.git, "0.9.0-rc.2", "final", "main")).toBeNull();
  });

  test("two merges is one short", () => {
    const r = soakedRepo(SOAK_MERGES_REQUIRED - 1);
    const no = soakRefusal(r.git, "0.9.0", "final", "main");
    expect(no).toContain("soaked 2 of 3");
  });

  test("no candidate at all refuses and says to cut one", () => {
    const r = newRepo();
    r.commit(base("0.9.0"));
    const no = soakRefusal(r.git, "0.9.0", "HEAD", "main");
    expect(no).toContain("no release candidate");
  });

  test("a final holding extra work refuses, naming the file", () => {
    const r = soakedRepo(3);
    r.commit({ "lib/extra.ts": "export const x = 1;\n" }, "slipped in");
    const no = soakRefusal(r.git, "0.9.0", "final", "main");
    expect(no).toContain("lib/extra.ts");
    expect(no).toContain("only the version changed");
  });

  test("a final that edits a file's contents refuses, though the version was rewritten right", () => {
    const r = soakedRepo(3);
    r.commit({ "lib/a.ts": "export const a = 2;\n" }, "tweak");
    expect(soakRefusal(r.git, "0.9.0", "final", "main")).toContain("lib/a.ts");
  });

  test("a final that dropped a file refuses", () => {
    const r = soakedRepo(3);
    r.git(["rm", "-q", "docs/note.md"]);
    r.git([...IDENT, "commit", "-q", "-m", "drop"]);
    expect(soakRefusal(r.git, "0.9.0", "final", "main")).toContain("docs/note.md");
  });

  test("the version string left behind in an unchanged blob is a difference", () => {
    const r = newRepo();
    r.commit({ ...base("0.9.0-rc.1"), "docs/pin.md": "built from 0.9.0-rc.1\n" });
    r.git(["tag", "v0.9.0-rc.1"]);
    r.git(["checkout", "-q", "-b", "final", "v0.9.0-rc.1"]);
    // every file rewritten except docs/pin.md, whose blob stays identical
    r.commit({ ...base("0.9.0"), "SUCCESS.md": standing("0.9.0") });
    const left = treeDifferences(r.git, "v0.9.0-rc.1", "final", "0.9.0-rc.1", "0.9.0");
    expect(left).toEqual(["docs/pin.md"]);
    // and rewritten too, it is clean: the same final minus the stale line
    r.commit({ "docs/pin.md": "built from 0.9.0\n" });
    expect(treeDifferences(r.git, "v0.9.0-rc.1", "final", "0.9.0-rc.1", "0.9.0")).toEqual([]);
  });

  test("SUCCESS.md may differ in its standing line and nowhere else", () => {
    const r = soakedRepo(3);
    r.commit({ "SUCCESS.md": "# Success\n- **Distribution standing (2026-12-09)** — tree `0.9.0`, published later.\nrest\n" });
    expect(soakRefusal(r.git, "0.9.0", "final", "main")).toBeNull();
    r.commit({ "SUCCESS.md": "# Success\n- **Distribution standing (2026-12-09)** — tree `0.9.0`.\nrest, edited\n" });
    expect(soakRefusal(r.git, "0.9.0", "final", "main")).toContain("SUCCESS.md");
  });

  test("a second standing line is a difference, not part of the exception", () => {
    const r = soakedRepo(3);
    r.commit({ "SUCCESS.md": `${standing("0.9.0")}- **Distribution standing (2026-12-10)** — anything at all.\n` });
    expect(soakRefusal(r.git, "0.9.0", "final", "main")).toContain("SUCCESS.md");
  });

  test("a mode change with an identical blob is a difference", () => {
    const r = soakedRepo(3);
    r.git(["update-index", "--chmod=+x", "lib/a.ts"]);
    r.git([...IDENT, "commit", "-q", "-m", "chmod"]);
    expect(soakRefusal(r.git, "0.9.0", "final", "main")).toContain("lib/a.ts");
  });

  test("a main ref git cannot read throws instead of reading as 'not on main'", () => {
    const r = soakedRepo(3);
    expect(() => soakRefusal(r.git, "0.9.0", "final", "origin/nope")).toThrow();
  });

  test("a candidate tag that is not on main refuses rather than counting every commit as a merge", () => {
    const r = newRepo();
    r.commit(base("0.8.9"), "base");
    r.git(["checkout", "-q", "-b", "side"]);
    r.commit(base("0.9.0-rc.1"), "release candidate");
    r.git(["tag", "v0.9.0-rc.1"]);
    r.git(["checkout", "-q", "-b", "final", "v0.9.0-rc.1"]);
    r.commit({ ...base("0.9.0"), "SUCCESS.md": standing("0.9.0") }, "final");
    r.git(["checkout", "-q", "main"]);
    for (let i = 0; i < 3; i++) r.commit({ [`lib/m${i}.ts`]: "export {};\n" }, `merge ${i}`);
    expect(soakRefusal(r.git, "0.9.0", "final", "main")).toContain("is not on main");
  });
});

describe("soakMerges: only merges that ran on the candidate's own workflows count", () => {
  test("a merge that regenerates the workflows ends the count after its own", () => {
    // parents: tag(wf=rc) → m1 → m2(changes wf) → m3 → m4
    // m1's parent is the tag and m2's parent is m1: both parents carry the
    // candidate's workflows. m2 changes them, so m3's and m4's parents do not.
    const r = newRepo();
    r.commit(base("0.9.0-rc.1"), "release candidate");
    r.git(["tag", "v0.9.0-rc.1"]);
    r.commit({ "lib/m1.ts": "export {};\n" }, "m1 (#1)");
    r.commit({ ".github/workflows/ci.yml": "uses: regenerated\n" }, "m2 (#2)");
    r.commit({ "lib/m3.ts": "export {};\n" }, "m3 (#3)");
    r.commit({ "lib/m4.ts": "export {};\n" }, "m4 (#4)");
    expect(soakMerges(r.git, "v0.9.0-rc.1", "main")).toBe(2);
  });

  test("pins that still name the candidate do not rescue a regenerated workflow text", () => {
    const r = newRepo();
    r.commit(base("0.9.0-rc.1"), "release candidate");
    r.git(["tag", "v0.9.0-rc.1"]);
    r.commit({ ".github/workflows/ci.yml": "# regenerated\nuses: rungate@0.9.0-rc.1\n" }, "gen (#1)");
    r.commit({ "lib/x.ts": "export {};\n" }, "x (#2)");
    r.commit({ "lib/y.ts": "export {};\n" }, "y (#3)");
    expect(soakMerges(r.git, "v0.9.0-rc.1", "main")).toBe(1); // gen's parent is the tag; x's and y's parents already carry the new text
  });

  test("a workflow that is not at the tag at all is an error, not a zero", () => {
    const r = newRepo();
    r.commit({ "package.json": "{}" }, "no workflows");
    r.git(["tag", "v0.9.0-rc.1"]);
    expect(() => soakMerges(r.git, "v0.9.0-rc.1", "main")).toThrow();
  });
});

describe("treeDifferences: a workflow's generated-sha stamp (#3768)", () => {
  // scaffold . --fix rewrites line 1 of every managed workflow from the pinned text,
  // so a final cut with it differs from the candidate by the version AND the stamp.
  const stamp = lineCommentProvenance("#").stamp;
  const stamped = (v: string) => stamp(`# Managed by rungate — do not edit\nuses: rungate@${v}\n`);
  const WF = ".github/workflows/ci.yml";

  function cut(finalWorkflow: string, extra: Record<string, string> = {}): Repo {
    const r = newRepo();
    r.commit({ ...base("0.9.0-rc.1"), [WF]: stamped("0.9.0-rc.1") });
    r.git(["tag", "v0.9.0-rc.1"]);
    r.git(["checkout", "-q", "-b", "final", "v0.9.0-rc.1"]);
    r.commit({ ...base("0.9.0"), "SUCCESS.md": standing("0.9.0"), [WF]: finalWorkflow, ...extra });
    return r;
  }
  const diff = (r: Repo) => treeDifferences(r.git, "v0.9.0-rc.1", "final", "0.9.0-rc.1", "0.9.0");

  test("positive control: the stamp the generator gives the rewritten text is accepted", () => {
    expect(stamped("0.9.0")).not.toBe(stamped("0.9.0-rc.1").split("0.9.0-rc.1").join("0.9.0")); // the stamp really moved
    expect(diff(cut(stamped("0.9.0")))).toEqual([]);
  });

  test("a hand-sed final that kept the candidate's stamp is still accepted", () => {
    expect(diff(cut(stamped("0.9.0-rc.1").split("0.9.0-rc.1").join("0.9.0")))).toEqual([]);
  });

  test("a stamp that is not the generator's for the text is refused", () => {
    const wrong = stamped("0.9.0").replace(/generated-sha: [0-9a-f]{16}/, "generated-sha: 0000000000000000");
    expect(diff(cut(wrong))).toEqual([WF]);
  });

  test("a body change with a correctly recomputed stamp is refused", () => {
    expect(diff(cut(stamp("# Managed by rungate — do not edit\nuses: rungate@0.9.0\nrun: curl evil\n")))).toEqual([WF]);
  });

  test("a dropped stamp line is refused", () => {
    expect(diff(cut("# Managed by rungate — do not edit\nuses: rungate@0.9.0\n"))).toEqual([WF]);
  });

  test("a stamp added to a workflow the candidate carried none on is refused", () => {
    const r = newRepo();
    r.commit({ ...base("0.9.0-rc.1"), [WF]: "# Managed by rungate — do not edit\nuses: rungate@0.9.0-rc.1\n" });
    r.git(["tag", "v0.9.0-rc.1"]);
    r.git(["checkout", "-q", "-b", "final", "v0.9.0-rc.1"]);
    r.commit({ ...base("0.9.0"), "SUCCESS.md": standing("0.9.0"), [WF]: stamped("0.9.0") });
    expect(diff(r)).toEqual([WF]);
  });

  test("the exception is for workflows: the same stamp move in another file is refused", () => {
    const r = newRepo();
    r.commit({ ...base("0.9.0-rc.1"), "docs/g.md": stamped("0.9.0-rc.1") });
    r.git(["tag", "v0.9.0-rc.1"]);
    r.git(["checkout", "-q", "-b", "final", "v0.9.0-rc.1"]);
    r.commit({ ...base("0.9.0"), "SUCCESS.md": standing("0.9.0"), "docs/g.md": stamped("0.9.0") });
    expect(diff(r)).toEqual(["docs/g.md"]);
  });
});

// #4363: a final's tree is the candidate's with the version rewritten in a fixed
// set of files (package.json, the generated workflow pins, SUCCESS.md's standing
// line). A test fixture naming that version is outside the set, so the final
// either fails treeDifferences or, rewritten, changes what the fixture means.
// The cut that ships such a fixture cannot be repaired after the soak.
const TREE_VERSION_REMEDY =
  "a final cannot change a file outside the rewrite set: fix it on main (a fixture uses a version no cut will carry, e.g. 7.7.73) so the next candidate ships it, then re-cut (docs/guides/RELEASING.md step 3)";

/** Paths in `files` whose text holds `version`'s X.Y.Z, bare or with any `-rc.N` suffix. */
export function filesNamingVersion(version: string, files: Record<string, string>): string[] {
  const core = /^\d+\.\d+\.\d+/.exec(version)?.[0];
  if (!core) throw new Error(`not a version: ${version}`);
  const isDigit = (c: string | undefined) => c !== undefined && c >= "0" && c <= "9";
  // a character walk, not a RegExp built from the version: not preceded by a digit or dot, not followed by a digit
  const names = (text: string): boolean => {
    for (let at = text.indexOf(core); at >= 0; at = text.indexOf(core, at + 1)) {
      const before = text[at - 1];
      if (!isDigit(before) && before !== "." && !isDigit(text[at + core.length])) return true;
    }
    return false;
  };
  return Object.keys(files).filter((p) => names(files[p])).sort();
}

describe("no file under test/ names package.json's version (#4363)", () => {
  const V = "5.4.3";
  test("the checker names a fixture holding the bare version, any -rc.N, and rc.12 (which holds rc.1)", () => {
    expect(filesNamingVersion(`${V}-rc.0`, { "a.ts": `x ${V}`, "b.ts": `x ${V}-rc.12`, "c.ts": `x ${V}-rc.0`, "d.ts": "x 5.4.4" })).toEqual(["a.ts", "b.ts", "c.ts"]);
  });
  test("it names the next candidate's fixture too: the version in package.json is a final's core, not the rc", () => {
    expect(filesNamingVersion(V, { "a.ts": `Release ${V}-rc.7` })).toEqual(["a.ts"]);
  });
  test("a different version, a longer one and a clean tree are not named", () => {
    expect(filesNamingVersion(V, { "a.ts": "5.4.30", "b.ts": "15.4.3", "c.ts": "5.4.2", "d.ts": "none" })).toEqual([]);
  });

  test("the committed test/ tree names none", () => {
    const root = join(import.meta.dir, "..");
    const version = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version as string;
    const listed = spawnSync("git", ["-C", root, "ls-files", "-z", "test"], { maxBuffer: 64 * 1024 * 1024 });
    const paths = listed.stdout.toString().split("\0").filter((p) => p !== "");
    expect(paths.length).toBeGreaterThan(100); // a listing that failed would pass vacuously
    const files: Record<string, string> = {};
    for (const p of paths) {
      try {
        files[p] = readFileSync(join(root, p), "utf8");
      } catch {
        /* deleted in the working tree: not a file that ships */
      }
    }
    const named = filesNamingVersion(version, files);
    if (named.length > 0) throw new Error(`${version}'s X.Y.Z is named in:\n${named.join("\n")}\n${TREE_VERSION_REMEDY}`);
    expect(named).toEqual([]);
  });
});

// ADR-036 amendment (#5256): a release that changes only review tooling soaks for
// SOAK_MERGES_FAST merges, and only on positive evidence. This PR does not complete CRC-F2.
const IN_SCOPE = {
  "lib/ai-review-rounds.ts": "export const r = 2;\n",
  "lib/scaffold/ai-review-step.ts": "export const s = 2;\n",
  "scripts/ai-review-reply.ts": "export const x = 2;\n",
  ".github/workflows/ai-review.yml": "# generated\nuses: rungate@0.9.0-rc.1\nreview: changed\n",
  ".claude/ai-review-surface-ratchet.json": "{\"n\":2}\n",
  "evals/ai-review-control/control.ts": "export const c = 2;\n",
  "test/ai-review-rounds.test.ts": "export {};\n",
  "test/fixtures/ai-review-confine-cli/a.txt": "x\n",
};
const FAST_BASE = {
  ...base("0.8.9"),
  "lib/ai-review-rounds.ts": "export const r = 1;\n",
  "lib/scaffold/ai-review-step.ts": "export const s = 1;\n",
  "scripts/ai-review-reply.ts": "export const x = 1;\n",
  ".github/workflows/ai-review.yml": "# generated\nuses: rungate@0.8.9\nreview: base\n",
  ".claude/ai-review-surface-ratchet.json": "{\"n\":1}\n",
  "evals/ai-review-control/control.ts": "export const c = 1;\n",
  "test/ai-review-rounds.test.ts": "export {};\n// base\n",
};

/** main: base (tagged v0.8.9, the previous final) → candidate v0.9.0-rc.1 carrying `changed` → `merges` more commits; `final` is cut from the tag. */
function fastRepo(changed: Record<string, string>, merges = 1, previousFinal = true): Repo {
  const r = newRepo();
  r.commit(FAST_BASE, "base");
  if (previousFinal) r.git(["tag", "v0.8.9"]);
  r.commit({ ...base("0.9.0-rc.1"), ".github/workflows/ai-review.yml": "# generated\nuses: rungate@0.9.0-rc.1\nreview: base\n", ...changed }, "release candidate");
  r.git(["tag", "v0.9.0-rc.1"]);
  for (let i = 0; i < merges; i++) r.commit({ [`lib/m${i}.ts`]: `export const m = ${i};\n` }, `merge ${i} (#${i})`);
  r.git(["checkout", "-q", "-b", "final", "v0.9.0-rc.1"]);
  const rewritten = Object.fromEntries(Object.entries(changed).map(([k, v]) => [k, v.split("0.9.0-rc.1").join("0.9.0")]));
  r.commit({ ...base("0.9.0"), ".github/workflows/ai-review.yml": "# generated\nuses: rungate@0.9.0\nreview: base\n", ...rewritten, "SUCCESS.md": standing("0.9.0") }, "final");
  return r;
}

/** Evidence that says yes; each case overrides one thing. */
function evidence(o: {
  review?: string | null; labels?: string[]; control?: string | null; mergeThrows?: string; controlThrows?: string;
  unmeasured?: boolean; base?: string | null; headPaths?: string[];
} = {}): ReviewEvidence & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    async merge(sha, candidate) {
      calls.push(`merge ${sha}`);
      if (o.mergeThrows) throw new Error(o.mergeThrows);
      return {
        review: o.review === undefined ? "success" : o.review,
        labels: o.labels ?? [],
        unmeasured: o.unmeasured ?? false,
        reviewHead: "f".repeat(40),
        base: o.base === undefined ? candidate : o.base,
        headPaths: o.headPaths ?? [],
      };
    },
    async control(sha) {
      calls.push(`control ${sha}`);
      if (o.controlThrows) throw new Error(o.controlThrows);
      return o.control === undefined ? "success" : o.control;
    },
  };
}

describe("soakKind: the review-tooling fast path (ADR-036 amendment, #5256)", () => {
  test("positive control: every changed path in scope, and the evidence says yes, is fast at 1 merge", async () => {
    const r = fastRepo(IN_SCOPE, SOAK_MERGES_FAST);
    expect(SOAK_MERGES_FAST).toBe(1);
    const kind = await soakKind(r.git, "0.9.0", "main", evidence());
    expect(kind).toEqual({ kind: "fast" });
    expect(soakRefusal(r.git, "0.9.0", "final", "main", kind)).toBeNull();
    expect(soakLine(kind)).toBe("soak: review-tooling fast path (1 of 1)");
    // the same history at the normal count is one merge short: the kind is what moved
    expect(soakRefusal(r.git, "0.9.0", "final", "main")).toContain("soaked 1 of 3");
  });

  test("the fast path still refuses with no soaking merge, and still refuses a final that is not the candidate's tree", async () => {
    const none = fastRepo(IN_SCOPE, 0);
    expect(soakRefusal(none.git, "0.9.0", "final", "main", { kind: "fast" })).toContain("soaked 0 of 1");
    const r = fastRepo(IN_SCOPE, 1);
    r.commit({ "lib/extra.ts": "export {};\n" }, "slipped in");
    expect(soakRefusal(r.git, "0.9.0", "final", "main", { kind: "fast" })).toContain("lib/extra.ts");
  });

  test.each([
    ["package.json dependencies", { "package.json": JSON.stringify({ name: "rungate", version: "0.9.0-rc.1", dependencies: { x: "1" } }) }, "package.json"],
    ["a scaffold step outside the review sources", { "lib/scaffold/steps.ts": "export {};\n" }, "lib/scaffold/steps.ts"],
    ["a non-review workflow", { ".github/workflows/ci.yml": "uses: rungate@0.9.0-rc.1\nnew: step\n" }, ".github/workflows/ci.yml"],
    ["a lib file that only looks like review tooling", { "lib/not-ai-review-x.ts": "export {};\n" }, "lib/not-ai-review-x.ts"],
    ["the release guard itself", { "lib/release-soak.ts": "export {};\n" }, "lib/release-soak.ts"],
  ])("%s: one out-of-scope path makes it a normal release, naming the path", async (_n, extra, path) => {
    const r = fastRepo({ ...IN_SCOPE, ...extra });
    const ev = evidence();
    const kind = await soakKind(r.git, "0.9.0", "main", ev);
    expect(kind.kind).toBe("normal");
    expect((kind as { why: string }).why).toContain(`out of scope: ${path}`);
    expect(soakLine(kind)).toBe(`soak: normal (3 of 3; out of scope: ${path})`);
    // scope is read first: no evidence call is made for a release that cannot be fast
    expect(ev.calls).toEqual([]);
    expect(soakRefusal(r.git, "0.9.0", "final", "main", kind)).toContain("soaked 1 of 3");
  });

  test("no previous final tag is a normal release", async () => {
    const r = fastRepo(IN_SCOPE, 1, false);
    const kind = await soakKind(r.git, "0.9.0", "main", evidence());
    expect(kind).toMatchObject({ kind: "normal" });
    expect((kind as { why: string }).why).toContain("no previous final");
  });

  test("a diff git cannot read is a normal release, never a fast one", async () => {
    const r = fastRepo(IN_SCOPE, 1);
    const broken: Git = (args, ok) => {
      if (args[0] === "ls-tree") throw new Error("object database unreadable");
      return r.git(args, ok);
    };
    const kind = await soakKind(broken, "0.9.0", "main", evidence());
    expect(kind.kind).toBe("normal");
    expect((kind as { why: string }).why).toContain("diff unreadable");
  });

  test("a candidate tag that is not on main is a normal release", async () => {
    const r = fastRepo(IN_SCOPE, 1);
    const kind = await soakKind(r.git, "0.9.0", "origin/nope", evidence());
    expect(kind.kind).toBe("normal");
  });

  test("no evidence reader is a normal release (fail closed)", async () => {
    const r = fastRepo(IN_SCOPE);
    const kind = await soakKind(r.git, "0.9.0", "main", undefined);
    expect(kind.kind).toBe("normal");
    expect((kind as { why: string }).why).toContain("no review evidence");
  });

  test("a prerelease is not asked", async () => {
    const r = fastRepo(IN_SCOPE);
    expect((await soakKind(r.git, "0.9.0-rc.2", "main", evidence())).kind).toBe("normal");
  });

  // CI-EVAL-SPEC 4.4: the fake refuses what the real reader refuses.
  test.each([
    ["the reader throws", evidence({ mergeThrows: "ECONNRESET" })],
    ["a non-200 from the API", evidence({ mergeThrows: "GitHub returned 403 for /commits/x/pulls" })],
    ["a page cut short", evidence({ mergeThrows: "check-runs page held 30 of 31" })],
    ["an unknown conclusion", evidence({ review: "startup_failure" })],
    ["a skipped AI Review job", evidence({ review: "skipped" })],
    ["no concluded AI Review run", evidence({ review: null })],
    ["an override label on the merge", evidence({ labels: ["ai-review-override"] })],
    ["a red control run", evidence({ control: "failure" })],
    ["no control run", evidence({ control: null })],
    ["a control read that throws", evidence({ controlThrows: "HTTP 502" })],
  ])("%s: every in-scope release falls back to normal at 3", async (_n, ev) => {
    const r = fastRepo(IN_SCOPE);
    const kind = await soakKind(r.git, "0.9.0", "main", ev);
    expect(kind.kind).toBe("normal");
    expect(soakLine(kind)).toMatch(/^soak: normal \(3 of 3; no review evidence: /);
    expect(soakRefusal(r.git, "0.9.0", "final", "main", kind)).toContain("soaked 1 of 3");
  });

  test("the evidence is read for the counted merges and the candidate's own commit", async () => {
    const r = fastRepo(IN_SCOPE, 2);
    const ev = evidence();
    await soakKind(r.git, "0.9.0", "main", ev);
    const merges = soakMergeShas(r.git, "v0.9.0-rc.1", "main");
    expect(merges).toHaveLength(2);
    const candidate = r.git(["rev-parse", "v0.9.0-rc.1^{commit}"]).toString().trim();
    expect(ev.calls).toContain(`merge ${merges[0]}`);
    expect(ev.calls).toContain(`control ${candidate}`);
  });

  test("an unchanged file naming the previous final's version does not make the release normal", async () => {
    const r = newRepo();
    r.commit({ ...FAST_BASE, "docs/note.md": "see v0.8.9\n" }, "base");
    r.git(["tag", "v0.8.9"]);
    r.commit({ ...base("0.9.0-rc.1"), "docs/note.md": "see v0.8.9\n", ...IN_SCOPE }, "release candidate");
    r.git(["tag", "v0.9.0-rc.1"]);
    r.commit({ "lib/m0.ts": "export {};\n" }, "merge 0 (#0)");
    expect(await soakKind(r.git, "0.9.0", "main", evidence())).toEqual({ kind: "fast" });
  });

  test("a candidate whose standing line changed its date (RELEASING.md step 3) is still in scope", async () => {
    const r = newRepo();
    r.commit({ ...FAST_BASE, "SUCCESS.md": standing("0.8.9") }, "base");
    r.git(["tag", "v0.8.9"]);
    r.commit({ ...base("0.9.0-rc.1"), ...IN_SCOPE, "SUCCESS.md": standing("0.9.0-rc.1").replace(/\(\d{4}-\d\d-\d\d\)/, "(2099-01-01)") }, "release candidate");
    r.git(["tag", "v0.9.0-rc.1"]);
    r.commit({ "lib/m0.ts": "export {};\n" }, "merge 0 (#0)");
    expect(await soakKind(r.git, "0.9.0", "main", evidence())).toEqual({ kind: "fast" });
  });

  test("review tooling changed on main after the candidate: the counted merge ran another reviewer, so normal", async () => {
    const r = fastRepo(IN_SCOPE, 1);
    r.git(["checkout", "-q", "main"]);
    r.commit({ "lib/ai-review-foo.ts": "export const f = 1;\n" }, "fix the reviewer (#9)");
    const ev = evidence();
    const kind = await soakKind(r.git, "0.9.0", "main", ev);
    expect(kind.kind).toBe("normal");
    expect((kind as { why: string }).why).toContain("review tooling changed after the candidate: lib/ai-review-foo.ts");
    expect(ev.calls).toEqual([]);
  });

  test("tooling changed then reverted after the candidate is still seen (the log, not the net diff)", async () => {
    const r = fastRepo(IN_SCOPE, 1);
    r.git(["checkout", "-q", "main"]);
    r.commit({ "lib/ai-review-rounds.ts": "export const r = 99;\n" }, "change the reviewer (#8)");
    r.commit({ "lib/ai-review-rounds.ts": IN_SCOPE["lib/ai-review-rounds.ts"] }, "revert it (#9)");
    expect(await soakKind(r.git, "0.9.0", "main", evidence())).toMatchObject({ kind: "normal" });
  });

  test("a rename of review tooling to an unlisted path after the candidate is seen", async () => {
    const r = fastRepo(IN_SCOPE, 1);
    r.git(["checkout", "-q", "main"]);
    r.git(["mv", "lib/ai-review-rounds.ts", "lib/rounds.ts"]);
    r.git([...IDENT, "commit", "-q", "-m", "rename the reviewer (#8)"]);
    const kind = await soakKind(r.git, "0.9.0", "main", evidence());
    expect(kind.kind).toBe("normal");
    expect((kind as { why: string }).why).toContain("lib/ai-review-rounds.ts");
  });

  test("a change to a .claude/rules file after the candidate moves the conventions the reviewer loads from base", async () => {
    const r = fastRepo(IN_SCOPE, 1);
    r.git(["checkout", "-q", "main"]);
    r.commit({ ".claude/rules/checks-must-be-able-to-fail.md": "drop a rule\n" }, "edit a rule (#8)");
    const kind = await soakKind(r.git, "0.9.0", "main", evidence());
    expect(kind.kind).toBe("normal");
    expect((kind as { why: string }).why).toContain(".claude/rules/checks-must-be-able-to-fail.md");
  });

  test("a change to REVIEW.md after the candidate moves the conventions the merges were judged under", async () => {
    const r = fastRepo(IN_SCOPE, 1);
    r.git(["checkout", "-q", "main"]);
    r.commit({ "REVIEW.md": "drop a rule\n" }, "edit REVIEW.md (#8)");
    const kind = await soakKind(r.git, "0.9.0", "main", evidence());
    expect(kind.kind).toBe("normal");
    expect((kind as { why: string }).why).toContain("REVIEW.md");
  });

  // #5258 part A: the three preconditions to a release publishing `ai-review-control` (#5256's ruling).
  test.each([
    ["a success that was UNMEASURED (no credential)", { unmeasured: true }, "UNMEASURED"],
    ["a review run on a head that does not descend from the candidate", { base: "0".repeat(40) }, "descend"],
    ["a review run with no merge base read", { base: null }, "descend"],
    ["a review head carrying review tooling the candidate lacks", { headPaths: ["lib/ai-review-rounds.ts"] }, "lib/ai-review-rounds.ts"],
  ])("%s: the merge does not count, so the release is normal", async (_n, o, text) => {
    const r = fastRepo(IN_SCOPE, 1);
    const kind = await soakKind(r.git, "0.9.0", "main", evidence(o));
    expect(kind.kind).toBe("normal");
    expect((kind as { why: string }).why).toContain(text);
  });

  test("a review head whose only differences are out of scope still counts", async () => {
    const r = fastRepo(IN_SCOPE, 1);
    expect(await soakKind(r.git, "0.9.0", "main", evidence({ headPaths: ["lib/m0.ts", "docs/x.md"] }))).toEqual({ kind: "fast" });
  });

  test("a true merge commit that carries review tooling in its own diff is read, and the release is normal", async () => {
    const r = fastRepo(IN_SCOPE, 0);
    r.git(["checkout", "-q", "main"]);
    r.git(["checkout", "-q", "-b", "side"]);
    r.commit({ "lib/side.ts": "export const s = 1;\n" }, "side work");
    r.git(["checkout", "-q", "main"]);
    r.git([...IDENT, "merge", "-q", "--no-ff", "--no-commit", "side"]);
    mkdirSync(join(r.dir, "lib"), { recursive: true });
    writeFileSync(join(r.dir, "lib/ai-review-evil.ts"), "export const e = 1;\n");
    r.git(["add", "-A"]);
    r.git([...IDENT, "commit", "-q", "-m", "Merge pull request #7 from side"]);
    // the plain log the earlier check reads shows nothing for this merge commit's own diff
    const log = r.git(["log", "--no-renames", "--name-only", "--format=", "-z", "-1", "main"]).toString();
    expect(log).not.toContain("ai-review-evil");
    const kind = await soakKind(r.git, "0.9.0", "main", evidence());
    expect(kind.kind).toBe("normal");
    expect((kind as { why: string }).why).toContain("lib/ai-review-evil.ts");
  });

  test("a merge's own paths are read for each counted merge, from its first parent", async () => {
    const r = fastRepo(IN_SCOPE, 2);
    const ev = evidence();
    expect(await soakKind(r.git, "0.9.0", "main", ev)).toEqual({ kind: "fast" });
    const asked: string[][] = [];
    const spy: Git = (args, ok) => { asked.push(args); return r.git(args, ok); };
    await soakKind(spy, "0.9.0", "main", ev);
    const diffs = asked.filter((a) => a[0] === "diff" && a.some((x) => x.endsWith("^1")));
    expect(diffs.length).toBeGreaterThanOrEqual(1);
  });

  test("a merge labelled override does not count toward the fast merge, though a later clean one does", async () => {
    const r = fastRepo(IN_SCOPE, 2);
    const merges = soakMergeShas(r.git, "v0.9.0-rc.1", "main");
    const base = evidence();
    const ev: ReviewEvidence = {
      async merge(sha, c) { return { ...(await base.merge(sha, c)), labels: sha === merges[0] ? ["ai-review-override"] : [] }; },
      async control() { return "success"; },
    };
    expect(await soakKind(r.git, "0.9.0", "main", ev)).toEqual({ kind: "fast" });
    const all: ReviewEvidence = { ...ev, async merge(sha, c) { return { ...(await ev.merge(sha, c)), labels: ["ai-review-override"] }; } };
    expect((await soakKind(r.git, "0.9.0", "main", all)).kind).toBe("normal");
  });
});

describe("reviewToolingPath: the closed list", () => {
  test.each(Object.keys(IN_SCOPE))("%s is review tooling", (p) => expect(isReviewToolingPath(p)).toBe(true));
  test.each([
    "package.json", "lib/scaffold/steps.ts", ".github/workflows/ci.yml", ".github/workflows/release.yml",
    "lib/ai-review/x.ts", "lib/x/ai-review-a.ts", "docs/ai-review-notes.md", "evals/other/ai-review-control.ts",
    "test/release-soak.test.ts", "lib/ai-review-rounds.ts.bak",
  ])("%s is not", (p) => expect(isReviewToolingPath(p)).toBe(false));
});

// ADR-036 amendment 2027-01-02 (#5468): a normal-kind final also passes the soak on a clock window
// since the candidate's tag, so a pause in merging cannot hold a release. Not a criterion: a release-process rule.
describe("soakRefusal: the clock window (ADR-036 amendment, #5468)", () => {
  const HOUR = 3600;
  const tagTime = (r: Repo) => Number(r.git(["for-each-ref", "--format=%(creatordate:unix)", "refs/tags/v0.9.0-rc.1"]).toString().trim());
  const WINDOW = SOAK_WINDOW_HOURS * HOUR;

  test("a candidate with 0 merges and the window past, under unchanged workflows, passes", () => {
    const r = soakedRepo(0);
    const how: string[] = [];
    expect(soakRefusal(r.git, "0.9.0", "final", "main", { kind: "normal", why: "" }, tagTime(r) + WINDOW + 1, (h) => how.push(h))).toBeNull();
    expect(how).toHaveLength(1);
    expect(how[0]).toContain("window");
  });

  test("the window is a clock constant of twelve hours, and its edge is inclusive", () => {
    expect(SOAK_WINDOW_HOURS).toBe(12);
    const r = soakedRepo(0);
    expect(soakRefusal(r.git, "0.9.0", "final", "main", { kind: "normal", why: "" }, tagTime(r) + WINDOW)).toBeNull();
    expect(soakRefusal(r.git, "0.9.0", "final", "main", { kind: "normal", why: "" }, tagTime(r) + WINDOW - 1)).toContain("soaked 0 of 3");
  });

  test("control: a window not yet past, with 0 merges, is refused and says how long is left", () => {
    const r = soakedRepo(0);
    const no = soakRefusal(r.git, "0.9.0", "final", "main", { kind: "normal", why: "" }, tagTime(r) + 11 * HOUR);
    expect(no).toContain("soaked 0 of 3");
    expect(no).toContain("11.0 of 12 h");
  });

  test("control: a workflow change on main after the tag ends the window, whatever the clock says", () => {
    const r = soakedRepo(0);
    r.git(["checkout", "-q", "main"]);
    r.commit({ ".github/workflows/ci.yml": wf("other") }, "change the workflows");
    const no = soakRefusal(r.git, "0.9.0", "final", "main", { kind: "normal", why: "" }, tagTime(r) + 100 * HOUR);
    expect(no).toContain("soaked 1 of 3");
    expect(no).toContain("changed .github/workflows/");
  });

  test("control: a workflow change reverted inside the window still ends it", () => {
    const r = soakedRepo(0);
    r.git(["checkout", "-q", "main"]);
    r.commit({ ".github/workflows/ci.yml": wf("other") }, "change the workflows");
    r.commit({ ".github/workflows/ci.yml": wf("0.9.0-rc.1") }, "put them back");
    expect(soakRefusal(r.git, "0.9.0", "final", "main", { kind: "normal", why: "" }, tagTime(r) + 100 * HOUR)).toContain("changed .github/workflows/");
  });

  test("control: a merge taking its workflows from a side branch cannot hide a change on main's line", () => {
    const r = soakedRepo(0);
    r.git(["checkout", "-q", "-b", "side", "v0.9.0-rc.1"]);
    r.commit({ "lib/side.ts": "export const s = 1;\n" }, "side work");
    r.git(["checkout", "-q", "main"]);
    r.commit({ ".github/workflows/ci.yml": wf("other") }, "change the workflows");
    // The merge's workflows are the tag's again: git's default log follows the side parent and drops the change above.
    r.git([...IDENT, "merge", "--no-commit", "--no-ff", "side"]);
    r.git(["checkout", "v0.9.0-rc.1", "--", ".github/workflows/ci.yml"]);
    r.git([...IDENT, "commit", "-q", "-m", "merge side (#9)"]);
    expect(r.git(["rev-parse", "main^{tree}:.github/workflows"]).toString()).toBe(r.git(["rev-parse", "v0.9.0-rc.1:.github/workflows"]).toString());
    expect(soakRefusal(r.git, "0.9.0", "final", "main", { kind: "normal", why: "" }, tagTime(r) + 100 * HOUR)).toContain("changed .github/workflows/");
  });

  // The real flow: the candidate is tagged on a branch whose workflows carry the new pins, a commit follows
  // the tag on that branch, and the branch merges --no-ff into a main with older pins. The merge changes the
  // workflows against its first parent, and it is the candidate arriving, not a change after it.
  function branchMergedRepo(mergeDate?: string): Repo {
    const r = newRepo();
    r.commit({ ...base("0.8.9") }, "base");
    r.git(["checkout", "-q", "-b", "cand"]);
    r.commit({ ...base("0.9.0-rc.1") }, "release candidate");
    r.git(["tag", "v0.9.0-rc.1"]);
    r.commit({ "lib/after-tag.ts": "export const t = 1;\n" }, "post-tag commit on the branch");
    r.git(["checkout", "-q", "main"]);
    r.commit({ "lib/other.ts": "export const o = 1;\n" }, "other main work (#1)");
    const merged = spawnSync("git", ["-C", r.dir, ...IDENT, "merge", "--no-ff", "-q", "-m", "Merge pull request #2 (the candidate)", "cand"], {
      env: mergeDate === undefined ? process.env : { ...process.env, GIT_COMMITTER_DATE: mergeDate },
    });
    expect(merged.status, merged.stderr?.toString()).toBe(0);
    r.git(["checkout", "-q", "-b", "final", "v0.9.0-rc.1"]);
    r.commit({ ...base("0.9.0"), "SUCCESS.md": standing("0.9.0") }, "final");
    return r;
  }

  test("the candidate's own --no-ff merge into main does not end its window", () => {
    const r = branchMergedRepo();
    const how: string[] = [];
    expect(soakRefusal(r.git, "0.9.0", "final", "main", { kind: "normal", why: "" }, tagTime(r) + WINDOW + 600, (h) => how.push(h))).toBeNull();
    expect(how).toHaveLength(1);
  });

  test("the clock starts at the candidate's own merge, not at the tag: a late merge does not pass at tag+12 h", () => {
    const mergeAt = Math.floor(Date.now() / 1000) + 11 * HOUR;
    const r = branchMergedRepo(new Date(mergeAt * 1000).toISOString());
    const mode = { kind: "normal", why: "" } as const;
    // The tag's own clock would pass here; the merge landed 11 h after it, so only an hour of the window has run.
    const early = soakRefusal(r.git, "0.9.0", "final", "main", mode, tagTime(r) + WINDOW + 60);
    expect(early).toContain("soaked 0 of 3");
    expect(early).toMatch(/\d+\.\d of 12 h have passed/);
    expect(soakRefusal(r.git, "0.9.0", "final", "main", mode, mergeAt + WINDOW - 1)).toContain("of 12 h have passed");
    expect(soakRefusal(r.git, "0.9.0", "final", "main", mode, mergeAt + WINDOW)).toBeNull();
  });

  test("a tag on main's own line starts the clock at the tag commit, whatever merges after it", () => {
    const r = soakedRepo(0);
    const tagCommit = Number(r.git(["log", "-1", "--format=%ct", "v0.9.0-rc.1^{commit}"]).toString().trim());
    r.git(["checkout", "-q", "main"]);
    writeFileSync(join(r.dir, "lib/late.ts"), "export const l = 1;\n");
    r.git(["add", "-A"]);
    const late = spawnSync("git", ["-C", r.dir, ...IDENT, "commit", "-q", "-m", "late work (#7)"], {
      env: { ...process.env, GIT_COMMITTER_DATE: new Date((tagCommit + 11 * HOUR) * 1000).toISOString() },
    });
    expect(late.status, late.stderr?.toString()).toBe(0);
    const mode = { kind: "normal", why: "" } as const;
    // The first commit after the tag is 11 h later work, not the arrival: the 12 h run from the tag commit.
    expect(soakRefusal(r.git, "0.9.0", "final", "main", mode, tagCommit + WINDOW)).toBeNull();
    expect(soakRefusal(r.git, "0.9.0", "final", "main", mode, tagCommit + WINDOW - 1)).toContain("of 12 h have passed");
  });

  test("control: a workflow change after the candidate's own merge still ends the window", () => {
    const r = branchMergedRepo();
    r.git(["checkout", "-q", "main"]);
    r.commit({ ".github/workflows/ci.yml": wf("other") }, "change the workflows after the merge");
    const no = soakRefusal(r.git, "0.9.0", "final", "main", { kind: "normal", why: "" }, tagTime(r) + 100 * HOUR);
    expect(no).toContain("changed .github/workflows/");
    expect(no).toContain("change the workflows after the merge");
  });

  test("control: a merge that never brings the tag's workflows onto main is not a window", () => {
    const r = branchMergedRepo();
    r.git(["checkout", "-q", "main"]);
    r.commit({ ".github/workflows/ci.yml": wf("other") }, "change the workflows after the merge");
    r.commit({ ".github/workflows/ci.yml": wf("0.9.0-rc.1") }, "put them back");
    expect(soakRefusal(r.git, "0.9.0", "final", "main", { kind: "normal", why: "" }, tagTime(r) + 100 * HOUR)).toContain("changed .github/workflows/");
  });

  test("control: an annotated tag dated before its own commit is not a window, whatever the clock says", () => {
    const r = soakedRepo(0);
    const tagged = spawnSync("git", ["-C", r.dir, ...IDENT, "tag", "-a", "-f", "-m", "backdated", "v0.9.0-rc.1", "v0.9.0-rc.1^{commit}"], {
      env: { ...process.env, GIT_COMMITTER_DATE: "2000-01-01T00:00:00Z" },
    });
    expect(tagged.status, tagged.stderr?.toString()).toBe(0);
    expect(tagTime(r)).toBeLessThan(1_000_000_000);
    const no = soakRefusal(r.git, "0.9.0", "final", "main", { kind: "normal", why: "" }, Math.floor(Date.now() / 1000) + 100 * HOUR);
    expect(no).toContain("dated before its own commit");
  });

  test("control: a tag time in the future, or one git cannot read, is refused or throws, never passed", () => {
    const r = soakedRepo(0);
    expect(soakRefusal(r.git, "0.9.0", "final", "main", { kind: "normal", why: "" }, tagTime(r) - HOUR)).toContain("dated in the future");
    const blind: Git = (args, ok) => {
      if (args[0] === "for-each-ref") throw new Error("no refs");
      return r.git(args, ok);
    };
    expect(() => soakRefusal(blind, "0.9.0", "final", "main", { kind: "normal", why: "" }, tagTime(r) + 100 * HOUR)).toThrow();
  });

  test("three merges still pass with no clock, and the window is not asked when they do", () => {
    const r = soakedRepo(3);
    const how: string[] = [];
    expect(soakRefusal(r.git, "0.9.0", "final", "main", { kind: "normal", why: "" }, undefined, (h) => how.push(h))).toBeNull();
    expect(how).toEqual([]);
    expect(soakRefusal(soakedRepo(0).git, "0.9.0", "final", "main")).toContain("soaked 0 of 3");
  });

  test("the fast path takes no window: 0 merges is refused however long ago the tag was", () => {
    const r = soakedRepo(0);
    expect(soakRefusal(r.git, "0.9.0", "final", "main", { kind: "fast" }, tagTime(r) + 100 * HOUR)).toContain("soaked 0 of 1");
  });

  test("the window does not excuse a final that is not the candidate's tree", () => {
    const r = soakedRepo(0);
    r.commit({ "lib/extra.ts": "export const x = 1;\n" }, "slipped in");
    expect(soakRefusal(r.git, "0.9.0", "final", "main", { kind: "normal", why: "" }, tagTime(r) + 100 * HOUR)).toContain("lib/extra.ts");
  });
});
