/**
 * ADR-048 row 2 (#3942): the declared list of cases whose verdict reads outside
 * the tree, and the reading the no-network CI job takes of it.
 *
 * This file does not claim the criterion the rows serve; test/protect-merge-base.test.ts
 * does, once the no-network job was green on main (#3977's fix-forward landed) and
 * PROTECT-1 was gated by the merge-base rule (#4050). What this file proves is the
 * list, the job's reader, and (#3943, #3991) that every file holding a declared
 * `release` case gates it on `registryCasesRun`.
 */
import { describe, test, expect } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync, existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { callerFrame, OWNER_RUN_KEY } from "../lib/no-network-preload";
import { withReadOwner } from "../lib/branch-protection";
import { generateConformityTest } from "../lib/scaffold/steps";
import {
  FILE_LOAD_NAME,
  LIVE_SOURCE_CASES,
  isBunRunLog,
  isDeclared,
  noNetworkReading,
  parseAttempts,
  parseJunitCases,
  parseUnhandledFiles,
  sourceOfHost,
  undeclaredAttempts,
  registryCasesRun,
  REGISTRY_READING_ENV,
  REGISTRY_READING_VALUE,
  undeclaredFailures,
  type LiveSourceCase,
} from "../lib/live-sources";
import { LIVE_BOARD_ITEM_IDS } from "../lib/live-board-items";

const ROOT = join(import.meta.dir, "..");

// A nested `bun test` over a planted fixture keeps bun's 5,000 ms per case unless told otherwise. The
// fixtures fetch `.invalid` hosts, and a lookup that waits out one resolver retry (glibc waits 5 s) is
// killed at exactly that line, so the nested run exits 1 and a clean tree reads red (#4486). Every
// fixture run goes through this helper so the case budget is one number; NESTED_RUN_MS is the budget
// of an outer case that holds such a run, above a nested run that waits out a few retries.
const NESTED_CASE_MS = 20_000;
const NESTED_RUN_MS = 60_000;
const nestedBunTest = (args: string[], options: Parameters<typeof spawnSync>[2] & { cwd?: string }) =>
  spawnSync("bun", ["test", "--timeout", String(NESTED_CASE_MS), ...args], { ...options, encoding: "utf8" });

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
    // Clean report: zero only with an attempts log; without argv[4] the check refuses (#3977).
    const clean = junit([{ file: "test/zz.test.ts", name: "fine" }]);
    expect(run(clean).status).toBe(1);
    expect(run(clean).stdout).toContain("attempts log");
    const logFile = join(dir, "attempts.jsonl");
    writeFileSync(logFile, "");
    const withLog = spawnSync("bun", [join(ROOT, "lib/live-sources.ts"), join(dir, "r.xml"), "", logFile], { encoding: "utf8" });
    expect(withLog.status).toBe(0);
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

