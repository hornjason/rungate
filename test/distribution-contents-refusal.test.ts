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
 * the live reading is `test/published-artifact.test.ts`'s. The wiring into
 * `release.yml` (#3347) is the last describe block below.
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
describe("the content refusal fires where the version check is silent", () => {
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

/**
 * CRC-M15: the content refusal is wired into the release job (#3347).
 *
 * Where it runs, and why not on a merge (decided by default on #3347 — reply
 * to reverse): `lib/distribution-currency.ts` records that STALE is the normal
 * state of this tree between releases, so a merge gate would be red on main
 * every day. The one moment the question has a clean answer is right after
 * `npm publish`: the tarball the registry serves for the version just cut must
 * be this tree. `release.yml` runs `check-distribution-currency.ts --release`
 * there; a differing byte exits non-zero. A registry that has not yet served
 * the version is a `::warning`, because propagation took 16 minutes on v0.8.1
 * and a red job over a shipped release is read by `release-wait.ts` as SPENT.
 */
import { readFileSync } from "fs";
import { join } from "path";
import { releaseCurrencyVerdict, type DistributionCurrency } from "../lib/distribution-currency";

const reading = (over: Partial<DistributionCurrency>): DistributionCurrency => ({
  reading: "CURRENT",
  staleFiles: [],
  missingFiles: [],
  removedFiles: [],
  commitsAhead: 0,
  publishedVersion: PUBLISHED_VERSION,
  unmeasuredReasons: [],
  causes: [],
  ...over,
});

describe("CRC-M15: the release job refuses a published package whose contents differ from the tree", () => {
  test("differing contents are refused, with or without --pending-ok", () => {
    const stale = reading({ reading: "STALE", staleFiles: ["lib/b.ts"], causes: ["CONTENT"] });
    for (const pendingOk of [false, true]) {
      const v = releaseCurrencyVerdict(stale, { pendingOk });
      expect(v.refusal, `pendingOk=${pendingOk}`).toContain("STALE");
      expect(v.warning).toBeNull();
    }
  });

  test("matching contents pass without a warning", () => {
    expect(releaseCurrencyVerdict(reading({}), { pendingOk: true })).toEqual({ refusal: null, warning: null });
  });

  test("a version the registry does not serve yet is a named warning under --pending-ok, a refusal without it", () => {
    const pending = reading({
      reading: "UNMEASURED",
      unmeasuredReasons: ["registry returned 404 for https://registry.npmjs.org/rungate/-/rungate-1.2.3.tgz"],
      causes: ["REGISTRY"],
    });
    const ok = releaseCurrencyVerdict(pending, { pendingOk: true });
    expect(ok.refusal).toBeNull();
    expect(ok.warning).toContain("UNMEASURED");
    expect(ok.warning).toContain("registry returned 404");
    expect(releaseCurrencyVerdict(pending, { pendingOk: false }).refusal).toContain("UNMEASURED");
  });

  test("a served-but-unreadable tarball is refused even under --pending-ok: only a 404 is pending", () => {
    const bad = reading({ reading: "UNMEASURED", unmeasuredReasons: ["https://x/p.tgz is not gzip: bad"], causes: ["REGISTRY"] });
    expect(releaseCurrencyVerdict(bad, { pendingOk: true }).refusal).toContain("UNMEASURED");
  });

  test("an unmeasured reading that is not about the registry is refused even under --pending-ok", () => {
    const toolchain = reading({ reading: "UNMEASURED", unmeasuredReasons: ["registry returned 404 for x", "registry returned 404 for y"], causes: ["REGISTRY", "TOOLCHAIN"] });
    expect(releaseCurrencyVerdict(toolchain, { pendingOk: true }).refusal).toContain("UNMEASURED");
  });

  test("release.yml runs the check after Publish, and nothing excuses its failure", () => {
    const yml = readFileSync(join(import.meta.dir, "..", ".github/workflows/release.yml"), "utf8");
    const publishAt = yml.indexOf("- name: Publish\n");
    const checkAt = yml.indexOf("bun scripts/check-distribution-currency.ts --release --pending-ok");
    expect(publishAt, "Publish step present").toBeGreaterThan(-1);
    expect(checkAt, "the content check is a step of release.yml").toBeGreaterThan(publishAt);
    const stepStart = yml.lastIndexOf("\n      - ", checkAt);
    const stepText = yml.slice(stepStart, yml.indexOf("\n      - ", checkAt) === -1 ? undefined : yml.indexOf("\n      - ", checkAt));
    expect(stepText).not.toContain("continue-on-error");
    expect(stepText).not.toContain("|| true");
  });

  test("the script takes --release and still exits through the one constant", () => {
    const src = readFileSync(join(import.meta.dir, "..", "scripts/check-distribution-currency.ts"), "utf8");
    expect(src).toContain('"--release"');
    expect(src).toContain('"--pending-ok"');
    // the --release branch compares with the tree's own version, never `latest` (the old one during propagation)
    expect(src).toContain("latestVersion: release ? treeVersion : publishedVersion,");
    expect(src).toContain("releaseCurrencyVerdict(currency, { pendingOk })");
    expect(src).toContain("::warning title=Distribution content UNMEASURED::");
    expect([...src.matchAll(/process\.exit\(([^)]*)\)/g)].map(m => m[1])).toEqual(["DISTRIBUTION_STALE_EXIT"]);
  });
});
