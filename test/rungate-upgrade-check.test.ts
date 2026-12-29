/**
 * `rungate upgrade --check` (#4075, ADR-050).
 *
 * The registry is a local server answering a packument; the command is also
 * run as a process, so the line a person reads is the line asserted.
 */
import { setDefaultTimeout } from "bun:test";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CLI_COMMANDS } from "../lib/cli-commands";
import { harnessDevDepRange } from "../lib/scaffold/steps";
import { EXIT_UNMEASURED, EXIT_USAGE, checkUpgrade, parseArgs, readPin, realReadPackument, type Packument } from "../lib/rungate-upgrade";

setDefaultTimeout(30_000);

const ROOT = join(import.meta.dir, "..");
const dirs: string[] = [];
const servers: { stop: (force?: boolean) => void }[] = [];

afterEach(() => {
  for (const s of servers.splice(0)) s.stop(true);
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A consumer pinning `pin`; `channel` writes `upgrade.channel` into its committed config. */
function consumer(pin: string, channel?: string, bunLock?: string): string {
  const root = mkdtempSync(join(tmpdir(), "rungate-upgrade-check-"));
  dirs.push(root);
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "consumer", devDependencies: { rungate: pin } }, null, 2) + "\n");
  if (bunLock !== undefined) writeFileSync(join(root, "bun.lock"), bunLock);
  if (channel !== undefined) {
    mkdirSync(join(root, ".claude", "rungate"), { recursive: true });
    writeFileSync(join(root, ".claude", "rungate", "config.json"), JSON.stringify({ upgrade: { channel } }));
  }
  return root;
}

/** A bun.lock text (not strict JSON: trailing commas) in which rungate resolved to `version`. */
function lockWith(version: string): string {
  return [
    "{",
    '  "lockfileVersion": 1,',
    '  "workspaces": {',
    `    "": { "name": "consumer", "devDependencies": { "rungate": "${harnessDevDepRange("0.8.54")}" } },`,
    "  },",
    '  "packages": {',
    `    "rungate": ["rungate@${version}", "", {}, "sha512-x"],`,
    "  },",
    "}",
    "",
  ].join("\n");
}

const PACKUMENT: Packument = {
  distTags: { latest: "0.8.54", next: "0.8.56-rc.2" },
  versions: ["0.8.50", "0.8.51", "0.8.52", "0.8.53", "0.8.54", "0.8.55-rc.1", "0.8.56-rc.1", "0.8.56-rc.2"],
};

async function check(root: string, packument: Packument | null): Promise<{ code: number; lines: string[] }> {
  const lines: string[] = [];
  const code = await checkUpgrade({ root, registry: "http://registry.invalid" }, { readPackument: async () => packument, out: l => lines.push(l) });
  return { code, lines };
}

function registry(body: unknown, status = 200): string {
  const s = Bun.serve({ port: 0, fetch: () => new Response(JSON.stringify(body), { status }) });
  servers.push(s);
  return `http://127.0.0.1:${s.port}`;
}

/** Run the command as a process without blocking this process's event loop, which serves the registry. */
async function run(args: string[]): Promise<{ exitCode: number; stdout: string }> {
  const p = Bun.spawn(["bun", join(ROOT, "lib/rungate-upgrade.ts"), ...args], { stdout: "pipe", stderr: "pipe" });
  const [stdout, exitCode] = await Promise.all([new Response(p.stdout).text(), p.exited]);
  return { exitCode, stdout };
}

