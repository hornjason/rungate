/**
 * For #3646, which serves criterion CRC-M15 without completing it (no drill has
 * run, so the box stays open): the rollback drill. `release.yml` can publish one version
 * under the `drill` dist-tag, with a tarball that differs from its record, so
 * the `rollback` job runs against the live registry once. These cases pin the
 * two ways that goes wrong: a drill that reaches `latest`, and a marker left on
 * main that turns a real release into a drill.
 *
 * Broken to prove each can fail: setting DRILL_REFUSED_EXIT to 0 makes the
 * "latest tag" and "unreadable marker" cases stop refusing (the mutant row
 * below); dropping `--tag drill` from the drill branch of the Publish step, or
 * making its real-release branch name `drill` fails the Publish cases; and
 * pointing the alteration at a file outside the pack fails the README case.
 * Each of those cases runs the step's own shell, not a search of its text.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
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

  test("a prerelease marker (#3712) drills only its own version: a final is refused by the soak guard, so the drill is `X.Y.Z-drill.N`", () => {
    const marker = '{"version":"0.8.56-drill.1","tag":"drill"}';
    const own = run(SCRIPT, marker, "0.8.56-drill.1");
    expect(own.code).toBe(0);
    expect(own.out).toBe("dist_tag=drill\ndrill=true\n");
    // The pair varies only the version: the final the drill precedes is a real release.
    const final = run(SCRIPT, marker, "0.8.56");
    expect(final.code).toBe(0);
    expect(final.out).toBe("dist_tag=latest\ndrill=false\n");
    // A prerelease marker still has to name `drill`, and a `v` prefix is still no version.
    expect(run(SCRIPT, '{"version":"0.8.56-drill.1","tag":"latest"}', "0.8.56-drill.1").code).toBe(1);
    expect(run(SCRIPT, '{"version":"v0.8.56-drill.1","tag":"drill"}', "0.8.56-drill.1").code).toBe(1);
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

const YML = readFileSync(join(ROOT, ".github", "workflows", "release.yml"), "utf8");

/** One step's text: from its `- name:` to the next step (or the job's end). */
function stepText(name: string): string {
  const at = YML.indexOf(`- name: ${name}`);
  expect(at, `release.yml has no step named "${name}"`).toBeGreaterThan(-1);
  const rest = YML.slice(at + 1);
  const next = rest.search(/\n {6}- |\n {2}\S/);
  return next === -1 ? rest : rest.slice(0, next);
}

/** A step's shell, as the runner would hand it to bash (block or one-line `run:`). */
function stepShell(name: string): string {
  const step = stepText(name);
  const block = step.split(/\n {8}run: \|\n/)[1];
  if (block !== undefined) return block.replace(/^ {10}/gm, "");
  const one = step.match(/\n {8}run: (.*)/)?.[1];
  expect(one, `step "${name}" has no run:`).toBeDefined();
  return one as string;
}

function bash(script: string, cwd: string, env: Record<string, string>) {
  const r = Bun.spawnSync(["bash", "-c", script], { cwd, env: { PATH: process.env.PATH ?? "", ...env } });
  return { code: r.exitCode, out: r.stdout.toString() + r.stderr.toString() };
}

