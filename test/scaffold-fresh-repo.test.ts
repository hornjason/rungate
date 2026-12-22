/**
 * A fresh scaffold must pass its own PKG-2 check (#3816, SC-73). This file covers
 * the `scripts.test` field only: PKG-2 also needs `"type": "module"`, which the scaffold
 * does not write yet (a follow-up on SC-73), so a package.json without it still fails there.
 *
 * hornjason/fleetglass had `devDependencies.rungate` already, so
 * `addPaiHarnessDevDep` took its SKIP path and returned before it reached the
 * line that writes `scripts.test`. The scaffold then reported "0 refused" and
 * the suite it generated failed `PKG-2: required fields present` on
 * `pkg.scripts?.test`. The scaffold now writes `scripts.test` itself, on every
 * path, when it is missing — and never overwrites one that is there.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { addPaiHarnessDevDep, ensurePackageTestScript } from "../lib/scaffold/steps";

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
