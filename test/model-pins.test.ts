/**
 * The model-pins intake source (#3116, ADR-031 decision 6).
 *
 * Covers SC-2825 (SCAFFOLD-DECOMPOSITION-SPEC.md).
 *
 * Every case runs against a planted repository and an injected provider list
 * or an explicit `env`: nothing here reads this machine's credentials or
 * calls a provider, so a developer with `ANTHROPIC_API_KEY` set gets the same
 * result as CI without it.
 */

import { afterAll, describe, expect, test } from "bun:test";
import { execFileSync } from "child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";

import { INTAKE_SOURCES, modelPinsDetail } from "../lib/intake-sources";
import {
  extractModelIds,
  findModelPins,
  readAnthropic,
  readModelPins,
  type ProviderList,
} from "../lib/model-pins";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

/** A git repository holding exactly these files, tracked. */
function repoWith(files: Record<string, string>): string {
  const d = mkdtempSync(join(tmpdir(), "rungate-model-pins-"));
  dirs.push(d);
  execFileSync("git", ["init", "-q"], { cwd: d });
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(dirname(join(d, rel)), { recursive: true });
    writeFileSync(join(d, rel), body);
  }
  execFileSync("git", ["add", "-A"], { cwd: d });
  return d;
}

const gemini = (...ids: string[]): ProviderList => ({
  reading: "MEASURED",
  path: "Vertex publishers/google",
  models: ids.map((id) => ({ id })),
});

describe("SC-2825: model ids are found in the tree, each with its sites", () => {
  test("SC-2825: an id is read by its provider's shape, a Vertex @date is the dated id, lookalikes are not ids", () => {
    const text = [
      'const a = "gemini-2.5-pro";',
      "model: claude-sonnet-5-5@20251001, then `claude-haiku-5-5`.",
      "run claude-code and gemini-cli and claude-agent-sdk and claude-2.1.306-linux-arm64.zst and claude-3-5-sonnet-20241022 and src/gemini-2.5-pro.ts",
    ].join("\n");
    expect(extractModelIds(text).map((m) => m.id)).toEqual([
      "gemini-2.5-pro",
      "claude-sonnet-5-5-20251001",
      "claude-haiku-5-5",
      "claude-3-5-sonnet-20241022",
      "gemini-2.5-pro",
    ]);
  });

  test("SC-2825: every site of an id is listed, as file and line, and markdown is not a pin", () => {
    const root = repoWith({
      "src/a.ts": 'x\nconst m = "gemini-2.5-pro";\n',
      "src/b.ts": 'const n = "gemini-2.5-pro"; const k = "claude-opus-5-5";\n',
      "docs/note.md": "we once used gemini-1.5-pro here\n",
    });
    const pins = findModelPins(root);
    const g = pins.find((p) => p.id === "gemini-2.5-pro");
    expect(g?.sites).toEqual([
      { file: "src/a.ts", line: 2 },
      { file: "src/b.ts", line: 1 },
    ]);
    expect(pins.find((p) => p.id === "claude-opus-5-5")?.provider).toBe("claude");
    expect(pins.map((p) => p.id), "a markdown mention was read as a pin").not.toContain("gemini-1.5-pro");
  });
});

