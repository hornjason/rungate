/**
 * CRC-M15 (#3646): the rollback drill. `release.yml` can publish one version
 * under the `drill` dist-tag, with a tarball that differs from its record, so
 * the `rollback` job runs against the live registry once. These cases pin the
 * two ways that goes wrong: a drill that reaches `latest`, and a marker left on
 * main that turns a real release into a drill.
 *
 * Broken to prove each can fail: setting DRILL_REFUSED_EXIT to 0 makes the
 * "latest tag" and "unreadable marker" cases stop refusing (the mutant row
 * below); replacing `--tag "$DIST_TAG"` in release.yml with a bare
 * `npm publish --access public` fails the publish-line case.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

const ROOT = join(import.meta.dir, "..");
const SCRIPT = join(ROOT, "scripts", "release-drill.ts");

function run(script: string, marker: string | null, version: string) {
  const dir = mkdtempSync(join(tmpdir(), "release-drill-"));
  try {
    const path = join(dir, "release-drill.json");
    if (marker !== null) writeFileSync(path, marker);
    const r = Bun.spawnSync(["bun", script, "--marker", path, "--version", version]);
    return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("scripts/release-drill.ts decides the dist-tag", () => {
  test("no marker is a real release: latest, no drill", () => {
    const r = run(SCRIPT, null, "0.8.55");
    expect(r.code).toBe(0);
    expect(r.out).toBe("dist_tag=latest\ndrill=false\n");
  });

  test("a marker for THIS version is the drill, under `drill`", () => {
    const r = run(SCRIPT, '{"version":"0.8.55","tag":"drill"}', "0.8.55");
    expect(r.code).toBe(0);
    expect(r.out).toBe("dist_tag=drill\ndrill=true\n");
  });

  test("a marker for ANOTHER version leaves the real release alone (the pair varies only the version)", () => {
    const r = run(SCRIPT, '{"version":"0.8.55","tag":"drill"}', "0.8.56");
    expect(r.code).toBe(0);
    expect(r.out).toBe("dist_tag=latest\ndrill=false\n");
  });

  test("a drill is refused under `latest` or any tag but drill, and an unreadable marker is refused, never read as no marker", () => {
    for (const marker of [
      '{"version":"0.8.55","tag":"latest"}',
      '{"version":"0.8.55","tag":"next"}',
      '{"version":"0.8.55"}',
      '{"tag":"drill"}',
      '{"version":"v0.8.55","tag":"drill"}',
      "not json",
      "null",
      "",
    ]) {
      const r = run(SCRIPT, marker, "0.8.55");
      expect(r.code, `marker ${JSON.stringify(marker)}`).toBe(1);
      expect(r.out, `marker ${JSON.stringify(marker)}`).toBe("");
      expect(r.err).toContain("release drill REFUSED");
    }
  });

  test("the refusal goes through one exit constant, and with it set to 0 the refusals stop (the mutant)", () => {
    const src = readFileSync(SCRIPT, "utf8");
    expect(src.match(/DRILL_REFUSED_EXIT/g)?.length, "declared once, used once, named in the docblock once").toBe(3);
    expect(src).not.toMatch(/process\.exit\(\s*[0-9]/);
    const dir = mkdtempSync(join(tmpdir(), "release-drill-mutant-"));
    try {
      const mutant = join(dir, "release-drill.ts");
      writeFileSync(mutant, src.replace("export const DRILL_REFUSED_EXIT = 1;", "export const DRILL_REFUSED_EXIT = 0;"));
      const real = run(SCRIPT, '{"version":"0.8.55","tag":"latest"}', "0.8.55");
      const broken = run(mutant, '{"version":"0.8.55","tag":"latest"}', "0.8.55");
      expect(real.code).toBe(1);
      expect(broken.code).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("release.yml wires the drill in the only safe order", () => {
  const yml = readFileSync(join(ROOT, ".github", "workflows", "release.yml"), "utf8");
  const at = (needle: string) => {
    const i = yml.indexOf(needle);
    expect(i, `release.yml has no ${needle}`).toBeGreaterThan(-1);
    return i;
  };

  test("the pack is recorded first, then the drill is decided and the tarball altered, then the publish", () => {
    const record = at("--record \"$RUNNER_TEMP/pack-record.json\"");
    const decide = at("bun scripts/release-drill.ts");
    const alter = at("this tarball deliberately differs from its record");
    const publish = at("npm publish --access public");
    expect(record).toBeLessThan(decide);
    expect(decide).toBeLessThan(alter);
    expect(alter).toBeLessThan(publish);
  });

  test("the alteration runs only on a drill, and the publish names its dist-tag from the drill step, refusing an empty one", () => {
    expect(yml).toContain("if: ${{ steps.drill.outputs.drill == 'true' }}");
    expect(yml).toContain("DIST_TAG=%s");
    expect(yml).toContain('npm publish --access public --tag "$DIST_TAG"');
    expect(yml).toContain('[ "$DIST_TAG" != "latest" ] && [ "$DIST_TAG" != "drill" ]');
    expect(yml).not.toMatch(/^\s+npm publish --access public 2>&1/m);
  });

  test("no marker file is committed on the branch that adds the mechanism", () => {
    expect(Bun.file(join(ROOT, ".claude", "rungate", "release-drill.json")).size).toBe(0);
  });
});
