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
 * ## Where the refusal is wired (#3347)
 *
 * The last describe block drives `scripts/check-distribution-currency.ts` as a
 * subprocess against a local registry that serves a tarball, then reads
 * `release.yml` for the step that runs it. The refusal runs in the release job,
 * after the publish, pinned to the version just published: a merge cannot run
 * it, because the tree is meant to differ from `latest` between releases.
 *
 * Exercises, without claiming, the criterion in CODE-REVIEW-CONVERGENCE-SPEC.md
 * that this partly serves: the step runs after the publish, so "refused" is not met.
 *
 * Every input is passed in or served from 127.0.0.1, so the file is offline.
 * The live reading is `test/published-artifact.test.ts`'s.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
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

const ROOT = join(import.meta.dir, "..");
const SCRIPT = join(ROOT, "scripts", "check-distribution-currency.ts");

function fixture(label: string, body: string): string {
  const dir = mkdtempSync(join(tmpdir(), `crc-m15-${label}-`));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "crc-m15-fixture", version: "1.2.3", files: ["lib/"] }));
  mkdirSync(join(dir, "lib"));
  writeFileSync(join(dir, "lib", "a.ts"), body);
  return dir;
}

function tarball(dir: string): Buffer {
  const dest = mkdtempSync(join(tmpdir(), "crc-m15-tgz-"));
  const r = spawnSync("npm", ["pack", "--pack-destination", dest], { cwd: dir, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`npm pack failed: ${r.stderr}`);
  const bytes = readFileSync(join(dest, readdirSync(dest)[0]));
  rmSync(dest, { recursive: true, force: true });
  return bytes;
}

/** Run the real script against a registry that serves `served` at rungate-1.2.3.tgz. */
async function runScript(treeBody: string, served: Buffer | null) {
  const tree = fixture("tree", treeBody);
  const server = Bun.serve({
    port: 0,
    fetch: req =>
      served !== null && new URL(req.url).pathname === "/rungate/-/rungate-1.2.3.tgz"
        ? new Response(served)
        : new Response("not found", { status: 404 }),
  });
  try {
    return await new Promise<{ status: number | null; out: string }>(resolve => {
      const child = Bun.spawn(
        ["bun", SCRIPT, "--project-root", tree, "--version", "1.2.3", "--registry", `http://127.0.0.1:${server.port}`],
        { stdout: "pipe", stderr: "pipe" },
      );
      Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]).then(
        ([o, e, code]) => resolve({ status: code, out: o + e }),
      );
    });
  } finally {
    server.stop(true);
    rmSync(tree, { recursive: true, force: true });
  }
}

describe("the refusal is run by the release, and refuses by name (partial)", () => {
  let published: Buffer;
  const made: string[] = [];
  beforeAll(() => {
    const pub = fixture("pub", "export const a = 1;\n");
    made.push(pub);
    published = tarball(pub);
  });
  afterAll(() => {
    for (const d of made) rmSync(d, { recursive: true, force: true });
  });

  test("a tarball at the same version with different bytes exits non-zero, naming rungate@1.2.3", async () => {
    const r = await runScript("export const a = 2;\n", published);
    expect(r.status).toBe(1);
    expect(r.out).toContain("STALE");
    expect(r.out).toContain("rungate@1.2.3");
  }, 60_000);

  test("the same bytes exit zero — the pair varies only the file's contents", async () => {
    const r = await runScript("export const a = 1;\n", published);
    expect(r.status).toBe(0);
  }, 60_000);

  test("a version the registry does not serve is UNMEASURED and refused, not passed", async () => {
    const r = await runScript("export const a = 1;\n", null);
    expect(r.status).toBe(1);
    expect(r.out).toContain("UNMEASURED");
  }, 60_000);

  test("release.yml runs the script after Publish, pinned to the version, with no continue-on-error", () => {
    const yml = readFileSync(join(ROOT, ".github", "workflows", "release.yml"), "utf8");
    const publishAt = yml.indexOf("- name: Publish\n");
    const stepAt = yml.indexOf("- name: Contents");
    expect(publishAt, "the Publish step moved or was renamed").toBeGreaterThan(-1);
    expect(stepAt, "no release step runs the content refusal").toBeGreaterThan(publishAt);
    // The step is the text from its name to the next step (or the file's end).
    const rest = yml.slice(stepAt + 1);
    const next = rest.search(/\n {6}- /);
    const step = next === -1 ? rest : rest.slice(0, next);
    expect(step).toContain('bun scripts/check-distribution-currency.ts --version "$VERSION"');
    expect(step).toContain("set -euo pipefail");
    // Each of these would let a refusal through while the command string stays present.
    expect(step).not.toContain("continue-on-error");
    expect(step).not.toContain("|| true");
    expect(step).not.toMatch(/^\s*if:/m);
    // The only success exit is inside the `if` that ran the script; the loop falls through to exit 1.
    // The 20-attempt, 60-second budget: a single attempt with no sleep would fail a good publish.
    expect(step).toContain("for attempt in $(seq 1 20); do");
    expect(step).toMatch(/\n\s+sleep 60\n\s+done\n/);
    const exits = [...step.matchAll(/\bexit (\d+)/g)].map(m => m[1]);
    expect(exits).toEqual(["0", "1"]);
    expect(step).toMatch(/if bun scripts\/check-distribution-currency\.ts --version "\$VERSION"; then exit 0; fi/);
    expect(step.trimEnd().endsWith("exit 1")).toBe(true);
  });
});
