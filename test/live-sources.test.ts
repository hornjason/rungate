/**
 * ADR-048 row 2 (#3942): the declared list of cases whose verdict reads outside
 * the tree, and the reading the no-network CI job takes of it.
 *
 * This file does not claim the criterion the row serves: the registry readings
 * leaving pull request and push runs are #3943's, and a tick here would say they
 * had. What it proves is the list and the job.
 */
import { describe, test, expect } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import {
  FILE_LOAD_NAME,
  LIVE_SOURCE_CASES,
  isBunRunLog,
  isDeclared,
  noNetworkReading,
  parseJunitCases,
  parseUnhandledFiles,
  undeclaredFailures,
  type LiveSourceCase,
} from "../lib/live-sources";
import { LIVE_BOARD_ITEM_IDS } from "../lib/live-board-items";

const ROOT = join(import.meta.dir, "..");

const junit = (cases: Array<{ file: string; name: string; failed?: boolean; classname?: string }>) =>
  `<?xml version="1.0" encoding="UTF-8"?>\n<testsuites name="bun test">\n` +
  cases
    .map((c) =>
      c.failed
        ? `<testcase name="${c.name}" classname="${c.classname ?? "suite"}" file="${c.file}" line="1"><failure type="AssertionError" /></testcase>`
        : `<testcase name="${c.name}" classname="${c.classname ?? "suite"}" file="${c.file}" line="1" />`,
    )
    .join("\n") +
  `\n</testsuites>\n`;

const PLANTED: LiveSourceCase[] = [
  { file: "test/a.test.ts", name: "reads the registry", source: "npm-registry", where: "release", why: "planted" },
];

describe("the junit reading", () => {
  test("a failure and an error are failed, a pass and a skip are not, and entities decode", () => {
    const xml =
      `<testsuites><testsuite name="f">` +
      `<testcase name="ok" classname="s" file="test/a.test.ts" />` +
      `<testcase name="bad &quot;one&quot; &amp; two" classname="s" file="test/a.test.ts"><failure type="x" /></testcase>` +
      `<testcase name="boom" classname="s" file="test/a.test.ts"><error type="y" /></testcase>` +
      `<testcase name="later" classname="s" file="test/a.test.ts"><skipped /></testcase>` +
      `<testcase name="the live tree&apos;s version" classname="s" file="test/a.test.ts"><failure type="x" /></testcase>` +
      `</testsuite></testsuites>`;
    const cases = parseJunitCases(xml);
    expect(cases.map((c) => [c.name, c.failed])).toEqual([
      ["ok", false],
      ['bad "one" & two', true],
      ["boom", true],
      ["later", false],
      ["the live tree's version", true],
    ]);
  });
});