describe("release.yml wires the drill in the only safe order", () => {
  test("the pack is recorded first, then the drill is decided and the tarball altered, then the publish", () => {
    const at = (needle: string) => {
      const i = YML.indexOf(needle);
      expect(i, `release.yml has no ${needle}`).toBeGreaterThan(-1);
      return i;
    };
    const record = at("- name: Record — what npm publish will pack");
    const decide = at("- name: Drill — is this run the rollback drill");
    const alter = at("- name: Drill — make the published tarball differ from the record");
    const publish = at("- name: Publish");
    expect(record).toBeLessThan(decide);
    expect(decide).toBeLessThan(alter);
    expect(alter).toBeLessThan(publish);
    expect(stepText("Drill — make the published tarball differ from the record")).toContain("if: ${{ steps.drill.outputs.drill == 'true' }}");
  });

  test("release.yml still parses as YAML, and the parsed release job carries the drill steps with their run text", () => {
    // A plain-scalar `run:` holding `: ` is a YAML error that string searches and
    // shell extraction both read straight past; GitHub refuses the whole file.
    const doc = Bun.YAML.parse(YML) as { jobs: Record<string, { steps?: { name?: string; run?: string }[] }> };
    const steps = Object.values(doc.jobs).flatMap((j) => j.steps ?? []);
    const alter = steps.find((s) => s.name === "Drill — make the published tarball differ from the record");
    expect(alter?.run).toContain(">> README.md");
    expect(steps.find((s) => s.name === "Publish")?.run).toContain("DIST_TAG=drill");
  });

  test("no run script holds an Actions expression opener GitHub cannot parse, comments included (run 47352541633: 'Line: 289, Col: 14: An expression was expected')", () => {
    // A comment inside a `run: |` block that wrote the opener, a space and the closer
    // passed Bun's YAML parser and the shell, and GitHub refused the whole file.
    const doc = Bun.YAML.parse(YML) as { jobs: Record<string, { steps?: { name?: string; run?: string }[] }> };
    const bad = Object.values(doc.jobs)
      .flatMap((j) => j.steps ?? [])
      .filter((s) => /\$\{\{\s*\}\}/.test(s.run ?? ""))
      .map((s) => s.name);
    expect(bad).toEqual([]);
  });

  // The drill step, run for real in a scratch tree: the script, a package.json, and a marker or none.
  function decide(marker: string | null, version: string) {
    const dir = mkdtempSync(join(tmpdir(), "release-drill-step-"));
    try {
      mkdirSync(join(dir, "scripts"));
      writeFileSync(join(dir, "scripts", "release-drill.ts"), readFileSync(SCRIPT, "utf8"));
      writeFileSync(join(dir, "package.json"), JSON.stringify({ version }));
      mkdirSync(join(dir, ".claude", "rungate"), { recursive: true });
      if (marker !== null) writeFileSync(join(dir, ".claude", "rungate", "release-drill.json"), marker);
      const out = join(dir, "out");
      const envf = join(dir, "env");
      writeFileSync(out, "");
      writeFileSync(envf, "");
      const r = bash(stepShell("Drill — is this run the rollback drill"), dir, { GITHUB_OUTPUT: out, GITHUB_ENV: envf });
      return { code: r.code, output: readFileSync(out, "utf8"), env: readFileSync(envf, "utf8") };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  test("the drill step hands the Publish step DRILL_RUN: true for the marked version only", () => {
    expect(decide(null, "0.8.56").env).toBe("DRILL_RUN=false\n");
    expect(decide('{"version":"0.8.55","tag":"drill"}', "0.8.56").env).toBe("DRILL_RUN=false\n");
    const d = decide('{"version":"0.8.56","tag":"drill"}', "0.8.56");
    expect(d.env).toBe("DRILL_RUN=true\n");
    expect(d.output).toContain("drill=true");
    expect(decide('{"version":"0.8.56","tag":"latest"}', "0.8.56").code).not.toBe(0);
  });

  test("the alteration step appends to README.md, a file npm always packs", () => {
    const dir = mkdtempSync(join(tmpdir(), "release-drill-alter-"));
    try {
      writeFileSync(join(dir, "README.md"), "# rungate\n");
      const r = bash(stepShell("Drill — make the published tarball differ from the record"), dir, { GITHUB_RUN_ID: "4242" });
      expect(r.code).toBe(0);
      const readme = readFileSync(join(dir, "README.md"), "utf8");
      expect(readme.startsWith("# rungate\n")).toBe(true);
      expect(readme).toContain("release drill 4242");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // The Publish step, run against a fake npm that records its arguments.
  function publish(drillRun: string | null) {
    const dir = mkdtempSync(join(tmpdir(), "release-drill-publish-"));
    try {
      mkdirSync(join(dir, "bin"));
      writeFileSync(join(dir, "bin", "npm"), '#!/bin/bash\necho "$@" >> "$FAKE_NPM_LOG"\n', { mode: 0o755 });
      // A fake bun answers the guard's `--phase dist-tag` as ADR-036 does for a final release.
      writeFileSync(join(dir, "bin", "bun"), '#!/bin/bash\n[ "$*" = "scripts/release-guard.ts --phase dist-tag" ] && echo latest\n', { mode: 0o755 });
      const log = join(dir, "npm.log");
      const env: Record<string, string> = {
        PATH: `${join(dir, "bin")}:${process.env.PATH ?? ""}`,
        RUNNER_TEMP: dir,
        FAKE_NPM_LOG: log,
      };
      if (drillRun !== null) env.DRILL_RUN = drillRun;
      const r = bash(stepShell("Publish"), dir, env);
      return { code: r.code, out: r.out, log: existsSync(log) ? readFileSync(log, "utf8") : "" };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  test("a real release publishes under the tag the guard names (ADR-036), never `drill`", () => {
    const r = publish("false");
    expect(r.code).toBe(0);
    expect(r.log).toBe("publish --access public --tag latest\n");
  });

  test("a drill publishes under `drill`, and a Publish step the drill step never decided for publishes nothing", () => {
    const d = publish("true");
    expect(d.code).toBe(0);
    expect(d.log).toBe("publish --access public --tag drill\n");
    for (const bad of [null, "", "latest", "TRUE"]) {
      const r = publish(bad);
      expect(r.code, `DRILL_RUN=${JSON.stringify(bad)}`).not.toBe(0);
      expect(r.log, `DRILL_RUN=${JSON.stringify(bad)}`).toBe("");
    }
  });

  test("a committed marker is one the script accepts, binds one x.y.z, and names `drill`", () => {
    // #3712 commits the 0.8.56 marker on the drill branch. Whatever is committed
    // must read as a drill for its own version and as a real release for the
    // next one, so a marker left on main is clutter and never a hazard.
    const path = join(ROOT, ".claude", "rungate", "release-drill.json");
    if (!existsSync(path)) return;
    const marker = JSON.parse(readFileSync(path, "utf8")) as { version: string; tag: string };
    expect(marker.tag).toBe("drill");
    expect(marker.version).toMatch(/^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]+)?$/);
    const own = Bun.spawnSync(["bun", SCRIPT, "--marker", path, "--version", marker.version]);
    expect(own.exitCode).toBe(0);
    expect(own.stdout.toString()).toBe("dist_tag=drill\ndrill=true\n");
    const other = Bun.spawnSync(["bun", SCRIPT, "--marker", path, "--version", "99.99.99"]);
    expect(other.stdout.toString()).toBe("dist_tag=latest\ndrill=false\n");
  });
});
