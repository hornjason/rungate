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
    const step = contentsStep();
    expect(readYml().indexOf("- name: Publish\n"), "the Publish step moved or was renamed").toBeGreaterThan(-1);
    expect(readYml().indexOf("- name: Contents"), "no release step runs the content refusal")
      .toBeGreaterThan(readYml().indexOf("- name: Publish\n"));
    expect(step).toContain('--version "$VERSION"');
    expect(step).toContain("set -euo pipefail");
    // Each of these would let a refusal through while the command string stays present.
    expect(step).not.toContain("continue-on-error");
    expect(step).not.toContain("|| true");
    // The one condition is that the publish happened: Postflight failing on registry lag
    // must not skip the comparison. Any other `if:` could skip the refusal.
    const conditions = [...step.matchAll(/^\s*if:(.*)$/gm)].map(m => m[1].trim());
    expect(conditions).toEqual(["${{ always() && steps.publish.outcome == 'success' }}"]);
    // The 20-attempt, 60-second budget: a single attempt with no sleep would fail a good publish.
    expect(step).toContain("for attempt in $(seq 1 20); do");
    expect(step).toMatch(/\n\s+sleep 60\n\s+done\n/);
    // The only success exit is inside the `if` that ran the script; the loop falls through to exit 1.
    const exits = [...step.matchAll(/\bexit (\d+)/g)].map(m => m[1]);
    expect(exits).toEqual(["0", "1", "1"]);
    expect(step).toMatch(/if bun scripts\/check-distribution-currency\.ts [^\n]*--version "\$VERSION"[^\n]*; then exit 0; fi/);
    expect(step.trimEnd().endsWith("exit 1")).toBe(true);
  });
});

function readYml(): string {
  return readFileSync(join(ROOT, ".github", "workflows", "release.yml"), "utf8");
}

/** The text of one step: from its `- name:` to the next step at the same indent (or the job's end). */
function stepText(yml: string, name: string): string {
  const at = yml.indexOf(`- name: ${name}`);
  expect(at, `release.yml has no step named "${name}"`).toBeGreaterThan(-1);
  const rest = yml.slice(at + 1);
  const next = rest.search(/\n {6}- |\n {2}\S/);
  return next === -1 ? rest : rest.slice(0, next);
}

function contentsStep(): string {
  return stepText(readYml(), "Contents");
}

/** The text of one job: from `  name:` at two-space indent to the next job (or the file's end). */
function jobText(yml: string, job: string): string {
  const at = yml.search(new RegExp(`^  ${job}:\\n`, "m"));
  expect(at, `release.yml has no job named ${job}`).toBeGreaterThan(-1);
  const rest = yml.slice(at + 1);
  const next = rest.search(/\n {2}[a-z][\w-]*:\n/);
  return next === -1 ? rest : rest.slice(0, next);
}