describe("#3943, #3991: the registry readings leave pull request and push runs and run in release.yml", () => {
  // SC-2851: no exemption list. A file holding a declared `release` case calls
  // `registryCasesRun` and reads its `.run`, or it is not on the list.
  test("every file with a declared release case calls registryCasesRun and reads its answer", () => {
    const files = [...new Set(LIVE_SOURCE_CASES.filter((c) => c.where === "release").map((c) => c.file))];
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const src = readFileSync(join(ROOT, file), "utf8");
      expect(/registryCasesRun\(/.test(src), `${file} holds a declared release case and never calls registryCasesRun`).toBe(true);
      expect(/\.run\b/.test(src), `${file} calls registryCasesRun and never reads its .run`).toBe(true);
    }
  });

  const at = (env: Record<string, string>) => registryCasesRun(env);

  test("a pull_request, a push and a merge_group do not read the registry; a tag, the rehearsal, release.yml's reading and an unnamed event do", () => {
    for (const GITHUB_EVENT_NAME of ["pull_request", "push", "merge_group"]) {
      expect(at({ GITHUB_EVENT_NAME }).run, GITHUB_EVENT_NAME).toBe(false);
    }
    expect(at({ GITHUB_EVENT_NAME: "push", GITHUB_REF: "refs/tags/v1.2.3", GITHUB_REF_TYPE: "tag" }).run).toBe(true);
    expect(at({ GITHUB_EVENT_NAME: "workflow_dispatch", GITHUB_WORKFLOW: "Release rehearsal" }).run).toBe(true);
    expect(at({ GITHUB_EVENT_NAME: "push", [REGISTRY_READING_ENV]: REGISTRY_READING_VALUE }).run).toBe(true);
    expect(at({ GITHUB_EVENT_NAME: "schedule" }).run).toBe(true);
    expect(at({}).run, "a local run reads the registry as it did before").toBe(true);
    // The switch is read exactly: another value turns nothing on.
    expect(at({ GITHUB_EVENT_NAME: "pull_request", [REGISTRY_READING_ENV]: "1" }).run).toBe(false);
  });

  // The same poisoned `fetch` on both runs, and only the event differs: a
  // registry read that happens throws "POISON", the file does not load, and the
  // run is red. Off the gate the file loads, skips the four registry cases and
  // passes every planted-reading case, so the gate is what is witnessed.
  const dir = mkdtempSync(join(tmpdir(), "live-sources-registry-"));
  const preload = join(dir, "poison-fetch.ts");
  writeFileSync(preload, `globalThis.fetch = (() => { throw new Error("POISON: a network read"); }) as unknown as typeof fetch;\n`);
  const runStanding = (env: Record<string, string>) => {
    const clean: Record<string, string | undefined> = { ...process.env };
    for (const k of ["GITHUB_EVENT_NAME", "GITHUB_WORKFLOW", "GITHUB_REF", "GITHUB_REF_TYPE", REGISTRY_READING_ENV]) delete clean[k];
    const r = spawnSync("bun", ["test", "--preload", preload, join(ROOT, "test/distribution-standing.test.ts")], {
      cwd: ROOT,
      env: { ...clean, ...env } as Record<string, string>,
      encoding: "utf8",
    });
    return { status: r.status, out: `${r.stdout}${r.stderr}` };
  };

  for (const event of ["pull_request", "push", "merge_group"]) {
    test(`a ${event} run loads distribution-standing with no registry read and skips the four registry cases`, () => {
      const r = runStanding({ GITHUB_EVENT_NAME: event });
      expect(r.out).not.toContain("POISON");
      expect(r.status, r.out).toBe(0);
      expect(r.out).toMatch(/\b4 skip\b/);
    });
  }

  test("the same poisoned run, with release.yml's reading set, reads the registry — so the gate is what spared the file", () => {
    const r = runStanding({ GITHUB_EVENT_NAME: "pull_request", [REGISTRY_READING_ENV]: REGISTRY_READING_VALUE });
    expect(r.out).toContain("POISON");
    expect(r.status).not.toBe(0);
  });

  test("every registry case of distribution-standing is declared, and the file runs them through the one gate", () => {
    const text = readFileSync(join(ROOT, "test/distribution-standing.test.ts"), "utf8");
    const gated = [...text.matchAll(/registryCase\(\s*"([^"]+)"/g)].map((m) => m[1]);
    expect(gated).toHaveLength(4);
    for (const name of gated) {
      expect(isDeclared({ file: "test/distribution-standing.test.ts", name, classname: "", failed: true }), name).toBe(true);
    }
    expect(text.match(/registryCasesRun\(/g)).toHaveLength(1);
  });

  test("release.yml hands its `bun test` the reading, so the registry cases run there by declaration", () => {
    const release = readFileSync(join(ROOT, ".github/workflows/release.yml"), "utf8");
    const step = release.slice(release.indexOf("      - run: bun test\n"), release.indexOf("      - run: bun scripts/typecheck.ts"));
    expect(step).toContain("- run: bun test");
    expect(step).toContain(`${REGISTRY_READING_ENV}: ${REGISTRY_READING_VALUE}`);
  });
});

describe("the CI job that enforces the list", () => {
  const ci = readFileSync(join(ROOT, ".github/workflows/ci.yml"), "utf8");
  const job = ci.slice(ci.indexOf("\n  test-no-network:"));

  test("exists, is not the required `test`, and its result does not decide the suite verdict", () => {
    expect(ci).toContain("\n  test-no-network:");
    const aggregate = ci.slice(ci.indexOf("\n  test:"), ci.indexOf("\n  test-no-network:"));
    // CRC-C5 (#4079, ADR-050): the aggregate now waits on the job so the step that
    // reads "a job this diff added or changed" has its result. That is a reading,
    // not a verdict: the shard rollup still reads test-shard alone, and the job's
    // result appears only in the changed-job step's CHANGED_JOB_RESULTS.
    expect(aggregate).toContain("needs: [test-shard, test-no-network]");
    expect(aggregate).toContain("SHARD_ROLLUP: ${{ needs.test-shard.result }}");
    const mentions = aggregate.split("\n").filter(l => l.includes("needs.test-no-network"));
    expect(mentions).toHaveLength(1);
    expect(mentions[0]).toContain("CHANGED_JOB_RESULTS:");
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

  test("#3977: the suite runs under the attempts preload and the reader is handed its log", () => {
    expect(job).toContain("--preload ./lib/no-network-preload.ts");
    expect(job).toMatch(/NO_NETWORK_ATTEMPTS: .*attempts\.jsonl/);
    expect(job).toContain('bun lib/live-sources.ts "$NO_NETWORK_REPORT" "$NO_NETWORK_LOG" "$NO_NETWORK_ATTEMPTS"');
  });
});

// #3977 (ADR-048 row 2): a case that reads outside the tree and then catches the
// refusal, passes or skips has no failure in the junit report. The preload
// records the attempt and the reader names the case. Each row below is RED on a
// reader that ignores the attempts log (main's), which is the proof it can fail.
describe("#3977: an attempt to reach outside the tree is named, whatever the case did next", () => {
  const FILE = "test/a.test.ts";
  const DECLARED: LiveSourceCase[] = [
    { file: FILE, name: "declared reader", source: "github-api", where: "merge-base", why: "planted" },
  ];
  /** Two cases: `declared reader` starts at line 10, `quiet catcher` at line 30. */
  const xml = (extra = "") =>
    `<testsuites><testsuite name="f">` +
    `<testcase name="declared reader" classname="" file="${FILE}" line="10" />` +
    `<testcase name="quiet catcher" classname="" file="${FILE}" line="30" />` +
    extra +
    `</testsuite></testsuites>`;
  const log = (attempts: Array<{ host: string; file: string; line: number }>) =>
    parseAttempts(attempts.map((a) => JSON.stringify(a)).join("\n"));

  test("an undeclared case that caught the refused fetch and PASSED is RED, by name and host", () => {
    const r = noNetworkReading(xml(), DECLARED, "", log([{ host: "api.github.com", file: FILE, line: 31 }]));
    expect(r.verdict).toBe("RED");
    expect(r.lines.join("\n")).toContain(`UNDECLARED ATTEMPT: ${FILE} :: quiet catcher -> api.github.com`);
    // The same report, read the way main reads it (no attempts), says GREEN: this is the defect.
    expect(noNetworkReading(xml(), DECLARED).verdict).toBe("GREEN");
  });

  test("an undeclared case that is SKIPPED after trying is RED too", () => {
    const skipped = `<testsuites><testsuite name="f"><testcase name="skipper" classname="" file="${FILE}" line="50"><skipped /></testcase></testsuite></testsuites>`;
    const r = noNetworkReading(skipped, DECLARED, "", log([{ host: "registry.npmjs.org", file: FILE, line: 52 }]));
    expect(r.verdict).toBe("RED");
    expect(r.lines.join("\n")).toContain(`${FILE} :: skipper -> registry.npmjs.org`);
  });

  test("cases that share one line (test.each) are all charged: a declared sibling does not excuse an undeclared one", () => {
    const shared =
      `<testsuites><testsuite name="f">` +
      `<testcase name="declared reader" classname="" file="${FILE}" line="10" />` +
      `<testcase name="each row two" classname="" file="${FILE}" line="10" />` +
      `</testsuite></testsuites>`;
    const r = noNetworkReading(shared, DECLARED, "", log([{ host: "api.github.com", file: FILE, line: 11 }]));
    expect(r.verdict).toBe("RED");
    expect(r.lines.join("\n")).toContain(`${FILE} :: each row two -> api.github.com`);
    expect(r.lines.join("\n")).not.toContain("declared reader ->");
  });

  test("an attempt by a declared case is the list working: GREEN, and the line says how many", () => {
    const r = noNetworkReading(xml(), DECLARED, "", log([{ host: "api.github.com", file: FILE, line: 12 }]));
    expect(r.verdict).toBe("GREEN");
    expect(r.lines.join("\n")).toContain("1 attempt(s)");
  });

  test("no attempts at all is GREEN, and the same attempt is RED once the list stops naming the case", () => {
    expect(noNetworkReading(xml(), DECLARED, "", log([])).verdict).toBe("GREEN");
    const tries = log([{ host: "api.github.com", file: FILE, line: 12 }]);
    expect(noNetworkReading(xml(), DECLARED, "", tries).verdict).toBe("GREEN");
    expect(noNetworkReading(xml(), [], "", tries).verdict).toBe("RED");
  });

  test("an attempt with no test frame is undeclared; one above every case is declared only when the list names its file", () => {
    const cases = parseJunitCases(xml());
    expect(undeclaredAttempts([{ host: "h", file: "", line: 0 }], cases, DECLARED).map((u) => u.label)).toEqual(["(no test frame on the stack)"]);
    const hook = { host: "api.github.com", file: FILE, line: 3 };
    // A declared case does not excuse a hook; only an entry naming a hook does.
    expect(undeclaredAttempts([hook], cases, DECLARED)).toHaveLength(1);
    const withHook: LiveSourceCase[] = [...DECLARED, { file: FILE, name: "(unnamed)", source: "github-api", where: "merge-base", why: "planted hook" }];
    expect(undeclaredAttempts([hook], cases, withHook)).toEqual([]);
    expect(undeclaredAttempts([hook], cases, [])).toHaveLength(1);
  });

  test("an attempt with no test frame names the repo code that made it, when the log says (#3977)", () => {
    const cases = parseJunitCases(xml());
    const parsed = parseAttempts('{"host":"api.github.com","file":"","line":0,"via":"lib/github.ts:41"}\n');
    expect(parsed.ok && parsed.attempts[0].via).toBe("lib/github.ts:41");
    const labels = undeclaredAttempts(parsed.ok ? parsed.attempts : [], cases, DECLARED).map((u) => u.label);
    expect(labels).toEqual(["(no test frame on the stack; called from lib/github.ts:41)"]);
    // the preload side: skips its own frame and node_modules, takes the innermost repo frame
    const stack = ["Error", "    at record (/w/lib/no-network-preload.ts:90:5)", "    at x (/w/node_modules/p/i.js:1:1)", "    at fetchIt (/w/lib/github.ts:41:9)", "    at y (/w/lib/z.ts:2:2)"].join("\n");
    expect(callerFrame(stack, "/w")).toBe("lib/github.ts:41");
    expect(callerFrame("Error\n    at native", "/w")).toBe("");
  });

  // The cases the first run of the job named on main (PR #3987, 2026-12-07 14:00Z). Each is a case whose
  // verdict reads the registry; leaving one off the list is what turned shards 2 and 4 red.
  test("the cases the no-network job named on main are on the declared list (#3977)", () => {
    const named: Array<[string, string]> = [
      ["test/instruction-compliance.test.ts", "at least one external tool is available"],
      ["test/instruction-compliance.test.ts", "#755: agent briefs are read by at least one tool"],
      ["test/instruction-compliance.test.ts", "#755: AGENTS.md is read by at least one tool"],
      ["test/distribution-contents-refusal.test.ts", "the step's own shell: STALE raises mismatch and the version; UNMEASURED raises only the version"],
      ["test/published-artifact.test.ts", FILE_LOAD_NAME],
    ];
    for (const [file, name] of named) {
      expect(LIVE_SOURCE_CASES.some((d) => d.file === file && d.name === name), `${file} :: ${name}`).toBe(true);
    }
    // and the registry reading by that file's top level is excused by the file-level entry, not by a case entry
    const top = { host: "registry.npmjs.org", file: "test/published-artifact.test.ts", line: 66 };
    const cases = [{ file: "test/published-artifact.test.ts", classname: "", name: "later case", line: 200, failed: false }];
    expect(undeclaredAttempts([top], cases, LIVE_SOURCE_CASES)).toEqual([]);
    expect(undeclaredAttempts([top], cases, LIVE_SOURCE_CASES.filter((d) => !(d.file === top.file && d.name === FILE_LOAD_NAME)))).toHaveLength(1);
  });

  test("an unreadable attempts log is UNMEASURED, never GREEN", () => {
    expect(parseAttempts("not json").ok).toBe(false);
    expect(parseAttempts('{"host":1}').ok).toBe(false);
    const r = noNetworkReading(xml(), DECLARED, "", { ok: false, why: "gone" });
    expect(r.verdict).toBe("UNMEASURED");
  });

  describe("the preload itself, run by bun on a fixture and read back", () => {
    const dir = mkdtempSync(join(tmpdir(), "rungate-no-network-preload-"));
    const fixture = [
      `import { test } from "bun:test";`,
      `import http from "node:http";`,
      `test("catches a fetch", async () => { await fetch("http://fetch-catcher.invalid/x").catch(() => {}); });`,
      `test("catches an http request", async () => {`,
      `  await new Promise<void>((done) => { const q = http.get("http://http-catcher.invalid/x", () => done()); q.on("error", () => done()); });`,
      `});`,
      `test("declared reader", async () => { await fetch("http://declared.invalid/x").catch(() => {}); });`,
      // A helper below a DECLARED case, called by an undeclared one: charged to the caller, not the case above the helper.
      `async function viaHelper() {`,
      `  await fetch("http://helper-catcher.invalid/x").catch(() => {});`,
      `}`,
      `test("calls a helper", async () => { await viaHelper(); });`,
      `test("loopback only", async () => { await fetch("http://127.0.0.1:1/x").catch(() => {}); });`,
      ``,
    ].join("\n");
    writeFileSync(join(dir, "fixture.test.ts"), fixture);
    const attemptsPath = join(dir, "attempts.jsonl");
    const reportPath = join(dir, "report.xml");
    const run = nestedBunTest(
      ["--preload", join(ROOT, "lib/no-network-preload.ts"), "--reporter=junit", `--reporter-outfile=${reportPath}`, "fixture.test.ts"],
      { cwd: dir, env: { ...process.env, NO_NETWORK_ATTEMPTS: attemptsPath } },
    );
    const fixtureDeclared: LiveSourceCase[] = [
      { file: "fixture.test.ts", name: "declared reader", source: "github-api", where: "merge-base", why: "planted" },
    ];

    test("the fixture ran and the preload wrote its log", () => {
      expect(run.status).toBe(0);
      expect(existsSync(attemptsPath)).toBe(true);
    });

    test("it recorded the fetch and the http request, with the test's own file, and not the loopback one", () => {
      const parsed = parseAttempts(readFileSync(attemptsPath, "utf8"));
      expect(parsed.ok).toBe(true);
      const attempts = parsed.ok ? parsed.attempts : [];
      expect(attempts.map((a) => a.host).sort()).toEqual(["declared.invalid", "fetch-catcher.invalid", "helper-catcher.invalid", "http-catcher.invalid"]);
      expect(attempts.every((a) => a.file === "fixture.test.ts" && a.line > 0)).toBe(true);
    });

    test("the reader names exactly the three undeclared catchers, each PASSED in the report", () => {
      const xmlText = readFileSync(reportPath, "utf8");
      expect(parseJunitCases(xmlText).every((c) => !c.failed)).toBe(true);
      const attempts = parseAttempts(readFileSync(attemptsPath, "utf8"));
      const r = noNetworkReading(xmlText, fixtureDeclared, "", attempts);
      expect(r.verdict).toBe("RED");
      const text = r.lines.join("\n");
      expect(text).toContain("fixture.test.ts :: catches a fetch -> fetch-catcher.invalid");
      expect(text).toContain("fixture.test.ts :: catches an http request -> http-catcher.invalid");
      expect(text).toContain("fixture.test.ts :: calls a helper -> helper-catcher.invalid");
      expect(text).not.toContain("declared reader ->");
      expect(text).not.toContain("loopback only");
      expect(noNetworkReading(xmlText, fixtureDeclared).verdict).toBe("GREEN");
    });

    test("the script exits 1 on those attempts, and 1 when the attempts file was never written (the preload did not run)", () => {
      const script = join(ROOT, "lib/live-sources.ts");
      const red = spawnSync("bun", [script, reportPath, "", attemptsPath], { encoding: "utf8" });
      expect(red.status).toBe(1);
      expect(red.stdout).toContain("UNDECLARED ATTEMPT");
      const missing = spawnSync("bun", [script, reportPath, "", join(dir, "never-written.jsonl")], { encoding: "utf8" });
      expect(missing.status).toBe(1);
      expect(missing.stdout).toContain("UNMEASURED");
    });

    // The attempt scaffold-conformity's top level makes: after an await no frame of the file remains (#3977).
    // The owner reaches the generated source as hex, which cannot close a string or a statement:
    // JSON.stringify is not a code sanitiser (#3990, js/bad-code-sanitization).
    const ownerHex = (owner: string): string => {
      const hex = Buffer.from(owner).toString("hex");
      if (!/^[0-9a-f]*$/.test(hex)) throw new Error("hex encoding produced a non-hex digit");
      return hex;
    };
    const frameless = (owner: string | null): string => [
      `import { test } from "bun:test";`,
      // the continuation runs from a promise the helper made, so no frame of this file is left on the stack
      `import { go } from "./helper";`,
      owner
        ? `void (Reflect.get(globalThis, ${JSON.stringify(OWNER_RUN_KEY)}) as <T>(f: string, fn: () => T) => T)(Buffer.from("${ownerHex(owner)}", "hex").toString(), () => go());`
        : `void go();`,
      `test("waits", async () => { await new Promise((r) => setTimeout(r, 200)); });`,
      ``,
    ].join("\n");
    const runFrameless = (owner: string | null) => {
      const d = mkdtempSync(join(tmpdir(), "rungate-no-network-owner-"));
      writeFileSync(join(d, "fixture.test.ts"), frameless(owner));
      writeFileSync(join(d, "helper.ts"), `export const go = () => Promise.resolve().then(() => fetch("http://top-level.invalid.github.com/x").catch(() => {}));\n`);
      const log = join(d, "attempts.jsonl");
      nestedBunTest(["--preload", join(ROOT, "lib/no-network-preload.ts"), "fixture.test.ts"], { cwd: d, env: { ...process.env, NO_NETWORK_ATTEMPTS: log } });
      const parsed = parseAttempts(readFileSync(log, "utf8"));
      return parsed.ok ? parsed.attempts : [];
    };

    test("a top-level read that lost its frames is charged to the file that names itself, and to nobody otherwise", () => {
      const owned = runFrameless("fixture.test.ts");
      expect(owned.map((a) => [a.host, a.file])).toEqual([["top-level.invalid.github.com", "fixture.test.ts"]]);
      const unowned = runFrameless(null);
      expect(unowned.map((a) => [a.host, a.file])).toEqual([["top-level.invalid.github.com", ""]]);
      // the declared FILE_LOAD_NAME entry excuses the owned attempt and only that one
      const file = [{ file: "fixture.test.ts", name: FILE_LOAD_NAME, source: "github-api" as const, where: "release" as const, why: "planted" }];
      expect(undeclaredAttempts(owned, [], file)).toEqual([]);
      expect(undeclaredAttempts(unowned, [], file)).toHaveLength(1);
    }, NESTED_RUN_MS);

    test("an owner scoped to one file's probe is not inherited by a frameless read in the next file of the same process", () => {
      const d = mkdtempSync(join(tmpdir(), "rungate-no-network-leak-"));
      // a.test.ts is the shape the generator emits: the owner runs the read, nothing is left set after
      writeFileSync(join(d, "a.test.ts"), [
        `import { test } from "bun:test";`,
        `import { go } from "./helper";`,
        `const run = Reflect.get(globalThis, ${JSON.stringify(OWNER_RUN_KEY)}) as <T>(f: string, fn: () => T) => T;`,
        `const probe = async () => run("a.test.ts", () => go("http://owned.invalid/x"));`,
        `test("a", async () => { await probe(); });`,
        ``,
      ].join("\n"));
      // b.test.ts never sets the key and reads after a promise hop, so it has no frame either
      writeFileSync(join(d, "b.test.ts"), [
        `import { test } from "bun:test";`,
        `import { go } from "./helper";`,
        `test("b", async () => { await go("http://other.invalid/x"); });`,
        ``,
      ].join("\n"));
      writeFileSync(join(d, "helper.ts"), `export const go = (u: string) => Promise.resolve().then(() => fetch(u).catch(() => {}));\n`);
      const log = join(d, "attempts.jsonl");
      const run = nestedBunTest(["--preload", join(ROOT, "lib/no-network-preload.ts"), "a.test.ts", "b.test.ts"], { cwd: d, env: { ...process.env, NO_NETWORK_ATTEMPTS: log } });
      expect(run.status).toBe(0);
      const parsed = parseAttempts(readFileSync(log, "utf8"));
      expect(parsed.ok).toBe(true);
      const attempts = parsed.ok ? parsed.attempts : [];
      expect(attempts.map((a) => [a.host, a.file === "" ? "" : "owned"]).sort()).toEqual([["other.invalid", ""], ["owned.invalid", "owned"]]);
      expect(attempts.find((a) => a.host === "owned.invalid")?.file).toBe("a.test.ts");
    }, NESTED_RUN_MS);

    // #4017: the owner is the probe's own doing, so EVERY caller's read is attributed, not only the generated conformity test's.
    const runProbeCallers = (body: string) => {
      const d = mkdtempSync(join(tmpdir(), "rungate-no-network-probe-"));
      writeFileSync(join(d, "caller.test.ts"), [
        `import { test } from "bun:test";`,
        `import { githubProtectionProbe } from ${JSON.stringify(join(ROOT, "lib/branch-protection"))};`,
        `import { LIVE_PROBES, readHumanSteps } from ${JSON.stringify(join(ROOT, "lib/scaffold/human-steps"))};`,
        body,
        `test("waits", async () => { await new Promise((r) => setTimeout(r, 50)); });`,
        ``,
      ].join("\n"));
      const log = join(d, "attempts.jsonl");
      nestedBunTest(["--preload", join(ROOT, "lib/no-network-preload.ts"), "caller.test.ts"], {
        cwd: d,
        env: { ...process.env, NO_NETWORK_ATTEMPTS: log, GITHUB_TOKEN: "x", GH_TOKEN: "x", GITHUB_API_URL: "" },
      });
      const parsed = parseAttempts(readFileSync(log, "utf8"));
      return parsed.ok ? parsed.attempts : [];
    };
    const viaHumanSteps = [
      `const none = { kind: "UNMEASURED", why: "stub" } as const;`,
      `const probes = { ...LIVE_PROBES, slug: () => ({ kind: "READ", value: "o/r" }), boardId: () => none, secret: async () => none, variable: async () => none };`,
      `await readHumanSteps(".", probes as never);`,
    ].join("\n");

    test("a frameless githubProtectionProbe read is charged to the test file that called it, for the probe called directly and through readHumanSteps", () => {
      for (const [how, body] of [["directly", `await githubProtectionProbe("o/r");`], ["through readHumanSteps", viaHumanSteps]] as const) {
        const attempts = runProbeCallers(body);
        expect(attempts.length, `${how}: the probe read nothing outside the tree, so this proves nothing`).toBeGreaterThan(0);
        expect(attempts.filter((a) => a.file !== "caller.test.ts").map((a) => [a.host, a.file, a.via]), `${how}: a read charged to no file`).toEqual([]);
      }
    }, NESTED_RUN_MS);

    test("the probe never overrides an owner a file named around it", () => {
      const attempts = runProbeCallers([
        `await githubProtectionProbe("o/r");`,
        `const run = Reflect.get(globalThis, ${JSON.stringify(OWNER_RUN_KEY)}) as <T>(f: string, fn: () => T) => T;`,
        `await run("claimed.test.ts", () => githubProtectionProbe("o/r"));`,
      ].join("\n"));
      expect(new Set(attempts.map((a) => a.file))).toEqual(new Set(["caller.test.ts", "claimed.test.ts"]));
    }, NESTED_RUN_MS);

    test("withReadOwner runs the read unowned, and returns its value, where the preload published no owner function", async () => {
      // the no-network job runs this file under the preload, so take the function away for the call
      const saved = Reflect.get(globalThis, OWNER_RUN_KEY);
      Reflect.deleteProperty(globalThis, OWNER_RUN_KEY);
      try {
        expect(await withReadOwner(async () => 7)).toBe(7);
      } finally {
        if (saved !== undefined) Reflect.set(globalThis, OWNER_RUN_KEY, saved);
      }
    });

    test("a file declared for one source does not declare a frameless read of another", () => {
      const declared = [{ file: "x.test.ts", name: FILE_LOAD_NAME, source: "github-api" as const, where: "release" as const, why: "planted" }];
      const at = (host: string) => [{ host, file: "x.test.ts", line: 0 }];
      expect(undeclaredAttempts(at("api.github.com"), [], declared)).toEqual([]);
      expect(undeclaredAttempts(at("registry.npmjs.org"), [], declared)).toHaveLength(1);
      expect(undeclaredAttempts(at("unknown.invalid"), [], declared)).toHaveLength(1);
      expect([sourceOfHost("api.github.com"), sourceOfHost("registry.npmjs.org:443"), sourceOfHost("example.com")]).toEqual(["github-api", "npm-registry", null]);
    });

    test("two probes from two files that overlap in one process are each charged to the file that made the read (#4032)", () => {
      const d = mkdtempSync(join(tmpdir(), "rungate-no-network-overlap-"));
      const run = `const run = Reflect.get(globalThis, ${JSON.stringify(OWNER_RUN_KEY)}) as <T>(f: string, fn: () => T) => T;`;
      // Bun runs test files one after another and drops a finished file's pending timers, so two FILES
      // cannot be made to overlap in a fixture. What overlaps is the two owned reads, in one process:
      // a's starts first and is still in flight (200 ms) when b's starts alongside it. A key set while a's
      // read runs, or overwritten by b's, charges b's read (and a's) to the wrong file. The reads
      // are frameless (made after an await in helper.ts), so the owner is the only thing naming a file.
      writeFileSync(join(d, "overlap.test.ts"), [
        `import { test } from "bun:test";`,
        `import { go } from "./helper";`,
        run,
        `test("two owners at once", async () => {`,
        `  await Promise.all([`,
        `    run("a.test.ts", async () => { await new Promise((r) => setTimeout(r, 200)); await go("http://a-owned.invalid/x"); }),`,
        `    (async () => { await new Promise((r) => setTimeout(r, 50)); await run("b.test.ts", async () => { await go("http://b-owned.invalid/x"); }); })(),`,
        `  ]);`,
        `  await go("http://unowned.invalid/x");`,
        `});`,
        ``,
      ].join("\n"));
      writeFileSync(join(d, "helper.ts"), `export const go = (u: string) => Promise.resolve().then(() => fetch(u).catch(() => {}));\n`);
      const log = join(d, "attempts.jsonl");
      const r = nestedBunTest(["--preload", join(ROOT, "lib/no-network-preload.ts"), "overlap.test.ts"], { cwd: d, env: { ...process.env, NO_NETWORK_ATTEMPTS: log } });
      expect(r.status).toBe(0);
      const parsed = parseAttempts(readFileSync(log, "utf8"));
      expect(parsed.ok).toBe(true);
      const attempts = parsed.ok ? parsed.attempts : [];
      expect(attempts.map((a) => [a.host, a.file]).sort()).toEqual([
        ["a-owned.invalid", "a.test.ts"],
        ["b-owned.invalid", "b.test.ts"],
        ["unowned.invalid", ""],
      ]);
      // a declared a.test.ts for github-api only: the same three reads, as github reads, excuse a's and not b's
      const declared = [{ file: "a.test.ts", name: FILE_LOAD_NAME, source: "github-api" as const, where: "release" as const, why: "planted" }];
      const asGithub = attempts.map((a) => ({ ...a, host: "api.github.com" }));
      expect(undeclaredAttempts(asGithub, [], declared).map((u) => u.label).sort()).toEqual([
        "(no test frame on the stack; called from helper.ts:1)",
        "b.test.ts (outside any case: a hook or the top level)",
      ]);
    }, NESTED_RUN_MS);

    test("the generated conformity test runs the probe through the preload's owner function, and the declared list names that file", () => {
      const generated = generateConformityTest(ROOT);
      expect(generated).toContain(`Reflect.get(globalThis, "${OWNER_RUN_KEY}")`);
      expect(generated).toContain(`run("test/scaffold-conformity.test.ts", read)`);
      expect(generated).not.toContain("__noNetworkAttemptOwner");
      expect(generated).toContain("githubProtectionProbe(slug)");
      expect(LIVE_SOURCE_CASES.some((d) => d.file === "test/scaffold-conformity.test.ts" && d.name === FILE_LOAD_NAME && d.source === "github-api")).toBe(true);
    });

    test("without the variable the preload changes nothing and writes nothing", () => {
      // A fresh directory: nothing may appear in it, and the run must still pass.
      const clean = mkdtempSync(join(tmpdir(), "rungate-no-network-off-"));
      writeFileSync(join(clean, "fixture.test.ts"), fixture);
      const env = { ...process.env };
      delete env.NO_NETWORK_ATTEMPTS;
      const r = nestedBunTest(["--preload", join(ROOT, "lib/no-network-preload.ts"), "fixture.test.ts"], { cwd: clean, env });
      expect(r.status).toBe(0);
      expect(readdirSync(clean)).toEqual(["fixture.test.ts"]);
    }, NESTED_RUN_MS);

    test("the helper gives a fixture case room for a lookup that waits out a retry (#4486)", () => {
      const d = mkdtempSync(join(tmpdir(), "rungate-no-network-slow-"));
      writeFileSync(join(d, "slow.test.ts"), [
        `import { test } from "bun:test";`,
        `test("waits", async () => { await new Promise((r) => setTimeout(r, 6000)); });`,
        ``,
      ].join("\n"));
      const r = nestedBunTest(["slow.test.ts"], { cwd: d });
      // the fixture's one case ran and passed: exit 0 alone would also read a run that found nothing
      expect(`${r.stdout}${r.stderr}`).toMatch(/\b1 pass\b/);
      expect(r.status).toBe(0);
    }, NESTED_RUN_MS);
  });
});
