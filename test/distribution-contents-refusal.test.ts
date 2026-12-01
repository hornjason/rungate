/**
 * Evidence toward the criterion in CODE-REVIEW-CONVERGENCE-SPEC.md named in #3244, successor to #1266.
 *
 * The criterion: the staleness check reads contents, not a version string. Met when
 * a package whose version is acceptable and whose contents differ from the
 * tree is refused, by name.
 *
 * ## What this file adds
 *
 * The criterion's prose was written (2026-10-28) when `lib/distribution-standing.ts`
 * compared version strings and nothing else, and that module still does. #875
 * then built the content comparison in `lib/published-artifact.ts`, and
 * `lib/distribution-currency.ts` projects it onto the consumer's question:
 * `currencyRefusal` is what `scripts/check-distribution-currency.ts` exits
 * non-zero on. Nothing joined those to the criterion's own sentence, which has
 * two parts that must hold in ONE state:
 *
 *   1. the version is acceptable — `distributionViolations` returns nothing, and
 *   2. the contents differ — `currencyRefusal` refuses, naming the package.
 *
 * Both are driven from ONE `treeVersion` variable, so a case cannot drift into
 * asking the two checks about different trees. Two versions are tried because
 * "acceptable" covers both a tree at the published version and one bumped past
 * it, and the second is the cheapest repair somebody reaches for.
 *
 * ## The pair varies exactly one thing (#585)
 *
 * The refusing and the agreeing case share a version, a standing line and a
 * registry reading. They differ in one file's hash.
 *
 * Every input is passed in, so the file is offline. What it does NOT cover:
 * `scripts/check-distribution-currency.ts` is run by nothing in CI today, and
 * the live reading is `test/published-artifact.test.ts`'s.
 */
import { describe, expect, test } from "bun:test";
import {
  distributionViolations,
  type DistributionStanding,
  type RegistryReading,
} from "../lib/distribution-standing";
import { currencyRefusal, distributionCurrency } from "../lib/distribution-currency";
import {
  artifactStanding,
  contentDifference,
  type ArtifactFile,
} from "../lib/published-artifact";

/** The registry's `latest`, and the version the standing line names as published. */
const PUBLISHED_VERSION = "1.2.3";
const REGISTRY: RegistryReading = { state: "PUBLISHED", latest: PUBLISHED_VERSION, previous: "1.2.2" };

const file = (path: string, sha256: string): ArtifactFile => ({ path, sha256, size: 10 });
const PUBLISHED: ArtifactFile[] = [file("lib/a.ts", "aa"), file("lib/b.ts", "bb")];
/** Same two paths, `lib/b.ts` changed — a `lib/` fix merged and never released. */
const TREE_DIFFERS: ArtifactFile[] = [file("lib/a.ts", "aa"), file("lib/b.ts", "b2")];

/**
 * Both checks, asked about ONE tree: the version check sees `treeVersion` as
 * package.json's version and as the standing line's `tree`; the content check
 * sees the same variable and the files.
 */
function ask(treeVersion: string, treeFiles: ArtifactFile[]) {
  const standing: DistributionStanding = {
    tree: treeVersion,
    published: PUBLISHED_VERSION,
    measured: "2026-12-01",
  };
  return {
    versionCheck: distributionViolations(standing, treeVersion, REGISTRY),
    contentCheck: currencyRefusal(
      distributionCurrency(
        artifactStanding({
          treeVersion,
          publishedVersion: PUBLISHED_VERSION,
          difference: contentDifference(treeFiles, PUBLISHED),
        }),
      ),
    ),
  };
}

// "At the published version" and "bumped past it" are both acceptable to the
// version check; the bump is the cheapest repair for a red, and must not clear this.
describe("the content refusal fires where the version check is silent (the check behind CRC-M15, not yet wired)", () => {
  for (const treeVersion of [PUBLISHED_VERSION, "1.3.0"]) {
    test(`tree ${treeVersion}, version acceptable, contents differ → refused, naming rungate@${PUBLISHED_VERSION}`, () => {
      const { versionCheck, contentCheck } = ask(treeVersion, TREE_DIFFERS);
      expect(versionCheck, "the version check must be silent, or this proves nothing about contents").toEqual([]);
      expect(contentCheck, "a merged change dormant behind an acceptable version went unreported").not.toBeNull();
      expect(contentCheck).toContain(`rungate@${PUBLISHED_VERSION}`);
      expect(contentCheck).toContain("STALE");
      expect(contentCheck).toContain("1 whose bytes differ");
    });

    test(`tree ${treeVersion} with the same contents is not refused — the pair varies only the hash`, () => {
      const { versionCheck, contentCheck } = ask(treeVersion, PUBLISHED);
      expect(versionCheck).toEqual([]);
      expect(contentCheck).toBeNull();
    });
  }

  test("a content comparison nobody took is UNMEASURED and refused, not passed", () => {
    const refusal = currencyRefusal(
      distributionCurrency(
        artifactStanding({ treeVersion: PUBLISHED_VERSION, publishedVersion: PUBLISHED_VERSION, difference: null }),
      ),
    );
    expect(refusal).not.toBeNull();
    expect(refusal).toContain("UNMEASURED");
  });
});