describe("a mismatched package is refused: recorded before the publish, rolled back by name after (#3427, #3562)", () => {
  const made: string[] = [];
  afterAll(() => {
    for (const d of made) rmSync(d, { recursive: true, force: true });
  });

  function script(args: string[]) {
    const r = spawnSync("bun", [SCRIPT, ...args], { encoding: "utf8" });
    return { status: r.status, out: (r.stdout ?? "") + (r.stderr ?? "") };
  }

  test("--record writes what npm would pack, reading no registry", () => {
    const tree = fixture("rec", "export const a = 1;\n");
    made.push(tree);
    const out = join(tree, "record.json");
    // A registry that nothing listens on: a record that read it would fail.
    const r = script(["--project-root", tree, "--record", out, "--registry", "http://127.0.0.1:9"]);
    expect(r.status, r.out).toBe(0);
    const rec = JSON.parse(readFileSync(out, "utf8"));
    expect(rec.version).toBe("1.2.3");
    expect(rec.files.map((f: { path: string }) => f.path)).toContain("lib/a.ts");
    expect(rec.files[0].sha256).toMatch(/^[0-9a-f]{64}$/);
  }, 60_000);

  test("--recorded compares the served tarball with the RECORD, not the tree as it is now", async () => {
    // Record bytes A. The tree then drifts to B (something rewrote a file between pack and
    // publish). The registry serves A: what was packed is what was published, so it agrees.
    const packed = fixture("packed", "export const a = 1;\n");
    const drifted = fixture("drifted", "export const a = 2;\n");
    made.push(packed, drifted);
    const record = join(packed, "record.json");
    expect(script(["--project-root", packed, "--record", record]).status).toBe(0);
    const servedA = tarball(packed);
    const servedB = tarball(drifted);
    const run = async (served: Buffer) => {
      const server = Bun.serve({
        port: 0,
        fetch: req =>
          new URL(req.url).pathname === "/rungate/-/rungate-1.2.3.tgz" ? new Response(served) : new Response("no", { status: 404 }),
      });
      try {
        const child = Bun.spawn(
          ["bun", SCRIPT, "--project-root", drifted, "--version", "1.2.3", "--recorded", record, "--registry", `http://127.0.0.1:${server.port}`],
          { stdout: "pipe", stderr: "pipe" },
        );
        const [o, e, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
        return { status: code, out: o + e };
      } finally {
        server.stop(true);
      }
    };
    const agrees = await run(servedA);
    expect(agrees.out).toContain("distribution currency: CURRENT");
    expect(agrees.status).toBe(0);
    // The pair varies only the served bytes: B is what the drifted tree holds, and the record does not.
    const refused = await run(servedB);
    expect(refused.out).toContain("distribution currency: STALE");
    expect(refused.out).toContain("rungate@1.2.3");
    expect(refused.status).toBe(1);
  }, 60_000);

  test("--recorded with an unreadable record is refused, not read as no record", () => {
    const tree = fixture("norec", "export const a = 1;\n");
    made.push(tree);
    const r = script(["--project-root", tree, "--version", "1.2.3", "--recorded", join(tree, "absent.json")]);
    expect(r.status).not.toBe(0);
    expect(r.out).toContain("absent.json");
  }, 60_000);

  test("release.yml records the pack BEFORE the publish, and the contents step reads that record", () => {
    const yml = readYml();
    const record = yml.indexOf("check-distribution-currency.ts --record");
    expect(record, "no step records what npm will pack").toBeGreaterThan(-1);
    expect(record, "the record is taken after the publish, so it records nothing the publish did not").toBeLessThan(yml.indexOf("- name: Publish\n"));
    expect(contentsStep()).toContain("--recorded");
  });

  test("a STALE reading raises the mismatch output at once; an UNMEASURED one never does", () => {
    const step = contentsStep();
    expect(step).toContain("id: contents");
    expect(step).toContain("distribution currency: STALE");
    // Rolling back on UNMEASURED would move `latest` off a good package because the registry lagged.
    expect(step).not.toContain("UNMEASURED");
    expect(step).toContain('echo "mismatch=true" >> "$GITHUB_OUTPUT"');
    const release = jobText(readYml(), "release");
    expect(release).toMatch(/outputs:\s*\n\s+mismatch: \$\{\{ steps\.contents\.outputs\.mismatch \}\}/);
    expect(release).toMatch(/version: \$\{\{ steps\.contents\.outputs\.version \}\}/);
  });

  /** Run the Contents step's own `run:` body under bash, with `bun` replaced by a script that prints `reading`. */
  function runContents(reading: string) {
    const body = contentsStep().split(/\n {8}run: \|\n/)[1];
    expect(body, "the Contents step has no run: block").toBeTruthy();
    const dir = mkdtempSync(join(tmpdir(), "crc-m15-step-"));
    made.push(dir);
    mkdirSync(join(dir, "bin"));
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "rungate", version: "9.9.9" }));
    writeFileSync(join(dir, "bin", "bun"), `#!/bin/sh\necho "distribution currency: ${reading}"\nexit 1\n`, { mode: 0o755 });
    writeFileSync(join(dir, "bin", "sleep"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const out = join(dir, "github-output");
    writeFileSync(out, "");
    const r = spawnSync("bash", ["-c", body], {
      cwd: dir,
      encoding: "utf8",
      env: { ...process.env, PATH: `${join(dir, "bin")}:${process.env.PATH}`, GITHUB_OUTPUT: out, RUNNER_TEMP: dir },
    });
    return { status: r.status, output: readFileSync(out, "utf8") };
  }

  test("the step's own shell: STALE raises mismatch and the version; UNMEASURED raises only the version", () => {
    const stale = runContents("STALE");
    expect(stale.status).toBe(1);
    expect(stale.output).toContain("mismatch=true");
    expect(stale.output).toContain("version=9.9.9");
    // The pair varies only the reading: a registry that has not served the tarball yet must never roll back.
    const unmeasured = runContents("UNMEASURED");
    expect(unmeasured.status).toBe(1);
    expect(unmeasured.output).not.toContain("mismatch");
    expect(unmeasured.output).toContain("version=9.9.9");
  }, 60_000);

  test("a record with an entry that has no hash is refused before any comparison", () => {
    const tree = fixture("badrec", "export const a = 1;\n");
    made.push(tree);
    const bad = join(tree, "bad.json");
    writeFileSync(bad, JSON.stringify({ name: "rungate", version: "1.2.3", files: [{ path: "lib/a.ts" }] }));
    const r = script(["--project-root", tree, "--version", "1.2.3", "--recorded", bad, "--registry", "http://127.0.0.1:9"]);
    expect(r.status).not.toBe(0);
    expect(r.out).toContain("not a pack record");
    expect(r.out).not.toContain("distribution currency:");
  }, 60_000);

  test("a record for another version is refused, and --record with --recorded is refused", () => {
    const tree = fixture("verrec", "export const a = 1;\n");
    made.push(tree);
    const rec = join(tree, "rec.json");
    expect(script(["--project-root", tree, "--record", rec]).status).toBe(0);
    const wrongVersion = script(["--project-root", tree, "--version", "1.2.4", "--recorded", rec, "--registry", "http://127.0.0.1:9"]);
    expect(wrongVersion.status).not.toBe(0);
    expect(wrongVersion.out).toContain("records version 1.2.3");
    const both = script(["--project-root", tree, "--record", rec, "--recorded", rec]);
    expect(both.status).not.toBe(0);
    expect(both.out).toContain("give one of them");
    // --recorded without --version would compare a record for any version (ai-review round 1).
    const unpinned = script(["--project-root", tree, "--recorded", rec, "--registry", "http://127.0.0.1:9"]);
    expect(unpinned.status).not.toBe(0);
    expect(unpinned.out).toContain("--recorded needs --version");
  }, 60_000);

  // The criterion (#3562), narrowed by the Decisions ruling: the job refuses loudly and moves nothing.
  test("the refusal job: own job, only on a mismatch, no credential, no repository code, never moves a tag", () => {
    const yml = readYml();
    const job = jobText(yml, "rollback");
    expect(job, "no refusal job").not.toBe("");
    const code = yml.replace(/^\s*#.*$/gm, "");
    const jobCode = job.replace(/^\s*#.*$/gm, "");
    expect(job).toContain("needs: release");
    // The release job FAILS on a mismatch, so a plain `needs` would never run this.
    expect(job).toMatch(/if: \$\{\{ always\(\) && needs\.release\.outputs\.mismatch == 'true' \}\}/);
    expect(jobCode).toContain("needs.release.outputs.version");
    expect(jobCode, "no code path may pick a rollback target").not.toContain("dist-tag");
    expect(jobCode).not.toContain("id-token");
    expect(jobCode).not.toContain("secrets.");
    expect(jobCode, "a refusal must fail the job, not pass").not.toContain("continue-on-error");
    expect(jobCode).not.toContain("actions/checkout");
    expect(jobCode).not.toContain("bun install");
    expect(code).not.toContain("npm deprecate");
    expect(code).not.toContain("NPM_DEPRECATE_TOKEN");
    expect(code).not.toContain("NODE_AUTH_TOKEN");
    expect(code).not.toContain("secrets.NPM_TOKEN");
    // Only the release job holds the credential that can publish.
    expect(code.match(/id-token: write/g)?.length, "a second job gained the credential that can publish").toBe(1);
    expect(jobText(yml, "release")).toContain("id-token: write");
  });

  /** Run the refusal job's own `run:` body under bash. */
  function runRefusal(version: string) {
    const job = jobText(readYml(), "rollback");
    const body = job.split(/\n {8}run: \|\n/)[1];
    expect(body, "the refusal step has no run: block").toBeTruthy();
    return spawnSync("bash", ["-c", body], {
      encoding: "utf8",
      env: { ...process.env, VERSION: version, SERVER_URL: "https://x", REPOSITORY: "o/r", RUN_ID: "1" },
    });
  }

  test("the refusal's own shell fails by name, with the version, and says latest was not moved", () => {
    const r = runRefusal("0.8.54");
    const out = (r.stdout ?? "") + (r.stderr ?? "");
    expect(r.status, out).toBe(1);
    expect(out).toContain("rungate@0.8.54");
    expect(out).toContain("did NOT move latest back");
    // The pair varies only the shape of the version: a non-x.y.z value is refused too, never echoed as a version.
    const bad = runRefusal("0.8.54; rm -rf /");
    expect(bad.status).toBe(1);
    expect((bad.stderr ?? "") + (bad.stdout ?? "")).toContain("not x.y.z");
  }, 60_000);

  // For #3506 (criterion CRC-M15 stays unticked): the probe has run once against the live registry, and the spec's audit bullet records which run, so the evidence is a run id a reader can open, not a sentence.
  test("the spec's audit bullet for the unticked criterion records the probe run that read the token's auth, and no longer says none is recorded", () => {
    const spec = readFileSync(join(ROOT, "specs", "CODE-REVIEW-CONVERGENCE-SPEC.md"), "utf8");
    const bullet = spec.split("\n").find((l) => l.startsWith("- **CRC-M15** `lib/distribution-standing.ts`"));
    expect(bullet, "the audit bullet moved: find it again").toBeDefined();
    expect(bullet).toContain("47112080257");
    expect(bullet).not.toContain("no run is recorded yet");
    expect(bullet, "the run is recorded as a success, with the notice it printed").toContain("success: \"NPM_DEPRECATE_TOKEN wrote rungate@0.8.51");
    expect(bullet, "recording a probe run does not tick the criterion").toContain("The item stays unticked");
    const box = spec.split("\n").find((l) => /^- \[.\] CRC-M15:/.test(l));
    expect(box, "the criterion line moved: find it again").toBeDefined();
    expect(box, "the criterion's own checkbox stays open").toMatch(/^- \[ \] CRC-M15:/);
  });
});