describe("SC-2856: upgrade --check reads the pin against its channel", () => {
  test("SC-2856: a pin on the latest dist-tag reads CURRENT, with the pin beside the tag", async () => {
    const { code, lines } = await check(consumer("0.8.54"), PACKUMENT);
    expect(code).toBe(0);
    expect(lines.filter(l => l.startsWith("CURRENT"))).toEqual(["CURRENT — rungate pin 0.8.54, latest 0.8.54"]);
  });

  test("SC-2856: a pin behind latest reads BEHIND with the number of releases between, prereleases not counted", async () => {
    const { code, lines } = await check(consumer("0.8.51"), PACKUMENT);
    expect(code).toBe(0);
    // 0.8.52, 0.8.53, 0.8.54: the two rcs after latest and the rc between are not on this channel's path.
    expect(lines.filter(l => l.startsWith("BEHIND"))).toEqual(["BEHIND — rungate pin 0.8.51, latest 0.8.54: 3 releases between"]);
  });

  test("SC-2856: one release between is singular", async () => {
    const { lines } = await check(consumer("0.8.53"), PACKUMENT);
    expect(lines.filter(l => l.startsWith("BEHIND"))).toEqual(["BEHIND — rungate pin 0.8.53, latest 0.8.54: 1 release between"]);
  });

  test("SC-2856: a consumer whose committed config opts in reads against next, and prereleases count", async () => {
    const { lines } = await check(consumer("0.8.54", "next"), PACKUMENT);
    expect(lines.filter(l => l.startsWith("BEHIND"))).toEqual(["BEHIND — rungate pin 0.8.54, next 0.8.56-rc.2: 3 releases between"]);
    expect(lines.some(l => l.startsWith("UNSET"))).toBe(false);
  });

  test("SC-2856: with the channel unset the UNSET line prints and the channel is latest", async () => {
    const { lines } = await check(consumer("0.8.54"), PACKUMENT);
    expect(lines.some(l => l.startsWith("UNSET: upgrade.channel"))).toBe(true);
    expect(lines.join("\n")).toContain("latest 0.8.54");
  });

  test("SC-2856: a tag missing from the version list still counts, and a pin ahead of the tag says so", async () => {
    const truncated = await check(consumer("0.8.53"), { distTags: { latest: "0.8.54" }, versions: ["0.8.52", "0.8.53"] });
    expect(truncated.lines.filter(l => l.startsWith("BEHIND"))).toEqual(["BEHIND — rungate pin 0.8.53, latest 0.8.54: 1 release between"]);

    const ahead = await check(consumer("0.8.55-rc.1"), PACKUMENT);
    expect(ahead.lines.filter(l => l.startsWith("CURRENT"))).toEqual(["CURRENT — rungate pin 0.8.55-rc.1, latest 0.8.54 (the pin is ahead of the tag; nothing newer is on this channel)"]);
  });

  test("SC-2856: a ^ or ~ on the pin is read as the version it names", async () => {
    expect(readPin(consumer("^0.8.52"))).toBe("0.8.52");
    expect(readPin(consumer("~0.8.52"))).toBe("0.8.52");
    expect(readPin(consumer("latest"))).toBeNull();
  });

  test("SC-2856: a range in package.json reads the version bun.lock installs, and prints a line naming it that is not a verdict", async () => {
    const range = harnessDevDepRange("0.8.54");
    const current = await check(consumer(range, undefined, lockWith("0.8.54")), PACKUMENT);
    expect(current.code).toBe(0);
    expect(current.lines.filter(l => /^(CURRENT|BEHIND|UNMEASURED)/.test(l))).toEqual(["CURRENT — rungate pin 0.8.54, latest 0.8.54"]);
    const note = current.lines.filter(l => !/^(CURRENT|BEHIND|UNMEASURED|UNSET)/.test(l));
    expect(note.length).toBe(1);
    expect(note[0]).toContain("bun.lock");
    expect(note[0]).toContain("0.8.54");
    expect(current.lines.indexOf(note[0])).toBeLessThan(current.lines.findIndex(l => l.startsWith("CURRENT")));

    const behind = await check(consumer(range, undefined, lockWith("0.8.52")), PACKUMENT);
    expect(behind.code).toBe(0);
    expect(behind.lines.filter(l => l.startsWith("BEHIND"))).toEqual(["BEHIND — rungate pin 0.8.52, latest 0.8.54: 2 releases between"]);
    expect(behind.lines.some(l => l.startsWith("CURRENT"))).toBe(false);
  });

  test("SC-2856: the X.Y.0 range (`^X.Y.0-0`) is a range, not a pin to its -0 prerelease: bun.lock is read", async () => {
    const range = harnessDevDepRange("0.9.0");
    expect(range).toBe("^0.9.0-0");
    expect(readPin(consumer(range))).toBeNull();
    const current = await check(consumer(range, undefined, lockWith("0.8.54")), PACKUMENT);
    expect(current.lines.filter(l => /^(CURRENT|BEHIND|UNMEASURED)/.test(l))).toEqual(["CURRENT — rungate pin 0.8.54, latest 0.8.54"]);
    expect(current.lines.some(l => l.includes("bun.lock"))).toBe(true);
  });

  test("SC-2856: a range with no bun.lock, an unreadable one, or one with no rungate entry is UNMEASURED naming bun.lock, never CURRENT", async () => {
    const range = harnessDevDepRange("0.8.54");
    const cases = [
      consumer(range),
      consumer(range, undefined, "not a lockfile {{{"),
      consumer(range, undefined, '{\n  "packages": {\n    "left-pad": ["left-pad@1.3.0", "", {}, "sha512-x"],\n  },\n}\n'),
      // a nested key and a non-version resolution are not rungate's installed version
      consumer(range, undefined, '{\n  "packages": {\n    "dep/rungate": ["rungate@9.9.9", "", {}, "sha512-x"],\n    "rungate": ["rungate@workspace:packages/rungate"],\n  },\n}\n'),
      // the workspace section spells the range itself, which is no resolved version
      consumer(range, undefined, `{\n  "workspaces": {\n    "": { "devDependencies": { "rungate": "${range}" } },\n  },\n}\n`),
    ];
    for (const root of cases) {
      const { code, lines } = await check(root, PACKUMENT);
      expect(code).toBe(EXIT_UNMEASURED);
      expect(lines.filter(l => l.startsWith("UNMEASURED —")).join("\n")).toContain("bun.lock");
      expect(lines.some(l => l.startsWith("CURRENT") || l.startsWith("BEHIND"))).toBe(false);
    }
  });

  test("SC-2856: an exact or single ^/~ pin reads as today, whatever bun.lock says", async () => {
    const exact = await check(consumer("0.8.54", undefined, lockWith("0.8.52")), PACKUMENT);
    expect(exact.lines.filter(l => l.startsWith("CURRENT"))).toEqual(["CURRENT — rungate pin 0.8.54, latest 0.8.54"]);
    const caret = await check(consumer("^0.8.54", undefined, lockWith("0.8.52")), PACKUMENT);
    expect(caret.lines.filter(l => l.startsWith("CURRENT"))).toEqual(["CURRENT — rungate pin 0.8.54, latest 0.8.54"]);
    expect(exact.lines.concat(caret.lines).some(l => l.includes("bun.lock"))).toBe(false);
  });

  test("SC-2856: a registry that could not be read is UNMEASURED and never CURRENT", async () => {
    const { code, lines } = await check(consumer("0.8.54"), null);
    expect(code).toBe(EXIT_UNMEASURED);
    expect(lines.some(l => l.startsWith("UNMEASURED —"))).toBe(true);
    expect(lines.some(l => l.startsWith("CURRENT"))).toBe(false);
  });

  test("SC-2856: a registry with no dist-tag for the channel, an unreadable pin and a malformed channel are UNMEASURED", async () => {
    const noNext = await check(consumer("0.8.54", "next"), { distTags: { latest: "0.8.54" }, versions: ["0.8.54"] });
    expect(noNext.code).toBe(EXIT_UNMEASURED);
    expect(noNext.lines.join("\n")).toContain("no `next` dist-tag");

    const noPin = await check(consumer("workspace:*"), PACKUMENT);
    expect(noPin.code).toBe(EXIT_UNMEASURED);

    const typo = await check(consumer("0.8.54", "nxt"), PACKUMENT);
    expect(typo.code).toBe(EXIT_UNMEASURED);
    expect(typo.lines.join("\n")).toContain("upgrade.channel");
    expect(typo.lines.some(l => l.startsWith("CURRENT"))).toBe(false);
  });

  test("SC-2856: the packument reader returns null for a non-200, a body that is not a packument, and no server", async () => {
    const good = await realReadPackument(registry({ "dist-tags": { latest: "0.8.54" }, versions: { "0.8.53": {}, "0.8.54": {} } }));
    expect(good).toEqual({ distTags: { latest: "0.8.54" }, versions: ["0.8.53", "0.8.54"] });
    expect(await realReadPackument(registry({}, 500))).toBeNull();
    expect(await realReadPackument(registry({ unrelated: true }))).toBeNull();
    expect(await realReadPackument("http://127.0.0.1:1")).toBeNull();
  });

  test("SC-2856: the real command, run as a process against a registry, prints the line a person reads", async () => {
    const reg = registry({ "dist-tags": { latest: "0.8.54" }, versions: { "0.8.52": {}, "0.8.53": {}, "0.8.54": {} } });
    const root = consumer("0.8.52");
    const proc = await run(["--check", "--project-root", root, "--registry", reg]);
    expect(proc.exitCode).toBe(0);
    expect(proc.stdout).toContain("BEHIND — rungate pin 0.8.52, latest 0.8.54: 2 releases between");

    const down = await run(["--check", "--project-root", root, "--registry", "http://127.0.0.1:1"]);
    expect(down.exitCode).toBe(EXIT_UNMEASURED);
    expect(down.stdout).toContain("UNMEASURED —");

    const ranged = await run(["--check", "--project-root", consumer(harnessDevDepRange("0.8.54"), undefined, lockWith("0.8.52")), "--registry", reg]);
    expect(ranged.exitCode).toBe(0);
    expect(ranged.stdout).toContain("BEHIND — rungate pin 0.8.52, latest 0.8.54: 2 releases between");
    expect(ranged.stdout).not.toContain("UNMEASURED");
  });

  test("SC-2856: --check takes no version, and the registry lists it in the command's usage", async () => {
    expect(parseArgs(["--check"])).toEqual({ check: true });
    const bad = await run(["--check", "0.8.54"]);
    expect(bad.exitCode).toBe(EXIT_USAGE);
    expect(CLI_COMMANDS.upgrade.usage).toContain("--check");
  });
});
