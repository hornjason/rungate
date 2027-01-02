/**
 * A fresh scaffold must pass its own PKG-2 check (#3816, SC-73). This file covers
 * the `scripts.test` field, and (#5188) the `"type": "module"` field of a fresh code
 * repository, which the scaffold writes when git lists no `.js` file and otherwise
 * reports as OWED (a workflow repository's field is covered by scaffold-workflow-type.test.ts).
 *
 * hornjason/fleetglass had `devDependencies.rungate` already, so
 * `addPaiHarnessDevDep` took its SKIP path and returned before it reached the
 * line that writes `scripts.test`. The scaffold then reported "0 refused" and
 * the suite it generated failed `PKG-2: required fields present` on
 * `pkg.scripts?.test`. The scaffold now writes `scripts.test` itself, on every
 * path, when it is missing — and never overwrites one that is there.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";
import { chmodSync } from "fs";
import { createPackageManifest } from "../lib/scaffold/steps";
import { addPaiHarnessDevDep, ensurePackageTestScript } from "../lib/scaffold/steps";

// Each test spawns the scaffold (spawnSync timeout 45 s); the test budget must outlive it (#550, #4901).
setDefaultTimeout(120_000);

const roots: string[] = [];
afterEach(() => {
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

function repoWith(pkg: string): string {
  const root = mkdtempSync(join(tmpdir(), "scaffold-fresh-"));
  roots.push(root);
  writeFileSync(join(root, "package.json"), pkg);
  return root;
}
const read = (root: string) => JSON.parse(readFileSync(join(root, "package.json"), "utf-8"));

describe("ensurePackageTestScript (SC-73)", () => {
  test("adds scripts.test to a package.json with no scripts, rungate already pinned", () => {
    const root = repoWith(JSON.stringify({ name: "fg", type: "module", devDependencies: { rungate: "^0.8.55" } }));
    const actions: string[] = [];
    ensurePackageTestScript(root, actions);
    expect(read(root).scripts.test).toBe("bun test");
    expect(read(root).devDependencies.rungate).toBe("^0.8.55");
    expect(actions.some(a => a.includes("scripts.test"))).toBe(true);
  });

  test("adds test beside other scripts without touching them", () => {
    const root = repoWith(JSON.stringify({ name: "fg", scripts: { build: "tsc" } }));
    ensurePackageTestScript(root, []);
    expect(read(root).scripts).toEqual({ build: "tsc", test: "bun test" });
  });

  test("keeps the file's tab indent and CRLF line endings", () => {
    const root = repoWith('{\r\n\t"name": "fg"\r\n}\r\n');
    ensurePackageTestScript(root, []);
    expect(readFileSync(join(root, "package.json"), "utf-8")).toBe('{\r\n\t"name": "fg",\r\n\t"scripts": {\r\n\t\t"test": "bun test"\r\n\t}\r\n}\r\n');
  });

  test("a one-line package.json stays compact", () => {
    const root = repoWith('{"name":"fg"}');
    ensurePackageTestScript(root, []);
    expect(readFileSync(join(root, "package.json"), "utf-8")).toBe('{"name":"fg","scripts":{"test":"bun test"}}\n');
  });

  test("a symlinked package.json is refused and its target is not written", () => {
    const outside = repoWith('{"name":"outside"}');
    const root = mkdtempSync(join(tmpdir(), "scaffold-fresh-"));
    roots.push(root);
    symlinkSync(join(outside, "package.json"), join(root, "package.json"));
    const actions: string[] = [];
    ensurePackageTestScript(root, actions);
    expect(readFileSync(join(outside, "package.json"), "utf-8")).toBe('{"name":"outside"}');
    expect(actions.join("\n")).toContain("REFUSED: package.json scripts.test");
  });

  test("addPaiHarnessDevDep itself adds it on the skip path, for any caller", () => {
    const root = repoWith(JSON.stringify({ name: "fg", devDependencies: { rungate: "^0.8.55" } }));
    const actions: string[] = [];
    addPaiHarnessDevDep(root, actions, "0.8.55");
    expect(actions.join("\n")).toContain("SKIP: rungate devDep");
    expect(read(root).scripts.test).toBe("bun test");
  });

  test("the add path follows the same rule: an empty scripts.test is kept, a non-object scripts does not throw", () => {
    const empty = repoWith('{"name":"fg","scripts":{"test":""}}');
    addPaiHarnessDevDep(empty, [], "0.8.55");
    expect(read(empty).scripts.test).toBe("");
    expect(read(empty).devDependencies.rungate).toBeDefined();
    const odd = repoWith('{"name":"fg","scripts":"x"}');
    const actions: string[] = [];
    addPaiHarnessDevDep(odd, actions, "0.8.55");
    expect(read(odd).scripts).toBe("x");
    expect(actions.join("\n")).toContain("UNMEASURED: package.json scripts.test");
  });

  test("an empty existing scripts.test is left alone", () => {
    const text = '{"name":"fg","scripts":{"test":""}}';
    const root = repoWith(text);
    ensurePackageTestScript(root, []);
    expect(readFileSync(join(root, "package.json"), "utf-8")).toBe(text);
  });

  test("never overwrites an existing scripts.test, and writes nothing", () => {
    const text = '{"name":"fg","scripts":{"test":"vitest"}}';
    const root = repoWith(text);
    const actions: string[] = [];
    ensurePackageTestScript(root, actions);
    expect(readFileSync(join(root, "package.json"), "utf-8")).toBe(text);
    expect(actions).toEqual([]);
  });

  test("an unreadable package.json is left alone and reported, not thrown", () => {
    const text = "{ not json";
    const root = repoWith(text);
    const actions: string[] = [];
    expect(() => ensurePackageTestScript(root, actions)).not.toThrow();
    expect(readFileSync(join(root, "package.json"), "utf-8")).toBe(text);
    expect(actions.join("\n")).toMatch(/OWED|UNMEASURED/);
  });

  test("the scaffold command itself writes scripts.test where rungate is already pinned (the fleetglass case)", () => {
    const root = repoWith(JSON.stringify({ name: "fg", type: "module", devDependencies: { rungate: "^0.8.55" } }));
    Bun.spawnSync(["git", "init", "-q"], { cwd: root });
    const run = Bun.spawnSync(["bun", join(import.meta.dir, "..", "bin", "rungate.ts"), "scaffold", ".", "--type", "code", "--fix"], { cwd: root });
    const out = run.stdout.toString() + run.stderr.toString();
    expect(out).toContain("SKIP: rungate devDep"); // the early-return path that never reached the writer
    expect(read(root).scripts.test).toBe("bun test");
  }, 120_000);

  test("no package.json: nothing is created", () => {
    const root = repoWith("{}");
    rmSync(join(root, "package.json"));
    const actions: string[] = [];
    ensurePackageTestScript(root, actions);
    expect(actions).toEqual([]);
  });
});

/**
 * #5410, SC-73: `scaffold .` named a repository with no manifest name "." (`basename(".")`),
 * in the report line, the config's `project` and AGENTS.md's heading, and a manifest with no
 * `name` stayed without one, so PKG-2 failed on the first field SC-73 says the scaffold adds.
 */
import { ensurePackageName } from "../lib/scaffold/steps";

const CLI = join(import.meta.dir, "..", "bin", "rungate.ts");
function namedDir(dirName: string, files: Record<string, string>): string {
  const parent = mkdtempSync(join(tmpdir(), "scaffold-name-"));
  roots.push(parent);
  const root = join(parent, dirName);
  mkdirSync(root);
  for (const [f, c] of Object.entries(files)) writeFileSync(join(root, f), c);
  Bun.spawnSync(["git", "init", "-q"], { cwd: root });
  return root;
}
const scaffoldDot = (root: string) => {
  const run = Bun.spawnSync(["bun", CLI, "scaffold", ".", "--fix"], { cwd: root });
  return run.stdout.toString() + run.stderr.toString();
};
const heading = (root: string) => readFileSync(join(root, "AGENTS.md"), "utf-8").split("\n").find(l => l.startsWith("# "));
const configProject = (root: string) => JSON.parse(readFileSync(join(root, ".claude", "rungate", "config.json"), "utf-8")).project;

describe("scaffold . names the project after its directory (#5410, SC-73)", () => {
  test("no manifest name: the report, the config and the AGENTS.md heading read the directory name, on a re-scaffold too", () => {
    const root = namedDir("acme", { "README.md": "# hi\n", "app.py": "print(1)\n" });
    const first = scaffoldDot(root);
    expect(first).toContain("Project: acme");
    expect(first).not.toContain("Project: .\n");
    expect(configProject(root)).toBe("acme");
    expect(heading(root)).toBe("# acme");
    const second = scaffoldDot(root);
    expect(second).toContain("Project: acme");
    expect(heading(root)).toBe("# acme");
    expect(configProject(root)).toBe("acme");
  }, 120_000);

  test("a manifest that names itself still wins everywhere", () => {
    const root = namedDir("acme", { "package.json": JSON.stringify({ name: "pkg-name", type: "module", devDependencies: { rungate: "^7.7.73" } }) });
    scaffoldDot(root);
    expect(heading(root)).toBe("# pkg-name");
    expect(configProject(root)).toBe("pkg-name");
  }, 120_000);

  test("the Install section's bun add -d rungate leaves a nameless manifest, and the re-scaffold names it", () => {
    const root = namedDir("acme", { "README.md": "# hi\n", "app.py": "print(1)\n", "package.json": JSON.stringify({ devDependencies: { rungate: "^7.7.73" } }) });
    const out = scaffoldDot(root);
    expect(out).toContain("UPDATED: package.json (name)");
    expect(read(root).name).toBe("acme");
  }, 120_000);
});