describe("a file that did not load writes no case, only a console-log block", () => {
  const log =
    "test/ok.test.ts:\n(pass) fine [1ms]\n\ntest/distribution-standing.test.ts:\n\n# Unhandled error between tests\n-------------------------------\nerror: FailedToOpenSocket\n";

  test("the log names the file, and the junit report alone cannot", () => {
    expect(parseUnhandledFiles(log).map((c) => [c.file, c.name, c.failed])).toEqual([
      ["test/distribution-standing.test.ts", FILE_LOAD_NAME, true],
    ]);
    expect(parseUnhandledFiles("test/ok.test.ts:\n(pass) fine [1ms]\n")).toEqual([]);
  });

  test("it turns the reading RED unless the list declares the file's load, and a report with the log is never read without it", () => {
    const xml = junit([{ file: "test/ok.test.ts", name: "fine" }]);
    expect(noNetworkReading(xml, PLANTED).verdict).toBe("GREEN");
    const red = noNetworkReading(xml, PLANTED, log);
    expect(red.verdict).toBe("RED");
    expect(red.lines.join("\n")).toContain("test/distribution-standing.test.ts");
    const declared = [
      ...PLANTED,
      { file: "test/distribution-standing.test.ts", name: FILE_LOAD_NAME, source: "npm-registry" as const, where: "release" as const, why: "planted" },
    ];
    expect(noNetworkReading(xml, declared, log).verdict).toBe("GREEN");
  });

  test("an error after the file's first case is still that file's (the marker is not always right under the header)", () => {
    const late = "test/x.test.ts:\n(pass) a [1ms]\n(pass) b [1ms]\n\n# Unhandled error between tests\n---\nerror: FailedToOpenSocket\n";
    expect(parseUnhandledFiles(late).map((c) => c.file)).toEqual(["test/x.test.ts"]);
    // The nearest header wins: a later file's header ends the earlier file's block.
    const two = "test/a.test.ts:\n(pass) a [1ms]\n\ntest/b.test.ts:\n(pass) b [1ms]\n\n# Unhandled error between tests\n";
    expect(parseUnhandledFiles(two).map((c) => c.file)).toEqual(["test/b.test.ts"]);
  });

  test("a log that is not bun's finished-run log is UNMEASURED at the script, never read as 'nothing failed to load'", () => {
    expect(isBunRunLog("test/a.test.ts:\n(pass) a [1ms]\n\n 1 pass\n 0 fail\nRan 1 test across 1 file. [3.00ms]\n")).toBe(true);
    expect(isBunRunLog("")).toBe(false);
    expect(isBunRunLog("some other tool's output\n")).toBe(false);
    const dir = mkdtempSync(join(tmpdir(), "live-sources-emptylog-"));
    const xmlPath = join(dir, "r.xml");
    const logPath = join(dir, "empty.log");
    writeFileSync(xmlPath, junit([{ file: "test/zz.test.ts", name: "fine" }]));
    writeFileSync(logPath, "");
    const r = spawnSync("bun", [join(ROOT, "lib/live-sources.ts"), xmlPath, logPath], { encoding: "utf8" });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("UNMEASURED");
  });

  test("an entity is decoded once: a literal `&#39;` in a title is not turned on into an apostrophe, and hex entities decode", () => {
    const xml = `<testsuites><testsuite><testcase name="a &amp;#39; b and it&#x27;s" classname="" file="test/q.test.ts" /></testsuite></testsuites>`;
    expect(parseJunitCases(xml)[0].name).toBe("a &#39; b and it's");
  });

  test("the script exits 1 when the log it was handed cannot be read", () => {
    const dir = mkdtempSync(join(tmpdir(), "live-sources-log-"));
    const xmlPath = join(dir, "r.xml");
    writeFileSync(xmlPath, junit([{ file: "test/zz.test.ts", name: "fine" }]));
    const r = spawnSync("bun", [join(ROOT, "lib/live-sources.ts"), xmlPath, join(dir, "absent.log")], { encoding: "utf8" });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("UNMEASURED");
  });
});

describe("what the no-network job decides", () => {
  test("a failed case the list does not name is UNDECLARED and turns the reading RED, by name", () => {
    const xml = junit([
      { file: "test/a.test.ts", name: "reads the registry", failed: true },
      { file: "test/b.test.ts", name: "reads the board and nobody declared it", failed: true },
      { file: "test/c.test.ts", name: "reads nothing outside" },
    ]);
    const r = noNetworkReading(xml, PLANTED);
    expect(r.verdict).toBe("RED");
    expect(r.lines.join("\n")).toContain("UNDECLARED: test/b.test.ts :: suite > reads the board and nobody declared it");
    expect(r.lines.join("\n")).not.toContain("UNDECLARED: test/a.test.ts");
  });

  test("a declared case that fails is the list working: GREEN", () => {
    const r = noNetworkReading(junit([{ file: "test/a.test.ts", name: "reads the registry", failed: true }]), PLANTED);
    expect(r.verdict).toBe("GREEN");
  });

  test("the same failure is RED once the list no longer names it (the list is what decides)", () => {
    const xml = junit([{ file: "test/a.test.ts", name: "reads the registry", failed: true }]);
    expect(noNetworkReading(xml, PLANTED).verdict).toBe("GREEN");
    expect(noNetworkReading(xml, []).verdict).toBe("RED");
  });

  test("a report holding no case is UNMEASURED, never GREEN", () => {
    expect(noNetworkReading("", PLANTED).verdict).toBe("UNMEASURED");
    expect(noNetworkReading("<testsuites></testsuites>", PLANTED).verdict).toBe("UNMEASURED");
  });

  test("a name declared in another file is not declared here", () => {
    const cases = parseJunitCases(junit([{ file: "test/other.test.ts", name: "reads the registry", failed: true }]));
    expect(undeclaredFailures(cases, PLANTED)).toHaveLength(1);
  });

  test("the script exits non-zero on an undeclared case and on an empty report, zero otherwise", () => {
    const dir = mkdtempSync(join(tmpdir(), "live-sources-"));
    const run = (xml: string) => {
      const path = join(dir, "r.xml");
      writeFileSync(path, xml);
      return spawnSync("bun", [join(ROOT, "lib/live-sources.ts"), path], { encoding: "utf8" });
    };
    const undeclared = run(junit([{ file: "test/zz-undeclared.test.ts", name: "reads the net", failed: true }]));
    expect(undeclared.status).toBe(1);
    expect(undeclared.stdout).toContain("UNDECLARED: test/zz-undeclared.test.ts");
    expect(run("").status).toBe(1);
    expect(run(junit([{ file: "test/zz.test.ts", name: "fine" }])).status).toBe(0);
    expect(spawnSync("bun", [join(ROOT, "lib/live-sources.ts"), join(dir, "absent.xml")], { encoding: "utf8" }).status).toBe(1);
  });
});