describe("SC-2825: each id is read against its provider's own list", () => {
  const root = () =>
    repoWith({
      "src/a.ts": '"gemini-2.5-pro" "gemini-2.5-flash" "gemini-1.5-pro" "gemini-2.0-flash"',
    });

  test("SC-2825: listed, newer in its family, and not listed are told apart", () => {
    const r = readModelPins({
      projectRoot: root(),
      env: {},
      lists: { gemini: gemini("gemini-2.5-pro", "gemini-3.5-pro", "gemini-3.5-flash-image", "gemini-2.5-flash", "gemini-2.0-flash-001") },
    });
    const status = Object.fromEntries(r.pins.map((p) => [p.id, p.status]));
    expect(status).toEqual({
      "gemini-2.5-pro": "NEWER_AVAILABLE",
      "gemini-2.5-flash": "LISTED",
      "gemini-1.5-pro": "NOT_LISTED",
      "gemini-2.0-flash": "NEWER_AVAILABLE",
    });
    expect(r.pins.find((p) => p.id === "gemini-2.5-pro")?.newer).toEqual(["gemini-3.5-pro"]);
    expect(r.reading).toBe("MEASURED");
  });

  test("SC-2825: a deprecated id still names the newer model of its family", () => {
    const root = repoWith({ "src/c.ts": '"claude-sonnet-4-5"' });
    const r = readModelPins({
      projectRoot: root,
      env: {},
      lists: { claude: { reading: "MEASURED", path: "p", models: [
        { id: "claude-sonnet-4-5-20250929", lifecycle: "deprecated" }, { id: "claude-sonnet-5-5-20251101" } ] } },
    });
    expect(r.pins[0].status).toBe("DEPRECATED");
    expect(r.pins[0].newer).toEqual(["claude-sonnet-5-5"]);
  });

  test("SC-2825: a dated pin reads its own snapshot's lifecycle, and a retired model is never offered as newer", () => {
    const root = repoWith({ "src/d.ts": '"claude-3-5-sonnet-20240620" "claude-3-5-haiku-20241022"' });
    const r = readModelPins({
      projectRoot: root,
      env: {},
      lists: { claude: { reading: "MEASURED", path: "p", models: [
        { id: "claude-3-5-sonnet-20241022", lifecycle: "active" },
        { id: "claude-3-5-sonnet-20240620", lifecycle: "retired" },
        { id: "claude-3-7-haiku-20250219", lifecycle: "retired" },
        { id: "claude-3-5-haiku-20241022", lifecycle: "active" },
      ] } },
    });
    const by = Object.fromEntries(r.pins.map((p) => [p.id, p]));
    expect(by["claude-3-5-sonnet-20240620"].status).toBe("RETIRED");
    expect(by["claude-3-5-haiku-20241022"].status).toBe("LISTED");
    expect(by["claude-3-5-haiku-20241022"].newer).toEqual([]);
  });

  test("SC-2825: a tracked file the scan could not read makes the reading UNMEASURED", () => {
    const root = repoWith({ "src/e.ts": '"gemini-2.5-pro"', "data.bin": "a\0b" });
    const r = readModelPins({ projectRoot: root, env: {}, lists: { gemini: gemini("gemini-2.5-pro") } });
    expect(r.reading).toBe("UNMEASURED");
    expect(r.unmeasuredReasons.join(" ")).toContain("data.bin");
  });

  test("SC-2825: a Vertex @date pin is that snapshot, and a tracked directory (submodule) is an unread file", () => {
    expect(extractModelIds('"claude-sonnet-4-5@20250929" "claude-haiku-5-5@latest"').map((m) => m.id)).toEqual([
      "claude-sonnet-4-5-20250929",
      "claude-haiku-5-5",
    ]);
    const root = repoWith({ "src/f.ts": '"claude-sonnet-4-5@20250929"', "vendor/x/keep": "" });
    execFileSync("git", ["rm", "-q", "--cached", "vendor/x/keep"], { cwd: root });
    execFileSync("git", ["update-index", "--add", "--cacheinfo", `160000,${"1".repeat(40)},vendor/x`], { cwd: root });
    const r = readModelPins({
      projectRoot: root,
      env: {},
      lists: { claude: { reading: "MEASURED", path: "p", models: [
        { id: "claude-sonnet-4-5-20251001", lifecycle: "active" },
        { id: "claude-sonnet-4-5@20250929", lifecycle: "retired" },
      ] } },
    });
    expect(r.pins.find((p) => p.id === "claude-sonnet-4-5-20250929")?.status).toBe("RETIRED");
    expect(r.reading).toBe("UNMEASURED");
    expect(r.unmeasuredReasons.join(" ")).toContain("vendor/x");
  });

  test("SC-2825: an undated pin reads the active snapshot whatever the list order, and a provider read that throws is UNMEASURED", () => {
    const root = repoWith({ "src/g.ts": '"claude-sonnet-4-5"' });
    const models = [
      { id: "claude-sonnet-4-5-20250929", lifecycle: "retired" as const },
      { id: "claude-sonnet-4-5-20251001", lifecycle: "active" as const },
    ];
    const r = readModelPins({ projectRoot: root, env: {}, lists: { claude: { reading: "MEASURED", path: "p", models } } });
    expect(r.pins[0].status).toBe("LISTED");
    const boom = { get ANTHROPIC_API_KEY(): string { throw new Error("boom"); } } as Record<string, string | undefined>;
    const t = readModelPins({ projectRoot: root, env: boom });
    expect(t.reading).toBe("UNMEASURED");
    expect(t.unmeasuredReasons.join(" ")).toContain("boom");
  });

  test("SC-2825: the Anthropic reader pages on has_more, and a page with no has_more flag is UNMEASURED, not the last page", () => {
    const page = (json: unknown) => () => ({ ok: true as const, json });
    const one = { id: "claude-sonnet-4-5-20250929", lifecycle: "active" };
    expect(readAnthropic("k", page({ data: [one] })).reading).toBe("UNMEASURED");
    expect(readAnthropic("k", page({ data: [one], has_more: false })).reading).toBe("MEASURED");
    expect(readAnthropic("k", page({ data: [one, null], has_more: false })).reading).toBe("UNMEASURED");
    const urls: string[] = [];
    const paged = (url: string) => {
      urls.push(url);
      return url.includes("after_id=a1")
        ? { ok: true as const, json: { data: [{ id: "b" }], has_more: false } }
        : { ok: true as const, json: { data: [{ id: "a" }], has_more: true, last_id: "a1" } };
    };
    const r = readAnthropic("k", paged);
    expect(r.reading === "MEASURED" && r.models.map((m) => m.id)).toEqual(["a", "b"]);
    expect(urls.length).toBe(2);
  });

  test("SC-2825: with no active snapshot the newest speaks for an undated pin, in either list order", () => {
    const root = repoWith({ "src/h.ts": '"claude-3-haiku"' });
    const a = { id: "claude-3-haiku-20230301", lifecycle: "retired" as const };
    const b = { id: "claude-3-haiku-20240307", lifecycle: "deprecated" as const };
    for (const models of [[a, b], [b, a]]) {
      const r = readModelPins({ projectRoot: root, env: {}, lists: { claude: { reading: "MEASURED", path: "p", models } } });
      expect(r.pins[0].status).toBe("DEPRECATED");
    }
  });

  test("SC-2825: a tree whose files cannot be listed is UNMEASURED, not a crash", () => {
    const r = readModelPins({ projectRoot: join(tmpdir(), "rungate-no-such-dir-3116"), env: {} });
    expect(r.reading).toBe("UNMEASURED");
    expect(r.unmeasuredReasons.join(" ")).toContain("could not list");
  });

  test("SC-2825: the Anthropic list's own lifecycle reads as deprecated or retired, with the retirement date", () => {
    const root = repoWith({ "src/c.ts": '"claude-sonnet-4-5" "claude-opus-4-1" "claude-haiku-5-5"' });
    const r = readModelPins({
      projectRoot: root,
      env: {},
      lists: {
        claude: {
          reading: "MEASURED",
          path: "Anthropic API /v1/models",
          models: [
            { id: "claude-haiku-5-5-20251001", lifecycle: "active" },
            { id: "claude-sonnet-4-5-20250929", lifecycle: "deprecated", retiresAt: "2026-09-29" },
            { id: "claude-opus-4-1-20250805", lifecycle: "retired" },
          ],
        },
      },
    });
    const by = Object.fromEntries(r.pins.map((p) => [p.id, p]));
    expect(by["claude-sonnet-4-5"].status).toBe("DEPRECATED");
    expect(by["claude-sonnet-4-5"].detail).toContain("2026-09-29");
    expect(by["claude-opus-4-1"].status).toBe("RETIRED");
    expect(by["claude-haiku-5-5"].status).toBe("LISTED");
  });

  test("SC-2825: a provider whose credential is missing is UNMEASURED for that provider only, never clean", () => {
    const root = repoWith({ "src/a.ts": '"gemini-2.5-pro" "claude-sonnet-5-5"' });
    const r = readModelPins({ projectRoot: root, env: {}, lists: { gemini: gemini("gemini-2.5-pro") } });
    const by = Object.fromEntries(r.pins.map((p) => [p.id, p.status]));
    expect(by["gemini-2.5-pro"], "the provider that WAS readable must still be read").toBe("LISTED");
    expect(by["claude-sonnet-5-5"]).toBe("UNMEASURED");
    expect(r.reading, "one provider unread must not leave a MEASURED whole").toBe("UNMEASURED");
    expect(r.providers.claude?.reading).toBe("UNMEASURED");
    expect(r.providers.gemini?.reading).toBe("MEASURED");
    // The reason names what is missing, so a reader can act on it.
    expect(r.unmeasuredReasons.join(" ")).toContain("ANTHROPIC_API_KEY");
  });

  test("SC-2825: with no credential at all, the default readers refuse by name and call nothing", () => {
    const r = readModelPins({ projectRoot: root(), env: {} });
    expect(r.reading).toBe("UNMEASURED");
    expect(r.providers.gemini?.reading).toBe("UNMEASURED");
    expect(r.unmeasuredReasons.join(" ")).toMatch(/GOOGLE_OAUTH_ACCESS_TOKEN|GOOGLE_APPLICATION_CREDENTIALS/);
    expect(r.pins.every((p) => p.status === "UNMEASURED")).toBe(true);
  });

  test("SC-2825: a provider with no pinned id is not read and is not UNMEASURED", () => {
    const root = repoWith({ "src/a.ts": '"gemini-2.5-pro"' });
    const r = readModelPins({ projectRoot: root, env: {}, lists: { gemini: gemini("gemini-2.5-pro") } });
    expect(r.reading).toBe("MEASURED");
    expect(r.providers.claude).toBeUndefined();
  });
});

describe("SC-2825: the source is registered, and `rungate intake --source model-pins` prints the list", () => {
  test("SC-2825: model-pins is a registered source that refuses without a repository", () => {
    const s = INTAKE_SOURCES.find((x) => x.id === "model-pins");
    expect(s, "model-pins is not in INTAKE_SOURCES").toBeDefined();
    expect(s!.precondition({ projectRoot: join(tmpdir(), "rungate-no-such-dir-3116"), workStore: "x" })).not.toBeNull();
  });

  test("SC-2825: the source's reading carries the detail the CLI prints", () => {
    const root = repoWith({ "src/a.ts": '"gemini-2.5-pro"' });
    const s = INTAKE_SOURCES.find((x) => x.id === "model-pins")!;
    const reading = s.read({
      projectRoot: root,
      workStore: "x",
      env: {},
      modelLists: { gemini: gemini("gemini-2.5-pro") },
    });
    expect(reading.reading).toBe("MEASURED");
    expect(modelPinsDetail(reading)?.pins[0]).toMatchObject({ id: "gemini-2.5-pro", status: "LISTED" });
  });
});