test("generate-code-map . heads CODE-MAP.md with the directory name, not \".\"", () => {
  const root = namedDir("acme", {});
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "src", "a.ts"), "export const a = 1;\n");
  const run = Bun.spawnSync(["bun", join(import.meta.dir, "..", "scripts", "generate-code-map.ts"), "."], { cwd: root });
  expect(run.exitCode).toBe(0);
  expect(readFileSync(join(root, "CODE-MAP.md"), "utf-8")).toContain("# Code Map — acme");
});

describe("ensurePackageName (#5410, SC-73)", () => {
  const named = (dirName: string, pkg: string): string => {
    const root = namedDir(dirName, { "package.json": pkg });
    return root;
  };

  test("adds the npm-safe directory name to a manifest with no name, first, and says so", () => {
    const root = named("Acme App", '{"devDependencies":{"rungate":"^7.7.73"}}');
    const actions: string[] = [];
    ensurePackageName(root, actions);
    expect(read(root).name).toBe("acme-app");
    expect(Object.keys(read(root))[0]).toBe("name");
    expect(read(root).devDependencies.rungate).toBe("^7.7.73");
    expect(actions).toContain("UPDATED: package.json (name)");
  });

  test("an existing name is left byte for byte, and nothing is reported", () => {
    const text = '{"name": "keep"}';
    const root = named("acme", text);
    const actions: string[] = [];
    ensurePackageName(root, actions);
    expect(readFileSync(join(root, "package.json"), "utf-8")).toBe(text);
    expect(actions).toEqual([]);
  });

  test("a symbolic link is refused and its target is not written", () => {
    const outside = repoWith('{"devDependencies":{}}');
    const root = namedDir("acme", {});
    symlinkSync(join(outside, "package.json"), join(root, "package.json"));
    const actions: string[] = [];
    ensurePackageName(root, actions);
    expect(readFileSync(join(outside, "package.json"), "utf-8")).toBe('{"devDependencies":{}}');
    expect(actions.join("\n")).toContain("REFUSED: package.json name");
  });

  test("addPaiHarnessDevDep names a nameless manifest on its skip path and on its add path", () => {
    const skip = named("acme", JSON.stringify({ devDependencies: { rungate: "^0.8.55" } }));
    const a1: string[] = [];
    addPaiHarnessDevDep(skip, a1, "0.8.55");
    expect(a1.join("\n")).toContain("SKIP: rungate devDep");
    expect(read(skip).name).toBe("acme");
    expect(a1).toContain("UPDATED: package.json (name)");
    const add = named("acme", JSON.stringify({ scripts: { build: "tsc" } }));
    const a2: string[] = [];
    addPaiHarnessDevDep(add, a2, "0.8.55");
    expect(read(add).name).toBe("acme");
    expect(read(add).devDependencies.rungate).toBeDefined();
    expect(a2).toContain("UPDATED: package.json (name)");
  });
});

/**
 * #5107: a scaffolded consumer can file its first card. The scaffold seeds a
 * SUCCESS.md of placeholders, and FindingArbiter refuses NO_CLAIM until it
 * states one claim, so the path from the seed to one claim is one command
 * (`create-success --thing … --not … --claim … --fails … --measure …`), not a
 * hand edit of template text.
 */
import { claimsIn } from "../lib/issue-filing-gate";
import { PLACEHOLDER_MARKER, readSuccessDoc, readSuccessTemplate, successClaimNumbers, successViolations } from "../lib/success-doc";
import { seedSuccessDoc } from "../lib/scaffold/steps";

const CREATE_SUCCESS = join(import.meta.dir, "..", "scripts", "create-success.ts");
const FIRST_CLAIM = [
  "--thing", "A consumer repository can turn an issue into a merged pull request with a report it can trust.",
  "--not", "A general task runner: it does not schedule or deploy anything.",
  "--claim", "Every merged pull request names the criterion it moves.",
  "--fails", "A merged pull request whose body names no criterion, found in the last ten merges.",
  "--measure", "Run `gh pr list --state merged --limit 10` and read each body for a criterion id.",
];
function seeded(): string {
  const root = mkdtempSync(join(tmpdir(), "scaffold-first-claim-"));
  roots.push(root);
  seedSuccessDoc(root, []);
  return root;
}
const createSuccess = (root: string, ...args: string[]) =>
  Bun.spawnSync(["bun", CREATE_SUCCESS, "--project-root", root, ...args], { cwd: root });

describe("a fresh scaffold reaches a fileable SUCCESS.md in one command (#5107)", () => {
  test("the seed states no claim, so the gate would refuse NO_CLAIM", () => {
    const text = readSuccessDoc(seeded());
    expect(claimsIn(text).kind).toBe("unwritten");
  });

  test("the command turns the seed into one claim that SUCCESS-1 accepts and the claim reader finds", () => {
    const root = seeded();
    const run = createSuccess(root, ...FIRST_CLAIM);
    expect(run.stderr.toString()).toBe("");
    expect(run.exitCode).toBe(0);
    const text = readSuccessDoc(root)!;
    const verdict = successViolations(text, readSuccessTemplate());
    expect(verdict.violations).toEqual([]);
    expect(verdict.unmeasured).toBeNull();
    expect(successClaimNumbers(text)).toEqual([1]);
    expect(claimsIn(text)).toEqual({ kind: "claims", numbers: [1] });
    expect(text).not.toContain(PLACEHOLDER_MARKER);
    expect(text).toContain("A consumer repository can turn an issue");
  });

  test("it also seeds a project with no SUCCESS.md at all", () => {
    const root = mkdtempSync(join(tmpdir(), "scaffold-first-claim-"));
    roots.push(root);
    expect(createSuccess(root, ...FIRST_CLAIM).exitCode).toBe(0);
    expect(successViolations(readSuccessDoc(root), readSuccessTemplate()).violations).toEqual([]);
  });

  test("it refuses to overwrite a SUCCESS.md somebody has edited, and writes nothing", () => {
    const root = seeded();
    const path = join(root, "SUCCESS.md");
    const edited = readFileSync(path, "utf-8").replace("TODO — one sentence.", "Our own sentence about the project.");
    writeFileSync(path, edited);
    const run = createSuccess(root, ...FIRST_CLAIM);
    expect(run.exitCode).toBe(1);
    expect(run.stderr.toString()).toContain("has been edited");
    expect(readFileSync(path, "utf-8")).toBe(edited);
  });

  test("a missing flag, a placeholder answer or a multi-line answer is refused and writes nothing", () => {
    const withValue = (flag: string, value: string) => FIRST_CLAIM.map((a, i) => (FIRST_CLAIM[i - 1] === flag ? value : a));
    // Each case names the refusal only its own layer prints, so a crash or an
    // earlier refusal cannot stand in for it.
    const cases: Array<[string, string[], string]> = [
      ["missing flag", FIRST_CLAIM.slice(0, -2), "missing --measure"],
      ["TODO", withValue("--fails", "TODO — fill this in later"), "--fails is empty or still a placeholder"],
      ["newline", withValue("--claim", "Every merged pull request names a criterion.\n## Standing"), "--claim must be one line"],
      ["comment", withValue("--thing", `<!-- ${PLACEHOLDER_MARKER} --> A consumer repository can reach a merged pull request.`), "--thing must not open a heading"],
      ["heading", withValue("--not", "## The claims"), "--not must not open a heading"],
      ["add-claim", [...FIRST_CLAIM, "--add-claim", "block.md"], "cannot be combined"],
    ];
    for (const [label, args, refusal] of cases) {
      const root = seeded();
      const before = readFileSync(join(root, "SUCCESS.md"), "utf-8");
      const run = createSuccess(root, ...args);
      expect({ label, exit: run.exitCode }).toEqual({ label, exit: 1 });
      expect({ label, stderr: run.stderr.toString() }).toEqual({ label, stderr: expect.stringContaining(refusal) });
      expect(readFileSync(join(root, "SUCCESS.md"), "utf-8")).toBe(before);
    }
  });
});

/**
 * #5132: a scaffolded consumer holds one card template its own filing gate
 * admits. The test scaffolds a fresh repository, seeds its first claim with
 * `create-success`, fills the written template's placeholders and gives the
 * body to the gate's own `adjudicateFiling`: ALLOW. The same template left
 * unfilled, or with the exemption line or a required heading cut, is refused,
 * each by the check that owns it, so the template cannot clear the gate in its
 * own words.
 */
