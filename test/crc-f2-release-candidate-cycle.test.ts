/**
 * CRC-F2: New behaviour ships behind a flag, internal users first.
 *
 * ADR-036 decision 7: the criterion is ticked once one release has gone
 * candidate, soak, final through the guard. Version 0.8.59 did, and the
 * record below names both release runs. A consumer runs `bunx rungate
 * scaffold` against npm's `latest`, so a version that reaches `latest` only
 * after this repository's own workflows ran it as a candidate on `next` is
 * the "internal users first" the criterion asks for, held by default, with no
 * pin to set.
 *
 * What this reads. Always: the record is internally consistent (the candidate
 * is a prerelease of the final's version and older than it; `distTagFor` maps
 * the two versions to the dist-tags the record states, which the test does not
 * read from npm), and the scaffold's one dependency range admits both versions.
 * When the three commits the record names are in the checkout (otherwise that
 * case is skipped): this repository's own review workflow pinned the candidate
 * at the candidate's commit and through the soak and the final at the final,
 * the guard's own reading of 0.8.59 against `main` as it stood at the release
 * accepts it, and the same final promoted with no soaking merge is refused.
 *
 * What it cannot see is GitHub or npm. The run ids and the commands in the
 * record are the pointers; `gh run view <id> --json conclusion` and
 * `npm view rungate time` read what is behind them.
 *
 * What was broken to prove it can fail: see the mutant cases below, which
 * differ from the positive control by exactly one thing each.
 */

import { describe, expect, test } from "bun:test";
import { spawnSync } from "child_process";
import { distTagFor, satisfiesCaret } from "../lib/release-preflight";
import { SOAK_MERGES_REQUIRED, soakMerges, soakRefusal, type Git } from "../lib/release-soak";
import { harnessDevDepRange } from "../lib/scaffold/steps";

/** One release that went candidate, soak, final. Facts read 2026-12-07. */
export const CYCLE = {
  final: { version: "0.8.59", run: 47776975455, distTag: "latest", tag: "v0.8.59", commit: "3e819a88c03f8813fa9193d854b16c682902a565" },
  candidate: { version: "0.8.59-rc.0", run: 47732331273, distTag: "next", tag: "v0.8.59-rc.0", commit: "84fb995fcc7e8c7e69661ecb2981a9cffcf41197" },
  /** `main` as the final's preflight saw it (the last first-parent commit before 2026-12-07T08:03Z). */
  mainAtFinal: "6965fa53b9abf7928562023f9f5d66b70ef76c77",
  /** Merges onto main since the candidate, while main's workflows were the candidate's: what `soakMerges` read. */
  soakingMerges: 3,
  /** npm's publish times, `npm view rungate time`: the candidate first, the final after the soak. */
  publishedAt: { candidate: "2026-12-07T02:20:40.455Z", final: "2026-12-07T08:30:34.935Z" },
} as const;

const git: Git = (args, okCodes = [0]) => {
  const r = spawnSync("git", args, { maxBuffer: 64 * 1024 * 1024 });
  if (r.status === null || !okCodes.includes(r.status)) throw new Error(`git ${args.join(" ")}: ${r.stderr?.toString()}`);
  return r.stdout;
};
const REPLAYABLE = [CYCLE.candidate.commit, CYCLE.final.commit, CYCLE.mainAtFinal].every(
  sha => spawnSync("git", ["cat-file", "-e", `${sha}^{commit}`]).status === 0,
);

const prerelease = (v: string) => /^\d+\.\d+\.\d+-/.test(v);
const baseOf = (v: string) => v.replace(/-.*$/, "");