describe("the declared list itself", () => {
  test("every entry names a real file that holds the case's name, and none is listed twice", () => {
    const seen = new Set<string>();
    for (const c of LIVE_SOURCE_CASES) {
      const key = `${c.file}::${c.name}`;
      expect(seen.has(key), `${key} is listed twice`).toBe(false);
      seen.add(key);
      expect(existsSync(join(ROOT, c.file)), `${c.file} is on the list and does not exist`).toBe(true);
      const text = readFileSync(join(ROOT, c.file), "utf8");
      // A test title is a string literal in the file; a template literal or a
      // title built at run time cannot be checked here and must be spelled out.
      // A load entry names the file, not a case: there is no title to find.
      // "(unnamed)" is what bun writes for a failed hook: the file must hold one.
      const holds = c.name === FILE_LOAD_NAME || (c.name === "(unnamed)" ? text.includes("beforeAll(") : text.includes(c.name));
      expect(holds, `${c.file} holds no case named "${c.name}": a renamed case silently leaves the list`).toBe(true);
    }
  });

  test("the SC-823 registry cases are on the list as npm-registry readings", () => {
    const registry = LIVE_SOURCE_CASES.filter((c) => c.file === "test/distribution-standing.test.ts");
    expect(registry.length).toBeGreaterThanOrEqual(3);
    for (const c of registry) expect(c.source).toBe("npm-registry");
    for (const name of [
      "the published version in SUCCESS.md is one the registry serves",
      "the live tree has no distribution violations",
      "the live tree's version is one a consumer can obtain, or is being published now",
    ]) {
      expect(isDeclared({ file: "test/distribution-standing.test.ts", name, classname: "", failed: true }), name).toBe(true);
    }
  });

  test("the live-board items are read by one declared stage-ladder case, and the ids it reads are the ADR's eleven", () => {
    const ladder = LIVE_SOURCE_CASES.filter((c) => c.file === "test/stage-ladder.test.ts");
    expect(ladder.length).toBeGreaterThanOrEqual(1);
    for (const c of ladder) {
      expect(c.source).toBe("github-api");
      expect(c.where).toBe("merge-base");
    }
    expect(LIVE_BOARD_ITEM_IDS).toHaveLength(11);
  });

  test("only a live-board case may run on a pull request, so a registry case is never homed there", () => {
    for (const c of LIVE_SOURCE_CASES) {
      if (c.source === "npm-registry") expect(c.where, `${c.name} reads the registry`).toBe("release");
      if (c.where === "merge-base") expect(c.source).toBe("github-api");
    }
  });
});

describe("the CI job that enforces the list", () => {
  const ci = readFileSync(join(ROOT, ".github/workflows/ci.yml"), "utf8");
  const job = ci.slice(ci.indexOf("\n  test-no-network:"));

  test("exists, is not the required `test`, and is not a dependency of it", () => {
    expect(ci).toContain("\n  test-no-network:");
    const aggregate = ci.slice(ci.indexOf("\n  test:"), ci.indexOf("\n  test-no-network:"));
    expect(aggregate).toContain("needs: test-shard");
    expect(aggregate).not.toContain("test-no-network");
  });

  test("refuses the network with a namespace, proves it refused, and decides with the declared list", () => {
    expect(job).toContain("unshare --net");
    expect(job).toContain("registry.npmjs.org");
    expect(job).toContain("exit 97");
    expect(job).toContain("bun lib/live-sources.ts");
    expect(job).toContain("--reporter=junit");
  });

  test("the suite's status is captured with ||, because the runner's bash -e would end the step", () => {
    // Removing the `|| status=$?` leaves a bare failing command under errexit:
    // the substrings above survive, the reader is never reached.
    const lines = job.split("\n");
    const at = lines.findIndex((l) => l.includes("unshare --net -- bash -c"));
    expect(at).toBeGreaterThan(-1);
    expect(lines[at]).toMatch(/\|\| status=\$\?\s*$/);
    expect(lines[at - 1]).toMatch(/^\s*status=0\s*$/);
  });

  test("installs before the network is taken away", () => {
    expect(job.indexOf("bun install")).toBeGreaterThan(-1);
    expect(job.indexOf("bun install")).toBeLessThan(job.indexOf("unshare --net"));
  });
});