import { adjudicateFiling, filingAttempts, measuredCorpus } from "../lib/issue-filing-gate";
import { CARD_TEMPLATE_PATH, processFiles } from "../lib/scaffold/process-files";
import { writeProcessFiles } from "../lib/scaffold/write-steps";

describe("a fresh scaffold writes a card template its own filing gate admits (#5132)", () => {
  const TITLE = "retryBudget in lib/retry.ts is never reset";

  /** A consumer with a template written by scaffold and one claim written by `create-success`. */
  function consumer(): { root: string; template: string; claims: ReturnType<typeof claimsIn> } {
    const root = seeded();
    writeProcessFiles(root, []);
    expect(createSuccess(root, ...FIRST_CLAIM).exitCode).toBe(0);
    return { root, template: readFileSync(join(root, CARD_TEMPLATE_PATH), "utf-8"), claims: claimsIn(readSuccessDoc(root)!) };
  }

  /** What `gh issue create --template` files: the template without its front matter. */
  const bodyOf = (template: string) => template.replace(/^---\n[\s\S]*?\n---\n+/, "");

  /** The placeholders a filer fills: the claim, the token, a file path and one line per section. */
  function fill(body: string, parts: { claim?: boolean; token?: boolean; sections?: boolean } = { claim: true, token: true, sections: true }): string {
    let out = body;
    if (parts.claim) out = out.replace("Claim <N>", "Claim 1");
    if (parts.token) out = out.replace("Cannot be a comment: <token>", "Cannot be a comment: out-of-pr-diff");
    if (parts.sections) out = out.split("\n").map(l => (l.startsWith("<!--") && l.endsWith("-->") ? "one line" : l)).join("\n");
    return out;
  }

  async function verdict(root: string, body: string, claims: ReturnType<typeof claimsIn>) {
    const file = join(root, "body.md");
    writeFileSync(file, body);
    const cmd = `gh issue create --title ${JSON.stringify(TITLE)} --body-file ${file}`;
    return adjudicateFiling(filingAttempts(cmd)[0], async () => measuredCorpus([]), undefined, undefined, claims);
  }

  test("the template is written to the consumer, and the filled template is ALLOWED", async () => {
    const { root, template, claims } = consumer();
    expect(claims).toEqual({ kind: "claims", numbers: [1] });
    expect(template).toContain("generated-sha:");
    const v = await verdict(root, fill(bodyOf(template)), claims);
    expect({ outcome: v.outcome, refusal: v.refusal, reason: v.reason }).toEqual({ outcome: "ALLOW", refusal: null, reason: v.reason });
  });

  test("the harness itself writes no card template: rungate keeps its own two forms", () => {
    const written: string[] = [];
    for (const f of processFiles(true)) written.push(f.path);
    expect(written).not.toContain(CARD_TEMPLATE_PATH);
  });

  test("the unfilled template is refused, so it cannot clear the gate in its own words", async () => {
    const { root, template, claims } = consumer();
    const v = await verdict(root, bodyOf(template), claims);
    expect(v.refusal).toBe("NO_CLAIM");
  });

  test("the filer picks the claim and the token: each alone is not enough", async () => {
    const { root, template, claims } = consumer();
    const body = bodyOf(template);
    expect((await verdict(root, fill(body, { token: true, sections: true }), claims)).refusal).toBe("NO_CLAIM");
    expect((await verdict(root, fill(body, { claim: true, sections: true }), claims)).refusal).toBe("COMMENT_INSTEAD");
  });

  test("claim and token filled but the sections left as the template wrote them: MALFORMED", async () => {
    const { root, template, claims } = consumer();
    const v = await verdict(root, fill(bodyOf(template), { claim: true, token: true }), claims);
    expect(v.refusal).toBe("MALFORMED");
  });

  test("without the exemption line, or one required heading, the filled template is refused", async () => {
    const { root, template, claims } = consumer();
    const noExemption = bodyOf(template).replace(/^Cannot be a comment:.*$/m, "");
    expect((await verdict(root, fill(noExemption), claims)).refusal).toBe("COMMENT_INSTEAD");
    const noHeading = bodyOf(template).replace(/^## How we will know$/m, "");
    expect((await verdict(root, fill(noHeading), claims)).refusal).toBe("MALFORMED");
  });
});

// #5188 / SC-73: a fresh code repository reaches PKG-2 with "type": "module" already there,
// unless a `.js` file would change meaning, in which case the scaffold says so (OWED) and writes nothing.
describe("a fresh code repository's package type (#5188, SC-73)", () => {
  const ROOT = join(import.meta.dir, "..");
  const scaffoldScript = join(ROOT, "scripts/scaffold-project.ts");
  // Under a git hook GIT_DIR and friends are set; without this the temp repo's git would act on the real one.
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (k.startsWith("GIT_")) delete env[k];

  function fresh(pkg: Record<string, unknown>, files: Record<string, string> = {}, track: string[] = []): string {
    const root = repoWith(JSON.stringify({ name: "fresh-code", version: "1.0.0", ...pkg }, null, 2));
    const git = (...args: string[]) =>
      spawnSync("git", ["-c", "user.email=t@t.t", "-c", "user.name=t", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], { cwd: root, env, encoding: "utf-8" });
    git("init", "-q");
    for (const [name, text] of Object.entries(files)) { mkdirSync(dirname(join(root, name)), { recursive: true }); writeFileSync(join(root, name), text); }
    if (track.length) git("add", ...track);
    return root;
  }
  const scaffold = (root: string, extraEnv: Record<string, string> = {}, type = "code") => {
    const r = spawnSync("bun", [scaffoldScript, root, "--type", type, "--fix"], { cwd: ROOT, encoding: "utf-8", timeout: 45_000, env: { ...env, ...extraEnv } });
    expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(0);
    return `${r.stdout}\n${r.stderr}`;
  };
  const owedPkg2 = (out: string) => out.split("\n").filter(l => /OWED/.test(l) && /PKG-2/.test(l));

  test("no .js file: the field is added and the scaffolded conformity suite passes PKG-2 unedited", () => {
    const root = fresh({ private: true, devDependencies: { rungate: "^7.7.73" } });
    const out = scaffold(root);
    expect(read(root).type).toBe("module");
    expect(out).toContain('UPDATED: package.json ("type": "module")');
    expect(owedPkg2(out)).toEqual([]);

    // A first push has a commit behind it: the suite reads git dates. It imports `rungate/…`; this one links the checkout under test.
    const git = (...args: string[]) =>
      spawnSync("git", ["-c", "user.email=t@t.t", "-c", "user.name=t", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], { cwd: root, env, encoding: "utf-8" });
    git("add", "-A");
    git("commit", "-q", "-m", "init");
    mkdirSync(join(root, "node_modules"), { recursive: true });
    symlinkSync(ROOT, join(root, "node_modules", "rungate"));
    const junit = join(root, ".suite-junit.xml");
    const suite = spawnSync("bun", ["test", "test/scaffold-conformity.test.ts", "--reporter=junit", `--reporter-outfile=${junit}`], { cwd: root, encoding: "utf-8", timeout: 90_000, env });
    expect(existsSync(junit), `${suite.stdout}\n${suite.stderr}`).toBe(true);
    const xml = readFileSync(junit, "utf-8");
    // The run reached the check the defect lived in, and did not skip it.
    expect(xml).toContain("PKG-2: required fields present");
    expect(xml).not.toMatch(/name="\S[^"]*PKG-2: required fields present[^"]*"[^>]*>\s*<skipped/);
    expect(xml.match(/<failure/g) ?? []).toEqual([]);
    expect(suite.status, `${suite.stdout}\n${suite.stderr}`).toBe(0);
  }, 180_000);

  test("a tracked .js file: package.json is byte-identical and the OWED line names PKG-2 and that file", () => {
    const root = fresh({ scripts: { test: "bun test" }, devDependencies: { rungate: "^7.7.73" } }, { "legacy.js": "module.exports = 1;\n" }, ["legacy.js"]);
    const before = readFileSync(join(root, "package.json"), "utf-8");
    const out = scaffold(root);
    expect(read(root).type).toBeUndefined();
    expect(readFileSync(join(root, "package.json"), "utf-8")).toBe(before);
    const owed = owedPkg2(out);
    expect(owed.length).toBe(1);
    expect(owed[0]).toContain('"type"');
    expect(owed[0]).toContain("legacy.js");
  }, 60_000);

  // #5414: the guard serves every type that gets a manifest, not only code.
  for (const type of ["infra", "content"]) {
    test(`--type=${type}: its own package.json gets "type": "module" when no .js file is there`, () => {
      const root = fresh({ private: true });
      scaffold(root, {}, type);
      expect(read(root).type).toBe("module");
    }, 60_000);

    test(`--type=${type}: a tracked CommonJS .js file keeps the field out and the OWED line names it`, () => {
      const root = fresh({ private: true }, { "legacy.js": "module.exports = 1;\n" }, ["legacy.js"]);
      const out = scaffold(root, {}, type);
      expect(read(root).type).toBeUndefined();
      const owed = owedPkg2(out);
      expect(owed.length).toBe(1);
      expect(owed[0]).toContain("legacy.js");
    }, 60_000);
  }

  test("an untracked .js file counts too, and so does an ignored one, but not one under node_modules", () => {
    const untracked = fresh({}, { "a.js": "1;\n" });
    expect(owedPkg2(scaffold(untracked)).join("\n")).toContain("a.js");
    expect(read(untracked).type).toBeUndefined();

    const ignored = fresh({}, { ".gitignore": "dist/\n", "dist/cli.js": "module.exports = 1;\n" }, [".gitignore"]);
    expect(owedPkg2(scaffold(ignored)).join("\n")).toContain("dist/cli.js");
    expect(read(ignored).type).toBeUndefined();

    const deps = fresh({}, { ".gitignore": "node_modules/\n", "node_modules/x/i.js": "module.exports = 1;\n" }, [".gitignore"]);
    scaffold(deps);
    expect(read(deps).type).toBe("module");
  }, 120_000);

  test("git cannot list the tree: nothing is written and the OWED line says why", () => {
    const root = repoWith(JSON.stringify({ name: "no-git", version: "1.0.0" }));
    // `git init` is not run, so the tree is not a repository (this holds while tmpdir() is outside any repository).
    const out = scaffold(root);
    expect(read(root).type).toBeUndefined();
    const owed = owedPkg2(out);
    expect(owed.length).toBe(1);
    expect(owed[0]).toContain("git could not list the tree");
  }, 60_000);

  // #5492: a present type other than "module" is never changed (SC-73: never overwrites existing), and the run now says PKG-2 fails on it.
  test('an existing "type": "commonjs" is left as it is, and one OWED line names the value and "module"', () => {
    // The other fields the scaffold fills in are already there, so the whole file is comparable byte for byte.
    const root = fresh({ type: "commonjs", scripts: { test: "bun test" }, devDependencies: { rungate: "^7.7.73" } });
    const before = readFileSync(join(root, "package.json"), "utf-8");
    const out = scaffold(root);
    expect(read(root).type).toBe("commonjs");
    expect(readFileSync(join(root, "package.json"), "utf-8")).toBe(before);
    const owed = owedPkg2(out);
    expect(owed.length).toBe(1);
    expect(owed[0]).toContain('"commonjs"');
    expect(owed[0]).toContain('"module"');
  }, 60_000);

  test("an npm 11 starter manifest (type commonjs, no .js file): one OWED line says no .js file is listed, the type is kept", () => {
    const root = fresh({
      description: "", main: "index.js", scripts: { test: 'echo "Error: no test specified" && exit 1' },
      keywords: [], author: "", license: "ISC", type: "commonjs",
    });
    const out = scaffold(root);
    // The placeholder test script and the missing rungate pin are other steps' to fill (#5475); this one never touches the type.
    expect(read(root).type).toBe("commonjs");
    const owed = owedPkg2(out);
    expect(owed.length).toBe(1);
    expect(owed[0]).toContain("no .js file");
    expect(owed[0]).toContain("changes how no file here loads");
  }, 60_000);

  test("the same manifest with a tracked legacy.js: the OWED line names legacy.js", () => {
    const root = fresh({ type: "commonjs", main: "legacy.js", scripts: { test: "bun test" }, devDependencies: { rungate: "^7.7.73" } }, { "legacy.js": "module.exports = 1;\n" }, ["legacy.js"]);
    const before = readFileSync(join(root, "package.json"), "utf-8");
    const out = scaffold(root);
    expect(readFileSync(join(root, "package.json"), "utf-8")).toBe(before);
    const owed = owedPkg2(out);
    expect(owed.length).toBe(1);
    expect(owed[0]).toContain("legacy.js");
  }, 60_000);

  test("a type that is not a string is named too, and git that cannot list the tree says why", () => {
    const odd = fresh({ type: 5 });
    const oddOwed = owedPkg2(scaffold(odd));
    expect(oddOwed.length).toBe(1);
    expect(oddOwed[0]).toContain('"type": 5');
    expect(read(odd).type).toBe(5);

    const root = repoWith(JSON.stringify({ name: "no-git", version: "1.0.0", type: "commonjs" }));
    const owed = owedPkg2(scaffold(root));
    expect(owed.length).toBe(1);
    expect(owed[0]).toContain("git could not list the tree");
    expect(read(root).type).toBe("commonjs");
  }, 60_000);

  test('"type": "module" prints no PKG-2 OWED line', () => {
    const root = fresh({ type: "module" });
    expect(owedPkg2(scaffold(root))).toEqual([]);
    expect(read(root).type).toBe("module");
  }, 60_000);
});

describe("the .js listing of a fresh code repository reads the tree, not the caller's git environment (#5188)", () => {
  const ROOT = join(import.meta.dir, "..");
  const scaffoldScript = join(ROOT, "scripts/scaffold-project.ts");
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (k.startsWith("GIT_")) delete env[k];
  const git = (cwd: string, ...args: string[]) =>
    spawnSync("git", ["-c", "user.email=t@t.t", "-c", "user.name=t", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], { cwd, env, encoding: "utf-8" });
  const run = (root: string, extra: Record<string, string> = {}) => {
    const r = spawnSync("bun", [scaffoldScript, root, "--type", "code", "--fix"], { cwd: ROOT, encoding: "utf-8", timeout: 45_000, env: { ...env, ...extra } });
    expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(0);
    return `${r.stdout}\n${r.stderr}`;
  };

  test("a GIT_DIR in the caller's environment (a git hook) does not stand in for the tree's own repository", () => {
    const root = repoWith(JSON.stringify({ name: "hooked", version: "1.0.0" }));
    git(root, "init", "-q");
    writeFileSync(join(root, "a.js"), "1;\n");
    // Left in, GIT_DIR pointing nowhere makes git fail; the step must drop it and still name a.js, not "could not list".
    const out = run(root, { GIT_DIR: join(root, "no-such-git-dir") });
    expect(read(root).type).toBeUndefined();
    const owed = out.split("\n").filter(l => /OWED/.test(l) && /PKG-2/.test(l));
    expect(owed.length).toBe(1);
    expect(owed[0]).toContain("a.js");
    expect(owed[0]).not.toContain("could not list");
  }, 60_000);

  test("a .js file the index lists but the tree lacks (staged then deleted, skip-worktree) still blocks the field", () => {
    const root = repoWith(JSON.stringify({ name: "gone", version: "1.0.0" }));
    git(root, "init", "-q");
    writeFileSync(join(root, "old.js"), "1;\n");
    git(root, "add", "old.js");
    rmSync(join(root, "old.js"));
    const out = run(root);
    expect(read(root).type).toBeUndefined();
    expect(out.split("\n").filter(l => /OWED/.test(l) && /PKG-2/.test(l)).join("\n")).toContain("old.js");
  }, 60_000);

  test("a dangling package.json symbolic link reaches the refusal and is reported", () => {
    const root = repoWith(JSON.stringify({ name: "dangling", version: "1.0.0" }));
    git(root, "init", "-q");
    rmSync(join(root, "package.json"));
    symlinkSync(join(root, "no-such-target.json"), join(root, "package.json"));
    const r = spawnSync("bun", [scaffoldScript, root, "--type", "code", "--fix"], { cwd: ROOT, encoding: "utf-8", timeout: 45_000, env });
    expect(`${r.stdout}\n${r.stderr}`).toContain('REFUSED: package.json "type"');
  }, 60_000);

  describe("a build that may emit CommonJS keeps the field unwritten", () => {
    const owed = (out: string) => out.split("\n").filter(l => /OWED/.test(l) && /PKG-2/.test(l));
    const withTsconfig = (config: string, pkg: Record<string, unknown> = {}) => {
      const root = repoWith(JSON.stringify({ name: "ts-repo", version: "1.0.0", ...pkg }));
      git(root, "init", "-q");
      writeFileSync(join(root, "tsconfig.json"), config);
      return root;
    };

    test("module commonjs with an outDir and no .js file yet reads OWED and leaves package.json alone", () => {
      const root = withTsconfig(JSON.stringify({ compilerOptions: { module: "commonjs", outDir: "dist" } }));
      const o = owed(run(root));
      expect(read(root).type).toBeUndefined();
      expect(o.length).toBe(1);
      expect(o[0]).toContain("commonjs");
    }, 60_000);

    test("no module form, an extends, an unparsable tsconfig, or any script but test all read OWED", () => {
      for (const root of [
        withTsconfig(JSON.stringify({ compilerOptions: { outDir: "dist" } })),
        withTsconfig(JSON.stringify({ extends: "./base.json", compilerOptions: { module: "esnext" } })),
        withTsconfig('{ // comment\n "compilerOptions": { "module": "esnext" } }'),
        withTsconfig(JSON.stringify({ compilerOptions: { noEmit: true } }), { scripts: { build: "tsc" } }),
        withTsconfig(JSON.stringify({ compilerOptions: { module: "esnext", noEmit: true } }), { scripts: { build: "bun build src/a.ts --format cjs --outdir dist" } }),
        withTsconfig(JSON.stringify({ compilerOptions: { module: "esnext" } }), { scripts: { build: "tsc -p tsconfig.build.json" } }),
        withTsconfig(JSON.stringify({ compilerOptions: { module: "esnext" } }), { scripts: { compile: "tsc" } }),
        withTsconfig(JSON.stringify({ compilerOptions: { module: "NodeNext" } })),
      ]) {
        expect(owed(run(root)).length).toBe(1);
        expect(read(root).type).toBeUndefined();
      }
    }, 240_000);

    test("a second tsconfig (tsconfig.cjs.json beside an ES-module root) reads OWED", () => {
      const root = withTsconfig(JSON.stringify({ compilerOptions: { module: "esnext" } }));
      writeFileSync(join(root, "tsconfig.cjs.json"), JSON.stringify({ compilerOptions: { module: "commonjs" } }));
      const o = owed(run(root));
      expect(o.length).toBe(1);
      expect(o[0]).toContain("tsconfig.cjs.json");
      expect(read(root).type).toBeUndefined();
    }, 60_000);

    test("an ES-module form with only a test script, or noEmit, is written; so is the scaffold's own tsconfig", () => {
      const es = withTsconfig(JSON.stringify({ compilerOptions: { module: "ES2022", outDir: "dist" } }), { scripts: { test: "bun test" } });
      run(es);
      expect(read(es).type).toBe("module");
      const noEmit = withTsconfig(JSON.stringify({ compilerOptions: { noEmit: true } }));
      run(noEmit);
      expect(read(noEmit).type).toBe("module");
      const own = repoWith(JSON.stringify({ name: "own", version: "1.0.0" }));
      git(own, "init", "-q");
      mkdirSync(join(own, "src"), { recursive: true });
      writeFileSync(join(own, "src", "a.ts"), "export const a = 1;\n");
      run(own);
      expect(existsSync(join(own, "tsconfig.json"))).toBe(true);
      expect(read(own).type).toBe("module");
    }, 180_000);
  });
});

// #5271 / SC-73: a fresh repository with NO package manifest. The scaffold writes one, so the suite it
// generated loads (its `rungate/…` imports resolve through the pin) and PKG-1 and PKG-2 pass, and a
// second run changes nothing.
describe("a fresh repository with no package manifest (#5271, SC-73)", () => {
  const ROOT = join(import.meta.dir, "..");
  const scaffoldScript = join(ROOT, "scripts/scaffold-project.ts");
  // Sandbox: every process this describe spawns sees HOME, RUNGATE_WORK_DIR, XDG_CONFIG_HOME, TMPDIR and the
  // git global config inside the test's own mkdtemp folder, and no network (a dead proxy, no token, offline
  // package manager). `assertContained` then reads that nothing was written outside the folder.
  let env: Record<string, string | undefined> = {};
  let sandboxParent = "";
  function sandboxEnv(parent: string): Record<string, string | undefined> {
    const home = join(parent, "home");
    for (const d of ["", "work", "xdg", "tmp", "gh", "bun-cache"]) mkdirSync(join(home, d), { recursive: true });
    writeFileSync(join(home, "gitconfig"), "");
    const e: Record<string, string | undefined> = { ...process.env };
    for (const k of Object.keys(e)) {
      if (k.startsWith("GIT_") || /^(GH|GITHUB)_.*TOKEN$/.test(k) || /^(https?|all|no)_proxy$/i.test(k)) delete e[k];
    }
    const dead = "http://127.0.0.1:9";
    return Object.assign(e, {
      HOME: home,
      RUNGATE_WORK_DIR: join(home, "work"),
      XDG_CONFIG_HOME: join(home, "xdg"),
      TMPDIR: join(home, "tmp"),
      GH_CONFIG_DIR: join(home, "gh"),
      BUN_INSTALL_CACHE_DIR: join(home, "bun-cache"),
      GIT_CONFIG_GLOBAL: join(home, "gitconfig"),
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0",
      HTTP_PROXY: dead, HTTPS_PROXY: dead, ALL_PROXY: dead, http_proxy: dead, https_proxy: dead, all_proxy: dead,
      npm_config_offline: "true",
    });
  }
  // The checkout this suite runs from is read-only to it: its working-tree state must not move.
  const checkoutState = () => spawnSync("git", ["status", "--porcelain"], { cwd: ROOT, encoding: "utf-8" }).stdout;
  let checkoutBefore = "";
  function assertContained() {
    const extra = readdirSync(sandboxParent).filter(n => n !== "home" && !repoNames.has(n));
    expect(extra, "nothing may be written beside the repository and the sandbox home").toEqual([]);
    expect(checkoutState(), "the checkout the suite runs from is untouched").toBe(checkoutBefore);
  }
  const repoNames = new Set<string>();
  const git = (root: string, ...args: string[]) =>
    spawnSync("git", ["-c", "user.email=t@t.t", "-c", "user.name=t", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], { cwd: root, env, encoding: "utf-8" });
  function bare(name = "fresh-nomanifest"): string {
    const parent = mkdtempSync(join(tmpdir(), "scaffold-nopkg-"));
    roots.push(parent);
    sandboxParent = parent;
    env = sandboxEnv(parent);
    checkoutBefore = checkoutState();
    repoNames.clear();
    repoNames.add(name);
    const root = join(parent, name);
    mkdirSync(root);
    git(root, "init", "-q");
    return root;
  }
  // No --type: the type is detected, which is the path a consumer takes.
  const scaffold = (root: string, ...flags: string[]) => scaffoldExpecting(0, root, ...flags);
  // A refusal makes the scaffold exit 1 ("N refused"), so that case names the status it expects.
  const scaffoldExpecting = (status: number, root: string, ...flags: string[]) => {
    const r = spawnSync("bun", [scaffoldScript, root, ...flags], { cwd: ROOT, encoding: "utf-8", timeout: 45_000, env });
    expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(status);
    assertContained();
    return `${r.stdout}\n${r.stderr}`;
  };
  const commit = (root: string) => { git(root, "add", "-A"); git(root, "commit", "-q", "-m", "init"); };

  test("--fix writes the manifest, the scaffolded suite passes PKG-1 and PKG-2, and a second run is a fixed point", () => {
    const root = bare();
    const out1 = scaffold(root, "--fix");
    const pkg = read(root);
    expect(pkg.name).toBe("fresh-nomanifest");
    expect(pkg.private).toBe(true);
    expect(pkg.type).toBe("module");
    expect(pkg.scripts.test).toBe("bun test");
    expect(pkg.devDependencies.rungate).toMatch(/^\^?\d/);
    const created = out1.split("\n").filter(l => l.trimStart().startsWith("CREATED:") && l.includes("package.json"));
    expect(created.length).toBe(1);
    expect(created[0]).toContain("bun install");
    expect(out1).toContain("Detected project type: code");
    expect(existsSync(join(root, ".github/workflows/rungate-upgrade.yml"))).toBe(true);

    commit(root);
    mkdirSync(join(root, "node_modules"), { recursive: true });
    symlinkSync(ROOT, join(root, "node_modules", "rungate"));
    const junit = join(root, ".suite-junit.xml");
    const suite = spawnSync("bun", ["test", "test/scaffold-conformity.test.ts", "--reporter=junit", `--reporter-outfile=${junit}`], { cwd: root, encoding: "utf-8", timeout: 90_000, env });
    expect(existsSync(junit), `${suite.stdout}\n${suite.stderr}`).toBe(true);
    const xml = readFileSync(junit, "utf-8");
    for (const check of ["PKG-1", "PKG-2: required fields present"]) {
      expect(xml).toContain(check);
      expect(xml).not.toMatch(new RegExp(`name="\\S[^"]*${check}[^"]*"[^>]*>\\s*<skipped`));
    }
    expect(xml.match(/<failure/g) ?? []).toEqual([]);
    expect(suite.status, `${suite.stdout}\n${suite.stderr}`).toBe(0);
    assertContained();

    // Fixed point: the committed result, scaffolded again, reads the same type and changes nothing.
    rmSync(join(root, ".suite-junit.xml"), { force: true });
    const out2 = scaffold(root, "--fix");
    expect(out2).toContain("Detected project type: code");
    expect(git(root, "status", "--porcelain").stdout.split("\n").filter(l => !l.includes("node_modules")).join("\n").trim()).toBe("");
  }, 240_000);

  test("no commit yet (#5293): the doc-rule line is measured and the scaffolded suite reads 0 failures", () => {
    const root = bare();
    const out = scaffold(root, "--fix");
    // Nothing is committed: this is the consumer's path before their first commit.
    expect(git(root, "rev-parse", "--verify", "--quiet", "HEAD").status, "the fixture has a commit").toBe(1);
    const docRules = out.split("\n").filter(l => l.trimStart().startsWith("DOC-RULES:"));
    expect(docRules.length, out).toBe(1);
    expect(docRules[0]).not.toContain("UNMEASURED");

    mkdirSync(join(root, "node_modules"), { recursive: true });
    symlinkSync(ROOT, join(root, "node_modules", "rungate"));
    const junit = join(root, ".suite-junit.xml");
    const suite = spawnSync("bun", ["test", "test/scaffold-conformity.test.ts", "--reporter=junit", `--reporter-outfile=${junit}`], { cwd: root, encoding: "utf-8", timeout: 90_000, env });
    expect(existsSync(junit), `${suite.stdout}\n${suite.stderr}`).toBe(true);
    const xml = readFileSync(junit, "utf-8");
    for (const check of ["HYGIENE-6", "HYGIENE-11"]) {
      expect(xml).toContain(check);
      expect(xml).not.toMatch(new RegExp(`name="\\S[^"]*${check}[^"]*"[^>]*>\\s*<skipped`));
    }
    expect(xml.match(/<failure/g) ?? []).toEqual([]);
    expect(suite.status, `${suite.stdout}\n${suite.stderr}`).toBe(0);
    assertContained();
  }, 240_000);

  // #5378 / SC-1945: HYGIENE-6 asks a person to review only what the project wrote. The three lines a fresh
  // scaffold holds (AGENTS.md rule, ADR template placeholder, spec template placeholder) are rungate's text.
  function runSuite(root: string): string {
    mkdirSync(join(root, "node_modules"), { recursive: true });
    symlinkSync(ROOT, join(root, "node_modules", "rungate"));
    const suite = spawnSync("bun", ["test", "test/scaffold-conformity.test.ts"], { cwd: root, encoding: "utf-8", timeout: 90_000, env });
    const out = `${suite.stdout}\n${suite.stderr}`;
    expect(out, "the suite reads no failure").not.toMatch(/\b[1-9]\d* fail\b/);
    expect(suite.status, out).toBe(0);
    expect(out, "HYGIENE-6 coverage still reads every planned document as read").toMatch(/HYGIENE-6 coverage: read (\d+) of \1 planned documents/);
    assertContained();
    return out;
  }
  const findings = (root: string) => JSON.parse(readFileSync(join(root, ".rungate/conformity-findings.json"), "utf-8"));

  test("a fresh scaffold (#5378): HYGIENE-6 counts rungate's three lines as left out and asks for no review", () => {
    const root = bare();
    scaffold(root, "--fix");
    const out = runSuite(root);
    expect(out).not.toContain("unreviewed constraint candidates found");
    expect(out).not.toContain("Constraint candidates:");
    const left = out.split("\n").filter(l => l.includes("HYGIENE-6") && /^HYGIENE-6 left out 3 constraint candidates as rungate's text/.test(l));
    expect(left.length, out).toBe(1);
    expect(findings(root).candidateCount).toBe(0);
  }, 240_000);

  test("a fresh scaffold plus a project rule (#5378): only the project's line is recorded, counted and printed", () => {
    const root = bare();
    scaffold(root, "--fix");
    mkdirSync(join(root, "docs"), { recursive: true });
    writeFileSync(join(root, "docs/CONVENTIONS.md"), "# Conventions\n\n- Never deploy on a Friday.\n");
    const out = runSuite(root);
    expect(out).toMatch(/^1 unreviewed constraint candidates found/m);
    expect(out).toContain("Constraint candidates: 1 pending review");
    const f = findings(root);
    expect(f.candidateCount).toBe(1);
    expect(JSON.stringify(f)).toMatch(/docs\/CONVENTIONS\.md:3\b(?!\d)/);
    expect(out).toMatch(/^HYGIENE-6 left out 3 constraint candidates as rungate's text/m);
  }, 240_000);

  test("a fresh scaffold plus a project line in AGENTS.md under another heading (#5378 review): it stays a candidate", () => {
    const root = bare();
    scaffold(root, "--fix");
    const agents = join(root, "AGENTS.md");
    writeFileSync(agents, `${readFileSync(agents, "utf-8")}\n## Release notes\n\n- Never deploy on a Friday.\n`);
    const out = runSuite(root);
    expect(out).toMatch(/^1 unreviewed constraint candidates found/m);
    expect(out).toMatch(/^HYGIENE-6 left out 3 constraint candidates as rungate's text/m);
    const f = findings(root);
    expect(f.candidateCount).toBe(1);
    expect(JSON.stringify(f)).toMatch(/AGENTS\.md:\d+/);
  }, 240_000);

  test("a project line below a carried ## Hard Constraints section in AGENTS.md (#5378 review round 3): it stays a candidate", () => {
    const root = bare();
    scaffold(root, "--fix");
    const agents = join(root, "AGENTS.md");
    writeFileSync(agents, `${readFileSync(agents, "utf-8")}\n## Hard Constraints\n\n- Keep it small.\n\n## Release notes\n\n- Never deploy on a Friday.\n`);
    const out = runSuite(root);
    expect(out).toMatch(/^HYGIENE-6 left out 3 constraint candidates as rungate's text/m);
    expect(JSON.stringify(findings(root))).toContain("Never deploy on a Friday");
  }, 240_000);

  // #5382 / SC-1945: the scaffold's DOC-RULES line reads ownership the way HYGIENE-6 does (#5378).
  const docRulesLine = (out: string) => out.split("\n").filter(l => l.trimStart().startsWith("DOC-RULES:") && l.includes("candidate rule"));

  test("DOC-RULES (#5382): a fresh scaffold counts 0 candidates and 3 left out", () => {
    const root = bare();
    const out = scaffold(root, "--fix");
    const lines = docRulesLine(out);
    expect(lines.length, out).toBe(1);
    expect(lines[0]).toContain("DOC-RULES: 0 candidate rules");
    expect(lines[0]).toContain("3 from files rungate generates left out");
  }, 120_000);

  test("DOC-RULES (#5382): a project line in AGENTS.md under another heading counts as a candidate", () => {
    const root = bare();
    scaffold(root, "--fix");
    const agents = join(root, "AGENTS.md");
    writeFileSync(agents, `${readFileSync(agents, "utf-8")}\n## Release notes\n\n- Never deploy on a Friday.\n`);
    // Audit run, no --fix: --fix regenerates AGENTS.md outside its carried section before the scan reads it.
    const out = scaffold(root);
    expect(readFileSync(agents, "utf-8"), "the audit run leaves the file alone").toContain("Never deploy on a Friday");
    const lines = docRulesLine(out);
    expect(lines.length, out).toBe(1);
    expect(lines[0]).toContain("DOC-RULES: 1 candidate rule ");
    expect(lines[0]).toContain("3 from files rungate generates left out");
    expect(out).toContain("Never deploy on a Friday");
  }, 120_000);

  test("one tracked CommonJS .js file: the manifest has no type field and the OWED line names PKG-2 and that file", () => {
    const root = bare();
    writeFileSync(join(root, "legacy.js"), "module.exports = 1;\n");
    git(root, "add", "legacy.js");
    const out = scaffold(root, "--fix", "--type=code");
    const pkg = read(root);
    expect(pkg.type).toBeUndefined();
    expect(pkg.scripts.test).toBe("bun test");
    const owed = out.split("\n").filter(l => /OWED/.test(l) && /PKG-2/.test(l));
    expect(owed.length).toBe(1);
    expect(owed[0]).toContain("legacy.js");
  }, 60_000);

  test("--type=workflow with a tracked CommonJS .js file: the manifest this run wrote gets no type field", () => {
    const root = bare();
    writeFileSync(join(root, "helper.js"), "module.exports = 1;\n");
    git(root, "add", "helper.js");
    const out = scaffold(root, "--fix", "--type=workflow");
    expect(read(root).type).toBeUndefined();
    expect(out.split("\n").filter(l => /OWED/.test(l) && /PKG-2/.test(l)).join("\n")).toContain("helper.js");
    // Run 2: the manifest exists now, and the guard still holds.
    scaffold(root, "--fix", "--type=workflow");
    expect(read(root).type).toBeUndefined();
  }, 60_000);

  test("a rehearsal (no --fix) reports the manifest it would write and leaves none on disk", () => {
    const root = bare();
    const out = scaffold(root);
    expect(out).toMatch(/CREATED:.*package\.json/);
    expect(existsSync(join(root, "package.json"))).toBe(false);
  }, 60_000);

  // #5414, SC-97: every tree with no package.json gets one, whatever its type: the generated pre-push hook and conformity suite need `bun install` and `rungate` in node_modules, which a tree with no manifest cannot have.
  const createdManifest = (out: string) => out.split("\n").filter(l => l.trimStart().startsWith("CREATED:") && l.includes("package.json"));
  for (const type of ["infra", "content"]) {
    test(`--type=${type} writes the manifest too (#5414, SC-97)`, () => {
      const root = bare();
      const out = scaffold(root, "--fix", `--type=${type}`);
      expect(createdManifest(out).length, out).toBe(1);
      expect(existsSync(join(root, "package.json"))).toBe(true);
    }, 60_000);
  }

  test("a Dockerfile repository reads infra on both runs, gets the manifest, and its second run changes nothing (#5414, SC-97)", () => {
    const root = bare();
    writeFileSync(join(root, "Dockerfile"), "FROM scratch\n");
    commit(root);
    const out1 = scaffold(root, "--fix");
    expect(out1).toContain("Detected project type: infra");
    expect(createdManifest(out1).length, out1).toBe(1);
    expect(existsSync(join(root, "package.json"))).toBe(true);
    commit(root);
    const out2 = scaffold(root, "--fix");
    expect(out2).toContain("Detected project type: infra");
    expect(git(root, "status", "--porcelain").stdout.trim()).toBe("");
  }, 120_000);

  // #5414, SC-97 (Ops CHANGES 7de37220): a manifest with no "type": "module" fails PKG-2 and the pre-push hook still refuses the first push, so the scaffolded suite is run and PKG-1 and PKG-2 must pass, not be skipped.
  function runScaffoldedSuite(root: string) {
    commit(root);
    mkdirSync(join(root, "node_modules"), { recursive: true });
    symlinkSync(ROOT, join(root, "node_modules", "rungate"));
    const junit = join(root, ".suite-junit.xml");
    const suite = spawnSync("bun", ["test", "test/scaffold-conformity.test.ts", "--reporter=junit", `--reporter-outfile=${junit}`], { cwd: root, encoding: "utf-8", timeout: 90_000, env });
    expect(existsSync(junit), `${suite.stdout}\n${suite.stderr}`).toBe(true);
    const xml = readFileSync(junit, "utf-8");
    for (const check of ["PKG-1", "PKG-2: required fields present"]) {
      expect(xml).toContain(check);
      expect(xml).not.toMatch(new RegExp(`name="\\S[^"]*${check}[^"]*"[^>]*>\\s*<skipped`));
    }
    expect(xml.match(/<failure/g) ?? []).toEqual([]);
    expect(suite.status, `${suite.stdout}\n${suite.stderr}`).toBe(0);
    assertContained();
    rmSync(junit, { force: true });
  }

  test("a Dockerfile-only repository: the manifest has type module and the scaffolded suite passes PKG-1 and PKG-2 (#5414, SC-97)", () => {
    const root = bare();
    writeFileSync(join(root, "Dockerfile"), "FROM scratch\n");
    commit(root);
    const out1 = scaffold(root, "--fix");
    expect(out1).toContain("Detected project type: infra");
    expect(read(root).type).toBe("module");
    runScaffoldedSuite(root);
  }, 240_000);

  test("--type=content on an empty tree: the manifest has type module and the scaffolded suite passes PKG-1 and PKG-2 (#5414, SC-97)", () => {
    const root = bare();
    scaffold(root, "--fix", "--type=content");
    expect(read(root).type).toBe("module");
    runScaffoldedSuite(root);
  }, 240_000);

  // #5354: GitHub's new-repository form can add exactly a README, a LICENSE and a .gitignore. A tree holding
  // only those (plus .git) is as empty as one holding nothing, so it gets the manifest the empty tree gets.
  test("a GitHub-seeded repository (README.md, LICENSE, .gitignore) reads code, gets the manifest, passes its suite and is a fixed point (#5354)", () => {
    const root = bare();
    writeFileSync(join(root, "README.md"), "# seeded\n");
    writeFileSync(join(root, "LICENSE"), "MIT\n");
    writeFileSync(join(root, ".gitignore"), "node_modules\n");
    commit(root);
    const out1 = scaffold(root, "--fix");
    expect(out1).toContain("Detected project type: code");
    const created = out1.split("\n").filter(l => l.trimStart().startsWith("CREATED:") && l.includes("package.json"));
    expect(created.length).toBe(1);
    expect(read(root).devDependencies.rungate).toMatch(/^\^?\d/);

    commit(root);
    mkdirSync(join(root, "node_modules"), { recursive: true });
    symlinkSync(ROOT, join(root, "node_modules", "rungate"));
    const junit = join(root, ".suite-junit.xml");
    const suite = spawnSync("bun", ["test", "test/scaffold-conformity.test.ts", "--reporter=junit", `--reporter-outfile=${junit}`], { cwd: root, encoding: "utf-8", timeout: 90_000, env });
    expect(existsSync(junit), `${suite.stdout}\n${suite.stderr}`).toBe(true);
    const xml = readFileSync(junit, "utf-8");
    for (const check of ["PKG-1", "PKG-2: required fields present"]) {
      expect(xml).toContain(check);
      expect(xml).not.toMatch(new RegExp(`name="\\S[^"]*${check}[^"]*"[^>]*>\\s*<skipped`));
    }
    expect(xml.match(/<failure/g) ?? []).toEqual([]);
    expect(suite.status, `${suite.stdout}\n${suite.stderr}`).toBe(0);
    assertContained();

    rmSync(join(root, ".suite-junit.xml"), { force: true });
    const out2 = scaffold(root, "--fix");
    expect(out2).toContain("Detected project type: code");
    expect(git(root, "status", "--porcelain").stdout.split("\n").filter(l => !l.includes("node_modules")).join("\n").trim()).toBe("");
  }, 240_000);

  // #5414, SC-97: a tree holding more than the seed files is a code tree to the scaffold once it has written the manifest, on run 1 as on run 2.
  test("a docs tree (README.md and posts.md) gets the manifest, reads code on both runs, passes its suite and its second run changes nothing (#5414, SC-97)", () => {
    const root = bare();
    writeFileSync(join(root, "README.md"), "# docs\n");
    writeFileSync(join(root, "posts.md"), "# post\n");
    commit(root);
    const out1 = scaffold(root, "--fix");
    expect(out1).toContain("Detected project type: code");
    expect(createdManifest(out1).length, out1).toBe(1);
    expect(existsSync(join(root, "package.json"))).toBe(true);

    commit(root);
    mkdirSync(join(root, "node_modules"), { recursive: true });
    symlinkSync(ROOT, join(root, "node_modules", "rungate"));
    const junit = join(root, ".suite-junit.xml");
    const suite = spawnSync("bun", ["test", "test/scaffold-conformity.test.ts", "--reporter=junit", `--reporter-outfile=${junit}`], { cwd: root, encoding: "utf-8", timeout: 90_000, env });
    expect(existsSync(junit), `${suite.stdout}\n${suite.stderr}`).toBe(true);
    const xml = readFileSync(junit, "utf-8");
    for (const check of ["PKG-1", "PKG-2: required fields present"]) {
      expect(xml).toContain(check);
      expect(xml).not.toMatch(new RegExp(`name="\\S[^"]*${check}[^"]*"[^>]*>\\s*<skipped`));
    }
    expect(xml.match(/<failure/g) ?? []).toEqual([]);
    expect(suite.status, `${suite.stdout}\n${suite.stderr}`).toBe(0);
    assertContained();

    rmSync(junit, { force: true });
    const out2 = scaffold(root, "--fix");
    expect(out2).toContain("Detected project type: code");
    expect(git(root, "status", "--porcelain").stdout.split("\n").filter(l => !l.includes("node_modules")).join("\n").trim()).toBe("");
  }, 240_000);

  test("a seed file does not hide a directory: README.md and docs/ gets the manifest and reads code on both runs (#5414, SC-97)", () => {
    const root = bare();
    writeFileSync(join(root, "README.md"), "# docs\n");
    mkdirSync(join(root, "docs"));
    writeFileSync(join(root, "docs", "a.md"), "# a\n");
    commit(root);
    const out1 = scaffold(root, "--fix");
    expect(out1).toContain("Detected project type: code");
    expect(createdManifest(out1).length, out1).toBe(1);
    expect(scaffold(root, "--fix")).toContain("Detected project type: code");
  }, 120_000);

  test("a directory called README.md: the tree still gets the manifest and reads code on both runs (#5414, SC-97)", () => {
    const root = bare();
    mkdirSync(join(root, "README.md"));
    writeFileSync(join(root, "README.md", "a.md"), "# a\n");
    commit(root);
    const out1 = scaffold(root, "--fix");
    expect(out1).toContain("Detected project type: code");
    expect(createdManifest(out1).length, out1).toBe(1);
    expect(scaffold(root, "--fix")).toContain("Detected project type: code");
  }, 120_000);

  // #5470 (SC-73): the manifest `bun init` writes has no `scripts` block. AGENTS.md's Tech line reads `scripts.test`, so the write that adds it has to come before AGENTS.md, or run 2 rewrites the line.
  test("a bun init manifest with no scripts gets Bun on its Tech line from the first run, and a second run changes nothing (#5470, SC-73)", () => {
    const root = bare();
    writeFileSync(join(root, "package.json"), JSON.stringify({
      name: "fresh-bun-init",
      module: "index.ts",
      type: "module",
      private: true,
      devDependencies: { "@types/bun": "latest" },
      peerDependencies: { typescript: "^5" },
    }, null, 2) + "\n");
    writeFileSync(join(root, "index.ts"), 'console.log("Hello via Bun!");\n');
    writeFileSync(join(root, "tsconfig.json"), JSON.stringify({ compilerOptions: { target: "ESNext", module: "Preserve", moduleResolution: "bundler", strict: true, skipLibCheck: true, noEmit: true } }, null, 2) + "\n");
    commit(root);
    const out1 = scaffold(root, "--fix");
    const tech = (r: string) => readFileSync(join(r, "AGENTS.md"), "utf-8").split("\n").find(l => l.startsWith("**Tech:**"));
    expect(tech(root), out1).toBe("**Tech:** Bun, TypeScript, ESM");
    expect(read(root).scripts.test).toBe("bun test");
    // The tree one run leaves is the one today's second run left (#5470 must-become-true 4), as a literal: the project's own fields in their order, then what the scaffold added (`scripts` last, where it lands when the test script is written to a manifest that has none). The rungate range is the one field that moves with each release.
    const manifest = readFileSync(join(root, "package.json"), "utf-8").replace(/"rungate": "[^"]+"/, '"rungate": "<range>"');
    expect(manifest).toBe(JSON.stringify({
      name: "fresh-bun-init",
      module: "index.ts",
      type: "module",
      private: true,
      devDependencies: { "@types/bun": "latest", rungate: "<range>" },
      peerDependencies: { typescript: "^5" },
      scripts: { test: "bun test" },
    }, null, 2) + "\n");
    // Witnesses the mechanism: only the early `ensurePackageTestScript` call prints this line (the Phase 3 devDep step reports `rungate devDep` only), so a fix that taught the Tech line to guess Bun instead would leave it at 0.
    expect(out1.split("\n").filter(l => l.includes("UPDATED: package.json (scripts.test)")).length, out1).toBe(1);
    commit(root);
    scaffold(root, "--fix");
    expect(git(root, "status", "--porcelain").stdout.split("\n").filter(l => !l.includes("node_modules")).join("\n").trim()).toBe("");
  }, 120_000);

  // #5470 must-become-true 3: the write moved earlier, and a manifest with its own `scripts.test` is still never touched (SC-73). A non-bun command keeps the Tech line without Bun, as today.
  test("a code tree whose manifest already has scripts.test keeps it and its siblings, and a second run changes nothing (#5470, SC-73)", () => {
    const root = bare();
    writeFileSync(join(root, "package.json"), JSON.stringify({ name: "own-test", type: "module", private: true, scripts: { build: "tsc", test: "echo mine" } }, null, 2) + "\n");
    writeFileSync(join(root, "index.ts"), "export {};\n");
    commit(root);
    const out1 = scaffold(root, "--fix");
    expect(read(root).scripts).toEqual({ build: "tsc", test: "echo mine" });
    expect(out1).not.toContain("UPDATED: package.json (scripts.test)");
    expect(readFileSync(join(root, "AGENTS.md"), "utf-8").split("\n").find(l => l.startsWith("**Tech:**"))).toBe("**Tech:** ESM");
    commit(root);
    scaffold(root, "--fix");
    expect(git(root, "status", "--porcelain").stdout.split("\n").filter(l => !l.includes("node_modules")).join("\n").trim()).toBe("");
  }, 120_000);

  // #5470 (SC-73), Ops CHANGES on eb48df1b: one fact, one line per run. Phase 0 and Phase 3 both reach `scripts.test`; a broken manifest must not be reported by both, and a symlink or malformed file gets no `scripts.test` line it did not get before the move.
  test("a broken manifest gets its scripts.test line once, or none where it had none (#5470, SC-73)", () => {
    const lines = (root: string) => {
      const r = spawnSync("bun", [scaffoldScript, root, "--type", "code", "--fix"], { cwd: ROOT, encoding: "utf-8", timeout: 45_000, env });
      return `${r.stdout}\n${r.stderr}`.split("\n").filter(l => l.includes("scripts.test"));
    };
    const odd = bare();
    writeFileSync(join(odd, "package.json"), JSON.stringify({ name: "odd", type: "module", scripts: "x" }, null, 2) + "\n");
    commit(odd);
    expect(lines(odd)).toEqual([expect.stringContaining("UNMEASURED: package.json scripts.test (OWED) \u2014 \"scripts\" is not an object, so no test script was added; add a \"test\" script")]);

    const pinned = bare();
    writeFileSync(join(pinned, "package.json"), JSON.stringify({ name: "pinned", type: "module", scripts: "x", devDependencies: { rungate: "^0.8.55" } }, null, 2) + "\n");
    commit(pinned);
    expect(lines(pinned)).toEqual([expect.stringContaining("UNMEASURED: package.json scripts.test (OWED) \u2014 \"scripts\" is not an object, so no test script was added; add a \"test\" script")]);

    const linked = bare();
    const target = join(dirname(linked), "linked-target.json");
    writeFileSync(target, '{"name":"t"}');
    symlinkSync(target, join(linked, "package.json"));
    expect(lines(linked)).toEqual([]);
    expect(readFileSync(target, "utf-8")).toBe('{"name":"t"}');

    const broken = bare();
    writeFileSync(join(broken, "package.json"), "{ not json");
    expect(lines(broken)).toEqual([]);

    // A manifest that pins rungate, has no scripts.test and cannot be written: one "could not be written" line, not one per phase.
    const locked = bare();
    const lockedPkg = join(locked, "package.json");
    writeFileSync(lockedPkg, JSON.stringify({ name: "locked", type: "module", devDependencies: { rungate: "^0.8.55" } }, null, 2) + "\n");
    commit(locked);
    chmodSync(lockedPkg, 0o444);
    try {
      expect(lines(locked).filter(l => l.includes("could not be written"))).toHaveLength(1);
    } finally { chmodSync(lockedPkg, 0o644); }
  }, 180_000);

  // The scaffold (addPaiHarnessDevDep) tops an existing manifest up with the rungate devDependency and a test script (as it does for a code tree); it never replaces the project's own fields, and it never reports one as CREATED.
  test("a docs tree whose package.json is the project's own keeps its fields and is not reported as created (#5414, SC-97)", () => {
    const root = bare();
    writeFileSync(join(root, "posts.md"), "# post\n");
    writeFileSync(join(root, "package.json"), JSON.stringify({ name: "keep", version: "9.9.9", scripts: { test: "echo mine" } }));
    commit(root);
    const out = scaffold(root, "--fix", "--type=content");
    expect(createdManifest(out), out).toEqual([]);
    const pkg = read(root);
    expect(pkg.name).toBe("keep");
    expect(pkg.version).toBe("9.9.9");
    expect(pkg.scripts.test).toBe("echo mine");
  }, 60_000);

  test("a dangling package.json symbolic link is refused, and nothing is written through it", () => {
    const root = bare();
    const target = join(dirname(root), "nowhere.json");
    symlinkSync(target, join(root, "package.json"));
    const out = scaffoldExpecting(1, root, "--fix", "--type=code");
    expect(out).toMatch(/REFUSED:.*package\.json/);
    expect(existsSync(target)).toBe(false);
  }, 60_000);

  test("a live package.json symbolic link to a file outside the repository is refused, and the target is unchanged", () => {
    const root = bare();
    const outsideDir = mkdtempSync(join(tmpdir(), "scaffold-outside-"));
    roots.push(outsideDir);
    const target = join(outsideDir, "outside.json");
    const body = '{"name":"outside","private":true}\n';
    writeFileSync(target, body);
    symlinkSync(target, join(root, "package.json"));
    const out = scaffoldExpecting(1, root, "--fix", "--type=code");
    expect(out).toMatch(/REFUSED: package\.json rungate devDep/);
    expect(out).not.toMatch(/UPDATED: package\.json/);
    expect(readFileSync(target, "utf-8")).toBe(body);
  }, 60_000);

  test("an existing manifest is never replaced (SC-73)", () => {
    const root = bare();
    const own = JSON.stringify({ name: "mine", version: "9.9.9", scripts: { test: "echo mine" }, devDependencies: { rungate: "^0.8.0" } }, null, 2) + "\n";
    writeFileSync(join(root, "package.json"), own);
    const out = scaffold(root, "--fix");
    expect(out).not.toMatch(/CREATED:.*package\.json/);
    const pkg = read(root);
    expect(pkg.name).toBe("mine");
    expect(pkg.version).toBe("9.9.9");
    expect(pkg.scripts.test).toBe("echo mine");
  }, 60_000);

  test("a directory named rungate does not become the harness itself", () => {
    const root = bare("rungate");
    scaffold(root, "--fix");
    expect(read(root).name).toBe("rungate-app");
    expect(readFileSync(join(root, "AGENTS.md"), "utf-8")).not.toContain("bun bin/rungate.ts");
  }, 60_000);

  test("a manifest that cannot be written is a REFUSED line, so the run exits non-zero", () => {
    const root = bare();
    chmodSync(root, 0o555);
    try {
      const actions: string[] = [];
      expect(createPackageManifest(root, actions)).toBe(false);
      expect(actions.join("\n")).toMatch(/^REFUSED:.*package\.json/m);
    } finally { chmodSync(root, 0o755); }
  }, 60_000);

  test("the name is the directory's basename, lowercased, with each character npm refuses replaced by -", () => {
    const root = bare("My~Repo_v2!");
    scaffold(root, "--fix");
    expect(read(root).name).toBe("my-repo_v2-");
  }, 60_000);
});
