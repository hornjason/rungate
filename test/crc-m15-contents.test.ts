/**
 * Covers CRC-M15 (CODE-REVIEW-CONVERGENCE-SPEC.md) — #3244, successor to #1266.
 *
 * CRC-M15: the staleness check reads contents, not a version string. Met when
 * a package whose version is acceptable and whose contents differ from the
 * tree is refused, by name.
 *
 * ## What this file adds
 *
 * The criterion's prose was written (2026-10-28) when `lib/distribution-standing.ts`
 * compared two version strings and nothing else. #875 then built the content
 * comparison in `lib/published-artifact.ts`, and `test/published-artifact.test.ts`
 * proves its halves one at a time. Nothing joined them to the sentence the
 * criterion actually states, which has two parts that must hold in ONE state:
 *
 *   1. the version is acceptable — `distributionViolations` returns nothing, and
 *   2. the contents differ — `artifactViolations` refuses it, naming the package.
 *
 * A case that only showed (2) would pass even if (1) were false, i.e. even if
 * the version check were already refusing, which is the check this criterion
 * says is not enough. So every case here first asserts the version check is
 * silent, then asks the content check.
 *
 * ## The pair varies exactly one thing (#585)
 *
 * `DIFFERS` and `AGREES` share a version string, a standing line and a
 * registry reading. They differ only in one file's hash. What the pair
 * measures is contents, and nothing else.
 *
 * Every input is passed in, so the whole file is offline: no registry, no
 * `npm pack`, no Actions API.
 */
import { describe, expect, test } from "bun:test";
import {
  distributionViolations,
  type DistributionStanding,
  type RegistryReading,
} from "../lib/distribution-standing";
import {
  artifactStanding,
  artifactViolations,
  contentDifference,
  type ArtifactFile,
} from "../lib/published-artifact";

const VERSION = "1.2.3";

/** The version check's whole view: tree equals package.json, published is `latest`. */
const STANDING: DistributionStanding = { tree: VERSION, published: VERSION, measured: "2026-12-01" };
const REGISTRY: RegistryReading = { state: "PUBLISHED", latest: VERSION, previous: "1.2.2" };

const file = (path: string, sha256: string): ArtifactFile => ({ path, sha256, size: 10 });
const PUBLISHED: ArtifactFile[] = [file("lib/a.ts", "aa"), file("lib/b.ts", "bb")];
/** Same two paths, `lib/b.ts` changed — a `lib/` fix merged and never released. */
const TREE_DIFFERS: ArtifactFile[] = [file("lib/a.ts", "aa"), file("lib/b.ts", "b2")];

describe("CRC-M15: the staleness check reads contents, not a version string", () => {
  test("the version is acceptable: the version check is silent about this tree", () => {
    // The premise of the criterion. If this fails, the cases below are not
    // measuring what the criterion says.
    expect(distributionViolations(STANDING, VERSION, REGISTRY)).toEqual([]);
  });

  test("CRC-M15: an acceptable version with differing contents is refused, naming the package", () => {
    expect(distributionViolations(STANDING, VERSION, REGISTRY), "the version check must be silent").toEqual([]);

    const s = artifactStanding({
      treeVersion: VERSION,
      publishedVersion: VERSION,
      difference: contentDifference(TREE_DIFFERS, PUBLISHED),
    });
    expect(s.reading).toBe("DIVERGED");

    const refusal = artifactViolations(s);
    expect(refusal, "a merged change dormant behind a matching version went unreported").toHaveLength(1);
    expect(refusal[0]).toContain(`rungate@${VERSION}`);
    expect(refusal[0]).toContain(`${VERSION} tree`);
    expect(refusal[0]).toContain("1 of the published artifact's 2 files differ in content");
  });

  test("the same version with the same contents is not refused", () => {
    // The other half of the pair: the refusal above is the contents, not the version.
    expect(distributionViolations(STANDING, VERSION, REGISTRY)).toEqual([]);
    const s = artifactStanding({
      treeVersion: VERSION,
      publishedVersion: VERSION,
      difference: contentDifference(PUBLISHED, PUBLISHED),
    });
    expect(s.reading).toBe("MATCHED");
    expect(artifactViolations(s)).toEqual([]);
  });

  test("a content comparison nobody took is UNMEASURED and refused, not passed", () => {
    const s = artifactStanding({ treeVersion: VERSION, publishedVersion: VERSION, difference: null });
    expect(s.reading).toBe("UNMEASURED");
    expect(artifactViolations(s)).toHaveLength(1);
  });
});