describe("CRC-F2: new behaviour ships behind a flag, internal users first", () => {
  test("CRC-F2: the record is a candidate on next, then its final on latest, after a soak", () => {
    const { candidate, final } = CYCLE;
    expect(prerelease(candidate.version)).toBe(true);
    expect(prerelease(final.version)).toBe(false);
    expect(baseOf(candidate.version), "the candidate must be a prerelease of the final's version").toBe(final.version);
    expect(Bun.semver.order(candidate.version, final.version), "a candidate is older than its final").toBe(-1);

    // The dist-tag the guard computes is the one the record says the
    // registry holds: the candidate moved `next`, the final moved `latest`.
    expect(distTagFor(candidate.version)).toBe(candidate.distTag);
    expect(distTagFor(final.version)).toBe(final.distTag);
    expect(candidate.distTag).not.toBe(final.distTag);

    // Two different release runs, the candidate's first, and a soak between.
    expect(candidate.run).not.toBe(final.run);
    expect(candidate.run).toBeLessThan(final.run);
    expect(Date.parse(CYCLE.publishedAt.candidate)).toBeLessThan(Date.parse(CYCLE.publishedAt.final));
    expect(CYCLE.soakingMerges).toBeGreaterThanOrEqual(SOAK_MERGES_REQUIRED);
  });

  test("CRC-F2: one dependency range admits both the candidate and its final", () => {
    const range = harnessDevDepRange(CYCLE.final.version);
    expect(satisfiesCaret(CYCLE.candidate.version, range), `${range} must admit ${CYCLE.candidate.version}`).toBe(true);
    expect(satisfiesCaret(CYCLE.final.version, range), `${range} must admit ${CYCLE.final.version}`).toBe(true);
    // The candidate's own scaffold emits a range too: it must admit itself and its final.
    const own = harnessDevDepRange(CYCLE.candidate.version);
    expect(satisfiesCaret(CYCLE.candidate.version, own), `${own} must admit ${CYCLE.candidate.version}`).toBe(true);
    expect(satisfiesCaret(CYCLE.final.version, own), `${own} must admit ${CYCLE.final.version}`).toBe(true);
    // The negative control: the minor floor alone refuses the candidate of a
    // patch, which is the defect the single range was written to avoid.
    expect(satisfiesCaret(CYCLE.candidate.version, "^0.8.0")).toBe(false);
  });

  // A shallow checkout cannot replay history: the case is then reported as
  // skipped, never as passed.
  test.skipIf(!REPLAYABLE)("CRC-F2: the guard's reading of the record, replayed on its own commits, accepts the final", () => {
    const { candidate, final, mainAtFinal } = CYCLE;

    // This repository ran the candidate: its own review workflow carried the
    // candidate's pin at the candidate's commit and while it soaked (on main at the
    // final's preflight), and the final's commit carries the final's pin.
    const pins = (ref: string) =>
      new Set(
        git(["show", `${ref}:.github/workflows/ai-review.yml`])
          .toString("utf-8")
          .match(/rungate@\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?/g)
          ?.map(p => p.slice("rungate@".length)),
      );
    expect(pins(candidate.commit)).toEqual(new Set([candidate.version]));
    expect(pins(mainAtFinal)).toEqual(new Set([candidate.version]));
    expect(pins(final.commit)).toEqual(new Set([final.version]));

    // The candidate's tag may not exist in a checkout that fetched no tags:
    // name the commit, and give the guard the tag list it reads.
    // git grep names each hit "<ref>:<path>" and the guard slices off the tag's
    // length, so the commit it printed goes back to the tag on the way out.
    const tagged: Git = (args, ok) => {
      if (args[0] === "tag") return Buffer.from(`${candidate.tag}\n`);
      const out = git(args.map(a => a.split(candidate.tag).join(candidate.commit)), ok);
      return args[0] === "grep"
        ? Buffer.from(out.toString("latin1").split(candidate.commit).join(candidate.tag), "latin1")
        : out;
    };
    expect(soakRefusal(tagged, final.version, final.commit, mainAtFinal)).toBeNull();
    expect(soakMerges(git, candidate.commit, mainAtFinal)).toBe(CYCLE.soakingMerges);

    // Mutant: the same final, promoted before any merge soaked it (main is the candidate's own commit).
    const early = soakRefusal(tagged, final.version, final.commit, candidate.commit);
    expect(early, "a final with no soaking merge must be refused").toContain(`0 of ${SOAK_MERGES_REQUIRED}`);
  }, 120_000);
});
